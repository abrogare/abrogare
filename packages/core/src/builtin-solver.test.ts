import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  BuiltinBrowserSolver,
  BuiltinSolverError,
  buildBuiltinSolverLaunchOptions,
  findPlaywrightChromiumExecutable,
  getBuiltinSolverUnavailableReason,
  isBuiltinSolverAvailable,
  isBuiltinSolverEnabled,
  isCloudflareChallengeFrameUrl,
  parseMajorMinorVersion,
  resolveChallengePageSolver,
  resolveRecaptchaSolver,
  resolveTurnstileSolver,
  setBuiltinSolverExecutorForTesting,
  setRuntimeBuiltinSolverConfig,
  statusAfterChallenge,
  validateSolverTargetUrl,
} from "./builtin-solver.js";
import { setRuntimeFlareSolverrConfig } from "./flaresolverr.js";
import { RecaptchaSolverError, setRuntimeRecaptchaSolverConfig } from "./recaptcha-solver.js";
import { setRuntimeTurnstileSolverConfig } from "./turnstile-solver.js";

describe("isBuiltinSolverEnabled (Spec 003 AC-1)", () => {
  const originalEnv = process.env.ABROGARE_BUILTIN_SOLVER;

  beforeEach(() => {
    delete process.env.ABROGARE_BUILTIN_SOLVER;
    setRuntimeBuiltinSolverConfig(null);
  });

  afterEach(() => {
    setRuntimeBuiltinSolverConfig(null);
    if (originalEnv === undefined) delete process.env.ABROGARE_BUILTIN_SOLVER;
    else process.env.ABROGARE_BUILTIN_SOLVER = originalEnv;
  });

  it("defaults to true out of the box when unset", () => {
    expect(isBuiltinSolverEnabled({})).toBe(true);
    expect(isBuiltinSolverEnabled()).toBe(true);
  });

  it("honors explicit ABROGARE_BUILTIN_SOLVER env flags", () => {
    expect(isBuiltinSolverEnabled({ ABROGARE_BUILTIN_SOLVER: "0" })).toBe(false);
    expect(isBuiltinSolverEnabled({ ABROGARE_BUILTIN_SOLVER: "false" })).toBe(false);
    expect(isBuiltinSolverEnabled({ ABROGARE_BUILTIN_SOLVER: "OFF" })).toBe(false);
    expect(isBuiltinSolverEnabled({ ABROGARE_BUILTIN_SOLVER: "1" })).toBe(true);
    expect(isBuiltinSolverEnabled({ ABROGARE_BUILTIN_SOLVER: "true" })).toBe(true);
  });

  it("gives runtime vault override precedence over process.env and clears on null", () => {
    process.env.ABROGARE_BUILTIN_SOLVER = "1";
    setRuntimeBuiltinSolverConfig({ enabled: false });
    expect(isBuiltinSolverEnabled()).toBe(false);

    process.env.ABROGARE_BUILTIN_SOLVER = "0";
    setRuntimeBuiltinSolverConfig({ enabled: true });
    expect(isBuiltinSolverEnabled()).toBe(true);

    setRuntimeBuiltinSolverConfig(null);
    expect(isBuiltinSolverEnabled()).toBe(false);
  });
});

describe("statusAfterChallenge", () => {
  const challenge = { title: "Just a moment...", html: "<p>Checking your browser</p>" };
  const untitled = { title: "", html: "<p>Loading</p>" };
  const results = { title: "People search", html: "<p>No listings.</p>" };
  const outage = { title: "Service Unavailable", html: "<p>Try again later.</p>" };

  it.each([
    ["a solved challenge", 403, challenge, results, 200],
    ["a solved challenge without a title", 503, untitled, results, 200],
    ["an unsolved challenge", 403, challenge, challenge, 403],
    ["an outage", 503, outage, outage, 503],
    ["an outage without a title", 503, untitled, untitled, 503],
    ["a rate limit", 429, challenge, results, 429],
  ])("Spec 036 AC-1: %s with HTTP %i", (_name, status, first, last, expected) => {
    expect(statusAfterChallenge(status, first, last)).toBe(expected);
  });
});

