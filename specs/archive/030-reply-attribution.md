---
id: "030"
title: "Apply a broker reply only to the request it is about"
status: implemented # draft | approved | implemented | superseded
lane: full
created: "2026-12-24"
updated: "2026-12-24"
pr: ""
---

# Bug Spec 030: Apply a broker reply only to the request it is about

## Problem & Outcome

- **Problem:** A broker's reply about one removal request can be counted for
  another member's request, or for another broker's. A wrong "your data is
  deleted" marks the request done, so Abrogare stops checking it for replies (#173).
- **Outcome:** A reply updates only the request it is about. If that is unclear,
  no request changes and the user is asked to choose.

## Reproduction & Root Cause

- **Fixture reproduction:** One reply quotes `req-aaaaaaaa` and says the data was
  deleted. Syncing another member's request to the same broker marks it
  `done_claimed`. With the `none` alias setting, so does another broker's request.
- **Root cause (class of bug):** `matchReplyToRequest` sees one request at a time
  and accepts any one of four signals. The reply address and the broker's domain
  are shared between requests. All four sync callers inherit this: the background
  worker, the in-app scheduler, the `email-sync` route, and the MCP reply sync.
- **Why existing tests missed it:** Every reply test used one request, and fake
  fetchers skip the matcher, which only ran inside the real IMAP fetch.

## Definitions

- **Known request:** any email request on record in the household, open or done.
- **Names a request:** the reply quotes its reference (subject, text,
  `In-Reply-To`, or `References`) or answers its last sent `Message-ID`.
- **Fits a request:** the reply was sent while the request was open (one day of
  clock tolerance each way), and it came to that request's broker-specific
  address or from its broker's domain. If both signals find requests, only
  requests with both fit; if none has both, all of them are possible.
- **Broker-specific address:** a reply alias that carries the broker's tag. The
  plain mailbox address (alias setting `none`) is not evidence, because
  every message in the mailbox has it.

## Non-Goals

- Repairing requests that were wrongly marked done before this fix.
- Changing how replies are classified, or the order replies are processed in.
- Matching a reply to a request that was replaced before any sync saw the reply.
- Changing when follow-up emails are sent. This fix sends no email.
- Several devices handling replies for the same vault. Vault sync keeps working, and
  AC-10 covers the simple conflict. Beyond that, a reply's change can be lost, or stay
  on the wrong request, when two devices handle replies before they sync.

## Invariants Checked

- [x] Privacy-minimization gate and fail-closed defaults preserved
- [x] Zero real PII or secrets in repo, logs, error URLs, or CLI argv
- [x] Layering and auth/TLS/Origin boundaries preserved

## Acceptance Criteria

- **AC-1:** WHEN a reply names exactly one known request, THE SYSTEM SHALL apply
  it to that request only, and SHALL NOT change any other request. Different
  emails that share a `Message-ID` SHALL count as separate replies when their
  sender, date, subject, thread headers, or quoted references differ. A full
  mailbox search SHALL NOT hide a reply that another search finds.
- **AC-2:** WHEN a reply names no request, quotes no unknown Abrogare reference,
  and fits exactly one request, THE SYSTEM SHALL apply it to that request.
- **AC-3:** IF a reply names several known requests, fits several, or quotes an
  unknown Abrogare reference while fitting at least one, THEN THE SYSTEM SHALL NOT
  change any request and SHALL save one pending question for the user.
  No question is needed when every possible request is already done.
- **AC-4:** THE SYSTEM SHALL NOT treat the shared mailbox address as evidence, and
  SHALL compare whole addresses and domains. IF the broker's address is at a shared
  mail provider, THEN only that exact sender address SHALL count. Names and comments
  in an address header SHALL NOT count.
- **AC-5:** WHEN a reply was already applied to, assigned to, or left pending for
  a request, THE SYSTEM SHALL NOT later apply it to a different request because
  the first one closed, was replaced, or was removed. The record SHALL be kept for
  as long as a mailbox check can still find the email. The request and the record
  SHALL be saved in one vault write, and SHALL NOT be saved if the request or the
  record changed since the mailbox check started. IF another request was sent,
  replaced, reopened, or closed in that time, or its broker's address changed, THEN
  only the user's own answer SHALL be saved, and the next mailbox check SHALL decide
  again. A confirmation link SHALL be opened automatically only after its reply is
  saved, because it may work only once. The result of opening a link, also by hand,
  SHALL be added to the request as it is then, and SHALL NOT replace a newer reply or
  an earlier confirmation. IF a request has a saved link, THEN only that link SHALL be
  opened by hand. A reply to a replaced request SHALL NOT change the stage of the new
  one, and opening a link SHALL NOT block other changes to the vault. WHEN the background
  worker saves a reply, it SHALL queue the next step before it checks another mailbox.
- **AC-6:** The background worker, in-app scheduler, `email-sync` route, and MCP
  reply sync SHALL all use this rule with every known request in the household,
  including changes saved earlier in the same pass, and the sync function SHALL
  NOT compile without that list.
- **AC-7:** WHEN a question is pending, THE SYSTEM SHALL show it once under Needs
  You with the possible requests and "None of these", without suggesting one. Choosing a request SHALL
  apply the reply to it only. IF the email can no longer be found, the save fails, or the request
  was replaced, THEN no request SHALL change and the question SHALL stay. The Dashboard
  SHALL say an answer was saved only if the server confirms it.
