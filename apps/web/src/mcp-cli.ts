#!/usr/bin/env node
import { join } from "node:path";
import {
  BitwardenSecretsPeopleStore,
  LocalEncryptedFileStore,
  readAppEnv,
  resolveDefaultDataDir,
  resolveUnlockSource,
  runLogPathFor,
  startAbrogareStdioMcpServer,
  type UnlockedMcpContext,
} from "@abrogare/core";

const USAGE = `Abrogare Tier 1 PII-Free MCP Server (stdio transport; zero open ports)

Usage:
  abrogare-mcp [--store <path>]

Options:
  --store <path>   Encrypted household file path (default: ABROGARE_WEB_STORE_PATH or ~/.abrogare/household.enc.json)
  -h, --help       Show this help text

Unlock via environment (never pass secrets via CLI flags; legacy OPTOUTOS_* aliases also supported):
  BWS_ACCESS_TOKEN + ABROGARE_BWS_SECRET_ID   Unlock via Bitwarden Secrets Manager
  ABROGARE_PASSPHRASE + --store <path>        Unlock local AES-256-GCM store
  ABROGARE_MCP_ALLOW_SETUP=1                  Opt-in: expose reference-only email setup tool
  (unset)                                     Starts locked (list_brokers & get_system_status remain available)
`;

const FORBIDDEN_SECRET_FLAGS = new Set([
  "--passphrase",
  "--password",
  "--token",
  "--bws-token",
  "--secret",
]);

export interface ParsedMcpCliArgs {
  help: boolean;
  storePath: string;
}

export function parseMcpCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedMcpCliArgs {
  let help = false;
  let storePath =
    readAppEnv("WEB_STORE_PATH", env)?.trim() || join(resolveDefaultDataDir(), "household.enc.json");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (FORBIDDEN_SECRET_FLAGS.has(flagName)) {
      throw new Error(
        `Refusing secret CLI flag ${flagName}. Pass credentials strictly via environment variables.`,
      );
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--store") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--store requires a file path argument.");
      }
      storePath = next;
      i += 1;
    } else if (arg.startsWith("--store=")) {
      const val = arg.slice("--store=".length).trim();
      if (!val) throw new Error("--store requires a non-empty file path.");
      storePath = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { help, storePath };
}

export async function runMcpStdioCli(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const parsed = parseMcpCliArgs(argv, env);
  if (parsed.help) {
    process.stderr.write(USAGE);
    return;
  }

  let unlockedCtx: UnlockedMcpContext | null = null;
  let lockedLogPath: string | null = null;

  const source = resolveUnlockSource(env);
  if (source.kind === "bws") {
    const store = new BitwardenSecretsPeopleStore(source.secretId);
    const logPath = runLogPathFor({ kind: "bws", secretId: source.secretId });
    unlockedCtx = { store, logPath };
    lockedLogPath = logPath;
  } else {
    lockedLogPath = runLogPathFor({ kind: "local-file", path: parsed.storePath });
    const passphrase = readAppEnv("PASSPHRASE", env);
    if (passphrase && passphrase.length > 0) {
      const store = new LocalEncryptedFileStore(parsed.storePath, passphrase);
      // Verify passphrase eagerly on startup so bad passphrases fail closed cleanly.
      await store.load();
      unlockedCtx = { store, logPath: lockedLogPath };
    }
  }

  process.stderr.write(
    `[abrogare-mcp] Tier 1 PII-free stdio MCP server starting (vault: ${
      unlockedCtx ? "unlocked" : "locked"
    })\n`,
  );

  const handle = await startAbrogareStdioMcpServer({
    getUnlockedContext: () => unlockedCtx,
    getLockedLogPath: () => lockedLogPath,
    env,
  });

  const shutdown = (): void => {
    void handle.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isDirectEntry =
  process.argv[1] &&
  (process.argv[1].endsWith("mcp-cli.js") ||
    process.argv[1].endsWith("abrogare-mcp") ||
    process.argv[1].endsWith("optoutos-mcp"));

if (isDirectEntry) {
  runMcpStdioCli().catch((err) => {
    process.stderr.write(
      `[abrogare-mcp] Fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
