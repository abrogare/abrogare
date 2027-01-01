import type { Page } from "playwright";
import type { PeopleStore } from "../people/store.js";
import { isBrokerExcluded } from "../people/catalog-commands.js";
import { personToPiiProfile } from "../people/person-commands.js";
import { resolveEffectiveSettings } from "../people/settings.js";
import type { BrokerAdapter } from "../brokers/types.js";
import { runRemoval } from "../brokers/engine.js";
import { BrokerThrottler, orderAdaptersForSpacing } from "../brokers/throttler.js";
import { resolveNextPendingMatches } from "../brokers/pending-matches.js";
import { resolveNextRunStatus } from "../brokers/search-outcome.js";
import type { BrokerRunResult } from "../brokers/run-for-person.js";
import { isDue } from "./scheduler.js";
import { JsonlRunLogger } from "../logging/run-logger.js";
import type { BrokerVerificationRecord } from "../people/types.js";
import { evaluateRemovalVerification } from "../verification/removal-verifier.js";
import { MAX_PROOF_ARTIFACT_BYTES, type ProofArtifactKind } from "../verification/evidence-proof.js";
import { ensureHouseholdProofKey, type EncryptedProofStore } from "../verification/proof-store.js";

export interface RunScheduledChecksOptions {
  store: PeopleStore;
  adapters: BrokerAdapter[];
  page: Page;
  /** Same meaning as RunRemovalOptions.dryRun — passed straight through. */
  dryRun: boolean;
  /**
   * Same meaning as RunRemovalOptions.allowPaywallBypass — passed straight
   * through. Defaults to false (undefined is treated the same as false).
   * Callers (e.g. the CLI) should source this from
   * readAllowPaywallBypassFromEnv() so the setting stays a single global
   * toggle rather than something set differently per scheduled run.
   */
  allowPaywallBypass?: boolean;
  /** Same meaning as RunRemovalOptions.strictNameOnlySearch — passed straight through. */
  strictNameOnlySearch?: boolean;
  /** Optional household override for broker re-check cadence in days. */
  recheckIntervalDays?: number;
  /** Optional AbortSignal to stop scheduled checks cleanly (e.g. on vault lock). */
  signal?: AbortSignal;
  /** Optional async lock wrapper serializing vault reload+save writes. */
  serializeSave?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Injectable clock for deterministic tests; defaults to the real time. */
  now?: Date;
  /**
   * Optional run-log sink. When omitted, results are still applied to
   * PersonRecord.brokerRunHistory and persisted via store.update(), but no
   * JSONL audit entry is written — callers that want the debug/audit trail
   * (see logging/run-logger.ts) should pass one pointed at a per-household
   * log file.
   */
  logger?: JsonlRunLogger;
  /** Optional shared broker throttler / rate-limit cooldown circuit breaker. */
  throttler?: BrokerThrottler;
  /** Optional encrypted proof store for capturing before/after/reappearance PNG screenshots. */
  proofStore?: EncryptedProofStore;
  /** When true (and proofStore + page are provided), capture encrypted PNG screenshots on match/verified_gone/reappeared. */
  captureProofScreenshots?: boolean;
}

export interface RunScheduledChecksSummary {
  ranCount: number;
  skippedCount: number;
  excludedCount: number;
  errorCount: number;
  aborted: boolean;
}

/**
 * Iterate every (person, adapter) pair in the household, run runRemoval()
 * for every pair that isDue() says is due, update each person's
 * brokerRunHistory rollup, persist the household once at the end, and
 * (if a logger is provided) append a non-PII audit entry per run.
 *
 * This is the function a scheduled job (cron/Task Scheduler invoking the
 * CLI, or a future daemon) calls on a recurring cadence — see
 * docs/SCHEDULING.md for the recommended cadence and setup. It deliberately
 * does NOT decide the cadence itself beyond consulting isDue() — the
 * caller's job scheduler decides how OFTEN this function is invoked (e.g.
 * daily), and isDue() decides which pairs actually need work on a given
 * invocation, so running this daily is safe and just becomes a no-op for
 * everything not yet due.
 *
 * A failure in one (person, broker) pair (network error, adapter throwing,
 * etc.) does not stop the rest — see the "continues running remaining
 * pairs even when one adapter throws" test. Each pair's own error, if any,
 * is captured in that pair's logged/rolled-up outcome, not swallowed
 * silently and not allowed to abort the whole run.
 */
