import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  MATCH_CONFIDENCE_THRESHOLD,
  scoreCandidate,
  type MatchScoreResult,
  type SearchCandidate,
} from "../brokers/matching.js";
import { MAX_SMTP_SEND_MS } from "../email/smtp-transport.js";
import { personToPiiProfile } from "../people/person-commands.js";
import type { Household, PersonRecord } from "../people/types.js";
import {
  decryptEnginePayload,
  deriveOpaqueEngineToken,
  encryptEnginePayload,
  sanitizeEngineCode,
} from "./crypto.js";
import type {
  BrokerEventRecord,
  BrokerEventType,
  BrokerLifecycleRecord,
  BrokerLifecycleStage,
  BrokerStageUpdate,
  BrokerTimeline,
  EmailDirection,
  EmailMessageKind,
  EmailMessageRecord,
  EmailSendClaim,
  EmailSendLetter,
  EmailSendRef,
  EmailSendStatus,
  EngineJobRecord,
  EngineJobStatus,
  EngineJobSummary,
  EngineJobType,
  EnqueueJobInput,
  EnqueueJobResult,
  ObservedListingRecord,
  ObservedListingStatus,
  OpenEmailSend,
  OpenEmailSendInput,
  OpenEmailSendResult,
  OptOutChannel,
  QueueStats,
  RecordEmailMessageInput,
} from "./types.js";

const DAY_MS = 86_400_000;
/** A send ends itself after `MAX_SMTP_SEND_MS`. This much later, whoever opened it is gone. */
const EMAIL_SEND_TIMEOUT_MS = MAX_SMTP_SEND_MS + 3 * 60_000;
/** Marks a job whose unconfirmed letter the user already dealt with. It must never run again. */
const SEND_SUPERSEDED = "SEND_SUPERSEDED";

interface StoredListingPayload {
  candidate: SearchCandidate;
  matchedFields: string[];
  signals: MatchScoreResult["signals"];
  matchedName?: string;
  dismissed?: boolean;
  doppelgangerMatch?: MatchScoreResult["doppelgangerMatch"];
}

interface StoredEmailPayload {
  subject?: string;
  body?: string;
  recipient?: string;
  sender?: string;
  messageId?: string;
  confirmationUrl?: string;
}

interface StoredEmailSend {
  /** Missing while the send is only claimed. */
  letter?: EmailSendLetter;
  /** The unconfirmed send that this one repeats. It counts again if this one is not sent. */
  replaced?: ReplacedEmailSend;
}

interface ReplacedEmailSend {
  id: string;
  startedAt: string;
  letter: EmailSendLetter;
}

interface EmailSendRow {
  id: string;
  person_id: string;
  broker_id: string;
  status: EmailSendStatus;
  started_at: string;
  encrypted_payload: Uint8Array | null;
}

function clampScore(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(1, Math.round(score * 10_000) / 10_000));
}

function computeDaysBetween(fromIso: string, toDate: Date): number {
  const fromMs = Date.parse(fromIso);
  if (!Number.isFinite(fromMs)) return 0;
  return Math.max(0, Math.floor((toDate.getTime() - fromMs) / DAY_MS));
}

function computeSlaDaysRemaining(slaDueAt: string | undefined, nowDate: Date): number | undefined {
  if (!slaDueAt) return undefined;
  const dueMs = Date.parse(slaDueAt);
  if (!Number.isFinite(dueMs)) return undefined;
  return Math.ceil((dueMs - nowDate.getTime()) / DAY_MS);
}

/** Some mail providers save sent letters themselves. This gives them time to do it first. */
const SENT_COPY_DELAY_MS = 60_000;

const DEFAULT_BACKOFF_SCHEDULE_MS = [
  5 * 60_000, // 5 min
  30 * 60_000, // 30 min
  2 * 60 * 60_000, // 2 hr
  12 * 60 * 60_000, // 12 hr
];

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS observed_listings (
  person_id TEXT NOT NULL,
  broker_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  status TEXT NOT NULL,
  score REAL NOT NULL,
  matched_fields_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  disappeared_at TEXT,
  reappeared_count INTEGER NOT NULL DEFAULT 0,
  encrypted_payload BLOB NOT NULL,
  PRIMARY KEY (person_id, broker_id, candidate_id)
);

CREATE INDEX IF NOT EXISTS idx_observed_listings_lookup
  ON observed_listings (person_id, broker_id, status, score DESC);

CREATE TABLE IF NOT EXISTS broker_lifecycle (
  person_id TEXT NOT NULL,
  broker_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  stage_entered_at TEXT NOT NULL,
  last_search_at TEXT,
  last_action_at TEXT,
  next_check_at TEXT,
  sla_due_at TEXT,
  active_listing_count INTEGER NOT NULL DEFAULT 0,
  total_listings_seen INTEGER NOT NULL DEFAULT 0,
  reappeared_count INTEGER NOT NULL DEFAULT 0,
  opt_out_channel TEXT,
  last_error_code TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (person_id, broker_id)
);

CREATE INDEX IF NOT EXISTS idx_broker_lifecycle_stage
  ON broker_lifecycle (person_id, stage);

CREATE TABLE IF NOT EXISTS broker_events (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  broker_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  summary_code TEXT NOT NULL,
  created_at TEXT NOT NULL,
  encrypted_payload BLOB
);

CREATE INDEX IF NOT EXISTS idx_broker_events_timeline
  ON broker_events (person_id, broker_id, created_at DESC);

