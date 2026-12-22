import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  bundledTierBCatalogPath,
  clearBundledTierBCatalogCache,
  findTierACoveredAdapterIds,
  hasAnyRegulatedFlag,
  isPublicRoleComplianceEmail,
  loadBundledTierBCatalog,
  MAX_CPPA_CSV_BYTES,
  parseCppaRegistryCsv,
  parseRfc4180Csv,
  queryBrokerCatalog,
  resolveBrokerTarget,
} from "./catalog.js";
import { listBrokerIds } from "./registry.js";
import type { Household } from "../people/types.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

const SYNTHETIC_CPPA_CSV_HEADER = [
  "Broker ID",
  "Data broker name:",
  '"Doing Business As (DBA), if applicable:"',
  "Data broker primary website:",
  "Data broker primary contact email address:",
  "Data broker's primary website that contains details on how consumers can exercise their CA Consumer Privacy rights:",
  "Data broker collects personal information of minors:",
  "Data broker collects consumers’ account logins or numbers with security codes that grant access to third‑party accounts",
  "Data broker collects consumers’ government‑issued identification numbers used to verify an individual’s identity",
  "Data broker collects consumers' biometric data",
  "Data broker collects consumers' precise geolocation",
  '"Data broker shared or sold consumers’ data to law enforcement in the past year, except when required by subpoena or court order"',
  "Data broker shared or sold consumers' data to a developer of a GenAI system or model in the past year",
  "The data broker or any of its subsidiaries is regulated by the federal Fair Credit Reporting Act",
  "The data broker or any of its subsidiaries is regulated by the Gramm‑Leach‑Bliley Act (GLBA) and implementing regulations",
  "Requests to delete - Total requests received",
  "Requests to delete - Total requests received - Complied in whole",
  "Requests to delete - Total requests received - Denied",
  "Requests to delete - The number of days to respond substantively to a request to delete in 2024 - Mean",
].join(",");

