import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setBuiltinSolverExecutorForTesting } from "../builtin-solver.js";
import { evaluateRemovalVerification } from "../verification/removal-verifier.js";
import { BeenVerifiedAdapter } from "./beenverified.js";
import { runRemoval } from "./engine.js";
import type { MatchScoreResult } from "./matching.js";
import { collectPaginatedCandidates } from "./pagination.js";
import { resolveNextPendingMatches } from "./pending-matches.js";
import { listBrokerAdapters } from "./registry.js";
import { isInconclusiveSearch, resolveNextRunStatus } from "./search-outcome.js";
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

const profile = {
  firstName: "Jordan",
  lastName: "Synthetic",
  formerNames: ["Jordan Maiden"],
  emails: [],
  phones: [],
  addresses: [],
};

const adapterWith = (search: NonNullable<BrokerAdapter["search"]>): BrokerAdapter => ({
  brokerId: "examplebroker",
  brokerName: "ExampleBroker",
  method: "form",
  searchUrl: "https://www.examplebroker.test/search",
  optOutUrl: "https://www.examplebroker.test/optout",
  requiredFields: ["firstName", "lastName"],
  searchFields: ["firstName", "lastName"],
  search,
  optOut: vi.fn(),
});

const FAILED_PAGE = "<html><body>Something went wrong.</body></html>";
const FAILED_PAGE_WITHOUT_RECORDS = "<html><body>Found 0 results. No records found.</body></html>";

/** A browser page that answers every address with the same status. */
const pageWith = (status: number, html = FAILED_PAGE) =>
  ({
    goto: async () => ({ status: () => status }),
    evaluate: async () => status,
    waitForTimeout: async () => undefined,
    content: async () => html,
    locator: () => ({ count: async () => 0 }),
    url: () => "",
  }) as unknown as Page;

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
    const adapter = adapterWith(async (_page, query) => {
      if (query.lastName === "Maiden") throw error;
      return [];
    });
    const search = await runRemoval(adapter, {} as Page, profile, { dryRun: true });
    expect(search).toMatchObject({ status: "no_match_found", evidence: { secondarySearchBlocked: code } });
    expect(isInconclusiveSearch(search)).toBe(true);
  });

  it.each([
    ["before the former names", profile],
    ["during its only query", { ...profile, formerNames: [] }],
  ])("Spec 036 AC-1: a search that is cancelled %s leaves the result open", async (_when, person) => {
    const stop = new AbortController();
    const adapter = adapterWith(async () => {
      stop.abort();
      return [];
    });
    const search = await runRemoval(adapter, {} as Page, person, { dryRun: true, signal: stop.signal });
    expect(isInconclusiveSearch(search)).toBe(true);
  });

  it.each([
    ["TX", true],
    ["NY", false],
  ])("Spec 036 AC-1: whether a name-only BeenVerified search in %s proves nothing: %s", async (state, expected) => {
    const search = await runRemoval(
      new BeenVerifiedAdapter(),
      pageWith(404),
      { ...profile, addresses: [{ street: "1 Test St", city: "Springfield", state, zip: "00000", country: "US" }] },
      { dryRun: true, strictNameOnlySearch: true },
    );
    expect(search.status).toBe("no_match_found");
    expect(isInconclusiveSearch(search)).toBe(expected);
    // The evidence is written to the log, so it must not say where the person lives.
    expect(JSON.stringify(search.evidence)).not.toContain(state);
  });

  it("Spec 036 AC-1: a BeenVerified search proves nothing if the person's state is unknown", async () => {
    const person = { ...profile, formerNames: [] };
    const search = await runRemoval(new BeenVerifiedAdapter(), pageWith(404), person, { dryRun: true });
    expect(search.status).toBe("no_match_found");
    expect(isInconclusiveSearch(search)).toBe(true);
  });

  it("Spec 036 AC-1: a partly blocked search keeps what the vault knew", () => {
    const waiting = { capturedAt: "2026-12-01T00:00:00.000Z", candidates: [] };
    expect(resolveNextPendingMatches(waiting, result(partial))).toBe(waiting);
    expect(resolveNextPendingMatches(waiting, result({}))).toBeUndefined();

    expect(resolveNextRunStatus("dry_run_match_found", result({}))).toBe("no_match_found");
  });

  it.each([
    ["partly blocked", result(partial), "requires_manual_verification"],
    ["blocked", result({ status: "requires_manual_verification" }), "requires_manual_verification"],
    ["failed", result({ status: "failed" }), "failed"],
  ])("Spec 036 AC-1: a %s search keeps the status of a request or match, and no other", (_name, search, own) => {
    for (const open of ["submitted", "already_absent", "dry_run_match_found", "requires_extra_data_approval"]) {
      expect(resolveNextRunStatus(open, search)).toBe(open);
    }
    // "Nothing found" was true for an earlier search, but this one does not confirm it.
    for (const other of [undefined, "no_match_found", "failed", "requires_manual_verification"]) {
      expect(resolveNextRunStatus(other, search)).toBe(own);
    }
  });

  it("Spec 036 AC-1: a form that was blocked after a match was found replaces the status", () => {
    const form = result({ status: "requires_manual_verification", scoredCandidates: [match(0.9)] });
    expect(resolveNextRunStatus("dry_run_match_found", form)).toBe("requires_manual_verification");
  });
});

