import type {
  BrokerEmailRequest,
  BrokerVerificationRecord,
  BrokerVerificationState,
} from "../people/types.js";
import { isInconclusiveSearch } from "../brokers/search-outcome.js";
import type { RemovalResult } from "../brokers/types.js";

export interface BrokerRunHistorySnapshot {
  lastRunAt: string;
  lastStatus: string;
  emailRequest?: BrokerEmailRequest;
  verification?: BrokerVerificationRecord;
}

export interface EvaluateRemovalVerificationInput {
  previous?: BrokerRunHistorySnapshot;
  result: Pick<RemovalResult, "status" | "timestamp" | "evidence">;
  /** Optional SHA-256 hex digest of an encrypted proof artifact captured during this run. */
  proofSha256?: string;
}

export interface RemovalVerificationEvaluation {
  changed: boolean;
  previousState: BrokerVerificationState | null;
  verification?: BrokerVerificationRecord;
  reason: string;
}

const CLAIMED_OR_SUBMITTED_RUN_STATUSES: ReadonlySet<string> = new Set([
  "submitted",
  "already_absent",
]);

const CLAIMED_REMOVED_EMAIL_STATES: ReadonlySet<string> = new Set([
  "done_claimed",
  "no_record",
]);

/**
 * Determines whether a prior history record represents a removal/suppression
 * claim or previously verified removal that should now be re-verified on live
 * re-scan results.
 */
function hadPriorRemovalClaim(previous: BrokerRunHistorySnapshot | undefined): boolean {
  if (!previous) return false;
  if (previous.verification) return true;
  if (CLAIMED_OR_SUBMITTED_RUN_STATUSES.has(previous.lastStatus)) return true;
  if (previous.emailRequest && CLAIMED_REMOVED_EMAIL_STATES.has(previous.emailRequest.state)) {
    return true;
  }
  return false;
}

function hadActiveSubmissionOrClaim(previous: BrokerRunHistorySnapshot | undefined): boolean {
  if (!previous) return false;
  if (hadPriorRemovalClaim(previous)) return true;
  if (previous.emailRequest) {
    return (
      previous.emailRequest.state === "sent" ||
      previous.emailRequest.state === "received" ||
      previous.emailRequest.state === "final_notice_sent" ||
      previous.emailRequest.state === "escalated"
    );
  }
  return false;
}

/**
 * Evaluates a fresh live broker run against prior history to transition the
 * broker's independent verification state:
 *
 * - `not_found` / `already_removed` after a prior removal claim, submission,
 *   cascade coverage, or earlier verification -> `verified_gone`.
 * - `found` / `pending_match` / `requires_manual_verification` (with confirmed
 *   listing match) after `verified_gone` -> `reappeared` (increments
 *   `reappearanceCount`).
 * - `found` / `pending_match` / `requires_manual_verification` (with confirmed
 *   listing match) after `done_claimed` / `submitted` / `cascade_covered` ->
 *   `still_listed`.
 * - `failed` / `blocked` / `skipped` -> preserves existing verification state
 *   unchanged (never invents false `verified_gone` when search was blocked!).
 */
