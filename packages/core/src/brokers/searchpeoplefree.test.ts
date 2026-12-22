import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SearchPeopleFreeAdapter, buildSearchPeopleFreeSearchUrl, parseSearchPeopleFreeResults } from "./searchpeoplefree.js";

const flareSolveMock = vi.hoisted(() => vi.fn());

vi.mock("../flaresolverr.js", () => ({
  getFlareSolverrClientFromEnv: () =>
    process.env.FLARESOLVERR_URL ? { solve: flareSolveMock } : undefined,
}));

const candidateHtml = `
  <article>
    <h2><a href="/find/jane-doe/A1">Jane Doe<span> in Springfield, IL</span><span><b class="text-aka">also known as</b> J. Doe</span></a></h2>
    <h3>Age 30+</h3>
    <div><i>Used to live in:</i> <span>Springfield, IL</span><span>Madison, WI</span><i class="d-block">Relatives</i><a href="/find/relative-one/R1">Alex Doe</a><a href="/find/relative-two/R2">Casey Doe</a><a class="btn-continue" href="/continue">Continue</a></div>
  </article>
  <article><h2>Editorial content</h2><p>Not a person card</p></article>
`;

function fakePage(options: {
  status?: number;
  html?: string;
  gotoError?: Error;
} = {}) {
  return {
    goto: vi.fn(async () => {
      if (options.gotoError) throw options.gotoError;
      return { status: () => options.status ?? 200 };
    }),
    waitForTimeout: vi.fn(async () => {}),
    content: vi.fn(async () => options.html ?? "<html><body>No records found</body></html>"),
    locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
  };
}

const profile = {
  firstName: "Jane",
  lastName: "Doe",
  emails: ["jane@example.com"],
  addresses: [{ street: "123 Private Lane", city: "Austin", state: "TX", zip: "78701", country: "US" }],
};

