import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LocalEncryptedFileStore,
  type BrokerAdapter,
  type SearchCandidate,
} from "@abrogare/core";
import { buildServer } from "./server.js";

const PASSPHRASE = "test-passphrase-spec022-sqlite-99";
const PERSON_ID = "33333333-3333-4333-8333-333333333333";

function make40CandidatesAdapter(): BrokerAdapter {
  const candidates: SearchCandidate[] = [];
  for (let i = 1; i <= 40; i++) {
    const strong = i <= 30;
    candidates.push({
      candidateId: `bulk-cand-${String(i).padStart(3, "0")}`,
      profileUrl: `https://www.usphonebook.com/alex-sqlite-canary/p${i}`,
      observedName: "Alex SqliteCanary",
      observedStreet: strong ? "888 Vault Row Blvd" : `${i}0 Other Ln`,
      observedCity: strong ? "Madison" : "Green Bay",
      observedState: "WI",
      observedZip: strong ? "53703" : "54301",
      observedPhone: strong ? "608-555-0144" : undefined,
      observedRelatives: [`Relative ${i}`],
    });
  }

  return {
    brokerId: "usphonebook",
    brokerName: "USPhonebook",
    method: "form",
    searchUrl: "https://www.usphonebook.com/",
    optOutUrl: "https://www.usphonebook.com/opt-out",
    complianceEmail: "privacy@example.com",
    searchCapability: "working",
    optOutCapability: "manual_captcha",
    searchFields: ["firstName", "lastName", "addresses"],
    requiredFields: ["firstName", "lastName", "emails"],
    async search() {
      return candidates;
    },
    async optOut() {
      return {
        broker: "usphonebook",
        status: "requires_manual_verification",
        timestamp: new Date().toISOString(),
        evidence: { manualReason: "test stub" },
      };
    },
  };
}

