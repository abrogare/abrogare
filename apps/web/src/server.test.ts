import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MemoryPeopleStore } from "@abrogare/core/dist/people/testing.js";
import { buildServer as rawBuildServer } from "./server.js";
import { withCookieJar } from "./test-cookie-jar.js";

const buildServer: typeof rawBuildServer = (options) => withCookieJar(rawBuildServer(options));
import type { Hono } from "hono";

/**
 * TDD for the web GUI's HTTP server (Hono).
 *
 * SECURITY POSTURE (see docs/DESIGN.md "Web GUI" decision and
 * THREAT_MODEL.md): this server binds to 127.0.0.1 ONLY (never 0.0.0.0),
 * matching the CLI's local-first trust model — the household store's
 * decrypted contents and any in-memory passphrase must never be reachable
 * from the network. Tests use Hono's app.request() (an in-process fetch,
 * no real socket) so this suite never needs a live port.
 */
describe("GET /api/unlock/status", () => {
  let app: Hono;
  const originalToken = process.env.BWS_ACCESS_TOKEN;
  const originalSecret = process.env.ABROGARE_BWS_SECRET_ID;

  afterEach(() => {
    if (originalToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = originalToken;
    if (originalSecret === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = originalSecret;
  });

  it("reports the BWS unlock source and locked:true when BWS env vars are configured", async () => {
    process.env.BWS_ACCESS_TOKEN = "token-value";
    process.env.ABROGARE_BWS_SECRET_ID = "secret-123";
    app = buildServer();

    const res = await app.request("/api/unlock/status");

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ source: "bws", locked: true });
  });

  it("reports the passphrase-prompt fallback when BWS is not configured", async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    app = buildServer();

    const res = await app.request("/api/unlock/status");

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ source: "passphrase-prompt", locked: true });
  });

  it("reports storeConfigured:false when ABROGARE_WEB_STORE_PATH is unset", async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    delete process.env.ABROGARE_WEB_STORE_PATH;
    app = buildServer();

    const res = await app.request("/api/unlock/status");
    expect(await res.json()).toMatchObject({ storeConfigured: false, storeExists: false });
  });
});

describe("POST /api/unlock (passphrase-prompt fallback path)", () => {
  let app: Hono;

  beforeEach(() => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    app = buildServer();
  });

  it("rejects an unlock attempt with no passphrase", async () => {
    const res = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("requires confirmPassphrase to match on first-time setup (no store file yet)", async () => {
    const res = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "new-pass", confirmPassphrase: "different" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/match/i);

    const status = await app.request("/api/unlock/status");
    expect(await status.json()).toMatchObject({ locked: true });
  });

  it("accepts a passphrase with matching confirmation and reports locked:false afterward, never echoing the passphrase back", async () => {
    const res = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "correct horse battery staple", confirmPassphrase: "correct horse battery staple" }),
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).not.toContain("correct horse battery staple");

    const status = await app.request("/api/unlock/status");
    expect(await status.json()).toMatchObject({ source: "passphrase-prompt", locked: false });
  });

  it("rejects unlocking via BWS mode with a passphrase payload (wrong mode for this route in this config)", async () => {
    process.env.BWS_ACCESS_TOKEN = "token-value";
    process.env.ABROGARE_BWS_SECRET_ID = "secret-123";
    const bwsApp = buildServer();
    try {
      const res = await bwsApp.request("/api/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: "whatever" }),
      });
      expect(res.status).toBe(409);
    } finally {
      delete process.env.BWS_ACCESS_TOKEN;
      delete process.env.ABROGARE_BWS_SECRET_ID;
    }
  });
});

