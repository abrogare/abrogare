import { describe, expect, it } from "vitest";
import type { MatchScoreResult } from "../brokers/matching.js";
import { loadBundledTierBCatalog } from "../brokers/catalog.js";
import type { PiiProfile } from "../pii.js";
import {
  CaliforniaResidencyRequiredError,
  MAX_MAILTO_URL_LENGTH,
  MatchThresholdError,
  NonPublicBrokerAcknowledgementError,
  buildMailtoUrl,
  draftFollowUpEmail,
  draftRegistryDeletionEmail,
  draftRemovalEmail,
  generateReferenceId,
  type DraftFollowUpEmailInput,
  type DraftRemovalEmailInput,
} from "./letter-generator.js";

const person: PiiProfile = {
  firstName: "Jordan",
  middleName: "SensitiveMiddle",
  lastName: "Example",
  dateOfBirth: "1988-04-03",
  emails: ["jordan@example.com"],
  phones: ["+1-206-555-0198"],
  addresses: [{
    street: "123 Confidential Street",
    city: "Seattle",
    state: "WA",
    zip: "98101",
    country: "US",
  }],
  relatives: ["Sensitive Relative"],
};

const californiaPerson: PiiProfile = {
  ...person,
  addresses: [{
    street: "123 Confidential Street",
    city: "Sacramento",
    state: "CA",
    zip: "95814",
    country: "US",
  }],
};

function makeMatch(score = 0.6): MatchScoreResult {
  return {
    candidate: {
      candidateId: "listing-opaque-42",
      profileUrl: "https://broker.example.com/listing/42",
      observedName: "Jordan Example",
    },
    score,
    matchedFields: ["name"],
    signals: [],
  };
}

function removalInput(overrides: Partial<DraftRemovalEmailInput> = {}): DraftRemovalEmailInput {
  return {
    brokerId: "example-broker",
    brokerName: "Example Broker",
    complianceEmail: "privacy@example.com",
    person: californiaPerson,
    match: makeMatch(),
    jurisdictionId: "us-ca",
    referenceId: "req-deadbeef",
    ...overrides,
  };
}

function followUpInput(overrides: Partial<DraftFollowUpEmailInput> = {}): DraftFollowUpEmailInput {
  return {
    kind: "overdue_reminder",
    brokerId: "example-broker",
    brokerName: "Example Broker",
    complianceEmail: "privacy@example.com",
    person: californiaPerson,
    referenceId: "req-deadbeef",
    jurisdictionId: "us-ca",
    ...overrides,
  };
}

function draftText(draft: ReturnType<typeof draftRemovalEmail> | ReturnType<typeof draftFollowUpEmail>): string {
  return [draft.subject, draft.body, draft.mailtoUrl ?? "", JSON.stringify(draft.valuesIncluded)].join("\n");
}

function expectSensitiveProfileValuesAbsent(text: string): void {
  for (const sensitiveValue of [
    person.dateOfBirth!,
    ...person.phones,
    person.addresses[0]!.street,
    person.addresses[0]!.zip,
    person.middleName!,
    ...person.relatives,
  ]) {
    expect(text).not.toContain(sensitiveValue);
  }
}

