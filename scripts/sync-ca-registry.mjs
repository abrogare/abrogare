#!/usr/bin/env node
/**
 * Incremental California CPPA registry sync & hand-kept state snapshot staleness
 * checker (Spec 025, Zero PII).
 *
 * - Politely refreshes California CPPA `registry.csv` using `If-Modified-Since`
 *   while losslessly preserving committed TX / OR / VT entries and source metadata.
 * - Enforces `includeNonRoleEmails: false` (zero personal emails in git) and a
 *   fail-closed 50% broker-drop sanity guard against truncated/HTML upstream pages.
 * - Checks hand-kept registry snapshot age (TX, OR, plus VT on/after 2027-01-01)
 *   so maintainers get a single reminder issue instead of fragile portal scraping.
 *
 * Usage:
 *   node scripts/sync-ca-registry.mjs --ca-fetch [--out <json>] [--diff-out <md>]
 *   node scripts/sync-ca-registry.mjs --ca-file <csv> [--out <json>] [--diff-out <md>]
 *   node scripts/sync-ca-registry.mjs --check-staleness [--max-age-days 45] [--today YYYY-MM-DD] [--json-out <json>]
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CATALOG_PATH = resolve(REPO_ROOT, "packages/core/data/master-broker-catalog.json");
const CPPA_CSV_URL = "https://www.cppa.ca.gov/data_broker_registry/registry.csv";
const DEFAULT_MAX_AGE_DAYS = 45;
const SANITY_MIN_RATIO = 0.5;

const coreUrl = pathToFileURL(resolve(REPO_ROOT, "packages/core/dist/index.js")).href;
const core = await import(coreUrl);

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

function canonicalFusedEntryFingerprint(entry) {
  return JSON.stringify({
    id: entry.id,
    registries: entry.registries ?? [],
    registryIds: entry.registryIds ?? {},
    name: entry.name,
    dba: [...(entry.dba ?? [])].sort(),
    websites: [...(entry.websites ?? [])].sort(),
    privacyUrl: entry.privacyUrl ?? null,
    complianceEmail: entry.complianceEmail ?? null,
    disclosures: entry.disclosures ?? {},
    regulated: entry.regulated ?? {},
    txDisclosures: entry.txDisclosures ?? null,
    orRegistration: entry.orRegistration ?? null,
    tierAAdapterIds: [...(entry.tierAAdapterIds ?? [])].sort(),
    priorityTier: entry.priorityTier ?? null,
    tags: [...(entry.tags ?? [])].sort(),
  });
}

function extractPreservedNonCaRecords(existingCatalog) {
  const txRecords = [];
  const orRecords = [];
  const vtRecords = [];

  for (const entry of existingCatalog.entries ?? []) {
    const ids = entry.registryIds ?? {};
    if (ids.tx) {
      txRecords.push({
        registrationNumber: ids.tx,
        name: entry.name,
        dba: [...(entry.dba ?? [])],
        websites: [...(entry.websites ?? [])],
        ...(entry.privacyUrl ? { privacyUrl: entry.privacyUrl } : {}),
        ...(entry.complianceEmail ? { complianceEmail: entry.complianceEmail } : {}),
        disclosures: entry.txDisclosures
          ? { ...entry.txDisclosures }
          : {
              dataOfKnownChild: Boolean(entry.disclosures?.minors),
              purchaserCredentialing: false,
              securityBreaches: 0,
            },
      });
    }
    if (ids.or) {
      orRecords.push({
        licenseNumber: ids.or,
        name: entry.name,
        dba: [...(entry.dba ?? [])],
        websites: [...(entry.websites ?? [])],
        registration: entry.orRegistration
          ? { ...entry.orRegistration }
          : { licenseNumber: ids.or },
      });
    }
    if (ids.vt) {
      vtRecords.push({
        registrationId: ids.vt,
        name: entry.name,
        dba: [...(entry.dba ?? [])],
        websites: [...(entry.websites ?? [])],
        ...(entry.privacyUrl ? { privacyUrl: entry.privacyUrl } : {}),
        ...(entry.complianceEmail ? { complianceEmail: entry.complianceEmail } : {}),
        minors: Boolean(entry.disclosures?.minors),
        securityBreaches: entry.txDisclosures?.securityBreaches ?? 0,
      });
    }
  }

  return { txRecords, orRecords, vtRecords };
}

/**
 * Incrementally refreshes California CPPA entries in `existingCatalog` from
 * `caCsvText` while preserving TX/OR/VT entries and source metadata losslessly.
 */
