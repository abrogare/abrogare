import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { PiiProfile } from "../pii.js";
import type { PeopleStore } from "./store.js";
import {
  DropStatusSchema,
  MAX_FORMER_NAMES,
  MAX_FORMER_NAME_LENGTH,
  type AuthorizationRole,
  type BrokerEmailRequest,
  type DismissedCandidate,
  type DropStatus,
  type DropTracking,
  type Household,
  type PersonRecord,
  type RelationshipEdge,
  type RelationshipType,
} from "./types.js";
import { normalizeProfileUrlForDismissal } from "../brokers/matching.js";
import { rescorePendingMatchSnapshot } from "../brokers/pending-matches.js";
import { computeDropAmendUnlockAt } from "../email/cppa-compliance.js";

/**
 * Fields accepted for creating/editing a PersonRecord — shared by both the
 * CLI (apps/cli/src/args.ts) and the web GUI (apps/web), which each have
 * their own way of collecting these (flags vs a form) but must funnel into
 * this one implementation so household mutation logic isn't duplicated.
 */
export interface PersonFieldsInput {
  firstName?: string;
  lastName?: string;
  middleName?: string | null;
  formerNames?: string[];
  emails?: string[];
  phones?: string[];
  addresses?: { street: string; city: string; state: string; zip: string }[];
  dateOfBirth?: string | null;
  notes?: string | null;
  authorizationRole?: AuthorizationRole | null;
  writtenPermissionOnFile?: boolean | null;
  authorizedAgentName?: string | null;
  authorizedAgentEmail?: string | null;
  authorizedAgentTradeName?: string | null;
  writtenPermissionSignedAt?: string | null;
}

export interface DropTrackingPatchInput {
  submittedAt?: string | null;
  residencyVerified?: boolean;
  lastDropStatus?: DropStatus | null;
  authorizedAgentDisclosed?: boolean;
  notes?: string | null;
}

// eslint-disable-next-line no-control-regex
const DROP_NOTES_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const DropTrackingPatchSchema = z
  .object({
    submittedAt: z.string().datetime().nullable().optional(),
    residencyVerified: z.boolean().optional(),
    lastDropStatus: DropStatusSchema.nullable().optional(),
    authorizedAgentDisclosed: z.boolean().optional(),
    notes: z
      .string()
      .max(500)
      .refine((v) => !DROP_NOTES_CONTROL_CHAR_RE.test(v), "Notes must not contain control characters")
      .nullable()
      .optional(),
  })
  .strict();

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Validation error thrown when `formerNames` violates bounds, type, or control-character checks.
 * Always uses fixed messages that never echo raw input.
 */
export class FormerNameValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FormerNameValidationError";
  }
}

/**
 * Validates, trims, collapses whitespace, and case-insensitively deduplicates
 * `formerNames`. Validation errors use fixed messages that never echo raw input.
 */
export function normalizeFormerNames(values: readonly string[] | undefined): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values)) {
    throw new FormerNameValidationError("Former names must be a list of text strings.");
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") {
      throw new FormerNameValidationError("Former names must be text strings.");
    }
    if (DROP_NOTES_CONTROL_CHAR_RE.test(raw)) {
      throw new FormerNameValidationError("Former names must not contain control characters.");
    }
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (!cleaned) continue;
    if (cleaned.length > MAX_FORMER_NAME_LENGTH) {
      throw new FormerNameValidationError(
        `Former name entry exceeds maximum length (${MAX_FORMER_NAME_LENGTH} characters).`,
      );
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(cleaned);
    if (deduped.length > MAX_FORMER_NAMES) {
      throw new FormerNameValidationError(
        `At most ${MAX_FORMER_NAMES} former names may be stored per person.`,
      );
    }
  }
  return deduped;
}

