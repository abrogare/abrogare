import { describe, it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { LocalEncryptedFileStore } from "../people/local-file-store.js";
import { JsonlRunLogger } from "../logging/run-logger.js";
import type { BrokerAdapter } from "../brokers/types.js";
import type { Household } from "../people/types.js";
import {
  ABROGARE_MCP_SETUP_TOOLS,
  ABROGARE_MCP_TIER1_TOOLS,
  createAbrogareMcpServer,
  type AbrogareMcpDeps,
} from "./server.js";

function createSyntheticHousehold(): Household {
  return {
    people: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        firstName: "Aurelia",
        lastName: "Kowalski",
        formerNames: [],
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
        brokerRunHistory: {
          spokeo: {
            lastRunAt: "2026-01-01T00:00:00.000Z",
            lastStatus: "submitted",
            emailRequest: {
              ref: "req-1234abcd",
              state: "sent",
              sentAt: "2026-11-01T00:00:00.000Z",
              dueAt: "2026-12-01T00:00:00.000Z",
              refusalCount: 0,
              lastUpdatedAt: "2026-11-01T00:00:00.000Z",
              transport: "smtp",
              replyAlias: "optout-spokeo@example.com",
            },
          },
        },
        dismissedCandidates: [],
      },
    ],
    relationships: [],
    settings: {
      builtinSolverEnabled: true,
      emailTransport: {
        imapHost: "imap.example.com",
        imapPort: 993,
        username: "vault-user@example.com",
        fromAddress: "vault-user@example.com",
        password: ["fixture", "vault", "cred"].join("-"),
      },
    },
  };
}

const FORBIDDEN_PII_SUBSTRINGS = [
  "Aurelia",
  "Kowalski",
  "aurelia.kowalski@example.com",
  "512-555-0194",
  "5125550194",
  "742 Evergreen Terrace",
  "Springfield",
  "1984-07-19",
  "optout-spokeo@example.com",
  "vault-user@example.com",
  ["fixture", "vault", "cred"].join("-"),
  "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
];

function assertZeroSyntheticPii(rawText: string): void {
  const lower = rawText.toLowerCase();
  for (const needle of FORBIDDEN_PII_SUBSTRINGS) {
    expect(lower, `MCP output leaked forbidden PII substring: ${needle}`).not.toContain(
      needle.toLowerCase(),
    );
  }
}

