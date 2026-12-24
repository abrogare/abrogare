import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isPublicRoleComplianceEmail } from "./brokers/catalog.js";
import { TierBCatalogSnapshotSchema } from "./brokers/catalog-schema.js";

const BUNDLED_TIER_B_CATALOG_REL_PATH = "packages/core/data/master-broker-catalog.json";

const ALLOWLISTED_PUBLIC_EMAILS = new Set([
  "privacy@spokeo.com",
  "customercare@usphonebook.com",
  "privacy@intelius.com",
  "privacy@mtalley.zendesk.com",
  "privacy@beenverified.com",
  "support@checkpeople.com",
  "privacy@infotracer.com",
  "privacyrequest@whitepages.com",
  "support@whitepages.com",
  "customercare@peoplefinders.com",
  "support@searchpeoplefree.com",
  "privacy@truthfinder.com",
  "privacy@instantcheckmate.com",
  "privacy@peopleconnect.us",
  "privacy@mylife.com",
  "privacy@truepeoplesearch.com",
  "privacy@familytreenow.com",
  "support@nuwber.com",
  "privacyinfo@spyfly.com",
]);
const MASKED_PLACEHOLDER_EMAIL = /^x{6,}@/i;
const BINARY_EXTENSIONS = new Set([
  ".ico",
  ".jpg",
  ".jpeg",
  ".png",
  ".woff2",
]);
const LEAK_PATTERNS: Array<[string, RegExp]> = [
  [
    "local user filesystem path",
    /[A-Za-z]:\\{1,2}Users\\{1,2}[^\\\s<"'`]+|\/(?:home|Users)\/(?!runner\/)[a-z][a-z0-9_.-]+\/|AppData\\Local/g,
  ],
  [
    "private RFC1918 IP address",
    /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g,
  ],
  [
    "secret token or PEM private key",
    /gh[pousr]_[A-Za-z0-9._-]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  ],
  [
    "hardcoded secret assignment",
    /\b(?:BWS_ACCESS_TOKEN|password|passwd|api[_-]?key)\b\s*[:=]\s*["'][^"'\s]{12,}["']/gi,
  ],
];
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi;
const SYNTHETIC_EMAIL_DOMAIN = /@(?:[a-z0-9-]+\.)*example(?:\.(?:com|org|net))?$/i;
const GITHUB_NOREPLY_DOMAIN = /@users\.noreply\.github\.com$/i;

export function scanTextForLeaks(relPath: string, content: string): string[] {
  const findings: string[] = [];
  const lines = content.split(/\r?\n/);

  lines.forEach((line, index) => {
    for (const [category, pattern] of LEAK_PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(line)) {
        findings.push(`${relPath}:${index + 1}: ${category}`);
      }
    }

    for (const email of line.matchAll(EMAIL_PATTERN)) {
      const address = email[0];
      const domain = address.slice(address.indexOf("@"));
      if (
        !SYNTHETIC_EMAIL_DOMAIN.test(domain) &&
        !GITHUB_NOREPLY_DOMAIN.test(domain) &&
        !MASKED_PLACEHOLDER_EMAIL.test(address) &&
        !ALLOWLISTED_PUBLIC_EMAILS.has(address.toLowerCase())
      ) {
        findings.push(`${relPath}:${index + 1}: non-synthetic email address`);
      }
    }
  });

  return findings;
}

