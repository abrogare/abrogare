import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import {
  DEFAULT_SCRYPT_PARAMS,
  deriveKeyFromPassphrase,
  type EncryptedEnvelope,
  type ScryptKdfParams,
} from "../people/crypto.js";
import { mergeReplyReviews, undoRejectedReplies } from "../people/reply-review-commands.js";
import {
  HouseholdSchema,
  type BrokerEmailRequest,
  type BrokerExclusion,
  type CustomBroker,
  type Household,
  type PersonRecord,
  type PrivacyShieldEntry,
  type RelationshipEdge,
} from "../people/types.js";

export const SYNC_ENVELOPE_FORMAT = "abrogare-sync-v1" as const;
const ALGORITHM = "aes-256-gcm";
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const SALT_LENGTH = 16;

export interface SyncEnvelopeV1 {
  format: typeof SYNC_ENVELOPE_FORMAT;
  /** Opaque per-device identifier (UUID; never a hostname or username). */
  deviceId: string;
  /** Strictly monotonic revision counter for optimistic concurrency & rollback detection. */
  revision: number;
  /** Remote revision observed prior to this write (0 for initial snapshot). */
  parentRevision: number;
  /** ISO-8601 UTC timestamp when sealed. */
  updatedAt: string;
  kdf: ScryptKdfParams & { salt: string };
  envelope: EncryptedEnvelope;
}

function buildSyncAad(meta: {
  format: string;
  deviceId: string;
  revision: number;
  parentRevision: number;
  updatedAt: string;
}): Buffer {
  return Buffer.from(
    `${meta.format}|device=${meta.deviceId}|rev=${meta.revision}|parent=${meta.parentRevision}|ts=${meta.updatedAt}`,
    "utf8",
  );
}

async function deriveSyncAesKey(
  passphrase: string,
  salt: Buffer,
  kdf: Readonly<ScryptKdfParams>,
): Promise<Buffer> {
  if (!passphrase || passphrase.length < 8) {
    throw new Error("Sync passphrase must be at least 8 characters.");
  }
  const masterKey = await deriveKeyFromPassphrase(passphrase, salt, kdf);
  return Buffer.from(
    hkdfSync("sha256", masterKey, salt, Buffer.from("abrogare-sync-v1-aes-gcm", "utf8"), KEY_LENGTH),
  );
}

export async function sealSyncEnvelope(params: {
  household: Household;
  passphrase: string;
  deviceId: string;
  revision: number;
  parentRevision: number;
  updatedAt?: string;
}): Promise<SyncEnvelopeV1> {
  if (!Number.isInteger(params.revision) || params.revision < 1) {
    throw new Error(`Sync revision must be a positive integer, got ${params.revision}`);
  }
  if (!Number.isInteger(params.parentRevision) || params.parentRevision < 0) {
    throw new Error(`Sync parentRevision must be a non-negative integer, got ${params.parentRevision}`);
  }
  const validated = HouseholdSchema.parse(params.household);
  const updatedAt = params.updatedAt ?? new Date().toISOString();
  const salt = randomBytes(SALT_LENGTH);
  const kdf: ScryptKdfParams = { ...DEFAULT_SCRYPT_PARAMS };
  const key = await deriveSyncAesKey(params.passphrase, salt, kdf);

  const iv = randomBytes(IV_LENGTH);
  const aad = buildSyncAad({
    format: SYNC_ENVELOPE_FORMAT,
    deviceId: params.deviceId,
    revision: params.revision,
    parentRevision: params.parentRevision,
    updatedAt,
  });

  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(validated), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    format: SYNC_ENVELOPE_FORMAT,
    deviceId: params.deviceId,
    revision: params.revision,
    parentRevision: params.parentRevision,
    updatedAt,
    kdf: {
      ...kdf,
      salt: salt.toString("base64"),
    },
    envelope: {
      ciphertext: ciphertext.toString("base64"),
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
    },
  };
}

