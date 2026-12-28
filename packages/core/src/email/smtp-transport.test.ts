import * as net from "node:net";
import * as tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateLoopbackTestCert } from "./__test-tls.js";
import {
  buildRfc5322Message,
  sendSmtpEmail,
  SmtpTransportError,
  testSmtpConnection,
} from "./smtp-transport.js";

interface CapturedSmtpSession {
  commands: string[];
  data: string;
  upgradedToTls: boolean;
}

const servers: Array<net.Server | tls.Server> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

function attachMockSmtpHandler(
  sock: net.Socket | tls.TLSSocket,
  capture: CapturedSmtpSession,
  opts: {
    advertiseStarttls?: boolean;
    tlsMaterial?: { cert: string; key: string };
    rejectAuth?: boolean;
    /** What happens to the letter instead of a 250 answer. */
    letter?: "refuse-550" | "refuse-451" | "odd-250-class" | "drop-after" | "drop-before";
    /** Where the server keeps the connection open without ever finishing its answer. */
    neverFinishes?: "greeting" | "STARTTLS" | "letter" | "QUIT";
    /** Called when the client asks to hand over the letter. */
    onDataCommand?: () => void;
  },
): void {
  const keepBusy = (line: string): void => {
    const timer = setInterval(() => sock.write(`${line}\r\n`), 20);
    sock.on("close", () => clearInterval(timer));
  };
  let buf = "";
  let inData = false;
  let dataBuf = "";

  const handleChunk = (chunk: Buffer): void => {
    buf += chunk.toString("utf-8");
    while (true) {
      if (inData) {
        const endIdx = buf.indexOf("\r\n.\r\n");
        if (endIdx === -1) return;
        dataBuf += buf.slice(0, endIdx);
        buf = buf.slice(endIdx + 5);
        inData = false;
        capture.data = dataBuf;
        if (opts.neverFinishes === "letter") {
          keepBusy("250-Still checking");
          return;
        }
        if (opts.letter === "drop-after") {
          sock.destroy();
          return;
        }
        if (opts.letter === "refuse-550") sock.write("550 5.7.1 Refused\r\n");
        else if (opts.letter === "refuse-451") sock.write("451 4.3.0 Try again later\r\n");
        else if (opts.letter === "odd-250-class") sock.write("252 2.0.0 Maybe\r\n");
        else sock.write("250 2.0.0 OK queued\r\n");
        continue;
      }

      const nl = buf.indexOf("\r\n");
      if (nl === -1) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 2);
      capture.commands.push(line);

      if (/^EHLO\b/i.test(line)) {
        if (opts.advertiseStarttls && !capture.upgradedToTls) {
          sock.write("250-mock.local\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n");
        } else {
          sock.write("250-mock.local\r\n250 AUTH PLAIN\r\n");
        }
      } else if (/^STARTTLS$/i.test(line) && opts.tlsMaterial) {
        sock.write("220 Ready to start TLS\r\n");
        sock.off("data", handleChunk);
        if (opts.neverFinishes === "STARTTLS") return;
        const tlsSock = new tls.TLSSocket(sock, {
          isServer: true,
          cert: opts.tlsMaterial.cert,
          key: opts.tlsMaterial.key,
        });
        capture.upgradedToTls = true;
        attachMockSmtpHandler(tlsSock, capture, { ...opts, advertiseStarttls: false });
        return;
      } else if (/^AUTH PLAIN /i.test(line)) {
        if (opts.rejectAuth) sock.write("535 5.7.8 Authentication failed\r\n");
        else sock.write("235 2.7.0 Authentication successful\r\n");
      } else if (/^MAIL FROM:/i.test(line)) {
        sock.write("250 2.1.0 OK\r\n");
      } else if (/^RCPT TO:/i.test(line)) {
        sock.write("250 2.1.5 OK\r\n");
      } else if (/^DATA$/i.test(line)) {
        if (opts.letter === "drop-before") {
          sock.destroy();
          return;
        }
        inData = true;
        opts.onDataCommand?.();
        sock.write("354 End data with <CR><LF>.<CR><LF>\r\n");
      } else if (/^QUIT$/i.test(line)) {
        if (opts.neverFinishes === "QUIT") return;
        sock.write("221 2.0.0 Bye\r\n");
        sock.end();
      } else {
        sock.write("500 Unknown command\r\n");
      }
    }
  };

  sock.on("data", handleChunk);
  if (opts.neverFinishes === "greeting") {
    keepBusy("220-Please wait");
  } else if (!capture.upgradedToTls) {
    sock.write("220 mock.local ESMTP ready\r\n");
  }
}