CREATE TABLE IF NOT EXISTS email_messages (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  broker_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  kind TEXT NOT NULL,
  reference_id TEXT,
  classification TEXT,
  created_at TEXT NOT NULL,
  encrypted_payload BLOB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_email_messages_timeline
  ON email_messages (person_id, broker_id, created_at DESC);

CREATE TABLE IF NOT EXISTS open_email_sends (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  broker_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  encrypted_payload BLOB,
  UNIQUE (person_id, broker_id)
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  broker_id TEXT NOT NULL,
  job_type TEXT NOT NULL,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  run_after TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  dedupe_key TEXT,
  last_error_code TEXT,
  result_summary_code TEXT,
  encrypted_payload BLOB,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_claim
  ON jobs (status, run_after ASC, priority DESC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_jobs_dedupe
  ON jobs (dedupe_key, status);
`;

/**
 * Embedded SQLite WAL operational engine with row-level AES-256-GCM + AAD
 * payload encryption keyed strictly from the encrypted Household vault.
 *
 * Uses Node.js built-in `node:sqlite` (`DatabaseSync`) — zero native C++
 * dependencies and zero plaintext PII ever written to disk.
 */
export class EngineDatabase {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly key: Buffer;
  private closed = false;
  private txDepth = 0;

  constructor(dbPath: string, encryptionKey: Buffer) {
    if (encryptionKey.length !== 32) {
      throw new Error(`EngineDatabase requires a 32-byte key, got ${encryptionKey.length}`);
    }
    this.dbPath = dbPath;
    // Own a private copy so calling close() zeroes our memory without mutating caller's buffer unexpectedly
    this.key = Buffer.from(encryptionKey);

    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    // DISA DB SRG / SQLite Defense-in-Depth: disable loadable C extensions and
    // double-quoted string literals; enforce foreign-key integrity at open time.
    this.db = new DatabaseSync(dbPath, {
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
    });
    this.enforceRestrictiveFilePermissions();

    // Hardened SQLite PRAGMAs (DISA DB SRG SRG-APP-000243/000246 + CIS Docker 5.12):
    // - WAL + FULL synchronous for crash-safe durability
    // - secure_delete = ON overwrites freed B-tree pages with zeroes (NIST SC-4)
    // - temp_store = MEMORY prevents temp sort/index spills to disk (--read-only safe)
    // - trusted_schema = OFF blocks hostile views/triggers in tampered DB files
    // - cell_size_check = ON detects corrupt/tampered B-tree cells on read
    // - max_page_count = 262144 (~1 GiB ceiling) prevents runaway disk exhaustion
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA secure_delete = ON;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA trusted_schema = OFF;");
    this.db.exec("PRAGMA cell_size_check = ON;");
    this.db.exec("PRAGMA max_page_count = 262144;");
    this.db.exec(SCHEMA_SQL);
    this.enforceRestrictiveFilePermissions();

    const hasV1 = this.db
      .prepare("SELECT version FROM schema_migrations WHERE version = 1")
      .get();
    if (!hasV1) {
      this.db
        .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)")
        .run(new Date().toISOString());
    }
  }

  /**
   * DISA DB SRG SRG-APP-000243 / ASD STIG V-222543: enforce owner-only 0600
   * permissions on the SQLite database file and WAL/SHM sidecars (POSIX).
   */
  private enforceRestrictiveFilePermissions(): void {
    if (this.dbPath === ":memory:") return;
    for (const candidate of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      try {
        chmodSync(candidate, 0o600);
      } catch {
        // Sidecar may not exist yet or host may be Windows/non-POSIX
      }
    }
  }

  /**
   * Returns verified live SQLite security PRAGMA values (zero PII) for
   * automated DISA DB SRG / CIS Docker posture verification.
   */
  getSecurityPosture(): {
    journalMode: string;
    synchronous: number;
    foreignKeys: number;
    secureDelete: number;
    tempStore: number;
    trustedSchema: number;
    cellSizeCheck: number;
    maxPageCount: number;
  } {
    this.assertOpen();
    const readNum = (pragma: string): number => {
      const row = this.db.prepare(`PRAGMA ${pragma};`).get() as Record<string, unknown> | undefined;
      const val = row ? Object.values(row)[0] : 0;
      return typeof val === "number" ? val : Number(val ?? 0);
    };
    const readStr = (pragma: string): string => {
      const row = this.db.prepare(`PRAGMA ${pragma};`).get() as Record<string, unknown> | undefined;
      const val = row ? Object.values(row)[0] : "";
      return String(val ?? "").toLowerCase();
    };
    return {
      journalMode: readStr("journal_mode"),
      synchronous: readNum("synchronous"),
      foreignKeys: readNum("foreign_keys"),
      secureDelete: readNum("secure_delete"),
      tempStore: readNum("temp_store"),
      trustedSchema: readNum("trusted_schema"),
      cellSizeCheck: readNum("cell_size_check"),
      maxPageCount: readNum("max_page_count"),
    };
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("EngineDatabase is closed/locked.");
    }
  }

  isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.key.fill(0);
    try {
      // Checkpoint WAL back into main file cleanly on close so disk state is consolidated
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Best-effort checkpoint
    }
    this.db.close();
    this.enforceRestrictiveFilePermissions();
  }

  /**
   * Test-only helper to verify tamper resistance against direct SQL manipulation.
   * Not intended for production callers.
   */
  unsafeExecForTest(sql: string): void {
    this.assertOpen();
    this.db.exec(sql);
  }

  private runInTransaction<T>(fn: () => T): T {
    this.assertOpen();
    if (this.txDepth > 0) {
      this.txDepth += 1;
      try {
        return fn();
      } finally {
        this.txDepth -= 1;
      }
    }
    this.db.exec("BEGIN IMMEDIATE;");
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore secondary rollback failure
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  // -------------------------------------------------------------------------
  // 1. UNLIMITED OBSERVED LISTINGS (NO 25-ITEM CAP)
  // -------------------------------------------------------------------------

  /**
   * Records ALL scored candidates returned by a broker search into
   * `observed_listings` with AES-256-GCM + row-bound AAD encryption.
   *
   * - Preserves `first_seen_at` across scans.
   * - Updates `last_seen_at` when re-observed.
   * - Increments `reappeared_count` if a previously `gone`/`removed` listing reappears.
   * - Marks previously `active` listings absent from this scan as `gone` with `disappeared_at`.
   * - Atomically updates `broker_lifecycle` and appends a `search_completed` event.
   */
  recordSearchListings(
    personId: string,
    brokerId: string,
    scoredCandidates: readonly MatchScoreResult[],
    opts: {
      observedAt?: string;
      statusHint?: string;
      optOutChannel?: OptOutChannel;
    } = {},
  ): {
    totalStored: number;
    activeMatches: number;
    newlyDisappeared: number;
    reappeared: number;
  } {
    const observedAt = opts.observedAt ?? new Date().toISOString();

    return this.runInTransaction(() => {
      const existingRows = this.db
        .prepare(
          `SELECT candidate_id, status, first_seen_at, disappeared_at, reappeared_count
             FROM observed_listings
            WHERE person_id = ? AND broker_id = ?`,
        )
        .all(personId, brokerId) as Array<{
        candidate_id: string;
        status: ObservedListingStatus;
        first_seen_at: string;
        disappeared_at: string | null;
        reappeared_count: number;
      }>;

      const existingMap = new Map(existingRows.map((r) => [r.candidate_id, r]));
      const seenIds = new Set<string>();
      let reappeared = 0;

      const upsertStmt = this.db.prepare(`
        INSERT INTO observed_listings (
          person_id, broker_id, candidate_id, status, score, matched_fields_count,
          first_seen_at, last_seen_at, disappeared_at, reappeared_count, encrypted_payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(person_id, broker_id, candidate_id) DO UPDATE SET
          status = excluded.status,
          score = excluded.score,
          matched_fields_count = excluded.matched_fields_count,
          last_seen_at = excluded.last_seen_at,
          disappeared_at = excluded.disappeared_at,
          reappeared_count = excluded.reappeared_count,
          encrypted_payload = excluded.encrypted_payload
      `);

      for (const entry of scoredCandidates) {
        const rawCandidateId = entry.candidate?.candidateId?.trim();
        if (!rawCandidateId) continue;
        // Keyed opaque HMAC digest prevents URL/name-slug candidateIds from ever appearing in plaintext on disk/WAL
        const candidateKey = deriveOpaqueEngineToken(
          this.key,
          "candidate",
          `${personId}:${brokerId}:${rawCandidateId}`,
        );
        seenIds.add(candidateKey);

        const prev = existingMap.get(candidateKey);
        const wasGoneOrRemoved = prev?.status === "gone" || prev?.status === "removed";
        const nextReappearedCount = (prev?.reappeared_count ?? 0) + (wasGoneOrRemoved ? 1 : 0);
        if (wasGoneOrRemoved) {
          reappeared += 1;
        }

        const nextStatus: ObservedListingStatus = entry.dismissed ? "dismissed" : "active";
        const payload: StoredListingPayload = {
          candidate: entry.candidate,
          matchedFields: entry.matchedFields ?? [],
          signals: entry.signals ?? [],
          ...(entry.matchedName ? { matchedName: entry.matchedName } : {}),
          ...(entry.dismissed ? { dismissed: true } : {}),
          ...(entry.doppelgangerMatch ? { doppelgangerMatch: entry.doppelgangerMatch } : {}),
        };

        const encrypted = encryptEnginePayload(payload, this.key, {
          table: "observed_listings",
          rowId: candidateKey,
          personId,
          brokerId,
        });

        upsertStmt.run(
          personId,
          brokerId,
          candidateKey,
          nextStatus,
          clampScore(entry.score),
          entry.matchedFields?.length ?? 0,
          prev?.first_seen_at ?? observedAt,
          observedAt,
          null,
          nextReappearedCount,
          encrypted,
        );
      }

      // Mark previously active listings that did NOT appear in this fresh scan as gone
      let newlyDisappeared = 0;
      const markGoneStmt = this.db.prepare(`
        UPDATE observed_listings
           SET status = 'gone', disappeared_at = ?
         WHERE person_id = ? AND broker_id = ? AND candidate_id = ?
      `);
      for (const [candidateId, prev] of existingMap) {
        if (!seenIds.has(candidateId) && prev.status === "active") {
          markGoneStmt.run(observedAt, personId, brokerId, candidateId);
          newlyDisappeared += 1;
        }
      }

      // Recompute aggregate counts for this broker
      const counts = this.db
        .prepare(
          `SELECT
             COUNT(*) AS total_seen,
             SUM(CASE WHEN status = 'active' AND score >= ? THEN 1 ELSE 0 END) AS active_matches,
             SUM(reappeared_count) AS total_reappeared
           FROM observed_listings
          WHERE person_id = ? AND broker_id = ?`,
        )
        .get(MATCH_CONFIDENCE_THRESHOLD, personId, brokerId) as {
        total_seen: number;
        active_matches: number | null;
        total_reappeared: number | null;
      };

      const activeMatches = counts.active_matches ?? 0;
      const totalSeen = counts.total_seen ?? 0;
      const totalReappeared = counts.total_reappeared ?? 0;

      const prevLifecycle = this.db
        .prepare("SELECT stage, stage_entered_at, sla_due_at, opt_out_channel FROM broker_lifecycle WHERE person_id = ? AND broker_id = ?")
        .get(personId, brokerId) as
        | {
            stage: BrokerLifecycleStage;
            stage_entered_at: string;
            sla_due_at: string | null;
            opt_out_channel: OptOutChannel | null;
          }
        | undefined;

      let nextStage: BrokerLifecycleStage = prevLifecycle?.stage ?? "unscanned";
      if (reappeared > 0 && activeMatches > 0) {
        nextStage = "reappeared";
      } else if (activeMatches > 0) {
        // Keep active removal-in-flight stages intact if an opt-out is already underway unless reappeared
        const inFlightStages: ReadonlySet<BrokerLifecycleStage> = new Set([
          "opt_out_queued",
          "web_submitting",
          "awaiting_confirmation_link",
          "email_sent",
          "awaiting_broker_response",
          "follow_up_queued",
          "escalated",
        ]);
        if (!prevLifecycle || !inFlightStages.has(prevLifecycle.stage)) {
          nextStage = "awaiting_review";
        }
      } else if (
        prevLifecycle?.stage === "email_sent" ||
        prevLifecycle?.stage === "awaiting_broker_response" ||
        prevLifecycle?.stage === "opt_out_queued" ||
        prevLifecycle?.stage === "web_submitting" ||
        prevLifecycle?.stage === "awaiting_confirmation_link" ||
        prevLifecycle?.stage === "follow_up_queued" ||
        prevLifecycle?.stage === "verified_gone"
      ) {
        nextStage = "verified_gone";
      } else {
        nextStage = "clear";
      }

      const stageEnteredAt =
        prevLifecycle && prevLifecycle.stage === nextStage ? prevLifecycle.stage_entered_at : observedAt;

      this.db
        .prepare(
          `INSERT INTO broker_lifecycle (
             person_id, broker_id, stage, stage_entered_at, last_search_at,
             sla_due_at, active_listing_count, total_listings_seen, reappeared_count,
             opt_out_channel, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(person_id, broker_id) DO UPDATE SET
             stage = excluded.stage,
             stage_entered_at = excluded.stage_entered_at,
             last_search_at = excluded.last_search_at,
             active_listing_count = excluded.active_listing_count,
             total_listings_seen = excluded.total_listings_seen,
             reappeared_count = excluded.reappeared_count,
             opt_out_channel = COALESCE(excluded.opt_out_channel, broker_lifecycle.opt_out_channel),
             updated_at = excluded.updated_at`,
        )
        .run(
          personId,
          brokerId,
          nextStage,
          stageEnteredAt,
          observedAt,
          prevLifecycle?.sla_due_at ?? null,
          activeMatches,
          totalSeen,
          totalReappeared,
          opts.optOutChannel ?? prevLifecycle?.opt_out_channel ?? null,
          observedAt,
        );

      this.appendBrokerEventInternal({
        personId,
        brokerId,
        eventType: reappeared > 0 ? "reappeared" : "search_completed",
        summaryCode:
          reappeared > 0
            ? "LISTINGS_REAPPEARED"
            : activeMatches > 0
              ? "MATCHES_FOUND"
              : "SEARCH_CLEAR",
        createdAt: observedAt,
        details: {
          observedCount: seenIds.size,
          activeMatches,
          newlyDisappeared,
          reappeared,
          ...(opts.statusHint ? { statusHint: opts.statusHint } : {}),
        },
      });

      return {
        totalStored: totalSeen,
        activeMatches,
        newlyDisappeared,
        reappeared,
      };
    });
  }

  /**
   * Lists decrypted observed listings for `(personId, brokerId)` ordered by
   * active status first, then descending confidence score.
   * Defaults to returning ALL listings (no 25-item cap).
   */
  listObservedListings(
    personId: string,
    brokerId: string,
    opts: {
      status?: ObservedListingStatus | "all";
      limit?: number;
      offset?: number;
    } = {},
  ): ObservedListingRecord[] {
    this.assertOpen();
    const statusFilter = opts.status && opts.status !== "all" ? opts.status : null;
    const clauses = ["person_id = ?", "broker_id = ?"];
    const params: Array<string | number> = [personId, brokerId];
    if (statusFilter) {
      clauses.push("status = ?");
      params.push(statusFilter);
    }

    let sql = `
      SELECT person_id, broker_id, candidate_id, status, score, matched_fields_count,
             first_seen_at, last_seen_at, disappeared_at, reappeared_count, encrypted_payload
        FROM observed_listings
       WHERE ${clauses.join(" AND ")}
       ORDER BY
         CASE status WHEN 'active' THEN 0 WHEN 'dismissed' THEN 1 WHEN 'removed' THEN 2 ELSE 3 END ASC,
         score DESC,
         last_seen_at DESC
    `;

    if (typeof opts.limit === "number" && opts.limit > 0) {
      sql += " LIMIT ? OFFSET ?";
      params.push(Math.floor(opts.limit), Math.max(0, Math.floor(opts.offset ?? 0)));
    }

    const rows = this.db.prepare(sql).all(...params) as Array<{
      person_id: string;
      broker_id: string;
      candidate_id: string;
      status: ObservedListingStatus;
      score: number;
      matched_fields_count: number;
      first_seen_at: string;
      last_seen_at: string;
      disappeared_at: string | null;
      reappeared_count: number;
      encrypted_payload: Uint8Array;
    }>;

    return rows.map((row) => {
      const payload = decryptEnginePayload<StoredListingPayload>(row.encrypted_payload, this.key, {
        table: "observed_listings",
        rowId: row.candidate_id,
        personId: row.person_id,
        brokerId: row.broker_id,
      });

      return {
        personId: row.person_id,
        brokerId: row.broker_id,
        candidateId: payload.candidate?.candidateId ?? row.candidate_id,
        status: row.status,
        score: row.score,
        matchedFieldsCount: row.matched_fields_count,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
        ...(row.disappeared_at ? { disappearedAt: row.disappeared_at } : {}),
        reappearedCount: row.reappeared_count,
        candidate: payload.candidate,
        matchedFields: payload.matchedFields ?? [],
        signals: payload.signals ?? [],
        ...(payload.matchedName ? { matchedName: payload.matchedName } : {}),
        ...(payload.dismissed ? { dismissed: true } : {}),
        ...(payload.doppelgangerMatch ? { doppelgangerMatch: payload.doppelgangerMatch } : {}),
      };
    });
  }

  /**
   * Re-scores ALL persisted observed listings for `person` (optionally scoped
   * to a single `brokerId`) locally against the latest profile identifiers and
   * dismissal set — zero network traffic or re-scraping required.
   */
  rescoreListingsForPerson(
    person: PersonRecord,
    household: Household,
    brokerId?: string,
  ): { updatedCount: number; affectedBrokers: string[] } {
    const nowIso = new Date().toISOString();
    const profile = personToPiiProfile(person, household);
    const dismissedByBroker = new Map<string, Set<string>>();
    for (const d of person.dismissedCandidates ?? []) {
      const set = dismissedByBroker.get(d.brokerId) ?? new Set<string>();
      set.add(d.candidateId);
      dismissedByBroker.set(d.brokerId, set);
    }

    return this.runInTransaction(() => {
      const rows = (
        brokerId
          ? this.db
              .prepare(
                `SELECT person_id, broker_id, candidate_id, status, encrypted_payload
                   FROM observed_listings
                  WHERE person_id = ? AND broker_id = ?`,
              )
              .all(person.id, brokerId)
          : this.db
              .prepare(
                `SELECT person_id, broker_id, candidate_id, status, encrypted_payload
                   FROM observed_listings
                  WHERE person_id = ?`,
              )
              .all(person.id)
      ) as Array<{
        person_id: string;
        broker_id: string;
        candidate_id: string;
        status: ObservedListingStatus;
        encrypted_payload: Uint8Array;
      }>;

      const updateStmt = this.db.prepare(`
        UPDATE observed_listings
           SET status = ?, score = ?, matched_fields_count = ?, encrypted_payload = ?
         WHERE person_id = ? AND broker_id = ? AND candidate_id = ?
      `);

      const affectedBrokers = new Set<string>();
      let updatedCount = 0;

      for (const row of rows) {
        const payload = decryptEnginePayload<StoredListingPayload>(row.encrypted_payload, this.key, {
          table: "observed_listings",
          rowId: row.candidate_id,
          personId: row.person_id,
          brokerId: row.broker_id,
        });

        const rawCandidateId = payload.candidate?.candidateId ?? row.candidate_id;
        const rescored = scoreCandidate(payload.candidate, profile, {
          brokerId: row.broker_id,
          dismissedCandidates: person.dismissedCandidates,
        });
        const isDismissed = Boolean(
          rescored.dismissed || dismissedByBroker.get(row.broker_id)?.has(rawCandidateId),
        );

        // Preserve terminal gone/removed statuses; toggle active <-> dismissed cleanly
        const nextStatus: ObservedListingStatus =
          row.status === "gone" || row.status === "removed"
            ? row.status
            : isDismissed
              ? "dismissed"
              : "active";

        const nextPayload: StoredListingPayload = {
          candidate: rescored.candidate,
          matchedFields: rescored.matchedFields,
          signals: rescored.signals,
          ...(rescored.matchedName ? { matchedName: rescored.matchedName } : {}),
          ...(isDismissed ? { dismissed: true } : {}),
          ...(rescored.doppelgangerMatch ? { doppelgangerMatch: rescored.doppelgangerMatch } : {}),
        };

        const encrypted = encryptEnginePayload(nextPayload, this.key, {
          table: "observed_listings",
          rowId: row.candidate_id,
          personId: row.person_id,
          brokerId: row.broker_id,
        });

        updateStmt.run(
          nextStatus,
          clampScore(rescored.score),
          rescored.matchedFields.length,
          encrypted,
          row.person_id,
          row.broker_id,
          row.candidate_id,
        );
        affectedBrokers.add(row.broker_id);
        updatedCount += 1;
      }

      // Sync active_listing_count & awaiting_review/clear stage on every affected broker
      for (const bId of affectedBrokers) {
        const counts = this.db
          .prepare(
            `SELECT
               COUNT(*) AS total_seen,
               SUM(CASE WHEN status = 'active' AND score >= ? THEN 1 ELSE 0 END) AS active_matches
             FROM observed_listings
            WHERE person_id = ? AND broker_id = ?`,
          )
          .get(MATCH_CONFIDENCE_THRESHOLD, person.id, bId) as {
          total_seen: number;
          active_matches: number | null;
        };
        const activeMatches = counts.active_matches ?? 0;
        const lifecycle = this.db
          .prepare("SELECT stage, stage_entered_at FROM broker_lifecycle WHERE person_id = ? AND broker_id = ?")
          .get(person.id, bId) as { stage: BrokerLifecycleStage; stage_entered_at: string } | undefined;

        if (lifecycle) {
          let nextStage = lifecycle.stage;
          if (lifecycle.stage === "awaiting_review" && activeMatches === 0) {
            nextStage = "clear";
          } else if (lifecycle.stage === "clear" && activeMatches > 0) {
            nextStage = "awaiting_review";
          }
          const stageEnteredAt =
            nextStage === lifecycle.stage ? lifecycle.stage_entered_at : nowIso;
          this.db
            .prepare(
              `UPDATE broker_lifecycle
                  SET stage = ?, stage_entered_at = ?, active_listing_count = ?, total_listings_seen = ?, updated_at = ?
                WHERE person_id = ? AND broker_id = ?`,
            )
            .run(nextStage, stageEnteredAt, activeMatches, counts.total_seen, nowIso, person.id, bId);
        }

        this.appendBrokerEventInternal({
          personId: person.id,
          brokerId: bId,
          eventType: "listings_rescored",
          summaryCode: "RESCORED_LOCALLY",
          createdAt: nowIso,
          details: { activeMatches, totalSeen: counts.total_seen },
        });
      }

      return { updatedCount, affectedBrokers: [...affectedBrokers] };
    });
  }

  /**
   * Marks active listings for a broker as `removed` when an opt-out is submitted or
   * verified gone, preserving full historical records in SQLite. Marks all of them,
   * or only the given ones.
   */
  markBrokerListingsSubmitted(personId: string, brokerId: string, listingIds?: readonly string[]): void {
    const onlyThese = listingIds ? JSON.stringify(listingIds) : null;
    this.runInTransaction(() => {
      this.db
        .prepare(
          `UPDATE observed_listings
              SET status = 'removed'
            WHERE person_id = ? AND broker_id = ? AND status = 'active'
              AND (? IS NULL OR candidate_id IN (SELECT value FROM json_each(?)))`,
        )
        .run(personId, brokerId, onlyThese, onlyThese);
      this.db
        .prepare(
          `UPDATE broker_lifecycle
              SET active_listing_count = (
                    SELECT COUNT(*) FROM observed_listings
                     WHERE person_id = ? AND broker_id = ? AND status = 'active' AND score >= ?
                  ),
                  updated_at = ?
            WHERE person_id = ? AND broker_id = ?`,
        )
        .run(personId, brokerId, MATCH_CONFIDENCE_THRESHOLD, new Date().toISOString(), personId, brokerId);
    });
  }

  // -------------------------------------------------------------------------
  // 2. BROKER LIFECYCLE STATE MACHINE, EVENTS & EMAIL THREAD TIMELINE
  // -------------------------------------------------------------------------

  transitionBrokerStage(
    personId: string,
    brokerId: string,
    update: BrokerStageUpdate,
  ): BrokerLifecycleRecord {
    const nowIso = update.at ?? new Date().toISOString();
    return this.runInTransaction(() => {
      const prev = this.db
        .prepare(
          `SELECT stage, stage_entered_at, last_search_at, sla_due_at, next_check_at,
                  active_listing_count, total_listings_seen, reappeared_count, opt_out_channel, last_error_code
             FROM broker_lifecycle
            WHERE person_id = ? AND broker_id = ?`,
        )
        .get(personId, brokerId) as
        | {
            stage: BrokerLifecycleStage;
            stage_entered_at: string;
            last_search_at: string | null;
            sla_due_at: string | null;
            next_check_at: string | null;
            active_listing_count: number;
            total_listings_seen: number;
            reappeared_count: number;
            opt_out_channel: OptOutChannel | null;
            last_error_code: string | null;
          }
        | undefined;

      const stageEnteredAt = prev && prev.stage === update.stage ? prev.stage_entered_at : nowIso;
      const slaDueAt = update.slaDueAt === undefined ? (prev?.sla_due_at ?? null) : update.slaDueAt;
      const nextCheckAt =
        update.nextCheckAt === undefined ? (prev?.next_check_at ?? null) : update.nextCheckAt;
      const optOutChannel = update.optOutChannel ?? prev?.opt_out_channel ?? null;
      const lastErrorCode =
        update.lastErrorCode === undefined ? (prev?.last_error_code ?? null) : update.lastErrorCode;

      this.db
        .prepare(
          `INSERT INTO broker_lifecycle (
             person_id, broker_id, stage, stage_entered_at, last_search_at, last_action_at,
             next_check_at, sla_due_at, active_listing_count, total_listings_seen,
             reappeared_count, opt_out_channel, last_error_code, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(person_id, broker_id) DO UPDATE SET
             stage = excluded.stage,
             stage_entered_at = excluded.stage_entered_at,
             last_action_at = excluded.last_action_at,
             next_check_at = excluded.next_check_at,
             sla_due_at = excluded.sla_due_at,
             opt_out_channel = excluded.opt_out_channel,
             last_error_code = excluded.last_error_code,
             updated_at = excluded.updated_at`,
        )
        .run(
          personId,
          brokerId,
          update.stage,
          stageEnteredAt,
          prev?.last_search_at ?? null,
          nowIso,
          nextCheckAt,
          slaDueAt,
          prev?.active_listing_count ?? 0,
          prev?.total_listings_seen ?? 0,
          prev?.reappeared_count ?? 0,
          optOutChannel,
          lastErrorCode,
          nowIso,
        );

      this.appendBrokerEventInternal({
        personId,
        brokerId,
        eventType: update.eventType ?? "stage_changed",
        summaryCode: update.summaryCode ?? `STAGE_${update.stage.toUpperCase()}`,
        createdAt: nowIso,
        details: {
          fromStage: prev?.stage ?? "unscanned",
          toStage: update.stage,
          ...(update.details ?? {}),
        },
      });

      return this.getBrokerLifecycle(personId, brokerId, new Date(nowIso))!;
    });
  }

  /**
   * Puts a broker back to how it was before a step that did not happen, unless it has moved on
   * since. Its dates come back too, because reminders count from the last action.
   */
  undoBrokerStage(before: BrokerLifecycleRecord, undone: BrokerLifecycleStage, at: string): void {
    this.runInTransaction(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE broker_lifecycle
              SET stage = ?, stage_entered_at = ?, last_action_at = ?, opt_out_channel = ?, updated_at = ?
            WHERE person_id = ? AND broker_id = ? AND stage = ?`,
        )
        .run(
          before.stage,
          before.stageEnteredAt,
          before.lastActionAt ?? null,
          before.optOutChannel ?? null,
          at,
          before.personId,
          before.brokerId,
          undone,
        );
      if (!changes) return;
      this.appendBrokerEventInternal({
        personId: before.personId,
        brokerId: before.brokerId,
        eventType: "stage_changed",
        summaryCode: `STAGE_${before.stage.toUpperCase()}`,
        createdAt: at,
        details: { fromStage: undone, toStage: before.stage },
      });
    });
  }

  getBrokerLifecycle(
    personId: string,
    brokerId: string,
    now: Date = new Date(),
  ): BrokerLifecycleRecord | null {
    this.assertOpen();
    const row = this.db
      .prepare(
        `SELECT person_id, broker_id, stage, stage_entered_at, last_search_at, last_action_at,
                next_check_at, sla_due_at, active_listing_count, total_listings_seen,
                reappeared_count, opt_out_channel, last_error_code, updated_at
           FROM broker_lifecycle
          WHERE person_id = ? AND broker_id = ?`,
      )
      .get(personId, brokerId) as
      | {
          person_id: string;
          broker_id: string;
          stage: BrokerLifecycleStage;
          stage_entered_at: string;
          last_search_at: string | null;
          last_action_at: string | null;
          next_check_at: string | null;
          sla_due_at: string | null;
          active_listing_count: number;
          total_listings_seen: number;
          reappeared_count: number;
          opt_out_channel: OptOutChannel | null;
          last_error_code: string | null;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;
    return this.hydrateLifecycleRow(row, now);
  }

  listBrokerLifecyclesForPerson(
    personId: string,
    now: Date = new Date(),
  ): Map<string, BrokerLifecycleRecord> {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT person_id, broker_id, stage, stage_entered_at, last_search_at, last_action_at,
                next_check_at, sla_due_at, active_listing_count, total_listings_seen,
                reappeared_count, opt_out_channel, last_error_code, updated_at
           FROM broker_lifecycle
          WHERE person_id = ?`,
      )
      .all(personId) as Array<{
      person_id: string;
      broker_id: string;
      stage: BrokerLifecycleStage;
      stage_entered_at: string;
      last_search_at: string | null;
      last_action_at: string | null;
      next_check_at: string | null;
      sla_due_at: string | null;
      active_listing_count: number;
      total_listings_seen: number;
      reappeared_count: number;
      opt_out_channel: OptOutChannel | null;
      last_error_code: string | null;
      updated_at: string;
    }>;

    const map = new Map<string, BrokerLifecycleRecord>();
    for (const row of rows) {
      map.set(row.broker_id, this.hydrateLifecycleRow(row, now));
    }
    return map;
  }

  private hydrateLifecycleRow(
    row: {
      person_id: string;
      broker_id: string;
      stage: BrokerLifecycleStage;
      stage_entered_at: string;
      last_search_at: string | null;
      last_action_at: string | null;
      next_check_at: string | null;
      sla_due_at: string | null;
      active_listing_count: number;
      total_listings_seen: number;
      reappeared_count: number;
      opt_out_channel: OptOutChannel | null;
      last_error_code: string | null;
      updated_at: string;
    },
    now: Date,
  ): BrokerLifecycleRecord {
    const slaDaysRemaining = computeSlaDaysRemaining(row.sla_due_at ?? undefined, now);
    return {
      personId: row.person_id,
      brokerId: row.broker_id,
      stage: row.stage,
      stageEnteredAt: row.stage_entered_at,
      daysInStage: computeDaysBetween(row.stage_entered_at, now),
      ...(row.last_search_at ? { lastSearchAt: row.last_search_at } : {}),
      ...(row.last_action_at ? { lastActionAt: row.last_action_at } : {}),
      ...(row.next_check_at ? { nextCheckAt: row.next_check_at } : {}),
      ...(row.sla_due_at ? { slaDueAt: row.sla_due_at } : {}),
      ...(slaDaysRemaining !== undefined ? { slaDaysRemaining } : {}),
      activeListingCount: row.active_listing_count,
      totalListingsSeen: row.total_listings_seen,
      reappearedCount: row.reappeared_count,
      ...(row.opt_out_channel ? { optOutChannel: row.opt_out_channel } : {}),
      ...(row.last_error_code ? { lastErrorCode: row.last_error_code } : {}),
      updatedAt: row.updated_at,
    };
  }

  private appendBrokerEventInternal(input: {
    personId: string;
    brokerId: string;
    eventType: BrokerEventType;
    summaryCode: string;
    createdAt?: string;
    details?: Record<string, unknown>;
  }): string {
    const id = randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const encrypted = input.details
      ? encryptEnginePayload(input.details, this.key, {
          table: "broker_events",
          rowId: id,
          personId: input.personId,
          brokerId: input.brokerId,
        })
      : null;

    this.db
      .prepare(
        `INSERT INTO broker_events (id, person_id, broker_id, event_type, summary_code, created_at, encrypted_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.personId, input.brokerId, input.eventType, input.summaryCode, createdAt, encrypted);
    return id;
  }

  appendBrokerEvent(input: {
    personId: string;
    brokerId: string;
    eventType: BrokerEventType;
    summaryCode: string;
    createdAt?: string;
    details?: Record<string, unknown>;
  }): string {
    this.assertOpen();
    return this.appendBrokerEventInternal(input);
  }

  listBrokerEvents(personId: string, brokerId: string, limit = 100): BrokerEventRecord[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT id, person_id, broker_id, event_type, summary_code, created_at, encrypted_payload
           FROM broker_events
          WHERE person_id = ? AND broker_id = ?
          ORDER BY created_at DESC
          LIMIT ?`,
      )
      .all(personId, brokerId, Math.max(1, Math.min(500, limit))) as Array<{
      id: string;
      person_id: string;
      broker_id: string;
      event_type: BrokerEventType;
      summary_code: string;
      created_at: string;
      encrypted_payload: Uint8Array | null;
    }>;

    return rows.map((row) => ({
      id: row.id,
      personId: row.person_id,
      brokerId: row.broker_id,
      eventType: row.event_type,
      summaryCode: row.summary_code,
      createdAt: row.created_at,
      ...(row.encrypted_payload
        ? {
            details: decryptEnginePayload<Record<string, unknown>>(row.encrypted_payload, this.key, {
              table: "broker_events",
              rowId: row.id,
              personId: row.person_id,
              brokerId: row.broker_id,
            }),
          }
        : {}),
    }));
  }

  recordEmailMessage(input: RecordEmailMessageInput): string {
    this.assertOpen();
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const payload: StoredEmailPayload = {
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.recipient !== undefined ? { recipient: input.recipient } : {}),
      ...(input.sender !== undefined ? { sender: input.sender } : {}),
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(input.confirmationUrl !== undefined ? { confirmationUrl: input.confirmationUrl } : {}),
    };
    const encrypted = encryptEnginePayload(payload, this.key, {
      table: "email_messages",
      rowId: id,
      personId: input.personId,
      brokerId: input.brokerId,
    });

    this.db
      .prepare(
        `INSERT INTO email_messages (
           id, person_id, broker_id, direction, kind, reference_id, classification, created_at, encrypted_payload
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.personId,
        input.brokerId,
        input.direction,
        input.kind,
        input.referenceId ?? null,
        input.classification ?? null,
        createdAt,
        encrypted,
      );
    return id;
  }

  /** Every letter sent for one request. Has no limit, so replies cannot hide a letter. */
  listSentLetters(
    personId: string,
    brokerId: string,
    referenceId: string,
  ): Array<Pick<EmailMessageRecord, "kind" | "createdAt">> {
    this.assertOpen();
    return this.db
      .prepare(
        `SELECT kind, created_at AS createdAt
           FROM email_messages
          WHERE person_id = ? AND broker_id = ? AND direction = 'outbound' AND reference_id = ?`,
      )
      .all(personId, brokerId, referenceId) as Array<Pick<EmailMessageRecord, "kind" | "createdAt">>;
  }

  listEmailMessages(personId: string, brokerId: string, limit = 100): EmailMessageRecord[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT id, person_id, broker_id, direction, kind, reference_id, classification, created_at, encrypted_payload
           FROM email_messages
          WHERE person_id = ? AND broker_id = ?
          ORDER BY created_at DESC
          LIMIT ?`,
      )
      .all(personId, brokerId, Math.max(1, Math.min(500, limit))) as Array<{
      id: string;
      person_id: string;
      broker_id: string;
      direction: EmailDirection;
      kind: EmailMessageKind;
      reference_id: string | null;
      classification: string | null;
      created_at: string;
      encrypted_payload: Uint8Array;
    }>;

    return rows.map((row) => {
      const payload = decryptEnginePayload<StoredEmailPayload>(row.encrypted_payload, this.key, {
        table: "email_messages",
        rowId: row.id,
        personId: row.person_id,
        brokerId: row.broker_id,
      });
      return {
        id: row.id,
        personId: row.person_id,
        brokerId: row.broker_id,
        direction: row.direction,
        kind: row.kind,
        ...(row.reference_id ? { referenceId: row.reference_id } : {}),
        ...(row.classification ? { classification: row.classification } : {}),
        createdAt: row.created_at,
        ...payload,
      };
    });
  }

  getBrokerTimeline(
    personId: string,
    brokerId: string,
    now: Date = new Date(),
    opts: {
      listingsLimit?: number;
      listingsOffset?: number;
      eventsLimit?: number;
      messagesLimit?: number;
    } = {},
  ): BrokerTimeline {
    this.assertOpen();
    const countRow = this.db
      .prepare(
        "SELECT COUNT(*) AS total FROM observed_listings WHERE person_id = ? AND broker_id = ?",
      )
      .get(personId, brokerId) as { total: number } | undefined;
    const totalListings = countRow?.total ?? 0;
    return {
      lifecycle: this.getBrokerLifecycle(personId, brokerId, now),
      listings: this.listObservedListings(personId, brokerId, {
        ...(typeof opts.listingsLimit === "number" ? { limit: opts.listingsLimit } : {}),
        ...(typeof opts.listingsOffset === "number" ? { offset: opts.listingsOffset } : {}),
      }),
      totalListings,
      events: this.listBrokerEvents(personId, brokerId, opts.eventsLimit ?? 100),
      emails: this.listEmailMessages(personId, brokerId, opts.messagesLimit ?? 100),
    };
  }

  /**
   * Idempotently backfills existing `brokerRunHistory`, `pendingMatches`,
   * `emailRequest`, and `verification` metadata from an existing encrypted
   * Household vault into SQLite on first unlock.
   */
  backfillFromHousehold(household: Household): { backfilledBrokers: number } {
    return this.runInTransaction(() => {
      let backfilledBrokers = 0;

      for (const person of household.people) {
        const history = person.brokerRunHistory ?? {};
        for (const [brokerId, entry] of Object.entries(history)) {
          const exists = this.db
            .prepare("SELECT 1 FROM broker_lifecycle WHERE person_id = ? AND broker_id = ?")
            .get(person.id, brokerId);
          if (exists) continue;

          // Migrate any pendingMatches snapshot candidates if present
          const snapshot = entry.pendingMatches;
          if (snapshot && snapshot.candidates.length > 0) {
            const scored: MatchScoreResult[] = snapshot.candidates.map((c) => ({
              candidate: {
                candidateId: c.candidateId,
                ...(c.profileUrl ? { profileUrl: c.profileUrl } : {}),
                ...(c.observedName ? { observedName: c.observedName } : {}),
                ...(c.observedCity ? { observedCity: c.observedCity } : {}),
                ...(c.observedState ? { observedState: c.observedState } : {}),
                ...(c.observedZip ? { observedZip: c.observedZip } : {}),
                ...(c.observedStreet ? { observedStreet: c.observedStreet } : {}),
                ...(c.observedPhone ? { observedPhone: c.observedPhone } : {}),
                ...(c.observedEmail ? { observedEmail: c.observedEmail } : {}),
                ...(c.observedAgeRange ? { observedAgeRange: c.observedAgeRange } : {}),
                ...(c.observedRelatives?.length ? { observedRelatives: c.observedRelatives } : {}),
              },
              score: c.score,
              matchedFields: c.matchedFields ?? [],
              signals: c.signals ?? [],
              ...(c.matchedName ? { matchedName: c.matchedName } : {}),
              ...(c.dismissed ? { dismissed: true } : {}),
              ...(c.doppelgangerMatch ? { doppelgangerMatch: c.doppelgangerMatch } : {}),
            }));
            this.recordSearchListings(person.id, brokerId, scored, {
              observedAt: snapshot.capturedAt,
              statusHint: entry.lastStatus,
            });
          }

          // Map existing status / emailRequest / verification into lifecycle stage
          let stage: BrokerLifecycleStage = "clear";
          let slaDueAt: string | null = null;
          let channel: OptOutChannel | undefined;
          const stageAt = entry.emailRequest?.lastUpdatedAt ?? entry.verification?.verifiedAt ?? entry.lastRunAt;

          if (entry.verification?.state === "reappeared") {
            stage = "reappeared";
          } else if (entry.verification?.state === "verified_gone" || entry.verification?.state === "cascade_covered") {
            stage = "verified_gone";
          } else if (entry.emailRequest) {
            channel = "email";
            slaDueAt = entry.emailRequest.dueAt;
            switch (entry.emailRequest.state) {
              case "click_link":
                stage = "awaiting_confirmation_link";
                break;
              case "escalated":
              case "final_notice_sent":
              case "refused":
              case "wants_id":
              case "wants_details":
                stage = "escalated";
                break;
              case "done_claimed":
              case "no_record":
                stage = "verified_gone";
                break;
              case "bounced":
                stage = "manual_blocked";
                break;
              default:
                stage = "awaiting_broker_response";
                break;
            }
          } else if (entry.lastStatus === "dry_run_match_found") {
            stage = "awaiting_review";
          } else if (entry.lastStatus === "submitted") {
            stage = "awaiting_broker_response";
          } else if (entry.lastStatus === "requires_manual_verification") {
            stage = "manual_blocked";
          }

          this.transitionBrokerStage(person.id, brokerId, {
            stage,
            slaDueAt,
            ...(channel ? { optOutChannel: channel } : {}),
            at: stageAt,
            summaryCode: "BACKFILLED_FROM_VAULT",
          });
          backfilledBrokers += 1;
        }
      }

      return { backfilledBrokers };
    });
  }

  // -------------------------------------------------------------------------
  // 3. OPEN EMAIL SENDS (ONE PER MEMBER + BROKER, KEPT ONLY UNTIL RECORDED)
  // -------------------------------------------------------------------------

  /**
   * Reserves the next letter to a broker. Nothing may be sent without this.
   * Jobs and the web app can use separate connections, so the check and the
   * reservation are one transaction.
   */
  openEmailSend(input: OpenEmailSendInput): OpenEmailSendResult {
    const now = input.now ?? new Date();
    const { id, personId, brokerId } = input;
    return this.runInTransaction(() => {
      const recorded = this.db.prepare("SELECT created_at FROM email_messages WHERE id = ?").get(id) as
        | { created_at: string }
        | undefined;
      if (recorded) return { outcome: "already_sent", sentAt: recorded.created_at };

      const open = this.getOpenEmailSend(personId, brokerId, now);
      const isReplacement = open?.status === "unconfirmed" && open.id === input.replacesId;
      if (open && !isReplacement) return { outcome: "blocked", send: open };

      this.deleteEmailSend(personId, brokerId);
      if (open) this.cancelJobOfSend(open.id, now);
      const claimedAt = now.toISOString();
      this.insertEmailSend(
        { id, personId, brokerId, status: "claimed", startedAt: claimedAt },
        open?.letter ? { replaced: { id: open.id, startedAt: open.startedAt, letter: open.letter } } : undefined,
      );
      return { outcome: "opened", claim: { id, personId, brokerId, claimedAt } };
    });
  }

  /** The send that is open for a member and broker, after applying the time limit. */
  getOpenEmailSend(personId: string, brokerId: string, now: Date = new Date()): OpenEmailSend | undefined {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT * FROM open_email_sends WHERE person_id = ? AND broker_id = ?")
      .get(personId, brokerId) as EmailSendRow | undefined;
    if (!row) return undefined;

    const { letter, replaced } = this.readEmailSend(row);
    const isTimedOut = now.getTime() - Date.parse(row.started_at) >= EMAIL_SEND_TIMEOUT_MS;
    if (row.status === "claimed" && isTimedOut) {
      // Nothing was sent, so only the send it was meant to repeat still counts.
      return replaced ? { personId, brokerId, status: "unconfirmed", ...replaced } : undefined;
    }
    return {
      id: row.id,
      personId,
      brokerId,
      status: row.status === "sending" && isTimedOut ? "unconfirmed" : row.status,
      startedAt: row.started_at,
      ...(letter ? { letter } : {}),
    };
  }

  /**
   * Every letter that was handed to the mail server in the last 24 hours, except unconfirmed
   * ones. Letters that the user marked as sent have no Message-ID, so they are not listed.
   */
  listRecentSmtpLetters(now: Date = new Date()): Array<{ messageId: string; sentAt: string }> {
    this.assertOpen();
    const since = new Date(now.getTime() - DAY_MS).toISOString();
    // Open sends come first: one that is recorded in the meantime is then listed twice, not missed.
    const openRows = this.db
      .prepare("SELECT * FROM open_email_sends WHERE status IN ('sending', 'accepted')")
      .all() as unknown as EmailSendRow[];
    const open = openRows
      .filter((row) => row.status === "accepted" || now.getTime() - Date.parse(row.started_at) < EMAIL_SEND_TIMEOUT_MS)
      .map((row) => {
        const request = this.readEmailSend(row).letter?.request;
        return { messageId: request?.messageId, sentAt: request?.lastUpdatedAt ?? row.started_at };
      });
    const recordedRows = this.db
      .prepare(
        `SELECT id, person_id, broker_id, created_at, encrypted_payload
           FROM email_messages
          WHERE direction = 'outbound' AND created_at >= ?`,
      )
      .all(since) as Array<{
      id: string;
      person_id: string;
      broker_id: string;
      created_at: string;
      encrypted_payload: Uint8Array;
    }>;
    const recorded = recordedRows.map((row) => {
      const { messageId } = decryptEnginePayload<StoredEmailPayload>(row.encrypted_payload, this.key, {
        table: "email_messages",
        rowId: row.id,
        personId: row.person_id,
        brokerId: row.broker_id,
      });
      return { messageId, sentAt: row.created_at };
    });
    return [...open, ...recorded].flatMap(({ messageId, sentAt }) =>
      messageId && sentAt >= since ? [{ messageId, sentAt }] : [],
    );
  }

  /** All letters that went out, or may have, but are not recorded yet, for every member and broker. */
  listUnrecordedEmailSends(now: Date = new Date()): OpenEmailSend[] {
    this.assertOpen();
    const rows = this.db.prepare("SELECT person_id, broker_id FROM open_email_sends").all() as Array<
      Pick<EmailSendRow, "person_id" | "broker_id">
    >;
    return rows.flatMap((row) => {
      const send = this.getOpenEmailSend(row.person_id, row.broker_id, now);
      return send?.status === "unconfirmed" || send?.status === "accepted" ? [send] : [];
    });
  }

  /**
   * Stores the letter just before it is handed to the mail server. Throws if the claim was
   * lost or ran out, because others may have sent a letter or changed the request since.
   * For a first letter, it also stores which listings are active now. Only those are closed
   * once the letter is accepted, not ones found while it is being sent.
   */
  startEmailSend(claim: EmailSendClaim, letter: EmailSendLetter, now: Date = new Date()): void {
    const { id, personId, brokerId, claimedAt } = claim;
    const isStarted = this.runInTransaction(() => {
      const open = this.getOpenEmailSend(personId, brokerId, now);
      // A restarted job has the same ID, so the time tells its claim from this one.
      if (open?.id !== id || open.startedAt !== claimedAt) return false;
      const covered =
        letter.kind === "initial" ? { coveredListingIds: this.listActiveListingIds(personId, brokerId) } : {};
      return this.updateEmailSend(id, "claimed", "sending", { ...letter, ...covered }, now);
    });
    if (!isStarted) {
      // Nothing was sent, so a job can safely start over.
      throw Object.assign(new Error("This email send is no longer open, so nothing was sent. Try again."), {
        errorCode: "SEND_CLAIM_EXPIRED",
        retryable: true,
      });
    }
  }

  /** Stores the final letter once the mail server said yes. Returns false if the send was closed. */
  markEmailSendAccepted(id: string, letter: EmailSendLetter): boolean {
    return this.updateEmailSend(id, "sending", "accepted", letter);
  }

  markEmailSendUnconfirmed(id: string): boolean {
    return this.updateEmailSend(id, "sending", "unconfirmed");
  }

  /**
   * Marks an unconfirmed send as accepted, because its letter was found. From then on, it can only
   * be recorded, not dismissed or replaced. Returns nothing if the send changed during the search.
   */
  confirmEmailSend(send: OpenEmailSend, now: Date = new Date()): OpenEmailSend | undefined {
    return this.runInTransaction(() => {
      const { personId, brokerId } = send;
      const open = this.getOpenEmailSend(personId, brokerId, now);
      if (open?.id !== send.id || open.status !== "unconfirmed" || !open.letter) return undefined;
      if (open.letter.message.messageId !== send.letter?.message.messageId) return undefined;
      const accepted: OpenEmailSend = { ...open, status: "accepted" };
      this.deleteEmailSend(personId, brokerId);
      this.insertEmailSend(accepted, { letter: open.letter });
      return accepted;
    });
  }

  /**
   * Closes a send whose letter did not go out. The send it was meant to repeat counts again.
   * Once the letter was handed over, only a refusal by the mail server proves that.
   */
  cancelEmailSend(claim: EmailSendClaim, opts: { wasRefused?: boolean } = {}): void {
    this.runInTransaction(() => {
      const row = this.findEmailSend(claim.id);
      const isOwnClaim = row?.status === "claimed" && row.started_at === claim.claimedAt;
      if (!row || !(isOwnClaim || (row.status === "sending" && opts.wasRefused))) return;
      const { replaced } = this.readEmailSend(row);
      this.deleteEmailSend(row.person_id, row.broker_id);
      if (!replaced) return;
      this.insertEmailSend(
        {
          id: replaced.id,
          personId: row.person_id,
          brokerId: row.broker_id,
          status: "unconfirmed",
          startedAt: replaced.startedAt,
        },
        { letter: replaced.letter },
      );
    });
  }

  /** Closes an unconfirmed send without recording its letter. Returns false for any other send. */
  dismissEmailSend(send: EmailSendRef, now: Date = new Date()): boolean {
    return this.runInTransaction(() => {
      const open = this.getOpenEmailSend(send.personId, send.brokerId, now);
      if (open?.id !== send.id || open.status !== "unconfirmed") return false;
      this.deleteEmailSend(send.personId, send.brokerId);
      this.cancelJobOfSend(send.id, now);
      return true;
    });
  }

  /**
   * Stops the job behind an unconfirmed letter once the user has dealt with the warning.
   * Without the warning, nothing else would keep a restarted job from sending it again.
   * The code also keeps `retryJob` from starting it, even if the user had cancelled it before.
   */
  private cancelJobOfSend(id: string, now: Date): void {
    const nowIso = now.toISOString();
    this.db
      .prepare(
        `UPDATE jobs
            SET status = 'cancelled', last_error_code = ?, finished_at = ?, updated_at = ?
          WHERE id = ? AND status <> 'completed'`,
      )
      .run(SEND_SUPERSEDED, nowIso, nowIso, id);
  }

  /**
   * Records a sent letter and closes its send. The message keeps the ID of the
   * send, so its job can never send it again. The listings that a first letter covers
   * are closed, so no waiting job sends another one for them. If the vault kept a newer
   * status (`requestSaved` is false), the stage stays as it is.
   * `queueCopy` also queues a copy of the letter for the Sent folder.
   * A job that gave up on this letter runs once more. It sends nothing, but plans the next check.
   * Returns false if the send was already finished.
   */
  finishEmailSend(send: EmailSendRef, opts: { requestSaved: boolean; queueCopy?: boolean; now?: Date }): boolean {
    const now = opts.now ?? new Date();
    return this.runInTransaction(() => {
      const { personId, brokerId } = send;
      const open = this.getOpenEmailSend(personId, brokerId, now);
      if (open?.id !== send.id || !open.letter) return false;

      const { kind, message, request, stageUpdate, coveredListingIds } = open.letter;
      this.recordEmailMessage({
        id: open.id,
        personId,
        brokerId,
        direction: "outbound",
        kind,
        referenceId: request.ref,
        createdAt: request.lastUpdatedAt,
        subject: message.subject,
        body: message.text,
        recipient: message.to,
        sender: message.from,
        ...(request.messageId ? { messageId: request.messageId } : {}),
      });
      if (kind === "initial") this.markBrokerListingsSubmitted(personId, brokerId, coveredListingIds);
      if (opts.requestSaved) this.transitionBrokerStage(personId, brokerId, stageUpdate);
      if (opts.queueCopy) {
        this.enqueueJob({
          personId,
          brokerId,
          jobType: "save_sent_copy",
          maxAttempts: 10,
          runAfter: new Date(now.getTime() + SENT_COPY_DELAY_MS).toISOString(),
          payload: { message },
        });
      }
      this.deleteEmailSend(personId, brokerId);
      this.db
        .prepare(
          `UPDATE jobs
              SET status = 'queued', attempts = 0, run_after = ?, last_error_code = NULL, finished_at = NULL, updated_at = ?
            WHERE id = ? AND status = 'failed'`,
        )
        .run(now.toISOString(), now.toISOString(), open.id);
      return true;
    });
  }

  private listActiveListingIds(personId: string, brokerId: string): string[] {
    const rows = this.db
      .prepare("SELECT candidate_id FROM observed_listings WHERE person_id = ? AND broker_id = ? AND status = 'active'")
      .all(personId, brokerId) as Array<{ candidate_id: string }>;
    return rows.map((row) => row.candidate_id);
  }

  private emailSendAad(id: string, personId: string, brokerId: string) {
    return { table: "open_email_sends", rowId: id, personId, brokerId };
  }

  private findEmailSend(id: string): EmailSendRow | undefined {
    return this.db.prepare("SELECT * FROM open_email_sends WHERE id = ?").get(id) as EmailSendRow | undefined;
  }

  private readEmailSend(row: EmailSendRow): StoredEmailSend {
    if (!row.encrypted_payload) return {};
    return decryptEnginePayload<StoredEmailSend>(
      row.encrypted_payload,
      this.key,
      this.emailSendAad(row.id, row.person_id, row.broker_id),
    );
  }

  private insertEmailSend(send: Omit<OpenEmailSend, "letter">, payload?: StoredEmailSend): void {
    this.db
      .prepare(
        `INSERT INTO open_email_sends (id, person_id, broker_id, status, started_at, encrypted_payload)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        send.id,
        send.personId,
        send.brokerId,
        send.status,
        send.startedAt,
        payload
          ? encryptEnginePayload(payload, this.key, this.emailSendAad(send.id, send.personId, send.brokerId))
          : null,
      );
  }

  /** Moves a send to its next status, and replaces the letter or start time if given. */
  private updateEmailSend(
    id: string,
    from: EmailSendStatus,
    to: EmailSendStatus,
    letter?: EmailSendLetter,
    startedAt?: Date,
  ): boolean {
    return this.runInTransaction(() => {
      const row = this.findEmailSend(id);
      if (row?.status !== from) return false;
      const stored = this.readEmailSend(row);
      this.deleteEmailSend(row.person_id, row.broker_id);
      this.insertEmailSend(
        {
          id,
          personId: row.person_id,
          brokerId: row.broker_id,
          status: to,
          startedAt: startedAt?.toISOString() ?? row.started_at,
        },
        // The covered listings are only known at the start, so a later letter keeps them.
        { ...stored, ...(letter ? { letter: { ...stored.letter, ...letter } } : {}) },
      );
      return true;
    });
  }

  private deleteEmailSend(personId: string, brokerId: string): void {
    this.db.prepare("DELETE FROM open_email_sends WHERE person_id = ? AND broker_id = ?").run(personId, brokerId);
  }

  // -------------------------------------------------------------------------
  // 4. DURABLE JOB QUEUE (CRASH-SAFE, DEDUPLICATED, PRIORITY + RUN_AFTER)
  // -------------------------------------------------------------------------

  enqueueJob(input: EnqueueJobInput): EnqueueJobResult {
    const nowIso = new Date().toISOString();
    const status: EngineJobStatus = input.status ?? "queued";
    const runAfter = input.runAfter ?? nowIso;
    const priority = Math.trunc(input.priority ?? 0);
    const maxAttempts = Math.max(1, Math.min(10, Math.trunc(input.maxAttempts ?? 4)));

    return this.runInTransaction(() => {
      // Hash dedupeKey with keyed HMAC so caller-supplied keys can never leak plaintext PII into SQLite/WAL
      const dedupeToken = input.dedupeKey
        ? deriveOpaqueEngineToken(
            this.key,
            "dedupe",
            `${input.personId}:${input.brokerId}:${input.dedupeKey}`,
          )
        : null;
      if (dedupeToken) {
        const existing = this.db
          .prepare(
            `SELECT id, status FROM jobs
              WHERE dedupe_key = ? AND status IN ('queued', 'running', 'awaiting_approval')
              LIMIT 1`,
          )
          .get(dedupeToken) as { id: string; status: EngineJobStatus } | undefined;
        if (existing) {
          return { id: existing.id, status: existing.status, deduplicated: true };
        }
      }

      const id = randomUUID();
      const encrypted = input.payload
        ? encryptEnginePayload(input.payload, this.key, {
            table: "jobs",
            rowId: id,
            personId: input.personId,
            brokerId: input.brokerId,
          })
        : null;

      this.db
        .prepare(
          `INSERT INTO jobs (
             id, person_id, broker_id, job_type, status, priority, attempts, max_attempts,
             run_after, dedupe_key, encrypted_payload, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.personId,
          input.brokerId,
          input.jobType,
          status,
          priority,
          maxAttempts,
          runAfter,
          dedupeToken,
          encrypted,
          nowIso,
          nowIso,
        );

      return { id, status, deduplicated: false };
    });
  }

  claimNextJob(nowIso: string = new Date().toISOString()): EngineJobRecord | null {
    return this.runInTransaction(() => {
      const candidate = this.db
        .prepare(
          `SELECT id FROM jobs
            WHERE status = 'queued' AND run_after <= ?
            ORDER BY priority DESC, run_after ASC, created_at ASC
            LIMIT 1`,
        )
        .get(nowIso) as { id: string } | undefined;
      if (!candidate) return null;

      this.db
        .prepare(
          `UPDATE jobs
              SET status = 'running',
                  attempts = attempts + 1,
                  started_at = ?,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(nowIso, nowIso, candidate.id);

      return this.getJob(candidate.id);
    });
  }

  /** Also deletes the letter of a finished `save_sent_copy` job, because it is no longer needed. */
  completeJob(jobId: string, resultSummaryCode?: string, nowIso: string = new Date().toISOString()): void {
    this.assertOpen();
    this.db
      .prepare(
        `UPDATE jobs
            SET status = 'completed',
                encrypted_payload = CASE job_type WHEN 'save_sent_copy' THEN NULL ELSE encrypted_payload END,
                result_summary_code = ?,
                finished_at = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(sanitizeEngineCode(resultSummaryCode, "OK"), nowIso, nowIso, jobId);
  }

  failJob(
    jobId: string,
    errorCode: string,
    opts: {
      retryable?: boolean;
      now?: Date;
      backoffScheduleMs?: readonly number[];
    } = {},
  ): { status: EngineJobStatus; nextRunAfter?: string } {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const schedule = opts.backoffScheduleMs ?? DEFAULT_BACKOFF_SCHEDULE_MS;
    const safeErrorCode = sanitizeEngineCode(errorCode, "JOB_EXECUTION_ERROR");

    return this.runInTransaction(() => {
      const row = this.db
        .prepare("SELECT status, attempts, max_attempts FROM jobs WHERE id = ?")
        .get(jobId) as { status: EngineJobStatus; attempts: number; max_attempts: number } | undefined;
      if (!row) {
        return { status: "failed" as const };
      }
      // A job that has ended since must not start again because of a late error.
      if (row.status === "cancelled" || row.status === "completed") return { status: row.status };

      if (opts.retryable && row.attempts < row.max_attempts) {
        const delayMs = schedule[Math.min(Math.max(0, row.attempts - 1), schedule.length - 1)] ?? 60_000;
        const nextRunAfter = new Date(now.getTime() + delayMs).toISOString();
        this.db
          .prepare(
            `UPDATE jobs
                SET status = 'queued',
                    run_after = ?,
                    last_error_code = ?,
                    updated_at = ?
              WHERE id = ?`,
          )
          .run(nextRunAfter, safeErrorCode, nowIso, jobId);
        return { status: "queued" as const, nextRunAfter };
      }

      this.db
        .prepare(
          `UPDATE jobs
              SET status = 'failed',
                  last_error_code = ?,
                  finished_at = ?,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(safeErrorCode, nowIso, nowIso, jobId);
      return { status: "failed" as const };
    });
  }

  approveJob(jobId: string, nowIso: string = new Date().toISOString()): boolean {
    this.assertOpen();
    const res = this.db
      .prepare(
        `UPDATE jobs
            SET status = 'queued', run_after = ?, updated_at = ?
          WHERE id = ? AND status = 'awaiting_approval'`,
      )
      .run(nowIso, nowIso, jobId);
    return Number(res.changes) > 0;
  }

  approveAllPendingJobs(personId?: string, nowIso: string = new Date().toISOString()): number {
    this.assertOpen();
    const res = personId
      ? this.db
          .prepare(
            `UPDATE jobs
                SET status = 'queued', run_after = ?, updated_at = ?
              WHERE person_id = ? AND status = 'awaiting_approval'`,
          )
          .run(nowIso, nowIso, personId)
      : this.db
          .prepare(
            `UPDATE jobs
                SET status = 'queued', run_after = ?, updated_at = ?
              WHERE status = 'awaiting_approval'`,
          )
          .run(nowIso, nowIso);
    return Number(res.changes);
  }

  cancelJob(jobId: string, nowIso: string = new Date().toISOString()): boolean {
    this.assertOpen();
    const res = this.db
      .prepare(
        `UPDATE jobs
            SET status = 'cancelled', finished_at = ?, updated_at = ?
          WHERE id = ? AND status IN ('queued', 'awaiting_approval', 'failed')`,
      )
      .run(nowIso, nowIso, jobId);
    return Number(res.changes) > 0;
  }

  /** Starts a stopped job again, except one whose unconfirmed letter the user already dealt with. */
  retryJob(jobId: string, nowIso: string = new Date().toISOString()): boolean {
    this.assertOpen();
    const res = this.db
      .prepare(
        `UPDATE jobs
            SET status = 'queued', attempts = 0, run_after = ?, last_error_code = NULL, finished_at = NULL, updated_at = ?
          WHERE id = ? AND status IN ('failed', 'cancelled') AND last_error_code IS NOT ?`,
      )
      .run(nowIso, nowIso, jobId, SEND_SUPERSEDED);
    return Number(res.changes) > 0;
  }

  /**
   * Crash recovery called on startup: any job left in `running` from a prior
   * process crash returns to `queued` (or `failed` if it exhausted attempts).
   */
  recoverOrphanedJobs(nowIso: string = new Date().toISOString()): number {
    return this.runInTransaction(() => {
      const requeued = this.db
        .prepare(
          `UPDATE jobs
              SET status = 'queued', last_error_code = 'RECOVERED_AFTER_RESTART', updated_at = ?
            WHERE status = 'running' AND attempts < max_attempts`,
        )
        .run(nowIso);
      const exhausted = this.db
        .prepare(
          `UPDATE jobs
              SET status = 'failed', last_error_code = 'EXHAUSTED_AFTER_RESTART', finished_at = ?, updated_at = ?
            WHERE status = 'running' AND attempts >= max_attempts`,
        )
        .run(nowIso, nowIso);
      return Number(requeued.changes) + Number(exhausted.changes);
    });
  }

  getJob(jobId: string): EngineJobRecord | null {
    this.assertOpen();
    const row = this.db
      .prepare(
        `SELECT id, person_id, broker_id, job_type, status, priority, attempts, max_attempts,
                run_after, started_at, finished_at, dedupe_key, last_error_code, result_summary_code,
                encrypted_payload, created_at, updated_at
           FROM jobs WHERE id = ?`,
      )
      .get(jobId) as
      | {
          id: string;
          person_id: string;
          broker_id: string;
          job_type: EngineJobType;
          status: EngineJobStatus;
          priority: number;
          attempts: number;
          max_attempts: number;
          run_after: string;
          started_at: string | null;
          finished_at: string | null;
          dedupe_key: string | null;
          last_error_code: string | null;
          result_summary_code: string | null;
          encrypted_payload: Uint8Array | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;
    const summary = this.rowToJobSummary(row);
    const payload = row.encrypted_payload
      ? decryptEnginePayload<Record<string, unknown>>(row.encrypted_payload, this.key, {
          table: "jobs",
          rowId: row.id,
          personId: row.person_id,
          brokerId: row.broker_id,
        })
      : undefined;
    return {
      ...summary,
      ...(payload ? { payload } : {}),
    };
  }

  /**
   * Lists zero-PII job summaries (never decrypts payload — safe for API & UI queue panel).
   */
  listJobs(opts: {
    personId?: string;
    brokerId?: string;
    status?: EngineJobStatus | "active";
    limit?: number;
  } = {}): EngineJobSummary[] {
    this.assertOpen();
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.personId) {
      clauses.push("person_id = ?");
      params.push(opts.personId);
    }
    if (opts.brokerId) {
      clauses.push("broker_id = ?");
      params.push(opts.brokerId);
    }
    if (opts.status === "active") {
      clauses.push("status IN ('queued', 'running', 'awaiting_approval')");
    } else if (opts.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 100)));
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT id, person_id, broker_id, job_type, status, priority, attempts, max_attempts,
                run_after, started_at, finished_at, dedupe_key, last_error_code, result_summary_code,
                created_at, updated_at
           FROM jobs
           ${where}
          ORDER BY
            CASE status WHEN 'running' THEN 0 WHEN 'awaiting_approval' THEN 1 WHEN 'queued' THEN 2 WHEN 'failed' THEN 3 ELSE 4 END ASC,
            priority DESC,
            updated_at DESC
          LIMIT ?`,
      )
      .all(...params) as Array<{
      id: string;
      person_id: string;
      broker_id: string;
      job_type: EngineJobType;
      status: EngineJobStatus;
      priority: number;
      attempts: number;
      max_attempts: number;
      run_after: string;
      started_at: string | null;
      finished_at: string | null;
      dedupe_key: string | null;
      last_error_code: string | null;
      result_summary_code: string | null;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((row) => this.rowToJobSummary(row));
  }

  getQueueStats(nowIso: string = new Date().toISOString()): QueueStats {
    this.assertOpen();
    const since24h = new Date(Date.parse(nowIso) - DAY_MS).toISOString();
    const row = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
           SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
           SUM(CASE WHEN status = 'awaiting_approval' THEN 1 ELSE 0 END) AS awaiting_approval,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN status = 'completed' AND finished_at >= ? THEN 1 ELSE 0 END) AS completed_24h,
           MIN(CASE WHEN status = 'queued' THEN run_after ELSE NULL END) AS next_run_after
         FROM jobs`,
      )
      .get(since24h) as {
      queued: number | null;
      running: number | null;
      awaiting_approval: number | null;
      failed: number | null;
      completed_24h: number | null;
      next_run_after: string | null;
    };

    return {
      queued: row.queued ?? 0,
      running: row.running ?? 0,
      awaitingApproval: row.awaiting_approval ?? 0,
      failed: row.failed ?? 0,
      completed24h: row.completed_24h ?? 0,
      ...(row.next_run_after ? { nextRunAfter: row.next_run_after } : {}),
    };
  }

  private rowToJobSummary(row: {
    id: string;
    person_id: string;
    broker_id: string;
    job_type: EngineJobType;
    status: EngineJobStatus;
    priority: number;
    attempts: number;
    max_attempts: number;
    run_after: string;
    started_at: string | null;
    finished_at: string | null;
    dedupe_key: string | null;
    last_error_code: string | null;
    result_summary_code: string | null;
    created_at: string;
    updated_at: string;
  }): EngineJobSummary {
    return {
      id: row.id,
      personId: row.person_id,
      brokerId: row.broker_id,
      jobType: row.job_type,
      status: row.status,
      priority: row.priority,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      runAfter: row.run_after,
      ...(row.started_at ? { startedAt: row.started_at } : {}),
      ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
      ...(row.dedupe_key ? { dedupeKey: row.dedupe_key } : {}),
      ...(row.last_error_code ? { lastErrorCode: row.last_error_code } : {}),
      ...(row.result_summary_code ? { resultSummaryCode: row.result_summary_code } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
