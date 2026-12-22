# Abrogare — Agent & Contributor Guide

> **Source-of-truth precedence:** Verified code and passing tests take
> precedence over prose in this file or archived specs. If you find a conflict
> between a document and working code, follow the verified code and flag or fix
> the stale doc — never overwrite working code to match stale prose.

Abrogare (*"Privacy as a Right."*) is a FOSS (AGPL-3.0), local-first TypeScript
monorepo (`packages/core`, `apps/web`) that removes personal data from online
data brokers without any central service holding user PII.

## Where to Look (Progressive Disclosure)

Read the canonical document for your area instead of guessing:

- **AI SDLC, risk lanes, & SDD workflow:** `docs/AI_SDLC.md`, `specs/README.md`, `CONTRIBUTING.md`
- **Architecture & decision log:** `docs/DESIGN.md`, `docs/REQUIREMENTS.md`
- **Current status & priorities:** `docs/ROADMAP.md` (and GitHub wiki after merge)
- **Threat model & anti-bot/paywall policy:** `THREAT_MODEL.md`, `SECURITY.md`
- **Broker adapters & live posture:** `docs/ADAPTER_GUIDE.md`, `docs/BROKER_STATUS.md`, `docs/FLARESOLVERR.md`
- **Encrypted store, scheduling, & Docker/HTTPS:** `docs/PEOPLE_STORE.md`, `docs/SCHEDULING.md`, `docs/DOCKER.md`, `docs/SECURITY_BENCHMARKS.md`

## Non-Negotiable Invariants

Always obey these rules; never weaken or bypass them:

1. **Preserve the privacy-minimization & anti-enrichment gate (`packages/core/src/brokers/engine.ts`, `packages/core/src/brokers/anti-enrichment.ts`).**
   Never submit a web form or email deletion letter unless an on-device match
   cleared `MATCH_CONFIDENCE_THRESHOLD` (`0.6`) and `MIN_EVIDENCE_WEIGHT`
   (`0.85`). Enforce `SEARCH_FIELDS_ALLOWLIST` during search (former-name
   queries are always name-only). Construct Tier A removal payloads strictly
   from broker-observed fields via `ObservedRemovalTarget` +
   `assertAntiEnrichmentBoundary()` (never correct typos, leak current
   city/state or married surnames, or fill unobserved web-form fields without
   explicit approval). Keep `RATE_LIMIT_COOLDOWN` failing closed with
   `transport: "none"` and zero PII sent.
2. **Never commit or log real PII or secrets.**
   Always use synthetic identities (`@example.com`, John Smith, Zaphod
   Beeblebrox) in tests and sanitized fixtures. Never write PII-shaped URLs,
   emails, or raw candidate fields into `.runs.jsonl` or persisted error strings.
   Never pass decrypted household JSON via CLI argv. Enforced by
   `packages/core/src/repo-hygiene.test.ts` and Gitleaks.
3. **Maintain strict workspace layering.**
   `apps/web` SHALL depend only on `packages/core`; `packages/core` SHALL never
   depend on `apps/*`. Move shared logic into `packages/core`. Enforced by
   `packages/core/src/architecture-harness.test.ts`.
4. **Enforce the anti-bot vs. paywall-bypass split (`THREAT_MODEL.md`).**
   Self-hosted, real-browser solvers (FlareSolverr / Turnstile solver) are
   allowed; paid third-party CAPTCHA APIs (even free tiers) are permanently
   forbidden. Never bypass a payment paywall without explicit user opt-in
   (`allowPaywallBypass`, off by default).
5. **Protect Web GUI & transport boundaries (`apps/web`).**
   Always gate routes touching household data, encrypted settings, or live
   `?probe=1` checks behind an unlocked session (`apps/web/src/server.ts`).
   Keep HTTPS default (`ABROGARE_TLS=auto`), loopback default publish, strict
   Origin/CSP/no-store headers, and vault-only App Password storage (masked in
   API/UI responses).
6. **Keep Rslint configs per-package and CI in sync.**
   Never create a root `rslint.config.*` — each workspace MUST keep its own
   `rslint.config.ts` beside its `tsconfig.json` importing `rslint.shared.ts`
   (a single root config silently drops type-aware rules, 66/69 vs. 69/69).
   Pin every GitHub Action in `.github/workflows/ci.yml` to a full 40-char SHA,
   and add a CI job whenever adding a workspace. Enforced by
   `packages/core/src/architecture-harness.test.ts` and
   `packages/core/src/repo-hygiene.test.ts`.

## Required Delivery Workflow

1. **Select the right work lane (`docs/AI_SDLC.md`):**
   - **Lane 0 (Spike):** Probe live unknowns first; record facts, discard spike code.
   - **Lane 1 (Lite):** Single-file or obvious 1–2 file fix outside safety/security boundaries → strict TDD, no spec file.
   - **Lane 2 (Full SDD):** Multi-workspace, 3+ production files with new behavior, any safety/privacy/security boundary, new persisted schema field, or new broker adapter/transport → write `specs/<NNN>-<short-slug>.md` from `specs/_templates/change.md` (or `specs/_templates/bug.md`) with numbered EARS `AC-N` (`SHALL`) criteria before writing code.
2. **Follow GitHub Flow (`CONTRIBUTING.md`):** Never commit or push directly to
   `main` (guarded by `.githooks/pre-push`). Branch from synced `main`
   (`<type>/<short-slug>`), write atomic Conventional Commits, open a PR with
   `.github/pull_request_template.md`, wait for all 5 CI jobs, and leave PRs
   open for maintainer squash-merge unless explicitly told to merge.
3. **Follow strict TDD (`RED` → `GREEN` → `REFACTOR`):** Write a failing
   behavioral test first (titled `Spec NNN AC-N: ...` for Lane 2 work), verify it fails for
   the right reason, implement the minimal fix, and refactor while green. Never
   use source-string checks in place of real behavioral tests. Inject zero-delay
   `BrokerThrottler` (`packages/core/src/brokers/throttler.ts`) in unrelated
   multi-broker integration tests so default 10–18 s live pacing does not stall
   unit suites.
4. **Verify deterministically AND independently before pushing:**
   Always run the single-command local gate from the repository root:
   ```bash
   npm run verify
   ```
   For changes touching broker adapters, encrypted storage, email transport,
   CLI, Web GUI, or Docker, also run real live verification (real HTTP/HTTPS
   round-trip, real encrypted temp file, real browser/DOM check, or sanitized
   captured fixture validated on both empty and common-name queries). Never
   hand-edit captured fixtures in `packages/core/src/brokers/__fixtures__` to
   silence scanners — exclude via `.github/codeql-config.yml` or Semgrep config.
   For Lane 2 or security-boundary PRs, run a fresh-context adversarial review
   against `AC-1..N` before finalizing.
5. **Check dependencies and clean installs honestly:** Check new packages for
   recent CVEs before pinning. Never claim a clean install without a real fresh
   `rm -rf node_modules` + `npm ci` (or `npm install` when changing deps).
6. **Close the loop and compound:** Before merge, archive any Lane 2 spec from
   `specs/` to `specs/archive/` with `status: implemented` and verified `Spec NNN AC-N`
   test mappings (`packages/core/src/spec-harness.test.ts`), sync canonical
   `docs/`, and turn recurring bug classes into deterministic tests rather than
   longer prose.
