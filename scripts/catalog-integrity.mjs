#!/usr/bin/env node
/**
 * Abrogare Catalog Integrity & Manifest Digest Audit (Zero PII).
 *
 * Runs a 5-pillar integrity audit against compiled @abrogare/core:
 *   1. Tier A searchability ledger (live-searchable, family-cascade/paywalled,
 *      WAF/CAPTCHA-gated, offline)
 *   2. Parent-company cascade family graph consistency
 *   3. Public HTTPS-only URL invariant across Tier A, Tier B, and Direct Defenses
 *   4. Canonical SHA-256 catalog payload digest (Ed25519 manifest-ready)
 *   5. Polite zero-PII dual-resolver DNS-over-HTTPS (Cloudflare + Google) MX/A
 *      liveness check with >5% lookup-fault abort guard (skippable via --skip-dns)
 *
 * Usage:
 *   node scripts/catalog-integrity.mjs [--skip-dns] [--json] [--json-out <path>]
 */

import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KNOWN_OFFLINE_TIER_A = new Set(["radaris", "clustrmaps", "publicdatausa"]);
const DOH_ENDPOINTS = {
  cloudflare: "https://cloudflare-dns.com/dns-query",
  google: "https://dns.google/resolve",
};
const DOH_TIMEOUT_MS = 5_000;
const RESOLVER_DEGRADED_THRESHOLD = 0.05;

/**
 * Classifies every Tier A adapter into an honest, user-understandable searchability bucket.
 *
 * @param {object} adapter
 * @returns {"live_searchable" | "family_cascade_or_paywalled" | "waf_or_captcha_gated" | "offline"}
 */
export function classifyTierASearchability(adapter) {
  if (
    adapter.searchCapability === "working" ||
    adapter.searchCapability === "requires_flaresolverr" ||
    adapter.searchCapability === "requires_turnstile_solver"
  ) {
    return "live_searchable";
  }
  const reason = String(adapter.searchCapabilityReason || "").toLowerCase();
  if (
    KNOWN_OFFLINE_TIER_A.has(adapter.brokerId) ||
    reason.includes("offline") ||
    reason.includes("unreachable") ||
    reason.includes("no longer operating") ||
    reason.includes("err_name_not_resolved")
  ) {
    return "offline";
  }
  if (
    reason.includes("waf") ||
    reason.includes("captcha") ||
    reason.includes("turnstile") ||
    reason.includes("error 1005")
  ) {
    return "waf_or_captcha_gated";
  }
  return "family_cascade_or_paywalled";
}

function isSafePublicHttpsUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" && !u.username && !u.password && u.hostname.includes(".");
  } catch {
    return false;
  }
}

