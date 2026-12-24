import { resolveBrokerTarget } from "../brokers/catalog.js";
import { listBrokerIds } from "../brokers/registry.js";
import {
  computeStatutoryDeadlines,
  isCaliforniaResident,
} from "../email/cppa-compliance.js";
import { resolveJurisdiction } from "../email/jurisdictions.js";
import { isEmailRequestDone } from "../email/reply-attribution.js";
import { isBrokerExcluded } from "../people/catalog-commands.js";
import type { EmailRequestState, Household, PersonRecord } from "../people/types.js";
import { isDue } from "../scheduling/scheduler.js";

export type NeedsYouSeverity = "critical" | "high" | "medium" | "low";

export type NeedsYouCategory =
  | "overdue_deadline"
  | "reappeared"
  | "still_listed"
  | "confirmation_required"
  | "broker_pushback"
  | "match_review"
  | "manual_optout"
  | "reply_assignment"
  | "ca_drop";

export type NeedsYouActionKind =
  | "open_email_followup"
  | "open_email_thread"
  | "review_match"
  | "open_broker"
  | "assign_reply"
  | "open_ca_drop";

/** One request a broker's reply could be about. */
export interface ReplyChoice {
  personId: string;
  personName: string;
  brokerId: string;
  brokerName: string;
  sentAt: string;
}

export interface NeedsYouItem {
  id: string;
  severity: NeedsYouSeverity;
  category: NeedsYouCategory;
  personId: string;
  personName: string;
  brokerId: string;
  brokerName: string;
  title: string;
  detail: string;
  ctaLabel: string;
  actionKind: NeedsYouActionKind;
  dueAt?: string;
  occurredAt?: string;
  overdueDays?: number;
  emailRef?: string;
  emailState?: EmailRequestState;
  replyId?: string;
  replyChoices?: ReplyChoice[];
}

export interface PipelineBreakdown {
  totalTrackedPairs: number;
  removedOrClear: number;
  inProgress: number;
  needsAction: number;
  notCheckedOrDue: number;
  coveragePct: number;
  resolvedPct: number;
}

export interface PersonDashboardSummary {
  personId: string;
  personName: string;
  jurisdictionId: string;
  jurisdictionName: string;
  isCaliforniaResident: boolean;
  formerNamesCount: number;
  pipeline: PipelineBreakdown;
  activeEmailRequests: number;
  overdueEmailRequests: number;
  needsYouCount: number;
  dueChecksCount: number;
  lastCheckedAt: string | null;
  dropStatus: string | null;
}

export interface HouseholdDashboardTotals {
  needsYou: number;
  overdueDeadlines: number;
  confirmedRemoved: number;
  inProgress: number;
  dueChecks: number;
  activeEmailRequests: number;
}

export interface HouseholdDashboardSummary {
  generatedAt: string;
  peopleCount: number;
  activeTierABrokersCount: number;
  excludedBrokersCount: number;
  pipeline: PipelineBreakdown;
  totals: HouseholdDashboardTotals;
  needsYouByCategory: Record<NeedsYouCategory, number>;
  needsYouBySeverity: Record<NeedsYouSeverity, number>;
  needsYou: NeedsYouItem[];
  people: PersonDashboardSummary[];
}

