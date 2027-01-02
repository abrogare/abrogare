import type { Page } from "playwright";
import * as cheerio from "cheerio";
import type { z } from "zod";
import type { PiiField, PiiProfile } from "../pii.js";
import { resolveChallengePageSolver } from "../builtin-solver.js";
import type { SearchCandidate } from "./matching.js";
import {
  SearchBlockedError,
  type BrokerAdapter,
  type OptOutCapability,
  type RemovalResult,
  type SearchCapability,
  type SearchRequestDescription,
  type SharedPortalFamily,
} from "./types.js";
import {
  assertPageLoaded,
  detectCloudflareAsnBlock,
  hasAntiBotMarkerOnPage,
  isBlockingInterstitialHtml,
  isExplicitRateLimitResponse,
  resolveSafeBrokerListingUrl,
} from "./detection.js";
import { toUsStateCode, toUsStateName } from "./us-states.js";
import { collectPaginatedCandidates } from "./pagination.js";
import {
  DeclarativeBrokerSpecSchema,
  type CardParserConfigSchema,
  type DeclarativeBrokerSpec,
  type JsonLdPersonParserConfigSchema,
  type NarrativeParserConfigSchema,
} from "./declarative-schema.js";

export { DeclarativeBrokerSpecSchema, type DeclarativeBrokerSpec } from "./declarative-schema.js";

function slugLower(raw: string): string {
  const lower = raw.trim().toLowerCase();
  let out = "";
  let prevDash = false;
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i]!;
    const isAlnum = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (isAlnum) {
      out += ch;
      prevDash = false;
    } else if ((ch === " " || ch === "-" || ch === "_") && !prevDash && out.length > 0) {
      out += "-";
      prevDash = true;
    }
  }
  return out.endsWith("-") ? out.slice(0, -1) : out;
}

function collapseWs(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function trimEdgeDelimiters(raw: string): string {
  const s = collapseWs(raw);
  const delims = new Set([",", ";", "·", "•", "|", "-"]);
  let start = 0;
  let end = s.length;
  while (start < end && delims.has(s[start]!)) start += 1;
  while (end > start && delims.has(s[end - 1]!)) end -= 1;
  return s.slice(start, end).trim();
}

function cleanPlaceholderValues(values: string[], excludeName?: string): string[] {
  const excludeKey = excludeName ? collapseWs(excludeName).toLowerCase() : "";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const cleaned = trimEdgeDelimiters(raw);
    if (!cleaned || cleaned.length > 120) continue;
    const lower = cleaned.toLowerCase();
    if (
      lower === "n/a" ||
      lower === "none" ||
      lower === "no other aliases." ||
      lower === "no other aliases" ||
      lower.startsWith("+") ||
      lower.includes("more")
    ) {
      continue;
    }
    if (excludeKey && lower === excludeKey) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(cleaned);
  }
  return out;
}

function parseTrailingCommaAge(text: string): { name: string; age?: string } {
  const commaIdx = text.lastIndexOf(",");
  if (commaIdx <= 0) return { name: text };
  const tail = text.slice(commaIdx + 1).trim();
  if (/^\d{2,3}$/.test(tail)) {
    const n = Number.parseInt(tail, 10);
    if (n >= 18 && n <= 120) {
      const head = text.slice(0, commaIdx).trim();
      if (head) return { name: head, age: tail };
    }
  }
  return { name: text };
}

function trimLeadingLabelSeparators(raw: string): string {
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === ":" || ch === "-" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
    } else {
      break;
    }
  }
  return raw.slice(i).trim();
}

function parseAge(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const text = collapseWs(raw);
  // Look for explicit "Age 42", "Age: 42", ", 68", or bare 2-3 digit number (18..120)
  const explicit = /\bAge[:\s]+(\d{2,3}\+?)\b/i.exec(text);
  if (explicit?.[1]) return explicit[1];
  const decade = /\bin their (\d0s)\b/i.exec(text);
  if (decade?.[1]) return decade[1];
  const bare = /^(\d{2,3})$/.exec(text);
  if (bare?.[1]) {
    const n = Number.parseInt(bare[1], 10);
    if (n >= 18 && n <= 120) return bare[1];
  }
  return parseTrailingCommaAge(text).age;
}

