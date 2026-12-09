/**
 * A3: in CI, a Vitest skip is a failure unless skip-allowlist.json names it.
 *
 * The JSON reporter status `skipped` is the signal (`it.skip`, `describe.skip`, `describe.skipIf`).
 * `todo` is not a skip. `pending` (still running, or `.only` itself) is not a skip; tests that
 * `.only` crowds out are reported `skipped` and fail this guard.
 *
 * `expires_when` is a non-empty condition, not a calendar date. An entry that matches nothing
 * in the reports is stale. A log line containing SKIPPED is the console.warn("...SKIPPED...")
 * form and fails the run. Env hits name the variable only, never its value.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadPackages, packagesWithVitestTest, vitestReportFilename } from "./ci-coverage.ts";
import { envOverrideKeys } from "./overrides.ts";

export const SKIP_ALLOWLIST_REL = "packages/checks/skip-allowlist.json";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export interface ReportedTest {
  readonly file: string;
  readonly fullName: string;
  readonly title: string;
  readonly status: string;
}

export interface SkipAllowEntry {
  readonly file: string;
  readonly name: string;
  readonly reason: string;
  readonly expires_when: string;
}

export interface SkipAllowlist {
  readonly entries: readonly SkipAllowEntry[];
  readonly invalid: readonly string[];
}

export interface GuardProblem {
  readonly kind:
    | "unallowlisted"
    | "stale"
    | "invalid"
    | "missing-report"
    | "extra-report"
    | "bad-report"
    | "log"
    | "env";
  readonly detail: string;
}

export interface GuardInput {
  readonly reports: readonly { readonly name: string; readonly body: unknown }[];
  readonly expectedReports: readonly string[];
  readonly presentReports: readonly string[];
  readonly allowlist: SkipAllowlist;
  readonly log?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function testsFromReport(body: unknown): ReportedTest[] {
  if (typeof body !== "object" || body === null || !("testResults" in body)) {
    throw new Error("vitest JSON report has no testResults array");
  }
  const testResults = (body as { testResults?: unknown }).testResults;
  if (!Array.isArray(testResults)) throw new Error("vitest JSON report has no testResults array");
  const tests: ReportedTest[] = [];
  for (const result of testResults) {
    if (typeof result !== "object" || result === null) continue;
    const file = stringField(result, "name");
    const assertions = (result as { assertionResults?: unknown }).assertionResults;
    if (!Array.isArray(assertions)) continue;
    for (const assertion of assertions) {
      if (typeof assertion !== "object" || assertion === null) continue;
      tests.push({
        file,
        fullName: stringField(assertion, "fullName"),
        title: stringField(assertion, "title"),
        status: stringField(assertion, "status"),
      });
    }
  }
  return tests;
}

export function parseSkipAllowlist(body: unknown): SkipAllowlist {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { entries: [], invalid: ["skip allowlist must be an object"] };
  }
  const entriesValue = (body as { entries?: unknown }).entries;
  if (!Array.isArray(entriesValue)) {
    return { entries: [], invalid: ["entries must be an array"] };
  }
  const entries: SkipAllowEntry[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const item of entriesValue) {
    if (typeof item !== "object" || item === null) {
      invalid.push("skip allowlist entry must be an object");
      continue;
    }
    const record = item as {
      file?: unknown;
      name?: unknown;
      reason?: unknown;
      expires_when?: unknown;
    };
    const file = typeof record.file === "string" ? record.file.trim() : "";
    const name = typeof record.name === "string" ? record.name.trim() : "";
    const reason = typeof record.reason === "string" ? record.reason.trim() : "";
    const expires = typeof record.expires_when === "string" ? record.expires_when.trim() : "";
    if (!file || !name || !reason || !expires) {
      invalid.push(
        `${file || "(missing file)"} ${name || "(missing name)"} needs file, name, reason, and expires_when`,
      );
      continue;
    }
    const id = `${file} :: ${name}`;
    if (seen.has(id)) {
      invalid.push(`duplicate skip allowlist entry ${id}`);
      continue;
    }
    seen.add(id);
    entries.push({ file, name, reason, expires_when: expires });
  }
  return { entries, invalid };
}

export function evaluateSkips(input: GuardInput): GuardProblem[] {
  const problems: GuardProblem[] = [];
  for (const message of input.allowlist.invalid) {
    problems.push({ kind: "invalid", detail: message });
  }

  const expected = new Set(input.expectedReports);
  const present = new Set(input.presentReports);
  for (const name of [...expected].sort()) {
    if (!present.has(name)) problems.push({ kind: "missing-report", detail: name });
  }
  for (const name of [...present].sort()) {
    if (!expected.has(name)) problems.push({ kind: "extra-report", detail: name });
  }

  const skipped: ReportedTest[] = [];
  for (const report of input.reports) {
    try {
      for (const test of testsFromReport(report.body)) {
        if (test.status === "skipped") skipped.push(test);
      }
    } catch (err) {
      problems.push({
        kind: "bad-report",
        detail: `${report.name}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const matched = new Set<number>();
  for (const entry of input.allowlist.entries) {
    let hits = 0;
    for (let i = 0; i < skipped.length; i++) {
      const test = skipped[i];
      if (!test || !entryMatches(entry, test)) continue;
      hits += 1;
      matched.add(i);
    }
    if (hits === 0) {
      problems.push({ kind: "stale", detail: `${entry.file} :: ${entry.name}` });
    }
  }
  for (let i = 0; i < skipped.length; i++) {
    if (matched.has(i)) continue;
    const test = skipped[i];
    if (!test) continue;
    problems.push({ kind: "unallowlisted", detail: `${test.file} :: ${test.fullName}` });
  }

  if (input.log !== undefined) {
    for (const line of skippedLogLines(input.log)) {
      problems.push({ kind: "log", detail: line.slice(0, 200) });
    }
  }
  if (input.env) {
    for (const key of envOverrideKeys(input.env)) {
      problems.push({ kind: "env", detail: key });
    }
  }
  return problems;
}

export function skippedLogLines(log: string): string[] {
  return log
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("SKIPPED"));
}

export function sameRepoFile(candidate: string, repoRel: string): boolean {
  const file = candidate.replaceAll("\\", "/");
  const rel = repoRel.replaceAll("\\", "/");
  return file === rel || file.endsWith(`/${rel}`);
}

function entryMatches(entry: SkipAllowEntry, test: ReportedTest): boolean {
  if (!sameRepoFile(test.file, entry.file)) return false;
  return phraseMatch(test.fullName, entry.name);
}

function phraseMatch(fullName: string, name: string): boolean {
  if (fullName === name) return true;
  return (
    fullName.startsWith(`${name} `) ||
    fullName.endsWith(` ${name}`) ||
    fullName.includes(` ${name} `)
  );
}

function stringField(value: object, key: string): string {
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : "";
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

function runCli(argv: readonly string[]): GuardProblem[] {
  const reportsDir = option(argv, "--reports");
  const logPath = option(argv, "--log");
  if (!reportsDir) throw new Error("--reports is required");
  if (!logPath) throw new Error("--log is required");
  const allowPath = option(argv, "--allowlist") ?? path.join(repoRoot, SKIP_ALLOWLIST_REL);
  const allowlist = parseSkipAllowlist(JSON.parse(readFileSync(allowPath, "utf8")));
  const expect = option(argv, "--expect");
  const expectedReports = expect
    ? expect
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name.length > 0)
    : packagesWithVitestTest(loadPackages(repoRoot)).map((pkg) => vitestReportFilename(pkg.name));
  const presentReports = readdirSync(reportsDir).filter((name) => name.endsWith(".json"));
  const reports = expectedReports
    .filter((name) => presentReports.includes(name))
    .map((name) => ({
      name,
      body: JSON.parse(readFileSync(path.join(reportsDir, name), "utf8")) as unknown,
    }));
  const log = readFileSync(logPath, "utf8");
  return evaluateSkips({
    reports,
    expectedReports,
    presentReports,
    allowlist,
    log,
    env: process.env,
  });
}

function main(argv: readonly string[]): number {
  try {
    const problems = runCli(argv);
    if (problems.length === 0) {
      console.log("skip-guard: no unallowlisted vitest skips and no SKIPPED warnings");
      return 0;
    }
    console.error(`skip-guard: ${problems.length} problem(s)`);
    for (const problem of problems) console.error(`- ${problem.kind}: ${problem.detail}`);
    return 1;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (isDirectRun()) process.exit(main(process.argv.slice(2)));
