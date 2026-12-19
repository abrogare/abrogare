import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EngineDatabase } from "./database.js";
import { DurableJobRunner } from "./job-runner.js";

const PERSON_ID = "22222222-2222-4222-8222-222222222222";
const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "abrogare-job-queue-"));
  tempDirs.push(dir);
  return join(dir, "engine.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Spec 022 Durable Job Queue & Runner", () => {
  // AC-4: Deduplication, priority, run_after scheduling, crash recovery, exponential backoff, zero-PII queue stats
  it("AC-4: deduplicates active jobs, respects priority & run_after, and recovers orphaned running jobs after restart", () => {
    const dbPath = createTempDbPath();
    const key = randomBytes(32);
    const db1 = new EngineDatabase(dbPath, key);

    const now = new Date("2026-12-19T12:00:00.000Z");

    // Enqueue with same dedupeKey twice -> must return the existing active job ID
    const first = db1.enqueueJob({
      personId: PERSON_ID,
      brokerId: "spokeo",
      jobType: "search_broker",
      priority: 10,
      dedupeKey: `${PERSON_ID}:spokeo:search_broker`,
      runAfter: now.toISOString(),
    });
    const duplicate = db1.enqueueJob({
      personId: PERSON_ID,
      brokerId: "spokeo",
      jobType: "search_broker",
      priority: 10,
      dedupeKey: `${PERSON_ID}:spokeo:search_broker`,
      runAfter: now.toISOString(),
    });
    expect(duplicate.id).toBe(first.id);
    expect(duplicate.deduplicated).toBe(true);

    // Higher-priority job should be claimed first
    const highPriority = db1.enqueueJob({
      personId: PERSON_ID,
      brokerId: "usphonebook",
      jobType: "web_opt_out",
      priority: 100,
      runAfter: now.toISOString(),
    });

    // Future-scheduled job must NOT be claimed yet
    db1.enqueueJob({
      personId: PERSON_ID,
      brokerId: "radaris",
      jobType: "verify_removal",
      priority: 200,
      runAfter: "2026-12-26T12:00:00.000Z",
    });

    const claimed = db1.claimNextJob(now.toISOString());
    expect(claimed?.id).toBe(highPriority.id);
    expect(claimed?.status).toBe("running");
    expect(claimed?.attempts).toBe(1);

    // Simulate sudden process crash while `highPriority` is still in `running`
    db1.close();

    // Reopen on restart -> recoverOrphanedJobs must put `highPriority` back to `queued`
    const db2 = new EngineDatabase(dbPath, key);
    const recovered = db2.recoverOrphanedJobs("2026-12-19T12:05:00.000Z");
    expect(recovered).toBe(1);

    const stats = db2.getQueueStats("2026-12-19T12:05:00.000Z");
    expect(stats.queued).toBe(3);
    expect(stats.running).toBe(0);
    expect(stats.nextRunAfter).toBe(now.toISOString());

    const reClaimed = db2.claimNextJob("2026-12-19T12:05:00.000Z");
    expect(reClaimed?.id).toBe(highPriority.id);
    expect(reClaimed?.attempts).toBe(2);

    db2.close();
  });

  it("AC-4: DurableJobRunner retries retryable errors with exponential backoff up to maxAttempts", async () => {
    const dbPath = createTempDbPath();
    const key = randomBytes(32);
    const db = new EngineDatabase(dbPath, key);

    let clockMs = Date.parse("2026-12-19T12:00:00.000Z");
    let attemptsSeen = 0;

    const job = db.enqueueJob({
      personId: PERSON_ID,
      brokerId: "thatsthem",
      jobType: "search_broker",
      maxAttempts: 3,
      runAfter: new Date(clockMs).toISOString(),
    });

    const runner = new DurableJobRunner(
      db,
      {
        search_broker: async () => {
          attemptsSeen += 1;
          if (attemptsSeen < 3) {
            const err = new Error("upstream 503 transient");
            (err as Error & { retryable?: boolean; errorCode?: string }).retryable = true;
            (err as Error & { errorCode?: string }).errorCode = "UPSTREAM_503";
            throw err;
          }
          return { summaryCode: "SEARCH_OK" };
        },
      },
      {
        now: () => new Date(clockMs),
        backoffScheduleMs: [60_000, 300_000, 900_000],
      },
    );

    // Attempt 1 fails -> queued with +60s backoff
    expect(await runner.runNext()).toBe(true);
    expect(attemptsSeen).toBe(1);
    const after1 = db.getJob(job.id);
    expect(after1?.status).toBe("queued");
    expect(after1?.lastErrorCode).toBe("UPSTREAM_503");
    expect(Date.parse(after1!.runAfter)).toBe(clockMs + 60_000);

    // Too early -> runNext returns false
    clockMs += 30_000;
    expect(await runner.runNext()).toBe(false);

    // Advance past backoff -> attempt 2 fails -> +300s backoff
    clockMs += 31_000;
    expect(await runner.runNext()).toBe(true);
    expect(attemptsSeen).toBe(2);
    const after2 = db.getJob(job.id);
    expect(after2?.status).toBe("queued");
    expect(Date.parse(after2!.runAfter)).toBe(clockMs + 300_000);

    // Advance past second backoff -> attempt 3 succeeds -> completed
    clockMs += 301_000;
    expect(await runner.runNext()).toBe(true);
    expect(attemptsSeen).toBe(3);
    const after3 = db.getJob(job.id);
    expect(after3?.status).toBe("completed");

    const stats = db.getQueueStats(new Date(clockMs).toISOString());
    expect(stats.completed24h).toBe(1);
    expect(stats.queued).toBe(0);
    expect(stats.failed).toBe(0);

    db.close();
  });
});
