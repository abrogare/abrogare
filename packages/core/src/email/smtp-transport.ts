import * as net from "node:net";
import * as tls from "node:tls";
import { randomBytes } from "node:crypto";
import {
  extractEmailDomain,
  hasControlCharacters,
  isValidEmailAddress,
  validateMailHost,
  type SmtpSecurityMode,
} from "./aliases.js";

export interface SmtpTransportConfig {
  host: string;
  port: number;
  security: SmtpSecurityMode;
  username: string;
  password: string;
  timeoutMs?: number;
  /** Limit for one whole send. `MAX_SMTP_SEND_MS` applies if this is missing or longer. */
  maxDurationMs?: number;
  /**
   * Internal test-only override for self-signed loopback TLS servers.
   * Production callers and Web UI settings MUST NEVER expose this option.
   */
  tlsRejectUnauthorized?: boolean;
}

export interface SmtpMessage {
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  messageId?: string;
  /** ISO date for the Date header. Set it if the same message must be built again later. */
  date?: string;
  inReplyTo?: string;
  references?: string[];
}

export interface SmtpSendResult {
  messageId: string;
  acceptedAt: string;
  serverResponse: string;
}

export class SmtpTransportError extends Error {
  readonly code?: number;
  /**
   * True if the letter was handed to the server and there was no clear answer.
   * False means it was not sent, so sending it again is safe.
   */
  readonly mayHaveSent: boolean;

  constructor(message: string, options?: { code?: number; cause?: unknown; mayHaveSent?: boolean }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SmtpTransportError";
    this.code = options?.code;
    this.mayHaveSent = options?.mayHaveSent ?? false;
  }
}

interface SmtpResponse {
  code: number;
  lines: string[];
  raw: string;
}

const DEFAULT_SMTP_TIMEOUT_MS = 20_000;
/**
 * A send never runs longer than this, even if the server keeps the connection busy.
 * Another letter to the same broker is only allowed later than that.
 */
export const MAX_SMTP_SEND_MS = 2 * 60_000;
const SEND_TOO_LONG = "The send took too long.";
const SAFE_MESSAGE_ID_RE = /^<[^<>@\s\r\n]+@[^<>@\s\r\n]+>$/;

function assertSafeHeaderValue(name: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || hasControlCharacters(trimmed)) {
    throw new SmtpTransportError(`Invalid ${name} header: control characters are not allowed.`);
  }
  return trimmed;
}

function assertValidMessageId(value: string, label: string): string {
  const safe = assertSafeHeaderValue(label, value);
  if (!SAFE_MESSAGE_ID_RE.test(safe)) {
    throw new SmtpTransportError(`Invalid ${label} format; expected RFC 5322 <id@domain>.`);
  }
  return safe;
}

export function generateMessageId(fromAddress: string, referenceTag?: string): string {
  const domain = extractEmailDomain(fromAddress) ?? "abrogare.local";
  const nonce = randomBytes(8).toString("hex");
  const safeTag = referenceTag ? referenceTag.replace(/[^a-z0-9-]/gi, "") : "";
  const local = safeTag ? `${safeTag}.${nonce}` : `abrogare.${nonce}`;
  return `<${local}@${domain}>`;
}

/** RFC 2047 UTF-8 Base64 encoding when Subject contains non-ASCII characters. */
function encodeHeaderText(value: string): string {
  const clean = assertSafeHeaderValue("Subject", value);
  if (/^[\x20-\x7e]+$/.test(clean)) return clean;
  const encoded = Buffer.from(clean, "utf-8").toString("base64");
  return `=?UTF-8?B?${encoded}?=`;
}

/**
 * Builds a message in two forms: `plainMessage` is the email itself, and `wireData` is
 * the same email as SMTP sends it, with extra dots (RFC 5321 Section 4.5.2) and an end mark.
 */
