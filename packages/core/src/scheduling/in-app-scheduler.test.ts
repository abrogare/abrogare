import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { LocalEncryptedFileStore } from "../people/local-file-store.js";
import { MemoryPeopleStore } from "../people/testing.js";
import type { BrokerAdapter } from "../brokers/types.js";
import { BrokerThrottler } from "../brokers/throttler.js";
import { InAppScheduler } from "./in-app-scheduler.js";

const SYNTHETIC_PASS = ["inapp", "sched", "passphrase", "006"].join("-");
const PERSON_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function makeStoreWithPerson(storePath: string) {
  const store = new LocalEncryptedFileStore(storePath, SYNTHETIC_PASS);
  return {
    store,
    seed: async () => {
      await store.save({
        people: [
          {
            id: PERSON_ID,
            firstName: "Aurelia",
            lastName: "Kowalski",
            emails: ["aurelia@example.com"],
            phones: [],
            addresses: [
              {
                street: "400 Oak Ave",
                city: "Springfield",
                state: "IL",
                zip: "62701",
                country: "US",
              },
            ],
            brokerRunHistory: {
              spokeo: {
                lastRunAt: "2026-01-01T00:00:00.000Z",
                lastStatus: "submitted",
                emailRequest: {
                  ref: "req-1234abcd",
                  sentAt: "2026-08-01T00:00:00.000Z",
                  dueAt: "2026-09-15T00:00:00.000Z",
                  state: "sent",
                  refusalCount: 0,
                  lastUpdatedAt: "2026-08-01T00:00:00.000Z",
                  replyAlias: "optout+spokeo@example.com",
                },
              },
            },
            dismissedCandidates: [],
          },
        ],
        relationships: [],
        settings: {
          emailTransport: {
            imapHost: "imap.example.com",
            imapPort: 993,
            username: "optout@example.com",
            imapPassword: ["fake", "imap", "pass"].join("-"),
          },
          scheduler: {
            enabled: true,
            tickIntervalMinutes: 60,
            recheckIntervalDays: 30,
            syncImapReplies: true,
          },
        },
      });
    },
  };
}

