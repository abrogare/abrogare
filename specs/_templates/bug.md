---
id: "NNN"
title: "<short bug title>"
status: draft # draft | approved | implemented | superseded
lane: full
created: "YYYY-MM-DD"
updated: "YYYY-MM-DD"
pr: "" # e.g. "#70" once archived
---

# Bug Spec NNN: <Title>

> **Use only for Lane 2 bugs** (cross-workspace, security/privacy boundary, or
> persisted-state corruption). Simple 1–2 file bugs use Lane 1 (strict TDD, no
> spec file). Archive to `specs/archive/` with `status: implemented` before merge.

## Problem & Outcome

- **Problem:** <Observed defect and user/security impact.>
- **Outcome:** <Verified behavior after the class of bug is fixed.>

## Reproduction & Root Cause

- **Live / fixture reproduction:** <Exact steps, inputs, or fixture that trigger the defect.>
- **Root cause (class of bug):** <Why it happens and where else the same pattern exists.>
- **Why existing tests missed it:** <Gap in prior test oracle or boundary coverage.>

## Non-Goals

- <Unrelated refactors or behavior changes excluded from this fix.>

## Invariants Checked

- [ ] Privacy-minimization gate and fail-closed defaults preserved
- [ ] Zero real PII or secrets in repo, logs, error URLs, or CLI argv
- [ ] Layering and auth/TLS/Origin boundaries preserved

## Acceptance Criteria

- **AC-1:** WHEN <reproduction condition>, THE SYSTEM SHALL <corrected behavior>.
- **AC-2:** IF <related boundary/regression input>, THEN THE SYSTEM SHALL <safe behavior>.

## Open Questions

<!-- Replace with "None." before setting status: approved or implemented. -->
- None.

## Verification

<!-- Each mapped file needs a running test titled "Spec NNN AC-N: ...". -->

| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `packages/core/src/...test.ts` | <failing RED repro test + live round-trip / browser verification> |
| AC-2 | `packages/core/src/...test.ts` | <boundary/sibling-writer regression check> |
