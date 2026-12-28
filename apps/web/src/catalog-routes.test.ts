import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalEncryptedFileStore, type Household } from "@abrogare/core";
import { buildServer } from "./server.js";

const SYNTHETIC_PASS = ["fixture", "web", "catalog", "pass", "005"].join("-");
const PERSON_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const MINIMAL_CSV = [
  "Broker ID,Data broker name:,Doing Business As (DBA),Data broker primary website:,Data broker primary contact email address:,Data broker's primary website that contains details on how consumers can exercise their CA Consumer Privacy rights:",
  "7777,Imported Test Broker Inc.,Imported Brand,imported-broker.example.com,privacy@imported-broker.example.com,https://imported-broker.example.com/privacy",
].join("\n");

function baseHousehold(): Household {
  return {
    people: [
      {
        id: PERSON_ID,
        firstName: "Morgan",
        lastName: "Ellis",
        dateOfBirth: "1986-09-12",
        emails: ["morgan.ellis@example.com"],
        phones: ["512-555-0144"],
        addresses: [
          {
            street: "900 Synthetic Lane",
            city: "Austin",
            state: "TX",
            zip: "78701",
            country: "US",
          },
        ],
        brokerRunHistory: {},
        dismissedCandidates: [],
      },
    ],
    relationships: [],
    settings: {
      emailTransport: {
        providerPreset: "custom",
        smtpHost: "smtp.example.com",
        smtpPort: 587,
        smtpSecurity: "starttls",
        imapHost: "imap.example.com",
        imapPort: 993,
        username: "relay@example.com",
        fromAddress: "relay@example.com",
        password: ["fixture", "smtp", "secret"].join("-"),
        aliasStrategy: "plus_subaddress",
        aliasPrefix: "optout",
        maxEmailsPerDay: 25,
      },
    },
  };
}

async function unlockApp(app: ReturnType<typeof buildServer>): Promise<string> {
  const res = await app.request("/api/unlock", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passphrase: SYNTHETIC_PASS }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = setCookie.match(/abrogare_session=([^;]+)/);
  expect(match).toBeTruthy();
  return `abrogare_session=${match![1]}`;
}

