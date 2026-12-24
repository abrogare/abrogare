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
    return {
      states: household.people.map((p) => p.brokerRunHistory.spokeo!.emailRequest!.state),
      questions: (household.replyReviews ?? []).map((review) => review.candidates.map((c) => c.ref)),
    };
  }

  async function runScheduler(replies: FetchedImapReply[]) {
    const scheduler = new InAppScheduler({
      getContext: () => ({ store, logPath: join(dir, "runs.jsonl") }),
      isRunBusy: () => false,
      resolveAdapters: () => [SPOKEO],
      withBrowserPage: async (fn) => fn({} as Page),
      throttler: new BrokerThrottler({ minDelayMs: 0, jitterMs: 0 }),
      fetchImapRepliesFn: async () => replies,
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

  async function runMcp(replies: FetchedImapReply[]) {
    const server = createAbrogareMcpServer({
      getUnlockedContext: () => ({ store, logPath: join(dir, "runs.jsonl") }),
      getAdapter: (id) => (id === "spokeo" ? SPOKEO : undefined),
      fetchImapRepliesFn: async () => replies,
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

  it.each([
    ["in-app scheduler", runScheduler],
    ["MCP reply sync", runMcp],
  ])("Spec 030 AC-6: the %s changes only the request a reply names, and asks when it is unclear", async (_name, run) => {
    await run([reply()]);
    expect(await saved()).toEqual({ states: ["sent", "sent"], questions: [["req-aaaaaaaa", "req-bbbbbbbb"]] });
    await run([ABOUT_BLAKE]);
    expect((await saved()).states).toEqual(["sent", "sent"]);
    await run([{ ...ABOUT_BLAKE, messageId: "<reply-2@spokeo.example>" }]);
    expect(await saved()).toEqual({ states: ["sent", "done_claimed"], questions: [["req-aaaaaaaa", "req-bbbbbbbb"]] });
  });

  it("Spec 030 AC-9: MCP output reports only how many replies are unclear", async () => {
    const text = await runMcp([reply()]);
    expect(JSON.parse(text)).toMatchObject({ checkedRequests: 2, updatedCount: 0, unclearRepliesCount: 1, updates: [] });
    for (const hidden of ["Alice", "Blake", "spokeo.com", "example.com", ALICE, BLAKE, "reply-"]) {
      expect(text).not.toContain(hidden);
    }
  });
});
