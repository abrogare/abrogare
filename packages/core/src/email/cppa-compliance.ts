import type { TierBBrokerDisclosures } from "../brokers/catalog-schema.js";
import type { BrokerEmailRequest, EmailRequestState, Household, PersonRecord } from "../people/types.js";
import {
  getJurisdiction,
  isUnitedStates,
  resolveJurisdiction,
  type JurisdictionInfo,
} from "./jurisdictions.js";

/**
 * First-class CalPrivacy / CPPA, CCPA/CPRA, and California Delete Act
 * (SB 362 / AB 883; Cal. Civ. Code §§ 1798.99.80–1798.99.89; 11 CCR §§ 7021–7622)
 * compliance primitives.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** UTC timestamp when AB 883 tightens DROP processing cycles from 45 days to 30 days. */
export const AB_883_EFFECTIVE_UTC_MS = Date.UTC(2027, 0, 1, 0, 0, 0, 0);
/** Mandatory wait before amending or cancelling a DROP request (11 CCR § 7620(d)). */
export const DROP_AMEND_LOCK_DAYS = 45;

const TERMINAL_REQUEST_STATES: ReadonlySet<EmailRequestState> = new Set([
  "done_claimed",
  "no_record",
  "bounced",
]);

const ACKNOWLEDGED_REQUEST_STATES: ReadonlySet<EmailRequestState> = new Set([
  "received",
  "wants_id",
  "wants_details",
  "use_form",
  "click_link",
  "refused",
  "done_claimed",
  "no_record",
]);

/**
 * Canonical current-California-residency predicate shared across letters,
 * deadlines, household compliance summaries, and web API guards.
 * Evaluates the member's primary (current) address (`addresses[0]`).
 */
export function isCaliforniaResident(
  addresses?: ReadonlyArray<{ state?: string; country?: string }>,
): boolean {
  const primary = addresses?.[0];
  if (!primary) return false;
  const country = primary.country?.trim();
  if (country && !isUnitedStates(country)) return false;
  const state = primary.state?.trim().toUpperCase();
  return state === "CA" || state === "CALIFORNIA";
}

/**
 * California deletion law covers only current residents, so an old California
 * listing gets the general US terms when the member now lives elsewhere.
 */
export function limitCaliforniaToResidents(
  inferred: JurisdictionInfo,
  memberAddresses?: ReadonlyArray<{ state?: string; country?: string }>,
): JurisdictionInfo {
  if (inferred.id !== "us-ca" || isCaliforniaResident(memberAddresses)) return inferred;
  return getJurisdiction("us-general")!;
}

/**
 * A follow-up keeps the law its request was sent under. Returns undefined, so
 * the law is inferred again, when that was California law and the member has
 * since moved away.
 */
export function followUpJurisdictionId(
  request: Pick<BrokerEmailRequest, "jurisdictionId">,
  memberAddresses?: ReadonlyArray<{ state?: string; country?: string }>,
): string | undefined {
  const recorded = request.jurisdictionId ? getJurisdiction(request.jurisdictionId) : undefined;
  if (recorded?.id === "us-ca" && !isCaliforniaResident(memberAddresses)) return undefined;
  return recorded?.id;
}

/**
 * Adds N UTC weekday business days (Mon–Fri) to a Date without mutating the input.
 * Note: intentionally models standard weekday business days without assuming local
 * court holiday calendars, keeping deadline checks deterministic across timezones.
 */
export function addBusinessDaysUtc(startDate: Date, businessDays: number): Date {
  if (!Number.isInteger(businessDays) || businessDays < 0) {
    throw new Error(`businessDays must be a non-negative integer, got ${businessDays}`);
  }
  const cursor = new Date(startDate.getTime());
  let remaining = businessDays;
  while (remaining > 0) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const dayOfWeek = cursor.getUTCDay();
    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
      remaining -= 1;
    }
  }
  return cursor;
}

/**
 * Returns the active California Delete Act DROP broker processing cycle length:
 * 45 days during 2026 (SB 362) and 30 days starting January 1, 2027 UTC (AB 883).
 */
export function getActiveDropCycleDays(now: Date = new Date()): 45 | 30 {
  return now.getTime() >= AB_883_EFFECTIVE_UTC_MS ? 30 : 45;
}

/**
 * Computes the timestamp when a consumer may amend or cancel a submitted DROP
 * deletion request (submittedAt + 45 calendar days per 11 CCR § 7620(d)).
 */
