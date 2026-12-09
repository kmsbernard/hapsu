/**
 * Recording-waiver ledger (harness/recording-waivers.json).
 *
 * A manifest uncovered entry that is a recording waiver sets recordingWaiverId.
 * Route and journey coverage gaps do not. Every referenced id is in the ledger,
 * and every ledger id is referenced by at least one entry.
 *
 * Every constructed fixture under fixtures/ is listed by exactly one waiver
 * (`fixtures`), and every listed path is an existing constructed fixture. A
 * constructed fixture is a JSON file under a `constructed/` directory that is
 * not a sibling rows, calls or meta file, or any JSON file under fixtures/
 * whose top-level `origin` is "constructed".
 */

import { readdirSync, readFileSync } from "node:fs";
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
    | "dangling-fixture";
  readonly detail: string;
}

const APPROVED_ON = /^\d{4}-\d{2}-\d{2}$/;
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
    const protocol = waiver.scope?.split("/")[0];
    if (protocol !== undefined && protocol !== ref.manifest) {
      problems.push({
        code: "scope-mismatch",
        detail: `${ref.manifest} references recording waiver ${ref.id}, whose scope is ${waiver.scope}`,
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

/** Repo-relative paths of every constructed fixture under `<repoRoot>/fixtures`, sorted. */
export function findConstructedFixtures(repoRoot: string): readonly string[] {
  const root = path.join(repoRoot, "fixtures");
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      if (SIBLING_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) continue;
      const rel = path.relative(repoRoot, full).split(path.sep).join("/");
      if (rel.split("/").includes("constructed") || hasConstructedOrigin(full)) {
        found.push(rel);
      }
    }
  };
  walk(root);
  return found.sort();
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
  if (!APPROVED_ON.test(approvedOn)) {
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

function fixtureList(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.startsWith("fixtures/") || item.includes("..")) {
      return null;
    }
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
