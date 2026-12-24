import { describe, it, expect } from "vitest";
import type { Household } from "../people/types.js";
import {
  McpPiiBoundaryError,
  assertNoPiiInMcpOutput,
  buildOpaquePersonMap,
  collectHouseholdPiiTokens,
  sanitizeAuditEvidenceForMcp,
  sanitizeEmailRequestForMcp,
  scoreToBand,
} from "./pii-boundary.js";

function sampleHousehold(): Household {
  return {
    people: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        firstName: "Aurelia",
        lastName: "Kowalski",
        middleName: "Beatrice",
        dateOfBirth: "1984-07-19",
        emails: ["aurelia.kowalski@example.com"],
        phones: ["512-555-0194"],
        addresses: [
          {
            street: "742 Evergreen Terrace",
            city: "Springfield",
            state: "IL",
            zip: "62704",
            country: "US",
          },
        ],
        notes: "Private household reminder note",
        brokerRunHistory: {
          spokeo: {
            lastRunAt: "2026-12-01T00:00:00.000Z",
            lastStatus: "submitted",
            emailRequest: {
              ref: "req-deadbeef",
              state: "sent",
              sentAt: "2026-11-01T00:00:00.000Z",
              dueAt: "2026-12-01T00:00:00.000Z",
              brokerTicketId: "SPK-SECRET-998877",
              refusalCount: 0,
              lastUpdatedAt: "2026-11-01T00:00:00.000Z",
              transport: "smtp",
              messageId: "<req-deadbeef@example.com>",
              replyAlias: "optout-spokeo@example.com",
              lastReplyMessageId: "<reply-1@example.com>",
            },
          },
        },
        dismissedCandidates: [
          {
            brokerId: "spokeo",
            candidateId: "/Aurelia-Kowalski/IL/Springfield/p999",
            profileUrl: "https://www.spokeo.com/Aurelia-Kowalski/IL/Springfield/p999",
            observedName: "Aurelia K. Doppelganger",
            observedCity: "Springfield",
            observedState: "IL",
            observedRelatives: ["Marcus Kowalski"],
            dismissedAt: "2026-12-02T00:00:00.000Z",
          },
        ],
      },
    ],
    relationships: [],
    settings: {
      emailTransport: {
        username: "vault-smtp-user@example.com",
        fromAddress: "household-sender@example.com",
        password: ["fixture", "smtp", "cred", "xyz"].join("-"),
        imapPassword: ["fixture", "imap", "cred", "xyz"].join("-"),
      },
    },
  };
}

