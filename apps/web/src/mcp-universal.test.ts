import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  ABROGARE_MCP_TIER1_TOOLS,
  LocalEncryptedFileStore,
  type Household,
} from "@abrogare/core";
import {
  DEFAULT_DESKTOP_MCP_PORT,
  buildMcpClientSnippets,
  detectInstallMode,
  generateMcpBearerToken,
  loadPersistedMcpConfig,
  maskMcpToken,
  mcpConfigFilePath,
  parseMcpPort,
  resolveEffectiveMcpConfig,
  savePersistedMcpConfig,
} from "./mcp-local-config.js";
import { isAllowedMcpOrigin } from "./mcp-route.js";
import { buildServer } from "./server.js";
import { startDesktopHost } from "./desktop-host.js";

function sampleHousehold(): Household {
  return {
    people: [
      {
        id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        firstName: "Nadia",
        lastName: "Valdez",
        dateOfBirth: "1988-03-14",
        emails: ["nadia.valdez@example.net"],
        phones: ["512-555-0148"],
        addresses: [
          {
            street: "101 Maple Court",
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
  };
}

function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not acquire ephemeral port"));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("Universal MCP across Desktop, Docker, and CLI installations (Spec 026)", () => {
  const savedEnv = {
    ABROGARE_WEB_STORE_PATH: process.env.ABROGARE_WEB_STORE_PATH,
    ABROGARE_MCP_ENABLED: process.env.ABROGARE_MCP_ENABLED,
    ABROGARE_MCP_TOKEN: process.env.ABROGARE_MCP_TOKEN,
    ABROGARE_MCP_PORT: process.env.ABROGARE_MCP_PORT,
    ABROGARE_INSTALL_MODE: process.env.ABROGARE_INSTALL_MODE,
  };

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("AC-1: enforces env > local_file > default precedence and validates port/origin helpers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-cfg-"));
    try {
      expect(resolveEffectiveMcpConfig({ env: {}, dataDir: dir })).toMatchObject({
        enabled: false,
        token: null,
        port: DEFAULT_DESKTOP_MCP_PORT,
        source: "default",
        envLocked: false,
      });

      const token = generateMcpBearerToken();
      expect(token).toHaveLength(64);
      expect(maskMcpToken(token)).toBe(`${token.slice(0, 4)}…${token.slice(-4)}`);
      expect(maskMcpToken("short")).toBeNull();

      savePersistedMcpConfig(dir, {
        version: 1,
        enabled: true,
        token,
        port: 4188,
        updatedAt: "2026-12-21T00:00:00.000Z",
      });
      expect(existsSync(mcpConfigFilePath(dir))).toBe(true);
      expect(resolveEffectiveMcpConfig({ env: {}, dataDir: dir })).toMatchObject({
        enabled: true,
        token,
        port: 4188,
        source: "local_file",
        envLocked: false,
      });

      // Env vars override persisted file and lock UI mutations
      const envToken = generateMcpBearerToken();
      expect(
        resolveEffectiveMcpConfig({
          env: {
            ABROGARE_MCP_ENABLED: "1",
            ABROGARE_MCP_TOKEN: envToken,
            ABROGARE_MCP_PORT: "4199",
          },
          dataDir: dir,
        }),
      ).toMatchObject({
        enabled: true,
        token: envToken,
        port: 4199,
        source: "env",
        envLocked: true,
      });

      // Malformed local file falls back cleanly without throwing
      writeFileSync(mcpConfigFilePath(dir), "{not valid json", "utf8");
      expect(loadPersistedMcpConfig(dir)).toBeNull();

      // Port validation & Origin check
      expect(parseMcpPort(4174)).toBe(4174);
      expect(parseMcpPort("4200")).toBe(4200);
      expect(parseMcpPort(undefined)).toBe(DEFAULT_DESKTOP_MCP_PORT);
      expect(() => parseMcpPort(80)).toThrow(/between 1024 and 65535/);
      expect(() => parseMcpPort(70000)).toThrow(/between 1024 and 65535/);

      expect(isAllowedMcpOrigin(undefined)).toBe(true);
      expect(isAllowedMcpOrigin("http://127.0.0.1:4173")).toBe(true);
      expect(isAllowedMcpOrigin("https://localhost:4173")).toBe(true);
      expect(isAllowedMcpOrigin("https://evil.example")).toBe(false);

      expect(detectInstallMode({}, true)).toBe("desktop");
      expect(detectInstallMode({ ABROGARE_INSTALL_MODE: "docker" }, false)).toBe("docker");
      expect(detectInstallMode({ ABROGARE_INSTALL_MODE: "web" }, false)).toBe("web");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("AC-2: supports UI-managed /api/settings/mcp enable, token rotation, reveal, and zero-leak GET", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-mcp-ui-"));
    const passphrase = randomBytes(16).toString("hex");
    const storePath = join(dir, "household.enc.json");
    const store = new LocalEncryptedFileStore(storePath, passphrase);
    await store.save(sampleHousehold());
    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    delete process.env.ABROGARE_MCP_ENABLED;
    delete process.env.ABROGARE_MCP_TOKEN;

    try {
      const app = buildServer();

      // Locked vault returns 423 on all MCP settings routes
      expect((await app.request("/api/settings/mcp")).status).toBe(423);
      expect((await app.request("/api/settings/mcp", { method: "PUT", body: "{}" })).status).toBe(423);
      expect((await app.request("/api/settings/mcp/reveal", { method: "POST" })).status).toBe(423);

      // Unlock vault
      const unlock = await app.request("/api/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:4173" },
        body: JSON.stringify({ passphrase }),
      });
      expect(unlock.status).toBe(200);
      const cookie = unlock.headers.get("set-cookie")?.split(";")[0] ?? "";

      // Initially off -> /mcp is 404, reveal is 404
      expect((await app.request("/mcp", { method: "POST" })).status).toBe(404);
      expect(
        (
          await app.request("/api/settings/mcp/reveal", {
            method: "POST",
            headers: { Cookie: cookie, Origin: "http://127.0.0.1:4173" },
          })
        ).status,
      ).toBe(404);

      // Enable via PUT -> generates 64-hex token and activates /mcp live
      const enableRes = await app.request("/api/settings/mcp", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "http://127.0.0.1:4173",
        },
        body: JSON.stringify({ enabled: true }),
      });
      expect(enableRes.status).toBe(200);
      const enabledBody = (await enableRes.json()) as {
        enabled: boolean;
        token: string;
        tokenPreview: string;
        source: string;
      };
      expect(enabledBody.enabled).toBe(true);
      expect(enabledBody.source).toBe("local_file");
      expect(enabledBody.token).toHaveLength(64);
      expect(enabledBody.tokenPreview).toBe(maskMcpToken(enabledBody.token));

      // GET NEVER leaks the raw token
      const getRes = await app.request("/api/settings/mcp", {
        headers: { Cookie: cookie },
      });
      expect(getRes.status).toBe(200);
      const getText = await getRes.text();
      expect(getText).not.toContain(enabledBody.token);
      expect(JSON.parse(getText)).toMatchObject({
        enabled: true,
        tokenConfigured: true,
        tokenPreview: enabledBody.tokenPreview,
      });

      // Explicit reveal returns token
      const revealRes = await app.request("/api/settings/mcp/reveal", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "http://127.0.0.1:4173" },
      });
      expect(revealRes.status).toBe(200);
      expect((await revealRes.json()).token).toBe(enabledBody.token);

      // Non-loopback Origin rejected with 403 even with valid Bearer token (AC-5)
      const evilOriginRes = await app.request("/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${enabledBody.token}`,
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(evilOriginRes.status).toBe(403);

      // Rotate token invalidates old token
      const rotateRes = await app.request("/api/settings/mcp", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "http://127.0.0.1:4173",
        },
        body: JSON.stringify({ enabled: true, rotateToken: true }),
      });
      expect(rotateRes.status).toBe(200);
      const rotated = (await rotateRes.json()) as { token: string };
      expect(rotated.token).toHaveLength(64);
      expect(rotated.token).not.toBe(enabledBody.token);

      const oldTokenAttempt = await app.request("/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${enabledBody.token}` },
        body: "{}",
      });
      expect(oldTokenAttempt.status).toBe(401);

      // Invalid port rejected with 400
      const badPort = await app.request("/api/settings/mcp", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "http://127.0.0.1:4173",
        },
        body: JSON.stringify({ enabled: true, port: 80 }),
      });
      expect(badPort.status).toBe(400);

      // Env-locked instance rejects PUT (409) and reveal (403)
      process.env.ABROGARE_MCP_ENABLED = "1";
      process.env.ABROGARE_MCP_TOKEN = generateMcpBearerToken();
      expect(
        (
          await app.request("/api/settings/mcp", {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://127.0.0.1:4173",
            },
            body: JSON.stringify({ enabled: false }),
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await app.request("/api/settings/mcp/reveal", {
            method: "POST",
            headers: { Cookie: cookie, Origin: "http://127.0.0.1:4173" },
          })
        ).status,
      ).toBe(403);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("AC-4: generates accurate stdio & Streamable HTTP snippets for Desktop, Docker, and Web installs", () => {
    const token = generateMcpBearerToken();

    const desktop = buildMcpClientSnippets({
      installMode: "desktop",
      httpUrl: "http://127.0.0.1:4174/mcp",
      token,
      nodePath: "/opt/Abrogare/node",
      mcpCliPath: "/opt/Abrogare/app/apps/web/dist/mcp-cli.js",
      storePath: "/var/data/household.enc.json",
    });
    expect(desktop.stdio.command).toBe("/opt/Abrogare/node");
    expect(desktop.stdio.args).toEqual([
      "/opt/Abrogare/app/apps/web/dist/mcp-cli.js",
      "--store",
      "/var/data/household.enc.json",
    ]);
    expect(desktop.streamableHttp.url).toBe("http://127.0.0.1:4174/mcp");
    expect(desktop.streamableHttp.claudeDesktopJson).toContain(token);

    const docker = buildMcpClientSnippets({
      installMode: "docker",
      httpUrl: "https://127.0.0.1:4173/mcp",
      token: null,
    });
    expect(docker.stdio.command).toBe("docker");
    expect(docker.stdio.args).toEqual(["exec", "-i", "abrogare", "node", "apps/web/dist/mcp-cli.js"]);
    expect(docker.streamableHttp.claudeDesktopJson).toContain("<ABROGARE_MCP_TOKEN>");

    const web = buildMcpClientSnippets({
      installMode: "web",
      httpUrl: "https://127.0.0.1:4173/mcp",
      token,
    });
    expect(web.stdio.command).toBe(process.execPath);
    expect(web.streamableHttp.url).toBe("https://127.0.0.1:4173/mcp");
  });

  it("AC-3 & AC-5: Desktop host binds dedicated fixed loopback MCP port live and completes E2E StreamableHTTP session with zero PII", async () => {
    const dir = await mkdtemp(join(tmpdir(), "abrogare-desktop-mcp-"));
    const passphrase = randomBytes(16).toString("hex");
    const storePath = join(dir, "household.enc.json");
    const store = new LocalEncryptedFileStore(storePath, passphrase);
    await store.save(sampleHousehold());
    const dedicatedPort = await getFreeLoopbackPort();

    process.env.ABROGARE_WEB_STORE_PATH = storePath;
    delete process.env.ABROGARE_MCP_ENABLED;
    delete process.env.ABROGARE_MCP_TOKEN;

    const handle = await startDesktopHost({ env: process.env });
    try {
      expect(handle.getMcpState().listening).toBe(false);
      const uiBase = `http://127.0.0.1:${handle.port}`;

      // Unlock vault via Desktop ephemeral UI port
      const unlockRes = await fetch(`${uiBase}/api/unlock`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: uiBase },
        body: JSON.stringify({ passphrase }),
      });
      expect(unlockRes.status).toBe(200);
      const cookie = unlockRes.headers.get("set-cookie")?.split(";")[0] ?? "";

      // Toggle MCP ON live on the dedicated fixed loopback port
      const putRes = await fetch(`${uiBase}/api/settings/mcp`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: uiBase, Cookie: cookie },
        body: JSON.stringify({ enabled: true, port: dedicatedPort }),
      });
      expect(putRes.status).toBe(200);
      const mcpCfg = (await putRes.json()) as {
        enabled: boolean;
        listening: boolean;
        port: number;
        httpEndpoint: string;
        token: string;
      };
      expect(mcpCfg.enabled).toBe(true);
      expect(mcpCfg.listening).toBe(true);
      expect(mcpCfg.port).toBe(dedicatedPort);
      expect(mcpCfg.httpEndpoint).toBe(`http://127.0.0.1:${dedicatedPort}/mcp`);
      expect(handle.getMcpState()).toEqual({ listening: true, port: dedicatedPort, error: null });

      // Non-/mcp paths on the dedicated MCP port return 404 (Web UI is NOT exposed there)
      const nonMcpRes = await fetch(`http://127.0.0.1:${dedicatedPort}/api/health`);
      expect(nonMcpRes.status).toBe(404);

      // Connect live StreamableHTTPClientTransport to Desktop's fixed MCP port
      const transport = new StreamableHTTPClientTransport(new URL(mcpCfg.httpEndpoint), {
        requestInit: {
          headers: { Authorization: `Bearer ${mcpCfg.token}` },
        },
      });
      const client = new Client({ name: "desktop-mcp-e2e", version: "0.0.1" });
      await client.connect(transport);
      try {
        const listed = await client.listTools();
        expect(listed.tools.map((t) => t.name).sort()).toEqual([...ABROGARE_MCP_TIER1_TOOLS].sort());

        const status = await client.callTool({ name: "abrogare_get_system_status", arguments: {} });
        const statusText = (status.content as Array<{ text: string }>)[0].text;
        expect(JSON.parse(statusText)).toMatchObject({
          tier: "tier1_pii_free",
          vaultUnlocked: true,
          peopleCount: 1,
        });

        const dash = await client.callTool({ name: "abrogare_get_dashboard_summary", arguments: {} });
        const dashText = (dash.content as Array<{ text: string }>)[0].text;
        expect(dashText).not.toContain("Nadia");
        expect(dashText).not.toContain("Valdez");
        expect(dashText).not.toContain("nadia.valdez@example.net");
        expect(JSON.parse(dashText).people[0].personKey).toBe("person_1");
      } finally {
        await client.close();
      }

      // Disabling stops dedicated loopback MCP listener cleanly
      const offRes = await fetch(`${uiBase}/api/settings/mcp`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: uiBase, Cookie: cookie },
        body: JSON.stringify({ enabled: false }),
      });
      expect(offRes.status).toBe(200);
      expect(handle.getMcpState().listening).toBe(false);

      // Re-enable to persist, close Desktop, and verify restart automatically re-binds the fixed port!
      await fetch(`${uiBase}/api/settings/mcp`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: uiBase, Cookie: cookie },
        body: JSON.stringify({ enabled: true, port: dedicatedPort }),
      });
      await handle.close();

      const restarted = await startDesktopHost({ env: process.env });
      try {
        expect(restarted.port).not.toBe(dedicatedPort);
        expect(restarted.getMcpState()).toEqual({
          listening: true,
          port: dedicatedPort,
          error: null,
        });
      } finally {
        await restarted.close();
      }
    } finally {
      await handle.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
