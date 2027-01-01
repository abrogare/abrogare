import type { PiiProfile } from "../pii.js";
import type {
  DismissedCandidate,
  PendingMatchCandidate,
  PendingMatchSnapshot,
} from "../people/types.js";
import {
  MATCH_CONFIDENCE_THRESHOLD,
  scoreCandidate,
  type MatchScoreResult,
  type SearchCandidate,
} from "./matching.js";
import { isInconclusiveSearch } from "./search-outcome.js";
import type { RemovalResult } from "./types.js";

export const MAX_PENDING_MATCH_CANDIDATES = 25;

function trimOptional(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function clampScore(score: unknown): number {
  if (typeof score !== "number" || !Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(1, Math.round(score * 10_000) / 10_000));
}

function extractPriorAddresses(candidate: SearchCandidate): string[] {
  const extra = candidate.extra as Record<string, unknown> | undefined;
  if (!extra || !Array.isArray(extra.priorAddresses)) return [];
  return extra.priorAddresses
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim().slice(0, 160))
    .slice(0, 12);
}

function extractObservedAge(candidate: SearchCandidate): number | undefined {
  const raw = (candidate as SearchCandidate & { observedAge?: unknown }).observedAge;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 130) {
    return raw;
  }
  return undefined;
}

export function scoredCandidateToPendingMatch(entry: MatchScoreResult): PendingMatchCandidate | null {
  const c = entry.candidate;
  const candidateId = trimOptional(c?.candidateId, 200);
  if (!candidateId) return null;

  const observedAge = extractObservedAge(c);
  const observedRelatives = Array.isArray(c.observedRelatives)
    ? c.observedRelatives
        .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
        .map((r) => r.trim().slice(0, 120))
        .slice(0, 20)
    : [];
  const priorAddresses = extractPriorAddresses(c);
  const matchedFields = Array.isArray(entry.matchedFields)
    ? entry.matchedFields
        .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
        .map((f) => f.trim().slice(0, 40))
        .slice(0, 20)
    : [];
  const signals = Array.isArray(entry.signals)
    ? entry.signals.slice(0, 20).map((sig) => ({
        field: trimOptional(sig.field, 40) ?? "unknown",
        weight: typeof sig.weight === "number" && Number.isFinite(sig.weight) ? sig.weight : 0,
        matched: Boolean(sig.matched),
        ...(trimOptional(sig.observed, 200) ? { observed: trimOptional(sig.observed, 200) } : {}),
      }))
    : [];

  return {
    candidateId,
    ...(trimOptional(c.profileUrl, 1024) ? { profileUrl: trimOptional(c.profileUrl, 1024) } : {}),
    ...(trimOptional(c.observedName, 200) ? { observedName: trimOptional(c.observedName, 200) } : {}),
    ...(observedAge !== undefined ? { observedAge } : {}),
    ...(trimOptional(c.observedAgeRange, 40) ? { observedAgeRange: trimOptional(c.observedAgeRange, 40) } : {}),
    ...(trimOptional(c.observedStreet, 200) ? { observedStreet: trimOptional(c.observedStreet, 200) } : {}),
    ...(trimOptional(c.observedCity, 120) ? { observedCity: trimOptional(c.observedCity, 120) } : {}),
    ...(trimOptional(c.observedState, 40) ? { observedState: trimOptional(c.observedState, 40) } : {}),
    ...(trimOptional(c.observedZip, 20) ? { observedZip: trimOptional(c.observedZip, 20) } : {}),
    ...(trimOptional(c.observedPhone, 60) ? { observedPhone: trimOptional(c.observedPhone, 60) } : {}),
    ...(trimOptional(c.observedEmail, 254) ? { observedEmail: trimOptional(c.observedEmail, 254) } : {}),
    observedRelatives,
    priorAddresses,
    score: clampScore(entry.score),
    matchedFields,
    signals,
    ...(trimOptional(entry.matchedName, 200) ? { matchedName: trimOptional(entry.matchedName, 200) } : {}),
    ...(entry.dismissed ? { dismissed: true } : {}),
    ...(entry.doppelgangerMatch
      ? {
          doppelgangerMatch: {
            fromBrokerId: trimOptional(entry.doppelgangerMatch.fromBrokerId, 80) ?? "other",
            reasons: (entry.doppelgangerMatch.reasons ?? [])
              .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
              .map((r) => r.trim().slice(0, 160))
              .slice(0, 8),
          },
        }
      : {}),
  };
}

/**
 * Builds a bounded vault-safe snapshot of scored candidates for a broker run
 * that returned `dry_run_match_found`. Returns `undefined` when no candidates
 * are present.
 */