export async function addPerson(
  store: PeopleStore,
  fields: PersonFieldsInput & { firstName: string; lastName: string },
): Promise<PersonRecord> {
  const household = await store.load();

  const newPerson: PersonRecord = {
    id: randomUUID(),
    firstName: fields.firstName,
    lastName: fields.lastName,
    middleName: normalizeOptionalString(fields.middleName),
    formerNames: normalizeFormerNames(fields.formerNames),
    emails: fields.emails ?? [],
    phones: fields.phones ?? [],
    addresses: fields.addresses?.map((a) => ({ ...a, country: "US" })) ?? [],
    dateOfBirth: normalizeOptionalString(fields.dateOfBirth),
    notes: normalizeOptionalString(fields.notes),
    ...(fields.authorizationRole ? { authorizationRole: fields.authorizationRole } : {}),
    ...(typeof fields.writtenPermissionOnFile === "boolean"
      ? { writtenPermissionOnFile: fields.writtenPermissionOnFile }
      : {}),
    ...(normalizeOptionalString(fields.authorizedAgentName)
      ? { authorizedAgentName: normalizeOptionalString(fields.authorizedAgentName) }
      : {}),
    ...(normalizeOptionalString(fields.authorizedAgentEmail)
      ? { authorizedAgentEmail: normalizeOptionalString(fields.authorizedAgentEmail) }
      : {}),
    ...(normalizeOptionalString(fields.authorizedAgentTradeName)
      ? { authorizedAgentTradeName: normalizeOptionalString(fields.authorizedAgentTradeName) }
      : {}),
    ...(normalizeOptionalString(fields.writtenPermissionSignedAt)
      ? { writtenPermissionSignedAt: normalizeOptionalString(fields.writtenPermissionSignedAt) }
      : {}),
    brokerRunHistory: {},
    dismissedCandidates: [],
  };

  await store.save({ ...household, people: [...household.people, newPerson] });
  return newPerson;
}

export async function editPerson(
  store: PeopleStore,
  id: string,
  fields: PersonFieldsInput,
): Promise<PersonRecord> {
  const household = await store.load();
  const existing = household.people.find((p) => p.id === id);
  if (!existing) {
    throw new Error(`Person not found: ${id}`);
  }

  const updated: PersonRecord = {
    ...existing,
    ...(fields.firstName !== undefined && { firstName: fields.firstName }),
    ...(fields.lastName !== undefined && { lastName: fields.lastName }),
    ...(fields.middleName !== undefined && {
      middleName: normalizeOptionalString(fields.middleName),
    }),
    ...(fields.formerNames !== undefined && {
      formerNames: normalizeFormerNames(fields.formerNames),
    }),
    ...(fields.emails !== undefined && { emails: fields.emails }),
    ...(fields.phones !== undefined && { phones: fields.phones }),
    ...(fields.addresses !== undefined && {
      addresses: fields.addresses.map((a) => ({ ...a, country: "US" })),
    }),
    ...(fields.dateOfBirth !== undefined && {
      dateOfBirth: normalizeOptionalString(fields.dateOfBirth),
    }),
    ...(fields.notes !== undefined && { notes: normalizeOptionalString(fields.notes) }),
    ...(fields.authorizationRole !== undefined && {
      authorizationRole: fields.authorizationRole ?? undefined,
    }),
    ...(fields.writtenPermissionOnFile !== undefined && {
      writtenPermissionOnFile:
        typeof fields.writtenPermissionOnFile === "boolean"
          ? fields.writtenPermissionOnFile
          : undefined,
    }),
    ...(fields.authorizedAgentName !== undefined && {
      authorizedAgentName: normalizeOptionalString(fields.authorizedAgentName),
    }),
    ...(fields.authorizedAgentEmail !== undefined && {
      authorizedAgentEmail: normalizeOptionalString(fields.authorizedAgentEmail),
    }),
    ...(fields.authorizedAgentTradeName !== undefined && {
      authorizedAgentTradeName: normalizeOptionalString(fields.authorizedAgentTradeName),
    }),
    ...(fields.writtenPermissionSignedAt !== undefined && {
      writtenPermissionSignedAt: normalizeOptionalString(fields.writtenPermissionSignedAt),
    }),
  };

  const people = household.people.map((p) => (p.id === id ? updated : p));
  await store.save({ ...household, people });
  return updated;
}

