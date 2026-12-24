import * as net from "node:net";
import * as tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { generateLoopbackTestCert } from "./__test-tls.js";
import {
  extractPlainTextFromEmailBody,
  fetchBrokerRepliesViaImap,
  formatImapSearchDate,
  isPossibleReply,
  testImapConnection,
} from "./imap-transport.js";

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

function startMockImapsServer(messages: MockMessage[]): Promise<{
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
        } else if (/^SEARCH\s+/i.test(rest!)) {
          const ids = messages.map((m) => m.seq).join(" ");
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

describe("imap-transport", () => {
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
