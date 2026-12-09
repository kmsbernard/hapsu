import { readFileSync } from "node:fs";
import path from "node:path";

export const SNAPSHOT_REL = "fixtures/issues/snapshot.json";
export const GATES_REL = "docs/gates.json";
export const ISSUE_STATUSES = [
  "pending",
  "in-progress",
  "done",
  "blocked",
  "dropped",
  "planned",
  "undecided",
] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
export interface IssueSnapshotRow {
  readonly ids: readonly string[];
  readonly issue: number;
  readonly state: "open" | "closed";
  readonly status: IssueStatus | null;
  readonly kind: "task" | "decision" | "defect";
  readonly found: boolean;
  readonly undecided: boolean;
  readonly areas: readonly string[];
  readonly owners: readonly string[];
  readonly milestone: string | null;
  readonly blockedBy: readonly number[];
  readonly gate: boolean;
}
export interface IssueSnapshot {
  readonly rows: readonly IssueSnapshotRow[];
  readonly protectedNames: readonly string[];
}
export interface LiveIssue {
  readonly number: number;
  readonly body: string;
  readonly state: "open" | "closed";
  readonly labels: readonly string[];
  readonly milestone: string | null;
}
const ID = /^(?:[A-Z]+-?\d+|[1-9]\d*|[a-z]+(?:-[a-z0-9]+)+)$/;
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
  return value as Record<string, unknown>;
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim()))
    throw new Error("Expected non-empty strings");
  if (new Set(value).size !== value.length) throw new Error("Duplicate list entry");
  return [...value].sort();
}
function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new Error("Invalid issue number");
  return value;
}
function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Expected a boolean");
  return value;
}
export function parseSnapshot(value: unknown): IssueSnapshot {
  const data = object(value);
  if (!Array.isArray(data.rows)) throw new Error("Snapshot rows are missing");
  const ids = new Set<string>();
  const numbers = new Set<number>();
  const rows: IssueSnapshotRow[] = data.rows
    .map((raw): IssueSnapshotRow => {
      const row = object(raw);
      const rowIds = strings(row.ids);
      if (!rowIds.length || rowIds.some((id) => !ID.test(id) || ids.has(id)))
        throw new Error("Invalid or duplicate row marker");
      for (const id of rowIds) ids.add(id);
      const issue = number(row.issue);
      if (numbers.has(issue)) throw new Error(`Duplicate issue #${issue}`);
      numbers.add(issue);
      const state = row.state;
      if (state !== "open" && state !== "closed") throw new Error(`Invalid state #${issue}`);
      const status = row.status;
      if (status !== null && !ISSUE_STATUSES.includes(status as IssueStatus))
        throw new Error(`Invalid status #${issue}`);
      if ((state === "closed") !== (status === "done" || status === "dropped"))
        throw new Error(`State/status mismatch #${issue}`);
      const kind = row.kind;
      if (kind !== "task" && kind !== "decision" && kind !== "defect")
        throw new Error(`Invalid kind #${issue}`);
      if (row.milestone !== null && typeof row.milestone !== "string")
        throw new Error(`Invalid milestone #${issue}`);
      if (!Array.isArray(row.blockedBy)) throw new Error(`Missing blockers #${issue}`);
      const blockedBy = row.blockedBy.map(number).sort((a, b) => a - b);
      if (blockedBy.includes(issue) || new Set(blockedBy).size !== blockedBy.length)
        throw new Error(`Invalid blockers #${issue}`);
      const undecided = boolean(row.undecided);
      if (undecided !== (status === "undecided"))
        throw new Error(`Undecided/status mismatch #${issue}`);
      const gate = boolean(row.gate);
      if (gate !== rowIds.includes("G2")) throw new Error(`Invalid gate mirror #${issue}`);
      return {
        ids: rowIds,
        issue,
        state,
        status: status as IssueStatus | null,
        kind,
        found: boolean(row.found),
        undecided,
        areas: strings(row.areas),
        owners: strings(row.owners),
        milestone: row.milestone as string | null,
        blockedBy,
        gate,
      };
    })
    .sort((a, b) => a.issue - b.issue);
  for (const row of rows)
    for (const blocker of row.blockedBy) {
      if (!numbers.has(blocker)) throw new Error(`Unknown blocker #${blocker} on #${row.issue}`);
    }
  const byNumber = new Map(rows.map((row) => [row.issue, row]));
  const visiting = new Set<number>();
  const visited = new Set<number>();
  function visit(issue: number): void {
    if (visiting.has(issue)) throw new Error(`Dependency cycle at #${issue}`);
    if (visited.has(issue)) return;
    visiting.add(issue);
    for (const blocker of byNumber.get(issue)?.blockedBy ?? []) visit(blocker);
    visiting.delete(issue);
    visited.add(issue);
  }
  for (const row of rows) visit(row.issue);
  const protectedNames = strings(data.protectedNames);
  if (protectedNames.some((name) => !/^hapsu-[a-z0-9-]+$/.test(name)))
    throw new Error("Invalid protected name");
  return { rows, protectedNames };
}
export function loadSnapshot(repoRoot: string): IssueSnapshot {
  return parseSnapshot(JSON.parse(readFileSync(path.join(repoRoot, SNAPSHOT_REL), "utf8")));
}
/** Whole-line markers and blockers outside fenced examples only. */
export function issueDirectives(body: string): { ids: string[]; blockedBy: number[] } {
  const ids: string[] = [];
  const blockedBy: number[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (fence) {
      const closing = /^(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (closing && closing[0] === fence.char && closing.length >= fence.length) fence = null;
      continue;
    }
    const opening = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening?.[1] && !(opening[1][0] === "`" && opening[2]?.includes("`"))) {
      fence = { char: opening[1][0] ?? "", length: opening[1].length };
      continue;
    }
    const marker = /^<!-- hapsu-row: (.+) -->$/.exec(line);
    if (marker?.[1]) ids.push(marker[1]);
    else if (line.includes("hapsu-row:")) throw new Error("Malformed row marker");
    if (line.startsWith("Blocked by ")) {
      const match = /^Blocked by #([1-9]\d*)$/.exec(line);
      if (!match) throw new Error("Unresolved or invalid Blocked by directive");
      blockedBy.push(number(Number(match[1])));
    }
  }
  return { ids, blockedBy };
}
export function snapshotFromIssues(
  issues: readonly LiveIssue[],
  protectedNames: readonly string[],
): IssueSnapshot {
  const rows = issues.flatMap((issue) => {
    const directives = issueDirectives(issue.body);
    if (!directives.ids.length) return [];
    const values = (prefix: string) =>
      issue.labels.filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length));
    const statuses = values("status:");
    const kinds = values("kind:");
    if (statuses.length > 1 || kinds.length !== 1)
      throw new Error(`Ambiguous labels #${issue.number}`);
    return [
      {
        ...directives,
        issue: issue.number,
        state: issue.state,
        status: statuses[0] ?? null,
        kind: kinds[0],
        found: issue.labels.includes("found"),
        undecided: statuses[0] === "undecided",
        areas: values("area:"),
        owners: values("owner:"),
        milestone: issue.milestone,
        gate: issue.labels.includes("gate"),
      },
    ];
  });
  return parseSnapshot({ rows, protectedNames });
}
export function parseGates(body: string): { G2: "open" | "done" } {
  const data = object(JSON.parse(body));
  if (Object.keys(data).length !== 1 || (data.G2 !== "open" && data.G2 !== "done"))
    throw new Error("G2 could not be parsed (expected open or done)");
  return { G2: data.G2 };
}
export function gateMirrorProblems(
  snapshot: IssueSnapshot,
  gates: { G2: "open" | "done" },
): string[] {
  const mirror = snapshot.rows.find((row) => row.ids.includes("G2"));
  if (!mirror?.gate) return ["G2 issue mirror is missing"];
  const state =
    mirror.state === "closed" && mirror.status === "done"
      ? "done"
      : mirror.state === "open"
        ? "open"
        : "invalid";
  return state === gates.G2 ? [] : ["G2 issue mirror disagrees with docs/gates.json"];
}
export function snapshotTaskDone(snapshot: IssueSnapshot, id: string): boolean {
  return snapshot.rows.some(
    (row) => row.ids.includes(id) && row.state === "closed" && row.status === "done",
  );
}
export function changedIssueNumbers(before: IssueSnapshot | null, after: IssueSnapshot): number[] {
  const a = new Map((before?.rows ?? []).map((row) => [row.issue, row]));
  const b = new Map(after.rows.map((row) => [row.issue, row]));
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((n) => JSON.stringify(a.get(n)) !== JSON.stringify(b.get(n)))
    .sort((a, b) => a - b);
}
export function snapshotDifferences(expected: IssueSnapshot, actual: IssueSnapshot): string[] {
  return changedIssueNumbers(expected, actual).map(
    (n) => `Issue #${n} differs from the committed snapshot`,
  );
}
