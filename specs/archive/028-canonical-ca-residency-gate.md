---
id: "028"
title: "Canonical California residency gate at letter and route boundaries"
status: implemented
lane: full
created: "2026-12-22"
updated: "2026-12-22"
pr: ""
---

# Bug Spec 028: Canonical California residency gate at letter and route boundaries

## Problem & Outcome

- **Problem:** `POST /api/people/:id/brokers/:brokerId/email-draft` and `POST /api/people/:id/brokers/:brokerId/email-send` resolve `body.jurisdictionId` via `getJurisdiction()` (which trims and lowercases input), then check California residency against the raw `body.jurisdictionId === "us-ca"` string. A non-canonical spelling such as `"US-CA"` or `" us-ca"` resolves to California (`us-ca`) while bypassing the residency check (CWE-841). Additionally, the shared core letter builders (`draftRemovalEmail`, `draftRegistryDeletionEmail`, `draftFollowUpEmail`) accept explicit `us-ca` for non-California members without enforcing California residency.
- **Outcome:** Explicit `jurisdictionId` input is canonicalized once via `getJurisdiction()`, California residency is enforced on the canonical `explicit.id === "us-ca"` in both web routes and inside the shared core letter-generation path (`packages/core/src/email/letter-generator.ts`), and non-California members are rejected fail-closed before any draft is generated or outbound email is queued/sent.

## Reproduction & Root Cause

- **Live / fixture reproduction:** For a synthetic non-California member (e.g., Seattle, WA or Madison, WI), pass `jurisdictionId: "US-CA"` or `" us-ca"` to `draftRemovalEmail`, `draftRegistryDeletionEmail`, `draftFollowUpEmail`, `POST /api/people/:id/brokers/:brokerId/email-draft`, or `POST /api/people/:id/brokers/:brokerId/email-send`. Previously, both web routes returned 200 and generated/sent California CCPA/Delete Act text, and all three core builders accepted `"us-ca"`, `"US-CA"`, and `" us-ca"`.
- **Root cause (class of bug):** Validation-vs-use mismatch (CWE-841): `getJurisdiction()` normalizes with `id.trim().toLowerCase()`, but route guards compared the raw unnormalized string to `"us-ca"`, and the core letter builders lacked an explicit-California residency gate altogether.
- **Why existing tests missed it:** `apps/web/src/cppa-routes.test.ts` only tested exact lowercase `"us-ca"` on `email-draft`, did not test `email-send` or non-canonical spellings (`"US-CA"`, `" us-ca"`), and `packages/core/src/email/letter-generator.test.ts` only tested that § 1798.121 Sensitive PI did not fire for a non-CA member rather than rejecting explicit `us-ca` outright.

## Non-Goals

- Changing how non-explicit (inferred) jurisdictions work for Tier A anti-enrichment (`observedState` inference when `jurisdictionId` is omitted).
- Adding residency gates to non-California jurisdictions or to historical record-keeping routes (`email-status` `mark_sent`, `complaint-packet`).
- Changing UI jurisdiction dropdown values.

## Invariants Checked

- [x] Privacy-minimization gate and fail-closed defaults preserved
- [x] Zero real PII or secrets in repo, logs, error URLs, or CLI argv
- [x] Layering and auth/TLS/Origin boundaries preserved

## Acceptance Criteria

- **AC-1:** WHEN a caller passes an explicit `jurisdictionId` that canonicalizes to `"us-ca"` (including `"us-ca"`, `"US-CA"`, and `" us-ca"`) to `draftRemovalEmail`, `draftRegistryDeletionEmail`, or `draftFollowUpEmail` for a member whose primary address is not in California, THE SYSTEM SHALL throw `CaliforniaResidencyRequiredError` and SHALL NOT return a letter draft.
- **AC-2:** WHEN a client posts an explicit `jurisdictionId` that canonicalizes to `"us-ca"` (including `"us-ca"`, `"US-CA"`, and `" us-ca"`) to `POST /api/people/:id/brokers/:brokerId/email-draft` or `POST /api/people/:id/brokers/:brokerId/email-send` for a member whose primary address is not in California, THE SYSTEM SHALL reject the request with HTTP 400, SHALL NOT return a draft, and SHALL NOT invoke SMTP transport or queue/persist an outbound email request.
- **AC-3:** WHEN a caller or API client passes `"us-ca"` (or a non-canonical spelling such as `"US-CA"` or `" us-ca"`) for an eligible California resident whose primary address is in California, THE SYSTEM SHALL normalize the jurisdiction ID to `"us-ca"` and SHALL generate the intended CCPA / Delete Act letter (including § 1798.121 Sensitive PI clauses when broker disclosures apply).

## Open Questions

- None.

## Verification

| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `packages/core/src/email/letter-generator.test.ts` | Failing RED unit tests across all three core builders (`draftRemovalEmail`, `draftRegistryDeletionEmail`, `draftFollowUpEmail`) with `"us-ca"`, `"US-CA"`, and `" us-ca"` for a non-CA synthetic member |
| AC-2 | `apps/web/src/cppa-routes.test.ts` | Failing RED HTTP route tests on `POST /email-draft` and `POST /email-send` asserting 400 rejection, no draft payload, and zero SMTP send calls / persisted requests for `"us-ca"`, `"US-CA"`, and `" us-ca"` |
| AC-3 | `packages/core/src/email/letter-generator.test.ts`, `apps/web/src/cppa-routes.test.ts` | Positive regression tests verifying an eligible CA synthetic resident still receives `jurisdictionId: "us-ca"`, Delete Act citations, and § 1798.121 Sensitive PI clauses via core builders and web routes |
