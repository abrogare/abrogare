import { readFile, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { HouseholdSchema, type Household } from "./types.js";
import {
  DEFAULT_SCRYPT_PARAMS,
  LEGACY_SCRYPT_PARAMS,
  encryptJson,
  decryptJson,
  deriveKeyFromPassphrase,
  type EncryptedEnvelope,
  type ScryptKdfParams,
} from "./crypto.js";
import type { PeopleStore, PeopleStoreUpdateOptions } from "./store.js";

const SALT_LENGTH = 16;

const REPLACE_RETRY_MS = 50;
const REPLACE_ATTEMPTS = 40;

/**
 * Renames over `target`. Windows refuses while anything has `target` open, such
 * as another request loading the vault or an antivirus scan, so wait up to about
 * 2 seconds. Without this, a letter could be sent but never recorded.
 */
async function replaceFile(source: string, target: string, assertNotAborted: () => void): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    assertNotAborted();
    try {
      return await rename(source, target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      const inUse = process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code);
      if (!inUse || attempt === REPLACE_ATTEMPTS) throw err;
    }
    await setTimeout(REPLACE_RETRY_MS);
  }
}

interface OnDiskFormat {
  /** Format/version marker for forward-compat migrations. */
  formatVersion: 1;
  /** Salt used to derive the AES key from the passphrase, base64. Not secret
   * on its own — scrypt's cost makes brute-forcing the passphrase from a
   * known salt expensive, not the salt's secrecy. */
  salt: string;
  /** KDF parameters used for key derivation. Absent in legacy v1 files (N=16384). */
  kdf?: ScryptKdfParams;
  envelope: EncryptedEnvelope;
}

/**
 * Local, passphrase-encrypted, single-file household store.
 *
 * Fully offline — no third-party dependency, no network call. The user owns
 * backup/rotation of both the file and the passphrase; there is no recovery
 * mechanism if the passphrase is lost (by design — a recoverable passphrase
 * is a weaker passphrase). See docs/PEOPLE_STORE.md for backup guidance.
 *
 * The file on disk is AES-256-GCM ciphertext plus a public salt/IV/auth tag
 * — never plaintext PII, verified in local-file-store.test.ts. Saves are
 * written atomically via a sibling temp file (mode 0o600 + fsync + rename)
 * so mid-write crashes never corrupt the vault.
 */
export class LocalEncryptedFileStore implements PeopleStore {
  readonly name = "local-encrypted-file";

  constructor(
    private readonly filePath: string,
    private readonly passphrase: string,
  ) {}

  async load(): Promise<Household> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return HouseholdSchema.parse({});
      }
      throw err;
    }

    const onDisk = JSON.parse(raw) as OnDiskFormat;
    const salt = Buffer.from(onDisk.salt, "base64");
    const kdfParams = onDisk.kdf ?? LEGACY_SCRYPT_PARAMS;
    const key = await deriveKeyFromPassphrase(this.passphrase, salt, kdfParams);
    const decrypted = decryptJson<unknown>(onDisk.envelope, key);
    return HouseholdSchema.parse(decrypted);
  }

  async update(
    change: (household: Household) => Household | undefined,
    options?: PeopleStoreUpdateOptions,
  ): Promise<Household> {
    const household = await this.load().catch((err: unknown) => {
      if (options?.evenIfUnreadable) return HouseholdSchema.parse({});
      throw err;
    });
    const next = change(household);
    if (!next) return household;
    await this.save(next, options);
    return next;
  }

  async save(household: Household, options?: { signal?: AbortSignal }): Promise<void> {
    const assertNotAborted = () => {
      if (options?.signal?.aborted) {
        throw new Error("Vault save aborted before commit.");
      }
    };
    assertNotAborted();
    // Validate BEFORE encrypting — never persist data that doesn't satisfy
    // the schema (including the relationship-referential-integrity checks
    // in HouseholdSchema.superRefine).
    const validated = HouseholdSchema.parse(household);

    const salt = randomBytes(SALT_LENGTH);
    const kdf: ScryptKdfParams = { ...DEFAULT_SCRYPT_PARAMS };
    const key = await deriveKeyFromPassphrase(this.passphrase, salt, kdf);
    assertNotAborted();
    const envelope = encryptJson(validated, key);

    const onDisk: OnDiskFormat = {
      formatVersion: 1,
      salt: salt.toString("base64"),
      kdf,
      envelope,
    };

    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const payload = JSON.stringify(onDisk, null, 2);

    try {
      const handle = await open(tmpPath, "wx", 0o600);
      try {
        await handle.writeFile(payload, "utf-8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await replaceFile(tmpPath, this.filePath, assertNotAborted);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }
}
