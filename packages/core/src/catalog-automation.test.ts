import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { loadBundledTierBCatalog } from "./brokers/catalog.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

async function loadSyncModule() {
  const url = pathToFileURL(resolve(REPO_ROOT, "scripts/sync-ca-registry.mjs")).href;
  return (await import(url)) as {
    syncCaRegistrySnapshot: (input: {
      existingCatalog: ReturnType<typeof loadBundledTierBCatalog>;
      caCsvText: string;
      caLastModified: string;
      today: string;
    }) => {
      changed: boolean;
      catalog: ReturnType<typeof loadBundledTierBCatalog>;
      diff: {
        addedCaIds: string[];
        removedCaIds: string[];
        updatedCaIds: string[];
        previousCaCount: number;
        nextCaCount: number;
      };
    };
    checkRegistryStaleness: (
      catalog: ReturnType<typeof loadBundledTierBCatalog>,
      options: { today: string; maxAgeDays?: number },
    ) => {
      stale: Array<{ state: string; lastModified: string; ageDays: number; sourceUrl: string }>;
      fresh: Array<{ state: string; lastModified: string; ageDays: number }>;
    };
  };
}

async function loadIntegrityModule() {
  const url = pathToFileURL(resolve(REPO_ROOT, "scripts/catalog-integrity.mjs")).href;
  return (await import(url)) as {
    checkDomainLivenessDualDoh: (
      domain: string,
      kind: "a" | "mx",
      queryResolverFn: (
        resolver: "cloudflare" | "google",
        domain: string,
        rrtype: "MX" | "A" | "AAAA",
      ) => Promise<{ ok: boolean; answers: string[]; transportError?: boolean }>,
    ) => Promise<{ ok: boolean; kind: string; transportErrors: number }>;
    evaluateResolverHealth: (
      results: Array<{ ok: boolean; transportErrors?: number }>,
      thresholdRatio?: number,
    ) => { degraded: boolean; failureRatio: number; transportErrorCount: number };
  };
}

function makeMinimalCppaCsv(rows: Array<{ id: string; name: string; website: string; email?: string }>): string {
  const header = [
    "Broker ID",
    "Data Broker Name",
    "Doing Business As",
    "Data Broker Primary Contact Email",
    "Data Broker Primary Website",
    "Link to exercise their CA consumer privacy rights",
  ].join(",");
  const body = rows.map((r) =>
    [
      `"${r.id}"`,
      `"${r.name.replace(/"/g, '""')}"`,
      `""`,
      `"${r.email ?? ""}"`,
      `"${r.website}"`,
      `"${r.website}/privacy"`,
    ].join(","),
  );
  return `${header}\n${body.join("\n")}\n`;
}

