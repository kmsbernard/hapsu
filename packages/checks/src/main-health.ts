/**
 * Backstop for commits on `main` (G-01, workflow side).
 *
 * Decisions the spec does not spell out:
 * - The window is the latest 20 first-parent commits on `main` (newest first). A merged
 *   branch's own commits are not pushes to `main`, and a pull-request check is recorded
 *   on a different SHA. The alarm follows the latest completed `check` in that window.
 *   A red commit followed by a green `check` on a newer main commit counts as recovered.
 *   The alarm stays red while that latest completed commit is red. An older green commit
 *   does not clear a newer red one.
 * - `MAIN_HEALTH_BASELINE_SHA` is the merge of #27, where this check started. Commits at
 *   or before it had cancelled or missing `check` runs from the old cancel-in-progress
 *   behavior and are not judged. Walking stops at that SHA. If it is not in the window,
 *   the whole window is judged: the log is newest-first from the branch tip, so once the
 *   baseline has scrolled out every remaining commit is strictly newer.
 * - The commit counts when its newest completed `check` run, from GitHub Actions,
 *   completed with `success`. `failure`, `timed_out`, `startup_failure`, `skipped`, and
 *   any other completed non-success conclusion are red. `cancelled` is its own red result.
 * - A run that is not completed, and is younger than 15 minutes, does not replace that
 *   last completed conclusion. Age is measured from `started_at` when that parses,
 *   otherwise from the committer date. With no completed run yet, the commit is pending
 *   and the previous commit's completed state stands. At 15 minutes an unfinished run is
 *   red (`stale`), including when an older run on the same commit succeeded. The CI job
 *   timeout is 10 minutes, so a live run is not stale before Actions can finish it.
 * - A commit with no `check` run is not red until it is older than that same 15 minutes.
 *   A push starts this workflow together with CI, and the check run may not exist yet.
 *   After the grace, a missing run is red (a direct push that skipped CI, once it is
 *   no longer new).
 * - Ops Alert cannot watch itself through `workflow_run`. This module judges Ops Alert's
 *   latest completed run on `main` and reuses `planOpsAlert` (same marker and title).
 *   `workflow_dispatch` runs are drills (`simulate_failure`) and are ignored, including
 *   when the inputs are absent from the runs API. `cancelled` and other ignored
 *   conclusions do not open or close the issue, matching G-02. The same run is not
 *   applied twice.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AlertPlan, Disposition, ExistingIssue } from "./ops-alert.ts";
import {
  applyAlertPlan,
  describeRun,
  inspectReportFiles,
  loadCiFailureIssues,
  MAIN_BRANCH,
  opsAlertMarker,
  opsAlertTitle,
  planOpsAlert,
  recordedRunAt,
} from "./ops-alert.ts";

export const CHECK_CONTEXT = "check";
export const MAIN_HEALTH_WINDOW = 20;
export const IN_PROGRESS_GRACE_MS = 15 * 60 * 1000;
// Merge of #27. The `check` backstop starts here. Earlier first-parent commits had
// cancelled or missing `check` runs from the old cancel-in-progress behavior.
export const MAIN_HEALTH_BASELINE_SHA = "0837ee055c7f42bd20fdba4c38eaee6c2a80d28c";
export const OPS_ALERT_WORKFLOW_NAME = "Ops Alert";
export const OPS_ALERT_WORKFLOW_FILE = "ops-alert.yml";
const GITHUB_ACTIONS_APP = "github-actions";

export type MainCheckKind = "missing" | "cancelled" | "failed" | "stale";

export interface MainCommit {
  readonly sha: string;
  readonly committedAt: string;
}

export interface MainCheckRun {
  readonly status: string;
  readonly conclusion: string | null;
  readonly startedAt: string | null;
}

export interface MainFinding {
  readonly sha: string;
  readonly kind: MainCheckKind;
  readonly detail: string;
}

export interface MainPending {
  readonly sha: string;
  readonly detail: string;
}

export interface MainHealthResult {
  readonly ok: boolean;
  readonly findings: readonly MainFinding[];
  readonly pending: readonly MainPending[];
}

export interface OpsAlertRun {
  readonly id: number;
  readonly event: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly headBranch: string | null;
  readonly htmlUrl: string;
  readonly headSha: string;
  readonly updatedAt: string;
  /** Null when the runs API did not include workflow_dispatch inputs. */
  readonly simulateFailure: string | null;
}

