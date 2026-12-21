import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  PRIVACY_SHIELD_MODULES,
  assertNoPiiInMcpOutput,
  findPlaywrightChromiumExecutable,
  listBrokerAdapters,
  listJurisdictions,
  loadBundledTierBCatalog,
} from "@abrogare/core";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const BUILD_SCRIPT_PATH = resolve(REPO_ROOT, "scripts/build-site.mjs");
const SITE_JS_PATH = resolve(REPO_ROOT, "site/src/assets/site.js");
const DEPLOY_WORKFLOW_PATH = resolve(REPO_ROOT, ".github/workflows/deploy-pages.yml");

function resolveE2eBrowserExecutable(): string | undefined {
  const candidates: string[] = [];
  try {
    const pwDefault = chromium.executablePath();
    if (pwDefault) candidates.push(pwDefault);
  } catch {
    // ignore
  }
  const coreChromium = findPlaywrightChromiumExecutable();
  if (coreChromium) candidates.push(coreChromium);
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    for (const root of [join(localAppData, "ms-playwright"), join(localAppData, "hermes", "tools")]) {
      if (!existsSync(root)) continue;
      const dirs = readdirSync(root)
        .filter((d) => d.startsWith("chromium-"))
        .sort()
        .reverse();
      for (const d of dirs) {
        candidates.push(join(root, d, "chrome-win64", "chrome.exe"));
        candidates.push(join(root, d, "chrome-win", "chrome.exe"));
      }
    }
  }
  candidates.push(
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  );
  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return undefined;
}

interface BuiltSiteStats {
  outputDir: string;
  tierACount: number;
  tierALiveSearchableCount: number;
  tierAComplianceEmailCount: number;
  tierBCount: number;
  totalBrokerCount: number;
  privacyShieldCount: number;
  jurisdictionCount: number;
  filesWritten: string[];
}