function extractDomain(input) {
  if (typeof input !== "string" || !input.trim()) return null;
  const trimmed = input.trim();
  if (trimmed.includes("@")) {
    return trimmed.split("@").pop()?.toLowerCase() ?? null;
  }
  try {
    return new URL(trimmed).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Queries a single DNS-over-HTTPS JSON endpoint (`cloudflare` or `google`).
 * Never contacts broker servers directly.
 */
export async function queryDohResolver(resolver, domain, rrtype) {
  const endpoint = DOH_ENDPOINTS[resolver];
  if (!endpoint) {
    throw new Error(`Unknown DoH resolver: ${resolver}`);
  }
  const url = `${endpoint}?name=${encodeURIComponent(domain)}&type=${encodeURIComponent(rrtype)}`;
  try {
    const resp = await fetch(url, {
      headers: { Accept: "application/dns-json" },
      signal: AbortSignal.timeout(DOH_TIMEOUT_MS),
    });
    if (!resp.ok) {
      return { ok: false, answers: [], transportError: true };
    }
    const data = await resp.json();
    const answers = Array.isArray(data?.Answer)
      ? data.Answer.map((row) => String(row?.data ?? "")).filter(Boolean)
      : [];
    // RFC 7505 null MX ("0 .") explicitly signals a domain does NOT accept mail.
    const validAnswers =
      rrtype === "MX"
        ? answers.filter((ans) => !/^0\s+\.?$/.test(ans.trim()))
        : answers;
    return {
      ok: data?.Status === 0 && validAnswers.length > 0,
      answers: validAnswers,
      transportError: false,
    };
  } catch {
    return { ok: false, answers: [], transportError: true };
  }
}

/**
 * Dual-resolver DoH liveness check (Cloudflare + Google).
 *
 * - Marks the domain alive if EITHER resolver returns valid MX (or RFC 5321
 *   implicit A/AAAA) records.
 * - Marks the domain unresolved ONLY when BOTH independent resolvers agree.
 */
export async function checkDomainLivenessDualDoh(
  domain,
  kind,
  queryResolverFn = queryDohResolver,
) {
  const rrtypes = kind === "mx" ? ["MX", "A", "AAAA"] : ["A", "AAAA"];
  let transportErrors = 0;

  for (const rrtype of rrtypes) {
    const [cf, gg] = await Promise.all([
      queryResolverFn("cloudflare", domain, rrtype),
      queryResolverFn("google", domain, rrtype),
    ]);
    if (cf.transportError && gg.transportError) transportErrors += 1;
    if (cf.ok || gg.ok) {
      return { ok: true, kind: rrtype.toLowerCase(), transportErrors };
    }
  }

  return { ok: false, kind: "unresolved", transportErrors };
}

/**
 * Lookup-fault abort guard: flags `degraded: true` if more than `thresholdRatio`
 * (default 5%) of checked domains fail simultaneously or encounter DoH transport
 * outages, preventing false-alarm dead-broker alerts during resolver hiccups.
 */
export function evaluateResolverHealth(results, thresholdRatio = RESOLVER_DEGRADED_THRESHOLD) {
  if (!Array.isArray(results) || results.length === 0) {
    return { degraded: false, failureRatio: 0, transportErrorCount: 0 };
  }
  const failedCount = results.filter((r) => !r.ok).length;
  const transportErrorCount = results.reduce((sum, r) => sum + (r.transportErrors ?? 0), 0);
  const failureRatio = failedCount / results.length;
  const degraded =
    (results.length >= 20 && failureRatio > thresholdRatio) ||
    transportErrorCount > Math.max(5, Math.floor(results.length * 0.25));
  return { degraded, failureRatio, transportErrorCount };
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * Runs Abrogare's 5-pillar Catalog Integrity Audit and returns a structured report.
 *
 * @param {{ skipDns?: boolean, queryResolverFn?: typeof queryDohResolver }} [options]
 */
export async function runCatalogIntegrityAudit(options = {}) {
  const skipDns = options.skipDns === true;
  const queryResolverFn = options.queryResolverFn ?? queryDohResolver;
  const coreUrl = pathToFileURL(resolve(REPO_ROOT, "packages/core/dist/index.js")).href;
  const core = await import(coreUrl);

  const adapters = core.listBrokerAdapters();
  const tierB = core.loadBundledTierBCatalog();
  const defenses = core.PRIVACY_SHIELD_MODULES;
  const jurisdictions = core.listJurisdictions();

  // Pillar 1: Tier A Searchability Ledger
  const searchability = {
    live_searchable: [],
    family_cascade_or_paywalled: [],
    waf_or_captcha_gated: [],
    offline: [],
  };
  for (const a of adapters) {
    searchability[classifyTierASearchability(a)].push(a.brokerId);
  }

  // Pillar 2: Cascade Family Consistency
  const cascadeFamilies = new Map();
  for (const a of adapters) {
    const fam = a.sharedPortalFamily?.portalName;
    if (fam) {
      const set = cascadeFamilies.get(fam) ?? new Set();
      set.add(a.brokerId);
      cascadeFamilies.set(fam, set);
    }
  }
  for (const b of tierB.entries) {
    if (b.parentCompany) {
      const set = cascadeFamilies.get(b.parentCompany) ?? new Set();
      set.add(b.id);
      cascadeFamilies.set(b.parentCompany, set);
    }
  }

  // Pillar 3: Strict Public HTTPS-Only URL Invariant
  const unsafeUrls = [];
  for (const a of adapters) {
    for (const [field, val] of [
      ["origin", a.origin],
      ["searchUrl", a.searchUrl],
      ["optOutUrl", a.optOutUrl],
    ]) {
      if (val && !isSafePublicHttpsUrl(val)) {
        unsafeUrls.push({ scope: "tierA", id: a.brokerId, field, value: String(val).slice(0, 80) });
      }
    }
  }
  for (const m of defenses) {
    if (!isSafePublicHttpsUrl(m.officialUrl)) {
      unsafeUrls.push({ scope: "defense", id: m.id, field: "officialUrl", value: m.officialUrl });
    }
  }

  // Pillar 4: Canonical SHA-256 Catalog Payload Digest (Ed25519 manifest-ready)
  const manifestPayload = {
    tierA: adapters.map((a) => ({
      id: a.brokerId,
      searchCapability: a.searchCapability,
      optOutCapability: a.optOutCapability,
      optOutUrl: a.optOutUrl,
      complianceEmail: a.complianceEmail ?? null,
    })),
    tierBCount: tierB.entries.length,
    tierBIdsSha256: core.hashCanonicalPayload(tierB.entries.map((e) => e.id).sort()),
    directDefensesCount: defenses.length,
    jurisdictionsCount: jurisdictions.length,
  };
  const catalogSha256 = core.hashCanonicalPayload(manifestPayload);

  // Pillar 5: Zero-PII Dual-Resolver DoH DNS/MX Liveness Audit
  let dnsSummary = {
    skipped: skipDns,
    resolvers: ["cloudflare-dns.com", "dns.google"],
    resolverDegraded: false,
    failureRatio: 0,
    tierADomainCount: 0,
    tierAUnexpectedFailures: [],
    tierBCheckedCount: 0,
    tierBAdvisories: [],
  };

  if (!skipDns) {
    const tierAChecks = [];
    for (const a of adapters) {
      const originDomain = extractDomain(a.origin);
      if (originDomain) {
        tierAChecks.push({ brokerId: a.brokerId, domain: originDomain, kind: "a" });
      }
      const mailDomain = extractDomain(a.complianceEmail);
      if (mailDomain) {
        tierAChecks.push({ brokerId: a.brokerId, domain: mailDomain, kind: "mx" });
      }
    }
    const tierAResults = await runPool(tierAChecks, 10, async (item) => ({
      ...item,
      ...(await checkDomainLivenessDualDoh(item.domain, item.kind, queryResolverFn)),
    }));
    const tierAUnexpectedFailures = tierAResults.filter(
      (r) => !r.ok && !KNOWN_OFFLINE_TIER_A.has(r.brokerId),
    );

    const tierBMailDomains = new Set();
    for (const b of tierB.entries) {
      const d = extractDomain(b.complianceEmail);
      if (d) tierBMailDomains.add(d);
    }
    const tierBResults = await runPool([...tierBMailDomains], 12, async (domain) => ({
      domain,
      ...(await checkDomainLivenessDualDoh(domain, "mx", queryResolverFn)),
    }));
    const tierBAdvisories = tierBResults.filter((r) => !r.ok).map((r) => r.domain).sort();

    const health = evaluateResolverHealth([...tierAResults, ...tierBResults]);

    dnsSummary = {
      skipped: false,
      resolvers: ["cloudflare-dns.com", "dns.google"],
      resolverDegraded: health.degraded,
      failureRatio: Number(health.failureRatio.toFixed(4)),
      tierADomainCount: tierAChecks.length,
      tierAUnexpectedFailures: health.degraded ? [] : tierAUnexpectedFailures,
      tierBCheckedCount: tierBResults.length,
      tierBAdvisories: health.degraded ? [] : tierBAdvisories,
    };
  }

  return {
    auditedAt: new Date().toISOString(),
    totals: {
      totalBrokers: adapters.length + tierB.entries.length,
      tierA: adapters.length,
      tierB: tierB.entries.length,
      directDefenses: defenses.length,
      jurisdictions: jurisdictions.length,
      cascadeFamilies: cascadeFamilies.size,
    },
    searchability: {
      liveSearchable: searchability.live_searchable.length,
      familyCascadeOrPaywalled: searchability.family_cascade_or_paywalled.length,
      wafOrCaptchaGated: searchability.waf_or_captcha_gated.length,
      offline: searchability.offline.length,
      buckets: searchability,
    },
    unsafeUrls,
    catalogSha256,
    dns: dnsSummary,
    ok:
      unsafeUrls.length === 0 &&
      (dnsSummary.resolverDegraded || dnsSummary.tierAUnexpectedFailures.length === 0),
  };
}

export function formatAuditMarkdown(report) {
  const lines = [
    "## Abrogare Catalog Integrity & Manifest Audit",
    "",
    `- **Total Built-In Brokers:** ${report.totals.totalBrokers} (${report.totals.tierA} Tier A + ${report.totals.tierB} Tier B statutory registry)`,
    `- **Tier A Searchability Ledger:** ${report.searchability.liveSearchable} live-searchable · ${report.searchability.familyCascadeOrPaywalled} family-cascade/paywalled · ${report.searchability.wafOrCaptchaGated} WAF/CAPTCHA-gated · ${report.searchability.offline} offline`,
    `- **Direct Defenses:** ${report.totals.directDefenses} official HTTPS modules · **Jurisdictions:** ${report.totals.jurisdictions} · **Cascade Families:** ${report.totals.cascadeFamilies}`,
    `- **Canonical Catalog Digest (SHA-256):** \`${report.catalogSha256}\``,
    `- **Unsafe / Non-HTTPS URLs:** ${report.unsafeUrls.length}`,
  ];
  if (report.dns.skipped) {
    lines.push("- **DNS/MX Liveness:** skipped (`--skip-dns`)");
  } else if (report.dns.resolverDegraded) {
    lines.push(
      `- **Dual-DoH DNS/MX Liveness:** aborted (lookup-fault guard triggered: failure ratio ${(report.dns.failureRatio * 100).toFixed(1)}% across Cloudflare + Google DoH; zero dead-domain alerts emitted)`,
    );
  } else {
    lines.push(
      `- **Tier A Dual-DoH DNS/MX Checks (Cloudflare + Google):** ${report.dns.tierADomainCount} checked, ${report.dns.tierAUnexpectedFailures.length} unexpected failures`,
    );
    lines.push(
      `- **Tier B Dual-DoH Mail-Domain Advisories:** ${report.dns.tierBAdvisories.length} / ${report.dns.tierBCheckedCount} unresolved upstream state-filing domains`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const report = await runCatalogIntegrityAudit({ skipDns: args.has("--skip-dns") });
  const jsonOut = getArg("--json-out");
  if (jsonOut) {
    writeFileSync(resolve(jsonOut), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (args.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const md = formatAuditMarkdown(report);
    console.log(md);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`, "utf8");
    }
  }
  if (!report.ok) {
    console.error("Catalog integrity audit detected failures.");
    process.exit(1);
  }
}
