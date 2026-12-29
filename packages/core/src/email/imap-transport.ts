import * as net from "node:net";
import * as tls from "node:tls";
import * as cheerio from "cheerio";
import { hasControlCharacters, validateMailHost } from "./aliases.js";
import { MAX_REPLY_CHARS } from "./reply-classifier.js";
import { buildRfc5322Message, type SmtpMessage } from "./smtp-transport.js";

export interface ImapTransportConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  mailbox?: string;
  timeoutMs?: number;
  /** Limit for one whole visit to the Sent folder. `MAX_SENT_FOLDER_VISIT_MS` applies if this is missing. */
  maxDurationMs?: number;
  /**
   * Internal test-only override for self-signed loopback TLS servers.
   * Production callers and Web UI settings MUST NEVER expose this option.
   */
  tlsRejectUnauthorized?: boolean;
}

export interface ImapReplyQuery {
  /** Exact per-broker alias address used on the outbound opt-out letter, if any. */
  replyAlias?: string;
  /** Abrogare request reference (e.g. `req-a1b2c3d4`). */
  referenceId: string;
  /** Outbound Message-ID for `In-Reply-To` / `References` matching. */
  sentMessageId?: string;
  /** Compliance email domain (e.g. `spokeo.com`) for fallback matching. */
  brokerDomain?: string;
  /** Only inspect messages on or after this date (defaults to 60 days ago). */
  sinceDate?: Date;
  /** Only inspect messages that arrived before this date. */
  beforeDate?: Date;
  /** Max candidate messages to fetch and inspect (default 15, hard cap 30). */
  maxMessages?: number;
  /** Optional AbortSignal to tear down the IMAPS socket immediately (e.g. on vault lock). */
  signal?: AbortSignal;
}

export interface FetchedImapReply {
  seq: number;
  messageId?: string;
  from: string;
  to: string;
  subject: string;
  date?: string;
  inReplyTo?: string;
  references?: string;
  text: string;
}

export class ImapTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ImapTransportError";
  }
}

/** The server answered, but refused the command. The connection still works. */
class ImapCommandRejectedError extends ImapTransportError {}

/** It is not clear which folder is for sent mail, so nothing may be uploaded. */
export class NoSentFolderError extends ImapTransportError {
  constructor() {
    super("The mailbox has no Sent folder, or more than one.");
    this.name = "NoSentFolderError";
  }
}

const DEFAULT_IMAP_TIMEOUT_MS = 20_000;
const MAX_SENT_FOLDER_VISIT_MS = 2 * 60_000;
const IMAP_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export function formatImapSearchDate(date: Date): string {
  const day = date.getUTCDate();
  const mon = IMAP_MONTHS[date.getUTCMonth()] ?? "Jan";
  const year = date.getUTCFullYear();
  return `${day}-${mon}-${year}`;
}

