import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPeopleFindersSearchUrl,
  parsePeopleFindersResults,
  PeopleFindersAdapter,
} from "./peoplefinders.js";

const RECORD_HTML = `
<html><body>
  <a class="record automation-results-row"
     href="/products/name?firstName=jane&lastName=doe&city=springfield&state=il&id=G-1234567"
     data-instance="instance-123" data-age="42" data-first-name="Jane"
     data-middle-name="Q" data-last-name="Doe">
    <h4 class="record__title">Jane Q Doe, 42</h4>
    <div class="record__data_mobile">
      <div class="text-muted">Related to</div>
      <ul class="comma-separated"><li>Alex Doe</li><li>Jane Q Doe</li></ul>
      <div class="text-muted">Lived in</div>
      <ul class="comma-separated"><li>Springfield, IL</li><li>Austin, TX</li></ul>
      <div class="text-muted">AKAs</div>
      <ul class="comma-separated"><li>Jane Q Doe</li><li>Janie Doe</li></ul>
    </div>
    <div class="d-lg-block">
      <div class="text-muted">Related to</div>
      <ul class="clean-list"><li>Alex Doe</li><li>Jane Q Doe</li></ul>
      <div class="text-muted">Lived in</div>
      <ul class="clean-list"><li>Springfield, IL</li><li>Austin, TX</li></ul>
      <div class="text-muted">Also Known As</div>
      <ul class="clean-list"><li>Janie Doe</li></ul>
    </div>
  </a>
</body></html>`;

function mockPage(pages: Array<{ status?: number; html?: string; error?: Error }>) {
  let current = 0;
  const goto = vi.fn(async () => {
    const next = pages[current];
    current += 1;
    if (next?.error) throw next.error;
    return { status: () => next?.status ?? 200 };
  });
  const content = vi.fn(async () => pages[Math.max(0, current - 1)]?.html ?? "");
  const locator = vi.fn(() => ({ count: vi.fn(async () => 0) }));
  const waitForTimeout = vi.fn(async () => {});
  return { goto, content, locator, waitForTimeout };
}

const profile = {
  firstName: "Jane",
  lastName: "Doe",
  emails: ["jane@example.com"],
  addresses: [{ street: "123 Example Lane", city: "Springfield", state: "Illinois", zip: "12345", country: "US" }],
};

afterEach(() => vi.restoreAllMocks());

