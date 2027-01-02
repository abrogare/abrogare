# Design

Architecture and key decisions for Abrogare, and — critically — the *why*
behind them. Written retroactively (2026-09-09); treat this as the living
source of truth going forward, updated whenever a real architectural
decision is made (see "Keeping this current" at the bottom).

## High-level architecture

```
packages/core     — broker registry, removal engine, PII-source abstraction,
                     multi-person household store, built-in patchright +
                     FlareSolverr/Turnstile adapters, email deletion engine
apps/web          — local-only / LAN HTTPS web GUI (Hono; built, working —
                     BWS and passphrase unlock, household and relationship
                     CRUD, broker-status dashboard, search-only default run
                     control, Review & Request Transparency, automated SMTP /
                     IMAPS email deletion, and PII-free audit log export)
apps/cloud        — (scaffolded, de-scoped) Terraform + Lambda for
                     self-hosted scheduled runs — see "Local-first pivot" below
```

One engine, one privacy-minimization gate (`runRemoval()` in
`packages/core/src/brokers/engine.ts`), multiple surfaces consuming it.

## Data flow (the core promise, end to end)

```
 1. PII source          2. Minimal search       3. Local scoring
 ┌─────────────┐        ┌──────────────┐        ┌──────────────────┐
 │ Household   │──name──▶│ Broker's own │──────▶│ scoreCandidate() │
 │ store       │  only  │ search()     │candidates│ (on-device only) │
 │ (encrypted) │        └──────────────┘        └────────┬─────────┘
 └─────────────┘                                          │
                                                  score ≥ 0.6?
                                          ┌─────────yes────┴────no──────┐
                                          ▼                             ▼
                                ┌──────────────────┐          ┌──────────────────┐
                                │ optOut() — full   │          │ no_match_found / │
                                │ PII for THIS      │          │ requires_manual_ │
                                │ candidate only    │          │ verification     │
                                └──────────────────┘          └──────────────────┘
```

The full profile **never crosses step 2** — only `searchFields` (name +
sometimes city) go to the broker's search. Steps 2→3 happen entirely
in-process; nothing is sent anywhere for scoring.

## Key decisions and their rationale

