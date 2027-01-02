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
import { assertPageLoaded, currentPageStatus, failedToLoad, submittedFormStatus } from "./detection.js";
import { resolveTurnstileSolver } from "../builtin-solver.js";
import { solveTurnstileOnPage } from "../turnstile-page-helper.js";
import { toUsStateCode } from "./us-states.js";

export const INFOTRACER_REMOVE_DATA_URL = "https://members.infotracer.com/removeMyData/";

export type InfoTracerPageState =
  | "rate_limited"
  | "aws_waf"
  | "search_form"
  | "zero_results"
  | "results_or_unknown";

/**
 * Classifies InfoTracer's `/removeMyData/` page state based on live probes
 * (2026-12-14 / 2026-12-15):
 * - `rate_limited`: HTTP 403/429 or `"Too many requests!!"` body observed on
 *   shared VPN IPs.
 * - `aws_waf`: AWS WAF JS challenge or legacy `#are-you` / `"Are you human?"`
 *   interstitial.
 * - `search_form`: The verified `#optoutform` (`#DataRemovalServiceModel_fname`,
 *   `#DataRemovalServiceModel_lname`, `#DataRemovalServiceModel_state`,
 *   `.cf-turnstile` + `onRmdTurnstileOk`).
 * - `zero_results`: Explicit zero-records message after submission.
 */
function hasAwsWafScriptOrigin(html: string): boolean {
  const $ = cheerio.load(html);
  let found = false;
  $("script[src], iframe[src], link[href]").each((_i, el) => {
    if (found) return;
    const raw = ($(el).attr("src") ?? $(el).attr("href") ?? "").trim();
    if (!raw) return;
    try {
      const host = new URL(raw, "https://infotracer.com").hostname.toLowerCase();
      if (host === "awswaf.com" || host.endsWith(".awswaf.com")) {
        found = true;
      }
    } catch {
      // Ignore malformed attribute URLs.
    }
  });
  return found;
}

