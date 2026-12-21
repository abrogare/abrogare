import type { EngineDatabase } from "./database.js";
import { sanitizeEngineCode } from "./crypto.js";
import type { EngineJobRecord, EngineJobType } from "./types.js";

export interface JobExecutionResult {
  summaryCode?: string;
}

export type EngineJobHandler = (
  job: EngineJobRecord,
  signal: AbortSignal,
) => Promise<JobExecutionResult | void>;

export type EngineJobHandlers = Partial<Record<EngineJobType, EngineJobHandler>>;

export interface DurableJobRunnerOptions {
  pollIntervalMs?: number;
  backoffScheduleMs?: readonly number[];
  now?: () => Date;
  onJobFinished?: (info: {
    jobId: string;
    jobType: EngineJobType;
    status: "completed" | "queued" | "failed";
    errorCode?: string;
  }) => void;
}

interface RetryableError extends Error {
  retryable?: boolean;
  errorCode?: string;
}

/**
 * Single-flight durable background worker consuming EngineDatabase's SQLite
 * `jobs` queue. Recovers orphaned jobs on startup, supports deterministic
 * `runNext()` execution for tests, and stops cleanly on vault lock / shutdown.
 */
export class DurableJobRunner {
  private readonly db: EngineDatabase;
  private readonly handlers: EngineJobHandlers;
  private readonly pollIntervalMs: number;
  private readonly backoffScheduleMs?: readonly number[];
  private readonly now: () => Date;
  private readonly onJobFinished?: DurableJobRunnerOptions["onJobFinished"];

  private timer: ReturnType<typeof setInterval> | null = null;
  private activeAbort: AbortController | null = null;
  private inFlight = false;

  constructor(
    db: EngineDatabase,
    handlers: EngineJobHandlers,
    options: DurableJobRunnerOptions = {},
  ) {
    this.db = db;
    this.handlers = handlers;
    this.pollIntervalMs = Math.max(250, options.pollIntervalMs ?? 5_000);
    this.backoffScheduleMs = options.backoffScheduleMs;
    this.now = options.now ?? (() => new Date());
    this.onJobFinished = options.onJobFinished;
  }

  start(): { recoveredJobs: number } {
    if (!this.db.isOpen()) return { recoveredJobs: 0 };
    const recoveredJobs = this.db.recoverOrphanedJobs(this.now().toISOString());
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.tick();
      }, this.pollIntervalMs);
      if (typeof this.timer === "object" && "unref" in this.timer) {
        this.timer.unref();
      }
    }
    return { recoveredJobs };
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
  }

  private async tick(): Promise<void> {
    if (this.inFlight || !this.db.isOpen()) return;
    await this.runNext();
  }

  /**
   * Claims and executes at most one ready job. Returns `true` if a job was
   * claimed and processed, or `false` if the queue has no ready jobs.
   */
  async runNext(): Promise<boolean> {
    if (this.inFlight || !this.db.isOpen()) return false;
    const nowDate = this.now();
    const job = this.db.claimNextJob(nowDate.toISOString());
    if (!job) return false;

    this.inFlight = true;
    const abort = new AbortController();
    this.activeAbort = abort;

    try {
      const handler = this.handlers[job.jobType];
      if (!handler) {
        const failed = this.db.failJob(job.id, "NO_HANDLER_REGISTERED", {
          retryable: false,
          now: this.now(),
        });
        this.onJobFinished?.({
          jobId: job.id,
          jobType: job.jobType,
          status: failed.status === "queued" ? "queued" : "failed",
          errorCode: "NO_HANDLER_REGISTERED",
        });
        return true;
      }

      const result = await handler(job, abort.signal);
      if (this.db.isOpen()) {
        this.db.completeJob(
          job.id,
          sanitizeEngineCode(result?.summaryCode, "OK"),
          this.now().toISOString(),
        );
      }
      this.onJobFinished?.({
        jobId: job.id,
        jobType: job.jobType,
        status: "completed",
      });
      return true;
    } catch (err) {
      const typed = err as RetryableError;
      const errorCode = sanitizeEngineCode(typed?.errorCode, "JOB_EXECUTION_ERROR");
      const retryable = Boolean(typed?.retryable);
      if (this.db.isOpen()) {
        const failed = this.db.failJob(job.id, errorCode, {
          retryable,
          now: this.now(),
          ...(this.backoffScheduleMs ? { backoffScheduleMs: this.backoffScheduleMs } : {}),
        });
        this.onJobFinished?.({
          jobId: job.id,
          jobType: job.jobType,
          status: failed.status === "queued" ? "queued" : "failed",
          errorCode,
        });
      }
      return true;
    } finally {
      this.inFlight = false;
      this.activeAbort = null;
    }
  }
}
