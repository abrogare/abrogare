import type {
  BrokerEmailRequest,
  EmailRequestState,
  Household,
  ReplyReview,
} from "../people/types.js";
import {
  buildBrokerAliasAddress,
  DEFAULT_MAX_EMAILS_PER_DAY,
  extractEmailDomain,
  type EmailAliasStrategy,
  type SmtpSecurityMode,
} from "./aliases.js";
import type { EmailLetterDraft } from "./letter-generator.js";
import {
  attributeReply,
  brokerSpecificAlias,
  isEmailRequestDone,
  replyReviewId,
  replySenderDomain,
  replyTimeMs,
  type ReplyAttributionContext,
  wasAppliedBeforeRecords,
} from "./reply-attribution.js";
import {
  classifyBrokerReply,
  type ReplyClassification,
} from "./reply-classifier.js";
import {
  extractConfirmationLinks,
  type ConfirmationLinkTrustPolicy,
  type EvaluatedConfirmationLink,
} from "../verification/confirmation-link.js";
import {
  generateMessageId,
  sendSmtpEmail,
  type SmtpMessage,
  type SmtpSendResult,
  type SmtpTransportConfig,
} from "./smtp-transport.js";
import {
  fetchBrokerRepliesViaImap,
  type FetchedImapReply,
  type ImapReplyQuery,
  type ImapTransportConfig,
} from "./imap-transport.js";

export class EmailRateLimitError extends Error {
  readonly errorCode = "DAILY_LIMIT_REACHED";
  /** Nothing was sent, so a job can try again once there is a place. */
  readonly retryable = true;
  readonly sentToday: number;
  readonly maxPerDay: number;

  constructor(sentToday: number, maxPerDay: number) {
    super(
      `Daily email send limit reached (${sentToday}/${maxPerDay} automated emails sent in the last 24 hours).`,
    );
    this.name = "EmailRateLimitError";
    this.sentToday = sentToday;
    this.maxPerDay = maxPerDay;
  }
}

export interface ResolvedEmailTransportConfig {
  smtpConfigured: boolean;
  imapConfigured: boolean;
  smtp?: SmtpTransportConfig;
  imap?: ImapTransportConfig;
  fromAddress?: string;
  aliasStrategy: EmailAliasStrategy;
  aliasDomain?: string;
  aliasPrefix?: string;
  maxEmailsPerDay: number;
}

/** A letter that was handed to the mail server. */
export interface SmtpLetterRef {
  messageId: string;
  sentAt: string;
}

/**
 * Counts automated SMTP removal emails sent across the entire household within
 * the trailing 24-hour window so rate-sensitive mail hosts (e.g. Migadu Micro)
 * stay safely within their daily send budget. The household keeps only the last letter
 * to each broker, so `recentLetters` adds earlier ones and ones that are not saved yet.
 * A letter that is in both counts once.
 */
export function countSmtpEmailsSentLast24h(
  household: Household,
  nowMs = Date.now(),
  recentLetters: readonly SmtpLetterRef[] = [],
): number {
  const cutoff = nowMs - 86_400_000;
  const counted = new Set(
    recentLetters.filter(({ sentAt }) => Date.parse(sentAt) >= cutoff).map(({ messageId }) => messageId),
  );
  let count = counted.size;
  for (const person of household.people) {
    for (const history of Object.values(person.brokerRunHistory)) {
      const req = history.emailRequest;
      if (!req || req.transport !== "smtp") continue;
      if (req.messageId && counted.has(req.messageId)) continue;
      const sentMs = Date.parse(req.sentAt);
      const updatedMs = Date.parse(req.lastUpdatedAt);
      const latestOutbound =
        req.state === "final_notice_sent" && Number.isFinite(updatedMs) ? updatedMs : sentMs;
      if (Number.isFinite(latestOutbound) && latestOutbound >= cutoff) {
        count += 1;
      }
    }
  }
  return count;
}

export interface SendRemovalEmailInput {
  draft: EmailLetterDraft;
  brokerId: string;
  transport: ResolvedEmailTransportConfig;
  household: Household;
  /** Recent letters that count toward the daily limit, also if they are not in the household. */
  recentLetters?: readonly SmtpLetterRef[];
  /** Existing request when sending a follow-up so Message-ID threading is preserved. */
  existingRequest?: BrokerEmailRequest;
  /** Optional explicit reply/from alias (defaults to buildBrokerAliasAddress). */
  replyAlias?: string;
  now?: Date;
  /** Called with the finished message just before it is sent. If it throws, nothing is sent. */
  beforeSend?: (message: SmtpMessage & { messageId: string }) => void;
  sendFn?: (config: SmtpTransportConfig, message: SmtpMessage) => Promise<SmtpSendResult>;
}