describe("Two-Tier Broker Catalog Web API (Spec 005 AC-4, AC-5, AC-6, AC-7)", () => {
  let tempDir: string;
  let storePath: string;
  let prevStoreEnv: string | undefined;
  let prevBwsEnv: string | undefined;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "abrogare-web-catalog-"));
    storePath = join(tempDir, "household.enc.json");
    prevStoreEnv = process.env.ABROGARE_WEB_STORE_PATH;
    prevBwsEnv = process.env.ABROGARE_BWS_SECRET_ID;
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    delete process.env.ABROGARE_BWS_SECRET_ID;

    const store = new LocalEncryptedFileStore(storePath, SYNTHETIC_PASS);
    await store.save(baseHousehold());
  });

  afterEach(() => {
    if (prevStoreEnv === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = prevStoreEnv;
    if (prevBwsEnv === undefined) delete process.env.ABROGARE_BWS_SECRET_ID;
    else process.env.ABROGARE_BWS_SECRET_ID = prevBwsEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("Spec 005 AC-5, Spec 013 AC-7: fails closed with 423 when locked and returns merged Tier A + Tier B + custom directory when unlocked", async () => {
    const app = buildServer();

    const locked = await app.request("/api/brokers/directory");
    expect(locked.status).toBe(423);

    const statusBefore = await app.request("/api/system/status");
    expect(statusBefore.status).toBe(200);
    const statusJson = (await statusBefore.json()) as {
      registeredBrokersCount: number;
      tierBCatalogCount: number;
    };
    expect(statusJson.registeredBrokersCount).toBe(47);
    expect(statusJson.tierBCatalogCount).toBe(749);

    const cookie = await unlockApp(app);

    const dirRes = await app.request(`/api/brokers/directory?personId=${PERSON_ID}&limit=20`, {
      headers: { cookie },
    });
    expect(dirRes.status).toBe(200);
    const dir = (await dirRes.json()) as {
      facets: {
        tierA: number;
        tierB: number;
        custom: number;
        genAi: number;
        ca: number;
        tx: number;
        or: number;
        breached: number;
      };
      totalMatched: number;
      items: Array<{ brokerId: string; tier: string }>;
    };
    expect(dir.facets.tierA).toBe(47);
    expect(dir.facets.tierB).toBe(749);
    expect(dir.facets.custom).toBe(0);
    expect(dir.facets.ca).toBe(625);
    expect(dir.facets.tx).toBeGreaterThan(400);
    expect(dir.facets.or).toBeGreaterThan(390);
    expect(dir.facets.breached).toBeGreaterThanOrEqual(5);
    expect(dir.facets.genAi).toBeGreaterThan(20);
    expect(dir.totalMatched).toBe(796);
    expect(dir.items).toHaveLength(20);

    // Spec 013 AC-7: multi-state, priority, breach, child-data, & cascade family filters + HTTP 400 validation
    const breachedRes = await app.request("/api/brokers/directory?registry=tx&breached=1", {
      headers: { cookie },
    });
    expect(breachedRes.status).toBe(200);
    const breachedJson = (await breachedRes.json()) as { totalMatched: number };
    expect(breachedJson.totalMatched).toBeGreaterThanOrEqual(5);

    const cascadeRes = await app.request("/api/brokers/directory?family=peopleconnect&cascade=1", {
      headers: { cookie },
    });
    expect(cascadeRes.status).toBe(200);
    const cascadeJson = (await cascadeRes.json()) as { totalMatched: number };
    expect(cascadeJson.totalMatched).toBeGreaterThanOrEqual(3);

    const badTier = await app.request("/api/brokers/directory?tier=bogus", {
      headers: { cookie },
    });
    expect(badTier.status).toBe(400);
    const badRegistry = await app.request("/api/brokers/directory?registry=mars", {
      headers: { cookie },
    });
    expect(badRegistry.status).toBe(400);
    const badPriority = await app.request("/api/brokers/directory?priority=ultra", {
      headers: { cookie },
    });
    expect(badPriority.status).toBe(400);
    const badFamily = await app.request("/api/brokers/directory?family=../../etc", {
      headers: { cookie },
    });
    expect(badFamily.status).toBe(400);
    const badLimit = await app.request("/api/brokers/directory?limit=12junk", {
      headers: { cookie },
    });
    expect(badLimit.status).toBe(400);
    const badOffset = await app.request("/api/brokers/directory?offset=1.5", {
      headers: { cookie },
    });
    expect(badOffset.status).toBe(400);
  });

  it("AC-4, AC-6, AC-7: supports custom brokers CRUD, exclusions, fail-closed registry drafting, SMTP send, IMAP sync, and CSV import/reset", async () => {
    const sentPayloads: Array<{ to: string; subject: string; text: string }> = [];
    const app = buildServer({
      sendSmtpEmailFn: async (_config, message) => {
        sentPayloads.push({ to: message.to, subject: message.subject, text: message.text });
        return {
          messageId: `<msg-${sentPayloads.length}@example.com>`,
          acceptedAt: "2026-12-16T18:00:00.000Z",
          serverResponse: "250 OK",
        };
      },
      fetchImapRepliesFn: async (_config, query) => [
        {
          seq: 101,
          messageId: "<reply-tier-b-1@example.com>",
          from: query.brokerDomain ? `privacy@${query.brokerDomain}` : "privacy@example.com",
          to: query.replyAlias ?? "relay@example.com",
          subject: `Re: Data Deletion [${query.referenceId}]`,
          date: "2026-12-16T18:05:00.000Z",
          text: `We have completed your request [${query.referenceId}] and permanently deleted your record from our database.`,
        },
      ],
    });
    const cookie = await unlockApp(app);

    // 1. Add custom broker
    const createRes = await app.request("/api/brokers/custom", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Custom Data Hub",
        website: "https://custom-hub.example.com",
        complianceEmail: "privacy@custom-hub.example.com",
        notes: "Added manually",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { broker: { id: string } }).broker;
    expect(created.id).toMatch(/^custom-[0-9a-f]{16}$/);
    expect(created.id).not.toContain("data-hub");

    // Invalid URL rejected with 400
    const badCustom = await app.request("/api/brokers/custom", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Bad Broker",
        website: "javascript:alert(1)",
      }),
    });
    expect(badCustom.status).toBe(400);

    // Edit custom broker
    const patchRes = await app.request(`/api/brokers/custom/${created.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ notes: "Verified compliance address" }),
    });
    expect(patchRes.status).toBe(200);

    // 2. Find an emailable non-Tier-A-covered Tier B broker
    const emailableTierBRes = await app.request(
      "/api/brokers/directory?tier=tier_b&emailable=1&hideSkipped=1&limit=1",
      { headers: { cookie } },
    );
    const emailableTierB = (
      (await emailableTierBRes.json()) as {
        items: Array<{ brokerId: string; complianceEmail: string }>;
      }
    ).items[0]!;
    expect(emailableTierB.brokerId).toMatch(/^cppa-/);

    // 3. AC-6: Fail-closed when acknowledgeNonPublicBroker is missing/false
    const blockedDraft = await app.request(
      `/api/people/${PERSON_ID}/brokers/${emailableTierB.brokerId}/email-draft`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "initial" }),
      },
    );
    expect(blockedDraft.status).toBe(400);

    // Tier A STILL requires candidateId (match-gating preserved)
    const blockedTierA = await app.request(
      `/api/people/${PERSON_ID}/brokers/spokeo/email-draft`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "initial", acknowledgeNonPublicBroker: true }),
      },
    );
    expect(blockedTierA.status).toBe(400);

    // 4. Draft + Send for Tier B with explicit acknowledgement
    const tierBDraftRes = await app.request(
      `/api/people/${PERSON_ID}/brokers/${emailableTierB.brokerId}/email-draft`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "initial", acknowledgeNonPublicBroker: true }),
      },
    );
    expect(tierBDraftRes.status).toBe(200);
    const tierBDraft = (await tierBDraftRes.json()) as {
      draft: { body: string; to: string };
      broker: { tier: string };
    };
    expect(tierBDraft.broker.tier).toBe("tier_b");
    expect(tierBDraft.draft.body).toContain("Austin, TX");
    expect(tierBDraft.draft.body).not.toContain("900 Synthetic Lane");
    expect(tierBDraft.draft.body).not.toContain("1986-09-12");

    // 5. AC-7: Exclude broker -> email-send MUST fail closed with 409
    const excludeRes = await app.request(
      `/api/brokers/exclusions/${emailableTierB.brokerId}`,
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ reason: "Asks for driver license" }),
      },
    );
    expect(excludeRes.status).toBe(200);

    const blockedExcludedSend = await app.request(
      `/api/people/${PERSON_ID}/brokers/${emailableTierB.brokerId}/email-send`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "initial", acknowledgeNonPublicBroker: true }),
      },
    );
    expect(blockedExcludedSend.status).toBe(409);

    // Restore broker -> send + IMAP sync succeed!
    const restoreRes = await app.request(
      `/api/brokers/exclusions/${emailableTierB.brokerId}`,
      { method: "DELETE", headers: { cookie } },
    );
    expect(restoreRes.status).toBe(200);

    const previewLetter = async (brokerId: string) => {
      const res = await app.request(`/api/people/${PERSON_ID}/brokers/${brokerId}/email-draft`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "initial", acknowledgeNonPublicBroker: true }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { previewId: string }).previewId;
    };
    const sendRes = await app.request(
      `/api/people/${PERSON_ID}/brokers/${emailableTierB.brokerId}/email-send`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "initial",
          acknowledgeNonPublicBroker: true,
          previewId: await previewLetter(emailableTierB.brokerId),
        }),
      },
    );
    expect(sendRes.status).toBe(200);
    expect(sentPayloads).toHaveLength(1);

    const syncRes = await app.request(
      `/api/people/${PERSON_ID}/brokers/${emailableTierB.brokerId}/email-sync`,
      { method: "POST", headers: { cookie } },
    );
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as {
      newRepliesCount: number;
      emailRequest: { state: string };
    };
    expect(syncJson.newRepliesCount).toBe(1);
    expect(syncJson.emailRequest.state).toBe("done_claimed");

    // 6. Send for Custom broker too, then verify .runs.jsonl has zero PII and logs tiers
    const sendCustomRes = await app.request(
      `/api/people/${PERSON_ID}/brokers/${created.id}/email-send`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "initial",
          acknowledgeNonPublicBroker: true,
          previewId: await previewLetter(created.id),
        }),
      },
    );
    expect(sendCustomRes.status).toBe(200);

    const logText = readFileSync(`${storePath}.runs.jsonl`, "utf8");
    expect(logText).toContain('"tier":"tier_b"');
    expect(logText).toContain('"tier":"custom"');
    expect(logText).not.toContain("Morgan");
    expect(logText).not.toContain("900 Synthetic Lane");

    // Delete custom broker
    const delRes = await app.request(`/api/brokers/custom/${created.id}`, {
      method: "DELETE",
      headers: { cookie },
    });
    expect(delRes.status).toBe(200);

    // 7. Import local CPPA CSV override & reset back to bundled
    const importRes = await app.request("/api/brokers/import-cppa", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ csvText: MINIMAL_CSV, lastModified: "2026-12-16" }),
    });
    expect(importRes.status).toBe(200);
    const imported = (await importRes.json()) as {
      imported: { recordCount: number; emailableCount: number };
    };
    expect(imported.imported.recordCount).toBe(1);
    expect(imported.imported.emailableCount).toBe(1);

    const afterImport = await app.request("/api/brokers/directory?tier=tier_b", {
      headers: { cookie },
    });
    const afterImportJson = (await afterImport.json()) as {
      catalogMeta: { isLocalOverride: boolean };
      facets: { tierB: number };
    };
    expect(afterImportJson.catalogMeta.isLocalOverride).toBe(true);
    expect(afterImportJson.facets.tierB).toBe(1);

    const resetRes = await app.request("/api/brokers/import-cppa", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ reset: true }),
    });
    expect(resetRes.status).toBe(200);
    const resetJson = (await resetRes.json()) as { recordCount: number };
    expect(resetJson.recordCount).toBe(749);

    // 8. AC-7: Excluded Tier A broker rejected with 409 when explicitly targeted in /runs or /email-draft
    const exclTierARes = await app.request("/api/brokers/exclusions/spokeo", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ reason: "Paused temporarily" }),
    });
    expect(exclTierARes.status).toBe(200);

    const blockedRun = await app.request(`/api/people/${PERSON_ID}/runs`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ brokerIds: ["spokeo"], mode: "search-only" }),
    });
    expect(blockedRun.status).toBe(409);

    const blockedExcludedDraft = await app.request(
      `/api/people/${PERSON_ID}/brokers/spokeo/email-draft`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "initial", matchScore: 0.92 }),
      },
    );
    expect(blockedExcludedDraft.status).toBe(409);

    await app.request("/api/brokers/exclusions/spokeo", {
      method: "DELETE",
      headers: { cookie },
    });

    // 9. Adversarial review regression (HIGH #1): Tier B alias covered by Tier A (cppa-1366 -> advancedbackgroundchecks)
    // MUST return 409 Conflict on both email-draft and email-send so it cannot bypass Tier A >= 60% match gating.
    const tierACoveredDraft = await app.request(
      `/api/people/${PERSON_ID}/brokers/cppa-1366/email-draft`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "initial", acknowledgeNonPublicBroker: true }),
      },
    );
    expect(tierACoveredDraft.status).toBe(409);

    const tierACoveredSend = await app.request(
      `/api/people/${PERSON_ID}/brokers/cppa-1366/email-send`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "initial", acknowledgeNonPublicBroker: true }),
      },
    );
    expect(tierACoveredSend.status).toBe(409);

    // 10. Adversarial review regression (MEDIUM #3 & #4): non-public follow-up requires acknowledgement,
    // and mismatched expectedComplianceEmail fails closed with 409.
    const unackedFollowUp = await app.request(
      `/api/people/${PERSON_ID}/brokers/${emailableTierB.brokerId}/email-draft`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "overdue_reminder" }),
      },
    );
    expect(unackedFollowUp.status).toBe(400);
    const unackedFollowUpJson = (await unackedFollowUp.json()) as { error: string };
    expect(unackedFollowUpJson.error.toLowerCase()).toContain("non-public");

    const staleRecipientSend = await app.request(
      `/api/people/${PERSON_ID}/brokers/${emailableTierB.brokerId}/email-send`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "overdue_reminder",
          acknowledgeNonPublicBroker: true,
          expectedComplianceEmail: "old-address@different.example.com",
        }),
      },
    );
    expect(staleRecipientSend.status).toBe(409);
  }, 20_000);

  it("AC-9: serves directory.js with zero innerHTML, vault-lock scrub hook, and Directory UI contract", async () => {
    const app = buildServer();

    const dirJsRes = await app.request("/directory.js");
    expect(dirJsRes.status).toBe(200);
    expect(dirJsRes.headers.get("content-type")).toMatch(/javascript/);
    const dirJs = await dirJsRes.text();
    expect(dirJs).not.toContain(".innerHTML");
    expect(dirJs).toContain("clearAndReset");
    expect(dirJs).toContain("expectedComplianceEmail");

    const appJsRes = await app.request("/app.js");
    expect(appJsRes.status).toBe(200);
    const appJs = await appJsRes.text();
    expect(appJs).toContain("directoryController.clearAndReset()");

    const htmlRes = await app.request("/");
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('id="directory-screen"');
    expect(html).toContain('id="nav-directory"');
    expect(html).toContain("https://consumer.drop.privacy.ca.gov/");
    expect(html).toContain('id="custom-broker-modal-backdrop"');
    expect(html).toContain('id="registry-email-modal-backdrop"');
    expect(html).toContain('id="import-cppa-modal-backdrop"');
    expect(html).not.toContain("11 brokers registered");
  });
});
