import { execFile } from "node:child_process";
import { X509Certificate, createPrivateKey } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { start } from "./server.js";
import {
  collectTlsSans,
  generateSelfSignedCertificate,
  resolveTlsMaterial,
  type TlsMaterial,
} from "./tls.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const COMPILED_HEALTHCHECK = join(__dirname, "..", "dist", "healthcheck.js");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "abrogare-tls-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("collectTlsSans", () => {
  it("always includes loopback defaults plus origin hostname and extra ABROGARE_TLS_SANS", () => {
    const sans = collectTlsSans({
      allowedOrigin: "https://203.0.113.10:4173",
      extraSansRaw: "optout.example.test, 2001:db8::1, localhost",
    });
    expect(sans).toContain("localhost");
    expect(sans).toContain("127.0.0.1");
    expect(sans).toContain("::1");
    expect(sans).toContain("203.0.113.10");
    expect(sans).toContain("optout.example.test");
    expect(sans).toContain("2001:db8::1");
    expect(new Set(sans).size).toBe(sans.length);
  });

  it("strips brackets from IPv6 allowedOrigin hostnames", () => {
    const sans = collectTlsSans({
      allowedOrigin: "https://[2001:db8::2]:4173",
    });
    expect(sans).toContain("2001:db8::2");
  });
});