describe("InAppScheduler (Spec 006 AC-4, AC-5)", () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "abrogare-inapp-sched-"));
    storePath = join(tempDir, "household.enc.json");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("AC-4: hardcodes dryRun: true (never calls optOut even on 1.0 match), syncs IMAPS replies, and enforces single-flight busy guard", async () => {
    const { store, seed } = makeStoreWithPerson(storePath);
    await seed();

    const optOutSpy = vi.fn();
    const adapter: BrokerAdapter = {
      brokerId: "spokeo",
      brokerName: "Spokeo",
      complianceEmail: "privacy@spokeo.com",
      method: "form",
      searchUrl: "https://www.spokeo.com",
      optOutUrl: "https://www.spokeo.com/optout",
      requiredFields: ["firstName", "lastName"],
      searchFields: ["firstName", "lastName", "addresses"],
      search: vi.fn().mockResolvedValue([
        {
          candidateId: "/Aurelia-Kowalski/IL/Springfield/1",
          profileUrl: "https://www.spokeo.com/Aurelia-Kowalski/IL/Springfield/1",
          observedName: "Aurelia Kowalski",
          observedCity: "Springfield",
          observedState: "IL",
        },
      ]),
      optOut: optOutSpy,
    };

    const fetchImapRepliesFn = vi.fn().mockResolvedValue([
      {
        seq: 1,
        messageId: "<confirm@example.com>",
        from: "privacy@spokeo.com",
        to: "optout+spokeo@example.com",
        subject: "Re: Data Deletion Request [Ref: req-1234abcd]",
        date: "2026-09-09T01:00:00.000Z",
        text: "Your listing has been removed from Spokeo.",
      },
    ]);

    let busy = false;
    const scheduler = new InAppScheduler({
      getContext: () => ({ store, logPath: `${storePath}.runs.jsonl` }),
      isRunBusy: () => busy,
      resolveAdapters: () => [adapter],
      withBrowserPage: async (fn) => fn({} as Page),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      fetchImapRepliesFn,
      now: () => new Date("2026-09-09T12:00:00.000Z"),
    });

    scheduler.configure({
      enabled: true,
      tickIntervalMinutes: 60,
      recheckIntervalDays: 30,
      syncImapReplies: true,
      includeBrokerIds: [],
    });

    // Busy guard returns skipped_busy without invoking adapter
    busy = true;
    const busyResult = await scheduler.triggerNow("timer");
    expect(busyResult.outcome).toBe("skipped_busy");
    expect(adapter.search).not.toHaveBeenCalled();

    // Real tick runs search-only (never optOut) AND syncs IMAP replies
    busy = false;
    const tick = await scheduler.triggerNow("manual");
    expect(tick.outcome).toBe("completed");
    expect(tick.ranCount).toBe(1);
    expect(tick.imapCheckedRequests).toBe(1);
    expect(tick.imapUpdatedCount).toBe(1);
    expect(optOutSpy).not.toHaveBeenCalled();

    const reloaded = await store.load();
    expect(reloaded.people[0]!.brokerRunHistory.spokeo?.emailRequest?.state).toBe("done_claimed");

    // Non-PII check on serialized scheduler state
    const serialized = JSON.stringify(scheduler.getState());
    expect(serialized).not.toContain("Aurelia");
    expect(serialized).not.toContain("Kowalski");
    expect(serialized).not.toContain("Springfield");

    scheduler.stop();
  });

  it("Spec 033 AC-4: looks for unconfirmed letters first, and then reads the vault again", async () => {
    const { store, seed } = makeStoreWithPerson(storePath);
    await seed();
    const adapter: BrokerAdapter = {
      brokerId: "spokeo",
      brokerName: "Spokeo",
      complianceEmail: "privacy@spokeo.com",
      method: "form",
      requiredFields: ["firstName", "lastName"],
      search: vi.fn().mockResolvedValue([]),
      optOut: vi.fn(),
    };
    const fetchImapRepliesFn = vi.fn().mockResolvedValue([]);
    const beforeReplyCheck = vi.fn(async () => {
      expect(fetchImapRepliesFn).not.toHaveBeenCalled();
      const household = await store.load();
      household.people[0]!.brokerRunHistory.spokeo!.emailRequest!.state = "done_claimed";
      await store.save(household);
    });
    const scheduler = new InAppScheduler({
      getContext: () => ({ store, logPath: `${storePath}.runs.jsonl` }),
      isRunBusy: () => false,
      resolveAdapters: () => [adapter],
      withBrowserPage: async (fn) => fn({} as Page),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      fetchImapRepliesFn,
      beforeReplyCheck,
      now: () => new Date("2026-09-09T12:00:00.000Z"),
    });
    const config = { enabled: true, tickIntervalMinutes: 60, recheckIntervalDays: 30, includeBrokerIds: [] };

    scheduler.configure({ ...config, syncImapReplies: false });
    await scheduler.triggerNow("manual");
    expect(beforeReplyCheck).not.toHaveBeenCalled();

    scheduler.configure({ ...config, syncImapReplies: true });
    expect(await scheduler.triggerNow("manual")).toMatchObject({ outcome: "completed", imapCheckedRequests: 0 });
    expect(beforeReplyCheck).toHaveBeenCalledTimes(1);
    expect(fetchImapRepliesFn).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("Spec 033 AC-4: stopping the scheduler also stops the search for unconfirmed letters", async () => {
    const { store, seed } = makeStoreWithPerson(storePath);
    await seed();
    const adapter: BrokerAdapter = {
      brokerId: "spokeo",
      brokerName: "Spokeo",
      complianceEmail: "privacy@spokeo.com",
      method: "form",
      requiredFields: ["firstName", "lastName"],
      search: vi.fn().mockResolvedValue([]),
      optOut: vi.fn(),
    };
    let signal: AbortSignal | undefined;
    const scheduler = new InAppScheduler({
      getContext: () => ({ store, logPath: `${storePath}.runs.jsonl` }),
      isRunBusy: () => false,
      resolveAdapters: () => [adapter],
      withBrowserPage: async (fn) => fn({} as Page),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      fetchImapRepliesFn: vi.fn().mockResolvedValue([]),
      beforeReplyCheck: (current) => {
        signal = current;
        return new Promise<void>(() => undefined);
      },
      now: () => new Date("2026-09-09T12:00:00.000Z"),
    });
    scheduler.configure({
      enabled: true,
      tickIntervalMinutes: 60,
      recheckIntervalDays: 30,
      includeBrokerIds: [],
      syncImapReplies: true,
    });
    const tick = scheduler.triggerNow("manual").catch(() => undefined);
    await vi.waitFor(() => expect(signal).toBeDefined(), { timeout: 5_000 });
    expect(signal!.aborted).toBe(false);
    scheduler.stop();
    expect(signal!.aborted).toBe(true);
    await tick;
  }, 10_000);

  it("AC-5: returns skipped_locked with zero I/O when locked and aborts/scrubs state immediately on stop()", async () => {
    const { store, seed } = makeStoreWithPerson(storePath);
    await seed();

    const loadSpy = vi.spyOn(store, "load");
    let unlocked = false;
    let releaseSearch!: () => void;

    const slowAdapter: BrokerAdapter = {
      brokerId: "spokeo",
      brokerName: "Spokeo",
      method: "form",
      searchUrl: "https://www.spokeo.com",
      optOutUrl: "https://www.spokeo.com/optout",
      requiredFields: ["firstName", "lastName"],
      searchFields: ["firstName", "lastName"],
      search: vi.fn(
        () =>
          new Promise<never[]>((resolve) => {
            releaseSearch = () => resolve([]);
          }),
      ),
      optOut: vi.fn(),
    };

    const scheduler = new InAppScheduler({
      getContext: () => (unlocked ? { store, logPath: `${storePath}.runs.jsonl` } : null),
      isRunBusy: () => false,
      resolveAdapters: () => [slowAdapter],
      withBrowserPage: async (fn) => fn({} as Page),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      now: () => new Date("2026-09-09T12:00:00.000Z"),
    });

    scheduler.configure({
      enabled: true,
      tickIntervalMinutes: 60,
      recheckIntervalDays: 30,
      syncImapReplies: false,
      includeBrokerIds: [],
    });

    const lockedTick = await scheduler.triggerNow("timer");
    expect(lockedTick.outcome).toBe("skipped_locked");
    expect(loadSpy).not.toHaveBeenCalled();

    // Unlock, start a tick, then lock + stop() mid-run WITHOUT releasing the hanging search
    unlocked = true;
    const saveSpy = vi.spyOn(store, "save");
    let browserSignalAborted = false;
    const scheduler2 = new InAppScheduler({
      getContext: () => (unlocked ? { store, logPath: `${storePath}.runs.jsonl` } : null),
      isRunBusy: () => false,
      resolveAdapters: () => [slowAdapter],
      withBrowserPage: async (fn, signal) => {
        signal?.addEventListener("abort", () => {
          browserSignalAborted = true;
        });
        return fn({} as Page);
      },
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      now: () => new Date("2026-09-09T12:00:00.000Z"),
    });
    scheduler2.configure({
      enabled: true,
      tickIntervalMinutes: 60,
      recheckIntervalDays: 30,
      syncImapReplies: false,
      includeBrokerIds: [],
    });

    const inFlight = scheduler2.triggerNow("manual");
    await vi.waitFor(() => {
      expect(slowAdapter.search).toHaveBeenCalledTimes(1);
    });

    unlocked = false;
    scheduler2.stop();
    // Resolves immediately via AbortSignal without ever calling releaseSearch()
    const abortedTick = await inFlight;
    expect(abortedTick.outcome).toBe("aborted");
    expect(browserSignalAborted).toBe(true);
    expect(saveSpy).not.toHaveBeenCalled();

    // Even if the orphaned search resolves later, zero saves or history appear
    releaseSearch();
    const stateAfterStop = scheduler2.getState();
    expect(stateAfterStop.running).toBe(false);
    expect(stateAfterStop.nextTickAt).toBeNull();
    expect(stateAfterStop.recentTicks).toEqual([]);
    expect(stateAfterStop.lastTick).toBeNull();
  });

  it("hardening: emits fixed non-PII error code on store failure, re-arms timer after skipped_busy, and preserves timer on no-op configure", async () => {
    const { store, seed } = makeStoreWithPerson(storePath);
    await seed();

    // 1. Raw exception containing synthetic PII/secret NEVER leaks into SchedulerTickSummary.error
    const failingStore = new MemoryPeopleStore();
    vi.spyOn(failingStore, "load").mockRejectedValue(
      new Error('Command failed: bws secret edit --value {"firstName":"Aurelia","password":"super-secret-mail-pw"}'),
    );
    const errScheduler = new InAppScheduler({
      getContext: () => ({ store: failingStore, logPath: `${storePath}.runs.jsonl` }),
      isRunBusy: () => false,
      resolveAdapters: () => [],
      withBrowserPage: async (fn) => fn({} as Page),
      now: () => new Date("2026-09-09T12:00:00.000Z"),
    });
    const errSummary = await errScheduler.triggerNow("manual");
    expect(errSummary.outcome).toBe("error");
    expect(errSummary.error).toBe("scheduler_tick_failed");
    expect(JSON.stringify(errSummary)).not.toContain("Aurelia");
    expect(JSON.stringify(errSummary)).not.toContain("super-secret-mail-pw");

    // 2. Timer re-arms after skipped_busy AND no-op configure() does not reset armed timer
    const armedCallbacks: Array<() => void> = [];
    const clearedHandles: unknown[] = [];
    let nextHandle = 1;
    let externalBusy = true;

    const timerScheduler = new InAppScheduler({
      getContext: () => ({ store, logPath: `${storePath}.runs.jsonl` }),
      isRunBusy: () => externalBusy,
      resolveAdapters: () => [],
      withBrowserPage: async (fn) => fn({} as Page),
      setTimer: (fn) => {
        armedCallbacks.push(fn);
        return nextHandle++;
      },
      clearTimer: (h) => {
        clearedHandles.push(h);
      },
      now: () => new Date("2026-09-09T12:00:00.000Z"),
    });

    const cfg = {
      enabled: true,
      tickIntervalMinutes: 60,
      recheckIntervalDays: 30,
      syncImapReplies: false,
      includeBrokerIds: [],
    };
    timerScheduler.configure(cfg);
    expect(armedCallbacks).toHaveLength(1);

    // Identical configure() must NOT clear or re-arm the running countdown
    timerScheduler.configure({ ...cfg });
    expect(armedCallbacks).toHaveLength(1);
    expect(clearedHandles).toHaveLength(0);

    // Timer fires while an interactive run owns the slot -> skipped_busy AND re-armed!
    const busyTick = await timerScheduler.triggerNow("timer");
    expect(busyTick.outcome).toBe("skipped_busy");
    expect(armedCallbacks).toHaveLength(2);
    expect(timerScheduler.getState().nextTickAt).toBeTruthy();

    externalBusy = false;
    timerScheduler.stop();
  });
});