describe("MCP PII boundary guard (Spec 004 AC-2)", () => {
  it("maps people deterministically to opaque keys without exposing names or full UUIDs", () => {
    const h = sampleHousehold();
    const map = buildOpaquePersonMap(h);
    expect(map.size).toBe(1);
    const entry = map.get("11111111-1111-4111-8111-111111111111");
    expect(entry).toEqual({
      personKey: "person_1",
      personRef: "11111111",
    });
  });

  it("strips replyAlias, messageId, lastReplyMessageId, and brokerTicketId from email request summaries", () => {
    const h = sampleHousehold();
    const req = h.people[0].brokerRunHistory.spokeo.emailRequest!;
    const clean = sanitizeEmailRequestForMcp(req, new Date("2026-12-16T00:00:00.000Z"));
    expect(clean).toEqual({
      ref: "req-deadbeef",
      state: "sent",
      sentAt: "2026-11-01T00:00:00.000Z",
      dueAt: "2026-12-01T00:00:00.000Z",
      isOverdue: true,
      refusalCount: 0,
      transport: "smtp",
      lastUpdatedAt: "2026-11-01T00:00:00.000Z",
    });
    const raw = JSON.stringify(clean);
    expect(raw).not.toContain("replyAlias");
    expect(raw).not.toContain("optout-spokeo@example.com");
    expect(raw).not.toContain("SPK-SECRET");
  });

  it("allows strictly non-PII summaries including registered broker compliance emails", () => {
    const h = sampleHousehold();
    const safePayload = {
      personKey: "person_1",
      brokerId: "spokeo",
      complianceEmail: "privacy@spokeo.com",
      status: "submitted",
      dueCount: 3,
    };
    expect(() => assertNoPiiInMcpOutput(safePayload, h)).not.toThrow();
  });

  it("fails closed with McpPiiBoundaryError if ANY household PII or credential leaks into output", () => {
    const h = sampleHousehold();
    const leaks: Array<Record<string, unknown>> = [
      { msg: "Checked profile for Aurelia" },
      { msg: "Last name Kowalski found" },
      { msg: "Contact aurelia.kowalski@example.com" },
      { msg: "Phone 5125550194 matched" },
      { msg: "Address 742 Evergreen Terrace" },
      { msg: "City Springfield listed" },
      { msg: "DOB 1984-07-19" },
      { msg: "Reply alias optout-spokeo@example.com" },
      { msg: `SMTP cred ${["fixture", "smtp", "cred", "xyz"].join("-")}` },
      { msg: "Unrelated personal email rogue.person@example.org" },
    ];
    for (const payload of leaks) {
      expect(() => assertNoPiiInMcpOutput(payload, h)).toThrow(McpPiiBoundaryError);
    }
  });

  it("collects normalized digits for phone numbers and converts scores to coarse bands", () => {
    const tokens = collectHouseholdPiiTokens(sampleHousehold());
    expect(tokens.has("5125550194")).toBe(true);
    expect(scoreToBand(0.92)).toBe("high");
    expect(scoreToBand(0.65)).toBe("medium");
    expect(scoreToBand(0.3)).toBe("low");
    expect(scoreToBand(0)).toBe("none");
  });

  it("blocks short 2-char household names on word boundaries, short phones, and unallowlisted audit evidence keys", () => {
    const shortHousehold: Household = {
      people: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          firstName: "Bo",
          lastName: "Li",
          emails: [],
          phones: ["555-01"],
          addresses: [],
          brokerRunHistory: {},
          dismissedCandidates: [],
        },
      ],
      relationships: [],
    };

    // Normal words containing "bo"/"li" substrings must NOT false-positive
    expect(() =>
      assertNoPiiInMcpOutput({ status: "list_brokers", booleanFlag: true }, shortHousehold),
    ).not.toThrow();

    // Standalone short names and short phone digit sequences MUST fail closed
    expect(() =>
      assertNoPiiInMcpOutput({ message: "Found record for Bo" }, shortHousehold),
    ).toThrow(McpPiiBoundaryError);
    expect(() =>
      assertNoPiiInMcpOutput({ message: "Surname Li listed" }, shortHousehold),
    ).toThrow(McpPiiBoundaryError);
    expect(() =>
      assertNoPiiInMcpOutput({ message: "Matched ext 55501" }, shortHousehold),
    ).toThrow(McpPiiBoundaryError);

    // Audit evidence allowlist drops unknown/free-text fields completely
    const cleanEvidence = sanitizeAuditEvidenceForMcp({
      dryRun: true,
      method: "search_only",
      httpStatus: 200,
      complianceEmail: "privacy@spokeo.com",
      note: "Free-text adapter note containing Bo Li",
      debugLeak: "55501",
      arbitraryUrl: "https://www.spokeo.com/Bo-Li/TX/p123",
    });
    expect(cleanEvidence).toEqual({
      dryRun: true,
      method: "search_only",
      httpStatus: 200,
      complianceEmail: "privacy@spokeo.com",
    });
  });

  it("Spec 005 AC-8: blocks custom broker names, emails, URLs, and notes from crossing the Tier 1 MCP PII boundary", () => {
    const householdWithCustom: Household = {
      ...sampleHousehold(),
      customBrokers: [
        {
          id: "custom-stealth-clinic-dir",
          name: "Stealth Clinic Directory",
          legalEntityName: "Stealth Clinic Holdings LLC",
          website: "https://stealth-clinic.example.com",
          privacyUrl: "https://stealth-clinic.example.com/privacy",
          complianceEmail: "dpo@stealth-clinic.example.com",
          notes: "Sensitive local specialty provider",
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    };

    expect(() =>
      assertNoPiiInMcpOutput({ leaked: "Stealth Clinic Directory" }, householdWithCustom),
    ).toThrow(McpPiiBoundaryError);
    expect(() =>
      assertNoPiiInMcpOutput({ leaked: "custom-stealth-clinic-dir" }, householdWithCustom),
    ).toThrow(McpPiiBoundaryError);
    expect(() =>
      assertNoPiiInMcpOutput({ leaked: "dpo@stealth-clinic.example.com" }, householdWithCustom),
    ).toThrow(McpPiiBoundaryError);
    expect(() =>
      assertNoPiiInMcpOutput({ leaked: "Sensitive local specialty provider" }, householdWithCustom),
    ).toThrow(McpPiiBoundaryError);

    // Safe aggregate summary with zero custom strings passes cleanly
    expect(() =>
      assertNoPiiInMcpOutput(
        {
          catalogSummary: {
            tierACount: 16,
            tierBCount: 625,
            customBrokerCount: 1,
            excludedBrokerCount: 0,
          },
        },
        householdWithCustom,
      ),
    ).not.toThrow();
  });
});
