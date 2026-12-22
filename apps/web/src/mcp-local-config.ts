import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MCP_DEFAULT_MAX_HTTP_BODY_BYTES,
  readAppEnv,
  resolveDefaultDataDir,
} from "@abrogare/core";
import {
  MCP_MAX_ALLOWED_BODY_BYTES,
  MCP_MIN_BEARER_TOKEN_LENGTH,
  parseMcpHttpConfig,
  type McpHttpConfig,
} from "./mcp-route.js";

export const DEFAULT_DESKTOP_MCP_PORT = 4174;
export const MIN_MCP_PORT = 1024;
export const MAX_MCP_PORT = 65535;
export const MCP_CONFIG_FILENAME = "mcp-config.json";

export type McpConfigSource = "env" | "local_file" | "override" | "default";
export type McpInstallMode = "desktop" | "docker" | "web";

export interface PersistedMcpConfig {
  version: 1;
  enabled: boolean;
  token: string;
  port: number;
  updatedAt: string;
}

export interface EffectiveMcpConfig extends McpHttpConfig {
  port: number;
  source: McpConfigSource;
  envLocked: boolean;
}

export interface McpClientSnippets {
  stdio: {
    command: string;
    args: string[];
    env: Record<string, string>;
    claudeDesktopJson: string;
    hermesInstallNote: string;
  };
  streamableHttp: {
    url: string;
    headerName: "Authorization";
    headerValuePreview: string;
    claudeDesktopJson: string;
    hermesInstallNote: string;
  };
}

export function generateMcpBearerToken(): string {
  return randomBytes(32).toString("hex");
}

export function maskMcpToken(token: string | null | undefined): string | null {
  if (!token || token.length < 8) return null;
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

export function parseMcpPort(raw: unknown, fallback = DEFAULT_DESKTOP_MCP_PORT): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isInteger(parsed) || parsed < MIN_MCP_PORT || parsed > MAX_MCP_PORT) {
    throw new Error(`MCP port must be an integer between ${MIN_MCP_PORT} and ${MAX_MCP_PORT}.`);
  }
  return parsed;
}

export function resolveMcpDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicitStore = readAppEnv("WEB_STORE_PATH", env)?.trim();
  if (explicitStore) {
    return dirname(explicitStore);
  }
  return resolveDefaultDataDir(undefined, undefined, env);
}

export function mcpConfigFilePath(dataDir: string): string {
  return join(dataDir, MCP_CONFIG_FILENAME);
}

export function loadPersistedMcpConfig(dataDir: string): PersistedMcpConfig | null {
  const filePath = mcpConfigFilePath(dataDir);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedMcpConfig>;
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.enabled !== "boolean" ||
      typeof raw.token !== "string" ||
      raw.token.length < MCP_MIN_BEARER_TOKEN_LENGTH
    ) {
      return null;
    }
    const port =
      typeof raw.port === "number" &&
      Number.isInteger(raw.port) &&
      raw.port >= MIN_MCP_PORT &&
      raw.port <= MAX_MCP_PORT
        ? raw.port
        : DEFAULT_DESKTOP_MCP_PORT;
    return {
      version: 1,
      enabled: raw.enabled,
      token: raw.token,
      port,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function savePersistedMcpConfig(dataDir: string, config: PersistedMcpConfig): void {
  mkdirSync(dataDir, { recursive: true });
  const target = mcpConfigFilePath(dataDir);
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Best-effort on filesystems without POSIX chmod support.
    }
  }
  try {
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

export function detectInstallMode(
  env: NodeJS.ProcessEnv = process.env,
  desktopMode = false,
): McpInstallMode {
  if (desktopMode) return "desktop";
  const explicit = readAppEnv("INSTALL_MODE", env)?.trim().toLowerCase();
  if (explicit === "desktop" || explicit === "docker" || explicit === "web") {
    return explicit;
  }
  if (existsSync("/.dockerenv")) return "docker";
  return "web";
}

export function resolveBundledMcpCliPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const distCandidate = join(here, "mcp-cli.js");
  if (existsSync(distCandidate)) return distCandidate;
  return join(here, "..", "dist", "mcp-cli.js");
}

