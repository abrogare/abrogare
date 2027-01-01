import type { PeopleStore } from "./store.js";
import {
  HouseholdSettingsSchema,
  type BrokerThrottleSettings,
  type EmailTransportSettings,
  type HouseholdSettings,
  type SchedulerSettings,
  type SyncSettings,
} from "./types.js";
import { DEFAULT_RECHECK_INTERVAL_DAYS } from "../scheduling/scheduler.js";
import { DEFAULT_FLARESOLVERR_TIMEOUT_MS, getFlareSolverrTimeoutFromEnv } from "../flaresolverr.js";
import { isBuiltinSolverEnabled } from "../builtin-solver.js";
import {
  readAllowPaywallBypassFromEnv,
  readStrictNameOnlySearchFromEnv,
} from "../brokers/engine.js";
import { readAppEnv } from "../env.js";
import {
  DEFAULT_BROKER_JITTER_MS,
  DEFAULT_BROKER_MIN_DELAY_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MINUTES,
} from "../brokers/throttler.js";
import {
  DEFAULT_MAX_EMAILS_PER_DAY,
  isValidEmailAddress,
  validateMailHost,
  type EmailAliasStrategy,
  type MailProviderPresetId,
  type SmtpSecurityMode,
} from "../email/aliases.js";
import {
  normalizeSmtpSecurity,
  type ResolvedEmailTransportConfig,
} from "../email/email-service.js";

export type SettingSource = "vault" | "env" | "default";

export interface EffectiveEmailTransportSettings {
  providerPreset: MailProviderPresetId;
  smtpHost: string | null;
  smtpPort: number;
  smtpSecurity: SmtpSecurityMode;
  imapHost: string | null;
  imapPort: number;
  username: string | null;
  fromAddress: string | null;
  hasPassword: boolean;
  hasImapPassword: boolean;
  aliasStrategy: EmailAliasStrategy;
  aliasDomain: string | null;
  aliasPrefix: string;
  maxEmailsPerDay: number;
  confirmLinksAutomatically: boolean;
  smtpConfigured: boolean;
  imapConfigured: boolean;
  source: SettingSource;
}

export const DEFAULT_SCHEDULER_TICK_INTERVAL_MINUTES = 360;

export interface EffectiveBrokerThrottleSettings {
  minDelayMs: number;
  jitterMs: number;
  cooldownMinutes: number;
  source: SettingSource;
}

export interface EffectiveSchedulerSettings {
  enabled: boolean;
  tickIntervalMinutes: number;
  recheckIntervalDays: number;
  syncImapReplies: boolean;
  keepRunningWhenLocked: boolean;
  includeBrokerIds: string[];
  source: SettingSource;
}

export interface EffectiveSyncSettings {
  backend: "none" | "folder" | "webdav" | "s3";
  folderPath: string | null;
  fileName: string;
  webdavUrl: string | null;
  webdavUsername: string | null;
  hasWebdavPassword: boolean;
  s3Endpoint: string | null;
  s3Bucket: string | null;
  s3Region: string;
  s3ObjectKey: string;
  s3AccessKeyId: string | null;
  hasS3SecretAccessKey: boolean;
  deviceId: string | null;
  lastSyncedRevision: number;
  lastSyncedAt: string | null;
  configured: boolean;
  source: SettingSource;
}

export interface EffectiveSettings {
  builtinSolverEnabled: boolean;
  flaresolverrUrl: string | null;
  flaresolverrTimeoutMs: number;
  turnstileSolverUrl: string | null;
  allowPaywallBypass: boolean;
  strictNameOnlySearch: boolean;
  sessionIdleMinutes: number;
  emailTransport: EffectiveEmailTransportSettings;
  brokerThrottle: EffectiveBrokerThrottleSettings;
  scheduler: EffectiveSchedulerSettings;
  sync: EffectiveSyncSettings;
  sources: {
    builtinSolverEnabled: SettingSource;
    flaresolverrUrl: SettingSource;
    flaresolverrTimeoutMs: SettingSource;
    turnstileSolverUrl: SettingSource;
    allowPaywallBypass: SettingSource;
    strictNameOnlySearch: SettingSource;
    sessionIdleMinutes: SettingSource;
    emailTransport: SettingSource;
    brokerThrottle: SettingSource;
    scheduler: SettingSource;
    sync: SettingSource;
  };
}

export interface SyncSettingsPatch {
  backend?: "none" | "folder" | "webdav" | "s3" | null;
  folderPath?: string | null;
  fileName?: string | null;
  webdavUrl?: string | null;
  webdavUsername?: string | null;
  /** Omit or pass undefined to keep existing secret; pass null to clear; pass non-empty string to update. */
  webdavPassword?: string | null;
  s3Endpoint?: string | null;
  s3Bucket?: string | null;
  s3Region?: string | null;
  s3ObjectKey?: string | null;
  s3AccessKeyId?: string | null;
  s3SecretAccessKey?: string | null;
  deviceId?: string | null;
  lastSyncedRevision?: number | null;
  lastSyncedAt?: string | null;
}

