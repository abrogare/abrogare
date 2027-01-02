import type { Page } from "playwright";
import * as cheerio from "cheerio";
import type { PiiProfile } from "../pii.js";
import {
  SearchBlockedError,
  type BrokerAdapter,
  type RemovalResult,
  type SearchRequestDescription,
} from "./types.js";
import type { SearchCandidate } from "./matching.js";
import { assertPageLoaded, hasAntiBotMarkerOnPage, submittedFormStatus } from "./detection.js";
import { toUsStateCode } from "./us-states.js";
import {
  resolveChallengePageSolver,
  resolveTurnstileSolver,
} from "../builtin-solver.js";
import { solveTurnstileOnPage } from "../turnstile-page-helper.js";

/**
 * Exact 38 US jurisdictions indexed in BeenVerified's public `/people/`
 * directory (verified live 2026-12-14 against
 * https://www.beenverified.com/people/john-smith/).
 *
 * The remaining 13 jurisdictions (AL, CA, HI, IL, IN, LA, NJ, NV, OH, SD, TX,
 * WA, WV) are omitted from the public SEO directory and require the full
 * 50-state opt-out search at https://www.beenverified.com/svc/optout/search/
 * (gated by Cloudflare Managed Challenge / Turnstile). Failing closed on
 * omitted states ensures Abrogare never falsely claims "no_match_found".
 */
export const BEENVERIFIED_PUBLIC_DIRECTORY_STATES: ReadonlySet<string> = new Set([
  "AK", "AR", "AZ", "CO", "CT", "DC", "DE", "FL", "GA", "IA",
  "ID", "KS", "KY", "MA", "MD", "ME", "MI", "MN", "MO", "MS",
  "MT", "NC", "ND", "NE", "NH", "NM", "NY", "OK", "OR", "PA",
  "RI", "SC", "TN", "UT", "VA", "VT", "WI", "WY",
]);

function slugPart(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "");
}

/**
 * Builds BeenVerified's public `/people/` directory URL using name plus
 * optional 2-letter lowercase state code (when that state is indexed). Never
 * transmits street address, city, ZIP, DOB, email, or phone during search.
 */
export function buildBeenVerifiedSearchUrl(minimalProfile: Partial<PiiProfile>): string {
  const first = slugPart(minimalProfile.firstName ?? "");
  const last = slugPart(minimalProfile.lastName ?? "");
  const nameSlug = `${first}-${last}`;
  const stateCode = toUsStateCode(minimalProfile.addresses?.[0]?.state);
  if (stateCode && BEENVERIFIED_PUBLIC_DIRECTORY_STATES.has(stateCode)) {
    return `https://www.beenverified.com/people/${encodeURIComponent(nameSlug)}/${stateCode.toLowerCase()}/`;
  }
  return `https://www.beenverified.com/people/${encodeURIComponent(nameSlug)}/`;
}

interface JsonLdAddress {
  addressLocality?: string;
  addressRegion?: string;
  postalCode?: string;
}

interface JsonLdLocation {
  address?: JsonLdAddress;
}

interface JsonLdPerson {
  "@type"?: string;
  name?: string;
  url?: string;
  telephone?: Array<string | null> | string;
  homeLocation?: JsonLdLocation[] | JsonLdLocation;
  relatedTo?: Array<{ name?: string }> | { name?: string };
}

function slugFromProfileUrl(url: string | undefined, fallbackIdx: number): string {
  if (!url) return `beenverified-${fallbackIdx}`;
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, "");
    const lastSeg = pathname.split("/").filter(Boolean).pop();
    if (lastSeg) return lastSeg;
  } catch {
    // Fall through to fallback id.
  }
  return url;
}

/**
 * Parses BeenVerified's public `/people/` directory HTML (verified live
 * 2026-12-14 against https://www.beenverified.com/people/john-smith/ak/,
 * fixture at src/brokers/__fixtures__/beenverified-john-smith-ak.html).
 *
 * Combines structured `schema.org/Person` JSON-LD blocks (canonical profile
 * URL, full name, phones, home locations with ZIP, relatives) with rendered
 * `li.search-result` card ages (`[data-age]`), falling back to HTML cards if
 * JSON-LD blocks are absent.
 */
