import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import type { BrokerAdapter, RemovalResult } from "@abrogare/core";
import type { Page } from "playwright";
import {
  BrokerThrottler,
  LocalEncryptedFileStore,
  isJurisdictionInForce,
  listJurisdictions,
} from "@abrogare/core";
import { buildServer } from "./server.js";
import { withCookieJar } from "./test-cookie-jar.js";

const PASS = "synthetic-test-passphrase";
const PERSON_EMAIL = "alex@example.com";
const REPLY_TEXT = "Please provide a passport to complete verification. Ticket ID: CASE-1234.";

describe("email draft, status, and jurisdiction routes", () => {
  let storeDir: string;
  let storePath: string;
  let app: Hono;
  let personId: string;
  let adapter: BrokerAdapter;
  const originalStorePath = process.env.ABROGARE_WEB_STORE_PATH;
  const originalToken = process.env.BWS_ACCESS_TOKEN;
  const originalSecret = process.env.ABROGARE_BWS_SECRET_ID;
  const brokerId = "usphonebook";

  const makeAdapter = (overrides: Partial<BrokerAdapter> = {}): BrokerAdapter => ({
    brokerId,
    brokerName: "Example Data LLC",
    legalEntityName: "Example Data LLC",
    complianceEmail: "privacy@example.com",
    complianceSource: "https://example.com/privacy",
    sharedPortalFamily: { portalName: "Example Portal", relatedBrands: ["Example Data"] },
    method: "form",
    searchUrl: "https://example.com/search",
    optOutUrl: "https://example.com/opt-out",
    requiredFields: ["firstName", "lastName", "emails"],
    searchFields: ["firstName", "lastName"],
    search: vi.fn(async () => [{
      candidateId: "candidate-123",
      profileUrl: "https://example.com/profile/123",
      observedName: "Alex Example",
      observedCity: "Madison",
      observedState: "WI",
    }]),
    optOut: vi.fn(async (): Promise<RemovalResult> => ({
      broker: brokerId,
      status: "submitted",
      timestamp: new Date().toISOString(),
      evidence: { submitted: true },
    })),
    ...overrides,
  });

  beforeEach(async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    storeDir = await mkdtemp(join(tmpdir(), "abrogare-web-email-test-"));
    storePath = join(storeDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    adapter = makeAdapter();
    app = withCookieJar(buildServer({
      getAdapter: (id) => id === brokerId ? adapter : undefined,
      withBrowserPage: async (fn) => fn({} as Page),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
    }));
    await unlock();
    const created = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName: "Alex",
        lastName: "Example",
        emails: [PERSON_EMAIL],
        phones: ["+1-555-010-0200"],
        dateOfBirth: "1985-04-03",
        addresses: [{ street: "987 Synthetic Street", city: "Madison", state: "WI", zip: "53703" }],
      }),
    });
    personId = (await created.json()).id as string;
  });

  afterEach(async () => {
    await rm(storeDir, { recursive: true, force: true });
    if (originalStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = originalStorePath;
    if (originalToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = originalToken;
    if (originalSecret === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = originalSecret;
  });

  async function unlock() {
    const res = await app?.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: PASS, confirmPassphrase: PASS }),
    });
    return res;
  }

  const draftPath = (id = personId, targetBroker = brokerId) =>
    `/api/people/${id}/brokers/${targetBroker}/email-draft`;
  const statusPath = (id = personId, targetBroker = brokerId) =>
    `/api/people/${id}/brokers/${targetBroker}/email-status`;
  const postJson = (path: string, value: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(value),
    });

  async function runSearch(candidateId = "candidate-123") {
    const started = await postJson(`/api/people/${personId}/runs`, { brokerIds: [brokerId] });
    expect(started.status).toBe(202);
    const { jobId } = await started.json();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const job = await (await app.request(`/api/runs/${jobId}`)).json();
      if (job.status !== "running") {
        expect(job.status).toBe("completed");
        if (candidateId) expect(job.results[0].scoredCandidates.some((candidate: { candidate: { candidateId: string } }) => candidate.candidate.candidateId === candidateId)).toBe(true);
        return job;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Timed out waiting for the synthetic broker search.");
  }

  async function markSent() {
    const response = await postJson(statusPath(), {
      action: "mark_sent",
      referenceId: "req-deadbeef",
      jurisdictionId: "us-ca",
    });
    expect(response.status).toBe(200);
    return (await response.json()).emailRequest;
  }

  it("returns 423 while locked for both email endpoints, and no-store on every response", async () => {
    const dashboardResponse = await app.request(`/api/people/${personId}/dashboard`);
    const unlockedResponses = [await app.request("/api/jurisdictions"), dashboardResponse, await app.request(draftPath()), await app.request(statusPath(), { method: "POST", body: "{}" })];
    for (const response of unlockedResponses) expect(response.headers.get("cache-control")).toContain("no-store");
    await app.request("/api/lock", { method: "POST" });
    const draft = await postJson(draftPath(), { candidateId: "candidate-123" });
    const status = await postJson(statusPath(), { action: "mark_sent", referenceId: "req-deadbeef" });
    expect(draft.status).toBe(423);
    expect(status.status).toBe(423);
    expect(draft.headers.get("cache-control")).toContain("no-store");
    expect(status.headers.get("cache-control")).toContain("no-store");
  });

  it("blocks cross-origin requests for both mutation routes with no-store headers", async () => {
    for (const path of [draftPath(), statusPath()]) {
      const response = await postJson(path, {}, { Origin: "https://evil.example" });
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
  });

  it("serves jurisdiction data and exposes compliance metadata and email request on dashboard", async () => {
    const jurisdictions = await app.request("/api/jurisdictions");
    expect(jurisdictions.status).toBe(200);
    expect(await jurisdictions.json()).toEqual({
      jurisdictions: listJurisdictions().map((j) => ({
        ...j,
        inForce: isJurisdictionInForce(j),
      })),
    });
    expect(jurisdictions.headers.get("cache-control")).toContain("no-store");

    const dashboard = await (await app.request(`/api/people/${personId}/dashboard`)).json();
    const broker = dashboard.find((item: { brokerId: string }) => item.brokerId === brokerId);
    expect(broker).toMatchObject({ complianceEmail: "privacy@example.com", legalEntityName: "Example Data LLC", complianceSource: "https://example.com/privacy", sharedPortalFamily: { portalName: "Example Portal" } });
    expect(broker.emailRequest).toBeNull();
  });

  it("rejects brokers without a compliance email, missing person email, and absent in-memory match", async () => {
    adapter = makeAdapter({ complianceEmail: undefined });
    let response = await postJson(draftPath(), { candidateId: "candidate-123" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/compliance email/i);

    adapter = makeAdapter();
    const { LocalEncryptedFileStore } = await import("@abrogare/core");
    const store = new LocalEncryptedFileStore(storePath, PASS);
    const household = await store.load();
    household.people[0]!.emails = [];
    await store.save(household);
    response = await postJson(draftPath(), { candidateId: "candidate-123" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/email address/i);

    household.people[0]!.emails = [PERSON_EMAIL];
    await store.save(household);
    response = await postJson(draftPath(), { candidateId: "candidate-1" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(
      "No scored candidate found for this broker. Run a search first.",
    );
  });

  it("requires a confirmed candidate and returns a privacy-minimized initial draft", async () => {
    adapter = makeAdapter({ search: vi.fn(async () => [{
      candidateId: "low-score",
      observedName: "Someone Else",
      observedCity: "Madison",
      observedState: "WI",
    }]) });
    await runSearch("low-score");
    let response = await postJson(draftPath(), { candidateId: "low-score" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/MATCH_CONFIDENCE_THRESHOLD/);

    adapter = makeAdapter();
    await runSearch();
    response = await postJson(draftPath(), { candidateId: "candidate-123" });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.draft).toMatchObject({
      referenceId: expect.stringMatching(/^req-[0-9a-f]{8}$/),
      to: "privacy@example.com",
      fieldsIncluded: expect.arrayContaining(["firstName", "lastName", "emails"]),
      fieldsWithheld: expect.arrayContaining(["dateOfBirth", "phones"]),
    });
    expect(payload.draft.subject).toContain(payload.draft.referenceId);
    expect(payload.draft.body).toContain("Alex Example");
    expect(payload.draft.mailtoUrl).toContain("mailto:privacy@example.com");
    const serialized = JSON.stringify(payload);
    for (const withheld of ["1985-04-03", "+1-555-010-0200", "987 Synthetic Street", "53703"]) expect(serialized).not.toContain(withheld);
    const rawLog = await readFile(`${storePath}.runs.jsonl`, "utf8").catch(() => "");
    expect(rawLog).not.toContain(payload.draft.subject);
    expect(rawLog).not.toContain(payload.draft.body);
    expect(rawLog).not.toContain(payload.draft.to);
    expect(rawLog).not.toContain(payload.draft.mailtoUrl);
    expect(rawLog).not.toContain("valuesIncluded");
  });

  it("preserves searchUrl-host listing links in manual drafts when optOutUrl uses a shared suppression portal", async () => {
    adapter = makeAdapter({
      searchUrl: "https://www.truthfinder.com/people-search/",
      optOutUrl: "https://suppression.peopleconnect.us/login",
      search: vi.fn(async () => [{
        candidateId: "tf-123",
        profileUrl: "https://www.truthfinder.com/search/?pid=tf-123",
        observedName: "Alex Example",
        observedAgeRange: "40",
        observedCity: "Madison",
        observedState: "WI",
      }]),
    });
    await runSearch("tf-123");
    const response = await postJson(draftPath(), { candidateId: "tf-123" });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.draft.body).toContain("https://www.truthfinder.com/search/?pid=tf-123");
  });

  it("persists only request metadata on mark_sent and exposes it via fresh store load and dashboard", async () => {
    const emailRequest = await markSent();
    expect(emailRequest).toMatchObject({ ref: "req-deadbeef", state: "sent", refusalCount: 0 });
    const freshStore = new LocalEncryptedFileStore(storePath, PASS);
    expect((await freshStore.load()).people[0]!.brokerRunHistory[brokerId]!.emailRequest).toEqual(emailRequest);
    const dashboard = await (await app.request("/api/dashboard")).json();
    expect(dashboard.people[0].brokers.find((item: { brokerId: string }) => item.brokerId === brokerId).emailRequest).toEqual(emailRequest);
    const rawLog = await readFile(`${storePath}.runs.jsonl`, "utf8");
    expect(rawLog).toContain('"emailMarkedSent":true');
    expect(rawLog).toContain('"ref":"req-deadbeef"');
    for (const forbidden of ["Alex", PERSON_EMAIL, "subject", "body", "privacy@example.com"]) expect(rawLog).not.toContain(forbidden);
  });

  it("classifies a refusal, stores only classification metadata, and drafts follow-ups using the same reference", async () => {
    await markSent();
    const classificationResponse = await postJson(statusPath(), { action: "classify_reply", replyText: REPLY_TEXT });
    expect(classificationResponse.status).toBe(200);
    const classified = await classificationResponse.json();
    expect(classified.classification).toMatchObject({ category: "wants_id", brokerTicketId: "CASE-1234", recommendedFollowUp: "refuse_id" });
    expect(classified.emailRequest).toMatchObject({ state: "wants_id", refusalCount: 1, brokerTicketId: "CASE-1234" });

    const refuseDraft = await postJson(draftPath(), { kind: "refuse_id" });
    expect(refuseDraft.status).toBe(200);
    const refused = await refuseDraft.json();
    expect(refused.draft.referenceId).toBe("req-deadbeef");
    expect(refused.draft.subject).toContain("CASE-1234");
    expect(refused.draft.body).toContain("CASE-1234");
    const finalDraft = await postJson(draftPath(), { kind: "final_notice" });
    expect(finalDraft.status).toBe(200);
    expect((await finalDraft.json()).draft.referenceId).toBe("req-deadbeef");

    const rawLog = await readFile(`${storePath}.runs.jsonl`, "utf8");
    expect(rawLog).toContain('"replyClass":"wants_id"');
    expect(rawLog).not.toContain(REPLY_TEXT);
    const saved = await new LocalEncryptedFileStore(storePath, PASS).load();
    expect(JSON.stringify(saved)).not.toContain(REPLY_TEXT);
    expect(rawLog).not.toContain("valuesIncluded");
  });

  it("recommends a final notice after another refusal, marks it sent with a seven-day due date, and escalates", async () => {
    await markSent();
    const reply = "Please provide a passport to process this request. Ticket ID: CASE-5678.";
    await postJson(statusPath(), { action: "classify_reply", replyText: reply });
    const second = await postJson(statusPath(), { action: "classify_reply", replyText: reply });
    expect((await second.json()).classification.recommendedFollowUp).toBe("final_notice");
    const before = Date.now();
    const finalSent = await postJson(statusPath(), { action: "mark_final_notice_sent" });
    expect(finalSent.status).toBe(200);
    let emailRequest = (await finalSent.json()).emailRequest;
    const due = Date.parse(emailRequest.dueAt);
    expect(due).toBeGreaterThanOrEqual(before + 7 * 86_400_000 - 1000);
    expect(due).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000 + 1000);
    expect(emailRequest.state).toBe("final_notice_sent");
    const escalated = await postJson(statusPath(), { action: "mark_escalated" });
    emailRequest = (await escalated.json()).emailRequest;
    expect(emailRequest.state).toBe("escalated");
  });

  it("preserves state for an untrusted moved-to redirect and flags manual verification", async () => {
    await markSent();
    const response = await postJson(statusPath(), {
      action: "classify_reply",
      replyText: `Please send your request to redirect@${"gmail.com"}.`,
    });
    const payload = await response.json();
    expect(payload.classification).toMatchObject({ category: "moved", redirectDomainTrusted: false, requiresManualDomainVerification: true });
    expect(payload.emailRequest.state).toBe("sent");
  });

  it("validates malformed JSON, unknown jurisdictions, oversized replies, and concurrent status updates", async () => {
    const invalidJson = await app.request(draftPath(), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    expect(invalidJson.status).toBe(400);
    const invalidStatusJson = await app.request(statusPath(), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    expect(invalidStatusJson.status).toBe(400);
    const unknownAction = await postJson(statusPath(), { action: "unknown" });
    expect(unknownAction.status).toBe(400);

    const badDeadline = await postJson(statusPath(), {
      action: "mark_sent",
      referenceId: "req-1234abcd",
      responseDeadlineDays: 999,
    });
    expect(badDeadline.status).toBe(400);

    const badDraftJurisdiction = await postJson(draftPath(), {
      kind: "initial",
      candidateId: "candidate-123",
      jurisdictionId: "not-a-real-jurisdiction",
    });
    expect(badDraftJurisdiction.status).toBe(400);

    const badJurisdiction = await postJson(statusPath(), {
      action: "mark_sent",
      referenceId: "req-1234abcd",
      jurisdictionId: "not-a-real-jurisdiction",
    });
    expect(badJurisdiction.status).toBe(400);

    await markSent();
    const emptyReply = await postJson(statusPath(), { action: "classify_reply", replyText: "   " });
    expect(emptyReply.status).toBe(400);

    const hugeReply = await postJson(statusPath(), {
      action: "classify_reply",
      replyText: "x".repeat(40_000),
    });
    expect(hugeReply.status).toBe(400);

    const refusalReply = "Please send a government-issued photo ID to verify your identity.";
    const [r1, r2] = await Promise.all([
      postJson(statusPath(), { action: "classify_reply", replyText: refusalReply }),
      postJson(statusPath(), { action: "classify_reply", replyText: refusalReply }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const saved = await new LocalEncryptedFileStore(storePath, PASS).load();
    expect(saved.people[0]?.brokerRunHistory[brokerId]?.emailRequest?.refusalCount).toBe(2);
  });

  it("Spec 011 AC-1/AC-2/AC-4: Tier A initial and follow-up drafts via HTTP never leak divergent vault city/state or married surname, and unbound allowExtraFields gets 400", async () => {
    const staleAdapter = makeAdapter({
      search: vi.fn(async () => [
        {
          candidateId: "stale-cand-1",
          profileUrl: "https://example.com/profile/stale-1",
          observedName: "Alex OldMaiden",
          observedCity: "Oldtown",
          observedState: "OH",
        },
      ]),
    });
    app = withCookieJar(
      buildServer({
        getAdapter: (id) => (id === brokerId ? staleAdapter : undefined),
        withBrowserPage: async (fn) => fn({} as Page),
        throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      }),
    );

    const unlockRes = await postJson("/api/unlock", { passphrase: PASS, confirmPassphrase: PASS });
    expect(unlockRes.status).toBe(200);

    const addPerson = await postJson("/api/people", {
      firstName: "Alex",
      middleName: "CanaryMid",
      lastName: "CanaryMarried",
      formerNames: ["Alex OldMaiden"],
      dateOfBirth: "1986-07-04",
      emails: ["alex-real@example.com"],
      phones: ["+1-512-555-0188"],
      addresses: [
        {
          street: "999 Canary Blvd",
          city: "CanaryCurrentCity",
          state: "TX",
          zip: "78702",
        },
        {
          street: "12 Old Lane",
          city: "Oldtown",
          state: "OH",
          zip: "43001",
        },
      ],
    });
    expect(addPerson.status).toBe(201);
    const createdPerson = (await addPerson.json()) as { id: string };
    personId = createdPerson.id;

    // Run search-only to populate confirmed in-memory candidate
    await runSearch("stale-cand-1");

    // 1. Initial Tier A draft uses broker-observed name + stale city only
    const initRes = await postJson(draftPath(), {
      kind: "initial",
      candidateId: "stale-cand-1",
    });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as {
      draft: { subject: string; body: string; mailtoUrl?: string; referenceId: string };
    };
    const initBlob = `${initBody.draft.subject}\n${initBody.draft.body}\n${initBody.draft.mailtoUrl ?? ""}`;
    expect(initBody.draft.body).toContain("Alex OldMaiden");
    expect(initBody.draft.body).toContain("Oldtown, OH");
    for (const secret of ["CanaryMarried", "CanaryMid", "CanaryCurrentCity", "999 Canary Blvd", "78702", "555-0188"]) {
      expect(initBlob).not.toContain(secret);
    }

    // 2. Mark sent (persisting observedTarget inside encrypted vault), then simulate
    //    a full server restart (wiping in-memory runJobs) and verify Tier A follow-up
    //    remains bound to the exact originally reviewed listing and leaks ZERO vault secrets!
    const markRes = await postJson(statusPath(), {
      action: "mark_sent",
      referenceId: initBody.draft.referenceId,
      candidateId: "stale-cand-1",
    });
    expect(markRes.status).toBe(200);

    // Rebuild server from scratch (zero in-memory runJobs) and unlock vault again
    app = withCookieJar(
      buildServer({
        getAdapter: (id) => (id === brokerId ? staleAdapter : undefined),
        withBrowserPage: async (fn) => fn({} as Page),
        throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      }),
    );
    const reUnlock = await postJson("/api/unlock", { passphrase: PASS });
    expect(reUnlock.status).toBe(200);

    const followUpRes = await postJson(draftPath(), {
      kind: "overdue_reminder",
      // Even if a caller attempts to inject a different URL, preview MUST stay bound to persisted observedTarget!
      profileUrl: "https://example.com/profile/different-listing",
    });
    expect(followUpRes.status).toBe(200);
    const followUpBody = (await followUpRes.json()) as {
      draft: { subject: string; body: string; mailtoUrl?: string };
    };
    const followBlob = `${followUpBody.draft.subject}\n${followUpBody.draft.body}\n${followUpBody.draft.mailtoUrl ?? ""}`;
    expect(followUpBody.draft.body).toContain("https://example.com/profile/stale-1");
    expect(followUpBody.draft.body).not.toContain("different-listing");
    expect(followUpBody.draft.body).toContain("Oldtown, OH");
    for (const secret of ["CanaryMarried", "CanaryMid", "CanaryCurrentCity", "999 Canary Blvd", "78702", "555-0188"]) {
      expect(followBlob).not.toContain(secret);
    }

    // 3. AC-4: allowExtraFields: true without an explicit candidateId MUST fail closed with 400
    const badExtra = await postJson(`/api/people/${personId}/runs`, {
      brokerIds: [brokerId],
      mode: "execute",
      allowExtraFields: true,
    });
    expect(badExtra.status).toBe(400);
  });

  it("rejects not-yet-in-force explicit jurisdictions server-side and renders jurisdiction labels in directory.js", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // 2027-01-01T05:59:59Z is 2026-12-31 23:59:59 CST (America/Chicago) — LA/OK not yet in force
      vi.setSystemTime(new Date("2027-01-01T05:59:59.000Z"));
      expect((await postJson("/api/unlock", { passphrase: PASS })).status).toBe(200);

      const listRes = await app.request("/api/jurisdictions");
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        jurisdictions: Array<{ id: string; label: string; inForce: boolean; effectiveDate?: string }>;
      };
      const la = listBody.jurisdictions.find((j) => j.id === "us-la");
      const ok = listBody.jurisdictions.find((j) => j.id === "us-ok");
      const tx = listBody.jurisdictions.find((j) => j.id === "us-tx");
      expect(la).toMatchObject({ label: "Louisiana (LA)", inForce: false, effectiveDate: "2027-01-01" });
      expect(ok).toMatchObject({ label: "Oklahoma (OK)", inForce: false, effectiveDate: "2027-01-01" });
      expect(tx).toMatchObject({ label: "Texas (TX)", inForce: true });

      const draftBlocked = await postJson(draftPath(), {
        kind: "initial",
        jurisdictionId: "us-la",
      });
      expect(draftBlocked.status).toBe(400);
      expect(((await draftBlocked.json()) as { error: string }).error).toMatch(/2027-01-01.*not yet in force/i);

      const statusBlocked = await postJson(statusPath(), {
        action: "mark_sent",
        referenceId: "req-abcd1234",
        jurisdictionId: "us-ok",
      });
      expect(statusBlocked.status).toBe(400);
      expect(((await statusBlocked.json()) as { error: string }).error).toMatch(/2027-01-01.*not yet in force/i);

      // Advance 1 second to local CST midnight Jan 1, 2027 — LA/OK activate automatically
      vi.setSystemTime(new Date("2027-01-01T06:00:00.000Z"));
      const listAfter = (await (await app.request("/api/jurisdictions")).json()) as {
        jurisdictions: Array<{ id: string; inForce: boolean }>;
      };
      expect(listAfter.jurisdictions.find((j) => j.id === "us-la")?.inForce).toBe(true);
      expect(listAfter.jurisdictions.find((j) => j.id === "us-ok")?.inForce).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // Regression guard: directory.js must render j.label (never undefined j.name) and disable inactive options
    const dirJs = await readFile(join(process.cwd(), "public", "directory.js"), "utf8");
    expect(dirJs).toContain("${j.label} (${j.statuteName})");
    expect(dirJs).not.toContain("${j.name} (${j.statuteName})");
    expect(dirJs).toContain("opt.disabled = true");
  });
});
