---
id: "036"
title: "Background jobs follow the same rules as manual runs"
status: implemented
lane: full
created: "2026-12-30"
updated: "2027-01-01"
pr: "https://github.com/abrogare/abrogare/pull/196"
---

# Spec 036: Background jobs follow the same rules as manual runs

## Problem & Outcome

- **Problem:** Background jobs treat a failed search as proof of removal, ignore the name-only setting, and contact excluded brokers.
- **Outcome:** Background jobs follow the same rules as manual and scheduled runs.

## Non-Goals

- Changing how searches are scored, or how letters are approved.

## Invariants Checked

- [x] Privacy-minimization gate
- [x] Zero real PII or secrets in repo, logs, error URLs, or CLI argv
- [x] Layering preserved (`apps/*` depend only on `packages/core`)
- [x] Anti-bot vs. paywall-bypass policy preserved
- [x] Auth, TLS, Origin, CSP, and vault-only secret boundaries preserved

## Acceptance Criteria

- **AC-1:** IF a search finds no match and was blocked, failed, stopped, or only partly finished, THEN THE SYSTEM SHALL NOT treat the listing as gone, and SHALL keep the matches that wait for review and the saved status of a request or match. This includes a results page that failed to load, and a search without an address on a site that does not cover the person's state that way.
- **AC-2:** WHEN a background search is inconclusive or cannot start, THE SYSTEM SHALL fail the job with `SEARCH_INCONCLUSIVE`, allow a retry, and keep the broker's stage.
- **AC-3:** Background searches and web opt-outs SHALL follow the name-only and paywall settings as they are when the browser is ready. WHILE name-only search is on, they SHALL NOT use the person's address.
- **AC-4:** IF a broker is excluded when its job runs, THEN THE SYSTEM SHALL fail the job with `BROKER_EXCLUDED` and SHALL NOT contact the broker. The job checks this when it starts, again once the browser is ready, and again just before a letter goes out.
- **AC-5:** WHEN the follow-up sweep runs, THE SYSTEM SHALL skip excluded brokers.

## Boundaries & Failure Modes

- **Pre-conditions:** The vault is unlocked.
- **Post-conditions:** A job that fails for these reasons changes no listing or stage.
- **Failure / undefined cases:**
  - A search or web opt-out that has already started, and a letter that is on its way to the mail server, cannot be stopped by excluding the broker.
  - An email job that finds an earlier letter to the broker first settles that letter, also if the broker is excluded. This only reads the user's own mailbox and sends nothing.
  - FlareSolverr reports every page as loaded, so a failed page that it returns without an error cannot be recognized.

## Open Questions

None.

## Plan (Bounded Blast Radius)

- **Files to touch:** `brokers/search-outcome.ts`, `brokers/engine.ts`, `brokers/detection.ts` and the adapters that use it, `brokers/pending-matches.ts`, `brokers/run-for-person.ts`, `scheduling/run-scheduled.ts`, `builtin-solver.ts`, `verification/removal-verifier.ts`, `logging/run-logger.ts`, `engine-db/worker-browser.ts`, `engine-db/pipeline.ts`, and `apps/web/src/server.ts`.
- **Ordered TDD slices:** AC-1, then AC-2 and AC-3, then AC-4 and AC-5.

## Verification

| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `packages/core/src/brokers/search-outcome.test.ts`, `packages/core/src/brokers/page-status.test.ts`, and the tests of the ThatsThem, InfoTracer, and BeenVerified adapters | Blocked, failed, stopped, and partial results, an HTTP 503 page for every adapter, and a real browser with a local server |
| AC-2 | `packages/core/src/engine-db/worker-browser.test.ts` | Encrypted temp store and a failing broker |
| AC-3 | `packages/core/src/engine-db/worker-browser.test.ts` | The exact profile the broker receives |
| AC-4 | `packages/core/src/engine-db/pipeline.test.ts`, `packages/core/src/engine-db/worker-browser.test.ts`, `apps/web/src/pipeline-routes.test.ts` | Real SQLite queue, encrypted temp store, and a fake mail server |
| AC-5 | `packages/core/src/engine-db/pipeline.test.ts` | Real SQLite queue |
