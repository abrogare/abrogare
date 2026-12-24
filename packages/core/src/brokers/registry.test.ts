import { describe, it, expect } from "vitest";
import { getBrokerAdapter, listBrokerIds } from "./registry.js";

describe("broker registry", () => {
  it("lists all known broker ids (Spec 002 AC-6)", () => {
    const ids = listBrokerIds();

    expect(ids).toContain("thatsthem");
    expect(ids).toContain("advancedbackgroundchecks");
    expect(ids).toContain("clustrmaps");
    expect(ids).toContain("peoplefinders");
    expect(ids).toContain("searchpeoplefree");
    expect(ids).toContain("truthfinder");
    expect(ids).toContain("instantcheckmate");
    expect(ids.length).toBeGreaterThanOrEqual(16);
  });

  it("returns a broker adapter instance for a known broker id", () => {
    const adapter = getBrokerAdapter("thatsthem");

    expect(adapter).toBeDefined();
    expect(adapter?.brokerId).toBe("thatsthem");
  });

  it("provides verified compliance contacts for registered brokers (Spec 002 AC-6)", () => {
    const brokerIds = [
      "spokeo",
      "intelius",
      "usphonebook",
      "advancedbackgroundchecks",
      "beenverified",
      "checkpeople",
      "infotracer",
      "thatsthem",
      "whitepages",
      "peoplefinders",
      "searchpeoplefree",
      "truthfinder",
      "instantcheckmate",
    ];

    for (const brokerId of brokerIds) {
      const adapter = getBrokerAdapter(brokerId);

      expect(adapter, brokerId).toBeDefined();
      expect(adapter?.complianceEmail, brokerId).toMatch(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);
      expect(adapter?.legalEntityName, brokerId).toBeTruthy();
      expect(adapter?.complianceSource, brokerId).toBeTruthy();
    }
  });

  it("requires legal entity and primary source for every compliance email", () => {
    for (const brokerId of listBrokerIds()) {
      const adapter = getBrokerAdapter(brokerId);
      if (!adapter?.complianceEmail) continue;

      expect(adapter.complianceEmail).toMatch(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);
      expect(adapter.legalEntityName).toBeTruthy();
      expect(adapter.complianceSource).toBeTruthy();
    }
  });

  it("leaves unverified public compliance emails unset", () => {
    expect(getBrokerAdapter("clustrmaps")?.complianceEmail).toBeUndefined();
    expect(getBrokerAdapter("publicdatausa")?.complianceEmail).toBeUndefined();
    expect(getBrokerAdapter("radaris")?.complianceEmail).toBeUndefined();
  });

  it("documents Intelius's shared suppression portal and exclusion", () => {
    const sharedPortalFamily = getBrokerAdapter("intelius")?.sharedPortalFamily;

    expect(sharedPortalFamily).toBeDefined();
    expect(sharedPortalFamily?.exclusions).toContain("Classmates.com");
  });

  it("returns undefined for an unknown broker id", () => {
    const adapter = getBrokerAdapter("not-a-real-broker");

    expect(adapter).toBeUndefined();
  });
});