describe("Spec 022 Web API: Encrypted SQLite Engine, Unlimited Listings & Durable Job Queue", () => {
  let tempDir: string;
  let storePath: string;
  let cleanups: Array<() => void> = [];
  const origStorePath = process.env.ABROGARE_WEB_STORE_PATH;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "abrogare-web-enginedb-"));
    storePath = join(tempDir, "household.json.enc");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    cleanups = [];

    const store = new LocalEncryptedFileStore(storePath, PASSPHRASE);
    await store.save({
      people: [
        {
          id: PERSON_ID,
          firstName: "Alex",
          lastName: "SqliteCanary",
          formerNames: [],
          dateOfBirth: "1985-03-10",
          addresses: [
            {
              street: "888 Vault Row Blvd",
              city: "Madison",
              state: "WI",
              zip: "53703",
              country: "US",
            },
          ],
          emails: ["alex.sqlite@example.com"],
          phones: ["608-555-0144"],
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

  async function unlockServer(app: ReturnType<typeof buildServer>): Promise<string> {
    const res = await app.request("/api/unlock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passphrase: PASSPHRASE }),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    const match = /abrogare_session=([^;]+)/.exec(setCookie);
    expect(match?.[1]).toBeTruthy();
    return `abrogare_session=${match![1]}`;
  }

  // AC-5: Full >25 listing persistence across restart, timeline endpoint, lifecycle daysInStage/SLA, and durable job queue API
  it("AC-5: persists all 40 search candidates across server restart, serves timeline & lifecycle metrics, and manages durable queue jobs", async () => {
    const adapter = make40CandidatesAdapter();
    const app1 = buildServer({
      getAdapter: (id) => (id === "usphonebook" ? adapter : undefined),
      withBrowserPage: async (fn) => fn({} as never),
      onRegisterCleanup: (fn) => cleanups.push(fn),
    });
    const cookie1 = await unlockServer(app1);

    // Trigger a search returning 40 candidates (> legacy 25 cap)
    const runRes = await app1.request(`/api/people/${PERSON_ID}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookie1 },
      body: JSON.stringify({ brokerIds: ["usphonebook"], mode: "search-only" }),
    });
    expect(runRes.status).toBe(202);
    const { jobId } = (await runRes.json()) as { jobId: string };

    // Wait for search job to complete
    for (let i = 0; i < 40; i++) {
      const poll = await app1.request(`/api/runs/${jobId}`, { headers: { cookie: cookie1 } });
      const data = (await poll.json()) as { status: string };
      if (data.status === "completed" || data.status === "failed") break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Enqueue a durable job via POST /api/engine/jobs
    const enqueueRes = await app1.request("/api/engine/jobs", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookie1 },
      body: JSON.stringify({
        personId: PERSON_ID,
        brokerId: "usphonebook",
        jobType: "verify_removal",
        priority: 50,
        runAfter: "2027-01-05T10:00:00.000Z",
        dedupeKey: `${PERSON_ID}:usphonebook:verify_removal`,
      }),
    });
    expect(enqueueRes.status).toBe(201);
    const enqueued = (await enqueueRes.json()) as { id: string; status: string };
    expect(enqueued.status).toBe("queued");

    // Simulate FULL server restart (close app1 -> fresh app2 with empty RAM)
    while (cleanups.length > 0) cleanups.pop()!();

    // Verify raw SQLite file on disk holds ZERO plaintext PII canaries
    const rawDbBytes = readFileSync(`${storePath}.engine.db`).toString("latin1");
    expect(rawDbBytes).not.toContain("Alex SqliteCanary");
    expect(rawDbBytes).not.toContain("888 Vault Row Blvd");
    expect(rawDbBytes).not.toContain("608-555-0144");

    const app2 = buildServer({
      getAdapter: (id) => (id === "usphonebook" ? adapter : undefined),
      withBrowserPage: async (fn) => fn({} as never),
      onRegisterCleanup: (fn) => cleanups.push(fn),
    });
    const cookie2 = await unlockServer(app2);

    // 1. GET /api/people/:id/runs hydrates ALL 40 candidates after cold restart (not capped at 25!)
    const runsRes = await app2.request(`/api/people/${PERSON_ID}/runs`, {
      headers: { cookie: cookie2 },
    });
    expect(runsRes.status).toBe(200);
    const runs = (await runsRes.json()) as Array<{
      results: Array<{ broker: string; scoredCandidates?: unknown[] }>;
    }>;
    const uspRun = runs.flatMap((r) => r.results).find((r) => r.broker === "usphonebook");
    expect(uspRun?.scoredCandidates).toHaveLength(40);

    // 1b. Candidate #30 (beyond the legacy 25-item cap!) is still draftable after cold restart
    const draftRes = await app2.request(
      `/api/people/${PERSON_ID}/brokers/usphonebook/email-draft`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie2 },
        body: JSON.stringify({ kind: "initial", candidateId: "bulk-cand-030" }),
      },
    );
    expect(draftRes.status).toBe(200);
    const draftBody = (await draftRes.json()) as { draft: { subject: string; body: string } };
    expect(draftBody.draft.body).toContain("https://www.usphonebook.com/alex-sqlite-canary/p30");

    // 2. GET /api/people/:id/dashboard includes SQLite lifecycle metrics & full pendingMatchCount = 30
    const dashRes = await app2.request(`/api/people/${PERSON_ID}/dashboard`, {
      headers: { cookie: cookie2 },
    });
    expect(dashRes.status).toBe(200);
    const dashRows = (await dashRes.json()) as Array<{
      brokerId: string;
      lifecycleStage?: string;
      daysInStage?: number;
      totalListingsSeen?: number;
      activeListingCount?: number;
      pendingMatchCount: number;
    }>;
    const uspRow = dashRows.find((r) => r.brokerId === "usphonebook");
    expect(uspRow?.lifecycleStage).toBe("awaiting_review");
    expect(uspRow?.daysInStage).toBeGreaterThanOrEqual(0);
    expect(uspRow?.totalListingsSeen).toBe(40);
    expect(uspRow?.activeListingCount).toBe(30);
    expect(uspRow?.pendingMatchCount).toBe(30);

    // 3. GET /api/people/:id/brokers/:brokerId/timeline returns all 40 decrypted listings + lifecycle + events
    const tlRes = await app2.request(`/api/people/${PERSON_ID}/brokers/usphonebook/timeline`, {
      headers: { cookie: cookie2 },
    });
    expect(tlRes.status).toBe(200);
    const timeline = (await tlRes.json()) as {
      lifecycle: { stage: string; totalListingsSeen: number };
      listings: unknown[];
      events: unknown[];
      emails: unknown[];
    };
    expect(timeline.lifecycle.stage).toBe("awaiting_review");
    expect(timeline.listings).toHaveLength(40);
    expect(timeline.events.length).toBeGreaterThanOrEqual(1);

    // 4. GET /api/engine/queue shows the durable job survived restart and supports cancel/retry
    const queueRes = await app2.request("/api/engine/queue", { headers: { cookie: cookie2 } });
    expect(queueRes.status).toBe(200);
    const queueBody = (await queueRes.json()) as {
      stats: { queued: number };
      jobs: Array<{ id: string; status: string; jobType: string }>;
    };
    expect(queueBody.stats.queued).toBe(1);
    expect(queueBody.jobs.some((j) => j.id === enqueued.id)).toBe(true);

    const cancelRes = await app2.request(`/api/engine/jobs/${enqueued.id}/cancel`, {
      method: "POST",
      headers: { cookie: cookie2 },
    });
    expect(cancelRes.status).toBe(200);

    const retryRes = await app2.request(`/api/engine/jobs/${enqueued.id}/retry`, {
      method: "POST",
      headers: { cookie: cookie2 },
    });
    expect(retryRes.status).toBe(200);
  });
});
