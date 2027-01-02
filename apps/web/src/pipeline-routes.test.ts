import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DurableJobRunner,
  EngineDatabase,
  engineDbPathForStore,
  ensureHouseholdEngineDbKey,
  JsonlRunLogger,
  LocalEncryptedFileStore,
  SmtpTransportError,
  BrokerThrottler,
  getBrokerAdapter,
  getJurisdiction,
  type AbrogareMcpDeps,
  type BrokerEmailRequest,
  type Household,
  type PersonRecord,
  type SmtpMessage,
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

    // A follow-up is for the request on record, so the first one must be saved before it is queued.
    await waitUntil(async () => Boolean((await store.load()).people[0]?.brokerRunHistory.spokeo?.emailRequest));
    expect(sentEmails).toHaveLength(1);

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
        // The notice is for the request on record, so that one must be saved first.
        await vi.waitFor(
          async () => expect((await store.load()).people[0]?.brokerRunHistory.spokeo?.emailRequest).toBeDefined(),
          { timeout: 8000, interval: 100 },
        );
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

  describe("Spec 032: the worker and the user never send the same letter twice", () => {
    const ORIGIN = "http://127.0.0.1:4173";
    const RESOLVED_REPLY = "Your information has been removed from our database.";
    const listingFor = (brokerId: string) => ({
      candidateId: `cand-${brokerId}`,
      profileUrl: `https://www.${brokerId}.com/Morgan-Pipeline/p123`,
      observedName: "Morgan Pipeline",
      observedCity: "Madison",
      observedState: "WI",
      observedRelatives: [],
      priorAddresses: [],
      score: 0.94,
      matchedFields: ["name", "city", "state"],
      signals: [],
    });
    const openRequest: BrokerEmailRequest = {
      ref: "req-0a1b2c3d",
      state: "sent",
      sentAt: "2026-12-01T00:00:00.000Z",
      dueAt: "2027-01-15T00:00:00.000Z",
      refusalCount: 0,
      lastUpdatedAt: "2026-12-01T00:00:00.000Z",
      transport: "smtp",
      messageId: "<first@example.com>",
      jurisdictionId: "us-general",
    };

    /** A server with a fake mail server that answers only when the test lets it. */
    async function setup(
      opts: {
        request?: BrokerEmailRequest;
        brokerIds?: string[];
        otherPersonId?: string;
        hasMailbox?: boolean;
        hasScheduler?: boolean;
        maxEmailsPerDay?: number;
      } = {},
    ) {
      const store = new LocalEncryptedFileStore(storePath, PASSPHRASE);
      const seeded = await store.load();
      seeded.people[0]!.brokerRunHistory = Object.fromEntries(
        (opts.brokerIds ?? ["spokeo"]).map((brokerId) => [
          brokerId,
          {
            lastRunAt: "2026-12-01T00:00:00.000Z",
            ...(opts.request
              ? { lastStatus: "submitted" as const, emailRequest: opts.request }
              : {
                  lastStatus: "found" as const,
                  pendingMatches: { capturedAt: "2026-12-01T00:00:00.000Z", candidates: [listingFor(brokerId)] },
                }),
          },
        ]),
      );
      seeded.settings = {
        builtinSolverEnabled: false,
        // Another broker, so a scheduled search never changes the one that these tests use.
        scheduler: { enabled: opts.hasScheduler ?? false, includeBrokerIds: ["truepeoplesearch"] },
        emailTransport: {
          smtpHost: "smtp.example.com",
          smtpPort: 465,
          smtpSecurity: "tls",
          username: "optout@example.com",
          fromAddress: "optout@example.com",
          password: "test-pw",
          aliasStrategy: "symbolic_subaddress",
          maxEmailsPerDay: opts.maxEmailsPerDay ?? 15,
          ...(opts.hasMailbox ? { imapHost: "imap.example.com", imapPort: 993 } : {}),
        },
      };
      if (opts.otherPersonId) {
        seeded.people.push({ ...structuredClone(seeded.people[0]!), id: opts.otherPersonId });
      }
      await store.save(seeded);

      const received: SmtpMessage[] = [];
      const waiting: Array<() => void> = [];
      const mail = { isHeld: false, answer: undefined as undefined | (() => void) };
      const clock = { aheadMs: 0, runScheduler: undefined as undefined | (() => void) };
      const sentFolder = {
        letters: [] as SmtpMessage[],
        isFull: false,
        searches: [] as Array<{ messageId: string; maxDurationMs?: number }>,
        /** Runs during each search, for example to fail or to wait. */
        duringSearch: undefined as undefined | ((signal?: AbortSignal) => void | Promise<void>),
        /** Runs before each upload. */
        beforeSave: undefined as undefined | (() => Promise<void>),
      };
      const browser = {
        /** Runs while the browser opens. */
        whileOpening: undefined as undefined | (() => Promise<void>),
        goto: vi.fn(async () => {
          throw new Error("No test may open a real site.");
        }),
      };
      let resolveMcpDeps: () => AbrogareMcpDeps = () => {
        throw new Error("The server has not started.");
      };
      const start = () =>
        buildServer({
          enableBackgroundWorker: true,
          backgroundWorkerPollIntervalMs: 250,
          now: () => Date.now() + clock.aheadMs,
          sessionIdleTimeoutMs: 15 * 60_000,
          // The scheduler searches brokers before it checks replies. No test may open a real site.
          withBrowserPage: async (fn) => {
            await browser.whileOpening?.();
            return fn({ goto: browser.goto } as unknown as Page);
          },
          getAdapter: (id) => {
            const adapter = getBrokerAdapter(id);
            return adapter && Object.assign(adapter, { search: async () => [] });
          },
          throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
          schedulerSetTimer: (fn) => {
            clock.runScheduler = fn;
            return 1;
          },
          schedulerClearTimer: () => undefined,
          fetchImapRepliesFn: async () => [],
          onRegisterMcpResolver: ({ resolveDeps }) => {
            resolveMcpDeps = resolveDeps;
          },
          findSentCopyFn: async ({ maxDurationMs }, messageId, signal) => {
            sentFolder.searches.push({ messageId, maxDurationMs });
            await sentFolder.duringSearch?.(signal);
            return sentFolder.letters.some((letter) => letter.messageId === messageId);
          },
          saveSentCopyFn: async (_cfg, message, signal) => {
            if (sentFolder.isFull) throw new Error("Mailbox is full");
            await sentFolder.beforeSave?.();
            signal?.throwIfAborted();
            sentFolder.letters.push(message);
            return "saved";
          },
          sendSmtpEmailFn: async (_cfg, message) => {
            received.push(message);
            if (mail.isHeld) await new Promise<void>((resolve) => waiting.push(resolve));
            mail.answer?.();
            return {
              messageId: message.messageId!,
              acceptedAt: new Date().toISOString(),
              serverResponse: "250 OK",
            };
          },
          onRegisterCleanup: (fn) => cleanups.push(fn),
        });
      const app = start();
      const stop = cleanups.at(-1)!;
      const cookie = await unlockSession(app);
      const post = (path: string, body: object) =>
        app.request(path, {
          method: "POST",
          headers: { "content-type": "application/json", cookie, origin: ORIGIN },
          body: JSON.stringify(body),
        });
      const broker = (brokerId: string, route: string, body: object, personId = PERSON_ID) =>
        post(`/api/people/${personId}/brokers/${brokerId}/${route}`, body);
      const letterFor = (brokerId: string) => ({ kind: "initial", candidateId: `cand-${brokerId}` });

      return {
        received,
        mail,
        clock,
        sentFolder,
        browser,
        stop,
        beforeMcpReplyCheck: async (target: { personId?: string; brokerId?: string } = {}) =>
          resolveMcpDeps().beforeReplyCheck?.(target),
        checkReplies: () => broker("spokeo", "email-sync", {}),
        post,
        release: () => {
          mail.isHeld = false;
          while (waiting.length > 0) waiting.pop()!();
        },
        preview: async (brokerId = "spokeo") => {
          const res = await broker(brokerId, "email-draft", letterFor(brokerId));
          expect(res.status).toBe(200);
          return (await res.json()) as {
            previewId: string;
            sendWarning?: string;
            emailTransport: { sentLast24h: number };
          };
        },
        send: (previewId: string, brokerId = "spokeo", personId = PERSON_ID) =>
          broker(brokerId, "email-send", { ...letterFor(brokerId), previewId }, personId),
        setStatus: (body: object) => broker("spokeo", "email-status", body),
        queue: async (jobType: string, extra: object = {}, brokerId = "spokeo") => {
          const res = await post("/api/engine/jobs", {
            personId: PERSON_ID,
            brokerId,
            jobType,
            approvalPolicy: "auto",
            ...extra,
          });
          expect(res.status).toBe(201);
          return ((await res.json()) as { id: string }).id;
        },
        approveAll: () => post("/api/engine/jobs/approve-all", { personId: PERSON_ID }),
        lock: () => post("/api/lock", {}),
        restart: async () => unlockSession(start()),
        storedRequest: async (brokerId = "spokeo") =>
          (await store.load()).people[0]?.brokerRunHistory[brokerId]?.emailRequest,
        /** Reads or changes the engine database over a second connection, as another process would. */
        withDb: async <T>(use: (db: EngineDatabase) => T | Promise<T>): Promise<T> => {
          const db = new EngineDatabase(
            engineDbPathForStore({ storePath }),
            ensureHouseholdEngineDbKey(await store.load()),
          );
          try {
            return await use(db);
          } finally {
            db.close();
          }
        },
      };
    }
    type Setup = Awaited<ReturnType<typeof setup>>;

    const jobOf = (worker: Setup, id: string) =>
      worker.withDb((db) => db.listJobs({ personId: PERSON_ID, limit: 100 }).find((job) => job.id === id));
    const waitForJob = (worker: Setup, id: string, expected: object) =>
      vi.waitFor(async () => expect(await jobOf(worker, id)).toMatchObject(expected), { timeout: 8000, interval: 100 });
    const waitForLetters = (worker: Setup, count: number) =>
      vi.waitFor(() => expect(worker.received).toHaveLength(count), { timeout: 8000, interval: 50 });

    const OTHER_PERSON_ID = "55555555-5555-4555-8555-555555555555";
    it.each([
      { other: "member", brokerId: "spokeo", personId: OTHER_PERSON_ID },
      { other: "broker", brokerId: "whitepages", personId: PERSON_ID },
    ])("Spec 032 AC-1: a preview cannot send a letter for another $other", async ({ brokerId, personId }) => {
      const worker = await setup({ brokerIds: ["spokeo", "whitepages"], otherPersonId: OTHER_PERSON_ID });
      const { previewId } = await worker.preview();

      expect((await worker.send(previewId, brokerId, personId)).status).toBe(409);
      expect(worker.received).toEqual([]);
      expect((await worker.send(previewId)).status).toBe(200);
    });

    it("Spec 032 AC-2: refuses a manual send while the worker is sending", async () => {
      const worker = await setup();
      const { previewId } = await worker.preview();
      worker.mail.isHeld = true;
      const id = await worker.queue("email_opt_out");
      await waitForLetters(worker, 1);

      expect((await worker.send(previewId)).status).toBe(409);
      const markSent = { action: "mark_sent", candidateId: "cand-spokeo", referenceId: "req-11111111" };
      expect((await worker.setStatus(markSent)).status).toBe(409);
      worker.release();
      await waitForJob(worker, id, { status: "completed", resultSummaryCode: "EMAIL_OPT_OUT_SENT" });
      expect((await worker.send(previewId)).status).toBe(409);
      expect(worker.received).toHaveLength(1);
      expect((await worker.storedRequest())?.messageId).toBe(worker.received[0]!.messageId);
    }, 20_000);

    it("Spec 032 AC-2: a job waits while the user's own letter is being sent", async () => {
      const worker = await setup();
      const { previewId } = await worker.preview();
      worker.mail.isHeld = true;
      const manual = worker.send(previewId);
      await waitForLetters(worker, 1);
      const id = await worker.queue("email_opt_out");
      await waitForJob(worker, id, { status: "queued", lastErrorCode: "SEND_IN_PROGRESS" });

      worker.release();
      expect((await manual).status).toBe(200);
      expect(worker.received).toHaveLength(1);
      expect((await worker.storedRequest())?.messageId).toBe(worker.received[0]!.messageId);
    }, 20_000);

    it("Spec 032 AC-2: a slow letter to one broker does not hold up one to another", async () => {
      const worker = await setup({ brokerIds: ["spokeo", "whitepages"] });
      const { previewId } = await worker.preview("whitepages");
      worker.mail.isHeld = true;
      const id = await worker.queue("email_opt_out");
      await waitForLetters(worker, 1);

      worker.mail.isHeld = false;
      expect((await worker.send(previewId, "whitepages")).status).toBe(200);
      expect(await jobOf(worker, id)).toMatchObject({ status: "running" });
      worker.release();
      await waitForJob(worker, id, { status: "completed" });
      expect(worker.received).toHaveLength(2);
    }, 20_000);

    it("Spec 032 AC-2: a slow letter sent by the user does not hold up one to another broker", async () => {
      const worker = await setup({ brokerIds: ["spokeo", "whitepages"] });
      const first = await worker.preview();
      const second = await worker.preview("whitepages");
      worker.mail.isHeld = true;
      const slow = worker.send(first.previewId);
      await waitForLetters(worker, 1);

      worker.mail.isHeld = false;
      const other = worker.send(second.previewId, "whitepages");
      try {
        await waitForLetters(worker, 2);
      } finally {
        worker.release();
      }
      expect((await other).status).toBe(200);
      expect((await slow).status).toBe(200);
      expect((await worker.storedRequest())?.messageId).toBe(worker.received[0]!.messageId);
      expect((await worker.storedRequest("whitepages"))?.messageId).toBe(worker.received[1]!.messageId);
    }, 20_000);

    it.each([
      { sender: "user", other: "user" },
      { sender: "worker", other: "user" },
      { sender: "user", other: "worker" },
    ])(
      "Spec 032 AC-9: a letter that the $sender is sending counts when the $other sends the next one",
      async ({ sender, other }) => {
        const worker = await setup({ brokerIds: ["spokeo", "whitepages"], maxEmailsPerDay: 1 });
        const first = await worker.preview();
        const second = await worker.preview("whitepages");
        worker.mail.isHeld = true;
        const slow = sender === "user" ? worker.send(first.previewId) : undefined;
        const id = sender === "worker" ? await worker.queue("email_opt_out") : undefined;
        await waitForLetters(worker, 1);

        worker.mail.isHeld = false;
        if (other === "user") {
          expect((await worker.send(second.previewId, "whitepages")).status).toBe(429);
        } else {
          const postponed = await worker.queue("email_opt_out", {}, "whitepages");
          await waitForJob(worker, postponed, { status: "queued", lastErrorCode: "DAILY_LIMIT_REACHED" });
        }
        worker.release();
        if (slow) expect((await slow).status).toBe(200);
        if (id) await waitForJob(worker, id, { status: "completed" });
        expect(worker.received).toHaveLength(1);
        expect(await worker.withDb((db) => db.getOpenEmailSend(PERSON_ID, "whitepages"))).toBeUndefined();
      },
      20_000,
    );

    it("Spec 032 AC-9: a refused letter does not count, so a job that hit the daily limit can send", async () => {
      const worker = await setup({ brokerIds: ["spokeo", "whitepages"], maxEmailsPerDay: 1 });
      const { previewId } = await worker.preview();
      worker.mail.isHeld = true;
      worker.mail.answer = () => {
        throw new SmtpTransportError("Mailbox unavailable.", { mayHaveSent: false });
      };
      const slow = worker.send(previewId);
      await waitForLetters(worker, 1);
      worker.mail.isHeld = false;
      const id = await worker.queue("email_opt_out", {}, "whitepages");
      await waitForJob(worker, id, { status: "queued", lastErrorCode: "DAILY_LIMIT_REACHED" });

      worker.release();
      expect((await slow).status).toBe(502);
      worker.mail.answer = undefined;
      // Skips the wait before the next try.
      await worker.withDb((db) => db.cancelJob(id) && db.retryJob(id));
      await waitForJob(worker, id, { status: "completed" });
      expect(worker.received).toHaveLength(2);
    }, 20_000);

    it("Spec 032 AC-9: the preview counts a letter that is still being sent", async () => {
      const worker = await setup({ brokerIds: ["spokeo", "whitepages"] });
      const { previewId, emailTransport } = await worker.preview();
      expect(emailTransport.sentLast24h).toBe(0);
      worker.mail.isHeld = true;
      const slow = worker.send(previewId);
      await waitForLetters(worker, 1);
      expect((await worker.preview("whitepages")).emailTransport.sentLast24h).toBe(1);

      worker.release();
      expect((await slow).status).toBe(200);
      expect((await worker.preview("whitepages")).emailTransport.sentLast24h).toBe(1);
    }, 20_000);

    it("Spec 032 AC-10: the answer has no request details if the vault was locked after the send", async () => {
      const worker = await setup();
      const { previewId } = await worker.preview();
      const record = vi.spyOn(JsonlRunLogger.prototype, "record").mockImplementationOnce(async () => {
        await worker.lock();
      });
      try {
        const res = await worker.send(previewId);
        expect(record).toHaveBeenCalledTimes(1);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ sent: { sentAt: expect.any(String) } });
      } finally {
        record.mockRestore();
      }
      expect((await worker.storedRequest())?.messageId).toBe(worker.received[0]!.messageId);
    }, 20_000);

    it("Spec 032 AC-1: a link opened during the send does not let the same preview send again", async () => {
      const worker = await setup();
      const store = new LocalEncryptedFileStore(storePath, PASSPHRASE);
      const changeVault = async (change: Partial<BrokerEmailRequest>) => {
        const vault = await store.load();
        vault.people[0]!.brokerRunHistory.spokeo!.emailRequest = { ...openRequest, ...change };
        await store.save(vault);
      };
      // The broker did not answer in time, so the next first letter starts a new request.
      const expired = { dueAt: "2026-12-02T00:00:00.000Z" };
      await changeVault(expired);
      const { previewId } = await worker.preview();
      worker.mail.isHeld = true;
      const slow = worker.send(previewId);
      await waitForLetters(worker, 1);
      await changeVault({ ...expired, confirmationLinkStatus: "failed" });
      worker.release();
      expect((await slow).status).toBe(200);

      expect((await worker.storedRequest())?.messageId).toBe(worker.received[0]!.messageId);
      expect((await worker.send(previewId)).status).toBe(409);
      expect(worker.received).toHaveLength(1);
    }, 20_000);

    it("Spec 032 AC-3: a letter sent by the user is saved later if the vault was locked meanwhile", async () => {
      const worker = await setup();
      const { previewId } = await worker.preview();
      worker.mail.isHeld = true;
      const slow = worker.send(previewId);
      await waitForLetters(worker, 1);
      expect((await worker.lock()).status).toBe(200);
      worker.release();
      const res = await slow;
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ emailSent: true });
      expect(await worker.storedRequest()).toBeUndefined();

      await worker.restart();
      const id = await worker.withDb(
        (db) => db.enqueueJob({ personId: PERSON_ID, brokerId: "spokeo", jobType: "email_opt_out", status: "queued" }).id,
      );
      await waitForJob(worker, id, { status: "failed", lastErrorCode: "NO_CONFIRMED_LISTING" });
      expect(worker.received).toHaveLength(1);
      expect((await worker.storedRequest())?.messageId).toBe(worker.received[0]!.messageId);
    }, 20_000);

    it("Spec 032 AC-7: a job whose letter could not be saved saves it on the next try", async () => {
      const worker = await setup();
      worker.mail.answer = () => {
        renameSync(storePath, `${storePath}.aside`);
        mkdirSync(storePath);
      };
      // The database is opened first, because the vault that holds its key is unreadable for a while.
      const id = await worker.withDb(async (db) => {
        const jobId = await worker.queue("email_opt_out");
        await vi.waitFor(
          () =>
            expect(db.listJobs({ personId: PERSON_ID, limit: 100 }).find((job) => job.id === jobId)).toMatchObject({
              status: "queued",
              lastErrorCode: "SENT_LETTER_NOT_SAVED",
            }),
          { timeout: 8000, interval: 50 },
        );
        return jobId;
      });
      worker.mail.answer = undefined;
      rmSync(storePath, { recursive: true });
      renameSync(`${storePath}.aside`, storePath);
      expect(await worker.storedRequest()).toBeUndefined();

      // Skips the wait before the next try.
      await worker.withDb((db) => db.cancelJob(id) && db.retryJob(id));
      await waitForJob(worker, id, { status: "completed", resultSummaryCode: "EMAIL_ALREADY_SENT" });
      expect(worker.received).toHaveLength(1);
      expect((await worker.storedRequest())?.messageId).toBe(worker.received[0]!.messageId);
    }, 20_000);

    it("Spec 032 AC-7: a letter accepted after the vault was locked is saved and not sent again", async () => {
      const worker = await setup();
      worker.mail.isHeld = true;
      const id = await worker.queue("email_opt_out");
      await waitForLetters(worker, 1);
      expect((await worker.lock()).status).toBe(200);
      worker.release();
      // A locked vault must not change, so the letter waits in the engine database.
      await vi.waitFor(
        async () =>
          expect(await worker.withDb((db) => db.getOpenEmailSend(PERSON_ID, "spokeo"))).toMatchObject({
            id,
            status: "accepted",
          }),
        { timeout: 8000, interval: 100 },
      );
      expect(await worker.storedRequest()).toBeUndefined();

      await worker.restart();
      await waitForJob(worker, id, { status: "completed", resultSummaryCode: "EMAIL_ALREADY_SENT" });
      expect(worker.received).toHaveLength(1);
      expect((await worker.storedRequest())?.messageId).toBe(worker.received[0]!.messageId);
    }, 20_000);

    it("Spec 032 AC-7: a job that is stopped just before its letter goes out sends nothing", async () => {
      const worker = await setup();
      const stopServer = cleanups.at(-1)!;
      const listings = EngineDatabase.prototype.listObservedListings;
      const spy = vi.spyOn(EngineDatabase.prototype, "listObservedListings").mockImplementation(function (
        this: EngineDatabase,
        ...args: Parameters<typeof listings>
      ) {
        const found = listings.apply(this, args);
        // Runs at the next await, which is after the job has started to write its letter.
        queueMicrotask(stopServer);
        return found;
      });
      const runs = vi.spyOn(DurableJobRunner.prototype, "runNext");
      try {
        await worker.queue("email_opt_out");
        await vi.waitFor(() => expect(spy).toHaveBeenCalled(), { timeout: 8000, interval: 50 });
        // Once the run of this job has ended, no letter can follow.
        await Promise.all(runs.mock.results.map((run) => run.value));
      } finally {
        spy.mockRestore();
        runs.mockRestore();
      }
      expect(worker.received).toEqual([]);
      expect(await worker.storedRequest()).toBeUndefined();
    }, 20_000);

    it("Spec 032 AC-7: a job without a clear answer stops, and the next preview warns", async () => {
      const worker = await setup();
      worker.mail.answer = () => {
        throw new SmtpTransportError("Connection closed", { mayHaveSent: true });
      };
      const id = await worker.queue("email_opt_out");
      await waitForJob(worker, id, { status: "failed", lastErrorCode: "SEND_UNCONFIRMED" });
      const again = await worker.queue("email_opt_out");
      await waitForJob(worker, again, { status: "failed", lastErrorCode: "SEND_UNCONFIRMED" });
      expect(worker.received).toHaveLength(1);
      expect((await worker.preview()).sendWarning).toMatch(/may have been sent/);
    }, 20_000);

    it.each([
      ["resolved", { action: "classify_reply", replyText: RESOLVED_REPLY }],
      ["marked as sent again", { action: "mark_sent", referenceId: "req-0a1b2c3d" }],
    ])("Spec 032 AC-5: drops an approved follow-up if its request was %s first", async (_change, action) => {
      const worker = await setup({ request: openRequest });
      const id = await worker.queue("email_follow_up", {
        approvalPolicy: "require_approval",
        // The server decides which request a job is for, so the caller cannot claim another version.
        payload: { kind: "final_notice", requestVersion: "f".repeat(64) },
      });
      expect((await worker.setStatus(action)).status).toBe(200);
      const changed = await worker.storedRequest();
      expect(changed).not.toEqual(openRequest);

      await worker.approveAll();
      await waitForJob(worker, id, { status: "completed", resultSummaryCode: "FOLLOW_UP_OUTDATED" });
      expect(worker.received).toEqual([]);
      expect(await worker.storedRequest()).toEqual(changed);
    }, 20_000);

    it.each<[string, (household: Household) => void, { status: string; lastErrorCode: string }]>([
      [
        "its request is resolved",
        (household) => {
          household.people[0]!.brokerRunHistory.spokeo!.emailRequest = { ...openRequest, state: "done_claimed" };
        },
        { status: "queued", lastErrorCode: "REQUEST_CHANGED" },
      ],
      [
        "the broker is excluded",
        (household) => {
          household.excludedBrokers = [{ brokerId: "spokeo", excludedAt: "2026-12-30T00:00:00.000Z" }];
        },
        { status: "failed", lastErrorCode: "BROKER_EXCLUDED" },
      ],
    ])("Spec 032 AC-5, Spec 036 AC-4: sends no follow-up if %s just before the letter goes out", async (_event, change, outcome) => {
      const worker = await setup({ request: openRequest });
      const id = await worker.queue("email_follow_up", {
        approvalPolicy: "require_approval",
        payload: { kind: "final_notice", fromSweep: true },
      });
      const changedPath = `${storePath}.changed`;
      const changed = await new LocalEncryptedFileStore(storePath, PASSPHRASE).load();
      change(changed);
      await new LocalEncryptedFileStore(changedPath, PASSPHRASE).save(changed);

      const sentLetters = EngineDatabase.prototype.listSentLetters;
      const spy = vi.spyOn(EngineDatabase.prototype, "listSentLetters").mockImplementation(function (
        this: EngineDatabase,
        ...args: Parameters<typeof sentLetters>
      ) {
        // The job has already read the request here, but has not written its letter yet.
        copyFileSync(changedPath, storePath);
        return sentLetters.apply(this, args);
      });
      try {
        await worker.approveAll();
        await waitForJob(worker, id, outcome);
      } finally {
        spy.mockRestore();
      }
      expect(worker.received).toEqual([]);
      expect(await worker.storedRequest()).toEqual(changed.people[0]!.brokerRunHistory.spokeo!.emailRequest);
    }, 20_000);

    it.each([
      ["opens the link of a broker", false],
      ["does not open it if the broker is excluded while the browser opens", true],
    ])("Spec 036 AC-4: a confirmation job %s", async (_name, isExcluded) => {
      const worker = await setup({ request: openRequest });
      worker.browser.whileOpening = async () => {
        if (!isExcluded) return;
        const store = new LocalEncryptedFileStore(storePath, PASSPHRASE);
        const household = await store.load();
        household.excludedBrokers = [{ brokerId: "spokeo", excludedAt: "2026-12-30T00:00:00.000Z" }];
        await store.save(household);
      };
      const id = await worker.queue("confirm_link", {
        payload: { confirmationUrl: "https://www.spokeo.com/optout/confirm?tok=synthetic" },
      });
      await waitForJob(worker, id, {
        status: "failed",
        lastErrorCode: isExcluded ? "BROKER_EXCLUDED" : "CONFIRM_LINK_FAILED",
      });
      expect(worker.browser.goto).toHaveBeenCalledTimes(isExcluded ? 0 : 1);
    }, 20_000);

    describe("Spec 033: the copy in the Sent folder", () => {
      const copyJobs = (worker: Setup) =>
        worker.withDb((db) =>
          db.listJobs({ personId: PERSON_ID, limit: 100 }).filter((job) => job.jobType === "save_sent_copy"),
        );
      const waitForCopyJob = (worker: Setup) =>
        vi.waitFor(
          async () => {
            const jobs = await copyJobs(worker);
            expect(jobs).toHaveLength(1);
            return jobs[0]!;
          },
          { timeout: 8000, interval: 100 },
        );
      const skipWait = (worker: Setup, id: string) => worker.withDb((db) => db.cancelJob(id) && db.retryJob(id));

      it.each(["the user", "a job"])("Spec 033 AC-1: a letter from %s is saved once, even after a restart", async (sender) => {
        const worker = await setup({ hasMailbox: true });
        if (sender === "a job") await worker.queue("email_opt_out");
        else expect((await worker.send((await worker.preview()).previewId)).status).toBe(200);
        const { id, runAfter } = await waitForCopyJob(worker);
        // The provider may save its own copy first.
        expect(Date.parse(runAfter) - Date.now()).toBeGreaterThan(30_000);
        expect(worker.sentFolder.letters).toEqual([]);

        expect((await worker.lock()).status).toBe(200);
        await worker.restart();
        await skipWait(worker, id);
        await waitForJob(worker, id, { status: "completed", resultSummaryCode: "SENT_COPY_SAVED" });
        expect(worker.sentFolder.letters).toEqual(worker.received);
        expect(worker.received).toHaveLength(1);
        expect(await copyJobs(worker)).toHaveLength(1);
      }, 20_000);

      it("Spec 033 AC-2: locking the vault stops an upload, so only the next one saves the letter", async () => {
        const worker = await setup({ hasMailbox: true });
        await worker.queue("email_opt_out");
        const { id } = await waitForCopyJob(worker);
        let continueUpload: (() => void) | undefined;
        worker.sentFolder.beforeSave = () =>
          new Promise<void>((resolve) => {
            continueUpload = resolve;
          });
        await skipWait(worker, id);
        await vi.waitFor(() => expect(continueUpload).toBeDefined(), { timeout: 8000, interval: 50 });

        expect((await worker.lock()).status).toBe(200);
        worker.sentFolder.beforeSave = undefined;
        await worker.restart();
        await waitForJob(worker, id, { status: "completed", resultSummaryCode: "SENT_COPY_SAVED" });
        continueUpload!();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(worker.sentFolder.letters).toEqual(worker.received);
      }, 20_000);

      it("Spec 033 AC-3: a failed upload changes nothing about the letter and is tried again", async () => {
        const worker = await setup({ hasMailbox: true });
        worker.sentFolder.isFull = true;
        await worker.queue("email_opt_out");
        const { id } = await waitForCopyJob(worker);
        const request = await worker.storedRequest();
        await skipWait(worker, id);
        await waitForJob(worker, id, { status: "queued", lastErrorCode: "SENT_COPY_FAILED" });
        expect(await worker.storedRequest()).toEqual(request);
        expect(request).toMatchObject({ state: "sent", messageId: worker.received[0]!.messageId });
        expect(await worker.withDb((db) => db.getOpenEmailSend(PERSON_ID, "spokeo"))).toBeUndefined();

        worker.sentFolder.isFull = false;
        await skipWait(worker, id);
        await waitForJob(worker, id, { status: "completed", resultSummaryCode: "SENT_COPY_SAVED" });
        expect(worker.received).toHaveLength(1);
      }, 20_000);

      it("Spec 033 AC-1: a letter that the user marks as sent is saved too", async () => {
        const worker = await setup({ hasMailbox: true });
        worker.mail.answer = () => {
          throw new SmtpTransportError("The connection was lost.", { mayHaveSent: true });
        };
        await worker.send((await worker.preview()).previewId);
        expect(await copyJobs(worker)).toEqual([]);
        const open = await worker.withDb((db) => db.getOpenEmailSend(PERSON_ID, "spokeo"));
        expect(open?.status).toBe("unconfirmed");

        const referenceId = open!.letter!.request.ref;
        expect((await worker.setStatus({ action: "mark_sent", referenceId })).status).toBe(200);
        const { id } = await waitForCopyJob(worker);
        await skipWait(worker, id);
        await waitForJob(worker, id, { status: "completed" });
        expect(worker.sentFolder.letters).toEqual(worker.received);
      }, 20_000);

      it("Spec 033 AC-1: nothing is queued if no mailbox is set up", async () => {
        const worker = await setup();
        expect((await worker.send((await worker.preview()).previewId)).status).toBe(200);
        expect(await copyJobs(worker)).toEqual([]);
      });

      it("Spec 033 AC-5: the job API cannot upload a message", async () => {
        const worker = await setup({ hasMailbox: true });
        const res = await worker.post("/api/engine/jobs", {
          personId: PERSON_ID,
          brokerId: "spokeo",
          jobType: "save_sent_copy",
          approvalPolicy: "auto",
          payload: { message: { to: "a@example.com", from: "b@example.com", subject: "x", text: "x", messageId: "<x@example.com>" } },
        });
        expect(res.status).toBe(400);
        expect(await copyJobs(worker)).toEqual([]);
      });
    });

    describe("Spec 033: looking for an unconfirmed letter in the Sent folder", () => {
      const openSendOf = (worker: Setup) => worker.withDb((db) => db.getOpenEmailSend(PERSON_ID, "spokeo"));
      const recordedLetters = (worker: Setup) => worker.withDb((db) => db.listEmailMessages(PERSON_ID, "spokeo"));

      /** Sends a letter that the mail server never confirms. */
      async function sendWithoutAnswer(
        opts: { isInSent?: boolean; hasMailbox?: boolean; hasScheduler?: boolean; brokerIds?: string[] } = {},
      ) {
        const worker = await setup({
          hasMailbox: opts.hasMailbox ?? true,
          hasScheduler: opts.hasScheduler,
          brokerIds: opts.brokerIds,
        });
        const { previewId } = await worker.preview();
        worker.mail.answer = () => {
          throw new SmtpTransportError("The connection was lost.", { mayHaveSent: true });
        };
        expect((await worker.send(previewId)).ok).toBe(false);
        worker.mail.answer = undefined;
        if (opts.isInSent) worker.sentFolder.letters.push(worker.received[0]!);
        expect(await openSendOf(worker)).toMatchObject({ status: "unconfirmed" });
        expect(worker.sentFolder.searches).toEqual([]);
        return worker;
      }

      const LOOKS: Array<{ by: string; look: (worker: Setup) => Promise<unknown> }> = [
        { by: "a preview", look: (worker) => worker.preview() },
        {
          by: "a job",
          look: async (worker) => {
            const id = await worker.queue("email_opt_out");
            await vi.waitFor(
              async () => expect((await jobOf(worker, id))?.status).toMatch(/^(completed|failed)$/),
              { timeout: 8000, interval: 100 },
            );
          },
        },
        {
          by: "a reply check by the worker",
          look: async (worker) => waitForJob(worker, await worker.queue("imap_sync"), { status: "completed" }),
        },
        { by: "a reply check by the user", look: (worker) => worker.checkReplies() },
        { by: "a reply check over MCP", look: async (worker) => worker.beforeMcpReplyCheck() },
        {
          by: "a reply check by the scheduler",
          look: async (worker) => {
            const res = await worker.post("/api/scheduler/run-now", {});
            expect(res.ok).toBe(true);
            await vi.waitFor(() => expect(worker.sentFolder.searches).toHaveLength(1), { timeout: 8000, interval: 50 });
          },
        },
      ];

      it.each(LOOKS)("Spec 033 AC-4: $by records an unconfirmed letter that is in Sent", async ({ look }) => {
        const worker = await sendWithoutAnswer({ isInSent: true });
        await look(worker);

        const [letter] = worker.received;
        await vi.waitFor(async () => expect(await openSendOf(worker)).toBeUndefined(), { timeout: 8000 });
        expect(await worker.storedRequest()).toMatchObject({ state: "sent", messageId: letter!.messageId });
        expect(await recordedLetters(worker)).toHaveLength(1);
        expect(worker.sentFolder.searches.map((search) => search.messageId)).toEqual([letter!.messageId]);
        expect(worker.received).toHaveLength(1);
        // It is in Sent already, so no copy is needed.
        const jobs = await worker.withDb((db) => db.listJobs({ personId: PERSON_ID, limit: 100 }));
        expect(jobs.filter((job) => job.jobType === "save_sent_copy")).toEqual([]);
      }, 20_000);

      it.each(
        LOOKS.flatMap((entry) => [
          { ...entry, result: "is not in Sent", fail: undefined },
          {
            ...entry,
            result: "cannot be looked up",
            fail: () => {
              throw new Error("The mailbox does not answer.");
            },
          },
        ]),
      )("Spec 033 AC-4: $by sends and changes nothing if the letter $result", async ({ look, fail }) => {
        const worker = await sendWithoutAnswer();
        const before = await openSendOf(worker);
        worker.sentFolder.duringSearch = fail;
        await look(worker);

        expect(worker.sentFolder.searches).toHaveLength(1);
        expect(await openSendOf(worker)).toEqual(before);
        expect(await worker.storedRequest()).toBeUndefined();
        expect(await recordedLetters(worker)).toEqual([]);
        expect(worker.received).toHaveLength(1);
        expect((await worker.preview()).sendWarning).toContain("may have been sent");
      }, 20_000);

      it("Spec 033 AC-4: a preview says that the letter was sent, and waits at most 10 seconds", async () => {
        const worker = await sendWithoutAnswer({ isInSent: true });
        expect((await worker.preview()).sendWarning).toContain("Your last letter to this broker was sent on");
        expect(worker.sentFolder.searches).toMatchObject([{ maxDurationMs: 10_000 }]);
      });

      it("Spec 033 AC-4: the user can settle the letter during a slow search, and it is recorded once", async () => {
        const worker = await sendWithoutAnswer({ isInSent: true });
        const referenceId = (await openSendOf(worker))!.letter!.request.ref;
        let endSearch = () => undefined as void;
        worker.sentFolder.duringSearch = () =>
          new Promise<void>((resolve) => {
            endSearch = resolve;
          });
        const preview = worker.preview();
        await vi.waitFor(() => expect(worker.sentFolder.searches).toHaveLength(1));

        // This needs the vault lock, so it would hang if the search held it.
        expect((await worker.setStatus({ action: "mark_sent", referenceId })).status).toBe(200);
        const saved = await worker.storedRequest();
        endSearch();
        await preview;
        expect(await worker.storedRequest()).toEqual(saved);
        expect(await recordedLetters(worker)).toHaveLength(1);
        expect(worker.received).toHaveLength(1);
      }, 20_000);

      it("Spec 033 AC-4: a letter sent during a slow search for the last one stays unconfirmed", async () => {
        const worker = await sendWithoutAnswer();
        let endSearch = () => undefined as void;
        worker.sentFolder.duringSearch = () =>
          new Promise<void>((resolve) => {
            endSearch = resolve;
          });
        const check = worker.beforeMcpReplyCheck();
        await vi.waitFor(() => expect(worker.sentFolder.searches).toHaveLength(1));
        worker.sentFolder.duringSearch = undefined;

        const { previewId } = await worker.preview();
        worker.mail.answer = () => {
          throw new SmtpTransportError("The connection was lost.", { mayHaveSent: true });
        };
        expect((await worker.send(previewId)).ok).toBe(false);
        expect(worker.received).toHaveLength(2);
        const second = await openSendOf(worker);
        expect(second?.letter?.message.messageId).toBe(worker.received[1]!.messageId);

        worker.sentFolder.letters.push(worker.received[0]!);
        endSearch();
        await check;
        expect(await openSendOf(worker)).toEqual(second);
        expect(await worker.storedRequest()).toBeUndefined();
        expect(await recordedLetters(worker)).toEqual([]);
      }, 20_000);

      it("Spec 033 AC-4: a found letter that cannot be saved is saved later, without another search", async () => {
        const worker = await sendWithoutAnswer({ isInSent: true });
        const save = vi.spyOn(LocalEncryptedFileStore.prototype, "save").mockRejectedValue(new Error("disk full"));
        try {
          await worker.beforeMcpReplyCheck();
        } finally {
          save.mockRestore();
        }
        expect(await openSendOf(worker)).toMatchObject({ status: "accepted" });
        expect(await worker.storedRequest()).toBeUndefined();

        await worker.beforeMcpReplyCheck();
        expect(await openSendOf(worker)).toBeUndefined();
        expect((await worker.storedRequest())?.state).toBe("sent");
        expect(await recordedLetters(worker)).toHaveLength(1);
        expect(worker.sentFolder.searches).toHaveLength(1);
      });

      it("Spec 033 AC-4: a found letter cannot be replaced while it is being saved", async () => {
        const worker = await sendWithoutAnswer({ isInSent: true });
        const { id } = (await openSendOf(worker))!;
        const originalSave = LocalEncryptedFileStore.prototype.save;
        const outcomes: string[] = [];
        const save = vi.spyOn(LocalEncryptedFileStore.prototype, "save").mockImplementation(async function (
          this: LocalEncryptedFileStore,
          ...args: Parameters<typeof originalSave>
        ) {
          const other = { id: "other-send", personId: PERSON_ID, brokerId: "spokeo", replacesId: id };
          outcomes.push(await worker.withDb((db) => db.openEmailSend(other).outcome));
          return originalSave.apply(this, args);
        });
        try {
          await worker.beforeMcpReplyCheck();
        } finally {
          save.mockRestore();
        }
        expect(outcomes).toEqual(["blocked"]);
        expect(await openSendOf(worker)).toBeUndefined();
        expect(await recordedLetters(worker)).toHaveLength(1);
      });

      const ENDINGS: Array<{ ending: string; end: (worker: Setup) => unknown }> = [
        { ending: "locking the vault", end: (worker) => worker.lock() },
        { ending: "stopping the server", end: (worker) => worker.stop() },
      ];
      const SEARCHES: Array<{ by: string; search: (worker: Setup) => Promise<unknown> }> = [
        { by: "a preview", search: (worker) => worker.preview() },
        { by: "a reply check over MCP", search: (worker) => worker.beforeMcpReplyCheck() },
        { by: "a job", search: (worker) => worker.queue("email_opt_out") },
        { by: "a reply check by the worker", search: (worker) => worker.queue("imap_sync") },
      ];
      it.each(ENDINGS.flatMap((ending) => SEARCHES.map((search) => ({ ...ending, ...search }))))(
        "Spec 033 AC-4: $ending ends the search by $by, and a late result changes nothing",
        async ({ end, search }) => {
          const worker = await sendWithoutAnswer({ isInSent: true });
          const before = await openSendOf(worker);
          let signal: AbortSignal | undefined;
          let endSearch = () => undefined as void;
          worker.sentFolder.duringSearch = (current) => {
            signal = current;
            return new Promise<void>((resolve) => {
              endSearch = resolve;
            });
          };
          const searching = search(worker).catch(() => undefined);
          await vi.waitFor(() => expect(worker.sentFolder.searches).toHaveLength(1), { timeout: 8000, interval: 50 });
          await end(worker);
          const wasStopped = signal?.aborted;
          endSearch();
          await searching;
          await new Promise((resolve) => setTimeout(resolve, 200));

          expect(await openSendOf(worker)).toEqual(before);
          expect(await worker.storedRequest()).toBeUndefined();
          expect(await recordedLetters(worker)).toEqual([]);
          expect(worker.received).toHaveLength(1);
          expect(wasStopped).toBe(true);
        },
        20_000,
      );

      it("Spec 033 AC-4: a slow mailbox holds up a reply check for a minute at most", async () => {
        const worker = await sendWithoutAnswer({ brokerIds: ["spokeo", "whitepages"] });
        worker.mail.answer = () => {
          throw new SmtpTransportError("The connection was lost.", { mayHaveSent: true });
        };
        await worker.send((await worker.preview("whitepages")).previewId, "whitepages");
        expect(await worker.withDb((db) => db.listUnrecordedEmailSends())).toHaveLength(2);

        worker.sentFolder.duringSearch = (signal) =>
          new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
          });
        const limit = new AbortController();
        const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
        try {
          const check = worker.beforeMcpReplyCheck();
          await vi.waitFor(() => expect(worker.sentFolder.searches).toHaveLength(1));
          expect(timeout).toHaveBeenCalledWith(60_000);
          limit.abort(new Error("The minute is over."));
          await check;
        } finally {
          timeout.mockRestore();
        }
        expect(worker.sentFolder.searches).toHaveLength(1);
        expect(await worker.withDb((db) => db.listUnrecordedEmailSends())).toHaveLength(2);
      }, 10_000);

      it("Spec 033 AC-4: a reply check for one broker or member looks only for their letters", async () => {
        const worker = await sendWithoutAnswer();
        await worker.beforeMcpReplyCheck({ brokerId: "whitepages" });
        await worker.beforeMcpReplyCheck({ personId: OTHER_PERSON_ID });
        expect(worker.sentFolder.searches).toEqual([]);
        await worker.beforeMcpReplyCheck({ personId: PERSON_ID, brokerId: "spokeo" });
        expect(worker.sentFolder.searches).toHaveLength(1);
      });

      it("Spec 033 AC-4: the scheduler still looks after the session was locked for being idle", async () => {
        const worker = await sendWithoutAnswer({ isInSent: true, hasScheduler: true });
        worker.clock.aheadMs = 20 * 60_000;
        expect((await worker.post("/api/scheduler/run-now", {})).status).toBe(423);

        worker.clock.runScheduler!();
        await vi.waitFor(async () => expect(await openSendOf(worker)).toBeUndefined(), { timeout: 8000 });
        expect((await worker.storedRequest())?.state).toBe("sent");
        expect(await recordedLetters(worker)).toHaveLength(1);
        expect(worker.received).toHaveLength(1);
      }, 20_000);

      it("Spec 033 AC-4: a job whose own letter got no answer ends once that letter is in Sent", async () => {
        const worker = await setup({ hasMailbox: true });
        worker.mail.answer = () => {
          throw new SmtpTransportError("The connection was lost.", { mayHaveSent: true });
        };
        const id = await worker.queue("email_opt_out");
        await waitForJob(worker, id, { status: "queued", lastErrorCode: "SEND_UNCONFIRMED" });
        worker.mail.answer = undefined;
        worker.sentFolder.letters.push(worker.received[0]!);

        // Skips the wait for the next try.
        await worker.withDb((db) => db.cancelJob(id) && db.retryJob(id));
        await waitForJob(worker, id, { status: "completed", resultSummaryCode: "EMAIL_ALREADY_SENT" });
        expect(await worker.storedRequest()).toMatchObject({
          state: "sent",
          messageId: worker.received[0]!.messageId,
        });
        expect(await recordedLetters(worker)).toHaveLength(1);
        expect(worker.received).toHaveLength(1);
      }, 20_000);

      it("Spec 033 AC-4: nothing is looked up without a mailbox", async () => {
        const worker = await sendWithoutAnswer({ hasMailbox: false });
        expect((await worker.preview()).sendWarning).toContain("may have been sent");
        await worker.beforeMcpReplyCheck();
        expect(worker.sentFolder.searches).toEqual([]);
      });
    });

    it("Spec 032 AC-6: a status change while a follow-up is being sent is kept", async () => {
      const worker = await setup({ request: openRequest });
      worker.mail.isHeld = true;
      const id = await worker.queue("email_follow_up", {
        // A wrong version from the caller must not matter, or this notice would be dropped.
        payload: { kind: "final_notice", requestVersion: "f".repeat(64) },
      });
      await waitForLetters(worker, 1);
      expect((await worker.setStatus({ action: "classify_reply", replyText: RESOLVED_REPLY })).status).toBe(200);
      const resolved = (await worker.storedRequest())!;
      expect(resolved.state).toBe("done_claimed");

      worker.release();
      await waitForJob(worker, id, { status: "completed", resultSummaryCode: "FINAL_NOTICE_SENT" });
      // Only the Message-ID is added, so a reply to the notice is still recognized.
      expect(await worker.storedRequest()).toEqual({ ...resolved, messageId: worker.received[0]!.messageId });
      const lifecycle = await worker.withDb((db) => db.getBrokerLifecycle(PERSON_ID, "spokeo", new Date()));
      expect(lifecycle?.stage).not.toBe("escalated");
    }, 20_000);
  });
});
