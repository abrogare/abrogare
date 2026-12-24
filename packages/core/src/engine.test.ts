import { describe, it, expect, vi } from "vitest";
import { runRemoval, readAllowPaywallBypassFromEnv, SearchBlockedError } from "./index.js";
import type { BrokerAdapter, RemovalResult } from "./brokers/types.js";
import type { PiiProfile } from "./pii.js";
import type { SearchCandidate } from "./brokers/matching.js";
import type { Page } from "playwright";

/**
 * Regression tests for the mandatory privacy-minimization chokepoint.
 *
 * The single most important invariant in this codebase: optOut() must never
 * be called unless search() first returned a candidate that locally scores
 * above MATCH_CONFIDENCE_THRESHOLD against the full profile. These tests use
 * a fake Page (untyped stub — engine.ts never actually touches page methods
 * itself, only passes it through to the adapter) and spy on optOut() calls.
 */

const fullProfile: PiiProfile = {
  firstName: "John",
  lastName: "Smith",
  emails: ["john.smith@example.com"],
  phones: ["2065551234"],
  addresses: [{ street: "123 Main St", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
  relatives: [],
};

const fakePage = {} as Page;

function makeAdapter(overrides: Partial<BrokerAdapter> = {}): BrokerAdapter {
  return {
    brokerId: "test-broker",
    brokerName: "Test Broker",
    method: "form",
    searchUrl: "https://example.com/search",
    optOutUrl: "https://example.com/optout",
    requiredFields: ["firstName", "lastName"],
    optOut: vi.fn(async (): Promise<RemovalResult> => ({
      broker: "test-broker",
      status: "submitted",
      timestamp: new Date().toISOString(),
      evidence: {},
    })),
    ...overrides,
  };
}

describe("runRemoval", () => {
  it("never calls optOut() when the adapter has no search() at all", async () => {
    const adapter = makeAdapter({ search: undefined });

    const result = await runRemoval(adapter, fakePage, fullProfile);

    expect(adapter.optOut).not.toHaveBeenCalled();
    expect(result.status).toBe("requires_manual_verification");
  });

  it("never calls optOut() when search() returns no candidates", async () => {
    const adapter = makeAdapter({
      search: vi.fn(async (): Promise<SearchCandidate[]> => []),
    });

    const result = await runRemoval(adapter, fakePage, fullProfile);

    expect(adapter.optOut).not.toHaveBeenCalled();
    expect(result.status).toBe("no_match_found");
  });

  it("never calls optOut() when the best candidate scores below the confidence threshold", async () => {
    const adapter = makeAdapter({
      search: vi.fn(async (): Promise<SearchCandidate[]> => [
        { candidateId: "weak", observedName: "Robert Smith", observedCity: "Miami", observedState: "FL" },
      ]),
    });

    const result = await runRemoval(adapter, fakePage, fullProfile);

    expect(adapter.optOut).not.toHaveBeenCalled();
    expect(result.status).toBe("no_match_found");
  });

  it("calls optOut() only with the confirmed candidate once the threshold is cleared", async () => {
    const strongCandidate: SearchCandidate = {
      candidateId: "strong",
      observedName: "John Smith",
      observedCity: "Seattle",
      observedState: "WA",
      observedZip: "98101",
    };
    const adapter = makeAdapter({
      search: vi.fn(async (): Promise<SearchCandidate[]> => [strongCandidate]),
    });

    const result = await runRemoval(adapter, fakePage, fullProfile);

    expect(adapter.optOut).toHaveBeenCalledTimes(1);
    expect(adapter.optOut).toHaveBeenCalledWith(fakePage, expect.any(Object), strongCandidate);
    expect(result.status).toBe("submitted");
  });

  it("only sends searchFields (not the full profile) to search()", async () => {
    const searchSpy = vi.fn(
      async (_page: Page, _minimalProfile: Partial<PiiProfile>): Promise<SearchCandidate[]> => [],
    );
    const adapter = makeAdapter({
      searchFields: ["firstName", "lastName"],
      search: searchSpy,
    });

    await runRemoval(adapter, fakePage, fullProfile);

    const sentProfile = searchSpy.mock.calls[0][1];
    expect(sentProfile).toEqual({ firstName: "John", lastName: "Smith" });
    expect(sentProfile).not.toHaveProperty("phones");
    expect(sentProfile).not.toHaveProperty("emails");
    expect(sentProfile).not.toHaveProperty("addresses");
  });

  it("selects the best-scoring candidate when multiple are returned", async () => {
    const weakCandidate: SearchCandidate = {
      candidateId: "weak",
      observedName: "John Smithson",
      observedCity: "Portland",
      observedState: "OR",
    };
    const strongCandidate: SearchCandidate = {
      candidateId: "strong",
      observedName: "John Smith",
      observedCity: "Seattle",
      observedState: "WA",
      observedZip: "98101",
    };
    const adapter = makeAdapter({
      search: vi.fn(async (): Promise<SearchCandidate[]> => [weakCandidate, strongCandidate]),
    });

    const result = await runRemoval(adapter, fakePage, fullProfile);

    expect(adapter.optOut).toHaveBeenCalledWith(fakePage, expect.any(Object), strongCandidate);
    expect(result.status).toBe("submitted");
  });

  it("returns a failed status if search() itself throws, without calling optOut()", async () => {
    const adapter = makeAdapter({
      search: vi.fn(async () => {
        throw new Error("network error");
      }),
    });

    const result = await runRemoval(adapter, fakePage, fullProfile);

    expect(adapter.optOut).not.toHaveBeenCalled();
    expect(result.status).toBe("failed");
    expect(result.error).toContain("network error");
  });

  it("never calls optOut() when dryRun:true is passed, even on a confirmed match", async () => {
    const strongCandidate: SearchCandidate = {
      candidateId: "strong",
      observedName: "John Smith",
      observedCity: "Seattle",
      observedState: "WA",
      observedZip: "98101",
    };
    const adapter = makeAdapter({
      search: vi.fn(async (): Promise<SearchCandidate[]> => [strongCandidate]),
    });

    const result = await runRemoval(adapter, fakePage, fullProfile, { dryRun: true });

    expect(adapter.optOut).not.toHaveBeenCalled();
    expect(result.status).toBe("dry_run_match_found");
    expect(result.matchDetails?.candidate).toEqual(strongCandidate);
  });

  it("calls optOut() as normal when dryRun is omitted (defaults to false)", async () => {
    const strongCandidate: SearchCandidate = {
      candidateId: "strong",
      observedName: "John Smith",
      observedCity: "Seattle",
      observedState: "WA",
      observedZip: "98101",
    };
    const adapter = makeAdapter({
      search: vi.fn(async (): Promise<SearchCandidate[]> => [strongCandidate]),
    });

    const result = await runRemoval(adapter, fakePage, fullProfile);

    expect(adapter.optOut).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("submitted");
  });

  it("dryRun:true still searches (read-only) and still surfaces no_match_found honestly", async () => {
    const adapter = makeAdapter({
      search: vi.fn(async (): Promise<SearchCandidate[]> => []),
    });

    const result = await runRemoval(adapter, fakePage, fullProfile, { dryRun: true });

    expect(adapter.search).toHaveBeenCalled();
    expect(adapter.optOut).not.toHaveBeenCalled();
    expect(result.status).toBe("no_match_found");
  });

  describe("allowPaywallBypass", () => {
    /**
     * Policy (user decision, 2026-09-10): Abrogare never bypasses a genuine
     * payment paywall (as opposed to anti-bot/CAPTCHA, which IS fair game)
     * unless the user has explicitly opted in globally. Default is off.
     * See docs/DESIGN.md decision on paywall-bypass policy.
     *
     * This flag only controls whether the ENGINE permits an adapter's
     * paywall-bypass code path to run. It does NOT mean a working bypass
     * exists for any given broker — most brokers, including CheckPeople,
     * have no known free bypass technique at all; the flag being on
     * changes nothing for them (see checkpeople.ts, which does not
     * implement paywallSearch at all).
     */

    it("defaults to false: does not call an adapter's paywallSearch even if defined", async () => {
      const paywallSearchSpy = vi.fn(async (): Promise<SearchCandidate[]> => [
        { candidateId: "bypassed", observedName: "John Smith", observedCity: "Seattle", observedState: "WA" },
      ]);
      const adapter = makeAdapter({
        search: vi.fn(async (): Promise<SearchCandidate[]> => []),
        paywallSearch: paywallSearchSpy,
      });

      const result = await runRemoval(adapter, fakePage, fullProfile);

      expect(paywallSearchSpy).not.toHaveBeenCalled();
      expect(result.status).toBe("no_match_found");
    });

    it("does not call paywallSearch when allowPaywallBypass:true but the adapter has no paywallSearch", async () => {
      const adapter = makeAdapter({
        search: vi.fn(async (): Promise<SearchCandidate[]> => []),
      });

      const result = await runRemoval(adapter, fakePage, fullProfile, { allowPaywallBypass: true });

      expect(result.status).toBe("no_match_found");
    });

    it("calls paywallSearch only when allowPaywallBypass:true AND the adapter implements it, after search() finds nothing", async () => {
      const strongCandidate: SearchCandidate = {
        candidateId: "bypassed",
        observedName: "John Smith",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
      };
      const searchSpy = vi.fn(async (): Promise<SearchCandidate[]> => []);
      const paywallSearchSpy = vi.fn(async (): Promise<SearchCandidate[]> => [strongCandidate]);
      const adapter = makeAdapter({
        search: searchSpy,
        paywallSearch: paywallSearchSpy,
      });

      const result = await runRemoval(adapter, fakePage, fullProfile, { allowPaywallBypass: true });

      expect(searchSpy).toHaveBeenCalled();
      expect(paywallSearchSpy).toHaveBeenCalledTimes(1);
      expect(adapter.optOut).toHaveBeenCalledWith(fakePage, expect.any(Object), strongCandidate);
      expect(result.status).toBe("submitted");
    });

    it("does not call paywallSearch if search() already found a confirmed match", async () => {
      const strongCandidate: SearchCandidate = {
        candidateId: "strong",
        observedName: "John Smith",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
      };
      const paywallSearchSpy = vi.fn(async (): Promise<SearchCandidate[]> => []);
      const adapter = makeAdapter({
        search: vi.fn(async (): Promise<SearchCandidate[]> => [strongCandidate]),
        paywallSearch: paywallSearchSpy,
      });

      const result = await runRemoval(adapter, fakePage, fullProfile, { allowPaywallBypass: true });

      expect(paywallSearchSpy).not.toHaveBeenCalled();
      expect(result.status).toBe("submitted");
    });

    it("respects dryRun even when a paywall-bypassed candidate is found", async () => {
      const strongCandidate: SearchCandidate = {
        candidateId: "bypassed",
        observedName: "John Smith",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
      };
      const adapter = makeAdapter({
        search: vi.fn(async (): Promise<SearchCandidate[]> => []),
        paywallSearch: vi.fn(async (): Promise<SearchCandidate[]> => [strongCandidate]),
      });

      const result = await runRemoval(adapter, fakePage, fullProfile, {
        allowPaywallBypass: true,
        dryRun: true,
      });

      expect(adapter.optOut).not.toHaveBeenCalled();
      expect(result.status).toBe("dry_run_match_found");
    });

    it("still fails closed to no_match_found if paywallSearch also returns nothing", async () => {
      const adapter = makeAdapter({
        search: vi.fn(async (): Promise<SearchCandidate[]> => []),
        paywallSearch: vi.fn(async (): Promise<SearchCandidate[]> => []),
      });

      const result = await runRemoval(adapter, fakePage, fullProfile, { allowPaywallBypass: true });

      expect(adapter.optOut).not.toHaveBeenCalled();
      expect(result.status).toBe("no_match_found");
    });
  });

  describe("reviewability, request transparency, and blocked-search honesty", () => {
    it("returns ALL scored candidates sorted descending by score so the user can review every record", async () => {
      const weak: SearchCandidate = {
        candidateId: "c-weak",
        observedName: "Robert Smith",
        observedCity: "Miami",
        observedState: "FL",
      };
      const strong: SearchCandidate = {
        candidateId: "c-strong",
        observedName: "John Smith",
        observedCity: "Seattle",
        observedState: "WA",
      };
      const adapter = makeAdapter({
        search: vi.fn(async () => [weak, strong]),
      });

      const result = await runRemoval(adapter, fakePage, fullProfile, { dryRun: true });
      expect(result.scoredCandidates).toHaveLength(2);
      expect(result.scoredCandidates?.[0].candidate.candidateId).toBe("c-strong");
      expect(result.scoredCandidates?.[1].candidate.candidateId).toBe("c-weak");
    });

    it("attaches requestDisclosure detailing exactly what was sent and what was withheld", async () => {
      const adapter = makeAdapter({
        searchFields: ["firstName", "lastName"],
        requiredFields: ["firstName", "lastName", "emails"],
        search: vi.fn(async () => []),
      });

      const result = await runRemoval(adapter, fakePage, fullProfile, { dryRun: true });
      expect(result.requestDisclosure).toBeDefined();
      expect(result.requestDisclosure?.fieldsSent).toEqual(["firstName", "lastName"]);
      expect(result.requestDisclosure?.valuesSent).toMatchObject({ firstName: "John", lastName: "Smith" });
      expect(result.requestDisclosure?.fieldsWithheld).toEqual(
        expect.arrayContaining(["emails", "phones", "addresses"]),
      );
      expect(result.requestDisclosure?.optOutPreview.requiredFields).toEqual([
        "firstName",
        "lastName",
        "emails",
      ]);
      expect(result.requestDisclosure?.optOutPreview.optOutUrl).toBe("https://example.com/optout");
    });

    it("surfaces SearchBlockedError as requires_manual_verification instead of falsely claiming no_match_found", async () => {
      const adapter = makeAdapter({
        search: vi.fn(async () => {
          throw new SearchBlockedError("FLARESOLVERR_NOT_CONFIGURED", "Requires FlareSolverr to clear Cloudflare.");
        }),
      });

      const result = await runRemoval(adapter, fakePage, fullProfile, { dryRun: true });
      expect(result.status).toBe("requires_manual_verification");
      expect(result.evidence.blockedCode).toBe("FLARESOLVERR_NOT_CONFIGURED");
      expect(result.evidence.reason).toContain("FlareSolverr");
      expect(adapter.optOut).not.toHaveBeenCalled();
    });

    it("targets an explicitly user-approved candidateId when executing optOut()", async () => {
      const first: SearchCandidate = {
        candidateId: "c-1",
        observedName: "John Smith",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
      };
      const second: SearchCandidate = {
        candidateId: "c-2",
        observedName: "John Smith",
        observedCity: "Seattle",
        observedState: "WA",
      };
      const adapter = makeAdapter({
        search: vi.fn(async () => [first, second]),
      });

      const result = await runRemoval(adapter, fakePage, fullProfile, {
        dryRun: false,
        candidateId: "c-2",
      });

      expect(result.status).toBe("submitted");
      expect(adapter.optOut).toHaveBeenCalledWith(fakePage, expect.any(Object), second);
    });
  });

  describe("Spec 008 AC-3: bounded minimal secondary searches for formerNames", () => {
    const profileWithFormerNames: PiiProfile = {
      ...fullProfile,
      firstName: "Jane",
      lastName: "Doe",
      formerNames: ["Reyes", "Jenny Carter", "Miller", "ExtraFourthIgnored"],
    };

    it("queries primary + at most 3 former-name variants with minimal searchFields, deduplicates candidates, and respects throttler", async () => {
      const seenQueries: Array<Partial<PiiProfile>> = [];
      const searchMock = vi.fn(async (_page: unknown, query: Partial<PiiProfile>) => {
        seenQueries.push(query);
        if (query.lastName === "Reyes") {
          return [
            {
              candidateId: "maiden-hit",
              profileUrl: "https://example.com/jane-reyes",
              observedName: "Jane Reyes",
              observedCity: "Seattle",
              observedState: "WA",
              observedZip: "98101",
            },
          ];
        }
        if (query.lastName === "Doe") {
          return [
            {
              candidateId: "maiden-hit",
              profileUrl: "https://example.com/jane-reyes",
              observedName: "Jane Reyes",
              observedCity: "Seattle",
              observedState: "WA",
              observedZip: "98101",
            },
          ];
        }
        return [];
      });

      const beforeRequest = vi.fn(async () => {});
      const recordOutcome = vi.fn();
      const fakeThrottler = {
        beforeRequest,
        recordOutcome,
        checkCooldown: vi.fn(() => undefined),
      } as unknown as import("./brokers/throttler.js").BrokerThrottler;

      const adapter = makeAdapter({
        searchFields: ["firstName", "lastName"],
        search: searchMock,
      });

      const result = await runRemoval(adapter, fakePage, profileWithFormerNames, {
        dryRun: true,
        throttler: fakeThrottler,
      });

      // 1 primary + 3 capped secondary searches = 4 calls total
      expect(searchMock).toHaveBeenCalledTimes(4);
      expect(beforeRequest).toHaveBeenCalledTimes(4);
      // Every query contains ONLY firstName + lastName (zero emails/phones/formerNames/DOB)
      for (const q of seenQueries) {
        expect(Object.keys(q).sort()).toEqual(["firstName", "lastName"]);
        expect(q).not.toHaveProperty("formerNames");
        expect(q).not.toHaveProperty("emails");
      }
      expect(seenQueries.map((q) => `${q.firstName} ${q.lastName}`)).toEqual([
        "Jane Doe",
        "Jane Reyes",
        "Jenny Carter",
        "Jane Miller",
      ]);
      // Deduplicated to 1 unique candidate and matched via former name
      expect(result.status).toBe("dry_run_match_found");
      expect(result.scoredCandidates).toHaveLength(1);
      expect(result.matchDetails?.matchedName).toBe("Jane Reyes");
      // Truthful disclosure reflects the queried former names
      expect(result.requestDisclosure?.valuesSent.formerNamesQueried).toContain("Jane Reyes");
    });

    it("stops remaining secondary queries on SearchBlockedError while preserving already-collected primary candidates", async () => {
      let calls = 0;
      const adapter = makeAdapter({
        searchFields: ["firstName", "lastName"],
        search: vi.fn(async () => {
          calls += 1;
          if (calls === 1) {
            return [
              {
                candidateId: "primary-hit",
                observedName: "Jane Doe",
                observedCity: "Seattle",
                observedState: "WA",
                observedZip: "98101",
              },
            ];
          }
          throw new SearchBlockedError("WAF_RATE_LIMITED", "429 Too Many Requests");
        }),
      });

      const result = await runRemoval(adapter, fakePage, profileWithFormerNames, { dryRun: true });
      // Stopped right after the first secondary search hit 429 (2 calls total, not 4)
      expect(calls).toBe(2);
      expect(result.status).toBe("dry_run_match_found");
      expect(result.matchDetails?.candidate.candidateId).toBe("primary-hit");
    });

    it("runs ZERO secondary searches for non-name adapters and fails closed on disallowed searchFields (e.g. phones)", async () => {
      const searchMock = vi.fn(async () => []);
      const addressOnlyAdapter = makeAdapter({
        searchFields: ["addresses"],
        search: searchMock,
      });

      await runRemoval(addressOnlyAdapter, fakePage, profileWithFormerNames, { dryRun: true });
      expect(searchMock).toHaveBeenCalledTimes(1);

      const phoneAdapter = makeAdapter({
        searchFields: ["phones"],
        search: searchMock,
      });
      await expect(
        runRemoval(phoneAdapter, fakePage, profileWithFormerNames, { dryRun: true }),
      ).rejects.toThrow(/Anti-enrichment boundary violation/i);
    });
  });
});

describe("readAllowPaywallBypassFromEnv", () => {
  it("defaults to false when the env var is unset", () => {
    expect(readAllowPaywallBypassFromEnv({})).toBe(false);
  });

  it("returns false for any value other than '1' or 'true'", () => {
    expect(readAllowPaywallBypassFromEnv({ ABROGARE_ALLOW_PAYWALL_BYPASS: "0" })).toBe(false);
    expect(readAllowPaywallBypassFromEnv({ ABROGARE_ALLOW_PAYWALL_BYPASS: "false" })).toBe(false);
    expect(readAllowPaywallBypassFromEnv({ ABROGARE_ALLOW_PAYWALL_BYPASS: "yes" })).toBe(false);
    expect(readAllowPaywallBypassFromEnv({ ABROGARE_ALLOW_PAYWALL_BYPASS: "" })).toBe(false);
  });

  it("returns true for '1' or 'true' (case-insensitive, trimmed)", () => {
    expect(readAllowPaywallBypassFromEnv({ ABROGARE_ALLOW_PAYWALL_BYPASS: "1" })).toBe(true);
    expect(readAllowPaywallBypassFromEnv({ ABROGARE_ALLOW_PAYWALL_BYPASS: "true" })).toBe(true);
    expect(readAllowPaywallBypassFromEnv({ ABROGARE_ALLOW_PAYWALL_BYPASS: "TRUE" })).toBe(true);
    expect(readAllowPaywallBypassFromEnv({ ABROGARE_ALLOW_PAYWALL_BYPASS: "  true  " })).toBe(true);
  });
});
