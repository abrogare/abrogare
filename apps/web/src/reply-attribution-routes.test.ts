import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isPossibleReply,
  LocalEncryptedFileStore,
  mergeHouseholds,
  replyReviewId,
  type FetchedImapReply,
  type Household,
  type NeedsYouItem,
  type PersonRecord,
} from "@abrogare/core";
import { buildServer } from "./server.js";

const PASSPHRASE = "test-passphrase-spec030-replies-99";
const ORIGIN = "http://127.0.0.1:4173";
const MCP_TOKEN = "synthetic-mcp-token-for-spec-030-tests";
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
    vi.restoreAllMocks();
    while (cleanups.length > 0) cleanups.pop()!();
    if (originalStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = originalStorePath;
    rmSync(dir, { recursive: true, force: true });
  });

  type FetchReplies = NonNullable<NonNullable<Parameters<typeof buildServer>[0]>["fetchImapRepliesFn"]>;

  type LinkClick = NonNullable<NonNullable<Parameters<typeof buildServer>[0]>["confirmLinkClickFn"]>;

  async function start(options: { worker?: boolean; fetch?: FetchReplies; click?: LinkClick } = {}) {
    const app = buildServer({
      enableBackgroundWorker: options.worker ?? false,
      backgroundWorkerPollIntervalMs: 250,
      fetchImapRepliesFn: options.fetch ?? (async () => mailbox),
      sendSmtpEmailFn: async () => {
        throw new Error("A reply sync must never send email.");
      },
      confirmLinkClickFn: options.click ?? (async (url) => ({
        attempted: true,
        confirmed: true,
        initialUrl: url,
        finalUrl: url,
        finalDomainTrusted: true,
        httpStatus: 200,
        note: "Synthetic click",
      })),
      onRegisterCleanup: (fn) => cleanups.push(fn),
      mcp: { enabled: true, token: MCP_TOKEN },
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
      syncRepliesOverMcp: async () => {
        const client = new Client({ name: "spec-030-test", version: "0.0.1" });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
            fetch: async (url, init) => app.request(url.toString(), init),
            requestInit: { headers: { authorization: `Bearer ${MCP_TOKEN}` } },
          }),
        );
        try {
          return await client.callTool({ name: "abrogare_sync_email_replies", arguments: {} });
        } finally {
          await client.close();
        }
      },
      syncReplies: (personId: string, assignReplyId?: string) =>
        post(`/api/people/${personId}/brokers/spokeo/email-sync`, assignReplyId ? { assignReplyId } : undefined),
      stageOf: async (personId: string) => {
        const res = await app.request(`/api/people/${personId}/brokers/spokeo/timeline`, { headers: { cookie } });
        return ((await res.json()) as { lifecycle: { stage: string } | null }).lifecycle?.stage;
      },
      jobTypes: async (personId: string) => {
        const res = await app.request(`/api/engine/queue?personId=${personId}`, { headers: { cookie } });
        return ((await res.json()) as { jobs: Array<{ jobType: string }> }).jobs.map((job) => job.jobType);
      },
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

  /** A point where a fake fetch or save waits until the test lets it continue. */
  function checkpoint() {
    let reach!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    return { reached, release, wait: () => (reach(), released) };
  }

  it("Spec 030 AC-6: the email-sync route changes only the request a reply names", async () => {
    mailbox = [reply({ subject: "Re: Data Deletion Request [Ref: req-bbbbbbbb]" })];
    const { syncReplies } = await start();
    expect(await (await syncReplies(ALICE)).json()).toMatchObject({ newRepliesCount: 0, unclearRepliesCount: 0 });
    expect(await saved()).toEqual({ states: ["sent", "sent"], reviews: [] });
    expect(await (await syncReplies(BLAKE)).json()).toMatchObject({ newRepliesCount: 1 });
    expect(await saved()).toEqual({ states: ["sent", "done_claimed"], reviews: [["applied", "req-bbbbbbbb"]] });
  });

  it("Spec 030 AC-6: the background worker changes only the request a reply names, and asks when it is unclear", async () => {
    mailbox = [reply(), reply({ messageId: "<reply-2@spokeo.example>", subject: "Ref: req-bbbbbbbb" })];
    const { post } = await start({ worker: true });
    const queued = await post("/api/engine/jobs", { personId: ALICE, brokerId: "spokeo", jobType: "imap_sync" });
    expect(queued.status).toBe(201);
    await expect
      .poll(saved, { timeout: 20_000, interval: 100 })
      .toEqual({ states: ["sent", "done_claimed"], reviews: [["pending", undefined], ["applied", "req-bbbbbbbb"]] });
  });

  it("Spec 030 AC-6: the background worker sees a request that closed earlier in the same pass", async () => {
    const aboutAlice = reply({ messageId: "<early@spokeo.example>", subject: "Ref: req-aaaaaaaa" });
    const later = reply({ messageId: "<later@spokeo.example>", date: new Date(Date.now() + 2 * 86_400_000).toISOString() });
    let fetches = 0;
    const { post } = await start({ worker: true, fetch: async () => (++fetches === 1 ? [aboutAlice] : [later, aboutAlice]) });
    await post("/api/engine/jobs", { personId: ALICE, brokerId: "spokeo", jobType: "imap_sync" });
    await expect.poll(saved, { timeout: 20_000, interval: 100 }).toEqual({
      states: ["done_claimed", "done_claimed"],
      reviews: [["applied", "req-aaaaaaaa"], ["applied", "req-bbbbbbbb"]],
    });
  });

  it("Spec 030 AC-5: the background worker follows up on a saved reply when a later mailbox check fails", async () => {
    const link = reply({
      subject: "Ref: req-aaaaaaaa",
      text: "Please click the link to confirm your removal request:\nhttps://www.spokeo.com/optout/confirm?token=synthetic",
    });
    delete link.messageId;
    const received = reply({
      messageId: "<received@spokeo.example>",
      subject: "Ref: req-aaaaaaaa",
      date: "Fri, 11 Dec 2026 12:00:00 +0000",
      text: "We have received your request.",
    });
    let fetches = 0;
    const { post, stageOf, jobTypes } = await start({
      worker: true,
      fetch: async () => {
        if (++fetches === 1) return [received, link];
        throw new Error("Synthetic mailbox failure");
      },
    });
    await post("/api/engine/jobs", { personId: ALICE, brokerId: "spokeo", jobType: "imap_sync" });
    await expect.poll(() => fetches, { timeout: 20_000, interval: 100 }).toBeGreaterThan(1);
    expect((await saved()).reviews).toEqual([["applied", "req-aaaaaaaa"], ["applied", "req-aaaaaaaa"]]);
    await expect.poll(() => jobTypes(ALICE), { timeout: 5_000, interval: 100 }).toContain("confirm_link");
    expect(await stageOf(ALICE)).toBe("awaiting_confirmation_link");
  });

  it("Spec 030 AC-5: the background worker does not overwrite an answer saved while it was fetching", async () => {
    const wantsId = "We could not verify you. Send a government-issued photo ID.";
    const forAlice = reply({ messageId: "<id-a@spokeo.example>", subject: "Ref: req-aaaaaaaa", text: wantsId });
    const forBlake = reply({ messageId: "<id-b@spokeo.example>", subject: "Ref: req-bbbbbbbb", text: wantsId });
    const workerFetch = checkpoint();
    let isWorkerTurn = false;
    const { post, syncReplies } = await start({
      worker: true,
      fetch: async () => {
        if (!isWorkerTurn) return [reply()];
        isWorkerTurn = false;
        await workerFetch.wait();
        mailbox = [forAlice, forBlake];
        return mailbox;
      },
    });
    await syncReplies(ALICE);
    isWorkerTurn = true;
    await post("/api/engine/jobs", { personId: ALICE, brokerId: "spokeo", jobType: "imap_sync" });
    await workerFetch.reached;
    expect((await syncReplies(ALICE, REPLY_ID)).status).toBe(200);
    const answered = { states: ["done_claimed", "sent"], reviews: [["assigned", "req-aaaaaaaa"]] };
    expect(await saved()).toEqual(answered);

    const save = vi.spyOn(LocalEncryptedFileStore.prototype, "save");
    workerFetch.release();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(save).not.toHaveBeenCalled();
    expect(await saved()).toEqual(answered);
  });

  it("Spec 030 AC-5: a request sent during a mailbox check stops the reply from being given to someone else", async () => {
    const initial = await store.load();
    delete initial.people[1]!.brokerRunHistory.spokeo;
    await store.save(initial);
    // A request marked as sent by hand has no broker address, so only this reply fits both people.
    mailbox = [reply({ to: "optout@example.com", date: undefined })];
    const fetching = checkpoint();
    const { post, syncReplies } = await start({ fetch: async () => (await fetching.wait(), mailbox) });

    const check = syncReplies(ALICE);
    await fetching.reached;
    const sent = await post(`/api/people/${BLAKE}/brokers/spokeo/email-status`, { action: "mark_sent", referenceId: "req-bbbbbbbb" });
    expect(sent.status).toBe(200);
    fetching.release();
    expect((await check).status).toBe(409);
    expect(await saved()).toEqual({ states: ["sent", "sent"], reviews: [] });

    expect(await (await syncReplies(ALICE)).json()).toMatchObject({ newRepliesCount: 0, unclearRepliesCount: 1 });
    expect(await saved()).toEqual({ states: ["sent", "sent"], reviews: [["pending", undefined]] });
  });

  it("Spec 030 AC-5: a one-time link is opened once, and only after its reply is saved", async () => {
    const initial = await store.load();
    initial.settings!.emailTransport!.confirmLinksAutomatically = true;
    delete initial.people[1]!.brokerRunHistory.spokeo;
    await store.save(initial);
    const url = "https://www.spokeo.com/optout/confirm?token=synthetic";
    mailbox = [reply({ subject: "Ref: req-aaaaaaaa", text: `Please click the link to confirm your removal request:\n${url}` })];
    const linkOf = async () => {
      const request = (await store.load()).people[0]!.brokerRunHistory.spokeo!.emailRequest!;
      return [request.state, request.confirmationLinkStatus];
    };
    const opened: unknown[] = [];
    const fetching = checkpoint();
    const { post, syncReplies } = await start({
      fetch: async () => (await fetching.wait(), mailbox),
      click: async (link) => {
        opened.push([link, ...(await linkOf())]);
        const confirmed = opened.length === 1;
        return { confirmed, statusCode: confirmed ? 200 : 410, finalUrl: link, finalDomainTrusted: true, reason: "Synthetic" };
      },
    });

    const check = syncReplies(ALICE);
    await fetching.reached;
    const sent = await post(`/api/people/${BLAKE}/brokers/spokeo/email-status`, { action: "mark_sent", referenceId: "req-bbbbbbbb" });
    expect(sent.status).toBe(200);
    fetching.release();
    expect((await check).status).toBe(409);
    expect(opened).toEqual([]);

    expect((await syncReplies(ALICE)).status).toBe(200);
    expect(opened).toEqual([[url, "click_link", "pending"]]);
    expect(await linkOf()).toEqual(["received", "confirmed"]);
  });

  it("Spec 030 AC-5: opening a link by hand keeps a reply that was saved in the meantime", async () => {
    const url = "https://www.spokeo.com/optout/confirm?token=synthetic";
    mailbox = [reply({ subject: "Ref: req-aaaaaaaa", text: `Please click the link to confirm your removal request:\n${url}` })];
    const opening = checkpoint();
    const { post, syncReplies } = await start({
      worker: true,
      click: async (link) => {
        await opening.wait();
        return { confirmed: true, statusCode: 200, finalUrl: link, finalDomainTrusted: true, reason: "Synthetic" };
      },
    });
    await syncReplies(ALICE);
    const opened = post(`/api/people/${ALICE}/brokers/spokeo/confirm-link/execute`, {});
    await opening.reached;

    mailbox = [reply({ messageId: "<done@spokeo.example>", subject: "Ref: req-aaaaaaaa", date: "Fri, 11 Dec 2026 12:00:00 +0000" })];
    await post("/api/engine/jobs", { personId: ALICE, brokerId: "spokeo", jobType: "imap_sync" });
    await expect.poll(async () => (await saved()).states[0], { timeout: 20_000, interval: 100 }).toBe("done_claimed");

    opening.release();
    expect((await opened).status).toBe(200);
    const request = (await store.load()).people[0]!.brokerRunHistory.spokeo!.emailRequest!;
    expect([request.state, request.confirmationLinkStatus]).toEqual(["done_claimed", "confirmed"]);
  });

  it.each(["by hand", "automatically"])("Spec 030 AC-5: a status change while a link is opened %s cannot block the vault", async (how) => {
    const automatic = how === "automatically";
    const initial = await store.load();
    initial.settings!.emailTransport!.confirmLinksAutomatically = automatic;
    await store.save(initial);
    const url = "https://www.spokeo.com/optout/confirm?token=synthetic";
    mailbox = [reply({ subject: "Ref: req-aaaaaaaa", text: `Please click the link to confirm your removal request:\n${url}` })];
    const opening = checkpoint();
    const { post, syncReplies } = await start({
      click: async (link) => {
        await opening.wait();
        return { confirmed: true, statusCode: 200, finalUrl: link, finalDomainTrusted: true, reason: "Synthetic" };
      },
    });
    if (!automatic) await syncReplies(ALICE);
    const opened = automatic ? syncReplies(ALICE) : post(`/api/people/${ALICE}/brokers/spokeo/confirm-link/execute`, {});
    await opening.reached;

    // Both changes must finish while the link is still open.
    const changes = Promise.all(
      [ALICE, BLAKE].map((id) => post(`/api/people/${id}/brokers/spokeo/email-status`, { action: "mark_escalated" })),
    ).then((all) => all.map((res) => res.status));
    const blocked = new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 10_000));
    expect(await Promise.race([changes, blocked])).toEqual([200, 200]);
    opening.release();
    expect((await opened).status).toBe(200);

    const request = (await store.load()).people[0]!.brokerRunHistory.spokeo!.emailRequest!;
    expect([request.state, request.confirmationLinkStatus]).toEqual(["escalated", "confirmed"]);
  });

  it("Spec 030 AC-5: a reply to a replaced request does not change the stage of the new one", async () => {
    const initial = await store.load();
    initial.settings!.emailTransport!.confirmLinksAutomatically = true;
    await store.save(initial);
    const url = "https://www.spokeo.com/optout/confirm?token=synthetic";
    mailbox = [reply({ subject: "Ref: req-aaaaaaaa", text: `Please click the link to confirm your removal request:\n${url}` })];
    const opening = checkpoint();
    const { post, syncReplies, stageOf } = await start({
      click: async (link) => {
        await opening.wait();
        return { confirmed: true, statusCode: 200, finalUrl: link, finalDomainTrusted: true, reason: "Synthetic" };
      },
    });
    const check = syncReplies(ALICE);
    await opening.reached;
    const sent = await post(`/api/people/${ALICE}/brokers/spokeo/email-status`, { action: "mark_sent", referenceId: "req-cccccccc" });
    expect(sent.status).toBe(200);
    opening.release();
    expect((await check).status).toBe(200);

    const request = (await store.load()).people[0]!.brokerRunHistory.spokeo!.emailRequest!;
    expect([request.ref, request.state, request.confirmationLinkStatus]).toEqual(["req-cccccccc", "sent", undefined]);
    expect(await stageOf(ALICE)).toBe("awaiting_broker_response");
  });

  it("Spec 030 AC-5: only the link from the saved reply can be opened by hand", async () => {
    const url = "https://www.spokeo.com/optout/confirm?token=synthetic";
    mailbox = [reply({ subject: "Ref: req-aaaaaaaa", text: `Please click the link to confirm your removal request:\n${url}` })];
    const opened: string[] = [];
    const { post, syncReplies, stageOf } = await start({
      click: async (link) => {
        opened.push(link);
        return { confirmed: true, statusCode: 200, finalUrl: link, finalDomainTrusted: true, reason: "Synthetic" };
      },
    });
    await syncReplies(ALICE);
    expect(await stageOf(ALICE)).toBe("awaiting_confirmation_link");
    const before = await store.load();
    const other = await post(`/api/people/${ALICE}/brokers/spokeo/confirm-link/execute`, { url: `${url}-other` });
    expect(other.status).toBe(400);
    expect(opened).toEqual([]);
    expect(await store.load()).toEqual(before);
    expect((await post(`/api/people/${ALICE}/brokers/spokeo/confirm-link/execute`, { url })).status).toBe(200);
    expect(opened).toEqual([url]);
  });

  it("Spec 030 AC-7: a failed save changes nothing, so a retry cannot apply the reply twice", async () => {
    const { syncReplies } = await start();
    await syncReplies(ALICE);
    const save = vi.spyOn(LocalEncryptedFileStore.prototype, "save").mockRejectedValueOnce(new Error("Synthetic save failure"));
    expect((await syncReplies(ALICE, REPLY_ID)).status).toBe(500);
    expect(save).toHaveBeenCalledTimes(1);
    expect(await saved()).toEqual({ states: ["sent", "sent"], reviews: [["pending", undefined]] });

    expect((await syncReplies(BLAKE, REPLY_ID)).status).toBe(200);
    expect(await saved()).toEqual({ states: ["sent", "done_claimed"], reviews: [["assigned", "req-bbbbbbbb"]] });
  });

  it.each(["email-sync route", "MCP reply sync"])("Spec 030 AC-7: an answer given while the %s is saving is kept", async (caller) => {
    const { post, syncReplies, syncRepliesOverMcp } = await start();
    await syncReplies(ALICE);
    mailbox = [reply({ messageId: "<other@spokeo.example>", subject: "Ref: req-bbbbbbbb" })];
    const slowSave = checkpoint();
    const originalSave = LocalEncryptedFileStore.prototype.save;
    vi.spyOn(LocalEncryptedFileStore.prototype, "save").mockImplementationOnce(async function (this: LocalEncryptedFileStore, next) {
      await slowSave.wait();
      await originalSave.call(this, next);
    });
    const syncing = caller === "MCP reply sync" ? syncRepliesOverMcp() : syncReplies(BLAKE);
    await slowSave.reached;
    const dismissing = post(`/api/reply-reviews/${REPLY_ID}/dismiss`);
    // Without the shared lock, the answer would be saved now and then overwritten.
    await Promise.race([dismissing, new Promise((resolve) => setTimeout(resolve, 1_000))]);
    slowSave.release();
    await syncing;
    expect((await dismissing).status).toBe(200);
    expect(await saved()).toEqual({
      states: ["sent", "done_claimed"],
      reviews: [["dismissed", undefined], ["applied", "req-bbbbbbbb"]],
    });
  });

  it("Spec 030 AC-7: an answer still finds the email after the broker's address changed", async () => {
    const customId = "custom-spec030";
    const broker = (complianceEmail: string) => ({
      id: customId,
      name: "Fixture Broker",
      complianceEmail,
      createdAt: "2026-12-01T12:00:00.000Z",
      updatedAt: "2026-12-01T12:00:00.000Z",
    });
    const household = await store.load();
    household.customBrokers = [broker("desk@broker.example")];
    for (const person of household.people) {
      const entry = person.brokerRunHistory.spokeo!;
      person.brokerRunHistory = { [customId]: { ...entry, emailRequest: { ...entry.emailRequest!, replyAlias: "optout@example.com" } } };
    }
    await store.save(household);
    mailbox = [reply({ to: "optout@example.com", from: "desk@broker.example" })];
    const { post } = await start({ fetch: async (_config, query) => mailbox.filter((message) => isPossibleReply(message, query)) });
    const path = `/api/people/${ALICE}/brokers/${customId}/email-sync`;
    expect(await (await post(path)).json()).toMatchObject({ unclearRepliesCount: 1 });

    const moved = await store.load();
    moved.customBrokers = [broker("desk@new-broker.example")];
    await store.save(moved);
    const assignReplyId = replyReviewId(mailbox[0]!);
    expect(await (await post(path, { assignReplyId })).json()).toMatchObject({ assignment: "applied" });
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

  describe("a confirmation link opened on one device", () => {
    const linkReply = (extra: Partial<FetchedImapReply> = {}) =>
      reply({
        text: "Please click the link to confirm your removal request:\nhttps://www.spokeo.com/optout/confirm?token=synthetic",
        ...extra,
      });
    const requestOf = (household: Household, index: number) =>
      household.people[index]!.brokerRunHistory.spokeo!.emailRequest!;
    const mergedBothWays = (a: Household, b: Household) => [mergeHouseholds(a, b), mergeHouseholds(b, a)];

    it("Spec 030 AC-10: does not hide a reply that another device handled before", async () => {
      const { post, syncReplies } = await start();
      mailbox = [linkReply({ subject: "Ref: req-aaaaaaaa" })];
      await syncReplies(ALICE);
      const laptop = await store.load();
      const request = requestOf(laptop, 0);
      expect(request.state).toBe("click_link");
      laptop.people[0]!.brokerRunHistory.spokeo!.emailRequest = {
        ...request,
        state: "done_claimed",
        lastUpdatedAt: new Date(Date.parse(request.lastUpdatedAt) + 1).toISOString(),
      };

      expect((await post(`/api/people/${ALICE}/brokers/spokeo/confirm-link/execute`, {})).status).toBe(200);
      const phone = await store.load();
      expect(requestOf(phone, 0)).toMatchObject({ state: "received", confirmationLinkStatus: "confirmed" });
      for (const merged of mergedBothWays(phone, laptop)) expect(requestOf(merged, 0).state).toBe("done_claimed");
    });

    it("Spec 030 AC-10: does not stop a conflicting answer from being undone", async () => {
      const { post, syncReplies } = await start();
      mailbox = [linkReply()];
      await syncReplies(ALICE);
      const asked = await store.load();

      expect((await syncReplies(ALICE, REPLY_ID)).status).toBe(200);
      expect((await post(`/api/people/${ALICE}/brokers/spokeo/confirm-link/execute`, {})).status).toBe(200);
      const phone = await store.load();
      expect(requestOf(phone, 0).confirmationLinkStatus).toBe("confirmed");

      await store.save(asked);
      expect((await syncReplies(BLAKE, REPLY_ID)).status).toBe(200);
      const laptop = await store.load();
      for (const merged of mergedBothWays(phone, laptop)) {
        expect([requestOf(merged, 0).state, requestOf(merged, 1).state]).toEqual(["sent", "sent"]);
        expect(merged.replyReviews!.map((review) => review.status)).toEqual(["pending"]);
      }
    });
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
