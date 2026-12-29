# Abrogare External Interface & API Reference

Authoritative reference documentation for every external interface exposed by Abrogare (HTTP REST API, CLI flags, environment variables, MCP server tools, and encrypted file/sync schemas), satisfying OpenSSF Best Practices `[documentation_interface]` and OSPS Baseline `OSPS-SA-02.01`.

> **Security model:** Abrogare binds strictly to loopback (`127.0.0.1:4173`) by default over TLS (`ABROGARE_TLS=auto`), authenticates unlocked sessions with `HttpOnly; SameSite=Strict; Secure` cookies, enforces strict `Origin` validation on state-changing requests, and returns `423 Locked` on vault routes while locked.

---

## 1. CLI & Runtime Entrypoints

| Command | Purpose | Exit Codes |
|---|---|---|
| `node apps/web/dist/cli.js` | Starts the local HTTPS Web UI + REST API server | `0` clean shutdown (`SIGINT`/`SIGTERM`), `1` startup/config error |
| `node apps/web/dist/desktop-host.js` | Loopback Tauri desktop sidecar host; prints one JSON readiness line (`{"status":"ready","port":...,"token":...}`) on stdout | `0` clean shutdown, `1` bind/config error |
| `node apps/web/dist/healthcheck.js` | Container `HEALTHCHECK` probe against `/api/health` | `0` healthy (`200 OK`), `1` unhealthy |
| `npm run verify` | Full local verification gate (build, Rslint, `tsc --noEmit`, Vitest suite, `node --check` on scripts & browser JS) | `0` all passing, non-zero on failure |
| `npm run build:site` | Builds the zero-backend static website (`site/dist`) from `@abrogare/core` | `0` success, non-zero on failure |
| `npm run catalog:audit` | Runs deterministic catalog integrity audit across Tier A & Tier B registries | `0` clean, non-zero on drift |

---

## 2. Environment Variables

All `ABROGARE_*` variables also honor legacy `OPTOUTOS_*` aliases where documented in `.env.example`.

| Variable | Default | Description |
|---|---|---|
| `ABROGARE_WEB_HOST` | `127.0.0.1` (`0.0.0.0` inside Docker) | Bind address for the local HTTP(S) server |
| `ABROGARE_WEB_PORT` | `4173` | Listening TCP port (`0` selects an ephemeral port in desktop mode) |
| `ABROGARE_WEB_STORE_PATH` | `./data/household.enc.json` (`/data/household.enc.json` in Docker) | Path to the AES-256-GCM + OWASP scrypt encrypted household vault |
| `ABROGARE_TLS` | `auto` | `auto` (ECDSA P-256 self-signed or custom cert/key), `on` (require TLS), or `off` (only behind a local TLS reverse proxy) |
| `ABROGARE_TLS_DIR` | `<store-dir>/tls` | Directory storing persisted `server.crt` and `server.key` (`0600`) |
| `ABROGARE_TLS_CERT` / `ABROGARE_TLS_KEY` | *(unset)* | Optional custom PEM certificate and private key paths |
| `ABROGARE_TLS_SANS` | *(unset)* | Comma-separated additional DNS/IP Subject Alternative Names for auto-generated cert |
| `ABROGARE_ALLOWED_ORIGIN` | *(auto loopback)* | Exact allowed `https://<host>:<port>` origin when accessed over LAN or reverse proxy |
| `ABROGARE_SESSION_IDLE_MINUTES` | `15` | Auto-lock idle timeout in minutes (`0` disables auto-lock; DISA STIG V-222389) |
| `BWS_ACCESS_TOKEN` / `ABROGARE_BWS_SECRET_ID` | *(unset)* | Optional Bitwarden Secrets Manager runtime vault backend |
| `ABROGARE_BUILTIN_SOLVER` | `1` (enabled) | Set `0` to disable the built-in on-demand patchright Turnstile/anti-bot solver |
| `FLARESOLVERR_URL` | *(unset)* | Optional local/RFC1918 FlareSolverr or Byparr `/v1` endpoint (SSRF-validated) |
| `FLARESOLVERR_TIMEOUT_MS` | `90000` | Global solver challenge timeout in milliseconds (clamped `10000`–`300000`) |
| `TURNSTILE_SOLVER_URL` | *(unset)* | Optional local self-hosted Turnstile solver override (SSRF-validated) |
| `ABROGARE_RECAPTCHA_MODEL_PATH` | `/app/models/recaptcha_cls_s.onnx` | Local ONNX reCAPTCHA v2 tile classifier model path |
| `ABROGARE_MCP_TOKEN` | *(unset)* | Enables `/mcp` Streamable HTTP endpoint with constant-time Bearer token auth |
| `TZ` | `UTC` | Display timezone for scheduler ticks and UI timestamps |

---

## 3. HTTP REST API (`apps/web/src/server.ts`)

