import { describe, expect, it } from "vitest";
import type { BrokerEmailRequest, Household, PersonRecord } from "../people/types.js";
import { buildBrokerAliasAddress, type EmailAliasStrategy } from "./aliases.js";
import { syncBrokerRepliesViaImap, type ResolvedEmailTransportConfig } from "./email-service.js";
import type { FetchedImapReply } from "./imap-transport.js";
import { answerReplyReview, mergeReplyReviews, recordPendingReplyReviews } from "../people/reply-review-commands.js";
import type { PeopleStore } from "../people/store.js";
import { buildHouseholdDashboard } from "../dashboard/summary.js";
import { attributeReply, buildReplyAttributionContext, replyReviewId } from "./reply-attribution.js";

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
  options: { strategy?: EmailAliasStrategy; assignReplyId?: string } = {},
) {
  return syncBrokerRepliesViaImap({
    transport: transport(options.strategy ?? "plus_subaddress"),
    brokerComplianceEmail: COMPLIANCE_EMAIL[brokerId]!,
    existingRequest: requestOf(h, personId, brokerId),
    personId,
    brokerId,
    attribution: buildReplyAttributionContext(h, (id) => COMPLIANCE_EMAIL[id]),
    now: NOW,
    fetchFn: async () => replies,
    ...(options.assignReplyId ? { assignReplyId: options.assignReplyId } : {}),
  });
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
    const result = attributeReply(message, buildReplyAttributionContext(h, (id) => COMPLIANCE_EMAIL[id]));
    if (result.kind === "request") return result.request.request.ref;
    return result.kind === "unclear" ? result.candidates.map((c) => c.ref) : null;
  }

  function memoryStore(initial: Household): PeopleStore & { current: () => Household } {
    let saved = initial;
    return {
      load: async () => structuredClone(saved),
      save: async (next: Household) => {
        saved = structuredClone(next);
      },
      current: () => saved,
    } as PeopleStore & { current: () => Household };
  }

  function setRequest(h: Household, personId: string, brokerId: string, change: Partial<BrokerEmailRequest>) {
    const entry = h.people.find((p) => p.id === personId)!.brokerRunHistory[brokerId]!;
    entry.emailRequest = { ...entry.emailRequest!, ...change };
  }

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
        attribution: buildReplyAttributionContext(h, (id) => COMPLIANCE_EMAIL[id]),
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
    const store = memoryStore(household());
    const first = await sync(store.current(), ALICE, "spokeo", [reply()]);
    expect(await recordPendingReplyReviews(store, first.unclearReplies)).toBe(1);
    expect(await recordPendingReplyReviews(store, first.unclearReplies)).toBe(0);

    const withoutAlice = store.current();
    withoutAlice.people = withoutAlice.people.filter((p) => p.id === BLAKE);
    const blake = await sync(withoutAlice, BLAKE, "spokeo", [reply()]);
    expect([blake.updatedRequest.state, blake.unclearReplies]).toEqual(["sent", []]);

    await answerReplyReview(store, replyReviewId(reply()), "dismissed", NOW);
    expect(attribute(store.current(), reply())).toBeNull();
    await expect(answerReplyReview(store, replyReviewId(reply()), "dismissed", NOW)).rejects.toThrow("already answered");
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

  it("Spec 030 AC-7: Needs You shows one question with every possible request until it is moot", async () => {
    const store = memoryStore(household());
    await recordPendingReplyReviews(store, (await sync(store.current(), ALICE, "spokeo", [reply()])).unclearReplies);
    const questions = (h: Household) =>
      buildHouseholdDashboard(h, { now: NOW }).needsYou.filter((item) => item.category === "reply_assignment");

    const h = store.current();
    expect(questions(h)).toHaveLength(1);
    expect(questions(h)[0]).toMatchObject({ actionKind: "assign_reply", replyId: replyReviewId(reply()) });
    expect(questions(h)[0]!.replyChoices!.map((c) => [c.personName, c.brokerId])).toEqual([["Alice Example", "spokeo"], ["Blake Example", "spokeo"]]);

    setRequest(h, ALICE, "spokeo", { state: "done_claimed" });
    expect(questions(h)).toHaveLength(1);
    setRequest(h, BLAKE, "spokeo", { state: "no_record" });
    expect(questions(h)).toEqual([]);
  });

  it("Spec 030 AC-5: device sync keeps an answer over an open question", async () => {
    const [pending] = (await sync(household(), ALICE, "spokeo", [reply()])).unclearReplies;
    const answered = { ...pending!, status: "dismissed" as const, resolvedAt: NOW.toISOString() };
    expect(mergeReplyReviews([pending!], [answered])).toEqual([answered]);
    expect(mergeReplyReviews([answered], [pending!])).toEqual([answered]);
    expect(mergeReplyReviews(undefined, undefined)).toBeUndefined();
  });

  it("Spec 030 AC-9: replies without a Message-ID get separate one-way ids", () => {
    const a = replyReviewId(reply({ messageId: undefined }));
    expect(a).toMatch(/^reply-[0-9a-f]{32}$/);
    expect(replyReviewId(reply({ messageId: undefined, text: "Something else" }))).not.toBe(a);
  });
});
