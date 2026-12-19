import { describe, expect, it } from "vitest";
import {
  checkEmailDomainDns,
  type DnsLookupAdapter,
  type EmailDnsReadinessResult,
} from "./dns-check.js";

function createMockResolver(records: {
  mx?: Record<string, Array<{ exchange: string; priority: number }>>;
  txt?: Record<string, string[][]>;
  cname?: Record<string, string[]>;
  throwOn?: Set<string>;
}): DnsLookupAdapter {
  const notFound = (): Error => {
    const err = new Error("ENODATA") as Error & { code?: string };
    err.code = "ENODATA";
    return err;
  };
  return {
    async resolveMx(host) {
      if (records.throwOn?.has(`MX:${host}`)) throw new Error("ETIMEOUT");
      const found = records.mx?.[host];
      if (!found) throw notFound();
      return found;
    },
    async resolveTxt(host) {
      if (records.throwOn?.has(`TXT:${host}`)) throw new Error("ETIMEOUT");
      const found = records.txt?.[host];
      if (!found) throw notFound();
      return found;
    },
    async resolveCname(host) {
      if (records.throwOn?.has(`CNAME:${host}`)) throw new Error("ETIMEOUT");
      const found = records.cname?.[host];
      if (!found) throw notFound();
      return found;
    },
  };
}

describe("checkEmailDomainDns (Spec 020 AC-1)", () => {
  it("reports fully ready for a properly configured Purelymail domain (AC-1)", async () => {
    const resolver = createMockResolver({
      mx: { "example.net": [{ exchange: "mailserver.purelymail.com", priority: 50 }] },
      txt: { "example.net": [["v=spf1 include:_spf.purelymail.com ~all"]] },
      cname: {
        "purelymail1._domainkey.example.net": ["key1.dkimroot.purelymail.com"],
        "_dmarc.example.net": ["dmarcroot.purelymail.com"],
      },
    });

    const res: EmailDnsReadinessResult = await checkEmailDomainDns({
      domain: "Example.NET.",
      providerPreset: "purelymail",
      resolver,
    });

    expect(res).toEqual({
      checked: true,
      providerPreset: "purelymail",
      mxOk: true,
      mxMatchesPreset: true,
      forwardingOnlyMx: false,
      spfOk: true,
      spfMatchesPreset: true,
      dkimOk: true,
      dmarcOk: true,
      ready: true,
      issues: [],
    });
    // Zero domain string echoed in output (strict MCP PII-safety invariant).
    expect(JSON.stringify(res)).not.toContain("example.net");
  });

  it("flags Porkbun forwarding-only MX and missing auth records (AC-1)", async () => {
    const resolver = createMockResolver({
      mx: {
        "parked.net": [
          { exchange: "fwd1.porkbun.com", priority: 10 },
          { exchange: "fwd2.porkbun.com", priority: 20 },
        ],
      },
      txt: {
        "parked.net": [["v=spf1 include:_spf.porkbun.com ~all"]],
      },
    });

    const res = await checkEmailDomainDns({
      domain: "parked.net",
      providerPreset: "purelymail",
      resolver,
    });

    expect(res.ready).toBe(false);
    expect(res.mxOk).toBe(true);
    expect(res.forwardingOnlyMx).toBe(true);
    expect(res.mxMatchesPreset).toBe(false);
    expect(res.spfOk).toBe(true);
    expect(res.spfMatchesPreset).toBe(false);
    expect(res.dkimOk).toBe(false);
    expect(res.dmarcOk).toBe(false);
    expect(res.issues).toEqual(
      expect.arrayContaining([
        "forwarding_only_mx",
        "mx_mismatch_for_preset",
        "spf_mismatch_for_preset",
        "missing_dkim",
        "missing_dmarc",
      ]),
    );
  });

  it("validates Migadu and Fastmail presets and custom TXT DMARC records (AC-1)", async () => {
    const migaduResolver = createMockResolver({
      mx: { "mail.test": [{ exchange: "aspmx1.migadu.com", priority: 10 }] },
      txt: {
        "mail.test": [["v=spf1 include:spf.migadu.com -all"]],
        "_dmarc.mail.test": [["v=DMARC1; p=reject;"]],
      },
      cname: { "key1._domainkey.mail.test": ["key1.mail.test._domainkey.migadu.com"] },
    });
    const migadu = await checkEmailDomainDns({
      domain: "mail.test",
      providerPreset: "migadu",
      resolver: migaduResolver,
    });
    expect(migadu.ready).toBe(true);
    expect(migadu.issues).toEqual([]);

    const customResolver = createMockResolver({
      mx: { "custom.test": [{ exchange: "mx.selfhosted.test", priority: 10 }] },
      txt: {
        "custom.test": [["v=spf1 mx -all"]],
        "_dmarc.custom.test": [["v=DMARC1; p=quarantine;"]],
      },
    });
    const custom = await checkEmailDomainDns({
      domain: "custom.test",
      providerPreset: "custom",
      resolver: customResolver,
    });
    expect(custom.ready).toBe(true);
    expect(custom.dkimOk).toBeNull();
    expect(custom.mxMatchesPreset).toBeNull();
    expect(custom.spfMatchesPreset).toBeNull();
    expect(custom.issues).toEqual([]);
  });

  it("rejects malformed or private/localhost domain inputs fail-closed (AC-1)", async () => {
    const resolver = createMockResolver({});
    await expect(
      checkEmailDomainDns({ domain: "localhost", providerPreset: "purelymail", resolver }),
    ).rejects.toThrow(/domain/i);
    await expect(
      checkEmailDomainDns({ domain: "not a domain; rm -rf", providerPreset: "purelymail", resolver }),
    ).rejects.toThrow(/domain/i);
    await expect(
      checkEmailDomainDns({ domain: "127.0.0.1", providerPreset: "purelymail", resolver }),
    ).rejects.toThrow(/domain/i);
  });

  it("handles DNS lookup timeouts gracefully with dns_lookup_failed instead of throwing (AC-1)", async () => {
    const resolver = createMockResolver({
      throwOn: new Set(["MX:timeout.test", "TXT:timeout.test"]),
    });

    const res = await checkEmailDomainDns({
      domain: "timeout.test",
      providerPreset: "custom",
      resolver,
      timeoutMs: 100,
    });

    expect(res.checked).toBe(true);
    expect(res.ready).toBe(false);
    expect(res.issues).toContain("dns_lookup_failed");
    expect(JSON.stringify(res)).not.toContain("timeout.test");
  });
});
