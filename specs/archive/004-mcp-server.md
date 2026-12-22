---
id: "004"
title: "PII-free-by-default Model Context Protocol (MCP) server (stdio + opt-in TLS HTTP)"
status: implemented
lane: full
created: "2026-12-16"
updated: "2026-12-16"
pr: ""
---

# Spec 004: PII-Free-by-Default OptOutOS MCP Server

> **Lifecycle rule:** Active specs in `specs/` govern one in-flight change.
> Before merge, archive this file to `specs/archive/` with `status: implemented`
> and fold durable decisions into `THREAT_MODEL.md`, `docs/MCP.md`,
> `docs/DOCKER.md`, and `docs/ROADMAP.md`.

## Problem & Outcome

- **Problem:** Users running personal AI assistants (Hermes, Claude Desktop, local agents) want to check broker removal status, inspect due checks, run safe dry-run checks, or sync email reply classifications without exposing household PII (names, emails, phones, addresses, DOBs, listing URLs) or giving an LLM unrestricted HTTP API access to submit opt-outs or send emails.
- **Outcome:** Ship a Tier 1, strictly PII-free Model Context Protocol (MCP) server in `@optoutos/core` built on `@modelcontextprotocol/server` (`>= 2.5.0`), exposed via (1) a zero-open-port local `stdio` entrypoint (`optoutos-mcp`) and (2) an opt-in, Bearer-token-protected, stateless Streamable HTTP endpoint (`POST /mcp`, OFF by default) on `@optoutos/web`'s HTTPS-by-default server. Enforce a structural PII-exfiltration guard on every tool output and validate both transports end to end against a real `@modelcontextprotocol/client` client.

## Non-Goals

- Do NOT expose any raw household PII (real names, emails, phones, street addresses, cities, DOBs, `replyAlias`, notes, or person-bearing broker profile URLs) in any Tier 1 MCP tool response, error message, or log line.
- Do NOT expose Tier 2 destructive or external-submission tools (`submitOptOut`, `sendRemovalEmail`, household mutation, settings/secret modification) over MCP in this spec.
- Do NOT enable the HTTP `/mcp` route by default, accept unauthenticated requests, accept Web UI session cookies on `/mcp`, or reuse one `McpServer`/transport instance across HTTP requests.
- Do NOT pass vault passphrases, BWS tokens, or MCP bearer tokens via CLI argv.

## Invariants Checked

- [x] Privacy-minimization gate (`runRemoval()` score >= 0.6, `MIN_EVIDENCE_WEIGHT` 0.85, fail-closed cooldowns)
- [x] Zero real PII or secrets in repo, `.runs.jsonl`, error URLs, MCP outputs, or CLI argv
- [x] Layering preserved (`apps/*` depend only on `packages/core`)
- [x] MCP dependency hygiene: `@modelcontextprotocol/server >= 2.5.0` (patched past `CVE-2026-111767`, `CVE-2026-111768`, `CVE-2026-111771`), bounded tool inputs, strict HTTP request body size cap (`<= 64 KiB`), and `npm audit` clean
- [x] Container hardening preserved: non-root `pwuser`, `--cap-drop=ALL`, `--read-only`, `--security-opt=no-new-privileges:true`, `--tmpfs /tmp`

## Acceptance Criteria

