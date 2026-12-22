---
id: "027"
title: "Desktop Ed25519-signed in-app updater and universal on-demand update checking"
status: implemented
lane: full
created: "2026-12-22"
updated: "2026-12-22"
pr: ""
---

# Spec 027: Desktop Signed In-App Updater & Universal On-Demand Update Checking

## Problem & Outcome

- **Problem:** Abrogare Desktop (Tauri 2) provided neither a way to check whether a newer release exists nor a way to update itself from within the app. Additionally, `.github/workflows/release.yml` published only the source tarball to GitHub Releases without attaching native Desktop installers or a Tauri v2 signed `latest.json` update manifest.
- **Outcome:** Users on every installation method (Desktop App, Docker, and CLI/Web) get an explicit, user-initiated **Check for Updates** action in **Settings → Application & Updates** (with zero unsolicited background phone-home). Desktop users also get a native **Check for Updates…** system tray menu item and **Ed25519 signature-verified in-app update download, clean Node sidecar shutdown, installation, and relaunch** via `tauri-plugin-updater`, backed by signed installers + `latest.json` published on GitHub Releases.

## Non-Goals

- Do not check for updates automatically on startup or on a background timer (preserves Abrogare's zero-unsolicited-egress privacy contract).
- Do not enable `withGlobalTauri: true` or expose remote WebView IPC permissions to the loopback HTTP UI.
- Do not allow unsigned binaries to be installed automatically in-app (unsigned releases fall back to showing release notes and opening the official GitHub Releases page in the system browser).
- Do not put `createUpdaterArtifacts: true` in base `tauri.conf.json` (would break unsigned PR builds, forks, and AGPL-3.0 local builds without a private signing key).

## Invariants Checked

- [x] Privacy-minimization gate untouched (`runRemoval()` score >= 0.6, `MIN_EVIDENCE_WEIGHT` 0.85)
- [x] Zero real PII or secrets in repo, `.runs.jsonl`, error URLs, unauthenticated endpoints, or CLI argv
- [x] Layering preserved (`apps/*` depend only on `packages/core`)
- [x] Auth, TLS, Origin, CSP, and OpenSSF/zizmor hygiene preserved

## Acceptance Criteria

- **AC-1:** WHEN the Abrogare Desktop, Docker, or CLI server starts or serves `GET /api/system/updates/status`, IT SHALL NOT initiate any outbound network request; AND `apps/web/src/update-checker.ts` SHALL be explicitly allowlisted in `architecture-harness.test.ts` and reject any URL outside `https://github.com/abrogare/abrogare/...` or `https://api.github.com/repos/abrogare/abrogare/...`.
- **AC-2:** WHEN an authenticated Web UI session calls `POST /api/system/updates/check`, THE SYSTEM SHALL perform an on-demand check (delegating to the native Tauri updater bridge in Desktop mode with graceful fallback to GitHub Releases metadata when no signed manifest exists yet, or querying GitHub Releases directly in Docker/CLI mode) and return strict SemVer comparison (`currentVersion`, `latestVersion`, `updateAvailable`, `canSelfUpdate`, `releaseUrl`, `notes`, `publishedAt`, `installMode`).
- **AC-3:** WHEN an authenticated Web UI session calls `POST /api/system/updates/install` in Desktop mode, `desktop-host.ts` SHALL relay `ABROGARE_DESKTOP_CMD {"id":"...","cmd":"install_update"}` over the existing private `stdin`/`stdout` pipe to Rust (preserving `withGlobalTauri: false` and minimal `capabilities/default.json`), AND Rust SHALL verify the Ed25519 signature via `tauri-plugin-updater`, invoke `supervisor.shutdown()` after verification and before installation so Windows NSIS never hits a locked `node.exe`, and restart the app; calling `/api/system/updates/install` outside Desktop mode SHALL return `400`.
- **AC-4:** WHEN a Desktop user clicks **Check for Updates…** in the native Tauri system tray menu, Rust SHALL check for signed updates via `tauri-plugin-updater` and present a native OS confirmation dialog via `tauri-plugin-dialog` (working even when the Web UI vault is still locked).
- **AC-5:** WHEN `scripts/generate-updater-manifest.mjs` runs against built Desktop artifacts and `.sig` files, IT SHALL validate non-empty minisign signatures and HTTPS GitHub Release URLs and emit a Tauri v2-compliant `latest.json` covering `windows-x86_64`, `darwin-aarch64`, and `linux-x86_64`; AND base `tauri.conf.json` SHALL embed the Ed25519 public key + endpoint while `tauri.release.conf.json` enables `createUpdaterArtifacts: true` exclusively for `.github/workflows/release.yml`.

## Verification

| Criterion | Automated CI Test File | Verification Method |
| --- | --- | --- |
| AC-1 | `packages/core/src/architecture-harness.test.ts`, `apps/web/src/update-checker.test.ts` | Egress allowlist check, URL origin rejection tests, zero-network GET status test |
| AC-2 | `apps/web/src/update-checker.test.ts` | SemVer parser/comparator, manifest + GitHub API fallback, Desktop bridge & Docker/CLI route tests |
| AC-3 | `apps/web/src/update-checker.test.ts`, `apps/desktop/src-tauri/src/lib.rs` | Framed stdin/stdout RPC bridge tests, 400 non-Desktop guard, Rust unit tests + 3-OS Tauri build |
| AC-4 | `apps/web/src/update-checker.test.ts` | Tray `"check_updates"` + Rust `tauri_plugin_updater` / `tauri_plugin_dialog` wiring assertions + 3-OS Tauri build |
| AC-5 | `apps/web/src/update-checker.test.ts` | `generate-updater-manifest.mjs` unit tests + base/release Tauri config overlay assertions |
