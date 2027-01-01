import type { Page } from "playwright";
import type { PiiProfile } from "../pii.js";
import {
  SearchBlockedError,
  type BrokerAdapter,
  type RemovalResult,
  type SearchRequestDescription,
} from "./types.js";
import type { SearchCandidate } from "./matching.js";
import { resolveChallengePageSolver } from "../builtin-solver.js";
import { assertPageLoaded, failedToLoad, hasAntiBotMarkerOnPage } from "./detection.js";
import { toUsStateName } from "./us-states.js";
import * as cheerio from "cheerio";

function slugSegment(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9-]/g, "");
}

/**
 * Builds the Spokeo public search URL using name plus optional state/city
 * from minimalProfile.addresses[0]. Never sends street address or ZIP.
 */
export function buildSpokeoSearchUrl(minimalProfile: Partial<PiiProfile>): string {
  const firstName = minimalProfile.firstName?.trim() ?? "";
  const lastName = minimalProfile.lastName?.trim() ?? "";
  const nameSlug = encodeURIComponent(`${firstName}-${lastName}`.replace(/\s+/g, "-"));
  const addr = minimalProfile.addresses?.[0];
  const stateName = toUsStateName(addr?.state);
  const city = addr?.city?.trim();
  if (stateName && city) {
    return `https://www.spokeo.com/${nameSlug}/${encodeURIComponent(slugSegment(stateName))}/${encodeURIComponent(slugSegment(city))}`;
  }
  if (stateName) {
    return `https://www.spokeo.com/${nameSlug}/${encodeURIComponent(slugSegment(stateName))}`;
  }
  return `https://www.spokeo.com/${nameSlug}`;
}

/**
 * Parses Spokeo's search-result HTML directly (via cheerio), mirroring the
 * FlareSolverr-raw-HTML-fetch pattern proven for Advanced Background Checks:
 * fetch the rendered page HTML through FlareSolverr's own solve API and
 * parse it, rather than trying to reach the live page a second time with
 * Playwright (direct Playwright navigation to spokeo.com returns a flat
 * HTTP 403 for this project's runtime — verified live 2026-09-09; the
 * FlareSolverr fetch of the same URL cleared cleanly with "Challenge not
 * detected!" and returned a real, populated results page).
 *
 * Card structure verified live 2026-09-09 (see
 * src/brokers/__fixtures__/spokeo-john-smith.html, a real saved page, not
 * fabricated) against https://www.spokeo.com/John-Smith:
 *   Each result: <div role="listitem"> ... <h3><a href="/John-Smith/{State}/{City}/{id}">
 *     {Name}, Age {N}</a></h3>
 *   <span>Locations:</span> {comma-separated "City ST" list}
 *   <span>Relatives:</span> <a href="/{Slug}">{Relative Name}</a>, ...
 *
 * As with the ABC parser, this returns every listitem found — including
 * unrelated same-name people — and leaves match filtering to the privacy
 * engine's scoreCandidate()/runRemoval(), never guessing relevance here.
 */
