/**
 * One open `ci-failure` issue per watched workflow (G-02).
 *
 * Decisions the spec does not spell out:
 * - `workflow_run` is limited to `main`, and to Release on a `v*` tag (a tag push's head
 *   branch is the tag name, not `main`). A pull-request CI run has a different head branch,
 *   so it must not open or close the main issue. The drill (`workflow_dispatch`) is the exception.
 *   This workflow does not watch itself; `main-health` opens or closes the Ops Alert issue.
 * - `failure`, `timed_out`, and `startup_failure` open or update the issue. `cancelled`, `skipped`,
 *   and the other non-success conclusions do not open or close one.
 * - A report verdict of `BLOCKED_*` is a failure even when the Actions conclusion is `success`.
 *   Check D already exits 2 on that verdict, and CI's quality check exits 2 on `BLOCKED_ENV`,
 *   so those jobs are red without a change here. The artifact scan still catches a green run
 *   whose report says `BLOCKED_*`. Drift verdicts such as `UPDATE_AVAILABLE` are not `BLOCKED_*`
 *   and keep their own `sdk-drift` issue.
 * - Only the artifacts in `REPORT_ARTIFACTS` are downloaded. A run also holds tarballs, bundles, and
 *   the `.dockerbuild` record `docker/build-push-action` uploads, which is not a zip and made
 *   `gh run download` fail the whole alert. A successful run is still scanned, for `BLOCKED_*`.
 * - A report that is not a readable zip is skipped with a warning. If the run was green, its verdict
 *   is unknown, so the issue is neither opened nor closed. Any other download error on a green run
 *   still fails this job, and `main-health` reports that.
 * - The failing stage is the report's `failed_stages`, else a stage whose status is `fail`,
 *   else the `BLOCKED_*` verdict. When the report does not name a stage, the failed job and
 *   step names from the Actions jobs API are used.
 * - Dedup is the open issue labelled `ci-failure` whose body contains `<!-- ops-alert:<name> -->`
 *   or whose title is `CI failure: <name>`. A repeat failure updates that issue and comments.
 *   A success closes it. The `<!-- ops-alert-run:<time> -->` marker ignores an older event that
 *   arrives after a newer one, including a failure that arrives after the success that closed it.
 * - The drill uses the workflow name `Ops Alert Drill`, so it does not touch a real workflow's issue.
 * - This file is the default-branch copy. The workflow must not check out the triggering head SHA.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const CI_FAILURE_LABEL = "ci-failure";
/** Every open issue carries one kind label (docs/issue-tracking.md); a failed run is a defect. */
export const CI_FAILURE_KIND_LABEL = "kind:defect";
export const DRILL_WORKFLOW_NAME = "Ops Alert Drill";
export const MAIN_BRANCH = "main";
export const RELEASE_WORKFLOW_NAME = "Release";

/**
 * Artifacts of the watched workflows that hold a report this file reads. `workflows.test.ts` fails
 * when a workflow uploads an artifact that is neither here nor listed there as not a report.
 */
export const REPORT_ARTIFACTS: readonly string[] = [
  "nightly-e2e-report",
  "nightly-import-verify-report",
  "harness-sdk-drift-report",
];

const VERSION_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const FAILURE_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);
const BLOCKED_VERDICT = /^BLOCKED_[A-Z0-9_]+$/;
const RUN_AT_MARKER = /<!-- ops-alert-run:([^>\n]+) -->/;
const REPORT_EXTENSION = /\.(json|md|txt)$/i;
const MAX_REPORT_CHARS = 1_000_000;

export interface ExistingIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
}

export interface WorkflowStep {
  readonly name: string;
  readonly conclusion: string | null;
}

export interface WorkflowJob {
  readonly name: string;
  readonly conclusion: string | null;
  readonly steps: readonly WorkflowStep[];
}

export interface ReportFile {
  readonly name: string;
  readonly text: string;
}

export interface ReportInspection {
  readonly blocked: readonly string[];
  readonly stage: string;
  readonly verdict: string;
  /** Report artifacts that could not be unpacked, so a verdict may be missing. */
  readonly unreadable?: readonly string[];
}

export type Disposition = "failure" | "success" | "ignore";

export interface RunDescription {
  readonly disposition: Disposition;
  readonly stage: string;
  readonly verdict: string;
}

