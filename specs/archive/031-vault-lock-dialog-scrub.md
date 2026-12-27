---
id: "031"
title: "Close and clear PII-bearing dialogs when the vault locks"
status: implemented # draft | approved | implemented | superseded
lane: full
created: "2026-12-22"
updated: "2026-12-27"
pr: ""
---

# Bug Spec 031: Close and Clear PII-Bearing Dialogs When the Vault Locks

> Issue #149 (MEDIUM, privacy, CWE-200). Lane 2: privacy boundary across
> `apps/web/src/server.ts`, `apps/web/public/app.js`, and
> `apps/web/public/directory.js`.

## Problem & Outcome

- **Problem:** After the vault locks, household PII can stay on screen for
  anyone at the already-open browser. Idle expiry is never noticed by an idle
  tab. The person editor and the named deletion confirmation sit outside
  `#app-shell`, and no lock path closes them. A Directory email dialog that was
  still waiting for data when the vault locked opens on top of the lock screen.
- **Outcome:** Manual lock, a detected remote lock, and idle expiry all run one
  client cleanup path. It hides every modal dialog, clears the PII and secrets
  each one holds, and discards responses that arrive after the lock. An idle
  tab detects expiry by itself, with no user action.

## Reproduction & Root Cause

- **Reproduction (synthetic vault):** unlock, open **Edit** on a member, then
  leave the tab past the idle timeout. The editor still shows name, emails,
  phones, and addresses. Reproduced in Chromium on 2026-12-25 for idle expiry, a
  lock from another tab, and a session replaced by another browser.
- **Already fixed:** the issue's late-draft refill. #154 merged after the issue
  was filed and made the draft handler drop a response once its dialog is
  closed. AC-5 keeps a browser test on it.
- **Also found:** when another browser unlocks the vault, this tab's requests
  get 401 while the status endpoint still says "unlocked". The tab then
  refreshed, got another 401, and repeated, with the dialog still open.
- **Root cause (class of bug):** lock cleanup is duplicated (the Lock button
  handler and the `refreshUnlockStatus()` locked branch) and lists dialogs by
  hand. Dialogs outside the shell are missed (person editor, confirmation,
  engine queue), and others are hidden but not cleared (review title, subtitle,
  and body; settings mail identity fields; MCP snippets that can carry the
  bearer token). Lock detection only reacts to the next 401/423. Responses
  carry no lock epoch. Directory's `loadEpoch` also advances on every list
  reload, so it can't serve as a reset epoch. Some paths would also miss a guard
  placed only in `api()`: proof images use a raw `fetch`, and two dialogs open
  after an `await` (review from **Needs You**, Directory email).
- **Why existing tests missed it:** the only lock regression
  (`catalog-routes.test.ts`) asserts source strings. No browser test locks
  with a dialog open, idles past expiry, or delays a response.

## Non-Goals

- Server push (SSE/WebSocket) of lock events.
- Changes to idle-timeout policy, defaults, or Spec 009 background-scheduler
  behavior on idle lock.
- Keeping unsaved dialog drafts across a lock. They are discarded (fail-closed).
- Reconciling the server's passphrase-session timer with `lastActivityAt`.
  AC-2's 60-second cap bounds it.
- Clearing the hidden app-shell views (people grid, dashboards) and the
  in-memory household cache (`cachedPeople`). They are not visible after a lock;
  a follow-up issue tracks them.

## Invariants Checked

- [x] Privacy-minimization gate and fail-closed defaults preserved. Cleanup
      runs on a confirmed lock, or once the known deadline has passed and the
      server can't confirm the session.
- [x] Zero real PII or secrets in repo, logs, error URLs, or CLI argv:
      synthetic canary profile only.
- [x] Layering and auth/TLS/Origin boundaries preserved. `/api/unlock/status`
      stays public and zero-PII, and polling it doesn't extend the idle
      deadline.

## Acceptance Criteria

- **AC-1:** WHEN `GET /api/unlock/status` reports an unlocked session with an
  idle timeout, THE SYSTEM SHALL return `idleRemainingMs`, the server-clock
  milliseconds until expiry (≥ 0). IF the session is locked or the timeout is
  disabled, THEN THE SYSTEM SHALL return `null`. Calling the endpoint SHALL NOT
  extend the deadline. (An active interactive broker run pauses idle expiry, as
  before, so the deadline moves while one is running.) The endpoint SHALL also
  return `sessionActive`: whether the caller's own session cookie is the live
  session.
- **AC-2:** WHILE the tab shows an unlocked session, THE SYSTEM SHALL re-check
  `/api/unlock/status` no later than `idleRemainingMs` + 1 s after each status
  response, and at least every 60 s. It SHALL also re-check when the tab
  becomes visible (`visibilitychange`, `pageshow`). IF a check fails after the
  last known deadline has passed, THEN THE SYSTEM SHALL treat the vault as
  locked. A `200` answer without a boolean `locked` counts as a failed check.
