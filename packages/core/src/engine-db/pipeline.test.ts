import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BrokerAdapter } from "../brokers/types.js";
import type { SearchCandidate } from "../brokers/matching.js";
import type { Household, PersonRecord } from "../people/types.js";
import { personToPiiProfile } from "../people/person-commands.js";
import { ensureHouseholdEngineDbKey } from "./crypto.js";
import { EngineDatabase } from "./database.js";
import { DurableJobRunner } from "./job-runner.js";
import {
  buildMinimizedRemovalProfile,
  buildPipelinePlanForPerson,
  createAutonomousJobHandlers,
  evaluateSlaAndVerificationJobs,
  selectRemovalChannel,
  validateBrokerConfirmationUrl,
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
      executeEmailOptOut: async (_p, _h, a, cand) => {
        emailed.push(cand.candidateId);
        return {
          referenceId: "REF-FALLBACK-01",
          subject: `CCPA Deletion Request [${a.brokerName}]`,
          body: `Please remove ${cand.profileUrl}`,
          recipient: a.complianceEmail!,
          slaDueAt: "2027-02-02T12:00:00.000Z",
        };
      },
      executeEmailFollowUp: async () => ({
        referenceId: "REF-FU-01",
        subject: "Follow-up",
        body: "Checking status",
        recipient: adapter.complianceEmail!,
      }),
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
      executeEmailOptOut: async () => ({
        referenceId: "REF-1",
        subject: "Opt out",
        body: "Please remove",
        recipient: adapter.complianceEmail!,
      }),
      executeEmailFollowUp: async (_p, _h, a, kind) => {
        followUpsSent.push(kind);
        return {
          referenceId: `REF-${kind}`,
          subject: `Follow up ${kind}`,
          body: "Status check",
          recipient: a.complianceEmail!,
        };
      },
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
      executeConfirmLink: async (url) => {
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
    db.enqueueJob({
      personId: person.id,
      brokerId: "usphonebook",
      jobType: "email_follow_up",
      priority: 2,
      runAfter: "2026-12-19T12:00:00.000Z",
      payload: { kind: "final_notice" },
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
