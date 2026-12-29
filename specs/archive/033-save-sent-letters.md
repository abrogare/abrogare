---
id: "033"
title: "Save sent letters in the mailbox"
status: implemented # draft | approved | implemented | superseded
lane: full
created: "2026-12-28"
updated: "2026-12-28"
pr: ""
---

# Spec 033: Save Sent Letters in the Mailbox

> Builds on spec 032. Lane 2: `packages/core` and `apps/web`, a new job type, and
> the first write to the user's mailbox.

## Problem & Outcome

- **Problem:** Some mail providers do not save letters sent over SMTP, so the
  mailbox can hold a broker's reply but not the letter it answers. When the mail
  server gives no clear answer, Abrogare also has nowhere to check whether the
  letter went out.
- **Outcome:** With IMAP set up, the Sent folder holds one copy of every letter
  that Abrogare sent. An unclear send is settled without the user if the provider
  saved a copy.

## Non-Goals

- Rebuilding the vault from the mailbox. Deadlines, the law used, and the matched
  listing exist only in the vault.
- Letters sent by hand through `mailto:` or Copy.
- Uploading letters that were sent before this change.
- Creating a Sent folder, or letting the user choose one.

## Invariants Checked

- [x] Privacy-minimization gate and fail-closed defaults preserved. The mailbox
      can prove that a letter was sent, never that it was not.
- [x] Zero real PII or secrets in repo, logs, error URLs, or CLI argv. The queued
      copy is encrypted, and is deleted once it is in Sent.
- [x] Layering and auth/TLS/Origin boundaries preserved

## Acceptance Criteria

- **AC-1:** WHEN the mail server accepts a letter and IMAP is set up, THE SYSTEM
  SHALL save one copy of the same message in the Sent folder.
- **AC-2:** IF Sent already has a message with that Message-ID, THEN THE SYSTEM
  SHALL NOT upload another.
- **AC-3:** IF the upload fails, THEN the letter SHALL stay recorded as sent and
  SHALL NOT be sent again. THE SYSTEM SHALL retry a temporary failure.
- **AC-4:** IF an unconfirmed letter is found in Sent, THEN THE SYSTEM SHALL save
  it as sent without user action. IF it is not found or the lookup fails, THEN THE
  SYSTEM SHALL NOT send anything automatically.
- **AC-5:** THE SYSTEM SHALL NOT change the mailbox in any way except `APPEND` to
  the Sent folder.

## Boundaries & Failure Modes

- **Same message:** the date and Message-ID are set before the letter is stored,
  so the copy matches the letter byte for byte, without SMTP dot-stuffing.
- **Queued with the letter:** the upload job is created in the transaction that
  records the letter, so a crash cannot lose it. The job API cannot create one.
- **Timing:** the job waits 1 minute, so that a provider that saves its own copy
  can do so first. A later provider copy gives two copies, which is accepted.
- **Sent folder:** the one that the server marks as `\Sent`, otherwise one named
  `Sent`. A server that can mark folders on request is asked to. If none or several
  match, or the server's folder list has a line that
  cannot be read, nothing is uploaded and the job fails as `NO_SENT_FOLDER`. The
  connection test shows the folder without writing to it.
- **Vault locked during an upload:** the connection is closed at once, and the job
  looks in Sent again after the next unlock. If the whole letter was already handed
  over but is not in Sent yet by then, there are two copies, which is accepted.
- **Retries:** 10 attempts over about 3 days, each looking in Sent first. After
  that the job shows as failed and can be retried by hand.
- **Unclear send:** Sent is checked before a preview (10-second limit), before a
  worker send, and at the start of each reply check (one minute for all letters
  together). No lock is held meanwhile. "Not found" and "lookup failed" are
  separate results, and neither closes the send.
- **Same Message-ID:** servers also find headers that only contain the ID, so the
  header of each result is read and compared exactly.
- **Vault locked or server stopped during a lookup:** the lookup ends at once, and a
  late result changes nothing. If the letter was already found and is being saved, that
  save may still finish. Scheduled checks that the user lets run after an idle lock
  keep looking.
- **Found letter:** the send is marked as accepted before the letter is saved, so
  nothing can replace or dismiss it meanwhile. If the save fails, a later check
  saves it without another lookup.
- **Job behind a found letter:** if it had given up, it runs once more to plan the
  next check, and sends nothing. A job for one listing never sends a letter about
  another one.
- **MCP over stdio:** its reply check does not look in Sent. The web server does that.
- **Mailbox changed before the copy is saved:** the copy goes to the mailbox that is set
  up by then, which is accepted.
- **Marked as sent by the user:** the copy of that letter is uploaded too.
- **No IMAP:** letters are sent as before, without a copy or a lookup.
- **Message-ID changed by the provider:** the letter is not found, so the user
  decides about an unclear send.

## Open Questions

None.

## Plan (Bounded Blast Radius)

- **Files to touch:**
  - `packages/core/src/email/smtp-transport.ts` — message date and plain message
  - `packages/core/src/email/imap-transport.ts` — find Sent, look up, and upload
  - `packages/core/src/engine-db/{types,database,pipeline}.ts` — upload job
  - `apps/web/src/{tracked-email-send,server}.ts` — lookup and job wiring
  - `apps/web/public/{index.html,app.js}` — settings text and connection test
- **Ordered TDD slices:**
  1. Build the same message twice (AC-1)
  2. IMAP folder, lookup, and upload (AC-1, AC-2, AC-5)
  3. Upload job (AC-1, AC-3)
  4. Lookup after an unclear send (AC-4)
  5. Settings and docs

## Verification

| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `packages/core/src/email/imap-transport.test.ts` | Bytes received by a loopback TLS IMAP server |
| AC-1 | `apps/web/src/pipeline-routes.test.ts` | One upload per letter, and the job after a restart |
| AC-2 | `packages/core/src/email/imap-transport.test.ts` | Copy already there, and an upload whose answer was lost |
| AC-3 | `apps/web/src/pipeline-routes.test.ts` | Count of letters after failed uploads |
| AC-4 | `apps/web/src/pipeline-routes.test.ts` | Dropped SMTP answer, with and without a copy in Sent |
| AC-4 | `packages/core/src/email/imap-transport.test.ts` | Loopback server that also finds headers only containing the ID |
| AC-4 | `packages/core/src/engine-db/engine-db.test.ts` | A second database connection that tries to replace a found letter |
| AC-4 | `packages/core/src/engine-db/pipeline.test.ts` | Count of letters after a job's own letter is found |
| AC-5 | `packages/core/src/email/imap-transport.test.ts` | Every command the loopback server received |

Not checked against a real mail provider before merge. A live check with a made-up
letter between two of the maintainer's own mailboxes follows later, with the
maintainer's approval.
