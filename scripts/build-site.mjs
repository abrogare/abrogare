#!/usr/bin/env node
/**
 * Zero-dependency static website generator for https://abrogare.org.
 *
 * Derives broker directory and Privacy Shield data directly from compiled
 * @abrogare/core so public figures and catalogs never drift from shipped code.
 *
 * Usage:
 *   node scripts/build-site.mjs [--out <dir>]
 */

import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classifyTierASearchability } from "./catalog-integrity.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT_DIR = resolve(REPO_ROOT, "site/dist");
const ASSETS_SRC_DIR = resolve(REPO_ROOT, "site/src/assets");
const REPO_URL = "https://github.com/abrogare/abrogare";
const SITE_ORIGIN = "https://abrogare.org";

/**
 * Strict fail-closed sanitizer for external public HTTPS URLs.
 * Rejects javascript:, data:, http:, credentialed URLs, loopback/private IPs,
 * and malformed strings.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function sanitizePublicHttpsUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes(".")) return null;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    host === "0.0.0.0" ||
    host.startsWith("[")
  ) {
    return null;
  }
  return parsed.href;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function extractDomain(urlStr) {
  if (!urlStr) return null;
  try {
    return new URL(urlStr).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

function renderLayout({ title, description, activeNav, canonicalPath, bodyHtml, totals }) {
  const navItems = [
    { href: "./index.html", id: "home", label: "Home" },
    { href: "./directory.html", id: "directory", label: `Directory (${totals.total})` },
    { href: "./shield.html", id: "shield", label: `Direct Defenses (${totals.privacyShield})` },
    { href: "./compare.html", id: "compare", label: "Architecture" },
    { href: "./docs.html", id: "docs", label: "Self-Host & Sync" },
  ];

  const navHtml = navItems
    .map(
      (item) =>
        `<a href="${item.href}"${item.id === activeNav ? ' aria-current="page"' : ""}>${escapeHtml(item.label)}</a>`,
    )
    .join("\n          ");

  const canonical = `${SITE_ORIGIN}${canonicalPath}`;

  return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta name="referrer" content="no-referrer">
  <link rel="canonical" href="${escapeHtml(canonical)}">
  <link rel="icon" type="image/svg+xml" href="./assets/favicon.svg">
  <link rel="stylesheet" href="./assets/site.css">
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to content</a>

  <header class="site-header">
    <div class="container nav-bar">
      <a class="brand" href="./index.html">
        <img src="./assets/favicon.svg" alt="" width="30" height="30">
        <span>Abrogare</span>
        <span class="brand-tag">AGPL-3.0 FOSS</span>
      </a>
      <nav class="nav-links" aria-label="Primary">
          ${navHtml}
      </nav>
      <div class="nav-actions">
        <button id="theme-toggle" class="icon-btn" type="button">Light Mode</button>
        <a class="btn btn-secondary btn-sm" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
      </div>
    </div>
  </header>

  <main id="main-content">
${bodyHtml}
  </main>

  <footer class="site-footer">
    <div class="container footer-inner">
      <div>
        <strong>Abrogare — Privacy as a Right.</strong>
        <div>Free &amp; open-source (AGPL-3.0) local-first data-broker removal engine. Zero central PII server, zero subscription, zero telemetry.</div>
        <div>This static site sets zero cookies, loads zero third-party scripts or fonts, and collects zero personal data.</div>
      </div>
      <div class="footer-links">
        <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">Source Code</a>
        <a href="${REPO_URL}/blob/main/CONTRIBUTING.md" target="_blank" rel="noopener noreferrer">Contributing</a>
        <a href="${REPO_URL}/issues" target="_blank" rel="noopener noreferrer">Bug Reports</a>
        <a href="${REPO_URL}/discussions" target="_blank" rel="noopener noreferrer">Discussions</a>
        <a href="${REPO_URL}/blob/main/docs/API_REFERENCE.md" target="_blank" rel="noopener noreferrer">API Reference</a>
        <a href="${REPO_URL}/blob/main/SECURITY.md" target="_blank" rel="noopener noreferrer">Security Policy</a>
        <a href="${REPO_URL}/blob/main/SECURITY.md#code-signing-policy" target="_blank" rel="noopener noreferrer">Code signing policy</a>
        <a href="${REPO_URL}/security/advisories/new" target="_blank" rel="noopener noreferrer">Report Vulnerability</a>
        <a href="${REPO_URL}/blob/main/THREAT_MODEL.md" target="_blank" rel="noopener noreferrer">Threat Model</a>
        <a href="https://www.bestpractices.dev/projects/18366" target="_blank" rel="noopener noreferrer">OpenSSF Best Practices</a>
        <a href="${REPO_URL}/blob/main/LICENSE" target="_blank" rel="noopener noreferrer">AGPL-3.0 License</a>
      </div>
    </div>
  </footer>

  <script src="./assets/site.js" defer></script>
</body>
</html>
`;
}

function renderIndexPage(totals) {
  const quickStartCmd = [
    "mkdir abrogare && cd abrogare",
    `curl -fsSLO ${REPO_URL.replace("github.com", "raw.githubusercontent.com")}/main/compose.yml`,
    `curl -fsSL ${REPO_URL.replace("github.com", "raw.githubusercontent.com")}/main/.env.example -o .env`,
    "docker compose up -d",
    "# Open https://127.0.0.1:4173",
  ].join("\n");

  const bodyHtml = `
    <section class="hero">
      <div class="container">
        <div class="eyebrow">Abrogare (Latin: To Repeal by Right) · AGPL-3.0 · Local-First</div>
        <h1>Privacy as a Right.<br>Repeal Your Exposure Locally.</h1>
        <p class="lead">
          Abrogare is a free, open-source (AGPL-3.0) engine that searches public people-search brokers from your own machine, withholds unlisted PII so brokers never get fresher data than they already published, verifies removals with encrypted proof, and syncs across your devices via your own zero-knowledge storage.
        </p>
        <div class="cta-row">
          <a class="btn btn-primary" href="#quickstart">Self-Host in 60 Seconds</a>
          <a class="btn btn-secondary" href="./directory.html">Explore ${totals.total}-Broker Directory</a>
          <a class="btn btn-secondary" href="./shield.html">${totals.privacyShield} Direct Defenses</a>
        </div>

        <div class="kpi-grid" aria-label="Verified catalog capabilities">
          <div class="kpi-card">
            <span class="kpi-value">${totals.total}</span>
            <span class="kpi-label">Built-in data brokers (${totals.tierA} Tier A + ${totals.tierB} B2B statutory registries)</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-value">${totals.tierALiveSearchable}/${totals.tierAActivePublicSearch}</span>
            <span class="kpi-label">Active public people-search sites live-searchable (${totals.tierA} total Tier A)</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-value">${totals.privacyShield}</span>
            <span class="kpi-label">Direct Defenses across credit, search, biometrics, &amp; minors</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-value">${totals.jurisdictions}</span>
            <span class="kpi-label">Statutory privacy-law jurisdictions + CA DROP</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-value">$0</span>
            <span class="kpi-label">BYO E2EE sync, zero cloud vault, AGPL-3.0 forever</span>
          </div>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="container">
        <div class="section-head">
          <h2>Why Abrogare Is Built Differently</h2>
          <p>Commercial removal services ask you to upload your household's complete profile to a central cloud database and mass-email brokers that never listed you. Abrogare reverses that threat model.</p>
        </div>
        <div class="card-grid">
          <article class="card">
            <h3>Search-First &amp; Anti-Enrichment Gate</h3>
            <p>Abrogare searches searchable brokers with minimal fields first and scores matches locally (&ge;60% confidence and minimum evidence weight). If a broker does not list you, zero removal request is sent.</p>
            <p>When you are listed, our structural <strong>Observed-Only Disclosure Gate</strong> transmits strictly the fields that broker already published plus a reply alias — withholding unlisted addresses, ZIPs, DOBs, phone numbers, and relatives.</p>
          </article>
          <article class="card">
            <h3>Zero Central PII Server</h3>
            <p>Your household profiles, former names, email transport credentials, and encrypted before/after proof screenshots stay inside an AES-256-GCM + OWASP scrypt vault on your own Docker host, home server, or workstation.</p>
            <p>No cloud account, no telemetry, no third-party CAPTCHA farms. Built-in local ONNX reCAPTCHA v2 and on-demand Chromium Turnstile solving run strictly on your hardware.</p>
          </article>
          <article class="card">
            <h3>Full-Loop Verification &amp; Proof</h3>
            <p>Brokers frequently claim deletion while leaving profiles live or re-listing them months later. Abrogare schedules recurring search-only re-checks, captures AES-256-GCM encrypted before/after PNG proofs, and generates printable regulator complaint packets when statutory clocks expire.</p>
          </article>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="container">
        <div class="section-head">
          <h2>How the Local Loop Works</h2>
          <p>Every step runs on your own machine under HTTPS with full request transparency before anything leaves your network.</p>
        </div>
        <div class="card-grid-4">
          <article class="card">
            <div class="step-num">1</div>
            <h3>Unlock Your Encrypted Vault</h3>
            <p>Unlock with a local passphrase or Bitwarden Secrets Manager at runtime. Plaintext PII never touches disk logs or container stdout.</p>
          </article>
          <article class="card">
            <div class="step-num">2</div>
            <h3>Minimal Search &amp; Local Match</h3>
            <p>Query ${totals.tierALiveSearchable} live-searchable Tier A brokers with first/last name only, review per-field match evidence, and suppress doppelgängers permanently with "Not me".</p>
          </article>
          <article class="card">
            <div class="step-num">3</div>
            <h3>Observed-Only Deletion</h3>
            <p>Send jurisdiction-aware statutory deletion requests (CCPA/CPRA, Delete Act, TX, OR, GDPR, and ${totals.jurisdictions - 4} more) via zero-credential mailto/Copy or optional TLS SMTP/IMAPS with domain-verified confirmation-link safety.</p>
          </article>
          <article class="card">
            <div class="step-num">4</div>
            <h3>Re-Scan, Proof &amp; Escalation</h3>
            <p>Verify removals independently (<code>verified_gone</code> vs. <code>reappeared</code>), store encrypted PNG evidence, suppress parent-company cascades, and download standalone regulator complaints if a broker stalls.</p>
          </article>
        </div>
      </div>
    </section>

    <section class="section" id="quickstart">
      <div class="container">
        <div class="section-head">
          <h2>Run Locally in Docker</h2>
          <p>Abrogare is not a hosted service — you run the signed multi-arch GHCR container on any Docker host you control (Linux server, Docker Desktop, Rancher Desktop, Podman, or home appliance).</p>
        </div>
        <div class="code-box">
          <div class="code-header">
            <span>docker-compose · signed ghcr.io/abrogare/abrogare:latest (amd64 + arm64)</span>
            <button class="copy-btn" type="button" data-copy-target="quickstart-code">Copy</button>
          </div>
          <pre id="quickstart-code">${escapeHtml(quickStartCmd)}</pre>
        </div>
        <div class="callout">
          <strong>Shipped &amp; Zero-Knowledge Today:</strong> Full local removal engine, 796-broker multi-state catalog, encrypted before/after proof viewer, 22 Direct Defenses, <strong>Bring-Your-Own Zero-Knowledge E2EE Sync</strong> (Syncthing/iCloud folder, WebDAV, and pure-Node S3 SigV4), <strong>Ed25519 Signed Catalog Manifests</strong>, and <strong>Native Tauri 2 Desktop Packaging</strong> (Windows, macOS, and Linux) are all shipped alongside the CIS-hardened Docker container.
          <a href="./docs.html">Read full self-hosting, sync &amp; security docs →</a>
        </div>
      </div>
    </section>
  `;

  return renderLayout({
    title: "Abrogare — Privacy as a Right (FOSS Local-First Data Broker Removal)",
    description: `Remove your personal data from ${totals.total} data brokers locally, free forever, with zero central PII server and AGPL-3.0 open-source transparency.`,
    activeNav: "home",
    canonicalPath: "/",
    bodyHtml,
    totals,
  });
}

function renderDirectoryPage(totals) {
  const bodyHtml = `
    <section class="page-hero page-hero-compact">
      <div class="container">
        <div class="dir-hero-row">
          <div>
            <div class="eyebrow">Public Open Data · Generated Live From @abrogare/core</div>
            <h1>${totals.total}-Broker Coverage Directory</h1>
            <p class="lead">
              Check whether Abrogare covers a data broker across <strong>${totals.tierA} Tier A</strong> people-search adapters (<strong>${totals.tierALiveSearchable}</strong> live-searchable) and <strong>${totals.tierB} Tier B</strong> B2B state-registry brokers (CA, TX, OR).
            </p>
          </div>
          <div class="dir-hero-actions">
            <a class="btn btn-secondary btn-sm" href="./data/brokers.json">JSON Feed</a>
            <a class="btn btn-secondary btn-sm" href="${REPO_URL}/issues/new?template=broker.yml" target="_blank" rel="noopener noreferrer">Request Broker ↗</a>
          </div>
        </div>
        <details class="dir-explain-details">
          <summary>Why aren't all ${totals.total} brokers live-searchable?</summary>
          <p>
            The <strong>${totals.tierB} Tier B</strong> state-registry entries are B2B enterprise brokers (credit, marketing, ad-tech, location, and risk aggregators) with no public people-search website — statutory deletion email or California DROP is the only removal path.
            Within the <strong>${totals.tierA} Tier A</strong> people-search adapters: <strong>${totals.tierALiveSearchable}</strong> are live-searchable today, <strong>${totals.tierAFamilyOrPaywalled}</strong> are paywalled, VIN/phone/property-only, or sister portals already covered by parent-company cascade suppression, <strong>${totals.tierAWafOrCaptcha}</strong> enforce hard WAF/hCaptcha IP blocks, and <strong>${totals.tierAOffline}</strong> are offline or shut down.
          </p>
        </details>
      </div>
    </section>

    <section class="section section-compact">
      <div class="container">
        <div class="toolbar" role="search" aria-label="Check if Abrogare covers a data broker">
          <div class="field field-search">
            <label for="dir-search">Check if Abrogare covers a data broker</label>
            <div class="search-input-wrap">
              <input id="dir-search" type="search" placeholder="e.g., Spokeo, PeopleConnect, whitepages.com...">
              <button id="dir-clear-btn" class="btn btn-secondary btn-sm" type="button" hidden>Clear</button>
            </div>
          </div>
          <div class="field">
            <label for="dir-tier">Catalog Tier</label>
            <select id="dir-tier">
              <option value="all">All Tiers (${totals.total})</option>
              <option value="A">Tier A Adapters (${totals.tierA})</option>
              <option value="B">Tier B State Registries (${totals.tierB})</option>
            </select>
          </div>
          <div class="field">
            <label for="dir-state">State Registry</label>
            <select id="dir-state">
              <option value="all">All Registries</option>
              <option value="CA">California (CalPrivacy / CPPA)</option>
              <option value="TX">Texas (SOS Ch. 510)</option>
              <option value="OR">Oregon (DFR)</option>
            </select>
          </div>
          <div class="field">
            <label for="dir-feature">Capability / Flag</label>
            <select id="dir-feature">
              <option value="all">All Capabilities</option>
              <option value="live_search">Live-Searchable (${totals.tierALiveSearchable})</option>
              <option value="has_email">Has Compliance Email</option>
              <option value="cascade">Parent-Company Cascade</option>
              <option value="tx_sensitive">TX Breach or Child-Data Flag</option>
            </select>
          </div>
        </div>

        <div class="status-bar">
          <span id="dir-count">Loading ${totals.total} brokers...</span>
          <span>100% client-side lookup — zero searches leave your browser.</span>
        </div>

        <div id="dir-list" class="broker-list" aria-live="polite"></div>

        <div id="dir-more-wrap" hidden style="margin-top: 1.25rem; text-align: center;">
          <button id="dir-more-btn" class="btn btn-secondary" type="button">Show all matching brokers</button>
        </div>
      </div>
    </section>
  `;

  return renderLayout({
    title: `Public ${totals.total}-Broker Directory — Abrogare`,
    description: `Check whether Abrogare covers any of ${totals.total} built-in Tier A people-search adapters and Tier B multi-state statutory data brokers.`,
    activeNav: "directory",
    canonicalPath: "/directory.html",
    bodyHtml,
    totals,
  });
}

function renderShieldPage(totals) {
  const bodyHtml = `
    <section class="page-hero page-hero-compact">
      <div class="container">
        <div class="eyebrow">Direct Non-Broker Defenses · Official HTTPS-Only Portals</div>
        <h1>${totals.privacyShield} Direct Defenses</h1>
        <p class="lead">
          People-search brokers are only half of personal exposure. Use these official, verified HTTPS portals to freeze all 5 credit bureaus, de-index results from Google &amp; Bing, opt out of biometric facial search, stop prescreened offers &amp; junk mail, and protect minors or survivors.
        </p>
        <div class="callout shield-vault-note">
          <strong>Want encrypted completion tracking?</strong> This public page is a read-only reference directory with zero browser tracking. To track completed defenses inside your AES-256-GCM household vault (and generate Protected Consumer minor freeze letters), open <strong>Direct Defenses</strong> inside your self-hosted <a href="./docs.html">Abrogare app</a>.
        </div>
      </div>
    </section>

    <section class="section section-compact">
      <div class="container">
        <div id="shield-pills" class="pill-bar" role="group" aria-label="Filter by category"></div>
        <div id="shield-grid" class="shield-grid" aria-live="polite"></div>
      </div>
    </section>
  `;

  return renderLayout({
    title: `${totals.privacyShield} Direct Defenses — Abrogare`,
    description: `Free, official HTTPS-only privacy defense reference covering credit freezes, search de-indexing, biometric opt-outs, junk mail, specialty bureaus, and minor protections.`,
    activeNav: "shield",
    canonicalPath: "/shield.html",
    bodyHtml,
    totals,
  });
}

function renderComparePage(totals) {
  const bodyHtml = `
    <section class="page-hero">
      <div class="container">
        <div class="eyebrow">Threat-Model Comparison · Principles Over Marketing</div>
        <h1>How Abrogare's Architecture Differs</h1>
        <p class="lead">
          Data-removal tools fall into three distinct architectural models. Here is an honest look at how Abrogare's search-first, observed-only local engine compares against commercial removal subscriptions and email-blast self-hosted scripts — including where trade-offs remain.
        </p>
      </div>
    </section>

    <section class="section">
      <div class="container">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Architectural Dimension</th>
                <th class="col-highlight">Abrogare (Search-First Local FOSS)</th>
                <th>Commercial Removal Subscriptions</th>
                <th>Email-Blast Self-Hosted Tools</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>Price &amp; License</strong></td>
                <td class="col-highlight">$0 forever · Copyleft AGPL-3.0</td>
                <td>$80–$300+/yr recurring · Proprietary</td>
                <td>$0 · Open-source</td>
              </tr>
              <tr>
                <td><strong>Where Your PII Lives</strong></td>
                <td class="col-highlight">AES-256-GCM local vault + optional BYO E2EE sync (Folder / WebDAV / S3)</td>
                <td>Vendor's central cloud database</td>
                <td>Local machine / SQLite</td>
              </tr>
              <tr>
                <td><strong>Search-First Verification</strong></td>
                <td class="col-highlight">Yes — searches with minimal fields first; never contacts searchable brokers that don't list you</td>
                <td>Mixed (many mass-email full broker lists; some scan on higher tiers)</td>
                <td>No — sends deletion emails across an entire list blindly</td>
              </tr>
              <tr>
                <td><strong>Anti-Enrichment (Observed-Only Gate)</strong></td>
                <td class="col-highlight">Structurally enforced — withholds unlisted addresses, DOBs, phones, &amp; relatives</td>
                <td>Typically sends full user-verified profile</td>
                <td>Typically sends full configured profile</td>
              </tr>
              <tr>
                <td><strong>Built-In Broker Coverage</strong></td>
                <td class="col-highlight">${totals.total} (${totals.tierA} Tier A people-search + ${totals.tierB} CA/TX/OR statutory registries)</td>
                <td>~100–600 depending on paid tier</td>
                <td>Static curated email lists</td>
              </tr>
              <tr>
                <td><strong>Local Challenge Handling</strong></td>
                <td class="col-highlight">In-process ONNX reCAPTCHA v2 + local Chromium solver (zero paid CAPTCHA farms)</td>
                <td>Vendor-managed / human operators</td>
                <td>Not applicable (email-only)</td>
              </tr>
              <tr>
                <td><strong>Verification &amp; Escalation</strong></td>
                <td class="col-highlight">Automated re-scan + AES-256-GCM before/after PNG proofs + printable AG/CPPA complaints</td>
                <td>Vendor dashboard / PDF reports</td>
                <td>IMAP reply tracking &amp; timed follow-ups</td>
              </tr>
              <tr>
                <td><strong>Direct Non-Broker Defenses</strong></td>
                <td class="col-highlight">${totals.privacyShield} built-in modules + Protected Consumer minor freeze letters</td>
                <td>Limited or paid add-ons</td>
                <td>Not built-in</td>
              </tr>
              <tr>
                <td><strong>Setup Effort Today</strong></td>
                <td class="col-highlight">Self-hosted Docker container (native Tauri desktop installer queued next)</td>
                <td>Web signup in 5 minutes</td>
                <td>CLI / Docker setup</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="section-head" style="margin-top: 2.5rem;">
          <h2>Honest Trade-Offs (When NOT to Pick Abrogare Yet)</h2>
          <p>Credibility matters more than polish. Here is where Abrogare still expects real user agency:</p>
        </div>
        <div class="card-grid">
          <article class="card">
            <h3>1. Docker / Self-Hosting Required Today</h3>
            <p>If you want a 1-click macOS or Windows desktop installer without Docker, wait for our upcoming native Tauri desktop wrapper or run Abrogare in Docker on any workstation or home server.</p>
          </article>
          <article class="card">
            <h3>2. Bring Your Own Email for Automation</h3>
            <p>Zero-credential <code>mailto:</code> and Copy work immediately. Fully unattended SMTP sending and IMAPS reply triage require your own email provider (Purelymail, Migadu, Fastmail, or custom TLS SMTP/IMAPS).</p>
          </article>
          <article class="card">
            <h3>3. No Human Concierge for Phone/ID Brokers</h3>
            <p>When a broker deliberately imposes a phone verification or government-ID dark pattern, Abrogare fails closed, routes it to your Action Queue, and refuses to upload your ID automatically.</p>
          </article>
        </div>
      </div>
    </section>
  `;

  return renderLayout({
    title: "Architecture Comparison — Abrogare",
    description: "Honest architectural comparison of Abrogare's search-first, observed-only local engine against commercial removal subscriptions and email-blast tools.",
    activeNav: "compare",
    canonicalPath: "/compare.html",
    bodyHtml,
    totals,
  });
}

function renderDocsPage(totals) {
  const composeSnippet = [
    "# 1. Download compose.yml and .env.example",
    `curl -fsSLO ${REPO_URL.replace("github.com", "raw.githubusercontent.com")}/main/compose.yml`,
    `curl -fsSL ${REPO_URL.replace("github.com", "raw.githubusercontent.com")}/main/.env.example -o .env`,
    "",
    "# 2. Launch the CIS-hardened Web UI (HTTPS by default on loopback)",
    "docker compose up -d",
    "",
    "# 3. Optional: enable internal-only FlareSolverr sidecar (defaults to LOG_LEVEL=error, LOG_HTML=false)",
    "docker compose --profile flaresolverr up -d",
  ].join("\n");

  const bodyHtml = `
    <section class="page-hero">
      <div class="container">
        <div class="eyebrow">Self-Hosting · Threat Model · Zero-Tracker Policy</div>
        <h1>Self-Hosting, Security &amp; Privacy</h1>
        <p class="lead">
          Abrogare runs entirely on your own hardware. This website exists only to publish documentation, the open ${totals.total}-broker directory, and the ${totals.privacyShield}-module Privacy Shield — never to host your data.
        </p>
      </div>
    </section>

    <section class="section">
      <div class="container">
        <div class="section-head">
          <h2>Docker Quick-Start</h2>
          <p>Runs anywhere Docker runs — Linux servers, Docker Desktop, Rancher Desktop, Podman, Proxmox, or home appliances. Multi-architecture (<code>linux/amd64</code> and <code>linux/arm64</code>) images are built from source in GitHub Actions, scanned with Trivy, attested with SLSA Build Provenance, and signed with keyless Sigstore Cosign.</p>
        </div>
        <div class="code-box">
          <div class="code-header">
            <span>shell · loopback-bound HTTPS container</span>
            <button class="copy-btn" type="button" data-copy-target="docs-compose">Copy</button>
          </div>
          <pre id="docs-compose">${escapeHtml(composeSnippet)}</pre>
        </div>

        <div class="card-grid" style="margin-top: 1.5rem;">
          <article class="card">
            <h3>Container &amp; Runtime Hardening</h3>
            <p><strong>CIS Docker Benchmark defaults:</strong> non-root user, <code>cap_drop: [ALL]</code>, <code>read_only: true</code> root filesystem with <code>noexec,nosuid</code> <code>/tmp</code>, <code>no-new-privileges:true</code>, and loopback port binding by default.</p>
            <p><strong>Encrypted at rest &amp; in transit:</strong> AES-256-GCM + OWASP scrypt vault, HTTPS by default (<code>ABROGARE_TLS=auto</code> or custom CA/Let's Encrypt certs), strict CSP + Origin enforcement, and <code>LOG_LEVEL=error</code> + <code>LOG_HTML=false</code> on solver sidecars so search URLs never leak into container logs.</p>
          </article>
          <article class="card">
            <h3>Bring-Your-Own Zero-Knowledge E2EE Sync</h3>
            <p><strong>No Abrogare cloud server, ever.</strong> Sync AES-256-GCM + OWASP scrypt encrypted snapshots across your own devices using a <strong>Syncthing / iCloud / SMB folder</strong>, <strong>WebDAV</strong> (Nextcloud, Fastmail, OwnCloud), or <strong>S3-compatible object storage</strong> (Cloudflare R2, Backblaze B2, MinIO, AWS S3) via pure-Node SigV4.</p>
            <p>Envelope revision metadata is bound as GCM Additional Authenticated Data (AAD) so untrusted storage cannot forge or roll back snapshots, and Ed25519 signed catalog manifests verify broker updates offline.</p>
          </article>
          <article class="card">
            <h3>This Website's Privacy Policy (abrogare.org)</h3>
            <p><strong>Zero tracking, period.</strong> This site is 100% static HTML, CSS, and JavaScript built directly from the open repository and served via GitHub Pages.</p>
            <p>It sets <strong>zero cookies</strong>, loads <strong>zero external scripts, fonts, or CDNs</strong>, runs <strong>zero analytics</strong>, and makes <strong>zero outbound network requests</strong>. Your Direct Defenses ledger progress and theme choice stay exclusively in your browser's local storage.</p>
          </article>
        </div>

        <div class="section-head" style="margin-top: 2.4rem;">
          <h2>Canonical Documentation &amp; Community</h2>
        </div>
        <div class="card-grid">
          <article class="card">
            <h3>Architecture &amp; Threat Model</h3>
            <p>Read the full trust boundaries, anti-enrichment invariants, and anti-bot vs. paywall policy.</p>
            <a class="btn btn-secondary btn-sm" href="${REPO_URL}/blob/main/THREAT_MODEL.md" target="_blank" rel="noopener noreferrer">THREAT_MODEL.md ↗</a>
          </article>
          <article class="card">
            <h3>Privacy Compliance Matrix</h3>
            <p>CalPrivacy / CPPA, California Delete Act (SB 362 / AB 883), DROP, and 27 statutory jurisdictions.</p>
            <a class="btn btn-secondary btn-sm" href="${REPO_URL}/blob/main/docs/PRIVACY_COMPLIANCE.md" target="_blank" rel="noopener noreferrer">PRIVACY_COMPLIANCE.md ↗</a>
          </article>
          <article class="card">
            <h3>Community &amp; Security Reporting</h3>
            <p>Ask setup questions in GitHub Discussions, contribute adapters, or report security issues privately.</p>
            <div class="badge-row">
              <a class="btn btn-secondary btn-sm" href="${REPO_URL}/discussions" target="_blank" rel="noopener noreferrer">Discussions ↗</a>
              <a class="btn btn-secondary btn-sm" href="${REPO_URL}/security/advisories/new" target="_blank" rel="noopener noreferrer">Private Advisory ↗</a>
            </div>
          </article>
        </div>
      </div>
    </section>
  `;

  return renderLayout({
    title: "Self-Hosting, Security & Privacy — Abrogare",
    description: "Run Abrogare locally in Docker with CIS hardening, default HTTPS, and zero central PII server.",
    activeNav: "docs",
    canonicalPath: "/docs.html",
    bodyHtml,
    totals,
  });
}

function renderNotFoundPage(totals) {
  const bodyHtml = `
    <section class="hero">
      <div class="container">
        <div class="eyebrow">404 · Page Not Found</div>
        <h1>That page isn't here.</h1>
        <p class="lead">The page you requested does not exist on abrogare.org. Jump back home or search the ${totals.total}-broker directory.</p>
        <div class="cta-row">
          <a class="btn btn-primary" href="./index.html">Back to Home</a>
          <a class="btn btn-secondary" href="./directory.html">Open Broker Directory</a>
        </div>
      </div>
    </section>
  `;
  return renderLayout({
    title: "Page Not Found — Abrogare",
    description: "The requested page was not found on abrogare.org.",
    activeNav: "",
    canonicalPath: "/404.html",
    bodyHtml,
    totals,
  });
}

/**
 * Build the complete static website bundle from compiled @abrogare/core.
 *
 * @param {{ outputDir?: string }} [options]
 */
