/**
 * Spec IDs (work-plan G-03, E1 and E2).
 *
 * ID scheme
 * - Scope is every markdown table and every Common rule in docs/spec/6.*.md.
 * - A Common rule is a top-level ordered item under a heading whose text contains
 *   "Common" and "Rules" (the "Common Adapter Rules" list is common rule N), or a
 *   line written as "Common rule N".
 * - An id is <section>.<slug>. The section is the number in the filename (6.2, 6.3).
 *   The slug is lowercase words of [a-z0-9] separated by "." or "-".
 *   Example: 6.3.time. A Common rule N is <section>.common.<n>, for example 6.2.common.2.
 * - "#" is reserved for a row suffix <id>#<row>. A marker id must not contain "#".
 * - The marker is an HTML comment on its own line: <!-- spec-id: <id> -->
 *   Only blank lines may sit between the marker and its table header or Common rule line.
 * - Ids are unique across those files and start with that file's section number.
 *
 * Row ids (work-plan G-04)
 * - A row id is <spec-id>#<row>. <spec-id> is the table's marker. <row> is the slug of that
 *   table's first cell, in source order. The header and the delimiter are not rows.
 * - Slug of a cell:
 *   1. Replace <br> (any capitalization, optional slash) with a space, then drop other HTML tags.
 *   2. Replace a markdown link or image with its label.
 *   3. Drop backtick and asterisk characters. Decode &amp; &lt; &gt;.
 *   4. Lowercase. Replace each run of characters outside [a-z0-9] with one "-". Trim "-".
 *   5. An empty slug is "row".
 * - The first time a slug appears in a table it is used as-is. The next time is <slug>-2,
 *   then <slug>-3, counting in source order. Example: two cells "Present" are
 *   6.3.time#present and 6.3.time#present-2.
 * - Only the decision tables in ROW_COVERAGE_IDS are checked. Mixpanel's tables
 *   (6.2.mixpanel, 6.2.mixpanel-responses, 6.3.mixpanel) stay out of that set: they are
 *   waived at the id level until F7, so their rows are not parsed and get no per-row waiver.
 *   6.2.mixpanel-responses is the 6.2 response table. 6.3.revenuecat-names is the event-name
 *   table; event_kind / event_name rows of the mapping tables are rows of those tables.
 *   6.2.webhooks is the RevenueCat rule table. 6.9.rows is the import rule table.
 * - A test file that asserts rows exports COVERED_ROWS, an array of row-id string literals
 *   (`export const COVERED_ROWS = ["6.3.time#present"] as const`). The same shape in Python
 *   is COVERED_ROWS = ["6.3.time#present"]. An id counts only when that file exercises it:
 *   it.each(COVERED_ROWS), test.each(COVERED_ROWS), or describe.each(COVERED_ROWS) whose
 *   callback contains expect(, or the row id appears inside an it / test / it.each / test.each
 *   call (a Python test function) that also contains expect( or assert. A bare export is not
 *   coverage. it.skip and test.skip do not count.
 * - For each checked table, parsed doc rows equal the union of exercised COVERED_ROWS entries
 *   and the row waivers, exactly. A doc row with neither fails. A COVERED_ROWS entry with no
 *   doc row fails. A waiver for a row that is also listed, or for a row that does not exist,
 *   fails. A condition that is already true fails.
 * - Row waivers are docs/spec-row-waivers.json, the sibling of docs/spec-waivers.json, with
 *   the same object shape (id, reason, task, expires_when). The id is a row id. expires_when
 *   is the same file_exists or task_done condition as an id waiver.
 *
 * Tracing
 * - A test cites an id with a whole-line comment: slash-slash spec: <id> in
 *   TypeScript, or a hash spec: <id> in Python. Indent is allowed; trailing text is not.
 * - Every id is cited or has one entry in docs/spec-waivers.json
 *   (id, reason, task, expires_when). A waiver for an id that is also cited fails.
 *   A citation of an unknown id fails.
 * - expires_when is one of:
 *   { "kind": "file_exists", "path": "<repo-relative path>" }
 *     True when that path exists as a file or a directory. The path is relative to
 *     the repository root, uses forward slashes, and is not absolute and has no "..".
 *     Example: the Mixpanel adapter directory apps/ingest/src/adapters/mixpanel.
 *   { "kind": "task_done", "task": "<issue task id>" }
 *     True when the committed issue snapshot contains a closed issue with that ID
 *     and status done. readTaskRow remains a pure legacy parser for fixtures.
 * - A condition that is already true fails. Add a test that cites the id, or renew
 *   the waiver with a reason (and a condition that is not yet true).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const WAIVERS_REL = "docs/spec-waivers.json";
export const ROW_WAIVERS_REL = "docs/spec-row-waivers.json";
export { GATES_REL } from "./issue-snapshot.ts";

import { type IssueSnapshot, loadSnapshot, snapshotTaskDone } from "./issue-snapshot.ts";

/**
 * Decision tables checked row by row (G-04).
 * Mixpanel, including its response table, is absent on purpose (id-level waiver until F7).
 */