/**
 * Updates a household member's California Delete Act DROP tracking record
 * inside the encrypted vault, validating official 11 CCR § 7614(b)(2) status
 * codes and automatically computing the 45-day amend/cancel unlock date
 * (11 CCR § 7620(d)).
 */
export async function updatePersonDropTracking(
  store: PeopleStore,
  personId: string,
  patch: DropTrackingPatchInput,
): Promise<PersonRecord> {
  const validated = DropTrackingPatchSchema.parse(patch);
  const household = await store.load();
  const existing = household.people.find((p) => p.id === personId);
  if (!existing) {
    throw new Error(`Person not found: ${personId}`);
  }

  const prev = existing.dropTracking;
  const submittedAt =
    validated.submittedAt === undefined
      ? prev?.submittedAt
      : validated.submittedAt === null
        ? undefined
        : validated.submittedAt;
  const lastDropStatus =
    validated.lastDropStatus === undefined
      ? prev?.lastDropStatus ?? (submittedAt ? "submitted" : undefined)
      : validated.lastDropStatus === null
        ? undefined
        : validated.lastDropStatus;
  const notes =
    validated.notes === undefined
      ? prev?.notes
      : normalizeOptionalString(validated.notes);

  const nextTracking: DropTracking = {
    ...(submittedAt ? { submittedAt } : {}),
    residencyVerified: validated.residencyVerified ?? prev?.residencyVerified ?? false,
    ...(submittedAt ? { canAmendOrCancelAt: computeDropAmendUnlockAt(submittedAt) } : {}),
    ...(lastDropStatus ? { lastDropStatus } : {}),
    authorizedAgentDisclosed:
      validated.authorizedAgentDisclosed ?? prev?.authorizedAgentDisclosed ?? false,
    ...(notes ? { notes } : {}),
    updatedAt: new Date().toISOString(),
  };

  const updated: PersonRecord = {
    ...existing,
    dropTracking: nextTracking,
  };

  const people = household.people.map((p) => (p.id === personId ? updated : p));
  await store.save({ ...household, people });
  return updated;
}

/**
 * Deletes a person and any relationship edges referencing them so the
 * saved Household always satisfies HouseholdSchema's referential integrity.
 */
export async function deletePerson(store: PeopleStore, id: string): Promise<void> {
  const household = await store.load();
  const exists = household.people.some((p) => p.id === id);
  if (!exists) {
    throw new Error(`Person not found: ${id}`);
  }

  const people = household.people.filter((p) => p.id !== id);
  const relationships = household.relationships.filter(
    (edge) => edge.personA !== id && edge.personB !== id,
  );
  await store.save({ ...household, people, relationships });
}

export async function listPeople(store: PeopleStore): Promise<PersonRecord[]> {
  const household = await store.load();
  return household.people;
}

export async function listRelationships(store: PeopleStore): Promise<RelationshipEdge[]> {
  const household = await store.load();
  return household.relationships;
}

export async function linkPeople(
  store: PeopleStore,
  personA: string,
  personB: string,
  type: RelationshipType,
): Promise<void> {
  const household = await store.load();
  const ids = new Set(household.people.map((p) => p.id));

  if (!ids.has(personA)) throw new Error(`Person not found: ${personA}`);
  if (!ids.has(personB)) throw new Error(`Person not found: ${personB}`);

  await store.save({
    ...household,
    relationships: [...household.relationships, { personA, personB, type }],
  });
}

export async function unlinkPeople(
  store: PeopleStore,
  personA: string,
  personB: string,
  type?: RelationshipType,
): Promise<void> {
  const household = await store.load();
  const matches = (edge: RelationshipEdge) => {
    const samePair =
      (edge.personA === personA && edge.personB === personB) ||
      (edge.personA === personB && edge.personB === personA);
    if (!samePair) return false;
    return type === undefined || edge.type === type;
  };

  const remaining = household.relationships.filter((edge) => !matches(edge));
  if (remaining.length === household.relationships.length) {
    throw new Error(`Relationship not found between ${personA} and ${personB}`);
  }

  await store.save({ ...household, relationships: remaining });
}