export function syncCaRegistrySnapshot({
  existingCatalog,
  caCsvText,
  caLastModified,
  today = new Date().toISOString().slice(0, 10),
}) {
  const existingCaEntries = (existingCatalog.entries ?? []).filter((e) =>
    (e.registries ?? []).includes("ca"),
  );
  const existingCaById = new Map();
  for (const entry of existingCaEntries) {
    const caId = entry.registryIds?.ca ?? entry.cppaBrokerId ?? entry.id.replace(/^cppa-/, "");
    existingCaById.set(caId, entry);
  }

  const parsedCa = core.parseCppaRegistryCsv(caCsvText, {
    includeNonRoleEmails: false,
    lastModified: caLastModified || today,
  });

  const previousCaCount = existingCaById.size;
  const nextCaCount = parsedCa.entries.length;
  if (previousCaCount > 0 && nextCaCount < Math.ceil(previousCaCount * SANITY_MIN_RATIO)) {
    throw new Error(
      `California CPPA sanity guard triggered: incoming CSV has ${nextCaCount} brokers vs ${previousCaCount} existing (<50%). Refusing to overwrite catalog.`,
    );
  }

  const { txRecords, orRecords, vtRecords } = extractPreservedNonCaRecords(existingCatalog);
  const prevSources = new Map((existingCatalog.sources ?? []).map((s) => [s.state, s]));
  const prevTx = prevSources.get("tx");
  const prevOr = prevSources.get("or");
  const prevVt = prevSources.get("vt");

  const fused = core.fuseMultiStateRegistries({
    caSnapshot: parsedCa,
    txRecords,
    orRecords,
    vtRecords,
    caLastModified: caLastModified || today,
    txLastModified: prevTx?.lastModified ?? existingCatalog.lastModified,
    orLastModified: prevOr?.lastModified ?? existingCatalog.lastModified,
    vtLastModified: prevVt?.lastModified ?? "2027-01-01",
    lastModified: today,
  });

  // Preserve original rawRecordCount on untouched hand-kept registries (raw CSV
  // files may include same-state deduplicated rows that aren't separate entries).
  for (const src of fused.sources ?? []) {
    if (src.state === "tx" && prevTx && typeof prevTx.rawRecordCount === "number") {
      src.rawRecordCount = prevTx.rawRecordCount;
    } else if (src.state === "or" && prevOr && typeof prevOr.rawRecordCount === "number") {
      src.rawRecordCount = prevOr.rawRecordCount;
    } else if (src.state === "vt" && prevVt && typeof prevVt.rawRecordCount === "number") {
      src.rawRecordCount = prevVt.rawRecordCount;
    }
  }

  // Compare fused-vs-existing so multi-state TX/OR enrichment on shared CA rows
  // never triggers spurious no-op diffs when the California CSV has not changed.
  const nextCaById = new Map();
  for (const entry of fused.entries) {
    if (!(entry.registries ?? []).includes("ca")) continue;
    const caId = entry.registryIds?.ca ?? entry.cppaBrokerId ?? entry.id.replace(/^cppa-/, "");
    nextCaById.set(caId, entry);
  }

  const addedCaIds = [];
  const removedCaIds = [];
  const updatedCaIds = [];

  for (const [caId, nextEntry] of nextCaById.entries()) {
    const prevEntry = existingCaById.get(caId);
    if (!prevEntry) {
      addedCaIds.push(caId);
    } else if (canonicalFusedEntryFingerprint(prevEntry) !== canonicalFusedEntryFingerprint(nextEntry)) {
      updatedCaIds.push(caId);
    }
  }
  for (const caId of existingCaById.keys()) {
    if (!nextCaById.has(caId)) {
      removedCaIds.push(caId);
    }
  }

  addedCaIds.sort();
  removedCaIds.sort();
  updatedCaIds.sort();

  const changed =
    addedCaIds.length > 0 || removedCaIds.length > 0 || updatedCaIds.length > 0;

  if (!changed) {
    return {
      changed: false,
      catalog: existingCatalog,
      diff: {
        addedCaIds,
        removedCaIds,
        updatedCaIds,
        previousCaCount,
        nextCaCount,
      },
    };
  }

  return {
    changed: true,
    catalog: fused,
    diff: {
      addedCaIds,
      removedCaIds,
      updatedCaIds,
      previousCaCount,
      nextCaCount,
    },
  };
}