export const ROW_COVERAGE_IDS = [
  "6.2.webhooks",
  "6.3.time",
  "6.3.segment-posthog",
  "6.3.revenuecat",
  "6.3.revenuecat-names",
  "6.9.rows",
] as const;

export type RowCoverageId = (typeof ROW_COVERAGE_IDS)[number];

const ID_RE = /^6\.\d+\.[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const ROW_ID_RE = /^6\.\d+\.[a-z0-9]+(?:[.-][a-z0-9]+)*#[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COVERAGE_SET = new Set<string>(ROW_COVERAGE_IDS);
const TASK_RE = /^[A-Z]+-?\d+$/;
const MARKER_RE = /^\s*<!--\s*spec-id:\s*([^>\s]+)\s*-->\s*$/;
const SPEC_HINT_RE = /spec-id\s*:/;
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".vitest-reports",
  "coverage",
]);

export interface SpecIdHit {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly target: "table" | "common-rule";
  readonly targetLine: number;
}

export interface Waiver {
  readonly id: string;
  readonly reason: string;
  readonly task: string;
  readonly expires_when: ExpiresWhen;
}

export type ExpiresWhen =
  | { readonly kind: "file_exists"; readonly path: string }
  | { readonly kind: "task_done"; readonly task: string };

export interface TagHit {
  readonly id: string;
  readonly file: string;
  readonly line: number;
}

export interface TraceProblem {
  readonly kind: string;
  readonly detail: string;
}

export interface ExpiresContext {
  readonly workPlan?: string;
  readonly snapshot?: IssueSnapshot;
  readonly exists: (rel: string) => boolean;
}

export interface AuditInput {
  readonly specs: readonly { readonly file: string; readonly markdown: string }[];
  readonly sources: readonly { readonly file: string; readonly source: string }[];
  readonly waiversBody: unknown;
  readonly workPlan?: string;
  readonly snapshot?: IssueSnapshot;
  readonly exists: (rel: string) => boolean;
}

export interface Audit {
  readonly ids: readonly string[];
  readonly tags: readonly string[];
  readonly waiverIds: readonly string[];
  readonly problems: readonly TraceProblem[];
}

interface Target {
  readonly kind: "table" | "common-rule";
  readonly line: number;
  readonly rule?: number;
}

interface Marker {
  readonly id: string;
  readonly line: number;
}

export function sectionOf(file: string): string | null {
  const base = file.split("/").pop() ?? "";
  return /^(6\.\d+)-/.exec(base)?.[1] ?? null;
}

export function conditionLabel(condition: ExpiresWhen): string {
  if (condition.kind === "file_exists") return `file exists: ${condition.path}`;
  return `issue task ${condition.task} is marked done`;
}

export type TaskRowRead =
  | { readonly state: "done" }
  | { readonly state: "open" }
  | { readonly state: "missing" }
  | { readonly state: "unparseable"; readonly detail: string };

/**
 * The task_done row parse. A row counts when its first cell is only task ids
 * and includes `task`. It is done when another cell is exactly "done". A table
 * line whose first cell mentions `task` but is not that shape is unparseable.
 * A fenced line is ignored. Missing and unparseable are not done.
 */
export function readTaskRow(markdown: string, task: string): TaskRowRead {
  if (!TASK_RE.test(task)) {
    return { state: "unparseable", detail: `issue task ${task} is not a task id` };
  }
  let fence = false;
  let sawOpen = false;
  let unparsed: string | null = null;
  for (const line of markdown.split("\n")) {
    if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (fence || !line.trim().startsWith("|")) continue;
    const cells = splitRow(line);
    const first = cells[0] ?? "";
    if (!cellTokens(first).includes(task)) continue;
    const ids = taskIds(first);
    if (cells.length < 2 || ids === null || !ids.includes(task)) {
      unparsed = `issue task ${task} row could not be parsed`;
      continue;
    }
    if (cells.some((cell) => plainCell(cell) === "done")) return { state: "done" };
    sawOpen = true;
  }
  if (sawOpen) return { state: "open" };
  if (unparsed !== null) return { state: "unparseable", detail: unparsed };
  return { state: "missing" };
}

export function taskMarkedDone(markdown: string, task: string): boolean {
  return readTaskRow(markdown, task).state === "done";
}

export function conditionHolds(condition: ExpiresWhen, ctx: ExpiresContext): boolean {
  if (condition.kind === "file_exists") return ctx.exists(condition.path);
  return ctx.snapshot
    ? snapshotTaskDone(ctx.snapshot, condition.task)
    : taskMarkedDone(ctx.workPlan ?? "", condition.task);
}