export async function saveBrokerEmailRequest(
  store: PeopleStore,
  personId: string,
  brokerId: string,
  emailRequest: BrokerEmailRequest,
): Promise<PersonRecord> {
  const household = withBrokerEmailRequest(await store.load(), personId, brokerId, emailRequest);
  await store.save(household);
  return household.people.find((p) => p.id === personId)!;
}

/** The household with this email request on the person's broker entry. Does not save. */
export function withBrokerEmailRequest(
  household: Household,
  personId: string,
  brokerId: string,
  emailRequest: BrokerEmailRequest,
): Household {
  const existing = household.people.find((p) => p.id === personId);
  if (!existing) {
    throw new Error(`Person not found: ${personId}`);
  }

  const prevHistory = existing.brokerRunHistory[brokerId];
  const isSubmittedEmailState = emailRequest.state !== "bounced";
  const nextStatus =
    isSubmittedEmailState &&
    (!prevHistory?.lastStatus || prevHistory.lastStatus === "dry_run_match_found")
      ? "submitted"
      : (prevHistory?.lastStatus ?? "dry_run_match_found");
  const nextEntry = {
    ...prevHistory,
    lastRunAt: prevHistory?.lastRunAt ?? emailRequest.lastUpdatedAt,
    lastStatus: nextStatus,
    emailRequest,
  };
  if (isSubmittedEmailState) {
    delete nextEntry.pendingMatches;
  }
  const updated: PersonRecord = {
    ...existing,
    brokerRunHistory: {
      ...existing.brokerRunHistory,
      [brokerId]: nextEntry,
    },
  };

  return { ...household, people: household.people.map((p) => (p.id === personId ? updated : p)) };
}

/** The household with only this email request changed. The broker entry must exist. */
export function withOnlyEmailRequest(
  household: Household,
  personId: string,
  brokerId: string,
  emailRequest: BrokerEmailRequest,
): Household {
  return {
    ...household,
    people: household.people.map((person) =>
      person.id === personId
        ? {
            ...person,
            brokerRunHistory: {
              ...person.brokerRunHistory,
              [brokerId]: { ...person.brokerRunHistory[brokerId]!, emailRequest },
            },
          }
        : person,
    ),
  };
}

/**
 * Identifies one state of a request. It changes when a letter is sent, a reply is
 * saved, or the user changes the status. It is a hash, so it reveals nothing.
 */
