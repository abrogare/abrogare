import type { Page } from "playwright";
import { runRemoval } from "../brokers/engine.js";
import { runBrokersForPerson, type BrokerRunResult } from "../brokers/run-for-person.js";
import { isInconclusiveSearch } from "../brokers/search-outcome.js";
import type { BrokerThrottler } from "../brokers/throttler.js";
import { JsonlRunLogger } from "../logging/run-logger.js";
import { personToPiiProfile } from "../people/person-commands.js";
import { resolveEffectiveSettings } from "../people/settings.js";
import type { PeopleStore } from "../people/store.js";
import type { Household } from "../people/types.js";
import type { EncryptedProofStore } from "../verification/proof-store.js";
import { requireJobPerson, type AutonomousJobDeps } from "./pipeline.js";

export interface WorkerBrowserOptions {
  store: PeopleStore;
  logPath: string;
  withBrowserPage: <T>(fn: (page: Page) => Promise<T>) => Promise<T>;
  proofStore?: EncryptedProofStore;
  /** Runs a vault update in the lock shared with the app's other vault updates. */
  serializeSave?: <T>(fn: () => Promise<T>) => Promise<T>;
  throttler?: BrokerThrottler;
  env?: NodeJS.ProcessEnv;
}

const inconclusiveSearch = (cause?: unknown) =>
  Object.assign(
    new Error("The search did not finish, so it does not show whether a listing exists.", { cause }),
    { errorCode: "SEARCH_INCONCLUSIVE", retryable: true },
  );

/** The steps of background jobs that open a broker's site. They follow the same settings as manual runs. */
export function createWorkerBrowserActions(
  options: WorkerBrowserOptions,
): Pick<AutonomousJobDeps, "executeSearch" | "executeWebOptOut"> {
  const { store, withBrowserPage, proofStore, serializeSave, throttler } = options;
  const searchSettings = (household: Household) => {
    const { strictNameOnlySearch, allowPaywallBypass } = resolveEffectiveSettings(
      household.settings,
      options.env ?? process.env,
    );
    return { strictNameOnlySearch, allowPaywallBypass };
  };
  /** Opening a browser is slow, so this reads what the user changed meanwhile. */
  const loadLatest = async (personId: string, brokerId: string) => {
    const household = await store.load();
    return { household, person: requireJobPerson(household, { personId, brokerId }) };
  };

  return {
    async executeSearch({ id: personId }, _household, adapter, signal) {
      let result: BrokerRunResult | undefined;
      try {
        result = await withBrowserPage(async (page) => {
          const { household } = await loadLatest(personId, adapter.brokerId);
          const { results } = await runBrokersForPerson({
            store,
            personId,
            adapters: [adapter],
            page,
            dryRun: true,
            dueOnly: false,
            ...searchSettings(household),
            logger: new JsonlRunLogger(options.logPath),
            signal,
            serializeSave,
            throttler,
            ...(proofStore ? { proofStore, captureProofScreenshots: true } : {}),
          });
          return results[0];
        });
      } catch (err) {
        // The job's target is gone, so another try would not help.
        if ((err as { retryable?: boolean } | undefined)?.retryable === false) throw err;
        throw inconclusiveSearch(err);
      }
      // There is no result if the job was stopped before the search.
      if (!result || isInconclusiveSearch(result)) throw inconclusiveSearch();
      return (result.scoredCandidates ?? []).map((match) => match.candidate);
    },

    async executeWebOptOut({ id: personId }, _household, adapter, _minimalProfile, candidate, signal) {
      return withBrowserPage(async (page) => {
        const { household, person } = await loadLatest(personId, adapter.brokerId);
        return runRemoval(adapter, page, personToPiiProfile(person, household), {
          dryRun: false,
          candidateId: candidate.candidateId,
          ...searchSettings(household),
          dismissedCandidates: person.dismissedCandidates,
          throttler,
          signal,
        });
      });
    },
  };
}
