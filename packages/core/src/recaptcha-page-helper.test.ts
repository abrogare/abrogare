import type { Frame, Page } from "playwright";
import { describe, it, expect, vi } from "vitest";
import {
  detectRecaptchaV2OnPage,
  injectRecaptchaTokenOnPage,
  resolveRecaptchaOnPage,
  solveRecaptchaV2InPage,
} from "./recaptcha-page-helper.js";
import type { RecaptchaOnnxSession } from "./recaptcha-onnx.js";
import type { RecaptchaSolver } from "./recaptcha-solver.js";

function makeFakeLocator(opts: {
  visible?: boolean;
  checked?: string | null;
  onClick?: () => void;
} = {}) {
  return {
    isVisible: vi.fn().mockResolvedValue(opts.visible ?? true),
    getAttribute: vi.fn().mockResolvedValue(opts.checked ?? "false"),
    click: vi.fn().mockImplementation(async () => {
      opts.onClick?.();
    }),
    nth: vi.fn().mockImplementation(() => ({
      click: vi.fn().mockImplementation(async () => {
        opts.onClick?.();
      }),
    })),
  };
}

describe("detectRecaptchaV2OnPage (Spec 012 AC-3)", () => {
  it("extracts sitekey from anchor iframe URL when present", async () => {
    const validKey = "6LeTestSiteKey00000000000000000000000000";
    const fakePage = {
      frames: () => [
        { url: () => `https://www.google.com/recaptcha/api2/anchor?k=${validKey}&hl=en` },
      ],
      evaluate: vi.fn().mockResolvedValue({
        hasHcaptcha: false,
        rawKey: null,
        hasRecaptchaDom: true,
      }),
    } as unknown as Page;

    const result = await detectRecaptchaV2OnPage(fakePage);
    expect(result).toEqual({
      present: true,
      sitekey: validKey,
      hasCheckboxFrame: true,
      hasChallengeFrame: false,
      unsupportedCaptcha: null,
    });
  });

  it("reports unsupported hCaptcha and reCAPTCHA Enterprise without misclassifying as v2 api2", async () => {
    const hcaptchaPage = {
      frames: () => [],
      evaluate: vi.fn().mockResolvedValue({
        hasHcaptcha: true,
        hasEnterpriseDom: false,
        rawKey: null,
        hasRecaptchaDom: false,
      }),
    } as unknown as Page;

    const hResult = await detectRecaptchaV2OnPage(hcaptchaPage);
    expect(hResult.present).toBe(false);
    expect(hResult.unsupportedCaptcha).toBe("hcaptcha");

    const enterprisePage = {
      frames: () => [
        { url: () => "https://www.google.com/recaptcha/enterprise/anchor?k=6LeTestSiteKey00000000000000000000000000" },
      ],
      evaluate: vi.fn().mockResolvedValue({
        hasHcaptcha: false,
        hasEnterpriseDom: true,
        rawKey: null,
        hasRecaptchaDom: false,
      }),
    } as unknown as Page;

    const eResult = await detectRecaptchaV2OnPage(enterprisePage);
    expect(eResult.present).toBe(false);
    expect(eResult.unsupportedCaptcha).toBe("recaptcha-enterprise");
  });
});

describe("injectRecaptchaTokenOnPage (Spec 012 AC-3)", () => {
  it("rejects short tokens before evaluating page scripts", async () => {
    const evalSpy = vi.fn();
    const fakePage = { evaluate: evalSpy } as unknown as Page;
    expect(await injectRecaptchaTokenOnPage(fakePage, "too-short")).toBe(false);
    expect(evalSpy).not.toHaveBeenCalled();
  });
});

