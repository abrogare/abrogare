import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { setBuiltinSolverExecutorForTesting } from "../builtin-solver.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  BeenVerifiedAdapter,
  BEENVERIFIED_PUBLIC_DIRECTORY_STATES,
  buildBeenVerifiedSearchUrl,
  parseBeenVerifiedResults,
} from "./beenverified.js";
import { SearchBlockedError } from "./types.js";

const solveTurnstileOnPageMock = vi.hoisted(() => vi.fn());
const flareSolveMock = vi.hoisted(() => vi.fn());

vi.mock("../turnstile-page-helper.js", () => ({
  solveTurnstileOnPage: solveTurnstileOnPageMock,
}));

vi.mock("../flaresolverr.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../flaresolverr.js")>();
  return {
    ...actual,
    getFlareSolverrClientFromEnv: () =>
      process.env.FLARESOLVERR_URL ? { solve: flareSolveMock } : undefined,
  };
});

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadFixture(): string {
  return readFileSync(join(__dirname, "__fixtures__", "beenverified-john-smith-ak.html"), "utf-8");
}

describe("parseBeenVerifiedResults", () => {
  it("parses all 30 synthetic Person records from sanitized BeenVerified /people/ HTML", () => {
    const candidates = parseBeenVerifiedResults(loadFixture());
    expect(candidates).toHaveLength(30);
  });

  it("extracts canonical profileUrl, candidateId, name, city, state, zip, age, phone, relatives, and prior locations", () => {
    const candidates = parseBeenVerifiedResults(loadFixture());
    const first = candidates[0];

    expect(first).toBeDefined();
    expect(first?.observedName).toBe("John A Smith");
    expect(first?.candidateId).toBe("john-a-smith-900000001");
    expect(first?.profileUrl).toBe("https://www.beenverified.com/people/john-a-smith-900000001/");
    expect(first?.observedCity).toBe("Fairbanks");
    expect(first?.observedState).toBe("AK");
    expect(first?.observedZip).toBe("99701");
    expect(first?.observedAgeRange).toBe("35");
    expect(first?.observedPhone).toBe("907-555-0101");
    expect(first?.observedRelatives).toEqual(["Alex A Smith", "Jordan A Smith"]);

    const second = candidates[1];
    expect(second?.observedName).toBe("John Synthetic Smith");
    expect(second?.observedAgeRange).toBe("42");
    expect(second?.observedCity).toBe("Wasilla");
    expect(second?.observedState).toBe("AK");
    expect(second?.extra?.priorLocations).toContain("Exampleville, MI");
  });

  it("returns an empty array for HTML with no Person JSON-LD or search-result cards", () => {
    expect(parseBeenVerifiedResults("<html><body><h1>404 Not Found</h1></body></html>")).toEqual([]);
  });

  it("does not throw on malformed JSON-LD or partial cards", () => {
    const html = `
      <script type="application/ld+json">{broken json</script>
      <li class="search-result" data-pos="1">
        <div class="search-result__title"><b>Jane Doe</b></div>
      </li>
    `;
    expect(() => parseBeenVerifiedResults(html)).not.toThrow();
    const parsed = parseBeenVerifiedResults(html);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.observedName).toBe("Jane Doe");
  });
});

describe("buildBeenVerifiedSearchUrl", () => {
  it("scopes to 2-letter lowercase state for states in the public /people/ directory", () => {
    expect(BEENVERIFIED_PUBLIC_DIRECTORY_STATES.has("AK")).toBe(true);
    expect(BEENVERIFIED_PUBLIC_DIRECTORY_STATES.has("CO")).toBe(true);
    expect(BEENVERIFIED_PUBLIC_DIRECTORY_STATES.has("WA")).toBe(false);

    expect(
      buildBeenVerifiedSearchUrl({
        firstName: "John",
        lastName: "Smith",
        addresses: [{ street: "1 Main", city: "Fairbanks", state: "Alaska", zip: "99706", country: "US" }],
      }),
    ).toBe("https://www.beenverified.com/people/john-smith/ak/");
  });

  it("uses the nationwide /people/<first>-<last>/ URL when no state is provided", () => {
    expect(buildBeenVerifiedSearchUrl({ firstName: "John", lastName: "Smith" })).toBe(
      "https://www.beenverified.com/people/john-smith/",
    );
  });
});

