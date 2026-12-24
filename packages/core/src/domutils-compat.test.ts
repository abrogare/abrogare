import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";

/**
 * cheerio 1.2.0 asks for domutils 3, which has six published denial-of-service
 * advisories fixed in 4.1.0. `vendor/domutils-compat` puts the patched release
 * under the names cheerio still calls. `npm audit` stays green even when that
 * link is broken, so these tests check the code that really loads.
 */
const ownRequire = createRequire(import.meta.url);
const CHEERIO_PACKAGES = ["cheerio", "cheerio-select", "css-select", "htmlparser2"] as const;

type DomNode = object;
interface DomUtils {
  textContent(node: DomNode): string;
  innerText(node: DomNode): string;
  findOne(test: (node: DomNode) => boolean, nodes: DomNode[]): DomNode | null;
  existsOne(test: (node: DomNode) => boolean, nodes: DomNode[]): boolean;
  getElementById(id: string, nodes: DomNode[]): DomNode | null;
  [name: string]: unknown;
}

/** Walk up node_modules the way Node does, so nested copies are found too. */
function findPackageDir(name: string, fromDir: string): string {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dir === dirname(dir)) throw new Error(`${name} is not installed for ${fromDir}`);
  }
}

function packageDir(name: string): string {
  const cheerioDir = findPackageDir("cheerio", dirname(ownRequire.resolve("./domutils-compat.test.ts")));
  return name === "cheerio" ? cheerioDir : findPackageDir(name, cheerioDir);
}

function manifest(dir: string): { name: string; version: string } {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; version: string };
}

function loadDomUtils(parent: string): DomUtils {
  return createRequire(join(packageDir(parent), "package.json"))("domutils") as DomUtils;
}

function deeplyNested(depth: number): DomNode[] {
  const $ = cheerio.load("<a>".repeat(depth) + "end" + "</a>".repeat(depth), { xmlMode: true });
  return $.root().contents().toArray();
}

describe("patched domutils under cheerio", () => {
  it.each(CHEERIO_PACKAGES)("%s loads domutils 4.1 or later", (parent) => {
    let dir = findPackageDir("domutils", packageDir(parent));
    if (manifest(dir).name !== "domutils") dir = findPackageDir("domutils-v4", dir);
    const { name, version } = manifest(dir);
    const [major = 0, minor = 0] = version.split(".").map(Number);
    expect(name).toBe("domutils");
    expect(major > 4 || (major === 4 && minor >= 1), `${parent} loads domutils ${version}`).toBe(true);
  });

  it.each(CHEERIO_PACKAGES)("%s still gets the helpers domutils 4 removed", (parent) => {
    const domUtils = loadDomUtils(parent);
    for (const name of [
      "findOneChild", "hasChildren", "isCDATA", "isComment", "isDocument", "isTag", "isText",
    ]) {
      expect(typeof domUtils[name], name).toBe("function");
    }
  });

  it("survives deeply nested markup in the functions the advisories name", () => {
    const domUtils = loadDomUtils("cheerio");
    const nodes = deeplyNested(20_000);
    const never = (): boolean => false;
    expect(domUtils.textContent(nodes[0]!)).toBe("end");
    expect(domUtils.innerText(nodes[0]!)).toBe("end");
    expect(domUtils.findOne(never, nodes)).toBeNull();
    expect(domUtils.existsOne(never, nodes)).toBe(false);
    expect(domUtils.getElementById("missing", nodes)).toBeNull();
  });
});
