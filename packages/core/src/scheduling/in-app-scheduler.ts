import type { Page } from "playwright";
import { resolveBrokerTarget } from "../brokers/catalog.js";
import type { BrokerThrottler } from "../brokers/throttler.js";
import type { BrokerAdapter } from "../brokers/types.js";
import { syncBrokerRepliesViaImap } from "../email/email-service.js";
import { buildReplyAttributionContext } from "../email/reply-attribution.js";
import type { FetchedImapReply, ImapReplyQuery, ImapTransportConfig } from "../email/imap-transport.js";
import { JsonlRunLogger } from "../logging/run-logger.js";
import { clickVerifiedConfirmationLink, type ConfirmationLinkTrustPolicy, type ConfirmLinkClickResult } from "../verification/confirmation-link.js";
import type { EncryptedProofStore } from "../verification/proof-store.js";
import { isBrokerExcluded } from "../people/catalog-commands.js";
import {
  DEFAULT_SCHEDULER_TICK_INTERVAL_MINUTES,
  resolveEffectiveSettings,
  resolveEmailTransportRuntimeConfig,
  type EffectiveSchedulerSettings,
} from "../people/settings.js";
import { recordPendingReplyReviews } from "../people/reply-review-commands.js";
import type { PeopleStore } from "../people/store.js";
import { runScheduledChecks } from "./run-scheduled.js";
import { DEFAULT_RECHECK_INTERVAL_DAYS } from "./scheduler.js";

export type SchedulerTickReason = "timer" | "manual";

export type SchedulerTickOutcome =
  | "completed"
  | "skipped_locked"
  | "skipped_busy"
  | "aborted"
  | "error";

export type SchedulerErrorCode = "scheduler_tick_failed";

/**
 * Strictly non-PII telemetry record for a single scheduler cycle.
 * Never includes names, emails, addresses, profile URLs, custom broker names,
 * or raw exception/CLI error strings.
 */
export interface SchedulerTickSummary {
  reason: SchedulerTickReason;
  startedAt: string;
  completedAt: string;
  outcome: SchedulerTickOutcome;
  ranCount: number;
  skippedCount: number;
  excludedCount: number;
  errorCount: number;
  imapCheckedRequests: number;
  imapUpdatedCount: number;
  error: SchedulerErrorCode | null;
}

export interface InAppSchedulerConfig {
  enabled: boolean;
  tickIntervalMinutes: number;
  recheckIntervalDays: number;
  syncImapReplies: boolean;
  includeBrokerIds: string[];
}

export interface InAppSchedulerState {
  enabled: boolean;
  running: boolean;
  tickIntervalMinutes: number;
  recheckIntervalDays: number;
  syncImapReplies: boolean;
  includeBrokerIds: string[];
  nextTickAt: string | null;
  lastTick: SchedulerTickSummary | null;
  recentTicks: SchedulerTickSummary[];
}

export interface InAppSchedulerContext {
  store: PeopleStore;
  logPath: string;
  proofStore?: EncryptedProofStore;
}

export type SchedulerTimerHandle = ReturnType<typeof globalThis.setTimeout> | number;

export type StartManualRunResult =
  | { started: true; promise: Promise<SchedulerTickSummary> }
  | { started: false; reason: "locked" | "busy" };

