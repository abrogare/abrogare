import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  ABROGARE_MCP_SETUP_TOOLS,
  ABROGARE_MCP_TIER1_TOOLS,
  LocalEncryptedFileStore,
  type Household,
} from "@abrogare/core";
import { buildServer, start } from "./server.js";
import { parseMcpCliArgs } from "./mcp-cli.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const COMPILED_MCP_CLI = join(__dirname, "..", "dist", "mcp-cli.js");

function sampleHousehold(): Household {
  return {
    people: [
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        firstName: "Aurelia",
        lastName: "Kowalski",
        dateOfBirth: "1984-07-19",
        emails: ["aurelia.kowalski@example.com"],
        phones: ["512-555-0194"],
        addresses: [
          {
            street: "742 Evergreen Terrace",
            city: "Springfield",
            state: "IL",
            zip: "62704",
            country: "US",
          },
        ],
        brokerRunHistory: {
          spokeo: {
            lastRunAt: "2026-01-01T00:00:00.000Z",
            lastStatus: "submitted",
          },
        },
        dismissedCandidates: [],
      },
    ],
    relationships: [],
  };
}

const FORBIDDEN_PII = [
  "Aurelia",
  "Kowalski",
  "aurelia.kowalski@example.com",
  "512-555-0194",
  "742 Evergreen Terrace",
  "Springfield",
  "1984-07-19",
  "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
];

function assertNoPii(text: string): void {
  const lower = text.toLowerCase();
  for (const needle of FORBIDDEN_PII) {
    expect(lower, `Leaked PII substring: ${needle}`).not.toContain(needle.toLowerCase());
  }
}

