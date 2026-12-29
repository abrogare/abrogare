import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page, type Route } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LocalEncryptedFileStore, findPlaywrightChromiumExecutable, type PeopleStore } from "@abrogare/core";
import { start } from "./server.js";
import { generateSelfSignedCertificate } from "./tls.js";

const PASS = "spec031-e2e-passphrase-2026!!";
const PERSON_ID = "00000000-0000-4000-8000-000000000031";
/** Synthetic marker in every household field, so one scan finds any leftover. */
const CANARY = "canaryzq";
const PHONE = "555-019-0031";
const FIFTEEN_MINUTES = 15 * 60_000;

/** A promise the test settles by hand, to hold a response open across a lock. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Lets the real response finish, then holds it back until `release` is called. */
async function holdResponse(page: Page, url: string): Promise<{ held: Promise<void>; release: () => Promise<void> }> {
  const reached = gate();
  const released = gate();
  const delivered = gate();
  await page.route(url, async (route: Route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    reached.open();
    await released.opened;
    await route.fulfill({ response });
    delivered.open();
  }, { times: 1 });
  return {
    held: reached.opened,
    release: async () => {
      released.open();
      await delivered.opened;
      // Let the page run the handlers that were waiting on this response.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    },
  };
}

/** Everything a person at the browser could read, plus what the closed dialogs still hold. */
async function inspect(page: Page): Promise<{ lockScreen: boolean; shell: boolean; open: string[]; leaks: string[] }> {
  return page.evaluate(
    ({ needles }) => {
      const leaks: string[] = [];
      const check = (where: string, text: string): void => {
        const lower = text.toLowerCase();
        if (needles.some((needle) => lower.includes(needle))) leaks.push(where);
      };
      check("visible page text", document.body.innerText);
      const dialogs = [...document.querySelectorAll<HTMLElement>(".modal-backdrop")];
      for (const dialog of dialogs) {
        check(`${dialog.id} text`, dialog.textContent ?? "");
        for (const node of dialog.querySelectorAll<HTMLElement>("*")) {
          const name = `${dialog.id} ${node.id || node.dataset.field || node.tagName}`;
          if (
            node instanceof HTMLInputElement ||
            node instanceof HTMLTextAreaElement ||
            node instanceof HTMLSelectElement
          ) {
            check(`${name} value`, node.value);
          }
          for (const attr of ["href", "src", "title"]) check(`${name} ${attr}`, node.getAttribute(attr) ?? "");
        }
      }
      return {
        lockScreen: !(document.getElementById("unlock-screen") as HTMLElement).hidden,
        shell: !(document.getElementById("app-shell") as HTMLElement).hidden,
        open: dialogs.filter((dialog) => !dialog.hidden).map((dialog) => dialog.id),
        leaks: [...new Set(leaks)],
      };
    },
    { needles: [CANARY, PHONE] },
  );
}

const LOCKED_AND_CLEAN = { lockScreen: true, shell: false, open: [], leaks: [] };

describe("Spec 031: PII dialogs close and clear when the vault locks", () => {
  const tls = generateSelfSignedCertificate(["127.0.0.1", "localhost"]);
  const savedEnv: Record<string, string | undefined> = {};
  const cleanups: (() => Promise<void>)[] = [];
  let browser: Browser;
  let tempDir = "";

  beforeAll(async () => {
    browser = await chromium.launch({
      headless: true,
      executablePath: findPlaywrightChromiumExecutable() ?? chromium.executablePath(),
      args: process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "abrogare-vault-lock-"));
    const env: Record<string, string | undefined> = {
      BWS_ACCESS_TOKEN: undefined,
      ABROGARE_BWS_SECRET_ID: undefined,
      ABROGARE_WEB_STORE_PATH: join(tempDir, "household.enc.json"),
      ABROGARE_DATA_DIR: tempDir,
    };
    for (const [key, value] of Object.entries(env)) {
      savedEnv[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new LocalEncryptedFileStore(join(tempDir, "household.enc.json"), PASS).save({
      people: [
        {
          id: PERSON_ID,
          firstName: "Canaryzqfirst",
          lastName: "Canaryzqlast",
          formerNames: ["Canaryzqformer"],
          emails: ["canaryzq@example.com"],
          phones: [PHONE],
          addresses: [{ street: "31 Canaryzq Way", city: "Los Angeles", state: "CA", zip: "90001", country: "US" }],
          notes: "canaryzq note",
          brokerRunHistory: {
            usphonebook: {
              lastRunAt: "2026-12-18T12:00:00.000Z",
              lastStatus: "dry_run_match_found",
              pendingMatches: {
                capturedAt: "2026-12-18T12:00:00.000Z",
                candidates: [
                  {
                    candidateId: "e2e-canary-cand-1",
                    profileUrl: "https://www.usphonebook.com/canaryzq/e2e-canary-cand-1",
                    observedName: "Canaryzqfirst Canaryzqlast",
                    observedCity: "Los Angeles",
                    observedState: "CA",
                    observedZip: "90001",
                    observedRelatives: [],
                    priorAddresses: [],
                    score: 0.85,
                    matchedFields: ["name"],
                    signals: [{ field: "name", weight: 0.45, matched: true, observed: "Canaryzqfirst Canaryzqlast" }],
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
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function serve(sessionIdleTimeoutMs: number, createBwsStore?: () => PeopleStore): Promise<string> {
    const options = { sessionIdleTimeoutMs, ...(createBwsStore ? { createBwsStore } : {}) };
    const server = start(0, options, "127.0.0.1", {
      enabled: true,
      source: "self-signed",
      cert: tls.cert,
      key: tls.key,
      certPath: join(tempDir, "cert.pem"),
      keyPath: join(tempDir, "key.pem"),
      generated: true,
      fingerprint256: "synthetic",
      validTo: "2099-01-01T00:00:00.000Z",
    });
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    if (!server.listening) await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    return `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function newContext(): Promise<BrowserContext> {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    cleanups.push(async () => {
      // Handlers still running when a test ends would otherwise fail on the closed browser.
      for (const page of context.pages()) await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    });
    return context;
  }

  async function submitPassphrase(page: Page): Promise<void> {
    await page.fill("#passphrase-input", PASS);
    await page.click("#unlock-submit-button");
    await page.waitForSelector("#app-shell:not([hidden])", { timeout: 15_000 });
    await page.waitForSelector("#people-grid .member-card", { state: "attached", timeout: 15_000 });
  }

  /** Opens and unlocks a tab. `fakeClock` lets a test move that tab's timers by hand. */
  async function openTab(
    baseUrl: string,
    options: { context?: BrowserContext; fakeClock?: boolean; unlocked?: boolean } = {},
  ): Promise<{ page: Page; pageErrors: string[] }> {
    const page = await (options.context ?? (await newContext())).newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    if (options.fakeClock) await page.clock.install();
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    if (options.unlocked) await page.waitForSelector("#people-grid .member-card", { state: "attached" });
    else await submitPassphrase(page);
    await page.waitForLoadState("networkidle");
    return { page, pageErrors };
  }

  /** Clicks a member card's button even while another view or dialog covers it. */
  async function clickMemberButton(page: Page, label: "Edit" | "Delete"): Promise<void> {
    await page.evaluate((text) => {
      const buttons = [...document.querySelectorAll<HTMLButtonElement>("#people-grid button")];
      buttons.find((button) => button.textContent === text)?.click();
    }, label);
  }

  async function openDirectoryDraftDialog(page: Page): Promise<void> {
    await page.evaluate(() => (document.querySelector('[data-nav="directory"]') as HTMLElement).click());
    const draftButton = page.locator("#dir-list button", { hasText: "Draft Deletion Email" }).first();
    await draftButton.waitFor({ state: "visible", timeout: 15_000 });
    await draftButton.click();
  }

  async function generateDirectoryDraft(page: Page): Promise<void> {
    await page.waitForSelector("#registry-email-modal-backdrop:not([hidden])");
    await page.check("#registry-email-ack-input");
    await page.click("#registry-email-generate-btn");
  }

  async function waitForLockScreen(page: Page, timeout = 15_000): Promise<void> {
    await page.waitForSelector("#unlock-screen:not([hidden])", { timeout });
  }

  it("Spec 031 AC-2, AC-3, AC-4: an idle tab closes and clears an open draft and person editor by itself", async () => {
    const { page, pageErrors } = await openTab(await serve(6_000));
    await openDirectoryDraftDialog(page);
    await generateDirectoryDraft(page);
    await page.waitForSelector("#registry-email-preview-wrap:not([hidden])");
    await clickMemberButton(page, "Edit");

    const before = await inspect(page);
    expect(before.open).toEqual(expect.arrayContaining(["person-modal-backdrop", "registry-email-modal-backdrop"]));
    expect(before.leaks).toEqual(
      expect.arrayContaining([
        "person-modal-backdrop emails-input value",
        "registry-email-modal-backdrop registry-email-body value",
      ]),
    );

    await waitForLockScreen(page);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-2: checks at least every 60 s, only through the status endpoint, and keeps a live session open", async () => {
    const { page } = await openTab(await serve(FIFTEEN_MINUTES), { fakeClock: true });
    await clickMemberButton(page, "Edit");
    const apiCalls: string[] = [];
    page.on("request", (req) => apiCalls.push(new URL(req.url()).pathname));

    for (let minute = 1; minute <= 3; minute += 1) {
      const answered = page.waitForResponse("**/api/unlock/status");
      await page.clock.runFor(60_000);
      await answered;
      await page.waitForLoadState("networkidle");
    }

    expect(apiCalls.length).toBeGreaterThanOrEqual(3);
    // Any other endpoint would count as activity and stop the vault from ever idling out.
    expect(new Set(apiCalls)).toEqual(new Set(["/api/unlock/status"]));
    expect((await inspect(page)).open).toEqual(["person-modal-backdrop"]);
  }, 60_000);

  it("Spec 031 AC-2: a slow answer does not stretch the 60 s between checks", async () => {
    const { page } = await openTab(await serve(FIFTEEN_MINUTES), { fakeClock: true });
    const slowCheck = await holdResponse(page, "**/api/unlock/status");
    await page.clock.runFor(60_000);
    await slowCheck.held;
    await page.clock.runFor(9_000);
    await slowCheck.release();
    await page.waitForTimeout(100);

    const next = page.waitForRequest("**/api/unlock/status", { timeout: 5_000 });
    await page.clock.runFor(51_000);
    await next;
  }, 60_000);

  it("Spec 031 AC-2: re-checks within 1 s of the deadline and follows a deadline that other activity moved", async () => {
    const { page } = await openTab(await serve(FIFTEEN_MINUTES), { fakeClock: true });
    const answers = [5_000, 8_000, 30_000];
    await page.route("**/api/unlock/status", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, idleRemainingMs: answers.shift() ?? FIFTEEN_MINUTES } });
    });
    await clickMemberButton(page, "Edit");

    for (const elapsed of [60_000, 6_000, 9_000, 31_000]) {
      const answered = page.waitForResponse("**/api/unlock/status", { timeout: 5_000 });
      await page.clock.runFor(elapsed);
      await answered;
      await page.waitForLoadState("networkidle");
    }
    expect((await inspect(page)).open).toEqual(["person-modal-backdrop"]);
  }, 60_000);

  it.each([
    { failure: "is unreachable", url: "**/api/**", answer: (route: Route) => route.abort() },
    {
      failure: "is hidden behind a page that isn't Abrogare's",
      url: "**/api/unlock/status",
      answer: (route: Route) => route.fulfill({ contentType: "text/html", body: "<h1>Sign in to the network</h1>" }),
    },
  ])("Spec 031 AC-2: keeps the tab open while the server $failure, then locks once the deadline passes", async ({ url, answer }) => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES), { fakeClock: true });
    await clickMemberButton(page, "Edit");
    await page.route(url, answer);

    for (let minute = 1; minute <= 14; minute += 1) {
      const settled = Promise.race([page.waitForEvent("requestfinished"), page.waitForEvent("requestfailed")]);
      await page.clock.runFor(60_000);
      await settled;
      // The page must handle the answer and set its next timer before the clock moves on.
      await page.waitForTimeout(100);
    }
    expect((await inspect(page)).open).toEqual(["person-modal-backdrop"]);

    await page.clock.runFor(61_000);
    await waitForLockScreen(page);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(await page.isVisible("#passphrase-input")).toBe(true);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-2, AC-3, AC-6: a Bitwarden vault unlocks, clears itself when idle, and unlocks again", async () => {
    process.env.BWS_ACCESS_TOKEN = "token-value";
    process.env.ABROGARE_BWS_SECRET_ID = "synthetic-secret-id";
    const household = await new LocalEncryptedFileStore(join(tempDir, "household.enc.json"), PASS).load();
    const baseUrl = await serve(4_000, () => ({
      name: "synthetic-bws",
      load: async () => structuredClone(household),
      save: async () => {},
    }));
    const page = await (await newContext()).newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await page.goto(baseUrl);

    for (let round = 1; round <= 2; round += 1) {
      await page.click("#bws-unlock-button");
      await page.waitForSelector("#app-shell:not([hidden])");
      await page.waitForSelector("#people-grid .member-card", { state: "attached" });
      await clickMemberButton(page, "Edit");
      expect((await inspect(page)).open).toEqual(["person-modal-backdrop"]);
      await waitForLockScreen(page);
      expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    }
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it.each(["the 60 s check", "visibilitychange", "pageshow"])(
    "Spec 031 AC-2, AC-3, AC-4: a lock from another tab clears an open delete confirmation on %s",
    async (trigger) => {
      const baseUrl = await serve(FIFTEEN_MINUTES);
      const context = await newContext();
      const { page, pageErrors } = await openTab(baseUrl, { context, fakeClock: true });
      const { page: otherTab } = await openTab(baseUrl, { context, unlocked: true });
      await clickMemberButton(page, "Delete");
      expect((await inspect(page)).leaks).toContain("confirm-modal-backdrop text");

      await otherTab.click("#lock-button");
      await waitForLockScreen(otherTab);
      expect((await inspect(page)).open).toEqual(["confirm-modal-backdrop"]);

      if (trigger === "the 60 s check") await page.clock.runFor(60_000);
      else {
        await page.evaluate((type) => {
          (type === "pageshow" ? window : document).dispatchEvent(new Event(type));
        }, trigger);
      }
      await waitForLockScreen(page);
      expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
      expect(pageErrors).toEqual([]);
    },
    60_000,
  );

  it("Spec 031 AC-3: a session replaced by another client ends in cleanup, not a request loop", async () => {
    const baseUrl = await serve(FIFTEEN_MINUTES);
    const { page, pageErrors } = await openTab(baseUrl);
    await clickMemberButton(page, "Edit");

    // A second browser has its own cookie jar. Its unlock replaces the session, so this tab gets 401.
    const other = await (await newContext()).request.post(`${baseUrl}/api/unlock`, {
      data: { passphrase: PASS },
      headers: { Origin: baseUrl },
    });
    expect(other.status()).toBe(200);
    let requests = 0;
    page.on("request", () => {
      requests += 1;
    });
    await page.evaluate(() => (document.querySelector('[data-nav="household"]') as HTMLElement).click());

    await waitForLockScreen(page);
    await page.waitForTimeout(1_000);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(requests).toBeLessThan(20);

    await submitPassphrase(page);
    expect((await inspect(page)).lockScreen).toBe(false);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-3, AC-4: a dialog the cleanup doesn't know by name is closed and emptied too", async () => {
    const { page } = await openTab(await serve(FIFTEEN_MINUTES));
    await page.evaluate((canary) => {
      const dialog = document.createElement("div");
      dialog.id = "future-modal-backdrop";
      dialog.className = "modal-backdrop";
      const field = document.createElement("input");
      field.value = canary;
      dialog.append(field);
      document.body.append(dialog);
    }, CANARY);
    const before = await inspect(page);
    expect(before.open).toEqual(["future-modal-backdrop"]);
    expect(before.leaks).toContain("future-modal-backdrop INPUT value");

    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
  }, 60_000);

  it("Spec 031 AC-3: a lost session still locks the tab when the status check fails", async () => {
    const { page } = await openTab(await serve(FIFTEEN_MINUTES));
    await clickMemberButton(page, "Edit");
    await page.route("**/api/unlock/status", (route) => route.abort());
    await page.route("**/api/people", (route) => route.fulfill({ status: 423, json: { error: "locked" } }));
    await page.evaluate(() => (document.querySelector('[data-nav="household"]') as HTMLElement).click());

    await waitForLockScreen(page);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
  }, 60_000);

  it("Spec 031 AC-3: manual Lock shows the lock screen even when the next status check fails", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    await page.route("**/api/unlock/status", (route) => route.abort());
    await page.click("#lock-button");

    await waitForLockScreen(page);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-3: locking a new vault right after its first save asks for the passphrase, not for a new vault", async () => {
    await rm(join(tempDir, "household.enc.json"));
    const page = await (await newContext()).newPage();
    await page.goto(await serve(FIFTEEN_MINUTES), { waitUntil: "domcontentloaded" });
    await page.fill("#passphrase-input", PASS);
    await page.fill("#confirm-passphrase-input", PASS);
    await page.click("#unlock-submit-button");
    await page.waitForSelector("#app-shell:not([hidden])", { timeout: 15_000 });
    await page.waitForLoadState("networkidle");
    // The first save creates the vault file, after this tab last asked for the status.
    const saved = await page.evaluate(async () => {
      const res = await fetch("/api/people", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ firstName: "Canaryzqfirst", lastName: "Canaryzqlast" }),
      });
      return res.ok;
    });
    expect(saved).toBe(true);

    await page.click("#lock-button");
    await waitForLockScreen(page);
    await page.waitForSelector("#confirm-passphrase-row", { state: "hidden", timeout: 5_000 });
    expect(await page.textContent("#unlock-submit-button")).toBe("Unlock Vault");
    expect(await page.textContent("#toast-container")).toContain("Vault locked");
    await submitPassphrase(page);
  }, 60_000);

  it("Spec 031 AC-3: manual Lock shows the lock screen without waiting for a status check that hangs", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    const hanging = gate();
    await page.route("**/api/unlock/status", async (route) => {
      await hanging.opened;
      await route.continue();
    });
    await page.click("#lock-button");

    await waitForLockScreen(page, 5_000);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    hanging.open();
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-3: Lock says the vault is still open when another browser has taken over the session", async () => {
    const baseUrl = await serve(FIFTEEN_MINUTES);
    const { page, pageErrors } = await openTab(baseUrl);
    const other = await (await newContext()).request.post(`${baseUrl}/api/unlock`, {
      data: { passphrase: PASS },
      headers: { Origin: baseUrl },
    });
    expect(other.status()).toBe(200);
    await page.click("#lock-button");

    await waitForLockScreen(page);
    await page.waitForLoadState("networkidle");
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(await page.locator("#unlock-error:not([hidden])").textContent({ timeout: 5_000 })).toContain("wasn't locked");

    await submitPassphrase(page);
    await page.click("#lock-button");
    await waitForLockScreen(page);
    expect(await page.isHidden("#unlock-error")).toBe(true);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-3: Lock still says the vault is open when a check notices the other browser first", async () => {
    const baseUrl = await serve(FIFTEEN_MINUTES);
    const { page, pageErrors } = await openTab(baseUrl);
    const other = await (await newContext()).request.post(`${baseUrl}/api/unlock`, {
      data: { passphrase: PASS },
      headers: { Origin: baseUrl },
    });
    expect(other.status()).toBe(200);
    const refused = gate();
    const released = gate();
    await page.route("**/api/lock", async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(401);
      refused.open();
      await released.opened;
      await route.fulfill({ response });
    });
    await page.click("#lock-button");
    await refused.opened;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitForLockScreen(page);
    released.open();

    expect(await page.locator("#unlock-error:not([hidden])").textContent({ timeout: 5_000 })).toContain("wasn't locked");
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-3: a Lock answer that arrives after a check locked the tab changes nothing on the lock screen", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    const answered = gate();
    const released = gate();
    await page.route("**/api/lock", async (route) => {
      const response = await route.fetch();
      answered.open();
      await released.opened;
      await route.fulfill({ response });
    });
    await page.click("#lock-button");
    await answered.opened;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitForLockScreen(page);
    await page.fill("#passphrase-input", "half-typed");
    const late = page.waitForResponse("**/api/lock");
    released.open();
    await (await late).finished();
    await page.waitForTimeout(250);

    expect(await page.inputValue("#passphrase-input")).toBe("half-typed");
    // By now another tab could have unlocked the vault, so the old answer must not claim that it is locked.
    expect(await page.textContent("#toast-container")).not.toContain("Vault locked");
    expect(await inspect(page)).toMatchObject({ lockScreen: true, shell: false, open: [] });
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it.each([
    { answer: "refused", takenOver: true },
    { answer: "confirmed", takenOver: false },
  ])("Spec 031 AC-6: a $answer Lock that arrives after the next unlock does not lock the new session", async ({ takenOver }) => {
    const baseUrl = await serve(FIFTEEN_MINUTES);
    const { page, pageErrors } = await openTab(baseUrl);
    if (takenOver) {
      const other = await (await newContext()).request.post(`${baseUrl}/api/unlock`, {
        data: { passphrase: PASS },
        headers: { Origin: baseUrl },
      });
      expect(other.status()).toBe(200);
    }
    const answered = gate();
    const released = gate();
    const delivered = gate();
    await page.route("**/api/lock", async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(takenOver ? 401 : 200);
      // A confirmed Lock also deletes the session cookie, which must not hit the new session's cookie.
      expect(response.headers()["set-cookie"] ?? "").toContain(takenOver ? "" : "Max-Age=0");
      answered.open();
      await released.opened;
      await route.fulfill({ response });
      delivered.open();
    });
    await page.click("#lock-button");
    await answered.opened;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitForLockScreen(page);
    await submitPassphrase(page);
    // The button is enabled again once the unlock has loaded everything.
    await page.waitForSelector("#unlock-submit-button:not([disabled])", { state: "attached" });
    // Unlocking cancels the waiting Lock request, and that is not a failure to report.
    expect(await page.textContent("#toast-container")).not.toContain("couldn't be locked");
    await clickMemberButton(page, "Edit");
    await page.fill("#first-name-input", "Unsavedzq");
    released.open();
    await delivered.opened;
    await page.waitForTimeout(500);

    expect(await page.evaluate(async () => (await fetch("/api/people")).status)).toBe(200);
    expect(await inspect(page)).toMatchObject({ lockScreen: false, shell: true, open: ["person-modal-backdrop"] });
    expect(await page.inputValue("#first-name-input")).toBe("Unsavedzq");
    expect(await page.textContent("#toast-container")).not.toContain("Vault locked");
    expect(await page.isHidden("#unlock-error")).toBe(true);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it.each([
    { failure: "never arrives", answer: (route: Route) => route.abort() },
    {
      failure: "is answered by a network sign-in page",
      answer: (route: Route) => route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Sign in</h1>" }),
    },
  ])("Spec 031 AC-3: a Lock request that $failure says so and keeps unsaved edits, because nothing was locked", async ({ answer }) => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    await clickMemberButton(page, "Edit");
    await page.fill("#first-name-input", "Unsavedzq");
    await page.route("**/api/lock", answer, { times: 1 });
    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());

    await page.locator("#toast-container", { hasText: "couldn't be locked" }).waitFor({ timeout: 5_000 });
    expect(await inspect(page)).toMatchObject({ lockScreen: false, shell: true, open: ["person-modal-backdrop"] });
    expect(await page.inputValue("#first-name-input")).toBe("Unsavedzq");

    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(await page.inputValue("#first-name-input")).toBe("");
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-3: an idle tab locks when another browser has taken over the session", async () => {
    const baseUrl = await serve(FIFTEEN_MINUTES);
    const { page, pageErrors } = await openTab(baseUrl, { fakeClock: true });
    await clickMemberButton(page, "Edit");

    // Locked and unlocked again between two checks, so the vault itself never looks locked to this tab.
    const other = (await newContext()).request;
    const headers = { Origin: baseUrl };
    expect((await other.post(`${baseUrl}/api/unlock`, { data: { passphrase: PASS }, headers })).status()).toBe(200);
    expect((await other.post(`${baseUrl}/api/lock`, { headers })).status()).toBe(200);
    expect((await other.post(`${baseUrl}/api/unlock`, { data: { passphrase: PASS }, headers })).status()).toBe(200);

    await page.clock.runFor(60_000);
    await waitForLockScreen(page, 5_000);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-6: a slow locked answer does not lock a session that was unlocked again", async () => {
    const baseUrl = await serve(FIFTEEN_MINUTES);
    const context = await newContext();
    const { page, pageErrors } = await openTab(baseUrl, { context });
    const { page: otherTab } = await openTab(baseUrl, { context, unlocked: true });
    await otherTab.click("#lock-button");
    await waitForLockScreen(otherTab);

    const slowCheck = await holdResponse(page, "**/api/unlock/status");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await slowCheck.held;
    await page.evaluate(() => (document.querySelector('[data-nav="household"]') as HTMLElement).click());
    await waitForLockScreen(page);
    await submitPassphrase(page);
    await clickMemberButton(page, "Edit");
    await slowCheck.release();
    await page.waitForTimeout(500);

    // Other requests can bring the app back, but a wrongly closed editor stays closed.
    expect(await inspect(page)).toMatchObject({ lockScreen: false, shell: true, open: ["person-modal-backdrop"] });
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-6: a slow check started by a lost session does not lock a session that was unlocked again", async () => {
    const baseUrl = await serve(FIFTEEN_MINUTES);
    const context = await newContext();
    const { page, pageErrors } = await openTab(baseUrl, { context });
    const { page: otherTab } = await openTab(baseUrl, { context, unlocked: true });
    await otherTab.click("#lock-button");
    await waitForLockScreen(otherTab);

    const slowCheck = await holdResponse(page, "**/api/unlock/status");
    await page.evaluate(() => (document.querySelector('[data-nav="household"]') as HTMLElement).click());
    await slowCheck.held;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitForLockScreen(page);
    await submitPassphrase(page);
    await clickMemberButton(page, "Edit");
    await slowCheck.release();
    await page.waitForTimeout(500);

    expect(await inspect(page)).toMatchObject({ lockScreen: false, shell: true, open: ["person-modal-backdrop"] });
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-6: a draft request from before the lock does not re-enable Generate during a newer one", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    // Playwright lets held requests through once no routes are left, so keep one that never matches.
    await page.route("**/never-requested", (route) => route.continue());
    const oldDraft = await holdResponse(page, "**/email-draft");
    await openDirectoryDraftDialog(page);
    await generateDirectoryDraft(page);
    await oldDraft.held;
    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    await submitPassphrase(page);

    const newDraft = await holdResponse(page, "**/email-draft");
    await openDirectoryDraftDialog(page);
    await generateDirectoryDraft(page);
    await newDraft.held;
    await oldDraft.release();
    expect(await page.isDisabled("#registry-email-generate-btn")).toBe(true);

    await newDraft.release();
    await page.waitForSelector("#registry-email-preview-wrap:not([hidden])");
    expect(await page.isDisabled("#registry-email-generate-btn")).toBe(false);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-6: Settings can't be saved over with blank values before they load after an unlock", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    await page.click("#lock-button");
    await waitForLockScreen(page);
    await submitPassphrase(page);
    let saves = 0;
    page.on("request", (req) => {
      if (req.method() === "PUT" && req.url().endsWith("/api/settings")) saves += 1;
    });

    const settings = await holdResponse(page, "**/api/settings");
    await page.click("#open-settings-button");
    await settings.held;
    await page.click("#settings-save-button");
    await page.waitForSelector("#settings-error:not([hidden])", { timeout: 5_000 });
    expect(saves).toBe(0);

    await settings.release();
    await page.waitForSelector('#settings-form[data-loaded="true"]');
    expect(await page.isHidden("#settings-error")).toBe(true);
    await page.click("#settings-save-button");
    await page.waitForSelector("#settings-modal-backdrop", { state: "hidden" });
    expect(saves).toBe(1);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-5: a stale unlocked answer does not bring the app back after a lock", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    // As if another tab had locked and unlocked the vault again: one request fails as locked, but the status is unlocked.
    await page.route("**/api/people", (route) => route.fulfill({ status: 423, json: { error: "Locked." } }), { times: 1 });
    const staleStatus = await holdResponse(page, "**/api/unlock/status");
    await page.evaluate(() => (document.querySelector('[data-nav="household"]') as HTMLElement).click());
    await staleStatus.held;
    await page.click("#lock-button");
    await waitForLockScreen(page);
    // Watch every change: the next 423 would lock again and hide a brief reappearance.
    await page.evaluate(() => {
      const seen = window as unknown as { shellChanges: number };
      seen.shellChanges = 0;
      new MutationObserver((changes) => {
        // Hiding it again when it is already hidden leaves the old value in place and isn't a change.
        if (changes.some((change) => change.oldValue === null || !(change.target as HTMLElement).hidden)) {
          seen.shellChanges += 1;
        }
      }).observe(document.getElementById("app-shell") as HTMLElement, {
        attributes: true,
        attributeFilter: ["hidden"],
        attributeOldValue: true,
      });
    });
    await staleStatus.release();
    await page.waitForLoadState("networkidle");

    expect(await page.evaluate(() => (window as unknown as { shellChanges: number }).shellChanges)).toBe(0);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-5: a draft that arrives after the lock never refills the dialog", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    const draft = await holdResponse(page, "**/email-draft");
    await openDirectoryDraftDialog(page);
    await generateDirectoryDraft(page);
    await draft.held;

    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    await draft.release();

    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(await page.evaluate(() => document.getElementById("registry-email-error")?.hidden)).toBe(true);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-5: settings that arrive after the lock never fill in the mail identity", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    const held = gate();
    const released = gate();
    await page.route("**/api/settings", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { effective: { emailTransport?: Record<string, unknown> } };
      held.open();
      await released.opened;
      const address = `${CANARY}@example.com`;
      const emailTransport = { ...body.effective.emailTransport, username: address, fromAddress: address };
      await route.fulfill({ response, json: { ...body, effective: { ...body.effective, emailTransport } } });
    });
    await page.click("#open-settings-button");
    await held.opened;

    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    const late = page.waitForResponse("**/api/settings");
    released.open();
    await (await late).finished();
    await page.waitForLoadState("networkidle");
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);

    // Control: the same response does fill the form in a session that stays unlocked.
    await submitPassphrase(page);
    await page.click("#open-settings-button");
    await page.waitForSelector('#settings-form[data-loaded="true"]');
    expect(await page.inputValue("#setting-mail-username")).toBe(`${CANARY}@example.com`);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-5: a letter that was sent but not saved still warns against sending it again after the lock", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    await page.route("**/email-draft", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, emailTransport: { smtpConfigured: true } } });
    });
    const sending = gate();
    const sent = gate();
    await page.route("**/email-send", async (route) => {
      sending.open();
      await sent.opened;
      await route.fulfill({
        status: 500,
        json: { error: "The email was sent, but it could not be saved. Do not send it again.", emailSent: true },
      });
    });
    await openDirectoryDraftDialog(page);
    await generateDirectoryDraft(page);
    await page.click("#registry-email-send-smtp-btn");
    await sending.opened;
    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    sent.open();

    // On the lock screen itself, because a toast would be gone before someone who stepped away is back.
    const warning = page.locator("#unlock-letter-notice:not([hidden])", { hasText: "Do not send it again" });
    await warning.waitFor({ timeout: 5_000 });
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(await page.textContent("#registry-email-error")).not.toContain("Do not send it again");

    // A mistyped passphrase isn't an unlock, so its error appears next to the warning.
    await page.fill("#passphrase-input", `${PASS}-mistyped`);
    await page.click("#unlock-submit-button");
    await page.waitForSelector("#unlock-error:not([hidden])");
    expect(await warning.isVisible()).toBe(true);

    await submitPassphrase(page);
    await page.click("#lock-button");
    await waitForLockScreen(page);
    expect(await page.isHidden("#unlock-letter-notice")).toBe(true);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it.each(["the Broker Directory", "the review dialog"])(
    "Spec 031 AC-5: a letter from %s that was sent and saved is confirmed on the lock screen when the vault locks first",
    async (source) => {
      const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
      page.on("dialog", (dialog) => void dialog.accept());
      await page.route("**/email-draft", async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as Record<string, unknown>;
        await route.fulfill({ response, json: { ...body, emailTransport: { smtpConfigured: true } } });
      });
      const sending = gate();
      const sent = gate();
      await page.route("**/email-send", async (route) => {
        sending.open();
        await sent.opened;
        await route.fulfill({
          status: 200,
          json: { sent: { transport: "smtp", messageId: "<synthetic@example.com>", replyAlias: "canaryzq@example.com" } },
        });
      });
      if (source === "the Broker Directory") {
        await openDirectoryDraftDialog(page);
        await generateDirectoryDraft(page);
        await page.click("#registry-email-send-smtp-btn");
      } else {
        await page.evaluate(() => (document.querySelector('[data-nav="overview"]') as HTMLElement).click());
        await page.locator("#needs-you-list button", { hasText: "Review" }).first().click();
        await page.locator("#review-modal-body button", { hasText: "Draft Deletion Email" }).first().click();
        await page.locator("#review-modal-body button", { hasText: "Send via SMTP" }).click();
      }
      await sending.opened;
      await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
      await waitForLockScreen(page);
      sent.open();

      const notice = page.locator("#unlock-letter-notice:not([hidden])");
      expect(await notice.textContent({ timeout: 5_000 })).toBe(
        "The letter you were sending when the vault locked was sent and saved. You don't need to send it again.",
      );
      expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
      expect(await page.locator("#toast-container", { hasText: "locked before this finished" }).count()).toBe(0);

      await submitPassphrase(page);
      await page.click("#lock-button");
      await waitForLockScreen(page);
      expect(await page.isHidden("#unlock-letter-notice")).toBe(true);
      expect(pageErrors).toEqual([]);
    },
    60_000,
  );

  it.each([
    { outcome: "moves to the lock screen after its toast is gone", closed: false },
    { outcome: "is not repeated once the user has closed the dialog", closed: true },
  ])("Spec 031 AC-5: a sent-but-not-saved warning from the review dialog $outcome", async ({ closed }) => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    page.on("dialog", (dialog) => void dialog.accept());
    await page.route("**/email-draft", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, emailTransport: { smtpConfigured: true } } });
    });
    await page.route("**/email-send", (route) =>
      route.fulfill({
        status: 500,
        json: { error: "The email was sent, but it could not be saved. Do not send it again.", emailSent: true },
      }),
    );
    await page.evaluate(() => (document.querySelector('[data-nav="overview"]') as HTMLElement).click());
    await page.locator("#needs-you-list button", { hasText: "Review" }).first().click();
    await page.locator("#review-modal-body button", { hasText: "Draft Deletion Email" }).first().click();
    await page.locator("#review-modal-body button", { hasText: "Send via SMTP" }).click();
    const toast = page.locator("#toast-container .toast", { hasText: "Do not send it again" });
    await toast.waitFor();
    await toast.waitFor({ state: "detached" });
    if (closed) await page.click("#review-modal-done");
    expect(await page.isHidden("#review-modal-backdrop")).toBe(closed);

    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(await page.isHidden("#unlock-letter-notice")).toBe(closed);
    if (!closed) expect(await page.textContent("#unlock-letter-notice")).toContain("Do not send it again");
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it.each([
    { outcome: "moves to the lock screen when the lock closes its dialog", closed: false },
    { outcome: "is not repeated once the user has closed its dialog", closed: true },
  ])("Spec 031 AC-5: a sent-but-not-saved warning $outcome", async ({ closed }) => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    await page.route("**/email-draft", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, emailTransport: { smtpConfigured: true } } });
    });
    await page.route("**/email-send", (route) =>
      route.fulfill({
        status: 500,
        json: { error: "The email was sent, but it could not be saved. Do not send it again.", emailSent: true },
      }),
    );
    await openDirectoryDraftDialog(page);
    await generateDirectoryDraft(page);
    await page.click("#registry-email-send-smtp-btn");
    await page.locator("#registry-email-error:not([hidden])", { hasText: "Do not send it again" }).waitFor();
    if (closed) await page.click("#registry-email-close");
    expect(await page.isHidden("#registry-email-modal-backdrop")).toBe(closed);

    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(await page.isHidden("#unlock-letter-notice")).toBe(closed);
    if (!closed) expect(await page.textContent("#unlock-letter-notice")).toContain("Do not send it again");
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 032 AC-4: a letter that may have been sent still warns on the lock screen", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    await page.route("**/email-draft", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, emailTransport: { smtpConfigured: true } } });
    });
    const sending = gate();
    const answered = gate();
    await page.route("**/email-send", async (route) => {
      sending.open();
      await answered.opened;
      await route.fulfill({ status: 502, json: { error: "The email may have been sent.", emailMayHaveSent: true } });
    });
    await openDirectoryDraftDialog(page);
    await generateDirectoryDraft(page);
    await page.click("#registry-email-send-smtp-btn");
    await sending.opened;
    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    answered.open();

    const notice = page.locator("#unlock-letter-notice:not([hidden])", { hasText: "may have been sent" });
    await notice.waitFor({ timeout: 5_000 });
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-6: a CSV import works after a lock and unlock", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    await page.click("#lock-button");
    await waitForLockScreen(page);
    await submitPassphrase(page);

    await page.evaluate(() => (document.querySelector('[data-nav="directory"]') as HTMLElement).click());
    await page.click("#dir-import-cppa-button");
    await page.setInputFiles("#import-cppa-file-input", {
      name: "registry.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        [
          "Broker ID,Data broker name:,Doing Business As (DBA),Data broker primary website:,Data broker primary contact email address:,Data broker's primary website that contains details on how consumers can exercise their CA Consumer Privacy rights:",
          "7777,Imported Test Broker Inc.,Imported Brand,imported-broker.example.com,privacy@imported-broker.example.com,https://imported-broker.example.com/privacy",
        ].join("\n"),
      ),
    });
    await page.click("#import-cppa-submit-btn", { timeout: 5_000 });
    const result = page.locator("#import-cppa-success:not([hidden])");
    expect(await result.textContent({ timeout: 10_000 })).toBe("Imported 1 brokers (1 emailable).");
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-5: a CSV file that finishes loading after the lock is not kept", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    await page.evaluate(() => {
      const readText = File.prototype.text;
      const reads = window as unknown as { finishRead: () => void; readDone: Promise<void> };
      reads.readDone = new Promise((done) => {
        File.prototype.text = async function (this: File) {
          await new Promise<void>((resolve) => {
            reads.finishRead = resolve;
          });
          const text = await readText.call(this);
          // Runs after the page has handled the text that is returned here.
          setTimeout(done, 0);
          return text;
        };
      });
    });
    await page.setInputFiles("#import-cppa-file-input", {
      name: "brokers.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("name\nExample Broker\n"),
    });
    await page.click("#lock-button");
    await waitForLockScreen(page);
    await page.evaluate(async () => {
      const reads = window as unknown as { finishRead: () => void; readDone: Promise<void> };
      reads.finishRead();
      await reads.readDone;
    });

    expect(await page.isDisabled("#import-cppa-submit-btn")).toBe(true);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-5: a list reload does not drop a draft that is still loading", async () => {
    const { page } = await openTab(await serve(FIFTEEN_MINUTES));
    const draft = await holdResponse(page, "**/email-draft");
    await openDirectoryDraftDialog(page);
    await generateDirectoryDraft(page);
    await draft.held;

    const reloaded = page.waitForResponse((res) => res.url().includes("/api/brokers/directory"));
    await page.evaluate(() => (document.getElementById("dir-next-btn") as HTMLElement).click());
    await reloaded;
    await draft.release();

    await page.waitForSelector("#registry-email-preview-wrap:not([hidden])");
    expect((await page.inputValue("#registry-email-body")).toLowerCase()).toContain(CANARY);
  }, 60_000);

  it.each([
    {
      dialog: "the Directory email dialog",
      url: "**/api/jurisdictions",
      open: openDirectoryDraftDialog,
    },
    {
      dialog: "the review dialog from Needs You",
      url: `**/api/people/${PERSON_ID}/dashboard`,
      open: (page: Page) => page.locator("#needs-you-list button", { hasText: "Review" }).first().click(),
      // With rows from an earlier visit, the dialog could open without the new response.
      visitFirst: "brokers",
    },
  ])("Spec 031 AC-5: $dialog stays closed when the lock beats its data", async ({ url, open, visitFirst }) => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    if (visitFirst) {
      const loaded = page.waitForResponse(url);
      await page.click(`[data-nav="${visitFirst}"]`);
      await loaded;
      await page.waitForLoadState("networkidle");
      await page.click('[data-nav="overview"]');
      await page.waitForLoadState("networkidle");
    }
    const response = await holdResponse(page, url);
    await open(page);
    await response.held;

    await page.click("#lock-button");
    await waitForLockScreen(page);
    await response.release();

    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("Spec 031 AC-4, AC-5: a lock or a failed load releases decoded proof images, and a late one is ignored", async () => {
    const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
    await page.route("**/proofs", (route) =>
      route.fulfill({
        json: {
          proofs: ["before_removal", "after_verified_gone"].map((kind) => ({
            kind,
            mimeType: "image/png",
            capturedAt: "2026-12-18T12:00:00.000Z",
            sha256: "0",
          })),
        },
      }),
    );
    await page.route("**/proofs/before_removal", (route) =>
      route.fulfill({ contentType: "image/png", body: Buffer.from("synthetic") }),
    );
    const reached = gate();
    const released = gate();
    await page.route("**/proofs/after_verified_gone", async (route) => {
      reached.open();
      await released.opened;
      await route.fulfill({ contentType: "image/png", body: Buffer.from("synthetic") });
    });
    await page.evaluate(() => {
      const tracker = window as unknown as { created: number; live: Set<string> };
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      tracker.created = 0;
      tracker.live = new Set();
      URL.createObjectURL = (blob: Blob) => {
        const url = create(blob);
        tracker.created += 1;
        tracker.live.add(url);
        return url;
      };
      URL.revokeObjectURL = (url: string) => {
        tracker.live.delete(url);
        revoke(url);
      };
    });
    const images = (): Promise<{ created: number; live: number }> =>
      page.evaluate(() => {
        const tracker = window as unknown as { created: number; live: Set<string> };
        return { created: tracker.created, live: tracker.live.size };
      });
    // The proof button only appears for a broker with recorded evidence.
    await page.route(`**/api/people/${PERSON_ID}/dashboard`, async (route) => {
      const response = await route.fetch();
      // A lock can cut this request off, and then the answer isn't a list.
      if (!response.ok()) return route.fulfill({ response });
      const rows = (await response.json()) as Record<string, unknown>[];
      await route.fulfill({
        response,
        json: rows.map((row) =>
          row.brokerId === "usphonebook"
            ? { ...row, complianceEmail: null, emailRequest: null, verification: { proofSha256: "0".repeat(64) } }
            : row,
        ),
      });
    });
    const openProofs = async (): Promise<void> => {
      await page.locator("#needs-you-list button", { hasText: "Review" }).first().click();
      await page.locator("#review-modal-body [data-view-proof-broker]").first().click();
    };

    await openProofs();
    await reached.opened;
    expect(await images()).toEqual({ created: 1, live: 1 });
    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    const late = page.waitForResponse("**/proofs/after_verified_gone");
    released.open();
    await (await late).finished();
    await page.waitForTimeout(250);
    expect(await images()).toEqual({ created: 1, live: 0 });
    expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);

    // Control: both images do render in a session that stays unlocked, until the next lock.
    const unlockAndOpenProofs = async (): Promise<void> => {
      await submitPassphrase(page);
      // The button is enabled again once the unlock has loaded everything.
      await page.waitForSelector("#unlock-submit-button:not([disabled])", { state: "attached" });
      await page.evaluate(() => (document.querySelector('[data-nav="overview"]') as HTMLElement).click());
      await openProofs();
    };
    await unlockAndOpenProofs();
    await page.waitForSelector("#review-modal-body img", { state: "attached" });
    expect(await images()).toEqual({ created: 3, live: 2 });
    await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
    await waitForLockScreen(page);
    expect(await images()).toEqual({ created: 3, live: 0 });

    // The first image loads and the second one fails, so neither is ever shown.
    await page.route("**/proofs/after_verified_gone", (route) => route.abort());
    await unlockAndOpenProofs();
    await page.waitForSelector("#review-modal-body [data-view-proof-broker]:not([disabled])");
    expect(await images()).toEqual({ created: 4, live: 0 });
    expect(pageErrors).toEqual([]);
  }, 60_000);

  /** Opens every dialog with canary data, then writes the canary into every text field as well. */
  async function fillEveryDialog(page: Page): Promise<string[]> {
    await page.locator("#needs-you-list button", { hasText: "Review" }).first().click();
    await page.waitForSelector("#review-modal-backdrop:not([hidden])");
    await openDirectoryDraftDialogBehind(page);
    await clickMemberButton(page, "Edit");
    await clickMemberButton(page, "Delete");
    await page.evaluate(() => {
      for (const id of ["open-settings-button", "open-queue-modal-btn", "dir-add-custom-button", "dir-import-cppa-button"]) {
        (document.getElementById(id) as HTMLElement).click();
      }
    });
    await page.waitForSelector('#settings-form[data-loaded="true"]', { state: "attached" });
    // A queue answer that arrives later would replace the canary.
    await page.waitForSelector("#engine-queue-list > *", { state: "attached" });
    await page.waitForLoadState("networkidle");
    return page.evaluate((canary) => {
      const dialogs = [...document.querySelectorAll<HTMLElement>(".modal-backdrop")];
      for (const dialog of dialogs) {
        for (const field of dialog.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
          if (["text", "email", "password", "hidden", "url", "textarea"].includes(field.type)) {
            field.value = field.type === "email" ? `${canary}@example.com` : canary;
          }
        }
      }
      (document.getElementById("engine-queue-list") as HTMLElement).textContent = canary;
      (document.getElementById("setting-mcp-token-preview") as HTMLElement).textContent = canary;
      (document.getElementById("setting-mail-from") as HTMLElement).dispatchEvent(new Event("input"));
      (document.getElementById("toast-container") as HTMLElement).textContent = `Updated ${canary}.`;
      return dialogs.filter((dialog) => dialog.hidden).map((dialog) => dialog.id);
    }, CANARY);
  }

  async function openDirectoryDraftDialogBehind(page: Page): Promise<void> {
    await page.evaluate(() => (document.querySelector('[data-nav="directory"]') as HTMLElement).click());
    await page.waitForSelector("#dir-list button", { state: "attached", timeout: 15_000 });
    await page.evaluate(() => {
      const buttons = [...document.querySelectorAll<HTMLButtonElement>("#dir-list button")];
      buttons.find((button) => button.textContent === "Draft Deletion Email")?.click();
    });
    await page.waitForSelector("#registry-email-modal-backdrop:not([hidden])", { state: "attached" });
  }

  it.each(["manual Lock", "a remote lock"])(
    "Spec 031 AC-3, AC-4, AC-6: %s clears every dialog, and each one works again after unlock",
    async (kind) => {
      const { page, pageErrors } = await openTab(await serve(FIFTEEN_MINUTES));
      expect(await fillEveryDialog(page)).toEqual([]);
      const before = await inspect(page);
      expect(before.open).toHaveLength(8);
      for (const dialog of before.open) {
        // The CSV import dialog has only a file picker, which a script can't fill.
        if (dialog === "import-cppa-modal-backdrop") continue;
        expect(before.leaks.some((leak) => leak.startsWith(dialog)), `${dialog} should hold the canary`).toBe(true);
      }

      if (kind === "manual Lock") {
        await page.evaluate(() => (document.getElementById("lock-button") as HTMLElement).click());
      } else {
        await page.evaluate(async () => {
          await fetch("/api/lock", { method: "POST" });
          document.dispatchEvent(new Event("visibilitychange"));
        });
      }
      await waitForLockScreen(page);
      await page.waitForLoadState("networkidle");
      expect(await inspect(page)).toEqual(LOCKED_AND_CLEAN);

      // Both kinds of lock land on the same view, and every dialog opens fresh.
      await submitPassphrase(page);
      await page.waitForSelector("#household-screen:not([hidden])");
      expect((await inspect(page)).open).toEqual([]);

      await page.click("#open-add-person-button");
      expect(await page.textContent("#person-editor-heading")).toBe("Add Household Member");
      expect(await page.inputValue("#first-name-input")).toBe("");
      expect(await page.locator("#addresses-container .address-row").count()).toBe(1);
      await page.click("#person-cancel-button");

      await clickMemberButton(page, "Edit");
      expect(await page.inputValue("#first-name-input")).toBe("Canaryzqfirst");
      expect(await page.inputValue("#emails-input")).toBe("canaryzq@example.com");
      await page.click("#person-cancel-button");

      await clickMemberButton(page, "Delete");
      expect(await page.textContent("#confirm-modal-message")).toContain("Canaryzqfirst Canaryzqlast");
      await page.click("#confirm-modal-cancel");

      await page.click("#open-settings-button");
      await page.waitForSelector('#settings-form[data-loaded="true"]');
      expect(await page.inputValue("#setting-idle-minutes")).toBe("15");
      expect(await page.inputValue("#setting-mail-username")).toBe("");
      await page.click("#settings-cancel-button");

      await page.click("#open-queue-modal-btn");
      await page.waitForSelector("#engine-queue-list > *", { state: "attached" });
      await page.click("#engine-queue-modal-close");

      await page.click('[data-nav="overview"]');
      await page.locator("#needs-you-list button", { hasText: "Review" }).first().click();
      await page.waitForSelector("#review-modal-backdrop:not([hidden])");
      expect(await page.textContent("#review-modal-body")).toContain("Canaryzqfirst Canaryzqlast");
      await page.click("#review-modal-done");

      await openDirectoryDraftDialog(page);
      await generateDirectoryDraft(page);
      await page.waitForSelector("#registry-email-preview-wrap:not([hidden])");
      expect((await page.inputValue("#registry-email-body")).toLowerCase()).toContain(CANARY);
      expect(pageErrors).toEqual([]);
    },
    60_000,
  );
});
