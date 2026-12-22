import { describe, it, expect, vi } from "vitest";
import { runScheduledChecks } from "./run-scheduled.js";
import { BrokerThrottler } from "../brokers/throttler.js";
import type { PersonRecord } from "../people/types.js";
import type { PeopleStore } from "../people/store.js";
import type { BrokerAdapter, RemovalResult } from "../brokers/types.js";
import type { Page } from "playwright";

function makePerson(overrides: Partial<PersonRecord> = {}): PersonRecord {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    firstName: "John",
    lastName: "Smith",
    emails: [],
    phones: [],
    addresses: [],
    brokerRunHistory: {},
    ...overrides,
  };
}

function makeFakeAdapter(brokerId: string, result: RemovalResult): BrokerAdapter {
  return {
    brokerId,
    brokerName: brokerId,
    method: "form",
    searchUrl: "https://example.com",
    optOutUrl: "https://example.com/optout",
    requiredFields: ["firstName", "lastName"],
    searchFields: ["firstName", "lastName"],
    search: vi.fn(async () => []),
    optOut: vi.fn(async () => result),
  };
}

function makeFakeStore(household: { people: PersonRecord[] }): PeopleStore {
  return {
    name: "fake",
    load: vi.fn(async () => ({ people: household.people, relationships: [] })),
    save: vi.fn(async (h) => {
      household.people = h.people;
    }),
  };
}

const fakePage = {} as Page;

