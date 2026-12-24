---
id: "028"
title: "Canonical California residency gate at letter and route boundaries"
status: implemented
lane: full
created: "2026-12-22"
updated: "2026-12-23"
pr: ""
---

# Bug Spec 028: Canonical California residency gate at letter and route boundaries

## Problem & Outcome

- **Problem:** `POST /api/people/:id/brokers/:brokerId/email-draft` and `POST /api/people/:id/brokers/:brokerId/email-send` resolve `body.jurisdictionId` via `getJurisdiction()` (which trims and lowercases input), then check California residency against the raw `body.jurisdictionId === "us-ca"` string. A non-canonical spelling such as `"US-CA"` or `" us-ca"` resolves to California (`us-ca`) while bypassing the residency check (CWE-841). Additionally, the shared core letter builders (`draftRemovalEmail`, `draftRegistryDeletionEmail`, `draftFollowUpEmail`) accept explicit `us-ca` for non-California members without enforcing California residency.
- **Outcome:** Explicit `jurisdictionId` input is canonicalized once via `getJurisdiction()`, California residency is enforced on the canonical `explicit.id === "us-ca"` in both web routes and inside the shared core letter-generation path (`packages/core/src/email/letter-generator.ts`), and non-California members are rejected fail-closed before any draft is generated or outbound email is queued/sent.

- **Inferred California (added 2026-12-23):** When no `jurisdictionId` was supplied, the letter law came from the listing alone. A Washington member with an old California listing got, and the automated pipeline sent, a letter citing California law. The UI then sent that draft's `us-ca` back and `email-send` rejected it with 400. A California listing now gets California law only when the member currently lives there.

## Reproduction & Root Cause

- **Live / fixture reproduction:** For a synthetic non-California member (e.g., Seattle, WA or Madison, WI), pass `jurisdictionId: "US-CA"` or `" us-ca"` to `draftRemovalEmail`, `draftRegistryDeletionEmail`, `draftFollowUpEmail`, `POST /api/people/:id/brokers/:brokerId/email-draft`, or `POST /api/people/:id/brokers/:brokerId/email-send`. Previously, both web routes returned 200 and generated/sent California CCPA/Delete Act text, and all three core builders accepted `"us-ca"`, `"US-CA"`, and `" us-ca"`.
- **Root cause (class of bug):** Validation-vs-use mismatch (CWE-841): `getJurisdiction()` normalizes with `id.trim().toLowerCase()`, but route guards compared the raw unnormalized string to `"us-ca"`, and the core letter builders lacked an explicit-California residency gate altogether.
- **Why existing tests missed it:** `apps/web/src/cppa-routes.test.ts` only tested exact lowercase `"us-ca"` on `email-draft`, did not test `email-send` or non-canonical spellings (`"US-CA"`, `" us-ca"`), and `packages/core/src/email/letter-generator.test.ts` only tested that § 1798.121 Sensitive PI did not fire for a non-CA member rather than rejecting explicit `us-ca` outright.

## Non-Goals

- Changing `observedState` inference for any state other than California.
- Adding residency gates to non-California jurisdictions or to historical record-keeping routes that name a jurisdiction explicitly (`email-status` `mark_sent`, `complaint-packet`).
- Changing UI jurisdiction dropdown values.

## Invariants Checked

- [x] Privacy-minimization gate and fail-closed defaults preserved
- [x] Zero real PII or secrets in repo, logs, error URLs, or CLI argv
- [x] Layering and auth/TLS/Origin boundaries preserved

## Acceptance Criteria