export function resolveEffectiveMcpConfig(options?: {
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  configOverride?: Partial<McpHttpConfig>;
}): EffectiveMcpConfig {
  const env = options?.env ?? process.env;
  const fromEnv = parseMcpHttpConfig(env);
  const rawEnvPort = readAppEnv("MCP_PORT", env)?.trim();
  let envPort = DEFAULT_DESKTOP_MCP_PORT;
  if (rawEnvPort) {
    try {
      envPort = parseMcpPort(rawEnvPort, DEFAULT_DESKTOP_MCP_PORT);
    } catch {
      envPort = DEFAULT_DESKTOP_MCP_PORT;
    }
  }

  if (options?.configOverride) {
    return {
      enabled: options.configOverride.enabled ?? fromEnv.enabled,
      token: options.configOverride.token !== undefined ? options.configOverride.token : fromEnv.token,
      maxBodyBytes: options.configOverride.maxBodyBytes ?? fromEnv.maxBodyBytes,
      port: envPort,
      source: "override",
      envLocked: true,
    };
  }

  const hasEnvConfig =
    readAppEnv("MCP_ENABLED", env) !== undefined || readAppEnv("MCP_TOKEN", env) !== undefined;
  if (hasEnvConfig) {
    return {
      ...fromEnv,
      port: envPort,
      source: "env",
      envLocked: true,
    };
  }

  const dataDir = options?.dataDir ?? resolveMcpDataDir(env);
  const persisted = loadPersistedMcpConfig(dataDir);
  if (persisted) {
    const parsedBytes = Number.parseInt(readAppEnv("MCP_MAX_BODY_BYTES", env) ?? "", 10);
    const maxBodyBytes =
      Number.isFinite(parsedBytes) &&
      parsedBytes >= 1024 &&
      parsedBytes <= MCP_MAX_ALLOWED_BODY_BYTES
        ? parsedBytes
        : MCP_DEFAULT_MAX_HTTP_BODY_BYTES;
    return {
      enabled: persisted.enabled,
      token: persisted.token,
      maxBodyBytes,
      port: persisted.port,
      source: "local_file",
      envLocked: false,
    };
  }

  return {
    enabled: false,
    token: null,
    maxBodyBytes: fromEnv.maxBodyBytes,
    port: envPort,
    source: "default",
    envLocked: false,
  };
}

export function buildMcpClientSnippets(params: {
  installMode: McpInstallMode;
  httpUrl: string;
  token?: string | null;
  nodePath?: string;
  mcpCliPath?: string;
  storePath?: string | null;
}): McpClientSnippets {
  const tokenDisplay = params.token && params.token.length >= MCP_MIN_BEARER_TOKEN_LENGTH
    ? params.token
    : "<ABROGARE_MCP_TOKEN>";
  const nodePath = params.nodePath ?? process.execPath;
  const mcpCliPath = params.mcpCliPath ?? resolveBundledMcpCliPath();

  const stdioCommand = params.installMode === "docker" ? "docker" : nodePath;
  const stdioArgs =
    params.installMode === "docker"
      ? ["exec", "-i", "abrogare", "node", "apps/web/dist/mcp-cli.js"]
      : params.storePath
        ? [mcpCliPath, "--store", params.storePath]
        : [mcpCliPath];
  const stdioEnv: Record<string, string> =
    params.installMode === "docker"
      ? {}
      : params.storePath
        ? { ABROGARE_WEB_STORE_PATH: params.storePath }
        : {};

  const claudeStdio = {
    mcpServers: {
      abrogare: {
        command: stdioCommand,
        args: stdioArgs,
        ...(Object.keys(stdioEnv).length > 0 ? { env: stdioEnv } : {}),
      },
    },
  };

  const claudeHttp = {
    mcpServers: {
      abrogare: {
        type: "http",
        url: params.httpUrl,
        headers: {
          Authorization: `Bearer ${tokenDisplay}`,
        },
      },
    },
  };

  return {
    stdio: {
      command: stdioCommand,
      args: stdioArgs,
      env: stdioEnv,
      claudeDesktopJson: JSON.stringify(claudeStdio, null, 2),
      hermesInstallNote: `Stdio works even when the UI window is closed. Command: ${stdioCommand} ${stdioArgs.join(" ")}`,
    },
    streamableHttp: {
      url: params.httpUrl,
      headerName: "Authorization",
      headerValuePreview:
        params.token && params.token.length >= MCP_MIN_BEARER_TOKEN_LENGTH
          ? `Bearer ${params.token}`
          : "Bearer <ABROGARE_MCP_TOKEN>",
      claudeDesktopJson: JSON.stringify(claudeHttp, null, 2),
      hermesInstallNote: `Streamable HTTP endpoint: ${params.httpUrl} (Authorization: Bearer ${maskMcpToken(params.token) ?? "<token>"})`,
    },
  };
}