export function buildRfc5322Message(message: SmtpMessage): {
  messageId: string;
  wireData: string;
  plainMessage: string;
} {
  const from = message.from.trim();
  const to = message.to.trim();
  if (!isValidEmailAddress(from)) {
    throw new SmtpTransportError("Invalid SMTP From address.");
  }
  if (!isValidEmailAddress(to)) {
    throw new SmtpTransportError("Invalid SMTP To address.");
  }

  let replyTo: string | undefined;
  if (message.replyTo) {
    const candidate = message.replyTo.trim();
    if (!isValidEmailAddress(candidate)) {
      throw new SmtpTransportError("Invalid SMTP Reply-To address.");
    }
    replyTo = candidate;
  }

  const messageId = message.messageId
    ? assertValidMessageId(message.messageId, "Message-ID")
    : generateMessageId(from);
  const inReplyTo = message.inReplyTo
    ? assertValidMessageId(message.inReplyTo, "In-Reply-To")
    : undefined;
  const references = (message.references ?? [])
    .filter((entry) => entry.trim().length > 0)
    .map((entry) => assertValidMessageId(entry, "References"));
  const date = message.date ? new Date(message.date) : new Date();
  if (Number.isNaN(date.getTime())) {
    throw new SmtpTransportError("Invalid SMTP message date.");
  }

  const headers: string[] = [
    `Date: ${date.toUTCString()}`,
    `From: <${from}>`,
    `To: <${to}>`,
    ...(replyTo && replyTo.toLowerCase() !== from.toLowerCase() ? [`Reply-To: <${replyTo}>`] : []),
    `Subject: ${encodeHeaderText(message.subject)}`,
    `Message-ID: ${messageId}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
    ...(references.length > 0 ? [`References: ${references.join(" ")}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit",
    "Auto-Submitted: no",
  ];

  const normalizedBody = message.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = [...headers, "", ...normalizedBody.split("\n")];
  const plainMessage = lines.map((line) => `${line}\r\n`).join("");
  const dotStuffed = lines.map((line) => `${line.startsWith(".") ? "." : ""}${line}\r\n`).join("");
  return { messageId, wireData: `${dotStuffed}.\r\n`, plainMessage };
}

class SmtpLineSession {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = "";
  private waiter: {
    resolve: (res: SmtpResponse) => void;
    reject: (err: Error) => void;
    lines: string[];
  } | null = null;
  private closedError: Error | null = null;

  constructor(socket: net.Socket | tls.TLSSocket, private readonly host: string) {
    this.socket = socket;
    this.attachListeners(socket);
  }

  private attachListeners(sock: net.Socket | tls.TLSSocket): void {
    sock.on("data", this.handleData);
    sock.on("error", this.handleError);
    sock.on("close", this.handleClose);
    sock.on("timeout", this.handleTimeout);
  }

  private detachListeners(sock: net.Socket | tls.TLSSocket): void {
    sock.off("data", this.handleData);
    sock.off("error", this.handleError);
    sock.off("close", this.handleClose);
    sock.off("timeout", this.handleTimeout);
  }

  private handleData = (chunk: Buffer): void => {
    this.buffer += chunk.toString("utf-8");
    this.drainBuffer();
  };

  private handleError = (err: Error): void => {
    const wrapped = new SmtpTransportError(`SMTP connection error for ${this.host}: ${err.message}`, {
      cause: err,
    });
    this.failWaiter(wrapped);
  };

  private handleClose = (): void => {
    this.failWaiter(new SmtpTransportError(`SMTP server ${this.host} closed the connection unexpectedly.`));
  };

  private handleTimeout = (): void => {
    this.socket.destroy();
    this.failWaiter(new SmtpTransportError(`SMTP connection to ${this.host} timed out.`));
  };

  private failWaiter(err: Error): void {
    if (!this.closedError) this.closedError = err;
    if (this.waiter) {
      const current = this.waiter;
      this.waiter = null;
      current.reject(err);
    }
  }

