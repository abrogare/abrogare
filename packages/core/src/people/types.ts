import { z } from "zod";
import { TierBCatalogSnapshotSchema } from "../brokers/catalog-schema.js";

/**
 * Types for the persistent, multi-person household PII store.
 *
 * DESIGN NOTE — physical isolation over application-level ACLs (per project
 * decision 2026-09-09): each unrelated top-level "household" gets its own
 * separate encrypted store instance (own file, own BWS secret) rather than
 * one shared database with row-level access control. A deployment serving
 * several unrelated people just constructs multiple PeopleStore instances
 * pointed at different backing files/secrets. This means there is no shared
 * storage layer where an access-control bug could leak one household's PII
 * into another's — isolation is structural, not logical.
 */

const uuidSchema = z.string().uuid();
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const noControlChars = (value: string): boolean => !CONTROL_CHAR_RE.test(value);

function isValidIsoCalendarDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export const EmailRequestStateSchema = z.enum([
  "sent",
  "received",
  "wants_id",
  "wants_details",
  "use_form",
  "click_link",
  "refused",
  "final_notice_sent",
  "escalated",
  "done_claimed",
  "no_record",
  "bounced",
]);

export type EmailRequestState = z.infer<typeof EmailRequestStateSchema>;

export const BrokerEmailRequestSchema = z.object({
  ref: z.string().regex(/^req-[0-9a-f]{8}$/),
  state: EmailRequestStateSchema,
  sentAt: z.string().datetime(), // ISO 8601
  dueAt: z.string().datetime(), // ISO 8601
  brokerTicketId: z.string().max(80).optional(),
  refusalCount: z.number().int().nonnegative().default(0),
  lastUpdatedAt: z.string().datetime(), // ISO 8601
  /** How the request was dispatched ("manual" via mailto/copy or automated "smtp"). */
  transport: z.enum(["manual", "smtp"]).optional(),
  /** RFC 5322 Message-ID of the outbound email for In-Reply-To / References threading. */
  messageId: z.string().max(256).optional(),
  /** Per-broker reply alias used when sent (kept strictly inside the encrypted vault). */
  replyAlias: z.string().email().max(254).optional(),
  /** Last IMAP Message-ID classified to prevent duplicate refusalCount increments. */
  lastReplyMessageId: z.string().max(256).optional(),
  /** Jurisdiction ID used when the request was sent (e.g. "us-ca", "us-va"). */
  jurisdictionId: z.string().max(32).optional(),
  /**
   * Verified broker-observed target bound to this Tier A email request so
   * follow-up emails reference the exact listing originally reviewed — even
   * after server restarts or vault locks (stored strictly inside encrypted vault).
   */
  observedTarget: z
    .object({
      // Same limits as PendingMatchCandidateSchema, so any listing under review can be recorded.
      candidateId: z.string().max(200).optional(),
      profileUrl: z.string().max(1024).optional(),
      observedName: z.string().max(200).optional(),
      observedCity: z.string().max(120).optional(),
      observedState: z.string().max(40).optional(),
    })
    .optional(),
  /**
   * Domain-verified https:// confirmation URL extracted from a broker's IMAP
   * reply (stored strictly inside the encrypted vault — never logged to disk).
   */
  pendingConfirmationUrl: z.string().url().max(2048).optional(),
  /** ISO timestamp when a trusted confirmation link completed verification. */
  confirmationLinkVerifiedAt: z.string().datetime().optional(),
  /** Latest confirmation-link verification status for this email thread. */
  confirmationLinkStatus: z.enum(["pending", "confirmed", "blocked", "failed"]).optional(),
});

export type BrokerEmailRequest = z.infer<typeof BrokerEmailRequestSchema>;

export const BrokerVerificationStateSchema = z.enum([
  "verified_gone",
  "reappeared",
  "still_listed",
  "cascade_covered",
]);

export type BrokerVerificationState = z.infer<typeof BrokerVerificationStateSchema>;

