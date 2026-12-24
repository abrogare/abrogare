import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAst } from "vitest/node";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const VALID_STATUSES = new Set(["draft", "approved", "implemented", "superseded"]);
const REQUIRED_FRONTMATTER_KEYS = ["id", "title", "status", "lane", "created", "updated"];
const REQUIRED_HEADINGS = [
  "## Problem & Outcome",
  "## Non-Goals",
  "## Invariants Checked",
  "## Acceptance Criteria",
  "## Verification",
];
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidIsoDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() + 1 === month &&
    dt.getUTCDate() === day
  );
}

function toPosix(pathValue: string): string {
  return pathValue.replace(/\\/g, "/");
}

function stripHtmlComments(text: string): string {
  let result = "";
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("<!--", cursor);
    if (start === -1) {
      result += text.slice(cursor);
      break;
    }
    result += text.slice(cursor, start);
    const end = text.indexOf("-->", start + 4);
    if (end === -1) {
      break;
    }
    cursor = end + 3;
  }
  return result;
}

function stripMarkdownCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]+`/g, "");
}

function parseFrontmatter(content: string): {
  fields: Record<string, string>;
  body: string;
  errors: string[];
} {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    return { fields: {}, body: content, errors: ["missing YAML frontmatter opening '---'"] };
  }
  const endIdx = lines.slice(1).findIndex((line) => line.trim() === "---");
  if (endIdx < 0) {
    return { fields: {}, body: content, errors: ["missing YAML frontmatter closing '---'"] };
  }
  const fmLines = lines.slice(1, endIdx + 1);
  const fields: Record<string, string> = {};
  const errors: string[] = [];
  fmLines.forEach((raw, idx) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const match = /^([a-z][a-z0-9_-]*)\s*:(.*)$/i.exec(trimmed);
    if (!match) {
      errors.push(`malformed YAML frontmatter line ${idx + 2}: '${trimmed}'`);
      return;
    }
    const key = match[1]!.trim();
    let value = match[2]!.trim();
    if (
      (value.startsWith('"') && value.includes('"', 1)) ||
      (value.startsWith("'") && value.includes("'", 1))
    ) {
      const quote = value[0]!;
      const closing = value.indexOf(quote, 1);
      value = value.slice(1, closing);
    } else {
      const commentIdx = value.indexOf("#");
      if (commentIdx >= 0) {
        value = value.slice(0, commentIdx).trim();
      }
    }
    fields[key] = value;
  });
  return {
    fields,
    body: lines.slice(endIdx + 2).join("\n"),
    errors,
  };
}

function extractSection(body: string, heading: string): string | null {
  const lines = body.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line.trim() === heading);
  if (startIdx < 0) return null;
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i]!)) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx + 1, endIdx).join("\n");
}

function parseAcceptanceCriteria(section: string): Array<{ id: string; num: number; text: string }> {
  const clean = stripHtmlComments(section);
  const lines = clean.split(/\r?\n/);
  const criteria: Array<{ id: string; num: number; text: string }> = [];
  let current: { id: string; num: number; text: string } | null = null;

  for (const line of lines) {
    const startMatch = /^\s*-\s+(?:\*\*)?(AC-(\d+))(?::\*\*|\*\*:|:)\s*(.*)$/.exec(line);
    if (startMatch) {
      if (current) criteria.push(current);
      current = {
        id: startMatch[1]!,
        num: Number.parseInt(startMatch[2]!, 10),
        text: startMatch[3]!.trim(),
      };
      continue;
    }
    if (current) {
      if (/^\s*-\s+/.test(line) || line.trim() === "") {
        criteria.push(current);
        current = null;
      } else {
        current.text = `${current.text} ${line.trim()}`.trim();
      }
    }
  }
  if (current) criteria.push(current);
  return criteria;
}

type AstNode = { type: string; [key: string]: unknown };
type SpecFile = { relPath: string; content: string };

// Modifiers that still run the test. Anything else (skip, todo, fails, skipIf, runIf) is rejected.
const RUNNING_MODIFIERS = new Set(["each", "for", "concurrent", "sequential"]);
const NON_RUNNING_OPTIONS = new Set(["skip", "todo", "fails"]);
const SETUP_HOOKS = new Set(["beforeAll", "beforeEach", "aroundAll", "aroundEach"]);
const TEST_FUNCTIONS = new Set(["it", "test", "describe"]);
const FIRST_SPEC_WITHOUT_EXCEPTIONS = 29;
const VITEST_WORKSPACES = ["packages/core", "apps/web"];
const VITEST_COLLECTED_PATH = new RegExp(
  `^(?:${VITEST_WORKSPACES.join("|")})/src/(?:(?!node_modules/|\\.{1,2}/)[^/]+/)*[^/]+\\.test\\.ts$`,
);
// Stands in for the dynamic part of a title so digits on either side never join up.
const DYNAMIC = "\0";

function isNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";
}

function nodesIn(value: unknown): AstNode[] {
  return Array.isArray(value) ? value.filter(isNode) : [];
}

function someNode(value: unknown, matches: (node: AstNode) => boolean): boolean {
  if (Array.isArray(value)) return value.some((item) => someNode(item, matches));
  if (!isNode(value)) return false;
  return matches(value) || Object.values(value).some((child) => someNode(child, matches));
}

function isFunctionNode(node: AstNode | undefined): node is AstNode {
  return /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(node?.type ?? "");
}

/** Like someNode, but stays out of nested functions, whose code runs elsewhere or not at all. */
function someNodeInScope(value: unknown, matches: (node: AstNode) => boolean): boolean {
  if (Array.isArray(value)) return value.some((item) => someNodeInScope(item, matches));
  if (!isNode(value) || isFunctionNode(value)) return false;
  return matches(value) || Object.values(value).some((child) => someNodeInScope(child, matches));
}

/** True when a statement can leave its block early, so a test after it may never be registered. */
function mayLeaveBlock(value: unknown, insideLoop = false): boolean {
  if (Array.isArray(value)) return value.some((item) => mayLeaveBlock(item, insideLoop));
  if (!isNode(value) || isFunctionNode(value)) return false;
  if (value.type === "ReturnStatement" || value.type === "ThrowStatement") return true;
  if (value.type === "BreakStatement" || value.type === "ContinueStatement") return !insideLoop;
  const inLoop = insideLoop || /^(?:For|While|DoWhile)/.test(value.type);
  return Object.values(value).some((child) => mayLeaveBlock(child, inLoop));
}

function nameOf(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Identifier") return node.name as string;
  return node.type === "Literal" ? String(node.value) : undefined;
}

function titleText(node: AstNode | undefined): string {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral") {
    const expressions = nodesIn(node.expressions);
    return nodesIn(node.quasis)
      .map((quasi, idx) => {
        const text = (quasi.value as { cooked?: string }).cooked ?? DYNAMIC;
        return idx < expressions.length ? text + titleText(expressions[idx]) : text;
      })
      .join("");
  }
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    return titleText(node.left as AstNode) + titleText(node.right as AstNode);
  }
  return DYNAMIC;
}

function isEmptyArray(node: unknown): boolean {
  if (!isNode(node)) return false;
  if (/^TS(?:As|Satisfies)Expression$/.test(node.type)) return isEmptyArray(node.expression);
  return node.type === "ArrayExpression" && (node.elements as unknown[]).length === 0;
}

/** The name a call chain starts from: `it` for `it.concurrent.only` and `it.each(table)`. */
function baseName(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  return node.type === "Identifier" ? (node.name as string) : baseName(node.object ?? node.callee ?? node.tag);
}

/** Resolves `it`, `it.each(table)`, `describe.concurrent`, ... or null when it is not a running test call. */
function runningCallKind(callee: unknown): "test" | "describe" | null {
  if (!isNode(callee)) return null;
  if (callee.type === "Identifier") {
    if (callee.name === "it" || callee.name === "test") return "test";
    return callee.name === "describe" ? "describe" : null;
  }
  if (callee.type === "MemberExpression") {
    const modifier = callee.computed ? undefined : nameOf(callee.property);
    return modifier && RUNNING_MODIFIERS.has(modifier) ? runningCallKind(callee.object) : null;
  }
  if (callee.type === "CallExpression") {
    return isEmptyArray(nodesIn(callee.arguments)[0]) ? null : runningCallKind(callee.callee);
  }
  return callee.type === "TaggedTemplateExpression" ? runningCallKind(callee.tag) : null;
}

/** Vitest fills `%s` and `$name` in `each` and `for` titles, so those parts are dynamic too. */
function registeredTitle(call: AstNode): string {
  const title = titleText(nodesIn(call.arguments)[0]);
  const usesTable = isNode(call.callee) && /^(?:CallExpression|TaggedTemplateExpression)$/.test(call.callee.type);
  return usesTable ? title.replace(/%[a-zA-Z#$%]|\$[\w.]+/g, DYNAMIC) : title;
}

function optionsAllowRunning(options: AstNode): boolean {
  const isFalse = (value: unknown): boolean => isNode(value) && value.type === "Literal" && value.value === false;
  return nodesIn(options.properties).every(
    (prop) =>
      prop.type === "Property" &&
      !prop.computed &&
      (!NON_RUNNING_OPTIONS.has(nameOf(prop.key) ?? "skip") || isFalse(prop.value)),
  );
}

/** Maps every function and `const` declared exactly once in the file, so named callbacks and options resolve. */
function collectBindings(program: AstNode): ReadonlyMap<string, AstNode | null> {
  const bindings = new Map<string, AstNode | null>();
  const add = (id: unknown, value: unknown): void => {
    const name = nameOf(id);
    if (name) bindings.set(name, bindings.has(name) || !isNode(value) ? null : value);
  };
  someNode(program, (node) => {
    if (node.type === "FunctionDeclaration") add(node.id, node);
    if (node.type === "VariableDeclaration") {
      for (const { id, init } of nodesIn(node.declarations)) add(id, node.kind === "const" ? init : null);
    }
    return false;
  });
  return bindings;
}

function skipsItself(callback: AstNode): boolean {
  const destructuresSkip = (node: AstNode): boolean =>
    node.type === "ObjectPattern" && nodesIn(node.properties).some((prop) => nameOf(prop.key) === "skip");
  const context = nameOf(nodesIn(callback.params)[0]);
  return (
    someNode(callback.params, destructuresSkip) ||
    (context !== undefined &&
      someNode(
        callback.body,
        (node) =>
          (node.type === "MemberExpression" && nameOf(node.object) === context && nameOf(node.property) === "skip") ||
          (node.type === "VariableDeclarator" &&
            nameOf(node.init) === context &&
            isNode(node.id) &&
            destructuresSkip(node.id)),
      ))
  );
}

/**
 * Reads citations left to right: each AC-N belongs to the nearest `Spec NNN` before it. A dynamic
 * part could name another spec, so the spec must be stated again after it.
 */
function readCitations(title: string, inheritedSpec: string | undefined): { spec: string | undefined; cited: string[] } {
  let spec = inheritedSpec;
  const cited: string[] = [];
  for (const match of title.matchAll(/\b[Ss]pec\s+0*(\d+[a-z]?)(?![\w\0])|\bAC-(\d+)(?![\w\0])|\0/g)) {
    if (match[2] === undefined) spec = match[1];
    else if (spec) cited.push(`${spec} AC-${match[2]}`);
  }
  return { spec, cited };
}

/**
 * Walks only the places where Vitest is certain to register a test: top level, loops, and
 * describe callbacks. Conditions and helper functions are ignored, so they count as not running.
 */
function collectCitations(source: string): Set<string> {
  const found = new Set<string>();
  const program = parseAst(source, { lang: "ts" }) as unknown as AstNode;
  const bindings = collectBindings(program);
  // A file that redefines a test function may register nothing under its name.
  if ([...TEST_FUNCTIONS].some((name) => bindings.has(name))) return found;
  const deref = (node: AstNode | undefined): AstNode | undefined =>
    node?.type === "Identifier" ? (bindings.get(node.name as string) ?? undefined) : node;

  // One focused test makes Vitest skip every other test in the file.
  const isFocused = (node: AstNode): boolean => {
    if (!TEST_FUNCTIONS.has(baseName(node) ?? "")) return false;
    if (node.type === "MemberExpression") return nameOf(node.property) === "only";
    const options = node.type === "CallExpression" ? deref(nodesIn(node.arguments)[1]) : undefined;
    return options?.type === "ObjectExpression" && nodesIn(options.properties).some((prop) => nameOf(prop.key) === "only");
  };
  if (someNode(program, isFocused)) return found;

  const isSkippingHook = (call: AstNode): boolean => {
    if (call.type !== "CallExpression" || !SETUP_HOOKS.has(nameOf(call.callee) ?? "")) return false;
    const callback = deref(nodesIn(call.arguments)[0]);
    return !isFunctionNode(callback) || skipsItself(callback);
  };

  const visitCall = (call: AstNode, spec: string | undefined, inherited: readonly string[]): void => {
    const kind = runningCallKind(call.callee);
    if (!kind) return;
    const args = nodesIn(call.arguments);
    const second = deref(args[1]);
    const callback = second?.type === "ObjectExpression" && optionsAllowRunning(second) ? deref(args[2]) : second;
    if (!isFunctionNode(callback)) return;

    const own = readCitations(registeredTitle(call), spec);
    const cited = own.cited.length > 0 ? own.cited : inherited;
    if (kind === "describe") {
      // A describe that lists several criteria names a topic; each of its tests must cite its own.
      visit(callback.body, own.spec, cited.length === 1 ? cited : []);
    } else if (!skipsItself(callback)) {
      for (const citation of cited) found.add(citation);
    }
  };

  const visit = (node: unknown, spec: string | undefined, inherited: readonly string[]): void => {
    if (!isNode(node)) return;
    if (node.type === "Program" || node.type === "BlockStatement") {
      const statements = nodesIn(node.body);
      if (someNodeInScope(statements, isSkippingHook)) return;
      for (const statement of statements) {
        visit(statement, spec, inherited);
        if (mayLeaveBlock(statement)) return;
      }
    } else if (node.type === "ExpressionStatement") {
      visit(node.expression, spec, inherited);
    } else if (node.type === "ForOfStatement") {
      if (!isEmptyArray(node.right)) visit(node.body, spec, inherited);
    } else if (node.type === "CallExpression") {
      visitCall(node, spec, inherited);
    }
  };

  visit(program, undefined, []);
  return found;
}

const citationsBySource = new Map<string, Set<string>>();

function hasRunningTestFor(source: string, specId: string, acId: string): boolean {
  let citations = citationsBySource.get(source);
  if (!citations) {
    citations = collectCitations(source);
    citationsBySource.set(source, citations);
  }
  return citations.has(`${specId.replace(/^0+/, "")} ${acId}`);
}

/** Criteria from before Spec 029 that record a one-time run or a manual check, with the reason. */
const CRITERIA_WITHOUT_TESTS: ReadonlyMap<string, string> = new Map([
  ["002 AC-7", "Records a live run of four adapters against real broker sites, plus a docs sync"],
  ["011 AC-7", "Records a one-time review and a docs sync that includes the GitHub Wiki, which is outside this repository"],
  ["012 AC-9", "Records a live run against Google's reCAPTCHA demo page"],
]);

function mappedTestPaths(body: string, acId: string): string[] {
  const idPattern = new RegExp(`\\b${acId}\\b`);
  const paths = new Set<string>();
  for (const line of stripHtmlComments(extractSection(body, "## Verification") ?? "").split(/\r?\n/)) {
    if (!idPattern.test(line)) continue;
    for (const match of line.matchAll(/`([^`\s]+\.(?:test|spec)\.[cm]?[tj]sx?)`/g)) {
      paths.add(toPosix(match[1]!));
    }
  }
  return [...paths];
}