describe("Spec 036: a results page that failed to load", () => {
  beforeEach(() => {
    vi.stubEnv("FLARESOLVERR_URL", "");
    vi.stubEnv("TURNSTILE_SOLVER_URL", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    setBuiltinSolverExecutorForTesting(null);
  });

  const searchable = listBrokerAdapters().filter((adapter) => adapter.search);
  const query = {
    firstName: "Jordan",
    lastName: "Synthetic",
    addresses: [{ street: "", city: "Albany", state: "NY", zip: "", country: "US" }],
  };

  it.each(
    searchable.flatMap((adapter) => [
      [adapter.brokerId, "an error", adapter, FAILED_PAGE] as const,
      [adapter.brokerId, "no records", adapter, FAILED_PAGE_WITHOUT_RECORDS] as const,
    ]),
  )(
    "Spec 036 AC-1: %s does not report an empty result if the page shows %s",
    async (_brokerId, _text, adapter, html) => {
      vi.stubEnv("ABROGARE_BUILTIN_SOLVER", "0");
      await expect(adapter.search!(pageWith(503, html), query)).rejects.toBeInstanceOf(SearchBlockedError);

      vi.stubEnv("ABROGARE_BUILTIN_SOLVER", "1");
      setBuiltinSolverExecutorForTesting({
        solvePage: async (url) => ({
          url,
          status: 503,
          headers: {},
          response: html,
          cookies: [],
          userAgent: "test",
        }),
        solveTurnstile: async () => {
          throw new Error("No Turnstile in this test.");
        },
      });
      await expect(adapter.search!(pageWith(403, html), query)).rejects.toBeInstanceOf(SearchBlockedError);
    },
  );

  // A listing of somebody else in the markup of each adapter below, and a link to the next page.
  const LAST_PAGE = `<html><body>
    <div class="record"><div class="name"><a href="/name/Taylor-Other/x1">Taylor Other</a></div></div>
    <article><h2><a href="/find/taylor-other/x1">Taylor Other</a></h2></article>
    <div class="success-wrapper-block" itemtype="https://schema.org/Person" itemid="x1">
      <h3><span itemprop="name">Taylor Other</span></h3>
    </div>
    <a class="card" href="/person/Taylor-Other/x1"><h2 class="card-title">Taylor Other</h2></a>
    <div class="bg-white shadow-md"><h2><a href="/people/taylor+other/x1">Taylor Other</a></h2></div>
  </body></html>`;
  const FIRST_PAGE = LAST_PAGE.replace("</body>", '<a rel="next" href="/page-2">Next</a></body>');
  // What the browser gets on every page. If it is blocked, the solver has to read all of them.
  const BLOCKED = {
    "HTTP 403": "<html><body>Something went wrong.</body></html>",
    "a browser check": "<body>Confirm you're human<script src='/sentinel/s.js'></script></body>",
  };
  const PAGE_2 = {
    "an error page": { status: 503, html: FAILED_PAGE, provesNothing: true },
    "an unknown page": { status: 200, html: "<html><body>Welcome.</body></html>", provesNothing: true },
    "the last page": { status: 200, html: LAST_PAGE, provesNothing: false },
  };

  it.each([
    ...(["thatsthem", "searchpeoplefree", "usphonebook", "freepeopledirectory", "anywho"] as const).flatMap(
      (brokerId) => [
        [brokerId, "the results", "an error page"] as const,
        [brokerId, "the results", "the last page"] as const,
      ],
    ),
    ...(
      [
        ["thatsthem", "HTTP 403"],
        ["thatsthem", "a browser check"],
        ["searchpeoplefree", "HTTP 403"],
      ] as const
    ).flatMap(([brokerId, shows]) => [
      [brokerId, shows, "an error page"] as const,
      [brokerId, shows, "an unknown page"] as const,
      [brokerId, shows, "the last page"] as const,
    ]),
  ])(
    "Spec 036 AC-1: whether a %s search proves nothing if the browser shows %s and page 2 is %s",
    async (brokerId, shows, secondPage) => {
      const { provesNothing, ...pageTwo } = PAGE_2[secondPage];
      const answer = (url: string) => (url.endsWith("/page-2") ? pageTwo : { status: 200, html: FIRST_PAGE });
      const browserAnswer = (url: string) =>
        shows === "the results" ? answer(url) : { status: 403, html: BLOCKED[shows] };
      const readBySolver: string[] = [];
      let shown = "";
      const page = {
        ...pageWith(200),
        goto: async (url: string) => {
          shown = url;
          return { status: () => browserAnswer(url).status };
        },
        content: async () => browserAnswer(shown).html,
        url: () => shown,
      } as unknown as Page;
      vi.stubEnv("ABROGARE_BUILTIN_SOLVER", "1");
      setBuiltinSolverExecutorForTesting({
        solvePage: async (url) => {
          readBySolver.push(url);
          return {
            url,
            status: answer(url).status,
            headers: {},
            response: answer(url).html,
            cookies: [],
            userAgent: "test",
          };
        },
        solveTurnstile: async () => {
          throw new Error("No Turnstile in this test.");
        },
      });
      const adapter = searchable.find((entry) => entry.brokerId === brokerId)!;
      const person = { ...profile, formerNames: [], addresses: query.addresses };
      const search = await runRemoval(adapter, page, person, { dryRun: true });
      expect(search.status).toBe("no_match_found");
      expect(search.scoredCandidates).toHaveLength(1);
      expect([shown, ...readBySolver].some((url) => url.endsWith("/page-2"))).toBe(true);
      expect(isInconclusiveSearch(search)).toBe(provesNothing);
    },
  );

  it("Spec 036 AC-1: a former-name search that misses a page leaves the result open", async () => {
    const adapter = adapterWith(async (_page, { lastName }) => {
      const { candidates } = await collectPaginatedCandidates({
        initialUrl: "https://www.examplebroker.test/search",
        fetchPage: async (_url, pageNumber) => {
          if (pageNumber > 1) throw new Error("The page did not load.");
          return { html: lastName === "Maiden" ? '<a rel="next" href="/page-2">Next</a>' : "" };
        },
        parsePage: () => [],
      });
      return candidates;
    });
    const search = await runRemoval(adapter, {} as Page, profile, { dryRun: true });
    expect(search.status).toBe("no_match_found");
    expect(isInconclusiveSearch(search)).toBe(true);
  });
});
