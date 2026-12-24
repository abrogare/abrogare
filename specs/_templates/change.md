---
id: "NNN"
title: "<short descriptive title>"
status: draft # draft | approved | implemented | superseded
lane: full
created: "YYYY-MM-DD"
updated: "YYYY-MM-DD"
pr: "" # e.g. "#70" once archived
---

# Spec NNN: <Title>

> **Lifecycle rule:** Active specs in `specs/` govern one in-flight change.
> Before merge, archive this file to `specs/archive/` with `status: implemented`
> and fold durable decisions into `docs/DESIGN.md` / `docs/ROADMAP.md`.

## Problem & Outcome

- **Problem:** <1–3 sentences describing the concrete problem and why it matters.>
- **Outcome:** <Observable, measurable result when complete.>

## Non-Goals

- <Explicitly list what this change will NOT do to prevent scope creep.>

## Invariants Checked

- [ ] Privacy-minimization gate (`runRemoval()` score >= 0.6, `MIN_EVIDENCE_WEIGHT` 0.85, fail-closed cooldowns)
- [ ] Zero real PII or secrets in repo, `.runs.jsonl`, error URLs, or CLI argv
- [ ] Layering preserved (`apps/*` depend only on `packages/core`)
- [ ] Anti-bot vs. paywall-bypass policy preserved (`THREAT_MODEL.md`)
- [ ] Auth, TLS, Origin, CSP, and vault-only secret boundaries preserved

## Acceptance Criteria

Write numbered EARS criteria using prescriptive `SHALL` / `SHALL NOT` wording:

- **AC-1:** WHEN <trigger>, THE SYSTEM SHALL <observable behavior>.
- **AC-2:** IF <error or boundary condition>, THEN THE SYSTEM SHALL <fail-closed response>.

## Boundaries & Failure Modes

- **Pre-conditions:** <Assumptions or state required before execution.>
- **Post-conditions:** <Observable state after success, including persistence round-trip.>
- **Failure / undefined cases:** <Malformed input, timeouts, locked vault, concurrent saves, rate limits.>

## Open Questions

<!-- Replace with "None." before changing status to approved or implemented.
     CI fails on any [OPEN: ...] marker in approved/implemented specs. -->
- [OPEN: <ambiguity to confirm with the maintainer before coding>]

## Plan (Bounded Blast Radius)

- **Files to touch:**
  - `packages/core/src/...` — <purpose>
- **Ordered TDD slices:**
  1. <Slice 1 (covers AC-1)>
  2. <Slice 2 (covers AC-2)>

## Verification

<!-- When status: implemented, every AC-N above must map to an existing test
     file with a running test titled "Spec NNN AC-N: ...", plus an
     independent/live oracle. -->
| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `packages/core/src/...test.ts` | <real fixture, encrypted temp store, HTTP/HTTPS, or browser check> |
| AC-2 | `packages/core/src/...test.ts` | <adversarial boundary input or negative failure test> |