- **AC-3:** WHEN any check or API response shows the vault locked (idle
  expiry, a lock from another tab or client, a session taken over by another
  browser, or 401/423), THE SYSTEM SHALL run the same cleanup as manual Lock,
  with no further user action. WHEN the server confirms a manual Lock, THE
  SYSTEM SHALL show the lock screen without waiting for a status check. IF the
  Lock request itself fails, or its answer doesn't confirm the lock, THEN THE
  SYSTEM SHALL say so, SHALL NOT show the lock screen, and SHALL keep open
  dialogs and their unsaved edits. IF it fails with 401, because another browser
  holds the session, THEN THE SYSTEM SHALL show the lock screen and say that the
  vault was not locked, even when a status check locked the tab first.
- **AC-4:** WHEN cleanup runs, THE SYSTEM SHALL hide every `.modal-backdrop`
  and clear what each dialog holds:
  - person editor: fields, addresses, id, and the `Edit <name>` heading;
  - confirmation: message and pending action;
  - review: title, subtitle, and body;
  - settings: mail username, from address, password, and MCP snippets;
  - engine queue: list;
  - Directory dialogs: as today.

  Afterwards, no synthetic canary SHALL appear in visible page text or in any
  dialog's text or form values.
- **AC-5:** IF a response to a request started before a lock arrives after it,
  THEN THE SYSTEM SHALL reject it as locked and SHALL NOT write its data into
  any dialog. The Directory draft handler SHALL also check a reset epoch that
  only lock cleanup advances, so a list reload does not drop a live draft. A
  dialog whose opener was still waiting when the lock happened SHALL NOT open,
  and a proof image fetched before the lock SHALL NOT be shown after it. A stale
  "unlocked" status answer SHALL NOT bring the app back after a lock. The one
  exception is what the server says about a letter, so it is not sent twice. IF
  the warning that a letter was sent but not saved arrives after the lock, or its
  dialog is still open when the lock closes it, THEN THE SYSTEM SHALL keep it on
  the lock screen until the next unlock. IF the answer that a letter was sent and
  saved arrives while the lock screen is showing, THEN THE SYSTEM SHALL say so
  there. Neither message SHALL contain household data.
- **AC-6:** WHEN the vault is unlocked again after cleanup, THE SYSTEM SHALL
  reopen dialogs empty and fully usable, with no uncaught page errors. A check
  or Lock request that was sent before the lock SHALL NOT lock or sign out the
  new session. Settings SHALL NOT save until the stored values have loaded,
  because cleanup leaves the form on blanks and defaults.

## Boundaries & Failure Modes

- **Clock skew:** `idleRemainingMs` is relative, so client/server skew is
  irrelevant. The client uses its own timer.
- **Hidden tabs:** browsers may delay timers by up to about 1 minute. The
  visibility re-check covers returning to the tab. Residual risk: one stale
  frame can paint before the status response lands.
- **Other activity:** activity in another tab extends the server deadline. This
  tab re-checks and reschedules without a false lock.
- **Idle disabled (`0`):** only the 60-second cap runs (remote-lock detection).
- **Server unreachable before the deadline:** retry at the next check without
  clearing. A check that gets no answer within 10 s counts as failed.
- **Browser confirmation box:** sending a letter asks through `window.confirm`,
  which pauses all page scripts. While it is open, cleanup waits. Residual risk:
  it shows the broker address, reference, and reply alias, but no name or letter
  body.

## Open Questions

None. Scope was approved on 2026-12-25: every modal dialog, late responses, and
parity with manual Lock (`currentPersonId`, `latestResultsByBroker`, and the
Household view reset).

## Plan

1. `server.ts`: add `idleRemainingMs` to both status branches (AC-1).
2. `app.js`:
   - a `lockEpoch` guard in `api()`, the proof-image `fetch`, and the openers
     that wait before showing a dialog (AC-5);
   - one `clearLockedSessionUi()` called by Lock and the locked branch;
   - a sweep of every `.modal-backdrop`, plus per-dialog clear helpers
     (AC-3, AC-4);
   - an idle-check scheduler with visibility and `pageshow` listeners (AC-2).
3. `directory.js`: `state.resetEpoch`, advanced only in `clearAndReset()` and
   checked by the draft handler (AC-5).
4. TDD slices, each RED first:
   1. AC-1 in `security-hardening.test.ts`;
   2. idle expiry with the person editor, and remote lock from a second tab
      with the confirmation open;
   3. held draft response after Lock;
   4. all-dialog sweep with a canary scan, then re-unlock;
   5. sync `docs/SECURITY_BENCHMARKS.md` (V-222389), `docs/SCHEDULING.md`, and
      the unlock, status, and lock rows in `docs/API_REFERENCE.md`.

## Verification

| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `apps/web/src/security-hardening.test.ts` | Injected server clock; status poll leaves the deadline unchanged |
| AC-2 | `apps/web/src/vault-lock-dialogs-e2e.test.ts` | Real Chromium over HTTPS, short real idle timeout, no user input after opening |
| AC-3 | `apps/web/src/vault-lock-dialogs-e2e.test.ts` | Second page locks; first page cleans up on its own |
| AC-4 | `apps/web/src/vault-lock-dialogs-e2e.test.ts` | Every `.modal-backdrop` force-opened, then a canary scan of text and form values |
| AC-5 | `apps/web/src/vault-lock-dialogs-e2e.test.ts` | `page.route` holds a real 200 draft and fulfils it after Lock |
| AC-6 | `apps/web/src/vault-lock-dialogs-e2e.test.ts` | Re-unlock, reopen, and `pageerror` stays empty |
