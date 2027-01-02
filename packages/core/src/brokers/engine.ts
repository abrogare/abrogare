import type { Page } from "playwright";
import { readAppEnv } from "../env.js";
import { pickPiiFields, type PiiField, type PiiProfile } from "../pii.js";
import type { DismissedCandidate } from "../people/types.js";
import {
  SearchBlockedError,
  type BrokerAdapter,
  type OutboundRequestDisclosure,
  type RemovalResult,
} from "./types.js";
import {
  DEFAULT_SEARCH_FIELDS,
  MATCH_CONFIDENCE_THRESHOLD,
  MAX_FORMER_NAME_SEARCHES,
  normalizeProfileUrlForDismissal,
  parseNameVariants,
  scoreCandidate,
  type SearchCandidate,
  type MatchScoreResult,
} from "./matching.js";
import { isCutShort } from "./pagination.js";
import type { BrokerThrottler } from "./throttler.js";
import { toUsStateCode } from "./us-states.js";
import {
  buildMinimizedSearchProfile,
  buildObservedFormProfile,
  computeUnobservedRequiredFields,
  toBrokerReplyContact,
  validateSearchFieldsAllowlist,
} from "./anti-enrichment.js";

const ALL_PII_FIELDS: readonly PiiField[] = [
  "firstName",
  "middleName",
  "lastName",
  "formerNames",
  "dateOfBirth",
  "emails",
  "phones",
  "addresses",
  "relatives",
];

function isFieldPopulated(profile: Partial<PiiProfile>, field: PiiField): boolean {
  const val = profile[field];
  if (Array.isArray(val)) return val.length > 0;
  return typeof val === "string" ? val.trim().length > 0 : Boolean(val);
}

function formatPiiFieldValue(profile: Partial<PiiProfile>, field: PiiField): string | undefined {
  if (!isFieldPopulated(profile, field)) return undefined;
  if (field === "addresses") {
    const addrs = profile.addresses ?? [];
    return addrs
      .map((a) => [a.street, a.city, a.state, a.zip].filter(Boolean).join(", "))
      .filter(Boolean)
      .join(" | ");
  }
  const val = profile[field];
  if (Array.isArray(val)) return val.join(", ");
  return typeof val === "string" ? val : undefined;
}

function buildValuesMap(profile: Partial<PiiProfile>, fields: readonly PiiField[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of fields) {
    const formatted = formatPiiFieldValue(profile, field);
    if (formatted) out[field] = formatted;
  }
  return out;
}

function buildRequestDisclosure(
  adapter: BrokerAdapter,
  fullProfile: PiiProfile,
  minimalProfile: Partial<PiiProfile>,
  searchFields: readonly PiiField[],
  phase: "search" | "opt_out",
  overrides: { targetUrl?: string; transport?: OutboundRequestDisclosure["transport"] } = {},
): OutboundRequestDisclosure {
  const described = adapter.describeSearchRequest?.(minimalProfile);
  const fieldsSent = (described?.fieldsSent ?? searchFields).filter((f) =>
    isFieldPopulated(minimalProfile, f),
  );
  const valuesSent = described?.valuesSent ?? buildValuesMap(minimalProfile, fieldsSent);
  const sentSet = new Set<PiiField>(fieldsSent);
  const fieldsWithheld = ALL_PII_FIELDS.filter(
    (f) => isFieldPopulated(fullProfile, f) && !sentSet.has(f),
  );

  const removalProfile = pickPiiFields(fullProfile, adapter.requiredFields);
  const valuesWouldSend = buildValuesMap(removalProfile, adapter.requiredFields);

  return {
    phase,
    transport: overrides.transport ?? described?.transport ?? "playwright",
    targetUrl: overrides.targetUrl ?? described?.targetUrl ?? adapter.searchUrl,
    fieldsSent,
    valuesSent,
    fieldsWithheld,
    optOutPreview: {
      optOutUrl: adapter.optOutUrl,
      requiredFields: [...adapter.requiredFields],
      valuesWouldSend,
      capability: adapter.optOutCapability ?? "manual_captcha",
      reason:
        adapter.optOutCapabilityReason ??
        "Verify the exact listing first; check broker opt-out page for CAPTCHA or email confirmation.",
    },
  };
}

