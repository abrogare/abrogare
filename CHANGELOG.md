# Changelog

All notable releases of **Abrogare** are documented in this ledger.

## [Unreleased]

### Added
- With IMAP set up, Abrogare saves a copy of each letter it sends in your Sent folder, unless your mail provider already did. This is the only change it makes to your mailbox. The copies contain the personal details in the letter.
- If the mail server gives no clear answer, Abrogare looks for the letter in Sent and records it as sent if it is there.
- **Test IMAP** shows which Sent folder will be used.

### Changed
- **API:** `POST /api/people/:id/brokers/:brokerId/email-send` now requires the `previewId` returned by `email-draft`. Without a current one it answers `409` and sends nothing.

### Fixed
- A search that is blocked, fails, is stopped, or only partly finishes no longer marks a listing as removed, clears a match that waits for your review, or replaces the status of a request you sent. In the background, it is tried again later.
- A broker page that fails to load no longer counts as "no listing found". The exception is a failed page that FlareSolverr reports as loaded.
- Background searches and web opt-outs now follow the name-only search setting.
- Excluding a broker also stops its queued searches, letters, confirmation links, and re-checks. One that has already started cannot be stopped.
- The run log no longer keeps the details of an error, because they could repeat what was typed into a broker's form. Entries from older versions are not changed.
- A sync keeps every record you marked as "not a match", also if the broker gives the records no link.
- One confirmation or queued job sends at most one email to a broker, also when a manual and a background send overlap (#171, #174).
- A queued follow-up is dropped if its request was answered, resolved, or replaced, and a send no longer overwrites a newer status (#169). Follow-ups that an older version queued are not sent. If their request is still open, they show as failed in the queue, and reminders that are still due are queued again.
- If the mail server gives no clear answer, Abrogare says that the letter may have been sent and asks before sending it again.
- The daily limit counts every letter that Abrogare sent in the last 24 hours, including ones still being sent and several to the same broker. A queued letter that hits the limit is tried again later instead of failing at once.
- A reminder sent for an old request no longer blocks the reminder for the request that replaced it.

## Abrogare v0.2.1 (2026-12-22)

> *Privacy as a Right.* — Local-first, zero-knowledge personal data-broker removal (`AGPL-3.0`).

### Catalog & Verification Ledger

| Metric | Verified Count |
| --- | --- |
| Total Built-In Brokers | **796** (47 Tier A + 749 Tier B statutory registries) |
| Tier A Searchability Breakdown | **22** live-searchable · **13** family-cascade/paywalled · **9** WAF/CAPTCHA-gated · **3** offline |
| Direct Non-Broker Defenses | **22** official HTTPS modules |
| Statutory Jurisdictions | **27** |
| Canonical Catalog Digest (SHA-256) | `c67ba09c9de13dcf9fb461757e43c2e50a3079ed1b1695a48a88de85d4e45642` |

### Zero-Knowledge Sync, Vault & Self-Hosting

- **web:** use static User-Agent in update checker (CodeQL #54) (#153) (`a61dbc5`)

### Other Improvements & Fixes

- **desktop:** Windows NSIS-only packaging with $INSTDIR process-lock release hooks (#156) (`22e3431`)

**Full commit diff:** https://github.com/abrogare/abrogare/compare/v0.2.0...v0.2.1

### Supply-Chain Verification
- Multi-arch GHCR images (`ghcr.io/abrogare/abrogare:v0.2.1`) are signed with keyless Sigstore Cosign and attested with SLSA Build Provenance + CycloneDX SBOM.
- Desktop in-app updates (`latest.json`) are verified with Tauri Ed25519 minisign signatures.
- Release source archive and `SHA256SUMS.txt` are signed with keyless Sigstore Cosign (`SHA256SUMS.txt.sigstore.json`) and accompanied by SLSA provenance (`*.intoto.jsonl`).
- Zero telemetry, zero central PII server, zero paid CAPTCHA APIs.

### Code signing policy
- Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/) *(Windows Authenticode enrollment in progress)*.
- **Committers and reviewers:** [abrogare organization members](https://github.com/orgs/abrogare/people) · **Approvers:** [abrogare organization owners](https://github.com/orgs/abrogare/people?query=role%3Aowner).
- **Privacy policy:** This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. Full policy: [SECURITY.md#code-signing-policy](https://github.com/abrogare/abrogare/blob/main/SECURITY.md#code-signing-policy).

## Abrogare v0.2.0 (2026-12-22)

> *Privacy as a Right.* — Local-first, zero-knowledge personal data-broker removal (`AGPL-3.0`).

### Catalog & Verification Ledger

| Metric | Verified Count |
| --- | --- |
| Total Built-In Brokers | **796** (47 Tier A + 749 Tier B statutory registries) |
| Tier A Searchability Breakdown | **22** live-searchable · **13** family-cascade/paywalled · **9** WAF/CAPTCHA-gated · **3** offline |
| Direct Non-Broker Defenses | **22** official HTTPS modules |
| Statutory Jurisdictions | **27** |
| Canonical Catalog Digest (SHA-256) | `c67ba09c9de13dcf9fb461757e43c2e50a3079ed1b1695a48a88de85d4e45642` |

### Live Broker Adapters & Catalog

- **catalog:** scheduled CA CPPA sync, staleness reminders, and dual-DoH DNS audit (Spec 025) (#145) (`d000b2b`)

### Zero-Knowledge Sync, Vault & Self-Hosting

- **mcp:** universal local MCP access across Desktop, Docker, and CLI installs (Spec 026) (#147) (`25c31fb`)
- **site:** above-the-fold broker directory lookup & clean Direct Defenses reference (#138) (`77227c2`)
- **core,web,security:** autonomous opt-out pipeline, channel router, SLA engine, and pagination (Spec 023) (#140) (`8bfc2d5`)
- **core,web,security:** encrypted SQLite operational engine, unlimited listings, and durable job queue (Spec 022) (#139) (`c6ebfae`)
- **web,core:** persistent vault match review queue & Web UI declutter (Spec 021) (#137) (`ced8348`)
- **email,mcp:** email setup UX polish, reference-only MCP setup tools, and EMAIL_SETUP guide (Spec 020) (#136) (`0ba90b8`)
- **ci,site:** remove TOCTOU check in cut-release and include .well-known on GitHub Pages (#133) (`baeb730`)

### Security & Supply-Chain Hardening

- **core:** silent desktop browser solver (--headless=new) and system Chromium fallback (Spec 024) (#144) (`5e75632`)
- **security,tests:** add security assurance case and enforce >=80% statement coverage (#134) (`f82bc5e`)

### Other Improvements & Fixes

- **desktop:** Ed25519-signed in-app updater & on-demand update checking (Spec 027) (#148) (`86e460e`)
- **deps:** override parse5 to >=8.1.1 (GHSA-wp8c-jm64-5g84) (#146) (`83a15d1`)
- **desktop:** strip Windows verbatim \?\ path prefix before spawning Node 22 desktop-host (#143) (`a51f256`)

**Full commit diff:** https://github.com/abrogare/abrogare/compare/v0.1.0...v0.2.0

### Supply-Chain Verification
- Multi-arch GHCR images (`ghcr.io/abrogare/abrogare:v0.2.0`) are signed with keyless Sigstore Cosign and attested with SLSA Build Provenance + CycloneDX SBOM.
- Release source archive and `SHA256SUMS.txt` are signed with keyless Sigstore Cosign (`SHA256SUMS.txt.sigstore.json`) and accompanied by SLSA provenance (`*.intoto.jsonl`).
- Zero telemetry, zero central PII server, zero paid CAPTCHA APIs.

## Abrogare v0.1.0 (2026-12-18)

> *Privacy as a Right.* — Local-first, zero-knowledge personal data-broker removal (`AGPL-3.0`).

### Catalog & Verification Ledger

| Metric | Verified Count |
| --- | --- |
| Total Built-In Brokers | **796** (47 Tier A + 749 Tier B statutory registries) |
| Tier A Searchability Breakdown | **22** live-searchable · **13** family-cascade/paywalled · **9** WAF/CAPTCHA-gated · **3** offline |
| Direct Non-Broker Defenses | **22** official HTTPS modules |
| Statutory Jurisdictions | **27** |
| Canonical Catalog Digest (SHA-256) | `c67ba09c9de13dcf9fb461757e43c2e50a3079ed1b1695a48a88de85d4e45642` |

### Live Broker Adapters & Catalog

- **identity,release:** Abrogare native release engine, 5-pillar catalog audit, and civic-editorial brand identity (#121) (`afe937e`)
- **brokers:** declarative Tier A adapter engine & 47-broker expansion (Spec 014) (#104) (`eec52a5`)
- **catalog:** multi-state statutory registry fusion & 749-broker master catalog (Spec 013) (#103) (`ba9af98`)
- two-tier broker catalog (625 CalPrivacy registry + custom brokers + Directory UI) (#92) (`6d113f5`)
- **spokeo:** validate listing URL and fail closed on lazy reCAPTCHA v2 (#90) (`ed5c83a`)
- **brokers:** expand live search coverage with 4 new US broker adapters (Spec 002) (#71) (`ad689bf`)
- per-broker request throttling, family spacing, and rate-limit cooldown circuit breaker (#65) (`452d435`)
- **brokers:** Turnstile callback support and solver-backed search for InfoTracer & BeenVerified (#64) (`f6c751a`)
- **brokers:** BeenVerified & That'sThem live search, ClustrMaps stub, and recon fixes (#60) (`c89ab3b`)

### Privacy, Anti-Enrichment & Matching

- **brokers,scheduler,privacy:** resolve issues #111, #112, #113, #114, and #123 (#129) (`60fbd70`)
- **privacy:** Anti-Enrichment & Observed-Only Disclosure Gate (Spec 011) (#98) (`5e695bb`)
- maiden / former names & name aliases with bounded search and AKA scoring (Spec 008) (#95) (`e9b9dd4`)
- **core:** improve relative-based candidate matching across middle initials and wrong ages (#81) (`0e81deb`)
- **address:** add offline USPS Pub 28 standardization and opt-in US Census Geocoder verification (#56) (`082cdd2`)
- **matching:** enforce minimum evidence denominator and corroboration gate (#54) (`7e6b180`)
- **matching:** add persistent 'Not me' dismissals and cross-broker doppelgänger scoring (#52) (`b914be6`)

### Statutory Compliance, Email & Verification

- **onboarding:** guided onboarding, encrypted backup/restore, zero-PII .ics calendar, & Privacy Shield (Spec 016) (#106) (`4bf99e5`)
- **verification:** full-loop verification, proof artifacts, cascade suppression, & escalation (Spec 015) (#105) (`5035dc7`)
- **dashboard:** Privacy Command Dashboard, Needs You inbox, & unattended scheduler (Spec 009) (#96) (`179b5a4`)
- first-class CalPrivacy / CPPA, CCPA/CPRA, and California Delete Act compliance (Spec 007) (#94) (`b4253ea`)
- **email:** automated TLS SMTP sending, per-broker aliases, and read-only IMAPS reply polling (#63) (`73b4510`)
- **email:** add household authorizationRole (self, minor_child, authorized_adult) for truthful deletion letters (#57) (`df6171f`)

### Zero-Knowledge Sync, Vault & Self-Hosting

- **web,site,docs:** match Docker WebUI styling to abrogare.org theme and make Docker docs host-agnostic (#127) (`2b12fbd`)
- **sync:** add free zero-knowledge E2EE BYO sync & Ed25519 signed catalog manifest (Spec 017) (#120) (`d712716`)
- **site:** add zero-backend abrogare.org static website & GitHub Pages workflow (Spec 018) (#119) (`bc9212c`)
- **docker:** default solver sidecar LOG_LEVEL to error to prevent PII search URLs in container logs (#116) (`fb57247`)
- **core,web:** Spec 016c Waves 2 & 3 completion — IMAPS confirmation links, encrypted proofs, 22-module Privacy Shield, & mock-broker E2E (#115) (`df57b06`)
- **web:** Spec 016b consumer UI parity & Playwright Chromium HTTPS E2E (#110) (`14d94c3`)
- **docker:** install tzdata, trim onnxruntime-node bloat, verify FlareSolverr deadline, & enrich system status (#109) (`1e147e4`)
- **docker:** pass TZ environment variable to abrogare service in compose.yml (#102) (`276e29c`)
- built-in in-app scheduler for search-only re-scans and IMAPS reply sync (Spec 006) (#93) (`096d5f4`)
- **tls:** use NODE_EXTRA_CA_CERTS in healthcheck and in-memory certs in TLS round-trip tests (#91) (`99703d0`)
- **mcp:** add Tier 1 PII-free MCP server (stdio + opt-in HTTP, Spec 004) (#89) (`2c1fb41`)
- **core,web,docker:** guard built-in solver on Linux kernels < 3.17 and pass OPTOUTOS_BUILTIN_SOLVER in compose (#78) (`1719c9f`)
- **core,web,docker:** built-in out-of-the-box Cloudflare/Turnstile solver (Spec 003) & That'sThem 2026 DOM fix (#76) (`4547ef7`)
- **intelius,web:** handle clean 404 empty pages and add PII-free audit export (#74) (`f0d2ace`)
- **web:** avoid awkward possessive apostrophe-s in relationship preview (#67) (`cd1f479`)
- **web:** clarify relationship direction, refresh status after unlock, and fix Needs Solver filter (#66) (`38def92`)
- **web,docker:** fix Settings modal styling and support OPTOUTOS_DATA_DIR bind mounts (#59) (`c8c6341`)
- **web:** add encrypted Settings modal (solvers, paywall bypass, timeout) and accessible tooltips (#55) (`ac45753`)
- **tls:** enable HTTPS by default with persisted self-signed certs and BYO PEM support (#51) (`9ff2e00`)
- **docker:** support configurable OPTOUTOS_PUBLISH_HOST, custom port, and explicit LAN HTTP origins (`458d7a1`)
- **docker:** lock Dockerfile Playwright image to exact playwright@1.66.0 with CI regression test (`2122b5c`)
- add Docker / Rancher Desktop container packaging and opt-in host/origin config (`5c9e9a5`)

### Security & Supply-Chain Hardening

- **security,ci:** enforce OpenSSF Best Practices, OSPS Baseline, SBOM, fuzzing, and code-scanning fixes (#128) (`e873662`)
- **desktop:** add Spec 019 native Tauri 2 desktop wrapper and 3-OS CI build matrix (#126) (`265042a`)
- **compliance,ci:** add LA & OK Jan 1, 2027 state privacy statutes with local effective-date guards and OpenSSF Scorecard (#125) (`c021aed`)
- **solver:** Spec 012 — built-in local ONNX reCAPTCHA v2 solver & optional FOSS sidecar (#101) (`f62d515`)
- **security:** resolve 15 CodeQL security-extended alerts across core and web (#87) (`83bd00c`)
- **ci:** free runner disk space before multi-arch GHCR build (#82) (`4f058c2`)
- **ci,docs:** add multi-arch GHCR publish workflow and refresh README & SECURITY.md for public launch (#80) (`bc00036`)
- **sdlc:** add repo-native AI SDLC, Spec-First SDD, and deterministic harness (#69) (`6e31fc7`)
- **security:** harden store durability, concurrency, CLI/Web parity, and PII redaction (#61) (`81a2b2e`)
- **security:** enforce CIS Docker & DISA ASD STIG hardening and solver resilience (#53) (`fb3974b`)
- **ci:** avoid pipefail SIGPIPE with grep -q and smoke-test LAN origin in Docker CI (`5734490`)
- add CI leak-check guardrail and match-gated email deletion workflow (#9) (`043cd93`)

### Supply-Chain Verification
- Multi-arch GHCR images (`ghcr.io/abrogare/abrogare:v0.1.0`) are signed with keyless Sigstore Cosign and attested with SLSA Build Provenance + CycloneDX SBOM.
- Release source archive and `SHA256SUMS.txt` are signed with keyless Sigstore Cosign (`SHA256SUMS.txt.sigstore.json`) and accompanied by SLSA provenance (`*.intoto.jsonl`).
- Zero telemetry, zero central PII server, zero paid CAPTCHA APIs.

## [Unreleased]

### Added
- **Native Tauri 2 Desktop Packaging (Spec 019):** Cross-platform Windows (`.msi`, `.exe`), macOS (`.dmg`), and Linux (`.deb`, `.rpm`, `.AppImage`) desktop installers bundling the local HTTPS engine with OS-native process cleanup, strict WebView navigation allowlist (including zero-credential `mailto:` handoff), owner-only `0700` data directories, and per-bundle `SHA256SUMS.txt` manifests.
- **Public Static Website (`https://abrogare.org/`, Spec 018):** Zero-cookie, zero-tracker static directory of all 796 brokers, 22 Direct Defenses (Privacy Shield), 25 statutory privacy-law jurisdictions (including LA & OK Jan 1, 2027), and RFC 9116 `/.well-known/security.txt`.
- **OpenSSF Best Practices & OSPS Baseline Compliance:** Property-based security fuzzing (`fast-check`), CycloneDX SBOM attestation (`actions/attest-sbom`) alongside Cosign + SLSA provenance on GHCR images, OpenSSF Scorecard workflow, `.github/CODEOWNERS`, `GOVERNANCE.md`, `docs/API_REFERENCE.md`, and `docs/OPENSSF_COMPLIANCE.md`.
- **BYO Zero-Knowledge E2EE Sync (Spec 015):** Folder (Syncthing/iCloud), WebDAV, and pure-Node S3 SigV4 encrypted vault sync using AES-256-GCM + OWASP scrypt.
- **Ed25519 Signed Catalog Manifests (Spec 016):** Cryptographic provenance and fail-closed verification for broker catalog updates.
- **Verified Web UI Theme & Host-Agnostic Docker Packaging:** Restyled Web UI matching `abrogare.org` visual identity (`#0b0d11` / `#d4a259` / `#2db88a`) and host-agnostic container stack (`compose.yml`).

### Security
- **Resolved transitive `css-what` advisories (`GHSA-4x64-245j-54h4`, `GHSA-2xp8-p559-r942`, `GHSA-9j36-46c5-8qff`):** Overrode `css-what` to `>=8.1.0` and tightened CI `npm audit` from `high` to `moderate`.
- **Pinned all `Dockerfile` base images by immutable `@sha256` OCI index digest** and enforced top-level `permissions: {}` across every GitHub Actions workflow.
- **Enforced strict fail-closed Unix `0700` data-directory permissions** and full process-group termination on desktop shutdown.
