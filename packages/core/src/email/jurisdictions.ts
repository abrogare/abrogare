/** Jurisdiction-specific language and regulator details for privacy requests. */
import { toUsStateCode } from "../brokers/us-states.js";

export interface JurisdictionInfo {
  readonly id: string;
  readonly label: string;
  readonly statuteName: string;
  readonly citation: string;
  readonly legalDemandText: string;
  readonly idRefusalText: string;
  readonly responseDeadlineDays: number;
  /** Optional statutory business-day deadline to confirm receipt (e.g., 10 business days under 11 CCR § 7021(a)). */
  readonly confirmReceiptBusinessDays?: number;
  /** Optional statutory business-day deadline to honor opt-out of sale/sharing (e.g., 15 business days under 11 CCR § 7026(f)). */
  readonly optOutBusinessDays?: number;
  /** Optional maximum extended calendar deadline with notice (e.g., 90 days under Cal. Civ. Code § 1798.130(a)(2)). */
  readonly extendedDeadlineDays?: number;
  readonly regulatorName: string;
  readonly regulatorUrl: string;
  readonly extraPortalNote?: string;
  /** Optional ISO YYYY-MM-DD effective date when a newly enacted statute enters into force. */
  readonly effectiveDate?: string;
  /** Optional IANA timezone for local midnight effective-date evaluation (defaults to UTC). */
  readonly effectiveTimeZone?: string;
}

type StateJurisdiction = Readonly<{
  code: string;
  state: string;
  statuteName: string;
  citation: string;
  regulatorName: string;
  regulatorUrl: string;
  effectiveDate?: string;
  effectiveTimeZone?: string;
}>;

