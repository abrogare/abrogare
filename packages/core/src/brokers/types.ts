import type { Page } from "playwright";
import type { PiiField, PiiProfile } from "../pii.js";
import type { MatchScoreResult, SearchCandidate } from "./matching.js";

export type RemovalMethod = "api" | "form" | "email";

export type SearchCapability =
  | "working"
  | "requires_flaresolverr"
  | "requires_turnstile_solver"
  | "blocked_manual";

export interface SharedPortalFamily {
  readonly portalName: string;
  readonly portalUrl?: string;
  readonly relatedBrands: readonly string[];
  readonly exclusions?: readonly string[];
}

export type OptOutCapability =
  | "automated"
  | "manual_captcha"
  | "manual_email"
  | "manual_account"
  | "unavailable";

export interface OptOutPreview {
  optOutUrl: string;
  requiredFields: PiiField[];
  /** Human-readable values that optOut() would transmit (in-memory localhost UI only; NEVER logged to disk). */
  valuesWouldSend: Record<string, string>;
  capability: OptOutCapability;
  reason: string;
}

export interface OutboundRequestDisclosure {
  phase: "search" | "opt_out";
  transport: "playwright" | "flaresolverr" | "http_fetch" | "none";
  targetUrl: string;
  fieldsSent: PiiField[];
  /** Exact values sent to the broker (in-memory localhost session only; NEVER persisted to audit logs). */
  valuesSent: Record<string, string>;
  /** Local profile fields that were kept on-device and NOT sent to the broker. */
  fieldsWithheld: PiiField[];
  optOutPreview: OptOutPreview;
}

export interface SearchRequestDescription {
  targetUrl: string;
  transport: OutboundRequestDisclosure["transport"];
  valuesSent?: Record<string, string>;
  fieldsSent?: PiiField[];
}

/**
 * Thrown by an adapter's search() when a search could NOT actually execute
 * (e.g., FlareSolverr not configured, Cloudflare/Turnstile block, paywall
 * teaser, or login gate). runRemoval() catches this and surfaces
 * "requires_manual_verification" instead of falsely reporting "no_match_found".
 */
export class SearchBlockedError extends Error {
  readonly code: string;
  readonly reason: string;
  readonly transport?: OutboundRequestDisclosure["transport"];
  readonly targetUrl?: string;

  constructor(
    code: string,
    reason: string,
    options: { transport?: OutboundRequestDisclosure["transport"]; targetUrl?: string; cause?: unknown } = {},
  ) {
    super(reason, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SearchBlockedError";
    this.code = code;
    this.reason = reason;
    this.transport = options.transport;
    this.targetUrl = options.targetUrl;
  }
}

/**
 * Method preference order for a given broker, evaluated top to bottom.
 * Per project decision: prefer API (fastest, cleanest, no anti-bot fight)
 * > web form (may require anti-bot handling, e.g. Patchright) > email
 * (GDPR/CCPA-style formal request, works even against Turnstile-protected
 * sites since no page load is required, but is slower/less confirmable).
 *
 * If a broker's preferred method hits non-trivial anti-bot friction (e.g. an
 * interactive CAPTCHA/Turnstile challenge, not just a passive JS check), the
 * adapter should fail with status "requires_manual_verification" rather than
 * attempt to solve/bypass the challenge — see THREAT_MODEL.md and
 * ADAPTER_GUIDE.md "Anti-bot policy". Move on to the next method or broker
 * rather than sinking effort into defeating an active bot-detection widget.
 */
export const METHOD_PRIORITY: readonly RemovalMethod[] = ["api", "form", "email"];

export type RemovalStatus =
  | "submitted"
  | "already_absent"
  | "no_match_found"
  | "requires_manual_verification"
  | "requires_extra_data_approval"
  | "dry_run_match_found"
  | "failed";

export interface RemovalResult {
  broker: string;
  status: RemovalStatus;
  timestamp: string; // ISO 8601
  /** Non-PII evidence only: confirmation IDs, HTTP status, screenshot path (redacted). */
  evidence: Record<string, string | number | boolean>;
  error?: string;
  /**
   * In-memory only (NEVER persisted by JsonlRunLogger): all scored candidates
   * returned by this broker so the user can inspect and verify records.
   */
  scoredCandidates?: MatchScoreResult[];
  /**
   * In-memory only (NEVER persisted by JsonlRunLogger): exact disclosure of
   * what fields/values were sent in the search request and what opt-out would send.
   */
  requestDisclosure?: OutboundRequestDisclosure;
}

/**
 * One adapter per broker. Adapters must:
 *  - request the minimum PII fields required (see requiredFields)
 *  - never write raw PII into RemovalResult.evidence or logs
 *  - fail closed: if the broker's page structure has changed in a way that
 *    prevents confident submission, return status "failed", not a guess.
 *
 * PRIVACY-MINIMIZATION RULE (non-negotiable — see matching.ts and engine.ts):
 * a broker must never receive an opt-out/removal request unless the user's
 * PII was first confirmed present via search(), scored locally against the
 * FULL profile using scoreCandidate(), and found to meet
 * MATCH_CONFIDENCE_THRESHOLD. search() itself must submit only
 * `searchFields` — a minimal subset of PII — never the full profile. Only
 * after a local match is confirmed does optOut() receive the fuller PII
 * needed to actually submit removal. Adapters must never call optOut()
 * directly from their own code as a shortcut around this gate — orchestration
 * lives in engine.ts (runRemoval()), which all callers (CLI, cloud) should
 * use instead of calling adapter methods directly.
 */
export interface BrokerAdapter {
  readonly brokerId: string;
  readonly brokerName: string;
  /** Verified public compliance/privacy email from broker privacy policy or state data-broker registry. */
  readonly complianceEmail?: string;
  /** Registered legal entity name for formal deletion correspondence. */
  readonly legalEntityName?: string;
  /** Primary source and verification date for complianceEmail. */
  readonly complianceSource?: string;
  /**
   * Optional shared-portal / sister-brand note shown in the Review modal.
   * Informational only — sharing a portal shows a shared entry point, not proof
   * that one request suppresses every listed brand without broker confirmation.
   */
  readonly sharedPortalFamily?: SharedPortalFamily;
  readonly method: RemovalMethod;
  readonly searchUrl: string;
  readonly optOutUrl: string;
  /** Honest live search capability classification shown in CLI/Web UI. */
  readonly searchCapability?: SearchCapability;
  /** Human-readable explanation of current search status or blocker. */
  readonly searchCapabilityReason?: string;
  /** Honest opt-out automation capability classification. */
  readonly optOutCapability?: OptOutCapability;
  /** Human-readable explanation of opt-out flow / manual steps required. */
  readonly optOutCapabilityReason?: string;
  /** Optional helper returning the exact search URL/transport/values sent for request transparency. */
  describeSearchRequest?(minimalProfile: Partial<PiiProfile>): SearchRequestDescription;
  /** Full field set required to actually submit a removal request. */
  readonly requiredFields: readonly PiiField[];
  /**
   * Minimal field set sent on the initial search request — must be a subset
   * of requiredFields and should be as small as the broker's search
   * mechanism allows (e.g. name + city, not full street address).
   * Adapters without a public search mechanism (e.g. login-gated,
   * email-only) may omit this and must document why in their docstring.
   */
  readonly searchFields?: readonly PiiField[];
  /** The states that a search without an address covers. Omit this if it covers every state. */
  readonly statesSearchedWithoutAddress?: ReadonlySet<string>;

