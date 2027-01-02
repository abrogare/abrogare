import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SYNC_FILENAME,
  EncryptedProofStore,
  FolderSyncTransport,
  HouseholdSchema,
  LocalEncryptedFileStore,
  S3SyncTransport,
  SyncEngine,
  type Household,
  type SyncSettings,
} from "@abrogare/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "./server.js";
import { withCookieJar } from "./test-cookie-jar.js";

const PASS = ["synthetic", "vault", "passphrase"].join("-");
const SYNC_PASS = ["synthetic", "sync", "passphrase"].join("-");
const JORDAN = "00000000-0000-4000-8000-0000000000a1";
const TAYLOR = "00000000-0000-4000-8000-0000000000a2";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const person = (id: string, firstName: string) => ({ id, firstName, lastName: "Synthetic" });
const dismissedCandidates = ["first", "second"].map((candidateId) => ({
  brokerId: "spokeo",
  candidateId,
  observedRelatives: [],
  dismissedAt: "2026-12-01T12:00:00.000Z",
}));
const names = (household: Household) => household.people.map((entry) => entry.firstName).sort();

describe("routes save onto the newest version of the vault", () => {
  const readVault = LocalEncryptedFileStore.prototype.load;
  const previousStorePath = process.env.ABROGARE_WEB_STORE_PATH;
  let dir: string;
  let vault: LocalEncryptedFileStore;
  let app: ReturnType<typeof buildServer>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "abrogare-store-update-"));
    const storePath = join(dir, "household.enc.json");
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    vault = new LocalEncryptedFileStore(storePath, PASS);
    const verification = { state: "verified_gone", verifiedAt: "2026-12-01T12:00:00.000Z" };
    const entry = { lastRunAt: "2026-12-01T12:00:00.000Z", lastStatus: "no_match_found", verification };
    await vault.save(
      HouseholdSchema.parse({
        people: [{ ...person(JORDAN, "Jordan"), brokerRunHistory: { spokeo: entry }, dismissedCandidates }],
        settings: { sync: { backend: "folder", folderPath: join(dir, "share") } },
      }),
    );
    app = withCookieJar(buildServer({ tlsEnabled: false }));
    expect((await post("/api/unlock", { passphrase: PASS })).status).toBe(200);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (previousStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = previousStorePath;
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (path: string, body: unknown) =>
    app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  /** Runs `meanwhile` right after the route has read the vault for the first time. */
  function afterNextRead(meanwhile: () => Promise<unknown>) {
    vi.spyOn(LocalEncryptedFileStore.prototype, "load").mockImplementationOnce(async function (
      this: LocalEncryptedFileStore,
    ) {
      const household = await readVault.call(this);
      await meanwhile();
      return household;
    });
  }

  /** Another process, such as the command line, adds a person. */
  async function addTaylorElsewhere() {
    const household = await readVault.call(vault);
    await vault.save(HouseholdSchema.parse({ ...household, people: [...household.people, person(TAYLOR, "Taylor")] }));
  }

  it("a backup keeps a person who was added while it was being made", async () => {
    afterNextRead(addTaylorElsewhere);
    expect((await post("/api/backup/export", { passphrase: PASS })).status).toBe(200);
    const saved = await vault.load();
    expect(names(saved)).toEqual(["Jordan", "Taylor"]);
    expect(saved.lastBackupAt).toBeTruthy();
  });

  it.each(["push", "pull"])("a sync %s keeps a person who was added during the transfer", async (direction) => {
    const otherDevice = new SyncEngine(new FolderSyncTransport({ folderPath: join(dir, "share") }), { deviceId: "other" });
    const remote = HouseholdSchema.parse({ people: [person("00000000-0000-4000-8000-0000000000a3", "Robin")] });
    await otherDevice.push({ household: remote, passphrase: SYNC_PASS, expectedRemoteRevision: 0 });

    afterNextRead(addTaylorElsewhere);
    const res = await post(`/api/sync/${direction}`, { syncPassphrase: SYNC_PASS, mergeOnConflict: true });
    expect(res.status).toBe(200);
    const saved = await vault.load();
    expect(names(saved)).toEqual(["Jordan", "Robin", "Taylor"]);
    expect(saved.people.find((entry) => entry.id === JORDAN)!.dismissedCandidates).toEqual(dismissedCandidates);
    expect(saved.settings?.sync).toMatchObject({ backend: "folder", lastSyncedRevision: direction === "push" ? 2 : 1 });
  });

  it("a screenshot can be opened with the saved key, and keeps a person who was added while it was stored", async () => {
    const saveProof = EncryptedProofStore.prototype.saveProof;
    let keyBeforeFile: string | undefined;
    vi.spyOn(EncryptedProofStore.prototype, "saveProof").mockImplementationOnce(async function (
      this: EncryptedProofStore,
      input,
    ) {
      keyBeforeFile = (await vault.load()).proofKey;
      await addTaylorElsewhere();
      return saveProof.call(this, input);
    });
    const path = `/api/people/${JORDAN}/brokers/spokeo/proofs`;
    const res = await post(path, {
      kind: "after_verified_gone",
      mimeType: "image/png",
      payloadBase64: PNG.toString("base64"),
    });
    expect(res.status).toBe(201);
    const { metadata } = (await res.json()) as { metadata: { sha256: string } };
    const saved = await vault.load();
    expect(keyBeforeFile).toBeTruthy();
    expect(saved.proofKey).toBe(keyBeforeFile);
    expect(names(saved)).toEqual(["Jordan", "Taylor"]);
    expect(saved.people[0]!.brokerRunHistory.spokeo!.verification!.proofSha256).toBe(metadata.sha256);
    const opened = await app.request(`${path}/after_verified_gone`);
    expect(Buffer.from(await opened.arrayBuffer())).toEqual(PNG);
  });

  async function saveSyncSettings(sync: SyncSettings) {
    const household = await readVault.call(vault);
    await vault.save({ ...household, settings: { ...household.settings, sync } });
  }

  /** An S3 server that keeps one snapshot for each account. No test may contact a real one. */
  function mockS3() {
    const snapshots = new Map<string, string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const account = /Credential=([^/]+)/.exec(new Headers(init?.headers).get("authorization") ?? "")![1]!;
      if (init?.method === "PUT") {
        snapshots.set(account, String(init.body));
        return new Response(null, { status: 200 });
      }
      const snapshot = snapshots.get(account);
      return snapshot ? new Response(snapshot) : new Response(null, { status: 404 });
    });
  }

  const folder = (name: string) => ({
    settings: { backend: "folder" as const, folderPath: join(dir, name) },
    transport: new FolderSyncTransport({ folderPath: join(dir, name) }),
  });
  const s3Account = (name: string) => {
    const [endpoint, bucket, secret] = ["https://s3.example.com", "vaults", ["synthetic", "s3", "secret"].join("-")];
    return {
      settings: {
        backend: "s3" as const,
        s3Endpoint: endpoint,
        s3Bucket: bucket,
        s3AccessKeyId: name,
        s3SecretAccessKey: secret,
      },
      transport: new S3SyncTransport({ endpointUrl: endpoint, bucket, accessKeyId: name, secretAccessKey: secret }),
    };
  };

  it.each([
    ["push", "folder", folder],
    ["pull", "folder", folder],
    ["push", "S3 account", s3Account],
    ["pull", "S3 account", s3Account],
  ])("a sync %s keeps its revision away from another %s that was chosen meanwhile", async (direction, _kind, place) => {
    mockS3();
    const robin = HouseholdSchema.parse({ people: [person("00000000-0000-4000-8000-0000000000a3", "Robin")] });
    const [before, after] = [place("before"), place("after")];
    for (const { transport } of [before, after]) {
      const device = new SyncEngine(transport, { deviceId: "other" });
      await device.push({ household: robin, passphrase: SYNC_PASS, expectedRemoteRevision: 0 });
    }
    await saveSyncSettings(before.settings);

    afterNextRead(() => saveSyncSettings(after.settings));
    const res = await post(`/api/sync/${direction}`, { syncPassphrase: SYNC_PASS, mergeOnConflict: true });
    expect(res.status).toBe(400);
    const saved = await vault.load();
    expect(names(saved)).toEqual(["Jordan"]);
    expect(saved.settings?.sync).toEqual(after.settings);

    expect((await post("/api/sync/push", { syncPassphrase: SYNC_PASS })).status).toBe(409);
    const kept = await new SyncEngine(after.transport, { deviceId: "other" }).pull({ passphrase: SYNC_PASS });
    expect(names(kept.household!)).toEqual(["Robin"]);
  });

  it.each(["push", "pull"])("a sync %s finishes if settings that it does not use are changed meanwhile", async (direction) => {
    const { settings, transport } = folder("share");
    const robin = HouseholdSchema.parse({ people: [person("00000000-0000-4000-8000-0000000000a3", "Robin")] });
    const device = new SyncEngine(transport, { deviceId: "other" });
    await device.push({ household: robin, passphrase: SYNC_PASS, expectedRemoteRevision: 0 });

    const changed = { ...settings, fileName: DEFAULT_SYNC_FILENAME, webdavUrl: "https://dav.example.com/vault.json" };
    afterNextRead(() => saveSyncSettings(changed));
    const res = await post(`/api/sync/${direction}`, { syncPassphrase: SYNC_PASS, mergeOnConflict: true });
    expect(res.status).toBe(200);
    const saved = await vault.load();
    expect(names(saved)).toEqual(["Jordan", "Robin"]);
    expect(saved.settings?.sync).toMatchObject({ ...changed, lastSyncedRevision: direction === "push" ? 2 : 1 });
  });

  it("a backup can replace a vault that cannot be read", async () => {
    const backup = await (await post("/api/backup/export", { passphrase: PASS })).text();
    writeFileSync(join(dir, "household.enc.json"), "damaged");
    expect((await post("/api/backup/restore", { backup, passphrase: PASS })).status).toBe(200);
    expect(names(await vault.load())).toEqual(["Jordan"]);
  });

  it.each([
    ["has no key", undefined, 201],
    ["has another key", Buffer.alloc(32, 7).toString("base64"), 409],
  ])("a screenshot is only reported as saved if it can be opened, also if the vault now %s", async (_name, proofKey, status) => {
    const saveProof = EncryptedProofStore.prototype.saveProof;
    vi.spyOn(EncryptedProofStore.prototype, "saveProof").mockImplementationOnce(async function (
      this: EncryptedProofStore,
      input,
    ) {
      await vault.save({ ...(await vault.load()), proofKey });
      return saveProof.call(this, input);
    });
    const path = `/api/people/${JORDAN}/brokers/spokeo/proofs`;
    const body = { kind: "after_verified_gone", mimeType: "image/png", payloadBase64: PNG.toString("base64") };
    expect((await post(path, body)).status).toBe(status);
    if (status === 409) {
      const saved = await vault.load();
      expect(saved.proofKey).toBe(proofKey);
      expect(saved.people[0]!.brokerRunHistory.spokeo!.verification!.proofSha256).toBeUndefined();
      expect((await post(path, body)).status).toBe(201);
    }
    const opened = await app.request(`${path}/after_verified_gone`);
    expect(Buffer.from(await opened.arrayBuffer())).toEqual(PNG);
  });

  it("a screenshot is not reported as saved if its person was removed meanwhile", async () => {
    const saveProof = EncryptedProofStore.prototype.saveProof;
    vi.spyOn(EncryptedProofStore.prototype, "saveProof").mockImplementationOnce(async function (
      this: EncryptedProofStore,
      input,
    ) {
      await vault.save({ ...(await vault.load()), people: [] });
      return saveProof.call(this, input);
    });
    const path = `/api/people/${JORDAN}/brokers/spokeo/proofs`;
    const body = { kind: "after_verified_gone", mimeType: "image/png", payloadBase64: PNG.toString("base64") };
    expect((await post(path, body)).status).toBe(404);
    expect((await vault.load()).people).toEqual([]);
  });

  it("a screenshot for an invalid broker ID does not change the vault", async () => {
    const before = await vault.load();
    const body = { kind: "after_verified_gone", mimeType: "image/png", payloadBase64: PNG.toString("base64") };
    expect((await post(`/api/people/${JORDAN}/brokers/Not_Valid/proofs`, body)).status).toBe(400);
    expect(await vault.load()).toEqual(before);
  });

  it("a screenshot is not stored if the vault is locked while its key is being saved", async () => {
    const save = LocalEncryptedFileStore.prototype.save;
    const saveProof = vi.spyOn(EncryptedProofStore.prototype, "saveProof");
    vi.spyOn(LocalEncryptedFileStore.prototype, "save").mockImplementationOnce(async function (
      this: LocalEncryptedFileStore,
      ...args
    ) {
      await save.apply(this, args);
      await post("/api/lock", {});
    });
    const res = await post(`/api/people/${JORDAN}/brokers/spokeo/proofs`, {
      kind: "after_verified_gone",
      mimeType: "image/png",
      payloadBase64: PNG.toString("base64"),
    });
    expect(res.status).toBe(423);
    expect(saveProof).not.toHaveBeenCalled();
  });

  it("a vault that is locked while it is being read is not changed", async () => {
    const before = await vault.load();
    afterNextRead(() => post("/api/lock", {}));
    const res = await post("/api/people", { firstName: "Taylor", lastName: "Synthetic" });
    expect(res.status).toBe(500);
    expect(await vault.load()).toEqual(before);
  });
});
