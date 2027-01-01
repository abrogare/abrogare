/**
 * Built-in, locally-run Cloudflare interstitial and Turnstile solver powered
 * by `patchright` (CDP-leak-patched Chromium reusing the pre-installed
 * Playwright browser binary) with automatic on-demand `Xvfb` display lifecycle
 * on headless Linux/Docker hosts.
 *
 * POLICY (see THREAT_MODEL.md "Anti-bot / CAPTCHA policy"):
 * - Runs 100% locally in an isolated, ephemeral, blank browser context with
 *   zero access to household vault data or session cookies.
 * - Never calls any external/paid CAPTCHA-solving API (2Captcha, CapSolver,
 *   Anti-Captcha, NopeCHA, etc.).
 * - Serialized through a single-slot mutex (maxConcurrent = 1) and tears down
 *   both Chromium and any on-demand `Xvfb` display in `finally` so low-RAM
 *   NAS hosts never accumulate idle browser processes or swap pressure.
 * - Fails closed with `BuiltinSolverError` on SSRF/invalid URLs, flat IP/ASN
 *   blocks ("Attention Required!"), or unresolved challenges.
 */

import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync, readdirSync } from "node:fs";
import { homedir, release as osRelease } from "node:os";
import { join } from "node:path";
import type { Page } from "patchright";
import { DEFAULT_BROWSER_USER_AGENT, findSystemChromiumExecutable } from "./browser.js";
import {
  FlareSolverrError,
  getFlareSolverrClientFromEnv,
  type FlareSolverrCookie,
  type FlareSolverrSolution,
} from "./flaresolverr.js";
import {
  TurnstileSolverError,
  getTurnstileSolverClientFromEnv,
  type TurnstileSolveResult,
} from "./turnstile-solver.js";
import {
  RecaptchaSolverError,
  getRecaptchaSolverClientFromEnv,
  type RecaptchaSolveResult,
  type RecaptchaSolver,
} from "./recaptcha-solver.js";
import {
  detectRecaptchaV2OnPage,
  solveRecaptchaV2InPage,
} from "./recaptcha-page-helper.js";
import { readAppEnv } from "./env.js";

export class BuiltinSolverError extends Error {}

export interface BuiltinSolverExecutor {
  solvePage(url: string, maxTimeoutMs: number): Promise<FlareSolverrSolution>;
  solveTurnstile(sitekey: string, siteurl: string, timeoutSeconds: number): Promise<TurnstileSolveResult>;
  solveRecaptcha?(sitekey: string, siteurl: string, timeoutSeconds: number): Promise<RecaptchaSolveResult>;
}

export interface ChallengePageSolver {
  readonly kind: "builtin" | "flaresolverr" | "flaresolverr_with_builtin_fallback";
  readonly transport: "playwright" | "flaresolverr";
  solve(url: string, maxTimeoutMs?: number): Promise<FlareSolverrSolution>;
}

export interface TurnstileChallengeSolver {
  readonly kind: "builtin" | "external" | "external_with_builtin_fallback";
  solve(sitekey: string, siteurl: string, timeoutSeconds?: number): Promise<TurnstileSolveResult>;
}

export interface RecaptchaChallengeSolver extends RecaptchaSolver {
  readonly kind: "builtin" | "external" | "external_with_builtin_fallback";
}

export const DEFAULT_BUILTIN_SOLVER_TIMEOUT_MS = 45_000;

const SITEKEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

let runtimeBuiltinSolverConfig: { enabled?: boolean } | null = null;
let testExecutorOverride: BuiltinSolverExecutor | null = null;
let mutexTail: Promise<void> = Promise.resolve();

/**
 * Sets or clears an in-memory built-in solver override loaded from the
 * unlocked household vault settings (Web UI Settings modal). Cleared on lock.
 */
export function setRuntimeBuiltinSolverConfig(config: { enabled?: boolean } | null): void {
  runtimeBuiltinSolverConfig = config;
}

/** Test-only injection seam so unit tests never spawn real Chromium browsers. */
export function setBuiltinSolverExecutorForTesting(executor: BuiltinSolverExecutor | null): void {
  testExecutorOverride = executor;
}

function parseBooleanFlag(raw: string | undefined): boolean | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no") {
    return false;
  }
  return undefined;
}

/**
 * Determines whether the built-in `patchright` solver is enabled.
 * Enabled out of the box (`true`) unless explicitly disabled in vault settings
 * or via `ABROGARE_BUILTIN_SOLVER=0|false|off` (or legacy `OPTOUTOS_BUILTIN_SOLVER`).
 */
export function isBuiltinSolverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env === process.env && typeof runtimeBuiltinSolverConfig?.enabled === "boolean") {
    return runtimeBuiltinSolverConfig.enabled;
  }
  const fromEnv = parseBooleanFlag(readAppEnv("BUILTIN_SOLVER", env));
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  return true;
}

function safeHostForError(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "<invalid-host>";
  }
}