export function computeDropAmendUnlockAt(submittedAtIso: string): string {
  const parsed = new Date(submittedAtIso);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid DROP submittedAt timestamp: ${submittedAtIso}`);
  }
  return new Date(parsed.getTime() + DROP_AMEND_LOCK_DAYS * DAY_MS).toISOString();
}

export interface StatutoryDeadlinesInput {
  sentAt: string;
  jurisdictionId?: string;
  addresses?: ReadonlyArray<{ state?: string; country?: string }>;
  state: EmailRequestState;
  now?: Date;
}

export interface StatutoryDeadlines {
  jurisdictionId: string;
  sentAt: string;
  /** 10 business days for California (11 CCR § 7021(a)); null where statute has no separate receipt clock. */
  confirmReceiptDueAt: string | null;
  /** 15 business days for California (11 CCR § 7026(f)); null where statute has no separate opt-out clock. */
  optOutDueAt: string | null;
  /** Primary statutory deletion deadline (45 calendar days for CA/state laws; 30 for GDPR/general). */
  deletionDueAt: string;
  /** Optional one-time extension deadline with notice (90 calendar days for CA under § 1798.130(a)(2)). */
  extendedDeletionDueAt: string | null;
  ackOverdue: boolean;
  optOutOverdue: boolean;
  deletionOverdue: boolean;
  activeDropCycleDays: 45 | 30;
}

export function computeStatutoryDeadlines(input: StatutoryDeadlinesInput): StatutoryDeadlines {
  const sentDate = new Date(input.sentAt);
  if (Number.isNaN(sentDate.getTime())) {
    throw new Error(`Invalid sentAt timestamp: ${input.sentAt}`);
  }
  const now = input.now ?? new Date();
  const jurisdiction: JurisdictionInfo = resolveJurisdiction(input.jurisdictionId, input.addresses);

  const confirmReceiptDueAt =
    jurisdiction.confirmReceiptBusinessDays !== undefined
      ? addBusinessDaysUtc(sentDate, jurisdiction.confirmReceiptBusinessDays).toISOString()
      : null;
  const optOutDueAt =
    jurisdiction.optOutBusinessDays !== undefined
      ? addBusinessDaysUtc(sentDate, jurisdiction.optOutBusinessDays).toISOString()
      : null;
  const deletionDueAt = new Date(
    sentDate.getTime() + jurisdiction.responseDeadlineDays * DAY_MS,
  ).toISOString();
  const extendedDeletionDueAt =
    jurisdiction.extendedDeadlineDays !== undefined
      ? new Date(sentDate.getTime() + jurisdiction.extendedDeadlineDays * DAY_MS).toISOString()
      : null;

  const isTerminal = TERMINAL_REQUEST_STATES.has(input.state);
  const isAcked = ACKNOWLEDGED_REQUEST_STATES.has(input.state);
  const nowMs = now.getTime();

  const ackOverdue =
    !isTerminal &&
    !isAcked &&
    confirmReceiptDueAt !== null &&
    nowMs > new Date(confirmReceiptDueAt).getTime();
  const optOutOverdue =
    !isTerminal && optOutDueAt !== null && nowMs > new Date(optOutDueAt).getTime();
  const deletionOverdue = !isTerminal && nowMs > new Date(deletionDueAt).getTime();

  return {
    jurisdictionId: jurisdiction.id,
    sentAt: sentDate.toISOString(),
    confirmReceiptDueAt,
    optOutDueAt,
    deletionDueAt,
    extendedDeletionDueAt,
    ackOverdue,
    optOutOverdue,
    deletionOverdue,
    activeDropCycleDays: getActiveDropCycleDays(now),
  };
}

/**
 * Maps official CPPA Data Broker Registry disclosure flags to human-readable
 * California Sensitive Personal Information categories (Cal. Civ. Code § 1798.140(ae)
 * & § 1798.120(c) for minors under 16).
 */
export function extractSensitivePiCategories(
  disclosures?: Partial<TierBBrokerDisclosures>,
): string[] {
  if (!disclosures) return [];
  const categories: string[] = [];
  if (disclosures.minors) categories.push("personal information of minors under 16");
  if (disclosures.accountLogins) categories.push("account log-in and financial access credentials");
  if (disclosures.govIds) categories.push("government-issued identifiers");
  if (disclosures.citizenship) categories.push("citizenship or immigration status");
  if (disclosures.union) categories.push("union membership");
  if (disclosures.sexualOrientation) categories.push("sexual orientation");
  if (disclosures.genderIdentity) categories.push("gender identity");
  if (disclosures.biometrics) categories.push("biometric information");
  if (disclosures.preciseGeolocation) categories.push("precise geolocation");
  if (disclosures.reproductiveHealth) categories.push("reproductive health information");
  return categories;
}

export interface AuthorizedAgentPermissionLetterInput {
  consumerFullName: string;
  consumerEmail?: string;
  consumerState?: string;
  agentFullName?: string;
  agentEmail?: string;
  agentTradeName?: string;
  generatedOn?: string;
}

export interface AuthorizedAgentPermissionLetter {
  filename: string;
  markdown: string;
}

function sanitizeLine(value: string | undefined, fallback: string): string {
  const cleaned = value?.replace(/[\r\n]+/g, " ").trim();
  return cleaned && cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Generates a truthful printable written-permission authorization template
 * compliant with Cal. 11 CCR § 7063 (CCPA/CPRA) and 11 CCR § 7621 (California
 * Delete Act DROP). Deliberately leaves consumer signature and date blank for
 * wet-ink or real e-signature — never fabricates signatures or perjury attestations.
 */
export function generateAuthorizedAgentPermissionLetter(
  input: AuthorizedAgentPermissionLetterInput,
): AuthorizedAgentPermissionLetter {
  const consumerName = sanitizeLine(input.consumerFullName, "[Consumer Full Legal Name]");
  const consumerEmail = sanitizeLine(input.consumerEmail, "[Consumer Email Address]");
  const consumerState = sanitizeLine(input.consumerState, "[State / Jurisdiction]");
  const agentName = sanitizeLine(input.agentFullName, "[Authorized Agent Full Name]");
  const agentEmail = sanitizeLine(input.agentEmail, "[Authorized Agent Email Address]");
  const agentTradeName = input.agentTradeName?.replace(/[\r\n]+/g, " ").trim();
  const generatedOn = sanitizeLine(input.generatedOn, new Date().toISOString().slice(0, 10));

  const lines = [
    "# Written Permission for Authorized Agent Privacy Requests",
    "",
    `> Prepared on ${generatedOn} using Abrogare. Keep the signed copy offline inside your household records. Do **not** sign any broker form "under penalty of perjury" on another adult's behalf unless you hold legal power of attorney.`,
    "",
    "## 1. Consumer Granting Authorization",
    "",
    `- **Consumer Full Name:** ${consumerName}`,
    `- **Consumer Contact Email:** ${consumerEmail}`,
    `- **Jurisdiction / State:** ${consumerState}`,
    "",
    "## 2. Authorized Agent",
    "",
    `- **Agent Full Name:** ${agentName}`,
    `- **Agent Contact Email:** ${agentEmail}`,
    ...(agentTradeName ? [`- **Business / Trade Name (if applicable):** ${agentTradeName}`] : []),
    "",
    "## 3. Scope of Written Permission (Cal. 11 CCR § 7063 & Applicable State Law)",
    "",
    `I, **${consumerName}**, hereby grant signed written permission to **${agentName}** to act as my authorized agent to submit privacy rights requests on my behalf, including:`,
    "",
    "- Requests to delete personal information (including inferences) under Cal. Civ. Code §§ 1798.105 and 1798.99.86 and comparable state/federal privacy laws;",
    "- Requests to opt out of the sale or sharing of personal information under Cal. Civ. Code § 1798.120 and 11 CCR § 7026;",
    "- Requests to limit the use and disclosure of sensitive personal information under Cal. Civ. Code § 1798.121 and 11 CCR § 7027;",
    "- Receipt of broker confirmation, verification, and status correspondence regarding these requests.",
    "",
    "This authorization does **not** authorize the agent to provide government-issued identification without my separate approval, sign declarations under penalty of perjury on my behalf, or waive my statutory privacy rights. I may revoke this permission at any time.",
    "",
    "## 4. California Delete Act DROP Disclosures (11 CCR § 7621)",
    "",
    "- **Residency verification prerequisite (11 CCR § 7621(a)):** An authorized agent may assist with a California DROP deletion request only *after* the consumer's California residency has been verified by the California Privacy Protection Agency (CalPrivacy / CPPA).",
    "- **Agent identity disclosure (11 CCR § 7621(b)):** Before submitting a deletion request in DROP, the consumer or authorized agent must disclose the agent's full name, email address, and (if applicable) trade name through the consumer's DROP account.",
    "- **No unauthorized cancellation (11 CCR § 7621(c)):** An authorized agent cannot cancel a consumer's deletion request without the consumer's express direction.",
    "",
    "## 5. Consumer Signature (Sign Manually — Never Fabricate)",
    "",
    "Consumer Signature: ________________________________________",
    "",
    `Printed Name: ${consumerName}`,
    "",
    "Date Signed (YYYY-MM-DD): __________________________________",
    "",
  ];

  return {
    filename: `authorized-agent-permission-${generatedOn}.md`,
    markdown: lines.join("\n"),
  };
}

