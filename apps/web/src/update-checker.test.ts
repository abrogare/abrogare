import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalEncryptedFileStore } from "@abrogare/core";
import {
  ABROGARE_LATEST_MANIFEST_URL,
  ABROGARE_RELEASES_API_URL,
  ABROGARE_RELEASES_PAGE_URL,
  checkForUpdatesOnline,
  compareSemver,
  isAllowedAbrogareReleaseUrl,
  isUpdateAvailable,
  parseSemver,
  sanitizeReleaseUrl,
  UPDATE_CHECK_USER_AGENT,
  type DesktopUpdaterBridge,
} from "./update-checker.js";
import {
  createDesktopStdioUpdaterBridge,
  DESKTOP_CMD_PREFIX,
  DESKTOP_RES_PREFIX,
} from "./desktop-host.js";
import { buildServer } from "./server.js";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");

function makeSyntheticMinisign(comment = "abrogare-test"): string {
  const payload = [
    `untrusted comment: signature from tauri secret key`,
    `RWSRP2SPGK8DrTv7rLHi3f/xVfmstZguOheejcUYxXBnA2bLUh+20Zx2`,
    `trusted comment: timestamp:1766400000\tfile:${comment}`,
    `AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==`,
  ].join("\n");
  return Buffer.from(payload, "utf8").toString("base64");
}

describe("Spec 027 (AC-1, AC-2): SemVer comparison & strict URL guard", () => {
  it("AC-2: parses and compares SemVer 2.0.0 versions including prereleases", () => {
    expect(parseSemver("v0.2.0")?.normalized).toBe("0.2.0");
    expect(parseSemver("1.2.3-rc.1")?.prerelease).toEqual(["rc", "1"]);
    expect(parseSemver("not-a-version")).toBeNull();

    expect(compareSemver("0.1.0", "0.2.0")).toBe(-1);
    expect(compareSemver("0.2.0", "0.2.0")).toBe(0);
    expect(compareSemver("0.2.1", "0.2.0")).toBe(1);
    expect(compareSemver("0.2.0-rc.1", "0.2.0")).toBe(-1);
    expect(compareSemver("0.2.0-rc.2", "0.2.0-rc.10")).toBe(-1);
    expect(compareSemver("0.2.0-1", "0.2.0-alpha")).toBe(-1);
    expect(compareSemver("bad", "0.2.0")).toBeNull();

    expect(isUpdateAvailable("0.1.0", "0.2.0")).toBe(true);
    expect(isUpdateAvailable("0.2.0", "0.2.0")).toBe(false);
    expect(isUpdateAvailable("0.3.0", "0.2.0")).toBe(false);
  });

  it("AC-1: allows only official Abrogare HTTPS GitHub release URLs", () => {
    expect(isAllowedAbrogareReleaseUrl(ABROGARE_LATEST_MANIFEST_URL)).toBe(true);
    expect(isAllowedAbrogareReleaseUrl(ABROGARE_RELEASES_API_URL)).toBe(true);
    expect(isAllowedAbrogareReleaseUrl(ABROGARE_RELEASES_PAGE_URL)).toBe(true);
    expect(isAllowedAbrogareReleaseUrl("https://github.com/abrogare/abrogare/releases/tag/v0.2.0")).toBe(true);

    // Reject HTTP, lookalike hosts, credentials, other repos, and arbitrary domains
    expect(isAllowedAbrogareReleaseUrl("http://github.com/abrogare/abrogare/releases/latest")).toBe(false);
    expect(isAllowedAbrogareReleaseUrl("https://github.com/evil/abrogare/releases/latest")).toBe(false);
    expect(isAllowedAbrogareReleaseUrl("https://evil.example/latest.json")).toBe(false);
    expect(
      isAllowedAbrogareReleaseUrl(`https://acct:pw${"@"}github.com/abrogare/abrogare/releases/latest`),
    ).toBe(false);
    expect(isAllowedAbrogareReleaseUrl("javascript:alert(1)")).toBe(false);

    expect(sanitizeReleaseUrl("https://evil.example/phish", "0.2.0")).toBe(
      "https://github.com/abrogare/abrogare/releases/tag/v0.2.0",
    );
    expect(sanitizeReleaseUrl("https://evil.example/phish", null)).toBe(ABROGARE_RELEASES_PAGE_URL);
  });
});

