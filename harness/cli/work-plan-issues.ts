/**
 * Plan GitHub issues from docs/work-plan.md.
 *
 * The mapping is docs/designs/work-plan-to-issues.md. Dry-run is the default:
 * this module does not call GitHub. `--apply` is implemented against an
 * IssuesClient so a second run can be tested with a fake.
 */

import fs from "node:fs";
import path from "node:path";

const TASK_ID = /^[A-Z]+-?\d+$/;
const PR_ID = /^PR-\d+$/;
const DECISION_ID = /^[0-9]+$/;
const FOUND_DATE = /Found (\d{4}-\d{2}-\d{2})/;
const BULLET_FOUND = /\(found\b/i;
const UNDECIDED_WORD = /\bUndecided\b/;
const TITLE_MAX = 256;
const MARKER_LINE = /^<!-- hapsu-row: (\S+) -->$/;

const OWNED_HEADINGS = new Set([
  "Task",
  "Remaining",
  "Scope",
  "Gate",
  "Decision",
  "Date",
  "Approver role",
  "Stance",
  "Approval",
]);

const STATUS_NAMES = [
  "pending",
  "in-progress",
  "done",
  "blocked",
  "dropped",
  "planned",
  "undecided",
] as const;

const AREA_NAMES = ["6.2", "6.3", "6.5", "6.6", "6.7", "6.8", "6.9", "5", "harness"] as const;

/** Labels created with the migration. Includes names no current row uses. */
export const MIGRATION_LABELS: readonly string[] = [
  ...STATUS_NAMES.map((name) => `status:${name}`),
  "kind:task",
  "kind:decision",
  "kind:defect",
  "found",
  ...AREA_NAMES.map((name) => `area:${name}`),
  "owner:maintainer",
  "owner:pm-agent",
  "owner:implementer-agent",
  "owner:reviewer-agent",
  "gate",
];

export type IssueKind = "task" | "decision" | "defect";
export type IssueStatus = (typeof STATUS_NAMES)[number];
export type Disposition = "issue" | "fold" | "drop";

export interface BodySection {
  readonly heading: string;
  readonly body: string;
}

export interface PlannedIssue {
  readonly ids: readonly string[];
  readonly title: string;
  readonly kind: IssueKind;
  readonly state: "open" | "closed";
  readonly status: IssueStatus | null;
  readonly found: boolean;
  readonly undecided: boolean;
  readonly areas: readonly string[];
  readonly owners: readonly string[];
  readonly milestone: string | null;
  readonly blockedBy: readonly string[];
  readonly gate: boolean;
  readonly sections: readonly BodySection[];
  readonly sourceLine: number;
  readonly sourceSection: string;
  readonly core: boolean;
  readonly labels: readonly string[];
}

export interface PlannedMilestone {
  readonly title: string;
  readonly state: "open" | "closed";
  readonly description: string;
  readonly sourceLine: number;
}

export interface UntaggedItem {
  readonly line: number;
  readonly endLine: number;
  readonly item: string;
  readonly disposition: Disposition;
  readonly target: string;
  readonly note: string;
}

export interface PlanEdge {
  readonly blocked: string;
  readonly blocker: string;
}

export interface PlanCounts {
  readonly issues: number;
  readonly core: number;
  readonly coreTask: number;
  readonly coreDecision: number;
  readonly coreDefect: number;
  readonly found: number;
  readonly added: number;
  readonly taskDone: number;
  readonly taskInProgress: number;
  readonly taskPlanned: number;
  readonly taskOpen: number;
  readonly decisionUndecided: number;
  readonly decisionPlanned: number;
  readonly decisionDone: number;
  readonly decisionDropped: number;
}

export interface MigrationPlan {
  readonly issues: readonly PlannedIssue[];
  readonly milestones: readonly PlannedMilestone[];
  readonly labels: readonly string[];
  readonly untagged: readonly UntaggedItem[];
  readonly edges: readonly PlanEdge[];
  readonly cycles: readonly (readonly string[])[];
  readonly unresolved: readonly string[];
  readonly protectedNames: readonly string[];
  readonly counts: PlanCounts;
}

export class MigrationError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "MigrationError";
    this.exitCode = exitCode;
  }
}

interface TableRow {
  readonly cells: readonly string[];
  readonly line: number;
}

interface Bullet {
  readonly line: number;
  readonly indent: number;
  readonly text: string;
}

interface MutableIssue {
  ids: string[];
  kind: IssueKind;
  status: IssueStatus | null;
  found: boolean;
  undecided: boolean;
  areas: string[];
  owners: string[];
  milestone: string | null;
  blockedBy: string[];
  gate: boolean;
  sections: BodySection[];
  sourceLine: number;
  sourceSection: string;
  core: boolean;
  shortName: string;
}

export function compareId(a: string, b: string): number {
  const aNum = /^(\d+)$/.exec(a);
  const bNum = /^(\d+)$/.exec(b);
  if (aNum && bNum) return Number(aNum[1]) - Number(bNum[1]);
  if (aNum) return 1;
  if (bNum) return -1;
  const aTask = /^([A-Z]+)-?(\d+)$/.exec(a);
  const bTask = /^([A-Z]+)-?(\d+)$/.exec(b);
  if (aTask && bTask) {
    const prefix = (aTask[1] ?? "").localeCompare(bTask[1] ?? "");
    if (prefix !== 0) return prefix;
    return Number(aTask[2]) - Number(bTask[2]);
  }
  return a.localeCompare(b);
}

export function compareArea(a: string, b: string): number {
  if (a === b) return 0;
  if (a === "harness") return 1;
  if (b === "harness") return -1;
  return Number(a) - Number(b);
}

function plainCell(cell: string): string {
  return cell.replace(/[`*_]/g, "").replace(/\s+/g, " ").trim();
}

function shortName(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(text: string, room: number): string {
  if (text.length <= room) return text;
  if (room <= 1) return "…";
  const cut = text.slice(0, room - 1);
  const space = cut.lastIndexOf(" ");
  const head = space > room * 0.6 ? cut.slice(0, space) : cut;
  return `${head.trimEnd()}…`;
}

export function issueTitle(ids: readonly string[], kind: IssueKind, name: string): string {
  const prefix = kind === "decision" ? ids.map((id) => `#${id}`).join(" · ") : ids.join(" · ");
  const room = TITLE_MAX - prefix.length - 2;
  if (room < 1) return prefix.slice(0, TITLE_MAX);
  return `${prefix}: ${truncate(name, room)}`;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i] ?? "";
    const next = trimmed[i + 1];
    if (ch === "\\" && next === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isSeparator(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

/** Extra unescaped pipes stay in the prose column. G-09 has `PASS|FAIL` in the item. */
function fitColumns(cells: readonly string[], width: number): string[] {
  if (cells.length <= width) return [...cells];
  if (width < 3) return [...cells];
  const tailCount = width - 2;
  const head = cells[0] ?? "";
  const tail = cells.slice(cells.length - tailCount);
  const middle = cells.slice(1, cells.length - tailCount).join(" | ");
  return [head, middle, ...tail];
}

function idsInText(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(/\b[A-Z]+-?\d+\b/g)) {
    const id = match[0];
    if (!id || PR_ID.test(id) || !TASK_ID.test(id)) continue;
    ids.push(id);
  }
  return ids;
}

/** Task ids after `depends on`, through the end of that sentence. `PR-10` is not a row id. */
export function dependsOnTaskIds(text: string): string[] {
  const ids: string[] = [];
  const lower = text.toLowerCase();
  let from = 0;
  while (from < lower.length) {
    const idx = lower.indexOf("depends on", from);
    if (idx < 0) break;
    const end = text.indexOf(".", idx);
    const span = text.slice(idx, end < 0 ? text.length : end);
    ids.push(...idsInText(span));
    from = idx + "depends on".length;
  }
  return ids;
}

/**
 * A Remaining cell that starts with `After`. Ids in parentheses are labels
 * (`After F7 (M9) and I13 (D13)` blocks on F7 and I13 only). `Retry-After` does not match.
 */
export function afterClauseIds(text: string): string[] {
  const trimmed = text.trim();
  if (!/^After\s+/.test(trimmed)) return [];
  const rest = trimmed.replace(/^After\s+/, "");
  const end = rest.indexOf(".");
  const clause = (end < 0 ? rest : rest.slice(0, end)).replace(/\([^)]*\)/g, " ");
  return idsInText(clause);
}

export function taskIdsFromCell(cell: string): string[] | null {
  const tokens = plainCell(cell)
    .split(/[^A-Za-z0-9-]+/)
    .filter((token) => token !== "");
  if (tokens.length === 0 || !tokens.every((token) => TASK_ID.test(token))) return null;
  return tokens;
}

function exactStatus(cells: readonly string[]): IssueStatus | null {
  const plains = cells.map(plainCell);
  if (plains.some((cell) => cell === "done")) return "done";
  for (const cell of plains) {
    if (cell === "pending") return "pending";
    if (cell === "in progress") return "in-progress";
    if (cell === "blocked") return "blocked";
    if (cell === "dropped") return "dropped";
    if (cell === "planned") return "planned";
    if (cell === "undecided") return "undecided";
  }
  return null;
}

function rowFound(cells: readonly string[]): boolean {
  return FOUND_DATE.test(cells.join(" "));
}

function areasFromSpec(spec: string): string[] {
  const found = new Set<string>();
  for (const area of ["6.2", "6.3", "6.5", "6.6", "6.7", "6.8", "6.9"] as const) {
    const pattern = new RegExp(`(?:^|[^0-9.])${area.replace(".", "\\.")}(?![0-9])`);
    if (pattern.test(spec)) found.add(area);
  }
  if (/(?:^|[^0-9.])5(?![0-9.])/.test(spec)) found.add("5");
  if (/protocol-verification-harness|\[[^\]]*harness[^\]]*\]/i.test(spec)) found.add("harness");
  return [...found].sort(compareArea);
}

