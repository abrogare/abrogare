import type { Page } from "playwright";
import type { PiiProfile } from "../pii.js";
import {
  SearchBlockedError,
  type BrokerAdapter,
  type RemovalResult,
  type SearchRequestDescription,
} from "./types.js";
import type { SearchCandidate } from "./matching.js";
import { assertPageLoaded, hasAntiBotMarkerOnPage } from "./detection.js";
import { collectPaginatedCandidates } from "./pagination.js";
import { toUsStateCode } from "./us-states.js";
import * as cheerio from "cheerio";

function slugLower(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "");
}

/**
 * Builds USPhonebook's public name-search route using name plus optional
 * 2-letter state and city from minimalProfile.addresses[0]. Never sends
 * street address, ZIP, DOB, email, or phone.
 */
export function buildUsPhonebookSearchUrl(minimalProfile: Partial<PiiProfile>): string {
  const first = slugLower(minimalProfile.firstName ?? "");
  const last = slugLower(minimalProfile.lastName ?? "");
  const nameSlug = encodeURIComponent(`${first}-${last}`);
  const addr = minimalProfile.addresses?.[0];
  const stateCode = toUsStateCode(addr?.state)?.toLowerCase();
  const citySlug = addr?.city ? slugLower(addr.city) : "";
  if (stateCode && citySlug) {
    return `https://www.usphonebook.com/${nameSlug}/${stateCode}/${encodeURIComponent(citySlug)}`;
  }
  if (stateCode) {
    return `https://www.usphonebook.com/${nameSlug}/${stateCode}`;
  }
  return `https://www.usphonebook.com/${nameSlug}`;
}

/**
 * Parses US Phone Book's name-search result HTML directly (via cheerio).
 *
 * WHY THIS EXISTS (verified live 2026-09-09, superseding the earlier
 * "search-specific access block, fails closed" note further down): the
 * public home page's Name tab was previously documented as unreachable
 * ("city field disabled until an unidentified interaction; Enter key
 * doesn't submit"). Re-verified live: the Name tab button IS a real,
 * working client-side toggle — a genuine Playwright `.click()` failed here
 * because the tab button sits outside the rendered viewport in a headless
 * context (a real layout/CSS quirk, not a broken control), but dispatching
 * the click via `page.evaluate()` works and correctly enables the city
 * field and switches the hidden `searchType` input to `"person"`. Pressing
 * Enter in the now-enabled name field (not raw `form.submit()`, which hits
 * a dead `/person-search` route) correctly navigates to a real
 * `/{first}-{last}` results page. This was a real search bug in an earlier
 * investigation, not a genuinely dead flow — corrected here.
 *
 * Card structure verified live 2026-09-09 (see
 * src/brokers/__fixtures__/usphonebook-john-smith.html, a real saved page,
 * not fabricated) against https://www.usphonebook.com/john-smith
 * ("249 Public Records Found for John Smith"):
 *   Each result: <div class="success-wrapper-block" itemscope
 *     itemtype="https://schema.org/Person" itemid="https://www.usphonebook.com/{slug}/{id}">
 *     <h3><span itemprop="name">{Name}</span>, Age {N}</h3>
 *     <div>Lives in: <span itemprop="address">{City}, {ST}</span></div>
 *     Prior addresses: <span itemprop="address">{City}, {ST}</span>, ...
 *     Relatives: <a itemprop="relatedTo" itemtype=".../Person">
 *       <span itemprop="name">{Relative Name}</span></a>, ...
 *
 * As with the other cheerio parsers in this project, every card found is
 * returned as-is (including unrelated same-name people) — match filtering
 * is the privacy engine's job (scoreCandidate/runRemoval), never this
 * parser's; it never guesses relevance.
 */
