import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  InfoTracerAdapter,
  INFOTRACER_REMOVE_DATA_URL,
  classifyInfoTracerPage,
  parseInfoTracerResults,
} from "./infotracer.js";
import { SearchBlockedError } from "./types.js";

const solveTurnstileOnPageMock = vi.hoisted(() => vi.fn());
vi.mock("../turnstile-page-helper.js", () => ({
  solveTurnstileOnPage: solveTurnstileOnPageMock,
}));

const SAMPLE_FORM_HTML = `
<html><body>
  <form id="optoutform" action="https://members.infotracer.com/removeMyData/?multiple=1" method="post">
    <input type="hidden" value="1" name="useTeel" id="useTeel">
    <input id="DataRemovalServiceModel_fname" name="DataRemovalServiceModel[fname]" type="text">
    <input id="DataRemovalServiceModel_lname" name="DataRemovalServiceModel[lname]" type="text">
    <select id="DataRemovalServiceModel_state" name="DataRemovalServiceModel[state]">
      <option value="all">Nationwide</option>
      <option value="WA">Washington</option>
    </select>
    <div class="cf-turnstile" data-sitekey="0x4AAAATESTKEY" data-callback="onRmdTurnstileOk"></div>
    <button class="form-submit-btn" type="submit" disabled>Search</button>
  </form>
</body></html>
`;

const SAMPLE_RESULTS_TABLE_HTML = `
<html><body>
  <table class="table">
    <thead><tr><th>Select</th><th>Name</th><th>Age</th><th>Location</th><th>Relatives</th></tr></thead>
    <tbody>
      <tr>
        <td><input type="checkbox" value="rec-1001"></td>
        <td>John A Smith</td>
        <td>41</td>
        <td>Seattle, WA</td>
        <td>Jane Smith, Alex Smith</td>
      </tr>
      <tr>
        <td><input type="checkbox" value="rec-1002"></td>
        <td>John B Smith</td>
        <td>58</td>
        <td>Tacoma, WA</td>
        <td></td>
      </tr>
    </tbody>
  </table>
</body></html>
`;

function makeMockPage(pages: Array<{ status?: number; background?: number; html: string }>) {
  let idx = 0;
  const url = () => INFOTRACER_REMOVE_DATA_URL;
  const request = { url, method: () => "POST", resourceType: () => "xhr", postData: () => null };
  const listeners = new Map<string, (event: unknown) => void>();
  const fill = vi.fn(async () => {});
  const selectOption = vi.fn(async () => []);
  const click = vi.fn(async () => {
    if (idx < pages.length - 1) idx++;
    const status = pages[idx]?.background;
    if (status) listeners.get("response")?.({ request: () => request, status: () => status });
  });
  return {
    url,
    on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
    off: (event: string) => listeners.delete(event),
    goto: vi.fn(async () => ({ status: () => pages[0]?.status ?? 200 })),
    evaluate: vi.fn(async () => pages[idx]?.status ?? 200),
    waitForTimeout: vi.fn(async () => {}),
    waitForNavigation: vi.fn(async () => null),
    content: vi.fn(async () => pages[idx]?.html ?? ""),
    fill,
    selectOption,
    locator: vi.fn(() => ({
      first: () => ({ click }),
      count: vi.fn(async () => 0),
      innerText: vi.fn(async () => ""),
    })),
    _fill: fill,
    _selectOption: selectOption,
    _click: click,
  };
}

