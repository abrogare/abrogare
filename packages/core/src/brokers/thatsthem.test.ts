import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { setBuiltinSolverExecutorForTesting } from "../builtin-solver.js";
import {
  ThatsThemAdapter,
  buildThatsThemSearchUrl,
  detectThatsThemWafState,
  parseThatsThemResults,
} from "./thatsthem.js";

const SAMPLE_RECORD_HTML = `<!DOCTYPE html>
<html>
<head><title>John Smith in Seattle, WA | ThatsThem</title></head>
<body>
  <main>
    <div class="record">
      <div class="name"><a href="/name/John-L-Smith/Seattle-WA">John L. Smith</a></div>
      <div class="age">Age 42</div>
      <div class="location">
        <span class="street">123 Pine St</span>
        <span class="city">Seattle</span>, <span class="state">WA</span> <span class="zip">98101</span>
      </div>
      <div class="phone"><a href="/phone/206-555-0101">(206) 555-0101</a></div>
      <div class="email">john.smith@example.com</div>
      <div class="aliases">Known as: John Henry Smith • J. L. Smith</div>
    </div>
    <div class="record">
      <div class="name">John W. Smith</div>
      <div class="location">456 Oak Ave, Seattle, WA 98104</div>
    </div>
  </main>
</body>
</html>`;

describe("buildThatsThemSearchUrl", () => {
  it("builds name + city + 2-letter state URL normalizing full state names", () => {
    expect(
      buildThatsThemSearchUrl({
        firstName: "John",
        lastName: "Smith",
        addresses: [{ street: "1 Main", city: "Seattle", state: "Washington", zip: "98101", country: "US" }],
      }),
    ).toBe("https://thatsthem.com/name/John-Smith/Seattle-WA");
  });

  it("falls back to name-only URL when city or state is missing", () => {
    expect(buildThatsThemSearchUrl({ firstName: "John", lastName: "Smith" })).toBe(
      "https://thatsthem.com/name/John-Smith",
    );
  });
});

describe("parseThatsThemResults", () => {
  it("parses .record cards into structured SearchCandidate entries", () => {
    const candidates = parseThatsThemResults(SAMPLE_RECORD_HTML);
    expect(candidates).toHaveLength(2);

    expect(candidates[0]?.observedName).toBe("John L. Smith");
    expect(candidates[0]?.profileUrl).toBe("https://thatsthem.com/name/John-L-Smith/Seattle-WA");
    expect(candidates[0]?.observedAgeRange).toBe("42");
    expect(candidates[0]?.observedCity).toBe("Seattle");
    expect(candidates[0]?.observedState).toBe("WA");
    expect(candidates[0]?.observedZip).toBe("98101");
    expect(candidates[0]?.observedStreet).toBe("123 Pine St");
    expect(candidates[0]?.observedPhone).toBe("(206) 555-0101");
    expect(candidates[0]?.observedEmail).toBe("john.smith@example.com");

    expect(candidates[1]?.observedName).toBe("John W. Smith");
    expect(candidates[1]?.observedCity).toBe("Seattle");
    expect(candidates[1]?.observedState).toBe("WA");
    expect(candidates[1]?.observedZip).toBe("98104");
  });

  it("parses redesigned 2026 Tailwind .record cards with base64 x-href, Lives in, Born age, and Current Address", () => {
    const encodedHref = Buffer.from("/name/Avery-Exampleton", "utf8").toString("base64");
    const html = `
      <div class="record">
        <div>
          <h2><span x-href="${encodedHref}" role="link">Avery Exampleton</span></h2>
          <p>Known as: Avery J. Exampleton • A. Exampleton</p>
          <p>Lives in Austin, TX</p>
          <p>Born April 1984 (42 years old)</p>
        </div>
        <div>
          <h3>Current Address:</h3>
          <p>742 Evergreen Terrace Austin, TX 78701</p>
        </div>
      </div>
    `;
    const candidates = parseThatsThemResults(html);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      candidateId: "/name/Avery-Exampleton",
      profileUrl: "https://thatsthem.com/name/Avery-Exampleton",
      observedName: "Avery Exampleton",
      observedAgeRange: "42",
      observedCity: "Austin",
      observedState: "TX",
      observedZip: "78701",
      extra: { aliases: "Avery J. Exampleton • A. Exampleton" },
    });
  });

  it("returns [] for HTML without .record cards", () => {
    expect(parseThatsThemResults("<html><body>Found 0 results</body></html>")).toEqual([]);
  });
});

