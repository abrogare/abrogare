import * as cheerio from "cheerio";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildObservedFormProfile,
  buildObservedRemovalTarget,
  toBrokerReplyContact,
} from "./brokers/anti-enrichment.js";
import { classifyInfoTracerPage } from "./brokers/infotracer.js";
import { chooseSentFolder } from "./email/imap-transport.js";
import { validateLocalSolverUrl } from "./people/settings.js";
import { serializeVerifiedEncryptedSyncEnvelope } from "./sync/sync-transports.js";
import type { SyncEnvelopeV1 } from "./sync/e2ee-envelope.js";
import { verifyConfirmationLinkSafety } from "./verification/confirmation-link.js";

/**
 * Property-based security fuzzing suite (`fast-check`).
 *
 * Exercises untrusted-input boundaries with randomized adversarial inputs to
 * enforce fail-closed invariants and satisfy OpenSSF Best Practices
 * (`dynamic_analysis`) and OpenSSF Scorecard (`Fuzzing`) requirements.
 */
describe("property-based security fuzzing (fast-check)", () => {
  it("verifyConfirmationLinkSafety never accepts non-HTTPS, credentialed, IP-literal, or foreign-domain URLs", async () => {
    const policy = {
      allowedUrls: ["https://www.spokeo.com/optout"],
    };

    await fc.assert(
      fc.property(fc.string({ maxLength: 256 }), (raw: string) => {
        const res = verifyConfirmationLinkSafety(raw, policy);
        if (res.safeToVisit) {
          const parsed = new URL(res.url);
          expect(parsed.protocol).toBe("https:");
          expect(parsed.username).toBe("");
          expect(parsed.password).toBe("");
          expect(res.domainTrusted).toBe(true);
          expect(res.registrableDomain).toBe("spokeo.com");
          expect(
            parsed.hostname === "spokeo.com" || parsed.hostname.endsWith(".spokeo.com"),
          ).toBe(true);
        }
      }),
      { numRuns: 300 },
    );

    // Explicitly fuzz adversarial scheme, userinfo, and host confusion payloads
    await fc.assert(
      fc.property(
        fc.constantFrom(
          "http://",
          "javascript:",
          "data:",
          "file://",
          "ftp://",
          "https://user:pass@",
        ),
        fc.string({ minLength: 1, maxLength: 80 }),
        (prefix: string, suffix: string) => {
          const res = verifyConfirmationLinkSafety(`${prefix}${suffix}`, policy);
          expect(res.safeToVisit).toBe(false);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("validateLocalSolverUrl fails closed on non-HTTP(S) schemes, credentials, and public external hosts", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (raw: string) => {
        const res = validateLocalSolverUrl(raw);
        if (res.ok) {
          const parsed = new URL(res.url);
          expect(["http:", "https:"]).toContain(parsed.protocol);
          expect(parsed.username).toBe("");
          expect(parsed.password).toBe("");
        }
      }),
      { numRuns: 300 },
    );

    await fc.assert(
      fc.property(
        fc.constantFrom(
          "https://evil.example.com:8191",
          "http://169.254.169.254/latest/meta-data",
          "file:///etc/passwd",
          "javascript:alert(1)",
          "http://user:pass@127.0.0.1:8191",
        ),
        fc.string({ maxLength: 40 }),
        (base: string, tail: string) => {
          const res = validateLocalSolverUrl(`${base}/${encodeURIComponent(tail)}`);
          expect(res.ok).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("buildObservedRemovalTarget and buildObservedFormProfile never fabricate fields absent from SearchCandidate", async () => {
    await fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 40 }),
        fc.option(fc.string({ minLength: 1, maxLength: 60 }), { nil: undefined }),
        fc.option(fc.string({ minLength: 1, maxLength: 40 }), { nil: undefined }),
        fc.option(fc.string({ minLength: 1, maxLength: 10 }), { nil: undefined }),
        fc.string({ minLength: 8, maxLength: 30 }),
        (
          candidateId: string,
          observedName: string | undefined,
          observedCity: string | undefined,
          observedState: string | undefined,
          unlistedVaultCanary: string,
        ) => {
          const candidate = {
            candidateId,
            observedName,
            observedCity,
            observedState,
            profileUrl: "javascript:alert(1)",
            rawSnippet: "fixture",
          };
          const reply = toBrokerReplyContact("alias@example.com");

          const target = buildObservedRemovalTarget(candidate, reply, {
            allowedProfileHosts: ["spokeo.com"],
          });
          // Unsafe javascript: profileUrl must always be stripped
          expect(target.profileUrl).toBeUndefined();
          expect(target.replyContact).toBe(reply);

          const formProfile = buildObservedFormProfile(candidate, reply);
          // Unlisted vault data is structurally impossible to inject when absent from candidate
          const serialized = JSON.stringify({ target, formProfile });
          if (
            !candidateId.includes(unlistedVaultCanary) &&
            !(observedName ?? "").includes(unlistedVaultCanary) &&
            !(observedCity ?? "").includes(unlistedVaultCanary) &&
            !(observedState ?? "").includes(unlistedVaultCanary) &&
            !reply.includes(unlistedVaultCanary)
          ) {
            expect(serialized).not.toContain(unlistedVaultCanary);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("serializeVerifiedEncryptedSyncEnvelope rejects malformed, non-base64, or plaintext envelopes fail-closed", async () => {
    await fc.assert(
      fc.property(
        fc.record({
          format: fc.string({ maxLength: 40 }),
          deviceId: fc.string({ maxLength: 40 }),
          revision: fc.integer({ min: -5, max: 5 }),
          parentRevision: fc.integer({ min: -5, max: 5 }),
          updatedAt: fc.string({ maxLength: 40 }),
          plaintextLeak: fc.string({ minLength: 1, maxLength: 40 }),
        }),
        (badEnvelope: Record<string, unknown>) => {
          expect(() =>
            serializeVerifiedEncryptedSyncEnvelope(badEnvelope as unknown as SyncEnvelopeV1),
          ).toThrow();
        },
      ),
      { numRuns: 200 },
    );
  });

  describe("Spec 033 AC-5: the folder for sent letters", () => {
    const encodings = {
      quoted: (name: string) => `"${name.replace(/[\\"]/g, "\\$&")}"`,
      literal: (name: string) => [`{${Buffer.byteLength(name)}}`, name].join("\r\n"),
    };
    const folder = fc.record({
      // Names that look like other parts of an answer, and any other printable text.
      name: fc.oneof(
        fc.constantFrom("Sent", "INBOX/Sent", "Отправленные", 'a "b" \\ {4}', '* LIST (\\Sent) "/" "x"', "{4}"),
        fc.string({ minLength: 1, maxLength: 30 }),
      ),
      isMarked: fc.boolean(),
      encoding: fc.constantFrom("quoted" as const, "literal" as const),
    });
    const answer = (lines: string[]) => Buffer.from([...lines, "A0003 OK Done", ""].join("\r\n"), "utf-8");
    const listLine = ({ name, isMarked, encoding }: { name: string; isMarked: boolean; encoding: "quoted" | "literal" }) =>
      `* LIST (${isMarked ? "\\Sent" : "\\HasNoChildren"}) "/" ${encodings[encoding](name)}`;

    it("is chosen only if it is the only match, however the server encodes the names", async () => {
      await fc.assert(
        fc.property(fc.array(folder, { maxLength: 6 }), (folders) => {
          const marked = folders.filter(({ isMarked }) => isMarked);
          const named = folders.filter(({ name }) => /^(inbox\/)?sent$/i.test(name));
          const matches = marked.length > 0 ? marked : named;
          expect(chooseSentFolder(answer(folders.map(listLine)))).toBe(
            matches.length === 1 ? matches[0]!.name : undefined,
          );
        }),
        { numRuns: 500 },
      );
    });

    it("is never chosen from a list with a line that cannot be read", async () => {
      await fc.assert(
        fc.property(fc.array(folder, { maxLength: 4 }), fc.nat(4), (folders, position) => {
          const lines = folders.map(listLine);
          lines.splice(position, 0, '* LIST (\\Sent) "/" Sent Items');
          expect(chooseSentFolder(answer(lines))).toBeUndefined();
        }),
        { numRuns: 200 },
      );
    });

    it("never has a name that could add a command, whatever the server sends", async () => {
      const part = fc.oneof(
        fc.constantFrom('* LIST (\\Sent) "/" ', '"Sent"', "{6}", "{99}", "\r\n", "\n", "\r", "\0", '"', "\\"),
        fc.string({ maxLength: 8 }),
      );
      await fc.assert(
        fc.property(fc.array(part, { maxLength: 12 }), (parts) => {
          const chosen = chooseSentFolder(Buffer.from(parts.join(""), "utf-8"));
          // eslint-disable-next-line no-control-regex
          expect(chosen ?? "").not.toMatch(/[\0-\x1f\x7f]/);
        }),
        { numRuns: 1_000 },
      );
    });
  });

  it("broker HTML parsers (Cheerio / css-what v8 and InfoTracer classifier) never throw on arbitrary fuzzed HTML", async () => {
    await fc.assert(
      fc.property(
        fc.string({ maxLength: 500 }),
        fc.constantFrom(200, 403, 429, 500, 503),
        (html: string, status: number) => {
          const state = classifyInfoTracerPage(html, status);
          expect([
            "rate_limited",
            "aws_waf",
            "search_form",
            "zero_results",
            "results_or_unknown",
          ]).toContain(state);

          // Verify patched css-what >= 8.1.0 handles complex selectors safely under cheerio
          const $ = cheerio.load(html);
          const links = $("a[href], form#optoutform, table tr:not(.hidden)").length;
          expect(links).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: 150 },
    );
  });
});
