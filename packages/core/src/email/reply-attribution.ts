import { createHash } from "node:crypto";
import type {
  BrokerEmailRequest,
  EmailRequestState,
  Household,
  ReplyReview,
  ReplyReviewCandidate,
} from "../people/types.js";
import { extractEmailDomain, isValidEmailAddress, normalizeBrokerAliasTag } from "./aliases.js";
import type { FetchedImapReply } from "./imap-transport.js";
import { SHARED_MAIL_DOMAINS } from "./reply-classifier.js";

/** Allowed difference between the sender's clock and ours. */
const CLOCK_TOLERANCE_MS = 24 * 60 * 60 * 1000;

const REFERENCE_PATTERN = /(?<![0-9a-z])req-[0-9a-f]{8}(?![0-9a-z])/gi;

const DONE_STATES: ReadonlySet<EmailRequestState> = new Set(["done_claimed", "no_record"]);

export function isEmailRequestDone(request: BrokerEmailRequest): boolean {
  return DONE_STATES.has(request.state);
}

/** One email request on record in the household, open or done. */
export interface KnownEmailRequest {
  personId: string;
  brokerId: string;
  request: BrokerEmailRequest;
  complianceEmail?: string;
}

/** Everything needed to decide which request a reply is about. */
export interface ReplyAttributionContext {
  requests: readonly KnownEmailRequest[];
  reviews: readonly ReplyReview[];
  /** Finds a broker's address in the given household, so an edited address is noticed before saving. */
  resolveComplianceEmail: (brokerId: string, household: Household) => string | undefined;
  /** The user's own mailbox addresses. Any mail can be addressed to them. */
  ownAddresses?: readonly string[];
}

export type ReplyAttribution =
  | { kind: "request"; request: KnownEmailRequest }
  /** Several requests are possible, so the user has to choose. Not saved as a question yet. */
  | { kind: "unclear"; candidates: ReplyReviewCandidate[] }
  /** Not about a known request, or the user was already asked. */
  | { kind: "none" };

export function buildReplyAttributionContext(
  household: Household,
  resolveComplianceEmail: ReplyAttributionContext["resolveComplianceEmail"],
): ReplyAttributionContext {
  const requests: KnownEmailRequest[] = [];
  for (const person of household.people) {
    for (const [brokerId, entry] of Object.entries(person.brokerRunHistory ?? {})) {
      if (!entry.emailRequest) continue;
      requests.push({
        personId: person.id,
        brokerId,
        request: entry.emailRequest,
        complianceEmail: resolveComplianceEmail(brokerId, household),
      });
    }
  }
  return { requests, reviews: household.replyReviews ?? [], resolveComplianceEmail };
}

/** Everything about a request that decides which replies fit it. */
function attributionKey({ personId, brokerId, request, complianceEmail }: KnownEmailRequest): string {
  const { ref, sentAt, messageId, replyAlias, lastUpdatedAt } = request;
  const closedAt = isEmailRequestDone(request) ? lastUpdatedAt : null;
  return JSON.stringify([personId, brokerId, ref, sentAt, messageId, replyAlias, complianceEmail, closedAt]);
}

/** Whether a reply could now be about a request in a form it was not compared with. */
export function haveRequestsChanged(household: Household, compared: ReplyAttributionContext): boolean {
  const known = new Set(compared.requests.map(attributionKey));
  const { requests } = buildReplyAttributionContext(household, compared.resolveComplianceEmail);
  return requests.some((request) => !known.has(attributionKey(request)));
}

/**
 * One-way id for a reply, so the vault never needs the message itself. Brokers
 * can reuse a Message-ID, so the other headers and any quoted references count
 * too. The rest of the text does not: a later change to how text is extracted
 * would make handled replies look new.
 */
export function replyReviewId(reply: FetchedImapReply): string {
  const quoted = reply.text.toLowerCase().match(REFERENCE_PATTERN) ?? [];
  // Long headers are wrapped in transit, so only the words in them count, not the spacing.
  const header = (value = "") => value.replace(/\s+/g, " ").trim();
  const identity = [
    reply.messageId ? ["message-id", reply.messageId] : ["text", reply.text],
    header(reply.from),
    header(reply.date),
    header(reply.subject),
    header(reply.inReplyTo),
    header(reply.references),
    // Not localeCompare(): the id must be the same in every language setting.
    [...new Set(quoted)].sort((a, b) => (a < b ? -1 : 1)),
  ];
  return `reply-${createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32)}`;
}