function isPrivateOrLocalIp(host: string): boolean {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, "");

  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower === "::1" ||
    lower === "::" ||
    lower.startsWith("fe80:") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd")
  ) {
    return true;
  }

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (lower.startsWith("::ffff:")) {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  // Reject single-label hostnames (e.g. Docker internal service names like `flaresolverr`)
  if (!lower.includes(".") && !lower.includes(":")) {
    return true;
  }

  return false;
}

/**
 * Validates that a broker URL handed to the built-in solver is a public HTTPS
 * URL without embedded credentials, preventing SSRF into loopback/LAN/metadata
 * endpoints.
 */
export function validateSolverTargetUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return { ok: false, error: "Solver target URL is empty." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Solver target URL is malformed." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Built-in solver only accepts https:// target URLs." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Built-in solver rejects URLs containing embedded credentials." };
  }
  if (!parsed.hostname || isPrivateOrLocalIp(parsed.hostname)) {
    return { ok: false, error: "Built-in solver rejects local, private, or link-local target hosts." };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Verifies DNS resolution of a validated public hostname does not map to
 * loopback, RFC1918 private, link-local, or cloud-metadata addresses (defense
 * against DNS rebinding / internal-host aliasing).
 */
async function assertPublicDnsResolution(rawUrl: string): Promise<void> {
  const host = new URL(rawUrl).hostname;
  const records = await lookup(host, { all: true }).catch(() => []);
  for (const rec of records) {
    if (isPrivateOrLocalIp(rec.address)) {
      throw new BuiltinSolverError(
        `Built-in solver rejected ${host}: resolved to a non-public IP address.`,
      );
    }
  }
}

/**
 * Monitors passive navigation/redirect events WITHOUT enabling CDP `Fetch.enable`
 * (global request interception via `context.route` breaks Patchright's stealth
 * fingerprint against Cloudflare Managed Challenges). Rejects any navigation
 * that redirects off public HTTPS or resolves to a non-public IP.
 */
function attachPassiveRedirectGuard(page: Page): () => string | null {
  let violation: string | null = null;
  page.on("framenavigated", (frame) => {
    const frameUrl = frame.url();
    if (!frameUrl || /^(?:about:|data:|blob:)/i.test(frameUrl)) return;
    const checked = validateSolverTargetUrl(frameUrl);
    if (!checked.ok) {
      violation = checked.error;
    }
  });
  return () => violation;
}

export interface ChromiumExecutableProbe {
  platform?: NodeJS.Platform;
  existsFn?: (candidatePath: string) => boolean;
}

export interface BuiltinSolverLaunchOptionsInput {
  platform?: NodeJS.Platform;
  executablePath?: string;
  displayEnv?: Record<string, string | undefined>;
  env?: Record<string, string | undefined>;
}

export interface BuiltinSolverLaunchOptions {
  headless: boolean;
  executablePath?: string;
  args?: string[];
  env?: Record<string, string>;
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

/**
 * Builds Patchright launch options for the built-in anti-bot solver.
 *
 * - On Windows and macOS (where Xvfb is unavailable), launches full Chrome/Edge
 *   silently via `--headless=new` with a standard desktop Chrome `--user-agent`
 *   so background searches never pop up visible browser windows or advertise
 *   `HeadlessChrome`. Opt out for visual debugging via `ABROGARE_SOLVER_HEADED=1`.
 * - On Linux (including Docker), keeps headed launch inside Xvfb (`withVirtualDisplay`).
 */
export function buildBuiltinSolverLaunchOptions(
  input: BuiltinSolverLaunchOptionsInput,
): BuiltinSolverLaunchOptions {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const forceHeaded = isTruthyEnvFlag(env.ABROGARE_SOLVER_HEADED);
  const forceHeadlessNew = isTruthyEnvFlag(env.ABROGARE_SOLVER_HEADLESS_NEW);
  const useSilentDesktopHeadless =
    !forceHeaded && (platform === "win32" || platform === "darwin" || forceHeadlessNew);

  const launchOptions: BuiltinSolverLaunchOptions = {
    headless: false,
    executablePath: input.executablePath,
    env: input.displayEnv as Record<string, string> | undefined,
  };

  if (useSilentDesktopHeadless) {
    launchOptions.args = [
      "--headless=new",
      `--user-agent=${DEFAULT_BROWSER_USER_AGENT}`,
    ];
  }

  return launchOptions;
}

/**
 * Locates the pre-installed Playwright Chromium executable so `patchright`
 * reuses it without downloading a second browser binary, falling back to an
 * installed system Chrome/Edge/Brave/Chromium binary on desktop machines that
 * do not have `ms-playwright` downloaded.
 */
export function findPlaywrightChromiumExecutable(
  env: NodeJS.ProcessEnv = process.env,
  probe?: ChromiumExecutableProbe,
): string | undefined {
  const platform = probe?.platform ?? process.platform;
  const existsFn = probe?.existsFn ?? existsSync;

  for (const overrideKey of [
    "ABROGARE_BROWSER_EXECUTABLE",
    "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
  ] as const) {
    const override = env[overrideKey]?.trim();
    if (override && existsFn(override)) return override;
  }

  const candidates: string[] = [];
  if (env.PLAYWRIGHT_BROWSERS_PATH?.trim()) {
    candidates.push(env.PLAYWRIGHT_BROWSERS_PATH.trim());
  }
  candidates.push("/ms-playwright");
  const home = homedir();
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    candidates.push(join(localAppData, "ms-playwright"));
  } else if (platform === "darwin") {
    candidates.push(join(home, "Library", "Caches", "ms-playwright"));
  }
  candidates.push(join(home, ".cache", "ms-playwright"));

  const relExecutables =
    platform === "win32"
      ? [
          ["chrome-win64", "chrome.exe"],
          ["chrome-win", "chrome.exe"],
        ]
      : platform === "darwin"
        ? [
            ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
            ["chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
            ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
          ]
        : [
            ["chrome-linux64", "chrome"],
            ["chrome-linux", "chrome"],
          ];

  for (const base of candidates) {
    if (!existsFn(base)) continue;
    let dirs: string[];
    try {
      dirs = readdirSync(base)
        .filter((entry) => /^chromium-\d+$/.test(entry))
        .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    } catch {
      continue;
    }
    for (const dir of dirs) {
      for (const parts of relExecutables) {
        const full = join(base, dir, ...parts);
        if (existsFn(full)) return full;
      }
    }
  }

  return findSystemChromiumExecutable({ platform, env, existsFn });
}

export interface BuiltinSolverEnvProbe {
  platform?: NodeJS.Platform;
  kernelRelease?: string;
  glibcVersion?: string | undefined;
  chromiumExecutable?: string | undefined;
  xvfbInstalled?: boolean;
}

/**
 * Parses leading `<major>.<minor>` numeric components from a kernel release
 * (e.g. `"3.10.108"`, `"5.15.0-112-generic"`) or glibc version (`"2.39"`).
 */
export function parseMajorMinorVersion(raw: string): { major: number; minor: number } | undefined {
  const match = /^(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

let cachedGlibcVersion: string | null | undefined;

function getLinuxGlibcVersion(): string | undefined {
  if (process.platform !== "linux") return undefined;
  if (cachedGlibcVersion !== undefined) return cachedGlibcVersion ?? undefined;
  try {
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: unknown } }
      | undefined;
    const ver = report?.header?.glibcVersionRuntime;
    cachedGlibcVersion = typeof ver === "string" && ver.trim() ? ver.trim() : null;
  } catch {
    cachedGlibcVersion = null;
  }
  return cachedGlibcVersion ?? undefined;
}

/**
 * Checks whether the current Linux kernel supports `getrandom(2)` (>= 3.17),
 * which glibc >= 2.36 (e.g. Ubuntu 24.04 Noble's glibc 2.39) requires for
 * `arc4random()` inside headed Chromium under Xvfb. On older kernels such as
 * Synology DS916+ (Linux 3.10), headed Chromium aborts at startup with
 * `Fatal glibc error: cannot get entropy for arc4random` (SIGABRT).
 */
function getLinuxKernelCompatibilityError(probe?: BuiltinSolverEnvProbe): string | undefined {
  const platform = probe?.platform ?? process.platform;
  if (platform !== "linux") return undefined;

  const release = probe?.kernelRelease ?? osRelease();
  const kernel = parseMajorMinorVersion(release);
  if (!kernel) return undefined;
  if (kernel.major > 3 || (kernel.major === 3 && kernel.minor >= 17)) {
    return undefined;
  }

  const glibcRaw =
    probe && "glibcVersion" in probe ? probe.glibcVersion : getLinuxGlibcVersion();
  const glibc = glibcRaw ? parseMajorMinorVersion(glibcRaw) : undefined;
  // Pre-2.36 glibc (e.g. Ubuntu 22.04 Jammy glibc 2.35 / Debian Bullseye 2.31)
  // predates glibc's getrandom(2)-only arc4random() implementation.
  if (glibc && (glibc.major < 2 || (glibc.major === 2 && glibc.minor < 36))) {
    return undefined;
  }

  const glibcLabel = glibcRaw ? `glibc ${glibcRaw}` : "glibc >= 2.36";
  return `Linux kernel ${kernel.major}.${kernel.minor} lacks getrandom(2) (requires >= 3.17 for headed Chromium on ${glibcLabel}).`;
}

/**
 * Returns a human-readable diagnostic reason when the local host/container
 * cannot run the built-in solver, or `undefined` when it is ready.
 */
export function getBuiltinSolverUnavailableReason(
  env: NodeJS.ProcessEnv = process.env,
  probe?: BuiltinSolverEnvProbe,
): string | undefined {
  const kernelError = getLinuxKernelCompatibilityError(probe);
  if (kernelError) return kernelError;

  const platform = probe?.platform ?? process.platform;
  const hasChromium =
    probe && "chromiumExecutable" in probe
      ? Boolean(probe.chromiumExecutable)
      : Boolean(findPlaywrightChromiumExecutable(env, { platform }));
  if (!hasChromium) {
    return "No Chromium browser binary found (install Google Chrome or Microsoft Edge, or run `npx playwright install chromium`).";
  }

  if (platform === "linux" && !env.DISPLAY?.trim()) {
    const hasXvfb =
      probe && "xvfbInstalled" in probe
        ? Boolean(probe.xvfbInstalled)
        : existsSync("/usr/bin/Xvfb") ||
          existsSync("/usr/local/bin/Xvfb") ||
          existsSync("/bin/Xvfb");
    if (!hasXvfb) {
      return "Xvfb virtual display not installed.";
    }
  }
  return undefined;
}

/**
 * Checks whether the local host/container appears ready to run the built-in
 * solver (compatible Linux kernel >= 3.17 on glibc >= 2.36, Chromium binary
 * detectable, and on headless Linux either DISPLAY or Xvfb present).
 */
export function isBuiltinSolverAvailable(
  env: NodeJS.ProcessEnv = process.env,
  probe?: BuiltinSolverEnvProbe,
): boolean {
  return getBuiltinSolverUnavailableReason(env, probe) === undefined;
}

/**
 * Runs an async task under an ephemeral on-demand `Xvfb` virtual X display
 * when executing on headless Linux (e.g. Docker container with no `DISPLAY`),
 * terminating `Xvfb` cleanly in `finally`. On Windows, macOS, or Linux with an
 * existing `DISPLAY`, invokes `fn` directly with zero extra processes.
 */
export async function withVirtualDisplay<T>(
  fn: (displayEnv: NodeJS.ProcessEnv) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  if (process.platform !== "linux" || env.DISPLAY?.trim()) {
    return fn(env);
  }

  let displayNum = -1;
  for (let n = 99; n <= 199; n++) {
    if (!existsSync(`/tmp/.X11-unix/X${n}`) && !existsSync(`/tmp/.X${n}-lock`)) {
      displayNum = n;
      break;
    }
  }
  if (displayNum === -1) {
    throw new BuiltinSolverError("No free Xvfb display slot available for built-in solver.");
  }

  const displayStr = `:${displayNum}`;
  const socketPath = `/tmp/.X11-unix/X${displayNum}`;
  const xvfb = spawn(
    "Xvfb",
    [displayStr, "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-noreset"],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  let exitedEarly = false;
  let spawnError: Error | null = null;
  xvfb.once("error", (err) => {
    spawnError = err;
    exitedEarly = true;
  });
  xvfb.once("exit", () => {
    exitedEarly = true;
  });

  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new BuiltinSolverError(
          "Built-in solver requires Xvfb on headless Linux, but Xvfb could not be started.",
          { cause: spawnError },
        );
      }
      if (exitedEarly) {
        throw new BuiltinSolverError("Xvfb virtual display exited unexpectedly before becoming ready.");
      }
      if (existsSync(socketPath)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    if (!existsSync(socketPath)) {
      throw new BuiltinSolverError("Timed out waiting for Xvfb virtual display socket.");
    }

    return await fn({ ...env, DISPLAY: displayStr });
  } finally {
    if (!exitedEarly && xvfb.pid) {
      xvfb.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (!exitedEarly) {
          try {
            xvfb.kill("SIGKILL");
          } catch {
            // already exited
          }
        }
      }, 1500);
      killTimer.unref();
    }
  }
}