describe("runScheduledChecks", () => {
  it("runs a broker that has never been checked before", async () => {
    const person = makePerson();
    const household = { people: [person] };
    const store = makeFakeStore(household);
    const adapter = makeFakeAdapter("advancedbackgroundchecks", {
      broker: "advancedbackgroundchecks",
      status: "no_match_found",
      timestamp: "2026-09-09T00:00:00.000Z",
      evidence: { candidatesReturned: 0 },
    });

    const summary = await runScheduledChecks({
      store,
      adapters: [adapter],
      page: fakePage,
      dryRun: true,
      now: new Date("2026-09-09T00:00:00.000Z"),
    });

    expect(summary.ranCount).toBe(1);
    expect(summary.skippedCount).toBe(0);
    expect(adapter.optOut).not.toHaveBeenCalled(); // dryRun path never calls optOut directly here (no match anyway)
  });

  it("skips a broker that was checked recently (not due yet)", async () => {
    const person = makePerson({
      brokerRunHistory: {
        advancedbackgroundchecks: { lastRunAt: "2026-09-08T00:00:00.000Z", lastStatus: "no_match_found" },
      },
    });
    const household = { people: [person] };
    const store = makeFakeStore(household);
    const adapter = makeFakeAdapter("advancedbackgroundchecks", {
      broker: "advancedbackgroundchecks",
      status: "no_match_found",
      timestamp: "2026-09-09T00:00:00.000Z",
      evidence: {},
    });

    const summary = await runScheduledChecks({
      store,
      adapters: [adapter],
      page: fakePage,
      dryRun: true,
      now: new Date("2026-09-09T00:00:00.000Z"),
    });

    expect(summary.ranCount).toBe(0);
    expect(summary.skippedCount).toBe(1);
  });

  it("updates the person's brokerRunHistory rollup and persists it via store.save()", async () => {
    const person = makePerson();
    const household = { people: [person] };
    const store = makeFakeStore(household);
    const adapter = makeFakeAdapter("advancedbackgroundchecks", {
      broker: "advancedbackgroundchecks",
      status: "no_match_found",
      timestamp: "2026-09-09T00:00:00.000Z",
      evidence: {},
    });

    await runScheduledChecks({
      store,
      adapters: [adapter],
      page: fakePage,
      dryRun: true,
      now: new Date("2026-09-09T00:00:00.000Z"),
    });

    expect(store.save).toHaveBeenCalled();
    const savedPerson = household.people[0];
    expect(savedPerson.brokerRunHistory.advancedbackgroundchecks.lastStatus).toBe("no_match_found");
    expect(savedPerson.brokerRunHistory.advancedbackgroundchecks.lastRunAt).toBeTruthy();
  });

  it("runs every due (person, broker) pair across multiple people and multiple adapters", async () => {
    const personA = makePerson({ id: "11111111-1111-4111-8111-111111111111" });
    const personB = makePerson({ id: "22222222-2222-4222-8222-222222222222" });
    const household = { people: [personA, personB] };
    const store = makeFakeStore(household);
    const adapterX = makeFakeAdapter("advancedbackgroundchecks", {
      broker: "advancedbackgroundchecks",
      status: "no_match_found",
      timestamp: "2026-09-09T00:00:00.000Z",
      evidence: {},
    });
    const adapterY = makeFakeAdapter("spokeo", {
      broker: "spokeo",
      status: "no_match_found",
      timestamp: "2026-09-09T00:00:00.000Z",
      evidence: {},
    });

    const summary = await runScheduledChecks({
      store,
      adapters: [adapterX, adapterY],
      page: fakePage,
      dryRun: true,
      now: new Date("2026-09-09T00:00:00.000Z"),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
    });

    // 2 people x 2 brokers, all never-run before -> all 4 due.
    expect(summary.ranCount).toBe(4);
  });

  it("counts a run whose result status is 'failed' toward errorCount, and still processes remaining pairs", async () => {
    const person = makePerson();
    const household = { people: [person] };
    const store = makeFakeStore(household);
    const brokenAdapter: BrokerAdapter = {
      brokerId: "broken",
      brokerName: "broken",
      method: "form",
      searchUrl: "https://example.com",
      optOutUrl: "https://example.com",
      requiredFields: ["firstName", "lastName"],
      search: vi.fn(async () => {
        throw new Error("network error");
      }),
      optOut: vi.fn(async () => {
        throw new Error("should not be called");
      }),
    };
    const workingAdapter = makeFakeAdapter("advancedbackgroundchecks", {
      broker: "advancedbackgroundchecks",
      status: "no_match_found",
      timestamp: "2026-09-09T00:00:00.000Z",
      evidence: {},
    });

    const summary = await runScheduledChecks({
      store,
      adapters: [brokenAdapter, workingAdapter],
      page: fakePage,
      dryRun: true,
      now: new Date("2026-09-09T00:00:00.000Z"),
    });

    // runRemoval() itself catches search()/optOut() throwing and returns a
    // "failed" RemovalResult rather than re-throwing (verified existing
    // engine.ts behavior) — so both pairs are attempted (ranCount 2), and
    // the broken one is reflected as an error via its result status, not a
    // thrown exception the scheduler has to catch.
    expect(summary.ranCount).toBe(2);
    expect(summary.errorCount).toBe(1);
  });

  it("passes allowPaywallBypass through to runRemoval when set", async () => {
    const person = makePerson();
    const household = { people: [person] };
    const store = makeFakeStore(household);

    const paywallSearchSpy = vi.fn(async () => [
      { candidateId: "bypassed", observedName: "John Smith", observedCity: "", observedState: "" },
    ]);
    const adapter: BrokerAdapter = {
      ...makeFakeAdapter("checkpeople", {
        broker: "checkpeople",
        status: "submitted",
        timestamp: "2026-09-09T00:00:00.000Z",
        evidence: {},
      }),
      paywallSearch: paywallSearchSpy,
    };

    await runScheduledChecks({
      store,
      adapters: [adapter],
      page: fakePage,
      dryRun: false,
      allowPaywallBypass: true,
      now: new Date("2026-09-09T00:00:00.000Z"),
    });

    expect(paywallSearchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not call paywallSearch when allowPaywallBypass is omitted (defaults to false)", async () => {
    const person = makePerson();
    const household = { people: [person] };
    const store = makeFakeStore(household);

    const paywallSearchSpy = vi.fn(async () => [
      { candidateId: "bypassed", observedName: "John Smith", observedCity: "", observedState: "" },
    ]);
    const adapter: BrokerAdapter = {
      ...makeFakeAdapter("checkpeople", {
        broker: "checkpeople",
        status: "submitted",
        timestamp: "2026-09-09T00:00:00.000Z",
        evidence: {},
      }),
      paywallSearch: paywallSearchSpy,
    };

    await runScheduledChecks({
      store,
      adapters: [adapter],
      page: fakePage,
      dryRun: false,
      now: new Date("2026-09-09T00:00:00.000Z"),
    });

    expect(paywallSearchSpy).not.toHaveBeenCalled();
  });

  it("honors person.dismissedCandidates so unattended scheduled runs never opt out dismissed strangers", async () => {
    const person = makePerson({
      addresses: [{ street: "123 Main St", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
      dismissedCandidates: [
        {
          brokerId: "usphonebook",
          candidateId: "/wrong-john-smith",
          observedRelatives: [],
          dismissedAt: "2026-09-01T00:00:00.000Z",
        },
      ],
    });
    const household = { people: [person] };
    const store = makeFakeStore(household);
    const adapter: BrokerAdapter = {
      ...makeFakeAdapter("usphonebook", {
        broker: "usphonebook",
        status: "submitted",
        timestamp: "2026-09-09T00:00:00.000Z",
        evidence: {},
      }),
      search: vi.fn(async () => [
        {
          candidateId: "/wrong-john-smith",
          observedName: "John Smith",
          observedCity: "Seattle",
          observedState: "WA",
          observedZip: "98101",
        },
      ]),
    };

    const summary = await runScheduledChecks({
      store,
      adapters: [adapter],
      page: fakePage,
      dryRun: false,
      now: new Date("2026-09-09T00:00:00.000Z"),
    });

    expect(adapter.optOut).not.toHaveBeenCalled();
    expect(summary.ranCount).toBe(1);
    expect(household.people[0].brokerRunHistory.usphonebook.lastStatus).toBe("no_match_found");
  });

  it("reloads and merges household on save so concurrent edits during a scheduled run are preserved", async () => {
    const person = makePerson();
    const addedPerson = makePerson({
      id: "33333333-3333-4333-8333-333333333333",
      firstName: "Concurrent",
      lastName: "Member",
    });
    const household = { people: [person] };
    const store = makeFakeStore(household);
    const adapter: BrokerAdapter = {
      ...makeFakeAdapter("spokeo", {
        broker: "spokeo",
        status: "no_match_found",
        timestamp: "2026-09-09T00:00:00.000Z",
        evidence: {},
      }),
      search: vi.fn(async () => {
        household.people = [{ ...person, firstName: "EditedMidRun" }, addedPerson];
        return [];
      }),
    };

    await runScheduledChecks({
      store,
      adapters: [adapter],
      page: fakePage,
      dryRun: true,
      now: new Date("2026-09-09T00:00:00.000Z"),
    });

    expect(household.people).toHaveLength(2);
    expect(household.people[0].firstName).toBe("EditedMidRun");
    expect(household.people[0].brokerRunHistory.spokeo.lastStatus).toBe("no_match_found");
  });

  it("Spec 006 AC-3: skips excluded brokers (reporting excludedCount), honors recheckIntervalDays, aborts cleanly, and tags .runs.jsonl with scheduled: true", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { LocalEncryptedFileStore } = await import("../people/local-file-store.js");
    const { JsonlRunLogger } = await import("../logging/run-logger.js");

    const dir = mkdtempSync(join(tmpdir(), "abrogare-run-sched-ac3-"));
    try {
      const storePath = join(dir, "household.enc.json");
      const logPath = `${storePath}.runs.jsonl`;
      const store = new LocalEncryptedFileStore(
        storePath,
        ["ac3", "sched", "passphrase"].join("-"),
      );
      const fortyDaysAgo = "2026-07-31T00:00:00.000Z";
      const person = makePerson({
        brokerRunHistory: {
          spokeo: {
            lastRunAt: fortyDaysAgo,
            lastStatus: "no_match_found",
            emailRequest: {
              ref: "req-11223344",
              sentAt: "2026-07-01T00:00:00.000Z",
              dueAt: "2026-08-15T00:00:00.000Z",
              state: "sent",
              refusalCount: 0,
              lastUpdatedAt: "2026-07-01T00:00:00.000Z",
            },
          },
        },
      });
      await store.save({
        people: [person],
        relationships: [],
        excludedBrokers: [
          {
            brokerId: "usphonebook",
            reason: "Excluded in test",
            excludedAt: "2026-08-01T00:00:00.000Z",
          },
        ],
      });

      const spokeoAdapter = makeFakeAdapter("spokeo", {
        broker: "spokeo",
        status: "no_match_found",
        timestamp: "2026-09-09T00:00:00.000Z",
        evidence: { candidatesReturned: 0 },
      });
      const excludedAdapter = makeFakeAdapter("usphonebook", {
        broker: "usphonebook",
        status: "no_match_found",
        timestamp: "2026-09-09T00:00:00.000Z",
        evidence: {},
      });

      const logger = new JsonlRunLogger(logPath);
      const summary = await runScheduledChecks({
        store,
        adapters: [spokeoAdapter, excludedAdapter],
        page: fakePage,
        dryRun: true,
        recheckIntervalDays: 30,
        now: new Date("2026-09-09T00:00:00.000Z"),
        logger,
        throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      });

      expect(summary.ranCount).toBe(1);
      expect(summary.excludedCount).toBe(1);
      expect(excludedAdapter.search).not.toHaveBeenCalled();

      // Sibling metadata (emailRequest) preserved across encrypted round-trip
      const reloaded = await store.load();
      expect(reloaded.people[0]!.brokerRunHistory.spokeo?.emailRequest?.ref).toBe("req-11223344");

      const entries = await logger.readAll();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.broker).toBe("spokeo");
      expect(entries[0]!.evidence.scheduled).toBe(true);

      // AbortSignal stops immediately before starting any adapter
      const abortController = new AbortController();
      abortController.abort();
      const abortedAdapter = makeFakeAdapter("beenverified", {
        broker: "beenverified",
        status: "no_match_found",
        timestamp: "2026-09-09T00:00:00.000Z",
        evidence: {},
      });
      const abortedSummary = await runScheduledChecks({
        store,
        adapters: [abortedAdapter],
        page: fakePage,
        dryRun: true,
        signal: abortController.signal,
        now: new Date("2026-09-09T00:00:00.000Z"),
      });
      expect(abortedSummary.aborted).toBe(true);
      expect(abortedAdapter.search).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