export interface SchedulerSettingsPatch {
  enabled?: boolean | null;
  tickIntervalMinutes?: number | null;
  recheckIntervalDays?: number | null;
  syncImapReplies?: boolean | null;
  keepRunningWhenLocked?: boolean | null;
  includeBrokerIds?: string[] | null;
}

export interface BrokerThrottleSettingsPatch {
  minDelayMs?: number | null;
  jitterMs?: number | null;
  cooldownMinutes?: number | null;
}

export interface EmailTransportSettingsPatch {
  providerPreset?: MailProviderPresetId | null;
  smtpHost?: string | null;
  smtpPort?: number | null;
  smtpSecurity?: SmtpSecurityMode | null;
  imapHost?: string | null;
  imapPort?: number | null;
  username?: string | null;
  fromAddress?: string | null;
  /** Omit or pass undefined to keep existing password; pass null to clear; pass non-empty string to update. */
  password?: string | null;
  imapPassword?: string | null;
  aliasStrategy?: EmailAliasStrategy | null;
  aliasDomain?: string | null;
  aliasPrefix?: string | null;
  maxEmailsPerDay?: number | null;
  confirmLinksAutomatically?: boolean | null;
}

export interface HouseholdSettingsPatch {
  builtinSolverEnabled?: boolean | null;
  flaresolverrUrl?: string | null;
  flaresolverrTimeoutMs?: number | null;
  turnstileSolverUrl?: string | null;
  allowPaywallBypass?: boolean | null;
  strictNameOnlySearch?: boolean | null;
  sessionIdleMinutes?: number | null;
  emailTransport?: EmailTransportSettingsPatch | null;
  brokerThrottle?: BrokerThrottleSettingsPatch | null;
  scheduler?: SchedulerSettingsPatch | null;
  sync?: SyncSettingsPatch | null;
}

export type SanitizedEmailTransportSettings = Omit<
  EmailTransportSettings,
  "password" | "imapPassword"
> & {
  hasPassword: boolean;
  hasImapPassword: boolean;
};

export type SanitizedSyncSettings = Omit<
  SyncSettings,
  "webdavPassword" | "s3SecretAccessKey"
> & {
  hasWebdavPassword: boolean;
  hasS3SecretAccessKey: boolean;
};

export type SanitizedHouseholdSettings = Omit<HouseholdSettings, "emailTransport" | "sync"> & {
  emailTransport?: SanitizedEmailTransportSettings;
  sync?: SanitizedSyncSettings;
};

const SINGLE_LABEL_HOST_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const SAFE_ALIAS_PREFIX_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;

function isAllowedLocalOrPrivateHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;

  if (host === "localhost" || host === "::1" || host === "127.0.0.1" || host.startsWith("127.")) {
    return true;
  }

  if (host.startsWith("169.254.") || host.startsWith("fe80:")) {
    return false;
  }

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return false;
  }

  if (host.includes(":")) {
    return host.startsWith("fc") || host.startsWith("fd");
  }

  if (SINGLE_LABEL_HOST_RE.test(host)) return true;
  if (
    host === "host.docker.internal" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan")
  ) {
    return true;
  }

  return false;
}

/**
 * Validates that a solver endpoint URL is strictly self-hosted (loopback,
 * RFC 1918 LAN IP, or Docker Compose internal hostname). Blocks SSRF toward
 * cloud metadata services (169.254.169.254) and enforces the threat-model rule
 * against external third-party solver APIs.
 */
export function validateLocalSolverUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "URL cannot be empty." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Must be a valid http:// or https:// URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http:// and https:// URLs are allowed." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Solver URLs must not contain embedded credentials." };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: "Solver URLs must not include query strings or fragments." };
  }
  if (!isAllowedLocalOrPrivateHost(parsed.hostname)) {
    return {
      ok: false,
      error:
        "Solver URL must point to localhost, a private LAN IP (10.x / 172.16-31.x / 192.168.x), or an internal Docker service name — external third-party hosts and metadata IPs are blocked.",
    };
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  const normalized = `${parsed.protocol}//${parsed.host}${normalizedPath}`;
  return { ok: true, url: normalized };
}

/**
 * Strips mail transport passwords before returning settings to any API/UI
 * caller so secrets stored in the encrypted vault never round-trip back out.
 */
export function sanitizeHouseholdSettingsForClient(
  settings: HouseholdSettings | undefined,
): SanitizedHouseholdSettings {
  if (!settings) return {};
  const { emailTransport, sync, ...rest } = settings;
  const result: SanitizedHouseholdSettings = { ...rest };
  if (emailTransport) {
    const { password, imapPassword, ...safeMail } = emailTransport;
    result.emailTransport = {
      ...safeMail,
      hasPassword: Boolean(password && password.length > 0),
      hasImapPassword: Boolean(imapPassword && imapPassword.length > 0),
    };
  }
  if (sync) {
    const { webdavPassword, s3SecretAccessKey, ...safeSync } = sync;
    result.sync = {
      ...safeSync,
      hasWebdavPassword: Boolean(webdavPassword && webdavPassword.length > 0),
      hasS3SecretAccessKey: Boolean(s3SecretAccessKey && s3SecretAccessKey.length > 0),
    };
  }
  return result;
}