export function parseSpokeoResults(html: string): SearchCandidate[] {
  const $ = cheerio.load(html);
  const candidates: SearchCandidate[] = [];

  $('#name-search-results-list [role="listitem"]').each((_, el) => {
    const $item = $(el);
    const $link = $item.find('h3 a[href^="/"]').first();
    const href = $link.attr("href");
    if (!href) return;

    const linkText = $link.text().trim(); // e.g. "John L Smith, Age 69" or "...Age 69 (Deceased)"
    const ageMatch = linkText.match(/,\s*Age\s*(\d+\+?)/i);
    const observedAgeRange = ageMatch ? ageMatch[1] : undefined;
    const observedName = ageMatch ? linkText.slice(0, ageMatch.index).trim() : linkText || undefined;

    // "Resided in {City}, {ST}" / "Resides in {City}, {ST}" heading, when
    // present, is the most reliable single city/state pair for this listing
    // (Spokeo uses either wording depending on whether the person is
    // deceased — verified live in the fixture: "Resided in" for a Deceased
    // entry, "Resides in" for a living one).
    let observedCity: string | undefined;
    let observedState: string | undefined;
    const residedText = $item.find(".display-1").first().text().trim();
    const residedMatch = residedText.match(/Resid(?:ed|es)\s+in\s+(.+?),\s*([A-Z]{2})$/i);
    if (residedMatch) {
      observedCity = residedMatch[1].trim();
      observedState = residedMatch[2].trim();
    } else {
      // Fall back to the state/city segments embedded in the profile URL,
      // e.g. /John-Smith/Oklahoma/Lexington/p10004569131.
      const urlParts = href.split("/").filter(Boolean);
      if (urlParts.length >= 3) {
        observedState = urlParts[1].replace(/-/g, " ");
        observedCity = urlParts[2].replace(/-/g, " ");
      }
    }

    // Relatives are listed as `<span>Relatives:</span> <a>Name</a>, <a>Name</a>, ...`
    // as SIBLINGS of the label span, not children of a shared wrapper (the
    // listitem's wrapper also contains the person's own name link in <h3>,
    // so naively searching the whole item/parent for <a> tags would
    // wrongly include the candidate's own name as a "relative" — verified
    // against the real fixture, where this produced exactly that bug).
    const observedRelatives: string[] = [];
    $item
      .find("span:contains('Relatives:')")
      .first()
      .nextUntil("span.copy-2, div")
      .filter("a")
      .each((_i, relEl) => {
        const name = $(relEl).text().trim();
        if (name) observedRelatives.push(name);
      });

    candidates.push({
      candidateId: href,
      profileUrl: href.startsWith("http") ? href : `https://www.spokeo.com${href}`,
      observedName,
      observedCity,
      observedState,
      observedAgeRange,
      observedRelatives: observedRelatives.length > 0 ? observedRelatives : undefined,
    });
  });

  return candidates;
}

/**
 * Spokeo opt-out adapter.
 *
 * Live verification performed 2026-09-09 against:
 *   - https://spokeo.com/search
 *   - https://spokeo.com/optout
 *
 * The rendered opt-out page states that each listing has a unique profile URL,
 * which must be submitted individually, and asks for that URL plus an email
 * address; Spokeo sends a confirmation email. It also documents the payment
 * URL form of listing URL and identifies privacy@spokeo.com as a contact.
 * Submission is intentionally dry-run only, and this adapter still does not
 * guess/submit an opt-out request — see optOut() below.
 *
 * SEARCH STATUS (re-verified live 2026-09-09, superseding the earlier
 * "always fails closed" note above): direct Playwright navigation to
 * spokeo.com still returns a flat HTTP 403 in this project's runtime, but a
 * FlareSolverr raw-fetch of a name-search URL
 * (https://www.spokeo.com/{First}-{Last}) cleared cleanly — FlareSolverr
 * itself reported "Challenge not detected!" and returned a real, populated
 * results page (a real captured example, 70,726 matches for "John Smith",
 * is saved at src/brokers/__fixtures__/spokeo-john-smith.html). This mirrors
 * the pattern already proven for Advanced Background Checks: fetch via
 * FlareSolverr's own API and parse with cheerio (parseSpokeoResults above),
 * rather than trying a second live Playwright navigation to the same URL.
 * If FLARESOLVERR_URL is not configured, or the fetch still reports a
 * challenge/error, search() fails closed to [] — it never guesses.
 */
/**
 * Validates and canonicalizes a Spokeo candidate listing URL strictly to an
 * HTTPS `spokeo.com` / `www.spokeo.com` origin. Rejects off-origin URLs,
 * non-HTTPS schemes, and empty paths so opt-out never submits untrusted links.
 */
export function resolveSpokeoListingUrl(candidate?: SearchCandidate): string | undefined {
  if (!candidate) return undefined;
  const raw = (candidate.profileUrl ?? candidate.candidateId ?? "").trim();
  if (!raw) return undefined;
  try {
    const parsed = raw.startsWith("/")
      ? new URL(raw, "https://www.spokeo.com")
      : new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== "https:" ||
      (host !== "www.spokeo.com" && host !== "spokeo.com") ||
      parsed.pathname === "/" ||
      parsed.pathname.length < 2
    ) {
      return undefined;
    }
    return `https://www.spokeo.com${parsed.pathname}${parsed.search}`;
  } catch {
    return undefined;
  }
}

