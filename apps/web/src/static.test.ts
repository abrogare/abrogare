import { describe, it, expect } from "vitest";
import { buildServer } from "./server.js";

/**
 * TDD for static asset serving (the frontend, public/index.html + app.js +
 * app.css) via @hono/node-server/serve-static.
 *
 * SECURITY NOTE: this class of dependency has real CVE history — see
 * server.ts's module docstring for the specific advisories (Windows
 * backslash path traversal in Hono core, repeated-slash middleware bypass
 * and auth-bypass-via-inconsistent-decoding in @hono/node-server) and the
 * exact patched versions this project pins to. `npm audit` must report 0
 * vulnerabilities before this dependency is trusted (verified 2026-09-10).
 */
describe("static asset serving", () => {
  it("Spec 010 AC-4: serves index.html at the root path with Abrogare brand and tagline", async () => {
    const app = buildServer();
    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Abrogare");
    expect(html).toContain("Privacy as a Right.");
  });

  it("serves app.js with a JS content type and without raw innerHTML injection", async () => {
    const app = buildServer();
    const res = await app.request("/app.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/javascript/);
    const js = await res.text();
    expect(js).not.toContain(".innerHTML");
  });

  it("serves app.css with a CSS content type and index.html loads zero external CDN assets", async () => {
    const app = buildServer();
    const cssRes = await app.request("/app.css");
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");
    expect(await cssRes.text()).toContain("[hidden]");

    const html = await (await app.request("/")).text();
    expect(html).not.toMatch(/<(script|link)[^>]+https?:\/\//i);
  });

  it("does not allow path traversal outside the public directory", async () => {
    const app = buildServer();
    const res = await app.request("/../server.ts");
    expect(res.status).not.toBe(200);
  });

  it("api routes still take precedence over static serving (no route collision)", async () => {
    const app = buildServer();
    const res = await app.request("/api/unlock/status");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});