function parseCityState(raw: string | undefined): { city?: string; state?: string; zip?: string } {
  if (!raw) return {};
  const cleaned = collapseWs(raw)
    .replace(/\[[^\]]{1,40}\]/g, "")
    .trim();
  if (!cleaned) return {};

  // Format: "Age 41 - Houston, TX" — strip leading age/prefix before comma parsing
  const dashIdx = cleaned.lastIndexOf(" - ");
  if (dashIdx > 0 && /\bAge\b/i.test(cleaned.slice(0, dashIdx))) {
    return parseCityState(cleaned.slice(dashIdx + 3));
  }

  // Format: "77061" or "TX77061" (ZabaSearch data-location)
  const compactStateZip = /^([A-Z]{2})(\d{5})$/.exec(cleaned);
  if (compactStateZip) {
    return { state: compactStateZip[1], zip: compactStateZip[2] };
  }

  // Extract trailing US ZIP if present
  let zip: string | undefined;
  let working = cleaned;
  const zipMatch = /\b(\d{5})(?:-\d{4}|\s+\d{4})?$/.exec(working);
  if (zipMatch?.[1]) {
    zip = zipMatch[1];
    working = working.slice(0, zipMatch.index).trim();
    while (working.endsWith(",")) {
      working = working.slice(0, -1).trim();
    }
  }

  // Split by comma to inspect the final 1-2 segments cleanly (linear time)
  const parts = working
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length >= 2) {
    const lastPart = parts[parts.length - 1]!;
    const maybeState = toUsStateCode(lastPart);
    if (maybeState) {
      const cityPart = parts[parts.length - 2]!;
      return {
        ...(cityPart ? { city: cityPart } : {}),
        state: maybeState,
        ...(zip ? { zip } : {}),
      };
    }
  }

  // Format: "Fort Worth TX" (space-separated state code at end)
  const lastSpace = working.lastIndexOf(" ");
  if (lastSpace > 0) {
    const tail = working.slice(lastSpace + 1).trim();
    if (tail.length === 2) {
      const code = toUsStateCode(tail);
      if (code) {
        const cityHead = working.slice(0, lastSpace).trim();
        const afterComma = cityHead.lastIndexOf(",");
        const city = afterComma >= 0 ? cityHead.slice(afterComma + 1).trim() : cityHead;
        return {
          ...(city ? { city } : {}),
          state: code,
          ...(zip ? { zip } : {}),
        };
      }
    }
  }

  // Format: "Prefix - Houston, TX"
  const fallbackDashIdx = working.lastIndexOf(" - ");
  if (fallbackDashIdx > 0) {
    return parseCityState(working.slice(fallbackDashIdx + 3));
  }

  return zip ? { zip } : {};
}

function splitDelimitedList(raw: string): string[] {
  const normalized = raw.replace(/\u00a0/g, " ");
  // Prefer middot/bullet delimiter if present; otherwise comma
  if (normalized.includes("·") || normalized.includes("•")) {
    return normalized
      .split(/[·•]/)
      .map((s) => collapseWs(s))
      .filter(Boolean);
  }
  return normalized
    .split(",")
    .map((s) => collapseWs(s))
    .filter(Boolean);
}

function resolveListingUrl(
  rawHref: string | undefined,
  origin: string,
  allowedPrefixes?: readonly string[],
  allowedOrigins?: readonly string[],
): string | undefined {
  const primary = resolveSafeBrokerListingUrl(rawHref, origin, allowedPrefixes);
  if (primary) return primary;
  if (allowedOrigins) {
    for (const altOrigin of allowedOrigins) {
      const alt = resolveSafeBrokerListingUrl(rawHref, altOrigin, allowedPrefixes);
      if (alt) return alt;
    }
  }
  return undefined;
}

/**
 * Builds the minimal search URL for a declarative broker using only name and
 * optional city/state from `minimalProfile.addresses[0]`. Never emits street,
 * ZIP, DOB, email, or phone.
 */