type Judgement =
  | { readonly state: "green" }
  | { readonly state: "pending"; readonly detail: string }
  | { readonly state: "red"; readonly finding: MainFinding };

export function evaluateMainChecks(input: {
  readonly commits: readonly MainCommit[];
  readonly checksBySha: ReadonlyMap<string, readonly MainCheckRun[]>;
  readonly now: Date;
  readonly window?: number;
  readonly graceMs?: number;
  readonly baselineSha?: string;
}): MainHealthResult {
  const window = input.window ?? MAIN_HEALTH_WINDOW;
  const graceMs = input.graceMs ?? IN_PROGRESS_GRACE_MS;
  const nowMs = input.now.getTime();
  const commits = input.commits.slice(0, window);
  if (commits.length === 0) {
    return {
      ok: false,
      findings: [{ sha: "", kind: "missing", detail: "no commits" }],
      pending: [],
    };
  }
  const baseline = (input.baselineSha ?? MAIN_HEALTH_BASELINE_SHA).toLowerCase();
  const baselineAt = commits.findIndex((commit) => commit.sha.toLowerCase() === baseline);
  // Absent baseline: this window is entirely newer than it. Present: stop there,
  // and do not judge the baseline commit itself.
  const judged = baselineAt === -1 ? commits : commits.slice(0, baselineAt);
  const findings: MainFinding[] = [];
  const pending: MainPending[] = [];
  let seenRed = false;
  for (const commit of judged) {
    const outcome = judgeCommit(commit, input.checksBySha.get(commit.sha) ?? [], nowMs, graceMs);
    if (outcome.state === "pending") {
      pending.push({ sha: commit.sha, detail: outcome.detail });
      continue;
    }
    if (outcome.state === "green") {
      // A newer green check recovers every older red commit. A green that is
      // older than a red one does not.
      if (!seenRed) return { ok: true, findings: [], pending };
      continue;
    }
    findings.push(outcome.finding);
    seenRed = true;
  }
  return { ok: findings.length === 0, findings, pending };
}

export function isOpsAlertDrill(run: Pick<OpsAlertRun, "event" | "simulateFailure">): boolean {
  if (run.event !== "workflow_dispatch") return false;
  return (
    run.simulateFailure === null ||
    run.simulateFailure === "failure" ||
    run.simulateFailure === "success"
  );
}

export function latestOpsAlertRun(runs: readonly OpsAlertRun[]): OpsAlertRun | null {
  let best: OpsAlertRun | null = null;
  for (const run of runs) {
    if (run.status !== "completed") continue;
    if (run.headBranch !== MAIN_BRANCH) continue;
    if (isOpsAlertDrill(run)) continue;
    if (best === null || laterOpsRun(run, best)) best = run;
  }
  return best;
}

export function planOpsAlertHealth(
  runs: readonly OpsAlertRun[],
  openIssues: readonly ExistingIssue[],
  closedIssues: readonly ExistingIssue[] = [],
): AlertPlan {
  const run = latestOpsAlertRun(runs);
  if (!run) {
    return { apply: false, reason: "no completed Ops Alert run on main", actions: [] };
  }
  const conclusion = run.conclusion ?? "";
  const described = describeRun(conclusion, inspectReportFiles([]), []);
  if (described.disposition === "ignore") {
    return {
      apply: false,
      reason: `ignored Ops Alert conclusion ${conclusion || "empty"}`,
      actions: [],
    };
  }
  if (alreadyRecorded(described.disposition, openIssues, closedIssues, run.updatedAt)) {
    return {
      apply: false,
      reason: `Ops Alert run ${String(run.id)} is already recorded`,
      actions: [],
    };
  }
  return planOpsAlert({
    workflowName: OPS_ALERT_WORKFLOW_NAME,
    disposition: described.disposition,
    runUrl: run.htmlUrl,
    headSha: run.headSha,
    stage: described.stage,
    verdict: described.verdict,
    runAt: run.updatedAt,
    openIssues,
    closedIssues,
  });
}

