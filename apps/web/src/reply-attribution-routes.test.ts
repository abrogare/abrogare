import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LocalEncryptedFileStore,
  replyReviewId,
  type FetchedImapReply,
  type NeedsYouItem,
  type PersonRecord,
} from "@abrogare/core";
import { buildServer } from "./server.js";

const PASSPHRASE = "test-passphrase-spec030-replies-99";
const ORIGIN = "http://127.0.0.1:4173";
const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BLAKE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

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
        lastRunAt: "2026-12-01T12:00:00.000Z",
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

const REPLY_ID = replyReviewId(reply());

// Each vault read and write derives a key, which is slow on a busy CI machine.
describe("reply attribution routes (Spec 030)", { timeout: 30_000 }, () => {
  let dir: string;
  let store: LocalEncryptedFileStore;
  let mailbox: FetchedImapReply[];
  let cleanups: Array<() => void>;
  const originalStorePath = process.env.ABROGARE_WEB_STORE_PATH;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "abrogare-reply-routes-"));
    const storePath = join(dir, "household.json.enc");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    cleanups = [];
    mailbox = [reply()];
    store = new LocalEncryptedFileStore(storePath, PASSPHRASE);
    await store.save({
      people: [member(ALICE, "Alice", "req-aaaaaaaa"), member(BLAKE, "Blake", "req-bbbbbbbb")],
      relationships: [],
      settings: {
        builtinSolverEnabled: false,
        emailTransport: {
          smtpHost: "smtp.example.com",
          smtpPort: 465,
          smtpSecurity: "tls",
          imapHost: "imap.example.com",
          imapPort: 993,
          username: "optout@example.com",
          fromAddress: "optout@example.com",
          password: "test-pw",
          aliasStrategy: "plus_subaddress",
          maxEmailsPerDay: 15,
        },
      },
    });
  });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    if (originalStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = originalStorePath;
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(options: { worker?: boolean } = {}) {
    const app = buildServer({
      enableBackgroundWorker: options.worker ?? false,
      backgroundWorkerPollIntervalMs: 250,
      fetchImapRepliesFn: async () => mailbox,
      sendSmtpEmailFn: async () => {
        throw new Error("A reply sync must never send email.");
      },
      onRegisterCleanup: (fn) => cleanups.push(fn),
    });
    const unlocked = await app.request("/api/unlock", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ passphrase: PASSPHRASE }),
    });
    expect(unlocked.status).toBe(200);
    const cookie = `abrogare_session=${/abrogare_session=([^;]+)/.exec(unlocked.headers.get("set-cookie") ?? "")![1]}`;
    const post = (path: string, body?: object) =>
      app.request(path, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    return {
      post,
      syncReplies: (personId: string, assignReplyId?: string) =>
        post(`/api/people/${personId}/brokers/spokeo/email-sync`, assignReplyId ? { assignReplyId } : undefined),
      questions: async () => {
        const res = await app.request("/api/dashboard", { headers: { cookie } });
        expect(res.status).toBe(200);
        const { needsYou } = (await res.json()) as { needsYou: NeedsYouItem[] };
        return needsYou.filter((item) => item.category === "reply_assignment");
      },
    };
  }

  async function saved() {
    const household = await store.load();
    return {
      states: household.people.map((p) => p.brokerRunHistory.spokeo!.emailRequest!.state),
      reviews: (household.replyReviews ?? []).map((review) => [review.status, review.assignedRef]),
    };
  }

  it("Spec 030 AC-6: the email-sync route changes only the request a reply names", async () => {
    mailbox = [reply({ subject: "Re: Data Deletion Request [Ref: req-bbbbbbbb]" })];
    const { syncReplies } = await start();
    expect(await (await syncReplies(ALICE)).json()).toMatchObject({ newRepliesCount: 0, unclearRepliesCount: 0 });
    expect(await saved()).toEqual({ states: ["sent", "sent"], reviews: [] });
    expect(await (await syncReplies(BLAKE)).json()).toMatchObject({ newRepliesCount: 1 });
    expect(await saved()).toEqual({ states: ["sent", "done_claimed"], reviews: [] });
  });

  it("Spec 030 AC-6: the background worker changes only the request a reply names, and asks when it is unclear", async () => {
    mailbox = [reply(), reply({ messageId: "<reply-2@spokeo.example>", subject: "Ref: req-bbbbbbbb" })];
    const { post } = await start({ worker: true });
    const queued = await post("/api/engine/jobs", { personId: ALICE, brokerId: "spokeo", jobType: "imap_sync" });
    expect(queued.status).toBe(201);
    await expect
      .poll(saved, { timeout: 20_000, interval: 100 })
      .toEqual({ states: ["sent", "done_claimed"], reviews: [["pending", undefined]] });
  });

  it("Spec 030 AC-7: an unclear reply is one question, and choosing a request changes only that one", async () => {
    const { syncReplies, questions } = await start();
    expect(await (await syncReplies(ALICE)).json()).toMatchObject({ newRepliesCount: 0, unclearRepliesCount: 1 });
    await syncReplies(BLAKE);
    expect(await saved()).toEqual({ states: ["sent", "sent"], reviews: [["pending", undefined]] });
    const [question, ...others] = await questions();
    expect(others).toEqual([]);
    expect(question!.replyId).toBe(REPLY_ID);
    expect(question!.replyChoices!.map((choice) => choice.personId)).toEqual([ALICE, BLAKE]);

    const chosen = await syncReplies(BLAKE, REPLY_ID);
    expect([chosen.status, ((await chosen.json()) as { assignment: string }).assignment]).toEqual([200, "applied"]);
    expect(await saved()).toEqual({ states: ["sent", "done_claimed"], reviews: [["assigned", "req-bbbbbbbb"]] });
    expect(await questions()).toEqual([]);

    // The answer holds: a second choice and a later sync change nothing.
    expect((await syncReplies(ALICE, REPLY_ID)).status).toBe(409);
    await syncReplies(ALICE);
    expect(await saved()).toEqual({ states: ["sent", "done_claimed"], reviews: [["assigned", "req-bbbbbbbb"]] });
  });

  it("Spec 030 AC-7: two answers at once apply the reply to one request only", async () => {
    const { syncReplies } = await start();
    await syncReplies(ALICE);
    const results = await Promise.all([syncReplies(ALICE, REPLY_ID), syncReplies(BLAKE, REPLY_ID)]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect((await saved()).states.filter((state) => state === "done_claimed")).toHaveLength(1);
  });

  it("Spec 030 AC-7: 'None of these' changes no request and is not asked again", async () => {
    const { post, syncReplies, questions } = await start();
    await syncReplies(ALICE);
    expect((await post(`/api/reply-reviews/${REPLY_ID}/dismiss`)).status).toBe(200);
    expect((await post(`/api/reply-reviews/${REPLY_ID}/dismiss`)).status).toBe(409);
    await syncReplies(ALICE);
    await syncReplies(BLAKE);
    expect(await saved()).toEqual({ states: ["sent", "sent"], reviews: [["dismissed", undefined]] });
    expect(await questions()).toEqual([]);
  });

  it("Spec 030 AC-7: a missing email or a replaced request changes nothing and keeps the question", async () => {
    const { syncReplies, questions } = await start();
    await syncReplies(ALICE);
    mailbox = [];
    expect((await syncReplies(ALICE, REPLY_ID)).status).toBe(404);
    expect(await questions()).toHaveLength(1);

    mailbox = [reply()];
    const household = await store.load();
    household.people[1]!.brokerRunHistory.spokeo!.emailRequest!.ref = "req-dddddddd";
    await store.save(household);
    expect((await syncReplies(BLAKE, REPLY_ID)).status).toBe(409);
    expect(await saved()).toEqual({ states: ["sent", "sent"], reviews: [["pending", undefined]] });
    expect((await questions())[0]!.replyChoices!.map((choice) => choice.personId)).toEqual([ALICE]);
  });

  it("Spec 030 AC-7: an invalid or unknown reply id is refused", async () => {
    const { post, syncReplies } = await start();
    const unknown = `reply-${"0".repeat(32)}`;
    expect((await syncReplies(ALICE, "reply-1")).status).toBe(400);
    expect((await syncReplies(ALICE, unknown)).status).toBe(409);
    expect((await post("/api/reply-reviews/nope/dismiss")).status).toBe(400);
    expect((await post(`/api/reply-reviews/${unknown}/dismiss`)).status).toBe(409);
    expect(await saved()).toEqual({ states: ["sent", "sent"], reviews: [] });
  });

  it("Spec 030 AC-9: a saved question holds no message text, subject, or address", async () => {
    const { syncReplies } = await start();
    await syncReplies(ALICE);
    const [review] = (await store.load()).replyReviews!;
    expect(Object.keys(review!).sort()).toEqual(["candidates", "createdAt", "id", "receivedAt", "senderDomain", "status"]);
    expect(review!.senderDomain).toBe("spokeo.com");
    for (const hidden of ["deleted your listing", "Data Deletion", "privacy@", "optout+", "reply-1@"]) {
      expect(JSON.stringify(review)).not.toContain(hidden);
    }
  });
});