type MappingProblem = { message: string; excusable: boolean };

/** Only a missing test is excusable by the exception list; a bad path or unparsable file never is. */
function validateMappedTest(
  testRelPath: string,
  specId: string,
  acId: string,
  repoRoot: string,
): MappingProblem | null {
  const broken = (message: string): MappingProblem => ({ message, excusable: false });
  if (!VITEST_COLLECTED_PATH.test(testRelPath)) {
    return broken(`'${acId}' maps to '${testRelPath}', which Vitest does not collect`);
  }
  const testAbsPath = resolve(repoRoot, testRelPath);
  if (!existsSync(testAbsPath)) {
    return broken(`'${acId}' references missing test file '${testRelPath}'`);
  }
  try {
    if (hasRunningTestFor(readFileSync(testAbsPath, "utf8"), specId, acId)) return null;
  } catch (error) {
    return broken(
      `'${acId}' maps to '${testRelPath}', which does not parse: ${(error as Error).message.split("\n")[0]}`,
    );
  }
  return {
    message: `'${acId}' has no running test titled 'Spec ${specId} ${acId}' in '${testRelPath}'`,
    excusable: true,
  };
}

function findStaleExceptions(
  exceptions: ReadonlyMap<string, string>,
  specs: readonly SpecFile[],
  repoRoot: string,
): string[] {
  const parsed = specs.map(({ content }) => parseFrontmatter(content));
  const errors: string[] = [];
  for (const [key, reason] of exceptions) {
    const [specId = "", acId = ""] = key.split(" ");
    if (Number.parseInt(specId, 10) >= FIRST_SPEC_WITHOUT_EXCEPTIONS) {
      errors.push(`exception '${key}' is not allowed; Spec 029 and later need a running test`);
      continue;
    }
    if (!reason.trim()) {
      errors.push(`exception '${key}' needs a reason`);
      continue;
    }
    const spec = parsed.find(({ fields }) => fields.id === specId && fields.status === "implemented");
    const criteria = parseAcceptanceCriteria(extractSection(spec?.body ?? "", "## Acceptance Criteria") ?? "");
    if (!spec || !criteria.some((ac) => ac.id === acId)) {
      errors.push(`exception '${key}' matches no implemented criterion; remove it`);
      continue;
    }
    const paths = mappedTestPaths(spec.body, acId);
    if (paths.some((path) => validateMappedTest(path, specId, acId, repoRoot) === null)) {
      errors.push(`exception '${key}' now has a running test; remove it`);
    }
  }
  return errors;
}

