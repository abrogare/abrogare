import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpsServer } from "node:https";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { access } from "node:fs/promises";
import { existsSync } from "node:fs";
import type { TlsMaterial } from "./tls.js";
import type { Page } from "playwright";
import {
  launchStealthBrowserPage,
  resolveUnlockSource,
  InMemoryPassphraseSession,
  LocalEncryptedFileStore,
  BitwardenSecretsPeopleStore,
  addPerson,
  editPerson,
  deletePerson,
  FormerNameValidationError,
  updatePersonDropTracking,
  listPeople,
  type DropTrackingPatchInput,
  listRelationships,
  linkPeople,
  unlinkPeople,
  RELATIONSHIP_TYPES,
  listBrokerIds,
  CONTAINER_RECAPTCHA_MODEL_PATH,
  loadBundledTierBCatalog,
  queryBrokerCatalog,
  resolveBrokerTarget,
  findTierACoveredAdapterIds,
  MAX_CPPA_CSV_BYTES,
  sanitizeErrorText,
  addCustomBroker,
  editCustomBroker,
  deleteCustomBroker,
  excludeBroker,
  restoreExcludedBroker,
  isBrokerExcluded,
  importTierBCatalogFromCsv,
  resetTierBCatalogOverride,
  listJurisdictions,
  getJurisdiction,
  isJurisdictionInForce,
  resolveJurisdiction,
  computeStatutoryDeadlines,
  getActiveDropCycleDays,
  isCaliforniaResident,
  followUpJurisdictionId,
  limitCaliforniaToResidents,
  generateAuthorizedAgentPermissionLetter,
  buildRegulatorComplaintPacket,
  summarizeHouseholdCompliance,
  draftRemovalEmail,
  draftRegistryDeletionEmail,
  draftFollowUpEmail,
  type FollowUpEmailKind,
  MatchThresholdError,
  NonPublicBrokerAcknowledgementError,
  CaliforniaResidencyRequiredError,
  classifyBrokerReply,
  MAX_REPLY_CHARS,
  MATCH_CONFIDENCE_THRESHOLD,
  buildReplyAttributionContext,
  dismissReplyReview,
  ReplyRequestChangedError,
  ReplyReviewNotPendingError,
  saveLinkResult,
  saveReplySync,
  type SaveReplySyncResult,
  emailRequestVersion,
  saveBrokerEmailRequest,
  findSentCopy,
  saveSentCopy,
  saveSentLetter,
  dismissCandidate,
  restoreDismissedCandidate,
  listDismissedCandidates,
  rescorePendingMatchSnapshot,
  type MatchScoreResult,
  getHouseholdSettings,
  updateHouseholdSettings,
  resolveEffectiveSettings,
  resolveEmailTransportRuntimeConfig,
  sanitizeHouseholdSettingsForClient,
  validateLocalSolverUrl,
  MAIL_PROVIDER_PRESETS,
  buildBrokerAliasAddress,
  countSmtpEmailsSentLast24h,
  EmailRateLimitError,
  type ClaimedEmail,
  type EmailSendLetter,
  type OpenEmailSend,
  syncBrokerRepliesViaImap,
  sendSmtpEmail,
  testSmtpConnection,
  testImapConnection,
  fetchBrokerRepliesViaImap,
  type EmailTransportSettingsPatch,
  type SmtpMessage,
  type SmtpSendResult,
  type SmtpTransportConfig,
  type ImapTransportConfig,
  type ImapReplyQuery,
  type FetchedImapReply,
  setRuntimeBuiltinSolverConfig,
  getBuiltinSolverUnavailableReason,
  setRuntimeFlareSolverrConfig,
  setRuntimeTurnstileSolverConfig,
  probeTurnstileSolver,
  standardizeUsAddressOffline,
  verifyAddressWithCensus,
  scoreCandidate,
  scoredCandidateToPendingMatch,
  personToPiiProfile,
  type BrokerEmailRequest,
  type EmailLetterDraft,
  type BrokerThrottleSettingsPatch,
  type SchedulerSettingsPatch,
  type EmailRequestState,
  type Household,
  type HouseholdSettings,
  type HouseholdSettingsPatch,
  type PersonRecord,
  BrokerThrottler,
  InAppScheduler,
  buildHouseholdDashboard,
  buildZeroPiiProgressDigest,
  renderRegulatorComplaintHtml,
  applyCascadeSuppression,
  clickVerifiedConfirmationLink,
  extractConfirmationLinks,
  verifyConfirmationLinkSafety,
  type ConfirmationLinkTrustPolicy,
  type ConfirmLinkClickResult,
  EncryptedProofStore,
  ensureHouseholdProofKey,
  getHouseholdProofKey,
  isValidProofBrokerId,
  isValidProofKind,
  proofDirForStore,
  EngineDatabase,
  DurableJobRunner,
  ensureHouseholdEngineDbKey,
  engineDbPathForStore,
  type EngineJobType,
  MAX_PROOF_ARTIFACT_BYTES,
  type ProofArtifactMime,
  listBrokerAdapters,
  mergeHouseholds,
  buildOnboardingPlan,
  exportEncryptedVaultBackup,
  importEncryptedVaultBackup,
  generateCheckInCalendarIcs,
  generateProtectedConsumerFreezeLetter,
  type ProtectedConsumerBureauId,
  summarizePrivacyShield,
  setPrivacyShieldModuleStatus,
  getPrivacyShieldModule,
  countDueBrokerPairs,
  getBrokerAdapter,
  buildPipelinePlanForPerson,
  createAutonomousJobHandlers,
  createWorkerBrowserActions,
  requireJobPerson,
  evaluateSlaAndVerificationJobs,
  selectRemovalChannel,
  validateBrokerConfirmationUrl,
  runBrokersForPerson,
  JsonlRunLogger,
  runLogPathFor,
  isDue,
  getRecheckIntervalDays,
  type BrokerAdapter,
  type BrokerRunResult,
  type SchedulerTimerHandle,
  type PeopleStore,
  type PersonFieldsInput,
  readAppEnv,
  type RelationshipType,
  FolderSyncTransport,
  WebDavSyncTransport,
  S3SyncTransport,
  SyncEngine,
  syncDestination,
  type SyncSettings,
  type SyncSettingsPatch,
  type SyncTransport,
} from "@abrogare/core";
import {
  DEFAULT_SESSION_IDLE_MINUTES,
  DEFAULT_WEB_HOST,
  parseAllowedOrigin,
  parseSessionIdleMinutes,
} from "./cli-args.js";
import {
  registerMcpRoute,
  type McpHttpConfig,
} from "./mcp-route.js";
import {
  DEFAULT_DESKTOP_MCP_PORT,
  buildMcpClientSnippets,
  detectInstallMode,
  generateMcpBearerToken,
  loadPersistedMcpConfig,
  maskMcpToken,
  parseMcpPort,
  resolveEffectiveMcpConfig,
  resolveMcpDataDir,
  savePersistedMcpConfig,
  type EffectiveMcpConfig,
} from "./mcp-local-config.js";
import {
  ABROGARE_RELEASES_PAGE_URL,
  checkForUpdatesOnline,
  readInstalledAppVersion,
  sanitizeReleaseUrl,
  type DesktopUpdaterBridge,
  type UpdateCheckResult,
} from "./update-checker.js";
import {
  EmailUnconfirmedError,
  recordOpenSend,
  sendTrackedEmail,
  SentEmailNotSavedError,
  settleOpenSend,
  type TrackedEmail,
} from "./tracked-email-send.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// dist/server.js -> ../public (public/ sits next to src/ at the package root).
const PUBLIC_DIR = join(__dirname, "..", "public");

const LOCALHOST_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const SESSION_COOKIE_NAME = "abrogare_session";
const SECURITY_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return undefined;
}

function tokensEqual(a: string | undefined, b: string | null): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export type RunMode = "search-only" | "execute";

export interface RunJobRecord {
  jobId: string;
  personId: string;
  mode: RunMode;
  dryRun: boolean;
  dueOnly: boolean;
  brokerIds: string[];
  status: "running" | "completed" | "failed";
  startedAt: string;
  completedAt: string | null;
  totalBrokers: number;
  completedBrokers: number;
  currentBroker: { brokerId: string; brokerName: string } | null;
  skippedBrokers: string[];
  results: BrokerRunResult[];
  error: string | null;
}

export interface WebServerOptions {
  /** Override BWS store factory in tests; defaults to BitwardenSecretsPeopleStore. */
  createBwsStore?: (secretId: string) => PeopleStore;
  /**
   * Override how a Playwright Page is created for a broker run (used in unit
   * tests to avoid launching Chromium). Defaults to launching headless
   * Chromium per run and closing it in a finally block.
   */
  withBrowserPage?: <T>(fn: (page: Page) => Promise<T>, signal?: AbortSignal) => Promise<T>;
  /** Override broker adapter lookup in tests; defaults to getBrokerAdapter. */
  getAdapter?: (brokerId: string) => BrokerAdapter | undefined;
  /**
   * Optional exact Origin allowlist entry (e.g. "https://optout.example.test")
   * for LAN or TLS reverse-proxy deployments. Defaults to
   * process.env.ABROGARE_ALLOWED_ORIGIN when omitted.
   */
  allowedOrigin?: string;
  /**
   * Emit Strict-Transport-Security only when serving over a CA-issued / custom
   * TLS certificate (omitted for self-signed certs so browsers do not lock out
   * local/LAN users on cert rotation).
   */
  enableHsts?: boolean;
  /** True when served over HTTPS; adds the Secure attribute to the session cookie. */
  tlsEnabled?: boolean;
  /**
   * Inactivity auto-lock timeout in milliseconds (DISA ASD STIG V-222389).
   * Defaults to ABROGARE_SESSION_IDLE_MINUTES (15 minutes). Set to 0 to disable.
   */
  sessionIdleTimeoutMs?: number;
  /** Clock provider for deterministic idle-timeout testing (defaults to Date.now). */
  now?: () => number;
  /** Optional test overrides for SMTP / IMAP network transport calls. */
  sendSmtpEmailFn?: (config: SmtpTransportConfig, message: SmtpMessage) => Promise<SmtpSendResult>;
  testSmtpFn?: (config: SmtpTransportConfig) => Promise<{ ok: true; host: string; port: number }>;
  testImapFn?: typeof testImapConnection;
  fetchImapRepliesFn?: (config: ImapTransportConfig, query: ImapReplyQuery) => Promise<FetchedImapReply[]>;
  findSentCopyFn?: typeof findSentCopy;
  saveSentCopyFn?: typeof saveSentCopy;
  /**
   * When true, launches the persistent DurableJobRunner background worker
   * whenever the household vault unlocks (and stops/closes it on lock/shutdown).
   * Enabled automatically by `start()`; defaults to false in headless
   * `buildServer()` unit tests so ephemeral test dirs close handles immediately.
   */
  enableBackgroundWorker?: boolean;
  /** Optional poll interval override (ms, min 250ms) for the persistent DurableJobRunner. */
  backgroundWorkerPollIntervalMs?: number;
  /** Optional test override for confirmation-link verification click navigation. */
  confirmLinkClickFn?: (
    url: string,
    policy: ConfirmationLinkTrustPolicy,
  ) => Promise<ConfirmLinkClickResult>;
  /** Optional broker throttler override (defaults to a shared server-wide BrokerThrottler). */
  throttler?: BrokerThrottler;
  /** Optional MCP Streamable HTTP endpoint configuration override (defaults to env / local file; OFF by default). */
  mcp?: Partial<McpHttpConfig>;
  /** True when hosted inside the native Tauri 2 desktop wrapper (`desktop-host.ts`). */
  desktopMode?: boolean;
  /** Optional native Tauri 2 updater bridge (`stdin`/`stdout` control pipe; Spec 027). */
  desktopUpdaterBridge?: DesktopUpdaterBridge;
  /** Optional fetch override for deterministic on-demand update-checker tests. */
  updateFetchImpl?: typeof fetch;
  /** Optional application version override for deterministic update-checker tests. */
  appVersion?: string;
  /** Optional desktop dedicated-MCP-port runtime bridge (status + live reconfigure). */
  mcpDesktopBridge?: {
    getState: () => { listening: boolean; port: number | null; error: string | null };
    applyConfig: (
      cfg: EffectiveMcpConfig,
    ) => Promise<{ listening: boolean; port: number | null; error: string | null }>;
  };
  /** Internal callback invoked with live MCP resolvers for Desktop's dedicated loopback port. */
  onRegisterMcpResolver?: (resolver: {
    resolveDeps: () => import("@abrogare/core").AbrogareMcpDeps;
    resolveConfig: () => EffectiveMcpConfig;
  }) => void;
  /** Optional timer injection for deterministic scheduler tests. */
  schedulerSetTimer?: (fn: () => void, ms: number) => SchedulerTimerHandle;
  schedulerClearTimer?: (handle: SchedulerTimerHandle) => void;
  /** Internal lifecycle hook invoked with a shutdown callback to stop background timers cleanly. */
  onRegisterCleanup?: (cleanup: () => void) => void;
}

function isZodError(err: unknown): err is { issues: Array<{ path?: unknown[]; message?: string }> } {
  return (
    typeof err === "object" &&
    err !== null &&
    "issues" in err &&
    Array.isArray((err as { issues: unknown }).issues)
  );
}

