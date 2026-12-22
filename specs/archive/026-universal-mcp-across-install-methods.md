---
id: "026"
title: "Universal local MCP access across Desktop, Docker, and CLI installations"
status: implemented
lane: full
created: "2026-12-21"
updated: "2026-12-21"
pr: ""
---

# Spec 026: Universal Local MCP Access Across Desktop, Docker, and CLI Installations

> **Lifecycle rule:** Archived on implementation; durable architecture folded into `docs/MCP.md` and `docs/DESIGN.md`.

## Problem & Outcome

- **Problem:** Abrogare shipped a Tier 1 PII-free MCP server (`apps/web/src/mcp-cli.ts` stdio + opt-in `POST /mcp` Streamable HTTP), but only CLI/source users or Docker operators who manually set `ABROGARE_MCP_ENABLED=1` and a 32+ char `ABROGARE_MCP_TOKEN` could use it. Native Tauri 2 Desktop users had no stable HTTP endpoint because `desktop-host.ts` binds a random ephemeral port (`port: 0`) on every launch and offered no UI to enable MCP, manage a bearer token, or copy the bundled stdio command.
- **Outcome:** MCP works seamlessly regardless of installation method (Desktop App, Docker / Self-Hosted Web, or CLI/Source) with persisted `0600` local config (`<dataDir>/mcp-config.json`), authenticated `/api/settings/mcp` management APIs, a Settings UI card with copyable stdio + HTTP snippets, non-loopback `Origin` rejection on `/mcp`, and a dedicated fixed-port loopback MCP listener (`127.0.0.1:4174` default) in Desktop mode.

## Non-Goals

- Do not expose MCP on non-loopback interfaces from Desktop mode.
- Do not enable MCP by default on fresh installs (`404` when disabled).
- Do not relax `assertNoPiiInMcpOutput()` or expose raw household PII over MCP.
- Do not leak environment-configured `ABROGARE_MCP_TOKEN` secrets through the Web UI.

## Invariants Checked

- [x] Privacy-minimization gate untouched (`runRemoval()` score >= 0.6, `MIN_EVIDENCE_WEIGHT` 0.85)
- [x] Zero real PII or secrets in repo, `.runs.jsonl`, error URLs, unauthenticated endpoints, or CLI argv
- [x] Layering preserved (`apps/*` depend only on `packages/core`)
- [x] Auth, TLS, Origin, CSP, and OpenSSF/zizmor hygiene preserved

## Acceptance Criteria

- **AC-1:** WHEN `ABROGARE_MCP_ENABLED` or `ABROGARE_MCP_TOKEN` is set in process environment, `resolveEffectiveMcpConfig()` SHALL honor the environment (`source: "env"`, `envLocked: true`) and `/api/settings/mcp` SHALL reject UI mutations (`409`) and token reveal (`403`); WHEN no env override is set, `resolveEffectiveMcpConfig()` SHALL read `<dataDir>/mcp-config.json`, defaulting to `enabled: false`.
- **AC-2:** WHEN an unlocked Web UI session calls `PUT /api/settings/mcp` with `{ enabled: true }`, THE SYSTEM SHALL persist a 64-hex CSPRNG bearer token in `<dataDir>/mcp-config.json` (mode `0600`, atomic write), immediately activate `/mcp` authentication without requiring restart, return the newly generated token once, and `GET /api/settings/mcp` SHALL NEVER return the raw bearer token.
- **AC-3:** WHEN `startDesktopHost()` runs with local MCP enabled (at startup or toggled live via `PUT /api/settings/mcp`), IT SHALL bind a dedicated loopback-only (`127.0.0.1`) HTTP listener on the configured stable port (default `4174`) serving ONLY `POST /mcp` (`404` on all other paths), authenticated with the persisted Bearer token, and SHALL close cleanly when disabled or on shutdown.
- **AC-4:** WHEN `buildMcpClientSnippets()` runs for `desktop`, `docker`, or `web` install modes, IT SHALL generate accurate `stdio` and `streamableHttp` client configs with zero hardcoded user paths, using `process.execPath` + resolved `mcp-cli.js` for Desktop/CLI, `docker exec -i` for Docker, and `http://127.0.0.1:<mcpPort>/mcp` for Desktop HTTP.
- **AC-5:** WHEN `POST /mcp` receives a request with a non-loopback `Origin` header, THE SYSTEM SHALL reject it with `403` even when a valid Bearer token is presented; AND a live `StreamableHTTPClientTransport` E2E test against Desktop's dedicated MCP port SHALL complete `listTools()` and `abrogare_get_system_status` with zero PII leakage.

## Verification

| Criterion | Automated CI Test File | Verification Method |
| --- | --- | --- |
| AC-1 | `apps/web/src/mcp-universal.test.ts` | Unit + route tests for env precedence, malformed local files, port bounds, 409/403 env-lock |
| AC-2 | `apps/web/src/mcp-universal.test.ts` | Authenticated `/api/settings/mcp` lifecycle, rotation, reveal, locked 423, and zero-leak GET checks |
| AC-3 | `apps/web/src/mcp-universal.test.ts` | Live `startDesktopHost()` fixed-port loopback bind, 404 on non-`/mcp`, live toggle, and restart re-bind |
| AC-4 | `apps/web/src/mcp-universal.test.ts` | Snippet assertions for `desktop`, `docker`, and `web` install modes |
| AC-5 | `apps/web/src/mcp-universal.test.ts` | Non-loopback `Origin` 403 check + live `StreamableHTTPClientTransport` E2E against Desktop MCP port |
