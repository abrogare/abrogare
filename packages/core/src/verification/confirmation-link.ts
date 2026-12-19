import type { Page } from "playwright";

export interface ConfirmationLinkTrustPolicy {
  /** Allowed broker URLs or origins (e.g. adapter.origin, adapter.optOutUrl, sharedPortalFamily.portalUrl). */
  allowedUrls: readonly string[];
  /** Optional explicit extra trusted registrable domains (e.g. vendor portal domain). */
  extraAllowedDomains?: readonly string[];
}

export interface EvaluatedConfirmationLink {
  url: string;
  host: string | null;
  registrableDomain: string | null;
  domainTrusted: boolean;
  safeToVisit: boolean;
  rejectionReason?: string;
}

export interface ConfirmLinkClickResult {
  confirmed: boolean;
  statusCode?: number;
  finalUrl?: string;
  finalDomainTrusted?: boolean;
  reason: string;
}

const TWO_LEVEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "me.uk",
  "net.uk",
  "ltd.uk",
  "plc.uk",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "co.nz",
  "org.nz",
  "net.nz",
  "govt.nz",
  "com.br",
  "org.br",
  "net.br",
  "gov.br",
  "co.jp",
  "ne.jp",
  "or.jp",
  "go.jp",
  "ac.jp",
  "co.kr",
  "or.kr",
  "go.kr",
  "co.in",
  "org.in",
  "net.in",
  "gov.in",
  "ac.in",
  "co.za",
  "org.za",
  "gov.za",
  "com.mx",
  "org.mx",
  "gob.mx",
  "com.sg",
  "org.sg",
  "gov.sg",
  "com.hk",
  "org.hk",
  "gov.hk",
  "com.tw",
  "org.tw",
  "gov.tw",
  "com.ar",
  "com.tr",
  "com.cn",
  "org.cn",
  "gov.cn",
  "co.il",
  "org.il",
  "gov.il",
  "co.id",
  "or.id",
  "go.id",
  "co.th",
  "or.th",
  "go.th",
  "co.ca",
  "gc.ca",
]);

const CONFIRMATION_PATH_HINTS: readonly string[] = [
  "confirm",
  "verify",
  "optout",
  "opt-out",
  "opt_out",
  "remove",
  "removal",
  "suppress",
  "suppression",
  "delete",
  "privacy",
  "unsubscribe",
  "token",
];

const UNTRUSTED_HOST_SUFFIXES: readonly string[] = [
  ".local",
  ".localhost",
  ".internal",
  ".localdomain",
  ".lan",
  ".home",
  ".arpa",
];

const MAX_SCAN_CHARS = 32_768;
const MAX_URL_LENGTH = 2048;

export function getRegistrableDomain(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/\.$/, "");
  const withoutWww = clean.startsWith("www.") ? clean.slice(4) : clean;
  const labels = withoutWww.split(".").filter(Boolean);
  if (labels.length < 2) return "";
  const lastTwo = labels.slice(-2).join(".");
  if (TWO_LEVEL_PUBLIC_SUFFIXES.has(lastTwo)) {
    // Reject bare two-level public suffixes (e.g. "ac.uk", "co.uk") so they can never be trusted
    if (labels.length < 3) return "";
    return labels.slice(-3).join(".");
  }
  return lastTwo;
}

/** Pure-JS IPv4 / IPv6 / integer-IP literal detector (avoids importing node:net). */
function isIpLiteral(host: string): boolean {
  if (host.includes(":")) return true; // IPv6 literal
  if (/^\d+$/.test(host)) return true; // single integer IPv4 (e.g. 2130706433)
  if (/^0x[0-9a-f]+$/i.test(host)) return true; // hex IPv4
  const parts = host.split(".");
  if (parts.length === 4 && parts.every((p) => /^(?:\d{1,3}|0x[0-9a-f]+)$/i.test(p))) {
    return true;
  }
  return false;
}

function isDisallowedHost(hostname: string): string | null {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return "Empty hostname.";
  if (host === "localhost" || host === "ip6-localhost" || host === "ip6-loopback") {
    return "Loopback hostnames are forbidden.";
  }
  for (const suffix of UNTRUSTED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return `Private or internal hostname suffix "${suffix}" is forbidden.`;
    }
  }
  // Reject any raw IPv4 / IPv6 literal (blocks 127.0.0.1, 10.x, 169.254.169.254, ::1, etc.)
  if (isIpLiteral(host)) {
    return "Raw IP address URLs are forbidden for confirmation links.";
  }
  if (!host.includes(".")) {
    return "Single-label hostnames are forbidden.";
  }
  return null;
}

