import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import type { Page } from "playwright";
import { launchStealthBrowserPage } from "../browser.js";
import {
  getBrokerAdapter,
  listBrokerIds,
} from "../brokers/registry.js";
import { resolveActiveTierBCatalog, resolveBrokerTarget } from "../brokers/catalog.js";
import { isBrokerExcluded } from "../people/catalog-commands.js";
import { runRemoval } from "../brokers/engine.js";
import { BrokerThrottler } from "../brokers/throttler.js";
import type { BrokerAdapter } from "../brokers/types.js";
import {
  getBuiltinSolverUnavailableReason,
  isBuiltinSolverAvailable,
  isBuiltinSolverEnabled,
} from "../builtin-solver.js";
import {
  fetchBrokerRepliesViaImap,
  testImapConnection,
  type FetchedImapReply,
  type ImapReplyQuery,
  type ImapTransportConfig,
} from "../email/imap-transport.js";
import { testSmtpConnection, type SmtpTransportConfig } from "../email/smtp-transport.js";
import { MAIL_PROVIDER_PRESETS, type EmailAliasStrategy } from "../email/aliases.js";
import {
  checkEmailDomainDns,
  type CheckEmailDomainDnsOptions,
  type EmailDnsReadinessResult,
} from "../email/dns-check.js";
import {
  BwsSecretFetchError,
  fetchBwsSecretValue,
  isValidBwsSecretId,
  type FetchBwsSecretOptions,
} from "../email/bws-secret.js";
import { syncBrokerRepliesViaImap } from "../email/email-service.js";
import { buildReplyAttributionContext } from "../email/reply-attribution.js";
import { readAppEnv } from "../env.js";
import { JsonlRunLogger, sanitizeErrorText } from "../logging/run-logger.js";
import {
  resolveEffectiveSettings,
  resolveEmailTransportRuntimeConfig,
  updateHouseholdSettings,
  type EmailTransportSettingsPatch,
} from "../people/settings.js";
import { saveReplySync } from "../people/reply-review-commands.js";
import { MATCH_CONFIDENCE_THRESHOLD } from "../brokers/matching.js";
import type { PeopleStore } from "../people/store.js";
import type { Household, PersonRecord } from "../people/types.js";
import { countDueBrokerPairs, getRecheckIntervalDays, isDue } from "../scheduling/scheduler.js";
import { summarizeHouseholdCompliance } from "../email/cppa-compliance.js";
import { buildHouseholdDashboard } from "../dashboard/summary.js";
import { buildZeroPiiProgressDigest } from "../verification/progress-digest.js";
import {
  McpPiiBoundaryError,
  assertNoPiiInMcpOutput,
  buildOpaquePersonMap,
  collectHouseholdPiiTokens,
  sanitizeAuditEvidenceForMcp,
  sanitizeEmailRequestForMcp,
  scoreToBand,
  type MatchScoreBand,
} from "./pii-boundary.js";

/**
 * Exhaustive list of Tier 1 PII-free MCP tools exposed by Abrogare (Spec 004, Spec 020).
 * Tier 2 (PII-bearing match review, email dispatch, and opt-out submission) is
 * intentionally excluded so external LLMs cannot exfiltrate household PII or
 * perform irreversible external broker actions.
 */
export const ABROGARE_MCP_TIER1_TOOLS = [
  "abrogare_list_brokers",
  "abrogare_get_system_status",
  "abrogare_get_email_setup_status",
  "abrogare_test_email_transport",
  "abrogare_get_dashboard_summary",
  "abrogare_get_progress_digest",
  "abrogare_get_audit_log",
  "abrogare_run_due_checks",
  "abrogare_sync_email_replies",
] as const;

/**
 * Opt-in setup tools registered ONLY when `ABROGARE_MCP_ALLOW_SETUP=1`
 * (or legacy `OPTOUTOS_MCP_ALLOW_SETUP=1`) is explicitly set (Spec 020).
 * Credentials are strictly reference-only (`env` or `bwsSecretId`); raw
 * passwords are never accepted or emitted.
 */
export const ABROGARE_MCP_SETUP_TOOLS = ["abrogare_configure_email_transport"] as const;

export function isMcpSetupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = readAppEnv("MCP_ALLOW_SETUP", env)?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export const MCP_MAX_TOOL_INPUT_ELEMENTS = 1000;

export interface UnlockedMcpContext {
  store: PeopleStore;
  logPath: string;
}

export interface AbrogareMcpDeps {
  /** Returns the unlocked household store + run-log path, or null when locked. */
  getUnlockedContext: () => UnlockedMcpContext | null;
  /** Optional fallback run-log path readable even while the vault is locked. */
  getLockedLogPath?: () => string | null;
  /** Optional broker adapter override for deterministic tests. */
  getAdapter?: (brokerId: string) => BrokerAdapter | undefined;
  /** Optional Playwright page provider override for deterministic tests. */
  withBrowserPage?: <T>(fn: (page: Page) => Promise<T>) => Promise<T>;
  /**
   * Runs before each reply check, for example to record letters that got no clear answer.
   * `target` limits it to the member and broker that the check is about.
   */
  beforeReplyCheck?: (target: { personId?: string; brokerId?: string }) => Promise<void>;
  /** Optional IMAP fetcher override for deterministic tests. */
  fetchImapRepliesFn?: (
    config: ImapTransportConfig,
    query: ImapReplyQuery,
  ) => Promise<FetchedImapReply[]>;
  /** Optional SMTP handshake verifier override for deterministic tests. */
  testSmtpFn?: (config: SmtpTransportConfig) => Promise<{ ok: true; host: string; port: number }>;
  /** Optional IMAP handshake verifier override for deterministic tests. */
  testImapFn?: (
    config: ImapTransportConfig,
  ) => Promise<{ ok: true; host: string; port: number; mailbox: string }>;
  /** Optional DNS readiness checker override for deterministic tests. */
  checkEmailDnsFn?: (options: CheckEmailDomainDnsOptions) => Promise<EmailDnsReadinessResult>;
  /** Optional BWS secret fetcher override for deterministic tests. */
  fetchBwsSecretFn?: (secretId: string, options?: FetchBwsSecretOptions) => Promise<string>;
  /** Runs a vault update in the lock shared with the app's other vault updates. */
  serializeSave?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Optional shared broker throttler instance. */
  throttler?: BrokerThrottler;
  /** Optional clock override for deterministic tests. */
  now?: () => Date;
  /** Optional environment override for status inspection. */
  env?: NodeJS.ProcessEnv;
}