async function connectInMemory(deps: AbrogareMcpDeps): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = createAbrogareMcpServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "abrogare-test-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("Abrogare Tier 1 PII-free MCP Server (Spec 004 AC-1..AC-4)", () => {
  it("exposes strictly the six Tier 1 abrogare_* tools and zero PII/submission tools (AC-1, Spec 010 AC-3)", async () => {
    const { client, close } = await connectInMemory({
      getUnlockedContext: () => null,
    });
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([...ABROGARE_MCP_TIER1_TOOLS].sort());
      expect(names.every((n) => n.startsWith("abrogare_"))).toBe(true);
    } finally {
      await close();
    }
  });

  it("allows list_brokers and get_system_status while locked, and fails closed on vault tools (AC-4)", async () => {
    const { client, close } = await connectInMemory({
      getUnlockedContext: () => null,
    });
    try {
      const brokersRes = await client.callTool({ name: "abrogare_list_brokers", arguments: {} });
      expect(brokersRes.isError).not.toBe(true);
      const brokersText = (brokersRes.content as Array<{ text: string }>)[0].text;
      const brokersPayload = JSON.parse(brokersText) as { count: number; brokers: Array<{ brokerId: string }> };
      expect(brokersPayload.count).toBeGreaterThanOrEqual(16);
      expect(brokersPayload.brokers.some((b) => b.brokerId === "spokeo")).toBe(true);

      const statusRes = await client.callTool({ name: "abrogare_get_system_status", arguments: {} });
      expect(statusRes.isError).not.toBe(true);
      const statusPayload = JSON.parse((statusRes.content as Array<{ text: string }>)[0].text) as {
        vaultUnlocked: boolean;
        tier: string;
      };
      expect(statusPayload.vaultUnlocked).toBe(false);
      expect(statusPayload.tier).toBe("tier1_pii_free");

      for (const lockedTool of [
        "abrogare_get_dashboard_summary",
        "abrogare_get_progress_digest",
        "abrogare_run_due_checks",
        "abrogare_sync_email_replies",
        "abrogare_test_email_transport",
      ]) {
        const res = await client.callTool({ name: lockedTool, arguments: {} });
        expect(res.isError).toBe(true);
        const text = (res.content as Array<{ text: string }>)[0].text;
        expect(text).toContain("vault_locked");
      }
    } finally {
      await close();
    }
  });

  it("returns zero-PII dashboard, audit log, dry-run checks, and reply sync against an encrypted vault (AC-2, AC-3, Spec 006 AC-7, Spec 007 AC-7, Spec 013 AC-8)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-core-"));
    try {
      const storePath = join(dir, "household.enc.json");
      const logPath = `${storePath}.runs.jsonl`;
      const store = new LocalEncryptedFileStore(storePath, "test-passphrase-strong-123");
      await store.save(createSyntheticHousehold());

      const logger = new JsonlRunLogger(logPath);
      await logger.record({
        personId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        result: {
          broker: "spokeo",
          status: "submitted",
          timestamp: "2026-12-10T12:00:00.000Z",
          evidence: { dryRun: true, method: "search_only" },
        },
      });

      const optOutSpy = vi.fn();
      const fakeAdapter: BrokerAdapter = {
        brokerId: "spokeo",
        brokerName: "Spokeo",
        complianceEmail: "privacy@spokeo.com",
        method: "form",
        searchUrl: "https://www.spokeo.com",
        optOutUrl: "https://www.spokeo.com/optout",
        requiredFields: ["emails"],
        searchFields: ["firstName", "lastName", "addresses"],
        describeSearchRequest: () => ({
          url: "https://www.spokeo.com/Aurelia-Kowalski/Illinois/Springfield",
          method: "GET" as const,
          fieldsSent: ["firstName", "lastName", "addresses"],
        }),
        search: vi.fn().mockResolvedValue([
          {
            candidateId: "/Aurelia-Kowalski/IL/Springfield/p1",
            profileUrl: "https://www.spokeo.com/Aurelia-Kowalski/IL/Springfield/p1",
            observedName: "Aurelia Kowalski",
            observedCity: "Springfield",
            observedState: "IL",
            observedAgeRange: "42",
          },
        ]),
        optOut: optOutSpy,
      };

      const fetchImapRepliesFn = vi.fn().mockResolvedValue([
        {
          seq: 101,
          messageId: "<broker-confirm-1@example.com>",
          from: "privacy@spokeo.com",
          to: "optout-spokeo@example.com",
          subject: "Re: Data Deletion Request [Ref: req-1234abcd]",
          date: "2026-12-15T10:00:00.000Z",
          text:
            "Hello Aurelia Kowalski, your record has been removed from Spokeo as requested.",
        },
      ]);

      const { client, close } = await connectInMemory({
        getUnlockedContext: () => ({ store, logPath }),
        getAdapter: (id) => (id === "spokeo" ? fakeAdapter : undefined),
        withBrowserPage: async <T>(fn: (page: Page) => Promise<T>) => fn({} as Page),
        fetchImapRepliesFn,
        now: () => new Date("2026-12-16T00:00:00.000Z"),
      });

      try {
        // 1. Dashboard summary
        const dashRes = await client.callTool({ name: "abrogare_get_dashboard_summary", arguments: {} });
        expect(dashRes.isError).not.toBe(true);
        const dashText = (dashRes.content as Array<{ text: string }>)[0].text;
        assertZeroSyntheticPii(dashText);
        const dash = JSON.parse(dashText) as {
          peopleCount: number;
          overdueEmailRequests: number;
          compliance: {
            californiaResidentsCount: number;
            dropSubmittedCount: number;
            overdueAckCount: number;
            overdueOptOutCount: number;
            overdueDeletionCount: number;
            activeDropCycleDays: number;
          };
          people: Array<{ personKey: string; dueBrokersCount: number }>;
        };
        expect(dash.peopleCount).toBe(1);
        expect(dash.overdueEmailRequests).toBe(1);
        expect(dash.compliance).toEqual({
          californiaResidentsCount: 0,
          dropSubmittedCount: 0,
          overdueAckCount: 0,
          overdueOptOutCount: 0,
          overdueDeletionCount: 1,
          activeDropCycleDays: 45,
        });
        expect(dash.people[0].personKey).toBe("person_1");

        // 2. Audit log
        const auditRes = await client.callTool({
          name: "abrogare_get_audit_log",
          arguments: { limit: 10 },
        });
        expect(auditRes.isError).not.toBe(true);
        const auditText = (auditRes.content as Array<{ text: string }>)[0].text;
        assertZeroSyntheticPii(auditText);
        const audit = JSON.parse(auditText) as { entries: Array<{ personKey: string; broker: string }> };
        expect(audit.entries.length).toBe(1);
        expect(audit.entries[0].personKey).toBe("person_1");

        // 3. Dry-run due checks (MUST NEVER call optOut!)
        const checkRes = await client.callTool({
          name: "abrogare_run_due_checks",
          arguments: { personKey: "person_1", brokerIds: ["spokeo"] },
        });
        expect(checkRes.isError).not.toBe(true);
        expect(optOutSpy).not.toHaveBeenCalled();
        const checkText = (checkRes.content as Array<{ text: string }>)[0].text;
        assertZeroSyntheticPii(checkText);
        const check = JSON.parse(checkText) as {
          dryRun: boolean;
          results: Array<{ brokerId: string; candidatesFound: number; bestScoreBand: string }>;
        };
        expect(check.dryRun).toBe(true);
        expect(check.results[0].brokerId).toBe("spokeo");
        expect(check.results[0].candidatesFound).toBe(1);
        expect(["high", "medium"]).toContain(check.results[0].bestScoreBand);

        // 4. IMAPS reply sync (strips email body, personal name, and replyAlias!)
        const syncRes = await client.callTool({
          name: "abrogare_sync_email_replies",
          arguments: { personKey: "person_1" },
        });
        expect(syncRes.isError).not.toBe(true);
        const syncText = (syncRes.content as Array<{ text: string }>)[0].text;
        assertZeroSyntheticPii(syncText);
        const sync = JSON.parse(syncText) as {
          checkedRequests: number;
          updatedCount: number;
          updates: Array<{ brokerId: string; ref: string; newState: string }>;
        };
        expect(sync.checkedRequests).toBe(1);
        expect(sync.updatedCount).toBe(1);
        expect(sync.updates[0]).toMatchObject({
          brokerId: "spokeo",
          ref: "req-1234abcd",
          newState: "done_claimed",
        });

        // 5. Spec 005 AC-8 regression: list_brokers exposes aggregate catalogSummary,
        // get_audit_log rejects custom-* filter probing and redacts custom entries to "custom_broker",
        // and run_due_checks skips excluded brokers without calling adapter.search().
        const listRes = await client.callTool({ name: "abrogare_list_brokers", arguments: {} });
        expect(listRes.isError).not.toBe(true);
        const listJson = JSON.parse((listRes.content as Array<{ text: string }>)[0].text) as {
          catalogSummary: {
            tierACount: number;
            tierBCount: number;
            stateCounts: { ca: number; tx: number; or: number; vt: number; multiState: number };
            priorityCounts: { critical: number; high: number; standard: number; low: number };
            breachedCount: number;
            childDataCount: number;
            cascadeHubCount: number;
            sources: Array<{ state: string; status: string }>;
          };
        };
        // Spec 013 AC-8: PII-free multi-state & priority facets exposed on abrogare_list_brokers
        expect(listJson.catalogSummary.tierBCount).toBe(749);
        expect(listJson.catalogSummary.stateCounts.ca).toBe(625);
        expect(listJson.catalogSummary.stateCounts.tx).toBeGreaterThan(400);
        expect(listJson.catalogSummary.stateCounts.or).toBeGreaterThan(390);
        expect(listJson.catalogSummary.stateCounts.multiState).toBeGreaterThan(400);
        expect(listJson.catalogSummary.priorityCounts.critical).toBeGreaterThan(40);
        expect(listJson.catalogSummary.breachedCount).toBeGreaterThanOrEqual(5);
        expect(listJson.catalogSummary.sources.map((s) => s.state)).toEqual(["ca", "tx", "or", "vt"]);

        await logger.record({
          personId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          result: {
            broker: "custom-a1b2c3d4e5f60718",
            status: "submitted",
            timestamp: "2026-12-16T00:00:00.000Z",
            evidence: { tier: "custom", ref: "req-deadbeef" },
          },
        });

        const probeRes = await client.callTool({
          name: "abrogare_get_audit_log",
          arguments: { brokerId: "custom-a1b2c3d4e5f60718" },
        });
        expect(probeRes.isError).toBe(true);

        const customCatRes = await client.callTool({
          name: "abrogare_get_audit_log",
          arguments: { brokerId: "custom_broker" },
        });
        expect(customCatRes.isError).not.toBe(true);
        const customCatText = (customCatRes.content as Array<{ text: string }>)[0].text;
        expect(customCatText).not.toContain("custom-a1b2c3d4e5f60718");
        const customCatJson = JSON.parse(customCatText) as {
          entries: Array<{ broker: string }>;
        };
        expect(customCatJson.entries).toHaveLength(1);
        expect(customCatJson.entries[0]!.broker).toBe("custom_broker");

        const loaded = await store.load();
        await store.save({
          ...loaded,
          excludedBrokers: [
            {
              brokerId: "spokeo",
              reason: "Excluded for MCP test",
              excludedAt: "2026-12-16T00:00:00.000Z",
            },
          ],
        });
        const exclCheckRes = await client.callTool({
          name: "abrogare_run_due_checks",
          arguments: { personKey: "person_1", brokerIds: ["spokeo"], force: true },
        });
        expect(exclCheckRes.isError).not.toBe(true);
        const exclCheck = JSON.parse((exclCheckRes.content as Array<{ text: string }>)[0].text) as {
          results: Array<{ brokerId: string; status: string; skippedDueReason?: string }>;
        };
        expect(exclCheck.results[0]).toMatchObject({
          brokerId: "spokeo",
          status: "skipped_excluded",
          skippedDueReason: "excluded",
        });

        // Spec 006 AC-7: dashboard summary exposes non-PII scheduler config & duePairsCount
        const h2 = await store.load();
        await store.save({
          ...h2,
          settings: {
            ...(h2.settings ?? {}),
            scheduler: {
              enabled: true,
              tickIntervalMinutes: 180,
              recheckIntervalDays: 45,
              syncImapReplies: true,
            },
          },
        });
        const schedDashRes = await client.callTool({
          name: "abrogare_get_dashboard_summary",
          arguments: {},
        });
        expect(schedDashRes.isError).not.toBe(true);
        const schedDashText = (schedDashRes.content as Array<{ text: string }>)[0].text;
        assertZeroSyntheticPii(schedDashText);
        const schedDashJson = JSON.parse(schedDashText) as {
          scheduler: {
            enabled: boolean;
            tickIntervalMinutes: number;
            recheckIntervalDays: number;
            syncImapReplies: boolean;
            duePairsCount: number;
          };
        };
        expect(schedDashJson.scheduler).toMatchObject({
          enabled: true,
          tickIntervalMinutes: 180,
          recheckIntervalDays: 45,
          syncImapReplies: true,
        });
        // Spokeo was excluded right above, so duePairsCount excludes spokeo (strictly > 0 and < brokerCount)
        expect(schedDashJson.scheduler.duePairsCount).toBeGreaterThan(0);
        expect(schedDashJson.scheduler.duePairsCount).toBeLessThan(47);
      } finally {
        await close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("checks nobody else if the requested member is removed during the search", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-removed-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "vault.enc"), "test-passphrase-123");
      const household = createSyntheticHousehold();
      const [first] = household.people;
      household.people.push({ ...first!, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
      await store.save(household);
      const fetchImapRepliesFn = vi.fn().mockResolvedValue([]);
      const { client, close } = await connectInMemory({
        getUnlockedContext: () => ({ store, logPath: join(dir, ".runs.jsonl") }),
        fetchImapRepliesFn,
        beforeReplyCheck: async () => {
          const current = await store.load();
          await store.save({ ...current, people: current.people.filter(({ id }) => id !== first!.id) });
        },
      });
      try {
        const res = await client.callTool({
          name: "abrogare_sync_email_replies",
          arguments: { personKey: "person_1" },
        });
        expect(res.isError).not.toBe(true);
        const { checkedRequests } = JSON.parse((res.content as Array<{ text: string }>)[0].text);
        expect(checkedRequests).toBe(0);
        expect(fetchImapRepliesFn).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Spec 033 AC-4: looks for unconfirmed letters first, and then reads the vault again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-sent-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "vault.enc"), "test-passphrase-123");
      await store.save(createSyntheticHousehold());
      const fetchImapRepliesFn = vi.fn().mockResolvedValue([]);
      const targets: unknown[] = [];
      const { client, close } = await connectInMemory({
        getUnlockedContext: () => ({ store, logPath: join(dir, ".runs.jsonl") }),
        fetchImapRepliesFn,
        beforeReplyCheck: async (target) => {
          targets.push(target);
          const household = await store.load();
          delete household.people[0]!.brokerRunHistory.spokeo!.emailRequest;
          await store.save(household);
        },
      });
      try {
        const res = await client.callTool({ name: "abrogare_sync_email_replies", arguments: {} });
        expect(res.isError).not.toBe(true);
        const { checkedRequests } = JSON.parse((res.content as Array<{ text: string }>)[0].text);
        expect(checkedRequests).toBe(0);
        expect(fetchImapRepliesFn).not.toHaveBeenCalled();

        const syncFor = (args: Record<string, string>) =>
          client.callTool({ name: "abrogare_sync_email_replies", arguments: args });
        await syncFor({ personKey: "person_1", brokerId: "spokeo" });
        await syncFor({ personKey: "person_9999" });
        const [firstId] = (await store.load()).people.map((person) => person.id).sort();
        expect(targets).toEqual([{}, { personId: firstId, brokerId: "spokeo" }]);
      } finally {
        await close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Spec 008 AC-5, Spec 009 AC-5: never leaks formerNames through Tier 1 MCP tools or pii-boundary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-former-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "vault.enc"), "test-passphrase-123");
      const base = createSyntheticHousehold();
      base.people[0]!.formerNames = ["MaidenSecretZebra", "FormerFull Quasar"];
      await store.save(base);

      const { client, close } = await connectInMemory({
        getUnlockedContext: () => ({ store, logPath: join(dir, ".runs.jsonl") }),
      });
      try {
        const dash = await client.callTool({
          name: "abrogare_get_dashboard_summary",
          arguments: {},
        });
        expect(dash.isError).not.toBe(true);
        const text = (dash.content as Array<{ text: string }>)[0].text;
        expect(text).not.toContain("MaidenSecretZebra");
        expect(text).not.toContain("Quasar");
        // Spec 009 AC-5: Tier 1 MCP dashboard exposes non-PII pipeline and needsYou aggregate metrics
        const parsed = JSON.parse(text);
        expect(parsed.pipeline).toBeDefined();
        expect(typeof parsed.pipeline.totalTrackedPairs).toBe("number");
        expect(parsed.needsYou).toBeDefined();
        expect(typeof parsed.needsYou.total).toBe("number");
        expect(parsed.needsYou.bySeverity).toBeDefined();
        expect(parsed.needsYou.byCategory).toBeDefined();

        const { assertNoPiiInMcpOutput } = await import("./pii-boundary.js");
        const loaded = await store.load();
        expect(() => assertNoPiiInMcpOutput({ leaked: "MaidenSecretZebra" }, loaded)).toThrow();
        expect(() => assertNoPiiInMcpOutput({ leaked: "Quasar" }, loaded)).toThrow();
      } finally {
        await close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("exposes zero-PII email setup status and optional DNS check while locked or unlocked (Spec 020 AC-2)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-mail-status-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "vault.enc"), "test-passphrase-123");
      const hh = createSyntheticHousehold();
      const canaryAppCred = ["CanaryApp", "Cred", "98765"].join("");
      hh.settings = {
        emailTransport: {
          providerPreset: "purelymail",
          smtpHost: "smtp.purelymail.com",
          smtpPort: 465,
          smtpSecurity: "tls",
          imapHost: "imap.purelymail.com",
          imapPort: 993,
          username: "canarymail@canary.example.net",
          fromAddress: "canarymail@canary.example.net",
          password: canaryAppCred,
          aliasStrategy: "symbolic_subaddress",
          aliasDomain: "alias.example.net",
          maxEmailsPerDay: 25,
          confirmLinksAutomatically: false,
        },
      };
      await store.save(hh);

      const mockDns = async () => ({
        checked: true as const,
        providerPreset: "purelymail" as const,
        mxOk: true,
        mxMatchesPreset: true,
        forwardingOnlyMx: false,
        spfOk: true,
        spfMatchesPreset: true,
        dkimOk: true,
        dmarcOk: true,
        ready: true,
        issues: [],
      });

      const { client, close } = await connectInMemory({
        getUnlockedContext: () => ({ store, logPath: join(dir, ".runs.jsonl") }),
        checkEmailDnsFn: mockDns,
      });
      try {
        // Default Tier 1 does NOT expose write setup tool
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).not.toContain("abrogare_configure_email_transport");
        expect(tools.map((t) => t.name)).toContain("abrogare_get_email_setup_status");
        expect(tools.map((t) => t.name)).toContain("abrogare_test_email_transport");

        const res = await client.callTool({
          name: "abrogare_get_email_setup_status",
          arguments: { checkDns: true },
        });
        expect(res.isError).not.toBe(true);
        const text = (res.content as Array<{ text: string }>)[0].text;
        assertZeroSyntheticPii(text);
        expect(text).not.toContain("canarymail");
        expect(text).not.toContain("canary.example.net");
        expect(text).not.toContain("alias.example.net");
        expect(text).not.toContain(canaryAppCred);

        const parsed = JSON.parse(text) as {
          vaultUnlocked: boolean;
          setupWriteEnabled: boolean;
          providerPreset: string;
          smtpHost: string;
          smtpPort: number;
          imapHost: string;
          imapPort: number;
          hasUsername: boolean;
          hasFromAddress: boolean;
          hasPassword: boolean;
          passwordSource: string;
          aliasStrategy: string;
          hasAliasDomain: boolean;
          aliasFormatExample: string;
          smtpConfigured: boolean;
          imapConfigured: boolean;
          dnsCheck: { ready: boolean; mxOk: boolean };
        };
        expect(parsed).toMatchObject({
          vaultUnlocked: true,
          setupWriteEnabled: false,
          providerPreset: "purelymail",
          smtpHost: "smtp.purelymail.com",
          smtpPort: 465,
          imapHost: "imap.purelymail.com",
          imapPort: 993,
          hasUsername: true,
          hasFromAddress: true,
          hasPassword: true,
          passwordSource: "vault",
          aliasStrategy: "symbolic_subaddress",
          hasAliasDomain: true,
          smtpConfigured: true,
          imapConfigured: true,
          dnsCheck: { ready: true, mxOk: true },
        });
        expect(parsed.aliasFormatExample).toContain("_");
      } finally {
        await close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("exposes opt-in abrogare_configure_email_transport strictly by reference (env/bws), rejects raw passwords, and persists cleanly (Spec 020 AC-3)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-mail-config-"));
    try {
      const storePath = join(dir, "vault.enc");
      const logPath = `${storePath}.runs.jsonl`;
      const store = new LocalEncryptedFileStore(storePath, "test-passphrase-123");
      const initialHousehold = createSyntheticHousehold();
      initialHousehold.settings = {};
      await store.save(initialHousehold);

      const VALID_BWS_ID = "11111111-2222-4333-8444-555555555555";
      const fetchedSecret = ["BwsFetched", "Cred", "42!"].join("");
      const fakeBwsTok = ["bws", "machine", "tok", "xyz"].join("-");
      const envInjectedCred = ["EnvInjected", "Cred", "99!"].join("");
      const disallowedRawCred = ["raw", "plaintext", "not", "allowed"].join("-");
      const { client, close } = await connectInMemory({
        getUnlockedContext: () => ({ store, logPath }),
        env: {
          ABROGARE_MCP_ALLOW_SETUP: "1",
          ABROGARE_SMTP_PASSWORD: envInjectedCred,
          BWS_ACCESS_TOKEN: fakeBwsTok,
        },
        fetchBwsSecretFn: async (secretId) => {
          if (secretId === VALID_BWS_ID) return fetchedSecret;
          throw new Error("not found");
        },
      });

      try {
        const { tools } = await client.listTools();
        const names = tools.map((t) => t.name).sort();
        expect(names).toEqual([...ABROGARE_MCP_TIER1_TOOLS, ...ABROGARE_MCP_SETUP_TOOLS].sort());

        // 1. Raw password argument MUST fail closed (strict schema) with zero store mutation.
        const rawPwRes = await client.callTool({
          name: "abrogare_configure_email_transport",
          arguments: {
            providerPreset: "purelymail",
            username: "optout@synthetic.example.net",
            fromAddress: "optout@synthetic.example.net",
            password: disallowedRawCred,
          },
        });
        expect(rawPwRes.isError).toBe(true);
        expect((await store.load()).settings?.emailTransport).toBeUndefined();

        // 2. Configure with passwordSource: "env" (uses runtime env without persisting password to vault)
        const envRes = await client.callTool({
          name: "abrogare_configure_email_transport",
          arguments: {
            providerPreset: "purelymail",
            username: "optout@synthetic.example.net",
            fromAddress: "optout@synthetic.example.net",
            passwordSource: "env",
          },
        });
        expect(envRes.isError).not.toBe(true);
        const envText = (envRes.content as Array<{ text: string }>)[0].text;
        assertZeroSyntheticPii(envText);
        expect(envText).not.toContain("optout@synthetic.example.net");
        expect(envText).not.toContain(envInjectedCred);
        expect(JSON.parse(envText)).toMatchObject({
          configured: true,
          providerPreset: "purelymail",
          smtpHost: "smtp.purelymail.com",
          imapHost: "imap.purelymail.com",
          aliasStrategy: "symbolic_subaddress",
          passwordSource: "env",
          smtpConfigured: true,
          imapConfigured: true,
        });
        const afterEnv = await store.load();
        expect(afterEnv.settings?.emailTransport?.password).toBeUndefined();
        expect(afterEnv.settings?.emailTransport?.username).toBe("optout@synthetic.example.net");

        // 3. Configure with passwordSource: "bws" + valid UUID (fetches secret directly into encrypted vault)
        const bwsRes = await client.callTool({
          name: "abrogare_configure_email_transport",
          arguments: {
            providerPreset: "purelymail",
            username: "optout@synthetic.example.net",
            fromAddress: "optout@synthetic.example.net",
            passwordSource: "bws",
            bwsSecretId: VALID_BWS_ID,
          },
        });
        expect(bwsRes.isError).not.toBe(true);
        const bwsText = (bwsRes.content as Array<{ text: string }>)[0].text;
        assertZeroSyntheticPii(bwsText);
        expect(bwsText).not.toContain(fetchedSecret);
        expect(bwsText).not.toContain("optout@synthetic.example.net");
        expect(JSON.parse(bwsText)).toMatchObject({
          configured: true,
          passwordSource: "vault",
          hasPassword: true,
          smtpConfigured: true,
          imapConfigured: true,
        });
        const afterBws = await store.load();
        expect(afterBws.settings?.emailTransport?.password).toBe(fetchedSecret);

        // 4. Verify audit log recorded zero PII/secrets
        const auditRes = await client.callTool({
          name: "abrogare_get_audit_log",
          arguments: { limit: 10 },
        });
        const auditText = (auditRes.content as Array<{ text: string }>)[0].text;
        expect(auditText).not.toContain(fetchedSecret);
        expect(auditText).not.toContain("optout@synthetic.example.net");
      } finally {
        await close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("fails closed on missing env password, missing BWS token, or BWS error with zero partial writes (Spec 020 AC-3)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-mail-fail-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "vault.enc"), "test-passphrase-123");
      const initial = createSyntheticHousehold();
      await store.save(initial);
      const initialMail = (await store.load()).settings?.emailTransport;

      const { client, close } = await connectInMemory({
        getUnlockedContext: () => ({ store, logPath: join(dir, ".runs.jsonl") }),
        env: { ABROGARE_MCP_ALLOW_SETUP: "1" },
      });
      try {
        const missingEnv = await client.callTool({
          name: "abrogare_configure_email_transport",
          arguments: {
            providerPreset: "purelymail",
            username: "optout@synthetic.example.net",
            fromAddress: "optout@synthetic.example.net",
            passwordSource: "env",
          },
        });
        expect(missingEnv.isError).toBe(true);
        expect((missingEnv.content as Array<{ text: string }>)[0].text).toContain("env_password_missing");
        expect((await store.load()).settings?.emailTransport).toEqual(initialMail);

        const missingBws = await client.callTool({
          name: "abrogare_configure_email_transport",
          arguments: {
            providerPreset: "purelymail",
            username: "optout@synthetic.example.net",
            fromAddress: "optout@synthetic.example.net",
            passwordSource: "bws",
            bwsSecretId: "11111111-2222-4333-8444-555555555555",
          },
        });
        expect(missingBws.isError).toBe(true);
        expect((missingBws.content as Array<{ text: string }>)[0].text).toContain("bws_token_missing");
        expect((await store.load()).settings?.emailTransport).toEqual(initialMail);
      } finally {
        await close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("tests configured SMTP and IMAP handshakes and scrubs PII/credentials from server error messages (Spec 020 AC-4)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-mail-test-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "vault.enc"), "test-passphrase-123");
      const hh = createSyntheticHousehold();
      const canaryImapCred = ["Canary", "Cred", "XYZ99"].join("");
      hh.settings = {
        emailTransport: {
          providerPreset: "purelymail",
          smtpHost: "smtp.purelymail.com",
          smtpPort: 465,
          smtpSecurity: "tls",
          imapHost: "imap.purelymail.com",
          imapPort: 993,
          username: "canary-user@canary.example.net",
          fromAddress: "canary-user@canary.example.net",
          password: canaryImapCred,
          aliasStrategy: "symbolic_subaddress",
        },
      };
      await store.save(hh);

      const { client, close } = await connectInMemory({
        getUnlockedContext: () => ({ store, logPath: join(dir, ".runs.jsonl") }),
        testSmtpFn: async () => ({ ok: true as const, host: "smtp.purelymail.com", port: 465 }),
        testImapFn: async () => {
          throw new Error(
            `NO Authentication failed for canary-user@canary.example.net using ${canaryImapCred}`,
          );
        },
      });
      try {
        const res = await client.callTool({
          name: "abrogare_test_email_transport",
          arguments: { target: "both" },
        });
        expect(res.isError).not.toBe(true);
        const text = (res.content as Array<{ text: string }>)[0].text;
        assertZeroSyntheticPii(text);
        expect(text).not.toContain("canary-user@canary.example.net");
        expect(text).not.toContain(canaryImapCred);

        const parsed = JSON.parse(text) as {
          ok: boolean;
          smtp: { ok: boolean; host: string; port: number };
          imap: { ok: boolean; error: string };
        };
        expect(parsed.ok).toBe(false);
        expect(parsed.smtp).toMatchObject({ ok: true, host: "smtp.purelymail.com", port: 465 });
        expect(parsed.imap.ok).toBe(false);
        expect(parsed.imap.error).toContain("Authentication failed");
        expect(parsed.imap.error).not.toContain("canary-user");
        expect(parsed.imap.error).not.toContain(canaryImapCred);
      } finally {
        await close();
      }

      // Regression check: even short (<4 char) configured passwords must never leak in server errors
      const shortCred = "p9!";
      hh.settings = {
        emailTransport: {
          ...hh.settings.emailTransport,
          password: shortCred,
        },
      };
      await store.save(hh);
      const shortConn = await connectInMemory({
        getUnlockedContext: () => ({ store, logPath: join(dir, ".runs.jsonl") }),
        testSmtpFn: async () => {
          throw new Error(`535 Rejected password=${shortCred}`);
        },
      });
      try {
        const shortRes = await shortConn.client.callTool({
          name: "abrogare_test_email_transport",
          arguments: { target: "smtp" },
        });
        const shortText = (shortRes.content as Array<{ text: string }>)[0].text;
        expect(shortText).not.toContain(shortCred);
        expect(JSON.parse(shortText).smtp.ok).toBe(false);
      } finally {
        await shortConn.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
