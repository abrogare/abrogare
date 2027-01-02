import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Household, SyncSettings } from "../people/types.js";
import {
  mergeHouseholds,
  openSyncEnvelope,
  sealSyncEnvelope,
  SYNC_ENVELOPE_FORMAT,
  type SyncEnvelopeV1,
} from "./e2ee-envelope.js";

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+=*$/;

/**
 * Outbound transport invariant: only a validated AES-256-GCM encrypted sync
 * envelope may ever leave the local host over HTTP(S). Reconstructs a strict
 * allowlisted payload so arbitrary local file bytes can never be exfiltrated.
 */
export function serializeVerifiedEncryptedSyncEnvelope(envelope: SyncEnvelopeV1): string {
  if (!envelope || typeof envelope !== "object") {
    throw new Error("Refusing outbound sync: missing encrypted envelope.");
  }
  if (envelope.format !== SYNC_ENVELOPE_FORMAT) {
    throw new Error("Refusing outbound sync: unsupported envelope format.");
  }
  if (
    typeof envelope.deviceId !== "string" ||
    envelope.deviceId.trim().length < 3 ||
    envelope.deviceId.length > 128
  ) {
    throw new Error("Refusing outbound sync: invalid opaque deviceId.");
  }
  if (!Number.isInteger(envelope.revision) || envelope.revision < 1) {
    throw new Error("Refusing outbound sync: invalid revision counter.");
  }
  if (!Number.isInteger(envelope.parentRevision) || envelope.parentRevision < 0) {
    throw new Error("Refusing outbound sync: invalid parentRevision counter.");
  }
  if (typeof envelope.updatedAt !== "string" || !envelope.updatedAt.endsWith("Z")) {
    throw new Error("Refusing outbound sync: invalid UTC timestamp.");
  }
  const kdf = envelope.kdf;
  const enc = envelope.envelope;
  if (
    !kdf ||
    !enc ||
    kdf.algorithm !== "scrypt" ||
    !Number.isInteger(kdf.N) ||
    !Number.isInteger(kdf.r) ||
    !Number.isInteger(kdf.p) ||
    typeof kdf.salt !== "string" ||
    !STRICT_BASE64_RE.test(kdf.salt) ||
    typeof enc.iv !== "string" ||
    !STRICT_BASE64_RE.test(enc.iv) ||
    typeof enc.authTag !== "string" ||
    !STRICT_BASE64_RE.test(enc.authTag) ||
    typeof enc.ciphertext !== "string" ||
    enc.ciphertext.length < 16 ||
    !STRICT_BASE64_RE.test(enc.ciphertext)
  ) {
    throw new Error("Refusing outbound sync: payload is not a valid AES-256-GCM ciphertext envelope.");
  }

  const sanitized: SyncEnvelopeV1 = {
    format: SYNC_ENVELOPE_FORMAT,
    deviceId: envelope.deviceId,
    revision: envelope.revision,
    parentRevision: envelope.parentRevision,
    updatedAt: envelope.updatedAt,
    kdf: {
      algorithm: "scrypt",
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      salt: kdf.salt,
    },
    envelope: {
      iv: enc.iv,
      authTag: enc.authTag,
      ciphertext: enc.ciphertext,
    },
  };
  return `${JSON.stringify(sanitized, null, 2)}\n`;
}

export const DEFAULT_SYNC_FILENAME = "abrogare-vault.sync.enc.json";

/**
 * Names the place that a sync uses. A saved revision number only counts for that place. Settings
 * of another backend do not change it, and neither does a new password.
 */
export function syncDestination(sync: SyncSettings | undefined): string {
  const text = (value: string | undefined) => value?.trim() || undefined;
  const url = (value: string | undefined) => {
    const raw = text(value);
    return raw && URL.canParse(raw) ? new URL(raw).href : raw;
  };
  const backend = sync?.backend ?? "none";
  const folderPath = text(sync?.folderPath);
  const place = {
    none: [],
    folder: [folderPath && resolve(folderPath), text(sync?.fileName) ?? DEFAULT_SYNC_FILENAME],
    webdav: [url(sync?.webdavUrl), text(sync?.webdavUsername)],
    s3: [
      trimTrailingSlashes(url(sync?.s3Endpoint) ?? ""),
      trimSlashes(text(sync?.s3Bucket) ?? ""),
      text(sync?.s3Region) ?? "us-east-1",
      text(sync?.s3ObjectKey) ?? DEFAULT_SYNC_FILENAME,
      text(sync?.s3AccessKeyId),
    ],
  }[backend];
  return JSON.stringify([backend, ...place]);
}

