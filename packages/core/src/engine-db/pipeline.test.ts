import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrokerAdapter } from "../brokers/types.js";
import type { SearchCandidate } from "../brokers/matching.js";
import { ImapTransportError, NoSentFolderError } from "../email/imap-transport.js";
import type { BrokerEmailRequest, Household, PersonRecord } from "../people/types.js";
import { emailRequestVersion, personToPiiProfile } from "../people/person-commands.js";
import { ensureHouseholdEngineDbKey } from "./crypto.js";
import { EngineDatabase } from "./database.js";
import { DurableJobRunner } from "./job-runner.js";
import type { EmailSendLetter, EmailSendRef, OpenEmailSend } from "./types.js";
import {
  buildMinimizedRemovalProfile,
  buildPipelinePlanForPerson,
  createAutonomousJobHandlers,
  evaluateSlaAndVerificationJobs,
  requireJobPerson,
  selectRemovalChannel,
  validateBrokerConfirmationUrl,
  type AutonomousJobDeps,
  type ClaimedEmail,
} from "./pipeline.js";

const tempDirs: string[] = [];
const openDbs: EngineDatabase[] = [];

function createDb(): EngineDatabase {
  const dir = mkdtempSync(join(tmpdir(), "abrogare-pipeline-test-"));
  tempDirs.push(dir);
  const household = makeHousehold();
  const key = ensureHouseholdEngineDbKey(household);
  const db = new EngineDatabase(join(dir, "test.engine.db"), key);
  openDbs.push(db);
  return db;
}

function makePerson(): PersonRecord {
  return {
    id: "person-pipeline-01",
    firstName: "Jordan",
    lastName: "Synthetic",
    dateOfBirth: "1984-07-19",
    emails: ["jordan.synthetic@example.com"],
    phones: ["555-014-2299"],
    addresses: [
      { street: "123 Secret Vault Ave", city: "Austin", state: "TX", zip: "78701", country: "US" },
    ],
    formerNames: ["Jordan Maiden"],
    brokerRunHistory: {},
    dismissedCandidates: [],
  };
}

function makeHousehold(): Household {
  return {
    people: [makePerson()],
    relationships: [],
  };
}

function makeAdapter(overrides: Partial<BrokerAdapter>): BrokerAdapter {
  return {
    brokerId: "examplebroker",
    brokerName: "ExampleBroker",
    complianceEmail: "privacy@example.com",
    method: "form",
    searchUrl: "https://www.examplebroker.test/search",
    optOutUrl: "https://www.examplebroker.test/optout",
    requiredFields: ["firstName", "lastName", "emails"],
    searchFields: ["firstName", "lastName", "addresses"],
    searchCapability: "working",
    searchCapabilityReason: "test",
    optOutCapability: "automated",
    optOutCapabilityReason: "test",
    describeSearchRequest: () => ({
      targetUrl: "https://www.examplebroker.test/search",
      transport: "playwright",
      fieldsSent: ["firstName", "lastName"],
      valuesSent: {},
    }),
    search: async () => [],
    optOut: async () => ({
      broker: "examplebroker",
      status: "submitted",
      timestamp: new Date().toISOString(),
      evidence: {},
    }),
    ...overrides,
  };
}

const SENT_AT = "2026-12-19T12:00:00.000Z";

function makeRequest(overrides: Partial<BrokerEmailRequest> = {}): BrokerEmailRequest {
  return {
    ref: "req-11111111",
    state: "sent",
    sentAt: "2026-11-03T00:00:00.000Z",
    dueAt: "2026-12-18T00:00:00.000Z",
    refusalCount: 0,
    lastUpdatedAt: "2026-11-03T00:00:00.000Z",
    ...overrides,
  };
}

function setRequest(person: PersonRecord, brokerId: string, emailRequest: BrokerEmailRequest | undefined) {
  person.brokerRunHistory[brokerId] = {
    lastRunAt: "2026-11-03T00:00:00.000Z",
    lastStatus: "submitted",
    ...(emailRequest ? { emailRequest } : {}),
  };
}

/** Stands in for the web app: "sends" the claimed letter and records it. */
function recordAsSent(
  db: EngineDatabase,
  { send, stageUpdate }: ClaimedEmail,
  letter: { kind: EmailSendLetter["kind"]; referenceId: string; subject: string; body: string; recipient: string },
) {
  const slaDueAt = "2027-02-02T12:00:00.000Z";
  const messageId = `<${letter.referenceId}@example.com>`;
  const sent: EmailSendLetter = {
    kind: letter.kind,
    message: {
      from: "optout@example.com",
      to: letter.recipient,
      subject: letter.subject,
      text: letter.body,
      messageId,
    },
    request: makeRequest({ ref: letter.referenceId, dueAt: slaDueAt, lastUpdatedAt: SENT_AT, messageId }),
    stageUpdate: stageUpdate({ sentAt: SENT_AT, slaDueAt }),
  };
  db.startEmailSend(send, sent, new Date(SENT_AT));
  db.markEmailSendAccepted(send.id, sent);
  db.finishEmailSend(send, { requestSaved: true, now: new Date(SENT_AT) });
  return { sentAt: SENT_AT };
}

