import type { BrokerAdapter, RemovalResult } from "../brokers/types.js";
import type { MatchScoreResult, SearchCandidate } from "../brokers/matching.js";
import { scoreCandidate } from "../brokers/matching.js";
import type { PiiField, PiiProfile } from "../pii.js";
import { isBrokerExcluded } from "../people/catalog-commands.js";
import type { Household, PersonRecord } from "../people/types.js";
import { emailRequestVersion, personToPiiProfile } from "../people/person-commands.js";
import { NoSentFolderError } from "../email/imap-transport.js";
import { isEmailRequestDone } from "../email/reply-attribution.js";
import type { SmtpMessage } from "../email/smtp-transport.js";
import type { EngineDatabase } from "./database.js";
import type { EngineJobHandlers } from "./job-runner.js";
import type {
  BrokerLifecycleRecord,
  BrokerStageUpdate,
  EmailSendClaim,
  EmailSendRef,
  EngineJobRecord,
  EngineJobType,
  OpenEmailSend,
} from "./types.js";
import { sanitizeEngineCode } from "./crypto.js";
import { getRegistrableDomain } from "../verification/confirmation-link.js";

export type RemovalChannelChoice = "web_opt_out" | "email_opt_out" | "manual_guided";

export type PipelineApprovalPolicy = "require_approval" | "auto";

export interface MinimalDisclosureSummary {
  fieldsRequired: readonly PiiField[];
  fieldsWithheld: readonly PiiField[];
  strictAntiEnrichment: true;
}

export interface ChannelRouteDecision {
  brokerId: string;
  brokerName: string;
  primaryChannel: RemovalChannelChoice;
  fallbackChannel: RemovalChannelChoice | null;
  reason: string;
  complianceEmail?: string;
  optOutUrl: string;
  minimalDisclosure: MinimalDisclosureSummary;
}

export interface BrokerPipelinePlanEntry extends ChannelRouteDecision {
  searchable: boolean;
  currentStage: BrokerLifecycleRecord["stage"];
  activeListingCount: number;
  totalListingsSeen: number;
  daysInStage: number;
  slaDueAt?: string;
  slaDaysRemaining?: number;
}

export interface PersonPipelinePlan {
  personId: string;
  generatedAt: string;
  summary: {
    totalBrokers: number;
    webAutomatedCount: number;
    emailFallbackCount: number;
    manualGuidedCount: number;
    activeMatchesTotal: number;
  };
  brokers: BrokerPipelinePlanEntry[];
}

export interface SelectChannelOptions {
  /** Whether a local self-hosted CAPTCHA/Turnstile solver is configured and enabled. */
  hasLocalCaptchaSolver?: boolean;
  /** Whether household email (SMTP or manual mailto draft) can be used for compliance email removal. */
  emailAvailable?: boolean;
}

const ALL_VAULT_PII_FIELDS: readonly PiiField[] = [
  "firstName",
  "lastName",
  "middleName",
  "dateOfBirth",
  "emails",
  "phones",
  "addresses",
  "relatives",
  "formerNames",
];

/**
 * Trusted third-party DSAR/privacy compliance portals frequently used by data
 * brokers for confirmation links.
 */
