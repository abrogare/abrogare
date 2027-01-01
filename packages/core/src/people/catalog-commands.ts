import { randomBytes } from "node:crypto";
import type { PeopleStore } from "./store.js";
import type { BrokerExclusion, CustomBroker, Household } from "./types.js";
import {
  findTierACoveredAdapterIds,
  parseCppaRegistryCsv,
  resolveActiveTierBCatalog,
  resolveBrokerTarget,
  type ParseCppaRegistryCsvOptions,
} from "../brokers/catalog.js";
import type { TierBCatalogSnapshot } from "../brokers/catalog-schema.js";

const SIMPLE_EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateStrictHttpsUrl(raw: string | null | undefined, label: string): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (hasControlChar(trimmed) || trimmed.length > 512) {
    throw new Error(`${label} must be a valid HTTPS URL (max 512 characters).`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid HTTPS URL (include https://).`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials.`);
  }
  if (!parsed.hostname || !parsed.hostname.includes(".")) {
    throw new Error(`${label} must include a valid hostname.`);
  }
  return parsed.toString();
}

export function validateBrokerEmail(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed.length > 254 || hasControlChar(trimmed) || !SIMPLE_EMAIL_RE.test(trimmed)) {
    throw new Error("Compliance email must be a valid email address with no control characters.");
  }
  return trimmed;
}

function normalizeOptionalText(
  raw: string | null | undefined,
  maxLen: number,
  label: string,
): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLen) {
    throw new Error(`${label} must be at most ${maxLen} characters.`);
  }
  return trimmed;
}

/**
 * Generates an opaque, cryptographically random ID (`custom-<16 hex chars>`)
 * so private custom broker names never leak into plaintext `.runs.jsonl` audit
 * logs, URLs, or exports.
 */
