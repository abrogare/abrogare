# Abrogare AI-Native SDLC & Spec-Driven Development Playbook

How humans and coding agents plan, build, verify, ship, and compound changes in
Abrogare. Grounded in 2026 empirical engineering evidence and sized for a
local-first, privacy-critical TypeScript monorepo.

## Core Principles

1. **Verification is the bottleneck, not code generation.** Agents generate
   diffs quickly, which shifts risk downstream into cognitive debt, review
   fatigue, and the test-oracle problem (an agent writing both code and tests
   from the same wrong assumption). Every stage below exists to reduce review
   load and verify behavior independently.
2. **Code and passing tests override stale prose.** Specs are point-in-time
   change contracts; living system truth resides in executable tests and
   canonical `docs/`. When prose conflicts with verified code, follow the code
   and fix the stale doc.
3. **Contracts over multi-file pipelines.** Frontier models need crisp intent,
   explicit non-goals, prescriptive invariants, and deterministic feedback
   loops — not five-file boilerplate rituals that trigger rubber-stamping.
4. **Mechanical sensors over prose wishes.** Whenever an invariant can be
   checked deterministically (Vitest, Rslint, `tsc`, Gitleaks, Semgrep, Trivy,
   or Docker smoke tests), enforce it in CI rather than relying on an agent to
   remember a paragraph.
5. **Zero external SDD tool lock-in.** Abrogare uses plain repo-native Markdown
   plus native Vitest sensors — no `spec-kit`, `OpenSpec`, `BMAD`, or `Kiro`
   CLI dependencies. This preserves minimal supply-chain surface
   (`THREAT_MODEL.md`) and works identically across Hermes, Claude Code, Codex,
   and human contributors.

## Risk-Tiered Work Lanes

Match process weight to decision weight. Never use a multi-stage spec for a
one-line fix, and never skip a spec on a security or cross-workspace change.

| Lane | When to Use | Required Workflow |
| --- | --- | --- |
| **Lane 0 — Spike / Discovery** | Unknown live broker behavior, anti-bot/paywall recon, or exploratory UX where requirements are not yet known | Run bounded read-only probes or disposable prototypes first. Record verified facts in `docs/BROKER_STATUS.md` or `docs/SPIKE_FINDINGS.md`, discard spike code, then graduate to Lane 1 or Lane 2. **SDD is an execution tool, not a discovery tool.** |
| **Lane 1 — Lite (TDD-Only)** | Single-file or obvious 1–2 file bug fixes, copy/UI tweaks, dependency bumps, or doc/chore edits outside safety/security boundaries | Short issue/PR summary → strict TDD (`RED` → `GREEN` → `REFACTOR`) → `npm run verify` → live verification if touching server, CLI, UI, or adapters → PR. |
| **Lane 2 — Full Spec-First SDD** | Any change touching (a) 2+ workspaces or 3+ production files with new behavior, (b) a safety, privacy, or security boundary (`runRemoval()`, matching gate, crypto/vault store, `.runs.jsonl` logger, auth/TLS/Origin/CSP, anti-bot/paywall policy, or email transport), (c) a new persisted schema/state field, or (d) a new broker adapter or transport | Full 5-stage closed loop below starting with `specs/<NNN>-<short-slug>.md`. |

## The 5-Stage Closed Loop (Lane 2)

### Stage 1: Specify (Contract of Intent — ~1 Page Max)

Create `specs/<NNN>-<short-slug>.md` from `specs/_templates/change.md` (or
`specs/_templates/bug.md` for complex cross-boundary bugs). Keep it concise
(roughly 80–150 lines) so reviewers read it carefully instead of skimming:

- **Problem & Outcome** and explicit **Non-Goals** (prevents scope creep).
- **Invariants Checked** against Abrogare's non-negotiable guarantees.
- **Numbered EARS Acceptance Criteria** (`AC-1`, `AC-2`, …) using prescriptive
  `SHALL` / `SHALL NOT` wording (`WHEN`, `WHILE`, `IF … THEN`, `WHERE`).
- **Boundaries & Failure Modes** (pre-conditions, post-conditions, and error or
  undefined behavior — explicitly naming edge cases before test generation).