export function parseSpecFile(
  file: string,
  markdown: string,
): { readonly ids: SpecIdHit[]; readonly problems: TraceProblem[] } {
  const lines = markdown.split("\n");
  const inside = fenceMask(lines);
  const problems: TraceProblem[] = [];
  const markers: Marker[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (inside[i]) continue;
    const line = lines[i] ?? "";
    const marker = MARKER_RE.exec(line);
    if (marker?.[1]) {
      markers.push({ id: marker[1], line: i });
      continue;
    }
    if (SPEC_HINT_RE.test(line)) {
      problems.push({
        kind: "misplaced-marker",
        detail: `${file}:${i + 1} spec-id comment is not a single-id marker`,
      });
    }
  }

  const targets = collectTargets(lines, inside);
  const targetAt = new Map(targets.map((target) => [target.line, target]));
  const ids: SpecIdHit[] = [];
  const claimed = new Set<number>();

  for (const marker of markers) {
    const next = nextContent(lines, inside, marker.line);
    const target = next === null ? undefined : targetAt.get(next);
    if (next === null || !target || previousContent(lines, inside, next) !== marker.line) {
      problems.push({
        kind: "misplaced-marker",
        detail: `${file}:${marker.line + 1} marker ${marker.id} is not immediately before a table or Common rule`,
      });
      continue;
    }
    claimed.add(target.line);
    const section = sectionOf(file);
    if (!section || !ID_RE.test(marker.id) || !marker.id.startsWith(`${section}.`)) {
      problems.push({
        kind: "invalid-id",
        detail: `${file}:${marker.line + 1} ${marker.id} is not ${section ?? "6.N"}.<slug> (lowercase; # is reserved for a row suffix)`,
      });
    } else if (target.kind === "common-rule" && marker.id !== `${section}.common.${target.rule}`) {
      problems.push({
        kind: "invalid-id",
        detail: `${file}:${marker.line + 1} Common rule ${target.rule} must use id ${section}.common.${target.rule}`,
      });
    }
    ids.push({
      id: marker.id,
      file,
      line: marker.line + 1,
      target: target.kind,
      targetLine: target.line + 1,
    });
  }

  for (const target of targets) {
    if (claimed.has(target.line)) continue;
    if (target.kind === "table") {
      problems.push({
        kind: "unmarked-table",
        detail: `${file}:${target.line + 1} table has no spec-id marker`,
      });
    } else {
      problems.push({
        kind: "unmarked-common-rule",
        detail: `${file}:${target.line + 1} Common rule ${target.rule} has no spec-id marker`,
      });
    }
  }

  return { ids, problems };
}

export function parseWaivers(body: unknown): {
  readonly waivers: Waiver[];
  readonly problems: TraceProblem[];
} {
  const problems: TraceProblem[] = [];
  if (!Array.isArray(body)) {
    return {
      waivers: [],
      problems: [{ kind: "invalid-waiver", detail: "spec-waivers.json must be an array" }],
    };
  }
  const waivers: Waiver[] = [];
  for (const [index, entry] of body.entries()) {
    const parsed = parseWaiver(entry, index);
    if ("detail" in parsed) problems.push({ kind: "invalid-waiver", detail: parsed.detail });
    else waivers.push(parsed);
  }
  return { waivers, problems };
}

export function tagsInSource(
  file: string,
  source: string,
): {
  readonly tags: TagHit[];
  readonly problems: TraceProblem[];
} {
  const python = file.endsWith(".py");
  const tags: TagHit[] = [];
  const problems: TraceProblem[] = [];
  const lines = source.split("\n");
  const hint = python ? /^\s*#\s*spec:\s*(.*?)\s*$/ : /^\s*\/\/\s*spec:\s*(.*?)\s*$/;
  for (let i = 0; i < lines.length; i++) {
    const hit = hint.exec(lines[i] ?? "");
    if (!hit) continue;
    const id = hit[1] ?? "";
    if (!ID_RE.test(id)) {
      problems.push({
        kind: "invalid-tag",
        detail: `${file}:${i + 1} spec tag ${JSON.stringify(id)} is not a spec id`,
      });
      continue;
    }
    tags.push({ id, file, line: i + 1 });
  }
  return { tags, problems };
}