/**
 * Challenge interstitial markers that indicate the page has NOT yet cleared
 * Cloudflare / Sentinel verification. Passive Turnstile scripts embedded on a
 * real results page (non-empty non-challenge `<title>` + full body) must NOT
 * be mistaken for a blocking interstitial.
 */
const CHALLENGE_TITLE_PATTERN =
  /^(?:\s*|just a moment\.{0,3}|attention required!?\s*\|\s*cloudflare|checking your browser\.{0,3}|security check|verify you are human|confirm you(?:'|\u2019)re human|access denied)$/i;

const CHALLENGE_BODY_PATTERN =
  /just a moment|attention required!\s*\|\s*cloudflare|sorry, you have been blocked|verify you are human|confirm you(?:'|\u2019)re human|checking your browser|performing security verification|\/sentinel\/s\.js/i;

function extractHtmlTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html.slice(0, 8_000));
  return m?.[1]?.replace(/\s+/g, " ").trim() ?? "";
}

function isUnresolvedChallengePage(title: string, html: string): boolean {
  if (!html) return true;
  const cleanTitle = (title || extractHtmlTitle(html)).trim();
  if (CHALLENGE_TITLE_PATTERN.test(cleanTitle)) {
    // Explicit challenge title always fails; empty title only treated as challenged if body looks like a challenge or small redirect shell.
    if (cleanTitle.length > 0) return true;
    return CHALLENGE_BODY_PATTERN.test(html.slice(0, 12_000)) || /<script[^>]+sentinel/i.test(html.slice(0, 12_000));
  }
  // Real non-challenge title with substantial HTML: only fail on explicit block pages.
  if (html.length > 60_000) {
    return /attention required!\s*\|\s*cloudflare|sorry, you have been blocked|confirm you(?:'|\u2019)re human/i.test(
      html.slice(0, 8_000),
    );
  }
  return CHALLENGE_BODY_PATTERN.test(html.slice(0, 12_000));
}

/**
 * A challenge answers with a 403 or 503. Once it is solved, the page behind it counts as a 200.
 * Any other 403 or 503 is a real failure, so it stays as it is.
 */
export function statusAfterChallenge(
  status: number,
  first: { title: string; html: string },
  last: { title: string; html: string },
): number {
  const isChallenge = ({ title, html }: typeof first) => !title.trim() || isUnresolvedChallengePage(title, html);
  return (status === 403 || status === 503) && isChallenge(first) && !isChallenge(last) ? 200 : status;
}

function runExclusive<T>(task: () => Promise<T>): Promise<T> {
  const previous = mutexTail;
  let release!: () => void;
  mutexTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  return previous.then(async () => {
    try {
      return await task();
    } finally {
      release();
    }
  });
}

export function isCloudflareChallengeFrameUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "challenges.cloudflare.com"
    );
  } catch {
    return false;
  }
}

