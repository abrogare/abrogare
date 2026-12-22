import { describe, it, expect, vi } from "vitest";
import {
  buildTruthFinderSearchUrl,
  parseTruthFinderResults,
  TruthFinderAdapter,
} from "./truthfinder.js";

const syntheticHtml = `
  <article class="rg-result-card" data-report-id="synthetic-001" data-age="40s">
    <a class="rg-result-card__name-link" href="/people-search/jane-doe/?city=Austin&state=TX">Jane Doe (Austin, TX)</a>
    <a class="rg-result-card__cta" href="/people-search/jane-doe/?pid=synthetic-001&city=Austin&state=TX">View</a>
    <div class="rg-result-card__info-line--relatives"><span class="rg-result-card__info-line-text">Alex Doe, Jane Doe, Alex Doe</span></div>
  </article>
  <article class="rg-result-card" id="synthetic-card-2">
    <h3 class="rg-result-card__name">John Smith (Springfield, IL)</h3>
    <div class="rg-result-card__age-badge-value">42</div>
    <div class="rg-result-card__loc-text">Springfield</div><a class="rg-dir-link">IL</a>
    <div class="rg-result-card__info-line--relatives"><span class="rg-result-card__info-line-text">Taylor Smith</span></div>
  </article>
`;

describe("TruthFinder Spec 002 AC-3: search URL, request disclosure, result parsing, and compliance metadata", () => {
  it("builds canonical name-plus-state and name-only URLs without transmitting extra PII", () => {
    expect(
      buildTruthFinderSearchUrl({
        firstName: "Jane",
        lastName: "Doe",
        addresses: [{ street: "Private Street", city: "Austin", state: "Texas", zip: "00000", country: "US" }],
      }),
    ).toBe("https://www.truthfinder.com/people-search/jane-doe/tx/");
    expect(buildTruthFinderSearchUrl({ firstName: "Jane", lastName: "Doe" })).toBe(
      "https://www.truthfinder.com/people-search/jane-doe/",
    );
    expect(
      buildTruthFinderSearchUrl({ firstName: "Jane", lastName: "Doe", addresses: [{ street: "", city: "", state: "TX", zip: "", country: "US" }] }),
    ).not.toContain("Private");
  });

  it("describes only name and optional state values in the Playwright search request", () => {
    const adapter = new TruthFinderAdapter();
    const description = adapter.describeSearchRequest({
      firstName: "Jane",
      lastName: "Doe",
      dateOfBirth: "1980-01-01",
      emails: ["jane@example.com"],
      phones: ["555-0101"],
      addresses: [{ street: "Private Street", city: "Austin", state: "TX", zip: "00000", country: "US" }],
    });
    expect(description).toEqual({
      targetUrl: "https://www.truthfinder.com/people-search/jane-doe/tx/",
      transport: "playwright",
      fieldsSent: ["firstName", "lastName", "addresses"],
      valuesSent: { firstName: "Jane", lastName: "Doe", state: "TX" },
    });
    expect(JSON.stringify(description)).not.toMatch(/Private Street|Austin|00000|1980|jane@example\.com|555-0101/);
  });

  it("parses verified cards and leaves broker-unreported candidate fields absent", () => {
    expect(parseTruthFinderResults(syntheticHtml)).toEqual([
      {
        candidateId: "synthetic-001",
        profileUrl: "https://www.truthfinder.com/people-search/jane-doe/?pid=synthetic-001&city=Austin&state=TX",
        observedName: "Jane Doe",
        observedAgeRange: "40s",
        observedCity: "Austin",
        observedState: "TX",
        observedRelatives: ["Alex Doe"],
      },
      {
        candidateId: "synthetic-card-2",
        observedName: "John Smith",
        observedAgeRange: "42",
        observedCity: "Springfield",
        observedState: "IL",
        observedRelatives: ["Taylor Smith"],
      },
    ]);
    expect(parseTruthFinderResults("<html><body>No directory cards</body></html>")).toEqual([]);
    const untrusted = parseTruthFinderResults(
      `<article class="rg-result-card" data-report-id="r1"><a class="rg-result-card__name-link" href="https://evil.example/search/?city=Austin&state=constructor">Jane Doe</a></article>`,
    );
    expect(untrusted[0]).not.toHaveProperty("profileUrl");
    expect(untrusted[0]?.observedState).toBeUndefined();
  });

  it("treats a genuine HTTP 404 directory miss as no results", async () => {
    const adapter = new TruthFinderAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 404 })),
      waitForTimeout: vi.fn(async () => {}),
      content: vi.fn(async () => "<html><title>404 Error</title><body>404 Error</body></html>"),
      locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
    };
    await expect(adapter.search(page as never, { firstName: "Jane", lastName: "Doe" })).resolves.toEqual([]);
  });

  it("exposes verified compliance metadata and PeopleConnect sharedPortalFamily", () => {
    const adapter = new TruthFinderAdapter();
    expect(adapter).toMatchObject({
      brokerId: "truthfinder",
      brokerName: "TruthFinder",
      complianceEmail: "privacy@truthfinder.com",
      legalEntityName: "TruthFinder, LLC",
      complianceSource: "truthfinder.com/privacy-policy/, verified 2026-12-15",
      method: "form",
      searchUrl: "https://www.truthfinder.com/people-search/",
      optOutUrl: "https://suppression.peopleconnect.us/login",
      requiredFields: [],
      searchFields: ["firstName", "lastName", "addresses"],
      searchCapability: "working",
      searchCapabilityReason: "Live Playwright people-search directory (name + state) on www.truthfinder.com.",
      optOutCapability: "manual_account",
      optOutCapabilityReason: "PeopleConnect Suppression Center requires signing in with your own account at suppression.peopleconnect.us/login, or use the match-gated compliance email workflow (privacy@truthfinder.com).",
    });
    expect(adapter.sharedPortalFamily).toEqual({
      portalName: "PeopleConnect Suppression Center",
      portalUrl: "https://suppression.peopleconnect.us/",
      relatedBrands: ["Intelius", "InstantCheckmate", "TruthFinder", "ZabaSearch", "US Search"],
      exclusions: ["Classmates.com"],
    });
  });
});