export function evaluateRemovalVerification(
  input: EvaluateRemovalVerificationInput,
): RemovalVerificationEvaluation {
  const { previous, result, proofSha256 } = input;
  const prevVerification = previous?.verification;
  const previousState = prevVerification?.state ?? null;
  const nowIso = result.timestamp;

  // Fail closed: failed or partly blocked searches NEVER prove removal or reappearance.
  if (result.status === "failed" || (result.status === "no_match_found" && isInconclusiveSearch(result))) {
    return {
      changed: false,
      previousState,
      verification: prevVerification,
      reason: `Search outcome "${result.status}" cannot alter independent verification state.`,
    };
  }

  // Case 1: Live search returned zero eligible listings -> independently verified gone
  if (result.status === "no_match_found" || result.status === "already_absent") {
    if (!hadActiveSubmissionOrClaim(previous) && result.status === "no_match_found") {
      return {
        changed: false,
        previousState,
        verification: prevVerification,
        reason: "Initial clean search with no prior removal request; no verification transition needed.",
      };
    }

    const nextVerification: BrokerVerificationRecord = {
      state: "verified_gone",
      verifiedAt: nowIso,
      verifiedGoneAt:
        previousState === "verified_gone" && prevVerification?.verifiedGoneAt
          ? prevVerification.verifiedGoneAt
          : nowIso,
      ...(prevVerification?.reappearedAt ? { reappearedAt: prevVerification.reappearedAt } : {}),
      verificationCount: (prevVerification?.verificationCount ?? 0) + 1,
      reappearanceCount: prevVerification?.reappearanceCount ?? 0,
      ...(prevVerification?.cascadeSourceBrokerId
        ? { cascadeSourceBrokerId: prevVerification.cascadeSourceBrokerId }
        : {}),
      ...(prevVerification?.cascadePortalName
        ? { cascadePortalName: prevVerification.cascadePortalName }
        : {}),
      ...(proofSha256
        ? { proofSha256 }
        : prevVerification?.proofSha256
          ? { proofSha256: prevVerification.proofSha256 }
          : {}),
    };

    return {
      changed: previousState !== "verified_gone",
      previousState,
      verification: nextVerification,
      reason:
        previousState === "verified_gone"
          ? "Re-scan confirmed listing remains absent (verified_gone)."
          : "Live re-scan found zero eligible matches after prior removal claim; promoted to verified_gone.",
    };
  }

  // Case 2: Live search detected an eligible matching listing
  const hasListingEvidence =
    result.status === "dry_run_match_found" ||
    result.status === "requires_extra_data_approval" ||
    (result.status === "requires_manual_verification" &&
      (Boolean(result.evidence?.hasVerifiedListingUrl) ||
        (typeof result.evidence?.eligibleMatchCount === "number" &&
          result.evidence.eligibleMatchCount > 0)));

  if (!hasListingEvidence) {
    return {
      changed: false,
      previousState,
      verification: prevVerification,
      reason: `Run status "${result.status}" did not report an active matching listing.`,
    };
  }

  // Previously independently verified gone -> REAPPEARED!
  if (previousState === "verified_gone" || previousState === "reappeared") {
    const nextVerification: BrokerVerificationRecord = {
      state: "reappeared",
      verifiedAt: nowIso,
      ...(prevVerification?.verifiedGoneAt ? { verifiedGoneAt: prevVerification.verifiedGoneAt } : {}),
      reappearedAt: nowIso,
      verificationCount: (prevVerification?.verificationCount ?? 0) + 1,
      reappearanceCount:
        previousState === "reappeared"
          ? prevVerification?.reappearanceCount ?? 1
          : (prevVerification?.reappearanceCount ?? 0) + 1,
      ...(prevVerification?.cascadeSourceBrokerId
        ? { cascadeSourceBrokerId: prevVerification.cascadeSourceBrokerId }
        : {}),
      ...(prevVerification?.cascadePortalName
        ? { cascadePortalName: prevVerification.cascadePortalName }
        : {}),
      ...(proofSha256
        ? { proofSha256 }
        : prevVerification?.proofSha256
          ? { proofSha256: prevVerification.proofSha256 }
          : {}),
    };

    return {
      changed: previousState !== "reappeared",
      previousState,
      verification: nextVerification,
      reason: "Listing reappeared after previously being verified_gone.",
    };
  }

  // Broker claimed removal (`done_claimed`, `no_record`, `submitted`, `cascade_covered`)
  // yet live re-scan STILL finds a matching listing -> STILL_LISTED!
  if (hadPriorRemovalClaim(previous)) {
    const nextVerification: BrokerVerificationRecord = {
      state: "still_listed",
      verifiedAt: nowIso,
      ...(prevVerification?.verifiedGoneAt ? { verifiedGoneAt: prevVerification.verifiedGoneAt } : {}),
      ...(prevVerification?.reappearedAt ? { reappearedAt: prevVerification.reappearedAt } : {}),
      verificationCount: (prevVerification?.verificationCount ?? 0) + 1,
      reappearanceCount: prevVerification?.reappearanceCount ?? 0,
      ...(prevVerification?.cascadeSourceBrokerId
        ? { cascadeSourceBrokerId: prevVerification.cascadeSourceBrokerId }
        : {}),
      ...(prevVerification?.cascadePortalName
        ? { cascadePortalName: prevVerification.cascadePortalName }
        : {}),
      ...(proofSha256
        ? { proofSha256 }
        : prevVerification?.proofSha256
          ? { proofSha256: prevVerification.proofSha256 }
          : {}),
    };

    return {
      changed: previousState !== "still_listed",
      previousState,
      verification: nextVerification,
      reason: "Live re-scan found matching listing despite broker removal claim (still_listed).",
    };
  }

  return {
    changed: false,
    previousState,
    verification: prevVerification,
    reason: "No prior removal claim exists yet for this broker.",
  };
}
