import type { Frame, Page, Request, Response } from "playwright";
import { SearchBlockedError, type OutboundRequestDisclosure } from "./types.js";

/**
 * Shared anti-bot / CAPTCHA detection helpers, consolidating logic that
 * used to be independently hand-rolled (with real observed drift) in
 * advancedbackgroundchecks.ts, beenverified.ts, checkpeople.ts, spokeo.ts,
 * thatsthem.ts, usphonebook.ts, and whitepages.ts.
 *
 * Part of the "adapter-authoring kit" (docs/ADAPTER_GUIDE.md) — the goal is
 * that a new adapter gets the full, currently-known anti-bot marker set for
 * free, and a marker discovered while building one broker automatically
 * benefits every other adapter that uses this helper instead of
 * reimplementing detection locally.
 *
 * POLICY (see THREAT_MODEL.md "Anti-bot / CAPTCHA policy"): detecting these
 * markers is only ever used to fail closed to
 * "requires_manual_verification" (or, for Turnstile specifically, to hand
 * off to a real-browser locally-run solver — see turnstile-solver.ts). This
 * module never attempts to solve or defeat anything itself.
 */

/**
 * CSS selector covering every anti-bot widget marker observed live across
 * this project's adapters to date. Extend this list (not a copy of it in a
 * new adapter file) when a new marker is found on a broker.
 */
export const ANTI_BOT_CSS_SELECTOR =
  ".cf-turnstile, #cf-turnstile, [class*='cf-chl-widget'], .g-recaptcha, [class*='recaptcha'], [id*='recaptcha'], iframe[src*='recaptcha'], .h-captcha, [data-sitekey*='hcaptcha'], [data-sitekey], iframe[src*='challenges.cloudflare.com']";

/**
 * Text-level markers for cases where the CSS selector can't find a widget
 * (e.g. a client-rendered app shell that only mentions the provider in a
 * <script> bundle or in plain body text, or a Cloudflare block/interstitial
 * page that has no widget at all, just a block message).
 */
const ANTI_BOT_TEXT_PATTERN =
  /cf-turnstile|cf-chl-widget|challenges\.cloudflare\.com|turnstile|g-recaptcha|recaptcha|h-captcha|hcaptcha|data-sitekey|attention required!\s*\|\s*cloudflare|sorry, you have been blocked|unable to access .+\.com/i;

/**
 * Detects Cloudflare Error 1005 ("Access denied — the owner of this website
 * has banned the autonomous system number (ASN) your IP address is in (...)"),
 * commonly returned by data brokers that block VPN/hosting ASNs at Cloudflare's
 * edge before any browser or solver runs.
 */