const ALLOWED_SCHEDULED_EVIDENCE_KEYS = new Set([
  "candidateCount",
  "bestMatchScore",
  "matchCount",
  "httpStatus",
  "dryRun",
  "scheduled",
  "aborted",
  "throttled",
  "solver",
  "via",
  "blockedKind",
  "statusCode",
]);

function pickSafeScheduledEvidence(
  evidence: Record<string, string | number | boolean> | undefined,
): Record<string, string | number | boolean> {
  const safe: Record<string, string | number | boolean> = { scheduled: true };
  if (!evidence) return safe;
  for (const [key, value] of Object.entries(evidence)) {
    if (ALLOWED_SCHEDULED_EVIDENCE_KEYS.has(key)) {
      safe[key] = value;
    }
  }
  return safe;
}

/**
 * Races an async broker operation against an AbortSignal so locking the vault
 * stops waiting immediately even if a third-party adapter ignores abort signals.
 */
async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    throw new Error("Scheduled run aborted.");
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Scheduled run aborted."));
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

export async function runScheduledChecks(
  options: RunScheduledChecksOptions,
): Promise<RunScheduledChecksSummary> {
  const {
    store,
    adapters,
    page,
    dryRun,
    allowPaywallBypass,
    strictNameOnlySearch,
    recheckIntervalDays,
    signal,
    serializeSave,
    logger,
  } = options;
  const now = options.now ?? new Date();

  if (signal?.aborted) {
    return { ranCount: 0, skippedCount: 0, excludedCount: 0, errorCount: 0, aborted: true };
  }

  const initialHousehold = await store.load();
  if (signal?.aborted) {
    return { ranCount: 0, skippedCount: 0, excludedCount: 0, errorCount: 0, aborted: true };
  }

  const orderedAdapters = orderAdaptersForSpacing(adapters);
  const throttler =
    options.throttler ??
    new BrokerThrottler(resolveEffectiveSettings(initialHousehold.settings).brokerThrottle);
  const personIds = initialHousehold.people.map((p) => p.id);

  let ranCount = 0;
  let skippedCount = 0;
  let excludedCount = 0;
  let errorCount = 0;
  let aborted = false;

  const persistSingleHistory = async (
    personId: string,
    brokerId: string,
    lastRunAt: string,
    lastStatus:
      | "submitted"
      | "confirmed"
      | "already_absent"
      | "no_match_found"
      | "dry_run_match_found"
      | "requires_manual_verification"
      | "requires_extra_data_approval"
      | "failed",
    verification?: BrokerVerificationRecord,
    proofKey?: string,
    fullResult?: BrokerRunResult,
  ) => {
    if (signal?.aborted) return;
    const write = async () => {
      if (signal?.aborted) return;
      await store.update((fresh) => {
        if (signal?.aborted) return undefined;
        if (!fresh.proofKey && proofKey) {
          fresh.proofKey = proofKey;
        }
        const freshPerson = fresh.people.find((p) => p.id === personId);
        if (!freshPerson) return undefined;
        const prevEntry = freshPerson.brokerRunHistory[brokerId];
        const nextEntry = {
          ...prevEntry,
          lastRunAt,
          lastStatus: fullResult ? resolveNextRunStatus(prevEntry?.lastStatus, fullResult) : lastStatus,
          ...(verification ? { verification } : {}),
        };
        if (fullResult) {
          const nextPendingMatches = resolveNextPendingMatches(prevEntry?.pendingMatches, fullResult);
          if (nextPendingMatches) {
            nextEntry.pendingMatches = nextPendingMatches;
          } else {
            delete nextEntry.pendingMatches;
          }
        }
        freshPerson.brokerRunHistory[brokerId] = nextEntry;
        return fresh;
      });
    };
    if (serializeSave) {
      await serializeSave(write);
    } else {
      await write();
    }
  };

  outer: for (const personId of personIds) {
    for (const adapter of orderedAdapters) {
      if (signal?.aborted) {
        aborted = true;
        break outer;
      }

      // Reload fresh household before each pair so mid-tick exclusions and edits apply immediately.
      const currentHousehold = await store.load();
      if (signal?.aborted) {
        aborted = true;
        break outer;
      }
      const person = currentHousehold.people.find((p) => p.id === personId);
      if (!person) continue;

      if (isBrokerExcluded(currentHousehold, adapter.brokerId)) {
        excludedCount++;
        continue;
      }

      if (!isDue(person, adapter.brokerId, now, recheckIntervalDays)) {
        skippedCount++;
        continue;
      }

      const profile = personToPiiProfile(person, currentHousehold);

      try {
        const result = await raceWithAbort(
          runRemoval(adapter, page, profile, {
            dryRun,
            allowPaywallBypass,
            strictNameOnlySearch,
            dismissedCandidates: person.dismissedCandidates,
            throttler,
          }),
          signal,
        );

        if (signal?.aborted) {
          aborted = true;
          break outer;
        }

        ranCount++;
        if (result.status === "failed") {
          errorCount++;
        }

        const verificationEval = evaluateRemovalVerification({
          previous: person.brokerRunHistory[adapter.brokerId],
          result,
        });

        let proofSha256: string | undefined;
        let generatedProofKey: string | undefined;
        if (
          options.proofStore &&
          options.captureProofScreenshots &&
          typeof page?.screenshot === "function"
        ) {
          let proofKind: ProofArtifactKind | undefined;
          if (verificationEval.verification?.state === "verified_gone") {
            proofKind = "after_verified_gone";
          } else if (verificationEval.verification?.state === "reappeared") {
            proofKind = "reappearance_proof";
          } else if (
            result.status === "dry_run_match_found" ||
            result.status === "submitted" ||
            result.status === "requires_manual_verification"
          ) {
            proofKind = "before_removal";
          }
          if (proofKind) {
            try {
              const rawShot = await page.screenshot({ type: "png" });
              const pngBuffer = Buffer.isBuffer(rawShot) ? rawShot : Buffer.from(rawShot);
              if (pngBuffer.length > 0 && pngBuffer.length <= MAX_PROOF_ARTIFACT_BYTES) {
                const keyBuf = ensureHouseholdProofKey(currentHousehold);
                generatedProofKey = currentHousehold.proofKey;
                const savedMeta = await options.proofStore.saveProof({
                  personId: person.id,
                  brokerId: adapter.brokerId,
                  kind: proofKind,
                  mimeType: "image/png",
                  payload: pngBuffer,
                  key: keyBuf,
                  capturedAt: result.timestamp,
                });
                proofSha256 = savedMeta.sha256;
              }
            } catch {
              // Best-effort proof screenshot capture never aborts a scheduled check.
            }
          }
        }

        const finalVerification = verificationEval.verification
          ? {
              ...verificationEval.verification,
              ...(proofSha256 ? { proofSha256 } : {}),
            }
          : undefined;

        await persistSingleHistory(
          person.id,
          adapter.brokerId,
          result.timestamp,
          result.status,
          finalVerification,
          generatedProofKey,
          result,
        );

        if (logger && !signal?.aborted) {
          try {
            await logger.record({
              personId: person.id,
              result: {
                broker: result.broker,
                status: result.status,
                timestamp: result.timestamp,
                evidence: pickSafeScheduledEvidence(result.evidence),
                ...(result.status === "failed" ? { error: "scheduled_broker_check_failed" } : {}),
              },
            });
          } catch {
            // Audit log failure must not misclassify a completed broker action or abort remaining pairs.
          }
        }
      } catch {
        if (signal?.aborted) {
          aborted = true;
          break outer;
        }
        ranCount++;
        errorCount++;
        const timestamp = new Date().toISOString();
        await persistSingleHistory(person.id, adapter.brokerId, timestamp, "failed");

        if (logger && !signal?.aborted) {
          try {
            await logger.record({
              personId: person.id,
              result: {
                broker: adapter.brokerId,
                status: "failed",
                timestamp,
                evidence: { scheduled: true },
                error: "scheduled_broker_check_failed",
              },
            });
          } catch {
            // Ignore secondary audit-log failure so remaining scheduled pairs still run.
          }
        }
      }
    }
  }

  return { ranCount, skippedCount, excludedCount, errorCount, aborted };
}