function trackedFilesWithLeaks(): string[] {
  const repositoryRoot = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../..",
  );
  const trackedFiles = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
    },
  )
    .split(/\r?\n/)
    .filter(Boolean);
  const findings: string[] = [];

  for (const relPath of trackedFiles) {
    if (
      relPath === "package-lock.json" ||
      BINARY_EXTENSIONS.has(extname(relPath).toLowerCase())
    ) {
      continue;
    }

    const content = readFileSync(resolve(repositoryRoot, relPath), "utf8");
    if (relPath === BUNDLED_TIER_B_CATALOG_REL_PATH) {
      // Spec 005 AC-2: Official CalPrivacy public registry snapshot — enforce zero
      // secret/path/RFC1918 leaks across raw text AND verify via strict schema that
      // every committed email is a corporate role compliance mailbox (never an individual email).
      const lines = content.split(/\r?\n/);
      lines.forEach((line, index) => {
        for (const [category, pattern] of LEAK_PATTERNS) {
          pattern.lastIndex = 0;
          if (pattern.test(line)) {
            findings.push(`${relPath}:${index + 1}: ${category}`);
          }
        }
      });
      const snapshot = TierBCatalogSnapshotSchema.parse(JSON.parse(content));
      for (const entry of snapshot.entries) {
        if (entry.complianceEmail && !isPublicRoleComplianceEmail(entry.complianceEmail)) {
          findings.push(
            `${relPath}: entry ${entry.id} contains non-role compliance email`,
          );
        }
        // Scan all other decoded text fields (name, DBA, URLs, family, tags, skipReason) for unexpected emails.
        const nonEmailFields = [
          entry.name,
          ...entry.dba,
          ...entry.websites,
          entry.privacyUrl ?? "",
          entry.parentFamilyName ?? "",
          ...(entry.tags ?? []),
          entry.skipReason ?? "",
        ];
        for (const text of nonEmailFields) {
          EMAIL_PATTERN.lastIndex = 0;
          const match = EMAIL_PATTERN.exec(text);
          if (match && !isPublicRoleComplianceEmail(match[0])) {
            findings.push(
              `${relPath}: entry ${entry.id} contains unexpected non-role email outside complianceEmail`,
            );
          }
        }
      }
      continue;
    }
    findings.push(...scanTextForLeaks(relPath, content));
  }

  return findings;
}

