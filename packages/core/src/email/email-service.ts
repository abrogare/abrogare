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
} from "./reply-attribution.js";
import {
  classifyBrokerReply,
  type ReplyClassification,
} from "./reply-classifier.js";
import {
  extractConfirmationLinks,
  type ConfirmLinkClickResult,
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

/**
 * Counts automated SMTP removal emails sent across the entire household within
 * the trailing 24-hour window so rate-sensitive mail hosts (e.g. Migadu Micro)
 * stay safely within their daily send budget.
 */
export function countSmtpEmailsSentLast24h(
  household: Household,
  nowMs = Date.now(),
): number {
  const cutoff = nowMs - 86_400_000;
  let count = 0;
  for (const person of household.people) {
    for (const history of Object.values(person.brokerRunHistory)) {
      const req = history.emailRequest;
      if (!req || req.transport !== "smtp") continue;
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
  /** Existing request when sending a follow-up so Message-ID threading is preserved. */
  existingRequest?: BrokerEmailRequest;
  /** Optional explicit reply/from alias (defaults to buildBrokerAliasAddress). */
  replyAlias?: string;
  now?: Date;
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
  const sentToday = countSmtpEmailsSentLast24h(input.household, nowMs);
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
  const result = await sender(input.transport.smtp, {
    from: replyAlias,
    to: input.draft.to,
    replyTo: replyAlias,
    subject: input.draft.subject,
    text: input.draft.body,
    messageId,
    inReplyTo,
    references,
  });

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
  /** Optional explicit opt-in automatic link verifier (never clicks unless enabled === true). */
  autoConfirm?: {
    enabled: boolean;
    clickFn: (url: string) => Promise<ConfirmLinkClickResult>;
  };
  fetchFn?: (config: ImapTransportConfig, query: ImapReplyQuery) => Promise<FetchedImapReply[]>;
}

export interface SyncBrokerRepliesOutput {
  /** Replies found that are about this request. */
  fetchedCount: number;
  newRepliesCount: number;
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
  /** Result of opt-in automatic link verification, if invoked. */
  autoConfirmResult?: ConfirmLinkClickResult;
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
      const senderDomain = replySenderDomain(reply);
      const receivedMs = replyTimeMs(reply);
      unclearReplies.push({
        id,
        status: "pending",
        candidates: result.candidates,
        ...(senderDomain ? { senderDomain } : {}),
        ...(receivedMs !== undefined ? { receivedAt: new Date(receivedMs).toISOString() } : {}),
        createdAt: (input.now ?? new Date()).toISOString(),
      });
    }
  }
  return { fetched, unclearReplies };
}

/**
 * Polls IMAPS read-only for replies about an existing broker email request,
 * leaves replies about any other request alone, deduplicates already-classified messages via `lastReplyMessageId`, and runs
 * the newest unseen reply through `classifyBrokerReply()`.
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
  const candidates = await fetcher(input.transport.imap, {
    // Searching for the shared mailbox address would return the whole inbox.
    replyAlias: brokerSpecificAlias(input.existingRequest, input.brokerId, input.attribution.requests),
    referenceId: input.existingRequest.ref,
    sentMessageId: input.existingRequest.messageId,
    brokerDomain: extractEmailDomain(input.brokerComplianceEmail),
    sinceDate,
    signal: input.signal,
  });

  const { fetched, unclearReplies } = selectRepliesForRequest(candidates, input);

  if (input.assignReplyId) {
    const chosen = fetched.findIndex((msg) => replyReviewId(msg) === input.assignReplyId);
    const appliesNow =
      chosen === 0 &&
      !isEmailRequestDone(input.existingRequest) &&
      (!fetched[0]!.messageId || fetched[0]!.messageId !== input.existingRequest.lastReplyMessageId);
    if (!appliesNow) {
      return {
        fetchedCount: fetched.length,
        newRepliesCount: 0,
        unclearReplies,
        assignment: chosen === -1 ? "not_found" : "recorded",
        updatedRequest: input.existingRequest,
      };
    }
  }

  if (fetched.length === 0) {
    return {
      fetchedCount: 0,
      newRepliesCount: 0,
      unclearReplies,
      updatedRequest: input.existingRequest,
    };
  }

  const unseen = input.assignReplyId
    ? fetched.slice(0, 1)
    : fetched.filter(
        (msg) => !input.existingRequest.lastReplyMessageId || msg.messageId !== input.existingRequest.lastReplyMessageId,
      );
  if (unseen.length === 0) {
    return {
      fetchedCount: fetched.length,
      newRepliesCount: 0,
      unclearReplies,
      latestMessageId: fetched[0]?.messageId,
      latestDate: fetched[0]?.date,
      latestSubject: fetched[0]?.subject,
      updatedRequest: input.existingRequest,
    };
  }

  const newest = unseen[0]!;
  const combinedReply = newest.subject ? `${newest.subject}\n\n${newest.text}` : newest.text;
  const classification = classifyBrokerReply(combinedReply, {
    brokerComplianceEmail: input.brokerComplianceEmail,
    priorRefusalCount: input.existingRequest.refusalCount,
  });

  const nextState: EmailRequestState =
    classification.category === "unclear" || classification.category === "moved"
      ? input.existingRequest.state
      : classification.category;

  const nowIso = (input.now ?? new Date()).toISOString();
  let updatedRequest: BrokerEmailRequest = {
    ...input.existingRequest,
    state: nextState,
    ...(classification.brokerTicketId ? { brokerTicketId: classification.brokerTicketId } : {}),
    refusalCount:
      input.existingRequest.refusalCount + (classification.isRefusalOrPushback ? 1 : 0),
    ...(newest.messageId ? { lastReplyMessageId: newest.messageId } : {}),
    lastUpdatedAt: nowIso,
  };

  let confirmationLinks: EvaluatedConfirmationLink[] | undefined;
  let autoConfirmResult: ConfirmLinkClickResult | undefined;

  if (input.confirmationLinkPolicy) {
    const inspected = extractConfirmationLinks(combinedReply, input.confirmationLinkPolicy);
    if (inspected.length > 0) {
      confirmationLinks = inspected;
      const safeLink = inspected.find((link) => link.safeToVisit);
      if (safeLink) {
        updatedRequest = {
          ...updatedRequest,
          pendingConfirmationUrl: safeLink.url,
          confirmationLinkStatus: "pending",
        };
        if (input.autoConfirm?.enabled) {
          const clickRes = await input.autoConfirm.clickFn(safeLink.url);
          autoConfirmResult = clickRes;
          if (clickRes.confirmed && clickRes.finalDomainTrusted) {
            updatedRequest = {
              ...updatedRequest,
              state: updatedRequest.state === "click_link" ? "received" : updatedRequest.state,
              confirmationLinkStatus: "confirmed",
              confirmationLinkVerifiedAt: nowIso,
              lastUpdatedAt: nowIso,
            };
          } else {
            updatedRequest = {
              ...updatedRequest,
              confirmationLinkStatus: clickRes.finalDomainTrusted ? "failed" : "blocked",
              lastUpdatedAt: nowIso,
            };
          }
        }
      } else {
        const withoutPending = { ...updatedRequest };
        delete withoutPending.pendingConfirmationUrl;
        updatedRequest = {
          ...withoutPending,
          confirmationLinkStatus: "blocked",
          lastUpdatedAt: nowIso,
        };
      }
    }
  }

  return {
    fetchedCount: fetched.length,
    newRepliesCount: unseen.length,
    unclearReplies,
    ...(input.assignReplyId ? { assignment: "applied" as const } : {}),
    latestMessageId: newest.messageId,
    latestDate: newest.date,
    latestSubject: newest.subject,
    classification,
    updatedRequest,
    ...(confirmationLinks ? { confirmationLinks } : {}),
    ...(autoConfirmResult ? { autoConfirmResult } : {}),
  };
}

export function normalizeSmtpSecurity(
  security: string | undefined,
  port: number,
): SmtpSecurityMode {
  if (security === "tls" || security === "starttls") return security;
  return port === 587 ? "starttls" : "tls";
}
