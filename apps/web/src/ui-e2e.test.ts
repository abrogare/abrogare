import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LocalEncryptedFileStore,
  assertNoPiiInMcpOutput,
  findPlaywrightChromiumExecutable,
  replyReviewId,
  type FetchedImapReply,
} from "@abrogare/core";
import { start } from "./server.js";
import { generateSelfSignedCertificate } from "./tls.js";

const PASS = "spec016b-e2e-passphrase-2026!!";
const PERSON_ID = "00000000-0000-4000-8000-00000000016b";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/**
 * Resolves a local Chromium / Chrome / Edge binary for deterministic real-browser
 * E2E verification on both developer workstations and GitHub Actions ubuntu-latest.
 */
function resolveE2eBrowserExecutable(): string | undefined {
  const candidates: string[] = [];

  try {
    const pwDefault = chromium.executablePath();
    if (pwDefault) candidates.push(pwDefault);
  } catch {
    // Ignore when PLAYWRIGHT_BROWSERS_PATH points elsewhere.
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

  for (const path of candidates) {
    if (path && existsSync(path)) return path;
  }
  return undefined;
}

describe("Spec 016b: Consumer Web UI Parity & Playwright Chromium E2E", () => {
  let tempDir = "";
  let storePath = "";
  const originalToken = process.env.BWS_ACCESS_TOKEN;
  const originalSecret = process.env.ABROGARE_BWS_SECRET_ID;
  const originalStorePath = process.env.ABROGARE_WEB_STORE_PATH;

  beforeEach(async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    tempDir = await mkdtemp(join(tmpdir(), "abrogare-ui-e2e-"));
    storePath = join(tempDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;

    const store = new LocalEncryptedFileStore(storePath, PASS);
    await store.save({
      people: [
        {
          id: PERSON_ID,
          firstName: "Riley",
          lastName: "Synthetic",
          formerNames: [],
          emails: ["riley.synthetic@example.com"],
          phones: ["555-019-3344"],
          addresses: [
            {
              street: "420 Elm Way",
              city: "Los Angeles",
              state: "CA",
              zip: "90001",
              country: "US",
            },
          ],
          brokerRunHistory: {
            spokeo: {
              lastRunAt: "2026-12-17T00:00:00.000Z",
              lastStatus: "dry_run_match_found",
              emailRequest: {
                ref: "req-11223344",
                state: "done_claimed",
                sentAt: "2026-10-01T00:00:00.000Z",
                dueAt: "2026-11-15T00:00:00.000Z",
                refusalCount: 0,
                lastUpdatedAt: "2026-10-20T00:00:00.000Z",
                transport: "smtp",
              },
              verification: {
                state: "reappeared",
                verifiedAt: "2026-12-17T00:00:00.000Z",
                verifiedGoneAt: "2026-11-01T00:00:00.000Z",
                reappearedAt: "2026-12-17T00:00:00.000Z",
                verificationCount: 2,
                reappearanceCount: 1,
              },
            },
            intelius: {
              lastRunAt: "2026-12-17T00:00:00.000Z",
              lastStatus: "submitted",
              emailRequest: {
                ref: "req-55667788",
                state: "sent",
                sentAt: "2026-12-10T00:00:00.000Z",
                dueAt: "2027-01-24T00:00:00.000Z",
                refusalCount: 0,
                lastUpdatedAt: "2026-12-10T00:00:00.000Z",
                transport: "smtp",
              },
            },
            usphonebook: {
              lastRunAt: "2026-12-18T12:00:00.000Z",
              lastStatus: "dry_run_match_found",
              pendingMatches: {
                capturedAt: "2026-12-18T12:00:00.000Z",
                candidates: [
                  {
                    candidateId: "e2e-persisted-cand-1",
                    profileUrl: "https://www.usphonebook.com/riley-synthetic/e2e-persisted-cand-1",
                    observedName: "Riley Synthetic",
                    observedCity: "Los Angeles",
                    observedState: "CA",
                    observedZip: "90001",
                    score: 0.85,
                    matchedFields: ["name", "city", "state"],
                    signals: [
                      { field: "name", weight: 0.45, matched: true, observed: "Riley Synthetic" },
                      { field: "city", weight: 0.2, matched: true, observed: "Los Angeles" },
                      { field: "state", weight: 0.2, matched: true, observed: "CA" },
                    ],
                  },
                ],
              },
            },
          },
          dismissedCandidates: [],
        },
      ],
      relationships: [],
    });
  });

  afterEach(async () => {
    if (originalToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = originalToken;
    if (originalSecret === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = originalSecret;
    if (originalStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = originalStorePath;
    if (tempDir) await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("AC-5 & AC-6: verifies non-stale index.html KPI fallback, zero innerHTML in consumer-ux.js, and verify hook in package.json", () => {
    const html = readFileSync(resolve(REPO_ROOT, "apps/web/public/index.html"), "utf8");
    expect(html).toContain('id="kpi-adapters" class="kpi-value">47<');
    expect(html).toContain('id="nav-privacy-shield"');
    expect(html).toContain('id="privacy-shield-screen"');

    const consumerUxPath = resolve(REPO_ROOT, "apps/web/public/consumer-ux.js");
    expect(existsSync(consumerUxPath)).toBe(true);
    const consumerJs = readFileSync(consumerUxPath, "utf8");
    expect(consumerJs).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/);

    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.verify).toContain("consumer-ux.js");
  });

  it("AC-1, AC-2, AC-3, AC-4, AC-5, AC-6, Spec 016c AC-4, Spec 021 AC-5, AC-6, Spec 022 AC-6: exercises full Consumer UX end-to-end in real Playwright Chromium over HTTPS", async () => {
    const executablePath = resolveE2eBrowserExecutable();
    expect(
      executablePath,
      "Expected Chromium/Chrome/Edge executable for real-browser Playwright E2E test",
    ).toBeTruthy();

    const { cert, key } = generateSelfSignedCertificate(["127.0.0.1", "localhost"]);
    const server = start(
      0,
      { now: () => Date.parse("2026-12-17T12:00:00.000Z") },
      "127.0.0.1",
      {
        enabled: true,
        source: "self-signed",
        cert,
        key,
        certPath: join(tempDir, "cert.pem"),
        keyPath: join(tempDir, "key.pem"),
        fingerprintSha256: "e2e-test-fingerprint",
        sans: ["127.0.0.1", "localhost"],
      },
    );

    await new Promise<void>((resolveListen) => {
      if (server.listening) resolveListen();
      else server.once("listening", () => resolveListen());
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `https://127.0.0.1:${address.port}`;

    const browser = await chromium.launch({
      headless: true,
      executablePath,
      args:
        process.platform === "linux"
          ? ["--no-sandbox", "--disable-dev-shm-usage"]
          : [],
    });
    const pageErrors: string[] = [];

    try {
      const context = await browser.newContext({
        ignoreHTTPSErrors: true,
        acceptDownloads: true,
      });
      const page = await context.newPage();
      page.on("pageerror", (err) => pageErrors.push(err.message));

      // Unlock vault via real login screen
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.fill("#passphrase-input", PASS);
      await page.click("#unlock-submit-button");
      await page.waitForSelector("#overview-screen:not([hidden])", { timeout: 15_000 });

      // AC-1: Guided Onboarding Plan (CA DROP detected) + Zero-PII Digest + .ics Download
      await page.waitForSelector('[data-onboarding-step="california_drop"]', { timeout: 10_000 });
      const onboardingText = await page.textContent("#onboarding-plan-panel");
      expect(onboardingText).toContain("California Delete Act (DROP)");

      await page.waitForSelector("#progress-digest-panel");
      const digestText = await page.textContent("#progress-digest-panel");
      expect(digestText).toContain("spokeo");

      const [icsDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.click("#download-checkin-ics-btn"),
      ]);
      const icsFile = join(tempDir, "checkins.ics");
      await icsDownload.saveAs(icsFile);
      const icsContent = readFileSync(icsFile, "utf8");
      expect(icsContent).toContain("BEGIN:VCALENDAR");
      expect(icsContent).toContain("RRULE:FREQ=DAILY;INTERVAL=90");
      expect(icsContent).not.toContain("Riley");
      expect(icsContent).not.toContain("Los Angeles");
      assertNoPiiInMcpOutput({ ics: icsContent });

      // AC-2 & AC-5: Privacy Shield navigation, HTTPS+noopener links, toggle persistence across reload
      await page.click("#nav-privacy-shield");
      await page.waitForSelector("#privacy-shield-screen:not([hidden])");
      await page.waitForSelector('[data-shield-toggle="freeze-equifax"]');

      const shieldLinks = await page.$$eval("#privacy-shield-categories a[href]", (links) =>
        links.map((a) => ({
          href: a.getAttribute("href") ?? "",
          rel: a.getAttribute("rel") ?? "",
        })),
      );
      expect(shieldLinks.length).toBeGreaterThanOrEqual(22);
      for (const link of shieldLinks) {
        expect(link.href.startsWith("https://")).toBe(true);
        expect(link.rel).toContain("noopener");
        expect(link.rel).toContain("noreferrer");
      }
      // Verify Wave 3 modules render inline with safety cautions & honest fee badge
      await page.waitForSelector('[data-shield-module="google-results-about-you"]');
      await page.waitForSelector('[data-shield-module="pimeyes-optout"] .shield-caution-note');
      await page.waitForSelector('[data-shield-module="dmachoice-mail-optout"] .badge-amber');

      await page.check('[data-shield-toggle="freeze-equifax"]');
      await page.waitForFunction(() => {
        const summary = document.getElementById("privacy-shield-progress-summary")?.textContent ?? "";
        return summary.includes("1 / 22");
      });

      // Full page reload — verify persisted Privacy Shield toggle survives reload
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector("#overview-screen:not([hidden])", { timeout: 15_000 });
      await page.click("#nav-privacy-shield");
      await page.waitForSelector('[data-shield-toggle="freeze-equifax"]');
      expect(await page.isChecked('[data-shield-toggle="freeze-equifax"]')).toBe(true);

      // AC-3: Encrypted Vault Backup export + wrong passphrase rejection + dryRun preview
      await page.fill("#backup-export-passphrase", "short");
      await page.click("#backup-export-btn");
      await page.waitForFunction(() => {
        const msg = document.getElementById("backup-export-status")?.textContent ?? "";
        return /12/.test(msg);
      });

      const backupPass = "portable-e2e-backup-secret-2026!";
      await page.fill("#backup-export-passphrase", backupPass);
      const [backupDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.click("#backup-export-btn"),
      ]);
      const backupFile = join(tempDir, "abrogare-backup.json");
      await backupDownload.saveAs(backupFile);
      const backupRaw = readFileSync(backupFile, "utf8");
      expect(backupRaw).toContain("abrogare-vault-backup");
      expect(backupRaw).not.toContain("Riley");
      expect(backupRaw).not.toContain("riley.synthetic@example.com");

      // Wrong passphrase fails closed & keeps confirm button disabled
      await page.setInputFiles("#backup-restore-file", backupFile);
      await page.fill("#backup-restore-passphrase", "wrong-passphrase-that-fails-123");
      await page.click("#backup-preview-btn");
      await page.waitForFunction(() => {
        const msg = document.getElementById("backup-restore-status")?.textContent ?? "";
        return msg.length > 0 && /decrypt|passphrase|invalid|failed/i.test(msg);
      });
      expect(await page.isDisabled("#backup-confirm-btn")).toBe(true);

      // Correct passphrase unlocks dryRun preview cleanly
      await page.fill("#backup-restore-passphrase", backupPass);
      await page.click("#backup-preview-btn");
      await page.waitForFunction(() => {
        const btn = document.getElementById("backup-confirm-btn") as HTMLButtonElement | null;
        return btn !== null && !btn.disabled;
      });
      const previewText = await page.textContent("#backup-restore-preview");
      expect(previewText).toContain("1 person");

      // Confirmed restore (dryRun: false) succeeds & re-locks confirm button cleanly
      await page.click("#backup-confirm-btn");
      await page.waitForFunction(() => {
        const msg = document.getElementById("backup-restore-status")?.textContent ?? "";
        return /restored cleanly/i.test(msg);
      });
      expect(await page.isDisabled("#backup-confirm-btn")).toBe(true);
      expect(await page.isChecked('[data-shield-toggle="freeze-equifax"]')).toBe(true);

      // Malformed backup file fails closed
      const badFile = join(tempDir, "malformed.json");
      await writeFile(badFile, "{ not valid json", "utf8");
      await page.setInputFiles("#backup-restore-file", badFile);
      await page.fill("#backup-restore-passphrase", backupPass);
      await page.click("#backup-preview-btn");
      await page.waitForFunction(() => {
        const msg = document.getElementById("backup-restore-status")?.textContent ?? "";
        return /not valid json|failed|invalid/i.test(msg);
      });
      expect(await page.isDisabled("#backup-confirm-btn")).toBe(true);

      // AC-4: Printable Complaint (HTML) download + Cascade Siblings preview/apply in broker review modal
      await page.click('[data-nav="overview"]');
      await page.waitForSelector("#overview-screen:not([hidden])");

      // Open broker review modal for Intelius (cascade family: PeopleConnect + active email request)
      await page.click('[data-nav="brokers"]');
      await page.waitForSelector("#dashboard-screen:not([hidden])");
      await page.waitForSelector('[data-review-broker="intelius"]', { timeout: 10_000 });
      await page.click('[data-review-broker="intelius"]');
      await page.waitForSelector("#review-modal-backdrop:not([hidden])", { timeout: 10_000 });

      const [htmlComplaintResponse, htmlComplaintDownload] = await Promise.all([
        page.waitForResponse((res) => res.url().includes("/complaint-packet?format=html")),
        page.waitForEvent("download"),
        page.click("#download-complaint-html-btn"),
      ]);
      expect(htmlComplaintResponse.headers()["content-security-policy"]).toContain(
        "default-src 'none'",
      );
      const htmlComplaintFile = join(tempDir, "complaint.html");
      await htmlComplaintDownload.saveAs(htmlComplaintFile);
      const htmlComplaint = readFileSync(htmlComplaintFile, "utf8");
      expect(htmlComplaint).toContain("<!DOCTYPE html>");
      expect(htmlComplaint).toContain("Privacy Regulator Enforcement Evidence Packet");
      expect(htmlComplaint).toContain("req-55667788");
      expect(htmlComplaint).not.toContain("<script");
      expect(htmlComplaint).not.toContain("Riley");

      await page.click("#apply-cascade-suppression-btn");
      await page.waitForFunction(() => {
        const status = document.getElementById("cascade-suppression-status")?.textContent ?? "";
        return /cascade|sibling|suppressed|marked/i.test(status);
      });
      await page.click("#review-modal-close");

      // Spec 021: UI declutter + persisted candidate-first match review surviving cold start (empty RAM)
      expect(await page.locator("#run-all-11-button").count()).toBe(0);
      expect(
        await page.evaluate(() => Boolean(document.getElementById("sidebar-engine-details")?.hasAttribute("open"))),
      ).toBe(false);
      expect(
        await page.evaluate(() => Boolean(document.getElementById("broker-coverage-details")?.hasAttribute("open"))),
      ).toBe(false);

      // Action Queue sits above KPI grid on Overview
      await page.click('[data-nav="overview"]');
      await page.waitForSelector("#overview-screen:not([hidden])");
      const overviewGeometry = await page.evaluate(() => {
        const queue = document.getElementById("overview-needs-you-panel")?.getBoundingClientRect();
        const kpi = document.querySelector(".overview-kpi-grid")?.getBoundingClientRect();
        return { queueTop: queue?.top ?? 99999, kpiTop: kpi?.top ?? 0 };
      });
      expect(overviewGeometry.queueTop).toBeLessThan(overviewGeometry.kpiTop);

      // Spec 022 AC-6: Broker lifecycle duration pill + Review Modal SQLite Timeline + Durable Job Queue modal
      await page.click('[data-nav="brokers"]');
      await page.waitForSelector("#dashboard-screen:not([hidden])");
      const uspLifeBadge = page.locator('[data-lifecycle-badge="usphonebook"]');
      await uspLifeBadge.waitFor({ state: "visible", timeout: 10_000 });
      expect(await uspLifeBadge.textContent()).toContain("1 seen");

      // Persisted match review on USPhoneBook (seeded on disk, empty RAM) opens candidate-first modal
      const uspReviewBtn = page.locator('[data-review-broker="usphonebook"]');
      await uspReviewBtn.waitFor({ state: "visible", timeout: 10_000 });
      expect(await uspReviewBtn.textContent()).toContain("Review (1)");
      await uspReviewBtn.click();
      await page.waitForSelector("#review-modal-backdrop:not([hidden])", { timeout: 10_000 });

      const modalText = (await page.textContent("#review-modal-body")) ?? "";
      expect(modalText).toContain("1. Potential Matches to Review");
      expect(modalText).toContain("Riley Synthetic");
      expect(modalText).not.toContain("Run a search first");

      // SQLite Timeline drawer inside Review Modal loads history from /timeline
      const timelineDrawer = page.locator('[data-broker-timeline="usphonebook"]');
      await timelineDrawer.waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-broker-timeline="usphonebook"]');
        return Boolean(el && /1 listings seen/i.test(el.textContent ?? ""));
      });

      // Dismissing "Not me" updates status cleanly in-place
      const notMeBtn = page.locator('#review-modal-body button', { hasText: /Not me/i }).first();
      await notMeBtn.click();
      await page.waitForFunction(() => {
        const body = document.getElementById("review-modal-body")?.textContent ?? "";
        return /0 active · 1 dismissed/i.test(body);
      });
      await page.click("#review-modal-close");

      // Durable Job Queue modal opens cleanly from the System footer and displays live SQLite stats
      await page.click("#open-queue-modal-btn");
      await page.waitForSelector("#engine-queue-modal-backdrop:not([hidden])", { timeout: 10_000 });
      await page.waitForFunction(() => {
        const stats = document.getElementById("engine-queue-stats")?.textContent ?? "";
        return /Queued:/i.test(stats) && /Awaiting Approval:/i.test(stats);
      });
      await page.click("#engine-queue-modal-close");

      expect(pageErrors).toEqual([]);
      await context.close();
    } finally {
      await browser.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 60_000);
});

// Regression for hsf_c72b992ac4fdb99decded79d: switching the dashboard person while
// a load is in flight SHALL NOT let a stale California DROP form write one member's
// tracking data to another member, and superseded person loads SHALL be discarded.
describe("California DROP panel person-switch race (real Chromium)", () => {
  const DROP_PASS = "drop-race-e2e-passphrase-2026!!";
  const PERSON_A = "00000000-0000-4000-8000-0000000d0a01";
  const PERSON_B = "00000000-0000-4000-8000-0000000d0b02";
  let tempDir = "";
  let storePath = "";
  const originalToken = process.env.BWS_ACCESS_TOKEN;
  const originalSecret = process.env.ABROGARE_BWS_SECRET_ID;
  const originalStorePath = process.env.ABROGARE_WEB_STORE_PATH;

  const caMember = (id: string, firstName: string, lastName: string, email: string) => ({
    id,
    firstName,
    lastName,
    formerNames: [],
    emails: [email],
    phones: [],
    addresses: [{ street: "1 Synthetic Way", city: "Sacramento", state: "CA", zip: "95814", country: "US" }],
    brokerRunHistory: {},
    dismissedCandidates: [],
  });

  beforeEach(async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    tempDir = await mkdtemp(join(tmpdir(), "abrogare-drop-race-e2e-"));
    storePath = join(tempDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    await new LocalEncryptedFileStore(storePath, DROP_PASS).save({
      people: [
        {
          ...caMember(PERSON_A, "Jane", "Doe", "jane@example.com"),
          dropTracking: {
            submittedAt: "2026-11-01T12:00:00.000Z",
            residencyVerified: true,
            lastDropStatus: "record_deleted",
            authorizedAgentDisclosed: true,
          },
        },
        caMember(PERSON_B, "Zaphod", "Beeblebrox", "zaphod@example.com"),
      ],
      relationships: [],
    });
  });

  afterEach(async () => {
    if (originalToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = originalToken;
    if (originalSecret === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = originalSecret;
    if (originalStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = originalStorePath;
    if (tempDir) await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("never writes a stale member's DROP form to the newly selected member, and drops superseded loads", async () => {
    const executablePath = resolveE2eBrowserExecutable();
    expect(executablePath, "Expected Chromium/Chrome/Edge executable for real-browser E2E").toBeTruthy();

    const { cert, key } = generateSelfSignedCertificate(["127.0.0.1", "localhost"]);
    const server = start(0, {}, "127.0.0.1", {
      enabled: true,
      source: "self-signed",
      cert,
      key,
      certPath: join(tempDir, "cert.pem"),
      keyPath: join(tempDir, "key.pem"),
      fingerprintSha256: "e2e-test-fingerprint",
      sans: ["127.0.0.1", "localhost"],
    });
    await new Promise<void>((resolveListen) => {
      if (server.listening) resolveListen();
      else server.once("listening", () => resolveListen());
    });
    const baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const pageErrors: string[] = [];
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

    try {
      browser = await chromium.launch({
        headless: true,
        executablePath,
        args: process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
      });
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      const page = await context.newPage();
      page.on("pageerror", (err) => pageErrors.push(err.message));
      const dropWrites: { url: string; body: Record<string, unknown> }[] = [];
      page.on("request", (req) => {
        if (req.method() === "PUT" && req.url().includes("/drop-tracking")) {
          dropWrites.push({ url: req.url(), body: JSON.parse(req.postData() ?? "{}") as Record<string, unknown> });
        }
      });

      // Hold Person B's first record load open to create the in-flight window.
      let releaseB: () => void = () => {};
      const bGate = new Promise<void>((resolveGate) => {
        releaseB = resolveGate;
      });
      let gatedOnce = false;
      await page.route(`**/api/people/${PERSON_B}`, async (route) => {
        if (!gatedOnce && route.request().method() === "GET") {
          gatedOnce = true;
          await bGate;
        }
        await route.continue();
      });

      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.fill("#passphrase-input", DROP_PASS);
      await page.click("#unlock-submit-button");
      await page.waitForSelector("#overview-screen:not([hidden])", { timeout: 15_000 });
      await page.click('[data-nav="brokers"]');
      await page.waitForSelector("#dashboard-screen:not([hidden])");
      await page.waitForFunction(() => {
        const panel = document.getElementById("ca-drop-panel");
        const status = document.getElementById("drop-status-select") as HTMLSelectElement | null;
        return Boolean(panel && !panel.hidden && status?.value === "record_deleted");
      });

      // Attack trigger: switch to B while B's load is still in flight.
      const bRequestStarted = page.waitForRequest((req) => req.url().endsWith(`/api/people/${PERSON_B}`));
      await page.selectOption("#dashboard-person-select", PERSON_B);
      await bRequestStarted;

      // The stale A form must be invalidated, not left visible and clickable.
      expect(await page.evaluate(() => document.getElementById("ca-drop-panel")?.hidden)).toBe(true);
      expect(
        await page.evaluate(() => (document.getElementById("btn-save-drop-tracking") as HTMLButtonElement).disabled),
      ).toBe(true);

      // Alternate representation: force the stale control back on and click it anyway.
      await page.evaluate(() => {
        const panel = document.getElementById("ca-drop-panel");
        const btn = document.getElementById("btn-save-drop-tracking") as HTMLButtonElement;
        if (panel) panel.hidden = false;
        btn.disabled = false;
        btn.click();
      });
      await page.waitForTimeout(300);
      expect(dropWrites).toEqual([]);

      // Out-of-order: switch back to A, then let B's superseded response land late.
      await page.selectOption("#dashboard-person-select", PERSON_A);
      await page.waitForFunction(() => {
        const panel = document.getElementById("ca-drop-panel");
        const status = document.getElementById("drop-status-select") as HTMLSelectElement | null;
        return Boolean(panel && !panel.hidden && status?.value === "record_deleted");
      });
      const lateB = page.waitForResponse((res) => res.url().endsWith(`/api/people/${PERSON_B}`));
      releaseB();
      expect((await lateB).status()).toBe(200);
      await page.waitForTimeout(300);
      expect(await page.inputValue("#drop-status-select")).toBe("record_deleted");
      expect(await page.inputValue("#dashboard-person-select")).toBe(PERSON_A);
      expect(dropWrites).toEqual([]);

      const midStore = await new LocalEncryptedFileStore(storePath, DROP_PASS).load();
      expect(midStore.people.find((p) => p.id === PERSON_B)?.dropTracking).toBeUndefined();

      // Legitimate control: B's own rendered form saves to B only.
      await page.selectOption("#dashboard-person-select", PERSON_B);
      await page.waitForFunction(() => {
        const panel = document.getElementById("ca-drop-panel");
        const status = document.getElementById("drop-status-select") as HTMLSelectElement | null;
        const btn = document.getElementById("btn-save-drop-tracking") as HTMLButtonElement | null;
        return Boolean(panel && !panel.hidden && status?.value === "" && btn && !btn.disabled);
      });
      await page.selectOption("#drop-status-select", "submitted");
      const saved = page.waitForResponse(
        (res) => res.request().method() === "PUT" && res.url().includes("/drop-tracking"),
      );
      await page.click("#btn-save-drop-tracking");
      expect((await saved).status()).toBe(200);

      expect(dropWrites).toHaveLength(1);
      expect(dropWrites[0].url).toContain(`/api/people/${PERSON_B}/drop-tracking`);
      expect(dropWrites[0].body.lastDropStatus).toBe("submitted");

      const finalStore = await new LocalEncryptedFileStore(storePath, DROP_PASS).load();
      const a = finalStore.people.find((p) => p.id === PERSON_A)?.dropTracking;
      const b = finalStore.people.find((p) => p.id === PERSON_B)?.dropTracking;
      expect(a?.lastDropStatus).toBe("record_deleted");
      expect(a?.submittedAt).toBe("2026-11-01T12:00:00.000Z");
      expect(b?.lastDropStatus).toBe("submitted");
      expect(b?.residencyVerified).toBe(false);
      expect(b?.submittedAt).toBeUndefined();

      expect(pageErrors).toEqual([]);
      await context.close();
    } finally {
      await browser?.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 60_000);
});

describe("Spec 030: choosing which request a reply is about (real Chromium)", () => {
  const PASSPHRASE = "reply-choice-e2e-passphrase-2026!!";
  const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const BLAKE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const originalStorePath = process.env.ABROGARE_WEB_STORE_PATH;
  let tempDir = "";
  let store: LocalEncryptedFileStore;

  const member = (id: string, firstName: string, ref: string) => ({
    id,
    firstName,
    lastName: "Example",
    emails: [`${firstName.toLowerCase()}@example.com`],
    phones: [],
    addresses: [{ street: "1 Test St", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
    dismissedCandidates: [],
    brokerRunHistory: {
      spokeo: {
        lastRunAt: "2026-12-01T12:00:00.000Z",
        lastStatus: "submitted" as const,
        emailRequest: {
          ref,
          state: "sent" as const,
          sentAt: "2026-12-01T12:00:00.000Z",
          dueAt: "2027-01-15T12:00:00.000Z",
          refusalCount: 0,
          lastUpdatedAt: "2026-12-01T12:00:00.000Z",
          replyAlias: "optout+spokeo@example.com",
        },
      },
    },
  });
  // Both replies were sent on the same day, so only the time tells them apart.
  const reply = (hour: number): FetchedImapReply => ({
    seq: hour,
    messageId: `<reply-${hour}@spokeo.example>`,
    from: "privacy@spokeo.com",
    to: "optout+spokeo@example.com",
    subject: "Re: Data Deletion Request",
    date: `10 Dec 2026 ${hour}:00:00 +0000`,
    text: "We have deleted your listing from our database.",
  });
  const question = (hour: number) => ({
    id: replyReviewId(reply(hour)),
    status: "pending" as const,
    candidates: [
      { personId: ALICE, brokerId: "spokeo", ref: "req-aaaaaaaa" },
      { personId: BLAKE, brokerId: "spokeo", ref: "req-bbbbbbbb" },
    ],
    senderDomain: "spokeo.com",
    receivedAt: `2026-12-10T${hour}:00:00.000Z`,
    createdAt: "2026-12-12T12:00:00.000Z",
  });

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "abrogare-reply-choice-e2e-"));
    const storePath = join(tempDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    store = new LocalEncryptedFileStore(storePath, PASSPHRASE);
    await store.save({
      people: [member(ALICE, "Alice", "req-aaaaaaaa"), member(BLAKE, "Blake", "req-bbbbbbbb")],
      relationships: [],
      replyReviews: [question(10), question(11)],
      settings: {
        builtinSolverEnabled: false,
        emailTransport: {
          imapHost: "imap.example.com",
          imapPort: 993,
          username: "optout@example.com",
          fromAddress: "optout@example.com",
          password: "test-pw",
        },
      },
    });
  });

  afterEach(async () => {
    if (originalStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = originalStorePath;
    if (tempDir) await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("Spec 030 AC-7: the question names no one, fits the page, and saves the user's choice", async () => {
    const server = start(0, { fetchImapRepliesFn: async () => [reply(11), reply(10)] }, "127.0.0.1");
    await new Promise<void>((resolveListen) => {
      if (server.listening) resolveListen();
      else server.once("listening", () => resolveListen());
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath: resolveE2eBrowserExecutable(),
        args: process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
      });
      const page = await browser.newPage({ locale: "en-US", timezoneId: "UTC" });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { waitUntil: "domcontentloaded" });
      await page.fill("#passphrase-input", PASSPHRASE);
      await page.click("#unlock-submit-button");
      const rows = page.locator(".needs-you-reply");
      await rows.first().waitFor({ timeout: 15_000 });
      expect(await rows.count()).toBe(2);

      // A name beside the question would suggest an answer.
      expect(await rows.first().locator(".needs-you-head").innerText()).not.toMatch(/Alice|Blake|Spokeo/);

      // The setup plan loads late, and its long button must not make the page wider than the screen.
      await page.locator("#onboarding-next-step-btn", { hasText: "Next: " }).waitFor({ timeout: 15_000 });
      for (const width of [1280, 760, 390]) {
        await page.setViewportSize({ width, height: 800 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth), `${width}px wide`).toBeLessThanOrEqual(width);
        const list = (await page.locator("#needs-you-list").boundingBox())!;
        for (const control of [rows.first().locator("select"), rows.first().locator("button")]) {
          const box = (await control.boundingBox())!;
          expect(box.x, `${width}px wide`).toBeGreaterThanOrEqual(list.x);
          expect(box.x + box.width, `${width}px wide`).toBeLessThanOrEqual(list.x + list.width);
        }
      }
      // On a phone, the menu fits too, so no counter is cut off.
      const menu = await page.locator(".sidebar-nav").evaluate((nav) => [nav.scrollWidth, nav.clientWidth]);
      expect(menu[0]).toBeLessThanOrEqual(menu[1]!);

      // A server that was rolled back ignores the choice and answers like an ordinary mailbox check.
      const older = "**/email-sync";
      await page.route(older, (route) => route.fulfill({ json: { fetchedCount: 2, newRepliesCount: 0 } }));
      const unsaved = rows.filter({ hasText: "Reply sent: 12/10/2026, 11:00:00" });
      await unsaved.locator("select").selectOption({ label: "Blake Example, Spokeo (sent 2026-12-01)" });
      await unsaved.locator("button").click();
      await page.getByText("Your answer was not saved.").waitFor({ timeout: 5_000 });
      expect(await rows.count()).toBe(2);
      await page.unroute(older);
      await unsaved.locator("select").selectOption("");

      const answer = async (hour: number, option: string) => {
        const row = rows.filter({ hasText: `Reply sent: 12/10/2026, ${hour}:00:00` });
        expect(await row.locator("button").isDisabled()).toBe(true);
        await row.locator("select").selectOption({ label: option });
        await row.locator("button").click();
        await row.waitFor({ state: "detached", timeout: 15_000 });
      };
      await answer(10, "None of these");
      await answer(11, "Blake Example, Spokeo (sent 2026-12-01)");

      const saved = await store.load();
      expect(saved.people.map((p) => p.brokerRunHistory.spokeo!.emailRequest!.state)).toEqual(["sent", "done_claimed"]);
      expect(saved.replyReviews!.map((review) => review.status)).toEqual(["dismissed", "assigned"]);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser?.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 60_000);
});