describe("solveRecaptchaV2InPage (Spec 012 AC-3 state machine & fail-closed guards)", () => {
  it("returns immediately on one-click checkbox pass without loading ONNX model", async () => {
    let tokenValue = "";
    const anchorFrame = {
      url: () => "https://www.google.com/recaptcha/api2/anchor?k=6LeTestSiteKey00000000000000000000000000",
      locator: () =>
        makeFakeLocator({
          visible: true,
          checked: "false",
          onClick: () => {
            tokenValue = "03AFcWeA7-instant-checkbox-token-value-1234567890";
          },
        }),
    } as unknown as Frame;

    const fakePage = {
      frames: () => [anchorFrame],
      evaluate: vi.fn().mockImplementation(async () => tokenValue),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
    } as unknown as Page;

    const sessionOverride: RecaptchaOnnxSession = {
      modelPath: "/unused.onnx",
      imgSize: 224,
      supportsBatch: true,
      classifyTiles: vi.fn(),
    };

    const res = await solveRecaptchaV2InPage(fakePage, { sessionOverride });
    expect(res.solved).toBe(true);
    expect(res.token).toBe(tokenValue);
    expect(res.challengesAttempted).toBe(0);
    expect(sessionOverride.classifyTiles).not.toHaveBeenCalled();
  });

  it("fails closed immediately on Google automated-query lockout without retrying", async () => {
    const bframe = {
      url: () => "https://www.google.com/recaptcha/api2/bframe?hl=en",
      evaluate: vi.fn().mockResolvedValue({
        strong: "",
        fullText: "",
        visibleError: "Your computer or network may be sending automated queries. Try again later.",
        dynamic: false,
      }),
      locator: vi.fn(),
    } as unknown as Frame;

    const fakePage = {
      frames: () => [bframe],
      evaluate: vi.fn().mockResolvedValue(""),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
    } as unknown as Page;

    const sessionOverride: RecaptchaOnnxSession = {
      modelPath: "/fake.onnx",
      imgSize: 224,
      supportsBatch: true,
      classifyTiles: vi.fn(),
    };

    const res = await solveRecaptchaV2InPage(fakePage, { sessionOverride });
    expect(res.solved).toBe(false);
    expect(res.rateLimited).toBe(true);
    expect(res.reason).toMatch(/rate-limited/i);
    expect(sessionOverride.classifyTiles).not.toHaveBeenCalled();
  });

  it("solves a static 3x3 challenge board using ONNX predictions and clicks Verify", async () => {
    let tokenValue = "";
    const clickedTiles: number[] = [];
    let verifyClicks = 0;

    const fakeTiles = Array.from({ length: 9 }, (_, idx) => ({
      idx,
      src: "https://www.google.com/recaptcha/api2/payload?p=board1",
      selected: false,
      rgb: [0, 0, 0],
    }));

    let evalCount = 0;
    const bframe = {
      url: () => "https://www.google.com/recaptcha/api2/bframe?hl=en",
      evaluate: vi.fn().mockImplementation(async () => {
        evalCount++;
        // Odd calls readChallengeBoardMeta, even calls extractRecaptchaChallengeTiles
        if (evalCount % 2 === 1) {
          return {
            strong: "crosswalks",
            fullText: "Select all images with crosswalks",
            visibleError: "",
            dynamic: false,
          };
        }
        return { rows: 3, cols: 3, tiles: fakeTiles };
      }),
      locator: vi.fn().mockImplementation((sel: string) => {
        if (sel === "#recaptcha-verify-button") {
          return {
            click: vi.fn().mockImplementation(async () => {
              verifyClicks++;
              tokenValue = "03AFcWeA7-solved-grid-token-abcdef1234567890";
            }),
          };
        }
        return {
          nth: (i: number) => ({
            click: vi.fn().mockImplementation(async () => {
              clickedTiles.push(i);
            }),
          }),
        };
      }),
    } as unknown as Frame;

    const fakePage = {
      frames: () => [bframe],
      evaluate: vi.fn().mockImplementation(async () => tokenValue),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
    } as unknown as Page;

    // Class 5 = crosswalk; tiles 1 and 4 strongly match crosswalk
    const crosswalkProbs = Array.from({ length: 14 }, (_, c) => (c === 5 ? 0.92 : 0.006));
    const otherProbs = Array.from({ length: 14 }, (_, c) => (c === 9 ? 0.95 : 0.003));
    const sessionOverride: RecaptchaOnnxSession = {
      modelPath: "/fake.onnx",
      imgSize: 224,
      supportsBatch: true,
      classifyTiles: vi.fn().mockResolvedValue(
        Array.from({ length: 9 }, (_, i) => (i === 1 || i === 4 ? crosswalkProbs : otherProbs)),
      ),
    };

    const res = await solveRecaptchaV2InPage(fakePage, { sessionOverride });
    expect(res.solved).toBe(true);
    expect(res.token).toBe(tokenValue);
    expect(clickedTiles).toEqual([1, 4]);
    expect(verifyClicks).toBe(1);
  });

  it("reloads 4x4 grids up to max4x4Reloads and fails closed when cap is exceeded", async () => {
    let reloads = 0;
    let evalCount = 0;
    const tiles4x4 = Array.from({ length: 16 }, (_, idx) => ({
      idx,
      src: "https://www.google.com/recaptcha/api2/payload?p=4x4",
      selected: false,
      rgb: [0, 0, 0],
    }));

    const bframe = {
      url: () => "https://www.google.com/recaptcha/api2/bframe?hl=en",
      evaluate: vi.fn().mockImplementation(async () => {
        evalCount++;
        if (evalCount % 2 === 1) {
          return { strong: "traffic lights", fullText: "Select all squares with traffic lights", visibleError: "", dynamic: false };
        }
        return { rows: 4, cols: 4, tiles: tiles4x4 };
      }),
      locator: vi.fn().mockReturnValue({
        click: vi.fn().mockImplementation(async () => {
          reloads++;
        }),
      }),
    } as unknown as Frame;

    const fakePage = {
      frames: () => [bframe],
      evaluate: vi.fn().mockResolvedValue(""),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
    } as unknown as Page;

    const sessionOverride: RecaptchaOnnxSession = {
      modelPath: "/fake.onnx",
      imgSize: 224,
      supportsBatch: true,
      classifyTiles: vi.fn(),
    };

    const res = await solveRecaptchaV2InPage(fakePage, {
      sessionOverride,
      max4x4Reloads: 2,
    });
    expect(res.solved).toBe(false);
    expect(reloads).toBe(2);
    expect(res.reason).toMatch(/4×4/);
  });

  it("handles dynamic fade-in 3x3 boards before clicking Verify (Spec 012 AC-3)", async () => {
    let tokenValue = "";
    let passNumber = 0;
    const clickedTiles: number[] = [];
    let verifyClicks = 0;

    const makeBoard = (srcSuffix: string) =>
      Array.from({ length: 9 }, (_, idx) => ({
        idx,
        src: `https://www.google.com/recaptcha/api2/payload?p=${srcSuffix}_${idx}`,
        selected: false,
        rgb: [0, 0, 0],
      }));

    let evalStep = 0;
    const bframe = {
      url: () => "https://www.google.com/recaptcha/api2/bframe?hl=en",
      evaluate: vi.fn().mockImplementation(async () => {
        evalStep++;
        // Call sequence: meta(1) -> board(2) -> allReplaced(3) -> meta(4) -> board(5)
        if (evalStep === 1 || evalStep === 4) {
          return {
            strong: "traffic lights",
            fullText: "Select all images with traffic lights. Click verify once there are none left.",
            visibleError: "",
            dynamic: true,
          };
        }
        if (evalStep === 2) return { rows: 3, cols: 3, tiles: makeBoard("p1") };
        if (evalStep === 3) return true; // fade-in replacement completed
        return { rows: 3, cols: 3, tiles: makeBoard("p2") };
      }),
      locator: vi.fn().mockImplementation((sel: string) => {
        if (sel === "#recaptcha-verify-button") {
          return {
            click: vi.fn().mockImplementation(async () => {
              verifyClicks++;
              tokenValue = "03AFcWeA7-dynamic-fadein-token-1234567890abcdef";
            }),
          };
        }
        return {
          nth: (i: number) => ({
            click: vi.fn().mockImplementation(async () => {
              clickedTiles.push(i);
            }),
          }),
        };
      }),
    } as unknown as Frame;

    const fakePage = {
      frames: () => [bframe],
      evaluate: vi.fn().mockImplementation(async () => tokenValue),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
    } as unknown as Page;

    // Class 13 = traffic light: pass 1 matches tile 2; pass 2 has 0 matches -> Verify!
    const lightProbs = Array.from({ length: 14 }, (_, c) => (c === 13 ? 0.91 : 0.007));
    const otherProbs = Array.from({ length: 14 }, (_, c) => (c === 9 ? 0.94 : 0.004));
    const sessionOverride: RecaptchaOnnxSession = {
      modelPath: "/fake.onnx",
      imgSize: 224,
      supportsBatch: true,
      classifyTiles: vi.fn().mockImplementation(async () => {
        passNumber++;
        if (passNumber === 1) {
          return Array.from({ length: 9 }, (_, i) => (i === 2 ? lightProbs : otherProbs));
        }
        return Array.from({ length: 9 }, () => otherProbs);
      }),
    };

    const res = await solveRecaptchaV2InPage(fakePage, { sessionOverride });
    expect(res.solved).toBe(true);
    expect(res.token).toBe(tokenValue);
    expect(clickedTiles).toEqual([2]);
    expect(verifyClicks).toBe(1);
    expect(passNumber).toBe(2);
  });
});

