import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalEncryptedFileStore } from "../people/local-file-store.js";
import { addPerson, editPerson, updatePersonDropTracking } from "../people/person-commands.js";
import {
  addBusinessDaysUtc,
  buildRegulatorComplaintPacket,
  computeDropAmendUnlockAt,
  computeStatutoryDeadlines,
  extractSensitivePiCategories,
  generateAuthorizedAgentPermissionLetter,
  getActiveDropCycleDays,
  summarizeHouseholdCompliance,
} from "./cppa-compliance.js";
import type { Household } from "../people/types.js";

describe("CPPA & California Delete Act first-class compliance", () => {
  it("Spec 007 AC-3: computes weekday business-day and calendar milestones (10bd ack, 15bd opt-out, 45d/90d deletion) and AB 883 30-day cycle boundary", () => {
    // 2026-12-07 is a Monday
    const sentAt = "2026-12-07T15:00:00.000Z";
    // +10 business days from Mon Dec 7 = Mon Dec 21, 2026
    expect(addBusinessDaysUtc(new Date(sentAt), 10).toISOString()).toBe("2026-12-21T15:00:00.000Z");
    // +15 business days from Mon Dec 7 = Mon Dec 28, 2026
    expect(addBusinessDaysUtc(new Date(sentAt), 15).toISOString()).toBe("2026-12-28T15:00:00.000Z");

    // Before 10bd: nothing overdue
    const early = computeStatutoryDeadlines({
      sentAt,
      jurisdictionId: "us-ca",
      state: "sent",
      now: new Date("2026-12-18T12:00:00.000Z"),
    });
    expect(early.confirmReceiptDueAt).toBe("2026-12-21T15:00:00.000Z");
    expect(early.optOutDueAt).toBe("2026-12-28T15:00:00.000Z");
    expect(early.deletionDueAt).toBe("2027-01-21T15:00:00.000Z");
    expect(early.extendedDeletionDueAt).toBe("2027-03-07T15:00:00.000Z");
    expect(early.ackOverdue).toBe(false);
    expect(early.optOutOverdue).toBe(false);
    expect(early.deletionOverdue).toBe(false);

    // Day 11 business days later (still state "sent"): ack overdue, opt-out not yet
    const mid = computeStatutoryDeadlines({
      sentAt,
      jurisdictionId: "us-ca",
      state: "sent",
      now: new Date("2026-12-22T16:00:00.000Z"),
    });
    expect(mid.ackOverdue).toBe(true);
    expect(mid.optOutOverdue).toBe(false);
    expect(mid.deletionOverdue).toBe(false);

    // If broker already acknowledged ("received"), ackOverdue must be false even after 10bd
    const acked = computeStatutoryDeadlines({
      sentAt,
      jurisdictionId: "us-ca",
      state: "received",
      now: new Date("2026-12-29T16:00:00.000Z"),
    });
    expect(acked.ackOverdue).toBe(false);
    expect(acked.optOutOverdue).toBe(true);
    expect(acked.deletionOverdue).toBe(false);

    // After 45 calendar days -> deletionOverdue true (unless terminal state)
    const late = computeStatutoryDeadlines({
      sentAt,
      jurisdictionId: "us-ca",
      state: "received",
      now: new Date("2027-01-25T16:00:00.000Z"),
    });
    expect(late.deletionOverdue).toBe(true);

    const terminal = computeStatutoryDeadlines({
      sentAt,
      jurisdictionId: "us-ca",
      state: "done_claimed",
      now: new Date("2027-01-25T16:00:00.000Z"),
    });
    expect(terminal.ackOverdue).toBe(false);
    expect(terminal.optOutOverdue).toBe(false);
    expect(terminal.deletionOverdue).toBe(false);

    // AB 883 exact UTC year boundary: 45 days in 2026 -> 30 days on/after 2027-01-01T00:00:00Z
    expect(getActiveDropCycleDays(new Date("2026-12-31T23:59:59.000Z"))).toBe(45);
    expect(getActiveDropCycleDays(new Date("2027-01-01T00:00:00.000Z"))).toBe(30);

    // Sensitive PI category extractor maps CPPA flags cleanly
    expect(
      extractSensitivePiCategories({
        minors: true,
        accountLogins: false,
        govIds: true,
        citizenship: false,
        union: false,
        sexualOrientation: false,
        genderIdentity: false,
        biometrics: false,
        preciseGeolocation: true,
        reproductiveHealth: false,
        sharedForeignActor: false,
        sharedFederalGov: false,
        sharedStateGov: false,
        sharedLawEnforcementNoSubpoena: false,
        sharedGenAiDeveloper: false,
      }),
    ).toEqual([
      "personal information of minors under 16",
      "government-issued identifiers",
      "precise geolocation",
    ]);
  });

  it("Spec 007 AC-4: persists DROP tracking + authorized-agent metadata through encrypted store round-trips, validates official 11 CCR § 7614 codes, and generates truthful 11 CCR §§ 7063/7621 permission template", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-cppa-drop-"));
    try {
      const storePath = join(dir, "household.enc.json");
      const pass = "cppa-compliance-test-pass-2026!";
      const store = new LocalEncryptedFileStore(storePath, pass);
      const created = await addPerson(store, {
        firstName: "Elena",
        lastName: "Marquez",
        emails: ["elena@example.com"],
        addresses: [{ street: "500 Capitol Mall", city: "Sacramento", state: "CA", zip: "95814" }],
        authorizationRole: "authorized_adult",
        writtenPermissionOnFile: true,
        authorizedAgentName: "Sam Marquez",
        authorizedAgentEmail: "sam@example.com",
        writtenPermissionSignedAt: "2026-12-10",
      });

      const submittedAt = "2026-12-15T18:00:00.000Z";
      const updated = await updatePersonDropTracking(store, created.id, {
        submittedAt,
        residencyVerified: true,
        lastDropStatus: "record_deleted",
        authorizedAgentDisclosed: true,
        notes: "Submitted via CalPrivacy DROP portal",
      });

      // 45-day amend/cancel lock per 11 CCR § 7620(d)
      expect(updated.dropTracking?.canAmendOrCancelAt).toBe(
        computeDropAmendUnlockAt(submittedAt),
      );
      expect(updated.dropTracking?.canAmendOrCancelAt).toBe("2027-01-29T18:00:00.000Z");

      // Re-open encrypted store from disk and edit unrelated field -> sibling metadata survives intact
      const reopened = new LocalEncryptedFileStore(storePath, pass);
      await editPerson(reopened, created.id, { notes: "Household member note" });
      const reloadedHousehold = await reopened.load();
      const reloadedPerson = reloadedHousehold.people[0]!;
      expect(reloadedPerson.dropTracking).toMatchObject({
        submittedAt,
        residencyVerified: true,
        lastDropStatus: "record_deleted",
        authorizedAgentDisclosed: true,
        canAmendOrCancelAt: "2027-01-29T18:00:00.000Z",
      });
      expect(reloadedPerson.authorizedAgentName).toBe("Sam Marquez");
      expect(reloadedPerson.authorizedAgentEmail).toBe("sam@example.com");
      expect(reloadedPerson.writtenPermissionSignedAt).toBe("2026-12-10");

      // Invalid DROP status code must fail closed
      await expect(
        updatePersonDropTracking(reopened, created.id, {
          // @ts-expect-error testing invalid enum rejection at runtime
          lastDropStatus: "invented_status",
        }),
      ).rejects.toThrow();

      // Truthful 11 CCR §§ 7063 & 7621 permission letter template
      const template = generateAuthorizedAgentPermissionLetter({
        consumerFullName: "Elena Marquez",
        consumerEmail: "elena@example.com",
        consumerState: "CA",
        agentFullName: "Sam Marquez",
        agentEmail: "sam@example.com",
        generatedOn: "2026-12-17",
      });
      expect(template.markdown).toContain("11 CCR § 7063");
      expect(template.markdown).toContain("11 CCR § 7621");
      expect(template.markdown).toContain("Elena Marquez");
      expect(template.markdown).toContain("Sam Marquez");
      expect(template.markdown).toContain("Consumer Signature");
      expect(template.markdown).toMatch(/residency.*verif/i);
      expect(template.markdown).toMatch(/cannot cancel.*without.*express/i);
      expect(template.markdown).not.toMatch(/\/s\/|electronically signed by Elena/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Spec 007 AC-5: builds deterministic regulator complaint evidence packet redacted by default and full when explicitly opted in", () => {
    const baseInput = {
      person: {
        id: "11111111-1111-4111-8111-111111111111",
        firstName: "Elena",
        lastName: "Marquez",
        emails: ["elena@example.com"],
        phones: ["+1-916-555-0199"],
        addresses: [
          { street: "500 Capitol Mall", city: "Sacramento", state: "CA", zip: "95814", country: "US" },
        ],
        brokerRunHistory: {},
        dismissedCandidates: [],
      },
      broker: {
        brokerId: "cppa-4242",
        brokerName: "Example Data Corp",
        legalEntityName: "Example Data Holdings LLC",
        complianceEmail: "privacy@example.com",
        cppaBrokerId: "4242",
      },
      emailRequest: {
        ref: "req-a1b2c3d4",
        state: "sent" as const,
        sentAt: "2026-10-01T12:00:00.000Z",
        dueAt: "2026-11-15T12:00:00.000Z",
        refusalCount: 1,
        lastUpdatedAt: "2026-10-20T12:00:00.000Z",
        transport: "smtp" as const,
        messageId: "<req-a1b2c3d4@mail.example.com>",
        replyAlias: "elena+broker42@example.com",
      },
      now: new Date("2026-12-17T12:00:00.000Z"),
    };

    // Default: redacted (includePersonalDetails: false) -> ZERO consumer PII
    const redacted = buildRegulatorComplaintPacket(baseInput);
    expect(redacted.redacted).toBe(true);
    expect(redacted.json.requestRef).toBe("req-a1b2c3d4");
    expect(redacted.json.broker.cppaBrokerId).toBe("4242");
    expect(redacted.json.deadlines.ackOverdue).toBe(true);
    expect(redacted.json.deadlines.optOutOverdue).toBe(true);
    expect(redacted.json.deadlines.deletionOverdue).toBe(true);
    expect(redacted.json.regulator.url).toBe("https://cppa.ca.gov/webapplications/complaint");
    expect(redacted.markdown).toContain("OVERDUE");
    expect(redacted.markdown).toContain("4242");
    expect(redacted.markdown).not.toContain("<req-a1b2c3d4@mail.example.com>");

    const redactedSerialized = JSON.stringify(redacted.json) + "\n" + redacted.markdown;
    expect(redactedSerialized).not.toContain("Elena");
    expect(redactedSerialized).not.toContain("Marquez");
    expect(redactedSerialized).not.toContain("elena@example.com");
    expect(redactedSerialized).not.toContain("elena+broker42@example.com");
    expect(redactedSerialized).not.toContain("Sacramento");
    expect(redactedSerialized).not.toContain("500 Capitol Mall");
    expect(redactedSerialized).not.toContain("916-555-0199");

    const full = buildRegulatorComplaintPacket({
      ...baseInput,
      includePersonalDetails: true,
    });
    expect(full.redacted).toBe(false);
    expect(full.markdown).toContain("Elena Marquez");
    expect(full.markdown).toContain("Sacramento, CA");
    expect(full.markdown).toContain("elena+broker42@example.com");
    expect(full.markdown).toContain("<req-a1b2c3d4@mail.example.com>");
    expect(full.markdown).not.toContain("500 Capitol Mall");
    expect(full.markdown).not.toContain("916-555-0199");

    // Non-PII household compliance summary
    const household: Household = {
      people: [
        {
          ...baseInput.person,
          dropTracking: {
            submittedAt: "2026-12-01T00:00:00.000Z",
            residencyVerified: true,
            authorizedAgentDisclosed: false,
            lastDropStatus: "submitted",
          },
          brokerRunHistory: {
            "cppa-4242": {
              lastRunAt: "2026-10-01T12:00:00.000Z",
              lastStatus: "submitted",
              emailRequest: baseInput.emailRequest,
            },
          },
        },
      ],
      relationships: [],
    };
    const summary = summarizeHouseholdCompliance(household, new Date("2026-12-17T12:00:00.000Z"));
    expect(summary).toEqual({
      californiaResidentsCount: 1,
      dropSubmittedCount: 1,
      overdueAckCount: 1,
      overdueOptOutCount: 1,
      overdueDeletionCount: 1,
      activeDropCycleDays: 45,
    });
  });

  it("hardens adversarial edge cases: ackOverdue stays true on user actions, redacted exports omit transport IDs, invalid calendar dates/control chars rejected, and § 7621(c) cited", async () => {
    // User-side escalation/final notice must NOT clear overdue receipt acknowledgement
    for (const userOnlyState of ["final_notice_sent", "escalated"] as const) {
      const dl = computeStatutoryDeadlines({
        sentAt: "2026-08-03T12:00:00.000Z",
        jurisdictionId: "us-ca",
        state: userOnlyState,
        now: new Date("2026-08-25T12:00:00.000Z"),
      });
      expect(dl.ackOverdue).toBe(true);
    }

    // Default-redacted complaint packet must omit raw messageId, ticket ID, and reply Message-ID
    const redacted = buildRegulatorComplaintPacket({
      person: {
        id: "11111111-1111-4111-8111-111111111111",
        firstName: "Elena",
        lastName: "Marquez",
        emails: ["elena@example.com"],
        addresses: [{ street: "500 Capitol Mall", city: "Sacramento", state: "CA", zip: "95814", country: "US" }],
      },
      broker: { brokerId: "cppa-4242", brokerName: "Acme Data", complianceEmail: "privacy@example.com" },
      emailRequest: {
        ref: "req-deadbeef",
        state: "sent",
        sentAt: "2026-10-01T12:00:00.000Z",
        dueAt: "2026-11-15T12:00:00.000Z",
        lastUpdatedAt: "2026-10-01T12:00:00.000Z",
        refusalCount: 0,
        messageId: "<secret-outbound-1@personal-domain.example.com>",
        brokerTicketId: "TICKET-SENSITIVE-999",
        lastReplyMessageId: "<reply-id-2@broker.example.org>",
      },
    });
    expect(redacted.json.request.messageId).toBeNull();
    expect(redacted.json.request.brokerTicketId).toBeNull();
    expect(redacted.json.request.lastReplyMessageId).toBeNull();
    expect(redacted.markdown).not.toContain("secret-outbound-1");
    expect(redacted.markdown).not.toContain("TICKET-SENSITIVE-999");
    expect(redacted.markdown).not.toContain("reply-id-2");

    // Permission letter cites 11 CCR § 7621(c) and pre-submission disclosure
    const perm = generateAuthorizedAgentPermissionLetter({
      consumerFullName: "Elena Marquez",
      agentFullName: "Jordan Agent",
    });
    expect(perm.markdown).toContain("11 CCR § 7621(c)");
    expect(perm.markdown).not.toContain("11 CCR § 7621(d)");
    expect(perm.markdown).toMatch(/Before submitting a deletion request in DROP/i);

    // Control characters in DROP notes and impossible calendar dates fail closed
    const dir = await mkdtemp(join(tmpdir(), "abrogare-cppa-val-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "vault.enc.json"), ["test", "pass", "val"].join("-"));
      const p = await addPerson(store, {
        firstName: "Elena",
        lastName: "Marquez",
        addresses: [{ street: "500 Capitol Mall", city: "Sacramento", state: "CA", zip: "95814" }],
      });
      await expect(
        updatePersonDropTracking(store, p.id, { notes: "bad\u0007control" }),
      ).rejects.toThrow();
      await expect(
        editPerson(store, p.id, { writtenPermissionSignedAt: "2026-02-30" }),
      ).rejects.toThrow();
      await expect(
        editPerson(store, p.id, { authorizedAgentName: "Bad\nAgent" }),
      ).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
