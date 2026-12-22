#!/usr/bin/env node
/**
 * Builds and validates a Tauri v2 static updater manifest (`latest.json`) from
 * signed release bundle files and their sibling `.sig` Ed25519 minisign files.
 *
 * Security invariants:
 * - Every platform entry MUST have a non-empty `.sig` file emitted by Tauri
 *   signing (`TAURI_SIGNING_PRIVATE_KEY`) — unsigned entries are rejected.
 * - Every download URL MUST resolve over HTTPS under
 *   `https://github.com/abrogare/abrogare/releases/download/v<version>/`.
 * - Fails closed if required platforms are missing when `--require-platforms` is passed.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const BASE_DOWNLOAD_PREFIX = "https://github.com/abrogare/abrogare/releases/download";

/**
 * Maps a Tauri v2 updater artifact filename to its Tauri platform key (`OS-ARCH`).
 * Priority prefers NSIS `-setup.exe` on Windows, `.app.tar.gz` on macOS ARM64,
 * and `.AppImage` on Linux x86_64.
 */
export function detectUpdaterPlatformKey(fileName) {
  const name = basename(fileName);
  const lower = name.toLowerCase();

  if (lower.endsWith("-setup.exe")) {
    if (lower.includes("arm64") || lower.includes("aarch64")) return "windows-aarch64";
    return "windows-x86_64";
  }
  if (lower.endsWith(".app.tar.gz")) {
    if (lower.includes("aarch64") || lower.includes("arm64")) return "darwin-aarch64";
    if (lower.includes("x64") || lower.includes("x86_64")) return "darwin-x86_64";
    return "darwin-aarch64";
  }
  if (lower.endsWith(".appimage")) {
    if (lower.includes("aarch64") || lower.includes("arm64")) return "linux-aarch64";
    return "linux-x86_64";
  }
  return null;
}

export function validateMinisignSignature(rawSig) {
  const trimmed = String(rawSig ?? "").trim();
  if (trimmed.length < 64) {
    return false;
  }
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    return decoded.includes("untrusted comment:") && decoded.includes("trusted comment:");
  } catch {
    return false;
  }
}

export function buildUpdaterManifest({
  version,
  assetsDir,
  notes = "",
  pubDate = new Date().toISOString(),
  requirePlatforms = [],
}) {
  const cleanVersion = String(version ?? "").trim().replace(/^v/, "");
  if (!SEMVER_RE.test(cleanVersion)) {
    throw new Error(`Invalid SemVer version for updater manifest: "${version}"`);
  }

  const entries = readdirSync(assetsDir, { withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => d.name)
    .sort();

  const fileSet = new Set(entries);
  const platforms = {};

  for (const name of entries) {
    if (name.endsWith(".sig")) continue;
    const platformKey = detectUpdaterPlatformKey(name);
    if (!platformKey) continue;
    const sigFileName = `${name}.sig`;
    if (!fileSet.has(sigFileName)) continue;
    if (/\s/.test(name)) {
      throw new Error(`Refusing release asset filename containing whitespace: "${name}"`);
    }

    const signature = readFileSync(join(assetsDir, sigFileName), "utf8").trim();
    if (!validateMinisignSignature(signature)) {
      throw new Error(`Invalid or empty Ed25519 minisign signature in "${sigFileName}"`);
    }

    platforms[platformKey] = {
      signature,
      url: `${BASE_DOWNLOAD_PREFIX}/v${cleanVersion}/${encodeURIComponent(name)}`,
    };
  }

  for (const reqPlatform of requirePlatforms) {
    if (!platforms[reqPlatform]) {
      throw new Error(
        `Missing signed updater artifact for required platform "${reqPlatform}". Found: ${Object.keys(platforms).join(", ") || "none"}`,
      );
    }
  }

  const manifest = {
    version: cleanVersion,
    notes: String(notes ?? "").trim(),
    pub_date: pubDate,
    platforms,
  };
  validateUpdaterManifest(manifest);
  return manifest;
}

export function validateUpdaterManifest(manifest) {
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Updater manifest must be an object.");
  }
  if (typeof manifest.version !== "string" || !SEMVER_RE.test(manifest.version)) {
    throw new Error(`Updater manifest has invalid version: "${String(manifest.version)}"`);
  }
  if (typeof manifest.pub_date !== "string" || Number.isNaN(Date.parse(manifest.pub_date))) {
    throw new Error(`Updater manifest has invalid pub_date: "${String(manifest.pub_date)}"`);
  }
  const platforms = manifest.platforms;
  if (!platforms || typeof platforms !== "object" || Object.keys(platforms).length === 0) {
    throw new Error("Updater manifest must define at least one signed platform.");
  }
  const expectedPrefix = `${BASE_DOWNLOAD_PREFIX}/v${manifest.version}/`;
  for (const [key, entry] of Object.entries(platforms)) {
    if (!entry || typeof entry !== "object") {
      throw new Error(`Invalid platform entry for "${key}".`);
    }
    if (typeof entry.url !== "string" || !entry.url.startsWith(expectedPrefix)) {
      throw new Error(`Platform "${key}" URL must start with "${expectedPrefix}", got "${String(entry.url)}".`);
    }
    if (typeof entry.signature !== "string" || !validateMinisignSignature(entry.signature)) {
      throw new Error(`Platform "${key}" has an invalid Ed25519 signature.`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  let version = "";
  let assetsDir = "";
  let notesFile = "";
  let outPath = "";
  let requirePlatforms = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--version" && argv[i + 1]) {
      version = argv[++i];
    } else if (arg === "--dir" && argv[i + 1]) {
      assetsDir = argv[++i];
    } else if (arg === "--notes-file" && argv[i + 1]) {
      notesFile = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = argv[++i];
    } else if (arg === "--require-platforms" && argv[i + 1]) {
      requirePlatforms = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!version || !assetsDir || !outPath) {
    throw new Error(
      "Usage: node scripts/generate-updater-manifest.mjs --version <semver> --dir <assetsDir> --out <latest.json> [--notes-file <path>] [--require-platforms windows-x86_64,darwin-aarch64,linux-x86_64]",
    );
  }

  const notes = notesFile ? readFileSync(resolve(notesFile), "utf8") : "";
  const manifest = buildUpdaterManifest({
    version,
    assetsDir: resolve(assetsDir),
    notes,
    requirePlatforms,
  });
  writeFileSync(resolve(outPath), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(
    `Generated updater manifest ${outPath} for v${manifest.version} (${Object.keys(manifest.platforms).join(", ")})`,
  );
}