export function parseUsPhonebookResults(html: string): SearchCandidate[] {
  const $ = cheerio.load(html);
  const candidates: SearchCandidate[] = [];

  $(".success-wrapper-block[itemtype='https://schema.org/Person']").each((_, el) => {
    const $card = $(el);
    const candidateId = $card.attr("itemid");
    if (!candidateId) return;

    const $nameSpan = $card.find("h3 [itemprop='name']").first();
    const observedName = $nameSpan.text().trim() || undefined;

    const h3Text = $card.find("h3").first().text();
    const ageMatch = h3Text.match(/,\s*Age\s*(\d+\+?)/i) ?? $card.text().match(/\bAge:\s*(\d+\+?)/i);
    const observedAgeRange = ageMatch ? ageMatch[1] : undefined;

    // "Lives in:" is the current-address block; its first [itemprop=address]
    // is the reliable single city/state pair for this card. Fall back to the
    // first [itemprop=address] on the card if the wrapper markup omits "Lives in:".
    let observedCity: string | undefined;
    let observedState: string | undefined;
    const livesInBlock = $card
      .find("div, p")
      .filter((_i, d) => $(d).text().trim().startsWith("Lives in:"))
      .first();
    const cityStateText = (
      livesInBlock.length > 0
        ? livesInBlock.find("[itemprop='address']").first()
        : $card.find("[itemprop='address']").first()
    )
      .text()
      .trim();
    const cityStateMatch = cityStateText.match(/^(.+?),\s*([A-Z]{2})$/);
    if (cityStateMatch) {
      observedCity = cityStateMatch[1].trim();
      observedState = cityStateMatch[2].trim();
    }

    // Prior addresses (e.g. "Prior addresses: San Antonio, TX | Newark, NJ")
    const extra: Record<string, string> = {};
    const priorBlock = $card
      .find("div, p")
      .filter((_i, d) => /Prior addresses:/i.test($(d).text()))
      .first();
    if (priorBlock.length > 0) {
      const priorText = priorBlock
        .text()
        .replace(/.*Prior addresses:\s*/i, "")
        .replace(/\s+/g, " ")
        .trim();
      if (priorText) extra.priorAddresses = priorText;
    }

    // Relatives are marked with itemprop="relatedTo" directly on their own
    // <a itemscope itemtype=".../Person"> nodes — distinct nested Person
    // microdata, not siblings-of-a-label like other brokers, so there is no
    // self-inclusion risk the way there was for Spokeo.
    const observedRelatives: string[] = [];
    $card.find("[itemprop='relatedTo'] [itemprop='name']").each((_i, relEl) => {
      const name = $(relEl).text().trim();
      if (name) observedRelatives.push(name);
    });

    candidates.push({
      candidateId,
      profileUrl: candidateId.startsWith("http") ? candidateId : `https://www.usphonebook.com${candidateId}`,
      observedName,
      observedCity,
      observedState,
      observedAgeRange,
      observedRelatives: observedRelatives.length > 0 ? observedRelatives : undefined,
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    });
  });

  return candidates;
}

/**
 * US Phone Book opt-out adapter.
 *
 * Verified against https://usphonebook.com/opt-out on 2026-09-09. The page
 * combines the initial record-removal request with the opt-out instructions:
 * the requester enters the subject's first name, optional middle name, last
 * name, and email, chooses whether they are the subject or an authorized
 * agent, accepts the certification, completes reCAPTCHA, and selects
 * "Begin Removal Process". US Phone Book then emails a link to a second form;
 * this page does not submit the final removal request directly.
 *
 * The live rendered page exposed these labels/text: "Subject First Name*",
 * "Subject Middle Name", "Subject Last Name*", "Subject Email*",
 * "Begin Removal Process", and "reCAPTCHA". The live page also displayed
 * "Recaptcha requires verification" and "This site is exceeding reCAPTCHA
 * Enterprise free quota". Because this is an active CAPTCHA gate, the
 * adapter fails closed with requires_manual_verification and never attempts
 * to solve or bypass it.
 *
 * No API or email endpoint was exposed by the verified page, so METHOD_PRIORITY
 * selects the web form. requiredFields contains only the subject identity and
 * email needed for the initial request; an agent flow would additionally need
 * agent fields supplied by a future explicit agent-profile API.
 *
 * SEARCH VERIFICATION (re-verified live 2026-09-09, superseding the earlier
 * "search-specific access block, fails closed" finding above): the earlier
 * investigation found the Name tab's city field disabled and Enter not
 * submitting, and concluded the flow was genuinely broken/unreachable. That
 * conclusion was WRONG — re-verified live: `www.usphonebook.com` (not the
 * bare `usphonebook.com` host, which does return HTTP 403) loads fine, the
 * Name tab IS a working client-side toggle (a real Playwright `.click()`
 * fails because the tab sits outside the headless viewport — a layout
 * quirk, not a broken control — but `page.evaluate()`-dispatched click
 * works and correctly enables the city field), and pressing Enter in the
 * now-enabled name field navigates to a real `/{first}-{last}` results page
 * (NOT `form.submit()`, which hits a dead `/person-search` route). See
 * parseUsPhonebookResults() above for the verified real result-card
 * structure (schema.org Person microdata) and its docstring for the full
 * navigation sequence. search() below reproduces this sequence with a live
 * Playwright `page` (unlike the FlareSolverr-raw-fetch pattern used for
 * Advanced Background Checks and Spokeo — this route needs genuine
 * client-side JS interaction, not just a passive Cloudflare challenge, so
 * there is nothing for FlareSolverr to solve here).
 *
 * Submission is intentionally dry-run only: after filling the observed
 * subject fields, it returns requires_manual_verification without clicking the
 * real request button or sending an email.
 */