describe("repository leak scanner", () => {
  it("detects local filesystem paths", () => {
    expect(
      scanTextForLeaks("fixture.txt", "C:\\" + "Users\\alice\\secret.json"),
    ).toContain("fixture.txt:1: local user filesystem path");
    expect(
      scanTextForLeaks("fixture.txt", "/home/" + "alice/private/notes"),
    ).toContain("fixture.txt:1: local user filesystem path");
  });

  it("detects private RFC1918 addresses", () => {
    expect(scanTextForLeaks("fixture.txt", "192." + "168.1.50")).toContain(
      "fixture.txt:1: private RFC1918 IP address",
    );
  });

  it("detects secret tokens and PEM private keys", () => {
    expect(scanTextForLeaks("fixture.txt", "ghp_" + "a".repeat(36))).toContain(
      "fixture.txt:1: secret token or PEM private key",
    );
    expect(
      scanTextForLeaks(
        "fixture.txt",
        "ghs_12345_" + "eyJhbGciOiJSUzI1NiJ9." + "a".repeat(200) + "." + "b".repeat(200),
      ),
    ).toContain("fixture.txt:1: secret token or PEM private key");
    expect(
      scanTextForLeaks("fixture.txt", "-----BEGIN RSA " + "PRIVATE KEY-----"),
    ).toContain("fixture.txt:1: secret token or PEM private key");
  });

  it("detects hardcoded password or secret assignments", () => {
    expect(
      scanTextForLeaks("fixture.txt", 'password="' + "longsecretvalue" + '"'),
    ).toContain("fixture.txt:1: hardcoded secret assignment");
  });

  it("detects non-synthetic email addresses and permits synthetic ones", () => {
    expect(
      scanTextForLeaks("fixture.txt", "alice@" + "realdomain.org"),
    ).toContain("fixture.txt:1: non-synthetic email address");
    expect(scanTextForLeaks("fixture.txt", "alice@example.com")).toEqual([]);
    expect(
      scanTextForLeaks("fixture.txt", "123@users.noreply.github.com"),
    ).toEqual([]);
  });

  it("reports line numbers and finds multiple leak categories", () => {
    expect(
      scanTextForLeaks("fixture.txt", "safe text\n" + "10." + "0.0.1"),
    ).toContain("fixture.txt:2: private RFC1918 IP address");
  });

  // Spec 013 AC-6: verifies bundled master-broker-catalog.json contains zero personal employee emails,
  // zero local paths, zero secrets, and zero RFC1918 addresses across all fused multi-state entries.
  it("Spec 005 AC-2, Spec 013 AC-6: has no PII or secret leaks in tracked repository files", () => {
    const findings = trackedFilesWithLeaks();
    expect(findings, findings.join("\n")).toEqual([]);
  });

  it("keeps Dockerfile Playwright base image version locked to package-lock.json", () => {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const lock = JSON.parse(readFileSync(resolve(repositoryRoot, "package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };
    const installedVersion = lock.packages?.["node_modules/playwright"]?.version;
    expect(installedVersion).toBeTruthy();

    // Dockerfile copies only root `/app/node_modules` into the runtime stage, so
    // workspace runtime dependencies (e.g. playwright, patchright) must stay hoisted.
    const nestedWorkspaceDeps = Object.entries(lock.packages ?? {})
      .filter(
        ([key, pkg]) =>
          /^(packages|apps)\/[^/]+\/node_modules\//.test(key) && !(pkg as { dev?: boolean }).dev,
      )
      .map(([key]) => key);
    expect(nestedWorkspaceDeps).toEqual([]);

    const dockerfile = readFileSync(resolve(repositoryRoot, "Dockerfile"), "utf8");
    const tags = Array.from(
      dockerfile.matchAll(/mcr\.microsoft\.com\/playwright:v([0-9]+\.[0-9]+\.[0-9]+)-/g),
      (m: RegExpMatchArray) => m[1],
    );
    expect(tags.length).toBeGreaterThanOrEqual(2);
    for (const tag of tags) {
      expect(tag).toBe(installedVersion);
    }
  });

  it("keeps Dockerfile production node_modules cached across source edits and bounds npm ci resource usage", () => {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const dockerfile = readFileSync(resolve(repositoryRoot, "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/npm ci[^\n]*--omit=dev/);
    expect(dockerfile).not.toMatch(/npm prune\s+--omit=dev/);
    expect(dockerfile).toMatch(/--no-audit/);
    expect(dockerfile).toMatch(/--no-fund/);
    expect(dockerfile).toMatch(/--maxsockets=\d+/);
    expect(dockerfile).toMatch(/--max-old-space-size=\d+/);
    expect(dockerfile).toMatch(/PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1/);
  });

  it("installs tzdata in the Dockerfile runtime stage so OS-level TZ honors local time", () => {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const dockerfile = readFileSync(resolve(repositoryRoot, "Dockerfile"), "utf8");
    const runtimeIdx = dockerfile.indexOf("AS runtime");
    expect(runtimeIdx).toBeGreaterThan(0);
    const runtimeStage = dockerfile.slice(runtimeIdx);
    expect(runtimeStage).toMatch(/\btzdata\b/);
  });

  it("skips onnxruntime-node CUDA NuGet downloads and strips foreign OS/arch binaries in Dockerfile", () => {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const dockerfile = readFileSync(resolve(repositoryRoot, "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/ONNXRUNTIME_NODE_INSTALL=skip/);
    expect(dockerfile).toMatch(/onnxruntime-node\/bin/);
  });

  it("pins every GitHub Action in .github/workflows to a full 40-char commit SHA", () => {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const workflows = execFileSync("git", ["ls-files", ".github/workflows/*.yml"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    })
      .split(/\r?\n/)
      .filter(Boolean);
    expect(workflows.length).toBeGreaterThanOrEqual(2);

    const unpinned: string[] = [];
    for (const relPath of workflows) {
      const content = readFileSync(resolve(repositoryRoot, relPath), "utf8");
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const match = /^\s*-?\s*uses:\s*([^\s#]+)/.exec(line);
        if (!match) return;
        const ref = match[1];
        if (!ref || ref.startsWith("./") || ref.startsWith("docker://")) return;
        const atIdx = ref.lastIndexOf("@");
        const version = atIdx >= 0 ? ref.slice(atIdx + 1) : "";
        if (!/^[0-9a-f]{40}$/.test(version)) {
          unpinned.push(`${relPath}:${idx + 1}: ${ref}`);
        }
      });
    }
    expect(unpinned, unpinned.join("\n")).toEqual([]);
  });

  it("forbids verbose LOG_LEVEL (info/debug/trace) and HTML logging on compose.yml solver sidecars so search URLs with PII are never written to container logs", () => {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const compose = readFileSync(resolve(repositoryRoot, "compose.yml"), "utf8");
    // Every LOG_LEVEL in compose.yml must default to error or warning — never info/debug/trace.
    const logLevelLines = compose
      .split(/\r?\n/)
      .map((line, idx) => ({ line, num: idx + 1 }))
      .filter(({ line }) => /^\s*LOG_LEVEL\s*:/.test(line));
    expect(logLevelLines.length).toBeGreaterThanOrEqual(2);
    for (const { line, num } of logLevelLines) {
      expect(
        line,
        `compose.yml:${num} must default LOG_LEVEL to error (not info/debug/trace) to avoid logging search URLs with PII`,
      ).not.toMatch(/[:-]\s*["']?(?:info|debug|trace)["']?\s*\}?\s*$/i);
      expect(
        line,
        `compose.yml:${num} should default LOG_LEVEL to error or warning`,
      ).toMatch(/[:-]\s*["']?(?:error|warning|warn|critical)["']?\s*\}?\s*$/i);
    }
    // FlareSolverr explicitly disables LOG_HTML so raw broker HTML responses never hit container logs.
    expect(compose).toMatch(/^\s*LOG_HTML\s*:\s*["']?false["']?\s*$/m);
  });

  it("pins every external Dockerfile FROM image by @sha256 digest and avoids hyphenated multi-stage aliases (OpenSSF Scorecard Pinned-Dependencies)", () => {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const dockerfile = readFileSync(resolve(repositoryRoot, "Dockerfile"), "utf8");
    const definedStages = new Set<string>();
    const unpinned: string[] = [];

    dockerfile.split(/\r?\n/).forEach((line, idx) => {
      const m = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
      if (!m) return;
      const imageRef = m[1]!;
      const stageName = m[2];
      if (stageName) {
        expect(stageName, `Dockerfile:${idx + 1} stage alias "${stageName}" must not contain hyphens`).not.toContain("-");
      }
      if (!definedStages.has(imageRef) && !/@sha256:[0-9a-f]{64}$/.test(imageRef)) {
        unpinned.push(`Dockerfile:${idx + 1}: ${imageRef}`);
      }
      if (stageName) definedStages.add(stageName);
    });
    expect(unpinned, unpinned.join("\n")).toEqual([]);
  });

  it("declares explicit top-level permissions: {} in every GitHub Actions workflow (OpenSSF Scorecard Token-Permissions & OSPS-AC-04.01)", () => {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const workflows = execFileSync("git", ["ls-files", ".github/workflows/*.yml"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    })
      .split(/\r?\n/)
      .filter(Boolean);
    expect(workflows.length).toBeGreaterThanOrEqual(4);

    const missing: string[] = [];
    for (const relPath of workflows) {
      const content = readFileSync(resolve(repositoryRoot, relPath), "utf8");
      if (!/^permissions:\s*\{\s*\}\s*$/m.test(content)) {
        missing.push(relPath);
      }
    }
    expect(missing, `Workflows missing top-level permissions: {}: ${missing.join(", ")}`).toEqual([]);
  });

  it("ships and links docs/EMAIL_SETUP.md across README, MCP docs, API reference, and Web UI (Spec 020 AC-7)", () => {
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const emailSetupDoc = readFileSync(resolve(repositoryRoot, "docs/EMAIL_SETUP.md"), "utf8");
    expect(emailSetupDoc).toContain("Purelymail");
    expect(emailSetupDoc).toContain("ABROGARE_MCP_ALLOW_SETUP=1");
    expect(emailSetupDoc).toContain("bwsSecretId");
    expect(scanTextForLeaks("docs/EMAIL_SETUP.md", emailSetupDoc)).toEqual([]);

    for (const rel of ["README.md", "docs/MCP.md", "docs/API_REFERENCE.md", "apps/web/public/index.html"]) {
      const content = readFileSync(resolve(repositoryRoot, rel), "utf8");
      expect(content, `${rel} should link docs/EMAIL_SETUP.md`).toContain("EMAIL_SETUP.md");
    }
  });
});