export interface Invocation {
  readonly event: "workflow_run" | "workflow_dispatch";
  readonly simulate: "failure" | "success" | null;
  readonly workflowName: string;
  readonly conclusion: string;
  readonly headBranch: string | null;
  readonly headSha: string;
  readonly runUrl: string;
  readonly runId: string | null;
  readonly runAt: string;
}

export type AlertAction =
  | {
      readonly type: "open";
      readonly title: string;
      readonly body: string;
      readonly labels: readonly string[];
    }
  | {
      readonly type: "update";
      readonly number: number;
      readonly body: string;
      readonly comment: string;
    }
  | {
      readonly type: "close";
      readonly number: number;
      readonly body: string;
      readonly comment: string;
    };

export interface AlertPlan {
  readonly apply: boolean;
  readonly reason: string;
  readonly actions: readonly AlertAction[];
}

export interface PlanInput {
  readonly workflowName: string;
  readonly disposition: Disposition;
  readonly runUrl: string;
  readonly headSha: string;
  readonly stage: string;
  readonly verdict: string;
  readonly runAt: string;
  readonly openIssues: readonly ExistingIssue[];
  readonly closedIssues: readonly ExistingIssue[];
}

export function opsAlertMarker(workflowName: string): string {
  return `<!-- ops-alert:${workflowName} -->`;
}

export function opsAlertTitle(workflowName: string): string {
  return `CI failure: ${workflowName}`;
}

export function runMarker(runAt: string): string {
  return `<!-- ops-alert-run:${runAt} -->`;
}

export function recordedRunAt(body: string): string | null {
  const value = RUN_AT_MARKER.exec(body)?.[1]?.trim();
  return value ? value : null;
}

export function shouldHandle(invocation: Invocation): boolean {
  if (invocation.event === "workflow_dispatch") return true;
  if (invocation.headBranch === MAIN_BRANCH) return true;
  // A tag push is not branch `main`. Release is the workflow that runs on
  // `v*.*.*` tags, so that run is still watched. CI on the same tag is not.
  return (
    invocation.workflowName === RELEASE_WORKFLOW_NAME &&
    invocation.headBranch !== null &&
    VERSION_TAG.test(invocation.headBranch)
  );
}

export function artifactDownloadOutcome(
  status: number | null,
  detail: string,
): "ok" | "none" | "unreadable" | "error" {
  if (status === 0) return "ok";
  if (/\bzip: (not a valid zip file|checksum error|unsupported compression)/i.test(detail)) {
    return "unreadable";
  }
  if (/no (valid )?artifacts/i.test(detail)) return "none";
  return "error";
}

/** Names of the unexpired report artifacts in a "list workflow run artifacts" API response. */
export function reportArtifactNames(listed: unknown): string[] {
  const artifacts =
    typeof listed === "object" && listed !== null && "artifacts" in listed
      ? (listed as { artifacts?: unknown }).artifacts
      : undefined;
  if (!Array.isArray(artifacts)) return [];
  return unique(
    artifacts.flatMap((item: unknown) => {
      if (typeof item !== "object" || item === null) return [];
      const { name, expired } = item as { name?: unknown; expired?: unknown };
      return typeof name === "string" && REPORT_ARTIFACTS.includes(name) && expired !== true
        ? [name]
        : [];
    }),
  );
}

export function invocationFromEnv(env: Readonly<Record<string, string | undefined>>): Invocation {
  const event = env.OPS_EVENT;
  if (event !== "workflow_run" && event !== "workflow_dispatch") {
    throw new Error('OPS_EVENT must be "workflow_run" or "workflow_dispatch"');
  }
  const headBranch = env.OPS_HEAD_BRANCH?.trim() || null;
  const headSha = env.OPS_HEAD_SHA?.trim() ?? "";
  const runUrl = env.OPS_RUN_URL?.trim() ?? "";
  const runAt = env.OPS_RUN_AT?.trim() ?? "";
  if (event === "workflow_dispatch") {
    const simulate = env.OPS_SIMULATE?.trim();
    if (simulate !== "failure" && simulate !== "success") {
      throw new Error('simulate_failure must be "failure" or "success"');
    }
    return {
      event,
      simulate,
      workflowName: DRILL_WORKFLOW_NAME,
      conclusion: simulate,
      headBranch,
      headSha,
      runUrl,
      runId: null,
      runAt,
    };
  }
  const workflowName = env.OPS_WORKFLOW?.trim() ?? "";
  if (!workflowName) throw new Error("OPS_WORKFLOW is required");
  return {
    event,
    simulate: null,
    workflowName,
    conclusion: env.OPS_CONCLUSION?.trim() ?? "",
    headBranch,
    headSha,
    runUrl,
    runId: env.OPS_RUN_ID?.trim() || null,
    runAt,
  };
}