async function clickCloudflareFrames(page: import("patchright").Page): Promise<void> {
  for (const frame of page.frames()) {
    if (!isCloudflareChallengeFrameUrl(frame.url())) continue;
    try {
      const el = await frame.frameElement();
      const box = await el.boundingBox();
      if (box && box.width > 20 && box.height > 20) {
        await page.mouse.click(box.x + 30, box.y + box.height / 2);
      }
    } catch {
      // Challenge frame may detach during clearance redirect.
    }
  }
}

const defaultPatchrightExecutor: BuiltinSolverExecutor = {
  async solvePage(url: string, maxTimeoutMs: number): Promise<FlareSolverrSolution> {
    const kernelError = getLinuxKernelCompatibilityError();
    if (kernelError) {
      throw new BuiltinSolverError(`Built-in solver unavailable: ${kernelError}`);
    }
    const executablePath = findPlaywrightChromiumExecutable();
    await assertPublicDnsResolution(url);
    const { chromium } = await import("patchright");

    return withVirtualDisplay(async (displayEnv) => {
      const launchOptions = buildBuiltinSolverLaunchOptions({
        executablePath,
        displayEnv,
      });
      const browser = await chromium.launch(launchOptions);

      try {
        // Ephemeral blank context: use a desktop viewport under --headless=new and viewport: null under Xvfb/headed.
        const context = await browser.newContext({
          viewport: launchOptions.args?.includes("--headless=new")
            ? { width: 1280, height: 800 }
            : null,
        });
        const page = await context.newPage();
        const getRedirectViolation = attachPassiveRedirectGuard(page);
        const navTimeout = Math.min(25_000, maxTimeoutMs);
        const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: navTimeout });
        const earlyViolation = getRedirectViolation();
        if (earlyViolation) {
          throw new BuiltinSolverError(`Built-in solver blocked unsafe redirect: ${earlyViolation}`);
        }
        let status = resp?.status() ?? 0;
        let title = await page.title().catch(() => "");
        let html = await page.content().catch(() => "");
        const firstPage = { title, html };

        if (
          status !== 429 &&
          (status === 403 || status === 503 || isUnresolvedChallengePage(title, html))
        ) {
          const deadline = Date.now() + Math.max(8_000, maxTimeoutMs - 5_000);
          let attemptedRecaptcha = false;
          while (Date.now() < deadline) {
            const stillChallenged =
              (status === 403 || status === 503) && !title.trim()
                ? true
                : isUnresolvedChallengePage(title, html);
            if (!stillChallenged) {
              break;
            }
            if (!attemptedRecaptcha) {
              const recaptchaDetection = await detectRecaptchaV2OnPage(
                page as unknown as import("playwright").Page,
              ).catch(() => ({ present: false }));
              if (recaptchaDetection.present) {
                attemptedRecaptcha = true;
                const remainingMs = Math.max(15_000, deadline - Date.now());
                await solveRecaptchaV2InPage(page as unknown as import("playwright").Page, {
                  timeoutMs: remainingMs,
                }).catch(() => {});
              }
            }
            await clickCloudflareFrames(page);
            await page.waitForTimeout(1500);
            try {
              title = await page.title();
              html = await page.content();
              if (title.trim() && !isUnresolvedChallengePage(title, html)) {
                break;
              }
            } catch {
              // Page is mid-navigation after clearance redirect — keep polling.
            }
          }
          status = statusAfterChallenge(status, firstPage, { title, html });
        }

        const finalUrl = page.url();
        const finalViolation = getRedirectViolation();
        if (finalViolation) {
          throw new BuiltinSolverError(`Built-in solver blocked unsafe redirect: ${finalViolation}`);
        }
        const finalChecked = validateSolverTargetUrl(finalUrl);
        if (!finalChecked.ok) {
          throw new BuiltinSolverError(`Built-in solver blocked unsafe final URL: ${finalChecked.error}`);
        }
        await assertPublicDnsResolution(finalChecked.url);

        const rawCookies = await context.cookies();
        const cookies: FlareSolverrCookie[] = rawCookies.map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          expires: c.expires,
          httpOnly: c.httpOnly,
          secure: c.secure,
          sameSite: c.sameSite,
        }));
        const userAgent = await page.evaluate(() => navigator.userAgent);

        return {
          url: page.url(),
          status,
          headers: {},
          response: html,
          cookies,
          userAgent,
        };
      } finally {
        await browser.close();
      }
    });
  },

  async solveTurnstile(
    sitekey: string,
    siteurl: string,
    timeoutSeconds: number,
  ): Promise<TurnstileSolveResult> {
    const kernelError = getLinuxKernelCompatibilityError();
    if (kernelError) {
      throw new BuiltinSolverError(`Built-in Turnstile solver unavailable: ${kernelError}`);
    }
    const executablePath = findPlaywrightChromiumExecutable();
    await assertPublicDnsResolution(siteurl);
    const { chromium } = await import("patchright");
    const timeoutMs = Math.max(10_000, timeoutSeconds * 1000);
    const start = Date.now();

    return withVirtualDisplay(async (displayEnv) => {
      const launchOptions = buildBuiltinSolverLaunchOptions({
        executablePath,
        displayEnv,
      });
      const browser = await chromium.launch(launchOptions);

      try {
        const context = await browser.newContext({
          viewport: launchOptions.args?.includes("--headless=new")
            ? { width: 1280, height: 800 }
            : null,
        });
        const page = await context.newPage();

        // Intercept only the exact target document with a minimal Turnstile widget container,
        // then load Cloudflare's official Turnstile API via Playwright's addScriptTag (Cloudflare
        // dynamically versions turnstile/v0/api.js without static SRI hashes).
        await page.route(siteurl, async (route) => {
          if (route.request().resourceType() === "document") {
            await route.fulfill({
              status: 200,
              contentType: "text/html; charset=utf-8",
              body: `<!doctype html><html><head><meta charset="utf-8"></head><body><form><div class="cf-turnstile" data-sitekey="${sitekey}"></div></form></body></html>`,
            });
          } else {
            await route.continue();
          }
        });

        await page.goto(siteurl, { waitUntil: "domcontentloaded", timeout: Math.min(20_000, timeoutMs) });
        await page.addScriptTag({ url: "https://challenges.cloudflare.com/turnstile/v0/api.js" });

        while (Date.now() - start < timeoutMs) {
          const token = await page.evaluate(() => {
            const input = document.querySelector<HTMLInputElement>(
              'input[name="cf-turnstile-response"]',
            );
            return input?.value && input.value.length > 20 ? input.value : "";
          });
          if (token) {
            return { token, elapsedSeconds: Number(((Date.now() - start) / 1000).toFixed(2)) };
          }
          await clickCloudflareFrames(page);
          await page.waitForTimeout(1000);
        }

        throw new BuiltinSolverError(
          `Built-in Turnstile solver timed out for ${safeHostForError(siteurl)}.`,
        );
      } finally {
        await browser.close();
      }
    });
  },

  async solveRecaptcha(
    sitekey: string,
    siteurl: string,
    timeoutSeconds: number,
  ): Promise<RecaptchaSolveResult> {
    const kernelError = getLinuxKernelCompatibilityError();
    if (kernelError) {
      throw new BuiltinSolverError(`Built-in reCAPTCHA solver unavailable: ${kernelError}`);
    }
    const executablePath = findPlaywrightChromiumExecutable();
    await assertPublicDnsResolution(siteurl);
    const { chromium } = await import("patchright");
    const timeoutMs = Math.max(15_000, timeoutSeconds * 1000);

    return withVirtualDisplay(async (displayEnv) => {
      const launchOptions = buildBuiltinSolverLaunchOptions({
        executablePath,
        displayEnv,
      });
      const browser = await chromium.launch(launchOptions);

      try {
        const context = await browser.newContext({
          viewport: launchOptions.args?.includes("--headless=new")
            ? { width: 1280, height: 800 }
            : null,
          locale: "en-US",
        });
        const page = await context.newPage();

        await page.route(siteurl, async (route) => {
          if (route.request().resourceType() === "document") {
            await route.fulfill({
              status: 200,
              contentType: "text/html; charset=utf-8",
              body: `<!doctype html><html><head><meta charset="utf-8"></head><body><form><div class="g-recaptcha" data-sitekey="${sitekey}"></div></form></body></html>`,
            });
          } else {
            await route.continue();
          }
        });

        await page.goto(siteurl, { waitUntil: "domcontentloaded", timeout: Math.min(20_000, timeoutMs) });
        await page.addScriptTag({ url: "https://www.google.com/recaptcha/api.js?hl=en" });

        const solved = await solveRecaptchaV2InPage(
          page as unknown as import("playwright").Page,
          { timeoutMs },
        );
        if (solved.solved && solved.token) {
          return { token: solved.token, elapsedSeconds: solved.elapsedSeconds };
        }
        throw new BuiltinSolverError(
          solved.reason ??
            `Built-in reCAPTCHA v2 solver failed for ${safeHostForError(siteurl)}.`,
        );
      } finally {
        await browser.close();
      }
    });
  },
};