export function parseBeenVerifiedResults(html: string): SearchCandidate[] {
  const $ = cheerio.load(html);

  // Extract rendered card ages and fallback card data in display order.
  const cardRows: Array<{
    name?: string;
    age?: string;
    city?: string;
    state?: string;
  }> = [];

  $("li.search-result").each((_i, el) => {
    const $card = $(el);
    const name = $card.find(".search-result__title b").first().text().trim() || undefined;
    const age = $card.find("[data-age]").first().attr("data-age")?.trim() || undefined;
    const state = $card.find(".city.state").first().attr("data-state")?.trim()?.toUpperCase() || undefined;
    const cityAttr = $card.find(".city.state").first().attr("data-city")?.trim();
    const firstCity = cityAttr?.split(";")[0]?.split(",")[0]?.trim() || undefined;
    cardRows.push({ name, age, city: firstCity, state });
  });

  const ldPersons: JsonLdPerson[] = [];
  $('script[type="application/ld+json"]').each((_i, el) => {
    const raw = $(el).html();
    if (!raw) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item && typeof item === "object" && (item as JsonLdPerson)["@type"] === "Person") {
          ldPersons.push(item as JsonLdPerson);
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks and continue parsing.
    }
  });

  if (ldPersons.length > 0) {
    return ldPersons.map((person, idx) => {
      const observedName = person.name?.trim() || undefined;
      const profileUrl = person.url?.trim() || undefined;
      const candidateId = slugFromProfileUrl(profileUrl, idx);

      const locationsRaw = Array.isArray(person.homeLocation)
        ? person.homeLocation
        : person.homeLocation
          ? [person.homeLocation]
          : [];
      const primaryAddr = locationsRaw[0]?.address;
      const observedCity = primaryAddr?.addressLocality?.trim() || undefined;
      const observedState = primaryAddr?.addressRegion?.trim()?.toUpperCase() || undefined;
      const observedZip = primaryAddr?.postalCode?.trim() || undefined;

      const priorSet = new Set<string>();
      const primaryKey = observedCity && observedState ? `${observedCity}, ${observedState}` : undefined;
      for (const loc of locationsRaw.slice(1)) {
        const c = loc.address?.addressLocality?.trim();
        const s = loc.address?.addressRegion?.trim()?.toUpperCase();
        if (c && s) {
          const formatted = `${c}, ${s}`;
          if (formatted !== primaryKey) priorSet.add(formatted);
        }
      }

      const phonesRaw = Array.isArray(person.telephone)
        ? person.telephone
        : person.telephone
          ? [person.telephone]
          : [];
      const phones = phonesRaw
        .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        .map((p) => p.trim());

      const relatedRaw = Array.isArray(person.relatedTo)
        ? person.relatedTo
        : person.relatedTo
          ? [person.relatedTo]
          : [];
      const observedRelatives = relatedRaw
        .map((r) => r?.name?.trim())
        .filter((n): n is string => Boolean(n && n !== observedName));

      // Match card age by exact display index when names agree, else by name.
      const cardAtIndex = cardRows[idx];
      const matchedCard =
        cardAtIndex && (!observedName || cardAtIndex.name === observedName)
          ? cardAtIndex
          : cardRows.find((r) => r.name && observedName && r.name.toLowerCase() === observedName.toLowerCase());

      const extra: Record<string, string> = {};
      if (priorSet.size > 0) extra.priorLocations = Array.from(priorSet).join("; ");
      if (phones.length > 0) extra.phoneCount = String(phones.length);

      return {
        candidateId,
        profileUrl,
        observedName,
        observedCity,
        observedState,
        observedZip,
        observedAgeRange: matchedCard?.age,
        observedPhone: phones[0],
        observedRelatives: observedRelatives.length > 0 ? observedRelatives : undefined,
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
      };
    });
  }

  // Fallback: parse HTML cards directly if JSON-LD is omitted.
  return cardRows
    .filter((row) => Boolean(row.name))
    .map((row, idx) => ({
      candidateId: `beenverified-card-${idx}`,
      profileUrl: "https://www.beenverified.com/people/",
      observedName: row.name,
      observedCity: row.city,
      observedState: row.state,
      observedAgeRange: row.age,
    }));
}

