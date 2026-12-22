import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BROWSER_USER_AGENT,
  findSystemChromiumExecutable,
  launchStealthBrowserPage,
} from "./browser.js";

describe("findSystemChromiumExecutable (Spec 024 AC-1)", () => {
  it("resolves explicit ABROGARE_BROWSER_EXECUTABLE override first when present on disk (AC-1)", () => {
    const customBin = "C:\\ProgramData\\Abrogare\\custom-chrome.exe";
    const edgeBin = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const found = findSystemChromiumExecutable({
      platform: "win32",
      env: {
        ABROGARE_BROWSER_EXECUTABLE: customBin,
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      },
      existsFn: (p) => p === customBin || p === edgeBin,
    });
    expect(found).toBe(customBin);
  });

  it("falls through invalid override to Windows system Chrome or Edge without ms-playwright (AC-1)", () => {
    const edgeBin = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const found = findSystemChromiumExecutable({
      platform: "win32",
      env: {
        ABROGARE_BROWSER_EXECUTABLE: "C:\\ProgramData\\Abrogare\\missing.exe",
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      },
      existsFn: (p) => p === edgeBin,
    });
    expect(found).toBe(edgeBin);
  });

  it("finds system Chrome/Edge/Chromium binaries on macOS and Linux (AC-1)", () => {
    const macEdge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    expect(
      findSystemChromiumExecutable({
        platform: "darwin",
        env: {},
        existsFn: (p) => p === macEdge,
      }),
    ).toBe(macEdge);

    expect(
      findSystemChromiumExecutable({
        platform: "linux",
        env: {},
        existsFn: (p) => p === "/usr/bin/chromium",
      }),
    ).toBe("/usr/bin/chromium");

    expect(
      findSystemChromiumExecutable({
        platform: "linux",
        env: {},
        existsFn: (p) => p === "/snap/bin/chromium",
      }),
    ).toBe("/snap/bin/chromium");

    expect(
      findSystemChromiumExecutable({
        platform: "linux",
        env: {},
        existsFn: () => false,
      }),
    ).toBeUndefined();
  });
});

describe("launchStealthBrowserPage system fallback (Spec 024 AC-2)", () => {
  function makeFakeBrowser() {
    const page = { goto: vi.fn() };
    const context = {
      addInitScript: vi.fn().mockResolvedValue(undefined),
      newPage: vi.fn().mockResolvedValue(page),
    };
    const browser = {
      newContext: vi.fn().mockResolvedValue(context),
      close: vi.fn().mockResolvedValue(undefined),
    };
    return { browser, context, page };
  }

  it("retries launch with detected system Chromium executable when Playwright binary is missing (AC-2)", async () => {
    const { browser, context } = makeFakeBrowser();
    const edgeBin = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const launchFn = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "browserType.launch: Executable doesn't exist at C:\\ProgramData\\ms-playwright\\chrome-headless-shell.exe",
        ),
      )
      .mockResolvedValueOnce(browser);

    const session = await launchStealthBrowserPage({
      launchFn: launchFn as never,
      findSystemExecutable: () => edgeBin,
      env: {},
    });

    expect(launchFn).toHaveBeenCalledTimes(2);
    expect(launchFn.mock.calls[0]?.[0]).toMatchObject({ headless: true });
    expect(launchFn.mock.calls[1]?.[0]).toMatchObject({
      headless: true,
      executablePath: edgeBin,
    });
    expect(context.newPage).toHaveBeenCalledTimes(1);
    expect(DEFAULT_BROWSER_USER_AGENT).not.toContain("HeadlessChrome");
    await session.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it("fails closed with an actionable message when neither Playwright nor a system browser exists (AC-2)", async () => {
    const launchFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("browserType.launch: Executable doesn't exist"));

    await expect(
      launchStealthBrowserPage({
        launchFn: launchFn as never,
        findSystemExecutable: () => undefined,
        env: {},
      }),
    ).rejects.toThrow(/Install Google Chrome or Microsoft Edge|npx playwright install chromium/i);
    expect(launchFn).toHaveBeenCalledTimes(1);
  });

  it("rethrows non-missing-executable errors without masking them (AC-2)", async () => {
    const launchFn = vi.fn().mockRejectedValueOnce(new Error("EACCES: sandbox denied"));

    await expect(
      launchStealthBrowserPage({
        launchFn: launchFn as never,
        findSystemExecutable: () => "/usr/bin/chromium",
        env: {},
      }),
    ).rejects.toThrow("EACCES: sandbox denied");
    expect(launchFn).toHaveBeenCalledTimes(1);
  });
});