/**
 * Detects whether a rendered Spokeo `/optout` page requires Google reCAPTCHA v2.
 * Live forensic inspection (2026-12-16) confirmed Spokeo lazy-hydrates its
 * interactive reCAPTCHA v2 checkbox (`size: "normal"`, `type: "image"`) via
 * chunk `84862` on first user interaction using `"recaptchaKey"` from SSR
 * `__PRELOADED_STATE__`, and `POST /opt_out` strictly validates that token.
 */
export function detectSpokeoOptOutRecaptcha(html: string): boolean {
  if (!html) return false;
  if (/"recaptchaKey"\s*:\s*"[^"]+"/.test(html)) {
    return true;
  }
  const $ = cheerio.load(html);
  if ($(".g-recaptcha, #g-recaptcha, textarea[name='g-recaptcha-response']").length > 0) {
    return true;
  }
  let hasRecaptchaFrame = false;
  $("iframe[src], script[src]").each((_i, el) => {
    if (hasRecaptchaFrame) return;
    const raw = ($(el).attr("src") ?? "").trim();
    if (!raw) return;
    try {
      const parsed = new URL(raw, "https://www.spokeo.com");
      const host = parsed.hostname.toLowerCase();
      if (
        (host === "www.google.com" || host === "www.recaptcha.net") &&
        parsed.pathname.toLowerCase().startsWith("/recaptcha/")
      ) {
        hasRecaptchaFrame = true;
      }
    } catch {
      // Ignore malformed attribute URLs.
    }
  });
  return hasRecaptchaFrame;
}

export class SpokeoAdapter implements BrokerAdapter {
  readonly brokerId = "spokeo";
  readonly brokerName = "Spokeo";
  readonly complianceEmail = "privacy@spokeo.com";
  readonly legalEntityName = "Spokeo, Inc.";
  readonly complianceSource = "spokeo.com/privacy-policy (revised 2026-10-20), verified 2026-12-14";
  readonly method = "form" as const;
  readonly searchUrl = "https://www.spokeo.com";
  readonly optOutUrl = "https://www.spokeo.com/optout";
  readonly requiredFields = ["emails"] as const;
  readonly searchFields = ["firstName", "lastName", "addresses"] as const;
  readonly searchCapability = "working" as const;
  readonly searchCapabilityReason = "Live Playwright name + city/state search (with FlareSolverr fallback if challenged).";
  readonly optOutCapability = "manual_captcha" as const;
  readonly optOutCapabilityReason =
    "Spokeo's /optout form (POST /opt_out) requires an interactive Google reCAPTCHA v2 checkbox plus clicking an emailed confirmation link. Use the verified listing URL at spokeo.com/optout or send a match-gated compliance email to privacy@spokeo.com.";

  describeSearchRequest(minimalProfile: Partial<PiiProfile>): SearchRequestDescription {
    const addr = minimalProfile.addresses?.[0];
    const stateName = toUsStateName(addr?.state);
    const city = addr?.city?.trim();
    const valuesSent: Record<string, string> = {};
    if (minimalProfile.firstName) valuesSent.firstName = minimalProfile.firstName;
    if (minimalProfile.lastName) valuesSent.lastName = minimalProfile.lastName;
    if (stateName) valuesSent.state = stateName;
    if (stateName && city) valuesSent.city = city;
    return {
      targetUrl: buildSpokeoSearchUrl(minimalProfile),
      transport: "playwright",
      fieldsSent: stateName ? ["firstName", "lastName", "addresses"] : ["firstName", "lastName"],
      valuesSent,
    };
  }

