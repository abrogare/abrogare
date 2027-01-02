import type { Page } from "playwright";
import * as cheerio from "cheerio";
import {
  SearchBlockedError,
  type BrokerAdapter,
  type RemovalResult,
  type SearchRequestDescription,
} from "./types.js";
import { assertPageLoaded, currentPageStatus } from "./detection.js";
import type { SearchCandidate } from "./matching.js";
import type { PiiProfile } from "../pii.js";
import { getTurnstileSolverClientFromEnv, TurnstileSolverError } from "../turnstile-solver.js";
import { resolveChallengePageSolver, resolveTurnstileSolver, type ChallengePageSolver } from "../builtin-solver.js";
import { solveTurnstileOnPage } from "../turnstile-page-helper.js";
import { toUsStateCode } from "./us-states.js";
import { collectPaginatedCandidates } from "./pagination.js";

function slugPart(value: string): string {
  return value.trim().replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
}

/**
 * Builds That'sThem's public people-search URL using name plus optional
 * city + 2-letter US state code. Never transmits street, ZIP, DOB, email, or
 * phone during search.
 */
export function buildThatsThemSearchUrl(minimalProfile: Partial<PiiProfile>): string {
  const firstName = minimalProfile.firstName?.trim();
  const lastName = minimalProfile.lastName?.trim();
  if (!firstName || !lastName) return "https://thatsthem.com/";

  const nameSlug = `${slugPart(firstName)}-${slugPart(lastName)}`;
  const address = minimalProfile.addresses?.[0];
  const stateCode = toUsStateCode(address?.state);
  if (address?.city?.trim() && stateCode) {
    return `https://thatsthem.com/name/${encodeURIComponent(nameSlug)}/${encodeURIComponent(`${slugPart(address.city)}-${stateCode}`)}`;
  }
  return `https://thatsthem.com/name/${encodeURIComponent(nameSlug)}`;
}

export type ThatsThemWafState = "ok" | "checking" | "turnstile" | "rate_limited";

/**
 * Classifies That'sThem's Sentinel WAF interstitial states observed live on
 * 2026-12-14:
 * - "rate_limited": "Access denied — blocked due to unusual activity" (rapid
 *   hits / VPN IP reputation escalation)
 * - "turnstile": "Confirm you're human" / `/sentinel/s.js` + Turnstile widget
 * - "checking": transient "Checking your browser" / "Verification complete
 *   Redirecting..." auto-pass interstitial
 * - "ok": normal search results or zero-results page
 */