describe("classifyInfoTracerPage & parseInfoTracerResults", () => {
  it("classifies rate-limit, AWS WAF, search form, and explicit zero-results pages", () => {
    expect(classifyInfoTracerPage("Too many requests!!", 403)).toBe("rate_limited");
    expect(
      classifyInfoTracerPage(
        '<html><head><script src="https://edge.sdk.awswaf.com/abc/challenge.js"></script></head><body></body></html>',
        200,
      ),
    ).toBe("aws_waf");
    expect(
      classifyInfoTracerPage(
        '<html><head><script src="https://notawswaf.com/challenge.js"></script></head><body></body></html>',
        200,
      ),
    ).toBe("results_or_unknown");
    expect(classifyInfoTracerPage(SAMPLE_FORM_HTML, 200)).toBe("search_form");
    expect(classifyInfoTracerPage("<p>No matching records found for that name.</p>", 200)).toBe("zero_results");
  });

  it("parses structured tabular records accurately", () => {
    const candidates = parseInfoTracerResults(SAMPLE_RESULTS_TABLE_HTML);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      candidateId: "rec-1001",
      observedName: "John A Smith",
      observedAgeRange: "41",
      observedCity: "Seattle",
      observedState: "WA",
      observedRelatives: ["Jane Smith", "Alex Smith"],
    });
    expect(candidates[1]).toMatchObject({
      candidateId: "rec-1002",
      observedName: "John B Smith",
      observedCity: "Tacoma",
      observedState: "WA",
    });
  });

  it("returns [] on plain HTML without record structures", () => {
    expect(parseInfoTracerResults("<html><body><h1>Maintenance</h1></body></html>")).toEqual([]);
  });
});

