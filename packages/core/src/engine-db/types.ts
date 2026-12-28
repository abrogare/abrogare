import type { MatchScoreResult, SearchCandidate } from "../brokers/matching.js";
import type { SmtpMessage } from "../email/smtp-transport.js";
import type { SentLetterRecord } from "../people/person-commands.js";

export type BrokerLifecycleStage =
  | "unscanned"
  | "clear"
  | "match_discovered"
  | "awaiting_review"
  | "opt_out_queued"
  | "web_submitting"
  | "awaiting_confirmation_link"
  | "email_sent"
  | "awaiting_broker_response"
  | "follow_up_queued"
  | "verified_gone"
  | "reappeared"
  | "escalated"
  | "manual_blocked"
  | "excluded";

export type ObservedListingStatus = "active" | "dismissed" | "removed" | "gone";

export type OptOutChannel = "web" | "email" | "drop" | "cascade" | "manual";

export interface ObservedListingRecord {
  personId: string;
  brokerId: string;
  candidateId: string;
  status: ObservedListingStatus;
  score: number;
  matchedFieldsCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  disappearedAt?: string;
  reappearedCount: number;
  candidate: SearchCandidate;
  matchedFields: string[];
  signals: MatchScoreResult["signals"];
  matchedName?: string;
  dismissed?: boolean;
  doppelgangerMatch?: MatchScoreResult["doppelgangerMatch"];
}

export interface BrokerLifecycleRecord {
  personId: string;
  brokerId: string;
  stage: BrokerLifecycleStage;
  stageEnteredAt: string;
  daysInStage: number;
  lastSearchAt?: string;
  lastActionAt?: string;
  nextCheckAt?: string;
  slaDueAt?: string;
  slaDaysRemaining?: number;
  activeListingCount: number;
  totalListingsSeen: number;
  reappearedCount: number;
  optOutChannel?: OptOutChannel;
  lastErrorCode?: string;
  updatedAt: string;
}

export type BrokerEventType =
  | "search_completed"
  | "match_found"
  | "candidate_dismissed"
  | "candidate_restored"
  | "listings_rescored"
  | "web_opt_out_attempted"
  | "web_opt_out_succeeded"
  | "web_opt_out_failed"
  | "email_sent"
  | "email_reply_received"
  | "confirmation_link_clicked"
  | "follow_up_sent"
  | "verified_gone"
  | "reappeared"
  | "escalated"
  | "stage_changed";

export interface BrokerEventRecord {
  id: string;
  personId: string;
  brokerId: string;
  eventType: BrokerEventType;
  summaryCode: string;
  createdAt: string;
  details?: Record<string, unknown>;
}

export type EmailDirection = "outbound" | "inbound";

export type EmailMessageKind =
  | "initial"
  | "follow_up"
  | "final_notice"
  | "reply"
  | "confirmation_link"
  | "bounce";

export interface EmailMessageRecord {
  id: string;
  personId: string;
  brokerId: string;
  direction: EmailDirection;
  kind: EmailMessageKind;
  referenceId?: string;
  classification?: string;
  createdAt: string;
  subject?: string;
  body?: string;
  recipient?: string;
  sender?: string;
  messageId?: string;
  confirmationUrl?: string;
}

export interface RecordEmailMessageInput {
  /** Defaults to a new ID. */
  id?: string;
  personId: string;
  brokerId: string;
  direction: EmailDirection;
  kind: EmailMessageKind;
  referenceId?: string;
  classification?: string;
  createdAt?: string;
  subject?: string;
  body?: string;
  recipient?: string;
  sender?: string;
  messageId?: string;
  confirmationUrl?: string;
}

export interface BrokerStageUpdate {
  stage: BrokerLifecycleStage;
  slaDueAt?: string | null;
  nextCheckAt?: string | null;
  optOutChannel?: OptOutChannel;
  lastErrorCode?: string | null;
  at?: string;
  eventType?: BrokerEventType;
  summaryCode?: string;
  details?: Record<string, unknown>;
}

/** A letter to a broker, with everything needed to record it once the mail server accepts it. */
export interface EmailSendLetter extends SentLetterRecord {
  kind: Extract<EmailMessageKind, "initial" | "follow_up" | "final_notice">;
  message: SmtpMessage & { messageId: string };
  stageUpdate: BrokerStageUpdate;
  /** The listings that a first letter covers. Set by `startEmailSend`. */
  coveredListingIds?: string[];
}

/**
 * - `claimed`: the letter is being prepared, and nothing was sent
 * - `sending`: handed to the mail server
 * - `accepted`: the mail server said yes, but the letter is not recorded yet
 * - `unconfirmed`: there was no clear answer, so the letter may have been sent
 */
export type EmailSendStatus = "claimed" | "sending" | "accepted" | "unconfirmed";

/** The one send that is open for a member and broker. */
export interface OpenEmailSend {
  id: string;
  personId: string;
  brokerId: string;
  status: EmailSendStatus;
  startedAt: string;
  /** Missing while the send is only claimed. */
  letter?: EmailSendLetter;
}

export type EmailSendRef = Pick<OpenEmailSend, "id" | "personId" | "brokerId">;

/** A send that was opened with `openEmailSend`. A restarted job has the same ID, but another `claimedAt`. */
export interface EmailSendClaim extends EmailSendRef {
  claimedAt: string;
}

export interface OpenEmailSendInput {
  /** A job uses its own ID, so it recognizes its letter after a restart. */
  id: string;
  personId: string;
  brokerId: string;
  /** The unconfirmed send that the user chose to send again. */
  replacesId?: string;
  now?: Date;
}

export type OpenEmailSendResult =
  | { outcome: "opened"; claim: EmailSendClaim }
  | { outcome: "blocked"; send: OpenEmailSend }
  | { outcome: "already_sent"; sentAt: string };

export type EngineJobType =
  | "search_broker"
  | "web_opt_out"
  | "email_opt_out"
  | "email_follow_up"
  | "imap_sync"
  | "confirm_link"
  | "verify_removal"
  | "health_probe"
  /** Saves a letter in the Sent folder. Only `finishEmailSend` may create it, never the job API. */
  | "save_sent_copy";

export type EngineJobStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export interface EngineJobSummary {
  id: string;
  personId: string;
  brokerId: string;
  jobType: EngineJobType;
  status: EngineJobStatus;
  priority: number;
  attempts: number;
  maxAttempts: number;
  runAfter: string;
  startedAt?: string;
  finishedAt?: string;
  dedupeKey?: string;
  lastErrorCode?: string;
  resultSummaryCode?: string;
  createdAt: string;
  updatedAt: string;
}

export interface EngineJobRecord<TPayload = Record<string, unknown>> extends EngineJobSummary {
  payload?: TPayload;
}

export interface EnqueueJobInput {
  personId: string;
  brokerId: string;
  jobType: EngineJobType;
  status?: "queued" | "awaiting_approval";
  priority?: number;
  maxAttempts?: number;
  runAfter?: string;
  dedupeKey?: string;
  payload?: Record<string, unknown>;
}

export interface EnqueueJobResult {
  id: string;
  status: EngineJobStatus;
  deduplicated: boolean;
}

export interface QueueStats {
  queued: number;
  running: number;
  awaitingApproval: number;
  failed: number;
  completed24h: number;
  nextRunAfter?: string;
}

export interface BrokerTimeline {
  lifecycle: BrokerLifecycleRecord | null;
  listings: ObservedListingRecord[];
  totalListings: number;
  events: BrokerEventRecord[];
  emails: EmailMessageRecord[];
}