function formatZodError(err: { issues: Array<{ path?: unknown[]; message?: string }> }): string {
  return err.issues
    .map((issue) => {
      const path = Array.isArray(issue.path) && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${path}${issue.message ?? "Invalid input"}`;
    })
    .join("; ");
}

const EMAIL_REFERENCE_PATTERN = /^req-[0-9a-f]{8}$/;
const EMAIL_REFERENCE_ERROR =
  "referenceId must match req- followed by eight lowercase hexadecimal characters.";
const OUTDATED_LETTER_ERROR =
  "This letter is out of date because the request changed after you previewed it. Generate it again before sending.";
const LETTER_BEING_SENT_ERROR =
  "A letter to this broker is being sent right now. Wait a few minutes, then generate the letter again.";
const UNSAVED_LETTER_ERROR =
  "Your last letter to this broker was sent, but it still cannot be saved to your vault. Nothing new was sent.";

const REPLY_REVIEW_ID_ERROR = "The reply id is not valid.";

function isReplyReviewId(value: unknown): value is string {
  return typeof value === "string" && /^reply-[0-9a-f]{32}$/.test(value);
}

/** Replies are matched by reference, so two requests must never share one. */
function isEmailReferenceUsed(household: Household, reference: string): boolean {
  return household.people.some((person) =>
    Object.values(person.brokerRunHistory).some((entry) => entry.emailRequest?.ref === reference),
  );
}

/**
 * The request an initial letter continues, while the broker still has time to answer it.
 * After that the letter starts a new request. Keeping the old dates would make it overdue at once.
 */
function openEmailRequest(
  existing: BrokerEmailRequest | undefined,
  nowMs: number,
): BrokerEmailRequest | undefined {
  if (!existing || existing.state === "done_claimed" || existing.state === "no_record") return undefined;
  return Date.parse(existing.dueAt) > nowMs ? existing : undefined;
}

/** The open send if its letter may have gone out, so only the user can decide to send again. */
function unconfirmedSend(openSend: OpenEmailSend | undefined): OpenEmailSend | undefined {
  return openSend?.status === "unconfirmed" ? openSend : undefined;
}

/**
 * The reference the next letter must use, if one is already known. A first letter that
 * may have gone out is not in the vault yet, but the broker may answer to its reference.
 */
function nextLetterReference(
  household: Household,
  priorRequest: BrokerEmailRequest | undefined,
  openSend: OpenEmailSend | undefined,
): string | undefined {
  if (priorRequest) return priorRequest.ref;
  const reference = unconfirmedSend(openSend)?.letter?.request.ref;
  return reference && !isEmailReferenceUsed(household, reference) ? reference : undefined;
}

/**
 * Identifies one preview: who and what the letter is for, and what it was based on.
 * A letter is only sent while all of this is still the same.
 */
function emailPreviewId(
  letter: { personId: string; brokerId: string; kind: string },
  request: BrokerEmailRequest | undefined,
  openSend: OpenEmailSend | undefined,
): string {
  const parts = [
    letter.personId,
    letter.brokerId,
    letter.kind,
    emailRequestVersion(request),
    unconfirmedSend(openSend)?.id ?? null,
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** What the user must know before sending another letter to the same broker. */
function emailSendWarning(
  openSend: OpenEmailSend | undefined,
  recorded: EmailSendLetter | undefined,
): string | undefined {
  const day = (iso: string) => iso.slice(0, 10);
  if (recorded) {
    return `Your last letter to this broker was sent on ${day(recorded.request.lastUpdatedAt)}, but it was only saved now. If you send this one too, the broker gets both.`;
  }
  if (!openSend) return undefined;
  if (openSend.status !== "unconfirmed") return LETTER_BEING_SENT_ERROR;
  return `A letter to this broker may have been sent on ${day(openSend.startedAt)}, but the mail server gave no clear answer. If you know that it was sent, mark it as sent. If you send this one too, the broker may get both.`;
}

/** The listing details stored with a request, trimmed to what the vault accepts. */
function observedTargetFrom(match: MatchScoreResult): BrokerEmailRequest["observedTarget"] {
  const listing = scoredCandidateToPendingMatch(match);
  if (!listing) return undefined;
  const { candidateId, profileUrl, observedName, observedCity, observedState } = listing;
  return { candidateId, profileUrl, observedName, observedCity, observedState };
}

/** The law and due date to store after a send, matching the letter that went out. */
function sentLawRecord(
  draft: Pick<EmailLetterDraft, "jurisdictionId" | "responseDeadlineDays">,
  sentAt: string,
  existing?: BrokerEmailRequest,
): { jurisdictionId: string; dueAt: string } {
  const { jurisdictionId } = draft;
  if (existing?.jurisdictionId && getJurisdiction(existing.jurisdictionId)?.id === jurisdictionId) {
    return { jurisdictionId, dueAt: existing.dueAt };
  }
  const requestedAt = Date.parse(existing?.sentAt ?? sentAt);
  return {
    jurisdictionId,
    dueAt: new Date(requestedAt + draft.responseDeadlineDays * 86_400_000).toISOString(),
  };
}

async function defaultWithBrowserPage<T>(
  fn: (page: Page) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new Error("Browser run aborted.");
  }
  const session = await launchStealthBrowserPage();
  const onAbort = () => {
    void session.close().catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) {
      await session.close();
      throw new Error("Browser run aborted.");
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await fn(session.page);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await session.close().catch(() => undefined);
  }
}

async function probeFlareSolverr(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const base = url.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
    const healthRes = await fetch(`${base}/health`, { signal: controller.signal });
    if (healthRes.ok) return true;
    const rootRes = await fetch(`${base}/`, { signal: controller.signal });
    return rootRes.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Abrogare web GUI server.
 *
 * FRAMEWORK: Hono (+ @hono/node-server for the Node runtime, +
 * @hono/node-server/serve-static for static assets). See docs/DESIGN.md
 * decision 12 for the full comparison table.
 *
 * DEPENDENCY VERSIONS ARE SECURITY-PINNED, NOT ARBITRARY: `hono` >=5.0.3
 * fixes the 2026-12-14 Hono advisories (and >=4.13.16 fixed CVE-2026-54286
 * and GHSA-5r4p-p66f-jhc7); `@hono/node-server` >=2.1.12 supports Hono v5
 * and fixes GHSA-92pp-h63x-v22m, CVE-2026-29087, GHSA-rmxm-3fg6-px4f, and
 * GHSA-jpvv-r467-5p4w.
 *
 * SECURITY POSTURE (docs/DESIGN.md decision 12, THREAT_MODEL.md): binds to
 * 127.0.0.1 by default (opt-in ABROGARE_WEB_HOST=0.0.0.0 for Docker
 * containers whose host port mapping remains bound to 127.0.0.1 or fronted
 * by TLS + reverse-proxy auth). All /api/* responses send
 * `Cache-Control: no-store`, and state-changing /api/* requests reject any
 * Origin header outside localhost/127.0.0.1 (or an explicit HTTPS
 * ABROGARE_ALLOWED_ORIGIN) with 403 to block cross-site browser CSRF.
 *
 * RUN CONTROL (GitHub issue #15): search-only (dryRun: true) is the
 * mandatory, undismissable default. Live execution requires BOTH
 * `mode: "execute"` AND `confirmExecute: true`, and still flows exclusively
 * through packages/core's runRemoval() privacy-minimization gate.
 */
export function buildServer(options: WebServerOptions = {}): Hono {
  const app = new Hono();
  const passphraseSession = new InMemoryPassphraseSession({
    onAutoLock: () => lockSession("idle_timeout"),
  });
  let bwsUnlocked = false;
  let unlockGeneration = 0;
  let sessionToken: string | null = null;
  let lastActivityAt: number | null = null;
  const runJobs = new Map<string, RunJobRecord>();
  const emailStatusQueues = new Map<string, Promise<unknown>>();
  let storeWriteQueue: Promise<unknown> = Promise.resolve();
  let activeRunId: string | null = null;
  let activeRunController: AbortController | null = null;
  let unlockFailedAttempts = 0;
  let unlockLockedUntil = 0;
  let unlockInFlight = false;

  function withStoreWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = storeWriteQueue.then(fn, fn);
    storeWriteQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function isLoopbackOriginUrl(origin: string): boolean {
    try {
      const parsed = new URL(origin);
      return (
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "[::1]"
      );
    } catch {
      return false;
    }
  }

  const now = options.now ?? (() => Date.now());
  const defaultIdleMinutes = parseSessionIdleMinutes(readAppEnv("SESSION_IDLE_MINUTES"));
  let savedSettings: HouseholdSettings | undefined;
  const brokerThrottler =
    options.throttler ??
    new BrokerThrottler({
      ...resolveEffectiveSettings(undefined, process.env, defaultIdleMinutes).brokerThrottle,
      now,
    });
  let sessionIdleTimeoutMs =
    options.sessionIdleTimeoutMs ?? defaultIdleMinutes * 60_000;
  let idleTimeoutMinutes =
    sessionIdleTimeoutMs > 0
      ? Math.round(sessionIdleTimeoutMs / 60_000)
      : 0;

  let backgroundSchedulerGeneration = 0;
  let backgroundSchedulerPassphrase: string | null = null;
  let backgroundSchedulerBwsSecretId: string | null = null;
  let backgroundSchedulerArmed = false;
  let backgroundSchedulerAbortController: AbortController | null = null;

  function disarmBackgroundScheduler(): void {
    backgroundSchedulerAbortController?.abort();
    backgroundSchedulerAbortController = null;
    backgroundSchedulerGeneration += 1;
    backgroundSchedulerPassphrase = null;
    backgroundSchedulerBwsSecretId = null;
    backgroundSchedulerArmed = false;
  }

  function syncBackgroundSchedulerAccess(effectiveScheduler: {
    enabled: boolean;
    keepRunningWhenLocked: boolean;
  }): void {
    if (
      !isSessionUnlocked() ||
      !effectiveScheduler.enabled ||
      !effectiveScheduler.keepRunningWhenLocked
    ) {
      disarmBackgroundScheduler();
      return;
    }
    const source = resolveUnlockSource();
    if (source.kind === "bws" && bwsUnlocked) {
      backgroundSchedulerPassphrase = null;
      backgroundSchedulerBwsSecretId = source.secretId;
      backgroundSchedulerArmed = true;
      if (!backgroundSchedulerAbortController || backgroundSchedulerAbortController.signal.aborted) {
        backgroundSchedulerAbortController = new AbortController();
      }
      return;
    }
    if (source.kind !== "bws" && passphraseSession.hasPassphrase()) {
      backgroundSchedulerPassphrase = passphraseSession.getPassphrase();
      backgroundSchedulerBwsSecretId = null;
      backgroundSchedulerArmed = true;
      if (!backgroundSchedulerAbortController || backgroundSchedulerAbortController.signal.aborted) {
        backgroundSchedulerAbortController = new AbortController();
      }
      return;
    }
    disarmBackgroundScheduler();
  }

  function applyRuntimeSettings(
    nextSaved: HouseholdSettings | undefined,
    expectedGeneration?: number,
  ): void {
    // Reject late-arriving async settings loads/writes from an earlier (now-locked) session.
    if (
      expectedGeneration !== undefined &&
      (expectedGeneration !== unlockGeneration || !isSessionUnlocked())
    ) {
      return;
    }
    const unlocked = isSessionUnlocked();
    if (nextSaved !== undefined && !unlocked) {
      return;
    }
    savedSettings = nextSaved;
    const effective = resolveEffectiveSettings(savedSettings, process.env, defaultIdleMinutes);
    if (savedSettings?.sessionIdleMinutes !== undefined) {
      sessionIdleTimeoutMs = savedSettings.sessionIdleMinutes * 60_000;
    } else {
      sessionIdleTimeoutMs = options.sessionIdleTimeoutMs ?? effective.sessionIdleMinutes * 60_000;
    }
    idleTimeoutMinutes =
      sessionIdleTimeoutMs > 0 ? Math.round(sessionIdleTimeoutMs / 60_000) : 0;
    passphraseSession.setIdleTimeoutMs(sessionIdleTimeoutMs);

    setRuntimeBuiltinSolverConfig(
      savedSettings?.builtinSolverEnabled !== undefined
        ? { enabled: savedSettings.builtinSolverEnabled }
        : null,
    );
    setRuntimeFlareSolverrConfig(
      savedSettings &&
        (savedSettings.flaresolverrUrl !== undefined ||
          savedSettings.flaresolverrTimeoutMs !== undefined)
        ? {
            url: savedSettings.flaresolverrUrl,
            timeoutMs: savedSettings.flaresolverrTimeoutMs,
          }
        : null,
    );
    setRuntimeTurnstileSolverConfig(
      savedSettings?.turnstileSolverUrl
        ? { url: savedSettings.turnstileSolverUrl }
        : null,
    );
    if (!options.throttler || savedSettings?.brokerThrottle) {
      brokerThrottler.updateConfig(effective.brokerThrottle);
    }
    if (unlocked) {
      syncBackgroundSchedulerAccess(effective.scheduler);
      inAppScheduler.configure(effective.scheduler);
    } else if (!backgroundSchedulerArmed) {
      inAppScheduler.stop();
    }
  }

  function isSessionUnlocked(): boolean {
    const source = resolveUnlockSource();
    return source.kind === "bws" ? bwsUnlocked : passphraseSession.hasPassphrase();
  }

  let activeEngineDb: EngineDatabase | null = null;
  let activeEngineDbGen = -1;
  let activeJobRunner: DurableJobRunner | null = null;
  let backfilledEngineDbKey: string | null = null;
  let cachedEngineKeyInfo: { gen: number; key: Buffer; dbPath: string } | null = null;
  let engineKeyInitPromise: Promise<{ loaded: Household; key: Buffer; dbPath: string }> | null = null;
  let serverDisposed = false;
  /** Aborts when the vault locks or the server stops. Each unlocked session has its own. */
  let sessionController = new AbortController();

  function closeEngineDb(): void {
    if (activeJobRunner) {
      activeJobRunner.stop();
      activeJobRunner = null;
    }
    if (activeEngineDb) {
      activeEngineDb.close();
      activeEngineDb = null;
    }
    if (cachedEngineKeyInfo) {
      cachedEngineKeyInfo.key.fill(0);
      cachedEngineKeyInfo = null;
    }
    engineKeyInitPromise = null;
    activeEngineDbGen = -1;
    backfilledEngineDbKey = null;
  }

  function resolveEngineDbPath(logPath: string): string {
    const source = resolveUnlockSource();
    if (source.kind === "bws") {
      return engineDbPathForStore({
        bwsSecretId: source.secretId,
        fallbackDir: dirname(logPath),
      });
    }
    const storePath = readAppEnv("WEB_STORE_PATH");
    return engineDbPathForStore({
      ...(storePath ? { storePath } : {}),
      fallbackDir: dirname(logPath),
    });
  }

  async function ensureEngineDbKey(
    ctx: { store: PeopleStore; logPath: string; proofStore: EncryptedProofStore },
    household: Household | undefined,
    insideStoreWriteLock: boolean,
  ): Promise<{ loaded: Household; key: Buffer; dbPath: string }> {
    const gen = unlockGeneration;
    const dbPath = resolveEngineDbPath(ctx.logPath);
    if (cachedEngineKeyInfo && cachedEngineKeyInfo.gen === gen && cachedEngineKeyInfo.dbPath === dbPath) {
      return {
        loaded: household ?? ({ people: [], relationships: [] } as Household),
        key: Buffer.from(cachedEngineKeyInfo.key),
        dbPath,
      };
    }

    if (engineKeyInitPromise && !insideStoreWriteLock) {
      const resolved = await engineKeyInitPromise;
      return {
        loaded: household ?? (await ctx.store.load()),
        key: Buffer.from(resolved.key),
        dbPath: resolved.dbPath,
      };
    }

    const init = (async (): Promise<{ loaded: Household; key: Buffer; dbPath: string }> => {
      const loaded = household ?? (await ctx.store.load());
      const hadKey = Boolean(loaded.engineDbKey);
      let key = ensureHouseholdEngineDbKey(loaded);
      if (!hadKey) {
        const saveKey = async () => {
          if (serverDisposed || gen !== unlockGeneration) return;
          await ctx.store.update((fresh) => {
            if (serverDisposed || gen !== unlockGeneration) return undefined;
            if (!fresh.engineDbKey) {
              return { ...fresh, engineDbKey: loaded.engineDbKey };
            }
            // Another process persisted an engineDbKey first — adopt it instead of using our local random key!
            loaded.engineDbKey = fresh.engineDbKey;
            key.fill(0);
            key = ensureHouseholdEngineDbKey(loaded);
            return undefined;
          });
        };
        if (insideStoreWriteLock) {
          await saveKey();
        } else {
          await withStoreWriteLock(saveKey);
        }
      }
      // After an idle lock, the scheduler reads the key from the vault each time it needs it.
      if (!serverDisposed && gen === unlockGeneration && isSessionUnlocked()) {
        cachedEngineKeyInfo = { gen, key: Buffer.from(key), dbPath };
      }
      return { loaded, key, dbPath };
    })();

    if (!insideStoreWriteLock) {
      engineKeyInitPromise = init;
    }
    try {
      return await init;
    } finally {
      if (!insideStoreWriteLock && engineKeyInitPromise === init) {
        engineKeyInitPromise = null;
      }
    }
  }

  /**
   * Opens the encrypted SQLite operational engine for the duration of `fn`,
   * executes `fn(db)`, and closes the handle immediately (zeroing the key copy
   * and releasing OS file locks so Windows never hits EBUSY).
   * When a persistent background runner is active (e.g. under `start()`), it
   * reuses the live connection cleanly without double-closing.
   */
  async function withEngineDb<T>(
    ctx: { store: PeopleStore; logPath: string; proofStore: EncryptedProofStore },
    household: Household | undefined,
    fn: (db: EngineDatabase) => T,
    opts: { insideStoreWriteLock?: boolean } = {},
  ): Promise<T> {
    if (activeEngineDb && activeEngineDb.isOpen() && activeEngineDbGen === unlockGeneration) {
      return fn(activeEngineDb);
    }
    const { loaded, key, dbPath } = await ensureEngineDbKey(
      ctx,
      household,
      Boolean(opts.insideStoreWriteLock),
    );
    const db = new EngineDatabase(dbPath, key);
    key.fill(0);
    try {
      const backfillMarker = `${unlockGeneration}:${dbPath}`;
      if (backfilledEngineDbKey !== backfillMarker) {
        db.backfillFromHousehold(loaded);
        backfilledEngineDbKey = backfillMarker;
      }
      return fn(db);
    } finally {
      db.close();
    }
  }

  /**
   * Runs `fn` with its own connection, which stays open until `fn` is done. Locking the
   * vault closes the shared one, but a letter that is on its way must still be recorded.
   */
  async function withOwnEngineDb<T>(
    ctx: { store: PeopleStore; logPath: string; proofStore: EncryptedProofStore },
    household: Household,
    fn: (db: EngineDatabase) => Promise<T>,
    opts: { insideStoreWriteLock?: boolean } = {},
  ): Promise<T> {
    // Fills the database from the vault on first use.
    await withEngineDb(ctx, household, () => undefined, opts);
    const { key, dbPath } = await ensureEngineDbKey(ctx, household, Boolean(opts.insideStoreWriteLock));
    const db = new EngineDatabase(dbPath, key);
    key.fill(0);
    try {
      return await fn(db);
    } finally {
      db.close();
    }
  }

  const hasMailbox = (household: Household) =>
    resolveEmailTransportRuntimeConfig(household.settings, process.env).imapConfigured;

  /**
   * Loads the household and the open send for one broker. If a letter was sent but not
   * saved, it is saved first and returned as `recorded`. This never sends anything.
   */
  async function loadEmailSendState(
    ctx: { store: PeopleStore; logPath: string; proofStore: EncryptedProofStore },
    personId: string,
    brokerId: string,
    opts: { insideStoreWriteLock?: boolean } = {},
  ): Promise<{ household: Household; openSend?: OpenEmailSend; recorded?: EmailSendLetter }> {
    const household = await ctx.store.load();
    const openSend = await withEngineDb(
      ctx,
      household,
      (db) => db.getOpenEmailSend(personId, brokerId, new Date(now())),
      opts,
    );
    if (!openSend) return { household };
    if (openSend.status !== "accepted" || !openSend.letter) return { household, openSend };
    if (!opts.insideStoreWriteLock) {
      // Its sender may be saving it right now, so look again once the vault is free.
      return withStoreWriteLock(() =>
        loadEmailSendState(ctx, personId, brokerId, { insideStoreWriteLock: true }),
      );
    }
    try {
      await withOwnEngineDb(
        ctx,
        household,
        (db) =>
          settleOpenSend(db, openSend, {
            saveLetter: (letter) => saveSentLetter(ctx.store, personId, brokerId, letter),
            queueCopy: hasMailbox(household),
          }),
        opts,
      );
    } catch (err) {
      throw new SentEmailNotSavedError(err);
    }
    return { household: await ctx.store.load(), recorded: openSend.letter };
  }

  /**
   * Records an unconfirmed letter as sent if it is in the Sent folder. Returns whether it did.
   * If the search fails, the letter stays unconfirmed. No lock is held during the search,
   * because a slow mail server must not block every other save. After `signal` aborts, nothing
   * is saved any more.
   */
  async function recordIfInSentFolder(
    ctx: { store: PeopleStore; logPath: string; proofStore: EncryptedProofStore },
    send: OpenEmailSend,
    { signal, ...limits }: { signal: AbortSignal; maxDurationMs?: number },
  ): Promise<boolean> {
    const { personId, brokerId } = send;
    const messageId = send.letter?.message.messageId;
    if (!messageId) return false;
    try {
      const { imap } = resolveEmailTransportRuntimeConfig((await ctx.store.load()).settings, process.env);
      if (!imap) return false;
      const isInSent = await (options.findSentCopyFn ?? findSentCopy)({ ...imap, ...limits }, messageId, signal);
      if (!isInSent) return false;
      return await withStoreWriteLock(async () =>
        withOwnEngineDb(
          ctx,
          await ctx.store.load(),
          async (db) => {
            signal.throwIfAborted();
            // Does nothing if the user settled this letter or sent another one during the search.
            return recordOpenSend(db, send, {
              saveLetter: (letter) => saveSentLetter(ctx.store, personId, brokerId, letter),
              queueCopy: false,
              now: new Date(now()),
            });
          },
          { insideStoreWriteLock: true },
        ),
      );
    } catch {
      return false;
    }
  }

  /**
   * Looks for all unconfirmed letters, or only those of `target`, before a reply check.
   * Replies are matched to recorded letters, so a found letter must be recorded first.
   * All searches together get one minute. The next check looks for the rest.
   */
  async function recordLettersInSentFolder(
    ctx: { store: PeopleStore; logPath: string; proofStore: EncryptedProofStore } | null,
    {
      target = {},
      signal = sessionController.signal,
    }: { target?: { personId?: string; brokerId?: string }; signal?: AbortSignal } = {},
  ): Promise<void> {
    if (!ctx) return;
    let sends: OpenEmailSend[];
    try {
      sends = await withEngineDb(ctx, await ctx.store.load(), (db) => db.listUnrecordedEmailSends(new Date(now())));
    } catch {
      return; // Replies to recorded letters can still be checked.
    }
    const searchSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    for (const send of sends) {
      if (signal.aborted) return;
      if (target.personId && send.personId !== target.personId) continue;
      if (target.brokerId && send.brokerId !== target.brokerId) continue;
      if (send.status === "accepted") {
        // It is known to be sent, but could not be saved before. If that fails again, a later check tries it.
        await loadEmailSendState(ctx, send.personId, send.brokerId).catch(() => undefined);
      } else if (!searchSignal.aborted) {
        await recordIfInSentFolder(ctx, send, { signal: searchSignal });
      }
    }
  }

  /**
   * Checks for a send that is already claimed that its request is still as it was when the
   * letter was written. Returns the household, or undefined if the request changed. With the
   * vault lock, a change that is being saved finishes first, and a later one finds the claim.
   */
  function loadIfRequestUnchanged(
    ctx: { store: PeopleStore },
    send: { personId: string; brokerId: string },
    basedOn: BrokerEmailRequest | undefined,
  ): Promise<Household | undefined> {
    return withStoreWriteLock(async () => {
      const household = await ctx.store.load();
      const person = household.people.find((entry) => entry.id === send.personId);
      const current = person?.brokerRunHistory[send.brokerId]?.emailRequest;
      return person && emailRequestVersion(current) === emailRequestVersion(basedOn) ? household : undefined;
    });
  }

  /**
   * Sends the letter that a worker job has claimed. The vault is locked only to save it,
   * because a slow mail server must not block every other save.
   */
  async function sendJobEmail(
    ctx: { store: PeopleStore; logPath: string; proofStore: EncryptedProofStore },
    { send, stageUpdate }: ClaimedEmail,
    signal: AbortSignal,
    letter: Pick<TrackedEmail, "kind" | "basedOn"> & {
      email: Omit<TrackedEmail["email"], "sendFn">;
      describeRequest: (sent: { messageId: string; sentAt: string }) => BrokerEmailRequest;
    },
  ): Promise<{ sentAt: string }> {
    const { sent } = await withOwnEngineDb(ctx, letter.email.household, async (db) => {
      const household = await loadIfRequestUnchanged(ctx, send, letter.basedOn);
      if (!household) {
        throw Object.assign(new Error("The request changed, so nothing was sent. The job will check it again."), {
          errorCode: "REQUEST_CHANGED",
          retryable: true,
        });
      }
      requireJobPerson(household, send);
      // Locking the vault stops the worker, so a letter that is not on its way yet must stay here.
      signal.throwIfAborted();
      return sendTrackedEmail({
        db,
        send,
        kind: letter.kind,
        ...(letter.basedOn ? { basedOn: letter.basedOn } : {}),
        email: { ...letter.email, household, sendFn: options.sendSmtpEmailFn ?? sendSmtpEmail },
        now: () => new Date(now()),
        describe: (sentLetter) => {
          const request = letter.describeRequest(sentLetter);
          return { request, stageUpdate: stageUpdate({ sentAt: sentLetter.sentAt, slaDueAt: request.dueAt }) };
        },
        saveLetter: (sentLetter) =>
          withStoreWriteLock(() => saveSentLetter(ctx.store, send.personId, send.brokerId, sentLetter)),
      });
    });
    return { sentAt: sent.sentAt };
  }

  /**
   * Ensures a persistent EngineDatabase + DurableJobRunner is active when the
   * long-running HTTP server boots (`start()`). Stopped cleanly on lock/close.
   */
  async function startPersistentEngineRunner(
    ctx: { store: PeopleStore; logPath: string; proofStore: EncryptedProofStore },
    household?: Household,
  ): Promise<EngineDatabase | null> {
    const startGen = unlockGeneration;
    if (serverDisposed) return null;
    if (activeEngineDb && activeEngineDb.isOpen() && activeEngineDbGen === startGen) {
      return activeEngineDb;
    }
    closeEngineDb();
    const { loaded, key, dbPath } = await ensureEngineDbKey(ctx, household, false);
    if (serverDisposed || unlockGeneration !== startGen) {
      key.fill(0);
      return null;
    }
    const db = new EngineDatabase(dbPath, key);
    key.fill(0);
    db.backfillFromHousehold(loaded);
    backfilledEngineDbKey = `${unlockGeneration}:${dbPath}`;

    const runner = new DurableJobRunner(
      db,
      createAutonomousJobHandlers({
        db,
        getHousehold: () => ctx.store.load(),
        getAdapter: (brokerId) => resolveAdapter(brokerId),
        channelOptions: () => {
          const effective = resolveEffectiveSettings(savedSettings, process.env);
          const mailRuntime = resolveEmailTransportRuntimeConfig(savedSettings, process.env);
          const hasLocalCaptchaSolver = Boolean(
            effective.builtinSolverEnabled || effective.turnstileSolverUrl || effective.flaresolverrUrl,
          );
          return {
            hasLocalCaptchaSolver,
            emailAvailable: mailRuntime.smtpConfigured,
          };
        },
        ...createWorkerBrowserActions({
          store: ctx.store,
          logPath: ctx.logPath,
          withBrowserPage,
          proofStore: ctx.proofStore,
          serializeSave: withStoreWriteLock,
          throttler: brokerThrottler,
        }),
        executeEmailOptOut: async (person, household, adapter, candidate, claimed, signal) => {
          const runtimeMail = resolveEmailTransportRuntimeConfig(household.settings, process.env);
          if (!runtimeMail.smtpConfigured || !runtimeMail.fromAddress) {
            const err = new Error("SMTP transport not configured for automated email opt-out.") as Error & {
              errorCode: string;
              retryable: boolean;
            };
            err.errorCode = "SMTP_NOT_CONFIGURED";
            err.retryable = false;
            throw err;
          }
          const target = resolveBrokerTarget(adapter.brokerId, household);
          if (!target?.complianceEmail) {
            const err = new Error("Broker has no verified compliance email.") as Error & {
              errorCode: string;
              retryable: boolean;
            };
            err.errorCode = "NO_COMPLIANCE_EMAIL";
            err.retryable = false;
            throw err;
          }
          const replyAlias = buildBrokerAliasAddress(
            {
              fromAddress: runtimeMail.fromAddress,
              aliasStrategy: runtimeMail.aliasStrategy,
              aliasDomain: runtimeMail.aliasDomain,
              aliasPrefix: runtimeMail.aliasPrefix,
            },
            adapter.brokerId,
          );
          const pii = personToPiiProfile(person, household);
          const existing = person.brokerRunHistory?.[adapter.brokerId]?.emailRequest;
          const priorRequest = openEmailRequest(existing, now());
          const scoredMatch = scoreCandidate(candidate, pii, {
            brokerId: adapter.brokerId,
            dismissedCandidates: person.dismissedCandidates,
          });
          const draft = draftRemovalEmail({
            brokerId: adapter.brokerId,
            brokerName: target.brokerName,
            legalEntityName: target.legalEntityName,
            complianceEmail: target.complianceEmail,
            person: pii,
            match: scoredMatch,
            referenceId: priorRequest?.ref,
            allowedProfileHosts: target.allowedProfileHosts,
            authorizationRole: person.authorizationRole,
            writtenPermissionOnFile: person.writtenPermissionOnFile,
            replyToEmail: replyAlias,
            brokerDisclosures: target.tierBEntry?.disclosures,
          });
          return sendJobEmail(ctx, claimed, signal, {
            kind: "initial",
            basedOn: existing,
            email: { draft, brokerId: adapter.brokerId, transport: runtimeMail, household, existingRequest: priorRequest, replyAlias },
            describeRequest: ({ messageId, sentAt }) => ({
              ref: draft.referenceId,
              state: "sent",
              sentAt: priorRequest?.sentAt ?? sentAt,
              brokerTicketId: priorRequest?.brokerTicketId,
              refusalCount: priorRequest?.refusalCount ?? 0,
              lastUpdatedAt: sentAt,
              transport: "smtp",
              messageId,
              replyAlias,
              lastReplyMessageId: priorRequest?.lastReplyMessageId,
              ...sentLawRecord(draft, sentAt, priorRequest),
              observedTarget: observedTargetFrom(scoredMatch),
            }),
          });
        },
        executeEmailFollowUp: async (person, household, adapter, kind, claimed, signal) => {
          const runtimeMail = resolveEmailTransportRuntimeConfig(household.settings, process.env);
          if (!runtimeMail.smtpConfigured || !runtimeMail.fromAddress) {
            const err = new Error("SMTP transport not configured for follow-up email.") as Error & {
              errorCode: string;
              retryable: boolean;
            };
            err.errorCode = "SMTP_NOT_CONFIGURED";
            err.retryable = false;
            throw err;
          }
          const existing = person.brokerRunHistory?.[adapter.brokerId]?.emailRequest;
          const target = resolveBrokerTarget(adapter.brokerId, household);
          if (!existing || !target?.complianceEmail) {
            const err = new Error("No prior sent email request found for follow-up.") as Error & {
              errorCode: string;
              retryable: boolean;
            };
            err.errorCode = "NO_PRIOR_EMAIL_REQUEST";
            err.retryable = false;
            throw err;
          }
          const replyAlias =
            existing.replyAlias ??
            buildBrokerAliasAddress(
              {
                fromAddress: runtimeMail.fromAddress,
                aliasStrategy: runtimeMail.aliasStrategy,
                aliasDomain: runtimeMail.aliasDomain,
                aliasPrefix: runtimeMail.aliasPrefix,
              },
              adapter.brokerId,
            );
          const followUpKind: FollowUpEmailKind =
            kind === "final_notice" ? "final_notice" : "overdue_reminder";
          const draft = draftFollowUpEmail({
            kind: followUpKind,
            brokerId: adapter.brokerId,
            brokerName: target.brokerName,
            legalEntityName: target.legalEntityName,
            complianceEmail: target.complianceEmail,
            person: personToPiiProfile(person, household),
            referenceId: existing.ref,
            originalSentAt: existing.sentAt,
            brokerTicketId: existing.brokerTicketId,
            profileUrl: existing.observedTarget?.profileUrl,
            isTierA: target.tier === "tier_a",
            observedName: existing.observedTarget?.observedName,
            observedCity: existing.observedTarget?.observedCity,
            observedState: existing.observedTarget?.observedState,
            jurisdictionId: followUpJurisdictionId(existing, person.addresses),
            allowedProfileHosts: target.allowedProfileHosts,
            authorizationRole: person.authorizationRole,
            writtenPermissionOnFile: person.writtenPermissionOnFile,
            replyToEmail: replyAlias,
          });
          return sendJobEmail(ctx, claimed, signal, {
            kind: kind === "final_notice" ? "final_notice" : "follow_up",
            basedOn: existing,
            email: { draft, brokerId: adapter.brokerId, transport: runtimeMail, household, existingRequest: existing, replyAlias },
            describeRequest: ({ messageId, sentAt }) => ({
              ...existing,
              ...sentLawRecord(draft, sentAt, existing),
              state: kind === "final_notice" ? "final_notice_sent" : existing.state,
              lastUpdatedAt: sentAt,
              messageId,
            }),
          });
        },
        settleEmailSend: async (send) => {
          try {
            const household = await ctx.store.load();
            await withOwnEngineDb(ctx, household, (ownDb) =>
              settleOpenSend(ownDb, send, {
                saveLetter: (letter) =>
                  withStoreWriteLock(() => saveSentLetter(ctx.store, send.personId, send.brokerId, letter)),
                queueCopy: hasMailbox(household),
              }),
            );
          } catch (err) {
            throw new SentEmailNotSavedError(err);
          }
        },
        hasMailbox,
        recordIfInSentFolder: (send, signal) => recordIfInSentFolder(ctx, send, { signal }),
        saveSentCopy: async (message, signal) => {
          const { imap } = resolveEmailTransportRuntimeConfig((await ctx.store.load()).settings, process.env);
          return imap ? (options.saveSentCopyFn ?? saveSentCopy)(imap, message, signal) : "no_mailbox";
        },
        executeImapSync: async function* (_household, signal) {
          await recordLettersInSentFolder(ctx, { signal });
          const household = await ctx.store.load();
          const runtimeMail = resolveEmailTransportRuntimeConfig(household.settings, process.env);
          if (!runtimeMail.imapConfigured) return;
          const attributionFor = (current: Household) =>
            buildReplyAttributionContext(
              current,
              (id, latest) => resolveBrokerTarget(id, latest)?.complianceEmail,
            );
          let attribution = attributionFor(household);
          for (const person of household.people) {
            for (const [brokerId, entry] of Object.entries(person.brokerRunHistory ?? {})) {
              const existing = entry.emailRequest;
              if (!existing || existing.state === "done_claimed" || existing.state === "no_record") continue;
              const target = resolveBrokerTarget(brokerId, household);
              if (!target?.complianceEmail) continue;
              const confirmationLinkPolicy = buildBrokerConfirmationPolicy(brokerId, household) ?? undefined;
              const synced = await syncBrokerRepliesViaImap({
                transport: runtimeMail,
                brokerComplianceEmail: target.complianceEmail,
                personId: person.id,
                brokerId,
                existingRequest: existing,
                attribution,
                now: new Date(now()),
                confirmationLinkPolicy,
                fetchFn: options.fetchImapRepliesFn ?? fetchBrokerRepliesViaImap,
              });
              const saved = await withStoreWriteLock(() =>
                saveReplySync(ctx.store, {
                  personId: person.id,
                  brokerId,
                  basedOn: existing,
                  synced,
                  now: new Date(now()),
                }),
              );
              if (saved.household) attribution = attributionFor(saved.household);
              if (saved.requestSaved && synced.classification) {
                const cat = synced.classification.category;
                const firstConfirmUrl = synced.confirmationLinks?.find(
                  (l) => l.safeToVisit && l.domainTrusted,
                )?.url;
                const mappedClass =
                  cat === "done_claimed" || cat === "no_record"
                    ? "confirmed"
                    : cat === "click_link" && firstConfirmUrl
                      ? "click_link"
                      : cat === "wants_details" || cat === "wants_id" || cat === "use_form"
                        ? "need_info"
                        : cat === "refused"
                          ? "refused"
                          : cat === "bounced"
                            ? "bounced"
                            : "unknown";
                yield {
                  personId: person.id,
                  brokerId,
                  referenceId: existing.ref,
                  subject: `Broker reply (${brokerId})`,
                  body: synced.classification.summary,
                  sender: target.complianceEmail,
                  classification: mappedClass,
                  ...(firstConfirmUrl ? { confirmationUrl: firstConfirmUrl } : {}),
                  receivedAt: new Date(now()).toISOString(),
                };
              }
            }
          }
        },
        executeConfirmLink: async (person, validatedUrl, adapter) => {
          /** Opening a browser is slow, so this reads what the user changed meanwhile. */
          const visit = async (
            click: (policy: ConfirmationLinkTrustPolicy) => Promise<ConfirmLinkClickResult>,
          ) => {
            const household = await ctx.store.load();
            requireJobPerson(household, { personId: person.id, brokerId: adapter.brokerId });
            const policy = buildBrokerConfirmationPolicy(adapter.brokerId, household);
            return policy && click(policy);
          };
          const { confirmLinkClickFn } = options;
          const outcome = confirmLinkClickFn
            ? await visit((policy) => confirmLinkClickFn(validatedUrl, policy))
            : await withBrowserPage((page) =>
                visit((policy) =>
                  clickVerifiedConfirmationLink(page, validatedUrl, policy, { allowAutoConfirm: true }),
                ),
              );
          if (!outcome) return { ok: false, summaryCode: "CONFIRM_POLICY_MISSING" };
          return {
            ok: outcome.confirmed,
            summaryCode: outcome.confirmed ? "CONFIRM_LINK_VERIFIED" : "CONFIRM_LINK_FAILED",
          };
        },
        executeHealthProbe: async (adapter, signal) => {
          const check = validateBrokerConfirmationUrl(adapter.searchUrl, adapter.optOutUrl, adapter.searchUrl);
          if (!check.valid || !check.normalizedUrl) {
            return { ok: false };
          }
          try {
            const res = await fetch(check.normalizedUrl, {
              method: "HEAD",
              redirect: "manual",
              signal,
            });
            return { ok: res.status > 0 && res.status < 500, statusCode: res.status };
          } catch {
            return { ok: false };
          }
        },
        now: () => new Date(now()),
      }),
      {
        now: () => new Date(now()),
        ...(options.backgroundWorkerPollIntervalMs
          ? { pollIntervalMs: options.backgroundWorkerPollIntervalMs }
          : {}),
      },
    );
    runner.start();

    activeEngineDb = db;
    activeEngineDbGen = unlockGeneration;
    activeJobRunner = runner;
    return db;
  }

  function lockSession(reason: "manual" | "idle_timeout"): void {
    const wasUnlocked = isSessionUnlocked();
    const expiredMinutes = idleTimeoutMinutes || DEFAULT_SESSION_IDLE_MINUTES;
    const keepBackground = reason === "idle_timeout" && backgroundSchedulerArmed;
    unlockGeneration += 1;
    sessionController.abort();
    sessionController = new AbortController();
    closeEngineDb();
    passphraseSession.lock();
    bwsUnlocked = false;
    sessionToken = null;
    lastActivityAt = null;
    // Always scrub savedSettings (including any SMTP/IMAP credentials) from server RAM on lock,
    // including UI idle auto-lock; background ticks load only what they need on demand from the encrypted store.
    savedSettings = undefined;
    runJobs.clear();
    if (!keepBackground) {
      disarmBackgroundScheduler();
      inAppScheduler.stop();
      activeRunController?.abort();
      activeRunController = null;
      if (activeRunId !== "scheduler") {
        activeRunId = null;
      }
      applyRuntimeSettings(undefined);
    } else {
      // UI auto-lock terminates any interactive browser-triggered run while preserving unattended search ticks.
      if (activeRunId !== "scheduler") {
        activeRunController?.abort();
        activeRunController = null;
        activeRunId = null;
      }
    }
    if (reason === "idle_timeout" && wasUnlocked) {
      // DISA ASD STIG V-222445: non-PII session timeout audit notice.
      if (keepBackground) {
        console.warn(
          `[abrogare] UI session auto-locked after ${expiredMinutes}m of inactivity; unattended search-only scheduler remains active.`,
        );
      } else {
        console.warn(
          `[abrogare] Session auto-locked after ${expiredMinutes}m of inactivity.`,
        );
      }
    }
  }

  function checkIdleTimeout(opts: { isBackgroundCheck?: boolean } = {}): void {
    if (!isSessionUnlocked() || sessionIdleTimeoutMs <= 0) return;
    // Pause inactivity expiration while an interactive broker run is actively executing.
    // Background scheduler timer checks MUST enforce idle expiry rather than extending it.
    if (!opts.isBackgroundCheck && activeRunId !== null && activeRunId !== "scheduler") {
      lastActivityAt = now();
      return;
    }
    if (lastActivityAt !== null && now() - lastActivityAt >= sessionIdleTimeoutMs) {
      lockSession("idle_timeout");
    }
  }

  function buildSessionCookieHeader(value: string, secure: boolean, clear = false): string {
    const attrs = [
      `${SESSION_COOKIE_NAME}=${value}`,
      "HttpOnly",
      "SameSite=Strict",
      "Path=/api",
    ];
    if (secure) attrs.push("Secure");
    if (clear) attrs.push("Max-Age=0");
    return attrs.join("; ");
  }

  function serializeEmailStatus<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = emailStatusQueues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const cleanup = run.finally(() => {
      if (emailStatusQueues.get(key) === cleanup) emailStatusQueues.delete(key);
    });
    emailStatusQueues.set(key, cleanup);
    return run;
  }

  const createBwsStore =
    options.createBwsStore ?? ((secretId: string) => new BitwardenSecretsPeopleStore(secretId));
  const withBrowserPage = options.withBrowserPage ?? defaultWithBrowserPage;
  const resolveAdapter = options.getAdapter ?? getBrokerAdapter;
  const allowedOrigin = parseAllowedOrigin(
    options.allowedOrigin ?? readAppEnv("ALLOWED_ORIGIN"),
  );

  function resolveSchedulerContext(): {
    store: PeopleStore;
    logPath: string;
    proofStore: EncryptedProofStore;
  } | null {
    checkIdleTimeout({ isBackgroundCheck: true });
    if (isSessionUnlocked()) {
      return resolveHouseholdContext();
    }
    if (!backgroundSchedulerArmed) {
      return null;
    }
    const boundBgGeneration = backgroundSchedulerGeneration;
    const bgSignal = backgroundSchedulerAbortController?.signal;
    const wrapBackgroundStore = (inner: PeopleStore): PeopleStore => {
      const assertActive = () => {
        if (
          !backgroundSchedulerArmed ||
          boundBgGeneration !== backgroundSchedulerGeneration ||
          bgSignal?.aborted
        ) {
          throw new Error("Vault was manually locked while background scheduled scan was in progress.");
        }
      };
      return {
        name: inner.name,
        async load() {
          assertActive();
          const household = await inner.load();
          assertActive();
          return household;
        },
        async update(change, options) {
          assertActive();
          const household = await inner.update(
            (current) => {
              assertActive();
              return change(current);
            },
            bgSignal ? { ...options, signal: bgSignal } : options,
          );
          assertActive();
          return household;
        },
      };
    };
    const source = resolveUnlockSource();
    if (source.kind === "bws" && backgroundSchedulerBwsSecretId) {
      const logPath = runLogPathFor({ kind: "bws", secretId: backgroundSchedulerBwsSecretId });
      return {
        store: wrapBackgroundStore(createBwsStore(backgroundSchedulerBwsSecretId)),
        logPath,
        proofStore: new EncryptedProofStore(
          proofDirForStore({ bwsSecretId: backgroundSchedulerBwsSecretId, fallbackDir: dirname(logPath) }),
        ),
      };
    }
    if (source.kind !== "bws" && backgroundSchedulerPassphrase) {
      const storePath = readAppEnv("WEB_STORE_PATH");
      if (!storePath) return null;
      const logPath = runLogPathFor({ kind: "local-file", path: storePath });
      return {
        store: wrapBackgroundStore(
          new LocalEncryptedFileStore(storePath, backgroundSchedulerPassphrase),
        ),
        logPath,
        proofStore: new EncryptedProofStore(
          proofDirForStore({ storePath, fallbackDir: dirname(logPath) }),
        ),
      };
    }
    return null;
  }

  const inAppScheduler = new InAppScheduler({
    getContext: () => resolveSchedulerContext(),
    isRunBusy: () => activeRunId !== null,
    onRunStart: () => {
      if (activeRunId === null) activeRunId = "scheduler";
    },
    onRunEnd: () => {
      if (activeRunId === "scheduler") activeRunId = null;
    },
    resolveAdapters: (includeBrokerIds) => {
      const ids = includeBrokerIds.length > 0 ? includeBrokerIds : listBrokerIds();
      return ids
        .map((id) => resolveAdapter(id))
        .filter((a): a is BrokerAdapter => Boolean(a));
    },
    withBrowserPage,
    serializeSave: withStoreWriteLock,
    throttler: brokerThrottler,
    defaultIdleMinutes,
    // The scheduler keeps its own access to the vault after an idle lock.
    beforeReplyCheck: (signal) => recordLettersInSentFolder(resolveSchedulerContext(), { signal }),
    fetchImapRepliesFn: options.fetchImapRepliesFn,
    confirmLinkClickFn: options.confirmLinkClickFn,
    ...(options.schedulerSetTimer ? { setTimer: options.schedulerSetTimer } : {}),
    ...(options.schedulerClearTimer ? { clearTimer: options.schedulerClearTimer } : {}),
    now: () => new Date(now()),
  });
  options.onRegisterCleanup?.(() => {
    serverDisposed = true;
    sessionController.abort();
    closeEngineDb();
    disarmBackgroundScheduler();
    inAppScheduler.stop();
  });

  // Hardened response headers (DISA ASD STIG V-222602, V-222609, V-222606, V-222600).
  app.use("/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Content-Security-Policy")) {
      c.header("Content-Security-Policy", SECURITY_CSP);
    }
    c.header("X-Frame-Options", "DENY");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Permissions-Policy", "camera=(), geolocation=(), microphone=(), payment=(), usb=()");
    c.header("Cross-Origin-Opener-Policy", "same-origin");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    if (options?.enableHsts) {
      c.header("Strict-Transport-Security", "max-age=31536000");
    }
  });

  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    checkIdleTimeout();

    const method = c.req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const secFetchSite = c.req.header("sec-fetch-site")?.toLowerCase();
      if (secFetchSite === "cross-site") {
        return c.json({ error: "Cross-site requests are not allowed." }, 403);
      }

      const origin = c.req.header("origin");
      if (origin && !LOCALHOST_ORIGIN_RE.test(origin) && origin !== allowedOrigin) {
        return c.json(
          {
            error:
              "Cross-origin requests are not allowed. If accessing over LAN or a reverse proxy, set ABROGARE_ALLOWED_ORIGIN to this exact origin.",
          },
          403,
        );
      }
      // On LAN/NAS/reverse-proxy deployments (where ABROGARE_ALLOWED_ORIGIN is set),
      // reject state-changing API calls that omit the Origin header so unauthenticated
      // scripts/containers on the same network cannot drive the API.
      if (allowedOrigin && !origin) {
        return c.json(
          { error: "Missing Origin header. Requests must originate from the allowed Web UI origin." },
          403,
        );
      }
    }

    // DISA ASD STIG V-222576 / V-222582: enforce per-unlock HttpOnly SameSite=Strict
    // session cookie on all unlocked API endpoints so other LAN devices or containers
    // sharing the host network cannot access an unlocked session.
    const path = c.req.path;
    const isPublicEndpoint =
      path === "/api/health" ||
      path === "/api/unlock" ||
      path === "/api/unlock/status";
    if (!isPublicEndpoint && isSessionUnlocked()) {
      const provided = parseCookieValue(c.req.header("cookie"), SESSION_COOKIE_NAME);
      if (!tokensEqual(provided, sessionToken)) {
        return c.json(
          { error: "Session authentication required. Unlock Abrogare in your browser to continue." },
          401,
        );
      }
      lastActivityAt = now();
    }

    await next();
    c.header("Cache-Control", "no-store");
  });

  async function storeExists(): Promise<boolean> {
    const storePath = readAppEnv("WEB_STORE_PATH");
    if (!storePath) return false;
    try {
      await access(storePath);
      return true;
    } catch {
      return false;
    }
  }

  function wrapRevocableStore(inner: PeopleStore, boundGeneration: number): PeopleStore {
    const assertActive = () => {
      if (boundGeneration !== unlockGeneration || !isSessionUnlocked()) {
        throw new Error("Household store session was locked.");
      }
    };
    return {
      name: inner.name,
      async load() {
        assertActive();
        const household = await inner.load();
        assertActive();
        return household;
      },
      async update(change, options) {
        assertActive();
        return inner.update((household) => {
          // The vault may have been locked while it was being read.
          assertActive();
          return change(household);
        }, options);
      },
    };
  }

  function resolveHouseholdContext(): {
    store: PeopleStore;
    logPath: string;
    proofStore: EncryptedProofStore;
  } | null {
    const boundGeneration = unlockGeneration;
    const source = resolveUnlockSource();
    if (source.kind === "bws") {
      if (!bwsUnlocked) return null;
      const logPath = runLogPathFor({ kind: "bws", secretId: source.secretId });
      return {
        store: wrapRevocableStore(createBwsStore(source.secretId), boundGeneration),
        logPath,
        proofStore: new EncryptedProofStore(
          proofDirForStore({ bwsSecretId: source.secretId, fallbackDir: dirname(logPath) }),
        ),
      };
    }
    if (!passphraseSession.hasPassphrase()) return null;
    const storePath = readAppEnv("WEB_STORE_PATH");
    if (!storePath) return null;
    const logPath = runLogPathFor({ kind: "local-file", path: storePath });
    return {
      store: wrapRevocableStore(
        new LocalEncryptedFileStore(storePath, passphraseSession.getPassphrase()),
        boundGeneration,
      ),
      logPath,
      proofStore: new EncryptedProofStore(
        proofDirForStore({ storePath, fallbackDir: dirname(logPath) }),
      ),
    };
  }

  // Opt-in Tier 1 PII-free MCP Streamable HTTP endpoint (Spec 004 AC-5, Spec 026; OFF by default).
  const resolveMcpDeps = (): import("@abrogare/core").AbrogareMcpDeps => {
    checkIdleTimeout();
    const source = resolveUnlockSource();
    const lockedLogPath =
      source.kind === "bws"
        ? runLogPathFor({ kind: "bws", secretId: source.secretId })
        : readAppEnv("WEB_STORE_PATH")
          ? runLogPathFor({ kind: "local-file", path: readAppEnv("WEB_STORE_PATH")! })
          : null;
    return {
      getUnlockedContext: () => resolveHouseholdContext(),
      getLockedLogPath: () => lockedLogPath,
      getAdapter: resolveAdapter,
      withBrowserPage,
      beforeReplyCheck: (target) => recordLettersInSentFolder(resolveHouseholdContext(), { target }),
      fetchImapRepliesFn: options.fetchImapRepliesFn,
      serializeSave: withStoreWriteLock,
      throttler: brokerThrottler,
      now: () => new Date(now()),
    };
  };
  const resolveEffectiveMcp = (): EffectiveMcpConfig =>
    resolveEffectiveMcpConfig({ env: process.env, configOverride: options.mcp });

  options.onRegisterMcpResolver?.({
    resolveDeps: resolveMcpDeps,
    resolveConfig: resolveEffectiveMcp,
  });

  registerMcpRoute(app, resolveMcpDeps, resolveEffectiveMcp);

  app.get("/api/system/status", async (c) => {
    const unlocked = isSessionUnlocked();
    const effective = resolveEffectiveSettings(
      unlocked ? savedSettings : undefined,
      process.env,
      defaultIdleMinutes,
    );
    const shouldProbe = c.req.query("probe") === "1";
    if (shouldProbe && !unlocked) {
      return c.json(
        { error: "Household store is locked. Unlock Abrogare before probing solver endpoints." },
        423,
      );
    }
    const flaresolverrReachable =
      shouldProbe && effective.flaresolverrUrl
        ? await probeFlareSolverr(effective.flaresolverrUrl)
        : null;
    const turnstileSolverReachable =
      shouldProbe && effective.turnstileSolverUrl
        ? await probeTurnstileSolver(effective.turnstileSolverUrl)
        : null;

    const builtinSolverEnabled = effective.builtinSolverEnabled;
    const builtinSolverUnavailableReason = getBuiltinSolverUnavailableReason() ?? null;
    const builtinSolverAvailable = builtinSolverUnavailableReason === null;
    const recaptchaModelPath =
      process.env.ABROGARE_RECAPTCHA_MODEL_PATH?.trim() || CONTAINER_RECAPTCHA_MODEL_PATH;
    const recaptchaModelPresent = existsSync(recaptchaModelPath);
    const recaptchaSidecarConfigured = Boolean(
      process.env.ABROGARE_RECAPTCHA_SOLVER_URL?.trim(),
    );

    const schedState = inAppScheduler.getState();

    return c.json({
      builtinSolverEnabled,
      builtinSolverAvailable,
      builtinSolverUnavailableReason,
      recaptchaModelPresent,
      recaptchaSidecarConfigured,
      solverProbeRequiresUnlock: !unlocked,
      flaresolverrConfigured: Boolean(effective.flaresolverrUrl),
      flaresolverrReachable,
      flaresolverrTimeoutMs: effective.flaresolverrTimeoutMs,
      turnstileSolverConfigured: Boolean(effective.turnstileSolverUrl),
      turnstileSolverReachable,
      paywallBypassEnabled: effective.allowPaywallBypass,
      sessionIdleMinutes: effective.sessionIdleMinutes,
      brokerThrottle: effective.brokerThrottle,
      activeCooldowns: unlocked ? brokerThrottler.getActiveCooldowns() : [],
      registeredBrokersCount: listBrokerIds().length,
      tierBCatalogCount: loadBundledTierBCatalog().recordCount,
      activeRunId,
      scheduler: (() => {
        if (unlocked) {
          return {
            enabled: schedState.enabled,
            running: schedState.running,
            backgroundActive: false,
            keepRunningWhenLocked: effective.scheduler.keepRunningWhenLocked,
            tickIntervalMinutes: schedState.tickIntervalMinutes,
            recheckIntervalDays: schedState.recheckIntervalDays,
            syncImapReplies: schedState.syncImapReplies,
            nextTickAt: schedState.nextTickAt,
            lastOutcome: schedState.lastTick?.outcome ?? null,
            lastCompletedAt: schedState.lastTick?.completedAt ?? null,
          };
        }
        // Issue #113: While UI is idle-locked and background scheduler remains armed,
        // return real non-PII schedule state (enabled, running, nextTickAt, lastOutcome)
        // instead of false enabled:false / nextTickAt:null.
        if (backgroundSchedulerArmed) {
          return {
            enabled: schedState.enabled,
            running: schedState.running,
            backgroundActive: true,
            keepRunningWhenLocked: effective.scheduler.keepRunningWhenLocked,
            tickIntervalMinutes: schedState.tickIntervalMinutes,
            recheckIntervalDays: schedState.recheckIntervalDays,
            syncImapReplies: schedState.syncImapReplies,
            nextTickAt: schedState.nextTickAt,
            lastOutcome: schedState.lastTick?.outcome ?? null,
            lastCompletedAt: schedState.lastTick?.completedAt ?? null,
          };
        }
        return {
          enabled: false,
          running: false,
          backgroundActive: false,
          keepRunningWhenLocked: effective.scheduler.keepRunningWhenLocked,
          tickIntervalMinutes: effective.scheduler.tickIntervalMinutes,
          recheckIntervalDays: effective.scheduler.recheckIntervalDays,
          syncImapReplies: effective.scheduler.syncImapReplies,
          nextTickAt: null,
          lastOutcome: null,
          lastCompletedAt: null,
        };
      })(),
    });
  });

  app.get("/api/dashboard", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;
    let household: Household;
    try {
      household = await ctx.store.load();
    } catch {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    const effective = resolveEffectiveSettings(household.settings, process.env, defaultIdleMinutes);
    const nowDate = new Date(now());
    const dashboard = buildHouseholdDashboard(household, {
      recheckIntervalDays: effective.scheduler.recheckIntervalDays,
      now: nowDate,
    });
    const peopleById = new Map(
      household.people.map((p) => [
        p.id,
        [p.firstName, p.middleName, p.lastName].filter(Boolean).join(" "),
      ]),
    );
    const logger = new JsonlRunLogger(ctx.logPath);
    const rawLogs = await logger.readAll();
    // Re-verify session generation after all async I/O so manual Lock mid-request never leaks PII.
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    const recentActivity = rawLogs
      .slice()
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, 12)
      .map((entry) => ({
        timestamp: entry.timestamp,
        personId: entry.personId,
        personName: peopleById.get(entry.personId) ?? "Unknown member",
        brokerId: entry.broker,
        brokerName: resolveBrokerTarget(entry.broker, household)?.brokerName ?? entry.broker,
        status: entry.status,
        dryRun: entry.evidence?.dryRun === true,
        message: entry.error ?? null,
      }));
    const schedState = inAppScheduler.getState();
    const duePairsCount = countDueBrokerPairs(
      household,
      effective.scheduler.includeBrokerIds.length > 0
        ? effective.scheduler.includeBrokerIds
        : listBrokerIds(),
      nowDate,
      effective.scheduler.recheckIntervalDays,
    );
    const brokers = listBrokerIds().map((brokerId) => {
      const adapter = resolveAdapter(brokerId);
      return {
        brokerId,
        brokerName: adapter?.brokerName ?? brokerId,
        complianceEmail: adapter?.complianceEmail ?? null,
        legalEntityName: adapter?.legalEntityName ?? null,
        complianceSource: adapter?.complianceSource ?? null,
        sharedPortalFamily: adapter?.sharedPortalFamily ?? null,
      };
    });
    const summaryByPersonId = new Map(dashboard.people.map((p) => [p.personId, p]));
    const unifiedPeople = household.people.map((person) => {
      const summary = summaryByPersonId.get(person.id);
      return {
        ...(summary ?? {}),
        id: person.id,
        firstName: person.firstName,
        lastName: person.lastName,
        dropTracking: person.dropTracking ?? null,
        brokers: listBrokerIds().map((brokerId) => {
          const history = person.brokerRunHistory[brokerId];
          return {
            brokerId,
            lastRunAt: history?.lastRunAt ?? null,
            lastStatus: history?.lastStatus ?? null,
            emailRequest: history?.emailRequest ?? null,
            statutoryDeadlines: history?.emailRequest
              ? computeStatutoryDeadlines({
                  sentAt: history.emailRequest.sentAt,
                  jurisdictionId: history.emailRequest.jurisdictionId,
                  addresses: person.addresses,
                  state: history.emailRequest.state,
                  now: nowDate,
                })
              : null,
            isDue: isDue(person, brokerId, nowDate),
            recheckIntervalDays: getRecheckIntervalDays(brokerId),
          };
        }),
      };
    });
    const compliance = summarizeHouseholdCompliance(household, nowDate);
    return c.json({
      ...dashboard,
      people: unifiedPeople,
      brokers,
      compliance,
      jurisdictions: listJurisdictions().map((j) => ({
        ...j,
        inForce: isJurisdictionInForce(j, nowDate),
      })),
      recentActivity,
      emailTransport: {
        smtpConfigured: Boolean(
          effective.emailTransport.smtpHost &&
            effective.emailTransport.username &&
            effective.emailTransport.hasPassword,
        ),
        imapConfigured: Boolean(
          effective.emailTransport.imapHost &&
            effective.emailTransport.username &&
            (effective.emailTransport.hasImapPassword || effective.emailTransport.hasPassword),
        ),
      },
      scheduler: {
        ...schedState,
        keepRunningWhenLocked: effective.scheduler.keepRunningWhenLocked,
        duePairsCount,
        sessionIdleMinutes: effective.sessionIdleMinutes,
      },
    });
  });

  app.get("/api/onboarding/plan", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;
    let household: Household;
    try {
      household = await ctx.store.load();
    } catch {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    return c.json(buildOnboardingPlan(household));
  });

  app.get("/api/privacy-shield", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;
    let household: Household;
    try {
      household = await ctx.store.load();
    } catch {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    const includeOutOfState = c.req.query("includeOutOfState") === "1";
    return c.json(summarizePrivacyShield(household, { includeOutOfState }));
  });

  app.put("/api/privacy-shield/:moduleId", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;
    const moduleId = c.req.param("moduleId");
    if (!getPrivacyShieldModule(moduleId)) {
      return c.json({ error: "Unknown Privacy Shield module." }, 404);
    }

    let body: { completed?: boolean; notes?: string };
    try {
      body = (await c.req.json()) as { completed?: boolean; notes?: string };
    } catch {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    if (typeof body.completed !== "boolean") {
      return c.json({ error: "Field 'completed' (boolean) is required." }, 400);
    }

    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      let entry!: ReturnType<typeof setPrivacyShieldModuleStatus>;
      const household = await ctx.store.update((current) => {
        entry = setPrivacyShieldModuleStatus(current, moduleId, {
          completed: body.completed === true,
          notes: typeof body.notes === "string" ? body.notes : undefined,
          now: new Date(now()),
        });
        return current;
      });
      return c.json({
        moduleId,
        completed: body.completed === true,
        entry,
        summary: summarizePrivacyShield(household),
      });
    });
  });

  app.get("/api/calendar/checkins.ics", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;
    let household: Household;
    try {
      household = await ctx.store.load();
    } catch {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    const effective = resolveEffectiveSettings(household.settings, process.env, defaultIdleMinutes);
    const rawInterval = Number.parseInt(c.req.query("intervalDays") ?? "", 10);
    const intervalDays =
      Number.isFinite(rawInterval) && rawInterval >= 7 && rawInterval <= 365
        ? rawInterval
        : effective.scheduler.recheckIntervalDays;
    const ics = generateCheckInCalendarIcs(household, {
      intervalDays,
      now: new Date(now()),
    });
    c.header("Content-Type", "text/calendar; charset=utf-8");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Content-Disposition", 'attachment; filename="abrogare-privacy-checkins.ics"');
    return c.body(ics);
  });

  app.post("/api/backup/export", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    let body: { passphrase?: string };
    try {
      body = (await c.req.json()) as { passphrase?: string };
    } catch {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    if (typeof body.passphrase !== "string" || body.passphrase.length < 12) {
      return c.json(
        { error: "Backup passphrase must be at least 12 characters long." },
        400,
      );
    }

    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      const household = await ctx.store.load();
      const exportedAtDate = new Date(now());
      const backup = await exportEncryptedVaultBackup(household, body.passphrase!, {
        now: exportedAtDate,
      });
      await ctx.store.update((current) => ({ ...current, lastBackupAt: backup.exportedAt }));

      const dateSlug = backup.exportedAt.slice(0, 10);
      c.header("Content-Type", "application/json; charset=utf-8");
      c.header("X-Content-Type-Options", "nosniff");
      c.header(
        "Content-Disposition",
        `attachment; filename="abrogare-backup-${dateSlug}.json"`,
      );
      return c.body(JSON.stringify(backup, null, 2));
    });
  });

  app.post("/api/backup/restore", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    let body: { backup?: unknown; passphrase?: string; dryRun?: boolean };
    try {
      body = (await c.req.json()) as { backup?: unknown; passphrase?: string; dryRun?: boolean };
    } catch {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    if (typeof body.passphrase !== "string" || !body.passphrase) {
      return c.json({ error: "Backup passphrase is required." }, 400);
    }
    const rawBackup =
      typeof body.backup === "string"
        ? body.backup
        : body.backup && typeof body.backup === "object"
          ? JSON.stringify(body.backup)
          : "";
    if (!rawBackup) {
      return c.json({ error: "Field 'backup' (encrypted JSON string or object) is required." }, 400);
    }
    const dryRun = body.dryRun === true;

    let restored: Awaited<ReturnType<typeof importEncryptedVaultBackup>>;
    try {
      restored = await importEncryptedVaultBackup(rawBackup, body.passphrase);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to decrypt or validate backup." },
        400,
      );
    }

    if (dryRun) {
      return c.json({
        dryRun: true,
        exportedAt: restored.exportedAt,
        summary: restored.summary,
      });
    }

    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      await ctx.store.update(() => restored.household, { evenIfUnreadable: true });
      return c.json({
        dryRun: false,
        restored: true,
        exportedAt: restored.exportedAt,
        summary: restored.summary,
      });
    });
  });

  app.get("/api/scheduler", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;
    let household: Household;
    try {
      household = await ctx.store.load();
    } catch {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      throw new Error("Failed to load household store.");
    }
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    const effective = resolveEffectiveSettings(
      household.settings,
      process.env,
      defaultIdleMinutes,
    );
    const allIds = listBrokerIds();
    const activeIds =
      effective.scheduler.includeBrokerIds.length > 0
        ? allIds.filter((id) => effective.scheduler.includeBrokerIds.includes(id))
        : allIds;
    const duePairsCount = countDueBrokerPairs(
      household,
      activeIds,
      new Date(now()),
      effective.scheduler.recheckIntervalDays,
    );
    return c.json({
      state: inAppScheduler.getState(),
      effective: effective.scheduler,
      duePairsCount,
    });
  });

  app.post("/api/scheduler/run-now", (c) => {
    if (!isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    const result = inAppScheduler.startManualRun();
    if (!result.started) {
      if (result.reason === "locked") {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      return c.json(
        {
          error: "A run is already in progress. Wait for it to finish before starting scheduled checks.",
          activeRunId,
        },
        409,
      );
    }
    void result.promise;
    return c.json(
      {
        started: true,
        state: inAppScheduler.getState(),
      },
      202,
    );
  });

  app.post("/api/system/cooldowns/reset", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const parsed = await c.req.json<unknown>().catch(() => ({}));
    const raw =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const familyKey =
      typeof raw.familyKey === "string" && raw.familyKey.trim()
        ? raw.familyKey.trim()
        : undefined;
    brokerThrottler.clearCooldowns(familyKey);
    return c.json({
      ok: true,
      activeCooldowns: brokerThrottler.getActiveCooldowns(),
    });
  });

  app.get("/api/settings", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;
    let stored: HouseholdSettings | undefined;
    try {
      stored = await getHouseholdSettings(ctx.store);
    } catch {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      throw new Error("Failed to read household settings.");
    }
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    applyRuntimeSettings(stored, gen);
    return c.json({
      saved: sanitizeHouseholdSettingsForClient(stored),
      effective: resolveEffectiveSettings(stored, process.env, defaultIdleMinutes),
      mailPresets: MAIL_PROVIDER_PRESETS,
      activeCooldowns: brokerThrottler.getActiveCooldowns(),
      schedulerState: inAppScheduler.getState(),
    });
  });

  app.put("/api/settings", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;
    const parsed = await c.req.json<unknown>().catch(() => undefined);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const raw = parsed as Record<string, unknown>;
    const patch: HouseholdSettingsPatch = {};

    if ("builtinSolverEnabled" in raw) {
      if (raw.builtinSolverEnabled !== null && typeof raw.builtinSolverEnabled !== "boolean") {
        return c.json({ error: "builtinSolverEnabled must be a boolean or null." }, 400);
      }
      patch.builtinSolverEnabled = raw.builtinSolverEnabled;
    }
    if ("flaresolverrUrl" in raw) {
      if (raw.flaresolverrUrl !== null && typeof raw.flaresolverrUrl !== "string") {
        return c.json({ error: "flaresolverrUrl must be a string or null." }, 400);
      }
      patch.flaresolverrUrl = raw.flaresolverrUrl;
    }
    if ("turnstileSolverUrl" in raw) {
      if (raw.turnstileSolverUrl !== null && typeof raw.turnstileSolverUrl !== "string") {
        return c.json({ error: "turnstileSolverUrl must be a string or null." }, 400);
      }
      patch.turnstileSolverUrl = raw.turnstileSolverUrl;
    }
    if ("flaresolverrTimeoutMs" in raw) {
      if (
        raw.flaresolverrTimeoutMs !== null &&
        (typeof raw.flaresolverrTimeoutMs !== "number" ||
          !Number.isInteger(raw.flaresolverrTimeoutMs) ||
          raw.flaresolverrTimeoutMs < 10_000 ||
          raw.flaresolverrTimeoutMs > 300_000)
      ) {
        return c.json(
          { error: "flaresolverrTimeoutMs must be an integer between 10000 and 300000 ms (or null)." },
          400,
        );
      }
      patch.flaresolverrTimeoutMs = raw.flaresolverrTimeoutMs;
    }
    if ("allowPaywallBypass" in raw) {
      if (raw.allowPaywallBypass !== null && typeof raw.allowPaywallBypass !== "boolean") {
        return c.json({ error: "allowPaywallBypass must be a boolean or null." }, 400);
      }
      patch.allowPaywallBypass = raw.allowPaywallBypass;
    }
    if ("strictNameOnlySearch" in raw) {
      if (raw.strictNameOnlySearch !== null && typeof raw.strictNameOnlySearch !== "boolean") {
        return c.json({ error: "strictNameOnlySearch must be a boolean or null." }, 400);
      }
      patch.strictNameOnlySearch = raw.strictNameOnlySearch;
    }
    if ("sessionIdleMinutes" in raw) {
      if (
        raw.sessionIdleMinutes !== null &&
        (typeof raw.sessionIdleMinutes !== "number" ||
          !Number.isInteger(raw.sessionIdleMinutes) ||
          raw.sessionIdleMinutes < 0 ||
          raw.sessionIdleMinutes > 1440)
      ) {
        return c.json(
          { error: "sessionIdleMinutes must be an integer between 0 and 1440 (or null)." },
          400,
        );
      }
      patch.sessionIdleMinutes = raw.sessionIdleMinutes;
    }
    if ("emailTransport" in raw) {
      if (raw.emailTransport === null) {
        patch.emailTransport = null;
      } else if (typeof raw.emailTransport === "object" && !Array.isArray(raw.emailTransport)) {
        patch.emailTransport = raw.emailTransport as EmailTransportSettingsPatch;
      } else {
        return c.json({ error: "emailTransport must be an object or null." }, 400);
      }
    }
    if ("brokerThrottle" in raw) {
      if (raw.brokerThrottle === null) {
        patch.brokerThrottle = null;
      } else if (typeof raw.brokerThrottle === "object" && !Array.isArray(raw.brokerThrottle)) {
        const bt = raw.brokerThrottle as Record<string, unknown>;
        const tPatch: BrokerThrottleSettingsPatch = {};
        if ("minDelayMs" in bt) {
          if (
            bt.minDelayMs !== null &&
            (typeof bt.minDelayMs !== "number" ||
              !Number.isInteger(bt.minDelayMs) ||
              bt.minDelayMs < 0 ||
              bt.minDelayMs > 120_000)
          ) {
            return c.json(
              { error: "brokerThrottle.minDelayMs must be an integer between 0 and 120000 ms (or null)." },
              400,
            );
          }
          tPatch.minDelayMs = bt.minDelayMs;
        }
        if ("jitterMs" in bt) {
          if (
            bt.jitterMs !== null &&
            (typeof bt.jitterMs !== "number" ||
              !Number.isInteger(bt.jitterMs) ||
              bt.jitterMs < 0 ||
              bt.jitterMs > 60_000)
          ) {
            return c.json(
              { error: "brokerThrottle.jitterMs must be an integer between 0 and 60000 ms (or null)." },
              400,
            );
          }
          tPatch.jitterMs = bt.jitterMs;
        }
        if ("cooldownMinutes" in bt) {
          if (
            bt.cooldownMinutes !== null &&
            (typeof bt.cooldownMinutes !== "number" ||
              !Number.isInteger(bt.cooldownMinutes) ||
              bt.cooldownMinutes < 0 ||
              bt.cooldownMinutes > 240)
          ) {
            return c.json(
              { error: "brokerThrottle.cooldownMinutes must be an integer between 0 and 240 minutes (or null)." },
              400,
            );
          }
          tPatch.cooldownMinutes = bt.cooldownMinutes;
        }
        patch.brokerThrottle = tPatch;
      } else {
        return c.json({ error: "brokerThrottle must be an object or null." }, 400);
      }
    }
    if ("scheduler" in raw) {
      if (raw.scheduler === null) {
        patch.scheduler = null;
      } else if (typeof raw.scheduler === "object" && !Array.isArray(raw.scheduler)) {
        const sc = raw.scheduler as Record<string, unknown>;
        const sPatch: SchedulerSettingsPatch = {};
        if ("enabled" in sc) {
          if (sc.enabled !== null && typeof sc.enabled !== "boolean") {
            return c.json({ error: "scheduler.enabled must be a boolean or null." }, 400);
          }
          sPatch.enabled = sc.enabled;
        }
        if ("tickIntervalMinutes" in sc) {
          if (
            sc.tickIntervalMinutes !== null &&
            (typeof sc.tickIntervalMinutes !== "number" ||
              !Number.isInteger(sc.tickIntervalMinutes) ||
              sc.tickIntervalMinutes < 15 ||
              sc.tickIntervalMinutes > 10_080)
          ) {
            return c.json(
              { error: "scheduler.tickIntervalMinutes must be an integer between 15 and 10080 (or null)." },
              400,
            );
          }
          sPatch.tickIntervalMinutes = sc.tickIntervalMinutes;
        }
        if ("recheckIntervalDays" in sc) {
          if (
            sc.recheckIntervalDays !== null &&
            (typeof sc.recheckIntervalDays !== "number" ||
              !Number.isInteger(sc.recheckIntervalDays) ||
              sc.recheckIntervalDays < 7 ||
              sc.recheckIntervalDays > 365)
          ) {
            return c.json(
              { error: "scheduler.recheckIntervalDays must be an integer between 7 and 365 (or null)." },
              400,
            );
          }
          sPatch.recheckIntervalDays = sc.recheckIntervalDays;
        }
        if ("syncImapReplies" in sc) {
          if (sc.syncImapReplies !== null && typeof sc.syncImapReplies !== "boolean") {
            return c.json({ error: "scheduler.syncImapReplies must be a boolean or null." }, 400);
          }
          sPatch.syncImapReplies = sc.syncImapReplies;
        }
        if ("keepRunningWhenLocked" in sc) {
          if (
            sc.keepRunningWhenLocked !== null &&
            typeof sc.keepRunningWhenLocked !== "boolean"
          ) {
            return c.json(
              { error: "scheduler.keepRunningWhenLocked must be a boolean or null." },
              400,
            );
          }
          sPatch.keepRunningWhenLocked = sc.keepRunningWhenLocked;
        }
        if ("includeBrokerIds" in sc) {
          if (sc.includeBrokerIds === null) {
            sPatch.includeBrokerIds = null;
          } else if (
            Array.isArray(sc.includeBrokerIds) &&
            sc.includeBrokerIds.every((id) => typeof id === "string")
          ) {
            const knownIds = new Set(listBrokerIds());
            const normalized = Array.from(
              new Set(sc.includeBrokerIds.map((id) => id.trim()).filter(Boolean)),
            );
            const unknown = normalized.filter((id) => !knownIds.has(id));
            if (unknown.length > 0) {
              return c.json(
                { error: `Unknown Tier A broker ID(s) in scheduler.includeBrokerIds: ${unknown.join(", ")}` },
                400,
              );
            }
            sPatch.includeBrokerIds = normalized;
          } else {
            return c.json(
              { error: "scheduler.includeBrokerIds must be an array of Tier A broker ID strings or null." },
              400,
            );
          }
        }
        patch.scheduler = sPatch;
      } else {
        return c.json({ error: "scheduler must be an object or null." }, 400);
      }
    }
    if ("sync" in raw) {
      if (raw.sync === null) {
        patch.sync = null;
      } else if (typeof raw.sync === "object" && !Array.isArray(raw.sync)) {
        const sy = raw.sync as Record<string, unknown>;
        const yPatch: SyncSettingsPatch = {};
        if ("backend" in sy) {
          if (
            sy.backend !== null &&
            sy.backend !== "none" &&
            sy.backend !== "folder" &&
            sy.backend !== "webdav" &&
            sy.backend !== "s3"
          ) {
            return c.json(
              { error: "sync.backend must be 'none', 'folder', 'webdav', 's3', or null." },
              400,
            );
          }
          yPatch.backend = sy.backend as SyncSettingsPatch["backend"];
        }
        const strFields = [
          "folderPath",
          "fileName",
          "webdavUrl",
          "webdavUsername",
          "webdavPassword",
          "s3Endpoint",
          "s3Bucket",
          "s3Region",
          "s3ObjectKey",
          "s3AccessKeyId",
          "s3SecretAccessKey",
        ] as const;
        for (const field of strFields) {
          if (field in sy) {
            const val = sy[field];
            if (val !== null && typeof val !== "string") {
              return c.json({ error: `sync.${field} must be a string or null.` }, 400);
            }
            yPatch[field] = val;
          }
        }
        patch.sync = yPatch;
      } else {
        return c.json({ error: "sync must be an object or null." }, 400);
      }
    }

    try {
      const updated = await withStoreWriteLock(async () => {
        if (gen !== unlockGeneration || !isSessionUnlocked()) {
          throw new Error("Household store session was locked.");
        }
        return updateHouseholdSettings(ctx.store, patch);
      });
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      applyRuntimeSettings(updated, gen);
      return c.json({
        saved: sanitizeHouseholdSettingsForClient(updated),
        effective: resolveEffectiveSettings(updated, process.env, defaultIdleMinutes),
        mailPresets: MAIL_PROVIDER_PRESETS,
        activeCooldowns: brokerThrottler.getActiveCooldowns(),
        schedulerState: inAppScheduler.getState(),
      });
    } catch (err) {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      return c.json({ error: sanitizeErrorText(err instanceof Error ? err.message : String(err)) }, 400);
    }
  });

  function buildSyncTransport(sync: SyncSettings | undefined): SyncTransport {
    const backend = sync?.backend ?? "none";
    if (backend === "folder") {
      if (!sync?.folderPath?.trim()) {
        throw new Error("Folder sync backend requires a configured folderPath.");
      }
      return new FolderSyncTransport({
        folderPath: sync.folderPath.trim(),
        fileName: sync.fileName?.trim() || undefined,
      });
    }
    if (backend === "webdav") {
      if (!sync?.webdavUrl?.trim()) {
        throw new Error("WebDAV sync backend requires an https:// webdavUrl.");
      }
      return new WebDavSyncTransport({
        endpointUrl: sync.webdavUrl.trim(),
        username: sync.webdavUsername?.trim() || undefined,
        password: sync.webdavPassword || undefined,
      });
    }
    if (backend === "s3") {
      if (
        !sync?.s3Endpoint?.trim() ||
        !sync?.s3Bucket?.trim() ||
        !sync?.s3AccessKeyId?.trim() ||
        !sync?.s3SecretAccessKey
      ) {
        throw new Error("S3 sync backend requires endpoint, bucket, accessKeyId, and secretAccessKey.");
      }
      return new S3SyncTransport({
        endpointUrl: sync.s3Endpoint.trim(),
        bucket: sync.s3Bucket.trim(),
        region: sync.s3Region?.trim() || "us-east-1",
        objectKey: sync.s3ObjectKey?.trim() || undefined,
        accessKeyId: sync.s3AccessKeyId.trim(),
        secretAccessKey: sync.s3SecretAccessKey,
      });
    }
    throw new Error("Zero-knowledge sync backend is not configured (set backend to folder, webdav, or s3).");
  }

  /** A revision number only counts for the place it came from, so a transfer must not save it for another one. */
  function assertSameSyncDestination(before: SyncSettings | undefined, now: SyncSettings | undefined): void {
    if (syncDestination(before) !== syncDestination(now)) {
      throw new Error("The sync destination was changed during the transfer. Sync again.");
    }
  }

  function resolveSyncPassphrase(bodyPassphrase: unknown): string {
    if (typeof bodyPassphrase === "string" && bodyPassphrase.length >= 12) {
      return bodyPassphrase;
    }
    if (typeof bodyPassphrase === "string" && bodyPassphrase.length > 0) {
      throw new Error("Sync passphrase must be at least 12 characters long.");
    }
    const unlocked = passphraseSession.hasPassphrase() ? passphraseSession.getPassphrase() : null;
    if (unlocked && unlocked.length >= 12) {
      return unlocked;
    }
    throw new Error("Provide a syncPassphrase (minimum 12 characters) to encrypt/decrypt sync snapshots.");
  }

  app.post("/api/sync/test", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    try {
      const stored = await getHouseholdSettings(ctx.store);
      const transport = buildSyncTransport(stored.sync);
      const result = await transport.testConnection();
      return c.json(result, result.ok ? 200 : 502);
    } catch (err) {
      return c.json({ ok: false, detail: sanitizeErrorText(err instanceof Error ? err.message : String(err)) }, 400);
    }
  });

  app.post("/api/sync/push", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;
    const body = (await c.req.json<unknown>().catch(() => ({}))) as {
      syncPassphrase?: unknown;
      mergeOnConflict?: unknown;
    };
    let passphrase: string;
    try {
      passphrase = resolveSyncPassphrase(body?.syncPassphrase);
    } catch (err) {
      return c.json({ error: sanitizeErrorText(err instanceof Error ? err.message : String(err)) }, 400);
    }
    const mergeOnConflict = body?.mergeOnConflict === true;

    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      try {
        const household = await ctx.store.load();
        const syncCfg = household.settings?.sync;
        const transport = buildSyncTransport(syncCfg);
        const deviceId = syncCfg?.deviceId?.trim() || randomUUID();
        const engine = new SyncEngine(transport, { deviceId });
        const expectedRemoteRevision = syncCfg?.lastSyncedRevision ?? 0;

        const result = await engine.push({
          household,
          passphrase,
          expectedRemoteRevision,
          mergeOnConflict,
        });

        if (result.status === "conflict") {
          return c.json(
            {
              status: "conflict",
              revision: result.revision,
              remoteRevision: result.remoteRevision,
              updatedAt: result.updatedAt,
            },
            409,
          );
        }

        const { mergedHousehold } = result;
        await ctx.store.update((current) => {
          assertSameSyncDestination(syncCfg, current.settings?.sync);
          const next = mergedHousehold ? mergeHouseholds(current, mergedHousehold) : current;
          return {
            ...next,
            settings: {
              ...(next.settings ?? {}),
              sync: {
                ...(next.settings?.sync ?? {}),
                deviceId,
                lastSyncedRevision: result.revision,
                lastSyncedAt: result.updatedAt,
              },
            },
          };
        });

        return c.json({
          status: "pushed",
          revision: result.revision,
          remoteRevision: result.remoteRevision,
          updatedAt: result.updatedAt,
          peopleCount: (mergedHousehold ?? household).people.length,
        });
      } catch (err) {
        return c.json({ error: sanitizeErrorText(err instanceof Error ? err.message : String(err)) }, 400);
      }
    });
  });

  app.post("/api/sync/pull", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;
    const body = (await c.req.json<unknown>().catch(() => ({}))) as {
      syncPassphrase?: unknown;
    };
    let passphrase: string;
    try {
      passphrase = resolveSyncPassphrase(body?.syncPassphrase);
    } catch (err) {
      return c.json({ error: sanitizeErrorText(err instanceof Error ? err.message : String(err)) }, 400);
    }

    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      try {
        const localHousehold = await ctx.store.load();
        const syncCfg = localHousehold.settings?.sync;
        const transport = buildSyncTransport(syncCfg);
        const deviceId = syncCfg?.deviceId?.trim() || randomUUID();
        const engine = new SyncEngine(transport, { deviceId });

        // Fetches only the remote copy. It is merged below, into the vault as it is by then.
        const result = await engine.pull({ passphrase });

        if (result.status === "empty" || !result.household) {
          return c.json({
            status: "empty",
            remoteRevision: 0,
            updatedAt: null,
            peopleCount: localHousehold.people.length,
          });
        }

        const remoteHousehold = result.household;
        const saved = await ctx.store.update((current) => {
          assertSameSyncDestination(syncCfg, current.settings?.sync);
          const merged = mergeHouseholds(current, remoteHousehold);
          return {
            ...merged,
            settings: {
              ...(merged.settings ?? {}),
              sync: {
                ...(current.settings?.sync ?? remoteHousehold.settings?.sync ?? {}),
                deviceId,
                lastSyncedRevision: result.remoteRevision,
                lastSyncedAt: result.updatedAt ?? new Date(now()).toISOString(),
              },
            },
          };
        });

        return c.json({
          status: "merged",
          remoteRevision: result.remoteRevision,
          updatedAt: result.updatedAt,
          peopleCount: saved.people.length,
        });
      } catch (err) {
        return c.json({ error: sanitizeErrorText(err instanceof Error ? err.message : String(err)) }, 400);
      }
    });
  });

  app.post("/api/settings/test-email", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const parsed = await c.req.json<unknown>().catch(() => ({}));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsed as Record<string, unknown>;
    const target =
      body.target === "smtp" || body.target === "imap" || body.target === "both"
        ? body.target
        : "both";

    const stored = await getHouseholdSettings(ctx.store);
    const override =
      body.emailTransport &&
      typeof body.emailTransport === "object" &&
      !Array.isArray(body.emailTransport)
        ? (body.emailTransport as EmailTransportSettingsPatch)
        : undefined;

    const mergedSaved: HouseholdSettings = override
      ? {
          ...stored,
          emailTransport: {
            ...(stored.emailTransport ?? {}),
            ...(typeof override.smtpHost === "string" && override.smtpHost.trim()
              ? { smtpHost: override.smtpHost.trim() }
              : {}),
            ...(typeof override.smtpPort === "number" && Number.isInteger(override.smtpPort)
              ? { smtpPort: override.smtpPort }
              : {}),
            ...(override.smtpSecurity === "tls" || override.smtpSecurity === "starttls"
              ? { smtpSecurity: override.smtpSecurity }
              : {}),
            ...(typeof override.imapHost === "string" && override.imapHost.trim()
              ? { imapHost: override.imapHost.trim() }
              : {}),
            ...(typeof override.imapPort === "number" && Number.isInteger(override.imapPort)
              ? { imapPort: override.imapPort }
              : {}),
            ...(typeof override.username === "string" && override.username.trim()
              ? { username: override.username.trim() }
              : {}),
            ...(typeof override.fromAddress === "string" && override.fromAddress.trim()
              ? { fromAddress: override.fromAddress.trim() }
              : {}),
            ...(typeof override.password === "string" && override.password.length > 0
              ? { password: override.password }
              : {}),
            ...(typeof override.imapPassword === "string" && override.imapPassword.length > 0
              ? { imapPassword: override.imapPassword }
              : {}),
          },
        }
      : stored;

    const runtime = resolveEmailTransportRuntimeConfig(mergedSaved, process.env);
    const runTestSmtp = options.testSmtpFn ?? testSmtpConnection;
    const runTestImap = options.testImapFn ?? testImapConnection;

    const smtpResult: { ok: boolean; host?: string; port?: number; error?: string } | undefined =
      target === "smtp" || target === "both"
        ? runtime.smtp
          ? await runTestSmtp(runtime.smtp)
              .then((res) => ({ ok: true, host: res.host, port: res.port }))
              .catch((err: unknown) => ({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }))
          : { ok: false, error: "SMTP host, username, password, and From address are required." }
        : undefined;

    const imapResult:
      | { ok: boolean; host?: string; port?: number; mailbox?: string; sentFolder?: string; error?: string }
      | undefined =
      target === "imap" || target === "both"
        ? runtime.imap
          ? await runTestImap(runtime.imap)
              .then((res) => ({
                ok: true,
                host: res.host,
                port: res.port,
                mailbox: res.mailbox,
                sentFolder: res.sentFolder,
              }))
              .catch((err: unknown) => ({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }))
          : { ok: false, error: "IMAP host, username, and password are required." }
        : undefined;

    const overallOk =
      (smtpResult === undefined || smtpResult.ok) && (imapResult === undefined || imapResult.ok);

    return c.json({
      ok: overallOk,
      ...(smtpResult !== undefined ? { smtp: smtpResult } : {}),
      ...(imapResult !== undefined ? { imap: imapResult } : {}),
    });
  });

  app.post("/api/settings/test-solver", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const parsed = await c.req.json<unknown>().catch(() => undefined);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsed as Record<string, unknown>;
    const kind = body.kind;
    if (kind !== "flaresolverr" && kind !== "turnstile") {
      return c.json({ error: 'kind must be "flaresolverr" or "turnstile".' }, 400);
    }
    if (typeof body.url !== "string" || !body.url.trim()) {
      return c.json({ error: "url is required." }, 400);
    }
    const checked = validateLocalSolverUrl(body.url);
    if (!checked.ok) {
      return c.json({ error: checked.error }, 400);
    }

    const reachable =
      kind === "flaresolverr"
        ? await probeFlareSolverr(checked.url)
        : await probeTurnstileSolver(checked.url);
    return c.json({
      kind,
      url: checked.url,
      reachable,
      message: reachable
        ? `Connected to ${kind === "flaresolverr" ? "FlareSolverr / Byparr" : "Turnstile solver"} at ${checked.url}.`
        : `Could not reach ${checked.url}. Verify the container/service is running on your local network.`,
    });
  });

  // Universal Local MCP management endpoints (Spec 026).
  // Strictly gated behind an unlocked Web UI session; GET never returns raw tokens.
  const buildMcpSettingsPayload = (
    c: { req: { url: string } },
    cfg: EffectiveMcpConfig,
    opts?: { includeToken?: boolean },
  ) => {
    const installMode = detectInstallMode(process.env, Boolean(options.desktopMode));
    const desktopState = options.mcpDesktopBridge?.getState();
    const effectivePort = desktopState?.port ?? cfg.port;
    const reqUrl = new URL(c.req.url);
    const httpEndpoint =
      installMode === "desktop"
        ? `http://127.0.0.1:${effectivePort}/mcp`
        : `${reqUrl.origin}/mcp`;
    const storePath = readAppEnv("WEB_STORE_PATH")?.trim() || null;
    const tokenToInclude = opts?.includeToken && !cfg.envLocked ? cfg.token : null;
    const snippets = buildMcpClientSnippets({
      installMode,
      httpUrl: httpEndpoint,
      token: tokenToInclude,
      storePath,
    });
    return {
      enabled: cfg.enabled,
      source: cfg.source,
      envLocked: cfg.envLocked,
      installMode,
      port: effectivePort,
      defaultPort: DEFAULT_DESKTOP_MCP_PORT,
      httpEndpoint,
      listening: installMode === "desktop" ? Boolean(desktopState?.listening) : cfg.enabled,
      listenError: desktopState?.error ?? null,
      tokenConfigured: Boolean(cfg.token && cfg.token.length >= 32),
      tokenPreview: maskMcpToken(cfg.token),
      storePath,
      snippets,
      ...(opts?.includeToken && !cfg.envLocked && cfg.token ? { token: cfg.token } : {}),
    };
  };

  app.get("/api/settings/mcp", (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    return c.json(buildMcpSettingsPayload(c, resolveEffectiveMcp()));
  });

  app.put("/api/settings/mcp", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const current = resolveEffectiveMcp();
    if (current.envLocked) {
      return c.json(
        {
          error:
            "MCP settings are managed by startup environment variables (ABROGARE_MCP_ENABLED / ABROGARE_MCP_TOKEN). Remove them to manage MCP from Settings.",
        },
        409,
      );
    }

    const parsed = await c.req.json<unknown>().catch(() => undefined);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsed as Record<string, unknown>;
    const dataDir = resolveMcpDataDir(process.env);
    const existing = loadPersistedMcpConfig(dataDir);

    let nextPort = existing?.port ?? DEFAULT_DESKTOP_MCP_PORT;
    if (body.port !== undefined) {
      try {
        nextPort = parseMcpPort(body.port, nextPort);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Invalid MCP port." }, 400);
      }
    }

    const nextEnabled =
      typeof body.enabled === "boolean" ? body.enabled : existing?.enabled ?? false;
    const rotateToken = body.rotateToken === true;
    const needsFreshToken = rotateToken || !existing?.token;
    const nextToken = needsFreshToken ? generateMcpBearerToken() : existing.token;

    savePersistedMcpConfig(dataDir, {
      version: 1,
      enabled: nextEnabled,
      token: nextToken,
      port: nextPort,
      updatedAt: new Date(now()).toISOString(),
    });

    const updated = resolveEffectiveMcp();
    if (options.mcpDesktopBridge) {
      await options.mcpDesktopBridge.applyConfig(updated);
    }
    return c.json(
      buildMcpSettingsPayload(c, updated, {
        includeToken: needsFreshToken || nextEnabled,
      }),
    );
  });

  app.post("/api/settings/mcp/reveal", (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const current = resolveEffectiveMcp();
    if (current.envLocked) {
      return c.json(
        { error: "Environment-configured MCP tokens cannot be revealed through the web UI." },
        403,
      );
    }
    if (!current.token) {
      return c.json({ error: "No local MCP token has been generated yet." }, 404);
    }
    return c.json(buildMcpSettingsPayload(c, current, { includeToken: true }));
  });

  // ── On-demand Application & Updates endpoints (Spec 027) ───────────────────
  // Zero unsolicited background network requests: GET /status reads local metadata
  // only; outbound release checks occur exclusively on explicit POST /check.
  let lastUpdateCheck: UpdateCheckResult | null = null;
  let updateInstallInFlight = false;

  app.get("/api/system/updates/status", (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const installMode = detectInstallMode(process.env, Boolean(options.desktopMode));
    const currentVersion = readInstalledAppVersion(options.appVersion);
    return c.json({
      currentVersion,
      installMode,
      canSelfUpdate: Boolean(options.desktopMode && options.desktopUpdaterBridge),
      installInProgress: updateInstallInFlight,
      releasePageUrl: ABROGARE_RELEASES_PAGE_URL,
      lastCheckedAt: lastUpdateCheck?.checkedAt ?? null,
      lastResult: lastUpdateCheck,
    });
  });

  app.post("/api/system/updates/check", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const installMode = detectInstallMode(process.env, Boolean(options.desktopMode));
    const currentVersion = readInstalledAppVersion(options.appVersion);
    const checkedAt = new Date().toISOString();

    if (options.desktopMode && options.desktopUpdaterBridge) {
      try {
        const nativeRes = await options.desktopUpdaterBridge.checkUpdate();
        if (!nativeRes.error) {
          const latest = nativeRes.latestVersion ?? currentVersion;
          const result: UpdateCheckResult = {
            currentVersion: nativeRes.currentVersion || currentVersion,
            latestVersion: nativeRes.latestVersion,
            updateAvailable: Boolean(nativeRes.updateAvailable),
            canSelfUpdate: Boolean(nativeRes.canSelfUpdate && nativeRes.updateAvailable),
            installMode,
            releaseUrl: sanitizeReleaseUrl(nativeRes.releaseUrl, latest),
            notes: nativeRes.notes ?? null,
            publishedAt: nativeRes.publishedAt ?? null,
            checkedAt,
            source: "tauri_updater",
            message: nativeRes.updateAvailable && nativeRes.latestVersion
              ? `Signed update Abrogare v${nativeRes.latestVersion} is ready to install.`
              : `Abrogare v${nativeRes.currentVersion || currentVersion} is up to date.`,
          };
          lastUpdateCheck = result;
          return c.json(result);
        }
      } catch {
        // Fall through to official GitHub Releases metadata check (manual link only; never unsigned self-install).
      }
    }

    try {
      const result = await checkForUpdatesOnline({
        currentVersion,
        installMode,
        ...(options.updateFetchImpl ? { fetchImpl: options.updateFetchImpl } : {}),
      });
      lastUpdateCheck = result;
      return c.json(result);
    } catch (err) {
      return c.json(
        {
          error: sanitizeErrorText(
            err instanceof Error ? err.message : "Failed to check for updates.",
          ),
        },
        502,
      );
    }
  });

  app.post("/api/system/updates/install", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    if (!options.desktopMode || !options.desktopUpdaterBridge) {
      return c.json(
        {
          error:
            "In-app self-update is only available inside the native Abrogare Desktop app. For Docker or CLI installs, upgrade using your container image or package manager.",
        },
        400,
      );
    }
    if (updateInstallInFlight) {
      return c.json({ error: "An update installation is already in progress." }, 409);
    }
    updateInstallInFlight = true;
    try {
      const res = await options.desktopUpdaterBridge.installUpdate();
      if (res.status === "up_to_date") {
        updateInstallInFlight = false;
      }
      return c.json(res);
    } catch (err) {
      updateInstallInFlight = false;
      return c.json(
        {
          error: sanitizeErrorText(
            err instanceof Error ? err.message : "Update download or signature verification failed.",
          ),
        },
        502,
      );
    }
  });

  // Unauthenticated, zero-PII liveness probe used by the native Tauri desktop
  // wrapper and container healthchecks. Never exposes vault lock state, paths,
  // or configuration details.
  app.get("/api/health", (c) => {
    return c.json({ status: "ok", service: "abrogare-web" });
  });

  app.get("/api/unlock/status", async (c) => {
    checkIdleTimeout();
    const source = resolveUnlockSource();
    const locked = !isSessionUnlocked();
    // False when another browser has since unlocked the vault, even though it isn't locked.
    const sessionActive =
      !locked && tokensEqual(parseCookieValue(c.req.header("cookie"), SESSION_COOKIE_NAME), sessionToken);
    const idleDeadline =
      !locked && sessionIdleTimeoutMs > 0 && lastActivityAt !== null
        ? lastActivityAt + sessionIdleTimeoutMs
        : null;
    const expiresAt = idleDeadline === null ? null : new Date(idleDeadline).toISOString();
    // Relative, so the browser can schedule its next check without trusting its own clock.
    const idleRemainingMs = idleDeadline === null ? null : Math.max(0, idleDeadline - now());
    if (source.kind === "bws") {
      const isNonLoopbackLan = Boolean(allowedOrigin && !isLoopbackOriginUrl(allowedOrigin));
      const allowUnauthBwsLan = readAppEnv("ALLOW_UNAUTHENTICATED_BWS_LAN") === "1";
      return c.json({
        source: source.kind,
        locked,
        sessionActive,
        storeConfigured: true,
        storeExists: true,
        storeLabel: `Bitwarden Secrets Manager (${source.secretId.slice(0, 8)}...)`,
        bwsLanUnlockSecretRequired: isNonLoopbackLan && !allowUnauthBwsLan,
        idleTimeoutMinutes,
        expiresAt,
        idleRemainingMs,
      });
    }
    const storePath = readAppEnv("WEB_STORE_PATH");
    return c.json({
      source: source.kind,
      locked,
      sessionActive,
      storeConfigured: Boolean(storePath),
      storeExists: await storeExists(),
      storeLabel: storePath ?? null,
      idleTimeoutMinutes,
      expiresAt,
      idleRemainingMs,
    });
  });

  app.post("/api/unlock", async (c) => {
    const currentMs = now();
    if (unlockLockedUntil > currentMs) {
      const retryAfterSec = Math.max(1, Math.ceil((unlockLockedUntil - currentMs) / 1000));
      c.header("Retry-After", String(retryAfterSec));
      return c.json(
        { error: `Too many failed unlock attempts. Retry in ${retryAfterSec}s.` },
        429,
      );
    }
    if (unlockInFlight) {
      c.header("Retry-After", "1");
      return c.json({ error: "Another unlock attempt is already in progress. Retry shortly." }, 429);
    }

    const recordUnlockFailure = () => {
      unlockFailedAttempts += 1;
      if (unlockFailedAttempts >= 3) {
        const backoffMs = Math.min(30_000, 1_000 * 2 ** (unlockFailedAttempts - 3));
        unlockLockedUntil = now() + backoffMs;
      }
    };

    const source = resolveUnlockSource();
    const isSecureCookie = Boolean(options.tlsEnabled) || c.req.url.startsWith("https://");
    const body = await c
      .req.json<{ passphrase?: string; confirmPassphrase?: string; unlockSecret?: string }>()
      .catch(() => ({}) as { passphrase?: string; confirmPassphrase?: string; unlockSecret?: string });

    if (source.kind === "bws") {
      // BWS mode never accepts a raw passphrase over HTTP; reject explicitly
      // if a caller sends one rather than silently ignoring it.
      if (body && "passphrase" in body && body.passphrase !== undefined) {
        return c.json(
          { error: "This server is configured for BWS-backed unlock; no passphrase is needed or accepted." },
          409,
        );
      }

      // Non-loopback LAN/NAS deployments MUST NOT allow unauthenticated 1-click BWS unlock
      // unless explicitly fronted by an authenticating reverse proxy (ABROGARE_ALLOW_UNAUTHENTICATED_BWS_LAN=1).
      const isNonLoopbackLan = Boolean(allowedOrigin && !isLoopbackOriginUrl(allowedOrigin));
      const allowUnauthBwsLan = readAppEnv("ALLOW_UNAUTHENTICATED_BWS_LAN") === "1";
      const requiredLanSecret = readAppEnv("WEB_UNLOCK_SECRET")?.trim();
      if (isNonLoopbackLan && !allowUnauthBwsLan) {
        if (!requiredLanSecret) {
          return c.json(
            {
              error:
                "Refusing unauthenticated Bitwarden unlock on a LAN origin. Set ABROGARE_WEB_UNLOCK_SECRET (or ABROGARE_ALLOW_UNAUTHENTICATED_BWS_LAN=1 behind an authenticating reverse proxy).",
            },
            403,
          );
        }
        if (!tokensEqual(body?.unlockSecret, requiredLanSecret)) {
          recordUnlockFailure();
          return c.json({ error: "Invalid unlock secret." }, 401);
        }
      }

      // Verify BWS access works before marking the session unlocked.
      let loadedSettings: HouseholdSettings | undefined;
      unlockInFlight = true;
      try {
        const hh = await createBwsStore(source.secretId).load();
        loadedSettings = hh.settings;
      } catch (err) {
        return c.json(
          {
            error: `Failed to unlock Bitwarden Secrets Manager store: ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
          502,
        );
      } finally {
        unlockInFlight = false;
      }

      unlockFailedAttempts = 0;
      unlockLockedUntil = 0;
      unlockGeneration += 1;
      bwsUnlocked = true;
      sessionToken = randomBytes(32).toString("base64url");
      lastActivityAt = now();
      applyRuntimeSettings(loadedSettings, unlockGeneration);
      if (options.enableBackgroundWorker) {
        const unlockedCtx = resolveHouseholdContext();
        if (unlockedCtx) {
          await startPersistentEngineRunner(unlockedCtx).catch(() => undefined);
        }
      }
      c.header("Set-Cookie", buildSessionCookieHeader(sessionToken, isSecureCookie));
      return c.json({ locked: false });
    }

    const passphrase = body?.passphrase;
    if (!passphrase || typeof passphrase !== "string") {
      return c.json({ error: "Missing required field: passphrase" }, 400);
    }

    const alreadyExists = await storeExists();
    let loadedSettings: HouseholdSettings | undefined;

    if (!alreadyExists) {
      // FIRST-TIME SETUP: no recovery path exists for a lost passphrase by
      // design, so require confirmation to catch typos before writing.
      if (body.confirmPassphrase !== passphrase) {
        return c.json({ error: "Passphrase and confirmation do not match." }, 400);
      }
    } else {
      // RETURNING UNLOCK: verify AES-GCM decryption BEFORE unlocking.
      const storePath = readAppEnv("WEB_STORE_PATH")!;
      unlockInFlight = true;
      try {
        const hh = await new LocalEncryptedFileStore(storePath, passphrase).load();
        loadedSettings = hh.settings;
      } catch {
        recordUnlockFailure();
        return c.json({ error: "Incorrect passphrase." }, 401);
      } finally {
        unlockInFlight = false;
      }
    }

    unlockFailedAttempts = 0;
    unlockLockedUntil = 0;
    unlockGeneration += 1;
    passphraseSession.unlock(passphrase);
    sessionToken = randomBytes(32).toString("base64url");
    lastActivityAt = now();
    applyRuntimeSettings(loadedSettings, unlockGeneration);
    if (options.enableBackgroundWorker && alreadyExists) {
      const unlockedCtx = resolveHouseholdContext();
      if (unlockedCtx) {
        await startPersistentEngineRunner(unlockedCtx).catch(() => undefined);
      }
    }
    c.header("Set-Cookie", buildSessionCookieHeader(sessionToken, isSecureCookie));
    return c.json({ locked: false });
  });

  app.post("/api/lock", (c) => {
    const isSecureCookie = Boolean(options.tlsEnabled) || c.req.url.startsWith("https://");
    lockSession("manual");
    c.header("Set-Cookie", buildSessionCookieHeader("", isSecureCookie, true));
    return c.json({ locked: true });
  });

  app.get("/api/people", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const people = await listPeople(ctx.store);
    return c.json(people);
  });

  app.post("/api/addresses/validate", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const raw = await c.req.json<unknown>().catch(() => undefined);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = raw as Record<string, unknown>;
    const input = {
      street: typeof body.street === "string" ? body.street : "",
      city: typeof body.city === "string" ? body.city : "",
      state: typeof body.state === "string" ? body.state : "",
      zip: typeof body.zip === "string" ? body.zip : "",
    };
    const useCensus = body.useCensus === true;

    const offline = standardizeUsAddressOffline(input);
    const census = useCensus ? await verifyAddressWithCensus(input) : null;
    return c.json({ offline, census });
  });

  app.get("/api/people/:id", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const people = await listPeople(ctx.store);
    const person = people.find((p) => p.id === c.req.param("id"));
    if (!person) return c.json({ error: "Person not found" }, 404);
    return c.json(person);
  });

  app.post("/api/people", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    const rawBody: unknown = await c.req.json().catch(() => null);
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return c.json({ error: "Request body must be a valid JSON object." }, 400);
    }
    const body = rawBody as PersonFieldsInput;
    const firstName = typeof body.firstName === "string" ? body.firstName.trim() : "";
    const lastName = typeof body.lastName === "string" ? body.lastName.trim() : "";
    if (!firstName || !lastName) {
      return c.json({ error: "firstName and lastName are required" }, 400);
    }

    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      try {
        const created = await addPerson(ctx.store, { ...body, firstName, lastName });
        if (gen !== unlockGeneration || !isSessionUnlocked()) {
          return c.json({ error: "Household store is locked or not configured." }, 423);
        }
        return c.json(created, 201);
      } catch (err) {
        if (isZodError(err)) {
          return c.json({ error: formatZodError(err) }, 400);
        }
        if (err instanceof FormerNameValidationError) {
          return c.json({ error: err.message }, 400);
        }
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    });
  });

  app.patch("/api/people/:id", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    const rawBody: unknown = await c.req.json().catch(() => null);
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return c.json({ error: "Request body must be a valid JSON object." }, 400);
    }
    const body = rawBody as PersonFieldsInput;
    const id = c.req.param("id");
    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      try {
        const updated = await editPerson(ctx.store, id, body);
        if (gen !== unlockGeneration || !isSessionUnlocked()) {
          return c.json({ error: "Household store is locked or not configured." }, 423);
        }
        let engineRescoreWarning = false;
        try {
          const freshHousehold = await ctx.store.load();
          await withEngineDb(
            ctx,
            freshHousehold,
            (engineDb) => {
              engineDb.rescoreListingsForPerson(updated, freshHousehold);
            },
            { insideStoreWriteLock: true },
          );
          rescoreInMemoryRunsForPerson(updated, freshHousehold);
        } catch {
          // Non-fatal: profile edit already persisted; surface partial-sync warning cleanly.
          engineRescoreWarning = true;
        }
        return c.json(engineRescoreWarning ? { ...updated, engineRescoreWarning: true } : updated);
      } catch (err) {
        if (isZodError(err)) {
          return c.json({ error: formatZodError(err) }, 400);
        }
        if (err instanceof FormerNameValidationError) {
          return c.json({ error: err.message }, 400);
        }
        if (err instanceof Error && /not found/i.test(err.message)) {
          return c.json({ error: err.message }, 404);
        }
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    });
  });

  app.delete("/api/people/:id", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    const id = c.req.param("id");
    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      try {
        await deletePerson(ctx.store, id);
        if (gen !== unlockGeneration || !isSessionUnlocked()) {
          return c.json({ error: "Household store is locked or not configured." }, 423);
        }
        return c.json({ deleted: true, id });
      } catch (err) {
        if (err instanceof Error && /not found/i.test(err.message)) {
          return c.json({ error: err.message }, 404);
        }
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    });
  });

  app.put("/api/people/:id/drop-tracking", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    const parsedBody = await c.req.json<unknown>().catch(() => undefined);
    if (
      parsedBody === undefined ||
      typeof parsedBody !== "object" ||
      parsedBody === null ||
      Array.isArray(parsedBody)
    ) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }

    const personId = c.req.param("id");
    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      try {
        const household = await ctx.store.load();
        if (gen !== unlockGeneration || !isSessionUnlocked()) {
          return c.json({ error: "Household store is locked or not configured." }, 423);
        }
        const existingPerson = household.people.find((p) => p.id === personId);
        if (!existingPerson) {
          return c.json({ error: "Person not found." }, 404);
        }
        if (!isCaliforniaResident(existingPerson.addresses) && !existingPerson.dropTracking) {
          return c.json(
            {
              error:
                "California DROP tracking requires a current California residential address (or an existing DROP record).",
            },
            400,
          );
        }
        const updated = await updatePersonDropTracking(
          ctx.store,
          personId,
          parsedBody as DropTrackingPatchInput,
        );
        if (gen !== unlockGeneration || !isSessionUnlocked()) {
          return c.json({ error: "Household store is locked or not configured." }, 423);
        }
        return c.json({
          id: updated.id,
          dropTracking: updated.dropTracking ?? null,
          activeDropCycleDays: getActiveDropCycleDays(),
        });
      } catch (err) {
        if (gen !== unlockGeneration || !isSessionUnlocked()) {
          return c.json({ error: "Household store is locked or not configured." }, 423);
        }
        if (isZodError(err)) {
          return c.json({ error: "Invalid California DROP tracking payload." }, 400);
        }
        if (err instanceof Error && /not found/i.test(err.message)) {
          return c.json({ error: "Person not found." }, 404);
        }
        return c.json({ error: "Failed to update California DROP tracking." }, 500);
      }
    });
  });

  app.get("/api/people/:id/authorized-agent-permission", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    let household: Household;
    try {
      household = await ctx.store.load();
    } catch {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      return c.json({ error: "Failed to load household store." }, 500);
    }
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }

    const person = household.people.find((p) => p.id === c.req.param("id"));
    if (!person) return c.json({ error: "Person not found" }, 404);

    const letter = generateAuthorizedAgentPermissionLetter({
      consumerFullName: `${person.firstName} ${person.lastName}`,
      consumerEmail: person.emails[0],
      consumerState: person.addresses[0]?.state,
      agentFullName: person.authorizedAgentName,
      agentEmail: person.authorizedAgentEmail,
      agentTradeName: person.authorizedAgentTradeName,
    });

    if (c.req.query("format") === "markdown") {
      c.header("Content-Type", "text/markdown; charset=utf-8");
      c.header("Content-Disposition", `attachment; filename="${letter.filename}"`);
      return c.body(letter.markdown);
    }
    return c.json(letter);
  });

  app.get("/api/people/:id/brokers/:brokerId/complaint-packet", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    const jurisdictionParam = c.req.query("jurisdictionId");
    if (jurisdictionParam) {
      const explicit = getJurisdiction(jurisdictionParam);
      if (!explicit) return c.json({ error: "Unknown jurisdictionId." }, 400);
      if (!isJurisdictionInForce(explicit)) {
        return c.json(
          {
            error: `${explicit.statuteName} takes effect on ${explicit.effectiveDate} and is not yet in force.`,
          },
          400,
        );
      }
    }

    let household: Household;
    try {
      household = await ctx.store.load();
    } catch {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      return c.json({ error: "Failed to load household store." }, 500);
    }
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }

    const personId = c.req.param("id");
    const brokerId = c.req.param("brokerId");
    const person = household.people.find((entry) => entry.id === personId);
    if (!person) return c.json({ error: "Person not found" }, 404);

    const target = resolveBrokerTarget(brokerId, household, resolveAdapter);
    if (!target) return c.json({ error: "Broker not found." }, 404);

    const emailRequest = person.brokerRunHistory[brokerId]?.emailRequest;
    if (!emailRequest) {
      return c.json(
        { error: "No tracked outbound email request exists for this person and broker." },
        404,
      );
    }

    const includePersonalDetails = c.req.query("includePersonalDetails") === "true";
    const packet = buildRegulatorComplaintPacket({
      person,
      broker: {
        brokerId: target.brokerId,
        brokerName: target.brokerName,
        legalEntityName: target.legalEntityName,
        complianceEmail: target.complianceEmail,
        cppaBrokerId: target.tierBEntry?.cppaBrokerId,
      },
      emailRequest,
      jurisdictionId: jurisdictionParam || undefined,
      includePersonalDetails,
    });

    if (c.req.query("format") === "markdown") {
      c.header("Content-Type", "text/markdown; charset=utf-8");
      c.header("Content-Disposition", `attachment; filename="${packet.filenameBase}.md"`);
      return c.body(packet.markdown);
    }
    if (c.req.query("format") === "html") {
      const html = renderRegulatorComplaintHtml(packet, {
        verification: person.brokerRunHistory[brokerId]?.verification,
      });
      c.header("Content-Type", "text/html; charset=utf-8");
      c.header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Content-Disposition", `attachment; filename="${packet.filenameBase}.html"`);
      return c.body(html);
    }
    return c.json({
      redacted: packet.redacted,
      filenameBase: packet.filenameBase,
      packet: packet.json,
      markdown: packet.markdown,
    });
  });

  app.get("/api/digest", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    let household: Household;
    try {
      household = await ctx.store.load();
    } catch {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }

    const effective = resolveEffectiveSettings(household.settings, process.env, defaultIdleMinutes);
    const digest = buildZeroPiiProgressDigest(household, {
      recheckIntervalDays: effective.scheduler.recheckIntervalDays,
      now: new Date(now()),
    });

    if (c.req.query("format") === "markdown") {
      c.header("Content-Type", "text/markdown; charset=utf-8");
      return c.body(digest.markdown);
    }
    return c.json(digest);
  });

  app.post("/api/people/:id/brokers/:brokerId/cascade", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    let body: { dryRun?: boolean } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text) as { dryRun?: boolean };
    } catch {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const dryRun = body.dryRun === true;
    const personId = c.req.param("id");
    const brokerId = c.req.param("brokerId");

    if (!resolveAdapter(brokerId)) {
      return c.json({ error: "Cascade planning is only supported for registered Tier A brokers." }, 404);
    }

    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      let result!: ReturnType<typeof applyCascadeSuppression>;
      const household = await ctx.store.update((current) => {
        const person = current.people.find((entry) => entry.id === personId);
        if (!person) return undefined;

        result = applyCascadeSuppression(current, person, brokerId, {
          adapters: listBrokerAdapters(),
          now: new Date(now()),
          dryRun,
        });
        return !dryRun && result.updatedBrokerIds.length > 0 ? current : undefined;
      });
      if (!household.people.some((entry) => entry.id === personId)) {
        return c.json({ error: "Person not found" }, 404);
      }

      return c.json({
        dryRun,
        plan: result.plan,
        updatedBrokerIds: result.updatedBrokerIds,
        skippedBrokerIds: result.skippedBrokerIds,
      });
    });
  });

  function buildBrokerConfirmationPolicy(
    brokerId: string,
    household: Household,
  ): ConfirmationLinkTrustPolicy | null {
    const target = resolveBrokerTarget(brokerId, household, resolveAdapter);
    if (!target) return null;
    const adapter = resolveAdapter(brokerId);
    const allowedUrls: string[] = [];
    if (adapter?.searchUrl) allowedUrls.push(adapter.searchUrl);
    if (adapter?.optOutUrl) allowedUrls.push(adapter.optOutUrl);
    if (adapter?.sharedPortalFamily?.portalUrl) {
      allowedUrls.push(adapter.sharedPortalFamily.portalUrl);
    }
    if (target.privacyUrl) allowedUrls.push(target.privacyUrl);
    for (const site of target.tierBEntry?.websites ?? []) {
      allowedUrls.push(site);
    }
    if (target.customBroker?.website) allowedUrls.push(target.customBroker.website);
    return {
      allowedUrls,
      extraAllowedDomains: target.allowedProfileHosts,
    };
  }

  app.post("/api/people/:id/brokers/:brokerId/confirm-link/inspect", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    let body: { url?: string; replyText?: string };
    try {
      body = (await c.req.json()) as { url?: string; replyText?: string };
    } catch {
      return c.json({ error: "Invalid JSON body." }, 400);
    }

    const personId = c.req.param("id");
    const brokerId = c.req.param("brokerId");
    const household = await ctx.store.load();
    if (!household.people.some((entry) => entry.id === personId)) {
      return c.json({ error: "Person not found" }, 404);
    }

    const policy = buildBrokerConfirmationPolicy(brokerId, household);
    if (!policy) return c.json({ error: "Broker not found." }, 404);

    if (typeof body.url === "string" && body.url.trim()) {
      return c.json({
        links: [verifyConfirmationLinkSafety(body.url, policy)],
      });
    }
    if (typeof body.replyText === "string" && body.replyText.trim()) {
      return c.json({
        links: extractConfirmationLinks(body.replyText, policy),
      });
    }
    return c.json({ error: "Provide either 'url' or 'replyText' to inspect." }, 400);
  });

  app.post("/api/people/:id/brokers/:brokerId/confirm-link/execute", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    let body: { url?: string } = {};
    try {
      body = (await c.req.json()) as { url?: string };
    } catch {
      // Optional body: falls back to vault-stored pendingConfirmationUrl.
    }

    const personId = c.req.param("id");
    const brokerId = c.req.param("brokerId");

    const findLink = () => serializeEmailStatus(`${personId}:${brokerId}`, async () => {
      const household = await ctx.store.load();
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      const person = household.people.find((entry) => entry.id === personId);
      if (!person) return c.json({ error: "Person not found." }, 404);

      const policy = buildBrokerConfirmationPolicy(brokerId, household);
      if (!policy) return c.json({ error: "Broker not found." }, 404);

      const existingReq = person.brokerRunHistory[brokerId]?.emailRequest;
      const savedUrl = existingReq?.pendingConfirmationUrl;
      const targetUrl = (typeof body.url === "string" && body.url.trim()) || savedUrl || "";
      if (!targetUrl) {
        return c.json(
          { error: "No confirmation URL provided or stored for this broker thread." },
          400,
        );
      }
      // The result is saved on the request, so it must be about the link in its reply.
      if (savedUrl && targetUrl !== savedUrl) {
        return c.json(
          { error: "This is not the confirmation link saved for this request. Refresh and try again." },
          400,
        );
      }

      return { existingReq, targetUrl, policy };
    });

    // Other email routes hold the vault lock while they wait for the request queue. Opening
    // the link or saving inside the queue would block every vault change, or deadlock.
    // The save checks that nothing changed in between.
    const found = await findLink();
    if (found instanceof Response) return found;
    const { existingReq, targetUrl, policy } = found;
    const preCheck = verifyConfirmationLinkSafety(targetUrl, policy);
    let result: ConfirmLinkClickResult = { confirmed: false, finalDomainTrusted: false, reason: "Unsafe link" };
    if (preCheck.safeToVisit) {
      result = options.confirmLinkClickFn
        ? await options.confirmLinkClickFn(targetUrl, policy)
        : await withBrowserPage((page) =>
            clickVerifiedConfirmationLink(page, targetUrl, policy, { allowAutoConfirm: true }),
          );
    }
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    const updatedRequest =
      existingReq &&
      (await withStoreWriteLock(() =>
        saveLinkResult(ctx.store, {
          personId,
          brokerId,
          basedOn: existingReq,
          url: targetUrl,
          result,
          now: new Date(now()),
        }),
      ));

    if (!preCheck.safeToVisit) {
      return c.json(
        {
          confirmed: false,
          blocked: true,
          evaluation: preCheck,
          error: preCheck.rejectionReason || "Confirmation link failed domain safety verification.",
        },
        400,
      );
    }
    return c.json({
      confirmed: result.confirmed,
      result,
      emailRequest: updatedRequest ?? null,
    });
  });

  // Encrypted before/after/reappearance proof bundle endpoints (Spec 016c AC-2)
  const ALLOWED_PROOF_MIMES = new Set<ProofArtifactMime>([
    "image/png",
    "image/jpeg",
    "text/plain",
    "application/json",
  ]);
  const MAX_PROOF_BASE64_CHARS = Math.ceil((MAX_PROOF_ARTIFACT_BYTES * 4) / 3) + 16;

  app.get("/api/people/:id/brokers/:brokerId/proofs", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    const personId = c.req.param("id");
    const brokerId = c.req.param("brokerId");
    const household = await ctx.store.load();
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    if (!household.people.some((entry) => entry.id === personId)) {
      return c.json({ error: "Person not found." }, 404);
    }

    try {
      const proofs = await ctx.proofStore.listProofsForBroker(personId, brokerId);
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      return c.json({ proofs });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Invalid proof lookup." }, 400);
    }
  });

  app.post("/api/people/:id/brokers/:brokerId/proofs", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    let body: { kind?: string; mimeType?: string; payloadBase64?: string };
    try {
      body = (await c.req.json()) as { kind?: string; mimeType?: string; payloadBase64?: string };
    } catch {
      return c.json({ error: "Invalid JSON body." }, 400);
    }

    const personId = c.req.param("id");
    const brokerId = c.req.param("brokerId");
    if (!isValidProofBrokerId(brokerId)) {
      return c.json({ error: "Invalid broker ID." }, 400);
    }
    if (!body.kind || !isValidProofKind(body.kind)) {
      return c.json({ error: "Invalid proof artifact kind." }, 400);
    }
    if (!body.mimeType || !ALLOWED_PROOF_MIMES.has(body.mimeType as ProofArtifactMime)) {
      return c.json({ error: "Unsupported proof artifact mimeType." }, 400);
    }
    if (
      typeof body.payloadBase64 !== "string" ||
      body.payloadBase64.length === 0 ||
      body.payloadBase64.length > MAX_PROOF_BASE64_CHARS
    ) {
      return c.json(
        { error: `Proof payload must be between 1 and ${MAX_PROOF_ARTIFACT_BYTES} bytes.` },
        400,
      );
    }
    const payload = Buffer.from(body.payloadBase64, "base64");
    if (payload.length === 0 || payload.length > MAX_PROOF_ARTIFACT_BYTES) {
      return c.json(
        { error: `Proof payload must be between 1 and ${MAX_PROOF_ARTIFACT_BYTES} bytes.` },
        400,
      );
    }

    return withStoreWriteLock(async () => {
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      // The key is saved before the file it encrypts, so the file can always be opened.
      const household = await ctx.store.update((current) => {
        if (!current.people.some((entry) => entry.id === personId)) return undefined;
        const savedKey = current.proofKey;
        ensureHouseholdProofKey(current);
        return current.proofKey === savedKey ? undefined : current;
      });
      if (!household.people.some((entry) => entry.id === personId)) {
        return c.json({ error: "Person not found." }, 404);
      }
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      const key = ensureHouseholdProofKey(household);
      let metadata: Awaited<ReturnType<typeof ctx.proofStore.saveProof>>;
      try {
        metadata = await ctx.proofStore.saveProof({
          personId,
          brokerId,
          kind: body.kind as "before_removal" | "after_verified_gone" | "reappearance_proof",
          mimeType: body.mimeType as ProofArtifactMime,
          payload,
          key,
          capturedAt: new Date(now()).toISOString(),
        });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Failed to save proof." }, 400);
      }

      const saved = await ctx.store.update((current) => {
        const proofPerson = current.people.find((entry) => entry.id === personId);
        if (!proofPerson) return undefined;
        // A backup that was restored meanwhile can have no key, or another one.
        const hadKey = Boolean(current.proofKey);
        current.proofKey ||= household.proofKey;
        if (current.proofKey !== household.proofKey) return undefined;
        const historyEntry = proofPerson.brokerRunHistory[brokerId];
        if (historyEntry?.verification) {
          historyEntry.verification = { ...historyEntry.verification, proofSha256: metadata.sha256 };
        }
        return historyEntry?.verification || !hadKey ? current : undefined;
      });
      if (!saved.people.some((entry) => entry.id === personId)) {
        return c.json({ error: "Person not found." }, 404);
      }
      if (saved.proofKey !== household.proofKey) {
        return c.json({ error: "The vault was replaced while the proof was being saved. Upload it again." }, 409);
      }
      return c.json({ metadata }, 201);
    });
  });

  app.get("/api/people/:id/brokers/:brokerId/proofs/:kind", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    const personId = c.req.param("id");
    const brokerId = c.req.param("brokerId");
    const kind = c.req.param("kind");
    if (!isValidProofKind(kind)) {
      return c.json({ error: "Invalid proof artifact kind." }, 400);
    }

    const household = await ctx.store.load();
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    if (!household.people.some((entry) => entry.id === personId)) {
      return c.json({ error: "Person not found." }, 404);
    }
    const key = getHouseholdProofKey(household);
    if (!key) return c.json({ error: "Proof artifact not found." }, 404);

    try {
      const record = await ctx.proofStore.readDecryptedProof(personId, brokerId, kind, key);
      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        return c.json({ error: "Household store is locked or not configured." }, 423);
      }
      if (!record) return c.json({ error: "Proof artifact not found." }, 404);
      return new Response(new Uint8Array(record.payload), {
        status: 200,
        headers: {
          "content-type": record.metadata.mimeType,
          "content-security-policy": "default-src 'none'",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "x-proof-sha256": record.metadata.sha256,
        },
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Proof artifact integrity check failed." },
        500,
      );
    }
  });

  // Protected Consumer (minor_child / authorized_adult) federal credit freeze letter (Spec 016c AC-3)
  app.get("/api/people/:id/minor-freeze-letter", async (c) => {
    c.header("Cache-Control", "no-store");
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const gen = unlockGeneration;

    const personId = c.req.param("id");
    const bureau = (c.req.query("bureau") ?? "equifax").trim().toLowerCase();
    const format = (c.req.query("format") ?? "json").trim().toLowerCase();
    const representativeName = c.req.query("representativeName")?.trim() || undefined;

    const household = await ctx.store.load();
    if (gen !== unlockGeneration || !isSessionUnlocked()) {
      return c.json({ error: "Household store is locked or not configured." }, 423);
    }
    const person = household.people.find((entry) => entry.id === personId);
    if (!person) return c.json({ error: "Person not found." }, 404);

    try {
      const letter = generateProtectedConsumerFreezeLetter({
        person,
        bureau: bureau as ProtectedConsumerBureauId,
        representativeName,
        now: new Date(now()),
      });
      if (format === "txt") {
        return new Response(letter.body, {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-disposition": `attachment; filename="protected-consumer-freeze-${letter.bureauId}.txt"`,
            "content-security-policy": "default-src 'none'",
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          },
        });
      }
      c.header("Cache-Control", "no-store");
      return c.json({ letter });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Invalid freeze letter request." },
        400,
      );
    }
  });

  app.get("/api/relationships", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const relationships = await listRelationships(ctx.store);
    return c.json(relationships);
  });

  app.post("/api/relationships", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const body = await c
      .req.json<{ personA?: string; personB?: string; type?: string }>()
      .catch(() => ({}) as { personA?: string; personB?: string; type?: string });
    const { personA, personB, type } = body;

    if (!personA || !personB || !type) {
      return c.json({ error: "personA, personB, and type are required" }, 400);
    }
    if (personA === personB) {
      return c.json({ error: "A person cannot be linked to themselves" }, 400);
    }
    if (!(RELATIONSHIP_TYPES as readonly string[]).includes(type)) {
      return c.json(
        { error: `Invalid relationship type. Must be one of: ${RELATIONSHIP_TYPES.join(", ")}` },
        400,
      );
    }

    try {
      await linkPeople(ctx.store, personA, personB, type as RelationshipType);
      return c.json({ personA, personB, type }, 201);
    } catch (err) {
      if (isZodError(err)) {
        return c.json({ error: formatZodError(err) }, 400);
      }
      if (err instanceof Error && /not found/i.test(err.message)) {
        return c.json({ error: err.message }, 404);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.delete("/api/relationships", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const body = await c
      .req.json<{ personA?: string; personB?: string; type?: string }>()
      .catch(() => ({}) as { personA?: string; personB?: string; type?: string });
    if (!body.personA || !body.personB) {
      return c.json({ error: "personA and personB are required" }, 400);
    }

    try {
      await unlinkPeople(ctx.store, body.personA, body.personB, body.type as RelationshipType | undefined);
      return c.json({ deleted: true });
    } catch (err) {
      if (err instanceof Error && /not found/i.test(err.message)) {
        return c.json({ error: err.message }, 404);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get("/api/jurisdictions", (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const now = new Date();
    return c.json({
      jurisdictions: listJurisdictions().map((j) => ({
        ...j,
        inForce: isJurisdictionInForce(j, now),
      })),
    });
  });

  app.get("/api/brokers/directory", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const tierRaw = c.req.query("tier") ?? "all";
    if (!["all", "tier_a", "tier_b", "custom"].includes(tierRaw)) {
      return c.json({ error: "Invalid tier filter. Expected all, tier_a, tier_b, or custom." }, 400);
    }
    const registryRaw = c.req.query("registry") ?? "all";
    if (!["all", "ca", "tx", "or", "vt", "multi"].includes(registryRaw)) {
      return c.json(
        { error: "Invalid registry filter. Expected all, ca, tx, or, vt, or multi." },
        400,
      );
    }
    const priorityRaw = c.req.query("priority") ?? "all";
    if (!["all", "critical", "high", "standard", "low"].includes(priorityRaw)) {
      return c.json(
        { error: "Invalid priority filter. Expected all, critical, high, standard, or low." },
        400,
      );
    }
    const familyRaw = c.req.query("family")?.trim() ?? undefined;
    if (familyRaw && !/^[a-z0-9-]{1,64}$/.test(familyRaw)) {
      return c.json({ error: "Invalid family filter. Expected lowercase alphanumeric slug." }, 400);
    }
    const limitRaw = c.req.query("limit");
    const offsetRaw = c.req.query("offset");
    if (limitRaw !== undefined && !/^\d{1,6}$/.test(limitRaw)) {
      return c.json({ error: "limit must be an integer between 1 and 500." }, 400);
    }
    if (offsetRaw !== undefined && !/^\d{1,6}$/.test(offsetRaw)) {
      return c.json({ error: "offset must be a non-negative integer." }, 400);
    }
    const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : 50;
    const offset = offsetRaw !== undefined ? Number.parseInt(offsetRaw, 10) : 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      return c.json({ error: "limit must be an integer between 1 and 500." }, 400);
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return c.json({ error: "offset must be a non-negative integer." }, 400);
    }

    const household = await ctx.store.load();
    const flag = (name: string) => c.req.query(name) === "1" || c.req.query(name) === "true";
    const result = queryBrokerCatalog(
      household,
      {
        query: c.req.query("q") ?? undefined,
        tier: tierRaw as "all" | "tier_a" | "tier_b" | "custom",
        registry: registryRaw as "all" | "ca" | "tx" | "or" | "vt" | "multi",
        priority: priorityRaw as "all" | "critical" | "high" | "standard" | "low",
        familyId: familyRaw,
        personId: c.req.query("personId") ?? undefined,
        emailableOnly: flag("emailable"),
        filterGenAi: flag("genai"),
        filterGeolocation: flag("geolocation"),
        filterLawEnforcement: flag("law_enforcement"),
        filterBiometrics: flag("biometrics"),
        filterExempt: flag("exempt"),
        filterAsksTooMuch: flag("asks_too_much"),
        filterBreached: flag("breached"),
        filterChildData: flag("child_data"),
        filterCascade: flag("cascade"),
        excludedOnly: flag("excluded"),
        hideExcluded: flag("hide_excluded"),
        hideSkipped: flag("hide_skipped"),
        limit,
        offset,
      },
      resolveAdapter,
    );
    return c.json(result);
  });

  app.post("/api/brokers/custom", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const parsedBody = await c.req.json<unknown>().catch(() => undefined);
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsedBody as Record<string, unknown>;
    try {
      const created = await withStoreWriteLock(() =>
        addCustomBroker(ctx.store, {
          name: typeof body.name === "string" ? body.name : "",
          legalEntityName:
            typeof body.legalEntityName === "string" || body.legalEntityName === null
              ? body.legalEntityName
              : undefined,
          website:
            typeof body.website === "string" || body.website === null ? body.website : undefined,
          privacyUrl:
            typeof body.privacyUrl === "string" || body.privacyUrl === null
              ? body.privacyUrl
              : undefined,
          complianceEmail:
            typeof body.complianceEmail === "string" || body.complianceEmail === null
              ? body.complianceEmail
              : undefined,
          notes: typeof body.notes === "string" || body.notes === null ? body.notes : undefined,
        }),
      );
      return c.json({ broker: created }, 201);
    } catch (err) {
      return c.json(
        { error: sanitizeErrorText(err instanceof Error ? err.message : String(err)) },
        400,
      );
    }
  });

  app.patch("/api/brokers/custom/:brokerId", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const parsedBody = await c.req.json<unknown>().catch(() => undefined);
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsedBody as Record<string, unknown>;
    try {
      const updated = await withStoreWriteLock(() =>
        editCustomBroker(ctx.store, c.req.param("brokerId"), {
          name: typeof body.name === "string" ? body.name : undefined,
          legalEntityName:
            typeof body.legalEntityName === "string" || body.legalEntityName === null
              ? body.legalEntityName
              : undefined,
          website:
            typeof body.website === "string" || body.website === null ? body.website : undefined,
          privacyUrl:
            typeof body.privacyUrl === "string" || body.privacyUrl === null
              ? body.privacyUrl
              : undefined,
          complianceEmail:
            typeof body.complianceEmail === "string" || body.complianceEmail === null
              ? body.complianceEmail
              : undefined,
          notes: typeof body.notes === "string" || body.notes === null ? body.notes : undefined,
        }),
      );
      return c.json({ broker: updated });
    } catch (err) {
      const msg = sanitizeErrorText(err instanceof Error ? err.message : String(err));
      if (msg.startsWith("Custom broker not found:")) {
        return c.json({ error: msg }, 404);
      }
      return c.json({ error: msg }, 400);
    }
  });

  app.delete("/api/brokers/custom/:brokerId", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const removed = await withStoreWriteLock(() =>
      deleteCustomBroker(ctx.store, c.req.param("brokerId")),
    );
    if (!removed) return c.json({ error: "Custom broker not found." }, 404);
    return c.json({ deleted: true });
  });

  app.put("/api/brokers/exclusions/:brokerId", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const parsedBody = await c.req.json<unknown>().catch(() => ({}));
    const body =
      parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
        ? (parsedBody as Record<string, unknown>)
        : {};
    try {
      const exclusion = await withStoreWriteLock(() =>
        excludeBroker(
          ctx.store,
          c.req.param("brokerId"),
          typeof body.reason === "string" ? body.reason : undefined,
        ),
      );
      return c.json({ exclusion });
    } catch (err) {
      const msg = sanitizeErrorText(err instanceof Error ? err.message : String(err));
      if (msg.startsWith("Broker not found:")) {
        return c.json({ error: msg }, 404);
      }
      return c.json({ error: msg }, 400);
    }
  });

  app.delete("/api/brokers/exclusions/:brokerId", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const restored = await withStoreWriteLock(() =>
      restoreExcludedBroker(ctx.store, c.req.param("brokerId")),
    );
    return c.json({ restored });
  });

  app.post("/api/brokers/import-cppa", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    if (ctx.store instanceof BitwardenSecretsPeopleStore) {
      return c.json(
        {
          error:
            "Local CalPrivacy CSV overrides are only supported on local encrypted file stores (not BWS vaults). The built-in multi-state registry catalog remains active.",
        },
        400,
      );
    }

    const contentLengthHeader = c.req.header("content-length");
    if (contentLengthHeader) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_CPPA_CSV_BYTES + 4096) {
        return c.json({ error: "CSV payload exceeds the 5 MiB limit." }, 413);
      }
    }

    const rawText = await c.req.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_CPPA_CSV_BYTES + 4096) {
      return c.json({ error: "CSV payload exceeds the 5 MiB limit." }, 413);
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsedBody as Record<string, unknown>;

    if (body.reset === true) {
      const wasReset = await withStoreWriteLock(() => resetTierBCatalogOverride(ctx.store));
      const bundled = loadBundledTierBCatalog();
      return c.json({
        reset: wasReset,
        recordCount: bundled.recordCount,
        lastModified: bundled.lastModified,
      });
    }

    if (typeof body.csvText !== "string" || body.csvText.trim().length === 0) {
      return c.json({ error: "csvText is required." }, 400);
    }

    try {
      const snapshot = await withStoreWriteLock(() =>
        importTierBCatalogFromCsv(ctx.store, body.csvText as string, {
          lastModified:
            typeof body.lastModified === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.lastModified)
              ? body.lastModified
              : undefined,
          includeNonRoleEmails: body.includeNonRoleEmails === true,
        }),
      );
      return c.json({
        imported: {
          recordCount: snapshot.recordCount,
          lastModified: snapshot.lastModified,
          emailableCount: snapshot.entries.filter((e) => Boolean(e.complianceEmail)).length,
        },
      });
    } catch (err) {
      return c.json(
        { error: sanitizeErrorText(err instanceof Error ? err.message : String(err)) },
        400,
      );
    }
  });

  app.get("/api/people/:id/dashboard", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const household = await ctx.store.load();
    const person = household.people.find((p) => p.id === c.req.param("id"));
    if (!person) return c.json({ error: "Person not found" }, 404);

    // Read-only broker status + metadata for every registered broker.
    const nowDate = new Date(now());
    const lifecycles = await withEngineDb(ctx, household, (engineDb) =>
      engineDb.listBrokerLifecyclesForPerson(person.id, nowDate),
    );
    const rows = listBrokerIds().map((brokerId) => {
      const adapter = resolveAdapter(brokerId);
      const history = person.brokerRunHistory[brokerId];
      const lifecycle = lifecycles.get(brokerId);
      const fallbackPendingCount = (history?.pendingMatches?.candidates ?? []).filter(
        (cand) => !cand.dismissed,
      ).length;
      const pendingMatchCount = lifecycle ? lifecycle.activeListingCount : fallbackPendingCount;
      return {
        brokerId,
        brokerName: adapter?.brokerName ?? brokerId,
        method: adapter?.method ?? "form",
        searchUrl: adapter?.searchUrl ?? null,
        optOutUrl: adapter?.optOutUrl ?? null,
        supportsSearch: typeof adapter?.search === "function",
        searchCapability:
          adapter?.searchCapability ??
          (typeof adapter?.search === "function" ? "working" : "blocked_manual"),
        searchCapabilityReason:
          adapter?.searchCapabilityReason ??
          (typeof adapter?.search === "function"
            ? "Public search supported."
            : "No automated public search available; verify manually."),
        optOutCapability: adapter?.optOutCapability ?? "manual_captcha",
        optOutCapabilityReason:
          adapter?.optOutCapabilityReason ??
          "Check the broker opt-out page for CAPTCHA, email, or login verification.",
        requiredFields: adapter?.requiredFields ?? [],
        searchFields: adapter?.searchFields ?? [],
        complianceEmail: adapter?.complianceEmail ?? null,
        legalEntityName: adapter?.legalEntityName ?? null,
        complianceSource: adapter?.complianceSource ?? null,
        sharedPortalFamily: adapter?.sharedPortalFamily ?? null,
        excluded: isBrokerExcluded(household, brokerId),
        lastRunAt: history?.lastRunAt ?? lifecycle?.lastSearchAt ?? null,
        lastStatus: history?.lastStatus ?? null,
        pendingMatchCount,
        pendingMatchesCapturedAt:
          history?.pendingMatches?.capturedAt ?? lifecycle?.lastSearchAt ?? null,
        lifecycleStage: lifecycle?.stage ?? "unscanned",
        stageEnteredAt: lifecycle?.stageEnteredAt ?? null,
        daysInStage: lifecycle?.daysInStage ?? 0,
        slaDueAt: lifecycle?.slaDueAt ?? history?.emailRequest?.dueAt ?? null,
        slaDaysRemaining: lifecycle?.slaDaysRemaining ?? null,
        totalListingsSeen: lifecycle?.totalListingsSeen ?? fallbackPendingCount,
        activeListingCount: lifecycle?.activeListingCount ?? fallbackPendingCount,
        reappearedCount: lifecycle?.reappearedCount ?? 0,
        optOutChannel: lifecycle?.optOutChannel ?? null,
        emailRequest: history?.emailRequest ?? null,
        statutoryDeadlines: history?.emailRequest
          ? computeStatutoryDeadlines({
              sentAt: history.emailRequest.sentAt,
              jurisdictionId: history.emailRequest.jurisdictionId,
              addresses: person.addresses,
              state: history.emailRequest.state,
              now: nowDate,
            })
          : null,
        isDue: isDue(person, brokerId, nowDate),
        recheckIntervalDays: getRecheckIntervalDays(brokerId),
      };
    });
    return c.json(rows);
  });

  app.post("/api/people/:id/brokers/:brokerId/email-draft", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const parsedBody = await c.req.json<unknown>().catch(() => undefined);
    if (parsedBody === undefined || typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsedBody as Record<string, unknown>;
    const kind = body.kind ?? "initial";
    if (!(["initial", "refuse_id", "overdue_reminder", "final_notice"] as unknown[]).includes(kind)) {
      return c.json({ error: "Invalid email draft kind." }, 400);
    }

    const brokerId = c.req.param("brokerId");
    const personId = c.req.param("id");
    let sendState: Awaited<ReturnType<typeof loadEmailSendState>>;
    try {
      sendState = await loadEmailSendState(ctx, personId, brokerId);
      const unconfirmed = sendState.openSend?.status === "unconfirmed" ? sendState.openSend : undefined;
      if (unconfirmed) {
        // The user is waiting for the preview, so the search gets little time.
        const isRecorded = await recordIfInSentFolder(ctx, unconfirmed, {
          signal: sessionController.signal,
          maxDurationMs: 10_000,
        });
        // Something else may have changed during the search.
        sendState = await loadEmailSendState(ctx, personId, brokerId);
        if (isRecorded) sendState.recorded ??= unconfirmed.letter;
      }
    } catch (err) {
      if (err instanceof SentEmailNotSavedError) return c.json({ error: UNSAVED_LETTER_ERROR }, 500);
      throw err;
    }
    const { household, openSend, recorded } = sendState;
    const target = resolveBrokerTarget(brokerId, household, resolveAdapter);
    if (!target) return c.json({ error: "Broker not found." }, 404);
    if (!target.complianceEmail) {
      return c.json({ error: "This broker has no verified compliance email." }, 400);
    }
    if (target.tier !== "tier_a") {
      const coveredTierA = findTierACoveredAdapterIds(target, resolveAdapter);
      if (coveredTierA.length > 0) {
        return c.json(
          {
            error: `${target.brokerName} is covered by live-searchable Tier A adapter(s) (${coveredTierA.join(", ")}). Use the Tier A workflow to search and confirm a >= 60% match before drafting.`,
          },
          409,
        );
      }
    }
    if (isBrokerExcluded(household, brokerId)) {
      return c.json(
        {
          error: `${target.brokerName} is currently excluded. Restore it from your exclusion list before drafting.`,
        },
        409,
      );
    }

    const person = household.people.find((entry) => entry.id === personId);
    if (!person) return c.json({ error: "Person not found" }, 404);
    if (person.emails.length === 0) {
      return c.json({ error: "This person needs an email address for broker replies." }, 400);
    }

    let normalizedJurisdictionId: string | undefined;
    if (body.jurisdictionId !== undefined) {
      const explicit =
        typeof body.jurisdictionId === "string" ? getJurisdiction(body.jurisdictionId) : undefined;
      if (!explicit) {
        return c.json({ error: "Unknown jurisdictionId." }, 400);
      }
      if (!isJurisdictionInForce(explicit)) {
        return c.json(
          {
            error: `${explicit.statuteName} takes effect on ${explicit.effectiveDate} and is not yet in force.`,
          },
          400,
        );
      }
      if (explicit.id === "us-ca" && !isCaliforniaResident(person.addresses)) {
        return c.json(
          {
            error:
              "California CCPA / Delete Act requests require a current California residential address on the member's profile.",
          },
          400,
        );
      }
      normalizedJurisdictionId = explicit.id;
    }

    const allowedProfileHosts = target.allowedProfileHosts;

    const existing = person.brokerRunHistory[brokerId]?.emailRequest;
    const priorRequest = kind === "initial" ? openEmailRequest(existing, now()) : existing;
    const knownReference = nextLetterReference(household, priorRequest, openSend);
    const sendWarning = emailSendWarning(openSend, recorded);
    const runtimeMail = resolveEmailTransportRuntimeConfig(household.settings, process.env);
    // Preserve any stored per-broker reply alias even if SMTP was later disabled,
    // and fail closed when configured alias generation fails rather than silently
    // disclosing the user's primary vault email.
    let replyAlias: string | undefined = existing?.replyAlias;
    if (!replyAlias && runtimeMail.smtpConfigured && runtimeMail.fromAddress) {
      try {
        replyAlias = buildBrokerAliasAddress(
          {
            fromAddress: runtimeMail.fromAddress,
            aliasStrategy: runtimeMail.aliasStrategy,
            aliasDomain: runtimeMail.aliasDomain,
            aliasPrefix: runtimeMail.aliasPrefix,
          },
          brokerId,
        );
      } catch (err) {
        return c.json(
          {
            error: `Per-broker reply alias failed to build (${err instanceof Error ? err.message : String(err)}). Fix your alias settings rather than falling back to your primary email.`,
          },
          400,
        );
      }
    }

    let draft;
    try {
      if (kind === "initial") {
        if (target.tier === "tier_a") {
          if (typeof body.candidateId !== "string" || body.candidateId.trim().length === 0) {
            return c.json({ error: "candidateId is required for an initial email draft." }, 400);
          }
          const match = (
            await resolveScoredCandidatesForBroker(ctx, person, household, brokerId)
          ).find((candidate) => candidate.candidate.candidateId === body.candidateId);
          if (!match) {
            return c.json(
              { error: "No scored candidate found for this broker. Run a search first." },
              400,
            );
          }
          draft = draftRemovalEmail({
            brokerId,
            brokerName: target.brokerName,
            legalEntityName: target.legalEntityName,
            complianceEmail: target.complianceEmail,
            person: personToPiiProfile(person, household),
            match,
            jurisdictionId: normalizedJurisdictionId,
            referenceId: knownReference,
            allowedProfileHosts,
            authorizationRole: person.authorizationRole,
            writtenPermissionOnFile: person.writtenPermissionOnFile,
            replyToEmail: replyAlias,
            brokerDisclosures: target.tierBEntry?.disclosures,
          });
        } else {
          draft = draftRegistryDeletionEmail({
            brokerId,
            brokerName: target.brokerName,
            legalEntityName: target.legalEntityName,
            complianceEmail: target.complianceEmail,
            person: personToPiiProfile(person, household),
            acknowledgeNonPublicBroker: body.acknowledgeNonPublicBroker === true,
            cppaBrokerId: target.tierBEntry?.cppaBrokerId,
            jurisdictionId: normalizedJurisdictionId,
            referenceId: knownReference,
            authorizationRole: person.authorizationRole,
            writtenPermissionOnFile: person.writtenPermissionOnFile,
            replyToEmail: replyAlias,
            brokerDisclosures: target.tierBEntry?.disclosures,
            includeFormerNames: body.includeFormerNames === true,
          });
        }
      } else {
        if (!existing) return c.json({ error: "No prior sent email request exists for this broker." }, 400);
        if (target.tier !== "tier_a" && body.acknowledgeNonPublicBroker !== true) {
          throw new NonPublicBrokerAcknowledgementError();
        }
        let boundTarget = existing.observedTarget;
        if (target.tier === "tier_a" && !boundTarget) {
          // Legacy fallback for pre-Spec-011 requests lacking persisted observedTarget.
          const latestConfirmed = (await resolveScoredCandidatesForBroker(ctx, person, household, brokerId)).find(
            (candidate) => !candidate.dismissed && candidate.score >= MATCH_CONFIDENCE_THRESHOLD,
          );
          if (latestConfirmed) boundTarget = observedTargetFrom(latestConfirmed);
        }
        const profileUrl = target.tier === "tier_a" ? boundTarget?.profileUrl : undefined;
        draft = draftFollowUpEmail({
          kind: kind as FollowUpEmailKind,
          brokerId,
          brokerName: target.brokerName,
          legalEntityName: target.legalEntityName,
          complianceEmail: target.complianceEmail,
          person: personToPiiProfile(person, household),
          referenceId: existing.ref,
          originalSentAt: existing.sentAt,
          brokerTicketId: existing.brokerTicketId,
          profileUrl,
          isTierA: target.tier === "tier_a",
          observedName: boundTarget?.observedName,
          observedCity: boundTarget?.observedCity,
          observedState: boundTarget?.observedState,
          jurisdictionId: normalizedJurisdictionId ?? followUpJurisdictionId(existing, person.addresses),
          allowedProfileHosts,
          authorizationRole: person.authorizationRole,
          writtenPermissionOnFile: person.writtenPermissionOnFile,
          replyToEmail: replyAlias,
        });
      }
    } catch (err) {
      if (
        err instanceof MatchThresholdError ||
        err instanceof NonPublicBrokerAcknowledgementError ||
        err instanceof CaliforniaResidencyRequiredError
      ) {
        return c.json({ error: err.message }, 400);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    const recentLetters = await withEngineDb(ctx, household, (db) => db.listRecentSmtpLetters(new Date(now())));
    return c.json({
      draft,
      previewId: emailPreviewId({ personId, brokerId, kind: String(kind) }, existing, openSend),
      ...(sendWarning ? { sendWarning } : {}),
      broker: {
        brokerId: target.brokerId,
        brokerName: target.brokerName,
        tier: target.tier,
        legalEntityName: target.legalEntityName ?? null,
        complianceEmail: target.complianceEmail,
        complianceSource:
          target.adapter?.complianceSource ??
          (target.tier === "tier_b" ? "CalPrivacy Data Broker Registry" : "User custom broker"),
        sharedPortalFamily: target.adapter?.sharedPortalFamily ?? null,
      },
      existingEmailRequest: existing ?? null,
      emailTransport: {
        smtpConfigured: runtimeMail.smtpConfigured,
        imapConfigured: runtimeMail.imapConfigured,
        replyAlias: replyAlias ?? null,
        maxEmailsPerDay: runtimeMail.maxEmailsPerDay,
        sentLast24h: countSmtpEmailsSentLast24h(household, now(), recentLetters),
      },
    });
  });

  app.post("/api/people/:id/brokers/:brokerId/email-status", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const parsedBody = await c.req.json<unknown>().catch(() => undefined);
    if (parsedBody === undefined || typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsedBody as Record<string, unknown>;
    const action = body.action;
    if (!(["mark_sent", "mark_final_notice_sent", "mark_escalated", "classify_reply"] as unknown[]).includes(action)) {
      return c.json({ error: "Unknown email status action." }, 400);
    }

    const brokerId = c.req.param("brokerId");
    const personId = c.req.param("id");

    if (action === "mark_sent") {
      if (typeof body.referenceId !== "string" || !EMAIL_REFERENCE_PATTERN.test(body.referenceId)) {
        return c.json({ error: EMAIL_REFERENCE_ERROR }, 400);
      }
      if (body.responseDeadlineDays !== undefined) {
        if (typeof body.responseDeadlineDays !== "number" || !Number.isInteger(body.responseDeadlineDays) || body.responseDeadlineDays < 1 || body.responseDeadlineDays > 120) {
          return c.json({ error: "responseDeadlineDays must be an integer from 1 to 120." }, 400);
        }
      }
    }

    if (action === "mark_sent" || action === "mark_final_notice_sent") {
      if (body.jurisdictionId !== undefined) {
        const explicit =
          typeof body.jurisdictionId === "string" ? getJurisdiction(body.jurisdictionId) : undefined;
        if (!explicit) {
          return c.json({ error: "Unknown jurisdictionId." }, 400);
        }
        if (!isJurisdictionInForce(explicit)) {
          return c.json(
            {
              error: `${explicit.statuteName} takes effect on ${explicit.effectiveDate} and is not yet in force.`,
            },
            400,
          );
        }
      }
    }

    if (action === "classify_reply") {
      if (typeof body.replyText !== "string" || body.replyText.trim().length === 0) {
        return c.json({ error: "replyText is required and must not be empty." }, 400);
      }
      if (body.replyText.length > MAX_REPLY_CHARS) {
        return c.json({ error: `replyText exceeds the maximum length of ${MAX_REPLY_CHARS} characters.` }, 400);
      }
    }

    return withStoreWriteLock(() =>
      serializeEmailStatus(`${personId}:${brokerId}`, async () => {
        let sendState: Awaited<ReturnType<typeof loadEmailSendState>>;
        try {
          sendState = await loadEmailSendState(ctx, personId, brokerId, { insideStoreWriteLock: true });
        } catch (err) {
          if (err instanceof SentEmailNotSavedError) return c.json({ error: UNSAVED_LETTER_ERROR }, 500);
          throw err;
        }
        const { household, openSend, recorded } = sendState;
        const target = resolveBrokerTarget(brokerId, household, resolveAdapter);
        if (!target) return c.json({ error: "Broker not found." }, 404);
        const person = household.people.find((entry) => entry.id === personId);
        if (!person) return c.json({ error: "Person not found" }, 404);
        const existing = person.brokerRunHistory[brokerId]?.emailRequest;
        const logger = new JsonlRunLogger(ctx.logPath);
        const now = new Date().toISOString();
        const record = async (
          status: BrokerRunResult["status"],
          evidence: Record<string, string | number | boolean>,
        ) => {
          try {
            await logger.record({
              personId: person.id,
              result: { broker: brokerId, status, timestamp: now, evidence: { ...evidence, tier: target.tier } },
            });
          } catch {
            // Audit log failure must not fail an already-persisted encrypted store update.
          }
        };

        if (action === "mark_sent" || action === "mark_final_notice_sent") {
          if (openSend && openSend.status !== "unconfirmed") {
            return c.json({ error: LETTER_BEING_SENT_ERROR }, 409);
          }
          // If this is the letter Abrogare sent itself, record that one. Replies are matched by its details.
          const letter = recorded ?? openSend?.letter;
          const isMarkedLetter =
            action === "mark_final_notice_sent"
              ? letter?.kind === "final_notice"
              : letter?.kind !== "final_notice" && letter?.request.ref === body.referenceId;
          if (letter && isMarkedLetter) {
            if (openSend) {
              const isRecorded = await withOwnEngineDb(
                ctx,
                household,
                (db) =>
                  recordOpenSend(db, openSend, {
                    saveLetter: (sent) => saveSentLetter(ctx.store, person.id, brokerId, sent),
                    queueCopy: hasMailbox(household),
                  }),
                { insideStoreWriteLock: true },
              );
              if (!isRecorded) return c.json({ error: LETTER_BEING_SENT_ERROR }, 409);
            }
            const saved = (await ctx.store.load()).people.find((entry) => entry.id === person.id)
              ?.brokerRunHistory[brokerId]?.emailRequest;
            if (saved?.ref === letter.request.ref) {
              await record("submitted", { method: "email", emailMarkedSent: true, ref: saved.ref });
              return c.json({ emailRequest: saved });
            }
          }
        }

        if (action === "mark_sent") {
          // The same reference means another letter about the request already on record.
          const followUp = existing?.ref === body.referenceId ? existing : undefined;
          if (!followUp && isEmailReferenceUsed(household, body.referenceId as string)) {
            return c.json({ error: OUTDATED_LETTER_ERROR }, 409);
          }
          const listingId = typeof body.candidateId === "string" ? body.candidateId.trim() : "";
          const matchedCandidate =
            target.tier === "tier_a" && (listingId || !followUp?.observedTarget)
              ? (await resolveScoredCandidatesForBroker(ctx, person, household, brokerId, true)).find(
                  (candidate) =>
                    (!listingId || candidate.candidate.candidateId === listingId) &&
                    !candidate.dismissed &&
                    candidate.score >= MATCH_CONFIDENCE_THRESHOLD,
                )
              : undefined;
          const observedTarget = matchedCandidate
            ? observedTargetFrom(matchedCandidate)
            : existing?.observedTarget;
          const jurisdictionAddresses =
            target.tier === "tier_a"
              ? observedTarget?.observedState
                ? [{ state: observedTarget.observedState }]
                : []
              : person.addresses;
          const resolvedJurisdiction =
            typeof body.jurisdictionId === "string"
              ? resolveJurisdiction(body.jurisdictionId, jurisdictionAddresses)
              : limitCaliforniaToResidents(
                  resolveJurisdiction(undefined, jurisdictionAddresses),
                  person.addresses,
                );
          const responseDeadlineDays =
            typeof body.responseDeadlineDays === "number"
              ? body.responseDeadlineDays
              : resolvedJurisdiction.responseDeadlineDays;
          const emailRequest: BrokerEmailRequest = {
            ...followUp,
            ref: body.referenceId as string,
            state: "sent",
            sentAt: followUp?.sentAt ?? now,
            ...sentLawRecord({ jurisdictionId: resolvedJurisdiction.id, responseDeadlineDays }, now, followUp),
            refusalCount: followUp?.refusalCount ?? 0,
            lastUpdatedAt: now,
            ...(observedTarget ? { observedTarget } : {}),
          };
          await saveBrokerEmailRequest(ctx.store, person.id, brokerId, emailRequest);
          try {
            const freshHousehold = await ctx.store.load();
            await withEngineDb(
              ctx,
              freshHousehold,
              (engineDb) => {
                if (openSend) engineDb.dismissEmailSend(openSend);
                engineDb.markBrokerListingsSubmitted(person.id, brokerId);
                engineDb.recordEmailMessage({
                  personId: person.id,
                  brokerId,
                  direction: "outbound",
                  kind: followUp ? "follow_up" : "initial",
                  referenceId: emailRequest.ref,
                  createdAt: now,
                });
                engineDb.transitionBrokerStage(person.id, brokerId, {
                  stage: "awaiting_broker_response",
                  slaDueAt: emailRequest.dueAt,
                  optOutChannel: "email",
                  at: now,
                  eventType: followUp ? "follow_up_sent" : "email_sent",
                  summaryCode: "MANUAL_EMAIL_MARKED_SENT",
                });
              },
              { insideStoreWriteLock: true },
            );
          } catch {
            // Non-fatal: vault emailRequest already persisted.
          }
          await record("submitted", { method: "email", emailMarkedSent: true, ref: emailRequest.ref });
          return c.json({ emailRequest });
        }

      if (!existing) return c.json({ error: "No prior sent email request exists for this broker." }, 400);

      if (action === "mark_final_notice_sent") {
        const emailRequest: BrokerEmailRequest = {
          ...existing,
          state: "final_notice_sent",
          ...(typeof body.jurisdictionId === "string"
            ? { jurisdictionId: getJurisdiction(body.jurisdictionId)!.id }
            : {}),
          dueAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          lastUpdatedAt: now,
        };
        await saveBrokerEmailRequest(ctx.store, person.id, brokerId, emailRequest);
        try {
          const freshHousehold = await ctx.store.load();
          await withEngineDb(
            ctx,
            freshHousehold,
            (engineDb) => {
              if (openSend) engineDb.dismissEmailSend(openSend);
              engineDb.recordEmailMessage({
                personId: person.id,
                brokerId,
                direction: "outbound",
                kind: "final_notice",
                referenceId: emailRequest.ref,
                createdAt: now,
              });
              engineDb.transitionBrokerStage(person.id, brokerId, {
                stage: "escalated",
                slaDueAt: emailRequest.dueAt,
                optOutChannel: "email",
                at: now,
                eventType: "follow_up_sent",
                summaryCode: "MANUAL_FINAL_NOTICE_MARKED_SENT",
              });
            },
            { insideStoreWriteLock: true },
          );
        } catch {
          // Non-fatal: vault emailRequest already persisted.
        }
        await record("submitted", { method: "email", emailState: "final_notice_sent", ref: existing.ref });
        return c.json({ emailRequest });
      }

      if (action === "mark_escalated") {
        const emailRequest: BrokerEmailRequest = {
          ...existing,
          state: "escalated",
          lastUpdatedAt: now,
        };
        await saveBrokerEmailRequest(ctx.store, person.id, brokerId, emailRequest);
        await record("submitted", { method: "email", emailState: "escalated", ref: existing.ref });
        return c.json({ emailRequest });
      }

      const classification = classifyBrokerReply(body.replyText as string, {
        brokerComplianceEmail: target.complianceEmail,
        priorRefusalCount: existing.refusalCount,
      });
      const state: EmailRequestState = classification.category === "unclear" || classification.category === "moved"
        ? existing.state
        : classification.category;
      const emailRequest: BrokerEmailRequest = {
        ...existing,
        state,
        ...(classification.brokerTicketId ? { brokerTicketId: classification.brokerTicketId } : {}),
        refusalCount: existing.refusalCount + (classification.isRefusalOrPushback ? 1 : 0),
        lastUpdatedAt: now,
      };
      await saveBrokerEmailRequest(ctx.store, person.id, brokerId, emailRequest);
      await record("submitted", { method: "email", replyClass: classification.category, ref: existing.ref });
      return c.json({ classification, emailRequest });
      }),
    );
  });

  app.post("/api/people/:id/brokers/:brokerId/email-send", async (c) => {
    const gen = unlockGeneration;
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const parsedBody = await c.req.json<unknown>().catch(() => undefined);
    if (
      parsedBody === undefined ||
      typeof parsedBody !== "object" ||
      parsedBody === null ||
      Array.isArray(parsedBody)
    ) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsedBody as Record<string, unknown>;
    const kind = typeof body.kind === "string" ? body.kind : "initial";
    if (!["initial", "refuse_id", "overdue_reminder", "final_notice"].includes(kind)) {
      return c.json({ error: "Unknown email draft kind." }, 400);
    }

    const personId = c.req.param("id");
    const brokerId = c.req.param("brokerId");

    const prepared = await withStoreWriteLock(() =>
      serializeEmailStatus(`${personId}:${brokerId}`, async () => {
        let sendState: Awaited<ReturnType<typeof loadEmailSendState>>;
        try {
          sendState = await loadEmailSendState(ctx, personId, brokerId, { insideStoreWriteLock: true });
        } catch (err) {
          if (err instanceof SentEmailNotSavedError) return c.json({ error: UNSAVED_LETTER_ERROR }, 500);
          throw err;
        }
        const { household, openSend } = sendState;
        const target = resolveBrokerTarget(brokerId, household, resolveAdapter);
        if (!target) return c.json({ error: "Broker not found." }, 404);
        if (!target.complianceEmail) {
          return c.json(
            { error: `${target.brokerName} does not have a verified compliance email address.` },
            400,
          );
        }
        if (target.tier !== "tier_a") {
          const coveredTierA = findTierACoveredAdapterIds(target, resolveAdapter);
          if (coveredTierA.length > 0) {
            return c.json(
              {
                error: `${target.brokerName} is covered by live-searchable Tier A adapter(s) (${coveredTierA.join(", ")}). Use the Tier A workflow to search and confirm a >= 60% match before sending.`,
              },
              409,
            );
          }
        }
        if (isBrokerExcluded(household, brokerId)) {
          return c.json(
            { error: `${target.brokerName} is currently excluded. Restore it from your exclusion list before sending.` },
            409,
          );
        }
        if (
          typeof body.expectedComplianceEmail === "string" &&
          body.expectedComplianceEmail.trim().toLowerCase() !==
            target.complianceEmail.trim().toLowerCase()
        ) {
          return c.json(
            {
              error:
                "This broker's compliance email changed since the draft was previewed. Regenerate the draft before sending.",
            },
            409,
          );
        }

      const person = household.people.find((entry) => entry.id === personId);
      if (!person) return c.json({ error: "Person not found." }, 404);
      let normalizedJurisdictionId: string | undefined;
      if (body.jurisdictionId !== undefined) {
        const explicit =
          typeof body.jurisdictionId === "string" ? getJurisdiction(body.jurisdictionId) : undefined;
        if (!explicit) {
          return c.json({ error: "Unknown jurisdictionId." }, 400);
        }
        if (!isJurisdictionInForce(explicit)) {
          return c.json(
            {
              error: `${explicit.statuteName} takes effect on ${explicit.effectiveDate} and is not yet in force.`,
            },
            400,
          );
        }
        if (explicit.id === "us-ca" && !isCaliforniaResident(person.addresses)) {
          return c.json(
            {
              error:
                "California CCPA / Delete Act requests require a current California residential address on the member's profile.",
            },
            400,
          );
        }
        normalizedJurisdictionId = explicit.id;
      }

      const runtimeMail = resolveEmailTransportRuntimeConfig(household.settings, process.env);
      if (!runtimeMail.smtpConfigured || !runtimeMail.fromAddress) {
        return c.json(
          { error: "SMTP email transport is not configured. Open Settings -> Automated Email Transport first." },
          400,
        );
      }

      const allowedProfileHosts = target.allowedProfileHosts;
      const existing = person.brokerRunHistory[brokerId]?.emailRequest;
      const priorRequest = kind === "initial" ? openEmailRequest(existing, now()) : existing;
      const previewReference = body.referenceId;
      if (
        previewReference !== undefined &&
        (typeof previewReference !== "string" || !EMAIL_REFERENCE_PATTERN.test(previewReference))
      ) {
        return c.json({ error: EMAIL_REFERENCE_ERROR }, 400);
      }
      // The worker may have sent a letter, or the deadline may have passed, since the preview.
      const knownReference = nextLetterReference(household, priorRequest, openSend);
      if (
        previewReference !== undefined &&
        (knownReference
          ? previewReference !== knownReference
          : isEmailReferenceUsed(household, previewReference))
      ) {
        return c.json({ error: OUTDATED_LETTER_ERROR }, 409);
      }
      let replyAlias: string;
      try {
        replyAlias =
          existing?.replyAlias ??
          buildBrokerAliasAddress(
            {
              fromAddress: runtimeMail.fromAddress,
              aliasStrategy: runtimeMail.aliasStrategy,
              aliasDomain: runtimeMail.aliasDomain,
              aliasPrefix: runtimeMail.aliasPrefix,
            },
            brokerId,
          );
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }

      let draft;
      let boundObservedTarget = existing?.observedTarget;
      try {
        if (kind === "initial") {
          if (target.tier === "tier_a") {
            if (typeof body.candidateId !== "string" || body.candidateId.trim().length === 0) {
              return c.json({ error: "candidateId is required for an initial removal email." }, 400);
            }
            const match = (
              await resolveScoredCandidatesForBroker(ctx, person, household, brokerId, true)
            ).find((candidate) => candidate.candidate.candidateId === body.candidateId);
            if (!match) {
              return c.json(
                { error: "No scored candidate found for this broker. Run a search first." },
                400,
              );
            }
            boundObservedTarget = observedTargetFrom(match);
            draft = draftRemovalEmail({
              brokerId,
              brokerName: target.brokerName,
              legalEntityName: target.legalEntityName,
              complianceEmail: target.complianceEmail,
              person: personToPiiProfile(person, household),
              match,
              jurisdictionId: normalizedJurisdictionId,
              referenceId: knownReference ?? previewReference,
              allowedProfileHosts,
              authorizationRole: person.authorizationRole,
              writtenPermissionOnFile: person.writtenPermissionOnFile,
              replyToEmail: replyAlias,
              brokerDisclosures: target.tierBEntry?.disclosures,
              });
              } else {
              draft = draftRegistryDeletionEmail({
              brokerId,
              brokerName: target.brokerName,
              legalEntityName: target.legalEntityName,
              complianceEmail: target.complianceEmail,
              person: personToPiiProfile(person, household),
              acknowledgeNonPublicBroker: body.acknowledgeNonPublicBroker === true,
              cppaBrokerId: target.tierBEntry?.cppaBrokerId,
              jurisdictionId: normalizedJurisdictionId,
              referenceId: knownReference ?? previewReference,
              authorizationRole: person.authorizationRole,
              writtenPermissionOnFile: person.writtenPermissionOnFile,
              replyToEmail: replyAlias,
              brokerDisclosures: target.tierBEntry?.disclosures,
              includeFormerNames: body.includeFormerNames === true,
              });
              }
              } else {
          if (!existing) return c.json({ error: "No prior sent email request exists for this broker." }, 400);
          if (target.tier !== "tier_a" && body.acknowledgeNonPublicBroker !== true) {
            throw new NonPublicBrokerAcknowledgementError();
          }
          if (target.tier === "tier_a" && !boundObservedTarget) {
            const latestConfirmed = (
              await resolveScoredCandidatesForBroker(ctx, person, household, brokerId, true)
            ).find(
              (candidate) => !candidate.dismissed && candidate.score >= MATCH_CONFIDENCE_THRESHOLD,
            );
            if (latestConfirmed) boundObservedTarget = observedTargetFrom(latestConfirmed);
          }
          draft = draftFollowUpEmail({
            kind: kind as FollowUpEmailKind,
            brokerId,
            brokerName: target.brokerName,
            legalEntityName: target.legalEntityName,
            complianceEmail: target.complianceEmail,
            person: personToPiiProfile(person, household),
            referenceId: existing.ref,
            originalSentAt: existing.sentAt,
            brokerTicketId: existing.brokerTicketId,
            profileUrl: boundObservedTarget?.profileUrl,
            isTierA: target.tier === "tier_a",
            observedName: boundObservedTarget?.observedName,
            observedCity: boundObservedTarget?.observedCity,
            observedState: boundObservedTarget?.observedState,
            jurisdictionId: normalizedJurisdictionId ?? followUpJurisdictionId(existing, person.addresses),
            allowedProfileHosts,
            authorizationRole: person.authorizationRole,
            writtenPermissionOnFile: person.writtenPermissionOnFile,
            replyToEmail: replyAlias,
          });
        }
      } catch (err) {
        if (
          err instanceof MatchThresholdError ||
          err instanceof NonPublicBrokerAcknowledgementError ||
          err instanceof CaliforniaResidencyRequiredError
        ) {
          return c.json({ error: err.message }, 400);
        }
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }

      // Each confirmation is for one letter, so the request must still be as it was in the preview.
      if (body.previewId !== emailPreviewId({ personId, brokerId, kind }, existing, openSend)) {
        return c.json({ error: OUTDATED_LETTER_ERROR }, 409);
      }

      return { household, target, existing, openSend, priorRequest, runtimeMail, replyAlias, draft, boundObservedTarget };
    }),
    );
    if (prepared instanceof Response) return prepared;
    const { household, target, existing, openSend, priorRequest, runtimeMail, replyAlias, draft, boundObservedTarget } =
      prepared;

    // The mail server can be slow, so other vault changes must not wait for it. From here on,
    // the claim keeps every other letter to this broker back.
    const nextState: EmailRequestState =
      kind === "final_notice" ? "final_notice_sent" : kind === "initial" ? "sent" : (existing?.state ?? "sent");
    try {
      const replacesId = unconfirmedSend(openSend)?.id;
      const send = { id: randomUUID(), personId, brokerId };
      const result = await withOwnEngineDb(ctx, household, async (db) => {
        const opened = db.openEmailSend({ ...send, ...(replacesId ? { replacesId } : {}), now: new Date(now()) });
        if (opened.outcome !== "opened") return opened;
        const { claim } = opened;
        // Someone else may have sent a letter since the checks above. Every sender saves the
        // vault before it closes its send, so the vault is up to date once this send is open.
        let latest: Household | undefined;
        try {
          latest = await loadIfRequestUnchanged(ctx, send, existing);
        } finally {
          if (!latest) db.cancelEmailSend(claim);
        }
        if (!latest) return { outcome: "outdated" as const };
        return sendTrackedEmail({
          db,
          send: claim,
          kind: kind === "final_notice" ? "final_notice" : kind === "initial" ? "initial" : "follow_up",
          ...(existing ? { basedOn: existing } : {}),
          email: {
            draft,
            brokerId,
            transport: runtimeMail,
            household: latest,
            existingRequest: priorRequest,
            replyAlias,
            sendFn: options.sendSmtpEmailFn ?? sendSmtpEmail,
          },
          now: () => new Date(now()),
          describe: ({ messageId, sentAt }) => {
            const law = sentLawRecord(draft, sentAt, priorRequest);
            return {
              request: {
                ref: draft.referenceId,
                state: nextState,
                sentAt: priorRequest?.sentAt ?? sentAt,
                ...law,
                ...(priorRequest?.brokerTicketId ? { brokerTicketId: priorRequest.brokerTicketId } : {}),
                refusalCount: priorRequest?.refusalCount ?? 0,
                lastUpdatedAt: sentAt,
                transport: "smtp",
                messageId,
                replyAlias,
                ...(priorRequest?.lastReplyMessageId ? { lastReplyMessageId: priorRequest.lastReplyMessageId } : {}),
                ...(boundObservedTarget ? { observedTarget: boundObservedTarget } : {}),
              },
              stageUpdate: {
                stage: kind === "final_notice" ? "escalated" : "awaiting_broker_response",
                slaDueAt: law.dueAt,
                optOutChannel: "email",
                at: sentAt,
                eventType: kind === "initial" ? "email_sent" : "follow_up_sent",
                summaryCode: `SMTP_${kind.toUpperCase()}_SENT`,
              },
            };
          },
          saveLetter: (letter) => withStoreWriteLock(() => saveSentLetter(ctx.store, personId, brokerId, letter)),
        });
      });
      if ("outcome" in result) {
        const isBeingSent =
          result.outcome === "blocked" && (result.send.status === "claimed" || result.send.status === "sending");
        return c.json({ error: isBeingSent ? LETTER_BEING_SENT_ERROR : OUTDATED_LETTER_ERROR }, 409);
      }

      const { sent, letter, requestSaved } = result;
      let emailRequest: BrokerEmailRequest | undefined = letter.request;
      if (!requestSaved) {
        // The request changed during the send, so the vault kept its newer status.
        const latest = await ctx.store.load().catch(() => undefined);
        emailRequest = latest?.people.find((entry) => entry.id === personId)?.brokerRunHistory[brokerId]?.emailRequest;
      }
      try {
        const logger = new JsonlRunLogger(ctx.logPath);
        await logger.record({
          personId,
          result: {
            broker: brokerId,
            status: "submitted",
            timestamp: sent.sentAt,
            evidence: {
              method: "email",
              transport: "smtp",
              tier: target.tier,
              kind,
              emailState: nextState,
              ref: letter.request.ref,
            },
          },
        });
      } catch {
        // Audit log failure must not fail an already-persisted encrypted store update.
      }

      if (gen !== unlockGeneration || !isSessionUnlocked()) {
        // The letter was sent and saved, so an error would wrongly suggest sending it again.
        return c.json({ sent: { sentAt: sent.sentAt } });
      }
      return c.json({
        sent: {
          messageId: sent.messageId,
          sentAt: sent.sentAt,
          replyAlias: sent.replyAlias,
        },
        emailRequest,
      });
    } catch (err) {
      if (err instanceof EmailRateLimitError) {
        return c.json({ error: err.message }, 429);
      }
      if (err instanceof SentEmailNotSavedError) {
        return c.json(
          {
            error:
              "The email was sent, but it is not saved in your vault yet. Do not send it again. When you generate the letter again, Abrogare saves it or tells you what to do.",
            emailSent: true,
          },
          500,
        );
      }
      if (err instanceof EmailUnconfirmedError) {
        return c.json(
          {
            error:
              "The email may have been sent, but the mail server gave no clear answer. Generate the letter again to see your options.",
            emailMayHaveSent: true,
          },
          502,
        );
      }
      return c.json(
        { error: sanitizeErrorText(err instanceof Error ? err.message : String(err)) },
        502,
      );
    }
  });

  app.post("/api/people/:id/brokers/:brokerId/email-sync", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const personId = c.req.param("id");
    const brokerId = c.req.param("brokerId");
    const body = (await c.req.json().catch(() => ({}))) as { assignReplyId?: unknown } | null;
    const assignReplyId = body?.assignReplyId;
    if (assignReplyId !== undefined && !isReplyReviewId(assignReplyId)) {
      return c.json({ error: REPLY_REVIEW_ID_ERROR }, 400);
    }

    const fetchReplies = () => serializeEmailStatus(`${personId}:${brokerId}`, async () => {
      const household = await ctx.store.load();
      const target = resolveBrokerTarget(brokerId, household, resolveAdapter);
      if (!target) return c.json({ error: "Broker not found." }, 404);
      if (!target.complianceEmail) {
        return c.json(
          { error: `${target.brokerName} does not have a verified compliance email address.` },
          400,
        );
      }

      const person = household.people.find((entry) => entry.id === personId);
      if (!person) return c.json({ error: "Person not found." }, 404);

      const existing = person.brokerRunHistory[brokerId]?.emailRequest;
      if (!existing) {
        return c.json({ error: "No sent email request exists for this broker yet." }, 400);
      }
      if (assignReplyId) {
        const review = household.replyReviews?.find((entry) => entry.id === assignReplyId);
        if (review?.status !== "pending") {
          return c.json({ error: new ReplyReviewNotPendingError().message }, 409);
        }
        const isPossible = review.candidates.some(
          (entry) => entry.personId === personId && entry.brokerId === brokerId && entry.ref === existing.ref,
        );
        if (!isPossible) {
          return c.json(
            { error: "This reply cannot be about that request. Refresh to see the current choices." },
            409,
          );
        }
      }

      const runtimeMail = resolveEmailTransportRuntimeConfig(household.settings, process.env);
      if (!runtimeMail.imapConfigured) {
        return c.json(
          { error: "IMAP reply polling is not configured. Open Settings -> Automated Email Transport first." },
          400,
        );
      }

      try {
        const confirmationLinkPolicy = buildBrokerConfirmationPolicy(brokerId, household) ?? undefined;
        const synced = await syncBrokerRepliesViaImap({
          transport: runtimeMail,
          brokerComplianceEmail: target.complianceEmail,
          personId: person.id,
          brokerId,
          existingRequest: existing,
          attribution: buildReplyAttributionContext(
            household,
            (id, latest) => resolveBrokerTarget(id, latest, resolveAdapter)?.complianceEmail,
          ),
          ...(assignReplyId ? { assignReplyId } : {}),
          now: new Date(now()),
          confirmationLinkPolicy,
          fetchFn: options.fetchImapRepliesFn ?? fetchBrokerRepliesViaImap,
        });

        const autoConfirmPolicy = household.settings?.emailTransport?.confirmLinksAutomatically
          ? confirmationLinkPolicy
          : undefined;
        return { existing, synced, tier: target.tier, autoConfirmPolicy };
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
      }
    });

    await recordLettersInSentFolder(ctx, { target: { personId, brokerId } });
    // Other email routes take the vault lock before the request queue, so taking it
    // inside the queue could deadlock. The save checks that nothing changed in between.
    const found = await fetchReplies();
    if (found instanceof Response) return found;
    const { existing, synced, tier, autoConfirmPolicy } = found;
    const { classification } = synced;
    let { updatedRequest } = synced;
    let autoConfirmResult: ConfirmLinkClickResult | undefined;

    let saved: SaveReplySyncResult;
    try {
      saved = await withStoreWriteLock(() =>
        saveReplySync(ctx.store, {
          personId,
          brokerId,
          basedOn: existing,
          synced,
          ...(assignReplyId ? { assignReplyId } : {}),
          now: new Date(now()),
        }),
      );
      if (synced.newRepliesCount > 0 && !saved.requestSaved) throw new ReplyRequestChangedError();
    } catch (err) {
      if (err instanceof ReplyReviewNotPendingError || err instanceof ReplyRequestChangedError) {
        return c.json({ error: err.message }, 409);
      }
      return c.json({ error: "The reply could not be saved, so nothing changed. Try again." }, 500);
    }

    if (synced.assignment === "not_found") {
      return c.json(
        {
          error:
            "Abrogare could not find that email in your mailbox, so nothing changed. If it was moved or deleted, move it back and try again, or choose \"None of these\".",
        },
        404,
      );
    }

    const link = synced.confirmationLinks?.find((entry) => entry.safeToVisit)?.url;
    if (saved.requestSaved && autoConfirmPolicy && link) {
      try {
        const result = options.confirmLinkClickFn
          ? await options.confirmLinkClickFn(link, autoConfirmPolicy)
          : await withBrowserPage((page) =>
              clickVerifiedConfirmationLink(page, link, autoConfirmPolicy, { allowAutoConfirm: true }),
            );
        autoConfirmResult = result;
        const confirmed = await withStoreWriteLock(() =>
          saveLinkResult(ctx.store, {
            personId,
            brokerId,
            basedOn: synced.updatedRequest,
            url: link,
            result,
            now: new Date(now()),
          }),
        );
        if (confirmed) updatedRequest = confirmed;
      } catch {
        // The reply is saved and its link is still pending, so the user can open it.
      }
    }

    if (saved.requestSaved && saved.household && classification) {
      try {
        await withStoreWriteLock(async () => {
          // Opening a link takes a while, so the request may have changed or been replaced since the save.
          const latest = await ctx.store.load();
          const current = latest.people.find((entry) => entry.id === personId)?.brokerRunHistory[brokerId]?.emailRequest;
          await withEngineDb(
            ctx,
            latest,
            (engineDb) => {
              const handled = synced.updatedRequest;
              engineDb.recordEmailMessage({
                personId,
                brokerId,
                direction: "inbound",
                kind:
                  classification.category === "click_link"
                    ? "confirmation_link"
                    : classification.category === "bounced"
                      ? "bounce"
                      : "reply",
                referenceId: existing.ref,
                classification: classification.category,
                createdAt: handled.lastUpdatedAt,
                ...(handled.lastReplyMessageId ? { messageId: handled.lastReplyMessageId } : {}),
                ...(handled.pendingConfirmationUrl ? { confirmationUrl: handled.pendingConfirmationUrl } : {}),
              });
              if (current?.ref !== existing.ref) return;
              const replyStage =
                current.state === "done_claimed" || current.state === "no_record"
                  ? "verified_gone"
                  : current.state === "click_link"
                    ? "awaiting_confirmation_link"
                    : current.state === "bounced"
                      ? "manual_blocked"
                      : current.state === "refused" ||
                          current.state === "wants_id" ||
                          current.state === "wants_details" ||
                          current.state === "escalated" ||
                          current.state === "final_notice_sent"
                        ? "escalated"
                        : "awaiting_broker_response";
              engineDb.transitionBrokerStage(personId, brokerId, {
                stage: replyStage,
                slaDueAt: current.dueAt,
                optOutChannel: "email",
                at: current.lastUpdatedAt,
                eventType: "email_reply_received",
                summaryCode: `IMAP_${classification.category.toUpperCase()}`,
              });
            },
            { insideStoreWriteLock: true },
          );
        });
      } catch {
        // Non-fatal: vault emailRequest already persisted.
      }
      try {
        const logger = new JsonlRunLogger(ctx.logPath);
        await logger.record({
          personId,
          result: {
            broker: brokerId,
            status: "submitted",
            timestamp: updatedRequest.lastUpdatedAt,
            evidence: {
              method: "email",
              transport: "imap",
              tier,
              replyClass: classification.category,
              ref: existing.ref,
            },
          },
        });
      } catch {
        // Audit log failure must not fail an already-persisted encrypted store update.
      }
    }

    return c.json({
      fetchedCount: synced.fetchedCount,
      newRepliesCount: synced.newRepliesCount,
      unclearRepliesCount: saved.newQuestions,
      assignment: synced.assignment ?? null,
      latestDate: synced.latestDate ?? null,
      classification: classification ?? null,
      confirmationLinks: synced.confirmationLinks ?? [],
      autoConfirmResult: autoConfirmResult ?? null,
      emailRequest: updatedRequest,
    });
  });

  app.post("/api/reply-reviews/:replyId/dismiss", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const replyId = c.req.param("replyId");
    if (!isReplyReviewId(replyId)) return c.json({ error: REPLY_REVIEW_ID_ERROR }, 400);

    try {
      await withStoreWriteLock(() => dismissReplyReview(ctx.store, replyId, new Date(now())));
    } catch (err) {
      if (err instanceof ReplyReviewNotPendingError) return c.json({ error: err.message }, 409);
      throw err;
    }
    return c.json({ dismissed: true });
  });

  async function resolveScoredCandidatesForBroker(
    ctx: { store: PeopleStore; logPath: string; proofStore: EncryptedProofStore },
    person: PersonRecord,
    household: Household,
    brokerId: string,
    insideStoreWriteLock = false,
  ): Promise<MatchScoreResult[]> {
    try {
      const stored = await withEngineDb(
        ctx,
        household,
        (engineDb) => engineDb.listObservedListings(person.id, brokerId),
        { insideStoreWriteLock },
      );
      if (stored.length > 0) {
        return stored.map((row) => ({
          candidate: row.candidate,
          score: row.score,
          matchedFields: row.matchedFields,
          signals: row.signals,
          ...(row.matchedName ? { matchedName: row.matchedName } : {}),
          ...(row.status === "dismissed" || row.dismissed ? { dismissed: true } : {}),
          ...(row.doppelgangerMatch ? { doppelgangerMatch: row.doppelgangerMatch } : {}),
        }));
      }
    } catch {
      // Fall back to in-memory runs and legacy snapshot below.
    }
    const inMemory = Array.from(runJobs.values())
      .filter((job) => job.personId === person.id)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .flatMap((job) => job.results.filter((result) => result.broker === brokerId))
      .find((result) => Array.isArray(result.scoredCandidates) && result.scoredCandidates.length > 0);
    if (inMemory?.scoredCandidates && inMemory.scoredCandidates.length > 0) {
      return inMemory.scoredCandidates;
    }
    const persisted = person.brokerRunHistory[brokerId]?.pendingMatches;
    if (!persisted || persisted.candidates.length === 0) {
      return [];
    }
    const rescored = rescorePendingMatchSnapshot(
      persisted,
      personToPiiProfile(person, household),
      brokerId,
      person.dismissedCandidates ?? [],
    );
    return rescored.scoredCandidates;
  }

  function rescoreInMemoryRunsForPerson(person: PersonRecord, household: Household): void {
    const profile = personToPiiProfile(person, household);
    for (const job of runJobs.values()) {
      if (job.personId !== person.id) continue;
      job.results = job.results.map((res) => {
        if (!Array.isArray(res.scoredCandidates) || res.scoredCandidates.length === 0) {
          return res;
        }
        const rescored = res.scoredCandidates
          .map((entry) =>
            scoreCandidate(entry.candidate, profile, {
              brokerId: res.broker,
              dismissedCandidates: person.dismissedCandidates,
            }),
          )
          .sort((a, b) => {
            if (Boolean(a.dismissed) !== Boolean(b.dismissed)) {
              return a.dismissed ? 1 : -1;
            }
            return b.score - a.score;
          });
        const active = rescored.filter((s) => !s.dismissed);
        const dismissedCount = rescored.length - active.length;
        const bestActive = active[0];
        const nextEvidence: Record<string, string | number | boolean> = {
          ...(res.evidence ?? {}),
          bestScore: Math.round((bestActive?.score ?? 0) * 100) / 100,
        };
        if (dismissedCount > 0) {
          nextEvidence.dismissedCount = dismissedCount;
        } else {
          delete nextEvidence.dismissedCount;
        }
        let nextStatus = res.status;
        if (res.status === "dry_run_match_found" || res.status === "no_match_found") {
          nextStatus =
            bestActive && bestActive.score >= MATCH_CONFIDENCE_THRESHOLD
              ? "dry_run_match_found"
              : "no_match_found";
        }
        return {
          ...res,
          status: nextStatus,
          evidence: nextEvidence,
          matchDetails: bestActive ?? rescored[0],
          scoredCandidates: rescored,
        };
      });
    }
  }

  app.get("/api/people/:id/dismissed-candidates", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const personId = c.req.param("id");
    const brokerId = c.req.query("brokerId") || undefined;
    try {
      const dismissed = await listDismissedCandidates(ctx.store, personId, brokerId);
      return c.json(dismissed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("Person not found")) return c.json({ error: msg }, 404);
      throw err;
    }
  });

  app.post("/api/people/:id/dismissed-candidates", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const personId = c.req.param("id");
    const parsed = await c.req.json<unknown>().catch(() => undefined);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsed as Record<string, unknown>;
    if (typeof body.brokerId !== "string" || !body.brokerId.trim()) {
      return c.json({ error: "brokerId is required." }, 400);
    }
    if (typeof body.candidateId !== "string" || !body.candidateId.trim()) {
      return c.json({ error: "candidateId is required." }, 400);
    }

    try {
      const updated = await dismissCandidate(ctx.store, personId, {
        brokerId: body.brokerId,
        candidateId: body.candidateId,
        ...(typeof body.profileUrl === "string" ? { profileUrl: body.profileUrl } : {}),
        ...(typeof body.observedName === "string" ? { observedName: body.observedName } : {}),
        ...(typeof body.observedCity === "string" ? { observedCity: body.observedCity } : {}),
        ...(typeof body.observedState === "string" ? { observedState: body.observedState } : {}),
        ...(typeof body.observedAgeRange === "string" ? { observedAgeRange: body.observedAgeRange } : {}),
        ...(Array.isArray(body.observedRelatives)
          ? { observedRelatives: body.observedRelatives.filter((r): r is string => typeof r === "string") }
          : {}),
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
      });
      const household = await ctx.store.load();
      const targetBrokerId = typeof body.brokerId === "string" ? body.brokerId.trim() : "";
      let engineRescoreWarning = false;
      try {
        await withEngineDb(ctx, household, (engineDb) => {
          engineDb.rescoreListingsForPerson(updated, household, targetBrokerId);
        });
      } catch {
        // Non-fatal: dismissal is already saved; surface partial-sync warning cleanly.
        engineRescoreWarning = true;
      }
      rescoreInMemoryRunsForPerson(updated, household);
      return c.json({
        dismissedCandidates: updated.dismissedCandidates,
        ...(engineRescoreWarning ? { engineRescoreWarning: true } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("Person not found")) return c.json({ error: msg }, 404);
      return c.json({ error: msg }, 400);
    }
  });

  app.delete("/api/people/:id/dismissed-candidates", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const personId = c.req.param("id");
    const parsed = await c.req.json<unknown>().catch(() => undefined);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const body = parsed as Record<string, unknown>;
    if (typeof body.brokerId !== "string" || !body.brokerId.trim()) {
      return c.json({ error: "brokerId is required." }, 400);
    }
    if (typeof body.candidateId !== "string" || !body.candidateId.trim()) {
      return c.json({ error: "candidateId is required." }, 400);
    }

    try {
      const updated = await restoreDismissedCandidate(
        ctx.store,
        personId,
        body.brokerId.trim(),
        body.candidateId.trim(),
        typeof body.profileUrl === "string" ? body.profileUrl : undefined,
      );
      const household = await ctx.store.load();
      const targetBrokerId = typeof body.brokerId === "string" ? body.brokerId.trim() : "";
      let engineRescoreWarning = false;
      try {
        await withEngineDb(ctx, household, (engineDb) => {
          engineDb.rescoreListingsForPerson(updated, household, targetBrokerId);
        });
      } catch {
        // Non-fatal: dismissal is already saved; surface partial-sync warning cleanly.
        engineRescoreWarning = true;
      }
      rescoreInMemoryRunsForPerson(updated, household);
      return c.json({
        dismissedCandidates: updated.dismissedCandidates,
        ...(engineRescoreWarning ? { engineRescoreWarning: true } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("Person not found")) return c.json({ error: msg }, 404);
      return c.json({ error: msg }, 400);
    }
  });

  app.get("/api/people/:id/logs", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const personId = c.req.param("id");
    const people = await listPeople(ctx.store);
    if (!people.some((p) => p.id === personId)) {
      return c.json({ error: "Person not found" }, 404);
    }

    const logger = new JsonlRunLogger(ctx.logPath);
    const entries = (await logger.readAll())
      .filter((entry) => entry.personId === personId)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return c.json(entries);
  });

  app.get("/api/people/:id/logs/export", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const personId = c.req.param("id");
    const people = await listPeople(ctx.store);
    if (!people.some((p) => p.id === personId)) {
      return c.json({ error: "Person not found" }, 404);
    }

    const format = (c.req.query("format") ?? "json").toLowerCase();
    if (format !== "json" && format !== "text") {
      return c.json({ error: "Unsupported format. Use 'json' or 'text'." }, 400);
    }

    const logger = new JsonlRunLogger(ctx.logPath);
    const entries = (await logger.readAll())
      .filter((entry) => entry.personId === personId)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));

    const latestByBroker: Record<string, (typeof entries)[number]> = {};
    for (const entry of entries) {
      if (!Object.hasOwn(latestByBroker, entry.broker)) {
        latestByBroker[entry.broker] = entry;
      }
    }

    const exportedAt = new Date().toISOString();
    const safePersonPrefix = personId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 12) || "person";

    if (format === "text") {
      const lines = [
        `Abrogare PII-Free Audit Summary (personId: ${personId}, exported: ${exportedAt}, entries: ${entries.length})`,
        "",
      ];
      const brokerIds = Object.keys(latestByBroker).sort();
      if (brokerIds.length === 0) {
        lines.push("No logged broker runs yet.");
      } else {
        for (const brokerId of brokerIds) {
          const latest = latestByBroker[brokerId];
          const details: string[] = [];
          if (latest.error) details.push(`error=${latest.error}`);
          for (const [k, v] of Object.entries(latest.evidence ?? {})) {
            details.push(`${k}=${String(v)}`);
          }
          const suffix = details.length > 0 ? ` | ${details.join(", ")}` : "";
          lines.push(`- ${brokerId}: ${latest.status} (${latest.timestamp})${suffix}`);
        }
      }
      return c.text(lines.join("\n"), 200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
    }

    const bundle = {
      schemaVersion: 1,
      exportedAt,
      personId,
      entryCount: entries.length,
      latestByBroker,
      entries,
    };
    return c.body(JSON.stringify(bundle, null, 2), 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="abrogare-audit-${safePersonPrefix}.json"`,
      "Cache-Control": "no-store",
    });
  });

  app.get("/api/people/:id/runs", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const personId = c.req.param("id");
    const jobs = Array.from(runJobs.values())
      .filter((job) => job.personId === personId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));

    const household = await ctx.store.load();
    const person = household.people.find((p) => p.id === personId);
    if (person) {
      const coveredBrokers = new Set<string>();
      for (const job of jobs) {
        for (const res of job.results) {
          if (Array.isArray(res.scoredCandidates) && res.scoredCandidates.length > 0) {
            coveredBrokers.add(res.broker);
          }
        }
      }
      const profile = personToPiiProfile(person, household);
      const hydratedResults: BrokerRunResult[] = [];
      let newestCapturedAt = "";
      await withEngineDb(ctx, household, (engineDb) => {
        const lifecycles = engineDb.listBrokerLifecyclesForPerson(person.id, new Date(now()));
        const brokerIdsToHydrate = new Set<string>([
          ...Object.keys(person.brokerRunHistory ?? {}),
          ...lifecycles.keys(),
        ]);

        for (const brokerId of brokerIdsToHydrate) {
          if (coveredBrokers.has(brokerId)) continue;
          const entry = person.brokerRunHistory?.[brokerId];
          const sqlListings = engineDb.listObservedListings(person.id, brokerId);
          if (sqlListings.length > 0) {
            const scoredCandidates: MatchScoreResult[] = sqlListings.map((row) => ({
              candidate: row.candidate,
              score: row.score,
              matchedFields: row.matchedFields,
              signals: row.signals,
              ...(row.matchedName ? { matchedName: row.matchedName } : {}),
              ...(row.status === "dismissed" || row.dismissed ? { dismissed: true } : {}),
              ...(row.doppelgangerMatch ? { doppelgangerMatch: row.doppelgangerMatch } : {}),
            }));
            const active = scoredCandidates.filter((s) => !s.dismissed);
            const bestActive = active[0];
            const hasEligibleActiveMatch = Boolean(
              bestActive && bestActive.score >= MATCH_CONFIDENCE_THRESHOLD,
            );
            const capturedAt =
              lifecycles.get(brokerId)?.lastSearchAt ||
              entry?.pendingMatches?.capturedAt ||
              entry?.lastRunAt ||
              sqlListings[0]!.lastSeenAt;
            if (capturedAt > newestCapturedAt) newestCapturedAt = capturedAt;
            hydratedResults.push({
              broker: brokerId,
              status:
                !entry || entry.lastStatus === "dry_run_match_found" || entry.lastStatus === "no_match_found"
                  ? hasEligibleActiveMatch
                    ? "dry_run_match_found"
                    : "no_match_found"
                  : (entry.lastStatus as BrokerRunResult["status"]),
              timestamp: capturedAt,
              evidence: {
                persistedSnapshot: true,
                engineDb: true,
                candidateCount: scoredCandidates.length,
                activeCandidateCount: active.length,
                bestScore: Math.round((bestActive?.score ?? 0) * 100) / 100,
              },
              matchDetails: bestActive ?? scoredCandidates[0],
              scoredCandidates,
            });
            continue;
          }
          if (!entry?.pendingMatches || entry.pendingMatches.candidates.length === 0) continue;
          const rescored = rescorePendingMatchSnapshot(
            entry.pendingMatches,
            profile,
            brokerId,
            person.dismissedCandidates ?? [],
          );
          const active = rescored.scoredCandidates.filter((s) => !s.dismissed);
          const bestActive = active[0];
          const capturedAt = entry.pendingMatches.capturedAt || entry.lastRunAt;
          if (capturedAt > newestCapturedAt) newestCapturedAt = capturedAt;
          hydratedResults.push({
            broker: brokerId,
            status:
              entry.lastStatus === "dry_run_match_found" || entry.lastStatus === "no_match_found"
                ? rescored.hasEligibleActiveMatch
                  ? "dry_run_match_found"
                  : "no_match_found"
                : (entry.lastStatus as BrokerRunResult["status"]),
            timestamp: capturedAt,
            evidence: {
              persistedSnapshot: true,
              candidateCount: rescored.scoredCandidates.length,
              activeCandidateCount: active.length,
              bestScore: Math.round((bestActive?.score ?? 0) * 100) / 100,
            },
            matchDetails: bestActive ?? rescored.scoredCandidates[0],
            scoredCandidates: rescored.scoredCandidates,
          });
        }
      });
      if (hydratedResults.length > 0) {
        jobs.push({
          jobId: `persisted-${personId}`,
          personId,
          mode: "search-only",
          dryRun: true,
          dueOnly: false,
          brokerIds: hydratedResults.map((r) => r.broker),
          status: "completed",
          startedAt: newestCapturedAt || new Date().toISOString(),
          completedAt: newestCapturedAt || new Date().toISOString(),
          totalBrokers: hydratedResults.length,
          completedBrokers: hydratedResults.length,
          currentBroker: null,
          skippedBrokers: [],
          results: hydratedResults,
          error: null,
        });
      }
    }

    return c.json(jobs);
  });

  app.get("/api/runs/:jobId", (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const job = runJobs.get(c.req.param("jobId"));
    if (!job) return c.json({ error: "Run job not found" }, 404);
    return c.json(job);
  });

  /**
   * Issue #15 — Run control endpoint.
   *
   * Search-only (dryRun: true) is the mandatory, undismissable default.
   * Passing mode:"execute" without confirmExecute:true is explicitly rejected
   * with 400 so accidental live opt-out triggers cannot happen from the UI.
   */
  app.post("/api/people/:id/runs", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const personId = c.req.param("id");
    const body = await c
      .req.json<{
        brokerIds?: string[];
        dueOnly?: boolean;
        mode?: string;
        confirmExecute?: boolean;
        candidateId?: string;
        allowExtraFields?: boolean;
      }>()
      .catch(
        () =>
          ({}) as {
            brokerIds?: string[];
            dueOnly?: boolean;
            mode?: string;
            confirmExecute?: boolean;
            candidateId?: string;
            allowExtraFields?: boolean;
          },
      );

    const mode = body.mode ?? "search-only";
    if (mode !== "search-only" && mode !== "execute") {
      return c.json({ error: 'Invalid mode. Must be "search-only" or "execute".' }, 400);
    }
    if (mode === "execute" && body.confirmExecute !== true) {
      return c.json(
        {
          error:
            "Live execution requires explicit confirmExecute: true. Search-only (dry run) is the mandatory default.",
        },
        400,
      );
    }

    const household = await ctx.store.load();
    const explicitBrokerIds = Array.isArray(body.brokerIds) && body.brokerIds.length > 0;
    const requestedIdsRaw = explicitBrokerIds ? body.brokerIds! : listBrokerIds();
    const candidateId = typeof body.candidateId === "string" && body.candidateId.trim()
      ? body.candidateId.trim()
      : undefined;
    if (candidateId && requestedIdsRaw.length !== 1) {
      return c.json(
        { error: "candidateId can only be used when targeting a single brokerId." },
        400,
      );
    }
    const excludedRequested: string[] = [];
    const requestedIds: string[] = [];
    for (const brokerId of requestedIdsRaw) {
      if (isBrokerExcluded(household, brokerId)) {
        excludedRequested.push(brokerId);
      } else {
        requestedIds.push(brokerId);
      }
    }
    if (explicitBrokerIds && excludedRequested.length > 0) {
      return c.json(
        {
          error: `Broker(s) currently excluded: ${excludedRequested.join(", ")}. Restore from the exclusion list before running.`,
        },
        409,
      );
    }
    const adapters: BrokerAdapter[] = [];
    for (const brokerId of requestedIds) {
      const adapter = resolveAdapter(brokerId);
      if (!adapter) {
        return c.json({ error: `Unknown broker id: ${brokerId}` }, 400);
      }
      adapters.push(adapter);
    }

    if (!household.people.some((p) => p.id === personId)) {
      return c.json({ error: "Person not found" }, 404);
    }

    if (activeRunId !== null || inAppScheduler.isRunning()) {
      return c.json(
        {
          error: "A run is already in progress. Wait for it to finish before starting another.",
          activeRunId: activeRunId ?? "scheduler",
        },
        409,
      );
    }

    const dryRun = mode !== "execute";
    const dueOnly = body.dueOnly === true;
    const allowExtraFields = body.allowExtraFields === true;
    if (allowExtraFields && (requestedIds.length !== 1 || !candidateId)) {
      return c.json(
        {
          error:
            "allowExtraFields requires targeting a single broker (brokerIds.length === 1) and an explicit candidateId.",
        },
        400,
      );
    }
    const jobId = randomUUID();
    const job: RunJobRecord = {
      jobId,
      personId,
      mode,
      dryRun,
      dueOnly,
      brokerIds: requestedIds,
      status: "running",
      startedAt: new Date().toISOString(),
      completedAt: null,
      totalBrokers: adapters.length,
      completedBrokers: 0,
      currentBroker: null,
      skippedBrokers: [],
      results: [],
      error: null,
    };

    runJobs.set(jobId, job);
    activeRunId = jobId;

    const logger = new JsonlRunLogger(ctx.logPath);
    const effectiveRunSettings = resolveEffectiveSettings(
      savedSettings,
      process.env,
      defaultIdleMinutes,
    );
    const allowPaywallBypass = effectiveRunSettings.allowPaywallBypass;
    const strictNameOnlySearch = effectiveRunSettings.strictNameOnlySearch;

    const { key: runEngineKey, dbPath: runEngineDbPath, loaded: runLoadedHousehold } =
      await ensureEngineDbKey(ctx, household, false);

    // Launch asynchronously so long browser searches return immediately with
    // 202 and the WebUI can poll GET /api/runs/:jobId for live progress.
    const runController = new AbortController();
    activeRunController = runController;
    void (async () => {
      const runDb = new EngineDatabase(runEngineDbPath, runEngineKey);
      const backfillMarker = `${unlockGeneration}:${runEngineDbPath}`;
      if (backfilledEngineDbKey !== backfillMarker) {
        runDb.backfillFromHousehold(runLoadedHousehold);
        backfilledEngineDbKey = backfillMarker;
      }
      try {
        await withBrowserPage(async (page) => {
          await runBrokersForPerson({
            store: ctx.store,
            personId,
            adapters,
            page,
            dryRun,
            dueOnly,
            allowPaywallBypass,
            strictNameOnlySearch,
            allowExtraFields,
            candidateId,
            logger,
            signal: runController.signal,
            serializeSave: withStoreWriteLock,
            throttler: brokerThrottler,
            proofStore: ctx.proofStore,
            captureProofScreenshots: true,
            onProgress: (ev) => {
              if (ev.phase === "starting") {
                job.currentBroker = { brokerId: ev.brokerId, brokerName: ev.brokerName };
              } else if (ev.phase === "skipped") {
                job.skippedBrokers.push(ev.brokerId);
                job.completedBrokers++;
              } else if (ev.phase === "completed") {
                if (ev.result) {
                  job.results.push(ev.result);
                  if (runDb.isOpen()) {
                    try {
                      if (
                        Array.isArray(ev.result.scoredCandidates) &&
                        ev.result.scoredCandidates.length > 0
                      ) {
                        runDb.recordSearchListings(
                          personId,
                          ev.result.broker,
                          ev.result.scoredCandidates,
                          {
                            observedAt: ev.result.timestamp,
                            statusHint: ev.result.status,
                          },
                        );
                      } else if (ev.result.status === "no_match_found") {
                        runDb.recordSearchListings(personId, ev.result.broker, [], {
                          observedAt: ev.result.timestamp,
                          statusHint: ev.result.status,
                        });
                      } else if (ev.result.status === "submitted") {
                        runDb.markBrokerListingsSubmitted(personId, ev.result.broker);
                        runDb.transitionBrokerStage(personId, ev.result.broker, {
                          stage: "awaiting_broker_response",
                          optOutChannel: "web",
                          at: ev.result.timestamp,
                          eventType: "web_opt_out_succeeded",
                          summaryCode: "WEB_OPT_OUT_SUBMITTED",
                        });
                      } else if (ev.result.status === "requires_manual_verification") {
                        runDb.transitionBrokerStage(personId, ev.result.broker, {
                          stage: "manual_blocked",
                          at: ev.result.timestamp,
                          summaryCode: "REQUIRES_MANUAL_VERIFICATION",
                        });
                      }
                    } catch {
                      // Non-fatal: in-memory job & household vault remain intact.
                    }
                  }
                }
                job.completedBrokers++;
              }
            },
          });
        });
        job.status = runController.signal.aborted ? "failed" : "completed";
        if (runController.signal.aborted) {
          job.error = "Run cancelled because the session was locked.";
        }
      } catch (err) {
        job.status = "failed";
        job.error = err instanceof Error ? err.message : String(err);
      } finally {
        runDb.close();
        runEngineKey.fill(0);
        job.currentBroker = null;
        job.completedAt = new Date().toISOString();
        if (activeRunController === runController) {
          activeRunController = null;
        }
        if (activeRunId === jobId) {
          activeRunId = null;
        }
      }
    })();

    return c.json(job, 202);
  });

  // ---------------------------------------------------------------------------
  // Spec 022: Broker Timeline (unlimited listings + events + email ledger) &
  // Durable Job Queue endpoints
  // ---------------------------------------------------------------------------

  const ALLOWED_ENGINE_JOB_TYPES = new Set<EngineJobType>([
    "search_broker",
    "web_opt_out",
    "email_opt_out",
    "email_follow_up",
    "imap_sync",
    "confirm_link",
    "verify_removal",
    "health_probe",
  ]);

  app.get("/api/people/:id/brokers/:brokerId/timeline", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const personId = c.req.param("id");
    const brokerId = c.req.param("brokerId");
    const household = await ctx.store.load();
    const person = household.people.find((p) => p.id === personId);
    if (!person) return c.json({ error: "Person not found" }, 404);

    const listingsLimitParam = Number(c.req.query("listingsLimit") || "200");
    const listingsOffsetParam = Number(c.req.query("listingsOffset") || "0");
    const boundedListingsLimit = Number.isFinite(listingsLimitParam)
      ? Math.max(1, Math.min(1000, Math.trunc(listingsLimitParam)))
      : 200;
    const boundedListingsOffset = Number.isFinite(listingsOffsetParam)
      ? Math.max(0, Math.trunc(listingsOffsetParam))
      : 0;

    const timeline = await withEngineDb(ctx, household, (engineDb) =>
      engineDb.getBrokerTimeline(personId, brokerId, new Date(now()), {
        listingsLimit: boundedListingsLimit,
        listingsOffset: boundedListingsOffset,
      }),
    );
    return c.json(timeline);
  });

  app.get("/api/engine/queue", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const household = await ctx.store.load();
    const personId = c.req.query("personId") || undefined;
    const brokerId = c.req.query("brokerId") || undefined;
    const statusParam = c.req.query("status") || undefined;
    const limitParam = Number(c.req.query("limit") || "100");
    const boundedLimit = Number.isFinite(limitParam)
      ? Math.max(1, Math.min(500, Math.trunc(limitParam)))
      : 100;
    const nowIso = new Date(now()).toISOString();

    const result = await withEngineDb(ctx, household, (engineDb) => ({
      stats: engineDb.getQueueStats(nowIso),
      jobs: engineDb.listJobs({
        ...(personId ? { personId } : {}),
        ...(brokerId ? { brokerId } : {}),
        ...(statusParam === "active" ||
        statusParam === "queued" ||
        statusParam === "running" ||
        statusParam === "awaiting_approval" ||
        statusParam === "completed" ||
        statusParam === "failed" ||
        statusParam === "cancelled"
          ? { status: statusParam }
          : {}),
        limit: boundedLimit,
      }),
    }));
    return c.json(result);
  });

  const SAFE_ENGINE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
  const MAX_ENGINE_JOB_BODY_BYTES = 20_480;
  const MAX_ENGINE_JOB_PAYLOAD_BYTES = 16_384;
  /** Outbound side-effect job types that default to awaiting_approval unless explicitly opted into auto mode (Spec 023). */
  const APPROVAL_GATED_ENGINE_JOB_TYPES = new Set<EngineJobType>([
    "web_opt_out",
    "email_opt_out",
    "email_follow_up",
    "confirm_link",
  ]);

  async function readBoundedJsonObject(
    c: { req: { header: (name: string) => string | undefined; text: () => Promise<string> } },
    maxBytes: number,
    options?: { allowEmpty?: boolean },
  ): Promise<
    | { ok: true; body: Record<string, unknown> }
    | { ok: false; status: 400 | 413; error: string }
  > {
    const contentLengthHeader = Number(c.req.header("content-length") || "0");
    if (Number.isFinite(contentLengthHeader) && contentLengthHeader > maxBytes) {
      return { ok: false, status: 413, error: "Request body exceeds maximum allowed size (20 KiB)." };
    }
    const rawBody = await c.req.text().catch(() => "");
    if (Buffer.byteLength(rawBody, "utf8") > maxBytes) {
      return { ok: false, status: 413, error: "Request body exceeds maximum allowed size (20 KiB)." };
    }
    if (options?.allowEmpty && rawBody.trim().length === 0) {
      return { ok: true, body: {} };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON body." };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Invalid JSON body." };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  }

  app.post("/api/engine/jobs", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    // Enforce hard request-body byte limit BEFORE JSON.parse to prevent memory/CPU DoS (V-222610)
    const bounded = await readBoundedJsonObject(c, MAX_ENGINE_JOB_BODY_BYTES);
    if (!bounded.ok) {
      return c.json({ error: bounded.error }, bounded.status);
    }
    const body = bounded.body;
    const personId = typeof body.personId === "string" ? body.personId.trim() : "";
    const brokerId = typeof body.brokerId === "string" ? body.brokerId.trim() : "";
    const jobType = typeof body.jobType === "string" ? (body.jobType.trim() as EngineJobType) : null;
    if (
      !SAFE_ENGINE_ID_RE.test(personId) ||
      !SAFE_ENGINE_ID_RE.test(brokerId) ||
      !jobType ||
      !ALLOWED_ENGINE_JOB_TYPES.has(jobType)
    ) {
      return c.json({ error: "Valid personId, brokerId, and jobType are required." }, 400);
    }

    const household = await ctx.store.load();
    const person = household.people.find((p) => p.id === personId);
    if (!person) {
      return c.json({ error: "Person not found" }, 404);
    }

    // Server-side approval gate: removal/follow-up/confirm-link jobs ALWAYS default to
    // awaiting_approval unless the caller explicitly opts into autonomous mode (`approvalPolicy: "auto"`).
    const explicitAuto = body.approvalPolicy === "auto";
    const status =
      body.status === "awaiting_approval" ||
      (APPROVAL_GATED_ENGINE_JOB_TYPES.has(jobType) && !explicitAuto)
        ? ("awaiting_approval" as const)
        : ("queued" as const);
    const rawPriority =
      typeof body.priority === "number" && Number.isFinite(body.priority) ? Math.trunc(body.priority) : 0;
    const priority = Math.max(-100, Math.min(100, rawPriority));
    const runAfter = typeof body.runAfter === "string" && body.runAfter.trim() ? body.runAfter.trim() : undefined;
    if (runAfter && Number.isNaN(Date.parse(runAfter))) {
      return c.json({ error: "runAfter must be a valid ISO-8601 timestamp." }, 400);
    }
    const dedupeKey =
      typeof body.dedupeKey === "string" && body.dedupeKey.trim() ? body.dedupeKey.trim() : undefined;
    if (dedupeKey && !SAFE_ENGINE_ID_RE.test(dedupeKey)) {
      return c.json({ error: "Invalid dedupeKey format." }, 400);
    }
    const givenPayload =
      body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
        ? (body.payload as Record<string, unknown>)
        : undefined;
    // A follow-up is for the request as it is now, whatever the caller says.
    const payload =
      jobType === "email_follow_up"
        ? { ...givenPayload, requestVersion: emailRequestVersion(person.brokerRunHistory[brokerId]?.emailRequest) }
        : givenPayload;
    if (payload && Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_ENGINE_JOB_PAYLOAD_BYTES) {
      return c.json({ error: "Job payload exceeds maximum allowed size (16 KiB)." }, 413);
    }

    const result = await withEngineDb(ctx, household, (engineDb) =>
      engineDb.enqueueJob({
        personId,
        brokerId,
        jobType,
        status,
        priority,
        ...(runAfter ? { runAfter } : {}),
        ...(dedupeKey ? { dedupeKey } : {}),
        ...(payload ? { payload } : {}),
      }),
    );
    return c.json(result, 201);
  });

  app.post("/api/engine/jobs/approve-all", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const bounded = await readBoundedJsonObject(c, MAX_ENGINE_JOB_BODY_BYTES, { allowEmpty: true });
    if (!bounded.ok) {
      return c.json({ error: bounded.error }, bounded.status);
    }
    const body = bounded.body;
    const personId = typeof body.personId === "string" && body.personId.trim() ? body.personId.trim() : undefined;
    const household = await ctx.store.load();
    const approved = await withEngineDb(ctx, household, (engineDb) =>
      engineDb.approveAllPendingJobs(personId, new Date(now()).toISOString()),
    );
    return c.json({ approved });
  });

  app.post("/api/engine/jobs/:jobId/cancel", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const household = await ctx.store.load();
    const ok = await withEngineDb(ctx, household, (engineDb) =>
      engineDb.cancelJob(c.req.param("jobId"), new Date(now()).toISOString()),
    );
    if (!ok) return c.json({ error: "Job not found or cannot be cancelled." }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/engine/jobs/:jobId/retry", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const household = await ctx.store.load();
    const ok = await withEngineDb(ctx, household, (engineDb) =>
      engineDb.retryJob(c.req.param("jobId"), new Date(now()).toISOString()),
    );
    if (!ok) return c.json({ error: "Job not found or cannot be retried." }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/engine/jobs/:jobId/approve", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);
    const household = await ctx.store.load();
    const ok = await withEngineDb(ctx, household, (engineDb) =>
      engineDb.approveJob(c.req.param("jobId"), new Date(now()).toISOString()),
    );
    if (!ok) return c.json({ error: "Job not found or not awaiting approval." }, 404);
    return c.json({ ok: true });
  });

  // ── Spec 023: Autonomous Removal Pipeline & SLA Orchestration ──────────
  app.get("/api/people/:id/pipeline/plan", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const personId = c.req.param("id");
    const household = await ctx.store.load();
    const person = household.people.find((p) => p.id === personId);
    if (!person) return c.json({ error: "Person not found" }, 404);

    const effective = resolveEffectiveSettings(household.settings, process.env);
    const mailRuntime = resolveEmailTransportRuntimeConfig(household.settings, process.env);
    const hasLocalCaptchaSolver = Boolean(
      effective.builtinSolverEnabled || effective.turnstileSolverUrl || effective.flaresolverrUrl,
    );
    const adapters = listBrokerAdapters().filter((a) => !isBrokerExcluded(household, a.brokerId));

    const plan = await withEngineDb(ctx, household, (engineDb) => {
      const lifecycles = [...engineDb.listBrokerLifecyclesForPerson(personId, new Date(now())).values()];
      return buildPipelinePlanForPerson(person, adapters, lifecycles, {
        hasLocalCaptchaSolver,
        emailAvailable: mailRuntime.smtpConfigured,
        now: new Date(now()),
      });
    });

    return c.json({
      ...plan,
      smtpConfigured: mailRuntime.smtpConfigured,
      imapConfigured: mailRuntime.imapConfigured,
      hasLocalCaptchaSolver,
    });
  });

  app.post("/api/people/:id/pipeline/run", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const bounded = await readBoundedJsonObject(c, MAX_ENGINE_JOB_BODY_BYTES, { allowEmpty: true });
    if (!bounded.ok) {
      return c.json({ error: bounded.error }, bounded.status);
    }
    const body = bounded.body;
    const mode = body.mode === "autonomous" ? "autonomous" : "review_before_send";
    const approvalPolicy = mode === "autonomous" ? ("auto" as const) : ("require_approval" as const);
    const personId = c.req.param("id");
    const household = await ctx.store.load();
    const person = household.people.find((p) => p.id === personId);
    if (!person) return c.json({ error: "Person not found" }, 404);

    let requestedBrokerIds: string[] | undefined;
    if (Array.isArray(body.brokerIds)) {
      if (body.brokerIds.length > 100) {
        return c.json({ error: "brokerIds cannot exceed 100 items." }, 400);
      }
      requestedBrokerIds = [];
      for (const item of body.brokerIds) {
        if (typeof item !== "string" || !SAFE_ENGINE_ID_RE.test(item.trim())) {
          return c.json({ error: "Invalid brokerId in brokerIds." }, 400);
        }
        requestedBrokerIds.push(item.trim());
      }
    }

    const allAdapters = listBrokerAdapters().filter((a) => !isBrokerExcluded(household, a.brokerId));
    const targetAdapters = requestedBrokerIds
      ? allAdapters.filter((a) => requestedBrokerIds!.includes(a.brokerId))
      : allAdapters.filter(
          (a) =>
            a.searchCapability === "working" ||
            a.searchCapability === "requires_flaresolverr" ||
            a.searchCapability === "requires_turnstile_solver",
        );

    const effective = resolveEffectiveSettings(household.settings, process.env);
    const mailRuntime = resolveEmailTransportRuntimeConfig(household.settings, process.env);
    const hasLocalCaptchaSolver = Boolean(
      effective.builtinSolverEnabled || effective.turnstileSolverUrl || effective.flaresolverrUrl,
    );
    const nowDate = new Date(now());
    const nowIso = nowDate.toISOString();
    const dayBucket = nowIso.slice(0, 10);

    const result = await withEngineDb(ctx, household, (engineDb) => {
      const queuedSearches: Array<{ brokerId: string; jobId: string; deduplicated: boolean }> = [];
      const queuedRemovals: Array<{
        brokerId: string;
        jobId: string;
        channel: string;
        deduplicated: boolean;
      }> = [];

      for (const adapter of targetAdapters) {
        const activeListings = engineDb.listObservedListings(personId, adapter.brokerId, {
          status: "active",
        });
        const topMatch = activeListings
          .filter((l) => l.score >= MATCH_CONFIDENCE_THRESHOLD)
          .sort((a, b) => b.score - a.score)[0];

        if (topMatch) {
          const decision = selectRemovalChannel(adapter, {
            hasLocalCaptchaSolver,
            emailAvailable: mailRuntime.smtpConfigured,
          });
          if (decision.primaryChannel === "web_opt_out" || decision.primaryChannel === "email_opt_out") {
            const enq = engineDb.enqueueJob({
              personId,
              brokerId: adapter.brokerId,
              jobType: decision.primaryChannel,
              status: approvalPolicy === "require_approval" ? "awaiting_approval" : "queued",
              priority: decision.primaryChannel === "web_opt_out" ? 20 : 25,
              runAfter: nowIso,
              dedupeKey: `pipeline:${decision.primaryChannel}:${personId}:${adapter.brokerId}:${dayBucket}`,
              payload: { candidateId: topMatch.candidateId, approvalPolicy },
            });
            queuedRemovals.push({
              brokerId: adapter.brokerId,
              jobId: enq.id,
              channel: decision.primaryChannel,
              deduplicated: enq.deduplicated,
            });
            continue;
          }
        }

        const enq = engineDb.enqueueJob({
          personId,
          brokerId: adapter.brokerId,
          jobType: "search_broker",
          status: "queued",
          priority: 10,
          runAfter: nowIso,
          dedupeKey: `pipeline:search:${personId}:${adapter.brokerId}:${dayBucket}`,
          payload: { autoRoute: true, approvalPolicy },
        });
        queuedSearches.push({
          brokerId: adapter.brokerId,
          jobId: enq.id,
          deduplicated: enq.deduplicated,
        });
      }

      const slaSweep = evaluateSlaAndVerificationJobs(engineDb, household, {
        now: nowDate,
        approvalPolicy,
        imapConfigured: mailRuntime.imapConfigured,
      });

      return {
        mode,
        approvalPolicy,
        queuedSearchesCount: queuedSearches.length,
        queuedRemovalsCount: queuedRemovals.length,
        slaJobsEnqueuedCount: slaSweep.enqueued.length,
        queuedSearches,
        queuedRemovals,
        slaSweep,
      };
    });

    return c.json(result, 202);
  });

  app.post("/api/engine/sla/sweep", async (c) => {
    const ctx = resolveHouseholdContext();
    if (!ctx) return c.json({ error: "Household store is locked or not configured." }, 423);

    const bounded = await readBoundedJsonObject(c, MAX_ENGINE_JOB_BODY_BYTES, { allowEmpty: true });
    if (!bounded.ok) {
      return c.json({ error: bounded.error }, bounded.status);
    }
    const body = bounded.body;
    const approvalPolicy = body.approvalPolicy === "auto" ? ("auto" as const) : ("require_approval" as const);
    const household = await ctx.store.load();
    const mailRuntime = resolveEmailTransportRuntimeConfig(household.settings, process.env);

    const sweep = await withEngineDb(ctx, household, (engineDb) =>
      evaluateSlaAndVerificationJobs(engineDb, household, {
        now: new Date(now()),
        approvalPolicy,
        imapConfigured: mailRuntime.imapConfigured,
      }),
    );

    return c.json(sweep);
  });

  // Static asset serving (the frontend) LAST — explicit /api/* routes must
  // match first so the static wildcard never shadows API endpoints.
  app.use("/*", serveStatic({ root: PUBLIC_DIR }));

  return app;
}

