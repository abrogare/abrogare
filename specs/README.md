# Abrogare Change Specifications (`specs/`)

Lightweight, zero-dependency Spec-First SDD for Abrogare. See `docs/AI_SDLC.md`
for the full lifecycle, risk-tiered lanes, and empirical rationale.

## Active vs. Archived Specs

- **`specs/<NNN>-<short-slug>.md`** — Active, in-flight change specs only
  (`status: draft` or `status: approved`).
- **`specs/archive/<NNN>-<short-slug>.md`** — Historical change specs after
  implementation (`status: implemented` or `status: superseded`).
- **`specs/_templates/`** — Concise templates (`change.md` and `bug.md`).

> **Precedence rule:** Archived specs are point-in-time intent records, NOT a
> live mirror of system behavior. Live truth lives in executable tests and
> canonical `docs/`. Never overwrite verified code to match an archived spec.

## When a Spec Is Required

| Lane | Scope | Spec Required? |
| --- | --- | --- |
| **Lane 0 — Spike** | Unknown broker behavior, anti-bot recon, or exploratory UX | No — probe first, record facts in `docs/BROKER_STATUS.md` or `docs/SPIKE_FINDINGS.md`, discard spike code |
| **Lane 1 — Lite** | Single-file or obvious 1–2 file fixes, copy tweaks, chores, or doc edits outside safety/security boundaries | No — strict TDD + `npm run verify` + PR |
| **Lane 2 — Full SDD** | 2+ workspaces, 3+ production files with new behavior, any safety/privacy/security boundary, new persisted schema field, or new broker adapter/transport | **Yes** — `specs/<NNN>-<short-slug>.md` before production code |

## EARS Acceptance-Criteria Syntax

Write every acceptance criterion with a sequential ID (`AC-1`, `AC-2`, …) and
prescriptive `SHALL` / `SHALL NOT` wording:

| Pattern | Form |
| --- | --- |
| Ubiquitous | `THE SYSTEM SHALL <behavior>.` |
| Event-driven | `WHEN <trigger>, THE SYSTEM SHALL <behavior>.` |
| State-driven | `WHILE <state>, THE SYSTEM SHALL <behavior>.` |
| Unwanted / fail-closed | `IF <condition>, THEN THE SYSTEM SHALL <response>.` |
| Optional / opt-in | `WHERE <feature enabled>, THE SYSTEM SHALL <behavior>.` |

## What CI Enforces (`packages/core/src/spec-harness.test.ts`)

Every non-template spec in `specs/` and `specs/archive/` is checked
deterministically in `npm run verify` and CI:

1. Valid frontmatter (`id`, `title`, `status`, `lane`, `created`, `updated`).
2. Directory matches lifecycle: `specs/` holds only `draft`/`approved`;
   `specs/archive/` holds only `implemented`/`superseded`.
3. Required headings present, numbered `AC-N` criteria use `SHALL` /
   `SHALL NOT`, and zero `[OPEN:` or `[NEEDS CLARIFICATION` markers remain once
   `status` is `approved` or `implemented`.
4. When `status: implemented`, every `AC-N` appears in `## Verification` with
   an existing test file. That file needs a running test whose full title
   (`describe` titles plus its own) cites `Spec NNN AC-N`, for example
   `it("Spec 029 AC-1: ...")` or `describe("Spec 029")` around `it("AC-1: ...")`.
   A `describe` that lists several criteria sets only the spec, and a test that
   names its own criterion earns only that one. Comments and skipped, `todo`,
   `fails`, or conditional tests do not count.
