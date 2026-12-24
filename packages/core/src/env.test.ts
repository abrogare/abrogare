import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readAppEnv, resolveDefaultDataDir } from "./env.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("readAppEnv & resolveDefaultDataDir (Spec 010 AC-1, AC-2, AC-5)", () => {
  it("AC-1: workspace manifests use @abrogare/* names and expose abrogare-* + legacy optoutos-* bins", () => {
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      name: string;
      homepage?: string;
    };
    const corePkg = JSON.parse(readFileSync(join(REPO_ROOT, "packages/core/package.json"), "utf8")) as {
      name: string;
    };
    const webPkg = JSON.parse(readFileSync(join(REPO_ROOT, "apps/web/package.json"), "utf8")) as {
      name: string;
      bin: Record<string, string>;
      dependencies: Record<string, string>;
    };
    expect(rootPkg.name).toBe("@abrogare/monorepo");
    expect(rootPkg.homepage).toBeUndefined();
    expect(corePkg.name).toBe("@abrogare/core");
    expect(webPkg.name).toBe("@abrogare/web");
    expect(webPkg.dependencies["@abrogare/core"]).toBe("*");
    expect(webPkg.bin["abrogare-web"]).toBe("./dist/cli.js");
    expect(webPkg.bin["abrogare-mcp"]).toBe("./dist/mcp-cli.js");
    expect(webPkg.bin["optoutos-web"]).toBe("./dist/cli.js");
    expect(webPkg.bin["optoutos-mcp"]).toBe("./dist/mcp-cli.js");
  });

  it("AC-5: container and canonical metadata reference abrogare/abrogare with zero dead website links", () => {
    const dockerfile = readFileSync(join(REPO_ROOT, "Dockerfile"), "utf8");
    const compose = readFileSync(join(REPO_ROOT, "compose.yml"), "utf8");
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    expect(dockerfile).toContain('org.opencontainers.image.source="https://github.com/abrogare/abrogare"');
    expect(compose).toContain("ghcr.io/abrogare/abrogare:latest");
    expect(dockerfile).not.toContain("abrogare.org");
    expect(readme).not.toContain("abrogare.org");
  });
  it("AC-2: prefers ABROGARE_* over legacy OPTOUTOS_* when both are set", () => {
    const env = {
      ABROGARE_WEB_PORT: "5000",
      OPTOUTOS_WEB_PORT: "4173",
    };
    expect(readAppEnv("WEB_PORT", env)).toBe("5000");
  });

  it("AC-2: falls back to legacy OPTOUTOS_* when ABROGARE_* is unset", () => {
    const env = {
      OPTOUTOS_WEB_PORT: "4173",
    };
    expect(readAppEnv("WEB_PORT", env)).toBe("4173");
  });

  it("AC-2: honors explicit empty ABROGARE_* string over legacy OPTOUTOS_*", () => {
    const env = {
      ABROGARE_ALLOWED_ORIGIN: "",
      OPTOUTOS_ALLOWED_ORIGIN: "https://legacy.example.test",
    };
    expect(readAppEnv("ALLOWED_ORIGIN", env)).toBe("");
  });

  it("AC-2: returns undefined when neither ABROGARE_* nor OPTOUTOS_* is set", () => {
    expect(readAppEnv("BWS_SECRET_ID", {})).toBeUndefined();
  });

  it("AC-2: uses ~/.abrogare for fresh installs, falls back to ~/.optoutos if only legacy dir exists", () => {
    const home = "/virtual/home";
    const primary = join(home, ".abrogare");
    const legacy = join(home, ".optoutos");

    // Fresh install -> ~/.abrogare
    expect(resolveDefaultDataDir(home, () => false)).toBe(primary);

    // Existing legacy install -> preserves ~/.optoutos
    expect(resolveDefaultDataDir(home, (p) => p === legacy)).toBe(legacy);

    // Both exist -> prefers ~/.abrogare
    expect(resolveDefaultDataDir(home, (p) => p === primary || p === legacy)).toBe(primary);
  });

  it("Spec 019 AC-5: honors ABROGARE_DATA_DIR (and legacy OPTOUTOS_DATA_DIR) before default home dirs", () => {
    const home = join("virtual", "home", "user");
    const customDir = join("virtual", "appdata", "org.abrogare.desktop");
    const legacyCustom = join("virtual", "appdata", "legacy-optoutos");

    expect(
      resolveDefaultDataDir(home, () => true, { ABROGARE_DATA_DIR: customDir }),
    ).toBe(customDir);
    expect(
      resolveDefaultDataDir(home, () => true, {
        ABROGARE_DATA_DIR: customDir,
        OPTOUTOS_DATA_DIR: legacyCustom,
      }),
    ).toBe(customDir);
    expect(
      resolveDefaultDataDir(home, () => true, { OPTOUTOS_DATA_DIR: legacyCustom }),
    ).toBe(legacyCustom);
    expect(
      resolveDefaultDataDir(home, () => false, { ABROGARE_DATA_DIR: "   " }),
    ).toBe(join(home, ".abrogare"));
  });
});