const neverSettles = async () => {
  throw new Error("No accepted letter was expected.");
};

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Spec 023: Autonomous Removal Pipeline, Channel Router, Minimal-PII & SLA Engine", () => {
  // AC-2: Smart Channel Router + Minimal-PII Disclosure Gate
  it("AC-2: routes web_opt_out first, falls back to email_opt_out, and strictly withholds unobserved vault PII", () => {
    const autoWeb = makeAdapter({ brokerId: "webauto", optOutCapability: "automated" });
    const captchaWeb = makeAdapter({ brokerId: "captcha", optOutCapability: "manual_captcha" });
    const emailOnly = makeAdapter({ brokerId: "emailonly", optOutCapability: "manual_email" });
    const manualOnly = makeAdapter({
      brokerId: "manualonly",
      optOutCapability: "manual_account",
      complianceEmail: undefined,
    });

    expect(selectRemovalChannel(autoWeb).primaryChannel).toBe("web_opt_out");
    expect(selectRemovalChannel(autoWeb).fallbackChannel).toBe("email_opt_out");

    // Captcha broker uses email when no local solver, switches to web_opt_out when solver is enabled
    expect(selectRemovalChannel(captchaWeb, { hasLocalCaptchaSolver: false }).primaryChannel).toBe(
      "email_opt_out",
    );
    expect(selectRemovalChannel(captchaWeb, { hasLocalCaptchaSolver: true }).primaryChannel).toBe(
      "web_opt_out",
    );

    expect(selectRemovalChannel(emailOnly).primaryChannel).toBe("email_opt_out");
    expect(selectRemovalChannel(manualOnly).primaryChannel).toBe("manual_guided");

    // Requirement #8: Minimal-PII disclosure MUST strip DOB, phone, street, relatives, formerNames
    const household = makeHousehold();
    const person = household.people[0]!;
    const fullProfile = personToPiiProfile(person, household);
    const observed: SearchCandidate = {
      candidateId: "cand-1",
      observedName: "Jordan Synthetic",
      observedCity: "Austin",
      observedState: "TX",
    };
    const minimized = buildMinimizedRemovalProfile(
      fullProfile,
      { requiredFields: ["firstName", "lastName", "emails", "addresses"] },
      observed,
      "alias+webauto@example.com",
    );

    expect(minimized.firstName).toBe("Jordan");
    expect(minimized.lastName).toBe("Synthetic");
    expect(minimized.emails).toEqual(["alias+webauto@example.com"]);
    expect(minimized.addresses).toEqual([
      { street: "", city: "Austin", state: "TX", zip: "", country: "US" },
    ]);
    // Unobserved secret street, ZIP, DOB, phones, relatives, formerNames are NEVER volunteered!
    expect(minimized.addresses?.[0]?.street).not.toContain("123 Secret Vault Ave");
    expect(minimized.dateOfBirth).toBeUndefined();
    expect(minimized.phones).toBeUndefined();
    expect(minimized.relatives).toBeUndefined();
    expect(minimized.formerNames).toBeUndefined();

    // Pipeline plan aggregates channel counts accurately
    const plan = buildPipelinePlanForPerson(
      person,
      [autoWeb, emailOnly, manualOnly],
      [],
      { emailAvailable: true },
    );
    expect(plan.summary).toEqual({
      totalBrokers: 3,
      webAutomatedCount: 1,
      emailFallbackCount: 1,
      manualGuidedCount: 1,
      activeMatchesTotal: 0,
    });
  });

  // AC-3: Automatic Search -> Web Opt-Out -> Email Fallback -> Re-Search Verification
  it("AC-3 & AC-5: runs search -> web_opt_out -> automatic email_opt_out fallback -> verify_removal -> verified_gone & reappeared", async () => {
    const db = createDb();
    const household = makeHousehold();
    const person = household.people[0]!;
    const adapter = makeAdapter({ brokerId: "usphonebook", optOutCapability: "automated" });

    const candidate: SearchCandidate = {
      candidateId: "https://www.examplebroker.test/jordan-synthetic/p1",
      profileUrl: "https://www.examplebroker.test/jordan-synthetic/p1",
      observedName: "Jordan Synthetic",
      observedCity: "Austin",
      observedState: "TX",
    };

    let searchResults: SearchCandidate[] = [candidate];
    const emailed: string[] = [];

    const handlers = createAutonomousJobHandlers({
      db,
      getHousehold: async () => household,
      getAdapter: (id) => (id === "usphonebook" ? adapter : undefined),
      executeSearch: async () => searchResults,
      executeWebOptOut: async () => ({
        broker: "usphonebook",
        status: "requires_manual_verification",
        timestamp: "2026-12-19T12:00:00.000Z",
        evidence: { reason: "CAPTCHA challenge blocked web form" },
      }),
      executeEmailOptOut: async (_p, _h, a, cand, claimed) => {
        emailed.push(cand.candidateId);
        return recordAsSent(db, claimed, {
          kind: "initial",
          referenceId: "REF-FALLBACK-01",
          subject: `CCPA Deletion Request [${a.brokerName}]`,
          body: `Please remove ${cand.profileUrl}`,
          recipient: a.complianceEmail!,
        });
      },
      executeEmailFollowUp: async (_p, _h, a, _kind, claimed) =>
        recordAsSent(db, claimed, {
          kind: "follow_up",
          referenceId: "REF-FU-01",
          subject: "Follow-up",
          body: "Checking status",
          recipient: a.complianceEmail!,
        }),
      settleEmailSend: neverSettles,
      approvalPolicy: () => "auto",
      now: () => new Date("2026-12-19T12:00:00.000Z"),
    });

    const runner = new DurableJobRunner(db, handlers, {
      now: () => new Date("2026-12-19T12:00:00.000Z"),
    });

    // 1. Enqueue search_broker with autoRoute -> automatically queues web_opt_out
    db.enqueueJob({
      personId: person.id,
      brokerId: "usphonebook",
      jobType: "search_broker",
      runAfter: "2026-12-19T12:00:00.000Z",
      payload: { autoRoute: true, approvalPolicy: "auto" },
    });

    await runner.runNext(); // executes search_broker -> enqueues web_opt_out
    await runner.runNext(); // executes web_opt_out -> blocked -> enqueues email_opt_out!
    await runner.runNext(); // executes email_opt_out -> sends email + schedules verify_removal

    expect(emailed).toEqual([candidate.candidateId]);
    const lcAfterEmail = db.getBrokerLifecycle(person.id, "usphonebook", new Date("2026-12-19T12:00:00.000Z"));
    expect(lcAfterEmail?.stage).toBe("awaiting_broker_response");
    expect(lcAfterEmail?.optOutChannel).toBe("email");
    const timeline = db.getBrokerTimeline(person.id, "usphonebook");
    expect(timeline.events.some((e) => e.summaryCode === "WEB_TO_EMAIL_FALLBACK")).toBe(true);
    expect(timeline.emails).toHaveLength(1);
    expect(timeline.emails[0]?.referenceId).toBe("REF-FALLBACK-01");

    // 2. AC-5: 14 days later, verify_removal sees 0 listings -> transitions to verified_gone!
    searchResults = [];
    const futureRunner = new DurableJobRunner(db, handlers, {
      now: () => new Date("2027-01-03T12:00:00.000Z"),
    });
    await futureRunner.runNext();
    const lcGone = db.getBrokerLifecycle(person.id, "usphonebook", new Date("2027-01-03T12:00:00.000Z"));
    expect(lcGone?.stage).toBe("verified_gone");

    // 3. AC-5: 45 days later, listing reappears -> transitions to reappeared and queues re-removal!
    searchResults = [candidate];
    db.enqueueJob({
      personId: person.id,
      brokerId: "usphonebook",
      jobType: "verify_removal",
      runAfter: "2027-02-20T12:00:00.000Z",
    });
    const reappearRunner = new DurableJobRunner(db, handlers, {
      now: () => new Date("2027-02-20T12:00:00.000Z"),
    });
    await reappearRunner.runNext();
    const lcReappeared = db.getBrokerLifecycle(person.id, "usphonebook", new Date("2027-02-20T12:00:00.000Z"));
    expect(lcReappeared?.stage).toBe("reappeared");
    expect(lcReappeared?.reappearedCount).toBeGreaterThanOrEqual(1);
    const queuedReoptOut = db
      .listJobs({ personId: person.id, brokerId: "usphonebook", status: "queued" })
      .filter((j) => j.jobType === "web_opt_out" || j.jobType === "email_opt_out");
    expect(queuedReoptOut.length).toBeGreaterThanOrEqual(1);
  });

  // AC-4: SSRF-Safe Confirmation Link Validation + Autonomous SLA Follow-Up & IMAP Sync
  it("AC-4: blocks hostile SSRF/phishing confirmation links and schedules Day-15 follow-up + Final Notice + IMAP sync", async () => {
    // SSRF & phishing defense matrix
    expect(
      validateBrokerConfirmationUrl(
        "https://privacy.usphonebook.com/confirm?token=abc123",
        "https://usphonebook.com/opt-out",
        "https://www.usphonebook.com/",
      ).valid,
    ).toBe(true);
    expect(
      validateBrokerConfirmationUrl(
        "https://privacyportal.onetrust.com/request/confirm/xyz",
        "https://usphonebook.com/opt-out",
      ).valid,
    ).toBe(true);
    expect(
      validateBrokerConfirmationUrl(
        "http://usphonebook.com/confirm",
        "https://usphonebook.com/opt-out",
      ).reason,
    ).toBe("CONFIRM_LINK_NON_HTTPS");
    expect(
      validateBrokerConfirmationUrl(
        "https://169.254.169.254/latest/meta-data/",
        "https://usphonebook.com/opt-out",
      ).reason,
    ).toBe("CONFIRM_LINK_PRIVATE_OR_IP_HOST");
    expect(
      validateBrokerConfirmationUrl(
        "https://localhost:8080/admin",
        "https://usphonebook.com/opt-out",
      ).reason,
    ).toBe("CONFIRM_LINK_PRIVATE_OR_IP_HOST");
    expect(
      validateBrokerConfirmationUrl(
        "https://evil-phish.example/confirm",
        "https://usphonebook.com/opt-out",
      ).reason,
    ).toBe("CONFIRM_LINK_UNTRUSTED_HOST");
    expect(
      validateBrokerConfirmationUrl(
        "https://user:pass@example.com/confirm",
        "https://example.com/opt-out",
      ).reason,
    ).toBe("CONFIRM_LINK_CREDENTIALS_FORBIDDEN");
    // Multi-level ccTLD public suffix spoofing MUST be rejected (e.g. ac.uk sibling org or bare suffix)
    expect(
      validateBrokerConfirmationUrl("https://evil.ac.uk/confirm", "https://broker.ac.uk/opt-out")
        .reason,
    ).toBe("CONFIRM_LINK_UNTRUSTED_HOST");
    expect(
      validateBrokerConfirmationUrl("https://ac.uk/confirm", "https://broker.ac.uk/opt-out").reason,
    ).toBe("CONFIRM_LINK_UNTRUSTED_HOST");
    // When SMTP is not configured (emailAvailable: false), channel router selects manual_guided while surfacing complianceEmail
    const noSmtpDecision = selectRemovalChannel(
      makeAdapter({ optOutCapability: "manual_captcha" }),
      { hasLocalCaptchaSolver: false, emailAvailable: false },
    );
    expect(noSmtpDecision.primaryChannel).toBe("manual_guided");
    expect(noSmtpDecision.complianceEmail).toBe("privacy@example.com");

    // SLA sweep scheduling (Day 16 -> follow_up_1; Day 46 overdue -> final_notice; IMAP -> imap_sync)
    const db = createDb();
    const household = makeHousehold();
    const person = household.people[0]!;

    setRequest(person, "spokeo", makeRequest({ ref: "req-22222222" }));
    setRequest(person, "whitepages", makeRequest({ ref: "req-33333333" }));
    db.transitionBrokerStage(person.id, "spokeo", {
      stage: "awaiting_broker_response",
      optOutChannel: "email",
      slaDueAt: "2027-01-20T00:00:00.000Z",
      at: "2026-12-05T00:00:00.000Z",
    });
    db.transitionBrokerStage(person.id, "whitepages", {
      stage: "awaiting_broker_response",
      optOutChannel: "email",
      slaDueAt: "2026-12-18T00:00:00.000Z", // already overdue!
      at: "2026-11-03T00:00:00.000Z",
    });

    const sweep = evaluateSlaAndVerificationJobs(db, household, {
      now: new Date("2026-12-21T12:00:00.000Z"),
      approvalPolicy: "require_approval",
      imapConfigured: true,
    });

    expect(
      sweep.enqueued.some((e) => e.brokerId === "spokeo" && e.jobType === "email_follow_up"),
    ).toBe(true);
    expect(
      sweep.enqueued.some((e) => e.brokerId === "whitepages" && e.jobType === "email_follow_up"),
    ).toBe(true);
    expect(sweep.enqueued.some((e) => e.jobType === "imap_sync")).toBe(true);

    // Default approval policy puts email_follow_up into awaiting_approval safety gate
    const pendingApproval = db.listJobs({ status: "awaiting_approval" });
    expect(pendingApproval.length).toBeGreaterThanOrEqual(2);

    // Reappeared stage clears stale nextCheckAt so SLA sweep does NOT loop verify_removal
    db.transitionBrokerStage(person.id, "reappeared_broker", {
      stage: "verified_gone",
      nextCheckAt: "2026-12-01T00:00:00.000Z",
      at: "2026-11-01T00:00:00.000Z",
    });
    db.transitionBrokerStage(person.id, "reappeared_broker", {
      stage: "reappeared",
      nextCheckAt: null,
      at: "2026-12-20T00:00:00.000Z",
    });
    const postReappearSweep = evaluateSlaAndVerificationJobs(db, household, {
      now: new Date("2026-12-22T12:00:00.000Z"),
      approvalPolicy: "require_approval",
      imapConfigured: false,
    });
    expect(
      postReappearSweep.enqueued.some(
        (e) => e.brokerId === "reappeared_broker" && e.jobType === "verify_removal",
      ),
    ).toBe(false);

    // Idempotency: re-running sweep on same day deduplicates cleanly
    const secondSweep = evaluateSlaAndVerificationJobs(db, household, {
      now: new Date("2026-12-21T12:00:00.000Z"),
      approvalPolicy: "require_approval",
      imapConfigured: true,
    });
    expect(secondSweep.enqueued.every((e) => e.deduplicated)).toBe(true);
  });

  it("AC-3/AC-4: handles web_opt_out success, imap_sync replies, SSRF-gated confirm_link, email_follow_up, and health_probe", async () => {
    const db = createDb();
    const household = makeHousehold();
    const person = household.people[0]!;
    const adapter = makeAdapter({
      brokerId: "usphonebook",
      optOutCapability: "automated",
      optOutUrl: "https://www.usphonebook.com/opt-out",
      searchUrl: "https://www.usphonebook.com/",
    });
    const candidate: SearchCandidate = {
      candidateId: "https://www.usphonebook.com/jordan-synthetic/p1",
      profileUrl: "https://www.usphonebook.com/jordan-synthetic/p1",
      observedName: "Jordan Synthetic",
      observedCity: "Austin",
      observedState: "TX",
    };

    const clickedUrls: string[] = [];
    const followUpsSent: string[] = [];

    const handlers = createAutonomousJobHandlers({
      db,
      getHousehold: async () => household,
      getAdapter: (id) => (id === "usphonebook" ? adapter : undefined),
      executeSearch: async () => [candidate],
      executeWebOptOut: async () => ({
        broker: "usphonebook",
        status: "submitted",
        timestamp: "2026-12-19T12:00:00.000Z",
        evidence: {},
      }),
      executeEmailOptOut: async (_p, _h, a, _candidate, claimed) =>
        recordAsSent(db, claimed, {
          kind: "initial",
          referenceId: "REF-1",
          subject: "Opt out",
          body: "Please remove",
          recipient: a.complianceEmail!,
        }),
      executeEmailFollowUp: async (_p, _h, a, kind, claimed) => {
        followUpsSent.push(kind);
        return recordAsSent(db, claimed, {
          kind: kind === "final_notice" ? "final_notice" : "follow_up",
          referenceId: `REF-${kind}`,
          subject: `Follow up ${kind}`,
          body: "Status check",
          recipient: a.complianceEmail!,
        });
      },
      settleEmailSend: neverSettles,
      executeImapSync: async function* () {
        yield {
          personId: person.id,
          brokerId: "usphonebook",
          referenceId: "REF-1",
          subject: "Confirm your removal request",
          body: "Click https://privacy.usphonebook.com/confirm?tok=good",
          sender: "privacy@example.com",
          classification: "click_link",
          confirmationUrl: "https://privacy.usphonebook.com/confirm?tok=good",
        };
      },
      executeConfirmLink: async (_person, url) => {
        clickedUrls.push(url);
        return { ok: true, httpStatus: 200, summaryCode: "CONFIRM_LINK_VERIFIED" };
      },
      executeHealthProbe: async () => ({ ok: true, statusCode: 200 }),
      approvalPolicy: () => "auto",
      now: () => new Date("2026-12-19T12:00:00.000Z"),
    });

    const runner = new DurableJobRunner(db, handlers, {
      now: () => new Date("2026-12-19T12:00:00.000Z"),
    });

    // 1. search -> web_opt_out (submitted) -> schedules verify_removal
    db.enqueueJob({
      personId: person.id,
      brokerId: "usphonebook",
      jobType: "search_broker",
      runAfter: "2026-12-19T12:00:00.000Z",
      payload: { autoRoute: true, approvalPolicy: "auto" },
    });
    await runner.runNext(); // search_broker
    await runner.runNext(); // web_opt_out submitted
    expect(db.getBrokerLifecycle(person.id, "usphonebook", new Date("2026-12-19T12:00:00.000Z"))?.stage).toBe(
      "awaiting_broker_response",
    );

    // 2. imap_sync finds click_link -> queues confirm_link -> executes safely
    db.enqueueJob({
      personId: person.id,
      brokerId: "system_imap",
      jobType: "imap_sync",
      priority: 5,
      runAfter: "2026-12-19T12:00:00.000Z",
    });
    await runner.runNext(); // imap_sync
    await runner.runNext(); // confirm_link
    expect(clickedUrls).toEqual(["https://privacy.usphonebook.com/confirm?tok=good"]);

    // 3. Hostile SSRF confirm_link queued directly is STILL blocked at execution time
    db.enqueueJob({
      personId: person.id,
      brokerId: "usphonebook",
      jobType: "confirm_link",
      priority: 1,
      runAfter: "2026-12-19T12:00:00.000Z",
      payload: { confirmationUrl: "https://169.254.169.254/latest/meta-data" },
    });
    await runner.runNext();
    expect(clickedUrls).toHaveLength(1); // never executed!

    // 4. email_follow_up (final_notice -> escalated) + health_probe
    const request = makeRequest();
    setRequest(person, "usphonebook", request);
    db.enqueueJob({
      personId: person.id,
      brokerId: "usphonebook",
      jobType: "email_follow_up",
      priority: 2,
      runAfter: "2026-12-19T12:00:00.000Z",
      payload: { kind: "final_notice", requestVersion: emailRequestVersion(request) },
    });
    db.enqueueJob({
      personId: person.id,
      brokerId: "usphonebook",
      jobType: "health_probe",
      priority: 3,
      runAfter: "2026-12-19T12:00:00.000Z",
    });
    await runner.runNext(); // email_follow_up
    await runner.runNext(); // health_probe
    expect(followUpsSent).toEqual(["final_notice"]);
    expect(db.getBrokerLifecycle(person.id, "usphonebook", new Date("2026-12-19T12:00:00.000Z"))?.stage).toBe(
      "escalated",
    );
  });
});