describe("InfoTracerAdapter.search", () => {
  const prevUrl = process.env.TURNSTILE_SOLVER_URL;
  const prevBuiltin = process.env.ABROGARE_BUILTIN_SOLVER;

  beforeEach(() => {
    solveTurnstileOnPageMock.mockReset();
    process.env.ABROGARE_BUILTIN_SOLVER = "0";
  });

  afterEach(() => {
    if (prevUrl === undefined) delete process.env.TURNSTILE_SOLVER_URL;
    else process.env.TURNSTILE_SOLVER_URL = prevUrl;
    if (prevBuiltin === undefined) delete process.env.ABROGARE_BUILTIN_SOLVER;
    else process.env.ABROGARE_BUILTIN_SOLVER = prevBuiltin;
  });

  it("enables playwright transport out of the box when built-in solver is on", () => {
    delete process.env.TURNSTILE_SOLVER_URL;
    delete process.env.ABROGARE_BUILTIN_SOLVER;
    const adapter = new InfoTracerAdapter();
    expect(adapter.describeSearchRequest({ firstName: "John", lastName: "Smith" }).transport).toBe(
      "playwright",
    );
  });

  it("fails closed with transport=none and zero PII sent when TURNSTILE_SOLVER_URL is unset", async () => {
    delete process.env.TURNSTILE_SOLVER_URL;
    const adapter = new InfoTracerAdapter();
    const page = makeMockPage([{ html: SAMPLE_FORM_HTML }]);

    expect(adapter.describeSearchRequest({ firstName: "John", lastName: "Smith" })).toEqual({
      targetUrl: INFOTRACER_REMOVE_DATA_URL,
      transport: "none",
      fieldsSent: [],
      valuesSent: {},
    });

    await expect(
      adapter.search(page as never, { firstName: "John", lastName: "Smith" }),
    ).rejects.toMatchObject({
      name: "SearchBlockedError",
      code: "TURNSTILE_CHALLENGE",
      transport: "none",
    });
    expect(page.goto).not.toHaveBeenCalled();
    expect(solveTurnstileOnPageMock).not.toHaveBeenCalled();
  });

  it("fails closed with WAF_RATE_LIMITED on HTTP 403 'Too many requests!!' before filling PII", async () => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    const adapter = new InfoTracerAdapter();
    const page = makeMockPage([{ status: 403, html: "Too many requests!!" }]);

    await expect(
      adapter.search(page as never, { firstName: "John", lastName: "Smith" }),
    ).rejects.toMatchObject({
      code: "WAF_RATE_LIMITED",
    });
    expect(page._fill).not.toHaveBeenCalled();
    expect(solveTurnstileOnPageMock).not.toHaveBeenCalled();
  });

  it("fails closed with TURNSTILE_CHALLENGE before filling PII when solver errors", async () => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    solveTurnstileOnPageMock.mockRejectedValue(new Error("solver timed out"));
    const adapter = new InfoTracerAdapter();
    const page = makeMockPage([{ status: 200, html: SAMPLE_FORM_HTML }]);

    await expect(
      adapter.search(page as never, { firstName: "John", lastName: "Smith" }),
    ).rejects.toMatchObject({
      code: "TURNSTILE_CHALLENGE",
    });
    expect(page._fill).not.toHaveBeenCalled();
  });

  it("solves Turnstile first, submits minimal PII only, and parses returned candidates", async () => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    solveTurnstileOnPageMock.mockResolvedValue({ token: "0.solved", elapsedSeconds: 6 });
    const adapter = new InfoTracerAdapter();
    const page = makeMockPage([
      { status: 200, html: SAMPLE_FORM_HTML },
      { status: 200, html: SAMPLE_RESULTS_TABLE_HTML },
    ]);

    const profile = {
      firstName: "John",
      lastName: "Smith",
      addresses: [{ street: "100 Secret St", city: "Seattle", state: "Washington", zip: "98101", country: "US" }],
    };

    const disclosure = adapter.describeSearchRequest(profile);
    expect(disclosure.transport).toBe("playwright");
    expect(disclosure.valuesSent).toEqual({ firstName: "John", lastName: "Smith", state: "WA" });

    const candidates = await adapter.search(page as never, profile);
    expect(solveTurnstileOnPageMock).toHaveBeenCalledTimes(1);
    expect(page._fill).toHaveBeenCalledWith("#DataRemovalServiceModel_fname", "John");
    expect(page._fill).toHaveBeenCalledWith("#DataRemovalServiceModel_lname", "Smith");
    expect(page._selectOption).toHaveBeenCalledWith("#DataRemovalServiceModel_state", "WA");
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.observedName).toBe("John A Smith");
  });

  it("returns [] on an explicit zero-results response", async () => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    solveTurnstileOnPageMock.mockResolvedValue({ token: "0.solved", elapsedSeconds: 5 });
    const adapter = new InfoTracerAdapter();
    const page = makeMockPage([
      { status: 200, html: SAMPLE_FORM_HTML },
      { status: 200, html: "<html><body><div class='alert'>No records found.</div></body></html>" },
    ]);

    expect(await adapter.search(page as never, { firstName: "Zqxj", lastName: "Pqrs" })).toEqual([]);
  });

  it.each([
    ["no records on a form page that came with HTTP 403", { status: 403, background: 200 }, "No records found.", 0],
    ["records although another request fails", { status: 200, background: 403 }, SAMPLE_RESULTS_TABLE_HTML, 2],
  ])("accepts %s", async (_name, answer, html, count) => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    solveTurnstileOnPageMock.mockResolvedValue({ token: "0.solved", elapsedSeconds: 5 });
    const page = makeMockPage([{ status: answer.status, html: SAMPLE_FORM_HTML }, { ...answer, html }]);
    const profile = { firstName: "John", lastName: "Smith" };
    await expect(new InfoTracerAdapter().search(page as never, profile)).resolves.toHaveLength(count);
  });

  it.each([
    ["on a new page", { status: 503 }],
    ["in the background", { status: 200, background: 503 }],
  ])("Spec 036 AC-1: does not report an empty result if the form answers with HTTP 503 %s", async (_where, answer) => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    solveTurnstileOnPageMock.mockResolvedValue({ token: "0.solved", elapsedSeconds: 5 });
    const page = makeMockPage([
      { status: 200, html: SAMPLE_FORM_HTML },
      { ...answer, html: "<html><body><div class='alert'>No records found.</div></body></html>" },
    ]);
    await expect(
      new InfoTracerAdapter().search(page as never, { firstName: "Zqxj", lastName: "Pqrs" }),
    ).rejects.toMatchObject({ code: "SEARCH_FAILED" });
  });

  it("fails closed with UNVERIFIED_RESULT_DOM on unrecognized post-submit HTML (never false no_match_found)", async () => {
    process.env.TURNSTILE_SOLVER_URL = "http://127.0.0.1:5000";
    solveTurnstileOnPageMock.mockResolvedValue({ token: "0.solved", elapsedSeconds: 5 });
    const adapter = new InfoTracerAdapter();
    const page = makeMockPage([
      { status: 200, html: SAMPLE_FORM_HTML },
      { status: 200, html: "<html><body><div class='unexpected-template'>Loading...</div></body></html>" },
    ]);

    await expect(
      adapter.search(page as never, { firstName: "John", lastName: "Smith" }),
    ).rejects.toSatisfy((err: unknown) => err instanceof SearchBlockedError && err.code === "UNVERIFIED_RESULT_DOM");
  });
});