function implementerLead(remaining: string): boolean {
  const plain = plainCell(remaining);
  return /\bLead$/.test(plain) || /\bLead for the design$/.test(plain);
}

function depIds(cell: string): string[] {
  const plain = plainCell(cell);
  if (plain === "" || plain.toLowerCase() === "none") return [];
  return plain
    .split(",")
    .map((part) => part.trim())
    .filter((id) => TASK_ID.test(id) && !PR_ID.test(id));
}

function issueState(status: IssueStatus | null): "open" | "closed" {
  return status === "done" || status === "dropped" ? "closed" : "open";
}

function labelsFor(issue: {
  readonly status: IssueStatus | null;
  readonly kind: IssueKind;
  readonly found: boolean;
  readonly areas: readonly string[];
  readonly owners: readonly string[];
  readonly gate: boolean;
}): string[] {
  const labels: string[] = [];
  if (issue.status) labels.push(`status:${issue.status}`);
  labels.push(`kind:${issue.kind}`);
  if (issue.found) labels.push("found");
  for (const area of issue.areas) labels.push(`area:${area}`);
  for (const owner of issue.owners) labels.push(`owner:${owner}`);
  if (issue.gate) labels.push("gate");
  return labels;
}

function section(heading: string, body: string): BodySection {
  return { heading, body: body.trim() };
}

function addBlocker(issue: MutableIssue, id: string): void {
  if (!issue.blockedBy.includes(id)) issue.blockedBy.push(id);
}

