---
id: "029"
title: "Spec-Qualified Acceptance-Test Traceability"
status: implemented
lane: full
created: "2026-12-22"
updated: "2026-12-22"
pr: ""
---

# Spec 029: Spec-Qualified Acceptance-Test Traceability

## Problem & Outcome

- **Problem:** Spec 001 AC-7 passes when a mapped test file contains the text `AC-N` anywhere. `AC-3` exists in most specs, and comments count, so another spec's test, a comment, or a skipped test can satisfy it. Deleting or skipping the only test for Spec 024 AC-3 left the harness green because Spec 003 also cites an `AC-3` in that file.
- **Outcome:** Every implemented criterion maps to a test that runs and names both its spec and its criterion. Deleting, skipping, or commenting out that test fails `npm run verify`.

## Non-Goals

- Judging whether a test is a good test of its criterion. Mutation testing and review cover that.
- Changing production code, or rewording the criteria of archived specs.
- Adding dependencies. The parser comes from `vitest/node`, which is already installed.

## Invariants Checked

- [x] Privacy-minimization gate unchanged (no production code touched)
- [x] Zero real PII or secrets in repo
- [x] Layering preserved (`apps/*` depend only on `packages/core`)
- [x] Zero-dependency spec tooling preserved
- [x] Auth, TLS, Origin, CSP, and vault-only secret boundaries unchanged

## Acceptance Criteria

- **AC-1:** WHEN a spec has `status: implemented`, THE SYSTEM SHALL require every test file mapped to `AC-N` to contain at least one running test whose full title (its `describe` titles plus its own) cites `Spec <id>` followed by `AC-N`. A `describe` title that lists several criteria SHALL set only the spec, so each of its tests must name its own criterion. A test that names its own criterion SHALL NOT also earn the one in its `describe` title.
- **AC-2:** IF the only matching title belongs to a test that does not reliably run (deleted, commented out, `skip`, `todo`, or `fails` as a modifier or an option, `skipIf`, `runIf`, skipped by a setup hook or by another test's `only`, registered inside a condition, after a conditional exit, or inside an uncalled function, inside a skipped `describe`, given an empty `each` table, or missing a callback), THEN THE SYSTEM SHALL fail and name the spec, criterion, and test file.
- **AC-3:** IF a title cites `AC-N` for a different spec, cites `AC-N` with no spec, or has a dynamic part that could change either number, THEN THE SYSTEM SHALL NOT count it toward this spec's criterion.
- **AC-4:** IF a mapped path is outside what Vitest collects (`src/**/*.test.ts` in `packages/core` and `apps/web`, excluding `node_modules`), THEN THE SYSTEM SHALL fail.
- **AC-5:** WHERE a criterion older than this spec has no executable test, THE SYSTEM SHALL accept it only from a fixed exception list that gives a reason, and SHALL fail when an entry is stale or names Spec 029 or later.
- **AC-6:** IF a spec's frontmatter `id` differs from its filename prefix, or two spec files share an `id` once leading zeros are ignored, THEN THE SYSTEM SHALL fail, because citations resolve by `id`.
- **AC-7:** THE SYSTEM SHALL document the `Spec NNN AC-N` title format in `AGENTS.md`, `CONTRIBUTING.md`, `docs/AI_SDLC.md`, `specs/README.md`, both spec templates, and the pull request template.

## Boundaries & Failure Modes

- **Pre-conditions:** Mapped test files are TypeScript that the bundled parser accepts.
- **Post-conditions:** This spec replaces the citation rule in Spec 001 AC-7. The rest of Spec 001 still applies.
- **Failure cases:** A file that does not parse fails the harness. Titles that are not literals, templates, or joined literals count as citing nothing. Aliased test functions (`const live = it`) are not recognized, so they count as absent. So do callbacks and options that the file does not define exactly once, and every test in a file that redefines `it`, `test`, or `describe`. Some unusual tests that do run are rejected too, such as one inside a `try` block.
- **Known limits:** A test that returns early at run time, has no assertions, uses an `each` table or loop that is empty but not written as `[]`, or is skipped by a helper, an aliased hook, or a renamed test context still counts as running. A test with no criterion of its own earns the single one in its `describe` title, so review must check that such suites cover one criterion. When several tests cite one criterion, deleting one of them passes.

## Open Questions

- None.

## Plan (Bounded Blast Radius)

- **Files to touch:**
  - `packages/core/src/spec-harness.test.ts` for the rule and its tests
  - Existing test files, titles only, where a citation lacks its spec number
  - The seven documents in AC-7
- **Ordered TDD slices:**
  1. Title collection and citation parsing (AC-1, AC-2, AC-3)
  2. Path and `id` checks (AC-4, AC-6)
  3. Exception list, then title fixes until the live repository passes (AC-1, AC-5)
  4. Documentation (AC-7)

## Verification

| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `packages/core/src/spec-harness.test.ts` | Every live and archived spec in the repository passes the rule; accepted shapes checked against what Vitest runs |
| AC-2 | `packages/core/src/spec-harness.test.ts` | Delete, skip, comment out, and mark as `todo` the real Spec 024 AC-3 test; the harness fails each time |
| AC-3 | `packages/core/src/spec-harness.test.ts` | Same probe: the Spec 003 AC-3 test in that file no longer satisfies Spec 024 |
| AC-4 | `packages/core/src/spec-harness.test.ts` | Compared with the `include` globs in both Vitest configs |
| AC-5 | `packages/core/src/spec-harness.test.ts` | Stale and too-new entries rejected |
| AC-6 | `packages/core/src/spec-harness.test.ts` | Mismatched and duplicate ids rejected |
| AC-7 | `packages/core/src/spec-harness.test.ts` | Read from the live documents |