  private drainBuffer(): void {
    if (!this.waiter) return;
    while (true) {
      const idx = this.buffer.indexOf("\n");
      if (idx === -1) return;
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      this.waiter.lines.push(line);

      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) continue;
      if (match[2] === " ") {
        const current = this.waiter;
        this.waiter = null;
        current.resolve({
          code: Number(match[1]),
          lines: current.lines,
          raw: current.lines.join("\n"),
        });
        return;
      }
    }
  }

  readResponse(): Promise<SmtpResponse> {
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject, lines: [] };
      this.drainBuffer();
    });
  }

  async command(line: string, expectedCodes: readonly number[], label: string): Promise<SmtpResponse> {
    if (this.closedError) throw this.closedError;
    const promise = this.readResponse();
    this.socket.write(`${line}\r\n`, "utf-8");
    const res = await promise;
    if (!expectedCodes.includes(res.code)) {
      throw new SmtpTransportError(`SMTP ${label} rejected by ${this.host} (status ${res.code}).`, {
        code: res.code,
      });
    }
    return res;
  }

  async sendDataBlock(wireData: string): Promise<SmtpResponse> {
    if (this.closedError) throw this.closedError;
    const promise = this.readResponse();
    this.socket.write(wireData, "utf-8");
    const res = await promise.catch((err: unknown) => {
      throw new SmtpTransportError(err instanceof Error ? err.message : String(err), {
        cause: err,
        mayHaveSent: true,
      });
    });
    if (res.code !== 250) {
      throw new SmtpTransportError(`SMTP DATA delivery rejected by ${this.host} (status ${res.code}).`, {
        code: res.code,
        // Only 4xx and 5xx are refusals.
        mayHaveSent: res.code < 400,
      });
    }
    return res;
  }

  async upgradeToTls(
    host: string,
    rejectUnauthorized: boolean,
    timeoutMs: number,
    onSocket: (socket: net.Socket) => void,
  ): Promise<void> {
    const oldSocket = this.socket;
    this.detachListeners(oldSocket);
    oldSocket.setTimeout(0);
    this.buffer = "";
    const upgraded = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const tlsSock = tls.connect(
        {
          socket: oldSocket,
          ...(net.isIP(host) === 0 ? { servername: host } : {}),
          minVersion: "TLSv1.2",
          rejectUnauthorized,
        },
        () => resolve(tlsSock),
      );
      onSocket(tlsSock);
      // `tls.connect` ignores its own timeout option for a socket that is already connected.
      tlsSock.setTimeout(timeoutMs);
      tlsSock.once("timeout", () => {
        tlsSock.destroy();
        reject(new SmtpTransportError(`SMTP STARTTLS handshake with ${host} timed out.`));
      });
      tlsSock.once("error", (err) => {
        reject(new SmtpTransportError(`SMTP STARTTLS handshake failed for ${host}: ${err.message}`, { cause: err }));
      });
      tlsSock.once("close", () => {
        reject(new SmtpTransportError(`SMTP server ${host} closed the connection during STARTTLS.`));
      });
    });
    this.socket = upgraded;
    this.attachListeners(upgraded);
  }

  async quit(): Promise<void> {
    try {
      if (!this.socket.destroyed) {
        const promise = this.readResponse().catch(() => undefined);
        this.socket.write("QUIT\r\n", "utf-8");
        await Promise.race([promise, new Promise((r) => setTimeout(r, 1500))]);
      }
    } finally {
      this.destroy();
    }
  }

  destroy(): void {
    this.detachListeners(this.socket);
    if (!this.socket.destroyed) this.socket.destroy();
  }
}