export interface SyncTransport {
  readonly kind: "folder" | "webdav" | "s3";
  readRemoteEnvelope(): Promise<{ envelope: SyncEnvelopeV1 | null; etag?: string }>;
  writeRemoteEnvelope(
    envelope: SyncEnvelopeV1,
    options?: { ifMatchEtag?: string },
  ): Promise<{ etag?: string }>;
  testConnection(): Promise<{ ok: boolean; detail: string }>;
}

function validateSafeRemoteUrl(rawUrl: string, allowInsecureLoopbackForTests = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid sync endpoint URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "Sync endpoint URL must not embed credentials — store credentials in the encrypted vault fields instead.",
    );
  }
  const isLoopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (allowInsecureLoopbackForTests && parsed.protocol === "http:" && isLoopback) {
    return parsed;
  }
  throw new Error("Remote sync endpoint URL must use https://.");
}

function validateSyncFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    basename(trimmed) !== trimmed ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(trimmed)
  ) {
    throw new Error(`Invalid sync file name: ${fileName}`);
  }
  return trimmed;
}

/**
 * Local folder transport (Syncthing, iCloud Drive, Nextcloud Desktop, Dropbox, SMB).
 * Writes atomically via 0o600 temp file + fsync + rename.
 */
export class FolderSyncTransport implements SyncTransport {
  readonly kind = "folder" as const;
  private readonly folderPath: string;
  private readonly fileName: string;

  constructor(options: { folderPath: string; fileName?: string }) {
    if (!options.folderPath || !options.folderPath.trim()) {
      throw new Error("Folder sync path is required.");
    }
    this.folderPath = resolve(options.folderPath);
    this.fileName = validateSyncFileName(options.fileName ?? DEFAULT_SYNC_FILENAME);
  }

  private get targetPath(): string {
    return join(this.folderPath, this.fileName);
  }

