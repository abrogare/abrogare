import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HouseholdSchema, type Household, type SyncSettings } from "../people/types.js";
import {
  FolderSyncTransport,
  S3SyncTransport,
  SyncEngine,
  WebDavSyncTransport,
  computeAwsSigV4Headers,
  mergeHouseholds,
  openSyncEnvelope,
  sealSyncEnvelope,
  serializeVerifiedEncryptedSyncEnvelope,
  signCatalogManifest,
  syncDestination,
  verifySignedCatalogManifest,
} from "./index.js";

const SYNC_PASS = "spec017-zero-knowledge-sync-passphrase-2026!!";
const PERSON_A_ID = "00000000-0000-4000-8000-00000000017a";
const PERSON_B_ID = "00000000-0000-4000-8000-00000000017b";

function sampleHouseholdA(): Household {
  return HouseholdSchema.parse({
    people: [
      {
        id: PERSON_A_ID,
        firstName: "Avery",
        lastName: "Synthetic",
        addresses: [{ street: "100 Main St", city: "Austin", state: "TX", zip: "78701", country: "US" }],
        emails: ["avery@example.com"],
        brokerRunHistory: {
          spokeo: {
            lastRunAt: "2026-12-10T10:00:00.000Z",
            lastStatus: "submitted",
          },
        },
      },
    ],
    customBrokers: [
      {
        id: "custom-alpha-broker",
        name: "Alpha Custom Broker",
        complianceEmail: "privacy@example.com",
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
    ],
    excludedBrokers: [
      {
        brokerId: "mylife",
        reason: "No listing",
        excludedAt: "2026-12-11T00:00:00.000Z",
      },
    ],
  });
}

function sampleHouseholdB(): Household {
  return HouseholdSchema.parse({
    people: [
      {
        id: PERSON_A_ID,
        firstName: "Avery",
        lastName: "Synthetic",
        formerNames: ["Avery Oldname"],
        addresses: [{ street: "100 Main St", city: "Austin", state: "TX", zip: "78701", country: "US" }],
        emails: ["avery@example.com"],
        brokerRunHistory: {
          spokeo: {
            lastRunAt: "2026-12-18T12:00:00.000Z",
            lastStatus: "verified_gone",
          },
          whitepages: {
            lastRunAt: "2026-12-17T08:00:00.000Z",
            lastStatus: "submitted",
          },
        },
      },
      {
        id: PERSON_B_ID,
        firstName: "Jordan",
        lastName: "Synthetic",
        addresses: [{ street: "200 Oak Ave", city: "Denver", state: "CO", zip: "80202", country: "US" }],
        emails: ["jordan@example.com"],
      },
    ],
    excludedBrokers: [
      {
        brokerId: "radaris",
        reason: "Handled manually",
        excludedAt: "2026-12-17T00:00:00.000Z",
      },
    ],
  });
}

describe("Spec 017: Zero-Knowledge E2EE Sync & Ed25519 Signed Catalog Manifest", () => {
  let tmpDir = "";

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "abrogare-sync-test-"));
  });

  afterAll(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("AC-1: seals & opens zero-knowledge AES-256-GCM envelopes with AAD binding, zero plaintext PII, and tamper rejection", async () => {
    const household = sampleHouseholdA();
    const sealed = await sealSyncEnvelope({
      household,
      passphrase: SYNC_PASS,
      deviceId: "11111111-1111-4111-8111-111111111111",
      revision: 3,
      parentRevision: 2,
    });

    const rawJson = JSON.stringify(sealed);
    expect(sealed.format).toBe("abrogare-sync-v1");
    expect(sealed.kdf.N).toBe(32768);
    expect(rawJson).not.toContain("Avery");
    expect(rawJson).not.toContain("Synthetic");
    expect(rawJson).not.toContain("Austin");
    expect(rawJson).not.toContain("avery@example.com");
    expect(rawJson).not.toContain("spokeo");

    const opened = await openSyncEnvelope(sealed, SYNC_PASS);
    expect(opened.people[0]?.firstName).toBe("Avery");
    expect(opened.customBrokers?.[0]?.id).toBe("custom-alpha-broker");

    // Wrong passphrase fails closed
    await expect(openSyncEnvelope(sealed, "wrong-passphrase-123")).rejects.toThrow();

    // Tampered revision header (AAD) fails closed even without changing ciphertext
    const tamperedHeader = { ...sealed, revision: 99 };
    await expect(openSyncEnvelope(tamperedHeader, SYNC_PASS)).rejects.toThrow();

    // Tampered ciphertext fails closed
    const tamperedBody = {
      ...sealed,
      envelope: {
        ...sealed.envelope,
        ciphertext: `${sealed.envelope.ciphertext.slice(0, -4)}AAAA`,
      },
    };
    await expect(openSyncEnvelope(tamperedBody, SYNC_PASS)).rejects.toThrow();
  });

  it("AC-2: detects concurrent push conflicts and deterministically merges divergent households without data loss", async () => {
    const local = sampleHouseholdA();
    const remote = sampleHouseholdB();
    const merged = mergeHouseholds(local, remote);

    expect(merged.people.map((p) => p.id).sort()).toEqual([PERSON_A_ID, PERSON_B_ID]);
    const mergedA = merged.people.find((p) => p.id === PERSON_A_ID)!;
    expect(mergedA.brokerRunHistory.spokeo?.lastStatus).toBe("verified_gone");
    expect(mergedA.brokerRunHistory.whitepages?.lastStatus).toBe("submitted");
    expect(mergedA.formerNames).toContain("Avery Oldname");
    expect(merged.customBrokers?.some((b) => b.id === "custom-alpha-broker")).toBe(true);
    expect((merged.excludedBrokers ?? []).map((e) => e.brokerId).sort()).toEqual(["mylife", "radaris"]);

    const syncDir = join(tmpDir, "conflict-folder");
    const transport = new FolderSyncTransport({ folderPath: syncDir });
    const device1 = new SyncEngine(transport, { deviceId: "dev-1" });
    const device2 = new SyncEngine(transport, { deviceId: "dev-2" });

    const push1 = await device1.push({ household: local, passphrase: SYNC_PASS, expectedRemoteRevision: 0 });
    expect(push1.status).toBe("pushed");
    expect(push1.revision).toBe(1);

    // Device 2 still expects revision 0 -> reports conflict instead of clobbering
    const conflictPush = await device2.push({
      household: remote,
      passphrase: SYNC_PASS,
      expectedRemoteRevision: 0,
    });
    expect(conflictPush.status).toBe("conflict");
    expect(conflictPush.remoteRevision).toBe(1);

    // Pull & merge resolves cleanly
    const mergedPull = await device2.pull({ localHousehold: remote, passphrase: SYNC_PASS });
    expect(mergedPull.status).toBe("merged");
    expect(mergedPull.remoteRevision).toBe(1);
    expect(mergedPull.household?.customBrokers?.some((b) => b.id === "custom-alpha-broker")).toBe(true);
    expect(mergedPull.household?.people.length).toBe(2);
  });

  it("AC-2: keeps every dismissed record that has no link, also if the result is merged again", () => {
    const local = sampleHouseholdA();
    const dismissed = { brokerId: "examplebroker", observedName: "Avery Synthetic", observedRelatives: [] };
    local.people[0]!.dismissedCandidates = [
      { ...dismissed, candidateId: "first", dismissedAt: "2026-12-17T00:00:00.000Z" },
      { ...dismissed, candidateId: "First", dismissedAt: "2026-12-17T00:00:00.000Z" },
      { ...dismissed, candidateId: "second", dismissedAt: "2026-12-18T00:00:00.000Z" },
      // The ID of one record can be the link of another one.
      { ...dismissed, candidateId: "https://broker.example/1", dismissedAt: "2026-12-18T00:00:00.000Z" },
      {
        ...dismissed,
        candidateId: "third",
        profileUrl: "https://broker.example/1",
        dismissedAt: "2026-12-18T00:00:00.000Z",
      },
    ];
    const withoutPerson = HouseholdSchema.parse({ people: [] });

    for (const remote of [withoutPerson, sampleHouseholdB()]) {
      const once = mergeHouseholds(local, remote);
      const twice = mergeHouseholds(local, once);
      for (const merged of [once, twice]) {
        const person = merged.people.find((entry) => entry.id === PERSON_A_ID)!;
        expect(person.dismissedCandidates).toEqual(local.people[0]!.dismissedCandidates);
      }
    }
  });

  it("AC-3: FolderSyncTransport writes atomically with zero plaintext on disk and rejects path traversal filenames", async () => {
    expect(
      () => new FolderSyncTransport({ folderPath: join(tmpDir, "safe"), fileName: "../escape.json" }),
    ).toThrow(/invalid/i);

    const folderPath = join(tmpDir, "atomic-folder");
    const transport = new FolderSyncTransport({ folderPath });
    const testResult = await transport.testConnection();
    expect(testResult.ok).toBe(true);

    const engine = new SyncEngine(transport, { deviceId: "dev-folder" });
    const res = await engine.push({
      household: sampleHouseholdA(),
      passphrase: SYNC_PASS,
      expectedRemoteRevision: 0,
    });
    expect(res.status).toBe("pushed");

    const diskPath = join(folderPath, "abrogare-vault.sync.enc.json");
    expect(existsSync(diskPath)).toBe(true);
    const onDiskText = readFileSync(diskPath, "utf8");
    expect(onDiskText).not.toContain("Avery");
    expect(onDiskText).toContain("abrogare-sync-v1");
  });

  it("AC-4: WebDAV & S3 SigV4 transports reject insecure/credentialed URLs and round-trip encrypted blobs against real local HTTP servers", async () => {
    expect(
      () => new WebDavSyncTransport({ endpointUrl: "http://cloud.example.com/remote.php/dav/files/u/vault.json" }),
    ).toThrow(/https/i);
    expect(
      () => new WebDavSyncTransport({ endpointUrl: "https://user:secret@cloud.example.com/vault.json" }),
    ).toThrow(/credentials/i);
    expect(
      () =>
        new S3SyncTransport({
          endpointUrl: "http://s3.example.com",
          bucket: "vaults",
          region: "us-east-1",
          accessKeyId: "SYNTHETIC_TEST_ACCESS_KEY",
          secretAccessKey: "synthetic-test-signing-key",
        }),
    ).toThrow(/https/i);

    const sigHeaders = computeAwsSigV4Headers({
      method: "PUT",
      url: new URL("https://s3.us-east-1.amazonaws.com/my-bucket/abrogare-vault.sync.enc.json"),
      region: "us-east-1",
      service: "s3",
      accessKeyId: "SYNTHETIC_TEST_ACCESS_KEY",
      secretAccessKey: "synthetic-test-signing-key",
      body: Buffer.from('{"ok":true}', "utf8"),
      now: new Date("2026-12-18T12:00:00.000Z"),
    });
    expect(sigHeaders.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=SYNTHETIC_TEST_ACCESS_KEY\/20261218\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(sigHeaders["x-amz-content-sha256"]).toBe(
      createHash("sha256").update('{"ok":true}').digest("hex"),
    );

    const store = new Map<string, { body: string; etag: string }>();
    let sawBasicAuth = false;
    let sawSigV4 = false;

    const server = http.createServer((req, res) => {
      const path = req.url ?? "/";
      const auth = req.headers.authorization ?? "";
      if (path.startsWith("/dav/")) {
        if (auth.startsWith("Basic ")) sawBasicAuth = true;
      } else if (path.startsWith("/s3-bucket/")) {
        if (auth.startsWith("AWS4-HMAC-SHA256 ") && typeof req.headers["x-amz-content-sha256"] === "string") {
          sawSigV4 = true;
        }
      }

      if (req.method === "GET") {
        const item = store.get(path);
        if (!item) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json", ETag: item.etag });
        res.end(item.body);
        return;
      }
      if (req.method === "HEAD") {
        const item = store.get(path);
        res.writeHead(item ? 200 : 404);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
          store.set(path, { body, etag });
          res.writeHead(200, { ETag: etag });
          res.end();
        });
        return;
      }
      res.writeHead(405);
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const dav = new WebDavSyncTransport({
        endpointUrl: `http://127.0.0.1:${port}/dav/abrogare-vault.sync.enc.json`,
        username: "sync-user",
        password: ["test", "dav", "pass"].join("-"),
        allowInsecureLoopbackForTests: true,
      });
      const davEngine = new SyncEngine(dav, { deviceId: "dev-dav" });
      const davPush = await davEngine.push({
        household: sampleHouseholdA(),
        passphrase: SYNC_PASS,
        expectedRemoteRevision: 0,
      });
      expect(davPush.status).toBe("pushed");
      expect(sawBasicAuth).toBe(true);
      const davPull = await davEngine.pull({ passphrase: SYNC_PASS });
      expect(davPull.status).toBe("pulled");
      expect(davPull.household?.people[0]?.firstName).toBe("Avery");

      const s3 = new S3SyncTransport({
        endpointUrl: `http://127.0.0.1:${port}`,
        bucket: "s3-bucket",
        region: "auto",
        objectKey: "abrogare-vault.sync.enc.json",
        accessKeyId: "R2KEYEXAMPLE",
        secretAccessKey: "r2-secret-example-value",
        allowInsecureLoopbackForTests: true,
      });
      const s3Engine = new SyncEngine(s3, { deviceId: "dev-s3" });
      const s3Push = await s3Engine.push({
        household: sampleHouseholdB(),
        passphrase: SYNC_PASS,
        expectedRemoteRevision: 0,
      });
      expect(s3Push.status).toBe("pushed");
      expect(sawSigV4).toBe(true);
      const s3Pull = await s3Engine.pull({ passphrase: SYNC_PASS });
      expect(s3Pull.status).toBe("pulled");
      expect(s3Pull.household?.people.length).toBe(2);

      for (const [, entry] of store) {
        expect(entry.body).not.toContain("Avery");
        expect(entry.body).not.toContain("Jordan");
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("AC-5: Ed25519 signed catalog manifest verifies valid updates and fails closed on tampering, untrusted keys, or version rollback", () => {
    const trusted = generateKeyPairSync("ed25519");
    const rogue = generateKeyPairSync("ed25519");
    const trustedPubPem = trusted.publicKey.export({ type: "spki", format: "pem" }).toString();
    const trustedPrivPem = trusted.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const roguePrivPem = rogue.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const payload = {
      brokers: [
        { id: "spokeo", name: "Spokeo", optOutUrl: "https://www.spokeo.com/optout" },
        { id: "whitepages", name: "Whitepages", optOutUrl: "https://www.whitepages.com/suppression-requests" },
      ],
    };

    const signed = signCatalogManifest({
      version: 2026121801,
      publishedAt: "2026-12-18T16:00:00.000Z",
      minCoreVersion: "0.0.1",
      tierACount: 47,
      tierBCount: 749,
      payload,
      keyId: "abrogare-release-2026",
      privateKeyPem: trustedPrivPem,
    });

    const trustedKeys = { "abrogare-release-2026": trustedPubPem };

    const verified = verifySignedCatalogManifest({
      signedManifest: signed,
      payload,
      trustedPublicKeys: trustedKeys,
      currentVersion: 2026120101,
    });
    expect(verified.valid).toBe(true);
    expect(verified.manifest.version).toBe(2026121801);

    expect(() =>
      verifySignedCatalogManifest({
        signedManifest: signed,
        payload,
        trustedPublicKeys: trustedKeys,
        currentVersion: 2026121901,
      }),
    ).toThrow(/rollback/i);

    expect(() =>
      verifySignedCatalogManifest({
        signedManifest: signed,
        payload: { brokers: [{ id: "evil", name: "Evil", optOutUrl: "https://evil.example" }] },
        trustedPublicKeys: trustedKeys,
        currentVersion: 0,
      }),
    ).toThrow(/digest|sha256/i);

    expect(() =>
      verifySignedCatalogManifest({
        signedManifest: {
          ...signed,
          manifest: { ...signed.manifest, tierACount: 999 },
        },
        payload,
        trustedPublicKeys: trustedKeys,
        currentVersion: 0,
      }),
    ).toThrow(/signature/i);

    const rogueSigned = signCatalogManifest({
      version: 2026121802,
      publishedAt: "2026-12-18T16:00:00.000Z",
      minCoreVersion: "0.0.1",
      tierACount: 47,
      tierBCount: 749,
      payload,
      keyId: "unknown-key",
      privateKeyPem: roguePrivPem,
    });
    expect(() =>
      verifySignedCatalogManifest({
        signedManifest: rogueSigned,
        payload,
        trustedPublicKeys: trustedKeys,
        currentVersion: 0,
      }),
    ).toThrow(/untrusted/i);
  });

  it.each<[string, SyncSettings, SyncSettings, boolean]>([
    ["a slash after the S3 address", { s3Endpoint: "https://s3.example.com" }, { s3Endpoint: "https://s3.example.com/" }, true],
    ["a capital in the S3 host", { s3Endpoint: "https://s3.example.com" }, { s3Endpoint: "https://S3.example.com" }, true],
    ["slashes around the bucket", { s3Bucket: "vault" }, { s3Bucket: "/vault/" }, true],
    ["another path on the S3 server", { s3Endpoint: "https://s3.example.com/a" }, { s3Endpoint: "https://s3.example.com/A" }, false],
    ["another bucket", { s3Bucket: "vault" }, { s3Bucket: "vault2" }, false],
  ])("compares two places as the S3 transport uses them: %s", (_name, before, after, isSame) => {
    const place = (sync: SyncSettings) => syncDestination({ backend: "s3", ...sync });
    expect(place(after) === place(before)).toBe(isSame);
  });

  it("refuses outbound serialization of any non-ciphertext or malformed sync payload", () => {
    expect(() =>
      serializeVerifiedEncryptedSyncEnvelope({
        format: "plaintext-v1",
      } as unknown as Parameters<typeof serializeVerifiedEncryptedSyncEnvelope>[0]),
    ).toThrow(/unsupported envelope format/i);

    expect(() =>
      serializeVerifiedEncryptedSyncEnvelope({
        format: "abrogare-sync-v1",
        deviceId: "device-12345678",
        revision: 1,
        parentRevision: 0,
        updatedAt: "2026-12-18T18:00:00.000Z",
        kdf: { algorithm: "scrypt", N: 32768, r: 8, p: 1, salt: "not base64!!" },
        envelope: { iv: "AAAA", authTag: "BBBB", ciphertext: "plain text household data" },
      }),
    ).toThrow(/AES-256-GCM ciphertext envelope/i);
  });
});