describe("BeenVerifiedAdapter.search", () => {
  const prevFs = process.env.FLARESOLVERR_URL;
  const prevTs = process.env.TURNSTILE_SOLVER_URL;
  const prevBuiltin = process.env.ABROGARE_BUILTIN_SOLVER;

  beforeEach(() => {
    delete process.env.FLARESOLVERR_URL;
    delete process.env.TURNSTILE_SOLVER_URL;
    process.env.ABROGARE_BUILTIN_SOLVER = "0";
    setBuiltinSolverExecutorForTesting(null);
    solveTurnstileOnPageMock.mockReset();
    flareSolveMock.mockReset();
  });

  afterEach(() => {
    setBuiltinSolverExecutorForTesting(null);
    if (prevFs === undefined) delete process.env.FLARESOLVERR_URL;
    else process.env.FLARESOLVERR_URL = prevFs;
    if (prevTs === undefined) delete process.env.TURNSTILE_SOLVER_URL;
    else process.env.TURNSTILE_SOLVER_URL = prevTs;
    if (prevBuiltin === undefined) delete process.env.ABROGARE_BUILTIN_SOLVER;
    else process.env.ABROGARE_BUILTIN_SOLVER = prevBuiltin;
  });

  it("returns [] when required name fields are missing", async () => {
    const adapter = new BeenVerifiedAdapter();
    expect(await adapter.search(null as never, { firstName: "John" })).toEqual([]);
  });

  it("fails closed with STATE_NOT_IN_PUBLIC_DIRECTORY when state is omitted and no solver is configured (e.g. WA)", async () => {
    const adapter = new BeenVerifiedAdapter();
    const page = { goto: vi.fn() };

    await expect(
      adapter.search(page as never, {
        firstName: "John",
        lastName: "Smith",
        addresses: [{ street: "1 Main", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
      }),
    ).rejects.toMatchObject({
      name: "SearchBlockedError",
      code: "STATE_NOT_IN_PUBLIC_DIRECTORY",
      transport: "none",
      targetUrl: "https://www.beenverified.com/svc/optout/search/",
    });
    expect(page.goto).not.toHaveBeenCalled();
  });

  it("returns parsed candidates from Playwright for an indexed state (AK)", async () => {
    const adapter = new BeenVerifiedAdapter();
    const fixture = loadFixture();
    const page = {
      goto: vi.fn(async () => ({ status: () => 200 })),
      waitForTimeout: vi.fn(async () => {}),
      content: vi.fn(async () => fixture),
      locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
    };

    const results = await adapter.search(page as never, {
      firstName: "John",
      lastName: "Smith",
      addresses: [{ street: "", city: "Fairbanks", state: "AK", zip: "", country: "US" }],
    });

    expect(page.goto).toHaveBeenCalledWith(
      "https://www.beenverified.com/people/john-smith/ak/",
      expect.any(Object),
    );
    expect(results).toHaveLength(30);
    expect(results[0]?.observedName).toBe("John A Smith");
  });

  it("falls back to FlareSolverr when /people/ hits Cloudflare 403 and FLARESOLVERR_URL is set", async () => {
    process.env.FLARESOLVERR_URL = "http://127.0.0.1:8191";
    const fixture = loadFixture();
    flareSolveMock.mockResolvedValue({ status: 200, response: fixture, cookies: [], userAgent: "UA" });

    const adapter = new BeenVerifiedAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 403 })),
      waitForTimeout: vi.fn(async () => {}),
      content: vi.fn(async () => "<html><title>Just a moment...</title></html>"),
      locator: vi.fn(() => ({ count: vi.fn(async () => 1) })),
    };

    const results = await adapter.search(page as never, {
      firstName: "John",
      lastName: "Smith",
      addresses: [{ street: "", city: "Fairbanks", state: "AK", zip: "", country: "US" }],
    });

    expect(flareSolveMock).toHaveBeenCalledWith("https://www.beenverified.com/people/john-smith/ak/");
    expect(results).toHaveLength(30);
  });

  it("returns [] on a genuine HTTP 404 directory miss (verified fake-name behavior)", async () => {
    const adapter = new BeenVerifiedAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 404 })),
      waitForTimeout: vi.fn(async () => {}),
      content: vi.fn(async () => "<html><title>Page Not Found</title><body>Not found</body></html>"),
      locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
    };

    const results = await adapter.search(page as never, {
      firstName: "Zqxjkv",
      lastName: "Pqrstuv",
      addresses: [{ street: "", city: "Fairbanks", state: "AK", zip: "", country: "US" }],
    });

    expect(results).toEqual([]);
  });

  it("uses built-in patchright solver out of the box when /people/ hits Cloudflare 403 and FLARESOLVERR_URL is unset (Spec 003 AC-4)", async () => {
    delete process.env.ABROGARE_BUILTIN_SOLVER;
    delete process.env.FLARESOLVERR_URL;
    const fixture = loadFixture();
    const builtinPage = vi.fn(async (url: string) => ({
      url,
      status: 200,
      headers: {},
      response: fixture,
      cookies: [],
      userAgent: "Mozilla/5.0",
    }));
    setBuiltinSolverExecutorForTesting({
      solvePage: builtinPage,
      solveTurnstile: async () => ({ token: "stub-token-aaaaaaa", elapsedSeconds: 1 }),
    });
    const adapter = new BeenVerifiedAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 403 })),
      waitForTimeout: vi.fn(async () => {}),
      content: vi.fn(async () => "<title>Just a moment...</title>"),
      locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
    };

    const results = await adapter.search(page as never, {
      firstName: "John",
      lastName: "Smith",
      addresses: [{ street: "", city: "Fairbanks", state: "AK", zip: "", country: "US" }],
    });

    expect(builtinPage).toHaveBeenCalledOnce();
    expect(results).toHaveLength(30);
  });

  it("fails closed with SearchBlockedError when anti-bot / HTTP 403 blocks search", async () => {
    const adapter = new BeenVerifiedAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 403 })),
      waitForTimeout: vi.fn(async () => {}),
      content: vi.fn(async () => "<html><title>Just a moment...</title><body>cf-turnstile</body></html>"),
      locator: vi.fn(() => ({ count: vi.fn(async () => 1) })),
    };

    await expect(
      adapter.search(page as never, {
        firstName: "John",
        lastName: "Smith",
        addresses: [{ street: "", city: "Fairbanks", state: "AK", zip: "", country: "US" }],
      }),
    ).rejects.toBeInstanceOf(SearchBlockedError);
  });

  it("fails closed with CLOUDFLARE_CHALLENGE on /svc/optout/search/ for unindexed states when challenge blocks SPA", async () => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    const adapter = new BeenVerifiedAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 403 })),
      waitForTimeout: vi.fn(async () => {}),
      content: vi.fn(async () => "<html><title>Just a moment...</title><body>Performing security verification</body></html>"),
    };

    await expect(
      adapter.search(page as never, {
        firstName: "John",
        lastName: "Smith",
        addresses: [{ street: "", city: "Seattle", state: "WA", zip: "", country: "US" }],
      }),
    ).rejects.toMatchObject({
      code: "CLOUDFLARE_CHALLENGE",
    });
  });

  it("solves Turnstile and submits minimal PII on /svc/optout/search/ for unindexed states when inputs render", async () => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    solveTurnstileOnPageMock.mockResolvedValue({ token: "0.bvsolved", elapsedSeconds: 7 });
    const fixture = loadFixture();
    let step = 0;
    const fill = vi.fn(async () => {});
    const selectOption = vi.fn(async () => []);
    const click = vi.fn(async () => {
      step = 1;
    });

    const adapter = new BeenVerifiedAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 200 })),
      waitForTimeout: vi.fn(async () => {}),
      waitForNavigation: vi.fn(async () => null),
      on: vi.fn(),
      off: vi.fn(),
      content: vi.fn(async () =>
        step === 0
          ? `<form><input name="firstName"><input name="lastName"><div class="cf-turnstile" data-sitekey="0xBVTEST"></div><button type="submit">Search</button></form>`
          : fixture,
      ),
      locator: vi.fn(() => ({
        first: () => ({
          count: vi.fn(async () => 1),
          fill,
          selectOption,
          click,
        }),
      })),
    };

    const results = await adapter.search(page as never, {
      firstName: "John",
      lastName: "Smith",
      addresses: [{ street: "999 Private Ave", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
    });

    expect(solveTurnstileOnPageMock).toHaveBeenCalledTimes(1);
    expect(fill).toHaveBeenCalledWith("John");
    expect(fill).toHaveBeenCalledWith("Smith");
    expect(selectOption).toHaveBeenCalledWith("WA");
    expect(results).toHaveLength(30);
  });

  it.each([
    ["accepts", 200, "on a new page", 200],
    ["does not accept", 503, "on a new page", 503],
    ["does not accept", 503, "in the background", 200],
  ])("Spec 036 AC-1: %s an empty answer to the form with HTTP %i %s", async (_accepts, status, where, pageStatus) => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    solveTurnstileOnPageMock.mockResolvedValue({ token: "0.bvsolved", elapsedSeconds: 7 });
    let isSubmitted = false;
    const url = () => "https://www.beenverified.com/svc/optout/search/";
    const request = { url, method: () => "POST", resourceType: () => "fetch", postData: () => null };
    const listeners = new Map<string, (event: unknown) => void>();
    const field = {
      count: async () => 1,
      fill: async () => undefined,
      selectOption: async () => [],
      click: async () => {
        isSubmitted = true;
        if (where === "in the background") listeners.get("response")?.({ request: () => request, status: () => status });
      },
    };
    const page = {
      url,
      on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
      goto: async () => ({ status: () => 200 }),
      evaluate: async () => (isSubmitted ? pageStatus : 200),
      waitForTimeout: async () => undefined,
      waitForNavigation: async () => null,
      content: async () =>
        isSubmitted
          ? "<body>No records found</body>"
          : '<form><input name="firstName"><input name="lastName"><button type="submit">Search</button></form>',
      locator: () => ({ first: () => field }),
    };
    const search = new BeenVerifiedAdapter().search(page as never, {
      firstName: "Jordan",
      lastName: "Synthetic",
      addresses: [{ street: "", city: "Seattle", state: "WA", zip: "", country: "US" }],
    });
    if (status === 200) await expect(search).resolves.toEqual([]);
    else await expect(search).rejects.toMatchObject({ code: "SEARCH_FAILED" });
  });

  it("fails closed with OPT_OUT_FORM_UNAVAILABLE when /svc/optout/search/ renders without verifiable inputs", async () => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    const adapter = new BeenVerifiedAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 200 })),
      waitForTimeout: vi.fn(async () => {}),
      content: vi.fn(async () => "<html><body><div id='app'>Loading...</div></body></html>"),
      locator: vi.fn(() => ({
        first: () => ({ count: vi.fn(async () => 0) }),
      })),
    };

    await expect(
      adapter.search(page as never, {
        firstName: "John",
        lastName: "Smith",
        addresses: [{ street: "", city: "Seattle", state: "WA", zip: "", country: "US" }],
      }),
    ).rejects.toMatchObject({
      code: "OPT_OUT_FORM_UNAVAILABLE",
    });
  });

  it("exposes accurate describeSearchRequest metadata for indexed vs unindexed states", () => {
    const adapter = new BeenVerifiedAdapter();
    const indexed = adapter.describeSearchRequest({
      firstName: "John",
      lastName: "Smith",
      addresses: [{ street: "", city: "Denver", state: "CO", zip: "", country: "US" }],
    });
    expect(indexed.transport).toBe("playwright");
    expect(indexed.targetUrl).toBe("https://www.beenverified.com/people/john-smith/co/");

    const unindexedNoSolver = adapter.describeSearchRequest({
      firstName: "John",
      lastName: "Smith",
      addresses: [{ street: "", city: "Seattle", state: "WA", zip: "", country: "US" }],
    });
    expect(unindexedNoSolver.transport).toBe("none");
    expect(unindexedNoSolver.targetUrl).toBe("https://www.beenverified.com/svc/optout/search/");

    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    const unindexedWithSolver = adapter.describeSearchRequest({
      firstName: "John",
      lastName: "Smith",
      addresses: [{ street: "", city: "Seattle", state: "WA", zip: "", country: "US" }],
    });
    expect(unindexedWithSolver.transport).toBe("playwright");
    expect(unindexedWithSolver.valuesSent).toEqual({ firstName: "John", lastName: "Smith", state: "WA" });
  });
});