const STATE_JURISDICTIONS: readonly StateJurisdiction[] = [
  {
    code: "CA",
    state: "California",
    statuteName: "California Consumer Privacy Act (CCPA / CPRA) & Delete Act",
    citation:
      "Cal. Civ. Code §§ 1798.105, 1798.120, 1798.121, 1798.130, 1798.99.80-89; 11 CCR §§ 7021, 7026, 7027, 7612-7621",
    regulatorName: "California Privacy Protection Agency (CalPrivacy / CPPA)",
    regulatorUrl: "https://cppa.ca.gov/webapplications/complaint",
  },
  {
    code: "CO",
    state: "Colorado",
    statuteName: "Colorado Privacy Act",
    citation: "C.R.S. § 6-1-1306",
    regulatorName: "Colorado Attorney General",
    regulatorUrl: "https://coag.gov/file-complaint/",
  },
  {
    code: "CT",
    state: "Connecticut",
    statuteName: "Connecticut Data Privacy Act",
    citation: "Conn. Gen. Stat. § 42-518",
    regulatorName: "Connecticut Attorney General",
    regulatorUrl: "https://portal.ct.gov/ag/common/complaint-form-landing-page",
  },
  {
    code: "DE",
    state: "Delaware",
    statuteName: "Delaware Personal Data Privacy Act",
    citation: "6 Del. C. § 12D-104",
    regulatorName: "Delaware Department of Justice",
    regulatorUrl: "https://attorneygeneral.delaware.gov/fraud/cmu/complaint/",
  },
  {
    code: "IA",
    state: "Iowa",
    statuteName: "Iowa Consumer Data Protection Act",
    citation: "Iowa Code § 715D.3",
    regulatorName: "Iowa Attorney General",
    regulatorUrl: "https://www.iowaattorneygeneral.gov/for-consumers/file-a-consumer-complaint",
  },
  {
    code: "IN",
    state: "Indiana",
    statuteName: "Indiana Consumer Data Protection Act",
    citation: "Ind. Code § 24-15-3-1",
    regulatorName: "Indiana Attorney General",
    regulatorUrl: "https://www.in.gov/attorneygeneral/consumer-protection-division/file-a-complaint/",
  },
  {
    code: "KY",
    state: "Kentucky",
    statuteName: "Kentucky Consumer Data Protection Act",
    citation: "KRS 367.3615",
    regulatorName: "Kentucky Attorney General",
    regulatorUrl: "https://www.ag.ky.gov/Resources/Consumer-Resources/Consumers/Pages/Consumer-Complaints.aspx",
  },
  {
    code: "LA",
    state: "Louisiana",
    statuteName: "Louisiana Data Privacy Act",
    citation: "La. R.S. 51:1780.1–1780.5",
    regulatorName: "Louisiana Attorney General",
    regulatorUrl: "https://ag.state.la.us/Complaint/ConsumerDispute",
    effectiveDate: "2027-01-01",
    effectiveTimeZone: "America/Chicago",
  },
  {
    code: "MD",
    state: "Maryland",
    statuteName: "Maryland Online Data Privacy Act",
    citation: "Md. Code, Com. Law § 14-4605",
    regulatorName: "Maryland Attorney General",
    regulatorUrl: "https://www.marylandattorneygeneral.gov/Pages/CPD/Complaint.aspx",
  },
  {
    code: "MN",
    state: "Minnesota",
    statuteName: "Minnesota Consumer Data Privacy Act",
    citation: "Minn. Stat. § 325O.05",
    regulatorName: "Minnesota Attorney General",
    regulatorUrl: "https://www.ag.state.mn.us/office/complaint.asp",
  },
  {
    code: "MT",
    state: "Montana",
    statuteName: "Montana Consumer Data Privacy Act",
    citation: "MCA § 30-14-2808",
    regulatorName: "Montana Department of Justice",
    regulatorUrl: "https://dojmt.gov/office-of-consumer-protection/consumer-complaints/",
  },
  {
    code: "NE",
    state: "Nebraska",
    statuteName: "Nebraska Data Privacy Act",
    citation: "Neb. Rev. Stat. § 87-1107",
    regulatorName: "Nebraska Attorney General",
    regulatorUrl: "https://ago.nebraska.gov/constituent-complaint-form",
  },
  {
    code: "NH",
    state: "New Hampshire",
    statuteName: "New Hampshire Privacy Act",
    citation: "RSA 507-H:4",
    regulatorName: "New Hampshire Attorney General",
    regulatorUrl: "https://www.doj.nh.gov/citizens/consumer-protection-antitrust-bureau",
  },
  {
    code: "NJ",
    state: "New Jersey",
    statuteName: "New Jersey Data Privacy Act",
    citation: "N.J.S.A. 56:8-166.10",
    regulatorName: "New Jersey Division of Consumer Affairs",
    regulatorUrl: "https://www.njconsumeraffairs.gov/Pages/Consumer-Complaints.aspx",
  },
  {
    code: "OK",
    state: "Oklahoma",
    statuteName: "Oklahoma Consumer Data Privacy Act",
    citation: "75A O.S. §§ 300–320",
    regulatorName: "Oklahoma Attorney General",
    regulatorUrl: "https://oklahoma.gov/oag/about/divisions/cpu.html",
    effectiveDate: "2027-01-01",
    effectiveTimeZone: "America/Chicago",
  },
  {
    code: "OR",
    state: "Oregon",
    statuteName: "Oregon Consumer Privacy Act",
    citation: "ORS 646A.574",
    regulatorName: "Oregon Department of Justice",
    regulatorUrl: "https://www.doj.state.or.us/consumer-protection/contact-us/",
  },
  {
    code: "RI",
    state: "Rhode Island",
    statuteName: "Rhode Island Data Transparency and Privacy Protection Act",
    citation: "R.I. Gen. Laws § 6-48.1-5",
    regulatorName: "Rhode Island Attorney General",
    regulatorUrl: "https://riag.ri.gov/about-our-office/divisions-and-units/civil-division/public-protection/consumer-protection",
  },
  {
    code: "TN",
    state: "Tennessee",
    statuteName: "Tennessee Information Protection Act",
    citation: "Tenn. Code Ann. § 47-18-3304",
    regulatorName: "Tennessee Attorney General",
    regulatorUrl: "https://www.tn.gov/attorneygeneral/working-for-tennessee/consumer/file-a-complaint.html",
  },
  {
    code: "TX",
    state: "Texas",
    statuteName: "Texas Data Privacy and Security Act",
    citation: "Tex. Bus. & Com. Code § 541.051",
    regulatorName: "Texas Attorney General",
    regulatorUrl: "https://www.texasattorneygeneral.gov/consumer-protection/file-consumer-complaint",
  },
  {
    code: "UT",
    state: "Utah",
    statuteName: "Utah Consumer Privacy Act",
    citation: "Utah Code § 13-61-201",
    regulatorName: "Utah Division of Consumer Protection",
    regulatorUrl: "https://dcp.utah.gov/complaints.html",
  },
  {
    code: "VA",
    state: "Virginia",
    statuteName: "Virginia Consumer Data Protection Act",
    citation: "Va. Code § 59.1-577",
    regulatorName: "Virginia Attorney General",
    regulatorUrl: "https://www.oag.state.va.us/consumer-protection/index.php/file-a-complaint",
  },
];

