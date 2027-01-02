import * as cheerio from "cheerio";
import type { SearchCandidate } from "./matching.js";

export const DEFAULT_MAX_SEARCH_PAGES = 5;
export const HARD_MAX_SEARCH_PAGES = 10;
export const DEFAULT_MAX_PAGINATED_CANDIDATES = 500;

export interface PaginatedPageResult {
  html: string;
  finalUrl?: string;
}

export interface CollectPaginatedCandidatesInput {
  initialUrl: string;
  fetchPage: (url: string, pageNumber: number) => Promise<PaginatedPageResult>;
  parsePage: (html: string, pageUrl: string) => SearchCandidate[];
  maxPages?: number;
  maxCandidates?: number;
  /** Optional inter-page polite delay callback (defaults to no delay in unit tests). */
  delayBeforeNextPage?: (pageNumber: number) => Promise<void>;
  /**
   * Optional custom next-page extractor; defaults to `extractNextPageUrl`.
   */
  extractNextUrl?: (html: string, currentUrl: string) => string | null;
}

export interface CollectPaginatedCandidatesResult {
  candidates: SearchCandidate[];
  pagesFetched: number;
  stoppedReason:
    | "no_next_page"
    | "max_pages_reached"
    | "max_candidates_reached"
    | "cycle_detected"
    | "next_page_error";
}

function normalizeUrlForComparison(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    return u.toString();
  } catch {
    return raw.trim();
  }
}

/**
 * Extracts a safe, same-origin HTTPS next-page URL from search result HTML.
 *
 * Security invariants (Spec 023 AC-1 / DISA ASD STIG V-222610):
 * - Rejects non-HTTPS schemes (`http:`, `javascript:`, `data:`, `file:`)
 * - Rejects credential-bearing URLs (`user:pass@host`)
 * - Rejects cross-origin links (must match `currentUrl`'s exact origin)
 * - Rejects self-links (ignoring URL fragment)
 */
export function extractNextPageUrl(html: string, currentUrl: string): string | null {
  let base: URL;
  try {
    base = new URL(currentUrl);
  } catch {
    return null;
  }
  if (base.protocol !== "https:") return null;

  const $ = cheerio.load(html);
  const rawCandidates: string[] = [];

  const pushHref = (href: string | undefined) => {
    const trimmed = href?.trim();
    if (trimmed) rawCandidates.push(trimmed);
  };

  // 1. Standard semantic rel="next" (<link> or <a>)
  pushHref($('link[rel="next"]').first().attr("href"));
  pushHref($('a[rel="next"]').first().attr("href"));

  // 2. Common pagination next-button selectors
  for (const selector of [
    'a[aria-label*="next" i]',
    'a[title*="next" i]',
    '.pagination a.next',
    '.pagination li.next a',
    'nav[aria-label*="pagination" i] a.next',
    'a.next-page',
    'a.pagination-next',
  ]) {
    $(selector).each((_, el) => pushHref($(el).attr("href")));
  }

  // 3. Anchor text fallback ("Next", "Next Page", "Next »", "›", "»")
  $("a[href]").each((_, el) => {
    const text = $(el).text().replace(/\s+/g, " ").trim();
    if (/^(next(\s+page)?|next\s*[›»>]|[›»])$/i.test(text)) {
      pushHref($(el).attr("href"));
    }
  });

  const normalizedCurrent = normalizeUrlForComparison(base.toString());

  for (const href of rawCandidates) {
    if (/^(javascript|data|mailto|tel|file):/i.test(href) || href.startsWith("#")) {
      continue;
    }
    let resolved: URL;
    try {
      resolved = new URL(href, base);
    } catch {
      continue;
    }
    if (resolved.protocol !== "https:") continue;
    if (resolved.username || resolved.password) continue;
    if (resolved.origin !== base.origin) continue;

    resolved.hash = "";
    const normalized = resolved.toString();
    if (normalized === normalizedCurrent) continue;
    return normalized;
  }

  return null;
}

/** Lists that miss listings because a later results page failed. Adapters return such a list as it is. */
const cutShortLists = new WeakSet<readonly SearchCandidate[]>();

/**
 * Whether a later results page failed, so this list from `collectPaginatedCandidates()` may miss
 * listings. Only works on that list itself, not on a copy of it.
 */
export function isCutShort(candidates: readonly SearchCandidate[]): boolean {
  return cutShortLists.has(candidates);
}

/**
 * Walks paginated search result pages (`1..maxPages`), collecting and
 * deduplicating EVERY listing candidate across pages.
 *
 * Non-fatal degradation:
 * - Page 1 errors propagate normally to the caller (e.g., SearchBlockedError).
 * - Errors on Page 2+ stop pagination cleanly and preserve all candidates
 *   already harvested from earlier pages. `isCutShort()` tells them apart
 *   from a complete list.
 */
export async function collectPaginatedCandidates(
  input: CollectPaginatedCandidatesInput,
): Promise<CollectPaginatedCandidatesResult> {
  const maxPages = Math.max(
    1,
    Math.min(HARD_MAX_SEARCH_PAGES, Math.trunc(input.maxPages ?? DEFAULT_MAX_SEARCH_PAGES)),
  );
  const maxCandidates = Math.max(
    1,
    Math.trunc(input.maxCandidates ?? DEFAULT_MAX_PAGINATED_CANDIDATES),
  );
  const extractNext = input.extractNextUrl ?? extractNextPageUrl;

  const visited = new Set<string>();
  const seenCandidateIds = new Set<string>();
  const candidates: SearchCandidate[] = [];

  let currentUrl: string | null = input.initialUrl;
  let pagesFetched = 0;

  while (currentUrl && pagesFetched < maxPages) {
    const normalized = normalizeUrlForComparison(currentUrl);
    if (visited.has(normalized)) {
      return { candidates, pagesFetched, stoppedReason: "cycle_detected" };
    }
    visited.add(normalized);

    const pageNumber = pagesFetched + 1;
    let pageResult: PaginatedPageResult;
    if (pageNumber === 1) {
      pageResult = await input.fetchPage(currentUrl, pageNumber);
    } else {
      if (input.delayBeforeNextPage) {
        await input.delayBeforeNextPage(pageNumber);
      }
      try {
        pageResult = await input.fetchPage(currentUrl, pageNumber);
      } catch {
        // Preserve all candidates already collected from earlier pages
        cutShortLists.add(candidates);
        return { candidates, pagesFetched, stoppedReason: "next_page_error" };
      }
    }

    pagesFetched += 1;
    const effectiveUrl = pageResult.finalUrl || currentUrl;
    visited.add(normalizeUrlForComparison(effectiveUrl));

    const parsed = input.parsePage(pageResult.html, effectiveUrl);
    for (const candidate of parsed) {
      const id = candidate.candidateId?.trim();
      if (!id || seenCandidateIds.has(id)) continue;
      seenCandidateIds.add(id);
      candidates.push(candidate);
      if (candidates.length >= maxCandidates) {
        return { candidates, pagesFetched, stoppedReason: "max_candidates_reached" };
      }
    }

    if (pagesFetched >= maxPages) {
      return { candidates, pagesFetched, stoppedReason: "max_pages_reached" };
    }

    const nextUrl = extractNext(pageResult.html, effectiveUrl);
    if (!nextUrl) {
      return { candidates, pagesFetched, stoppedReason: "no_next_page" };
    }
    if (visited.has(normalizeUrlForComparison(nextUrl))) {
      return { candidates, pagesFetched, stoppedReason: "cycle_detected" };
    }
    currentUrl = nextUrl;
  }

  return { candidates, pagesFetched, stoppedReason: "no_next_page" };
}