export class UsPhonebookAdapter implements BrokerAdapter {
  readonly brokerId = "usphonebook";
  readonly brokerName = "US Phone Book";
  readonly complianceEmail = "privacy@mtalley.zendesk.com";
  readonly legalEntityName = "Mississippi Tornado Alley, LLC";
  readonly complianceSource = "CA CPPA / OR / TX Data Broker Registry, verified 2026-12-14";
  readonly sharedPortalFamily = {
    portalName: "Mississippi Tornado Alley Privacy Inbox",
    relatedBrands: ["US Phone Book", "Advanced Background Checks", "FastPeopleSearch"],
  } as const;
  readonly method = "form" as const;
  readonly searchUrl = "https://www.usphonebook.com/";
  readonly optOutUrl = "https://usphonebook.com/opt-out";
  readonly requiredFields = ["firstName", "lastName", "emails"] as const;
  readonly searchFields = ["firstName", "lastName", "addresses"] as const;
  readonly searchCapability = "working" as const;
  readonly searchCapabilityReason = "Live Playwright name + city/state search on www.usphonebook.com.";
  readonly optOutCapability = "manual_captcha" as const;
  readonly optOutCapabilityReason =
    "US Phone Book protects /opt-out with reCAPTCHA and sends an email continuation link to confirm removal.";

  describeSearchRequest(minimalProfile: Partial<PiiProfile>): SearchRequestDescription {
    const addr = minimalProfile.addresses?.[0];
    const stateCode = toUsStateCode(addr?.state);
    const city = addr?.city?.trim();
    const valuesSent: Record<string, string> = {};
    if (minimalProfile.firstName) valuesSent.firstName = minimalProfile.firstName;
    if (minimalProfile.lastName) valuesSent.lastName = minimalProfile.lastName;
    if (stateCode) valuesSent.state = stateCode;
    if (stateCode && city) valuesSent.city = city;
    return {
      targetUrl: buildUsPhonebookSearchUrl(minimalProfile),
      transport: "playwright",
      fieldsSent: stateCode ? ["firstName", "lastName", "addresses"] : ["firstName", "lastName"],
      valuesSent,
    };
  }