### 1. Local-first over centrally-hosted AWS SaaS
**Original plan** (first session): a Terraform+Lambda stack, each user
deploying their own AWS account.
**Pivot**: after research surfaced the Privacy Guides community's explicit
guidance that data-removal tools should run locally on the user's own
device ("the correct architecture... your PII never leaves your personal
device"), the design shifted to local-first as the default, with the
AWS/Terraform path demoted to an optional, still-self-hosted-only, opt-in
mode — never a shared/central Abrogare-operated service. `apps/cloud`
remains scaffolded but unused; local-first proved sufficient and simpler.

### 2. Physical isolation over logical multi-tenancy
For multi-person/multi-household deployments, isolation is structural: each
household gets its own encrypted file or its own BWS secret — never rows in
a shared database gated by an access-control check. Rationale: an ACL bug is
a category of bug that simply cannot exist if there's no shared store to
leak across in the first place.

### 3. Method priority: form/bypass > API > email (revised 2026-09-09)
**Original policy**: API > form > email, with email as the fallback for
anti-bot-blocked forms.
**Revised**: since anti-bot bypass is now in scope (see decision #4), a
broker's own web form — with a real-browser CAPTCHA/Turnstile solver used
where needed — is preferred over email whenever technically viable. Email
(formal GDPR/CCPA-style requests) is now the **last resort**, used only when
no technical path (API, or form with/without anti-bot solving) exists at
all. APIs remain preferred over forms when a broker happens to expose one
(none of the 12 target brokers do, in practice).

### 4. Anti-bot policy: bypass with a real solver when available (revised 2026-09-09)
**Original policy**: never attempt to solve or bypass any active CAPTCHA/
Turnstile/reCAPTCHA challenge, full stop — fail closed to
`requires_manual_verification` unconditionally.
**Revised**: bypass anti-bot challenges using a real-browser-based,
locally-run solver (e.g. a self-hosted EzSolver- or Theyka/Turnstile-Solver-
style HTTP service, same pattern as FlareSolverr) when one is available and
working. **Still forbidden**: any third-party paid CAPTCHA-solving API
(2Captcha, CapSolver, Scrappey, etc.) — sending the challenge/traffic to an
external company reintroduces exactly the third-party-trust problem this
project exists to avoid. **Still required**: if no working solver exists for
a given challenge type, fail closed to `requires_manual_verification` —
never guess, never fabricate, never retry indefinitely.
Rationale: the live broker survey found 7 of 12 target brokers blocked
specifically by Cloudflare/Turnstile anti-bot — by far the largest blocker
category. The original hard line meant most brokers were permanently capped
regardless of adapter engineering effort. See THREAT_MODEL.md "Anti-bot /
CAPTCHA policy" for the full rationale and the distinction from bulk/
malicious scraping.

### 5. FlareSolverr + direct HTML parsing over fighting Playwright re-navigation
Passive Cloudflare "Just a moment..." JS challenges (not CAPTCHAs — no human
interaction required) are cleared via a self-hosted FlareSolverr instance.
Early attempts injected FlareSolverr's solved cookies into a fresh Playwright
context and re-navigated — this proved unreliable on some routes (documented
inconsistency: identical requests sometimes succeeded, sometimes timed out).
The reliable pattern that emerged: call FlareSolverr directly for the raw
HTML response and parse it with `cheerio`, never re-navigating with
Playwright at all for that step. This is now the reference pattern for any
future broker needing the same treatment.

### 6. Explainable, field-weighted scoring — not ML
`scoreCandidate()` is a fixed set of per-field weights (name, city, state,
zip, phone, email, relatives), normalized by which fields the broker actually
displayed. Chosen deliberately over any ML/similarity-model approach because
this is a privacy-critical gate: it must be auditable by reading the code,
not by trusting a black-box model's behavior.

### 7. No CLI framework (yargs/commander) — hand-rolled arg parsing
For a PII-handling tool, dependency surface itself is part of the threat
model (a compromised transitive dependency in `packages/core` or `apps/cli`
is a supply-chain risk to PII in memory during a run). The CLI's argument
surface is small enough that hand-rolling it was cheaper than accepting the
dependency tree of a full CLI framework.

### 8. Passphrases/tokens: environment variables only, never CLI flags
Both the local encrypted store's passphrase (`ABROGARE_PASSPHRASE`) and the
Bitwarden Secrets Manager token (`BWS_ACCESS_TOKEN`) are read from the
environment exclusively. A CLI flag value is visible in shell history and to
any other process via `ps`/Task Manager — an environment variable is not
(with normal OS process isolation).

### 9. Kanban worker profiles must request review, never self-complete
(2026-09-10)
The `optoutos` Hermes kanban board runs a multi-role pipeline
(`optoutos-orchestrator` / `-dev` / `-secops` / `-docs`) to work through the
12-broker backlog, deliberately **paused between sessions to control LLM
API cost** — this is not an oversight, it's the normal operating mode; the
board is expected to be dispatched in short, explicitly-authorized batches,
not left running continuously.

**Found 2026-09-10:** the board's `review_dispatch: true` / `request-review`
flow was fully built (review → approve/request-changes → merge) but never
used — every worker task went straight from `running` to `done` via
`kanban_complete`, because nothing in a worker profile's standing
instructions told it to route through review first. Two completed tasks
with real, verified work (PublicDataUSA test coverage, a USPhonebook
reachability re-check) sat unmerged and unreported for ~17-20 hours as a
result, only found by manually noticing a stray `.worktrees/` directory.

**Decision:** `kanban complete` produces no merge-to-main action on its own
(confirmed by inspecting every `hermes kanban` subcommand — none touch git
remotes), and merging a worker's branch should stay a deliberate,
human-verified step regardless — this project's standing bar for any
change (see CONTRIBUTING.md: TDD, real clean-install verification, live
smoke-tests). So the fix is at the review gate, not a new merge
automation: every content-producing worker
profile's persistent description (`hermes profile describe <name> --text
...`, injected as standing context into every task that profile runs) now
instructs it to call `kanban request-review` instead of `kanban complete`.
A human (or the `optoutos-orchestrator` profile, invoked manually) approves
via the review flow; only after that does a human run the actual `git
merge` + full clean-install verification + push — the same verification
this repo's CONTRIBUTING.md already requires for any change. (This gate is
about code-quality/correctness review, not PII exposure — the repo itself
never contains PII; see THREAT_MODEL.md.) See GitHub issue #10 (closed)
for the full investigation.

**Cost-consciousness applies to this board specifically:** before resuming
dispatch on `ready`/`todo` tasks, weigh the batch size and LLM cost
explicitly rather than assuming "more parallel workers" is better — this
was the original reason the board is paused, and that reasoning doesn't
go away just because a review gate now exists.

### 10. No broker is dropped for its shape — deprioritize by effort, never
exclude by scope (2026-09-10)
Every target broker gets *some* handling path, even if today that's
"documented as correctly failing closed" rather than a working adapter.
This was tested directly against BeenVerified (account-gated: no opt-out
form is reachable without logging into a third-party account) — the kanban
board's task chain for it was found hard-blocked pending an unresolved
scope question (see GitHub issue #11, closed).

**Decision:** account-gating, email-only confirmation, manual-only identity
flows, or any other unusual shape are **prioritization signals, not
exclusion criteria.** A broker with high implementation effort or an
awkward mechanism queues behind lower-effort/higher-yield brokers in
ROADMAP.md's priority order — it is never permanently dropped from scope
for being a different shape. The narrower question of *how* to eventually
automate a specific hard case (e.g., does Abrogare ever accept a
user-supplied already-authenticated session/cookie for BeenVerified,
versus staying manual-only for that one mechanism while the broker itself
stays in scope) is deferred to when that broker's turn actually comes up in
priority order, not decided speculatively now.

### 11. Anti-bot evasion is always allowed; genuine payment-paywall bypass is
opt-in only, off by default (2026-09-10)
Found during CheckPeople work: the free `/results` page it returns carries
no usable match/no-match signal — real data is gated behind a paid-report
checkout flow (see `docs/BROKER_STATUS.md` Round 12). The user's initial
instruction ("bypass/defeat paywalls if they are preventing functionality,
just like we do with anti-bot") was pushed back on, because these are not
the same category of gate:

- **Anti-bot (Turnstile/reCAPTCHA/Cloudflare)** blocks automation
  indiscriminately — a human using a real browser gets through free, same
  as anyone. Defeating it only proves "a human-like browser is here." No
  money changes hands. This remains always allowed, subject to the
  no-CAPTCHA-solving-service policy already documented (see
  THREAT_MODEL.md / METHOD_PRIORITY docstring in `types.ts`).
- **A genuine payment paywall** (CheckPeople's paid report) is the broker's
  actual product/business model. Circumventing it means extracting a paid
  product without paying — a fundamentally different, legally riskier act
  than fighting bot detection, closer to unauthorized-access/payment
  circumvention than to anti-bot evasion.

**Decision (user, verbatim):** "They stole my data and I don't want to pay
them to see it or ask them to remove it. Maybe we allow each user to make
this determination? We default to not bypassing paywalls, but also build
the capability to bypass them. There should be one option to set this
globally." Implemented as:
- `BrokerAdapter.paywallSearch()` — an OPTIONAL adapter method, parallel to
  `search()`, that MAY use a genuine free bypass technique if one is found
  and verified for that specific broker. Most adapters will never
  implement this (see `checkpeople.ts`, which has none — no free technique
  was found there, only a paywall).
- `RunRemovalOptions.allowPaywallBypass` (default `false`) — `runRemoval()`
  only calls `paywallSearch()` as a fallback when `search()` finds no
  confirmed match AND this flag is explicitly true.
- `ABROGARE_ALLOW_PAYWALL_BYPASS` environment variable (`1`/`true` to
  enable) — a single global toggle, deliberately not a per-run CLI flag,
  per the user's "one option to set this globally."

This mechanism does not itself defeat any paywall — it only permits an
adapter's bypass code to run if one exists. Adapters must never implement
`paywallSearch()` by simulating a purchase or exploiting an access-control
flaw; only a genuinely free, verified data path qualifies (same
verify-before-shipping discipline as every other adapter in this project).

### 12. Web GUI: local web app first, Tauri wrapper deferred (2026-09-10)

The project's very first stated priority order (2026-09-09, before any
code existed) was **"Privacy, Security, Intuitive UI."** The third leg had
gone unaddressed through 12+ rounds of backend/adapter work — a real,
fair gap flagged directly by the user rather than caught proactively.

**Decision (grilled first, user-confirmed):** build a **local web app**
(`apps/web`, vanilla JS, no frontend framework/build-step yet) rather
than a native desktop app (Electron/Tauri) as the FIRST GUI increment.
Rationale:
- Zero new language/toolchain risk — reuses the exact TS stack already in
  the monorepo. A Tauri shell would mean introducing Rust; Electron would
  mean shipping a full Chromium+Node runtime (150-200MB, larger attack
  surface) for a privacy-focused tool.
- Fits this project's proven incremental-TDD cadence far better than a
  desktop app's inherently lumpier packaging/installer/code-signing work.
- The door stays open: a working local web UI can be wrapped in Tauri
  later with comparatively little rework (Tauri can point at the same
  local server), so nothing here is wasted if a desktop wrapper is wanted
  down the line.

**Backend framework: Hono, not Fastify (corrected 2026-09-10 same day).**
Fastify was picked first WITHOUT doing a real comparison — a process gap
the user caught directly ("Did we do a comparison of fastfy vs others?").
Comparison done retroactively, then acted on:
| | Hono | Fastify |
|---|---|---|
| Schema validation | Pairs naturally with `zod`, which this codebase already uses everywhere (`PersonRecordSchema` etc.) | Own JSON-Schema-based validation, a second validation paradigm alongside the zod already in use |
| TypeScript route typing | Designed TS-first, ergonomic | Generic-parameter style (`app.post<{Body: X}>()`), workable but secondary |
| Runtime portability | Runs on Node/Deno/Bun/Workers — relevant if a future deployment shape changes | Node-only |
| Footprint | Very small | Small |

Switched same-day; all 18 tests (unlock/session + static + household
routes) rewritten against Hono's `app.request()` test API and passed
before/after with identical behavior — a real regression-free swap, not
an assumed one.

**Dependency security discipline applied to the swap:** both `hono` and
`@hono/node-server` have real, recent CVE history (Windows-specific
backslash path traversal and `serveStatic` double-decode in Hono core;
repeated-slash middleware bypass, backslash path-separator handling, and
auth-bypass-via-inconsistent-URL-decoding in `@hono/node-server`).
`apps/web/package.json` pins `hono@^4.13.24` and
`@hono/node-server@^2.1.11` (and `packages/core/package.json` pins
`zod@^4.6.7`), past all reported advisories as of 2026-12-11 (zero critical
or high `npm audit` findings). Same standard already applied to
`@fastify/static` earlier, which also had real path-traversal CVEs in its
own history.

**Unlock policy (user decision, verbatim: "BWS-backed unlock as the
primary path, in-memory prompt as a fallback for users without
Bitwarden"):** implemented as `packages/core/src/web/unlock.ts` —
`resolveUnlockSource()` picks BWS mode only when BOTH `BWS_ACCESS_TOKEN`
and an explicit `ABROGARE_BWS_SECRET_ID` are present (a bare token alone
isn't enough to safely default into BWS mode); otherwise falls back to
`InMemoryPassphraseSession`, which holds a passphrase ONLY in process
memory, is never logged (redacted `toString`/`toJSON`), and auto-expires
after 15 minutes idle.

**Security posture (updated 2026-12-14 for hardened Docker & LAN HTTPS):**
local CLI runs bind to `127.0.0.1:4173` and Docker Compose publishes on
`127.0.0.1` by default, with encryption in transit enabled by default
(`ABROGARE_TLS=auto` self-signed cert or a custom cert/key pair; plaintext is
opt-in only behind a loopback reverse proxy). Users who explicitly opt into
LAN deployment (see `docs/DOCKER.md`) must configure `ABROGARE_PUBLISH_HOST`,
`ABROGARE_ALLOWED_ORIGIN`, and (for BWS unlock over LAN)
`ABROGARE_WEB_UNLOCK_SECRET`, backed by fail-closed Origin validation,
`HttpOnly; SameSite=Strict; Secure` session cookies, strict CSP/clickjacking
headers, and CIS/DISA STIG container hardening.

**Scope shipped (updated 2026-12-11):**
- Launch CLI (`apps/web/src/cli.ts`, `npm run web`, default port `4173`,
  default store `~/.abrogare/household.enc.json`, `--port`/`--store` flags).
- Unlock/session endpoints (`GET /api/unlock/status`, `POST /api/unlock`,
  `POST /api/lock`) wired to BOTH `BitwardenSecretsPeopleStore` (when
  `BWS_ACCESS_TOKEN` and `ABROGARE_BWS_SECRET_ID` are set) and
  `LocalEncryptedFileStore`, plus `GET /api/system/status` (FlareSolverr,
  Turnstile solver, paywall bypass, and active-run readiness).
- Localhost hardening: `Cache-Control: no-store` on every `/api/*`
  response, and `403` rejection of state-changing requests carrying a
  non-localhost `Origin` header.
- Full household CRUD and relationship management (`GET/POST /api/people`,
  `GET/PATCH/DELETE /api/people/:id`, `GET/POST/DELETE /api/relationships`),
  with shared logic in `packages/core/src/people/person-commands.ts`
  (including `deletePerson`, `listRelationships`, `unlinkPeople`, and
  `personToPiiProfile`), `packages/core/src/logging/run-logger.ts`
  (`runLogPathFor`), and `packages/core/src/brokers/registry.ts` — apps
  never depend on other apps.
- Per-person broker-status dashboard (`GET /api/people/:id/dashboard`,
  issue #14 — one row per registered broker with due status, capability,
  and direct opt-out link) and non-PII audit log (`GET /api/people/:id/logs`).
- **Run control with mandatory search-only default (issue #15):**
  `POST /api/people/:id/runs`, `GET /api/people/:id/runs`, and
  `GET /api/runs/:jobId`, orchestrated via `runBrokersForPerson()` in
  `packages/core/src/brokers/run-for-person.ts`. Search-only (`dryRun:
  true`) is the mandatory default in both backend and UI; live execution
  requires explicit `mode: "execute"` AND `confirmExecute: true`, supports
  single-broker `candidateId` targeting (HTTP `400` if paired with multiple
  brokers), resets automatically back to search-only after every run, and
  still flows exclusively through `runRemoval()`'s on-device match gate.
- **Reviewability, persistent match snapshots, and request transparency (Spec 021):**
  every run result returns `scoredCandidates` (all records sorted by local
  match score with per-field `signals` and `profileUrl`) and
  `requestDisclosure` (exact `targetUrl`, `transport`, `valuesSent`,
  `fieldsWithheld`, and `optOutPreview`). Outbound `requestDisclosure` lives
  strictly in localhost RAM for the Web UI; bounded candidate snapshots
  (`pendingMatches`, max 25 per broker) persist inside `brokerRunHistory` in
  the AES-256-GCM encrypted household vault so users can review, dismiss, or
  draft removal emails across restarts, vault locks, and scheduled runs. Both
  fields are stripped by `JsonlRunLogger` before writing to `.runs.jsonl` and
  are never exposed over MCP tools.
- **Encrypted SQLite Operational Engine, Unlimited Listings & Durable Job Queue (Spec 022):**
  `packages/core/src/engine-db/` (`EngineDatabase`, `DurableJobRunner`, `crypto.ts`, `types.ts`)
  provides a zero-dependency embedded SQLite WAL engine (`node:sqlite`, `<storePath>.engine.db`)
  with **row-level AES-256-GCM + AAD encryption** keyed from a vault-resident 32-byte `engineDbKey`
  (never exposed in API responses and zeroed immediately on lock/shutdown). Every broker search
  candidate is preserved without a 25-item cap in `observed_listings` (`first_seen_at`,
  `last_seen_at`, `disappeared_at`, `reappeared_count`), enabling instant local re-scoring whenever
  profile identifiers or dismissals change without re-scraping. Per-broker `broker_lifecycle`
  tracks 14 operational stages, `daysInStage`, and `slaDaysRemaining`, backed by append-only
  `broker_events`, encrypted `email_messages`, and a crash-recoverable `jobs` queue exposed via
  `GET /api/people/:id/brokers/:brokerId/timeline`, `GET /api/engine/queue`, and
  `POST /api/engine/jobs` (`/approve`, `/approve-all`, `/cancel`, `/retry`).
- **One email per broker letter (Spec 032):** sending an email cannot be undone or
  repeated safely, so every letter is recorded before it is handed to the mail
  server. The encrypted `open_email_sends` table holds at most one row per member and
  broker, and both the web app and the worker must claim it first. The row moves from
  `claimed` to `sending` to `accepted`, and is deleted once the letter is saved to the
  vault and to `email_messages`. If the save fails, the next preview, send, status
  change, or job tries to save the letter again without sending it. If the mail server gives
  no clear answer, the row becomes `unconfirmed`: jobs stop, and only a user who has
  seen the warning can send again. That also cancels the job behind the letter. A
  preview (`previewId`) and a queued follow-up
  (`requestVersion`) are both tied to the request they were made for, so an outdated
  one sends nothing, and a send never overwrites a newer status. The vault is locked to
  write and to save a letter, but not while the mail server answers, so a slow server
  holds up nothing else. The send uses its own
  database connection (`apps/web/src/tracked-email-send.ts`), because locking the vault
  closes the shared one while the mail server may still answer.
- **Copies of sent letters (spec 033):** with IMAP set up, recording a letter also
  queues a `save_sent_copy` job in the same transaction. After a minute it looks for the
  Message-ID in the Sent folder and uploads the letter only if it is not there. This
  `APPEND` is the only command that changes the mailbox. The queued letter is encrypted,
  and is deleted once the copy is saved. The Sent folder is also searched for a letter
  that got no clear answer: before a preview, before a job sends, and before each reply
  check. A found letter becomes `accepted` before it is saved, so nothing can replace it
  meanwhile. Locking the vault ends a search, except in scheduled checks that the user
  lets run after an idle lock. A letter that is not found proves nothing,
  because not every provider saves one, so nothing is sent and the user decides. The job
  behind such a letter is tried again only to repeat the search, and once more after the
  letter is found, to plan the next check.
- **Email deletion letters, reply triage, and encrypted lifecycle (issue
  #9, shipped 2026-12-14):**
  `packages/core/src/email/` (`jurisdictions.ts`, `letter-generator.ts`,
  `reply-classifier.ts`, `aliases.ts`, `smtp-transport.ts`,
  `imap-transport.ts`, `email-service.ts`) provides 25 verified privacy-law
  jurisdictions plus California's DROP portal note, `≥ 0.6` match-gated
  initial and follow-up deletion letters (`refuse_id`, `overdue_reminder`,
  `final_notice`) with fail-closed `allowedProfileHosts` profile-link
  validation and strict PII withholding (never including DOB, phone numbers,
  street, ZIP, middle name, or relatives), and a deterministic local
  broker-reply classifier with per-sentence negation and shared-domain
  redirect verification. Manual `mailto:` / Copy drafting requires zero mail
  credentials; users who want automated sending and reply polling can
  optionally configure TLS-enforced SMTP (`465` implicit TLS or `587`
  mandatory `STARTTLS`) and read-only IMAPS (`993`, `EXAMINE` + `BODY.PEEK`)
  with per-broker alias routing (`symbolic_subaddress`, `plus_subaddress`,
  `domain_prefix`), daily send-cap enforcement, provider presets (Purelymail,
  Migadu, Fastmail, Custom), and vault-only App Password storage (never
  returned in API responses). `apps/web` exposes `GET /api/jurisdictions`,
  `GET /api/dashboard`, `POST /api/settings/test-email`,
  `POST /api/people/:id/brokers/:brokerId/email-draft`,
  `POST /api/people/:id/brokers/:brokerId/email-send`,
  `POST /api/people/:id/brokers/:brokerId/email-sync`, and serialized
  `POST /api/people/:id/brokers/:brokerId/email-status` routes, persisting
  only non-content `BrokerEmailRequestSchema` metadata inside the encrypted
  store while keeping drafts and broker replies strictly in transient RAM.
- **Broker request throttling, family spacing, and rate-limit cooldowns (2026-12-15):**
  `packages/core/src/brokers/throttler.ts` (`BrokerThrottler`,
  `resolveThrottleFamilyKey`, `orderAdaptersForSpacing`) paces consecutive
  requests to the same broker or shared-owner/shared-WAF family (Spokeo +
  That'sThem; USPhonebook + Advanced Background Checks) with a configurable
  jittered delay (default `10 s` min gap + `0–8 s` random jitter, plus a
  `2–4 s` jittered pause before single-adapter state-only fallback
  navigations). When any adapter hits `WAF_RATE_LIMITED` / HTTP `429` /
  `"Too many requests"`, the shared family trips an automatic circuit-breaker
  cooldown (default `30 min`, doubling exponentially up to `120 min` on
  consecutive hits, resetting on healthy recovery). Subsequent runs during
  cooldown fail closed immediately with `RATE_LIMIT_COOLDOWN`
  (`transport: "none"`, zero PII sent, zero network requests). Settings are
  configurable via encrypted vault Settings (`brokerThrottle`), environment
  variables (`ABROGARE_BROKER_MIN_DELAY_MS`, `ABROGARE_BROKER_JITTER_MS`,
  `ABROGARE_BROKER_COOLDOWN_MINUTES`), and the Web UI Settings modal (which
  also surfaces active non-PII cooldowns and `POST /api/system/cooldowns/reset`).
- **CI repo-hygiene leak-check guardrail (2026-12-14):**
  `packages/core/src/repo-hygiene.test.ts` scans all tracked and untracked
  non-ignored repository files for local filesystem paths, RFC1918 IPs,
  tokens/PEM blocks, hardcoded secrets, and non-synthetic emails (with an
  explicit allowlist limited to verified public broker compliance emails),
  failing CI if real PII or credentials ever enter the tree.
- Zero-CDN, XSS-safe vanilla HTML/CSS/JS frontend (`public/index.html`,
  `app.js`, `directory.js`, `app.css`) with dark/light theme, honest broker
  capability badges, searchable **Two-Tier Multi-State Broker Directory**
  (47 Tier A + 749 official CA/TX/OR Data Broker Registry Tier B entries +
  state/priority/breach/child-data/parent-cascade filters + encrypted
  Custom Brokers & per-household Exclusions + California DROP banner + local
  CSV refresh), Review & Request Transparency modal (including Section 4
  Email Deletion Letter & Follow-Up), opt-in Non-Public Registry Deletion
  Email modal, live progress polling, manual opt-out links, and audit log
  viewer.

### 13. Repo-native Spec-First SDD & deterministic Vitest harness over external SDD CLIs (2026-12-15)
**Decision:** Adopt a zero-dependency, repo-native AI-native SDLC
(`docs/AI_SDLC.md`, `specs/`, trimmed prescriptive `AGENTS.md`, risk-tiered
PR Evidence Packet, and single-command `npm run verify`) paired with
deterministic Vitest harness sensors
(`packages/core/src/architecture-harness.test.ts` and
`packages/core/src/spec-harness.test.ts`), rather than installing external SDD
frameworks (`spec-kit`, `OpenSpec`, `BMAD`, or `Kiro`).
**Why:**
- **Zero dependency & supply-chain footprint:** Aligns with `THREAT_MODEL.md`
  and works identically across Hermes, Claude Code, Codex, and human
  contributors with no Python/`uv`/agent-wrapper lock-in.
- **Right-sized ceremony (risk-tiered lanes):** Lane 0 (Spike), Lane 1 (Lite
  TDD-only), and Lane 2 (Full Spec-First SDD) avoid heavy multi-file pipelines
  on trivial fixes while requiring crisp ~1-page EARS (`SHALL`) contracts on
  multi-workspace or safety/security-boundary work.
- **Anti-drift by construction:** Change specs move from `specs/` to
  `specs/archive/` on completion as historical intent records; executable tests
  and canonical `docs/` remain the living source of truth (`AGENTS.md` states
  explicitly that verified code overrides stale prose).
- **Computational sensors over prose rules:** Workspace layering, per-package
  Rslint isolation, CI workspace parity, governance doc-path freshness, EARS
  `SHALL` criteria, zero unresolved `[OPEN:]` markers, and `AC-N` → test-file
  traceability are all checked deterministically on every `npm run verify` and
  CI run.

### 14. Two-tier multi-state broker catalog, custom brokers, and skip-list hygiene (Specs 005 & 013, 2026-12-16..17)
**Decision:** Split broker coverage into **(1) Tier A** hand-verified
live-search TypeScript adapters (16), **(2) Tier B** the clean-room bundled
**749-broker Multi-State Data Broker Registry Master Catalog**
(`packages/core/data/master-broker-catalog.json`, schema `version: 2`,
reproducibly built via `scripts/build-master-catalog.mjs` from official public
CA CalPrivacy/CPPA, TX Secretary of State Ch. 510, & OR DFR ORS 646A.593
government files plus a ready VT Act 138 `2027-01-01` parser hook) with
backward-compatible local v1/v2 CSV override support, and **(3) encrypted Custom
Brokers & per-household Exclusions** inside `Household`.
**Why:**
- **Honest separation of public vs. non-public brokers:** Tier A adapters
  keep the strict `MATCH_CONFIDENCE_THRESHOLD >= 0.60` search-first gate
  untouched. Tier B and custom brokers lack public directories to verify
  first, so `draftRegistryDeletionEmail()` requires explicit
  `acknowledgeNonPublicBroker: true` and sends strictly minimized identity
  fields (name, city/state, and reply email — never DOB, street address,
  phone, or relatives).
- **Zero individual employee emails & zero `CC BY-NC-SA` copying in git:** Only
  validated public role-based compliance mailboxes (574 entries) are committed
  in `master-broker-catalog.json`; individual/non-role addresses fall back to
  `contactKind: "privacy_portal"` or `"directory_only"`, enforced by
  `repo-hygiene.test.ts` on every CI run. Every entry is fused directly from
  official US state public records — never copied from third-party
  `CC BY-NC-SA` lists.
- **Uniqueness-guarded entity fusion & deterministic priority/cascade scoring:**
  All 625 California `cppa-*` IDs are preserved unchanged; net-new TX/OR/VT
  brokers get `tx-*`, `or-*`, `vt-*` IDs; shared corporate parent domains never
  falsely collapse distinct legal subsidiaries; TX breach disclosures, minor /
  known-child disclosures, multi-state presence, and 20 verified parent-company
  cascade families (`packages/core/src/brokers/cascade-families.ts`) drive
  deterministic `critical` / `high` / `standard` / `low` priority triage.
- **Skip-list hygiene & California DROP:** Brokers covered by Tier A,
  asking for excessive ID/biometrics (`asks_too_much`), or citing statutory
  exemptions (`regulated_exempt`) receive clear advisory badges, and
  explicitly excluded brokers fail closed with `409 Conflict` on both runs
  and email sends. California residents are directed first to free one-click
  California DROP (`consumer.drop.privacy.ca.gov`).

### 15. Anti-Enrichment & Observed-Only Disclosure Gate (Spec 011, 2026-12-17)
**Decision:** Enforce Abrogare's four anti-enrichment claims structurally in
code and CI — not just prose — across five layers:
1. **Compile-time observed-only targets (`ObservedRemovalTarget` &
   `buildObservedFormProfile` in `packages/core/src/brokers/anti-enrichment.ts`):**
   Tier A deletion emails (`draftRemovalEmail`), Tier A follow-up emails
   (`draftFollowUpEmail`, bound to persisted `BrokerEmailRequest.observedTarget`),
   and web-form `optOut()` inputs construct outbound identity purely from
   `SearchCandidate` broker-observed fields plus a branded `BrokerReplyContact`
   — never reading vault `person.addresses[0]`, never inferring current state of
   residence into default legal statutes when `jurisdictionId` is omitted
   (except that a California listing cites California law only for a current
   California resident, and gets general US terms otherwise; Spec 028), and
   never substituting current legal names over stale, misspelled, maiden, or
   nameless listings.
2. **Two-pass runtime boundary guard (`assertAntiEnrichmentBoundary()`):** Scans
   every Tier A outbound `subject + body + mailtoUrl` (including URI-decoded
   text) against vault-only facts not visibly observed on the matched candidate
   — high-specificity secrets (street, ZIP, DOB formats, boundary-checked
   phones, real vault email when an alias is active, full unobserved legal/former/
   relative names, and unobserved `"City, ST"` pairs) across the full rendered
   text, plus single-word vault tokens across dynamic interpolated slots (with
   exact normalized city equality so `"York"` is never confused with `"New York"`
   and ordinary words like `"May"` or `"Privacy"` in static prose never
   false-positive) — failing closed with `AntiEnrichmentViolationError`.
3. **Fail-closed extra-data gate (`requires_extra_data_approval`):** Before
   `runRemoval()` calls `adapter.optOut()`, `computeUnobservedRequiredFields()`
   checks `adapter.requiredFields` against what the matched `SearchCandidate`
   actually displayed (requiring >=2 observed name tokens and full observed
   street/city/state/ZIP for `"addresses"`). If the form demands unobserved PII
   beyond a reply email, `runRemoval()` fails closed with
   `status: "requires_extra_data_approval"`, `transport: "none"`, 0 opt-out
   bytes transmitted, and an explicit `unobservedFieldsDemanded` list unless
   explicitly unlocked for a single broker + explicit `candidateId`.
4. **Search-time minimization (`SEARCH_FIELDS_ALLOWLIST` + `buildMinimizedSearchProfile` + `strictNameOnlySearch`):**
   Every adapter's `searchFields` is validated at runtime and CI against
   `["firstName", "lastName", "addresses"]`, and `buildMinimizedSearchProfile()`
   strips `street` and `zip` out of `addresses` before calling `adapter.search()`.
   Secondary former/maiden-name searches automatically omit `addresses` (note:
   they share the active browser page session), and a persisted
   `strictNameOnlySearch` setting (`ABROGARE_STRICT_NAME_ONLY_SEARCH=1` or Web UI
   Settings toggle, honored across Web, Scheduler, and MCP `abrogare_check_people`)
   omits city/state on primary searches as well.
5. **Canary-profile adversarial TDD + static CI governance sensors (`AC-11`):**
   `packages/core/src/brokers/anti-enrichment.test.ts` exercises every leak
   surface against divergent canary profiles (including nameless candidates,
   ordinary-word names, and state-inference checks), and
   `architecture-harness.test.ts` enforces static CI tripwires for `.optOut(`
   (`engine.ts` only), `sendSmtpEmail(` (`email-service.ts`/`smtp-transport.ts`
   only), `SEARCH_FIELDS_ALLOWLIST`, and allowlisted network egress /
   zero-telemetry checks across both server TypeScript and browser `apps/web/public/*.js`.

### Silent desktop browser launches & system Chromium fallback (Spec 024)

- **Why:** Native Tauri 2 desktop installers (`apps/desktop`) do not bundle a 300+ MB Chromium binary, and Windows/macOS lack Linux's `Xvfb` virtual display. Launching Patchright with bare `headless: false` popped up foreground browser windows during background searches, and missing `ms-playwright` caches broke first-run searches even when Google Chrome or Microsoft Edge was already installed.
- **What:** `packages/core/src/browser.ts` (`findSystemChromiumExecutable`) resolves `ABROGARE_BROWSER_EXECUTABLE` → `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` → OS-standard Chrome/Edge/Brave/Chromium paths (including Linux Snap `/snap/bin/chromium`), and `launchStealthBrowserPage()` falls back automatically when Playwright's cached binary is absent. `packages/core/src/builtin-solver.ts` (`buildBuiltinSolverLaunchOptions`) reuses the same discovery chain and defaults on `win32`/`darwin` to full Chromium with `--headless=new` and a clean desktop Chrome `--user-agent` (never `HeadlessChrome`; opt out for visual debugging via `ABROGARE_SOLVER_HEADED=1`), preserving `Xvfb` headed behavior on `linux`.

### Scheduled CA CPPA registry sync, snapshot staleness reminders & dual-resolver DoH audit (Spec 025)

- **Why:** Manual refreshes of `master-broker-catalog.json` let California CPPA additions drift, hand-kept state portals (`TX`, `OR`, and `VT` effective `2027-01-01`) lack staleness tracking, and single-resolver DNS checks risk noisy false positives when one resolver hiccups.
- **What:** `scripts/sync-ca-registry.mjs` refreshes California CPPA `registry.csv` via polite `If-Modified-Since` while losslessly preserving committed TX/OR/VT entries and source metadata, enforcing `includeNonRoleEmails: false` and a fail-closed 50% broker-drop sanity guard, and runs a 45-day snapshot staleness audit. `scripts/catalog-integrity.mjs` cross-verifies broker domains and compliance MX records via both Cloudflare DoH (`cloudflare-dns.com`) and Google DoH (`dns.google`) with a >5% lookup-fault abort guard. `.github/workflows/registry-sync.yml` and `.github/workflows/catalog-integrity.yml` run both under least-privilege SHA-pinned actions (`permissions: {}`, PR-only sync, deduplicated alert issues).

### Universal local MCP access across Desktop, Docker & CLI installs (Spec 026)

- **Why:** Desktop installs bind the main Web UI to an OS-assigned ephemeral port (`port: 0`), preventing stable HTTP MCP client configs, while non-CLI users lacked an in-app way to toggle MCP, manage a bearer token, or discover bundled stdio paths.
- **What:** `apps/web/src/mcp-local-config.ts` stores opt-in local MCP config (`enabled`, 64-hex CSPRNG bearer token, Desktop fixed loopback port defaulting to `4174`) atomically with `0600` permissions in `<dataDir>/mcp-config.json` while honoring startup env vars (`ABROGARE_MCP_ENABLED` / `ABROGARE_MCP_TOKEN`) with strict precedence (`envLocked: true`). Authenticated `/api/settings/mcp` routes and the Settings UI card expose toggle/rotation and copyable stdio + Streamable HTTP client configs for Desktop (using the bundled Node + staged `mcp-cli.js`), Docker (`docker exec -i`), and CLI/Web. In Desktop mode (`desktop-host.ts`), enabling HTTP MCP spins up a dedicated loopback-only (`127.0.0.1:<port>`) minimal Hono listener serving solely `POST /mcp` with non-loopback `Origin` rejection (`403`) and clean live start/stop/restart persistence.

### Desktop Ed25519-signed in-app updater & on-demand update checking (Spec 027)

- **Why:** Desktop users had no way to check for or apply releases from within the app, and `.github/workflows/release.yml` published only source tarballs without signed installers or Tauri v2's `latest.json` manifest.
- **What:**
  - **Zero unsolicited egress:** Update checks never run on startup or on a timer. Outbound requests happen only when the user clicks **Check for Updates** (Settings → Application & Updates or the native system tray menu). `apps/web/src/update-checker.ts` is strictly allowlisted in `architecture-harness.test.ts` and rejects any URL outside `https://github.com/abrogare/abrogare/releases/...` and `https://api.github.com/repos/abrogare/abrogare/releases/...`.
  - **Zero-WebView-IPC Desktop control bridge:** Preserves `withGlobalTauri: false` and minimal `capabilities/default.json` by relaying allowlisted `ABROGARE_DESKTOP_CMD` (`check_update` / `install_update`) and `ABROGARE_DESKTOP_RES` frames over the existing private `stdin`/`stdout` pipe between `desktop-host.ts` and Rust `lib.rs`.
  - **Mandatory Ed25519 verification & safe Windows sidecar/MCP handle release:** Rust `tauri-plugin-updater` downloads and verifies the Ed25519 minisign signature via `update.download(...)` before stopping the supervised Node child (`supervisor.shutdown()`) and calling `update.install(bytes)` + `app.restart()`. On Windows, Abrogare ships a single canonical NSIS installer (`-setup.exe`, no conflicting `.msi`) with `apps/desktop/src-tauri/windows/hooks.nsh` (`NSIS_HOOK_PREINSTALL` / `NSIS_HOOK_PREUNINSTALL`) that stops only processes executing from `$INSTDIR\` (including bundled `resources\node\node.exe` held open by external stdio MCP clients) via native 64-bit `Sysnative` PowerShell before overwriting or deleting files — preventing Error 1310 without ever touching unrelated `node.exe` processes.
  - **Key-free PR/contributor builds + signed releases:** Base `tauri.conf.json` embeds only the Ed25519 public key and GitHub Releases `latest.json` endpoint; `apps/desktop/src-tauri/tauri.release.conf.json` enables `createUpdaterArtifacts: true` exclusively during `.github/workflows/release.yml`, which builds signed installers for `linux-x64`, `windows-x64`, and `macos-arm64`, generates and validates `latest.json` via `scripts/generate-updater-manifest.mjs`, and publishes all assets + `SHA256SUMS.txt` + Cosign signatures + SLSA provenance on every GitHub Release.

## Storage backends

Two implementations of one `PeopleStore` interface
(`packages/core/src/people/store.ts`):
- `LocalEncryptedFileStore` — fully offline, AES-256-GCM, scrypt-derived key
  from a user passphrase. No passphrase recovery mechanism by design (a
  recoverable passphrase is a weaker passphrase) — see the backup-runbook gap
  noted in ROADMAP.md.
- `BitwardenSecretsPeopleStore` — delegates encryption-at-rest and backup to
  Bitwarden Secrets Manager, via the same `bws` CLI convention already used
  for the single-profile `PiiSource`.

## Broker adapter status

See `docs/BROKER_STATUS.md` for the live, per-broker, honestly-reported
status (which have working search, which are anti-bot-blocked, which are
login-gated/out of scope for automation).

## Keeping this current

When a real architectural decision is made (not just a bug fix), add it to
"Key decisions" above with the same rationale-first format. If the decision
is narrow/one-off rather than structural, a lighter-weight ADR entry (see
`docs/adr/`, to be created if this pattern proves useful) may fit better than
expanding this file indefinitely.

## Rules for every search

- A blocked, failed, stopped, or partly finished search never proves that a listing is gone (`isInconclusiveSearch()`).
- An adapter calls `assertPageLoaded()` before it reports that a page shows no results. An error page is not an empty result. After a challenge, it passes the status of the page that is shown now (`currentPageStatus()`), not of the first request. After a sent form, it also counts answers that arrive in the background (`submittedFormStatus()`). FlareSolverr can report a failed page as loaded, and that cannot be recognized.
- If a later results page fails, the search keeps what it found but counts as partly finished (`isCutShort()`). An adapter must return the list from `collectPaginatedCandidates()` itself, not a copy. If a solver read the first page, it must read the other pages too.
- Background jobs follow the same name-only setting as manual runs (`createWorkerBrowserActions()`).
- Every job that contacts a broker checks the exclusion list when it runs, not only when it is queued. After a slow step, such as opening a browser, it reads the vault and checks again (`requireJobPerson()`).
- The run log leaves out error details, because a browser error can repeat what was typed into a form (`JsonlRunLogger`).
