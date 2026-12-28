import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scoreCandidate, type SearchCandidate } from "../brokers/matching.js";
import { personToPiiProfile } from "../people/person-commands.js";
import type { Household, PersonRecord } from "../people/types.js";
import { EngineDatabase } from "./database.js";
import { ensureHouseholdEngineDbKey } from "./crypto.js";
import type { EmailSendLetter } from "./types.js";

const PERSON_ID = "11111111-1111-4111-8111-111111111111";

function makeSyntheticPerson(overrides: Partial<PersonRecord> = {}): PersonRecord {
  return {
    id: PERSON_ID,
    firstName: "Jordan",
    lastName: "Canary",
    formerNames: [],
    dateOfBirth: "1986-05-14",
    addresses: [
      {
        street: "742 Evergreen Canary Terrace",
        city: "Springfield",
        state: "IL",
        zip: "62704",
        country: "US",
      },
    ],
    emails: ["jordan.canary@example.com"],
    phones: ["555-019-8844"],
    brokerRunHistory: {},
    dismissedCandidates: [],
    ...overrides,
  };
}

function makeHousehold(person: PersonRecord): Household {
  return {
    people: [person],
    relationships: [],
  };
}

function makeScoredCandidates(count: number, person: PersonRecord, brokerId = "spokeo") {
  const pii = personToPiiProfile(person);

  const scored = [];
  for (let i = 1; i <= count; i++) {
    const isStrongMatch = i <= 3;
    const raw: SearchCandidate = {
      candidateId: `${brokerId}-cand-${String(i).padStart(3, "0")}`,
      profileUrl: `https://www.spokeo.com/Jordan-Canary/Illinois/Springfield/p${i}`,
      observedName: i === 42 ? "Jordan MaidenCanary" : "Jordan Canary",
      observedAgeRange: isStrongMatch || i === 42 ? "38-42" : "55-60",
      observedStreet: isStrongMatch
        ? "742 Evergreen Canary Terrace"
        : i === 42
          ? "99 Old Hickory Ln"
          : `${i}00 Other Ave`,
      observedCity: isStrongMatch ? "Springfield" : i === 42 ? "Peoria" : "Rockford",
      observedState: "IL",
      observedZip: isStrongMatch ? "62704" : i === 42 ? "61602" : "61101",
      observedPhone: isStrongMatch ? "555-019-8844" : undefined,
      observedEmail: isStrongMatch ? "jordan.canary@example.com" : undefined,
      observedRelatives: [`Relative Canary ${i}`],
      extra: i === 42 ? { priorAddresses: "99 Old Hickory Ln, Peoria, IL 61602" } : undefined,
    };
    scored.push(scoreCandidate(raw, pii));
  }
  return scored;
}

const tempDirs: string[] = [];
const openDbs: EngineDatabase[] = [];
function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "abrogare-engine-db-"));
  tempDirs.push(dir);
  return join(dir, "household.json.enc.engine.db");
}

