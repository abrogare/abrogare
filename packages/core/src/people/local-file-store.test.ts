import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, open, readdir, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { LocalEncryptedFileStore } from "./local-file-store.js";
import type { PersonRecord } from "./types.js";

describe("LocalEncryptedFileStore", () => {
  let dir: string;
  let filePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "abrogare-people-test-"));
    filePath = join(dir, "household.enc.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const personA: PersonRecord = {
    id: "11111111-1111-4111-8111-111111111111",
    firstName: "John",
    lastName: "Smith",
    formerNames: [],
    emails: [],
    phones: [],
    addresses: [],
    brokerRunHistory: {},
    dismissedCandidates: [],
  };

  it("returns an empty household when the file does not exist yet", async () => {
    const store = new LocalEncryptedFileStore(filePath, "test-passphrase");

    const household = await store.load();

    expect(household.people).toEqual([]);
    expect(household.relationships).toEqual([]);
  });

  it("persists a household across separate store instances (same passphrase)", async () => {
    const store1 = new LocalEncryptedFileStore(filePath, "test-passphrase");
    await store1.save({ people: [personA], relationships: [] });

    const store2 = new LocalEncryptedFileStore(filePath, "test-passphrase");
    const loaded = await store2.load();

    expect(loaded.people).toEqual([personA]);
  });

  it("writes ciphertext on disk, not plaintext PII", async () => {
    const store = new LocalEncryptedFileStore(filePath, "test-passphrase");
    await store.save({ people: [personA], relationships: [] });

    const raw = await readFile(filePath, "utf-8");

    expect(raw).not.toContain("John");
    expect(raw).not.toContain("Smith");
  });

  it("throws when loading with the wrong passphrase", async () => {
    const store1 = new LocalEncryptedFileStore(filePath, "correct-passphrase");
    await store1.save({ people: [personA], relationships: [] });

    const store2 = new LocalEncryptedFileStore(filePath, "wrong-passphrase");

    await expect(store2.load()).rejects.toThrow();
  });

  it("round-trips brokerRunHistory.emailRequest encrypted on disk", async () => {
    const personWithEmail: PersonRecord = {
      ...personA,
      brokerRunHistory: {
        spokeo: {
          lastRunAt: "2026-12-14T00:00:00.000Z",
          lastStatus: "dry_run_match_found",
          emailRequest: {
            ref: "req-cafebabe",
            state: "received",
            sentAt: "2026-12-14T00:00:00.000Z",
            dueAt: "2027-01-28T00:00:00.000Z",
            brokerTicketId: "SPK-998877",
            refusalCount: 0,
            lastUpdatedAt: "2026-12-14T01:00:00.000Z",
          },
        },
      },
    };
    const store1 = new LocalEncryptedFileStore(filePath, "test-passphrase");
    await store1.save({ people: [personWithEmail], relationships: [] });

    const raw = await readFile(filePath, "utf-8");
    expect(raw).not.toContain("req-cafebabe");
    expect(raw).not.toContain("SPK-998877");

    const store2 = new LocalEncryptedFileStore(filePath, "test-passphrase");
    const loaded = await store2.load();
    expect(loaded.people[0].brokerRunHistory.spokeo.emailRequest).toEqual(
      personWithEmail.brokerRunHistory.spokeo.emailRequest,
    );
  });

  it("rejects saving a household that fails schema validation", async () => {
    const store = new LocalEncryptedFileStore(filePath, "test-passphrase");

    await expect(
      store.save({
        people: [{ ...personA, id: "not-a-uuid" } as unknown as PersonRecord],
        relationships: [],
      }),
    ).rejects.toThrow();
  });

  it("writes atomically via a temporary file without leaving leftover .tmp files behind", async () => {
    const { readdir } = await import("node:fs/promises");
    const store = new LocalEncryptedFileStore(filePath, "test-passphrase");
    await store.save({ people: [personA], relationships: [] });
    await store.save({
      people: [{ ...personA, firstName: "Updated" }],
      relationships: [],
    });

    const files = await readdir(dir);
    expect(files).toEqual(["household.enc.json"]);
    const loaded = await store.load();
    expect(loaded.people[0].firstName).toBe("Updated");
  });

  it("saves while another reader briefly holds the vault open", async () => {
    const store = new LocalEncryptedFileStore(filePath, "test-passphrase");
    await store.save({ people: [], relationships: [] });

    // Windows refuses to replace a file that anything else has open.
    const reader = await open(filePath, "r");
    const saving = store.save({ people: [personA], relationships: [] });
    const release = setTimeout(500).then(() => reader.close());
    await Promise.all([saving, release]);

    expect((await store.load()).people).toHaveLength(1);
    expect(await readdir(dir)).toEqual(["household.enc.json"]);
  });

  it("aborts before rename when AbortSignal fires, preserving previous ciphertext with zero leftover .tmp files", async () => {
    const { readdir } = await import("node:fs/promises");
    const store = new LocalEncryptedFileStore(filePath, "test-passphrase");
    await store.save({ people: [personA], relationships: [] });

    const controller = new AbortController();
    controller.abort();
    await expect(
      store.save({ people: [{ ...personA, firstName: "ShouldNotCommit" }], relationships: [] }, {
        signal: controller.signal,
      }),
    ).rejects.toThrow("Vault save aborted before commit.");

    const files = await readdir(dir);
    expect(files).toEqual(["household.enc.json"]);
    const loaded = await store.load();
    expect(loaded.people[0].firstName).toBe(personA.firstName);
  });
});