describe("Spec 032: the worker sends each letter once", () => {
  const NOW = new Date(SENT_AT);
  const BROKER = "usphonebook";
  const after = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
  const claimedNow = (send: EmailSendRef) => ({ ...send, claimedAt: NOW.toISOString() });

  function setup(overrides: Partial<AutonomousJobDeps> = {}) {
    const db = createDb();
    const household = makeHousehold();
    const person = household.people[0]!;
    const target = { personId: person.id, brokerId: BROKER };
    const adapter = makeAdapter({ brokerId: BROKER });
    const candidate: SearchCandidate = {
      candidateId: "listing-1",
      profileUrl: "https://www.examplebroker.test/p1",
      observedName: "Jordan Synthetic",
    };
    db.recordSearchListings(person.id, BROKER, [{ candidate, score: 0.9, matchedFields: ["name"], signals: [] }], {
      observedAt: SENT_AT,
    });
    const emailed: string[] = [];
    let clock = NOW;
    const handlers = createAutonomousJobHandlers({
      db,
      getHousehold: async () => household,
      getAdapter: () => adapter,
      executeSearch: async () => [],
      executeWebOptOut: async () => ({ broker: BROKER, status: "submitted", timestamp: SENT_AT, evidence: {} }),
      executeEmailOptOut: async (_p, _h, a, _candidate, claimed) => {
        emailed.push("initial");
        return recordAsSent(db, claimed, {
          kind: "initial",
          referenceId: "req-44444444",
          subject: "Deletion Request",
          body: "Please remove",
          recipient: a.complianceEmail!,
        });
      },
      executeEmailFollowUp: async (_p, _h, a, kind, claimed) => {
        emailed.push(kind);
        return recordAsSent(db, claimed, {
          kind: kind === "final_notice" ? "final_notice" : "follow_up",
          referenceId: "req-11111111",
          subject: "Follow-up",
          body: "Status check",
          recipient: a.complianceEmail!,
        });
      },
      settleEmailSend: neverSettles,
      approvalPolicy: () => "auto",
      now: () => clock,
      ...overrides,
    });
    const runner = new DurableJobRunner(db, handlers, { now: () => clock });
    return {
      db,
      household,
      person,
      target,
      emailed,
      queue: (jobType: "email_opt_out" | "email_follow_up", payload?: Record<string, unknown>) =>
        db.enqueueJob({ ...target, jobType, runAfter: SENT_AT, ...(payload ? { payload } : {}) }).id,
      run: async (at: Date = NOW) => {
        clock = at;
        await runner.runNext();
      },
      job: (id: string) => db.listJobs({ personId: person.id }).find((job) => job.id === id),
      openSend: (at: Date = NOW) => db.getOpenEmailSend(person.id, BROKER, at),
    };
  }

  const letter = (stage: "awaiting_broker_response" = "awaiting_broker_response"): EmailSendLetter => ({
    kind: "initial",
    message: {
      from: "optout@example.com",
      to: "privacy@example.com",
      subject: "Deletion Request",
      text: "Please remove",
      messageId: "<earlier@example.com>",
    },
    request: makeRequest({ ref: "req-55555555", lastUpdatedAt: SENT_AT, messageId: "<earlier@example.com>" }),
    stageUpdate: { stage, optOutChannel: "email", at: SENT_AT },
  });

  it("Spec 032 AC-2: claims the letter before it reads the vault", async () => {
    let claimedAtLoad: OpenEmailSend | undefined;
    const household = makeHousehold();
    const worker = setup({
      getHousehold: async () => {
        claimedAtLoad = worker.openSend();
        return household;
      },
    });
    const id = worker.queue("email_opt_out");
    await worker.run();
    expect(claimedAtLoad).toMatchObject({ id, status: "claimed" });
    expect(worker.emailed).toEqual(["initial"]);
    expect(worker.openSend()).toBeUndefined();
  });

  it.each([
    { during: "nothing else changed", requestSaved: true },
    { during: "the request changed during that send", requestSaved: false },
  ])("Spec 032 AC-2: waits for another sender, and then finds nothing left to send if $during", async ({ requestSaved }) => {
    const worker = setup();
    const manual = { id: "manual-1", ...worker.target };
    worker.db.openEmailSend({ ...manual, now: NOW });
    const id = worker.queue("email_opt_out");
    await worker.run();
    expect(worker.job(id)).toMatchObject({ status: "queued", lastErrorCode: "SEND_IN_PROGRESS" });
    expect(worker.openSend()?.id).toBe("manual-1");

    worker.db.startEmailSend(claimedNow(manual), letter(), NOW);
    worker.db.markEmailSendAccepted(manual.id, letter());
    worker.db.finishEmailSend(manual, { requestSaved, now: NOW });
    await worker.run(after(6));
    expect(worker.job(id)).toMatchObject({ status: "failed", lastErrorCode: "NO_CONFIRMED_LISTING" });
    expect(worker.emailed).toEqual([]);
    // The failed job must not keep the broker blocked.
    expect(worker.openSend(after(6))).toBeUndefined();
  });

  it("Spec 032 AC-2: a job whose claim ran out sends nothing and tries again later", async () => {
    const worker = setup({
      executeEmailOptOut: async (_person, _household, _adapter, _listing, { send }) => {
        // The computer slept while the letter was being prepared.
        worker.db.startEmailSend(send, letter(), after(6));
        return { sentAt: SENT_AT };
      },
    });
    const id = worker.queue("email_opt_out");
    await worker.run();
    expect(worker.job(id)).toMatchObject({ status: "queued", lastErrorCode: "SEND_CLAIM_EXPIRED" });
    expect(worker.openSend()).toBeUndefined();
  });

  it("Spec 032 AC-2: a letter to another broker or for another member does not make it wait", async () => {
    const worker = setup();
    worker.db.openEmailSend({ id: "other-1", personId: worker.person.id, brokerId: "spokeo", now: NOW });
    worker.db.openEmailSend({ id: "other-2", personId: "person-pipeline-02", brokerId: BROKER, now: NOW });
    worker.queue("email_opt_out");
    await worker.run();
    expect(worker.emailed).toEqual(["initial"]);
  });

  it("Spec 032 AC-7: a job never repeats a letter that may have been sent", async () => {
    const worker = setup();
    const id = worker.queue("email_opt_out");
    worker.db.openEmailSend({ id, ...worker.target, now: NOW });
    worker.db.startEmailSend(claimedNow({ id, ...worker.target }), letter(), NOW);
    // Its process stopped before the mail server answered.
    await worker.run(after(6));
    expect(worker.job(id)).toMatchObject({ status: "failed", lastErrorCode: "SEND_UNCONFIRMED" });
    expect(worker.emailed).toEqual([]);
    expect(worker.openSend(after(6))).toMatchObject({ id, status: "unconfirmed" });
  });

  it.each(["marked another letter as sent", "sent another letter"])(
    "Spec 032 AC-7: a job does not repeat its unconfirmed letter after the user %s",
    async (action) => {
      const worker = setup();
      const id = worker.queue("email_opt_out");
      const send = { id, ...worker.target };
      worker.db.openEmailSend({ ...send, now: NOW });
      worker.db.startEmailSend(claimedNow(send), letter(), NOW);
      // Its process stopped before the mail server answered, and both actions clear the warning.
      if (action === "sent another letter") {
        const other = { id: "manual-1", ...worker.target };
        const notice: EmailSendLetter = { ...letter(), kind: "final_notice" };
        worker.db.openEmailSend({ ...other, replacesId: id, now: after(6) });
        worker.db.startEmailSend({ ...other, claimedAt: after(6).toISOString() }, notice, after(6));
        worker.db.markEmailSendAccepted(other.id, notice);
        worker.db.finishEmailSend(other, { requestSaved: true, now: after(6) });
      } else {
        expect(worker.db.dismissEmailSend(send, after(6))).toBe(true);
      }

      await worker.run(after(6));
      expect(worker.emailed).toEqual([]);
      expect(worker.job(id)?.status).toBe("cancelled");

      // The first run was only paused, and now reports an error that would normally be retried.
      worker.db.failJob(id, "SENT_LETTER_NOT_SAVED", { retryable: true, now: after(7) });
      await worker.run(after(24 * 60));
      expect(worker.emailed).toEqual([]);
      expect(worker.job(id)?.status).toBe("cancelled");
    },
  );

  it.each(["failed", "cancelled"])(
    "Spec 032 AC-7: Retry on a %s job does not repeat its unconfirmed letter after the user cleared the warning",
    async (status) => {
      const worker = setup();
      const id = worker.queue("email_opt_out");
      const send = { id, ...worker.target };
      worker.db.openEmailSend({ ...send, now: NOW });
      worker.db.startEmailSend(claimedNow(send), letter(), NOW);
      await worker.run(after(6));
      if (status === "cancelled") worker.db.cancelJob(id, after(6).toISOString());
      expect(worker.job(id)).toMatchObject({ status, lastErrorCode: "SEND_UNCONFIRMED" });
      expect(worker.db.dismissEmailSend(send, after(6))).toBe(true);

      expect(worker.db.retryJob(id, after(7).toISOString())).toBe(false);
      await worker.run(after(7));
      expect(worker.emailed).toEqual([]);
      expect(worker.job(id)).toMatchObject({ status: "cancelled", lastErrorCode: "SEND_SUPERSEDED" });
    },
  );

  it("Spec 032 AC-7: a restarted job saves its accepted letter instead of sending it again", async () => {
    const settled: string[] = [];
    const worker = setup({
      settleEmailSend: async (send) => {
        settled.push(send.id);
        worker.db.finishEmailSend(send, { requestSaved: true, now: NOW });
      },
    });
    const id = worker.queue("email_opt_out");
    worker.db.openEmailSend({ id, ...worker.target, now: NOW });
    worker.db.startEmailSend(claimedNow({ id, ...worker.target }), letter(), NOW);
    worker.db.markEmailSendAccepted(id, letter());

    await worker.run();
    expect(worker.job(id)).toMatchObject({ status: "completed", resultSummaryCode: "EMAIL_ALREADY_SENT" });
    expect(settled).toEqual([id]);
    expect(worker.emailed).toEqual([]);
    // The check for whether the listing is gone is still planned.
    expect(worker.db.listJobs({ personId: worker.person.id, status: "queued" }).map((job) => job.jobType)).toEqual([
      "verify_removal",
    ]);
  });

  describe("a job that finds an unconfirmed letter", () => {
    /** `search` stands for the search in the Sent folder. */
    function setupUnconfirmed(search: (db: EngineDatabase, send: OpenEmailSend) => boolean) {
      const searched: string[] = [];
      const worker = setup({
        hasMailbox: () => true,
        recordIfInSentFolder: async (send) => {
          searched.push(send.id);
          return search(worker.db, send);
        },
      });
      const leaveUnconfirmed = (id: string) => {
        worker.db.openEmailSend({ id, ...worker.target, now: NOW });
        worker.db.startEmailSend(claimedNow({ id, ...worker.target }), letter(), NOW);
        worker.db.markEmailSendUnconfirmed(id);
      };
      return { ...worker, searched, leaveUnconfirmed };
    }
    const record = (db: EngineDatabase, send: OpenEmailSend) =>
      db.finishEmailSend(send, { requestSaved: true, now: NOW });

    it("Spec 033 AC-4: does not repeat its own letter if that is in Sent", async () => {
      const worker = setupUnconfirmed(record);
      const id = worker.queue("email_opt_out");
      worker.leaveUnconfirmed(id);
      await worker.run();
      expect(worker.searched).toEqual([id]);
      expect(worker.job(id)).toMatchObject({ status: "completed", resultSummaryCode: "EMAIL_ALREADY_SENT" });
      expect(worker.emailed).toEqual([]);
    });

    it("Spec 033 AC-4: sends nothing if the letter is not found", async () => {
      const worker = setupUnconfirmed(() => false);
      const id = worker.queue("email_opt_out");
      worker.leaveUnconfirmed("by-the-user");
      await worker.run();
      expect(worker.searched).toEqual(["by-the-user"]);
      expect(worker.job(id)).toMatchObject({ status: "failed", lastErrorCode: "SEND_UNCONFIRMED" });
      expect(worker.openSend()).toMatchObject({ id: "by-the-user", status: "unconfirmed" });
      expect(worker.emailed).toEqual([]);
    });

    it("Spec 033 AC-4: a job for one listing sends nothing for another once its own letter is found", async () => {
      const worker = setupUnconfirmed(record);
      worker.leaveUnconfirmed("by-the-user");
      const listing = (candidateId: string) => ({
        candidate: {
          candidateId,
          profileUrl: `https://www.examplebroker.test/${candidateId}`,
          observedName: "Jordan Synthetic",
        },
        score: 0.9,
        matchedFields: ["name" as const],
        signals: [],
      });
      worker.db.recordSearchListings(worker.person.id, BROKER, [listing("listing-1"), listing("listing-2")], {
        observedAt: SENT_AT,
      });
      const id = worker.queue("email_opt_out", { candidateId: "listing-1" });
      await worker.run();

      expect(worker.emailed).toEqual([]);
      expect(worker.job(id)).toMatchObject({ status: "failed", lastErrorCode: "NO_CONFIRMED_LISTING" });
      const active = worker.db.listObservedListings(worker.person.id, BROKER, { status: "active" });
      expect(active.map((entry) => entry.candidateId)).toEqual(["listing-2"]);
    });

    it("Spec 033 AC-4: a job that gave up ends once its letter is found, and its check is planned", async () => {
      const worker = setupUnconfirmed(() => false);
      const id = worker.queue("email_opt_out");
      worker.leaveUnconfirmed(id);
      await worker.run();
      while (worker.job(id)?.status === "queued") await worker.run(new Date(worker.job(id)!.runAfter));
      expect(worker.job(id)).toMatchObject({ status: "failed", lastErrorCode: "SEND_UNCONFIRMED" });

      // A later reply check finds the letter.
      expect(record(worker.db, worker.openSend()!)).toBe(true);
      await worker.run(after(1));
      expect(worker.job(id)).toMatchObject({ status: "completed", resultSummaryCode: "EMAIL_ALREADY_SENT" });
      expect(worker.db.listJobs({ personId: worker.person.id, status: "queued" }).map((job) => job.jobType)).toEqual([
        "verify_removal",
      ]);
      expect(worker.emailed).toEqual([]);
    });

    it("Spec 033 AC-4: a job that the user cancelled stays cancelled when its letter is found", async () => {
      const worker = setupUnconfirmed(() => false);
      const id = worker.queue("email_opt_out");
      worker.leaveUnconfirmed(id);
      await worker.run();
      expect(worker.db.cancelJob(id, SENT_AT)).toBe(true);

      expect(record(worker.db, worker.openSend()!)).toBe(true);
      await worker.run(after(1));
      expect(worker.job(id)?.status).toBe("cancelled");
      expect(worker.emailed).toEqual([]);
    });

    it("Spec 033 AC-4: looks again later for its own letter, and ends once that is in Sent", async () => {
      let isInSent = false;
      const worker = setupUnconfirmed((db, send) => isInSent && record(db, send));
      const id = worker.queue("email_opt_out");
      worker.leaveUnconfirmed(id);
      await worker.run();
      expect(worker.job(id)).toMatchObject({ status: "queued", lastErrorCode: "SEND_UNCONFIRMED" });

      isInSent = true;
      await worker.run(new Date(worker.job(id)!.runAfter));
      expect(worker.searched).toEqual([id, id]);
      expect(worker.job(id)).toMatchObject({ status: "completed", resultSummaryCode: "EMAIL_ALREADY_SENT" });
      expect(worker.emailed).toEqual([]);
    });

    it("Spec 033 AC-4: sends nothing if the user clears the warning before the next look", async () => {
      const worker = setupUnconfirmed(() => false);
      const id = worker.queue("email_opt_out");
      worker.leaveUnconfirmed(id);
      await worker.run();
      const nextLook = new Date(worker.job(id)!.runAfter);
      expect(worker.job(id)?.status).toBe("queued");

      expect(worker.db.dismissEmailSend(worker.openSend()!, NOW)).toBe(true);
      await worker.run(nextLook);
      expect(worker.job(id)?.status).toBe("cancelled");
      expect(worker.emailed).toEqual([]);
    });

    it("Spec 033 AC-4: sends nothing if the user clears the warning during the search", async () => {
      const worker = setupUnconfirmed((db, send) => {
        expect(db.dismissEmailSend(send, NOW)).toBe(true);
        return false;
      });
      const id = worker.queue("email_opt_out");
      worker.leaveUnconfirmed(id);
      await worker.run();
      expect(worker.emailed).toEqual([]);
      expect(worker.job(id)).toMatchObject({ status: "cancelled" });
    });
  });

  describe("the copy for the Sent folder", () => {
    const { message } = letter();

    function setupCopy(saveSentCopy?: AutonomousJobDeps["saveSentCopy"]) {
      const worker = setup(saveSentCopy ? { saveSentCopy } : {});
      const { id } = worker.db.enqueueJob({
        ...worker.target,
        jobType: "save_sent_copy",
        maxAttempts: 10,
        runAfter: SENT_AT,
        payload: { message },
      });
      return { ...worker, id };
    }

    it.each([
      { result: "saved", code: "SENT_COPY_SAVED" },
      { result: "already_there", code: "SENT_COPY_ALREADY_THERE" },
      { result: "no_mailbox", code: "IMAP_NOT_CONFIGURED" },
    ] as const)("Spec 033 AC-1: a copy job hands over the stored letter and ends as $code", async ({ result, code }) => {
      const copied: unknown[] = [];
      const worker = setupCopy(async (copy) => {
        copied.push(copy);
        return result;
      });
      await worker.run();
      expect(copied).toEqual([message]);
      expect(worker.job(worker.id)).toMatchObject({ status: "completed", resultSummaryCode: code });
      expect(worker.db.getJob(worker.id)?.payload).toBeUndefined();
      expect(worker.emailed).toEqual([]);
    });

    it("Spec 033 AC-3: a failed copy is tried 10 times over about 3 days, and again by hand", async () => {
      let attempts = 0;
      let isMailboxFull = true;
      const worker = setupCopy(async () => {
        attempts += 1;
        if (isMailboxFull) throw new ImapTransportError("IMAP APPEND failed on imap.example.com.");
        return "saved";
      });
      await worker.run();
      expect(worker.job(worker.id)).toMatchObject({ status: "queued", lastErrorCode: "SENT_COPY_FAILED" });

      let at = NOW;
      while (worker.job(worker.id)?.status === "queued") {
        at = new Date(worker.job(worker.id)!.runAfter);
        await worker.run(at);
      }
      expect(attempts).toBe(10);
      expect((at.getTime() - NOW.getTime()) / 86_400_000).toBeCloseTo(3, 0);
      expect(worker.job(worker.id)).toMatchObject({ status: "failed", lastErrorCode: "SENT_COPY_FAILED" });

      isMailboxFull = false;
      expect(worker.db.retryJob(worker.id, at.toISOString())).toBe(true);
      await worker.run(at);
      expect(worker.job(worker.id)).toMatchObject({ status: "completed", resultSummaryCode: "SENT_COPY_SAVED" });
      expect(worker.emailed).toEqual([]);
    });

    it("Spec 033 AC-5: a copy job stops at once if the Sent folder is unclear", async () => {
      const worker = setupCopy(async () => {
        throw new NoSentFolderError();
      });
      await worker.run();
      expect(worker.job(worker.id)).toMatchObject({ status: "failed", lastErrorCode: "NO_SENT_FOLDER" });
      expect(worker.db.getJob(worker.id)?.payload).toEqual({ message });
    });
  });

  it.each([
    ["resolved", makeRequest({ state: "done_claimed", lastUpdatedAt: SENT_AT })],
    ["replaced", makeRequest({ ref: "req-66666666" })],
    ["answered", makeRequest({ state: "needs_info", lastUpdatedAt: SENT_AT })],
    ["removed", undefined],
  ] as Array<[string, BrokerEmailRequest | undefined]>)(
    "Spec 032 AC-5: drops a queued follow-up whose request was %s",
    async (_change, changed) => {
      const worker = setup();
      setRequest(worker.person, BROKER, makeRequest());
      const id = worker.queue("email_follow_up", {
        kind: "final_notice",
        requestVersion: emailRequestVersion(makeRequest()),
      });
      setRequest(worker.person, BROKER, changed);
      await worker.run();
      expect(worker.job(id)).toMatchObject({ status: "completed", resultSummaryCode: "FOLLOW_UP_OUTDATED" });
      expect(worker.emailed).toEqual([]);
      expect(worker.openSend()).toBeUndefined();
    },
  );

  it.each([
    {
      result: "fails visibly if its request is still open",
      request: makeRequest(),
      job: { status: "failed", lastErrorCode: "FOLLOW_UP_UNVERIFIED", attempts: 1 },
    },
    {
      result: "is dropped if its request is resolved",
      request: makeRequest({ state: "done_claimed" }),
      job: { status: "completed", resultSummaryCode: "FOLLOW_UP_OUTDATED" },
    },
  ])("Spec 032 AC-5: a follow-up from an older version sends nothing and $result", async ({ request, job }) => {
    const worker = setup();
    setRequest(worker.person, BROKER, request);
    const id = worker.queue("email_follow_up", { kind: "final_notice" });
    await worker.run();
    expect(worker.job(id)).toMatchObject(job);
    expect(worker.emailed).toEqual([]);
    // It must not keep the broker blocked.
    expect(worker.openSend()).toBeUndefined();
  });

  describe("sweep", () => {
    const sweepAt = new Date("2026-12-21T12:00:00.000Z");
    function setupSweep(slaDueAt: string, request: BrokerEmailRequest | undefined) {
      const worker = setup();
      setRequest(worker.person, BROKER, request);
      worker.db.transitionBrokerStage(worker.person.id, BROKER, {
        stage: "awaiting_broker_response",
        optOutChannel: "email",
        slaDueAt,
        at: "2026-12-05T00:00:00.000Z",
      });
      const followUps = () =>
        evaluateSlaAndVerificationJobs(worker.db, worker.household, { now: sweepAt, approvalPolicy: "auto" }).enqueued.filter(
          (job) => job.jobType === "email_follow_up",
        );
      return { ...worker, followUps };
    }
    const OVERDUE = "2026-12-18T00:00:00.000Z";
    const NOT_DUE = "2027-01-20T00:00:00.000Z";

    it.each([
      ["final_notice", OVERDUE],
      ["follow_up_1", NOT_DUE],
    ])("Spec 032 AC-5: a queued %s is sent only for the request it was queued for", async (kind, slaDueAt) => {
      const unchanged = setupSweep(slaDueAt, makeRequest());
      expect(unchanged.followUps()).toHaveLength(1);
      await unchanged.run(sweepAt);
      expect(unchanged.emailed).toEqual([kind]);

      const replaced = setupSweep(slaDueAt, makeRequest());
      const [outdated] = replaced.followUps();
      setRequest(replaced.person, BROKER, makeRequest({ ref: "req-66666666" }));
      // The new request gets its own job, although the outdated one is still waiting.
      expect(replaced.followUps()).toMatchObject([{ deduplicated: false }]);
      await replaced.run(sweepAt);
      await replaced.run(sweepAt);
      expect(replaced.job(outdated!.jobId)?.resultSummaryCode).toBe("FOLLOW_UP_OUTDATED");
      expect(replaced.emailed).toEqual([kind]);
    });

    // The request never changes here, because a send does not always update its date.
    it.each([
      { kind: "final_notice", slaDueAt: OVERDUE, first: "old job" },
      { kind: "final_notice", slaDueAt: OVERDUE, first: "sweep" },
      { kind: "follow_up_1", slaDueAt: NOT_DUE, first: "old job" },
      { kind: "follow_up_1", slaDueAt: NOT_DUE, first: "sweep" },
    ])(
      "Spec 032 AC-5: only the sweep sends a $kind that an older version also queued ($first first)",
      async ({ kind, slaDueAt, first }) => {
        const worker = setupSweep(slaDueAt, makeRequest());
        const old = worker.queue("email_follow_up", { kind });
        if (first === "old job") {
          await worker.run(sweepAt);
          expect(worker.job(old)?.status).toBe("failed");
          expect(worker.emailed).toEqual([]);
        }
        const [fromSweep] = worker.followUps();
        expect(fromSweep).toMatchObject({ deduplicated: false });
        await worker.run(sweepAt);
        expect(worker.job(fromSweep!.jobId)?.status).toBe("completed");
        expect(worker.emailed).toEqual([kind]);

        if (first === "old job") worker.db.retryJob(old, sweepAt.toISOString());
        await worker.run(sweepAt);
        expect(worker.job(old)).toMatchObject({ status: "failed", lastErrorCode: "FOLLOW_UP_UNVERIFIED" });
        expect(worker.emailed).toEqual([kind]);
      },
    );

    it.each([
      ["was resolved", makeRequest({ state: "done_claimed" })],
      ["was never on record", makeRequest({ state: "no_record" })],
      ["does not exist", undefined],
    ] as Array<[string, BrokerEmailRequest | undefined]>)(
      "Spec 032 AC-5: queues no follow-up if the request %s",
      (_reason, request) => {
        expect(setupSweep(OVERDUE, request).followUps()).toEqual([]);
        expect(setupSweep(NOT_DUE, request).followUps()).toEqual([]);
      },
    );

    it.each([
      { next: "is not repeated for the same deadline", slaDueAt: OVERDUE, ref: "req-11111111", queued: 0 },
      { next: "can follow a later deadline", slaDueAt: "2026-12-20T00:00:00.000Z", ref: "req-11111111", queued: 1 },
      { next: "can be sent for a new request", slaDueAt: OVERDUE, ref: "req-66666666", queued: 1 },
    ])("Spec 032 AC-6: after a reply during a final notice, another notice $next", ({ slaDueAt, ref, queued }) => {
      // The reply was kept, so the request changed and the stage did not move to escalated.
      const worker = setupSweep(slaDueAt, makeRequest({ ref, state: "needs_info", lastUpdatedAt: SENT_AT }));
      const notice: EmailSendLetter = {
        ...letter(),
        kind: "final_notice",
        request: makeRequest({ state: "final_notice_sent", lastUpdatedAt: SENT_AT }),
      };
      const send = { id: "notice-1", ...worker.target };
      worker.db.openEmailSend({ ...send, now: NOW });
      worker.db.startEmailSend(claimedNow(send), notice, NOW);
      worker.db.markEmailSendAccepted(send.id, notice);
      worker.db.finishEmailSend(send, { requestSaved: false, now: NOW });

      expect(worker.followUps()).toHaveLength(queued);
    });

    it.each([
      { kind: "final_notice" as const, slaDueAt: OVERDUE },
      { kind: "follow_up" as const, slaDueAt: NOT_DUE },
    ])("Spec 032 AC-6: a $kind that was sent is not repeated after many replies", ({ kind, slaDueAt }) => {
      const worker = setupSweep(slaDueAt, makeRequest({ state: "needs_info", lastUpdatedAt: SENT_AT }));
      worker.db.recordEmailMessage({
        ...worker.target,
        direction: "outbound",
        kind,
        referenceId: "req-11111111",
        createdAt: SENT_AT,
      });
      // More than the 500 messages that one read of the timeline can return.
      for (let i = 0; i < 501; i += 1) {
        worker.db.recordEmailMessage({
          ...worker.target,
          direction: "inbound",
          kind: "reply",
          referenceId: "req-11111111",
          createdAt: new Date(Date.parse("2026-12-20T00:00:00.000Z") + i * 1000).toISOString(),
        });
      }
      expect(worker.followUps()).toEqual([]);
    });

    it.each([
      { kind: "final_notice" as const, state: "final_notice_sent" as const, slaDueAt: OVERDUE },
      { kind: "follow_up" as const, state: "sent" as const, slaDueAt: NOT_DUE },
    ])("Spec 032 AC-7: a $kind is not repeated if the sweep ran while it was being saved", async ({ kind, state, slaDueAt }) => {
      const worker = setupSweep(slaDueAt, makeRequest());
      const saved = makeRequest({ state, messageId: "<sent@example.com>", lastUpdatedAt: SENT_AT });
      const sent: EmailSendLetter = { ...letter(), kind, request: saved };
      const send = { id: "send-1", ...worker.target };
      worker.db.openEmailSend({ ...send, now: NOW });
      worker.db.startEmailSend(claimedNow(send), sent, NOW);
      worker.db.markEmailSendAccepted(send.id, sent);
      // The vault is saved first, so for a moment the changed request seems to have had no letter.
      setRequest(worker.person, BROKER, saved);
      const [repeated] = worker.followUps();
      worker.db.finishEmailSend(send, { requestSaved: true, now: NOW });

      await worker.run(sweepAt);
      await worker.run(sweepAt);
      expect(worker.job(repeated!.jobId)?.resultSummaryCode).toBe("FOLLOW_UP_OUTDATED");
      expect(worker.emailed).toEqual([]);
    });

    it("Spec 032 AC-5: a follow-up that the user queued is sent even after an earlier reminder", async () => {
      const worker = setupSweep(NOT_DUE, makeRequest());
      worker.db.recordEmailMessage({
        ...worker.target,
        direction: "outbound",
        kind: "follow_up",
        referenceId: makeRequest().ref,
        createdAt: SENT_AT,
        subject: "Follow-up",
        body: "Status check",
      });
      const requestVersion = emailRequestVersion(makeRequest());
      worker.queue("email_follow_up", { kind: "follow_up_1", requestVersion });
      await worker.run(sweepAt);
      expect(worker.emailed).toEqual(["follow_up_1"]);
    });

    it("Spec 032 AC-5: a reminder for an old request does not replace the one for the new request", () => {
      const worker = setupSweep(NOT_DUE, makeRequest({ ref: "req-66666666" }));
      const reminder = (referenceId: string) =>
        worker.db.recordEmailMessage({
          ...worker.target,
          direction: "outbound",
          kind: "follow_up",
          referenceId,
          subject: "Follow-up",
          body: "Status check",
          recipient: "privacy@example.com",
          createdAt: SENT_AT,
        });
      reminder("req-11111111");
      expect(worker.followUps()).toHaveLength(1);
      reminder("req-66666666");
      expect(worker.followUps()).toEqual([]);
    });
  });
});