function daysBetweenIso(olderIso, newerIso) {
  const olderMs = Date.parse(`${olderIso}T00:00:00Z`);
  const newerMs = Date.parse(`${newerIso}T00:00:00Z`);
  if (!Number.isFinite(olderMs) || !Number.isFinite(newerMs)) return 0;
  return Math.floor((newerMs - olderMs) / 86_400_000);
}

/**
 * Checks hand-kept registry snapshot freshness (`tx`, `or`, plus `vt` once
 * effective on 2027-01-01). Automated CA sync is handled by `syncCaRegistrySnapshot`.
 */
export function checkRegistryStaleness(
  catalog,
  { today = new Date().toISOString().slice(0, 10), maxAgeDays = DEFAULT_MAX_AGE_DAYS } = {},
) {
  const stale = [];
  const fresh = [];

  for (const src of catalog.sources ?? []) {
    if (src.state === "ca") continue;

    if (src.state === "vt" && src.status === "upcoming_2027") {
      if (today < "2027-01-01") {
        continue;
      }
      stale.push({
        state: "vt",
        agency: src.agency,
        lastModified: src.lastModified,
        ageDays: Math.max(0, daysBetweenIso("2027-01-01", today)),
        sourceUrl: src.sourceUrl,
        reason: "Vermont Act 138 public registry is now effective (2027-01-01) and needs initial import.",
      });
      continue;
    }

    const ageDays = daysBetweenIso(src.lastModified, today);
    if (ageDays > maxAgeDays) {
      stale.push({
        state: src.state,
        agency: src.agency,
        lastModified: src.lastModified,
        ageDays,
        sourceUrl: src.sourceUrl,
        reason: `Snapshot is ${ageDays} days old (threshold: ${maxAgeDays} days).`,
      });
    } else {
      fresh.push({
        state: src.state,
        agency: src.agency,
        lastModified: src.lastModified,
        ageDays,
      });
    }
  }

  return { today, maxAgeDays, stale, fresh };
}

export function formatCaSyncDiffMarkdown(diff, caLastModified) {
  const lines = [
    "## California CPPA Registry Sync",
    "",
    `- **Source:** ${CPPA_CSV_URL}`,
    `- **Snapshot Date:** ${caLastModified}`,
    `- **CA Broker Count:** ${diff.previousCaCount} → ${diff.nextCaCount}`,
    `- **Added CA IDs (${diff.addedCaIds.length}):** ${diff.addedCaIds.slice(0, 20).join(", ") || "none"}${diff.addedCaIds.length > 20 ? ` (+${diff.addedCaIds.length - 20} more)` : ""}`,
    `- **Removed CA IDs (${diff.removedCaIds.length}):** ${diff.removedCaIds.slice(0, 20).join(", ") || "none"}${diff.removedCaIds.length > 20 ? ` (+${diff.removedCaIds.length - 20} more)` : ""}`,
    `- **Updated CA IDs (${diff.updatedCaIds.length}):** ${diff.updatedCaIds.slice(0, 20).join(", ") || "none"}${diff.updatedCaIds.length > 20 ? ` (+${diff.updatedCaIds.length - 20} more)` : ""}`,
    "",
    "_Existing TX, OR, and VT registry records and source metadata were preserved losslessly. Role-email filtering (`includeNonRoleEmails: false`) enforced._",
    "",
  ];
  return lines.join("\n");
}

export function formatStalenessMarkdown(report) {
  const lines = [
    "## State Data Broker Registry Refresh Reminder",
    "",
    `Evaluated on **${report.today}** (staleness threshold: **${report.maxAgeDays} days**).`,
    "",
  ];
  if (report.stale.length === 0) {
    lines.push("All hand-kept state registry snapshots are fresh.");
  } else {
    lines.push("| State | Agency | Last Snapshot | Age (days) | Portal |");
    lines.push("| --- | --- | --- | ---: | --- |");
    for (const s of report.stale) {
      lines.push(`| \`${s.state.toUpperCase()}\` | ${s.agency} | ${s.lastModified} | ${s.ageDays} | ${s.sourceUrl} |`);
    }
    lines.push("");
    lines.push("Refresh with `node scripts/build-master-catalog.mjs --ca <ca.csv> --tx <tx.csv> --or <or.txt> [--vt <vt.csv>]` and open a PR.");
  }
  lines.push("");
  return lines.join("\n");
}