describe("validateSolverTargetUrl (Spec 003 AC-2 SSRF boundary)", () => {
  it("accepts public https broker URLs", () => {
    expect(validateSolverTargetUrl("https://thatsthem.com/name/John-Smith/Austin-TX")).toEqual({
      ok: true,
      url: "https://thatsthem.com/name/John-Smith/Austin-TX",
    });
  });

  it("rejects non-HTTPS, credentials, localhost, RFC1918, link-local, and metadata hosts", () => {
    const rfc1918A = [10, 0, 0, 5].join(".");
    const rfc1918B = [172, 16, 0, 1].join(".");
    const rfc1918C = [192, 168, 0, 5].join(".");
    const rejected = [
      "http://thatsthem.com/name/John-Smith",
      "file:///etc/passwd",
      "https://user:pass@example.com/",
      "https://localhost:4173/",
      "https://127.0.0.1/",
      "https://[::1]/",
      `https://${rfc1918A}/`,
      `https://${rfc1918B}/`,
      `https://${rfc1918C}:4173/`,
      "https://169.254.169.254/latest/meta-data/",
      "https://0.0.0.0/",
      "not-a-url",
    ];
    for (const raw of rejected) {
      const checked = validateSolverTargetUrl(raw);
      expect(checked.ok, `expected ${raw} to be rejected`).toBe(false);
    }
  });
});

describe("BuiltinBrowserSolver (Spec 003 AC-2 mutex, fail-closed, 429 preservation)", () => {
  afterEach(() => {
    setBuiltinSolverExecutorForTesting(null);
  });

  it("rejects unsafe URLs and invalid sitekeys before invoking browser executor", async () => {
    const spy = vi.fn();
    setBuiltinSolverExecutorForTesting({
      solvePage: spy,
      solveTurnstile: spy,
    });
    const solver = new BuiltinBrowserSolver();

    await expect(solver.solve("http://127.0.0.1:4173/api/people")).rejects.toBeInstanceOf(
      BuiltinSolverError,
    );
    await expect(
      solver.solveTurnstile("bad key!", "https://thatsthem.com/name/John-Smith"),
    ).rejects.toBeInstanceOf(BuiltinSolverError);
    expect(spy).not.toHaveBeenCalled();
  });

  it("serializes concurrent solves through a single-slot mutex (maxConcurrent = 1)", async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];

    setBuiltinSolverExecutorForTesting({
      solvePage: async (url) => {
        active += 1;
        peak = Math.max(peak, active);
        order.push(`start:${new URL(url).pathname}`);
        await new Promise((r) => setTimeout(r, 25));
        order.push(`end:${new URL(url).pathname}`);
        active -= 1;
        return {
          url,
          status: 200,
          headers: {},
          response: "<html><title>Results</title><body><div class='record'>OK</div></body></html>",
          cookies: [],
          userAgent: "Mozilla/5.0",
        };
      },
      solveTurnstile: async () => ({ token: "stub-token-aaaaaaa", elapsedSeconds: 1.2 }),
    });

    const solver = new BuiltinBrowserSolver();
    const results = await Promise.all([
      solver.solve("https://thatsthem.com/a"),
      solver.solve("https://thatsthem.com/b"),
      solver.solve("https://thatsthem.com/c"),
    ]);

    expect(peak).toBe(1);
    expect(results).toHaveLength(3);
    expect(order).toEqual([
      "start:/a",
      "end:/a",
      "start:/b",
      "end:/b",
      "start:/c",
      "end:/c",
    ]);
  });

  it("preserves HTTP 429 cleanly and fails closed on unresolved Cloudflare interstitial without leaking URL path", async () => {
    setBuiltinSolverExecutorForTesting({
      solvePage: async (url) => {
        if (url.includes("/rate-limited")) {
          return {
            url,
            status: 429,
            headers: {},
            response: "<html><body>Too Many Requests</body></html>",
            cookies: [],
            userAgent: "Mozilla/5.0",
          };
        }
        return {
          url,
          status: 403,
          headers: {},
          response: "<html><head><title>Attention Required! | Cloudflare</title></head><body>Blocked</body></html>",
          cookies: [],
          userAgent: "Mozilla/5.0",
        };
      },
      solveTurnstile: async () => ({ token: "stub-token-aaaaaaa", elapsedSeconds: 1.0 }),
    });

    const solver = new BuiltinBrowserSolver();
    const rateLimited = await solver.solve("https://thatsthem.com/rate-limited");
    expect(rateLimited.status).toBe(429);

    let caught: unknown;
    try {
      await solver.solve("https://thatsthem.com/name/Secret-Person/Austin-TX");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BuiltinSolverError);
    expect((caught as Error).message).not.toContain("Secret-Person");
    expect((caught as Error).message).not.toContain("Austin-TX");
  });

  it("releases the mutex when a solve throws so subsequent solves proceed", async () => {
    let calls = 0;
    setBuiltinSolverExecutorForTesting({
      solvePage: async (url) => {
        calls += 1;
        if (calls === 1) throw new Error("transient crash");
        return {
          url,
          status: 200,
          headers: {},
          response: "<html><title>OK</title><body>Done</body></html>",
          cookies: [],
          userAgent: "Mozilla/5.0",
        };
      },
      solveTurnstile: async () => ({ token: "stub-token-aaaaaaa", elapsedSeconds: 1.0 }),
    });

    const solver = new BuiltinBrowserSolver();
    await expect(solver.solve("https://thatsthem.com/first")).rejects.toBeInstanceOf(
      BuiltinSolverError,
    );
    const second = await solver.solve("https://thatsthem.com/second");
    expect(second.status).toBe(200);
  });
});