function findDuplicateSpecIds(specs: readonly SpecFile[]): string[] {
  const firstPathById = new Map<string, string>();
  const errors: string[] = [];
  for (const { relPath, content } of specs) {
    const id = parseFrontmatter(content).fields.id;
    if (!id) continue;
    // Citations ignore leading zeros, so '099' and '0099' are the same spec.
    const key = id.replace(/^0+/, "");
    const firstPath = firstPathById.get(key);
    if (firstPath) errors.push(`spec id '${id}' is used by ${firstPath} and ${relPath}`);
    else firstPathById.set(key, relPath);
  }
  return errors;
}

export function validateSpecDocument(
  relPath: string,
  content: string,
  repoRoot: string,
  exceptions: ReadonlyMap<string, string> = CRITERIA_WITHOUT_TESTS,
): string[] {
  const normPath = toPosix(relPath);
  const errors: string[] = [];

  const { fields, body, errors: fmErrors } = parseFrontmatter(content);
  if (fmErrors.length > 0) {
    for (const fmErr of fmErrors) {
      errors.push(`${normPath}: ${fmErr}`);
    }
    if (Object.keys(fields).length === 0) return errors;
  }

  for (const key of REQUIRED_FRONTMATTER_KEYS) {
    if (!fields[key]) {
      errors.push(`${normPath}: missing required frontmatter field '${key}'`);
    }
  }

  const filenamePrefix = /(?:^|\/)(\d+[a-z]?)-[^/]*$/.exec(normPath)?.[1];
  if (fields.id && filenamePrefix && fields.id !== filenamePrefix) {
    errors.push(`${normPath}: frontmatter id '${fields.id}' does not match filename prefix '${filenamePrefix}'`);
  }

  const status = fields.status ?? "";
  if (status && !VALID_STATUSES.has(status)) {
    errors.push(`${normPath}: invalid status '${status}'`);
  }
  if (fields.lane && fields.lane !== "full") {
    errors.push(`${normPath}: invalid lane '${fields.lane}' (expected 'full')`);
  }
  if (fields.created && !isValidIsoDate(fields.created)) {
    errors.push(`${normPath}: created date '${fields.created}' must be a valid YYYY-MM-DD date`);
  }
  if (fields.updated && !isValidIsoDate(fields.updated)) {
    errors.push(`${normPath}: updated date '${fields.updated}' must be a valid YYYY-MM-DD date`);
  }

  const isArchived = normPath.startsWith("specs/archive/");
  const isActive = normPath.startsWith("specs/") && !isArchived;
  if (isActive && (status === "implemented" || status === "superseded")) {
    errors.push(
      `${normPath}: active specs/ file has status '${status}' — archive it to specs/archive/ before merge`,
    );
  }
  if (isArchived && (status === "draft" || status === "approved")) {
    errors.push(
      `${normPath}: specs/archive/ file has active status '${status}' — active specs belong in specs/`,
    );
  }

  for (const heading of REQUIRED_HEADINGS) {
    if (extractSection(body, heading) === null) {
      errors.push(`${normPath}: missing required section '${heading}'`);
    }
  }

  const bodyProse = stripMarkdownCode(stripHtmlComments(body));
  if (
    (status === "approved" || status === "implemented") &&
    /\[(?:OPEN:|NEEDS CLARIFICATION)/i.test(bodyProse)
  ) {
    errors.push(
      `${normPath}: unresolved [OPEN: ...] or [NEEDS CLARIFICATION] marker in '${status}' spec`,
    );
  }

  const acSection = extractSection(body, "## Acceptance Criteria");
  const criteria = acSection ? parseAcceptanceCriteria(acSection) : [];
  if (criteria.length === 0) {
    errors.push(`${normPath}: must declare at least one numbered AC-N acceptance criterion`);
  } else {
    const seen = new Set<string>();
    criteria.forEach((ac, idx) => {
      if (seen.has(ac.id)) {
        errors.push(`${normPath}: duplicate criterion '${ac.id}'`);
      }
      seen.add(ac.id);
      if (ac.num !== idx + 1) {
        errors.push(`${normPath}: expected sequential 'AC-${idx + 1}' but found '${ac.id}'`);
      }
      if (!/\bSHALL(?:\s+NOT)?\b/.test(stripMarkdownCode(ac.text))) {
        errors.push(
          `${normPath}: '${ac.id}' must use prescriptive EARS wording containing 'SHALL' or 'SHALL NOT'`,
        );
      }
    });
  }

  if (status === "implemented") {
    const specId = fields.id ?? "";
    for (const ac of criteria) {
      const testPaths = mappedTestPaths(body, ac.id);
      if (testPaths.length === 0) {
        errors.push(
          `${normPath}: implemented criterion '${ac.id}' has no mapped test file in ## Verification`,
        );
        continue;
      }
      for (const testRelPath of testPaths) {
        const problem = validateMappedTest(testRelPath, specId, ac.id, repoRoot);
        if (problem && !(problem.excusable && exceptions.has(`${specId} ${ac.id}`))) {
          errors.push(`${normPath}: ${problem.message}`);
        }
      }
    }
  }

  return errors;
}

function listLiveSpecFiles(repoRoot: string): string[] {
  const results: string[] = [];
  const specsDir = resolve(repoRoot, "specs");
  if (existsSync(specsDir)) {
    for (const entry of readdirSync(specsDir).sort()) {
      if (!entry.endsWith(".md") || entry === "README.md") continue;
      results.push(`specs/${entry}`);
    }
  }
  const archiveDir = resolve(repoRoot, "specs/archive");
  if (existsSync(archiveDir)) {
    for (const entry of readdirSync(archiveDir).sort()) {
      if (!entry.endsWith(".md")) continue;
      results.push(`specs/archive/${entry}`);
    }
  }
  return results;
}

function makeSampleSpec(overrides: Partial<Record<string, string>> = {}): string {
  const status = overrides.status ?? "approved";
  const acBody =
    overrides.acBody ??
    "- **AC-1:** WHEN a valid request runs, THE SYSTEM SHALL return status ok.";
  const openQuestions = overrides.openQuestions ?? "- None.";
  const verification =
    overrides.verification ??
    "| AC-1 | `packages/core/src/spec-harness.test.ts` | unit + live check |";

  return [
    "---",
    'id: "099"',
    'title: "Sample spec"',
    `status: ${status}`,
    "lane: full",
    'created: "2026-12-15"',
    'updated: "2026-12-15"',
    "---",
    "",
    "## Problem & Outcome",
    "- Problem and outcome.",
    "",
    "## Non-Goals",
    "- Out of scope.",
    "",
    "## Invariants Checked",
    "- [x] All checked.",
    "",
    "## Acceptance Criteria",
    acBody,
    "",
    "## Open Questions",
    openQuestions,
    "",
    "## Verification",
    "| Criterion | Test File | Independent / Live Oracle |",
    "| --- | --- | --- |",
    verification,
  ].join("\n");
}

describe("spec-first SDD contract harness", () => {
  it("Spec 001 AC-5: validates frontmatter fields and enforces active specs/ vs specs/archive/ lifecycle", () => {
    expect(
      validateSpecDocument("specs/099-sample.md", makeSampleSpec({ status: "draft" }), REPO_ROOT),
    ).toEqual([]);

    const misfiledImplemented = validateSpecDocument(
      "specs/099-sample.md",
      makeSampleSpec({ status: "implemented" }),
      REPO_ROOT,
    );
    expect(misfiledImplemented).toContain(
      "specs/099-sample.md: active specs/ file has status 'implemented' — archive it to specs/archive/ before merge",
    );

    const misfiledDraft = validateSpecDocument(
      "specs/archive/099-sample.md",
      makeSampleSpec({ status: "draft" }),
      REPO_ROOT,
    );
    expect(misfiledDraft).toContain(
      "specs/archive/099-sample.md: specs/archive/ file has active status 'draft' — active specs belong in specs/",
    );

    const missingFrontmatter = validateSpecDocument("specs/099-bad.md", "# No frontmatter", REPO_ROOT);
    expect(missingFrontmatter).toEqual([
      "specs/099-bad.md: missing YAML frontmatter opening '---'",
    ]);

    const badDateAndLine = validateSpecDocument(
      "specs/099-bad-fm.md",
      makeSampleSpec({ status: "draft" })
        .replace('created: "2026-12-15"', 'created: "2026-02-30"\nnot a yaml pair'),
      REPO_ROOT,
    );
    expect(badDateAndLine).toContain(
      "specs/099-bad-fm.md: malformed YAML frontmatter line 7: 'not a yaml pair'",
    );
    expect(badDateAndLine).toContain(
      "specs/099-bad-fm.md: created date '2026-02-30' must be a valid YYYY-MM-DD date",
    );
  });

  it("Spec 001 AC-6: enforces EARS SHALL/SHALL NOT wording and blocks unresolved [OPEN:] markers on approved/implemented specs", () => {
    const weakCriteria = validateSpecDocument(
      "specs/099-weak.md",
      makeSampleSpec({
        status: "draft",
        acBody: "- **AC-1:** Maybe the UI could show a tooltip mentioning `SHALL` in backticks.",
      }),
      REPO_ROOT,
    );
    expect(weakCriteria).toContain(
      "specs/099-weak.md: 'AC-1' must use prescriptive EARS wording containing 'SHALL' or 'SHALL NOT'",
    );

    const openAllowedInDraft = validateSpecDocument(
      "specs/099-open.md",
      makeSampleSpec({
        status: "draft",
        openQuestions: "- [OPEN: Confirm timeout budget with maintainer]",
      }),
      REPO_ROOT,
    );
    expect(openAllowedInDraft).toEqual([]);

    const openBlockedInApproved = validateSpecDocument(
      "specs/099-open.md",
      makeSampleSpec({
        status: "approved",
        openQuestions: "- [OPEN: Confirm timeout budget with maintainer]",
      }),
      REPO_ROOT,
    );
    expect(openBlockedInApproved).toContain(
      "specs/099-open.md: unresolved [OPEN: ...] or [NEEDS CLARIFICATION] marker in 'approved' spec",
    );

    const quotedMentionAllowed = validateSpecDocument(
      "specs/099-quoted.md",
      makeSampleSpec({
        status: "approved",
        acBody:
          "- **AC-1:** WHEN validated, THE SYSTEM SHALL reject unquoted `[OPEN:` markers in prose.",
      }),
      REPO_ROOT,
    );
    expect(quotedMentionAllowed).toEqual([]);
  });

  it("Spec 001 AC-7: enforces deterministic AC-N to existing test-file traceability for implemented specs", () => {
    const missingMap = validateSpecDocument(
      "specs/archive/099-unmapped.md",
      makeSampleSpec({
        status: "implemented",
        verification: "| AC-9 | `packages/core/src/spec-harness.test.ts` | wrong id |",
      }),
      REPO_ROOT,
    );
    expect(missingMap).toContain(
      "specs/archive/099-unmapped.md: implemented criterion 'AC-1' has no mapped test file in ## Verification",
    );

    const ghostFile = validateSpecDocument(
      "specs/archive/099-ghost.md",
      makeSampleSpec({
        status: "implemented",
        verification: "| AC-1 | `packages/core/src/does-not-exist.test.ts` | ghost |",
      }),
      REPO_ROOT,
    );
    expect(ghostFile).toContain(
      "specs/archive/099-ghost.md: 'AC-1' references missing test file 'packages/core/src/does-not-exist.test.ts'",
    );

    const uncitedTest = validateSpecDocument(
      "specs/archive/099-uncited.md",
      makeSampleSpec({
        status: "implemented",
        acBody: [
          "- **AC-1:** WHEN checked, THE SYSTEM SHALL verify citation.",
          "- **AC-2:** WHEN unchecked, THE SYSTEM SHALL catch missing citation.",
        ].join("\n"),
        verification: [
          "| AC-1 | `packages/core/src/repo-hygiene.test.ts` | missing AC-1 in file |",
          "| AC-2 | `packages/core/src/repo-hygiene.test.ts` | missing AC-2 in file |",
        ].join("\n"),
      }),
      REPO_ROOT,
    );
    expect(uncitedTest).toContain(
      "specs/archive/099-uncited.md: 'AC-1' has no running test titled 'Spec 099 AC-1' in 'packages/core/src/repo-hygiene.test.ts'",
    );
  });

  it("Spec 001 AC-5, AC-6, AC-7, Spec 029 AC-1, AC-5, AC-6: ships required templates and validates every live and archived spec in the repository", () => {
    expect(existsSync(resolve(REPO_ROOT, "specs/README.md"))).toBe(true);
    expect(existsSync(resolve(REPO_ROOT, "specs/_templates/change.md"))).toBe(true);
    expect(existsSync(resolve(REPO_ROOT, "specs/_templates/bug.md"))).toBe(true);

    const specFiles = listLiveSpecFiles(REPO_ROOT);
    expect(specFiles.length).toBeGreaterThanOrEqual(1);
    const specs = specFiles.map((relPath) => ({
      relPath,
      content: readFileSync(resolve(REPO_ROOT, relPath), "utf8"),
    }));
    const allErrors = [
      ...specs.flatMap(({ relPath, content }) => validateSpecDocument(relPath, content, REPO_ROOT)),
      ...findDuplicateSpecIds(specs),
      ...findStaleExceptions(CRITERIA_WITHOUT_TESTS, specs, REPO_ROOT),
    ];
    expect(allErrors, allErrors.join("\n")).toEqual([]);
  });

  describe("Spec 029: spec-qualified traceability", () => {
    const cites = (source: string, specId = "024", acId = "AC-3"): boolean =>
      hasRunningTestFor(source, specId, acId);

    it.each([
      ["a test title", `it("Spec 024 AC-3: works", () => { expect(1).toBe(1); });`],
      ["a trailing citation", `it("works (Spec 024 AC-3)", () => {});`],
      ["one of several criteria", `it("Spec 024 AC-1, AC-3: works", () => {});`],
      ["one of several specs", `it("Spec 003 AC-1, Spec 024 AC-3: works", () => {});`],
      ["a describe that names the spec", `describe("Spec 024", () => { it("AC-3: works", () => {}); });`],
      ["a describe that names one criterion", `describe("Spec 024 AC-3", () => { it("works", () => {}); });`],
      ["nested describes", `describe("Spec 24", () => { describe("AC-3", () => { it("works", () => {}); }); });`],
      ["an each table", `it.each([[1], [2]])("Spec 024 AC-3: row %i", (n: number) => { expect(n).toBe(n); });`],
      ["a loop", "for (const k of ['a']) { it(`Spec 024 AC-3: ${k}`, async () => {}); }"],
      ["a joined title", `it("Spec 024 " + "AC-3: works", () => {});`],
      ["a named callback", `const checkIt = () => {}; it("Spec 024 AC-3: works", checkIt);`],
      ["a named callback with a timeout", `function checkIt() {} it("Spec 024 AC-3: works", checkIt, 5_000);`],
      ["a named describe callback", `function suite() { it("AC-3: works", () => {}); } describe("Spec 024", suite);`],
      ["a timeout option", `it("Spec 024 AC-3: works", { timeout: 5_000 }, () => {});`],
      ["an option that turns skipping off", `it("Spec 024 AC-3: works", { skip: false }, () => {});`],
      ["named options", `const options = { timeout: 5_000 }; it("Spec 024 AC-3: works", options, () => {});`],
      ["a literal inside a template", "it(`Spec ${\"024\"} AC-3: works`, () => {});"],
      ["a test after a loop that uses continue", `for (const k of ["a"]) { if (k) continue; } it("Spec 024 AC-3: works", () => {});`],
      ["a test beside a describe whose hook skips", `describe("x", () => { beforeEach((ctx) => ctx.skip()); }); it("Spec 024 AC-3: works", () => {});`],
    ])("AC-1: accepts a running test cited through %s", (_name, source) => {
      expect(cites(source)).toBe(true);
    });

    it("AC-1: a test that names its own criterion does not also earn its describe's", () => {
      const source = `describe("Spec 024 AC-3", () => { it("AC-2: works", () => {}); });`;
      expect(cites(source, "024", "AC-2")).toBe(true);
      expect(cites(source, "024", "AC-3")).toBe(false);
    });

    it("AC-1: a describe listing several criteria sets only the spec", () => {
      const source = `describe("Suite (Spec 024 AC-2, AC-3)", () => { it("AC-2: works", () => {}); });`;
      expect(cites(source, "024", "AC-2")).toBe(true);
      expect(cites(source, "024", "AC-3")).toBe(false);
    });

    it.each([
      ["deleted", `it("Spec 024 AC-1: other", () => {});`],
      ["in a line comment", `// it("Spec 024 AC-3: works", () => {});`],
      ["in a block comment", `/* it("Spec 024 AC-3: works", () => {}); */`],
      ["only named in a comment inside another test", `it("other", () => { /* Spec 024 AC-3 */ });`],
      ["only named in a string", `const note = "Spec 024 AC-3"; it("other", () => { expect(note).toBeTruthy(); });`],
      ["skipped", `it.skip("Spec 024 AC-3: works", () => {});`],
      ["skipped with each", `it.skip.each([[1]])("Spec 024 AC-3: works", () => {});`],
      ["a todo", `it.todo("Spec 024 AC-3: works");`],
      ["missing a callback", `it("Spec 024 AC-3: works");`],
      ["expected to fail", `it.fails("Spec 024 AC-3: works", () => {});`],
      ["skipped by option", `it("Spec 024 AC-3: works", { skip: true }, () => {});`],
      ["skipped by its context", `it("Spec 024 AC-3: works", (ctx) => { ctx.skip(); });`],
      ["skipped by a destructured context", `it("Spec 024 AC-3: works", ({ skip }) => { skip(); });`],
      ["conditional through skipIf", `it.skipIf(process.env.CI)("Spec 024 AC-3: works", () => {});`],
      ["conditional through runIf", `it.runIf(process.env.LIVE)("Spec 024 AC-3: works", () => {});`],
      ["inside an if", `if (process.env.LIVE) { it("Spec 024 AC-3: works", () => {}); }`],
      ["behind a logical operator", `process.env.LIVE && it("Spec 024 AC-3: works", () => {});`],
      ["inside an uncalled function", `function later() { it("Spec 024 AC-3: works", () => {}); }`],
      ["inside an uncalled arrow function", `const later = () => { it("Spec 024 AC-3: works", () => {}); };`],
      ["inside a skipped describe", `describe.skip("Spec 024", () => { it("AC-3: works", () => {}); });`],
      ["nested under a skipped describe", `describe.skip("x", () => { describe("Spec 024", () => { it("AC-3", () => {}); }); });`],
      ["given an empty each table", `it.each([])("Spec 024 AC-3: works", () => {});`],
      ["only a describe with no tests", `describe("Spec 024 AC-3", () => {});`],
      ["a todo by option with no callback", `it("Spec 024 AC-3: works", { todo: true });`],
      ["skipped by option with no callback", `it("Spec 024 AC-3: works", { skip: true });`],
      ["given undefined as its callback", `it("Spec 024 AC-3: works", undefined);`],
      ["given options it cannot read", `const options = { todo: true }; it("Spec 024 AC-3: works", options);`],
      ["skipped by a file hook", `beforeEach(({ skip }) => { skip(); }); it("Spec 024 AC-3: works", () => {});`],
      ["skipped by a later describe hook", `describe("Spec 024", () => { it("AC-3", () => {}); beforeEach((ctx) => ctx.skip()); });`],
      ["inside a describe skipped by option", `describe("Spec 024", { skip: true }, () => { it("AC-3: works", () => {}); });`],
      ["skipped because another test is focused", `it.only("other", () => {}); it("Spec 024 AC-3: works", () => {});`],
      ["skipped because a concurrent test is focused", `it.concurrent.only("other", () => {}); it("Spec 024 AC-3: works", () => {});`],
      ["skipped because another test is focused by option", `it("other", { only: true }, () => {}); it("Spec 024 AC-3: works", () => {});`],
      ["skipped by a hook inside an if", `if (process.env.CI) { beforeEach((ctx) => ctx.skip()); } it("Spec 024 AC-3: works", () => {});`],
      ["skipped by a hook inside a loop", `for (const k of ["a"]) { beforeEach((ctx) => ctx.skip(k)); } it("Spec 024 AC-3: works", () => {});`],
      ["after a conditional return", `describe("Spec 024", () => { if (process.env.CI) return; it("AC-3: works", () => {}); });`],
      ["after a conditional continue", "for (const k of ['a']) { if (k) continue; it(`Spec 024 AC-3: ${k}`, () => {}); }"],
      ["in a loop over a typed empty array", "for (const k of [] as string[]) { it(`Spec 024 AC-3: ${k}`, () => {}); }"],
      ["registered by a local function named it", `describe("Spec 024", () => { const it = test.skip; it("AC-3: works", () => {}); });`],
    ])("AC-2: rejects a citation that is %s", (_name, source) => {
      expect(cites(source)).toBe(false);
    });

    it.each([
      ["another spec", `it("Spec 003 AC-3: works", () => {});`],
      ["no spec", `it("AC-3: works", () => {});`],
      ["a spec named after the criterion", `it("AC-3 (Spec 024): works", () => {});`],
      ["a longer criterion number", `it("Spec 024 AC-30: works", () => {});`],
      ["a lettered sibling spec", `it("Spec 024b AC-3: works", () => {});`],
      ["a spec overridden by a nearer one", `describe("Spec 024", () => { it("Spec 003 AC-3: works", () => {}); });`],
      ["a number an each row can extend", `it.each(["0"])("Spec 024 AC-3%s: works", (s) => { expect(s).toBe("0"); });`],
      ["a number an each field can extend", `it.each([{ n: 0 }])("Spec 024 AC-3$n: works", ({ n }) => { expect(n).toBe(0); });`],
      ["a spec an each row can replace", `it.each(["Spec 003"])("Spec 024 %s AC-3: works", (s) => { expect(s).toBeTruthy(); });`],
    ])("AC-3: rejects a citation of %s", (_name, source) => {
      expect(cites(source)).toBe(false);
    });

    it("AC-2, AC-3: names the spec, criterion, and file when no running test qualifies", () => {
      const errors = validateSpecDocument(
        "specs/archive/099-sample.md",
        makeSampleSpec({
          status: "implemented",
          verification: "| AC-1 | `packages/core/src/builtin-solver.test.ts` | cites other specs' AC-1 |",
        }),
        REPO_ROOT,
      );
      expect(errors).toEqual([
        "specs/archive/099-sample.md: 'AC-1' has no running test titled 'Spec 099 AC-1' in 'packages/core/src/builtin-solver.test.ts'",
      ]);
    });

    it("AC-4: rejects mapped files that Vitest does not collect", () => {
      for (const workspace of VITEST_WORKSPACES) {
        expect(readFileSync(resolve(REPO_ROOT, workspace, "vitest.config.ts"), "utf8")).toContain(
          'include: ["src/**/*.test.ts"]',
        );
      }
      for (const path of [
        "packages/core/test/a.test.ts",
        "packages/core/src/a.spec.ts",
        "packages/core/src/a.test.mts",
        "packages/core/src/a.test.tsx",
        "packages/core/src/node_modules/a.test.ts",
        "packages/not-a-workspace/src/a.test.ts",
        "scripts/a.test.ts",
      ]) {
        const errors = validateSpecDocument(
          "specs/archive/099-sample.md",
          makeSampleSpec({ status: "implemented", verification: `| AC-1 | \`${path}\` | not collected |` }),
          REPO_ROOT,
        );
        expect(errors).toEqual([
          `specs/archive/099-sample.md: 'AC-1' maps to '${path}', which Vitest does not collect`,
        ]);
      }
    });

    it("AC-5: accepts only listed older criteria without a test, and rejects stale or new entries", () => {
      const relPath = "specs/archive/007-sample.md";
      const content = makeSampleSpec({
        status: "implemented",
        verification: "| AC-1 | `packages/core/src/repo-hygiene.test.ts` | process record |",
      }).replace('id: "099"', 'id: "007"');
      const listed = new Map([["007 AC-1", "Records a one-time run"]]);

      expect(validateSpecDocument(relPath, content, REPO_ROOT, new Map())).toHaveLength(1);
      expect(validateSpecDocument(relPath, content, REPO_ROOT, listed)).toEqual([]);
      expect(findStaleExceptions(listed, [{ relPath, content }], REPO_ROOT)).toEqual([]);

      expect(findStaleExceptions(new Map([["007 AC-2", "x"]]), [{ relPath, content }], REPO_ROOT)).toEqual([
        "exception '007 AC-2' matches no implemented criterion; remove it",
      ]);
      const covered = makeSampleSpec({
        status: "implemented",
        acBody: "- **AC-1:** THE SYSTEM SHALL a.\n- **AC-2:** THE SYSTEM SHALL b.\n- **AC-3:** THE SYSTEM SHALL c.",
        verification: "| AC-1, AC-2, AC-3 | `packages/core/src/brokers/anti-enrichment.test.ts` | covered |",
      }).replace('id: "099"', 'id: "011"');
      expect(
        findStaleExceptions(
          new Map([["011 AC-3", "x"]]),
          [{ relPath: "specs/archive/011-sample.md", content: covered }],
          REPO_ROOT,
        ),
      ).toEqual(["exception '011 AC-3' now has a running test; remove it"]);
      const partlyCovered = covered.replace(
        "`packages/core/src/brokers/anti-enrichment.test.ts`",
        "`packages/core/src/brokers/anti-enrichment.test.ts`, `packages/core/src/repo-hygiene.test.ts`",
      );
      expect(
        findStaleExceptions(
          new Map([["011 AC-3", "x"]]),
          [{ relPath: "specs/archive/011-sample.md", content: partlyCovered }],
          REPO_ROOT,
        ),
      ).toEqual(["exception '011 AC-3' now has a running test; remove it"]);
      expect(findStaleExceptions(new Map([["029 AC-1", "x"]]), [], REPO_ROOT)).toEqual([
        "exception '029 AC-1' is not allowed; Spec 029 and later need a running test",
      ]);
      expect(findStaleExceptions(new Map([["007 AC-1", " "]]), [{ relPath, content }], REPO_ROOT)).toEqual([
        "exception '007 AC-1' needs a reason",
      ]);
    });

    it("AC-6: rejects a spec id that differs from its filename or is used twice", () => {
      expect(validateSpecDocument("specs/098-sample.md", makeSampleSpec(), REPO_ROOT)).toEqual([
        "specs/098-sample.md: frontmatter id '099' does not match filename prefix '098'",
      ]);
      const content = makeSampleSpec();
      expect(
        findDuplicateSpecIds([
          { relPath: "specs/099-a.md", content },
          { relPath: "specs/archive/099-b.md", content },
        ]),
      ).toEqual(["spec id '099' is used by specs/099-a.md and specs/archive/099-b.md"]);
      expect(
        findDuplicateSpecIds([
          { relPath: "specs/099-a.md", content },
          { relPath: "specs/0099-b.md", content: content.replace('id: "099"', 'id: "0099"') },
        ]),
      ).toEqual(["spec id '0099' is used by specs/099-a.md and specs/0099-b.md"]);
    });

    it("AC-7: documents the title format wherever contributors look for it", () => {
      for (const doc of [
        "AGENTS.md",
        "CONTRIBUTING.md",
        "docs/AI_SDLC.md",
        "specs/README.md",
        "specs/_templates/change.md",
        "specs/_templates/bug.md",
        ".github/pull_request_template.md",
      ]) {
        expect(readFileSync(resolve(REPO_ROOT, doc), "utf8"), doc).toContain("Spec NNN AC-N");
      }
    });
  });
});