/**
 * Reads the global paywall-bypass setting from the environment.
 *
 * POLICY (user decision, 2026-09-10): this is deliberately a single
 * environment-variable toggle, not a per-run CLI flag — the user wants one
 * global setting they consciously turn on, not something easy to
 * accidentally pass on a single invocation. Defaults to false (off) unless
 * the variable is exactly "1" or "true" (case-insensitive), matching the
 * project's existing conservative-parsing convention.
 */
export function readAllowPaywallBypassFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = readAppEnv("ALLOW_PAYWALL_BYPASS", env)?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/**
 * Reads the global strict name-only search toggle from the environment
 * (`ABROGARE_STRICT_NAME_ONLY_SEARCH=1` or `true`). Defaults to false.
 */
export function readStrictNameOnlySearchFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = readAppEnv("STRICT_NAME_ONLY_SEARCH", env)?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/**
 * The single required entry point for running a removal against a broker.
 *
 * PRIVACY-MINIMIZATION RULE (see types.ts docstring on BrokerAdapter):
 * a removal request must NEVER be sent unless the user's PII was confirmed
 * present via search() first. Concretely, this function:
 *
 *   1. Calls adapter.search() with ONLY the minimal field subset
 *      (adapter.searchFields ?? DEFAULT_SEARCH_FIELDS) — never the full
 *      profile — to get the broker's own publicly-displayed candidates.
 *   2. Scores every returned candidate LOCALLY against the full profile
 *      (scoreCandidate) — the full profile is never sent to the broker at
 *      this stage, only compared on-device.
 *   3. Only if at least one candidate clears MATCH_CONFIDENCE_THRESHOLD does
 *      it proceed to adapter.optOut() for that specific matched candidate,
 *      now allowed to use the fuller `requiredFields` needed to submit.
 *   4. If no candidate matches, or the adapter has no search() capability at
 *      all, this returns status "no_match_found" / "requires_manual_verification"
 *      respectively — it does NOT fall back to submitting opt-out blind.
 *
 * Adapters without a search() method (login-gated, no public search UI) are
 * a deliberate exception: they cannot be confidence-gated this way, and must
 * be explicit about that in their docstring (see intelius.ts, radaris.ts).
 * runRemoval() surfaces this as "requires_manual_verification" rather than
 * silently skipping the gate — a human must confirm identity out of band.
 */
export interface RunRemovalOptions {
  /**
   * When true, runRemoval() still performs the read-only search() step (so
   * callers can see what would be matched) but NEVER calls optOut(), even if
   * a candidate clears MATCH_CONFIDENCE_THRESHOLD. Returns status
   * "dry_run_match_found" instead of proceeding to submission.
   *
   * Defaults to false. This is the mechanism that makes a CLI/UI's
   * "dry-run by default, --execute to actually submit" promise real —
   * without it, that promise was previously enforced nowhere in the engine
   * itself (found and fixed 2026-09-09: the CLI's --execute flag existed
   * but had no effect on this function).
   */
  dryRun?: boolean;

  /**
   * When true, permits runRemoval() to fall back to adapter.paywallSearch()
   * if adapter.search() finds no confirmed match. Defaults to false.
   *
   * POLICY (user decision, 2026-09-10): distinct from anti-bot evasion
   * (always allowed). A genuine payment paywall gates the broker's own
   * paid product, not just automation — bypassing it is opt-in only. This
   * flag is a single global switch, matching the existing dryRun pattern:
   * safe default, explicit opt-in to change behavior. It only permits the
   * engine to CALL an adapter's paywallSearch if one exists — it does not
   * make one exist. Most adapters (e.g. checkpeople.ts) have none because
   * no real free bypass technique was found.
   */
  allowPaywallBypass?: boolean;