describe("SearchPeopleFREE Spec 002 AC-2: minimal search URL, disclosure, parsing, and solver fallback", () => {
  it("builds city+state, state-only, or name-only URLs without transmitting extra PII", () => {
    expect(buildSearchPeopleFreeSearchUrl(profile)).toBe("https://www.searchpeoplefree.com/find/jane-doe/tx/austin");
    expect(buildSearchPeopleFreeSearchUrl({ firstName: "Jane", lastName: "Doe", addresses: [{ city: "Austin", state: "Texas" } as never] })).toBe(
      "https://www.searchpeoplefree.com/find/jane-doe/tx/austin",
    );
    expect(buildSearchPeopleFreeSearchUrl({ firstName: "Jane", lastName: "Doe", addresses: [{ city: "", state: "IL" } as never] })).toBe(
      "https://www.searchpeoplefree.com/find/jane-doe/il",
    );
    expect(buildSearchPeopleFreeSearchUrl({ firstName: "Jane", lastName: "Doe" })).toBe(
      "https://www.searchpeoplefree.com/find/jane-doe",
    );
    expect(buildSearchPeopleFreeSearchUrl({ firstName: "Jane A.", lastName: "Doe-Smith" })).toBe(
      "https://www.searchpeoplefree.com/find/jane-a-doe-smith",
    );
  });

  it("describes only name and optional city/state fields, withholding street, ZIP, DOB, email, and phone", () => {
    const request = new SearchPeopleFreeAdapter().describeSearchRequest({
      ...profile,
      dateOfBirth: "1990-01-01",
      phones: ["555-0101"],
    });
    expect(request).toEqual({
      targetUrl: "https://www.searchpeoplefree.com/find/jane-doe/tx/austin",
      transport: "playwright",
      fieldsSent: ["firstName", "lastName", "addresses"],
      valuesSent: { firstName: "Jane", lastName: "Doe", state: "TX", city: "Austin" },
    });
    expect(JSON.stringify(request)).not.toContain("Private Lane");
    expect(JSON.stringify(request)).not.toContain("78701");
    expect(JSON.stringify(request)).not.toContain("example.com");
  });

  it("parses synthetic person cards and ignores editorial article elements", () => {
    const candidates = parseSearchPeopleFreeResults(candidateHtml);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      candidateId: "A1",
      profileUrl: "https://www.searchpeoplefree.com/find/jane-doe/A1",
      observedName: "Jane Doe",
      observedCity: "Springfield",
      observedState: "IL",
      observedAgeRange: "30+",
      observedRelatives: ["Alex Doe", "Casey Doe"],
      extra: { aliases: "J. Doe", priorAddresses: "Springfield, IL Madison, WI" },
    });
  });

  it("uses the continue-link fallback profile URL and tolerates a partial article", () => {
    const candidates = parseSearchPeopleFreeResults('<article><h2><a>Jane Doe</a></h2><a class="btn-continue" href="/find/jane-doe/F1">Continue</a></article>');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.candidateId).toBe("F1");
    expect(candidates[0]?.profileUrl).toBe("https://www.searchpeoplefree.com/find/jane-doe/F1");
    expect(parseSearchPeopleFreeResults("<article><h2>Editorial</h2></article>")).toEqual([]);
  });

  it("automatically uses FlareSolverr after Playwright receives a 403 Cloudflare challenge", async () => {
    process.env.FLARESOLVERR_URL = "http://solver.example";
    flareSolveMock.mockResolvedValue({ status: 200, response: candidateHtml });
    const page = fakePage({ status: 403, html: '<html><title>Just a moment...</title></html>' });
    const results = await new SearchPeopleFreeAdapter().search(page as never, profile);
    expect(flareSolveMock).toHaveBeenCalledWith("https://www.searchpeoplefree.com/find/jane-doe/tx/austin");
    expect(results).toHaveLength(1);
  });

  it("fails closed without FlareSolverr or built-in solver when Playwright sees HTTP 403 or a Cloudflare challenge", async () => {
    const prevBuiltin = process.env.ABROGARE_BUILTIN_SOLVER;
    delete process.env.FLARESOLVERR_URL;
    process.env.ABROGARE_BUILTIN_SOLVER = "0";
    try {
      for (const page of [
        fakePage({ status: 403 }),
        fakePage({ html: '<html><title>Just a moment...</title><body>checking your browser</body></html>' }),
      ]) {
        await expect(new SearchPeopleFreeAdapter().search(page as never, profile)).rejects.toMatchObject({
          name: "SearchBlockedError",
          code: "ANTIBOT_BLOCKED",
          transport: "playwright",
        });
      }
      expect(flareSolveMock).not.toHaveBeenCalled();
    } finally {
      if (prevBuiltin === undefined) delete process.env.ABROGARE_BUILTIN_SOLVER;
      else process.env.ABROGARE_BUILTIN_SOLVER = prevBuiltin;
    }
  });

  it("fails closed if the FlareSolverr response remains challenged or solve throws", async () => {
    const prevBuiltin = process.env.ABROGARE_BUILTIN_SOLVER;
    process.env.FLARESOLVERR_URL = "http://solver.example";
    process.env.ABROGARE_BUILTIN_SOLVER = "0";
    try {
      const page = fakePage({ status: 403, html: "<html>cf-turnstile</html>" });
      flareSolveMock.mockResolvedValueOnce({ status: 200, response: '<html><title>Just a moment...</title>cf-turnstile</html>' });
      await expect(new SearchPeopleFreeAdapter().search(page as never, profile)).rejects.toMatchObject({
        code: "ANTIBOT_BLOCKED",
        transport: "flaresolverr",
      });
      const cause = new Error("solver unavailable");
      flareSolveMock.mockRejectedValueOnce(cause);
      await expect(new SearchPeopleFreeAdapter().search(page as never, profile)).rejects.toMatchObject({
        code: "ANTIBOT_BLOCKED",
        transport: "flaresolverr",
        cause,
      });
    } finally {
      if (prevBuiltin === undefined) delete process.env.ABROGARE_BUILTIN_SOLVER;
      else process.env.ABROGARE_BUILTIN_SOLVER = prevBuiltin;
    }
  });

  it("publishes the verified compliance, search, and opt-out metadata", () => {
    const adapter = new SearchPeopleFreeAdapter();
    expect(adapter).toMatchObject({
      brokerId: "searchpeoplefree",
      brokerName: "SearchPeopleFREE",
      complianceEmail: "support@searchpeoplefree.com",
      legalEntityName: "SearchPeopleFREE",
      complianceSource: "searchpeoplefree.com/privacy-policy, verified 2026-12-15",
      method: "form",
      searchUrl: "https://www.searchpeoplefree.com/",
      optOutUrl: "https://www.searchpeoplefree.com/opt-out",
      requiredFields: ["firstName", "lastName", "emails"],
      searchFields: ["firstName", "lastName", "addresses"],
      searchCapability: "working",
      optOutCapability: "manual_email",
    });
  });
});

