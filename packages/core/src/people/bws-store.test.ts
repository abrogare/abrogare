import { describe, it, expect, vi, beforeEach } from "vitest";
import { BitwardenSecretsPeopleStore } from "./bws-store.js";
import { HouseholdSchema, type PersonRecord } from "./types.js";

const mockExecFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: mockExecFile }));

describe("BitwardenSecretsPeopleStore", () => {
  const secretId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const personA: PersonRecord = {
    id: "11111111-1111-4111-8111-111111111111",
    firstName: "John",
    lastName: "Smith",
    formerNames: [],
    emails: [],
    phones: [],
    addresses: [],
    brokerRunHistory: {},
    dismissedCandidates: [],
  };

  beforeEach(() => {
    mockExecFile.mockReset();
    delete process.env.BWS_ACCESS_TOKEN;
  });

  it("throws if BWS_ACCESS_TOKEN is not set, without calling bws at all", async () => {
    const store = new BitwardenSecretsPeopleStore(secretId);

    await expect(store.load()).rejects.toThrow(/BWS_ACCESS_TOKEN/);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("loads and parses a household from the bws secret value", async () => {
    process.env.BWS_ACCESS_TOKEN = "test-token";
    const household = { people: [personA], relationships: [] };
    mockExecFile.mockImplementation((_cmd, _args, cb) => {
      cb(null, { stdout: JSON.stringify({ value: JSON.stringify(household) }), stderr: "" });
    });

    const store = new BitwardenSecretsPeopleStore(secretId);
    const loaded = await store.load();

    expect(loaded.people).toEqual([personA]);
  });

  it("returns an empty household if the secret doesn't exist yet (bws exits non-zero, not found)", async () => {
    process.env.BWS_ACCESS_TOKEN = "test-token";
    mockExecFile.mockImplementation((_cmd, _args, cb) => {
      cb(new Error("Secret not found"), { stdout: "", stderr: "not found" });
    });

    const store = new BitwardenSecretsPeopleStore(secretId);
    const loaded = await store.load();

    expect(loaded.people).toEqual([]);
  });

  it("returns an empty household when the BWS secret value is blank/uninitialized", async () => {
    process.env.BWS_ACCESS_TOKEN = "test-token";
    mockExecFile.mockImplementation((_cmd, _args, cb) => {
      cb(null, { stdout: JSON.stringify({ value: "   " }), stderr: "" });
    });

    const store = new BitwardenSecretsPeopleStore(secretId);
    const loaded = await store.load();

    expect(loaded.people).toEqual([]);
  });

  it("fails closed (throws) on transient bws CLI/network/auth errors instead of returning an empty household", async () => {
    process.env.BWS_ACCESS_TOKEN = "test-token";
    mockExecFile.mockImplementation((_cmd, _args, cb) => {
      cb(new Error("Request timed out / 401 Unauthorized"), {
        stdout: "",
        stderr: "Error: 401 Unauthorized",
      });
    });

    const store = new BitwardenSecretsPeopleStore(secretId);
    await expect(store.load()).rejects.toThrow(/Bitwarden Secrets Manager/i);
  });

  it("fails closed (throws) when the BWS secret contains malformed JSON instead of wiping on next save", async () => {
    process.env.BWS_ACCESS_TOKEN = "test-token";
    mockExecFile.mockImplementation((_cmd, _args, cb) => {
      cb(null, { stdout: JSON.stringify({ value: "{corrupt-json" }), stderr: "" });
    });

    const store = new BitwardenSecretsPeopleStore(secretId);
    await expect(store.load()).rejects.toThrow(/Bitwarden Secrets Manager/i);
  });

  it("calls 'bws secret edit' with the serialized household on save", async () => {
    process.env.BWS_ACCESS_TOKEN = "test-token";
    mockExecFile.mockImplementation((_cmd, _args, cb) => {
      cb(null, { stdout: "{}", stderr: "" });
    });

    const store = new BitwardenSecretsPeopleStore(secretId);
    await store.save({ people: [personA], relationships: [] });

    expect(mockExecFile).toHaveBeenCalledWith(
      "bws",
      expect.arrayContaining(["secret", "edit", secretId]),
      expect.any(Function),
    );
  });

  it("rejects saving a household that fails schema validation, without calling bws", async () => {
    process.env.BWS_ACCESS_TOKEN = "test-token";
    const store = new BitwardenSecretsPeopleStore(secretId);

    await expect(
      store.save({
        people: [{ ...personA, id: "not-a-uuid" } as unknown as PersonRecord],
        relationships: [],
      }),
    ).rejects.toThrow();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("update() edits the secret once, and never when nothing changes, the change throws, or the signal is aborted", async () => {
    process.env.BWS_ACCESS_TOKEN = "test-token";
    const household = { people: [personA], relationships: [] };
    mockExecFile.mockImplementation((_cmd, _args, cb) => {
      cb(null, { stdout: JSON.stringify({ value: JSON.stringify(household) }), stderr: "" });
    });
    const edits = () => mockExecFile.mock.calls.filter(([, args]) => args[1] === "edit");
    const store = new BitwardenSecretsPeopleStore(secretId);

    expect((await store.update(() => undefined)).people).toEqual([personA]);
    const failing = store.update(() => {
      throw new Error("synthetic failure");
    });
    await expect(failing).rejects.toThrow("synthetic failure");
    const controller = new AbortController();
    const aborted = store.update(
      (current) => {
        controller.abort();
        return current;
      },
      { signal: controller.signal },
    );
    await expect(aborted).rejects.toThrow(/aborted/);
    expect(edits()).toEqual([]);

    const renamed = { ...personA, firstName: "Zaphod" };
    expect((await store.update((current) => ({ ...current, people: [renamed] }))).people).toEqual([renamed]);
    expect(edits()).toHaveLength(1);
    expect(JSON.parse(edits()[0]![1][4]).people).toEqual([renamed]);
  });

  it("update() replaces a secret that cannot be read only if the caller asks for it", async () => {
    process.env.BWS_ACCESS_TOKEN = "test-token";
    mockExecFile.mockImplementation((_cmd, _args, cb) => {
      cb(null, { stdout: JSON.stringify({ value: "damaged" }), stderr: "" });
    });
    const edits = () => mockExecFile.mock.calls.filter(([, args]) => args[1] === "edit");
    const store = new BitwardenSecretsPeopleStore(secretId);
    const restore = () => HouseholdSchema.parse({ people: [personA] });

    await expect(store.update(restore)).rejects.toThrow();
    expect(edits()).toEqual([]);
    expect((await store.update(restore, { evenIfUnreadable: true })).people).toEqual([personA]);
    expect(edits()).toHaveLength(1);
  });
});
