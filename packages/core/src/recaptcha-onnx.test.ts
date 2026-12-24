import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  DEFAULT_RECAPTCHA_MODEL_FILENAME,
  RECAPTCHA_ONNX_CLASSES,
  RecaptchaModelError,
  computeFileSha256,
  ensureRecaptchaModel,
  normalizeClassProbabilities,
  resetRecaptchaOnnxCacheForTesting,
  resolveRecaptchaTargetClasses,
  rgbBytesToNchwFloat32,
  selectMatchingTileIndices,
} from "./recaptcha-onnx.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "abrogare-recaptcha-onnx-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetRecaptchaOnnxCacheForTesting();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveRecaptchaTargetClasses (Spec 012 AC-1)", () => {
  it("maps all 14 standard classes, plurals, and common Google prompt variants", () => {
    expect(RECAPTCHA_ONNX_CLASSES).toHaveLength(14);
    expect(resolveRecaptchaTargetClasses("bicycles")).toEqual([0]);
    expect(resolveRecaptchaTargetClasses("Select all images with bridges")).toEqual([1]);
    expect(resolveRecaptchaTargetClasses("buses")).toEqual([2]);
    expect(resolveRecaptchaTargetClasses("cars")).toEqual([3]);
    expect(resolveRecaptchaTargetClasses("chimneys")).toEqual([4]);
    expect(resolveRecaptchaTargetClasses("crosswalks")).toEqual([5]);
    expect(resolveRecaptchaTargetClasses("pedestrian crossing")).toEqual([5]);
    expect(resolveRecaptchaTargetClasses("a fire hydrant")).toEqual([6]);
    expect(resolveRecaptchaTargetClasses("fire hydrants")).toEqual([6]);
    expect(resolveRecaptchaTargetClasses("motorcycles")).toEqual([7]);
    expect(resolveRecaptchaTargetClasses("mountains or hills")).toEqual([8]);
    expect(resolveRecaptchaTargetClasses("palm trees")).toEqual([10]);
    expect(resolveRecaptchaTargetClasses("stairs")).toEqual([11]);
    expect(resolveRecaptchaTargetClasses("tractors")).toEqual([12]);
    expect(resolveRecaptchaTargetClasses("traffic lights")).toEqual([13]);
    expect(resolveRecaptchaTargetClasses("vehicles")).toEqual([2, 3, 7]);
  });

  it("returns empty array for unknown/unmapped prompts so caller reloads safely", () => {
    expect(resolveRecaptchaTargetClasses("")).toEqual([]);
    expect(resolveRecaptchaTargetClasses("boats")).toEqual([]);
    expect(resolveRecaptchaTargetClasses("parking meters")).toEqual([]);
  });
});

describe("normalizeClassProbabilities & rgbBytesToNchwFloat32 (Spec 012 AC-1)", () => {
  it("preserves already-softmaxed probabilities and softmaxes raw logits cleanly", () => {
    const alreadyProbs = [0.1, 0.7, 0.2];
    const kept = normalizeClassProbabilities(alreadyProbs);
    expect(kept[1]).toBeCloseTo(0.7, 5);

    const logits = [1.0, 5.0, 1.0];
    const sm = normalizeClassProbabilities(logits);
    expect(sm.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 5);
    expect(sm[1]).toBeGreaterThan(0.95);
  });

  it("converts RGB and RGBA buffers into NCHW [0, 1] Float32 tensors", () => {
    // 2x2 image: pixel0=(255,0,0), pixel1=(0,255,0), pixel2=(0,0,255), pixel3=(255,255,255)
    const rgb = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255];
    const nchw = rgbBytesToNchwFloat32(rgb, 2, 3);
    expect(nchw).toHaveLength(12);
    // R channel: [1, 0, 0, 1]
    expect(Array.from(nchw.slice(0, 4))).toEqual([1, 0, 0, 1]);
    // G channel: [0, 1, 0, 1]
    expect(Array.from(nchw.slice(4, 8))).toEqual([0, 1, 0, 1]);
    // B channel: [0, 0, 1, 1]
    expect(Array.from(nchw.slice(8, 12))).toEqual([0, 0, 1, 1]);

    const rgba = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255];
    expect(Array.from(rgbBytesToNchwFloat32(rgba, 2, 4))).toEqual(Array.from(nchw));
  });

  it("rejects short pixel buffers and invalid tile sizes", () => {
    expect(() => rgbBytesToNchwFloat32([1, 2, 3], 2, 3)).toThrow(RecaptchaModelError);
    expect(() => rgbBytesToNchwFloat32([], 0, 3)).toThrow(RecaptchaModelError);
  });
});