export interface BuildHouseholdDashboardOptions {
  tierABrokerIds?: readonly string[];
  recheckIntervalDays?: number;
  now?: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const SEVERITY_RANK: Record<NeedsYouSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const TERMINAL_EMAIL_STATES: ReadonlySet<EmailRequestState> = new Set([
  "done_claimed",
  "no_record",
]);

function formatPersonName(person: PersonRecord): string {
  return [person.firstName, person.middleName, person.lastName]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(" ");
}

function finalizePipeline(counts: {
  removedOrClear: number;
  inProgress: number;
  needsAction: number;
  notCheckedOrDue: number;
}): PipelineBreakdown {
  const totalTrackedPairs =
    counts.removedOrClear + counts.inProgress + counts.needsAction + counts.notCheckedOrDue;
  const coveragePct =
    totalTrackedPairs > 0
      ? Math.round(((counts.removedOrClear + counts.inProgress) / totalTrackedPairs) * 100)
      : 0;
  const resolvedPct =
    totalTrackedPairs > 0 ? Math.round((counts.removedOrClear / totalTrackedPairs) * 100) : 0;
  return {
    totalTrackedPairs,
    ...counts,
    coveragePct,
    resolvedPct,
  };
}

function daysPast(isoDate: string | null | undefined, nowMs: number): number | undefined {
  if (!isoDate) return undefined;
  const parsed = Date.parse(isoDate);
  if (Number.isNaN(parsed) || nowMs <= parsed) return undefined;
  return Math.max(1, Math.floor((nowMs - parsed) / DAY_MS));
}

function resolveBrokerDisplayName(household: Household, brokerId: string): string {
  const target = resolveBrokerTarget(brokerId, household);
  return target?.brokerName ?? brokerId;
}

function safeTimestampMs(iso: string | undefined): number {
  if (!iso) return Number.MAX_SAFE_INTEGER;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? Number.MAX_SAFE_INTEGER : ms;
}

/**
 * Pure, deterministic household privacy dashboard & Unified "Needs You" queue builder
 * (Spec 009 AC-1, AC-2). Does not mutate `household` or perform any I/O.
 */
export function buildHouseholdDashboard(
  household: Household,
  options: BuildHouseholdDashboardOptions = {},
): HouseholdDashboardSummary {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const allTierA = options.tierABrokerIds ? [...options.tierABrokerIds] : listBrokerIds();
  const activeTierABrokers = allTierA.filter((id) => !isBrokerExcluded(household, id));
  const activeTierASet = new Set(activeTierABrokers);
  const excludedBrokersCount = household.excludedBrokers?.length ?? 0;

  const needsYou: NeedsYouItem[] = [];
  const needsYouByCategory: Record<NeedsYouCategory, number> = {
    overdue_deadline: 0,
    reappeared: 0,
    still_listed: 0,
    confirmation_required: 0,
    broker_pushback: 0,
    match_review: 0,
    manual_optout: 0,
    reply_assignment: 0,
    ca_drop: 0,
  };
  const needsYouBySeverity: Record<NeedsYouSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };

  let totalRemovedOrClear = 0;
  let totalInProgress = 0;
  let totalNeedsAction = 0;
  let totalNotCheckedOrDue = 0;
  let totalOverdueDeadlines = 0;
  let totalDueChecks = 0;
  let totalActiveEmailRequests = 0;

  const peopleSummaries: PersonDashboardSummary[] = [];