async function fetchCppaRegistryCsv(existingCatalog) {
  const caSource = (existingCatalog.sources ?? []).find((s) => s.state === "ca");
  const headers = {
    "User-Agent": "AbrogareCatalogSync/1.0 (+https://github.com/abrogare/abrogare)",
    Accept: "text/csv,text/plain;q=0.9,*/*;q=0.1",
  };
  if (caSource?.lastModified && /^\d{4}-\d{2}-\d{2}$/.test(caSource.lastModified)) {
    // Use 00:00:00Z of the last-known snapshot day so same-day upstream updates are never skipped.
    const dt = new Date(`${caSource.lastModified}T00:00:00Z`);
    if (!Number.isNaN(dt.getTime())) {
      headers["If-Modified-Since"] = dt.toUTCString();
    }
  }

  const resp = await fetch(CPPA_CSV_URL, {
    headers,
    signal: AbortSignal.timeout(30_000),
  });
  if (resp.status === 304) {
    return { notModified: true, csvText: "", lastModified: caSource?.lastModified ?? "" };
  }
  if (!resp.ok) {
    throw new Error(`CPPA registry fetch failed: HTTP ${resp.status} ${resp.statusText}`);
  }
  const csvText = await resp.text();
  const lmHeader = resp.headers.get("last-modified");
  let lastModified = new Date().toISOString().slice(0, 10);
  if (lmHeader) {
    const parsed = new Date(lmHeader);
    if (!Number.isNaN(parsed.getTime())) {
      lastModified = parsed.toISOString().slice(0, 10);
    }
  }
  return { notModified: false, csvText, lastModified };
}

function writeGithubOutput(key, value) {
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`, "utf8");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const catalogPath = resolve(getArg("--catalog") ?? DEFAULT_CATALOG_PATH);
  const existingCatalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  const today = getArg("--today") ?? new Date().toISOString().slice(0, 10);

  if (hasFlag("--check-staleness")) {
    const maxAgeDays = Number.parseInt(getArg("--max-age-days") ?? String(DEFAULT_MAX_AGE_DAYS), 10);
    const report = checkRegistryStaleness(existingCatalog, { today, maxAgeDays });
    const md = formatStalenessMarkdown(report);
    const jsonOut = getArg("--json-out");
    if (jsonOut) {
      writeFileSync(resolve(jsonOut), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    const diffOut = getArg("--diff-out");
    if (diffOut) {
      writeFileSync(resolve(diffOut), md, "utf8");
    }
    writeGithubOutput("stale", report.stale.length > 0 ? "true" : "false");
    writeGithubOutput("stale_states", report.stale.map((s) => s.state).join(","));
    console.log(md);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`, "utf8");
    }
    process.exit(0);
  }

  let csvText = "";
  let caLastModified = getArg("--ca-date") ?? today;
  if (hasFlag("--ca-fetch")) {
    const fetched = await fetchCppaRegistryCsv(existingCatalog);
    if (fetched.notModified) {
      console.log("California CPPA registry unchanged (HTTP 304 Not Modified).");
      writeGithubOutput("changed", "false");
      process.exit(0);
    }
    csvText = fetched.csvText;
    caLastModified = fetched.lastModified;
  } else {
    const caFile = getArg("--ca-file");
    if (!caFile) {
      console.error(
        "Usage: node scripts/sync-ca-registry.mjs (--ca-fetch | --ca-file <csv> | --check-staleness)",
      );
      process.exit(1);
    }
    csvText = readFileSync(resolve(caFile), "utf8");
  }

  const synced = syncCaRegistrySnapshot({
    existingCatalog,
    caCsvText: csvText,
    caLastModified,
    today,
  });

  writeGithubOutput("changed", synced.changed ? "true" : "false");
  const md = formatCaSyncDiffMarkdown(synced.diff, caLastModified);
  if (synced.changed) {
    const outPath = resolve(getArg("--out") ?? catalogPath);
    writeFileSync(outPath, `${JSON.stringify(synced.catalog, null, 2)}\n`, "utf8");
    console.log(`Updated catalog written to ${outPath}`);
  } else {
    console.log("California CPPA registry content unchanged after parsing.");
  }
  const diffOut = getArg("--diff-out");
  if (diffOut) {
    writeFileSync(resolve(diffOut), md, "utf8");
  }
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`, "utf8");
  }
}