  /**
   * Optional explicit candidateId selected by the user after reviewing search
   * results. When dryRun:false and candidateId is supplied, runRemoval()
   * targets that specific candidate (still requiring it to exist in the search
   * results and clear MATCH_CONFIDENCE_THRESHOLD) instead of blindly picking
   * the top-scored result.
   */
  candidateId?: string;

  /**
   * Candidates previously marked "Not a match" by the user. Exact same-broker
   * entries are excluded from eligible matches and opt-out submission; entries
   * from other brokers inform cross-broker doppelgänger scoring.
   */
  dismissedCandidates?: readonly DismissedCandidate[];

  /**
   * Optional shared request throttler / rate-limit circuit breaker. When
   * supplied, paces requests per broker/family and fails closed with
   * RATE_LIMIT_COOLDOWN (0 PII sent) while a family is cooling down.
   */
  throttler?: BrokerThrottler;

  /** Optional AbortSignal to cancel mid-throttle sleeps immediately. */
  signal?: AbortSignal;

  /**
   * When true, omits `addresses` (city/state) from primary Tier A search
   * queries as well, sending strictly name-only search queries on every
   * name-searchable adapter (Spec 011 AC-5). Defaults to false.
   */
  strictNameOnlySearch?: boolean;

  /**
   * Explicit per-request approval to run an adapter's web-form `optOut()` even
   * when `adapter.requiredFields` demands PII fields not visibly observed on
   * the matched `SearchCandidate` (Spec 011 AC-4). Defaults to false (fail
   * closed with `status: "requires_extra_data_approval"` and 0 bytes sent).
   */
  allowExtraFields?: boolean;
}

