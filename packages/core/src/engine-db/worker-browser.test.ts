import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchCandidate } from "../brokers/matching.js";
import type { BrokerAdapter } from "../brokers/types.js";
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
  const actions = createWorkerBrowserActions({
    store,
    logPath: join(dir, "runs.jsonl"),
    withBrowserPage: async (fn) => fn({} as Page),
    env: {},
  });
  const person = household.people[0]!;
  const signal = new AbortController().signal;
  return {
    search,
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
  });
});
