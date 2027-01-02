import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { LocalEncryptedFileStore } from "./local-file-store.js";
import {
  addPerson,
  editPerson,
  deletePerson,
  listPeople,
  linkPeople,
  listRelationships,
  unlinkPeople,
  personToPiiProfile,
  emailRequestVersion,
  saveSentLetter,
} from "./person-commands.js";
import { MemoryPeopleStore } from "./testing.js";
import type { BrokerEmailRequest, Household } from "./types.js";

describe("PeopleStore.update()", () => {
  const PERSON_ID = "11111111-1111-4111-8111-111111111111";
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "abrogare-update-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const initial = (): Household => ({
    people: [
      {
        id: PERSON_ID,
        firstName: "John",
        lastName: "Smith",
        formerNames: [],
        emails: [],
        phones: [],
        addresses: [],
        brokerRunHistory: {},
        dismissedCandidates: [],
      },
    ],
    relationships: [],
  });

  async function fileStore() {
    const store = new LocalEncryptedFileStore(join(dir, "household.enc.json"), "synthetic-passphrase");
    await store.save(initial());
    return { store, writes: vi.spyOn(store, "save") };
  }
  async function memoryStore() {
    const store = new MemoryPeopleStore(initial());
    return { store, writes: vi.spyOn(store, "commit") };
  }

  describe.each([
    { kind: "encrypted file", open: fileStore },
    { kind: "in-memory test store", open: memoryStore },
  ])("$kind", ({ open }) => {
    it("saves the household that the change returns, and returns it", async () => {
      const { store, writes } = await open();
      const returned = await store.update((household) => {
        household.people[0]!.firstName = "Zaphod";
        return household;
      });
      expect(returned.people[0]!.firstName).toBe("Zaphod");
      expect((await store.load()).people[0]!.firstName).toBe("Zaphod");
      expect(writes).toHaveBeenCalledTimes(1);
    });

    it("writes nothing when the change returns undefined", async () => {
      const { store, writes } = await open();
      expect(await store.update(() => undefined)).toEqual(initial());
      expect(writes).not.toHaveBeenCalled();
      expect(await store.load()).toEqual(initial());
    });

    it("keeps the old data when the change throws", async () => {
      const { store, writes } = await open();
      const failing = store.update((household) => {
        household.people = [];
        throw new Error("synthetic failure");
      });
      await expect(failing).rejects.toThrow("synthetic failure");
      expect(writes).not.toHaveBeenCalled();
      expect(await store.load()).toEqual(initial());
    });

    it("keeps the old data when the signal is aborted before the save", async () => {
      const { store } = await open();
      const controller = new AbortController();
      const aborted = store.update(
        (household) => {
          controller.abort();
          return { ...household, people: [] };
        },
        { signal: controller.signal },
      );
      await expect(aborted).rejects.toThrow(/aborted/);
      expect(await store.load()).toEqual(initial());
    });
  });
});

describe("addPerson", () => {
  it("adds a new person with a generated UUID and persists it", async () => {
    const store = new MemoryPeopleStore({ people: [], relationships: [] });

    const created = await addPerson(store, { firstName: "John", lastName: "Smith" });

    expect(created.firstName).toBe("John");
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(store.saved.at(-1)?.people).toHaveLength(1);
  });

  it("preserves existing people already in the store", async () => {
    const existing = { id: "11111111-1111-4111-8111-111111111111", firstName: "Jane", lastName: "Doe", emails: [], phones: [], addresses: [] };
    const store = new MemoryPeopleStore({ people: [existing], relationships: [] });

    await addPerson(store, { firstName: "John", lastName: "Smith" });

    const saved = store.saved.at(-1);
    expect(saved?.people).toHaveLength(2);
    expect(saved?.people.some((p) => p.id === existing.id)).toBe(true);
  });
});