export interface InAppSchedulerOptions {
  /** Returns unlocked vault context, or null whenever the vault is locked/expired. */
  getContext: () => InAppSchedulerContext | null;
  /** Returns true when a manual or other run already holds the single-flight browser slot. */
  isRunBusy: () => boolean;
  /** Optional hooks to acquire/release the shared server-level run lock. */
  onRunStart?: () => void;
  onRunEnd?: () => void;
  /** Returns live Tier A adapters (filtered by includeBrokerIds if non-empty). */
  resolveAdapters: (includeBrokerIds: string[]) => BrokerAdapter[];
  /** Launches a Playwright browser page for the duration of a scheduled search pass; closes on abort. */
  withBrowserPage: <T>(fn: (page: Page) => Promise<T>, signal?: AbortSignal) => Promise<T>;
  /** Serializes vault reload+save writes with concurrent Web UI requests. */
  serializeSave?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Shared broker throttler honoring per-family delays and 429 cooldowns. */
  throttler?: BrokerThrottler;
  /** Optional env source for resolving runtime settings (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Optional default idle timeout passed to resolveEffectiveSettings. */
  defaultIdleMinutes?: number;
  /** Injectable IMAPS fetch function for deterministic tests. */
  fetchImapRepliesFn?: (
    config: ImapTransportConfig,
    query: ImapReplyQuery,
  ) => Promise<FetchedImapReply[]>;
  /** Injectable confirmation-link click verifier for deterministic tests. */
  confirmLinkClickFn?: (
    url: string,
    policy: ConfirmationLinkTrustPolicy,
  ) => Promise<ConfirmLinkClickResult>;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  /** Injectable timer functions for deterministic tests. */
  setTimer?: (fn: () => void, ms: number) => SchedulerTimerHandle;
  clearTimer?: (handle: SchedulerTimerHandle) => void;
}

const MAX_RECENT_TICKS = 10;
const TERMINAL_EMAIL_STATES = new Set(["done_claimed", "no_record"]);