function buildTrustedDomainSet(policy: ConfirmationLinkTrustPolicy): Set<string> {
  const trusted = new Set<string>();
  for (const raw of policy.allowedUrls) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "https:" && !isDisallowedHost(parsed.hostname)) {
        const reg = getRegistrableDomain(parsed.hostname);
        if (reg) trusted.add(reg);
      }
    } catch {
      // Ignore malformed reference URLs safely.
    }
  }
  for (const domain of policy.extraAllowedDomains ?? []) {
    const clean = domain.trim().toLowerCase();
    if (clean && !isDisallowedHost(clean)) {
      const reg = getRegistrableDomain(clean);
      if (reg) trusted.add(reg);
    }
  }
  return trusted;
}

function trimTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (
      ch === "." ||
      ch === "," ||
      ch === ";" ||
      ch === ":" ||
      ch === ")" ||
      ch === "]" ||
      ch === ">" ||
      ch === '"' ||
      ch === "'" ||
      ch === "!" ||
      ch === "?"
    ) {
      end -= 1;
    } else {
      break;
    }
  }
  return raw.slice(0, end);
}

/**
 * Evaluates whether a single URL is strictly HTTPS, SSRF-safe (public FQDN,
 * no credentials, no IP literals/private suffixes), and bound to a trusted
 * registrable domain from the broker's policy.
 */
export function verifyConfirmationLinkSafety(
  rawUrl: string,
  policy: ConfirmationLinkTrustPolicy,
): EvaluatedConfirmationLink {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    return {
      url: trimmed.slice(0, 128),
      host: null,
      registrableDomain: null,
      domainTrusted: false,
      safeToVisit: false,
      rejectionReason: "URL is empty or exceeds maximum length.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      url: trimmed,
      host: null,
      registrableDomain: null,
      domainTrusted: false,
      safeToVisit: false,
      rejectionReason: "Malformed URL.",
    };
  }

  if (parsed.protocol !== "https:") {
    return {
      url: parsed.toString(),
      host: parsed.hostname || null,
      registrableDomain: null,
      domainTrusted: false,
      safeToVisit: false,
      rejectionReason: `Only https:// confirmation links are permitted (got ${parsed.protocol}).`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      url: parsed.toString(),
      host: parsed.hostname,
      registrableDomain: null,
      domainTrusted: false,
      safeToVisit: false,
      rejectionReason: "URLs containing embedded credentials are forbidden.",
    };
  }

  if (parsed.port && parsed.port !== "443") {
    return {
      url: parsed.toString(),
      host: parsed.hostname,
      registrableDomain: null,
      domainTrusted: false,
      safeToVisit: false,
      rejectionReason: `Non-standard HTTPS port ${parsed.port} is forbidden.`,
    };
  }

  const hostBlockReason = isDisallowedHost(parsed.hostname);
  if (hostBlockReason) {
    return {
      url: parsed.toString(),
      host: parsed.hostname,
      registrableDomain: null,
      domainTrusted: false,
      safeToVisit: false,
      rejectionReason: hostBlockReason,
    };
  }

  const domain = getRegistrableDomain(parsed.hostname);
  const trustedDomains = buildTrustedDomainSet(policy);
  if (trustedDomains.size === 0 || !trustedDomains.has(domain)) {
    return {
      url: parsed.toString(),
      host: parsed.hostname.toLowerCase(),
      registrableDomain: domain,
      domainTrusted: false,
      safeToVisit: false,
      rejectionReason: `Destination domain "${domain}" does not match the broker's verified domains (${[...trustedDomains].join(", ") || "none"}).`,
    };
  }

  return {
    url: parsed.toString(),
    host: parsed.hostname.toLowerCase(),
    registrableDomain: domain,
    domainTrusted: true,
    safeToVisit: true,
  };
}

/**
 * Extracts and scores all URLs from a broker reply body using a linear-time
 * scan (no polynomial regexes), returning evaluated confirmation candidates
 * sorted with domain-trusted confirmation-looking links first.
 */
export function extractConfirmationLinks(
  replyText: string,
  policy: ConfirmationLinkTrustPolicy,
): EvaluatedConfirmationLink[] {
  const text = replyText.slice(0, MAX_SCAN_CHARS);
  const seen = new Set<string>();
  const rawUrls: string[] = [];

  let cursor = 0;
  while (cursor < text.length) {
    const httpIdx = text.indexOf("http", cursor);
    if (httpIdx === -1) break;
    const isHttps = text.startsWith("https://", httpIdx);
    const isHttp = text.startsWith("http://", httpIdx);
    if (!isHttps && !isHttp) {
      cursor = httpIdx + 4;
      continue;
    }

    let end = httpIdx;
    while (end < text.length) {
      const code = text.charCodeAt(end);
      // Stop on whitespace, angle brackets, quotes, or control chars
      if (
        code <= 32 ||
        code === 60 || // <
        code === 62 || // >
        code === 34 || // "
        code === 39 // '
      ) {
        break;
      }
      end += 1;
    }

    const candidate = trimTrailingPunctuation(text.slice(httpIdx, end));
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      rawUrls.push(candidate);
    }
    cursor = end;
  }

  const evaluated = rawUrls.map((url) => verifyConfirmationLinkSafety(url, policy));

  const score = (item: EvaluatedConfirmationLink): number => {
    let s = item.safeToVisit ? 100 : 0;
    const lower = item.url.toLowerCase();
    for (const hint of CONFIRMATION_PATH_HINTS) {
      if (lower.includes(hint)) {
        s += 10;
        break;
      }
    }
    return s;
  };

  return evaluated.sort((a, b) => score(b) - score(a));
}