/**
 * Whether this reply was the last one applied to the request before reply records
 * existed. Once a mailbox check or an applied answer is on record, the records say
 * more than a Message-ID can. An answer that changed nothing says nothing about it.
 */
export function wasAppliedBeforeRecords(
  reply: FetchedImapReply,
  request: BrokerEmailRequest,
  reviews: readonly ReplyReview[],
): boolean {
  if (reply.messageId === undefined || reply.messageId !== request.lastReplyMessageId) return false;
  return !reviews.some(
    ({ assignedRef, decisions }) =>
      assignedRef === request.ref &&
      decisions?.some(({ ref, kind, before }) => ref === request.ref && (kind === "applied" || before)),
  );
}

/** An address header without quoted names and (comments). They can hold any text, so they do not count. */
function withoutNamesAndComments(header: string): string {
  // One pass, because a crafted header can make a regular expression very slow.
  let kept = "";
  let openedAt = 0;
  let isInName = false;
  let commentDepth = 0;
  for (let i = 0; i < header.length; i += 1) {
    const char = header[i]!;
    const isPlain = !isInName && commentDepth === 0;
    if (isPlain && (char === '"' || char === "(")) {
      openedAt = i;
      kept += " ";
    }
    if (!isPlain && char === "\\") i += 1;
    else if (char === '"' && commentDepth === 0) isInName = !isInName;
    else if (char === "(" && !isInName) commentDepth += 1;
    else if (char === ")" && commentDepth > 0) commentDepth -= 1;
    else if (isPlain) kept += char;
  }
  // A quote or bracket that is never closed is ordinary text.
  return isInName || commentDepth > 0 ? kept + header.slice(openedAt) : kept;
}

function senderAddress(from: string): string | undefined {
  const plain = withoutNamesAndComments(from);
  const address = (/<([^<>]*)>\s*$/.exec(plain)?.[1] ?? plain).trim().toLowerCase();
  return isValidEmailAddress(address) ? address : undefined;
}

export function replySenderDomain(reply: FetchedImapReply): string | undefined {
  const address = senderAddress(reply.from);
  return address ? extractEmailDomain(address) : undefined;
}

