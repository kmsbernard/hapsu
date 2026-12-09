/**
 * Recording-waiver ledger (harness/recording-waivers.json).
 *
 * A manifest uncovered entry that is a recording waiver sets recordingWaiverId.
 * Route and journey coverage gaps do not. Every referenced id is in the ledger,
 * and every ledger id is referenced by at least one entry.
 *
 * Every constructed fixture under fixtures/ is listed by exactly one waiver
 * (`fixtures`), and every listed path is an existing constructed fixture. A
 * constructed fixture is any JSON file under fixtures/ whose top-level
 * `origin` is "constructed" (whatever its suffix), or any file under a
 * `constructed/` directory (at any depth) other than README.md and the
 * rows, calls and meta siblings. Symlinks under fixtures/ are reported as
 * problems: the walk fails closed instead of following or skipping them.
 */

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export interface RecordingWaiver {
  readonly id: string;
  readonly scope?: string;
  readonly scenario?: string;
  readonly fixtures: readonly string[];
  readonly reason: string;
  readonly approved_by: string;
  readonly approved_on: string;
}

export interface RecordingWaiverRef {
  readonly manifest: string;
  readonly id: string;
}

export interface RecordingWaiverProblem {
  readonly code:
    | "invalid-ledger"
    | "duplicate-ledger-id"
    | "duplicate-fixture"
    | "missing-ledger-id"
    | "orphan-ledger-id"
    | "scope-mismatch"
    | "unwaived-constructed-fixture"
    | "dangling-fixture"
    | "fixture-symlink";
  readonly detail: string;
}

const APPROVED_ON = /^(\d{4})-(\d{2})-(\d{2})$/;
const SIBLING_SUFFIXES = [".rows.json", ".calls.json", ".meta.json"];

export function parseRecordingWaivers(value: unknown): {
  readonly waivers: readonly RecordingWaiver[];
  readonly problems: readonly RecordingWaiverProblem[];
} {
  if (!Array.isArray(value)) {
    return {
      waivers: [],
      problems: [{ code: "invalid-ledger", detail: "recording waivers must be an array" }],
    };
  }
  const waivers: RecordingWaiver[] = [];
  const problems: RecordingWaiverProblem[] = [];
  const seen = new Set<string>();
  const listed = new Map<string, string>();
  for (const [index, entry] of value.entries()) {
    const parsed = parseEntry(entry, index);
    if (parsed.problem) {
      problems.push(parsed.problem);
      continue;
    }
    const waiver = parsed.waiver;
    if (waiver === undefined) continue;
    if (seen.has(waiver.id)) {
      problems.push({
        code: "duplicate-ledger-id",
        detail: `duplicate recording waiver id ${waiver.id}`,
      });
      continue;
    }
    seen.add(waiver.id);
    for (const fixture of waiver.fixtures) {
      const owner = listed.get(fixture);
      if (owner !== undefined) {
        problems.push({
          code: "duplicate-fixture",
          detail: `${fixture} is listed by recording waivers ${owner} and ${waiver.id}`,
        });
      } else {
        listed.set(fixture, waiver.id);
      }
    }
    waivers.push(waiver);
  }
  return { waivers, problems };
}

export function checkRecordingWaivers(
  waivers: readonly RecordingWaiver[],
  refs: readonly RecordingWaiverRef[],
): readonly RecordingWaiverProblem[] {
  const byId = new Map(waivers.map((waiver) => [waiver.id, waiver]));
  const referenced = new Set<string>();
  const problems: RecordingWaiverProblem[] = [];
  for (const ref of refs) {
    referenced.add(ref.id);
    const waiver = byId.get(ref.id);
    if (waiver === undefined) {
      problems.push({
        code: "missing-ledger-id",
        detail: `${ref.manifest} references recording waiver ${ref.id}, which is not in the ledger`,
      });
      continue;
    }
    // A scope names its protocol. A scenario-only waiver is bound to the
    // protocol folder of every fixture it lists (fixtures/<protocol>/...).
    const protocols =
      waiver.scope !== undefined
        ? [waiver.scope.split("/")[0]]
        : waiver.fixtures.map((fixture) => fixture.split("/")[1]);
    const foreign = protocols.find((protocol) => protocol !== ref.manifest);
    if (foreign !== undefined) {
      problems.push({
        code: "scope-mismatch",
        detail: `${ref.manifest} references recording waiver ${ref.id}, which covers protocol ${foreign}`,
      });
    }
  }
  for (const waiver of waivers) {
    if (!referenced.has(waiver.id)) {
      problems.push({
        code: "orphan-ledger-id",
        detail: `recording waiver ${waiver.id} is not referenced by any manifest`,
      });
    }
  }
  return problems;
}

/**
 * Every constructed fixture is listed by a waiver, and every listed path is a
 * constructed fixture. Paths are repo-relative with forward slashes.
 */