export const BrokerVerificationRecordSchema = z.object({
  state: BrokerVerificationStateSchema,
  verifiedAt: z.string().datetime(),
  verifiedGoneAt: z.string().datetime().optional(),
  reappearedAt: z.string().datetime().optional(),
  verificationCount: z.number().int().nonnegative().default(0),
  reappearanceCount: z.number().int().nonnegative().default(0),
  cascadeSourceBrokerId: z.string().trim().min(1).max(80).optional(),
  cascadePortalName: z.string().trim().min(1).max(160).optional(),
  proofSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

export type BrokerVerificationRecord = z.infer<typeof BrokerVerificationRecordSchema>;

export const PendingMatchSignalSchema = z.object({
  field: z.string().max(40),
  weight: z.number(),
  matched: z.boolean(),
  observed: z.string().max(200).optional(),
});

export type PendingMatchSignal = z.infer<typeof PendingMatchSignalSchema>;

/**
 * Bounded candidate match snapshot persisted strictly inside the AES-256-GCM
 * encrypted household vault (`brokerRunHistory[brokerId].pendingMatches`) so
 * users can inspect, dismiss ("Not me"), or draft removal requests across page
 * reloads, vault locks, container restarts, and background scheduled scans.
 *
 * NEVER written to plaintext JSONL audit logs and NEVER exposed via MCP tools.
 */
export const PendingMatchCandidateSchema = z.object({
  candidateId: z.string().trim().min(1).max(200),
  profileUrl: z.string().max(1024).optional(),
  observedName: z.string().max(200).optional(),
  observedAge: z.number().int().min(0).max(130).optional(),
  observedAgeRange: z.string().max(40).optional(),
  observedStreet: z.string().max(200).optional(),
  observedCity: z.string().max(120).optional(),
  observedState: z.string().max(40).optional(),
  observedZip: z.string().max(20).optional(),
  observedPhone: z.string().max(60).optional(),
  observedEmail: z.string().max(254).optional(),
  observedRelatives: z.array(z.string().max(120)).max(20).default([]),
  priorAddresses: z.array(z.string().max(160)).max(12).default([]),
  score: z.number().min(0).max(1),
  matchedFields: z.array(z.string().max(40)).max(20).default([]),
  signals: z.array(PendingMatchSignalSchema).max(20).default([]),
  matchedName: z.string().max(200).optional(),
  dismissed: z.boolean().optional(),
  doppelgangerMatch: z
    .object({
      fromBrokerId: z.string().max(80),
      reasons: z.array(z.string().max(160)).max(8),
    })
    .optional(),
});

export type PendingMatchCandidate = z.infer<typeof PendingMatchCandidateSchema>;

export const PendingMatchSnapshotSchema = z.object({
  capturedAt: z.string().datetime(),
  candidates: z.array(PendingMatchCandidateSchema).max(25),
});

export type PendingMatchSnapshot = z.infer<typeof PendingMatchSnapshotSchema>;

/**
 * Record of a broker candidate that the user explicitly marked "Not a match"
 * ("Not me"). Stored strictly inside the encrypted household store — never
 * written to plaintext run logs.
 *
 * Used in two ways:
 *   1. Exact same-broker suppression: future searches on the same broker ignore
 *      this candidateId / normalized profileUrl so it never re-appears as an
 *      eligible match or opt-out target.
 *   2. Cross-broker doppelgänger intelligence: non-user observed facts (middle
 *      name/initial, city/state, age, relatives) transparently penalize and
 *      flag matching doppelgänger listings on OTHER brokers without ever
 *      hard-hiding them or penalizing facts that belong to the real user.
 */
export const DismissedCandidateSchema = z.object({
  brokerId: z.string().min(1),
  candidateId: z.string().min(1),
  profileUrl: z.string().optional(),
  observedName: z.string().optional(),
  observedCity: z.string().optional(),
  observedState: z.string().optional(),
  observedAgeRange: z.string().optional(),
  observedRelatives: z.array(z.string()).default([]),
  dismissedAt: z.string().datetime(),
  reason: z.string().max(160).optional(),
});

export type DismissedCandidate = z.infer<typeof DismissedCandidateSchema>;

export const AUTHORIZATION_ROLES = ["self", "minor_child", "authorized_adult"] as const;
export type AuthorizationRole = (typeof AUTHORIZATION_ROLES)[number];
export const AuthorizationRoleSchema = z.enum(AUTHORIZATION_ROLES);

/**
 * Official CalPrivacy / CPPA DROP deletion response codes (11 CCR § 7614(b)(2))
 * plus initial "submitted" tracking state.
 */
export const DROP_STATUSES = [
  "submitted",
  "record_deleted",
  "record_opted_out_of_sale",
  "record_exempted",
  "record_not_found",
] as const;
export type DropStatus = (typeof DROP_STATUSES)[number];
export const DropStatusSchema = z.enum(DROP_STATUSES);

export const DropTrackingSchema = z.object({
  submittedAt: z.string().datetime().optional(),
  residencyVerified: z.boolean().default(false),
  /** Date after which consumer may amend or cancel a DROP request (submittedAt + 45 days per 11 CCR § 7620(d)). */
  canAmendOrCancelAt: z.string().datetime().optional(),
  lastDropStatus: DropStatusSchema.optional(),
  /** Whether authorized-agent full name, email, and trade name were disclosed in DROP (11 CCR § 7621(b)). */
  authorizedAgentDisclosed: z.boolean().default(false),
  notes: z.string().max(500).refine(noControlChars, "Notes must not contain control characters").optional(),
  updatedAt: z.string().datetime().optional(),
});

export type DropTracking = z.infer<typeof DropTrackingSchema>;

export const MAX_FORMER_NAMES = 10;
export const MAX_FORMER_NAME_LENGTH = 120;

export const FormerNameSchema = z
  .string()
  .refine(noControlChars, "Former names must not contain control characters")
  .transform((v) => v.replace(/\s+/g, " ").trim())
  .pipe(z.string().min(1).max(MAX_FORMER_NAME_LENGTH));

export const PersonRecordSchema = z.object({
  id: uuidSchema,
  firstName: z.string(),
  lastName: z.string(),
  middleName: z.string().optional(),
  /** Encrypted maiden names, previous legal names, or aliases used for local scoring and bounded search. */
  formerNames: z.array(FormerNameSchema).max(MAX_FORMER_NAMES).default([]),
  dateOfBirth: z.string().optional(), // ISO 8601 date
  /**
   * Legal capacity in which Abrogare submits opt-out/deletion requests for this
   * household member. Defaults logically to "self" when omitted.
   *   - "self": primary user acting for themselves
   *   - "minor_child": parent or legal guardian acting for a minor child
   *   - "authorized_adult": authorized agent acting for an adult with explicit permission
   */
  authorizationRole: AuthorizationRoleSchema.optional(),
  /**
   * For "authorized_adult" profiles, records locally whether signed written
   * permission (e.g. per Cal. 11 CCR § 7063) is on file.
   */
  writtenPermissionOnFile: z.boolean().optional(),
  /** Optional Authorized Agent identity metadata (11 CCR §§ 7063, 7621(b)) — vault-only. */
  authorizedAgentName: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .refine(noControlChars, "Agent name must not contain control characters")
    .optional(),
  authorizedAgentEmail: z.string().trim().email().max(254).optional(),
  authorizedAgentTradeName: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .refine(noControlChars, "Agent trade name must not contain control characters")
    .optional(),
  /** ISO date (YYYY-MM-DD) when signed written permission was executed. */
  writtenPermissionSignedAt: z
    .string()
    .refine(isValidIsoCalendarDate, "Must be a valid YYYY-MM-DD calendar date")
    .optional(),
  /** Optional California Delete Act DROP tracking record — vault-only. */
  dropTracking: DropTrackingSchema.optional(),
  emails: z.array(z.string().email()).default([]),
  phones: z.array(z.string()).default([]),
  addresses: z
    .array(
      z.object({
        street: z.string(),
        city: z.string(),
        state: z.string(),
        zip: z.string(),
        country: z.string().default("US"),
      }),
    )
    .default([]),
  /**
   * Free-text notes about this person, e.g. "Ex-spouse, do not contact" —
   * never sent to any broker, local reference only.
   */
  notes: z.string().optional(),
  /**
   * Compact per-broker rollup of the last run against this broker, keyed by
   * brokerId. This is the scheduler's source of truth for "is a re-check
   * due" (see scheduling/scheduler.ts) — a full audit trail of every run
   * lives separately in the non-PII JSONL run log
   * (see logging/run-logger.ts), which this deliberately does NOT
   * duplicate. Only the single most recent outcome per broker is kept here,
   * since that's all "is this due" needs, and it keeps the encrypted store
   * from growing unboundedly with history on every scheduled run.
   */
  brokerRunHistory: z
    .record(
      z.string(),
      z.object({
        lastRunAt: z.string(), // ISO 8601
        lastStatus: z.string(),
        emailRequest: BrokerEmailRequestSchema.optional(),
        verification: BrokerVerificationRecordSchema.optional(),
        pendingMatches: PendingMatchSnapshotSchema.optional(),
      }),
    )
    .default({}),
  /**
   * Candidates explicitly marked as "Not a match" by the user. Always stored
   * inside the encrypted household store; never written to plaintext logs.
   */
  dismissedCandidates: z.array(DismissedCandidateSchema).default([]),
});

export type PersonRecord = z.infer<typeof PersonRecordSchema>;

/**
 * Typed relationship edge between two people in the SAME household store.
 * Deliberately does not support a free-text fallback: a relative you don't
 * want a full PersonRecord for should not be represented here at all (add
 * them as a minimal PersonRecord with just a name if you want them tracked,
 * or omit — see docs/PEOPLE_STORE.md for the rationale).
 */
export const RELATIONSHIP_TYPES = ["spouse", "parent", "child", "sibling", "other"] as const;
export type RelationshipType = (typeof RELATIONSHIP_TYPES)[number];

export const RelationshipEdgeSchema = z
  .object({
    personA: uuidSchema,
    personB: uuidSchema,
    type: z.enum(RELATIONSHIP_TYPES),
  })
  .refine((edge) => edge.personA !== edge.personB, {
    message: "personA and personB must be different people (no self-relationships)",
  });

export type RelationshipEdge = z.infer<typeof RelationshipEdgeSchema>;

export const EmailTransportSettingsSchema = z.object({
  providerPreset: z.enum(["purelymail", "migadu", "fastmail", "custom"]).optional(),
  smtpHost: z.string().trim().max(253).optional(),
  smtpPort: z.number().int().min(1).max(65535).optional(),
  smtpSecurity: z.enum(["tls", "starttls"]).optional(),
  imapHost: z.string().trim().max(253).optional(),
  imapPort: z.number().int().min(1).max(65535).optional(),
  username: z.string().trim().max(254).optional(),
  fromAddress: z.string().trim().email().max(254).optional(),
  /** Stored only inside the AES-256-GCM / BWS vault; never returned in API responses. */
  password: z.string().max(512).optional(),
  imapPassword: z.string().max(512).optional(),
  aliasStrategy: z
    .enum(["none", "plus_subaddress", "symbolic_subaddress", "domain_prefix"])
    .optional(),
  aliasDomain: z.string().trim().max(253).optional(),
  aliasPrefix: z.string().trim().max(32).optional(),
  maxEmailsPerDay: z.number().int().min(1).max(500).optional(),
  /** Opt-in domain-bound automatic confirmation-link verification (default: false — fail-closed). */
  confirmLinksAutomatically: z.boolean().optional(),
});

export type EmailTransportSettings = z.infer<typeof EmailTransportSettingsSchema>;

export const BrokerThrottleSettingsSchema = z.object({
  minDelayMs: z.number().int().min(0).max(120_000).optional(),
  jitterMs: z.number().int().min(0).max(60_000).optional(),
  cooldownMinutes: z.number().int().min(0).max(240).optional(),
});

export type BrokerThrottleSettings = z.infer<typeof BrokerThrottleSettingsSchema>;

export const SchedulerSettingsSchema = z.object({
  /** Opt-in built-in recurring search-only re-scan scheduler (default: false). */
  enabled: z.boolean().optional(),
  /** Minutes between automatic due-check wakeups (15 min – 7 days; default: 360 = 6h). */
  tickIntervalMinutes: z.number().int().min(15).max(10_080).optional(),
  /** Household override for broker re-check cadence in days (7 – 365; default: 100). */
  recheckIntervalDays: z.number().int().min(7).max(365).optional(),
  /** Also sync IMAPS broker email replies during scheduled ticks when IMAPS is configured. */
  syncImapReplies: z.boolean().optional(),
  /** Keep unattended search-only scheduled scans running after UI idle auto-lock (manual Lock still stops all scans; default: true). */
  keepRunningWhenLocked: z.boolean().optional(),
  /** Optional allowlist of Tier A broker IDs; empty/omitted checks all non-excluded live adapters. */
  includeBrokerIds: z.array(z.string().trim().min(1).max(80)).max(64).optional(),
});

export type SchedulerSettings = z.infer<typeof SchedulerSettingsSchema>;

export const SyncSettingsSchema = z.object({
  backend: z.enum(["none", "folder", "webdav", "s3"]).optional(),
  folderPath: z.string().trim().max(512).optional(),
  fileName: z.string().trim().max(128).optional(),
  webdavUrl: z.string().trim().max(512).optional(),
  webdavUsername: z.string().trim().max(254).optional(),
  /** Stored only inside the AES-256-GCM / BWS vault; never returned in API responses. */
  webdavPassword: z.string().max(512).optional(),
  s3Endpoint: z.string().trim().max(512).optional(),
  s3Bucket: z.string().trim().max(128).optional(),
  s3Region: z.string().trim().max(64).optional(),
  s3ObjectKey: z.string().trim().max(128).optional(),
  s3AccessKeyId: z.string().trim().max(256).optional(),
  /** Stored only inside the AES-256-GCM / BWS vault; never returned in API responses. */
  s3SecretAccessKey: z.string().max(512).optional(),
  deviceId: z.string().trim().max(80).optional(),
  lastSyncedRevision: z.number().int().min(0).optional(),
  lastSyncedAt: z.string().datetime().optional(),
});

export type SyncSettings = z.infer<typeof SyncSettingsSchema>;

export const HouseholdSettingsSchema = z.object({
  builtinSolverEnabled: z.boolean().optional(),
  flaresolverrUrl: z.string().trim().max(256).optional(),
  flaresolverrTimeoutMs: z.number().int().min(10_000).max(300_000).optional(),
  turnstileSolverUrl: z.string().trim().max(256).optional(),
  allowPaywallBypass: z.boolean().optional(),
  strictNameOnlySearch: z.boolean().optional(),
  sessionIdleMinutes: z.number().int().min(0).max(1440).optional(),
  emailTransport: EmailTransportSettingsSchema.optional(),
  brokerThrottle: BrokerThrottleSettingsSchema.optional(),
  scheduler: SchedulerSettingsSchema.optional(),
  sync: SyncSettingsSchema.optional(),
});

export type HouseholdSettings = z.infer<typeof HouseholdSettingsSchema>;

export const CustomBrokerSchema = z.object({
  id: z.string().regex(/^custom-[a-z0-9][a-z0-9-]{0,62}$/),
  name: z.string().trim().min(1).max(160),
  legalEntityName: z.string().trim().min(1).max(200).optional(),
  website: z.string().url().max(512).optional(),
  privacyUrl: z.string().url().max(512).optional(),
  complianceEmail: z.string().trim().email().max(254).optional(),
  notes: z.string().max(500).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type CustomBroker = z.infer<typeof CustomBrokerSchema>;

export const BrokerExclusionSchema = z.object({
  brokerId: z.string().trim().min(1).max(80),
  reason: z.string().trim().max(240).optional(),
  excludedAt: z.string().datetime(),
});

export type BrokerExclusion = z.infer<typeof BrokerExclusionSchema>;

export const ReplyReviewCandidateSchema = z.object({
  personId: z.string().uuid(),
  brokerId: z.string().min(1).max(80),
  ref: z.string().regex(/^req-[0-9a-f]{8}$/),
});

export type ReplyReviewCandidate = z.infer<typeof ReplyReviewCandidateSchema>;

/**
 * One decision about a broker reply: applied to the only request it fits, or
 * answered by the user. Decisions are never removed or rewritten, so every
 * device reaches the same result in whatever order they sync.
 */
export const ReplyDecisionSchema = z.object({
  kind: z.enum(["applied", "assigned", "dismissed"]),
  /** The request the reply was given to. Absent for "None of these". */
  ref: z.string().regex(/^req-[0-9a-f]{8}$/).optional(),
  /** Equals the request's `lastUpdatedAt` when the reply changed it. */
  decidedAt: z.string().datetime(),
  /** The request before this reply changed it, so a device-sync conflict can be undone. */
  before: z
    .object({
      state: EmailRequestStateSchema,
      refusalCount: z.number().int().nonnegative(),
      lastUpdatedAt: z.string().datetime(),
    })
    .optional(),
  /** A later answer replaced this one after a device-sync conflict. */
  isReplaced: z.literal(true).optional(),
});

export type ReplyDecision = z.infer<typeof ReplyDecisionSchema>;

/**
 * What was decided about one broker reply, or that it waits for the user. It
 * outlives the request, so the same email can never change a second one. Holds
 * no message text, subject, or address.
 */
export const ReplyReviewSchema = z.object({
  id: z.string().regex(/^reply-[0-9a-f]{32}$/),
  /** Follows from `decisions`. Pending when there are none, or when two devices disagree. */
  status: z.enum(["pending", "applied", "assigned", "dismissed"]),
  candidates: z.array(ReplyReviewCandidateSchema).min(1),
  /** The request the reply belongs to, once applied or assigned. Follows from `decisions`. */
  assignedRef: z.string().regex(/^req-[0-9a-f]{8}$/).optional(),
  decisions: z.array(ReplyDecisionSchema).optional(),
  senderDomain: z.string().max(253).optional(),
  receivedAt: z.string().datetime().optional(),
  createdAt: z.string().datetime(),
});

export type ReplyReview = z.infer<typeof ReplyReviewSchema>;

export const PrivacyShieldEntrySchema = z.object({
  completedAt: z.string().datetime(),
  notes: z.string().trim().max(240).optional(),
  nextReviewAt: z.string().datetime().optional(),
});

export type PrivacyShieldEntry = z.infer<typeof PrivacyShieldEntrySchema>;

export const HouseholdSchema = z
  .object({
    people: z.array(PersonRecordSchema).default([]),
    relationships: z.array(RelationshipEdgeSchema).default([]),
    settings: HouseholdSettingsSchema.optional(),
    customBrokers: z.array(CustomBrokerSchema).optional(),
    excludedBrokers: z.array(BrokerExclusionSchema).optional(),
    replyReviews: z.array(ReplyReviewSchema).optional(),
    tierBCatalogOverride: TierBCatalogSnapshotSchema.optional(),
    privacyShieldProgress: z.record(z.string(), PrivacyShieldEntrySchema).optional(),
    lastBackupAt: z.string().datetime().optional(),
    /** Vault-only 32-byte AES-256 key (base64) for encrypting on-disk screenshot proof artifacts. Never exposed via API. */
    proofKey: z.string().min(32).max(128).optional(),
    /** Vault-only 32-byte AES-256 key (base64) for encrypting operational SQLite engine payloads. Never exposed via API. */
    engineDbKey: z.string().min(32).max(128).optional(),
  })
  .superRefine((household, ctx) => {
    const seenIds = new Set<string>();
    for (const person of household.people) {
      if (seenIds.has(person.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate person id in household: ${person.id}`,
        });
      }
      seenIds.add(person.id);
    }

    for (const edge of household.relationships) {
      if (!seenIds.has(edge.personA)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Relationship references unknown personA id: ${edge.personA}`,
        });
      }
      if (!seenIds.has(edge.personB)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Relationship references unknown personB id: ${edge.personB}`,
        });
      }
    }

    const seenCustomBrokerIds = new Set<string>();
    for (const custom of household.customBrokers ?? []) {
      if (seenCustomBrokerIds.has(custom.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate custom broker id in household: ${custom.id}`,
        });
      }
      seenCustomBrokerIds.add(custom.id);
    }

    const seenExclusionIds = new Set<string>();
    for (const exclusion of household.excludedBrokers ?? []) {
      if (seenExclusionIds.has(exclusion.brokerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate excluded broker id in household: ${exclusion.brokerId}`,
        });
      }
      seenExclusionIds.add(exclusion.brokerId);
    }
  });

export type Household = z.infer<typeof HouseholdSchema>;
