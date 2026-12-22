import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import type { PiiProfile } from "../pii.js";
import type { MatchScoreResult, SearchCandidate } from "./matching.js";
import type { BrokerAdapter, RemovalResult } from "./types.js";
import {
  AntiEnrichmentViolationError,
  SEARCH_FIELDS_ALLOWLIST,
  assertAntiEnrichmentBoundary,
  buildMinimizedSearchProfile,
  buildObservedFormProfile,
  buildObservedRemovalTarget,
  computeUnobservedRequiredFields,
  toBrokerReplyContact,
  validateSearchFieldsAllowlist,
} from "./anti-enrichment.js";
import { readStrictNameOnlySearchFromEnv, runRemoval } from "./engine.js";
import { listBrokerAdapters } from "./registry.js";
import { ThatsThemAdapter } from "./thatsthem.js";
import { AdvancedBackgroundChecksAdapter } from "./advancedbackgroundchecks.js";
import { UsPhonebookAdapter } from "./usphonebook.js";
import {
  MatchThresholdError,
  draftFollowUpEmail,
  draftRemovalEmail,
} from "../email/letter-generator.js";

/**
 * Deliberately divergent synthetic canary profile:
 * Every vault field contains a unique canary token so ANY accidental
 * leakage or correction of broker data fails the suite loudly.
 */
const CANARY_PROFILE: PiiProfile = {
  firstName: "Jonathan",
  middleName: "CanaryMiddle",
  lastName: "CanarySmith",
  formerNames: ["CanaryMaiden", "Jenny CanaryFormer"],
  dateOfBirth: "1985-04-12",
  emails: ["primary-canary@example.com"],
  phones: ["+1-512-555-0199"],
  addresses: [
    {
      street: "742 Canary Evergreen Terrace",
      city: "CanaryNewCity",
      state: "TX",
      zip: "78701",
      country: "US",
    },
  ],
  relatives: ["Canary Relative One"],
};

const ALIAS_EMAIL = "optout-broker-xyz@alias.example.net";

/** Broker holds a misspelled name + outdated city/state — NO street, zip, phone, age, or middle name. */
const STALE_MISSPELLED_CANDIDATE: SearchCandidate = {
  candidateId: "stale-42",
  profileUrl: "https://broker.example.org/p/stale-42",
  observedName: "Jon Smythe",
  observedCity: "Oldtown",
  observedState: "OH",
};

/** Broker holds ONLY a maiden name and NO location at all. */
const MAIDEN_NO_LOCATION_CANDIDATE: SearchCandidate = {
  candidateId: "maiden-99",
  profileUrl: "https://broker.example.org/p/maiden-99",
  observedName: "Jonathan CanaryMaiden",
};

function makeMatch(candidate: SearchCandidate, overrides: Partial<MatchScoreResult> = {}): MatchScoreResult {
  return {
    candidate,
    score: 0.85,
    matchedFields: ["name"],
    signals: [],
    ...overrides,
  };
}

function allDraftStrings(draft: ReturnType<typeof draftRemovalEmail> | ReturnType<typeof draftFollowUpEmail>): string {
  return [
    draft.subject,
    draft.body,
    draft.mailtoUrl ?? "",
    JSON.stringify(draft.valuesIncluded),
  ].join("\n");
}

