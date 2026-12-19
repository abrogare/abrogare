import { resolveCname, resolveMx, resolveTxt } from "node:dns/promises";
import type { MailProviderPresetId } from "./aliases.js";

export type EmailProviderPreset = MailProviderPresetId;

export type DnsReadinessIssueCode =
  | "missing_mx"
  | "forwarding_only_mx"
  | "mx_mismatch_for_preset"
  | "missing_spf"
  | "spf_mismatch_for_preset"
  | "missing_dkim"
  | "missing_dmarc"
  | "dns_lookup_failed";

export interface DnsLookupAdapter {
  resolveMx: (hostname: string) => Promise<Array<{ exchange: string; priority: number }>>;
  resolveTxt: (hostname: string) => Promise<string[][]>;
  resolveCname: (hostname: string) => Promise<string[]>;
}

export interface EmailDnsReadinessResult {
  checked: true;
  providerPreset: EmailProviderPreset;
  mxOk: boolean;
  mxMatchesPreset: boolean | null;
  forwardingOnlyMx: boolean;
  spfOk: boolean;
  spfMatchesPreset: boolean | null;
  dkimOk: boolean | null;
  dmarcOk: boolean;
  ready: boolean;
  issues: DnsReadinessIssueCode[];
}

export interface CheckEmailDomainDnsOptions {
  domain: string;
  providerPreset?: EmailProviderPreset;
  resolver?: DnsLookupAdapter;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 4_000;

const PUBLIC_DOMAIN_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const BLOCKED_DOMAINS = new Set(["localhost", "localdomain"]);

const FORWARDING_ONLY_MX_SUFFIXES = [
  "porkbun.com",
  "registrar-servers.com",
  "improvmx.com",
  "forwardemail.net",
  "mx.cloudflare.net",
];

interface PresetDnsExpectation {
  mxSuffixes: string[];
  spfIncludes: string[];
  dkimSelectors: string[];
}

const PRESET_DNS_EXPECTATIONS: Partial<Record<EmailProviderPreset, PresetDnsExpectation>> = {
  purelymail: {
    mxSuffixes: ["mailserver.purelymail.com"],
    spfIncludes: ["include:_spf.purelymail.com"],
    dkimSelectors: ["purelymail1._domainkey", "purelymail2._domainkey", "purelymail3._domainkey"],
  },
  migadu: {
    mxSuffixes: ["aspmx1.migadu.com", "aspmx2.migadu.com"],
    spfIncludes: ["include:spf.migadu.com"],
    dkimSelectors: ["key1._domainkey", "key2._domainkey", "key3._domainkey"],
  },
  fastmail: {
    mxSuffixes: ["in1-smtp.messagingengine.com", "in2-smtp.messagingengine.com"],
    spfIncludes: ["include:spf.messagingengine.com"],
    dkimSelectors: ["fm1._domainkey", "fm2._domainkey", "fm3._domainkey"],
  },
};

const defaultResolver: DnsLookupAdapter = {
  resolveMx,
  resolveTxt,
  resolveCname,
};

function stripTrailingDots(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 46) {
    end -= 1;
  }
  return end === raw.length ? raw : raw.slice(0, end);
}

export function normalizeAndValidateEmailDomain(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 255) {
    throw new Error("Invalid email domain: expected a public DNS domain name.");
  }
  const cleaned = stripTrailingDots(trimmed);
  if (
    !cleaned ||
    cleaned.length > 253 ||
    !PUBLIC_DOMAIN_RE.test(cleaned) ||
    BLOCKED_DOMAINS.has(cleaned) ||
    cleaned.endsWith(".local") ||
    cleaned.endsWith(".localhost") ||
    cleaned.endsWith(".internal")
  ) {
    throw new Error("Invalid email domain: expected a public DNS domain name.");
  }
  return cleaned;
}

function isNotFoundDnsError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return (
    code === "ENODATA" ||
    code === "ENOTFOUND" ||
    code === "ENOENT" ||
    code === "NODATA" ||
    code === "NXDOMAIN"
  );
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS lookup timed out")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type SafeLookup<T> = { ok: true; value: T } | { ok: false; transientError: boolean };

async function safeLookup<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
): Promise<SafeLookup<T>> {
  try {
    const value = await withTimeout(fn(), timeoutMs);
    return { ok: true, value };
  } catch (err) {
    if (isNotFoundDnsError(err)) {
      return { ok: false, transientError: false };
    }
    return { ok: false, transientError: true };
  }
}

function normalizeHost(host: string): string {
  return stripTrailingDots(host.trim().toLowerCase());
}

function hostMatchesSuffix(host: string, suffix: string): boolean {
  const norm = normalizeHost(host);
  return norm === suffix || norm.endsWith(`.${suffix}`);
}

/**
 * Checks MX, SPF, preset-specific DKIM, and DMARC readiness for an email domain.
 * Returns strictly non-PII structural booleans and issue codes (never echoes the
 * queried domain string) so results are safe across the Tier 1 MCP PII boundary.
 */
