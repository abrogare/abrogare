import type { MatchScoreResult, SearchCandidate } from "../brokers/matching.js";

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

export type EngineJobType =
  | "search_broker"
  | "web_opt_out"
  | "email_opt_out"
  | "email_follow_up"
  | "imap_sync"
  | "confirm_link"
  | "verify_removal"
  | "health_probe";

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