describe("Spec 027 (AC-1, AC-2): On-demand online update checker", () => {
  it("AC-2: reads Tauri latest.json manifest when available without calling GitHub API", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(ABROGARE_LATEST_MANIFEST_URL);
      return new Response(
        JSON.stringify({
          version: "0.2.0",
          notes: "Added signed Desktop self-updater.",
          pub_date: "2026-12-22T14:00:00Z",
          platforms: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const result = await checkForUpdatesOnline({
      currentVersion: "0.1.0",
      installMode: "docker",
      fetchImpl: fetchMock,
      now: () => new Date("2026-12-22T14:05:00Z"),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      updateAvailable: true,
      canSelfUpdate: false,
      installMode: "docker",
      source: "github_manifest",
      releaseUrl: "https://github.com/abrogare/abrogare/releases/tag/v0.2.0",
      notes: "Added signed Desktop self-updater.",
      publishedAt: "2026-12-22T14:00:00Z",
    });
  });

  it("AC-2: falls back cleanly to GitHub Releases API when latest.json is 404 (pre-signed releases)", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === ABROGARE_LATEST_MANIFEST_URL) {
        return new Response("Not Found", { status: 404 });
      }
      expect(String(url)).toBe(ABROGARE_RELEASES_API_URL);
      return new Response(
        JSON.stringify({
          tag_name: "v0.1.0",
          html_url: "https://github.com/abrogare/abrogare/releases/tag/v0.1.0",
          body: "Initial release",
          published_at: "2026-12-18T21:32:59Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const result = await checkForUpdatesOnline({
      currentVersion: "0.1.0",
      installMode: "cli",
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.updateAvailable).toBe(false);
    expect(result.source).toBe("github_releases_api");
    expect(result.latestVersion).toBe("0.1.0");
  });

  it("AC-1: rejects non-official URLs fail-closed before issuing any fetch", async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    await expect(
      checkForUpdatesOnline({
        currentVersion: "0.1.0",
        installMode: "cli",
        manifestUrl: "https://attacker.example/latest.json",
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(/non-official Abrogare endpoint/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a static User-Agent and never leaks local package.json or installed version in outbound headers (CodeQL #54)", async () => {
    const capturedRequests: Array<{ url: string; headers: Headers }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      capturedRequests.push({ url: String(url), headers: new Headers(init?.headers) });
      if (String(url) === ABROGARE_LATEST_MANIFEST_URL) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          tag_name: "v9.9.0",
          html_url: "https://github.com/abrogare/abrogare/releases/tag/v9.9.0",
          body: "Release notes",
          published_at: "2026-12-22T15:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    // 1. Divergent synthetic SemVer canary: must stay local and never enter outbound headers or URLs.
    const canaryVersion = "9.8.7-canary.42";
    const canaryResult = await checkForUpdatesOnline({
      currentVersion: canaryVersion,
      installMode: "docker",
      fetchImpl: fetchMock,
    });
    expect(canaryResult.currentVersion).toBe(canaryVersion);
    expect(canaryResult.updateAvailable).toBe(true);
    expect(UPDATE_CHECK_USER_AGENT).toBe("Abrogare");
    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]?.url).toBe(ABROGARE_LATEST_MANIFEST_URL);
    expect(capturedRequests[1]?.url).toBe(ABROGARE_RELEASES_API_URL);
    for (const req of capturedRequests) {
      expect(req.headers.get("user-agent")).toBe(UPDATE_CHECK_USER_AGENT);
      expect(req.url).not.toContain(canaryVersion);
      for (const [, value] of req.headers.entries()) {
        expect(value).not.toContain(canaryVersion);
      }
    }

    // 2. Omitted currentVersion (read from local package.json): file data must never enter outbound requests.
    capturedRequests.length = 0;
    const fromDiskResult = await checkForUpdatesOnline({
      installMode: "cli",
      fetchImpl: fetchMock,
    });
    expect(parseSemver(fromDiskResult.currentVersion)).not.toBeNull();
    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]?.url).toBe(ABROGARE_LATEST_MANIFEST_URL);
    expect(capturedRequests[1]?.url).toBe(ABROGARE_RELEASES_API_URL);
    for (const req of capturedRequests) {
      expect(req.headers.get("user-agent")).toBe(UPDATE_CHECK_USER_AGENT);
      for (const [, value] of req.headers.entries()) {
        expect(value).not.toContain(fromDiskResult.currentVersion);
      }
    }
  });
});

describe("Spec 027 (AC-3): Desktop stdio control RPC bridge", () => {
  it("frames check_update and install_update commands and correlates responses by id", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const bridge = createDesktopStdioUpdaterBridge(input, output, {
      checkTimeoutMs: 5_000,
      installTimeoutMs: 5_000,
    });

    output.on("data", (chunk: Buffer) => {
      const line = chunk.toString("utf8").trim();
      expect(line.startsWith(DESKTOP_CMD_PREFIX)).toBe(true);
      const req = JSON.parse(line.slice(DESKTOP_CMD_PREFIX.length)) as { id: string; cmd: string };
      if (req.cmd === "check_update") {
        input.write(
          `${DESKTOP_RES_PREFIX}${JSON.stringify({
            id: req.id,
            ok: true,
            data: {
              currentVersion: "0.1.0",
              latestVersion: "0.2.0",
              updateAvailable: true,
              canSelfUpdate: true,
              notes: "Signed release",
              publishedAt: "2026-12-22T15:00:00Z",
            },
          })}\n`,
        );
      } else if (req.cmd === "install_update") {
        input.write(
          `${DESKTOP_RES_PREFIX}${JSON.stringify({
            id: req.id,
            ok: false,
            error: "Signature verification failed",
          })}\n`,
        );
      }
    });

    const checkRes = await bridge.checkUpdate();
    expect(checkRes.updateAvailable).toBe(true);
    expect(checkRes.canSelfUpdate).toBe(true);
    expect(checkRes.latestVersion).toBe("0.2.0");

    await expect(bridge.installUpdate()).rejects.toThrow("Signature verification failed");
    bridge.dispose();
  });

  it("rejects in-flight commands immediately if parent pipe closes", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const bridge = createDesktopStdioUpdaterBridge(input, output);

    const pending = bridge.checkUpdate();
    input.end();
    await expect(pending).rejects.toThrow(/pipe closed/i);
    bridge.dispose();
  });
});