describe("detectThatsThemWafState", () => {
  it("distinguishes checking interstitial, turnstile challenge, rate-limit block, and normal pages", () => {
    expect(
      detectThatsThemWafState("<title>Checking your browser</title><body>Verification complete Redirecting</body>"),
    ).toBe("checking");
    expect(
      detectThatsThemWafState(
        "<title>Checking your browser</title><body>Confirm you're human <script src='/sentinel/s.js'></script></body>",
      ),
    ).toBe("turnstile");
    expect(
      detectThatsThemWafState(
        "<title>Access denied</title><body>This request was blocked due to unusual activity.</body>",
      ),
    ).toBe("rate_limited");
    expect(detectThatsThemWafState(SAMPLE_RECORD_HTML)).toBe("ok");
  });
});

describe("ThatsThemAdapter.search", () => {
  beforeEach(() => {
    delete process.env.TURNSTILE_SOLVER_URL;
  });

  afterEach(() => {
    delete process.env.TURNSTILE_SOLVER_URL;
  });

  it("returns [] when required name fields are missing", async () => {
    const adapter = new ThatsThemAdapter();
    expect(await adapter.search(null as never, { firstName: "John" })).toEqual([]);
  });

  it("navigates via Playwright and returns parsed candidates on a clean HTTP 200 response", async () => {
    const adapter = new ThatsThemAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 200 })),
      evaluate: vi.fn(async () => 200),
      waitForTimeout: vi.fn(async () => {}),
      content: vi.fn(async () => SAMPLE_RECORD_HTML),
      locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
    };

    const results = await adapter.search(page as never, {
      firstName: "John",
      lastName: "Smith",
      addresses: [{ street: "", city: "Seattle", state: "WA", zip: "", country: "US" }],
    });

    expect(page.goto).toHaveBeenCalledWith(
      "https://thatsthem.com/name/John-Smith/Seattle-WA",
      expect.any(Object),
    );
    expect(results).toHaveLength(2);
    expect(results[0]?.observedName).toBe("John L. Smith");
  });

  it("waits through a transient 'Checking your browser' redirect and parses the landed page", async () => {
    const adapter = new ThatsThemAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 200 })),
      evaluate: vi.fn(async () => 200),
      waitForTimeout: vi.fn(async () => {}),
      content: vi
        .fn()
        .mockResolvedValueOnce("<title>Checking your browser</title><body>Verification complete Redirecting</body>")
        .mockResolvedValueOnce(SAMPLE_RECORD_HTML),
      locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
    };

    const results = await adapter.search(page as never, {
      firstName: "John",
      lastName: "Smith",
      addresses: [{ street: "", city: "Seattle", state: "WA", zip: "", country: "US" }],
    });

    expect(results).toHaveLength(2);
  });

  it("Spec 036 AC-1: accepts an empty page after a challenge that answered with HTTP 503", async () => {
    const page = {
      goto: vi.fn(async () => ({ status: () => 503 })),
      evaluate: vi.fn(async () => 200),
      waitForTimeout: vi.fn(async () => {}),
      content: vi
        .fn()
        .mockResolvedValueOnce("<title>Checking your browser</title><body>Redirecting</body>")
        .mockResolvedValue("<title>Results</title><body>No records found</body>"),
      locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
    };
    await expect(
      new ThatsThemAdapter().search(page as never, { firstName: "Jordan", lastName: "Synthetic" }),
    ).resolves.toEqual([]);
  });

  it.each([
    ["accepts", "a page without records", "Found 0 results"],
    ["does not accept", "an unknown page", "We will be back soon."],
  ])("Spec 036 AC-1: %s %s from a solver as an empty result", async (verb, _page, text) => {
    vi.stubEnv("ABROGARE_BUILTIN_SOLVER", undefined);
    vi.stubEnv("TURNSTILE_SOLVER_URL", undefined);
    setBuiltinSolverExecutorForTesting({
      solvePage: async (url) => ({
        url,
        status: 200,
        headers: {},
        response: `<title>ThatsThem</title><body>${text}</body>`,
        cookies: [],
        userAgent: "Mozilla/5.0",
      }),
      solveTurnstile: async () => ({ token: "stub-token-aaaaaaa", elapsedSeconds: 1 }),
    });
    const page = {
      goto: async () => ({ status: () => 403 }),
      waitForTimeout: async () => undefined,
      content: async () => "<body>Confirm you're human<script src='/sentinel/s.js'></script></body>",
      locator: () => ({ count: async () => 0 }),
    };
    try {
      const search = new ThatsThemAdapter().search(page as never, { firstName: "Jordan", lastName: "Synthetic" });
      if (verb === "accepts") await expect(search).resolves.toEqual([]);
      else await expect(search).rejects.toMatchObject({ code: "UNVERIFIED_RESULT_DOM" });
    } finally {
      setBuiltinSolverExecutorForTesting(null);
      vi.unstubAllEnvs();
    }
  });

  it("Spec 036 AC-1: does not accept an unknown page after a browser check as an empty result", async () => {
    const page = {
      goto: async () => ({ status: () => 403 }),
      evaluate: async () => 200,
      waitForTimeout: async () => undefined,
      content: vi
        .fn()
        .mockResolvedValueOnce("<title>Checking your browser</title><body>Redirecting</body>")
        .mockResolvedValue("<title>ThatsThem</title><body>We will be back soon.</body>"),
      locator: () => ({ count: async () => 0 }),
    };
    await expect(
      new ThatsThemAdapter().search(page as never, { firstName: "Jordan", lastName: "Synthetic" }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_RESULT_DOM" });
  });

  it("fails closed with WAF_RATE_LIMITED on Access denied / unusual activity", async () => {
    const adapter = new ThatsThemAdapter();
    const page = {
      goto: vi.fn(async () => ({ status: () => 403 })),
      waitForTimeout: vi.fn(async () => {}),
      content: vi.fn(
        async () => "<title>Access denied</title><body>This request was blocked due to unusual activity.</body>",
      ),
      locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
    };

    await expect(
      adapter.search(page as never, {
        firstName: "John",
        lastName: "Smith",
        addresses: [{ street: "", city: "Seattle", state: "WA", zip: "", country: "US" }],
      }),
    ).rejects.toMatchObject({
      name: "SearchBlockedError",
      code: "WAF_RATE_LIMITED",
    });
  });

  it("fails closed with TURNSTILE_CHALLENGE when Confirm you're human appears without solver", async () => {
    const prevBuiltin = process.env.ABROGARE_BUILTIN_SOLVER;
    process.env.ABROGARE_BUILTIN_SOLVER = "0";
    try {
      const adapter = new ThatsThemAdapter();
      const page = {
        goto: vi.fn(async () => ({ status: () => 200 })),
        waitForTimeout: vi.fn(async () => {}),
        content: vi.fn(
          async () =>
            "<title>Checking your browser</title><body>Confirm you're human<script src='/sentinel/s.js'></script></body>",
        ),
        locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
      };

      await expect(
        adapter.search(page as never, {
          firstName: "John",
          lastName: "Smith",
          addresses: [{ street: "", city: "Seattle", state: "WA", zip: "", country: "US" }],
        }),
      ).rejects.toMatchObject({
        name: "SearchBlockedError",
        code: "TURNSTILE_CHALLENGE",
      });
    } finally {
      if (prevBuiltin === undefined) delete process.env.ABROGARE_BUILTIN_SOLVER;
      else process.env.ABROGARE_BUILTIN_SOLVER = prevBuiltin;
    }
  });

  it("uses built-in solver out of the box to clear Sentinel Turnstile and parse results directly (Spec 003 AC-4)", async () => {
    const prevBuiltin = process.env.ABROGARE_BUILTIN_SOLVER;
    const prevTs = process.env.TURNSTILE_SOLVER_URL;
    delete process.env.ABROGARE_BUILTIN_SOLVER;
    delete process.env.TURNSTILE_SOLVER_URL;
    const builtinPage = vi.fn(async (url: string) => ({
      url,
      status: 200,
      headers: {},
      response: `<div class="record"><div class="name"><a href="/name/John-Smith/Seattle-WA">John Smith</a></div><div class="age">42 years old</div><div class="address"><span class="street">100 Pine St</span> <span class="city">Seattle</span>, <span class="state">WA</span></div></div>`,
      cookies: [],
      userAgent: "Mozilla/5.0",
    }));
    setBuiltinSolverExecutorForTesting({
      solvePage: builtinPage,
      solveTurnstile: async () => ({ token: "stub-token-aaaaaaa", elapsedSeconds: 1 }),
    });
    try {
      const adapter = new ThatsThemAdapter();
      const page = {
        goto: vi.fn(async () => ({ status: () => 403 })),
        waitForTimeout: vi.fn(async () => {}),
        content: vi.fn(
          async () =>
            "<title>Checking your browser</title><body>Confirm you're human<script src='/sentinel/s.js'></script></body>",
        ),
        locator: vi.fn(() => ({ count: vi.fn(async () => 0) })),
      };

      const results = await adapter.search(page as never, {
        firstName: "John",
        lastName: "Smith",
        addresses: [{ street: "", city: "Seattle", state: "WA", zip: "", country: "US" }],
      });

      expect(builtinPage).toHaveBeenCalledOnce();
      expect(results).toHaveLength(1);
      expect(results[0]?.observedName).toBe("John Smith");
    } finally {
      setBuiltinSolverExecutorForTesting(null);
      if (prevBuiltin === undefined) delete process.env.ABROGARE_BUILTIN_SOLVER;
      else process.env.ABROGARE_BUILTIN_SOLVER = prevBuiltin;
      if (prevTs === undefined) delete process.env.TURNSTILE_SOLVER_URL;
      else process.env.TURNSTILE_SOLVER_URL = prevTs;
    }
  });
});
