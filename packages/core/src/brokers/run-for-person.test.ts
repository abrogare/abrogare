import { describe, it, expect, vi } from "vitest";
import { runBrokersForPerson } from "./run-for-person.js";
import type { PersonRecord } from "../people/types.js";
import { MemoryPeopleStore } from "../people/testing.js";
import type { BrokerAdapter, RemovalResult } from "./types.js";
import type { SearchCandidate } from "./matching.js";
import type { Page } from "playwright";

function makePerson(overrides: Partial<PersonRecord> = {}): PersonRecord {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    firstName: "John",
    lastName: "Smith",
    emails: ["john@example.com"],
    phones: ["206-555-0100"],
    addresses: [{ street: "123 Main St", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
    brokerRunHistory: {},
    ...overrides,
  };
}

function makeAdapter(
  brokerId: string,
  candidates: SearchCandidate[],
  optOutResult?: Partial<RemovalResult>,
): BrokerAdapter {
  return {
    brokerId,
    brokerName: `Broker ${brokerId}`,
    method: "form",
    searchUrl: `https://${brokerId}.example/search`,
    optOutUrl: `https://${brokerId}.example/optout`,
    requiredFields: ["firstName", "lastName", "emails"],
    searchFields: ["firstName", "lastName"],
    search: vi.fn(async () => candidates),
    optOut: vi.fn(async (): Promise<RemovalResult> => ({
      broker: brokerId,
      status: "submitted",
      timestamp: "2026-09-10T12:00:00.000Z",
      evidence: { submitted: true },
      ...optOutResult,
    })),
  };
}

const fakePage = {} as Page;

describe("runBrokersForPerson", () => {
  it("defaults to dryRun:true and never calls optOut() even on a confirmed local match", async () => {
    const person = makePerson();
    const store = new MemoryPeopleStore({ people: [person], relationships: [] });
    const adapter = makeAdapter("usphonebook", [
      {
        candidateId: "/john-smith/1",
        observedName: "John Smith",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
      },
    ]);

    const summary = await runBrokersForPerson({
      store,
      personId: person.id,
      adapters: [adapter],
      page: fakePage,
    });

    expect(summary.dryRun).toBe(true);
    expect(summary.ranCount).toBe(1);
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0].status).toBe("dry_run_match_found");
    expect(summary.results[0].matchDetails?.score).toBeGreaterThanOrEqual(0.6);
    expect(adapter.optOut).not.toHaveBeenCalled();
    expect(store.saved).toHaveLength(1);
    expect(store.household.people[0].brokerRunHistory.usphonebook.lastStatus).toBe("dry_run_match_found");
  });

  it("calls optOut() when dryRun:false and a local match clears the threshold", async () => {
    const person = makePerson();
    const store = new MemoryPeopleStore({ people: [person], relationships: [] });
    const adapter = makeAdapter("usphonebook", [
      {
        candidateId: "/john-smith/1",
        observedName: "John Smith",
        observedCity: "Seattle",
        observedState: "WA",
      },
    ]);

    const summary = await runBrokersForPerson({
      store,
      personId: person.id,
      adapters: [adapter],
      page: fakePage,
      dryRun: false,
    });

    expect(summary.dryRun).toBe(false);
    expect(adapter.optOut).toHaveBeenCalledTimes(1);
    expect(summary.results[0].status).toBe("submitted");
    expect(store.household.people[0].brokerRunHistory.usphonebook.lastStatus).toBe("submitted");
  });

  it("uses linked household relatives to strengthen local match scoring", async () => {
    const person = makePerson({ addresses: [] });
    const spouse = makePerson({
      id: "22222222-2222-4222-8222-222222222222",
      firstName: "Jane",
      lastName: "Smith",
    });
    const store = new MemoryPeopleStore({
      people: [person, spouse],
      relationships: [{ personA: person.id, personB: spouse.id, type: "spouse" }],
    });
    const adapter = makeAdapter("spokeo", [
      {
        candidateId: "/john-smith/wa/seattle/1",
        observedName: "John Smith",
        observedRelatives: ["Jane Smith"],
      },
    ]);

    const summary = await runBrokersForPerson({
      store,
      personId: person.id,
      adapters: [adapter],
      page: fakePage,
      dryRun: true,
    });

    expect(summary.results[0].matchDetails?.matchedFields).toContain("relatives");
  });

  it("skips brokers not yet due when dueOnly:true and does not rewrite store if none ran", async () => {
    const person = makePerson({
      brokerRunHistory: {
        spokeo: { lastRunAt: "2026-09-09T00:00:00.000Z", lastStatus: "no_match_found" },
      },
    });
    const store = new MemoryPeopleStore({ people: [person], relationships: [] });
    const adapter = makeAdapter("spokeo", []);

    const summary = await runBrokersForPerson({
      store,
      personId: person.id,
      adapters: [adapter],
      page: fakePage,
      dueOnly: true,
      now: new Date("2026-09-10T00:00:00.000Z"),
    });

    expect(summary.ranCount).toBe(0);
    expect(summary.skippedCount).toBe(1);
    expect(summary.skippedBrokers).toEqual(["spokeo"]);
    expect(adapter.search).not.toHaveBeenCalled();
    expect(store.saved).toHaveLength(0);
  });

  it("emits onProgress events per broker and continues when one adapter fails", async () => {
    const person = makePerson();
    const store = new MemoryPeopleStore({ people: [person], relationships: [] });
    const brokenAdapter: BrokerAdapter = {
      ...makeAdapter("broken", []),
      search: vi.fn(async () => {
        throw new Error("timeout");
      }),
    };
    const okAdapter = makeAdapter("usphonebook", []);
    const events: Array<{ brokerId: string; phase: string }> = [];

    const summary = await runBrokersForPerson({
      store,
      personId: person.id,
      adapters: [brokenAdapter, okAdapter],
      page: fakePage,
      onProgress: (ev) => events.push({ brokerId: ev.brokerId, phase: ev.phase }),
    });

    expect(summary.ranCount).toBe(2);
    expect(summary.errorCount).toBe(1);
    expect(events).toEqual([
      { brokerId: "broken", phase: "starting" },
      { brokerId: "broken", phase: "completed" },
      { brokerId: "usphonebook", phase: "starting" },
      { brokerId: "usphonebook", phase: "completed" },
    ]);
  });

  it("preserves existing emailRequest metadata in brokerRunHistory across re-runs", async () => {
    const emailRequest = {
      ref: "req-deadbeef",
      state: "sent" as const,
      sentAt: "2026-12-01T00:00:00.000Z",
      dueAt: "2027-01-15T00:00:00.000Z",
      refusalCount: 0,
      lastUpdatedAt: "2026-12-01T00:00:00.000Z",
    };
    const person = makePerson({
      brokerRunHistory: {
        usphonebook: {
          lastRunAt: "2026-12-01T00:00:00.000Z",
          lastStatus: "dry_run_match_found",
          emailRequest,
        },
      },
    });
    const store = new MemoryPeopleStore({ people: [person], relationships: [] });
    const adapter = makeAdapter("usphonebook", []);

    await runBrokersForPerson({
      store,
      personId: person.id,
      adapters: [adapter],
      page: fakePage,
    });

    expect(store.household.people[0].brokerRunHistory.usphonebook.lastStatus).toBe("no_match_found");
    expect(store.household.people[0].brokerRunHistory.usphonebook.emailRequest).toEqual(emailRequest);
  });

  it("throws when personId does not exist in the store", async () => {
    const store = new MemoryPeopleStore({ people: [], relationships: [] });
    const adapter = makeAdapter("usphonebook", []);

    await expect(
      runBrokersForPerson({
        store,
        personId: "00000000-0000-4000-8000-000000000000",
        adapters: [adapter],
        page: fakePage,
      }),
    ).rejects.toThrow(/not found/i);
  });

  it("reloads and merges brokerRunHistory on save so concurrent edits mid-run are never clobbered", async () => {
    const person = makePerson();
    const otherPerson = makePerson({
      id: "22222222-2222-4222-8222-222222222222",
      firstName: "Alice",
      lastName: "AddedMidRun",
    });
    const store = new MemoryPeopleStore({ people: [person], relationships: [] });
    const concurrentEmailRequest = {
      ref: "req-midrun01",
      state: "sent" as const,
      sentAt: "2026-12-14T00:00:00.000Z",
      dueAt: "2027-01-28T00:00:00.000Z",
      refusalCount: 0,
      lastUpdatedAt: "2026-12-14T00:00:00.000Z",
    };

    const adapter: BrokerAdapter = {
      ...makeAdapter("usphonebook", []),
      search: vi.fn(async () => {
        // Simulate a concurrent UI save while Playwright is running:
        // new person added, settings updated, dismissal added, and emailRequest saved.
        store.household = {
          people: [
            {
              ...person,
              firstName: "Jonathan",
              dismissedCandidates: [
                {
                  brokerId: "spokeo",
                  candidateId: "/wrong-person",
                  observedRelatives: [],
                  dismissedAt: "2026-12-14T00:00:00.000Z",
                },
              ],
              brokerRunHistory: {
                usphonebook: {
                  lastRunAt: "2026-12-13T00:00:00.000Z",
                  lastStatus: "dry_run_match_found",
                  emailRequest: concurrentEmailRequest,
                },
              },
            },
            otherPerson,
          ],
          relationships: [],
          settings: { sessionIdleMinutes: 30, allowPaywallBypass: false },
        };
        return [];
      }),
    };

    await runBrokersForPerson({
      store,
      personId: person.id,
      adapters: [adapter],
      page: fakePage,
    });

    expect(store.household.people).toHaveLength(2);
    expect(store.household.people[0].firstName).toBe("Jonathan");
    expect(store.household.people[0].dismissedCandidates).toHaveLength(1);
    expect(store.household.people[0].brokerRunHistory.usphonebook.lastStatus).toBe("no_match_found");
    expect(store.household.people[0].brokerRunHistory.usphonebook.emailRequest).toEqual(concurrentEmailRequest);
    expect(store.household.settings?.sessionIdleMinutes).toBe(30);
  });

  it("stops immediately and saves nothing when AbortSignal aborts mid-run (e.g. session lock)", async () => {
    const person = makePerson();
    const store = new MemoryPeopleStore({ people: [person], relationships: [] });
    const controller = new AbortController();

    const firstAdapter: BrokerAdapter = {
      ...makeAdapter("usphonebook", []),
      search: vi.fn(async () => {
        controller.abort();
        return [];
      }),
    };
    const secondAdapter = makeAdapter("spokeo", []);

    const summary = await runBrokersForPerson({
      store,
      personId: person.id,
      adapters: [firstAdapter, secondAdapter],
      page: fakePage,
      signal: controller.signal,
    });

    expect(firstAdapter.search).toHaveBeenCalledTimes(1);
    expect(secondAdapter.search).not.toHaveBeenCalled();
    expect(store.saved).toHaveLength(0);
    expect(summary.ranCount).toBe(1);
  });
});