const STATE_DEMAND =
  "I request deletion of personal data about me that you are required to delete and opt out of the sale of my personal data and, where applicable, its use for targeted advertising or sharing. Please confirm the action taken or explain any applicable limitation.";
const CALIFORNIA_DEMAND =
  "I request deletion of personal data about me (including inferences) and opt out of the sale or sharing of my personal information. Direct service providers and contractors to delete my data, suppress future re-sale/re-sharing, confirm receipt within 10 business days, and honor opt-out within 15 business days.";
const GDPR_DEMAND =
  "I request erasure of my personal data where the right applies and object to processing for direct marketing, including any related profiling. Please notify recipients where required and confirm the action taken.";
const GENERAL_DEMAND =
  "Please delete personal data about me under your published privacy policy and applicable law, and stop selling or sharing it, including for targeted advertising. Please confirm the action taken.";
const ID_REFUSAL =
  "I can provide information reasonably necessary to verify my request, but I do not consent to providing a government-issued ID unless it is legally required and proportionate. Please offer a less intrusive verification method and explain the legal basis for any additional information requested.";

const stateEntries: JurisdictionInfo[] = STATE_JURISDICTIONS.map((state) => ({
  id: `us-${state.code.toLowerCase()}`,
  label: `${state.state} (${state.code})`,
  statuteName: state.statuteName,
  citation: state.citation,
  legalDemandText: state.code === "CA" ? CALIFORNIA_DEMAND : STATE_DEMAND,
  idRefusalText: ID_REFUSAL,
  responseDeadlineDays: 45,
  ...(state.code === "CA"
    ? {
        confirmReceiptBusinessDays: 10,
        optOutBusinessDays: 15,
        extendedDeadlineDays: 90,
        extraPortalNote: "California DROP: https://privacy.ca.gov/drop/",
      }
    : {}),
  regulatorName: state.regulatorName,
  regulatorUrl: state.regulatorUrl,
  ...(state.effectiveDate ? { effectiveDate: state.effectiveDate } : {}),
  ...(state.effectiveTimeZone ? { effectiveTimeZone: state.effectiveTimeZone } : {}),
}));

const JURISDICTIONS: readonly JurisdictionInfo[] = [
  ...stateEntries,
  {
    id: "us-general",
    label: "United States (other states)",
    statuteName: "Broker privacy policy, voluntary opt-out commitments, and applicable consumer protection law",
    citation: "Broker's published privacy policy and applicable consumer protection law, including FTC Act § 5",
    legalDemandText: GENERAL_DEMAND,
    idRefusalText: ID_REFUSAL,
    responseDeadlineDays: 30,
    regulatorName: "Federal Trade Commission",
    regulatorUrl: "https://reportfraud.ftc.gov/",
  },
  {
    id: "eu",
    label: "European Union / EEA",
    statuteName: "EU / EEA General Data Protection Regulation (GDPR)",
    citation: "Regulation (EU) 2016/679, Articles 3(2), 17, 19, and 21",
    legalDemandText: GDPR_DEMAND,
    idRefusalText: ID_REFUSAL,
    responseDeadlineDays: 30,
    regulatorName: "European Data Protection Board — national data protection authorities",
    regulatorUrl: "https://www.edpb.europa.eu/about-edpb/about-edpb/members_en",
  },
  {
    id: "uk",
    label: "United Kingdom",
    statuteName: "UK General Data Protection Regulation (UK GDPR)",
    citation: "UK GDPR, Articles 17, 19, and 21",
    legalDemandText: GDPR_DEMAND,
    idRefusalText: ID_REFUSAL,
    responseDeadlineDays: 30,
    regulatorName: "UK Information Commissioner's Office (ICO)",
    regulatorUrl: "https://ico.org.uk/make-a-complaint/",
  },
  {
    id: "ca-pipeda",
    label: "Canada (PIPEDA)",
    statuteName: "Personal Information Protection and Electronic Documents Act (PIPEDA)",
    citation: "Personal Information Protection and Electronic Documents Act",
    legalDemandText: GENERAL_DEMAND,
    idRefusalText: ID_REFUSAL,
    responseDeadlineDays: 30,
    regulatorName: "Office of the Privacy Commissioner of Canada",
    regulatorUrl: "https://www.priv.gc.ca/en/report-a-concern/file-a-formal-privacy-complaint/",
  },
  {
    id: "ca-qc",
    label: "Quebec (Law 25)",
    statuteName: "Quebec Law 25 (Act respecting the protection of personal information in the private sector)",
    citation: "Act respecting the protection of personal information in the private sector",
    legalDemandText: GENERAL_DEMAND,
    idRefusalText: ID_REFUSAL,
    responseDeadlineDays: 30,
    regulatorName: "Commission d'accès à l'information du Québec",
    regulatorUrl: "https://www.cai.gouv.qc.ca/en/",
  },
  {
    id: "general",
    label: "International / unspecified",
    statuteName: "Published privacy policy and applicable local privacy law",
    citation: "Broker's published privacy policy and applicable opt-out-of-sale or sharing commitments",
    legalDemandText: GENERAL_DEMAND,
    idRefusalText: ID_REFUSAL,
    responseDeadlineDays: 30,
    regulatorName: "Federal Trade Commission or local privacy authority",
    regulatorUrl: "https://reportfraud.ftc.gov/",
  },
];

