import type { Page } from "playwright";
import type { PeopleStore } from "../people/store.js";
import { personToPiiProfile } from "../people/person-commands.js";
import type { BrokerAdapter, RemovalResult } from "./types.js";
import type { MatchScoreResult } from "./matching.js";
import { runRemoval } from "./engine.js";
import { orderAdaptersForSpacing, type BrokerThrottler } from "./throttler.js";
import { isDue } from "../scheduling/scheduler.js";
import type { JsonlRunLogger } from "../logging/run-logger.js";
import type { BrokerVerificationRecord, Household } from "../people/types.js";
import { evaluateRemovalVerification } from "../verification/removal-verifier.js";
import { MAX_PROOF_ARTIFACT_BYTES, type ProofArtifactKind } from "../verification/evidence-proof.js";
import { ensureHouseholdProofKey, type EncryptedProofStore } from "../verification/proof-store.js";
import { resolveNextPendingMatches } from "./pending-matches.js";
import { resolveNextRunStatus } from "./search-outcome.js";

export type BrokerRunResult = RemovalResult & { matchDetails?: MatchScoreResult };

export interface BrokerRunProgressEvent {
  brokerId: string;
  brokerName: string;
  index: number;
  total: number;
  phase: "starting" | "completed" | "skipped";
  result?: BrokerRunResult;
}

export interface RunBrokersForPersonOptions {
  store: PeopleStore;
  /** What the caller just read from `store`. Without it, the run reads the store itself. */
  household?: Household;
  personId: string;
  adapters: BrokerAdapter[];
  page: Page;
  /**
   * Defaults to true (search-only / dry-run). Callers must pass dryRun:false
   * explicitly to allow optOut() submission after a confirmed local match.
   */
  dryRun?: boolean;
  /** When true, skips brokers whose recheck interval has not yet elapsed. */
  dueOnly?: boolean;
  /** Passed straight through to runRemoval(); defaults to false. */
  allowPaywallBypass?: boolean;
  /** Passed straight through to runRemoval(); when true, omits city/state on primary searches. */
  strictNameOnlySearch?: boolean;
  /** Explicit per-request approval for web forms demanding unobserved fields; defaults to false. */
  allowExtraFields?: boolean;
  /** Optional explicit user-approved candidateId to target when dryRun:false. */
  candidateId?: string;
  /** Injectable clock for deterministic tests; defaults to now. */
  now?: Date;
  /** Optional non-PII JSONL audit log sink. */
  logger?: JsonlRunLogger;
  /** Optional progress hook for UI/CLI streaming feedback. */
  onProgress?: (event: BrokerRunProgressEvent) => void;
  /** Optional AbortSignal to stop between brokers and skip persisting after lock/cancel. */
  signal?: AbortSignal;
  /** Optional serializer (e.g. per-server write mutex) around the final reload-merge-save step. */
  serializeSave?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Optional shared broker throttler / rate-limit cooldown circuit breaker. */
  throttler?: BrokerThrottler;
  /** Optional encrypted proof store for capturing before/after/reappearance PNG screenshots. */
  proofStore?: EncryptedProofStore;
  /** When true (and proofStore + page are provided), capture encrypted PNG screenshots on match, verified_gone, or reappearance. */
  captureProofScreenshots?: boolean;
}

export interface RunBrokersForPersonSummary {
  personId: string;
  dryRun: boolean;
  results: BrokerRunResult[];
  skippedBrokers: string[];
  ranCount: number;
  skippedCount: number;
  errorCount: number;
}

/**
 * Runs one or more broker adapters for a single household member through the
 * mandatory runRemoval() privacy-minimization gate, updates that person's
 * brokerRunHistory rollup in the encrypted store, and optionally appends to
 * the non-PII JSONL run logger.
 *
 * Shared engine helper used by apps/web (issue #15 run control) and any
 * future surface — keeps all run orchestration inside packages/core.
 */
