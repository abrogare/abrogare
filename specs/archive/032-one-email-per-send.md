---
id: "032"
title: "Send each broker letter at most once"
status: implemented # draft | approved | implemented | superseded
lane: full
created: "2026-12-27"
updated: "2026-12-28"
pr: ""
---

# Bug Spec 032: Send Each Broker Letter at Most Once

> Issues #169, #171, and #174. Lane 2: `packages/core` and `apps/web`, a new
> persisted table, and email that cannot be taken back once it is sent.

## Problem & Outcome

- **Problem:** A broker can get the same letter twice. A confirmation stays valid
  after it is used (#171). A manual send and a background send for the same
  member and broker can run together (#174). A queued follow-up can go out after
  its request was answered or replaced, and then overwrite the newer status
  (#169).
- **Outcome:** One confirmation, or one queued job, sends at most one email. Only
  one send per member and broker is open at a time. An outdated follow-up is
  dropped, and a newer status is never overwritten. If the mail server gives no
  clear answer, only a warned user can send again.

## Reproduction & Root Cause

- **Reproduction (synthetic vault, fake mail server):**
  - Post the same `email-send` body twice: two emails.
  - Hold a background send open and send by hand for the same broker: two emails.
  - Queue a follow-up, mark the request resolved, then run the job: the email
    goes out and the request is open again.
- **Root cause (class of bug):** nothing marks a send as started, and nothing
  rechecks the request after the wait. `referenceId` names the email thread, not
  one send. The worker takes the vault write lock only to save, and saves back
  the request it read before sending. A follow-up job stores only its kind.
- **Also found:** the sweep treats a reminder sent for an old request as a
  reminder for the request that replaced it, so the new one gets none.
- **Why existing tests missed it:** the fake mail server always answers at once,
  and no test sends twice, overlaps two senders, or changes a request while a job
  waits.

## Non-Goals

- Two devices that send for the same vault before they sync.
- Two server processes that save the same vault at the same moment (#170). The later
  save can drop the earlier one, including a sent letter.
- One letter for several listings at a broker, or one request per listing (#187).
- Copies of sent letters in the mailbox, or looking there after an unclear send.
- Letters sent by hand through `mailto:` or Copy.
- Counting unconfirmed sends toward the daily limit.

## Invariants Checked

- [x] Privacy-minimization gate and fail-closed defaults preserved. If the open
      send cannot be recorded, nothing is sent.
- [x] Zero real PII or secrets in repo, logs, error URLs, or CLI argv. The open
      send is encrypted like `email_messages`, and is deleted once it is saved.
- [x] Layering and auth/TLS/Origin boundaries preserved

## Acceptance Criteria

- **AC-1:** One `previewId` SHALL send at most one email, including when two
  requests arrive together. IF `previewId` is missing, outdated, or from another
  member, broker, or kind of letter, THEN THE SYSTEM SHALL send nothing. (#171)
- **AC-2:** WHILE a send is open for a member and broker, THE SYSTEM SHALL refuse
  or postpone another send for them. It SHALL NOT refuse or postpone a send for
  another member or broker, except for the daily limit (AC-9). (#174)
- **AC-3:** IF the mail server accepted the letter but the vault save failed,
  THEN THE SYSTEM SHALL save it later without sending again. (#171)
- **AC-4:** IF the mail server clearly refused the letter, THEN the same preview
  SHALL work again. IF there was no clear answer, THEN the next preview SHALL
  warn before a resend.
- **AC-5:** THE SYSTEM SHALL NOT send a queued follow-up if its request was
  replaced, resolved, or otherwise changed after it was queued. (#169)
- **AC-6:** IF the request changes during a send, THEN THE SYSTEM SHALL keep the
  newer status. (#169)
- **AC-7:** A restarted or retried job SHALL NOT send a letter that was already
  accepted, and SHALL NOT resend one that is unconfirmed, even after the user has
  cleared the warning.
- **AC-8:** "Mark as Sent" SHALL close an unconfirmed send. IF the send is still
  running, THEN THE SYSTEM SHALL refuse it.
- **AC-9:** Letters on their way at the same time SHALL NOT go over the daily limit
  together. Each letter SHALL count for 24 hours from the hand-over on, also if it is
  one of several to the same broker. An unconfirmed letter SHALL NOT count. IF the limit
  is reached, THEN THE SYSTEM SHALL refuse a manual send, and a job SHALL try again later.
- **AC-10:** IF the vault is locked after a letter was sent and saved, THEN the answer
  SHALL say only when it was sent.

## Boundaries & Failure Modes

| Open send | Meaning | Another send |
| --- | --- | --- |
| `claimed` | Preparing the letter, nothing sent | Refused. Ignored after 5 minutes |
| `sending` | Handed to the mail server | Refused. Unconfirmed after 5 minutes, which covers a crash |
| `accepted` | Server said yes, vault not saved yet | Saved first, without sending |
| `unconfirmed` | No clear answer | Only a warned user can send again |

- **Slow mail server:** a send ends itself after 2 minutes, even if the server keeps
  the connection busy. The 5 minutes of `sending` start when the letter is handed over,
  so Abrogare is no longer sending the first letter when a warned user may send again.
  The mail server may still deliver a letter it already received, so the warning says
  that both can arrive.
- **Slow start:** a claim that is 5 minutes old can no longer send, because others
  already ignore it. Nothing is sent. The user can try again, and a job does so itself.
  A job that restarts gets a new claim, and its paused older run cannot use that one.
- **New listings:** a first letter names one listing, but closes every listing at that
  broker that was known when it was handed over, as before this change (#187). A
  listing found while the letter is being sent stays open for its own letter.
- **Clear refusal:** any 4xx or 5xx answer, or a failure before the letter was
  handed over. Nothing was sent.
- **No clear answer:** the connection was lost after the letter was handed over,
  or the error is unknown.
- **Request changed during the send:** same reference: only the new Message-ID is
  saved. Other reference, no request, or a later letter already saved: nothing is
  saved. The stage stays, and the sweep does not repeat a final notice that was
  already sent for the same deadline. A letter that starts a new request still replaces
  the old one if only the old confirmation link was opened during the send.
- **Request changed just before the hand-over:** the request is read again once the send
  is open. If it changed, nothing is sent.
- **Sweep while a letter is being saved:** the changed request briefly looks as if it had
  no letter, so the sweep can queue the same one again. A job from the sweep checks the
  letters already sent before it sends its own. One that the user queued is still sent.
- **Warning cleared:** sending again, or marking another letter as sent, cancels the job
  behind the unconfirmed letter. After a restart, that job would otherwise send it again.
  A late error from its paused older run does not start it again, and neither does
  **Retry**. The job shows `SEND_SUPERSEDED`.
- **Two server processes on one vault:** each checks the vault again after its send
  is open, so a letter that the other one just sent makes the preview outdated.
- **Vault locked or server stopped:** before the hand-over nothing is sent. After
  it, the answer is still recorded, and the vault is updated after the next unlock.
- **Daily limit:** letters to different brokers can be on their way at the same time, and
  the vault keeps only the last letter to each broker. The count therefore uses the open
  sends and the recorded letters as well, by Message-ID. A job that hits the limit tries
  again after 5 minutes, 30 minutes, and 2 hours. Then it fails with
  `DAILY_LIMIT_REACHED`, and the user can start it again.
- **Upgrade:** follow-ups queued by an older version carry no request version, so nothing
  shows whether the request changed since then or whether the letter was already sent. They
  send nothing. If the request is still open, the job fails with `FOLLOW_UP_UNVERIFIED` and
  stays visible in the queue. The next sweep queues its own again if they are still due.

## Open Questions

None.

## Verification

| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `apps/web/src/email-transport-routes.test.ts` | Count of letters the fake mail server received |
| AC-2 | `apps/web/src/pipeline-routes.test.ts` | Slow fake mail server, both orders, plus a second broker |
| AC-2 | `packages/core/src/engine-db/engine-db.test.ts` | Two connections to one real database file |
| AC-2 | `packages/core/src/email/smtp-transport.test.ts` | Loopback server that never finishes its answer |
| AC-3 | `apps/web/src/tracked-email-send.test.ts` | Vault save that fails once |
| AC-4 | `packages/core/src/email/smtp-transport.test.ts` | Loopback TLS server that refuses or drops the letter |
| AC-4 | `apps/web/src/email-transport-routes.test.ts` | Count of letters, and the warning in the next preview |
| AC-5 | `apps/web/src/pipeline-routes.test.ts` | Request changed between queueing and running |
| AC-6 | `packages/core/src/people/person-commands.test.ts` | Vault reloaded after the save |
| AC-7 | `apps/web/src/pipeline-routes.test.ts` | Job run again after acceptance and after a lost answer |
| AC-8 | `apps/web/src/email-transport-routes.test.ts` | Status action while the fake mail server is held, and after |
| AC-9 | `apps/web/src/pipeline-routes.test.ts` | Count of letters that the held fake mail server received, with a limit of one |
| AC-9 | `apps/web/src/tracked-email-send.test.ts` | Two letters to one broker, and a member removed during the send |
| AC-9 | `packages/core/src/engine-db/engine-db.test.ts` | Two connections to one real database file |
| AC-10 | `apps/web/src/pipeline-routes.test.ts` | Answer to a send during which the vault was locked |
