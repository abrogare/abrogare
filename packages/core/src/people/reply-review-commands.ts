import { isDeepStrictEqual } from "node:util";
import type { SyncBrokerRepliesOutput } from "../email/email-service.js";
import { haveRequestsChanged } from "../email/reply-attribution.js";
import type { ConfirmLinkClickResult } from "../verification/confirmation-link.js";
import { withBrokerEmailRequest } from "./person-commands.js";
import type { PeopleStore } from "./store.js";
import type { BrokerEmailRequest, Household, ReplyDecision, ReplyReview } from "./types.js";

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
 * The record with these decisions, and the status that follows from them. Only
 * the set of decisions counts, never their order, so devices always agree.
 */
function withDecisions(review: ReplyReview, decisions: ReplyDecision[]): ReplyReview {
  const result: ReplyReview = { ...review, decisions };
  delete result.assignedRef;
  const current = decisions.filter((decision) => !decision.isReplaced);
  const [ref, ...otherRefs] = new Set(current.flatMap((decision) => decision.ref ?? []));
  if (current.length === 0 || otherRefs.length > 0) return { ...result, status: "pending" };
  if (!ref) return { ...result, status: "dismissed" };
  const isUserChoice = current.some((decision) => decision.kind === "assigned");
  return { ...result, status: isUserChoice ? "assigned" : "applied", assignedRef: ref };
}

/** Records a decision in place of the ones this device already knows about. */
function decide(review: ReplyReview, decision: ReplyDecision): ReplyReview {
  const replaced = (review.decisions ?? []).map((earlier) => ({ ...earlier, isReplaced: true as const }));
  return withDecisions(review, [...replaced, decision]);
}

/**
 * Saves the result of one mailbox check in a single vault write: the changed
 * request, the record of which request each reply belongs to, and new questions.
 *
 * The mailbox check can take a while, so everything is compared with the current
 * vault first. A request or reply that changed in the meantime is left alone. If
 * another request changed in a way that affects matching, the replies could be
 * about that one, so only the user's own answer is saved and the next mailbox
 * check decides again. Run this inside the lock that guards the vault.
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
  const isOutdated = haveRequestsChanged(household, synced.attribution);
  const isUnchanged =
    isDeepStrictEqual(current, basedOn) &&
    (isAnswer || !isOutdated) &&
    (input.mayChangeRequest?.(household) ?? true);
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
    put(
      decide(question, {
        kind: "assigned",
        ref: basedOn.ref,
        decidedAt: requestSaved ? synced.updatedRequest.lastUpdatedAt : nowIso,
        ...(requestSaved ? { before } : {}),
      }),
    );
  } else if (synced.appliedReplyId && isUnchanged) {
    requestSaved = !reviews.has(synced.appliedReplyId);
  }

  if (isUnchanged) {
    for (const reply of synced.newlyMatched) {
      if (reviews.has(reply.id)) continue;
      const isApplied = requestSaved && reply.id === synced.appliedReplyId;
      const review: ReplyReview = { ...reply, status: "pending", candidates: [candidate], createdAt: nowIso };
      put(
        decide(review, {
          kind: "applied",
          ref: basedOn.ref,
          decidedAt: isApplied ? synced.updatedRequest.lastUpdatedAt : nowIso,
          ...(isApplied ? { before } : {}),
        }),
      );
    }
  }

  let newQuestions = 0;
  for (const question of synced.unclearReplies) {
    if (isOutdated || reviews.has(question.id)) continue;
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

export interface SaveLinkResultInput {
  personId: string;
  brokerId: string;
  /** The request as it was when the link was opened. */
  basedOn: BrokerEmailRequest;
  /** The link that was opened. */
  url: string;
  result: ConfirmLinkClickResult;
  now?: Date;
}

/**
 * Saves what happened when a confirmation link was opened. A link may work only
 * once, so open one automatically only after `saveReplySync()` saved its reply.
 *
 * Opening a link can take a while, so the result is added to the request as it is
 * now, and a reply saved in the meantime is kept. `lastUpdatedAt` stays the same,
 * because device sync uses it to find the reply that last changed the request.
 * Returns undefined if the request or its link was replaced. Run this inside the
 * lock that guards the vault.
 */
