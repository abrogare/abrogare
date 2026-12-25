import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BrokerThrottler } from "../brokers/throttler.js";
import type { BrokerAdapter } from "../brokers/types.js";
import { createAbrogareMcpServer } from "../mcp/server.js";
import type { PeopleStore } from "../people/store.js";
import type { Household, PersonRecord } from "../people/types.js";
import { InAppScheduler } from "../scheduling/in-app-scheduler.js";
import type { FetchedImapReply } from "./imap-transport.js";

const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BLAKE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOW = "2026-12-12T12:00:00.000Z";

const SPOKEO: BrokerAdapter = {
  brokerId: "spokeo",
  brokerName: "Spokeo",
  complianceEmail: "privacy@spokeo.com",
  method: "form",
  searchUrl: "https://www.spokeo.com",
  optOutUrl: "https://www.spokeo.com/optout",
  requiredFields: ["firstName", "lastName"],
  searchFields: ["firstName", "lastName"],
  search: async () => [],
  optOut: async () => {
    throw new Error("A reply sync must never submit an opt-out.");
  },
};

function member(id: string, firstName: string, ref: string): PersonRecord {
  return {
    id,
    firstName,
    lastName: "Example",
    emails: [`${firstName.toLowerCase()}@example.com`],
    phones: [],
    addresses: [{ street: "1 Test St", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
    dismissedCandidates: [],
    brokerRunHistory: {
      spokeo: {
        lastRunAt: "2026-12-11T12:00:00.000Z",
        lastStatus: "submitted",
        emailRequest: {
          ref,
          state: "sent",
          sentAt: "2026-12-01T12:00:00.000Z",
          dueAt: "2027-01-15T12:00:00.000Z",
          refusalCount: 0,
          lastUpdatedAt: "2026-12-01T12:00:00.000Z",
          replyAlias: "optout+spokeo@example.com",
        },
      },
    },
  };
}

function reply(extra: Partial<FetchedImapReply> = {}): FetchedImapReply {
  return {
    seq: 7,
    messageId: "<reply-1@spokeo.example>",
    from: "Spokeo Privacy <privacy@spokeo.com>",
    to: "optout+spokeo@example.com",
    subject: "Re: Data Deletion Request",
    date: "Thu, 10 Dec 2026 12:00:00 +0000",
    text: "We have deleted your listing from our database.",
    ...extra,
  };
}

const ABOUT_BLAKE = reply({ subject: "Re: Data Deletion Request [Ref: req-bbbbbbbb]" });

describe("reply sync callers use reply attribution (Spec 030)", () => {
  let dir: string;
  let store: PeopleStore;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "abrogare-reply-callers-"));
    let vault: Household = { people: [], relationships: [] };
    store = {
      name: "memory",
      load: async () => structuredClone(vault),
      save: async (next) => {
        vault = structuredClone(next);
      },
    };
    await store.save({
      people: [member(ALICE, "Alice", "req-aaaaaaaa"), member(BLAKE, "Blake", "req-bbbbbbbb")],
      relationships: [],
      settings: {
        emailTransport: {
          imapHost: "imap.example.com",
          imapPort: 993,
          username: "optout@example.com",
          fromAddress: "optout@example.com",
          imapPassword: ["fake", "imap", "pass"].join("-"),
        },
      },
    });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function saved() {
    const household = await store.load();
    const reviews = household.replyReviews ?? [];
    return {
      states: household.people.map((p) => p.brokerRunHistory.spokeo!.emailRequest!.state),
      questions: reviews.filter((r) => r.status === "pending").map((r) => r.candidates.map((c) => c.ref)),
      applied: reviews.filter((r) => r.status === "applied").map((r) => r.assignedRef),
    };
  }

  type Mailbox = FetchedImapReply[] | (() => FetchedImapReply[] | Promise<FetchedImapReply[]>);
  const read = (mailbox: Mailbox) => (typeof mailbox === "function" ? mailbox() : mailbox);

  /** Fails on any vault write made outside the lock, and counts the writes. */
  function lockedStore() {
    const inner = store;
    let isLocked = false;
    let writes = 0;
    store = {
      ...inner,
      save: async (next) => {
        expect(isLocked).toBe(true);
        writes += 1;
        await inner.save(next);
      },
    };
    const serializeSave = async <T>(fn: () => Promise<T>): Promise<T> => {
      isLocked = true;
      try {
        return await fn();
      } finally {
        isLocked = false;
      }
    };
    return { serializeSave, writes: () => writes };
  }

  type SerializeSave = ReturnType<typeof lockedStore>["serializeSave"];

  type LinkClick = NonNullable<ConstructorParameters<typeof InAppScheduler>[0]["confirmLinkClickFn"]>;

  async function runScheduler(mailbox: Mailbox, serializeSave?: SerializeSave, confirmLinkClickFn?: LinkClick) {
    const scheduler = new InAppScheduler({
      ...(confirmLinkClickFn ? { confirmLinkClickFn } : {}),
      getContext: () => ({ store, logPath: join(dir, "runs.jsonl") }),
      isRunBusy: () => false,
      resolveAdapters: () => [SPOKEO],
      withBrowserPage: async (fn) => fn({} as Page),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      fetchImapRepliesFn: async () => read(mailbox),
      ...(serializeSave ? { serializeSave } : {}),
      now: () => new Date(NOW),
    });
    scheduler.configure({
      enabled: true,
      tickIntervalMinutes: 60,
      recheckIntervalDays: 30,
      syncImapReplies: true,
      includeBrokerIds: [],
    });
    const tick = await scheduler.triggerNow("timer");
    scheduler.configure({
      enabled: false,
      tickIntervalMinutes: 60,
      recheckIntervalDays: 30,
      syncImapReplies: true,
      includeBrokerIds: [],
    });
    expect(tick.outcome).toBe("completed");
  }

  async function runMcp(mailbox: Mailbox, serializeSave?: SerializeSave) {
    const server = createAbrogareMcpServer({
      getUnlockedContext: () => ({ store, logPath: join(dir, "runs.jsonl") }),
      getAdapter: (id) => (id === "spokeo" ? SPOKEO : undefined),
      fetchImapRepliesFn: async () => read(mailbox),
      ...(serializeSave ? { serializeSave } : {}),
      now: () => new Date(NOW),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "abrogare-test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name: "abrogare_sync_email_replies", arguments: {} });
      expect(result.isError).not.toBe(true);
      return (result.content as Array<{ text: string }>)[0]!.text;
    } finally {
      await client.close();
      await server.close();
    }
  }

  const CALLERS = [
    ["in-app scheduler", runScheduler],
    ["MCP reply sync", runMcp],
  ] as const;

  it.each(CALLERS)("Spec 030 AC-6: the %s changes only the request a reply names, and asks when it is unclear", async (_name, run) => {
    const questions = [["req-aaaaaaaa", "req-bbbbbbbb"]];
    await run([reply()]);
    expect(await saved()).toEqual({ states: ["sent", "sent"], questions, applied: [] });
    await run([reply()]);
    expect((await saved()).states).toEqual(["sent", "sent"]);
    // Same Message-ID as the open question, but a different email that names Blake's request.
    await run([ABOUT_BLAKE]);
    expect(await saved()).toEqual({ states: ["sent", "done_claimed"], questions, applied: ["req-bbbbbbbb"] });
  });

  it.each(CALLERS)("Spec 030 AC-6: the %s sees a request that closed earlier in the same pass", async (_name, run) => {
    // Alice's request closes on the first fetch, so mail sent days later can only be about Blake's.
    const aboutAlice = reply({ messageId: "<early@spokeo.example>", subject: "Ref: req-aaaaaaaa" });
    const later = reply({ messageId: "<later@spokeo.example>", date: "Tue, 15 Dec 2026 12:00:00 +0000" });
    let fetches = 0;
    await run(() => (++fetches === 1 ? [aboutAlice] : [later, aboutAlice]));
    expect(await saved()).toEqual({
      states: ["done_claimed", "done_claimed"],
      questions: [],
      applied: ["req-aaaaaaaa", "req-bbbbbbbb"],
    });
  });

  it.each(CALLERS)("Spec 030 AC-5: the %s saves a request and its reply record in one locked write", async (_name, run) => {
    const lock = lockedStore();
    await run([ABOUT_BLAKE], lock.serializeSave);
    expect(await saved()).toEqual({ states: ["sent", "done_claimed"], questions: [], applied: ["req-bbbbbbbb"] });
    expect(lock.writes()).toBe(1);
  });

  it("Spec 030 AC-5: the in-app scheduler opens a one-time link only after its reply is saved", async () => {
    const household = await store.load();
    household.settings!.emailTransport!.confirmLinksAutomatically = true;
    await store.save(household);
    const url = "https://www.spokeo.com/optout/confirm?token=synthetic";
    const linkReply = reply({ subject: "Ref: req-bbbbbbbb", text: `Please click the link to confirm your removal request:\n${url}` });
    const linkOf = async () => {
      const { state, confirmationLinkStatus } = (await store.load()).people[1]!.brokerRunHistory.spokeo!.emailRequest!;
      return [state, confirmationLinkStatus];
    };
    const opened: unknown[] = [];
    const click: LinkClick = async (link) => {
      opened.push([link, ...(await linkOf())]);
      return { confirmed: true, finalUrl: link, finalDomainTrusted: true, reason: "Synthetic" };
    };

    // Alice's request is replaced while Blake's mailbox check runs, so that result is dropped.
    let fetches = 0;
    const replaceAlice = async () => {
      if (++fetches !== 2) return [];
      const current = await store.load();
      current.people[0]!.brokerRunHistory.spokeo!.emailRequest!.ref = "req-cccccccc";
      await store.save(current);
      return [linkReply];
    };
    await runScheduler(replaceAlice, undefined, click);
    expect([fetches, opened, await linkOf()]).toEqual([2, [], ["sent", undefined]]);

    await runScheduler([linkReply], lockedStore().serializeSave, click);
    expect(opened).toEqual([[url, "click_link", "pending"]]);
    expect(await linkOf()).toEqual(["received", "confirmed"]);
  });

  it("Spec 030 AC-9: MCP output reports only how many replies are unclear", async () => {
    const text = await runMcp([reply({ subject: "Synthetic subject", text: "Synthetic body" })]);
    expect(JSON.parse(text)).toEqual({
      syncedAt: NOW,
      checkedRequests: 2,
      updatedCount: 0,
      unclearRepliesCount: 1,
      updates: [],
    });
  });
});