- **Open Questions** marked `[OPEN: ...]` whenever an assumption is uncertain.
  Never guess silently; resolve every `[OPEN: ...]` with the maintainer before
  moving the spec to `status: approved`.
- **Plan (Bounded Blast Radius):** concrete files to touch and ordered TDD
  slices inside the same spec file (no separate multi-file plan sprawl).

Pause for maintainer review on the spec before writing production code whenever
requirements, architecture, or privacy trade-offs are materially ambiguous.

### Stage 2: Build (Strict TDD + Spec Traceability)

Implement one slice and one `AC-N` at a time:

1. **RED:** Write a failing behavioral test whose title cites `Spec NNN AC-N`
   (e.g., `it("Spec 029 AC-1: ...", ...)`).
   Run it and confirm it fails for the right reason.
2. **GREEN:** Write the minimal production code to make it pass.
3. **REFACTOR:** Simplify while keeping all tests green.

Never substitute source-string checks for user-observable behavior.

### Stage 3: Verify (Computational Harness + Independent Oracles)

1. **Deterministic local gate:** Run `npm run verify` from the repository root
   (builds all workspaces, runs per-package Rslint, `tsc --noEmit`, all Vitest
   suites including `packages/core/src/repo-hygiene.test.ts`,
   `packages/core/src/architecture-harness.test.ts`, and
   `packages/core/src/spec-harness.test.ts`, and `node --check apps/web/public/app.js`).
2. **Break the test-oracle problem:** Unit mocks generated by the same session
   that wrote the code cannot prove intent alone. Exercise at least one
   independent oracle proportionate to the change: a sanitized real captured
   fixture, a real encrypted temp vault round-trip, a real HTTP/HTTPS
   round-trip, a real headless Chromium DOM/screenshot pass, or adversarial
   negative boundary tests.
3. **Fresh-context adversarial review (Lane 2 and security boundaries):** Before
   opening or finalizing the PR, run an independent review pass from a clean
   context window (or human reviewer) that inspects the diff against `AC-1..N`,
   the non-negotiable invariants, and actual command output — never trusting the
   authoring session's self-report.
4. **Advisory third-party review (pull requests):** CodeRabbit (`.coderabbit.yaml`)
   posts an independent AI review (it skips PRs that change only excluded
   paths, such as lockfiles and captured fixtures), and SonarQube Cloud automatic analysis
   (`.sonarcloud.properties`) reports reliability, security, and maintainability
   issues on new code. Both are advisory: address or explicitly disposition
   their findings in the PR, but they never replace step 3, the computational
   sensors, or a human merge decision.

### Stage 4: Ship (GitHub Flow + PR Evidence Packet)

- Branch from synced `main` (`<type>/<short-slug>`), make atomic Conventional
  Commits, and fill out `.github/pull_request_template.md` completely (lane,
  spec path, per-AC verification, and live-oracle proof).
- Wait for every required job in `.github/workflows/ci.yml` (`Security`, `Core`,
  `CLI`, `Web GUI`, and `Docker Image Build & Smoke Test`) to pass on the exact
  PR head.
- Leave PRs open for maintainer review and squash-merge by default.

### Stage 5: Compound & Close (Anti-Drift Loop)

1. **Archive the change spec before merge:** Move
   `specs/<NNN>-<short-slug>.md` to `specs/archive/<NNN>-<short-slug>.md`, set
   `status: implemented`, and fill `## Verification` so every `AC-N` maps to an
   existing test file with a running test titled `Spec NNN AC-N` (enforced by
   `packages/core/src/spec-harness.test.ts`). Comments, skipped or conditional
   tests, and another spec's `AC-N` do not count. Keeping `specs/` strictly for
   in-flight work prevents shipped specs from polluting future agent context.
2. **Sync canonical docs:** Fold durable architectural decisions ("why") into
   `docs/DESIGN.md` and live coverage/status into `docs/ROADMAP.md` and
   `docs/BROKER_STATUS.md` in the same PR. Check the separate `abrogare.wiki`
   repo after merges that change user-facing status.