export function auditSpec(input: AuditInput): Audit {
  const problems: TraceProblem[] = [];
  const idHits: SpecIdHit[] = [];
  for (const spec of input.specs) {
    const parsed = parseSpecFile(spec.file, spec.markdown);
    idHits.push(...parsed.ids);
    problems.push(...parsed.problems);
  }

  const seen = new Map<string, SpecIdHit>();
  for (const hit of idHits) {
    const prior = seen.get(hit.id);
    if (prior) {
      problems.push({
        kind: "duplicate-id",
        detail: `${hit.id} is used at ${prior.file}:${prior.line} and ${hit.file}:${hit.line}`,
      });
    } else {
      seen.set(hit.id, hit);
    }
  }

  const tagHits: TagHit[] = [];
  for (const source of input.sources) {
    const parsed = tagsInSource(source.file, source.source);
    tagHits.push(...parsed.tags);
    problems.push(...parsed.problems);
  }

  const waiverParse = parseWaivers(input.waiversBody);
  problems.push(...waiverParse.problems);
  const waiverSeen = new Map<string, Waiver>();
  for (const waiver of waiverParse.waivers) {
    if (waiverSeen.has(waiver.id)) {
      problems.push({ kind: "duplicate-waiver", detail: `${waiver.id} is waived more than once` });
    } else {
      waiverSeen.set(waiver.id, waiver);
    }
    if (!seen.has(waiver.id)) {
      problems.push({ kind: "unknown-waiver", detail: `${waiver.id} is not a spec id` });
    }
  }

  const tagIds = new Set(tagHits.map((tag) => tag.id));
  for (const tag of tagHits) {
    if (!seen.has(tag.id)) {
      problems.push({
        kind: "orphan-tag",
        detail: `${tag.file}:${tag.line} cites unknown spec id ${tag.id}`,
      });
    }
    if (waiverSeen.has(tag.id)) {
      problems.push({
        kind: "waived-and-tagged",
        detail: `${tag.id} is cited by a test and also waived`,
      });
    }
  }

  const ctx: ExpiresContext = {
    ...(input.workPlan === undefined ? {} : { workPlan: input.workPlan }),
    ...(input.snapshot ? { snapshot: input.snapshot } : {}),
    exists: input.exists,
  };
  for (const waiver of waiverParse.waivers) {
    if (!conditionHolds(waiver.expires_when, ctx)) continue;
    problems.push({
      kind: "expired-waiver",
      detail: `waiver ${waiver.id} has expired (${conditionLabel(waiver.expires_when)}): add tests or renew with a reason`,
    });
  }

  for (const id of seen.keys()) {
    if (tagIds.has(id) || waiverSeen.has(id)) continue;
    problems.push({
      kind: "uncovered-id",
      detail: `${id} is neither cited nor waived`,
    });
  }

  problems.sort((a, b) => a.kind.localeCompare(b.kind) || a.detail.localeCompare(b.detail));
  const unique: TraceProblem[] = [];
  for (const problem of problems) {
    const last = unique.at(-1);
    if (last && last.kind === problem.kind && last.detail === problem.detail) continue;
    unique.push(problem);
  }

  return {
    ids: [...seen.keys()].sort(),
    tags: [...tagIds].sort(),
    waiverIds: [...waiverSeen.keys()].sort(),
    problems: unique,
  };
}

export function loadAudit(repoRoot: string): Audit {
  const specs = specMarkdown(repoRoot);
  const sources = sourceFiles(repoRoot);
  const waiversBody = JSON.parse(readFileSync(path.join(repoRoot, WAIVERS_REL), "utf8")) as unknown;
  const snapshot = loadSnapshot(repoRoot);
  return auditSpec({
    specs,
    sources,
    waiversBody,
    snapshot,
    exists: (rel) => existsSync(path.join(repoRoot, rel)),
  });
}

function specMarkdown(repoRoot: string): { file: string; markdown: string }[] {
  const dir = path.join(repoRoot, "docs/spec");
  return readdirSync(dir)
    .filter((name) => /^6\..+\.md$/.test(name))
    .sort()
    .map((name) => ({
      file: `docs/spec/${name}`,
      markdown: readFileSync(path.join(dir, name), "utf8"),
    }));
}

function sourceFiles(repoRoot: string): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const abs = path.join(dir, name);
      const rel = path.relative(repoRoot, abs).split(path.sep).join("/");
      if (rel.includes("/src/generated") || rel.startsWith("packages/schema/streams")) continue;
      if (statSync(abs).isDirectory()) {
        walk(abs);
        continue;
      }
      if (!/\.(?:ts|tsx|js|mjs|py)$/.test(name)) continue;
      out.push({ file: rel, source: readFileSync(abs, "utf8") });
    }
  };
  walk(repoRoot);
  return out;
}

function fenceMask(lines: readonly string[]): boolean[] {
  const inside = Array<boolean>(lines.length).fill(false);
  let open = false;
  for (let i = 0; i < lines.length; i++) {
    const fence = /^(?:`{3,}|~{3,})/.test((lines[i] ?? "").trim());
    if (fence) {
      inside[i] = true;
      open = !open;
    } else {
      inside[i] = open;
    }
  }
  return inside;
}

function collectTargets(lines: readonly string[], inside: readonly boolean[]): Target[] {
  const targets: Target[] = [];
  let inCommon = false;
  for (let i = 0; i < lines.length; i++) {
    if (inside[i]) continue;
    const line = lines[i] ?? "";
    if (isCommonRulesHeading(line)) {
      inCommon = true;
      continue;
    }
    if (inCommon && isSectionBreak(line)) inCommon = false;
    const written = writtenCommonRule(line);
    if (written !== null) {
      targets.push({ kind: "common-rule", line: i, rule: written });
      continue;
    }
    if (inCommon) {
      const rule = orderedItem(line);
      if (rule !== null) {
        targets.push({ kind: "common-rule", line: i, rule });
        continue;
      }
    }
    if (isTableStart(lines, i)) targets.push({ kind: "table", line: i });
  }
  return targets;
}

function isCommonRulesHeading(line: string): boolean {
  const trimmed = line.trim();
  const atx = /^(#{1,6})\s+(.*)$/.exec(trimmed);
  const bold = /^\*\*(.+)\*\*/.exec(trimmed);
  const body = atx?.[2] ?? bold?.[1];
  if (!body) return false;
  return /\bcommon\s+(?:\w+\s+){0,4}rules\b/i.test(body.replace(/[`*_[\]]/g, " "));
}