/**
 * Visits a strictly domain-verified confirmation link through Playwright's
 * sandboxed browser context. Fails closed BEFORE navigating if the URL fails
 * `verifyConfirmationLinkSafety`, and ALSO re-verifies the post-redirect final
 * URL against the same domain trust policy so open redirects cannot silently
 * confirm against an attacker-controlled host.
 */
export async function clickVerifiedConfirmationLink(
  page: Page,
  rawUrl: string,
  policy: ConfirmationLinkTrustPolicy,
  options?: { allowAutoConfirm?: boolean; timeoutMs?: number },
): Promise<ConfirmLinkClickResult> {
  if (!options?.allowAutoConfirm) {
    return {
      confirmed: false,
      reason:
        "Automatic confirmation-link clicks are disabled by default. Review the verified link manually or opt in explicitly.",
    };
  }

  const preCheck = verifyConfirmationLinkSafety(rawUrl, policy);
  if (!preCheck.safeToVisit) {
    return {
      confirmed: false,
      finalDomainTrusted: false,
      reason: `Blocked unsafe confirmation link: ${preCheck.rejectionReason ?? "untrusted destination"}`,
    };
  }

  let blockedRedirectReason: string | null = null;
  let blockedRedirectUrl: string | null = null;
  const hasRouteApi = typeof page.route === "function" && typeof page.unroute === "function";
  const navigationGuard = async (route: Parameters<Parameters<Page["route"]>[1]>[0]) => {
    const req = route.request();
    const reqUrl = req.url();
    if (req.isNavigationRequest()) {
      const hopCheck = verifyConfirmationLinkSafety(reqUrl, policy);
      if (!hopCheck.safeToVisit) {
        blockedRedirectUrl = reqUrl;
        blockedRedirectReason =
          hopCheck.rejectionReason ?? "Redirect hop targeted an untrusted or non-HTTPS host.";
        await route.abort("blockedbyclient");
        return;
      }
    }
    await route.continue();
  };

  try {
    if (hasRouteApi) {
      await page.route("**/*", navigationGuard);
    }
    const response = await page.goto(preCheck.url, {
      waitUntil: "domcontentloaded",
      timeout: options.timeoutMs ?? 20_000,
    });
    if (blockedRedirectReason) {
      return {
        confirmed: false,
        finalUrl: blockedRedirectUrl ?? preCheck.url,
        finalDomainTrusted: false,
        reason: `Blocked unsafe confirmation redirect hop before navigation: ${blockedRedirectReason}`,
      };
    }
    const statusCode = response?.status() ?? 0;
    const finalUrl = page.url() || preCheck.url;
    const postCheck = verifyConfirmationLinkSafety(finalUrl, policy);

    if (!postCheck.safeToVisit) {
      return {
        confirmed: false,
        statusCode,
        finalUrl,
        finalDomainTrusted: false,
        reason: `Confirmation link redirected off trusted broker domain: ${postCheck.rejectionReason ?? "untrusted redirect"}`,
      };
    }

    if (statusCode < 200 || statusCode >= 400) {
      return {
        confirmed: false,
        statusCode,
        finalUrl,
        finalDomainTrusted: true,
        reason: `Confirmation link returned HTTP ${statusCode}.`,
      };
    }

    return {
      confirmed: true,
      statusCode,
      finalUrl,
      finalDomainTrusted: true,
      reason: `Verified confirmation link completed on trusted domain "${postCheck.registrableDomain}" (HTTP ${statusCode}).`,
    };
  } catch (err) {
    if (blockedRedirectReason) {
      return {
        confirmed: false,
        finalUrl: blockedRedirectUrl ?? preCheck.url,
        finalDomainTrusted: false,
        reason: `Blocked unsafe confirmation redirect hop before navigation: ${blockedRedirectReason}`,
      };
    }
    return {
      confirmed: false,
      reason: `Confirmation link navigation failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (hasRouteApi) {
      await page.unroute("**/*", navigationGuard).catch(() => {});
    }
  }
}
