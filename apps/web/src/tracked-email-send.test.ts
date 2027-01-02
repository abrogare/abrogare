import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRfc5322Message,
  EmailRateLimitError,
  EngineDatabase,
  ensureHouseholdEngineDbKey,
  saveSentLetter,
  SmtpTransportError,
  type BrokerEmailRequest,
  type EmailLetterDraft,
  type Household,
  type SmtpMessage,
  type SmtpSendResult,
} from "@abrogare/core";
import { MemoryPeopleStore } from "@abrogare/core/dist/people/testing.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EmailUnconfirmedError,
  sendTrackedEmail,
  SentEmailNotSavedError,
  settleOpenSend,
  type TrackedEmail,
} from "./tracked-email-send.js";

const PERSON_ID = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-27T12:00:00.000Z");
const ACCEPTED_AT = "2026-12-27T12:00:03.000Z";
const send = { id: "send-1", personId: PERSON_ID, brokerId: "spokeo", claimedAt: NOW.toISOString() };

const draft = {
  to: "privacy@broker.example",
  subject: "Data Deletion Request [Ref: req-aa11bb22]",
  body: "Please delete my record.",
  referenceId: "req-aa11bb22",
  jurisdictionId: "us-ca",
  responseDeadlineDays: 45,
} as EmailLetterDraft;

let dir: string;
let db: EngineDatabase;
let store: MemoryPeopleStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "abrogare-tracked-send-"));
  const household: Household = {
    people: [
      {
        id: PERSON_ID,
        firstName: "Jordan",
        lastName: "Canary",
        formerNames: [],
        emails: [],
        phones: [],
        addresses: [],
        brokerRunHistory: {},
        dismissedCandidates: [],
      },
    ],
    relationships: [],
  };
  db = new EngineDatabase(join(dir, "test.engine.db"), ensureHouseholdEngineDbKey(household));
  store = new MemoryPeopleStore(household);
  db.openEmailSend({ ...send, now: NOW });
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function trackedEmail(
  sendFn: (message: SmtpMessage) => Promise<SmtpSendResult>,
  overrides: Partial<TrackedEmail> = {},
): TrackedEmail {
  return {
    db,
    send,
    kind: "initial",
    email: {
      draft,
      brokerId: "spokeo",
      transport: {
        smtpConfigured: true,
        imapConfigured: false,
        smtp: { host: "smtp.example.com", port: 465, security: "tls", username: "u", password: "p" },
        fromAddress: "optout@example.com",
        aliasStrategy: "none",
        maxEmailsPerDay: 10,
      },
      household: store.household,
      replyAlias: "optout@example.com",
      sendFn: (_config, message) => sendFn(message),
    },
    now: () => NOW,
    describe: ({ messageId, sentAt }) => ({
      request: {
        ref: draft.referenceId,
        state: "sent",
        sentAt,
        dueAt: "2027-02-10T12:00:00.000Z",
        refusalCount: 0,
        lastUpdatedAt: sentAt,
        transport: "smtp",
        messageId,
      },
      stageUpdate: { stage: "awaiting_broker_response", summaryCode: "SMTP_INITIAL_SENT", at: sentAt },
    }),
    saveLetter: (letter) => saveSentLetter(store, PERSON_ID, "spokeo", letter),
    ...overrides,
  };
}

const accept = async (message: SmtpMessage): Promise<SmtpSendResult> => ({
  messageId: message.messageId ?? "",
  acceptedAt: ACCEPTED_AT,
  serverResponse: "250 OK",
});
const openSend = () => db.getOpenEmailSend(PERSON_ID, "spokeo", NOW);
const savedRequest = (): BrokerEmailRequest | undefined =>
  store.household.people[0]?.brokerRunHistory.spokeo?.emailRequest;