- **AC-1:** WHEN a caller passes an explicit `jurisdictionId` that canonicalizes to `"us-ca"` (including `"us-ca"`, `"US-CA"`, and `" us-ca"`) to `draftRemovalEmail`, `draftRegistryDeletionEmail`, or `draftFollowUpEmail` for a member whose primary address is not in California, THE SYSTEM SHALL throw `CaliforniaResidencyRequiredError` and SHALL NOT return a letter draft.
- **AC-2:** WHEN a client posts an explicit `jurisdictionId` that canonicalizes to `"us-ca"` (including `"us-ca"`, `"US-CA"`, and `" us-ca"`) to `POST /api/people/:id/brokers/:brokerId/email-draft` or `POST /api/people/:id/brokers/:brokerId/email-send` for a member whose primary address is not in California, THE SYSTEM SHALL reject the request with HTTP 400, SHALL NOT return a draft, and SHALL NOT invoke SMTP transport or queue/persist an outbound email request.
- **AC-3:** WHEN a caller or API client passes `"us-ca"` (or a non-canonical spelling such as `"US-CA"` or `" us-ca"`) for an eligible California resident whose primary address is in California, THE SYSTEM SHALL normalize the jurisdiction ID to `"us-ca"` and SHALL generate the intended CCPA / Delete Act letter (including § 1798.121 Sensitive PI clauses when broker disclosures apply).
- **AC-4:** WHEN no `jurisdictionId` is supplied and the broker listing shows California for a member whose primary address is not in California, THE SYSTEM SHALL draft initial and follow-up letters under `us-general` and SHALL NOT cite California law, including `11 CCR § 7063` in a signed authorized-agent letter. A primary address counts as Californian for every accepted spelling of the United States, including `United States of America`.
- **AC-5:** WHEN a client drafts a letter for such a listing, THE SYSTEM SHALL accept the draft's own `jurisdictionId` on `email-send`, and SHALL record `us-general` on `email-send` and on `email-status` `mark_sent` when `jurisdictionId` is omitted.
- **AC-6:** WHEN a follow-up is drafted without a `jurisdictionId`, by a route or by the background worker, THE SYSTEM SHALL keep the law recorded on the original request, unless that was California law and the member no longer lives there. WHEN any letter is sent, or marked sent by hand, THE SYSTEM SHALL record the law that letter used and the listing it named, and SHALL recalculate the due date from the original send date if the law changed. WHEN an initial letter is sent again while the earlier request is still open, THE SYSTEM SHALL keep that request's reference and dates; once the deadline has passed or the broker has finished, THE SYSTEM SHALL start a new request. WHEN a final notice is marked sent by hand, THE SYSTEM SHALL record the supplied law and keep the notice's 7-day due date, in the vault and on the dashboard. IF a sent letter cannot be saved, THEN THE SYSTEM SHALL say that it was sent and must not be sent again.
- **AC-7:** WHEN the web UI sends a previewed letter, from Brokers & Runs or the Broker Directory, THE SYSTEM SHALL send that preview's kind, recipient, `jurisdictionId`, and reference, SHALL NOT offer sending while a replacement draft is loading or after it fails, SHALL NOT carry an inferred law to another listing, and SHALL NOT discard a letter drafted while another was being sent. IF the request or the broker's address changed after the preview, or the preview's reference belongs to another request, THEN THE SYSTEM SHALL refuse to send it and ask for a new draft.

## Accepted Trade-off

- A general US letter for a California listing can hint that the member no longer lives in California. The maintainer accepted this on 2026-12-23: the alternative is claiming a legal right the member does not have. The letter still never states where the member lives now.

## Open Questions

- None.

## Verification

| Criterion | Test File | Independent / Live Oracle |
| --- | --- | --- |
| AC-1 | `packages/core/src/email/letter-generator.test.ts` | Failing RED unit tests across all three core builders (`draftRemovalEmail`, `draftRegistryDeletionEmail`, `draftFollowUpEmail`) with `"us-ca"`, `"US-CA"`, and `" us-ca"` for a non-CA synthetic member |
| AC-2 | `apps/web/src/cppa-routes.test.ts` | Failing RED HTTP route tests on `POST /email-draft` and `POST /email-send` asserting 400 rejection, no draft payload, and zero SMTP send calls / persisted requests for `"us-ca"`, `"US-CA"`, and `" us-ca"` |
| AC-3 | `packages/core/src/email/letter-generator.test.ts`, `apps/web/src/cppa-routes.test.ts` | Positive regression tests verifying an eligible CA synthetic resident still receives `jurisdictionId: "us-ca"`, Delete Act citations, and § 1798.121 Sensitive PI clauses via core builders and web routes |
| AC-4 | `packages/core/src/email/letter-generator.test.ts` | Failing RED unit tests on the initial letter, all three follow-up kinds, signed-agent letters, and country spellings, plus a California-resident control |
| AC-5 | `apps/web/src/email-transport-routes.test.ts` | HTTP tests through search, draft, mark-sent, and SMTP send against a real encrypted store, each starting from an empty record |
| AC-6 | `apps/web/src/email-transport-routes.test.ts`, `apps/web/src/pipeline-routes.test.ts` | Failing RED HTTP and live background-worker tests that read the sent message, stored request, and dashboard due date |
| AC-7 | `apps/web/src/email-settings-ui.test.ts`, `apps/web/src/email-transport-routes.test.ts` | Failing RED Chromium tests, one per screen, that hold and refuse draft requests, then read the message handed to SMTP and the stored request; failing RED route tests that send an outdated preview |
