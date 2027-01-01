import type { PeopleStore } from "./store.js";
import type { Household } from "./types.js";

/**
 * An in-memory PeopleStore for tests. Like the real stores, it hands out and
 * keeps copies, so a test notices when a change was never saved.
 */
export class MemoryPeopleStore implements PeopleStore {
  readonly name = "memory";
  /** Every household that was saved, oldest first. */
  readonly saved: Household[] = [];

  constructor(public household: Household = { people: [], relationships: [] }) {}

  async load(): Promise<Household> {
    return structuredClone(this.household);
  }

  async update(
    change: (household: Household) => Household | undefined,
    options?: { signal?: AbortSignal },
  ): Promise<Household> {
    const household = await this.load();
    const next = change(household);
    if (!next) return household;
    await this.commit(next, options);
    return next;
  }

  /** The write itself. Tests replace it to delay or fail a save. */
  async commit(next: Household, options?: { signal?: AbortSignal }): Promise<void> {
    if (options?.signal?.aborted) throw new Error("Vault save aborted before commit.");
    this.household = structuredClone(next);
    this.saved.push(this.household);
  }
}