export function detectThatsThemWafState(html: string): ThatsThemWafState {
  if (!html) return "ok";
  if (/access denied/i.test(html) && /unusual activity|request was blocked/i.test(html)) {
    return "rate_limited";
  }
  if (
    /confirm you['’]?re human/i.test(html) ||
    /cf-turnstile|challenges\.cloudflare\.com\/turnstile/i.test(html) ||
    /\/sentinel\/s\.js/i.test(html)
  ) {
    return "turnstile";
  }
  if (/checking your browser/i.test(html)) {
    return "checking";
  }
  const lower = html.toLowerCase();
  const vcIndex = lower.indexOf("verification complete");
  if (vcIndex !== -1 && lower.indexOf("redirecting", vcIndex) !== -1) {
    return "checking";
  }
  return "ok";
}

function decodeBase64Href(encoded: string | undefined): string | undefined {
  if (!encoded) return undefined;
  try {
    const decoded = Buffer.from(encoded.trim(), "base64").toString("utf8").trim();
    if (decoded.startsWith("/") || decoded.startsWith("https://")) {
      return decoded;
    }
  } catch {
    // Ignore malformed base64 href attributes.
  }
  return undefined;
}

/** Whether ThatsThem says that it has nobody by this name. */
function showsNoRecords(status: number, html: string): boolean {
  return status === 404 || /found\s+0\s+results|no\s+records?\s+found|couldn['’]t\s+find/i.test(html);
}

/**
 * Parses That'sThem `.record` cards from public search results HTML.
 * Supports both legacy Bootstrap `.record` cards (`.name`, `.age`, `.address`)
 * and the redesigned 2026 Tailwind `.record` cards (`h2 span[x-href]`, `Lives in ...`,
 * `Born ... (NN years old)`, `Current Address:` sections).
 */
export function parseThatsThemResults(html: string): SearchCandidate[] {
  const $ = cheerio.load(html);
  const candidates: SearchCandidate[] = [];

  $(".record").each((idx, el) => {
    const $card = $(el);
    const nameLink = $card.find(".name a").first();
    const modernNameSpan = $card.find("h2 span[x-href], h2 a").first();
    const observedName =
      nameLink.text().replace(/\s+/g, " ").trim() ||
      $card.find(".name, [itemprop='name']").first().text().replace(/\s+/g, " ").trim() ||
      modernNameSpan.text().replace(/\s+/g, " ").trim() ||
      $card.find("h2").first().text().replace(/\s+/g, " ").trim() ||
      undefined;
    if (!observedName) return;

    const href =
      nameLink.attr("href")?.trim() ||
      modernNameSpan.attr("href")?.trim() ||
      decodeBase64Href(modernNameSpan.attr("x-href"));
    const profileUrl = href
      ? href.startsWith("http")
        ? href
        : `https://thatsthem.com${href.startsWith("/") ? "" : "/"}${href}`
      : undefined;

    const cardText = $card.text().replace(/\s+/g, " ").trim();

    const ageText = $card.find(".age").first().text().replace(/\s+/g, " ").trim();
    const ageMatch =
      /\b(\d{1,3})\b/.exec(ageText) || /\((\d{1,3})\s*years?\s*old\)/i.exec(cardText);
    const observedAgeRange = ageMatch?.[1];

    let observedStreet = $card.find(".street, [itemprop='streetAddress']").first().text().trim() || undefined;
    let observedCity = $card.find(".city, [itemprop='addressLocality']").first().text().trim() || undefined;
    let observedState = $card.find(".state, [itemprop='addressRegion']").first().text().trim().toUpperCase() || undefined;
    let observedZip = $card.find(".zip, [itemprop='postalCode']").first().text().trim() || undefined;

    if (!observedCity || !observedState) {
      const locText = $card.find(".location, .address").first().text().replace(/\s+/g, " ").trim();
      const locMatch = /^(?:(.+?),\s*)?([^,]+),\s*([A-Z]{2})\s*(\d{5}(?:-\d{4})?)?$/.exec(locText);
      if (locMatch) {
        if (!observedStreet && locMatch[1]) observedStreet = locMatch[1].trim();
        if (!observedCity && locMatch[2]) observedCity = locMatch[2].trim();
        if (!observedState && locMatch[3]) observedState = locMatch[3].trim().toUpperCase();
        if (!observedZip && locMatch[4]) observedZip = locMatch[4].trim();
      }
    }

    // Modern 2026 Tailwind card: "<p>Lives in Austin, TX</p>" and "<h3>Current Address:</h3> ..."
    if (!observedCity || !observedState) {
      const livesMatch = /\bLives in\s+([A-Za-z .'-]+?),\s*([A-Z]{2})\b/.exec(cardText);
      if (livesMatch) {
        if (!observedCity && livesMatch[1]) observedCity = livesMatch[1].trim();
        if (!observedState && livesMatch[2]) observedState = livesMatch[2].trim().toUpperCase();
      }
    }
    if (!observedStreet || !observedZip) {
      const addrMatch =
        /Current Address:\s*([^,\n]+?)\s+([A-Za-z .'-]+),\s*([A-Z]{2})\s*(\d{5}(?:-\d{4})?)/i.exec(
          cardText,
        );
      if (addrMatch) {
        if (!observedStreet && addrMatch[1]) observedStreet = addrMatch[1].trim();
        if (!observedCity && addrMatch[2]) observedCity = addrMatch[2].trim();
        if (!observedState && addrMatch[3]) observedState = addrMatch[3].trim().toUpperCase();
        if (!observedZip && addrMatch[4]) observedZip = addrMatch[4].trim();
      }
    }

    const observedPhone =
      $card.find(".phone a, .phone, [itemprop='telephone']").first().text().replace(/\s+/g, " ").trim() || undefined;
    const observedEmail =
      $card.find(".email a, .email, [itemprop='email']").first().text().replace(/\s+/g, " ").trim() || undefined;

    let aliasesText = $card.find(".aliases").first().text().replace(/\s+/g, " ").trim();
    if (!aliasesText) {
      $card.find("p").each((_, pEl) => {
        if (aliasesText) return;
        const pText = $(pEl).text().replace(/\s+/g, " ").trim();
        if (/^Known as:/i.test(pText)) {
          aliasesText = pText;
        }
      });
    }
    const extra: Record<string, string> = {};
    if (aliasesText) extra.aliases = aliasesText.replace(/^Known as:\s*/i, "").trim();

    const candidateId =
      $card.attr("id")?.trim() ||
      href ||
      `thatsthem-${slugPart(observedName)}-${observedZip || observedCity || idx}`;

    candidates.push({
      candidateId,
      profileUrl,
      observedName,
      observedAgeRange,
      observedStreet,
      observedCity,
      observedState,
      observedZip,
      observedPhone,
      observedEmail,
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    });
  });

  return candidates;
}

/**
 * That'sThem opt-out adapter.
 *
 * LIVE SEARCH VERIFICATION (2026-12-14):
 * - A clean Playwright visit to https://thatsthem.com/name/John-Smith/Seattle-WA
 *   returned HTTP 200 with real public `.record` cards and zero CAPTCHA.
 * - Repeated/rapid hits from VPN ASNs escalate through Sentinel WAF
 *   ("Checking your browser" -> "Confirm you're human" Turnstile -> "Access
 *   denied / unusual activity"). `search()` navigates live, waits through
 *   transient checking interstitials, parses `.record` cards when served, and
 *   fails closed with distinct `TURNSTILE_CHALLENGE` or `WAF_RATE_LIMITED`
 *   errors when Sentinel intervenes.
 *
 * OPT-OUT FORM (verified against https://thatsthem.com/optout):
 *   #name, #street, #city, #state, #zip, #email, #phone
 *   Submit button text: "Submit Opt-Out Request"
 */
export class ThatsThemAdapter implements BrokerAdapter {
  readonly brokerId = "thatsthem";
  readonly brokerName = "That'sThem";
  readonly complianceEmail = "privacy@spokeo.com";
  readonly legalEntityName = "Spokeo, Inc.";
  readonly complianceSource = "thatsthem.com/privacy-policy -> spokeo.com/privacy-policy (revised 2026-10-20), verified 2026-12-14";
  readonly method = "form" as const;
  readonly searchUrl = "https://thatsthem.com/";
  readonly optOutUrl = "https://thatsthem.com/optout";
  readonly requiredFields = ["firstName", "lastName", "addresses", "emails", "phones"] as const;
  readonly searchFields = ["firstName", "lastName", "addresses"] as const;
  readonly searchCapability = "working" as const;
  readonly searchCapabilityReason =
    "Live Playwright search at /name/{First}-{Last}/{City}-{ST}; rapid hits or VPN IPs may trigger Sentinel Turnstile / rate WAF.";
  readonly optOutCapability = "manual_captcha" as const;
  readonly optOutCapabilityReason =
    "That'sThem /optout uses a browser/Turnstile check (auto-passes on clean sessions, or configure TURNSTILE_SOLVER_URL).";

  describeSearchRequest(minimalProfile: Partial<PiiProfile>): SearchRequestDescription {
    const address = minimalProfile.addresses?.[0];
    const stateCode = toUsStateCode(address?.state);
    const valuesSent: Record<string, string> = {};
    if (minimalProfile.firstName) valuesSent.firstName = minimalProfile.firstName;
    if (minimalProfile.lastName) valuesSent.lastName = minimalProfile.lastName;
    if (address?.city) valuesSent.city = address.city;
    if (stateCode) valuesSent.state = stateCode;

    return {
      targetUrl: buildThatsThemSearchUrl(minimalProfile),
      transport: "playwright",
      fieldsSent: address?.city && stateCode ? ["firstName", "lastName", "addresses"] : ["firstName", "lastName"],
      valuesSent,
    };
  }

  async search(page: Page, minimalProfile: Partial<PiiProfile>): Promise<SearchCandidate[]> {
    const firstName = minimalProfile.firstName?.trim();
    const lastName = minimalProfile.lastName?.trim();
    if (!firstName || !lastName) return [];

    const targetUrl = buildThatsThemSearchUrl(minimalProfile);
    try {
      const res = await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
      await page.waitForTimeout(1500);

      let html = await page.content();
      let status = res?.status() ?? 0;
      let wafState = detectThatsThemWafState(html);
      const wasChallenged = status === 403 || wafState !== "ok";
      let firstPageSolver: ChallengePageSolver | undefined;

      const openInBrowser = async (url: string) => {
        const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
        await page.waitForTimeout(1200);
        return { status: response?.status() ?? 0, response: await page.content() };
      };
      // If a solver read page 1, the browser is blocked, so the solver has to read the other pages too.
      const readAllPages = async (firstPageHtml: string, solver?: ChallengePageSolver) => {
        const finalUrl = (requestedUrl: string) =>
          (!solver && typeof page.url === "function" ? page.url() : "") || requestedUrl;
        const paginated = await collectPaginatedCandidates({
          initialUrl: finalUrl(targetUrl),
          maxPages: 5,
          delayBeforeNextPage: async () => {
            await page.waitForTimeout(1000 + Math.floor(Math.random() * 800));
          },
          fetchPage: async (url, pageNumber) => {
            if (pageNumber === 1) return { html: firstPageHtml, finalUrl: finalUrl(targetUrl) };
            const next = await (solver ? solver.solve(url) : openInBrowser(url));
            const nextWaf = detectThatsThemWafState(next.response);
            if (next.status === 429 || nextWaf !== "ok") {
              throw new Error(`Pagination stopped on page ${pageNumber} (${nextWaf})`);
            }
            if (parseThatsThemResults(next.response).length === 0) {
              assertPageLoaded(next.status, this.brokerName, {
                transport: solver?.transport ?? "playwright",
                targetUrl: url,
              });
              if (wasChallenged && !showsNoRecords(next.status, next.response)) {
                throw new Error(`Pagination stopped on page ${pageNumber} (unknown page)`);
              }
            }
            return { html: next.response, finalUrl: finalUrl(url) };
          },
          parsePage: (pageHtml) => parseThatsThemResults(pageHtml),
        });
        return paginated.candidates;
      };

      // Give transient auto-pass "Checking your browser / Redirecting..." interstitial time to settle.
      if (wafState === "checking") {
        await page.waitForTimeout(4500);
        html = await page.content();
        status = await currentPageStatus(page);
        wafState = detectThatsThemWafState(html);
      }

      if (wafState === "rate_limited") {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          "That'sThem returned 'Access denied (unusual activity)' — VPN IP reputation or burst rate limit triggered; retry later or space requests.",
          { transport: "playwright", targetUrl },
        );
      }

      if (wafState === "turnstile") {
        const externalTurnstile = getTurnstileSolverClientFromEnv();
        if (externalTurnstile) {
          try {
            await solveTurnstileOnPage(page, externalTurnstile);
            await page.waitForTimeout(2500);
            html = await page.content();
            status = await currentPageStatus(page);
            wafState = detectThatsThemWafState(html);
          } catch (err) {
            // Fall through to built-in page solver if enabled; otherwise fail closed below.
            if (!resolveChallengePageSolver()) {
              throw new SearchBlockedError(
                "TURNSTILE_CHALLENGE",
                `That'sThem Sentinel Turnstile solver failed: ${err instanceof Error ? err.message : String(err)}`,
                { transport: "playwright", targetUrl, cause: err },
              );
            }
          }
        }
        if (wafState === "turnstile" || wafState === "checking") {
          const pageSolver = resolveChallengePageSolver();
          if (pageSolver) {
            try {
              const solution = await pageSolver.solve(targetUrl);
              if (solution.status === 429) {
                throw new SearchBlockedError(
                  "WAF_RATE_LIMITED",
                  "That'sThem returned HTTP 429 / rate limit via Cloudflare solver.",
                  { transport: pageSolver.transport, targetUrl },
                );
              }
              html = solution.response;
              status = solution.status;
              wafState = detectThatsThemWafState(html);
              firstPageSolver = pageSolver;
            } catch (err) {
              if (err instanceof SearchBlockedError) throw err;
              throw new SearchBlockedError(
                "TURNSTILE_CHALLENGE",
                `That'sThem Sentinel Turnstile solver failed: ${err instanceof Error ? err.message : String(err)}`,
                { transport: pageSolver.transport, targetUrl, cause: err },
              );
            }
          }
        }
        if (wafState === "turnstile" || wafState === "checking") {
          throw new SearchBlockedError(
            "TURNSTILE_CHALLENGE",
            "That'sThem served Sentinel 'Confirm you're human' Turnstile — enable the built-in solver, configure TURNSTILE_SOLVER_URL, or search manually.",
            { transport: "playwright", targetUrl },
          );
        }
        if (wafState === "rate_limited") {
          throw new SearchBlockedError(
            "WAF_RATE_LIMITED",
            "That'sThem returned 'Access denied (unusual activity)' after verification.",
            { transport: "playwright", targetUrl },
          );
        }
      }

      const parsed = parseThatsThemResults(html);
      if (parsed.length > 0) return await readAllPages(html, firstPageSolver);

      if (status === 403) {
        const pageSolver = resolveChallengePageSolver();
        if (pageSolver) {
          try {
            const solution = await pageSolver.solve(targetUrl);
            if (solution.status === 429 || detectThatsThemWafState(solution.response) === "rate_limited") {
              throw new SearchBlockedError(
                "WAF_RATE_LIMITED",
                "That'sThem returned HTTP 429 / rate limit after solver attempt.",
                { transport: pageSolver.transport, targetUrl },
              );
            }
            const solvedParsed = parseThatsThemResults(solution.response);
            if (solvedParsed.length > 0) return await readAllPages(solution.response, pageSolver);
            if (showsNoRecords(solution.status, solution.response)) {
              assertPageLoaded(solution.status, this.brokerName, { transport: pageSolver.transport, targetUrl });
              return [];
            }
          } catch (err) {
            if (err instanceof SearchBlockedError) throw err;
            throw new SearchBlockedError(
              "TURNSTILE_CHALLENGE",
              `That'sThem HTTP 403 challenge could not be cleared: ${err instanceof Error ? err.message : String(err)}`,
              { transport: pageSolver.transport, targetUrl, cause: err },
            );
          }
        }
      }
      if (status === 403 || status === 429) {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          `That'sThem returned HTTP ${status} on search.`,
          { transport: "playwright", targetUrl },
        );
      }

      const isEmptyResult = showsNoRecords(status, html);
      if (wafState === "checking" && !isEmptyResult) {
        throw new SearchBlockedError(
          "WAF_INTERSTITIAL_TIMEOUT",
          "That'sThem browser check did not finish redirecting in time.",
          { transport: "playwright", targetUrl },
        );
      }

      assertPageLoaded(status, this.brokerName, { transport: "playwright", targetUrl });
      if (wasChallenged && !isEmptyResult) {
        throw new SearchBlockedError(
          "UNVERIFIED_RESULT_DOM",
          "That'sThem showed an unknown page after its browser check.",
          { transport: "playwright", targetUrl },
        );
      }
      return [];
    } catch (err) {
      if (err instanceof SearchBlockedError) throw err;
      throw new SearchBlockedError(
        "SEARCH_FAILED",
        `That'sThem search navigation failed: ${err instanceof Error ? err.message : String(err)}`,
        { transport: "playwright", targetUrl },
      );
    }
  }

  async optOut(
    page: Page,
    profile: Partial<PiiProfile>,
    candidate?: SearchCandidate,
  ): Promise<RemovalResult> {
    const timestamp = new Date().toISOString();

    if (!profile.firstName || !profile.lastName) {
      return this.fail(timestamp, "Missing required name fields");
    }
    const address = profile.addresses?.[0];
    if (!address) {
      return this.fail(timestamp, "Missing required address");
    }
    const email = profile.emails?.[0];
    const phone = profile.phones?.[0];
    if (!email || !phone) {
      return this.fail(timestamp, "Missing required email or phone");
    }

    await page.goto(this.optOutUrl, { waitUntil: "domcontentloaded" });

    const turnstileChallenge = page.locator(".cf-turnstile, #cf-turnstile, [class*='cf-chl-widget']");
    if (await turnstileChallenge.count()) {
      const solverClient = resolveTurnstileSolver();
      if (!solverClient) {
        return {
          broker: this.brokerId,
          status: "requires_manual_verification",
          timestamp,
          evidence: {
            reason:
              "Cloudflare Turnstile challenge detected and no TURNSTILE_SOLVER_URL configured — cannot attempt bypass",
          },
        };
      }

      try {
        await solveTurnstileOnPage(page, solverClient);
      } catch (err) {
        return {
          broker: this.brokerId,
          status: "requires_manual_verification",
          timestamp,
          evidence: {
            reason:
              err instanceof TurnstileSolverError
                ? `Turnstile solver failed: ${err.message}`
                : `Turnstile solver failed with an unexpected error: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
    }

    const nameField = page.locator("#name");
    if (!(await nameField.count())) {
      return this.fail(
        timestamp,
        "Form structure changed: #name field not found — adapter needs re-verification",
      );
    }

    const observedName = candidate?.observedName?.trim();
    const fullName =
      observedName ||
      [profile.firstName, profile.lastName].filter(Boolean).join(" ");

    await nameField.fill(fullName);
    await page.locator("#street").fill(address.street);
    await page.locator("#city").fill(address.city);
    await page.locator("#state").selectOption({ label: this.stateNameFromAbbrOrName(address.state) });
    await page.locator("#zip").fill(address.zip);
    await page.locator("#email").fill(email);
    await page.locator("#phone").fill(phone);

    const dryRun = true;
    if (dryRun) {
      return {
        broker: this.brokerId,
        status: "requires_manual_verification",
        timestamp,
        evidence: {
          dryRun: true,
          note: "Form filled but not submitted (dry-run spike mode)",
        },
      };
    }

    await page.locator("button:has-text('Submit Opt-Out Request')").click();
    await page.waitForLoadState("networkidle");

    return {
      broker: this.brokerId,
      status: "submitted",
      timestamp,
      evidence: {
        submittedUrl: page.url(),
      },
    };
  }

  private fail(timestamp: string, error: string): RemovalResult {
    return {
      broker: this.brokerId,
      status: "failed",
      timestamp,
      evidence: {},
      error,
    };
  }

  /** That'sThem's <select> uses full state names, not abbreviations. */
  private stateNameFromAbbrOrName(state: string): string {
    const abbrMap: Record<string, string> = {
      AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California",
      CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia",
      FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
      IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
      ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan",
      MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
      NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey",
      NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota",
      OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
      RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota",
      TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia",
      WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
    };
    return abbrMap[state.toUpperCase()] ?? state;
  }
}
