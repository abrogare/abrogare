import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchCandidate } from "../brokers/matching.js";
import { SearchBlockedError, type BrokerAdapter } from "../brokers/types.js";
import { LocalEncryptedFileStore } from "../people/local-file-store.js";
import type { Household } from "../people/types.js";
import { createWorkerBrowserActions } from "./worker-browser.js";

const candidate: SearchCandidate = {
  candidateId: "p1",
  profileUrl: "https://www.examplebroker.test/p1",
  observedName: "Jordan Synthetic",
  observedCity: "Austin",
  observedState: "TX",
};

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(settings: Household["settings"] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "abrogare-worker-browser-"));
  tempDirs.push(dir);
  const store = new LocalEncryptedFileStore(join(dir, "household.enc.json"), "synthetic-passphrase-036");
  await store.save({
    people: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        firstName: "Jordan",
        lastName: "Synthetic",
        emails: [],
        phones: [],
        addresses: [{ street: "1 Test St", city: "Austin", state: "TX", zip: "78701", country: "US" }],
        brokerRunHistory: {},
        dismissedCandidates: [],
      },
    ],
    relationships: [],
    settings,
  });
  const household = await store.load();
  const search = vi.fn(async (_page: Page, _profile: unknown): Promise<SearchCandidate[]> => []);
  const adapter: BrokerAdapter = {
    brokerId: "examplebroker",
    brokerName: "ExampleBroker",
    method: "form",
    searchUrl: "https://www.examplebroker.test/search",
    optOutUrl: "https://www.examplebroker.test/optout",
    requiredFields: ["firstName", "lastName"],
    searchFields: ["firstName", "lastName", "addresses"],
    search,
    optOut: vi.fn(),
  };
  const openBrowser = vi.fn(async () => undefined as void);
  const actions = createWorkerBrowserActions({
    store,
    logPath: join(dir, "runs.jsonl"),
    withBrowserPage: async (fn) => {
      await openBrowser();
      return fn({} as Page);
    },
    env: {},
  });
  const person = household.people[0]!;
  const stop = new AbortController();
  const { signal } = stop;
  return {
    store,
    readLog: () => readFileSync(join(dir, "runs.jsonl"), "utf8"),
    search,
    adapter,
    stop,
    openBrowser,
    /** Saves a change after the job has read the vault and before the browser is ready. */
    changeWhileOpening: (change: (household: Household) => void) =>
      openBrowser.mockImplementation(async () => {
        const latest = await store.load();
        change(latest);
        await store.save(latest);
      }),
    runSearch: () => actions.executeSearch(person, household, adapter, signal),
    runOptOut: () => actions.executeWebOptOut(person, household, adapter, {}, candidate, signal),
  };
}