interface SiteBuilderModule {
  buildSite: (options?: { outputDir?: string }) => Promise<BuiltSiteStats>;
  sanitizePublicHttpsUrl: (raw: unknown) => string | null;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

function startStaticServer(rootDir: string): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolvePromise, reject) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
      const normalized = reqPath === "/" ? "/index.html" : reqPath;
      const safeRel = normalized.replace(/^\/+/, "");
      const target = resolve(rootDir, safeRel);
      if (!target.startsWith(resolve(rootDir))) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      let data: Buffer;
      try {
        data = readFileSync(target);
      } catch {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const ext = extname(target).toLowerCase();
      res.writeHead(200, { "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream" });
      res.end(data);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected server address"));
        return;
      }
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("Spec 018: abrogare.org public zero-backend static website", () => {
  let tmpOutDir = "";
  let builder: SiteBuilderModule;
  let stats: BuiltSiteStats;

  beforeAll(async () => {
    tmpOutDir = mkdtempSync(join(tmpdir(), "abrogare-site-test-"));
    builder = (await import(pathToFileURL(BUILD_SCRIPT_PATH).href)) as SiteBuilderModule;
    stats = await builder.buildSite({ outputDir: tmpOutDir });
  });

  afterAll(() => {
    if (tmpOutDir) {
      rmSync(tmpOutDir, { recursive: true, force: true });
    }
  });

  it("AC-1: generates all required static pages, assets, JSON feeds, CNAME, robots.txt, and sitemap.xml", () => {
    const requiredFiles = [
      "index.html",
      "directory.html",
      "shield.html",
      "compare.html",
      "docs.html",
      "404.html",
      "CNAME",
      "robots.txt",
      "sitemap.xml",
      ".well-known/security.txt",
      "assets/site.css",
      "assets/site.js",
      "assets/favicon.svg",
      "data/brokers.json",
      "data/privacy-shield.json",
    ];
    for (const rel of requiredFiles) {
      const fullPath = join(tmpOutDir, rel);
      expect(existsSync(fullPath), `missing generated artifact: ${rel}`).toBe(true);
      expect(statSync(fullPath).size, `empty generated artifact: ${rel}`).toBeGreaterThan(0);
    }

    expect(readFileSync(join(tmpOutDir, "CNAME"), "utf8").trim()).toBe("abrogare.org");
    const sitemap = readFileSync(join(tmpOutDir, "sitemap.xml"), "utf8");
    expect(sitemap).toContain("https://abrogare.org/");
    expect(sitemap).toContain("https://abrogare.org/directory.html");
    expect(sitemap).toContain("https://abrogare.org/shield.html");
    expect(sitemap).toContain("https://abrogare.org/compare.html");
    expect(sitemap).toContain("https://abrogare.org/docs.html");

    // RFC 9116 security.txt + OpenSSF Best Practices footer links
    const securityTxt = readFileSync(join(tmpOutDir, ".well-known/security.txt"), "utf8");
    expect(securityTxt).toContain("Contact: https://github.com/abrogare/abrogare/security/advisories/new");
    expect(securityTxt).toContain("Policy: https://github.com/abrogare/abrogare/blob/main/SECURITY.md");
    expect(securityTxt).toContain("Canonical: https://abrogare.org/.well-known/security.txt");
    expect(securityTxt).toContain("Expires: ");

    const homeHtml = readFileSync(join(tmpOutDir, "index.html"), "utf8");
    expect(homeHtml).toContain("/blob/main/CONTRIBUTING.md");
    expect(homeHtml).toContain("/blob/main/SECURITY.md");
    expect(homeHtml).toContain("/blob/main/docs/API_REFERENCE.md");
    expect(homeHtml).toContain("/issues");
    expect(homeHtml).toContain("/discussions");
    expect(homeHtml).toContain("/blob/main/LICENSE");
  });

  it("AC-2: derives broker directory and Privacy Shield counts directly from @abrogare/core", () => {
    const adapters = listBrokerAdapters();
    const tierB = loadBundledTierBCatalog();
    const jurisdictions = listJurisdictions();

    expect(stats.tierACount).toBe(adapters.length);
    expect(stats.tierALiveSearchableCount).toBeGreaterThanOrEqual(20);
    expect(stats.tierBCount).toBe(tierB.entries.length);
    expect(stats.totalBrokerCount).toBe(adapters.length + tierB.entries.length);
    expect(stats.privacyShieldCount).toBe(PRIVACY_SHIELD_MODULES.length);
    expect(stats.jurisdictionCount).toBe(jurisdictions.length);

    const brokersJson = JSON.parse(
      readFileSync(join(tmpOutDir, "data/brokers.json"), "utf8"),
    ) as {
      totals: {
        tierA: number;
        tierALiveSearchable: number;
        tierB: number;
        total: number;
        jurisdictions: number;
      };
      brokers: Array<{
        id: string;
        tier: "A" | "B";
        name: string;
        optOutUrl: string | null;
        liveSearchable: boolean;
        cascadeFamily: string | null;
        registryStates: string[];
        collectsChildData: boolean;
        reportedBreach: boolean;
      }>;
    };
    expect(brokersJson.totals.tierA).toBe(adapters.length);
    expect(brokersJson.totals.tierALiveSearchable).toBeGreaterThanOrEqual(20);
    expect(brokersJson.totals.tierB).toBe(tierB.entries.length);
    expect(brokersJson.totals.total).toBe(adapters.length + tierB.entries.length);
    expect(brokersJson.brokers.length).toBe(adapters.length + tierB.entries.length);
    expect(brokersJson.brokers.some((b) => b.tier === "A" && b.id === "spokeo" && b.liveSearchable)).toBe(true);
    expect(brokersJson.brokers.filter((b) => b.tier === "A" && b.cascadeFamily).length).toBeGreaterThanOrEqual(10);
    expect(brokersJson.brokers.some((b) => b.registryStates.includes("CA"))).toBe(true);
    expect(brokersJson.brokers.some((b) => b.registryStates.includes("TX"))).toBe(true);
    expect(brokersJson.brokers.some((b) => b.registryStates.includes("OR"))).toBe(true);
    expect(brokersJson.brokers.some((b) => b.collectsChildData)).toBe(true);
    expect(brokersJson.brokers.some((b) => b.reportedBreach)).toBe(true);

    const shieldJson = JSON.parse(
      readFileSync(join(tmpOutDir, "data/privacy-shield.json"), "utf8"),
    ) as {
      totalModules: number;
      modules: Array<{ id: string; category: string; officialUrl: string }>;
    };
    expect(shieldJson.totalModules).toBe(PRIVACY_SHIELD_MODULES.length);
    expect(shieldJson.modules.length).toBe(PRIVACY_SHIELD_MODULES.length);

    const indexHtml = readFileSync(join(tmpOutDir, "index.html"), "utf8");
    expect(indexHtml).toContain(String(stats.totalBrokerCount));
    expect(indexHtml).toContain(String(stats.privacyShieldCount));
  });

  it("AC-3: emits zero third-party scripts/fonts/trackers, zero innerHTML sinks, and passes PII boundary check", () => {
    const htmlPages = [
      "index.html",
      "directory.html",
      "shield.html",
      "compare.html",
      "docs.html",
      "404.html",
    ];
    for (const page of htmlPages) {
      const html = readFileSync(join(tmpOutDir, page), "utf8");
      // No external scripts, stylesheets, or font CDNs
      expect(html, `${page} must not load external scripts`).not.toMatch(
        /<script[^>]+src=["']https?:\/\//i,
      );
      expect(html, `${page} must not load external stylesheets`).not.toMatch(
        /<link[^>]+rel=["']stylesheet["'][^>]+href=["']https?:\/\//i,
      );
      expect(html, `${page} must not reference external font/analytics CDNs`).not.toMatch(
        /fonts\.googleapis\.com|fonts\.gstatic\.com|googletagmanager|google-analytics|plausible\.io|posthog|sentry\.io|cloudflareinsights/i,
      );
      expect(html, `${page} must not contain inline event handlers`).not.toMatch(
        /\son(?:click|load|error|change|input|submit)=/i,
      );
      expect(html, `${page} must not emit javascript: or data: hrefs`).not.toMatch(
        /href=["']\s*(?:javascript|data):/i,
      );
    }

    const siteJs = readFileSync(SITE_JS_PATH, "utf8");
    // Static security assertion: verify site.js never calls unsafe HTML/DOM sinks (negative test only).
    expect(siteJs).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
    expect(siteJs).not.toMatch(/navigator\.sendBeacon|https?:\/\/[^"'\s]*analytics/i);

    // Ensure generated JSON catalogs carry zero synthetic or real household PII.
    const brokersRaw = readFileSync(join(tmpOutDir, "data/brokers.json"), "utf8");
    const shieldRaw = readFileSync(join(tmpOutDir, "data/privacy-shield.json"), "utf8");
    expect(() => assertNoPiiInMcpOutput(JSON.parse(shieldRaw), null)).not.toThrow();
    expect(brokersRaw).not.toMatch(/BEGIN (?:RSA|EC|PRIVATE) KEY|bws_|ghp_/i);
  });

  it("AC-4: sanitizePublicHttpsUrl fails closed on javascript:, data:, http:, credentialed, and malformed URLs", () => {
    expect(builder.sanitizePublicHttpsUrl("https://www.spokeo.com/optout")).toBe(
      "https://www.spokeo.com/optout",
    );
    expect(builder.sanitizePublicHttpsUrl("http://example.com/optout")).toBeNull();
    expect(builder.sanitizePublicHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(builder.sanitizePublicHttpsUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(builder.sanitizePublicHttpsUrl("https://user:pass@example.com/optout")).toBeNull();
    expect(builder.sanitizePublicHttpsUrl("https://127.0.0.1/admin")).toBeNull();
    expect(builder.sanitizePublicHttpsUrl("https://localhost/test")).toBeNull();
    expect(builder.sanitizePublicHttpsUrl("not a url")).toBeNull();
    expect(builder.sanitizePublicHttpsUrl(null)).toBeNull();
  });

  it(
    "AC-5: renders directory and Privacy Shield interactively in real headless Chromium with zero console errors and zero external requests",
    async () => {
      const { server, baseUrl } = await startStaticServer(tmpOutDir);
      const executablePath = resolveE2eBrowserExecutable();
      const browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
      });
      const externalRequests: string[] = [];
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];

      try {
        const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
        const page = await context.newPage();

        page.on("request", (req) => {
          const url = req.url();
          if (!url.startsWith(baseUrl) && !url.startsWith("data:")) {
            externalRequests.push(url);
          }
        });
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });
        page.on("pageerror", (err) => {
          pageErrors.push(String(err));
        });

        // 1. Home page + theme toggle
        await page.goto(`${baseUrl}/index.html`, { waitUntil: "networkidle" });
        const h1 = await page.locator("h1").textContent();
        expect(h1).toContain("Privacy as a Right");
        await page.click("#theme-toggle");
        const themeAfterToggle = await page.evaluate(() =>
          document.documentElement.getAttribute("data-theme"),
        );
        expect(themeAfterToggle).toBe("light");

        // 2. Public 796-broker directory + above-the-fold layout + search/clear/tier filtering
        await page.goto(`${baseUrl}/directory.html`, { waitUntil: "networkidle" });
        await page.waitForSelector("#dir-list .broker-row");
        const initialCountText = await page.locator("#dir-count").textContent();
        expect(initialCountText).toContain(String(stats.totalBrokerCount));

        // Search box and first broker result must sit above the fold on 1280x860 desktop
        const dirGeometry = await page.evaluate(() => {
          const searchRect = document.getElementById("dir-search")?.getBoundingClientRect();
          const firstRowRect = document.querySelector("#dir-list .broker-row")?.getBoundingClientRect();
          return {
            searchTop: searchRect?.top ?? 99999,
            firstRowTop: firstRowRect?.top ?? 99999,
          };
        });
        expect(dirGeometry.searchTop).toBeLessThan(480);
        expect(dirGeometry.firstRowTop).toBeLessThan(700);
        expect(await page.locator("#dir-clear-btn").isVisible()).toBe(false);

        await page.fill("#dir-search", "Spokeo");
        await page.waitForFunction(() => {
          const rows = document.querySelectorAll("#dir-list .broker-row");
          return rows.length > 0 && rows.length < 10;
        });
        const filteredText = await page.locator("#dir-list").textContent();
        expect(filteredText).toContain("Spokeo");
        expect(await page.locator("#dir-list .broker-method").first().textContent()).toBeTruthy();
        expect(await page.locator("#dir-clear-btn").isVisible()).toBe(true);

        await page.click("#dir-clear-btn");
        await page.waitForFunction(
          (expected) =>
            (document.querySelector("#dir-count")?.textContent ?? "").includes(String(expected)),
          stats.totalBrokerCount,
        );
        await page.selectOption("#dir-tier", "A");
        await page.waitForFunction(
          (expected) =>
            (document.querySelector("#dir-count")?.textContent ?? "").includes(String(expected)),
          stats.tierACount,
        );

        // 3. Direct Defenses 22-module reference playbook (no fake localStorage checkboxes)
        await page.goto(`${baseUrl}/shield.html`, { waitUntil: "networkidle" });
        await page.waitForSelector(".shield-card");
        const cardCount = await page.locator(".shield-card").count();
        expect(cardCount).toBe(PRIVACY_SHIELD_MODULES.length);
        expect(await page.locator(".shield-card input[type='checkbox']").count()).toBe(0);
        expect(await page.locator("#shield-reset").count()).toBe(0);

        // Category pill filtering narrows cards cleanly
        const secondPill = page.locator("#shield-pills button").nth(1);
        await secondPill.click();
        const filteredCardCount = await page.locator(".shield-card").count();
        expect(filteredCardCount).toBeGreaterThan(0);
        expect(filteredCardCount).toBeLessThan(PRIVACY_SHIELD_MODULES.length);

        const shieldStorageKeys = await page.evaluate(() =>
          Object.keys(window.localStorage).filter((k) => k.includes("shield")),
        );
        expect(shieldStorageKeys).toEqual([]);

        expect(externalRequests, `unexpected external requests: ${externalRequests.join(", ")}`).toEqual([]);
        expect(consoleErrors, `console errors: ${consoleErrors.join("; ")}`).toEqual([]);
        expect(pageErrors, `page errors: ${pageErrors.join("; ")}`).toEqual([]);
      } finally {
        await browser.close();
        await new Promise<void>((r) => server.close(() => r()));
      }
    },
    30_000,
  );

  it("AC-6: deploy-pages.yml uses full 40-char SHA pinning, persist-credentials: false, and job-scoped least-privilege permissions", () => {
    expect(existsSync(DEPLOY_WORKFLOW_PATH), "missing .github/workflows/deploy-pages.yml").toBe(
      true,
    );
    const yaml = readFileSync(DEPLOY_WORKFLOW_PATH, "utf8");
    const usesMatches = [...yaml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]!);
    expect(usesMatches.length).toBeGreaterThanOrEqual(4);
    for (const ref of usesMatches) {
      expect(ref, `action ref must be pinned to a 40-char SHA: ${ref}`).toMatch(
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?@[0-9a-f]{40}$/,
      );
    }
    expect(yaml).toContain("persist-credentials: false");
    expect(yaml).toMatch(/^permissions:\s*\{\s*\}\s*$/m);
    expect(yaml).toContain("pages: write");
    expect(yaml).toContain("id-token: write");
  });

  it("keeps the Docker Web UI styling matched to the public site theme and host-agnostic copy free of Synology NAS wording", () => {
    const siteCss = readFileSync(resolve(REPO_ROOT, "site/src/assets/site.css"), "utf8");
    const webCss = readFileSync(resolve(REPO_ROOT, "apps/web/public/app.css"), "utf8");
    const siteFavicon = readFileSync(resolve(REPO_ROOT, "site/src/assets/favicon.svg"), "utf8")
      .replace(/\r\n/g, "\n")
      .trim();
    const webFavicon = readFileSync(resolve(REPO_ROOT, "apps/web/public/favicon.svg"), "utf8")
      .replace(/\r\n/g, "\n")
      .trim();
    const webHtml = readFileSync(resolve(REPO_ROOT, "apps/web/public/index.html"), "utf8");

    // Web UI shares the exact Civic-Editorial Legal-Privacy theme tokens with abrogare.org
    for (const token of [
      "--bg: #0b0d11;",
      "--surface: #151a23;",
      "--text: #f5f1e8;",
      "--emerald: #d4a259;",
      "--primary-fg: #0b0d11;",
      "--sky: #2db88a;",
      "--bg: #f7f4ec;",
      "--emerald: #7a4c0f;",
      "--font-display:",
    ]) {
      expect(siteCss, `site.css missing token ${token}`).toContain(token);
      expect(webCss, `app.css missing matching token ${token}`).toContain(token);
    }
    expect(webFavicon).toBe(siteFavicon);
    expect(webHtml).toContain('href="/favicon.svg"');

    // Public site & Web UI copy stay Docker host-agnostic (never centered on Synology NAS)
    expect(webHtml).not.toMatch(/synology|\bNAS\b/i);
    for (const htmlFile of readdirSync(tmpOutDir).filter((f: string) => f.endsWith(".html"))) {
      const html = readFileSync(join(tmpOutDir, htmlFile), "utf8");
      expect(html, `${htmlFile} must stay host-agnostic`).not.toMatch(/synology|\bNAS\b/i);
    }
  });
});
