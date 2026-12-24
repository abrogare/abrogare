import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LocalEncryptedFileStore,
  getJurisdiction,
  type BrokerEmailRequest,
  type PersonRecord,
} from "@abrogare/core";
import { buildServer } from "./server.js";

const PASSPHRASE = "test-passphrase-spec023-pipeline-99";
const PERSON_ID = "44444444-4444-4444-8444-444444444444";

describe("Spec 023 Web API: Autonomous Pipeline Plan, Run, and SLA Sweep", () => {
  let tempDir: string;
  let storePath: string;
  let cleanups: Array<() => void> = [];
  const origStorePath = process.env.ABROGARE_WEB_STORE_PATH;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "abrogare-web-pipeline-"));
    storePath = join(tempDir, "household.json.enc");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    cleanups = [];

    const store = new LocalEncryptedFileStore(storePath, PASSPHRASE);
    await store.save({
      people: [
        {
          id: PERSON_ID,
          firstName: "Morgan",
          lastName: "Pipeline",
          formerNames: [],
          dateOfBirth: "1988-09-12",
          addresses: [
            {
              street: "900 Synthetic Loop",
              city: "Madison",
              state: "WI",
              zip: "53703",
              country: "US",
            },
          ],
          emails: ["morgan.pipeline@example.com"],
          phones: ["608-555-0199"],
          brokerRunHistory: {},
          dismissedCandidates: [],
        },
      ],
      relationships: [],
    });
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
    if (origStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = origStorePath;
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function unlockSession(app: ReturnType<typeof buildServer>) {
    const res = await app.request("/api/unlock", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:4173",
      },
      body: JSON.stringify({ passphrase: PASSPHRASE }),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    const match = /abrogare_session=([^;]+)/.exec(setCookie);
    expect(match?.[1]).toBeTruthy();
    return `abrogare_session=${match![1]}`;
  }

  it("AC-6: returns smart channel routing + minimal-PII disclosure plan and queues durable pipeline jobs", async () => {
    const app = buildServer({
      enableBackgroundWorker: false,
      onRegisterCleanup: (fn) => cleanups.push(fn),
    });
    const cookie = await unlockSession(app);

    // 1. GET /api/people/:id/pipeline/plan
    const planRes = await app.request(`/api/people/${PERSON_ID}/pipeline/plan`, {
      headers: { cookie },
    });
    expect(planRes.status).toBe(200);
    const plan = (await planRes.json()) as {
      personId: string;
      summary: {
        totalBrokers: number;
        webAutomatedCount: number;
        emailFallbackCount: number;
        manualGuidedCount: number;
      };
      brokers: Array<{
        brokerId: string;
        primaryChannel: string;
        minimalDisclosure: {
          fieldsRequired: string[];
          fieldsWithheld: string[];
          strictAntiEnrichment: boolean;
        };
      }>;
    };
    expect(plan.personId).toBe(PERSON_ID);
    expect(plan.summary.totalBrokers).toBeGreaterThanOrEqual(40);
    expect(
      plan.summary.webAutomatedCount +
        plan.summary.emailFallbackCount +
        plan.summary.manualGuidedCount,
    ).toBe(plan.summary.totalBrokers);
    expect(plan.brokers.every((b) => b.minimalDisclosure.strictAntiEnrichment === true)).toBe(true);
    // Security invariant: plan response MUST NEVER leak vault PII
    const planText = JSON.stringify(plan);
    expect(planText).not.toContain("900 Synthetic Loop");
    expect(planText).not.toContain("608-555-0199");
    expect(planText).not.toContain("1988-09-12");

    // 2. POST /api/people/:id/pipeline/run with scoped brokers -> 202 queued
    const runRes = await app.request(`/api/people/${PERSON_ID}/pipeline/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "http://127.0.0.1:4173",
      },
      body: JSON.stringify({
        mode: "review_before_send",
        brokerIds: ["usphonebook", "spokeo"],
      }),
    });
    expect(runRes.status).toBe(202);
    const runBody = (await runRes.json()) as {
      mode: string;
      approvalPolicy: string;
      queuedSearchesCount: number;
      queuedSearches: Array<{ brokerId: string; deduplicated: boolean }>;
    };
    expect(runBody.mode).toBe("review_before_send");
    expect(runBody.approvalPolicy).toBe("require_approval");
    expect(runBody.queuedSearchesCount).toBe(2);
    expect(runBody.queuedSearches.every((q) => q.deduplicated === false)).toBe(true);

    // 3. Re-running on same day deduplicates cleanly (idempotency!)
    const runAgain = await app.request(`/api/people/${PERSON_ID}/pipeline/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "http://127.0.0.1:4173",
      },
      body: JSON.stringify({
        mode: "review_before_send",
        brokerIds: ["usphonebook", "spokeo"],
      }),
    });
    expect(runAgain.status).toBe(202);
    const runAgainBody = (await runAgain.json()) as {
      queuedSearches: Array<{ brokerId: string; deduplicated: boolean }>;
    };
    expect(runAgainBody.queuedSearches.every((q) => q.deduplicated === true)).toBe(true);

    // 4. POST /api/engine/sla/sweep returns clean evaluation summary
    const sweepRes = await app.request("/api/engine/sla/sweep", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "http://127.0.0.1:4173",
      },
      body: JSON.stringify({ approvalPolicy: "require_approval" }),
    });
    expect(sweepRes.status).toBe(200);
    const sweep = (await sweepRes.json()) as { evaluatedAt: string; enqueued: unknown[] };
    expect(typeof sweep.evaluatedAt).toBe("string");
    expect(Array.isArray(sweep.enqueued)).toBe(true);
  });

  it("AC-6 STIG: enforces CSRF origin check, brokerId sanitization, and 20 KiB pre-parse 413 body limit", async () => {
    const app = buildServer({
      enableBackgroundWorker: false,
      onRegisterCleanup: (fn) => cleanups.push(fn),
    });
    const cookie = await unlockSession(app);

    // Hostile cross-origin POST blocked by CSRF middleware (V-222603)
    const csrfRes = await app.request(`/api/people/${PERSON_ID}/pipeline/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "https://evil.example",
      },
      body: JSON.stringify({ mode: "autonomous" }),
    });
    expect(csrfRes.status).toBe(403);

    // Oversized body > 20 KiB rejected with 413 before JSON.parse (V-222610)
    const hugeRes = await app.request(`/api/people/${PERSON_ID}/pipeline/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "http://127.0.0.1:4173",
      },
      body: "x".repeat(25_000),
    });
    expect(hugeRes.status).toBe(413);

    // Invalid brokerId syntax rejected with 400
    const badIdRes = await app.request(`/api/people/${PERSON_ID}/pipeline/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "http://127.0.0.1:4173",
      },
      body: JSON.stringify({ brokerIds: ["../etc/passwd"] }),
    });
    expect(badIdRes.status).toBe(400);

    // Oversized body > 20 KiB on approve-all and sla/sweep ALSO rejected with 413 pre-parse (V-222610)
    const hugeApprove = await app.request("/api/engine/jobs/approve-all", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "http://127.0.0.1:4173",
      },
      body: "x".repeat(25_000),
    });
    expect(hugeApprove.status).toBe(413);

    const hugeSweep = await app.request("/api/engine/sla/sweep", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "http://127.0.0.1:4173",
      },
      body: "x".repeat(25_000),
    });
    expect(hugeSweep.status).toBe(413);

    // Server-side approval gate on generic /api/engine/jobs: removal jobs default to awaiting_approval
    // unless caller explicitly opts into approvalPolicy: "auto"
    const directRemovalRes = await app.request("/api/engine/jobs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "http://127.0.0.1:4173",
      },
      body: JSON.stringify({
        personId: PERSON_ID,
        brokerId: "usphonebook",
        jobType: "email_opt_out",
      }),
    });
    expect(directRemovalRes.status).toBe(201);
    const listRes = await app.request("/api/engine/queue?status=awaiting_approval", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as { jobs: Array<{ jobType: string; status: string }> };
    expect(listData.jobs.some((j) => j.jobType === "email_opt_out" && j.status === "awaiting_approval")).toBe(
      true,
    );

    // 404 for unknown person and 400 for > 100 brokerIds
    const missingPlan = await app.request("/api/people/99999999-9999-4999-8999-999999999999/pipeline/plan", {
      headers: { cookie },
    });
    expect(missingPlan.status).toBe(404);

    const missingRun = await app.request("/api/people/99999999-9999-4999-8999-999999999999/pipeline/run", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:4173" },
      body: JSON.stringify({}),
    });
    expect(missingRun.status).toBe(404);

    const tooManyBrokers = await app.request(`/api/people/${PERSON_ID}/pipeline/run`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:4173" },
      body: JSON.stringify({ brokerIds: Array.from({ length: 101 }, (_, i) => `broker_${i}`) }),
    });
    expect(tooManyBrokers.status).toBe(400);

    // Approve-all promotes pending awaiting_approval jobs to queued
    const approveAllRes = await app.request("/api/engine/jobs/approve-all", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:4173" },
      body: JSON.stringify({ personId: PERSON_ID }),
    });
    expect(approveAllRes.status).toBe(200);
    const approveAllData = (await approveAllRes.json()) as { approved: number };
    expect(approveAllData.approved).toBeGreaterThanOrEqual(1);
  });

  it("AC-3, AC-4, AC-6: executes email_opt_out, email_follow_up, imap_sync, and confirm_link via persistent background worker", async () => {
    const sentEmails: Array<{ to: string; subject: string }> = [];
    const clickedConfirmUrls: string[] = [];

    // Pre-seed a high-confidence observed listing on spokeo so pipeline/run routes directly to email_opt_out
    const store = new LocalEncryptedFileStore(storePath, PASSPHRASE);
    const seeded = await store.load();
    seeded.people[0]!.brokerRunHistory = {
      spokeo: {
        lastRunAt: "2026-12-19T10:00:00.000Z",
        lastStatus: "found",
        pendingMatches: {
          capturedAt: "2026-12-19T10:00:00.000Z",
          candidates: [
            {
              candidateId: "https://www.spokeo.com/Morgan-Pipeline/Wisconsin/Madison/p123",
              profileUrl: "https://www.spokeo.com/Morgan-Pipeline/Wisconsin/Madison/p123",
              observedName: "Morgan Pipeline",
              observedCity: "Madison",
              observedState: "WI",
              observedAge: 38,
              observedRelatives: [],
              priorAddresses: [],
              score: 0.94,
              matchedFields: ["name", "city", "state"],
              signals: [],
            },
          ],
        },
      },
    };
    seeded.settings = {
      builtinSolverEnabled: false,
      emailTransport: {
        providerPreset: "purelymail",
        smtpHost: "smtp.purelymail.com",
        smtpPort: 465,
        smtpSecurity: "tls",
        imapHost: "imap.purelymail.com",
        imapPort: 993,
        username: "optout@example.com",
        fromAddress: "optout@example.com",
        password: "test-pw",
        aliasStrategy: "symbolic_subaddress",
        maxEmailsPerDay: 15,
      },
    };
    await store.save(seeded);

    const app = buildServer({
      enableBackgroundWorker: true,
      backgroundWorkerPollIntervalMs: 250,
      sendSmtpEmailFn: async (_cfg, message) => {
        sentEmails.push({ to: message.to, subject: message.subject });
        return {
          messageId: `<worker-msg-${sentEmails.length}@example.com>`,
          acceptedAt: "2026-12-19T12:00:00.000Z",
          serverResponse: "250 OK",
        };
      },
      fetchImapRepliesFn: async (_cfg, query) => [
        {
          seq: 42,
          messageId: "<spokeo-confirm-1@spokeo.example.com>",
          from: query.brokerDomain ? `privacy@${query.brokerDomain}` : "privacy@example.com",
          to: "optout+spokeo@example.com",
          subject: "Please confirm your removal request",
          date: "Sat, 19 Dec 2026 12:30:00 +0000",
          text: "Click to confirm your opt-out: https://www.spokeo.com/optout/confirm?tok=verify99",
        },
      ],
      confirmLinkClickFn: async (url) => {
        clickedConfirmUrls.push(url);
        return {
          confirmed: true,
          finalUrl: url,
          finalDomainTrusted: true,
          reason: "Confirmed in test harness",
        };
      },
      onRegisterCleanup: (fn) => cleanups.push(fn),
    });

    const cookie = await unlockSession(app);

    // Trigger autonomous pipeline run for spokeo (routes active match -> email_opt_out)
    const runRes = await app.request(`/api/people/${PERSON_ID}/pipeline/run`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:4173" },
      body: JSON.stringify({ mode: "autonomous", brokerIds: ["spokeo"] }),
    });
    expect(runRes.status).toBe(202);
    const runBody = (await runRes.json()) as {
      queuedRemovalsCount: number;
      queuedRemovals: Array<{ brokerId: string; channel: string }>;
    };
    expect(runBody.queuedRemovalsCount).toBe(1);
    expect(runBody.queuedRemovals[0]?.channel).toBe("email_opt_out");

    // Wait for background worker to execute email_opt_out
    const waitUntil = async (predicate: () => Promise<boolean>, timeoutMs = 6000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("Timed out waiting for background worker job completion");
    };

    await waitUntil(async () => sentEmails.length >= 1);

    // Enqueue email_follow_up (final_notice) + imap_sync + explicit confirm_link via generic API
    const followUpRes = await app.request("/api/engine/jobs", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:4173" },
      body: JSON.stringify({
        personId: PERSON_ID,
        brokerId: "spokeo",
        jobType: "email_follow_up",
        approvalPolicy: "auto",
        payload: { kind: "final_notice" },
      }),
    });
    expect(followUpRes.status).toBe(201);

    const imapRes = await app.request("/api/engine/jobs", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:4173" },
      body: JSON.stringify({
        personId: PERSON_ID,
        brokerId: "spokeo",
        jobType: "imap_sync",
      }),
    });
    expect(imapRes.status).toBe(201);

    const confirmRes = await app.request("/api/engine/jobs", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:4173" },
      body: JSON.stringify({
        personId: PERSON_ID,
        brokerId: "spokeo",
        jobType: "confirm_link",
        approvalPolicy: "auto",
        payload: { confirmationUrl: "https://www.spokeo.com/optout/confirm?tok=verify99" },
      }),
    });
    expect(confirmRes.status).toBe(201);

    await waitUntil(async () => sentEmails.length >= 2 && clickedConfirmUrls.length >= 1);

    expect(sentEmails[0]?.to).toBe("privacy@spokeo.com");
    expect(sentEmails[1]?.to).toBe("privacy@spokeo.com");
    expect(clickedConfirmUrls[0]).toBe("https://www.spokeo.com/optout/confirm?tok=verify99");

    // Lock cleanly stops persistent runner without leaking timers
    const lockRes = await app.request("/api/lock", {
      method: "POST",
      headers: { cookie, origin: "http://127.0.0.1:4173" },
    });
    expect(lockRes.status).toBe(200);
  }, 15_000);

  describe("worker follow-ups match the request on record", () => {
    const listing = {
      candidateId: "cand-ca",
      profileUrl: "https://www.spokeo.com/Morgan-Pipeline/California/Fresno/p123",
      observedName: "Morgan Pipeline",
      observedCity: "Fresno",
      observedState: "CA",
    };

    async function startWorker(changePerson: (person: PersonRecord) => void) {
      const store = new LocalEncryptedFileStore(storePath, PASSPHRASE);
      const seeded = await store.load();
      changePerson(seeded.people[0]!);
      seeded.settings = {
        builtinSolverEnabled: false,
        emailTransport: {
          smtpHost: "smtp.example.com",
          smtpPort: 465,
          smtpSecurity: "tls",
          username: "optout@example.com",
          fromAddress: "optout@example.com",
          password: "test-pw",
          aliasStrategy: "symbolic_subaddress",
          maxEmailsPerDay: 15,
        },
      };
      await store.save(seeded);

      const sent: string[] = [];
      const app = buildServer({
        enableBackgroundWorker: true,
        backgroundWorkerPollIntervalMs: 250,
        sendSmtpEmailFn: async (_cfg, message) => {
          sent.push(JSON.stringify(message));
          return {
            messageId: `<worker-msg-${sent.length}@example.com>`,
            acceptedAt: new Date().toISOString(),
            serverResponse: "250 OK",
          };
        },
        onRegisterCleanup: (fn) => cleanups.push(fn),
      });
      const cookie = await unlockSession(app);
      const post = (path: string, body: object) =>
        app.request(path, {
          method: "POST",
          headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:4173" },
          body: JSON.stringify(body),
        });
      const sendFinalNotice = async () => {
        const res = await post("/api/engine/jobs", {
          personId: PERSON_ID,
          brokerId: "spokeo",
          jobType: "email_follow_up",
          approvalPolicy: "auto",
          payload: { kind: "final_notice" },
        });
        expect(res.status).toBe(201);
        return vi.waitFor(
          async () => {
            const request = (await store.load()).people[0]?.brokerRunHistory.spokeo?.emailRequest;
            expect(request?.state).toBe("final_notice_sent");
            return request!;
          },
          { timeout: 8000, interval: 250 },
        );
      };
      return { app, cookie, post, sent, sendFinalNotice };
    }

    it("Spec 028 AC-6: keeps California law in a California resident's final notice", async () => {
      const { post, sent, sendFinalNotice } = await startWorker((person) => {
        Object.assign(person.addresses[0]!, { city: "Fresno", state: "CA", zip: "93701" });
        person.brokerRunHistory = {
          spokeo: {
            lastRunAt: "2026-12-19T10:00:00.000Z",
            lastStatus: "found",
            pendingMatches: {
              capturedAt: "2026-12-19T10:00:00.000Z",
              candidates: [
                { ...listing, score: 0.94, matchedFields: ["name", "city", "state"], signals: [] },
              ],
            },
          },
        };
      });
      const run = await post(`/api/people/${PERSON_ID}/pipeline/run`, {
        mode: "autonomous",
        brokerIds: ["spokeo"],
      });
      expect(run.status).toBe(202);
      await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8000 });

      const request = await sendFinalNotice();
      expect(request.jurisdictionId).toBe("us-ca");
      expect(request.observedTarget).toMatchObject(listing);
      expect(sent[1]).toContain(getJurisdiction("us-ca")!.regulatorUrl);
      expect(sent[1]).toContain("Fresno, CA");
    }, 20_000);

    /** Runs the worker's initial email for one saved Fresno listing, with an optional earlier request. */
    async function runInitialEmail(profileUrl: string, emailRequest?: BrokerEmailRequest) {
      const { post, sent } = await startWorker((person) => {
        Object.assign(person.addresses[0]!, { city: "Fresno", state: "CA", zip: "93701" });
        person.brokerRunHistory = {
          spokeo: {
            lastRunAt: "2026-12-19T10:00:00.000Z",
            lastStatus: "found",
            ...(emailRequest ? { emailRequest } : {}),
            pendingMatches: {
              capturedAt: "2026-12-19T10:00:00.000Z",
              candidates: [
                {
                  ...listing,
                  profileUrl,
                  observedRelatives: [],
                  priorAddresses: [],
                  score: 0.94,
                  matchedFields: ["name", "city", "state"],
                  signals: [],
                },
              ],
            },
          },
        };
      });
      const run = await post(`/api/people/${PERSON_ID}/pipeline/run`, {
        mode: "autonomous",
        brokerIds: ["spokeo"],
      });
      expect(run.status).toBe(202);
      await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8000 });
      const store = new LocalEncryptedFileStore(storePath, PASSPHRASE);
      return vi.waitFor(
        async () => {
          const request = (await store.load()).people[0]?.brokerRunHistory.spokeo?.emailRequest;
          expect(request?.messageId).toBeTruthy();
          return request!;
        },
        { timeout: 8000, interval: 250 },
      );
    }

    it("records the letter when the listing has a long profile URL", async () => {
      const profileUrl = `${listing.profileUrl}?ref=${"x".repeat(600)}`;
      expect((await runInitialEmail(profileUrl)).observedTarget?.profileUrl).toBe(profileUrl);
    }, 20_000);

    const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    const earlierRequest = (dueInDays: number): BrokerEmailRequest => ({
      ref: "req-0a1b2c3d",
      state: "sent",
      sentAt: daysFromNow(dueInDays - 45),
      dueAt: daysFromNow(dueInDays),
      refusalCount: 1,
      lastUpdatedAt: daysFromNow(dueInDays - 45),
      jurisdictionId: "us-ca",
    });

    it("Spec 028 AC-6: a worker resend continues a request that is still open", async () => {
      const earlier = earlierRequest(20);
      const { ref, sentAt, dueAt, refusalCount } = earlier;
      const stored = await runInitialEmail(listing.profileUrl, earlier);
      expect(stored).toMatchObject({ ref, sentAt, dueAt, refusalCount });
    }, 20_000);

    it("Spec 028 AC-6: a worker resend after the deadline starts a new request", async () => {
      const stored = await runInitialEmail(listing.profileUrl, earlierRequest(-1));
      expect(stored.ref).not.toBe("req-0a1b2c3d");
      expect(stored.refusalCount).toBe(0);
      expect(Date.parse(stored.dueAt)).toBeGreaterThan(Date.now());
    }, 20_000);

    it("Spec 028 AC-6: keeps the recorded law when an older request has no saved listing", async () => {
      const { sent, sendFinalNotice } = await startWorker((person) => {
        Object.assign(person.addresses[0]!, { city: "Fresno", state: "CA", zip: "93701" });
        person.brokerRunHistory = {
          spokeo: {
            lastRunAt: "2026-12-01T00:00:00.000Z",
            lastStatus: "submitted",
            emailRequest: {
              ref: "req-0a1b2c3d",
              state: "sent",
              sentAt: "2026-12-01T00:00:00.000Z",
              dueAt: "2027-01-22T00:00:00.000Z",
              refusalCount: 0,
              lastUpdatedAt: "2026-12-01T00:00:00.000Z",
              transport: "smtp",
              jurisdictionId: "us-ca",
            },
          },
        };
      });

      const request = await sendFinalNotice();
      expect(sent[0]).toContain(getJurisdiction("us-ca")!.regulatorUrl);
      expect(request).toMatchObject({ jurisdictionId: "us-ca", dueAt: "2027-01-22T00:00:00.000Z" });
    }, 20_000);

    it("Spec 028 AC-6: moves a former resident's request from California law to general US terms", async () => {
      const { app, cookie, sent, sendFinalNotice } = await startWorker((person) => {
        person.brokerRunHistory = {
          spokeo: {
            lastRunAt: "2026-12-01T00:00:00.000Z",
            lastStatus: "submitted",
            emailRequest: {
              ref: "req-0a1b2c3d",
              state: "sent",
              sentAt: "2026-12-01T00:00:00.000Z",
              dueAt: "2027-01-15T00:00:00.000Z",
              refusalCount: 0,
              lastUpdatedAt: "2026-12-01T00:00:00.000Z",
              transport: "smtp",
              jurisdictionId: "us-ca",
              observedTarget: listing,
            },
          },
        };
      });

      const request = await sendFinalNotice();
      expect(sent[0]).toContain(getJurisdiction("us-general")!.regulatorUrl);
      expect(request.jurisdictionId).toBe("us-general");
      expect(request.dueAt).toBe("2026-12-31T00:00:00.000Z");
      await vi.waitFor(async () => {
        const res = await app.request(`/api/people/${PERSON_ID}/dashboard`, { headers: { cookie } });
        const rows = (await res.json()) as Array<{ brokerId: string; slaDueAt: string | null }>;
        expect(rows.find((row) => row.brokerId === "spokeo")?.slaDueAt).toBe("2026-12-31T00:00:00.000Z");
      });
    }, 20_000);
  });
});