export function inspectReportFiles(files: readonly ReportFile[]): ReportInspection {
  const blocked: string[] = [];
  const failedStages: string[] = [];
  const statusFails: string[] = [];
  const rootVerdicts: string[] = [];
  for (const file of files) {
    const parsed = file.name.toLowerCase().endsWith(".json") ? parseJson(file.text) : undefined;
    if (parsed !== undefined) {
      collectReport(parsed, true, blocked, failedStages, statusFails, rootVerdicts);
      continue;
    }
    for (const match of file.text.matchAll(/\bBLOCKED_[A-Z0-9_]+\b/g)) {
      const token = match[0];
      if (token) blocked.push(token);
    }
  }
  const uniqueBlocked = unique(blocked);
  const stage = joinUnique(failedStages) || joinUnique(statusFails) || joinUnique(uniqueBlocked);
  const verdict =
    rootVerdicts.find((item) => BLOCKED_VERDICT.test(item)) ??
    rootVerdicts[0] ??
    uniqueBlocked[0] ??
    "";
  return { blocked: uniqueBlocked, stage, verdict };
}

export function stageFromJobs(jobs: readonly WorkflowJob[]): string {
  const parts: string[] = [];
  for (const job of jobs) {
    if (!isFailedConclusion(job.conclusion)) continue;
    const steps = job.steps.filter((step) => isFailedConclusion(step.conclusion));
    if (steps.length === 0) {
      parts.push(job.name);
      continue;
    }
    for (const step of steps) parts.push(`${job.name} / ${step.name}`);
  }
  return parts.join("; ");
}

export function dispositionOf(conclusion: string, inspection: ReportInspection): Disposition {
  if (inspection.blocked.length > 0) return "failure";
  if (conclusion === "success") return inspection.unreadable?.length ? "ignore" : "success";
  if (FAILURE_CONCLUSIONS.has(conclusion)) return "failure";
  return "ignore";
}

export function describeRun(
  conclusion: string,
  inspection: ReportInspection,
  jobs: readonly WorkflowJob[],
): RunDescription {
  const disposition = dispositionOf(conclusion, inspection);
  return {
    disposition,
    stage: inspection.stage || stageFromJobs(jobs),
    verdict: inspection.verdict || (disposition === "failure" ? conclusion : ""),
  };
}

export function planOpsAlert(input: PlanInput): AlertPlan {
  const workflowName = input.workflowName.replace(/[\r\n]+/g, " ").trim();
  if (!workflowName) throw new Error("workflow name is required");
  const open = matchingIssues(workflowName, input.openIssues);
  const closed = matchingIssues(workflowName, input.closedIssues);
  if (input.runAt && newerThan([...open, ...closed], input.runAt)) {
    return {
      apply: false,
      reason: `stale run for ${workflowName}; a tracked issue is newer`,
      actions: [],
    };
  }
  if (input.disposition === "ignore") {
    return { apply: false, reason: `ignored conclusion for ${workflowName}`, actions: [] };
  }
  const runUrl = shown(input.runUrl) || "unknown";
  const headSha = shown(input.headSha) || "unknown";
  const stage = shown(input.stage) || "unknown";
  const verdict = shown(input.verdict);
  const runAt = input.runAt.trim();
  if (input.disposition === "success") {
    if (open.length === 0) {
      return {
        apply: false,
        reason: `no open ${CI_FAILURE_LABEL} issue for ${workflowName}`,
        actions: [],
      };
    }
    return {
      apply: true,
      reason: `closing ${String(open.length)} issue(s) for ${workflowName}`,
      actions: open.map((issue) => ({
        type: "close" as const,
        number: issue.number,
        body: stamp(issue.body, runAt),
        comment: recoveryComment(workflowName, runUrl, headSha),
      })),
    };
  }
  const body = failureBody({ workflowName, runUrl, headSha, stage, verdict, runAt });
  const keeper = open[0];
  if (!keeper) {
    return {
      apply: true,
      reason: `opening a ${CI_FAILURE_LABEL} issue for ${workflowName}`,
      actions: [
        {
          type: "open",
          title: opsAlertTitle(workflowName),
          body,
          labels: [CI_FAILURE_LABEL, CI_FAILURE_KIND_LABEL],
        },
      ],
    };
  }
  const actions: AlertAction[] = [
    {
      type: "update",
      number: keeper.number,
      body,
      comment: repeatComment(workflowName, runUrl, headSha, stage),
    },
  ];
  for (const extra of open.slice(1)) {
    actions.push({
      type: "close",
      number: extra.number,
      body: extra.body,
      comment: `Closing duplicate ${CI_FAILURE_LABEL} issue for \`${shown(workflowName)}\`. #${String(keeper.number)} stays open.`,
    });
  }
  return {
    apply: true,
    reason: `updating #${String(keeper.number)} for ${workflowName}`,
    actions,
  };
}