  /**
   * Search Spokeo's public name-search route using direct Playwright first
   * (scoped to city/state when available, falling back to state-only if city
   * returns 0 results), with FlareSolverr as a fallback when direct navigation
   * hits a 403/anti-bot block. Throws SearchBlockedError when blocked rather
   * than falsely reporting no_match_found.
   */
  async search(page: Page, minimalProfile: Partial<PiiProfile>): Promise<SearchCandidate[]> {
    const firstName = minimalProfile.firstName?.trim();
    const lastName = minimalProfile.lastName?.trim();
    if (!firstName || !lastName) return [];

    const primaryUrl = buildSpokeoSearchUrl(minimalProfile);
    const addr = minimalProfile.addresses?.[0];
    const stateName = toUsStateName(addr?.state);
    const fallbackUrl =
      stateName && addr?.city?.trim()
        ? buildSpokeoSearchUrl({
            firstName,
            lastName,
            addresses: [{ street: "", city: "", state: stateName, zip: "", country: "US" }],
          })
        : undefined;

    const tryDirectPlaywright = async (
      url: string,
    ): Promise<{ blocked: boolean; rateLimited: boolean; candidates: SearchCandidate[] }> => {
      try {
        const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
        await page.waitForTimeout(1200);
        const status = res?.status() ?? 0;
        const html = await page.content();
        const parsed = parseSpokeoResults(html);
        if (parsed.length > 0) {
          return { blocked: false, rateLimited: false, candidates: parsed };
        }
        if (status === 429 || /too many requests/i.test(html)) {
          return { blocked: true, rateLimited: true, candidates: [] };
        }
        if (failedToLoad(status) || (await hasAntiBotMarkerOnPage(page))) {
          return { blocked: true, rateLimited: false, candidates: [] };
        }
        return { blocked: false, rateLimited: false, candidates: parsed };
      } catch {
        return { blocked: true, rateLimited: false, candidates: [] };
      }
    };

    const direct = await tryDirectPlaywright(primaryUrl);
    if (!direct.blocked) {
      if (direct.candidates.length > 0 || !fallbackUrl) {
        return direct.candidates;
      }
      // Pause 2-4s with jitter before firing a state-only fallback navigation.
      await page.waitForTimeout(2000 + Math.floor(Math.random() * 2000));
      const stateWide = await tryDirectPlaywright(fallbackUrl);
      if (!stateWide.blocked) return stateWide.candidates;
      if (stateWide.rateLimited) {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          "Spokeo returned HTTP 429 / Too many requests on state-wide fallback search.",
          { transport: "playwright", targetUrl: fallbackUrl },
        );
      }
    } else if (direct.rateLimited) {
      throw new SearchBlockedError(
        "WAF_RATE_LIMITED",
        "Spokeo returned HTTP 429 / Too many requests on direct browser search.",
        { transport: "playwright", targetUrl: primaryUrl },
      );
    }

    const challengeSolver = resolveChallengePageSolver();
    if (!challengeSolver) {
      throw new SearchBlockedError(
        "ANTIBOT_BLOCKED",
        "Spokeo blocked direct browser search (HTTP 403 / anti-bot challenge). Enable the built-in solver, configure FLARESOLVERR_URL, or verify manually.",
        { transport: "playwright", targetUrl: primaryUrl },
      );
    }

