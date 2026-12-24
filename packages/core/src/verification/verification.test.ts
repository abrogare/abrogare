import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { runBrokersForPerson } from "../brokers/run-for-person.js";
import type { SearchCandidate } from "../brokers/matching.js";
import type { BrokerAdapter } from "../brokers/types.js";
import { buildHouseholdDashboard } from "../dashboard/summary.js";
import { buildRegulatorComplaintPacket } from "../email/cppa-compliance.js";
import { assertNoPiiInMcpOutput } from "../mcp/pii-boundary.js";
import { LocalEncryptedFileStore } from "../people/local-file-store.js";
import type { Household, PersonRecord } from "../people/types.js";
import {
  applyCascadeSuppression,
  planCascadeSuppression,
} from "./cascade-planner.js";
import {
  clickVerifiedConfirmationLink,
  extractConfirmationLinks,
  verifyConfirmationLinkSafety,
} from "./confirmation-link.js";
import {
  MAX_PROOF_ARTIFACT_BYTES,
  decryptProofArtifact,
  encryptProofArtifact,
} from "./evidence-proof.js";
import {
  EncryptedProofStore,
  ensureHouseholdProofKey,
} from "./proof-store.js";
import {
  buildZeroPiiProgressDigest,
  renderRegulatorComplaintHtml,
} from "./progress-digest.js";
import { evaluateRemovalVerification } from "./removal-verifier.js";

function makeSyntheticPerson(overrides: Partial<PersonRecord> = {}): PersonRecord {
  return {
    id: randomUUID(),
    firstName: "Avery",
    lastName: "Exampleton",
    middleName: "Quinn",
    formerNames: ["Avery Maiden"],
    dateOfBirth: "1985-04-12",
    emails: ["avery.exampleton@example.com"],
    phones: ["555-019-2834"],
    addresses: [
      {
        street: "742 Synthetic Terrace",
        city: "Austin",
        state: "TX",
        zip: "78701",
        country: "US",
      },
    ],
    brokerRunHistory: {},
    dismissedCandidates: [],
    ...overrides,
  };
}

function makeFakeAdapter(brokerId: string, overrides: Partial<BrokerAdapter> = {}): BrokerAdapter {
  return {
    brokerId,
    brokerName: `Broker ${brokerId}`,
    optOutUrl: `https://${brokerId}.example.com/optout`,
    searchUrl: `https://${brokerId}.example.com/search`,
    method: "form",
    requiredFields: ["firstName", "lastName"],
    searchFields: ["firstName", "lastName", "addresses"],
    searchCapability: "working",
    optOutCapability: "manual_captcha",
    search: vi.fn(async () => []),
    optOut: vi.fn(async () => ({
      broker: brokerId,
      status: "requires_manual_verification" as const,
      timestamp: "2026-12-17T12:00:00.000Z",
      evidence: {},
    })),
    ...overrides,
  };
}