/**
 * Starts the server bound to `hostname` (defaults strictly to 127.0.0.1;
 * set ABROGARE_WEB_HOST=0.0.0.0 inside a container). When `tls.enabled` is
 * true, serves HTTPS via `node:https` with the provided cert/key material.
 * Not called from unit tests except explicit TLS handshake verification.
 */
export function start(
  port = 4173,
  options?: WebServerOptions,
  hostname = DEFAULT_WEB_HOST,
  tls?: TlsMaterial,
): ServerType {
  const enableHsts = options?.enableHsts ?? Boolean(tls?.enabled && tls.source === "custom");
  const tlsEnabled = options?.tlsEnabled ?? Boolean(tls?.enabled);
  let cleanup: (() => void) | undefined;
  const app = buildServer({
    ...options,
    enableBackgroundWorker: options?.enableBackgroundWorker ?? true,
    enableHsts,
    tlsEnabled,
    onRegisterCleanup: (fn) => {
      cleanup = fn;
      options?.onRegisterCleanup?.(fn);
    },
  });
  const server = tls?.enabled
    ? serve({
        fetch: app.fetch,
        port,
        hostname,
        createServer: createHttpsServer,
        serverOptions: {
          key: tls.key,
          cert: tls.cert,
          minVersion: "TLSv1.2",
        },
      })
    : serve({ fetch: app.fetch, port, hostname });
  server.on("close", () => {
    cleanup?.();
  });
  return server;
}