export async function runRemoval(
  adapter: BrokerAdapter,
  page: Page,
  fullProfile: PiiProfile,
  options: RunRemovalOptions = {},
): Promise<RemovalResult & { matchDetails?: MatchScoreResult }> {
  const {
    dryRun = false,
    allowPaywallBypass = false,
    candidateId,
    dismissedCandidates,
    throttler,
    signal,
    strictNameOnlySearch = false,
    allowExtraFields = false,
  } = options;
  const timestamp = new Date().toISOString();

  if (!adapter.search) {
    const requestDisclosure = buildRequestDisclosure(adapter, fullProfile, {}, [], "search", {
      transport: "none",
      targetUrl: adapter.searchUrl,
    });
    return {
      broker: adapter.brokerId,
      status: "requires_manual_verification",
      timestamp,
      evidence: {
        reason:
          adapter.searchCapabilityReason ??
          "This broker has no automatable public search — cannot confirm a match before opting out without human-in-the-loop identity verification. See adapter docstring.",
      },
      requestDisclosure,
    };
  }

  const declaredSearchFields = adapter.searchFields ?? DEFAULT_SEARCH_FIELDS;
  const allowedSearchFields = validateSearchFieldsAllowlist(
    adapter.brokerId,
    declaredSearchFields,
  );
  const searchFields =
    strictNameOnlySearch && allowedSearchFields.includes("lastName")
      ? allowedSearchFields.filter((field) => field !== "addresses")
      : allowedSearchFields;
  // Strip street and ZIP from addresses before calling adapter.search() so no
  // search adapter can ever accidentally read home street or ZIP even when
  // "addresses" (city/state) is in searchFields.
  const minimalProfile = buildMinimizedSearchProfile(fullProfile, searchFields);
  const requestDisclosure = buildRequestDisclosure(
    adapter,
    fullProfile,
    minimalProfile,
    searchFields,
    "search",
  );

  const willMakeNetworkCall = requestDisclosure.transport !== "none";
  let candidates: SearchCandidate[];
  let activeRequestDisclosure = requestDisclosure;
  let secondarySearchBlockedCode: string | undefined;
  let missedPage: boolean;
  try {
    if (throttler && willMakeNetworkCall) {
      await throttler.beforeRequest(adapter, signal);
    }
    candidates = await adapter.search(page, minimalProfile);
    missedPage = isCutShort(candidates);
    if (throttler && willMakeNetworkCall) {
      throttler.recordOutcome(adapter, {
        broker: adapter.brokerId,
        status: "no_match_found",
        timestamp,
        evidence: { candidatesReturned: candidates.length },
      });
    }
  } catch (err) {
    if (err instanceof SearchBlockedError) {
      if (throttler && willMakeNetworkCall) {
        throttler.recordOutcome(adapter, err);
      }
      const effectiveTransport = err.transport ?? requestDisclosure.transport;
      const zeroPiiSent = effectiveTransport === "none";
      const cooldownInfo =
        err.code === "RATE_LIMIT_COOLDOWN" && throttler
          ? throttler.checkCooldown(adapter)
          : undefined;
      return {
        broker: adapter.brokerId,
        status: "requires_manual_verification",
        timestamp,
        evidence: {
          blockedCode: err.code,
          reason: err.reason,
          ...(cooldownInfo?.untilIso ? { retryAfterIso: cooldownInfo.untilIso } : {}),
        },
        requestDisclosure: zeroPiiSent
          ? {
              ...buildRequestDisclosure(adapter, fullProfile, {}, [], "search", {
                transport: "none",
                targetUrl: err.targetUrl ?? requestDisclosure.targetUrl,
              }),
              fieldsSent: [],
              valuesSent: {},
            }
          : buildRequestDisclosure(adapter, fullProfile, minimalProfile, searchFields, "search", {
              transport: effectiveTransport,
              targetUrl: err.targetUrl ?? requestDisclosure.targetUrl,
            }),
      };
    }
    if (throttler && willMakeNetworkCall) {
      throttler.recordOutcome(adapter, err);
    }
    return {
      broker: adapter.brokerId,
      status: "failed",
      timestamp,
      evidence: {},
      error: `search() failed: ${err instanceof Error ? err.message : String(err)}`,
      requestDisclosure,
    };
  }

  // Bounded minimal secondary searches for stored former / maiden names (Spec 008 AC-3).
  // Only runs for name-based adapters (`searchFields` includes `lastName`), caps at
  // MAX_FORMER_NAME_SEARCHES, respects throttler & AbortSignal, and stops immediately
  // on any SearchBlockedError while preserving already-collected primary candidates.
  const secondaryVariants = searchFields.includes("lastName")
    ? parseNameVariants(fullProfile)
        .filter((v) => !v.isPrimary)
        .slice(0, MAX_FORMER_NAME_SEARCHES)
    : [];

  if (secondaryVariants.length > 0) {
    const seenIds = new Set<string>(candidates.map((c) => c.candidateId));
    const seenUrls = new Set<string>(
      candidates
        .map((c) => normalizeProfileUrlForDismissal(c.profileUrl))
        .filter((u): u is string => Boolean(u)),
    );
    const queriedFormerNames: string[] = [];

    for (const variant of secondaryVariants) {
      if (signal?.aborted) {
        secondarySearchBlockedCode = "SEARCH_CANCELLED";
        break;
      }
      // Anti-enrichment (Spec 011 AC-5): secondary former/maiden-name queries
      // are strictly name-only — never pair a maiden name with current city/state.
      const variantMinimal: Partial<PiiProfile> = {
        ...(searchFields.includes("firstName") ? { firstName: variant.firstName } : {}),
        lastName: variant.lastName,
      };
      try {
        if (throttler && willMakeNetworkCall) {
          await throttler.beforeRequest(adapter, signal);
        }
        queriedFormerNames.push(variant.label);
        const extraCandidates = await adapter.search(page, variantMinimal);
        missedPage ||= isCutShort(extraCandidates);
        if (throttler && willMakeNetworkCall) {
          throttler.recordOutcome(adapter, {
            broker: adapter.brokerId,
            status: "no_match_found",
            timestamp,
            evidence: { candidatesReturned: extraCandidates.length },
          });
        }
        for (const cand of extraCandidates) {
          const normUrl = normalizeProfileUrlForDismissal(cand.profileUrl);
          if (seenIds.has(cand.candidateId) || (normUrl && seenUrls.has(normUrl))) {
            continue;
          }
          seenIds.add(cand.candidateId);
          if (normUrl) seenUrls.add(normUrl);
          candidates.push(cand);
        }
      } catch (err) {
        if (throttler && willMakeNetworkCall) {
          throttler.recordOutcome(adapter, err);
        }
        secondarySearchBlockedCode = err instanceof SearchBlockedError ? err.code : "SEARCH_FAILED";
        // Fail-stop remaining secondary queries; preserve already-collected primary matches.
        break;
      }
    }

    if (queriedFormerNames.length > 0) {
      activeRequestDisclosure = {
        ...requestDisclosure,
        fieldsSent: requestDisclosure.fieldsSent.includes("formerNames")
          ? requestDisclosure.fieldsSent
          : [...requestDisclosure.fieldsSent, "formerNames"],
        valuesSent: {
          ...requestDisclosure.valuesSent,
          formerNamesQueried: queriedFormerNames.join(", "),
        },
        fieldsWithheld: requestDisclosure.fieldsWithheld.filter((f) => f !== "formerNames"),
      };
    }
  }

  // Fall back to a paywall-bypass search ONLY if the caller has explicitly
  // opted in AND the free search found nothing AND the adapter actually
  // implements one. This never runs on the happy path — see
  // RunRemovalOptions.allowPaywallBypass and BrokerAdapter.paywallSearch.
  if (candidates.length === 0 && allowPaywallBypass && adapter.paywallSearch) {
    try {
      candidates = await adapter.paywallSearch(page, minimalProfile);
    } catch (err) {
      return {
        broker: adapter.brokerId,
        status: "failed",
        timestamp,
        evidence: {},
        error: `paywallSearch() failed: ${err instanceof Error ? err.message : String(err)}`,
        requestDisclosure,
      };
    }
  }

  // An adapter can return an empty list because the browser was closed under it.
  if (signal?.aborted) secondarySearchBlockedCode ??= "SEARCH_CANCELLED";

  // Former names are always searched without an address. The evidence goes into the log, so it
  // does not say which state was missed.
  const coveredStates = adapter.statesSearchedWithoutAddress;
  const homeState = toUsStateCode(fullProfile.addresses[0]?.state);
  const searchedWithoutAddress =
    !searchFields.includes("addresses") || !homeState || secondaryVariants.length > 0;
  const missedState = coveredStates && searchedWithoutAddress && !(homeState && coveredStates.has(homeState));
  const missedSearches = {
    ...(secondarySearchBlockedCode ? { secondarySearchBlocked: secondarySearchBlockedCode } : {}),
    ...(missedPage || missedState ? { incompleteCoverage: true } : {}),
  };

  if (candidates.length === 0) {
    return {
      broker: adapter.brokerId,
      status: "no_match_found",
      timestamp,
      evidence: {
        candidatesReturned: 0,
        ...missedSearches,
      },
      scoredCandidates: [],
      requestDisclosure: activeRequestDisclosure,
    };
  }

  const scored = candidates
    .map((c) =>
      scoreCandidate(c, fullProfile, {
        brokerId: adapter.brokerId,
        dismissedCandidates,
      }),
    )
    .sort((a, b) => {
      if (Boolean(a.dismissed) !== Boolean(b.dismissed)) {
        return a.dismissed ? 1 : -1;
      }
      return b.score - a.score;
    });

  const activeScored = scored.filter((s) => !s.dismissed);
  const dismissedCount = scored.length - activeScored.length;

  const selected = candidateId
    ? activeScored.find((s) => s.candidate.candidateId === candidateId)
    : activeScored[0];
  const best = selected ?? activeScored[0] ?? scored[0];

  if (!selected || selected.score < MATCH_CONFIDENCE_THRESHOLD) {
    return {
      broker: adapter.brokerId,
      status: "no_match_found",
      timestamp,
      evidence: {
        candidatesReturned: candidates.length,
        ...(dismissedCount > 0 ? { dismissedCount } : {}),
        ...missedSearches,
        bestScore: Math.round((activeScored[0]?.score ?? 0) * 100) / 100,
        threshold: MATCH_CONFIDENCE_THRESHOLD,
        ...(candidateId && !selected
          ? {
              reason:
                "Selected candidate was not found in active (non-dismissed) search results.",
            }
          : {}),
      },
      matchDetails: best,
      scoredCandidates: scored,
      requestDisclosure: activeRequestDisclosure,
    };
  }

  // Only now — after a locally-confirmed match — do we let the adapter send
  // the fuller PII needed to actually submit removal.
  if (dryRun) {
    return {
      broker: adapter.brokerId,
      status: "dry_run_match_found",
      timestamp,
      evidence: {
        candidatesReturned: candidates.length,
        ...(dismissedCount > 0 ? { dismissedCount } : {}),
        ...missedSearches,
        bestScore: Math.round(selected.score * 100) / 100,
        threshold: MATCH_CONFIDENCE_THRESHOLD,
      },
      matchDetails: selected,
      scoredCandidates: scored,
      requestDisclosure: activeRequestDisclosure,
    };
  }

  const removalFields = adapter.requiredFields;
  const unobservedFields = computeUnobservedRequiredFields(removalFields, selected.candidate);
  const extraFieldsExplicitlyBound = allowExtraFields && Boolean(candidateId?.trim());
  if (unobservedFields.length > 0 && !extraFieldsExplicitlyBound) {
    const blockedDisclosure = buildRequestDisclosure(
      adapter,
      fullProfile,
      {},
      [],
      "opt_out",
      { transport: "none", targetUrl: adapter.optOutUrl },
    );
    const approvalHint =
      allowExtraFields && !candidateId?.trim()
        ? " Extra-field approval requires targeting an explicit candidateId (single listing)."
        : "";
    return {
      broker: adapter.brokerId,
      status: "requires_extra_data_approval",
      timestamp,
      evidence: {
        unobservedFieldsDemanded: unobservedFields.join(","),
        ...(adapter.complianceEmail ? { complianceEmail: adapter.complianceEmail } : {}),
        reason:
          `Web opt-out form requires field(s) not displayed on the broker's listing (${unobservedFields.join(", ")}). ` +
          `Refused to enrich broker data (0 opt-out bytes transmitted). Use the observed-only compliance email or explicitly approve extra fields for this specific listing.${approvalHint}`,
      },
      matchDetails: selected,
      scoredCandidates: scored,
      requestDisclosure: {
        ...blockedDisclosure,
        transport: "none",
        fieldsSent: [],
        valuesSent: {},
      },
    };
  }

  // Anti-enrichment (Spec 011 AC-4): when running without explicit single-listing
  // allowExtraFields approval, build the form payload strictly from broker-observed
  // fields + reply contact — NEVER pass vault current street/ZIP/phone/name values!
  const replyEmail = fullProfile.emails[0]?.trim();
  const safeReplyContact = replyEmail ? toBrokerReplyContact(replyEmail) : undefined;
  const removalProfile = extraFieldsExplicitlyBound
    ? pickPiiFields(fullProfile, removalFields)
    : buildObservedFormProfile(selected.candidate, safeReplyContact);
  const optOutDisclosure = buildRequestDisclosure(
    adapter,
    fullProfile,
    removalProfile,
    removalFields,
    "opt_out",
    { targetUrl: adapter.optOutUrl },
  );

  const result = await adapter.optOut(page, removalProfile, selected.candidate);
  const finalDisclosure =
    result.status === "requires_extra_data_approval"
      ? {
          ...optOutDisclosure,
          transport: "none" as const,
          fieldsSent: [] as PiiField[],
          valuesSent: {},
        }
      : optOutDisclosure;
  return {
    ...result,
    matchDetails: selected,
    scoredCandidates: scored,
    requestDisclosure: finalDisclosure,
  };
}