function escapeImapQuoted(value: string): string {
  if (hasControlCharacters(value)) {
    throw new ImapTransportError("IMAP command argument contains invalid control characters.");
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === "=" && i + 2 < unfolded.length && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString("utf-8");
}

function stripHtmlToPlainText(html: string): string {
  const $ = cheerio.load(html);
  $("script, style, noscript").remove();
  $("br").replaceWith("\n");
  $("p, div, li, tr, h1, h2, h3, h4, h5, h6").each((_i, el) => {
    $(el).append("\n");
  });
  return $.root()
    .text()
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeTransferEncoding(body: string, encoding: string | undefined): string {
  const normalized = (encoding ?? "").trim().toLowerCase();
  if (normalized === "base64") {
    try {
      return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf-8");
    } catch {
      return body;
    }
  }
  if (normalized === "quoted-printable") {
    return decodeQuotedPrintable(body);
  }
  return body;
}

export function parseHeaderBlock(rawHeaders: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const lines = rawHeaders.replace(/\r\n/g, "\n").split("\n");
  let currentName: string | null = null;
  for (const line of lines) {
    if (!line) continue;
    if (/^[ \t]/.test(line) && currentName) {
      headers[currentName] = `${headers[currentName]} ${line.trim()}`.trim();
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[name] = headers[name] ? `${headers[name]}, ${val}` : val;
    currentName = name;
  }
  return headers;
}

/**
 * Extracts bounded plain text from a raw RFC 5322 message body (single-part
 * text/plain, HTML, or multipart/alternative / multipart/mixed). Always caps
 * output at MAX_REPLY_CHARS so oversized replies cannot exhaust memory.
 */
export function extractPlainTextFromEmailBody(
  rawBody: string,
  topHeaders: Record<string, string> = {},
): string {
  const contentType = topHeaders["content-type"] ?? "";
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);

  if (boundaryMatch) {
    const boundary = boundaryMatch[1] ?? boundaryMatch[2] ?? "";
    if (boundary) {
      const parts = rawBody.split(`--${boundary}`);
      let plainFallback: string | undefined;
      let htmlFallback: string | undefined;

      for (const part of parts.slice(1)) {
        const trimmed = part.trimStart();
        if (!trimmed || trimmed.startsWith("--")) continue;
        const sepIdx = trimmed.indexOf("\r\n\r\n");
        const lfSepIdx = sepIdx === -1 ? trimmed.indexOf("\n\n") : sepIdx;
        if (lfSepIdx === -1) continue;
        const sepLen = sepIdx !== -1 ? 4 : 2;
        const partHeaders = parseHeaderBlock(trimmed.slice(0, lfSepIdx));
        const partBody = trimmed.slice(lfSepIdx + sepLen);
        const partType = (partHeaders["content-type"] ?? "text/plain").toLowerCase();

        if (partType.startsWith("multipart/")) {
          const nested = extractPlainTextFromEmailBody(partBody, partHeaders);
          if (nested) return nested.slice(0, MAX_REPLY_CHARS);
          continue;
        }

        const decoded = decodeTransferEncoding(partBody, partHeaders["content-transfer-encoding"]);
        if (partType.startsWith("text/plain") && !plainFallback) {
          plainFallback = decoded.trim();
        } else if (partType.startsWith("text/html") && !htmlFallback) {
          htmlFallback = stripHtmlToPlainText(decoded);
        }
      }

      if (plainFallback) return plainFallback.slice(0, MAX_REPLY_CHARS);
      if (htmlFallback) return htmlFallback.slice(0, MAX_REPLY_CHARS);
    }
  }

  const decoded = decodeTransferEncoding(rawBody, topHeaders["content-transfer-encoding"]);
  const text = contentType.toLowerCase().includes("text/html")
    ? stripHtmlToPlainText(decoded)
    : decoded.trim();
  return text.slice(0, MAX_REPLY_CHARS);
}

/**
 * Drops inbox mail that has nothing to do with this request. This sees only one
 * request, so it cannot tell which request a reply is about. `attributeReply`
 * decides that.
 */
export function isPossibleReply(
  reply: FetchedImapReply,
  query: ImapReplyQuery,
): boolean {
  const refLower = query.referenceId.toLowerCase();
  const placesForReference = [reply.subject, reply.text, reply.inReplyTo, reply.references];
  if (placesForReference.some((value) => value?.toLowerCase().includes(refLower))) {
    return true;
  }

  if (query.sentMessageId) {
    const sentId = query.sentMessageId.toLowerCase();
    if (
      reply.inReplyTo?.toLowerCase().includes(sentId) ||
      reply.references?.toLowerCase().includes(sentId)
    ) {
      return true;
    }
  }

  if (query.replyAlias && reply.to.toLowerCase().includes(query.replyAlias.toLowerCase())) {
    return true;
  }

  if (query.brokerDomain) {
    const domain = query.brokerDomain.toLowerCase().replace(/^www\./, "");
    const fromLower = reply.from.toLowerCase();
    const matchesDomain =
      fromLower.includes(`@${domain}`) || fromLower.includes(`.${domain}>`) || fromLower.endsWith(`.${domain}`);
    if (matchesDomain) {
      return true;
    }
  }

  return false;
}

/**
 * Extracts all IMAP `{N}\r\n<N bytes>` literal payloads from a FETCH response block.
 */
function extractImapLiterals(rawResponse: Buffer): Buffer[] {
  const literals: Buffer[] = [];
  let offset = 0;
  while (offset < rawResponse.length) {
    const braceStart = rawResponse.indexOf(0x7b /* { */, offset);
    if (braceStart === -1) break;
    const crlf = rawResponse.indexOf("\r\n", braceStart);
    if (crlf === -1) break;
    const tagStr = rawResponse.subarray(braceStart + 1, crlf).toString("ascii");
    if (!tagStr.endsWith("}")) {
      offset = braceStart + 1;
      continue;
    }
    const lenStr = tagStr.slice(0, -1).replace(/\+$/, "");
    if (!/^\d+$/.test(lenStr)) {
      offset = braceStart + 1;
      continue;
    }
    const byteLen = Number(lenStr);
    const dataStart = crlf + 2;
    const dataEnd = Math.min(dataStart + byteLen, rawResponse.length);
    literals.push(rawResponse.subarray(dataStart, dataEnd));
    offset = dataEnd;
  }
  return literals;
}

class ImapSession {
  private buffer = Buffer.alloc(0);
  private tagCounter = 0;
  private closedError: Error | null = null;
  private waiter: {
    tag: string | null; // null = waiting for initial untagged greeting
    /** A message to send once the server is ready for it. Missing after it was sent. */
    upload?: Buffer;
    resolve: (chunk: Buffer) => void;
    reject: (err: Error) => void;
  } | null = null;

  constructor(
    private readonly socket: tls.TLSSocket,
    private readonly host: string,
  ) {
    socket.on("data", this.handleData);
    socket.on("error", this.handleError);
    socket.on("close", this.handleClose);
    socket.on("timeout", this.handleTimeout);
  }

  private handleData = (chunk: Buffer): void => {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.tryComplete();
  };

  private handleError = (err: Error): void => {
    this.failWaiter(new ImapTransportError(`IMAP connection error for ${this.host}: ${err.message}`, { cause: err }));
  };

  private handleClose = (): void => {
    this.failWaiter(new ImapTransportError(`IMAP server ${this.host} closed the connection unexpectedly.`));
  };

  private handleTimeout = (): void => {
    this.socket.destroy();
    this.failWaiter(new ImapTransportError(`IMAP connection to ${this.host} timed out.`));
  };

  private failWaiter(err: Error): void {
    if (!this.closedError) this.closedError = err;
    if (this.waiter) {
      const current = this.waiter;
      this.waiter = null;
      current.reject(err);
    }
  }

  private tryComplete(): void {
    if (!this.waiter) return;
    if (this.waiter.tag === null) {
      const nl = this.buffer.indexOf("\n");
      if (nl === -1) return;
      const line = this.buffer.subarray(0, nl + 1);
      this.buffer = this.buffer.subarray(nl + 1);
      const current = this.waiter;
      this.waiter = null;
      current.resolve(line);
      return;
    }

    // Walk buffer while honoring IMAP {N}\r\n literals so a tagged string
    // inside a message body can never terminate a response prematurely.
    const tagPrefix = `${this.waiter.tag} `;
    let pos = 0;
    while (pos < this.buffer.length) {
      const lineEnd = this.buffer.indexOf("\n", pos);
      if (lineEnd === -1) return;
      const lineStr = this.buffer.subarray(pos, lineEnd + 1).toString("latin1");
      const trimmed = lineStr.replace(/\r?\n$/, "");

      const litMatch = /\{(\d+)\+?\}$/.exec(trimmed);
      if (litMatch) {
        const litLen = Number(litMatch[1]);
        const afterLit = lineEnd + 1 + litLen;
        if (afterLit > this.buffer.length) return; // need more bytes
        pos = afterLit;
        continue;
      }

      if (this.waiter.upload && /^\+( |$)/.test(trimmed)) {
        this.socket.write(this.waiter.upload);
        this.waiter.upload = undefined;
      }

      if (trimmed.startsWith(tagPrefix)) {
        const responseBuf = this.buffer.subarray(0, lineEnd + 1);
        this.buffer = this.buffer.subarray(lineEnd + 1);
        const current = this.waiter;
        this.waiter = null;
        current.resolve(responseBuf);
        return;
      }
      pos = lineEnd + 1;
    }
  }

  readGreeting(): Promise<Buffer> {
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiter = { tag: null, resolve, reject };
      this.tryComplete();
    });
  }

  /** `upload` is a message that `cmd` announces. It is sent only if the server asks for it. */
  async command(cmd: string, label: string, upload?: Buffer): Promise<{ raw: Buffer; statusLine: string }> {
    if (this.closedError) throw this.closedError;
    const tag = `A${String(++this.tagCounter).padStart(4, "0")}`;
    let isUploadPending = false;
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const waiter: NonNullable<typeof this.waiter> = {
        tag,
        upload,
        resolve: (response) => {
          isUploadPending = waiter.upload !== undefined;
          resolve(response);
        },
        reject,
      };
      this.waiter = waiter;
      this.socket.write(`${tag} ${cmd}\r\n`, "utf-8");
      this.tryComplete();
    });

    const lines = raw.toString("latin1").replace(/\r\n/g, "\n").trimEnd().split("\n");
    const statusLine = lines[lines.length - 1] ?? "";
    if (isUploadPending || !statusLine.startsWith(`${tag} OK`)) {
      throw new ImapCommandRejectedError(`IMAP ${label} failed on ${this.host}.`);
    }
    return { raw, statusLine };
  }

  async logout(): Promise<void> {
    try {
      if (!this.socket.destroyed) {
        await Promise.race([
          this.command("LOGOUT", "LOGOUT").catch(() => undefined),
          new Promise((r) => setTimeout(r, 1500)),
        ]);
      }
    } finally {
      this.destroy();
    }
  }

  destroy(): void {
    this.socket.off("data", this.handleData);
    this.socket.off("error", this.handleError);
    this.socket.off("close", this.handleClose);
    this.socket.off("timeout", this.handleTimeout);
    if (!this.socket.destroyed) this.socket.destroy();
  }
}