export function checkConstructedFixtures(
  waivers: readonly RecordingWaiver[],
  constructed: readonly string[],
): readonly RecordingWaiverProblem[] {
  const problems: RecordingWaiverProblem[] = [];
  const present = new Set(constructed);
  const listed = new Set<string>();
  for (const waiver of waivers) {
    for (const fixture of waiver.fixtures) {
      listed.add(fixture);
      if (!present.has(fixture)) {
        problems.push({
          code: "dangling-fixture",
          detail: `recording waiver ${waiver.id} lists ${fixture}, which is not a constructed fixture`,
        });
      }
      if (waiver.scope !== undefined && !fixture.startsWith(`fixtures/${waiver.scope}/`)) {
        problems.push({
          code: "scope-mismatch",
          detail: `recording waiver ${waiver.id} lists ${fixture}, outside fixtures/${waiver.scope}/`,
        });
      }
    }
  }
  for (const fixture of constructed) {
    if (!listed.has(fixture)) {
      problems.push({
        code: "unwaived-constructed-fixture",
        detail: `${fixture} is constructed but no recording waiver in harness/recording-waivers.json lists it`,
      });
    }
  }
  return problems;
}

export interface FixtureScan {
  /** Repo-relative paths of every constructed fixture, sorted. */
  readonly constructed: readonly string[];
  readonly problems: readonly RecordingWaiverProblem[];
}

/** Walks `<repoRoot>/fixtures` without following symlinks. */
export function findConstructedFixtures(repoRoot: string): FixtureScan {
  const root = path.join(repoRoot, "fixtures");
  const constructed: string[] = [];
  const problems: RecordingWaiverProblem[] = [];
  const walk = (dir: string, underConstructed: boolean): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(repoRoot, full).split(path.sep).join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        problems.push({
          code: "fixture-symlink",
          detail: `${rel} is a symlink; fixtures must be regular files and directories`,
        });
        continue;
      }
      if (stat.isDirectory()) {
        walk(full, underConstructed || name === "constructed");
        continue;
      }
      if (!stat.isFile()) continue;
      if (isConstructedFile(full, name, underConstructed)) constructed.push(rel);
    }
  };
  walk(root, false);
  return { constructed: constructed.sort(), problems };
}

function isConstructedFile(file: string, name: string, underConstructed: boolean): boolean {
  if (name.endsWith(".json") && hasConstructedOrigin(file)) return true;
  if (!underConstructed || name === "README.md") return false;
  return !SIBLING_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function hasConstructedOrigin(file: string): boolean {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return isRecord(value) && value.origin === "constructed";
  } catch {
    return false;
  }
}

export function recordingWaiverProblems(
  ledger: unknown,
  refs: readonly RecordingWaiverRef[],
  constructed?: readonly string[],
): readonly RecordingWaiverProblem[] {
  const parsed = parseRecordingWaivers(ledger);
  if (parsed.problems.length > 0) return parsed.problems;
  return [
    ...checkRecordingWaivers(parsed.waivers, refs),
    ...(constructed === undefined ? [] : checkConstructedFixtures(parsed.waivers, constructed)),
  ];
}

function parseEntry(
  entry: unknown,
  index: number,
): { readonly waiver?: RecordingWaiver; readonly problem?: RecordingWaiverProblem } {
  if (!isRecord(entry)) {
    return { problem: invalid(index, "entry is not an object") };
  }
  const id = requiredText(entry.id);
  const reason = requiredText(entry.reason);
  const approvedBy = requiredText(entry.approved_by);
  const approvedOn = requiredText(entry.approved_on);
  const scope = optionalText(entry.scope);
  const scenario = optionalText(entry.scenario);
  if (
    id === null ||
    reason === null ||
    approvedBy === null ||
    approvedOn === null ||
    scope === null ||
    scenario === null
  ) {
    return { problem: invalid(index, "id, reason, approved_by, and approved_on must be text") };
  }
  if (!isCalendarDate(approvedOn)) {
    return { problem: invalid(index, "approved_on must be a YYYY-MM-DD approval date") };
  }
  const fixtures = fixtureList(entry.fixtures);
  if (fixtures === null) {
    return {
      problem: invalid(index, "fixtures must be a non-empty list of distinct fixtures/ paths"),
    };
  }
  const base = { id, fixtures, reason, approved_by: approvedBy, approved_on: approvedOn };
  if (scope !== undefined && scenario === undefined) return { waiver: { ...base, scope } };
  if (scenario !== undefined && scope === undefined) return { waiver: { ...base, scenario } };
  return { problem: invalid(index, "entry needs a scope or a scenario, and not both") };
}

function isCalendarDate(text: string): boolean {
  const match = APPROVED_ON.exec(text);
  if (match === null) return false;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** fixtures/<segment>/.../<file>: no leading slash, backslash, or empty, `.`, or `..` segment. */
function isFixturePath(item: string): boolean {
  if (item.includes("\\")) return false;
  const segments = item.split("/");
  if (segments[0] !== "fixtures" || segments.length < 3) return false;
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function fixtureList(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isFixturePath(item)) return null;
    if (out.includes(item)) return null;
    out.push(item);
  }
  return out;
}

function invalid(index: number, detail: string): RecordingWaiverProblem {
  return { code: "invalid-ledger", detail: `recording waiver [${index}] ${detail}` };
}

function requiredText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

/** undefined when the field is absent. null when it is present but not usable text. */
function optionalText(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return requiredText(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
