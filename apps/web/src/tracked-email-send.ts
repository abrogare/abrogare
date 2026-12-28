import {
  sendRemovalEmailViaTransport,
  SmtpTransportError,
  type BrokerEmailRequest,
  type EmailSendClaim,
  type EmailSendLetter,
  type EngineDatabase,
  type OpenEmailSend,
  type SendRemovalEmailInput,
  type SendRemovalEmailOutput,
} from "@abrogare/core";

/**
 * There was no clear answer, so only the user may decide to send the letter again.
 * A job may still try again if there is a mailbox: it then looks for the letter in Sent.
 */
export class EmailUnconfirmedError extends Error {
  readonly errorCode = "SEND_UNCONFIRMED";

  constructor(
    cause: unknown,
    readonly retryable: boolean,
  ) {
    super("The mail server gave no clear answer, so the letter may have been sent.", { cause });
    this.name = "EmailUnconfirmedError";
  }
}

/** The letter is still stored as accepted, so `settleOpenSend` can save it later. */
export class SentEmailNotSavedError extends Error {
  readonly errorCode = "SENT_LETTER_NOT_SAVED";
  readonly retryable = true;

  constructor(cause: unknown) {
    super("The letter was sent, but it could not be saved to the vault.", { cause });
    this.name = "SentEmailNotSavedError";
  }
}

/**
 * Saves a sent letter to the vault. Returns false if a newer status was kept.
 * It must hold the vault write lock and use `saveSentLetter`.
 */
export type SaveLetter = (letter: EmailSendLetter) => Promise<boolean>;

export interface TrackedEmail {
  /**
   * A connection that stays open for the whole send. Locking the vault closes the
   * shared one, and the mail server's answer would then be lost.
   */
  db: EngineDatabase;
  /** The send, already opened with `openEmailSend`. */
  send: EmailSendClaim;
  kind: EmailSendLetter["kind"];
  /** The request as it was when the letter was written. */
  basedOn?: BrokerEmailRequest;
  email: Omit<SendRemovalEmailInput, "beforeSend" | "now" | "recentLetters">;
  /** Read again when the letter is handed over, because the time limit of the send starts there. */
  now: () => Date;
  /** What to record for the letter. Called before the send and again with the final date. */
  describe: (sent: { messageId: string; sentAt: string }) => Pick<EmailSendLetter, "request" | "stageUpdate">;
  saveLetter: SaveLetter;
}

export interface TrackedEmailResult {
  sent: SendRemovalEmailOutput;
  letter: EmailSendLetter;
  /** False if the request changed during the send, so its newer status was kept. */
  requestSaved: boolean;
}

/**
 * Sends one letter and records it. The letter is stored before it is handed to the
 * mail server, so a crash or a failed save can never lead to a second email.
 */
export async function sendTrackedEmail(input: TrackedEmail): Promise<TrackedEmailResult> {
  const { db, send, kind, basedOn, email, now, describe, saveLetter } = input;
  const letterFor = (message: EmailSendLetter["message"], sentAt: string): EmailSendLetter => ({
    kind,
    message,
    ...(basedOn ? { basedOn } : {}),
    ...describe({ messageId: message.messageId, sentAt }),
  });

  let handedOver: EmailSendLetter["message"] | undefined;
  let sent: SendRemovalEmailOutput;
  try {
    // Nothing may wait between this list and `beforeSend`, or two letters could both take the last place of the day.
    sent = await sendRemovalEmailViaTransport({
      ...email,
      recentLetters: db.listRecentSmtpLetters(now()),
      now: now(),
      beforeSend: (message) => {
        const startedAt = now();
        db.startEmailSend(send, letterFor(message, startedAt.toISOString()), startedAt);
        handedOver = message;
      },
    });
  } catch (err) {
    const wasRefused = err instanceof SmtpTransportError && !err.mayHaveSent;
    if (handedOver && !wasRefused) {
      ignoreFailure(() => db.markEmailSendUnconfirmed(send.id));
      throw new EmailUnconfirmedError(err, email.transport.imapConfigured);
    }
    // A refusal only counts for a letter that this send handed over itself.
    ignoreFailure(() => db.cancelEmailSend(send, { wasRefused: handedOver !== undefined }));
    throw err;
  }

  const letter = letterFor({ ...handedOver!, messageId: sent.messageId }, sent.sentAt);
  ignoreFailure(() => db.markEmailSendAccepted(send.id, letter));
  let requestSaved: boolean;
  try {
    requestSaved = await saveLetter(letter);
  } catch (err) {
    throw new SentEmailNotSavedError(err);
  }
  ignoreFailure(() =>
    db.finishEmailSend(send, { requestSaved, queueCopy: email.transport.imapConfigured, now: now() }),
  );
  return { sent, letter, requestSaved };
}

export interface RecordSendOptions {
  saveLetter: SaveLetter;
  /** Whether to queue a copy for the Sent folder. True if a mailbox is set up. */
  queueCopy: boolean;
  now?: Date;
}

/**
 * Records a letter that the mail server accepted but that was not recorded yet.
 * Returns false, and changes nothing, for any other send.
 */
export async function settleOpenSend(
  db: EngineDatabase,
  send: OpenEmailSend,
  opts: RecordSendOptions,
): Promise<boolean> {
  if (send.status !== "accepted") return false;
  return recordOpenSend(db, send, opts);
}

/**
 * Records the letter of an open send as sent. Use it only if the letter is known to have gone out.
 * Returns false, and records nothing, if the send changed in the meantime.
 */
export async function recordOpenSend(
  db: EngineDatabase,
  send: OpenEmailSend,
  { saveLetter, queueCopy, now }: RecordSendOptions,
): Promise<boolean> {
  // An accepted send cannot be replaced or dismissed over another connection during the save.
  const accepted = send.status === "accepted" ? send : db.confirmEmailSend(send, now);
  if (!accepted?.letter) return false;
  const requestSaved = await saveLetter(accepted.letter);
  return db.finishEmailSend(accepted, { requestSaved, queueCopy, ...(now ? { now } : {}) });
}

/**
 * The open send stays in the database if one of these steps fails, and its time
 * limit then makes it safe. The caller needs the result of the email itself.
 */
function ignoreFailure(step: () => unknown): void {
  try {
    step();
  } catch {
    // The next preview or job handles the send that is still open.
  }
}
