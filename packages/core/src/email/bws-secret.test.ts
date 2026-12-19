import { describe, expect, it, vi } from "vitest";
import { fetchBwsSecretValue, isValidBwsSecretId, BwsSecretFetchError } from "./bws-secret.js";

describe("fetchBwsSecretValue (Spec 020 AC-3)", () => {
  const VALID_UUID = "11111111-2222-4333-8444-555555555555";

  it("validates strict UUID format and rejects flag/path injection (AC-3)", () => {
    expect(isValidBwsSecretId(VALID_UUID)).toBe(true);
    expect(isValidBwsSecretId("--help")).toBe(false);
    expect(isValidBwsSecretId("not-a-uuid")).toBe(false);
    expect(isValidBwsSecretId(`${VALID_UUID}; whoami`)).toBe(false);
    expect(isValidBwsSecretId("")).toBe(false);
  });

  it("fails closed with bws_token_missing when BWS_ACCESS_TOKEN is unset without invoking bws (AC-3)", async () => {
    const runner = vi.fn();
    await expect(
      fetchBwsSecretValue(VALID_UUID, { env: {}, runExecFile: runner }),
    ).rejects.toMatchObject({
      name: "BwsSecretFetchError",
      code: "bws_token_missing",
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("fails closed with invalid_bws_secret_id on malformed UUID without invoking bws (AC-3)", async () => {
    const runner = vi.fn();
    await expect(
      fetchBwsSecretValue("--all", { env: { BWS_ACCESS_TOKEN: "tok-123" }, runExecFile: runner }),
    ).rejects.toMatchObject({
      name: "BwsSecretFetchError",
      code: "invalid_bws_secret_id",
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("fetches and returns a trimmed non-empty secret value using exact argv (AC-3)", async () => {
    const runner = vi.fn(async () => ({
      stdout: JSON.stringify({ id: VALID_UUID, key: "ABROGARE_MAIL_APP_PASSWORD", value: "app-pw-secret-999" }),
      stderr: "",
    }));

    const value = await fetchBwsSecretValue(VALID_UUID, {
      env: { BWS_ACCESS_TOKEN: "bws-tok-abc" },
      runExecFile: runner,
    });

    expect(value).toBe("app-pw-secret-999");
    expect(runner).toHaveBeenCalledWith(
      "bws",
      ["secret", "get", VALID_UUID, "--output", "json"],
      expect.objectContaining({
        env: expect.objectContaining({ BWS_ACCESS_TOKEN: "bws-tok-abc" }),
      }),
    );
  });

  it("fails closed with bws_fetch_failed without leaking stdout/secret content on CLI or parse failure (AC-3)", async () => {
    const canaryToken = ["synth", "bws", "token", "xyz"].join("-");
    const runnerFail = vi.fn(async () => {
      throw new Error(`Command failed: bws secret get --token ${canaryToken}`);
    });

    try {
      await fetchBwsSecretValue(VALID_UUID, {
        env: { BWS_ACCESS_TOKEN: canaryToken },
        runExecFile: runnerFail,
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(BwsSecretFetchError);
      expect((err as BwsSecretFetchError).code).toBe("bws_fetch_failed");
      expect((err as Error).message).not.toContain(canaryToken);
    }

    const runnerEmpty = vi.fn(async () => ({
      stdout: JSON.stringify({ id: VALID_UUID, value: "   " }),
      stderr: "",
    }));
    await expect(
      fetchBwsSecretValue(VALID_UUID, {
        env: { BWS_ACCESS_TOKEN: "tok-123" },
        runExecFile: runnerEmpty,
      }),
    ).rejects.toMatchObject({
      code: "bws_fetch_failed",
    });
  });
});