export class BuiltinBrowserSolver {
  async solve(
    url: string,
    maxTimeoutMs = DEFAULT_BUILTIN_SOLVER_TIMEOUT_MS,
  ): Promise<FlareSolverrSolution> {
    const checked = validateSolverTargetUrl(url);
    if (!checked.ok) {
      throw new BuiltinSolverError(checked.error);
    }
    const targetHost = safeHostForError(checked.url);
    const executor = testExecutorOverride ?? defaultPatchrightExecutor;

    return runExclusive(async () => {
      let solution: FlareSolverrSolution;
      try {
        solution = await executor.solvePage(checked.url, maxTimeoutMs);
      } catch (err) {
        if (err instanceof BuiltinSolverError) throw err;
        throw new BuiltinSolverError(
          `Built-in solver failed while loading ${targetHost}.`,
          { cause: err },
        );
      }

      // Preserve HTTP 429 so adapters trip the rate-limit circuit breaker.
      if (solution.status === 429) {
        return solution;
      }

      if (isUnresolvedChallengePage("", solution.response)) {
        throw new BuiltinSolverError(
          `Built-in solver could not clear anti-bot challenge on ${targetHost} (site may have blocked this IP/ASN).`,
        );
      }

      return solution;
    });
  }

  async solveTurnstile(
    sitekey: string,
    siteurl: string,
    timeoutSeconds = 45,
  ): Promise<TurnstileSolveResult> {
    const cleanKey = sitekey?.trim();
    if (!cleanKey || !SITEKEY_PATTERN.test(cleanKey)) {
      throw new BuiltinSolverError("Invalid Cloudflare Turnstile sitekey.");
    }
    const checked = validateSolverTargetUrl(siteurl);
    if (!checked.ok) {
      throw new BuiltinSolverError(checked.error);
    }
    const targetHost = safeHostForError(checked.url);
    const executor = testExecutorOverride ?? defaultPatchrightExecutor;

    return runExclusive(async () => {
      try {
        const result = await executor.solveTurnstile(cleanKey, checked.url, timeoutSeconds);
        if (!result.token || result.token.length < 10) {
          throw new BuiltinSolverError(
            `Built-in Turnstile solver returned an empty token for ${targetHost}.`,
          );
        }
        return result;
      } catch (err) {
        if (err instanceof BuiltinSolverError) throw err;
        throw new BuiltinSolverError(
          `Built-in Turnstile solver failed for ${targetHost}.`,
          { cause: err },
        );
      }
    });
  }