export function buildDeclarativeSearchUrl(
  minimalProfile: Partial<PiiProfile>,
  spec: DeclarativeBrokerSpec,
): string {
  const tpl = spec.searchUrlTemplate;
  if (!tpl) return spec.searchUrl;

  const firstRaw = minimalProfile.firstName?.trim() ?? "";
  const lastRaw = minimalProfile.lastName?.trim() ?? "";
  if (!firstRaw || !lastRaw) return spec.searchUrl;

  const firstSlug = slugLower(firstRaw);
  const lastSlug = slugLower(lastRaw);
  if (!firstSlug || !lastSlug) return spec.searchUrl;
  const addr = minimalProfile.addresses?.[0];
  const stateCode = toUsStateCode(addr?.state);
  const stateFull = stateCode ? toUsStateName(stateCode) : undefined;
  const citySlug = addr?.city ? slugLower(addr.city) : "";

  const chosen =
    stateCode && citySlug && tpl.withCityState
      ? tpl.withCityState
      : stateCode
        ? tpl.withState
        : tpl.withoutState;

  const tokens: Record<string, string> = {
    "{first}": encodeURIComponent(firstSlug),
    "{last}": encodeURIComponent(lastSlug),
    "{First}": encodeURIComponent(firstRaw),
    "{Last}": encodeURIComponent(lastRaw),
    "{nameHyphen}": encodeURIComponent(`${firstSlug}-${lastSlug}`),
    "{namePlus}": `${encodeURIComponent(firstSlug)}+${encodeURIComponent(lastSlug)}`,
    "{nameSpace}": encodeURIComponent(`${firstRaw} ${lastRaw}`),
    "{state}": stateCode ? stateCode.toLowerCase() : "",
    "{STATE}": stateCode ?? "",
    "{stateName}": stateFull ? slugLower(stateFull) : "",
    "{city}": encodeURIComponent(citySlug),
  };

  let out = chosen;
  for (const [key, val] of Object.entries(tokens)) {
    if (out.includes(key)) {
      out = out.split(key).join(val);
    }
  }
  return out;
}

