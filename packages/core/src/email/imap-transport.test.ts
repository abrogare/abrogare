import * as net from "node:net";
import * as tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateLoopbackTestCert } from "./__test-tls.js";
import { syncBrokerRepliesViaImap } from "./email-service.js";
import { replyReviewId } from "./reply-attribution.js";
import {
  extractPlainTextFromEmailBody,
  fetchBrokerRepliesViaImap,
  findSentCopy,
  formatImapSearchDate,
  ImapTransportError,
  isPossibleReply,
  NoSentFolderError,
  saveSentCopy,
  testImapConnection,
} from "./imap-transport.js";
import { buildRfc5322Message } from "./smtp-transport.js";

const servers: tls.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

interface MockMessage {
  seq: number;
  headers: string;
  body: string;
}

function startMockImapsServer(
  messages: MockMessage[],
  matches: (message: MockMessage, search: string) => boolean = () => true,
  rejects?: RegExp,
  drops?: RegExp,
): Promise<{
  port: number;
  commands: string[];
}> {
  const cert = generateLoopbackTestCert();
  const commands: string[] = [];

  const server = tls.createServer({ cert: cert.cert, key: cert.key }, (sock) => {
    sock.write("* OK Mock IMAPS ready\r\n");
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf-8");
      while (true) {
        const nl = buf.indexOf("\r\n");
        if (nl === -1) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        commands.push(line);

        const match = /^(\S+)\s+(.+)$/.exec(line);
        if (!match) continue;
        const [, tag, rest] = match;

        if (/^LOGIN\s+/i.test(rest!)) {
          sock.write(`${tag} OK LOGIN completed\r\n`);
        } else if (/^EXAMINE\s+/i.test(rest!)) {
          sock.write(`* ${messages.length} EXISTS\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
        } else if (drops?.test(rest!)) {
          sock.destroy();
        } else if (rejects?.test(rest!)) {
          sock.write(`${tag} BAD Unsupported command\r\n`);
        } else if (/^SEARCH\s+/i.test(rest!)) {
          const ids = messages.filter((m) => matches(m, rest!)).map((m) => m.seq).join(" ");
          sock.write(`* SEARCH ${ids}\r\n${tag} OK SEARCH completed\r\n`);
        } else if (/^FETCH\s+(\d+)\s+\(BODY\.PEEK\[HEADER/i.test(rest!)) {
          const seq = Number(/^FETCH\s+(\d+)/i.exec(rest!)![1]);
          const msg = messages.find((m) => m.seq === seq);
          const payload = Buffer.from(msg?.headers ?? "", "utf-8");
          sock.write(`* ${seq} FETCH (BODY[HEADER.FIELDS (...)] {${payload.length}}\r\n`);
          sock.write(payload);
          sock.write(`)\r\n${tag} OK FETCH completed\r\n`);
        } else if (/^FETCH\s+(\d+)\s+\(BODY\.PEEK\[TEXT\]\)/i.test(rest!)) {
          const seq = Number(/^FETCH\s+(\d+)/i.exec(rest!)![1]);
          const msg = messages.find((m) => m.seq === seq);
          const payload = Buffer.from(msg?.body ?? "", "utf-8");
          sock.write(`* ${seq} FETCH (BODY[TEXT] {${payload.length}}\r\n`);
          sock.write(payload);
          sock.write(`)\r\n${tag} OK FETCH completed\r\n`);
        } else if (/^LOGOUT$/i.test(rest!)) {
          sock.write(`* BYE Closing\r\n${tag} OK LOGOUT completed\r\n`);
          sock.end();
        } else {
          sock.write(`${tag} BAD Unsupported command\r\n`);
        }
      }
    });
  });

  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ port: (server.address() as net.AddressInfo).port, commands });
    });
  });
}

interface SentMailbox {
  /** LIST answers without the `* LIST ` in front. */
  folders?: string[];
  /** Like `folders`, for a server that marks the Sent folder only if it is asked to. */
  foldersOnRequest?: string[];
  /** Messages that are already in the Sent folder. */
  stored?: string[];
  append?: "refused" | "refused after upload" | "accepted without upload" | "lost before saving" | "lost after saving";
  rejects?: RegExp;
  /** Commands that are never answered. */
  ignores?: RegExp;
}

/** The Message-ID headers of a message, with any line breaks inside them. */
const messageIdHeaders = (message: Buffer) =>
  [...message.toString("utf-8").matchAll(/^Message-ID:[^\n]*(?:\n[ \t][^\n]*)*/gim)]
    .map(([header]) => header.trimEnd())
    .join("\r\n");

/** A mail server with a Sent folder. It records every command and every uploaded byte. */
async function startSentMailbox(mailbox: SentMailbox = {}) {
  const cert = generateLoopbackTestCert();
  const commands: string[] = [];
  const stored = (mailbox.stored ?? []).map((message) => Buffer.from(message, "utf-8"));

  const server = tls.createServer({ cert: cert.cert, key: cert.key }, (sock) => {
    let buffer = Buffer.alloc(0);
    let upload: { tag: string; size: number } | undefined;
    sock.on("error", () => undefined);
    sock.write("* OK Mock IMAPS ready\r\n");

    const answer = (line: string) => {
      const [, tag = "", command = ""] = /^(\S+) (.+)$/.exec(line) ?? [];
      const size = /^APPEND .* \{(\d+)\}$/.exec(command)?.[1];
      if (mailbox.ignores?.test(command)) return;
      if (mailbox.rejects?.test(command)) {
        sock.write(`${tag} NO Not possible\r\n`);
      } else if (size !== undefined) {
        if (mailbox.append === "refused") {
          sock.write(`${tag} NO [OVERQUOTA] Mailbox is full\r\n`);
          return;
        }
        if (mailbox.append === "accepted without upload") {
          sock.write(`${tag} OK Done\r\n`);
          return;
        }
        upload = { tag, size: Number(size) };
        sock.write("+ Ready for the message\r\n");
      } else if (command === "CAPABILITY") {
        const canMark = mailbox.foldersOnRequest ? " SPECIAL-USE" : "";
        sock.write([`* CAPABILITY IMAP4rev1 CREATE-SPECIAL-USE${canMark}`, `${tag} OK Done`, ""].join("\r\n"));
      } else if (command === 'LIST "" "*"' || (mailbox.foldersOnRequest && command === 'LIST "" "*" RETURN (SPECIAL-USE)')) {
        const folders = (command.endsWith(")") ? mailbox.foldersOnRequest : mailbox.folders) ??
          [String.raw`(\HasNoChildren \Sent) "/" "Sent"`];
        sock.write([...folders.map((folder) => `* LIST ${folder}`), `${tag} OK Done`, ""].join("\r\n"));
      } else if (command.startsWith("SEARCH HEADER Message-ID ")) {
        const id = /"(.*)"$/.exec(command)?.[1] ?? "";
        // Like a real server, this finds any header that contains the text, in upper or lower case.
        const found = stored.flatMap((message, i) =>
          messageIdHeaders(message).toLowerCase().includes(id.toLowerCase()) ? [i + 1] : [],
        );
        sock.write(`* SEARCH ${found.join(" ")}\r\n${tag} OK Done\r\n`);
      } else if (/^FETCH [\d,]+ \(BODY\.PEEK\[HEADER\.FIELDS \(MESSAGE-ID\)\]\)$/.test(command)) {
        const answers = command.split(" ")[1]!.split(",").map((number) => {
          const headers = `${messageIdHeaders(stored[Number(number) - 1]!)}\r\n\r\n`;
          return `${asLiteral(`* ${number} FETCH (BODY[HEADER.FIELDS (MESSAGE-ID)]`, headers)})`;
        });
        sock.write([...answers, `${tag} OK Done`, ""].join("\r\n"));
      } else if (/^(LOGIN|EXAMINE|LOGOUT)\b/.test(command)) {
        sock.write(`${tag} OK Done\r\n`);
      } else {
        sock.write(`${tag} BAD Unsupported command\r\n`);
      }
    };

    sock.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        if (upload) {
          if (buffer.length < upload.size + 2) return;
          const { tag, size } = upload;
          upload = undefined;
          if (mailbox.append === "lost before saving") return void sock.destroy();
          if (mailbox.append === "refused after upload") {
            sock.write(`${tag} NO Message was refused\r\n`);
          } else {
            stored.push(Buffer.from(buffer.subarray(0, size)));
            if (mailbox.append === "lost after saving") return void sock.destroy();
            sock.write(`${tag} OK [APPENDUID 1 1] Done\r\n`);
          }
          buffer = buffer.subarray(size + 2);
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end === -1) return;
        const line = buffer.subarray(0, end).toString("utf-8");
        buffer = buffer.subarray(end + 2);
        commands.push(line.replace(/^\S+ /, ""));
        answer(line);
      }
    });
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    commands,
    stored,
    mailbox,
    config: {
      host: "127.0.0.1",
      port: (server.address() as net.AddressInfo).port,
      username: "optout@example.com",
      password: "test-pw",
      tlsRejectUnauthorized: false,
    },
  };
}

/** A folder whose name the server sends as a literal, which may hold any text. */
const asLiteral = (start: string, name: string) => [`${start} {${Buffer.byteLength(name)}}`, name].join("\r\n");

describe("sent letters in the mailbox", () => {
  const letter = {
    from: "optout@example.com",
    to: "privacy@broker.example",
    subject: "Löschantrag [Ref: req-a1b2c3d4]",
    text: "Grüße\n.a line that starts with a dot\nA0004 OK not an answer\n+ not an answer either",
    messageId: "<req-a1b2c3d4.1@example.com>",
    date: "2026-12-28T12:00:00.000Z",
  };
  const copy = buildRfc5322Message(letter).plainMessage;
  const appends = (commands: string[]) => commands.filter((command) => command.startsWith("APPEND"));

  it("Spec 033 AC-1: saves exactly the letter that was sent, marked as read", async () => {
    const { config, commands, stored } = await startSentMailbox();
    await expect(saveSentCopy(config, letter)).resolves.toBe("saved");
    expect(stored.map((message) => message.toString("utf-8"))).toEqual([copy]);
    expect(appends(commands)).toEqual([String.raw`APPEND "Sent" (\Seen) {${Buffer.byteLength(copy)}}`]);
  });

  it.each([
    { name: "the marked folder", folders: [String.raw`(\Sent) "/" "Gesendet"`, `() "/" "Sent"`], expected: "Gesendet" },
    { name: "a marked name with quotes", folders: [String.raw`(\Sent) "/" "My \"Sent\""`], expected: 'My "Sent"' },
    { name: "a folder named Sent", folders: [`() "/" "INBOX"`, `() "/" "Sent"`, `() "/" "Old/Sent"`], expected: "Sent" },
    { name: "a name without quotes", folders: ["() NIL SENT"], expected: "SENT" },
    { name: "a folder inside the inbox", folders: [`() "." "INBOX"`, `() "." "INBOX.Sent"`], expected: "INBOX.Sent" },
    { name: "a name sent as a literal", folders: [asLiteral(String.raw`(\Sent) "/"`, 'My "Sent"')], expected: 'My "Sent"' },
  ])("Spec 033 AC-1: saves to $name", async ({ folders, expected }) => {
    const { config, commands, stored } = await startSentMailbox({ folders });
    await saveSentCopy(config, letter);
    expect(stored).toHaveLength(1);
    expect(appends(commands)[0]).toContain(`APPEND "${expected.replaceAll('"', String.raw`\"`)}" `);
    await expect(testImapConnection(config)).resolves.toMatchObject({ ok: true, sentFolder: expected });
  });

  it("Spec 033 AC-1: asks for the mark if the server gives it only on request", async () => {
    const { config, commands } = await startSentMailbox({
      folders: [`() "/" "Gesendet"`, `() "/" "Sent"`],
      foldersOnRequest: [String.raw`(\Sent) "/" "Gesendet"`, `() "/" "Sent"`],
    });
    await saveSentCopy(config, letter);
    expect(appends(commands)).toEqual([expect.stringMatching(/^APPEND "Gesendet" /)]);
    await expect(testImapConnection(config)).resolves.toMatchObject({ ok: true, sentFolder: "Gesendet" });
  });

  it.each([
    { name: "there is none", folders: [`() "/" "INBOX"`, `() "/" "Old/Sent"`] },
    { name: "two are marked", folders: [String.raw`(\Sent) "/" "Sent"`, String.raw`(\Sent) "/" "Sent Items"`] },
    { name: "two have the name", folders: [`() "/" "Sent"`, `() "/" "INBOX/Sent"`] },
    { name: "it cannot hold messages", folders: [String.raw`(\Noselect \Sent) "/" "Sent"`] },
    {
      name: "two are marked, one of them as a literal",
      folders: [String.raw`(\Sent) "/" "Sent"`, asLiteral(String.raw`(\Sent) "/"`, "Sent Items")],
    },
    { name: "another folder cannot be read", folders: [String.raw`(\Sent) "/" "Sent"`, String.raw`(\Sent) "/" Sent Items`] },
    { name: "its name has a line break", folders: [asLiteral(String.raw`(\Sent) "/"`, "Sent\r\nA9 DELETE INBOX")] },
  ])("Spec 033 AC-5: uploads nothing if the Sent folder is unclear because $name", async ({ folders }) => {
    const { config, commands } = await startSentMailbox({ folders });
    await expect(saveSentCopy(config, letter)).rejects.toBeInstanceOf(NoSentFolderError);
    await expect(findSentCopy(config, letter.messageId)).rejects.toBeInstanceOf(NoSentFolderError);
    expect(appends(commands)).toEqual([]);

    const tested = await testImapConnection(config);
    expect(tested).toMatchObject({ ok: true });
    expect(tested.sentFolder).toBeUndefined();
  });

  it("Spec 033 AC-2: uploads nothing if the letter is already there", async () => {
    const { config, commands, stored } = await startSentMailbox({ stored: [copy] });
    await expect(saveSentCopy(config, letter)).resolves.toBe("already_there");
    expect(appends(commands)).toEqual([]);
    expect(stored).toHaveLength(1);
  });

  it("Spec 033 AC-2: another try after a lost answer does not add a second copy", async () => {
    const server = await startSentMailbox({ append: "lost after saving" });
    await expect(saveSentCopy(server.config, letter)).rejects.toBeInstanceOf(ImapTransportError);
    delete server.mailbox.append;
    await expect(saveSentCopy(server.config, letter)).resolves.toBe("already_there");
    expect(server.stored).toHaveLength(1);
  });

  it.each([/^SEARCH/, /^APPEND/])("Spec 033 AC-2: uploads nothing if it is stopped during %s", async (ignores) => {
    const { config, commands, stored } = await startSentMailbox({ ignores });
    const stop = new AbortController();
    const saving = expect(saveSentCopy(config, letter, stop.signal)).rejects.toBeInstanceOf(ImapTransportError);
    await vi.waitFor(() => expect(commands).toContainEqual(expect.stringMatching(ignores)), { timeout: 5_000 });
    stop.abort();
    await saving;
    expect(stored).toEqual([]);
    expect(commands.at(-1)).toMatch(ignores);
  }, 10_000);

  it("Spec 033 AC-2: does not even connect if it was stopped before", async () => {
    const { config, commands } = await startSentMailbox();
    await expect(saveSentCopy(config, letter, AbortSignal.abort())).rejects.toBeInstanceOf(ImapTransportError);
    expect(commands).toEqual([]);
  });

  it("Spec 033 AC-2: uploads nothing if it cannot look first", async () => {
    const { config, commands } = await startSentMailbox({ rejects: /^SEARCH/ });
    await expect(saveSentCopy(config, letter)).rejects.toBeInstanceOf(ImapTransportError);
    expect(appends(commands)).toEqual([]);
  });

  it.each(["refused", "refused after upload", "accepted without upload", "lost before saving"] as const)(
    "Spec 033 AC-3: an upload that is %s fails and works on the next try",
    async (append) => {
      const server = await startSentMailbox({ append });
      await expect(saveSentCopy(server.config, letter)).rejects.toBeInstanceOf(ImapTransportError);
      expect(server.stored).toEqual([]);
      delete server.mailbox.append;
      await expect(saveSentCopy(server.config, letter)).resolves.toBe("saved");
      expect(server.stored).toHaveLength(1);
    },
  );

  it("Spec 033 AC-4: finds a letter by its Message-ID, and only that one", async () => {
    const { config } = await startSentMailbox({ stored: [copy] });
    await expect(findSentCopy(config, letter.messageId)).resolves.toBe(true);
    await expect(findSentCopy(config, "<req-a1b2c3d4.2@example.com>")).resolves.toBe(false);
  });

  it.each([
    { name: "the ID in a comment", header: `Message-ID: <other@example.com> (was ${letter.messageId})` },
    { name: "the ID in capital letters", header: `Message-ID: ${letter.messageId.toUpperCase()}` },
    { name: "two IDs", header: `Message-ID: <other@example.com>\r\nMessage-ID: ${letter.messageId}` },
  ])("Spec 033 AC-4: a message with $name is not the letter", async ({ header }) => {
    const other = copy.replace(`Message-ID: ${letter.messageId}`, header);
    const { config, stored } = await startSentMailbox({ stored: [other] });
    await expect(findSentCopy(config, letter.messageId)).resolves.toBe(false);
    await expect(saveSentCopy(config, letter)).resolves.toBe("saved");
    expect(stored).toHaveLength(2);
  });

  it("Spec 033 AC-4: finds a letter whose Message-ID starts on a new line", async () => {
    const { config } = await startSentMailbox({ stored: [copy.replace("Message-ID: ", "Message-ID:\r\n ")] });
    await expect(findSentCopy(config, letter.messageId)).resolves.toBe(true);
  });

  it("Spec 033 AC-4: a lookup ends at once when it is stopped", async () => {
    const { config, commands } = await startSentMailbox({ ignores: /^SEARCH/ });
    const stop = new AbortController();
    const looking = expect(findSentCopy(config, letter.messageId, stop.signal)).rejects.toThrow(/was stopped/);
    await vi.waitFor(() => expect(commands).toContainEqual(expect.stringMatching(/^SEARCH/)), { timeout: 5_000 });
    stop.abort();
    await looking;
  }, 10_000);

  it.each([/^LOGIN/, /^LIST/, /^EXAMINE/, /^SEARCH/, /^FETCH/])(
    "Spec 033 AC-4: a lookup that fails at %s does not count as not found",
    async (rejects) => {
      const { config } = await startSentMailbox({ stored: [copy], rejects });
      await expect(findSentCopy(config, letter.messageId)).rejects.toBeInstanceOf(ImapTransportError);
    },
  );

  it("Spec 033 AC-4: a lookup ends at its time limit", async () => {
    const { config } = await startSentMailbox({ ignores: /^SEARCH/ });
    const startedAt = Date.now();
    await expect(findSentCopy({ ...config, maxDurationMs: 300 }, letter.messageId)).rejects.toThrow(/took too long/);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("Spec 033 AC-5: the only command that changes the mailbox is APPEND to Sent", async () => {
    const { config, commands } = await startSentMailbox();
    await testImapConnection(config);
    await findSentCopy(config, letter.messageId);
    await saveSentCopy(config, letter);
    await saveSentCopy(config, letter);

    const changes = commands.filter((command) => !/^(LOGIN|CAPABILITY|LIST|EXAMINE|SEARCH|LOGOUT)\b|^FETCH [\d,]+ \(BODY\.PEEK\[/.test(command));
    expect(changes).toEqual([expect.stringMatching(/^APPEND "Sent" /)]);
  });

  it("the connection test still passes if the server cannot list folders", async () => {
    const { config } = await startSentMailbox({ rejects: /^LIST/ });
    const tested = await testImapConnection(config);
    expect(tested).toMatchObject({ ok: true, mailbox: "INBOX" });
    expect(tested.sentFolder).toBeUndefined();
  });
});

describe("imap-transport", () => {
  it("Spec 030 AC-1: a reply in the sent email's thread is found, whoever sent it", async () => {
    const sentId = "<smtp-assigned@mail.example>";
    const headers = [
      "From: desk@vendor.example",
      "To: optout@example.com",
      "Subject: Request completed",
      `In-Reply-To: ${sentId}`,
      "Message-ID: <reply@vendor.example>",
    ].join("\r\n");
    const { port } = await startMockImapsServer(
      [{ seq: 1, headers, body: "We have deleted your listing from our database." }],
      (_message, search) => search.includes(`OR HEADER In-Reply-To "${sentId}" HEADER References "${sentId}"`),
    );
    const replies = await fetchBrokerRepliesViaImap(
      { host: "127.0.0.1", port, username: "optout@example.com", password: "test-pw", tlsRejectUnauthorized: false },
      { referenceId: "req-a1b2c3d4", sentMessageId: sentId, brokerDomain: "spokeo.example" },
    );
    expect(replies.map((reply) => reply.messageId)).toEqual(["<reply@vendor.example>"]);
  });

  describe("when the server rejects a search", () => {
    const headers = [
      "From: privacy@spokeo.example",
      "To: optout+spokeo@example.com",
      "Subject: Request completed",
      "Message-ID: <reply@spokeo.example>",
    ].join("\r\n");
    const fetchWithRejected = async (matchedBy: string, rejects: RegExp) => {
      const { port } = await startMockImapsServer(
        [{ seq: 1, headers, body: "Deleted." }],
        (_message, search) => search.includes(matchedBy),
        rejects,
      );
      return fetchBrokerRepliesViaImap(
        { host: "127.0.0.1", port, username: "optout@example.com", password: "test-pw", tlsRejectUnauthorized: false },
        {
          replyAlias: "optout+spokeo@example.com",
          referenceId: "req-a1b2c3d4",
          sentMessageId: "<sent@example.com>",
          brokerDomain: "spokeo.example",
        },
      );
    };

    it.each([" TO ", " FROM "])("Spec 030 AC-1: a failed thread search keeps what the%ssearch finds", async (matchedBy) => {
      const replies = await fetchWithRejected(matchedBy, /^SEARCH .* OR HEADER /);
      expect(replies.map((reply) => reply.messageId)).toEqual(["<reply@spokeo.example>"]);
    });

    it("Spec 030 AC-1: any other failed search is still reported", async () => {
      await expect(fetchWithRejected(" TO ", /^SEARCH .* FROM /)).rejects.toThrow("IMAP SEARCH failed");
    });

    it("Spec 030 AC-1: a connection lost during the thread search is not reported as no replies", async () => {
      const { port } = await startMockImapsServer([], () => false, undefined, /^SEARCH .* OR HEADER /);
      const fetching = fetchBrokerRepliesViaImap(
        { host: "127.0.0.1", port, username: "optout@example.com", password: "test-pw", tlsRejectUnauthorized: false },
        { sentMessageId: "<sent@example.com>" },
      );
      await expect(fetching).rejects.toThrow();
    });
  });

  it("Spec 030 AC-1: a full search does not hide a reply that another search finds", async () => {
    const message = (seq: number, to: string, extra: string[] = []) => ({
      seq,
      headers: ["From: privacy@spokeo.example", `To: ${to}`, `Message-ID: <reply-${seq}@spokeo.example>`, ...extra].join("\r\n"),
      body: "We have deleted your listing from our database.",
    });
    const answersOurEmail = message(1, "other@example.com", ["In-Reply-To: <sent@example.com>"]);
    const sentToAlias = Array.from({ length: 20 }, (_, index) => message(index + 2, "optout+spokeo@example.com"));
    const newest = message(22, "other@example.com");
    const { port } = await startMockImapsServer([answersOurEmail, ...sentToAlias, newest], (mail, search) => {
      if (search.includes(" OR HEADER ")) return mail === answersOurEmail;
      if (search.includes(" TO ")) return sentToAlias.includes(mail as (typeof sentToAlias)[number]);
      return search.includes(" FROM ") && mail === newest;
    });
    const replies = await fetchBrokerRepliesViaImap(
      { host: "127.0.0.1", port, username: "optout@example.com", password: "test-pw", tlsRejectUnauthorized: false },
      {
        replyAlias: "optout+spokeo@example.com",
        referenceId: "req-aaaaaaaa",
        sentMessageId: "<sent@example.com>",
        brokerDomain: "spokeo.example",
        maxMessages: 5,
      },
    );
    // The five newest from the full search, and everything the other two found.
    expect(replies.map((reply) => reply.seq)).toEqual([22, 21, 20, 19, 18, 17, 1]);
  });

  it("Spec 030 AC-7: a chosen reply is found behind more newer mail than one check reads", async () => {
    const messageAt = (seq: number) => ({
      seq,
      messageId: `<reply-${seq}@spokeo.example>`,
      from: "privacy@spokeo.example",
      to: "optout+spokeo@example.com",
      subject: "Request completed",
      text: "We have deleted your listing from our database.",
    });
    const { port } = await startMockImapsServer(
      Array.from({ length: 40 }, (_, index) => messageAt(index + 1)).map((message) => ({
        seq: message.seq,
        headers: [
          `From: ${message.from}`,
          `To: ${message.to}`,
          `Subject: ${message.subject}`,
          `Message-ID: ${message.messageId}`,
        ].join("\r\n"),
        body: message.text,
      })),
      // Only the first message had arrived when the question was saved.
      ({ seq }, search) => seq === 1 || !search.includes(" BEFORE 12-Dec-2026 "),
    );
    const sentAt = "2026-12-01T12:00:00.000Z";
    const existingRequest = {
      ref: "req-a1b2c3d4",
      state: "sent" as const,
      sentAt,
      dueAt: "2027-01-15T12:00:00.000Z",
      refusalCount: 0,
      lastUpdatedAt: sentAt,
      replyAlias: "optout+spokeo@example.com",
    };
    const target = { personId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", brokerId: "spokeo" };
    const assignReplyId = replyReviewId(messageAt(1));
    const result = await syncBrokerRepliesViaImap({
      transport: {
        imapConfigured: true,
        smtpConfigured: false,
        maxEmailsPerDay: 15,
        aliasStrategy: "plus_subaddress",
        imap: { host: "127.0.0.1", port, username: "optout@example.com", password: "test-pw", tlsRejectUnauthorized: false },
      },
      brokerComplianceEmail: "privacy@spokeo.example",
      ...target,
      existingRequest,
      attribution: {
        requests: [{ ...target, request: existingRequest, complianceEmail: "privacy@spokeo.example" }],
        resolveComplianceEmail: () => "privacy@spokeo.example",
        reviews: [
          {
            id: assignReplyId,
            status: "pending",
            candidates: [{ ...target, ref: existingRequest.ref }],
            createdAt: "2026-12-10T12:00:00.000Z",
          },
        ],
      },
      assignReplyId,
    });
    expect([result.assignment, result.updatedRequest.state]).toEqual(["applied", "done_claimed"]);
  });

  it("formats IMAP SEARCH dates in RFC 3501 dd-Mon-yyyy UTC form", () => {
    expect(formatImapSearchDate(new Date("2026-12-05T14:00:00Z"))).toBe("5-Dec-2026");
  });

  it("extracts text/plain from multipart/alternative and decodes quoted-printable", () => {
    const rawBody = [
      "--b123",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Your deletion request has been completed.=0ATicket #SPK-99102.",
      "--b123",
      "Content-Type: text/html; charset=UTF-8",
      "",
      "<p>HTML version</p>",
      "--b123--",
    ].join("\r\n");

    const text = extractPlainTextFromEmailBody(rawBody, {
      "content-type": 'multipart/alternative; boundary="b123"',
    });
    expect(text).toContain("Your deletion request has been completed.");
    expect(text).toContain("Ticket #SPK-99102.");
    expect(text).not.toContain("<p>");
  });

  it("opens INBOX read-only with EXAMINE and BODY.PEEK and filters out unrelated mail", async () => {
    const { port, commands } = await startMockImapsServer([
      {
        seq: 1,
        headers: [
          "From: newsletter@unrelated.example",
          "To: optout@example.com",
          "Subject: Weekly deals",
          "Message-ID: <promo-1@unrelated.example>",
          "Content-Type: text/plain; charset=UTF-8",
        ].join("\r\n"),
        body: "Buy stuff now!",
      },
      {
        seq: 2,
        headers: [
          "From: Privacy Team <privacy@spokeo.com>",
          "To: optout_spokeo@example.com",
          "Subject: Re: Data Deletion Request [Ref: req-a1b2c3d4]",
          "Message-ID: <reply-2@spokeo.example.com>",
          "In-Reply-To: <req-a1b2c3d4.abcd@example.com>",
          "Content-Type: text/plain; charset=UTF-8",
        ].join("\r\n"),
        body: "We have removed your record from Spokeo. Ticket #SPK-44210.",
      },
    ]);

    const replies = await fetchBrokerRepliesViaImap(
      {
        host: "127.0.0.1",
        port,
        username: "optout@example.com",
        password: "test-pw",
        tlsRejectUnauthorized: false,
      },
      {
        replyAlias: "optout_spokeo@example.com",
        referenceId: "req-a1b2c3d4",
        sentMessageId: "<req-a1b2c3d4.abcd@example.com>",
        brokerDomain: "spokeo.com",
      },
    );

    expect(replies).toHaveLength(1);
    expect(replies[0]!.messageId).toBe("<reply-2@spokeo.example.com>");
    expect(replies[0]!.text).toContain("SPK-44210");
    // Must strictly use read-only EXAMINE + BODY.PEEK (never mutates mailbox \Seen flags)
    expect(commands.some((c) => /\bEXAMINE\b/.test(c))).toBe(true);
    expect(commands.some((c) => /\bSELECT\b/.test(c))).toBe(false);
    expect(commands.some((c) => c.includes("BODY.PEEK"))).toBe(true);
  });

  it("verifies read-only IMAPS login with testImapConnection", async () => {
    const { port } = await startMockImapsServer([]);
    const ok = await testImapConnection({
      host: "127.0.0.1",
      port,
      username: "optout@example.com",
      password: "test-pw",
      tlsRejectUnauthorized: false,
    });
    expect(ok).toEqual({ ok: true, host: "127.0.0.1", port, mailbox: "INBOX" });
  });

  it("isPossibleReply rejects unrelated inbox messages", () => {
    expect(
      isPossibleReply(
        {
          seq: 1,
          from: "alerts@bank.example",
          to: "user@example.com",
          subject: "Statement ready",
          text: "Your statement is ready.",
        },
        {
          replyAlias: "optout_spokeo@example.com",
          referenceId: "req-a1b2c3d4",
          brokerDomain: "spokeo.com",
        },
      ),
    ).toBe(false);
  });

  it("Spec 030 AC-1: isPossibleReply keeps a reply whose thread headers alone hold the reference", () => {
    const reply = {
      seq: 1,
      from: "no-reply@vendor.example",
      to: "optout@example.com",
      subject: "Your request",
      text: "Done.",
    };
    // The saved Message-ID is the follow-up's. This reply answers the first letter.
    const query = { referenceId: "req-a1b2c3d4", sentMessageId: "<req-a1b2c3d4.0002@example.com>", brokerDomain: "spokeo.com" };
    expect(isPossibleReply({ ...reply, inReplyTo: "<req-a1b2c3d4.0001@example.com>" }, query)).toBe(true);
    expect(isPossibleReply({ ...reply, references: "<req-a1b2c3d4.0001@example.com>" }, query)).toBe(true);
    expect(isPossibleReply({ ...reply, inReplyTo: "<req-99999999.0001@example.com>" }, query)).toBe(false);
  });

  it("strips malformed script/style end tags and avoids double-unescaping HTML entities", () => {
    const html = [
      "<html><body>",
      "<script>alert('xss')</script >",
      "<style>body { color: red; }</style >",
      "<p>Your record has been removed &amp;lt;confirmed&amp;gt;.</p>",
      "</body></html>",
    ].join("");
    const text = extractPlainTextFromEmailBody(html, { "content-type": "text/html; charset=utf-8" });
    expect(text).not.toContain("alert");
    expect(text).not.toContain("color: red");
    expect(text).toContain("Your record has been removed &lt;confirmed&gt;.");
  });
});