describe("Two-Tier Broker Catalog (Spec 005)", () => {
  it("Spec 005 AC-1, Spec 013 AC-1: loads and validates the bundled multi-state Tier B catalog (all 625 CalPrivacy + TX SOS + OR DFR entries) with disclosures, metrics, and Tier A cross-links", () => {
    clearBundledTierBCatalogCache();
    const catalog = loadBundledTierBCatalog();

    expect(catalog.version).toBe(2);
    expect(catalog.source).toBe("abrogare-multi-state-registry-catalog");
    expect(catalog.lastModified).toBe("2026-12-17");
    expect(catalog.recordCount).toBe(749);
    expect(catalog.entries).toHaveLength(749);
    expect(catalog.entries.filter((e) => e.registries.includes("ca"))).toHaveLength(625);
    expect(catalog.entries.filter((e) => e.registries.includes("tx")).length).toBeGreaterThan(400);
    expect(catalog.entries.filter((e) => e.registries.includes("or")).length).toBeGreaterThan(390);
    expect(catalog.sources?.find((s) => s.state === "vt")?.status).toBe("upcoming_2027");

    const spokeoRow = catalog.entries.find((e) => e.id === "cppa-1361");
    expect(spokeoRow).toBeDefined();
    expect(spokeoRow!.tierAAdapterIds).toEqual(expect.arrayContaining(["spokeo", "thatsthem"]));
    expect(spokeoRow!.skipRecommendation).toBe("tier_a_covered");
    // Multi-state fusion enriched Spokeo with Texas SOS's verified public role email!
    expect(spokeoRow!.registries).toEqual(expect.arrayContaining(["ca", "tx"]));
    expect(spokeoRow!.complianceEmail).toBe("privacy@spokeo.com");
    expect(spokeoRow!.contactKind).toBe("role_email");
    // Privacy-portal-only entries without a public role mailbox still omit personal employee emails
    expect(catalog.entries.some((e) => e.contactKind === "privacy_portal" && !e.complianceEmail)).toBe(true);

    const mtAlleyRow = catalog.entries.find((e) => e.id === "cppa-1366");
    expect(mtAlleyRow).toBeDefined();
    expect(mtAlleyRow!.tierAAdapterIds).toEqual(
      expect.arrayContaining(["advancedbackgroundchecks", "searchpeoplefree", "usphonebook"]),
    );
    expect(mtAlleyRow!.complianceEmail).toBe("privacy@mtalley.zendesk.com");
    expect(mtAlleyRow!.contactKind).toBe("role_email");

    const withRoleEmail = catalog.entries.filter((e) => e.complianceEmail);
    expect(withRoleEmail.length).toBeGreaterThan(500);
    for (const entry of withRoleEmail) {
      expect(isPublicRoleComplianceEmail(entry.complianceEmail!)).toBe(true);
    }

    expect(catalog.entries.some((e) => e.skipRecommendation === "asks_too_much")).toBe(true);
    expect(catalog.entries.some((e) => e.skipRecommendation === "regulated_exempt")).toBe(true);
    expect(catalog.entries.some((e) => e.disclosures.sharedGenAiDeveloper)).toBe(true);
    expect(catalog.entries.some((e) => e.disclosures.preciseGeolocation)).toBe(true);
    expect(catalog.entries.some((e) => typeof e.metrics.received === "number")).toBe(true);
  });

  it("AC-2: distinguishes corporate role mailboxes from individual employee emails", () => {
    expect(isPublicRoleComplianceEmail("privacy@example.com")).toBe(true);
    expect(isPublicRoleComplianceEmail("legal@example.org")).toBe(true);
    expect(isPublicRoleComplianceEmail("data.protection@example.com")).toBe(true);
    expect(isPublicRoleComplianceEmail("ccpa-requests@example.com")).toBe(true);
    expect(isPublicRoleComplianceEmail("CA_DROP_Team@example.com")).toBe(true);
    expect(isPublicRoleComplianceEmail("alice.smith@example.com")).toBe(false);
    expect(isPublicRoleComplianceEmail("jdoe@example.com")).toBe(false);
    expect(isPublicRoleComplianceEmail("privacy@example.com\r\nBcc: evil@example.org")).toBe(false);
  });

  it("AC-3: deterministically parses RFC 4180 CPPA CSV with quoted multiline cells, URL normalization, and fail-closed validation", () => {
    const csv = [
      "\uFEFF" + SYNTHETIC_CPPA_CSV_HEADER,
      [
        "9001",
        '"Acme Data, Inc.\nNorth America"',
        '"Acme Brand; Acme Search"',
        "acme-data.example.com; https://sub.acme-data.example.com",
        "privacy@acme-data.example.com",
        "acme-data.example.com/privacy",
        "No",
        "No",
        "No",
        "No",
        "Yes",
        "Yes",
        "Yes",
        "No",
        "No",
        '"1,250"',
        '"1,100"',
        "50",
        "12.5",
      ].join(","),
      [
        "9002",
        "BioFace Corp",
        "",
        "http://bioface.example.org",
        "jane.doe@bioface.example.org",
        "bioface.example.org/optout",
        "No",
        "No",
        "Yes",
        "Yes",
        "No",
        "No",
        "No",
        "No",
        "No",
        "10",
        "2",
        "8",
        "30",
      ].join(","),
      [
        "9003",
        "CreditBureau Example LLC",
        "",
        "credit.example.net",
        "compliance@credit.example.net",
        "credit.example.net/privacy",
        "No",
        "No",
        "No",
        "No",
        "No",
        "No",
        "No",
        "Yes",
        "Yes",
        "500",
        "100",
        "400",
        "45",
      ].join(","),
    ].join("\r\n");

    const parsed = parseCppaRegistryCsv(csv, { lastModified: "2026-12-16" });
    expect(parsed.recordCount).toBe(3);

    const acme = parsed.entries.find((e) => e.id === "cppa-9001")!;
    expect(acme.name).toBe("Acme Data, Inc.\nNorth America");
    expect(acme.dba).toEqual(["Acme Brand", "Acme Search"]);
    expect(acme.websites).toEqual([
      "https://acme-data.example.com/",
      "https://sub.acme-data.example.com/",
    ]);
    expect(acme.privacyUrl).toBe("https://acme-data.example.com/privacy");
    expect(acme.complianceEmail).toBe("privacy@acme-data.example.com");
    expect(acme.contactKind).toBe("role_email");
    expect(acme.disclosures.preciseGeolocation).toBe(true);
    expect(acme.disclosures.sharedGenAiDeveloper).toBe(true);
    expect(acme.disclosures.sharedLawEnforcementNoSubpoena).toBe(true);
    expect(acme.metrics).toEqual({
      received: 1250,
      compliedWhole: 1100,
      denied: 50,
      meanDays: 12.5,
    });
    expect(acme.skipRecommendation).toBe("none");

    const bio = parsed.entries.find((e) => e.id === "cppa-9002")!;
    expect(bio.complianceEmail).toBeUndefined();
    expect(bio.contactKind).toBe("privacy_portal");
    expect(bio.skipRecommendation).toBe("asks_too_much");
    expect(bio.websites).toEqual(["https://bioface.example.org/"]);

    const credit = parsed.entries.find((e) => e.id === "cppa-9003")!;
    expect(credit.skipRecommendation).toBe("regulated_exempt");
    expect(credit.regulated.fcra).toBe(true);
    expect(credit.regulated.glba).toBe(true);

    // Reject unclosed quotes, missing required columns, duplicate IDs, and >5 MiB CSVs
    expect(() => parseRfc4180Csv('"unclosed')).toThrow(/unclosed/i);
    expect(() => parseCppaRegistryCsv("ColA,ColB\n1,2")).toThrow(/missing required column/i);
    const shortHeader =
      "Broker ID,Data broker name:,Doing Business As (DBA),Data broker primary website:,Data broker primary contact email address:";
    expect(() =>
      parseCppaRegistryCsv(
        `${shortHeader}\n1,A,,a.example.com,privacy@a.example.com\n1,B,,b.example.com,privacy@b.example.com`,
      ),
    ).toThrow(/Duplicate Broker ID/i);
    expect(() => parseCppaRegistryCsv("a".repeat(MAX_CPPA_CSV_BYTES + 1))).toThrow(
      /maximum allowed size/i,
    );
  });

  it("AC-5: merges Tier A, Tier B, custom brokers, exclusions, and per-person status with accurate facets and pagination", () => {
    const personId = "11111111-1111-4111-8111-111111111111";
    const household: Household = {
      people: [
        {
          id: personId,
          firstName: "Alex",
          lastName: "Rivera",
          emails: ["alex@example.com"],
          phones: [],
          addresses: [],
          dismissedCandidates: [],
          brokerRunHistory: {
            "cppa-1000": {
              lastRunAt: "2026-12-16T00:00:00.000Z",
              lastStatus: "submitted",
              emailRequest: {
                ref: "req-deadbeef",
                state: "sent",
                sentAt: "2026-12-16T00:00:00.000Z",
                dueAt: "2027-01-30T00:00:00.000Z",
                refusalCount: 0,
                lastUpdatedAt: "2026-12-16T00:00:00.000Z",
              },
            },
          },
        },
      ],
      relationships: [],
      customBrokers: [
        {
          id: "custom-local-directory",
          name: "Local Directory Example",
          website: "https://local-dir.example.com",
          complianceEmail: "privacy@local-dir.example.com",
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
      excludedBrokers: [
        {
          brokerId: "cppa-1000",
          reason: "Test exclusion",
          excludedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    };

    const result = queryBrokerCatalog(household, {
      personId,
      limit: 25,
      offset: 0,
    });

    expect(result.facets.tierA).toBe(listBrokerIds().length);
    expect(result.facets.tierB).toBe(749);
    expect(result.facets.custom).toBe(1);
    expect(result.facets.totalAll).toBe(listBrokerIds().length + 749 + 1);
    expect(result.facets.ca).toBe(625);
    expect(result.facets.tx).toBeGreaterThan(400);
    expect(result.facets.or).toBeGreaterThan(390);
    expect(result.facets.multiState).toBeGreaterThan(400);
    expect(result.facets.breached).toBeGreaterThanOrEqual(5);
    expect(result.facets.excluded).toBe(1);
    expect(result.items).toHaveLength(25);

    const customOnly = queryBrokerCatalog(household, { tier: "custom" });
    expect(customOnly.totalMatched).toBe(1);
    expect(customOnly.items[0]!.brokerId).toBe("custom-local-directory");

    const excludedOnly = queryBrokerCatalog(household, { excludedOnly: true, personId });
    expect(excludedOnly.totalMatched).toBe(1);
    expect(excludedOnly.items[0]!.brokerId).toBe("cppa-1000");
    expect(excludedOnly.items[0]!.excluded).toBe(true);
    expect(excludedOnly.items[0]!.emailRequest?.ref).toBe("req-deadbeef");

    const genAiOnly = queryBrokerCatalog(household, { filterGenAi: true, limit: 100 });
    expect(genAiOnly.totalMatched).toBe(result.facets.genAi);
    expect(genAiOnly.totalMatched).toBeGreaterThan(20);
    expect(genAiOnly.items.every((i) => i.disclosures?.sharedGenAiDeveloper)).toBe(true);

    const resolvedTierB = resolveBrokerTarget("cppa-1000", household);
    expect(resolvedTierB?.tier).toBe("tier_b");
    const resolvedCustom = resolveBrokerTarget("custom-local-directory", household);
    expect(resolvedCustom?.tier).toBe("custom");
    expect(resolvedCustom?.complianceEmail).toBe("privacy@local-dir.example.com");

    // Regression (adversarial review): Tier B entry cppa-1366 links to Advanced Background Checks
    // and shares its compliance email — must be flagged as Tier A covered so it cannot bypass >= 60% match gating.
    const resolved1366 = resolveBrokerTarget("cppa-1366", household);
    expect(resolved1366).toBeDefined();
    expect(findTierACoveredAdapterIds(resolved1366!)).toContain("advancedbackgroundchecks");

    // Regression (adversarial review AC-5): filterExempt matches all entries with any regulated flag,
    // even if a higher-priority skipRecommendation (like asks_too_much) is set.
    const exemptOnly = queryBrokerCatalog(household, { filterExempt: true, limit: 200 });
    expect(exemptOnly.totalMatched).toBe(result.facets.regulatedExempt);
    expect(exemptOnly.totalMatched).toBeGreaterThan(20);
    expect(exemptOnly.items.every((i) => hasAnyRegulatedFlag(i.regulated))).toBe(true);

    // Regression (adversarial review AC-3): strict RFC-4180 parser rejects mid-field quotes, trailing chars, and mismatched row widths.
    expect(() => parseRfc4180Csv('a,b\n1,foo"bar')).toThrow(/unexpected quote/i);
    expect(() => parseRfc4180Csv('a,b\n1,"foo"bar')).toThrow(/after closing quote/i);
    expect(() =>
      parseCppaRegistryCsv(`${SYNTHETIC_CPPA_CSV_HEADER}\n9999,Truncated Row`),
    ).toThrow(/expected \d+ columns/i);
  });

  it("AC-10: copies packages/core/data in Dockerfile and loads bundled catalog from compiled dist/", () => {
    const dockerfile = readFileSync(resolve(REPO_ROOT, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("COPY packages/core/data ./packages/core/data");
    expect(dockerfile).toContain(
      "COPY --from=builder --chown=pwuser:pwuser /app/packages/core/data ./packages/core/data",
    );

    const distCatalogUrl = pathToFileURL(
      resolve(REPO_ROOT, "packages/core/dist/brokers/catalog.js"),
    ).href;
    const output = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const mod = await import(${JSON.stringify(distCatalogUrl)}); console.log(JSON.stringify({ count: mod.loadBundledTierBCatalog().recordCount, path: mod.bundledTierBCatalogPath() }));`,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    const parsed = JSON.parse(output.trim()) as { count: number; path: string };
    expect(parsed.count).toBe(749);
    expect(resolve(parsed.path)).toBe(resolve(bundledTierBCatalogPath()));
  });
});