function isSectionBreak(line: string): boolean {
  const trimmed = line.trim();
  if (/^#{1,6}\s+\S/.test(trimmed)) return true;
  return /^\*\*[A-Za-z0-9]/.test(trimmed);
}

function writtenCommonRule(line: string): number | null {
  if (/^\s*\|/.test(line)) return null;
  const match = /^(?:#{1,6}\s+)?(?:\*\*)?common rule\s+(\d+)\b/i.exec(line.trim());
  return match?.[1] ? Number(match[1]) : null;
}

function orderedItem(line: string): number | null {
  const match = /^(\d+)\.\s+\S/.exec(line);
  return match?.[1] ? Number(match[1]) : null;
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? "";
  if (!/^\s*\|/.test(line)) return false;
  if (index > 0 && /^\s*\|/.test(lines[index - 1] ?? "")) return false;
  return isDelimiter(lines[index + 1] ?? "");
}

function isDelimiter(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const body = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = body.split("|");
  return cells.length >= 1 && cells.every((cell) => /^\s*:?-{3,}:?\s*$/.test(cell));
}

function nextContent(
  lines: readonly string[],
  inside: readonly boolean[],
  index: number,
): number | null {
  for (let j = index + 1; j < lines.length; j++) {
    if (inside[j]) return null;
    if ((lines[j] ?? "").trim() !== "") return j;
  }
  return null;
}

function previousContent(
  lines: readonly string[],
  inside: readonly boolean[],
  index: number,
): number | null {
  for (let j = index - 1; j >= 0; j--) {
    if (inside[j]) return null;
    if ((lines[j] ?? "").trim() !== "") return j;
  }
  return null;
}

function parseWaiver(entry: unknown, index: number): Waiver | { detail: string } {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return { detail: `waiver ${index} is not an object` };
  }
  const record = entry as Record<string, unknown>;
  const id = record.id;
  const reason = record.reason;
  const task = record.task;
  if (typeof id !== "string" || !ID_RE.test(id)) {
    return { detail: `waiver ${index} has an invalid id` };
  }
  if (typeof reason !== "string" || reason.trim() === "") {
    return { detail: `waiver ${id} needs a reason` };
  }
  if (typeof task !== "string" || !TASK_RE.test(task)) {
    return { detail: `waiver ${id} needs an issue task id` };
  }
  const expires = parseExpires(record.expires_when, id);
  if ("detail" in expires) return expires;
  return { id, reason, task, expires_when: expires };
}

function parseExpires(value: unknown, id: string): ExpiresWhen | { detail: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { detail: `waiver ${id} expires_when must be an object` };
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "file_exists") {
    if (typeof record.path !== "string" || !isRepoRelative(record.path)) {
      return { detail: `waiver ${id} file_exists path must be a relative repo path` };
    }
    return { kind: "file_exists", path: record.path };
  }
  if (record.kind === "task_done") {
    if (typeof record.task !== "string" || !TASK_RE.test(record.task)) {
      return { detail: `waiver ${id} task_done needs an issue task id` };
    }
    return { kind: "task_done", task: record.task };
  }
  return { detail: `waiver ${id} expires_when kind is not supported` };
}

function isRepoRelative(rel: string): boolean {
  if (rel === "" || rel.startsWith("/") || rel.includes("\\") || rel.includes("..")) return false;
  if (rel.split("/").some((part) => part === "" || part === ".")) return false;
  return true;
}

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function plainCell(cell: string): string {
  return cell.replace(/[`*_]/g, "").trim();
}

export interface RowHit {
  readonly id: string;
  readonly specId: string;
  readonly slug: string;
  readonly file: string;
  readonly line: number;
}

export interface RowTableSummary {
  readonly id: string;
  readonly rows: readonly string[];
  readonly covered: readonly string[];
  readonly waived: readonly string[];
}

export interface RowAudit {
  readonly rows: readonly string[];
  readonly covered: readonly string[];
  readonly waiverIds: readonly string[];
  readonly tables: readonly RowTableSummary[];
  readonly problems: readonly TraceProblem[];
}

export interface RowAuditInput {
  readonly specs: readonly { readonly file: string; readonly markdown: string }[];
  readonly sources: readonly { readonly file: string; readonly source: string }[];
  readonly rowWaiversBody: unknown;
  readonly workPlan?: string;
  readonly snapshot?: IssueSnapshot;
  readonly exists: (rel: string) => boolean;
  /** When set, every id in ROW_COVERAGE_IDS must mark a table in specs. */
  readonly expectCoverageSet?: boolean;
}

/** Slug of a decision-table first cell. See the file header for the rule. */
export function rowSlug(cell: string): string {
  let text = cell.replace(/<br\s*\/?>/gi, " ");
  text = text.replace(/<[^>]*>/g, "");
  text = text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/[`*]/g, "");
  text = text.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "row" : slug;
}