### Public / Health & Auth Endpoints

| Method & Path | Auth Required | Response |
|---|---|---|
| `GET /api/health` | None | `200 { status: "ok", service: "abrogare-web" }` — zero-PII liveness probe that never reports lock state |
| `GET /api/unlock/status` | None | `200 { source, locked, sessionActive, storeConfigured, storeExists, storeLabel, idleTimeoutMinutes, expiresAt, idleRemainingMs }`. `sessionActive` is `true` only when the request carries the live session cookie, so it is `false` after another browser takes over the session. `idleRemainingMs` is the time left before idle auto-lock, or `null` when locked or when the idle timeout is off. Polling it does not extend the session. An interactive broker run pauses the idle timer while it is active |
| `POST /api/unlock` | Origin check | Body `{ passphrase }` (plus `confirmPassphrase` on first setup), or no passphrase in Bitwarden mode; sets the `HttpOnly; SameSite=Strict` session cookie (`200`), or returns `401`/`429` |
| `POST /api/lock` | Session (while unlocked) + Origin check | Wipes the in-memory vault session, zeroes credentials, disarms the background scheduler, and expires the session cookie (`200 { locked: true }`) |
| `GET /api/system/status` | Optional (`?probe=1` requires unlocked session) | Non-PII solver availability, broker/catalog counts, active cooldowns (unlocked only), and scheduler status |

### Vault-Protected Endpoints (`423 Locked` while locked, `401` without valid session cookie)

| Group | Routes | Description |
|---|---|---|
| **Dashboard & Brokers** | `GET /api/dashboard`, `GET /api/brokers`, `GET /api/tier-b` | Aggregated broker statuses, 47 Tier A adapters, and 749 Tier B statutory registries |
| **Household & People** | `GET/POST /api/people`, `PUT/DELETE /api/people/:id`, `POST /api/relationships` | CRUD for encrypted household members, former names, emails/aliases, and relationships |
| **Scans & Removals** | `POST /api/runs`, `GET /api/runs`, `GET /api/runs/:id`, `POST /api/runs/:id/cancel` | Execute search-only scans, dry-run previews, or match-gated removals with SSE/polling status |
| **Matches & Anti-Enrichment** | `POST /api/matches/:id/confirm`, `POST /api/matches/:id/not-me`, `POST /api/matches/:id/optout-letter` | Confirm listings, permanently suppress doppelgängers, and generate observed-only statutory letters |
| **Proofs & Escalation** | `GET /api/proofs/:id/image`, `POST /api/escalation/packet` | Decrypt AES-256-GCM before/after PNG proofs and build printable regulator complaint packets |
| **Email Transport & Verification** | `GET/PUT /api/settings`, `POST /api/settings/test-email`, `POST /api/people/:id/brokers/:brokerId/email-draft`, `POST /api/people/:id/brokers/:brokerId/email-send`, `POST /api/people/:id/brokers/:brokerId/confirm-link/{inspect,execute}` | Zero-credential `mailto:`/copy or optional TLS SMTP/IMAPS with domain-verified confirmation-link safety. Each `email-send` needs the `previewId` from `email-draft` (see below) |
| **Broker Replies** | `POST /api/people/:id/brokers/:brokerId/email-sync`, `POST /api/reply-reviews/:replyId/dismiss` | Check the mailbox for replies to one request. When a reply could be about several requests, send `assignReplyId` to apply it to this one, or dismiss it to change none |
| **Scheduler** | `GET/PUT /api/scheduler`, `POST /api/scheduler/run-now` | Configure recurring search-only re-scans and optional keep-running-when-locked policy |
| **BYO E2EE Sync** | `GET/PUT /api/sync/config`, `POST /api/sync/run` | Synchronize AES-256-GCM encrypted vault envelopes over Folder, WebDAV, or S3 SigV4 |
| **Timeline & Durable Engine Queue** | `GET /api/people/:id/brokers/:brokerId/timeline`, `GET /api/engine/queue`, `POST /api/engine/jobs`, `POST /api/engine/jobs/:jobId/{approve,cancel,retry}`, `POST /api/engine/jobs/approve-all` | Query unlimited encrypted SQLite listings, broker lifecycle/SLA timelines, email ledgers, and durable background jobs |
| **Privacy Shield & Jurisdictions** | `GET /api/privacy-shield`, `PUT /api/privacy-shield/:id`, `GET /api/jurisdictions` | Track 22 Direct Defense checklists and query 25 statutory privacy-law jurisdictions |

#### Sending a broker letter

1. `email-draft` returns the letter and a `previewId`. It also returns `sendWarning` if the last letter to this broker may already have been sent, is still being sent, or was only saved now. Show it to the user before sending.
2. `email-send` requires that `previewId`. Each one sends at most one email from this device. Two devices that share a vault can each send before they sync.