describe("TruthFinder Spec 002: search blockers, navigation causes, and fail-closed opt-out", () => {
  const profile = { firstName: "Jane", lastName: "Doe" };
  const makePage = (status: number, html: string) => ({
    goto: vi.fn(async () => ({ status: () => status })),
    waitForTimeout: vi.fn(async () => {}),
    content: vi.fn(async () => html),
    locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
  });

  it("AC-5 throws WAF_RATE_LIMITED for HTTP 429 or explicit rate-limit text", async () => {
    const adapter = new TruthFinderAdapter();
    await expect(adapter.search(makePage(429, "<html></html>") as never, profile)).rejects.toMatchObject({
      name: "SearchBlockedError",
      code: "WAF_RATE_LIMITED",
    });
    await expect(
      adapter.search(makePage(200, "<html><body>Too many requests</body></html>") as never, profile),
    ).rejects.toMatchObject({ name: "SearchBlockedError", code: "WAF_RATE_LIMITED" });
  });

  it("AC-5 throws ANTIBOT_BLOCKED for HTTP 403 or a page anti-bot marker", async () => {
    const adapter = new TruthFinderAdapter();
    await expect(adapter.search(makePage(403, "<html></html>") as never, profile)).rejects.toMatchObject({
      name: "SearchBlockedError",
      code: "ANTIBOT_BLOCKED",
    });
    await expect(
      adapter.search(makePage(200, "<html><body>cf-turnstile</body></html>") as never, profile),
    ).rejects.toMatchObject({ name: "SearchBlockedError", code: "ANTIBOT_BLOCKED" });
  });

  it("preserves a navigation error as SearchBlockedError.cause", async () => {
    const adapter = new TruthFinderAdapter();
    const navigationError = new Error("synthetic navigation failure");
    const page = { goto: vi.fn(async () => { throw navigationError; }) };
    await expect(adapter.search(page as never, profile)).rejects.toMatchObject({
      name: "SearchBlockedError",
      code: "SEARCH_FAILED",
      cause: navigationError,
    });
  });

  it("AC-3 returns parsed cards and clean HTTP 404 empty results despite passive reCAPTCHA markers", async () => {
    const adapter = new TruthFinderAdapter();
    const populatedHtml = `<html><body>${syntheticHtml}<div class="g-recaptcha"></div></body></html>`;
    const populated = await adapter.search(makePage(200, populatedHtml) as never, profile);
    expect(populated).toHaveLength(2);

    const empty404Html =
      '<html><head><title>404 Error</title></head><body>Not found<div class="g-recaptcha"></div></body></html>';
    await expect(adapter.search(makePage(404, empty404Html) as never, profile)).resolves.toEqual([]);
  });

  it("AC-5 fails closed on HTTP 5xx/blank DOM/404 interstitial and redacts URLs from navigation errors", async () => {
    const adapter = new TruthFinderAdapter();
    await expect(adapter.search(makePage(500, "<html>Server Error</html>") as never, profile))
      .rejects.toMatchObject({ code: "SEARCH_FAILED" });
    await expect(adapter.search(makePage(200, "<html><body></body></html>") as never, profile))
      .rejects.toMatchObject({ code: "UNVERIFIED_RESULT_DOM" });
    await expect(adapter.search(makePage(404, "<html><title>Just a moment...</title><body>cf-turnstile</body></html>") as never, profile))
      .rejects.toMatchObject({ code: "ANTIBOT_BLOCKED" });

    const navErr = new Error("page.goto: timeout at https://www.truthfinder.com/people-search/jane-doe/tx/");
    let caught: unknown;
    try {
      await adapter.search({
        goto: vi.fn(async () => {
          throw navErr;
        }),
        waitForTimeout: vi.fn(async () => {}),
        content: vi.fn(async () => ""),
        locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
      } as never, profile);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: "SEARCH_FAILED", cause: navErr });
    expect((caught as Error).message).not.toContain("jane-doe");
  });

  it("AC-5 fails closed on opt-out with requires_manual_verification and zero PII in evidence", async () => {
    const adapter = new TruthFinderAdapter();
    const result = await adapter.optOut(null as never, {
      firstName: "Jane",
      lastName: "Doe",
      emails: ["jane@example.com"],
      addresses: [{ street: "Private Street", city: "Austin", state: "TX", zip: "00000", country: "US" }],
    });
    expect(result.status).toBe("requires_manual_verification");
    expect(result.broker).toBe("truthfinder");
    expect(JSON.stringify(result.evidence)).not.toMatch(/Jane|Doe|jane@example\.com|Private Street|Austin|00000/);
  });
});
