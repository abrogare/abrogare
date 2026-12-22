#!/usr/bin/env node
/**
 * Dedicated local desktop-host entry point for the Tauri 2 native wrapper
 * (Spec 019).
 *
 * Security invariants:
 * - Binds exclusively to 127.0.0.1 on an OS-assigned ephemeral port (port 0)
 *   so it never collides with CLI/Docker installs or exposes a LAN socket.
 * - Optionally waits for a single `GO` line on stdin (`--wait-for-go`) so the
 *   parent host can attach OS process-tree containment (e.g. a Windows Job
 *   Object) before the server starts listening or spawning child browsers.
 * - Emits a single structured stdout readiness line containing only the bound
 *   loopback host and port (never secrets, vault paths, or PII).
 * - Exits cleanly and idempotently on SIGINT, SIGTERM, or stdin EOF.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import {
  readAppEnv,
  resolveDefaultDataDir,
  resolveUnlockSource,
  type AbrogareMcpDeps,
} from "@abrogare/core";
import { createDedicatedMcpApp } from "./mcp-route.js";
import type { EffectiveMcpConfig } from "./mcp-local-config.js";
import type { DesktopUpdaterBridge } from "./update-checker.js";
import { start } from "./server.js";

export const DESKTOP_HOST_BIND_ADDR = "127.0.0.1";
export const DESKTOP_READY_PREFIX = "ABROGARE_DESKTOP_READY ";
export const DESKTOP_CMD_PREFIX = "ABROGARE_DESKTOP_CMD ";
export const DESKTOP_RES_PREFIX = "ABROGARE_DESKTOP_RES ";

interface DesktopControlResponse {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

/**
 * Framed JSON-over-stdio RPC bridge between `desktop-host.js` (Node) and the
 * Tauri 2 Rust host (`apps/desktop/src-tauri/src/lib.rs`).
 *
 * Security invariants:
 * - Uses the existing private parent↔child stdin/stdout pipes (zero new TCP
 *   ports, zero `withGlobalTauri`, zero remote WebView IPC exposure).
 * - Allowlists strictly `check_update` and `install_update` commands.
 * - Enforces per-command timeouts and rejects all pending requests on EOF.
 */
export function createDesktopStdioUpdaterBridge(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  options?: { checkTimeoutMs?: number; installTimeoutMs?: number },
): DesktopUpdaterBridge & { dispose: () => void } {
  const checkTimeoutMs = options?.checkTimeoutMs ?? 30_000;
  const installTimeoutMs = options?.installTimeoutMs ?? 300_000;
  const pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let lineBuffer = "";
  let disposed = false;

  const failAll = (reason: string): void => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  };

  const handleLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith(DESKTOP_RES_PREFIX)) return;
    let parsed: DesktopControlResponse;
    try {
      parsed = JSON.parse(trimmed.slice(DESKTOP_RES_PREFIX.length)) as DesktopControlResponse;
    } catch {
      return;
    }
    if (!parsed || typeof parsed.id !== "string") return;
    const entry = pending.get(parsed.id);
    if (!entry) return;
    pending.delete(parsed.id);
    clearTimeout(entry.timer);
    if (parsed.ok) {
      entry.resolve(parsed.data);
    } else {
      entry.reject(new Error(typeof parsed.error === "string" && parsed.error ? parsed.error : "Desktop updater command failed."));
    }
  };

  const onData = (chunk: Buffer | string): void => {
    lineBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (lineBuffer.length > 524_288) {
      lineBuffer = "";
      return;
    }
    let idx = lineBuffer.indexOf("\n");
    while (idx !== -1) {
      const line = lineBuffer.slice(0, idx);
      lineBuffer = lineBuffer.slice(idx + 1);
      handleLine(line);
      idx = lineBuffer.indexOf("\n");
    }
  };

  const onEnd = (): void => {
    failAll("Desktop host control pipe closed.");
  };

  input.on("data", onData);
  input.on("end", onEnd);
  input.on("close", onEnd);

  const sendCommand = <T>(cmd: "check_update" | "install_update", timeoutMs: number): Promise<T> => {
    if (disposed) {
      return Promise.reject(new Error("Desktop updater bridge is closed."));
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Desktop updater command '${cmd}' timed out.`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      const frame = `${DESKTOP_CMD_PREFIX}${JSON.stringify({ id, cmd })}\n`;
      try {
        output.write(frame);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  return {
    checkUpdate: () => sendCommand("check_update", checkTimeoutMs),
    installUpdate: () => sendCommand("install_update", installTimeoutMs),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
      failAll("Desktop updater bridge disposed.");
    },
  };
}

export interface DesktopHostArgs {
  waitForGo: boolean;
  sessionIdleMinutes: number;
}

export interface DesktopHostHandle {
  host: string;
  port: number;
  getMcpState: () => { listening: boolean; port: number | null; error: string | null };
  close: () => Promise<void>;
}

export function parseDesktopHostArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): DesktopHostArgs {
  let waitForGo = false;
  for (const arg of argv) {
    if (arg === "--wait-for-go") {
      waitForGo = true;
    } else if (arg.trim() !== "") {
      throw new Error(`Unsupported desktop-host argument: ${arg}`);
    }
  }

  const rawIdle = readAppEnv("SESSION_IDLE_MINUTES", env);
  let sessionIdleMinutes = 15;
  if (rawIdle !== undefined && rawIdle.trim() !== "") {
    const parsed = Number.parseInt(rawIdle, 10);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1440) {
      throw new Error("ABROGARE_SESSION_IDLE_MINUTES must be an integer between 0 and 1440.");
    }
    sessionIdleMinutes = parsed;
  }

  return { waitForGo, sessionIdleMinutes };
}

export function formatDesktopReadyLine(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid bound desktop port: ${String(port)}`);
  }
  return `${DESKTOP_READY_PREFIX}${JSON.stringify({ host: DESKTOP_HOST_BIND_ADDR, port })}`;
}

