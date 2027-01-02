import type { Page } from "playwright";
import * as cheerio from "cheerio";
import type { PiiProfile } from "../pii.js";
import { resolveChallengePageSolver } from "../builtin-solver.js";
import {
  detectAntiBotInHtml,
  hasAntiBotMarkerOnPage,
  isBlockingInterstitialHtml,
  isExplicitRateLimitResponse,
  resolveSafeBrokerListingUrl,
} from "./detection.js";
import type { SearchCandidate } from "./matching.js";
import { toUsStateCode } from "./us-states.js";
import { collectPaginatedCandidates } from "./pagination.js";
import {
  SearchBlockedError,
  type BrokerAdapter,
  type RemovalResult,
  type SearchRequestDescription,
} from "./types.js";

function slugLower(raw: string): string {
  const replaced = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = replaced.length;
  while (start < end && replaced.charCodeAt(start) === 45) start += 1;
  while (end > start && replaced.charCodeAt(end - 1) === 45) end -= 1;
  return replaced.slice(start, end);
}

/**
 * Builds SearchPeopleFREE's public search route from the person's name and
 * optional city/state only. Street, ZIP, date of birth, email, and phone are
 * never included in the URL or outbound search values.
 */
export function buildSearchPeopleFreeSearchUrl(minimalProfile: Partial<PiiProfile>): string {
  const name = [minimalProfile.firstName, minimalProfile.lastName].filter(Boolean).map((part) => slugLower(part!)).filter(Boolean).join("-");
  const base = `https://www.searchpeoplefree.com/find/${encodeURIComponent(name)}`;
  const address = minimalProfile.addresses?.[0];
  const state = toUsStateCode(address?.state)?.toLowerCase();
  const city = address?.city ? slugLower(address.city) : "";
  if (state && city) return `${base}/${state}/${encodeURIComponent(city)}`;
  if (state) return `${base}/${state}`;
  return base;
}