export async function getHouseholdSettings(store: PeopleStore): Promise<HouseholdSettings> {
  const household = await store.load();
  return { ...(household.settings ?? {}) };
}

function mergeEmailTransportPatch(
  existing: EmailTransportSettings | undefined,
  patch: EmailTransportSettingsPatch | null | undefined,
): EmailTransportSettings | undefined {
  if (patch === null) return undefined;
  if (!patch) return existing;

  const next: EmailTransportSettings = { ...(existing ?? {}) };

  if ("providerPreset" in patch) {
    if (!patch.providerPreset) delete next.providerPreset;
    else next.providerPreset = patch.providerPreset;
  }

  if ("smtpHost" in patch) {
    const val = patch.smtpHost;
    if (val === null || val === undefined || val.trim() === "") {
      delete next.smtpHost;
    } else {
      const checked = validateMailHost(val);
      if (!checked.ok) throw new Error(`Invalid SMTP host: ${checked.error}`);
      next.smtpHost = checked.host;
    }
  }

  if ("smtpPort" in patch) {
    if (patch.smtpPort === null || patch.smtpPort === undefined) delete next.smtpPort;
    else next.smtpPort = patch.smtpPort;
  }

  if ("smtpSecurity" in patch) {
    if (!patch.smtpSecurity) delete next.smtpSecurity;
    else next.smtpSecurity = patch.smtpSecurity;
  }

  if ("imapHost" in patch) {
    const val = patch.imapHost;
    if (val === null || val === undefined || val.trim() === "") {
      delete next.imapHost;
    } else {
      const checked = validateMailHost(val);
      if (!checked.ok) throw new Error(`Invalid IMAP host: ${checked.error}`);
      next.imapHost = checked.host;
    }
  }

  if ("imapPort" in patch) {
    if (patch.imapPort === null || patch.imapPort === undefined) delete next.imapPort;
    else next.imapPort = patch.imapPort;
  }

  if ("username" in patch) {
    const val = patch.username;
    if (val === null || val === undefined || val.trim() === "") delete next.username;
    else next.username = val.trim();
  }

  if ("fromAddress" in patch) {
    const val = patch.fromAddress;
    if (val === null || val === undefined || val.trim() === "") {
      delete next.fromAddress;
    } else if (!isValidEmailAddress(val)) {
      throw new Error("Invalid From email address.");
    } else {
      next.fromAddress = val.trim();
    }
  }

  if ("password" in patch) {
    if (patch.password === null) {
      delete next.password;
    } else if (typeof patch.password === "string" && patch.password.length > 0) {
      next.password = patch.password;
    }
    // Empty string / undefined preserves existing vault password.
  }

  if ("imapPassword" in patch) {
    if (patch.imapPassword === null) {
      delete next.imapPassword;
    } else if (typeof patch.imapPassword === "string" && patch.imapPassword.length > 0) {
      next.imapPassword = patch.imapPassword;
    }
  }

  if ("aliasStrategy" in patch) {
    if (!patch.aliasStrategy) delete next.aliasStrategy;
    else next.aliasStrategy = patch.aliasStrategy;
  }

  if ("aliasDomain" in patch) {
    const val = patch.aliasDomain;
    if (val === null || val === undefined || val.trim() === "") {
      delete next.aliasDomain;
    } else {
      const checked = validateMailHost(val);
      if (!checked.ok || !checked.host.includes(".")) {
        throw new Error("Invalid aliasDomain: enter a valid domain name (e.g. privacy.example.com).");
      }
      next.aliasDomain = checked.host;
    }
  }

  if ("aliasPrefix" in patch) {
    const val = patch.aliasPrefix;
    if (val === null || val === undefined || val.trim() === "") {
      delete next.aliasPrefix;
    } else {
      const trimmed = val.trim().toLowerCase();
      if (!SAFE_ALIAS_PREFIX_RE.test(trimmed)) {
        throw new Error("aliasPrefix must start with a letter/digit and use only letters, digits, '.', '_', or '-'.");
      }
      next.aliasPrefix = trimmed;
    }
  }

  if ("maxEmailsPerDay" in patch) {
    if (patch.maxEmailsPerDay === null || patch.maxEmailsPerDay === undefined) {
      delete next.maxEmailsPerDay;
    } else {
      next.maxEmailsPerDay = patch.maxEmailsPerDay;
    }
  }

  if ("confirmLinksAutomatically" in patch) {
    if (patch.confirmLinksAutomatically === null || patch.confirmLinksAutomatically === undefined) {
      delete next.confirmLinksAutomatically;
    } else {
      next.confirmLinksAutomatically = Boolean(patch.confirmLinksAutomatically);
    }
  }

  return Object.keys(next).length > 0 ? next : undefined;
}