  for (const person of household.people) {
    const personName = formatPersonName(person);
    const jurisdiction = resolveJurisdiction(undefined, person.addresses);
    const caResident = isCaliforniaResident(person.addresses);

    let pRemovedOrClear = 0;
    let pInProgress = 0;
    let pNeedsAction = 0;
    let pNotCheckedOrDue = 0;
    let pActiveEmailRequests = 0;
    let pOverdueEmailRequests = 0;
    let pNeedsYouCount = 0;
    let pDueChecksCount = 0;
    let lastCheckedAt: string | null = null;

    const pushNeedsYou = (item: NeedsYouItem) => {
      needsYou.push(item);
      needsYouByCategory[item.category] += 1;
      needsYouBySeverity[item.severity] += 1;
      pNeedsYouCount += 1;
    };

    // Active Tier A brokers + any non-excluded Tier B / custom brokers with recorded history
    const trackedBrokerIds = new Set<string>(activeTierABrokers);
    for (const brokerId of Object.keys(person.brokerRunHistory)) {
      if (!isBrokerExcluded(household, brokerId)) {
        trackedBrokerIds.add(brokerId);
      }
    }

    for (const brokerId of trackedBrokerIds) {
      const history = person.brokerRunHistory[brokerId];
      if (history?.lastRunAt) {
        if (!lastCheckedAt || history.lastRunAt > lastCheckedAt) {
          lastCheckedAt = history.lastRunAt;
        }
      }

      if (
        activeTierASet.has(brokerId) &&
        isDue(person, brokerId, now, options.recheckIntervalDays)
      ) {
        pDueChecksCount += 1;
        totalDueChecks += 1;
      }

      const brokerName = resolveBrokerDisplayName(household, brokerId);
      const emailReq = history?.emailRequest;
      const verification = history?.verification;

      // Independent re-scan proof ALWAYS overrides broker self-reported "done_claimed".
      if (verification?.state === "reappeared") {
        pNeedsAction += 1;
        pushNeedsYou({
          id: `${person.id}:${brokerId}:reappeared`,
          severity: "critical",
          category: "reappeared",
          personId: person.id,
          personName,
          brokerId,
          brokerName,
          title: `Listing reappeared after removal${verification.reappearanceCount > 1 ? ` (${verification.reappearanceCount}×)` : ""}`,
          detail: `${brokerName} re-listed ${personName} after a previous verified removal. Re-submit deletion or export a regulator complaint packet.`,
          ctaLabel: emailReq ? "Draft Follow-Up" : "Open Broker",
          actionKind: emailReq ? "open_email_followup" : "open_broker",
          occurredAt: verification.reappearedAt ?? verification.verifiedAt,
          ...(emailReq ? { emailRef: emailReq.ref, emailState: emailReq.state } : {}),
        });
        continue;
      }

      if (verification?.state === "still_listed") {
        pNeedsAction += 1;
        pushNeedsYou({
          id: `${person.id}:${brokerId}:still_listed`,
          severity: "high",
          category: "still_listed",
          personId: person.id,
          personName,
          brokerId,
          brokerName,
          title: "Listing still live despite broker removal claim",
          detail: `Live re-scan still finds ${personName} on ${brokerName} even though removal was claimed or submitted. Send a final notice or export a regulator complaint packet.`,
          ctaLabel: emailReq ? "Draft Follow-Up" : "Open Broker",
          actionKind: emailReq ? "open_email_followup" : "open_broker",
          occurredAt: verification.verifiedAt,
          ...(emailReq ? { emailRef: emailReq.ref, emailState: emailReq.state } : {}),
        });
        continue;
      }

      if (emailReq) {
        if (TERMINAL_EMAIL_STATES.has(emailReq.state)) {
          pRemovedOrClear += 1;
          continue;
        }

        pActiveEmailRequests += 1;
        totalActiveEmailRequests += 1;

        const deadlines = computeStatutoryDeadlines({
          sentAt: emailReq.sentAt,
          jurisdictionId: emailReq.jurisdictionId,
          addresses: person.addresses,
          state: emailReq.state,
          now,
        });

        // Honor a validly recorded statutory extension (up to extendedDeletionDueAt, e.g. CA 90-day extension)
        // before escalating the primary 45-day deadline as critically overdue.
        const primaryDueMs = Date.parse(deadlines.deletionDueAt);
        const recordedDueMs = Date.parse(emailReq.dueAt);
        const extendedDueMs = deadlines.extendedDeletionDueAt
          ? Date.parse(deadlines.extendedDeletionDueAt)
          : Number.NaN;
        const hasValidExtension =
          Number.isFinite(extendedDueMs) &&
          Number.isFinite(recordedDueMs) &&
          recordedDueMs > primaryDueMs;
        const effectiveDeletionDueAt = hasValidExtension
          ? new Date(Math.min(recordedDueMs, extendedDueMs)).toISOString()
          : deadlines.deletionDueAt;
        const effectiveDeletionOverdue =
          deadlines.deletionOverdue && nowMs > Date.parse(effectiveDeletionDueAt);

        if (effectiveDeletionOverdue) {
          pNeedsAction += 1;
          pOverdueEmailRequests += 1;
          totalOverdueDeadlines += 1;
          const overdueDays = daysPast(effectiveDeletionDueAt, nowMs);
          pushNeedsYou({
            id: `${person.id}:${brokerId}:overdue_deadline`,
            severity: "critical",
            category: "overdue_deadline",
            personId: person.id,
            personName,
            brokerId,
            brokerName,
            title: `${hasValidExtension ? "Extended deletion" : "Deletion"} deadline overdue${overdueDays ? ` (${overdueDays}d past due)` : ""}`,
            detail: `${brokerName} passed its statutory ${hasValidExtension ? "extended " : ""}deletion deadline (${effectiveDeletionDueAt.slice(0, 10)}) for ${personName}. Send a final notice or export a regulator complaint packet.`,
            ctaLabel: "Draft Follow-Up",
            actionKind: "open_email_followup",
            dueAt: effectiveDeletionDueAt,
            occurredAt: emailReq.sentAt,
            ...(overdueDays ? { overdueDays } : {}),
            emailRef: emailReq.ref,
            emailState: emailReq.state,
          });
          continue;
        }

        if (deadlines.optOutOverdue || deadlines.ackOverdue) {
          pNeedsAction += 1;
          pOverdueEmailRequests += 1;
          totalOverdueDeadlines += 1;
          const milestoneDueAt = deadlines.optOutOverdue
            ? deadlines.optOutDueAt ?? deadlines.deletionDueAt
            : deadlines.confirmReceiptDueAt ?? deadlines.deletionDueAt;
          const overdueDays = daysPast(milestoneDueAt, nowMs);
          const milestoneLabel = deadlines.optOutOverdue
            ? "15-business-day opt-out deadline"
            : "10-business-day receipt confirmation";
          pushNeedsYou({
            id: `${person.id}:${brokerId}:overdue_deadline`,
            severity: "high",
            category: "overdue_deadline",
            personId: person.id,
            personName,
            brokerId,
            brokerName,
            title: `Overdue ${milestoneLabel}`,
            detail: `${brokerName} missed its statutory ${milestoneLabel} for ${personName}. Send a reminder or escalate.`,
            ctaLabel: "Draft Follow-Up",
            actionKind: "open_email_followup",
            dueAt: milestoneDueAt,
            occurredAt: emailReq.sentAt,
            ...(overdueDays ? { overdueDays } : {}),
            emailRef: emailReq.ref,
            emailState: emailReq.state,
          });
          continue;
        }

        if (emailReq.state === "click_link") {
          pNeedsAction += 1;
          pushNeedsYou({
            id: `${person.id}:${brokerId}:confirmation_required`,
            severity: "high",
            category: "confirmation_required",
            personId: person.id,
            personName,
            brokerId,
            brokerName,
            title: "Confirmation link waiting in your inbox",
            detail: `${brokerName} replied requiring you to click a verification link to finalize removal for ${personName}.`,
            ctaLabel: "Open Email Thread",
            actionKind: "open_email_thread",
            dueAt: emailReq.dueAt,
            occurredAt: emailReq.lastUpdatedAt,
            emailRef: emailReq.ref,
            emailState: emailReq.state,
          });
          continue;
        }

        if (
          emailReq.state === "wants_id" ||
          emailReq.state === "refused" ||
          emailReq.state === "bounced" ||
          emailReq.state === "use_form" ||
          emailReq.state === "wants_details"
        ) {
          pNeedsAction += 1;
          const isHigh =
            emailReq.state === "wants_id" ||
            emailReq.state === "refused" ||
            emailReq.state === "bounced";
          const titleByState: Record<string, string> = {
            wants_id: "Broker demanded government ID",
            refused: "Broker refused deletion request",
            bounced: "Deletion email bounced",
            use_form: "Broker asked you to use a web form",
            wants_details: "Broker requested additional verification",
          };
          const detailByState: Record<string, string> = {
            wants_id: `${brokerName} asked for a government ID for ${personName}. Draft a statutory ID-refusal response without uploading sensitive ID docs.`,
            refused: `${brokerName} refused removal for ${personName}. Review their reply and send a final notice or export a complaint packet.`,
            bounced: `Email to ${brokerName} bounced for ${personName}. Verify the compliance address or use their opt-out form.`,
            use_form: `${brokerName} directed ${personName} to submit via their web opt-out form.`,
            wants_details: `${brokerName} asked for extra details for ${personName}. Review carefully before sharing anything beyond minimal identifiers.`,
          };
          pushNeedsYou({
            id: `${person.id}:${brokerId}:broker_pushback`,
            severity: isHigh ? "high" : "medium",
            category: "broker_pushback",
            personId: person.id,
            personName,
            brokerId,
            brokerName,
            title: titleByState[emailReq.state] ?? "Broker reply needs review",
            detail: detailByState[emailReq.state] ?? `${brokerName} replied to ${personName}'s request.`,
            ctaLabel: emailReq.state === "wants_id" || emailReq.state === "refused"
              ? "Draft Follow-Up"
              : "Open Email Thread",
            actionKind: emailReq.state === "wants_id" || emailReq.state === "refused"
              ? "open_email_followup"
              : "open_email_thread",
            dueAt: emailReq.dueAt,
            occurredAt: emailReq.lastUpdatedAt,
            emailRef: emailReq.ref,
            emailState: emailReq.state,
          });
          continue;
        }

        // sent / received / final_notice_sent / escalated within statutory deadline
        pInProgress += 1;
        continue;
      }

      // No email request — classify from independent verification or last run status
      if (verification?.state === "verified_gone") {
        pRemovedOrClear += 1;
        continue;
      }
      if (verification?.state === "cascade_covered") {
        pInProgress += 1;
        continue;
      }

      const lastStatus = history?.lastStatus;
      if (lastStatus === "no_match_found" || lastStatus === "already_absent") {
        pRemovedOrClear += 1;
      } else if (lastStatus === "submitted") {
        pInProgress += 1;
      } else if (
        lastStatus === "matched" ||
        lastStatus === "dry_run_match" ||
        lastStatus === "dry_run_match_found"
      ) {
        pNeedsAction += 1;
        const activePendingCount = (history?.pendingMatches?.candidates ?? []).filter(
          (cand) => !cand.dismissed,
        ).length;
        pushNeedsYou({
          id: `${person.id}:${brokerId}:match_review`,
          severity: "medium",
          category: "match_review",
          personId: person.id,
          personName,
          brokerId,
          brokerName,
          title:
            activePendingCount > 0
              ? `${activePendingCount} potential listing${activePendingCount === 1 ? "" : "s"} waiting for review`
              : "Exposed listing match waiting for review",
          detail:
            activePendingCount > 0
              ? `A search found ${activePendingCount} candidate listing${activePendingCount === 1 ? "" : "s"} for ${personName} on ${brokerName}. Review and dismiss or submit a removal.`
              : `A search found a candidate listing for ${personName} on ${brokerName}. Review the match and submit an opt-out or deletion email.`,
          ctaLabel: activePendingCount > 0 ? `Review (${activePendingCount})` : "Review & Remove",
          actionKind: "review_match",
          occurredAt: history?.lastRunAt,
        });
      } else if (lastStatus === "requires_manual_verification") {
        pNeedsAction += 1;
        pushNeedsYou({
          id: `${person.id}:${brokerId}:manual_optout`,
          severity: "medium",
          category: "manual_optout",
          personId: person.id,
          personName,
          brokerId,
          brokerName,
          title: "Manual opt-out or CAPTCHA gate required",
          detail: `${brokerName} requires a manual step or email deletion letter for ${personName}.`,
          ctaLabel: "Open Broker",
          actionKind: "open_broker",
          occurredAt: history?.lastRunAt,
        });
      } else {
        pNotCheckedOrDue += 1;
      }
    }

    // California Delete Act (DROP) reminder for CA residents who haven't submitted DROP yet
    if (caResident && !person.dropTracking?.submittedAt) {
      pushNeedsYou({
        id: `${person.id}:ca-drop:ca_drop`,
        severity: "medium",
        category: "ca_drop",
        personId: person.id,
        personName,
        brokerId: "ca-drop",
        brokerName: "California Delete Act (DROP)",
        title: "Submit one-time California DROP deletion",
        detail: `${personName} is a California resident. Submitting one official CalPrivacy DROP request covers 500+ registered brokers at once.`,
        ctaLabel: "Open CA DROP",
        actionKind: "open_ca_drop",
      });
    }

    totalRemovedOrClear += pRemovedOrClear;
    totalInProgress += pInProgress;
    totalNeedsAction += pNeedsAction;
    totalNotCheckedOrDue += pNotCheckedOrDue;

    peopleSummaries.push({
      personId: person.id,
      personName,
      jurisdictionId: jurisdiction.id,
      jurisdictionName: jurisdiction.label,
      isCaliforniaResident: caResident,
      formerNamesCount: person.formerNames?.length ?? 0,
      pipeline: finalizePipeline({
        removedOrClear: pRemovedOrClear,
        inProgress: pInProgress,
        needsAction: pNeedsAction,
        notCheckedOrDue: pNotCheckedOrDue,
      }),
      activeEmailRequests: pActiveEmailRequests,
      overdueEmailRequests: pOverdueEmailRequests,
      needsYouCount: pNeedsYouCount,
      dueChecksCount: pDueChecksCount,
      lastCheckedAt,
      dropStatus: person.dropTracking?.lastDropStatus ?? (person.dropTracking?.submittedAt ? "submitted" : null),
    });
  }