export function decisionRows(
  file: string,
  markdown: string,
): { readonly rows: RowHit[]; readonly tables: string[]; readonly problems: TraceProblem[] } {
  const lines = markdown.split("\n");
  const parsed = parseSpecFile(file, markdown);
  const rows: RowHit[] = [];
  const tables: string[] = [];
  const problems: TraceProblem[] = [];
  const seenTable = new Set<string>();
  for (const hit of parsed.ids) {
    if (hit.target !== "table" || !COVERAGE_SET.has(hit.id)) continue;
    if (seenTable.has(hit.id)) {
      problems.push({
        kind: "duplicate-table",
        detail: `${hit.id} marks more than one decision table in ${file}`,
      });
      continue;
    }
    seenTable.add(hit.id);
    tables.push(hit.id);
    const slugs = new Map<string, number>();
    const header = hit.targetLine - 1;
    for (let i = header + 2; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!/^\s*\|/.test(line)) break;
      const base = rowSlug(firstCell(line));
      const n = (slugs.get(base) ?? 0) + 1;
      slugs.set(base, n);
      const slug = n === 1 ? base : `${base}-${n}`;
      rows.push({
        id: `${hit.id}#${slug}`,
        specId: hit.id,
        slug,
        file,
        line: i + 1,
      });
    }
  }
  return { rows, tables, problems };
}

export function coveredRowsInSource(
  file: string,
  source: string,
): {
  readonly declared: readonly string[];
  readonly exercised: readonly string[];
  readonly problems: TraceProblem[];
} {
  const problems: TraceProblem[] = [];
  const parsed = parseCoveredExport(file, source);
  problems.push(...parsed.problems);
  const declared = parsed.ids;
  const exercised = new Set<string>();
  if (parsed.eachExercisesAll) {
    for (const id of declared) exercised.add(id);
  }
  const spans = testCallSpans(file, source);
  for (const id of declared) {
    if (!ROW_ID_RE.test(id)) {
      problems.push({
        kind: "invalid-row-id",
        detail: `${file} COVERED_ROWS entry ${JSON.stringify(id)} is not a row id`,
      });
      continue;
    }
    if (spans.some((span) => spanHasRow(span, id))) exercised.add(id);
  }
  const unexercised = declared.filter((id) => ROW_ID_RE.test(id) && !exercised.has(id));
  for (const id of unexercised) {
    problems.push({
      kind: "unexercised-row",
      detail: `${file} lists ${id} in COVERED_ROWS but no test asserts it`,
    });
  }
  return { declared, exercised: [...exercised], problems };
}

export function auditRows(input: RowAuditInput): RowAudit {
  const problems: TraceProblem[] = [];
  const hits: RowHit[] = [];
  const found = new Set<string>();
  for (const spec of input.specs) {
    const parsed = decisionRows(spec.file, spec.markdown);
    hits.push(...parsed.rows);
    problems.push(...parsed.problems);
    for (const id of parsed.tables) found.add(id);
  }
  if (input.expectCoverageSet) {
    for (const id of ROW_COVERAGE_IDS) {
      if (!found.has(id)) {
        problems.push({
          kind: "missing-table",
          detail: `${id} is a decision table but no spec marker for it was found`,
        });
      }
    }
  }

  const docRows = new Set(hits.map((hit) => hit.id));
  const exercised = new Set<string>();
  const declared = new Set<string>();
  for (const source of input.sources) {
    const parsed = coveredRowsInSource(source.file, source.source);
    problems.push(...parsed.problems);
    for (const id of parsed.declared) declared.add(id);
    for (const id of parsed.exercised) exercised.add(id);
  }

  const waiverParse = parseRowWaivers(input.rowWaiversBody);
  problems.push(...waiverParse.problems);
  const waiverSeen = new Map<string, Waiver>();
  for (const waiver of waiverParse.waivers) {
    if (waiverSeen.has(waiver.id)) {
      problems.push({
        kind: "duplicate-row-waiver",
        detail: `${waiver.id} is waived more than once`,
      });
    } else {
      waiverSeen.set(waiver.id, waiver);
    }
    if (!docRows.has(waiver.id)) {
      problems.push({
        kind: "unknown-row-waiver",
        detail: `${waiver.id} is not a decision-table row`,
      });
    }
    if (declared.has(waiver.id)) {
      problems.push({
        kind: "waived-and-covered",
        detail: `${waiver.id} is listed in COVERED_ROWS and also waived`,
      });
    }
  }

  const ctx: ExpiresContext = {
    ...(input.workPlan === undefined ? {} : { workPlan: input.workPlan }),
    ...(input.snapshot ? { snapshot: input.snapshot } : {}),
    exists: input.exists,
  };
  for (const waiver of waiverParse.waivers) {
    if (!conditionHolds(waiver.expires_when, ctx)) continue;
    problems.push({
      kind: "expired-waiver",
      detail: `waiver ${waiver.id} has expired (${conditionLabel(waiver.expires_when)}): add tests or renew with a reason`,
    });
  }

  for (const id of declared) {
    if (!ROW_ID_RE.test(id)) continue;
    if (!docRows.has(id)) {
      problems.push({
        kind: "orphan-row",
        detail: `${id} is in COVERED_ROWS but not a decision-table row`,
      });
    }
  }

  for (const id of docRows) {
    if (exercised.has(id) || waiverSeen.has(id)) continue;
    problems.push({
      kind: "uncovered-row",
      detail: `${id} has no test and no waiver`,
    });
  }

  const tables: RowTableSummary[] = ROW_COVERAGE_IDS.map((id) => ({
    id,
    rows: hits.filter((hit) => hit.specId === id).map((hit) => hit.id),
    covered: [...exercised].filter((row) => row.startsWith(`${id}#`)).sort(),
    waived: [...waiverSeen.keys()].filter((row) => row.startsWith(`${id}#`)).sort(),
  }));

  return {
    rows: [...docRows].sort(),
    covered: [...exercised].sort(),
    waiverIds: [...waiverSeen.keys()].sort(),
    tables,
    problems: uniqueProblems(problems),
  };
}