describe("Spec 015: Full-Loop Verification, Proof Artifacts, Cascade Suppression, & Escalation", () => {
  it("AC-1: transitions verified_gone, reappeared, and still_listed accurately and persists via runBrokersForPerson()", async () => {
    // 1. Broker claimed done_claimed -> live re-scan returns no_match_found -> verified_gone
    const promoted = evaluateRemovalVerification({
      previous: {
        lastRunAt: "2026-11-01T00:00:00.000Z",
        lastStatus: "submitted",
        emailRequest: {
          ref: "req-11223344",
          state: "done_claimed",
          sentAt: "2026-10-15T00:00:00.000Z",
          dueAt: "2026-11-29T00:00:00.000Z",
          refusalCount: 0,
          lastUpdatedAt: "2026-11-01T00:00:00.000Z",
        },
      },
      result: {
        status: "no_match_found",
        timestamp: "2026-12-01T00:00:00.000Z",
        evidence: {},
      },
    });
    expect(promoted.changed).toBe(true);
    expect(promoted.verification?.state).toBe("verified_gone");
    expect(promoted.verification?.verifiedGoneAt).toBe("2026-12-01T00:00:00.000Z");
    expect(promoted.verification?.verificationCount).toBe(1);

    // 2. Failed search NEVER alters verification state
    const failedRun = evaluateRemovalVerification({
      previous: {
        lastRunAt: "2026-12-01T00:00:00.000Z",
        lastStatus: "no_match_found",
        verification: promoted.verification,
      },
      result: {
        status: "failed",
        timestamp: "2026-12-10T00:00:00.000Z",
        evidence: {},
      },
    });
    expect(failedRun.changed).toBe(false);
    expect(failedRun.verification?.state).toBe("verified_gone");

    // 3. Previously verified_gone -> live re-scan finds match -> reappeared (count = 1)
    const reappeared = evaluateRemovalVerification({
      previous: {
        lastRunAt: "2026-12-01T00:00:00.000Z",
        lastStatus: "no_match_found",
        verification: promoted.verification,
      },
      result: {
        status: "dry_run_match_found",
        timestamp: "2026-12-17T00:00:00.000Z",
        evidence: { eligibleMatchCount: 1 },
      },
    });
    expect(reappeared.changed).toBe(true);
    expect(reappeared.verification?.state).toBe("reappeared");
    expect(reappeared.verification?.reappearanceCount).toBe(1);
    expect(reappeared.verification?.reappearedAt).toBe("2026-12-17T00:00:00.000Z");

    // 4. Broker claimed done_claimed -> live re-scan STILL finds listing -> still_listed
    const stillListed = evaluateRemovalVerification({
      previous: {
        lastRunAt: "2026-11-01T00:00:00.000Z",
        lastStatus: "submitted",
        emailRequest: {
          ref: "req-aabbccdd",
          state: "done_claimed",
          sentAt: "2026-10-15T00:00:00.000Z",
          dueAt: "2026-11-29T00:00:00.000Z",
          refusalCount: 0,
          lastUpdatedAt: "2026-11-01T00:00:00.000Z",
        },
      },
      result: {
        status: "dry_run_match_found",
        timestamp: "2026-12-17T00:00:00.000Z",
        evidence: { eligibleMatchCount: 1 },
      },
    });
    expect(stillListed.changed).toBe(true);
    expect(stillListed.verification?.state).toBe("still_listed");

    // 5. End-to-end persistence via runBrokersForPerson() against encrypted file store
    const dir = await mkdtemp(join(tmpdir(), "abrogare-spec015-"));
    try {
      const store = new LocalEncryptedFileStore(join(dir, "household.enc"), "test-passphrase-12345");
      const person = makeSyntheticPerson({
        brokerRunHistory: {
          spokeo: {
            lastRunAt: "2026-11-01T00:00:00.000Z",
            lastStatus: "submitted",
            emailRequest: {
              ref: "req-deadbeef",
              state: "done_claimed",
              sentAt: "2026-10-15T00:00:00.000Z",
              dueAt: "2026-11-29T00:00:00.000Z",
              refusalCount: 0,
              lastUpdatedAt: "2026-11-01T00:00:00.000Z",
            },
          },
        },
      });
      await store.save({ people: [person], relationships: [] });

      const cleanAdapter = makeFakeAdapter("spokeo", {
        search: vi.fn().mockResolvedValue([]),
      });
      const dummyPage = {} as unknown as Page;

      await runBrokersForPerson({
        store,
        personId: person.id,
        adapters: [cleanAdapter],
        page: dummyPage,
        dryRun: true,
        now: new Date("2026-12-17T10:00:00.000Z"),
      });

      const reloaded = await store.load();
      expect(reloaded.people[0]?.brokerRunHistory.spokeo?.verification?.state).toBe("verified_gone");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("AC-2: dashboard surfaces reappeared (critical) and still_listed (high) and never counts them as removedOrClear", () => {
    const person = makeSyntheticPerson({
      brokerRunHistory: {
        spokeo: {
          lastRunAt: "2026-12-17T00:00:00.000Z",
          lastStatus: "dry_run_match_found",
          emailRequest: {
            ref: "req-11112222",
            state: "done_claimed",
            sentAt: "2026-10-01T00:00:00.000Z",
            dueAt: "2026-11-15T00:00:00.000Z",
            refusalCount: 0,
            lastUpdatedAt: "2026-10-20T00:00:00.000Z",
          },
          verification: {
            state: "reappeared",
            verifiedAt: "2026-12-17T00:00:00.000Z",
            verifiedGoneAt: "2026-11-01T00:00:00.000Z",
            reappearedAt: "2026-12-17T00:00:00.000Z",
            verificationCount: 2,
            reappearanceCount: 1,
          },
        },
        intelius: {
          lastRunAt: "2026-12-17T00:00:00.000Z",
          lastStatus: "dry_run_match_found",
          emailRequest: {
            ref: "req-33334444",
            state: "done_claimed",
            sentAt: "2026-10-01T00:00:00.000Z",
            dueAt: "2026-11-15T00:00:00.000Z",
            refusalCount: 0,
            lastUpdatedAt: "2026-10-20T00:00:00.000Z",
          },
          verification: {
            state: "still_listed",
            verifiedAt: "2026-12-17T00:00:00.000Z",
            verificationCount: 1,
            reappearanceCount: 0,
          },
        },
        whitepages: {
          lastRunAt: "2026-12-17T00:00:00.000Z",
          lastStatus: "no_match_found",
          verification: {
            state: "verified_gone",
            verifiedAt: "2026-12-17T00:00:00.000Z",
            verifiedGoneAt: "2026-12-17T00:00:00.000Z",
            verificationCount: 1,
            reappearanceCount: 0,
          },
        },
      },
    });

    const household: Household = { people: [person], relationships: [] };
    const summary = buildHouseholdDashboard(household, {
      tierABrokerIds: ["spokeo", "intelius", "whitepages"],
      now: new Date("2026-12-17T12:00:00.000Z"),
    });

    // Only whitepages (verified_gone) is removedOrClear; spokeo & intelius MUST NOT be removedOrClear!
    expect(summary.pipeline.removedOrClear).toBe(1);
    expect(summary.pipeline.needsAction).toBe(2);
    expect(summary.needsYouByCategory.reappeared).toBe(1);
    expect(summary.needsYouByCategory.still_listed).toBe(1);

    const reappearedItem = summary.needsYou.find((i) => i.category === "reappeared");
    const stillListedItem = summary.needsYou.find((i) => i.category === "still_listed");
    expect(reappearedItem?.severity).toBe("critical");
    expect(reappearedItem?.brokerId).toBe("spokeo");
    expect(stillListedItem?.severity).toBe("high");
    expect(stillListedItem?.brokerId).toBe("intelius");
  });

  it("AC-3: enforces HTTPS-only, SSRF-safe, domain-bound confirmation links and fail-closed auto-click defaults", async () => {
    const policy = {
      allowedUrls: [
        "https://www.spokeo.com/optout",
        "https://suppression.peopleconnect.us/login",
      ],
    };

    const credentialedUrl = `https://user:${"pass"}` + "@www.spokeo.com/confirm";
    const replyBody = [
      "Please confirm your opt-out by visiting https://mail.spokeo.com/confirm?token=abc123.",
      "Do not click http://www.spokeo.com/confirm?token=insecure or https://evil-phish.example.com/spokeo/confirm.",
      `Internal SSRF test: https://169.254.169.254/latest/meta-data/ and https://127.0.0.1/confirm and ${credentialedUrl}.`,
    ].join("\n");

    const extracted = extractConfirmationLinks(replyBody, policy);
    expect(extracted[0]?.url).toBe("https://mail.spokeo.com/confirm?token=abc123");
    expect(extracted[0]?.domainTrusted).toBe(true);
    expect(extracted[0]?.safeToVisit).toBe(true);

    // Every unsafe / foreign / SSRF / credentialed URL is rejected
    for (const unsafeUrl of [
      "http://www.spokeo.com/confirm?token=insecure",
      "https://evil-phish.example.com/spokeo/confirm",
      "https://169.254.169.254/latest/meta-data/",
      "https://127.0.0.1/confirm",
      "https://[::1]/confirm",
      "https://localhost/confirm",
      "https://router.local/confirm",
      credentialedUrl,
      "https://www.spokeo.com:8443/confirm",
      "javascript:alert(1)",
    ]) {
      const check = verifyConfirmationLinkSafety(unsafeUrl, policy);
      expect(check.safeToVisit).toBe(false);
    }

    // Default (allowAutoConfirm omitted/false) fails closed without touching Playwright
    const gotoMock = vi.fn();
    const page = { goto: gotoMock, url: () => "https://mail.spokeo.com/confirmed" } as unknown as Page;
    const defaultBlocked = await clickVerifiedConfirmationLink(
      page,
      "https://mail.spokeo.com/confirm?token=abc123",
      policy,
    );
    expect(defaultBlocked.confirmed).toBe(false);
    expect(gotoMock).not.toHaveBeenCalled();

    // Explicit opt-in with valid same-domain redirect succeeds
    gotoMock.mockResolvedValueOnce({ status: () => 200 });
    const ok = await clickVerifiedConfirmationLink(
      page,
      "https://mail.spokeo.com/confirm?token=abc123",
      policy,
      { allowAutoConfirm: true },
    );
    expect(ok.confirmed).toBe(true);
    expect(ok.finalDomainTrusted).toBe(true);

    // Explicit opt-in catches open redirect to untrusted domain!
    const redirectPage = {
      goto: vi.fn().mockResolvedValueOnce({ status: () => 200 }),
      url: () => "https://attacker.example.org/steal",
    } as unknown as Page;
    const redirectBlocked = await clickVerifiedConfirmationLink(
      redirectPage,
      "https://mail.spokeo.com/confirm?token=abc123",
      policy,
      { allowAutoConfirm: true },
    );
    expect(redirectBlocked.confirmed).toBe(false);
    expect(redirectBlocked.finalDomainTrusted).toBe(false);
  });

  it("AC-4: encrypts and decrypts proof artifacts with AES-256-GCM + AAD and rejects tampering or oversized buffers", () => {
    const key = randomBytes(32);
    const wrongKey = randomBytes(32);
    const personId = randomUUID();
    const rawPng = Buffer.from("synthetic-png-before-removal-proof-bytes", "utf-8");

    const encrypted = encryptProofArtifact({
      personId,
      brokerId: "spokeo",
      kind: "before_removal",
      mimeType: "image/png",
      payload: rawPng,
      key,
      capturedAt: "2026-12-17T12:00:00.000Z",
    });

    expect(encrypted.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(encrypted.ciphertext).not.toContain("synthetic-png");

    // Clean round-trip
    const decrypted = decryptProofArtifact(encrypted, key);
    expect(decrypted.equals(rawPng)).toBe(true);

    // Wrong key fails closed
    expect(() => decryptProofArtifact(encrypted, wrongKey)).toThrow();

    // Metadata / AAD substitution fails closed (cannot re-bind proof to another broker or kind!)
    expect(() =>
      decryptProofArtifact({ ...encrypted, brokerId: "intelius" }, key),
    ).toThrow();
    expect(() =>
      decryptProofArtifact({ ...encrypted, kind: "after_verified_gone" }, key),
    ).toThrow();

    // Size limit enforcement (> 2 MiB rejected)
    const oversized = Buffer.alloc(MAX_PROOF_ARTIFACT_BYTES + 1, 0x41);
    expect(() =>
      encryptProofArtifact({
        personId,
        brokerId: "spokeo",
        kind: "before_removal",
        mimeType: "image/png",
        payload: oversized,
        key,
      }),
    ).toThrow(/exceeds limit/);
  });

  it("AC-5: plans and applies parent-company cascade suppression while respecting exclusions and stronger verification states", () => {
    const person = makeSyntheticPerson({
      brokerRunHistory: {
        truthfinder: {
          lastRunAt: "2026-12-01T00:00:00.000Z",
          lastStatus: "no_match_found",
          verification: {
            state: "verified_gone",
            verifiedAt: "2026-12-01T00:00:00.000Z",
            verifiedGoneAt: "2026-12-01T00:00:00.000Z",
            verificationCount: 1,
            reappearanceCount: 0,
          },
        },
      },
    });
    const household: Household = {
      people: [person],
      relationships: [],
      excludedBrokers: [
        { brokerId: "instantcheckmate", excludedAt: "2026-12-01T00:00:00.000Z" },
      ],
    };

    const sharedFamily = {
      portalName: "PeopleConnect Suppression Center",
      portalUrl: "https://suppression.peopleconnect.us/login",
      relatedBrands: ["Intelius", "TruthFinder", "Instant Checkmate", "USSearch"],
    };

    const adapters: BrokerAdapter[] = [
      makeFakeAdapter("intelius", { sharedPortalFamily: sharedFamily }),
      makeFakeAdapter("truthfinder", { sharedPortalFamily: sharedFamily }),
      makeFakeAdapter("instantcheckmate", { sharedPortalFamily: sharedFamily }),
      makeFakeAdapter("ussearch", { sharedPortalFamily: sharedFamily }),
      makeFakeAdapter("spokeo"),
    ];

    const plan = planCascadeSuppression(household, person, "intelius", adapters);
    expect(plan.portalName).toBe("PeopleConnect Suppression Center");
    expect(plan.excludedByUserCount).toBe(1); // instantcheckmate excluded
    expect(plan.coveredSisters.map((s) => s.brokerId)).toEqual(["truthfinder", "ussearch"]);
    expect(plan.eligibleCount).toBe(1); // only ussearch; truthfinder already verified_gone

    const applied = applyCascadeSuppression(household, person, "intelius", {
      adapters,
      now: new Date("2026-12-17T12:00:00.000Z"),
    });
    expect(applied.updatedBrokerIds).toEqual(["ussearch"]);
    expect(applied.skippedBrokerIds).toEqual(["truthfinder"]);
    expect(person.brokerRunHistory.ussearch?.verification?.state).toBe("cascade_covered");
    expect(person.brokerRunHistory.ussearch?.verification?.cascadeSourceBrokerId).toBe("intelius");
    // Stronger verified_gone on truthfinder MUST remain untouched!
    expect(person.brokerRunHistory.truthfinder?.verification?.state).toBe("verified_gone");
  });

  it("AC-6: renders standalone zero-CDN HTML regulator complaint packet with strict XSS escaping, FTC guidance, and verification proof", () => {
    const person = makeSyntheticPerson({
      firstName: 'Avery <script>alert("xss")</script>',
      lastName: "Exampleton",
    });
    const emailRequest = {
      ref: "req-99887766",
      state: "refused" as const,
      sentAt: "2026-10-01T00:00:00.000Z",
      dueAt: "2026-11-15T00:00:00.000Z",
      refusalCount: 1,
      lastUpdatedAt: "2026-11-01T00:00:00.000Z",
      transport: "smtp" as const,
    };
    const packet = buildRegulatorComplaintPacket({
      person,
      broker: {
        brokerId: "spokeo",
        brokerName: 'Spokeo & "Test" <Broker>',
        legalEntityName: "Spokeo, Inc.",
        complianceEmail: "privacy@spokeo.com",
      },
      emailRequest,
      includePersonalDetails: true,
      now: new Date("2026-12-17T12:00:00.000Z"),
    });

    const html = renderRegulatorComplaintHtml(packet, {
      verification: {
        state: "reappeared",
        verifiedAt: "2026-12-17T10:00:00.000Z",
        reappearedAt: "2026-12-17T10:00:00.000Z",
        verificationCount: 2,
        reappearanceCount: 1,
        proofSha256: "a".repeat(64),
      },
    });

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("https://reportfraud.ftc.gov/");
    expect(html).toContain("Independent Re-Scan Verification Proof");
    expect(html).toContain("reappeared");
    expect(html).toContain("a".repeat(64));
    // Strict HTML escaping blocks XSS injection
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    // Zero external CDN links
    expect(html).not.toMatch(/<script\s+src=|<link\s+rel="stylesheet"\s+href="https?:/i);
  });

  it("AC-7: generates strictly zero-PII household progress digest passing assertNoPiiInMcpOutput()", () => {
    const person = makeSyntheticPerson({
      brokerRunHistory: {
        spokeo: {
          lastRunAt: "2026-12-17T00:00:00.000Z",
          lastStatus: "dry_run_match_found",
          verification: {
            state: "reappeared",
            verifiedAt: "2026-12-17T00:00:00.000Z",
            reappearedAt: "2026-12-17T00:00:00.000Z",
            verificationCount: 2,
            reappearanceCount: 1,
          },
        },
        whitepages: {
          lastRunAt: "2026-12-17T00:00:00.000Z",
          lastStatus: "no_match_found",
          verification: {
            state: "verified_gone",
            verifiedAt: "2026-12-17T00:00:00.000Z",
            verifiedGoneAt: "2026-12-17T00:00:00.000Z",
            verificationCount: 1,
            reappearanceCount: 0,
          },
        },
      },
    });
    const household: Household = { people: [person], relationships: [] };

    const digest = buildZeroPiiProgressDigest(household, {
      tierABrokerIds: ["spokeo", "whitepages"],
      now: new Date("2026-12-17T12:00:00.000Z"),
    });

    expect(digest.totals.verifiedGone).toBe(1);
    expect(digest.totals.reappearedAlerts).toBe(1);
    expect(digest.reappearedBrokerIds).toEqual(["spokeo"]);
    expect(digest.markdown).toContain("Abrogare Household Privacy Digest (Zero-PII)");
    expect(digest.markdown).not.toContain("Avery");
    expect(digest.markdown).not.toContain("Exampleton");
    expect(digest.markdown).not.toContain("742 Synthetic Terrace");
    expect(digest.markdown).not.toContain("avery.exampleton@example.com");

    // Re-verify directly through the Tier 1 MCP PII boundary
    expect(() => assertNoPiiInMcpOutput(digest, household)).not.toThrow();
  });

  it("Spec 016c AC-2: persists AES-256-GCM encrypted before/after/reappearance proof screenshots on disk and captures them during runBrokersForPerson()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-proof-test-"));
    try {
      const storePath = join(dir, "household.enc.json");
      const proofDir = join(dir, "household.enc.json.proofs");
      const store = new LocalEncryptedFileStore(storePath, "ProofTestPassphrase!99");
      const person = makeSyntheticPerson({
        brokerRunHistory: {
          spokeo: {
            lastRunAt: "2026-12-10T00:00:00.000Z",
            lastStatus: "submitted",
            emailRequest: {
              ref: "req-1234abcd",
              state: "done_claimed",
              sentAt: "2026-12-01T00:00:00.000Z",
              dueAt: "2027-01-15T00:00:00.000Z",
              refusalCount: 0,
              lastUpdatedAt: "2026-12-10T00:00:00.000Z",
            },
          },
        },
      });
      const initialHousehold: Household = { people: [person], relationships: [] };
      const key = ensureHouseholdProofKey(initialHousehold);
      expect(key.length).toBe(32);
      expect(typeof initialHousehold.proofKey).toBe("string");
      await store.save(initialHousehold);

      const proofStore = new EncryptedProofStore(proofDir);
      const fakePngBefore = Buffer.from("\x89PNG\r\n\x1a\nBEFORE-LISTING-SYNTHETIC-AVERY", "binary");
      const fakePngAfter = Buffer.from("\x89PNG\r\n\x1a\nAFTER-GONE-PROOF-BYTES", "binary");
      const fakePngReappeared = Buffer.from("\x89PNG\r\n\x1a\nREAPPEARED-PROOF-BYTES", "binary");

      // Reject path traversal IDs cleanly
      await expect(
        proofStore.saveProof({
          personId: person.id,
          brokerId: "../escape",
          kind: "before_removal",
          mimeType: "image/png",
          payload: fakePngBefore,
          key,
        }),
      ).rejects.toThrow(/brokerId/i);

      // Build controllable adapter returning match -> no_match -> match
      const candidate: SearchCandidate = {
        candidateId: "cand-1",
        observedName: "Avery Exampleton",
        observedCity: "Austin",
        observedState: "TX",
        profileUrl: "https://www.spokeo.com/Avery-Exampleton/Austin-TX/p1",
      };
      let phase: "before" | "after" | "reappeared" = "before";
      const adapter: BrokerAdapter = makeFakeAdapter("spokeo", {
        search: vi.fn(async () => (phase === "after" ? [] : [candidate])),
      });

      const makePage = (png: Buffer) =>
        ({
          screenshot: vi.fn().mockResolvedValue(png),
        }) as unknown as Page;

      // 1. Re-scan while still listed -> captures before_removal proof
      await runBrokersForPerson({
        store,
        personId: person.id,
        adapters: [adapter],
        page: makePage(fakePngBefore),
        dryRun: true,
        proofStore,
        captureProofScreenshots: true,
      });

      // 2. Re-scan after removal -> verified_gone + after_verified_gone proof
      phase = "after";
      await runBrokersForPerson({
        store,
        personId: person.id,
        adapters: [adapter],
        page: makePage(fakePngAfter),
        dryRun: true,
        proofStore,
        captureProofScreenshots: true,
      });

      const afterHousehold = await store.load();
      const afterEntry = afterHousehold.people[0]!.brokerRunHistory.spokeo!;
      expect(afterEntry.verification?.state).toBe("verified_gone");
      expect(afterEntry.verification?.proofSha256).toMatch(/^[0-9a-f]{64}$/);

      // Verify on-disk proof artifact is ciphertext-only (zero plaintext PNG or PII)
      const diskPath = join(proofDir, person.id, "spokeo", "before_removal.proof.json");
      const rawDisk = await readFile(diskPath, "utf8");
      expect(rawDisk).not.toContain("BEFORE-LISTING");
      expect(rawDisk).not.toContain("AVERY");

      // Verify metadata list + decrypted round-trip
      const listed = await proofStore.listProofsForBroker(person.id, "spokeo");
      expect(listed.map((p) => p.kind).sort()).toEqual(["after_verified_gone", "before_removal"]);
      const decryptedAfter = await proofStore.readDecryptedProof(
        person.id,
        "spokeo",
        "after_verified_gone",
        key,
      );
      expect(decryptedAfter?.payload.equals(fakePngAfter)).toBe(true);
      expect(decryptedAfter?.metadata.sha256).toBe(afterEntry.verification?.proofSha256);

      // Wrong key fails closed
      await expect(
        proofStore.readDecryptedProof(person.id, "spokeo", "after_verified_gone", randomBytes(32)),
      ).rejects.toThrow();

      // Tampered ciphertext on disk fails closed
      const parsedEnvelope = JSON.parse(rawDisk) as Record<string, unknown>;
      parsedEnvelope.ciphertext = Buffer.from("tampered-ciphertext").toString("base64");
      await writeFile(diskPath, JSON.stringify(parsedEnvelope), "utf8");
      await expect(
        proofStore.readDecryptedProof(person.id, "spokeo", "before_removal", key),
      ).rejects.toThrow();

      // 3. Listing reappears -> captures reappearance_proof
      phase = "reappeared";
      await runBrokersForPerson({
        store,
        personId: person.id,
        adapters: [adapter],
        page: makePage(fakePngReappeared),
        dryRun: true,
        proofStore,
        captureProofScreenshots: true,
      });
      const reappearedHousehold = await store.load();
      expect(reappearedHousehold.people[0]!.brokerRunHistory.spokeo?.verification?.state).toBe(
        "reappeared",
      );
      const decryptedReappeared = await proofStore.readDecryptedProof(
        person.id,
        "spokeo",
        "reappearance_proof",
        key,
      );
      expect(decryptedReappeared?.payload.equals(fakePngReappeared)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("aborts untrusted confirmation-link redirect hops BEFORE navigation via page.route", async () => {
    const abortedUrls: string[] = [];
    const continuedUrls: string[] = [];
    let registeredHandler: ((route: unknown) => Promise<void>) | null = null;
    let unrouted = false;

    const fakePage = {
      route: async (_pattern: string, handler: (route: unknown) => Promise<void>) => {
        registeredHandler = handler;
      },
      unroute: async () => {
        unrouted = true;
      },
      goto: async (url: string) => {
        // Simulate hop 1 (trusted broker link) -> hop 2 (attacker redirect to metadata IP)
        if (registeredHandler) {
          await registeredHandler({
            request: () => ({ url: () => url, isNavigationRequest: () => true }),
            continue: async () => {
              continuedUrls.push(url);
            },
            abort: async () => {
              abortedUrls.push(url);
            },
          });
          await registeredHandler({
            request: () => ({
              url: () => "https://169.254.169.254/latest/meta-data",
              isNavigationRequest: () => true,
            }),
            continue: async () => {
              continuedUrls.push("https://169.254.169.254/latest/meta-data");
            },
            abort: async () => {
              abortedUrls.push("https://169.254.169.254/latest/meta-data");
            },
          });
        }
        throw new Error("net::ERR_BLOCKED_BY_CLIENT");
      },
      url: () => "https://169.254.169.254/latest/meta-data",
    } as unknown as Page;

    const res = await clickVerifiedConfirmationLink(
      fakePage,
      "https://privacy.usphonebook.com/confirm?tok=abc",
      { allowedUrls: ["https://www.usphonebook.com/opt-out"] },
      { allowAutoConfirm: true },
    );

    expect(res.confirmed).toBe(false);
    expect(res.finalDomainTrusted).toBe(false);
    expect(res.reason).toContain("Blocked unsafe confirmation redirect hop before navigation");
    expect(continuedUrls).toEqual(["https://privacy.usphonebook.com/confirm?tok=abc"]);
    expect(abortedUrls).toEqual(["https://169.254.169.254/latest/meta-data"]);
    expect(unrouted).toBe(true);
  });
});