export async function checkEmailDomainDns(
  options: CheckEmailDomainDnsOptions,
): Promise<EmailDnsReadinessResult> {
  const domain = normalizeAndValidateEmailDomain(options.domain);
  const providerPreset: EmailProviderPreset = options.providerPreset ?? "custom";
  const resolver = options.resolver ?? defaultResolver;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const expectation = PRESET_DNS_EXPECTATIONS[providerPreset];

  const issues = new Set<DnsReadinessIssueCode>();

  const [mxRes, txtRes, dmarcCnameRes, dmarcTxtRes] = await Promise.all([
    safeLookup(() => resolver.resolveMx(domain), timeoutMs),
    safeLookup(() => resolver.resolveTxt(domain), timeoutMs),
    safeLookup(() => resolver.resolveCname(`_dmarc.${domain}`), timeoutMs),
    safeLookup(() => resolver.resolveTxt(`_dmarc.${domain}`), timeoutMs),
  ]);

  if (
    (!mxRes.ok && mxRes.transientError) ||
    (!txtRes.ok && txtRes.transientError) ||
    (!dmarcCnameRes.ok && dmarcCnameRes.transientError) ||
    (!dmarcTxtRes.ok && dmarcTxtRes.transientError)
  ) {
    issues.add("dns_lookup_failed");
  }

  // MX check
  const mxExchanges = mxRes.ok
    ? mxRes.value.map((r) => normalizeHost(r.exchange)).filter(Boolean)
    : [];
  const mxOk = mxExchanges.length > 0;
  if (!mxOk) {
    issues.add("missing_mx");
  }

  const forwardingOnlyMx =
    mxOk &&
    mxExchanges.every((ex) =>
      FORWARDING_ONLY_MX_SUFFIXES.some((suffix) => hostMatchesSuffix(ex, suffix)),
    );
  if (forwardingOnlyMx) {
    issues.add("forwarding_only_mx");
  }

  let mxMatchesPreset: boolean | null = null;
  if (expectation) {
    mxMatchesPreset =
      mxOk &&
      mxExchanges.some((ex) =>
        expectation.mxSuffixes.some((suffix) => hostMatchesSuffix(ex, suffix)),
      );
    if (mxOk && !mxMatchesPreset) {
      issues.add("mx_mismatch_for_preset");
    }
  }

  // SPF check
  const txtStrings = txtRes.ok ? txtRes.value.map((chunks) => chunks.join("")) : [];
  const spfRecords = txtStrings.filter((s) => /^v=spf1(?:\s|$)/i.test(s.trim()));
  const spfOk = spfRecords.length > 0;
  if (!spfOk) {
    issues.add("missing_spf");
  }

  let spfMatchesPreset: boolean | null = null;
  if (expectation) {
    spfMatchesPreset =
      spfOk &&
      spfRecords.some((rec) =>
        expectation.spfIncludes.some((inc) => rec.toLowerCase().includes(inc.toLowerCase())),
      );
    if (spfOk && !spfMatchesPreset) {
      issues.add("spf_mismatch_for_preset");
    }
  }

  // DKIM check (only for known presets with deterministic selectors)
  let dkimOk: boolean | null = null;
  if (expectation) {
    const selectorChecks = await Promise.all(
      expectation.dkimSelectors.map(async (sel) => {
        const fqdn = `${sel}.${domain}`;
        const [cname, txt] = await Promise.all([
          safeLookup(() => resolver.resolveCname(fqdn), timeoutMs),
          safeLookup(() => resolver.resolveTxt(fqdn), timeoutMs),
        ]);
        if ((!cname.ok && cname.transientError) || (!txt.ok && txt.transientError)) {
          issues.add("dns_lookup_failed");
        }
        const hasCname = cname.ok && cname.value.length > 0;
        const hasTxt = txt.ok && txt.value.some((chunks) => /v=dkim1|p=/i.test(chunks.join("")));
        return hasCname || hasTxt;
      }),
    );
    dkimOk = selectorChecks.some(Boolean);
    if (!dkimOk) {
      issues.add("missing_dkim");
    }
  }

  // DMARC check (CNAME or TXT starting with v=DMARC1)
  const hasDmarcCname = dmarcCnameRes.ok && dmarcCnameRes.value.length > 0;
  const hasDmarcTxt =
    dmarcTxtRes.ok &&
    dmarcTxtRes.value.some((chunks) => /^v=dmarc1\b/i.test(chunks.join("").trim()));
  const dmarcOk = hasDmarcCname || hasDmarcTxt;
  if (!dmarcOk) {
    issues.add("missing_dmarc");
  }

  const ready =
    mxOk &&
    !forwardingOnlyMx &&
    (mxMatchesPreset === null || mxMatchesPreset) &&
    spfOk &&
    (spfMatchesPreset === null || spfMatchesPreset) &&
    (dkimOk === null || dkimOk) &&
    dmarcOk &&
    !issues.has("dns_lookup_failed");

  return {
    checked: true,
    providerPreset,
    mxOk,
    mxMatchesPreset,
    forwardingOnlyMx,
    spfOk,
    spfMatchesPreset,
    dkimOk,
    dmarcOk,
    ready,
    issues: Array.from(issues),
  };
}