export function loadRowAudit(repoRoot: string): RowAudit {
  const waiversPath = path.join(repoRoot, ROW_WAIVERS_REL);
  const rowWaiversBody = existsSync(waiversPath)
    ? (JSON.parse(readFileSync(waiversPath, "utf8")) as unknown)
    : undefined;
  const snapshot = loadSnapshot(repoRoot);
  return auditRows({
    specs: specMarkdown(repoRoot),
    sources: rowTestSources(repoRoot),
    rowWaiversBody,
    snapshot,
    exists: (rel) => existsSync(path.join(repoRoot, rel)),
    expectCoverageSet: true,
  });
}

function parseRowWaivers(body: unknown): {
  readonly waivers: Waiver[];
  readonly problems: TraceProblem[];
} {
  if (body === undefined) {
    return {
      waivers: [],
      problems: [
        {
          kind: "invalid-row-waiver",
          detail: `${ROW_WAIVERS_REL} is missing (an empty array waives nothing)`,
        },
      ],
    };
  }
  const problems: TraceProblem[] = [];
  if (!Array.isArray(body)) {
    return {
      waivers: [],
      problems: [{ kind: "invalid-row-waiver", detail: "spec-row-waivers.json must be an array" }],
    };
  }
  const waivers: Waiver[] = [];
  for (const [index, entry] of body.entries()) {
    const parsed = parseRowWaiver(entry, index);
    if ("detail" in parsed) problems.push({ kind: "invalid-row-waiver", detail: parsed.detail });
    else waivers.push(parsed);
  }
  return { waivers, problems };
}

function parseRowWaiver(entry: unknown, index: number): Waiver | { detail: string } {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return { detail: `row waiver ${index} is not an object` };
  }
  const record = entry as Record<string, unknown>;
  const id = record.id;
  const reason = record.reason;
  const task = record.task;
  if (typeof id !== "string" || !ROW_ID_RE.test(id)) {
    return { detail: `row waiver ${index} has an invalid id` };
  }
  if (typeof reason !== "string" || reason.trim() === "") {
    return { detail: `row waiver ${id} needs a reason` };
  }
  if (typeof task !== "string" || !TASK_RE.test(task)) {
    return { detail: `row waiver ${id} needs an issue task id` };
  }
  const expires = parseExpires(record.expires_when, id);
  if ("detail" in expires) return expires;
  return { id, reason, task, expires_when: expires };
}

function parseCoveredExport(
  file: string,
  source: string,
): {
  readonly ids: string[];
  readonly eachExercisesAll: boolean;
  readonly problems: TraceProblem[];
} {
  const problems: TraceProblem[] = [];
  const ids: string[] = [];
  const python = file.endsWith(".py");
  const re = python
    ? /^COVERED_ROWS\s*=\s*\[/gm
    : /export\s+const\s+COVERED_ROWS\s*(?::[^=]+)?=\s*\[/g;
  const matches = [...source.matchAll(re)];
  for (const match of matches) {
    const start = (match.index ?? 0) + match[0].length - 1;
    const end = matchDelim(source, start, "[", "]");
    const body = source.slice(start + 1, Math.max(start + 1, end - 1));
    const withoutLiterals = body
      .replace(/"(?:\\.|[^"\\])*"/g, "")
      .replace(/'(?:\\.|[^'\\])*'/g, "");
    if (/[A-Za-z_]/.test(withoutLiterals)) {
      problems.push({
        kind: "dynamic-covered-rows",
        detail: `${file} COVERED_ROWS must be an array of string literals`,
      });
    }
    for (const lit of body.matchAll(/["']([^"']+)["']/g)) {
      if (lit[1]) ids.push(lit[1]);
    }
  }
  return { ids, eachExercisesAll: eachCoversAll(file, source), problems };
}

