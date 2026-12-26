import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalEncryptedFileStore, type BrokerAdapter } from "@abrogare/core";
import { buildServer as rawBuildServer } from "./server.js";
import { withCookieJar } from "./test-cookie-jar.js";

const buildServer: typeof rawBuildServer = (options) => withCookieJar(rawBuildServer(options));
const ORIGIN = "http://127.0.0.1:4173";

// Every vault load and save derives a key, so these tests can pass 5 seconds on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

const SEATTLE_LISTING = {
  candidateId: "cand-1",
  observedName: "Jane Doe",
  observedCity: "Seattle",
  observedState: "WA",
  profileUrl: "https://www.spokeo.com/Jane-Doe/Washington/Seattle/p123",
};

function buildMockBroker(listing = SEATTLE_LISTING): BrokerAdapter {
  return {
    brokerId: "spokeo",
    brokerName: "Spokeo",
    legalEntityName: "Spokeo, Inc.",
    complianceEmail: "privacy@spokeo.com",
    optOutUrl: "https://www.spokeo.com/optout",
    searchUrl: "https://www.spokeo.com",
    method: "email",
    searchCapability: "working",
    optOutCapability: "manual_email",
    searchFields: ["firstName", "lastName", "addresses"],
    requiredFields: ["firstName", "lastName", "emails", "addresses"],
    async search() {
      return [listing];
    },
    async optOut() {
      return {
        broker: "spokeo",
        status: "requires_manual_verification",
        timestamp: new Date().toISOString(),
        evidence: { method: "manual_email" },
      };
    },
  };
}