export function buildPendingMatchSnapshot(
  result: RemovalResult & { matchDetails?: MatchScoreResult },
): PendingMatchSnapshot | undefined {
  if (result.status !== "dry_run_match_found") {
    return undefined;
  }
  const source: MatchScoreResult[] =
    Array.isArray(result.scoredCandidates) && result.scoredCandidates.length > 0
      ? result.scoredCandidates
      : result.matchDetails
        ? [result.matchDetails]
        : [];

  if (source.length === 0) return undefined;

  const sorted = [...source].sort((a, b) => {
    if (Boolean(a.dismissed) !== Boolean(b.dismissed)) {
      return a.dismissed ? 1 : -1;
    }
    return (b.score ?? 0) - (a.score ?? 0);
  });

  const candidates = sorted
    .map(scoredCandidateToPendingMatch)
    .filter((entry): entry is PendingMatchCandidate => entry !== null)
    .slice(0, MAX_PENDING_MATCH_CANDIDATES);

  if (candidates.length === 0) return undefined;

  const capturedAt =
    typeof result.timestamp === "string" && !Number.isNaN(Date.parse(result.timestamp))
      ? new Date(result.timestamp).toISOString()
      : new Date().toISOString();

  return {
    capturedAt,
    candidates,
  };
}

export function pendingMatchCandidateToSearchCandidate(item: PendingMatchCandidate): SearchCandidate {
  const candidate: SearchCandidate & { observedAge?: number } = {
    candidateId: item.candidateId,
    ...(item.profileUrl ? { profileUrl: item.profileUrl } : {}),
    ...(item.observedName ? { observedName: item.observedName } : {}),
    ...(item.observedAge !== undefined ? { observedAge: item.observedAge } : {}),
    ...(item.observedAgeRange ? { observedAgeRange: item.observedAgeRange } : {}),
    ...(item.observedStreet ? { observedStreet: item.observedStreet } : {}),
    ...(item.observedCity ? { observedCity: item.observedCity } : {}),
    ...(item.observedState ? { observedState: item.observedState } : {}),
    ...(item.observedZip ? { observedZip: item.observedZip } : {}),
    ...(item.observedPhone ? { observedPhone: item.observedPhone } : {}),
    ...(item.observedEmail ? { observedEmail: item.observedEmail } : {}),
    ...(item.observedRelatives.length > 0 ? { observedRelatives: [...item.observedRelatives] } : {}),
    ...(item.priorAddresses.length > 0
      ? { extra: { priorAddresses: [...item.priorAddresses] } as unknown as Record<string, string> }
      : {}),
  };
  return candidate;
}

export function pendingMatchSnapshotToScoredCandidates(
  snapshot: PendingMatchSnapshot,
): MatchScoreResult[] {
  return snapshot.candidates.map((item) => ({
    candidate: pendingMatchCandidateToSearchCandidate(item),
    score: item.score,
    matchedFields: [...item.matchedFields],
    signals: item.signals.map((s) => ({ ...s })),
    ...(item.matchedName ? { matchedName: item.matchedName } : {}),
    ...(item.dismissed ? { dismissed: true } : {}),
    ...(item.doppelgangerMatch
      ? {
          doppelgangerMatch: {
            fromBrokerId: item.doppelgangerMatch.fromBrokerId,
            reasons: [...item.doppelgangerMatch.reasons],
          },
        }
      : {}),
  }));
}

export function rescorePendingMatchSnapshot(
  snapshot: PendingMatchSnapshot,
  profile: PiiProfile,
  brokerId: string,
  dismissedCandidates: readonly DismissedCandidate[],
): {
  snapshot: PendingMatchSnapshot;
  scoredCandidates: MatchScoreResult[];
  hasEligibleActiveMatch: boolean;
} {
  const scoredCandidates = snapshot.candidates
    .map((item) =>
      scoreCandidate(pendingMatchCandidateToSearchCandidate(item), profile, {
        brokerId,
        dismissedCandidates,
      }),
    )
    .sort((a, b) => {
      if (Boolean(a.dismissed) !== Boolean(b.dismissed)) {
        return a.dismissed ? 1 : -1;
      }
      return b.score - a.score;
    });

  const candidates = scoredCandidates
    .map(scoredCandidateToPendingMatch)
    .filter((entry): entry is PendingMatchCandidate => entry !== null)
    .slice(0, MAX_PENDING_MATCH_CANDIDATES);

  const hasEligibleActiveMatch = scoredCandidates.some(
    (entry) => !entry.dismissed && entry.score >= MATCH_CONFIDENCE_THRESHOLD,
  );

  return {
    snapshot: {
      capturedAt: snapshot.capturedAt,
      candidates,
    },
    scoredCandidates,
    hasEligibleActiveMatch,
  };
}

/**
 * Computes the next `pendingMatches` state for a broker history entry after a
 * broker run finishes:
 *   - `dry_run_match_found` -> replace with fresh bounded snapshot
 *   - `no_match_found` | `already_absent` | `submitted` -> clear (`undefined`)
 *   - `failed` | `requires_manual_verification` | `requires_extra_data_approval` -> preserve existing
 *   - a search that only partly finished -> preserve existing
 */
export function resolveNextPendingMatches(
  previous: PendingMatchSnapshot | undefined,
  result: RemovalResult & { matchDetails?: MatchScoreResult },
): PendingMatchSnapshot | undefined {
  if (result.status === "dry_run_match_found") {
    return buildPendingMatchSnapshot(result) ?? previous;
  }
  if (isInconclusiveSearch(result)) return previous;
  if (
    result.status === "no_match_found" ||
    result.status === "already_absent" ||
    result.status === "submitted"
  ) {
    return undefined;
  }
  return previous;
}
