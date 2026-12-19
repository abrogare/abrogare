import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LocalEncryptedFileStore,
  findPlaywrightChromiumExecutable,
} from "@abrogare/core";
import { start } from "./server.js";
import { generateSelfSignedCertificate } from "./tls.js";

const PASS = "spec020-email-ui-passphrase-2026!!";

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

describe("Spec 020: Web UI Email Setup UX (AC-5, AC-6)", () => {
  let tempDir = "";
  let storePath = "";
  const origToken = process.env.BWS_ACCESS_TOKEN;
  const origSecret = process.env.ABROGARE_BWS_SECRET_ID;
  const origStorePath = process.env.ABROGARE_WEB_STORE_PATH;

  beforeEach(async () => {
    delete process.env.BWS_ACCESS_TOKEN;
    delete process.env.ABROGARE_BWS_SECRET_ID;
    tempDir = await mkdtemp(join(tmpdir(), "abrogare-email-ui-e2e-"));
    storePath = join(tempDir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    const store = new LocalEncryptedFileStore(storePath, PASS);
    await store.save({
      people: [],
      relationships: [],
    });
  });

  afterEach(async () => {
    if (origToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = origToken;
    if (origSecret === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = origSecret;
    if (origStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = origStorePath;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("renders inline SMTP/IMAP test feedback, live alias previews, contextual alias fields, and tooltips (AC-5, AC-6)", async () => {
    const executablePath = resolveE2eBrowserExecutable();
    expect(executablePath, "Chromium binary must be available for Playwright UI E2E").toBeTruthy();

    const testSmtpFn = vi.fn().mockResolvedValue({
      ok: true as const,
      host: "smtp.purelymail.com",
      port: 465,
    });
    const testImapFn = vi.fn().mockRejectedValue(new Error("Authentication failed: invalid app password"));

    const { cert, key } = generateSelfSignedCertificate(["127.0.0.1", "localhost"]);
    const server = start(
      0,
      {
        testSmtpFn,
        testImapFn,
      },
      "127.0.0.1",
      {
        enabled: true,
        source: "self-signed",
        generated: true,
        cert,
        key,
        certPath: join(tempDir, "cert.pem"),
        keyPath: join(tempDir, "key.pem"),
        fingerprint256: "email-ui-e2e-fp",
        validTo: "2027-12-31T00:00:00.000Z",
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
      args: process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
    });
    const pageErrors: string[] = [];

    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      const page = await context.newPage();
      page.on("pageerror", (err) => pageErrors.push(err.message));

      // Unlock vault and open Settings modal
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.fill("#passphrase-input", PASS);
      await page.click("#unlock-submit-button");
      await page.waitForSelector("#overview-screen:not([hidden])", { timeout: 15_000 });

      await page.click("#open-settings-button");
      await page.waitForSelector('#settings-modal-backdrop:not([hidden]) #settings-form[data-loaded="true"]', {
        timeout: 10_000,
      });

      // Scroll to the Email Transport card
      await page.locator("#settings-email-card").scrollIntoViewIfNeeded();

      // AC-6: Tooltips exist on alias strategy, alias domain/prefix, and auto-confirm
      const strategyTip = await page.getAttribute('#settings-email-card button[aria-label="Per-broker alias strategy help"]', "data-tooltip");
      const domainTip = await page.getAttribute('#settings-email-card button[aria-label="Alias domain override help"]', "data-tooltip");
      const autoConfirmTip = await page.getAttribute('#settings-email-card button[aria-label="Auto-confirm links help"]', "data-tooltip");
      expect(strategyTip?.length).toBeGreaterThan(20);
      expect(domainTip?.length).toBeGreaterThan(20);
      expect(autoConfirmTip?.length).toBeGreaterThan(20);

      // Select Purelymail preset & fill user/from/password
      await page.selectOption("#setting-mail-preset", "purelymail");
      await page.fill("#setting-mail-username", "optout@example.net");
      await page.fill("#setting-mail-from", "optout@example.net");
      await page.fill("#setting-mail-password", "app-pw-e2e-test");

      // AC-6: Purelymail defaults to symbolic_subaddress -> preview updates & prefix field is hidden
      expect(await page.textContent("#email-alias-preview")).toContain("optout_spokeo@example.net");
      expect(await page.isHidden("#setting-mail-alias-prefix-wrap")).toBe(true);
      expect(await page.isVisible("#setting-mail-alias-domain-wrap")).toBe(true);

      // Switch to plus_subaddress -> preview updates, prefix still hidden
      await page.selectOption("#setting-mail-alias-strategy", "plus_subaddress");
      expect(await page.textContent("#email-alias-preview")).toContain("optout+spokeo@example.net");
      expect(await page.isHidden("#setting-mail-alias-prefix-wrap")).toBe(true);

      // Switch to domain_prefix -> prefix field becomes visible and drives preview
      await page.selectOption("#setting-mail-alias-strategy", "domain_prefix");
      expect(await page.isVisible("#setting-mail-alias-prefix-wrap")).toBe(true);
      await page.fill("#setting-mail-alias-prefix", "rm");
      await page.fill("#setting-mail-alias-domain", "alias.example.net");
      expect(await page.textContent("#email-alias-preview")).toContain("rm-spokeo@alias.example.net");

      // Switch to none -> both alias domain & prefix hidden, preview shows base address
      await page.selectOption("#setting-mail-alias-strategy", "none");
      expect(await page.isHidden("#setting-mail-alias-domain-wrap")).toBe(true);
      expect(await page.isHidden("#setting-mail-alias-prefix-wrap")).toBe(true);
      expect(await page.textContent("#email-alias-preview")).toContain("optout@example.net");

      // Restore symbolic_subaddress for test clicks
      await page.selectOption("#setting-mail-alias-strategy", "symbolic_subaddress");
      await page.fill("#setting-mail-alias-domain", "");

      // AC-5: Clicking Test SMTP renders inline green feedback directly inside #settings-email-card
      await page.click("#test-smtp-button");
      await page.waitForFunction(
        () => {
          const el = document.querySelector("#settings-email-card #email-test-feedback");
          return Boolean(el && !(el as HTMLElement).hidden && el.className.includes("callout-emerald"));
        },
        { timeout: 10_000 },
      );
      const smtpClass = await page.getAttribute("#email-test-feedback", "class");
      const smtpRole = await page.getAttribute("#email-test-feedback", "role");
      const smtpText = await page.textContent("#email-test-feedback");
      expect(smtpClass).toContain("callout-emerald");
      expect(smtpRole).toBe("status");
      expect(smtpText).toContain("SMTP verified (smtp.purelymail.com:465)");

      // AC-5: Clicking Test IMAP when auth fails renders inline red failure feedback in the same spot
      await page.click("#test-imap-button");
      await page.waitForFunction(
        () => {
          const el = document.getElementById("email-test-feedback");
          return Boolean(el && !el.hidden && el.className.includes("callout-danger"));
        },
        { timeout: 10_000 },
      );
      const imapText = await page.textContent("#email-test-feedback");
      expect(imapText).toContain("IMAP test failed");
      expect(imapText).toContain("Authentication failed");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 45_000);
});