describe("editPerson", () => {
  const existing = { id: "11111111-1111-4111-8111-111111111111", firstName: "John", lastName: "Smith", emails: [], phones: [], addresses: [] };

  it("merges provided fields into the existing person and persists", async () => {
    const store = new MemoryPeopleStore({ people: [existing], relationships: [] });

    const updated = await editPerson(store, existing.id, { emails: ["new@example.com"] });

    expect(updated.emails).toEqual(["new@example.com"]);
    expect(updated.firstName).toBe("John"); // unchanged fields preserved
  });

  it("throws when the person id does not exist", async () => {
    const store = new MemoryPeopleStore({ people: [existing], relationships: [] });

    await expect(editPerson(store, "not-a-real-id", { emails: ["x@example.com"] })).rejects.toThrow(
      /not found/i,
    );
  });
});

describe("listPeople", () => {
  it("returns all people in the store", async () => {
    const existing = { id: "11111111-1111-4111-8111-111111111111", firstName: "John", lastName: "Smith", emails: [], phones: [], addresses: [] };
    const store = new MemoryPeopleStore({ people: [existing], relationships: [] });

    const people = await listPeople(store);

    expect(people).toEqual([existing]);
  });
});

describe("linkPeople", () => {
  const personA = { id: "11111111-1111-4111-8111-111111111111", firstName: "John", lastName: "Smith", emails: [], phones: [], addresses: [] };
  const personB = { id: "22222222-2222-4222-8222-222222222222", firstName: "Jane", lastName: "Smith", emails: [], phones: [], addresses: [] };

  it("adds a relationship edge between two existing people and persists", async () => {
    const store = new MemoryPeopleStore({ people: [personA, personB], relationships: [] });

    await linkPeople(store, personA.id, personB.id, "spouse");

    const saved = store.saved.at(-1);
    expect(saved?.relationships).toEqual([{ personA: personA.id, personB: personB.id, type: "spouse" }]);
  });

  it("throws when either person id does not exist in the store", async () => {
    const store = new MemoryPeopleStore({ people: [personA], relationships: [] });

    await expect(linkPeople(store, personA.id, personB.id, "spouse")).rejects.toThrow(/not found/i);
  });
});

describe("middleName support in addPerson and editPerson", () => {
  it("persists middleName on add and updates it on edit", async () => {
    const store = new MemoryPeopleStore({ people: [], relationships: [] });

    const created = await addPerson(store, {
      firstName: "John",
      middleName: "Quincy",
      lastName: "Smith",
    });
    expect(created.middleName).toBe("Quincy");

    const updated = await editPerson(store, created.id, { middleName: "Q." });
    expect(updated.middleName).toBe("Q.");

    const cleared = await editPerson(store, created.id, {
      middleName: null,
      dateOfBirth: null,
      notes: "",
    });
    expect(cleared.middleName).toBeUndefined();
    expect(cleared.dateOfBirth).toBeUndefined();
    expect(cleared.notes).toBeUndefined();
  });
});

describe("deletePerson", () => {
  const personA = { id: "11111111-1111-4111-8111-111111111111", firstName: "John", lastName: "Smith", emails: [], phones: [], addresses: [], brokerRunHistory: {} };
  const personB = { id: "22222222-2222-4222-8222-222222222222", firstName: "Jane", lastName: "Smith", emails: [], phones: [], addresses: [], brokerRunHistory: {} };

  it("removes the person and any relationship edges referencing them", async () => {
    const store = new MemoryPeopleStore({
      people: [personA, personB],
      relationships: [{ personA: personA.id, personB: personB.id, type: "spouse" }],
    });

    await deletePerson(store, personA.id);

    const saved = store.saved.at(-1);
    expect(saved?.people).toEqual([personB]);
    expect(saved?.relationships).toEqual([]);
  });

  it("throws when deleting a nonexistent person id", async () => {
    const store = new MemoryPeopleStore({ people: [personA], relationships: [] });

    await expect(deletePerson(store, personB.id)).rejects.toThrow(/not found/i);
  });
});