describe("PeopleFinders Spec 002 AC-1: search URL disclosure and result parsing", () => {
  it("AC-1 builds canonical city+state, state-only, and name-only URLs without transmitting extra PII", () => {
    expect(buildPeopleFindersSearchUrl(profile)).toBe("https://www.peoplefinders.com/people/jane-doe/il/springfield");
    expect(buildPeopleFindersSearchUrl({ firstName: "Jane", lastName: "Doe", addresses: [{ street: "123 Example Lane", city: "", state: "TX", zip: "12345", country: "US" }] })).toBe("https://www.peoplefinders.com/people/jane-doe/tx");
    expect(buildPeopleFindersSearchUrl({ firstName: "Jane", lastName: "Doe" })).toBe("https://www.peoplefinders.com/people/jane-doe");
  });

  it("AC-1 describes only name and optional city/state values, never other profile fields", () => {
    const adapter = new PeopleFindersAdapter();
    expect(adapter.describeSearchRequest(profile)).toEqual({
      targetUrl: "https://www.peoplefinders.com/people/jane-doe/il/springfield",
      transport: "playwright",
      fieldsSent: ["firstName", "lastName", "addresses"],
      valuesSent: { firstName: "Jane", lastName: "Doe", state: "IL", city: "Springfield" },
    });
    expect(JSON.stringify(adapter.describeSearchRequest(profile))).not.toMatch(/Example Lane|12345|jane@example.com/);
  });

  it("AC-1 exposes verified compliance metadata and required search/opt-out capabilities", () => {
    const adapter = new PeopleFindersAdapter();
    expect(adapter).toMatchObject({
      brokerId: "peoplefinders",
      brokerName: "PeopleFinders",
      complianceEmail: "customercare@peoplefinders.com",
      legalEntityName: "PeopleFinders, LLC",
      complianceSource: "peoplefinders.com/about/privacy, verified 2026-12-15",
      method: "form",
      searchUrl: "https://www.peoplefinders.com/",
      optOutUrl: "https://www.peoplefinders.com/do-not-sell",
      requiredFields: ["firstName", "lastName", "emails"],
      searchFields: ["firstName", "lastName", "addresses"],
      searchCapability: "working",
      searchCapabilityReason: "Live Playwright name + city/state search on www.peoplefinders.com.",
      optOutCapability: "manual_email",
      optOutCapabilityReason: "Use the match-gated compliance email workflow (customercare@peoplefinders.com) or manual opt-out at peoplefinders.com/do-not-sell.",
    });
  });

  it("AC-1 parses records, deduplicates mobile/desktop lists, and leaves absent fields unset", () => {
    const results = parsePeopleFindersResults(RECORD_HTML);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      candidateId: "G-1234567",
      profileUrl: "https://www.peoplefinders.com/products/name?firstName=jane&lastName=doe&city=springfield&state=il&id=G-1234567",
      observedName: "Jane Q Doe",
      observedAgeRange: "42",
      observedCity: "Springfield",
      observedState: "IL",
      observedRelatives: ["Alex Doe"],
      extra: { priorAddresses: "Springfield, IL; Austin, TX", aliases: "Jane Q Doe; Janie Doe" },
    });
    expect(results[0]).not.toHaveProperty("observedPhones");
    expect(results[0]).not.toHaveProperty("observedEmails");
    expect(parsePeopleFindersResults("<html><body>No matches</body></html>")).toEqual([]);
  });

  it("AC-1 uses only observed fallback fields and synthesizes no missing name, age, or location", () => {
    const html = `<a class="record" href="/products/name?city=austin&state=tx"><h4 class="record__title">Jane Doe, 30+</h4><div class="text-muted">Lived in</div><ul class="comma-separated"><li>Austin, TX</li></ul></a>`;
    expect(parsePeopleFindersResults(html)[0]).toMatchObject({
      candidateId: "https://www.peoplefinders.com/products/name?city=austin&state=tx",
      observedName: "Jane Doe",
      observedAgeRange: "30+",
      observedCity: "Austin",
      observedState: "TX",
    });
    const minimalCard = parsePeopleFindersResults(`<a class="record"></a>`)[0];
    expect(minimalCard).toMatchObject({ candidateId: "peoplefinders-0" });
    expect(minimalCard).not.toHaveProperty("profileUrl");
    expect(minimalCard).not.toHaveProperty("observedName");

    // Untrusted external/javascript hrefs are omitted, never echoed back to the UI.
    const unsafe = parsePeopleFindersResults(
      `<a class="record" href="https://evil.example/phish"><h4 class="record__title">Jane Doe</h4></a>` +
        `<a class="record" href="javascript:alert(1)"><h4 class="record__title">John Smith</h4></a>`,
    );
    expect(unsafe[0]).not.toHaveProperty("profileUrl");
    expect(unsafe[1]).not.toHaveProperty("profileUrl");
    expect(buildPeopleFindersSearchUrl({ firstName: "Jane", lastName: "Doe", addresses: [{ street: "", city: "", state: "constructor", zip: "", country: "US" }] }))
      .toBe("https://www.peoplefinders.com/people/jane-doe");
  });

  it("AC-1 retries with jittered state-only URL only when city+state returns a verified empty page", async () => {
    const adapter = new PeopleFindersAdapter();
    const page = mockPage([
      { status: 200, html: "<html><body><h1>We're Sorry.</h1></body></html>" },
      { status: 200, html: RECORD_HTML },
    ]);
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const found = await adapter.search(page as never, profile);
    expect(found).toHaveLength(1);
    expect(page.goto).toHaveBeenNthCalledWith(1, "https://www.peoplefinders.com/people/jane-doe/il/springfield", { waitUntil: "domcontentloaded", timeout: 25000 });
    expect(page.goto).toHaveBeenNthCalledWith(2, "https://www.peoplefinders.com/people/jane-doe/il", { waitUntil: "domcontentloaded", timeout: 25000 });
    expect(page.waitForTimeout).toHaveBeenCalledWith(3000);
  });

  it("AC-1 does not perform state-only fallback when the city search has records", async () => {
    const adapter = new PeopleFindersAdapter();
    const page = mockPage([{ status: 200, html: RECORD_HTML }]);
    expect(await adapter.search(page as never, profile)).toHaveLength(1);
    expect(page.goto).toHaveBeenCalledTimes(1);
  });
});