  async readRemoteEnvelope(): Promise<{ envelope: SyncEnvelopeV1 | null; etag?: string }> {
    try {
      const raw = await readFile(this.targetPath, "utf8");
      const envelope = JSON.parse(raw) as SyncEnvelopeV1;
      const etag = createHash("sha256").update(raw).digest("hex");
      return { envelope, etag };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { envelope: null };
      }
      throw err;
    }
  }

  async writeRemoteEnvelope(envelope: SyncEnvelopeV1): Promise<{ etag?: string }> {
    await mkdir(this.folderPath, { recursive: true });
    const payload = `${JSON.stringify(envelope, null, 2)}\n`;
    const tmpPath = join(
      this.folderPath,
      `.${this.fileName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    try {
      const handle = await open(tmpPath, "wx", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmpPath, this.targetPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    return { etag: createHash("sha256").update(payload).digest("hex") };
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    await mkdir(this.folderPath, { recursive: true });
    const probe = join(this.folderPath, `.abrogare-probe-${randomBytes(6).toString("hex")}.tmp`);
    const handle = await open(probe, "wx", 0o600);
    await handle.close();
    await unlink(probe);
    return { ok: true, detail: "Folder exists and is writable." };
  }
}

/**
 * RFC 4918 WebDAV transport (Nextcloud, Synology WebDAV, Koofr, Fastmail Files).
 * Enforces HTTPS in production and sends strictly AES-256-GCM encrypted blobs.
 */
export class WebDavSyncTransport implements SyncTransport {
  readonly kind = "webdav" as const;
  private readonly url: URL;
  private readonly authHeader?: string;

  constructor(options: {
    endpointUrl: string;
    username?: string;
    password?: string;
    allowInsecureLoopbackForTests?: boolean;
  }) {
    this.url = validateSafeRemoteUrl(options.endpointUrl, options.allowInsecureLoopbackForTests);
    if (options.username || options.password) {
      const token = Buffer.from(`${options.username ?? ""}:${options.password ?? ""}`, "utf8").toString("base64");
      this.authHeader = `Basic ${token}`;
    }
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.authHeader ? { Authorization: this.authHeader } : {}),
      ...extra,
    };
  }

  async readRemoteEnvelope(): Promise<{ envelope: SyncEnvelopeV1 | null; etag?: string }> {
    const resp = await fetch(this.url, {
      method: "GET",
      headers: this.headers({ Accept: "application/json" }),
      signal: AbortSignal.timeout(20_000),
    });
    if (resp.status === 404) return { envelope: null };
    if (!resp.ok) {
      throw new Error(`WebDAV GET failed with HTTP ${resp.status}.`);
    }
    const text = await resp.text();
    const etag = resp.headers.get("etag") ?? undefined;
    return { envelope: JSON.parse(text) as SyncEnvelopeV1, etag };
  }

  async writeRemoteEnvelope(
    envelope: SyncEnvelopeV1,
    options?: { ifMatchEtag?: string },
  ): Promise<{ etag?: string }> {
    const body = serializeVerifiedEncryptedSyncEnvelope(envelope);
    const resp = await fetch(this.url, {
      method: "PUT",
      headers: this.headers({
        "Content-Type": "application/json",
        ...(options?.ifMatchEtag ? { "If-Match": options.ifMatchEtag } : {}),
      }),
      body,
      signal: AbortSignal.timeout(20_000),
    });
    if (!resp.ok) {
      throw new Error(`WebDAV PUT failed with HTTP ${resp.status}.`);
    }
    return { etag: resp.headers.get("etag") ?? undefined };
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    const resp = await fetch(this.url, {
      method: "HEAD",
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status === 200 || resp.status === 204 || resp.status === 404) {
      return {
        ok: true,
        detail: resp.status === 404 ? "WebDAV reachable (no snapshot uploaded yet)." : "WebDAV reachable (existing encrypted snapshot found).",
      };
    }
    return { ok: false, detail: `WebDAV returned HTTP ${resp.status}.` };
  }
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function encodeUriPath(pathname: string): string {
  return pathname
    .split("/")
    .map((seg) => encodeURIComponent(decodeURIComponent(seg)))
    .join("/");
}

/**
 * Pure-TypeScript AWS Signature Version 4 (AWS4-HMAC-SHA256) request signer
 * using Node 22 built-in node:crypto — zero AWS SDK dependency.
 */
export function computeAwsSigV4Headers(params: {
  method: "GET" | "PUT" | "HEAD";
  url: URL;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  body: Buffer;
  now?: Date;
}): {
  authorization: string;
  "x-amz-date": string;
  "x-amz-content-sha256": string;
} {
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date());
  const payloadHash = sha256Hex(params.body);
  const host = params.url.host;
  const canonicalUri = encodeUriPath(params.url.pathname || "/");
  const canonicalQueryString = [...params.url.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");

  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, params.service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
  };
}

function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start++;
  while (end > start && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(start, end);
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

/**
 * S3-compatible object storage transport (Cloudflare R2, Backblaze B2, MinIO, Wasabi, AWS S3).
 */
export class S3SyncTransport implements SyncTransport {
  readonly kind = "s3" as const;
  private readonly objectUrl: URL;
  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;

  constructor(options: {
    endpointUrl: string;
    bucket: string;
    region?: string;
    objectKey?: string;
    accessKeyId: string;
    secretAccessKey: string;
    allowInsecureLoopbackForTests?: boolean;
  }) {
    const base = validateSafeRemoteUrl(options.endpointUrl, options.allowInsecureLoopbackForTests);
    const bucket = trimSlashes(options.bucket.trim());
    if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,62}$/i.test(bucket)) {
      throw new Error("Invalid S3 bucket name.");
    }
    const key = validateSyncFileName(options.objectKey ?? DEFAULT_SYNC_FILENAME);
    if (!options.accessKeyId.trim() || !options.secretAccessKey.trim()) {
      throw new Error("S3 accessKeyId and secretAccessKey are required.");
    }
    const basePath = trimTrailingSlashes(base.pathname);
    this.objectUrl = new URL(`${base.origin}${basePath}/${bucket}/${key}`);
    this.region = (options.region ?? "us-east-1").trim() || "us-east-1";
    this.accessKeyId = options.accessKeyId.trim();
    this.secretAccessKey = options.secretAccessKey;
  }

  private signedHeaders(method: "GET" | "PUT" | "HEAD", body: Buffer, contentType?: string): Record<string, string> {
    const sig = computeAwsSigV4Headers({
      method,
      url: this.objectUrl,
      region: this.region,
      service: "s3",
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      body,
    });
    return {
      Authorization: sig.authorization,
      "x-amz-date": sig["x-amz-date"],
      "x-amz-content-sha256": sig["x-amz-content-sha256"],
      ...(contentType ? { "Content-Type": contentType } : {}),
    };
  }

  async readRemoteEnvelope(): Promise<{ envelope: SyncEnvelopeV1 | null; etag?: string }> {
    const resp = await fetch(this.objectUrl, {
      method: "GET",
      headers: this.signedHeaders("GET", Buffer.alloc(0)),
      signal: AbortSignal.timeout(20_000),
    });
    if (resp.status === 404) return { envelope: null };
    if (!resp.ok) {
      throw new Error(`S3 GET failed with HTTP ${resp.status}.`);
    }
    const text = await resp.text();
    return {
      envelope: JSON.parse(text) as SyncEnvelopeV1,
      etag: resp.headers.get("etag") ?? undefined,
    };
  }

  async writeRemoteEnvelope(envelope: SyncEnvelopeV1): Promise<{ etag?: string }> {
    const body = Buffer.from(serializeVerifiedEncryptedSyncEnvelope(envelope), "utf8");
    const resp = await fetch(this.objectUrl, {
      method: "PUT",
      headers: this.signedHeaders("PUT", body, "application/json"),
      body,
      signal: AbortSignal.timeout(20_000),
    });
    if (!resp.ok) {
      throw new Error(`S3 PUT failed with HTTP ${resp.status}.`);
    }
    return { etag: resp.headers.get("etag") ?? undefined };
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    const resp = await fetch(this.objectUrl, {
      method: "HEAD",
      headers: this.signedHeaders("HEAD", Buffer.alloc(0)),
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status === 200 || resp.status === 404) {
      return {
        ok: true,
        detail: resp.status === 404 ? "S3 bucket reachable (no snapshot uploaded yet)." : "S3 bucket reachable (existing encrypted snapshot found).",
      };
    }
    return { ok: false, detail: `S3 endpoint returned HTTP ${resp.status}.` };
  }
}

export interface SyncPushResult {
  status: "pushed" | "conflict";
  revision: number;
  remoteRevision: number;
  updatedAt: string;
}

export interface SyncPullResult {
  status: "empty" | "pulled" | "merged";
  remoteRevision: number;
  updatedAt: string | null;
  household: Household | null;
  peopleCount: number;
}

/**
 * High-level zero-knowledge sync coordinator with optimistic concurrency,
 * conflict detection, and deterministic merge support.
 */
export class SyncEngine {
  private readonly deviceId: string;

  constructor(
    private readonly transport: SyncTransport,
    options?: { deviceId?: string },
  ) {
    this.deviceId = options?.deviceId?.trim() || randomUUID();
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    return this.transport.testConnection();
  }

  async push(params: {
    household: Household;
    passphrase: string;
    expectedRemoteRevision: number;
    mergeOnConflict?: boolean;
  }): Promise<SyncPushResult & { mergedHousehold?: Household }> {
    const remote = await this.transport.readRemoteEnvelope();
    const remoteRev = remote.envelope?.revision ?? 0;

    let householdToSeal = params.household;
    if (remoteRev > params.expectedRemoteRevision) {
      if (!params.mergeOnConflict || !remote.envelope) {
        return {
          status: "conflict",
          revision: params.expectedRemoteRevision,
          remoteRevision: remoteRev,
          updatedAt: remote.envelope?.updatedAt ?? new Date().toISOString(),
        };
      }
      const remoteHousehold = await openSyncEnvelope(remote.envelope, params.passphrase);
      householdToSeal = mergeHouseholds(params.household, remoteHousehold);
    }

    const nextRevision = remoteRev + 1;
    const sealed = await sealSyncEnvelope({
      household: householdToSeal,
      passphrase: params.passphrase,
      deviceId: this.deviceId,
      revision: nextRevision,
      parentRevision: remoteRev,
    });
    await this.transport.writeRemoteEnvelope(sealed, { ifMatchEtag: remote.etag });
    return {
      status: "pushed",
      revision: nextRevision,
      remoteRevision: nextRevision,
      updatedAt: sealed.updatedAt,
      ...(householdToSeal !== params.household ? { mergedHousehold: householdToSeal } : {}),
    };
  }

  async pull(params: {
    passphrase: string;
    localHousehold?: Household;
  }): Promise<SyncPullResult> {
    const remote = await this.transport.readRemoteEnvelope();
    if (!remote.envelope) {
      return {
        status: "empty",
        remoteRevision: 0,
        updatedAt: null,
        household: null,
        peopleCount: params.localHousehold?.people.length ?? 0,
      };
    }

    const decrypted = await openSyncEnvelope(remote.envelope, params.passphrase);
    if (params.localHousehold) {
      const merged = mergeHouseholds(params.localHousehold, decrypted);
      return {
        status: "merged",
        remoteRevision: remote.envelope.revision,
        updatedAt: remote.envelope.updatedAt,
        household: merged,
        peopleCount: merged.people.length,
      };
    }

    return {
      status: "pulled",
      remoteRevision: remote.envelope.revision,
      updatedAt: remote.envelope.updatedAt,
      household: decrypted,
      peopleCount: decrypted.people.length,
    };
  }
}
