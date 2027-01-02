import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { DeclarativeBrokerAdapter } from "../brokers/declarative-adapter.js";
import { runRemoval } from "../brokers/engine.js";
import { listBrokerAdapters } from "../brokers/registry.js";
import { JsonlRunLogger, runLogPathFor, sanitizeErrorText } from "./run-logger.js";
import type { RemovalResult } from "../brokers/types.js";

describe("JsonlRunLogger", () => {
  let dir: string;
  let logPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "abrogare-log-test-"));
    logPath = join(dir, "runs.jsonl");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const dummyResult: RemovalResult = {
    broker: "advancedbackgroundchecks",
    status: "no_match_found",
    timestamp: "2026-09-09T00:00:00.000Z",
    evidence: { candidatesReturned: 3, bestScore: 0.42 },
  };

  it("appends a JSON line per run with no PII fields", async () => {
    const logger = new JsonlRunLogger(logPath);
    await logger.record({ personId: "person-1", result: dummyResult });

    const raw = await readFile(logPath, "utf-8");
    const lines = raw.trim().split("\n");
    expect(lines).toHaveLength(1);

    const entry = JSON.parse(lines[0]);
    expect(entry.broker).toBe("advancedbackgroundchecks");
    expect(entry.status).toBe("no_match_found");
    expect(entry.personId).toBe("person-1");
    expect(entry.timestamp).toBe("2026-09-09T00:00:00.000Z");
  });

  it("strips email and disclosure PII-shaped evidence while preserving safe fields", async () => {
    const logger = new JsonlRunLogger(logPath);
    const sensitiveKeys = [
      "body",
      "subject",
      "to",
      "replyText",
      "mailtoUrl",
      "valuesIncluded",
      "valuesSent",
      "valuesWouldSend",
    ];
    const evidence = Object.fromEntries([
      ...sensitiveKeys.map((key) => [key, `sensitive-${key}`]),
      ["ref", "req-1234abcd"],
      ["replyClass", "wants_details"],
      ["emailMarkedSent", true],
    ]) as RemovalResult["evidence"];

    await logger.record({ personId: "person-1", result: { ...dummyResult, evidence } });

    const raw = await readFile(logPath, "utf-8");
    const entry = JSON.parse(raw.trim());
    for (const key of sensitiveKeys) {
      expect(entry.evidence).not.toHaveProperty(key);
    }
    expect(entry.evidence).toMatchObject({
      ref: "req-1234abcd",
      replyClass: "wants_details",
      emailMarkedSent: true,
    });
  });

  it("scrubs emails, URLs, and local filesystem paths from error text before writing to disk", async () => {
    const logger = new JsonlRunLogger(logPath);
    const localPath = "C:\\" + "Users\\alice\\vault.enc.json";
    const contaminatedError =
      `Failed sending mailto:alice@example.com for https://www.spokeo.com/John-Smith/Seattle-WA?email=alice@example.com from ${localPath}`;
    await logger.record({
      personId: "person-1",
      result: { ...dummyResult, status: "failed", error: contaminatedError },
    });

    const raw = await readFile(logPath, "utf-8");
    expect(raw).not.toContain("alice@example.com");
    expect(raw).not.toContain("John-Smith");
    expect(raw).not.toContain("Users\\\\alice");
    const entry = JSON.parse(raw.trim());
    expect(entry.error).toContain("[redacted-url]");
    expect(entry.error).toContain("[redacted-path]");
  });

  it("scrubs URLs, emails, and local paths inside evidence string values (e.g. evidence.reason)", async () => {
    const logger = new JsonlRunLogger(logPath);
    await logger.record({
      personId: "person-1",
      result: {
        ...dummyResult,
        status: "requires_manual_verification",
        evidence: {
          blockedCode: "TURNSTILE_CHALLENGE",
          reason:
            "Turnstile solver failed for https://thatsthem.com/name/Jane-Secret/Seattle-WA (contact jane@secret.example)",
        },
      },
    });

    const raw = await readFile(logPath, "utf-8");
    expect(raw).not.toContain("Jane-Secret");
    expect(raw).not.toContain("Seattle-WA");
    expect(raw).not.toContain("jane@secret.example");
    const entry = JSON.parse(raw.trim());
    expect(entry.evidence.reason).toContain("[redacted-url]");
    expect(entry.evidence.reason).toContain("[redacted-email]");
  });

  it("leaves out error details, because a browser error can repeat what was typed into a form", async () => {
    const logger = new JsonlRunLogger(logPath);
    const details = 'locator.fill: Timeout 30000ms exceeded.\n  - fill("Jordan Synthetic")\n  - fill("1 Test St")';
    await logger.record({
      personId: "person-1",
      result: {
        ...dummyResult,
        status: "failed",
        error: `search() failed: ${details}`,
        evidence: { blockedCode: "SEARCH_FAILED", reason: `The broker's form failed: ${details}` },
      },
    });

    const raw = await readFile(logPath, "utf-8");
    expect(raw).not.toMatch(/Jordan|Synthetic|Test St/);
    expect(JSON.parse(raw)).toMatchObject({
      error: "search() failed",
      evidence: { blockedCode: "SEARCH_FAILED", reason: "The broker's form failed" },
    });
  });

  it("keeps the explanation of every broker that cannot be searched", async () => {
    const logger = new JsonlRunLogger(logPath);
    const blocked = listBrokerAdapters().filter(
      (adapter) => adapter instanceof DeclarativeBrokerAdapter && adapter.spec.searchTransport === "blocked",
    );
    expect(blocked.length).toBeGreaterThan(0);
    const reasons: string[] = [];
    for (const adapter of blocked) {
      const profile = { firstName: "Jordan", lastName: "Synthetic", emails: [], phones: [], addresses: [] };
      const result = await runRemoval(adapter, {} as Page, profile, { dryRun: true });
      reasons.push(sanitizeErrorText(String(result.evidence.reason)));
      await logger.record({ personId: "person-1", result });
    }
    expect((await logger.readAll()).map((entry) => entry.evidence.reason)).toEqual(reasons);
  });

  it("skips torn/corrupted JSONL lines in readAll() instead of crashing the whole log", async () => {
    const { writeFile } = await import("node:fs/promises");
    const logger = new JsonlRunLogger(logPath);
    await logger.record({ personId: "person-1", result: dummyResult });
    const existing = await readFile(logPath, "utf-8");
    await writeFile(logPath, `${existing}{"broken-torn-line":\n`, "utf-8");
    await logger.record({ personId: "person-2", result: dummyResult });

    const all = await logger.readAll();
    expect(all).toHaveLength(2);
    expect(all.map((e) => e.personId)).toEqual(["person-1", "person-2"]);
  });

  it("never persists raw name/email/address fields even if accidentally present in evidence", async () => {
    const logger = new JsonlRunLogger(logPath);
    const contaminated: RemovalResult = {
      ...dummyResult,
      // Simulates an adapter bug that leaked PII into evidence — the logger
      // must strip known PII-shaped keys defensively, not just trust callers.
      evidence: { ...dummyResult.evidence, email: "leak@example.com", firstName: "John" },
    };
    await logger.record({ personId: "person-1", result: contaminated });

    const raw = await readFile(logPath, "utf-8");
    expect(raw).not.toContain("leak@example.com");
    expect(raw).not.toContain("John");
  });

  it("never writes in-memory scoredCandidates, matchDetails, or requestDisclosure values to disk", async () => {
    const logger = new JsonlRunLogger(logPath);
    const richResult: RemovalResult = {
      ...dummyResult,
      status: "dry_run_match_found",
      scoredCandidates: [
        {
          candidate: { candidateId: "https://example.com/secret-person", observedName: "Jane Secret" },
          score: 0.95,
          matchedFields: ["name"],
          signals: [{ field: "name", weight: 0.3, matched: true, observed: "Jane Secret" }],
        },
      ],
      requestDisclosure: {
        phase: "search",
        transport: "playwright",
        targetUrl: "https://example.com/Jane-Secret",
        fieldsSent: ["firstName", "lastName"],
        valuesSent: { firstName: "Jane", lastName: "Secret" },
        fieldsWithheld: ["emails", "phones"],
        optOutPreview: {
          optOutUrl: "https://example.com/optout",
          requiredFields: ["firstName", "lastName", "emails"],
          valuesWouldSend: { firstName: "Jane", lastName: "Secret", emails: "jane@secret.example" },
          capability: "manual_captcha",
          reason: "CAPTCHA required",
        },
      },
    };

    await logger.record({ personId: "person-1", result: richResult });

    const raw = await readFile(logPath, "utf-8");
    expect(raw).not.toContain("Jane");
    expect(raw).not.toContain("Secret");
    expect(raw).not.toContain("scoredCandidates");
    expect(raw).not.toContain("requestDisclosure");
    expect(raw).not.toContain("valuesSent");
  });

  it("appends multiple runs across calls without truncating prior entries", async () => {
    const logger = new JsonlRunLogger(logPath);
    await logger.record({ personId: "person-1", result: dummyResult });
    await logger.record({ personId: "person-1", result: { ...dummyResult, broker: "spokeo" } });

    const raw = await readFile(logPath, "utf-8");
    const lines = raw.trim().split("\n");
    expect(lines).toHaveLength(2);
  });

  it("reads back all entries in order via readAll()", async () => {
    const logger = new JsonlRunLogger(logPath);
    await logger.record({ personId: "person-1", result: dummyResult });
    await logger.record({ personId: "person-1", result: { ...dummyResult, broker: "spokeo" } });

    const entries = await logger.readAll();
    expect(entries).toHaveLength(2);
    expect(entries[0].broker).toBe("advancedbackgroundchecks");
    expect(entries[1].broker).toBe("spokeo");
  });

  it("readAll() returns an empty array when the log file does not exist yet", async () => {
    const logger = new JsonlRunLogger(join(dir, "does-not-exist.jsonl"));
    const entries = await logger.readAll();
    expect(entries).toEqual([]);
  });

  it("readLastRun() returns the most recent entry for a given person+broker pair", async () => {
    const logger = new JsonlRunLogger(logPath);
    await logger.record({ personId: "person-1", result: dummyResult });
    await logger.record({
      personId: "person-1",
      result: { ...dummyResult, timestamp: "2026-09-10T00:00:00.000Z" },
    });
    await logger.record({ personId: "person-2", result: dummyResult });

    const last = await logger.readLastRun("person-1", "advancedbackgroundchecks");
    expect(last?.timestamp).toBe("2026-09-10T00:00:00.000Z");
  });

  it("readLastRun() returns undefined when no matching run exists", async () => {
    const logger = new JsonlRunLogger(logPath);
    const last = await logger.readLastRun("nobody", "spokeo");
    expect(last).toBeUndefined();
  });
});

describe("runLogPathFor", () => {
  it("places local-file run logs next to the encrypted household file", () => {
    expect(runLogPathFor({ kind: "local-file", path: "/data/household.enc.json" })).toBe(
      "/data/household.enc.json.runs.jsonl",
    );
  });

  it("places BWS run logs under the default data dir (~/.abrogare, or legacy ~/.optoutos) keyed by sanitized secretId", () => {
    const p = runLogPathFor({ kind: "bws", secretId: "abc-123/xyz" });
    expect(p).toMatch(/\.(abrogare|optoutos)[\\/]abc-123_xyz\.runs\.jsonl$/);
  });
});