3. **Harness-first compounding:** Whenever a bug, live probe failure, or review
   finding exposes a recurring class of mistake, add a deterministic test or
   sensor (`packages/core/src/architecture-harness.test.ts` or
   `packages/core/src/repo-hygiene.test.ts`) first. Add prose to `AGENTS.md`
   only for standing rules that cannot be checked mechanically.

## Mechanical Sensors Active in CI

| Invariant | Enforced By |
| --- | --- |
| No real PII, local paths, RFC1918 IPs, or secrets | `packages/core/src/repo-hygiene.test.ts` + Gitleaks |
| GitHub Actions pinned to 40-char SHAs & Playwright Docker tag locked | `packages/core/src/repo-hygiene.test.ts` |
| Strict workspace layering (`apps/*` → `packages/core` only) | `packages/core/src/architecture-harness.test.ts` |
| Per-package Rslint isolation (no root config dropping type-aware rules) | `packages/core/src/architecture-harness.test.ts` |
| Every workspace covered by a CI job & frontend JS syntax checked in CI | `packages/core/src/architecture-harness.test.ts` + `.github/workflows/ci.yml` |
| Anti-bot policy (zero third-party CAPTCHA-solving dependencies) & clean `dist/` builds | `packages/core/src/architecture-harness.test.ts` |
| Zero broken repo-relative paths in core governance docs | `packages/core/src/architecture-harness.test.ts` |
| Stage-0 structured GitHub Issue intake forms (lane routing + PII warning) | `packages/core/src/architecture-harness.test.ts` + `.github/ISSUE_TEMPLATE/config.yml` |
| Spec frontmatter, archive lifecycle, EARS `SHALL` wording, zero `[OPEN:]`, and `Spec NNN AC-N` → running-test traceability | `packages/core/src/spec-harness.test.ts` |
| SAST, dependency CVEs, container CVEs, and default-HTTPS DISA STIG smoke test | `.github/workflows/ci.yml` (Semgrep, `npm audit --audit-level=moderate`, Trivy, Docker) |
| Immutable `@sha256:` Docker base images & top-level `permissions: {}` on every workflow | `packages/core/src/repo-hygiene.test.ts` + OpenSSF Scorecard |
| Property-based security fuzzing (`fast-check`) on untrusted-input boundaries | `packages/core/src/security-fuzz.test.ts` + OpenSSF Scorecard `Fuzzing` |
| SLSA provenance + CycloneDX SBOM attestation + Cosign keyless signing + `SHA256SUMS.txt` | `.github/workflows/publish-ghcr.yml` + `.github/workflows/desktop-build.yml` |

## Mandatory OpenSSF Best Practices & OSPS Baseline Gate

Abrogare treats **OpenSSF Best Practices Passing** (`https://www.bestpractices.dev/en/criteria/0`), **OpenSSF OSPS Baseline v2026.08.28** (`https://baseline.openssf.org/`, Levels 1–2 minimum, Level 3 path), and **OpenSSF Scorecard** as non-negotiable engineering standards (tracked in [`docs/OPENSSF_COMPLIANCE.md`](./OPENSSF_COMPLIANCE.md)):

- **Zero unaddressed Code Scanning alerts:** Every open alert across CodeQL, OpenSSF Scorecard, Semgrep, Trivy, and `zizmor` (`gh api repos/abrogare/abrogare/code-scanning/alerts?state=open`) must be fixed at the root or—only when provably non-exploitable—dismissed with an auditable `OSPS-VM-06.02` justification.
- **Full supply-chain pinning:** Every GitHub Action is 40-char SHA-pinned with `persist-credentials: false`, every workflow declares top-level `permissions: {}`, and every external `Dockerfile` `FROM` image is pinned by immutable `@sha256:` digest (without hyphenated `AS` stage aliases).
- **Governance & trust artifacts stay current:** `SECURITY.md`, `GOVERNANCE.md`, `.github/CODEOWNERS`, `CHANGELOG.md`, `docs/API_REFERENCE.md`, `docs/OPENSSF_COMPLIANCE.md`, and `https://abrogare.org/.well-known/security.txt` must be updated in the same PR whenever interfaces, threat boundaries, or release processes change.