describe("smtp-transport", () => {
  it("dot-stuffs leading periods and encodes non-ASCII subjects cleanly", () => {
    const { messageId, wireData } = buildRfc5322Message({
      from: "optout_spokeo@example.com",
      to: "privacy@spokeo.com",
      subject: "Deletion Request — Ref req-1234abcd",
      text: "Hello\n.leading dot line\n..double dot\nDone",
      inReplyTo: "<orig@example.com>",
      references: ["<orig@example.com>"],
    });

    expect(messageId).toMatch(/^<[^@\s]+@example\.com>$/);
    expect(wireData).toContain("Subject: =?UTF-8?B?");
    expect(wireData).toContain("In-Reply-To: <orig@example.com>\r\n");
    expect(wireData).toContain("References: <orig@example.com>\r\n");
    expect(wireData).toContain("\r\n..leading dot line\r\n...double dot\r\n");
    expect(wireData.endsWith("\r\n.\r\n")).toBe(true);
  });

  describe("the copy of a letter for the Sent folder", () => {
    const letter = {
      from: "optout_spokeo@example.com",
      to: "privacy@broker.example",
      subject: "Löschantrag — Ref req-1234abcd",
      text: "Grüße\n.leading dot line\n..double dot\n.\nDone",
      messageId: "<req-1234abcd.1@example.com>",
      date: "2026-12-28T12:00:00.000Z",
    };

    it("Spec 033 AC-1: the copy is the letter as the mail server reads it", () => {
      const { wireData, plainMessage } = buildRfc5322Message(letter);

      // A mail server drops the final dot line, and one dot from each line that starts with one.
      const lines = wireData.split("\n").slice(0, -2);
      const received = lines.map((line) => (line.startsWith(".") ? line.slice(1) : line)).join("\n");
      expect(plainMessage).toBe(`${received}\n`);
      expect(plainMessage.split("\n").map((line) => line.trimEnd())).toEqual(
        expect.arrayContaining(["Grüße", ".leading dot line", "..double dot", ".", "Done"]),
      );
    });

    it("Spec 033 AC-1: a stored letter gives the same message later", () => {
      vi.useFakeTimers({ now: new Date("2026-12-28T12:00:05.000Z") });
      try {
        const sent = buildRfc5322Message(letter);
        vi.setSystemTime(new Date("2026-12-31T08:00:00.000Z"));
        const copy = buildRfc5322Message(JSON.parse(JSON.stringify(letter)) as typeof letter);

        expect(copy).toEqual(sent);
        expect(copy.plainMessage).toContain("Date: Mon, 28 Dec 2026 12:00:00 GMT");
      } finally {
        vi.useRealTimers();
      }
    });

    it("refuses a date that is not a date", () => {
      expect(() => buildRfc5322Message({ ...letter, date: "yesterday" })).toThrow(SmtpTransportError);
    });
  });

  it("rejects header injection before touching the network", () => {
    expect(() =>
      buildRfc5322Message({
        from: "optout@example.com",
        to: "privacy@spokeo.com",
        subject: "Hi\r\nBcc: attacker@evil.example",
        text: "Body",
      }),
    ).toThrow(SmtpTransportError);
  });

  it("delivers an authenticated email over implicit TLS (port 465 mode)", async () => {
    const cert = generateLoopbackTestCert();
    const capture: CapturedSmtpSession = { commands: [], data: "", upgradedToTls: false };
    const server = tls.createServer({ cert: cert.cert, key: cert.key }, (sock) => {
      attachMockSmtpHandler(sock, capture, {});
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;

    const result = await sendSmtpEmail(
      {
        host: "127.0.0.1",
        port,
        security: "tls",
        username: "optout@example.com",
        password: "test-pw",
        tlsRejectUnauthorized: false,
      },
      {
        from: "optout_spokeo@example.com",
        to: "privacy@spokeo.com",
        subject: "Data Deletion Request [Ref: req-a1b2c3d4]",
        text: "Please delete my record.\n.Dot line test.",
      },
    );

    expect(result.messageId).toMatch(/^<.+@example\.com>$/);
    expect(result.serverResponse).toContain("250");
    expect(capture.commands.some((c) => c.startsWith("AUTH PLAIN "))).toBe(true);
    expect(capture.commands).toContain("MAIL FROM:<optout_spokeo@example.com>");
    expect(capture.commands).toContain("RCPT TO:<privacy@spokeo.com>");
    expect(capture.data).toContain("Subject: Data Deletion Request [Ref: req-a1b2c3d4]");
    expect(capture.data).toContain("..Dot line test.");
  });

  it("upgrades to TLS via STARTTLS before sending AUTH PLAIN (port 587 mode)", async () => {
    const cert = generateLoopbackTestCert();
    const capture: CapturedSmtpSession = { commands: [], data: "", upgradedToTls: false };
    const server = net.createServer((sock) => {
      attachMockSmtpHandler(sock, capture, { advertiseStarttls: true, tlsMaterial: cert });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;

    const ok = await testSmtpConnection({
      host: "127.0.0.1",
      port,
      security: "starttls",
      username: "optout@example.com",
      password: "test-pw",
      tlsRejectUnauthorized: false,
    });

    expect(ok).toEqual({ ok: true, host: "127.0.0.1", port });
    expect(capture.upgradedToTls).toBe(true);
    const starttlsIdx = capture.commands.indexOf("STARTTLS");
    const authIdx = capture.commands.findIndex((c) => c.startsWith("AUTH PLAIN "));
    expect(starttlsIdx).toBeGreaterThan(-1);
    expect(authIdx).toBeGreaterThan(starttlsIdx);
  });

  it("fails closed and never transmits credentials when STARTTLS is not advertised", async () => {
    const capture: CapturedSmtpSession = { commands: [], data: "", upgradedToTls: false };
    const server = net.createServer((sock) => {
      attachMockSmtpHandler(sock, capture, { advertiseStarttls: false });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;

    await expect(
      testSmtpConnection({
        host: "127.0.0.1",
        port,
        security: "starttls",
        username: "optout@example.com",
        password: "clear-pw",
        tlsRejectUnauthorized: false,
      }),
    ).rejects.toThrow(/STARTTLS/i);

    expect(capture.commands.some((c) => c.includes("AUTH"))).toBe(false);
  });

  it.each([
    { letter: "refuse-550", mayHaveSent: false, code: 550 },
    { letter: "refuse-451", mayHaveSent: false, code: 451 },
    { letter: "drop-before", mayHaveSent: false, code: undefined },
    { letter: "drop-after", mayHaveSent: true, code: undefined },
    { letter: "odd-250-class", mayHaveSent: true, code: 252 },
  ] as const)(
    "Spec 032 AC-4: says whether the letter may have gone out ($letter)",
    async ({ letter, mayHaveSent, code }) => {
      const cert = generateLoopbackTestCert();
      const capture: CapturedSmtpSession = { commands: [], data: "", upgradedToTls: false };
      const server = tls.createServer({ cert: cert.cert, key: cert.key }, (sock) => {
        sock.on("error", () => undefined);
        attachMockSmtpHandler(sock, capture, { letter });
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as net.AddressInfo).port;

      const error = await sendSmtpEmail(
        {
          host: "127.0.0.1",
          port,
          security: "tls",
          username: "optout@example.com",
          password: "test-pw",
          tlsRejectUnauthorized: false,
        },
        {
          from: "optout@example.com",
          to: "privacy@broker.example",
          subject: "Data Deletion Request",
          text: "Please delete my record.",
        },
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(SmtpTransportError);
      expect((error as SmtpTransportError).mayHaveSent).toBe(mayHaveSent);
      expect((error as SmtpTransportError).code).toBe(code);
      // Without this, a failed connection would look like a letter that was dropped early.
      expect(capture.commands).toContain("DATA");
      expect(capture.data.length > 0).toBe(letter !== "drop-before");
    },
  );

  describe("Spec 032 AC-2: a send ends before another one is allowed", () => {
    /** Sends one letter to a server that behaves as described, and returns the result or error. */
    async function trySend(
      security: "tls" | "starttls",
      behavior: Pick<Parameters<typeof attachMockSmtpHandler>[2], "neverFinishes" | "onDataCommand">,
      limits: { timeoutMs?: number; maxDurationMs?: number },
    ) {
      const cert = generateLoopbackTestCert();
      const capture: CapturedSmtpSession = { commands: [], data: "", upgradedToTls: false };
      const connected = (sock: net.Socket) => {
        sock.on("error", () => undefined);
        attachMockSmtpHandler(sock, capture, {
          ...behavior,
          advertiseStarttls: security === "starttls",
          tlsMaterial: cert,
        });
      };
      const server =
        security === "tls"
          ? tls.createServer({ cert: cert.cert, key: cert.key }, connected)
          : net.createServer(connected);
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

      const outcome = await sendSmtpEmail(
        {
          host: "127.0.0.1",
          port: (server.address() as net.AddressInfo).port,
          security,
          username: "optout@example.com",
          password: "test-pw",
          ...limits,
          tlsRejectUnauthorized: false,
        },
        { from: "optout@example.com", to: "privacy@broker.example", subject: "Hi", text: "Body" },
      ).catch((err: unknown) => err);
      return { outcome, capture };
    }

    async function failedSend(...args: Parameters<typeof trySend>) {
      const { outcome, capture } = await trySend(...args);
      expect(outcome).toBeInstanceOf(SmtpTransportError);
      return { error: outcome as SmtpTransportError, capture };
    }

    it.each([
      { neverFinishes: "greeting", security: "tls", mayHaveSent: false },
      { neverFinishes: "STARTTLS", security: "starttls", mayHaveSent: false },
      { neverFinishes: "letter", security: "tls", mayHaveSent: true },
    ] as const)(
      "Spec 032 AC-2: a server that never finishes its answer cannot keep a send running ($neverFinishes)",
      async ({ neverFinishes, security, mayHaveSent }) => {
        // Only the limit on the whole send can end it, because the other one is longer than the test.
        const { error, capture } = await failedSend(
          security,
          { neverFinishes },
          { timeoutMs: 60_000, maxDurationMs: 500 },
        );
        expect(error.message).toContain("took too long");
        expect(error.mayHaveSent).toBe(mayHaveSent);
        expect(capture.data.length > 0).toBe(mayHaveSent);
      },
    );

    it("Spec 032 AC-2: an accepted letter counts as sent even if the server never says goodbye", async () => {
      const { outcome, capture } = await trySend("tls", { neverFinishes: "QUIT" }, { maxDurationMs: 1_000 });
      expect(outcome).toMatchObject({ serverResponse: "250 2.0.0 OK queued" });
      expect(capture.commands).toContain("QUIT");
    });

    it("Spec 032 AC-2: a server that goes silent during STARTTLS ends the send", async () => {
      const { error } = await failedSend("starttls", { neverFinishes: "STARTTLS" }, { timeoutMs: 200 });
      expect(error.message).toContain("timed out");
      expect(error.mayHaveSent).toBe(false);
    });

    it("Spec 032 AC-2: a letter is not handed over after the computer slept past the limit", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const sleep = () => vi.setSystemTime(Date.now() + 10 * 60_000);
        // A longer limit from the caller does not count.
        const { error, capture } = await failedSend("tls", { onDataCommand: sleep }, { maxDurationMs: 60 * 60_000 });
        expect(error.message).toContain("took too long");
        expect(error.mayHaveSent).toBe(false);
        expect(capture.commands).toContain("DATA");
        expect(capture.data).toBe("");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("Spec 032 AC-4: a refused login or an unreachable server means nothing was sent", async () => {
    const cert = generateLoopbackTestCert();
    const capture: CapturedSmtpSession = { commands: [], data: "", upgradedToTls: false };
    const server = tls.createServer({ cert: cert.cert, key: cert.key }, (sock) => {
      sock.on("error", () => undefined);
      attachMockSmtpHandler(sock, capture, { rejectAuth: true });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const attempt = () =>
      sendSmtpEmail(
        {
          host: "127.0.0.1",
          port,
          security: "tls",
          username: "optout@example.com",
          password: "test-pw",
          tlsRejectUnauthorized: false,
        },
        { from: "optout@example.com", to: "privacy@broker.example", subject: "Hi", text: "Body" },
      ).catch((err: unknown) => err);

    expect(await attempt()).toMatchObject({ code: 535, mayHaveSent: false });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await attempt()).toMatchObject({ mayHaveSent: false });
  });
});
