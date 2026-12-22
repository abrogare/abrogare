import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildServer as rawBuildServer } from "./server.js";
import { withCookieJar } from "./test-cookie-jar.js";

const buildServer: typeof rawBuildServer = (options) => withCookieJar(rawBuildServer(options));

describe("Web UI Settings API (GET/PUT /api/settings & POST /api/settings/test-solver)", () => {
  let tempDir: string;
  let storePath: string;
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "abrogare-web-settings-"));
    storePath = join(tempDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    delete process.env.FLARESOLVERR_URL;
    delete process.env.TURNSTILE_SOLVER_URL;
    delete process.env.ABROGARE_ALLOW_PAYWALL_BYPASS;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
    await rm(tempDir, { recursive: true, force: true });
  });

  it("saves Turnstile, FlareSolverr, Paywall Bypass, and idle timeout into the encrypted vault and reflects them in /api/system/status", async () => {
    const app = buildServer();

    const unlockRes = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        passphrase: "correct-horse-battery-staple",
        confirmPassphrase: "correct-horse-battery-staple",
      }),
    });
    expect(unlockRes.status).toBe(200);

    const saveRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flaresolverrUrl: "http://byparr:8191",
        flaresolverrTimeoutMs: 120_000,
        turnstileSolverUrl: "http://127.0.0.1:5000",
        allowPaywallBypass: true,
        sessionIdleMinutes: 25,
      }),
    });
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as {
      effective: {
        flaresolverrUrl: string | null;
        flaresolverrTimeoutMs: number;
        turnstileSolverUrl: string | null;
        allowPaywallBypass: boolean;
        sessionIdleMinutes: number;
      };
    };
    expect(saved.effective.flaresolverrUrl).toBe("http://byparr:8191");
    expect(saved.effective.turnstileSolverUrl).toBe("http://127.0.0.1:5000");
    expect(saved.effective.allowPaywallBypass).toBe(true);
    expect(saved.effective.sessionIdleMinutes).toBe(25);

    // /api/system/status immediately reflects vault-saved settings
    const statusRes = await app.request("/api/system/status");
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as {
      flaresolverrConfigured: boolean;
      turnstileSolverConfigured: boolean;
      paywallBypassEnabled: boolean;
    };
    expect(status.flaresolverrConfigured).toBe(true);
    expect(status.turnstileSolverConfigured).toBe(true);
    expect(status.paywallBypassEnabled).toBe(true);
  });

  it("blocks SSRF solver URLs on PUT /api/settings and POST /api/settings/test-solver", async () => {
    const app = buildServer();
    await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        passphrase: "correct-horse-battery-staple",
        confirmPassphrase: "correct-horse-battery-staple",
      }),
    });

    const badSave = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnstileSolverUrl: "http://169.254.169.254/latest/meta-data" }),
    });
    expect(badSave.status).toBe(400);

    const badTest = await app.request("/api/settings/test-solver", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "flaresolverr", url: "https://2captcha.com" }),
    });
    expect(badTest.status).toBe(400);
  });

  it("renders Settings modal with real design-system dialog, form, switch, and typed input CSS", async () => {
    const app = buildServer();
    const htmlRes = await app.request("/");
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('class="modal-dialog modal-dialog-settings"');
    expect(html).toContain('id="settings-form" class="modal-form"');
    expect(html).toContain('id="setting-throttle-min-delay-s"');
    expect(html).toContain('id="setting-throttle-jitter-s"');
    expect(html).toContain('id="setting-throttle-cooldown-min"');
    expect(html).toContain('id="btn-clear-cooldowns"');
    expect(html).toContain('class="toggle-switch"');
    expect(html).not.toContain('class="modal modal-md"');

    const cssRes = await app.request("/app.css");
    expect(cssRes.status).toBe(200);
    const css = await cssRes.text();
    expect(css).toContain('input[type="url"]');
    expect(css).toContain('input[type="number"]');
    expect(css).toContain(".badge-xs");
    expect(css).toContain(".btn-xs");
    expect(css).not.toContain("var(--text-muted)");
  });

  it("validates, persists, and resets brokerThrottle settings via PUT /api/settings", async () => {
    const app = buildServer();
    const unlockRes = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        passphrase: "correct-horse-battery-staple",
        confirmPassphrase: "correct-horse-battery-staple",
      }),
    });
    expect(unlockRes.status).toBe(200);

    const bad = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerThrottle: { minDelayMs: 999_999 } }),
    });
    expect(bad.status).toBe(400);

    const saved = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        brokerThrottle: { minDelayMs: 12_000, jitterMs: 5_000, cooldownMinutes: 45 },
      }),
    });
    expect(saved.status).toBe(200);
    const savedBody = await saved.json();
    expect(savedBody.effective.brokerThrottle).toEqual({
      minDelayMs: 12_000,
      jitterMs: 5_000,
      cooldownMinutes: 45,
      source: "vault",
    });

    const reset = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brokerThrottle: null }),
    });
    expect(reset.status).toBe(200);
    const resetBody = await reset.json();
    expect(resetBody.effective.brokerThrottle).toEqual({
      minDelayMs: 10_000,
      jitterMs: 8_000,
      cooldownMinutes: 30,
      source: "default",
    });
  });

  it("restores paywallBypassEnabled on GET /api/system/status immediately after server restart + unlock", async () => {
    const app1 = buildServer();
    const u1 = await app1.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        passphrase: "correct-horse-battery-staple",
        confirmPassphrase: "correct-horse-battery-staple",
      }),
    });
    expect(u1.status).toBe(200);

    const saveRes = await app1.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowPaywallBypass: true }),
    });
    expect(saveRes.status).toBe(200);

    // Simulate container update / server restart pointing at the same encrypted vault
    const app2 = buildServer();

    // While locked: status reports Off without 423 when not probing
    const lockedStatusRes = await app2.request("/api/system/status");
    expect(lockedStatusRes.status).toBe(200);
    expect((await lockedStatusRes.json()).paywallBypassEnabled).toBe(false);

    // Unlock on the restarted server -> status immediately reflects vaulted paywallBypassEnabled: true
    const u2 = await app2.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "correct-horse-battery-staple" }),
    });
    expect(u2.status).toBe(200);

    const unlockedStatusRes = await app2.request("/api/system/status?probe=1");
    expect(unlockedStatusRes.status).toBe(200);
    expect((await unlockedStatusRes.json()).paywallBypassEnabled).toBe(true);
  });

  it("serves directional relationship UI, post-unlock status refresh, and Needs Solver support", async () => {
    const app = buildServer();
    const html = await (await app.request("/")).text();
    expect(html).toContain(">is the parent of<");
    expect(html).toContain(">is the child of<");
    expect(html).toContain('id="rel-swap-btn"');
    expect(html).toContain('id="rel-preview"');

    const js = await (await app.request("/app.js")).text();
    expect(js).toContain("refreshSystemStatus({ probe: true })");
    expect(js).toContain("isRowSolverRequired");
    expect(js).toContain("requires_turnstile_solver");
    expect(js).toContain("updateRelationshipPreview");
    expect(js).toContain("(${nameB} is the child of ${nameA})");
    expect(js).toContain("(${nameB} is the parent of ${nameA})");
    expect(js).not.toContain("${nameA}'s");
    expect(html).toContain('id="setting-builtin-solver"');
    expect(js).toContain("hasBuiltinSolverReady");
  });

  it("defaults builtinSolverEnabled to true in /api/system/status and persists vault toggle via PUT /api/settings (Spec 003 AC-5)", async () => {
    const app = buildServer();

    const initialStatus = await (await app.request("/api/system/status")).json();
    expect(initialStatus.builtinSolverEnabled).toBe(true);
    expect(typeof initialStatus.builtinSolverAvailable).toBe("boolean");
    expect(
      initialStatus.builtinSolverUnavailableReason === null ||
        typeof initialStatus.builtinSolverUnavailableReason === "string",
    ).toBe(true);

    const unlock = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        passphrase: "correct-horse-battery-staple",
        confirmPassphrase: "correct-horse-battery-staple",
      }),
    });
    expect(unlock.status).toBe(200);

    const saveOff = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ builtinSolverEnabled: false }),
    });
    expect(saveOff.status).toBe(200);
    const saveOffJson = await saveOff.json();
    expect(saveOffJson.effective.builtinSolverEnabled).toBe(false);
    expect(saveOffJson.effective.sources.builtinSolverEnabled).toBe("vault");

    const statusOff = await (await app.request("/api/system/status")).json();
    expect(statusOff.builtinSolverEnabled).toBe(false);

    // Lock clears runtime vault override back to default true
    await app.request("/api/lock", { method: "POST" });
    const statusLocked = await (await app.request("/api/system/status")).json();
    expect(statusLocked.builtinSolverEnabled).toBe(true);
  });

  it("persists strictNameOnlySearch via PUT /api/settings, validates input, and serves UI toggle (Spec 011 AC-5)", async () => {
    const app = buildServer();
    const html = await (await app.request("/")).text();
    expect(html).toContain('id="setting-strict-name-only"');

    await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        passphrase: "correct-horse-battery-staple",
        confirmPassphrase: "correct-horse-battery-staple",
      }),
    });

    const initial = await (await app.request("/api/settings")).json();
    expect(initial.effective.strictNameOnlySearch).toBe(false);
    expect(initial.effective.sources.strictNameOnlySearch).toBe("default");

    const invalid = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strictNameOnlySearch: "yes" }),
    });
    expect(invalid.status).toBe(400);

    const enabled = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strictNameOnlySearch: true }),
    });
    expect(enabled.status).toBe(200);
    const enabledJson = await enabled.json();
    expect(enabledJson.effective.strictNameOnlySearch).toBe(true);
    expect(enabledJson.effective.sources.strictNameOnlySearch).toBe("vault");

    const reset = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strictNameOnlySearch: null }),
    });
    expect(reset.status).toBe(200);
    const resetJson = await reset.json();
    expect(resetJson.effective.strictNameOnlySearch).toBe(false);
    expect(resetJson.effective.sources.strictNameOnlySearch).toBe("default");
  });
});