/**
 * BeenVerified opt-out adapter.
 *
 * LIVE SEARCH VERIFICATION (2026-12-14):
 * - `https://www.beenverified.com/people/{first}-{last}/{st}/` returns HTTP 200
 *   in Playwright with zero CAPTCHA and 30 structured `schema.org/Person`
 *   JSON-LD listings (canonical profile URL, name, age, phones, addresses with
 *   ZIP, relatives) for 38 US states. Fake names return HTTP 404.
 * - The remaining 13 states (AL, CA, HI, IL, IN, LA, NJ, NV, OH, SD, TX, WA,
 *   WV) are omitted from `/people/`; for those states `search()` fails closed
 *   with `STATE_NOT_IN_PUBLIC_DIRECTORY` pointing to the Cloudflare-Turnstile-
 *   gated 50-state opt-out search at `/svc/optout/search/`.
 *
 * OPT-OUT: `https://www.beenverified.com/svc/optout/search/` is gated by
 * Cloudflare Managed Challenge / Turnstile + email verification.
 */
export class BeenVerifiedAdapter implements BrokerAdapter {
  readonly brokerId = "beenverified";
  readonly brokerName = "BeenVerified";
  readonly complianceEmail = "privacy@beenverified.com";
  readonly legalEntityName = "BeenVerified, LLC (The Lifetime Value Co. LLC)";
  readonly complianceSource = "beenverified.com/faq/privacy/ (updated 2026-09-09), verified 2026-12-14";
  readonly sharedPortalFamily = {
    portalName: "BeenVerified Family",
    relatedBrands: ["BeenVerified", "NumberGuru", "PeopleSmart", "Bumper"],
  } as const;
  readonly method = "form" as const;
  readonly searchUrl = "https://www.beenverified.com/people/";
  readonly optOutUrl = "https://www.beenverified.com/svc/optout/search/";
  readonly searchFields = ["firstName", "lastName", "addresses"] as const;
  readonly statesSearchedWithoutAddress = BEENVERIFIED_PUBLIC_DIRECTORY_STATES;
  readonly requiredFields = ["firstName", "lastName", "addresses"] as const;
  readonly searchCapability = "working" as const;
  readonly searchCapabilityReason =
    "Live Playwright /people/ directory (38 states, with built-in solver or FlareSolverr fallback on Cloudflare 403); remaining 13 states (incl. WA/CA/TX) attempt /svc/optout/search/ automatically via the built-in solver (or FLARESOLVERR_URL / TURNSTILE_SOLVER_URL overrides).";
  readonly optOutCapability = "manual_captcha" as const;
  readonly optOutCapabilityReason =
    "BeenVerified opt-out search at /svc/optout/search/ requires passing Cloudflare Managed Challenge / Turnstile and confirming by email.";

  describeSearchRequest(minimalProfile: Partial<PiiProfile>): SearchRequestDescription {
    const stateCode = toUsStateCode(minimalProfile.addresses?.[0]?.state);
    if (stateCode && !BEENVERIFIED_PUBLIC_DIRECTORY_STATES.has(stateCode)) {
      const hasSolver = Boolean(resolveChallengePageSolver() || resolveTurnstileSolver());
      if (!hasSolver) {
        return {
          targetUrl: this.optOutUrl,
          transport: "none",
          fieldsSent: [],
          valuesSent: {},
        };
      }
      const valuesSent: Record<string, string> = {};
      if (minimalProfile.firstName) valuesSent.firstName = minimalProfile.firstName;
      if (minimalProfile.lastName) valuesSent.lastName = minimalProfile.lastName;
      valuesSent.state = stateCode;
      return {
        targetUrl: this.optOutUrl,
        transport: "playwright",
        fieldsSent: ["firstName", "lastName", "addresses"],
        valuesSent,
      };
    }

    const valuesSent: Record<string, string> = {};
    if (minimalProfile.firstName) valuesSent.firstName = minimalProfile.firstName;
    if (minimalProfile.lastName) valuesSent.lastName = minimalProfile.lastName;
    if (stateCode) valuesSent.state = stateCode;

    return {
      targetUrl: buildBeenVerifiedSearchUrl(minimalProfile),
      transport: "playwright",
      fieldsSent: stateCode ? ["firstName", "lastName", "addresses"] : ["firstName", "lastName"],
      valuesSent,
    };
  }

