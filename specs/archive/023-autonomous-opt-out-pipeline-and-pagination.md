---
id: "023"
title: "Autonomous End-to-End Removal Pipeline, Smart Channel Router, SLA Engine, and Multi-Page Pagination"
status: implemented
lane: full
created: "2026-12-19"
updated: "2026-12-19"
pr: ""
---

# Spec 023: Autonomous End-to-End Removal Pipeline, Smart Channel Router, SLA Engine, and Multi-Page Pagination

## Problem & Outcome

- **Problem:** With Spec 022's encrypted SQLite operational engine and durable job queue in place, four product-level gaps still separate Abrogare from a complete autonomous removal product:
  1. **Single-page scraping misses listings** on common names where brokers paginate across 2–5+ result pages.
  2. **No automatic web-to-email failover:** `DurableJobRunner` only handles `search_broker`; automated web opt-outs do not execute in the queue, and blocked/failed web opt-outs do not fall back to statutory compliance emails automatically.
  3. **No autonomous email SLA, confirmation-link, or re-search verification loop:** IMAP reply syncing, confirmation-link verification, Day 15 / Day 30–45 SLA follow-ups, and post-removal re-search verification (`verified_gone` vs. `reappeared`) still require manual clicks.
  4. **No unified pre-flight channel & minimal-PII disclosure plan** showing which channel (`web_opt_out`, `email_opt_out`, `manual_guided`) and exact minimal fields each broker requires before execution.
- **Outcome:** All 8 core product workflows run end-to-end through the encrypted SQLite `DurableJobRunner` with strict minimal-PII disclosure, SSRF-hardened confirmation-link validation, multi-page listing harvesting, automatic Web → Email failover, autonomous IMAP + SLA follow-ups, automated re-search verification, and one-click dashboard orchestration (`Auto-Protect`).

## Non-Goals

- Adding paid third-party CAPTCHA solving services or cloud SaaS relays (local self-hosted solvers and local SMTP/IMAP only).
- Volunteering unobserved vault PII (DOB, phone, street, relatives) to any broker that does not already display that identifier.
- Bypassing `runRemoval()`'s anti-enrichment gate or automatically sending emails without the default `require_approval` safety gate unless the user explicitly opts into `mode: "autonomous"`.
- Adding any new runtime npm dependencies.

## Invariants Checked

- [x] Anti-enrichment choke-point preserved: every web removal routes through `runRemoval()` and every Tier A email removal fails closed without a confirmed observed listing
- [x] Strict minimal-PII disclosure: `buildMinimizedRemovalProfile()` withholds unobserved DOB, phones, relatives, former names, and unexposed addresses
- [x] SSRF & phishing barrier: pagination follows same-origin HTTPS links only with cycle detection and page/candidate caps; `validateBrokerConfirmationUrl()` enforces HTTPS, rejects credentials and IP/loopback/private hosts, and restricts targets to broker registrable domains or allowlisted privacy portals
- [x] Zero plaintext PII in SQLite, `.runs.jsonl`, API plans, or error codes (AES-256-GCM + row AAD + 128-bit HMAC lookup tokens + strict enum error codes)
- [x] DISA ASD STIG V6R5 route hardening on all new endpoints (`401` auth, `423` locked, `403` CSRF Origin/Sec-Fetch-Site, `413` pre-parse body cap, `Cache-Control: no-store`)

## Acceptance Criteria

- **AC-1:** WHEN a broker search returns paginated HTML results across multiple pages, THE SYSTEM SHALL extract same-origin HTTPS next-page links (`rel="next"`, `.pagination`, `Next`) via `packages/core/src/brokers/pagination.ts` and collect deduplicated candidates across pages `1..maxPages` (default `5`, bounded `1..10`) with cycle detection, non-fatal degradation on later-page blocks, and hard rejection of cross-origin, non-HTTPS, or credential-bearing links across declarative Tier A adapters and bespoke adapters (`usphonebook`, `thatsthem`, `searchpeoplefree`).
- **AC-2:** WHEN planning or executing a broker removal, THE SYSTEM SHALL route via `selectRemovalChannel()` to `web_opt_out` first when automated (or local-solver CAPTCHA) web removal is supported, fall back to `email_opt_out` when a verified `complianceEmail` exists, and return `manual_guided` otherwise, while disclosing ONLY required/observed fields plus a reply contact email via `buildMinimizedRemovalProfile()`.
- **AC-3:** WHEN `DurableJobRunner` executes all 8 `EngineJobType` handlers (`search_broker`, `web_opt_out`, `email_opt_out`, `email_follow_up`, `imap_sync`, `confirm_link`, `verify_removal`, `health_probe`) via `createAutonomousJobHandlers()`, THE SYSTEM SHALL route web opt-outs through `runRemoval()` and, whenever a `web_opt_out` returns `requires_manual_verification` or fails on a broker with a `complianceEmail`, automatically enqueue an `email_opt_out` fallback job and log a non-PII `WEB_TO_EMAIL_FALLBACK` lifecycle event.
- **AC-4:** WHEN `evaluateSlaAndVerificationJobs()` runs, THE SYSTEM SHALL idempotently enqueue deduplicated `email_follow_up` (`follow_up_1` at ≥15 days no reply; `final_notice` once `slaDueAt` expires), `verify_removal` (+14 days post-submission or when `nextCheckAt <= now`), and `imap_sync` (when IMAP is configured and requests are pending), while `validateBrokerConfirmationUrl()` rejects all non-HTTPS, credential-bearing, IP-literal, loopback/private-network, and untrusted-host confirmation URLs at both enqueue and execution time.
- **AC-5:** WHEN a `verify_removal` job completes, THE SYSTEM SHALL transition the broker lifecycle to `verified_gone` with a recurring re-check schedule if zero active high-confidence matches remain, or transition to `reappeared`, increment `reappearedCount`, and enqueue re-removal respecting the configured approval policy if a previously removed listing returns.
- **AC-6:** WHEN authenticated clients call `GET /api/people/:id/pipeline/plan`, `POST /api/people/:id/pipeline/run`, or `POST /api/engine/sla/sweep` (including from the Web UI Queue modal's `Run Auto-Protect` and `Sweep SLAs` controls), THE SYSTEM SHALL enforce STIG auth/lock/CSRF/body-size controls, expose zero vault PII in plans, queue deduplicated durable pipeline jobs honoring the default `require_approval` gate, and render cleanly with zero page errors.

## Verification

- **AC-1:** `packages/core/src/brokers/pagination.test.ts`
- **AC-2:** `packages/core/src/engine-db/pipeline.test.ts`
- **AC-3:** `packages/core/src/engine-db/pipeline.test.ts`
- **AC-4:** `packages/core/src/engine-db/pipeline.test.ts`
- **AC-5:** `packages/core/src/engine-db/pipeline.test.ts`
- **AC-6:** `apps/web/src/pipeline-routes.test.ts`