export interface SendRemovalEmailOutput {
  messageId: string;
  sentAt: string;
  from: string;
  replyAlias: string;
  serverResponse: string;
}

export async function sendRemovalEmailViaTransport(
  input: SendRemovalEmailInput,
): Promise<SendRemovalEmailOutput> {
  if (!input.transport.smtpConfigured || !input.transport.smtp || !input.transport.fromAddress) {
    throw new Error("SMTP email transport is not fully configured (host, username, password, and From address required).");
  }

  const nowMs = (input.now ?? new Date()).getTime();
  const maxPerDay = input.transport.maxEmailsPerDay || DEFAULT_MAX_EMAILS_PER_DAY;
  const sentToday = countSmtpEmailsSentLast24h(input.household, nowMs, input.recentLetters);
  if (sentToday >= maxPerDay) {
    throw new EmailRateLimitError(sentToday, maxPerDay);
  }

  const replyAlias =
    input.replyAlias ??
    buildBrokerAliasAddress(
      {
        fromAddress: input.transport.fromAddress,
        aliasStrategy: input.transport.aliasStrategy,
        aliasDomain: input.transport.aliasDomain,
        aliasPrefix: input.transport.aliasPrefix,
      },
      input.brokerId,
    );

  const messageId = generateMessageId(replyAlias, input.draft.referenceId);
  const inReplyTo = input.existingRequest?.messageId;
  const references = inReplyTo ? [inReplyTo] : undefined;

  const sender = input.sendFn ?? sendSmtpEmail;
  const message = {
    from: replyAlias,
    to: input.draft.to,
    replyTo: replyAlias,
    subject: input.draft.subject,
    text: input.draft.body,
    messageId,
    date: new Date(nowMs).toISOString(),
    inReplyTo,
    references,
  };
  input.beforeSend?.(message);
  const result = await sender(input.transport.smtp, message);

  return {
    messageId: result.messageId,
    sentAt: result.acceptedAt,
    from: replyAlias,
    replyAlias,
    serverResponse: result.serverResponse,
  };
}

export interface SyncBrokerRepliesInput {
  transport: ResolvedEmailTransportConfig;
  brokerComplianceEmail: string;
  personId: string;
  brokerId: string;
  existingRequest: BrokerEmailRequest;
  /** Every request in the household, so a reply about another one is never applied to this one. */
  attribution: ReplyAttributionContext;
  /** The user's choice: apply only this reply, and apply it to this request. */
  assignReplyId?: string;
  now?: Date;
  signal?: AbortSignal;
  /** Optional broker trust policy for extracting domain-bound confirmation links from IMAP replies. */
  confirmationLinkPolicy?: ConfirmationLinkTrustPolicy;
  fetchFn?: (config: ImapTransportConfig, query: ImapReplyQuery) => Promise<FetchedImapReply[]>;
}

/** What is saved about a reply. Never its text, subject, or full address. */
export type ReplyDescription = Pick<ReplyReview, "id" | "senderDomain" | "receivedAt">;

function describeReply(reply: FetchedImapReply): ReplyDescription {
  const senderDomain = replySenderDomain(reply);
  const receivedMs = replyTimeMs(reply);
  return {
    id: replyReviewId(reply),
    ...(senderDomain ? { senderDomain } : {}),
    ...(receivedMs !== undefined ? { receivedAt: new Date(receivedMs).toISOString() } : {}),
  };
}

export interface SyncBrokerRepliesOutput {
  /** Replies found that are about this request. */
  fetchedCount: number;
  newRepliesCount: number;
  /** Replies about this request that have no saved record yet, including ones that change nothing. */
  newlyMatched: ReplyDescription[];
  /** What these replies were compared with. `saveReplySync()` checks that it still holds. */
  attribution: ReplyAttributionContext;
  /** The reply behind `updatedRequest`, if one was applied. */
  appliedReplyId?: string;
  /** New replies that could be about this request or another one. The user has to choose. */
  unclearReplies: ReplyReview[];
  /**
   * What happened to `assignReplyId`: applied, recorded without a state change
   * (the request is done or has a newer reply), or no longer in the mailbox.
   */
  assignment?: "applied" | "recorded" | "not_found";
  latestMessageId?: string;
  latestDate?: string;
  latestSubject?: string;
  classification?: ReplyClassification;
  updatedRequest: BrokerEmailRequest;
  /** All extracted confirmation links inspected against confirmationLinkPolicy (safe and blocked). */
  confirmationLinks?: EvaluatedConfirmationLink[];
}

