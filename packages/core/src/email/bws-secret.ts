import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const STRICT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BwsSecretFetchErrorCode =
  | "invalid_bws_secret_id"
  | "bws_token_missing"
  | "bws_fetch_failed";

export class BwsSecretFetchError extends Error {
  readonly code: BwsSecretFetchErrorCode;

  constructor(code: BwsSecretFetchErrorCode, message: string) {
    super(message);
    this.name = "BwsSecretFetchError";
    this.code = code;
  }
}

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface FetchBwsSecretOptions {
  env?: NodeJS.ProcessEnv;
  runExecFile?: ExecFileRunner;
  timeoutMs?: number;
}

export function isValidBwsSecretId(raw: string): boolean {
  return STRICT_UUID_RE.test(raw.trim());
}

/**
 * Fetches a single secret value from Bitwarden Secrets Manager (`bws` CLI) by
 * strict UUID without shell interpolation or leaking stdout/tokens in errors.
 * Used for reference-only MCP credential binding so App Passwords flow directly
 * from BWS into the encrypted vault without ever entering LLM context.
 */
export async function fetchBwsSecretValue(
  secretId: string,
  options: FetchBwsSecretOptions = {},
): Promise<string> {
  const cleanedId = secretId.trim();
  if (!isValidBwsSecretId(cleanedId)) {
    throw new BwsSecretFetchError(
      "invalid_bws_secret_id",
      "bwsSecretId must be a valid UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).",
    );
  }

  const env = options.env ?? process.env;
  const token = env.BWS_ACCESS_TOKEN?.trim();
  if (!token) {
    throw new BwsSecretFetchError(
      "bws_token_missing",
      "BWS_ACCESS_TOKEN environment variable is required to bind a password from Bitwarden Secrets Manager.",
    );
  }

  const runner: ExecFileRunner =
    options.runExecFile ??
    ((file, args, opts) => execFileAsync(file, [...args], opts));

  let stdout: string;
  try {
    const res = await runner(
      "bws",
      ["secret", "get", cleanedId, "--output", "json"],
      {
        env: { ...env, BWS_ACCESS_TOKEN: token },
        timeout: options.timeoutMs ?? 15_000,
      },
    );
    stdout = res.stdout;
  } catch {
    // Never propagate raw execFile error text — may contain tokens or stderr details.
    throw new BwsSecretFetchError(
      "bws_fetch_failed",
      "Failed to retrieve secret from Bitwarden Secrets Manager.",
    );
  }

  try {
    const parsed = JSON.parse(stdout) as { value?: unknown };
    if (typeof parsed.value !== "string" || parsed.value.trim().length === 0) {
      throw new Error("empty");
    }
    return parsed.value.trim();
  } catch {
    throw new BwsSecretFetchError(
      "bws_fetch_failed",
      "Bitwarden Secrets Manager returned an empty or malformed secret payload.",
    );
  }
}