export function parseFirstParentLog(text: string): MainCommit[] {
  const commits: MainCommit[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tab = trimmed.indexOf("\t");
    if (tab <= 0) throw new Error("git log line has no committer date");
    const sha = trimmed.slice(0, tab);
    const committedAt = trimmed.slice(tab + 1);
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("git log line has no commit sha");
    if (Number.isNaN(Date.parse(committedAt))) throw new Error("git log line has a bad date");
    commits.push({ sha, committedAt });
  }
  return commits;
}

export function parseCheckRunList(payload: unknown): MainCheckRun[] {
  const batch = isRecord(payload) && Array.isArray(payload.check_runs) ? payload.check_runs : null;
  if (batch === null) throw new Error("check runs payload has no check_runs array");
  const runs: MainCheckRun[] = [];
  for (const item of batch) {
    if (!isRecord(item) || item.name !== CHECK_CONTEXT) continue;
    const slug = appSlug(item);
    if (slug !== null && slug !== GITHUB_ACTIONS_APP) continue;
    runs.push({
      status: typeof item.status === "string" ? item.status : "",
      conclusion: typeof item.conclusion === "string" ? item.conclusion : null,
      startedAt: typeof item.started_at === "string" ? item.started_at : null,
    });
  }
  return runs;
}

export function parseWorkflowRunList(payload: unknown): OpsAlertRun[] {
  const batch =
    isRecord(payload) && Array.isArray(payload.workflow_runs) ? payload.workflow_runs : null;
  if (batch === null) throw new Error("workflow runs payload has no workflow_runs array");
  const runs: OpsAlertRun[] = [];
  for (const item of batch) {
    const parsed = parseWorkflowRun(item);
    if (parsed) runs.push(parsed);
  }
  return runs;
}

function judgeCommit(
  commit: MainCommit,
  runs: readonly MainCheckRun[],
  nowMs: number,
  graceMs: number,
): Judgement {
  const latest = freshest(runs, () => true);
  if (latest === null) {
    if (elapsedMs(commit.committedAt, nowMs) < graceMs) {
      return { state: "pending", detail: "no check run yet" };
    }
    return {
      state: "red",
      finding: { sha: commit.sha, kind: "missing", detail: "no check run named check" },
    };
  }
  if (latest.status !== "completed") {
    const age = runAge(latest, commit, nowMs);
    if (age < graceMs) {
      const completed = freshest(runs, (run) => run.status === "completed");
      if (completed !== null) return completedJudgement(commit, completed);
      return { state: "pending", detail: `still ${latest.status || "running"}` };
    }
    return {
      state: "red",
      finding: {
        sha: commit.sha,
        kind: "stale",
        detail: `still ${latest.status || "running"} after ${minutes(age)}m`,
      },
    };
  }
  return completedJudgement(commit, latest);
}

function completedJudgement(commit: MainCommit, run: MainCheckRun): Judgement {
  if (run.conclusion === "success") return { state: "green" };
  if (run.conclusion === "cancelled") {
    return {
      state: "red",
      finding: { sha: commit.sha, kind: "cancelled", detail: "conclusion cancelled" },
    };
  }
  const conclusion = run.conclusion ?? "empty";
  return {
    state: "red",
    finding: { sha: commit.sha, kind: "failed", detail: `conclusion ${conclusion}` },
  };
}