describe("listRelationships and unlinkPeople", () => {
  const personA = { id: "11111111-1111-4111-8111-111111111111", firstName: "John", lastName: "Smith", emails: [], phones: [], addresses: [], brokerRunHistory: {} };
  const personB = { id: "22222222-2222-4222-8222-222222222222", firstName: "Jane", lastName: "Smith", emails: [], phones: [], addresses: [], brokerRunHistory: {} };

  it("lists relationships and unlinks regardless of argument order", async () => {
    const store = new MemoryPeopleStore({
      people: [personA, personB],
      relationships: [{ personA: personA.id, personB: personB.id, type: "spouse" }],
    });

    expect(await listRelationships(store)).toHaveLength(1);
    await unlinkPeople(store, personB.id, personA.id, "spouse");
    expect(store.saved.at(-1)?.relationships).toEqual([]);
  });

  it("throws when no matching relationship exists", async () => {
    const store = new MemoryPeopleStore({ people: [personA, personB], relationships: [] });

    await expect(unlinkPeople(store, personA.id, personB.id)).rejects.toThrow(/not found/i);
  });
});

describe("personToPiiProfile", () => {
  const personA = {
    id: "11111111-1111-4111-8111-111111111111",
    firstName: "John",
    middleName: "Q",
    lastName: "Smith",
    emails: ["john@example.com"],
    phones: ["206-555-0100"],
    addresses: [{ street: "123 Main", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
    brokerRunHistory: {},
  };
  const personB = {
    id: "22222222-2222-4222-8222-222222222222",
    firstName: "Jane",
    lastName: "Smith",
    emails: [],
    phones: [],
    addresses: [],
    brokerRunHistory: {},
  };
  const unrelated = {
    id: "33333333-3333-4333-8333-333333333333",
    firstName: "Bob",
    lastName: "Housemate",
    emails: [],
    phones: [],
    addresses: [],
    brokerRunHistory: {},
  };

  it("maps fields and leaves relatives empty when no household is supplied", () => {
    const profile = personToPiiProfile(personA);
    expect(profile.firstName).toBe("John");
    expect(profile.middleName).toBe("Q");
    expect(profile.relatives).toEqual([]);
  });

  it("populates relatives ONLY from directly linked household members", () => {
    const profile = personToPiiProfile(personA, {
      people: [personA, personB, unrelated],
      relationships: [{ personA: personA.id, personB: personB.id, type: "spouse" }],
    });
    expect(profile.relatives).toEqual(["Jane Smith"]);
  });

  it("Spec 008 AC-1: persists, normalizes, deduplicates, and rejects invalid formerNames across encrypted store round-trip", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { LocalEncryptedFileStore } = await import("./local-file-store.js");

    const dir = await mkdtemp(join(tmpdir(), "abrogare-former-names-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "vault.enc"), "test-passphrase-123");
      const created = await addPerson(store, {
        firstName: "Jane",
        lastName: "Doe",
        formerNames: ["  Smith  ", "smith", "Jane   Miller", "", "   "],
      });
      expect(created.formerNames).toEqual(["Smith", "Jane Miller"]);

      // Real encrypted disk reload round-trip
      const reloadedStore = new LocalEncryptedFileStore(join(dir, "vault.enc"), "test-passphrase-123");
      const reloaded = (await listPeople(reloadedStore))[0]!;
      expect(reloaded.formerNames).toEqual(["Smith", "Jane Miller"]);

      const profile = personToPiiProfile(reloaded);
      expect(profile.formerNames).toEqual(["Smith", "Jane Miller"]);

      // Edit updates and clears cleanly
      const edited = await editPerson(reloadedStore, created.id, {
        formerNames: ["Carter-Smith"],
      });
      expect(edited.formerNames).toEqual(["Carter-Smith"]);

      const cleared = await editPerson(reloadedStore, created.id, { formerNames: [] });
      expect(cleared.formerNames).toEqual([]);

      // Adversarial validation: control chars, >120 chars, >10 entries — errors must never echo raw value
      await expect(
        addPerson(store, {
          firstName: "Jane",
          lastName: "Doe",
          formerNames: ["Secret\nInjectedAlias"],
        }),
      ).rejects.toThrow();
      await expect(
        addPerson(store, {
          firstName: "Jane",
          lastName: "Doe",
          formerNames: ["x".repeat(121)],
        }),
      ).rejects.toThrow();
      await expect(
        addPerson(store, {
          firstName: "Jane",
          lastName: "Doe",
          formerNames: Array.from({ length: 11 }, (_, i) => `FormerName${i}`),
        }),
      ).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Spec 032 emailRequestVersion", () => {
  const request: BrokerEmailRequest = {
    ref: "req-aa11bb22",
    state: "sent",
    sentAt: "2026-12-01T12:00:00.000Z",
    dueAt: "2027-01-15T12:00:00.000Z",
    refusalCount: 0,
    lastUpdatedAt: "2026-12-01T12:00:00.000Z",
    messageId: "<letter-1@example.com>",
  };

  it("Spec 032 AC-5: changes whenever a letter, a reply, or the user changes the request", () => {
    const version = emailRequestVersion(request);
    expect(emailRequestVersion({ ...request })).toBe(version);
    for (const change of [
      { ref: "req-cc33dd44" },
      { state: "done_claimed" },
      { messageId: "<letter-2@example.com>" },
      { messageId: undefined },
      { lastUpdatedAt: "2026-12-02T12:00:00.000Z" },
    ] as Array<Partial<BrokerEmailRequest>>) {
      expect(emailRequestVersion({ ...request, ...change })).not.toBe(version);
    }
    expect(emailRequestVersion(undefined)).not.toBe(version);
    expect(emailRequestVersion(undefined)).toBe(emailRequestVersion(undefined));
    // The version is stored with a job and sent to the browser, so it must not reveal the request.
    expect(version).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("Spec 032 saveSentLetter", () => {
  const personId = "11111111-1111-4111-8111-111111111111";
  const before: BrokerEmailRequest = {
    ref: "req-aa11bb22",
    state: "sent",
    sentAt: "2026-11-01T12:00:00.000Z",
    dueAt: "2026-12-16T12:00:00.000Z",
    refusalCount: 0,
    lastUpdatedAt: "2026-11-01T12:00:00.000Z",
    transport: "smtp",
    messageId: "<letter-1@example.com>",
  };
  const sent: BrokerEmailRequest = {
    ...before,
    state: "final_notice_sent",
    lastUpdatedAt: "2026-12-27T12:00:00.000Z",
    messageId: "<letter-2@example.com>",
  };

  function storeWith(emailRequest: BrokerEmailRequest | undefined) {
    return new MemoryPeopleStore({
      people: [
        {
          id: personId,
          firstName: "Jordan",
          lastName: "Canary",
          formerNames: [],
          emails: [],
          phones: [],
          addresses: [],
          dismissedCandidates: [],
          brokerRunHistory: {
            spokeo: {
              lastRunAt: "2026-11-01T12:00:00.000Z",
              lastStatus: "dry_run_match_found",
              ...(emailRequest ? { emailRequest } : {}),
            },
          },
        },
      ],
      relationships: [],
    });
  }
  const requestIn = async (store: PeopleStore) =>
    (await store.load()).people[0]?.brokerRunHistory.spokeo?.emailRequest;

  it("Spec 032 AC-6: saves the full record when the request did not change, and only once", async () => {
    const store = storeWith(before);
    expect(await saveSentLetter(store, personId, "spokeo", { request: sent, basedOn: before })).toBe(true);
    expect(await requestIn(store)).toEqual(sent);
    expect((await store.load()).people[0]?.brokerRunHistory.spokeo?.lastStatus).toBe("submitted");

    expect(await saveSentLetter(store, personId, "spokeo", { request: sent, basedOn: before })).toBe(true);
    expect(store.saved).toHaveLength(1);
  });

  it("Spec 032 AC-6: saves a first letter when there was no request", async () => {
    const store = storeWith(undefined);
    expect(await saveSentLetter(store, personId, "spokeo", { request: sent })).toBe(true);
    expect(await requestIn(store)).toEqual(sent);
  });

  it.each([
    { change: "a reply", newer: { state: "done_claimed", lastUpdatedAt: "2026-12-27T11:59:59.000Z" } },
    { change: "an opened link", newer: { confirmationLinkStatus: "confirmed" } },
  ] as Array<{ change: string; newer: Partial<BrokerEmailRequest> }>)(
    "Spec 032 AC-6: keeps $change saved during the send, and adds only the new Message-ID",
    async ({ newer }) => {
      const current = { ...before, ...newer };
      const store = storeWith(current);
      expect(await saveSentLetter(store, personId, "spokeo", { request: sent, basedOn: before })).toBe(false);
      expect(await requestIn(store)).toEqual({ ...current, messageId: sent.messageId });
      expect((await store.load()).people[0]?.brokerRunHistory.spokeo?.lastStatus).toBe("dry_run_match_found");

      expect(await saveSentLetter(store, personId, "spokeo", { request: sent, basedOn: before })).toBe(false);
      expect(store.saved).toHaveLength(1);
    },
  );

  it.each([
    { result: "failed", newer: { confirmationLinkStatus: "failed" } },
    { result: "confirmed", newer: { state: "received", confirmationLinkStatus: "confirmed" } },
  ] as Array<{ result: string; newer: Partial<BrokerEmailRequest> }>)(
    "Spec 032 AC-6: a new request replaces the old one although its link was $result during the send",
    async ({ newer }) => {
      const expired: BrokerEmailRequest = { ...before, state: "click_link" };
      const started: BrokerEmailRequest = { ...sent, ref: "req-cc33dd44", state: "sent" };
      const store = storeWith({ ...expired, ...newer });
      expect(await saveSentLetter(store, personId, "spokeo", { request: started, basedOn: expired })).toBe(true);
      expect(await requestIn(store)).toEqual(started);
    },
  );

  it("Spec 032 AC-6: a new request does not replace an old one that was answered during the send", async () => {
    const answered: BrokerEmailRequest = {
      ...before,
      state: "done_claimed",
      lastUpdatedAt: "2026-12-27T11:59:59.000Z",
    };
    const started: BrokerEmailRequest = { ...sent, ref: "req-cc33dd44", state: "sent" };
    const store = storeWith(answered);
    expect(await saveSentLetter(store, personId, "spokeo", { request: started, basedOn: before })).toBe(false);
    expect(await requestIn(store)).toEqual(answered);
  });

  it.each([
    { now: "another request", current: { ...before, ref: "req-cc33dd44" } },
    { now: "no request", current: undefined },
  ])("Spec 032 AC-6: saves nothing when there is $now", async ({ current }) => {
    const store = storeWith(current);
    expect(await saveSentLetter(store, personId, "spokeo", { request: sent, basedOn: before })).toBe(false);
    expect(store.saved).toHaveLength(0);
  });

  it.each([
    { letter: "a follow-up", basedOn: before },
    { letter: "a first letter", basedOn: undefined },
  ])("Spec 032 AC-6: $letter that is saved late does not replace the Message-ID of a newer one", async ({ basedOn }) => {
    const newest = { ...sent, lastUpdatedAt: "2026-12-27T12:05:00.000Z", messageId: "<letter-3@example.com>" };
    const store = storeWith(newest);
    expect(await saveSentLetter(store, personId, "spokeo", { request: sent, ...(basedOn ? { basedOn } : {}) })).toBe(false);
    expect(await requestIn(store)).toEqual(newest);
  });

  it("Spec 032 AC-6: saves nothing when the member was deleted", async () => {
    const store = new MemoryPeopleStore({ people: [], relationships: [] });
    expect(await saveSentLetter(store, personId, "spokeo", { request: sent, basedOn: before })).toBe(false);
    expect(store.saved).toHaveLength(0);
  });
});