export interface RegulatorComplaintPacketBroker {
  brokerId: string;
  brokerName: string;
  legalEntityName?: string;
  complianceEmail?: string;
  cppaBrokerId?: string;
}

export interface RegulatorComplaintPacketInput {
  person: Pick<
    PersonRecord,
    "id" | "firstName" | "lastName" | "emails" | "addresses" | "authorizationRole" | "dropTracking"
  >;
  broker: RegulatorComplaintPacketBroker;
  emailRequest: BrokerEmailRequest;
  jurisdictionId?: string;
  /**
   * Default `false`: omits consumer name, email, replyAlias, and location so
   * packets can be inspected safely without leaking PII. Set `true` only when
   * the authenticated user explicitly downloads a filing packet for submission
   * to a regulator (still withholds street address, phone, DOB, and middle name).
   */
  includePersonalDetails?: boolean;
  now?: Date;
}

export interface RegulatorComplaintPacketJson {
  schemaVersion: 1;
  generatedAt: string;
  redacted: boolean;
  requestRef: string;
  jurisdiction: {
    id: string;
    label: string;
    statuteName: string;
    citation: string;
  };
  regulator: {
    name: string;
    url: string;
    dropPortalUrl?: string;
  };
  broker: {
    brokerId: string;
    brokerName: string;
    legalEntityName: string | null;
    complianceEmail: string | null;
    cppaBrokerId: string | null;
  };
  request: {
    state: EmailRequestState;
    sentAt: string;
    lastUpdatedAt: string;
    refusalCount: number;
    transport: "manual" | "smtp" | null;
    messageId: string | null;
    brokerTicketId: string | null;
    lastReplyMessageId: string | null;
  };
  deadlines: StatutoryDeadlines;
  consumer: {
    fullName: string | null;
    cityState: string | null;
    contactEmail: string | null;
    authorizationRole: string;
    dropSubmittedAt: string | null;
    dropStatus: string | null;
  };
}

