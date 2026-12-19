---
id: "020"
title: "Email Setup Human UX Polish & Reference-Only MCP Email Setup Tools"
status: implemented
lane: full
created: "2026-12-19"
updated: "2026-12-19"
pr: ""
---

# Spec 020: Email Setup Human UX Polish & Reference-Only MCP Email Setup Tools

> **Lifecycle rule:** Active specs in `specs/` govern one in-flight change.
> Before merge, archive this file to `specs/archive/` with `status: implemented`
> and fold durable decisions into `docs/MCP.md`, `docs/EMAIL_SETUP.md`, `docs/DESIGN.md`, and `docs/ROADMAP.md`.

## Problem & Outcome

- **Problem:** Live dogfooding of Abrogare's Automated Email Transport setup (`Purelymail` + custom domain) revealed four human UX defects — `Test SMTP` and `Test IMAP` wrote feedback off-screen at the top of the scrollable Settings modal so the buttons appeared silent, alias strategy options lacked plain-English explanations and live address previews, `Alias Domain`/`Alias Prefix` stayed visible even when unused, and `Auto-Confirm Domain-Verified Links` was unclear. In parallel, AI agents using Abrogare's MCP server could only read boolean `smtpConfigured`/`imapConfigured` flags and could not diagnose DNS readiness, configure email transport safely, or run live SMTP/IMAP checks.
- **Outcome:** Humans get clear tooltips, contextual alias inputs, a live per-broker alias preview, inline green/red SMTP/IMAP test results directly inside the Email Transport card, and a dedicated `docs/EMAIL_SETUP.md` guide. AI agents get two new read-only Tier 1 MCP tools (`abrogare_get_email_setup_status`, `abrogare_test_email_transport`) plus an opt-in (`ABROGARE_MCP_ALLOW_SETUP=1`) reference-only configuration tool (`abrogare_configure_email_transport`) that binds App Passwords strictly via `env` or Bitwarden Secrets Manager (`bwsSecretId`) so passwords never enter LLM context.

## Non-Goals

- Do NOT store or accept mail-provider admin API keys (Purelymail, Porkbun, Migadu, Fastmail) inside Abrogare.
- Do NOT accept raw plaintext `password` or `imapPassword` strings in MCP tool arguments.
- Do NOT relax `assertNoPiiInMcpOutput()` or expose user email addresses, usernames, alias domains, or credentials in MCP responses.
- Do NOT enable `abrogare_configure_email_transport` by default without `ABROGARE_MCP_ALLOW_SETUP=1`.

## Invariants Checked

- [x] Privacy-minimization gate (`runRemoval()` score >= 0.6, `MIN_EVIDENCE_WEIGHT` 0.85, fail-closed cooldowns) — untouched
- [x] Zero real PII or secrets in repo, `.runs.jsonl`, error URLs, MCP outputs, or CLI argv
- [x] Layering preserved (`apps/*` depend only on `packages/core`)
- [x] Anti-bot vs. paywall-bypass policy preserved (`THREAT_MODEL.md`)
- [x] Auth, TLS, Origin, CSP, and vault-only secret boundaries preserved

## Acceptance Criteria

