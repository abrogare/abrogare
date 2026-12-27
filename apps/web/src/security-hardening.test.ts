import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildServer } from "./server.js";

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get("set-cookie") ?? "";
  const match = raw.match(/(abrogare_session=[^;]+)/);
  if (!match) throw new Error(`Expected abrogare_session cookie, got: ${raw}`);
  return match[1];
}

describe("Web security hardening (DISA ASD STIG V6R5 + CIS controls)", () => {
  let dir: string;
  let origStorePath: string | undefined;
  let origBwsToken: string | undefined;
  let origBwsSecret: string | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "abrogare-web-sec-"));
    origStorePath = process.env.ABROGARE_WEB_STORE_PATH;
    origBwsToken = process.env.BWS_ACCESS_TOKEN;
    origBwsSecret = process.env.ABROGARE_BWS_SECRET_ID;
    process.env.ABROGARE_WEB_STORE_PATH = join(dir, "household.enc.json");
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
  });

  afterEach(async () => {
    if (origStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = origStorePath;
    if (origBwsToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = origBwsToken;
    if (origBwsSecret === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = origBwsSecret;
    await rm(dir, { recursive: true, force: true });
  });

  it("emits strict security headers (CSP, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy, COOP/CORP)", async () => {
    const app = buildServer();
    for (const path of ["/", "/api/unlock/status"]) {
      const res = await app.request(path);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("permissions-policy")).toContain("camera=()");
      expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    }
  });

  it("issues HttpOnly SameSite=Strict session cookie on unlock (Secure when TLS enabled) and rejects unauthenticated LAN requests with 401", async () => {
    const app = buildServer({ tlsEnabled: true });

    const unlockRes = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "strong-passphrase-99", confirmPassphrase: "strong-passphrase-99" }),
    });
    expect(unlockRes.status).toBe(200);
    const setCookie = unlockRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("Path=/api");

    const cookie = extractSessionCookie(unlockRes);

    // An unauthenticated caller (e.g., another LAN device or container) MUST be rejected with 401
    const noCookiePeople = await app.request("/api/people");
    expect(noCookiePeople.status).toBe(401);

    const bogusCookiePeople = await app.request("/api/people", {
      headers: { Cookie: "abrogare_session=wrong-token" },
    });
    expect(bogusCookiePeople.status).toBe(401);

    // Valid cookie works
    const authedPeople = await app.request("/api/people", {
      headers: { Cookie: cookie },
    });
    expect(authedPeople.status).toBe(200);

    // Lock clears cookie and invalidates token immediately (V-222388)
    const lockRes = await app.request("/api/lock", {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(lockRes.status).toBe(200);
    expect(lockRes.headers.get("set-cookie")).toContain("Max-Age=0");

    // Reusing old cookie after lock fails
    const afterLock = await app.request("/api/people", {
      headers: { Cookie: cookie },
    });
    expect(afterLock.status).toBe(423);
  });

  it("blocks Sec-Fetch-Site: cross-site and blocks missing Origin header when ABROGARE_ALLOWED_ORIGIN is configured", async () => {
    const app = buildServer({ allowedOrigin: "https://203.0.113.10:4173" });

    // Missing Origin on LAN/NAS deployment must be rejected (closes @homelab's finding)
    const missingOrigin = await app.request("/api/lock", { method: "POST" });
    expect(missingOrigin.status).toBe(403);

    // Cross-site Fetch Metadata rejected even with matching Origin
    const crossSite = await app.request("/api/lock", {
      method: "POST",
      headers: {
        Origin: "https://203.0.113.10:4173",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(crossSite.status).toBe(403);

    // Exact allowed Origin + same-origin succeeds
    const ok = await app.request("/api/lock", {
      method: "POST",
      headers: {
        Origin: "https://203.0.113.10:4173",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(ok.status).toBe(200);
  });

  it("auto-locks unlocked sessions after inactivity timeout (DISA ASD STIG V-222389, default 15m)", async () => {
    let clock = 1_700_000_000_000;
    const app = buildServer({
      sessionIdleTimeoutMs: 15 * 60 * 1000,
      now: () => clock,
    });

    const unlockRes = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "idle-timeout-pass", confirmPassphrase: "idle-timeout-pass" }),
    });
    const cookie = extractSessionCookie(unlockRes);

    const statusBefore = (await (await app.request("/api/unlock/status")).json()) as {
      locked: boolean;
      idleTimeoutMinutes: number;
      expiresAt: string | null;
    };
    expect(statusBefore.locked).toBe(false);
    expect(statusBefore.idleTimeoutMinutes).toBe(15);
    expect(statusBefore.expiresAt).toBe(new Date(clock + 15 * 60 * 1000).toISOString());

    // Activity at 10 minutes refreshes sliding idle deadline
    clock += 10 * 60 * 1000;
    expect((await app.request("/api/people", { headers: { Cookie: cookie } })).status).toBe(200);

    // 10 more minutes (total 20m since unlock, only 10m since last activity) — still unlocked
    clock += 10 * 60 * 1000;
    expect((await app.request("/api/people", { headers: { Cookie: cookie } })).status).toBe(200);

    // 16 minutes of true inactivity — auto-locked!
    clock += 16 * 60 * 1000;
    const expiredStatus = (await (await app.request("/api/unlock/status")).json()) as {
      locked: boolean;
      expiresAt: string | null;
    };
    expect(expiredStatus.locked).toBe(true);
    expect(expiredStatus.expiresAt).toBeNull();

    const afterExpiry = await app.request("/api/people", { headers: { Cookie: cookie } });
    expect(afterExpiry.status).toBe(423);
  });

  it("Spec 031 AC-1: reports the remaining idle time without extending it", async () => {
    const idleMs = 15 * 60 * 1000;
    let clock = 1_700_000_000_000;
    const app = buildServer({ sessionIdleTimeoutMs: idleMs, now: () => clock });
    const readRemaining = async (target = app): Promise<{ locked: boolean; idleRemainingMs?: number | null }> =>
      (await (await target.request("/api/unlock/status")).json()) as {
        locked: boolean;
        idleRemainingMs?: number | null;
      };
    const unlock = async (target = app): Promise<string> =>
      extractSessionCookie(
        await target.request("/api/unlock", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ passphrase: "idle-remaining-pass", confirmPassphrase: "idle-remaining-pass" }),
        }),
      );

    expect(await readRemaining()).toMatchObject({ locked: true, idleRemainingMs: null });

    const cookie = await unlock();
    expect(await readRemaining()).toMatchObject({ locked: false, idleRemainingMs: idleMs });

    // Polling, even with the session cookie, leaves the deadline where it was.
    for (let minute = 1; minute <= 14; minute += 1) {
      clock += 60_000;
      const res = await app.request("/api/unlock/status", { headers: { Cookie: cookie } });
      expect(await res.json()).toMatchObject({ locked: false, idleRemainingMs: idleMs - minute * 60_000 });
    }
    clock += 60_000;
    expect(await readRemaining()).toMatchObject({ locked: true, idleRemainingMs: null });

    const neverIdle = buildServer({ sessionIdleTimeoutMs: 0, now: () => clock });
    await unlock(neverIdle);
    expect(await readRemaining(neverIdle)).toMatchObject({ locked: false, idleRemainingMs: null });
  });

  it("Spec 031 AC-1: tells a browser whether its own session is the active one", async () => {
    const app = buildServer({ sessionIdleTimeoutMs: 15 * 60 * 1000 });
    const passphrase = "session-active-pass";
    const unlock = async (): Promise<string> =>
      extractSessionCookie(
        await app.request("/api/unlock", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ passphrase, confirmPassphrase: passphrase }),
        }),
      );
    const status = async (cookie?: string): Promise<unknown> =>
      (await app.request("/api/unlock/status", cookie ? { headers: { Cookie: cookie } } : {})).json();

    const first = await unlock();
    expect(await status(first)).toMatchObject({ locked: false, sessionActive: true });
    expect(await status()).toMatchObject({ locked: false, sessionActive: false });

    const second = await unlock();
    expect(await status(first)).toMatchObject({ locked: false, sessionActive: false });
    expect(await status(second)).toMatchObject({ locked: false, sessionActive: true });

    await app.request("/api/lock", { method: "POST", headers: { Cookie: second } });
    expect(await status(second)).toMatchObject({ locked: true, sessionActive: false });
  });

  it("Spec 031 AC-1: reports the remaining idle time for a Bitwarden vault", async () => {
    process.env.BWS_ACCESS_TOKEN = "token-value";
    process.env.ABROGARE_BWS_SECRET_ID = "secret-123";
    let clock = 1_700_000_000_000;
    const app = buildServer({
      sessionIdleTimeoutMs: 60_000,
      now: () => clock,
      createBwsStore: () => ({
        name: "mock-bws",
        load: async () => ({ people: [], relationships: [] }),
        save: async () => {},
      }),
    });
    const status = async (): Promise<unknown> => (await app.request("/api/unlock/status")).json();

    expect(await status()).toMatchObject({ source: "bws", locked: true, idleRemainingMs: null });
    const res = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    clock += 45_000;
    expect(await status()).toMatchObject({ source: "bws", locked: false, idleRemainingMs: 15_000 });
  });

  it("refuses unauthenticated BWS unlock on non-loopback LAN origins unless ABROGARE_WEB_UNLOCK_SECRET is verified", async () => {
    process.env.BWS_ACCESS_TOKEN = "token-value";
    process.env.ABROGARE_BWS_SECRET_ID = "secret-123";
    const origSecret = process.env.ABROGARE_WEB_UNLOCK_SECRET;
    const origAllow = process.env.ABROGARE_ALLOW_UNAUTHENTICATED_BWS_LAN;
    delete process.env.ABROGARE_WEB_UNLOCK_SECRET;
    delete process.env.ABROGARE_ALLOW_UNAUTHENTICATED_BWS_LAN;

    try {
      const mockBws = () => ({
        name: "mock-bws",
        load: async () => ({ people: [], relationships: [] }),
        save: async () => {},
      });

      const unguardedLan = buildServer({
        allowedOrigin: "https://203.0.113.10:4173",
        createBwsStore: mockBws,
      });
      const blocked = await unguardedLan.request("/api/unlock", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://203.0.113.10:4173",
        },
        body: JSON.stringify({}),
      });
      expect(blocked.status).toBe(403);

      process.env.ABROGARE_WEB_UNLOCK_SECRET = "lan-secret-phrase-42";
      const guardedLan = buildServer({
        allowedOrigin: "https://203.0.113.10:4173",
        createBwsStore: mockBws,
      });
      const wrongSecret = await guardedLan.request("/api/unlock", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://203.0.113.10:4173",
        },
        body: JSON.stringify({ unlockSecret: "wrong" }),
      });
      expect(wrongSecret.status).toBe(401);

      const okSecret = await guardedLan.request("/api/unlock", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://203.0.113.10:4173",
        },
        body: JSON.stringify({ unlockSecret: "lan-secret-phrase-42" }),
      });
      expect(okSecret.status).toBe(200);
    } finally {
      if (origSecret === undefined) delete process.env.ABROGARE_WEB_UNLOCK_SECRET;
      else process.env.ABROGARE_WEB_UNLOCK_SECRET = origSecret;
      if (origAllow === undefined) delete process.env.ABROGARE_ALLOW_UNAUTHENTICATED_BWS_LAN;
      else process.env.ABROGARE_ALLOW_UNAUTHENTICATED_BWS_LAN = origAllow;
    }
  });

  it("rate-limits repeated failed passphrase unlocks with HTTP 429 and Retry-After", async () => {
    let clock = 1_700_000_000_000;
    const app = buildServer({ now: () => clock });

    // Create vault first
    const initRes = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "real-password", confirmPassphrase: "real-password" }),
    });
    const initCookie = extractSessionCookie(initRes);
    await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: initCookie },
      body: JSON.stringify({ firstName: "Jane", lastName: "Doe" }),
    });
    await app.request("/api/lock", { method: "POST", headers: { Cookie: initCookie } });

    // 3 failed attempts -> 401
    for (let i = 0; i < 3; i++) {
      const bad = await app.request("/api/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: "wrong-password" }),
      });
      expect(bad.status).toBe(401);
    }

    // 4th attempt immediately -> 429 Too Many Requests with Retry-After
    const throttled = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "real-password" }),
    });
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Advance clock past backoff -> correct passphrase succeeds
    clock += 5_000;
    const recovered = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "real-password" }),
    });
    expect(recovered.status).toBe(200);
  });

  it("requires session authentication for GET /api/system/status?probe=1 and while unlocked", async () => {
    const app = buildServer();

    // While locked, ?probe=1 is rejected so unauthenticated LAN callers can't trigger outbound probes
    const lockedProbe = await app.request("/api/system/status?probe=1");
    expect(lockedProbe.status).toBe(423);

    const unlockRes = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "strong-pass", confirmPassphrase: "strong-pass" }),
    });
    const cookie = extractSessionCookie(unlockRes);

    // While unlocked, missing cookie gets 401 on /api/system/status and ?probe=1
    expect((await app.request("/api/system/status")).status).toBe(401);
    expect((await app.request("/api/system/status?probe=1")).status).toBe(401);

    // Valid cookie works
    expect((await app.request("/api/system/status?probe=1", { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it("enforces DISA ASD STIG V6R5 + DB SRG auth, lock, CSRF, Cache-Control, and input bounds on /api/engine/* and /timeline routes", async () => {
    const app = buildServer({ allowedOrigin: "https://203.0.113.10:4173" });

    // Locked vault returns 423 on engine queue and job mutations
    const lockedQueue = await app.request("/api/engine/queue");
    expect(lockedQueue.status).toBe(423);

    // Unlock vault with allowed Origin
    const unlockRes = await app.request("/api/unlock", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://203.0.113.10:4173",
      },
      body: JSON.stringify({ passphrase: "strong-passphrase-db-srg", confirmPassphrase: "strong-passphrase-db-srg" }),
    });
    expect(unlockRes.status).toBe(200);
    const cookie = extractSessionCookie(unlockRes);

    // Create person
    const personRes = await app.request("/api/people", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://203.0.113.10:4173",
        Cookie: cookie,
      },
      body: JSON.stringify({ firstName: "Morgan", lastName: "Stig" }),
    });
    const person = (await personRes.json()) as { id: string };

    // V-222576 / V-222582: unauthenticated requests rejected with 401
    expect((await app.request("/api/engine/queue")).status).toBe(401);
    expect((await app.request(`/api/people/${person.id}/brokers/usphonebook/timeline`)).status).toBe(401);

    // V-222603: cross-site / evil Origin rejected with 403 on job enqueue
    const evilPost = await app.request("/api/engine/jobs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        Cookie: cookie,
      },
      body: JSON.stringify({ personId: person.id, brokerId: "usphonebook", jobType: "search_broker" }),
    });
    expect(evilPost.status).toBe(403);

    const crossSitePost = await app.request("/api/engine/jobs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://203.0.113.10:4173",
        "Sec-Fetch-Site": "cross-site",
        Cookie: cookie,
      },
      body: JSON.stringify({ personId: person.id, brokerId: "usphonebook", jobType: "search_broker" }),
    });
    expect(crossSitePost.status).toBe(403);

    // V-222606: Cache-Control: no-store enforced on timeline and queue responses
    const queueRes = await app.request("/api/engine/queue?limit=99999", {
      headers: { Cookie: cookie },
    });
    expect(queueRes.status).toBe(200);
    expect(queueRes.headers.get("cache-control")).toContain("no-store");

    const tlRes = await app.request(`/api/people/${person.id}/brokers/usphonebook/timeline`, {
      headers: { Cookie: cookie },
    });
    expect(tlRes.status).toBe(200);
    expect(tlRes.headers.get("cache-control")).toContain("no-store");

    // V-222610: malformed IDs / bad runAfter rejected with 400; oversized payloads (>16 KiB) rejected with 413
    const badIdRes = await app.request("/api/engine/jobs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://203.0.113.10:4173",
        Cookie: cookie,
      },
      body: JSON.stringify({
        personId: person.id,
        brokerId: "usphonebook; DROP TABLE jobs;--",
        jobType: "search_broker",
      }),
    });
    expect(badIdRes.status).toBe(400);

    const bigPayloadRes = await app.request("/api/engine/jobs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://203.0.113.10:4173",
        Cookie: cookie,
      },
      body: JSON.stringify({
        personId: person.id,
        brokerId: "usphonebook",
        jobType: "search_broker",
        payload: { blob: "A".repeat(20_000) },
      }),
    });
    expect(bigPayloadRes.status).toBe(413);

    // V-222388: lock immediately invalidates access to engine queue & timeline
    await app.request("/api/lock", {
      method: "POST",
      headers: { Origin: "https://203.0.113.10:4173", Cookie: cookie },
    });
    expect((await app.request("/api/engine/queue", { headers: { Cookie: cookie } })).status).toBe(423);
    expect(
      (await app.request(`/api/people/${person.id}/brokers/usphonebook/timeline`, { headers: { Cookie: cookie } }))
        .status,
    ).toBe(423);
  });
});