function parseCardMode(
  $: cheerio.CheerioAPI,
  spec: DeclarativeBrokerSpec,
  cfg: z.infer<typeof CardParserConfigSchema>,
): SearchCandidate[] {
  const candidates: SearchCandidate[] = [];
  const seenIds = new Set<string>();

  $(cfg.cardSelector).each((idx, el) => {
    const $card = $(el);

    const extractCleanText = (selector: string): string => {
      const $node = $card.find(selector).first();
      if ($node.length === 0) return "";
      if (cfg.stripFromNameSelector) {
        const $clone = $node.clone();
        $clone.find(cfg.stripFromNameSelector).remove();
        return collapseWs($clone.text());
      }
      return collapseWs($node.text());
    };

    let rawName = extractCleanText(cfg.nameSelector);
    if (!rawName && cfg.fallbackNameSelector) {
      rawName = extractCleanText(cfg.fallbackNameSelector);
    }
    if (!rawName) return;

    // Extract inline trailing ", 68" age (e.g. MyLife "john edward smith, 68")
    const parsedNameAge = parseTrailingCommaAge(rawName);
    const observedName = parsedNameAge.name;
    let observedAgeRange: string | undefined = parsedNameAge.age ?? parseAge(rawName);

    if (!observedAgeRange && cfg.ageAttr) {
      observedAgeRange = parseAge($card.attr(cfg.ageAttr));
    }
    if (!observedAgeRange && cfg.ageSelector) {
      observedAgeRange = parseAge($card.find(cfg.ageSelector).first().text());
    }

    // Profile link
    let rawHref: string | undefined;
    if (cfg.profileLinkSelector === "self") {
      rawHref = $card.attr("href");
    } else if (cfg.profileLinkSelector) {
      rawHref = $card.find(cfg.profileLinkSelector).first().attr("href");
    } else {
      rawHref = $card.find("a[href]").first().attr("href") ?? $card.attr("href");
    }
    const profileUrl = resolveListingUrl(
      rawHref,
      spec.origin,
      cfg.allowedProfilePathPrefixes,
      cfg.allowedProfileOrigins,
    );

    // Location
    let locRaw: string | undefined;
    if (cfg.locationSelector) {
      locRaw = $card.find(cfg.locationSelector).first().text();
    }
    let loc = parseCityState(locRaw);
    if (!loc.state && cfg.locationAttr) {
      const attrLoc = parseCityState($card.attr(cfg.locationAttr));
      loc = {
        city: loc.city ?? attrLoc.city,
        state: loc.state ?? attrLoc.state,
        zip: loc.zip ?? attrLoc.zip,
      };
    }

    // Optional selector-based lists
    const relatives: string[] = [];
    const priorAddresses: string[] = [];
    const aliases: string[] = [];

    if (cfg.relativeSelector) {
      $card.find(cfg.relativeSelector).each((_i, node) => {
        const text = collapseWs($(node).text());
        if (text) relatives.push(text);
      });
    }
    if (cfg.priorAddressSelector) {
      $card.find(cfg.priorAddressSelector).each((_i, node) => {
        const text = collapseWs($(node).text());
        if (text) priorAddresses.push(text);
      });
    }
    if (cfg.aliasSelector) {
      $card.find(cfg.aliasSelector).each((_i, node) => {
        const text = collapseWs($(node).text());
        if (text) aliases.push(text);
      });
    }

    // Labeled blocks (e.g. "Lives in:", "Used to live:", "AKA:", "May Know:", "Related to:")
    if (cfg.labeledBlockSelector) {
      $card.find(cfg.labeledBlockSelector).each((_i, node) => {
        const blockText = collapseWs($(node).text());
        if (!blockText) return;
        const lower = blockText.toLowerCase();

        const afterPrefix = (prefix: string): string =>
          trimLeadingLabelSeparators(blockText.slice(prefix.length));

        if (!loc.city && (lower.startsWith("lives in:") || lower.startsWith("lives at"))) {
          const parsed = parseCityState(afterPrefix(lower.startsWith("lives in:") ? "lives in:" : "lives at"));
          if (parsed.city || parsed.state) loc = { ...loc, ...parsed };
        } else if (
          lower.startsWith("lived in:") ||
          lower.startsWith("used to live in") ||
          lower.startsWith("used to live:") ||
          lower.startsWith("places lived:")
        ) {
          const pfx = lower.startsWith("used to live in")
            ? "used to live in"
            : lower.startsWith("used to live:")
              ? "used to live:"
              : lower.startsWith("places lived:")
                ? "places lived:"
                : "lived in:";
          priorAddresses.push(...splitDelimitedList(afterPrefix(pfx)));
        } else if (lower.startsWith("aka:") || lower.startsWith("also known as")) {
          const pfx = lower.startsWith("aka:") ? "aka:" : "also known as";
          aliases.push(...splitDelimitedList(afterPrefix(pfx)));
        } else if (
          lower.startsWith("may know:") ||
          lower.startsWith("related to:") ||
          lower.startsWith("may be related to:") ||
          lower.startsWith("possible relatives")
        ) {
          const pfx = lower.startsWith("may be related to:")
            ? "may be related to:"
            : lower.startsWith("possible relatives")
              ? "possible relatives"
              : lower.startsWith("related to:")
                ? "related to:"
                : "may know:";
          relatives.push(...splitDelimitedList(afterPrefix(pfx)));
        }
      });
    }

    // Also pull city/state from AnyWho-style inline card text if still absent
    if (!loc.city || !loc.state) {
      const cardText = collapseWs($card.text());
      const livesIdx = cardText.toLowerCase().indexOf("lives in:");
      if (livesIdx >= 0) {
        const snippet = cardText.slice(livesIdx + 9, livesIdx + 90);
        const stopIdx = snippet.search(/\b(Used to live|Phone|May be related|AKA|View Details)\b/i);
        const slice = stopIdx >= 0 ? snippet.slice(0, stopIdx).trim() : snippet.trim();
        const parsed = parseCityState(slice);
        if (parsed.city || parsed.state) {
          loc = {
            city: loc.city ?? parsed.city,
            state: loc.state ?? parsed.state,
            zip: loc.zip ?? parsed.zip,
          };
        }
      }
      if (!observedAgeRange) {
        observedAgeRange = parseAge(cardText);
      }
    }

    const candidateId =
      profileUrl ??
      `${spec.brokerId}:${slugLower(observedName)}:${loc.state?.toLowerCase() ?? "us"}:${idx + 1}`;
    if (seenIds.has(candidateId)) return;
    seenIds.add(candidateId);

    const cleanRelatives = cleanPlaceholderValues(relatives, observedName);
    const cleanPrior = cleanPlaceholderValues(priorAddresses);
    const cleanAliases = cleanPlaceholderValues(aliases, observedName);

    const extra: Record<string, string> = {};
    if (cleanPrior.length > 0) extra.priorAddresses = cleanPrior.slice(0, 12).join("; ");
    if (cleanAliases.length > 0) extra.aliases = cleanAliases.slice(0, 12).join("; ");

    candidates.push({
      candidateId,
      ...(profileUrl ? { profileUrl } : {}),
      observedName,
      ...(loc.city ? { observedCity: loc.city } : {}),
      ...(loc.state ? { observedState: loc.state } : {}),
      ...(loc.zip ? { observedZip: loc.zip } : {}),
      ...(observedAgeRange ? { observedAgeRange } : {}),
      ...(cleanRelatives.length > 0 ? { observedRelatives: cleanRelatives.slice(0, 20) } : {}),
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    });
  });

  return candidates;
}