export async function updateHouseholdSettings(
  store: PeopleStore,
  patch: HouseholdSettingsPatch,
): Promise<HouseholdSettings> {
  let settings!: HouseholdSettings;
  await store.update((household) => {
    settings = withSettingsPatch(household.settings, patch);
    return { ...household, settings };
  });
  return settings;
}

function withSettingsPatch(
  saved: HouseholdSettings | undefined,
  patch: HouseholdSettingsPatch,
): HouseholdSettings {
  const next: HouseholdSettings = { ...(saved ?? {}) };

  if ("builtinSolverEnabled" in patch) {
    const val = patch.builtinSolverEnabled;
    if (val === null || val === undefined) delete next.builtinSolverEnabled;
    else next.builtinSolverEnabled = val;
  }

  if ("flaresolverrUrl" in patch) {
    const val = patch.flaresolverrUrl;
    if (val === null || val === undefined || val.trim() === "") {
      delete next.flaresolverrUrl;
    } else {
      const checked = validateLocalSolverUrl(val);
      if (!checked.ok) throw new Error(`Invalid FlareSolverr/Byparr URL: ${checked.error}`);
      next.flaresolverrUrl = checked.url;
    }
  }

  if ("turnstileSolverUrl" in patch) {
    const val = patch.turnstileSolverUrl;
    if (val === null || val === undefined || val.trim() === "") {
      delete next.turnstileSolverUrl;
    } else {
      const checked = validateLocalSolverUrl(val);
      if (!checked.ok) throw new Error(`Invalid Turnstile Solver URL: ${checked.error}`);
      next.turnstileSolverUrl = checked.url;
    }
  }

  if ("flaresolverrTimeoutMs" in patch) {
    const val = patch.flaresolverrTimeoutMs;
    if (val === null || val === undefined) delete next.flaresolverrTimeoutMs;
    else next.flaresolverrTimeoutMs = val;
  }

  if ("allowPaywallBypass" in patch) {
    const val = patch.allowPaywallBypass;
    if (val === null || val === undefined) delete next.allowPaywallBypass;
    else next.allowPaywallBypass = val;
  }

  if ("strictNameOnlySearch" in patch) {
    const val = patch.strictNameOnlySearch;
    if (val === null || val === undefined) delete next.strictNameOnlySearch;
    else next.strictNameOnlySearch = val;
  }

  if ("sessionIdleMinutes" in patch) {
    const val = patch.sessionIdleMinutes;
    if (val === null || val === undefined) delete next.sessionIdleMinutes;
    else next.sessionIdleMinutes = val;
  }

  if ("emailTransport" in patch) {
    const merged = mergeEmailTransportPatch(next.emailTransport, patch.emailTransport);
    if (merged) next.emailTransport = merged;
    else delete next.emailTransport;
  }

  if ("brokerThrottle" in patch) {
    const tPatch = patch.brokerThrottle;
    if (tPatch === null) {
      delete next.brokerThrottle;
    } else if (tPatch) {
      const mergedThrottle: BrokerThrottleSettings = { ...(next.brokerThrottle ?? {}) };
      if ("minDelayMs" in tPatch) {
        if (tPatch.minDelayMs === null || tPatch.minDelayMs === undefined) delete mergedThrottle.minDelayMs;
        else mergedThrottle.minDelayMs = tPatch.minDelayMs;
      }
      if ("jitterMs" in tPatch) {
        if (tPatch.jitterMs === null || tPatch.jitterMs === undefined) delete mergedThrottle.jitterMs;
        else mergedThrottle.jitterMs = tPatch.jitterMs;
      }
      if ("cooldownMinutes" in tPatch) {
        if (tPatch.cooldownMinutes === null || tPatch.cooldownMinutes === undefined) {
          delete mergedThrottle.cooldownMinutes;
        } else {
          mergedThrottle.cooldownMinutes = tPatch.cooldownMinutes;
        }
      }
      if (Object.keys(mergedThrottle).length > 0) next.brokerThrottle = mergedThrottle;
      else delete next.brokerThrottle;
    }
  }

  if ("scheduler" in patch) {
    const sPatch = patch.scheduler;
    if (sPatch === null) {
      delete next.scheduler;
    } else if (sPatch) {
      const mergedScheduler: SchedulerSettings = { ...(next.scheduler ?? {}) };
      if ("enabled" in sPatch) {
        if (sPatch.enabled === null || sPatch.enabled === undefined) delete mergedScheduler.enabled;
        else mergedScheduler.enabled = sPatch.enabled;
      }
      if ("tickIntervalMinutes" in sPatch) {
        if (sPatch.tickIntervalMinutes === null || sPatch.tickIntervalMinutes === undefined) {
          delete mergedScheduler.tickIntervalMinutes;
        } else {
          mergedScheduler.tickIntervalMinutes = sPatch.tickIntervalMinutes;
        }
      }
      if ("recheckIntervalDays" in sPatch) {
        if (sPatch.recheckIntervalDays === null || sPatch.recheckIntervalDays === undefined) {
          delete mergedScheduler.recheckIntervalDays;
        } else {
          mergedScheduler.recheckIntervalDays = sPatch.recheckIntervalDays;
        }
      }
      if ("syncImapReplies" in sPatch) {
        if (sPatch.syncImapReplies === null || sPatch.syncImapReplies === undefined) {
          delete mergedScheduler.syncImapReplies;
        } else {
          mergedScheduler.syncImapReplies = sPatch.syncImapReplies;
        }
      }
      if ("keepRunningWhenLocked" in sPatch) {
        if (sPatch.keepRunningWhenLocked === null || sPatch.keepRunningWhenLocked === undefined) {
          delete mergedScheduler.keepRunningWhenLocked;
        } else {
          mergedScheduler.keepRunningWhenLocked = sPatch.keepRunningWhenLocked;
        }
      }
      if ("includeBrokerIds" in sPatch) {
        if (sPatch.includeBrokerIds === null || sPatch.includeBrokerIds === undefined) {
          delete mergedScheduler.includeBrokerIds;
        } else {
          const normalized = Array.from(
            new Set(sPatch.includeBrokerIds.map((id) => id.trim()).filter(Boolean)),
          );
          if (normalized.length > 0) mergedScheduler.includeBrokerIds = normalized;
          else delete mergedScheduler.includeBrokerIds;
        }
      }
      if (Object.keys(mergedScheduler).length > 0) next.scheduler = mergedScheduler;
      else delete next.scheduler;
    }
  }

  if ("sync" in patch) {
    const yPatch = patch.sync;
    if (yPatch === null) {
      delete next.sync;
    } else if (yPatch) {
      const mergedSync: SyncSettings = { ...(next.sync ?? {}) };
      const strKeys = [
        "folderPath",
        "fileName",
        "webdavUrl",
        "webdavUsername",
        "s3Endpoint",
        "s3Bucket",
        "s3Region",
        "s3ObjectKey",
        "s3AccessKeyId",
        "deviceId",
        "lastSyncedAt",
      ] as const;
      if ("backend" in yPatch) {
        if (yPatch.backend === null || yPatch.backend === undefined) delete mergedSync.backend;
        else mergedSync.backend = yPatch.backend;
      }
      for (const key of strKeys) {
        if (key in yPatch) {
          const val = yPatch[key];
          if (val === null || val === undefined || val.trim() === "") delete mergedSync[key];
          else mergedSync[key] = val.trim();
        }
      }
      if ("webdavPassword" in yPatch) {
        if (yPatch.webdavPassword === null) delete mergedSync.webdavPassword;
        else if (typeof yPatch.webdavPassword === "string" && yPatch.webdavPassword.length > 0) {
          mergedSync.webdavPassword = yPatch.webdavPassword;
        }
      }
      if ("s3SecretAccessKey" in yPatch) {
        if (yPatch.s3SecretAccessKey === null) delete mergedSync.s3SecretAccessKey;
        else if (
          typeof yPatch.s3SecretAccessKey === "string" &&
          yPatch.s3SecretAccessKey.length > 0
        ) {
          mergedSync.s3SecretAccessKey = yPatch.s3SecretAccessKey;
        }
      }
      if ("lastSyncedRevision" in yPatch) {
        if (yPatch.lastSyncedRevision === null || yPatch.lastSyncedRevision === undefined) {
          delete mergedSync.lastSyncedRevision;
        } else {
          mergedSync.lastSyncedRevision = yPatch.lastSyncedRevision;
        }
      }
      if (Object.keys(mergedSync).length > 0) next.sync = mergedSync;
      else delete next.sync;
    }
  }

  return HouseholdSettingsSchema.parse(next);
}