describe("POST /api/unlock against an existing store file", () => {
  let storeDir: string;
  let storePath: string;
  const originalStorePath = process.env.ABROGARE_WEB_STORE_PATH;

  beforeEach(async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    storeDir = await mkdtemp(join(tmpdir(), "abrogare-web-unlock-test-"));
    storePath = join(storeDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
  });

  afterEach(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(storeDir, { recursive: true, force: true });
    if (originalStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = originalStorePath;
  });

  it("reports storeExists:true once a person has been created", async () => {
    const app = buildServer();
    await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "correct-pass", confirmPassphrase: "correct-pass" }),
    });
    await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "A", lastName: "B" }),
    });
    await app.request("/api/lock", { method: "POST" });

    const status = await app.request("/api/unlock/status");
    expect(await status.json()).toMatchObject({ storeExists: true });
  });

  it("rejects the wrong passphrase against an existing store with a real decryption check, not a false success", async () => {
    const app = buildServer();
    await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "correct-pass", confirmPassphrase: "correct-pass" }),
    });
    await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "A", lastName: "B" }),
    });
    await app.request("/api/lock", { method: "POST" });

    const wrongUnlock = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "totally-wrong" }),
    });
    expect(wrongUnlock.status).toBe(401);

    const status = await app.request("/api/unlock/status");
    expect(await status.json()).toMatchObject({ locked: true });
  });
});

describe("POST /api/lock", () => {
  it("clears an unlocked session back to locked:true", async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    const app = buildServer();

    await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "x", confirmPassphrase: "x" }),
    });
    let status = await (await app.request("/api/unlock/status")).json();
    expect(status).toMatchObject({ locked: false });

    const lockRes = await app.request("/api/lock", { method: "POST" });
    expect(lockRes.status).toBe(200);

    status = await (await app.request("/api/unlock/status")).json();
    expect(status).toMatchObject({ locked: true });
  });
});

describe("BWS unlock mode and localhost security guards", () => {
  const originalToken = process.env.BWS_ACCESS_TOKEN;
  const originalSecret = process.env.ABROGARE_BWS_SECRET_ID;

  afterEach(() => {
    if (originalToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = originalToken;
    if (originalSecret === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = originalSecret;
  });

  it("unlocks BWS mode without a passphrase payload and accesses the BWS store", async () => {
    process.env.BWS_ACCESS_TOKEN = "token-value";
    process.env.ABROGARE_BWS_SECRET_ID = "secret-123";
    const store = new MemoryPeopleStore();
    const app = buildServer({ createBwsStore: () => store });

    const unlockRes = await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(unlockRes.status).toBe(200);
    expect(await unlockRes.json()).toEqual({ locked: false });

    const status = await (await app.request("/api/unlock/status")).json();
    expect(status).toMatchObject({ source: "bws", locked: false, storeConfigured: true });

    const peopleRes = await app.request("/api/people");
    expect(peopleRes.status).toBe(200);
    expect(await peopleRes.json()).toEqual([]);

    await app.request("/api/lock", { method: "POST" });
    expect((await app.request("/api/people")).status).toBe(423);
  });

  it("sets Cache-Control: no-store on /api/* responses and rejects cross-origin mutations", async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    const app = buildServer();

    const statusRes = await app.request("/api/unlock/status");
    expect(statusRes.headers.get("cache-control")).toContain("no-store");

    const evilRes = await app.request("/api/lock", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    expect(evilRes.status).toBe(403);

    const localRes = await app.request("/api/lock", {
      method: "POST",
      headers: { Origin: "http://127.0.0.1:4173" },
    });
    expect(localRes.status).toBe(200);
  });

  it("accepts an explicit ABROGARE_ALLOWED_ORIGIN (HTTPS or LAN HTTP) while still rejecting other origins", async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    const httpsApp = buildServer({ allowedOrigin: "https://optout.example.test" });

    const allowedRes = await httpsApp.request("/api/lock", {
      method: "POST",
      headers: { Origin: "https://optout.example.test" },
    });
    expect(allowedRes.status).toBe(200);

    const evilRes = await httpsApp.request("/api/lock", {
      method: "POST",
      headers: { Origin: "https://evil.example.test" },
    });
    expect(evilRes.status).toBe(403);

    const lanApp = buildServer({ allowedOrigin: "http://203.0.113.10:4173" });
    const lanRes = await lanApp.request("/api/lock", {
      method: "POST",
      headers: { Origin: "http://203.0.113.10:4173" },
    });
    expect(lanRes.status).toBe(200);

    const lanEvilRes = await lanApp.request("/api/lock", {
      method: "POST",
      headers: { Origin: "https://evil.example.test" },
    });
    expect(lanEvilRes.status).toBe(403);

    expect(() => buildServer({ allowedOrigin: "https://optout.example.test/path" })).toThrow(
      /origin/i,
    );
  });
});