describe("Spec 036: excluded brokers", () => {
  const PERSON = "person-pipeline-01";
  const BROKER = "examplebroker";
  const excludingHousehold = (): Household => ({
    ...makeHousehold(),
    excludedBrokers: [{ brokerId: BROKER, excludedAt: SENT_AT }],
  });

  it.each([
    "search_broker",
    "web_opt_out",
    "email_opt_out",
    "email_follow_up",
    "confirm_link",
    "verify_removal",
    "health_probe",
  ] as const)("Spec 036 AC-4: %s does not contact an excluded broker", async (jobType) => {
    const db = createDb();
    const contact = vi.fn(async () => {
      throw new Error("The broker was contacted.");
    });
    const now = () => new Date(SENT_AT);
    const handlers = createAutonomousJobHandlers({
      db,
      getHousehold: async () => excludingHousehold(),
      getAdapter: () => makeAdapter({}),
      executeSearch: contact,
      executeWebOptOut: contact,
      executeEmailOptOut: contact,
      executeEmailFollowUp: contact,
      executeConfirmLink: contact,
      executeHealthProbe: contact,
      settleEmailSend: neverSettles,
      now,
    });
    const { id } = db.enqueueJob({
      personId: PERSON,
      brokerId: BROKER,
      jobType,
      runAfter: SENT_AT,
      payload: { confirmationUrl: "https://www.examplebroker.test/confirm/1" },
    });
    await new DurableJobRunner(db, handlers, { now }).runNext();

    expect(contact).not.toHaveBeenCalled();
    expect(db.listJobs({ brokerId: BROKER }).find((job) => job.id === id)).toMatchObject({
      status: "failed",
      lastErrorCode: "BROKER_EXCLUDED",
    });
  });

  it.each(["search_broker", "verify_removal"] as const)(
    "Spec 036 AC-2: %s can be retried if the vault cannot be read",
    async (jobType) => {
      const db = createDb();
      const now = () => new Date(SENT_AT);
      db.transitionBrokerStage(PERSON, BROKER, { stage: "awaiting_broker_response", at: SENT_AT });
      const handlers = createAutonomousJobHandlers({
        db,
        getHousehold: async () => Promise.reject(new Error("The vault file is busy.")),
        getAdapter: () => makeAdapter({}),
        executeSearch: neverSettles,
        executeWebOptOut: neverSettles,
        executeEmailOptOut: neverSettles,
        executeEmailFollowUp: neverSettles,
        settleEmailSend: neverSettles,
        now,
      });
      db.enqueueJob({ personId: PERSON, brokerId: BROKER, jobType, runAfter: SENT_AT });
      await new DurableJobRunner(db, handlers, { now }).runNext();
      expect(db.listJobs({ brokerId: BROKER })).toMatchObject([
        { status: "queued", lastErrorCode: "SEARCH_INCONCLUSIVE" },
      ]);
      expect(db.getBrokerLifecycle(PERSON, BROKER, now())?.stage).toBe("awaiting_broker_response");
    },
  );

  it.each([
    ["goes back to its stage", undefined],
    ["keeps a stage that was recorded meanwhile", "awaiting_broker_response"],
  ] as const)("Spec 036 AC-4: a broker that is excluded while the browser opens gets no letter instead, and %s", async (_name, newerStage) => {
    const db = createDb();
    let time = SENT_AT;
    const now = () => new Date(time);
    const handlers = createAutonomousJobHandlers({
      db,
      getHousehold: async () => makeHousehold(),
      getAdapter: () => makeAdapter({ optOutCapability: "automated" }),
      executeSearch: async () => [
        {
          candidateId: "p1",
          profileUrl: "https://www.examplebroker.test/p1",
          observedName: "Jordan Synthetic",
          observedCity: "Austin",
          observedState: "TX",
        },
      ],
      executeWebOptOut: async () => {
        if (newerStage) db.transitionBrokerStage(PERSON, BROKER, { stage: newerStage, at: SENT_AT });
        requireJobPerson(excludingHousehold(), { personId: PERSON, brokerId: BROKER });
        throw new Error("The broker was contacted.");
      },
      executeEmailOptOut: neverSettles,
      executeEmailFollowUp: neverSettles,
      settleEmailSend: neverSettles,
      approvalPolicy: () => "auto",
      now,
    });
    const runner = new DurableJobRunner(db, handlers, { now });
    db.enqueueJob({
      personId: PERSON,
      brokerId: BROKER,
      jobType: "search_broker",
      runAfter: SENT_AT,
      payload: { autoRoute: true },
    });
    await runner.runNext();
    const before = db.getBrokerLifecycle(PERSON, BROKER, now())!;
    time = "2026-12-20T12:00:00.000Z";
    await runner.runNext();

    expect(db.listJobs({ brokerId: BROKER }).find((job) => job.jobType === "web_opt_out")).toMatchObject({
      status: "failed",
      lastErrorCode: "BROKER_EXCLUDED",
    });
    expect(db.listJobs({ brokerId: BROKER }).filter((job) => job.jobType === "email_opt_out")).toEqual([]);
    const after = db.getBrokerLifecycle(PERSON, BROKER, now())!;
    expect(after.stage).toBe(newerStage ?? before.stage);
    // Reminders count from the last action, so a step that did not happen must not move it.
    if (!newerStage) {
      expect(after.stageEnteredAt).toBe(before.stageEnteredAt);
      expect(after.lastActionAt).toBe(before.lastActionAt);
      expect(after.optOutChannel).toBe(before.optOutChannel);
    }
  });

  it("Spec 036 AC-5: the sweep skips an excluded broker", () => {
    const db = createDb();
    const household = excludingHousehold();
    setRequest(household.people[0]!, BROKER, makeRequest());
    db.transitionBrokerStage(PERSON, BROKER, {
      stage: "awaiting_broker_response",
      slaDueAt: "2026-12-18T00:00:00.000Z",
      at: "2026-11-03T00:00:00.000Z",
    });
    const sweep = evaluateSlaAndVerificationJobs(db, household, { now: new Date(SENT_AT), imapConfigured: true });
    expect(sweep).toMatchObject({ enqueued: [], skipped: 1 });
  });
});