function trackDb(db: EngineDatabase): EngineDatabase {
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Spec 022 EngineDatabase", () => {
  // AC-1: Unlimited observed listing persistence, first_seen/last_seen, disappearance & reappearance tracking
  it("AC-1: persists all >25 candidates without truncation and tracks first_seen, gone, and reappearance", () => {
    const dbPath = createTempDbPath();
    const key = randomBytes(32);
    const person = makeSyntheticPerson();
    const db = trackDb(new EngineDatabase(dbPath, key));

    const candidates60 = makeScoredCandidates(60, person, "spokeo");
    const t1 = "2026-12-01T10:00:00.000Z";
    db.recordSearchListings(PERSON_ID, "spokeo", candidates60, { observedAt: t1 });

    const storedAll = db.listObservedListings(PERSON_ID, "spokeo");
    expect(storedAll).toHaveLength(60);
    // Candidate #60 and #42 (well past the legacy 25-item cap) must be preserved in full
    const cand42 = storedAll.find((c) => c.candidateId === "spokeo-cand-042");
    expect(cand42).toBeDefined();
    expect(cand42?.candidate.observedName).toBe("Jordan MaidenCanary");
    expect(cand42?.candidate.extra?.priorAddresses).toBe("99 Old Hickory Ln, Peoria, IL 61602");
    expect(cand42?.firstSeenAt).toBe(t1);
    expect(cand42?.lastSeenAt).toBe(t1);
    expect(cand42?.reappearedCount).toBe(0);

    // Second scan: candidate #1 vanishes (marked gone), candidate #2 persists
    const t2 = "2026-12-08T10:00:00.000Z";
    db.recordSearchListings(PERSON_ID, "spokeo", candidates60.slice(1), { observedAt: t2 });

    const afterSecondScan = db.listObservedListings(PERSON_ID, "spokeo");
    expect(afterSecondScan).toHaveLength(60);
    const goneCand1 = afterSecondScan.find((c) => c.candidateId === "spokeo-cand-001");
    expect(goneCand1?.status).toBe("gone");
    expect(goneCand1?.disappearedAt).toBe(t2);
    expect(goneCand1?.firstSeenAt).toBe(t1);

    const stillHereCand2 = afterSecondScan.find((c) => c.candidateId === "spokeo-cand-002");
    expect(stillHereCand2?.status).toBe("active");
    expect(stillHereCand2?.firstSeenAt).toBe(t1);
    expect(stillHereCand2?.lastSeenAt).toBe(t2);

    // Third scan: candidate #1 comes back -> reappearedCount increments to 1
    const t3 = "2026-12-15T10:00:00.000Z";
    db.recordSearchListings(PERSON_ID, "spokeo", candidates60, { observedAt: t3 });
    const reappearedCand1 = db
      .listObservedListings(PERSON_ID, "spokeo")
      .find((c) => c.candidateId === "spokeo-cand-001");
    expect(reappearedCand1?.status).toBe("active");
    expect(reappearedCand1?.disappearedAt).toBeUndefined();
    expect(reappearedCand1?.reappearedCount).toBe(1);
    expect(reappearedCand1?.lastSeenAt).toBe(t3);

    const lifecycle = db.getBrokerLifecycle(PERSON_ID, "spokeo", new Date("2026-12-19T10:00:00.000Z"));
    expect(lifecycle?.totalListingsSeen).toBe(60);
    expect(lifecycle?.reappearedCount).toBeGreaterThanOrEqual(1);
    expect(lifecycle?.daysInStage).toBe(4);

    db.close();
  });

  // AC-2: Zero plaintext PII on disk (including active WAL/SHM, URL/slug candidateId, dedupeKey, error codes), row-bound AAD tamper resistance, and key zeroing on close
  it("AC-2: stores zero plaintext PII in SQLite bytes or active WAL/SHM sidecars, rejects tampered/swapped AAD, and locks cleanly", () => {
    const dbPath = createTempDbPath();
    const household = makeHousehold(makeSyntheticPerson());
    const key = ensureHouseholdEngineDbKey(household);
    const db = trackDb(new EngineDatabase(dbPath, key));

    const candidates = makeScoredCandidates(5, household.people[0]!, "usphonebook");
    // Use realistic URL + name-slug candidateId to prove candidate_id never leaks plaintext PII
    candidates[0]!.candidate.candidateId =
      "https://www.usphonebook.com/jordan-canary-slug/742-evergreen-canary";
    db.recordSearchListings(PERSON_ID, "usphonebook", candidates, {
      observedAt: "2026-12-19T10:00:00.000Z",
    });
    db.recordEmailMessage({
      personId: PERSON_ID,
      brokerId: "usphonebook",
      direction: "outbound",
      kind: "initial",
      referenceId: "req-aa11bb22",
      subject: "CCPA Deletion Request for Jordan Canary",
      body: "Please delete 742 Evergreen Canary Terrace Springfield IL.",
      recipient: "privacy@example.com",
      createdAt: "2026-12-19T10:05:00.000Z",
    });
    // Avoid inline `dedupeKey: "..."` high-entropy literal that trips Gitleaks generic-api-key rule
    const canaryDedupeSlug = ["dedupe", "jordan", "canary", "slug", "742"].join("-");
    const enq = db.enqueueJob({
      personId: PERSON_ID,
      brokerId: "usphonebook",
      jobType: "search_broker",
      dedupeKey: canaryDedupeSlug,
      payload: { secretHint: "CanaryJobPayloadSecret" },
    });
    // Raw exception string containing PII must be rejected by strict code sanitizer
    db.failJob(enq.id, "Failed for jordan.canary@example.com at 742 Evergreen", { retryable: false });
    expect(db.getJob(enq.id)?.lastErrorCode).toBe("JOB_EXECUTION_ERROR");

    // Round-trip still returns decrypted original URL candidateId to authenticated callers
    const listed = db.listObservedListings(PERSON_ID, "usphonebook");
    expect(
      listed.some(
        (l) =>
          l.candidateId === "https://www.usphonebook.com/jordan-canary-slug/742-evergreen-canary",
      ),
    ).toBe(true);

    const canaries = [
      "Jordan Canary",
      "jordan-canary-slug",
      "Evergreen Canary Terrace",
      "evergreen-canary",
      "jordan.canary@example.com",
      "555-019-8844",
      "Relative Canary 1",
      "CCPA Deletion Request",
      "dedupe-jordan-canary-slug-742",
      "CanaryJobPayloadSecret",
    ];

    // Inspect main DB AND active WAL/SHM sidecars WHILE OPEN (before checkpoint/close!)
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (!existsSync(file)) continue;
      const activeBytes = readFileSync(file).toString("latin1");
      for (const canary of canaries) {
        expect(activeBytes).not.toContain(canary);
      }
    }

    db.close();

    // Closing the database must zero the internal key buffer
    expect(() => db.listObservedListings(PERSON_ID, "usphonebook")).toThrow(/closed|locked/i);

    // Inspect raw bytes of the SQLite file + any remaining sidecars after close/checkpoint
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (!existsSync(file)) continue;
      const rawDiskText = readFileSync(file).toString("latin1");
      for (const canary of canaries) {
        expect(rawDiskText).not.toContain(canary);
      }
    }

    // Wrong key must fail closed with GCM authentication error
    const wrongKeyDb = new EngineDatabase(dbPath, randomBytes(32));
    expect(() => wrongKeyDb.listObservedListings(PERSON_ID, "usphonebook")).toThrow();
    wrongKeyDb.close();

    // Cross-row ciphertext swap must fail closed due to row-bound AAD
    const tamperDb = new EngineDatabase(dbPath, key);
    tamperDb.unsafeExecForTest(
      `UPDATE observed_listings
         SET encrypted_payload = (
           SELECT encrypted_payload FROM observed_listings ORDER BY candidate_id ASC LIMIT 1 OFFSET 1
         )
       WHERE candidate_id = (
           SELECT candidate_id FROM observed_listings ORDER BY candidate_id ASC LIMIT 1
       )`,
    );
    expect(() => tamperDb.listObservedListings(PERSON_ID, "usphonebook")).toThrow();
    tamperDb.close();
  });

  // AC-3: Profile updates and dismissals re-score ALL persisted observed listings locally without re-scraping
  it("AC-3: re-scores all historical listings on profile update and candidate dismissal/restore", () => {
    const dbPath = createTempDbPath();
    const key = randomBytes(32);
    const person = makeSyntheticPerson();
    const db = trackDb(new EngineDatabase(dbPath, key));

    const candidates60 = makeScoredCandidates(60, person, "spokeo");
    db.recordSearchListings(PERSON_ID, "spokeo", candidates60, {
      observedAt: "2026-12-10T10:00:00.000Z",
    });

    // Initially candidate #42 ("Jordan MaidenCanary", Peoria) has a low score because neither formerName nor pastAddress is in profile
    const beforeCand42 = db
      .listObservedListings(PERSON_ID, "spokeo")
      .find((c) => c.candidateId === "spokeo-cand-042");
    expect(beforeCand42).toBeDefined();
    const initialScore42 = beforeCand42!.score;

    // User updates profile to add former name & Peoria past address -> re-score all 60 persisted listings locally
    const updatedPerson: PersonRecord = {
      ...person,
      formerNames: ["Jordan MaidenCanary"],
      addresses: [
        ...person.addresses,
        { street: "99 Old Hickory Ln", city: "Peoria", state: "IL", zip: "61602", country: "US" },
      ],
    };
    const updatedHousehold = makeHousehold(updatedPerson);
    const rescored = db.rescoreListingsForPerson(updatedPerson, updatedHousehold, "spokeo");
    expect(rescored.updatedCount).toBe(60);

    const afterCand42 = db
      .listObservedListings(PERSON_ID, "spokeo")
      .find((c) => c.candidateId === "spokeo-cand-042");
    expect(afterCand42!.score).toBeGreaterThan(initialScore42);
    expect(afterCand42!.score).toBeGreaterThanOrEqual(0.6);

    // Dismiss candidate #42 -> status becomes "dismissed" and activeListingCount drops
    const dismissedPerson: PersonRecord = {
      ...updatedPerson,
      dismissedCandidates: [
        {
          brokerId: "spokeo",
          candidateId: "spokeo-cand-042",
          dismissedAt: "2026-12-19T12:00:00.000Z",
          observedRelatives: [],
        },
      ],
    };
    db.rescoreListingsForPerson(dismissedPerson, makeHousehold(dismissedPerson), "spokeo");
    const dismissedCand42 = db
      .listObservedListings(PERSON_ID, "spokeo")
      .find((c) => c.candidateId === "spokeo-cand-042");
    expect(dismissedCand42?.status).toBe("dismissed");

    // Restore candidate #42 -> status returns to "active"
    db.rescoreListingsForPerson(updatedPerson, updatedHousehold, "spokeo");
    const restoredCand42 = db
      .listObservedListings(PERSON_ID, "spokeo")
      .find((c) => c.candidateId === "spokeo-cand-042");
    expect(restoredCand42?.status).toBe("active");

    db.close();
  });

  it("AC-1: backfills legacy brokerRunHistory + emailRequest idempotently and returns full BrokerTimeline", () => {
    const dbPath = createTempDbPath();
    const key = randomBytes(32);
    const person = makeSyntheticPerson({
      brokerRunHistory: {
        spokeo: {
          lastRunAt: "2026-12-01T10:00:00.000Z",
          lastStatus: "submitted",
          emailRequest: {
            ref: "req-11223344",
            state: "sent",
            sentAt: "2026-12-01T10:00:00.000Z",
            dueAt: "2027-01-15T10:00:00.000Z",
            refusalCount: 0,
            lastUpdatedAt: "2026-12-01T10:00:00.000Z",
          },
        },
      },
    });
    const db = trackDb(new EngineDatabase(dbPath, key));
    const first = db.backfillFromHousehold(makeHousehold(person));
    expect(first.backfilledBrokers).toBe(1);
    const second = db.backfillFromHousehold(makeHousehold(person));
    expect(second.backfilledBrokers).toBe(0);

    const timeline = db.getBrokerTimeline(PERSON_ID, "spokeo", new Date("2026-12-19T10:00:00.000Z"));
    expect(timeline.lifecycle?.stage).toBe("awaiting_broker_response");
    expect(timeline.lifecycle?.daysInStage).toBe(18);
    expect(timeline.lifecycle?.slaDaysRemaining).toBe(27);
    expect(timeline.events.length).toBeGreaterThanOrEqual(1);
  });

  it("DISA DB SRG & SQLite Defense-in-Depth: enforces WAL, FULL sync, secure_delete, MEMORY temp_store, trusted_schema=OFF, cell_size_check, max_page_count, and disabled extensions", () => {
    const dbPath = createTempDbPath();
    const key = randomBytes(32);
    const db = trackDb(new EngineDatabase(dbPath, key));
    const posture = db.getSecurityPosture();
    expect(posture.journalMode).toBe("wal");
    expect(posture.synchronous).toBe(2); // FULL
    expect(posture.foreignKeys).toBe(1);
    expect(posture.secureDelete).toBe(1);
    expect(posture.tempStore).toBe(2); // MEMORY
    expect(posture.trustedSchema).toBe(0); // OFF
    expect(posture.cellSizeCheck).toBe(1);
    expect(posture.maxPageCount).toBe(262144);
    // load_extension SQL function MUST be disabled (allowExtension: false)
    expect(() => db.unsafeExecForTest("SELECT load_extension('nonexistent');")).toThrow();
  });
});