export interface RegulatorComplaintPacket {
  redacted: boolean;
  filenameBase: string;
  json: RegulatorComplaintPacketJson;
  markdown: string;
}

function formatCityState(
  addresses?: ReadonlyArray<{ city?: string; state?: string }>,
): string | null {
  const addr = addresses?.[0];
  if (!addr) return null;
  const parts = [addr.city?.trim(), addr.state?.trim()].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : null;
}

function deadlineRow(label: string, dueAt: string | null, overdue: boolean): string {
  if (!dueAt) return `- **${label}:** N/A under selected jurisdiction`;
  return `- **${label}:** \`${dueAt}\` — **${overdue ? "OVERDUE" : "On track / satisfied"}**`;
}

export function buildRegulatorComplaintPacket(
  input: RegulatorComplaintPacketInput,
): RegulatorComplaintPacket {
  const now = input.now ?? new Date();
  const includePersonalDetails = input.includePersonalDetails === true;
  const effectiveJurisdictionId = input.jurisdictionId ?? input.emailRequest.jurisdictionId;
  const jurisdiction = resolveJurisdiction(effectiveJurisdictionId, input.person.addresses);
  const deadlines = computeStatutoryDeadlines({
    sentAt: input.emailRequest.sentAt,
    jurisdictionId: jurisdiction.id,
    addresses: input.person.addresses,
    state: input.emailRequest.state,
    now,
  });

  const safeConsumerName = includePersonalDetails
    ? `${input.person.firstName} ${input.person.lastName}`.replace(/[\r\n]+/g, " ").trim()
    : null;
  const safeCityState = includePersonalDetails ? formatCityState(input.person.addresses) : null;
  const safeContactEmail = includePersonalDetails
    ? (input.emailRequest.replyAlias ?? input.person.emails[0] ?? null)
    : null;
  const safeMessageId = includePersonalDetails ? (input.emailRequest.messageId ?? null) : null;
  const safeBrokerTicketId = includePersonalDetails
    ? (input.emailRequest.brokerTicketId ?? null)
    : null;
  const safeLastReplyMessageId = includePersonalDetails
    ? (input.emailRequest.lastReplyMessageId ?? null)
    : null;

  const json: RegulatorComplaintPacketJson = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    redacted: !includePersonalDetails,
    requestRef: input.emailRequest.ref,
    jurisdiction: {
      id: jurisdiction.id,
      label: jurisdiction.label,
      statuteName: jurisdiction.statuteName,
      citation: jurisdiction.citation,
    },
    regulator: {
      name: jurisdiction.regulatorName,
      url: jurisdiction.regulatorUrl,
      ...(jurisdiction.id === "us-ca" ? { dropPortalUrl: "https://consumer.drop.privacy.ca.gov/" } : {}),
    },
    broker: {
      brokerId: input.broker.brokerId,
      brokerName: input.broker.brokerName,
      legalEntityName: input.broker.legalEntityName ?? null,
      complianceEmail: input.broker.complianceEmail ?? null,
      cppaBrokerId: input.broker.cppaBrokerId ?? null,
    },
    request: {
      state: input.emailRequest.state,
      sentAt: input.emailRequest.sentAt,
      lastUpdatedAt: input.emailRequest.lastUpdatedAt,
      refusalCount: input.emailRequest.refusalCount,
      transport: input.emailRequest.transport ?? null,
      messageId: safeMessageId,
      brokerTicketId: safeBrokerTicketId,
      lastReplyMessageId: safeLastReplyMessageId,
    },
    deadlines,
    consumer: {
      fullName: safeConsumerName,
      cityState: safeCityState,
      contactEmail: safeContactEmail,
      authorizationRole: input.person.authorizationRole ?? "self",
      dropSubmittedAt: input.person.dropTracking?.submittedAt ?? null,
      dropStatus: input.person.dropTracking?.lastDropStatus ?? null,
    },
  };

  const mdLines = [
    `# Privacy Regulator Enforcement Evidence Packet (${json.requestRef})`,
    "",
    `- **Generated:** \`${json.generatedAt}\``,
    `- **Privacy Mode:** ${json.redacted ? "Redacted (consumer PII omitted)" : "Consumer filing copy (name, city/state, and contact email included; street address, phone, DOB, and middle name withheld)"}`,
    `- **Jurisdiction:** ${json.jurisdiction.label} — ${json.jurisdiction.statuteName}`,
    `- **Statutory Citations:** ${json.jurisdiction.citation}`,
    `- **Filing Authority:** ${json.regulator.name} (${json.regulator.url})`,
    ...(json.regulator.dropPortalUrl ? [`- **California DROP Portal:** ${json.regulator.dropPortalUrl}`] : []),
    "",
    "## Target Data Broker",
    "",
    `- **Broker Name:** ${json.broker.brokerName}`,
    `- **Broker ID:** \`${json.broker.brokerId}\``,
    ...(json.broker.legalEntityName ? [`- **Legal Entity:** ${json.broker.legalEntityName}`] : []),
    ...(json.broker.cppaBrokerId
      ? [`- **California CPPA Data Broker Registry ID:** \`${json.broker.cppaBrokerId}\``]
      : []),
    ...(json.broker.complianceEmail ? [`- **Compliance Email:** \`${json.broker.complianceEmail}\``] : []),
    "",
    "## Request & Delivery Record",
    "",
    `- **Request Reference:** \`${json.requestRef}\``,
    `- **Current State:** \`${json.request.state}\``,
    `- **Sent At:** \`${json.request.sentAt}\``,
    `- **Last Updated:** \`${json.request.lastUpdatedAt}\``,
    `- **Transport:** \`${json.request.transport ?? "unspecified"}\``,
    `- **Outbound RFC 5322 Message-ID:** ${json.request.messageId ? `\`${json.request.messageId}\`` : input.emailRequest.messageId ? "Redacted" : "Not recorded"}`,
    `- **Broker Ticket ID:** ${json.request.brokerTicketId ? `\`${json.request.brokerTicketId}\`` : input.emailRequest.brokerTicketId ? "Redacted" : "None"}`,
    `- **Logged Refusals:** ${json.request.refusalCount}`,
    `- **Last Classified Reply Message-ID:** ${json.request.lastReplyMessageId ? `\`${json.request.lastReplyMessageId}\`` : input.emailRequest.lastReplyMessageId ? "Redacted" : "None"}`,
    "",
    "## Statutory Deadline Audit",
    "",
    deadlineRow(
      "Receipt Confirmation (10 business days, 11 CCR § 7021(a))",
      deadlines.confirmReceiptDueAt,
      deadlines.ackOverdue,
    ),
    deadlineRow(
      "Opt-Out of Sale/Sharing (15 business days, 11 CCR § 7026(f))",
      deadlines.optOutDueAt,
      deadlines.optOutOverdue,
    ),
    deadlineRow(
      `Primary Deletion Deadline (${jurisdiction.responseDeadlineDays} calendar days)`,
      deadlines.deletionDueAt,
      deadlines.deletionOverdue,
    ),
    ...(deadlines.extendedDeletionDueAt
      ? [
          `- **Maximum Extended Deadline With Notice (90 calendar days, Cal. Civ. Code § 1798.130(a)(2)):** \`${deadlines.extendedDeletionDueAt}\``,
        ]
      : []),
    ...(jurisdiction.id === "us-ca"
      ? [
          `- **Active California Delete Act DROP Cycle:** ${deadlines.activeDropCycleDays} days (${deadlines.activeDropCycleDays === 30 ? "AB 883 30-day cycle active" : "SB 362 45-day cycle; tightens to 30 days on 2027-01-01 under AB 883"})`,
        ]
      : []),
    "",
    "## Consumer & Authorization Record",
    "",
    `- **Authorization Capacity:** \`${json.consumer.authorizationRole}\``,
    ...(json.consumer.fullName ? [`- **Consumer Name:** ${json.consumer.fullName}`] : []),
    ...(json.consumer.cityState ? [`- **City / State:** ${json.consumer.cityState}`] : []),
    ...(json.consumer.contactEmail ? [`- **Reply Contact Email:** \`${json.consumer.contactEmail}\``] : []),
    ...(json.consumer.dropSubmittedAt
      ? [`- **California DROP Submitted At:** \`${json.consumer.dropSubmittedAt}\``]
      : []),
    ...(json.consumer.dropStatus
      ? [`- **Last Recorded DROP Status:** \`${json.consumer.dropStatus}\``]
      : []),
    "",
  ];

  const safeBrokerSlug = input.broker.brokerId.replace(/[^a-z0-9_-]/gi, "-");
  return {
    redacted: !includePersonalDetails,
    filenameBase: `regulator-evidence-${safeBrokerSlug}-${json.requestRef}`,
    json,
    markdown: mdLines.join("\n"),
  };
}