describe("Web API automated SMTP / IMAP email transport routes", () => {
  let tmpDir: string;
  let storePath: string;
  const origStorePath = process.env.ABROGARE_WEB_STORE_PATH;
  const origToken = process.env.BWS_ACCESS_TOKEN;
  const origSecret = process.env.ABROGARE_BWS_SECRET_ID;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "abrogare-email-web-"));
    storePath = join(tmpDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
  });

  afterEach(() => {
    if (origStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = origStorePath;
    if (origToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = origToken;
    if (origSecret === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = origSecret;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function authed(app: ReturnType<typeof buildServer>, path: string, init?: RequestInit) {
    return app.request(path, {
      ...init,
      headers: {
        Origin: ORIGIN,
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
  }

  async function unlockAndSeed(app: ReturnType<typeof buildServer>, pastAddresses: object[] = []) {
    const unlockRes = await authed(app, "/api/unlock", {
      method: "POST",
      body: JSON.stringify({ passphrase: "test-pass", confirmPassphrase: "test-pass" }),
    });
    expect(unlockRes.status).toBe(200);

    const personRes = await authed(app, "/api/people", {
      method: "POST",
      body: JSON.stringify({
        firstName: "Jane",
        lastName: "Doe",
        emails: ["jane@example.com"],
        phones: [],
        addresses: [
          { street: "100 Main St", city: "Seattle", state: "WA", zip: "98101", country: "US" },
          ...pastAddresses,
        ],
      }),
    });
    expect(personRes.status).toBe(201);
    const created = (await personRes.json()) as { id: string };
    return created.id;
  }

  const CALIFORNIA_LAW = /California Consumer|Delete Act|Cal\. Civ\. Code|CCR/;

  /** A Washington member whose only listing is an old California address. */
  async function setupOldCaliforniaListing() {
    const sendSmtpEmailFn = vi.fn().mockResolvedValue({
      messageId: "<req-old-ca@example.com>",
      acceptedAt: "2026-12-15T12:00:00.000Z",
      serverResponse: "250 OK",
    });
    const oldListing = {
      candidateId: "cand-1",
      observedName: "Jane Doe",
      observedCity: "Fresno",
      observedState: "CA",
      profileUrl: "https://www.spokeo.com/Jane-Doe/California/Fresno/p123",
    };
    const app = buildServer({
      getAdapter: (id) => (id === "spokeo" ? buildMockBroker(oldListing) : undefined),
      withBrowserPage: async (fn) => fn({} as never),
      sendSmtpEmailFn,
      now: () => Date.parse("2026-12-15T12:00:00.000Z"),
    });
    const personId = await unlockAndSeed(app, [
      { street: "9 Old Rd", city: "Fresno", state: "CA", zip: "93701", country: "US" },
    ]);
    await authed(app, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        emailTransport: {
          smtpHost: "smtp.example.com",
          smtpPort: 465,
          smtpSecurity: "tls",
          username: "optout@example.com",
          fromAddress: "optout@example.com",
          password: "vault-pw",
          aliasStrategy: "symbolic_subaddress",
          maxEmailsPerDay: 5,
        },
      }),
    });
    const runRes = await authed(app, `/api/people/${personId}/runs`, {
      method: "POST",
      body: JSON.stringify({ brokerIds: ["spokeo"], mode: "search-only" }),
    });
    const { jobId } = (await runRes.json()) as { jobId: string };
    await vi.waitFor(
      async () => {
        const job = (await (await authed(app, `/api/runs/${jobId}`)).json()) as { status: string };
        expect(job.status).toBe("completed");
      },
      { timeout: 10_000 },
    );
    const post = async (route: string, body: object) => {
      const res = await authed(app, `/api/people/${personId}/brokers/spokeo/${route}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return res;
    };
    const storedRequest = async () => {
      const household = await new LocalEncryptedFileStore(storePath, "test-pass").load();
      return household.people[0]?.brokerRunHistory.spokeo?.emailRequest;
    };
    const dashboardDueAt = async () => {
      const res = await authed(app, `/api/people/${personId}/dashboard`);
      const rows = (await res.json()) as Array<{ brokerId: string; slaDueAt: string | null }>;
      return rows.find((row) => row.brokerId === "spokeo")?.slaDueAt;
    };
    return { app, personId, sendSmtpEmailFn, post, storedRequest, dashboardDueAt };
  }

  it("Spec 028 AC-5: an old California listing is drafted, sent, and recorded under general US terms", async () => {
    const { sendSmtpEmailFn, post, storedRequest } = await setupOldCaliforniaListing();
    const draftRes = await post("email-draft", { kind: "initial", candidateId: "cand-1" });
    const { draft } = (await draftRes.json()) as { draft: { jurisdictionId: string; body: string } };
    expect(draft.jurisdictionId).toBe("us-general");
    expect(draft.body).not.toMatch(CALIFORNIA_LAW);

    await post("email-send", {
      kind: "initial",
      candidateId: "cand-1",
      jurisdictionId: draft.jurisdictionId,
    });
    expect(sendSmtpEmailFn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sendSmtpEmailFn.mock.calls)).not.toMatch(CALIFORNIA_LAW);
    expect((await storedRequest())?.jurisdictionId).toBe("us-general");
  });

  it.each([
    ["email-send", { kind: "initial", candidateId: "cand-1" }],
    ["email-status", { action: "mark_sent", referenceId: "req-0a1b2c3d", candidateId: "cand-1" }],
  ])("Spec 028 AC-5: %s records general US terms when no law is chosen", async (route, body) => {
    const { post, storedRequest } = await setupOldCaliforniaListing();
    await post(route, body);
    expect((await storedRequest())?.jurisdictionId).toBe("us-general");
  });

  it.each([
    ["a reminder with no law chosen", { kind: "overdue_reminder" }],
    ["a resend under general US terms", { kind: "initial", candidateId: "cand-1", jurisdictionId: "us-general" }],
  ])("Spec 028 AC-6: %s moves a request stored under California law to general US terms", async (_name, body) => {
    const { sendSmtpEmailFn, post, storedRequest } = await setupOldCaliforniaListing();
    await post("email-status", {
      action: "mark_sent",
      referenceId: "req-0a1b2c3d",
      candidateId: "cand-1",
      jurisdictionId: "us-ca",
    });
    expect((await storedRequest())?.jurisdictionId).toBe("us-ca");

    await post("email-send", body);
    expect(JSON.stringify(sendSmtpEmailFn.mock.calls)).not.toMatch(CALIFORNIA_LAW);
    const stored = await storedRequest();
    expect(stored?.jurisdictionId).toBe("us-general");
    expect(Date.parse(stored!.dueAt) - Date.parse(stored!.sentAt)).toBe(30 * 86_400_000);
  });

  it("Spec 028 AC-6: a follow-up with no law chosen keeps the law its request was sent under", async () => {
    const { sendSmtpEmailFn, post, storedRequest } = await setupOldCaliforniaListing();
    await post("email-status", {
      action: "mark_sent",
      referenceId: "req-0a1b2c3d",
      candidateId: "cand-1",
      jurisdictionId: "us-or",
    });
    const original = await storedRequest();

    const draftRes = await post("email-draft", { kind: "overdue_reminder" });
    const { draft } = (await draftRes.json()) as { draft: { jurisdictionId: string } };
    expect(draft.jurisdictionId).toBe("us-or");

    await post("email-send", { kind: "overdue_reminder" });
    expect(JSON.stringify(sendSmtpEmailFn.mock.calls)).toContain("Oregon Consumer Privacy Act");
    expect(await storedRequest()).toMatchObject({ jurisdictionId: "us-or", dueAt: original!.dueAt });
  });

  it("Spec 028 AC-6: marking a final notice sent by hand records the law that notice used", async () => {
    const { post, storedRequest, dashboardDueAt } = await setupOldCaliforniaListing();
    await post("email-status", {
      action: "mark_sent",
      referenceId: "req-0a1b2c3d",
      candidateId: "cand-1",
      jurisdictionId: "us-ca",
    });
    const draftRes = await post("email-draft", { kind: "final_notice" });
    const { draft } = (await draftRes.json()) as { draft: { jurisdictionId: string } };
    expect(draft.jurisdictionId).toBe("us-general");

    await post("email-status", {
      action: "mark_final_notice_sent",
      jurisdictionId: ` ${draft.jurisdictionId.toUpperCase()}`,
    });
    const stored = await storedRequest();
    expect(stored).toMatchObject({ state: "final_notice_sent", jurisdictionId: "us-general" });
    // The scheduler reads the same date, so a stale one would queue a second final notice.
    expect(await dashboardDueAt()).toBe(stored!.dueAt);
  });

  it("Spec 028 AC-6: marking a reminder sent by hand keeps the request's original dates and listing", async () => {
    const { post, storedRequest } = await setupOldCaliforniaListing();
    await post("email-send", { kind: "initial", candidateId: "cand-1" });
    const original = await storedRequest();
    expect(original?.sentAt).toBe("2026-12-15T12:00:00.000Z");

    const draftRes = await post("email-draft", { kind: "overdue_reminder" });
    const { draft } = (await draftRes.json()) as { draft: { referenceId: string; jurisdictionId: string } };
    await post("email-status", {
      action: "mark_sent",
      referenceId: draft.referenceId,
      jurisdictionId: draft.jurisdictionId,
    });
    const { ref, sentAt, dueAt, observedTarget } = original!;
    expect(await storedRequest()).toMatchObject({ ref, sentAt, dueAt, observedTarget });

    // A new reference is a new request, with its own deadline.
    await post("email-status", { action: "mark_sent", referenceId: "req-99999999", candidateId: "cand-1" });
    expect(Date.parse((await storedRequest())!.dueAt)).toBeGreaterThan(Date.parse(dueAt));
  });

  it.each([
    ["its deadline has passed", { dueAt: "2026-12-14T00:00:00.000Z" }],
    ["the broker said it was done", { state: "done_claimed" }],
  ])("Spec 028 AC-6: an initial letter starts a new request once %s", async (_reason, ended) => {
    const { post, storedRequest } = await setupOldCaliforniaListing();
    await post("email-send", { kind: "initial", candidateId: "cand-1" });
    const store = new LocalEncryptedFileStore(storePath, "test-pass");
    const endRequest = async () => {
      const household = await store.load();
      const request = household.people[0]!.brokerRunHistory.spokeo!.emailRequest!;
      Object.assign(request, { sentAt: "2026-11-01T00:00:00.000Z", refusalCount: 1 }, ended);
      await store.save(household);
      return request.ref;
    };

    // Kept dates would make the new letter overdue at once and queue a final notice.
    const firstRef = await endRequest();
    await post("email-send", { kind: "initial", candidateId: "cand-1" });
    const resent = (await storedRequest())!;
    expect(resent).toMatchObject({ state: "sent", sentAt: "2026-12-15T12:00:00.000Z", refusalCount: 0 });
    expect(resent.ref).not.toBe(firstRef);
    expect(Date.parse(resent.dueAt)).toBeGreaterThan(Date.parse(resent.sentAt));

    const secondRef = await endRequest();
    const draftRes = await post("email-draft", { kind: "initial", candidateId: "cand-1" });
    expect(((await draftRes.json()) as { draft: { referenceId: string } }).draft.referenceId).not.toBe(secondRef);
  });

  it.each([
    ["another letter was sent first", {}],
    ["its request's deadline passed", { dueAt: "2026-12-14T00:00:00.000Z" }],
    ["its reference belongs to another broker", { movedTo: "whitepages" }],
  ])("Spec 028 AC-7: a preview is refused, not sent, once %s", async (reason, change) => {
    const { app, personId, sendSmtpEmailFn, post, storedRequest } = await setupOldCaliforniaListing();
    const letter = { kind: "initial", candidateId: "cand-1" };
    const preview = async () => {
      const res = await post("email-draft", letter);
      return ((await res.json()) as { draft: { referenceId: string } }).draft.referenceId;
    };
    let previewRef = await preview();
    await post("email-send", letter);
    if (reason !== "another letter was sent first") {
      previewRef = await preview();
      const store = new LocalEncryptedFileStore(storePath, "test-pass");
      const household = await store.load();
      const history = household.people[0]!.brokerRunHistory;
      if ("movedTo" in change) {
        history[change.movedTo!] = history.spokeo!;
        delete history.spokeo;
      } else {
        Object.assign(history.spokeo!.emailRequest!, change);
      }
      await store.save(household);
    }
    const before = await storedRequest();

    for (const [route, body] of [
      ["email-send", { ...letter, referenceId: previewRef }],
      ...("movedTo" in change
        ? [["email-status", { action: "mark_sent", candidateId: "cand-1", referenceId: previewRef }] as const]
        : []),
    ] as const) {
      const res = await authed(app, `/api/people/${personId}/brokers/spokeo/${route}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      expect(res.status, route).toBe(409);
      expect(((await res.json()) as { error: string }).error).toMatch(/out of date/);
    }
    expect(sendSmtpEmailFn).toHaveBeenCalledTimes(1);
    expect(await storedRequest()).toEqual(before);
  });

  it("Spec 028 AC-7: a malformed preview reference is refused, not replaced", async () => {
    const { app, personId, sendSmtpEmailFn } = await setupOldCaliforniaListing();
    const res = await authed(app, `/api/people/${personId}/brokers/spokeo/email-send`, {
      method: "POST",
      body: JSON.stringify({ kind: "initial", candidateId: "cand-1", referenceId: "req-nope" }),
    });
    expect(res.status).toBe(400);
    expect(sendSmtpEmailFn).not.toHaveBeenCalled();
  });

  it("Spec 028 AC-6: an older spelling of the same law keeps the due date", async () => {
    const { post, storedRequest } = await setupOldCaliforniaListing();
    await post("email-send", { kind: "initial", candidateId: "cand-1", jurisdictionId: "us-or" });
    const store = new LocalEncryptedFileStore(storePath, "test-pass");
    const household = await store.load();
    const request = household.people[0]!.brokerRunHistory.spokeo!.emailRequest!;
    Object.assign(request, { jurisdictionId: " US-OR ", dueAt: "2027-02-01T00:00:00.000Z" });
    await store.save(household);

    await post("email-send", { kind: "overdue_reminder" });
    expect(await storedRequest()).toMatchObject({
      jurisdictionId: "us-or",
      dueAt: "2027-02-01T00:00:00.000Z",
    });
  });

  it("says a letter was sent when the vault cannot be saved afterwards, so it is not sent twice", async () => {
    const { app, personId, sendSmtpEmailFn } = await setupOldCaliforniaListing();
    sendSmtpEmailFn.mockImplementationOnce(async () => {
      rmSync(storePath);
      mkdirSync(storePath);
      return {
        messageId: "<unsaved@example.com>",
        acceptedAt: "2026-12-15T12:00:00.000Z",
        serverResponse: "250 OK",
      };
    });
    const res = await authed(app, `/api/people/${personId}/brokers/spokeo/email-send`, {
      method: "POST",
      body: JSON.stringify({ kind: "initial", candidateId: "cand-1" }),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; emailSent: boolean };
    expect(body.error).toMatch(/was sent.*Do not send it again/);
    // The page shows this warning even when the vault locked while the letter was sending.
    expect(body.emailSent).toBe(true);
  });

  it("masks SMTP/IMAP passwords in GET/PUT /api/settings and tests via /api/settings/test-email", async () => {
    const testSmtpFn = vi.fn().mockResolvedValue({ ok: true as const, host: "smtp.purelymail.com", port: 465 });
    const testImapFn = vi.fn().mockResolvedValue({
      ok: true as const,
      host: "imap.purelymail.com",
      port: 993,
      mailbox: "INBOX",
    });

    const app = buildServer({ testSmtpFn, testImapFn });
    await unlockAndSeed(app);

    const putRes = await authed(app, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        emailTransport: {
          providerPreset: "purelymail",
          smtpHost: "smtp.purelymail.com",
          smtpPort: 465,
          smtpSecurity: "tls",
          imapHost: "imap.purelymail.com",
          imapPort: 993,
          username: "optout@example.com",
          fromAddress: "optout@example.com",
          password: "secret-pw",
          aliasStrategy: "symbolic_subaddress",
          maxEmailsPerDay: 15,
        },
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain("secret-pw");
    const putJson = JSON.parse(putText) as {
      saved: { emailTransport: { hasPassword: boolean } };
      effective: { emailTransport: { smtpConfigured: boolean; imapConfigured: boolean } };
    };
    expect(putJson.saved.emailTransport.hasPassword).toBe(true);
    expect(putJson.effective.emailTransport.smtpConfigured).toBe(true);
    expect(putJson.effective.emailTransport.imapConfigured).toBe(true);

    const getRes = await authed(app, "/api/settings");
    expect(await getRes.text()).not.toContain("secret-pw");

    const testRes = await authed(app, "/api/settings/test-email", {
      method: "POST",
      body: JSON.stringify({ target: "both" }),
    });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { ok: boolean; smtp: { ok: boolean }; imap: { ok: boolean } };
    expect(testJson.ok).toBe(true);
    expect(testJson.smtp.ok).toBe(true);
    expect(testJson.imap.ok).toBe(true);
    expect(testSmtpFn).toHaveBeenCalledWith(
      expect.objectContaining({ host: "smtp.purelymail.com", password: "secret-pw" }),
    );
    expect(testImapFn).toHaveBeenCalledWith(
      expect.objectContaining({ host: "imap.purelymail.com", password: "secret-pw" }),
    );
  });

  it("sends removal email via SMTP with per-broker alias, enforces daily cap, syncs IMAP replies, and never logs PII", async () => {
    const sendSmtpEmailFn = vi.fn().mockResolvedValue({
      messageId: "<req-sent-1@example.com>",
      acceptedAt: "2026-12-15T12:00:00.000Z",
      serverResponse: "250 OK",
    });
    const fetchImapRepliesFn = vi.fn().mockResolvedValue([
      {
        seq: 10,
        messageId: "<broker-done-1@spokeo.example.com>",
        from: "privacy@spokeo.com",
        to: "optout_spokeo@example.com",
        subject: "Re: Deletion Request",
        date: "Tue, 15 Dec 2026 14:00:00 +0000",
        text: "We have deleted your listing from our database. Ticket #SPK-55412.",
      },
    ]);

    const app = buildServer({
      getAdapter: (id) => (id === "spokeo" ? buildMockBroker() : undefined),
      withBrowserPage: async (fn) => fn({} as never),
      sendSmtpEmailFn,
      fetchImapRepliesFn,
      now: () => Date.parse("2026-12-15T12:00:00.000Z"),
    });
    const personId = await unlockAndSeed(app);

    await authed(app, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        emailTransport: {
          smtpHost: "smtp.purelymail.com",
          smtpPort: 465,
          smtpSecurity: "tls",
          imapHost: "imap.purelymail.com",
          imapPort: 993,
          username: "optout@example.com",
          fromAddress: "optout@example.com",
          password: "vault-pw",
          aliasStrategy: "symbolic_subaddress",
          maxEmailsPerDay: 1,
        },
      }),
    });

    const runRes = await authed(app, `/api/people/${personId}/runs`, {
      method: "POST",
      body: JSON.stringify({ brokerIds: ["spokeo"], mode: "search-only" }),
    });
    expect(runRes.status).toBe(202);
    const { jobId } = (await runRes.json()) as { jobId: string };
    for (let i = 0; i < 200; i++) {
      const poll = await authed(app, `/api/runs/${jobId}`);
      const job = (await poll.json()) as { status: string };
      if (job.status === "completed") break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const draftRes = await authed(app, `/api/people/${personId}/brokers/spokeo/email-draft`, {
      method: "POST",
      body: JSON.stringify({ kind: "initial", candidateId: "cand-1" }),
    });
    expect(draftRes.status).toBe(200);
    const draftJson = (await draftRes.json()) as {
      draft: { body: string };
      emailTransport: { smtpConfigured: boolean; replyAlias: string };
    };
    expect(draftJson.emailTransport.smtpConfigured).toBe(true);
    expect(draftJson.emailTransport.replyAlias).toBe("optout_spokeo@example.com");
    expect(draftJson.draft.body).toContain("optout_spokeo@example.com");

    const sendRes = await authed(app, `/api/people/${personId}/brokers/spokeo/email-send`, {
      method: "POST",
      body: JSON.stringify({ kind: "initial", candidateId: "cand-1" }),
    });
    expect(sendRes.status).toBe(200);
    const sendJson = (await sendRes.json()) as {
      sent: { replyAlias: string; messageId: string };
      emailRequest: { state: string; transport: string; replyAlias: string };
    };
    expect(sendJson.sent.replyAlias).toBe("optout_spokeo@example.com");
    expect(sendJson.emailRequest.transport).toBe("smtp");
    expect(sendSmtpEmailFn).toHaveBeenCalledTimes(1);

    // Second send inside 24h cap returns 429
    const rateLimited = await authed(app, `/api/people/${personId}/brokers/spokeo/email-send`, {
      method: "POST",
      body: JSON.stringify({ kind: "overdue_reminder" }),
    });
    expect(rateLimited.status).toBe(429);

    const syncRes = await authed(app, `/api/people/${personId}/brokers/spokeo/email-sync`, {
      method: "POST",
    });
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as {
      newRepliesCount: number;
      classification: { category: string };
      emailRequest: { state: string; brokerTicketId?: string };
    };
    expect(syncJson.newRepliesCount).toBe(1);
    expect(syncJson.classification.category).toBe("done_claimed");
    expect(syncJson.emailRequest.state).toBe("done_claimed");
    expect(syncJson.emailRequest.brokerTicketId).toBe("SPK-55412");

    // Verify .runs.jsonl NEVER recorded PII, alias addresses, or passwords!
    const logContent = readFileSync(join(tmpDir, "household.enc.json.runs.jsonl"), "utf-8");
    expect(logContent).not.toContain("jane@example.com");
    expect(logContent).not.toContain("optout_spokeo@example.com");
    expect(logContent).not.toContain("vault-secret-pw");
    expect(logContent).not.toContain("Jane Doe");
    expect(logContent).toContain('"transport":"smtp"');
    expect(logContent).toContain('"transport":"imap"');
  });
});