export function planForInvocation(input: {
  readonly invocation: Invocation;
  readonly inspection: ReportInspection;
  readonly jobs: readonly WorkflowJob[];
  readonly openIssues: readonly ExistingIssue[];
  readonly closedIssues: readonly ExistingIssue[];
}): AlertPlan {
  if (!shouldHandle(input.invocation)) {
    const branch = input.invocation.headBranch ?? "detached";
    return {
      apply: false,
      reason: `not watching ${input.invocation.workflowName} on ${branch}`,
      actions: [],
    };
  }
  const described =
    input.invocation.event === "workflow_dispatch"
      ? drillDescription(input.invocation)
      : describeRun(input.invocation.conclusion, input.inspection, input.jobs);
  return planOpsAlert({
    workflowName: input.invocation.workflowName,
    disposition: described.disposition,
    runUrl: input.invocation.runUrl,
    headSha: input.invocation.headSha,
    stage: described.stage,
    verdict: described.verdict,
    runAt: input.invocation.runAt,
    openIssues: input.openIssues,
    closedIssues: input.closedIssues,
  });
}

export function readReportTree(dir: string): ReportFile[] {
  if (!pathExists(dir)) return [];
  const files: ReportFile[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!REPORT_EXTENSION.test(entry.name)) continue;
      files.push({ name: entry.name, text: readFileSync(abs, "utf8").slice(0, MAX_REPORT_CHARS) });
    }
  };
  walk(dir);
  return files;
}

function drillDescription(invocation: Invocation): RunDescription {
  if (invocation.simulate === "success") {
    return { disposition: "success", stage: "", verdict: "success" };
  }
  return { disposition: "failure", stage: "simulate_failure", verdict: "failure" };
}

function matchingIssues(workflowName: string, issues: readonly ExistingIssue[]): ExistingIssue[] {
  const marker = opsAlertMarker(workflowName);
  const title = opsAlertTitle(workflowName);
  return issues
    .filter((issue) => issue.body.includes(marker) || issue.title === title)
    .slice()
    .sort((a, b) => a.number - b.number);
}

function newerThan(issues: readonly ExistingIssue[], runAt: string): boolean {
  const eventMs = Date.parse(runAt);
  if (Number.isNaN(eventMs)) return false;
  return issues.some((issue) => {
    const recorded = recordedRunAt(issue.body);
    if (!recorded) return false;
    const recordedMs = Date.parse(recorded);
    return !Number.isNaN(recordedMs) && recordedMs > eventMs;
  });
}

function failureBody(input: {
  readonly workflowName: string;
  readonly runUrl: string;
  readonly headSha: string;
  readonly stage: string;
  readonly verdict: string;
  readonly runAt: string;
}): string {
  const lines = [
    opsAlertMarker(input.workflowName),
    "",
    `Workflow \`${shown(input.workflowName)}\` failed.`,
    "",
    `- Run: ${input.runUrl}`,
    `- Head SHA: \`${input.headSha}\``,
    `- Failing stage: \`${input.stage}\``,
  ];
  if (input.verdict) lines.push(`- Verdict: \`${input.verdict}\``);
  lines.push("", "One open issue tracks this workflow. A later successful run closes it.");
  const body = `${lines.join("\n")}\n`;
  return input.runAt ? stamp(body, input.runAt) : body;
}