function parseJsonLdPersonMode(
  $: cheerio.CheerioAPI,
  spec: DeclarativeBrokerSpec,
  cfg: z.infer<typeof JsonLdPersonParserConfigSchema>,
): SearchCandidate[] {
  const candidates: SearchCandidate[] = [];
  const seenIds = new Set<string>();

  $(cfg.cardSelector).each((idx, el) => {
    const $card = $(el);
    let ldObj: Record<string, unknown> | undefined;
    $card.find('script[type="application/ld+json"]').each((_i, scriptEl) => {
      if (ldObj) return;
      const rawJson = $(scriptEl).text().trim();
      if (!rawJson) return;
      try {
        const parsed = JSON.parse(rawJson) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if (rec["@type"] === "Person") ldObj = rec;
        }
      } catch {
        // Ignore malformed JSON-LD safely
      }
    });

    const domName = cfg.nameSelector ? collapseWs($card.find(cfg.nameSelector).first().text()) : "";
    const ldName = typeof ldObj?.name === "string" ? collapseWs(ldObj.name) : "";
    const observedName = domName || ldName;
    if (!observedName) return;

    const rawHref = cfg.profileLinkSelector
      ? $card.find(cfg.profileLinkSelector).first().attr("href")
      : typeof ldObj?.url === "string"
        ? ldObj.url
        : $card.find("a[href]").first().attr("href");
    const profileUrl = resolveListingUrl(
      rawHref,
      spec.origin,
      cfg.allowedProfilePathPrefixes,
      cfg.allowedProfileOrigins,
    );

    const addressNode =
      (ldObj?.address && typeof ldObj.address === "object"
        ? (ldObj.address as Record<string, unknown>)
        : undefined) ??
      (ldObj?.homeLocation &&
      typeof ldObj.homeLocation === "object" &&
      (ldObj.homeLocation as Record<string, unknown>).address &&
      typeof (ldObj.homeLocation as Record<string, unknown>).address === "object"
        ? ((ldObj.homeLocation as Record<string, unknown>).address as Record<string, unknown>)
        : undefined);

    const observedCity =
      typeof addressNode?.addressLocality === "string"
        ? collapseWs(addressNode.addressLocality)
        : undefined;
    const observedState =
      typeof addressNode?.addressRegion === "string"
        ? toUsStateCode(addressNode.addressRegion)
        : undefined;
    const observedZip =
      typeof addressNode?.postalCode === "string"
        ? addressNode.postalCode.trim().slice(0, 10)
        : undefined;

    const desc = typeof ldObj?.description === "string" ? ldObj.description : "";
    const observedAgeRange = parseAge(desc);

    const relatives: string[] = [];
    if (Array.isArray(ldObj?.relatedTo)) {
      for (const rel of ldObj.relatedTo) {
        if (rel && typeof rel === "object" && typeof (rel as Record<string, unknown>).name === "string") {
          relatives.push(String((rel as Record<string, unknown>).name));
        }
      }
    }
    const cleanRelatives = cleanPlaceholderValues(relatives, observedName);

    const candidateId =
      profileUrl ??
      `${spec.brokerId}:${slugLower(observedName)}:${observedState?.toLowerCase() ?? "us"}:${idx + 1}`;
    if (seenIds.has(candidateId)) return;
    seenIds.add(candidateId);

    candidates.push({
      candidateId,
      ...(profileUrl ? { profileUrl } : {}),
      observedName,
      ...(observedCity ? { observedCity } : {}),
      ...(observedState ? { observedState } : {}),
      ...(observedZip ? { observedZip } : {}),
      ...(observedAgeRange ? { observedAgeRange } : {}),
      ...(cleanRelatives.length > 0 ? { observedRelatives: cleanRelatives.slice(0, 20) } : {}),
    });
  });

  return candidates;
}

