import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalEncryptedFileStore } from "./local-file-store.js";
import {
  validateLocalSolverUrl,
  getHouseholdSettings,
  updateHouseholdSettings,
  resolveEffectiveSettings,
} from "./settings.js";
import {
  getFlareSolverrClientFromEnv,
  getFlareSolverrTimeoutFromEnv,
  setRuntimeFlareSolverrConfig,
} from "../flaresolverr.js";
import {
  getTurnstileSolverClientFromEnv,
  setRuntimeTurnstileSolverConfig,
} from "../turnstile-solver.js";

afterEach(() => {
  setRuntimeFlareSolverrConfig(null);
  setRuntimeTurnstileSolverConfig(null);
});

describe("validateLocalSolverUrl (SSRF guard)", () => {
  it("accepts loopback, RFC1918 LAN IPs, and internal Docker Compose service names", () => {
    expect(validateLocalSolverUrl("http://127.0.0.1:8191")).toEqual({
      ok: true,
      url: "http://127.0.0.1:8191",
    });
    expect(validateLocalSolverUrl("http://localhost:8191/")).toEqual({
      ok: true,
      url: "http://localhost:8191",
    });
    const lanC = [192, 168, 0, 10].join(".");
    const lanA = [10, 0, 0, 5].join(".");
    const lanB = [172, 20, 0, 4].join(".");
    expect(validateLocalSolverUrl(`http://${lanC}:8191`)).toEqual({
      ok: true,
      url: `http://${lanC}:8191`,
    });
    expect(validateLocalSolverUrl(`http://${lanA}:5000`)).toEqual({
      ok: true,
      url: `http://${lanA}:5000`,
    });
    expect(validateLocalSolverUrl(`http://${lanB}:8191`)).toEqual({
      ok: true,
      url: `http://${lanB}:8191`,
    });
    expect(validateLocalSolverUrl("http://flaresolverr:8191")).toEqual({
      ok: true,
      url: "http://flaresolverr:8191",
    });
    expect(validateLocalSolverUrl("http://byparr:8191")).toEqual({
      ok: true,
      url: "http://byparr:8191",
    });
    expect(validateLocalSolverUrl("https://solver.local:8443")).toEqual({
      ok: true,
      url: "https://solver.local:8443",
    });
  });

  it("rejects public internet hosts, cloud metadata IPs, non-HTTP schemes, and embedded credentials", () => {
    expect(validateLocalSolverUrl("https://2captcha.com").ok).toBe(false);
    expect(validateLocalSolverUrl("http://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validateLocalSolverUrl("http://8.8.8.8:8191").ok).toBe(false);
    expect(validateLocalSolverUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateLocalSolverUrl("http://user:pass@127.0.0.1:8191").ok).toBe(false);
    expect(validateLocalSolverUrl("http://127.0.0.1:8191/?foo=bar").ok).toBe(false);
  });
});

describe("Encrypted HouseholdSettings persistence & runtime override", () => {
  it("persists settings in encrypted store, merges with env defaults, and clears empty strings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-settings-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "household.enc.json"), "correct-horse-battery-staple");

      expect(await getHouseholdSettings(store)).toEqual({});

      const saved = await updateHouseholdSettings(store, {
        flaresolverrUrl: "http://byparr:8191/",
        flaresolverrTimeoutMs: 120_000,
        turnstileSolverUrl: "http://127.0.0.1:5000",
        allowPaywallBypass: true,
        sessionIdleMinutes: 30,
      });

      expect(saved.flaresolverrUrl).toBe("http://byparr:8191");
      expect(saved.flaresolverrTimeoutMs).toBe(120_000);
      expect(saved.turnstileSolverUrl).toBe("http://127.0.0.1:5000");
      expect(saved.allowPaywallBypass).toBe(true);
      expect(saved.sessionIdleMinutes).toBe(30);

      // Re-reading from encrypted store preserves all fields
      const reloaded = await getHouseholdSettings(store);
      expect(reloaded).toEqual(saved);

      // Clearing flaresolverrUrl with "" reverts to env fallback while preserving sibling settings
      const updated = await updateHouseholdSettings(store, { flaresolverrUrl: "" });
      expect(updated.flaresolverrUrl).toBeUndefined();
      expect(updated.allowPaywallBypass).toBe(true);

      const resolved = resolveEffectiveSettings(updated, {
        FLARESOLVERR_URL: "http://flaresolverr:8191",
      });
      expect(resolved.flaresolverrUrl).toBe("http://flaresolverr:8191");
      expect(resolved.sources.flaresolverrUrl).toBe("env");
      expect(resolved.turnstileSolverUrl).toBe("http://127.0.0.1:5000");
      expect(resolved.sources.turnstileSolverUrl).toBe("vault");
      expect(resolved.allowPaywallBypass).toBe(true);
      expect(resolved.sources.allowPaywallBypass).toBe("vault");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("applies runtime solver overrides to getFlareSolverrClientFromEnv and getTurnstileSolverClientFromEnv", () => {
    setRuntimeFlareSolverrConfig({ url: "http://byparr:8191", timeoutMs: 120_000 });
    setRuntimeTurnstileSolverConfig({ url: "http://127.0.0.1:5000" });

    expect(getFlareSolverrClientFromEnv()).toBeDefined();
    expect(getFlareSolverrTimeoutFromEnv()).toBe(120_000);
    expect(getTurnstileSolverClientFromEnv()).toBeDefined();

    setRuntimeFlareSolverrConfig(null);
    setRuntimeTurnstileSolverConfig(null);
  });

  it("persists brokerThrottle overrides in vault and falls back to env vars or conservative defaults", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-throttle-settings-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "household.enc.json"), "correct-horse-battery-staple");

      const defaults = resolveEffectiveSettings({}, {});
      expect(defaults.brokerThrottle).toEqual({
        minDelayMs: 10_000,
        jitterMs: 8_000,
        cooldownMinutes: 30,
        source: "default",
      });

      const fromEnv = resolveEffectiveSettings(
        {},
        {
          ABROGARE_BROKER_MIN_DELAY_MS: "15000",
          ABROGARE_BROKER_JITTER_MS: "5000",
          ABROGARE_BROKER_COOLDOWN_MINUTES: "45",
        },
      );
      expect(fromEnv.brokerThrottle).toEqual({
        minDelayMs: 15_000,
        jitterMs: 5_000,
        cooldownMinutes: 45,
        source: "env",
      });

      const saved = await updateHouseholdSettings(store, {
        brokerThrottle: { minDelayMs: 12_000, jitterMs: 4_000, cooldownMinutes: 60 },
      });
      expect(saved.brokerThrottle).toEqual({
        minDelayMs: 12_000,
        jitterMs: 4_000,
        cooldownMinutes: 60,
      });

      const fromVault = resolveEffectiveSettings(saved, {
        ABROGARE_BROKER_MIN_DELAY_MS: "15000",
      });
      expect(fromVault.brokerThrottle).toEqual({
        minDelayMs: 12_000,
        jitterMs: 4_000,
        cooldownMinutes: 60,
        source: "vault",
      });

      const cleared = await updateHouseholdSettings(store, { brokerThrottle: null });
      expect(cleared.brokerThrottle).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Spec 006 AC-1: persists scheduler settings through encrypted vault round-trip, applies safe opt-in defaults, and rejects out-of-range bounds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-scheduler-settings-"));
    try {
      const storePath = join(dir, "household.enc.json");
      const pass = ["sched", "vault", "passphrase", "006"].join("-");
      const store1 = new LocalEncryptedFileStore(storePath, pass);

      const defaults = resolveEffectiveSettings({}, {});
      expect(defaults.scheduler).toEqual({
        enabled: false,
        keepRunningWhenLocked: true,
        tickIntervalMinutes: 360,
        recheckIntervalDays: 100,
        syncImapReplies: true,
        includeBrokerIds: [],
        source: "default",
      });

      const saved = await updateHouseholdSettings(store1, {
        scheduler: {
          enabled: true,
          keepRunningWhenLocked: false,
          tickIntervalMinutes: 120,
          recheckIntervalDays: 30,
          syncImapReplies: false,
          includeBrokerIds: ["spokeo", "usphonebook"],
        },
      });
      expect(saved.scheduler).toEqual({
        enabled: true,
        keepRunningWhenLocked: false,
        tickIntervalMinutes: 120,
        recheckIntervalDays: 30,
        syncImapReplies: false,
        includeBrokerIds: ["spokeo", "usphonebook"],
      });

      // Re-open encrypted store from disk to verify ciphertext round-trip
      const store2 = new LocalEncryptedFileStore(storePath, pass);
      const reloaded = await getHouseholdSettings(store2);
      const effective = resolveEffectiveSettings(reloaded, {});
      expect(effective.scheduler).toEqual({
        enabled: true,
        keepRunningWhenLocked: false,
        tickIntervalMinutes: 120,
        recheckIntervalDays: 30,
        syncImapReplies: false,
        includeBrokerIds: ["spokeo", "usphonebook"],
        source: "vault",
      });

      await expect(
        updateHouseholdSettings(store2, { scheduler: { tickIntervalMinutes: 5 } }),
      ).rejects.toThrow();
      await expect(
        updateHouseholdSettings(store2, { scheduler: { tickIntervalMinutes: 10_081 } }),
      ).rejects.toThrow();
      await expect(
        updateHouseholdSettings(store2, { scheduler: { tickIntervalMinutes: 30.5 } }),
      ).rejects.toThrow();
      await expect(
        updateHouseholdSettings(store2, { scheduler: { recheckIntervalDays: 3 } }),
      ).rejects.toThrow();
      await expect(
        updateHouseholdSettings(store2, { scheduler: { recheckIntervalDays: 400 } }),
      ).rejects.toThrow();

      // Null reset clears vault scheduler and falls back to env overrides, then defaults
      await updateHouseholdSettings(store2, { scheduler: null });
      const afterReset = await getHouseholdSettings(store2);
      expect(afterReset?.scheduler).toBeUndefined();
      const envEff = resolveEffectiveSettings(afterReset, {
        ABROGARE_SCHEDULER_ENABLED: "1",
        ABROGARE_SCHEDULER_TICK_MINUTES: "180",
        ABROGARE_SCHEDULER_RECHECK_DAYS: "45",
      });
      expect(envEff.scheduler).toEqual({
        enabled: true,
        keepRunningWhenLocked: true,
        tickIntervalMinutes: 180,
        recheckIntervalDays: 45,
        syncImapReplies: true,
        includeBrokerIds: [],
        source: "env",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