/** Splits fetched mail into replies about this request and replies the user has to assign. */
function selectRepliesForRequest(
  candidates: readonly FetchedImapReply[],
  input: SyncBrokerRepliesInput,
): { fetched: FetchedImapReply[]; unclearReplies: ReplyReview[] } {
  const isThisRequest = (entry: { personId: string; brokerId: string }) =>
    entry.personId === input.personId && entry.brokerId === input.brokerId;
  const fetched: FetchedImapReply[] = [];
  const unclearReplies: ReplyReview[] = [];

  for (const reply of candidates) {
    const id = replyReviewId(reply);
    if (id === input.assignReplyId) {
      fetched.push(reply);
      continue;
    }
    const result = attributeReply(reply, input.attribution);
    if (result.kind === "request" && isThisRequest(result.request)) {
      fetched.push(reply);
    } else if (result.kind === "unclear" && result.candidates.some(isThisRequest)) {
      unclearReplies.push({
        ...describeReply(reply),
        status: "pending",
        candidates: result.candidates,
        createdAt: (input.now ?? new Date()).toISOString(),
      });
    }
  }
  return { fetched, unclearReplies };
}

/**
 * Keeps the replies that arrived after the last one already handled for this
 * request, newest first. An older reply must not undo what a newer one said.
 */
function repliesAfterLastHandled(
  fetched: readonly FetchedImapReply[],
  request: BrokerEmailRequest,
  reviews: readonly ReplyReview[],
): readonly FetchedImapReply[] {
  const handled = reviews.filter((review) => review.assignedRef === request.ref);
  const handledIds = new Set(handled.map((review) => review.id));
  const lastHandled = fetched.findIndex(
    (reply) => handledIds.has(replyReviewId(reply)) || wasAppliedBeforeRecords(reply, request, reviews),
  );
  // Mailbox order is more reliable than the sender's clock, so dates only count
  // once the handled replies are gone from the mailbox.
  if (lastHandled !== -1) return fetched.slice(0, lastHandled);
  const lastHandledMs = Math.max(
    ...handled.map((review) =>
      Math.min(Date.parse(review.receivedAt ?? review.createdAt), Date.parse(review.createdAt)),
    ),
  );
  return fetched.filter((reply) => (replyTimeMs(reply) ?? Number.POSITIVE_INFINITY) >= lastHandledMs);
}

/**
 * Polls IMAPS read-only for replies about an existing broker email request,
 * leaves replies about any other request alone, skips replies already handled,
 * and applies the newest remaining one that settles something. Save the result
 * with `saveReplySync()`.
 */