  async solveRecaptcha(
    sitekey: string,
    siteurl: string,
    timeoutSeconds = 90,
  ): Promise<RecaptchaSolveResult> {
    const cleanKey = sitekey?.trim();
    if (!cleanKey || !SITEKEY_PATTERN.test(cleanKey)) {
      throw new BuiltinSolverError("Invalid reCAPTCHA v2 sitekey.");
    }
    const checked = validateSolverTargetUrl(siteurl);
    if (!checked.ok) {
      throw new BuiltinSolverError(checked.error);
    }
    const targetHost = safeHostForError(checked.url);
    const executor = testExecutorOverride ?? defaultPatchrightExecutor;
    const execRecaptcha = executor.solveRecaptcha ?? defaultPatchrightExecutor.solveRecaptcha!;

    return runExclusive(async () => {
      try {
        const result = await execRecaptcha(cleanKey, checked.url, timeoutSeconds);
        if (!result.token || result.token.length < 20) {
          throw new BuiltinSolverError(
            `Built-in reCAPTCHA v2 solver returned an empty token for ${targetHost}.`,
          );
        }
        return result;
      } catch (err) {
        if (err instanceof BuiltinSolverError) throw err;
        throw new BuiltinSolverError(
          `Built-in reCAPTCHA v2 solver failed for ${targetHost}.`,
          { cause: err },
        );
      }
    });
  }
}