  for (const review of household.replyReviews ?? []) {
    if (review.status !== "pending") continue;
    const open = review.candidates.flatMap((candidate) => {
      const person = household.people.find((entry) => entry.id === candidate.personId);
      const request = person?.brokerRunHistory[candidate.brokerId]?.emailRequest;
      return person && request?.ref === candidate.ref ? [{ person, brokerId: candidate.brokerId, request }] : [];
    });
    // Once every possible request is done, the answer changes nothing.
    if (open.every(({ request }) => isEmailRequestDone(request))) continue;

    const replyChoices = open.map(({ person, brokerId, request }) => ({
      personId: person.id,
      personName: formatPersonName(person),
      brokerId,
      brokerName: resolveBrokerDisplayName(household, brokerId),
      sentAt: request.sentAt,
    }));
    const first = replyChoices[0]!;
    const received = review.receivedAt ? ` sent on ${review.receivedAt.slice(0, 10)}` : "";
    needsYou.push({
      id: `reply_assignment:${review.id}`,
      severity: "high",
      category: "reply_assignment",
      personId: first.personId,
      personName: first.personName,
      brokerId: first.brokerId,
      brokerName: first.brokerName,
      title: "Which request is this reply about?",
      detail: `A reply from ${review.senderDomain ?? "a broker"}${received} could be about more than one request. Read it in your mail app, then choose the request. Nothing changes until you do.`,
      ctaLabel: "Save Answer",
      actionKind: "assign_reply",
      ...(review.receivedAt ? { occurredAt: review.receivedAt } : {}),
      replyId: review.id,
      replyChoices,
    });
    needsYouByCategory.reply_assignment += 1;
    needsYouBySeverity.high += 1;
    const summary = peopleSummaries.find((entry) => entry.personId === first.personId);
    if (summary) summary.needsYouCount += 1;
  }

  // Deterministic urgency sort: severity -> most overdue -> oldest event -> stable id
  needsYou.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const overdueDiff = (b.overdueDays ?? 0) - (a.overdueDays ?? 0);
    if (overdueDiff !== 0) return overdueDiff;
    const timeDiff = safeTimestampMs(a.occurredAt) - safeTimestampMs(b.occurredAt);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });

  const pipeline = finalizePipeline({
    removedOrClear: totalRemovedOrClear,
    inProgress: totalInProgress,
    needsAction: totalNeedsAction,
    notCheckedOrDue: totalNotCheckedOrDue,
  });

  return {
    generatedAt: now.toISOString(),
    peopleCount: household.people.length,
    activeTierABrokersCount: activeTierABrokers.length,
    excludedBrokersCount,
    pipeline,
    totals: {
      needsYou: needsYou.length,
      overdueDeadlines: totalOverdueDeadlines,
      confirmedRemoved: totalRemovedOrClear,
      inProgress: totalInProgress,
      dueChecks: totalDueChecks,
      activeEmailRequests: totalActiveEmailRequests,
    },
    needsYouByCategory,
    needsYouBySeverity,
    needsYou,
    people: peopleSummaries,
  };
}
