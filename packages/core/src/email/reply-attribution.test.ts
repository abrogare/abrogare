import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { BrokerEmailRequest, Household, PersonRecord } from "../people/types.js";
import { buildBrokerAliasAddress, type EmailAliasStrategy } from "./aliases.js";
import { syncBrokerRepliesViaImap, type ResolvedEmailTransportConfig } from "./email-service.js";
import type { FetchedImapReply } from "./imap-transport.js";
import { saveBrokerEmailRequest } from "../people/person-commands.js";
import { dismissReplyReview, saveReplySync } from "../people/reply-review-commands.js";
import { MemoryPeopleStore } from "../people/testing.js";
import { buildHouseholdDashboard } from "../dashboard/summary.js";
import { mergeHouseholds } from "../sync/e2ee-envelope.js";
import { attributeReply, buildReplyAttributionContext, replyReviewId } from "./reply-attribution.js";
import { classifyBrokerReply } from "./reply-classifier.js";

const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BLAKE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOW = new Date("2026-12-12T12:00:00.000Z");

/** An invented address at a real shared mail provider. */
function sharedProviderAddress(name: string): string {
  return `${name}@${"gmail.com"}`;
}

const COMPLIANCE_EMAIL: Record<string, string> = {
  spokeo: "privacy@spokeo.example",
  acxiom: "privacy@acxiom.example",
  "custom-shared": sharedProviderAddress("broker-desk-example"),
};

function transport(aliasStrategy: EmailAliasStrategy): ResolvedEmailTransportConfig {
  return {
    smtpConfigured: true,
    imapConfigured: true,
    imap: { host: "imap.example.com", port: 993, username: "optout@example.com", password: "test-pw" },
    fromAddress: "optout@example.com",
    aliasStrategy,
    maxEmailsPerDay: 15,
  };
}

function request(ref: string, brokerId: string, strategy: EmailAliasStrategy, extra: Partial<BrokerEmailRequest> = {}): BrokerEmailRequest {
  return {
    ref,
    state: "sent",
    sentAt: "2026-12-01T12:00:00.000Z",
    dueAt: "2027-01-15T12:00:00.000Z",
    refusalCount: 0,
    lastUpdatedAt: "2026-12-01T12:00:00.000Z",
    transport: "smtp",
    messageId: `<${ref}.0001@example.com>`,
    replyAlias: buildBrokerAliasAddress({ fromAddress: "optout@example.com", aliasStrategy: strategy }, brokerId),
    ...extra,
  };
}