- **AC-1:** WHEN `checkEmailDomainDns()` validates a domain for a given `providerPreset`, THE SYSTEM SHALL verify hostname syntax, inspect MX, SPF (`TXT`), preset-specific DKIM (`CNAME`/`TXT`), and DMARC (`_dmarc` `CNAME`/`TXT`) with bounded timeouts, flag forwarding-only MX records (such as `fwd1.porkbun.com`), and return strictly non-PII structural booleans and enum issue codes without echoing sensitive domain strings in MCP payloads.
- **AC-2:** WHEN an MCP client invokes `abrogare_get_email_setup_status` (available in Tier 1 while locked or unlocked), THE SYSTEM SHALL return non-PII transport posture (preset, hosts/ports, TLS mode, alias strategy, `hasUsername`/`hasFromAddress`/`hasPassword`/`hasImapPassword`, `passwordSource`, generic `aliasFormatExample`, `setupWriteEnabled`, `smtpConfigured`, `imapConfigured`) plus optional `dnsCheck` when `checkDns: true`, AND SHALL NOT expose any username, From address, alias domain, password, or household PII.
- **AC-3:** WHILE `ABROGARE_MCP_ALLOW_SETUP` (or legacy `OPTOUTOS_MCP_ALLOW_SETUP`) is unset or disabled, THE SYSTEM SHALL NOT register `abrogare_configure_email_transport` in MCP `listTools()`. WHEN `ABROGARE_MCP_ALLOW_SETUP=1` and the vault is unlocked, THE SYSTEM SHALL expose `abrogare_configure_email_transport`, reject raw password/secret keys via strict schema validation, bind credentials strictly by reference (`keep`, `env`, `bws` with strict UUID `bwsSecretId`, or `clear`), persist validated settings to the encrypted store, record a zero-PII audit entry, and fail closed with zero partial writes on locked vault, missing `BWS_ACCESS_TOKEN`, missing `ABROGARE_SMTP_PASSWORD`, invalid UUID, or `bws` failure.
- **AC-4:** WHEN an MCP client invokes `abrogare_test_email_transport` (`target: "smtp" | "imap" | "both"`) while unlocked, THE SYSTEM SHALL execute read-only SMTP and/or IMAPS connection verification without mutating settings, scrub any email addresses, secrets, or household PII tokens from server error strings, and fail closed with `vault_locked` while locked.
- **AC-5:** WHEN a user clicks **Test SMTP** or **Test IMAP** in Settings → Automated Email Transport in the Web UI, THE SYSTEM SHALL render an inline status banner (`callout-emerald` on success, `callout-danger` on error) directly inside the Email Transport card next to the test buttons with `role="status"` and `aria-live="polite"`.
- **AC-6:** WHEN a user views or edits Automated Email Transport in the Web UI, THE SYSTEM SHALL provide plain-English `?` tooltips and helper copy for **Per-Broker Alias Strategy**, **Alias Domain**, **Alias Prefix**, and **Auto-Confirm Domain-Verified Links**, display a live per-broker alias preview (`Example for Spokeo: …`) matching core alias rules, show **Alias Prefix** only for `domain_prefix`, and hide **Alias Domain** when strategy is `none`.
- **AC-7:** THE SYSTEM SHALL ship `docs/EMAIL_SETUP.md` covering human provider setup (Purelymail, Migadu, Fastmail, Custom, DNS checklist, scoped App Passwords, alias strategies) and AI MCP setup (`ABROGARE_MCP_ALLOW_SETUP=1`, `env` & `bws` references), linked from the Settings UI, `README.md`, `docs/MCP.md`, and `docs/API_REFERENCE.md`.

## Boundaries & Failure Modes

- **Pre-conditions:** Node `dns/promises` available for DNS checks; `bws` CLI + `BWS_ACCESS_TOKEN` required only when `passwordSource === "bws"`; `ABROGARE_SMTP_PASSWORD` required only when `passwordSource === "env"`.
- **Post-conditions:** `abrogare_configure_email_transport` round-trips cleanly through `LocalEncryptedFileStore` / `BitwardenSecretsPeopleStore`; `assertNoPiiInMcpOutput()` passes on every tool output including error cases and divergent canary profiles; Web UI email controls render cleanly without inline `<script>` or CSP violations.
- **Failure / undefined cases:** Locked vault (`vault_locked`), setup disabled (`setup_not_enabled`), malformed domain/host (`invalid_input`), DNS NXDOMAIN/SERVFAIL/timeout (returns structured `dns_lookup_failed` / `missing_*` without throwing), verbose SMTP/IMAP auth error echoing user's email or password (scrubbed before returning), `bws` returning empty/non-JSON/non-zero exit (`bws_fetch_failed` with zero secret text in error message and zero vault mutation).

## Open Questions

None.

## Plan (Bounded Blast Radius)

