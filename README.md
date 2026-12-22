# Abrogare

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/18366/badge)](https://www.bestpractices.dev/projects/18366)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/abrogare/abrogare/badge)](https://scorecard.dev/viewer/?uri=github.com/abrogare/abrogare)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](./LICENSE)

**Privacy as a Right.**

Free, open-source (AGPL-3.0), local-first personal data-broker removal platform. *(Formerly **OptOutOS** — existing `OPTOUTOS_*` environment variables and `~/.optoutos` encrypted vaults remain supported automatically.)*

### Why the name "Abrogare"?

***Abrogare*** *(Latin: to formally repeal, annul, or revoke by right or law — the root of the English word "abrogate").*

We chose **Abrogare** as a statement of principle: **privacy should be a right, not a favor you ask brokers for or a subscription you rent from a third party.** In practice, outside a few jurisdictions (such as California), most US data brokers face little legal recourse if they relist you later — removals are often temporary until laws change, which is why Abrogare includes scheduled re-checks. The goal is to keep pulling your listings down on your own machine without handing brokers or removal vendors more of your personal data in the process.

---

## Why Abrogare is different

Most commercial data-removal services collect a complete, user-verified profile (addresses, phone numbers, emails, relatives, and aliases) and send broad removal requests across their broker list. Even when done in good faith, mass-sending full profiles creates an unintended side effect: brokers can receive fresh, user-verified data for people they did not previously list or for records that were stale or inaccurate.

**Abrogare takes a local-first, search-first approach:**

1. **No removal request to a searchable broker that does not have you listed.** Every searchable Tier A broker is queried first using allowlisted minimal `searchFields` (`firstName`, `lastName`, and `{ city, state }` only where the site requires it — `street` and `zip` are stripped before `adapter.search()`; secondary former/maiden-name searches automatically omit `addresses`, and an optional **Strict Name-Only Search** setting omits city/state on primary searches too). If no on-device match clears the confidence and evidence gates (`MATCH_CONFIDENCE_THRESHOLD = 0.6`, `MIN_EVIDENCE_WEIGHT = 0.85`), Abrogare fails closed and submits **no removal request**. *(For non-public registry or custom brokers with no public search interface, Abrogare never sends anything automatically — each request requires explicit per-broker user review and acknowledgement.)*
2. **Observed-only Tier A removal requests — never enriching or correcting broker records.** Tier A deletion emails, follow-up emails (bound to the persisted `observedTarget` of the listing originally reviewed), and web-form payloads (`buildObservedFormProfile()`) are built strictly from broker-observed listing fields (`ObservedRemovalTarget`: profile URL, observed name, and observed city/state) plus a reply contact — never from vault-only fields (current married surname when matched on a maiden name, current city/state or state-statute inference when a listing shows an old city/state, typos fixed from your vault, street address, ZIP, DOB, phones, middle name, or relatives). A runtime anti-enrichment boundary guard (`assertAntiEnrichmentBoundary()`) throws before any Tier A email leaves if an unobserved vault field leaks, and web opt-out forms that demand unobserved fields fail closed (`requires_extra_data_approval`, 0 opt-out bytes transmitted) unless explicitly approved for that single listing (`candidateId`).
3. **Zero central PII server (static CI egress sensors + strict CSP).** Your household's personal data stays in your own local encrypted vault (`AES-256-GCM` + `scrypt`) — never uploaded to a removal vendor's servers, with zero telemetry, zero analytics, strict same-origin browser CSP, and static CI sensors checking both server and browser source files against an explicit network-egress allowlist.

| Practice | Typical commercial removal services | Abrogare |
|---|---|---|
| **Brokers that don't list you** | Often included in broad removal sweeps | **No removal request sent** unless an on-device match clears the gate (or you explicitly opt in for a non-public broker) |
| **Data sent per Tier A removal** | Often a broad, user-verified profile (addresses, phones, emails, aliases) | **Broker-observed fields only** — enforced at compile time (`ObservedRemovalTarget`), runtime (`assertAntiEnrichmentBoundary()`), and CI |
| **Stale / misspelled listings** | Often corrected inadvertently with current verified details | **Never corrected or enriched** — references the broker's own URL and observed name/city only; web forms demanding extra fields fail closed |
| **Where your household PII lives** | Vendor's central servers (recurring subscription) | **Your own local encrypted vault** (FOSS, local-first, AGPL-3.0, zero-telemetry CI egress sensor) |

---

## Key principles

1. **Zero central PII server.** Your household store is encrypted locally in your vault with AES-256-GCM + `scrypt` (`N=32768`, 32 MiB/derivation).
2. **Search-first privacy minimization.** Minimal `searchFields` only, local scoring against your household profile, strict fail-closed confidence (`0.6`) and evidence (`0.85`) gates, and withheld sensitive profile fields on deletion emails.
3. **Built-in out-of-the-box challenge handling — zero paid CAPTCHA APIs.** An on-demand, locally run `patchright` browser solver (headed Chromium under ephemeral `Xvfb` with strict SSRF validation and zero access to household vault data) handles Cloudflare JS and Turnstile challenges out of the box on Linux kernels `>= 3.17`, macOS, and Windows. Older Linux kernels (`< 3.17`) are auto-detected and can use the optional internal FlareSolverr sidecar. Paid third-party CAPTCHA APIs (2Captcha, CapSolver, etc.) are permanently banned.
4. **Hardened by default.** The Web UI defaults to HTTPS (`ABROGARE_TLS=auto` with persisted ECDSA P-256 self-signed cert), loopback binding (`127.0.0.1:4173`), `HttpOnly; SameSite=Strict; Secure` session cookies, 15-minute sliding inactivity auto-lock, strict CSP/Origin guards, and CIS-hardened Docker containers (`USER pwuser`, `cap_drop: [ALL]`, `read_only: true`, `no-new-privileges:true`).
5. **PII-free audit logs.** Run logs (`.runs.jsonl`) and one-click **Copy Summary / Export JSON** exports store only UUIDs, broker slugs, statuses, timestamps, candidate counts, and scores — never names, addresses, phones, emails, or profile URLs.

---

## Quick start (Docker — recommended)

Pull the prebuilt multi-arch (`linux/amd64` + `linux/arm64`) container image from GitHub Container Registry and start the hardened Web UI on `https://127.0.0.1:4173`:

```bash
docker compose pull && docker compose up -d
```

Or build locally from source:

```bash
docker compose up -d --build
```

Open `https://127.0.0.1:4173` in your browser, create or unlock your encrypted household store, add your household members (and link relationships), and run a **Search Only** scan across all live-searchable brokers.

- **LAN / self-hosted server deployment (Linux, Docker Desktop, Rancher Desktop, Podman, Proxmox, home servers):** See [docs/DOCKER.md](docs/DOCKER.md) for `ABROGARE_PUBLISH_HOST`, `ABROGARE_ALLOWED_ORIGIN`, persistent `/data` volumes, and Linux kernel `< 3.17` FlareSolverr sidecar fallback.
- **Optional external secrets backends:** Documented in [docs/PEOPLE_STORE.md](docs/PEOPLE_STORE.md) and [docs/DOCKER.md](docs/DOCKER.md) (not required — local passphrase-encrypted vault works out of the box).

### Local Node.js development (Node >= 22.12)

```bash
npm ci
npm run verify      # build, 69-rule Rslint, strict TS7 typecheck, Vitest suite, frontend syntax check
npm run build:site  # generate the zero-tracker static website into site/dist/ (GitHub Pages ready)
npm run web         # start the Web UI on https://127.0.0.1:4173
```

---

## Architecture

```text
packages/core   — two-tier multi-state broker catalog (47 Tier A US people-search
                  adapters — 16 hand-crafted + 31 declarative specs — plus 749 official
                  multi-state Data Broker Registry Tier B entries fused from CA CPPA,
                  TX SOS, & OR DFR + VT 2027 hook + encrypted custom brokers and
                  exclusions), privacy-minimization removal engine, confidence matcher,
                  built-in patchright + external solver abstractions, encrypted multi-person
                  household vault (AES-256-GCM), automated TLS SMTP / IMAPS legal-
                  deletion email engine, Tier 1 PII-free MCP server, scheduling engine, and
                  PII-free JSONL audit logger
apps/web        — Hono 5 local/LAN HTTPS Web UI (vault unlock, Privacy Command Dashboard
                  with household removal pipeline & unified "Needs You" action queue,
                  household & relationship CRUD, per-person broker view, searchable Two-Tier
                  Broker Directory with CA DROP guidance, custom brokers & exclusions,
                  unattended search-only background scheduler across UI idle auto-lock,
                  Review & Request Transparency modal, "Not me" cross-broker doppelgänger
                  suppression, automated SMTP/IMAPS email deletion, opt-in HTTPS MCP route,
                  and audit log export)
```

---

## Current status (honest)

- **Two-tier multi-state broker catalog (796 built-in brokers + unlimited custom brokers):** **47 Tier A US people-search adapters** (16 hand-crafted + 31 Zod-validated declarative specs; **22 live-searchable out of the box** — `addresses`, `advancedbackgroundchecks`, `allpeople`, `anywho`, `beenverified`, `cyberbackgroundchecks`, `freepeopledirectory`, `infotracer`, `instantcheckmate`, `intelius`, `mylife`, `peoplefinders`, `searchpeoplefree`, `smartbackgroundchecks`, `spokeo`, `thatsthem`, `truthfinder`, `usapeoplesearch`, `usphonebook`, `ussearch`, `veripages`, `zabasearch` — plus `13` paywalled/non-name/sister portals already covered via parent-company cascades, `9` hard WAF/CAPTCHA-gated sites, and `3` offline/shut-down domains; **41 with verified official compliance emails**), plus **749 Tier B entries** cleanly fused from official US statutory B2B data broker registries (non-public enterprise brokers with no public people-search website) — **California CalPrivacy / CPPA (`625`)**, **Texas Secretary of State Ch. 510 (`433` matched/added, with breach & known-child disclosures)**, and **Oregon DFR ORS 646A.593 (`399` matched/added)** plus a ready **Vermont Act 138 (`2027-01-01`)** parser hook (**574** verified public role-based compliance emails with personal employee addresses excluded from git, **454** multi-state entries, deterministic priority tiers, **20** verified parent-company cascade families across **46** entries, sensitive-data/GenAI/law-enforcement disclosure flags, statutory exemption tags, Tier A cross-links, and one-click household exclusions).
- **Zero-Knowledge BYO E2EE Sync & Ed25519 Signed Catalog Manifest (`Spec 017`):** Sync AES-256-GCM + OWASP scrypt encrypted household snapshots across personal devices via your own **Local Synced Folder** (Syncthing, iCloud, SMB), **WebDAV** (Nextcloud, Fastmail, OwnCloud), or **S3-Compatible Object Storage** (Cloudflare R2, Backblaze B2, MinIO, AWS S3 via pure-Node AWS SigV4) with AAD-authenticated revision headers, deterministic offline conflict merge, and offline Ed25519 signed catalog manifest verification — zero Abrogare server, zero accounts, `$0` forever.
- **Automated SMTP + IMAPS email deletion** works across Tier A (≥ 60% match-gated), Tier B, and encrypted Custom Brokers (requiring explicit non-public broker acknowledgement and sending strictly minimized identity fields — name, city/state, and reply email only), with per-broker alias generation, daily send caps, reply classification, follow-up/final-notice state machine, and vault-only masked credentials.
- **First-class CalPrivacy / CPPA & California Delete Act compliance:** California deletion letters cite CCPA/CPRA & Delete Act (SB 362 / AB 883; `11 CCR §§ 7021, 7026, 7027, 7612-7621`), automatically invoke `Cal. Civ. Code § 1798.121` Sensitive PI limits for flagged CPPA Registry brokers without expanding disclosed PII, track multi-milestone statutory clocks (10bd receipt ack, 15bd opt-out, 45d/90d deletion, AB 883 30-day DROP cycle), provide encrypted per-person California DROP & `11 CCR §§ 7063/7621` Authorized Agent permission tracking, and export default-redacted regulator complaint evidence packets. See [docs/PRIVACY_COMPLIANCE.md](docs/PRIVACY_COMPLIANCE.md).
- **Maiden / former names & name aliases:** Members can store encrypted `formerNames` (maiden surnames or full previous legal names); name-based adapters run bounded minimal secondary searches under `BrokerThrottler`, local scoring checks both `observedName` and broker-displayed "Also Known As" (`extra.aliases`) without score inflation, and deletion letters never disclose unused former names.
- **Built-in in-app recurring scheduler (opt-in):** Configure recurring search-only re-scans (every 1h to weekly, customizable 7–365 day broker cadence) and read-only IMAPS reply polling directly in **Settings**, with a live sidebar status badge, one-click **Run Due Checks Now**, hardcoded `dryRun: true` safety (never auto-submits opt-outs or sends emails), optional unattended scanning across UI idle auto-lock (`keepRunningWhenLocked`, default on), and immediate abort + full server RAM wipe on manual **Lock**. See [docs/SCHEDULING.md](docs/SCHEDULING.md).
- **Search-only dry run is the default.** Interactive web-form opt-out automation and first real end-to-end removal verification remain tracked in [docs/ROADMAP.md](docs/ROADMAP.md) and [docs/BROKER_STATUS.md](docs/BROKER_STATUS.md).

---

## Documentation

| Topic | Document |
|---|---|
| Docker, LAN HTTPS, & kernel requirements | [docs/DOCKER.md](docs/DOCKER.md) |
| Built-in solver & optional FlareSolverr sidecar | [docs/FLARESOLVERR.md](docs/FLARESOLVERR.md) |
| Broker coverage & live verification evidence | [docs/BROKER_STATUS.md](docs/BROKER_STATUS.md) |
| Architecture & design decisions | [docs/DESIGN.md](docs/DESIGN.md) |
| Threat model & anti-bot policy | [THREAT_MODEL.md](THREAT_MODEL.md) |
| Security policy & vulnerability reporting | [SECURITY.md](SECURITY.md) |
| CIS Docker & DISA STIG hardening matrix | [docs/SECURITY_BENCHMARKS.md](docs/SECURITY_BENCHMARKS.md) |
| CalPrivacy / CPPA & Delete Act compliance matrix | [docs/PRIVACY_COMPLIANCE.md](docs/PRIVACY_COMPLIANCE.md) |
| Encrypted household store & matching | [docs/PEOPLE_STORE.md](docs/PEOPLE_STORE.md) |
| Writing a new broker adapter | [docs/ADAPTER_GUIDE.md](docs/ADAPTER_GUIDE.md) |
| Roadmap & priorities | [docs/ROADMAP.md](docs/ROADMAP.md) |
| Competitive feature benchmark | [docs/COMPETITIVE_BENCHMARK.md](docs/COMPETITIVE_BENCHMARK.md) |
| Tier 1 PII-free MCP server | [docs/MCP.md](docs/MCP.md) |
| Automated email transport setup (human & MCP) | [docs/EMAIL_SETUP.md](docs/EMAIL_SETUP.md) |

---

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/) *(Windows Authenticode enrollment in progress; official releases also ship Tauri Ed25519 minisign updater signatures, keyless Sigstore Cosign bundles, and SLSA Build Provenance attestations)*.

- **Committers and reviewers:** [abrogare organization members](https://github.com/orgs/abrogare/people)
- **Approvers:** [abrogare organization owners](https://github.com/orgs/abrogare/people?query=role%3Aowner)
- **Privacy policy:** This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

Full details and verification commands: [SECURITY.md#code-signing-policy](./SECURITY.md#code-signing-policy).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for the GitHub Flow workflow, strict TDD requirements, risk-tiered Spec-Driven Development (`docs/AI_SDLC.md`), and verification gates.

## License

AGPL-3.0 — see [LICENSE](./LICENSE). Chosen specifically so improvements to privacy and removal tooling remain free and open-source rather than wrapped into closed-source SaaS products.