function buildCustomBrokerId(_name: string, existingIds: Set<string>): string {
  for (let i = 0; i < 16; i += 1) {
    const candidate = `custom-${randomBytes(8).toString("hex")}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `custom-${randomBytes(12).toString("hex")}`;
}

export interface CustomBrokerInput {
  name: string;
  legalEntityName?: string | null;
  website?: string | null;
  privacyUrl?: string | null;
  complianceEmail?: string | null;
  notes?: string | null;
}

export interface CustomBrokerPatch {
  name?: string;
  legalEntityName?: string | null;
  website?: string | null;
  privacyUrl?: string | null;
  complianceEmail?: string | null;
  notes?: string | null;
}

export async function listCustomBrokers(store: PeopleStore): Promise<CustomBroker[]> {
  const household = await store.load();
  return [...(household.customBrokers ?? [])];
}

export async function addCustomBroker(
  store: PeopleStore,
  input: CustomBrokerInput,
): Promise<CustomBroker> {
  const name = normalizeOptionalText(input.name, 160, "Broker name");
  if (!name) {
    throw new Error("Broker name is required.");
  }
  const legalEntityName = normalizeOptionalText(input.legalEntityName, 200, "Legal entity name");
  const website = validateStrictHttpsUrl(input.website, "Website URL");
  const privacyUrl = validateStrictHttpsUrl(input.privacyUrl, "Privacy / opt-out URL");
  const complianceEmail = validateBrokerEmail(input.complianceEmail);
  const notes = normalizeOptionalText(input.notes, 500, "Notes");

  if (!website && !privacyUrl && !complianceEmail) {
    throw new Error("Provide at least one contact method: website, privacy URL, or compliance email.");
  }

  let record!: CustomBroker;
  await store.update((household) => {
    const existing = household.customBrokers ?? [];
    const existingIds = new Set(existing.map((b) => b.id));
    const now = new Date().toISOString();

    record = {
      id: buildCustomBrokerId(name, existingIds),
      name,
      ...(legalEntityName ? { legalEntityName } : {}),
      ...(website ? { website } : {}),
      ...(privacyUrl ? { privacyUrl } : {}),
      ...(complianceEmail ? { complianceEmail } : {}),
      ...(notes ? { notes } : {}),
      createdAt: now,
      updatedAt: now,
    };
    return { ...household, customBrokers: [...existing, record] };
  });
  return record;
}

export async function editCustomBroker(
  store: PeopleStore,
  brokerId: string,
  patch: CustomBrokerPatch,
): Promise<CustomBroker> {
  let updated!: CustomBroker;
  await store.update((household) => {
    const existing = household.customBrokers ?? [];
    const current = existing.find((b) => b.id === brokerId);
    if (!current) {
      throw new Error(`Custom broker not found: ${brokerId}`);
    }
    updated = withCustomBrokerPatch(current, patch);
    return { ...household, customBrokers: existing.map((b) => (b.id === brokerId ? updated : b)) };
  });
  return updated;
}

function withCustomBrokerPatch(current: CustomBroker, patch: CustomBrokerPatch): CustomBroker {
  const nextName =
    patch.name !== undefined
      ? normalizeOptionalText(patch.name, 160, "Broker name")
      : current.name;
  if (!nextName) {
    throw new Error("Broker name is required.");
  }

  const nextLegalEntityName =
    patch.legalEntityName !== undefined
      ? normalizeOptionalText(patch.legalEntityName, 200, "Legal entity name")
      : current.legalEntityName;
  const nextWebsite =
    patch.website !== undefined
      ? validateStrictHttpsUrl(patch.website, "Website URL")
      : current.website;
  const nextPrivacyUrl =
    patch.privacyUrl !== undefined
      ? validateStrictHttpsUrl(patch.privacyUrl, "Privacy / opt-out URL")
      : current.privacyUrl;
  const nextComplianceEmail =
    patch.complianceEmail !== undefined
      ? validateBrokerEmail(patch.complianceEmail)
      : current.complianceEmail;
  const nextNotes =
    patch.notes !== undefined
      ? normalizeOptionalText(patch.notes, 500, "Notes")
      : current.notes;

  if (!nextWebsite && !nextPrivacyUrl && !nextComplianceEmail) {
    throw new Error("Provide at least one contact method: website, privacy URL, or compliance email.");
  }

  return {
    id: current.id,
    name: nextName,
    ...(nextLegalEntityName ? { legalEntityName: nextLegalEntityName } : {}),
    ...(nextWebsite ? { website: nextWebsite } : {}),
    ...(nextPrivacyUrl ? { privacyUrl: nextPrivacyUrl } : {}),
    ...(nextComplianceEmail ? { complianceEmail: nextComplianceEmail } : {}),
    ...(nextNotes ? { notes: nextNotes } : {}),
    createdAt: current.createdAt,
    updatedAt: new Date().toISOString(),
  };
}

export async function deleteCustomBroker(store: PeopleStore, brokerId: string): Promise<boolean> {
  let isDeleted = false;
  await store.update((household) => {
    const existing = household.customBrokers ?? [];
    const nextCustom = existing.filter((b) => b.id !== brokerId);
    if (nextCustom.length === existing.length) return undefined;

    isDeleted = true;
    const nextExclusions = (household.excludedBrokers ?? []).filter((e) => e.brokerId !== brokerId);
    return { ...household, customBrokers: nextCustom, excludedBrokers: nextExclusions };
  });
  return isDeleted;
}

export async function listExcludedBrokers(store: PeopleStore): Promise<BrokerExclusion[]> {
  const household = await store.load();
  return [...(household.excludedBrokers ?? [])];
}

export async function excludeBroker(
  store: PeopleStore,
  brokerId: string,
  reason?: string | null,
): Promise<BrokerExclusion> {
  const trimmedId = brokerId.trim();
  if (!trimmedId || trimmedId.length > 80) {
    throw new Error("Invalid brokerId.");
  }
  const normalizedReason = normalizeOptionalText(reason, 240, "Exclusion reason");

  const record: BrokerExclusion = {
    brokerId: trimmedId,
    ...(normalizedReason ? { reason: normalizedReason } : {}),
    excludedAt: new Date().toISOString(),
  };
  await store.update((household) => {
    if (!resolveBrokerTarget(trimmedId, household)) {
      throw new Error(`Broker not found: ${trimmedId}`);
    }
    const existing = household.excludedBrokers ?? [];
    return {
      ...household,
      excludedBrokers: [...existing.filter((e) => e.brokerId !== trimmedId), record],
    };
  });
  return record;
}

export async function restoreExcludedBroker(
  store: PeopleStore,
  brokerId: string,
): Promise<boolean> {
  let isRestored = false;
  await store.update((household) => {
    const existing = household.excludedBrokers ?? [];
    const nextExclusions = existing.filter((e) => e.brokerId !== brokerId);
    if (nextExclusions.length === existing.length) return undefined;

    isRestored = true;
    return { ...household, excludedBrokers: nextExclusions };
  });
  return isRestored;
}

export function isBrokerExcluded(
  household: Household | null | undefined,
  brokerId: string,
): boolean {
  const exclusions = household?.excludedBrokers;
  if (!exclusions || exclusions.length === 0) return false;
  const excludedSet = new Set(exclusions.map((e) => e.brokerId));
  if (excludedSet.has(brokerId)) return true;

  // Enforce exclusions consistently across linked Tier A <-> Tier B aliases.
  const target = resolveBrokerTarget(brokerId, household);
  if (!target) return false;
  if (target.tier !== "tier_a") {
    const coveredTierA = findTierACoveredAdapterIds(target);
    if (coveredTierA.some((id) => excludedSet.has(id))) return true;
  } else {
    const activeTierB = resolveActiveTierBCatalog(household);
    for (const entry of activeTierB.entries) {
      if (excludedSet.has(entry.id) && entry.tierAAdapterIds.includes(brokerId)) {
        return true;
      }
    }
  }
  return false;
}

export async function importTierBCatalogFromCsv(
  store: PeopleStore,
  csvText: string,
  options: ParseCppaRegistryCsvOptions = {},
): Promise<TierBCatalogSnapshot> {
  const snapshot = parseCppaRegistryCsv(csvText, options);
  await store.update((household) => ({ ...household, tierBCatalogOverride: snapshot }));
  return snapshot;
}

export async function resetTierBCatalogOverride(store: PeopleStore): Promise<boolean> {
  let isReset = false;
  await store.update((household) => {
    if (!household.tierBCatalogOverride) return undefined;
    isReset = true;
    const updated: Household = { ...household };
    delete updated.tierBCatalogOverride;
    return updated;
  });
  return isReset;
}