- **AC-1:** WHEN an MCP client calls `tools/list` on the OptOutOS MCP server, THE SYSTEM SHALL expose exactly the six Tier 1 PII-free tools (`optoutos_list_brokers`, `optoutos_get_system_status`, `optoutos_get_dashboard_summary`, `optoutos_get_audit_log`, `optoutos_run_due_checks`, and `optoutos_sync_email_replies`) with bounded Zod input schemas and accurate MCP tool annotations, and SHALL NOT expose any PII-returning or opt-out/email-sending tools.
- **AC-2:** WHEN `optoutos_get_dashboard_summary`, `optoutos_get_audit_log`, `optoutos_run_due_checks`, or `optoutos_sync_email_replies` produces a payload against an unlocked household store, THE SYSTEM SHALL map household members strictly to opaque keys (`person_1`, `person_2`, ...), strip `replyAlias`/`messageId`/`brokerTicketId` from email request summaries, omit candidate names/locations/relatives/profile URLs from check results, AND run every output through `assertNoPiiInMcpOutput()` which fails closed (`McpPiiBoundaryError`) if any household PII token appears anywhere in the serialized output.
- **AC-3:** WHEN `optoutos_run_due_checks` is called, THE SYSTEM SHALL enforce `dryRun: true` unconditionally (never invoking `adapter.optOut()` or SMTP send), respect `BrokerThrottler` cooldowns, cap `brokerIds` to registered IDs only, and return only aggregate counts and match-score bands (`high`, `medium`, `low`, `none`).
- **AC-4:** WHEN `optoutos_get_dashboard_summary`, `optoutos_run_due_checks`, or `optoutos_sync_email_replies` is called while the vault is locked, THE SYSTEM SHALL fail closed with a clear non-PII `vault_locked` tool error (`isError: true`) while `optoutos_list_brokers` and `optoutos_get_system_status` SHALL continue to succeed with zero PII.
- **AC-5:** WHEN `@optoutos/web` runs with `OPTOUTOS_MCP_ENABLED` unset or falsy, THE SYSTEM SHALL return HTTP `404` on `/mcp`; WHEN `OPTOUTOS_MCP_ENABLED=1` with `OPTOUTOS_MCP_TOKEN` missing or shorter than 32 bytes, THE SYSTEM SHALL fail closed (`503` / startup rejection); WHEN properly enabled and configured, `/mcp` SHALL require a timing-safe `Authorization: Bearer <token>` match (`401` on missing/wrong token or cookie-only request), reject payloads exceeding `65536` bytes (`413`), and construct a fresh stateless `McpServer` + Streamable HTTP transport per request.
- **AC-6:** WHEN the compiled `optoutos-mcp` `stdio` binary and the compiled HTTPS `@optoutos/web` `/mcp` endpoint are exercised live with the official `@modelcontextprotocol/client` (`StdioClientTransport` and `StreamableHTTPClientTransport`) against an AES-256-GCM encrypted store containing synthetic household PII, THE SYSTEM SHALL complete MCP `initialize`, `listTools`, and tool invocations end to end with zero synthetic PII present in stdout, stderr, or HTTP responses.
- **AC-7:** WHEN `npm run verify` runs across all workspaces (plus `npm audit --omit=dev`), THE SYSTEM SHALL pass build, Rslint, typecheck, all unit/architecture/hygiene/spec/live-client-protocol tests deterministically offline, AND canonical docs (`THREAT_MODEL.md`, `docs/MCP.md`, `docs/DOCKER.md`, `docs/ROADMAP.md`) SHALL document the MCP architecture, security boundary, and client setup before merge.

## Boundaries & Failure Modes

- **Pre-conditions:** Node 22+, `@modelcontextprotocol/server@^2.5.0` installed, encrypted household store (local AES-256-GCM or BWS) available for unlocked tools.
- **Post-conditions:** AI assistants (Hermes, Claude Desktop, MCP clients) can safely monitor household broker coverage, audit logs, dry-run due checks, and IMAPS reply triage over `stdio` or opt-in Bearer-authenticated TLS Streamable HTTP without ever receiving PII or submission authority.
- **Failure / undefined cases:** Any household PII leaking into a formatted tool payload triggers `McpPiiBoundaryError` and returns a sanitized `isError: true` response instead of leaking data; malformed JSON-RPC or oversized HTTP payloads fail closed (`400`/`413`); invalid `personKey` or unregistered `brokerId` fails closed without revealing whether other people exist; locked vault fails closed cleanly (`vault_locked`).

## Verification

- **AC-1, AC-2, AC-3, AC-4:** `packages/core/src/mcp/server.test.ts` — tool registry audit, synthetic PII redaction + zero-PII outputs, `dryRun: true` enforcement, locked-vault behavior, and zero-PII audit/reply-sync summaries.
- **AC-2:** `packages/core/src/mcp/pii-boundary.test.ts` — opaque person mapping, email metadata stripping, short-name/short-phone boundary enforcement, audit evidence allowlist, and intentional-leak fail-closed tests.
- **AC-5, AC-6:** `apps/web/src/mcp-route.test.ts` — default-off `404`, short-token fail-closed, missing/invalid Bearer `401`, cookie-rejected `401`, `> 64 KiB` `413`, and live end-to-end `@modelcontextprotocol/client` (`StdioClientTransport` + `StreamableHTTPClientTransport`) tests against a real encrypted temporary household vault.
- **AC-7:** `packages/core/src/architecture-harness.test.ts` — repository spec/verification traceability and `npm run verify` gate across all workspaces.

## Open Questions

None.