export async function openSyncEnvelope(
  raw: unknown,
  passphrase: string,
): Promise<Household> {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid sync envelope: expected JSON object.");
  }
  const env = raw as Partial<SyncEnvelopeV1>;
  if (env.format !== SYNC_ENVELOPE_FORMAT) {
    throw new Error(`Unsupported sync envelope format: ${String(env.format)}`);
  }
  if (
    typeof env.deviceId !== "string" ||
    !env.deviceId ||
    typeof env.revision !== "number" ||
    !Number.isInteger(env.revision) ||
    env.revision < 1 ||
    typeof env.parentRevision !== "number" ||
    !Number.isInteger(env.parentRevision) ||
    env.parentRevision < 0 ||
    typeof env.updatedAt !== "string" ||
    !env.kdf ||
    typeof env.kdf.salt !== "string" ||
    !env.envelope
  ) {
    throw new Error("Invalid sync envelope metadata.");
  }

  const salt = Buffer.from(env.kdf.salt, "base64");
  if (salt.length < 16) {
    throw new Error("Invalid sync KDF salt length.");
  }
  const kdfParams: ScryptKdfParams = {
    algorithm: "scrypt",
    N: env.kdf.N,
    r: env.kdf.r,
    p: env.kdf.p,
  };
  if (kdfParams.N < 16384 || kdfParams.N > 131072 || kdfParams.r < 1 || kdfParams.p < 1) {
    throw new Error("Sync KDF parameters outside safe bounds.");
  }

  const key = await deriveSyncAesKey(passphrase, salt, kdfParams);
  const iv = Buffer.from(env.envelope.iv, "base64");
  const authTag = Buffer.from(env.envelope.authTag, "base64");
  const ciphertext = Buffer.from(env.envelope.ciphertext, "base64");
  if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) {
    throw new Error("Invalid AES-GCM envelope parameters.");
  }

  const aad = buildSyncAad({
    format: env.format,
    deviceId: env.deviceId,
    revision: env.revision,
    parentRevision: env.parentRevision,
    updatedAt: env.updatedAt,
  });

  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return HouseholdSchema.parse(JSON.parse(decrypted) as unknown);
}