  /**
   * Search the broker using ONLY the fields in searchFields, and return the
   * broker's own publicly-displayed candidate records verbatim (redacted or
   * partial fields from the broker are fine — do not fabricate fields the
   * broker didn't actually show). Returns an empty array if no results.
   *
   * NOTE: this does not have to be a web-form/API search. An email-based
   * adapter can equally implement search() as a minimal-PII "do you have a
   * record for X?" inquiry email, awaiting/parsing a reply, before ever
   * emailing the fuller PII needed for an actual removal request. The gate
   * in engine.ts (runRemoval) applies identically regardless of method —
   * "email" as a RemovalMethod is not an exemption from search-then-confirm,
   * it is just another channel search() and optOut() can use.
   */
  search?(page: Page, minimalProfile: Partial<PiiProfile>): Promise<SearchCandidate[]>;

  /**
   * Submit the opt-out/removal request for ONE confirmed-matching candidate.
   * Callers (engine.ts) only invoke this after scoreCandidate() has cleared
   * MATCH_CONFIDENCE_THRESHOLD for the given candidate — adapters may assume
   * that precondition holds when optOut() is called by the engine, but
   * should still not be called directly by adapter-external code without it.
   */
  optOut(
    page: Page,
    profile: Partial<PiiProfile>,
    candidate?: SearchCandidate,
  ): Promise<RemovalResult>;

  /**
   * OPTIONAL. Like search(), but permitted to use a genuine paywall-bypass
   * technique (e.g. a discovered free path around a broker's paid-report
   * gate) rather than only the broker's free-tier search UI.
   *
   * POLICY (user decision, 2026-09-10): Abrogare distinguishes anti-bot
   * evasion (always allowed — see METHOD_PRIORITY docstring) from genuine
   * PAYMENT paywall bypass (opt-in ONLY, off by default). A payment
   * paywall gates the broker's own paid product/service, not just
   * automation — circumventing it is a different category of action from
   * defeating a bot-detection widget, and carries real legal exposure the
   * user must consciously accept via RunRemovalOptions.allowPaywallBypass.
   *
   * runRemoval() only calls this when the caller has explicitly set
   * allowPaywallBypass:true AND search() itself found no confirmed match —
   * it is a fallback, never the first search attempt. Implement this ONLY
   * when a real, verified, free technique exists (e.g. a genuinely public
   * API endpoint, a cache, a legitimately non-paywalled data path) — never
   * as a placeholder "try harder" stub, and never by simulating a purchase
   * or exploiting an access-control flaw. Most brokers will not implement
   * this at all (see checkpeople.ts, where no such technique was found).
   */
  paywallSearch?(page: Page, minimalProfile: Partial<PiiProfile>): Promise<SearchCandidate[]>;
}
