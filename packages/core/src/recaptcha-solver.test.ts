import { describe, it, expect, afterEach, vi } from "vitest";
import {
  RecaptchaSolverClient,
  RecaptchaSolverError,
  assertAllowedRecaptchaSolverUrl,
  getRecaptchaSolverClientFromEnv,
  setRuntimeRecaptchaSolverConfig,
} from "./recaptcha-solver.js";

afterEach(() => {
  setRuntimeRecaptchaSolverConfig(null);
});

describe("assertAllowedRecaptchaSolverUrl (Spec 012 AC-4 paid-API & cloud-transcription ban)", () => {
  it("accepts self-hosted internal/LAN/loopback HTTP(S) sidecar URLs", () => {
    expect(assertAllowedRecaptchaSolverUrl("http://cf-solver:8000/")).toBe("http://cf-solver:8000");
    expect(assertAllowedRecaptchaSolverUrl("http://127.0.0.1:8192")).toBe("http://127.0.0.1:8192");
    expect(assertAllowedRecaptchaSolverUrl("https://solver.home.arpa:8443/")).toBe(
      "https://solver.home.arpa:8443",
    );
  });

  it("permanently rejects paid CAPTCHA farms, hosted solver APIs, and cloud speech APIs", () => {
    const forbidden = [
      "https://api.2captcha.com",
      "https://2captcha.com/in.php",
      "https://api.anti-captcha.com",
      "https://api.capsolver.com",
      "https://api.capmonster.cloud",
      "https://api.nopecha.com",
      "https://api.deathbycaptcha.com",
      "https://publisher.scrappey.com",
      "https://rucaptcha.com",
      "https://api.wit.ai",
      "https://speech.googleapis.com",
    ];
    for (const url of forbidden) {
      expect(() => assertAllowedRecaptchaSolverUrl(url), `expected ${url} to be rejected`).toThrow(
        RecaptchaSolverError,
      );
    }
  });

  it("rejects non-HTTP schemes, empty strings, and embedded credentials", () => {
    expect(() => assertAllowedRecaptchaSolverUrl("")).toThrow(RecaptchaSolverError);
    expect(() => assertAllowedRecaptchaSolverUrl("file:///etc/passwd")).toThrow(RecaptchaSolverError);
    expect(() => assertAllowedRecaptchaSolverUrl("http://user:pass@cf-solver:8000")).toThrow(
      RecaptchaSolverError,
    );
  });
});

describe("RecaptchaSolverClient (Spec 012 AC-4 SSRF, PII redaction, & /solve contract)", () => {
  const validSitekey = "6LeTestSiteKey00000000000000000000000000";
  const validToken = "03AFcWeA7-valid-recaptcha-token-string-longer-than-20-chars";

  it("probes /health and falls back to / for availability", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const client = new RecaptchaSolverClient("http://cf-solver:8000", 45, fetchMock as unknown as typeof fetch);
    expect(await client.isAvailable()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("dispatches MIT VeyraAgent/cf-solver POST /solve payload and extracts token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ token: validToken, elapsed_seconds: 6.4 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const publicDns = vi.fn().mockResolvedValue([{ address: "93.184.216.34" }]);
    const client = new RecaptchaSolverClient(
      "http://cf-solver:8000",
      60,
      fetchMock as unknown as typeof fetch,
      publicDns,
    );
    const res = await client.solve(validSitekey, "https://example.com/opt-out?person=John+Doe", 45);
    expect(res).toEqual({ token: validToken, elapsedSeconds: 6.4 });
    expect(publicDns).toHaveBeenCalledWith("example.com");
    const [reqUrl, reqInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(reqUrl).toBe("http://cf-solver:8000/solve");
    expect(JSON.parse(String(reqInit.body))).toMatchObject({
      type: "recaptcha",
      version: "v2",
      sitekey: validSitekey,
      url: "https://example.com/opt-out?person=John+Doe",
      timeout: 45,
    });
  });

  it("rejects invalid sitekeys, private/local URLs, and DNS-rebinding targets resolving to private IPs without sending requests", async () => {
    const fetchMock = vi.fn();
    const rebindDns = vi.fn().mockResolvedValue([{ address: "127.0.0.1" }]);
    const rfc1918Sample = [10, 0, 0, 8].join(".");
    const ipv6MappedDns = vi.fn().mockResolvedValue([{ address: `::ffff:${rfc1918Sample}` }]);
    const failingDns = vi.fn().mockRejectedValue(new Error("ENOTFOUND"));

    const client = new RecaptchaSolverClient(
      "http://cf-solver:8000",
      60,
      fetchMock as unknown as typeof fetch,
      rebindDns,
    );
    await expect(client.solve("bad key!", "https://example.com/opt-out")).rejects.toThrow(
      RecaptchaSolverError,
    );
    await expect(client.solve(validSitekey, "http://127.0.0.1:4173/api/people")).rejects.toThrow(
      RecaptchaSolverError,
    );
    await expect(client.solve(validSitekey, "https://169.254.169.254/latest/meta-data")).rejects.toThrow(
      RecaptchaSolverError,
    );
    await expect(client.solve(validSitekey, "https://rebind.attacker.example/opt-out")).rejects.toThrow(
      /private\/local IP/i,
    );

    const clientV6 = new RecaptchaSolverClient(
      "http://cf-solver:8000",
      60,
      fetchMock as unknown as typeof fetch,
      ipv6MappedDns,
    );
    await expect(clientV6.solve(validSitekey, "https://v6rebind.example/opt-out")).rejects.toThrow(
      /private\/local IP/i,
    );

    const clientFail = new RecaptchaSolverClient(
      "http://cf-solver:8000",
      60,
      fetchMock as unknown as typeof fetch,
      failingDns,
    );
    await expect(clientFail.solve(validSitekey, "https://unresolvable.example/opt-out")).rejects.toThrow(
      /Failed to resolve DNS/i,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("redacts URL path and query PII from sidecar error messages", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("boom", { status: 502 }));
    const publicDns = vi.fn().mockResolvedValue([{ address: "93.184.216.34" }]);
    const client = new RecaptchaSolverClient(
      "http://cf-solver:8000",
      60,
      fetchMock as unknown as typeof fetch,
      publicDns,
    );
    let thrown: unknown;
    try {
      await client.solve(validSitekey, "https://example.com/name/Jane-Secret-Doe/Austin-TX?ssn=123");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RecaptchaSolverError);
    const msg = (thrown as Error).message;
    expect(msg).toContain("example.com");
    expect(msg).not.toContain("Jane-Secret-Doe");
    expect(msg).not.toContain("Austin-TX");
    expect(msg).not.toContain("ssn=123");
  });
});

describe("getRecaptchaSolverClientFromEnv (Spec 012 AC-4)", () => {
  it("supports ABROGARE_RECAPTCHA_SOLVER_URL with legacy OPTOUTOS_ fallback", () => {
    expect(getRecaptchaSolverClientFromEnv({})).toBeUndefined();

    const primary = getRecaptchaSolverClientFromEnv({
      ABROGARE_RECAPTCHA_SOLVER_URL: "http://cf-solver:8000",
      OPTOUTOS_RECAPTCHA_SOLVER_URL: "http://legacy:8000",
    });
    expect(primary?.getBaseUrl()).toBe("http://cf-solver:8000");

    const legacy = getRecaptchaSolverClientFromEnv({
      OPTOUTOS_RECAPTCHA_SOLVER_URL: "http://legacy:8000",
    });
    expect(legacy?.getBaseUrl()).toBe("http://legacy:8000");
  });
});
