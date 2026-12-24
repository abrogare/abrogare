import { isDeepStrictEqual } from "node:util";
import type { SyncBrokerRepliesOutput } from "../email/email-service.js";
import { withBrokerEmailRequest } from "./person-commands.js";
import type { PeopleStore } from "./store.js";
import type { BrokerEmailRequest, Household, ReplyReview } from "./types.js";

/** A mailbox check looks back one day before a request was sent. One more day covers time zones. */
const MAIL_SEARCH_MARGIN_MS = 2 * 24 * 60 * 60 * 1000;

export class ReplyReviewNotPendingError extends Error {
  constructor() {
    super("This question was already answered. Refresh to see the current list.");
    this.name = "ReplyReviewNotPendingError";
  }
}

export class ReplyRequestChangedError extends Error {
  constructor() {
    super("That request changed in the meantime, so the reply was not applied. Refresh and try again.");
    this.name = "ReplyRequestChangedError";
  }
}

export interface SaveReplySyncInput {
  personId: string;
  brokerId: string;
  /** The request as it was when the mailbox check started. */
  basedOn: BrokerEmailRequest;
  synced: SyncBrokerRepliesOutput;
  /** The question the user answered with this request, if any. */
  assignReplyId?: string;
  now?: Date;
  /** Return false to leave the request alone, for example when its broker was excluded meanwhile. */
  mayChangeRequest?: (household: Household) => boolean;
  /** Changes only the email request, not the broker entry's run status or matches under review. */
  keepRunStatus?: boolean;
}

export interface SaveReplySyncResult {
  /** The vault as it is now, or null when there was nothing to save and it was not read. */
  household: Household | null;
  requestSaved: boolean;
  newQuestions: number;
}

/**
 * Drops records nobody has to act on once the email is too old for any mailbox
 * check to find it. That includes the check for a request sent right after this save.
 */
function pruneReplyReviews(
  reviews: Iterable<ReplyReview>,
  household: Household,
  nowMs: number,
): ReplyReview[] {
  const requests = household.people.flatMap((person) =>
    Object.values(person.brokerRunHistory).flatMap(({ emailRequest }) => emailRequest ?? []),
  );
  const refs = new Set(requests.map((request) => request.ref));
  const oldestFindable =
    Math.min(nowMs, ...requests.map((request) => Date.parse(request.sentAt))) - MAIL_SEARCH_MARGIN_MS;
  return [...reviews].filter(
    (review) =>
      (review.status === "pending" && review.candidates.some(({ ref }) => refs.has(ref))) ||
      Date.parse(review.createdAt) >= oldestFindable,
  );
}

function withOnlyEmailRequest(
  household: Household,
  personId: string,
  brokerId: string,
  emailRequest: BrokerEmailRequest,
): Household {
  return {
    ...household,
    people: household.people.map((person) =>
      person.id === personId
        ? {
            ...person,
            brokerRunHistory: {
              ...person.brokerRunHistory,
              [brokerId]: { ...person.brokerRunHistory[brokerId]!, emailRequest },
            },
          }
        : person,
    ),
  };
}

/**
 * Saves the result of one mailbox check in a single vault write: the changed
 * request, the record of which request each reply belongs to, and new questions.
 *
 * The mailbox check can take a while, so everything is compared with the current
 * vault first. A request or reply that changed in the meantime is left alone.
 * Run this inside the lock that guards the vault.
 */