describe("PeopleFinders Spec 002 AC-5: fail-closed search and opt-out behavior", () => {
  it.each([
    [429, "<html><body>Unavailable</body></html>"],
    [200, "<html><body>Too many requests. Please try again later.</body></html>"],
  ])("AC-5 maps HTTP %i or explicit rate-limit text to WAF_RATE_LIMITED", async (status, html) => {
    const adapter = new PeopleFindersAdapter();
    const page = mockPage([{ status, html }]);
    await expect(adapter.search(page as never, profile)).rejects.toMatchObject({ name: "SearchBlockedError", code: "WAF_RATE_LIMITED" });
  });

  it("AC-5 maps HTTP 403 to ANTIBOT_BLOCKED", async () => {
    const adapter = new PeopleFindersAdapter();
    await expect(adapter.search(mockPage([{ status: 403, html: "Blocked" }]) as never, profile)).rejects.toMatchObject({ name: "SearchBlockedError", code: "ANTIBOT_BLOCKED" });
  });

  it("AC-5 maps an anti-bot marker on the page to ANTIBOT_BLOCKED", async () => {
    const adapter = new PeopleFindersAdapter();
    const page = mockPage([{ status: 200, html: "<html><body><div class='cf-turnstile'></div></body></html>" }]);
    page.locator.mockImplementation(() => ({ count: vi.fn(async () => 1) }));
    await expect(adapter.search(page as never, profile)).rejects.toMatchObject({ name: "SearchBlockedError", code: "ANTIBOT_BLOCKED" });
  });

  it("AC-5 wraps navigation errors as SEARCH_FAILED and preserves the cause", async () => {
    const adapter = new PeopleFindersAdapter();
    const navigationError = new Error("navigation interrupted");
    const page = mockPage([{ error: navigationError }]);
    await expect(adapter.search(page as never, profile)).rejects.toMatchObject({
      name: "SearchBlockedError",
      code: "SEARCH_FAILED",
      cause: navigationError,
    });
  });

  it("AC-1 parses Bootstrap column-wrapped Related to, Lived in, and AKAs lists", () => {
    const wrappedHtml = `
      <html><body>
        <a class="record automation-results-row"
           href="/products/name?firstName=jane&lastName=doe&city=austin&state=tx&id=G-999"
           data-age="38" data-first-name="Jane" data-last-name="Doe">
          <div class="record__data record__data_mobile d-lg-none">
            <div class="row">
              <div class="col-sm-3 col-4"><span class="text-muted">Lived in</span></div>
              <div class="col-sm-9 col-8"><ul class="comma-separated"><li class="text-dark">Austin, TX</li><li class="text-dark">Dallas, TX</li></ul></div>
              <div class="col-sm-3 col-4"><span class="text-muted">Related to</span></div>
              <div class="col-sm-9 col-8"><ul class="comma-separated"><li class="text-dark">Alex Doe</li><li class="text-dark">Sam Doe</li></ul></div>
              <div class="col-sm-3 col-4"><span class="text-muted">AKAs</span></div>
              <div class="col-sm-9 col-8"><ul class="comma-separated"><li class="text-dark">Janie Doe</li></ul></div>
            </div>
          </div>
        </a>
      </body></html>`;
    const [candidate] = parsePeopleFindersResults(wrappedHtml);
    expect(candidate?.observedRelatives).toEqual(["Alex Doe", "Sam Doe"]);
    expect(candidate?.extra).toEqual({
      priorAddresses: "Austin, TX; Dallas, TX",
      aliases: "Janie Doe",
    });
  });

  it("AC-1 returns parsed records and clean We're Sorry empty state even with passive reCAPTCHA markers", async () => {
    const waitForSelector = vi.fn(async () => ({}));
    const populatedHtml = RECORD_HTML.replace("</body>", '<div class="g-recaptcha"></div></body>');
    const pageWithCards = {
      ...mockPage([{ status: 200, html: populatedHtml }]),
      waitForSelector,
    };
    const adapter = new PeopleFindersAdapter();

    const populated = await adapter.search(pageWithCards as never, profile);
    expect(waitForSelector).toHaveBeenCalledWith("a.record", { timeout: 6000 });
    expect(populated).toHaveLength(1);
    expect(populated[0]?.candidateId).toBe("G-1234567");

    const emptyHtml =
      '<html><head><title>Search for Jane Doe</title></head><body><h1>We\'re Sorry.</h1><p>We could not find any matching records.</p><div class="g-recaptcha"></div></body></html>';
    const emptyPage = mockPage([
      { status: 200, html: emptyHtml },
      { status: 200, html: emptyHtml },
    ]);
    await expect(adapter.search(emptyPage as never, profile)).resolves.toEqual([]);
  });

  it("AC-5 fails closed on HTTP 5xx/blank DOM and redacts search URLs from navigation error messages", async () => {
    const adapter = new PeopleFindersAdapter();
    await expect(adapter.search(mockPage([{ status: 503, html: "<html><body>Upstream down</body></html>" }]) as never, profile))
      .rejects.toMatchObject({ code: "SEARCH_FAILED" });
    await expect(adapter.search(mockPage([{ status: 200, html: "<html><body></body></html>" }]) as never, profile))
      .rejects.toMatchObject({ code: "UNVERIFIED_RESULT_DOM" });

    const navErr = new Error("page.goto: net::ERR_FAILED at https://www.peoplefinders.com/people/jane-doe/il/springfield");
    const failingPage = {
      goto: vi.fn(async () => {
        throw navErr;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      content: vi.fn(async () => ""),
      locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
    };
    let caught: unknown;
    try {
      await adapter.search(failingPage as never, profile);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: "SEARCH_FAILED", cause: navErr });
    expect((caught as Error).message).not.toContain("jane-doe");
    expect((caught as Error).message).not.toContain("springfield");
  });

  it("AC-5 optOut fails closed for manual verification with zero PII in evidence", async () => {
    const adapter = new PeopleFindersAdapter();
    const result = await adapter.optOut({} as never, profile);
    expect(result.status).toBe("requires_manual_verification");
    expect(result.broker).toBe("peoplefinders");
    expect(result.evidence).toEqual({
      reason: "Use the match-gated compliance email workflow or manual opt-out page; no removal request was submitted.",
    });
    expect(JSON.stringify(result.evidence)).not.toMatch(/Jane|Doe|jane@example.com|Springfield|Example Lane|12345/);
  });
});
