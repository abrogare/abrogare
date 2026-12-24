import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import {
  BrokerThrottler,
  SearchBlockedError,
  type BrokerAdapter,
  type RemovalResult,
} from "@abrogare/core";
import type { Page } from "playwright";
import { buildServer as rawBuildServer } from "./server.js";
import { withCookieJar } from "./test-cookie-jar.js";

const buildServer: typeof rawBuildServer = (options) => withCookieJar(rawBuildServer(options));

/**
 * TDD for Web GUI run control (GitHub issue #15) + audit logs + system status.
 *
 * CRITICAL INVARIANT (issue #15): search-only (dryRun: true) is the mandatory,
 * undismissable default. Submitting a real removal (mode: "execute") MUST
 * require both mode:"execute" AND confirmExecute:true, and even then STILL
 * flows exclusively through packages/core's runRemoval() privacy-minimization
 * gate.
 */
describe("run control routes (issue #15)", () => {
  let storeDir: string;
  let storePath: string;
  const originalToken = process.env.BWS_ACCESS_TOKEN;
  const originalSecret = process.env.ABROGARE_BWS_SECRET_ID;
  const originalStorePath = process.env.ABROGARE_WEB_STORE_PATH;

  function makeMockAdapter(
    brokerId: string,
    matched: boolean,
    delayMs = 0,
  ): BrokerAdapter & { optOutSpy: ReturnType<typeof vi.fn> } {
    const optOutSpy = vi.fn(async (): Promise<RemovalResult> => ({
      broker: brokerId,
      status: "submitted",
      timestamp: new Date().toISOString(),
      evidence: { submitted: true },
    }));
    return {
      brokerId,
      brokerName: `Mock ${brokerId}`,
      method: "form",
      searchUrl: `https://${brokerId}.example/`,
      optOutUrl: `https://${brokerId}.example/optout`,
      requiredFields: ["firstName", "lastName", "emails"],
      searchFields: ["firstName", "lastName"],
      search: vi.fn(async () => {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        return matched
          ? [
              {
                candidateId: `/${brokerId}/john-smith`,
                observedName: "John Smith",
                observedCity: "Seattle",
                observedState: "WA",
              },
            ]
          : [];
      }),
      optOut: optOutSpy,
      optOutSpy,
    };
  }

  async function waitForJob(app: Hono, jobId: string) {
    for (let i = 0; i < 200; i++) {
      const res = await app.request(`/api/runs/${jobId}`);
      const job = await res.json();
      if (job.status !== "running") return job;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timed out waiting for job ${jobId}`);
  }

  beforeEach(async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    storeDir = await mkdtemp(join(tmpdir(), "abrogare-web-runs-test-"));
    storePath = join(storeDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
  });

  afterEach(async () => {
    await rm(storeDir, { recursive: true, force: true });
    if (originalToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = originalToken;
    if (originalSecret === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = originalSecret;
    if (originalStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = originalStorePath;
  });

  async function unlockAndAddPerson(app: Hono) {
    await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "test-pass", confirmPassphrase: "test-pass" }),
    });
    const res = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName: "John",
        lastName: "Smith",
        emails: ["john@example.com"],
        addresses: [{ street: "123 Main St", city: "Seattle", state: "WA", zip: "98101" }],
      }),
    });
    return (await res.json()).id as string;
  }

  it("rejects POST /api/people/:id/runs with 423 when locked", async () => {
    const app = buildServer();
    const res = await app.request("/api/people/some-id/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(423);
  });

  it("defaults to search-only (dryRun:true) when mode is omitted and NEVER calls optOut()", async () => {
    const adapter = makeMockAdapter("usphonebook", true);
    const app = buildServer({
      withBrowserPage: async (fn) => fn({} as Page),
      getAdapter: (id) => (id === "usphonebook" ? adapter : undefined),
    });
    const personId = await unlockAndAddPerson(app);

    const startRes = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["usphonebook"] }),
    });
    expect(startRes.status).toBe(202);
    const started = await startRes.json();
    expect(started.mode).toBe("search-only");
    expect(started.dryRun).toBe(true);

    const finished = await waitForJob(app, started.jobId);
    expect(finished.status).toBe("completed");
    expect(finished.results).toHaveLength(1);
    expect(finished.results[0].status).toBe("dry_run_match_found");
    expect(adapter.optOutSpy).not.toHaveBeenCalled();

    // Dashboard and non-PII audit log should both reflect the run.
    const dashRes = await app.request(`/api/people/${personId}/dashboard`);
    const rows = await dashRes.json();
    const row = rows.find((r: { brokerId: string }) => r.brokerId === "usphonebook");
    expect(row.lastStatus).toBe("dry_run_match_found");

    const logsRes = await app.request(`/api/people/${personId}/logs`);
    expect(logsRes.status).toBe(200);
    const logs = await logsRes.json();
    expect(logs).toHaveLength(1);
    expect(logs[0].broker).toBe("usphonebook");
    expect(logs[0].status).toBe("dry_run_match_found");
    expect(JSON.stringify(logs)).not.toContain("john@example.com");
  });

  it("rejects mode:'execute' without explicit confirmExecute:true (400)", async () => {
    const adapter = makeMockAdapter("usphonebook", true);
    const app = buildServer({
      withBrowserPage: async (fn) => fn({} as Page),
      getAdapter: (id) => (id === "usphonebook" ? adapter : undefined),
    });
    const personId = await unlockAndAddPerson(app);

    const res = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["usphonebook"], mode: "execute" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/confirmExecute/i);
    expect(adapter.optOutSpy).not.toHaveBeenCalled();
  });

  it("executes optOut() ONLY when mode:'execute' AND confirmExecute:true AND local match confirms", async () => {
    const adapter = makeMockAdapter("usphonebook", true);
    const app = buildServer({
      withBrowserPage: async (fn) => fn({} as Page),
      getAdapter: (id) => (id === "usphonebook" ? adapter : undefined),
    });
    const personId = await unlockAndAddPerson(app);

    const startRes = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        brokerIds: ["usphonebook"],
        mode: "execute",
        confirmExecute: true,
      }),
    });
    expect(startRes.status).toBe(202);
    const started = await startRes.json();
    const finished = await waitForJob(app, started.jobId);

    expect(finished.status).toBe("completed");
    expect(finished.dryRun).toBe(false);
    expect(adapter.optOutSpy).toHaveBeenCalledTimes(1);
    expect(finished.results[0].status).toBe("submitted");
  });

  it("rejects unknown broker ids with 400 and nonexistent person with 404", async () => {
    const app = buildServer({ withBrowserPage: async (fn) => fn({} as Page) });
    const personId = await unlockAndAddPerson(app);

    const badBroker = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["does-not-exist"] }),
    });
    expect(badBroker.status).toBe(400);

    const badPerson = await app.request(`/api/people/00000000-0000-4000-8000-000000000000/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["usphonebook"] }),
    });
    expect(badPerson.status).toBe(404);
  });

  it("rejects concurrent runs with 409 Conflict to protect store integrity", async () => {
    const slowAdapter = makeMockAdapter("usphonebook", false, 80);
    const app = buildServer({
      withBrowserPage: async (fn) => fn({} as Page),
      getAdapter: (id) => (id === "usphonebook" ? slowAdapter : undefined),
    });
    const personId = await unlockAndAddPerson(app);

    const first = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["usphonebook"] }),
    });
    expect(first.status).toBe(202);
    const firstJob = await first.json();

    const second = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["usphonebook"] }),
    });
    expect(second.status).toBe(409);

    await waitForJob(app, firstJob.jobId);
  });

  it("clears in-memory run job results when POST /api/lock is called", async () => {
    const adapter = makeMockAdapter("usphonebook", true);
    const app = buildServer({
      withBrowserPage: async (fn) => fn({} as Page),
      getAdapter: (id) => (id === "usphonebook" ? adapter : undefined),
    });
    const personId = await unlockAndAddPerson(app);

    const startRes = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["usphonebook"] }),
    });
    const started = await startRes.json();
    await waitForJob(app, started.jobId);

    await app.request("/api/lock", { method: "POST" });
    await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "test-pass" }),
    });

    const jobAfterRelock = await app.request(`/api/runs/${started.jobId}`);
    expect(jobAfterRelock.status).toBe(404);
  });

  it("exposes non-PII system status via GET /api/system/status", async () => {
    const app = buildServer();
    const res = await app.request("/api/system/status");
    expect(res.status).toBe(200);
    const status = await res.json();
    expect(typeof status.flaresolverrConfigured).toBe("boolean");
    expect(typeof status.turnstileSolverConfigured).toBe("boolean");
    expect(typeof status.paywallBypassEnabled).toBe("boolean");
    expect(typeof status.recaptchaModelPresent).toBe("boolean");
    expect(typeof status.recaptchaSidecarConfigured).toBe("boolean");
    expect(status.solverProbeRequiresUnlock).toBe(true);
    expect(status.registeredBrokersCount).toBeGreaterThan(0);
    expect(status.activeRunId).toBeNull();
  });

  it("exposes scoredCandidates and requestDisclosure in run jobs, supports candidateId targeting, and keeps logs PII-free", async () => {
    const optOutSpy = vi.fn(async (_page, _profile, candidate): Promise<RemovalResult> => ({
      broker: "usphonebook",
      status: "submitted",
      timestamp: new Date().toISOString(),
      evidence: { submittedCandidateId: candidate?.candidateId ?? "none" },
    }));
    const multiAdapter: BrokerAdapter = {
      brokerId: "usphonebook",
      brokerName: "US Phone Book",
      method: "form",
      searchUrl: "https://www.usphonebook.com/",
      optOutUrl: "https://usphonebook.com/opt-out",
      requiredFields: ["firstName", "lastName", "emails"],
      searchFields: ["firstName", "lastName"],
      search: vi.fn(async () => [
        { candidateId: "/cand-a", observedName: "John Smith", observedCity: "Seattle", observedState: "WA" },
        { candidateId: "/cand-b", observedName: "John Smith", observedCity: "Seattle", observedState: "WA" },
      ]),
      optOut: optOutSpy,
    };

    const app = buildServer({
      withBrowserPage: async (fn) => fn({} as Page),
      getAdapter: (id) => (id === "usphonebook" || id === "spokeo" ? multiAdapter : undefined),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
    });
    const personId = await unlockAndAddPerson(app);

    // Reject candidateId when targeting multiple brokers
    const multiReject = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        brokerIds: ["usphonebook", "spokeo"],
        mode: "execute",
        confirmExecute: true,
        candidateId: "/cand-b",
      }),
    });
    expect(multiReject.status).toBe(400);

    // Dry-run returns scoredCandidates + requestDisclosure
    const dryRes = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["usphonebook"] }),
    });
    const dryJob = await waitForJob(app, (await dryRes.json()).jobId);
    expect(dryJob.results[0].scoredCandidates).toHaveLength(2);
    expect(dryJob.results[0].requestDisclosure.fieldsSent).toEqual(["firstName", "lastName"]);
    expect(dryJob.results[0].requestDisclosure.valuesSent).toMatchObject({ firstName: "John", lastName: "Smith" });
    expect(dryJob.results[0].requestDisclosure.fieldsWithheld).toContain("emails");
    expect(dryJob.results[0].requestDisclosure.optOutPreview.valuesWouldSend.emails).toBe("john@example.com");

    // Execute targeting specific user-verified candidateId "/cand-b"
    const execRes = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        brokerIds: ["usphonebook"],
        mode: "execute",
        confirmExecute: true,
        candidateId: "/cand-b",
      }),
    });
    expect(execRes.status).toBe(202);
    const execJob = await waitForJob(app, (await execRes.json()).jobId);
    expect(execJob.results[0].status).toBe("submitted");
    expect(optOutSpy).toHaveBeenCalledTimes(1);
    expect(optOutSpy.mock.calls[0][2]?.candidateId).toBe("/cand-b");

    // Persisted audit log still contains ZERO PII or requestDisclosure values
    const logs = await (await app.request(`/api/people/${personId}/logs`)).json();
    const rawLogs = JSON.stringify(logs);
    expect(rawLogs).not.toContain("john@example.com");
    expect(rawLogs).not.toContain("requestDisclosure");
    expect(rawLogs).not.toContain("scoredCandidates");
  });

  it("enforces shared rate-limit cooldown across consecutive runs and clears on POST /api/system/cooldowns/reset", async () => {
    let shouldRateLimit = true;
    const searchSpy = vi.fn(async () => {
      if (shouldRateLimit) {
        throw new SearchBlockedError("WAF_RATE_LIMITED", "Too many requests!!");
      }
      return [];
    });
    const rateLimitedAdapter: BrokerAdapter = {
      brokerId: "infotracer",
      brokerName: "InfoTracer",
      method: "form",
      searchUrl: "https://members.infotracer.com/removeMyData/",
      optOutUrl: "https://members.infotracer.com/removeMyData/",
      requiredFields: ["firstName", "lastName"],
      searchFields: ["firstName", "lastName"],
      search: searchSpy,
      optOut: vi.fn(),
    };

    const app = buildServer({
      withBrowserPage: async (fn) => fn({} as Page),
      getAdapter: (id) => (id === "infotracer" ? rateLimitedAdapter : undefined),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0, cooldownMinutes: 30 }),
    });
    const personId = await unlockAndAddPerson(app);

    // Run 1 trips WAF_RATE_LIMITED -> activates 30m cooldown
    const run1Res = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["infotracer"], mode: "search-only" }),
    });
    expect(run1Res.status).toBe(202);
    const run1Job = await waitForJob(app, (await run1Res.json()).jobId);
    expect(run1Job.results[0].evidence.blockedCode).toBe("WAF_RATE_LIMITED");
    expect(searchSpy).toHaveBeenCalledTimes(1);

    // Status exposes the active non-PII cooldown
    const statusRes = await app.request("/api/system/status");
    const statusBody = await statusRes.json();
    expect(statusBody.activeCooldowns).toHaveLength(1);
    expect(statusBody.activeCooldowns[0].brokerId).toBe("infotracer");

    // Run 2 fails closed with RATE_LIMIT_COOLDOWN and sends 0 PII without calling search()
    const run2Res = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["infotracer"], mode: "search-only" }),
    });
    expect(run2Res.status).toBe(202);
    const run2Job = await waitForJob(app, (await run2Res.json()).jobId);
    expect(run2Job.results[0].evidence.blockedCode).toBe("RATE_LIMIT_COOLDOWN");
    expect(run2Job.results[0].requestDisclosure.transport).toBe("none");
    expect(run2Job.results[0].requestDisclosure.fieldsSent).toEqual([]);
    expect(searchSpy).toHaveBeenCalledTimes(1);

    // Resetting cooldown allows a fresh search after VPN/IP recovery
    shouldRateLimit = false;
    const resetRes = await app.request("/api/system/cooldowns/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(resetRes.status).toBe(200);
    expect((await resetRes.json()).activeCooldowns).toEqual([]);

    const run3Res = await app.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["infotracer"], mode: "search-only" }),
    });
    expect(run3Res.status).toBe(202);
    const run3Job = await waitForJob(app, (await run3Res.json()).jobId);
    expect(run3Job.results[0].status).toBe("no_match_found");
    expect(searchSpy).toHaveBeenCalledTimes(2);
  });

  it("Spec 021 AC-4: hydrates persisted pendingMatches after server restart and allows drafting emails & dismissing candidates with empty RAM", async () => {
    const matchAdapter: BrokerAdapter = {
      brokerId: "usphonebook",
      brokerName: "USPhoneBook",
      method: "form",
      searchUrl: "https://www.usphonebook.com/",
      optOutUrl: "https://www.usphonebook.com/opt-out",
      complianceEmail: "privacy@example.com",
      legalEntityName: "USPhoneBook Test LLC",
      requiredFields: ["firstName", "lastName", "addresses"],
      searchFields: ["firstName", "lastName"],
      search: vi.fn(async () => [
        {
          candidateId: "restart-cand-1",
          profileUrl: "https://www.usphonebook.com/john-smith/restart-cand-1",
          observedName: "John Smith",
          observedCity: "Seattle",
          observedState: "WA",
        },
      ]),
      optOut: vi.fn(),
    };

    // Server instance #1 runs dry-run search and persists pendingMatches to encrypted file
    const app1 = buildServer({
      withBrowserPage: async (fn) => fn({} as Page),
      getAdapter: (id) => (id === "usphonebook" ? matchAdapter : undefined),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
    });
    const personId = await unlockAndAddPerson(app1);
    const runRes = await app1.request(`/api/people/${personId}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerIds: ["usphonebook"], mode: "search-only" }),
    });
    expect(runRes.status).toBe(202);
    const job1 = await waitForJob(app1, (await runRes.json()).jobId);
    expect(job1.results[0].status).toBe("dry_run_match_found");

    // Server instance #2 simulates a full container restart (brand-new empty runJobs Map)
    const app2 = buildServer({
      withBrowserPage: async (fn) => fn({} as Page),
      getAdapter: (id) => (id === "usphonebook" ? matchAdapter : undefined),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
    });
    const unlock2 = await app2.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "test-pass" }),
    });
    expect(unlock2.status).toBe(200);

    // 1) Dashboard exposes pendingMatchCount > 0 with empty RAM
    const dashRows = await (await app2.request(`/api/people/${personId}/dashboard`)).json();
    const uspRow = dashRows.find((r: { brokerId: string }) => r.brokerId === "usphonebook");
    expect(uspRow.lastStatus).toBe("dry_run_match_found");
    expect(uspRow.pendingMatchCount).toBe(1);

    // 2) GET /runs hydrates persisted candidates seamlessly
    const runsAfterRestart = await (await app2.request(`/api/people/${personId}/runs`)).json();
    expect(runsAfterRestart).toHaveLength(1);
    expect(runsAfterRestart[0].results[0].broker).toBe("usphonebook");
    expect(runsAfterRestart[0].results[0].scoredCandidates[0].candidate.candidateId).toBe(
      "restart-cand-1",
    );

    // 3) Drafting an email works directly from the re-scored persisted snapshot
    const draftRes = await app2.request(
      `/api/people/${personId}/brokers/usphonebook/email-draft`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "initial", candidateId: "restart-cand-1" }),
      },
    );
    expect(draftRes.status).toBe(200);
    const draftBody = await draftRes.json();
    expect(draftBody.draft.body).toContain("John Smith");

    // 4) Dismissing as "Not me" updates status to no_match_found and blocks drafting (fail-closed)
    const dismissRes = await app2.request(`/api/people/${personId}/dismissed-candidates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        brokerId: "usphonebook",
        candidateId: "restart-cand-1",
        profileUrl: "https://www.usphonebook.com/john-smith/restart-cand-1",
        observedName: "John Smith",
      }),
    });
    expect(dismissRes.status).toBe(200);

    const dashAfterDismiss = await (await app2.request(`/api/people/${personId}/dashboard`)).json();
    const uspAfter = dashAfterDismiss.find((r: { brokerId: string }) => r.brokerId === "usphonebook");
    expect(uspAfter.lastStatus).toBe("no_match_found");
    expect(uspAfter.pendingMatchCount).toBe(0);

    const blockedDraft = await app2.request(
      `/api/people/${personId}/brokers/usphonebook/email-draft`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "initial", candidateId: "restart-cand-1" }),
      },
    );
    expect(blockedDraft.status).toBe(400);

    // 5) Restore candidate, then mark removal email sent -> transitions status to submitted and clears pendingMatches
    const restoreRes = await app2.request(`/api/people/${personId}/dismissed-candidates`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerId: "usphonebook", candidateId: "restart-cand-1" }),
    });
    expect(restoreRes.status).toBe(200);

    const markSentRes = await app2.request(
      `/api/people/${personId}/brokers/usphonebook/email-status`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mark_sent",
          candidateId: "restart-cand-1",
          referenceId: "req-1122aabb",
        }),
      },
    );
    expect(markSentRes.status).toBe(200);

    const dashAfterSent = await (await app2.request(`/api/people/${personId}/dashboard`)).json();
    const uspSent = dashAfterSent.find((r: { brokerId: string }) => r.brokerId === "usphonebook");
    expect(uspSent.lastStatus).toBe("submitted");
    expect(uspSent.pendingMatchCount).toBe(0);
  });
});