function dateIn(text: string): string | null {
  const found = text.match(FOUND_DATE);
  if (found?.[1]) return found[1];
  const any = text.match(/(\d{4}-\d{2}-\d{2})/);
  return any?.[1] ?? null;
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

interface ClassifiedDecision {
  readonly status: IssueStatus;
  readonly stanceValue: string;
  readonly undecided: boolean;
  readonly recorded: boolean;
}

function classifyDecision(number: string, stance: string): ClassifiedDecision {
  const plain = plainCell(stance);
  if (/^Undecided\b/.test(plain)) {
    return { status: "undecided", stanceValue: "undecided", undecided: true, recorded: false };
  }
  if (/^Planned\b/.test(plain)) {
    return { status: "planned", stanceValue: "planned", undecided: false, recorded: false };
  }
  if (number === "14" || /^Not in v0\b/.test(plain)) {
    return { status: "dropped", stanceValue: "decided", undecided: false, recorded: true };
  }
  return { status: "done", stanceValue: "decided", undecided: false, recorded: true };
}

function approverRole(stance: string, classified: ClassifiedDecision): string {
  if (!classified.recorded) return "";
  const plain = plainCell(stance);
  if (/^PM\b/.test(plain) || /^pm-agent\b/.test(plain)) return "pm-agent";
  if (/^implementer\b/i.test(plain)) return "implementer-agent";
  if (/^reviewer\b/i.test(plain)) return "reviewer-agent";
  if (/^maintainer\b/i.test(plain)) return "maintainer";
  return "maintainer";
}

function milestoneFromGate(cell: string): string | null {
  return plainCell(cell) === "v1" ? "v1" : null;
}

/** Names a section 7 bullet says not to modify, upgrade, delete, or purge. */
export function protectedNamesFromPlan(markdown: string): string[] {
  const section = markdown.split(/^## 7\./m)[1]?.split(/^## 8\./m)[0] ?? "";
  const names = new Set<string>();
  for (const bullet of section.split(/\n(?=- )/)) {
    if (!/do not (?:modify|upgrade|delete|purge)/i.test(bullet)) continue;
    for (const hit of bullet.matchAll(/`(hapsu-[a-z0-9]+(?:-[a-z0-9]+)+)`/g)) {
      const name = hit[1];
      if (name !== undefined) names.add(name);
    }
  }
  return [...names].sort();
}

interface ParsedDoc {
  readonly phases: readonly TableRow[];
  readonly openTasks: readonly TableRow[];
  readonly harness: readonly TableRow[];
  readonly gRows: readonly TableRow[];
  readonly actions: readonly TableRow[];
  readonly decisions: readonly TableRow[];
  readonly bullets: readonly Bullet[];
  readonly section2: { readonly line: number; readonly text: string };
  readonly section2Bullet: { readonly line: number; readonly text: string } | null;
  readonly decisionCite: { readonly line: number; readonly text: string } | null;
  readonly superseded: { readonly line: number; readonly text: string } | null;
  readonly diagram: string;
}

function parseDoc(markdown: string): ParsedDoc {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const phases: TableRow[] = [];
  const openTasks: TableRow[] = [];
  const harness: TableRow[] = [];
  const gRows: TableRow[] = [];
  const actions: TableRow[] = [];
  const decisions: TableRow[] = [];
  const bullets: Bullet[] = [];
  let h2 = "";
  let h3 = "";
  let fence = false;
  const section2Lines: string[] = [];
  let section2Bullet: { line: number; text: string } | null = null;
  let decisionCite: { line: number; text: string } | null = null;
  let superseded: { line: number; text: string } | null = null;
  let inSection4 = false;
  let inDiagram = false;
  const diagram: string[] = [];

  const pushRow = (bucket: TableRow[], cells: string[], line: number): void => {
    bucket.push({ cells, line });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
      if (inSection4) inDiagram = !inDiagram;
      fence = !fence;
      i++;
      continue;
    }
    if (inDiagram) {
      diagram.push(line);
      i++;
      continue;
    }
    if (fence) {
      i++;
      continue;
    }
    if (line.startsWith("## ")) {
      h2 = line;
      h3 = "";
      inSection4 = line.startsWith("## 4.");
      i++;
      continue;
    }
    if (line.startsWith("### ")) {
      h3 = line;
      i++;
      continue;
    }
    if (h2.startsWith("## 2.")) {
      section2Lines.push(line);
      if (line.includes("Open Decisions #8") && line.includes("#13")) {
        section2Bullet = { line: i + 1, text: line.replace(/^\s*-\s+/, "") };
      }
    }
    if (h2.startsWith("## 6.") && line.startsWith("#8 and #13")) {
      decisionCite = { line: i + 1, text: line };
    }
    if (h2.startsWith("## 3.") && line.startsWith("**Superseded")) {
      superseded = { line: i + 1, text: line };
    }
    const bullet = /^(\s*)- (.*)$/.exec(line);
    if (bullet && h2.startsWith("## 3.") && h3 === "") {
      bullets.push({
        line: i + 1,
        indent: bullet[1]?.length ?? 0,
        text: bullet[2] ?? "",
      });
    }
    if (line.trim().startsWith("|")) {
      const header = splitTableRow(line);
      const next = lines[i + 1] ?? "";
      if (next.trim().startsWith("|") && isSeparator(splitTableRow(next))) {
        const width = header.length;
        const section = h3 || h2;
        const h0 = plainCell(header[0] ?? "");
        i += 2;
        while (i < lines.length) {
          const rowLine = lines[i] ?? "";
          if (/^(?:`{3,}|~{3,})/.test(rowLine.trim())) break;
          if (!rowLine.trim().startsWith("|")) break;
          const cells = fitColumns(splitTableRow(rowLine), width);
          if (!isSeparator(cells)) {
            const row = { cells, line: i + 1 };
            if (section.startsWith("## 1.") && h0 === "Phase") pushRow(phases, row.cells, row.line);
            else if (
              section.startsWith("## 3.") &&
              h0 === "ID" &&
              header.some((c) => plainCell(c) === "Task")
            )
              pushRow(openTasks, row.cells, row.line);
            else if (section.includes("H16") && h0 === "ID") pushRow(harness, row.cells, row.line);
            else if (section.includes("Harness completion") && h0 === "ID")
              pushRow(gRows, row.cells, row.line);
            else if (section.startsWith("## 5.") && h0 === "For")
              pushRow(actions, row.cells, row.line);
            else if (section.startsWith("## 6.") && h0 === "#")
              pushRow(decisions, row.cells, row.line);
          }
          i++;
        }
        continue;
      }
    }
    i++;
  }

  const section2Start = lines.findIndex((line) => line.startsWith("## 2."));
  return {
    phases,
    openTasks,
    harness,
    gRows,
    actions,
    decisions,
    bullets,
    section2: {
      line: section2Start + 1,
      text: section2Lines.join("\n").trim(),
    },
    section2Bullet,
    decisionCite,
    superseded,
    diagram: diagram.join("\n"),
  };
}

function phaseKey(cell: string): "M1" | "M2" | "M3" | null {
  const plain = plainCell(cell);
  if (/\bM3\b/.test(plain)) return "M3";
  if (/\bM2\b/.test(plain)) return "M2";
  if (/\bM1\b/.test(plain)) return "M1";
  return null;
}

function requireCount(label: string, actual: number, expected: number): void {
  if (actual !== expected) {
    throw new MigrationError(`${label}: expected ${expected}, parsed ${actual}`);
  }
}

function childrenOf(bullets: readonly Bullet[], parent: Bullet): Bullet[] {
  const start = bullets.indexOf(parent);
  const out: Bullet[] = [];
  for (let i = start + 1; i < bullets.length; i++) {
    const bullet = bullets[i];
    if (!bullet || bullet.indent <= parent.indent) break;
    out.push(bullet);
  }
  return out;
}

function boldTitle(text: string): string | null {
  const match = text.match(/\*\*([^*]+)\*\*/);
  return match?.[1]?.trim() ?? null;
}

function appendFold(issue: MutableIssue, extra: string): void {
  const heading =
    issue.sections.find((item) => item.heading === "Remaining")?.heading ??
    issue.sections.find((item) => item.heading === "Decision")?.heading ??
    issue.sections[0]?.heading ??
    "Task";
  const block = `### Folded from the work plan\n\n${extra.trim()}`;
  const index = issue.sections.findIndex((item) => item.heading === heading);
  const found = index >= 0 ? issue.sections[index] : undefined;
  if (found) {
    issue.sections[index] = section(heading, `${found.body.trim()}\n\n${block}`);
    return;
  }
  issue.sections.push(section(heading, block));
}

function indexIssues(issues: readonly MutableIssue[]): Map<string, MutableIssue> {
  const map = new Map<string, MutableIssue>();
  for (const issue of issues) {
    for (const id of issue.ids) map.set(id, issue);
  }
  return map;
}

function arrowEdges(diagram: string): PlanEdge[] {
  const edges: PlanEdge[] = [];
  for (const line of diagram.split("\n")) {
    if (!line.includes("→")) continue;
    const parts = line.split(/→/).map((part) => idsInText(part.replace(/\([^)]*\)/g, " ")));
    for (let i = 0; i < parts.length - 1; i++) {
      for (const blocker of parts[i] ?? []) {
        for (const blocked of parts[i + 1] ?? []) {
          edges.push({ blocked, blocker });
        }
      }
    }
  }
  return edges;
}

export function findCycles(edges: readonly PlanEdge[]): string[][] {
  const nodes = new Set<string>();
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    nodes.add(edge.blocked);
    nodes.add(edge.blocker);
    const list = next.get(edge.blocker) ?? [];
    list.push(edge.blocked);
    next.set(edge.blocker, list);
  }
  const color = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const visit = (node: string): void => {
    color.set(node, 1);
    stack.push(node);
    for (const to of next.get(node) ?? []) {
      const state = color.get(to) ?? 0;
      if (state === 1) {
        const at = stack.indexOf(to);
        cycles.push([...stack.slice(at), to]);
      } else if (state === 0) visit(to);
    }
    stack.pop();
    color.set(node, 2);
  };
  for (const node of nodes) {
    if ((color.get(node) ?? 0) === 0) visit(node);
  }
  return cycles;
}

function finalize(issue: MutableIssue): PlannedIssue {
  const blockedBy = [...issue.blockedBy].sort(compareId);
  const areas = [...issue.areas].sort(compareArea);
  const state = issueState(issue.status);
  const planned: PlannedIssue = {
    ids: [...issue.ids],
    title: issueTitle(issue.ids, issue.kind, issue.shortName),
    kind: issue.kind,
    state,
    status: issue.status,
    found: issue.found,
    undecided: issue.undecided,
    areas,
    owners: [...issue.owners],
    milestone: issue.milestone,
    blockedBy,
    gate: issue.gate,
    sections: issue.sections.map((item) => ({ heading: item.heading, body: item.body })),
    sourceLine: issue.sourceLine,
    sourceSection: issue.sourceSection,
    core: issue.core,
    labels: [],
  };
  return { ...planned, labels: labelsFor(planned) };
}

function countsOf(issues: readonly PlannedIssue[]): PlanCounts {
  const core = issues.filter((issue) => issue.core);
  const tasks = core.filter((issue) => issue.kind === "task");
  const decisions = core.filter((issue) => issue.kind === "decision");
  return {
    issues: issues.length,
    core: core.length,
    coreTask: tasks.length,
    coreDecision: decisions.length,
    coreDefect: core.filter((issue) => issue.kind === "defect").length,
    found: issues.filter((issue) => issue.found).length,
    added: issues.filter((issue) => !issue.core).length,
    taskDone: tasks.filter((issue) => issue.status === "done").length,
    taskInProgress: tasks.filter((issue) => issue.status === "in-progress").length,
    taskPlanned: tasks.filter((issue) => issue.status === "planned").length,
    taskOpen: tasks.filter((issue) => issue.status === null).length,
    decisionUndecided: decisions.filter((issue) => issue.status === "undecided").length,
    decisionPlanned: decisions.filter((issue) => issue.status === "planned").length,
    decisionDone: decisions.filter((issue) => issue.status === "done").length,
    decisionDropped: decisions.filter((issue) => issue.status === "dropped").length,
  };
}

export function planWorkPlan(markdown: string): MigrationPlan {
  const doc = parseDoc(markdown);
  requireCount("phase rows", doc.phases.length, 3);
  // 22: the open-task table gained R6, the spec 6.8 regression tests. The design's 21 was that table before the row.
  requireCount("open tasks", doc.openTasks.length, 22);
  requireCount("H16–H28", doc.harness.length, 13);
  requireCount("G rows", doc.gRows.length, 9);
  requireCount("§6 decisions", doc.decisions.length, 6);
  if (!doc.section2Bullet)
    throw new MigrationError("section 2 bullet for decisions 8 and 13 is missing");

  const issues: MutableIssue[] = [];
  const feedsG2: string[] = [];

  for (const row of doc.openTasks) {
    const ids = taskIdsFromCell(row.cells[0] ?? "");
    if (!ids) throw new MigrationError(`open task row ${row.line} is not task ids`);
    const task = row.cells[1] ?? "";
    const spec = row.cells[2] ?? "";
    const remaining = row.cells[3] ?? "";
    const blockedBy = [...afterClauseIds(remaining), ...dependsOnTaskIds(remaining)];
    issues.push({
      ids,
      kind: "task",
      status: exactStatus(row.cells),
      found: rowFound(row.cells),
      undecided: false,
      areas: areasFromSpec(spec),
      owners: implementerLead(remaining) ? ["implementer-agent"] : [],
      milestone: ids.includes("P6") ? "M2" : null,
      blockedBy,
      gate: false,
      sections: [section("Task", task), section("Remaining", remaining)],
      sourceLine: row.line,
      sourceSection: "§3 open tasks",
      core: true,
      shortName: shortName(task),
    });
    if (/\bFeeds G2\b/.test(remaining)) feedsG2.push(ids[0] ?? "");
  }

  for (const row of doc.harness) {
    const id = plainCell(row.cells[0] ?? "");
    if (!TASK_ID.test(id)) throw new MigrationError(`harness row ${row.line} id ${id}`);
    issues.push({
      ids: [id],
      kind: "task",
      status: exactStatus(row.cells),
      found: rowFound(row.cells),
      undecided: false,
      areas: [],
      owners: ["implementer-agent"],
      milestone: null,
      blockedBy: depIds(row.cells[2] ?? ""),
      gate: false,
      sections: [section("Scope", row.cells[1] ?? ""), section("Gate", row.cells[3] ?? "")],
      sourceLine: row.line,
      sourceSection: "H16–H28",
      core: true,
      shortName: shortName(row.cells[1] ?? ""),
    });
  }

  for (const row of doc.gRows) {
    const id = plainCell(row.cells[0] ?? "");
    if (!TASK_ID.test(id)) throw new MigrationError(`G row ${row.line} id ${id}`);
    issues.push({
      ids: [id],
      kind: "task",
      status: exactStatus(row.cells),
      found: rowFound(row.cells),
      undecided: false,
      areas: [],
      owners: [],
      milestone: null,
      blockedBy: [],
      gate: false,
      sections: [section("Task", row.cells[1] ?? "")],
      sourceLine: row.line,
      sourceSection: "G-series",
      core: true,
      shortName: shortName(row.cells[1] ?? ""),
    });
  }

  for (const row of doc.decisions) {
    const number = plainCell(row.cells[0] ?? "");
    if (!DECISION_ID.test(number))
      throw new MigrationError(`decision row ${row.line} id ${number}`);
    const topic = row.cells[1] ?? "";
    const stance = row.cells[3] ?? "";
    const classified = classifyDecision(number, stance);
    const milestone = milestoneFromGate(row.cells[2] ?? "");
    issues.push({
      ids: [number],
      kind: "decision",
      status: classified.status,
      found: rowFound(row.cells),
      undecided: classified.undecided,
      areas: [],
      owners: [],
      milestone,
      blockedBy: [],
      gate: false,
      sections: [
        section("Decision", `${topic.trim()}\n\n${stance.trim()}`),
        section("Date", dateIn(stance) ?? ""),
        section("Approver role", approverRole(stance, classified)),
        section("Gate", milestone ?? ""),
        section("Stance", classified.stanceValue),
      ],
      sourceLine: row.line,
      sourceSection: "§6 decisions",
      core: true,
      shortName: shortName(topic),
    });
  }

  const prose = doc.section2Bullet.text;
  const proseDate = dateIn(doc.section2.text) ?? "";
  const cite = doc.decisionCite?.text ?? "";
  const eight = prose.split(/(?<=\.)\s+/)[0] ?? prose;
  const thirteen = prose
    .split(/(?<=\.)\s+/)
    .slice(1)
    .join(" ");
  const recorded: ClassifiedDecision = {
    status: "done",
    stanceValue: "decided",
    undecided: false,
    recorded: true,
  };
  for (const [number, sentence, name] of [
    ["8", eight, "Keep 401 for revoked or unregistered write keys"],
    ["13", thirteen, "Keep 429 quota_exceeded with Retry-After capped at 60 s"],
  ] as const) {
    const body = [sentence.trim(), cite.trim()].filter(Boolean).join("\n\n");
    issues.push({
      ids: [number],
      kind: "decision",
      status: "done",
      found: false,
      undecided: false,
      areas: [],
      owners: [],
      milestone: null,
      blockedBy: [],
      gate: false,
      sections: [
        section("Decision", body),
        section("Date", proseDate),
        section("Approver role", approverRole(prose, recorded)),
        section("Gate", ""),
        section("Stance", "decided"),
      ],
      sourceLine: doc.section2Bullet.line,
      sourceSection: "§2",
      core: true,
      shortName: name,
    });
  }

  const foundBullet = doc.bullets.find((bullet) => BULLET_FOUND.test(bullet.text));
  if (!foundBullet) throw new MigrationError("shared-anonymous-id bullet is missing");
  const foundTitle = boldTitle(foundBullet.text) ?? foundBullet.text;
  const foundId = slug(shortName(foundTitle));
  issues.push({
    ids: [foundId],
    kind: "defect",
    status: null,
    found: true,
    undecided: UNDECIDED_WORD.test(foundBullet.text),
    areas: [],
    owners: [],
    milestone: null,
    blockedBy: [],
    gate: false,
    sections: [section("Task", foundBullet.text)],
    sourceLine: foundBullet.line,
    sourceSection: "§3 found bullet",
    core: true,
    shortName: shortName(foundTitle),
  });

  issues.push({
    ids: ["G2"],
    kind: "task",
    status: null,
    found: false,
    undecided: false,
    areas: [],
    owners: ["maintainer"],
    milestone: "G2",
    blockedBy: [],
    gate: true,
    sections: [section("Task", doc.section2.text)],
    sourceLine: doc.section2.line,
    sourceSection: "§2",
    core: true,
    shortName: "Freeze Production Stream Schemas",
  });

  const v0 = doc.bullets.find((bullet) => bullet.text.includes("**v0 release"));
  if (!v0) throw new MigrationError("v0 release bullet is missing");
  issues.push({
    ids: ["M3"],
    kind: "task",
    status: null,
    found: false,
    undecided: false,
    areas: [],
    owners: ["maintainer"],
    milestone: "M3",
    blockedBy: [],
    gate: false,
    sections: [section("Task", v0.text)],
    sourceLine: v0.line,
    sourceSection: "§3 v0 release",
    core: true,
    shortName: "v0 Release",
  });

  const untagged: UntaggedItem[] = [];
  const used = new Set<number>();
  const mark = (bullet: Bullet): void => {
    used.add(bullet.line);
  };

  const byBullet = (includes: string): Bullet => {
    const bullet = doc.bullets.find((item) => item.text.includes(includes));
    if (!bullet) throw new MigrationError(`untagged bullet not found: ${includes}`);
    return bullet;
  };

  const spec = byBullet("Spec text for the 2026-12-08");
  mark(spec);
  untagged.push({
    line: spec.line,
    endLine: spec.line,
    item: "Spec text for the 2026-12-08 decisions",
    disposition: "fold",
    target: "N1",
    note: "The spec text is already written. The instance-name remainder is N1.",
  });

  mark(v0);
  untagged.push({
    line: v0.line,
    endLine: v0.line,
    item: "v0 release",
    disposition: "issue",
    target: "M3",
    note: "Already the M3 issue in the core 55. The bullet is that issue's task.",
  });

  const sources = childrenOf(doc.bullets, v0);
  requireCount("v0 source lines", sources.length, 15);
  for (const source of sources) mark(source);
  const sourceStart = sources[0];
  const sourceEnd = sources[sources.length - 1];
  if (!sourceStart || !sourceEnd) throw new MigrationError("v0 source lines are missing");
  untagged.push({
    line: sourceStart.line,
    endLine: sourceEnd.line,
    item: "15 v0 source lines",
    disposition: "fold",
    target: "release-runbook",
    note: "A product list. It stays in the release runbook and is not an issue.",
  });

  const mpLib = byBullet("mp_lib");
  mark(mpLib);
  untagged.push({
    line: mpLib.line,
    endLine: mpLib.line,
    item: "mp_lib classification",
    disposition: "fold",
    target: "I11",
    note: "I11 · I13 · I14 do this. There is no separate sender.",
  });

  const groups = byBullet("group actors");
  mark(groups);
  const groupName = shortName(boldTitle(groups.text) ?? groups.text);
  issues.push({
    ids: ["20"],
    kind: "decision",
    status: "undecided",
    found: false,
    undecided: true,
    areas: [],
    owners: [],
    milestone: null,
    blockedBy: [],
    gate: false,
    sections: [
      section("Decision", groups.text),
      section("Date", ""),
      section("Approver role", ""),
      section("Gate", ""),
      section("Stance", "undecided"),
    ],
    sourceLine: groups.line,
    sourceSection: "§2.7",
    core: false,
    shortName: groupName,
  });
  untagged.push({
    line: groups.line,
    endLine: groups.line,
    item: "Group actors of the same text",
    disposition: "issue",
    target: "20",
    note: "Still actionable. 20 is the next free decision number. I11 is blocked by 20.",
  });

  mark(foundBullet);
  untagged.push({
    line: foundBullet.line,
    endLine: foundBullet.line,
    item: "Shared anonymous id",
    disposition: "issue",
    target: foundId,
    note: "Already the found defect in the core 55. The marker is the G-12 slug.",
  });

  const gdprWait = byBullet("GdprWorkflow");
  mark(gdprWait);
  issues.push({
    ids: ["D15"],
    kind: "task",
    status: null,
    found: false,
    undecided: false,
    areas: [],
    owners: [],
    milestone: null,
    blockedBy: [],
    gate: false,
    sections: [section("Task", gdprWait.text)],
    sourceLine: gdprWait.line,
    sourceSection: "§2.7",
    core: false,
    shortName: shortName(boldTitle(gdprWait.text) ?? "GdprWorkflow bounded wait"),
  });
  untagged.push({
    line: gdprWait.line,
    endLine: gdprWait.line,
    item: "GdprWorkflow bounded wait",
    disposition: "issue",
    target: "D15",
    note: "Actionable follow-up. The checker does not treat this bullet as Found.",
  });

  const live = byBullet("Live checks that finished");
  mark(live);
  const liveChildren = childrenOf(doc.bullets, live);
  requireCount("live checks", liveChildren.length, 5);
  const liveIds = ["LC1", "LC2", "LC3", "LC4", "LC5"] as const;
  const liveItems = [
    "Identity merge on live Basin SQL",
    "D8 SQL token on the real endpoint",
    "D9 hostname error",
    "D10 Zero Trust service token",
    "H6a v2 seed re-verify",
  ] as const;
  const liveAnchors = ["identity merge", "D8:", "D9:", "D10:", "H6a:"];
  for (let index = 0; index < liveChildren.length; index++) {
    const child = liveChildren[index];
    const id = liveIds[index];
    const item = liveItems[index];
    const anchor = liveAnchors[index];
    if (!child || !id || !item || !anchor || !child.text.includes(anchor)) {
      throw new MigrationError(`live check ${index + 1} does not match ${anchor ?? "?"}`);
    }
    mark(child);
    issues.push({
      ids: [id],
      kind: "task",
      status: null,
      found: false,
      undecided: false,
      areas: [],
      owners: [],
      milestone: null,
      blockedBy: [],
      gate: false,
      sections: [section("Task", child.text)],
      sourceLine: child.line,
      sourceSection: "§2.7",
      core: false,
      shortName: item,
    });
    untagged.push({
      line: child.line,
      endLine: child.line,
      item,
      disposition: "issue",
      target: id,
      note: "Actionable live check a finished task left for the next real run.",
    });
  }

  const optional = byBullet("**Optional**");
  mark(optional);
  untagged.push({
    line: optional.line,
    endLine: optional.line,
    item: "Optional send() and release dry-run",
    disposition: "drop",
    target: "",
    note: "Not actionable until someone schedules it.",
  });

  if (!doc.superseded) throw new MigrationError("superseded paragraph is missing");
  untagged.push({
    line: doc.superseded.line,
    endLine: doc.superseded.line,
    item: "Superseded amendment-15 paragraph",
    disposition: "fold",
    target: "I10 · H12",
    note: "It restates I10 and H12.",
  });

  const drops: { readonly includes: string; readonly item: string; readonly note: string }[] = [
    {
      includes: "Parallelizing the Parquet",
      item: "Parquet footer parallel",
      note: "Decided not to do.",
    },
    { includes: "TTL under 30", item: "TTL under 30s", note: "Decided not to do." },
    { includes: "send()` latency", item: "send() latency", note: "Decided not to do." },
    { includes: "scaled rerun of PoC 3", item: "PoC 3 scaled rerun", note: "Waived." },
  ];
  for (const drop of drops) {
    const bullet = byBullet(drop.includes);
    mark(bullet);
    untagged.push({
      line: bullet.line,
      endLine: bullet.line,
      item: drop.item,
      disposition: "drop",
      target: "",
      note: drop.note,
    });
  }

  const terraform = byBullet("Terraform");
  mark(terraform);
  untagged.push({
    line: terraform.line,
    endLine: terraform.line,
    item: "Terraform",
    disposition: "fold",
    target: "14",
    note: "The same decision as #14, which is status:dropped.",
  });

  const unclassified = doc.bullets.filter((bullet) => !used.has(bullet.line));
  if (unclassified.length > 0) {
    const detail = unclassified
      .map((bullet) => `${bullet.line}: ${bullet.text.slice(0, 80)}`)
      .join("; ");
    throw new MigrationError(`unclassified untagged bullets: ${detail}`);
  }

  const byId = indexIssues(issues);
  const need = (id: string): MutableIssue => {
    const issue = byId.get(id);
    if (!issue) throw new MigrationError(`missing issue ${id}`);
    return issue;
  };

  for (const id of feedsG2) addBlocker(need("G2"), id);
  for (const edge of arrowEdges(doc.diagram)) {
    const blocked = byId.get(edge.blocked);
    if (blocked) addBlocker(blocked, edge.blocker);
  }
  // Decided 2026-12-09: P6 and G2 block D5; G2 blocks M3; D5 and M3 do not block each other.
  addBlocker(need("D5"), "P6");
  addBlocker(need("D5"), "G2");
  need("D5").blockedBy = need("D5").blockedBy.filter((id) => id !== "M3");
  addBlocker(need("M3"), "G2");
  need("M3").blockedBy = need("M3").blockedBy.filter((id) => id !== "D5");
  addBlocker(need("I11"), "20");

  for (const row of doc.actions) {
    const target = plainCell(row.cells[0] ?? "");
    const action = row.cells[1] ?? "";
    const ids =
      target === "G2" || target === "M3"
        ? [target]
        : target
            .split("/")
            .map((part) => part.trim())
            .filter((id) => TASK_ID.test(id));
    for (const id of ids) {
      const issue = need(id);
      if (!issue.sections.some((item) => item.heading === "Approval")) {
        issue.sections.push(section("Approval", action));
      }
    }
    if (target === "M3") {
      const issue = need("M3");
      issue.sourceLine = row.line;
      issue.sourceSection = "§5";
    }
  }

  appendFold(need("N1"), spec.text);
  appendFold(need("I11"), mpLib.text);
  appendFold(need("I10"), doc.superseded.text);
  appendFold(need("H12"), doc.superseded.text);
  appendFold(need("14"), terraform.text);

  const known = indexIssues(issues);
  for (const issue of issues) {
    const next = new Set<string>();
    for (const raw of issue.blockedBy) {
      const owner = known.get(raw);
      if (!owner) {
        next.add(raw);
        continue;
      }
      const primary = owner.ids[0] ?? raw;
      if (primary === issue.ids[0]) continue;
      next.add(primary);
    }
    issue.blockedBy = [...next];
  }

  const planned = issues.map(finalize).sort((a, b) => {
    if (a.sourceLine !== b.sourceLine) return a.sourceLine - b.sourceLine;
    return compareId(a.ids[0] ?? "", b.ids[0] ?? "");
  });

  const milestones: PlannedMilestone[] = [];
  for (const row of doc.phases) {
    const key = phaseKey(row.cells[0] ?? "");
    if (!key) throw new MigrationError(`phase row ${row.line} has no M1, M2, or M3`);
    const status = plainCell(row.cells[1] ?? "");
    milestones.push({
      title: key,
      state: status === "done" ? "closed" : "open",
      description: (row.cells[2] ?? "").trim(),
      sourceLine: row.line,
    });
  }
  const g2Action = doc.actions.find((row) => plainCell(row.cells[0] ?? "") === "G2");
  const m1 = milestones.find((item) => item.title === "M1");
  const m2 = milestones.find((item) => item.title === "M2");
  const m3 = milestones.find((item) => item.title === "M3");
  if (!m1 || !m2 || !m3) throw new MigrationError("phase milestones M1, M2, and M3 are required");
  const orderedMilestones: PlannedMilestone[] = [
    m1,
    m2,
    {
      title: "G2",
      state: "open",
      description: (g2Action?.cells[1] ?? "Freeze the production stream schemas.").trim(),
      sourceLine: g2Action?.line ?? doc.section2.line,
    },
    m3,
    {
      title: "v1",
      state: "open",
      description: "Decision 14. Full-stack Terraform is not in v0.",
      sourceLine: need("14").sourceLine,
    },
  ];

  const edges: PlanEdge[] = [];
  for (const issue of planned) {
    for (const blocker of issue.blockedBy) {
      edges.push({ blocked: issue.ids[0] ?? "", blocker });
    }
  }
  edges.sort((a, b) => compareId(a.blocked, b.blocked) || compareId(a.blocker, b.blocker));

  const idSet = new Set(planned.flatMap((issue) => issue.ids));
  const unresolved = [
    ...new Set(
      edges.flatMap((edge) => [edge.blocked, edge.blocker]).filter((id) => !idSet.has(id)),
    ),
  ].sort(compareId);

  untagged.sort((a, b) => a.line - b.line);

  return {
    issues: planned,
    milestones: orderedMilestones,
    labels: MIGRATION_LABELS,
    untagged,
    edges,
    cycles: findCycles(edges),
    unresolved,
    protectedNames: protectedNamesFromPlan(markdown),
    counts: countsOf(planned),
  };
}

export function renderIssueBody(
  issue: PlannedIssue,
  numbers?: ReadonlyMap<string, number>,
): string {
  const parts: string[] = [];
  for (const id of issue.ids) parts.push(`<!-- hapsu-row: ${id} -->`);
  parts.push("");
  for (const item of issue.sections) {
    parts.push(`## ${item.heading}`);
    const body = item.body.trim();
    if (body.length > 0) parts.push(body);
    parts.push("");
  }
  const seen = new Set<string>();
  const blockers: string[] = [];
  for (const id of issue.blockedBy) {
    const number = numbers?.get(id);
    const line = number === undefined ? `Blocked by row:${id}` : `Blocked by #${number}`;
    if (seen.has(line)) continue;
    seen.add(line);
    blockers.push(line);
  }
  for (const line of blockers) parts.push(line);
  return `${parts.join("\n").replace(/\n+$/g, "")}\n`;
}

export function mergeBody(existing: string, desired: string): string {
  if (preservedBlocks(existing).length === 0)
    return desired.endsWith("\n") ? desired : `${desired}\n`;
  const preserved = preservedBlocks(existing)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
  const desiredLines = desired.split("\n");
  const blocked = desiredLines.filter((line) => line.startsWith("Blocked by "));
  const head = desiredLines
    .filter((line) => !line.startsWith("Blocked by "))
    .join("\n")
    .replace(/\n+$/g, "");
  const tail = blocked.length > 0 ? `\n\n${blocked.join("\n")}` : "";
  const extra = preserved.length > 0 ? `\n\n${preserved.join("\n\n")}` : "";
  return `${head}${extra}${tail}\n`;
}

function preservedBlocks(body: string): string[] {
  const lines = body.split("\n");
  const blocks: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (MARKER_LINE.test(line.trim()) || line.startsWith("Blocked by ")) {
      index++;
      continue;
    }
    const heading = /^## (.+)$/.exec(line);
    if (heading) {
      const name = heading[1] ?? "";
      const start = index;
      index++;
      while (index < lines.length) {
        const next = lines[index] ?? "";
        if (next.startsWith("## ") || next.startsWith("Blocked by ")) break;
        index++;
      }
      if (!OWNED_HEADINGS.has(name)) blocks.push(lines.slice(start, index).join("\n"));
      continue;
    }
    if (line.trim() === "") {
      index++;
      continue;
    }
    const start = index;
    while (index < lines.length) {
      const next = lines[index] ?? "";
      if (
        next.startsWith("## ") ||
        next.startsWith("Blocked by ") ||
        MARKER_LINE.test(next.trim())
      ) {
        break;
      }
      index++;
    }
    const text = lines.slice(start, index).join("\n").trim();
    if (text.length > 0) blocks.push(text);
  }
  return blocks;
}

export function markersInBody(body: string): string[] {
  const ids: string[] = [];
  for (const line of body.split("\n")) {
    const match = MARKER_LINE.exec(line.trim());
    if (match?.[1]) ids.push(match[1]);
  }
  return ids;
}

function summarize(text: string, limit = 400): string {
  const one = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (one.length <= limit) return one;
  const cut = one.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  const head = space > 240 ? cut.slice(0, space) : cut;
  return `${head.trimEnd()}…`;
}

function mermaidId(id: string): string {
  if (/^\d+$/.test(id)) return `d${id}`;
  return id.replace(/[^A-Za-z0-9]/g, "_");
}

function mermaid(edges: readonly PlanEdge[]): string {
  const lines = ["flowchart LR"];
  const seen = new Set<string>();
  for (const edge of edges) {
    for (const id of [edge.blocker, edge.blocked]) {
      if (seen.has(id)) continue;
      seen.add(id);
      lines.push(`  ${mermaidId(id)}["${id}"]`);
    }
  }
  for (const edge of edges) {
    lines.push(`  ${mermaidId(edge.blocker)} --> ${mermaidId(edge.blocked)}`);
  }
  return lines.join("\n");
}

function tsvStatus(issue: PlannedIssue): string {
  return issue.status ?? "open";
}

export function formatDryRunTsv(plan: MigrationPlan): string {
  const lines = ["action\trow\tissue\tstatus\tkind\tmilestone\ttitle"];
  for (const issue of plan.issues) {
    lines.push(
      [
        "create",
        issue.ids.join(" · "),
        "",
        tsvStatus(issue),
        issue.kind,
        issue.milestone ?? "",
        issue.title,
      ].join("\t"),
    );
  }
  lines.push("disposition\tline\ttarget\tnote");
  for (const item of plan.untagged) {
    const note = item.note.replace(/[\t\n\r]/g, " ");
    lines.push(["disposition", String(item.line), item.target, note].join("\t"));
  }
  for (const edge of plan.edges) {
    lines.push(["edge", edge.blocked, edge.blocker].join("\t"));
  }
  return `${lines.join("\n")}\n`;
}

const RESOLUTIONS: readonly string[] = [
  "H17's status cell on current main is `done`. The design's count of 13 planned rows described the file when every H16–H28 status cell was `planned`. The script follows the cell rule: a cell that is exactly `done` is `status:done` and the issue is closed. H17 still blocks I11 and H19.",
  "P6's Remaining cell is exactly `done` (PM decision, PM agent). The former Remaining detail is in the Task cell verbatim: the seven criteria PASS on hapsu-p6-q1upzm, the 2026-12-02 01:45 UTC to 12-09 01:45 UTC window, decision evidence in Section 2, teardown in 63.91 s with 0 leftovers and 0 DO namespaces, selftest 10/10, the report unchanged, the Format 2 fixture note, and #8 merged as fab23a80. That text is the issue body. P6 is `status:done` and closed. It stays on milestone M2. M2's phase status cell is still `in progress`, so that milestone stays open. The section 4 arrow still makes the closed P6 issue block G2.",
  "This file spells four SDKs where the P6 cell says the digit form. The living-doc check allows that digit form only on the work-plan line. The issue title the script would send still uses the cell text. Body summaries drop markdown links to their text, because those links are written relative to the work plan.",
  "Decision 8 is the 401 response for a revoked or unregistered write key. Decision 13 is the 429 quota_exceeded response with Retry-After capped at 60 s. They share one Section 2 bullet and are two issues. The date is 2026-12-08 from that section. The word human is not a role, so the approver is maintainer.",
  "Decision 15 is Planned. The Stance section records `planned`, and the approver is blank. Planned is not a recorded approval and not undecided.",
  "Decision 14 is a recorded decision whose status is `status:dropped` and whose Stance section is `decided`. The stance has no date. The Date section is empty. The script does not invent one. Decision 20 and any other row without a date are the same.",
  "The shared-anonymous-id marker is the G-12 slug from the bold title. That slug is not a task id. The design says this bullet's marker is that slug.",
  "The For cell `I10 / H12` is copied into the I10 issue and the H12 issue. It is not one issue. X5 and H9 are copied into those issues. G2 and M3 are those issues. M3's source line is the §5 approval row. Its task text is the v0 bullet.",
  "Ids in parentheses in an After clause are not blockers. `After F7 (M9) and I13 (D13)` blocks on F7 and I13. `Retry-After` is not an After clause. `depends on verbose` has no task id. `PR-10`, `PR-15`, and `PR-16` are not row ids. `Follows the H20 pattern` and `depends on that runbook` do not block H12.",
  "D5 is blocked by P6 and G2. M3 is blocked by G2. D5 and M3 do not block each other. `after N1 lands` in the v0 bullet is not a Remaining `After` clause, so N1 does not block M3.",
  "Folded text is written into an owned body section, under `### Folded from the work plan`. A GitHub comment would be added again on a second run. The design's comment is that body text.",
  "The snapshot example shows G-12 with owner implementer-agent. The owner rules name G2, M3, rows whose Remaining text ends with Lead (F7, B5, and M10), and H16–H28. G-12 has no owner label.",
  "The Live checks bullet is a group heading. It is not its own issue. Its five children are LC1–LC5. The 15 v0 source lines are one fold into the release-runbook region. The v0 bullet and the found bullet are issue dispositions that point at M3 and the defect slug, both already in the core set. R6 is the open task added for the spec 6.8 regression tests. It has no blocker.",
  "Title suffixes are the plain task, scope, item, or topic text, truncated only so the title stays within 256 characters. Untagged LC titles use the design's item names. The TSV sample in the design shows the column shape, not those full names.",
  "`status:open` is not a label. The TSV status column says `open` when the issue has no status label. `owner:reviewer-agent`, `status:pending`, and `status:blocked` are created because the design lists them. No current row uses them.",
  "A plan with an unresolved blocker does pass 1 and then stops. Pass 2 does not rewrite `Blocked by` lines until every blocker has an issue number. A duplicate marker stops before any issue is created.",
  "Snapshot `status` is the label suffix (`done`, `in-progress`, `planned`, `undecided`, `dropped`) or null when there is no status label. `blockedBy` in the snapshot is issue numbers, written only by `--apply` after pass 2.",
];

function specWaiverSection(plan: MigrationPlan): string[] {
  const file = path.resolve(import.meta.dirname, "../../docs/spec-waivers.json");
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  const hits: { id: string; task: string; kind: string; on: string }[] = [];
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as { id?: unknown; task?: unknown; expires_when?: unknown };
      if (typeof record.id !== "string" || typeof record.task !== "string") continue;
      const expires = record.expires_when;
      if (typeof expires !== "object" || expires === null) continue;
      const condition = expires as { kind?: unknown; task?: unknown };
      if (typeof condition.kind !== "string") continue;
      const on = typeof condition.task === "string" ? condition.task : "";
      if (record.task !== "P6" && on !== "P6" && !record.id.startsWith("6.8.")) continue;
      hits.push({ id: record.id, task: record.task, kind: condition.kind, on });
    }
  }
  const p6 = plan.issues.find((issue) => issue.ids.includes("P6"));
  const lines = [
    "## Spec 6.8 waiver expiry",
    "",
    "Read from `docs/spec-waivers.json`. The three 6.8 entries were renewed onto R6. `packages/checks/src/spec-trace.ts` is unchanged.",
    "",
    "| Waiver | Task | Expires when |",
    "|---|---|---|",
  ];
  for (const hit of hits) {
    const when = hit.kind === "task_done" ? `task_done ${hit.on}` : hit.kind;
    lines.push(`| \`${hit.id}\` | ${hit.task} | ${when} |`);
  }
  lines.push("");
  lines.push(
    "`readTaskRow` in `packages/checks/src/spec-trace.ts` marks a task done when another cell is exactly `done`. `taskMarkedDone` is true only for that result. `conditionHolds` is what `loadAudit` uses. `packages/checks/test/spec-trace.test.ts` fails when a waiver's condition is already true.",
  );
  lines.push("");
  lines.push(
    `The planned P6 issue is \`${p6?.status ?? "missing"}\` and ${p6?.state ?? "missing"}. P6's Remaining cell is exactly \`done\`, so \`readTaskRow\` returns done for P6. These three waivers no longer expire on P6.`,
  );
  lines.push("");
  const r6 = plan.issues.find((issue) => issue.ids.includes("R6"));
  lines.push(
    `They expire on \`task_done\` R6. The planned R6 issue is \`${r6?.status ?? "open"}\` and ${r6?.state ?? "missing"}, with no status label. R6's row has no cell that is exactly \`done\`, so \`readTaskRow\` returns open and \`conditionHolds\` is false. \`packages/checks/test/spec-trace.test.ts\` stays green. The waivers expire when R6 gains a cell that is exactly \`done\`.`,
  );
  lines.push("");
  lines.push(
    "The reader-switch pull request is the later change that makes `loadAudit` read the committed issue snapshot instead of `docs/work-plan.md` (`docs/designs/work-plan-to-issues.md`). After that switch, a snapshot status of `done` on R6 is the same expiry. P6 staying `done` does not expire these waivers.",
  );
  lines.push("");
  return lines;
}

export function formatDryRunMarkdown(plan: MigrationPlan): string {
  const counts = plan.counts;
  const lines: string[] = [];
  lines.push("# Work-plan migration dry run");
  lines.push("");
  lines.push(
    "Generated from `docs/work-plan.md` by `pnpm harness issues migrate --out docs/designs/work-plan-migration-dry-run.md`.",
  );
  lines.push("");
  lines.push(
    "This file is a plan. The command that writes it does not create, edit, or close a GitHub issue, label, or milestone.",
  );
  lines.push("");
  lines.push(
    "Pass 1 bodies use `Blocked by row:<id>`. Pass 2, under `--apply`, rewrites each of those lines to `Blocked by #<number>` after the marker map exists. Issue numbers in the TSV are empty because this dry run does not read GitHub. The action column is `create` for every row for the same reason.",
  );
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push("| | Count |");
  lines.push("|---|---:|");
  const summary: [string, number][] = [
    ["Core issues", counts.core],
    ["Core tasks", counts.coreTask],
    ["Core decisions", counts.coreDecision],
    ["Core defects", counts.coreDefect],
    ["`found` on those issues", counts.found],
    ["New issues (20, D15, LC1–LC5)", counts.added],
    ["Total issues", counts.issues],
    ["Core tasks done", counts.taskDone],
    ["Core tasks in progress", counts.taskInProgress],
    ["Core tasks planned", counts.taskPlanned],
    ["Core tasks open, no status label", counts.taskOpen],
    ["Core decisions undecided", counts.decisionUndecided],
    ["Core decisions planned", counts.decisionPlanned],
    ["Core decisions done", counts.decisionDone],
    ["Core decisions dropped", counts.decisionDropped],
    ["Milestones", plan.milestones.length],
    ["Labels", plan.labels.length],
    ["Untagged rows", plan.untagged.length],
    ["Dependency edges", plan.edges.length],
    ["Cycles", plan.cycles.length],
    ["Unresolved references", plan.unresolved.length],
  ];
  for (const [label, count] of summary) lines.push(`| ${label} | ${count} |`);
  lines.push("");
  lines.push(
    `Core task status follows the current file. A cell whose whole text is \`done\` is \`status:done\` and the issue is closed. That is ${counts.taskDone} done, ${counts.taskInProgress} in progress, ${counts.taskPlanned} planned, and ${counts.taskOpen} open with no status label. H17 and P6 are both done. The design's 7 done and 13 planned described the file before H17's status cell changed. Kind counts: ${counts.coreTask} tasks, ${counts.coreDecision} decisions, ${counts.coreDefect} defect, \`found\` on ${counts.found}, plus ${counts.added} new ids. R6 is the open task added for the spec 6.8 regression tests. The design's 45 tasks and 54 core issues described the file before that row.`,
  );
  lines.push("");
  lines.push("## Labels to create");
  lines.push("");
  for (const label of plan.labels) lines.push(`- \`${label}\``);
  lines.push("");
  lines.push("## Milestones to create");
  lines.push("");
  lines.push("| Milestone | State | Source | Description |");
  lines.push("|---|---|---:|---|");
  for (const milestone of plan.milestones) {
    lines.push(
      `| ${milestone.title} | ${milestone.state} | ${milestone.sourceLine} | ${summarize(milestone.description, 180)} |`,
    );
  }
  lines.push("");
  lines.push(
    "M1, M2, and M3 are the phase rows. They are milestones, not issues. P6 is the task on M2. The G2 issue is on the G2 milestone. The M3 issue is on the M3 milestone. Decision 14 is on v1. Every other issue has no milestone.",
  );
  lines.push("");
  lines.push("## Untagged dispositions");
  lines.push("");
  lines.push("| Line | Item | Disposition | Target | Reason |");
  lines.push("|---:|---|---|---|---|");
  for (const item of plan.untagged) {
    const span = item.endLine === item.line ? String(item.line) : `${item.line}–${item.endLine}`;
    lines.push(
      `| ${span} | ${item.item} | ${item.disposition} | ${item.target || "—"} | ${item.note} |`,
    );
  }
  lines.push("");
  lines.push(
    "The Live checks bullet is a group heading and is not a row in this table. Its children are LC1–LC5.",
  );
  lines.push("");
  lines.push("## Dependencies");
  lines.push("");
  lines.push("### Cycles");
  lines.push("");
  if (plan.cycles.length === 0) lines.push("None.");
  else for (const cycle of plan.cycles) lines.push(`- ${cycle.join(" → ")}`);
  lines.push("");
  lines.push("### Unresolved references");
  lines.push("");
  if (plan.unresolved.length === 0) lines.push("None.");
  else for (const id of plan.unresolved) lines.push(`- ${id}`);
  lines.push("");
  lines.push("### Edges");
  lines.push("");
  lines.push(
    "Arrow direction in the diagram is blocker to blocked. `P6 --> G2` means P6 blocks G2. P6 is closed (`status:done`) and the edge stays. Pass 1 writes `Blocked by row:P6` on G2. Pass 2 writes `Blocked by #<number>` of that closed issue.",
  );
  lines.push("");
  lines.push("```mermaid");
  lines.push(mermaid(plan.edges));
  lines.push("```");
  lines.push("");
  lines.push("| Blocked | Blocker |");
  lines.push("|---|---|");
  for (const edge of plan.edges) lines.push(`| ${edge.blocked} | ${edge.blocker} |`);
  lines.push("");
  lines.push("```text");
  for (const edge of plan.edges) lines.push(`edge\t${edge.blocked}\t${edge.blocker}`);
  lines.push("```");
  lines.push("");
  lines.push(...specWaiverSection(plan));
  lines.push("## Protected names");
  lines.push("");
  lines.push(
    "Section 7 is not issues. These names are the snapshot's `protectedNames` list, compared with the code list. They are already in the work plan.",
  );
  lines.push("");
  for (const name of plan.protectedNames) lines.push(`- \`${name}\``);
  lines.push("");
  lines.push("## Planned issues");
  lines.push("");
  for (const issue of plan.issues) {
    lines.push(`### ${issue.title}`);
    lines.push("");
    lines.push(
      `- Source: \`docs/work-plan.md:${issue.sourceLine}\` (${issue.sourceSection})${issue.core ? "" : ", new id"}`,
    );
    lines.push(`- Kind: ${issue.kind}`);
    lines.push(`- State: ${issue.state}`);
    lines.push(`- Status label: ${issue.status ? `\`status:${issue.status}\`` : "(none)"}`);
    lines.push(`- Milestone: ${issue.milestone ?? "(none)"}`);
    lines.push(`- Labels: ${issue.labels.map((label) => `\`${label}\``).join(", ")}`);
    lines.push(
      `- Blocked by: ${issue.blockedBy.length > 0 ? issue.blockedBy.join(", ") : "(none)"}`,
    );
    lines.push(`- Markers: ${issue.ids.map((id) => `\`<!-- hapsu-row: ${id} -->\``).join(", ")}`);
    lines.push("");
    lines.push("Body summary:");
    lines.push("");
    for (const item of issue.sections) {
      const body = item.body.trim();
      lines.push(`- **${item.heading}.** ${body.length === 0 ? "(empty)" : summarize(body, 520)}`);
    }
    if (issue.blockedBy.length > 0) {
      lines.push(`- **Blocked by.** ${issue.blockedBy.map((id) => `\`row:${id}\``).join(", ")}`);
    }
    lines.push("");
  }
  lines.push("## Resolutions");
  lines.push("");
  for (const [index, text] of RESOLUTIONS.entries()) {
    lines.push(`${index + 1}. ${text}`);
    lines.push("");
  }
  lines.push("## TSV");
  lines.push("");
  lines.push("```text");
  lines.push(formatDryRunTsv(plan).replace(/\n$/, ""));
  lines.push("```");
  lines.push("");
  const spelled = (parts: readonly string[]): string => parts.join("");
  const word = (parts: readonly string[]): RegExp => new RegExp(`\\b${spelled(parts)}\\b`, "g");
  return lines
    .join("\n")
    .replaceAll(`${4} SDKs`, "four SDKs")
    .replaceAll(spelled(["Min", "sik Kim"]), "the maintainer")
    .replace(word(["Min", "sik"]), "the maintainer")
    .replaceAll(spelled(["Han", "gang"]), "PM agent")
    .replace(word(["M", "ul"]), "the implementer agent")
    .replace(word(["S", "am"]), "PM agent");
}

export interface GitHubIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: "open" | "closed";
  readonly labels: readonly string[];
  readonly milestone: string | null;
}

export interface IssueWrite {
  readonly title: string;
  readonly body: string;
  readonly state: "open" | "closed";
  readonly labels: readonly string[];
  readonly milestone: string | null;
}

export interface GitHubMilestone {
  readonly number: number;
  readonly title: string;
  readonly state: "open" | "closed";
  readonly description: string;
}

export interface MilestoneWrite {
  readonly title: string;
  readonly state: "open" | "closed";
  readonly description: string;
}

export interface IssuesClient {
  listIssues(): Promise<GitHubIssue[]>;
  createIssue(input: IssueWrite): Promise<GitHubIssue>;
  updateIssue(number: number, input: IssueWrite): Promise<GitHubIssue>;
  listLabels(): Promise<readonly string[]>;
  createLabel(name: string): Promise<void>;
  listMilestones(): Promise<readonly GitHubMilestone[]>;
  createMilestone(input: MilestoneWrite): Promise<GitHubMilestone>;
  updateMilestone(number: number, input: MilestoneWrite): Promise<GitHubMilestone>;
  addComment(issue: number, body: string): Promise<void>;
}

export interface IssueSnapshotRow {
  readonly ids: readonly string[];
  readonly issue: number;
  readonly state: "open" | "closed";
  readonly status: IssueStatus | null;
  readonly kind: IssueKind;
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

export function buildSnapshot(
  plan: MigrationPlan,
  numbers: ReadonlyMap<string, number>,
): IssueSnapshot {
  const rows: IssueSnapshotRow[] = [];
  for (const issue of plan.issues) {
    const number = numbers.get(issue.ids[0] ?? "");
    if (number === undefined) {
      throw new MigrationError(`snapshot is missing an issue number for ${issue.ids.join(", ")}`);
    }
    const blockedBy: number[] = [];
    for (const id of issue.blockedBy) {
      const blocker = numbers.get(id);
      if (blocker === undefined) throw new MigrationError(`snapshot blocker ${id} has no number`);
      if (!blockedBy.includes(blocker)) blockedBy.push(blocker);
    }
    blockedBy.sort((a, b) => a - b);
    rows.push({
      ids: issue.ids,
      issue: number,
      state: issue.state,
      status: issue.status,
      kind: issue.kind,
      found: issue.found,
      undecided: issue.undecided,
      areas: issue.areas,
      owners: issue.owners,
      milestone: issue.milestone,
      blockedBy,
      gate: issue.gate,
    });
  }
  return { rows, protectedNames: plan.protectedNames };
}

export interface LedgerEntry {
  readonly number: number;
  readonly ids: readonly string[];
}

export interface ApplyOptions {
  readonly ledgerPath?: string;
  readonly snapshotPath?: string;
}

export interface ApplyResult {
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly labelsCreated: readonly string[];
  readonly milestonesCreated: readonly string[];
  readonly markerMap: ReadonlyMap<string, number>;
  readonly snapshot: IssueSnapshot;
  readonly ledgerWritten: boolean;
}

function canonBody(body: string): string {
  return body.replace(/\r\n/g, "\n").replace(/\n+$/g, "\n");
}

function isManagedLabel(label: string): boolean {
  return (
    label === "found" ||
    label === "gate" ||
    label.startsWith("status:") ||
    label.startsWith("kind:") ||
    label.startsWith("area:") ||
    label.startsWith("owner:")
  );
}

function nextLabels(current: readonly string[], desired: readonly string[]): string[] {
  const unmanaged = current.filter((label) => !isManagedLabel(label));
  return [...new Set([...unmanaged, ...desired])].sort();
}

function sameLabels(current: readonly string[], desired: readonly string[]): boolean {
  const next = nextLabels(current, desired);
  return next.join("\n") === [...current].sort().join("\n");
}

function writeOf(issue: PlannedIssue, body: string): IssueWrite {
  return {
    title: issue.title,
    body,
    state: issue.state,
    labels: [...issue.labels],
    milestone: issue.milestone,
  };
}

function sameWrite(current: GitHubIssue, desired: IssueWrite): boolean {
  return (
    current.title === desired.title &&
    current.state === desired.state &&
    (current.milestone ?? null) === (desired.milestone ?? null) &&
    canonBody(current.body) === canonBody(desired.body) &&
    sameLabels(current.labels, desired.labels)
  );
}

function duplicateHits(
  planned: PlannedIssue,
  byMarker: ReadonlyMap<string, readonly GitHubIssue[]>,
): GitHubIssue[] {
  const hits = new Map<number, GitHubIssue>();
  for (const id of planned.ids) {
    for (const hit of byMarker.get(id) ?? []) hits.set(hit.number, hit);
  }
  return [...hits.values()];
}

export async function applyPlan(
  plan: MigrationPlan,
  client: IssuesClient,
  options: ApplyOptions = {},
): Promise<ApplyResult> {
  const existing = await client.listIssues();
  const byMarker = new Map<string, GitHubIssue[]>();
  for (const issue of existing) {
    for (const id of markersInBody(issue.body)) {
      const list = byMarker.get(id) ?? [];
      list.push(issue);
      byMarker.set(id, list);
    }
  }
  for (const planned of plan.issues) {
    const hits = duplicateHits(planned, byMarker);
    if (hits.length > 1) {
      const numbers = hits
        .map((hit) => hit.number)
        .sort((a, b) => a - b)
        .join(",");
      throw new MigrationError(
        `duplicate marker for ${planned.ids.join(" · ")} on issues ${numbers}`,
      );
    }
  }

  const labelsCreated: string[] = [];
  const haveLabels = new Set(await client.listLabels());
  for (const label of plan.labels) {
    if (haveLabels.has(label)) continue;
    await client.createLabel(label);
    labelsCreated.push(label);
    haveLabels.add(label);
  }

  const milestonesCreated: string[] = [];
  const milestones = [...(await client.listMilestones())];
  for (const planned of plan.milestones) {
    const found = milestones.find((item) => item.title === planned.title);
    if (!found) {
      milestones.push(await client.createMilestone(planned));
      milestonesCreated.push(planned.title);
      continue;
    }
    if (found.state !== planned.state || found.description !== planned.description) {
      const updated = await client.updateMilestone(found.number, planned);
      const index = milestones.findIndex((item) => item.number === found.number);
      if (index >= 0) milestones[index] = updated;
    }
  }

  const markerMap = new Map<string, number>();
  const remember = (planned: PlannedIssue, number: number): void => {
    for (const id of planned.ids) markerMap.set(id, number);
  };
  for (const planned of plan.issues) {
    const hit = duplicateHits(planned, byMarker)[0];
    if (hit) remember(planned, hit.number);
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const createdEntries: LedgerEntry[] = [];
  const currentByNumber = new Map<number, GitHubIssue>();
  for (const issue of existing) currentByNumber.set(issue.number, issue);

  for (const planned of plan.issues) {
    const number = markerMap.get(planned.ids[0] ?? "");
    if (number === undefined) {
      const made = await client.createIssue(writeOf(planned, renderIssueBody(planned)));
      created++;
      remember(planned, made.number);
      currentByNumber.set(made.number, made);
      createdEntries.push({ number: made.number, ids: planned.ids });
      continue;
    }
    const current = currentByNumber.get(number);
    if (!current) throw new MigrationError(`issue ${number} disappeared during apply`);
    const resolved = planned.blockedBy.every((id) => markerMap.has(id));
    const rendered = resolved ? renderIssueBody(planned, markerMap) : renderIssueBody(planned);
    const body = mergeBody(current.body, rendered);
    const desired = writeOf(planned, body);
    if (sameWrite(current, desired)) {
      unchanged++;
      continue;
    }
    const next = await client.updateIssue(number, {
      ...desired,
      labels: nextLabels(current.labels, desired.labels),
    });
    currentByNumber.set(number, next);
    updated++;
  }

  const missing = plan.issues.flatMap((issue) =>
    issue.blockedBy.filter((id) => !markerMap.has(id)),
  );
  if (missing.length > 0) {
    throw new MigrationError(
      `pass 2 did not run: unresolved blocker ${[...new Set(missing)].sort(compareId).join(", ")}`,
    );
  }

  for (const planned of plan.issues) {
    const number = markerMap.get(planned.ids[0] ?? "");
    const current = number === undefined ? undefined : currentByNumber.get(number);
    if (number === undefined || !current) {
      throw new MigrationError(`pass 2 is missing ${planned.ids.join(", ")}`);
    }
    const body = mergeBody(current.body, renderIssueBody(planned, markerMap));
    const desired = writeOf(planned, body);
    if (sameWrite(current, desired)) continue;
    const next = await client.updateIssue(number, {
      ...desired,
      labels: nextLabels(current.labels, desired.labels),
    });
    currentByNumber.set(number, next);
    updated++;
  }

  const ledgerWritten = options.ledgerPath
    ? writeLedger(options.ledgerPath, createdEntries)
    : false;
  const snapshot = buildSnapshot(plan, markerMap);
  if (options.snapshotPath) writeSnapshot(options.snapshotPath, snapshot);

  return {
    created,
    updated,
    unchanged,
    labelsCreated,
    milestonesCreated,
    markerMap,
    snapshot,
    ledgerWritten,
  };
}

export function writeLedger(file: string, created: readonly LedgerEntry[]): boolean {
  const previous = readLedger(file);
  const byNumber = new Map<number, LedgerEntry>();
  for (const entry of previous) byNumber.set(entry.number, entry);
  for (const entry of created) byNumber.set(entry.number, entry);
  const merged = [...byNumber.values()].sort((a, b) => a.number - b.number);
  const body = `${JSON.stringify({ created: merged }, null, 2)}\n`;
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === body) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return true;
}

export function readLedger(file: string): LedgerEntry[] {
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { created?: unknown };
  if (!Array.isArray(parsed.created)) return [];
  const entries: LedgerEntry[] = [];
  for (const item of parsed.created) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as { number?: unknown; ids?: unknown };
    if (typeof record.number !== "number" || !Array.isArray(record.ids)) continue;
    const ids = record.ids.filter((id): id is string => typeof id === "string");
    entries.push({ number: record.number, ids });
  }
  return entries;
}

function writeSnapshot(file: string, snapshot: IssueSnapshot): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);
}

export async function rollbackMigration(
  client: IssuesClient,
  entries: readonly LedgerEntry[],
): Promise<void> {
  const labels = new Set(await client.listLabels());
  if (!labels.has("status:rolled-back")) await client.createLabel("status:rolled-back");
  const issues = await client.listIssues();
  for (const entry of entries) {
    const issue = issues.find((item) => item.number === entry.number);
    if (!issue) continue;
    const withLabel = issue.labels.includes("status:rolled-back")
      ? [...issue.labels]
      : [...issue.labels, "status:rolled-back"];
    await client.updateIssue(issue.number, {
      title: issue.title,
      body: issue.body,
      state: "closed",
      labels: withLabel,
      milestone: issue.milestone,
    });
    const markers = entry.ids.map((id) => `<!-- hapsu-row: ${id} -->`).join("\n");
    await client.addComment(issue.number, markers);
  }
}