export interface HouseholdComplianceSummary {
  californiaResidentsCount: number;
  dropSubmittedCount: number;
  overdueAckCount: number;
  overdueOptOutCount: number;
  overdueDeletionCount: number;
  activeDropCycleDays: 45 | 30;
}

/**
 * Computes strictly non-PII compliance aggregates across the household vault
 * for Tier 1 MCP (`abrogare_get_dashboard_summary`) and status panels.
 */
export function summarizeHouseholdCompliance(
  household: Household,
  now: Date = new Date(),
): HouseholdComplianceSummary {
  let californiaResidentsCount = 0;
  let dropSubmittedCount = 0;
  let overdueAckCount = 0;
  let overdueOptOutCount = 0;
  let overdueDeletionCount = 0;

  for (const person of household.people) {
    if (isCaliforniaResident(person.addresses)) {
      californiaResidentsCount += 1;
    }
    if (person.dropTracking?.submittedAt) {
      dropSubmittedCount += 1;
    }
    for (const entry of Object.values(person.brokerRunHistory)) {
      const req = entry.emailRequest;
      if (!req) continue;
      const deadlines = computeStatutoryDeadlines({
        sentAt: req.sentAt,
        jurisdictionId: req.jurisdictionId,
        addresses: person.addresses,
        state: req.state,
        now,
      });
      if (deadlines.ackOverdue) overdueAckCount += 1;
      if (deadlines.optOutOverdue) overdueOptOutCount += 1;
      if (deadlines.deletionOverdue) overdueDeletionCount += 1;
    }
  }

  return {
    californiaResidentsCount,
    dropSubmittedCount,
    overdueAckCount,
    overdueOptOutCount,
    overdueDeletionCount,
    activeDropCycleDays: getActiveDropCycleDays(now),
  };
}