describe("resolveChallengePageSolver & resolveTurnstileSolver (Spec 003)", () => {
  const originalBuiltin = process.env.ABROGARE_BUILTIN_SOLVER;
  const originalFs = process.env.FLARESOLVERR_URL;
  const originalTs = process.env.TURNSTILE_SOLVER_URL;

  beforeEach(() => {
    delete process.env.ABROGARE_BUILTIN_SOLVER;
    delete process.env.FLARESOLVERR_URL;
    delete process.env.TURNSTILE_SOLVER_URL;
    setRuntimeBuiltinSolverConfig(null);
    setRuntimeFlareSolverrConfig(null);
    setRuntimeTurnstileSolverConfig(null);
    setBuiltinSolverExecutorForTesting(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setRuntimeBuiltinSolverConfig(null);
    setRuntimeFlareSolverrConfig(null);
    setRuntimeTurnstileSolverConfig(null);
    setBuiltinSolverExecutorForTesting(null);
    if (originalBuiltin === undefined) delete process.env.ABROGARE_BUILTIN_SOLVER;
    else process.env.ABROGARE_BUILTIN_SOLVER = originalBuiltin;
    if (originalFs === undefined) delete process.env.FLARESOLVERR_URL;
    else process.env.FLARESOLVERR_URL = originalFs;
    if (originalTs === undefined) delete process.env.TURNSTILE_SOLVER_URL;
    else process.env.TURNSTILE_SOLVER_URL = originalTs;
  });

  it("AC-3: returns undefined when both external URL and built-in solver are disabled", () => {
    process.env.ABROGARE_BUILTIN_SOLVER = "0";
    expect(resolveChallengePageSolver()).toBeUndefined();
    expect(resolveTurnstileSolver()).toBeUndefined();
  });

  it("AC-3: returns built-in solver out of the box when no external URL is configured", async () => {
    const builtinPage = vi.fn().mockResolvedValue({
      url: "https://www.advancedbackgroundchecks.com/find/name/John-Smith",
      status: 200,
      headers: {},
      response: "<html><title>Results</title><body>cards</body></html>",
      cookies: [],
      userAgent: "Mozilla/5.0",
    });
    const builtinTurnstile = vi.fn().mockResolvedValue({
      token: "stub-builtin-aaaaaaa",
      elapsedSeconds: 2.1,
    });
    setBuiltinSolverExecutorForTesting({
      solvePage: builtinPage,
      solveTurnstile: builtinTurnstile,
    });

    const pageSolver = resolveChallengePageSolver();
    expect(pageSolver?.kind).toBe("builtin");
    const pageRes = await pageSolver!.solve(
      "https://www.advancedbackgroundchecks.com/find/name/John-Smith",
    );
    expect(pageRes.status).toBe(200);
    expect(builtinPage).toHaveBeenCalledOnce();

    const tsSolver = resolveTurnstileSolver();
    expect(tsSolver?.kind).toBe("builtin");
    const tsRes = await tsSolver!.solve("0x4AAAAAAAbcdef1234", "https://thatsthem.com/optout");
    expect(tsRes.token).toBe("stub-builtin-aaaaaaa");
    expect(builtinTurnstile).toHaveBeenCalledOnce();
  });

  it("AC-3: tries configured external FlareSolverr first and falls back to built-in when external fails", async () => {
    process.env.FLARESOLVERR_URL = "http://127.0.0.1:8191";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 500,
        ok: false,
        text: async () =>
          JSON.stringify({ status: "error", message: "Cloudflare blocked FlareSolverr" }),
      }),
    );

    const builtinPage = vi.fn().mockResolvedValue({
      url: "https://www.advancedbackgroundchecks.com/find/name/John-Smith",
      status: 200,
      headers: {},
      response: "<html><title>Results</title><body>Recovered via built-in</body></html>",
      cookies: [],
      userAgent: "Mozilla/5.0",
    });
    setBuiltinSolverExecutorForTesting({
      solvePage: builtinPage,
      solveTurnstile: async () => ({ token: "stub-token-aaaaaaa", elapsedSeconds: 1 }),
    });

    const solver = resolveChallengePageSolver();
    expect(solver?.kind).toBe("flaresolverr_with_builtin_fallback");
    const res = await solver!.solve(
      "https://www.advancedbackgroundchecks.com/find/name/John-Smith",
    );
    expect(res.response).toContain("Recovered via built-in");
    expect(builtinPage).toHaveBeenCalledOnce();
  });

  it("AC-3: uses external FlareSolverr only and does not fall back when built-in is disabled", async () => {
    process.env.FLARESOLVERR_URL = "http://127.0.0.1:8191";
    process.env.ABROGARE_BUILTIN_SOLVER = "0";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 500,
        ok: false,
        text: async () => JSON.stringify({ status: "error", message: "External failed" }),
      }),
    );

    const builtinPage = vi.fn();
    setBuiltinSolverExecutorForTesting({
      solvePage: builtinPage,
      solveTurnstile: async () => ({ token: "tok", elapsedSeconds: 1 }),
    });

    const solver = resolveChallengePageSolver();
    expect(solver?.kind).toBe("flaresolverr");
    await expect(
      solver!.solve("https://www.advancedbackgroundchecks.com/find/name/John-Smith"),
    ).rejects.toThrow(/External failed/i);
    expect(builtinPage).not.toHaveBeenCalled();
  });

  it("falls back to built-in solver when external FLARESOLVERR_URL is misconfigured/invalid (Spec 003 AC-3)", () => {
    process.env.FLARESOLVERR_URL = "https://2captcha.example.com/solve";
    const solver = resolveChallengePageSolver();
    expect(solver?.kind).toBe("builtin");
    expect(solver?.transport).toBe("playwright");
  });

  it("AC-3: does not leak target URL path or raw upstream solver message when both external and built-in fail", async () => {
    process.env.FLARESOLVERR_URL = "http://127.0.0.1:8191";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 500,
        ok: false,
        text: async () =>
          JSON.stringify({
            status: "error",
            message: "upstream echoed https://thatsthem.com/name/Avery-Exampleton/Austin-TX",
          }),
      }),
    );
    setBuiltinSolverExecutorForTesting({
      solvePage: async () => {
        throw new Error("internal Avery-Exampleton crash");
      },
      solveTurnstile: async () => ({ token: "tok", elapsedSeconds: 1 }),
    });

    const solver = resolveChallengePageSolver();
    let caught: Error | undefined;
    try {
      await solver!.solve("https://thatsthem.com/name/Avery-Exampleton/Austin-TX");
    } catch (err) {
      caught = err as Error;
    }
    expect(caught?.message).toContain("thatsthem.com");
    expect(caught?.message).not.toContain("Avery-Exampleton");
    expect(caught?.message).not.toContain("Austin-TX");
  });

  it("verifies CIS-hardened Docker Xvfb smoke test and canonical docs sync (Spec 003 AC-6, AC-7)", () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const dockerfile = readFileSync(resolve(repoRoot, "Dockerfile"), "utf8");
    const ciYml = readFileSync(resolve(repoRoot, ".github/workflows/ci.yml"), "utf8");

    expect(dockerfile).toMatch(/xvfb/i);
    expect(ciYml).toContain("withVirtualDisplay");
    expect(ciYml).toContain("patchright");
    expect(ciYml).toContain("--cap-drop=ALL");
    expect(ciYml).toContain("--read-only");

    for (const relDoc of [
      "THREAT_MODEL.md",
      "docs/FLARESOLVERR.md",
      "docs/DOCKER.md",
      "docs/BROKER_STATUS.md",
      "docs/ROADMAP.md",
    ]) {
      const content = readFileSync(resolve(repoRoot, relDoc), "utf8");
      expect(content, `${relDoc} should document patchright / built-in solver`).toMatch(
        /patchright|built-in/i,
      );
    }
  });

  it("reports built-in solver unavailable on Linux kernels older than 3.17 with glibc >= 2.36 (arc4random getrandom(2))", () => {
    expect(parseMajorMinorVersion("3.10.108")).toEqual({ major: 3, minor: 10 });
    expect(parseMajorMinorVersion("5.15.0-112-generic")).toEqual({ major: 5, minor: 15 });
    expect(parseMajorMinorVersion("2.39")).toEqual({ major: 2, minor: 39 });
    expect(parseMajorMinorVersion("not-a-version")).toBeUndefined();

    // Synology DS916+ (Linux 3.10.108) inside Ubuntu 24.04 Noble container (glibc 2.39)
    const ds916Reason = getBuiltinSolverUnavailableReason(
      { DISPLAY: ":99" },
      {
        platform: "linux",
        kernelRelease: "3.10.108",
        glibcVersion: "2.39",
        chromiumExecutable: "/ms-playwright/chromium-1200/chrome-linux/chrome",
      },
    );
    expect(ds916Reason).toMatch(/3\.10/);
    expect(ds916Reason).toMatch(/3\.17/);
    expect(ds916Reason).toMatch(/getrandom/i);
    expect(
      isBuiltinSolverAvailable(
        { DISPLAY: ":99" },
        {
          platform: "linux",
          kernelRelease: "3.10.108",
          glibcVersion: "2.39",
          chromiumExecutable: "/ms-playwright/chromium-1200/chrome-linux/chrome",
        },
      ),
    ).toBe(false);

    // Unknown glibc on Linux < 3.17 fails closed as unavailable
    expect(
      isBuiltinSolverAvailable(
        { DISPLAY: ":99" },
        {
          platform: "linux",
          kernelRelease: "3.16.85",
          glibcVersion: undefined,
          chromiumExecutable: "/ms-playwright/chromium-1200/chrome-linux/chrome",
        },
      ),
    ).toBe(false);

    // Linux 3.10 with glibc 2.35 (pre-arc4random) or modern Linux >= 3.17 with glibc 2.39 are allowed
    expect(
      isBuiltinSolverAvailable(
        { DISPLAY: ":99" },
        {
          platform: "linux",
          kernelRelease: "3.10.108",
          glibcVersion: "2.35",
          chromiumExecutable: "/ms-playwright/chromium-1200/chrome-linux/chrome",
        },
      ),
    ).toBe(true);
    expect(
      isBuiltinSolverAvailable(
        { DISPLAY: ":99" },
        {
          platform: "linux",
          kernelRelease: "3.17.0",
          glibcVersion: "2.39",
          chromiumExecutable: "/ms-playwright/chromium-1200/chrome-linux/chrome",
        },
      ),
    ).toBe(true);
    expect(
      isBuiltinSolverAvailable(
        { DISPLAY: ":99" },
        {
          platform: "linux",
          kernelRelease: "6.8.0-45-generic",
          glibcVersion: "2.39",
          chromiumExecutable: "/ms-playwright/chromium-1200/chrome-linux/chrome",
        },
      ),
    ).toBe(true);

    // Non-Linux hosts are unaffected by Linux kernel checks
    expect(
      isBuiltinSolverAvailable(
        {},
        {
          platform: "win32",
          kernelRelease: "10.0.26100",
          chromiumExecutable: "C:/ms-playwright/chromium-1200/chrome-win64/chrome.exe",
        },
      ),
    ).toBe(true);
  });

  it("auto-skips built-in solver in resolver on Linux < 3.17 + glibc >= 2.36 without needing ABROGARE_BUILTIN_SOLVER=0", () => {
    delete process.env.ABROGARE_BUILTIN_SOLVER;
    delete process.env.FLARESOLVERR_URL;
    delete process.env.TURNSTILE_SOLVER_URL;

    const legacyNasProbe = {
      platform: "linux" as const,
      kernelRelease: "3.10.108",
      glibcVersion: "2.39",
    };

    // Without external solvers, both resolvers fail closed (undefined) instead of crashing Chromium
    expect(resolveChallengePageSolver(process.env, legacyNasProbe)).toBeUndefined();
    expect(resolveTurnstileSolver(process.env, legacyNasProbe)).toBeUndefined();

    // With FlareSolverr configured, uses external FlareSolverr only (no crashing built-in fallback)
    process.env.FLARESOLVERR_URL = "http://127.0.0.1:8191";
    const solver = resolveChallengePageSolver(process.env, legacyNasProbe);
    expect(solver?.kind).toBe("flaresolverr");
  });

  it("passes ABROGARE_BUILTIN_SOLVER through compose.yml and documents Linux kernel >= 3.17 in docs/DOCKER.md", () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const compose = readFileSync(resolve(repoRoot, "compose.yml"), "utf8");
    const envExample = readFileSync(resolve(repoRoot, ".env.example"), "utf8");
    const dockerDoc = readFileSync(resolve(repoRoot, "docs/DOCKER.md"), "utf8");

    const composeMatches =
      compose.match(
        /ABROGARE_BUILTIN_SOLVER:\s*\$\{ABROGARE_BUILTIN_SOLVER:-(?:\$\{OPTOUTOS_BUILTIN_SOLVER:-\})?\}/g,
      ) ?? [];
    expect(composeMatches.length).toBeGreaterThanOrEqual(1);
    expect(envExample).toContain("ABROGARE_BUILTIN_SOLVER");
    expect(dockerDoc).toMatch(/3\.17/);
    expect(dockerDoc).toMatch(/getrandom|arc4random/i);
  });

  it("matches only exact HTTPS challenges.cloudflare.com frame hostnames", () => {
    expect(
      isCloudflareChallengeFrameUrl("https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g"),
    ).toBe(true);
    expect(
      isCloudflareChallengeFrameUrl("https://evil.example/?next=challenges.cloudflare.com"),
    ).toBe(false);
    expect(
      isCloudflareChallengeFrameUrl("https://challenges.cloudflare.com.evil.example/widget"),
    ).toBe(false);
    expect(
      isCloudflareChallengeFrameUrl("http://challenges.cloudflare.com/widget"),
    ).toBe(false);
    expect(isCloudflareChallengeFrameUrl("not-a-url")).toBe(false);
  });
});