export async function waitForGoSignal(
  input: NodeJS.ReadableStream = process.stdin,
  timeoutMs = 15_000,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let buffer = "";
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onError);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onData = (chunk: Buffer | string): void => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx === -1) {
        if (buffer.length > 64) {
          fail(new Error("Malformed parent handshake on stdin."));
        }
        return;
      }
      const line = buffer.slice(0, newlineIdx).trim();
      if (line === "GO") {
        succeed();
      } else {
        fail(new Error(`Unexpected desktop-host handshake token: ${line || "<empty>"}`));
      }
    };

    const onEnd = (): void => {
      fail(new Error("Parent closed stdin before sending GO handshake."));
    };

    const onError = (err: Error): void => {
      fail(err);
    };

    const timer = setTimeout(() => {
      fail(new Error("Timed out waiting for parent GO handshake."));
    }, timeoutMs);
    timer.unref?.();

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onError);
    input.resume?.();
  });
}

function closeHttpServer(srv: ServerType): Promise<void> {
  return new Promise<void>((resolve) => {
    srv.close(() => resolve());
    const maybeCloseAll = (srv as { closeAllConnections?: () => void }).closeAllConnections;
    maybeCloseAll?.call(srv);
  });
}

export async function startDesktopHost(options?: {
  sessionIdleMinutes?: number;
  env?: Record<string, string | undefined>;
  desktopUpdaterBridge?: DesktopUpdaterBridge;
  updateFetchImpl?: typeof fetch;
  appVersion?: string;
}): Promise<DesktopHostHandle> {
  const env = options?.env ?? process.env;
  const unlockSource = resolveUnlockSource(env);
  if (unlockSource.kind === "passphrase-prompt" && !readAppEnv("WEB_STORE_PATH", env)?.trim()) {
    const storePath = join(resolveDefaultDataDir(undefined, undefined, env), "household.enc.json");
    env.ABROGARE_WEB_STORE_PATH = storePath;
  }

  let mcpResolver:
    | {
        resolveDeps: () => AbrogareMcpDeps;
        resolveConfig: () => EffectiveMcpConfig;
      }
    | undefined;
  let mcpServer: ServerType | null = null;
  let mcpState: { listening: boolean; port: number | null; error: string | null } = {
    listening: false,
    port: null,
    error: null,
  };
  let mcpTransition: Promise<void> = Promise.resolve();

  const stopDedicatedMcp = async (): Promise<void> => {
    const running = mcpServer;
    mcpServer = null;
    if (running) {
      await closeHttpServer(running);
    }
    mcpState = { listening: false, port: null, error: null };
  };

  const applyMcpConfig = async (
    cfg: EffectiveMcpConfig,
  ): Promise<{ listening: boolean; port: number | null; error: string | null }> => {
    const task = async (): Promise<void> => {
      if (!cfg.enabled || !mcpResolver) {
        await stopDedicatedMcp();
        return;
      }
      if (mcpServer && mcpState.listening && mcpState.port === cfg.port) {
        return;
      }
      await stopDedicatedMcp();

      const mcpApp = createDedicatedMcpApp(mcpResolver.resolveDeps, mcpResolver.resolveConfig);
      try {
        const srv = serve({
          fetch: mcpApp.fetch,
          port: cfg.port,
          hostname: DESKTOP_HOST_BIND_ADDR,
        });
        const boundPort = await new Promise<number>((resolve, reject) => {
          const onErr = (err: Error): void => {
            srv.off("listening", onReady);
            reject(err);
          };
          const onReady = (): void => {
            srv.off("error", onErr);
            const addr = srv.address();
            if (!addr || typeof addr === "string" || typeof addr.port !== "number") {
              reject(new Error("Failed to determine dedicated loopback MCP port."));
              return;
            }
            resolve(addr.port);
          };
          srv.once("error", onErr);
          srv.once("listening", onReady);
        });
        mcpServer = srv;
        mcpState = { listening: true, port: boundPort, error: null };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        mcpServer = null;
        mcpState = {
          listening: false,
          port: cfg.port,
          error: `Could not bind 127.0.0.1:${cfg.port} for MCP (${msg}). Pick another local port in Settings.`,
        };
      }
    };

    const next = mcpTransition.then(task, task);
    mcpTransition = next;
    await next;
    return { ...mcpState };
  };

  const idleMinutes = options?.sessionIdleMinutes ?? 15;
  let cleanupServer: (() => void) | undefined;
  const server = start(
    0,
    {
      tlsEnabled: false,
      enableHsts: false,
      desktopMode: true,
      ...(options?.desktopUpdaterBridge ? { desktopUpdaterBridge: options.desktopUpdaterBridge } : {}),
      ...(options?.updateFetchImpl ? { updateFetchImpl: options.updateFetchImpl } : {}),
      ...(options?.appVersion ? { appVersion: options.appVersion } : {}),
      sessionIdleTimeoutMs: idleMinutes * 60_000,
      mcpDesktopBridge: {
        getState: () => ({ ...mcpState }),
        applyConfig: applyMcpConfig,
      },
      onRegisterMcpResolver: (resolver) => {
        mcpResolver = resolver;
      },
      onRegisterCleanup: (fn) => {
        cleanupServer = fn;
      },
    },
    DESKTOP_HOST_BIND_ADDR,
  );

  const port = await new Promise<number>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const addr = server.address();
      if (
        !addr ||
        typeof addr === "string" ||
        typeof addr.port !== "number" ||
        !Number.isInteger(addr.port) ||
        addr.port <= 0
      ) {
        reject(new Error("Failed to determine OS-assigned loopback port."));
        return;
      }
      resolve(addr.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
  });

  if (mcpResolver) {
    const initialMcp = mcpResolver.resolveConfig();
    if (initialMcp.enabled) {
      await applyMcpConfig(initialMcp);
    }
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    cleanupServer?.();
    await stopDedicatedMcp();
    await closeHttpServer(server);
  };

  return {
    host: DESKTOP_HOST_BIND_ADDR,
    port,
    getMcpState: () => ({ ...mcpState }),
    close,
  };
}

