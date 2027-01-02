import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { HouseholdSchema, type Household } from "./types.js";
import type { PeopleStore, PeopleStoreUpdateOptions } from "./store.js";

const execFileAsync = promisify(execFile);

function isBwsNotFoundError(err: unknown): boolean {
  const parts: string[] = [];
  if (err instanceof Error) parts.push(err.message);
  if (err && typeof err === "object") {
    const rec = err as { stderr?: unknown; stdout?: unknown };
    if (typeof rec.stderr === "string") parts.push(rec.stderr);
    if (typeof rec.stdout === "string") parts.push(rec.stdout);
  }
  const combined = parts.join("\n");
  return /\bnot[\s_-]*found\b|\b404\b|does\s+not\s+exist/i.test(combined);
}

/**
 * PeopleStore backed by Bitwarden Secrets Manager (`bws` CLI).
 * Stores the entire household JSON as a single BWS secret identified by
 * `secretId`, authenticated via `BWS_ACCESS_TOKEN` in the environment.
 *
 * Security / durability properties:
 * - Zero plaintext household data on local disk — BWS handles encryption at rest.
 * - Fails closed on transient CLI/network/auth/parse errors so a later `save()`
 *   can never silently overwrite an existing household secret with `{}`.
 * - Note: `bws secret edit` v2.1.0 only accepts `--value` via CLI argv (no stdin
 *   option), documented in THREAT_MODEL.md for shared-host deployments.
 */
export class BitwardenSecretsPeopleStore implements PeopleStore {
  readonly name = "bws";

  constructor(private readonly secretId: string) {}

  private requireToken(): void {
    if (!process.env.BWS_ACCESS_TOKEN) {
      throw new Error(
        "BWS_ACCESS_TOKEN environment variable is required for BitwardenSecretsPeopleStore",
      );
    }
  }

  async load(): Promise<Household> {
    this.requireToken();
    let stdout: string;
    try {
      const res = await execFileAsync("bws", [
        "secret",
        "get",
        this.secretId,
        "--output",
        "json",
      ]);
      stdout = res.stdout;
    } catch (err) {
      // Only treat an explicit "secret not found" as an uninitialized vault.
      // Any network, auth, timeout, or CLI error MUST fail closed so callers
      // never save an empty household over an existing Bitwarden secret.
      if (isBwsNotFoundError(err)) {
        return HouseholdSchema.parse({});
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to load household from Bitwarden Secrets Manager: ${detail}`,
        { cause: err },
      );
    }

    try {
      const parsed = JSON.parse(stdout) as { value?: unknown };
      if (typeof parsed.value !== "string" || parsed.value.trim() === "") {
        return HouseholdSchema.parse({});
      }
      return HouseholdSchema.parse(JSON.parse(parsed.value));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to parse household from Bitwarden Secrets Manager: ${detail}`,
        { cause: err },
      );
    }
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
    if (options?.signal?.aborted) throw new Error("Vault save aborted before commit.");
    await this.save(next);
    return next;
  }

  async save(household: Household): Promise<void> {
    this.requireToken();
    const validated = HouseholdSchema.parse(household);
    try {
      await execFileAsync("bws", [
        "secret",
        "edit",
        this.secretId,
        "--value",
        JSON.stringify(validated),
      ]);
    } catch {
      // Never propagate execFile's error/cmd/args: `--value` contains the full
      // plaintext household JSON (names, addresses, and mail passwords).
      throw new Error("Failed to save household to Bitwarden Secrets Manager.");
    }
  }
}