describe("generateSelfSignedCertificate", () => {
  it("Spec 010 AC-3: creates a valid, self-verifying ECDSA P-256 X.509 v3 leaf cert with Abrogare CN and DNS, IPv4, and IPv6 SANs", () => {
    const { cert, key } = generateSelfSignedCertificate([
      "localhost",
      "127.0.0.1",
      "::1",
      "203.0.113.10",
      "optout.example.test",
      "2001:db8::1",
    ]);

    expect(cert).toContain("-----BEGIN CERTIFICATE-----");
    const parsedKey = createPrivateKey(key);
    expect(parsedKey.asymmetricKeyType).toBe("ec");
    expect(parsedKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");

    const x509 = new X509Certificate(cert);
    expect(x509.subject).toContain("CN=Abrogare Local Web UI");
    expect(x509.issuer).toBe(x509.subject);
    expect(x509.ca).toBe(false);
    expect(x509.verify(x509.publicKey)).toBe(true);
    expect(x509.checkHost("localhost")).toBe("localhost");
    expect(x509.checkHost("optout.example.test")).toBe("optout.example.test");
    expect(x509.checkIP("127.0.0.1")).toBe("127.0.0.1");
    expect(x509.checkIP("::1")).toBe("::1");
    expect(x509.checkIP("203.0.113.10")).toBe("203.0.113.10");
    expect(x509.checkIP("2001:db8::1")).toBe("2001:db8::1");

    const lifetimeDays =
      (Date.parse(x509.validTo) - Date.parse(x509.validFrom)) / (1000 * 60 * 60 * 24);
    expect(lifetimeDays).toBeGreaterThanOrEqual(360);
    expect(lifetimeDays).toBeLessThanOrEqual(370);
  });
});

describe("resolveTlsMaterial", () => {
  it("returns mode=off when tlsMode is off", () => {
    const dir = makeTempDir();
    const result = resolveTlsMaterial({ tlsMode: "off", tlsDir: dir });
    expect(result).toEqual({ enabled: false });
  });

  it("auto-generates and persists a self-signed cert, reuses it on restart, and regenerates when SANs expand", () => {
    const dir = makeTempDir();

    const first = resolveTlsMaterial({
      tlsMode: "auto",
      tlsDir: dir,
      sans: ["localhost", "127.0.0.1", "::1"],
    });
    expect(first.enabled).toBe(true);
    if (!first.enabled) throw new Error("expected TLS enabled");
    expect(first.source).toBe("self-signed");
    expect(first.generated).toBe(true);

    const second = resolveTlsMaterial({
      tlsMode: "auto",
      tlsDir: dir,
      sans: ["localhost", "127.0.0.1", "::1"],
    });
    expect(second.enabled).toBe(true);
    if (!second.enabled) throw new Error("expected TLS enabled");
    expect(second.generated).toBe(false);
    expect(second.cert).toBe(first.cert);
    expect(second.key).toBe(first.key);

    const expanded = resolveTlsMaterial({
      tlsMode: "auto",
      tlsDir: dir,
      sans: ["localhost", "127.0.0.1", "::1", "203.0.113.10"],
    });
    expect(expanded.enabled).toBe(true);
    if (!expanded.enabled) throw new Error("expected TLS enabled");
    expect(expanded.generated).toBe(true);
    expect(new X509Certificate(expanded.cert).checkIP("203.0.113.10")).toBe("203.0.113.10");
  });

  it("loads custom BYO cert+key when both paths are set and fails closed if only one is set", () => {
    const dir = makeTempDir();
    const certPath = join(dir, "custom.crt");
    const keyPath = join(dir, "custom.key");
    const generated = generateSelfSignedCertificate(["localhost", "127.0.0.1"]);
    writeFileSync(certPath, generated.cert, "utf8");
    writeFileSync(keyPath, generated.key, "utf8");

    const loaded = resolveTlsMaterial({
      tlsMode: "auto",
      tlsDir: dir,
      certPath,
      keyPath,
    });
    expect(loaded.enabled).toBe(true);
    if (!loaded.enabled) throw new Error("expected TLS enabled");
    expect(loaded.source).toBe("custom");
    expect(loaded.cert).toBe(generated.cert);

    expect(() =>
      resolveTlsMaterial({ tlsMode: "auto", tlsDir: dir, certPath }),
    ).toThrow(/ABROGARE_TLS_KEY/i);
    expect(() =>
      resolveTlsMaterial({ tlsMode: "auto", tlsDir: dir, keyPath }),
    ).toThrow(/ABROGARE_TLS_CERT/i);
  });
});

describe("HTTPS server round-trip", () => {
  it("serves real TLS 1.2/1.3 HTTPS with verified self-signed cert and omits HSTS on self-signed while sending HSTS on custom certs", async () => {
    const generated = generateSelfSignedCertificate(["localhost", "127.0.0.1"]);
    const x509 = new X509Certificate(generated.cert);
    const selfSigned: Extract<TlsMaterial, { enabled: true }> = {
      enabled: true,
      source: "self-signed",
      generated: true,
      cert: generated.cert,
      key: generated.key,
      certPath: "",
      keyPath: "",
      fingerprint256: x509.fingerprint256,
      validTo: x509.validTo,
    };

    const srv = start(0, undefined, "127.0.0.1", selfSigned);
    try {
      await new Promise<void>((resolve) => srv.once("listening", resolve));
      const { port } = srv.address() as AddressInfo;

      const res = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>(
        (resolve, reject) => {
          const req = httpsRequest(
            {
              host: "127.0.0.1",
              port,
              path: "/api/unlock/status",
              method: "GET",
              ca: generated.cert,
              rejectUnauthorized: true,
            },
            (r) => {
              r.resume();
              r.on("end", () => resolve({ status: r.statusCode ?? 0, headers: r.headers }));
            },
          );
          req.on("error", reject);
          req.end();
        },
      );

      expect(res.status).toBe(200);
      expect(String(res.headers["cache-control"])).toContain("no-store");
      expect(res.headers["strict-transport-security"]).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    const customSrv = start(
      0,
      undefined,
      "127.0.0.1",
      { ...selfSigned, source: "custom" },
    );
    try {
      await new Promise<void>((resolve) => customSrv.once("listening", resolve));
      const { port } = customSrv.address() as AddressInfo;

      const res = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>(
        (resolve, reject) => {
          const req = httpsRequest(
            {
              host: "127.0.0.1",
              port,
              path: "/api/unlock/status",
              method: "GET",
              ca: generated.cert,
              rejectUnauthorized: true,
            },
            (r) => {
              r.resume();
              r.on("end", () => resolve({ status: r.statusCode ?? 0, headers: r.headers }));
            },
          );
          req.on("error", reject);
          req.end();
        },
      );

      expect(res.status).toBe(200);
      expect(String(res.headers["strict-transport-security"])).toContain("max-age=");
    } finally {
      await new Promise<void>((resolve) => customSrv.close(() => resolve()));
    }
  });

  it("verifies compiled healthcheck.js succeeds with NODE_EXTRA_CA_CERTS and fails closed without it", async () => {
    const dir = makeTempDir();
    const persisted = resolveTlsMaterial({
      tlsMode: "auto",
      tlsDir: dir,
      sans: ["localhost", "127.0.0.1"],
    });
    if (!persisted.enabled) throw new Error("expected TLS enabled");

    const srv = start(0, undefined, "127.0.0.1", persisted);
    try {
      await new Promise<void>((resolve) => srv.once("listening", resolve));
      const { port } = srv.address() as AddressInfo;

      const baseEnv = {
        ...process.env,
        ABROGARE_WEB_PORT: String(port),
        ABROGARE_TLS: "auto",
      };
      delete baseEnv.ABROGARE_TLS_CERT;
      delete baseEnv.NODE_EXTRA_CA_CERTS;

      // With NODE_EXTRA_CA_CERTS pointing to the persisted cert, verified HTTPS passes.
      await expect(
        execFileAsync(process.execPath, [COMPILED_HEALTHCHECK], {
          env: { ...baseEnv, NODE_EXTRA_CA_CERTS: persisted.certPath },
        }),
      ).resolves.toBeDefined();

      // Without NODE_EXTRA_CA_CERTS, untrusted self-signed TLS fails closed (exit != 0).
      await expect(
        execFileAsync(process.execPath, [COMPILED_HEALTHCHECK], { env: baseEnv }),
      ).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