function parsePositiveInt(raw: string | undefined, min: number, max: number): number | undefined {
  if (!raw || !/^\d+$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return n >= min && n <= max ? n : undefined;
}

/**
 * Resolves the full internal SMTP/IMAP runtime configuration (including
 * credentials from vault or ABROGARE_SMTP_PASSWORD / ABROGARE_IMAP_PASSWORD,
 * with legacy OPTOUTOS_* fallback).
 * Never serialize this return value to HTTP responses or logs.
 */
export function resolveEmailTransportRuntimeConfig(
  saved: HouseholdSettings | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedEmailTransportConfig {
  const s = saved?.emailTransport;
  const smtpHost = s?.smtpHost?.trim() || readAppEnv("SMTP_HOST", env)?.trim() || undefined;
  const smtpPort = s?.smtpPort ?? parsePositiveInt(readAppEnv("SMTP_PORT", env), 1, 65535) ?? 465;
  const smtpSecurity = normalizeSmtpSecurity(
    s?.smtpSecurity ?? readAppEnv("SMTP_SECURITY", env)?.trim().toLowerCase(),
    smtpPort,
  );
  const imapHost = s?.imapHost?.trim() || readAppEnv("IMAP_HOST", env)?.trim() || undefined;
  const imapPort = s?.imapPort ?? parsePositiveInt(readAppEnv("IMAP_PORT", env), 1, 65535) ?? 993;
  const username = s?.username?.trim() || readAppEnv("MAIL_USER", env)?.trim() || undefined;
  const fromAddress =
    s?.fromAddress?.trim() || readAppEnv("MAIL_FROM", env)?.trim() || (username && isValidEmailAddress(username) ? username : undefined);
  const smtpPassword = s?.password || readAppEnv("SMTP_PASSWORD", env) || undefined;
  const imapPassword = s?.imapPassword || readAppEnv("IMAP_PASSWORD", env) || smtpPassword;

  const rawStrategy = s?.aliasStrategy ?? readAppEnv("MAIL_ALIAS_STRATEGY", env)?.trim();
  const aliasStrategy: EmailAliasStrategy =
    rawStrategy === "plus_subaddress" ||
    rawStrategy === "symbolic_subaddress" ||
    rawStrategy === "domain_prefix" ||
    rawStrategy === "none"
      ? rawStrategy
      : "none";
  const aliasDomain = s?.aliasDomain?.trim() || readAppEnv("MAIL_ALIAS_DOMAIN", env)?.trim() || undefined;
  const aliasPrefix = s?.aliasPrefix?.trim() || readAppEnv("MAIL_ALIAS_PREFIX", env)?.trim() || "optout";
  const maxEmailsPerDay =
    s?.maxEmailsPerDay ??
    parsePositiveInt(readAppEnv("MAIL_MAX_PER_DAY", env), 1, 500) ??
    DEFAULT_MAX_EMAILS_PER_DAY;

  const smtpConfigured = Boolean(smtpHost && username && smtpPassword && fromAddress);
  const imapConfigured = Boolean(imapHost && username && imapPassword);

  return {
    smtpConfigured,
    imapConfigured,
    ...(smtpConfigured && smtpHost && username && smtpPassword
      ? {
          smtp: {
            host: smtpHost,
            port: smtpPort,
            security: smtpSecurity,
            username,
            password: smtpPassword,
          },
        }
      : {}),
    ...(imapConfigured && imapHost && username && imapPassword
      ? {
          imap: {
            host: imapHost,
            port: imapPort,
            username,
            password: imapPassword,
          },
        }
      : {}),
    fromAddress,
    aliasStrategy,
    aliasDomain,
    aliasPrefix,
    maxEmailsPerDay,
  };
}

export function resolveEffectiveSettings(
  saved: HouseholdSettings | undefined,
  env: NodeJS.ProcessEnv = process.env,
  defaultIdleMinutes = 15,
): EffectiveSettings {
  const envFlare = env.FLARESOLVERR_URL?.trim() || null;
  const flaresolverrUrl = saved?.flaresolverrUrl ?? envFlare;
  const flaresolverrUrlSource: SettingSource = saved?.flaresolverrUrl
    ? "vault"
    : envFlare
      ? "env"
      : "default";

  const envTimeoutRaw = env.FLARESOLVERR_TIMEOUT_MS?.trim();
  const flaresolverrTimeoutMs =
    saved?.flaresolverrTimeoutMs ??
    (envTimeoutRaw ? getFlareSolverrTimeoutFromEnv(env) : DEFAULT_FLARESOLVERR_TIMEOUT_MS);
  const flaresolverrTimeoutSource: SettingSource =
    saved?.flaresolverrTimeoutMs !== undefined
      ? "vault"
      : envTimeoutRaw
        ? "env"
        : "default";

  const envTurnstile = env.TURNSTILE_SOLVER_URL?.trim() || null;
  const turnstileSolverUrl = saved?.turnstileSolverUrl ?? envTurnstile;
  const turnstileSolverSource: SettingSource = saved?.turnstileSolverUrl
    ? "vault"
    : envTurnstile
      ? "env"
      : "default";

  const envPaywallRaw = readAppEnv("ALLOW_PAYWALL_BYPASS", env)?.trim();
  const allowPaywallBypass = saved?.allowPaywallBypass ?? readAllowPaywallBypassFromEnv(env);
  const allowPaywallBypassSource: SettingSource =
    saved?.allowPaywallBypass !== undefined
      ? "vault"
      : envPaywallRaw
        ? "env"
        : "default";

  const envStrictNameOnlyRaw = readAppEnv("STRICT_NAME_ONLY_SEARCH", env)?.trim();
  const strictNameOnlySearch =
    saved?.strictNameOnlySearch ?? readStrictNameOnlySearchFromEnv(env);
  const strictNameOnlySearchSource: SettingSource =
    saved?.strictNameOnlySearch !== undefined
      ? "vault"
      : envStrictNameOnlyRaw
        ? "env"
        : "default";

  const envIdleRaw = readAppEnv("SESSION_IDLE_MINUTES", env)?.trim();
  const envIdleParsed =
    envIdleRaw !== undefined && /^\d+$/.test(envIdleRaw) ? Number(envIdleRaw) : undefined;
  const sessionIdleMinutes =
    saved?.sessionIdleMinutes ??
    (envIdleParsed !== undefined && envIdleParsed <= 1440 ? envIdleParsed : defaultIdleMinutes);
  const sessionIdleSource: SettingSource =
    saved?.sessionIdleMinutes !== undefined
      ? "vault"
      : envIdleParsed !== undefined
        ? "env"
        : "default";

  const runtimeMail = resolveEmailTransportRuntimeConfig(saved, env);
  const savedMail = saved?.emailTransport;
  const hasVaultMail = Boolean(savedMail && Object.keys(savedMail).length > 0);
  const hasEnvMail = Boolean(
    readAppEnv("SMTP_HOST", env)?.trim() ||
      readAppEnv("IMAP_HOST", env)?.trim() ||
      readAppEnv("MAIL_USER", env)?.trim() ||
      readAppEnv("SMTP_PASSWORD", env),
  );
  const emailTransportSource: SettingSource = hasVaultMail
    ? "vault"
    : hasEnvMail
      ? "env"
      : "default";

  const emailTransport: EffectiveEmailTransportSettings = {
    providerPreset: savedMail?.providerPreset ?? "custom",
    smtpHost: savedMail?.smtpHost?.trim() || readAppEnv("SMTP_HOST", env)?.trim() || null,
    smtpPort: savedMail?.smtpPort ?? parsePositiveInt(readAppEnv("SMTP_PORT", env), 1, 65535) ?? 465,
    smtpSecurity: normalizeSmtpSecurity(
      savedMail?.smtpSecurity ?? readAppEnv("SMTP_SECURITY", env)?.trim().toLowerCase(),
      savedMail?.smtpPort ?? parsePositiveInt(readAppEnv("SMTP_PORT", env), 1, 65535) ?? 465,
    ),
    imapHost: savedMail?.imapHost?.trim() || readAppEnv("IMAP_HOST", env)?.trim() || null,
    imapPort: savedMail?.imapPort ?? parsePositiveInt(readAppEnv("IMAP_PORT", env), 1, 65535) ?? 993,
    username: savedMail?.username?.trim() || readAppEnv("MAIL_USER", env)?.trim() || null,
    fromAddress: runtimeMail.fromAddress ?? null,
    hasPassword: Boolean(savedMail?.password || readAppEnv("SMTP_PASSWORD", env)),
    hasImapPassword: Boolean(savedMail?.imapPassword || readAppEnv("IMAP_PASSWORD", env)),
    aliasStrategy: runtimeMail.aliasStrategy,
    aliasDomain: runtimeMail.aliasDomain ?? null,
    aliasPrefix: runtimeMail.aliasPrefix ?? "optout",
    maxEmailsPerDay: runtimeMail.maxEmailsPerDay,
    confirmLinksAutomatically: Boolean(savedMail?.confirmLinksAutomatically),
    smtpConfigured: runtimeMail.smtpConfigured,
    imapConfigured: runtimeMail.imapConfigured,
    source: emailTransportSource,
  };

  const savedThrottle = saved?.brokerThrottle;
  const envMinDelay = parsePositiveInt(readAppEnv("BROKER_MIN_DELAY_MS", env), 0, 120_000);
  const envJitter = parsePositiveInt(readAppEnv("BROKER_JITTER_MS", env), 0, 60_000);
  const envCooldown = parsePositiveInt(readAppEnv("BROKER_COOLDOWN_MINUTES", env), 0, 240);
  const hasVaultThrottle = Boolean(savedThrottle && Object.keys(savedThrottle).length > 0);
  const hasEnvThrottle =
    envMinDelay !== undefined || envJitter !== undefined || envCooldown !== undefined;
  const brokerThrottleSource: SettingSource = hasVaultThrottle
    ? "vault"
    : hasEnvThrottle
      ? "env"
      : "default";

  const brokerThrottle: EffectiveBrokerThrottleSettings = {
    minDelayMs: savedThrottle?.minDelayMs ?? envMinDelay ?? DEFAULT_BROKER_MIN_DELAY_MS,
    jitterMs: savedThrottle?.jitterMs ?? envJitter ?? DEFAULT_BROKER_JITTER_MS,
    cooldownMinutes:
      savedThrottle?.cooldownMinutes ?? envCooldown ?? DEFAULT_RATE_LIMIT_COOLDOWN_MINUTES,
    source: brokerThrottleSource,
  };

  const envBuiltinRaw = readAppEnv("BUILTIN_SOLVER", env)?.trim();
  const builtinSolverEnabled =
    saved?.builtinSolverEnabled ?? isBuiltinSolverEnabled(env);
  const builtinSolverEnabledSource: SettingSource =
    saved?.builtinSolverEnabled !== undefined
      ? "vault"
      : envBuiltinRaw
        ? "env"
        : "default";

  const savedScheduler = saved?.scheduler;
  const envSchedEnabledRaw = readAppEnv("SCHEDULER_ENABLED", env)?.trim().toLowerCase();
  const envSchedEnabled =
    envSchedEnabledRaw === "true" || envSchedEnabledRaw === "1"
      ? true
      : envSchedEnabledRaw === "false" || envSchedEnabledRaw === "0"
        ? false
        : undefined;
  const envSchedTick = parsePositiveInt(readAppEnv("SCHEDULER_TICK_MINUTES", env), 15, 10_080);
  const envSchedRecheck = parsePositiveInt(readAppEnv("SCHEDULER_RECHECK_DAYS", env), 7, 365);
  const hasVaultScheduler = Boolean(savedScheduler && Object.keys(savedScheduler).length > 0);
  const hasEnvScheduler =
    envSchedEnabled !== undefined || envSchedTick !== undefined || envSchedRecheck !== undefined;
  const schedulerSource: SettingSource = hasVaultScheduler
    ? "vault"
    : hasEnvScheduler
      ? "env"
      : "default";

  const scheduler: EffectiveSchedulerSettings = {
    enabled: savedScheduler?.enabled ?? envSchedEnabled ?? false,
    tickIntervalMinutes:
      savedScheduler?.tickIntervalMinutes ??
      envSchedTick ??
      DEFAULT_SCHEDULER_TICK_INTERVAL_MINUTES,
    recheckIntervalDays:
      savedScheduler?.recheckIntervalDays ?? envSchedRecheck ?? DEFAULT_RECHECK_INTERVAL_DAYS,
    syncImapReplies: savedScheduler?.syncImapReplies ?? true,
    keepRunningWhenLocked: savedScheduler?.keepRunningWhenLocked ?? true,
    includeBrokerIds: savedScheduler?.includeBrokerIds ?? [],
    source: schedulerSource,
  };

  const savedSync = saved?.sync;
  const syncBackend = savedSync?.backend ?? "none";
  const syncConfigured =
    (syncBackend === "folder" && Boolean(savedSync?.folderPath?.trim())) ||
    (syncBackend === "webdav" && Boolean(savedSync?.webdavUrl?.trim())) ||
    (syncBackend === "s3" &&
      Boolean(
        savedSync?.s3Endpoint?.trim() &&
          savedSync?.s3Bucket?.trim() &&
          savedSync?.s3AccessKeyId?.trim() &&
          savedSync?.s3SecretAccessKey,
      ));
  const syncSource: SettingSource =
    savedSync && Object.keys(savedSync).length > 0 ? "vault" : "default";
  const sync: EffectiveSyncSettings = {
    backend: syncBackend,
    folderPath: savedSync?.folderPath?.trim() || null,
    fileName: savedSync?.fileName?.trim() || "abrogare-vault.sync.enc.json",
    webdavUrl: savedSync?.webdavUrl?.trim() || null,
    webdavUsername: savedSync?.webdavUsername?.trim() || null,
    hasWebdavPassword: Boolean(savedSync?.webdavPassword),
    s3Endpoint: savedSync?.s3Endpoint?.trim() || null,
    s3Bucket: savedSync?.s3Bucket?.trim() || null,
    s3Region: savedSync?.s3Region?.trim() || "us-east-1",
    s3ObjectKey: savedSync?.s3ObjectKey?.trim() || "abrogare-vault.sync.enc.json",
    s3AccessKeyId: savedSync?.s3AccessKeyId?.trim() || null,
    hasS3SecretAccessKey: Boolean(savedSync?.s3SecretAccessKey),
    deviceId: savedSync?.deviceId?.trim() || null,
    lastSyncedRevision: savedSync?.lastSyncedRevision ?? 0,
    lastSyncedAt: savedSync?.lastSyncedAt ?? null,
    configured: syncConfigured,
    source: syncSource,
  };

  return {
    builtinSolverEnabled,
    flaresolverrUrl,
    flaresolverrTimeoutMs,
    turnstileSolverUrl,
    allowPaywallBypass,
    strictNameOnlySearch,
    sessionIdleMinutes,
    emailTransport,
    brokerThrottle,
    scheduler,
    sync,
    sources: {
      builtinSolverEnabled: builtinSolverEnabledSource,
      flaresolverrUrl: flaresolverrUrlSource,
      flaresolverrTimeoutMs: flaresolverrTimeoutSource,
      turnstileSolverUrl: turnstileSolverSource,
      allowPaywallBypass: allowPaywallBypassSource,
      strictNameOnlySearch: strictNameOnlySearchSource,
      sessionIdleMinutes: sessionIdleSource,
      emailTransport: emailTransportSource,
      brokerThrottle: brokerThrottleSource,
      scheduler: schedulerSource,
      sync: syncSource,
    },
  };
}
