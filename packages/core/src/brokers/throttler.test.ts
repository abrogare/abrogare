import { describe, it, expect, vi } from "vitest";
import {
  BrokerThrottler,
  DEFAULT_BROKER_JITTER_MS,
  DEFAULT_BROKER_MIN_DELAY_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MINUTES,
  MAX_RATE_LIMIT_COOLDOWN_MINUTES,
  isRateLimitOutcome,
  orderAdaptersForSpacing,
  resolveThrottleFamilyKey,
} from "./throttler.js";
import { SearchBlockedError, type BrokerAdapter } from "./types.js";
import { SpokeoAdapter } from "./spokeo.js";
import { ThatsThemAdapter } from "./thatsthem.js";
import { UsPhonebookAdapter } from "./usphonebook.js";
import { AdvancedBackgroundChecksAdapter } from "./advancedbackgroundchecks.js";
import { InteliusAdapter } from "./intelius.js";
import { InfoTracerAdapter } from "./infotracer.js";
import { PeopleFindersAdapter } from "./peoplefinders.js";
import { SearchPeopleFreeAdapter } from "./searchpeoplefree.js";
import { TruthFinderAdapter } from "./truthfinder.js";
import { InstantCheckmateAdapter } from "./instantcheckmate.js";
import { runRemoval } from "./engine.js";
import { runScheduledChecks } from "../scheduling/run-scheduled.js";
import type { PersonRecord } from "../people/types.js";
import type { PeopleStore } from "../people/store.js";
import type { Page } from "playwright";

function makeStubAdapter(brokerId: string, overrides: Partial<BrokerAdapter> = {}): BrokerAdapter {
  return {
    brokerId,
    brokerName: `Broker ${brokerId}`,
    method: "form",
    searchUrl: `https://${brokerId}.example/search`,
    optOutUrl: `https://${brokerId}.example/optout`,
    requiredFields: ["firstName", "lastName"],
    searchFields: ["firstName", "lastName"],
    search: vi.fn(async () => []),
    optOut: vi.fn(async () => ({
      broker: brokerId,
      status: "submitted" as const,
      timestamp: new Date().toISOString(),
      evidence: {},
    })),
    ...overrides,
  };
}

describe("resolveThrottleFamilyKey & orderAdaptersForSpacing", () => {
  it("groups shared-owner / shared-WAF broker pairs into the same throttle family", () => {
    expect(resolveThrottleFamilyKey(new SpokeoAdapter())).toBe(
      resolveThrottleFamilyKey(new ThatsThemAdapter()),
    );
    expect(resolveThrottleFamilyKey(new UsPhonebookAdapter())).toBe(
      resolveThrottleFamilyKey(new AdvancedBackgroundChecksAdapter()),
    );
    expect(resolveThrottleFamilyKey(new SpokeoAdapter())).not.toBe(
      resolveThrottleFamilyKey(new UsPhonebookAdapter()),
    );
    expect(resolveThrottleFamilyKey(new InteliusAdapter())).not.toBe(
      resolveThrottleFamilyKey(new InfoTracerAdapter()),
    );
  });

  it("groups PeopleConnect brands together while isolating independent new brokers (Spec 002 AC-6)", () => {
    const inteliusKey = resolveThrottleFamilyKey(new InteliusAdapter());
    const truthfinderKey = resolveThrottleFamilyKey(new TruthFinderAdapter());
    const instantCheckmateKey = resolveThrottleFamilyKey(new InstantCheckmateAdapter());
    const peoplefindersKey = resolveThrottleFamilyKey(new PeopleFindersAdapter());
    const searchPeopleFreeKey = resolveThrottleFamilyKey(new SearchPeopleFreeAdapter());

    expect(inteliusKey).toBe("family:peopleconnect");
    expect(truthfinderKey).toBe("family:peopleconnect");
    expect(instantCheckmateKey).toBe("family:peopleconnect");
    expect(peoplefindersKey).not.toBe("family:peopleconnect");
    expect(searchPeopleFreeKey).not.toBe("family:peopleconnect");
    expect(peoplefindersKey).not.toBe(searchPeopleFreeKey);

    const ordered = orderAdaptersForSpacing([
      new InteliusAdapter(),
      new TruthFinderAdapter(),
      new InstantCheckmateAdapter(),
      new PeopleFindersAdapter(),
      new SearchPeopleFreeAdapter(),
    ]).map((a) => a.brokerId);
    expect(ordered.slice(0, 3)).toEqual(["intelius", "peoplefinders", "searchpeoplefree"]);
    expect(ordered.slice(3)).toEqual(["truthfinder", "instantcheckmate"]);
  });

  it("isolates custom adapters without shared families by brokerId", () => {
    expect(resolveThrottleFamilyKey(makeStubAdapter("alpha"))).toBe("broker:alpha");
    expect(resolveThrottleFamilyKey(makeStubAdapter("beta"))).toBe("broker:beta");
  });

  it("spreads same-family brokers apart while preserving order of distinct families", () => {
    const distinct = [makeStubAdapter("broken"), makeStubAdapter("usphonebook")];
    expect(orderAdaptersForSpacing(distinct).map((a) => a.brokerId)).toEqual([
      "broken",
      "usphonebook",
    ]);

    const clustered = [
      new SpokeoAdapter(),
      new ThatsThemAdapter(),
      new UsPhonebookAdapter(),
      new AdvancedBackgroundChecksAdapter(),
      new InteliusAdapter(),
    ];
    const ordered = orderAdaptersForSpacing(clustered).map((a) => a.brokerId);
    expect(ordered).toHaveLength(5);
    // First three must all be from different families — neither spokeo/thatsthem nor usphonebook/abc adjacent
    expect(ordered.slice(0, 3)).toEqual(["spokeo", "usphonebook", "intelius"]);
    expect(ordered.slice(3)).toEqual(["thatsthem", "advancedbackgroundchecks"]);
  });
});