describe("Spec 027 (AC-1, AC-2, AC-3): Authenticated /api/system/updates/* routes", () => {
  const dirs: string[] = [];
  const origStorePath = process.env.ABROGARE_WEB_STORE_PATH;

  afterEach(() => {
    if (origStorePath === undefined) {
      delete process.env.ABROGARE_WEB_STORE_PATH;
    } else {
      process.env.ABROGARE_WEB_STORE_PATH = origStorePath;
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function bootTestServer(opts: {
    desktopMode?: boolean;
    desktopUpdaterBridge?: DesktopUpdaterBridge;
    updateFetchImpl?: typeof fetch;
  }) {
    const dir = mkdtempSync(join(tmpdir(), "abrogare-upd-"));
    dirs.push(dir);
    const storePath = join(dir, "household.enc.json");
    const passphrase = randomBytes(16).toString("hex");
    const store = new LocalEncryptedFileStore(storePath, passphrase);
    await store.save({ people: [], records: [] });
    process.env.ABROGARE_WEB_STORE_PATH = storePath;

    const app = buildServer({
      appVersion: "0.1.0",
      ...(opts.desktopMode !== undefined ? { desktopMode: opts.desktopMode } : {}),
      ...(opts.desktopUpdaterBridge ? { desktopUpdaterBridge: opts.desktopUpdaterBridge } : {}),
      ...(opts.updateFetchImpl ? { updateFetchImpl: opts.updateFetchImpl } : {}),
    });

    // Locked vault returns 423 on all update routes
    expect((await app.request("/api/system/updates/status")).status).toBe(423);
    expect(
      (await app.request("/api/system/updates/check", { method: "POST", headers: { Origin: "http://127.0.0.1:4173" } }))
        .status,
    ).toBe(423);
    expect(
      (
        await app.request("/api/system/updates/install", {
          method: "POST",
          headers: { Origin: "http://127.0.0.1:4173" },
        })
      ).status,
    ).toBe(423);

    // Unlock session to acquire session cookie
    const unlockRes = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:4173" },
      body: JSON.stringify({ passphrase }),
    });
    expect(unlockRes.status).toBe(200);
    const cookie = unlockRes.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toContain("abrogare_session=");
    return { app, cookie, origin: "http://127.0.0.1:4173" };
  }

  it("AC-1: never makes network calls on GET /status and blocks /install outside Desktop mode", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ version: "0.2.0", notes: "New release", pub_date: "2026-12-22T15:00:00Z" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    const { app, cookie, origin } = await bootTestServer({
      desktopMode: false,
      updateFetchImpl: fetchMock,
    });

    const statusRes = await app.request("/api/system/updates/status", {
      headers: { Cookie: cookie },
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      currentVersion: "0.1.0",
      canSelfUpdate: false,
      lastCheckedAt: null,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const checkRes = await app.request("/api/system/updates/check", {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin },
    });
    expect(checkRes.status).toBe(200);
    expect(await checkRes.json()).toMatchObject({
      latestVersion: "0.2.0",
      updateAvailable: true,
      canSelfUpdate: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const installRes = await app.request("/api/system/updates/install", {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin },
    });
    expect(installRes.status).toBe(400);
  });

  it("AC-2: uses native Tauri updater bridge in Desktop mode for check and install", async () => {
    const bridge: DesktopUpdaterBridge = {
      checkUpdate: vi.fn(async () => ({
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        updateAvailable: true,
        canSelfUpdate: true,
        notes: "Signed release notes",
        publishedAt: "2026-12-22T15:00:00Z",
      })),
      installUpdate: vi.fn(async () => ({
        status: "installing" as const,
        version: "0.2.0",
        message: "Signature verified — restarting Abrogare...",
      })),
    };

    const { app, cookie, origin } = await bootTestServer({
      desktopMode: true,
      desktopUpdaterBridge: bridge,
    });

    const checkRes = await app.request("/api/system/updates/check", {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin },
    });
    expect(checkRes.status).toBe(200);
    expect(await checkRes.json()).toMatchObject({
      latestVersion: "0.2.0",
      updateAvailable: true,
      canSelfUpdate: true,
      source: "tauri_updater",
    });

    const installRes = await app.request("/api/system/updates/install", {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin },
    });
    expect(installRes.status).toBe(200);
    expect(await installRes.json()).toMatchObject({
      status: "installing",
      version: "0.2.0",
    });
  });

  it("AC-2: falls back to online GitHub check (manual-only) when Tauri bridge returns an error", async () => {
    const bridge: DesktopUpdaterBridge = {
      checkUpdate: vi.fn(async () => {
        throw new Error("latest.json 404");
      }),
      installUpdate: vi.fn(),
    };
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === ABROGARE_LATEST_MANIFEST_URL) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({ tag_name: "v0.2.0", body: "Fallback notes" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const { app, cookie, origin } = await bootTestServer({
      desktopMode: true,
      desktopUpdaterBridge: bridge,
      updateFetchImpl: fetchMock,
    });

    const checkRes = await app.request("/api/system/updates/check", {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin },
    });
    expect(checkRes.status).toBe(200);
    expect(await checkRes.json()).toMatchObject({
      latestVersion: "0.2.0",
      updateAvailable: true,
      canSelfUpdate: false,
      source: "github_releases_api",
    });
  });
});