    try {
      const solution = await challengeSolver.solve(primaryUrl);
      if (solution.status === 429) {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          "Spokeo returned HTTP 429 / Too many requests via challenge solver.",
          { transport: challengeSolver.transport, targetUrl: primaryUrl },
        );
      }
      const parsed = parseSpokeoResults(solution.response);
      if (parsed.length > 0) return parsed;
      assertPageLoaded(solution.status, this.brokerName, {
        transport: challengeSolver.transport,
        targetUrl: primaryUrl,
      });
      if (!fallbackUrl) return [];
      const stateSol = await challengeSolver.solve(fallbackUrl);
      if (stateSol.status === 429) {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          "Spokeo returned HTTP 429 / Too many requests via challenge solver.",
          { transport: challengeSolver.transport, targetUrl: fallbackUrl },
        );
      }
      const stateWide = parseSpokeoResults(stateSol.response);
      if (stateWide.length === 0) {
        assertPageLoaded(stateSol.status, this.brokerName, {
          transport: challengeSolver.transport,
          targetUrl: fallbackUrl,
        });
      }
      return stateWide;
    } catch (err) {
      if (err instanceof SearchBlockedError) throw err;
      throw new SearchBlockedError(
        "FLARESOLVERR_FAILED",
        `Spokeo search via Cloudflare solver failed: ${err instanceof Error ? err.message : String(err)}`,
        { transport: challengeSolver.transport, targetUrl: primaryUrl, cause: err },
      );
    }
  }

  async optOut(
    page: Page,
    profile: Partial<PiiProfile>,
    candidate?: SearchCandidate,
  ): Promise<RemovalResult> {
    const timestamp = new Date().toISOString();
    const email = profile.emails?.[0]?.trim();
    if (!email) return this.fail(timestamp, "Missing required email");

    const listingUrl = resolveSpokeoListingUrl(candidate);
    if (!listingUrl) {
      return {
        broker: this.brokerId,
        status: "requires_manual_verification",
        timestamp,
        evidence: {
          optOutUrl: this.optOutUrl,
          hasVerifiedListingUrl: false,
          complianceEmail: this.complianceEmail,
          reason:
            "Spokeo requires a verified spokeo.com listing URL from search() before submitting /optout; none was supplied.",
        },
      };
    }

    const res = await page.goto(this.optOutUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
    const status = res?.status() ?? 0;
    const html = await page.content();

    if (status === 429 || /too many requests/i.test(html)) {
      return {
        broker: this.brokerId,
        status: "requires_manual_verification",
        timestamp,
        evidence: {
          optOutUrl: this.optOutUrl,
          httpStatus: status,
          blocker: "rate_limited",
          hasVerifiedListingUrl: true,
          complianceEmail: this.complianceEmail,
          reason: "Spokeo /optout rate-limited this request; retry later or use privacy@spokeo.com.",
        },
      };
    }

    // Live inspection (2026-12-16) verified that spokeo.com/optout lazy-hydrates
    // Google reCAPTCHA v2 (size=normal, image challenge) on interaction and
    // POST /opt_out requires { authenticity_token, email, recaptcha, url } plus
    // clicking an emailed confirmation link. Check this BEFORE generic anti-bot
    // scanning so a normal HTTP 200 opt-out form classifies accurately as
    // interactive_recaptcha_v2 rather than a generic antibot_block.
    if (status === 200 && detectSpokeoOptOutRecaptcha(html)) {
      return {
        broker: this.brokerId,
        status: "requires_manual_verification",
        timestamp,
        evidence: {
          optOutUrl: this.optOutUrl,
          httpStatus: status,
          blocker: "interactive_recaptcha_v2",
          emailConfirmationRequired: true,
          hasVerifiedListingUrl: true,
          complianceEmail: this.complianceEmail,
          note: "Spokeo /optout requires interactive Google reCAPTCHA v2 plus clicking an emailed confirmation link. Complete manually in browser or send a match-gated deletion email to privacy@spokeo.com.",
        },
      };
    }

    if (status === 403 || (await hasAntiBotMarkerOnPage(page))) {
      return {
        broker: this.brokerId,
        status: "requires_manual_verification",
        timestamp,
        evidence: {
          optOutUrl: this.optOutUrl,
          httpStatus: status,
          blocker: "antibot_block",
          hasVerifiedListingUrl: true,
          complianceEmail: this.complianceEmail,
          reason: "Anti-bot challenge detected on spokeo.com/optout; automation intentionally does not bypass it.",
        },
      };
    }

    // Even if reCAPTCHA markup changed or wasn't detected in SSR, Spokeo still
    // requires an interactive confirmation link and we never fabricate success.
    return {
      broker: this.brokerId,
      status: "requires_manual_verification",
      timestamp,
      evidence: {
        optOutUrl: this.optOutUrl,
        httpStatus: status,
        emailConfirmationRequired: true,
        hasVerifiedListingUrl: true,
        complianceEmail: this.complianceEmail,
        note: "Spokeo /optout requires manual confirmation; submit the verified listing URL at spokeo.com/optout or use privacy@spokeo.com.",
      },
    };
  }

  private fail(timestamp: string, error: string): RemovalResult {
    return { broker: this.brokerId, status: "failed", timestamp, evidence: {}, error };
  }
}