- **Files to touch:**
  - `packages/core/src/email/dns-check.ts` + `dns-check.test.ts` — pure Node DNS readiness checker (AC-1).
  - `packages/core/src/email/bws-secret.ts` + `bws-secret.test.ts` — narrow UUID-validated `fetchBwsSecretValue()` helper for reference-only BWS password binding (AC-3).
  - `packages/core/src/mcp/server.ts` + `server.test.ts` — `abrogare_get_email_setup_status`, `abrogare_test_email_transport`, opt-in `abrogare_configure_email_transport`, PII-scrubbed error sanitization (AC-2, AC-3, AC-4).
  - `packages/core/src/index.ts` — export new core email DNS/BWS helpers and `ABROGARE_MCP_SETUP_TOOLS` / `isMcpSetupEnabled`.
  - `apps/web/src/mcp-cli.ts` + `apps/web/src/mcp-route.test.ts` — document `ABROGARE_MCP_ALLOW_SETUP` in CLI usage and verify live compiled stdio + HTTP MCP E2E round-trip (AC-2, AC-3, AC-4).
  - `apps/web/public/index.html`, `apps/web/public/app.js`, `apps/web/public/app.css` + `apps/web/src/email-settings-ui.test.ts` — inline SMTP/IMAP test banner, live alias preview, contextual Alias Domain/Prefix visibility, plain-English `?` tooltips + helper copy, link to `docs/EMAIL_SETUP.md` (AC-5, AC-6).
  - `docs/EMAIL_SETUP.md`, `docs/MCP.md`, `docs/API_REFERENCE.md`, `README.md`, `THREAT_MODEL.md` — canonical docs sync (AC-7).
- **Ordered TDD slices:**
  1. Slice 1 (`AC-1`): `dns-check.test.ts` (RED) → `dns-check.ts` (GREEN).
  2. Slice 2 (`AC-3` BWS helper): `bws-secret.test.ts` (RED) → `bws-secret.ts` (GREEN).
  3. Slice 3 (`AC-2`, `AC-3`, `AC-4`): `packages/core/src/mcp/server.test.ts` + `apps/web/src/mcp-route.test.ts` (RED) → `packages/core/src/mcp/server.ts` + exports (GREEN).
  4. Slice 4 (`AC-5`, `AC-6`): `apps/web/src/email-settings-ui.test.ts` (Playwright/DOM behavioral test, RED) → `index.html`, `app.js`, `app.css` (GREEN).
  5. Slice 5 (`AC-7`): `docs/EMAIL_SETUP.md` + sync `docs/MCP.md`, `docs/API_REFERENCE.md`, `README.md`, `THREAT_MODEL.md`, archive Spec 020 to `specs/archive/020-email-setup-ux-and-mcp-tools.md`.

## Verification

| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `packages/core/src/email/dns-check.test.ts` | Mocked DNS resolver boundary cases + adversarial hostname/timeout tests |
| AC-2 | `packages/core/src/mcp/server.test.ts` | Divergent PII canary assertions via `assertNoPiiInMcpOutput` + live `abrogare-mcp` stdio E2E in `apps/web/src/mcp-route.test.ts` |
| AC-3 | `packages/core/src/mcp/server.test.ts` | Real `LocalEncryptedFileStore` persistence round-trip + compiled `abrogare-mcp` stdio E2E with `ABROGARE_MCP_ALLOW_SETUP=1` + negative raw-password/locked/BWS-failure boundary tests |
| AC-4 | `packages/core/src/mcp/server.test.ts` | Verbose credential-echoing SMTP/IMAP error scrubbing canary + live HTTP/stdio MCP call |
| AC-5 | `apps/web/src/email-settings-ui.test.ts` | Real Playwright headless Chromium interaction against live local Web UI clicking Test SMTP & Test IMAP |
| AC-6 | `apps/web/src/email-settings-ui.test.ts` | Real Playwright headless Chromium interaction switching presets/strategies and verifying live alias preview & field visibility |
| AC-7 | `packages/core/src/repo-hygiene.test.ts` | Verified doc files exist and zero broken internal links/secrets |
