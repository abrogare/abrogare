import type { PeopleStore } from "./store.js";
import type { Household, ReplyReview } from "./types.js";

/** Answered questions kept so the same email is not asked about again. */
export const MAX_ANSWERED_REPLY_REVIEWS = 500;

export class ReplyReviewNotPendingError extends Error {
  constructor() {
    super("This question was already answered. Refresh to see the current list.");
    this.name = "ReplyReviewNotPendingError";
  }
}

function pruneReplyReviews(reviews: readonly ReplyReview[], household: Household): ReplyReview[] {
  const refs = new Set(
    household.people.flatMap((person) =>
      Object.values(person.brokerRunHistory).map((entry) => entry.emailRequest?.ref),
    ),
  );
  const relevant = reviews.filter((review) => review.candidates.some((candidate) => refs.has(candidate.ref)));
  const newestAnswered = new Set(
    relevant
      .filter((review) => review.status !== "pending")
      .sort((a, b) => (b.resolvedAt ?? b.createdAt).localeCompare(a.resolvedAt ?? a.createdAt))
      .slice(0, MAX_ANSWERED_REPLY_REVIEWS),
  );
  return relevant.filter((review) => review.status === "pending" || newestAnswered.has(review));
}

/** Saves questions the vault does not have yet. An existing question or answer always wins. */
export async function recordPendingReplyReviews(
  store: PeopleStore,
  reviews: readonly ReplyReview[],
): Promise<number> {
  if (reviews.length === 0) return 0;
  const household = await store.load();
  const byId = new Map((household.replyReviews ?? []).map((review) => [review.id, review]));
  const before = byId.size;
  for (const review of reviews) {
    if (!byId.has(review.id)) byId.set(review.id, review);
  }
  const added = byId.size - before;
  if (added > 0) {
    await store.save({ ...household, replyReviews: pruneReplyReviews([...byId.values()], household) });
  }
  return added;
}

/** Records the user's answer: the request the reply is about, or none of them. */
export async function answerReplyReview(
  store: PeopleStore,
  reviewId: string,
  answer: { assignedRef: string } | "dismissed",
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
        ? {
            ...review,
            ...(answer === "dismissed"
              ? { status: "dismissed" as const }
              : { status: "assigned" as const, assignedRef: answer.assignedRef }),
            resolvedAt: now.toISOString(),
          }
        : review,
    ),
  });
}

/** Joins two devices' questions. An answer from either device wins over an open question. */
export function mergeReplyReviews(
  local: readonly ReplyReview[] = [],
  remote: readonly ReplyReview[] = [],
): ReplyReview[] | undefined {
  const merged = new Map(local.map((review) => [review.id, review]));
  for (const review of remote) {
    const existing = merged.get(review.id);
    if (!existing || (existing.status === "pending" && review.status !== "pending")) {
      merged.set(review.id, review);
    }
  }
  return merged.size > 0 ? [...merged.values()] : undefined;
}