export function replyTimeMs(reply: FetchedImapReply): number | undefined {
  const parsed = reply.date ? Date.parse(reply.date) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function aliasLocalPart(alias: string): string {
  return alias.slice(0, alias.lastIndexOf("@")).toLowerCase();
}

function carriesBrokerTag(alias: string, brokerId: string): boolean {
  const tag = normalizeBrokerAliasTag(brokerId);
  const local = aliasLocalPart(alias);
  return local.endsWith(tag) && /[+_-]/.test(local.charAt(local.length - tag.length - 1));
}

/** The request's reply address, unless every message in the mailbox would have it too. */
export function brokerSpecificAlias(
  request: BrokerEmailRequest,
  brokerId: string,
  { requests, ownAddresses = [] }: ReplyAttributionContext,
): string | undefined {
  const alias = request.replyAlias?.trim().toLowerCase();
  if (!alias || ownAddresses.some((own) => own.trim().toLowerCase() === alias)) return undefined;
  const usedAsMailbox = [{ request, brokerId }, ...requests].some(
    (other) =>
      other.request.replyAlias?.trim().toLowerCase() === alias && !carriesBrokerTag(alias, other.brokerId),
  );
  return usedAsMailbox ? undefined : alias;
}

function isFromBroker(sender: string | undefined, complianceEmail: string | undefined): boolean {
  if (!sender || !complianceEmail) return false;
  const brokerAddress = complianceEmail.trim().toLowerCase();
  const brokerDomain = extractEmailDomain(brokerAddress)?.replace(/^www\./, "");
  if (!brokerDomain) return false;
  // Anyone can have an address at a shared provider, so only the broker's own one counts.
  if (SHARED_MAIL_DOMAINS.has(brokerDomain)) return sender === brokerAddress;
  const senderDomain = extractEmailDomain(sender);
  return senderDomain === brokerDomain || Boolean(senderDomain?.endsWith(`.${brokerDomain}`));
}

/** Whether the request was open when the reply was sent. */
function wasOpenAt(request: BrokerEmailRequest, sentMs: number | undefined): boolean {
  if (sentMs === undefined) return true;
  if (sentMs < Date.parse(request.sentAt) - CLOCK_TOLERANCE_MS) return false;
  return !isEmailRequestDone(request) || sentMs <= Date.parse(request.lastUpdatedAt) + CLOCK_TOLERANCE_MS;
}

function requestsNamedBy(
  reply: FetchedImapReply,
  requests: readonly KnownEmailRequest[],
): { named: KnownEmailRequest[]; quotesUnknownReference: boolean } {
  const threadHeaders = `${reply.inReplyTo ?? ""} ${reply.references ?? ""}`;
  const quoted = `${reply.subject}\n${reply.text}\n${threadHeaders}`.match(REFERENCE_PATTERN) ?? [];
  const references = new Set(quoted.map((reference) => reference.toLowerCase()));
  const threadIds = new Set(threadHeaders.toLowerCase().match(/<[^<>\s]+>/g) ?? []);
  const known = new Set(requests.map(({ request }) => request.ref));

  return {
    named: requests.filter(
      ({ request }) =>
        references.has(request.ref) ||
        (request.messageId !== undefined && threadIds.has(request.messageId.trim().toLowerCase())),
    ),
    // Our references are lowercase. A broker's own "REQ-12345678" ticket is not one of them.
    quotesUnknownReference: quoted.some(
      (reference) => reference === reference.toLowerCase() && !known.has(reference),
    ),
  };
}

/** The addresses a message was sent to. */
function recipientAddresses(to: string): Set<string> {
  return new Set(
    withoutNamesAndComments(to.toLowerCase())
      .split(/[,;]/)
      .map((entry) => (/<([^<>]*)>/.exec(entry)?.[1] ?? entry.slice(entry.lastIndexOf(":") + 1)).trim()),
  );
}

function requestsFitting(reply: FetchedImapReply, context: ReplyAttributionContext): KnownEmailRequest[] {
  const recipients = recipientAddresses(reply.to);
  const sender = senderAddress(reply.from);
  const sentMs = replyTimeMs(reply);

  const open = context.requests.filter(({ request }) => wasOpenAt(request, sentMs));
  const byAddress = open.filter(({ request, brokerId }) => {
    const alias = brokerSpecificAlias(request, brokerId, context);
    return alias !== undefined && recipients.has(alias);
  });
  const byDomain = open.filter(({ complianceEmail }) => isFromBroker(sender, complianceEmail));
  if (byAddress.length === 0) return byDomain;
  if (byDomain.length === 0) return byAddress;
  const both = byAddress.filter((request) => byDomain.includes(request));
  return both.length > 0 ? both : [...new Set([...byAddress, ...byDomain])];
}

/**
 * Decides which request a broker's reply is about. A shared address or domain
 * only counts when nothing else could be meant. When it is unclear, no request
 * may change until the user chooses.
 */
export function attributeReply(
  reply: FetchedImapReply,
  context: ReplyAttributionContext,
): ReplyAttribution {
  const { requests, reviews } = context;

  // A recorded decision holds, even if its request has since closed or was removed.
  const reviewId = replyReviewId(reply);
  const record = reviews.find((review) => review.id === reviewId);
  if (record) {
    const owner = requests.find(({ request }) => request.ref === record.assignedRef);
    return owner ? { kind: "request", request: owner } : { kind: "none" };
  }

  const { named, quotesUnknownReference } = requestsNamedBy(reply, requests);
  if (named.length === 1) return { kind: "request", request: named[0]! };

  let possible = named;
  if (named.length === 0) {
    const alreadyAppliedTo = requests.filter(({ request }) => wasAppliedBeforeRecords(reply, request, reviews));
    if (alreadyAppliedTo.length === 1) return { kind: "request", request: alreadyAppliedTo[0]! };

    possible = requestsFitting(reply, context);
    if (possible.length === 1 && !quotesUnknownReference) {
      return { kind: "request", request: possible[0]! };
    }
  }

  // Nothing is left to decide when every possible request is already done.
  if (possible.every(({ request }) => isEmailRequestDone(request))) return { kind: "none" };
  return {
    kind: "unclear",
    candidates: possible.map(({ personId, brokerId, request }) => ({ personId, brokerId, ref: request.ref })),
  };
}