function textResult(payload: unknown): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function errorResult(code: string, message: string): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: code, message: sanitizeErrorText(message) }),
      },
    ],
  };
}

function safePayloadResult<T>(payload: T, household: Household | null): {
  isError?: true;
  content: Array<{ type: "text"; text: string }>;
} {
  try {
    const checked = assertNoPiiInMcpOutput(payload, household);
    return textResult(checked);
  } catch (err) {
    if (err instanceof McpPiiBoundaryError) {
      return errorResult(
        "pii_boundary_blocked",
        "Response blocked by Abrogare PII boundary guard.",
      );
    }
    return errorResult("internal_error", "Unexpected error while validating MCP output.");
  }
}

async function defaultWithBrowserPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
  const session = await launchStealthBrowserPage();
  try {
    return await fn(session.page);
  } finally {
    await session.close();
  }
}

async function recordBrokerRunSummary(
  store: PeopleStore,
  personId: string,
  brokerId: string,
  lastRunAt: string,
  lastStatus: string,
): Promise<void> {
  await store.update((household) => {
    const people: PersonRecord[] = household.people.map((p) => {
      if (p.id !== personId) return p;
      const prev = p.brokerRunHistory[brokerId];
      return {
        ...p,
        brokerRunHistory: {
          ...p.brokerRunHistory,
          [brokerId]: {
            ...prev,
            lastRunAt,
            lastStatus,
          },
        },
      };
    });
    return { ...household, people };
  });
}

const EMAIL_SCRUB_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi;

function describeAliasFormatExample(strategy: EmailAliasStrategy): string {
  switch (strategy) {
    case "symbolic_subaddress":
      return "<user>_<broker>@<domain>";
    case "plus_subaddress":
      return "<user>+<broker>@<domain>";
    case "domain_prefix":
      return "<prefix>-<broker>@<domain>";
    case "none":
    default:
      return "<user>@<domain>";
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Scrubs SMTP/IMAP server error messages before returning them across MCP so
 * verbose auth rejections echoing usernames, emails, or passwords (including
 * short 1–3 character passwords) never leak PII or credentials.
 */
function scrubMailTransportError(
  raw: string,
  household: Household | null,
  extraSecrets: Array<string | undefined | null> = [],
  credentials: Array<string | undefined | null> = [],
): string {
  // Check explicit passwords/credentials of ANY non-empty length first.
  for (const cred of credentials) {
    const cleaned = cred?.trim();
    if (!cleaned) continue;
    if (cleaned.length < 4) {
      const boundaryRe = new RegExp(
        `(?:^|[\\s:'"=(\\[<,/])${escapeRegExp(cleaned)}(?:$|[\\s:'")\\],;!?/])`,
        "i",
      );
      if (boundaryRe.test(raw) || (cleaned.length >= 2 && raw.toLowerCase().includes(cleaned.toLowerCase()))) {
        return "Mail server rejected request (error details redacted to protect credentials).";
      }
    }
  }

  let out = sanitizeErrorText(raw).replace(EMAIL_SCRUB_RE, "[redacted-email]");
  const sensitive = new Set<string>();
  for (const s of [...extraSecrets, ...credentials]) {
    const cleaned = s?.trim();
    if (cleaned && cleaned.length >= 4) sensitive.add(cleaned);
  }
  if (household) {
    for (const tok of collectHouseholdPiiTokens(household)) {
      if (tok.length >= 4) sensitive.add(tok);
    }
  }
  // Sort longest-first so compound secrets redact cleanly before shorter substrings.
  for (const secret of Array.from(sensitive).sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRegExp(secret), "gi"), "[redacted]");
  }
  return out.slice(0, 200);
}

function buildEmailSetupStatusPayload(
  household: Household | null,
  vaultUnlocked: boolean,
  env: NodeJS.ProcessEnv,
  dnsCheck?: EmailDnsReadinessResult | { checked: false; reason: string },
) {
  const effective = resolveEffectiveSettings(household?.settings, env);
  const mail = effective.emailTransport;
  const savedMail = household?.settings?.emailTransport;
  const setupWriteEnabled = isMcpSetupEnabled(env);
  const passwordSource: "vault" | "env" | "none" = savedMail?.password
    ? "vault"
    : readAppEnv("SMTP_PASSWORD", env)?.trim()
      ? "env"
      : "none";

  return {
    vaultUnlocked,
    setupWriteEnabled,
    providerPreset: mail.providerPreset,
    smtpHost: mail.smtpHost,
    smtpPort: mail.smtpPort,
    smtpSecurity: mail.smtpSecurity,
    imapHost: mail.imapHost,
    imapPort: mail.imapPort,
    imapMailbox: "INBOX",
    hasUsername: Boolean(mail.username),
    hasFromAddress: Boolean(mail.fromAddress),
    hasPassword: mail.hasPassword,
    hasImapPassword: mail.hasImapPassword,
    passwordSource,
    aliasStrategy: mail.aliasStrategy,
    hasAliasDomain: Boolean(mail.aliasDomain),
    hasAliasPrefix: Boolean(savedMail?.aliasPrefix || readAppEnv("MAIL_ALIAS_PREFIX", env)),
    aliasFormatExample: describeAliasFormatExample(mail.aliasStrategy),
    maxEmailsPerDay: mail.maxEmailsPerDay,
    confirmLinksAutomatically: mail.confirmLinksAutomatically,
    smtpConfigured: mail.smtpConfigured,
    imapConfigured: mail.imapConfigured,
    ...(setupWriteEnabled
      ? {}
      : {
          setupHint:
            "Set ABROGARE_MCP_ALLOW_SETUP=1 to enable reference-only email setup via abrogare_configure_email_transport.",
        }),
    ...(dnsCheck ? { dnsCheck } : {}),
  };
}

function extractDomainFromEmail(email: string | undefined | null): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  return email.slice(at + 1).trim().toLowerCase() || null;
}

