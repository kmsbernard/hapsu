/**
 * A2: every test the repo owns runs in ci.yml, or is allowlisted with a reason and expires_when.
 *
 * Decisions the spec does not spell out:
 * - `expires_when` is a non-empty condition (when the entry may be deleted), not a calendar date.
 *   A covered test that is still allowlisted is stale and fails, so the entry cannot outlive the gap.
 * - A workspace `test` script is covered when a ci.yml step runs `pnpm test` / `pnpm run test`
 *   and the root script is `pnpm -r test` (or `--recursive`). The root script itself is covered
 *   by that step. A package outside pnpm-workspace.yaml is not.
 * - `pnpm --filter <pkg> test` covers that package's `test` script only.
 * - A `test_*.py` / `*_test.py` file is covered when a step, or a package script that step runs,
 *   names the file or a parent directory (path-segment boundary, not a string prefix).
 * - `.venv`, `node_modules`, and other dependency trees are not tests the repo owns.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

export const CI_ALLOWLIST_REL = "packages/checks/ci-allowlist.json";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".vitest-reports",
  ".skip-guard-fixture",
  "stage",
]);

export interface PackageInfo {
  readonly packageJson: string;
  readonly dir: string;
  readonly name: string;
  readonly workspace: boolean;
  readonly scripts: Readonly<Record<string, string>>;
}

export interface AllowScript {
  readonly package: string;
  readonly reason: string;
  readonly expires_when: string;
}

export interface AllowFile {
  readonly path: string;
  readonly reason: string;
  readonly expires_when: string;
}

export interface CiAllowlist {
  readonly scripts: readonly AllowScript[];
  readonly files: readonly AllowFile[];
  readonly invalid: readonly string[];
}

export interface CoverageInput {
  readonly packages: readonly PackageInfo[];
  readonly pythonFiles: readonly string[];
  readonly steps: readonly { readonly run?: string }[];
  readonly allowlist: CiAllowlist;
}

export interface CoverageProblem {
  readonly kind: "uncovered-script" | "uncovered-file" | "stale-script" | "stale-file" | "invalid";
  readonly id: string;
  readonly detail: string;
}

interface FilterInvocation {
  readonly selector: string;
  readonly script: string;
}

interface ExecutedCommand {
  readonly command: string;
  readonly cwd: string;
}

export function vitestReportFilename(packageName: string): string {
  return `${packageName.replace(/^@/, "").replaceAll("/", "-")}.json`;
}

export function packagesWithVitestTest(packages: readonly PackageInfo[]): PackageInfo[] {
  return packages.filter((pkg) => pkg.scripts.test?.includes("vitest") === true);
}

export function parseCiAllowlist(body: unknown): CiAllowlist {
  const invalid: string[] = [];
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { scripts: [], files: [], invalid: ["ci allowlist must be an object"] };
  }
  const record = body as { scripts?: unknown; files?: unknown };
  const scripts = readAllowEntries(record.scripts, "scripts", "package", invalid).map((entry) => ({
    package: entry.id,
    reason: entry.reason,
    expires_when: entry.expires_when,
  }));
  const files = readAllowEntries(record.files, "files", "path", invalid).map((entry) => ({
    path: entry.id,
    reason: entry.reason,
    expires_when: entry.expires_when,
  }));
  return { scripts, files, invalid };
}

export function evaluateCoverage(input: CoverageInput): CoverageProblem[] {
  const problems: CoverageProblem[] = [];
  for (const message of input.allowlist.invalid) {
    problems.push({ kind: "invalid", id: "ci-allowlist", detail: message });
  }

  const scriptCovered = new Set<string>();
  for (const pkg of input.packages) {
    if (typeof pkg.scripts.test !== "string") continue;
    if (isTestScriptCovered(pkg, input)) scriptCovered.add(pkg.packageJson);
  }

  const allowedScripts = new Set(input.allowlist.scripts.map((entry) => entry.package));
  for (const pkg of input.packages) {
    if (typeof pkg.scripts.test !== "string") continue;
    const covered = scriptCovered.has(pkg.packageJson);
    const allowed = allowedScripts.has(pkg.packageJson);
    if (!covered && !allowed) {
      problems.push({
        kind: "uncovered-script",
        id: pkg.packageJson,
        detail: `${pkg.packageJson} test script is not run from ci.yml`,
      });
    }
  }
  for (const entry of input.allowlist.scripts) {
    const pkg = input.packages.find((item) => item.packageJson === entry.package);
    const hasTest = typeof pkg?.scripts.test === "string";
    if (!hasTest || scriptCovered.has(entry.package)) {
      problems.push({
        kind: "stale-script",
        id: entry.package,
        detail: hasTest
          ? `${entry.package} is already run from ci.yml`
          : `${entry.package} is not a package test script`,
      });
    }
  }

  const commands = executedCommands(input);
  const fileCovered = new Set(
    input.pythonFiles.filter((file) => commands.some((cmd) => commandCoversFile(cmd, file))),
  );
  const allowedFiles = new Set(input.allowlist.files.map((entry) => entry.path));
  for (const file of input.pythonFiles) {
    if (!fileCovered.has(file) && !allowedFiles.has(file)) {
      problems.push({
        kind: "uncovered-file",
        id: file,
        detail: `${file} is not run from ci.yml`,
      });
    }
  }
  for (const entry of input.allowlist.files) {
    const exists = input.pythonFiles.includes(entry.path);
    if (!exists || fileCovered.has(entry.path)) {
      problems.push({
        kind: "stale-file",
        id: entry.path,
        detail: exists
          ? `${entry.path} is already run from ci.yml`
          : `${entry.path} is not a python test file`,
      });
    }
  }

  return problems.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

export function loadCoverageInput(root: string): CoverageInput {
  const allowPath = path.join(root, CI_ALLOWLIST_REL);
  const allowlist = parseCiAllowlist(JSON.parse(readFileSync(allowPath, "utf8")));
  return {
    packages: loadPackages(root),
    pythonFiles: loadPythonTests(root),
    steps: loadCiSteps(root),
    allowlist,
  };
}

export function loadPackages(root: string): PackageInfo[] {
  const patterns = workspacePatterns(root);
  const packages: PackageInfo[] = [];
  for (const rel of walk(
    root,
    (file) => file.endsWith("/package.json") || file === "package.json",
  )) {
    const body = JSON.parse(readFileSync(path.join(root, rel), "utf8")) as unknown;
    const dir = packageDir(rel);
    packages.push({
      packageJson: rel,
      dir,
      name: readName(body, rel),
      workspace: patterns.some((pattern) => globMatch(pattern, dir)),
      scripts: readScripts(body),
    });
  }
  return packages.sort((a, b) => a.packageJson.localeCompare(b.packageJson));
}

function isTestScriptCovered(pkg: PackageInfo, input: CoverageInput): boolean {
  const root = input.packages.find((item) => item.packageJson === "package.json");
  const rootScript = root?.scripts.test ?? "";
  const rootRan = input.steps.some((step) => step.run !== undefined && coversRootTest(step.run));
  if (pkg.packageJson === "package.json" && rootRan) return true;
  if (pkg.workspace && rootRan && isRecursiveTest(rootScript)) return true;
  for (const step of input.steps) {
    if (!step.run) continue;
    for (const invocation of filterInvocations(step.run)) {
      if (invocation.script === "test" && selectorMatches(pkg, invocation.selector)) return true;
    }
  }
  return false;
}

function executedCommands(input: CoverageInput): ExecutedCommand[] {
  const commands: ExecutedCommand[] = [];
  const root = input.packages.find((item) => item.packageJson === "package.json");
  const rootScript = root?.scripts.test ?? "";
  let rootRan = false;
  for (const step of input.steps) {
    if (!step.run) continue;
    commands.push({ command: step.run, cwd: "" });
    if (coversRootTest(step.run)) rootRan = true;
    for (const invocation of filterInvocations(step.run)) {
      const pkg = input.packages.find((item) => selectorMatches(item, invocation.selector));
      const body = pkg?.scripts[invocation.script];
      if (pkg && body) commands.push({ command: body, cwd: pkg.dir });
    }
  }
  if (rootRan && isRecursiveTest(rootScript)) {
    for (const pkg of input.packages) {
      if (!pkg.workspace || typeof pkg.scripts.test !== "string") continue;
      commands.push({ command: pkg.scripts.test, cwd: pkg.dir });
    }
  }
  return commands;
}

function coversRootTest(run: string): boolean {
  return run.split(/\n|&&|\|\||;/).some((segment) => {
    const trimmed = segment.trim();
    if (!/(?:^|\s)pnpm(?:\s+run)?\s+test(?:\s|$)/.test(trimmed)) return false;
    if (/(?:^|\s)pnpm\s+(?:--filter|-F)\b/.test(trimmed)) return false;
    return true;
  });
}

function isRecursiveTest(script: string): boolean {
  return /^pnpm\s+(?:-r|--recursive)\s+(?:run\s+)?test(?:\s|$)/.test(script.trim());
}

function filterInvocations(run: string): FilterInvocation[] {
  const found: FilterInvocation[] = [];
  const filter = /(?:^|[\n;&])\s*pnpm\s+(?:--filter|-F)\s+(\S+)\s+(?:run\s+)?([^\s;&|]+)/g;
  for (const match of run.matchAll(filter)) {
    const selector = stripQuotes(match[1] ?? "");
    const script = stripQuotes(match[2] ?? "");
    if (selector && script) found.push({ selector, script });
  }
  return found;
}

function selectorMatches(pkg: PackageInfo, selector: string): boolean {
  if (selector === pkg.name) return true;
  const dir = selector.replace(/^\.\//, "").replace(/\/$/, "");
  return dir.length > 0 && dir === pkg.dir;
}

function commandCoversFile(cmd: ExecutedCommand, file: string): boolean {
  for (const raw of cmd.command.split(/\s+/)) {
    const token = stripQuotes(raw).replace(/,$/, "");
    if (!token || token.startsWith("-") || /[*$?{}]/.test(token)) continue;
    if (!(token.includes("/") || token.endsWith(".py"))) continue;
    const rel = repoJoin(cmd.cwd, token);
    if (rel === file || file.startsWith(`${rel}/`)) return true;
  }
  return false;
}

function repoJoin(dir: string, token: string): string {
  const raw = dir ? `${dir}/${token}` : token;
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function stripQuotes(token: string): string {
  if (
    (token.startsWith('"') && token.endsWith('"') && token.length >= 2) ||
    (token.startsWith("'") && token.endsWith("'") && token.length >= 2)
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function readAllowEntries(
  value: unknown,
  label: string,
  idKey: "package" | "path",
  invalid: string[],
): { id: string; reason: string; expires_when: string }[] {
  if (!Array.isArray(value)) {
    invalid.push(`${label} must be an array`);
    return [];
  }
  const entries: { id: string; reason: string; expires_when: string }[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "object" || item === null) {
      invalid.push(`${label} entry must be an object`);
      continue;
    }
    const record = item as {
      reason?: unknown;
      expires_when?: unknown;
      package?: unknown;
      path?: unknown;
    };
    const rawId = record[idKey];
    const id = typeof rawId === "string" ? rawId.trim() : "";
    const reason = typeof record.reason === "string" ? record.reason.trim() : "";
    const expires = typeof record.expires_when === "string" ? record.expires_when.trim() : "";
    if (!id) {
      invalid.push(`${label} entry is missing ${idKey}`);
      continue;
    }
    if (!reason || !expires) {
      invalid.push(`${id} needs a non-empty reason and expires_when`);
      continue;
    }
    if (seen.has(id)) {
      invalid.push(`duplicate ${label} entry ${id}`);
      continue;
    }
    seen.add(id);
    entries.push({ id, reason, expires_when: expires });
  }
  return entries;
}

function workspacePatterns(root: string): string[] {
  const body = parse(readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8")) as {
    packages?: unknown;
  };
  if (!Array.isArray(body.packages) || body.packages.some((item) => typeof item !== "string")) {
    throw new Error("pnpm-workspace.yaml packages must be a list of strings");
  }
  return body.packages as string[];
}

function globMatch(pattern: string, value: string): boolean {
  if (pattern.includes("**")) throw new Error(`unsupported pnpm-workspace glob: ${pattern}`);
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${escaped}$`).test(value);
}

function loadCiSteps(root: string): { run?: string }[] {
  const doc = parse(readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8")) as {
    jobs?: Record<string, { steps?: { run?: string }[] }>;
  };
  const steps: { run?: string }[] = [];
  for (const job of Object.values(doc.jobs ?? {})) {
    for (const step of job.steps ?? []) steps.push(step);
  }
  return steps;
}

function loadPythonTests(root: string): string[] {
  return walk(root, isPythonTest).sort();
}

function isPythonTest(rel: string): boolean {
  const base = path.posix.basename(rel);
  return (base.startsWith("test_") && base.endsWith(".py")) || base.endsWith("_test.py");
}

function packageDir(rel: string): string {
  const dir = path.posix.dirname(rel);
  return dir === "." ? "" : dir;
}

function readName(body: unknown, rel: string): string {
  if (
    typeof body === "object" &&
    body !== null &&
    "name" in body &&
    typeof body.name === "string" &&
    body.name.length > 0
  ) {
    return body.name;
  }
  throw new Error(`${rel} has no package name`);
}

function readScripts(body: unknown): Record<string, string> {
  if (typeof body !== "object" || body === null || !("scripts" in body)) return {};
  const scripts = (body as { scripts?: unknown }).scripts;
  if (typeof scripts !== "object" || scripts === null) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(scripts)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function walk(root: string, accept: (rel: string) => boolean): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const abs = path.join(dir, name);
      const rel = path.relative(root, abs).split(path.sep).join("/");
      if (statSync(abs).isDirectory()) visit(abs);
      else if (accept(rel)) out.push(rel);
    }
  };
  visit(root);
  return out;
}