describe("Spec 011 — Anti-Enrichment and Observed-Only Disclosure Gate", () => {
  describe("AC-1: Tier A initial deletion emails use ObservedRemovalTarget (no vault enrichment or correction)", () => {
    it("buildObservedRemovalTarget constructs listing identity purely from SearchCandidate + BrokerReplyContact", () => {
      const target = buildObservedRemovalTarget(
        STALE_MISSPELLED_CANDIDATE,
        toBrokerReplyContact(ALIAS_EMAIL),
        { allowedProfileHosts: ["broker.example.org"] },
      );
      expect(target.displayName).toBe("Jon Smythe");
      expect(target.observedCity).toBe("Oldtown");
      expect(target.observedState).toBe("OH");
      expect(target.observedLocation).toBe("Oldtown, OH");
      expect(target.profileUrl).toBe("https://broker.example.org/p/stale-42");
      expect(target.replyContact).toBe(ALIAS_EMAIL);
    });

    it("uses broker's misspelled name and stale city/state — NEVER corrects to vault name or leaks current city/state", () => {
      const draft = draftRemovalEmail({
        brokerId: "example-broker",
        brokerName: "Broker Example",
        complianceEmail: "privacy@broker.example.org",
        person: CANARY_PROFILE,
        match: makeMatch(STALE_MISSPELLED_CANDIDATE),
        replyToEmail: ALIAS_EMAIL,
        allowedProfileHosts: ["broker.example.org"],
      });

      const out = allDraftStrings(draft);
      expect(draft.body).toContain("Jon Smythe");
      expect(draft.body).toContain("Oldtown, OH");
      expect(draft.body).toContain("https://broker.example.org/p/stale-42");
      expect(draft.body).toContain(ALIAS_EMAIL);

      // MUST NOT leak or correct ANY vault-only fact
      for (const forbidden of [
        "Jonathan",
        "CanarySmith",
        "CanaryMiddle",
        "CanaryMaiden",
        "CanaryFormer",
        "CanaryNewCity",
        "742 Canary",
        "78701",
        "555-0199",
        "1985-04-12",
        "Canary Relative One",
        "primary-canary@example.com",
      ]) {
        expect(out).not.toContain(forbidden);
      }
    });

    it("when broker only lists a maiden/former name with no location, NEVER discloses current legal surname or current city/state", () => {
      const draft = draftRemovalEmail({
        brokerId: "example-broker",
        brokerName: "Broker Example",
        complianceEmail: "privacy@broker.example.org",
        person: CANARY_PROFILE,
        match: makeMatch(MAIDEN_NO_LOCATION_CANDIDATE, {
          matchedName: "Jonathan CanaryMaiden",
        }),
        replyToEmail: ALIAS_EMAIL,
        allowedProfileHosts: ["broker.example.org"],
      });

      const out = allDraftStrings(draft);
      expect(draft.body).toContain("Jonathan CanaryMaiden");
      expect(draft.body).not.toContain("CanarySmith");
      expect(draft.body).not.toContain("CanaryNewCity");
      expect(draft.body).not.toContain("TX");
      expect(draft.body).not.toContain("CanaryFormer");
      expect(draft.fieldsWithheld).toContain("addresses");
      expect(draft.valuesIncluded).not.toHaveProperty("location");
      expect(out).not.toContain("primary-canary@example.com");
    });

    it("even with authorizationRole minor_child or authorized_adult, Tier A letters use broker observedName instead of leaking current married surname", () => {
      const draft = draftRemovalEmail({
        brokerId: "example-broker",
        brokerName: "Broker Example",
        complianceEmail: "privacy@broker.example.org",
        person: CANARY_PROFILE,
        match: makeMatch(MAIDEN_NO_LOCATION_CANDIDATE, {
          matchedName: "Jonathan CanaryMaiden",
        }),
        authorizationRole: "authorized_adult",
        writtenPermissionOnFile: true,
        replyToEmail: ALIAS_EMAIL,
        allowedProfileHosts: ["broker.example.org"],
      });
      expect(allDraftStrings(draft)).not.toContain("CanarySmith");
      expect(draft.body).toContain("Jonathan CanaryMaiden");
    });
  });

  describe("AC-2: Tier A follow-up emails never inject vault person.addresses[0] or unobserved fields", () => {
    for (const kind of ["refuse_id", "overdue_reminder", "final_notice"] as const) {
      it(`follow-up (${kind}) with profileUrl omits vault current city/state and leaks zero canary fields`, () => {
        const draft = draftFollowUpEmail({
          kind,
          brokerId: "example-broker",
          brokerName: "Broker Example",
          complianceEmail: "privacy@broker.example.org",
          person: CANARY_PROFILE,
          referenceId: "req-deadbeef",
          profileUrl: "https://broker.example.org/p/stale-42",
          allowedProfileHosts: ["broker.example.org"],
          replyToEmail: ALIAS_EMAIL,
        });

        const out = allDraftStrings(draft);
        expect(draft.body).toContain("https://broker.example.org/p/stale-42");
        expect(draft.body).toContain(ALIAS_EMAIL);
        for (const forbidden of [
          "CanaryNewCity",
          "742 Canary",
          "78701",
          "CanaryMiddle",
          "CanaryMaiden",
          "CanaryFormer",
          "555-0199",
          "1985-04-12",
          "Canary Relative One",
          "primary-canary@example.com",
        ]) {
          expect(out).not.toContain(forbidden);
        }
        expect(draft.fieldsWithheld).toContain("addresses");
        expect(draft.valuesIncluded).not.toHaveProperty("location");
      });
    }
  });

  describe("AC-3: assertAntiEnrichmentBoundary throws AntiEnrichmentViolationError on any vault-only leak", () => {
    it("aborts when outgoing text leaks current city, street, zip, phone, DOB, middleName, primary email, or legal surname", () => {
      const leaks = [
        "Please delete Jon Smythe now living in CanaryNewCity, TX",
        "Street address is 742 Canary Evergreen Terrace",
        "ZIP code 78701",
        "Call 512-555-0199",
        "DOB 1985-04-12",
        "Middle name CanaryMiddle",
        "Real legal name is Jonathan CanarySmith",
        "Reply to primary-canary@example.com",
        "Former alias Jenny CanaryFormer",
      ];

      for (const badPayload of leaks) {
        expect(() =>
          assertAntiEnrichmentBoundary(badPayload, CANARY_PROFILE, STALE_MISSPELLED_CANDIDATE, {
            replyContact: ALIAS_EMAIL,
            context: "unit-test",
          }),
        ).toThrow(AntiEnrichmentViolationError);
      }
    });

    // Each payload leaks ONE fact and asserts the exact violated field, so a broken
    // check cannot hide behind another one that happens to throw on the same text.
    // STATIC leaves the dynamic surface empty, so only the full-text scan can catch the leak.
    const STATIC = { dynamicText: "" };
    const isolatedLeaks: Array<{
      name: string;
      text: string;
      field: string;
      dynamicText?: string;
      observed?: Partial<SearchCandidate>;
    }> = [
      { name: "ISO date of birth", text: "Born 1985-04-12.", field: "dateOfBirth", ...STATIC },
      { name: "MM/DD/YYYY date of birth", text: "Born 04/12/1985.", field: "dateOfBirth", ...STATIC },
      { name: "M/D/YYYY date of birth", text: "Born 4/12/1985.", field: "dateOfBirth", ...STATIC },
      { name: "MM-DD-YYYY date of birth", text: "Born 04-12-1985.", field: "dateOfBirth", ...STATIC },
      { name: "YYYY/MM/DD date of birth", text: "Born 1985/04/12.", field: "dateOfBirth", ...STATIC },
      { name: "relative", text: "Lives with Canary Relative One.", field: "relatives", ...STATIC },
      { name: "full former name", text: "Formerly Jenny CanaryFormer.", field: "formerNames", ...STATIC },
      { name: "single token of a multi-word former name", text: "Formerly CanaryFormer.", field: "formerNames" },
      { name: "'City, ST' pair", text: "Now in CanaryNewCity, TX.", field: "address.city", ...STATIC },
      { name: "city without a state", text: "Now in CanaryNewCity.", field: "address.city" },
      { name: "street", text: "At 742 Canary Evergreen Terrace.", field: "address.street", ...STATIC },
      { name: "URL-encoded street", text: "body=742%20Canary%20Evergreen%20Terrace", field: "address.street", ...STATIC },
      { name: "ZIP", text: "ZIP 78701.", field: "address.zip", ...STATIC },
      { name: "phone", text: "Call 512-555-0199.", field: "phones", ...STATIC },
      { name: "middle name", text: "Middle name CanaryMiddle.", field: "middleName" },
      { name: "primary email behind an alias", text: "Reply to primary-canary@example.com.", field: "primaryEmail", ...STATIC },
      { name: "full legal name", text: "Legally Jonathan CanarySmith.", field: "legalName", ...STATIC },
      { name: "legal first name", text: "Legally Jonathan.", field: "firstName" },
      { name: "legal last name", text: "Legally CanarySmith.", field: "lastName" },
      // A broker showing its own, different value must not excuse leaking ours.
      {
        name: "phone (broker shows a different one)",
        text: "Call 512-555-0199.",
        field: "phones",
        observed: { observedPhone: "614-555-0142" },
      },
      {
        name: "street (broker shows a different one)",
        text: "At 742 Canary Evergreen Terrace.",
        field: "address.street",
        observed: { observedStreet: "9 Oldtown Road" },
      },
      {
        name: "ZIP (broker shows a different one)",
        text: "ZIP 78701.",
        field: "address.zip",
        observed: { observedZip: "43004" },
      },
      {
        name: "relative (broker shows a different one)",
        text: "Lives with Canary Relative One.",
        field: "relatives",
        observed: { observedRelatives: ["Someone Else"] },
      },
      {
        name: "full legal name (listing has no name)",
        text: "Legally Jonathan CanarySmith.",
        field: "legalName",
        observed: { observedName: undefined },
        ...STATIC,
      },
    ];

    it.each(isolatedLeaks)("reports exactly $field when only the $name leaks", ({ text, dynamicText, field, observed }) => {
      let thrown: unknown;
      try {
        assertAntiEnrichmentBoundary(text, CANARY_PROFILE, { ...STALE_MISSPELLED_CANDIDATE, ...observed }, {
          replyContact: ALIAS_EMAIL,
          context: "isolated-leak",
          ...(dynamicText === undefined ? {} : { dynamicText }),
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(AntiEnrichmentViolationError);
      expect((thrown as AntiEnrichmentViolationError).violatedTokens).toEqual([field]);
    });

    it("permits a relative, former name, and 'City, ST' pair the broker already displays", () => {
      const observed: SearchCandidate = {
        ...STALE_MISSPELLED_CANDIDATE,
        observedName: "Jenny CanaryFormer",
        observedCity: "CanaryNewCity",
        observedState: "TX",
        observedRelatives: ["Canary Relative One"],
      };
      expect(() =>
        assertAntiEnrichmentBoundary(
          "Listing for Jenny CanaryFormer in CanaryNewCity, TX, related to Canary Relative One.",
          CANARY_PROFILE,
          observed,
          { replyContact: ALIAS_EMAIL, context: "observed-only" },
        ),
      ).not.toThrow();
    });

    it("detects percent-encoded vault leaks inside mailto: URIs", () => {
      const encodedLeak =
        "mailto:privacy@broker.example.org?body=Please%20delete%20Jon%20Smythe%20from%20CanaryNewCity";
      expect(() =>
        assertAntiEnrichmentBoundary(encodedLeak, CANARY_PROFILE, STALE_MISSPELLED_CANDIDATE, {
          replyContact: ALIAS_EMAIL,
          context: "mailto-unit-test",
        }),
      ).toThrow(AntiEnrichmentViolationError);
    });

    it("readStrictNameOnlySearchFromEnv defaults to false and accepts 1/true conservatively", () => {
      expect(readStrictNameOnlySearchFromEnv({})).toBe(false);
      expect(readStrictNameOnlySearchFromEnv({ ABROGARE_STRICT_NAME_ONLY_SEARCH: "0" })).toBe(false);
      expect(readStrictNameOnlySearchFromEnv({ ABROGARE_STRICT_NAME_ONLY_SEARCH: "1" })).toBe(true);
      expect(readStrictNameOnlySearchFromEnv({ ABROGARE_STRICT_NAME_ONLY_SEARCH: "true" })).toBe(true);
    });

    it("permits text containing only broker-observed fields and the per-broker reply alias", () => {
      const cleanPayload =
        `Please delete listing https://broker.example.org/p/stale-42 for Jon Smythe (Oldtown, OH). Reply to ${ALIAS_EMAIL}.`;
      expect(() =>
        assertAntiEnrichmentBoundary(cleanPayload, CANARY_PROFILE, STALE_MISSPELLED_CANDIDATE, {
          replyContact: ALIAS_EMAIL,
          context: "unit-test",
        }),
      ).not.toThrow();
    });
  });

  describe("AC-4: Fail-closed requires_extra_data_approval gate & adapter DOM canary protection", () => {
    it("computeUnobservedRequiredFields detects fields demanded by optOut beyond broker-observed data", () => {
      const missing = computeUnobservedRequiredFields(
        ["firstName", "lastName", "addresses", "emails", "phones"],
        STALE_MISSPELLED_CANDIDATE,
      );
      expect(missing).toEqual(["addresses", "phones"]);
    });

    it("runRemoval fails closed with requires_extra_data_approval and 0 optOut calls when adapter demands unobserved fields", async () => {
      const optOutSpy = vi.fn(async (): Promise<RemovalResult> => ({
        broker: "demanding-broker",
        status: "submitted",
        timestamp: new Date().toISOString(),
        evidence: {},
      }));
      const adapter: BrokerAdapter = {
        brokerId: "demanding-broker",
        brokerName: "Demanding Broker",
        complianceEmail: "privacy@demanding.example.org",
        method: "form",
        searchUrl: "https://demanding.example.org/search",
        optOutUrl: "https://demanding.example.org/optout",
        searchFields: ["firstName", "lastName"],
        requiredFields: ["firstName", "lastName", "addresses", "emails", "phones"],
        search: vi.fn(async () => [
          {
            candidateId: "cand-1",
            profileUrl: "https://demanding.example.org/p/1",
            observedName: "Jonathan CanarySmith",
            observedCity: "CanaryNewCity",
            observedState: "TX",
          },
        ]),
        optOut: optOutSpy,
      };

      const fakePage = {} as Page;
      const blocked = await runRemoval(adapter, fakePage, CANARY_PROFILE, { dryRun: false });
      expect(blocked.status).toBe("requires_extra_data_approval");
      expect(optOutSpy).not.toHaveBeenCalled();
      expect(blocked.requestDisclosure?.transport).toBe("none");
      expect(blocked.evidence.unobservedFieldsDemanded).toBe("addresses,phones");

      // Only with explicit per-request allowExtraFields: true + candidateId does it proceed
      const allowed = await runRemoval(adapter, fakePage, CANARY_PROFILE, {
        dryRun: false,
        allowExtraFields: true,
        candidateId: "cand-1",
      });
      expect(allowed.status).toBe("submitted");
      expect(optOutSpy).toHaveBeenCalledTimes(1);
    });

    it("That'sThem and AdvancedBackgroundChecks optOut() never fill unobserved vault middleName, street, zip, or phone without candidate observation", async () => {
      const filledValues: string[] = [];
      const mockLocator = () => ({
        count: async () => 1,
        fill: async (val: string) => {
          filledValues.push(val);
        },
        selectOption: async (opt: unknown) => {
          filledValues.push(JSON.stringify(opt));
        },
        innerText: async () => "",
      });
      const fakePage = {
        goto: async () => ({ status: () => 200 }),
        content: async () => "<html><body><form></form></body></html>",
        locator: (sel: string) => {
          // Ensure anti-bot challenge locators report 0 so we reach form-fill logic
          if (/turnstile|captcha|recaptcha|hcaptcha|challenge/i.test(sel)) {
            return { count: async () => 0, innerText: async () => "" };
          }
          return mockLocator();
        },
      } as unknown as Page;

      const abc = new AdvancedBackgroundChecksAdapter();
      await abc.optOut(fakePage, CANARY_PROFILE, STALE_MISSPELLED_CANDIDATE);
      expect(filledValues.join(" ")).not.toContain("CanaryMiddle");

      // runRemoval() gates ThatsThem when unobserved fields (street/zip/phone) are missing,
      // and unlocks ONLY when allowExtraFields: true AND explicit candidateId are supplied.
      filledValues.length = 0;
      const ttMatchableCandidate: SearchCandidate = {
        candidateId: "cand-tt-matchable",
        profileUrl: "https://thatsthem.com/name/Jonathan-CanarySmith/Oldville-OH",
        observedName: "Jonathan CanarySmith",
        observedCity: "CanaryNewCity",
        observedState: "TX",
      };
      const tt = new ThatsThemAdapter();
      const ttWrapped: BrokerAdapter = {
        ...tt,
        search: vi.fn(async () => [ttMatchableCandidate]),
        optOut: tt.optOut.bind(tt),
      };
      const ttBlocked = await runRemoval(ttWrapped, fakePage, CANARY_PROFILE, {
        dryRun: false,
      });
      expect(ttBlocked.status).toBe("requires_extra_data_approval");
      expect(filledValues).toEqual([]);

      // allowExtraFields: true WITHOUT explicit candidateId MUST still fail closed!
      const ttNoCand = await runRemoval(ttWrapped, fakePage, CANARY_PROFILE, {
        dryRun: false,
        allowExtraFields: true,
      });
      expect(ttNoCand.status).toBe("requires_extra_data_approval");
      expect(filledValues).toEqual([]);

      // allowExtraFields: true WITH explicit candidateId unlocks ThatsThem optOut!
      const ttUnlocked = await runRemoval(ttWrapped, fakePage, CANARY_PROFILE, {
        dryRun: false,
        allowExtraFields: true,
        candidateId: ttMatchableCandidate.candidateId,
      });
      expect(ttUnlocked.status).not.toBe("requires_extra_data_approval");
    });

    it("negative-match zero-transmission: score < 0.6 or 0 candidates NEVER invokes optOut or draftRemovalEmail across ALL_ADAPTERS", async () => {
      expect(() =>
        draftRemovalEmail({
          brokerId: "example-broker",
          brokerName: "Broker Example",
          complianceEmail: "privacy@broker.example.org",
          person: CANARY_PROFILE,
          match: makeMatch(STALE_MISSPELLED_CANDIDATE, { score: 0.59 }),
        }),
      ).toThrow(MatchThresholdError);

      for (const adapter of listBrokerAdapters()) {
        const optOutSpy = vi.fn(adapter.optOut.bind(adapter));
        const wrapped: BrokerAdapter = {
          ...adapter,
          search: adapter.search ? vi.fn(async () => []) : undefined,
          optOut: optOutSpy,
        };
        const res = await runRemoval(wrapped, {} as Page, CANARY_PROFILE, { dryRun: false });
        expect(optOutSpy).not.toHaveBeenCalled();
        expect(["no_match_found", "requires_manual_verification"]).toContain(res.status);
      }
    });
  });

  describe("AC-5: Search minimization allowlist, name-only former-name searches, and strictNameOnlySearch toggle", () => {
    it("validateSearchFieldsAllowlist rejects forbidden PII search fields (phones, emails, dateOfBirth, relatives, formerNames)", () => {
      expect(SEARCH_FIELDS_ALLOWLIST).toEqual(["firstName", "lastName", "addresses"]);
      for (const forbidden of ["phones", "emails", "dateOfBirth", "relatives", "formerNames"] as const) {
        expect(() => validateSearchFieldsAllowlist("bad-broker", [forbidden])).toThrow(
          AntiEnrichmentViolationError,
        );
      }
    });

    it("every registered adapter in ALL_ADAPTERS obeys SEARCH_FIELDS_ALLOWLIST and never leaks street/zip/phone/email in describeSearchRequest", () => {
      for (const adapter of listBrokerAdapters()) {
        if (adapter.searchFields) {
          expect(() =>
            validateSearchFieldsAllowlist(adapter.brokerId, adapter.searchFields!),
          ).not.toThrow();
        }
        if (adapter.describeSearchRequest) {
          const desc = adapter.describeSearchRequest({
            firstName: CANARY_PROFILE.firstName,
            lastName: CANARY_PROFILE.lastName,
            addresses: CANARY_PROFILE.addresses,
          });
          const serialized = JSON.stringify(desc);
          for (const forbidden of [
            "742 Canary",
            "78701",
            "555-0199",
            "1985-04-12",
            "CanaryMiddle",
            "primary-canary@example.com",
          ]) {
            expect(serialized).not.toContain(forbidden);
          }
        }
      }
    });

    it("secondary former-name searches strip current addresses automatically (never pair maiden name with current city/state)", async () => {
      const queries: Array<Partial<PiiProfile>> = [];
      const adapter: BrokerAdapter = {
        brokerId: "search-audit",
        brokerName: "Search Audit",
        method: "form",
        searchUrl: "https://audit.example.org/search",
        optOutUrl: "https://audit.example.org/optout",
        searchFields: ["firstName", "lastName", "addresses"],
        requiredFields: ["firstName", "lastName"],
        search: vi.fn(async (_page, min) => {
          queries.push(min);
          return [];
        }),
        optOut: vi.fn(async () => ({
          broker: "search-audit",
          status: "submitted" as const,
          timestamp: new Date().toISOString(),
          evidence: {},
        })),
      };

      await runRemoval(adapter, {} as Page, CANARY_PROFILE, { dryRun: true });
      // Primary search (default mode) may include addresses
      expect(queries[0]?.lastName).toBe("CanarySmith");
      expect(queries[0]?.addresses).toBeDefined();
      // Every secondary former-name search MUST strip addresses completely!
      expect(queries.length).toBeGreaterThan(1);
      for (const secondary of queries.slice(1)) {
        expect(secondary.addresses).toBeUndefined();
      }
    });

    it("strictNameOnlySearch: true omits addresses from primary searches as well", async () => {
      const queries: Array<Partial<PiiProfile>> = [];
      const adapter: BrokerAdapter = {
        brokerId: "strict-name-only",
        brokerName: "Strict Name Only",
        method: "form",
        searchUrl: "https://strict.example.org/search",
        optOutUrl: "https://strict.example.org/optout",
        searchFields: ["firstName", "lastName", "addresses"],
        requiredFields: ["firstName", "lastName"],
        search: vi.fn(async (_page, min) => {
          queries.push(min);
          return [];
        }),
        optOut: vi.fn(async () => ({
          broker: "strict-name-only",
          status: "submitted" as const,
          timestamp: new Date().toISOString(),
          evidence: {},
        })),
      };

      const res = await runRemoval(adapter, {} as Page, CANARY_PROFILE, {
        dryRun: true,
        strictNameOnlySearch: true,
      });
      expect(queries.length).toBeGreaterThan(0);
      for (const q of queries) {
        expect(q.addresses).toBeUndefined();
      }
      expect(res.requestDisclosure?.fieldsSent).not.toContain("addresses");
      expect(res.requestDisclosure?.fieldsWithheld).toContain("addresses");
    });

    it("buildMinimizedSearchProfile strips street and ZIP from addresses before adapter.search()", async () => {
      const queries: Array<Partial<PiiProfile>> = [];
      const adapter: BrokerAdapter = {
        brokerId: "strip-addr",
        brokerName: "Strip Addr",
        method: "form",
        searchUrl: "https://strip.example.org/search",
        optOutUrl: "https://strip.example.org/optout",
        searchFields: ["firstName", "lastName", "addresses"],
        requiredFields: ["firstName", "lastName"],
        search: vi.fn(async (_page, min) => {
          queries.push(min);
          return [];
        }),
        optOut: vi.fn(async () => ({
          broker: "strip-addr",
          status: "submitted" as const,
          timestamp: new Date().toISOString(),
          evidence: {},
        })),
      };

      await runRemoval(adapter, {} as Page, CANARY_PROFILE, { dryRun: true });
      expect(queries[0]?.addresses?.[0]?.city).toBe("CanaryNewCity");
      expect(queries[0]?.addresses?.[0]?.state).toBe("TX");
      expect(queries[0]?.addresses?.[0]?.street).toBe("");
      expect(queries[0]?.addresses?.[0]?.zip).toBe("");

      const direct = buildMinimizedSearchProfile(CANARY_PROFILE, ["firstName", "lastName", "addresses"]);
      expect(direct.addresses?.[0]?.street).toBe("");
      expect(direct.addresses?.[0]?.zip).toBe("");
    });
  });

  describe("Adversarial review regressions (Spec 011 hardening)", () => {
    it("Critical #1: form optOut passes strictly broker-observed values (never current vault street/ZIP/phone/name) and fails closed if ZIP is missing", async () => {
      // Observed street + phone WITHOUT observedZip MUST still require extra data approval for ThatsThem
      const partialAddrCandidate: SearchCandidate = {
        ...STALE_MISSPELLED_CANDIDATE,
        candidateId: "cand-partial-addr",
        observedStreet: "100 Old Dusty Rd",
        observedCity: "Oldville",
        observedState: "OH",
        observedPhone: "+1-614-555-0100",
      };
      expect(
        computeUnobservedRequiredFields(
          ["firstName", "lastName", "addresses", "phones", "emails"],
          partialAddrCandidate,
        ),
      ).toContain("addresses");

      // Full observed OLD address + OLD phone → runRemoval passes ONLY observed values, NEVER vault current values!
      const profileWithOldAddress: PiiProfile = {
        ...CANARY_PROFILE,
        addresses: [
          ...CANARY_PROFILE.addresses,
          {
            street: "100 Old Dusty Rd",
            city: "Oldville",
            state: "OH",
            zip: "43001",
            country: "US",
          },
        ],
      };
      const fullObservedOldCandidate: SearchCandidate = {
        ...partialAddrCandidate,
        candidateId: "cand-full-old",
        observedName: "Jonathan CanaryMaiden",
        observedZip: "43001",
      };
      const receivedProfiles: Array<Partial<PiiProfile>> = [];
      const captureAdapter: BrokerAdapter = {
        brokerId: "capture-form",
        brokerName: "Capture Form",
        method: "form",
        searchUrl: "https://capture.example.org/search",
        optOutUrl: "https://capture.example.org/optout",
        searchFields: ["firstName", "lastName"],
        requiredFields: ["firstName", "lastName", "addresses", "phones", "emails"],
        search: vi.fn(async () => [fullObservedOldCandidate]),
        optOut: vi.fn(async (_page, prof) => {
          receivedProfiles.push(prof);
          return {
            broker: "capture-form",
            status: "submitted" as const,
            timestamp: new Date().toISOString(),
            evidence: {},
          };
        }),
      };

      await runRemoval(captureAdapter, {} as Page, profileWithOldAddress, { dryRun: false });
      expect(receivedProfiles).toHaveLength(1);
      expect(receivedProfiles[0]?.firstName).toBe("Jonathan");
      expect(receivedProfiles[0]?.lastName).toBe("CanaryMaiden");
      expect(receivedProfiles[0]?.addresses?.[0]?.street).toBe("100 Old Dusty Rd");
      expect(receivedProfiles[0]?.addresses?.[0]?.city).toBe("Oldville");
      expect(receivedProfiles[0]?.addresses?.[0]?.zip).toBe("43001");
      expect(receivedProfiles[0]?.phones).toEqual(["+1-614-555-0100"]);
      // Zero current vault fields leaked!
      const serialized = JSON.stringify(receivedProfiles[0]);
      for (const secret of ["CanarySmith", "742 Canary", "CanaryNewCity", "78701", "555-0199"]) {
        expect(serialized).not.toContain(secret);
      }

      // USPhonebookAdapter on former-name match fills observed name, NEVER vault surname
      const uspFilled: string[] = [];
      const uspPage = {
        goto: vi.fn(async () => null),
        content: vi.fn(async () => "<html><body>clean</body></html>"),
        getByText: vi.fn(() => ({ count: async () => 0 })),
        getByLabel: vi.fn(() => ({
          count: async () => 1,
          fill: async (val: string) => {
            uspFilled.push(val);
          },
        })),
        locator: vi.fn(() => ({
          count: async () => 0,
          innerText: async () => "clean",
        })),
      } as unknown as Page;
      const usp = new UsPhonebookAdapter();
      const maidenCand: SearchCandidate = {
        candidateId: "cand-usp-maiden",
        observedName: "Jane CanaryMaiden",
        observedCity: "Oldville",
        observedState: "OH",
      };
      await usp.optOut(
        uspPage,
        buildObservedFormProfile(maidenCand, toBrokerReplyContact("optout+usp@example.org")),
        maidenCand,
      );
      expect(uspFilled).toEqual(["Jane", "CanaryMaiden", "optout+usp@example.org"]);
      expect(uspFilled.join(" ")).not.toContain("CanarySmith");

      // Single-token candidate on ABC refuses to fall back to vault legal name
      const abcFills: string[] = [];
      const abc = new AdvancedBackgroundChecksAdapter();
      const singleTokenResult = await abc.optOut(
        {
          goto: vi.fn(async () => null),
          content: vi.fn(async () => "<html><body>clean</body></html>"),
          locator: vi.fn((sel: string) => ({
            count: async () => (sel === "#sfn" || sel === "#sln" || sel === "#semail" ? 1 : 0),
            innerText: async () => "clean",
            fill: async (val: string) => {
              abcFills.push(val);
            },
          })),
        } as unknown as Page,
        CANARY_PROFILE,
        { candidateId: "cand-single", observedName: "Jon" },
      );
      expect(singleTokenResult.status).toBe("failed");
      expect(abcFills).toEqual([]);
    });

    it("Critical #2: nameless Tier A candidate and post-restart minor_child/authorized_adult follow-ups NEVER fall back to vault legal name", () => {
      const namelessCandidate: SearchCandidate = {
        candidateId: "cand-nameless",
        profileUrl: "https://broker.example.org/p/nameless",
        observedCity: "Oldville",
        observedState: "OH",
      };
      const initial = draftRemovalEmail({
        brokerId: "example-broker",
        brokerName: "Broker Example",
        complianceEmail: "privacy@broker.example.org",
        person: CANARY_PROFILE,
        match: makeMatch(namelessCandidate, { score: 0.77 }),
        authorizationRole: "minor_child",
        replyToEmail: "optout+nameless@example.org",
      });
      const blob = `${initial.subject}\n${initial.body}\n${initial.mailtoUrl ?? ""}`;
      expect(blob).not.toContain("Jonathan");
      expect(blob).not.toContain("CanarySmith");
      expect(initial.fieldsIncluded).not.toContain("firstName");
      expect(initial.fieldsIncluded).not.toContain("lastName");
      expect(initial.fieldsWithheld).toContain("firstName");
      expect(initial.fieldsWithheld).toContain("lastName");

      // Post-restart follow-up with NO observedName for minor_child and authorized_adult
      for (const role of ["minor_child", "authorized_adult"] as const) {
        for (const kind of ["refuse_id", "overdue_reminder", "final_notice"] as const) {
          const fu = draftFollowUpEmail({
            kind,
            brokerId: "example-broker",
            brokerName: "Broker Example",
            complianceEmail: "privacy@broker.example.org",
            person: CANARY_PROFILE,
            referenceId: "req-1234abcd",
            isTierA: true,
            authorizationRole: role,
            replyToEmail: "optout+nameless@example.org",
          });
          const fuBlob = `${fu.subject}\n${fu.body}\n${fu.mailtoUrl ?? ""}`;
          expect(fuBlob).not.toContain("Jonathan");
          expect(fuBlob).not.toContain("CanarySmith");
          expect(fu.body).toContain("req-1234abcd");
          expect(fu.body).not.toContain("provided by the broker");
        }
      }

      // Guard itself catches vault legal name leaked against a nameless candidate
      expect(() =>
        assertAntiEnrichmentBoundary(
          "Please delete Jonathan CanarySmith from your site.",
          CANARY_PROFILE,
          namelessCandidate,
        ),
      ).toThrow(AntiEnrichmentViolationError);
    });

    it("Critical #3: ordinary-word real names ('May', 'State', 'Privacy') do NOT false-positive on boilerplate, 'York' is NOT excused by 'New York', and Tier A never leaks California residency via default statute", () => {
      const ordinaryWordProfile: PiiProfile = {
        firstName: "May",
        middleName: "State",
        lastName: "Privacy",
        formerNames: [],
        dateOfBirth: "1990-06-15",
        emails: ["may-real@example.com"],
        phones: ["+1-717-555-0144"],
        addresses: [
          {
            street: "10 Market St",
            city: "York",
            state: "CA",
            zip: "94105",
            country: "US",
          },
          {
            street: "55 Broadway",
            city: "New York",
            state: "NY",
            zip: "10001",
            country: "US",
          },
        ],
        relatives: [],
      };
      const nyCandidate: SearchCandidate = {
        candidateId: "cand-ny",
        profileUrl: "https://broker.example.org/p/ny-1",
        observedName: "M. Smythe",
        observedCity: "New York",
        observedState: "NY",
      };

      // Must NOT crash with a false-positive on boilerplate words ("Privacy / Compliance Team", "city/state", "may be")!
      const draft = draftRemovalEmail({
        brokerId: "example-broker",
        brokerName: "Broker Example",
        complianceEmail: "privacy@broker.example.org",
        person: ordinaryWordProfile,
        match: makeMatch(nyCandidate),
        replyToEmail: "optout+ny@example.org",
      });
      expect(draft.body).toContain("New York, NY");
      // Default jurisdiction MUST NOT infer California (CCPA) from vault addresses[0].state="CA"
      // when the broker only observed NY!
      expect(draft.jurisdictionId).not.toBe("us-ca");
      expect(draft.body).not.toContain("California");
      expect(draft.body).not.toContain("1798.105");

      // Explicit user jurisdiction choice IS still respected when requested
      const explicitCa = draftRemovalEmail({
        brokerId: "example-broker",
        brokerName: "Broker Example",
        complianceEmail: "privacy@broker.example.org",
        person: ordinaryWordProfile,
        match: makeMatch(nyCandidate),
        jurisdictionId: "us-ca",
        replyToEmail: "optout+ny@example.org",
      });
      expect(explicitCa.jurisdictionId).toBe("us-ca");

      // 'York' MUST STILL be caught if leaked into a listing showing 'New York'
      expect(() =>
        assertAntiEnrichmentBoundary(
          "Listing in New York, NY — person actually lives in York.",
          ordinaryWordProfile,
          nyCandidate,
          { replyContact: "optout+ny@example.org" },
        ),
      ).toThrow(AntiEnrichmentViolationError);
    });
  });
});
