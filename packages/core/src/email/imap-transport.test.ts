import * as net from "node:net";
import * as tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { generateLoopbackTestCert } from "./__test-tls.js";
import { syncBrokerRepliesViaImap } from "./email-service.js";
import { replyReviewId } from "./reply-attribution.js";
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