describe("SearchPeopleFREE Spec 002: rate limits, navigation errors, and fail-closed opt-out", () => {
  beforeEach(() => {
    flareSolveMock.mockReset();
    delete process.env.FLARESOLVERR_URL;
  });

  afterEach(() => {
    delete process.env.FLARESOLVERR_URL;
  });

  it("AC-5 throws WAF_RATE_LIMITED for HTTP 429 immediately without calling FlareSolverr", async () => {
    process.env.FLARESOLVERR_URL = "http://solver.example";
    const page = fakePage({ status: 429, html: "<html>Too many requests</html>" });
    await expect(new SearchPeopleFreeAdapter().search(page as never, profile)).rejects.toMatchObject({
      code: "WAF_RATE_LIMITED",
      transport: "playwright",
    });
    expect(flareSolveMock).not.toHaveBeenCalled();
  });

  it("AC-5 throws WAF_RATE_LIMITED for explicit rate-limit text without calling FlareSolverr and fails closed on 5xx/blank DOM", async () => {
    process.env.FLARESOLVERR_URL = "http://127.0.0.1:8191";
    const page = fakePage({ status: 200, html: "<html>Rate limit exceeded. Try again later.</html>" });
    await expect(new SearchPeopleFreeAdapter().search(page as never, profile)).rejects.toMatchObject({
      code: "WAF_RATE_LIMITED",
    });
    expect(flareSolveMock).not.toHaveBeenCalled();

    await expect(
      new SearchPeopleFreeAdapter().search(fakePage({ status: 502, html: "<html>Bad Gateway</html>" }) as never, profile),
    ).rejects.toMatchObject({ code: "SEARCH_FAILED" });
    await expect(
      new SearchPeopleFreeAdapter().search(fakePage({ status: 200, html: "<html><body></body></html>" }) as never, profile),
    ).rejects.toMatchObject({ code: "UNVERIFIED_RESULT_DOM" });
  });

  it("preserves navigation error cause while keeping search URLs out of SearchBlockedError.message", async () => {
    const cause = new Error("page.goto: net::ERR_FAILED at https://www.searchpeoplefree.com/find/jane-doe/tx/austin");
    const page = fakePage({ gotoError: cause });
    let caught: unknown;
    try {
      await new SearchPeopleFreeAdapter().search(page as never, profile);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({
      name: "SearchBlockedError",
      code: "SEARCH_FAILED",
      cause,
    });
    expect((caught as Error).message).not.toContain("jane-doe");
    expect((caught as Error).message).not.toContain("austin");
  });

  it("omits cards with untrusted off-origin profile links", () => {
    const html = `<html><body><article><h2><a href="https://evil.example/find/jane-doe/abc">Jane Doe</a></h2></article></body></html>`;
    expect(parseSearchPeopleFreeResults(html)).toEqual([]);
  });

  it("AC-5 returns requires_manual_verification from optOut with zero PII in evidence", async () => {
    const result = await new SearchPeopleFreeAdapter().optOut(null as never, profile);
    expect(result.status).toBe("requires_manual_verification");
    expect(result.evidence).toEqual({ reason: expect.any(String) });
    expect(JSON.stringify(result.evidence)).not.toContain("Jane");
    expect(JSON.stringify(result.evidence)).not.toContain("Doe");
    expect(JSON.stringify(result.evidence)).not.toContain("example.com");
    expect(JSON.stringify(result.evidence)).not.toContain("Austin");
  });
});
