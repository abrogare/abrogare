import { existsSync } from "node:fs";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { chromium, type Browser, type BrowserContext, type LaunchOptions, type Page } from "playwright";

export const DEFAULT_BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface StealthBrowserSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}

export interface SystemBrowserDiscoveryOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  existsFn?: (candidatePath: string) => boolean;
}

export interface LaunchStealthBrowserOptions {
  launchFn?: (options?: LaunchOptions) => Promise<Browser>;
  findSystemExecutable?: () => string | undefined;
  env?: Record<string, string | undefined>;
}

function getWindowsSystemBrowserCandidates(env: Record<string, string | undefined>): string[] {
  const programFiles = env.PROGRAMFILES ?? env.ProgramFiles;
  const programFilesX86 = env["PROGRAMFILES(X86)"] ?? env["ProgramFiles(x86)"];
  const localAppData = env.LOCALAPPDATA ?? env.LocalAppData;

  const candidates: string[] = [];
  const add = (base: string | undefined, ...parts: string[]) => {
    if (base && base.trim()) {
      candidates.push(win32Path.join(base.trim(), ...parts));
    }
  };

  // Prefer Google Chrome, then stock Microsoft Edge (pre-installed on Windows 11), then Brave.
  add(programFiles, "Google", "Chrome", "Application", "chrome.exe");
  add(programFilesX86, "Google", "Chrome", "Application", "chrome.exe");
  add(localAppData, "Google", "Chrome", "Application", "chrome.exe");
  add(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe");
  add(programFiles, "Microsoft", "Edge", "Application", "msedge.exe");
  add(localAppData, "Microsoft", "Edge", "Application", "msedge.exe");
  add(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe");
  add(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe");

  return candidates;
}

function getMacSystemBrowserCandidates(env: Record<string, string | undefined>): string[] {
  const home = env.HOME;
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  if (home && home.trim()) {
    candidates.push(
      posixPath.join(home.trim(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      posixPath.join(home.trim(), "Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
      posixPath.join(home.trim(), "Applications/Brave Browser.app/Contents/MacOS/Brave Browser"),
      posixPath.join(home.trim(), "Applications/Chromium.app/Contents/MacOS/Chromium"),
    );
  }
  return candidates;
}

function getLinuxSystemBrowserCandidates(): string[] {
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/local/bin/chromium",
    "/usr/bin/brave-browser",
  ];
}

/**
 * Locates an installed Chromium-family browser binary (explicit env override
 * first, then OS-standard Chrome/Edge/Brave/Chromium paths) so desktop installs
 * work out of the box without requiring `npx playwright install`.
 */
export function findSystemChromiumExecutable(
  options: SystemBrowserDiscoveryOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const existsFn = options.existsFn ?? existsSync;

  for (const overrideKey of [
    "ABROGARE_BROWSER_EXECUTABLE",
    "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
  ] as const) {
    const raw = env[overrideKey]?.trim();
    if (raw && existsFn(raw)) {
      return raw;
    }
  }

  let candidates: string[];
  if (platform === "win32") {
    candidates = getWindowsSystemBrowserCandidates(env);
  } else if (platform === "darwin") {
    candidates = getMacSystemBrowserCandidates(env);
  } else {
    candidates = getLinuxSystemBrowserCandidates();
  }

  for (const candidate of candidates) {
    if (existsFn(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function isMissingPlaywrightExecutableError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    /executable doesn['’]?t exist/i.test(message) ||
    /please run the following command to download new browsers/i.test(message) ||
    /failed to launch.*no such file or directory/i.test(message)
  );
}

/**
 * Shared Playwright launcher used by both `apps/web` and `apps/cli` so CLI runs
 * and scheduled cron checks get identical anti-automation hygiene (realistic UA,
 * viewport, locale, `--disable-blink-features=AutomationControlled`, and
 * `navigator.webdriver = undefined`), with automatic fallback to an installed
 * system Chrome/Edge/Brave/Chromium binary when Playwright's browser cache is
 * absent on fresh desktop machines.
 */
export async function launchStealthBrowserPage(
  options: LaunchStealthBrowserOptions = {},
): Promise<StealthBrowserSession> {
  const launchFn = options.launchFn ?? ((opts?: LaunchOptions) => chromium.launch(opts));
  const env = options.env ?? process.env;
  const findSystemExecutable =
    options.findSystemExecutable ?? (() => findSystemChromiumExecutable({ env }));
  const baseLaunchOptions: LaunchOptions = {
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  };

  const explicitOverride =
    env.ABROGARE_BROWSER_EXECUTABLE?.trim() || env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();

  let browser: Browser;
  if (explicitOverride && existsSync(explicitOverride)) {
    browser = await launchFn({
      ...baseLaunchOptions,
      executablePath: explicitOverride,
    });
  } else {
    try {
      browser = await launchFn(baseLaunchOptions);
    } catch (err) {
      if (!isMissingPlaywrightExecutableError(err)) {
        throw err;
      }
      const fallbackExecutable = findSystemExecutable();
      if (!fallbackExecutable) {
        throw new Error(
          "No compatible Chromium browser was found for broker searches. Install Google Chrome or Microsoft Edge, or run `npx playwright install chromium`.",
          { cause: err },
        );
      }
      browser = await launchFn({
        ...baseLaunchOptions,
        executablePath: fallbackExecutable,
      });
    }
  }

  const context = await browser.newContext({
    userAgent: DEFAULT_BROWSER_USER_AGENT,
    viewport: { width: 1366, height: 900 },
    locale: "en-US",
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const page = await context.newPage();

  return {
    browser,
    context,
    page,
    close: async () => {
      await browser.close();
    },
  };
}
