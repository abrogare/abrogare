import type { Household } from "./types.js";

/**
 * Pluggable backend for the persistent, multi-person household PII store.
 *
 * ISOLATION MODEL: one PeopleStore instance == one household/owner. There is
 * no multi-tenant "list all households" or cross-household query anywhere in
 * this interface, by design — a deployment serving multiple unrelated
 * top-level users constructs one PeopleStore per user/household, each
 * pointed at its own file or its own BWS secret. See types.ts design note.
 */
export interface PeopleStore {
  readonly name: string;
  load(): Promise<Household>;
  /**
   * Reads, changes, and saves in one step. Returns the household as it is now.
   *
   * `change` is a plain function: it must not search, send, or write files. It
   * returns the household to save, or undefined to save nothing.
   */
  update(
    change: (household: Household) => Household | undefined,
    options?: PeopleStoreUpdateOptions,
  ): Promise<Household>;
}

export interface PeopleStoreUpdateOptions {
  signal?: AbortSignal;
  /**
   * Starts from an empty household if the saved one cannot be read. Only for a
   * change that replaces everything, such as restoring a backup.
   */
  evenIfUnreadable?: boolean;
}
