import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { BrokerThrottler, type BrokerAdapter } from "@abrogare/core";
import { MemoryPeopleStore } from "@abrogare/core/dist/people/testing.js";
import { buildServer } from "./server.js";

const SYNTHETIC_PASS = ["web", "dash", "passphrase", "009"].join("-");

function extractCookie(res: Response): string {
  const raw = res.headers.get("set-cookie");
  if (!raw) throw new Error("Expected Set-Cookie header on unlock response");
  return raw.split(";")[0]!;
}

describe("Web Privacy Command Dashboard & Unattended Scheduler (Spec 009 AC-3, AC-4, AC-6)", () => {
  let tempDir: string;
  let storePath: string;
  const origStorePath = process.env.ABROGARE_WEB_STORE_PATH;
  const origBwsId = process.env.ABROGARE_BWS_SECRET_ID;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "abrogare-web-dash-"));
    storePath = join(tempDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    delete process.env.ABROGARE_BWS_SECRET_ID;
  });

  afterEach(() => {
    if (origStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = origStorePath;
    if (origBwsId === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = origBwsId;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("AC-4: enforces 423 locked / 401 unauth / 200 unlocked on GET /api/dashboard and validates keepRunningWhenLocked", async () => {
    let cleanup: (() => void) | undefined;
    const app = buildServer({
      withBrowserPage: async (fn) => fn({} as Page),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      onRegisterCleanup: (fn) => {
        cleanup = fn;
      },
    });

    try {
      // Locked -> 423
      expect((await app.request("/api/dashboard")).status).toBe(423);

      // Unlock vault
      const unlockRes = await app.request("/api/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: SYNTHETIC_PASS, confirmPassphrase: SYNTHETIC_PASS }),
      });
      expect(unlockRes.status).toBe(200);
      const cookie = extractCookie(unlockRes);

      // Unauthenticated while unlocked -> 401
      expect((await app.request("/api/dashboard")).status).toBe(401);

      // Add a CA member so dashboard populates pipeline + CA DROP Needs You item
      const addRes = await app.request("/api/people", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
          firstName: "Elena",
          lastName: "Vasquez",
          emails: ["elena@example.com"],
          addresses: [
            { street: "100 Main St", city: "San Diego", state: "CA", zip: "92101", country: "US" },
          ],
        }),
      });
      expect(addRes.status).toBe(201);

      // GET /api/dashboard returns full dashboard summary + backward-compatible brokers/compliance fields
      const dashRes = await app.request("/api/dashboard", { headers: { Cookie: cookie } });
      expect(dashRes.status).toBe(200);
      const dash = await dashRes.json();
      expect(dash.peopleCount).toBe(1);
      expect(dash.pipeline.totalTrackedPairs).toBeGreaterThan(0);
      expect(dash.totals.needsYou).toBe(1);
      expect(dash.needsYou[0].category).toBe("ca_drop");
      expect(dash.compliance.californiaResidentsCount).toBe(1);
      expect(Array.isArray(dash.people[0].brokers)).toBe(true);
      expect(Array.isArray(dash.recentActivity)).toBe(true);
      expect(dash.scheduler).toBeDefined();

      // Invalid keepRunningWhenLocked -> 400
      const badKeep = await app.request("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ scheduler: { keepRunningWhenLocked: "yes" } }),
      });
      expect(badKeep.status).toBe(400);

      // Valid keepRunningWhenLocked persists
      const goodKeep = await app.request("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ scheduler: { enabled: true, keepRunningWhenLocked: false } }),
      });
      expect(goodKeep.status).toBe(200);
      const goodJson = await goodKeep.json();
      expect(goodJson.effective.scheduler.keepRunningWhenLocked).toBe(false);
    } finally {
      cleanup?.();
    }
  });

  it("AC-3: keeps unattended background scans running after UI idle auto-lock while blocking all HTTP APIs, and hard-wipes on manual Lock", async () => {
    let cleanup: (() => void) | undefined;
    let fakeNowMs = Date.parse("2026-12-17T12:00:00.000Z");
    const optOutSpy = vi.fn();
    const searchSpy = vi.fn(async () => []);

    const fakeAdapter: BrokerAdapter = {
      brokerId: "spokeo",
      brokerName: "Spokeo",
      complianceEmail: "privacy@spokeo.com",
      method: "form",
      searchUrl: "https://www.spokeo.com",
      optOutUrl: "https://www.spokeo.com/optout",
      requiredFields: ["firstName", "lastName"],
      searchFields: ["firstName", "lastName"],
      search: searchSpy,
      optOut: optOutSpy,
    };

    const scheduledCallbacks: Array<() => void> = [];
    const app = buildServer({
      now: () => fakeNowMs,
      sessionIdleTimeoutMs: 15 * 60_000,
      withBrowserPage: async (fn) => fn({} as Page),
      getAdapter: (id) => (id === "spokeo" ? fakeAdapter : undefined),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      schedulerSetTimer: (fn) => {
        scheduledCallbacks.push(fn);
        return scheduledCallbacks.length;
      },
      schedulerClearTimer: () => {},
      onRegisterCleanup: (fn) => {
        cleanup = fn;
      },
    });

    try {
      const unlockRes = await app.request("/api/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: SYNTHETIC_PASS, confirmPassphrase: SYNTHETIC_PASS }),
      });
      expect(unlockRes.status).toBe(200);
      const cookie = extractCookie(unlockRes);

      await app.request("/api/people", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
          firstName: "Clara",
          lastName: "Vance",
          emails: ["clara@example.com"],
        }),
      });

      // Enable scheduler with default keepRunningWhenLocked = true
      const saveRes = await app.request("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
          scheduler: {
            enabled: true,
            tickIntervalMinutes: 60,
            includeBrokerIds: ["spokeo"],
          },
        }),
      });
      expect(saveRes.status).toBe(200);
      const saveJson = await saveRes.json();
      expect(saveJson.effective.scheduler.keepRunningWhenLocked).toBe(true);
      expect(scheduledCallbacks.length).toBeGreaterThan(0);

      // Advance clock past 15m UI idle timeout
      fakeNowMs += 20 * 60_000;

      // Web UI is NOW LOCKED: unlock status reports locked=true and ALL authenticated APIs fail closed with 423
      const statusAfterIdle = await (await app.request("/api/unlock/status")).json();
      expect(statusAfterIdle.locked).toBe(true);
      expect((await app.request("/api/dashboard", { headers: { Cookie: cookie } })).status).toBe(423);
      expect((await app.request("/api/people", { headers: { Cookie: cookie } })).status).toBe(423);
      expect(
        (await app.request("/api/scheduler/run-now", { method: "POST", headers: { Cookie: cookie } }))
          .status,
      ).toBe(423);

      // /api/system/status reports non-PII backgroundActive=true AND real enabled/nextTickAt (Issue #113)
      const sysAfterIdle = await (await app.request("/api/system/status")).json();
      expect(sysAfterIdle.scheduler.backgroundActive).toBe(true);
      expect(sysAfterIdle.scheduler.enabled).toBe(true);
      expect(typeof sysAfterIdle.scheduler.nextTickAt).toBe("string");
      expect(Date.parse(sysAfterIdle.scheduler.nextTickAt)).not.toBeNaN();
      expect(JSON.stringify(sysAfterIdle)).not.toContain("Ada");

      // Fire the scheduled timer tick while UI is idle-locked -> background search-only scan MUST STILL RUN!
      const latestTimer = scheduledCallbacks[scheduledCallbacks.length - 1]!;
      latestTimer();
      await vi.waitFor(
        () => {
          expect(searchSpy).toHaveBeenCalledTimes(1);
        },
        { timeout: 5000 },
      );
      expect(optOutSpy).not.toHaveBeenCalled();

      // Re-unlock, then click manual Lock -> MUST hard-wipe BOTH UI session AND background scheduler!
      const reUnlock = await app.request("/api/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: SYNTHETIC_PASS }),
      });
      expect(reUnlock.status).toBe(200);
      const cookie2 = extractCookie(reUnlock);

      const lockRes = await app.request("/api/lock", {
        method: "POST",
        headers: { Cookie: cookie2 },
      });
      expect(lockRes.status).toBe(200);

      const sysAfterManualLock = await (await app.request("/api/system/status")).json();
      expect(sysAfterManualLock.scheduler.backgroundActive).toBe(false);
      expect(sysAfterManualLock.scheduler.enabled).toBe(false);
      expect(sysAfterManualLock.scheduler.nextTickAt).toBeNull();
    } finally {
      cleanup?.();
    }
  });

  it("AC-3 (strict mode): stops background scheduler on idle auto-lock when keepRunningWhenLocked is false", async () => {
    let cleanup: (() => void) | undefined;
    let fakeNowMs = Date.parse("2026-12-17T12:00:00.000Z");
    const clearedHandles: unknown[] = [];

    const app = buildServer({
      now: () => fakeNowMs,
      sessionIdleTimeoutMs: 15 * 60_000,
      withBrowserPage: async (fn) => fn({} as Page),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      schedulerSetTimer: () => 42,
      schedulerClearTimer: (h) => {
        clearedHandles.push(h);
      },
      onRegisterCleanup: (fn) => {
        cleanup = fn;
      },
    });

    try {
      const unlockRes = await app.request("/api/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: SYNTHETIC_PASS, confirmPassphrase: SYNTHETIC_PASS }),
      });
      const cookie = extractCookie(unlockRes);

      await app.request("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
          scheduler: { enabled: true, keepRunningWhenLocked: false, tickIntervalMinutes: 60 },
        }),
      });

      // Advance past idle timeout -> strict mode disarms background scheduler & clears timer
      fakeNowMs += 20 * 60_000;
      const statusAfterIdle = await (await app.request("/api/unlock/status")).json();
      expect(statusAfterIdle.locked).toBe(true);
      const sysAfterIdle = await (await app.request("/api/system/status")).json();
      expect(sysAfterIdle.scheduler.backgroundActive).toBe(false);
      expect(sysAfterIdle.scheduler.enabled).toBe(false);
      expect(sysAfterIdle.scheduler.nextTickAt).toBeNull();
      expect(clearedHandles).toContain(42);
    } finally {
      cleanup?.();
    }
  });

  it("AC-6: index.html and app.js ship the Dashboard landing view, Needs You queue, and keep-running toggle with zero innerHTML", () => {
    const publicDir = fileURLToPath(new URL("../public", import.meta.url));
    const html = readFileSync(join(publicDir, "index.html"), "utf8");
    const appJs = readFileSync(join(publicDir, "app.js"), "utf8");

    expect(html).toContain('id="nav-overview"');
    expect(html).toContain('id="overview-screen"');
    expect(html).toContain('id="overview-pipeline-bar"');
    expect(html).toContain('id="needs-you-list"');
    expect(html).toContain('id="overview-people-grid"');
    expect(html).toContain('id="setting-scheduler-keep-locked"');
    expect(html).not.toContain("set Session Idle Auto-Lock to 0");
    expect(appJs).toContain("/api/dashboard");
    expect(appJs).not.toContain("innerHTML");
  });

  it("AC-3/AC-4 regression: concurrent manual Lock mid-dashboard-read returns 423 with zero PII and blocks post-lock background saves", async () => {
    let cleanup: (() => void) | undefined;
    let fakeNowMs = Date.parse("2026-12-17T12:00:00.000Z");
    const scheduledCallbacks: Array<() => void> = [];
    let releaseRead!: () => void;
    const readPaused = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let hitRead!: () => void;
    const onHitRead = new Promise<void>((resolve) => {
      hitRead = resolve;
    });
    let pauseNextLoad = false;
    const store = new MemoryPeopleStore({
      people: [
        {
          id: "44444444-4444-4444-8444-444444444444",
          firstName: "SecretName",
          lastName: "Regression",
          formerNames: [],
          addresses: [{ city: "Austin", state: "TX", country: "US", current: true }],
          phones: [],
          emails: [],
          brokerRunHistory: {},
          dismissedCandidates: [],
        },
      ],
      relationships: [],
      settings: {
        scheduler: {
          enabled: true,
          keepRunningWhenLocked: true,
          tickIntervalMinutes: 60,
          recheckIntervalDays: 100,
          syncImapReplies: false,
          includeBrokerIds: ["spokeo"],
        },
      },
    });
    const load = store.load.bind(store);
    store.load = async () => {
      if (pauseNextLoad) {
        pauseNextLoad = false;
        hitRead();
        await readPaused;
      }
      return load();
    };

    const bwsTokenEnvKey = ["BWS", "ACCESS", "TOKEN"].join("_");
    const origBwsToken = process.env[bwsTokenEnvKey];
    process.env.ABROGARE_BWS_SECRET_ID = "00000000-0000-4000-8000-000000000009";
    process.env[bwsTokenEnvKey] = ["synthetic", "test", "bws", "val"].join("-");

    let releaseBgSave!: () => void;
    const bgSavePaused = new Promise<void>((resolve) => {
      releaseBgSave = resolve;
    });
    let hitBgSave!: () => void;
    const onHitBgSave = new Promise<void>((resolve) => {
      hitBgSave = resolve;
    });
    let pauseNextBgSave = false;
    const commit = store.commit.bind(store);
    store.commit = async (next, options) => {
      if (pauseNextBgSave) {
        pauseNextBgSave = false;
        hitBgSave();
        await bgSavePaused;
      }
      await commit(next, options);
    };

    const app = buildServer({
      now: () => fakeNowMs,
      sessionIdleTimeoutMs: 15 * 60_000,
      withBrowserPage: async (fn) => fn({} as Page),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      createBwsStore: () => store,
      getAdapter: (id) =>
        id === "spokeo"
          ? ({
              brokerId: "spokeo",
              brokerName: "Spokeo",
              search: async () => [],
              optOut: async () => ({
                broker: "spokeo",
                status: "not_found",
                evidence: {},
              }),
            } as unknown as BrokerAdapter)
          : undefined,
      schedulerSetTimer: (fn) => {
        scheduledCallbacks.push(fn);
        return scheduledCallbacks.length;
      },
      schedulerClearTimer: () => {},
      onRegisterCleanup: (fn) => {
        cleanup = fn;
      },
    });

    try {
      const unlockRes = await app.request("/api/unlock", { method: "POST" });
      expect(unlockRes.status).toBe(200);
      const cookie = extractCookie(unlockRes);

      // 1. Concurrent manual Lock during an in-flight GET /api/dashboard MUST return 423 with zero PII
      pauseNextLoad = true;
      const dashPromise = app.request("/api/dashboard", { headers: { Cookie: cookie } });
      await onHitRead;
      const lockRes = await app.request("/api/lock", { method: "POST", headers: { Cookie: cookie } });
      expect(lockRes.status).toBe(200);
      releaseRead();
      const dashRes = await dashPromise;
      expect(dashRes.status).toBe(423);
      const dashBody = await dashRes.text();
      expect(dashBody).not.toContain("SecretName");

      // 2. Manual Lock during an in-flight idle-locked background tick MUST abort before save commits
      const unlock2 = await app.request("/api/unlock", { method: "POST" });
      expect(unlock2.status).toBe(200);
      const cookie2 = extractCookie(unlock2);
      fakeNowMs += 20 * 60_000;
      const statusAfterIdle = await (await app.request("/api/unlock/status")).json();
      expect(statusAfterIdle.locked).toBe(true);

      const savesBefore = store.saved.length;
      pauseNextBgSave = true;
      const latestTimer = scheduledCallbacks[scheduledCallbacks.length - 1]!;
      latestTimer();
      await onHitBgSave;

      // Manual Lock fires while background store save is paused -> aborts signal before commit
      const manualLock = await app.request("/api/lock", {
        method: "POST",
        headers: { Cookie: cookie2 },
      });
      expect(manualLock.status).toBe(200);
      releaseBgSave();
      await new Promise((r) => setTimeout(r, 50));
      expect(store.saved).toHaveLength(savesBefore);
    } finally {
      cleanup?.();
      if (origBwsToken === undefined) delete process.env[bwsTokenEnvKey];
      else process.env[bwsTokenEnvKey] = origBwsToken;
    }
  });
});
