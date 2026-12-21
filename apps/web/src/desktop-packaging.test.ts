import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DESKTOP_READY_PREFIX,
  formatDesktopReadyLine,
  parseDesktopHostArgs,
  startDesktopHost,
} from "./desktop-host.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DESKTOP_HOST_DIST = join(REPO_ROOT, "apps", "web", "dist", "desktop-host.js");
const TAURI_DIR = join(REPO_ROOT, "apps", "desktop", "src-tauri");

interface SpawnedDesktop {
  port: number;
  host: string;
  closeStdinAndWait: () => Promise<number | null>;
  killHard: () => void;
}

function spawnDesktopHostProcess(envOverrides: Record<string, string>): Promise<SpawnedDesktop> {
  return new Promise((resolveReady, rejectReady) => {
    const child = spawn(process.execPath, [DESKTOP_HOST_DIST, "--wait-for-go"], {
      env: {
        ...process.env,
        ABROGARE_TLS: "off",
        ABROGARE_WEB_STORE_PATH: "",
        OPTOUTOS_WEB_STORE_PATH: "",
        BWS_ACCESS_TOKEN: "",
        ABROGARE_BWS_SECRET_ID: "",
        OPTOUTOS_BWS_SECRET_ID: "",
        ...envOverrides,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        rejectReady(new Error(`Timed out waiting for desktop-host readiness. stderr=${stderrBuf}`));
      }
    }, 15_000);

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith(DESKTOP_READY_PREFIX)) {
          const parsed = JSON.parse(line.slice(DESKTOP_READY_PREFIX.length)) as {
            host: string;
            port: number;
          };
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolveReady({
              host: parsed.host,
              port: parsed.port,
              closeStdinAndWait: () =>
                new Promise<number | null>((resolveExit) => {
                  const exitTimer = setTimeout(() => {
                    child.kill();
                    resolveExit(null);
                  }, 5_000);
                  child.once("exit", (code) => {
                    clearTimeout(exitTimer);
                    resolveExit(code);
                  });
                  child.stdin.end();
                }),
              killHard: () => {
                child.kill();
              },
            });
          }
        }
      }
    });

    child.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectReady(
          new Error(`desktop-host exited prematurely with code ${String(code)}: ${stderrBuf}`),
        );
      }
    });

    // Send parent GO handshake immediately after spawn
    child.stdin.write("GO\n");
  });
}

