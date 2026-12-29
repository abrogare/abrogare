import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LocalEncryptedFileStore,
  SmtpTransportError,
  findPlaywrightChromiumExecutable,
  type CustomBroker,
  type PersonRecord,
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
    if (tempDir) await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

      // Spec 033: a mailbox without a clear Sent folder still works for replies, and the test says so.
      const inbox = { ok: true as const, host: "imap.purelymail.com", port: 993, mailbox: "INBOX" };
      for (const [result, note] of [
        [{ ...inbox, sentFolder: "Sent" }, 'Sent letters will be saved in "Sent".'],
        [inbox, "No clear Sent folder was found, so sent letters will not be saved in this mailbox."],
      ] as const) {
        testImapFn.mockResolvedValue(result);
        await page.click("#test-imap-button");
        await page.waitForFunction(
          (text) => document.getElementById("email-test-feedback")?.textContent?.includes(text),
          note,
          { timeout: 10_000 },
        );
        expect(await page.getAttribute("#email-test-feedback", "class")).toContain("callout-emerald");
      }

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 45_000);

  type LetterRoute = "email-draft" | "email-send";
  type LetterRequest = {
    kind?: string;
    candidateId?: string;
    jurisdictionId?: string;
    referenceId?: string;
    previewId?: string;
    expectedComplianceEmail?: string;
  };

  /** Seeds a Washington member, unlocks the real UI, and records each letter it drafts or sends. */
  async function openUi(
    brokerRunHistory: PersonRecord["brokerRunHistory"],
    customBrokers: CustomBroker[] = [],
  ) {
    const executablePath = resolveE2eBrowserExecutable();
    expect(executablePath, "Chromium binary must be available for Playwright UI E2E").toBeTruthy();

    const address = (city: string, state: string, zip: string) => ({
      street: "1 Example St",
      city,
      state,
      zip,
      country: "US",
    });
    const store = new LocalEncryptedFileStore(storePath, PASS);
    await store.save({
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
          brokerRunHistory,
          dismissedCandidates: [],
        },
      ],
      relationships: [],
      customBrokers,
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
    const browser = await chromium.launch({
      headless: true,
      executablePath,
      args: process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
    });
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("dialog", (dialog) => void dialog.accept());

    const drafts: LetterRequest[] = [];
    const sends: LetterRequest[] = [];
    const held: Partial<Record<LetterRoute, Promise<void>>> = {};
    for (const [name, seen] of [["email-draft", drafts], ["email-send", sends]] as const) {
      await page.route(`**/${name}`, async (route) => {
        seen.push(route.request().postDataJSON());
        await held[name];
        await route.continue();
      });
    }

    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, {
      waitUntil: "domcontentloaded",
    });
    await page.fill("#passphrase-input", PASS);
    await page.click("#unlock-submit-button");
    await page.waitForSelector("#overview-screen:not([hidden])", { timeout: 15_000 });

    return {
      page,
      pageErrors,
      sendSmtpEmailFn,
      drafts,
      sends,
      /** Holds back a route's requests until the returned function is called. */
      hold(name: LetterRoute) {
        let release = () => {};
        held[name] = new Promise((resolve) => (release = resolve));
        return () => release();
      },
      storedRequest: async (brokerId: string) =>
        (await store.load()).people[0]?.brokerRunHistory[brokerId]?.emailRequest,
      async close() {
        await browser.close();
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      },
    };
  }

  const OREGON_LAW = "Oregon Consumer Privacy Act";
  const GENERAL_LAW = "Broker privacy policy";

  it("Spec 028 AC-7: Brokers & Runs sends and records the letter shown in the preview", async () => {
    const listing = (candidateId: string, city: string, state: string) => ({
      candidateId,
      profileUrl: `https://www.spokeo.com/Riley-Synthetic/${candidateId}`,
      observedName: "Riley Synthetic",
      observedCity: city,
      observedState: state,
      observedRelatives: [],
      priorAddresses: [],
      score: 0.85,
      matchedFields: ["name", "city", "state"],
      signals: [],
    });
    const ui = await openUi({
      spokeo: {
        lastRunAt: "2026-12-18T12:00:00.000Z",
        lastStatus: "found",
        pendingMatches: {
          capturedAt: "2026-12-18T12:00:00.000Z",
          candidates: [listing("cand-or", "Portland", "OR"), listing("cand-ca", "Fresno", "CA")],
        },
      },
    });
    const { page, drafts, sends, sendSmtpEmailFn } = ui;

    try {
      await page.click('[data-nav="brokers"]');
      await page.click('[data-review-broker="spokeo"]');
      await page.waitForSelector("#review-modal-backdrop:not([hidden])");

      const section = page.locator("#email-deletion-section");
      const letter = section.locator(".email-draft-body");
      const law = section.locator("select");
      const send = section.locator("button", { hasText: "Send via SMTP" });
      const draftButtons = page.locator("#review-modal-body button", { hasText: "Draft Deletion Email" });
      const letterFor = (candidateId: string) => letter.filter({ hasText: `Riley-Synthetic/${candidateId}` });

      // The law inferred for one listing is not carried over to the next.
      await draftButtons.nth(0).click();
      await letterFor("cand-").waitFor();
      await draftButtons.nth(1).click();
      await expect.poll(() => drafts.length).toBe(2);
      await letterFor(drafts[1]!.candidateId!).waitFor();
      const drafted = drafts.map((request) => request.candidateId);
      expect([...drafted].sort()).toEqual(["cand-ca", "cand-or"]);
      expect(drafts.map((request) => request.jurisdictionId)).toEqual([undefined, undefined]);
      const buttonFor = (candidateId: string) => draftButtons.nth(drafted.indexOf(candidateId));

      // A refused choice leaves no older letter behind to send by mistake.
      await law.selectOption("us-ca");
      await page.getByText(/require a current California residential address/).first().waitFor();
      expect(drafts).toHaveLength(3);
      expect(await letter.count()).toBe(0);
      expect(await send.count()).toBe(0);

      // Nothing can be sent while the letter for a new choice is still loading.
      const releaseDraft = ui.hold("email-draft");
      await law.selectOption("us-or");
      await expect.poll(() => drafts.length).toBe(4);
      expect(await send.count()).toBe(0);
      releaseDraft();
      await letter.filter({ hasText: OREGON_LAW }).waitFor();

      // With the menu on Auto-detect, the law in the preview is still the one sent.
      await law.selectOption("");
      await expect.poll(() => drafts.length).toBe(5);
      await letter.waitFor();
      await buttonFor("cand-or").click();
      await letterFor("cand-or").filter({ hasText: OREGON_LAW }).waitFor();
      const previewRef = (await letter.innerText()).match(/req-[0-9a-f]{8}/)![0];
      const releaseSend = ui.hold("email-send");
      await send.click();
      await expect.poll(() => sends.length).toBe(1);
      expect(sends[0]).toMatchObject({ candidateId: "cand-or", jurisdictionId: "us-or" });
      // The server refuses the send if the broker's address is no longer the one shown.
      expect(sends[0]!.expectedComplianceEmail).toMatch(/@/);
      expect(await section.innerText()).toContain(sends[0]!.expectedComplianceEmail);

      // A letter drafted during that send is still there when the send finishes.
      await buttonFor("cand-ca").click();
      await letterFor("cand-ca").filter({ hasText: GENERAL_LAW }).waitFor();
      releaseSend();
      await page.getByText("Removal email sent via SMTP").first().waitFor();
      expect(sendSmtpEmailFn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sendSmtpEmailFn.mock.calls)).toContain(OREGON_LAW);
      // The reference must match too, or a letter marked sent by hand can't be matched to a reply.
      expect(JSON.stringify(sendSmtpEmailFn.mock.calls)).toContain(previewRef);
      expect(await ui.storedRequest("spokeo")).toMatchObject({
        ref: previewRef,
        jurisdictionId: "us-or",
        observedTarget: { candidateId: "cand-or" },
      });
      await send.waitFor({ timeout: 10_000 });
      await letterFor("cand-ca").waitFor({ timeout: 10_000 });

      // Marking it sent records this listing, not the first one in the list.
      await section.locator("button", { hasText: "Mark as Sent" }).click();
      await page.getByText("Email request marked sent.").first().waitFor();
      expect(await ui.storedRequest("spokeo")).toMatchObject({
        jurisdictionId: "us-general",
        observedTarget: { candidateId: "cand-ca" },
      });
      expect(ui.pageErrors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, 60_000);

  it("Spec 028 AC-7: the Broker Directory sends and records the letter shown in the preview", async () => {
    const brokerId = "custom-acme-data";
    const original = {
      ref: "req-0a1b2c3d",
      state: "sent" as const,
      sentAt: "2026-12-01T00:00:00.000Z",
      dueAt: "2027-01-20T00:00:00.000Z",
      refusalCount: 0,
      lastUpdatedAt: "2026-12-01T00:00:00.000Z",
      jurisdictionId: "us-or",
    };
    const ui = await openUi(
      { [brokerId]: { lastRunAt: original.sentAt, lastStatus: "submitted", emailRequest: original } },
      [
        {
          id: brokerId,
          name: "Acme Data",
          complianceEmail: "privacy@acme-data.example",
          createdAt: original.sentAt,
          updatedAt: original.sentAt,
        },
      ],
    );
    const { page, drafts, sends, sendSmtpEmailFn } = ui;

    try {
      await page.click('[data-nav="directory"]');
      await page.click('[data-dir-tier="custom"]');
      const manage = page.getByRole("button", { name: "Manage Email Request" });
      const generate = page.locator("#registry-email-generate-btn");
      const law = page.locator("#registry-email-jurisdiction");
      const kind = page.locator("#registry-email-kind");
      const letter = page.locator("#registry-email-body");
      const send = page.locator("#registry-email-send-smtp-btn");

      await manage.click();
      await page.check("#registry-email-ack-input");
      await generate.click();
      await send.waitFor();
      expect(await letter.inputValue()).toContain(OREGON_LAW);

      // The old letter can't be sent while its replacement loads, or after that is refused.
      const release = ui.hold("email-draft");
      await law.selectOption("us-ca");
      await generate.click();
      await expect.poll(() => drafts.length).toBe(2);
      expect(await send.isVisible()).toBe(false);
      release();
      await page.waitForSelector("#registry-email-error:not([hidden])");
      expect(await send.isVisible()).toBe(false);

      // Changing the menus without drafting again does not change what is sent.
      await law.selectOption("us-or");
      await generate.click();
      await send.waitFor();
      await law.selectOption("us-general");
      await kind.selectOption("final_notice");
      await send.click();
      await page.getByText("Sent deletion email to Acme Data").first().waitFor();
      expect(sends).toHaveLength(1);
      expect(sends[0]).toMatchObject({
        kind: "overdue_reminder",
        jurisdictionId: "us-or",
        referenceId: original.ref,
        expectedComplianceEmail: "privacy@acme-data.example",
      });
      expect(JSON.stringify(sendSmtpEmailFn.mock.calls)).toContain(OREGON_LAW);
      expect(await ui.storedRequest(brokerId)).toMatchObject({
        state: "sent",
        jurisdictionId: "us-or",
        dueAt: original.dueAt,
      });

      // Reopening starts from Auto-detect, and a final notice sent by hand is recorded as one.
      await manage.click();
      await page.check("#registry-email-ack-input");
      await kind.selectOption("final_notice");
      await generate.click();
      await letter.waitFor();
      await page.click("#registry-email-mark-sent-btn");
      await page.getByText("Marked Acme Data request as sent").first().waitFor();
      expect(await ui.storedRequest(brokerId)).toMatchObject({
        state: "final_notice_sent",
        jurisdictionId: "us-or",
        sentAt: original.sentAt,
      });
      expect(ui.pageErrors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, 60_000);

  it.each(["Brokers & Runs", "the Broker Directory"])(
    "Spec 032 AC-4: %s warns after an unclear send, and sends again only with a new confirmation",
    async (screen) => {
      const at = "2026-12-01T00:00:00.000Z";
      const request = {
        ref: "req-0a1b2c3d",
        state: "sent" as const,
        sentAt: at,
        dueAt: "2027-01-20T00:00:00.000Z",
        refusalCount: 0,
        lastUpdatedAt: at,
      };
      const isDirectory = screen === "the Broker Directory";
      const brokerId = isDirectory ? "custom-acme-data" : "spokeo";
      const listing = {
        candidateId: "cand-or",
        profileUrl: "https://www.spokeo.com/Riley-Synthetic/cand-or",
        observedName: "Riley Synthetic",
        observedCity: "Portland",
        observedState: "OR",
        observedRelatives: [],
        priorAddresses: [],
        score: 0.85,
        matchedFields: ["name", "city", "state"],
        signals: [],
      };
      const ui = await openUi(
        {
          [brokerId]: isDirectory
            ? { lastRunAt: at, lastStatus: "submitted", emailRequest: request }
            : { lastRunAt: at, lastStatus: "found", pendingMatches: { capturedAt: at, candidates: [listing] } },
        },
        isDirectory
          ? [{ id: brokerId, name: "Acme Data", complianceEmail: "privacy@acme-data.example", createdAt: at, updatedAt: at }]
          : [],
      );
      const { page, sends, sendSmtpEmailFn } = ui;
      sendSmtpEmailFn.mockRejectedValueOnce(new SmtpTransportError("Connection closed", { mayHaveSent: true }));

      try {
        const dialog = page.locator(isDirectory ? "#registry-email-modal-backdrop" : "#review-modal-backdrop");
        const warning = dialog.locator(".callout", { hasText: "A letter to this broker may have been sent" });
        const button = (name: string) => dialog.getByRole("button", { name, exact: true });
        const draft = isDirectory
          ? page.locator("#registry-email-generate-btn")
          : dialog.locator("button", { hasText: "Draft Deletion Email" }).first();
        if (isDirectory) {
          await page.click('[data-nav="directory"]');
          await page.click('[data-dir-tier="custom"]');
          await page.getByRole("button", { name: "Manage Email Request" }).click();
          await page.check("#registry-email-ack-input");
        } else {
          await page.click('[data-nav="brokers"]');
          await page.click('[data-review-broker="spokeo"]');
        }

        await draft.click();
        await button("Send via SMTP").waitFor({ timeout: 10_000 });
        expect(await warning.isVisible()).toBe(false);
        await button("Send via SMTP").click();
        await page.getByText(/The email may have been sent/).first().waitFor({ timeout: 10_000 });

        await draft.click();
        await warning.waitFor({ timeout: 10_000 });
        expect(await button("Send via SMTP").count()).toBe(0);
        expect(sendSmtpEmailFn).toHaveBeenCalledTimes(1);

        await button("Send Again").click();
        await expect.poll(async () => (await ui.storedRequest(brokerId))?.transport, { timeout: 10_000 }).toBe("smtp");
        expect(sendSmtpEmailFn).toHaveBeenCalledTimes(2);
        expect(sends.map((sent) => typeof sent.previewId)).toEqual(["string", "string"]);
        expect(sends[1]!.previewId).not.toBe(sends[0]!.previewId);
        expect(ui.pageErrors).toEqual([]);
      } finally {
        await ui.close();
      }
    },
    60_000,
  );
});