function freshest(
  runs: readonly MainCheckRun[],
  accept: (run: MainCheckRun) => boolean,
): MainCheckRun | null {
  let best: MainCheckRun | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    if (!accept(run)) continue;
    const parsed = run.startedAt === null ? Number.NaN : Date.parse(run.startedAt);
    const score = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
    if (best === null || score > bestMs) {
      best = run;
      bestMs = score;
    }
  }
  return best;
}

function runAge(run: MainCheckRun, commit: MainCommit, nowMs: number): number {
  if (run.startedAt !== null && !Number.isNaN(Date.parse(run.startedAt))) {
    return elapsedMs(run.startedAt, nowMs);
  }
  return elapsedMs(commit.committedAt, nowMs);
}

function elapsedMs(iso: string | null, nowMs: number): number {
  if (iso === null) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return Number.POSITIVE_INFINITY;
  return Math.max(0, nowMs - parsed);
}

function minutes(ms: number): string {
  if (!Number.isFinite(ms)) return "unknown";
  return String(Math.floor(ms / 60_000));
}

function alreadyRecorded(
  disposition: Disposition,
  openIssues: readonly ExistingIssue[],
  closedIssues: readonly ExistingIssue[],
  runAt: string,
): boolean {
  const marker = opsAlertMarker(OPS_ALERT_WORKFLOW_NAME);
  const title = opsAlertTitle(OPS_ALERT_WORKFLOW_NAME);
  const sameRun = (issue: ExistingIssue): boolean =>
    (issue.body.includes(marker) || issue.title === title) && recordedRunAt(issue.body) === runAt;
  if (disposition === "failure") return openIssues.some(sameRun);
  if (disposition === "success") {
    const open = openIssues.some((issue) => issue.body.includes(marker) || issue.title === title);
    return !open && closedIssues.some(sameRun);
  }
  return false;
}

function laterOpsRun(candidate: OpsAlertRun, current: OpsAlertRun): boolean {
  const candidateMs = Date.parse(candidate.updatedAt);
  const currentMs = Date.parse(current.updatedAt);
  const left = Number.isNaN(candidateMs) ? Number.NEGATIVE_INFINITY : candidateMs;
  const right = Number.isNaN(currentMs) ? Number.NEGATIVE_INFINITY : currentMs;
  if (left !== right) return left > right;
  return candidate.id > current.id;
}

function parseWorkflowRun(value: unknown): OpsAlertRun | null {
  if (!isRecord(value) || typeof value.id !== "number") return null;
  return {
    id: value.id,
    event: typeof value.event === "string" ? value.event : "",
    status: typeof value.status === "string" ? value.status : "",
    conclusion: typeof value.conclusion === "string" ? value.conclusion : null,
    headBranch: typeof value.head_branch === "string" ? value.head_branch : null,
    htmlUrl: typeof value.html_url === "string" ? value.html_url : "",
    headSha: typeof value.head_sha === "string" ? value.head_sha : "",
    updatedAt: typeof value.updated_at === "string" ? value.updated_at : "",
    simulateFailure: simulateFailure(value),
  };
}

function simulateFailure(record: Record<string, unknown>): string | null {
  const inputs = isRecord(record.inputs) ? record.inputs : null;
  if (inputs === null || typeof inputs.simulate_failure !== "string") return null;
  return inputs.simulate_failure;
}

function appSlug(record: Record<string, unknown>): string | null {
  if (!isRecord(record.app)) return null;
  return typeof record.app.slug === "string" ? record.app.slug : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function repositoryPath(repository: string): string {
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash !== repository.lastIndexOf("/")) {
    throw new Error("GITHUB_REPOSITORY must be owner/repo");
  }
  const owner = encodeURIComponent(repository.slice(0, slash));
  const repo = encodeURIComponent(repository.slice(slash + 1));
  return `${owner}/${repo}`;
}

function requiredRepository(env: Readonly<Record<string, string | undefined>>): string {
  const repository = env.GITHUB_REPOSITORY?.trim() ?? "";
  if (!repository) throw new Error("GITHUB_REPOSITORY is required");
  return repository;
}