export async function saveLinkResult(
  store: PeopleStore,
  input: SaveLinkResultInput,
): Promise<BrokerEmailRequest | undefined> {
  const { personId, brokerId, basedOn, url, result } = input;
  const household = await store.load();
  const current = household.people.find((person) => person.id === personId)?.brokerRunHistory[brokerId]?.emailRequest;
  if (current?.ref !== basedOn.ref || current.pendingConfirmationUrl !== basedOn.pendingConfirmationUrl) {
    return undefined;
  }

  const confirmed = result.confirmed && result.finalDomainTrusted;
  // A link that works only once fails the second time, but it was still confirmed.
  if (!confirmed && current.confirmationLinkStatus === "confirmed") return current;

  const updated: BrokerEmailRequest = confirmed
    ? {
        ...current,
        state: current.state === "click_link" ? "received" : current.state,
        pendingConfirmationUrl: url,
        confirmationLinkStatus: "confirmed",
        confirmationLinkVerifiedAt: (input.now ?? new Date()).toISOString(),
      }
    : { ...current, confirmationLinkStatus: result.finalDomainTrusted === false ? "blocked" : "failed" };
  await store.save(withOnlyEmailRequest(household, personId, brokerId, updated));
  return updated;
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
      review.id === reviewId ? decide(review, { kind: "dismissed", decidedAt: now.toISOString() }) : review,
    ),
  });
}

function mergeReview(a: ReplyReview, b: ReplyReview): ReplyReview {
  const decisions = new Map<string, ReplyDecision>();
  for (const decision of [...(a.decisions ?? []), ...(b.decisions ?? [])]) {
    const { decidedAt, ref, kind, before } = decision;
    const key = JSON.stringify([decidedAt, ref, kind, before?.lastUpdatedAt, before?.state, before?.refusalCount]);
    if (!decisions.get(key)?.isReplaced) decisions.set(key, decision);
  }
  const sorted = [...decisions].sort(([x], [y]) => (x < y ? -1 : 1)).map(([, decision]) => decision);
  const candidates = new Map([...a.candidates, ...b.candidates].map((candidate) => [candidate.ref, candidate]));
  const merged: ReplyReview = {
    ...a,
    candidates: [...candidates.values()],
    createdAt: a.createdAt < b.createdAt ? a.createdAt : b.createdAt,
  };
  return withDecisions(merged, sorted);
}

/**
 * Joins two devices' reply records. An answer wins over an open question, and a
 * request wins over "None of these". If the devices gave one reply to different
 * requests, it becomes a question again. The conflicting decisions stay on
 * record, so a device that syncs late cannot bring one of them back.
 */
export function mergeReplyReviews(
  local: readonly ReplyReview[] | undefined,
  remote: readonly ReplyReview[] | undefined,
): ReplyReview[] | undefined {
  const merged = new Map((local ?? []).map((review) => [review.id, review]));
  for (const review of remote ?? []) {
    const existing = merged.get(review.id);
    merged.set(review.id, existing ? mergeReview(existing, review) : review);
  }
  return merged.size > 0 ? [...merged.values()] : undefined;
}

/**
 * One device's household without the request changes that came from decisions
 * the merged records no longer support. Use it on each device's copy before the
 * newer request is picked, so an undone change cannot hide a valid one.
 */
export function undoRejectedReplies(household: Household, merged: readonly ReplyReview[] = []): Household {
  const rejected = merged
    .flatMap((review) =>
      (review.decisions ?? [])
        .filter((decision) => decision.isReplaced || review.status === "pending")
        .flatMap(({ ref, decidedAt, before }) => (before ? [{ ref, decidedAt, before }] : [])),
    )
    // Two devices can apply one reply at the same moment. Go back to the newer of their earlier copies.
    .sort((a, b) => Date.parse(b.before.lastUpdatedAt) - Date.parse(a.before.lastUpdatedAt));
  if (rejected.length === 0) return household;

  const undo = (request: BrokerEmailRequest): BrokerEmailRequest => {
    let result = request;
    const remaining = new Set(rejected);
    // Undoing one reply can uncover an earlier one that was rejected too.
    for (;;) {
      // A later change to the request did not come from this reply, so it stays.
      const decision = [...remaining].find(
        ({ ref, decidedAt }) => ref === result.ref && decidedAt === result.lastUpdatedAt,
      );
      if (!decision) return result;
      remaining.delete(decision);
      result = { ...result, ...decision.before };
      delete result.lastReplyMessageId;
      delete result.brokerTicketId;
      delete result.pendingConfirmationUrl;
      delete result.confirmationLinkStatus;
      delete result.confirmationLinkVerifiedAt;
    }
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
  };
}
