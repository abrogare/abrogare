---
id: "025"
title: "Scheduled CA CPPA registry sync, snapshot staleness alerts, and dual-resolver DoH DNS audit"
status: implemented
lane: full
created: "2026-12-21"
updated: "2026-12-21"
pr: ""
---

# Spec 025: Scheduled CA CPPA Registry Sync, Snapshot Staleness Alerts, and Dual-Resolver DoH DNS Audit

> **Lifecycle rule:** Archived on implementation; durable decisions folded into `docs/DESIGN.md`.

## Problem & Outcome

- **Problem:** Abrogare's bundled `master-broker-catalog.json` is refreshed manually, hand-kept state snapshots (`TX`, `OR`, and `VT` effective `2027-01-01`) have no staleness reminders, and the weekly `catalog-integrity.yml` DNS/MX check used a single local DNS resolver whose findings remained buried in workflow logs.
- **Outcome:** Added a reproducible, zero-PII incremental California CPPA sync & staleness checker (`scripts/sync-ca-registry.mjs`), upgraded `scripts/catalog-integrity.mjs` to dual-resolver DNS-over-HTTPS (Cloudflare + Google) with a >5% lookup-fault abort guard, and wired both into least-privilege, SHA-pinned GitHub Actions workflows that open PRs (never pushing directly to `main`) and maintain single deduplicated alert issues.

## Non-Goals

- Do not scrape Texas SOS (Appian) or Oregon DFR (ColdFusion) portals from headless GitHub Actions runners.
- Do not schedule live Tier A people-search scraping from GitHub Actions runner IPs.
- Do not push automated commits directly to `main`.

## Invariants Checked

- [x] Privacy-minimization gate (`runRemoval()` score >= 0.6, `MIN_EVIDENCE_WEIGHT` 0.85, fail-closed cooldowns)
- [x] Zero real PII or secrets in repo, `.runs.jsonl`, error URLs, or CLI argv (`includeNonRoleEmails: false` enforced)
- [x] Layering preserved (`apps/*` depend only on `packages/core`)
- [x] Anti-bot vs. paywall-bypass policy preserved (`THREAT_MODEL.md`)
- [x] Auth, TLS, Origin, CSP, and OpenSSF/zizmor workflow hygiene preserved (`permissions: {}`, 40-char SHA-pinned actions, `persist-credentials: false`, no untrusted `${{ }}` shell interpolation)

## Acceptance Criteria

- **AC-1:** WHEN `syncCaRegistrySnapshot()` refreshes `master-broker-catalog.json` from a new California CPPA CSV, THE SYSTEM SHALL preserve all existing `tx`, `or`, and `vt` registry entries (including `orRegistration` and `txDisclosures`) and original source `lastModified` / `rawRecordCount` metadata losslessly while updating California entries with `includeNonRoleEmails: false` and strict idempotency on unchanged inputs.
- **AC-2:** WHEN the fetched California CPPA CSV contains fewer than 50% of the existing California record count (or fails schema parsing), THE SYSTEM SHALL fail closed and refuse to overwrite `master-broker-catalog.json`.
- **AC-3:** WHEN `checkRegistryStaleness()` evaluates `master-broker-catalog.json` against a reference date and `maxAgeDays` (default 45), THE SYSTEM SHALL flag `tx` and `or` snapshots older than `maxAgeDays` (and `vt` once `today >= "2027-01-01"` while ignoring `upcoming_2027` before `2027-01-01`).
- **AC-4:** WHEN `checkDomainLivenessDualDoh()` queries Cloudflare DoH and Google DoH for a domain's MX/A/AAAA records, THE SYSTEM SHALL mark the domain unresolved ONLY when both resolvers agree it has no valid records; IF either resolver returns a valid record (even during a single-resolver outage), THE SYSTEM SHALL mark the domain alive; IF >5% of checked domains fail simultaneously or both resolvers suffer transport outages, THE SYSTEM SHALL flag `resolverDegraded: true` and suppress dead-domain alerting.
- **AC-5:** WHEN `.github/workflows/registry-sync.yml` and `.github/workflows/catalog-integrity.yml` are validated, BOTH workflows SHALL declare top-level `permissions: {}`, pin every third-party action to a 40-character commit SHA, set `persist-credentials: false`, scope each cron job to its exact schedule, never push directly to `main` (PR-only sync), and avoid `${{ }}` injection inside `run:` blocks.

## Verification

| Criterion | Automated CI Test File | Manual Live Verification (2026-12-21) |
| --- | --- | --- |
| AC-1 | `packages/core/src/catalog-automation.test.ts` | Verified live `--ca-fetch` against `cppa.ca.gov` and lossless TX/OR/idempotency assertions |
| AC-2 | `packages/core/src/catalog-automation.test.ts` | Negative sanity-guard test (<50% CA drop throws cleanly) |
| AC-3 | `packages/core/src/catalog-automation.test.ts` | Live `node scripts/sync-ca-registry.mjs --check-staleness` reported all snapshots fresh on 2026-12-21 |
| AC-4 | `packages/core/src/catalog-automation.test.ts` | Live `node scripts/catalog-integrity.mjs` against Cloudflare + Google DoH: 41/41 Tier A clean, 2/534 Tier B advisories |
| AC-5 | `packages/core/src/catalog-automation.test.ts` | Verified by hosted GitHub Actions `zizmor`, `CodeQL (actions)`, and `Verify` checks on PR |