function person(id: string, firstName: string, requests: Record<string, BrokerEmailRequest>): PersonRecord {
  return {
    id,
    firstName,
    lastName: "Example",
    formerNames: [],
    emails: [`${firstName.toLowerCase()}@example.com`],
    phones: [],
    addresses: [{ street: "1 Test St", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
    dismissedCandidates: [],
    brokerRunHistory: Object.fromEntries(
      Object.entries(requests).map(([brokerId, emailRequest]) => [
        brokerId,
        { lastRunAt: emailRequest.sentAt, lastStatus: "submitted" as const, emailRequest },
      ]),
    ),
  };
}

/** Alice and Blake both wrote to Spokeo; Alice also wrote to Acxiom. */
function household(strategy: EmailAliasStrategy = "plus_subaddress"): Household {
  return {
    people: [
      person(ALICE, "Alice", {
        spokeo: request("req-aaaaaaaa", "spokeo", strategy),
        acxiom: request("req-cccccccc", "acxiom", strategy),
      }),
      person(BLAKE, "Blake", { spokeo: request("req-bbbbbbbb", "spokeo", strategy) }),
    ],
    relationships: [],
  };
}

function reply(extra: Partial<FetchedImapReply> = {}): FetchedImapReply {
  return {
    seq: 7,
    messageId: "<reply-1@spokeo.example>",
    from: "Spokeo Privacy <privacy@spokeo.example>",
    to: "optout+spokeo@example.com",
    subject: "Re: Data Deletion Request",
    date: "Thu, 10 Dec 2026 12:00:00 +0000",
    text: "We have deleted your listing from our database.",
    ...extra,
  };
}

function requestOf(h: Household, personId: string, brokerId: string): BrokerEmailRequest {
  return h.people.find((p) => p.id === personId)!.brokerRunHistory[brokerId]!.emailRequest!;
}

async function sync(
  h: Household,
  personId: string,
  brokerId: string,
  replies: FetchedImapReply[],
  options: { strategy?: EmailAliasStrategy; assignReplyId?: string; now?: Date; mailbox?: string } = {},
) {
  const base = transport(options.strategy ?? "plus_subaddress");
  return syncBrokerRepliesViaImap({
    transport: options.mailbox ? { ...base, fromAddress: options.mailbox } : base,
    brokerComplianceEmail: COMPLIANCE_EMAIL[brokerId]!,
    existingRequest: requestOf(h, personId, brokerId),
    personId,
    brokerId,
    attribution: buildReplyAttributionContext(h, complianceEmailOf),
    now: options.now ?? NOW,
    fetchFn: async () => replies,
    ...(options.assignReplyId ? { assignReplyId: options.assignReplyId } : {}),
  });
}

function complianceEmailOf(brokerId: string, h: Household): string | undefined {
  return h.customBrokers?.find((broker) => broker.id === brokerId)?.complianceEmail ?? COMPLIANCE_EMAIL[brokerId];
}

const OPEN_REQUESTS = [
  [ALICE, "spokeo"],
  [BLAKE, "spokeo"],
  [ALICE, "acxiom"],
] as const;

async function syncAll(h: Household, replies: FetchedImapReply[], strategy: EmailAliasStrategy) {
  const outcomes = [];
  for (const [personId, brokerId] of OPEN_REQUESTS) {
    outcomes.push(await sync(h, personId, brokerId, replies, { strategy }));
  }
  return outcomes;
}

describe("reply attribution (Spec 030)", () => {
  describe.each(["none", "plus_subaddress"] as const)("alias setting %s", (strategy) => {
    const to = strategy === "none" ? "optout@example.com" : "optout+spokeo@example.com";

    it("Spec 030 AC-1: a reply that quotes one reference changes only that request", async () => {
      const outcomes = await syncAll(
        household(strategy),
        [
          reply({
            to,
            subject: "Re: Data Deletion Request [Ref: req-aaaaaaaa]",
            inReplyTo: "<req-aaaaaaaa.0001@example.com>",
            text: "We have deleted your listing from our database. Ref: req-aaaaaaaa",
          }),
        ],
        strategy,
      );
      expect(outcomes.map((o) => o.updatedRequest.state)).toEqual(["done_claimed", "sent", "sent"]);
      expect(outcomes.map((o) => o.newRepliesCount)).toEqual([1, 0, 0]);
      expect(outcomes.flatMap((o) => o.unclearReplies)).toEqual([]);
    });

    it("Spec 030 AC-3: a reply that fits two members changes neither and becomes one question", async () => {
      const outcomes = await syncAll(household(strategy), [reply({ to })], strategy);
      expect(outcomes.map((o) => o.updatedRequest.state)).toEqual(["sent", "sent", "sent"]);
      expect(outcomes.map((o) => o.newRepliesCount)).toEqual([0, 0, 0]);
      const questions = outcomes.flatMap((o) => o.unclearReplies);
      expect(new Set(questions.map((q) => q.id)).size).toBe(1);
      expect(questions[0]!.candidates.map((c) => c.ref)).toEqual(["req-aaaaaaaa", "req-bbbbbbbb"]);
    });

    it("Spec 030 AC-2: a reply with no reference still matches the only request it fits", async () => {
      const h = household(strategy);
      h.people[1]!.brokerRunHistory = {};
      expect((await sync(h, ALICE, "spokeo", [reply({ to })], { strategy })).updatedRequest.state).toBe("done_claimed");
      expect((await sync(h, ALICE, "acxiom", [reply({ to })], { strategy })).updatedRequest.state).toBe("sent");
    });
  });

  function attribute(h: Household, message: FetchedImapReply) {
    const result = attributeReply(message, buildReplyAttributionContext(h, complianceEmailOf));
    if (result.kind === "request") return result.request.request.ref;
    return result.kind === "unclear" ? result.candidates.map((c) => c.ref) : null;
  }

  function setRequest(h: Household, personId: string, brokerId: string, change: Partial<BrokerEmailRequest>) {
    const entry = h.people.find((p) => p.id === personId)!.brokerRunHistory[brokerId]!;
    entry.emailRequest = { ...entry.emailRequest!, ...change };
  }

  /** One full mailbox check: read the vault, fetch, decide, and save. */
  async function syncAndSave(
    store: MemoryPeopleStore,
    personId: string,
    replies: FetchedImapReply[],
    options: { assignReplyId?: string; now?: Date } = {},
  ) {
    const h = store.household;
    const synced = await sync(h, personId, "spokeo", replies, options);
    await saveReplySync(store, {
      personId,
      brokerId: "spokeo",
      basedOn: requestOf(h, personId, "spokeo"),
      synced,
      now: options.now ?? NOW,
      ...(options.assignReplyId ? { assignReplyId: options.assignReplyId } : {}),
    });
    return synced;
  }

  function spokeoStates(h: Household) {
    return h.people.map((p) => p.brokerRunHistory.spokeo!.emailRequest!.state);
  }

  const WANTS_ID = "We could not verify you. Send a government-issued photo ID.";

  it("Spec 030 AC-1: an email thread alone names the request, in any header form", () => {
    const h = household();
    // A mail provider can replace the Message-ID, so it may not contain the reference.
    setRequest(h, BLAKE, "spokeo", { messageId: "<Provider-9@mail.example.com>" });
    expect(attribute(h, reply({ inReplyTo: "<provider-9@mail.example.com>" }))).toBe("req-bbbbbbbb");
    expect(attribute(h, reply({ references: "<x@y.example> <Provider-9@mail.example.com>" }))).toBe("req-bbbbbbbb");
    expect(attribute(h, reply({ inReplyTo: "<other-provider-9@mail.example.com>" }))).toEqual(["req-aaaaaaaa", "req-bbbbbbbb"]);
    // A follow-up changes the saved Message-ID, but the first letter's id still has the reference.
    expect(attribute(h, reply({ inReplyTo: "<req-aaaaaaaa.0000@example.com>" }))).toBe("req-aaaaaaaa");
    expect(attribute(h, reply({ subject: "RE: [REF: REQ-AAAAAAAA]" }))).toBe("req-aaaaaaaa");
  });

  it("Spec 030 AC-3: several references, or an unknown one, become a question", () => {
    const h = household();
    expect(attribute(h, reply({ subject: "Ref: req-aaaaaaaa", text: "Also about req-cccccccc" }))).toEqual(["req-aaaaaaaa", "req-cccccccc"]);
    h.people[1]!.brokerRunHistory = {};
    expect(attribute(h, reply({ text: "About req-dddddddd" }))).toEqual(["req-aaaaaaaa"]);
    expect(attribute(h, reply({ text: "About req-dddddddd", from: "a@other.example", to: "someone@example.com" }))).toBeNull();
    // A broker's own ticket number is not one of our references.
    expect(attribute(h, reply({ text: "Your ticket is REQ-20261210" }))).toBe("req-aaaaaaaa");
  });

  it("Spec 030 AC-3: an address and a domain that disagree become a question", () => {
    const h = household();
    h.people[1]!.brokerRunHistory = {};
    expect(attribute(h, reply({ from: "privacy@acxiom.example" }))).toEqual(["req-aaaaaaaa", "req-cccccccc"]);
    // A broker's reply can come from its vendor, so the address alone is enough.
    expect(attribute(h, reply({ from: "no-reply@vendor.example" }))).toBe("req-aaaaaaaa");
  });

  it("Spec 030 AC-4: the shared mailbox address is not evidence, and is not searched for", async () => {
    const h = household("none");
    h.people = [h.people[0]!];
    delete h.people[0]!.brokerRunHistory.acxiom;
    const newsletter = reply({ from: "news@shop.example", to: "optout@example.com" });
    expect(attribute(h, newsletter)).toBeNull();

    const queries: Array<string | undefined> = [];
    for (const strategy of ["none", "plus_subaddress"] as const) {
      setRequest(h, ALICE, "spokeo", { replyAlias: request("req-aaaaaaaa", "spokeo", strategy).replyAlias });
      await syncBrokerRepliesViaImap({
        transport: transport(strategy),
        brokerComplianceEmail: COMPLIANCE_EMAIL.spokeo!,
        personId: ALICE,
        brokerId: "spokeo",
        existingRequest: requestOf(h, ALICE, "spokeo"),
        attribution: buildReplyAttributionContext(h, complianceEmailOf),
        fetchFn: async (_config, query) => {
          queries.push(query.replyAlias);
          return [];
        },
      });
    }
    expect(queries).toEqual([undefined, "optout+spokeo@example.com"]);
  });

  it("Spec 030 AC-4: a mailbox address that happens to end in a broker's name is still shared", () => {
    const h = household("none");
    h.people = [h.people[0]!];
    setRequest(h, ALICE, "spokeo", { replyAlias: "my-spokeo@example.com" });
    setRequest(h, ALICE, "acxiom", { replyAlias: "my-spokeo@example.com" });
    expect(attribute(h, reply({ from: "news@shop.example", to: "my-spokeo@example.com" }))).toBeNull();
  });

  it("Spec 030 AC-4: the user's own mailbox is shared even when only one request exists", async () => {
    const h = household("none");
    h.people = [person(ALICE, "Alice", { spokeo: request("req-aaaaaaaa", "spokeo", "none", { replyAlias: "my-spokeo@example.com" }) })];
    const newsletter = reply({ from: "news@shop.example", to: "my-spokeo@example.com" });
    const synced = await sync(h, ALICE, "spokeo", [newsletter], { strategy: "none", mailbox: "My-Spokeo@example.com" });
    expect([synced.updatedRequest.state, synced.unclearReplies]).toEqual(["sent", []]);
  });

  it("Spec 030 AC-4: a broker-specific address in a display name does not count", () => {
    const h = household();
    h.people = [h.people[0]!];
    const from = "news@shop.example";
    for (const name of [
      "optout+spokeo@example.com",
      "Me, optout+spokeo@example.com, again",
      "<optout+spokeo@example.com>",
    ]) {
      expect(attribute(h, reply({ from, to: `"${name}" <optout@example.com>` })), name).toBeNull();
    }
    expect(attribute(h, reply({ from, to: "Someone <x@example.com>, Me <optout+spokeo@example.com>" }))).toBe("req-aaaaaaaa");
  });

  it("Spec 030 AC-4: a comment in an address header does not hide the address or count as one", () => {
    const h = household();
    h.people = [h.people[0]!];
    const elsewhere = { to: "someone@example.com" };
    for (const from of ["privacy@spokeo.example (Privacy Desk)", '"Desk (US)" <privacy@spokeo.example> (via help desk)']) {
      expect(attribute(h, reply({ ...elsewhere, from })), from).toBe("req-aaaaaaaa");
    }
    for (const from of ["x@evil.example (privacy@spokeo.example)", "x@evil.example (<privacy@spokeo.example>)"]) {
      expect(attribute(h, reply({ ...elsewhere, from })), from).toBeNull();
    }
    const from = "desk@vendor.example";
    expect(attribute(h, reply({ from, to: "optout+spokeo@example.com (Requests, US)" }))).toBe("req-aaaaaaaa");
    expect(attribute(h, reply({ from, to: "optout@example.com (Me, optout+spokeo@example.com, again)" }))).toBeNull();

    const nested = ["privacy@spokeo.example (Desk (US) team)", '"A \\" (B" <privacy@spokeo.example>', 'Desk 5" <privacy@spokeo.example>'];
    for (const sender of nested) expect(attribute(h, reply({ ...elsewhere, from: sender })), sender).toBe("req-aaaaaaaa");
    expect(attribute(h, reply({ ...elsewhere, from: "x@evil.example (a (b) <privacy@spokeo.example>)" }))).toBeNull();
  });

  it.each([['"', '\\"'], ["(", "\\("], ["", "("], ["", '"']])("Spec 030 AC-4: a crafted address header (%s then %s) is read quickly", (start, repeated) => {
    const crafted = start + repeated.repeat(100_000);
    const startedAt = performance.now();
    attribute(household(), reply({ from: crafted, to: crafted }));
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it("Spec 030 AC-4: look-alike addresses and domains do not count", () => {
    const h = household();
    h.people = [h.people[0]!];
    const elsewhere = { to: "someone@example.com" };
    expect(attribute(h, reply({ ...elsewhere, from: "privacy@mail.spokeo.example" }))).toBe("req-aaaaaaaa");
    for (const from of [
      "privacy@spokeo.example.evil.example",
      "privacy@notspokeo.example",
      '"privacy@spokeo.example" <x@evil.example>',
    ]) {
      expect(attribute(h, reply({ ...elsewhere, from }))).toBeNull();
    }
    expect(attribute(h, reply({ from: "x@evil.example", to: "xoptout+spokeo@example.com" }))).toBeNull();
  });

  it("Spec 030 AC-4: a broker at a shared mail provider needs its exact address", () => {
    const h = household();
    h.people = [person(ALICE, "Alice", { "custom-shared": request("req-aaaaaaaa", "custom-shared", "none") })];
    const to = "optout@example.com";
    expect(attribute(h, reply({ to, from: sharedProviderAddress("friend-example") }))).toBeNull();
    expect(attribute(h, reply({ to, from: `Desk <${sharedProviderAddress("broker-desk-example")}>` }))).toBe("req-aaaaaaaa");
  });

  it("Spec 030 AC-5: a reply does not move to the next open request when the first one closes", () => {
    const h = household();
    setRequest(h, ALICE, "spokeo", { state: "done_claimed", lastUpdatedAt: "2026-12-10T18:00:00.000Z" });
    expect(attribute(h, reply())).toEqual(["req-aaaaaaaa", "req-bbbbbbbb"]);
    // The same email, once recorded on Alice's request, stays with it.
    setRequest(h, ALICE, "spokeo", { lastReplyMessageId: "<reply-1@spokeo.example>" });
    expect(attribute(h, reply())).toBe("req-aaaaaaaa");
    // A later email can only be about the request that was still open.
    expect(attribute(h, reply({ messageId: "<reply-2@spokeo.example>", date: "Sat, 12 Dec 2026 12:00:00 +0000" }))).toBe("req-bbbbbbbb");
    expect(attribute(h, reply({ messageId: "<reply-3@spokeo.example>", date: "not a date" }))).toEqual(["req-aaaaaaaa", "req-bbbbbbbb"]);
  });

  it("Spec 030 AC-3: no question is asked when every possible request is already done", () => {
    const h = household();
    for (const id of [ALICE, BLAKE]) setRequest(h, id, "spokeo", { state: "no_record", lastUpdatedAt: "2026-12-11T12:00:00.000Z" });
    expect(attribute(h, reply())).toBeNull();
  });

  it("Spec 030 AC-5: a request sent after the reply is not possible", () => {
    const h = household();
    setRequest(h, BLAKE, "spokeo", { sentAt: "2026-12-11T18:00:00.000Z" });
    expect(attribute(h, reply())).toBe("req-aaaaaaaa");
  });

  it("Spec 030 AC-5: a saved question or answer holds after a request closes or its member is removed", async () => {
    const store = new MemoryPeopleStore(household());
    await syncAndSave(store, ALICE, [reply()]);
    await syncAndSave(store, BLAKE, [reply()]);
    expect(store.household.replyReviews).toHaveLength(1);

    const withoutAlice = structuredClone(store.household);
    withoutAlice.people = withoutAlice.people.filter((p) => p.id === BLAKE);
    const blake = await sync(withoutAlice, BLAKE, "spokeo", [reply()]);
    expect([blake.updatedRequest.state, blake.unclearReplies]).toEqual(["sent", []]);

    await dismissReplyReview(store, replyReviewId(reply()), NOW);
    expect(attribute(store.household, reply())).toBeNull();
    await expect(dismissReplyReview(store, replyReviewId(reply()), NOW)).rejects.toThrow("already answered");
  });

  it("Spec 030 AC-5: an applied reply never moves to another request, even after its member is removed", async () => {
    const h = household();
    setRequest(h, BLAKE, "spokeo", { sentAt: "2026-12-10T18:00:00.000Z" });
    h.people = h.people.filter((p) => p.id === ALICE);
    const store = new MemoryPeopleStore(h);
    await syncAndSave(store, ALICE, [reply()]);
    expect(spokeoStates(store.household)).toEqual(["done_claimed"]);

    const blake = person(BLAKE, "Blake", {
      spokeo: request("req-bbbbbbbb", "spokeo", "plus_subaddress", { sentAt: "2026-12-10T18:00:00.000Z" }),
    });
    store.household = { ...store.household, people: [blake] };
    await syncAndSave(store, BLAKE, [reply()]);
    expect(spokeoStates(store.household)).toEqual(["sent"]);
  });

  it("Spec 030 AC-5: an answer is kept while the email can still be found, then dropped", async () => {
    const store = new MemoryPeopleStore(household());
    await syncAndSave(store, ALICE, [reply()]);
    await dismissReplyReview(store, replyReviewId(reply()), NOW);

    // Both requests are replaced, and an unrelated reply triggers a save.
    const replaced = structuredClone(store.household);
    setRequest(replaced, ALICE, "spokeo", { ref: "req-eeeeeeee", sentAt: NOW.toISOString() });
    setRequest(replaced, BLAKE, "spokeo", { ref: "req-ffffffff", sentAt: NOW.toISOString() });
    setRequest(replaced, ALICE, "acxiom", { sentAt: NOW.toISOString() });
    store.household = replaced;
    const unrelated = (n: number, ref: string) => reply({ messageId: `<later-${n}@spokeo.example>`, subject: `Ref: ${ref}` });
    await syncAndSave(store, ALICE, [unrelated(1, "req-eeeeeeee")]);
    expect(attribute(store.household, reply())).toBeNull();
    await syncAndSave(store, BLAKE, [reply()]);
    expect(spokeoStates(store.household)[1]).toBe("sent");

    // A mailbox check starts one day before the oldest request, so months later it cannot return.
    const muchLater = new Date("2027-03-01T12:00:00.000Z");
    const resent = structuredClone(store.household);
    for (const [id, brokerId] of OPEN_REQUESTS) setRequest(resent, id, brokerId, { sentAt: muchLater.toISOString() });
    store.household = resent;
    await syncAndSave(store, BLAKE, [unrelated(2, "req-ffffffff")], { now: muchLater });
    expect(store.household.replyReviews!.map((review) => review.createdAt)).toEqual([muchLater.toISOString()]);
  });

  it("Spec 030 AC-5: a result based on an outdated request is not saved", async () => {
    const store = new MemoryPeopleStore(household());
    const before = store.household;
    const synced = await sync(before, ALICE, "spokeo", [reply({ subject: "Ref: req-aaaaaaaa", text: WANTS_ID })]);
    const changed = structuredClone(before);
    setRequest(changed, ALICE, "spokeo", { state: "done_claimed" });
    store.household = changed;

    const input = { personId: ALICE, brokerId: "spokeo", basedOn: requestOf(before, ALICE, "spokeo"), synced, now: NOW };
    expect((await saveReplySync(store, input)).requestSaved).toBe(false);
    expect(store.household).toEqual(changed);
  });

  const CLOSED = { state: "done_claimed", lastUpdatedAt: "2026-12-11T12:00:00.000Z" } as const;

  it.each([
    ["was added", "sent", (h: Household) => setRequest(h, BLAKE, "spokeo", request("req-bbbbbbbb", "spokeo", "plus_subaddress"))],
    ["was added and closed", "done_claimed", (h: Household) => setRequest(h, BLAKE, "spokeo", request("req-bbbbbbbb", "spokeo", "plus_subaddress", CLOSED))],
    ["was reopened", "sent", (h: Household) => setRequest(h, BLAKE, "spokeo", { state: "sent" })],
    ["was reopened and closed", "done_claimed", (h: Household) => setRequest(h, BLAKE, "spokeo", CLOSED)],
  ])("Spec 030 AC-5: a result is dropped when another request it could be about %s during the mailbox check", async (change, blakeState, apply) => {
    const start = household();
    if (change.startsWith("was added")) start.people[1]!.brokerRunHistory = { spokeo: { lastStatus: "error" } };
    else setRequest(start, BLAKE, "spokeo", { state: "done_claimed", lastUpdatedAt: "2026-12-02T12:00:00.000Z" });
    const store = new MemoryPeopleStore(start);
    const synced = await sync(start, ALICE, "spokeo", [reply()]);
    expect(synced.updatedRequest.state).toBe("done_claimed");

    const changed = structuredClone(start);
    apply(changed);
    store.household = changed;
    const input = { personId: ALICE, brokerId: "spokeo", basedOn: requestOf(start, ALICE, "spokeo"), synced, now: NOW };
    expect(await saveReplySync(store, input)).toMatchObject({ requestSaved: false, newQuestions: 0 });
    expect(store.household).toEqual(changed);

    // The next check sees both requests, so it asks.
    await syncAndSave(store, ALICE, [reply()]);
    expect(spokeoStates(store.household)).toEqual(["sent", blakeState]);
    expect(store.household.replyReviews!.map((review) => [review.status, review.candidates.length])).toEqual([["pending", 2]]);
  });

  it("Spec 030 AC-5: a result is dropped when another broker's address changed during the mailbox check", async () => {
    const start = household("none");
    start.people[1]!.brokerRunHistory = {
      "custom-other": { lastStatus: "submitted", emailRequest: request("req-bbbbbbbb", "custom-other", "none") },
    };
    const saved = { createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() };
    start.customBrokers = [{ id: "custom-other", name: "Other Broker", complianceEmail: "desk@other.example", ...saved }];
    const store = new MemoryPeopleStore(start);
    const message = reply({ to: "optout@example.com" });
    const synced = await sync(start, ALICE, "spokeo", [message]);
    expect(synced.updatedRequest.state).toBe("done_claimed");

    const changed = structuredClone(start);
    changed.customBrokers![0]!.complianceEmail = "desk@spokeo.example";
    store.household = changed;
    const input = { personId: ALICE, brokerId: "spokeo", basedOn: requestOf(start, ALICE, "spokeo"), synced, now: NOW };
    expect((await saveReplySync(store, input)).requestSaved).toBe(false);
    expect(store.household).toEqual(changed);
    await syncAndSave(store, ALICE, [message]);
    expect(requestOf(store.household, ALICE, "spokeo").state).toBe("sent");
    expect(store.household.replyReviews!.map((review) => [review.status, review.candidates.length])).toEqual([["pending", 2]]);
  });

  it("Spec 030 AC-5: a question is not saved with outdated choices, but the user's own answer is saved", async () => {
    const start = household();
    const store = new MemoryPeopleStore(start);
    const input = { personId: ALICE, brokerId: "spokeo", basedOn: requestOf(start, ALICE, "spokeo"), now: NOW };
    const question = await sync(start, ALICE, "spokeo", [reply()]);
    expect(question.unclearReplies).toHaveLength(1);

    const replaced = structuredClone(start);
    setRequest(replaced, BLAKE, "spokeo", { ref: "req-eeeeeeee" });
    store.household = replaced;
    expect((await saveReplySync(store, { ...input, synced: question })).newQuestions).toBe(0);
    expect(store.household).toEqual(replaced);
    await syncAndSave(store, ALICE, [reply()]);
    expect(store.household.replyReviews![0]!.candidates.map((c) => c.ref)).toEqual(["req-aaaaaaaa", "req-eeeeeeee"]);

    // The user chose Alice, so another request that is sent meanwhile does not matter.
    const assignReplyId = replyReviewId(reply());
    const answer = await sync(store.household, ALICE, "spokeo", [reply()], { assignReplyId });
    const added = structuredClone(store.household);
    setRequest(added, BLAKE, "spokeo", { ref: "req-ffffffff" });
    store.household = added;
    expect((await saveReplySync(store, { ...input, synced: answer, assignReplyId })).requestSaved).toBe(true);
    expect(spokeoStates(store.household)).toEqual(["done_claimed", "sent"]);
  });

  it("Spec 030 AC-3: an unclear reply about done requests is asked about once one of them reopens", async () => {
    const store = new MemoryPeopleStore(household());
    const forAlice = reply({ messageId: "<a@spokeo.example>", subject: "Ref: req-aaaaaaaa" });
    const forBlake = reply({ messageId: "<b@spokeo.example>", subject: "Ref: req-bbbbbbbb" });
    await syncAndSave(store, ALICE, [forAlice]);
    await syncAndSave(store, BLAKE, [forBlake, forAlice]);
    expect(spokeoStates(store.household)).toEqual(["done_claimed", "done_claimed"]);

    const refusal = reply({ messageId: "<no@spokeo.example>", subject: "Ref: req-aaaaaaaa", text: "We are unable to process your request and must decline it." });
    const mail = [refusal, reply(), forBlake, forAlice];
    const pending = () => store.household.replyReviews!.filter((review) => review.status === "pending").length;
    await syncAndSave(store, ALICE, mail);
    const reopened = store.household.people;
    expect(requestOf(store.household, ALICE, "spokeo").state).not.toBe("done_claimed");
    expect(pending()).toBe(0);

    await syncAndSave(store, ALICE, mail);
    expect(store.household.people).toEqual(reopened);
    expect(pending()).toBe(1);
  });

  it("Spec 030 AC-1: other people's replies never change a request, in any order of mailbox checks", async () => {
    const texts = [reply().text, WANTS_ID, "We are unable to process your request and must decline it."];
    const message = fc.record({ ref: fc.constantFrom("req-aaaaaaaa", "req-bbbbbbbb", undefined), text: fc.constantFrom(...texts) });
    const check = fc.record({ personId: fc.constantFrom(ALICE, BLAKE), received: fc.nat({ max: 6 }) });
    await fc.assert(
      fc.asyncProperty(fc.array(message, { maxLength: 6 }), fc.array(check, { maxLength: 8 }), async (messages, checks) => {
        const mail = messages.map(({ ref, text }, n) =>
          reply({ messageId: `<mail-${n}@spokeo.example>`, text, ...(ref ? { subject: `Ref: ${ref}` } : {}) }),
        );
        const ordered = [...checks].sort((a, b) => a.received - b.received);
        const run = async (isVisible: (ref: string | undefined) => boolean) => {
          const store = new MemoryPeopleStore(household());
          for (const { personId, received } of ordered) {
            const visible = mail.slice(0, received).filter((_, n) => isVisible(messages[n]!.ref)).reverse();
            await syncAndSave(store, personId, visible);
            const saved = store.household;
            // Repeating a check applies nothing twice. It may ask about a reply if the first one reopened a request.
            await syncAndSave(store, personId, visible);
            const repeated = store.household;
            expect(repeated.people).toEqual(saved.people);
            expect(repeated.replyReviews ?? []).toEqual(expect.arrayContaining(saved.replyReviews ?? []));
            await syncAndSave(store, personId, visible);
            expect(store.household).toEqual(repeated);
          }
          return store.household;
        };
        const together = await run(() => true);
        for (const [personId, ownRef] of [[ALICE, "req-aaaaaaaa"], [BLAKE, "req-bbbbbbbb"]] as const) {
          const alone = await run((ref) => ref === ownRef);
          expect(requestOf(together, personId, "spokeo")).toEqual(requestOf(alone, personId, "spokeo"));
        }
      }),
      { numRuns: 200 },
    );
  });

  it("Spec 030 AC-7: a chosen reply changes only the chosen request, and a missing one changes nothing", async () => {
    const h = household();
    const assignReplyId = replyReviewId(reply());
    const newer = reply({ messageId: "<other@spokeo.example>", text: "We could not verify you. Send a government-issued photo ID." });
    const chosen = await sync(h, BLAKE, "spokeo", [newer, reply()], { assignReplyId });
    expect([chosen.assignment, chosen.updatedRequest.state]).toEqual(["applied", "done_claimed"]);
    const missing = await sync(h, BLAKE, "spokeo", [newer], { assignReplyId });
    expect([missing.assignment, missing.updatedRequest]).toEqual(["not_found", requestOf(h, BLAKE, "spokeo")]);
  });

  it("Spec 030 AC-8: choosing a done request, or one with a newer reply, does not change its state", async () => {
    const h = household();
    const assignReplyId = replyReviewId(reply());
    const newer = reply({ messageId: "<newer@spokeo.example>", subject: "Ref: req-bbbbbbbb", text: "Please send a government-issued photo ID." });
    const older = await sync(h, BLAKE, "spokeo", [newer, reply()], { assignReplyId });
    expect([older.assignment, older.updatedRequest]).toEqual(["recorded", requestOf(h, BLAKE, "spokeo")]);

    setRequest(h, BLAKE, "spokeo", { state: "no_record" });
    const done = await sync(h, BLAKE, "spokeo", [reply()], { assignReplyId });
    expect([done.assignment, done.updatedRequest.state]).toEqual(["recorded", "no_record"]);
  });

  it("Spec 030 AC-8: an older reply never undoes a newer one, even once the newer email is gone", async () => {
    const store = new MemoryPeopleStore(household());
    await syncAndSave(store, BLAKE, [reply()]);
    const newer = reply({ messageId: "<newer@spokeo.example>", subject: "Ref: req-bbbbbbbb", date: "Fri, 11 Dec 2026 12:00:00 +0000", text: WANTS_ID });
    const older = reply({ messageId: "<older@spokeo.example>", subject: "Ref: req-bbbbbbbb", date: "Wed, 09 Dec 2026 12:00:00 +0000" });
    await syncAndSave(store, BLAKE, [newer, older]);
    expect(spokeoStates(store.household)).toEqual(["sent", "wants_id"]);

    for (const mailbox of [[newer, older], [older]]) {
      await syncAndSave(store, BLAKE, mailbox);
      expect(spokeoStates(store.household)).toEqual(["sent", "wants_id"]);
    }
    const chosen = await syncAndSave(store, BLAKE, [reply()], { assignReplyId: replyReviewId(reply()) });
    expect(chosen.assignment).toBe("recorded");
    expect(spokeoStates(store.household)).toEqual(["sent", "wants_id"]);
  });

  it.each([
    ["received", "We have received your request. Ticket number: AB-1234", "AB-1234"],
    ["unclear", "Thanks for being a customer.", undefined],
  ])(
    "Spec 030 AC-8: a newer reply that settles nothing (%s) does not hide an older one",
    async (category, text, ticket) => {
      expect(classifyBrokerReply(text).category).toBe(category);
      const newer = { messageId: "<newer@spokeo.example>", date: "Fri, 11 Dec 2026 12:00:00 +0000", text };
      const store = new MemoryPeopleStore(household());
      const named = [reply({ ...newer, subject: "Ref: req-bbbbbbbb" }), reply({ subject: "Ref: req-bbbbbbbb" })];
      await syncAndSave(store, BLAKE, named);
      expect(spokeoStates(store.household)).toEqual(["sent", "done_claimed"]);
      expect(requestOf(store.household, BLAKE, "spokeo").brokerTicketId).toBe(ticket);

      // The user answers the newer question first.
      const asked = new MemoryPeopleStore(household());
      const unnamed = [reply(newer), reply()];
      await syncAndSave(asked, BLAKE, unnamed);
      await syncAndSave(asked, BLAKE, unnamed, { assignReplyId: replyReviewId(unnamed[0]!) });
      const older = await syncAndSave(asked, BLAKE, unnamed, { assignReplyId: replyReviewId(unnamed[1]!) });
      expect(older.assignment).toBe("applied");
      expect(spokeoStates(asked.household)).toEqual(["sent", "done_claimed"]);
    },
  );

  it("Spec 030 AC-7: Needs You shows one question with every possible request until it is moot", async () => {
    const store = new MemoryPeopleStore(household());
    await syncAndSave(store, ALICE, [reply()]);
    const questions = (h: Household) =>
      buildHouseholdDashboard(h, { now: NOW }).needsYou.filter((item) => item.category === "reply_assignment");

    const h = structuredClone(store.household);
    expect(questions(h)).toHaveLength(1);
    expect(questions(h)[0]).toMatchObject({ actionKind: "assign_reply", replyId: replyReviewId(reply()) });
    expect(questions(h)[0]!.replyChoices!.map((c) => [c.personName, c.brokerId])).toEqual([["Alice Example", "spokeo"], ["Blake Example", "spokeo"]]);

    setRequest(h, ALICE, "spokeo", { state: "done_claimed" });
    expect(questions(h)).toHaveLength(1);
    setRequest(h, BLAKE, "spokeo", { state: "no_record" });
    expect(questions(h)).toEqual([]);
  });

  it("Spec 030 AC-5: a question whose requests were all replaced is hidden, and its reply reaches no new request", async () => {
    const store = new MemoryPeopleStore(household());
    await syncAndSave(store, ALICE, [reply()]);
    const replaced = structuredClone(store.household);
    setRequest(replaced, ALICE, "spokeo", { ref: "req-eeeeeeee" });
    setRequest(replaced, BLAKE, "spokeo", { ref: "req-ffffffff" });
    store.household = replaced;

    const { needsYou } = buildHouseholdDashboard(store.household, { now: NOW });
    expect(needsYou.filter((item) => item.category === "reply_assignment")).toEqual([]);
    await syncAndSave(store, ALICE, [reply()]);
    await syncAndSave(store, BLAKE, [reply()]);
    expect(store.household).toEqual(replaced);
  });

  describe("device sync", () => {
    async function twoDevices() {
      const store = new MemoryPeopleStore(household());
      await syncAndSave(store, ALICE, [reply()]);
      return [new MemoryPeopleStore(store.household), new MemoryPeopleStore(store.household)] as const;
    }
    const assignReplyId = replyReviewId(reply());

    it("Spec 030 AC-10: an answer and its request change win together over an open question", async () => {
      const [phone, laptop] = await twoDevices();
      await syncAndSave(phone, BLAKE, [reply()], { assignReplyId });
      // A later broker run on the other device must not bring the old request back.
      const stale = structuredClone(laptop.household);
      stale.people[1]!.brokerRunHistory.spokeo!.lastRunAt = "2026-12-20T12:00:00.000Z";
      for (const merged of [mergeHouseholds(phone.household, stale), mergeHouseholds(stale, phone.household)]) {
        expect(spokeoStates(merged)).toEqual(["sent", "done_claimed"]);
        expect(merged.replyReviews!.map((r) => [r.status, r.assignedRef])).toEqual([["assigned", "req-bbbbbbbb"]]);
      }
    });

    it("Spec 030 AC-10: different answers on two devices undo both changes and ask again", async () => {
      const [phone, laptop] = await twoDevices();
      await syncAndSave(phone, ALICE, [reply()], { assignReplyId });
      await syncAndSave(laptop, BLAKE, [reply()], { assignReplyId });
      for (const merged of [
        mergeHouseholds(phone.household, laptop.household),
        mergeHouseholds(laptop.household, phone.household),
      ]) {
        expect(spokeoStates(merged)).toEqual(["sent", "sent"]);
        expect(merged.replyReviews!.map((r) => [r.status, r.assignedRef])).toEqual([["pending", undefined]]);
        // The question works again, and the same email can still be applied.
        const store = new MemoryPeopleStore(merged);
        await syncAndSave(store, BLAKE, [reply()], { assignReplyId });
        expect(spokeoStates(store.household)).toEqual(["sent", "done_claimed"]);
      }
    });

    it("Spec 030 AC-10: undoing a conflict keeps a later change that came from another reply", async () => {
      const [phone, laptop] = await twoDevices();
      await syncAndSave(phone, ALICE, [reply()], { assignReplyId });
      const later = structuredClone(phone.household);
      setRequest(later, ALICE, "spokeo", { state: "no_record", lastUpdatedAt: "2026-12-13T12:00:00.000Z" });
      await syncAndSave(laptop, BLAKE, [reply()], { assignReplyId });
      expect(spokeoStates(mergeHouseholds(later, laptop.household))).toEqual(["no_record", "sent"]);
    });

    const LATER = new Date("2026-12-14T12:00:00.000Z");

    /** What each device should agree on, whatever order they synced in. */
    function outcome(h: Household) {
      return { states: spokeoStates(h), reviews: h.replyReviews!.map((r) => [r.status, r.assignedRef]) };
    }

    it("Spec 030 AC-10: an undone answer stays undone when an outdated device syncs again", async () => {
      const [phone, laptop] = await twoDevices();
      await syncAndSave(phone, ALICE, [reply()], { assignReplyId });
      await syncAndSave(laptop, BLAKE, [reply()], { assignReplyId });
      const undone = { states: ["sent", "sent"], reviews: [["pending", undefined]] };
      let merged = mergeHouseholds(phone.household, laptop.household);
      for (const stale of [phone, laptop, phone]) {
        expect(outcome(mergeHouseholds(stale.household, merged))).toEqual(undone);
        merged = mergeHouseholds(merged, stale.household);
        expect(outcome(merged)).toEqual(undone);
      }
    });

    it.each(["assigned", "dismissed"] as const)(
      "Spec 030 AC-10: a new answer (%s) after a conflict holds against both outdated devices",
      async (answer) => {
        const [phone, laptop] = await twoDevices();
        await syncAndSave(phone, ALICE, [reply()], { assignReplyId });
        await syncAndSave(laptop, BLAKE, [reply()], { assignReplyId });
        const store = new MemoryPeopleStore(mergeHouseholds(phone.household, laptop.household));
        if (answer === "assigned") await syncAndSave(store, BLAKE, [reply()], { assignReplyId, now: LATER });
        else await dismissReplyReview(store, assignReplyId, LATER);

        const expected =
          answer === "assigned"
            ? { states: ["sent", "done_claimed"], reviews: [["assigned", "req-bbbbbbbb"]] }
            : { states: ["sent", "sent"], reviews: [["dismissed", undefined]] };
        expect(outcome(store.household)).toEqual(expected);
        for (const stale of [phone.household, laptop.household]) {
          for (const merged of [mergeHouseholds(store.household, stale), mergeHouseholds(stale, store.household)]) {
            expect(outcome(merged)).toEqual(expected);
            // The outdated device can sync again after the first merge was saved.
            expect(outcome(mergeHouseholds(merged, stale))).toEqual(expected);
          }
        }
      },
    );

    it("Spec 030 AC-10: two conflicting replies on one request are both undone", async () => {
      const [phone, laptop] = await twoDevices();
      const newer = reply({ messageId: "<newer@spokeo.example>", date: "Thu, 10 Dec 2026 14:00:00 +0000", text: WANTS_ID });
      const newerId = replyReviewId(newer);
      for (const [device, personId] of [[phone, ALICE], [laptop, BLAKE]] as const) {
        await syncAndSave(device, personId, [newer, reply()]);
        // The older reply is chosen while it is the only one in the mailbox, so both change the request.
        const first = reply({ text: WANTS_ID });
        await syncAndSave(device, personId, [first], { assignReplyId });
        await syncAndSave(device, personId, [newer, first], { assignReplyId: newerId, now: LATER });
        expect(requestOf(device.household, personId, "spokeo")).toMatchObject({ state: "wants_id", refusalCount: 2 });
      }
      const merged = mergeHouseholds(phone.household, laptop.household);
      for (const personId of [ALICE, BLAKE]) {
        expect(requestOf(merged, personId, "spokeo")).toEqual(requestOf(household(), personId, "spokeo"));
      }
    });

    it.each(["Alice's request", "None of these", "no answer"])(
      "Spec 030 AC-10: three devices agree in every sync order when the third gave %s",
      async (third) => {
        const [phone, laptop] = await twoDevices();
        const tablet = new MemoryPeopleStore(phone.household);
        await syncAndSave(phone, ALICE, [reply()], { assignReplyId });
        await syncAndSave(laptop, BLAKE, [reply()], { assignReplyId });
        if (third === "Alice's request") await syncAndSave(tablet, ALICE, [reply()], { assignReplyId, now: LATER });
        if (third === "None of these") await dismissReplyReview(tablet, assignReplyId, LATER);

        const [a, b, c] = [phone.household, laptop.household, tablet.household];
        for (const [x, y, z] of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]] as const) {
          const expected = { states: ["sent", "sent"], reviews: [["pending", undefined]] };
          expect(outcome(mergeHouseholds(mergeHouseholds(x, y), z))).toEqual(expected);
          expect(outcome(mergeHouseholds(x, mergeHouseholds(y, z)))).toEqual(expected);
        }
      },
    );

    it("Spec 030 AC-10: undoing a conflict keeps what another reply changed on the other device", async () => {
      const [phone, laptop] = await twoDevices();
      await syncAndSave(phone, ALICE, [reply()], { assignReplyId });
      const earlier = new Date("2026-12-12T06:00:00.000Z");
      const aboutAlice = reply({ messageId: "<id@spokeo.example>", subject: "Ref: req-aaaaaaaa", text: WANTS_ID });
      await syncAndSave(laptop, ALICE, [aboutAlice], { now: earlier });
      await syncAndSave(laptop, BLAKE, [reply()], { assignReplyId });
      for (const merged of [
        mergeHouseholds(phone.household, laptop.household),
        mergeHouseholds(laptop.household, phone.household),
      ]) {
        expect(spokeoStates(merged)).toEqual(["wants_id", "sent"]);
      }
    });

    it("Spec 030 AC-10: undoing a conflict keeps what an earlier reply set, in every sync order", async () => {
      const earlier = reply({
        messageId: "<id@spokeo.example>",
        subject: "Ref: req-aaaaaaaa",
        text: WANTS_ID,
        date: "Thu, 10 Dec 2026 08:00:00 +0000",
      });
      const h = household();
      setRequest(h, ALICE, "spokeo", {
        state: "wants_id",
        refusalCount: 1,
        lastReplyMessageId: earlier.messageId,
        lastUpdatedAt: "2026-12-10T09:00:00.000Z",
        brokerTicketId: "TICKET-1",
        pendingConfirmationUrl: "https://spokeo.example/confirm",
        confirmationLinkStatus: "pending",
      });
      const start = new MemoryPeopleStore(h);
      await syncAndSave(start, BLAKE, [reply()]);
      const [phone, laptop] = [new MemoryPeopleStore(start.household), new MemoryPeopleStore(start.household)];
      const answered = await syncAndSave(phone, ALICE, [reply(), earlier], { assignReplyId });
      expect(answered.assignment).toBe("applied");
      await syncAndSave(laptop, BLAKE, [reply()], { assignReplyId });

      const [a, b] = [phone.household, laptop.household];
      for (const merged of [
        mergeHouseholds(a, b),
        mergeHouseholds(b, a),
        mergeHouseholds(mergeHouseholds(a, b), a),
        mergeHouseholds(a, mergeHouseholds(a, b)),
      ]) {
        const store = new MemoryPeopleStore(merged);
        expect(requestOf(store.household, ALICE, "spokeo")).toEqual(requestOf(h, ALICE, "spokeo"));
        const synced = await syncAndSave(store, ALICE, [reply(), earlier]);
        expect(synced.newRepliesCount).toBe(0);
        expect(requestOf(store.household, ALICE, "spokeo")).toEqual(requestOf(h, ALICE, "spokeo"));
      }
    });

    it("Spec 030 AC-10: copies changed at the same moment merge the same in both directions", () => {
      const copy = (change: Partial<BrokerEmailRequest>) => {
        const h = household();
        setRequest(h, ALICE, "spokeo", { lastUpdatedAt: NOW.toISOString(), ...change });
        return h;
      };
      const merge = (a: Household, b: Household) => requestOf(mergeHouseholds(a, b), ALICE, "spokeo");

      const [done, wantsId] = [copy({ state: "done_claimed" }), copy({ state: "wants_id" })];
      expect(merge(done, wantsId)).toEqual(merge(wantsId, done));

      // Opening a link keeps the date, so its result must win over the copy that still waits for it.
      const pending = copy({ confirmationLinkStatus: "pending" });
      for (const confirmationLinkStatus of ["failed", "blocked"] as const) {
        const tried = copy({ confirmationLinkStatus });
        expect(merge(tried, pending).confirmationLinkStatus).toBe(confirmationLinkStatus);
        expect(merge(pending, tried).confirmationLinkStatus).toBe(confirmationLinkStatus);
      }
    });

    it("Spec 030 AC-10: the same answer given at the same moment merges the same in both directions", async () => {
      const [phone, laptop] = await twoDevices();
      const changed = structuredClone(laptop.household);
      setRequest(changed, ALICE, "spokeo", { state: "wants_id", refusalCount: 1, lastUpdatedAt: "2026-12-11T12:00:00.000Z" });
      const other = new MemoryPeopleStore(changed);
      await syncAndSave(phone, ALICE, [reply()], { assignReplyId });
      await syncAndSave(other, ALICE, [reply()], { assignReplyId });
      const [a, b] = [mergeHouseholds(phone.household, other.household), mergeHouseholds(other.household, phone.household)];
      expect(a.replyReviews).toEqual(b.replyReviews);
      expect(requestOf(a, ALICE, "spokeo")).toEqual(requestOf(b, ALICE, "spokeo"));
    });

    it("Spec 030 AC-10: undoing answers given at the same moment does not depend on the sync order", async () => {
      const [phone, laptop] = await twoDevices();
      const changed = structuredClone(laptop.household);
      setRequest(changed, ALICE, "spokeo", { state: "wants_id", refusalCount: 1, lastUpdatedAt: "2026-12-11T12:00:00.000Z" });
      const [tablet, other] = [new MemoryPeopleStore(laptop.household), new MemoryPeopleStore(changed)];
      await syncAndSave(phone, ALICE, [reply()], { assignReplyId });
      await syncAndSave(other, ALICE, [reply()], { assignReplyId });
      await syncAndSave(tablet, BLAKE, [reply()], { assignReplyId });
      const [a, b, c] = [phone.household, other.household, tablet.household];
      for (const merged of [
        mergeHouseholds(mergeHouseholds(a, b), c),
        mergeHouseholds(mergeHouseholds(b, a), c),
        mergeHouseholds(a, mergeHouseholds(b, c)),
        mergeHouseholds(b, mergeHouseholds(c, a)),
      ]) {
        expect(requestOf(merged, ALICE, "spokeo")).toEqual(requestOf(changed, ALICE, "spokeo"));
        expect(spokeoStates(merged)[1]).toBe("sent");
      }
    });

    it("Spec 030 AC-5: a handled reply is not applied again when its headers are spaced differently", async () => {
      const store = new MemoryPeopleStore(household());
      const refused = reply({ subject: "Re: Data Deletion Request [Ref: req-aaaaaaaa]", references: "<a@example.com> <b@example.com>", text: WANTS_ID });
      await syncAndSave(store, ALICE, [refused]);
      const respaced = { ...refused, subject: "Re: Data Deletion Request  [Ref: req-aaaaaaaa]", references: "<a@example.com>\r\n\t<b@example.com>" };
      expect((await syncAndSave(store, ALICE, [respaced])).newRepliesCount).toBe(0);
      expect(requestOf(store.household, ALICE, "spokeo").refusalCount).toBe(1);
    });

    it("Spec 030 AC-5: a mailbox check does not apply a reply that was given to another request meanwhile", async () => {
      const onlyAlice = household();
      onlyAlice.people[1]!.brokerRunHistory = {};
      const synced = await sync(onlyAlice, ALICE, "spokeo", [reply()]);
      expect(synced.appliedReplyId).toBe(assignReplyId);

      const store = new MemoryPeopleStore(household());
      await syncAndSave(store, BLAKE, [reply()]);
      await syncAndSave(store, BLAKE, [reply()], { assignReplyId });
      const saved = await saveReplySync(store, { personId: ALICE, brokerId: "spokeo", basedOn: requestOf(onlyAlice, ALICE, "spokeo"), synced, now: NOW });
      expect(saved.requestSaved).toBe(false);
      expect(spokeoStates(store.household)).toEqual(["sent", "done_claimed"]);
    });

    it("Spec 030 AC-10: after a conflict, the copy that still has the ticket number wins", async () => {
      const h = household();
      setRequest(h, ALICE, "spokeo", { state: "received", brokerTicketId: "CASE-1" });
      const start = new MemoryPeopleStore(h);
      await syncAndSave(start, ALICE, [reply()]);
      const [phone, laptop] = [new MemoryPeopleStore(start.household), new MemoryPeopleStore(start.household)];
      await syncAndSave(phone, ALICE, [reply()], { assignReplyId });
      await syncAndSave(laptop, BLAKE, [reply()], { assignReplyId });
      for (const merged of [mergeHouseholds(phone.household, laptop.household), mergeHouseholds(laptop.household, phone.household)]) {
        expect(requestOf(merged, ALICE, "spokeo")).toEqual(requestOf(h, ALICE, "spokeo"));
      }
    });

    it("Spec 030 AC-8: an older reply without a date is not applied once the newer email is gone", async () => {
      const about = { subject: "Ref: req-aaaaaaaa", date: undefined };
      const store = new MemoryPeopleStore(household());
      const older = reply({ ...about, messageId: "<older@spokeo.example>" });
      await syncAndSave(store, ALICE, [reply({ ...about, messageId: "<newer@spokeo.example>", text: WANTS_ID }), older]);
      await syncAndSave(store, ALICE, [older]);
      expect(spokeoStates(store.household)[0]).toBe("wants_id");
    });

    it("Spec 030 AC-8: a reply assigned again after a conflict does not undo a newer one that is gone", async () => {
      const unclear = reply({ date: undefined });
      const id = replyReviewId(unclear);
      const [phone, laptop] = [new MemoryPeopleStore(household()), new MemoryPeopleStore(household())];
      for (const [device, person] of [[phone, ALICE], [laptop, BLAKE]] as const) {
        await syncAndSave(device, person, [unclear]);
        await syncAndSave(device, person, [unclear], { assignReplyId: id });
      }
      const store = new MemoryPeopleStore(mergeHouseholds(phone.household, laptop.household));
      const newer = reply({ subject: "Ref: req-aaaaaaaa", messageId: "<newer@spokeo.example>", text: WANTS_ID });
      await syncAndSave(store, ALICE, [newer, unclear]);
      expect((await syncAndSave(store, ALICE, [newer, unclear], { assignReplyId: id })).assignment).toBe("recorded");
      await syncAndSave(store, ALICE, [unclear]);
      expect(spokeoStates(store.household)).toEqual(["wants_id", "sent"]);
    });

    it("Spec 030 AC-5: a follow-up email does not make a handled reply look lost", async () => {
      const store = new MemoryPeopleStore(household());
      const refused = reply({ subject: "Ref: req-aaaaaaaa", text: WANTS_ID });
      await syncAndSave(store, ALICE, [refused]);
      const { refusalCount, lastReplyMessageId } = requestOf(store.household, ALICE, "spokeo");
      // The send routes build the request from scratch, so they do not know about the list of applied replies.
      const followUp = request("req-aaaaaaaa", "spokeo", "plus_subaddress", { refusalCount, lastReplyMessageId, lastUpdatedAt: "2026-12-13T12:00:00.000Z" });
      await saveBrokerEmailRequest(store, ALICE, "spokeo", followUp);
      const synced = await syncAndSave(store, ALICE, [refused], { now: new Date("2026-12-14T12:00:00.000Z") });
      expect(synced.newRepliesCount).toBe(0);
      expect(requestOf(store.household, ALICE, "spokeo")).toMatchObject({ state: "sent", refusalCount: 1 });
    });

    it("Spec 030 AC-8: an earlier reply with a wrong date is not applied again once the newer email is gone", async () => {
      const store = new MemoryPeopleStore(household());
      const misdated = reply({ subject: "Ref: req-aaaaaaaa", messageId: "<a@spokeo.example>", date: "Sat, 12 Dec 2026 11:00:00 +0000", text: WANTS_ID });
      const second = reply({ subject: "Ref: req-aaaaaaaa", messageId: "<b@spokeo.example>", text: "Please click the link to confirm your request." });
      await syncAndSave(store, ALICE, [misdated]);
      await syncAndSave(store, ALICE, [second, misdated]);
      const handled = store.household;
      expect(spokeoStates(handled)[0]).toBe("click_link");
      await syncAndSave(store, ALICE, [misdated]);
      expect(store.household).toEqual(handled);
    });

    it("Spec 030 AC-10: a vault without reply records merges unchanged", () => {
      expect(mergeHouseholds(household(), household()).replyReviews).toBeUndefined();
    });
  });

  describe("different replies that share a Message-ID", () => {
    const messageId = "<ticket@spokeo.example>";
    const at = (hour: number) => `Thu, 10 Dec 2026 ${hour}:00:00 +0000`;
    /** When the last reply was applied to a request that has no reply records yet. */
    const HANDLED_AT = "2026-12-10T15:00:00.000Z";

    it.each([
      ["subject", { subject: "Ref: req-aaaaaaaa" }, { subject: "Ref: req-bbbbbbbb" }],
      ["text", { text: "Deleted. Ref: req-aaaaaaaa" }, { text: "We have deleted your listing. Ref: req-bbbbbbbb" }],
      [
        "thread",
        { inReplyTo: "<req-aaaaaaaa.0001@example.com>" },
        { inReplyTo: "<req-bbbbbbbb.0001@example.com>" },
      ],
    ])("Spec 030 AC-1: each reaches the request named in its %s", async (_where, aboutAlice, aboutBlake) => {
      const store = new MemoryPeopleStore(household());
      await syncAndSave(store, ALICE, [reply({ messageId, ...aboutAlice })]);
      await syncAndSave(store, BLAKE, [reply({ messageId, ...aboutBlake })]);
      expect(store.household.replyReviews!.map((r) => r.assignedRef)).toEqual(["req-aaaaaaaa", "req-bbbbbbbb"]);
      expect(spokeoStates(store.household)[1]).toBe("done_claimed");
    });

    it("Spec 030 AC-1: a later one about the same request is still applied", async () => {
      const store = new MemoryPeopleStore(household());
      const first = reply({ messageId, subject: "Ref: req-aaaaaaaa", date: at(10), text: WANTS_ID });
      const second = reply({ messageId, subject: "Ref: req-aaaaaaaa", date: at(14) });
      await syncAndSave(store, ALICE, [first]);
      expect(spokeoStates(store.household)[0]).toBe("wants_id");
      await syncAndSave(store, ALICE, [second, first]);
      expect(spokeoStates(store.household)[0]).toBe("done_claimed");
    });

    it("Spec 030 AC-3: one that names no request is a question, not a repeat of the first", async () => {
      const store = new MemoryPeopleStore(household());
      await syncAndSave(store, ALICE, [reply({ messageId, subject: "Ref: req-aaaaaaaa", date: at(10), text: WANTS_ID })]);
      const synced = await syncAndSave(store, ALICE, [reply({ messageId, date: at(14) })]);
      expect(synced.unclearReplies).toHaveLength(1);
    });

    it("Spec 030 AC-5: a reply applied before reply records existed is not applied again", async () => {
      const h = household();
      setRequest(h, ALICE, "spokeo", { state: "wants_id", refusalCount: 1, lastReplyMessageId: messageId, lastUpdatedAt: HANDLED_AT });
      const synced = await syncAll(h, [reply({ messageId, text: WANTS_ID })], "plus_subaddress");
      expect(synced.map((s) => [s.newRepliesCount, s.unclearReplies.length])).toEqual([[0, 0], [0, 0], [0, 0]]);
    });

    it("Spec 030 AC-8: answering an older question does not apply that earlier reply again", async () => {
      const h = household();
      setRequest(h, ALICE, "spokeo", { state: "wants_id", refusalCount: 1, lastReplyMessageId: messageId, lastUpdatedAt: HANDLED_AT });
      const store = new MemoryPeopleStore(h);
      const applied = reply({ messageId, subject: "Ref: req-aaaaaaaa", date: at(14), text: WANTS_ID });
      const older = reply({ messageId: "<older@spokeo.example>", date: at(10) });
      const mailbox = [applied, older];
      await syncAndSave(store, BLAKE, mailbox);
      const chosen = await syncAndSave(store, ALICE, mailbox, { assignReplyId: replyReviewId(older) });
      expect(chosen.assignment).toBe("recorded");

      const again = await syncAndSave(store, ALICE, mailbox);
      expect(again.newRepliesCount).toBe(0);
      expect(requestOf(store.household, ALICE, "spokeo")).toMatchObject({ state: "wants_id", refusalCount: 1 });
    });

    it("Spec 030 AC-1: a later one is applied when the first was handled before reply records existed", async () => {
      const h = household();
      setRequest(h, ALICE, "spokeo", { state: "wants_id", refusalCount: 1, lastReplyMessageId: messageId, lastUpdatedAt: HANDLED_AT });
      const store = new MemoryPeopleStore(h);
      const first = reply({ messageId, subject: "Ref: req-aaaaaaaa", date: at(10), text: WANTS_ID });
      const second = reply({ messageId, subject: "Ref: req-aaaaaaaa", date: at(14) });
      await syncAndSave(store, ALICE, [first]);
      expect(requestOf(store.household, ALICE, "spokeo")).toMatchObject({ state: "wants_id", refusalCount: 1 });
      await syncAndSave(store, ALICE, [second, first]);
      expect(spokeoStates(store.household)[0]).toBe("done_claimed");
    });

    it("Spec 030 AC-1: a later one is applied after the user assigned the first", async () => {
      const store = new MemoryPeopleStore(household());
      const first = reply({ messageId, date: at(10), text: WANTS_ID });
      const second = reply({ messageId, subject: "Ref: req-aaaaaaaa", date: at(14) });
      await syncAndSave(store, ALICE, [first]);
      await syncAndSave(store, ALICE, [first], { assignReplyId: replyReviewId(first) });
      expect(spokeoStates(store.household)[0]).toBe("wants_id");
      await syncAndSave(store, ALICE, [second, first]);
      expect(spokeoStates(store.household)[0]).toBe("done_claimed");
    });

    it("Spec 030 AC-5: every header and quoted reference counts toward the id", () => {
      const variants = [
        {},
        { from: "desk@vendor.example" },
        { date: at(14) },
        { subject: "Request completed" },
        { inReplyTo: "<a@example.com>" },
        { references: "<a@example.com>" },
        { text: "Ref: req-aaaaaaaa" },
        { text: "Ref: req-bbbbbbbb" },
      ];
      const ids = variants.map((extra) => replyReviewId(reply({ messageId, ...extra })));
      expect(new Set(ids).size).toBe(variants.length);
    });

    it("Spec 030 AC-5: the id does not depend on how the text was extracted", () => {
      expect(replyReviewId(reply({ text: "Your listing is gone." }))).toBe(replyReviewId(reply()));
    });
  });

  it("Spec 030 AC-9: replies without a Message-ID get separate one-way ids", () => {
    const a = replyReviewId(reply({ messageId: undefined }));
    expect(a).toMatch(/^reply-[0-9a-f]{32}$/);
    expect(replyReviewId(reply({ messageId: undefined, text: "Something else" }))).not.toBe(a);
  });
});