export function detectCloudflareAsnBlock(html: string): { blocked: boolean; asn?: string } {
  if (!html) return { blocked: false };
  const isError1005 =
    /\bError\s+1005\b/i.test(html) ||
    /has banned the autonomous system number\s*\(ASN\)/i.test(html);
  if (!isError1005) return { blocked: false };

  const asnMatch =
    /autonomous system number\s*\(ASN\)[^(]*\((\d{1,10})\)/i.exec(html) ??
    /\bASN\s*(?:#|AS)?(\d{1,10})\b/i.exec(html);
  return { blocked: true, asn: asnMatch?.[1] };
}

/**
 * Detects any known anti-bot marker in a raw HTML string (no live Page
 * needed) — useful when an adapter parses a FlareSolverr response or other
 * raw-fetched HTML directly rather than driving a live Playwright page (see
 * advancedbackgroundchecks.ts for that pattern).
 *
 * Fails closed: malformed/empty input returns false rather than throwing,
 * since the caller's own next check (e.g. verified form selectors) will
 * itself fail closed if the page isn't what was expected.
 */
export function detectAntiBotInHtml(html: string): boolean {
  if (!html) return false;
  return ANTI_BOT_TEXT_PATTERN.test(html);
}

/**
 * Detects any known anti-bot marker on a live Playwright Page: checks the
 * CSS selector first (covers rendered DOM widgets), then falls back to a
 * text-level check of the raw HTML (covers markers only present in
 * <script> bundles or challenge/block pages with no widget markup at all).
 *
 * This is the function most adapters should call from search()/optOut()
 * after page.goto() — see docs/ADAPTER_GUIDE.md for the full pattern.
 */
const BLOCKING_INTERSTITIAL_PATTERN =
  /just a moment|attention required!\s*\|\s*cloudflare|sorry, you have been blocked|access denied|verify you are human|confirm you(?:'|\u2019)re human|checking your browser|performing security verification|are you human\?|cf-turnstile|cf-chl-widget|challenges\.cloudflare\.com|<title>\s*security check\s*<\/title>|h-captcha|captcha-delivery/i;

const EXPLICIT_RATE_LIMIT_PATTERN =
  /\btoo many requests\b|\brate[- ]?limit(?:ed|ing| exceeded)?\b/i;

/**
 * Detects an active blocking interstitial or challenge page (distinct from a
 * passive `<script>` tag loaded in an otherwise normal app shell).
 */
export function isBlockingInterstitialHtml(html: string): boolean {
  if (!html) return false;
  return BLOCKING_INTERSTITIAL_PATTERN.test(html);
}

/**
 * Detects HTTP 429 or explicit rate-limit text so the throttler circuit
 * breaker cools down the broker family instead of retrying.
 */
export function isExplicitRateLimitResponse(status: number, html: string): boolean {
  return status === 429 || EXPLICIT_RATE_LIMIT_PATTERN.test(html || "");
}

/**
 * Whether a page failed to load, so a lack of results on it proves nothing.
 * Brokers also answer with a 404 when a name has no listings, so that counts as loaded.
 */
export function failedToLoad(status: number): boolean {
  return status !== 404 && (status < 200 || status >= 400);
}

/**
 * The HTTP status of the page that is shown now, or 0 if it cannot be read. A solved challenge
 * or a sent form loads another page, so the status of the first request can be outdated.
 */
export async function currentPageStatus(page: {
  evaluate: (read: () => number) => Promise<number>;
}): Promise<number> {
  try {
    return await page.evaluate(() => {
      const [navigation] = performance.getEntriesByType("navigation" as never) as unknown as Array<{
        responseStatus?: number;
      }>;
      return navigation?.responseStatus ?? 0;
    });
  } catch {
    return 0;
  }
}

/**
 * Sends a form and returns the HTTP status of its answer, or 0 if there was none. Some forms load
 * another page. Others stay on their page and get the answer in the background, so the status of
 * the page alone would hide an outage.
 */
export async function submittedFormStatus(page: Page, send: () => Promise<unknown>): Promise<number> {
  const site = (url: string) => new URL(url).hostname.split(".").slice(-2).join(".");
  // If the page sends the same request again, the last answer counts.
  const answers = new Map<string, number>();
  const note = (request: Request, status: number) => {
    const url = request.url();
    if (!["xhr", "fetch"].includes(request.resourceType()) || site(url) !== site(page.url())) return;
    // Cloudflare's own checks also fail on healthy pages.
    if (new URL(url).pathname.startsWith("/cdn-cgi/")) return;
    answers.set(`${request.method()} ${url} ${request.postData() ?? ""}`, status);
  };
  const onResponse = (response: Response) => note(response.request(), response.status());
  const onFailure = (request: Request) => {
    // Loading another page cancels the open requests of the old one.
    if (request.failure()?.errorText !== "net::ERR_ABORTED") note(request, 0);
  };
  let hasNewPage = false;
  const onNavigation = (frame: Frame) => {
    if (frame === page.mainFrame()) hasNewPage = true;
  };
  page.on("response", onResponse);
  page.on("requestfailed", onFailure);
  page.on("framenavigated", onNavigation);
  try {
    await send();
  } finally {
    page.off("response", onResponse);
    page.off("requestfailed", onFailure);
    page.off("framenavigated", onNavigation);
  }
  const statuses = [...answers.values()];
  return statuses.find(failedToLoad) ?? (hasNewPage ? undefined : statuses[0]) ?? currentPageStatus(page);
}

/** Call this before reporting that a page shows no results. */
export function assertPageLoaded(
  status: number,
  brokerName: string,
  request: { transport: OutboundRequestDisclosure["transport"]; targetUrl: string },
): void {
  if (!failedToLoad(status)) return;
  throw new SearchBlockedError(
    "SEARCH_FAILED",
    `${brokerName} returned HTTP ${status || "no-response"} instead of search results.`,
    request,
  );
}

/**
 * Resolves and validates a broker listing URL parsed from scraped HTML.
 * Accepts only HTTPS URLs on the expected broker host (exact or `www.`
 * sibling), rejects embedded credentials and unsafe schemes, and optionally
 * constrains the pathname to verified route prefixes. Returns `undefined`
 * on malformed or untrusted links rather than throwing or returning an
 * external URL.
 */
export function resolveSafeBrokerListingUrl(
  rawHref: string | undefined,
  expectedOrigin: string,
  allowedPathPrefixes?: readonly string[],
): string | undefined {
  const trimmed = rawHref?.trim();
  if (!trimmed) return undefined;
  let expected: URL;
  let resolved: URL;
  try {
    expected = new URL(expectedOrigin);
    resolved = new URL(trimmed, expected);
  } catch {
    return undefined;
  }
  if (resolved.protocol !== "https:") return undefined;
  if (resolved.username || resolved.password) return undefined;
  const expectedBase = expected.hostname.toLowerCase().replace(/^www\./, "");
  const resolvedBase = resolved.hostname.toLowerCase().replace(/^www\./, "");
  if (resolvedBase !== expectedBase) return undefined;
  if (
    allowedPathPrefixes &&
    allowedPathPrefixes.length > 0 &&
    !allowedPathPrefixes.some((prefix) => resolved.pathname.startsWith(prefix))
  ) {
    return undefined;
  }
  return resolved.toString();
}

export async function hasAntiBotMarkerOnPage(page: Page): Promise<boolean> {
  const locatorCount = await page.locator(ANTI_BOT_CSS_SELECTOR).count();
  if (locatorCount > 0) return true;

  const html = await page.content();
  return detectAntiBotInHtml(html);
}
