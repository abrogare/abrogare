import type { Page } from "playwright";
import { runRemoval } from "../brokers/engine.js";
import { runBrokersForPerson } from "../brokers/run-for-person.js";
import { isInconclusiveSearch } from "../brokers/search-outcome.js";
import type { BrokerThrottler } from "../brokers/throttler.js";
import { JsonlRunLogger } from "../logging/run-logger.js";
import { personToPiiProfile } from "../people/person-commands.js";
import { resolveEffectiveSettings } from "../people/settings.js";
import type { PeopleStore } from "../people/store.js";
import type { Household } from "../people/types.js";
import type { EncryptedProofStore } from "../verification/proof-store.js";
import type { AutonomousJobDeps } from "./pipeline.js";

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

  return {
    async executeSearch(person, household, adapter, signal) {
      const { results } = await withBrowserPage((page) =>
        runBrokersForPerson({
          store,
          personId: person.id,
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
        }),
      );
      const result = results[0];
      if (!result || isInconclusiveSearch(result)) {
        throw Object.assign(new Error("The search did not finish, so it does not show whether a listing exists."), {
          errorCode: "SEARCH_INCONCLUSIVE",
          retryable: true,
        });
      }
      return (result.scoredCandidates ?? []).map((match) => match.candidate);
    },

    async executeWebOptOut(person, household, adapter, _minimalProfile, candidate, signal) {
      return withBrowserPage((page) =>
        runRemoval(adapter, page, personToPiiProfile(person, household), {
          dryRun: false,
          candidateId: candidate.candidateId,
          ...searchSettings(household),
          dismissedCandidates: person.dismissedCandidates,
          throttler,
          signal,
        }),
      );
    },
  };
}