describe("BrokerThrottler pacing, jitter, and cooldown circuit breaker", () => {
  it("exposes safe conservative defaults (10-18s pacing, 30m base / 120m max cooldown)", () => {
    expect(DEFAULT_BROKER_MIN_DELAY_MS).toBe(10_000);
    expect(DEFAULT_BROKER_JITTER_MS).toBe(8_000);
    expect(DEFAULT_RATE_LIMIT_COOLDOWN_MINUTES).toBe(30);
    expect(MAX_RATE_LIMIT_COOLDOWN_MINUTES).toBe(120);
  });

  it("paces consecutive requests to the same broker and shared-family sibling with jitter, without delaying distinct families", async () => {
    let clock = 1_000_000;
    const sleeps: number[] = [];
    const throttler = new BrokerThrottler({
      minDelayMs: 10_000,
      jitterMs: 8_000,
      now: () => clock,
      random: () => 0.5, // target gap = 10_000 + 4_000 = 14_000 ms
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    const spokeo = new SpokeoAdapter();
    const thatsthem = new ThatsThemAdapter();
    const intelius = new InteliusAdapter();

    // First request to Spokeo: zero wait
    await throttler.beforeRequest(spokeo);
    expect(sleeps).toEqual([]);

    // Distinct family (Intelius) immediately after: zero wait
    clock += 500;
    await throttler.beforeRequest(intelius);
    expect(sleeps).toEqual([]);

    // Shared-family sibling (That'sThem) 2s after Spokeo: sleeps remaining 12_000ms
    clock += 1_500; // 2_000ms elapsed since Spokeo
    await throttler.beforeRequest(thatsthem);
    expect(sleeps).toEqual([12_000]);
  });

  it("exits immediately if AbortSignal aborts during a pacing wait", async () => {
    const clock = 1_000_000;
    const controller = new AbortController();
    const throttler = new BrokerThrottler({
      minDelayMs: 15_000,
      jitterMs: 0,
      now: () => clock,
    });
    const spokeo = new SpokeoAdapter();

    await throttler.beforeRequest(spokeo);
    const pending = throttler.beforeRequest(spokeo, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/i);
  });

  it("trips a 30m family cooldown on WAF_RATE_LIMITED, backs off exponentially (30m -> 60m -> 120m cap), and resets on healthy recovery", async () => {
    let clock = Date.parse("2026-12-15T12:00:00.000Z");
    const throttler = new BrokerThrottler({
      minDelayMs: 0,
      jitterMs: 0,
      cooldownMinutes: 30,
      maxCooldownMinutes: 120,
      now: () => clock,
      sleep: async () => {},
    });

    const spokeo = new SpokeoAdapter();
    const thatsthem = new ThatsThemAdapter();

    // Strike 1: Spokeo hits WAF_RATE_LIMITED -> 30m cooldown across spokeo + thatsthem
    throttler.recordOutcome(
      spokeo,
      new SearchBlockedError("WAF_RATE_LIMITED", "Too many requests from VPN"),
    );

    const active = throttler.getActiveCooldowns();
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      brokerId: "spokeo",
      strikes: 1,
      untilIso: "2026-12-15T12:30:00.000Z",
    });

    // Shared sibling fails closed with RATE_LIMIT_COOLDOWN and transport="none"
    await expect(throttler.beforeRequest(thatsthem)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SearchBlockedError &&
        err.code === "RATE_LIMIT_COOLDOWN" &&
        err.transport === "none",
    );

    // Recording RATE_LIMIT_COOLDOWN must NOT inflate strikes
    throttler.recordOutcome(
      thatsthem,
      new SearchBlockedError("RATE_LIMIT_COOLDOWN", "Cooldown active", { transport: "none" }),
    );
    expect(throttler.getActiveCooldowns()[0]!.strikes).toBe(1);

    // Advance past 30m; Strike 2 -> 60m cooldown
    clock += 31 * 60_000;
    expect(throttler.getActiveCooldowns()).toEqual([]);
    throttler.recordOutcome(
      thatsthem,
      new SearchBlockedError("WAF_RATE_LIMITED", "HTTP 429 rate limited"),
    );
    expect(throttler.getActiveCooldowns()[0]).toMatchObject({
      strikes: 2,
      remainingSeconds: 60 * 60,
    });

    // Advance past 60m; Strike 3 -> 120m (cap); Strike 4 stays capped at 120m
    clock += 61 * 60_000;
    throttler.recordOutcome(spokeo, new SearchBlockedError("WAF_RATE_LIMITED", "Too many requests!!"));
    expect(throttler.getActiveCooldowns()[0]!.remainingSeconds).toBe(120 * 60);

    clock += 121 * 60_000;
    throttler.recordOutcome(spokeo, new SearchBlockedError("WAF_RATE_LIMITED", "Too many requests!!"));
    expect(throttler.getActiveCooldowns()[0]!.remainingSeconds).toBe(120 * 60);

    // Advance past cap and record healthy completion -> strikes reset to 0
    clock += 121 * 60_000;
    throttler.recordOutcome(spokeo, {
      broker: "spokeo",
      status: "no_match_found",
      timestamp: new Date(clock).toISOString(),
      evidence: {},
    });
    throttler.recordOutcome(spokeo, new SearchBlockedError("WAF_RATE_LIMITED", "Too many requests"));
    expect(throttler.getActiveCooldowns()[0]).toMatchObject({
      strikes: 1,
      remainingSeconds: 30 * 60,
    });

    // Manual reset clears cooldown immediately
    throttler.clearCooldowns();
    expect(throttler.getActiveCooldowns()).toEqual([]);
  });

  it("identifies rate-limit errors and RemovalResults without misclassifying RATE_LIMIT_COOLDOWN", () => {
    expect(isRateLimitOutcome(new SearchBlockedError("WAF_RATE_LIMITED", "blocked"))).toBe(true);
    expect(isRateLimitOutcome(new SearchBlockedError("ANTIBOT_BLOCKED", "HTTP 429 Too many requests"))).toBe(true);
    expect(isRateLimitOutcome(new SearchBlockedError("RATE_LIMIT_COOLDOWN", "already cooling down"))).toBe(false);
    expect(
      isRateLimitOutcome({
        broker: "infotracer",
        status: "requires_manual_verification",
        timestamp: "2026-12-15T00:00:00.000Z",
        evidence: { blockedCode: "WAF_RATE_LIMITED", reason: "Too many requests!!" },
      }),
    ).toBe(true);
    expect(
      isRateLimitOutcome({
        broker: "infotracer",
        status: "requires_manual_verification",
        timestamp: "2026-12-15T00:00:00.000Z",
        evidence: { blockedCode: "RATE_LIMIT_COOLDOWN", reason: "Cooldown active" },
      }),
    ).toBe(false);
  });
});