export async function saveReplySync(
  store: PeopleStore,
  input: SaveReplySyncInput,
): Promise<SaveReplySyncResult> {
  const { personId, brokerId, basedOn, synced, assignReplyId } = input;
  const isAnswer = assignReplyId !== undefined && synced.assignment !== "not_found";
  if (!isAnswer && synced.newlyMatched.length === 0 && synced.unclearReplies.length === 0) {
    return { household: null, requestSaved: false, newQuestions: 0 };
  }

  const household = await store.load();
  const reviews = new Map((household.replyReviews ?? []).map((review) => [review.id, review]));
  const current = household.people.find((person) => person.id === personId)?.brokerRunHistory[brokerId]?.emailRequest;
  const isUnchanged =
    isDeepStrictEqual(current, basedOn) && (input.mayChangeRequest?.(household) ?? true);
  const nowIso = (input.now ?? new Date()).toISOString();
  const candidate = { personId, brokerId, ref: basedOn.ref };
  const before = {
    state: basedOn.state,
    refusalCount: basedOn.refusalCount,
    lastUpdatedAt: basedOn.lastUpdatedAt,
  };

  let changed = false;
  let requestSaved = false;
  const put = (review: ReplyReview) => {
    reviews.set(review.id, review);
    changed = true;
  };

  if (isAnswer) {
    const question = reviews.get(assignReplyId);
    if (question?.status !== "pending") throw new ReplyReviewNotPendingError();
    if (!isUnchanged || !question.candidates.some((entry) => isDeepStrictEqual(entry, candidate))) {
      throw new ReplyRequestChangedError();
    }
    requestSaved = synced.assignment === "applied";
    put({
      ...question,
      status: "assigned",
      assignedRef: basedOn.ref,
      ...(requestSaved ? { before } : {}),
      resolvedAt: requestSaved ? synced.updatedRequest.lastUpdatedAt : nowIso,
    });
  } else if (synced.appliedReplyId && isUnchanged) {
    requestSaved = !reviews.has(synced.appliedReplyId);
  }

  if (isUnchanged) {
    for (const reply of synced.newlyMatched) {
      if (reviews.has(reply.id)) continue;
      const isApplied = requestSaved && reply.id === synced.appliedReplyId;
      put({
        ...reply,
        status: "applied",
        candidates: [candidate],
        assignedRef: basedOn.ref,
        ...(isApplied ? { before } : {}),
        createdAt: nowIso,
        resolvedAt: isApplied ? synced.updatedRequest.lastUpdatedAt : nowIso,
      });
    }
  }

  let newQuestions = 0;
  for (const question of synced.unclearReplies) {
    if (reviews.has(question.id)) continue;
    put(question);
    newQuestions += 1;
  }

  if (!changed && !requestSaved) return { household, requestSaved, newQuestions };

  const setRequest = input.keepRunStatus ? withOnlyEmailRequest : withBrokerEmailRequest;
  const updated = requestSaved
    ? setRequest(household, personId, brokerId, synced.updatedRequest)
    : household;
  const next = {
    ...updated,
    replyReviews: pruneReplyReviews(reviews.values(), updated, Date.parse(nowIso)),
  };
  await store.save(next);
  return { household: next, requestSaved, newQuestions };
}

/** Records the user's answer that a reply is about none of the possible requests. */
export async function dismissReplyReview(
  store: PeopleStore,
  reviewId: string,
  now: Date = new Date(),
): Promise<void> {
  const household = await store.load();
  const reviews = household.replyReviews ?? [];
  if (!reviews.some((review) => review.id === reviewId && review.status === "pending")) {
    throw new ReplyReviewNotPendingError();
  }
  await store.save({
    ...household,
    replyReviews: reviews.map((review) =>
      review.id === reviewId
        ? { ...review, status: "dismissed" as const, resolvedAt: now.toISOString() }
        : review,
    ),
  });
}

const MERGE_RANK = { pending: 0, dismissed: 1, applied: 2, assigned: 2 } as const;

/**
 * Joins two devices' reply records. An answer wins over an open question, and a
 * reply that changed a request wins over "None of these". If the devices gave one
 * reply to different requests, both changes are undone and the user is asked again.
 */
export function mergeReplyReviews(household: Household, local: Household, remote: Household): Household {
  const merged = new Map((local.replyReviews ?? []).map((review) => [review.id, review]));
  const undone: ReplyReview[] = [];
  for (const review of remote.replyReviews ?? []) {
    const existing = merged.get(review.id);
    if (existing?.assignedRef && review.assignedRef && existing.assignedRef !== review.assignedRef) {
      undone.push(existing, review);
      const candidates = new Map(
        [...existing.candidates, ...review.candidates].map((candidate) => [candidate.ref, candidate]),
      );
      const { assignedRef: _ref, before: _before, resolvedAt: _resolvedAt, ...question } = existing;
      merged.set(review.id, { ...question, status: "pending", candidates: [...candidates.values()] });
    } else if (
      !existing ||
      MERGE_RANK[review.status] > MERGE_RANK[existing.status] ||
      // Same answer on both devices: keep the one that matches the newer request.
      (MERGE_RANK[review.status] === MERGE_RANK[existing.status] &&
        (review.resolvedAt ?? "") > (existing.resolvedAt ?? ""))
    ) {
      merged.set(review.id, review);
    }
  }
  if (merged.size === 0) return household;

  const undo = (request: BrokerEmailRequest): BrokerEmailRequest => {
    // A later change to the request did not come from this reply, so it stays.
    const reply = undone.find(
      (review) => review.assignedRef === request.ref && review.resolvedAt === request.lastUpdatedAt,
    );
    if (!reply?.before) return request;
    const {
      lastReplyMessageId: _lastReply,
      brokerTicketId: _ticket,
      pendingConfirmationUrl: _url,
      confirmationLinkStatus: _linkStatus,
      confirmationLinkVerifiedAt: _linkVerifiedAt,
      ...sent
    } = request;
    return { ...sent, ...reply.before };
  };
  return {
    ...household,
    people: household.people.map((person) => ({
      ...person,
      brokerRunHistory: Object.fromEntries(
        Object.entries(person.brokerRunHistory).map(([brokerId, entry]) => [
          brokerId,
          entry.emailRequest ? { ...entry, emailRequest: undo(entry.emailRequest) } : entry,
        ]),
      ),
    })),
    replyReviews: [...merged.values()],
  };
}
