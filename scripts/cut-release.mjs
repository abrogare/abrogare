#!/usr/bin/env node
/**
 * Abrogare Maintainer Release Engine (zero bot PR spam).
 *
 * Groups Conventional Commits since the previous SemVer tag into Abrogare's
 * domain chapters, embeds a live Catalog & Verification Ledger + canonical
 * SHA-256 manifest digest from compiled @abrogare/core, and optionally bumps
 * monorepo package.json versions + CHANGELOG.md in lockstep.
 *
 * Usage:
 *   node scripts/cut-release.mjs --version 0.1.0               # dry-run preview
 *   node scripts/cut-release.mjs --version 0.1.0 --apply       # update package.json + CHANGELOG.md
 *   node scripts/cut-release.mjs --version 0.1.0 --notes-out <path>
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCatalogIntegrityAudit } from "./catalog-integrity.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const WORKSPACE_PACKAGE_FILES = [
  "package.json",
  "packages/core/package.json",
  "apps/web/package.json",
];

const CHAPTER_ORDER = [
  "Live Broker Adapters & Catalog",
  "Privacy, Anti-Enrichment & Matching",
  "Statutory Compliance, Email & Verification",
  "Zero-Knowledge Sync, Vault & Self-Hosting",
  "Security & Supply-Chain Hardening",
  "Other Improvements & Fixes",
];

/**
 * Classifies a parsed Conventional Commit into Abrogare's domain chapters.
 *
 * @param {{ type: string, scope: string, summary: string, hash: string }} commit
 * @returns {string}
 */
export function classifyCommitChapter(commit) {
  const scope = (commit.scope || "").toLowerCase();
  const summary = (commit.summary || "").toLowerCase();
  const combined = `${scope} ${summary}`;

  // Explicit Conventional Commit scope takes precedence over body keywords.
  if (/(^|,)(sync|tls|docker|web|site|mcp)(,|$)/.test(scope)) {
    return "Zero-Knowledge Sync, Vault & Self-Hosting";
  }
  if (/(^|,)(security|solver|ci|sdlc)(,|$)/.test(scope)) {
    return "Security & Supply-Chain Hardening";
  }
  if (/(^|,)(privacy|matching|address)(,|$)/.test(scope)) {
    return "Privacy, Anti-Enrichment & Matching";
  }
  if (/(^|,)(email|verification|onboarding|dashboard)(,|$)/.test(scope)) {
    return "Statutory Compliance, Email & Verification";
  }
  if (/(^|,)(broker|brokers|catalog|spokeo|intelius)(,|$)/.test(scope)) {
    return "Live Broker Adapters & Catalog";
  }

  // Fallback to summary keywords when scope is omitted or broad (e.g. core).
  if (
    /\b(broker|brokers|catalog|spokeo|intelius|beenverified|thatsthem|infotracer|adapter)\b/.test(
      combined,
    )
  ) {
    return "Live Broker Adapters & Catalog";
  }
  if (/\b(privacy|matching|anti-enrichment|address|doppelg|former name|alias)/.test(combined)) {
    return "Privacy, Anti-Enrichment & Matching";
  }
  if (/\b(security|solver|ci|sdlc|codeql|stig|cis|hardening|audit|leak-check)\b/.test(combined)) {
    return "Security & Supply-Chain Hardening";
  }
  if (
    /\b(email|verification|compliance|cppa|ccpa|drop|onboarding|dashboard|shield|defense|letter)\b/.test(
      combined,
    )
  ) {
    return "Statutory Compliance, Email & Verification";
  }
  if (/\b(sync|tls|docker|web|site|mcp|backup|vault|scheduler)\b/.test(combined)) {
    return "Zero-Knowledge Sync, Vault & Self-Hosting";
  }
  return "Other Improvements & Fixes";
}

/**
 * Parses `git log --format=%H%x1f%s` output into structured entries.
 *
 * @param {string} rawLog
 */