- **AC-8:** IF the chosen request is already done or has a newer reply, THEN THE
  SYSTEM SHALL record the choice without changing the request's state. This holds
  even when the newer email is no longer in the mailbox. A newer email SHALL NOT
  hide an older reply found in the same check, or chosen by the user, if it only
  acknowledges the request or is unclear, and has no safe confirmation link.
- **AC-9:** Reply records SHALL hold only a one-way message id, internal request
  ids, the sender's domain, dates, and the request's earlier state and refusal
  count, all inside the encrypted vault. MCP output SHALL expose only a count.
- **AC-10:** WHEN two devices sync, THE SYSTEM SHALL keep an answer together with
  the request change it made. IF the devices gave one reply to different requests,
  THEN the user SHALL be asked again, and each change SHALL be undone unless that
  request changed again afterwards. An undone answer SHALL stay undone when an
  outdated device syncs later.

## Failure Boundaries

- IMAP failure or a vault save failure: no question is marked answered.
- A mail server that refuses the thread search: the other searches still count.
  Any other refused search, or a lost connection, fails the whole check.
- A missing or invalid `Date` header: every request the reply fits is possible.
- A missing `Message-ID`: the text takes its place in the one-way id.

## Decisions (safest option taken)

- A reply that quotes several references is a question, even if the subject names one.
- A done request still competes for replies dated before it closed. Otherwise the
  same message would fall to the next open request.
- A question is hidden once all its requests were replaced. The email is older than
  the new requests, so no answer could change anything. Its record still stops the
  reply from being applied to a new request.
- A reference counts whoever sent the email, because brokers reply through outside
  help desks. The reference is random and is only sent to the broker.
- The one-way id covers the `Message-ID`, sender, date, subject, thread headers,
  and quoted references. The rest of the text is left out, because a later change
  to how text is extracted would make handled replies look new. Two emails that
  differ only in their text therefore count as one.
- Requests from before reply records only have the last reply's `Message-ID`. If a
  broker uses that id again before the first new record, the second email counts as
  handled. The other choice could count one refusal twice after an upgrade.
- Opening a confirmation link keeps the request's date. Device sync uses that date
  to pick the newer copy and to find the reply to undo.
- Once the handled emails are gone from the mailbox, only dates show what is newer.
  A reply first seen then counts as new if it has no date, and as old if its date is
  earlier than the last handled reply. A broker's wrong date can therefore hide a reply.
- Sync keeps one whole copy of a request. A reply that only changed the other copy
  still counts as handled, so its change is lost. Applying it again was tried and
  removed: it could overwrite a final notice the user had already sent.
- Decisions about a reply are kept, never overwritten. A replaced or conflicting one
  is marked as such, so a device that syncs late cannot bring it back.
- Undoing an answer also clears the ticket number and confirmation link on that copy
  of the request. The other device's untouched copy wins, so they only stay lost if
  it had not yet synced the earlier reply that set them. Keeping them in the reply
  record would let a confirmation link outlive a removed member.
- With alias setting `none`, a reply from an unknown domain with no reference is
  ignored. Asking would raise a question for every email in the user's inbox.

## Open Questions

- None.

## Verification

| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `packages/core/src/email/reply-attribution.test.ts` | Issue table replayed through the real sync and classifier |
| AC-1 | `packages/core/src/email/reply-attribution.test.ts` | Random replies and checks, compared with a mailbox that holds only one person's replies |
| AC-1 | `packages/core/src/email/imap-transport.test.ts` | Thread search against a local IMAP server, also when it is refused or another search is full |
| AC-2 | `packages/core/src/email/reply-attribution.test.ts` | One-request and several-request pair |
| AC-3 | `packages/core/src/email/reply-attribution.test.ts` | Every request compared before and after |
| AC-4 | `packages/core/src/email/reply-attribution.test.ts` | Look-alike domain and address cases |
| AC-5 | `packages/core/src/email/reply-attribution.test.ts` | Second sync after the first request closes, is replaced, or is removed |
| AC-5 | `packages/core/src/email/reply-sync-callers.test.ts` | Vault writes counted, and refused outside the lock. Saved request read back while its link is open |
| AC-5 | `apps/web/src/reply-attribution-routes.test.ts` | Answer saved while the worker is fetching, and a request sent while the route is fetching, also with a one-time link. Reply saved by the worker while a link is opened by hand. Status changed or request replaced while a link is open. Mailbox check that fails after the worker saved a reply |
| AC-6 | `apps/web/src/reply-attribution-routes.test.ts` | Same two-member vault through the worker and the route |
| AC-6 | `packages/core/src/email/reply-sync-callers.test.ts` | Same two-member vault through the scheduler and MCP |
| AC-7 | `apps/web/src/reply-attribution-routes.test.ts` | Vault read back after each choice, failed save, and overlapping save |
| AC-7 | `packages/core/src/email/imap-transport.test.ts` | Chosen email behind 39 newer ones on a local IMAP server |
| AC-7 | `apps/web/src/ui-e2e.test.ts` | Real Chromium at three widths, then the vault read back |
| AC-8 | `packages/core/src/email/reply-attribution.test.ts` | Older reply chosen after a newer one. Acknowledgement or unclear email newer than a deletion notice |
| AC-9 | `apps/web/src/reply-attribution-routes.test.ts` | Saved record searched for reply text and addresses |
| AC-9 | `packages/core/src/email/reply-sync-callers.test.ts` | Exact MCP output compared |
| AC-10 | `packages/core/src/email/reply-attribution.test.ts` | Real vault merge of two and three devices, in every order and repeated |
| AC-10 | `apps/web/src/reply-attribution-routes.test.ts` | Link opened through the real route, then merged with a second device in both orders |