describe("Spec 019: Native Tauri 2 desktop packaging and local host lifecycle", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "abrogare-desktop-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("AC-1: launches desktop-host on 127.0.0.1 ephemeral port after GO handshake and serves zero-PII GET /api/health", async () => {
    expect(existsSync(DESKTOP_HOST_DIST)).toBe(true);
    expect(parseDesktopHostArgs(["--wait-for-go"]).waitForGo).toBe(true);
    expect(formatDesktopReadyLine(54321)).toBe(
      `${DESKTOP_READY_PREFIX}{"host":"127.0.0.1","port":54321}`,
    );

    const dataDir = makeTempDir();
    const proc = await spawnDesktopHostProcess({ ABROGARE_DATA_DIR: dataDir });
    try {
      expect(proc.host).toBe("127.0.0.1");
      expect(proc.port).toBeGreaterThan(0);
      expect(proc.port).toBeLessThanOrEqual(65535);

      const healthRes = await fetch(`http://127.0.0.1:${proc.port}/api/health`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("cache-control")).toContain("no-store");
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      expect(healthBody).toEqual({ status: "ok", service: "abrogare-web" });
      // Must never leak vault lock state, paths, or config on unauthenticated liveness route
      expect(Object.keys(healthBody).sort()).toEqual(["service", "status"]);

      const uiRes = await fetch(`http://127.0.0.1:${proc.port}/`);
      expect(uiRes.status).toBe(200);
    } finally {
      const exitCode = await proc.closeStdinAndWait();
      expect(exitCode).toBe(0);
    }
  }, 15_000);

  it("AC-2: binds a distinct OS-assigned port when another process already occupies a loopback port", async () => {
    const blocker = createServer();
    await new Promise<void>((resolveListen) => blocker.listen(0, "127.0.0.1", resolveListen));
    const addr = blocker.address();
    const occupiedPort = typeof addr === "object" && addr ? addr.port : 0;
    expect(occupiedPort).toBeGreaterThan(0);

    const dataDir = makeTempDir();
    const host = await startDesktopHost({
      env: {
        ...process.env,
        ABROGARE_DATA_DIR: dataDir,
        ABROGARE_WEB_STORE_PATH: "",
      },
    });
    try {
      expect(host.host).toBe("127.0.0.1");
      expect(host.port).toBeGreaterThan(0);
      expect(host.port).not.toBe(occupiedPort);
      // Pre-existing occupant remains undisturbed and listening
      expect(blocker.listening).toBe(true);
    } finally {
      await host.close();
      await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));
    }
  });

  it("AC-3: terminates desktop-host cleanly on parent EOF and enforces Job Object + process-group containment in Rust", async () => {
    const dataDir = makeTempDir();
    const proc = await spawnDesktopHostProcess({ ABROGARE_DATA_DIR: dataDir });
    const startMs = Date.now();
    const exitCode = await proc.closeStdinAndWait();
    expect(exitCode).toBe(0);
    expect(Date.now() - startMs).toBeLessThan(4_000);

    // Server port must no longer accept connections after shutdown
    await expect(fetch(`http://127.0.0.1:${proc.port}/api/health`)).rejects.toThrow();

    const rustLib = readFileSync(join(TAURI_DIR, "src", "lib.rs"), "utf8");
    expect(rustLib).toContain("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE");
    expect(rustLib).toContain("AssignProcessToJobObject");
    expect(rustLib).toContain("cmd.process_group(0)");
    expect(rustLib).toContain("libc::SIGTERM");
    expect(rustLib).toContain("libc::SIGKILL");
    expect(rustLib).toContain("WindowEvent::CloseRequested");
    expect(rustLib).toContain("RunEvent::Exit");
    expect(rustLib).toContain('"quit"');
  });

  it("AC-4: enforces strict loopback-only CSP, minimal capabilities, and Rust external-HTTPS browser handoff", () => {
    const conf = JSON.parse(readFileSync(join(TAURI_DIR, "tauri.conf.json"), "utf8")) as {
      productName: string;
      identifier: string;
      app: {
        withGlobalTauri: boolean;
        windows: unknown[];
        security: { csp: string };
      };
    };
    expect(conf.productName).toBe("Abrogare");
    expect(conf.identifier).toBe("org.abrogare.desktop");
    expect(conf.app.withGlobalTauri).toBe(false);
    expect(conf.app.windows).toEqual([]);

    const csp = conf.app.security.csp;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:*");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("unsafe-inline");

    const capability = JSON.parse(
      readFileSync(join(TAURI_DIR, "capabilities", "default.json"), "utf8"),
    ) as { permissions: string[] };
    expect(capability.permissions).toEqual(["core:default"]);

    const rustLib = readFileSync(join(TAURI_DIR, "src", "lib.rs"), "utf8");
    expect(rustLib).toContain("pub fn classify_navigation");
    expect(rustLib).toContain("NavigationDecision::AllowLocal");
    expect(rustLib).toContain("NavigationDecision::OpenExternalBrowser");
    expect(rustLib).toContain("NavigationDecision::Block");
    expect(rustLib).toContain('"mailto"');
    expect(rustLib).toContain("Failed to enforce owner-only 0700 permissions");
    expect(rustLib).toContain(".on_navigation(");
    expect(rustLib).toContain(".on_new_window(");
    expect(rustLib).toContain("tauri_plugin_opener::init()");
  });

  it("AC-5: persists the encrypted household store inside ABROGARE_DATA_DIR across restarts", async () => {
    const dataDir = makeTempDir();
    const expectedStorePath = join(dataDir, "household.enc.json");

    const first = await spawnDesktopHostProcess({ ABROGARE_DATA_DIR: dataDir });
    try {
      const unlockRes = await fetch(`http://127.0.0.1:${first.port}/api/unlock`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `http://127.0.0.1:${first.port}`,
        },
        body: JSON.stringify({
          passphrase: "desktop-test-passphrase-2026",
          confirmPassphrase: "desktop-test-passphrase-2026",
        }),
      });
      expect(unlockRes.status).toBe(200);
      const setCookie = unlockRes.headers.get("set-cookie");
      expect(setCookie).toBeTruthy();
      const cookieHeader = setCookie!.split(";")[0]!;

      const createRes = await fetch(`http://127.0.0.1:${first.port}/api/people`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `http://127.0.0.1:${first.port}`,
          cookie: cookieHeader,
        },
        body: JSON.stringify({
          firstName: "Alex",
          lastName: "Example",
          emails: ["alex@example.com"],
          phones: ["+1-555-010-0200"],
          dateOfBirth: "1985-04-03",
          addresses: [{ street: "987 Synthetic Street", city: "Madison", state: "WI", zip: "53703" }],
        }),
      });
      expect(createRes.status).toBe(201);
      expect(existsSync(expectedStorePath)).toBe(true);
    } finally {
      expect(await first.closeStdinAndWait()).toBe(0);
    }

    // Second launch pointing at the same OS app-data dir sees the persisted encrypted store
    const second = await spawnDesktopHostProcess({ ABROGARE_DATA_DIR: dataDir });
    try {
      const statusRes = await fetch(`http://127.0.0.1:${second.port}/api/unlock/status`);
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as { storeExists: boolean; locked: boolean };
      expect(status.storeExists).toBe(true);
      expect(status.locked).toBe(true);

      const relogin = await fetch(`http://127.0.0.1:${second.port}/api/unlock`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `http://127.0.0.1:${second.port}`,
        },
        body: JSON.stringify({ passphrase: "desktop-test-passphrase-2026" }),
      });
      expect(relogin.status).toBe(200);
      const reloginCookie = relogin.headers.get("set-cookie")!.split(";")[0]!;
      const peopleRes = await fetch(`http://127.0.0.1:${second.port}/api/people`, {
        headers: { cookie: reloginCookie },
      });
      expect(peopleRes.status).toBe(200);
      const peopleBody = (await peopleRes.json()) as
        | Array<{ firstName: string; lastName: string }>
        | { people: Array<{ firstName: string; lastName: string }> };
      const peopleList = Array.isArray(peopleBody) ? peopleBody : peopleBody.people;
      expect(peopleList.map((p) => `${p.firstName} ${p.lastName}`)).toContain("Alex Example");
    } finally {
      expect(await second.closeStdinAndWait()).toBe(0);
    }
  }, 15_000);

  it("AC-6: runs structural tests without Rust locally and pins 3-OS Cargo + Tauri matrix in GitHub Actions", () => {
    const workflowPath = join(REPO_ROOT, ".github", "workflows", "desktop-build.yml");
    const workflow = readFileSync(workflowPath, "utf8");

    expect(workflow).toContain("ubuntu-24.04");
    expect(workflow).toContain("windows-latest");
    expect(workflow).toContain("macos-latest");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("package-manager-cache: false");
    expect(workflow).toContain("cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml");
    expect(workflow).toMatch(/@tauri-apps\/cli@2\.\d+\.\d+ build/);

    // Every `uses:` entry must be pinned to a full 40-char commit SHA
    const usesMatches = [...workflow.matchAll(/uses:\s*([^\s]+)/g)].map((m) => m[1]!);
    expect(usesMatches.length).toBeGreaterThanOrEqual(4);
    for (const ref of usesMatches) {
      expect(ref).toMatch(/@[0-9a-f]{40}$/);
    }

    // Ensure root package.json verify does not require Cargo locally
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: { verify: string };
    };
    expect(rootPkg.scripts.verify).not.toContain("cargo");
    expect(rootPkg.scripts.verify).toContain("scripts/stage-desktop-resources.mjs");
  });
});