describe("Abrogare MCP Streamable HTTP route & stdio binary (Spec 004 AC-5, AC-6)", () => {
  const originalStorePath = process.env.ABROGARE_WEB_STORE_PATH;
  const originalMcpEnabled = process.env.ABROGARE_MCP_ENABLED;
  const originalMcpToken = process.env.ABROGARE_MCP_TOKEN;

  afterEach(() => {
    if (originalStorePath === undefined) delete process.env.ABROGARE_WEB_STORE_PATH;
    else process.env.ABROGARE_WEB_STORE_PATH = originalStorePath;
    if (originalMcpEnabled === undefined) delete process.env.ABROGARE_MCP_ENABLED;
    else process.env.ABROGARE_MCP_ENABLED = originalMcpEnabled;
    if (originalMcpToken === undefined) delete process.env.ABROGARE_MCP_TOKEN;
    else process.env.ABROGARE_MCP_TOKEN = originalMcpToken;
  });

  it("returns 404 by default when ABROGARE_MCP_ENABLED is not enabled", async () => {
    delete process.env.ABROGARE_MCP_ENABLED;
    const app = buildServer();
    const res = await app.request("/mcp", { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("fails closed (503) when enabled without a >=32-byte ABROGARE_MCP_TOKEN", async () => {
    const app = buildServer({ mcp: { enabled: true, token: "too-short" } });
    const res = await app.request("/mcp", { method: "POST" });
    expect(res.status).toBe(503);
  });

  it("rejects missing/wrong Bearer tokens, cookie-only requests, non-POST methods, and >64 KiB bodies", async () => {
    const token = randomBytes(32).toString("hex");
    const app = buildServer({ mcp: { enabled: true, token, maxBodyBytes: 65_536 } });

    const noAuth = await app.request("/mcp", { method: "POST", body: "{}" });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toContain("Bearer");

    const wrongAuth = await app.request("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${randomBytes(32).toString("hex")}` },
      body: "{}",
    });
    expect(wrongAuth.status).toBe(401);

    const cookieOnly = await app.request("/mcp", {
      method: "POST",
      headers: { Cookie: "abrogare_session=fake-session-cookie" },
      body: "{}",
    });
    expect(cookieOnly.status).toBe(401);

    const getRes = await app.request("/mcp", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(405);

    const hugeBody = "x".repeat(70_000);
    const oversized = await app.request("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: hugeBody,
    });
    expect(oversized.status).toBe(413);
  });

  it("rejects secret flags on abrogare-mcp CLI argv", () => {
    expect(() => parseMcpCliArgs(["--passphrase", "secret"])).toThrow(/Refusing secret CLI flag/);
    expect(() => parseMcpCliArgs(["--token=abc"])).toThrow(/Refusing secret CLI flag/);
    expect(() => parseMcpCliArgs(["--bws-token", "abc"])).toThrow(/Refusing secret CLI flag/);
    expect(parseMcpCliArgs(["--store", "/tmp/demo.enc.json"]).storePath).toBe("/tmp/demo.enc.json");
  });

  it("completes live StreamableHTTPClientTransport E2E MCP session with zero PII leakage (AC-5, AC-6)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-http-"));
    const passphrase = randomBytes(16).toString("hex");
    const mcpToken = randomBytes(32).toString("hex");
    const storePath = join(dir, "household.enc.json");
    const store = new LocalEncryptedFileStore(storePath, passphrase);
    await store.save(sampleHousehold());
    process.env.ABROGARE_WEB_STORE_PATH = storePath;

    const server = start(0, { mcp: { enabled: true, token: mcpToken } }, "127.0.0.1");
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once("listening", () => resolve());
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      // Unlock vault via Web UI unlock route so MCP sees unlocked household state.
      const unlockRes = await fetch(`${baseUrl}/api/unlock`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseUrl },
        body: JSON.stringify({ passphrase }),
      });
      expect(unlockRes.status).toBe(200);

      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: {
          headers: { Authorization: `Bearer ${mcpToken}` },
        },
      });
      const client = new Client({ name: "live-http-mcp-validator", version: "0.0.1" });
      await client.connect(transport);
      try {
        const listed = await client.listTools();
        expect(listed.tools.map((t) => t.name).sort()).toEqual([...ABROGARE_MCP_TIER1_TOOLS].sort());

        const brokers = await client.callTool({ name: "abrogare_list_brokers", arguments: {} });
        const brokersText = (brokers.content as Array<{ text: string }>)[0].text;
        expect(JSON.parse(brokersText).count).toBeGreaterThanOrEqual(16);

        const dash = await client.callTool({ name: "abrogare_get_dashboard_summary", arguments: {} });
        expect(dash.isError).not.toBe(true);
        const dashText = (dash.content as Array<{ text: string }>)[0].text;
        assertNoPii(dashText);
        const parsedDash = JSON.parse(dashText) as {
          peopleCount: number;
          people: Array<{ personKey: string }>;
        };
        expect(parsedDash.peopleCount).toBe(1);
        expect(parsedDash.people[0].personKey).toBe("person_1");
      } finally {
        await client.close();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("spawns compiled abrogare-mcp stdio binary and validates live StdioClientTransport E2E with zero PII (AC-6)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-stdio-"));
    const passphrase = randomBytes(16).toString("hex");
    const storePath = join(dir, "household.enc.json");
    const store = new LocalEncryptedFileStore(storePath, passphrase);
    await store.save(sampleHousehold());

    const stderrChunks: string[] = [];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [COMPILED_MCP_CLI, "--store", storePath],
      env: {
        ...process.env,
        ABROGARE_PASSPHRASE: passphrase,
      },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
    });

    const client = new Client({ name: "live-stdio-mcp-validator", version: "0.0.1" });
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([...ABROGARE_MCP_TIER1_TOOLS].sort());

      const status = await client.callTool({ name: "abrogare_get_system_status", arguments: {} });
      const statusText = (status.content as Array<{ text: string }>)[0].text;
      assertNoPii(statusText);
      expect(JSON.parse(statusText)).toMatchObject({
        tier: "tier1_pii_free",
        vaultUnlocked: true,
        peopleCount: 1,
      });

      const dash = await client.callTool({ name: "abrogare_get_dashboard_summary", arguments: {} });
      expect(dash.isError).not.toBe(true);
      const dashText = (dash.content as Array<{ text: string }>)[0].text;
      assertNoPii(dashText);
      expect(JSON.parse(dashText).people[0].personKey).toBe("person_1");

      const stderrText = stderrChunks.join("");
      assertNoPii(stderrText);
      expect(stderrText).not.toContain(passphrase);
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("supports opt-in ABROGARE_MCP_ALLOW_SETUP=1 reference-only email setup over live compiled stdio MCP (Spec 020 AC-2, AC-3)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-stdio-setup-"));
    const passphrase = randomBytes(16).toString("hex");
    const smtpSecret = `env-secret-${randomBytes(8).toString("hex")}`;
    const storePath = join(dir, "household.enc.json");
    const store = new LocalEncryptedFileStore(storePath, passphrase);
    await store.save(sampleHousehold());

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [COMPILED_MCP_CLI, "--store", storePath],
      env: {
        ...process.env,
        ABROGARE_PASSPHRASE: passphrase,
        ABROGARE_MCP_ALLOW_SETUP: "1",
        ABROGARE_SMTP_PASSWORD: smtpSecret,
      },
      stderr: "pipe",
    });

    const client = new Client({ name: "live-stdio-mcp-setup", version: "0.0.1" });
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual(
        [...ABROGARE_MCP_TIER1_TOOLS, ...ABROGARE_MCP_SETUP_TOOLS].sort(),
      );

      const cfg = await client.callTool({
        name: "abrogare_configure_email_transport",
        arguments: {
          providerPreset: "purelymail",
          username: "optout@stdio.example.net",
          fromAddress: "optout@stdio.example.net",
          passwordSource: "env",
        },
      });
      expect(cfg.isError).not.toBe(true);
      const cfgText = (cfg.content as Array<{ text: string }>)[0].text;
      assertNoPii(cfgText);
      expect(cfgText).not.toContain("optout@stdio.example.net");
      expect(cfgText).not.toContain(smtpSecret);
      expect(JSON.parse(cfgText)).toMatchObject({
        configured: true,
        providerPreset: "purelymail",
        smtpHost: "smtp.purelymail.com",
        imapHost: "imap.purelymail.com",
        passwordSource: "env",
        smtpConfigured: true,
        imapConfigured: true,
      });

      // Verify persistence round-trip in the encrypted store (password NOT duplicated into vault)
      const persisted = await store.load();
      expect(persisted.settings?.emailTransport).toMatchObject({
        providerPreset: "purelymail",
        smtpHost: "smtp.purelymail.com",
        imapHost: "imap.purelymail.com",
        username: "optout@stdio.example.net",
        fromAddress: "optout@stdio.example.net",
        aliasStrategy: "symbolic_subaddress",
      });
      expect(persisted.settings?.emailTransport?.password).toBeUndefined();

      // Read-only status reflects persisted config with zero PII
      const status = await client.callTool({
        name: "abrogare_get_email_setup_status",
        arguments: {},
      });
      const statusText = (status.content as Array<{ text: string }>)[0].text;
      assertNoPii(statusText);
      expect(statusText).not.toContain("optout@stdio.example.net");
      expect(statusText).not.toContain(smtpSecret);
      expect(JSON.parse(statusText)).toMatchObject({
        setupWriteEnabled: true,
        providerPreset: "purelymail",
        passwordSource: "env",
        smtpConfigured: true,
        imapConfigured: true,
      });
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
