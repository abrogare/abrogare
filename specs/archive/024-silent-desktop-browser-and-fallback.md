---
id: "024"
title: "Silent desktop browser solver launch and system Chromium fallback"
status: implemented
lane: full
created: "2026-12-21"
updated: "2026-12-21"
pr: ""
---

# Spec 024: Silent Desktop Browser Solver Launch and System Chromium Fallback

> **Lifecycle rule:** Archived on implementation; durable decisions folded into `docs/DESIGN.md`.

## Problem & Outcome

- **Problem:** Dogfooding the Windows 11 Tauri 2 desktop installer exposed two immediate UX regressions: (1) `launchStealthBrowserPage()` failed with Playwright's `Executable doesn't exist` banner on fresh machines without `ms-playwright` downloaded, even when Microsoft Edge or Google Chrome was installed; and (2) `builtin-solver.ts` launched Patchright with `headless: false` on Windows/macOS where Xvfb does not exist, popping up visible Chromium windows during background searches.
- **Outcome:** Both standard Playwright searches and the built-in Patchright anti-bot solver automatically fall back to installed system Chromium-family browsers (Chrome/Edge/Brave/Chromium, including Linux Snap) when Playwright's cached binary is absent, and run silently on Windows/macOS via `--headless=new` with a clean desktop User-Agent without popping up visible windows.

## Non-Goals

- Do not bundle a 300+ MB Chromium binary inside the Tauri NSIS/MSI/DMG installer.
- Do not change Linux/Docker `Xvfb` virtual-display behavior when `platform === "linux"`.
- Do not introduce paid/external browser or CAPTCHA services.

## Invariants Checked

- [x] Privacy-minimization gate (`runRemoval()` score >= 0.6, `MIN_EVIDENCE_WEIGHT` 0.85, fail-closed cooldowns)
- [x] Zero real PII or secrets in repo, `.runs.jsonl`, error URLs, or CLI argv
- [x] Layering preserved (`apps/*` depend only on `packages/core`)
- [x] Anti-bot vs. paywall-bypass policy preserved (`THREAT_MODEL.md`)
- [x] Auth, TLS, Origin, CSP, and vault-only secret boundaries preserved

## Acceptance Criteria

- **AC-1:** WHEN `findSystemChromiumExecutable()` or `findPlaywrightChromiumExecutable()` runs on Windows, macOS, or Linux, THE SYSTEM SHALL resolve `ABROGARE_BROWSER_EXECUTABLE` before `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` (when present on disk) and otherwise locate Playwright's cached Chromium or the first existing system Chromium-family binary (Google Chrome, Microsoft Edge, Brave, or Chromium, including `/snap/bin/chromium` on Linux).
- **AC-2:** WHEN `launchStealthBrowserPage()` encounters a missing Playwright browser executable error, THE SYSTEM SHALL automatically retry launch using the resolved system Chromium executable; IF no compatible browser binary exists anywhere on the machine, THEN THE SYSTEM SHALL fail closed with a clear, actionable message instructing the user to install Chrome/Edge or run `npx playwright install chromium`.
- **AC-3:** WHEN `buildBuiltinSolverLaunchOptions()` builds Patchright launch options on `win32` or `darwin` under default configuration, THE SYSTEM SHALL pass `headless: false` with `--headless=new` and a standard Chrome desktop `--user-agent` (never advertising `HeadlessChrome`).
- **AC-4:** WHEN `ABROGARE_SOLVER_HEADED=1` is explicitly set (or when running on `linux` under `Xvfb`), THE SYSTEM SHALL omit `--headless=new` and preserve headed launch behavior.
- **AC-5:** WHEN Playwright's cached `chromium-*` binary is absent on a desktop host where a system Chrome/Edge/Chromium binary is installed, `getBuiltinSolverUnavailableReason()` and `isBuiltinSolverAvailable()` SHALL report the built-in solver as available using the system Chromium fallback.

## Boundaries & Failure Modes

- **Pre-conditions:** Local machine has either Playwright's cached Chromium binary or an installed Chrome/Edge/Brave/Chromium binary (stock Windows 11 ships Microsoft Edge).
- **Post-conditions:** Standard broker searches and built-in Patchright anti-bot solves execute silently with zero visible pop-up windows on Windows/macOS and zero manual `npx playwright install` prerequisite on machines with Chrome or Edge.
- **Failure / undefined cases:** Non-existent `ABROGARE_BROWSER_EXECUTABLE` falls through cleanly to automatic discovery; an existing but non-runnable explicit override fails loudly so misconfigured overrides are not silently masked; missing Playwright + missing system browsers produces an actionable error; non-missing-executable launch errors (e.g., sandbox/permission errors) are rethrown rather than masked.

## Verification

| Criterion | Automated CI Test File | Manual Live Windows 11 Oracle (2026-12-21) |
| --- | --- | --- |
| AC-1 | `packages/core/src/browser.test.ts`, `packages/core/src/builtin-solver.test.ts` | Verified stock Windows 11 `msedge.exe` detection with `ms-playwright` path excluded |
| AC-2 | `packages/core/src/browser.test.ts` | Verified live `launchStealthBrowserPage()` launch via `msedge.exe` (`159.0.4402.72`) with `navigator.webdriver === undefined` |
| AC-3 | `packages/core/src/builtin-solver.test.ts` | Verified live Windows 11 Patchright `--headless=new` + clean UA fetch of Spokeo (`200`, 789 KB), AdvancedBackgroundChecks (`200`, 277 KB), and MyLife (`200`, 63 KB) with zero visible pop-up windows |
| AC-4 | `packages/core/src/builtin-solver.test.ts` | Unit-verified `ABROGARE_SOLVER_HEADED=1` and `linux` Xvfb launch flags |
| AC-5 | `packages/core/src/builtin-solver.test.ts` | Verified live `BuiltinBrowserSolver.solve("https://www.spokeo.com/")` via stock `msedge.exe` (`200`, 698 KB) with `ms-playwright` bypassed |