function parseNarrativeMode(
  $: cheerio.CheerioAPI,
  spec: DeclarativeBrokerSpec,
  cfg: z.infer<typeof NarrativeParserConfigSchema>,
): SearchCandidate[] {
  const candidates: SearchCandidate[] = [];
  const seenIds = new Set<string>();

  $(cfg.cardSelector).each((idx, el) => {
    const $card = $(el);
    const $link = $card.find(cfg.nameLinkSelector).first();
    const observedName = collapseWs($link.text());
    if (!observedName) return;

    const profileUrl = resolveListingUrl(
      $link.attr("href"),
      spec.origin,
      cfg.allowedProfilePathPrefixes,
    );

    const text = collapseWs($card.text());
    let observedCity: string | undefined;
    let observedState: string | undefined;

    const livesMarker = " lives in ";
    const livesIdx = text.indexOf(livesMarker);
    if (livesIdx >= 0) {
      const rest = text.slice(livesIdx + livesMarker.length);
      const endDot = rest.indexOf(".");
      const locStr = endDot >= 0 ? rest.slice(0, endDot) : rest.slice(0, 50);
      const loc = parseCityState(locStr);
      observedCity = loc.city;
      observedState = loc.state;
    }

    const priorAddresses: string[] = [];
    const alsoLivedMarker = " also lived in ";
    const alsoIdx = text.indexOf(alsoLivedMarker);
    if (alsoIdx >= 0) {
      const rest = text.slice(alsoIdx + alsoLivedMarker.length);
      const endDot = rest.indexOf(".");
      const slice = endDot >= 0 ? rest.slice(0, endDot) : rest.slice(0, 200);
      priorAddresses.push(...splitDelimitedList(slice));
    }

    const relatives: string[] = [];
    const relMarker = " is related to ";
    const relIdx = text.indexOf(relMarker);
    if (relIdx >= 0) {
      const rest = text.slice(relIdx + relMarker.length);
      const endDot = rest.indexOf(".");
      const slice = endDot >= 0 ? rest.slice(0, endDot) : rest.slice(0, 300);
      relatives.push(...splitDelimitedList(slice));
    }

    const candidateId =
      profileUrl ??
      `${spec.brokerId}:${slugLower(observedName)}:${observedState?.toLowerCase() ?? "us"}:${idx + 1}`;
    if (seenIds.has(candidateId)) return;
    seenIds.add(candidateId);

    const cleanRel = cleanPlaceholderValues(relatives, observedName);
    const cleanPrior = cleanPlaceholderValues(priorAddresses);
    const extra: Record<string, string> = {};
    if (cleanPrior.length > 0) extra.priorAddresses = cleanPrior.slice(0, 12).join("; ");

    candidates.push({
      candidateId,
      ...(profileUrl ? { profileUrl } : {}),
      observedName,
      ...(observedCity ? { observedCity } : {}),
      ...(observedState ? { observedState } : {}),
      ...(cleanRel.length > 0 ? { observedRelatives: cleanRel.slice(0, 20) } : {}),
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    });
  });

  return candidates;
}

/**
 * Pure, deterministic parser for a declarative Tier A broker specification.
 * Returns only broker-observed fields — never guesses or infers absent PII.
 */
export function parseDeclarativeSearchHtml(
  html: string,
  spec: DeclarativeBrokerSpec,
): SearchCandidate[] {
  if (!html || !spec.parser) return [];
  const $ = cheerio.load(html);
  switch (spec.parser.mode) {
    case "card":
      return parseCardMode($, spec, spec.parser);
    case "jsonld_person":
      return parseJsonLdPersonMode($, spec, spec.parser);
    case "narrative":
      return parseNarrativeMode($, spec, spec.parser);
  }
}

export class DeclarativeBrokerAdapter implements BrokerAdapter {
  readonly spec: DeclarativeBrokerSpec;
  readonly brokerId: string;
  readonly brokerName: string;
  readonly complianceEmail?: string;
  readonly legalEntityName: string;
  readonly complianceSource: string;
  readonly sharedPortalFamily?: SharedPortalFamily;
  readonly method: "form" | "email" | "api";
  readonly searchUrl: string;
  readonly optOutUrl: string;
  readonly requiredFields: readonly PiiField[] = [];
  readonly searchFields: readonly PiiField[] = ["firstName", "lastName", "addresses"];
  readonly searchCapability: SearchCapability;
  readonly searchCapabilityReason: string;
  readonly optOutCapability: OptOutCapability;
  readonly optOutCapabilityReason: string;

  constructor(rawSpec: DeclarativeBrokerSpec) {
    this.spec = DeclarativeBrokerSpecSchema.parse(rawSpec);
    this.brokerId = this.spec.brokerId;
    this.brokerName = this.spec.brokerName;
    this.complianceEmail = this.spec.complianceEmail;
    this.legalEntityName = this.spec.legalEntityName;
    this.complianceSource = this.spec.complianceSource;
    this.sharedPortalFamily = this.spec.sharedPortalFamily;
    this.method = this.spec.method;
    this.searchUrl = this.spec.searchUrl;
    this.optOutUrl = this.spec.optOutUrl;
    this.searchCapability = this.spec.searchCapability;
    this.searchCapabilityReason = this.spec.searchCapabilityReason;
    this.optOutCapability = this.spec.optOutCapability;
    this.optOutCapabilityReason = this.spec.optOutCapabilityReason;
  }

