import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { evaluateRemovalVerification } from "../verification/removal-verifier.js";
import { runRemoval } from "./engine.js";
import type { MatchScoreResult } from "./matching.js";
import { isInconclusiveSearch } from "./search-outcome.js";
import { SearchBlockedError, type BrokerAdapter, type RemovalResult } from "./types.js";

const match = (score: number): MatchScoreResult => ({
  candidate: { candidateId: "p1", profileUrl: "https://broker.test/p1", observedName: "Jordan Synthetic" },
  score,
  matchedFields: ["name"],
  signals: [],
});

const result = (overrides: Partial<RemovalResult>): RemovalResult => ({
  broker: "examplebroker",
  status: "no_match_found",
  timestamp: "2026-12-19T12:00:00.000Z",
  evidence: {},
  ...overrides,
});

const partial = { evidence: { secondarySearchBlocked: "CAPTCHA" } };

describe("Spec 036: when a search proves nothing", () => {
  it.each([
    ["a complete search without matches", result({}), false],
    ["a failed search", result({ status: "failed" }), true],
    ["a blocked search", result({ status: "requires_manual_verification" }), true],
    ["a partly blocked search", result(partial), true],
    ["a partly blocked search with only a weak match", result({ ...partial, scoredCandidates: [match(0.2)] }), true],
    ["a partly blocked search that found the person", result({ ...partial, scoredCandidates: [match(0.9)] }), false],
  ])("Spec 036 AC-1: %s", (_name, search, expected) => {
    expect(isInconclusiveSearch(search)).toBe(expected);
  });

  it("Spec 036 AC-1: the vault does not accept a partly blocked search as removal", () => {
    const outcome = evaluateRemovalVerification({
      previous: { lastRunAt: "2026-12-01T00:00:00.000Z", lastStatus: "submitted" },
      result: result(partial),
    });
    expect(outcome.changed).toBe(false);
    expect(outcome.verification).toBeUndefined();
  });

  it.each([
    ["is blocked", new SearchBlockedError("CAPTCHA", "The site asked for a CAPTCHA."), "CAPTCHA"],
    ["crashes", new Error("The page did not load."), "SEARCH_FAILED"],
  ])("Spec 036 AC-1: a former-name search that %s leaves the result open", async (_name, error, code) => {
    const adapter: BrokerAdapter = {
      brokerId: "examplebroker",
      brokerName: "ExampleBroker",
      method: "form",
      searchUrl: "https://www.examplebroker.test/search",
      optOutUrl: "https://www.examplebroker.test/optout",
      requiredFields: ["firstName", "lastName"],
      searchFields: ["firstName", "lastName"],
      search: vi.fn(async (_page, profile) => {
        if (profile.lastName === "Maiden") throw error;
        return [];
      }),
      optOut: vi.fn(),
    };
    const profile = {
      firstName: "Jordan",
      lastName: "Synthetic",
      formerNames: ["Jordan Maiden"],
      emails: [],
      phones: [],
      addresses: [],
    };
    const search = await runRemoval(adapter, {} as Page, profile, { dryRun: true });
    expect(search).toMatchObject({ status: "no_match_found", evidence: { secondarySearchBlocked: code } });
    expect(isInconclusiveSearch(search)).toBe(true);
  });
});
