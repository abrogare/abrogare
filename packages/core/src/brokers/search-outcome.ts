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
    result.evidence.secondarySearchBlocked !== undefined
  );
}
