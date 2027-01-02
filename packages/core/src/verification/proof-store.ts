import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Household } from "../people/types.js";
import {
  decryptProofArtifact,
  encryptProofArtifact,
  type EncryptedProofArtifact,
  type ProofArtifactKind,
  type ProofArtifactMime,
} from "./evidence-proof.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_BROKER_ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

export const ALLOWED_PROOF_KINDS: readonly ProofArtifactKind[] = [
  "before_removal",
  "after_verified_gone",
  "reappearance_proof",
] as const;

export interface ProofArtifactMetadata {
  schemaVersion: 1;
  personId: string;
  brokerId: string;
  kind: ProofArtifactKind;
  mimeType: ProofArtifactMime;
  capturedAt: string;
  byteLength: number;
  sha256: string;
}

export interface SaveProofInput {
  personId: string;
  brokerId: string;
  kind: ProofArtifactKind;
  mimeType: ProofArtifactMime;
  payload: Buffer;
  key: Buffer;
  capturedAt?: string;
}

export interface DecryptedProofRecord {
  metadata: ProofArtifactMetadata;
  payload: Buffer;
}

function assertValidPersonId(personId: string): void {
  if (!UUID_RE.test(personId)) {
    throw new Error("Invalid personId for encrypted proof store.");
  }
}

export function isValidProofBrokerId(brokerId: string): boolean {
  return SAFE_BROKER_ID_RE.test(brokerId);
}

function assertValidBrokerId(brokerId: string): void {
  if (!isValidProofBrokerId(brokerId)) {
    throw new Error("Invalid brokerId for encrypted proof store.");
  }
}

export function isValidProofKind(kind: string): kind is ProofArtifactKind {
  return (ALLOWED_PROOF_KINDS as readonly string[]).includes(kind);
}

/**
 * Ensures the encrypted Household vault holds a dedicated 32-byte random
 * AES-256 proof key. Storing this key exclusively inside the encrypted
 * Household vault keeps proof files opaque on disk while working identically
 * for both local-file vaults and Bitwarden Secrets Manager vaults.
 */
export function ensureHouseholdProofKey(household: Household): Buffer {
  if (household.proofKey) {
    const decoded = Buffer.from(household.proofKey, "base64");
    if (decoded.length === 32) {
      return decoded;
    }
  }
  const fresh = randomBytes(32);
  household.proofKey = fresh.toString("base64");
  return fresh;
}

/**
 * Reads the vault's proof key without mutating the household. Returns null if
 * no proof key has been generated yet.
 */
export function getHouseholdProofKey(household: Household): Buffer | null {
  if (!household.proofKey) return null;
  const decoded = Buffer.from(household.proofKey, "base64");
  return decoded.length === 32 ? decoded : null;
}

/**
 * Derives a deterministic sibling directory for encrypted proof artifacts.
 * For local stores: `<storePath>.proofs`.
 * For BWS-only vaults: `<logDir>/bws-<shortHash>.proofs`.
 */
export function proofDirForStore(opts: { storePath?: string; bwsSecretId?: string; fallbackDir: string }): string {
  if (opts.storePath) {
    return `${resolve(opts.storePath)}.proofs`;
  }
  const hash = createHash("sha256")
    .update(opts.bwsSecretId ?? "default")
    .digest("hex")
    .slice(0, 12);
  return join(resolve(opts.fallbackDir), `bws-${hash}.proofs`);
}

function toMetadata(artifact: EncryptedProofArtifact): ProofArtifactMetadata {
  return {
    schemaVersion: artifact.schemaVersion,
    personId: artifact.personId,
    brokerId: artifact.brokerId,
    kind: artifact.kind,
    mimeType: artifact.mimeType,
    capturedAt: artifact.capturedAt,
    byteLength: artifact.byteLength,
    sha256: artifact.sha256,
  };
}

/**
 * Encrypted on-disk store for before/after/reappearance proof screenshots and
 * receipts. Every file is an AES-256-GCM JSON envelope authenticated with
 * (personId, brokerId, kind) AAD and written atomically with 0o600 permissions.
 * No plaintext PNG/PDF bytes or PII ever touch disk.
 */
export class EncryptedProofStore {
  readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = resolve(baseDir);
  }

  private resolveBrokerDir(personId: string, brokerId: string): string {
    assertValidPersonId(personId);
    assertValidBrokerId(brokerId);
    return join(this.baseDir, personId, brokerId);
  }

  private resolveArtifactPath(
    personId: string,
    brokerId: string,
    kind: ProofArtifactKind,
  ): string {
    if (!isValidProofKind(kind)) {
      throw new Error(`Invalid proof artifact kind: "${String(kind)}".`);
    }
    return join(this.resolveBrokerDir(personId, brokerId), `${kind}.proof.json`);
  }

  async saveProof(input: SaveProofInput): Promise<ProofArtifactMetadata> {
    const filePath = this.resolveArtifactPath(input.personId, input.brokerId, input.kind);
    const artifact = encryptProofArtifact({
      personId: input.personId,
      brokerId: input.brokerId,
      kind: input.kind,
      mimeType: input.mimeType,
      payload: input.payload,
      key: input.key,
      capturedAt: input.capturedAt,
    });

    const dir = this.resolveBrokerDir(input.personId, input.brokerId);
    await mkdir(dir, { recursive: true, mode: 0o700 });

    const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(tmpPath, JSON.stringify(artifact), { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => {});
    await rename(tmpPath, filePath);
    await chmod(filePath, 0o600).catch(() => {});
    return toMetadata(artifact);
  }

  async listProofsForBroker(
    personId: string,
    brokerId: string,
  ): Promise<ProofArtifactMetadata[]> {
    const dir = this.resolveBrokerDir(personId, brokerId);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return [];
    }

    const out: ProofArtifactMetadata[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".proof.json")) continue;
      const kind = entry.slice(0, -".proof.json".length);
      if (!isValidProofKind(kind)) continue;
      try {
        const raw = await readFile(join(dir, entry), "utf8");
        const parsed = JSON.parse(raw) as EncryptedProofArtifact;
        if (
          parsed.schemaVersion === 1 &&
          parsed.personId === personId &&
          parsed.brokerId === brokerId &&
          parsed.kind === kind
        ) {
          out.push(toMetadata(parsed));
        }
      } catch {
        // Ignore corrupt/unreadable entries during listing; explicit read fails closed.
      }
    }

    return out.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
  }

  async readDecryptedProof(
    personId: string,
    brokerId: string,
    kind: ProofArtifactKind,
    key: Buffer,
  ): Promise<DecryptedProofRecord | null> {
    const filePath = this.resolveArtifactPath(personId, brokerId, kind);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return null;
      throw err;
    }

    const parsed = JSON.parse(raw) as EncryptedProofArtifact;
    if (
      parsed.schemaVersion !== 1 ||
      parsed.personId !== personId ||
      parsed.brokerId !== brokerId ||
      parsed.kind !== kind
    ) {
      throw new Error("Proof artifact envelope metadata does not match requested target.");
    }

    const payload = decryptProofArtifact(parsed, key);
    return {
      metadata: toMetadata(parsed),
      payload,
    };
  }

  async deleteProofsForPerson(personId: string): Promise<void> {
    assertValidPersonId(personId);
    await rm(join(this.baseDir, personId), { recursive: true, force: true });
  }
}