/**
 * Resolves the active Cloudflare/challenge page solver:
 * 1. External FlareSolverr / Byparr if configured (falling back to built-in if enabled and external fails).
 * 2. Built-in `patchright` solver out of the box when enabled.
 * 3. `undefined` when both are unconfigured/disabled (callers fail closed).
 */
export function resolveChallengePageSolver(
  env: NodeJS.ProcessEnv = process.env,
  probe?: BuiltinSolverEnvProbe,
): ChallengePageSolver | undefined {
  const builtinEnabled =
    isBuiltinSolverEnabled(env) && !getLinuxKernelCompatibilityError(probe);
  let external: ReturnType<typeof getFlareSolverrClientFromEnv>;
  if (env === process.env) {
    try {
      external = getFlareSolverrClientFromEnv();
    } catch (err) {
      if (!builtinEnabled) throw err;
      external = undefined;
    }
  }

  if (external && builtinEnabled) {
    const builtin = new BuiltinBrowserSolver();
    return {
      kind: "flaresolverr_with_builtin_fallback",
      transport: "flaresolverr",
      async solve(url: string, maxTimeoutMs?: number) {
        try {
          return maxTimeoutMs !== undefined
            ? await external.solve(url, maxTimeoutMs)
            : await external.solve(url);
        } catch {
          try {
            const builtinTimeout =
              maxTimeoutMs !== undefined
                ? Math.min(maxTimeoutMs, DEFAULT_BUILTIN_SOLVER_TIMEOUT_MS)
                : DEFAULT_BUILTIN_SOLVER_TIMEOUT_MS;
            return await builtin.solve(url, builtinTimeout);
          } catch (builtinErr) {
            const targetHost = safeHostForError(url);
            throw new FlareSolverrError(
              `External FlareSolverr and built-in solver both failed for ${targetHost}.`,
              { cause: builtinErr },
            );
          }
        }
      },
    };
  }

  if (external) {
    return {
      kind: "flaresolverr",
      transport: "flaresolverr",
      solve: (url, maxTimeoutMs) =>
        maxTimeoutMs !== undefined ? external.solve(url, maxTimeoutMs) : external.solve(url),
    };
  }

  if (builtinEnabled) {
    const builtin = new BuiltinBrowserSolver();
    return {
      kind: "builtin",
      transport: "playwright",
      solve: (url, maxTimeoutMs) => builtin.solve(url, maxTimeoutMs),
    };
  }

  return undefined;
}