function trailingId(url: string): string {
  const path = url.split(/[?#]/, 1)[0] ?? url;
  const segment = path.split("/").filter(Boolean).at(-1);
  return segment ?? url;
}

/** Parses person-result article markup returned by SearchPeopleFREE. */
export function parseSearchPeopleFreeResults(html: string): SearchCandidate[] {
  const $ = cheerio.load(html);
  const candidates: SearchCandidate[] = [];

  $("article").each((_index, article) => {
    const $card = $(article);
    const $nameLink = $card.find("h2 a").first();
    const href = $nameLink.attr("href");
    const fallbackHref = $card.find("a.btn-continue[href]").first().attr("href");
    // Editorial and footer articles are not person results. A heading link
    // plus the verified continuation link is accepted when the profile href
    // itself is absent, matching the site's fallback card shape.
    if (!$nameLink.length || (!href && !fallbackHref)) return;
    if (href && !href.includes("/find/")) return;
    const profileUrl = resolveSafeBrokerListingUrl(
      href || fallbackHref,
      "https://www.searchpeoplefree.com",
      ["/find/"],
    );
    if (!profileUrl) return;
    const candidateId = trailingId(profileUrl);
    if (!candidateId) return;

    const directName = $nameLink
      .contents()
      .filter((_i, node) => node.type === "text")
      .map((_i, node) => $(node).text())
      .get()
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const observedName = directName || undefined;

    let observedCity: string | undefined;
    let observedState: string | undefined;
    $nameLink.find("span").each((_i, span) => {
      if (observedCity) return;
      const location = $(span).text().match(/^\s*in\s+(.+?),\s*([A-Z]{2})\b/i);
      if (location) {
        const normalizedState = toUsStateCode(location[2]);
        if (normalizedState) {
          observedCity = location[1]?.trim();
          observedState = normalizedState;
        }
      }
    });

    const ageText = $card.find("h3").first().text();
    const ageMatch = ageText.match(/Age\s*(\d+\+?)/i);
    const observedAgeRange = ageMatch?.[1];

    const aliases: string[] = [];
    $nameLink.find("span").each((_i, span) => {
      const $span = $(span);
      const isAliasMarker = $span.find("b.text-aka").length > 0;
      if (!isAliasMarker) return;
      const alias = $span.text().replace(/^\s*(?:also\s+)?(?:known\s+as\s+|aka\s*)/i, "").trim();
      if (alias) aliases.push(alias);
    });

    const priorLocations: string[] = [];
    $card.find("i").each((_i, label) => {
      if (!/Used to live in:/i.test($(label).text())) return;
      const chunks: string[] = [];
      let sibling = $(label).next();
      while (sibling.length && !(sibling.is("i.d-block"))) {
        const text = sibling.text().trim();
        if (text) chunks.push(text);
        sibling = sibling.next();
      }
      if (!chunks.length) {
        const parent = $(label).parent();
        const content = parent.text().replace($(label).text(), "").trim();
        if (content) chunks.push(content);
      }
      const prior = chunks.join(" ").replace(/\s+/g, " ").trim();
      if (prior) priorLocations.push(prior);
    });

    const relatives: string[] = [];
    const seenRelatives = new Set<string>();
    const selfNameKey = observedName?.replace(/\s+/g, " ").trim().toLowerCase();
    $card.find("i").each((_i, label) => {
      if (!/Spouse|Relatives|partner|family/i.test($(label).text())) return;
      let sibling = $(label).next();
      while (sibling.length && !sibling.is("i.d-block")) {
        const links = sibling.is('a[href*="/find/"]') ? sibling : sibling.find('a[href*="/find/"]');
        links.each((_j, link) => {
          const $link = $(link);
          if ($link.hasClass("btn-continue")) return;
          const name = $link.text().replace(/\s+/g, " ").trim();
          const key = name.toLowerCase();
          if (name && key !== selfNameKey && !seenRelatives.has(key)) {
            seenRelatives.add(key);
            relatives.push(name);
          }
        });
        sibling = sibling.next();
      }
    });

    const extra: Record<string, string> = {};
    if (aliases.length) extra.aliases = aliases.join("; ");
    if (priorLocations.length) extra.priorAddresses = priorLocations.join("; ");

    candidates.push({
      candidateId,
      profileUrl,
      observedName,
      observedCity,
      observedState,
      observedAgeRange,
      observedRelatives: relatives.length ? relatives : undefined,
      ...(Object.keys(extra).length ? { extra } : {}),
    });
  });

  return candidates;
}

function looksChallenged(html: string): boolean {
  return isBlockingInterstitialHtml(html) || detectAntiBotInHtml(html);
}

function isVerifiedSearchPeopleFreeEmpty(status: number, html: string): boolean {
  if (status === 404) return true;
  return (
    status === 200 &&
    /could not be found|not currently associated with any records|\bno records found\b|\b0 records\b|\bno results\b/i.test(
      html,
    )
  );
}

/** SearchPeopleFREE public directory adapter. */
export class SearchPeopleFreeAdapter implements BrokerAdapter {
  readonly brokerId = "searchpeoplefree";
  readonly brokerName = "SearchPeopleFREE";
  readonly complianceEmail = "support@searchpeoplefree.com";
  readonly legalEntityName = "SearchPeopleFREE";
  readonly complianceSource = "searchpeoplefree.com/privacy-policy, verified 2026-12-15";
  readonly method = "form" as const;
  readonly searchUrl = "https://www.searchpeoplefree.com/";
  readonly optOutUrl = "https://www.searchpeoplefree.com/opt-out";
  readonly requiredFields = ["firstName", "lastName", "emails"] as const;
  readonly searchFields = ["firstName", "lastName", "addresses"] as const;
  readonly searchCapability = "working" as const;
  readonly searchCapabilityReason =
    "Live Playwright name + city/state search on www.searchpeoplefree.com (with automatic FlareSolverr fallback on Cloudflare JS challenges; VPN bypass may be required on blocked ASNs).";
  readonly optOutCapability = "manual_email" as const;
  readonly optOutCapabilityReason =
    "Use the match-gated compliance email workflow (support@searchpeoplefree.com) or manual opt-out at searchpeoplefree.com/opt-out.";

  describeSearchRequest(minimalProfile: Partial<PiiProfile>): SearchRequestDescription {
    const address = minimalProfile.addresses?.[0];
    const state = toUsStateCode(address?.state);
    const city = address?.city?.trim();
    const valuesSent: Record<string, string> = {};
    if (minimalProfile.firstName) valuesSent.firstName = minimalProfile.firstName;
    if (minimalProfile.lastName) valuesSent.lastName = minimalProfile.lastName;
    if (state) valuesSent.state = state;
    if (state && city) valuesSent.city = city;
    return {
      targetUrl: buildSearchPeopleFreeSearchUrl(minimalProfile),
      transport: "playwright",
      fieldsSent: state ? ["firstName", "lastName", "addresses"] : ["firstName", "lastName"],
      valuesSent,
    };
  }

  async search(page: Page, minimalProfile: Partial<PiiProfile>): Promise<SearchCandidate[]> {
    const firstName = minimalProfile.firstName?.trim();
    const lastName = minimalProfile.lastName?.trim();
    if (!firstName || !lastName) return [];

    const primaryUrl = buildSearchPeopleFreeSearchUrl(minimalProfile);
    const address = minimalProfile.addresses?.[0];
    const state = toUsStateCode(address?.state);
    const fallbackUrl = state && address?.city?.trim()
      ? buildSearchPeopleFreeSearchUrl({ firstName, lastName, addresses: [{ city: "", state, street: "", zip: "", country: "US" }] })
      : undefined;

    const evaluateResponse = (
      status: number,
      html: string,
      transport: "playwright" | "flaresolverr",
      targetUrl: string,
    ): { candidates: SearchCandidate[]; verifiedEmpty: boolean } => {
      if (isExplicitRateLimitResponse(status, html)) {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          `SearchPeopleFREE returned HTTP ${status || 429} or explicit rate-limit text via ${transport}.`,
          { transport, targetUrl },
        );
      }
      if (status === 403 || looksChallenged(html)) {
        throw new SearchBlockedError(
          "ANTIBOT_BLOCKED",
          `SearchPeopleFREE remained behind an anti-bot challenge via ${transport}.`,
          { transport, targetUrl },
        );
      }
      if (status === 0 || status >= 500 || (status !== 200 && status !== 404)) {
        throw new SearchBlockedError(
          "SEARCH_FAILED",
          `SearchPeopleFREE returned unexpected HTTP ${status || "no-response"} via ${transport}.`,
          { transport, targetUrl },
        );
      }
      if (status === 200) {
        const candidates = parseSearchPeopleFreeResults(html);
        if (candidates.length > 0) return { candidates, verifiedEmpty: false };
      }
      if (isVerifiedSearchPeopleFreeEmpty(status, html)) {
        return { candidates: [], verifiedEmpty: true };
      }
      throw new SearchBlockedError(
        "UNVERIFIED_RESULT_DOM",
        `SearchPeopleFREE returned HTTP ${status} via ${transport} without recognizable result cards or a verified no-results state.`,
        { transport, targetUrl },
      );
    };

    const waitBeforeNextPage = async () => {
      await page.waitForTimeout(900 + Math.floor(Math.random() * 800));
    };

    const useFlareSolverr = async (
      targetUrl: string,
    ): Promise<{ candidates: SearchCandidate[]; verifiedEmpty: boolean }> => {
      const client = resolveChallengePageSolver();
      if (!client) {
        throw new SearchBlockedError(
          "ANTIBOT_BLOCKED",
          "SearchPeopleFREE anti-bot challenge blocked search; neither built-in solver nor FlareSolverr is enabled.",
          { transport: "playwright", targetUrl },
        );
      }
      try {
        const solution = await client.solve(targetUrl);
        const firstPageHtml = solution.response ?? "";
        const firstPage = evaluateResponse(solution.status ?? 0, firstPageHtml, client.transport, targetUrl);
        if (firstPage.candidates.length === 0) return firstPage;
        // The browser is blocked, so the solver has to read the other pages too.
        const paginated = await collectPaginatedCandidates({
          initialUrl: targetUrl,
          maxPages: 5,
          delayBeforeNextPage: waitBeforeNextPage,
          fetchPage: async (url, pageNumber) => {
            if (pageNumber === 1) return { html: firstPageHtml, finalUrl: targetUrl };
            const next = await client.solve(url);
            const html = next.response ?? "";
            evaluateResponse(next.status ?? 0, html, client.transport, url);
            return { html, finalUrl: url };
          },
          parsePage: (pageHtml) => parseSearchPeopleFreeResults(pageHtml),
        });
        return { candidates: paginated.candidates, verifiedEmpty: false };
      } catch (err) {
        if (err instanceof SearchBlockedError) throw err;
        const rateLimited = /429|too many requests|rate[- ]?limit/i.test(
          err instanceof Error ? err.message : String(err),
        );
        throw new SearchBlockedError(
          rateLimited ? "WAF_RATE_LIMITED" : "ANTIBOT_BLOCKED",
          rateLimited
            ? "SearchPeopleFREE challenge solver request was rate-limited."
            : "SearchPeopleFREE challenge solver could not clear the anti-bot challenge.",
          { transport: client.transport, targetUrl, cause: err },
        );
      }
    };

    const tryPlaywrightUrl = async (
      targetUrl: string,
    ): Promise<{ candidates: SearchCandidate[]; verifiedEmpty: boolean }> => {
      const response = await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
      await page.waitForTimeout(1000);
      const status = response?.status() ?? 0;
      const html = await page.content();
      if (isExplicitRateLimitResponse(status, html)) {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          `SearchPeopleFREE returned HTTP ${status || 429} or explicit rate-limit text; stopped without retrying.`,
          { transport: "playwright", targetUrl },
        );
      }
      if (status === 403 || (await hasAntiBotMarkerOnPage(page)) || looksChallenged(html)) {
        return await useFlareSolverr(targetUrl);
      }
      const firstEval = evaluateResponse(status, html, "playwright", targetUrl);
      if (firstEval.candidates.length === 0) return firstEval;
      const paginated = await collectPaginatedCandidates({
        initialUrl: (typeof page.url === "function" ? page.url() : "") || targetUrl,
        maxPages: 5,
        delayBeforeNextPage: waitBeforeNextPage,
        fetchPage: async (url, pageNumber) => {
          if (pageNumber === 1) {
            return { html, finalUrl: (typeof page.url === "function" ? page.url() : "") || targetUrl };
          }
          const nextRes = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
          await page.waitForTimeout(1000);
          const nextStatus = nextRes?.status() ?? 0;
          const nextHtml = await page.content();
          if (
            nextStatus !== 200 ||
            isExplicitRateLimitResponse(nextStatus, nextHtml) ||
            looksChallenged(nextHtml)
          ) {
            throw new Error(`Pagination stopped on page ${pageNumber} (HTTP ${nextStatus})`);
          }
          return { html: nextHtml, finalUrl: (typeof page.url === "function" ? page.url() : "") || url };
        },
        parsePage: (pageHtml) => parseSearchPeopleFreeResults(pageHtml),
      });
      return { candidates: paginated.candidates, verifiedEmpty: false };
    };

    try {
      const firstPass = await tryPlaywrightUrl(primaryUrl);
      if (firstPass.candidates.length > 0 || !fallbackUrl || !firstPass.verifiedEmpty) {
        return firstPass.candidates;
      }
      await page.waitForTimeout(2000 + Math.floor(Math.random() * 2000));
      return (await tryPlaywrightUrl(fallbackUrl)).candidates;
    } catch (err) {
      if (err instanceof SearchBlockedError) throw err;
      throw new SearchBlockedError(
        "SEARCH_FAILED",
        "SearchPeopleFREE search navigation failed.",
        { transport: "playwright", targetUrl: primaryUrl, cause: err },
      );
    }
  }

  async optOut(_page: Page, _profile: Partial<PiiProfile>): Promise<RemovalResult> {
    return {
      broker: this.brokerId,
      status: "requires_manual_verification",
      timestamp: new Date().toISOString(),
      evidence: {
        reason: "Manual compliance email or opt-out verification is required; no automated request was submitted.",
      },
    };
  }
}
