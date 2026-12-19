---
id: "022"
title: "Encrypted SQLite Operational Engine, Unlimited Listings, and Durable Job Queue"
status: implemented
lane: full
created: "2026-12-19"
updated: "2026-12-19"
pr: ""
---

# Spec 022: Encrypted SQLite Operational Engine, Unlimited Observed Listings, and Durable Job Queue

## Problem & Outcome

- **Problem:** Operational state in Abrogare has been split between a single monolithic rewritten JSON file (`household.json.enc`) and volatile server RAM (`runJobs = new Map()`). To keep the monolithic JSON file and BWS secrets small, Spec 021 capped stored candidates at 25 per broker and truncated observed fields. That drops real listings on common names, prevents re-scoring historical scraped listings when a person updates their profile, loses queued/in-flight jobs on restart, overwrites email history with a single `emailRequest` object, and cannot answer basic progress questions like *"what exact stage is this broker in, how many days has it been waiting, and what jobs are scheduled next?"*
- **Outcome:** Add a zero-dependency embedded SQLite WAL engine (`node:sqlite`, `<storePath>.engine.db`) with **row-level AES-256-GCM + AAD encryption** keyed from the encrypted Household vault. Persist **unlimited** observed broker listings (with `first_seen_at`, `last_seen_at`, `disappeared_at`, `reappeared_count`), a per-broker lifecycle state machine (`stage`, `stage_entered_at`, `sla_due_at`, `daysInStage`, `slaDaysRemaining`), an append-only encrypted event & email timeline, and a crash-recoverable durable job queue (`jobs` table with deduplication, retries, exponential backoff, priority, and `run_after` scheduling).

## Non-Goals

- Adding external infrastructure daemons (no Postgres, Redis, Memcached, or RabbitMQ).
- Adding native C++ npm SQLite addons (uses Node >= 22.13 built-in `node:sqlite` exclusively).
- Storing any plaintext PII in SQLite columns, `.runs.jsonl`, or MCP tool responses.
- Implementing automated web opt-out form submission or autonomous follow-up sending (delivered next in Spec 023 on top of this durable queue).

## Invariants Checked

- [x] Zero plaintext PII on disk in `engine.db` (every PII-bearing payload encrypted with AES-256-GCM + row-bound AAD; raw SQLite bytes contain 0 occurrences of vault PII canaries)
- [x] Zero PII or secrets in plaintext `.runs.jsonl`, error messages, or MCP tool responses
- [x] Vault-lock cryptographic isolation: locking the vault zeroes the in-memory `engineDbKey` buffer and stops background job execution
- [x] Layering preserved (`apps/web` imports only `@abrogare/core`)
- [x] Zero new runtime or dev npm dependencies (`package-lock.json` unchanged)

## Acceptance Criteria

- **AC-1:** WHEN a broker search returns any number of candidates (including >25, e.g., 60+ candidates for a common name), THE SYSTEM SHALL persist **all** candidates in `observed_listings` in `EngineDatabase` with AES-256-GCM + AAD encryption (zero truncation or 25-candidate cap), preserving `first_seen_at`, updating `last_seen_at` on re-observation, marking vanished listings `gone` with `disappeared_at`, and incrementing `reappeared_count` if a previously gone listing returns.
- **AC-2:** WHILE `EngineDatabase` holds encrypted listings, events, email messages, and jobs on disk, THE SYSTEM SHALL store zero plaintext PII in the SQLite file (or WAL/SHM sidecars), SHALL authenticate every encrypted payload with row-bound AAD (`table`, `rowId`, `personId`, `brokerId`) so tampering or cross-row swapping fails closed, and SHALL prevent decryption once the vault is locked and its key buffer is zeroed.
- **AC-3:** WHEN a person's profile identifiers are updated or a candidate is dismissed/restored, THE SYSTEM SHALL re-score **all** persisted `observed_listings` for that person/broker locally against the updated profile and dismissal set without re-scraping, updating `score`, `status`, and `broker_lifecycle` (`active_listing_count` and `stage`) atomically.
- **AC-4:** WHEN jobs are enqueued into the SQLite `jobs` queue (`search_broker`, `web_opt_out`, `email_opt_out`, `email_follow_up`, `imap_sync`, `confirm_link`, `verify_removal`, `health_probe`), THE SYSTEM SHALL deduplicate active jobs by `dedupe_key`, survive process restarts by recovering orphaned `running` jobs, honor `priority` and `run_after` scheduling, apply exponential backoff on retryable errors up to `max_attempts`, and expose zero-PII queue statistics (`queued`, `running`, `awaitingApproval`, `failed`, `completed24h`, `nextRunAfter`).
- **AC-5:** WHEN broker searches, removals, dismissals, email sends, inbound replies, or verifications occur, THE SYSTEM SHALL maintain `broker_lifecycle` (`stage`, `stage_entered_at`, `sla_due_at`, `opt_out_channel`) and append chronological entries to `broker_events` and `email_messages`, exposing `daysInStage`, `slaDaysRemaining`, full timeline history, and unlimited candidates through Web API routes (`GET /api/people/:id/dashboard`, `GET /api/people/:id/runs`, `GET /api/people/:id/brokers/:brokerId/timeline`, `GET /api/engine/queue`, `POST /api/engine/jobs`).
- **AC-6:** WHEN the Web UI renders Brokers & Runs, the Review Modal, and the System Queue panel against a cold-started server with >25 persisted listings and queued jobs in `engine.db`, THE SYSTEM SHALL display stage duration / SLA countdown badges on broker rows, SHALL render all persisted listings without a 25-item cap plus the chronological Broker Timeline inside the Review Modal, and SHALL display live durable job queue metrics and controls with zero page errors.

## Verification

- **AC-1:** `packages/core/src/engine-db/engine-db.test.ts`
- **AC-2:** `packages/core/src/engine-db/engine-db.test.ts`
- **AC-3:** `packages/core/src/engine-db/engine-db.test.ts`
- **AC-4:** `packages/core/src/engine-db/job-runner.test.ts`
- **AC-5:** `apps/web/src/engine-db-routes.test.ts`
- **AC-6:** `apps/web/src/ui-e2e.test.ts`
