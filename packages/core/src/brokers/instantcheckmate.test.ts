import { describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { InstantCheckmateAdapter, buildInstantCheckmateSearchUrl, parseInstantCheckmateResults } from "./instantcheckmate.js";
import { SearchBlockedError } from "./types.js";

function makePage(options: {
  status?: number;
  html?: string;
  navigationError?: Error;
  antiBotCount?: number;
} = {}): Page {
  return {
    goto: async () => {
      if (options.navigationError) throw options.navigationError;
      return { status: () => options.status ?? 200 };
    },
    waitForTimeout: async () => undefined,
    content: async () => options.html ?? "<html><body>No matches</body></html>",
    locator: () => ({ count: async () => options.antiBotCount ?? 0 }),
  } as unknown as Page;
}

const sampleProfile = {
  firstName: "Jane",
  lastName: "Doe",
  addresses: [{ street: "123 Example Street", city: "Springfield", state: "Illinois", zip: "00000", country: "US" }],
  dateOfBirth: "1980-01-02",
  emails: ["jane@example.com"],
  phones: ["555-0100"],
};

describe("InstantCheckmate Spec 002 AC-4: minimal-PII search URL and request description", () => {
  it("builds canonical name plus optional state URLs without disclosing other profile fields", () => {
    expect(buildInstantCheckmateSearchUrl(sampleProfile)).toBe(
      "https://www.instantcheckmate.com/people/jane-doe/il/",
    );
    expect(buildInstantCheckmateSearchUrl({ firstName: "John", lastName: "Smith" })).toBe(
      "https://www.instantcheckmate.com/people/john-smith/",
    );
    expect(buildInstantCheckmateSearchUrl(sampleProfile)).not.toContain("123");
    expect(buildInstantCheckmateSearchUrl(sampleProfile)).not.toContain("example.com");
  });

  it("describes only name and optional state fields sent for AC-4", () => {
    const adapter = new InstantCheckmateAdapter();
    expect(adapter.describeSearchRequest(sampleProfile)).toEqual({
      targetUrl: "https://www.instantcheckmate.com/people/jane-doe/il/",
      transport: "playwright",
      fieldsSent: ["firstName", "lastName", "addresses"],
      valuesSent: { firstName: "Jane", lastName: "Doe", state: "IL" },
    });
    expect(adapter.describeSearchRequest({ firstName: "John", lastName: "Smith" })).toEqual({
      targetUrl: "https://www.instantcheckmate.com/people/john-smith/",
      transport: "playwright",
      fieldsSent: ["firstName", "lastName"],
      valuesSent: { firstName: "John", lastName: "Smith" },
    });
  });

  it("parses AC-4 result cards, preferring CTA query fields and omitting fields the page lacks", () => {
    const html = `<article class="rgv2-result" data-report-id="report-1" data-age=" 40 ">
      <h2 class="rgv2-rec__name">Jane Doe, Age 40+</h2>
      <a class="rgv2-rec__cta" href="/people/jane-doe/?city=Springfield&amp;state=IL&amp;age=40">View</a>
      <div class="rgv2-rec__fact"><span class="rgv2-rec__fact-label">Related to</span><span class="rgv2-rec__fact-value"><span class="rgv2-rec__rel">Alex Doe</span>, Jane Doe, Alex Doe</span></div>
      <div class="rgv2-rec__meta">Also known as J. Doe</div>
    </article>
    <article class="rgv2-result"><h2 class="rgv2-rec__name">John Smith</h2></article>`;
    expect(parseInstantCheckmateResults(html)).toEqual([
      {
        candidateId: "report-1",
        profileUrl: "https://www.instantcheckmate.com/people/jane-doe/?city=Springfield&state=IL&age=40",
        observedName: "Jane Doe",
        observedAgeRange: "40",
        observedCity: "Springfield",
        observedState: "IL",
        observedRelatives: ["Alex Doe"],
        extra: { aliases: "J. Doe" },
      },
      {
        candidateId: "instantcheckmate-1",
        observedName: "John Smith",
      },
    ]);
    // Malformed or off-origin CTA hrefs never abort parsing and are omitted.
    const malformed = parseInstantCheckmateResults(
      `<article class="rgv2-result" data-report-id="m1"><h2 class="rgv2-rec__name">Jane Doe</h2><a class="rgv2-rec__cta" href="http://[invalid">View</a></article>` +
        `<article class="rgv2-result" data-report-id="m2"><h2 class="rgv2-rec__name">Alex Doe</h2><a class="rgv2-rec__cta" href="https://evil.example/search/?state=TX">View</a></article>`,
    );
    expect(malformed).toHaveLength(2);
    expect(malformed[0]).not.toHaveProperty("profileUrl");
    expect(malformed[1]).not.toHaveProperty("profileUrl");
  });

  it("returns [] for a clean verified HTTP 404 empty-directory response under AC-4", async () => {
    const result = await new InstantCheckmateAdapter().search(makePage({ status: 404, html: "<html><body>404 Error</body></html>" }), {
      firstName: "Jane",
      lastName: "Doe",
    });
    expect(result).toEqual([]);
  });

  it("exposes verified AC-4 compliance metadata and PeopleConnect sharedPortalFamily", () => {
    const adapter = new InstantCheckmateAdapter();
    expect(adapter).toMatchObject({
      brokerId: "instantcheckmate",
      brokerName: "Instant Checkmate",
      complianceEmail: "privacy@instantcheckmate.com",
      legalEntityName: "Instant Checkmate, LLC",
      complianceSource: "instantcheckmate.com/privacy-policy/, verified 2026-12-15",
      sharedPortalFamily: {
        portalName: "PeopleConnect Suppression Center",
        portalUrl: "https://suppression.peopleconnect.us/",
        relatedBrands: ["Intelius", "InstantCheckmate", "TruthFinder", "ZabaSearch", "US Search"],
        exclusions: ["Classmates.com"],
      },
      method: "form",
      searchUrl: "https://www.instantcheckmate.com/people/",
      optOutUrl: "https://suppression.peopleconnect.us/login",
      requiredFields: [],
      searchFields: ["firstName", "lastName", "addresses"],
      searchCapability: "working",
      searchCapabilityReason: "Live Playwright people-search directory (name + state) on www.instantcheckmate.com.",
      optOutCapability: "manual_account",
    });
  });
});

describe("InstantCheckmate Spec 002: fail-closed WAF, navigation, and opt-out behavior", () => {
  it("AC-5 throws WAF_RATE_LIMITED for HTTP 429 or explicit rate-limit text", async () => {
    const adapter = new InstantCheckmateAdapter();
    await expect(adapter.search(makePage({ status: 429 }), { firstName: "Jane", lastName: "Doe" }))
      .rejects.toMatchObject({ name: "SearchBlockedError", code: "WAF_RATE_LIMITED" });
    await expect(adapter.search(makePage({ html: "<html><body>Too many requests</body></html>" }), { firstName: "Jane", lastName: "Doe" }))
      .rejects.toMatchObject({ name: "SearchBlockedError", code: "WAF_RATE_LIMITED" });
  });

  it("AC-5 throws ANTIBOT_BLOCKED for HTTP 403 or an anti-bot marker", async () => {
    const adapter = new InstantCheckmateAdapter();
    await expect(adapter.search(makePage({ status: 403 }), { firstName: "Jane", lastName: "Doe" }))
      .rejects.toMatchObject({ name: "SearchBlockedError", code: "ANTIBOT_BLOCKED" });
    await expect(adapter.search(makePage({ html: "<html><body>blocked</body></html>", antiBotCount: 1 }), { firstName: "Jane", lastName: "Doe" }))
      .rejects.toMatchObject({ name: "SearchBlockedError", code: "ANTIBOT_BLOCKED" });
  });

  it("preserves a navigation failure as the SearchBlockedError cause", async () => {
    const navigationError = new Error("synthetic navigation failure");
    await expect(new InstantCheckmateAdapter().search(makePage({ navigationError }), { firstName: "Jane", lastName: "Doe" }))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof SearchBlockedError && error.code === "SEARCH_FAILED" && error.cause === navigationError,
      );
  });

  it("AC-4 returns parsed cards and clean HTTP 404 empty results despite passive reCAPTCHA markers", async () => {
    const adapter = new InstantCheckmateAdapter();
    const cardHtml = `<html><body><article class="rgv2-result" data-report-id="icm-42" data-age="42"><h2 class="rgv2-rec__name">Jane Doe, Age 42</h2><a class="rgv2-rec__cta" href="/search/?city=Austin&state=TX&age=42">View</a></article></body></html>`;
    const populated = await adapter.search(
      makePage({ status: 200, html: cardHtml, antiBotCount: 1 }),
      { firstName: "Jane", lastName: "Doe", addresses: [{ street: "", city: "", state: "TX", zip: "", country: "US" }] },
    );
    expect(populated).toHaveLength(1);
    expect(populated[0]?.candidateId).toBe("icm-42");

    const empty404 = await adapter.search(
      makePage({ status: 404, html: "<html><head><title>404 Error</title></head><body>Not found</body></html>", antiBotCount: 1 }),
      { firstName: "Zxqjvkw", lastName: "Plmnbvc", addresses: [{ street: "", city: "", state: "TX", zip: "", country: "US" }] },
    );
    expect(empty404).toEqual([]);
  });

  it("fails closed on HTTP 5xx/blank DOM and keeps search URLs out of navigation error messages", async () => {
    const adapter = new InstantCheckmateAdapter();
    await expect(adapter.search(makePage({ status: 502, html: "<html>Bad Gateway</html>" }), { firstName: "Jane", lastName: "Doe" }))
      .rejects.toMatchObject({ code: "SEARCH_FAILED" });
    await expect(adapter.search(makePage({ status: 200, html: "<html><body></body></html>" }), { firstName: "Jane", lastName: "Doe" }))
      .rejects.toMatchObject({ code: "UNVERIFIED_RESULT_DOM" });

    const navErr = new Error("page.goto: ERR_FAILED at https://www.instantcheckmate.com/people/jane-doe/tx/");
    let caught: unknown;
    try {
      await adapter.search(makePage({ navigationError: navErr }), { firstName: "Jane", lastName: "Doe" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: "SEARCH_FAILED", cause: navErr });
    expect((caught as Error).message).not.toContain("jane-doe");
  });

  it("AC-5 fails opt-out closed with requires_manual_verification and zero profile PII in evidence", async () => {
    const result = await new InstantCheckmateAdapter().optOut(makePage(), sampleProfile);
    expect(result.status).toBe("requires_manual_verification");
    expect(result.broker).toBe("instantcheckmate");
    const evidence = JSON.stringify(result.evidence);
    for (const pii of ["Jane", "Doe", "123 Example Street", "Springfield", "1980-01-02", "jane@example.com", "555-0100"]) {
      expect(evidence).not.toContain(pii);
    }
  });
});