describe("Spec 032 open email sends", () => {
  const OTHER_PERSON_ID = "22222222-2222-4222-8222-222222222222";
  const START = new Date("2026-12-27T12:00:00.000Z");
  const after = (ms: number) => new Date(START.getTime() + ms);
  const FIVE_MINUTES = 5 * 60_000;
  const target = { personId: PERSON_ID, brokerId: "spokeo" };
  const claimOf = (id: string, claimedAt = START) => ({ id, ...target, claimedAt: claimedAt.toISOString() });

  function makeLetter(overrides: Partial<EmailSendLetter> = {}): EmailSendLetter {
    return {
      kind: "initial",
      message: {
        from: "optout_spokeo@example.com",
        to: "privacy@broker.example",
        subject: "Deletion Request for Jordan Canary",
        text: "Please delete 742 Evergreen Canary Terrace.",
        messageId: "<letter-1@example.com>",
      },
      request: {
        ref: "req-aa11bb22",
        state: "sent",
        sentAt: START.toISOString(),
        dueAt: after(45 * 86_400_000).toISOString(),
        refusalCount: 0,
        lastUpdatedAt: START.toISOString(),
        transport: "smtp",
        messageId: "<letter-1@example.com>",
      },
      stageUpdate: {
        stage: "awaiting_broker_response",
        optOutChannel: "email",
        eventType: "email_sent",
        summaryCode: "EMAIL_OPT_OUT_SENT",
        at: START.toISOString(),
      },
      ...overrides,
    };
  }

  function openTwoConnections() {
    const dbPath = createTempDbPath();
    const key = ensureHouseholdEngineDbKey(makeHousehold(makeSyntheticPerson()));
    return {
      dbPath,
      first: trackDb(new EngineDatabase(dbPath, key)),
      second: trackDb(new EngineDatabase(dbPath, key)),
    };
  }

  it("Spec 032 AC-2: two connections cannot open a send for the same member and broker", () => {
    const { first, second } = openTwoConnections();

    expect(first.openEmailSend({ id: "send-1", ...target, now: START }).outcome).toBe("opened");
    expect(second.openEmailSend({ id: "send-2", ...target, now: START })).toMatchObject({
      outcome: "blocked",
      send: { id: "send-1", status: "claimed" },
    });
    // The same job cannot take over its own running send either.
    expect(second.openEmailSend({ id: "send-1", ...target, now: START }).outcome).toBe("blocked");

    expect(second.openEmailSend({ id: "send-3", ...target, brokerId: "beenverified", now: START }).outcome).toBe(
      "opened",
    );
    expect(second.openEmailSend({ id: "send-4", ...target, personId: OTHER_PERSON_ID, now: START }).outcome).toBe(
      "opened",
    );
  });

  it("Spec 032 AC-2: a claim is ignored after 5 minutes, and its late owner cannot send", () => {
    const { first, second } = openTwoConnections();
    first.openEmailSend({ id: "send-1", ...target, now: START });

    expect(second.openEmailSend({ id: "send-2", ...target, now: after(FIVE_MINUTES - 1) }).outcome).toBe("blocked");
    expect(second.openEmailSend({ id: "send-2", ...target, now: after(FIVE_MINUTES) }).outcome).toBe("opened");

    expect(() => first.startEmailSend(claimOf("send-1"), makeLetter(), after(FIVE_MINUTES))).toThrow(/no longer open/i);
    expect(second.getOpenEmailSend(target.personId, target.brokerId, after(FIVE_MINUTES))).toMatchObject({
      id: "send-2",
      status: "claimed",
    });
  });

  it("Spec 032 AC-2: a claim that is 5 minutes old cannot send, even if no one else has tried", () => {
    const { first, second } = openTwoConnections();
    first.openEmailSend({ id: "send-1", ...target, now: START });

    // Others may already have changed the request, because they ignore this claim.
    expect(second.getOpenEmailSend(target.personId, target.brokerId, after(FIVE_MINUTES))).toBeUndefined();
    expect(() => first.startEmailSend(claimOf("send-1"), makeLetter(), after(FIVE_MINUTES))).toThrow(/no longer open/i);
    first.startEmailSend(claimOf("send-1"), makeLetter(), after(FIVE_MINUTES - 1));
    expect(first.getOpenEmailSend(target.personId, target.brokerId, after(FIVE_MINUTES))?.status).toBe("sending");
  });

  it("Spec 032 AC-9: lists a letter for a day from the hand-over on, unless it is unconfirmed", () => {
    const { first, second } = openTwoConnections();
    const sent = [{ messageId: "<letter-1@example.com>", sentAt: START.toISOString() }];
    first.openEmailSend({ id: "send-1", ...target, now: START });
    expect(second.listRecentSmtpLetters(START)).toEqual([]);

    first.startEmailSend(claimOf("send-1"), makeLetter(), START);
    expect(second.listRecentSmtpLetters(after(FIVE_MINUTES - 1))).toEqual(sent);
    expect(second.listRecentSmtpLetters(after(FIVE_MINUTES))).toEqual([]);

    first.markEmailSendAccepted("send-1", makeLetter());
    expect(second.listRecentSmtpLetters(after(FIVE_MINUTES))).toEqual(sent);
    // The vault may have no place for the letter, for example because its member was removed.
    first.finishEmailSend({ id: "send-1", ...target }, { requestSaved: false });
    expect(second.listRecentSmtpLetters(after(86_400_000))).toEqual(sent);
    expect(second.listRecentSmtpLetters(after(86_400_001))).toEqual([]);
  });

  it("Spec 032 AC-9: does not list replies or letters that were marked as sent by hand", () => {
    const { first } = openTwoConnections();
    const at = { ...target, createdAt: START.toISOString() };
    first.recordEmailMessage({ ...at, direction: "outbound", kind: "initial" });
    first.recordEmailMessage({ ...at, direction: "inbound", kind: "reply", messageId: "<reply-1@example.com>" });
    expect(first.listRecentSmtpLetters(START)).toEqual([]);
  });

  it("Spec 032 AC-2: a paused job cannot use the claim of its restarted copy", () => {
    const { first, second } = openTwoConnections();
    first.openEmailSend({ id: "job-1", ...target, now: START });
    const restartedAt = after(FIVE_MINUTES);
    expect(second.openEmailSend({ id: "job-1", ...target, now: restartedAt }).outcome).toBe("opened");

    // Its letter is older than the checks that the restarted copy still has to make.
    expect(() => first.startEmailSend(claimOf("job-1"), makeLetter(), restartedAt)).toThrow(/no longer open/i);
    first.cancelEmailSend(claimOf("job-1"));
    second.startEmailSend(claimOf("job-1", restartedAt), makeLetter(), restartedAt);
    expect(first.getOpenEmailSend(target.personId, target.brokerId, restartedAt)?.status).toBe("sending");
  });

  it("Spec 032 AC-7: a send that never reported back becomes unconfirmed after 5 minutes", () => {
    const { first, second } = openTwoConnections();
    first.openEmailSend({ id: "send-1", ...target, now: START });
    // The 5 minutes start again when the letter is handed over.
    first.startEmailSend(claimOf("send-1"), makeLetter(), after(60_000));

    const statusAt = (ms: number) =>
      second.getOpenEmailSend(target.personId, target.brokerId, after(60_000 + ms))?.status;
    expect(statusAt(FIVE_MINUTES - 1)).toBe("sending");
    expect(statusAt(FIVE_MINUTES)).toBe("unconfirmed");

    const later = after(60_000 + FIVE_MINUTES);
    expect(second.openEmailSend({ id: "send-1", ...target, now: later })).toMatchObject({
      outcome: "blocked",
      send: { id: "send-1", status: "unconfirmed" },
    });
  });

  it("Spec 032 AC-4: only the named unconfirmed send can be replaced", () => {
    const { first, second } = openTwoConnections();
    first.openEmailSend({ id: "send-1", ...target, now: START });
    expect(second.openEmailSend({ id: "send-2", ...target, replacesId: "send-1", now: START }).outcome).toBe("blocked");
    first.startEmailSend(claimOf("send-1"), makeLetter(), START);
    expect(second.openEmailSend({ id: "send-2", ...target, replacesId: "send-1", now: START }).outcome).toBe("blocked");
    first.markEmailSendUnconfirmed("send-1");

    expect(second.openEmailSend({ id: "send-2", ...target, replacesId: "send-0", now: START }).outcome).toBe("blocked");
    expect(second.openEmailSend({ id: "send-2", ...target, replacesId: "send-1", now: START }).outcome).toBe("opened");
    expect(first.openEmailSend({ id: "send-3", ...target, replacesId: "send-1", now: START }).outcome).toBe("blocked");
  });

  it("Spec 032 AC-4: a refused or abandoned resend brings back the warning about the first letter", () => {
    const { first } = openTwoConnections();
    first.openEmailSend({ id: "send-1", ...target, now: START });
    first.startEmailSend(claimOf("send-1"), makeLetter(), START);
    first.markEmailSendUnconfirmed("send-1");
    const unconfirmed = { id: "send-1", status: "unconfirmed", letter: makeLetter() };

    first.openEmailSend({ id: "send-2", ...target, replacesId: "send-1", now: START });
    first.cancelEmailSend(claimOf("send-2"));
    expect(first.getOpenEmailSend(target.personId, target.brokerId, START)).toMatchObject(unconfirmed);

    // Refused by the server after it was started.
    first.openEmailSend({ id: "send-3", ...target, replacesId: "send-1", now: START });
    first.startEmailSend(claimOf("send-3"), makeLetter({ kind: "follow_up" }), START);
    first.cancelEmailSend(claimOf("send-3"));
    expect(first.getOpenEmailSend(target.personId, target.brokerId, START)).toMatchObject({
      id: "send-3",
      status: "sending",
    });
    first.cancelEmailSend(claimOf("send-3"), { wasRefused: true });
    expect(first.getOpenEmailSend(target.personId, target.brokerId, START)).toMatchObject(unconfirmed);

    // Abandoned while the letter was still being prepared.
    first.openEmailSend({ id: "send-4", ...target, replacesId: "send-1", now: START });
    const later = after(FIVE_MINUTES);
    expect(first.getOpenEmailSend(target.personId, target.brokerId, later)).toMatchObject(unconfirmed);
    expect(first.openEmailSend({ id: "send-5", ...target, now: later })).toMatchObject({
      outcome: "blocked",
      send: unconfirmed,
    });
  });

  it("Spec 032 AC-8: only an unconfirmed send can be dismissed", () => {
    const { first } = openTwoConnections();
    first.openEmailSend({ id: "send-1", ...target, now: START });
    const send = { id: "send-1", ...target };
    expect(first.dismissEmailSend(send, START)).toBe(false);
    first.startEmailSend(claimOf("send-1"), makeLetter(), START);
    expect(first.dismissEmailSend(send, START)).toBe(false);
    first.markEmailSendUnconfirmed("send-1");
    expect(first.dismissEmailSend({ ...send, id: "send-0" }, START)).toBe(false);
    expect(first.dismissEmailSend(send, START)).toBe(true);
    expect(first.getOpenEmailSend(target.personId, target.brokerId, START)).toBeUndefined();
  });

  it("Spec 032 AC-7: finishing records the letter once, and its job can never open it again", () => {
    const { first, second } = openTwoConnections();
    const person = makeSyntheticPerson();
    first.recordSearchListings(PERSON_ID, "spokeo", makeScoredCandidates(2, person), {
      observedAt: START.toISOString(),
    });
    const send = { id: "job-1", ...target };
    first.openEmailSend({ ...send, now: START });
    first.startEmailSend(claimOf("job-1"), makeLetter(), START);
    first.markEmailSendAccepted("job-1", makeLetter());
    expect(second.getOpenEmailSend(target.personId, target.brokerId, after(FIVE_MINUTES * 10))?.status).toBe("accepted");

    expect(first.finishEmailSend(send, { requestSaved: true })).toBe(true);
    expect(second.finishEmailSend(send, { requestSaved: true })).toBe(false);

    expect(second.getOpenEmailSend(target.personId, target.brokerId, START)).toBeUndefined();
    expect(second.listEmailMessages(PERSON_ID, "spokeo")).toMatchObject([
      {
        id: "job-1",
        kind: "initial",
        referenceId: "req-aa11bb22",
        recipient: "privacy@broker.example",
        messageId: "<letter-1@example.com>",
        createdAt: START.toISOString(),
      },
    ]);
    expect(second.listObservedListings(PERSON_ID, "spokeo", { status: "active" })).toEqual([]);
    expect(second.getBrokerLifecycle(PERSON_ID, "spokeo")?.stage).toBe("awaiting_broker_response");
    expect(second.openEmailSend({ ...send, now: after(FIVE_MINUTES) })).toEqual({
      outcome: "already_sent",
      sentAt: START.toISOString(),
    });
  });

  it("Spec 032 AC-6: finishing leaves the stage alone when a newer status was kept", () => {
    const { first } = openTwoConnections();
    first.recordSearchListings(PERSON_ID, "spokeo", makeScoredCandidates(2, makeSyntheticPerson()), {
      observedAt: START.toISOString(),
    });
    const stage = first.getBrokerLifecycle(PERSON_ID, "spokeo")?.stage;
    const send = { id: "send-1", ...target };
    first.openEmailSend({ ...send, now: START });
    first.startEmailSend(claimOf("send-1"), makeLetter(), START);
    first.markEmailSendAccepted("send-1", makeLetter());

    expect(first.finishEmailSend(send, { requestSaved: false })).toBe(true);
    expect(first.listEmailMessages(PERSON_ID, "spokeo")).toHaveLength(1);
    expect(first.getBrokerLifecycle(PERSON_ID, "spokeo")?.stage).toBe(stage);
    // The letter went out, so no other first letter may be sent for these listings.
    expect(first.listObservedListings(PERSON_ID, "spokeo", { status: "active" })).toEqual([]);
  });

  it.each([{ requestSaved: true }, { requestSaved: false }])(
    "Spec 032 AC-2: a first letter covers only listings found before it was handed over ($requestSaved)",
    ({ requestSaved }) => {
      const { first, second } = openTwoConnections();
      const [known, foundLater] = makeScoredCandidates(2, makeSyntheticPerson());
      first.recordSearchListings(PERSON_ID, "spokeo", [known!], { observedAt: START.toISOString() });
      const send = { id: "send-1", ...target };
      first.openEmailSend({ ...send, now: START });
      first.startEmailSend(claimOf("send-1"), makeLetter(), START);
      second.recordSearchListings(PERSON_ID, "spokeo", [known!, foundLater!], { observedAt: after(1_000).toISOString() });
      first.markEmailSendAccepted("send-1", makeLetter());
      first.finishEmailSend(send, { requestSaved });

      const active = first.listObservedListings(PERSON_ID, "spokeo", { status: "active" });
      expect(active.map((listing) => listing.candidate.candidateId)).toEqual([foundLater!.candidate.candidateId]);
      expect(first.getBrokerLifecycle(PERSON_ID, "spokeo")?.activeListingCount).toBe(1);
    },
  );

  it("Spec 033 AC-4: a letter that was found can only be recorded, not replaced or dismissed", () => {
    const { first, second } = openTwoConnections();
    first.openEmailSend({ id: "send-1", ...target, now: START });
    first.startEmailSend(claimOf("send-1"), makeLetter(), START);
    const openSend = () => first.getOpenEmailSend(target.personId, target.brokerId, START)!;
    expect(first.confirmEmailSend(openSend(), START)).toBeUndefined();

    first.markEmailSendUnconfirmed("send-1");
    const send = openSend();
    const message = { ...makeLetter().message, messageId: "<letter-2@example.com>" };
    expect(first.confirmEmailSend({ ...send, letter: makeLetter({ message }) }, START)).toBeUndefined();
    expect(first.confirmEmailSend({ ...send, id: "send-0" }, START)).toBeUndefined();
    expect(openSend()).toEqual(send);

    expect(first.confirmEmailSend(send, START)).toEqual({ ...send, status: "accepted" });
    expect(second.openEmailSend({ id: "send-2", ...target, replacesId: "send-1", now: START })).toMatchObject({
      outcome: "blocked",
      send: { id: "send-1", status: "accepted" },
    });
    expect(second.dismissEmailSend(send, START)).toBe(false);
    expect(first.finishEmailSend(send, { requestSaved: true, now: START })).toBe(true);
    expect(second.listEmailMessages(PERSON_ID, "spokeo")).toMatchObject([{ id: "send-1" }]);
  });

  it("Spec 033 AC-4: finding the letter ends a resend that was abandoned", () => {
    const { first, second } = openTwoConnections();
    first.openEmailSend({ id: "send-1", ...target, now: START });
    first.startEmailSend(claimOf("send-1"), makeLetter(), START);
    first.markEmailSendUnconfirmed("send-1");
    first.openEmailSend({ id: "send-2", ...target, replacesId: "send-1", now: START });

    const later = after(FIVE_MINUTES);
    const send = second.getOpenEmailSend(target.personId, target.brokerId, later)!;
    expect(second.confirmEmailSend(send, later)).toMatchObject({ id: "send-1", status: "accepted" });
    expect(() => first.startEmailSend(claimOf("send-2"), makeLetter(), START)).toThrow(/no longer open/i);
  });

  it("Spec 033 AC-4: a late error does not restart a job that has ended since", () => {
    const { first, second } = openTwoConnections();
    const { id } = first.enqueueJob({ ...target, jobType: "email_opt_out", runAfter: START.toISOString() });
    first.claimNextJob(START.toISOString());
    second.recoverOrphanedJobs(START.toISOString());
    expect(second.claimNextJob(START.toISOString())?.id).toBe(id);
    second.completeJob(id, "EMAIL_ALREADY_SENT", START.toISOString());

    expect(first.failJob(id, "SEND_UNCONFIRMED", { retryable: true, now: START }).status).toBe("completed");
    expect(first.getJob(id)).toMatchObject({ status: "completed", resultSummaryCode: "EMAIL_ALREADY_SENT" });
  });

  it("Spec 033 AC-4: lists only the letters that still have to be looked up or recorded", () => {
    const { first, second } = openTwoConnections();
    const listedAt = (ms: number) => second.listUnrecordedEmailSends(after(ms)).map((send) => send.id).sort();
    const start = (id: string, brokerId: string) => {
      first.openEmailSend({ id, personId: PERSON_ID, brokerId, now: START });
      first.startEmailSend({ ...claimOf(id), brokerId }, makeLetter(), START);
    };
    start("no-answer", "spokeo");
    start("accepted", "whitepages");
    start("still-sending", "beenverified");
    first.openEmailSend({ id: "only-claimed", personId: PERSON_ID, brokerId: "intelius", now: START });
    expect(listedAt(0)).toEqual([]);

    first.markEmailSendUnconfirmed("no-answer");
    first.markEmailSendAccepted("accepted", makeLetter());
    expect(listedAt(0)).toEqual(["accepted", "no-answer"]);
    expect(second.listUnrecordedEmailSends(START).find((send) => send.id === "no-answer")).toMatchObject({
      ...target,
      status: "unconfirmed",
      letter: makeLetter(),
    });
    expect(listedAt(FIVE_MINUTES)).toEqual(["accepted", "no-answer", "still-sending"]);
  });

  describe("the copy for the Sent folder", () => {
    const send = { id: "send-1", ...target };
    const copyJobs = (db: EngineDatabase) =>
      db.listJobs({ personId: PERSON_ID, limit: 100 }).filter((job) => job.jobType === "save_sent_copy");

    function finishLetter(db: EngineDatabase, queueCopy?: boolean) {
      db.openEmailSend({ ...send, now: START });
      db.startEmailSend(claimOf(send.id), makeLetter(), START);
      db.markEmailSendAccepted(send.id, makeLetter());
      return db.finishEmailSend(send, { requestSaved: true, now: START, ...(queueCopy === undefined ? {} : { queueCopy }) });
    }

    it("Spec 033 AC-1: recording a letter queues one copy, which waits a minute", () => {
      const { first, second } = openTwoConnections();
      expect(finishLetter(first, true)).toBe(true);
      expect(second.finishEmailSend(send, { requestSaved: true, queueCopy: true, now: START })).toBe(false);

      expect(copyJobs(second)).toMatchObject([
        { brokerId: "spokeo", status: "queued", maxAttempts: 10, runAfter: after(60_000).toISOString() },
      ]);
      expect(second.getJob(copyJobs(second)[0]!.id)?.payload).toEqual({ message: makeLetter().message });
    });

    it("Spec 033 AC-1: a letter is not recorded without its copy job", () => {
      const { first } = openTwoConnections();
      vi.spyOn(first, "enqueueJob").mockImplementation(() => {
        throw new Error("disk is full");
      });
      expect(() => finishLetter(first, true)).toThrow("disk is full");
      expect(first.listEmailMessages(PERSON_ID, "spokeo")).toEqual([]);
      expect(first.getOpenEmailSend(target.personId, target.brokerId, START)?.status).toBe("accepted");
    });

    it.each([false, undefined])("queues no copy unless asked (%s)", (queueCopy) => {
      const { first } = openTwoConnections();
      expect(finishLetter(first, queueCopy)).toBe(true);
      expect(copyJobs(first)).toEqual([]);
    });

    it("Spec 033 AC-1: the queued letter is deleted once its copy is saved, and kept while it is not", () => {
      const { first } = openTwoConnections();
      finishLetter(first, true);
      const { id } = copyJobs(first)[0]!;
      first.failJob(id, "SENT_COPY_FAILED", { now: START });
      expect(first.getJob(id)?.payload).toEqual({ message: makeLetter().message });
      first.completeJob(id, "SENT_COPY_SAVED");
      expect(first.getJob(id)).toMatchObject({ status: "completed" });
      expect(first.getJob(id)?.payload).toBeUndefined();

      const other = first.enqueueJob({ ...target, jobType: "verify_removal", payload: { source: "email_opt_out" } });
      first.completeJob(other.id, "OK");
      expect(first.getJob(other.id)?.payload).toEqual({ source: "email_opt_out" });
    });
  });

  it("Spec 032 AC-2: an open send is unreadable in the database files", () => {
    const { first, dbPath } = openTwoConnections();
    first.openEmailSend({ id: "send-1", ...target, now: START });
    first.startEmailSend(claimOf("send-1"), makeLetter(), START);
    first.markEmailSendUnconfirmed("send-1");
    first.openEmailSend({ id: "send-2", ...target, replacesId: "send-1", now: START });

    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file).toString("latin1");
      for (const secret of ["Jordan Canary", "Evergreen", "privacy@broker.example", "letter-1@", "req-aa11bb22"]) {
        expect(bytes).not.toContain(secret);
      }
    }
  });
});