export function emailRequestVersion(request: BrokerEmailRequest | undefined): string {
  const parts = request
    ? [request.ref, request.state, request.messageId ?? null, request.lastUpdatedAt]
    : null;
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export interface SentLetterRecord {
  /** The request to save, with the date and Message-ID of the letter. */
  request: BrokerEmailRequest;
  /** The request as it was when the letter was written. Missing if there was none. */
  basedOn?: BrokerEmailRequest;
}

function isSameRequest(a: BrokerEmailRequest | undefined, b: BrokerEmailRequest | undefined): boolean {
  // Saving drops undefined fields, so they do not count as a difference.
  const plain = (request: BrokerEmailRequest | undefined) => JSON.parse(JSON.stringify(request ?? null)) as unknown;
  return isDeepStrictEqual(plain(a), plain(b));
}

/**
 * Whether at most the result of opening its confirmation link changed. That keeps
 * `lastUpdatedAt`, but a letter, a reply, or a status change by the user does not.
 */
function isSameExceptLink(a: BrokerEmailRequest | undefined, b: BrokerEmailRequest | undefined): boolean {
  return a?.ref === b?.ref && a?.messageId === b?.messageId && a?.lastUpdatedAt === b?.lastUpdatedAt;
}

/**
 * Saves a letter that was sent. Sending takes a while, so if the request changed
 * in the meantime, the newer status is kept and only the Message-ID is added.
 * `lastUpdatedAt` then stays the same, because device sync uses it to pick the
 * newer copy. If the request was replaced or removed, or a later letter was sent
 * and saved first, nothing is saved. A letter that starts a new request still
 * replaces the old one if only the old confirmation link was opened.
 *
 * Returns true if the vault now has the letter's status. Saving the same letter
 * again changes nothing. Run this inside the lock that guards the vault.
 */
export async function saveSentLetter(
  store: PeopleStore,
  personId: string,
  brokerId: string,
  letter: SentLetterRecord,
): Promise<boolean> {
  const { request, basedOn } = letter;
  const household = await store.load();
  const person = household.people.find((entry) => entry.id === personId);
  if (!person) return false;

  const current = person.brokerRunHistory[brokerId]?.emailRequest;
  if (current && current.messageId === request.messageId) {
    return emailRequestVersion(current) === emailRequestVersion(request);
  }
  const startsNewRequest = request.ref !== basedOn?.ref;
  if (isSameRequest(current, basedOn) || (startsNewRequest && isSameExceptLink(current, basedOn))) {
    await store.save(withBrokerEmailRequest(household, personId, brokerId, request));
    return true;
  }
  if (current?.ref === request.ref && current.messageId === basedOn?.messageId) {
    const updated = { ...current, messageId: request.messageId };
    await store.save(withOnlyEmailRequest(household, personId, brokerId, updated));
  }
  return false;
}

export interface DismissCandidateInput {
  brokerId: string;
  candidateId: string;
  profileUrl?: string;
  observedName?: string;
  observedCity?: string;
  observedState?: string;
  observedAgeRange?: string;
  observedRelatives?: string[];
  reason?: string;
  dismissedAt?: string;
}

function syncPendingMatchesAfterDismissalChange(
  person: PersonRecord,
  household: Household,
): PersonRecord {
  const historyEntries = Object.entries(person.brokerRunHistory ?? {});
  if (historyEntries.length === 0) return person;

  const profile = personToPiiProfile(person, household);
  let changed = false;
  const nextHistory: PersonRecord["brokerRunHistory"] = { ...person.brokerRunHistory };

  for (const [bId, entry] of historyEntries) {
    if (!entry?.pendingMatches || entry.pendingMatches.candidates.length === 0) continue;
    const rescored = rescorePendingMatchSnapshot(
      entry.pendingMatches,
      profile,
      bId,
      person.dismissedCandidates ?? [],
    );
    let nextStatus = entry.lastStatus;
    if (entry.lastStatus === "dry_run_match_found" || entry.lastStatus === "no_match_found") {
      nextStatus = rescored.hasEligibleActiveMatch ? "dry_run_match_found" : "no_match_found";
    }
    nextHistory[bId] = {
      ...entry,
      lastStatus: nextStatus,
      pendingMatches: rescored.snapshot,
    };
    changed = true;
  }

  return changed ? { ...person, brokerRunHistory: nextHistory } : person;
}

/**
 * Records a broker candidate as "Not a match" inside the person's encrypted
 * household record. Deduplicates by (brokerId, candidateId) or
 * (brokerId, normalized profileUrl).
 */
export async function dismissCandidate(
  store: PeopleStore,
  personId: string,
  input: DismissCandidateInput,
): Promise<PersonRecord> {
  const household = await store.load();
  const existing = household.people.find((p) => p.id === personId);
  if (!existing) {
    throw new Error(`Person not found: ${personId}`);
  }

  const normalizedUrl = normalizeProfileUrlForDismissal(input.profileUrl);
  const entry: DismissedCandidate = {
    brokerId: input.brokerId.trim(),
    candidateId: input.candidateId.trim(),
    ...(input.profileUrl?.trim() ? { profileUrl: input.profileUrl.trim() } : {}),
    ...(input.observedName?.trim() ? { observedName: input.observedName.trim() } : {}),
    ...(input.observedCity?.trim() ? { observedCity: input.observedCity.trim() } : {}),
    ...(input.observedState?.trim() ? { observedState: input.observedState.trim() } : {}),
    ...(input.observedAgeRange?.trim() ? { observedAgeRange: input.observedAgeRange.trim() } : {}),
    observedRelatives: (input.observedRelatives ?? [])
      .map((r) => r.trim())
      .filter((r) => r.length > 0)
      .slice(0, 12),
    dismissedAt: input.dismissedAt ?? new Date().toISOString(),
    ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 160) } : {}),
  };

  const prev = existing.dismissedCandidates ?? [];
  const filtered = prev.filter((item) => {
    if (item.brokerId !== entry.brokerId) return true;
    if (item.candidateId === entry.candidateId) return false;
    if (normalizedUrl && normalizeProfileUrlForDismissal(item.profileUrl) === normalizedUrl) {
      return false;
    }
    return true;
  });

  const updated = syncPendingMatchesAfterDismissalChange(
    {
      ...existing,
      dismissedCandidates: [...filtered, entry],
    },
    household,
  );

  const people = household.people.map((p) => (p.id === personId ? updated : p));
  await store.save({ ...household, people });
  return updated;
}

