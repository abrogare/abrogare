import { randomBytes } from "node:crypto";
import {
  MATCH_CONFIDENCE_THRESHOLD,
  parseNameVariants,
  scoreCandidate,
  type MatchScoreResult,
} from "../brokers/matching.js";
import {
  assertAntiEnrichmentBoundary,
  buildObservedRemovalTarget,
  toBrokerReplyContact,
  type ObservedRemovalTarget,
} from "../brokers/anti-enrichment.js";
import type { TierBBrokerDisclosures } from "../brokers/catalog-schema.js";
import type { PiiField, PiiProfile } from "../pii.js";
import type { AuthorizationRole } from "../people/types.js";
import { getJurisdiction, resolveJurisdiction, type JurisdictionInfo } from "./jurisdictions.js";
import {
  extractSensitivePiCategories,
  isCaliforniaResident,
  limitCaliforniaToResidents,
} from "./cppa-compliance.js";

export const MAX_MAILTO_URL_LENGTH = 1800;

export type FollowUpEmailKind = "refuse_id" | "overdue_reminder" | "final_notice";

export class MatchThresholdError extends Error {
  readonly score: number;
  readonly threshold: number;

  constructor(score: number, threshold: number) {
    super(`Match score ${score} is below MATCH_CONFIDENCE_THRESHOLD (${threshold}).`);
    this.name = "MatchThresholdError";
    this.score = score;
    this.threshold = threshold;
  }
}

export class NonPublicBrokerAcknowledgementError extends Error {
  constructor() {
    super(
      "Explicit acknowledgement (acknowledgeNonPublicBroker: true) is required before drafting a deletion request to a non-public registry or custom broker.",
    );
    this.name = "NonPublicBrokerAcknowledgementError";
  }
}

export class CaliforniaResidencyRequiredError extends Error {
  constructor() {
    super(
      "California CCPA / Delete Act requests require a current California residential address on the member's profile.",
    );
    this.name = "CaliforniaResidencyRequiredError";
  }
}

function resolveLetterJurisdiction(
  jurisdictionId: string | undefined,
  inferenceAddresses: ReadonlyArray<{ state?: string; country?: string }>,
  memberAddresses: ReadonlyArray<{ state?: string; country?: string }>,
): JurisdictionInfo {
  const explicit = jurisdictionId ? getJurisdiction(jurisdictionId) : undefined;
  if (explicit?.id === "us-ca" && !isCaliforniaResident(memberAddresses)) {
    throw new CaliforniaResidencyRequiredError();
  }
  return limitCaliforniaToResidents(
    resolveJurisdiction(explicit?.id, inferenceAddresses),
    memberAddresses,
  );
}

export interface DraftRegistryDeletionEmailInput {
  brokerId: string;
  brokerName: string;
  legalEntityName?: string;
  complianceEmail: string;
  person: PiiProfile;
  /** Must be explicitly true; fails closed to prevent accidental blind emailing. */
  acknowledgeNonPublicBroker: boolean;
  /** Optional CalPrivacy Data Broker Registry ID for Tier B citations. */
  cppaBrokerId?: string;
  jurisdictionId?: string;
  referenceId?: string;
  authorizationRole?: AuthorizationRole;
  writtenPermissionOnFile?: boolean;
  replyToEmail?: string;
  /** Optional CPPA Data Broker Registry disclosures; when targeting CA, auto-invokes § 1798.121 Sensitive PI limits. */
  brokerDisclosures?: Partial<TierBBrokerDisclosures>;
  /**
   * Explicitly opt in to listing the member's stored former/maiden names in a
   * non-public Tier B registry deletion letter. Defaults to false (omitted for
   * strict PII minimization).
   */
  includeFormerNames?: boolean;
}