export function classifyInfoTracerPage(html: string, status = 200): InfoTracerPageState {
  if (status === 429 || /too many requests/i.test(html)) {
    return "rate_limited";
  }
  if (
    status === 403 &&
    !/DataRemovalServiceModel_fname/i.test(html)
  ) {
    return /too many requests|rate limit/i.test(html) ? "rate_limited" : "aws_waf";
  }
  if (
    /id=["']are-you["']|extra human verification|are you human\?/i.test(html) ||
    (hasAwsWafScriptOrigin(html) && !/id=["']optoutform["']/i.test(html))
  ) {
    return "aws_waf";
  }
  if (/id=["']optoutform["']/i.test(html) && /DataRemovalServiceModel_fname/i.test(html)) {
    return "search_form";
  }
  if (
    /\bno\s+(?:matching\s+)?(?:records?|results?|data)\s+(?:were\s+)?found\b|\b0\s+(?:records?|results?)\s+found\b/i.test(
      html,
    )
  ) {
    return "zero_results";
  }
  return "results_or_unknown";
}

/**
 * Parses candidate records from an InfoTracer `/removeMyData/` post-submit
 * response HTML. Only emits candidates when structured record rows or cards
 * with a non-empty person name are present — never fabricates candidates from
 * arbitrary text or navigation chrome.
 */
export function parseInfoTracerResults(html: string): SearchCandidate[] {
  const $ = cheerio.load(html);
  const candidates: SearchCandidate[] = [];

  // 1. Tabular removal-selection rows (common on InfoPay/Yii removeMyData tables)
  const $rows = $("table tbody tr").filter((_, tr) => {
    const $tr = $(tr);
    return $tr.find("td").length >= 2;
  });

  if ($rows.length > 0) {
    // Discover header column indices when a <thead> is present
    const headers: string[] = [];
    $("table thead th, table thead td").each((_, th) => {
      headers.push($(th).text().trim().toLowerCase());
    });
    const nameCol = headers.findIndex((h) => /\bname\b/.test(h));
    const ageCol = headers.findIndex((h) => /\bage\b/.test(h));
    const locCol = headers.findIndex((h) => /\b(location|address|city|state|resides?)\b/.test(h));
    const relCol = headers.findIndex((h) => /\brelatives?\b/.test(h));

    $rows.each((idx, tr) => {
      const $tr = $(tr);
      const $cells = $tr.find("td");
      const checkbox = $tr.find('input[type="checkbox"], input[type="radio"]').first();
      const checkboxVal = checkbox.attr("value")?.trim();

      // Skip checkbox-only first cell when no explicit header map exists
      const firstTextCellIdx =
        nameCol >= 0
          ? nameCol
          : $cells.eq(0).text().trim() === "" && $cells.length > 1
            ? 1
            : 0;
      const rawName = $cells
        .eq(firstTextCellIdx)
        .text()
        .replace(/\s+/g, " ")
        .trim();
      if (!rawName || rawName.length < 2) return;

      let observedAgeRange: string | undefined;
      if (ageCol >= 0) {
        const m = /\b(\d{1,3})\b/.exec($cells.eq(ageCol).text());
        observedAgeRange = m?.[1];
      }

      let observedCity: string | undefined;
      let observedState: string | undefined;
      const locCellIdx = locCol >= 0 ? locCol : firstTextCellIdx + 1;
      if (locCellIdx < $cells.length) {
        const locText = $cells.eq(locCellIdx).text().replace(/\s+/g, " ").trim();
        const locMatch = /([^,;|]+),\s*([A-Z]{2})\b/.exec(locText);
        if (locMatch) {
          observedCity = locMatch[1]!.trim();
          observedState = locMatch[2]!.trim().toUpperCase();
        }
        if (!observedAgeRange) {
          const inlineAge = /\bAge[:\s]+(\d{1,3})\b/i.exec($tr.text());
          if (inlineAge) observedAgeRange = inlineAge[1];
        }
      }

      let observedRelatives: string[] | undefined;
      if (relCol >= 0 && relCol < $cells.length) {
        const rels = $cells
          .eq(relCol)
          .text()
          .split(/[,;\n]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (rels.length > 0) observedRelatives = rels;
      }

      const linkHref = $tr.find("a[href]").first().attr("href")?.trim();
      const profileUrl = linkHref
        ? linkHref.startsWith("http")
          ? linkHref
          : `https://members.infotracer.com${linkHref.startsWith("/") ? "" : "/"}${linkHref}`
        : INFOTRACER_REMOVE_DATA_URL;

      candidates.push({
        candidateId: checkboxVal || $tr.attr("data-record-id")?.trim() || `infotracer-row-${idx}`,
        profileUrl,
        observedName: rawName,
        observedCity,
        observedState,
        observedAgeRange,
        observedRelatives,
      });
    });

    if (candidates.length > 0) return candidates;
  }

  // 2. Bootstrap / data-record cards (InfoTracer loads Bootstrap 5.3.8 on /removeMyData/)
  $("[data-record-id], .record-card, .result-card, .removal-record").each((idx, el) => {
    const $card = $(el);
    const observedName =
      $card.find(".record-name, .result-name, h3, h4, h5, .card-title").first().text().replace(/\s+/g, " ").trim() ||
      undefined;
    if (!observedName) return;

    const text = $card.text().replace(/\s+/g, " ");
    const locMatch = /([A-Za-z][A-Za-z .'-]{1,40}),\s*([A-Z]{2})\b/.exec(
      $card.find(".record-location, .location, .address").first().text() || text,
    );
    const ageMatch = /\bAge[:\s]+(\d{1,3})\b/i.exec(text);
    const checkboxVal = $card.find('input[type="checkbox"], input[type="radio"]').first().attr("value")?.trim();

    candidates.push({
      candidateId: checkboxVal || $card.attr("data-record-id")?.trim() || `infotracer-card-${idx}`,
      profileUrl: INFOTRACER_REMOVE_DATA_URL,
      observedName,
      observedCity: locMatch?.[1]?.trim(),
      observedState: locMatch?.[2]?.trim().toUpperCase(),
      observedAgeRange: ageMatch?.[1],
    });
  });

  return candidates;
}

/**
 * InfoTracer opt-out adapter.
 *
 * Live verification (2026-12-14 / 2026-12-15):
 * - Free record lookup lives at `https://members.infotracer.com/removeMyData/`
 *   (`form#optoutform`, POST to `/removeMyData/?multiple=1`).
 * - Verified DOM controls: `#DataRemovalServiceModel_fname`,
 *   `#DataRemovalServiceModel_lname`, `#DataRemovalServiceModel_state` (`"all"`
 *   or 2-letter US state code), hidden `#useTeel=1`, `.cf-turnstile` widget
 *   with `data-callback="onRmdTurnstileOk"` unlocking `.form-submit-btn`.
 * - Also loads AWS WAF (`challenge.js`) and returns HTTP 403 `"Too many
 *   requests!!"` under VPN burst rate limits.
 * - When `TURNSTILE_SOLVER_URL` is unset, `search()` fails closed immediately
 *   with zero PII sent. When configured, `search()` solves Turnstile BEFORE
 *   filling minimal PII (`firstName`, `lastName`, `state`) and fails closed
 *   with `UNVERIFIED_RESULT_DOM` if the post-submit page does not match either
 *   recognized record rows or an explicit zero-results notice.
 */
export class InfoTracerAdapter implements BrokerAdapter {
  readonly brokerId = "infotracer";
  readonly brokerName = "InfoTracer";
  readonly complianceEmail = "privacy@infotracer.com";
  readonly legalEntityName = "InfoPay, Inc.";
  readonly complianceSource = "infotracer.com/privacy/ (effective 2026-08-19), verified 2026-12-14";
  readonly sharedPortalFamily = {
    portalName: "InfoPay / InfoTracer",
    relatedBrands: ["InfoTracer", "StateRecords.org"],
  } as const;
  readonly method = "form" as const;
  readonly searchUrl = INFOTRACER_REMOVE_DATA_URL;
  readonly optOutUrl = "https://infotracer.com/do-not-sell-share-my-personal-information/";
  readonly searchFields = ["firstName", "lastName", "addresses"] as const;
  readonly requiredFields = [] as const;
  readonly searchCapability = "requires_turnstile_solver" as const;
  readonly searchCapabilityReason =
    "Solved automatically via the built-in Cloudflare Turnstile solver (or optional TURNSTILE_SOLVER_URL override) on members.infotracer.com/removeMyData/ (also subject to AWS WAF / IP rate limits).";
  readonly optOutCapability = "manual_captcha" as const;
  readonly optOutCapabilityReason =
    "InfoTracer's record lookup & opt-out at members.infotracer.com/removeMyData/ is gated by Cloudflare Turnstile (email privacy@infotracer.com also accepted).";

  describeSearchRequest(minimalProfile: Partial<PiiProfile>): SearchRequestDescription {
    const solverClient = resolveTurnstileSolver();
    if (!solverClient) {
      return {
        targetUrl: INFOTRACER_REMOVE_DATA_URL,
        transport: "none",
        fieldsSent: [],
        valuesSent: {},
      };
    }

    const stateCode = toUsStateCode(minimalProfile.addresses?.[0]?.state);
    const valuesSent: Record<string, string> = {};
    if (minimalProfile.firstName) valuesSent.firstName = minimalProfile.firstName;
    if (minimalProfile.lastName) valuesSent.lastName = minimalProfile.lastName;
    valuesSent.state = stateCode ?? "all";

    return {
      targetUrl: INFOTRACER_REMOVE_DATA_URL,
      transport: "playwright",
      fieldsSent: stateCode ? ["firstName", "lastName", "addresses"] : ["firstName", "lastName"],
      valuesSent,
    };
  }

  async search(page: Page, minimalProfile: Partial<PiiProfile>): Promise<SearchCandidate[]> {
    const firstName = minimalProfile.firstName?.trim();
    const lastName = minimalProfile.lastName?.trim();
    if (!firstName || !lastName) return [];

    const solverClient = resolveTurnstileSolver();
    if (!solverClient) {
      throw new SearchBlockedError(
        "TURNSTILE_CHALLENGE",
        "InfoTracer free record search at members.infotracer.com/removeMyData/ requires solving Cloudflare Turnstile — enable the built-in solver, configure TURNSTILE_SOLVER_URL, or search manually.",
        { transport: "none", targetUrl: INFOTRACER_REMOVE_DATA_URL },
      );
    }

    try {
      const res = await page.goto(INFOTRACER_REMOVE_DATA_URL, {
        waitUntil: "domcontentloaded",
        timeout: 25000,
      });
      await page.waitForTimeout(1200);
      const status = res?.status() ?? 0;
      const html = await page.content();
      const state = classifyInfoTracerPage(html, status);

      if (state === "rate_limited") {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          `InfoTracer returned HTTP ${status || 403} 'Too many requests' before search form loaded — did not send PII.`,
          { transport: "playwright", targetUrl: INFOTRACER_REMOVE_DATA_URL },
        );
      }

      if (state !== "search_form") {
        throw new SearchBlockedError(
          "ANTIBOT_BLOCKED",
          "InfoTracer /removeMyData/ did not serve the verified #optoutform (AWS WAF or anti-bot gate) — did not send PII.",
          { transport: "playwright", targetUrl: INFOTRACER_REMOVE_DATA_URL },
        );
      }

      // Solve Turnstile BEFORE filling any PII into the form.
      let solved;
      try {
        solved = await solveTurnstileOnPage(page, solverClient);
      } catch (err) {
        throw new SearchBlockedError(
          "TURNSTILE_CHALLENGE",
          `InfoTracer Cloudflare Turnstile solver failed: ${err instanceof Error ? err.message : String(err)}`,
          { transport: "playwright", targetUrl: INFOTRACER_REMOVE_DATA_URL, cause: err },
        );
      }
      if (!solved && /cf-turnstile|challenges\.cloudflare\.com\/turnstile/i.test(html)) {
        throw new SearchBlockedError(
          "TURNSTILE_CHALLENGE",
          "InfoTracer Turnstile widget detected without an extractable sitekey — did not send PII.",
          { transport: "playwright", targetUrl: INFOTRACER_REMOVE_DATA_URL },
        );
      }

      const stateCode = toUsStateCode(minimalProfile.addresses?.[0]?.state) ?? "all";
      await page.fill("#DataRemovalServiceModel_fname", firstName);
      await page.fill("#DataRemovalServiceModel_lname", lastName);
      await page.selectOption("#DataRemovalServiceModel_state", stateCode);

      const submitBtn = page.locator(".form-submit-btn, #optoutform button[type='submit'], #optoutform input[type='submit']").first();
      const formStatus = await submittedFormStatus(page, async () => {
        await Promise.all([
          page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => null),
          submitBtn.click(),
        ]);
        await page.waitForTimeout(2500);
      });

      const postHtml = await page.content();
      // An answer in the background says more than the status of the page that the form is on.
      const postStatus = failedToLoad(formStatus) ? await currentPageStatus(page) : formStatus;
      const postState = classifyInfoTracerPage(postHtml, postStatus);

      if (postState === "rate_limited") {
        throw new SearchBlockedError(
          "WAF_RATE_LIMITED",
          "InfoTracer rate-limited the removal lookup submission ('Too many requests').",
          { transport: "playwright", targetUrl: INFOTRACER_REMOVE_DATA_URL },
        );
      }
      if (postState === "aws_waf") {
        throw new SearchBlockedError(
          "ANTIBOT_BLOCKED",
          "InfoTracer served an AWS WAF / human-verification interstitial after submission.",
          { transport: "playwright", targetUrl: INFOTRACER_REMOVE_DATA_URL },
        );
      }

      const parsed = parseInfoTracerResults(postHtml);
      if (parsed.length > 0) {
        return parsed;
      }

      if (postState === "zero_results") {
        assertPageLoaded(formStatus, this.brokerName, {
          transport: "playwright",
          targetUrl: INFOTRACER_REMOVE_DATA_URL,
        });
        return [];
      }

      if (postState === "search_form") {
        throw new SearchBlockedError(
          "TURNSTILE_CHALLENGE",
          "InfoTracer rejected the Turnstile token or re-rendered #optoutform without search results.",
          { transport: "playwright", targetUrl: INFOTRACER_REMOVE_DATA_URL },
        );
      }

      throw new SearchBlockedError(
        "UNVERIFIED_RESULT_DOM",
        "InfoTracer returned an unrecognized post-submit page without structured records or an explicit zero-results notice — failing closed instead of reporting no_match_found.",
        { transport: "playwright", targetUrl: INFOTRACER_REMOVE_DATA_URL },
      );
    } catch (err) {
      if (err instanceof SearchBlockedError) throw err;
      throw new SearchBlockedError(
        "SEARCH_FAILED",
        `InfoTracer search navigation failed: ${err instanceof Error ? err.message : String(err)}`,
        { transport: "playwright", targetUrl: INFOTRACER_REMOVE_DATA_URL, cause: err },
      );
    }
  }

  async optOut(page: Page, _profile: Partial<PiiProfile>): Promise<RemovalResult> {
    const timestamp = new Date().toISOString();
    await page.goto(this.optOutUrl, { waitUntil: "domcontentloaded" });

    const challengeForm = page.locator("#are-you");
    const csrfField = page.locator('[name="_csrf-frontend"]');
    const botTokenField = page.locator('[name^="bot-token-"]');
    const turnstileWidget = page.locator(".cf-turnstile, [data-sitekey]");
    const bodyText = await page.locator("body").innerText().catch(() => "");
    const humanVerification = /are you human|extra human verification|too many requests/i.test(bodyText);

    if (
      ((await challengeForm.count()) > 0 && (await botTokenField.count()) > 0) ||
      (await turnstileWidget.count()) > 0 ||
      humanVerification
    ) {
      return {
        broker: this.brokerId,
        status: "requires_manual_verification",
        timestamp,
        evidence: {
          reason: "InfoTracer interactive human-verification / Turnstile gate detected; automation does not submit opt-out forms directly",
          challengeFormObserved: (await challengeForm.count()) > 0,
          csrfFieldObserved: (await csrfField.count()) > 0,
          botTokenFieldObserved: (await botTokenField.count()) > 0,
          turnstileObserved: (await turnstileWidget.count()) > 0,
        },
      };
    }

    return {
      broker: this.brokerId,
      status: "failed",
      timestamp,
      evidence: {},
      error: "Opt-out page structure changed: neither the verified human-verification gate nor a verified removal form was found",
    };
  }
}
