/**
 * Recording-waiver ledger (harness/recording-waivers.json).
 *
 * A manifest uncovered entry that is a recording waiver sets recordingWaiverId.
 * Route and journey coverage gaps do not. Every referenced id is in the ledger,
 * and every ledger id is referenced by at least one entry.
 */

export interface RecordingWaiver {
  readonly id: string;
  readonly scope?: string;
  readonly scenario?: string;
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
    | "missing-ledger-id"
    | "orphan-ledger-id";
  readonly detail: string;
}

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
    waivers.push(waiver);
  }
  return { waivers, problems };
}

export function checkRecordingWaivers(
  waivers: readonly RecordingWaiver[],
  refs: readonly RecordingWaiverRef[],
): readonly RecordingWaiverProblem[] {
  const ids = new Set(waivers.map((waiver) => waiver.id));
  const referenced = new Set<string>();
  const problems: RecordingWaiverProblem[] = [];
  for (const ref of refs) {
    referenced.add(ref.id);
    if (!ids.has(ref.id)) {
      problems.push({
        code: "missing-ledger-id",
        detail: `${ref.manifest} references recording waiver ${ref.id}, which is not in the ledger`,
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

export function recordingWaiverProblems(
  ledger: unknown,
  refs: readonly RecordingWaiverRef[],
): readonly RecordingWaiverProblem[] {
  const parsed = parseRecordingWaivers(ledger);
  if (parsed.problems.length > 0) return parsed.problems;
  return checkRecordingWaivers(parsed.waivers, refs);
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
  if (scope !== undefined && scenario === undefined) {
    return {
      waiver: { id, reason, approved_by: approvedBy, approved_on: approvedOn, scope },
    };
  }
  if (scenario !== undefined && scope === undefined) {
    return {
      waiver: { id, reason, approved_by: approvedBy, approved_on: approvedOn, scenario },
    };
  }
  return { problem: invalid(index, "entry needs a scope or a scenario, and not both") };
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