function eachCoversAll(file: string, source: string): boolean {
  if (file.endsWith(".py")) return false;
  for (const span of testCallSpans(file, source)) {
    if (/\.(?:each)\(\s*COVERED_ROWS\b/.test(span) && span.includes("expect(")) return true;
  }
  return false;
}

function spanHasRow(span: string, id: string): boolean {
  if (!span.includes("expect(") && !/\bassert\b/.test(span)) return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${escaped}(?![a-z0-9-])`).test(span);
}

function testCallSpans(file: string, source: string): string[] {
  if (file.endsWith(".py")) return pythonTestSpans(source);
  const spans: string[] = [];
  let i = 0;
  while (i < source.length) {
    const skipped = skipTrivia(source, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    const name = callNameAt(source, i);
    if (!name) {
      i++;
      continue;
    }
    const open = source.indexOf("(", i + name.length);
    if (open < 0 || source.slice(i + name.length, open).trim() !== "") {
      i++;
      continue;
    }
    let end = matchDelim(source, open, "(", ")");
    let j = end;
    while (j < source.length && /\s/.test(source[j] ?? "")) j++;
    if (source[j] === "(") end = matchDelim(source, j, "(", ")");
    spans.push(source.slice(i, end));
    i = Math.max(end, i + name.length);
  }
  return spans;
}

function callNameAt(source: string, index: number): string | null {
  const prev = index === 0 ? "" : (source[index - 1] ?? "");
  if (/[A-Za-z0-9_$]/.test(prev)) return null;
  const names = ["describe.each", "it.each", "test.each", "it", "test"] as const;
  for (const name of names) {
    if (!source.startsWith(name, index)) continue;
    const next = source[index + name.length] ?? "";
    if (next === "(" || /\s/.test(next)) return name;
  }
  return null;
}

function pythonTestSpans(source: string): string[] {
  const lines = source.split("\n");
  const spans: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^def\s+test_/.test(lines[i] ?? "")) continue;
    const body: string[] = [lines[i] ?? ""];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? "";
      if (/^(?:def\s|class\s)/.test(line)) break;
      body.push(line);
    }
    spans.push(body.join("\n"));
  }
  return spans;
}

function rowTestSources(repoRoot: string): { file: string; source: string }[] {
  return sourceFiles(repoRoot).filter((source) => isRowTestFile(source.file));
}

function isRowTestFile(file: string): boolean {
  if (file.startsWith("packages/checks/test/")) return false;
  const base = file.split("/").pop() ?? "";
  if (base.endsWith(".test.ts") || base.endsWith(".test.tsx")) return true;
  return base.endsWith(".py") && (base.startsWith("test_") || base.endsWith("_test.py"));
}

function uniqueProblems(problems: TraceProblem[]): TraceProblem[] {
  problems.sort((a, b) => a.kind.localeCompare(b.kind) || a.detail.localeCompare(b.detail));
  const unique: TraceProblem[] = [];
  for (const problem of problems) {
    const last = unique.at(-1);
    if (last && last.kind === problem.kind && last.detail === problem.detail) continue;
    unique.push(problem);
  }
  return unique;
}

function firstCell(line: string): string {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|")) body = body.slice(0, -1);
  let cell = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] ?? "";
    const next = body[i + 1];
    if (ch === "\\" && next === "|") {
      cell += "|";
      i++;
      continue;
    }
    if (ch === "|") break;
    cell += ch;
  }
  return cell.trim();
}

function skipTrivia(source: string, index: number): number {
  const ch = source[index] ?? "";
  if (ch === "/" && source[index + 1] === "/") {
    const nl = source.indexOf("\n", index);
    return nl < 0 ? source.length : nl + 1;
  }
  if (ch === "/" && source[index + 1] === "*") {
    const end = source.indexOf("*/", index + 2);
    return end < 0 ? source.length : end + 2;
  }
  if (ch === '"' || ch === "'" || ch === "`") return skipString(source, index);
  return index;
}

function skipString(source: string, index: number): number {
  const quote = source[index];
  if (quote !== '"' && quote !== "'" && quote !== "`") return index + 1;
  let i = index + 1;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
      i = matchDelim(source, i + 1, "{", "}");
      continue;
    }
    if (source[i] === quote) return i + 1;
    i++;
  }
  return i;
}

function matchDelim(source: string, openIndex: number, open: string, close: string): number {
  let depth = 0;
  let i = openIndex;
  while (i < source.length) {
    const skipped = skipTrivia(source, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    const ch = source[i] ?? "";
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return source.length;
}

function cellTokens(cell: string): string[] {
  return plainCell(cell)
    .split(/[^A-Za-z0-9-]+/)
    .filter((token) => token !== "");
}

/** The first cell of a task row is only task ids. A prose cell is not one. */
function taskIds(cell: string): string[] | null {
  const tokens = cellTokens(cell);
  if (tokens.length === 0 || !tokens.every((token) => TASK_RE.test(token))) return null;
  return tokens;
}
