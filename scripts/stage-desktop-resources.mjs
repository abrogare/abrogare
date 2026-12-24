#!/usr/bin/env node
/**
 * Stages production resources and brand-accurate PNG/ICO icons for the
 * Spec 019 native Tauri 2 desktop wrapper (`apps/desktop/src-tauri/`).
 *
 * Pure Node.js ESM with zero third-party image dependencies so staging works
 * identically across Linux, macOS, and Windows CI runners.
 *
 * Usage:
 *   node scripts/stage-desktop-resources.mjs [--icons-only] [--node-binary <path>] [--skip-npm-install]
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TAURI_DIR = join(REPO_ROOT, "apps", "desktop", "src-tauri");
const ICONS_DIR = join(TAURI_DIR, "icons");
const RESOURCES_DIR = join(TAURI_DIR, "resources");

// CRC32 table for pure-Node PNG encoding
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = deflateSync(raw, { level: 6 });

  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function distPointToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function pointInPolygon(px, py, verts) {
  let inside = false;
  for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
    const [xi, yi] = verts[i];
    const [xj, yj] = verts[j];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Renders the Abrogare geometric mark (matching site/src/assets/favicon.svg)
 * into an RGBA PNG buffer at `size x size`.
 */
export function renderAbrogareIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const scale = size / 64;

  const octOuter = [
    [20, 4],
    [44, 4],
    [60, 20],
    [60, 44],
    [44, 60],
    [20, 60],
    [4, 44],
    [4, 20],
  ];
  const aOuter = [
    [32, 16],
    [46, 47],
    [39.6, 47],
    [36.6, 40],
    [27.4, 40],
    [24.4, 47],
    [18, 47],
  ];
  const aHole = [
    [32, 28.6],
    [34.5, 34.8],
    [29.5, 34.8],
  ];

  for (let y = 0; y < size; y++) {
    const sy = (y + 0.5) / scale;
    for (let x = 0; x < size; x++) {
      const sx = (x + 0.5) / scale;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      // Dark octagon fill (#0b0d11)
      if (pointInPolygon(sx, sy, octOuter)) {
        r = 0x0b;
        g = 0x0d;
        b = 0x11;
        a = 0xff;
      }

      // Gold octagon border (#d4a259)
      let minEdge = Infinity;
      for (let i = 0; i < octOuter.length; i++) {
        const [x1, y1] = octOuter[i];
        const [x2, y2] = octOuter[(i + 1) % octOuter.length];
        minEdge = Math.min(minEdge, distPointToSegment(sx, sy, x1, y1, x2, y2));
      }
      if (minEdge <= 1.7) {
        r = 0xd4;
        g = 0xa2;
        b = 0x59;
        a = 0xff;
      }

      // Cream 'A' glyph (#f5efe2)
      if (pointInPolygon(sx, sy, aOuter) && !pointInPolygon(sx, sy, aHole)) {
        r = 0xf5;
        g = 0xef;
        b = 0xe2;
        a = 0xff;
      }

      // Gold abrogation slash (#d4a259)
      if (distPointToSegment(sx, sy, 17, 37, 47, 27) <= 1.45) {
        r = 0xd4;
        g = 0xa2;
        b = 0x59;
        a = 0xff;
      }

      // Emerald accent dot (#2db88a)
      if (Math.hypot(sx - 47, sy - 27) <= 3.1) {
        r = 0x2d;
        g = 0xb8;
        b = 0x8a;
        a = 0xff;
      }

      const idx = (y * size + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

/** Wraps a PNG buffer inside a valid single-entry Windows ICO container. */
function wrapPngAsIco(pngBuf, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(1, 4); // 1 image

  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12); // data offset

  return Buffer.concat([header, entry, pngBuf]);
}

/** Wraps a 256x256 PNG inside a valid Apple ICNS container (`ic08`). */
function wrapPngAsIcns(pngBuf) {
  const elemType = Buffer.from("ic08", "ascii");
  const elemLen = Buffer.alloc(4);
  elemLen.writeUInt32BE(8 + pngBuf.length, 0);
  const elem = Buffer.concat([elemType, elemLen, pngBuf]);

  const fileType = Buffer.from("icns", "ascii");
  const fileLen = Buffer.alloc(4);
  fileLen.writeUInt32BE(8 + elem.length, 0);
  return Buffer.concat([fileType, fileLen, elem]);
}

export function stageIcons() {
  mkdirSync(ICONS_DIR, { recursive: true });
  const png32 = renderAbrogareIconPng(32);
  const png128 = renderAbrogareIconPng(128);
  const png256 = renderAbrogareIconPng(256);
  const png512 = renderAbrogareIconPng(512);

  writeFileSync(join(ICONS_DIR, "32x32.png"), png32);
  writeFileSync(join(ICONS_DIR, "128x128.png"), png128);
  writeFileSync(join(ICONS_DIR, "256x256.png"), png256);
  writeFileSync(join(ICONS_DIR, "icon.png"), png512);
  writeFileSync(join(ICONS_DIR, "icon.ico"), wrapPngAsIco(png256, 256));
  writeFileSync(join(ICONS_DIR, "icon.icns"), wrapPngAsIcns(png256));
}

function parseArgs(argv) {
  let iconsOnly = false;
  let skipNpmInstall = false;
  let nodeBinary = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--icons-only") {
      iconsOnly = true;
    } else if (arg === "--skip-npm-install") {
      skipNpmInstall = true;
    } else if (arg === "--node-binary") {
      nodeBinary = argv[++i] ?? null;
      if (!nodeBinary) throw new Error("--node-binary requires a path.");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { iconsOnly, skipNpmInstall, nodeBinary };
}

function stageAppResources({ nodeBinary, skipNpmInstall }) {
  const coreDist = join(REPO_ROOT, "packages", "core", "dist");
  const webDist = join(REPO_ROOT, "apps", "web", "dist");
  if (!existsSync(coreDist) || !existsSync(webDist)) {
    throw new Error("Run `npm run build` before staging desktop resources.");
  }

  rmSync(RESOURCES_DIR, { recursive: true, force: true });
  const appDir = join(RESOURCES_DIR, "app");
  mkdirSync(join(appDir, "packages", "core"), { recursive: true });
  mkdirSync(join(appDir, "apps", "web"), { recursive: true });

  // Copy compiled production artifacts and workspace manifests only (never source/tests/dev files).
  copyFileSync(join(REPO_ROOT, "package.json"), join(appDir, "package.json"));
  copyFileSync(join(REPO_ROOT, "package-lock.json"), join(appDir, "package-lock.json"));
  // `npm ci` below installs vendor/domutils-compat from here; .npmrc makes it a real copy.
  copyFileSync(join(REPO_ROOT, ".npmrc"), join(appDir, ".npmrc"));
  cpSync(join(REPO_ROOT, "vendor"), join(appDir, "vendor"), { recursive: true });
  copyFileSync(
    join(REPO_ROOT, "packages", "core", "package.json"),
    join(appDir, "packages", "core", "package.json"),
  );
  copyFileSync(
    join(REPO_ROOT, "apps", "web", "package.json"),
    join(appDir, "apps", "web", "package.json"),
  );

  cpSync(coreDist, join(appDir, "packages", "core", "dist"), { recursive: true });
  const coreData = join(REPO_ROOT, "packages", "core", "data");
  if (existsSync(coreData)) {
    cpSync(coreData, join(appDir, "packages", "core", "data"), { recursive: true });
  }
  cpSync(webDist, join(appDir, "apps", "web", "dist"), { recursive: true });
  cpSync(join(REPO_ROOT, "apps", "web", "public"), join(appDir, "apps", "web", "public"), {
    recursive: true,
  });

  if (!skipNpmInstall) {
    // Invoke npm's JS entrypoint directly via Node so Windows Node 22+ never hits
    // CVE-2024-27980's `spawnSync npm.cmd EINVAL` without enabling `shell: true`.
    const candidateNpmClis = [
      process.env.npm_execpath,
      join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
      join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    ].filter((p) => typeof p === "string" && p.endsWith(".js") && existsSync(p));

    if (candidateNpmClis.length > 0) {
      execFileSync(process.execPath, [candidateNpmClis[0], "ci", "--omit=dev", "--ignore-scripts"], {
        cwd: appDir,
        stdio: "inherit",
      });
    } else {
      execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts"], {
        cwd: appDir,
        stdio: "inherit",
      });
    }
  }

  if (nodeBinary) {
    const resolvedNode = resolve(nodeBinary);
    if (!existsSync(resolvedNode)) {
      throw new Error(`--node-binary path does not exist: ${resolvedNode}`);
    }
    // Verify the staged Node binary supports unflagged built-in `node:sqlite` (>= 22.13)
    const probeOut = execFileSync(
      resolvedNode,
      [
        "-e",
        'import("node:sqlite").then(({ DatabaseSync }) => { const d = new DatabaseSync(":memory:", { allowExtension: false }); d.close(); console.log(process.versions.node); })',
      ],
      { encoding: "utf8" },
    ).trim();
    const [maj, min] = probeOut.split(".").map((n) => Number.parseInt(n, 10));
    if (!Number.isFinite(maj) || maj < 22 || (maj === 22 && min < 13)) {
      throw new Error(
        `Staged Node binary (${resolvedNode}) is v${probeOut}; Abrogare requires Node >= 22.13 for built-in node:sqlite.`,
      );
    }
    const nodeOutDir = join(RESOURCES_DIR, "node");
    mkdirSync(nodeOutDir, { recursive: true });
    const targetName = process.platform === "win32" ? "node.exe" : "node";
    const dest = join(nodeOutDir, targetName);
    copyFileSync(resolvedNode, dest);
    if (process.platform !== "win32") {
      chmodSync(dest, 0o755);
    }
  }
}

const isDirect =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirect) {
  const opts = parseArgs(process.argv.slice(2));
  stageIcons();
  if (!opts.iconsOnly) {
    stageAppResources(opts);
  }
  console.log(
    opts.iconsOnly
      ? `Staged Abrogare desktop icons into ${ICONS_DIR}`
      : `Staged Abrogare desktop resources and icons into ${TAURI_DIR}`,
  );
}