const JURISDICTION_BY_ID = new Map(
  JURISDICTIONS.map((jurisdiction) => [jurisdiction.id, jurisdiction]),
);

const EEA_COUNTRY_CODES = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR",
  "HU", "IS", "IE", "IT", "LV", "LI", "LT", "LU", "MT", "NL", "NO", "PL",
  "PT", "RO", "SK", "SI", "ES", "SE",
]);

function normalize(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function isCanada(country: string): boolean {
  return country === "ca" || country === "canada";
}

const US_COUNTRY_NAMES = new Set(["us", "usa", "united states", "united states of america"]);

export function isUnitedStates(country: string): boolean {
  return US_COUNTRY_NAMES.has(normalize(country));
}

/** Return all registered jurisdiction options in stable display order. */
export function listJurisdictions(): readonly JurisdictionInfo[] {
  return JURISDICTIONS;
}

/** Find a registered jurisdiction by ID, or return undefined for an unknown ID. */
export function getJurisdiction(id: string): JurisdictionInfo | undefined {
  return JURISDICTION_BY_ID.get(id.trim().toLowerCase());
}

function formatIsoDateInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const year = parts.find((p) => p.type === "year")?.value ?? "";
  const month = parts.find((p) => p.type === "month")?.value ?? "";
  const day = parts.find((p) => p.type === "day")?.value ?? "";
  return `${year}-${month}-${day}`;
}

/** Return true when a jurisdiction statute is in force on the given date in its local timezone. */
export function isJurisdictionInForce(
  jurisdiction: JurisdictionInfo,
  now: Date = new Date(),
): boolean {
  if (!jurisdiction.effectiveDate) return true;
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    return false;
  }
  const localDate = formatIsoDateInTimeZone(now, jurisdiction.effectiveTimeZone ?? "UTC");
  return localDate >= jurisdiction.effectiveDate;
}

/** Infer the most relevant jurisdiction from the first address, or use the global fallback. */
export function inferJurisdiction(
  addresses?: ReadonlyArray<{ state?: string; country?: string }>,
  now: Date = new Date(),
): JurisdictionInfo {
  const address = addresses?.[0];
  const state = address?.state?.trim() ?? "";
  const normalizedState = normalize(state);
  const country = normalize(address?.country);

  if (isCanada(country)) {
    return getJurisdiction(normalizedState === "qc" || normalizedState === "quebec" ? "ca-qc" : "ca-pipeda")!;
  }
  if (country === "uk" || country === "gb" || country === "united kingdom") {
    return getJurisdiction("uk")!;
  }
  if (EEA_COUNTRY_CODES.has(country.toUpperCase())) {
    return getJurisdiction("eu")!;
  }

  const stateCode = toUsStateCode(state);
  if (stateCode && (!country || isUnitedStates(country))) {
    const matched = getJurisdiction(`us-${stateCode.toLowerCase()}`);
    if (matched && isJurisdictionInForce(matched, now)) {
      return matched;
    }
    return getJurisdiction("us-general")!;
  }
  if (isUnitedStates(country)) return getJurisdiction("us-general")!;

  // Quebec is recognizable from a province value even if country was not provided.
  if (!country && (normalizedState === "qc" || normalizedState === "quebec")) {
    return getJurisdiction("ca-qc")!;
  }
  return getJurisdiction("general")!;
}

/** Use a valid in-force explicit choice, otherwise infer from the supplied addresses. */
export function resolveJurisdiction(
  id?: string,
  addresses?: ReadonlyArray<{ state?: string; country?: string }>,
  now: Date = new Date(),
): JurisdictionInfo {
  const explicit = id ? getJurisdiction(id) : undefined;
  if (explicit && isJurisdictionInForce(explicit, now)) {
    return explicit;
  }
  return inferJurisdiction(addresses, now);
}