describe("selectMatchingTileIndices (Spec 012 AC-1)", () => {
  it("picks tiles matching top-1 >= 0.30 or direct target prob >= 0.38 and ignores null/non-matching tiles", () => {
    const probs = [
      // tile 0: top-1 is class 5 (crosswalk) at 0.35 -> match
      [0.05, 0.05, 0.05, 0.05, 0.05, 0.35, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05],
      // tile 1: already selected (null) -> skip
      null,
      // tile 2: class 9 (other) leads at 0.55, class 5 is 0.40 >= 0.38 -> match
      [0.01, 0, 0, 0, 0, 0.40, 0, 0, 0, 0.55, 0.01, 0.01, 0.01, 0.01],
      // tile 3: class 3 (car) leads at 0.90, class 5 is 0.02 -> no match
      [0.01, 0, 0, 0.90, 0, 0.02, 0, 0, 0, 0.07, 0, 0, 0, 0],
    ];
    expect(selectMatchingTileIndices(probs, [5])).toEqual([0, 2]);
    expect(selectMatchingTileIndices(probs, [])).toEqual([]);
  });
});

describe("ensureRecaptchaModel (Spec 012 AC-2 SHA-256 verification & resolution order)", () => {
  it("uses explicit ABROGARE_RECAPTCHA_MODEL_PATH and verifies optional SHA-256", async () => {
    const dir = makeTempDir();
    const customPath = join(dir, "custom.onnx");
    const payload = Buffer.from("fake-onnx-model-bytes");
    writeFileSync(customPath, payload);
    const sha = createHash("sha256").update(payload).digest("hex");

    expect(await computeFileSha256(customPath)).toBe(sha);

    const resolved = await ensureRecaptchaModel({
      env: {
        ABROGARE_RECAPTCHA_MODEL_PATH: customPath,
        ABROGARE_RECAPTCHA_MODEL_SHA256: sha,
      },
    });
    expect(resolved).toBe(customPath);

    await expect(
      ensureRecaptchaModel({
        env: {
          ABROGARE_RECAPTCHA_MODEL_PATH: customPath,
          ABROGARE_RECAPTCHA_MODEL_SHA256: "0".repeat(64),
        },
      }),
    ).rejects.toThrow(RecaptchaModelError);
  });

  it("fails closed when configured ABROGARE_RECAPTCHA_MODEL_PATH does not exist", async () => {
    const dir = makeTempDir();
    await expect(
      ensureRecaptchaModel({
        env: { ABROGARE_RECAPTCHA_MODEL_PATH: join(dir, "missing.onnx") },
      }),
    ).rejects.toThrow(RecaptchaModelError);
  });

  it("prefers SHA-256-verified container asset over download", async () => {
    const dir = makeTempDir();
    const containerFile = join(dir, DEFAULT_RECAPTCHA_MODEL_FILENAME);
    const payload = Buffer.from("container-baked-model");
    writeFileSync(containerFile, payload);
    const sha = createHash("sha256").update(payload).digest("hex");
    const fetchSpy = vi.fn();

    const resolved = await ensureRecaptchaModel({
      env: {},
      dataDir: join(dir, "data"),
      containerModelPath: containerFile,
      expectedSha256: sha,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(resolved).toBe(containerFile);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("downloads once to dataDir/models when missing, verifies SHA-256, and caches atomically", async () => {
    const dir = makeTempDir();
    const dataDir = join(dir, "data");
    const payload = new Uint8Array(Buffer.from("downloaded-valid-model-payload"));
    const sha = createHash("sha256").update(payload).digest("hex");

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(payload, {
        status: 200,
        headers: { "content-length": String(payload.byteLength) },
      }),
    );

    const path1 = await ensureRecaptchaModel({
      env: {},
      dataDir,
      containerModelPath: join(dir, "absent-container.onnx"),
      expectedSha256: sha,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(existsSync(path1)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second call uses verified cache without hitting network
    const path2 = await ensureRecaptchaModel({
      env: {},
      dataDir,
      containerModelPath: join(dir, "absent-container.onnx"),
      expectedSha256: sha,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(path2).toBe(path1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("deletes corrupted downloads immediately and never writes unverified cache files", async () => {
    const dir = makeTempDir();
    const dataDir = join(dir, "data");
    const badPayload = new Uint8Array(Buffer.from("tampered-model-bytes"));
    const fetchMock = vi.fn().mockResolvedValue(new Response(badPayload, { status: 200 }));

    await expect(
      ensureRecaptchaModel({
        env: {},
        dataDir,
        containerModelPath: join(dir, "absent.onnx"),
        expectedSha256: "f".repeat(64),
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/SHA-256 verification/i);

    expect(existsSync(join(dataDir, "models", DEFAULT_RECAPTCHA_MODEL_FILENAME))).toBe(false);
  });

  it("fails closed when ABROGARE_RECAPTCHA_AUTO_DOWNLOAD=0 and model is absent", async () => {
    const dir = makeTempDir();
    const fetchSpy = vi.fn();

    await expect(
      ensureRecaptchaModel({
        env: { ABROGARE_RECAPTCHA_AUTO_DOWNLOAD: "0" },
        dataDir: join(dir, "data"),
        containerModelPath: join(dir, "absent.onnx"),
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/AUTO_DOWNLOAD is disabled/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
