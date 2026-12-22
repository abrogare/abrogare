# Contributing to Abrogare

## Git & Pull Request Workflow (GitHub Flow)

`main` is always kept releasable and green. **Never commit or push directly to `main`.**

1. **Sync and branch from `main`:**
   ```bash
   git fetch --prune origin
   git switch main && git pull --ff-only origin main
   git switch -c <type>/<short-slug>   # feat/, fix/, chore/, docs/, refactor/, ci/
   ```
   Keep branches short-lived and scoped to one logical change.
2. **Make atomic [Conventional Commits](https://www.conventionalcommits.org/):**
   Format: `<type>(<optional-scope>): <imperative summary>` (`feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`).
   Every commit should compile and pass tests on its own; use the commit body to explain *why*, not just *what*.
3. **Verify locally before pushing** using `npm run verify` (see commands below). A repository `pre-push` hook (`.githooks/pre-push`, configured automatically by `npm install`) blocks accidental direct pushes to `main`.
4. **Open a Pull Request and wait for CI:**
   ```bash
   git push -u origin HEAD
   gh pr create
   ```
   Fill out the Evidence Packet in `.github/pull_request_template.md`. All CI jobs (Security, Core, CLI, Web GUI, and Docker Image Build & Smoke Test) must pass before merging.
5. **Merge and clean up:**
   This repository uses **Squash and merge** only (`PR_TITLE` + `PR_BODY`), so the PR title must follow Conventional Commits and becomes the single linear commit on `main`. Never force-push `main` (use `--force-with-lease` only on your own unmerged feature branch). Remote branches auto-delete on merge; prune locally:
   ```bash
   git switch main && git pull --ff-only origin main
   git branch -D <type>/<short-slug>
   ```

## Required Workflow: Risk-Tiered Spec-First SDD + Strict TDD

Abrogare pairs lightweight, zero-dependency Spec-First SDD (for non-trivial or
security-sensitive work) with strict TDD (for all code). See `docs/AI_SDLC.md`
and `specs/README.md` for full details.

### 1. Pick the right work lane

- **Lane 0 — Spike / Discovery:** When broker behavior, anti-bot posture, or UX
  is unknown, run bounded probes or disposable prototypes first, record verified
  facts in `docs/BROKER_STATUS.md` or `docs/SPIKE_FINDINGS.md`, and discard
  spike code before writing a spec.
- **Lane 1 — Lite (TDD-only):** Single-file or obvious 1–2 file fixes, copy
  tweaks, dependency updates, or doc/chore edits outside safety/security
  boundaries. No spec file required.
- **Lane 2 — Full Spec-First SDD:** Required when a change touches (a) 2+
  workspaces or 3+ production files with new behavior, (b) any safety, privacy,
  or security boundary (`runRemoval()`, matching gate, crypto/vault store,
  `.runs.jsonl` logger, auth/TLS/Origin/CSP, anti-bot/paywall policy, or email
  transport), (c) a new persisted schema/state field, or (d) a new broker
  adapter or transport.
  - Create `specs/<NNN>-<short-slug>.md` from `specs/_templates/change.md` (or
    `specs/_templates/bug.md`) with numbered EARS acceptance criteria (`AC-1`,
    `AC-2`, … using `SHALL` / `SHALL NOT`) and resolve all `[OPEN: ...]` items
    before coding.
  - Before merge, archive the spec to `specs/archive/` with
    `status: implemented` and map each `AC-N` to its test file in
    `## Verification`. That file needs a running test whose title cites
    `Spec NNN AC-N` (enforced by `packages/core/src/spec-harness.test.ts`).

### 2. Implement with strict Test-Driven Development

All new code (features, bug fixes, and adapter changes) must follow strict TDD:

1. **RED** — write a behavioral test for the new requirement first (titled
   `Spec NNN AC-N: ...` for Lane 2 work). Run it. Watch it fail for the right
   reason (missing behavior, not a typo).
2. **GREEN** — write the minimal code to make it pass. Run it. Confirm it
   passes and nothing else broke (`npm run verify` from repo root).
3. **REFACTOR** — clean up with tests staying green throughout.

**No production code without a failing test first.** This applies especially
to `packages/core/src/brokers/engine.ts` and `packages/core/src/brokers/matching.ts`
— the privacy-minimization gate is the single most safety-critical part of this
project. A weakened `MATCH_CONFIDENCE_THRESHOLD` or a bypassed
search-before-optout check is a privacy regression, not just a bug.

Exceptions (ask a maintainer first): throwaway prototypes/spikes (Lane 0) and
config-only changes.

## Before Opening a PR

Run the single-command local verification gate from the repository root:

```bash
npm install         # from repo root (when dependencies change)
npm run verify      # build, Rslint, tsc --noEmit, all Vitest suites + harness sensors, and app.js syntax check
```

CI (`.github/workflows/ci.yml`) runs Security, Core, CLI, Web GUI, and Docker
Build & Smoke Test on every push and PR — a failing check blocks merge.

## Broker Adapter Changes

Any change to a `packages/core/src/brokers/*.ts` adapter must be backed by
**live verification**, not assumed selectors (see `docs/ADAPTER_GUIDE.md`):

- Never guess a CSS selector, field name, or result structure you haven't
  personally observed on the live site.
- If a broker is protected by an interactive CAPTCHA/Turnstile challenge and no
  configured self-hosted solver clears it, detect it and fail closed to
  `requires_manual_verification`. See `THREAT_MODEL.md` and
  `docs/FLARESOLVERR.md` for the project's anti-bot policy.
- Document what you verified and when, directly in the adapter's docstring and
  `docs/BROKER_STATUS.md`.

## Coding Standards & Style (`[coding_standards]`, `[coding_standards_enforced]`)

- **TypeScript strict mode:** All workspaces compile with `"strict": true` (`tsc --noEmit`).
- **Automated linter (`rslint.shared.ts`):** Per-package Rslint (`@rslint/core`, 69 active rules across TypeScript workspaces) is enforced in `npm run verify` and CI alongside `packages/core/src/architecture-harness.test.ts` and `node --check` on plain JS assets/scripts.
- **Statement coverage floor (`[test_statement_coverage80]`):** Both `@abrogare/core` and `@abrogare/web` enforce a **≥ 80% statement coverage** threshold via `@vitest/coverage-v8` (`npm run test:coverage`).
- No `any` without a `// eslint-disable-next-line` comment explaining why (Rslint understands ESLint-style disable comments).
- PII is never logged. Loggers, error messages, and evidence objects must not contain raw PII fields — see `SECURITY.md` and `docs/ASSURANCE_CASE.md`.
- **OpenSSF Best Practices & OSPS Baseline:** Every PR must preserve our
  OpenSSF standards (`docs/OPENSSF_COMPLIANCE.md`, `docs/AI_SDLC.md`): top-level
  `permissions: {}` and 40-char SHA pins in workflows, `@sha256:`-pinned
  `Dockerfile` images, zero `moderate`+ production CVEs, property-based security
  tests for new untrusted-input parsers, and updated `CHANGELOG.md` /
  `docs/API_REFERENCE.md` for user-facing or interface changes.