describe("Spec 036: browser steps of background jobs", () => {
  it("Spec 036 AC-2: a failed search is an error that can be retried, not an empty result", async () => {
    const { search, runSearch } = await setup();
    search.mockRejectedValue(new Error("The page did not load."));
    await expect(runSearch()).rejects.toMatchObject({ errorCode: "SEARCH_INCONCLUSIVE", retryable: true });
  });

  it("Spec 036 AC-2: a complete search returns what it found", async () => {
    const { search, runSearch } = await setup();
    await expect(runSearch()).resolves.toEqual([]);
    search.mockResolvedValue([candidate]);
    await expect(runSearch()).resolves.toEqual([candidate]);
  });

  it.each(["runSearch", "runOptOut"] as const)("Spec 036 AC-3: %s follows the name-only setting", async (step) => {
    const normal = await setup();
    await normal[step]();
    expect(JSON.stringify(normal.search.mock.calls[0]![1])).toContain("Austin");

    const nameOnly = await setup({ strictNameOnlySearch: true });
    await nameOnly[step]();
    expect(JSON.stringify(nameOnly.search.mock.calls[0]![1])).not.toContain("Austin");

    const changed = await setup();
    changed.changeWhileOpening((household) => {
      household.settings = { strictNameOnlySearch: true };
    });
    await changed[step]();
    expect(JSON.stringify(changed.search.mock.calls[0]![1])).not.toContain("Austin");
  });

  it.each(["runSearch", "runOptOut"] as const)("Spec 036 AC-3: %s follows the paywall setting", async (step) => {
    for (const allowPaywallBypass of [false, true]) {
      const worker = await setup({ allowPaywallBypass });
      const paywallSearch = vi.fn(async () => []);
      Object.assign(worker.adapter, { paywallSearch });
      await worker[step]();
      expect(paywallSearch).toHaveBeenCalledTimes(allowPaywallBypass ? 1 : 0);
    }
  });

  it.each(["runSearch", "runOptOut"] as const)(
    "Spec 036 AC-4: %s stops if the job's target goes away while the browser opens",
    async (step) => {
      const excluded = await setup();
      excluded.changeWhileOpening((household) => {
        household.excludedBrokers = [{ brokerId: "examplebroker", excludedAt: "2026-12-30T00:00:00.000Z" }];
      });
      await expect(excluded[step]()).rejects.toMatchObject({ errorCode: "BROKER_EXCLUDED", retryable: false });
      expect(excluded.search).not.toHaveBeenCalled();

      const deleted = await setup();
      deleted.changeWhileOpening((household) => {
        household.people = [];
      });
      await expect(deleted[step]()).rejects.toMatchObject({ errorCode: "TARGET_NOT_FOUND", retryable: false });
      expect(deleted.search).not.toHaveBeenCalled();
    },
  );

  it("Spec 036 AC-2: a search that never started can be retried", async () => {
    const noBrowser = await setup();
    noBrowser.openBrowser.mockRejectedValue(new Error("The browser did not start."));
    await expect(noBrowser.runSearch()).rejects.toMatchObject({ errorCode: "SEARCH_INCONCLUSIVE", retryable: true });

    const stopped = await setup();
    stopped.openBrowser.mockImplementation(async () => stopped.stop.abort());
    await expect(stopped.runSearch()).rejects.toMatchObject({ errorCode: "SEARCH_INCONCLUSIVE", retryable: true });
    expect(stopped.search).not.toHaveBeenCalled();
  });

  it("Spec 036 AC-2: a search that is stopped while it runs can be retried", async () => {
    const { search, stop, runSearch } = await setup();
    search.mockImplementation(async () => {
      stop.abort();
      return [];
    });
    await expect(runSearch()).rejects.toMatchObject({ errorCode: "SEARCH_INCONCLUSIVE", retryable: true });
  });

  it("Spec 036 AC-1: a blocked search keeps a submitted request in the vault", async () => {
    const { store, search, runSearch } = await setup();
    const household = await store.load();
    household.people[0]!.brokerRunHistory.examplebroker = {
      lastRunAt: "2026-12-01T00:00:00.000Z",
      lastStatus: "submitted",
    };
    await store.save(household);
    search.mockRejectedValue(new SearchBlockedError("CAPTCHA", "The site asked for a CAPTCHA."));
    await expect(runSearch()).rejects.toMatchObject({ errorCode: "SEARCH_INCONCLUSIVE" });
    const saved = (await store.load()).people[0]!.brokerRunHistory.examplebroker!;
    expect(saved.lastStatus).toBe("submitted");
    expect(saved.lastRunAt).not.toBe("2026-12-01T00:00:00.000Z");
  });

  it("Spec 036 AC-4: the check and the search use the same read of the vault", async () => {
    const { store, search, runSearch } = await setup();
    const load = vi.spyOn(store, "load");
    let readsBeforeSearch = 0;
    search.mockImplementation(async () => {
      readsBeforeSearch = load.mock.calls.length;
      return [];
    });
    await runSearch();
    expect(readsBeforeSearch).toBe(1);
  });

  it("a failed search writes no personal data to the log", async () => {
    const { search, runSearch, readLog } = await setup();
    search.mockRejectedValue(new Error('locator.fill: Timeout\n  - fill("Jordan Synthetic, 1 Test St")'));
    await expect(runSearch()).rejects.toThrow();
    expect(readLog()).toContain("search() failed");
    expect(readLog()).not.toMatch(/Jordan|Synthetic|Test St/);
  });
});
