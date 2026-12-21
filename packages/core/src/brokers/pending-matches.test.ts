import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  LocalEncryptedFileStore,
  JsonlRunLogger,
  assertNoPiiInMcpOutput,
  createAbrogareMcpServer,
  dismissCandidate,
  restoreDismissedCandidate,
  runBrokersForPerson,
  runScheduledChecks,
  type BrokerAdapter,
  type PersonRecord,
} from "../index.js";
import {
  buildPendingMatchSnapshot,
  pendingMatchSnapshotToScoredCandidates,
} from "./pending-matches.js";

const PASS = "spec021-vault-passphrase-2026!";
const PERSON_ID = "00000000-0000-4000-8000-000000000211";

function makeMockPage(): Page {
  return {} as unknown as Page;
}

function makeTestPerson(overrides: Partial<PersonRecord> = {}): PersonRecord {
  return {
    id: PERSON_ID,
    firstName: "Jordan",
    lastName: "Canaryfield",
    formerNames: [],
    dateOfBirth: "1986-04-12",
    emails: ["jordan.canaryfield@example.net"],
    phones: ["555-014-8821"],
    addresses: [
      {
        street: "742 Evergreen Terrace",
        city: "Springfield",
        state: "IL",
        zip: "62704",
        country: "US",
      },
    ],
    brokerRunHistory: {},
    dismissedCandidates: [],
    ...overrides,
  };
}

function makeFakeAdapter(options: {
  brokerId?: string;
  candidates: Array<{
    candidateId: string;
    profileUrl?: string;
    observedName?: string;
    observedCity?: string;
    observedState?: string;
    observedStreet?: string;
    observedZip?: string;
    observedAgeRange?: string;
    observedRelatives?: string[];
  }>;
  throwBlocked?: boolean;
}): BrokerAdapter {
  const brokerId = options.brokerId ?? "usphonebook";
  return {
    brokerId,
    brokerName: "USPhoneBook Test",
    method: "form",
    searchUrl: "https://www.usphonebook.com/",
    optOutUrl: "https://www.usphonebook.com/opt-out",
    searchCapability: "working",
    optOutCapability: "manual_captcha",
    requiredFields: ["firstName", "lastName", "addresses"],
    searchFields: ["firstName", "lastName", "addresses"],
    async search() {
      if (options.throwBlocked) {
        throw new Error("Transient broker timeout");
      }
      return options.candidates;
    },
    async optOut() {
      return {
        broker: brokerId,
        status: "submitted",
        timestamp: new Date().toISOString(),
        evidence: { method: "form" },
      };
    },
  };
}