/**
 * Removes a previously dismissed candidate (undo "Not a match").
 */
export async function restoreDismissedCandidate(
  store: PeopleStore,
  personId: string,
  brokerId: string,
  candidateId: string,
  profileUrl?: string,
): Promise<PersonRecord> {
  const household = await store.load();
  const existing = household.people.find((p) => p.id === personId);
  if (!existing) {
    throw new Error(`Person not found: ${personId}`);
  }

  const normalizedUrl = normalizeProfileUrlForDismissal(profileUrl);
  const prev = existing.dismissedCandidates ?? [];
  const remaining = prev.filter((item) => {
    if (item.brokerId !== brokerId) return true;
    if (item.candidateId === candidateId) return false;
    if (normalizedUrl && normalizeProfileUrlForDismissal(item.profileUrl) === normalizedUrl) {
      return false;
    }
    return true;
  });

  const updated = syncPendingMatchesAfterDismissalChange(
    {
      ...existing,
      dismissedCandidates: remaining,
    },
    household,
  );

  const people = household.people.map((p) => (p.id === personId ? updated : p));
  await store.save({ ...household, people });
  return updated;
}

export async function listDismissedCandidates(
  store: PeopleStore,
  personId: string,
  brokerId?: string,
): Promise<DismissedCandidate[]> {
  const household = await store.load();
  const existing = household.people.find((p) => p.id === personId);
  if (!existing) {
    throw new Error(`Person not found: ${personId}`);
  }
  const all = existing.dismissedCandidates ?? [];
  return brokerId ? all.filter((item) => item.brokerId === brokerId) : all;
}

/**
 * Converts a stored PersonRecord into the PiiProfile shape consumed by
 * runRemoval() and scoreCandidate(). When `household` is provided, directly
 * linked household members (never unrelated housemates) are projected into
 * `relatives` so local candidate scoring uses relationship data without
 * sending it to any broker.
 */
export function personToPiiProfile(person: PersonRecord, household?: Household): PiiProfile {
  let relatives: string[] = [];
  if (household) {
    const linkedIds = new Set<string>();
    for (const edge of household.relationships) {
      if (edge.personA === person.id) linkedIds.add(edge.personB);
      if (edge.personB === person.id) linkedIds.add(edge.personA);
    }
    relatives = household.people
      .filter((p) => linkedIds.has(p.id))
      .map((p) => {
        const mid = p.middleName?.trim();
        return mid ? `${p.firstName} ${mid} ${p.lastName}` : `${p.firstName} ${p.lastName}`;
      });
  }

  return {
    firstName: person.firstName,
    lastName: person.lastName,
    middleName: person.middleName,
    ...(person.formerNames && person.formerNames.length > 0
      ? { formerNames: person.formerNames }
      : {}),
    dateOfBirth: person.dateOfBirth,
    emails: person.emails,
    phones: person.phones,
    addresses: person.addresses,
    relatives,
  };
}