describe("BuiltinBrowserSolver.solveRecaptcha & resolveRecaptchaSolver (Spec 012 AC-5, AC-7)", () => {
  afterEach(() => {
    setBuiltinSolverExecutorForTesting(null);
    setRuntimeRecaptchaSolverConfig(null);
  });

  it("AC-5: validates sitekey and SSRF boundary before launching reCAPTCHA browser executor", async () => {
    const spy = vi.fn();
    setBuiltinSolverExecutorForTesting({
      solvePage: spy,
      solveTurnstile: spy,
      solveRecaptcha: spy,
    });
    const solver = new BuiltinBrowserSolver();

    await expect(
      solver.solveRecaptcha("bad key!", "https://example.com/opt-out"),
    ).rejects.toBeInstanceOf(BuiltinSolverError);
    await expect(
      solver.solveRecaptcha("6LeTestSiteKey00000000000000000000000000", "http://127.0.0.1:4173/"),
    ).rejects.toBeInstanceOf(BuiltinSolverError);
    expect(spy).not.toHaveBeenCalled();
  });

  it("AC-5: returns verified token from solveRecaptcha and rejects empty tokens", async () => {
    const validKey = "6LeTestSiteKey00000000000000000000000000";
    const validToken = "03AFcWeA7-builtin-recaptcha-token-1234567890";
    setBuiltinSolverExecutorForTesting({
      solvePage: vi.fn(),
      solveTurnstile: vi.fn(),
      solveRecaptcha: vi
        .fn()
        .mockResolvedValueOnce({ token: validToken, elapsedSeconds: 9.4 })
        .mockResolvedValueOnce({ token: "short", elapsedSeconds: 1.0 }),
    });
    const solver = new BuiltinBrowserSolver();

    expect(await solver.solveRecaptcha(validKey, "https://example.com/opt-out")).toEqual({
      token: validToken,
      elapsedSeconds: 9.4,
    });
    await expect(
      solver.solveRecaptcha(validKey, "https://example.com/opt-out"),
    ).rejects.toBeInstanceOf(BuiltinSolverError);
  });

  it("AC-5: resolves built-in by default, prefers external sidecar with fallback, fails loudly on paid services, and skips on legacy Linux < 3.17", () => {
    const modernProbe = { platform: "win32" as const };
    const legacyNasProbe = {
      platform: "linux" as const,
      kernelRelease: "3.10.108",
      glibcVersion: "2.39",
    };

    expect(resolveRecaptchaSolver({}, modernProbe)?.kind).toBe("builtin");
    expect(resolveRecaptchaSolver({ ABROGARE_BUILTIN_SOLVER: "0" }, modernProbe)).toBeUndefined();
    expect(resolveRecaptchaSolver({}, legacyNasProbe)).toBeUndefined();

    expect(
      resolveRecaptchaSolver(
        { ABROGARE_RECAPTCHA_SOLVER_URL: "http://cf-solver:8000" },
        modernProbe,
      )?.kind,
    ).toBe("external_with_builtin_fallback");

    expect(
      resolveRecaptchaSolver(
        { ABROGARE_RECAPTCHA_SOLVER_URL: "http://cf-solver:8000" },
        legacyNasProbe,
      )?.kind,
    ).toBe("external");

    // Paid CAPTCHA APIs always throw loudly even when built-in solver is enabled
    expect(() =>
      resolveRecaptchaSolver(
        { ABROGARE_RECAPTCHA_SOLVER_URL: "https://api.2captcha.com" },
        modernProbe,
      ),
    ).toThrow(RecaptchaSolverError);
  });

  it("AC-7: pre-bakes SHA-256-verified ONNX model in Dockerfile and passes reCAPTCHA env vars in compose.yml", () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const dockerfile = readFileSync(resolve(repoRoot, "Dockerfile"), "utf8");
    const compose = readFileSync(resolve(repoRoot, "compose.yml"), "utf8");

    expect(dockerfile).toContain("recaptcha_cls_s.onnx");
    expect(dockerfile).toContain("164a4935030fe88cb6b7d56abe06b6572d1a85a7fcbecc4a7edeff4b166d987d");
    expect(dockerfile).toContain("sha256sum -c");
    expect(dockerfile).toContain("ABROGARE_RECAPTCHA_MODEL_PATH=/app/models/recaptcha_cls_s.onnx");
    const flaresolverrIdx = compose.indexOf("  flaresolverr:");
    expect(flaresolverrIdx).toBeGreaterThan(0);
    expect(compose.slice(0, flaresolverrIdx)).toContain("TZ: ${TZ:-UTC}");
    expect(compose).toContain("ABROGARE_RECAPTCHA_SOLVER_URL");
    expect(compose).toContain("ABROGARE_RECAPTCHA_AUTO_DOWNLOAD");
    expect(compose).toContain("internal: true");
  });
});