async function github(
  env: Readonly<Record<string, string | undefined>>,
  apiPath: string,
): Promise<unknown> {
  const token = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (!token) throw new Error("GH_TOKEN is required");
  const base = (env.GITHUB_API_URL?.trim() || "https://api.github.com").replace(/\/$/, "");
  const response = await fetch(`${base}${apiPath}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "hapsu-main-health",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `GitHub GET ${apiPath} failed (${String(response.status)}): ${text.slice(0, 500)}`,
    );
  }
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}

function readFirstParentCommits(): MainCommit[] {
  const result = spawnSync(
    "git",
    ["log", "--first-parent", "-n", String(MAIN_HEALTH_WINDOW), "--format=%H%x09%cI", "HEAD"],
    { encoding: "utf8" },
  );
  if (result.error) throw new Error(`could not run git (${result.error.message})`);
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim();
    throw new Error(`git log failed: ${detail.slice(0, 500)}`);
  }
  const commits = parseFirstParentLog(result.stdout ?? "");
  if (commits.length === 0) throw new Error("main-health: the commit list was empty");
  return commits;
}

async function checksFor(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
  sha: string,
): Promise<MainCheckRun[]> {
  const query = `check_name=${encodeURIComponent(CHECK_CONTEXT)}&filter=latest&per_page=100`;
  const payload = await github(
    env,
    `/repos/${repositoryPath(repository)}/commits/${encodeURIComponent(sha)}/check-runs?${query}`,
  );
  return parseCheckRunList(payload);
}

async function listOpsAlertRuns(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
): Promise<OpsAlertRun[]> {
  const runs: OpsAlertRun[] = [];
  const repo = repositoryPath(repository);
  for (let page = 1; page <= 3; page++) {
    const query = `branch=${MAIN_BRANCH}&per_page=100&page=${String(page)}`;
    const payload = await github(
      env,
      `/repos/${repo}/actions/workflows/${OPS_ALERT_WORKFLOW_FILE}/runs?${query}`,
    );
    const batch = parseWorkflowRunList(payload);
    runs.push(...batch);
    if (batch.length < 100) break;
  }
  return runs;
}

async function checkCommits(env: Readonly<Record<string, string | undefined>>): Promise<number> {
  const repository = requiredRepository(env);
  const commits = readFirstParentCommits();
  const checksBySha = new Map<string, readonly MainCheckRun[]>();
  for (const commit of commits) {
    checksBySha.set(commit.sha, await checksFor(env, repository, commit.sha));
  }
  const result = evaluateMainChecks({ commits, checksBySha, now: new Date() });
  console.log(
    `main-health: ${String(commits.length)} commits, ${String(result.findings.length)} red, ${String(result.pending.length)} pending`,
  );
  for (const item of result.pending) {
    console.log(`main-health: pending ${item.sha} ${item.detail}`);
  }
  for (const finding of result.findings) {
    console.error(`main-health: ${finding.sha} ${finding.kind}: ${finding.detail}`);
  }
  return result.ok ? 0 : 1;
}

async function checkOpsAlert(env: Readonly<Record<string, string | undefined>>): Promise<number> {
  const repository = requiredRepository(env);
  const runs = await listOpsAlertRuns(env, repository);
  const issues = await loadCiFailureIssues(env, repository, OPS_ALERT_WORKFLOW_NAME);
  const plan = planOpsAlertHealth(runs, issues.open, issues.closed);
  console.log(`main-health: ${plan.reason}`);
  await applyAlertPlan(env, repository, plan.actions);
  return 0;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

async function main(env: Readonly<Record<string, string | undefined>>): Promise<number> {
  const command = process.argv[2];
  if (command === "commits") return checkCommits(env);
  if (command === "ops-alert") return checkOpsAlert(env);
  throw new Error("usage: main-health.ts commits|ops-alert");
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