  describeSearchRequest(minimalProfile: Partial<PiiProfile>): SearchRequestDescription {
    const firstName = minimalProfile.firstName?.trim() ?? "";
    const lastName = minimalProfile.lastName?.trim() ?? "";
    const addr = minimalProfile.addresses?.[0];
    const stateCode = toUsStateCode(addr?.state);
    const city = addr?.city?.trim();
    const valuesSent: Record<string, string> = {};
    if (firstName) valuesSent.firstName = firstName;
    if (lastName) valuesSent.lastName = lastName;
    if (stateCode) valuesSent.state = stateCode;
    if (stateCode && city && this.spec.searchUrlTemplate?.withCityState) {
      valuesSent.city = city;
    }

    const targetUrl =
      this.spec.searchTransport === "blocked"
        ? this.searchUrl
        : buildDeclarativeSearchUrl(minimalProfile, this.spec);

    let transport: SearchRequestDescription["transport"] = "none";
    if (this.spec.searchTransport === "playwright") {
      transport = "playwright";
    } else if (this.spec.searchTransport === "challenge_solver") {
      const solver = resolveChallengePageSolver();
      transport = solver ? solver.transport : "none";
    }

    return {
      targetUrl,
      transport,
      fieldsSent: stateCode ? ["firstName", "lastName", "addresses"] : ["firstName", "lastName"],
      valuesSent,
    };
  }

  async search(page: Page, minimalProfile: Partial<PiiProfile>): Promise<SearchCandidate[]> {
    const firstName = minimalProfile.firstName?.trim();
    const lastName = minimalProfile.lastName?.trim();
    if (!firstName || !lastName) return [];

    if (this.spec.searchTransport === "blocked") {
      const emailHint = this.complianceEmail
        ? ` Use Email Removal (${this.complianceEmail}) or open Opt-Out ↗.`
        : " Open Opt-Out ↗ manually.";
      throw new SearchBlockedError(
        this.spec.blockedErrorCode ?? "ANTIBOT_BLOCKED",
        // No colon after the name: the run log leaves out what follows one.
        `${this.brokerName} — ${this.searchCapabilityReason}${emailHint}`,
        { transport: "none", targetUrl: this.searchUrl },
      );
    }

    const targetUrl = buildDeclarativeSearchUrl(minimalProfile, this.spec);

    if (this.spec.searchTransport === "playwright") {
      try {
        const paginated = await collectPaginatedCandidates({
          initialUrl: targetUrl,
          maxPages: 5,
          delayBeforeNextPage: async () => {
            await page.waitForTimeout(800 + Math.floor(Math.random() * 700));
          },
          fetchPage: async (url) => {
            const res = await page.goto(url, {
              waitUntil: "domcontentloaded",
              timeout: 25_000,
            });
            const status = res?.status() ?? 0;
            const html = await page.content();
            if (isExplicitRateLimitResponse(status, html)) {
              throw new SearchBlockedError(
                "WAF_RATE_LIMITED",
                `${this.brokerName} returned HTTP ${status} / rate-limit on search.`,
                { transport: "playwright", targetUrl: url },
              );
            }
            const asn = detectCloudflareAsnBlock(html);
            if (asn.blocked) {
              throw new SearchBlockedError(
                "CLOUDFLARE_IP_BLOCK",
                `${this.brokerName} blocked this network ASN (${asn.asn ?? "unknown"}) with Cloudflare Error 1005.`,
                { transport: "playwright", targetUrl: url },
              );
            }
            if (
              status === 403 ||
              (await hasAntiBotMarkerOnPage(page)) ||
              isBlockingInterstitialHtml(html)
            ) {
              throw new SearchBlockedError(
                "ANTIBOT_BLOCKED",
                `${this.brokerName} returned HTTP ${status} / anti-bot interstitial on Playwright search.`,
                { transport: "playwright", targetUrl: url },
              );
            }
            if (parseDeclarativeSearchHtml(html, this.spec).length === 0) {
              assertPageLoaded(status, this.brokerName, { transport: "playwright", targetUrl: url });
            }
            return { html, finalUrl: (typeof page.url === "function" ? page.url() : "") || url };
          },
          parsePage: (html) => parseDeclarativeSearchHtml(html, this.spec),
        });
        return paginated.candidates;
      } catch (err) {
        if (err instanceof SearchBlockedError) throw err;
        throw new SearchBlockedError(
          "SEARCH_FAILED",
          `${this.brokerName} Playwright search failed: ${err instanceof Error ? err.message : String(err)}`,
          { transport: "playwright", targetUrl, cause: err },
        );
      }
    }

    // challenge_solver transport (built-in patchright solver or FLARESOLVERR_URL)
    const solver = resolveChallengePageSolver();
    if (!solver) {
      throw new SearchBlockedError(
        "FLARESOLVERR_NOT_CONFIGURED",
        `${this.brokerName} requires the built-in challenge solver (enabled by default) or FLARESOLVERR_URL — did not search.`,
        { transport: "none", targetUrl },
      );
    }

    try {
      const paginated = await collectPaginatedCandidates({
        initialUrl: targetUrl,
        maxPages: 5,
        fetchPage: async (url) => {
          const solution =
            this.spec.solverTimeoutMs !== undefined
              ? await solver.solve(url, this.spec.solverTimeoutMs)
              : await solver.solve(url);
          const html = solution.response ?? "";
          if (isExplicitRateLimitResponse(solution.status, html)) {
            throw new SearchBlockedError(
              "WAF_RATE_LIMITED",
              `${this.brokerName} returned HTTP ${solution.status} / rate-limit on search.`,
              { transport: solver.transport, targetUrl: url },
            );
          }
          const asn = detectCloudflareAsnBlock(html);
          if (asn.blocked) {
            throw new SearchBlockedError(
              "CLOUDFLARE_IP_BLOCK",
              `${this.brokerName} blocked this network ASN (${asn.asn ?? "unknown"}) with Cloudflare Error 1005.`,
              { transport: solver.transport, targetUrl: url },
            );
          }
          const parsed = parseDeclarativeSearchHtml(html, this.spec);
          if (parsed.length === 0 && (solution.status === 403 || isBlockingInterstitialHtml(html))) {
            throw new SearchBlockedError(
              "ANTIBOT_BLOCKED",
              `${this.brokerName} remained behind an anti-bot challenge after solver attempt.`,
              { transport: solver.transport, targetUrl: url },
            );
          }
          if (parsed.length === 0) {
            assertPageLoaded(solution.status, this.brokerName, { transport: solver.transport, targetUrl: url });
          }
          return { html, finalUrl: url };
        },
        parsePage: (html) => parseDeclarativeSearchHtml(html, this.spec),
      });
      return paginated.candidates;
    } catch (err) {
      if (err instanceof SearchBlockedError) throw err;
      throw new SearchBlockedError(
        "FLARESOLVERR_FAILED",
        `${this.brokerName} challenge solver failed: ${err instanceof Error ? err.message : String(err)}`,
        { transport: solver.transport, targetUrl, cause: err },
      );
    }
  }

