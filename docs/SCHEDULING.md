# Scheduling recurring re-checks

Data brokers re-populate listings over time as they refresh from public-
record sources — an opt-out is not permanent. `optoutos schedule-run` re-
checks every (person, broker) pair whose re-check interval has elapsed,
and skips everything that was already checked recently.

## Recommended cadence

The default re-check interval is **100 days (~3.3 months)**, per
[privacyguides.org's data-broker-removal guidance](https://www.privacyguides.org/en/data-broker-removals/)
(checked 2026-09-09): they recommend re-reviewing brokers roughly every 3-4
months on an ongoing rotation. This is a cited third-party recommendation,
not an invented number — see `packages/core/src/scheduling/scheduler.ts`
for the exact constant and its source comment.

Per-broker overrides are supported (`BROKER_RECHECK_OVERRIDES_DAYS` in
`scheduler.ts`) for any broker where real observed re-listing behavior
justifies a different cadence — none are set today, since this project has
no such observation yet. If you notice a specific broker re-listing faster
or slower than 100 days, that's a good thing to record there with a
citation (an observed date + evidence), not a guess.

`schedule-run` is designed to be invoked **more often than the interval**
(e.g. daily) — it's a no-op for anything not yet due, so there's no harm in
running it frequently; it only ever acts on what's actually due.

## How "due" is tracked

Each `PersonRecord` in the encrypted household store carries a compact
`brokerRunHistory` rollup: `{ [brokerId]: { lastRunAt, lastStatus } }`. This
is the scheduler's only source of truth for "is this due" — see
`isDue()` in `scheduler.ts`. It intentionally does NOT read the full run
log (below) for this decision; the rollup is small, always up to date, and
travels with the person record (deleted when they're deleted).

A broker is due again after a **successful removal** too, once the interval
elapses — opting out doesn't mean "never check again", since brokers
re-list. `schedule-run` treats every status (`submitted`, `no_match_found`,
`requires_manual_verification`, `failed`) the same way for scheduling
purposes: due once the interval has passed since the last run, regardless
of what that run found.

## The audit log

Every `schedule-run` invocation also appends to a separate, append-only
**JSONL** file — the debugging/audit trail you can `tail -f` or grep,
distinct from the compact rollup above:

- Local-file stores: `<store-path>.runs.jsonl` (e.g.
  `household.enc.json.runs.jsonl`, next to the encrypted household file).
- BWS-backed stores: `~/.abrogare/<secretId>.runs.jsonl` (there's no local
  file to anchor it to, so it lives in a fixed per-secret path instead —
  still one log file per household, never a shared log across households).

**This log is deliberately non-PII** — see `logging/run-logger.ts`. It
contains only `personId` (an opaque UUID, not a name), `broker`, `status`,
`timestamp`, and the adapter's own non-PII `evidence` (candidate counts,
match scores, HTTP status, etc.) — never names, emails, phones, or
addresses. The logger also defensively strips a fixed list of PII-shaped
key names from `evidence` before writing, as a safety net against an
adapter bug leaking something it shouldn't — not the primary enforcement
(adapters are contractually required to keep `RemovalResult.evidence`
non-PII already; see `brokers/types.ts`).

It's plain JSONL, not encrypted — that's intentional, since it contains no
PII and you may want to grep/tail it without decrypting your household
store. If you want it excluded from backups/sync for any reason, treat it
like any other application log.

## Running scheduled checks

### 1. Built-in In-App Scheduler (Web UI — Recommended)

Abrogare includes a zero-dependency in-app recurring scheduler (`InAppScheduler`
in `packages/core/src/scheduling/in-app-scheduler.ts`, wired into `apps/web`)
so non-technical users can keep recurring re-scans running without configuring
host `cron` or Windows Task Scheduler.

Open **Settings → Automatic Recurring Re-Scans (Built-in Scheduler)** in the Web
UI to configure:

- **Enable automatic background re-scans** (off by default — explicit opt-in)
- **Keep background scans running when the browser UI auto-locks for inactivity**
  (`keepRunningWhenLocked`, enabled by default — lets the browser tab auto-lock
  after idle timeout while unattended search-only checks keep running)
- **Check Frequency** (`15`–`10080` minutes; presets: 1h, 6h recommended, 12h,
  Daily, Weekly)
- **Broker Re-Check Cadence** (`7`–`365` days; default `100` days; supports
  shorter 30-day cycles aligned with California AB 883)
- **Also check IMAPS inbox for broker deletion replies** (enabled by default;
  read-only reply sync across active non-terminal email requests whenever IMAPS
  is configured)
- **Run Due Checks Now** (`POST /api/scheduler/run-now`) for an immediate manual
  search-only pass

**Safety & privacy invariants (hardcoded):**

- Scheduled ticks are **hardcoded `dryRun: true`** — the scheduler only runs
  search-only due broker checks and read-only IMAPS reply syncs. It **never**
  auto-submits web-form opt-outs or sends SMTP deletion emails without explicit
  human review.
- Excluded brokers (direct or linked via Tier A ↔ Tier B alias) are skipped
  automatically.
- **Decoupled UI idle auto-lock vs. manual Lock (Spec 009):**
  - When **Session Idle Auto-Lock** fires (default 15 minutes), Abrogare locks
    the interactive browser session immediately (all `/api/people`,
    `/api/dashboard`, `/api/settings`, `/api/scheduler/run-now`, and email/run
    routes fail closed with `423 Locked` so a walk-up viewer on your browser tab
    cannot read PII). The open tab notices the lock by itself, at the idle
    deadline or within 60 seconds, and closes and clears every dialog. Unsaved
    edits in a dialog are discarded. When `keepRunningWhenLocked` is `true` (default), the
    server keeps only the scheduled search-only tick loop armed in RAM so
    unattended re-scans continue without disabling UI auto-lock.
  - Clicking **Lock** (`POST /api/lock`) is always a hard security stop: it
    immediately aborts any in-flight scheduled pass, clears timers, zeroes the
    background credential reference, and scrubs in-memory tick history.
  - Users who require strict idle RAM zeroing can uncheck
    `keepRunningWhenLocked` in Settings so idle auto-lock behaves identically to
    manual Lock.
- Single-flight concurrency: a scheduled tick will never overlap a manual run or
  another tick (`409 Conflict` / `skipped_busy`).
- Scheduled entries written to `.runs.jsonl` are tagged `evidence.scheduled: true`
  and remain strictly non-PII.
- Environment fallbacks: `ABROGARE_SCHEDULER_ENABLED`,
  `ABROGARE_SCHEDULER_TICK_MINUTES`, and `ABROGARE_SCHEDULER_RECHECK_DAYS`
  (vault settings take precedence over env vars).
- Web API endpoints (require unlocked authenticated session; `423` when locked):
  `GET /api/dashboard`, `GET /api/scheduler`, `POST /api/scheduler/run-now`, and
  `scheduler` fields on `GET`/`PUT /api/settings` plus non-PII summary in
  `GET /api/system/status`.
- Tier 1 MCP visibility: `abrogare_get_dashboard_summary` includes non-PII
  `pipeline`, `needsYou` counts (zero PII), `scheduler` settings, and
  `duePairsCount`.

### 2. Programmatic Core API

`runScheduledChecks()`, `countDueBrokerPairs()`, `InAppScheduler`, and the
non-PII `.runs.jsonl` logger live in `@abrogare/core`
(`packages/core/src/scheduling/` and `packages/core/src/logging/run-logger.ts`).

## `--execute` is still required for real submissions

`schedule-run` respects the exact same dry-run gate as `run`: without
`--execute`, it only searches and updates the rollup/log — it never submits
a removal request, even on a confirmed match. Verify a dry-run's output
looks sane (check the log, not just the summary line) before adding
`--execute` to a recurring job you won't be watching closely.

## Restricting to specific brokers

By default `schedule-run` checks every registered broker for every person
in the store. Pass `--broker <id>` (repeatable) to restrict it — useful
while a broker is known-broken (e.g. currently blocked, see
`docs/BROKER_STATUS.md`) and you don't want it cluttering the log with
guaranteed no-ops every run:

```bash
optoutos schedule-run --store ./household.enc.json \
  --broker advancedbackgroundchecks --broker spokeo --broker usphonebook
```

## Security & Threat Model (`keepRunningWhenLocked`)

> **Plain-language RAM disclosure (Issue #114):** When `keepRunningWhenLocked: true` (the default) is active and your browser session idle-locks after `ABROGARE_SESSION_IDLE_MINUTES`, **Abrogare retains the vault unlock credential in Node.js process RAM** (the plaintext passphrase on local-file vaults, or the BWS secret handle on Bitwarden Secrets Manager vaults) so the armed background timer can decrypt, re-scan, and re-encrypt the vault on schedule.
>
> - **What idle auto-lock protects against:** walk-up browser / LAN UI access (all vault HTTP endpoints return `423 Locked` and require re-entering the passphrase).
> - **What it does NOT protect against while armed:** a privileged local attacker with root/memory-dump access to the running Node.js process.
> - **How to enforce strict RAM zeroing on idle:** set `keepRunningWhenLocked: false` in the Scheduler settings (or click the manual **Lock** button in the header), which immediately stops the timer and clears the unlock credential from process memory.

| Trigger | Browser UI | Background scheduler | Unlock credential in RAM |
|---|---|---|---|
| **Manual Lock** button | Locked (`423`) | Stopped (`backgroundActive: false`) | **Cleared immediately** |
| **Idle auto-lock** (`keepRunningWhenLocked: true`) | Locked (`423`) | Armed (`enabled: true`, `backgroundActive: true`, `nextTickAt` active) | **Retained in process RAM** until manual Lock or restart |
| **Idle auto-lock** (`keepRunningWhenLocked: false`) | Locked (`423`) | Stopped (`enabled: false`, `backgroundActive: false`) | **Cleared immediately** |
