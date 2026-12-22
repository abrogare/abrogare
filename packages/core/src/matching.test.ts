import { describe, it, expect } from "vitest";
import {
  scoreCandidate,
  relativeNamesMatch,
  MATCH_CONFIDENCE_THRESHOLD,
  pickPiiFields,
  DEFAULT_SEARCH_FIELDS,
  personToPiiProfile,
} from "./index.js";
import type { PiiProfile } from "./pii.js";
import type { SearchCandidate } from "./brokers/matching.js";

/**
 * Regression tests for the privacy-minimization confidence gate.
 *
 * These lock in behavior that was manually verified live on 2026-09-09
 * (see docs/BROKER_STATUS.md "Privacy-minimization gate" section) before a
 * proper test suite existed. Treat any future change that breaks these as a
 * potential privacy regression, not just a test failure — this is the gate
 * standing between "confirmed match" and "send a stranger's PII to a
 * broker."
 */

const fullProfile: PiiProfile = {
  firstName: "John",
  lastName: "Smith",
  emails: ["john.smith@example.com"],
  phones: ["2065551234"],
  addresses: [{ street: "123 Main St", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
  relatives: ["Jane Smith"],
};

describe("scoreCandidate", () => {
  it("scores a strong multi-field match at or near 1.0 and clears the threshold", () => {
    const candidate: SearchCandidate = {
      candidateId: "c1",
      observedName: "John Smith",
      observedCity: "Seattle",
      observedState: "WA",
      observedZip: "98101",
      observedPhone: "(206) 555-1234",
    };

    const result = scoreCandidate(candidate, fullProfile);

    expect(result.score).toBeCloseTo(1.0, 2);
    expect(result.score).toBeGreaterThanOrEqual(MATCH_CONFIDENCE_THRESHOLD);
    expect(result.matchedFields).toEqual(
      expect.arrayContaining(["name", "city", "state", "zip", "phone"]),
    );
  });

  it("blocks a same-last-name coincidental match in the wrong city (false-positive protection)", () => {
    const candidate: SearchCandidate = {
      candidateId: "c2",
      observedName: "Robert Smith",
      observedCity: "Miami",
      observedState: "FL",
    };

    const result = scoreCandidate(candidate, fullProfile);

    expect(result.score).toBeLessThan(MATCH_CONFIDENCE_THRESHOLD);
    expect(result.matchedFields).not.toContain("city");
    expect(result.matchedFields).not.toContain("state");
  });

  it("scores a complete non-match at 0", () => {
    const candidate: SearchCandidate = {
      candidateId: "c3",
      observedName: "Alice Johnson",
      observedCity: "Denver",
      observedState: "CO",
    };

    const result = scoreCandidate(candidate, fullProfile);

    expect(result.score).toBe(0);
    expect(result.matchedFields).toEqual([]);
  });

  it("clears the threshold for a consistent name+city+state listing without falsely claiming 100% certainty", () => {
    const candidate: SearchCandidate = {
      candidateId: "c4",
      observedName: "John Smith",
      observedCity: "Seattle",
      observedState: "WA",
      // No phone/email/zip/age shown by this broker at all.
    };

    const result = scoreCandidate(candidate, fullProfile);

    expect(result.score).toBeGreaterThanOrEqual(MATCH_CONFIDENCE_THRESHOLD);
    expect(result.score).toBeLessThan(0.9);
  });

  it("returns a score of 0 when the candidate has no comparable fields at all", () => {
    const candidate: SearchCandidate = { candidateId: "c5" };

    const result = scoreCandidate(candidate, fullProfile);

    expect(result.score).toBe(0);
  });

  it("matches phone numbers regardless of formatting differences", () => {
    const candidate: SearchCandidate = {
      candidateId: "c6",
      observedPhone: "206.555.1234",
    };

    const result = scoreCandidate(candidate, fullProfile);

    expect(result.matchedFields).toContain("phone");
  });

  it("does not penalize a candidate merely for having observedRelatives when profile.relatives is empty (bug found 2026-09-09)", () => {
    const profileWithNoTrackedRelatives: PiiProfile = {
      ...fullProfile,
      relatives: [],
    };
    const candidateWithRelatives: SearchCandidate = {
      candidateId: "c7",
      observedName: "John Smith",
      observedCity: "Seattle",
      observedState: "WA",
      observedRelatives: ["Someone Unrelated"],
    };
    const candidateWithoutRelatives: SearchCandidate = {
      candidateId: "c8",
      observedName: "John Smith",
      observedCity: "Seattle",
      observedState: "WA",
    };

    const withRelatives = scoreCandidate(candidateWithRelatives, profileWithNoTrackedRelatives);
    const withoutRelatives = scoreCandidate(candidateWithoutRelatives, profileWithNoTrackedRelatives);

    // Merely having an observedRelatives list the profile can't confirm or
    // deny should be NEUTRAL, not a penalty — the broker showing a relative
    // we don't have on file is not evidence AGAINST a match.
    expect(withRelatives.score).toBeCloseTo(withoutRelatives.score, 5);
  });

  it("returns structured per-field signals explaining why the score was computed", () => {
    const candidate: SearchCandidate = {
      candidateId: "c-sig",
      observedName: "John Smith",
      observedCity: "Seattle",
      observedState: "OR",
    };

    const result = scoreCandidate(candidate, fullProfile);
    expect(result.signals.length).toBeGreaterThanOrEqual(3);
    expect(result.signals.find((s) => s.field === "name")?.matched).toBe(true);
    expect(result.signals.find((s) => s.field === "city")?.matched).toBe(true);
    expect(result.signals.find((s) => s.field === "state")?.matched).toBe(false);
  });

  it("matches against prior/secondary addresses in fullProfile.addresses, not only addresses[0]", () => {
    const multiAddrProfile: PiiProfile = {
      ...fullProfile,
      addresses: [
        { street: "123 Main St", city: "Seattle", state: "WA", zip: "98101", country: "US" },
        { street: "456 Oak Ave", city: "Austin", state: "TX", zip: "78701", country: "US" },
      ],
    };
    const candidate: SearchCandidate = {
      candidateId: "c-prior",
      observedName: "John Smith",
      observedCity: "Austin",
      observedState: "TX",
      observedZip: "78701",
    };

    const result = scoreCandidate(candidate, multiAddrProfile);
    expect(result.score).toBeGreaterThanOrEqual(0.9);
    expect(result.matchedFields).toEqual(expect.arrayContaining(["name", "city", "state", "zip"]));
  });

  it("NEVER scores 100% or clears the 60% gate when only first and last name are entered", () => {
    const nameOnlyProfile: PiiProfile = {
      firstName: "John",
      lastName: "Smith",
      emails: [],
      phones: [],
      addresses: [],
      relatives: [],
    };
    const strangerA = scoreCandidate(
      { candidateId: "s1", observedName: "John Smith", observedCity: "Temple", observedState: "TX" },
      nameOnlyProfile,
    );
    const strangerB = scoreCandidate(
      { candidateId: "s2", observedName: "John B Smith", observedCity: "Grayslake", observedState: "IL" },
      nameOnlyProfile,
    );

    expect(strangerA.score).toBeLessThan(MATCH_CONFIDENCE_THRESHOLD);
    expect(strangerB.score).toBeLessThan(MATCH_CONFIDENCE_THRESHOLD);
    expect(strangerA.score).toBeLessThanOrEqual(0.4);
    expect(strangerA.signals.some((s) => s.field === "corroboration" && !s.matched)).toBe(true);
  });

  it("keeps name + state alone below the 60% takedown threshold", () => {
    const stateOnlyProfile: PiiProfile = {
      firstName: "John",
      lastName: "Smith",
      emails: [],
      phones: [],
      addresses: [{ street: "", city: "", state: "TX", zip: "", country: "US" }],
      relatives: [],
    };
    const res = scoreCandidate(
      { candidateId: "tx1", observedName: "John Smith", observedCity: "Austin", observedState: "TX" },
      stateOnlyProfile,
    );

    expect(res.score).toBeLessThan(MATCH_CONFIDENCE_THRESHOLD);
    expect(res.score).toBeLessThan(0.6);
  });

  it("rewards matching middle name/initial and penalizes contradicting middle name/initial", () => {
    const profileWithMiddle: PiiProfile = {
      ...fullProfile,
      middleName: "Edward",
    };
    const sameMiddle = scoreCandidate(
      { candidateId: "m-ok", observedName: "John E Smith", observedCity: "Seattle", observedState: "WA" },
      profileWithMiddle,
    );
    const wrongMiddle = scoreCandidate(
      { candidateId: "m-bad", observedName: "John Clifford Smith", observedCity: "Seattle", observedState: "WA" },
      profileWithMiddle,
    );

    expect(sameMiddle.matchedFields).toContain("middleName");
    expect(wrongMiddle.matchedFields).not.toContain("middleName");
    expect(wrongMiddle.signals.find((s) => s.field === "middleName")?.matched).toBe(false);
    expect(sameMiddle.score).toBeGreaterThan(wrongMiddle.score);
  });

  it("scores observedAgeRange against fullProfile.dateOfBirth when both are present", () => {
    const nowYear = new Date().getUTCFullYear();
    const dobYear = nowYear - 40;
    const dobProfile: PiiProfile = {
      ...fullProfile,
      dateOfBirth: `${dobYear}-01-15`,
    };
    const matchingAge = scoreCandidate(
      { candidateId: "c-age-ok", observedName: "John Smith", observedCity: "Seattle", observedState: "WA", observedAgeRange: "40" },
      dobProfile,
    );
    const wrongAge = scoreCandidate(
      { candidateId: "c-age-bad", observedName: "John Smith", observedCity: "Seattle", observedState: "WA", observedAgeRange: "75" },
      dobProfile,
    );
    expect(matchingAge.matchedFields).toContain("age");
    expect(wrongAge.matchedFields).not.toContain("age");
    expect(matchingAge.score).toBeGreaterThan(wrongAge.score);
  });

  it("flags ambiguous ties when multiple active candidates share the top score", async () => {
    const { detectAmbiguousMatches } = await import("./index.js");
    const nameOnlyProfile: PiiProfile = {
      firstName: "John",
      lastName: "Smith",
      emails: [],
      phones: [],
      addresses: [],
      relatives: [],
    };
    const scored = [
      scoreCandidate({ candidateId: "a", observedName: "John Smith", observedCity: "Austin", observedState: "TX" }, nameOnlyProfile),
      scoreCandidate({ candidateId: "b", observedName: "John Smith", observedCity: "Denver", observedState: "CO" }, nameOnlyProfile),
    ];
    const summary = detectAmbiguousMatches(scored);
    expect(summary.ambiguous).toBe(true);
    expect(summary.tiedCount).toBe(2);
    expect(summary.tiedCandidateIds).toEqual(["a", "b"]);
  });

  it("matches relative names across middle initials, middle names, suffixes, and trailing ages while rejecting conflicting middle initials", () => {
    expect(relativeNamesMatch("Jane Smith", "Jane M Smith")).toBe(true);
    expect(relativeNamesMatch("Jane Smith", "Jane Marie Smith")).toBe(true);
    expect(relativeNamesMatch("Jane Marie Smith", "Jane M Smith")).toBe(true);
    expect(relativeNamesMatch("John Smith", "John Smith Jr.")).toBe(true);
    expect(relativeNamesMatch("Jane Smith", "Jane Smith (45)")).toBe(true);
    expect(relativeNamesMatch("Jane Ann Smith", "Jane Z Smith")).toBe(false);
    expect(relativeNamesMatch("Jane Smith", "Jane Jones")).toBe(false);
    expect(relativeNamesMatch("Jane Smith", "Smith")).toBe(false);
  });

  it("clears the 60% gate when age is wrong on the broker listing but linked household relatives match (including with middle initials)", () => {
    const nowYear = new Date().getUTCFullYear();
    const profileWithRelatives: PiiProfile = {
      ...fullProfile,
      dateOfBirth: `${nowYear - 40}-05-10`,
      relatives: ["Jane Marie Smith", "Alex Smith"],
    };

    // Wrong age + old/unlisted city, but state matches and 1 linked relative matches with middle initial
    const oneRelativeWithState = scoreCandidate(
      {
        candidateId: "rel-1-state",
        observedName: "John Smith",
        observedAgeRange: "52", // wrong age on broker
        observedCity: "Tacoma", // old/mismatched city
        observedState: "WA",
        observedRelatives: ["Jane M Smith", "Unknown Relative"],
      },
      profileWithRelatives,
    );
    expect(oneRelativeWithState.matchedFields).toContain("relatives");
    expect(oneRelativeWithState.score).toBeGreaterThanOrEqual(MATCH_CONFIDENCE_THRESHOLD);

    // Wrong age + wrong city + wrong state, but 2 distinct linked household relatives match
    const twoRelativesWrongLocation = scoreCandidate(
      {
        candidateId: "rel-2-wrong-loc",
        observedName: "John Smith",
        observedAgeRange: "52",
        observedCity: "Portland",
        observedState: "OR",
        observedRelatives: ["Jane M Smith", "Alex Smith (19)"],
      },
      profileWithRelatives,
    );
    expect(twoRelativesWrongLocation.matchedFields).toContain("relatives");
    expect(twoRelativesWrongLocation.score).toBeGreaterThanOrEqual(MATCH_CONFIDENCE_THRESHOLD);

    // Duplicate listing of the SAME relative twice in broker HTML must only count as 1 distinct relative
    const duplicateSingleRelative = scoreCandidate(
      {
        candidateId: "rel-dup",
        observedName: "John Smith",
        observedAgeRange: "52",
        observedCity: "Portland",
        observedState: "OR",
        observedRelatives: ["Jane Smith", "Jane M Smith"],
      },
      profileWithRelatives,
    );
    expect(duplicateSingleRelative.score).toBeLessThan(twoRelativesWrongLocation.score);
    expect(duplicateSingleRelative.score).toBeLessThan(MATCH_CONFIDENCE_THRESHOLD);
  });

  it.each([
    { name: "city", observed: { observedCity: "Seattle" } },
    { name: "state", observed: { observedState: "WA" } },
    { name: "ZIP", observed: { observedZip: "98101" } },
    {
      name: "city and a relative who shares only the surname",
      observed: { observedCity: "Seattle", observedRelatives: ["Zelda Smith"] },
    },
    {
      name: "city and state but a different street and phone",
      observed: {
        observedCity: "Seattle",
        observedState: "WA",
        observedStreet: "9 Other Rd",
        observedPhone: "5035550142",
      },
    },
  ])("NEVER counts zero overlapping relatives as a match, keeping a same-name stranger with the same $name below 60%", ({ observed }) => {
    const stranger = scoreCandidate(
      {
        candidateId: "rel-zero-overlap",
        observedName: "John Smith",
        observedRelatives: ["Unrelated Person", "Another Stranger"],
        ...observed,
      },
      fullProfile,
    );
    expect(stranger.matchedFields).not.toContain("relatives");
    expect(stranger.signals.find((signal) => signal.field === "relatives")).toMatchObject({
      matched: false,
      weight: 0.1,
    });
    expect(stranger.score).toBeLessThan(MATCH_CONFIDENCE_THRESHOLD);
  });

  it("NEVER lets three shared relatives outweigh a fully conflicting address", () => {
    const relatives = ["Jane Smith", "Alex Smith", "Mary Jones"];
    const conflicted = scoreCandidate(
      {
        candidateId: "rel-three-conflicts",
        observedName: "John Smith",
        observedCity: "Portland",
        observedState: "OR",
        observedZip: "97201",
        observedStreet: "9 Other Rd",
        observedRelatives: relatives,
      },
      { ...fullProfile, relatives },
    );
    expect(conflicted.matchedFields).toContain("relatives");
    expect(conflicted.score).toBeLessThan(MATCH_CONFIDENCE_THRESHOLD);
  });

  it("NEVER lets another household member's own listing clear 60% even when address, phone, and relatives all match", () => {
    const profileWithRelatives: PiiProfile = {
      ...fullProfile,
      relatives: ["Jane Smith", "Alex Smith"],
    };

    // Spouse's own card at the same address listing John & Alex as relatives
    const spouseCard = scoreCandidate(
      {
        candidateId: "spouse-own-card",
        observedName: "Jane Smith",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
        observedPhone: "(206) 555-1234",
        observedRelatives: ["John Smith", "Alex Smith"],
      },
      profileWithRelatives,
    );

    expect(spouseCard.matchedFields).not.toContain("name");
    expect(spouseCard.score).toBeLessThan(MATCH_CONFIDENCE_THRESHOLD);
  });

  it("projects linked relative middle names in personToPiiProfile so middle-initial disambiguation works", () => {
    const johnRecord = {
      id: "11111111-1111-4111-8111-111111111111",
      firstName: "John",
      lastName: "Smith",
      formerNames: [],
      emails: [],
      phones: [],
      addresses: [],
      brokerRunHistory: {},
      dismissedCandidates: [],
    };
    const janeRecord = {
      id: "22222222-2222-4222-8222-222222222222",
      firstName: "Jane",
      middleName: "Marie",
      lastName: "Smith",
      formerNames: [],
      emails: [],
      phones: [],
      addresses: [],
      brokerRunHistory: {},
      dismissedCandidates: [],
    };
    const profile = personToPiiProfile(johnRecord, {
      people: [johnRecord, janeRecord],
      relationships: [{ personA: johnRecord.id, personB: janeRecord.id, type: "spouse" }],
    });
    expect(profile.relatives).toEqual(["Jane Marie Smith"]);
  });
});

describe("pickPiiFields", () => {
  it("returns only the requested fields, never the full profile", () => {
    const picked = pickPiiFields(fullProfile, DEFAULT_SEARCH_FIELDS);

    expect(picked).toHaveProperty("firstName", "John");
    expect(picked).toHaveProperty("lastName", "Smith");
    expect(picked).toHaveProperty("addresses");
    expect(picked).not.toHaveProperty("phones");
    expect(picked).not.toHaveProperty("emails");
  });

  it("omits fields the profile does not have", () => {
    const minimalProfile: PiiProfile = {
      firstName: "Jane",
      lastName: "Doe",
      emails: [],
      phones: [],
      addresses: [],
      relatives: [],
    };

    const picked = pickPiiFields(minimalProfile, ["firstName", "lastName", "dateOfBirth"]);

    expect(picked).toEqual({ firstName: "Jane", lastName: "Doe" });
  });
});

describe("Spec 008 AC-2: former / maiden names and broker extra.aliases matching", () => {
  const maidenProfile: PiiProfile = {
    firstName: "Jane",
    lastName: "Doe",
    formerNames: ["Reyes", "Jenny Carter-Reyes"],
    dateOfBirth: "1988-04-12",
    emails: ["jane@example.com"],
    phones: ["206-555-0199"],
    addresses: [{ street: "456 Pine Ave", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
    relatives: ["Alex Doe"],
  };

  it("matches a broker listing published under a single-token maiden surname and exposes matchedName", () => {
    const result = scoreCandidate(
      {
        candidateId: "maiden-card-1",
        observedName: "Jane Reyes",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
      },
      maidenProfile,
    );

    expect(result.matchedFields).toContain("name");
    expect(result.matchedName).toBe("Jane Reyes");
    expect(result.score).toBeGreaterThanOrEqual(MATCH_CONFIDENCE_THRESHOLD);
  });

  it("matches a broker listing published under a multi-token full former name", () => {
    const result = scoreCandidate(
      {
        candidateId: "full-former-1",
        observedName: "Jenny Carter-Reyes",
        observedCity: "Seattle",
        observedState: "WA",
        observedPhone: "(206) 555-0199",
      },
      maidenProfile,
    );

    expect(result.matchedFields).toContain("name");
    expect(result.matchedName).toBe("Jenny Carter-Reyes");
    expect(result.score).toBeGreaterThanOrEqual(MATCH_CONFIDENCE_THRESHOLD);
  });

  it("does NOT set matchedName when the candidate already matches the primary name, and corroborates broker extra.aliases", () => {
    const withAlias = scoreCandidate(
      {
        candidateId: "aka-card-1",
        observedName: "Jane Doe",
        observedCity: "Seattle",
        observedState: "WA",
        extra: { aliases: "Jane Reyes, J. Doe" },
      },
      maidenProfile,
    );
    const withoutAlias = scoreCandidate(
      {
        candidateId: "no-aka-card-1",
        observedName: "Jane Doe",
        observedCity: "Seattle",
        observedState: "WA",
      },
      maidenProfile,
    );

    expect(withAlias.matchedName).toBeUndefined();
    expect(withAlias.matchedFields).toContain("alias");
    expect(withAlias.score).toBeGreaterThan(withoutAlias.score);
  });

  it("never inflates scores with duplicate formerNames or repeated broker aliases, and never clears 60% on name+alias alone", () => {
    const dupProfile: PiiProfile = {
      ...maidenProfile,
      formerNames: ["Reyes", "reyes", "Jane Reyes", "Jane Reyes", "Reyes"],
    };
    const singleScore = scoreCandidate(
      {
        candidateId: "dedup-1",
        observedName: "Jane Doe",
        observedCity: "Seattle",
        observedState: "WA",
        extra: { aliases: "Jane Reyes, Jane Reyes, Jane Reyes" },
      },
      { ...maidenProfile, formerNames: ["Reyes"] },
    );
    const dupScore = scoreCandidate(
      {
        candidateId: "dedup-2",
        observedName: "Jane Doe",
        observedCity: "Seattle",
        observedState: "WA",
        extra: { aliases: "Jane Reyes, Jane Reyes, Jane Reyes" },
      },
      dupProfile,
    );
    expect(dupScore.score).toBe(singleScore.score);
    expect(dupScore.signals.filter((s) => s.field === "name")).toHaveLength(1);
    expect(dupScore.signals.filter((s) => s.field === "alias")).toHaveLength(1);

    // Name + alias + state alone (no city/zip/dob/phone/email/relatives) MUST NOT clear 60%
    const nameAliasOnly = scoreCandidate(
      {
        candidateId: "weak-aka",
        observedName: "Jane Doe",
        observedState: "WA",
        extra: { aliases: "Jane Reyes" },
      },
      maidenProfile,
    );
    expect(nameAliasOnly.score).toBeLessThan(MATCH_CONFIDENCE_THRESHOLD);
  });

  it("rejects high-similarity wrong-entity near-misses (same maiden surname, different first name)", () => {
    const wrongPerson = scoreCandidate(
      {
        candidateId: "wrong-entity",
        observedName: "Sarah Reyes",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
        observedPhone: "(206) 555-0199",
      },
      maidenProfile,
    );

    expect(wrongPerson.matchedFields).not.toContain("name");
    expect(wrongPerson.matchedName).toBeUndefined();
    expect(wrongPerson.score).toBeLessThan(MATCH_CONFIDENCE_THRESHOLD);
  });

  it("handles surname substring non-collisions, compound hyphen/space variants, short prefixes, and middle-name mismatches cleanly", () => {
    // Substring non-collision: "Breyers" contains "reyes" as letters only, NOT as surname token
    const substringMiss = scoreCandidate(
      {
        candidateId: "substr-miss",
        observedName: "Jane Breyers",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
      },
      maidenProfile,
    );
    expect(substringMiss.matchedFields).not.toContain("name");
    expect(substringMiss.matchedName).toBeUndefined();

    // Compound surname with space vs hyphen ("Jenny Carter Reyes" vs stored "Jenny Carter-Reyes")
    const compoundHit = scoreCandidate(
      {
        candidateId: "compound-hit",
        observedName: "Jenny Carter Reyes",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
      },
      maidenProfile,
    );
    expect(compoundHit.matchedFields).toContain("name");
    expect(compoundHit.matchedName).toBe("Jenny Carter-Reyes");
    expect(compoundHit.score).toBeGreaterThanOrEqual(MATCH_CONFIDENCE_THRESHOLD);

    // 3-char first-name prefix matches ("Jan Reyes"), whereas 2-char stub ("Ja Reyes") does NOT
    const prefix3Hit = scoreCandidate(
      {
        candidateId: "prefix-3",
        observedName: "Jan Reyes",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
      },
      maidenProfile,
    );
    expect(prefix3Hit.matchedFields).toContain("name");
    expect(prefix3Hit.matchedName).toBe("Jane Reyes");

    const prefix2Miss = scoreCandidate(
      {
        candidateId: "prefix-2",
        observedName: "Ja Reyes",
        observedCity: "Seattle",
        observedState: "WA",
        observedZip: "98101",
      },
      maidenProfile,
    );
    expect(prefix2Miss.matchedFields).not.toContain("name");
    expect(prefix2Miss.matchedName).toBeUndefined();

    // Middle-name mismatch penalty still applies when matched via a former/maiden name
    const profileWithMiddle: PiiProfile = { ...maidenProfile, middleName: "Marie" };
    const matchingMiddle = scoreCandidate(
      {
        candidateId: "mid-hit",
        observedName: "Jane M. Reyes",
        observedCity: "Seattle",
        observedState: "WA",
      },
      profileWithMiddle,
    );
    const mismatchedMiddle = scoreCandidate(
      {
        candidateId: "mid-miss",
        observedName: "Jane X. Reyes",
        observedCity: "Seattle",
        observedState: "WA",
      },
      profileWithMiddle,
    );
    expect(matchingMiddle.matchedName).toBe("Jane Reyes");
    expect(mismatchedMiddle.matchedName).toBe("Jane Reyes");
    expect(mismatchedMiddle.score).toBeLessThan(matchingMiddle.score);
  });
});
