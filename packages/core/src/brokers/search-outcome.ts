import { MATCH_CONFIDENCE_THRESHOLD } from "./matching.js";
import type { RemovalResult } from "./types.js";

/**
 * Whether a search found no match but may have missed one, because it was blocked,
 * failed, or only partly finished. Such a search never proves that a listing is gone.
 */
export function isInconclusiveSearch(
  result: Pick<RemovalResult, "status" | "evidence" | "scoredCandidates">,
): boolean {
  const foundMatch = (result.scoredCandidates ?? []).some(
    (match) => !match.dismissed && match.score >= MATCH_CONFIDENCE_THRESHOLD,
  );
  if (foundMatch) return false;
  return (
    result.status === "failed" ||
    result.status === "requires_manual_verification" ||
    result.evidence.secondarySearchBlocked !== undefined ||
    result.evidence.incompleteCoverage === true
  );
}

/** What a search that proves nothing may not replace: a request, or a match that waits for the user. */
const KEPT_RUN_STATUSES: ReadonlySet<string> = new Set([
  "submitted",
  "already_absent",
  "dry_run_match_found",
  "requires_extra_data_approval",
]);

/**
 * The run status to save after a run. A search that was blocked, failed, or only partly finished
 * does not replace a submitted request or a match that is waiting for review.
 */
export function resolveNextRunStatus(previous: string | undefined, result: RemovalResult): string {
  if (!isInconclusiveSearch(result)) return result.status;
  if (previous !== undefined && KEPT_RUN_STATUSES.has(previous)) return previous;
  return result.status === "no_match_found" ? "requires_manual_verification" : result.status;
}
