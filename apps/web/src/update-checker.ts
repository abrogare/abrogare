/**
 * On-demand release update checker for Abrogare (Spec 027).
 *
 * Privacy & security invariants:
 * - ZERO automatic or background phone-home: every function here runs ONLY when
 *   explicitly invoked by a user clicking "Check for Updates".
 * - Strictly restricted to official `github.com/abrogare/abrogare` and
 *   `api.github.com/repos/abrogare/abrogare` HTTPS endpoints (fail-closed URL guard).
 * - Sends zero PII, local file data, installed version, hostnames, vault state,
 *   or machine identifiers (uses a static User-Agent header).
 * - Never auto-downloads or executes unsigned binaries; in Desktop mode, signed
 *   in-app updates are cryptographically verified by Tauri 2's mandatory Ed25519
 *   minisign verifier inside Rust (`tauri-plugin-updater`).
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpInstallMode } from "./mcp-local-config.js";

export const ABROGARE_LATEST_MANIFEST_URL =
  "https://github.com/abrogare/abrogare/releases/latest/download/latest.json";
export const ABROGARE_RELEASES_API_URL =
  "https://api.github.com/repos/abrogare/abrogare/releases/latest";
export const ABROGARE_RELEASES_PAGE_URL =
  "https://github.com/abrogare/abrogare/releases/latest";
export const UPDATE_CHECK_USER_AGENT = "Abrogare";

const UPDATE_FETCH_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 262_144;
const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  normalized: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  canSelfUpdate: boolean;
  installMode: McpInstallMode;
  releaseUrl: string;
  notes: string | null;
  publishedAt: string | null;
  checkedAt: string;
  source: "tauri_updater" | "github_manifest" | "github_releases_api";
  message: string;
}

export interface DesktopUpdaterBridge {
  checkUpdate: () => Promise<{
    currentVersion: string;
    latestVersion: string | null;
    updateAvailable: boolean;
    canSelfUpdate: boolean;
    notes: string | null;
    publishedAt: string | null;
    releaseUrl?: string | null;
    error?: string | null;
  }>;
  installUpdate: () => Promise<{
    status: "installing" | "up_to_date";
    version?: string | null;
    message: string;
  }>;
}

export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split(".") : [];
  const normalized = `${major}.${minor}.${patch}${prerelease.length > 0 ? `-${prerelease.join(".")}` : ""}`;
  return { major, minor, patch, prerelease, normalized };
}

/**
 * Compares two SemVer strings according to SemVer 2.0.0 precedence.
 * Returns -1 if a < b, 0 if equal, 1 if a > b, or null if either is invalid.
 */
export function compareSemver(aRaw: string, bRaw: string): -1 | 0 | 1 | null {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function isUpdateAvailable(currentVersion: string, latestVersion: string): boolean {
  const cmp = compareSemver(currentVersion, latestVersion);
  return cmp === -1;
}

/**
 * Strict fail-closed URL validation ensuring update checks and links ONLY point
 * to official Abrogare GitHub release endpoints over HTTPS.
 */
export function isAllowedAbrogareReleaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "github.com") {
      return (
        parsed.pathname === "/abrogare/abrogare/releases" ||
        parsed.pathname.startsWith("/abrogare/abrogare/releases/")
      );
    }
    if (host === "api.github.com") {
      return (
        parsed.pathname === "/repos/abrogare/abrogare/releases/latest" ||
        parsed.pathname.startsWith("/repos/abrogare/abrogare/releases/")
      );
    }
    return false;
  } catch {
    return false;
  }
}

export function sanitizeReleaseUrl(candidate: string | null | undefined, version?: string | null): string {
  if (typeof candidate === "string" && isAllowedAbrogareReleaseUrl(candidate)) {
    return candidate;
  }
  const parsed = version ? parseSemver(version) : null;
  if (parsed) {
    return `https://github.com/abrogare/abrogare/releases/tag/v${parsed.normalized}`;
  }
  return ABROGARE_RELEASES_PAGE_URL;
}

let cachedInstalledVersion: string | null = null;

export function readInstalledAppVersion(overrideVersion?: string): string {
  if (overrideVersion && parseSemver(overrideVersion)) {
    return parseSemver(overrideVersion)!.normalized;
  }
  if (cachedInstalledVersion) return cachedInstalledVersion;

  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "package.json"),
    resolve(here, "..", "..", "..", "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parseSemver(parsed.version)) {
        cachedInstalledVersion = parseSemver(parsed.version)!.normalized;
        return cachedInstalledVersion;
      }
    } catch {
      // try next candidate
    }
  }
  return "0.1.0";
}

