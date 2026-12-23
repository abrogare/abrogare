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

  it("Spec 028 AC-7: SMTP sends the law shown in the preview, and an inferred law never carries to another listing", async () => {
    const executablePath = resolveE2eBrowserExecutable();
    expect(executablePath, "Chromium binary must be available for Playwright UI E2E").toBeTruthy();

    const listing = (candidateId: string, city: string, state: string) => ({
      candidateId,
      profileUrl: `https://www.spokeo.com/Riley-Synthetic/${candidateId}`,
      observedName: "Riley Synthetic",
      observedCity: city,
      observedState: state,
      score: 0.85,
      matchedFields: ["name", "city", "state"],
      signals: [],
    });
    const address = (city: string, state: string, zip: string) => ({
      street: "1 Example St",
      city,
      state,
      zip,
      country: "US",
    });
    await new LocalEncryptedFileStore(storePath, PASS).save({
      people: [
        {
          id: "55555555-5555-4555-8555-555555555555",
          firstName: "Riley",
          lastName: "Synthetic",
          formerNames: [],
          dateOfBirth: "1990-01-01",
          addresses: [
            address("Seattle", "WA", "98101"),
            address("Portland", "OR", "97201"),
            address("Fresno", "CA", "93701"),
          ],
          emails: ["riley@example.com"],
          phones: [],
          brokerRunHistory: {
            spokeo: {
              lastRunAt: "2026-12-18T12:00:00.000Z",
              lastStatus: "found",
              pendingMatches: {
                capturedAt: "2026-12-18T12:00:00.000Z",
                candidates: [listing("cand-or", "Portland", "OR"), listing("cand-ca", "Fresno", "CA")],
              },
            },
          },
          dismissedCandidates: [],
        },
      ],
      relationships: [],
      settings: {
        builtinSolverEnabled: false,
        emailTransport: {
          smtpHost: "smtp.example.com",
          smtpPort: 465,
          smtpSecurity: "tls",
          username: "optout@example.com",
          fromAddress: "optout@example.com",
          password: "test-pw",
          aliasStrategy: "symbolic_subaddress",
          maxEmailsPerDay: 15,
        },
      },
    });

    const sendSmtpEmailFn = vi.fn().mockResolvedValue({
      messageId: "<ui-law@example.com>",
      acceptedAt: "2026-12-23T12:00:00.000Z",
      serverResponse: "250 OK",
    });
    const server = start(0, { sendSmtpEmailFn, enableBackgroundWorker: false }, "127.0.0.1");
    await new Promise<void>((resolveListen) => {
      if (server.listening) resolveListen();
      else server.once("listening", () => resolveListen());
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const browser = await chromium.launch({
      headless: true,
      executablePath,
      args: process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
    });

    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("dialog", (dialog) => void dialog.accept());
      const draftRequests: Array<{ candidateId?: string; jurisdictionId?: string }> = [];
      let holdDrafts = Promise.resolve();
      await page.route("**/email-draft", async (route) => {
        draftRequests.push(route.request().postDataJSON());
        await holdDrafts;
        await route.continue();
      });

      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.fill("#passphrase-input", PASS);
      await page.click("#unlock-submit-button");
      await page.waitForSelector("#overview-screen:not([hidden])", { timeout: 15_000 });
      await page.click('[data-nav="brokers"]');
      await page.click('[data-review-broker="spokeo"]');
      await page.waitForSelector("#review-modal-backdrop:not([hidden])");

      const letter = page.locator("#email-deletion-section .email-draft-body");
      const law = page.locator("#email-deletion-section select");
      const send = page.locator("#email-deletion-section button", { hasText: "Send via SMTP" });
      const draftButtons = page.locator("#review-modal-body button", { hasText: "Draft Deletion Email" });
      const oregonLaw = "Oregon Consumer Privacy Act";
      const generalLaw = "Broker privacy policy";

      await draftButtons.nth(0).click();
      await letter.filter({ hasText: /Riley-Synthetic\/cand-/ }).waitFor();
      await draftButtons.nth(1).click();
      await expect.poll(() => draftRequests.length).toBe(2);
      expect(draftRequests.map((request) => request.candidateId).sort()).toEqual(["cand-ca", "cand-or"]);
      expect(draftRequests.map((request) => request.jurisdictionId)).toEqual([undefined, undefined]);
      await letter
        .filter({ hasText: draftRequests[1]!.candidateId === "cand-or" ? oregonLaw : generalLaw })
        .waitFor();

      // A refused choice leaves no older letter behind to send by mistake.
      await law.selectOption("us-ca");
      await expect.poll(() => draftRequests.length).toBe(3);
      await expect.poll(() => letter.count()).toBe(0);
      expect(await send.count()).toBe(0);

      await law.selectOption("us-general");
      await letter.filter({ hasText: generalLaw }).waitFor();

      // Nothing can be sent while the letter for a new choice is still loading.
      let release = () => {};
      holdDrafts = new Promise((resolve) => (release = resolve));
      await law.selectOption("us-or");
      await expect.poll(() => draftRequests.length).toBe(5);
      expect(await send.count()).toBe(0);
      release();
      await letter.filter({ hasText: oregonLaw }).waitFor();
      await send.click();
      // Wait for the saved result: cleanup deletes the store, and the server is still writing until then.
      await page.getByText("Removal email sent via SMTP").first().waitFor();
      expect(sendSmtpEmailFn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sendSmtpEmailFn.mock.calls)).toContain(oregonLaw);
      const [saved] = (await new LocalEncryptedFileStore(storePath, PASS).load()).people;
      expect(saved?.brokerRunHistory.spokeo?.emailRequest?.jurisdictionId).toBe("us-or");
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 45_000);
});