function recoveryComment(workflowName: string, runUrl: string, headSha: string): string {
  return [
    `Workflow \`${shown(workflowName)}\` succeeded.`,
    "",
    `- Run: ${runUrl}`,
    `- Head SHA: \`${headSha}\``,
    "",
    `Closing this ${CI_FAILURE_LABEL} issue.`,
  ].join("\n");
}

function repeatComment(
  workflowName: string,
  runUrl: string,
  headSha: string,
  stage: string,
): string {
  return [
    `Another failure of \`${shown(workflowName)}\`.`,
    "",
    `- Run: ${runUrl}`,
    `- Head SHA: \`${headSha}\``,
    `- Failing stage: \`${stage}\``,
  ].join("\n");
}

function stamp(body: string, runAt: string): string {
  if (!runAt) return body;
  const marker = runMarker(runAt);
  if (RUN_AT_MARKER.test(body)) return body.replace(RUN_AT_MARKER, marker);
  return `${body.trimEnd()}\n${marker}\n`;
}

function collectReport(
  value: unknown,
  root: boolean,
  blocked: string[],
  failedStages: string[],
  statusFails: string[],
  rootVerdicts: string[],
): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectReport(item, false, blocked, failedStages, statusFails, rootVerdicts);
    }
    return;
  }
  if (typeof value !== "object" || value === null) return;
  const record = value as Record<string, unknown>;
  if (typeof record.verdict === "string") {
    if (BLOCKED_VERDICT.test(record.verdict)) blocked.push(record.verdict);
    if (root) rootVerdicts.push(record.verdict);
  }
  if (Array.isArray(record.failed_stages)) {
    for (const item of record.failed_stages) {
      if (typeof item === "string" && item.trim()) failedStages.push(item.trim());
    }
  }
  if (Array.isArray(record.stages)) {
    for (const stage of record.stages) {
      if (typeof stage !== "object" || stage === null) continue;
      const row = stage as Record<string, unknown>;
      if (row.status === "fail" && typeof row.id === "string" && row.id.trim()) {
        statusFails.push(row.id.trim());
      }
    }
  }
  for (const child of Object.values(record)) {
    collectReport(child, false, blocked, failedStages, statusFails, rootVerdicts);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isFailedConclusion(conclusion: string | null): boolean {
  return conclusion !== null && FAILURE_CONCLUSIONS.has(conclusion);
}

function joinUnique(values: readonly string[]): string {
  return unique(values).join(", ");
}

function unique(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function shown(value: string): string {
  return value
    .replace(/[\r\n`]+/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

function pathExists(dir: string): boolean {
  try {
    readdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

function repositoryPath(repository: string): string {
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash !== repository.lastIndexOf("/")) {
    throw new Error("GITHUB_REPOSITORY must be owner/repo");
  }
  return `${encodeURIComponent(repository.slice(0, slash))}/${encodeURIComponent(repository.slice(slash + 1))}`;
}

function tokenFrom(env: Readonly<Record<string, string | undefined>>): string {
  const token = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (!token) throw new Error("GH_TOKEN is required");
  return token;
}

async function github(
  env: Readonly<Record<string, string | undefined>>,
  method: string,
  apiPath: string,
  body?: unknown,
): Promise<unknown> {
  const base = (env.GITHUB_API_URL?.trim() || "https://api.github.com").replace(/\/$/, "");
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${tokenFrom(env)}`,
    "User-Agent": "hapsu-ops-alert",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${apiPath}`, init);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `GitHub ${method} ${apiPath} failed (${String(response.status)}): ${text.slice(0, 500)}`,
    );
  }
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}

function asIssue(value: unknown): ExistingIssue | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.pull_request) return null;
  if (typeof record.number !== "number" || typeof record.title !== "string") return null;
  return {
    number: record.number,
    title: record.title,
    body: typeof record.body === "string" ? record.body : "",
  };
}

async function listIssues(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
  state: "open" | "closed",
): Promise<ExistingIssue[]> {
  const issues: ExistingIssue[] = [];
  const repo = repositoryPath(repository);
  for (let page = 1; page <= 10; page++) {
    const listed = await github(
      env,
      "GET",
      `/repos/${repo}/issues?state=${state}&labels=${encodeURIComponent(CI_FAILURE_LABEL)}&per_page=100&page=${String(page)}`,
    );
    if (!Array.isArray(listed) || listed.length === 0) break;
    for (const item of listed) {
      const issue = asIssue(item);
      if (issue) issues.push(issue);
    }
    if (listed.length < 100) break;
  }
  return issues;
}

async function searchOpen(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
  workflowName: string,
): Promise<ExistingIssue[]> {
  try {
    const q = `repo:${repository} is:issue is:open "${opsAlertTitle(workflowName)}"`;
    const found = await github(env, "GET", `/search/issues?q=${encodeURIComponent(q)}&per_page=20`);
    const items =
      typeof found === "object" && found !== null && "items" in found
        ? (found as { items?: unknown }).items
        : undefined;
    if (!Array.isArray(items)) return [];
    return items.flatMap((item) => {
      const issue = asIssue(item);
      return issue ? [issue] : [];
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `ops-alert: issue search failed; using the ${CI_FAILURE_LABEL} label list (${message})`,
    );
    return [];
  }
}

function mergeIssues(groups: readonly (readonly ExistingIssue[])[]): ExistingIssue[] {
  const byNumber = new Map<number, ExistingIssue>();
  for (const group of groups) {
    for (const issue of group) {
      if (!byNumber.has(issue.number)) byNumber.set(issue.number, issue);
    }
  }
  return [...byNumber.values()];
}

async function listJobs(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
  runId: string,
): Promise<WorkflowJob[]> {
  const jobs: WorkflowJob[] = [];
  const repo = repositoryPath(repository);
  for (let page = 1; page <= 10; page++) {
    const found = await github(
      env,
      "GET",
      `/repos/${repo}/actions/runs/${encodeURIComponent(runId)}/jobs?filter=latest&per_page=100&page=${String(page)}`,
    );
    const batch =
      typeof found === "object" && found !== null && "jobs" in found
        ? (found as { jobs?: unknown }).jobs
        : undefined;
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const item of batch) jobs.push(asJob(item));
    if (batch.length < 100) break;
  }
  return jobs;
}

function asJob(value: unknown): WorkflowJob {
  if (typeof value !== "object" || value === null) {
    return { name: "unknown", conclusion: null, steps: [] };
  }
  const record = value as Record<string, unknown>;
  const steps = Array.isArray(record.steps) ? record.steps.map(asStep) : [];
  return {
    name: typeof record.name === "string" && record.name ? record.name : "unknown",
    conclusion: typeof record.conclusion === "string" ? record.conclusion : null,
    steps,
  };
}

function asStep(value: unknown): WorkflowStep {
  if (typeof value !== "object" || value === null) return { name: "unknown", conclusion: null };
  const record = value as Record<string, unknown>;
  return {
    name: typeof record.name === "string" && record.name ? record.name : "unknown",
    conclusion: typeof record.conclusion === "string" ? record.conclusion : null,
  };
}

function artifactDir(env: Readonly<Record<string, string | undefined>>): string {
  const root = env.RUNNER_TEMP?.trim() || env.TMPDIR?.trim() || "/tmp";
  return path.join(root, "ops-alert-artifacts");
}

async function listReportArtifacts(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
  runId: string,
): Promise<string[]> {
  const names: string[] = [];
  for (let page = 1; page <= 10; page++) {
    const listed = await github(
      env,
      "GET",
      `/repos/${repositoryPath(repository)}/actions/runs/${encodeURIComponent(runId)}/artifacts?per_page=100&page=${String(page)}`,
    );
    names.push(...reportArtifactNames(listed));
    const total = (listed as { total_count?: unknown } | undefined)?.total_count;
    if (typeof total !== "number" || total <= page * 100) break;
  }
  return unique(names);
}

/** Downloads and reads a run's report artifacts. */
async function inspectRun(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
  runId: string,
): Promise<ReportInspection> {
  const root = artifactDir(env);
  const unreadable: string[] = [];
  for (const name of await listReportArtifacts(env, repository, runId)) {
    if (downloadArtifact(runId, repository, name, path.join(root, name)) === "unreadable") {
      unreadable.push(name);
      console.error(`::warning::ops-alert: skipped artifact ${name}: not a readable zip archive`);
    }
  }
  return { ...inspectReportFiles(readReportTree(root)), unreadable };
}

function downloadArtifact(
  runId: string,
  repository: string,
  name: string,
  dest: string,
): "ok" | "none" | "unreadable" {
  mkdirSync(dest, { recursive: true });
  const result = spawnSync(
    "gh",
    ["run", "download", runId, "--repo", repository, "--name", name, "--dir", dest],
    { encoding: "utf8", env: process.env },
  );
  const detail = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim();
  if (result.error) {
    throw new Error(`could not run gh (${result.error.message})`);
  }
  const outcome = artifactDownloadOutcome(result.status, detail);
  if (outcome !== "error") return outcome;
  throw new Error(`artifact ${name} download failed: ${detail.slice(0, 500)}`);
}

async function ensureLabel(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
): Promise<void> {
  try {
    await github(env, "POST", `/repos/${repositoryPath(repository)}/labels`, {
      name: CI_FAILURE_LABEL,
      color: "b60205",
      description: "A watched GitHub Actions workflow failed",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("already_exists")) return;
    throw err;
  }
}

async function execute(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
  actions: readonly AlertAction[],
): Promise<void> {
  const repo = repositoryPath(repository);
  if (actions.some((action) => action.type === "open")) await ensureLabel(env, repository);
  for (const action of actions) {
    if (action.type === "open") {
      const created = await github(env, "POST", `/repos/${repo}/issues`, {
        title: action.title,
        body: action.body,
        labels: [...action.labels],
      });
      const number =
        typeof created === "object" && created !== null && "number" in created
          ? (created as { number?: unknown }).number
          : undefined;
      console.log(`ops-alert: opened #${typeof number === "number" ? String(number) : "?"}`);
      continue;
    }
    if (action.type === "update") {
      await github(env, "PATCH", `/repos/${repo}/issues/${String(action.number)}`, {
        body: action.body,
      });
      await github(env, "POST", `/repos/${repo}/issues/${String(action.number)}/comments`, {
        body: action.comment,
      });
      console.log(`ops-alert: updated #${String(action.number)}`);
      continue;
    }
    await github(env, "POST", `/repos/${repo}/issues/${String(action.number)}/comments`, {
      body: action.comment,
    });
    await github(env, "PATCH", `/repos/${repo}/issues/${String(action.number)}`, {
      body: action.body,
      state: "closed",
    });
    console.log(`ops-alert: closed #${String(action.number)}`);
  }
}

export async function loadCiFailureIssues(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
  workflowName: string,
): Promise<{ readonly open: ExistingIssue[]; readonly closed: ExistingIssue[] }> {
  const [labeledOpen, searchedOpen, closed] = await Promise.all([
    listIssues(env, repository, "open"),
    searchOpen(env, repository, workflowName),
    listIssues(env, repository, "closed"),
  ]);
  return { open: mergeIssues([labeledOpen, searchedOpen]), closed };
}

export async function applyAlertPlan(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
  actions: readonly AlertAction[],
): Promise<void> {
  if (actions.length === 0) return;
  await execute(env, repository, actions);
}

async function main(env: Readonly<Record<string, string | undefined>>): Promise<number> {
  const invocation = invocationFromEnv(env);
  const repository = env.GITHUB_REPOSITORY?.trim() ?? "";
  if (!repository) throw new Error("GITHUB_REPOSITORY is required");
  let inspection = inspectReportFiles([]);
  let jobs: WorkflowJob[] = [];
  if (invocation.event === "workflow_run" && invocation.runId && shouldHandle(invocation)) {
    try {
      inspection = await inspectRun(env, repository, invocation.runId);
    } catch (err) {
      if (invocation.conclusion === "success") throw err;
      const message = err instanceof Error ? err.message : String(err);
      console.error(`ops-alert: ${message}; continuing from the jobs API`);
    }
    jobs = await listJobs(env, repository, invocation.runId);
  }
  const runAt =
    invocation.runAt || (invocation.event === "workflow_dispatch" ? new Date().toISOString() : "");
  const [labeledOpen, searchedOpen, closedIssues] = await Promise.all([
    listIssues(env, repository, "open"),
    searchOpen(env, repository, invocation.workflowName),
    listIssues(env, repository, "closed"),
  ]);
  const plan = planForInvocation({
    invocation: { ...invocation, runAt },
    inspection,
    jobs,
    openIssues: mergeIssues([labeledOpen, searchedOpen]),
    closedIssues,
  });
  console.log(`ops-alert: ${plan.reason}`);
  if (plan.actions.length === 0) return 0;
  await execute(env, repository, plan.actions);
  return 0;
}

if (isDirectRun()) {
  main(process.env)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
