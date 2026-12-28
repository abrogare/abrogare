# Security Benchmarks & Hardening Matrix

Abrogare targets practical compliance with applicable controls from the **CIS Docker Benchmark (v1.6 / v1.7)**, the **DISA Application Security and Development (ASD) STIG (V6R5)**, and the **DISA Container Platform SRG**. For privacy & statutory compliance (**CalPrivacy / CPPA, CCPA/CPRA, and California Delete Act SB 362 / AB 883**), see the companion first-class [Privacy & Statutory Compliance Matrix](PRIVACY_COMPLIANCE.md). Because Abrogare is a single-household self-hosted tool (not a multi-tenant cloud SaaS), controls that depend on external enterprise PKI or kernel host tuning are explicitly labeled as **Host / Operator Responsibility** or **N/A** rather than overstated.

## 1. CIS Docker Benchmark (v1.6 / v1.7)

| Control | Requirement | Status | Implementation in Abrogare |
|---|---|---|---|
| **4.1** | Create a non-root user for the container | **Implemented** | `Dockerfile` runs as `USER pwuser` (Playwright's non-root user); `/data` is owned by `pwuser`. |
| **4.6** | Add `HEALTHCHECK` instructions to container images | **Implemented** | `Dockerfile` defines `HEALTHCHECK` calling `node /app/apps/web/dist/healthcheck.js` (supports TLS + HTTP). |
| **4.7** | Do not use update instructions alone in `Dockerfile` | **Implemented** | Base image is pinned (`mcr.microsoft.com/playwright:v1.66.0-noble`); no floating `apt-get update` layers. |
| **4.9** | Use `COPY` instead of `ADD` in `Dockerfile` | **Implemented** | Only `COPY` is used; `bws` binary is downloaded with pinned SHA-256 verification (`sha256sum -c`). |
| **5.3** | Restrict Linux kernel capabilities within containers | **Implemented** | `compose.yml` sets `cap_drop: [ALL]` on `abrogare`, `flaresolverr`, and `byparr` (CI-verified with Playwright). |
| **5.7** | Do not map privileged ports (< 1024) inside containers | **Implemented** | Container listens on unprivileged port `4173`. |
| **5.10** | Restrict memory usage for container | **Implemented** | `compose.yml` sets `mem_limit: "2g"` (`1g` for solver sidecars) and `shm_size: "1gb"` for Chromium. |
| **5.12** | Mount the container's root filesystem as read-only | **Implemented** | `compose.yml` sets `read_only: true` with `tmpfs: [/tmp:rw,noexec,nosuid,size=256m]`; mutable state lives only on `/data` (CI-verified with Playwright Chromium). |
| **5.15** | Do not share the host's process namespace (`--pid=host`) | **Implemented** | Default isolated PID namespace + `init: true` (`tini`) to reap zombie Chromium child processes. |
| **5.25** | Restrict container from acquiring additional privileges | **Implemented** | `security_opt: [no-new-privileges:true]` on every service. |
| **5.28** | Confirm cgroup PIDs limit is used | **Implemented** | `pids_limit: 512` on Abrogare (`256` on sidecars). |
| **5.31** | Do not mount the Docker socket inside containers | **Implemented** | Never mounted; Abrogare has zero Docker API access. |
| **1.x / 2.x** | Docker daemon & host OS hardening (userns-remap, TLS daemon, AppArmor/seccomp) | **Operator** | Configured on the Docker host / container engine (Linux host, Docker Desktop, Rancher Desktop, Podman, or home appliance). |

## 2. DISA Application Security and Development (ASD) STIG (V6R5)

| STIG ID | Severity | Requirement | Status | Implementation in Abrogare |
|---|---|---|---|---|
| **V-222388** | CAT II | Invalidate session identifiers upon logout | **Implemented** | `POST /api/lock` wipes passphrase, `sessionToken`, `bwsUnlocked`, and in-memory `runJobs`, and expires `abrogare_session` (`Max-Age=0`). |
| **V-222389** | CAT II | Terminate inactive sessions after 15 minutes | **Implemented** | Sliding inactivity auto-lock defaults to `15` minutes (`ABROGARE_SESSION_IDLE_MINUTES`); pauses only while a broker run is actively executing. An open browser tab checks for a lock at the deadline and at least every 60 seconds, then closes and clears every dialog without any user action. |
| **V-222445** | CAT II | Log session termination events without exposing PII | **Implemented** | Auto-lock emits a non-PII stderr audit notice (`Session auto-locked after 15m of inactivity`); `.runs.jsonl` never stores names, emails, phones, or URLs. |
| **V-222543** | CAT II | Use strong memory-hard KDF & FIPS-grade encryption at rest | **Implemented** | AES-256-GCM with fresh 12-byte nonces and `scrypt` (`N=32768, r=8, p=1` = 32 MiB/derivation, OWASP minimum); legacy `N=16384` stores decrypt and upgrade transparently on next save. |
| **V-222576** | CAT II | Protect session cookies with `HttpOnly` | **Implemented** | `abrogare_session` is issued with `HttpOnly; SameSite=Strict; Path=/api`. |
| **V-222577** | CAT II | Protect session cookies with `Secure` over TLS | **Implemented** | `Secure` attribute is automatically added whenever TLS is enabled (`ABROGARE_TLS=auto` default) or request URL is `https://`. |
| **V-222582** | CAT II | Generate cryptographically random high-entropy session IDs | **Implemented** | 256-bit `crypto.randomBytes(32).toString("base64url")`, verified with `crypto.timingSafeEqual`. |
| **V-222596** | CAT I | Encrypt sensitive data in transit (TLS 1.2+) | **Implemented** | Default HTTPS (`ABROGARE_TLS=auto`) with `minVersion: "TLSv1.2"`, ECDSA P-256 cert + `0600` key, or BYO CA/Let's Encrypt PEM. |
| **V-222600** | CAT II | Prevent MIME-type sniffing and referrer leakage | **Implemented** | `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `COOP: same-origin`, `CORP: same-origin`. |
| **V-222602** | CAT I | Protect against XSS / script injection | **Implemented** | Strict CSP (`default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'`); zero `innerHTML` with untrusted broker data (`textContent` / DOM nodes only). |
| **V-222603** | CAT II | Protect against Cross-Site Request Forgery (CSRF) | **Implemented** | `SameSite=Strict` session cookie + `Origin` allowlist + `Sec-Fetch-Site: cross-site` rejection + required `Origin` header on LAN/remote deployments (`ABROGARE_ALLOWED_ORIGIN`). |
| **V-222606** | CAT II | Prevent caching of sensitive pages/API responses | **Implemented** | `Cache-Control: no-store` enforced on every `/api/*` response. |
| **V-222609** | CAT II | Protect against clickjacking | **Implemented** | Both `X-Frame-Options: DENY` and CSP `frame-ancestors 'none'`. |
| **V-222555** | CAT II | Do not hardcode credentials or secrets in source/images | **Implemented** | Runtime-only `BWS_ACCESS_TOKEN`; automated `repo-hygiene.test.ts` + GitHub CodeQL + Dependabot guard against leaks and vulnerable deps. |

## 3. DISA Database SRG (V2R10 / V3R1) & OWASP SQLite Defense-in-Depth

Because SQLite is an embedded in-process library rather than a networked DBMS server, neither CIS nor DISA publishes a standalone SQLite Benchmark/STIG (CIS DB benchmarks cover PostgreSQL, MySQL, MariaDB, Oracle, SQL Server, and MongoDB). Abrogare maps every applicable control from the **DISA Database Security Requirements Guide (DB SRG)**, **DISA ASD STIG V6R5**, and **OWASP ASVS V5.3 / V6** to `<storePath>.engine.db` (`packages/core/src/engine-db/`):

| Control / SRG ID | Requirement | Status | Implementation in Abrogare |
|---|---|---|---|
| **SRG-APP-000428 / 000429 / V-222543** | Encrypt sensitive PII at rest with strong authenticated crypto & key separation | **Implemented** | Every PII-bearing payload in `observed_listings`, `broker_events`, `email_messages`, `open_email_sends`, and `jobs` is encrypted with **AES-256-GCM** using fresh 96-bit CSPRNG IVs and row-bound AAD (`table\|rowId\|personId\|brokerId`). Lookup columns (`candidate_id`, `dedupe_key`) store **128-bit keyed HMAC-SHA256 digests** so URL/name-slug IDs never appear in plaintext in `.engine.db` or active WAL/SHM sidecars. The 256-bit `engineDbKey` lives strictly inside the scrypt+AES-256-GCM household vault, never leaves via API/MCP, and is zeroed (`Buffer.fill(0)`) on close/lock. |
| **SRG-APP-000243 / NIST SC-4** | Restrict OS file permissions & overwrite deleted storage pages | **Implemented** | Parent directory created `0700`; `.engine.db`, `-wal`, and `-shm` enforced `0600` (POSIX) on open and close; **`PRAGMA secure_delete = ON`** zeroes freed B-tree pages on update/delete; `PRAGMA wal_checkpoint(TRUNCATE)` consolidates WAL on close. |
| **SRG-APP-000251 / V-222610 / ASVS V5.3.4** | Eliminate SQL injection & enforce strict query/input bounds | **Implemented** | 100% static parameterized prepared statements (`?` bindings), `enableDoubleQuotedStringLiterals: false`, strict ID allowlist regex (`^[A-Za-z0-9._:-]{1,128}$`), `limit` clamped `1..500`, `/timeline` listing pagination (`listingsLimit` 1..1000, `listingsOffset`), raw request body byte limit enforced **before** `JSON.parse` (`20 KiB` body / `16 KiB` payload -> `HTTP 413`), and strict `^[A-Z0-9_]{1,64}$` enum sanitization on error/summary codes. |
| **SRG-APP-000246** | Prevent storage & resource exhaustion | **Implemented** | `PRAGMA max_page_count = 262144` (~1 GiB ceiling), `PRAGMA busy_timeout = 5000`, `PRAGMA temp_store = MEMORY` (zero temp files on disk; CIS Docker `--read-only` safe). |
| **SQLite Defense-in-Depth (OWASP)** | Disable dynamic extension loading & untrusted schema execution | **Implemented** | Opened via Node.js built-in `node:sqlite` (`DatabaseSync`) with **`allowExtension: false`**, **`enableForeignKeyConstraints: true`**, **`PRAGMA trusted_schema = OFF`**, and **`PRAGMA cell_size_check = ON`** (verified in unit tests and CI's CIS-hardened Docker smoke test). |
| **SRG-APP-000095 / V-222445** | Non-PII operational audit trail | **Implemented** | All state transitions and job failures record structured non-PII event/error codes in `broker_events` and `.runs.jsonl` without logging PII or credentials. |
| **V-222610 / ASVS V12.6 (SSRF & Pagination Bounds)** | Defend outbound autonomous fetching (pagination & email confirmation links) against SSRF, phishing, and infinite loops | **Implemented** | Multi-page search pagination (`pagination.ts`) enforces same-origin HTTPS-only next-link validation, visited-URL cycle detection, and hard caps (`5` default / `10` max pages, `500` candidates). Autonomous email confirmation-link clicking (`validateBrokerConfirmationUrl`) enforces `https:`, forbids embedded credentials and IP/localhost/RFC1918/link-local hosts, and restricts targets to the broker's registrable domain or allowlisted privacy portals — re-validated at both enqueue and execution time. |
| **Network DB Auth / TLS / Listener / RBAC Controls** | Client-server listener hardening (`pg_hba`, DB TLS, DB user accounts) | **N/A (Eliminated by Architecture)** | Embedded in-process `node:sqlite` opens zero TCP sockets, zero DB network listeners, and zero separate DB daemon accounts. |

## 4. Known Remaining Hardening Backlog

- **Encrypted `.runs.jsonl` audit log option** — currently `.runs.jsonl` is strictly PII-free (statuses, timestamps, broker IDs, error codes only), so it remains plaintext for easy troubleshooting. Optional at-rest log encryption can be added if desired.
- **Dedicated non-shared Docker network** — when running alongside other container stacks on the same host, keep Abrogare and its solver sidecar on their own isolated Compose bridge network rather than a shared stack network, and never publish FlareSolverr/Byparr port `8191` to the LAN.
- **Multi-user RBAC / MFA** — out of scope for a single-household local/LAN vault (use Bitwarden Secrets Manager + reverse proxy with Authentik/Authelia/Tailscale if exposing beyond a trusted LAN).