describe("resolveRecaptchaOnPage (Spec 012 AC-6 unified fail-closed orchestrator)", () => {
  it("returns attempted:false when no reCAPTCHA v2 widget exists", async () => {
    const fakePage = {
      frames: () => [],
      evaluate: vi.fn().mockResolvedValue({ hasHcaptcha: false, rawKey: null, hasRecaptchaDom: false }),
    } as unknown as Page;

    const res = await resolveRecaptchaOnPage(fakePage);
    expect(res).toEqual({ attempted: false, solved: false });
  });

  it("uses external FOSS sidecar first and injects returned token", async () => {
    const sitekey = "6LeTestSiteKey00000000000000000000000000";
    const solvedToken = "03AFcWeA7-sidecar-token-1234567890abcdef";
    const fakePage = {
      url: () => "https://example.com/opt-out",
      frames: () => [{ url: () => `https://www.google.com/recaptcha/api2/anchor?k=${sitekey}` }],
      evaluate: vi
        .fn()
        .mockResolvedValueOnce({ hasHcaptcha: false, rawKey: sitekey, hasRecaptchaDom: true })
        .mockResolvedValueOnce(true), // injectRecaptchaTokenOnPage succeeded
    } as unknown as Page;

    const sidecar: RecaptchaSolver = {
      transport: "recaptcha-sidecar",
      solve: vi.fn().mockResolvedValue({ token: solvedToken, elapsedSeconds: 5.1 }),
    };

    const res = await resolveRecaptchaOnPage(fakePage, {
      solver: sidecar,
      allowLocalInPage: false,
    });
    expect(res).toEqual({
      attempted: true,
      solved: true,
      transport: "recaptcha-sidecar",
      token: solvedToken,
    });
  });

  it("fails closed when all solvers are disabled", async () => {
    const sitekey = "6LeTestSiteKey00000000000000000000000000";
    const fakePage = {
      url: () => "https://example.com/opt-out",
      frames: () => [{ url: () => `https://www.google.com/recaptcha/api2/anchor?k=${sitekey}` }],
      evaluate: vi.fn().mockResolvedValue({ hasHcaptcha: false, rawKey: sitekey, hasRecaptchaDom: true }),
    } as unknown as Page;

    const res = await resolveRecaptchaOnPage(fakePage, { allowLocalInPage: false });
    expect(res.attempted).toBe(true);
    expect(res.solved).toBe(false);
    expect(res.reason).toMatch(/failing closed/i);
  });
});