  /**
   * Attempts BeenVerified's 50-state `/svc/optout/search/` flow for the 13
   * jurisdictions omitted from `/people/` when a solver (`FLARESOLVERR_URL`
   * and/or `TURNSTILE_SOLVER_URL`) is explicitly configured. Fails closed
   * before sending PII whenever Cloudflare Managed Challenge, Turnstile, or
   * the opt-out search form inputs cannot be verified.
   */
  private async searchViaOptOutPortal(
    page: Page,
    firstName: string,
    lastName: string,
    stateCode: string,
  ): Promise<SearchCandidate[]> {
    const flareSolverr = resolveChallengePageSolver();
    const turnstileSolver = resolveTurnstileSolver();

    if (!flareSolverr && !turnstileSolver) {
      throw new SearchBlockedError(
        "STATE_NOT_IN_PUBLIC_DIRECTORY",
        `BeenVerified omits ${stateCode} from its public /people/ directory — did not send PII; full 50-state lookup requires ${this.optOutUrl} (enable the built-in solver, configure FLARESOLVERR_URL / TURNSTILE_SOLVER_URL, or search manually).`,
        { transport: "none", targetUrl: this.optOutUrl },
      );
    }

    try {
      // If FlareSolverr is configured, try clearing the Cloudflare Managed Challenge first
      // and inject any clearance cookies into the Playwright context before loading the SPA.
      if (flareSolverr) {
        try {
          const solution = await flareSolverr.solve(this.optOutUrl);
          if (solution.status === 429) {
            throw new SearchBlockedError(
              "WAF_RATE_LIMITED",
              "BeenVerified /svc/optout/search/ returned HTTP 429 (rate limited) via challenge solver — did not send PII.",
              { transport: flareSolverr.transport, targetUrl: this.optOutUrl },
            );
          }
          if (solution.cookies.length > 0 && typeof page.context === "function") {
            const ctx = page.context();
            if (ctx && typeof ctx.addCookies === "function") {
              await ctx.addCookies(
                solution.cookies.map((c) => ({
                  name: c.name,
                  value: c.value,
                  domain: c.domain,
                  path: c.path || "/",
                  expires: c.expires,
                  httpOnly: c.httpOnly,
                  secure: c.secure,
                  sameSite: c.sameSite,
                })),
              );
            }
          }
        } catch (err) {
          if (err instanceof SearchBlockedError) throw err;
          if (!turnstileSolver) {
            throw new SearchBlockedError(
              "CLOUDFLARE_CHALLENGE",
              `BeenVerified /svc/optout/search/ Cloudflare Managed Challenge could not be cleared via challenge solver — did not send PII.`,
              { transport: flareSolverr.transport, targetUrl: this.optOutUrl, cause: err },
            );
          }
        }
      }

      const res = await page.goto(this.optOutUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
      await page.waitForTimeout(1500);
      const status = res?.status() ?? 0;
      let html = await page.content();

      if (status === 429 || /too many requests/i.test(html)) {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          `BeenVerified /svc/optout/search/ returned HTTP ${status || 429} / Too many requests — did not send PII.`,
          { transport: "playwright", targetUrl: this.optOutUrl },
        );
      }

      if (
        status === 403 ||
        /performing security verification|just a moment\.\.\./i.test(html)
      ) {
        throw new SearchBlockedError(
          "CLOUDFLARE_CHALLENGE",
          `BeenVerified /svc/optout/search/ returned HTTP ${status || 403} Cloudflare Managed Challenge — did not send PII.`,
          { transport: "playwright", targetUrl: this.optOutUrl },
        );
      }

      if (/cf-turnstile|challenges\.cloudflare\.com\/turnstile/i.test(html)) {
        if (!turnstileSolver) {
          throw new SearchBlockedError(
            "TURNSTILE_CHALLENGE",
            "BeenVerified /svc/optout/search/ served Cloudflare Turnstile and TURNSTILE_SOLVER_URL is not configured — did not send PII.",
            { transport: "playwright", targetUrl: this.optOutUrl },
          );
        }
        try {
          await solveTurnstileOnPage(page, turnstileSolver);
          await page.waitForTimeout(1000);
          html = await page.content();
        } catch (err) {
          throw new SearchBlockedError(
            "TURNSTILE_CHALLENGE",
            `BeenVerified Turnstile solver failed: ${err instanceof Error ? err.message : String(err)} — did not send PII.`,
            { transport: "playwright", targetUrl: this.optOutUrl, cause: err },
          );
        }
      }

      const firstInput = page
        .locator('input[name*="first" i], input[id*="first" i], input[placeholder*="First" i]')
        .first();
      const lastInput = page
        .locator('input[name*="last" i], input[id*="last" i], input[placeholder*="Last" i]')
        .first();

      if ((await firstInput.count()) === 0 || (await lastInput.count()) === 0) {
        throw new SearchBlockedError(
          "OPT_OUT_FORM_UNAVAILABLE",
          "BeenVerified /svc/optout/search/ did not render verifiable first/last name inputs — did not send PII.",
          { transport: "playwright", targetUrl: this.optOutUrl },
        );
      }

      await firstInput.fill(firstName);
      await lastInput.fill(lastName);

      const stateSelect = page.locator('select[name*="state" i], select[id*="state" i]').first();
      if ((await stateSelect.count()) > 0) {
        await stateSelect.selectOption(stateCode).catch(() => {});
      }

      const submitBtn = page
        .locator('button[type="submit"], input[type="submit"], button:has-text("Search")')
        .first();
      if ((await submitBtn.count()) === 0) {
        throw new SearchBlockedError(
          "OPT_OUT_FORM_UNAVAILABLE",
          "BeenVerified /svc/optout/search/ submit control not found.",
          { transport: "playwright", targetUrl: this.optOutUrl },
        );
      }

      const formStatus = await submittedFormStatus(page, async () => {
        await Promise.all([
          page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => null),
          submitBtn.click(),
        ]);
        await page.waitForTimeout(2500);
      });

      const postHtml = await page.content();
      if (/performing security verification|just a moment\.\.\./i.test(postHtml)) {
        throw new SearchBlockedError(
          "CLOUDFLARE_CHALLENGE",
          "BeenVerified /svc/optout/search/ re-triggered Cloudflare challenge after submission.",
          { transport: "playwright", targetUrl: this.optOutUrl },
        );
      }

      const parsed = parseBeenVerifiedResults(postHtml);
      if (parsed.length > 0) {
        return parsed;
      }

      if (/\bno\s+(?:matching\s+)?(?:records?|results?|people)\s+found\b|\b0\s+results?\b/i.test(postHtml)) {
        assertPageLoaded(formStatus, this.brokerName, {
          transport: "playwright",
          targetUrl: this.optOutUrl,
        });
        return [];
      }

      throw new SearchBlockedError(
        "UNVERIFIED_RESULT_DOM",
        "BeenVerified /svc/optout/search/ returned an unrecognized post-submit page without structured Person records or an explicit zero-results notice — failing closed instead of reporting no_match_found.",
        { transport: "playwright", targetUrl: this.optOutUrl },
      );
    } catch (err) {
      if (err instanceof SearchBlockedError) throw err;
      throw new SearchBlockedError(
        "SEARCH_FAILED",
        `BeenVerified opt-out portal search failed: ${err instanceof Error ? err.message : String(err)}`,
        { transport: "playwright", targetUrl: this.optOutUrl, cause: err },
      );
    }
  }

  async search(page: Page, minimalProfile: Partial<PiiProfile>): Promise<SearchCandidate[]> {
    const firstName = minimalProfile.firstName?.trim();
    const lastName = minimalProfile.lastName?.trim();
    if (!firstName || !lastName) return [];

    const stateCode = toUsStateCode(minimalProfile.addresses?.[0]?.state);
    if (stateCode && !BEENVERIFIED_PUBLIC_DIRECTORY_STATES.has(stateCode)) {
      return this.searchViaOptOutPortal(page, firstName, lastName, stateCode);
    }

    const targetUrl = buildBeenVerifiedSearchUrl(minimalProfile);
    try {
      const res = await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
      await page.waitForTimeout(1200);
      const status = res?.status() ?? 0;
      const html = await page.content();

      const parsed = parseBeenVerifiedResults(html);
      if (parsed.length > 0) {
        return parsed;
      }

      if (status === 404) {
        return [];
      }

      if (status === 429 || /too many requests/i.test(html)) {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          `BeenVerified returned HTTP ${status || 429} / Too many requests on public directory search.`,
          { transport: "playwright", targetUrl },
        );
      }

      if (status === 403 || (await hasAntiBotMarkerOnPage(page))) {
        const challengeSolver = resolveChallengePageSolver();
        if (challengeSolver) {
          try {
            const solution = await challengeSolver.solve(targetUrl);
            if (solution.status === 429) {
              throw new SearchBlockedError(
                "WAF_RATE_LIMITED",
                "BeenVerified returned HTTP 429 / Too many requests on public directory search.",
                { transport: challengeSolver.transport, targetUrl },
              );
            }
            if (solution.status === 404) return [];
            const fsParsed = parseBeenVerifiedResults(solution.response);
            if (fsParsed.length > 0) return fsParsed;
            assertPageLoaded(solution.status, this.brokerName, { transport: challengeSolver.transport, targetUrl });
            if (/<title>\s*beenverified\s*\|\s*error\s*<\/title>|no\s+(?:matching\s+)?(?:records?|results?)\s+found|page not found/i.test(solution.response)) {
              return [];
            }
          } catch (err) {
            if (err instanceof SearchBlockedError) throw err;
            throw new SearchBlockedError(
              "ANTIBOT_BLOCKED",
              `BeenVerified /people/ search blocked (HTTP ${status || "challenge"}) and Cloudflare solver fallback failed: ${err instanceof Error ? err.message : String(err)}`,
              { transport: challengeSolver.transport, targetUrl, cause: err },
            );
          }
        }
        throw new SearchBlockedError(
          "ANTIBOT_BLOCKED",
          `BeenVerified returned HTTP ${status || "challenge"} / anti-bot check on public directory search.`,
          { transport: "playwright", targetUrl },
        );
      }

      assertPageLoaded(status, this.brokerName, { transport: "playwright", targetUrl });
      return [];
    } catch (err) {
      if (err instanceof SearchBlockedError) throw err;
      throw new SearchBlockedError(
        "SEARCH_FAILED",
        `BeenVerified search navigation failed: ${err instanceof Error ? err.message : String(err)}`,
        { transport: "playwright", targetUrl, cause: err },
      );
    }
  }

  async optOut(page: Page, profile: Partial<PiiProfile>): Promise<RemovalResult> {
    const timestamp = new Date().toISOString();
    if (!profile.firstName || !profile.lastName || !profile.addresses?.[0]) {
      return this.fail(timestamp, "Missing required name or address fields");
    }

    await page.goto(this.optOutUrl, { waitUntil: "domcontentloaded" });
    if (await hasAntiBotMarkerOnPage(page)) {
      return {
        broker: this.brokerId,
        status: "requires_manual_verification",
        timestamp,
        evidence: {
          reason:
            "BeenVerified Cloudflare Turnstile/hCaptcha challenge markers detected; automation does not bypass anti-bot controls",
          dryRun: true,
        },
      };
    }

    return this.fail(
      timestamp,
      "BeenVerified opt-out form/listing selectors were not safely verifiable; no request submitted",
    );
  }

  private fail(timestamp: string, error: string): RemovalResult {
    return {
      broker: this.brokerId,
      status: "failed",
      timestamp,
      evidence: { dryRun: true },
      error,
    };
  }
}