describe("Engine & scheduler integration with BrokerThrottler", () => {
  it("fails closed with 0 PII sent and never calls adapter.search() during cooldown", async () => {
    const throttler = new BrokerThrottler({ minDelayMs: 0, jitterMs: 0, cooldownMinutes: 30 });
    const adapter = makeStubAdapter("infotracer");

    // Simulate an upstream rate-limit error that even contains synthetic PII in its message
    throttler.recordOutcome(
      adapter,
      new SearchBlockedError(
        "WAF_RATE_LIMITED",
        "HTTP 429 on https://infotracer.example/John-SecretDoe?email=john.secret@example.com",
      ),
    );

    const result = await runRemoval(
      adapter,
      {} as Page,
      {
        firstName: "John",
        lastName: "SecretDoe",
        emails: ["john.secret@example.com"],
        phones: [],
        addresses: [],
        relatives: [],
      },
      { dryRun: true, throttler },
    );

    expect(adapter.search).not.toHaveBeenCalled();
    expect(result.status).toBe("requires_manual_verification");
    expect(result.evidence.blockedCode).toBe("RATE_LIMIT_COOLDOWN");
    expect(result.requestDisclosure?.transport).toBe("none");
    expect(result.requestDisclosure?.fieldsSent).toEqual([]);
    expect(result.requestDisclosure?.valuesSent).toEqual({});
    // Cooldown reason must never echo PII from the earlier upstream error
    expect(JSON.stringify(result.evidence)).not.toContain("SecretDoe");
    expect(JSON.stringify(result.evidence)).not.toContain("john.secret@example.com");
  });

  it("stops hammering a rate-limited broker for Person 2 in a multi-person scheduled run and preserves emailRequest metadata", async () => {
    const emailRequest = {
      ref: "req-keep1234",
      state: "sent" as const,
      sentAt: "2026-12-01T00:00:00.000Z",
      dueAt: "2027-01-15T00:00:00.000Z",
      refusalCount: 0,
      lastUpdatedAt: "2026-12-01T00:00:00.000Z",
    };
    const personA: PersonRecord = {
      id: "11111111-1111-4111-8111-111111111111",
      firstName: "Alice",
      lastName: "Example",
      emails: [],
      phones: [],
      addresses: [],
      brokerRunHistory: {},
      dismissedCandidates: [],
    };
    const personB: PersonRecord = {
      id: "22222222-2222-4222-8222-222222222222",
      firstName: "Bob",
      lastName: "Example",
      emails: [],
      phones: [],
      addresses: [],
      dismissedCandidates: [],
      brokerRunHistory: {
        infotracer: {
          lastRunAt: "2025-01-01T00:00:00.000Z",
          lastStatus: "dry_run_match_found",
          emailRequest,
        },
      },
    };
    const household = { people: [personA, personB], relationships: [] };
    const store: PeopleStore = {
      name: "fake",
      load: vi.fn(async () => household),
      save: vi.fn(async (h) => {
        household.people = h.people;
      }),
    };

    const rateLimitedAdapter = makeStubAdapter("infotracer", {
      search: vi.fn(async () => {
        throw new SearchBlockedError("WAF_RATE_LIMITED", "Too many requests!!");
      }),
    });

    const throttler = new BrokerThrottler({ minDelayMs: 0, jitterMs: 0, cooldownMinutes: 30 });
    const summary = await runScheduledChecks({
      store,
      adapters: [rateLimitedAdapter],
      page: {} as Page,
      dryRun: true,
      now: new Date("2026-12-15T12:00:00.000Z"),
      throttler,
    });

    // Person A hit the broker once and tripped cooldown; Person B failed closed without calling search()!
    expect(rateLimitedAdapter.search).toHaveBeenCalledTimes(1);
    expect(summary.ranCount).toBe(2);
    // Person B's existing emailRequest metadata was preserved across the cooldown record
    expect(household.people[1]!.brokerRunHistory.infotracer?.emailRequest).toEqual(emailRequest);
  });
});