export function parseCommitLog(rawLog) {
  const entries = [];
  for (const line of rawLog.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [hash, subject] = trimmed.split("\x1f");
    if (!hash || !subject) continue;
    const m = /^([a-z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/.exec(subject);
    if (!m) continue;
    const [, type, scope = "", summary] = m;
    if (type === "chore" && summary.startsWith("release")) continue;
    entries.push({
      hash: hash.slice(0, 7),
      type,
      scope,
      summary: summary.trim(),
    });
  }
  return entries;
}

/**
 * Renders Abrogare's release notes Markdown for a version, commit list, and catalog report.
 */
export function renderReleaseNotes({ version, dateIso, commits, catalogReport, previousTag }) {
  const grouped = new Map(CHAPTER_ORDER.map((c) => [c, []]));
  for (const commit of commits) {
    if (!["feat", "fix", "perf", "security", "refactor"].includes(commit.type)) continue;
    const chapter = classifyCommitChapter(commit);
    grouped.get(chapter).push(commit);
  }

  const lines = [
    `## Abrogare v${version} (${dateIso})`,
    "",
    "> *Privacy as a Right.* — Local-first, zero-knowledge personal data-broker removal (`AGPL-3.0`).",
    "",
    "### Catalog & Verification Ledger",
    "",
    "| Metric | Verified Count |",
    "| --- | --- |",
    `| Total Built-In Brokers | **${catalogReport.totals.totalBrokers}** (${catalogReport.totals.tierA} Tier A + ${catalogReport.totals.tierB} Tier B statutory registries) |`,
    `| Tier A Searchability Breakdown | **${catalogReport.searchability.liveSearchable}** live-searchable · **${catalogReport.searchability.familyCascadeOrPaywalled}** family-cascade/paywalled · **${catalogReport.searchability.wafOrCaptchaGated}** WAF/CAPTCHA-gated · **${catalogReport.searchability.offline}** offline |`,
    `| Direct Non-Broker Defenses | **${catalogReport.totals.directDefenses}** official HTTPS modules |`,
    `| Statutory Jurisdictions | **${catalogReport.totals.jurisdictions}** |`,
    `| Canonical Catalog Digest (SHA-256) | \`${catalogReport.catalogSha256}\` |`,
    "",
  ];

  let anyChapter = false;
  for (const chapter of CHAPTER_ORDER) {
    const items = grouped.get(chapter);
    if (!items || items.length === 0) continue;
    anyChapter = true;
    lines.push(`### ${chapter}`, "");
    for (const item of items) {
      const prefix = item.scope ? `**${item.scope}:** ` : "";
      lines.push(`- ${prefix}${item.summary} (\`${item.hash}\`)`);
    }
    lines.push("");
  }

  if (!anyChapter) {
    lines.push("### Changes", "", "- Maintenance release and verification refresh.", "");
  }

  if (previousTag) {
    lines.push(
      `**Full commit diff:** https://github.com/abrogare/abrogare/compare/${previousTag}...v${version}`,
      "",
    );
  }

  lines.push(
    "### Supply-Chain Verification",
    "- Multi-arch GHCR images (`ghcr.io/abrogare/abrogare:v" +
      version +
      "`) are signed with keyless Sigstore Cosign and attested with SLSA Build Provenance + CycloneDX SBOM.",
    "- Desktop in-app updates (`latest.json`) are verified with Tauri Ed25519 minisign signatures.",
    "- Release source archive and `SHA256SUMS.txt` are signed with keyless Sigstore Cosign (`SHA256SUMS.txt.sigstore.json`) and accompanied by SLSA provenance (`*.intoto.jsonl`).",
    "- Zero telemetry, zero central PII server, zero paid CAPTCHA APIs.",
    "",
    "### Code signing policy",
    "- Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/) *(Windows Authenticode enrollment in progress)*.",
    "- **Committers and reviewers:** [abrogare organization members](https://github.com/orgs/abrogare/people) · **Approvers:** [abrogare organization owners](https://github.com/orgs/abrogare/people?query=role%3Aowner).",
    "- **Privacy policy:** This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. Full policy: [SECURITY.md#code-signing-policy](https://github.com/abrogare/abrogare/blob/main/SECURITY.md#code-signing-policy).",
    "",
  );

  return lines.join("\n");
}

function getPreviousTag() {
  try {
    const out = execFileSync("git", ["describe", "--tags", "--abbrev=0", "--match", "v*"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function readGitCommits(sinceTag) {
  const range = sinceTag ? `${sinceTag}..HEAD` : "HEAD";
  const out = execFileSync("git", ["log", range, "--format=%H%x1f%s"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return parseCommitLog(out);
}

const OPTIONAL_TAURI_CONF = "apps/desktop/src-tauri/tauri.conf.json";
const OPTIONAL_CARGO_TOML = "apps/desktop/src-tauri/Cargo.toml";

function readOptionalFileUtf8(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export function bumpWorkspaceVersions(version, repoRoot = REPO_ROOT) {
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid SemVer version: "${version}"`);
  }
  for (const rel of WORKSPACE_PACKAGE_FILES) {
    const abs = resolve(repoRoot, rel);
    const pkg = JSON.parse(readFileSync(abs, "utf8"));
    pkg.version = version;
    writeFileSync(abs, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  }
  const tauriConfPath = resolve(repoRoot, OPTIONAL_TAURI_CONF);
  const tauriRaw = readOptionalFileUtf8(tauriConfPath);
  if (tauriRaw !== null) {
    const conf = JSON.parse(tauriRaw);
    conf.version = version;
    writeFileSync(tauriConfPath, `${JSON.stringify(conf, null, 2)}\n`, "utf8");
  }
  const cargoTomlPath = resolve(repoRoot, OPTIONAL_CARGO_TOML);
  const cargoRaw = readOptionalFileUtf8(cargoTomlPath);
  if (cargoRaw !== null) {
    const updated = cargoRaw.replace(/^(version\s*=\s*")([^"]+)(")/m, `$1${version}$3`);
    writeFileSync(cargoTomlPath, updated, "utf8");
  }
}

export function verifyWorkspaceVersions(version, repoRoot = REPO_ROOT) {
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid SemVer version: "${version}"`);
  }
  for (const rel of WORKSPACE_PACKAGE_FILES) {
    const abs = resolve(repoRoot, rel);
    const pkg = JSON.parse(readFileSync(abs, "utf8"));
    if (pkg.version !== version) {
      throw new Error(
        `${rel} has version ${pkg.version}; run "npm run release:prepare -- --version ${version}" via PR first.`,
      );
    }
  }
  const tauriConfPath = resolve(repoRoot, OPTIONAL_TAURI_CONF);
  const tauriRaw = readOptionalFileUtf8(tauriConfPath);
  if (tauriRaw !== null) {
    const conf = JSON.parse(tauriRaw);
    if (conf.version !== version) {
      throw new Error(`${OPTIONAL_TAURI_CONF} has version ${conf.version}; expected ${version}.`);
    }
  }
  const cargoTomlPath = resolve(repoRoot, OPTIONAL_CARGO_TOML);
  const cargoRaw = readOptionalFileUtf8(cargoTomlPath);
  if (cargoRaw !== null) {
    const match = /^version\s*=\s*"([^"]+)"/m.exec(cargoRaw);
    if (!match || match[1] !== version) {
      throw new Error(`${OPTIONAL_CARGO_TOML} has version ${match?.[1] ?? "missing"}; expected ${version}.`);
    }
  }
}

export function prependChangelog(notesMarkdown, repoRoot = REPO_ROOT) {
  const changelogPath = resolve(repoRoot, "CHANGELOG.md");
  const header = "# Changelog\n\nAll notable releases of **Abrogare** are documented in this ledger.\n\n";
  let existing = "";
  try {
    existing = readFileSync(changelogPath, "utf8");
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (!existing) {
    writeFileSync(changelogPath, `${header}${notesMarkdown}\n`, "utf8");
    return;
  }
  const bodyWithoutHeader = existing.replace(/^# Changelog[\s\S]*?(?=^## )/m, "");
  writeFileSync(changelogPath, `${header}${notesMarkdown}\n${bodyWithoutHeader}`, "utf8");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  let version = "";
  let apply = false;
  let verifyOnly = false;
  let notesOut = "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--version" && argv[i + 1]) {
      version = argv[++i].replace(/^v/, "");
    } else if (argv[i] === "--apply") {
      apply = true;
    } else if (argv[i] === "--verify-version") {
      verifyOnly = true;
    } else if (argv[i] === "--notes-out" && argv[i + 1]) {
      notesOut = argv[++i];
    }
  }
  if (!SEMVER_RE.test(version)) {
    console.error(
      "Usage: node scripts/cut-release.mjs --version <X.Y.Z> [--apply|--verify-version] [--notes-out <file>]",
    );
    process.exit(1);
  }
  if (verifyOnly) {
    verifyWorkspaceVersions(version);
    console.log(`Verified lockstep version v${version} across all workspaces.`);
    process.exit(0);
  }
  const previousTag = getPreviousTag();
  const commits = readGitCommits(previousTag);
  const catalogReport = await runCatalogIntegrityAudit({ skipDns: true });
  const dateIso = new Date().toISOString().slice(0, 10);
  const notes = renderReleaseNotes({ version, dateIso, commits, catalogReport, previousTag });

  if (notesOut) {
    writeFileSync(resolve(REPO_ROOT, notesOut), notes, "utf8");
  }
  if (apply) {
    bumpWorkspaceVersions(version);
    prependChangelog(notes);
    console.log(`Applied Abrogare release v${version} to workspace package.json files and CHANGELOG.md.`);
  } else {
    console.log(notes);
  }
}