async function runCli(): Promise<void> {
  const args = parseDesktopHostArgs(process.argv.slice(2), process.env);
  if (args.waitForGo) {
    await waitForGoSignal(process.stdin);
  }

  const updaterBridge = args.waitForGo
    ? createDesktopStdioUpdaterBridge(process.stdin, process.stdout)
    : undefined;

  const handle = await startDesktopHost({
    sessionIdleMinutes: args.sessionIdleMinutes,
    ...(updaterBridge ? { desktopUpdaterBridge: updaterBridge } : {}),
  });

  let shuttingDown = false;
  const shutdown = (exitCode = 0): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    updaterBridge?.dispose();
    const hardExit = setTimeout(() => process.exit(exitCode), 3_000);
    hardExit.unref?.();
    void handle.close().finally(() => {
      clearTimeout(hardExit);
      process.exit(exitCode);
    });
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  // If the Tauri host dies unexpectedly, stdin reaches EOF — shut down cleanly so no orphan survives.
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  process.stdin.resume();

  process.stdout.write(`${formatDesktopReadyLine(handle.port)}\n`);
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("desktop-host.js") || process.argv[1].endsWith("desktop-host.ts"));

if (isDirectExecution) {
  runCli().catch((err) => {
    process.stderr.write(
      `Abrogare desktop-host failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