async function readBoundedJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
    throw new Error("Update metadata response exceeded maximum allowed size.");
  }
  return JSON.parse(text) as unknown;
}

function truncateNotes(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.length > 4000 ? `${trimmed.slice(0, 3997)}...` : trimmed;
}

export async function checkForUpdatesOnline(options: {
  currentVersion?: string;
  installMode: McpInstallMode;
  manifestUrl?: string;
  releasesApiUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}): Promise<UpdateCheckResult> {
  const currentVersion = readInstalledAppVersion(options.currentVersion);
  const manifestUrl = options.manifestUrl ?? ABROGARE_LATEST_MANIFEST_URL;
  const releasesApiUrl = options.releasesApiUrl ?? ABROGARE_RELEASES_API_URL;
  if (!isAllowedAbrogareReleaseUrl(manifestUrl) || !isAllowedAbrogareReleaseUrl(releasesApiUrl)) {
    throw new Error("Refusing update check against non-official Abrogare endpoint.");
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  const headers = {
    Accept: "application/json",
    "User-Agent": UPDATE_CHECK_USER_AGENT,
  };

  // 1. Try Tauri's static `latest.json` release manifest first (zero GitHub API rate limit).
  let manifestError: string | undefined;
  try {
    const res = await fetchFn(manifestUrl, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS),
    });
    if (res.ok) {
      const payload = (await readBoundedJson(res)) as {
        version?: unknown;
        notes?: unknown;
        pub_date?: unknown;
      };
      if (typeof payload?.version === "string" && parseSemver(payload.version)) {
        const latestVersion = parseSemver(payload.version)!.normalized;
        const available = isUpdateAvailable(currentVersion, latestVersion);
        return {
          currentVersion,
          latestVersion,
          updateAvailable: available,
          canSelfUpdate: false,
          installMode: options.installMode,
          releaseUrl: sanitizeReleaseUrl(null, latestVersion),
          notes: truncateNotes(payload.notes),
          publishedAt: typeof payload.pub_date === "string" ? payload.pub_date : null,
          checkedAt,
          source: "github_manifest",
          message: available
            ? `Abrogare v${latestVersion} is available (installed: v${currentVersion}).`
            : `Abrogare v${currentVersion} is up to date.`,
        };
      }
      manifestError = "Manifest did not contain a valid SemVer version.";
    } else {
      manifestError = `Manifest HTTP ${res.status}`;
    }
  } catch (err) {
    manifestError = err instanceof Error ? err.message : String(err);
  }

  // 2. Fallback to GitHub Releases API (handles releases published before `latest.json` existed, e.g. v0.1.0).
  const apiRes = await fetchFn(releasesApiUrl, {
    method: "GET",
    headers: {
      ...headers,
      Accept: "application/vnd.github+json",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS),
  });
  if (!apiRes.ok) {
    throw new Error(
      `Could not check GitHub Releases (HTTP ${apiRes.status}${manifestError ? `; manifest: ${manifestError}` : ""}).`,
    );
  }

  const release = (await readBoundedJson(apiRes)) as {
    tag_name?: unknown;
    html_url?: unknown;
    body?: unknown;
    published_at?: unknown;
  };
  if (typeof release?.tag_name !== "string" || !parseSemver(release.tag_name)) {
    throw new Error("GitHub Releases response did not contain a valid SemVer tag.");
  }
  const latestVersion = parseSemver(release.tag_name)!.normalized;
  const available = isUpdateAvailable(currentVersion, latestVersion);
  const releaseUrl = sanitizeReleaseUrl(
    typeof release.html_url === "string" ? release.html_url : null,
    latestVersion,
  );
  return {
    currentVersion,
    latestVersion,
    updateAvailable: available,
    canSelfUpdate: false,
    installMode: options.installMode,
    releaseUrl,
    notes: truncateNotes(release.body),
    publishedAt: typeof release.published_at === "string" ? release.published_at : null,
    checkedAt,
    source: "github_releases_api",
    message: available
      ? `Abrogare v${latestVersion} is available (installed: v${currentVersion}).`
      : `Abrogare v${currentVersion} is up to date.`,
  };
}