describe("Spec 032 sendTrackedEmail", () => {
  it("Spec 033 AC-1: the stored letter builds the same message that was sent", async () => {
    let sentMessage = "";
    let stored: SmtpMessage | undefined;
    await sendTrackedEmail(
      trackedEmail(async (message) => {
        sentMessage = buildRfc5322Message(message).plainMessage;
        stored = openSend()?.letter?.message;
        return accept(message);
      }),
    );

    expect(stored?.date).toBe(NOW.toISOString());
    expect(buildRfc5322Message(stored!).plainMessage).toBe(sentMessage);
  });

  it("Spec 032 AC-1: stores the exact letter before it is handed over, then records it once", async () => {
    let handedOver: SmtpMessage | undefined;
    const sendFn = vi.fn(async (message: SmtpMessage) => {
      handedOver = message;
      // Stored as JSON, which has no undefined fields.
      const stored = JSON.parse(JSON.stringify(message)) as SmtpMessage;
      expect(openSend()).toMatchObject({ status: "sending" });
      expect(openSend()?.letter?.message).toEqual(stored);
      return accept(message);
    });

    const result = await sendTrackedEmail(trackedEmail(sendFn));

    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(result.requestSaved).toBe(true);
    expect(savedRequest()).toMatchObject({
      ref: draft.referenceId,
      messageId: handedOver?.messageId,
      sentAt: ACCEPTED_AT,
    });
    expect(openSend()).toBeUndefined();
    expect(db.listEmailMessages(PERSON_ID, "spokeo")).toMatchObject([
      { id: "send-1", messageId: handedOver?.messageId, createdAt: ACCEPTED_AT, body: draft.body },
    ]);
  });

  it("Spec 032 AC-1: sends nothing if the open send cannot be stored", async () => {
    const sendFn = vi.fn(accept);
    vi.spyOn(db, "startEmailSend").mockImplementation(() => {
      throw new Error("database is locked");
    });
    await expect(sendTrackedEmail(trackedEmail(sendFn))).rejects.toThrow("database is locked");
    expect(sendFn).not.toHaveBeenCalled();
    expect(openSend()).toBeUndefined();
  });

  it("Spec 032 AC-2: sends nothing after another sender took over the claim", async () => {
    const sendFn = vi.fn(accept);
    const later = new Date(NOW.getTime() + 5 * 60_000);
    db.openEmailSend({ ...send, id: "send-2", now: later });
    await expect(sendTrackedEmail(trackedEmail(sendFn))).rejects.toThrow(/no longer open/);
    expect(sendFn).not.toHaveBeenCalled();
    expect(db.getOpenEmailSend(PERSON_ID, "spokeo", later)?.id).toBe("send-2");
  });

  it("Spec 032 AC-4: closes the send when the server refused the letter", async () => {
    const refusal = new SmtpTransportError("Refused", { code: 550 });
    await expect(
      sendTrackedEmail(
        trackedEmail(async () => {
          throw refusal;
        }),
      ),
    ).rejects.toBe(refusal);
    expect(openSend()).toBeUndefined();
    expect(savedRequest()).toBeUndefined();
  });

  it("Spec 032 AC-4: closes the send when the daily limit is reached", async () => {
    const sendFn = vi.fn(accept);
    const input = trackedEmail(sendFn);
    store.household.people[0]!.brokerRunHistory.other = {
      lastRunAt: NOW.toISOString(),
      lastStatus: "submitted",
      emailRequest: input.describe({ messageId: "<other@example.com>", sentAt: NOW.toISOString() }).request,
    };
    input.email.transport.maxEmailsPerDay = 1;
    await expect(sendTrackedEmail(input)).rejects.toBeInstanceOf(EmailRateLimitError);
    expect(sendFn).not.toHaveBeenCalled();
    expect(openSend()).toBeUndefined();
  });

  /** Tries to send a letter to another broker when at most `maxEmailsPerDay` may go out. */
  function sendToOtherBroker(maxEmailsPerDay: number) {
    const other = { ...send, id: "send-other", brokerId: "whitepages" };
    db.openEmailSend({ ...other, now: NOW });
    const input = trackedEmail(accept, { send: other });
    input.email.transport.maxEmailsPerDay = maxEmailsPerDay;
    return sendTrackedEmail(input);
  }

  it("Spec 032 AC-9: a saved letter and a follow-up to the same broker that is being sent both count", async () => {
    await sendTrackedEmail(trackedEmail(accept));
    const followUp = { ...send, id: "send-2" };
    db.openEmailSend({ ...followUp, now: NOW });
    let answer: () => void = () => undefined;
    const slow = sendTrackedEmail(
      trackedEmail(
        (message) =>
          new Promise((resolve) => {
            answer = () => resolve(accept(message));
          }),
        { send: followUp, kind: "follow_up", basedOn: savedRequest()! },
      ),
    );
    await expect(sendToOtherBroker(2)).rejects.toBeInstanceOf(EmailRateLimitError);
    answer();
    await slow;
  });

  it("Spec 032 AC-9: a letter still counts if its member was removed while it was being sent", async () => {
    await sendTrackedEmail(
      trackedEmail((message) => {
        store.household = { ...store.household, people: [] };
        return accept(message);
      }),
    );
    await expect(sendToOtherBroker(1)).rejects.toBeInstanceOf(EmailRateLimitError);
  });

  it.each([
    { name: "a lost connection", error: new SmtpTransportError("Connection closed", { mayHaveSent: true }) },
    { name: "an unknown error", error: new Error("boom") },
  ])("Spec 032 AC-4: keeps the send as unconfirmed after $name", async ({ error }) => {
    await expect(
      sendTrackedEmail(
        trackedEmail(async () => {
          throw error;
        }),
      ),
    ).rejects.toBeInstanceOf(EmailUnconfirmedError);
    expect(openSend()).toMatchObject({ id: "send-1", status: "unconfirmed" });
    expect(savedRequest()).toBeUndefined();
  });

  it("Spec 032 AC-3: a letter that could not be saved is saved later without sending again", async () => {
    const sendFn = vi.fn(accept);
    const save = vi.spyOn(store, "commit").mockRejectedValueOnce(new Error("disk full"));

    await expect(sendTrackedEmail(trackedEmail(sendFn))).rejects.toBeInstanceOf(SentEmailNotSavedError);
    expect(openSend()?.status).toBe("accepted");
    expect(savedRequest()).toBeUndefined();

    const { saveLetter } = trackedEmail(sendFn);
    expect(await settleOpenSend(db, openSend()!, { saveLetter, queueCopy: false })).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(savedRequest()).toMatchObject({ ref: draft.referenceId, sentAt: ACCEPTED_AT });
    expect(openSend()).toBeUndefined();
    expect(db.listEmailMessages(PERSON_ID, "spokeo")).toHaveLength(1);
  });

  it("Spec 032 AC-3: a saved letter still counts as sent if closing the send fails, and closes later", async () => {
    vi.spyOn(db, "finishEmailSend").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    expect((await sendTrackedEmail(trackedEmail(accept))).requestSaved).toBe(true);
    const saved = savedRequest();
    expect(openSend()?.status).toBe("accepted");

    expect(await settleOpenSend(db, openSend()!, { saveLetter: trackedEmail(accept).saveLetter, queueCopy: false })).toBe(true);
    expect(savedRequest()).toEqual(saved);
    expect(openSend()).toBeUndefined();
    expect(db.getBrokerLifecycle(PERSON_ID, "spokeo")?.stage).toBe("awaiting_broker_response");
  });

  it("Spec 032 AC-7: settling never records a send that is running or unconfirmed", async () => {
    const saveLetter = vi.fn(async () => true);
    expect(await settleOpenSend(db, openSend()!, { saveLetter, queueCopy: false })).toBe(false);
    await sendTrackedEmail(
      trackedEmail(async (message) => {
        expect(await settleOpenSend(db, openSend()!, { saveLetter, queueCopy: false })).toBe(false);
        throw new Error(message.subject);
      }),
    ).catch(() => undefined);
    expect(await settleOpenSend(db, openSend()!, { saveLetter, queueCopy: false })).toBe(false);
    expect(saveLetter).not.toHaveBeenCalled();
    expect(openSend()?.status).toBe("unconfirmed");
  });
});