describe("Spec 021 AC-1, AC-2, AC-3: Persistent Pending Match Snapshots", () => {
  it("AC-1: persists bounded pendingMatches in encrypted vault on dry_run_match_found and clears on no_match_found/submitted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-spec021-ac1-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "household.enc.json"), PASS);
      await store.save({ people: [makeTestPerson()], relationships: [] });

      // 1) Search finds a strong match -> pendingMatches persisted in encrypted store
      const matchAdapter = makeFakeAdapter({
        candidates: [
          {
            candidateId: "cand-1",
            profileUrl: "https://www.usphonebook.com/jordan-canaryfield/cand-1",
            observedName: "Jordan Canaryfield",
            observedCity: "Springfield",
            observedState: "IL",
            observedStreet: "742 Evergreen Terrace",
            observedZip: "62704",
          },
          {
            candidateId: "cand-2",
            profileUrl: "https://www.usphonebook.com/jordan-canaryfield/cand-2",
            observedName: "Jordan Canaryfield",
            observedCity: "Portland",
            observedState: "OR",
          },
        ],
      });

      const run1 = await runBrokersForPerson({
        store,
        personId: PERSON_ID,
        adapters: [matchAdapter],
        page: makeMockPage(),
        dryRun: true,
      });
      expect(run1.results[0]?.status).toBe("dry_run_match_found");

      // Reload from disk via a brand-new store instance (simulates full container restart)
      const freshStore = new LocalEncryptedFileStore(join(dir, "household.enc.json"), PASS);
      const reloaded = await freshStore.load();
      const history = reloaded.people[0]?.brokerRunHistory.usphonebook;
      expect(history?.lastStatus).toBe("dry_run_match_found");
      expect(history?.pendingMatches?.candidates.length).toBe(2);
      expect(history?.pendingMatches?.candidates[0]?.candidateId).toBe("cand-1");
      expect(history?.pendingMatches?.candidates[0]?.score).toBeGreaterThanOrEqual(0.6);

      // 2) Transient failure preserves existing pendingMatches (never wipes unreviewed matches)
      const failingAdapter = makeFakeAdapter({ candidates: [], throwBlocked: true });
      await runBrokersForPerson({
        store: freshStore,
        personId: PERSON_ID,
        adapters: [failingAdapter],
        page: makeMockPage(),
        dryRun: true,
      });
      const afterFail = await freshStore.load();
      expect(afterFail.people[0]?.brokerRunHistory.usphonebook?.pendingMatches?.candidates.length).toBe(2);

      // 3) Clean re-scan returning 0 records clears pendingMatches
      const clearAdapter = makeFakeAdapter({ candidates: [] });
      const runClear = await runBrokersForPerson({
        store: freshStore,
        personId: PERSON_ID,
        adapters: [clearAdapter],
        page: makeMockPage(),
        dryRun: true,
      });
      expect(runClear.results[0]?.status).toBe("no_match_found");
      const afterClear = await freshStore.load();
      expect(afterClear.people[0]?.brokerRunHistory.usphonebook?.pendingMatches).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("AC-1 (scheduled): runScheduledChecks persists pendingMatches into the encrypted vault", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-spec021-sched-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "household.enc.json"), PASS);
      await store.save({ people: [makeTestPerson()], relationships: [] });

      const matchAdapter = makeFakeAdapter({
        candidates: [
          {
            candidateId: "sched-cand-1",
            profileUrl: "https://www.usphonebook.com/jordan-canaryfield/sched-1",
            observedName: "Jordan Canaryfield",
            observedCity: "Springfield",
            observedState: "IL",
            observedZip: "62704",
          },
        ],
      });

      await runScheduledChecks({
        store,
        adapters: [matchAdapter],
        page: makeMockPage(),
        dryRun: true,
      });

      const reloaded = await store.load();
      const snap = reloaded.people[0]?.brokerRunHistory.usphonebook?.pendingMatches;
      expect(snap?.candidates.length).toBe(1);
      expect(snap?.candidates[0]?.candidateId).toBe("sched-cand-1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("AC-2: dismissCandidate and restoreDismissedCandidate re-score persisted pendingMatches and update lastStatus atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-spec021-ac2-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "household.enc.json"), PASS);
      await store.save({ people: [makeTestPerson()], relationships: [] });

      const matchAdapter = makeFakeAdapter({
        candidates: [
          {
            candidateId: "cand-only",
            profileUrl: "https://www.usphonebook.com/jordan-canaryfield/cand-only",
            observedName: "Jordan Canaryfield",
            observedCity: "Springfield",
            observedState: "IL",
            observedZip: "62704",
          },
        ],
      });

      await runBrokersForPerson({
        store,
        personId: PERSON_ID,
        adapters: [matchAdapter],
        page: makeMockPage(),
        dryRun: true,
      });

      // Dismiss the only candidate as "Not me"
      await dismissCandidate(store, PERSON_ID, {
        brokerId: "usphonebook",
        candidateId: "cand-only",
        profileUrl: "https://www.usphonebook.com/jordan-canaryfield/cand-only",
        observedName: "Jordan Canaryfield",
        observedCity: "Springfield",
        observedState: "IL",
      });

      const afterDismiss = await store.load();
      const h1 = afterDismiss.people[0]?.brokerRunHistory.usphonebook;
      expect(h1?.lastStatus).toBe("no_match_found");
      expect(h1?.pendingMatches?.candidates[0]?.dismissed).toBe(true);

      // Restore the candidate -> status flips back to dry_run_match_found
      await restoreDismissedCandidate(
        store,
        PERSON_ID,
        "usphonebook",
        "cand-only",
        "https://www.usphonebook.com/jordan-canaryfield/cand-only",
      );

      const afterRestore = await store.load();
      const h2 = afterRestore.people[0]?.brokerRunHistory.usphonebook;
      expect(h2?.lastStatus).toBe("dry_run_match_found");
      expect(h2?.pendingMatches?.candidates[0]?.dismissed).toBeFalsy();

      const roundTripped = pendingMatchSnapshotToScoredCandidates(h2!.pendingMatches!);
      expect(roundTripped[0]?.candidate.candidateId).toBe("cand-only");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("AC-1 (bounds): buildPendingMatchSnapshot caps candidate count at 25 and trims oversized fields", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      candidate: {
        candidateId: `cand-${i}`,
        observedName: "X".repeat(300),
        observedCity: "Springfield",
        observedState: "IL",
      },
      score: i < 5 ? 0.85 : 0.35,
      matchedFields: ["name", "city"],
      signals: [{ field: "name", weight: 0.35, matched: true, observed: "Y".repeat(300) }],
    }));

    const snap = buildPendingMatchSnapshot({
      broker: "usphonebook",
      status: "dry_run_match_found",
      timestamp: "2026-12-19T12:00:00.000Z",
      evidence: {},
      scoredCandidates: many,
    });
    expect(snap).toBeDefined();
    expect(snap!.candidates.length).toBe(25);
    expect(snap!.candidates[0]!.observedName!.length).toBeLessThanOrEqual(200);
    expect(snap!.candidates[0]!.signals[0]!.observed!.length).toBeLessThanOrEqual(200);
  });

  it("AC-3: JSONL run logger and MCP tools emit ZERO candidate PII from persisted pendingMatches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-spec021-ac3-"));
    try {
      const storePath = join(dir, "household.enc.json");
      const logPath = join(dir, "runs.jsonl");
      const store = new LocalEncryptedFileStore(storePath, PASS);
      const logger = new JsonlRunLogger(logPath);
      await store.save({ people: [makeTestPerson()], relationships: [] });

      const canaryName = "CanaryObsName9182";
      const canaryStreet = "999 CanaryObsBlvd";
      const canaryUrl = "https://www.usphonebook.com/canary-obs-profile-9182";

      const matchAdapter = makeFakeAdapter({
        candidates: [
          {
            candidateId: "canary-cand-9182",
            profileUrl: canaryUrl,
            observedName: "Jordan Canaryfield",
            observedCity: "Springfield",
            observedState: "IL",
            observedStreet: canaryStreet,
            observedZip: "62704",
            observedRelatives: [canaryName],
          },
        ],
      });

      await runBrokersForPerson({
        store,
        personId: PERSON_ID,
        adapters: [matchAdapter],
        page: makeMockPage(),
        dryRun: true,
        logger,
      });

      // 1) JSONL audit log contains ZERO candidate PII
      const logEntries = await logger.readAll();
      const logSerialized = JSON.stringify(logEntries);
      expect(logSerialized).not.toContain(canaryName);
      expect(logSerialized).not.toContain(canaryStreet);
      expect(logSerialized).not.toContain(canaryUrl);
      expect(logSerialized).not.toContain("Jordan");
      expect(logSerialized).not.toContain("Canaryfield");
      expect(logSerialized).not.toContain("pendingMatches");

      // 2) MCP tools emit ZERO candidate PII
      const mcp = createAbrogareMcpServer({
        getUnlockedContext: () => ({
          store,
          logger,
          storePath,
          logPath,
        }),
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "spec021-canary-client", version: "1.0.0" });
      await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);

      try {
        const dashboard = await client.callTool({
          name: "abrogare_get_dashboard_summary",
          arguments: {},
        });
        const status = await client.callTool({
          name: "abrogare_get_system_status",
          arguments: {},
        });
        const audit = await client.callTool({
          name: "abrogare_get_audit_log",
          arguments: { limit: 20 },
        });
        const allMcp = JSON.stringify({ dashboard, status, audit });
        expect(allMcp).not.toContain(canaryName);
        expect(allMcp).not.toContain(canaryStreet);
        expect(allMcp).not.toContain(canaryUrl);
        expect(allMcp).not.toContain("Jordan");
        expect(allMcp).not.toContain("Canaryfield");
        expect(allMcp).not.toContain("742 Evergreen");
        const loadedHousehold = await store.load();
        assertNoPiiInMcpOutput({ dashboard, status, audit }, loadedHousehold);
      } finally {
        await client.close();
        await mcp.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
