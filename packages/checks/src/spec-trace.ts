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
 * - "#" is reserved for a later row suffix <id>#<row>. A marker id must not contain "#".
 * - The marker is an HTML comment on its own line: <!-- spec-id: <id> -->
 *   Only blank lines may sit between the marker and its table header or Common rule line.
 * - Ids are unique across those files and start with that file's section number.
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
 *   { "kind": "task_done", "task": "<work-plan task id>" }
 *     True when docs/work-plan.md has a task row whose first cell contains that id
 *     and another cell is exactly "done". A task row's first cell is only task ids
 *     (F7, I11, G-05), separated by punctuation.
 * - A condition that is already true fails. Add a test that cites the id, or renew
 *   the waiver with a reason (and a condition that is not yet true).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const WAIVERS_REL = "docs/spec-waivers.json";
export const WORK_PLAN_REL = "docs/work-plan.md";

const ID_RE = /^6\.\d+\.[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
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
  readonly workPlan: string;
  readonly exists: (rel: string) => boolean;
}

export interface AuditInput {
  readonly specs: readonly { readonly file: string; readonly markdown: string }[];
  readonly sources: readonly { readonly file: string; readonly source: string }[];
  readonly waiversBody: unknown;
  readonly workPlan: string;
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
  return `work-plan task ${condition.task} is marked done`;
}

export function taskMarkedDone(markdown: string, task: string): boolean {
  if (!TASK_RE.test(task)) return false;
  let fence = false;
  for (const line of markdown.split("\n")) {
    if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (fence || !line.trim().startsWith("|")) continue;
    const cells = splitRow(line);
    if (cells.length < 2) continue;
    const ids = taskIds(cells[0] ?? "");
    if (ids === null || !ids.includes(task)) continue;
    if (cells.some((cell) => plainCell(cell) === "done")) return true;
  }
  return false;
}

export function conditionHolds(condition: ExpiresWhen, ctx: ExpiresContext): boolean {
  if (condition.kind === "file_exists") return ctx.exists(condition.path);
  return taskMarkedDone(ctx.workPlan, condition.task);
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

  const ctx: ExpiresContext = { workPlan: input.workPlan, exists: input.exists };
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
  const workPlan = readFileSync(path.join(repoRoot, WORK_PLAN_REL), "utf8");
  return auditSpec({
    specs,
    sources,
    waiversBody,
    workPlan,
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
    return { detail: `waiver ${id} needs a work-plan task id` };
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
      return { detail: `waiver ${id} task_done needs a work-plan task id` };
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

/** The first cell of a task row is only task ids. A prose cell is not one. */
function taskIds(cell: string): string[] | null {
  const tokens = plainCell(cell)
    .split(/[^A-Za-z0-9-]+/)
    .filter((token) => token !== "");
  if (tokens.length === 0 || !tokens.every((token) => TASK_RE.test(token))) return null;
  return tokens;
}
