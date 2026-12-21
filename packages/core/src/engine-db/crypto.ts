import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import type { Household } from "../people/types.js";

const ALGORITHM = "aes-256-gcm";
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

export interface RowAadContext {
  table: string;
  rowId: string;
  personId: string;
  brokerId: string;
}

function buildAad(ctx: RowAadContext): Buffer {
  return Buffer.from(
    `abrogare:engine-db:v1:${ctx.table}:${ctx.rowId}:${ctx.personId}:${ctx.brokerId}`,
    "utf-8",
  );
}

/**
 * Encrypts an arbitrary JSON-serializable payload with AES-256-GCM + row-bound
 * AAD so ciphertext cannot be read without the vault key and cannot be swapped
 * across tables, rows, people, or brokers.
 */
export function encryptEnginePayload(
  value: unknown,
  key: Buffer,
  aadContext: RowAadContext,
): Buffer {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Engine DB encryption key must be ${KEY_LENGTH} bytes, got ${key.length}`);
  }
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  cipher.setAAD(buildAad(aadContext));
  const plaintext = Buffer.from(JSON.stringify(value), "utf-8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Binary envelope: [1-byte version=1][12-byte iv][16-byte authTag][ciphertext]
  return Buffer.concat([Buffer.from([1]), iv, authTag, ciphertext]);
}

/**
 * Decrypts a binary envelope produced by encryptEnginePayload(). Fails closed
 * if the key is wrong, the envelope is corrupted, or AAD context does not match.
 */
export function decryptEnginePayload<T = unknown>(
  blob: Uint8Array | Buffer,
  key: Buffer,
  aadContext: RowAadContext,
): T {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Engine DB decryption key must be ${KEY_LENGTH} bytes, got ${key.length}`);
  }
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  const headerLen = 1 + IV_LENGTH + AUTH_TAG_LENGTH;
  if (buf.length < headerLen) {
    throw new Error("Encrypted engine payload is truncated.");
  }
  if (buf[0] !== 1) {
    throw new Error(`Unsupported engine payload envelope version: ${buf[0]}`);
  }
  const iv = buf.subarray(1, 1 + IV_LENGTH);
  const authTag = buf.subarray(1 + IV_LENGTH, headerLen);
  const ciphertext = buf.subarray(headerLen);

  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAAD(buildAad(aadContext));
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString("utf-8")) as T;
}

/**
 * Ensures the encrypted Household vault holds a dedicated 32-byte random
 * AES-256 key for the local SQLite operational engine (`engine.db`).
 * Stored strictly inside the encrypted Household vault; never exposed via API.
 */
export function ensureHouseholdEngineDbKey(household: Household): Buffer {
  if (household.engineDbKey) {
    const decoded = Buffer.from(household.engineDbKey, "base64");
    if (decoded.length === KEY_LENGTH) {
      return decoded;
    }
  }
  const fresh = randomBytes(KEY_LENGTH);
  household.engineDbKey = fresh.toString("base64");
  return fresh;
}

export function getHouseholdEngineDbKey(household: Household): Buffer | null {
  if (!household.engineDbKey) return null;
  const decoded = Buffer.from(household.engineDbKey, "base64");
  return decoded.length === KEY_LENGTH ? decoded : null;
}

/**
 * Derives a deterministic sibling SQLite file path for the household vault:
 * - Local file vaults: `<storePath>.engine.db`
 * - BWS-only vaults: `<fallbackDir>/bws-<shortHash>.engine.db`
 */
export function engineDbPathForStore(opts: {
  storePath?: string;
  bwsSecretId?: string;
  fallbackDir: string;
}): string {
  if (opts.storePath) {
    return `${resolve(opts.storePath)}.engine.db`;
  }
  const hash = createHash("sha256")
    .update(opts.bwsSecretId ?? "default")
    .digest("hex")
    .slice(0, 12);
  return join(resolve(opts.fallbackDir), `bws-${hash}.engine.db`);
}

/**
 * Derives a keyed opaque HMAC-SHA256 lookup token (32 hex chars / 128 bits)
 * for SQLite primary/dedupe columns so URL- or name-derived identifiers
 * (candidateId, dedupeKey) are NEVER stored in plaintext in SQLite or WAL/SHM.
 */
export function deriveOpaqueEngineToken(key: Buffer, domain: string, value: string): string {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Engine DB token key must be ${KEY_LENGTH} bytes, got ${key.length}`);
  }
  return createHmac("sha256", key)
    .update(`abrogare:engine-db:v1:${domain}:${value}`, "utf-8")
    .digest("hex")
    .slice(0, 32);
}

const STRICT_ENGINE_CODE_RE = /^[A-Z0-9_]{1,64}$/;

/**
 * Enforces a strict non-PII enum-style uppercase code contract for plaintext
 * SQLite metadata columns (`last_error_code`, `result_summary_code`, `summary_code`).
 * Rejects any free-form string, raw exception message, URL, or user data — only
 * pre-formatted `^[A-Z0-9_]{1,64}$` enum tokens are accepted; everything else
 * falls back to `fallback`.
 */
export function sanitizeEngineCode(raw: string | undefined | null, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  return STRICT_ENGINE_CODE_RE.test(trimmed) ? trimmed : fallback;
}