export async function syncBrokerRepliesViaImap(
  input: SyncBrokerRepliesInput,
): Promise<SyncBrokerRepliesOutput> {
  if (!input.transport.imapConfigured || !input.transport.imap) {
    throw new Error("IMAP reply polling is not configured (IMAP host, username, and password required).");
  }

  const sentDate = new Date(input.existingRequest.sentAt);
  const sinceDate = Number.isFinite(sentDate.getTime())
    ? new Date(sentDate.getTime() - 86_400_000)
    : new Date(Date.now() - 60 * 86_400_000);

  const fetcher = input.fetchFn ?? fetchBrokerRepliesViaImap;
  const { fromAddress, imap } = input.transport;
  const attribution = {
    ...input.attribution,
    ownAddresses: [fromAddress, imap.username].filter((address) => address !== undefined),
  };
  const question = input.assignReplyId
    ? attribution.reviews.find((review) => review.id === input.assignReplyId)
    : undefined;
  const candidates = await fetcher(input.transport.imap, {
    // Searching for the shared mailbox address would return the whole inbox.
    replyAlias: brokerSpecificAlias(input.existingRequest, input.brokerId, attribution),
    referenceId: input.existingRequest.ref,
    sentMessageId: input.existingRequest.messageId,
    // The broker's address may have changed since the question was asked.
    brokerDomain: question?.senderDomain ?? extractEmailDomain(input.brokerComplianceEmail),
    sinceDate,
    // The email arrived before the question was saved, so newer mail must not crowd it out.
    ...(question
      ? { beforeDate: new Date(Date.parse(question.createdAt) + 2 * 86_400_000), maxMessages: 30 }
      : {}),
    signal: input.signal,
  });

  const { fetched, unclearReplies } = selectRepliesForRequest(candidates, { ...input, attribution });
  const textOf = (msg: FetchedImapReply) => (msg.subject ? `${msg.subject}\n\n${msg.text}` : msg.text);
  const classify = (msg: FetchedImapReply) =>
    classifyBrokerReply(textOf(msg), {
      brokerComplianceEmail: input.brokerComplianceEmail,
      priorRefusalCount: input.existingRequest.refusalCount,
    });
  const linksIn = (msg: FetchedImapReply) =>
    input.confirmationLinkPolicy ? extractConfirmationLinks(textOf(msg), input.confirmationLinkPolicy) : [];
  // "We received your request" must not hide an older refusal, confirmation, or link.
  const settlesNothing = (msg: FetchedImapReply) =>
    ["received", "unclear"].includes(classify(msg).category) && !linksIn(msg).some((link) => link.safeToVisit);

  const isChosen = (msg: FetchedImapReply) => replyReviewId(msg) === input.assignReplyId;
  const skippedIds = new Set(
    input.assignReplyId
      ? fetched.filter((msg) => !isChosen(msg) && settlesNothing(msg)).map(replyReviewId)
      : [],
  );
  const relevant = fetched.filter((msg) => !skippedIds.has(replyReviewId(msg)));
  const unseen = repliesAfterLastHandled(
    relevant,
    input.existingRequest,
    attribution.reviews.filter((review) => !skippedIds.has(review.id)),
  );
  const recordedIds = new Set(attribution.reviews.map((review) => review.id));
  // An answer settles one reply. The next mailbox check handles the others.
  const newlyMatched = input.assignReplyId
    ? []
    : fetched.map(describeReply).filter((reply) => !recordedIds.has(reply.id));

  if (input.assignReplyId) {
    const chosen = relevant.findIndex(isChosen);
    const appliesNow =
      chosen === 0 && unseen[0] === relevant[0] && !isEmailRequestDone(input.existingRequest);
    if (!appliesNow) {
      return {
        fetchedCount: fetched.length,
        newRepliesCount: 0,
        newlyMatched,
        attribution,
        unclearReplies,
        assignment: chosen === -1 ? "not_found" : "recorded",
        updatedRequest: input.existingRequest,
      };
    }
  }

  if (unseen.length === 0) {
    return {
      fetchedCount: fetched.length,
      newRepliesCount: 0,
      newlyMatched,
      attribution,
      unclearReplies,
      latestMessageId: fetched[0]?.messageId,
      latestDate: fetched[0]?.date,
      latestSubject: fetched[0]?.subject,
      updatedRequest: input.existingRequest,
    };
  }

  const applied = input.assignReplyId
    ? unseen[0]!
    : (unseen.find((msg) => !settlesNothing(msg)) ?? unseen[0]!);
  const classification = classify(applied);
  const brokerTicketId =
    classification.brokerTicketId ??
    (input.assignReplyId ? undefined : unseen.map((msg) => classify(msg).brokerTicketId).find(Boolean));

  const nextState: EmailRequestState =
    classification.category === "unclear" || classification.category === "moved"
      ? input.existingRequest.state
      : classification.category;

  const now = input.now ?? new Date();
  // Device sync keeps the newest copy, so a change must be newer than what it changes, even on a slow clock.
  const updatedAt = new Date(
    Math.max(now.getTime(), Date.parse(input.existingRequest.lastUpdatedAt) + 1),
  ).toISOString();
  let updatedRequest: BrokerEmailRequest = {
    ...input.existingRequest,
    state: nextState,
    ...(brokerTicketId ? { brokerTicketId } : {}),
    refusalCount:
      input.existingRequest.refusalCount + (classification.isRefusalOrPushback ? 1 : 0),
    ...(applied.messageId ? { lastReplyMessageId: applied.messageId } : {}),
    lastUpdatedAt: updatedAt,
  };

  let confirmationLinks: EvaluatedConfirmationLink[] | undefined;

  if (input.confirmationLinkPolicy) {
    const inspected = linksIn(applied);
    if (inspected.length > 0) {
      confirmationLinks = inspected;
      const safeLink = inspected.find((link) => link.safeToVisit);
      if (safeLink) {
        updatedRequest = {
          ...updatedRequest,
          pendingConfirmationUrl: safeLink.url,
          confirmationLinkStatus: "pending",
        };
      } else {
        const withoutPending = { ...updatedRequest };
        delete withoutPending.pendingConfirmationUrl;
        updatedRequest = {
          ...withoutPending,
          confirmationLinkStatus: "blocked",
        };
      }
    }
  }

  return {
    fetchedCount: fetched.length,
    newRepliesCount: input.assignReplyId ? 1 : unseen.length,
    newlyMatched,
    attribution,
    appliedReplyId: replyReviewId(applied),
    unclearReplies,
    ...(input.assignReplyId ? { assignment: "applied" as const } : {}),
    latestMessageId: applied.messageId,
    latestDate: applied.date,
    latestSubject: applied.subject,
    classification,
    updatedRequest,
    ...(confirmationLinks ? { confirmationLinks } : {}),
  };
}

export function normalizeSmtpSecurity(
  security: string | undefined,
  port: number,
): SmtpSecurityMode {
  if (security === "tls" || security === "starttls") return security;
  return port === 587 ? "starttls" : "tls";
}