/**
 * Constructs a fresh, Tier 1 strictly PII-free Abrogare `McpServer`.
 * For HTTP Streamable transports, callers MUST invoke this per request so no
 * session state is shared across clients (CVE-2026-111767 / CVE-2026-111768).
 */
export function createAbrogareMcpServer(deps: AbrogareMcpDeps): McpServer {
  const server = new McpServer(
    {
      name: "abrogare",
      version: "0.0.1",
    },
    {
      maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS,
    },
  );

  const resolveAdapter = deps.getAdapter ?? getBrokerAdapter;
  const withBrowserPage = deps.withBrowserPage ?? defaultWithBrowserPage;
  const getNow = deps.now ?? (() => new Date());
  const env = deps.env ?? process.env;
  const throttler = deps.throttler ?? new BrokerThrottler({ now: () => getNow().getTime() });
  const checkEmailDnsFn = deps.checkEmailDnsFn ?? checkEmailDomainDns;
  const testSmtpFn = deps.testSmtpFn ?? testSmtpConnection;
  const testImapFn = deps.testImapFn ?? testImapConnection;
  const fetchBwsSecretFn = deps.fetchBwsSecretFn ?? fetchBwsSecretValue;

  // 1. abrogare_list_brokers (zero PII; works locked or unlocked)
  server.registerTool(
    "abrogare_list_brokers",
    {
      title: "List Registered Data Brokers",
      description:
        "Lists all registered Abrogare data broker adapters and their search, opt-out, and verified compliance-email capabilities. Contains zero PII and works even when the vault is locked.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = deps.getUnlockedContext();
      const household = ctx ? await ctx.store.load() : null;
      const tierBCatalog = resolveActiveTierBCatalog(household);
      const brokers = listBrokerIds().map((brokerId) => {
        const adapter = resolveAdapter(brokerId);
        return {
          brokerId,
          brokerName: adapter?.brokerName ?? brokerId,
          method: adapter?.method ?? "form",
          searchSupported: typeof adapter?.search === "function",
          searchCapability: adapter?.searchCapability ?? "blocked_manual",
          optOutCapability: adapter?.optOutCapability ?? "manual_captcha",
          complianceEmail: adapter?.complianceEmail ?? null,
          sharedPortalFamily: adapter?.sharedPortalFamily ?? null,
          recheckIntervalDays: getRecheckIntervalDays(brokerId),
        };
      });
      const catalogSummary = {
        tierACount: brokers.length,
        tierBCount: tierBCatalog.recordCount,
        tierBEmailableCount: tierBCatalog.entries.filter((e) => Boolean(e.complianceEmail)).length,
        tierBLastModified: tierBCatalog.lastModified,
        stateCounts: {
          ca: tierBCatalog.entries.filter((e) => e.registries.includes("ca")).length,
          tx: tierBCatalog.entries.filter((e) => e.registries.includes("tx")).length,
          or: tierBCatalog.entries.filter((e) => e.registries.includes("or")).length,
          vt: tierBCatalog.entries.filter((e) => e.registries.includes("vt")).length,
          multiState: tierBCatalog.entries.filter((e) => e.registries.length >= 2).length,
        },
        priorityCounts: {
          critical: tierBCatalog.entries.filter((e) => e.priorityTier === "critical").length,
          high: tierBCatalog.entries.filter((e) => e.priorityTier === "high").length,
          standard: tierBCatalog.entries.filter((e) => e.priorityTier === "standard").length,
          low: tierBCatalog.entries.filter((e) => e.priorityTier === "low").length,
        },
        breachedCount: tierBCatalog.entries.filter(
          (e) => (e.txDisclosures?.securityBreaches ?? 0) > 0,
        ).length,
        childDataCount: tierBCatalog.entries.filter(
          (e) => e.disclosures.minors || Boolean(e.txDisclosures?.dataOfKnownChild),
        ).length,
        cascadeHubCount: tierBCatalog.entries.filter((e) => Boolean(e.parentFamilyId)).length,
        sources: (tierBCatalog.sources ?? []).map((src) => ({
          state: src.state,
          agency: src.agency,
          status: src.status,
          lastModified: src.lastModified,
          rawRecordCount: src.rawRecordCount,
        })),
        customBrokerCount: household ? (household.customBrokers?.length ?? 0) : null,
        excludedBrokerCount: household ? (household.excludedBrokers?.length ?? 0) : null,
      };
      return safePayloadResult({ count: brokers.length, brokers, catalogSummary }, household);
    },
  );

  // 2. abrogare_get_system_status (zero PII; works locked or unlocked)
  server.registerTool(
    "abrogare_get_system_status",
    {
      title: "Get Abrogare System Status",
      description:
        "Reports vault lock state, built-in and external anti-bot solver readiness, and boolean email transport readiness without exposing credentials, URLs, or PII.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = deps.getUnlockedContext();
      let household: Household | null = null;
      if (ctx) {
        household = await ctx.store.load();
      }
      const effective = resolveEffectiveSettings(household?.settings, env);
      const mailRuntime = resolveEmailTransportRuntimeConfig(household?.settings, env);
      const builtinEnabled = household?.settings?.builtinSolverEnabled ?? isBuiltinSolverEnabled(env);
      const payload = {
        tier: "tier1_pii_free" as const,
        vaultUnlocked: ctx !== null,
        brokerCount: listBrokerIds().length,
        peopleCount: household ? household.people.length : null,
        solvers: {
          builtinEnabled,
          builtinAvailable: isBuiltinSolverAvailable(),
          builtinUnavailableReason: getBuiltinSolverUnavailableReason() ?? null,
          externalFlaresolverrConfigured: Boolean(effective.flaresolverrUrl),
          externalTurnstileConfigured: Boolean(effective.turnstileSolverUrl),
        },
        emailTransport: {
          smtpConfigured: mailRuntime.smtpConfigured,
          imapConfigured: mailRuntime.imapConfigured,
        },
      };
      return safePayloadResult(payload, household);
    },
  );

  // 3. abrogare_get_dashboard_summary (strictly opaque person keys; zero PII)
  server.registerTool(
    "abrogare_get_dashboard_summary",
    {
      title: "Get PII-Free Household Dashboard Summary",
      description:
        "Summarizes per-broker coverage, due re-checks, and statutory email request deadlines across household members identified strictly by opaque keys (person_1, person_2, ...) with zero PII.",
      inputSchema: z
        .object({
          personKey: z
            .string()
            .regex(/^person_[1-9]\d{0,3}$/)
            .optional()
            .describe("Optional opaque person key such as person_1."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ personKey }) => {
      const ctx = deps.getUnlockedContext();
      if (!ctx) {
        return errorResult("vault_locked", "Household vault is locked; unlock Abrogare first.");
      }
      const household = await ctx.store.load();
      const now = getNow();
      const personMap = buildOpaquePersonMap(household);
      const brokerIds = listBrokerIds();

      let overdueEmailRequests = 0;
      let totalDueChecks = 0;

      const peopleSummaries = [];
      for (const person of household.people) {
        const opaque = personMap.get(person.id);
        if (!opaque) continue;
        if (personKey && opaque.personKey !== personKey) continue;

        const statusCounts: Record<string, number> = {};
        let dueBrokersCount = 0;
        const brokers = brokerIds.map((brokerId) => {
          const history = person.brokerRunHistory[brokerId];
          const due = isDue(person, brokerId, now);
          if (due) {
            dueBrokersCount += 1;
            totalDueChecks += 1;
          }
          const lastStatus = history?.lastStatus ?? "never_run";
          statusCounts[lastStatus] = (statusCounts[lastStatus] ?? 0) + 1;

          const emailReq = history?.emailRequest
            ? sanitizeEmailRequestForMcp(history.emailRequest, now)
            : null;
          if (emailReq?.isOverdue) {
            overdueEmailRequests += 1;
          }

          return {
            brokerId,
            lastRunAt: history?.lastRunAt ?? null,
            lastStatus,
            isDue: due,
            recheckIntervalDays: getRecheckIntervalDays(brokerId),
            emailRequest: emailReq,
          };
        });

        const tierASet = new Set(brokerIds);
        let tierBTracked = 0;
        let customTracked = 0;
        let registryPending = 0;
        let registryDone = 0;
        let registryOverdue = 0;
        for (const [trackedId, history] of Object.entries(person.brokerRunHistory)) {
          if (tierASet.has(trackedId) || !history.emailRequest) continue;
          const sanitized = sanitizeEmailRequestForMcp(history.emailRequest, now);
          if (trackedId.startsWith("custom-")) {
            customTracked += 1;
          } else {
            tierBTracked += 1;
          }
          if (
            sanitized.state === "done_claimed" ||
            sanitized.state === "no_record"
          ) {
            registryDone += 1;
          } else {
            registryPending += 1;
          }
          if (sanitized.isOverdue) {
            registryOverdue += 1;
            overdueEmailRequests += 1;
          }
        }

        peopleSummaries.push({
          personKey: opaque.personKey,
          personRef: opaque.personRef,
          dueBrokersCount,
          statusCounts,
          brokers,
          registryRequests: {
            totalTracked: tierBTracked + customTracked,
            tierBTracked,
            customTracked,
            pendingCount: registryPending,
            doneCount: registryDone,
            overdueCount: registryOverdue,
          },
        });
      }

      if (personKey && peopleSummaries.length === 0) {
        return errorResult("person_not_found", "Requested opaque personKey was not found.");
      }

      const effective = resolveEffectiveSettings(household.settings);
      const activeSchedulerBrokers =
        effective.scheduler.includeBrokerIds.length > 0
          ? brokerIds.filter((id) => effective.scheduler.includeBrokerIds.includes(id))
          : brokerIds;
      const duePairsCount = countDueBrokerPairs(
        household,
        activeSchedulerBrokers,
        now,
        effective.scheduler.recheckIntervalDays,
      );

      const filteredHousehold = personKey
        ? {
            ...household,
            people: household.people.filter(
              (person) => personMap.get(person.id)?.personKey === personKey,
            ),
          }
        : household;
      const compliance = summarizeHouseholdCompliance(filteredHousehold, now);
      const dashboard = buildHouseholdDashboard(filteredHousehold, {
        tierABrokerIds: brokerIds,
        recheckIntervalDays: effective.scheduler.recheckIntervalDays,
        now,
      });

      return safePayloadResult(
        {
          generatedAt: now.toISOString(),
          peopleCount: peopleSummaries.length,
          brokerCount: brokerIds.length,
          totalDueChecks,
          overdueEmailRequests,
          pipeline: dashboard.pipeline,
          needsYou: {
            total: dashboard.totals.needsYou,
            bySeverity: dashboard.needsYouBySeverity,
            byCategory: dashboard.needsYouByCategory,
          },
          compliance,
          scheduler: {
            enabled: effective.scheduler.enabled,
            tickIntervalMinutes: effective.scheduler.tickIntervalMinutes,
            recheckIntervalDays: effective.scheduler.recheckIntervalDays,
            syncImapReplies: effective.scheduler.syncImapReplies,
            keepRunningWhenLocked: effective.scheduler.keepRunningWhenLocked,
            duePairsCount,
          },
          people: peopleSummaries,
        },
        household,
      );
    },
  );

  // 4. abrogare_get_audit_log (non-PII JSONL run history)
  server.registerTool(
    "abrogare_get_audit_log",
    {
      title: "Read Non-PII Audit Run Log",
      description:
        "Reads the most recent non-PII run audit entries from Abrogare's JSONL log, mapping store person IDs to opaque person keys.",
      inputSchema: z
        .object({
          limit: z.number().int().min(1).max(100).default(25),
          brokerId: z
            .string()
            .regex(/^[a-z0-9_-]{1,64}$/)
            .optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, brokerId }) => {
      const ctx = deps.getUnlockedContext();
      const logPath = ctx?.logPath ?? deps.getLockedLogPath?.() ?? null;
      if (!logPath) {
        return errorResult("vault_locked", "Audit log path unavailable while vault is locked.");
      }

      let household: Household | null = null;
      let personMap = new Map<string, { personKey: string; personRef: string }>();
      if (ctx) {
        household = await ctx.store.load();
        personMap = buildOpaquePersonMap(household);
      }

      if (brokerId && brokerId.startsWith("custom-")) {
        return errorResult(
          "invalid_broker_id",
          "Filtering by individual custom broker IDs is prohibited on Tier 1 MCP; use 'custom_broker' instead.",
        );
      }

      const logger = new JsonlRunLogger(logPath);
      const allEntries = await logger.readAll();
      const normalized = allEntries.map((entry) => ({
        entry,
        safeBroker: entry.broker.startsWith("custom-") ? "custom_broker" : entry.broker,
      }));
      const filtered = brokerId
        ? normalized.filter((item) => item.safeBroker === brokerId)
        : normalized;
      const sliced = filtered.slice(-limit).reverse();

      const entries = sliced.map(({ entry, safeBroker }) => {
        const mapped = personMap.get(entry.personId);
        return {
          personKey: mapped?.personKey ?? `ref_${entry.personId.slice(0, 8)}`,
          broker: safeBroker,
          status: entry.status,
          timestamp: entry.timestamp,
          evidence: sanitizeAuditEvidenceForMcp(entry.evidence),
          error: entry.error ? sanitizeErrorText(entry.error) : null,
        };
      });

      return safePayloadResult({ count: entries.length, entries }, household);
    },
  );

  // 5. abrogare_run_due_checks (HARDCODED dryRun: true; zero PII in results)
  server.registerTool(
    "abrogare_run_due_checks",
    {
      title: "Run Dry-Run Due Broker Checks",
      description:
        "Runs search-only (dryRun: true enforced) due checks for one opaque person key or all household members, returning only aggregate candidate counts and confidence bands with zero PII. Never submits opt-out forms or sends emails.",
      inputSchema: z
        .object({
          personKey: z
            .string()
            .regex(/^person_[1-9]\d{0,3}$/)
            .optional(),
          brokerIds: z
            .array(z.string().regex(/^[a-z0-9_-]{1,64}$/))
            .max(32)
            .optional(),
          force: z.boolean().default(false),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ personKey, brokerIds, force }) => {
      const ctx = deps.getUnlockedContext();
      if (!ctx) {
        return errorResult("vault_locked", "Household vault is locked; unlock Abrogare first.");
      }

      const household = await ctx.store.load();
      const effectiveSettings = resolveEffectiveSettings(household.settings, process.env);
      const now = getNow();
      const personMap = buildOpaquePersonMap(household);
      const registeredSet = new Set(listBrokerIds());

      const targetBrokerIds = brokerIds && brokerIds.length > 0
        ? brokerIds.filter((id) => registeredSet.has(id))
        : listBrokerIds();

      if (brokerIds && brokerIds.length > 0 && targetBrokerIds.length !== brokerIds.length) {
        return errorResult("invalid_broker_id", "One or more requested brokerIds are not registered.");
      }

      const targetPeople = household.people.filter((p) => {
        const opaque = personMap.get(p.id);
        return opaque && (!personKey || opaque.personKey === personKey);
      });

      if (personKey && targetPeople.length === 0) {
        return errorResult("person_not_found", "Requested opaque personKey was not found.");
      }

      const results: Array<{
        personKey: string;
        brokerId: string;
        status: string;
        candidatesFound: number;
        eligibleMatchCount: number;
        bestScoreBand: MatchScoreBand;
        skippedDueReason?: string;
        error?: string;
      }> = [];

      const logger = new JsonlRunLogger(ctx.logPath);

      await withBrowserPage(async (page) => {
        for (const person of targetPeople) {
          const opaque = personMap.get(person.id)!;

          for (const brokerId of targetBrokerIds) {
            const adapter = resolveAdapter(brokerId);
            if (!adapter) continue;

            if (isBrokerExcluded(household, brokerId)) {
              results.push({
                personKey: opaque.personKey,
                brokerId,
                status: "skipped_excluded",
                candidatesFound: 0,
                eligibleMatchCount: 0,
                bestScoreBand: "none",
                skippedDueReason: "excluded",
              });
              continue;
            }

            if (!force && !isDue(person, brokerId, now)) {
              results.push({
                personKey: opaque.personKey,
                brokerId,
                status: "skipped_not_due",
                candidatesFound: 0,
                eligibleMatchCount: 0,
                bestScoreBand: "none",
                skippedDueReason: "not_due",
              });
              continue;
            }

            try {
              const run = await runRemoval(
                adapter,
                page,
                { ...person, relatives: [] },
                {
                  dryRun: true, // HARDCODED: Tier 1 MCP NEVER submits opt-outs.
                  strictNameOnlySearch: effectiveSettings.strictNameOnlySearch,
                  dismissedCandidates: person.dismissedCandidates,
                  throttler,
                },
              );

              const scored = run.scoredCandidates ?? [];
              const candidatesFound = scored.length;
              const eligibleMatchCount = scored.filter(
                (m) => !m.dismissed && m.score >= MATCH_CONFIDENCE_THRESHOLD,
              ).length;
              const topScore = scored.reduce(
                (max, m) => (m.dismissed ? max : Math.max(max, m.score)),
                0,
              );

              await recordBrokerRunSummary(
                ctx.store,
                person.id,
                brokerId,
                run.timestamp,
                run.status,
              );
              await logger.record({ personId: person.id, result: run }).catch(() => undefined);

              results.push({
                personKey: opaque.personKey,
                brokerId,
                status: run.status,
                candidatesFound,
                eligibleMatchCount,
                bestScoreBand: scoreToBand(topScore),
              });
            } catch (err) {
              results.push({
                personKey: opaque.personKey,
                brokerId,
                status: "error",
                candidatesFound: 0,
                eligibleMatchCount: 0,
                bestScoreBand: "none",
                error: sanitizeErrorText(err instanceof Error ? err.message : String(err)),
              });
            }
          }
        }
      });

      return safePayloadResult(
        {
          dryRun: true,
          checkedAt: now.toISOString(),
          resultsCount: results.length,
          results,
        },
        household,
      );
    },
  );

  // 6. abrogare_sync_email_replies (read-only IMAPS reply classification; zero PII)
  server.registerTool(
    "abrogare_sync_email_replies",
    {
      title: "Sync Broker Email Replies via IMAP",
      description:
        "Polls configured IMAPS inbox for replies to previously tracked deletion requests, classifies their status, and returns strictly non-PII state transitions keyed by opaque personKey, brokerId, and request ref. Replies that could be about more than one request change nothing and are only counted, because the user has to choose in Abrogare.",
      inputSchema: z
        .object({
          personKey: z
            .string()
            .regex(/^person_[1-9]\d{0,3}$/)
            .optional(),
          brokerId: z
            .string()
            .regex(/^[a-z0-9_-]{1,64}$/)
            .optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ personKey, brokerId }) => {
      const ctx = deps.getUnlockedContext();
      if (!ctx) {
        return errorResult("vault_locked", "Household vault is locked; unlock Abrogare first.");
      }

      const personId = personKey
        ? [...buildOpaquePersonMap(await ctx.store.load())].find(([, opaque]) => opaque.personKey === personKey)?.[0]
        : undefined;
      // An unknown member has no letters to look for.
      if (!personKey || personId) {
        await deps.beforeReplyCheck?.({ ...(personId ? { personId } : {}), ...(brokerId ? { brokerId } : {}) });
      }
      const household = await ctx.store.load();
      const mailRuntime = resolveEmailTransportRuntimeConfig(household.settings, env);
      if (!mailRuntime.imapConfigured) {
        return errorResult(
          "imap_not_configured",
          "IMAP reply polling is not configured in Abrogare settings.",
        );
      }

      const now = getNow();
      const personMap = buildOpaquePersonMap(household);
      const fetchFn = deps.fetchImapRepliesFn ?? fetchBrokerRepliesViaImap;
      const logger = new JsonlRunLogger(ctx.logPath);
      const attributionFor = (current: Household) =>
        buildReplyAttributionContext(
          current,
          (id, latest) => resolveBrokerTarget(id, latest, resolveAdapter)?.complianceEmail,
        );
      let attribution = attributionFor(household);

      let checkedRequests = 0;
      let updatedCount = 0;
      let unclearRepliesCount = 0;
      const updates: Array<{
        personKey: string;
        brokerId: string;
        ref: string;
        newRepliesCount: number;
        previousState: string;
        newState: string;
        replyCategory: string | null;
      }> = [];

      for (const person of household.people) {
        const opaque = personMap.get(person.id);
        if (!opaque) continue;
        // The keys are numbered again if a member was removed during the search above.
        if (personKey && person.id !== personId) continue;

        for (const [entryBrokerId, history] of Object.entries(person.brokerRunHistory)) {
          if (brokerId && entryBrokerId !== brokerId) continue;
          const existing = history.emailRequest;
          if (!existing) continue;
          const adapter = resolveAdapter(entryBrokerId);
          if (!adapter?.complianceEmail) continue;

          checkedRequests += 1;
          const synced = await syncBrokerRepliesViaImap({
            transport: mailRuntime,
            brokerComplianceEmail: adapter.complianceEmail,
            personId: person.id,
            brokerId: entryBrokerId,
            existingRequest: existing,
            attribution,
            now,
            fetchFn,
          });
          const persist = () =>
            saveReplySync(ctx.store, {
              personId: person.id,
              brokerId: entryBrokerId,
              basedOn: existing,
              synced,
              now,
            });
          const saved = await (deps.serializeSave ? deps.serializeSave(persist) : persist());
          if (saved.household) attribution = attributionFor(saved.household);
          unclearRepliesCount += saved.newQuestions;

          if (saved.requestSaved && synced.classification) {
            updatedCount += 1;
            await logger
              .record({
                personId: person.id,
                result: {
                  broker: entryBrokerId,
                  status: "submitted",
                  timestamp: synced.updatedRequest.lastUpdatedAt,
                  evidence: {
                    method: "email",
                    transport: "imap",
                    replyClass: synced.classification.category,
                    ref: existing.ref,
                  },
                },
              })
              .catch(() => undefined);

            updates.push({
              personKey: opaque.personKey,
              brokerId: entryBrokerId,
              ref: existing.ref,
              newRepliesCount: synced.newRepliesCount,
              previousState: existing.state,
              newState: synced.updatedRequest.state,
              replyCategory: synced.classification.category,
            });
          }
        }
      }

      return safePayloadResult(
        {
          syncedAt: now.toISOString(),
          checkedRequests,
          updatedCount,
          unclearRepliesCount,
          updates,
        },
        household,
      );
    },
  );

  // 7. abrogare_get_progress_digest (strictly zero-PII household removal & verification digest)
  server.registerTool(
    "abrogare_get_progress_digest",
    {
      title: "Get Zero-PII Household Privacy Digest",
      description:
        "Returns a strictly zero-PII household removal, re-scan verification, reappearance, and statutory compliance digest (JSON + Markdown) safe for automated monitoring and AI summaries.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = deps.getUnlockedContext();
      if (!ctx) {
        return errorResult("vault_locked", "Household vault is locked; unlock Abrogare first.");
      }
      const household = await ctx.store.load();
      const now = getNow();
      const effective = resolveEffectiveSettings(household.settings, env);
      const digest = buildZeroPiiProgressDigest(household, {
        recheckIntervalDays: effective.scheduler.recheckIntervalDays,
        now,
      });
      return safePayloadResult(digest, household);
    },
  );

  // 8. abrogare_get_email_setup_status (zero-PII transport posture + optional DNS readiness check)
  server.registerTool(
    "abrogare_get_email_setup_status",
    {
      title: "Get Email Transport Setup Status",
      description:
        "Returns strictly non-PII SMTP/IMAP transport readiness (provider preset, hosts/ports, TLS mode, alias strategy, credential-presence flags, passwordSource) and an optional live MX/SPF/DKIM/DMARC DNS check without exposing email addresses, domains, or passwords.",
      inputSchema: z
        .object({
          checkDns: z
            .boolean()
            .optional()
            .default(false)
            .describe("When true, runs a live MX/SPF/DKIM/DMARC check for the configured or specified domain."),
          domain: z
            .string()
            .max(255)
            .optional()
            .describe("Optional public domain to check when checkDns=true (defaults to configured email domain; never echoed back)."),
          providerPreset: z
            .enum(["purelymail", "migadu", "fastmail", "custom"])
            .optional()
            .describe("Optional provider preset override for DNS expectation checks."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ checkDns, domain, providerPreset }) => {
      const ctx = deps.getUnlockedContext();
      const household = ctx ? await ctx.store.load() : null;
      const runtime = resolveEmailTransportRuntimeConfig(household?.settings, env);
      const effective = resolveEffectiveSettings(household?.settings, env);

      let dnsCheck: EmailDnsReadinessResult | { checked: false; reason: string } | undefined;
      if (checkDns) {
        const targetDomain =
          domain?.trim() ||
          runtime.aliasDomain ||
          extractDomainFromEmail(runtime.fromAddress) ||
          extractDomainFromEmail(effective.emailTransport.username);
        if (!targetDomain) {
          dnsCheck = { checked: false, reason: "no_domain_configured" };
        } else {
          try {
            dnsCheck = await checkEmailDnsFn({
              domain: targetDomain,
              providerPreset: providerPreset ?? effective.emailTransport.providerPreset,
            });
          } catch (err) {
            return errorResult(
              "invalid_domain",
              err instanceof Error ? err.message : "Invalid email domain.",
            );
          }
        }
      }

      const payload = buildEmailSetupStatusPayload(household, ctx !== null, env, dnsCheck);
      return safePayloadResult(payload, household);
    },
  );

  // 9. abrogare_test_email_transport (read-only live SMTP/IMAPS handshake check; zero PII)
  server.registerTool(
    "abrogare_test_email_transport",
    {
      title: "Test Configured Email Transport (SMTP / IMAP)",
      description:
        "Runs live TLS-enforced SMTP and/or IMAPS connection verification against Abrogare's configured email transport without mutating settings. Sanitizes server errors to guarantee zero PII or credential leakage.",
      inputSchema: z
        .object({
          target: z
            .enum(["smtp", "imap", "both"])
            .optional()
            .default("both")
            .describe("Which transport handshake to verify: smtp, imap, or both."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ target }) => {
      const ctx = deps.getUnlockedContext();
      if (!ctx) {
        return errorResult("vault_locked", "Household vault is locked; unlock Abrogare first.");
      }
      const household = await ctx.store.load();
      const runtime = resolveEmailTransportRuntimeConfig(household.settings, env);
      const extraSecrets = [
        runtime.smtp?.username,
        runtime.imap?.username,
        runtime.fromAddress,
        runtime.aliasDomain,
      ];
      const credentials = [runtime.smtp?.password, runtime.imap?.password];

      let smtpResult:
        | { configured: boolean; ok: boolean; host?: string; port?: number; error?: string }
        | undefined;
      let imapResult:
        | {
            configured: boolean;
            ok: boolean;
            host?: string;
            port?: number;
            mailbox?: string;
            error?: string;
          }
        | undefined;

      if (target === "smtp" || target === "both") {
        if (!runtime.smtpConfigured || !runtime.smtp) {
          smtpResult = { configured: false, ok: false, error: "SMTP is not fully configured." };
        } else {
          try {
            const res = await testSmtpFn(runtime.smtp);
            smtpResult = { configured: true, ok: true, host: res.host, port: res.port };
          } catch (err) {
            smtpResult = {
              configured: true,
              ok: false,
              host: runtime.smtp.host,
              port: runtime.smtp.port,
              error: scrubMailTransportError(
                err instanceof Error ? err.message : String(err),
                household,
                extraSecrets,
                credentials,
              ),
            };
          }
        }
      }

      if (target === "imap" || target === "both") {
        if (!runtime.imapConfigured || !runtime.imap) {
          imapResult = { configured: false, ok: false, error: "IMAP is not fully configured." };
        } else {
          const mailbox = runtime.imap.mailbox ?? "INBOX";
          try {
            const res = await testImapFn(runtime.imap);
            imapResult = {
              configured: true,
              ok: true,
              host: res.host,
              port: res.port,
              mailbox: res.mailbox,
            };
          } catch (err) {
            imapResult = {
              configured: true,
              ok: false,
              host: runtime.imap.host,
              port: runtime.imap.port,
              mailbox,
              error: scrubMailTransportError(
                err instanceof Error ? err.message : String(err),
                household,
                extraSecrets,
                credentials,
              ),
            };
          }
        }
      }

      const ok =
        (smtpResult ? smtpResult.ok : true) && (imapResult ? imapResult.ok : true);

      return safePayloadResult(
        {
          ok,
          target,
          ...(smtpResult ? { smtp: smtpResult } : {}),
          ...(imapResult ? { imap: imapResult } : {}),
        },
        household,
      );
    },
  );

  // 10. Opt-in: abrogare_configure_email_transport (registered ONLY when ABROGARE_MCP_ALLOW_SETUP=1)
  if (isMcpSetupEnabled(env)) {
    server.registerTool(
      "abrogare_configure_email_transport",
      {
        title: "Configure Email Transport (Reference-Only Credentials)",
        description:
          "Opt-in setup tool (requires ABROGARE_MCP_ALLOW_SETUP=1) that writes SMTP/IMAP transport settings into the encrypted household vault. Rejects raw plaintext passwords — bind the App Password strictly by reference via passwordSource='env' (ABROGARE_SMTP_PASSWORD) or passwordSource='bws' + bwsSecretId (Bitwarden Secrets Manager UUID).",
        inputSchema: z
          .object({
            providerPreset: z.enum(["purelymail", "migadu", "fastmail", "custom"]).optional(),
            smtpHost: z.string().max(255).nullable().optional(),
            smtpPort: z.number().int().min(1).max(65535).nullable().optional(),
            smtpSecurity: z.enum(["tls", "starttls"]).nullable().optional(),
            imapHost: z.string().max(255).nullable().optional(),
            imapPort: z.number().int().min(1).max(65535).nullable().optional(),
            username: z.string().max(255).nullable().optional(),
            fromAddress: z.string().max(255).nullable().optional(),
            aliasStrategy: z
              .enum(["none", "plus_subaddress", "symbolic_subaddress", "domain_prefix"])
              .optional(),
            aliasDomain: z.string().max(255).nullable().optional(),
            aliasPrefix: z.string().max(32).nullable().optional(),
            maxEmailsPerDay: z.number().int().min(1).max(500).optional(),
            confirmLinksAutomatically: z.boolean().optional(),
            passwordSource: z
              .enum(["keep", "env", "bws", "clear"])
              .optional()
              .default("keep")
              .describe(
                "How to bind the App Password without passing secrets in chat: keep (unchanged), env (require ABROGARE_SMTP_PASSWORD at runtime), bws (fetch UUID from Bitwarden Secrets Manager into vault), or clear.",
              ),
            bwsSecretId: z
              .string()
              .max(64)
              .optional()
              .describe("Strict UUID of the Bitwarden Secrets Manager secret when passwordSource='bws'."),
            imapBwsSecretId: z
              .string()
              .max(64)
              .optional()
              .describe("Optional strict UUID for a separate IMAP App Password when passwordSource='bws'."),
          })
          .strict(),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args) => {
        if (!isMcpSetupEnabled(env)) {
          return errorResult(
            "setup_not_enabled",
            "MCP email setup is disabled. Set ABROGARE_MCP_ALLOW_SETUP=1 to enable it.",
          );
        }
        const ctx = deps.getUnlockedContext();
        if (!ctx) {
          return errorResult("vault_locked", "Household vault is locked; unlock Abrogare first.");
        }

        // Resolve password binding BEFORE mutating the store (fail closed, zero partial writes).
        let boundPassword: string | null | undefined = undefined;
        let boundImapPassword: string | null | undefined = undefined;

        if (args.passwordSource === "clear") {
          boundPassword = null;
          boundImapPassword = null;
        } else if (args.passwordSource === "env") {
          if (!readAppEnv("SMTP_PASSWORD", env)?.trim()) {
            return errorResult(
              "env_password_missing",
              "ABROGARE_SMTP_PASSWORD is not set in the MCP process environment.",
            );
          }
          // Keep runtime env as the single source of truth; do not duplicate plaintext into vault.
          boundPassword = null;
          boundImapPassword = null;
        } else if (args.passwordSource === "bws") {
          if (!args.bwsSecretId || !isValidBwsSecretId(args.bwsSecretId)) {
            return errorResult(
              "invalid_bws_secret_id",
              "passwordSource='bws' requires bwsSecretId as a valid UUID.",
            );
          }
          if (args.imapBwsSecretId && !isValidBwsSecretId(args.imapBwsSecretId)) {
            return errorResult(
              "invalid_bws_secret_id",
              "imapBwsSecretId must be a valid UUID.",
            );
          }
          if (!env.BWS_ACCESS_TOKEN?.trim()) {
            return errorResult(
              "bws_token_missing",
              "BWS_ACCESS_TOKEN environment variable is required for passwordSource='bws'.",
            );
          }
          try {
            boundPassword = await fetchBwsSecretFn(args.bwsSecretId, { env });
            if (args.imapBwsSecretId) {
              boundImapPassword = await fetchBwsSecretFn(args.imapBwsSecretId, { env });
            }
          } catch (err) {
            if (err instanceof BwsSecretFetchError) {
              return errorResult(err.code, err.message);
            }
            return errorResult(
              "bws_fetch_failed",
              "Failed to retrieve App Password from Bitwarden Secrets Manager.",
            );
          }
        }

        const preset =
          args.providerPreset && args.providerPreset !== "custom"
            ? MAIL_PROVIDER_PRESETS[args.providerPreset]
            : null;

        const patch: EmailTransportSettingsPatch = {
          ...(args.providerPreset !== undefined ? { providerPreset: args.providerPreset } : {}),
          ...(args.smtpHost !== undefined
            ? { smtpHost: args.smtpHost }
            : preset
              ? { smtpHost: preset.smtpHost }
              : {}),
          ...(args.smtpPort !== undefined
            ? { smtpPort: args.smtpPort }
            : preset
              ? { smtpPort: preset.smtpPort }
              : {}),
          ...(args.smtpSecurity !== undefined
            ? { smtpSecurity: args.smtpSecurity }
            : preset
              ? { smtpSecurity: preset.smtpSecurity }
              : {}),
          ...(args.imapHost !== undefined
            ? { imapHost: args.imapHost }
            : preset
              ? { imapHost: preset.imapHost }
              : {}),
          ...(args.imapPort !== undefined
            ? { imapPort: args.imapPort }
            : preset
              ? { imapPort: preset.imapPort }
              : {}),
          ...(args.username !== undefined ? { username: args.username } : {}),
          ...(args.fromAddress !== undefined ? { fromAddress: args.fromAddress } : {}),
          ...(args.aliasStrategy !== undefined
            ? { aliasStrategy: args.aliasStrategy }
            : preset
              ? { aliasStrategy: preset.defaultAliasStrategy }
              : {}),
          ...(args.aliasDomain !== undefined ? { aliasDomain: args.aliasDomain } : {}),
          ...(args.aliasPrefix !== undefined ? { aliasPrefix: args.aliasPrefix } : {}),
          ...(args.maxEmailsPerDay !== undefined
            ? { maxEmailsPerDay: args.maxEmailsPerDay }
            : preset
              ? { maxEmailsPerDay: preset.recommendedMaxEmailsPerDay }
              : {}),
          ...(args.confirmLinksAutomatically !== undefined
            ? { confirmLinksAutomatically: args.confirmLinksAutomatically }
            : {}),
          ...(boundPassword !== undefined ? { password: boundPassword } : {}),
          ...(boundImapPassword !== undefined ? { imapPassword: boundImapPassword } : {}),
        };

        try {
          await updateHouseholdSettings(ctx.store, { emailTransport: patch });
        } catch (err) {
          return errorResult(
            "invalid_settings",
            scrubMailTransportError(
              err instanceof Error ? err.message : String(err),
              null,
              [args.username, args.fromAddress, args.aliasDomain],
              [boundPassword, boundImapPassword],
            ),
          );
        }

        const updatedHousehold = await ctx.store.load();
        const statusPayload = buildEmailSetupStatusPayload(updatedHousehold, true, env);

        const logger = new JsonlRunLogger(ctx.logPath);
        await logger
          .record({
            personId: "system",
            result: {
              broker: "email-transport",
              status: "submitted",
              timestamp: getNow().toISOString(),
              evidence: {
                method: "email",
                transport: "mcp_setup",
                status: statusPayload.smtpConfigured ? "configured" : "partial",
                reasonCode: statusPayload.passwordSource,
              },
            },
          })
          .catch(() => undefined);

        return safePayloadResult(
          {
            configured: statusPayload.smtpConfigured || statusPayload.imapConfigured,
            ...statusPayload,
          },
          updatedHousehold,
        );
      },
    );
  }

  return server;
}