export interface DraftRemovalEmailInput {
  brokerId: string;
  brokerName: string;
  legalEntityName?: string;
  complianceEmail: string;
  person: PiiProfile;
  match: MatchScoreResult;
  jurisdictionId?: string;
  referenceId?: string;
  /** Optional allowlist of trusted broker hosts (e.g. ["spokeo.com"]); untrusted profileUrl hosts are omitted. */
  allowedProfileHosts?: readonly string[];
  /** Capacity in which the request is submitted ("self" by default). */
  authorizationRole?: AuthorizationRole;
  /** For "authorized_adult": whether signed written permission (e.g. 11 CCR § 7063) is on file. */
  writtenPermissionOnFile?: boolean;
  /** Optional override for the reply-to email (e.g. per-broker alias); defaults to person.emails[0]. */
  replyToEmail?: string;
  /** Optional CPPA Data Broker Registry disclosures; when targeting CA, auto-invokes § 1798.121 Sensitive PI limits. */
  brokerDisclosures?: Partial<TierBBrokerDisclosures>;
}

export interface DraftFollowUpEmailInput {
  kind: FollowUpEmailKind;
  brokerId: string;
  brokerName: string;
  legalEntityName?: string;
  complianceEmail: string;
  person: PiiProfile;
  referenceId: string;
  originalSentAt?: string;
  brokerTicketId?: string;
  profileUrl?: string;
  /** Optional broker-observed display name for Tier A follow-ups (avoids leaking legal name on former-name listings). */
  observedName?: string;
  /** Optional broker-observed city for Tier A follow-ups (never falls back to vault person.addresses[0]). */
  observedCity?: string;
  /** Optional broker-observed state for Tier A follow-ups (never falls back to vault person.addresses[0]). */
  observedState?: string;
  /** Explicit Tier A marker (defaults to Boolean(profileUrl)); when true, vault person.addresses[0] is never injected. */
  isTierA?: boolean;
  jurisdictionId?: string;
  /** Optional allowlist of trusted broker hosts; untrusted profileUrl hosts are omitted. */
  allowedProfileHosts?: readonly string[];
  authorizationRole?: AuthorizationRole;
  writtenPermissionOnFile?: boolean;
  /** Optional override for the reply-to email (e.g. per-broker alias); defaults to person.emails[0]. */
  replyToEmail?: string;
}

export interface EmailLetterDraft {
  readonly referenceId: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  /** RFC 6068 mailto: URI, or null if encoded length exceeds MAX_MAILTO_URL_LENGTH (1800 chars). */
  readonly mailtoUrl: string | null;
  readonly jurisdictionId: string;
  readonly jurisdictionLabel: string;
  readonly statuteName: string;
  readonly responseDeadlineDays: number;
  readonly regulatorName: string;
  readonly regulatorUrl: string;
  readonly extraPortalNote?: string;
  /** Optional guidance note shown in the UI when acting for a minor child or authorized adult. */
  readonly authorizationCapacityNote?: string;
  /** California Sensitive PI categories automatically cited under Cal. Civ. Code § 1798.121 / 11 CCR § 7027. */
  readonly sensitivePiCategoriesInvoked: readonly string[];
  /** Exact transparency disclosure mirroring OutboundRequestDisclosure. */
  readonly fieldsIncluded: PiiField[];
  readonly valuesIncluded: Record<string, string>;
  readonly fieldsWithheld: PiiField[];
}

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
const REFERENCE_ID_PATTERN = /^req-[0-9a-f]{8}$/;
const SIMPLE_EMAIL_PATTERN = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?)+$/i;

/** Generate a cryptographically random request reference. */
export function generateReferenceId(): string {
  return `req-${randomBytes(4).toString("hex")}`;
}