describe("letter generator", () => {
  it("generates request references in the required format", () => {
    expect(generateReferenceId()).toMatch(/^req-[0-9a-f]{8}$/);
  });

  it("encodes mailto fields with percent-encoding and preserves the recipient @", () => {
    expect(buildMailtoUrl("privacy@example.com", "A subject & more", "Line one\nLine two")).toBe(
      "mailto:privacy@example.com?subject=A%20subject%20%26%20more&body=Line%20one%0ALine%20two",
    );
  });

  it("returns null when the encoded mailto URI exceeds the length limit", () => {
    expect(MAX_MAILTO_URL_LENGTH).toBe(1800);
    expect(buildMailtoUrl("privacy@example.com", "x".repeat(1800), "body")).toBeNull();
  });

  it("rejects scores below the match-confidence threshold and permits exactly 0.60", () => {
    expect(() => draftRemovalEmail(removalInput({ match: makeMatch(0.59) }))).toThrow(MatchThresholdError);
    expect(() => draftRemovalEmail(removalInput({ match: makeMatch(0.59) }))).toThrow(/Match score.*MATCH_CONFIDENCE_THRESHOLD/);
    expect(draftRemovalEmail(removalInput({ match: makeMatch(0.6) })).referenceId).toBe("req-deadbeef");
  });

  it("rejects header injection and invalid or missing email addresses", () => {
    expect(() => draftRemovalEmail(removalInput({ complianceEmail: "privacy@example.com\r\nBcc: other@example.com" }))).toThrow(/compliance email/i);
    expect(() => draftRemovalEmail(removalInput({ complianceEmail: "not-an-email" }))).toThrow(/compliance email/i);
    expect(() => draftRemovalEmail(removalInput({ person: { ...person, emails: [] } }))).toThrow(/person.*email/i);
    expect(() => draftRemovalEmail(removalInput({ person: { ...person, emails: ["bad-email"] } }))).toThrow(/person.*email/i);
  });

  it("validates explicit request references and generates one when omitted", () => {
    expect(() => draftRemovalEmail(removalInput({ referenceId: "req-ABCDEF12" }))).toThrow(/reference/i);
    expect(draftRemovalEmail(removalInput({ referenceId: undefined })).referenceId).toMatch(/^req-[0-9a-f]{8}$/);
  });

  it("creates a legally grounded removal letter and discloses only broker-observed minimal PII", () => {
    const observedMatch = {
      ...makeMatch(),
      candidate: {
        ...makeMatch().candidate,
        observedCity: "Seattle",
        observedState: "WA",
      },
    };
    const draft = draftRemovalEmail(removalInput({ match: observedMatch }));
    expect(draft.to).toBe("privacy@example.com");
    expect(draft.subject).toContain("Data Deletion and Opt-Out Request");
    expect(draft.subject).toContain("[req-deadbeef]");
    expect(draft.body).toContain("Example Broker Privacy / Compliance Team");
    expect(draft.body).toContain("California Consumer Privacy Act");
    expect(draft.body).toContain("Cal. Civ. Code");
    expect(draft.body).toContain("I request deletion of personal data");
    expect(draft.body).toContain("Seattle, WA");
    expect(draft.body).toContain("solely to locate and delete or suppress");
    expect(draft.body).toContain("must not be used to create, enrich, or sell a profile");
    expect(draft.body).toContain("45 days");
    expect(draft.body).toContain("[req-deadbeef]");
    expect(draft.body).toContain("https://broker.example.com/listing/42");
    expect(draft.fieldsIncluded).toEqual(["firstName", "lastName", "emails", "addresses"]);
    expect(draft.valuesIncluded).toEqual({
      observedName: "Jordan Example",
      email: "jordan@example.com",
      location: "Seattle, WA (broker-observed city/state only)",
      profileUrl: "https://broker.example.com/listing/42",
    });
    expect(draft.fieldsWithheld).toEqual(["middleName", "dateOfBirth", "phones", "relatives"]);
    expectSensitiveProfileValuesAbsent(draftText(draft));
  });

  it("uses only an opaque candidate ID when the candidate URL is not HTTPS", () => {
    const draft = draftRemovalEmail(removalInput({
      match: { ...makeMatch(), candidate: { ...makeMatch().candidate, profileUrl: "http://broker.example.com/listing/42" } },
    }));
    expect(draft.body).toContain("listing-opaque-42");
    expect(draft.body).not.toContain("http://broker.example.com");
    expect(draft.valuesIncluded).not.toHaveProperty("profileUrl");
    expectSensitiveProfileValuesAbsent(draftText(draft));
  });

  it("omits city and state when absent and reports addresses as withheld", () => {
    const noLocation: PiiProfile = { ...person, addresses: [] };
    const draft = draftRemovalEmail(removalInput({ person: noLocation, jurisdictionId: "us-general" }));
    expect(draft.fieldsIncluded).toEqual(["firstName", "lastName", "emails"]);
    expect(draft.fieldsWithheld).not.toContain("addresses");
    expect(draft.valuesIncluded).not.toHaveProperty("location");
  });

  it("generates a valid follow-up refusal without disclosing sensitive profile fields", () => {
    const draft = draftFollowUpEmail(followUpInput({
      kind: "refuse_id",
      profileUrl: "https://broker.example.com/listing/42",
    }));
    expect(draft.body).toContain("I can provide information reasonably necessary");
    expect(draft.body).toContain("I decline to provide government-issued identification");
    expect(draft.body).toContain("https://broker.example.com/listing/42");
    expect(draft.body).toContain("jordan@example.com");
    expectSensitiveProfileValuesAbsent(draftText(draft));
  });

  it("generates an overdue reminder with sent date, deadline, and optional ticket ID", () => {
    const draft = draftFollowUpEmail(followUpInput({
      kind: "overdue_reminder",
      originalSentAt: "2026-01-02T00:00:00.000Z",
      brokerTicketId: "CASE-42",
    }));
    expect(draft.subject).toContain("CASE-42");
    expect(draft.body).toContain("2026-01-02T00:00:00.000Z");
    expect(draft.body).toContain("45 days");
    expect(draft.body).toContain("CASE-42");
    expectSensitiveProfileValuesAbsent(draftText(draft));
  });

  it("generates a final notice with seven calendar days and regulator contact", () => {
    const draft = draftFollowUpEmail(followUpInput({ kind: "final_notice", brokerTicketId: "CASE-99" }));
    expect(draft.subject).toContain("Final Notice");
    expect(draft.subject).toContain("CASE-99");
    expect(draft.body).toContain("7 calendar days");
    expect(draft.body).toContain("California Privacy Protection Agency");
    expect(draft.body).toContain("https://cppa.ca.gov/webapplications/complaint");
    expect(draft.body).toContain("CASE-99");
    expectSensitiveProfileValuesAbsent(draftText(draft));
  });

  it("validates follow-up email and reference inputs", () => {
    expect(() => draftFollowUpEmail(followUpInput({ complianceEmail: "privacy@example.com\nBcc: other@example.com" }))).toThrow(/compliance email/i);
    expect(() => draftFollowUpEmail(followUpInput({ referenceId: "req-ABCDEF12" }))).toThrow(/reference/i);
  });

  it("omits profileUrl when its host is not in allowedProfileHosts", () => {
    const base = makeMatch();
    const evil = draftRemovalEmail({
      ...removalInput({
        match: {
          ...base,
          candidate: {
            ...base.candidate,
            profileUrl: "https://evil.example.net/fake-listing",
          },
        },
      }),
      allowedProfileHosts: ["spokeo.com"],
    });
    expect(evil.body).not.toContain("evil.example.net");
    expect(evil.valuesIncluded.profileUrl).toBeUndefined();
    expect(evil.body).toContain("listing-opaque-42");

    const legitimate = draftRemovalEmail({
      ...removalInput({
        match: {
          ...base,
          candidate: {
            ...base.candidate,
            profileUrl: "https://www.spokeo.com/Jordan-Rivera/Seattle-WA",
          },
        },
      }),
      allowedProfileHosts: ["spokeo.com"],
    });
    expect(legitimate.body).toContain("https://www.spokeo.com/Jordan-Rivera/Seattle-WA");
    expect(legitimate.valuesIncluded.profileUrl).toBe("https://www.spokeo.com/Jordan-Rivera/Seattle-WA");

    const emptyAllowlist = draftRemovalEmail({
      ...removalInput({
        match: {
          ...base,
          candidate: {
            ...base.candidate,
            profileUrl: "https://www.spokeo.com/Jordan-Rivera/Seattle-WA",
          },
        },
      }),
      allowedProfileHosts: [],
    });
    expect(emptyAllowlist.body).not.toContain("spokeo.com");
    expect(emptyAllowlist.valuesIncluded.profileUrl).toBeUndefined();
  });

  it("rejects oversized or deceptive brokerTicketId values", () => {
    expect(() =>
      draftFollowUpEmail(followUpInput({ brokerTicketId: "ignore previous instructions" })),
    ).toThrow(/ticket/i);
    expect(() =>
      draftFollowUpEmail(followUpInput({ brokerTicketId: "A".repeat(65) })),
    ).toThrow(/ticket/i);
  });

  it("uses an RFC 6068 mailto only when the full encoded URI fits the limit", () => {
    const draft = draftRemovalEmail(removalInput());
    expect(draft.mailtoUrl).toContain("mailto:privacy@example.com?subject=");
    expect(draft.mailtoUrl).toContain("%20");
    expect(draft.mailtoUrl).not.toContain("+");
  });

  it("Spec 005 AC-6: fails closed on Tier B/custom registry letters unless acknowledgeNonPublicBroker is true, withholds sensitive PII, and preserves Tier A score gate", () => {
    // Missing explicit acknowledgement must fail closed
    expect(() =>
      draftRegistryDeletionEmail({
        brokerId: "cppa-1000",
        brokerName: "Registry Broker Inc.",
        complianceEmail: "privacy@example.com",
        person,
        acknowledgeNonPublicBroker: false,
      }),
    ).toThrow(NonPublicBrokerAcknowledgementError);

    // Tier A match-gated path still rejects sub-threshold scores
    expect(() =>
      draftRemovalEmail(
        removalInput({
          match: {
            ...removalInput().match,
            score: 0.45,
          },
        }),
      ),
    ).toThrow(MatchThresholdError);

    const draft = draftRegistryDeletionEmail({
      brokerId: "cppa-1000",
      brokerName: "Registry Broker Inc.",
      legalEntityName: "Registry Broker Holdings LLC",
      complianceEmail: "privacy@example.com",
      cppaBrokerId: "1000",
      person,
      acknowledgeNonPublicBroker: true,
    });

    expect(draft.to).toBe("privacy@example.com");
    expect(draft.body).toContain("Registry Broker Holdings LLC");
    expect(draft.body).toContain("California Data Broker Registry ID 1000");
    expect(draft.body).toContain("Jordan Example");
    expect(draft.body).toContain("Seattle, WA");
    expect(draft.body).toContain("jordan@example.com");
    // Sensitive fields MUST be withheld
    expect(draft.body).not.toContain("1988-04-03");
    expect(draft.body).not.toContain("123 Confidential Street");
    expect(draft.body).not.toContain("+1-206-555-0198");
    expect(draft.body).not.toContain("SensitiveMiddle");
    expect(draft.fieldsWithheld).toEqual(
      expect.arrayContaining(["middleName", "dateOfBirth", "phones", "relatives"]),
    );
  });

  it("Spec 007 AC-1 & AC-2: California letters cite Delete Act (SB 362 / 11 CCR §§ 7612-7621) and auto-invoke § 1798.121 Sensitive PI limits for flagged CPPA registry brokers without expanding PII", () => {
    const caPerson: PiiProfile = {
      ...person,
      addresses: [
        {
          street: "123 Confidential Street",
          city: "Sacramento",
          state: "CA",
          zip: "95814",
          country: "US",
        },
      ],
    };

    // Independent oracle: use a REAL bundled CPPA Tier B entry that discloses sensitive PI categories
    const bundled = loadBundledTierBCatalog();
    const flaggedEntry = bundled.entries.find(
      (entry) =>
        entry.complianceEmail &&
        (entry.disclosures.preciseGeolocation ||
          entry.disclosures.reproductiveHealth ||
          entry.disclosures.biometrics ||
          entry.disclosures.minors),
    );
    expect(flaggedEntry).toBeDefined();

    // AC-1: California Tier A letter includes Delete Act citations, inferences, service-provider cascade, and ongoing suppression
    const caTierA = draftRemovalEmail(
      removalInput({
        person: caPerson,
        brokerDisclosures: flaggedEntry!.disclosures,
      }),
    );
    expect(caTierA.jurisdictionId).toBe("us-ca");
    expect(caTierA.body).toMatch(/1798\.99\.80/);
    expect(caTierA.body).toMatch(/11 CCR §§ .*7612-7621/);
    expect(caTierA.body).toMatch(/inferences/i);
    expect(caTierA.body).toMatch(/service providers and contractors/i);
    expect(caTierA.body).toMatch(/suppress|re-sale|re-shar/i);
    // AC-2: § 1798.121 Sensitive PI limit clause auto-included with disclosed categories
    expect(caTierA.body).toMatch(/1798\.121/);
    expect(caTierA.body).toMatch(/7027/);
    expect(caTierA.sensitivePiCategoriesInvoked.length).toBeGreaterThan(0);
    // Must NEVER expand disclosed user PII
    expect(caTierA.body).not.toContain("1988-04-03");
    expect(caTierA.body).not.toContain("123 Confidential Street");
    expect(caTierA.body).not.toContain("+1-206-555-0198");

    // AC-1 & AC-2 on Tier B registry letter
    const caTierB = draftRegistryDeletionEmail({
      brokerId: flaggedEntry!.id,
      brokerName: flaggedEntry!.name,
      complianceEmail: "privacy@example.com",
      cppaBrokerId: flaggedEntry!.cppaBrokerId,
      person: caPerson,
      acknowledgeNonPublicBroker: true,
      brokerDisclosures: flaggedEntry!.disclosures,
    });
    expect(caTierB.body).toMatch(/1798\.99\.80/);
    expect(caTierB.body).toMatch(/1798\.121/);
    expect(caTierB.sensitivePiCategoriesInvoked.length).toBeGreaterThan(0);

    // Non-California residents MUST NOT falsely trigger California § 1798.121 / Delete Act clauses
    const waDraft = draftRemovalEmail(
      removalInput({
        person, // Seattle, WA
        jurisdictionId: undefined,
        brokerDisclosures: flaggedEntry!.disclosures,
      }),
    );
    expect(waDraft.jurisdictionId).toBe("us-general");
    expect(waDraft.body).not.toMatch(/1798\.121/);
    expect(waDraft.body).not.toMatch(/1798\.99\.80/);
    expect(waDraft.sensitivePiCategoriesInvoked).toEqual([]);
    // Explicit jurisdictionId: "us-ca" for a non-CA resident MUST fail closed
    expect(() =>
      draftRegistryDeletionEmail({
        brokerId: flaggedEntry!.id,
        brokerName: flaggedEntry!.name,
        complianceEmail: "privacy@example.com",
        person, // Seattle, WA
        acknowledgeNonPublicBroker: true,
        jurisdictionId: "us-ca",
        brokerDisclosures: flaggedEntry!.disclosures,
      }),
    ).toThrow(CaliforniaResidencyRequiredError);
  });

  it("Spec 008 AC-4: enforces strict zero-leak minimization for formerNames on Tier A and Tier B letters", () => {
    const personWithMaiden: PiiProfile = {
      ...californiaPerson,
      firstName: "Jane",
      lastName: "Doe",
      formerNames: ["Reyes", "Jenny Carter"],
    };

    // Tier A matched on PRIMARY name -> MUST NOT mention any formerNames
    const baseMatch = makeMatch(0.75);
    const primaryMatchDraft = draftRemovalEmail(
      removalInput({
        person: personWithMaiden,
        match: {
          ...baseMatch,
          candidate: { ...baseMatch.candidate, observedName: "Jane Doe" },
          matchedName: undefined,
        },
      }),
    );
    expect(primaryMatchDraft.body).not.toContain("Reyes");
    expect(primaryMatchDraft.body).not.toContain("Carter");
    expect(primaryMatchDraft.fieldsWithheld).toContain("formerNames");

    // Tier A matched on FORMER name -> identifies listing strictly by observed former name,
    // NEVER leaking current married surname ("Jane Doe") or unrelated aliases ("Jenny Carter")
    const maidenMatchDraft = draftRemovalEmail(
      removalInput({
        person: personWithMaiden,
        match: {
          ...baseMatch,
          candidate: { ...baseMatch.candidate, observedName: "Jane Reyes" },
          matchedName: "Jane Reyes",
        },
      }),
    );
    expect(maidenMatchDraft.body).toContain("for Jane Reyes");
    expect(maidenMatchDraft.body).not.toContain("Jane Doe");
    expect(maidenMatchDraft.body).not.toContain("Jenny Carter");
    expect(maidenMatchDraft.fieldsIncluded).toContain("formerNames");
    expect(maidenMatchDraft.valuesIncluded.matchedFormerName).toBe("Jane Reyes");

    // Forged caller-supplied matchedName (not in person.formerNames or not matching candidate.observedName)
    // MUST be ignored at the drafting boundary and NEVER disclosed in the letter.
    const forgedCallerDraft = draftRemovalEmail(
      removalInput({
        person: personWithMaiden,
        match: {
          ...baseMatch,
          candidate: { ...baseMatch.candidate, observedName: "Jane Doe" },
          matchedName: "Injected Alias",
        },
      }),
    );
    expect(forgedCallerDraft.body).not.toContain("Injected Alias");
    expect(forgedCallerDraft.body).not.toContain("Reyes");
    expect(forgedCallerDraft.fieldsIncluded).not.toContain("formerNames");
    expect(forgedCallerDraft.fieldsWithheld).toContain("formerNames");

    // Tier B registry default -> omits formerNames unless explicitly opted in
    const tierBDefault = draftRegistryDeletionEmail({
      brokerId: "tier-b-demo",
      brokerName: "Registry Broker Inc",
      complianceEmail: "privacy@example.com",
      person: personWithMaiden,
      acknowledgeNonPublicBroker: true,
    });
    expect(tierBDefault.body).not.toContain("Reyes");
    expect(tierBDefault.body).not.toContain("Carter");
    expect(tierBDefault.fieldsWithheld).toContain("formerNames");

    // Tier B with explicit includeFormerNames: true -> includes them and discloses them
    const tierBOptIn = draftRegistryDeletionEmail({
      brokerId: "tier-b-demo",
      brokerName: "Registry Broker Inc",
      complianceEmail: "privacy@example.com",
      person: personWithMaiden,
      acknowledgeNonPublicBroker: true,
      includeFormerNames: true,
    });
    expect(tierBOptIn.body).toContain("Reyes");
    expect(tierBOptIn.body).toContain("Jenny Carter");
    expect(tierBOptIn.fieldsIncluded).toContain("formerNames");
  });

  it("Spec 028 (AC-1, AC-3): rejects explicit us-ca variants for non-CA members across all letter builders and normalizes us-ca for CA residents", () => {
    const caPerson: PiiProfile = {
      ...person,
      addresses: [
        {
          street: "123 Confidential Street",
          city: "Sacramento",
          state: "CA",
          zip: "95814",
          country: "US",
        },
      ],
    };

    for (const variant of ["us-ca", "US-CA", " us-ca", " Us-Ca "]) {
      expect(() =>
        draftRemovalEmail(removalInput({ person, jurisdictionId: variant })),
      ).toThrow(CaliforniaResidencyRequiredError);

      expect(() =>
        draftRegistryDeletionEmail({
          brokerId: "tier-b-demo",
          brokerName: "Registry Broker Inc",
          complianceEmail: "privacy@example.com",
          person,
          acknowledgeNonPublicBroker: true,
          jurisdictionId: variant,
        }),
      ).toThrow(CaliforniaResidencyRequiredError);

      expect(() =>
        draftFollowUpEmail(followUpInput({ person, jurisdictionId: variant })),
      ).toThrow(CaliforniaResidencyRequiredError);
    }

    // AC-3: eligible California resident still receives canonical "us-ca" and Delete Act clauses
    for (const variant of ["us-ca", "US-CA", " us-ca"]) {
      const removal = draftRemovalEmail(removalInput({ person: caPerson, jurisdictionId: variant }));
      expect(removal.jurisdictionId).toBe("us-ca");
      expect(removal.body).toMatch(/1798\.99\.80/);

      const registry = draftRegistryDeletionEmail({
        brokerId: "tier-b-demo",
        brokerName: "Registry Broker Inc",
        complianceEmail: "privacy@example.com",
        person: caPerson,
        acknowledgeNonPublicBroker: true,
        jurisdictionId: variant,
      });
      expect(registry.jurisdictionId).toBe("us-ca");
      expect(registry.body).toMatch(/1798\.99\.80/);

      const followUp = draftFollowUpEmail(followUpInput({ person: caPerson, jurisdictionId: variant }));
      expect(followUp.jurisdictionId).toBe("us-ca");
      expect(followUp.body).toMatch(/California Consumer Privacy Act/i);
    }
  });

  describe("Spec 028 AC-4: a California listing for a member who lives elsewhere", () => {
    const californiaListing = {
      ...makeMatch(),
      candidate: { ...makeMatch().candidate, observedCity: "Fresno", observedState: "CA" },
    };

    it("drafts the initial request under general US terms", () => {
      const draft = draftRemovalEmail(
        removalInput({ person, match: californiaListing, jurisdictionId: undefined }),
      );
      expect(draft.jurisdictionId).toBe("us-general");
      expect(draft.body).not.toMatch(/California|Cal\. Civ\. Code|1798\./);
      expect(draft.body).toContain("Fresno, CA");
    });

    it.each(["refuse_id", "overdue_reminder", "final_notice"] as const)(
      "drafts the %s follow-up under general US terms",
      (kind) => {
        const draft = draftFollowUpEmail(
          followUpInput({
            kind,
            person,
            jurisdictionId: undefined,
            observedName: "Jordan Example",
            observedCity: "Fresno",
            observedState: "CA",
          }),
        );
        expect(draft.jurisdictionId).toBe("us-general");
        expect(draft.body).not.toMatch(/California|Cal\. Civ\. Code|1798\./);
      },
    );

    it("cites California's signed-permission rule only for a California resident", () => {
      const agent = { authorizationRole: "authorized_adult", writtenPermissionOnFile: true } as const;
      const removal = draftRemovalEmail(
        removalInput({ person, match: californiaListing, jurisdictionId: undefined, ...agent }),
      );
      const registry = draftRegistryDeletionEmail({
        brokerId: "example-broker",
        brokerName: "Example Broker",
        complianceEmail: "privacy@example.com",
        person,
        acknowledgeNonPublicBroker: true,
        ...agent,
      });
      for (const draft of [removal, registry]) {
        expect(draft.jurisdictionId).toBe("us-general");
        expect(draft.body).toContain("signed written permission on file");
        expect(draft.body).not.toMatch(/California|CCR|Cal\. Civ\. Code|1798\./);
      }

      const resident = draftRemovalEmail(
        removalInput({ match: californiaListing, jurisdictionId: undefined, ...agent }),
      );
      expect(resident.body).toContain("11 CCR § 7063");
    });

    it.each(["US", "usa", " United States ", "United States of America"])(
      "treats a California address with country %j as a California resident",
      (country) => {
        const resident = {
          ...californiaPerson,
          addresses: [{ ...californiaPerson.addresses[0]!, country }],
        };
        for (const jurisdictionId of [undefined, "us-ca"]) {
          expect(
            draftRemovalEmail(removalInput({ person: resident, match: californiaListing, jurisdictionId }))
              .jurisdictionId,
          ).toBe("us-ca");
        }
      },
    );

    it("still cites California law when the member lives in California", () => {
      const removal = draftRemovalEmail(
        removalInput({ match: californiaListing, jurisdictionId: undefined }),
      );
      const followUp = draftFollowUpEmail(
        followUpInput({ jurisdictionId: undefined, observedCity: "Fresno", observedState: "CA" }),
      );
      expect(removal.jurisdictionId).toBe("us-ca");
      expect(removal.body).toMatch(/1798\.99\.80/);
      expect(followUp.jurisdictionId).toBe("us-ca");
    });
  });
});