export async function buildSite(options = {}) {
  const outputDir = resolve(options.outputDir || DEFAULT_OUT_DIR);
  const coreEntryPath = resolve(REPO_ROOT, "packages/core/dist/index.js");
  if (!existsSync(coreEntryPath)) {
    throw new Error(
      `Compiled @abrogare/core not found at ${coreEntryPath}. Run 'npm run build --workspace=@abrogare/core' first.`,
    );
  }

  const core = await import(pathToFileURL(coreEntryPath).href);
  const adapters = core.listBrokerAdapters();
  const tierBSnapshot = core.loadBundledTierBCatalog();
  const privacyShieldModules = core.PRIVACY_SHIELD_MODULES;
  const jurisdictions = core.listJurisdictions();

  const LIVE_SEARCH_CAPABILITIES = new Set([
    "working",
    "requires_flaresolverr",
    "requires_turnstile_solver",
  ]);

  const tierABrokers = adapters.map((adapter) => {
    const optOutUrl = sanitizePublicHttpsUrl(adapter.optOutUrl || adapter.searchUrl);
    const liveSearchable = LIVE_SEARCH_CAPABILITIES.has(adapter.searchCapability);
    const cascadeFamily = adapter.sharedPortalFamily?.portalName || null;
    const removalPaths = [];
    if (liveSearchable) removalPaths.push("Automated search");
    if (adapter.optOutCapability === "automated") removalPaths.push("automated opt-out");
    else if (optOutUrl) removalPaths.push("guided opt-out portal");
    if (adapter.complianceEmail) removalPaths.push("statutory deletion email");
    if (cascadeFamily) removalPaths.push(`cascade via ${cascadeFamily}`);
    return {
      id: adapter.brokerId,
      tier: "A",
      name: adapter.brokerName,
      category: "people_search",
      domain: extractDomain(optOutUrl || sanitizePublicHttpsUrl(adapter.searchUrl)),
      optOutUrl,
      liveSearchable,
      searchCapability: adapter.searchCapability || "blocked_manual",
      optOutCapability: adapter.optOutCapability || "manual_only",
      hasComplianceEmail: Boolean(adapter.complianceEmail),
      cascadeFamily,
      removalSummary:
        removalPaths.length > 0
          ? removalPaths.join(" · ")
          : "Manual verification / offline check",
      registryStates: [],
      collectsChildData: false,
      reportedBreach: false,
    };
  });

  const tierBBrokers = (tierBSnapshot.entries || []).map((entry) => {
    const firstWebsite = Array.isArray(entry.websites) ? entry.websites[0] : null;
    const optOutUrl =
      sanitizePublicHttpsUrl(entry.privacyUrl) || sanitizePublicHttpsUrl(firstWebsite);
    const states = Array.isArray(entry.registries)
      ? [...new Set(entry.registries.map((s) => String(s || "").toUpperCase()).filter(Boolean))].sort()
      : [];
    const hasEmail = Boolean(entry.complianceEmail);
    const b2bPaths = [];
    if (hasEmail) b2bPaths.push("Statutory deletion email");
    if (states.includes("CA")) b2bPaths.push("CA DROP eligible");
    if (optOutUrl) b2bPaths.push("privacy portal");
    return {
      id: entry.id,
      tier: "B",
      name: entry.name,
      category: "statutory_registry",
      domain: extractDomain(optOutUrl),
      optOutUrl,
      liveSearchable: false,
      searchCapability: "registry_only",
      optOutCapability: hasEmail ? "email_optout" : "manual_only",
      hasComplianceEmail: hasEmail,
      cascadeFamily: null,
      removalSummary:
        b2bPaths.length > 0
          ? `B2B registry — ${b2bPaths.join(" · ")}`
          : "B2B state registry entry",
      registryStates: states,
      collectsChildData: Boolean(entry.txDisclosures?.dataOfKnownChild),
      reportedBreach: Number(entry.txDisclosures?.securityBreaches || 0) > 0,
    };
  });

  const allBrokers = [...tierABrokers, ...tierBBrokers].sort((a, b) => {
    if (a.tier !== b.tier) return a.tier === "A" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const sanitizedShieldModules = privacyShieldModules.map((mod) => {
    const safeUrl = sanitizePublicHttpsUrl(mod.officialUrl);
    if (!safeUrl) {
      throw new Error(`Invalid non-HTTPS Privacy Shield URL on module '${mod.id}'`);
    }
    return {
      id: mod.id,
      category: mod.category,
      title: mod.title,
      summary: mod.summary,
      officialUrl: safeUrl,
      estimatedMinutes: mod.estimatedMinutes,
      cost: mod.cost,
      costNote: mod.costNote || null,
      cautionNote: mod.cautionNote || null,
      stateScope: mod.stateScope || null,
      recommendedReviewDays: mod.recommendedReviewDays || null,
    };
  });

  const tierASearchCounts = {
    live_searchable: 0,
    family_cascade_or_paywalled: 0,
    waf_or_captcha_gated: 0,
    offline: 0,
  };
  for (const adapter of adapters) {
    tierASearchCounts[classifyTierASearchability(adapter)]++;
  }

  const totals = {
    tierA: tierABrokers.length,
    tierALiveSearchable: tierASearchCounts.live_searchable,
    tierAFamilyOrPaywalled: tierASearchCounts.family_cascade_or_paywalled,
    tierAWafOrCaptcha: tierASearchCounts.waf_or_captcha_gated,
    tierAOffline: tierASearchCounts.offline,
    tierAActivePublicSearch: tierASearchCounts.live_searchable + tierASearchCounts.waf_or_captcha_gated,
    tierAComplianceEmail: tierABrokers.filter((b) => b.hasComplianceEmail).length,
    tierB: tierBBrokers.length,
    total: allBrokers.length,
    privacyShield: sanitizedShieldModules.length,
    jurisdictions: jurisdictions.length,
  };

  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(join(outputDir, "assets"), { recursive: true });
  mkdirSync(join(outputDir, "data"), { recursive: true });
  mkdirSync(join(outputDir, ".well-known"), { recursive: true });

  const filesWritten = [];
  const writeArtifact = (relPath, content) => {
    const dest = join(outputDir, relPath);
    writeFileSync(dest, content, "utf8");
    filesWritten.push(relPath);
  };

  for (const assetName of ["site.css", "site.js", "favicon.svg"]) {
    copyFileSync(join(ASSETS_SRC_DIR, assetName), join(outputDir, "assets", assetName));
    filesWritten.push(`assets/${assetName}`);
  }

  writeArtifact(
    "data/brokers.json",
    `${JSON.stringify({ totals, brokers: allBrokers }, null, 2)}\n`,
  );
  writeArtifact(
    "data/privacy-shield.json",
    `${JSON.stringify({ totalModules: sanitizedShieldModules.length, modules: sanitizedShieldModules }, null, 2)}\n`,
  );

  writeArtifact("index.html", renderIndexPage(totals));
  writeArtifact("directory.html", renderDirectoryPage(totals));
  writeArtifact("shield.html", renderShieldPage(totals));
  writeArtifact("compare.html", renderComparePage(totals));
  writeArtifact("docs.html", renderDocsPage(totals));
  writeArtifact("404.html", renderNotFoundPage(totals));
  writeArtifact("CNAME", "abrogare.org\n");
  writeArtifact("robots.txt", `User-agent: *\nAllow: /\n\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`);
  writeArtifact(
    ".well-known/security.txt",
    [
      `Contact: ${REPO_URL}/security/advisories/new`,
      `Policy: ${REPO_URL}/blob/main/SECURITY.md`,
      `Canonical: ${SITE_ORIGIN}/.well-known/security.txt`,
      "Preferred-Languages: en",
      "Expires: 2027-12-18T00:00:00.000Z",
      "",
    ].join("\n"),
  );

  const sitemapUrls = ["/", "/directory.html", "/shield.html", "/compare.html", "/docs.html"];
  const sitemapXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...sitemapUrls.map((u) => `  <url><loc>${SITE_ORIGIN}${u}</loc></url>`),
    "</urlset>",
    "",
  ].join("\n");
  writeArtifact("sitemap.xml", sitemapXml);

  return {
    outputDir,
    tierACount: totals.tierA,
    tierALiveSearchableCount: totals.tierALiveSearchable,
    tierAComplianceEmailCount: totals.tierAComplianceEmail,
    tierBCount: totals.tierB,
    totalBrokerCount: totals.total,
    privacyShieldCount: totals.privacyShield,
    jurisdictionCount: totals.jurisdictions,
    filesWritten,
  };
}

// CLI entry point when invoked directly (`node scripts/build-site.mjs`)
const isDirectRun =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  const outIdx = process.argv.indexOf("--out");
  const outDir = outIdx >= 0 && process.argv[outIdx + 1] ? process.argv[outIdx + 1] : undefined;
  const result = await buildSite({ outputDir: outDir });
  console.log(
    `Built abrogare.org static site to ${result.outputDir} (${result.filesWritten.length} files; ${result.totalBrokerCount} brokers; ${result.privacyShieldCount} Privacy Shield modules).`,
  );
}