const TRUSTED_PRIVACY_PORTAL_HOSTS: readonly string[] = [
  "onetrust.com",
  "trustarc.com",
  "transcend.io",
  "ketch.com",
  "osano.com",
  "bigid.com",
  "securiti.ai",
  "datagrail.io",
  "privacyportal.onetrust.com",
];

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower === "::1" ||
    lower === "0:0:0:0:0:0:0:1" ||
    lower.startsWith("fe80:") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.includes(":")
  ) {
    return true;
  }
  if (IPV4_RE.test(lower)) {
    // Reject ALL IP literals (including loopback, RFC1918, link-local, metadata 169.254.169.254)
    return true;
  }
  return false;
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
  const cleanHost = hostname.toLowerCase().replace(/^www\./, "");
  const cleanDomain = domain.toLowerCase().replace(/^www\./, "");
  if (!cleanHost || !cleanDomain) return false;
  return cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`);
}

export interface ConfirmationUrlValidationResult {
  valid: boolean;
  normalizedUrl?: string;
  reason?: string;
}

/**
 * Strict SSRF & phishing defense for broker opt-out confirmation links
 * extracted from inbound emails (Spec 023 AC-4 / DISA ASD STIG V-222610).
 *
 * Enforces:
 * 1. `https:` scheme only (blocks `http:`, `file:`, `javascript:`, `data:`)
 * 2. Zero embedded credentials (`user:pass@host`)
 * 3. Rejects all IP literals, localhost, `.local`, `.internal`, and IPv6
 * 4. Host MUST match the broker's own registrable domain (`optOutUrl` or `searchUrl`)
 *    OR an explicit allowlisted third-party privacy compliance portal.
 */
export function validateBrokerConfirmationUrl(
  rawUrl: string,
  brokerOptOutUrl?: string,
  brokerSearchUrl?: string,
): ConfirmationUrlValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: "CONFIRM_LINK_INVALID_URL" };
  }

  if (parsed.protocol !== "https:") {
    return { valid: false, reason: "CONFIRM_LINK_NON_HTTPS" };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, reason: "CONFIRM_LINK_CREDENTIALS_FORBIDDEN" };
  }
  if (!parsed.hostname || isPrivateOrLoopbackHost(parsed.hostname)) {
    return { valid: false, reason: "CONFIRM_LINK_PRIVATE_OR_IP_HOST" };
  }

  const allowedDomains = new Set<string>(TRUSTED_PRIVACY_PORTAL_HOSTS);
  for (const brokerUrl of [brokerOptOutUrl, brokerSearchUrl]) {
    if (!brokerUrl) continue;
    try {
      const u = new URL(brokerUrl);
      if (u.hostname && !isPrivateOrLoopbackHost(u.hostname)) {
        const reg = getRegistrableDomain(u.hostname);
        if (reg) allowedDomains.add(reg);
      }
    } catch {
      // Ignore malformed broker metadata URLs
    }
  }

  // Reject targets that collapse to an empty/bare public suffix (e.g. "ac.uk")
  const targetReg = getRegistrableDomain(parsed.hostname);
  if (!targetReg) {
    return { valid: false, reason: "CONFIRM_LINK_UNTRUSTED_HOST" };
  }

  for (const domain of allowedDomains) {
    if (hostMatchesDomain(parsed.hostname, domain)) {
      return { valid: true, normalizedUrl: parsed.toString() };
    }
  }

  return { valid: false, reason: "CONFIRM_LINK_UNTRUSTED_HOST" };
}

/**
 * Computes the strict minimal-PII disclosure summary for a broker adapter
 * (Spec 023 AC-2 / Requirement #8).
 */
export function computeMinimalDisclosure(
  requiredFields: readonly PiiField[],
): MinimalDisclosureSummary {
  const requiredSet = new Set<PiiField>(requiredFields);
  const fieldsRequired = ALL_VAULT_PII_FIELDS.filter((f) => requiredSet.has(f));
  const fieldsWithheld = ALL_VAULT_PII_FIELDS.filter((f) => !requiredSet.has(f));
  return {
    fieldsRequired,
    fieldsWithheld,
    strictAntiEnrichment: true,
  };
}

/**
 * Builds a strictly minimized removal profile containing ONLY the fields
 * required by the broker adapter AND already observed in the listing (plus
 * the user's reply-to contact email). Never volunteers unobserved vault PII.
 */
export function buildMinimizedRemovalProfile(
  fullProfile: PiiProfile,
  adapter: Pick<BrokerAdapter, "requiredFields">,
  observedCandidate?: SearchCandidate,
  replyEmail?: string,
): Partial<PiiProfile> {
  const allowed = new Set<PiiField>(adapter.requiredFields);
  const out: Partial<PiiProfile> = {};

  if (allowed.has("firstName")) {
    out.firstName = fullProfile.firstName;
  }
  if (allowed.has("lastName")) {
    out.lastName = fullProfile.lastName;
  }
  if (allowed.has("emails")) {
    const contact = replyEmail?.trim() || fullProfile.emails[0];
    if (contact) out.emails = [contact];
  }
  if (allowed.has("addresses") && observedCandidate) {
    // Only echo location ALREADY observed on the broker's listing — never volunteer unexposed street/ZIP!
    if (
      observedCandidate.observedStreet ||
      observedCandidate.observedCity ||
      observedCandidate.observedState ||
      observedCandidate.observedZip
    ) {
      out.addresses = [
        {
          street: observedCandidate.observedStreet ?? "",
          city: observedCandidate.observedCity ?? "",
          state: observedCandidate.observedState ?? "",
          zip: observedCandidate.observedZip ?? "",
          country: "US",
        },
      ];
    }
  }
  if (allowed.has("phones") && observedCandidate?.observedPhone) {
    out.phones = [observedCandidate.observedPhone];
  }
  // Never volunteer dateOfBirth, middleName, relatives, or formerNames unless explicitly observed AND required
  return out;
}

/**
 * Deterministic Smart Channel Router (Spec 023 AC-2 — Requirements #3 & #4):
 *   1. `web_opt_out` first whenever automated web removal is supported
 *      (or local CAPTCHA/Turnstile solver is available for `manual_captcha`)
 *   2. `email_opt_out` otherwise whenever a verified `complianceEmail` exists
 *   3. `manual_guided` only when neither web nor email removal is possible
 */
export function selectRemovalChannel(
  adapter: Pick<
    BrokerAdapter,
    "brokerId" | "brokerName" | "optOutCapability" | "complianceEmail" | "optOutUrl" | "requiredFields"
  >,
  opts: SelectChannelOptions = {},
): ChannelRouteDecision {
  const emailEnabled = opts.emailAvailable !== false;
  const hasComplianceEmail = Boolean(adapter.complianceEmail?.trim()) && emailEnabled;
  const minimalDisclosure = computeMinimalDisclosure(adapter.requiredFields);

  const canAutoWeb =
    adapter.optOutCapability === "automated" ||
    (adapter.optOutCapability === "manual_captcha" && Boolean(opts.hasLocalCaptchaSolver));

  if (canAutoWeb) {
    return {
      brokerId: adapter.brokerId,
      brokerName: adapter.brokerName,
      primaryChannel: "web_opt_out",
      fallbackChannel: hasComplianceEmail ? "email_opt_out" : "manual_guided",
      reason:
        adapter.optOutCapability === "automated"
          ? "Automated web opt-out supported; falls back to compliance email if blocked."
          : "Local CAPTCHA/Turnstile solver available for web opt-out; falls back to compliance email if blocked.",
      ...(adapter.complianceEmail ? { complianceEmail: adapter.complianceEmail } : {}),
      optOutUrl: adapter.optOutUrl,
      minimalDisclosure,
    };
  }

  if (hasComplianceEmail) {
    return {
      brokerId: adapter.brokerId,
      brokerName: adapter.brokerName,
      primaryChannel: "email_opt_out",
      fallbackChannel: "manual_guided",
      reason: `Web opt-out requires manual interaction (${adapter.optOutCapability}); routing to verified compliance email (${adapter.complianceEmail}).`,
      complianceEmail: adapter.complianceEmail,
      optOutUrl: adapter.optOutUrl,
      minimalDisclosure,
    };
  }

  const hasBrokerComplianceEmail = Boolean(adapter.complianceEmail?.trim());
  return {
    brokerId: adapter.brokerId,
    brokerName: adapter.brokerName,
    primaryChannel: "manual_guided",
    fallbackChannel: null,
    reason: hasBrokerComplianceEmail
      ? `Web opt-out requires manual interaction (${adapter.optOutCapability}) and SMTP is not configured for automated compliance email (${adapter.complianceEmail}); configure SMTP or use guided removal.`
      : `Neither automated web opt-out nor compliance email is available (${adapter.optOutCapability}); requires guided browser opt-out.`,
    ...(hasBrokerComplianceEmail ? { complianceEmail: adapter.complianceEmail } : {}),
    optOutUrl: adapter.optOutUrl,
    minimalDisclosure,
  };
}

/**
 * Generates a transparent, zero-side-effect pipeline plan for every registered
 * Tier A broker for a given household member (powers `GET /api/people/:id/pipeline/plan`).
 */
export function buildPipelinePlanForPerson(
  person: PersonRecord,
  adapters: readonly BrokerAdapter[],
  lifecycles: readonly BrokerLifecycleRecord[],
  opts: SelectChannelOptions & { now?: Date } = {},
): PersonPipelinePlan {
  const now = opts.now ?? new Date();
  const lifecycleByBroker = new Map(lifecycles.map((l) => [l.brokerId, l]));
  let webAutomatedCount = 0;
  let emailFallbackCount = 0;
  let manualGuidedCount = 0;
  let activeMatchesTotal = 0;

  const brokers: BrokerPipelinePlanEntry[] = adapters.map((adapter) => {
    const decision = selectRemovalChannel(adapter, opts);
    if (decision.primaryChannel === "web_opt_out") webAutomatedCount += 1;
    else if (decision.primaryChannel === "email_opt_out") emailFallbackCount += 1;
    else manualGuidedCount += 1;

    const lc = lifecycleByBroker.get(adapter.brokerId);
    const activeListingCount = lc?.activeListingCount ?? 0;
    activeMatchesTotal += activeListingCount;

    return {
      ...decision,
      searchable:
        adapter.searchCapability === "working" ||
        adapter.searchCapability === "requires_flaresolverr" ||
        adapter.searchCapability === "requires_turnstile_solver",
      currentStage: lc?.stage ?? "unscanned",
      activeListingCount,
      totalListingsSeen: lc?.totalListingsSeen ?? 0,
      daysInStage: lc?.daysInStage ?? 0,
      ...(lc?.slaDueAt ? { slaDueAt: lc.slaDueAt } : {}),
      ...(typeof lc?.slaDaysRemaining === "number" ? { slaDaysRemaining: lc.slaDaysRemaining } : {}),
    };
  });

  return {
    personId: person.id,
    generatedAt: now.toISOString(),
    summary: {
      totalBrokers: brokers.length,
      webAutomatedCount,
      emailFallbackCount,
      manualGuidedCount,
      activeMatchesTotal,
    },
    brokers,
  };
}

export interface SlaSweepOptions {
  now?: Date;
  approvalPolicy?: PipelineApprovalPolicy;
  imapConfigured?: boolean;
  /** Days after email send before queueing follow-up #1 (default 15). */
  followUp1Days?: number;
  /** Days after action before queueing re-search verification (default 14). */
  verifyAfterDays?: number;
}

export interface SlaSweepResult {
  evaluatedAt: string;
  enqueued: Array<{
    jobId: string;
    jobType: EngineJobType;
    personId: string;
    brokerId: string;
    deduplicated: boolean;
  }>;
  skipped: number;
}

const DAY_MS = 86_400_000;

/**
 * Whether the reminder or final notice that is due was already sent for this request.
 * A final notice belongs to one deadline, so one from before `dueAt` does not count.
 */
function isFollowUpSent(
  db: EngineDatabase,
  request: { personId: string; brokerId: string; ref: string },
  kind: "follow_up_1" | "final_notice",
  dueAt?: string,
): boolean {
  const letters = db.listSentLetters(request.personId, request.brokerId, request.ref);
  if (kind === "follow_up_1") return letters.some((m) => m.kind === "follow_up" || m.kind === "final_notice");
  return (
    dueAt !== undefined &&
    letters.some((m) => m.kind === "final_notice" && Date.parse(m.createdAt) >= Date.parse(dueAt))
  );
}

/**
 * Deterministic SLA Follow-Up, Confirmation-Link, IMAP Poll, and Re-Search
 * Verification Scheduler (Spec 023 AC-4 & AC-5).
 *
 * Idempotent via keyed deduplication keys in SQLite `jobs`.
 */
export function evaluateSlaAndVerificationJobs(
  db: EngineDatabase,
  household: Household,
  opts: SlaSweepOptions = {},
): SlaSweepResult {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const approvalPolicy: PipelineApprovalPolicy = opts.approvalPolicy ?? "require_approval";
  const requireApprovalForEmail = approvalPolicy === "require_approval";
  const followUp1Ms = (opts.followUp1Days ?? 15) * DAY_MS;
  const verifyAfterMs = (opts.verifyAfterDays ?? 14) * DAY_MS;
  const dayBucket = nowIso.slice(0, 10);

  const enqueued: SlaSweepResult["enqueued"] = [];
  let skipped = 0;
  let anyPendingEmailResponse = false;

  for (const person of household.people) {
    const lifecycles = [...db.listBrokerLifecyclesForPerson(person.id, now).values()];
    for (const lc of lifecycles) {
      if (isBrokerExcluded(household, lc.brokerId)) {
        skipped += 1;
        continue;
      }

      if (
        lc.stage === "awaiting_broker_response" ||
        lc.stage === "email_sent" ||
        lc.stage === "awaiting_confirmation_link"
      ) {
        anyPendingEmailResponse = true;
      }

      // A follow-up is about one open request, and is only sent while that request stays as it is now.
      const request = person.brokerRunHistory[lc.brokerId]?.emailRequest;
      const openRequest = request && !isEmailRequestDone(request) ? request : undefined;
      const requestVersion = emailRequestVersion(openRequest);
      // A reply that arrives during a final notice keeps the stage, so the stage alone cannot tell.
      const isSent = (kind: "follow_up_1" | "final_notice", dueAt?: string) =>
        openRequest !== undefined &&
        isFollowUpSent(db, { personId: person.id, brokerId: lc.brokerId, ref: openRequest.ref }, kind, dueAt);

      // 1. Overdue SLA -> Final Notice + Escalation
      if (
        openRequest &&
        (lc.stage === "awaiting_broker_response" || lc.stage === "email_sent") &&
        lc.slaDueAt &&
        Date.parse(lc.slaDueAt) <= nowMs &&
        !isSent("final_notice", lc.slaDueAt)
      ) {
        const res = db.enqueueJob({
          personId: person.id,
          brokerId: lc.brokerId,
          jobType: "email_follow_up",
          status: requireApprovalForEmail ? "awaiting_approval" : "queued",
          priority: 15,
          runAfter: nowIso,
          dedupeKey: `final_notice:${person.id}:${lc.brokerId}:${lc.slaDueAt.slice(0, 10)}:${requestVersion}`,
          payload: { kind: "final_notice", slaDueAt: lc.slaDueAt, requestVersion, fromSweep: true },
        });
        enqueued.push({
          jobId: res.id,
          jobType: "email_follow_up",
          personId: person.id,
          brokerId: lc.brokerId,
          deduplicated: res.deduplicated,
        });
        continue;
      }

      // 2. Day 15+ no reply -> Follow-Up #1
      if (
        openRequest &&
        (lc.stage === "awaiting_broker_response" || lc.stage === "email_sent") &&
        lc.lastActionAt &&
        nowMs - Date.parse(lc.lastActionAt) >= followUp1Ms
      ) {
        if (!isSent("follow_up_1")) {
          const res = db.enqueueJob({
            personId: person.id,
            brokerId: lc.brokerId,
            jobType: "email_follow_up",
            status: requireApprovalForEmail ? "awaiting_approval" : "queued",
            priority: 25,
            runAfter: nowIso,
            dedupeKey: `follow_up_1:${person.id}:${lc.brokerId}:${requestVersion}`,
            payload: { kind: "follow_up_1", requestVersion, fromSweep: true },
          });
          enqueued.push({
            jobId: res.id,
            jobType: "email_follow_up",
            personId: person.id,
            brokerId: lc.brokerId,
            deduplicated: res.deduplicated,
          });
        }
      }

      // 3. Verification re-search due (nextCheckAt expired ONLY on monitoring/waiting stages,
      // OR >= 14d since submission without re-search)
      const isMonitoringOrWaitingStage =
        lc.stage === "verified_gone" ||
        lc.stage === "awaiting_broker_response" ||
        lc.stage === "email_sent";
      const nextCheckDue =
        isMonitoringOrWaitingStage && lc.nextCheckAt ? Date.parse(lc.nextCheckAt) <= nowMs : false;
      const postActionVerifyDue =
        (lc.stage === "awaiting_broker_response" || lc.stage === "email_sent") &&
        Boolean(lc.lastActionAt) &&
        nowMs - Date.parse(lc.lastActionAt!) >= verifyAfterMs &&
        (!lc.lastSearchAt || Date.parse(lc.lastSearchAt) < Date.parse(lc.lastActionAt!));

      if (nextCheckDue || postActionVerifyDue) {
        const res = db.enqueueJob({
          personId: person.id,
          brokerId: lc.brokerId,
          jobType: "verify_removal",
          status: "queued",
          priority: 30,
          runAfter: nowIso,
          dedupeKey: `verify:${person.id}:${lc.brokerId}:${dayBucket}`,
          payload: { reason: nextCheckDue ? "scheduled_recheck" : "post_action_verify" },
        });
        enqueued.push({
          jobId: res.id,
          jobType: "verify_removal",
          personId: person.id,
          brokerId: lc.brokerId,
          deduplicated: res.deduplicated,
        });
      }
    }
  }

  // 4. Autonomous IMAP sync when configured and any broker is awaiting reply/confirmation
  if (opts.imapConfigured && anyPendingEmailResponse && household.people[0]) {
    const res = db.enqueueJob({
      personId: household.people[0].id,
      brokerId: "system_imap",
      jobType: "imap_sync",
      status: "queued",
      priority: 20,
      runAfter: nowIso,
      dedupeKey: `imap_sync:${dayBucket}:${nowIso.slice(11, 13)}`,
    });
    enqueued.push({
      jobId: res.id,
      jobType: "imap_sync",
      personId: household.people[0].id,
      brokerId: "system_imap",
      deduplicated: res.deduplicated,
    });
  }

  return { evaluatedAt: nowIso, enqueued, skipped };
}

/** A broker reply that was saved to the vault and still needs its next step. */
export interface PipelineReply {
  personId: string;
  brokerId: string;
  referenceId?: string;
  messageId?: string;
  subject: string;
  body: string;
  sender: string;
  classification: "confirmed" | "click_link" | "need_info" | "refused" | "bounced" | "unknown";
  confirmationUrl?: string;
  receivedAt?: string;
}

/** A letter that a job has claimed, so no one else can write to this broker for this member. */
export interface ClaimedEmail {
  send: EmailSendClaim;
  /** The broker stage to record together with the sent letter. */
  stageUpdate: (sent: { sentAt: string; slaDueAt: string }) => BrokerStageUpdate;
}

type SentLetterMessage = SmtpMessage & { messageId: string };

const SENT_COPY_CODES = {
  saved: "SENT_COPY_SAVED",
  already_there: "SENT_COPY_ALREADY_THERE",
  no_mailbox: "IMAP_NOT_CONFIGURED",
} as const;

export interface AutonomousJobDeps {
  db: EngineDatabase;
  getHousehold: () => Promise<Household>;
  getAdapter: (brokerId: string) => BrokerAdapter | undefined;
  /** Runs live search for a person+broker and returns raw SearchCandidates. */
  executeSearch: (
    person: PersonRecord,
    household: Household,
    adapter: BrokerAdapter,
    signal: AbortSignal,
  ) => Promise<SearchCandidate[]>;
  /** Executes automated web opt-out with strictly minimized profile. */
  executeWebOptOut: (
    person: PersonRecord,
    household: Household,
    adapter: BrokerAdapter,
    minimalProfile: Partial<PiiProfile>,
    candidate: SearchCandidate,
    signal: AbortSignal,
  ) => Promise<RemovalResult>;
  /** Sends and records the first letter for a confirmed listing. */
  executeEmailOptOut: (
    person: PersonRecord,
    household: Household,
    adapter: BrokerAdapter,
    candidate: SearchCandidate,
    claimed: ClaimedEmail,
    signal: AbortSignal,
  ) => Promise<{ sentAt: string }>;
  /** Sends and records follow-up #1 or the final notice. */
  executeEmailFollowUp: (
    person: PersonRecord,
    household: Household,
    adapter: BrokerAdapter,
    kind: "follow_up_1" | "final_notice",
    claimed: ClaimedEmail,
    signal: AbortSignal,
  ) => Promise<{ sentAt: string }>;
  /** Records a letter that the mail server accepted but that was not recorded yet. Sends nothing. */
  settleEmailSend: (send: OpenEmailSend) => Promise<void>;
  /** Whether a mailbox is set up, so that an unconfirmed letter can be looked up again later. */
  hasMailbox?: (household: Household) => boolean;
  /** Records an unconfirmed letter as sent if it is in the Sent folder. Returns whether it did. */
  recordIfInSentFolder?: (send: OpenEmailSend, signal: AbortSignal) => Promise<boolean>;
  /**
   * Saves a sent letter in the Sent folder. `no_mailbox` means that no mailbox is set up any more.
   * It must stop when `signal` aborts, because the job then runs again after the next unlock.
   */
  saveSentCopy?: (message: SentLetterMessage, signal: AbortSignal) => Promise<keyof typeof SENT_COPY_CODES>;
  /**
   * Checks each mailbox and yields every new reply right after it is saved. A saved reply
   * is not found again, so it must be handled before a later check can fail.
   */
  executeImapSync?: (
    household: Household,
    signal: AbortSignal,
  ) => AsyncIterable<PipelineReply>;
  /** Visits an already-validated HTTPS broker confirmation URL safely. */
  executeConfirmLink?: (
    person: PersonRecord,
    validatedUrl: string,
    adapter: BrokerAdapter,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; httpStatus?: number; summaryCode?: string }>;
  /** Lightweight zero-PII health probe for broker search/opt-out reachability. */
  executeHealthProbe?: (
    adapter: BrokerAdapter,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; statusCode?: number }>;
  /** Channel selection capabilities (local solver, email readiness). */
  channelOptions?: () => SelectChannelOptions;
  /** Default approval policy for follow-on queued actions. */
  approvalPolicy?: () => PipelineApprovalPolicy;
  now?: () => Date;
  /** Minimum match score to auto-route a discovered listing into removal (default 0.6). */
  autoRouteMinScore?: number;
}

function makeRetryableError(code: string, message: string): Error & { errorCode: string; retryable: true } {
  return Object.assign(new Error(message), { errorCode: code, retryable: true as const });
}

function makeNonRetryableError(code: string, message: string): Error & { errorCode: string; retryable: false } {
  const err = new Error(message) as Error & { errorCode: string; retryable: false };
  err.errorCode = sanitizeEngineCode(code, "JOB_EXECUTION_ERROR");
  err.retryable = false;
  return err;
}

/** For a search that did not finish. The job runs again, and the saved stage stays as it is. */
export function makeInconclusiveSearchError(
  cause?: unknown,
): Error & { errorCode: string; retryable: true } {
  return Object.assign(
    new Error("The search did not finish, so it does not show whether a listing exists.", { cause }),
    { errorCode: "SEARCH_INCONCLUSIVE", retryable: true as const },
  );
}

function assertBrokerNotExcluded(household: Household, brokerId: string): void {
  if (isBrokerExcluded(household, brokerId)) {
    throw makeNonRetryableError("BROKER_EXCLUDED", "The user excluded this broker.");
  }
}

/**
 * Returns the person a job is for. Throws if the person was deleted or the broker was excluded.
 * Slow steps call this again with a fresh household just before they contact the broker.
 */
export function requireJobPerson(
  household: Household,
  target: { personId: string; brokerId: string },
): PersonRecord {
  const person = household.people.find((entry) => entry.id === target.personId);
  if (!person) {
    throw makeNonRetryableError("TARGET_NOT_FOUND", "The person was not found.");
  }
  assertBrokerNotExcluded(household, target.brokerId);
  return person;
}

/** Whether `requireJobPerson()` stopped the job, so the broker was not contacted. */
function isTargetGone(err: unknown): boolean {
  const code = (err as { errorCode?: unknown } | undefined)?.errorCode;
  return code === "BROKER_EXCLUDED" || code === "TARGET_NOT_FOUND";
}

function pickTopActiveListing(
  db: EngineDatabase,
  personId: string,
  brokerId: string,
  candidateId?: string,
) {
  const active = db
    .listObservedListings(personId, brokerId, { status: "active" })
    .sort((a, b) => b.score - a.score);
  if (candidateId) {
    const exact = active.find((l) => l.candidateId === candidateId);
    if (exact) return exact;
  }
  return active[0];
}

/**
 * Wires ALL 8 `EngineJobType` handlers into a single cohesive autonomous state
 * machine backed by `EngineDatabase` (Spec 023 AC-3, AC-4, AC-5).
 */
export function createAutonomousJobHandlers(deps: AutonomousJobDeps): EngineJobHandlers {
  const now = deps.now ?? (() => new Date());
  const minScore = deps.autoRouteMinScore ?? 0.6;
  const getApprovalPolicy = deps.approvalPolicy ?? (() => "require_approval");
  const getChannelOptions = deps.channelOptions ?? (() => ({ emailAvailable: true }));

  const scoreAll = (
    candidates: SearchCandidate[],
    person: PersonRecord,
    household: Household,
    brokerId: string,
  ): MatchScoreResult[] => {
    const profile = personToPiiProfile(person, household);
    return candidates.map((c) =>
      scoreCandidate(c, profile, {
        brokerId,
        dismissedCandidates: person.dismissedCandidates,
      }),
    );
  };

  const verifyAfter = (sentAt: string) => new Date(Date.parse(sentAt) + 14 * DAY_MS).toISOString();

  async function loadTarget(job: EngineJobRecord) {
    const household = await deps.getHousehold();
    const adapter = deps.getAdapter(job.brokerId);
    if (!adapter) {
      throw makeNonRetryableError("TARGET_NOT_FOUND", "Broker adapter not found.");
    }
    return { household, person: requireJobPerson(household, job), adapter };
  }

  /** Searches the job's broker. If the vault cannot be read, the search counts as not finished. */
  async function searchTarget(job: EngineJobRecord, signal: AbortSignal) {
    const { household, person, adapter } = await loadTarget(job).catch((err: unknown) => {
      throw isTargetGone(err) ? err : makeInconclusiveSearchError(err);
    });
    const candidates = await deps.executeSearch(person, household, adapter, signal);
    return { person, adapter, scored: scoreAll(candidates, person, household, adapter.brokerId) };
  }

  /**
   * Claims the next letter to this broker, then runs `send`. The claim comes before the
   * vault is read, so no other sender can change what `send` checks. A job uses its own ID
   * for the claim, so after a restart it finds its letter instead of sending it again.
   */
  async function withClaimedEmail(
    job: EngineJobRecord,
    signal: AbortSignal,
    steps: {
      send: (send: EmailSendClaim) => Promise<{ summaryCode: string }>;
      onAlreadySent?: (sentAt: string) => void;
    },
  ): Promise<{ summaryCode: string }> {
    const send: EmailSendRef = { id: job.id, personId: job.personId, brokerId: job.brokerId };
    let opened = deps.db.openEmailSend({ ...send, now: now() });
    if (opened.outcome === "blocked" && opened.send.status === "accepted") {
      await deps.settleEmailSend(opened.send);
      opened = deps.db.openEmailSend({ ...send, now: now() });
    } else if (opened.outcome === "blocked" && opened.send.status === "unconfirmed") {
      // Only a letter that was found lets the job go on. If the user cleared the warning during
      // the search, a new claim would work, and the job would send the same letter again.
      if (await deps.recordIfInSentFolder?.(opened.send, signal)) {
        opened = deps.db.openEmailSend({ ...send, now: now() });
      }
    }
    if (opened.outcome === "already_sent") {
      steps.onAlreadySent?.(opened.sentAt);
      return { summaryCode: "EMAIL_ALREADY_SENT" };
    }
    if (opened.outcome === "blocked") {
      if (opened.send.status !== "unconfirmed") {
        throw makeRetryableError("SEND_IN_PROGRESS", "Another letter to this broker is being sent.");
      }
      // A job may only wait for its own letter: clearing the warning cancels that job, while a
      // job that waits for another letter would then send without being asked.
      const canLookAgain = opened.send.id === job.id && deps.hasMailbox?.(await deps.getHousehold());
      throw (canLookAgain ? makeRetryableError : makeNonRetryableError)(
        "SEND_UNCONFIRMED",
        "The last letter may have been sent. The user must decide.",
      );
    }

    const { claim } = opened;
    try {
      return await steps.send(claim);
    } finally {
      // Does nothing once the letter was handed to the mail server.
      if (deps.db.isOpen()) deps.db.cancelEmailSend(claim);
    }
  }

  return {
    async search_broker(job: EngineJobRecord, signal: AbortSignal) {
      const { person, adapter, scored } = await searchTarget(job, signal);
      const observedDate = now();
      const observedAt = observedDate.toISOString();
      const record = deps.db.recordSearchListings(person.id, adapter.brokerId, scored, {
        observedAt,
      });

      const autoRoute = Boolean(job.payload?.autoRoute);
      if (autoRoute && record.activeMatches > 0) {
        const top = pickTopActiveListing(deps.db, person.id, adapter.brokerId);
        if (top && top.score >= minScore) {
          const decision = selectRemovalChannel(adapter, getChannelOptions());
          const policy =
            (job.payload?.approvalPolicy as PipelineApprovalPolicy | undefined) ??
            getApprovalPolicy();
          if (decision.primaryChannel === "web_opt_out") {
            deps.db.enqueueJob({
              personId: person.id,
              brokerId: adapter.brokerId,
              jobType: "web_opt_out",
              status: policy === "require_approval" ? "awaiting_approval" : "queued",
              priority: 20,
              runAfter: observedAt,
              dedupeKey: `web_opt_out:${person.id}:${adapter.brokerId}:${top.candidateId}`,
              payload: { candidateId: top.candidateId, approvalPolicy: policy },
            });
          } else if (decision.primaryChannel === "email_opt_out") {
            deps.db.enqueueJob({
              personId: person.id,
              brokerId: adapter.brokerId,
              jobType: "email_opt_out",
              status: policy === "require_approval" ? "awaiting_approval" : "queued",
              priority: 25,
              runAfter: observedAt,
              dedupeKey: `email_opt_out:${person.id}:${adapter.brokerId}:${top.candidateId}`,
              payload: { candidateId: top.candidateId, approvalPolicy: policy },
            });
          }
        }
      }

      return { summaryCode: record.activeMatches > 0 ? "MATCHES_FOUND" : "CLEAR" };
    },

    async web_opt_out(job: EngineJobRecord, signal: AbortSignal) {
      const { household, person, adapter } = await loadTarget(job);

      const listing = pickTopActiveListing(
        deps.db,
        person.id,
        adapter.brokerId,
        typeof job.payload?.candidateId === "string" ? job.payload.candidateId : undefined,
      );
      if (!listing) {
        throw makeNonRetryableError("NO_CONFIRMED_LISTING", "No active observed listing to opt out.");
      }

      const before = deps.db.getBrokerLifecycle(person.id, adapter.brokerId, now());
      const ts = now().toISOString();
      deps.db.transitionBrokerStage(person.id, adapter.brokerId, {
        stage: "web_submitting",
        optOutChannel: "web",
        eventType: "web_opt_out_attempted",
        summaryCode: "WEB_OPT_OUT_STARTED",
        at: ts,
      });

      const fullProfile = personToPiiProfile(person, household);
      const minimalProfile = buildMinimizedRemovalProfile(
        fullProfile,
        adapter,
        listing.candidate,
      );

      let result: RemovalResult;
      try {
        result = await deps.executeWebOptOut(
          person,
          household,
          adapter,
          minimalProfile,
          listing.candidate,
          signal,
        );
      } catch (err) {
        if (isTargetGone(err)) {
          // Nothing was sent, so the broker goes back to its stage and gets no letter instead. A
          // newer stage stays, for example from a reply that arrived while the browser opened.
          const current = deps.db.getBrokerLifecycle(person.id, adapter.brokerId, now());
          if (before && current?.stage === "web_submitting") {
            deps.db.transitionBrokerStage(person.id, adapter.brokerId, {
              stage: before.stage,
              optOutChannel: before.optOutChannel,
              at: now().toISOString(),
            });
          }
          throw err;
        }
        // Automatic Web -> Email failover on unexpected web automation failure!
        const route = selectRemovalChannel(adapter, getChannelOptions());
        if (route.complianceEmail) {
          const policy =
            (job.payload?.approvalPolicy as PipelineApprovalPolicy | undefined) ??
            getApprovalPolicy();
          deps.db.transitionBrokerStage(person.id, adapter.brokerId, {
            stage: "opt_out_queued",
            optOutChannel: "email",
            lastErrorCode: "WEB_OPT_OUT_FAILED",
            eventType: "web_opt_out_failed",
            summaryCode: "WEB_TO_EMAIL_FALLBACK",
            at: now().toISOString(),
          });
          deps.db.enqueueJob({
            personId: person.id,
            brokerId: adapter.brokerId,
            jobType: "email_opt_out",
            status: policy === "require_approval" ? "awaiting_approval" : "queued",
            priority: 20,
            runAfter: now().toISOString(),
            dedupeKey: `email_fallback:${person.id}:${adapter.brokerId}:${listing.candidateId}`,
            payload: {
              candidateId: listing.candidateId,
              fallbackFrom: "web_opt_out",
              approvalPolicy: policy,
            },
          });
          return { summaryCode: "WEB_TO_EMAIL_FALLBACK" };
        }
        throw err;
      }

      const doneAt = now();
      const doneIso = doneAt.toISOString();

      if (result.status === "submitted") {
        const nextCheckAt = new Date(doneAt.getTime() + 14 * DAY_MS).toISOString();
        const slaDueAt = new Date(doneAt.getTime() + 30 * DAY_MS).toISOString();
        deps.db.markBrokerListingsSubmitted(person.id, adapter.brokerId);
        deps.db.transitionBrokerStage(person.id, adapter.brokerId, {
          stage: "awaiting_broker_response",
          optOutChannel: "web",
          nextCheckAt,
          slaDueAt,
          lastErrorCode: null,
          eventType: "web_opt_out_succeeded",
          summaryCode: "WEB_OPT_OUT_SUBMITTED",
          at: doneIso,
        });
        deps.db.enqueueJob({
          personId: person.id,
          brokerId: adapter.brokerId,
          jobType: "verify_removal",
          priority: 40,
          runAfter: nextCheckAt,
          dedupeKey: `verify_post_web:${person.id}:${adapter.brokerId}:${doneIso.slice(0, 10)}`,
          payload: { source: "web_opt_out" },
        });
        return { summaryCode: "WEB_OPT_OUT_SUBMITTED" };
      }

      // Web opt-out returned requires_manual_verification or failed -> automatic Email failover!
      const route = selectRemovalChannel(adapter, getChannelOptions());
      if (route.complianceEmail) {
        const policy =
          (job.payload?.approvalPolicy as PipelineApprovalPolicy | undefined) ??
          getApprovalPolicy();
        deps.db.transitionBrokerStage(person.id, adapter.brokerId, {
          stage: "opt_out_queued",
          optOutChannel: "email",
          lastErrorCode: "WEB_MANUAL_REQUIRED",
          eventType: "web_opt_out_failed",
          summaryCode: "WEB_TO_EMAIL_FALLBACK",
          at: doneIso,
        });
        deps.db.enqueueJob({
          personId: person.id,
          brokerId: adapter.brokerId,
          jobType: "email_opt_out",
          status: policy === "require_approval" ? "awaiting_approval" : "queued",
          priority: 20,
          runAfter: doneIso,
          dedupeKey: `email_fallback:${person.id}:${adapter.brokerId}:${listing.candidateId}`,
          payload: {
            candidateId: listing.candidateId,
            fallbackFrom: "web_opt_out",
            approvalPolicy: policy,
          },
        });
        return { summaryCode: "WEB_TO_EMAIL_FALLBACK" };
      }

      deps.db.transitionBrokerStage(person.id, adapter.brokerId, {
        stage: "manual_blocked",
        optOutChannel: "manual",
        lastErrorCode: "WEB_MANUAL_REQUIRED",
        eventType: "web_opt_out_failed",
        summaryCode: "MANUAL_VERIFICATION_REQUIRED",
        at: doneIso,
      });
      return { summaryCode: "MANUAL_VERIFICATION_REQUIRED" };
    },

    async email_opt_out(job: EngineJobRecord, signal: AbortSignal) {
      const planVerification = (sentAt: string) =>
        deps.db.enqueueJob({
          personId: job.personId,
          brokerId: job.brokerId,
          jobType: "verify_removal",
          priority: 40,
          runAfter: verifyAfter(sentAt),
          dedupeKey: `verify_post_email:${job.personId}:${job.brokerId}:${sentAt.slice(0, 10)}`,
          payload: { source: "email_opt_out" },
        });

      return withClaimedEmail(job, signal, {
        onAlreadySent: planVerification,
        send: async (send) => {
          const { household, person, adapter } = await loadTarget(job);
          const candidateId = typeof job.payload?.candidateId === "string" ? job.payload.candidateId : undefined;
          const listing = pickTopActiveListing(deps.db, person.id, adapter.brokerId, candidateId);
          // An earlier letter may have covered this listing. Nobody asked this job to write about another one.
          if (!listing || (candidateId && listing.candidateId !== candidateId)) {
            throw makeNonRetryableError("NO_CONFIRMED_LISTING", "No active observed listing for email removal.");
          }

          const summaryCode = "EMAIL_OPT_OUT_SENT";
          const stageUpdate: ClaimedEmail["stageUpdate"] = ({ sentAt, slaDueAt }) => ({
            stage: "awaiting_broker_response",
            optOutChannel: "email",
            slaDueAt,
            nextCheckAt: verifyAfter(sentAt),
            lastErrorCode: null,
            eventType: "email_sent",
            summaryCode,
            at: sentAt,
          });
          const { sentAt } = await deps.executeEmailOptOut(
            person,
            household,
            adapter,
            listing.candidate,
            { send, stageUpdate },
            signal,
          );
          planVerification(sentAt);
          return { summaryCode };
        },
      });
    },

    async email_follow_up(job: EngineJobRecord, signal: AbortSignal) {
      return withClaimedEmail(job, signal, {
        send: async (send) => {
          const { household, person, adapter } = await loadTarget(job);
          const request = person.brokerRunHistory[adapter.brokerId]?.emailRequest;
          if (!request || isEmailRequestDone(request)) return { summaryCode: "FOLLOW_UP_OUTDATED" };
          const version = job.payload?.requestVersion;
          if (version === undefined) {
            // Only older versions queued jobs like this. Nothing shows whether the request changed
            // since then or whether this letter was sent, so the job stops where the user sees it.
            throw makeNonRetryableError("FOLLOW_UP_UNVERIFIED", "An older version queued this follow-up.");
          }
          if (version !== emailRequestVersion(request)) return { summaryCode: "FOLLOW_UP_OUTDATED" };

          const kind = job.payload?.kind === "final_notice" ? "final_notice" : "follow_up_1";
          // The sweep may have queued this job while the same letter was still being saved.
          // A follow-up that the user queued is sent even if it is not the first one.
          const dueAt = typeof job.payload?.slaDueAt === "string" ? job.payload.slaDueAt : undefined;
          const target = { personId: person.id, brokerId: adapter.brokerId, ref: request.ref };
          if (job.payload?.fromSweep === true && isFollowUpSent(deps.db, target, kind, dueAt)) {
            return { summaryCode: "FOLLOW_UP_OUTDATED" };
          }
          const summaryCode = kind === "final_notice" ? "FINAL_NOTICE_SENT" : "FOLLOW_UP_1_SENT";
          const stageUpdate: ClaimedEmail["stageUpdate"] = ({ sentAt, slaDueAt }) => ({
            stage: kind === "final_notice" ? "escalated" : "awaiting_broker_response",
            optOutChannel: "email",
            slaDueAt,
            eventType: kind === "final_notice" ? "escalated" : "follow_up_sent",
            summaryCode,
            at: sentAt,
          });
          await deps.executeEmailFollowUp(person, household, adapter, kind, { send, stageUpdate }, signal);
          return { summaryCode };
        },
      });
    },

    async imap_sync(_job: EngineJobRecord, signal: AbortSignal) {
      if (!deps.executeImapSync) {
        return { summaryCode: "IMAP_NOT_CONFIGURED" };
      }
      const household = await deps.getHousehold();
      const policy = getApprovalPolicy();
      let replyCount = 0;

      for await (const reply of deps.executeImapSync(household, signal)) {
        replyCount += 1;
        const syncedAt = now();
        const syncedIso = syncedAt.toISOString();
        deps.db.recordEmailMessage({
          personId: reply.personId,
          brokerId: reply.brokerId,
          direction: "inbound",
          kind:
            reply.classification === "click_link"
              ? "confirmation_link"
              : reply.classification === "bounced"
                ? "bounce"
                : "reply",
          ...(reply.referenceId ? { referenceId: reply.referenceId } : {}),
          ...(reply.messageId ? { messageId: reply.messageId } : {}),
          classification: reply.classification,
          subject: reply.subject,
          body: reply.body,
          sender: reply.sender,
          createdAt: reply.receivedAt ?? syncedIso,
        });

        if (reply.classification === "confirmed") {
          const nextCheckAt = new Date(syncedAt.getTime() + 30 * DAY_MS).toISOString();
          deps.db.transitionBrokerStage(reply.personId, reply.brokerId, {
            stage: "verified_gone",
            nextCheckAt,
            lastErrorCode: null,
            eventType: "verified_gone",
            summaryCode: "EMAIL_REMOVAL_CONFIRMED",
            at: syncedIso,
          });
        } else if (reply.classification === "click_link") {
          deps.db.transitionBrokerStage(reply.personId, reply.brokerId, {
            stage: "awaiting_confirmation_link",
            eventType: "email_reply_received",
            summaryCode: "CONFIRMATION_LINK_RECEIVED",
            at: syncedIso,
          });
          if (reply.confirmationUrl) {
            const adapter = deps.getAdapter(reply.brokerId);
            const validation = validateBrokerConfirmationUrl(
              reply.confirmationUrl,
              adapter?.optOutUrl,
              adapter?.searchUrl,
            );
            if (validation.valid && validation.normalizedUrl) {
              deps.db.enqueueJob({
                personId: reply.personId,
                brokerId: reply.brokerId,
                jobType: "confirm_link",
                status: policy === "require_approval" ? "awaiting_approval" : "queued",
                priority: 10,
                runAfter: syncedIso,
                dedupeKey: `confirm_link:${reply.personId}:${reply.brokerId}:${validation.normalizedUrl}`,
                payload: { confirmationUrl: validation.normalizedUrl },
              });
            }
          }
        } else if (reply.classification === "refused" || reply.classification === "bounced") {
          deps.db.transitionBrokerStage(reply.personId, reply.brokerId, {
            stage: "escalated",
            lastErrorCode: reply.classification === "bounced" ? "EMAIL_BOUNCED" : "BROKER_REFUSED",
            eventType: "escalated",
            summaryCode: reply.classification === "bounced" ? "EMAIL_BOUNCED" : "BROKER_REFUSED",
            at: syncedIso,
          });
        }
      }

      return { summaryCode: replyCount > 0 ? "IMAP_REPLIES_PROCESSED" : "IMAP_NO_NEW_REPLIES" };
    },

    async confirm_link(job: EngineJobRecord, signal: AbortSignal) {
      const rawUrl = typeof job.payload?.confirmationUrl === "string" ? job.payload.confirmationUrl : "";
      if (!rawUrl) {
        throw makeNonRetryableError("CONFIRM_LINK_MISSING", "Missing confirmation URL.");
      }
      const { person, adapter } = await loadTarget(job);

      // ALWAYS re-validate confirmation URL at execution time (defense-in-depth SSRF barrier!)
      const validation = validateBrokerConfirmationUrl(rawUrl, adapter.optOutUrl, adapter.searchUrl);
      if (!validation.valid || !validation.normalizedUrl) {
        deps.db.transitionBrokerStage(job.personId, job.brokerId, {
          stage: "manual_blocked",
          lastErrorCode: validation.reason ?? "CONFIRM_LINK_UNTRUSTED_HOST",
          eventType: "stage_changed",
          summaryCode: validation.reason ?? "CONFIRM_LINK_UNTRUSTED_HOST",
          at: now().toISOString(),
        });
        throw makeNonRetryableError(
          validation.reason ?? "CONFIRM_LINK_UNTRUSTED_HOST",
          "Blocked untrusted or non-HTTPS confirmation link.",
        );
      }

      if (!deps.executeConfirmLink) {
        throw makeNonRetryableError("CONFIRM_LINK_EXECUTOR_UNAVAILABLE", "No confirmation link executor configured.");
      }

      const outcome = await deps.executeConfirmLink(person, validation.normalizedUrl, adapter, signal);
      const doneAt = now();
      const doneIso = doneAt.toISOString();
      if (!outcome.ok) {
        throw makeNonRetryableError(
          outcome.summaryCode ?? "CONFIRM_LINK_FAILED",
          "Confirmation link did not return a confirmed status.",
        );
      }

      const nextCheckAt = new Date(doneAt.getTime() + 14 * DAY_MS).toISOString();
      deps.db.transitionBrokerStage(job.personId, job.brokerId, {
        stage: "awaiting_broker_response",
        nextCheckAt,
        lastErrorCode: null,
        eventType: "confirmation_link_clicked",
        summaryCode: sanitizeEngineCode(outcome.summaryCode, "CONFIRM_LINK_VERIFIED"),
        at: doneIso,
      });
      deps.db.enqueueJob({
        personId: job.personId,
        brokerId: job.brokerId,
        jobType: "verify_removal",
        priority: 35,
        runAfter: nextCheckAt,
        dedupeKey: `verify_post_confirm:${job.personId}:${job.brokerId}:${doneIso.slice(0, 10)}`,
        payload: { source: "confirm_link" },
      });

      return { summaryCode: "CONFIRM_LINK_VERIFIED" };
    },

    async verify_removal(job: EngineJobRecord, signal: AbortSignal) {
      const { person, adapter, scored } = await searchTarget(job, signal);
      const checkedAt = now();
      const checkedIso = checkedAt.toISOString();

      const recorded = deps.db.recordSearchListings(person.id, adapter.brokerId, scored, {
        observedAt: checkedIso,
      });

      const activeHighConfidence = deps.db
        .listObservedListings(person.id, adapter.brokerId, { status: "active" })
        .filter((l) => l.score >= minScore);

      if (activeHighConfidence.length === 0) {
        const nextCheckAt = new Date(checkedAt.getTime() + 45 * DAY_MS).toISOString();
        deps.db.transitionBrokerStage(person.id, adapter.brokerId, {
          stage: "verified_gone",
          nextCheckAt,
          slaDueAt: null,
          lastErrorCode: null,
          eventType: "verified_gone",
          summaryCode: "VERIFIED_GONE_BY_SEARCH",
          at: checkedIso,
        });
        return { summaryCode: "VERIFIED_GONE_BY_SEARCH" };
      }

      // Listing still present or reappeared! Clear stale nextCheckAt so sweeps do not
      // loop on verify_removal while the re-removal job is queued or awaiting approval.
      const isReappearance = recorded.reappeared > 0;
      deps.db.transitionBrokerStage(person.id, adapter.brokerId, {
        stage: "reappeared",
        nextCheckAt: null,
        eventType: "reappeared",
        summaryCode: isReappearance ? "LISTING_REAPPEARED" : "LISTING_STILL_ACTIVE",
        at: checkedIso,
      });

      const top = activeHighConfidence.sort((a, b) => b.score - a.score)[0]!;
      const route = selectRemovalChannel(adapter, getChannelOptions());
      const policy = getApprovalPolicy();
      const nextJobType: EngineJobType | null =
        route.primaryChannel === "web_opt_out"
          ? "web_opt_out"
          : route.primaryChannel === "email_opt_out"
            ? "email_opt_out"
            : null;
      if (nextJobType) {
        deps.db.enqueueJob({
          personId: person.id,
          brokerId: adapter.brokerId,
          jobType: nextJobType,
          status: policy === "require_approval" ? "awaiting_approval" : "queued",
          priority: 15,
          runAfter: checkedIso,
          dedupeKey: `reoptout:${person.id}:${adapter.brokerId}:${checkedIso.slice(0, 10)}`,
          payload: { candidateId: top.candidateId, reason: "reappeared", approvalPolicy: policy },
        });
      }

      return { summaryCode: isReappearance ? "LISTING_REAPPEARED" : "LISTING_STILL_ACTIVE" };
    },

    async save_sent_copy(job: EngineJobRecord, signal: AbortSignal) {
      const message = job.payload?.message as SentLetterMessage | undefined;
      if (!message?.messageId || !deps.saveSentCopy) {
        throw makeNonRetryableError("SENT_COPY_UNAVAILABLE", "There is no letter to copy, or no way to copy it.");
      }
      try {
        const result = await deps.saveSentCopy(message, signal);
        return { summaryCode: SENT_COPY_CODES[result] };
      } catch (err) {
        throw err instanceof NoSentFolderError
          ? makeNonRetryableError("NO_SENT_FOLDER", err.message)
          : makeRetryableError("SENT_COPY_FAILED", "The letter could not be saved in the Sent folder.");
      }
    },

    async health_probe(job: EngineJobRecord, signal: AbortSignal) {
      const adapter = deps.getAdapter(job.brokerId);
      if (!adapter) {
        throw makeNonRetryableError("TARGET_NOT_FOUND", "Broker adapter not found.");
      }
      if (!deps.executeHealthProbe) {
        return { summaryCode: "HEALTH_PROBE_SKIPPED" };
      }
      assertBrokerNotExcluded(await deps.getHousehold(), job.brokerId);
      const res = await deps.executeHealthProbe(adapter, signal);
      return { summaryCode: res.ok ? "HEALTH_OK" : "HEALTH_DEGRADED" };
    },
  };
}
