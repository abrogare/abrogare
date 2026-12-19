import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalEncryptedFileStore } from "@abrogare/core";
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
  });
});