describe("Spec 024 silent desktop solver launch and system Chromium fallback", () => {
  it("uses silent --headless=new with a clean Chrome user-agent by default on win32 and darwin (AC-3)", () => {
    for (const platform of ["win32", "darwin"] as const) {
      const opts = buildBuiltinSolverLaunchOptions({
        platform,
        executablePath: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        displayEnv: {},
        env: {},
      });
      expect(opts.headless).toBe(false);
      expect(opts.args).toContain("--headless=new");
      const uaArg = opts.args?.find((a) => a.startsWith("--user-agent="));
      expect(uaArg).toBeDefined();
      expect(uaArg).toContain("Chrome/");
      expect(uaArg).not.toContain("HeadlessChrome");
    }
  });

  it("preserves headed launch on Linux/Xvfb and when ABROGARE_SOLVER_HEADED=1 is set on desktop (AC-4)", () => {
    const linuxOpts = buildBuiltinSolverLaunchOptions({
      platform: "linux",
      executablePath: "/usr/bin/chromium",
      displayEnv: { DISPLAY: ":99" },
      env: {},
    });
    expect(linuxOpts.headless).toBe(false);
    expect(linuxOpts.args ?? []).not.toContain("--headless=new");

    const winHeadedOpts = buildBuiltinSolverLaunchOptions({
      platform: "win32",
      executablePath: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      displayEnv: {},
      env: { ABROGARE_SOLVER_HEADED: "1" },
    });
    expect(winHeadedOpts.headless).toBe(false);
    expect(winHeadedOpts.args ?? []).not.toContain("--headless=new");
  });

  it("prefers ABROGARE_BROWSER_EXECUTABLE over PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH when both exist (AC-1)", () => {
    const abrogareBin = "C:\\ProgramData\\Abrogare\\preferred-chrome.exe";
    const pwBin = "C:\\ProgramData\\Abrogare\\pw-chrome.exe";
    expect(
      findPlaywrightChromiumExecutable(
        {
          ABROGARE_BROWSER_EXECUTABLE: abrogareBin,
          PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: pwBin,
        },
        { platform: "win32", existsFn: (p) => p === abrogareBin || p === pwBin },
      ),
    ).toBe(abrogareBin);
  });

  it("reports built-in solver available via system Chromium fallback when Playwright cache is absent (AC-5)", () => {
    const edgeBin = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const resolved = findPlaywrightChromiumExecutable(
      {
        PLAYWRIGHT_BROWSERS_PATH: "C:\\ProgramData\\Abrogare\\nonexistent-pw-cache",
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      },
      {
        platform: "win32",
        existsFn: (p) => p === edgeBin,
      },
    );
    expect(resolved).toBe(edgeBin);
    expect(
      getBuiltinSolverUnavailableReason(
        {
          PLAYWRIGHT_BROWSERS_PATH: "C:\\ProgramData\\Abrogare\\nonexistent-pw-cache",
          "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
        },
        { platform: "win32", chromiumExecutable: resolved },
      ),
    ).toBeUndefined();
    expect(
      isBuiltinSolverAvailable(
        {
          PLAYWRIGHT_BROWSERS_PATH: "C:\\ProgramData\\Abrogare\\nonexistent-pw-cache",
        },
        { platform: "win32", chromiumExecutable: resolved },
      ),
    ).toBe(true);
  });
});