  async optOut(page: Page, _profile: Partial<PiiProfile>): Promise<RemovalResult> {
    const timestamp = new Date().toISOString();
    const emailHint = this.complianceEmail
      ? ` or send a statutory deletion email to ${this.complianceEmail}`
      : "";

    if (this.spec.optOutCapability === "manual_email") {
      return {
        broker: this.brokerId,
        status: "requires_manual_verification",
        timestamp,
        evidence: {
          reason: `${this.brokerName} supports verified compliance-email deletion (${this.complianceEmail}); dispatch via Abrogare's Email Removal workflow or open ${this.optOutUrl}.`,
        },
      };
    }

    try {
      await page.goto(this.optOutUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
      const html = await page.content().catch(() => "");
      const asn = detectCloudflareAsnBlock(html);
      if (asn.blocked) {
        return {
          broker: this.brokerId,
          status: "requires_manual_verification",
          timestamp,
          evidence: {
            reason: `Cloudflare Error 1005 banned network ASN ${asn.asn ?? "unknown"}; open ${this.optOutUrl} off-VPN${emailHint}.`,
            ...(asn.asn ? { bannedAsn: asn.asn } : {}),
            httpStatus: 403,
          },
        };
      }
      if ((await hasAntiBotMarkerOnPage(page)) || isBlockingInterstitialHtml(html)) {
        return {
          broker: this.brokerId,
          status: "requires_manual_verification",
          timestamp,
          evidence: {
            reason: `${this.optOutCapabilityReason} Open ${this.optOutUrl}${emailHint}.`,
          },
        };
      }
    } catch {
      // Fail closed even when browser navigation is unreachable
    }

    return {
      broker: this.brokerId,
      status: "requires_manual_verification",
      timestamp,
      evidence: {
        reason: `${this.optOutCapabilityReason} Open ${this.optOutUrl}${emailHint}.`,
      },
    };
  }
}

export function createDeclarativeBrokerAdapter(
  spec: DeclarativeBrokerSpec,
): DeclarativeBrokerAdapter {
  return new DeclarativeBrokerAdapter(spec);
}