describe("Spec 025: Scheduled Registry Sync, Staleness Alerts & Dual-Resolver DoH DNS Audit", () => {
  it("AC-1: preserves existing TX/OR/VT records and source metadata losslessly when syncing CA CSV (with role-email filter)", async () => {
    const mod = await loadSyncModule();
    const existing = loadBundledTierBCatalog();
    const existingTx = existing.entries.filter((e) => e.registries.includes("tx"));
    const existingOr = existing.entries.filter((e) => e.registries.includes("or"));
    const existingCa = existing.entries.filter((e) => e.registries.includes("ca"));

    // Rebuild a valid CA CSV containing all existing CA entries + 1 new broker + 1 personal email that must be stripped
    const rows = existingCa.map((e) => ({
      id: e.cppaBrokerId ?? e.registryIds.ca ?? e.id.replace(/^cppa-/, ""),
      name: e.name,
      website: e.websites[0] ?? "https://broker.example.com",
      email: e.complianceEmail ?? "",
    }));
    rows.push({
      id: "99999",
      name: "Synthetic Automated CA Broker LLC",
      website: "https://synthetic-ca-broker.example.com",
      email: "john.smith@synthetic-ca-broker.example.com",
    });

    const result = mod.syncCaRegistrySnapshot({
      existingCatalog: existing,
      caCsvText: makeMinimalCppaCsv(rows),
      caLastModified: "2026-12-21",
      today: "2026-12-21",
    });

    expect(result.changed).toBe(true);
    expect(result.diff.addedCaIds).toContain("99999");
    expect(result.diff.removedCaIds).toEqual([]);

    // Non-role personal email MUST be stripped (zero-PII invariant)
    const added = result.catalog.entries.find((e) => e.registryIds.ca === "99999");
    expect(added).toBeDefined();
    expect(added?.complianceEmail).toBeUndefined();

    // Existing TX and OR counts & source dates preserved losslessly
    expect(result.catalog.entries.filter((e) => e.registries.includes("tx")).length).toBe(
      existingTx.length,
    );
    expect(result.catalog.entries.filter((e) => e.registries.includes("or")).length).toBe(
      existingOr.length,
    );
    const oldTxSource = existing.sources?.find((s) => s.state === "tx");
    const newTxSource = result.catalog.sources?.find((s) => s.state === "tx");
    const oldOrSource = existing.sources?.find((s) => s.state === "or");
    const newOrSource = result.catalog.sources?.find((s) => s.state === "or");
    expect(newTxSource?.lastModified).toBe(oldTxSource?.lastModified);
    expect(newTxSource?.rawRecordCount).toBe(oldTxSource?.rawRecordCount);
    expect(newOrSource?.lastModified).toBe(oldOrSource?.lastModified);
    expect(newOrSource?.rawRecordCount).toBe(oldOrSource?.rawRecordCount);

    // Oregon registration dates (`orRegistration.startDate`/`renewalDate`) & TX disclosures preserved losslessly
    const oldNuwber = existing.entries.find((e) => e.registryIds.ca === "1042");
    const newNuwber = result.catalog.entries.find((e) => e.registryIds.ca === "1042");
    expect(newNuwber?.orRegistration).toEqual(oldNuwber?.orRegistration);
    expect(newNuwber?.txDisclosures).toEqual(oldNuwber?.txDisclosures);

    // Re-running sync with the identical CSV is strictly idempotent (zero no-op PR churn)
    const idempotent = mod.syncCaRegistrySnapshot({
      existingCatalog: result.catalog,
      caCsvText: makeMinimalCppaCsv(rows),
      caLastModified: "2026-12-21",
      today: "2026-12-22",
    });
    expect(idempotent.changed).toBe(false);
    expect(idempotent.diff.addedCaIds).toEqual([]);
    expect(idempotent.diff.removedCaIds).toEqual([]);
    expect(idempotent.diff.updatedCaIds).toEqual([]);
  }, 15_000);

  it("AC-2: fails closed when incoming CA CSV drops >50% of existing CA brokers", async () => {
    const mod = await loadSyncModule();
    const existing = loadBundledTierBCatalog();
    const tinyCsv = makeMinimalCppaCsv([
      { id: "1000", name: "Only One Broker Inc.", website: "https://only-one.example.com" },
    ]);

    expect(() =>
      mod.syncCaRegistrySnapshot({
        existingCatalog: existing,
        caCsvText: tinyCsv,
        caLastModified: "2026-12-21",
        today: "2026-12-21",
      }),
    ).toThrow(/sanity guard|50%/i);
  });

  it("AC-3: flags hand-kept TX/OR snapshots older than maxAgeDays and activates VT on/after 2027-01-01", async () => {
    const mod = await loadSyncModule();
    const catalog = loadBundledTierBCatalog();

    // 4 days after 2026-12-17 -> TX/OR fresh, VT upcoming_2027 ignored
    const freshCheck = mod.checkRegistryStaleness(catalog, {
      today: "2026-12-21",
      maxAgeDays: 45,
    });
    expect(freshCheck.stale).toEqual([]);

    // 60 days after 2026-12-17 -> TX, OR, and VT (now >= 2027-01-01 with 0 raw records!) flagged
    const staleCheck = mod.checkRegistryStaleness(catalog, {
      today: "2027-02-20",
      maxAgeDays: 45,
    });
    const staleStates = staleCheck.stale.map((s) => s.state).sort();
    expect(staleStates).toEqual(["or", "tx", "vt"]);
  });

  it("AC-4: marks a domain dead only when BOTH Cloudflare and Google DoH agree, and flags resolverDegraded above 5% failure", async () => {
    const mod = await loadIntegrityModule();

    // Single-resolver outage: Cloudflare says no answers, Google returns MX -> ALIVE
    const singleOk = await mod.checkDomainLivenessDualDoh("broker.example.com", "mx", async (resolver, _d, rr) => {
      if (resolver === "google" && rr === "MX") return { ok: true, answers: ["10 mail.example.com."] };
      return { ok: false, answers: [] };
    });
    expect(singleOk.ok).toBe(true);

    // Single-resolver transport outage: Cloudflare throws transportError, Google returns MX -> ALIVE with 0 dual transport errors
    const cfOutage = await mod.checkDomainLivenessDualDoh("broker.example.com", "mx", async (resolver, _d, rr) => {
      if (resolver === "cloudflare") return { ok: false, answers: [], transportError: true };
      if (rr === "MX") return { ok: true, answers: ["10 mail.example.com."] };
      return { ok: false, answers: [] };
    });
    expect(cfOutage.ok).toBe(true);
    expect(cfOutage.transportErrors).toBe(0);

    // Both agree NXDOMAIN / empty across MX, A, AAAA -> DEAD
    const bothDead = await mod.checkDomainLivenessDualDoh("dead.example.com", "mx", async () => ({
      ok: false,
      answers: [],
    }));
    expect(bothDead.ok).toBe(false);
    expect(bothDead.transportErrors).toBe(0);

    // >5% failure ratio triggers lookup-fault abort guard
    const mostlyOk = Array.from({ length: 100 }, (_, i) => ({ ok: i >= 3, transportErrors: 0 }));
    expect(mod.evaluateResolverHealth(mostlyOk, 0.05).degraded).toBe(false);

    const massFail = Array.from({ length: 100 }, (_, i) => ({ ok: i >= 6, transportErrors: 0 }));
    expect(mod.evaluateResolverHealth(massFail, 0.05).degraded).toBe(true);
  });

  it("AC-5: enforces OpenSSF/zizmor workflow hygiene on registry-sync.yml and catalog-integrity.yml", () => {
    for (const relPath of [
      ".github/workflows/registry-sync.yml",
      ".github/workflows/catalog-integrity.yml",
    ]) {
      const text = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
      expect(text, `${relPath} must declare top-level permissions: {}`).toMatch(/^permissions:\s*\{\s*\}/m);
      expect(text, `${relPath} must set persist-credentials: false`).toContain(
        "persist-credentials: false",
      );

      // Every `uses:` action must be pinned to a full 40-char commit SHA
      const usesMatches = [...text.matchAll(/uses:\s*([^\s#]+)/g)];
      expect(usesMatches.length).toBeGreaterThan(0);
      for (const match of usesMatches) {
        expect(match[1], `Action in ${relPath} must be 40-char SHA pinned`).toMatch(
          /@[0-9a-f]{40}$/,
        );
      }

      // Never push directly to main
      expect(text).not.toMatch(/git\s+push\s+\S+\s+(?:HEAD:)?main\b/);

      // No untrusted ${{ github.event... }} interpolation inside shell commands
      expect(text).not.toMatch(/\$\{\{\s*github\.event\./);
    }
  });
});
