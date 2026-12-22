import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "./server.js";
import { withCookieJar } from "./test-cookie-jar.js";
import type { Hono } from "hono";

/**
 * TDD for the web GUI's household-management endpoints (issue #13).
 *
 * Scope of this slice (local-file store only — BWS store selection for the
 * web GUI is a fast-follow, not blocking this slice): GET/POST /api/people
 * and GET /api/people/:id operate against a LocalEncryptedFileStore whose
 * path is configured via ABROGARE_WEB_STORE_PATH, using the passphrase
 * held by the unlock session from the previous slice (server.test.ts).
 *
 * Every household-mutating route requires an unlocked session first — see
 * "requires unlock" tests below. This is the same privacy-minimization
 * discipline as the rest of the project: never touch the encrypted store
 * without an explicit, session-scoped unlock.
 */
describe("household management routes", () => {
  let app: Hono;
  let storeDir: string;
  let storePath: string;
  const originalToken = process.env.BWS_ACCESS_TOKEN;
  const originalSecret = process.env.ABROGARE_BWS_SECRET_ID;
  const originalStorePath = process.env.ABROGARE_WEB_STORE_PATH;

  beforeEach(async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    storeDir = await mkdtemp(join(tmpdir(), "abrogare-web-test-"));
    storePath = join(storeDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    app = withCookieJar(buildServer());
  });

  afterEach(async () => {
    await rm(storeDir, { recursive: true, force: true });
    if (originalToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = originalToken;
    if (originalSecret === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = originalSecret;
    if (originalStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = originalStorePath;
  });

  async function unlock() {
    await app.request("/api/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "test-pass-123", confirmPassphrase: "test-pass-123" }),
    });
  }

  it("rejects GET /api/people with 423 Locked when the session is not unlocked", async () => {
    const res = await app.request("/api/people");
    expect(res.status).toBe(423);
  });

  it("rejects POST /api/people with 423 Locked when the session is not unlocked", async () => {
    const res = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "John", lastName: "Smith" }),
    });
    expect(res.status).toBe(423);
  });

  it("creates and lists a person once unlocked", async () => {
    await unlock();

    const createRes = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "John", lastName: "Smith", emails: ["john@example.com"] }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.firstName).toBe("John");
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);

    const listRes = await app.request("/api/people");
    expect(listRes.status).toBe(200);
    const people = await listRes.json();
    expect(people).toHaveLength(1);
    expect(people[0].id).toBe(created.id);
  });

  it("gets a single person by id", async () => {
    await unlock();
    const createRes = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "Jane", lastName: "Doe" }),
    });
    const { id } = await createRes.json();

    const getRes = await app.request(`/api/people/${id}`);
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).firstName).toBe("Jane");
  });

  it("returns 404 for a nonexistent person id", async () => {
    await unlock();
    const res = await app.request("/api/people/00000000-0000-4000-8000-000000000000");
    expect(res.status).toBe(404);
  });

  it("edits an existing person via PATCH", async () => {
    await unlock();
    const createRes = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "John", lastName: "Smith" }),
    });
    const { id } = await createRes.json();

    const patchRes = await app.request(`/api/people/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ emails: ["updated@example.com"] }),
    });
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json()).emails).toEqual(["updated@example.com"]);
  });

  it("rejects creating a person missing required firstName/lastName with 400", async () => {
    await unlock();
    const res = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "OnlyFirst" }),
    });
    expect(res.status).toBe(400);
  });

  it("persists people across requests within the unlocked session (real encrypted file round-trip)", async () => {
    await unlock();
    await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "Persisted", lastName: "Person" }),
    });

    const listRes = await app.request("/api/people");
    const people = await listRes.json();
    expect(people.some((p: { firstName: string }) => p.firstName === "Persisted")).toBe(true);
  });

  it("deletes a person and cascades their relationship edges via DELETE /api/people/:id", async () => {
    await unlock();
    const aRes = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "John", lastName: "Smith" }),
    });
    const bRes = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "Jane", lastName: "Smith" }),
    });
    const a = await aRes.json();
    const b = await bRes.json();

    const linkRes = await app.request("/api/relationships", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ personA: a.id, personB: b.id, type: "spouse" }),
    });
    expect(linkRes.status).toBe(201);

    const relsBefore = await (await app.request("/api/relationships")).json();
    expect(relsBefore).toHaveLength(1);

    const delRes = await app.request(`/api/people/${a.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);

    const peopleAfter = await (await app.request("/api/people")).json();
    expect(peopleAfter).toHaveLength(1);
    const relsAfter = await (await app.request("/api/relationships")).json();
    expect(relsAfter).toEqual([]);
  });

  it("creates, lists, and removes household relationships", async () => {
    await unlock();
    const a = await (
      await app.request("/api/people", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ firstName: "John", lastName: "Smith" }),
      })
    ).json();
    const b = await (
      await app.request("/api/people", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ firstName: "Jane", lastName: "Smith" }),
      })
    ).json();

    const selfLink = await app.request("/api/relationships", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ personA: a.id, personB: a.id, type: "spouse" }),
    });
    expect(selfLink.status).toBe(400);

    const link = await app.request("/api/relationships", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ personA: a.id, personB: b.id, type: "spouse" }),
    });
    expect(link.status).toBe(201);

    const unlink = await app.request("/api/relationships", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ personA: a.id, personB: b.id, type: "spouse" }),
    });
    expect(unlink.status).toBe(200);
    expect(await (await app.request("/api/relationships")).json()).toEqual([]);
  });

  it("returns 400 (not 500) when email fails schema validation", async () => {
    await unlock();
    const res = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "Bad", lastName: "Email", emails: ["not-an-email"] }),
    });
    expect(res.status).toBe(400);
  });

  it("Spec 008 AC-6: creates, updates, clears, and validates formerNames with 400 on bad input and 423 when locked", async () => {
    // Locked vault must reject POST with 423
    const lockedRes = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "Jane", lastName: "Doe", formerNames: ["Reyes"] }),
    });
    expect(lockedRes.status).toBe(423);

    await unlock();

    // Valid POST normalizes and deduplicates formerNames
    const createRes = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName: "Jane",
        lastName: "Doe",
        formerNames: ["  Reyes ", "reyes", "Jenny Carter"],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.formerNames).toEqual(["Reyes", "Jenny Carter"]);

    // Reload via GET /api/people/:id
    const getRes = await app.request(`/api/people/${created.id}`);
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).formerNames).toEqual(["Reyes", "Jenny Carter"]);

    // Valid PATCH updates and clears
    const patchRes = await app.request(`/api/people/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ formerNames: ["Carter-Reyes"] }),
    });
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json()).formerNames).toEqual(["Carter-Reyes"]);

    // Adversarial invalid payloads -> HTTP 400 (never 500) and never echo raw secret input
    const badControl = await app.request("/api/people", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName: "Jane",
        lastName: "Doe",
        formerNames: ["Secret\nInjected"],
      }),
    });
    expect(badControl.status).toBe(400);
    expect(await badControl.text()).not.toContain("Injected");

    const badType = await app.request(`/api/people/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ formerNames: "not-an-array" }),
    });
    expect(badType.status).toBe(400);

    const badTooMany = await app.request(`/api/people/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        formerNames: Array.from({ length: 11 }, (_, i) => `Alias${i}`),
      }),
    });
    expect(badTooMany.status).toBe(400);

    // Malformed JSON and array payloads must fail closed with HTTP 400
    const badJson = await app.request(`/api/people/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: "{not-valid-json",
    });
    expect(badJson.status).toBe(400);

    const arrayBody = await app.request(`/api/people/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(["Reyes"]),
    });
    expect(arrayBody.status).toBe(400);
  });
});