| `email-send` answer | Meaning | What to do |
|---|---|---|
| `200` | The letter was sent. `emailRequest` is the request as it is now in the vault. It is missing if the request was removed during the send, or if the vault could not be read again. If the vault was locked in the meantime, the answer has only `sent.sentAt` | Nothing |
| `429` | The daily limit is reached. Each letter that Abrogare handed to the mail server in the last 24 hours counts, including ones still being sent, but not ones without a clear answer. Nothing was sent | Send again later with the same `previewId`. If it is outdated by then, request a new draft |
| `409` | The `previewId` is missing, outdated, or from another member, broker, or kind of letter, or another letter to this broker is being sent. Nothing was sent | Request a new draft |
| `409` from `email-draft` too | The broker is excluded, or a broker with live search covers it. Nothing was sent | Read `error` and follow it. A new draft gets the same answer until then |
| `502` | The mail server refused the letter, or it could not be handed over. Nothing was sent | Read `error`, fix the cause, and send again with the same `previewId` |
| `502` with `emailMayHaveSent: true` | The mail server gave no clear answer | Request a new draft and show its `sendWarning`. Do not send again without asking the user |
| `500` with `emailSent: true` | The letter was sent but not saved to the vault. Each later draft, send, or status change tries to save it again. If the engine database could not record the answer either, nothing is saved automatically: after five minutes, `email-draft` returns a `sendWarning` instead | Do not send again. If the warning appears, let the user record the letter with `email-status` |

For `email_follow_up` jobs, `POST /api/engine/jobs` records which version of the request the job is for and ignores any `requestVersion` from the caller. If the request changes before the job runs, the job sends nothing and ends with `FOLLOW_UP_OUTDATED`. A follow-up that Abrogare 0.2.1 or older queued has no such version. If its request is still open, it sends nothing and fails with `FOLLOW_UP_UNVERIFIED`. **Retry** does not help: check whether the letter was already sent, and queue a new job if it is still needed.

`POST /api/engine/jobs/:jobId/retry` answers `404` for a job with `SEND_SUPERSEDED`. The mail server gave no clear answer about its letter, and the user has since sent another one or marked it as sent.

---

## 4. Model Context Protocol (MCP) Interface (`packages/core/src/mcp/`)

Abrogare exposes a zero-PII MCP server over Streamable HTTP (`/mcp`, Bearer token via `ABROGARE_MCP_TOKEN`) and stdio (`abrogare-mcp`). Every tool response passes through the structural **`assertNoPiiInMcpOutput()`** exfiltration gate before leaving the process:

- `abrogare_list_brokers` — filterable Tier A broker adapters and safe aggregate Tier B / custom catalog counts
- `abrogare_get_system_status` — vault lock state, solver readiness, and boolean SMTP/IMAP readiness
- `abrogare_get_email_setup_status` — non-PII SMTP/IMAP posture plus optional live MX/SPF/DKIM/DMARC DNS check (`checkDns: true`)
- `abrogare_test_email_transport` — live read-only SMTP/IMAPS handshake verification with PII/credential error scrubbing
- `abrogare_get_dashboard_summary` — per-opaque-person coverage, due checks, scheduler state, and statutory compliance deadlines
- `abrogare_get_progress_digest` — strictly zero-PII household removal progress metrics
- `abrogare_get_audit_log` — opaque-person `.runs.jsonl` audit log entries
- `abrogare_run_due_checks` — search-only (`dryRun: true`) due checks returning counts and score bands only
- `abrogare_sync_email_replies` — read-only IMAPS reply sync returning non-PII state transitions. Over HTTP, it first looks in the Sent folder for letters without a clear answer and records the ones it finds as sent
- `abrogare_configure_email_transport` *(opt-in only via `ABROGARE_MCP_ALLOW_SETUP=1`)* — writes validated SMTP/IMAP settings with strictly reference-only password binding (`env` or `bws` UUID)

See [`docs/MCP.md`](./MCP.md) and [`docs/EMAIL_SETUP.md`](./EMAIL_SETUP.md) for setup and client configuration examples.

---

## 5. On-Disk Encrypted Vault & E2EE Sync Envelope Formats

- **Local Vault (`household.enc.json`):** JSON envelope encrypted with **AES-256-GCM**, unique 96-bit CSPRNG IV per write, and **OWASP scrypt** (`N=131072, r=8, p=1`, 256-bit random salt) key derivation. Written atomically via temp-file + `rename` with `0600` file permissions inside `0700` data directories.
- **BYO E2EE Sync Envelope (`SyncEnvelopeV1`):** Authenticated `abrogare-sync-v1` JSON schema containing opaque `deviceId`, monotonic `revision`/`parentRevision`, UTC timestamp, scrypt KDF parameters, and base64 `iv`/`authTag`/`ciphertext`. Outbound transports enforce `serializeVerifiedEncryptedSyncEnvelope()` fail-closed so plaintext files can never leave the host.