/**
 * Resolves the active Turnstile token solver:
 * 1. External `TURNSTILE_SOLVER_URL` if configured (falling back to built-in if enabled and external fails).
 * 2. Built-in `patchright` solver out of the box when enabled.
 * 3. `undefined` when both are unconfigured/disabled (callers fail closed).
 */
export function resolveTurnstileSolver(
  env: NodeJS.ProcessEnv = process.env,
  probe?: BuiltinSolverEnvProbe,
): TurnstileChallengeSolver | undefined {
  const builtinEnabled =
    isBuiltinSolverEnabled(env) && !getLinuxKernelCompatibilityError(probe);
  let external: ReturnType<typeof getTurnstileSolverClientFromEnv>;
  if (env === process.env) {
    try {
      external = getTurnstileSolverClientFromEnv();
    } catch (err) {
      if (!builtinEnabled) throw err;
      external = undefined;
    }
  }

  if (external && builtinEnabled) {
    const builtin = new BuiltinBrowserSolver();
    return {
      kind: "external_with_builtin_fallback",
      async solve(sitekey: string, siteurl: string, timeoutSeconds = 45) {
        try {
          return await external.solve(sitekey, siteurl, timeoutSeconds);
        } catch {
          try {
            return await builtin.solveTurnstile(sitekey, siteurl, timeoutSeconds);
          } catch (builtinErr) {
            const targetHost = safeHostForError(siteurl);
            throw new TurnstileSolverError(
              `External Turnstile solver and built-in solver both failed for ${targetHost}.`,
              { cause: builtinErr },
            );
          }
        }
      },
    };
  }

  if (external) {
    return {
      kind: "external",
      solve: (sitekey, siteurl, timeoutSeconds) => external.solve(sitekey, siteurl, timeoutSeconds),
    };
  }

  if (builtinEnabled) {
    const builtin = new BuiltinBrowserSolver();
    return {
      kind: "builtin",
      solve: (sitekey, siteurl, timeoutSeconds) =>
        builtin.solveTurnstile(sitekey, siteurl, timeoutSeconds),
    };
  }

  return undefined;
}

/**
 * Resolves the active reCAPTCHA v2 solver:
 * 1. External self-hosted FOSS sidecar (`ABROGARE_RECAPTCHA_SOLVER_URL`) if configured
 *    (falling back to the built-in local ONNX solver when enabled and external fails).
 * 2. Built-in local `patchright` + `onnxruntime-node` solver out of the box when enabled.
 * 3. `undefined` when both are unconfigured/disabled (callers fail closed).
 */
export function resolveRecaptchaSolver(
  env: NodeJS.ProcessEnv = process.env,
  probe?: BuiltinSolverEnvProbe,
): RecaptchaChallengeSolver | undefined {
  const builtinEnabled =
    isBuiltinSolverEnabled(env) && !getLinuxKernelCompatibilityError(probe);
  // Always fail loudly on invalid or forbidden commercial CAPTCHA solver URLs
  // rather than silently swallowing policy violations.
  const external = getRecaptchaSolverClientFromEnv(env);

  if (external && builtinEnabled) {
    const builtin = new BuiltinBrowserSolver();
    return {
      kind: "external_with_builtin_fallback",
      transport: "recaptcha-sidecar",
      async solve(sitekey: string, siteurl: string, timeoutSeconds = 90) {
        try {
          return await external.solve(sitekey, siteurl, timeoutSeconds);
        } catch {
          try {
            return await builtin.solveRecaptcha(sitekey, siteurl, timeoutSeconds);
          } catch (builtinErr) {
            const targetHost = safeHostForError(siteurl);
            throw new RecaptchaSolverError(
              `External reCAPTCHA sidecar and built-in local ONNX solver both failed for ${targetHost}.`,
              { cause: builtinErr },
            );
          }
        }
      },
    };
  }

  if (external) {
    return {
      kind: "external",
      transport: "recaptcha-sidecar",
      solve: (sitekey, siteurl, timeoutSeconds) => external.solve(sitekey, siteurl, timeoutSeconds),
    };
  }

  if (builtinEnabled) {
    const builtin = new BuiltinBrowserSolver();
    return {
      kind: "builtin",
      transport: "builtin",
      solve: (sitekey, siteurl, timeoutSeconds) =>
        builtin.solveRecaptcha(sitekey, siteurl, timeoutSeconds),
    };
  }

  return undefined;
}