/** Build an RFC 6068 mailto URI, or null when it is too long to use safely. */
export function buildMailtoUrl(to: string, subject: string, body: string): string | null {
  if (!isValidEmail(to)) return null;
  const url = `mailto:${to.trim()}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  return url.length > MAX_MAILTO_URL_LENGTH ? null : url;
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f;
  });
}

function isValidEmail(value: string): boolean {
  if (hasControlCharacter(value)) return false;
  return SIMPLE_EMAIL_PATTERN.test(value.trim());
}

function validateComplianceEmail(value: string): string {
  if (!isValidEmail(value)) {
    throw new Error("Invalid compliance email address; header injection is not allowed.");
  }
  return value.trim();
}

function validateReplyEmail(person: PiiProfile, overrideEmail?: string): string {
  const email = overrideEmail?.trim() || person.emails[0];
  if (!email || !isValidEmail(email)) {
    throw new Error("A valid person reply email is required in person.emails[0].");
  }
  return email.trim();
}

function validateReferenceId(referenceId: string): string {
  if (!REFERENCE_ID_PATTERN.test(referenceId)) {
    throw new Error("Invalid reference ID; expected req- followed by eight lowercase hexadecimal characters.");
  }
  return referenceId;
}

function populated(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function hasLocation(address: PiiProfile["addresses"][number] | undefined): boolean {
  return Boolean(address && (populated(address.city) || populated(address.state)));
}

function locationText(address: PiiProfile["addresses"][number]): string {
  return [address.city?.trim(), address.state?.trim()].filter(Boolean).join(", ");
}

const SAFE_TICKET_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function hostMatchesAllowlist(hostname: string, allowedHosts: readonly string[]): boolean {
  const normalized = hostname.toLowerCase().replace(/^www\./, "");
  return allowedHosts.some((allowed) => {
    const clean = allowed.trim().toLowerCase().replace(/^www\./, "");
    return clean.length > 0 && (normalized === clean || normalized.endsWith(`.${clean}`));
  });
}

function safeHttpsUrl(
  value: string | undefined,
  allowedHosts?: readonly string[],
): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
    if (allowedHosts !== undefined && !hostMatchesAllowlist(parsed.hostname, allowedHosts)) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    // Invalid candidate URLs are not included in the outgoing letter.
  }
  return undefined;
}

function buildDisclosure(
  person: PiiProfile,
  replyEmail: string,
  profileUrl?: string,
  formerNameOptions?: {
    matchedFormerName?: string;
    includedFormerNames?: readonly string[];
  },
): Pick<EmailLetterDraft, "fieldsIncluded" | "valuesIncluded" | "fieldsWithheld"> {
  const address = person.addresses[0];
  const includeLocation = hasLocation(address);
  const fieldsIncluded: PiiField[] = ["firstName", "lastName", "emails"];
  if (includeLocation) fieldsIncluded.push("addresses");
  const matchedFormerName = formerNameOptions?.matchedFormerName;
  const includedFormerNames = formerNameOptions?.includedFormerNames;
  const disclosesFormerNames = Boolean(
    matchedFormerName || (includedFormerNames && includedFormerNames.length > 0),
  );
  if (disclosesFormerNames) fieldsIncluded.push("formerNames");

  const valuesIncluded: Record<string, string> = {
    firstName: person.firstName,
    lastName: person.lastName,
    email: replyEmail,
    ...(matchedFormerName ? { matchedFormerName } : {}),
    ...(!matchedFormerName && includedFormerNames?.length
      ? { formerNames: includedFormerNames.join(", ") }
      : {}),
    ...(includeLocation && address
      ? { location: `${locationText(address)} (city/state only — street and ZIP withheld)` }
      : {}),
    ...(profileUrl ? { profileUrl } : {}),
  };

  const withheld = new Set<PiiField>();
  if (populated(person.middleName)) withheld.add("middleName");
  if (!disclosesFormerNames && (person.formerNames ?? []).length > 0) withheld.add("formerNames");
  if (populated(person.dateOfBirth)) withheld.add("dateOfBirth");
  if (person.phones.length > 0) withheld.add("phones");
  if (person.relatives.length > 0) withheld.add("relatives");
  if (!includeLocation && person.addresses.length > 0) withheld.add("addresses");

  return {
    fieldsIncluded,
    valuesIncluded,
    fieldsWithheld: ALL_PII_FIELDS.filter((field) => withheld.has(field)),
  };
}

function buildObservedDisclosure(
  person: PiiProfile,
  target: ObservedRemovalTarget,
  matchedFormerName?: string,
): {
  fieldsIncluded: PiiField[];
  valuesIncluded: Record<string, string>;
  fieldsWithheld: PiiField[];
} {
  const fieldsIncluded: PiiField[] = [];
  if (matchedFormerName) {
    fieldsIncluded.push("formerNames");
  } else if (target.displayName) {
    fieldsIncluded.push("firstName", "lastName");
  }
  fieldsIncluded.push("emails");
  if (target.observedLocation) fieldsIncluded.push("addresses");

  const valuesIncluded: Record<string, string> = {
    ...(target.displayName ? { observedName: target.displayName } : {}),
    email: target.replyContact,
    ...(matchedFormerName ? { matchedFormerName } : {}),
    ...(target.observedLocation
      ? { location: `${target.observedLocation} (broker-observed city/state only)` }
      : {}),
    ...(target.profileUrl ? { profileUrl: target.profileUrl } : {}),
  };

  const middleDisplayed =
    populated(person.middleName) &&
    Boolean(target.displayName) &&
    new RegExp(
      `(^|[^a-z0-9])${person.middleName!.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`,
      "i",
    ).test(target.displayName!);

  const withheld = new Set<PiiField>();
  if (!target.displayName) {
    if (populated(person.firstName)) withheld.add("firstName");
    if (populated(person.lastName)) withheld.add("lastName");
  }
  if (populated(person.middleName) && !middleDisplayed) withheld.add("middleName");
  if (!matchedFormerName && (person.formerNames ?? []).length > 0) withheld.add("formerNames");
  if (populated(person.dateOfBirth)) withheld.add("dateOfBirth");
  if (person.phones.length > 0) withheld.add("phones");
  if (person.relatives.length > 0) withheld.add("relatives");
  if (!target.observedLocation && person.addresses.length > 0) withheld.add("addresses");

  return {
    fieldsIncluded,
    valuesIncluded,
    fieldsWithheld: ALL_PII_FIELDS.filter((field) => withheld.has(field)),
  };
}

function authorizationFraming(
  person: PiiProfile,
  role: AuthorizationRole | undefined,
  writtenPermissionOnFile: boolean | undefined,
  jurisdictionId: string,
  displayNameOverride?: string,
  allowVaultNameFallback = true,
): {
  initialClause: string;
  followUpPrefix: string;
  capacityNote?: string;
} {
  const override = displayNameOverride?.trim();
  const name = override || (allowVaultNameFallback ? `${person.firstName} ${person.lastName}` : "");
  if (role === "minor_child") {
    const subjectRef = name ? `${name}, a minor` : "my minor child referenced in the listing below";
    const followUpRef = name || "my minor child referenced below";
    return {
      initialClause: `as the parent or legal guardian of ${subjectRef}, `,
      followUpPrefix: `Acting as the parent or legal guardian of ${followUpRef}, `,
      capacityNote:
        "Parent / legal guardian request: privacy statutes recognize parental deletion and opt-out rights for minor children (brokers may request reasonable verification of parental status).",
    };
  }
  if (role === "authorized_adult") {
    const subjectRef = name || "the individual referenced in the listing below";
    const followUpRef = name || "the individual referenced below";
    const permissionRule = jurisdictionId === "us-ca" ? " under applicable law, such as 11 CCR § 7063" : "";
    const permissionClause = writtenPermissionOnFile
      ? ` with signed written permission on file (available upon request${permissionRule})`
      : " with their permission (direct confirmation or signed permission can be provided upon request)";
    return {
      initialClause: `as an authorized agent on behalf of ${subjectRef}${permissionClause}, `,
      followUpPrefix: `Acting as an authorized agent on behalf of ${followUpRef}, `,
      capacityNote:
        "Authorized agent request: brokers may ask the named adult to confirm permission directly or verify via their own email address. Never sign any 'under penalty of perjury' verification declaration on another adult's behalf.",
    };
  }
  return { initialClause: "", followUpPrefix: "" };
}

function buildSensitivePiClause(
  jurisdictionId: string,
  person: PiiProfile,
  disclosures?: Partial<TierBBrokerDisclosures>,
): { categories: string[]; paragraph: string | null } {
  if (jurisdictionId !== "us-ca" || !isCaliforniaResident(person.addresses)) {
    return { categories: [], paragraph: null };
  }
  const categories = extractSensitivePiCategories(disclosures);
  if (categories.length === 0) {
    return { categories: [], paragraph: null };
  }
  return {
    categories,
    paragraph: `In addition, pursuant to Cal. Civ. Code § 1798.121 and 11 CCR § 7027, I exercise my Right to Limit the Use and Disclosure of Sensitive Personal Information—including categories disclosed in your California Data Broker Registry filing (${categories.join(", ")})—strictly to uses permitted by statute.`,
  };
}

function commonDraft(
  referenceId: string,
  to: string,
  subject: string,
  body: string,
  jurisdiction: ReturnType<typeof resolveJurisdiction>,
  disclosure: Pick<EmailLetterDraft, "fieldsIncluded" | "valuesIncluded" | "fieldsWithheld">,
  authorizationCapacityNote?: string,
  sensitivePiCategoriesInvoked: readonly string[] = [],
): EmailLetterDraft {
  return {
    referenceId,
    to,
    subject,
    body,
    mailtoUrl: buildMailtoUrl(to, subject, body),
    jurisdictionId: jurisdiction.id,
    jurisdictionLabel: jurisdiction.label,
    statuteName: jurisdiction.statuteName,
    responseDeadlineDays: jurisdiction.responseDeadlineDays,
    regulatorName: jurisdiction.regulatorName,
    regulatorUrl: jurisdiction.regulatorUrl,
    ...(jurisdiction.extraPortalNote ? { extraPortalNote: jurisdiction.extraPortalNote } : {}),
    ...(authorizationCapacityNote ? { authorizationCapacityNote } : {}),
    sensitivePiCategoriesInvoked,
    ...disclosure,
  };
}

function ticketText(ticketId: string | undefined): string {
  if (!ticketId) return "";
  const trimmed = ticketId.trim();
  if (hasControlCharacter(trimmed) || !SAFE_TICKET_ID_PATTERN.test(trimmed)) {
    throw new Error("Broker ticket ID must be 1-64 safe identifier characters (letters, digits, '.', '_', or '-').");
  }
  return ` (broker ticket ${trimmed})`;
}

function listingReference(
  profileUrl: string | undefined,
  candidateId?: string,
  fallbackRequestRef?: string,
): string {
  if (profileUrl) return `the confirmed public listing at ${profileUrl}`;
  if (candidateId) return `the confirmed public listing identified by reference ${candidateId}`;
  if (fallbackRequestRef) return `the listing referenced in our prior deletion request [${fallbackRequestRef}]`;
  return "the listing referenced in our prior deletion request";
}

/** Draft a privacy-minimized initial deletion and opt-out request. */
export function draftRemovalEmail(input: DraftRemovalEmailInput): EmailLetterDraft {
  if (input.match.score < MATCH_CONFIDENCE_THRESHOLD) {
    throw new MatchThresholdError(input.match.score, MATCH_CONFIDENCE_THRESHOLD);
  }

  const to = validateComplianceEmail(input.complianceEmail);
  const replyEmail = validateReplyEmail(input.person, input.replyToEmail);
  const referenceId = input.referenceId === undefined
    ? generateReferenceId()
    : validateReferenceId(input.referenceId);
  // Anti-enrichment (Spec 011): when caller did not explicitly choose a
  // jurisdiction, infer ONLY from the broker's observedState — never from
  // vault person.addresses[0].state, which would disclose a user's current
  // state of residence via the cited state privacy statute. The one exception:
  // a California listing cites California law only for a current resident
  // (Spec 028 AC-4), because nobody else can claim it.
  const observedAddressesForJurisdiction = input.match.candidate.observedState?.trim()
    ? [{ state: input.match.candidate.observedState.trim(), country: "US" }]
    : [{ country: "US" }];
  const jurisdiction = resolveLetterJurisdiction(
    input.jurisdictionId,
    observedAddressesForJurisdiction,
    input.person.addresses,
  );
  // Never blindly trust caller-supplied `match.matchedName` at the drafting boundary:
  // only treat a former/maiden name as verified when it is (a) a stored non-primary variant on
  // `input.person` and (b) verified against `input.match.candidate.observedName` via scoring.
  const rawMatchedName = input.match.matchedName?.trim();
  let matchedFormerName: string | undefined;
  if (rawMatchedName && !hasControlCharacter(rawMatchedName)) {
    const allowedFormerLabels = new Set(
      parseNameVariants(input.person)
        .filter((v) => !v.isPrimary)
        .map((v) => v.label.toLowerCase()),
    );
    const verifiedMatch = scoreCandidate(input.match.candidate, input.person);
    if (
      allowedFormerLabels.has(rawMatchedName.toLowerCase()) &&
      verifiedMatch.matchedName?.toLowerCase() === rawMatchedName.toLowerCase()
    ) {
      matchedFormerName = verifiedMatch.matchedName;
    }
  }

  // Construct listing identity strictly from broker-observed fields (Spec 011 AC-1):
  // never correct broker typos, never fall back to vault legal name on nameless
  // candidates, never leak current legal surname on former-name listings, and
  // never append vault person.addresses[0] when the broker displayed a different
  // or no location.
  const target = buildObservedRemovalTarget(
    input.match.candidate,
    toBrokerReplyContact(replyEmail),
    {
      allowedProfileHosts: input.allowedProfileHosts,
      fallbackMatchedName: matchedFormerName,
    },
  );
  const disclosure = buildObservedDisclosure(input.person, target, matchedFormerName);
  const location = target.observedLocation
    ? ` Their city/state as listed on your site is ${target.observedLocation}.`
    : "";
  const entityName = input.legalEntityName ?? input.brokerName;
  const auth = authorizationFraming(
    input.person,
    input.authorizationRole,
    input.writtenPermissionOnFile,
    jurisdiction.id,
    target.displayName,
    false,
  );
  const sensitivePi = buildSensitivePiClause(jurisdiction.id, input.person, input.brokerDisclosures);
  const subject = `Data Deletion and Opt-Out Request [${referenceId}]`;
  const subjectName = target.displayName ?? "the individual shown on the listing";
  const body = [
    `To the ${entityName} Privacy / Compliance Team,`,
    "",
    `I am submitting a request ${auth.initialClause}under ${jurisdiction.statuteName} (${jurisdiction.citation}). ${jurisdiction.legalDemandText}`,
    ...(sensitivePi.paragraph ? ["", sensitivePi.paragraph] : []),
    "",
    `Please locate and delete or suppress ${listingReference(target.profileUrl, target.candidateId)} for ${subjectName}, using ${target.replyContact} as the reply-to contact.${location}`,
    "",
    "Any details supplied in this request may be used solely to locate and delete or suppress the identified record. They must not be used to create, enrich, or sell a profile, or for any other purpose.",
    "",
    `Please provide written confirmation of deletion or suppression within ${jurisdiction.responseDeadlineDays} days, referencing [${referenceId}].`,
    "",
    `Request reference: [${referenceId}]`,
  ].join("\n");

  const draft = commonDraft(
    referenceId,
    to,
    subject,
    body,
    jurisdiction,
    disclosure,
    auth.capacityNote,
    sensitivePi.categories,
  );

  // Runtime anti-enrichment choke-point guard (Spec 011 AC-3): fail closed if
  // any unobserved vault field leaked into subject, body, or mailto URI.
  // Pass dynamicText containing every user/listing-derived slot so ordinary
  // English names/words ("May", "State", "Privacy") in static template prose
  // never false-positive while any actual leak fails closed.
  const dynamicText = [
    target.displayName ?? "",
    target.observedLocation ?? "",
    target.replyContact,
    matchedFormerName ?? "",
  ].join("\n");

  assertAntiEnrichmentBoundary(
    [draft.subject, draft.body, draft.mailtoUrl ?? ""].join("\n"),
    input.person,
    input.match.candidate,
    {
      replyContact: target.replyContact,
      context: `draftRemovalEmail(${input.brokerId})`,
      ignoredSubstrings: [
        input.brokerName,
        input.legalEntityName ?? "",
        to,
        target.profileUrl ?? "",
      ],
      dynamicText,
    },
  );

  return draft;
}

/**
 * Draft a strictly privacy-minimized deletion and opt-out request for a
 * non-public state-registered (Tier B) or user-added custom broker that does
 * not expose a public searchable directory.
 *
 * Requires explicit `acknowledgeNonPublicBroker: true` and never includes DOB,
 * street address, phone, or relatives.
 */
export function draftRegistryDeletionEmail(
  input: DraftRegistryDeletionEmailInput,
): EmailLetterDraft {
  if (input.acknowledgeNonPublicBroker !== true) {
    throw new NonPublicBrokerAcknowledgementError();
  }

  const to = validateComplianceEmail(input.complianceEmail);
  const replyEmail = validateReplyEmail(input.person, input.replyToEmail);
  const referenceId =
    input.referenceId === undefined
      ? generateReferenceId()
      : validateReferenceId(input.referenceId);
  const jurisdiction = resolveLetterJurisdiction(
    input.jurisdictionId,
    input.person.addresses,
    input.person.addresses,
  );
  const includedFormerNames =
    input.includeFormerNames === true
      ? (input.person.formerNames ?? [])
          .map((n) => n.trim())
          .filter((n) => n.length > 0 && !hasControlCharacter(n))
      : [];
  const disclosure = buildDisclosure(input.person, replyEmail, undefined, {
    ...(includedFormerNames.length > 0 ? { includedFormerNames } : {}),
  });
  const location = hasLocation(input.person.addresses[0])
    ? ` City/state for identification is ${locationText(input.person.addresses[0]!)}.`
    : "";
  const entityName = input.legalEntityName ?? input.brokerName;
  const registryNote = input.cppaBrokerId
    ? ` (California Data Broker Registry ID ${input.cppaBrokerId.trim()})`
    : "";
  const auth = authorizationFraming(
    input.person,
    input.authorizationRole,
    input.writtenPermissionOnFile,
    jurisdiction.id,
  );
  const sensitivePi = buildSensitivePiClause(jurisdiction.id, input.person, input.brokerDisclosures);
  const subject = `Data Deletion and Do-Not-Sell/Share Request [${referenceId}]`;
  const formerNamesClause =
    includedFormerNames.length > 0
      ? ` (also formerly known as ${includedFormerNames.join(", ")})`
      : "";
  const body = [
    `To the ${entityName} Privacy / Compliance Team,`,
    "",
    `I am submitting a request ${auth.initialClause}under ${jurisdiction.statuteName} (${jurisdiction.citation}) regarding any personal information held, sold, or shared by ${entityName}${registryNote}. ${jurisdiction.legalDemandText}`,
    ...(sensitivePi.paragraph ? ["", sensitivePi.paragraph] : []),
    "",
    `Please delete all personal information associated with ${input.person.firstName} ${input.person.lastName}${formerNamesClause} and add this individual to your suppression / do-not-sell-or-share list, using ${replyEmail} as the reply-to contact.${location}`,
    "",
    "If you hold no records for this individual, please confirm that in writing and do not create, retain, enrich, or sell any profile from the information in this request.",
    "",
    `Please provide written confirmation within ${jurisdiction.responseDeadlineDays} days, referencing [${referenceId}].`,
    "",
    `Request reference: [${referenceId}]`,
  ].join("\n");

  return commonDraft(
    referenceId,
    to,
    subject,
    body,
    jurisdiction,
    disclosure,
    auth.capacityNote,
    sensitivePi.categories,
  );
}

/** Draft a privacy-minimized follow-up for an existing removal request. */
export function draftFollowUpEmail(input: DraftFollowUpEmailInput): EmailLetterDraft {
  const to = validateComplianceEmail(input.complianceEmail);
  const replyEmail = validateReplyEmail(input.person, input.replyToEmail);
  const referenceId = validateReferenceId(input.referenceId);
  const profileUrl = safeHttpsUrl(input.profileUrl, input.allowedProfileHosts);
  const isTierA =
    input.isTierA ??
    Boolean(profileUrl || input.observedName || input.observedCity || input.observedState);
  const jurisdictionAddresses = isTierA
    ? input.observedState?.trim()
      ? [{ state: input.observedState.trim(), country: "US" }]
      : [{ country: "US" }]
    : input.person.addresses;
  const jurisdiction = resolveLetterJurisdiction(
    input.jurisdictionId,
    jurisdictionAddresses,
    input.person.addresses,
  );

  let disclosure: {
    fieldsIncluded: PiiField[];
    valuesIncluded: Record<string, string>;
    fieldsWithheld: PiiField[];
  };
  let location: string;
  let observedTarget: ObservedRemovalTarget | undefined;
  let observedCandidate:
    | {
        candidateId: string;
        profileUrl?: string;
        observedName?: string;
        observedCity?: string;
        observedState?: string;
      }
    | undefined;

  if (isTierA) {
    observedCandidate = {
      candidateId: referenceId,
      ...(profileUrl ? { profileUrl } : {}),
      ...(input.observedName ? { observedName: input.observedName } : {}),
      ...(input.observedCity ? { observedCity: input.observedCity } : {}),
      ...(input.observedState ? { observedState: input.observedState } : {}),
    };
    observedTarget = buildObservedRemovalTarget(
      observedCandidate,
      toBrokerReplyContact(replyEmail),
      { allowedProfileHosts: input.allowedProfileHosts },
    );
    disclosure = buildObservedDisclosure(input.person, observedTarget);
    location = observedTarget.observedLocation
      ? ` City/state as listed on your site is ${observedTarget.observedLocation}.`
      : "";
  } else {
    disclosure = buildDisclosure(input.person, replyEmail, profileUrl);
    location = hasLocation(input.person.addresses[0])
      ? ` City/state for identification is ${locationText(input.person.addresses[0]!)}.`
      : "";
  }

  const ticket = ticketText(input.brokerTicketId);
  const safeTicketId = input.brokerTicketId?.trim();
  const target = listingReference(profileUrl, undefined, referenceId);
  const ticketSentence = safeTicketId ? ` This concerns broker ticket ${safeTicketId}.` : "";
  const entityName = input.legalEntityName ?? input.brokerName;
  const auth = authorizationFraming(
    input.person,
    input.authorizationRole,
    input.writtenPermissionOnFile,
    jurisdiction.id,
    observedTarget?.displayName,
    !isTierA,
  );
  let subject: string;
  let message: string;

  switch (input.kind) {
    case "refuse_id":
      subject = `Response to Verification Request [${referenceId}]${ticket}`;
      message = `${auth.followUpPrefix}${jurisdiction.idRefusalText} I decline to provide government-issued identification, date of birth, Social Security number, or street address. The already-identified ${target}, together with reply-to email ${replyEmail}, is sufficient to locate and suppress this public listing.${location}${ticketSentence}`;
      break;
    case "overdue_reminder":
      subject = `Overdue Deletion Request Reminder [${referenceId}]${ticket}`;
      message = `${auth.followUpPrefix}I am following up on the deletion and opt-out request${input.originalSentAt ? ` sent on ${input.originalSentAt}` : ""}. The response window under ${jurisdiction.statuteName} (${jurisdiction.citation}) is ${jurisdiction.responseDeadlineDays} days. Please promptly confirm deletion or suppression of ${target}, using reply-to email ${replyEmail}.${location}${ticketSentence}`;
      break;
    case "final_notice":
      subject = `Final Notice: Deletion Request [${referenceId}]${ticket}`;
      message = `${auth.followUpPrefix}This is a Final Notice regarding the request to delete or suppress ${target}. Please confirm completion within 7 calendar days. If you do not confirm, a formal complaint may be filed with the ${jurisdiction.regulatorName} at ${jurisdiction.regulatorUrl}. The reply-to email is ${replyEmail}.${location}${ticketSentence}`;
      break;
    default: {
      const exhaustive: never = input.kind;
      throw new Error(`Unsupported follow-up kind: ${exhaustive}`);
    }
  }

  const body = [
    `To the ${entityName} Privacy / Compliance Team,`,
    "",
    message,
    "",
    "Any details supplied in this request may be used solely to locate and delete or suppress the identified record. They must not be used to create, enrich, or sell a profile, or for any other purpose.",
    "",
    `Please reference [${referenceId}] in your written response.`,
  ].join("\n");

  const draft = commonDraft(
    referenceId,
    to,
    subject,
    body,
    jurisdiction,
    disclosure,
    auth.capacityNote,
  );

  if (isTierA && observedCandidate && observedTarget) {
    const dynamicText = [
      observedTarget.displayName ?? "",
      observedTarget.observedLocation ?? "",
      observedTarget.replyContact,
    ].join("\n");

    assertAntiEnrichmentBoundary(
      [draft.subject, draft.body, draft.mailtoUrl ?? ""].join("\n"),
      input.person,
      observedCandidate,
      {
        replyContact: replyEmail,
        context: `draftFollowUpEmail(${input.brokerId}, ${input.kind})`,
        ignoredSubstrings: [
          input.brokerName,
          input.legalEntityName ?? "",
          to,
          profileUrl ?? "",
        ],
        dynamicText,
      },
    );
  }

  return draft;
}