/** `onSocket` gets each socket as soon as it exists, so the caller can end the session at any point. */
async function openAuthenticatedSmtpSession(
  config: SmtpTransportConfig,
  onSocket: (socket: net.Socket) => void = () => undefined,
): Promise<SmtpLineSession> {
  const checkedHost = validateMailHost(config.host);
  if (!checkedHost.ok) {
    throw new SmtpTransportError(checkedHost.error);
  }
  const host = checkedHost.host;
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new SmtpTransportError("Invalid SMTP port.");
  }
  if (!config.username.trim() || hasControlCharacters(config.username)) {
    throw new SmtpTransportError("SMTP username is required and must not contain control characters.");
  }
  if (!config.password || hasControlCharacters(config.password)) {
    throw new SmtpTransportError("SMTP password / App Password is required.");
  }

  const timeoutMs = config.timeoutMs ?? DEFAULT_SMTP_TIMEOUT_MS;
  const rejectUnauthorized = config.tlsRejectUnauthorized ?? true;
  const security = config.security;

  const socket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
    if (security === "tls") {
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
        reject(new SmtpTransportError(`Could not connect to SMTP server ${host}:${config.port}: ${err.message}`, { cause: err }));
      });
      sock.once("timeout", () => {
        sock.destroy();
        reject(new SmtpTransportError(`SMTP TLS connection to ${host}:${config.port} timed out.`));
      });
    } else {
      const sock = net.connect({ host, port: config.port, timeout: timeoutMs }, () => resolve(sock));
      onSocket(sock);
      sock.once("error", (err) => {
        reject(new SmtpTransportError(`Could not connect to SMTP server ${host}:${config.port}: ${err.message}`, { cause: err }));
      });
      sock.once("timeout", () => {
        sock.destroy();
        reject(new SmtpTransportError(`SMTP connection to ${host}:${config.port} timed out.`));
      });
    }
  });
  socket.setTimeout(timeoutMs);

  const session = new SmtpLineSession(socket, host);
  try {
    const greeting = await session.readResponse();
    if (greeting.code !== 220) {
      throw new SmtpTransportError(`Unexpected SMTP greeting from ${host} (status ${greeting.code}).`, {
        code: greeting.code,
      });
    }

    const ehloHost = "abrogare.local";
    const ehlo = await session.command(`EHLO ${ehloHost}`, [250], "EHLO");

    if (security === "starttls") {
      const advertisedStarttls = ehlo.lines.some((line) => /\bSTARTTLS\b/i.test(line));
      if (!advertisedStarttls) {
        throw new SmtpTransportError(
          `SMTP server ${host} did not advertise STARTTLS — refusing to send credentials in cleartext.`,
        );
      }
      await session.command("STARTTLS", [220], "STARTTLS");
      await session.upgradeToTls(host, rejectUnauthorized, timeoutMs, onSocket);
      await session.command(`EHLO ${ehloHost}`, [250], "EHLO (post-STARTTLS)");
    }

    const authPayload = Buffer.from(`\u0000${config.username.trim()}\u0000${config.password}`, "utf-8").toString(
      "base64",
    );
    await session.command(`AUTH PLAIN ${authPayload}`, [235], "AUTH");
    return session;
  } catch (err) {
    session.destroy();
    if (err instanceof SmtpTransportError) throw err;
    throw new SmtpTransportError(
      `SMTP handshake/auth failed for ${host}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/** Verifies TLS connectivity and SMTP authentication without sending any mail. */
export async function testSmtpConnection(config: SmtpTransportConfig): Promise<{ ok: true; host: string; port: number }> {
  const session = await openAuthenticatedSmtpSession(config);
  await session.quit();
  return { ok: true, host: config.host.trim().toLowerCase(), port: config.port };
}

/** Sends a single RFC 5322 plain-text email over TLS-enforced SMTP. */
export async function sendSmtpEmail(
  config: SmtpTransportConfig,
  message: SmtpMessage,
): Promise<SmtpSendResult> {
  const { messageId, wireData } = buildRfc5322Message(message);
  const from = message.from.trim();
  const to = message.to.trim();

  const limitMs = Math.min(config.maxDurationMs ?? MAX_SMTP_SEND_MS, MAX_SMTP_SEND_MS);
  const startedAt = Date.now();
  let socket: net.Socket | undefined;
  const limit = setTimeout(() => socket?.destroy(new Error(SEND_TOO_LONG)), limitMs);
  let session: SmtpLineSession | undefined;
  try {
    session = await openAuthenticatedSmtpSession(config, (current) => {
      socket = current;
    });
    await session.command(`MAIL FROM:<${from}>`, [250], "MAIL FROM");
    await session.command(`RCPT TO:<${to}>`, [250, 251], "RCPT TO");
    await session.command("DATA", [354], "DATA");
    // Timers can stop while the computer sleeps, so the clock is checked as well.
    if (Date.now() - startedAt >= limitMs) throw new SmtpTransportError(SEND_TOO_LONG);
    const delivered = await session.sendDataBlock(wireData);
    await session.quit();
    return {
      messageId,
      acceptedAt: new Date().toISOString(),
      serverResponse: delivered.lines[delivered.lines.length - 1] ?? "250 OK",
    };
  } catch (err) {
    session?.destroy();
    if (err instanceof SmtpTransportError) throw err;
    throw new SmtpTransportError(
      `SMTP send failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    clearTimeout(limit);
  }
}