describe("Spec 027 (AC-4, AC-5): Release updater manifest generator, tray wiring & Tauri config overlay", () => {
  it("AC-4: wires native tray Check for Updates item with tauri-plugin-updater and tauri-plugin-dialog", () => {
    const cargo = readFileSync(join(REPO_ROOT, "apps/desktop/src-tauri/Cargo.toml"), "utf8");
    const libRs = readFileSync(join(REPO_ROOT, "apps/desktop/src-tauri/src/lib.rs"), "utf8");
    expect(cargo).toContain('tauri-plugin-updater = "2"');
    expect(cargo).toContain('tauri-plugin-dialog = "2"');
    expect(libRs).toContain('"check_updates"');
    expect(libRs).toContain("run_tray_update_check");
    expect(libRs).toContain("tauri_plugin_updater::Builder::new().build()");
    expect(libRs).toContain("tauri_plugin_dialog::init()");
  });

  it("AC-5: builds valid Tauri v2 latest.json for all 3 platforms and rejects missing signatures", async () => {
    const mod = (await import("../../../scripts/generate-updater-manifest.mjs")) as {
      buildUpdaterManifest: (opts: {
        version: string;
        assetsDir: string;
        notes?: string;
        pubDate?: string;
        requirePlatforms?: string[];
      }) => {
        version: string;
        notes: string;
        pub_date: string;
        platforms: Record<string, { url: string; signature: string }>;
      };
    };

    const dir = mkdtempSync(join(tmpdir(), "abrogare-manifest-"));
    try {
      const files = [
        "Abrogare_0.2.0_x64-setup.exe",
        "Abrogare_0.2.0_aarch64.app.tar.gz",
        "Abrogare_0.2.0_amd64.AppImage",
      ];
      for (const f of files) {
        writeFileSync(join(dir, f), "binary-placeholder");
        writeFileSync(join(dir, `${f}.sig`), makeSyntheticMinisign(f));
      }

      const manifest = mod.buildUpdaterManifest({
        version: "0.2.0",
        assetsDir: dir,
        notes: "Release 0.2.0",
        pubDate: "2026-12-22T15:00:00Z",
        requirePlatforms: ["windows-x86_64", "darwin-aarch64", "linux-x86_64"],
      });

      expect(manifest.version).toBe("0.2.0");
      expect(manifest.platforms["windows-x86_64"]?.url).toBe(
        "https://github.com/abrogare/abrogare/releases/download/v0.2.0/Abrogare_0.2.0_x64-setup.exe",
      );
      expect(manifest.platforms["darwin-aarch64"]?.url).toBe(
        "https://github.com/abrogare/abrogare/releases/download/v0.2.0/Abrogare_0.2.0_aarch64.app.tar.gz",
      );
      expect(manifest.platforms["linux-x86_64"]?.url).toBe(
        "https://github.com/abrogare/abrogare/releases/download/v0.2.0/Abrogare_0.2.0_amd64.AppImage",
      );

      // Corrupted/non-minisign signature must fail closed
      writeFileSync(join(dir, "Abrogare_0.2.0_amd64.AppImage.sig"), "not-a-valid-signature");
      expect(() =>
        mod.buildUpdaterManifest({
          version: "0.2.0",
          assetsDir: dir,
        }),
      ).toThrow(/Invalid or empty Ed25519 minisign signature/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps base tauri.conf.json key-free while tauri.release.conf.json enables signed artifacts", () => {
    const base = JSON.parse(
      readFileSync(join(REPO_ROOT, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"),
    ) as {
      bundle?: {
        createUpdaterArtifacts?: boolean;
        targets?: string[] | string;
        windows?: { nsis?: { installerHooks?: string } };
      };
      plugins?: { updater?: { pubkey?: string; endpoints?: string[] } };
    };
    const overlay = JSON.parse(
      readFileSync(join(REPO_ROOT, "apps/desktop/src-tauri/tauri.release.conf.json"), "utf8"),
    ) as {
      bundle?: { createUpdaterArtifacts?: boolean };
    };

    expect(base.bundle?.createUpdaterArtifacts).toBeUndefined();
    expect(base.plugins?.updater?.endpoints).toEqual([ABROGARE_LATEST_MANIFEST_URL]);
    expect(base.plugins?.updater?.pubkey?.length).toBeGreaterThan(60);
    expect(overlay.bundle?.createUpdaterArtifacts).toBe(true);

    // Windows ships NSIS-only (matching latest.json) with $INSTDIR-scoped process release hooks
    expect(Array.isArray(base.bundle?.targets)).toBe(true);
    expect(base.bundle?.targets).toContain("nsis");
    expect(base.bundle?.targets).not.toContain("msi");
    expect(base.bundle?.windows?.nsis?.installerHooks).toBe("./windows/hooks.nsh");

    const hooks = readFileSync(join(REPO_ROOT, "apps/desktop/src-tauri/windows/hooks.nsh"), "utf8");
    expect(hooks).toContain("!macro NSIS_HOOK_PREINSTALL");
    expect(hooks).toContain("!macro NSIS_HOOK_PREUNINSTALL");
    expect(hooks).toContain("SetEnvironmentVariableW");
    expect(hooks).toContain("Sysnative");
    expect(hooks).toContain("ExecutablePath.StartsWith");
    expect(hooks).not.toContain("taskkill /F /IM abrogare-desktop.exe /T");
  });
});