/** `onSocket` gets the socket as soon as it exists, so the caller can end the session at any point. */
async function openAuthenticatedImapSession(
  config: ImapTransportConfig,
  onSocket: (socket: tls.TLSSocket) => void = () => undefined,
): Promise<ImapSession> {
  const checkedHost = validateMailHost(config.host);
  if (!checkedHost.ok) {
    throw new ImapTransportError(checkedHost.error);
  }
  const host = checkedHost.host;
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new ImapTransportError("Invalid IMAP port.");
  }
  if (!config.username.trim() || hasControlCharacters(config.username)) {
    throw new ImapTransportError("IMAP username is required and must not contain control characters.");
  }
  if (!config.password || hasControlCharacters(config.password)) {
    throw new ImapTransportError("IMAP password / App Password is required.");
  }

  const timeoutMs = config.timeoutMs ?? DEFAULT_IMAP_TIMEOUT_MS;
  const rejectUnauthorized = config.tlsRejectUnauthorized ?? true;

  const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const sock = tls.connect(
      {
        host,
        port: config.port,
        ...(net.isIP(host) === 0 ? { servername: host } : {}),
        minVersion: "TLSv1.2",
        rejectUnauthorized,
        timeout: timeoutMs,
      },
      () => resolve(sock),
    );
    onSocket(sock);
    sock.once("error", (err) => {
      reject(new ImapTransportError(`Could not connect to IMAP server ${host}:${config.port}: ${err.message}`, { cause: err }));
    });
    sock.once("timeout", () => {
      sock.destroy();
      reject(new ImapTransportError(`IMAP TLS connection to ${host}:${config.port} timed out.`));
    });
  });
  socket.setTimeout(timeoutMs);

  const session = new ImapSession(socket, host);
  try {
    const greeting = (await session.readGreeting()).toString("utf-8");
    if (!greeting.startsWith("* OK") && !greeting.startsWith("* PREAUTH")) {
      throw new ImapTransportError(`Unexpected IMAP greeting from ${host}.`);
    }
    if (!greeting.startsWith("* PREAUTH")) {
      await session.command(
        `LOGIN ${escapeImapQuoted(config.username.trim())} ${escapeImapQuoted(config.password)}`,
        "LOGIN",
      );
    }
    return session;
  } catch (err) {
    session.destroy();
    if (err instanceof ImapTransportError) throw err;
    throw new ImapTransportError(
      `IMAP authentication failed for ${host}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/**
 * Verifies IMAPS TLS connectivity, authentication, and read-only mailbox access. Also reports
 * the folder for sent letters, or nothing if that is not clear. It changes nothing.
 */
export async function testImapConnection(
  config: ImapTransportConfig,
): Promise<{ ok: true; host: string; port: number; mailbox: string; sentFolder?: string }> {
  const mailbox = config.mailbox?.trim() || "INBOX";
  const session = await openAuthenticatedImapSession(config);
  try {
    await session.command(`EXAMINE ${escapeImapQuoted(mailbox)}`, "EXAMINE");
    const sentFolder = await findSentFolder(session).catch((err: unknown) => {
      // Replies can still be read without it.
      if (err instanceof ImapCommandRejectedError) return undefined;
      throw err;
    });
    await session.logout();
    return {
      ok: true,
      host: config.host.trim().toLowerCase(),
      port: config.port,
      mailbox,
      ...(sentFolder ? { sentFolder } : {}),
    };
  } catch (err) {
    session.destroy();
    if (err instanceof ImapTransportError) throw err;
    throw new ImapTransportError(
      `IMAP mailbox check failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/** Splits an answer into lines. Each literal becomes the quoted string that it stands for. */
function readAnswerLines(raw: Buffer): string[] {
  const lines: string[] = [];
  let line = "";
  let position = 0;
  while (position < raw.length) {
    const newline = raw.indexOf("\n", position);
    const end = newline === -1 ? raw.length : newline;
    line += raw.subarray(position, end).toString("utf-8").trimEnd();
    position = end + 1;
    const literal = /\{(\d+)\+?\}$/.exec(line);
    if (literal) {
      const text = raw.subarray(position, position + Number(literal[1])).toString("utf-8");
      line = `${line.slice(0, literal.index)}"${text.replace(/[\\"]/g, "\\$&")}"`;
      position += Number(literal[1]);
    } else {
      lines.push(line);
      line = "";
    }
  }
  return line ? [...lines, line] : lines;
}

/**
 * The folder that the server marks for sent mail, or else the one named Sent. `raw` is the
 * answer to `LIST`. Returns nothing if there is none or more than one, or if a line cannot
 * be read, because a guess could put letters in the wrong place.
 */
export function chooseSentFolder(raw: Buffer): string | undefined {
  const folders: Array<{ flags: string[]; separator: string; name: string }> = [];
  for (const line of readAnswerLines(raw)) {
    if (!/^\* LIST\b/i.test(line)) continue;
    const match = /^\* LIST \(([^)]*)\) (?:NIL|"((?:\\.|[^"\\])*)") (?:"((?:\\.|[^"\\])*)"|([^\s"{]+))$/i.exec(line);
    if (!match) return undefined;
    const [, flags = "", separator = "", quotedName, plainName = ""] = match;
    folders.push({
      flags: flags.toLowerCase().split(" "),
      separator: separator.replace(/\\(.)/g, "$1"),
      name: quotedName?.replace(/\\(.)/g, "$1") ?? plainName,
    });
  }

  const usable = folders.filter(({ flags }) => !flags.includes("\\noselect") && !flags.includes("\\nonexistent"));
  const marked = usable.filter(({ flags }) => flags.includes("\\sent"));
  const named = usable.filter(({ name, separator }) => {
    const lowerName = name.toLowerCase();
    return lowerName === "sent" || (separator !== "" && lowerName === `inbox${separator}sent`);
  });
  const candidates = marked.length > 0 ? marked : named;
  const name = candidates.length === 1 ? candidates[0]!.name : undefined;
  return name && !hasControlCharacters(name) ? name : undefined;
}

async function findSentFolder(session: ImapSession): Promise<string | undefined> {
  const capabilities = (await session.command("CAPABILITY", "CAPABILITY")).raw.toString("latin1");
  // Some servers mark the Sent folder only if they are asked to (RFC 6154).
  const options = /^\* CAPABILITY\b.* SPECIAL-USE(?: |$)/im.test(capabilities) ? " RETURN (SPECIAL-USE)" : "";
  return chooseSentFolder((await session.command(`LIST "" "*"${options}`, "LIST")).raw);
}

/** Opens the Sent folder read-only and runs `visit`. Ends the connection at once if `signal` aborts. */
async function visitSentFolder<T>(
  config: ImapTransportConfig,
  visit: (session: ImapSession, folder: string) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new ImapTransportError("The visit to the Sent folder was stopped.");
  let socket: tls.TLSSocket | undefined;
  const onAbort = () => socket?.destroy(new Error("The visit to the Sent folder was stopped."));
  signal?.addEventListener("abort", onAbort, { once: true });
  const limit = setTimeout(
    () => socket?.destroy(new Error("The visit to the Sent folder took too long.")),
    config.maxDurationMs ?? MAX_SENT_FOLDER_VISIT_MS,
  );
  let session: ImapSession | undefined;
  try {
    session = await openAuthenticatedImapSession(config, (current) => {
      socket = current;
    });
    const folder = await findSentFolder(session);
    if (!folder) throw new NoSentFolderError();
    await session.command(`EXAMINE ${escapeImapQuoted(folder)}`, "EXAMINE");
    const result = await visit(session, folder);
    await session.logout();
    return result;
  } catch (err) {
    session?.destroy();
    throw err;
  } finally {
    clearTimeout(limit);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Whether the open folder has the message with exactly this ID. The search also finds headers
 * that only contain the ID, so each result is compared.
 */
async function hasMessage(session: ImapSession, messageId: string): Promise<boolean> {
  const search = await session.command(`SEARCH HEADER Message-ID ${escapeImapQuoted(messageId)}`, "SEARCH");
  const found = parseSearchSequenceNumbers(search.raw);
  if (found.length === 0) return false;
  const { raw } = await session.command(
    `FETCH ${found.join(",")} (BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])`,
    "FETCH HEADER",
  );
  const headers = extractImapLiterals(raw);
  if (headers.some((header) => parseHeaderBlock(header.toString("utf-8"))["message-id"] === messageId)) return true;
  // The letter could be the message that the server left out.
  if (headers.length < found.length) throw new ImapTransportError("The Sent folder could not be read completely.");
  return false;
}

/**
 * Whether the Sent folder has this letter. Throws if it could not look, because only a
 * finished search may count as "not found". An aborted `signal` ends the search at once.
 */
export function findSentCopy(config: ImapTransportConfig, messageId: string, signal?: AbortSignal): Promise<boolean> {
  return visitSentFolder(config, (session) => hasMessage(session, messageId), signal);
}

/**
 * Saves a copy of a sent letter in the Sent folder, unless it is already there. This is
 * the only place where Abrogare changes the mailbox. An aborted `signal` stops the upload,
 * so that a later try cannot save the letter next to this one.
 */
export function saveSentCopy(
  config: ImapTransportConfig,
  letter: SmtpMessage & { messageId: string },
  signal?: AbortSignal,
): Promise<"saved" | "already_there"> {
  const save = async (session: ImapSession, folder: string) => {
    if (await hasMessage(session, letter.messageId)) return "already_there";
    const message = Buffer.from(buildRfc5322Message(letter).plainMessage, "utf-8");
    await session.command(
      `APPEND ${escapeImapQuoted(folder)} (\\Seen) {${message.length}}`,
      "APPEND",
      Buffer.concat([message, Buffer.from("\r\n")]),
    );
    return "saved";
  };
  return visitSentFolder(config, save, signal);
}

function parseSearchSequenceNumbers(raw: Buffer): number[] {
  const text = raw.toString("ascii");
  const seqs = new Set<number>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\* SEARCH\s+(.+)$/i.exec(line.trim());
    if (!match) continue;
    for (const token of match[1]!.trim().split(/\s+/)) {
      if (/^\d+$/.test(token)) seqs.add(Number(token));
    }
  }
  return Array.from(seqs).sort((a, b) => b - a); // newest sequence numbers first
}

/**
 * Connects read-only (`EXAMINE` + `BODY.PEEK`) over IMAPS and returns broker
 * replies matching the tracked removal request, newest first.
 */
export async function fetchBrokerRepliesViaImap(
  config: ImapTransportConfig,
  query: ImapReplyQuery,
): Promise<FetchedImapReply[]> {
  if (query.signal?.aborted) {
    throw new ImapTransportError("IMAP reply sync aborted.");
  }

  const mailbox = config.mailbox?.trim() || "INBOX";
  const since = query.sinceDate ?? new Date(Date.now() - 60 * 86_400_000);
  const sinceToken = formatImapSearchDate(since);
  const maxMessages = Math.min(Math.max(query.maxMessages ?? 15, 1), 30);

  const session = await openAuthenticatedImapSession(config);
  const onAbort = () => {
    session.destroy();
  };
  if (query.signal) {
    if (query.signal.aborted) {
      session.destroy();
      throw new ImapTransportError("IMAP reply sync aborted.");
    }
    query.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    await session.command(`EXAMINE ${escapeImapQuoted(mailbox)}`, "EXAMINE");

    const searchClauses: string[] = [];
    const dates = query.beforeDate
      ? `SINCE ${sinceToken} BEFORE ${formatImapSearchDate(query.beforeDate)}`
      : `SINCE ${sinceToken}`;
    if (query.replyAlias) {
      searchClauses.push(`${dates} TO ${escapeImapQuoted(query.replyAlias)}`);
    }
    if (query.referenceId) {
      searchClauses.push(`${dates} TEXT ${escapeImapQuoted(query.referenceId)}`);
    }
    let threadSearch: string | undefined;
    if (query.sentMessageId) {
      const sentId = escapeImapQuoted(query.sentMessageId);
      threadSearch = `${dates} OR HEADER In-Reply-To ${sentId} HEADER References ${sentId}`;
      searchClauses.push(threadSearch);
    }
    if (query.brokerDomain) {
      searchClauses.push(`${dates} FROM ${escapeImapQuoted(query.brokerDomain)}`);
    }
    if (searchClauses.length === 0) {
      searchClauses.push(dates);
    }

    // Each search has its own limit, so a full one cannot hide what another one found.
    const candidateSeqs = new Set<number>();
    for (const clause of searchClauses) {
      if (query.signal?.aborted) {
        throw new ImapTransportError("IMAP reply sync aborted.");
      }
      let res: Awaited<ReturnType<typeof session.command>>;
      try {
        res = await session.command(`SEARCH ${clause}`, "SEARCH");
      } catch (err) {
        // Some mail servers cannot search these headers. The other searches still work.
        if (clause === threadSearch && err instanceof ImapCommandRejectedError) continue;
        throw err;
      }
      for (const seq of parseSearchSequenceNumbers(res.raw).slice(0, maxMessages)) candidateSeqs.add(seq);
    }
    const sortedSeqs = [...candidateSeqs].sort((a, b) => b - a);

    const replies: FetchedImapReply[] = [];
    for (const seq of sortedSeqs) {
      if (query.signal?.aborted) {
        throw new ImapTransportError("IMAP reply sync aborted.");
      }
      const headerRes = await session.command(
        `FETCH ${seq} (BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE CONTENT-TRANSFER-ENCODING)])`,
        "FETCH HEADER",
      );
      const headerLiterals = extractImapLiterals(headerRes.raw);
      const headerText = headerLiterals[0]?.toString("utf-8") ?? "";
      const headers = parseHeaderBlock(headerText);

      if (query.signal?.aborted) {
        throw new ImapTransportError("IMAP reply sync aborted.");
      }
      const bodyRes = await session.command(`FETCH ${seq} (BODY.PEEK[TEXT])`, "FETCH BODY");
      const bodyLiterals = extractImapLiterals(bodyRes.raw);
      const rawBody = bodyLiterals[0]?.toString("utf-8") ?? "";
      const plainText = extractPlainTextFromEmailBody(rawBody, headers);

      const reply: FetchedImapReply = {
        seq,
        messageId: headers["message-id"]?.trim() || undefined,
        from: headers["from"]?.trim() ?? "",
        to: headers["to"]?.trim() ?? "",
        subject: headers["subject"]?.trim() ?? "",
        date: headers["date"]?.trim() || undefined,
        inReplyTo: headers["in-reply-to"]?.trim() || undefined,
        references: headers["references"]?.trim() || undefined,
        text: plainText,
      };

      if (isPossibleReply(reply, query)) {
        replies.push(reply);
      }
    }

    await session.logout();
    return replies;
  } catch (err) {
    session.destroy();
    if (err instanceof ImapTransportError) throw err;
    throw new ImapTransportError(
      `IMAP reply fetch failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    query.signal?.removeEventListener("abort", onAbort);
  }
}