function configsEqual(a: InAppSchedulerConfig, b: InAppSchedulerConfig): boolean {
  if (
    a.enabled !== b.enabled ||
    a.tickIntervalMinutes !== b.tickIntervalMinutes ||
    a.recheckIntervalDays !== b.recheckIntervalDays ||
    a.syncImapReplies !== b.syncImapReplies ||
    a.includeBrokerIds.length !== b.includeBrokerIds.length
  ) {
    return false;
  }
  for (let i = 0; i < a.includeBrokerIds.length; i++) {
    if (a.includeBrokerIds[i] !== b.includeBrokerIds[i]) return false;
  }
  return true;
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw new Error("Scheduler tick aborted.");
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Scheduler tick aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * In-process recurring scheduler for Abrogare (Spec 006).
 *
 * Security & privacy invariants:
 *   1. HARDCODED `dryRun: true` — scheduled ticks NEVER submit web-form opt-outs
 *      or send SMTP deletion emails automatically.
 *   2. Vault-lock boundary — if `getContext()` returns null, ticks exit
 *      immediately with `skipped_locked` and perform zero disk/network I/O.
 *   3. `stop()` aborts any in-flight browser/IMAP work immediately, clears the
 *      timer, and wipes in-memory tick history. Aborted ticks NEVER write to
 *      the vault or repopulate tick history.
 *   4. Single-flight concurrency — refuses overlapping ticks (`skipped_busy`)
 *      while re-arming automatic recurrence so background timers never die.
 *   5. Fixed non-PII error codes — never stores raw exception/CLI text.
 */
export class InAppScheduler {
  private readonly options: InAppSchedulerOptions;
  private config: InAppSchedulerConfig = {
    enabled: false,
    tickIntervalMinutes: DEFAULT_SCHEDULER_TICK_INTERVAL_MINUTES,
    recheckIntervalDays: DEFAULT_RECHECK_INTERVAL_DAYS,
    syncImapReplies: true,
    includeBrokerIds: [],
  };
  private timer: SchedulerTimerHandle | null = null;
  private nextTickAt: string | null = null;
  private running = false;
  private activeAbortController: AbortController | null = null;
  private activePromise: Promise<SchedulerTickSummary> | null = null;
  private recentTicks: SchedulerTickSummary[] = [];

  constructor(options: InAppSchedulerOptions) {
    this.options = options;
  }

  configure(next: InAppSchedulerConfig | EffectiveSchedulerSettings): void {
    const normalized: InAppSchedulerConfig = {
      enabled: next.enabled,
      tickIntervalMinutes: Math.max(15, Math.min(10_080, Math.trunc(next.tickIntervalMinutes))),
      recheckIntervalDays: Math.max(7, Math.min(365, Math.trunc(next.recheckIntervalDays))),
      syncImapReplies: next.syncImapReplies,
      includeBrokerIds: Array.from(
        new Set(next.includeBrokerIds.map((id) => id.trim()).filter(Boolean)),
      ),
    };

    const unchanged = configsEqual(this.config, normalized);
    this.config = normalized;

    const unlocked = this.options.getContext() !== null;
    if (!this.config.enabled || !unlocked) {
      this.clearScheduledTimer();
      return;
    }

    // Preserve the existing countdown timer when config did not change,
    // or wait for an active tick's `finally` block to arm the next deadline.
    if (this.running) {
      this.clearScheduledTimer();
      return;
    }
    if (unchanged && this.timer !== null) {
      return;
    }
    this.armNextTimer();
  }

  start(): void {
    if (!this.config.enabled || this.options.getContext() === null) {
      this.clearScheduledTimer();
      return;
    }
    if (!this.running && this.timer === null) {
      this.armNextTimer();
    }
  }

  /**
   * Stops timers, aborts any in-flight scheduled tick immediately, and clears
   * in-memory tick history (called on vault lock and server shutdown).
   */
  stop(): void {
    this.clearScheduledTimer();
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
    this.recentTicks = [];
  }

  isRunning(): boolean {
    return this.running;
  }

  getState(): InAppSchedulerState {
    return {
      enabled: this.config.enabled,
      running: this.running,
      tickIntervalMinutes: this.config.tickIntervalMinutes,
      recheckIntervalDays: this.config.recheckIntervalDays,
      syncImapReplies: this.config.syncImapReplies,
      includeBrokerIds: [...this.config.includeBrokerIds],
      nextTickAt: this.nextTickAt,
      lastTick: this.recentTicks[0] ?? null,
      recentTicks: [...this.recentTicks],
    };
  }

  /**
   * Synchronously admits or rejects a manual scheduled run before any `await`,
   * eliminating TOCTOU double-start races on HTTP endpoints.
   */
  startManualRun(): StartManualRunResult {
    const ctx = this.options.getContext();
    if (!ctx) {
      return { started: false, reason: "locked" };
    }
    if (this.running || this.options.isRunBusy()) {
      return { started: false, reason: "busy" };
    }
    const promise = this.beginTick(ctx, "manual");
    return { started: true, promise };
  }

  async triggerNow(reason: SchedulerTickReason = "manual"): Promise<SchedulerTickSummary> {
    const nowFn = this.options.now ?? (() => new Date());
    const startedAt = nowFn().toISOString();

    const ctx = this.options.getContext();
    if (!ctx) {
      return this.makeSummary(reason, startedAt, nowFn().toISOString(), "skipped_locked");
    }

    if (this.running || this.options.isRunBusy()) {
      const summary = this.makeSummary(reason, startedAt, nowFn().toISOString(), "skipped_busy");
      this.pushTick(summary);
      // Never let a busy interactive run permanently kill recurring background timers.
      if (reason === "timer" && this.config.enabled && this.options.getContext() !== null) {
        this.armNextTimer();
      }
      return summary;
    }

    return this.beginTick(ctx, reason, startedAt);
  }

  private beginTick(
    ctx: InAppSchedulerContext,
    reason: SchedulerTickReason,
    startedAtOverride?: string,
  ): Promise<SchedulerTickSummary> {
    const nowFn = this.options.now ?? (() => new Date());
    const startedAt = startedAtOverride ?? nowFn().toISOString();
    const controller = new AbortController();
    this.activeAbortController = controller;
    this.running = true;
    this.clearScheduledTimer();
    this.options.onRunStart?.();

    let exec: Promise<SchedulerTickSummary> | null = null;
    exec = (async () => {
      try {
        return await this.executeTick(ctx, reason, startedAt, controller);
      } finally {
        this.running = false;
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
        }
        if (this.activePromise === exec) {
          this.activePromise = null;
        }
        this.options.onRunEnd?.();
        // Re-arm periodic timer only if not aborted, still enabled, and vault still unlocked.
        if (
          !controller.signal.aborted &&
          this.config.enabled &&
          this.options.getContext() !== null
        ) {
          this.armNextTimer();
        }
      }
    })();

    this.activePromise = exec;
    return exec;
  }

  private async executeTick(
    ctx: InAppSchedulerContext,
    reason: SchedulerTickReason,
    startedAt: string,
    controller: AbortController,
  ): Promise<SchedulerTickSummary> {
    const nowFn = this.options.now ?? (() => new Date());
    const tickNow = nowFn();
    const isCancelled = () => controller.signal.aborted || this.options.getContext() === null;

    let ranCount = 0;
    let skippedCount = 0;
    let excludedCount = 0;
    let errorCount = 0;
    let imapCheckedRequests = 0;
    let imapUpdatedCount = 0;

    try {
      const household = await ctx.store.load();
      if (isCancelled()) {
        return this.makeSummary(reason, startedAt, nowFn().toISOString(), "aborted");
      }

      const effective = resolveEffectiveSettings(
        household.settings,
        this.options.env ?? process.env,
        this.options.defaultIdleMinutes ?? 15,
      );

      const adapters = this.options.resolveAdapters(this.config.includeBrokerIds);
      const logger = new JsonlRunLogger(ctx.logPath);

      // Step 1: Due broker re-checks (HARDCODED dryRun: true — NEVER auto-submits!)
      if (adapters.length > 0 && household.people.length > 0) {
        const scheduledSummary = await raceWithAbort(
          this.options.withBrowserPage(
            (page) =>
              runScheduledChecks({
                store: ctx.store,
                adapters,
                page,
                dryRun: true, // HARDCODED: In-app scheduler NEVER submits opt-outs automatically.
                allowPaywallBypass: effective.allowPaywallBypass,
                strictNameOnlySearch: effective.strictNameOnlySearch,
                recheckIntervalDays: this.config.recheckIntervalDays,
                signal: controller.signal,
                serializeSave: this.options.serializeSave,
                now: tickNow,
                logger,
                throttler: this.options.throttler,
                ...(ctx.proofStore
                  ? { proofStore: ctx.proofStore, captureProofScreenshots: true }
                  : {}),
              }),
            controller.signal,
          ),
          controller.signal,
        );

        ranCount = scheduledSummary.ranCount;
        skippedCount = scheduledSummary.skippedCount;
        excludedCount = scheduledSummary.excludedCount;
        errorCount = scheduledSummary.errorCount;

        if (scheduledSummary.aborted || isCancelled()) {
          return this.makeSummary(reason, startedAt, nowFn().toISOString(), "aborted", {
            ranCount,
            skippedCount,
            excludedCount,
            errorCount,
          });
        }
      }

      // Step 2: Optional read-only IMAPS reply sync across active email requests.
      if (this.config.syncImapReplies && !isCancelled()) {
        const latestHousehold = await ctx.store.load();
        if (isCancelled()) {
          return this.makeSummary(reason, startedAt, nowFn().toISOString(), "aborted", {
            ranCount,
            skippedCount,
            excludedCount,
            errorCount,
          });
        }

        const runtimeTransport = resolveEmailTransportRuntimeConfig(
          latestHousehold.settings,
          this.options.env ?? process.env,
        );

        if (runtimeTransport.imapConfigured) {
          const allAdapters = this.options.resolveAdapters([]);
          const resolveAdapterById = (id: string) =>
            allAdapters.find((a) => a.brokerId === id);
          const attribution = buildReplyAttributionContext(
            latestHousehold,
            (id) => resolveBrokerTarget(id, latestHousehold, resolveAdapterById)?.complianceEmail,
          );

          for (const person of latestHousehold.people) {
            if (isCancelled() || !this.config.syncImapReplies) {
              if (isCancelled()) {
                return this.makeSummary(reason, startedAt, nowFn().toISOString(), "aborted", {
                  ranCount,
                  skippedCount,
                  excludedCount,
                  errorCount,
                  imapCheckedRequests,
                  imapUpdatedCount,
                });
              }
              break;
            }

            const history = person.brokerRunHistory ?? {};
            for (const [brokerId, entry] of Object.entries(history)) {
              if (isCancelled()) {
                return this.makeSummary(reason, startedAt, nowFn().toISOString(), "aborted", {
                  ranCount,
                  skippedCount,
                  excludedCount,
                  errorCount,
                  imapCheckedRequests,
                  imapUpdatedCount,
                });
              }
              if (!this.config.syncImapReplies) {
                break;
              }

              const existingRequest = entry?.emailRequest;
              if (!existingRequest || TERMINAL_EMAIL_STATES.has(existingRequest.state)) {
                continue;
              }
              if (isBrokerExcluded(latestHousehold, brokerId)) {
                continue;
              }

              const target = resolveBrokerTarget(brokerId, latestHousehold, resolveAdapterById);
              if (!target?.complianceEmail) {
                continue;
              }

              imapCheckedRequests++;
              try {
                const adapterForBroker = resolveAdapterById(brokerId);
                const allowedUrls: string[] = [];
                if (adapterForBroker?.searchUrl) allowedUrls.push(adapterForBroker.searchUrl);
                if (adapterForBroker?.optOutUrl) allowedUrls.push(adapterForBroker.optOutUrl);
                if (adapterForBroker?.sharedPortalFamily?.portalUrl) {
                  allowedUrls.push(adapterForBroker.sharedPortalFamily.portalUrl);
                }
                if (target.privacyUrl) allowedUrls.push(target.privacyUrl);
                for (const site of target.tierBEntry?.websites ?? []) {
                  allowedUrls.push(site);
                }
                if (target.customBroker?.website) allowedUrls.push(target.customBroker.website);
                const confirmationLinkPolicy: ConfirmationLinkTrustPolicy = {
                  allowedUrls,
                  extraAllowedDomains: target.allowedProfileHosts,
                };
                const autoConfirmEnabled = Boolean(
                  latestHousehold.settings?.emailTransport?.confirmLinksAutomatically,
                );

                const synced = await raceWithAbort(
                  syncBrokerRepliesViaImap({
                    transport: runtimeTransport,
                    brokerComplianceEmail: target.complianceEmail,
                    personId: person.id,
                    brokerId,
                    existingRequest,
                    attribution,
                    now: nowFn(),
                    signal: controller.signal,
                    confirmationLinkPolicy,
                    ...(autoConfirmEnabled
                      ? {
                          autoConfirm: {
                            enabled: true,
                            clickFn: async (url) => {
                              if (this.options.confirmLinkClickFn) {
                                return this.options.confirmLinkClickFn(url, confirmationLinkPolicy);
                              }
                              return this.options.withBrowserPage(
                                (page) =>
                                  clickVerifiedConfirmationLink(page, url, confirmationLinkPolicy, {
                                    allowAutoConfirm: true,
                                  }),
                                controller.signal,
                              );
                            },
                          },
                        }
                      : {}),
                    fetchFn: this.options.fetchImapRepliesFn,
                  }),
                  controller.signal,
                );

                if (isCancelled()) {
                  return this.makeSummary(reason, startedAt, nowFn().toISOString(), "aborted", {
                    ranCount,
                    skippedCount,
                    excludedCount,
                    errorCount,
                    imapCheckedRequests,
                    imapUpdatedCount,
                  });
                }

                if (synced.unclearReplies.length > 0) {
                  const persistQuestions = async () => {
                    if (isCancelled()) return;
                    await recordPendingReplyReviews(ctx.store, synced.unclearReplies);
                  };
                  await (this.options.serializeSave
                    ? this.options.serializeSave(persistQuestions)
                    : persistQuestions());
                }

                if (synced.newRepliesCount > 0) {
                  let persisted = false;
                  const persistReply = async () => {
                    if (isCancelled()) return;
                    const fresh = await ctx.store.load();
                    if (isCancelled()) return;
                    if (isBrokerExcluded(fresh, brokerId)) return;
                    const freshPerson = fresh.people.find((p) => p.id === person.id);
                    if (!freshPerson) return;
                    const freshEntry = freshPerson.brokerRunHistory?.[brokerId];
                    const freshReq = freshEntry?.emailRequest;
                    // Guard against stale overwrites: only persist if the request ref & timestamp still match.
                    if (
                      !freshReq ||
                      freshReq.ref !== existingRequest.ref ||
                      freshReq.lastUpdatedAt !== existingRequest.lastUpdatedAt
                    ) {
                      return;
                    }
                    freshPerson.brokerRunHistory = {
                      ...freshPerson.brokerRunHistory,
                      [brokerId]: {
                        ...freshEntry,
                        lastRunAt: freshEntry?.lastRunAt ?? synced.updatedRequest.lastUpdatedAt,
                        lastStatus: freshEntry?.lastStatus ?? "no_match_found",
                        emailRequest: synced.updatedRequest,
                      },
                    };
                    await ctx.store.save(fresh);
                    persisted = true;
                  };

                  if (this.options.serializeSave) {
                    await this.options.serializeSave(persistReply);
                  } else {
                    await persistReply();
                  }
                  if (persisted) {
                    imapUpdatedCount++;
                  }
                }
              } catch {
                if (isCancelled()) {
                  return this.makeSummary(reason, startedAt, nowFn().toISOString(), "aborted", {
                    ranCount,
                    skippedCount,
                    excludedCount,
                    errorCount,
                    imapCheckedRequests,
                    imapUpdatedCount,
                  });
                }
                errorCount++;
              }
            }
          }
        }
      }

      if (isCancelled()) {
        return this.makeSummary(reason, startedAt, nowFn().toISOString(), "aborted", {
          ranCount,
          skippedCount,
          excludedCount,
          errorCount,
          imapCheckedRequests,
          imapUpdatedCount,
        });
      }

      const summary = this.makeSummary(reason, startedAt, nowFn().toISOString(), "completed", {
        ranCount,
        skippedCount,
        excludedCount,
        errorCount,
        imapCheckedRequests,
        imapUpdatedCount,
      });
      this.pushTick(summary);
      return summary;
    } catch {
      if (isCancelled()) {
        return this.makeSummary(reason, startedAt, nowFn().toISOString(), "aborted", {
          ranCount,
          skippedCount,
          excludedCount,
          errorCount,
          imapCheckedRequests,
          imapUpdatedCount,
        });
      }
      // Fixed non-PII error code only — NEVER forward raw exception or CLI command text.
      const summary = this.makeSummary(reason, startedAt, nowFn().toISOString(), "error", {
        ranCount,
        skippedCount,
        excludedCount,
        errorCount: errorCount + 1,
        imapCheckedRequests,
        imapUpdatedCount,
        error: "scheduler_tick_failed",
      });
      this.pushTick(summary);
      return summary;
    }
  }

  private armNextTimer(): void {
    this.clearScheduledTimer();
    const delayMs = this.config.tickIntervalMinutes * 60_000;
    const nowFn = this.options.now ?? (() => new Date());
    this.nextTickAt = new Date(nowFn().getTime() + delayMs).toISOString();
    const setTimerFn = this.options.setTimer ?? globalThis.setTimeout;
    const handle = setTimerFn(() => {
      this.timer = null;
      this.nextTickAt = null;
      void this.triggerNow("timer");
    }, delayMs);
    if (
      typeof handle === "object" &&
      handle !== null &&
      "unref" in handle &&
      typeof handle.unref === "function"
    ) {
      handle.unref();
    }
    this.timer = handle;
  }

  private clearScheduledTimer(): void {
    if (this.timer !== null) {
      const clearTimerFn =
        this.options.clearTimer ??
        ((h: SchedulerTimerHandle) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>));
      clearTimerFn(this.timer);
      this.timer = null;
    }
    this.nextTickAt = null;
  }

  private pushTick(summary: SchedulerTickSummary): void {
    if (this.options.getContext() === null) return;
    this.recentTicks.unshift(summary);
    if (this.recentTicks.length > MAX_RECENT_TICKS) {
      this.recentTicks.length = MAX_RECENT_TICKS;
    }
  }

  private makeSummary(
    reason: SchedulerTickReason,
    startedAt: string,
    completedAt: string,
    outcome: SchedulerTickOutcome,
    overrides: Partial<SchedulerTickSummary> = {},
  ): SchedulerTickSummary {
    return {
      reason,
      startedAt,
      completedAt,
      outcome,
      ranCount: 0,
      skippedCount: 0,
      excludedCount: 0,
      errorCount: 0,
      imapCheckedRequests: 0,
      imapUpdatedCount: 0,
      error: null,
      ...overrides,
    };
  }
}