  /**
   * Search US Phone Book's public name-search route scoped to city/state when
   * available (falling back to state-only if city yields 0 records).
   */
  async search(page: Page, minimalProfile: Partial<PiiProfile>): Promise<SearchCandidate[]> {
    const firstName = minimalProfile.firstName?.trim();
    const lastName = minimalProfile.lastName?.trim();
    if (!firstName || !lastName) return [];

    const primaryUrl = buildUsPhonebookSearchUrl(minimalProfile);
    const addr = minimalProfile.addresses?.[0];
    const stateCode = toUsStateCode(addr?.state);
    const fallbackUrl =
      stateCode && addr?.city?.trim()
        ? buildUsPhonebookSearchUrl({
            firstName,
            lastName,
            addresses: [{ street: "", city: "", state: stateCode, zip: "", country: "US" }],
          })
        : undefined;

    const tryUrl = async (initialUrl: string): Promise<SearchCandidate[]> => {
      const paginated = await collectPaginatedCandidates({
        initialUrl,
        maxPages: 5,
        delayBeforeNextPage: async () => {
          await page.waitForTimeout(900 + Math.floor(Math.random() * 800));
        },
        fetchPage: async (url) => {
          const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
          await page.waitForTimeout(1000);
          const status = res?.status() ?? 0;
          const html = await page.content();
          const parsed = parseUsPhonebookResults(html);
          if (parsed.length === 0) {
            if (status === 429 || /too many requests/i.test(html)) {
              throw new SearchBlockedError(
                "WAF_RATE_LIMITED",
                `US Phone Book returned HTTP ${status || 429} / Too many requests on search.`,
                { transport: "playwright", targetUrl: url },
              );
            }
            if (status === 403 || (await hasAntiBotMarkerOnPage(page))) {
              throw new SearchBlockedError(
                "ANTIBOT_BLOCKED",
                `US Phone Book returned HTTP ${status || "challenge"} / anti-bot challenge on search.`,
                { transport: "playwright", targetUrl: url },
              );
            }
            assertPageLoaded(status, this.brokerName, { transport: "playwright", targetUrl: url });
          }
          return { html, finalUrl: (typeof page.url === "function" ? page.url() : "") || url };
        },
        parsePage: (html) => parseUsPhonebookResults(html),
      });
      return paginated.candidates;
    };

    try {
      const firstPass = await tryUrl(primaryUrl);
      if (firstPass.length > 0 || !fallbackUrl) return firstPass;
      // Pause 2-4s with jitter before firing a state-only fallback navigation.
      await page.waitForTimeout(2000 + Math.floor(Math.random() * 2000));
      return await tryUrl(fallbackUrl);
    } catch (err) {
      if (err instanceof SearchBlockedError) throw err;
      throw new SearchBlockedError(
        "SEARCH_FAILED",
        `US Phone Book search navigation failed: ${err instanceof Error ? err.message : String(err)}`,
        { transport: "playwright", targetUrl: primaryUrl },
      );
    }
  }

  async optOut(
    page: Page,
    profile: Partial<PiiProfile>,
    candidate?: SearchCandidate,
  ): Promise<RemovalResult> {
    const timestamp = new Date().toISOString();
    const observedTokens = (candidate?.observedName ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const fillFirst = candidate
      ? observedTokens.length >= 2
        ? observedTokens[0]
        : undefined
      : profile.firstName;
    const fillLast = candidate
      ? observedTokens.length >= 2
        ? observedTokens[observedTokens.length - 1]
        : undefined
      : profile.lastName;
    const email = profile.emails?.[0];

    if (!fillFirst || !fillLast || !email) {
      return this.fail(timestamp, "Missing required observed first name, last name, or reply email");
    }

    await page.goto(this.optOutUrl, { waitUntil: "domcontentloaded" });

    // Fail closed on the CAPTCHA observed on the live page. Do not bypass it.
    // Uses the shared detection helper for the standard marker set, plus a
    // page-text check specific to this broker's own rendered CAPTCHA copy.
    const renderedCaptchaText = page.getByText(/reCAPTCHA|Recaptcha requires verification|I'm not a robot/i);
    if ((await hasAntiBotMarkerOnPage(page)) || (await renderedCaptchaText.count()) > 0) {
      return {
        broker: this.brokerId,
        status: "requires_manual_verification",
        timestamp,
        evidence: {
          reason: "reCAPTCHA detected; automation does not attempt to bypass CAPTCHA",
        },
      };
    }

    // These labels were observed in the rendered live page. Fail closed if
    // the page no longer exposes the verified initial-request flow.
    const firstName = page.getByLabel(/Subject\s+First\s+Name/i);
    const lastName = page.getByLabel(/Subject\s+Last\s+Name/i);
    const subjectEmail = page.getByLabel(/Subject\s+Email/i);
    if ((await firstName.count()) === 0 || (await lastName.count()) === 0 || (await subjectEmail.count()) === 0) {
      return this.fail(timestamp, "Form structure changed: verified subject fields not found");
    }

    await firstName.fill(fillFirst);
    await lastName.fill(fillLast);
    await subjectEmail.fill(email);

    // Dry-run only. The real button is deliberately never clicked.
    return {
      broker: this.brokerId,
      status: "requires_manual_verification",
      timestamp,
      evidence: {
        dryRun: true,
        note: "Initial request fields filled but not submitted; complete reCAPTCHA and the emailed second form manually",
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
}
