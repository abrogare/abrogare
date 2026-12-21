---
id: "021"
title: "Persistent Match Review Queue and Web UI Declutter"
status: implemented
lane: full
created: "2026-12-19"
updated: "2026-12-19"
pr: ""
---

# Spec 021: Persistent Match Review Queue and Web UI Declutter

## Problem & Outcome

- **Problem:** Potential broker match candidates lived only in volatile server RAM (`runJobs = new Map()` in `apps/web/src/server.ts`). Any server/container restart, vault lock, or scheduled/CLI/MCP search wiped candidate records while leaving `brokerRunHistory[brokerId].lastStatus = "dry_run_match_found"` on disk. The Web UI then either hid the Review button or opened a dead-end modal reading *"Run a search first"* with no candidates and no action button. Even when candidates existed, the review modal buried them below request transparency telemetry, and the Web UI cluttered the primary workflow with a 5-row expanded engine status rail, a stale *"Check All 11"* button, oversized radio mode cards, and KPI tiles above the Action Queue.
- **Outcome:** Bounded candidate snapshots (`pendingMatches`, max 25 per broker) persist inside the AES-256-GCM encrypted household vault across restarts, vault locks, and scheduled runs; stay strictly out of plaintext JSONL audit logs and MCP tools; re-score automatically on dismissal/restore; and power an action-first Dashboard and candidate-first Review Modal in a calmer, decluttered Web UI.

## Non-Goals

- Auto-submitting opt-outs during scheduled runs or without explicit confirmation.
- Exposing candidate PII, names, addresses, phones, or emails over MCP tools or in plaintext JSONL logs.
- Changing broker adapter search logic or match-scoring weights (`MATCH_CONFIDENCE_THRESHOLD` remains `0.60`).

## Invariants Checked

- [x] Privacy-minimization gate preserved (`MATCH_CONFIDENCE_THRESHOLD` unchanged; dismissed candidates fail closed on email draft/send)
- [x] Zero PII or secrets in tracked repo files, plaintext `.runs.jsonl`, error messages, or MCP tool responses
- [x] Layering preserved (`apps/web` imports only `@abrogare/core`)
- [x] Zero new runtime or dev dependencies added (`package-lock.json` unchanged)

## Acceptance Criteria

- **AC-1:** WHEN a manual or scheduled dry-run search returns candidate listings (`dry_run_match_found`), THE SYSTEM SHALL persist a bounded `pendingMatches` snapshot (capped at 25 candidates with length-bounded fields) inside `brokerRunHistory[brokerId]` in the encrypted household vault, and SHALL clear `pendingMatches` when a broker transitions to `no_match_found` or `submitted`.
- **AC-2:** WHEN a user dismisses ("Not me") or restores a candidate via `dismissCandidate` or `restoreDismissedCandidate`, THE SYSTEM SHALL re-score the broker's persisted `pendingMatches` snapshot atomically and update `brokerRunHistory[brokerId].lastStatus` between `dry_run_match_found` and `no_match_found` so dashboard queues remain truthful.
- **AC-3:** WHILE `pendingMatches` snapshots exist in the encrypted household vault, THE SYSTEM SHALL NOT emit any candidate PII into plaintext `.runs.jsonl` audit logs or any MCP tool response.
- **AC-4:** WHEN the Web server starts with an empty in-memory `runJobs` map while `pendingMatches` exist in the unlocked encrypted vault, THE SYSTEM SHALL hydrate candidate listings via `GET /api/people/:id/runs`, expose `pendingMatchCount` on `GET /api/people/:id/dashboard`, and allow drafting/sending removal emails and dismissing candidates directly against re-scored vault snapshots.
- **AC-5:** WHEN the user opens the Review Modal for a broker with pending matches, THE SYSTEM SHALL present candidate listings first (before takedown details and collapsible request transparency), SHALL always render a Review button for brokers with `dry_run_match_found` or active `pendingMatchCount > 0`, and SHALL offer an inline **Re-Scan Broker Now** action when a legacy match lacks a stored snapshot.
- **AC-6:** WHEN the Web UI renders, THE SYSTEM SHALL place the Action Queue above the KPI summary tiles on Dashboard, SHALL collapse Engine & Solver Status and Broker Coverage details by default, and SHALL remove the stale `#run-all-11-button` ("Check All 11") control.

## Verification

- **AC-1:** `packages/core/src/brokers/pending-matches.test.ts`
- **AC-2:** `packages/core/src/brokers/pending-matches.test.ts`
- **AC-3:** `packages/core/src/brokers/pending-matches.test.ts`
- **AC-4:** `apps/web/src/runs-routes.test.ts`
- **AC-5:** `apps/web/src/ui-e2e.test.ts`
- **AC-6:** `apps/web/src/ui-e2e.test.ts`