export async function runBrokersForPerson(
  options: RunBrokersForPersonOptions,
): Promise<RunBrokersForPersonSummary> {
  const {
    store,
    personId,
    adapters,
    page,
    dryRun = true,
    dueOnly = false,
    allowPaywallBypass = false,
    strictNameOnlySearch = false,
    allowExtraFields = false,
    candidateId,
    logger,
    onProgress,
    signal,
    serializeSave,
    throttler,
  } = options;
  const now = options.now ?? new Date();

  const household = options.household ?? (await store.load());
  const person = household.people.find((p) => p.id === personId);
  if (!person) {
    throw new Error(`Person not found: ${personId}`);
  }

  const orderedAdapters = orderAdaptersForSpacing(adapters);
  const profile = personToPiiProfile(person, household);
  const results: BrokerRunResult[] = [];
  const skippedBrokers: string[] = [];
  const historyUpdates = new Map<
    string,
    {
      lastRunAt: string;
      verification?: BrokerVerificationRecord;
      result: BrokerRunResult;
    }
  >();
  let ranCount = 0;
  let skippedCount = 0;
  let errorCount = 0;

  for (let i = 0; i < orderedAdapters.length; i++) {
    if (signal?.aborted) break;

    const adapter = orderedAdapters[i];
    if (dueOnly && !isDue(person, adapter.brokerId, now)) {
      skippedCount++;
      skippedBrokers.push(adapter.brokerId);
      onProgress?.({
        brokerId: adapter.brokerId,
        brokerName: adapter.brokerName,
        index: i,
        total: orderedAdapters.length,
        phase: "skipped",
      });
      continue;
    }

    onProgress?.({
      brokerId: adapter.brokerId,
      brokerName: adapter.brokerName,
      index: i,
      total: orderedAdapters.length,
      phase: "starting",
    });

    ranCount++;
    let result: BrokerRunResult;
    try {
      result = await runRemoval(adapter, page, profile, {
        dryRun,
        allowPaywallBypass,
        strictNameOnlySearch,
        allowExtraFields,
        candidateId,
        dismissedCandidates: person.dismissedCandidates,
        throttler,
        signal,
      });
    } catch (err) {
      result = {
        broker: adapter.brokerId,
        status: "failed",
        timestamp: new Date().toISOString(),
        evidence: {},
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (result.status === "failed") {
      errorCount++;
    }

    const verificationEval = evaluateRemovalVerification({
      previous: person.brokerRunHistory[adapter.brokerId],
      result,
    });

    let proofSha256: string | undefined;
    if (
      options.proofStore &&
      options.captureProofScreenshots &&
      typeof options.page?.screenshot === "function"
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
          const rawShot = await options.page.screenshot({ type: "png" });
          const pngBuffer = Buffer.isBuffer(rawShot) ? rawShot : Buffer.from(rawShot);
          if (pngBuffer.length > 0 && pngBuffer.length <= MAX_PROOF_ARTIFACT_BYTES) {
            const proofKey = ensureHouseholdProofKey(household);
            const savedMeta = await options.proofStore.saveProof({
              personId: options.personId,
              brokerId: adapter.brokerId,
              kind: proofKind,
              mimeType: "image/png",
              payload: pngBuffer,
              key: proofKey,
              capturedAt: result.timestamp,
            });
            proofSha256 = savedMeta.sha256;
          }
        } catch {
          // Best-effort proof screenshot capture never aborts a broker scan.
        }
      }
    }

    const finalVerification = verificationEval.verification
      ? {
          ...verificationEval.verification,
          ...(proofSha256 ? { proofSha256 } : {}),
        }
      : undefined;

    historyUpdates.set(adapter.brokerId, {
      lastRunAt: result.timestamp,
      ...(finalVerification ? { verification: finalVerification } : {}),
      result,
    });
    results.push(result);

    if (logger && !signal?.aborted) {
      try {
        await logger.record({ personId: person.id, result });
      } catch {
        // Audit log failure must not drop persisted broker outcomes or abort remaining brokers.
      }
    }

    onProgress?.({
      brokerId: adapter.brokerId,
      brokerName: adapter.brokerName,
      index: i,
      total: adapters.length,
      phase: "completed",
      result,
    });
  }

  if (ranCount > 0 && !signal?.aborted) {
    const persist = async () => {
      if (signal?.aborted) return;
      // Read the latest household right before saving and merge ONLY this run's
      // brokerRunHistory timestamps/statuses/pendingMatches so concurrent edits
      // made during a long browser run are never clobbered.
      await store.update((fresh) => {
        if (!fresh.proofKey && household.proofKey) {
          fresh.proofKey = household.proofKey;
        }
        const freshPerson = fresh.people.find((p) => p.id === personId);
        if (!freshPerson) return undefined;
        for (const [brokerId, update] of historyUpdates.entries()) {
          const prevEntry = freshPerson.brokerRunHistory[brokerId];
          const nextPendingMatches = resolveNextPendingMatches(
            prevEntry?.pendingMatches,
            update.result,
          );
          const nextEntry = {
            ...prevEntry,
            lastRunAt: update.lastRunAt,
            lastStatus: resolveNextRunStatus(prevEntry?.lastStatus, update.result),
            ...(update.verification ? { verification: update.verification } : {}),
          };
          if (nextPendingMatches) {
            nextEntry.pendingMatches = nextPendingMatches;
          } else {
            delete nextEntry.pendingMatches;
          }
          freshPerson.brokerRunHistory[brokerId] = nextEntry;
        }
        return fresh;
      });
    };
    if (serializeSave) {
      await serializeSave(persist);
    } else {
      await persist();
    }
  }

  return {
    personId,
    dryRun,
    results,
    skippedBrokers,
    ranCount,
    skippedCount,
    errorCount,
  };
}