function uniqueStrings(a: readonly string[], b: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...a, ...b]) {
    const key = item.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function mergeAddresses(
  a: PersonRecord["addresses"],
  b: PersonRecord["addresses"],
): PersonRecord["addresses"] {
  const seen = new Set<string>();
  const out: PersonRecord["addresses"] = [];
  for (const addr of [...a, ...b]) {
    const key = `${addr.street}|${addr.city}|${addr.state}|${addr.zip}|${addr.country}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(addr);
  }
  return out;
}

function compareIsoDesc(a?: string, b?: string): number {
  const ta = a ? Date.parse(a) : 0;
  const tb = b ? Date.parse(b) : 0;
  const na = Number.isFinite(ta) ? ta : 0;
  const nb = Number.isFinite(tb) ? tb : 0;
  return na - nb;
}

/** How far opening a confirmation link got, lowest first. */
const LINK_PROGRESS = ["pending", "failed", "blocked", "confirmed"] as const;

/**
 * Positive when `a` is the newer copy of the same request. Copies with the same
 * date can still differ: opening a confirmation link keeps the date, and undoing
 * a reply clears details. The last step only makes every device pick the same copy.
 */
function compareRequests(a: BrokerEmailRequest, b: BrokerEmailRequest): number {
  const linkProgress = ({ confirmationLinkStatus: status }: BrokerEmailRequest) =>
    status ? LINK_PROGRESS.indexOf(status) : -1;
  const asText = (request: BrokerEmailRequest) =>
    JSON.stringify(Object.entries(request).sort(([x], [y]) => (x < y ? -1 : 1)));
  return (
    compareIsoDesc(a.lastUpdatedAt, b.lastUpdatedAt) ||
    linkProgress(a) - linkProgress(b) ||
    Object.keys(a).length - Object.keys(b).length ||
    (asText(a) > asText(b) ? 1 : -1)
  );
}

function mergePersonRecords(local: PersonRecord, remote: PersonRecord): PersonRecord {
  const mergedHistory: PersonRecord["brokerRunHistory"] = { ...local.brokerRunHistory };
  for (const [brokerId, remoteEntry] of Object.entries(remote.brokerRunHistory)) {
    const localEntry = mergedHistory[brokerId];
    const winner =
      !localEntry || compareIsoDesc(remoteEntry.lastRunAt, localEntry.lastRunAt) >= 0 ? remoteEntry : localEntry;
    const other = winner === remoteEntry ? localEntry : remoteEntry;
    // A reply changes the request without a new broker run, so the run date cannot tell which copy is newer.
    const hasNewerRequest =
      other?.emailRequest !== undefined &&
      other.emailRequest.ref === winner.emailRequest?.ref &&
      compareRequests(other.emailRequest, winner.emailRequest) > 0;
    mergedHistory[brokerId] = hasNewerRequest ? { ...winner, emailRequest: other.emailRequest } : winner;
  }

  const dismissedMap = new Map<string, PersonRecord["dismissedCandidates"][number]>();
  for (const item of [...local.dismissedCandidates, ...remote.dismissedCandidates]) {
    // Without a link, only the exact record ID tells two dismissed records apart.
    const key = JSON.stringify([
      item.brokerId,
      item.profileUrl ? { url: item.profileUrl.toLowerCase() } : { id: item.candidateId },
      item.observedName?.toLowerCase(),
    ]);
    const prev = dismissedMap.get(key);
    if (!prev || compareIsoDesc(item.dismissedAt, prev.dismissedAt) >= 0) {
      dismissedMap.set(key, item);
    }
  }

  const dropTracking =
    local.dropTracking && remote.dropTracking
      ? compareIsoDesc(remote.dropTracking.updatedAt, local.dropTracking.updatedAt) >= 0
        ? remote.dropTracking
        : local.dropTracking
      : (remote.dropTracking ?? local.dropTracking);

  return {
    ...local,
    middleName: local.middleName ?? remote.middleName,
    dateOfBirth: local.dateOfBirth ?? remote.dateOfBirth,
    notes: local.notes ?? remote.notes,
    authorizationRole: local.authorizationRole ?? remote.authorizationRole,
    writtenPermissionOnFile: local.writtenPermissionOnFile ?? remote.writtenPermissionOnFile,
    authorizedAgentName: local.authorizedAgentName ?? remote.authorizedAgentName,
    authorizedAgentEmail: local.authorizedAgentEmail ?? remote.authorizedAgentEmail,
    authorizedAgentTradeName: local.authorizedAgentTradeName ?? remote.authorizedAgentTradeName,
    writtenPermissionSignedAt: local.writtenPermissionSignedAt ?? remote.writtenPermissionSignedAt,
    dropTracking,
    formerNames: uniqueStrings(local.formerNames, remote.formerNames).slice(0, 10),
    emails: uniqueStrings(local.emails, remote.emails),
    phones: uniqueStrings(local.phones, remote.phones),
    addresses: mergeAddresses(local.addresses, remote.addresses),
    brokerRunHistory: mergedHistory,
    dismissedCandidates: [...dismissedMap.values()],
  };
}

/**
 * Deterministic conflict-free union merge between local and remote household
 * snapshots. Preserves data from both devices without silently clobbering
 * broker history, former names, custom brokers, exclusions, or Privacy Shield
 * checklist progress.
 */
export function mergeHouseholds(local: Household, remote: Household): Household {
  const replyReviews = mergeReplyReviews(local.replyReviews, remote.replyReviews);
  const peopleMap = new Map<string, PersonRecord>();
  for (const person of undoRejectedReplies(local, replyReviews).people) {
    peopleMap.set(person.id, person);
  }
  for (const remotePerson of undoRejectedReplies(remote, replyReviews).people) {
    const existing = peopleMap.get(remotePerson.id);
    if (!existing) {
      peopleMap.set(remotePerson.id, remotePerson);
    } else {
      peopleMap.set(remotePerson.id, mergePersonRecords(existing, remotePerson));
    }
  }

  const relSeen = new Set<string>();
  const relationships: RelationshipEdge[] = [];
  for (const edge of [...local.relationships, ...remote.relationships]) {
    if (!peopleMap.has(edge.personA) || !peopleMap.has(edge.personB)) continue;
    const key = `${edge.personA}|${edge.personB}|${edge.type}`;
    if (relSeen.has(key)) continue;
    relSeen.add(key);
    relationships.push(edge);
  }

  const customMap = new Map<string, CustomBroker>();
  for (const broker of [...(local.customBrokers ?? []), ...(remote.customBrokers ?? [])]) {
    const prev = customMap.get(broker.id);
    if (!prev || compareIsoDesc(broker.updatedAt, prev.updatedAt) >= 0) {
      customMap.set(broker.id, broker);
    }
  }

  const exclusionMap = new Map<string, BrokerExclusion>();
  for (const ex of [...(local.excludedBrokers ?? []), ...(remote.excludedBrokers ?? [])]) {
    const prev = exclusionMap.get(ex.brokerId);
    if (!prev || compareIsoDesc(ex.excludedAt, prev.excludedAt) >= 0) {
      exclusionMap.set(ex.brokerId, ex);
    }
  }

  const shieldMap: Record<string, PrivacyShieldEntry> = {
    ...(local.privacyShieldProgress ?? {}),
  };
  for (const [modId, entry] of Object.entries(remote.privacyShieldProgress ?? {})) {
    const prev = shieldMap[modId];
    if (!prev || compareIsoDesc(entry.completedAt, prev.completedAt) >= 0) {
      shieldMap[modId] = entry;
    }
  }

  const lastBackupAt =
    compareIsoDesc(remote.lastBackupAt, local.lastBackupAt) > 0
      ? remote.lastBackupAt
      : local.lastBackupAt;

  const merged: Household = {
    people: [...peopleMap.values()],
    relationships,
    settings: local.settings ?? remote.settings,
    customBrokers: customMap.size > 0 ? [...customMap.values()] : undefined,
    excludedBrokers: exclusionMap.size > 0 ? [...exclusionMap.values()] : undefined,
    replyReviews,
    tierBCatalogOverride: local.tierBCatalogOverride ?? remote.tierBCatalogOverride,
    privacyShieldProgress: Object.keys(shieldMap).length > 0 ? shieldMap : undefined,
    lastBackupAt,
    proofKey: local.proofKey ?? remote.proofKey,
    engineDbKey: local.engineDbKey ?? remote.engineDbKey,
  };
  return HouseholdSchema.parse(merged);
}
