/**
 * G-01. Recent main commits need a completed successful `check` run.
 * Ops Alert's own health reuses the ci-failure planner and ignores drills.
 */

import { describe, expect, it } from "vitest";
import {
  CHECK_CONTEXT,
  evaluateMainChecks,
  IN_PROGRESS_GRACE_MS,
  isOpsAlertDrill,
  MAIN_HEALTH_BASELINE_SHA,
  MAIN_HEALTH_WINDOW,
  type MainCheckRun,
  type MainCommit,
  OPS_ALERT_WORKFLOW_NAME,
  type OpsAlertRun,
  parseCheckRunList,
  parseFirstParentLog,
  parseWorkflowRunList,
  planOpsAlertHealth,
} from "../src/main-health.ts";
import {
  CI_FAILURE_KIND_LABEL,
  CI_FAILURE_LABEL,
  type ExistingIssue,
  opsAlertMarker,
  opsAlertTitle,
} from "../src/ops-alert.ts";

const NOW = new Date("2026-12-08T12:00:00Z");
const OLD = "2026-12-08T10:00:00Z";
const YOUNG = "2026-12-08T11:50:00Z";
const RUN = "https://github.com/acme/hapsu/actions/runs/40";
const SHA = "abc123def456";

function commit(sha: string, committedAt = OLD): MainCommit {
  return { sha, committedAt };
}

function run(
  status: string,
  conclusion: string | null,
  startedAt: string | null = OLD,
): MainCheckRun {
  return { status, conclusion, startedAt };
}

function checks(
  rows: readonly (readonly [string, readonly MainCheckRun[]])[],
): Map<string, readonly MainCheckRun[]> {
  return new Map(rows);
}

function judge(
  commits: readonly MainCommit[],
  rows: readonly (readonly [string, readonly MainCheckRun[]])[],
  graceMs = IN_PROGRESS_GRACE_MS,
) {
  return evaluateMainChecks({
    commits,
    checksBySha: checks(rows),
    now: NOW,
    graceMs,
  });
}

describe("main commit checks", () => {
  it("is green when every commit in the window has a successful check", () => {
    const result = judge(
      [commit("c"), commit("a"), commit("b")],
      [
        ["a", [run("completed", "success")]],
        ["b", [run("completed", "success", "2026-12-08T10:05:00Z")]],
        ["c", [run("completed", "failure", "2026-12-08T09:00:00Z"), run("completed", "success")]],
      ],
    );
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.pending).toEqual([]);
  });

  it("is red when the latest commit has no check run", () => {
    const result = judge(
      [commit("gone"), commit("older")],
      [["older", [run("completed", "success")]]],
    );
    expect(result.ok).toBe(false);
    expect(result.findings).toEqual([
      { sha: "gone", kind: "missing", detail: "no check run named check" },
    ]);
  });

  it("stays red when the latest commit is red", () => {
    const result = judge(
      [commit("tip"), commit("also-red"), commit("older-green")],
      [
        ["tip", [run("completed", "failure")]],
        ["also-red", [run("completed", "cancelled")]],
        ["older-green", [run("completed", "success")]],
      ],
    );
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.sha)).toEqual(["tip", "also-red"]);
  });

  it("recovers when an older commit is red and the latest check is green", () => {
    const result = judge(
      [commit("tip"), commit("old-red"), commit("older-cancel")],
      [
        ["tip", [run("completed", "success")]],
        ["old-red", [run("completed", "failure")]],
        ["older-cancel", [run("completed", "cancelled")]],
      ],
    );
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.pending).toEqual([]);
  });

  it("keeps the last completed state while a commit is still in progress", () => {
    const started = new Date(NOW.getTime() - 60_000).toISOString();
    const rerunFailed = judge(
      [commit("again"), commit("older-green")],
      [
        ["again", [run("completed", "failure", OLD), run("in_progress", null, started)]],
        ["older-green", [run("completed", "success")]],
      ],
    );
    expect(rerunFailed.ok).toBe(false);
    expect(rerunFailed.findings.map((finding) => finding.sha)).toEqual(["again"]);
    expect(rerunFailed.pending).toEqual([]);

    const rerunPassed = judge(
      [commit("again"), commit("old-red")],
      [
        ["again", [run("completed", "success", OLD), run("in_progress", null, started)]],
        ["old-red", [run("completed", "failure")]],
      ],
    );
    expect(rerunPassed.ok).toBe(true);
    expect(rerunPassed.findings).toEqual([]);
    expect(rerunPassed.pending).toEqual([]);

    const tipRunning = judge(
      [commit("tip"), commit("good"), commit("old-red")],
      [
        ["tip", [run("in_progress", null, started)]],
        ["good", [run("completed", "success")]],
        ["old-red", [run("completed", "failure")]],
      ],
    );
    expect(tipRunning.ok).toBe(true);
    expect(tipRunning.findings).toEqual([]);
    expect(tipRunning.pending).toEqual([{ sha: "tip", detail: "still in_progress" }]);

    const previousRed = judge(
      [commit("tip"), commit("bad")],
      [
        ["tip", [run("in_progress", null, started)]],
        ["bad", [run("completed", "failure")]],
      ],
    );
    expect(previousRed.ok).toBe(false);
    expect(previousRed.findings.map((finding) => finding.sha)).toEqual(["bad"]);
    expect(previousRed.pending).toEqual([{ sha: "tip", detail: "still in_progress" }]);

    const staleStarted = new Date(NOW.getTime() - IN_PROGRESS_GRACE_MS).toISOString();
    const stale = judge(
      [commit("stuck")],
      [["stuck", [run("completed", "success", OLD), run("in_progress", null, staleStarted)]]],
    );
    expect(stale.ok).toBe(false);
    expect(stale.findings.map((finding) => finding.kind)).toEqual(["stale"]);
  });

  it("is red when one check was cancelled", () => {
    const result = judge([commit("stop")], [["stop", [run("completed", "cancelled")]]]);
    expect(result.ok).toBe(false);
    expect(result.findings).toEqual([
      { sha: "stop", kind: "cancelled", detail: "conclusion cancelled" },
    ]);
  });

  it.each(["failure", "timed_out", "startup_failure", "skipped", null])(
    "is red when the check completed as %s",
    (conclusion) => {
      const result = judge([commit("bad")], [["bad", [run("completed", conclusion)]]]);
      expect(result.ok).toBe(false);
      expect(result.findings.map((finding) => finding.kind)).toEqual(["failed"]);
      expect(result.findings[0]?.detail).toBe(`conclusion ${conclusion ?? "empty"}`);
    },
  );

  it("ignores a check that is still in progress for less than the grace", () => {
    const started = new Date(NOW.getTime() - IN_PROGRESS_GRACE_MS + 1).toISOString();
    const result = judge(
      [commit("live", OLD), commit("done")],
      [
        ["live", [run("in_progress", null, started)]],
        ["done", [run("completed", "success")]],
      ],
    );
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.pending).toEqual([{ sha: "live", detail: "still in_progress" }]);
  });

  it("is red when a check is still in progress at the grace", () => {
    const started = new Date(NOW.getTime() - IN_PROGRESS_GRACE_MS).toISOString();
    const result = judge([commit("stuck")], [["stuck", [run("in_progress", null, started)]]]);
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.kind)).toEqual(["stale"]);
  });

  it("ignores a missing check on a commit younger than the grace", () => {
    const result = judge([commit("fresh", YOUNG)], []);
    expect(result.ok).toBe(true);
    expect(result.pending).toEqual([{ sha: "fresh", detail: "no check run yet" }]);
  });

  it("does not look past the newest 20 commits", () => {
    const commits: MainCommit[] = [];
    const rows: (readonly [string, readonly MainCheckRun[]])[] = [];
    for (let index = 0; index < MAIN_HEALTH_WINDOW + 1; index++) {
      const sha = `sha-${String(index)}`;
      commits.push(commit(sha));
      const conclusion = index === MAIN_HEALTH_WINDOW ? "failure" : "success";
      rows.push([sha, [run("completed", conclusion)]]);
    }
    expect(judge(commits, rows).ok).toBe(true);
    rows[0] = ["sha-0", [run("completed", "failure")]];
    const visible = judge(commits, rows);
    expect(visible.ok).toBe(false);
    expect(visible.findings.map((finding) => finding.sha)).toEqual(["sha-0"]);
  });

  it("ignores a red commit at or before the baseline", () => {
    const result = judge(
      [commit(MAIN_HEALTH_BASELINE_SHA), commit("older")],
      [
        [MAIN_HEALTH_BASELINE_SHA, [run("completed", "failure")]],
        ["older", [run("completed", "cancelled")]],
      ],
    );
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.pending).toEqual([]);
  });

  it("still fails when a commit newer than the baseline is red", () => {
    const result = judge(
      [commit("newer"), commit(MAIN_HEALTH_BASELINE_SHA), commit("older")],
      [
        ["newer", [run("completed", "failure")]],
        [MAIN_HEALTH_BASELINE_SHA, [run("completed", "failure")]],
        ["older", [run("completed", "cancelled")]],
      ],
    );
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.sha)).toEqual(["newer"]);
  });

  it("judges the whole window when the baseline is not in it", () => {
    // The log is newest-first from the branch tip. Once the baseline is older
    // than the window it is absent, and every commit that remains is newer.
    const result = judge(
      [commit("newest"), commit("still-new")],
      [
        ["newest", [run("completed", "cancelled")]],
        ["still-new", [run("completed", "success")]],
      ],
    );
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.sha)).toEqual(["newest"]);
  });

  it("fails closed when there are no commits", () => {
    const result = evaluateMainChecks({ commits: [], checksBySha: new Map(), now: NOW });
    expect(result.ok).toBe(false);
    expect(result.findings[0]?.kind).toBe("missing");
  });
});

describe("ops alert health", () => {
  const failedAt = "2026-12-08T08:00:00Z";
  const succeededAt = "2026-12-08T09:00:00Z";

  function opsRun(over: {
    readonly id: number;
    readonly event?: string;
    readonly status?: string;
    readonly conclusion?: string | null;
    readonly headBranch?: string | null;
    readonly updatedAt?: string;
    readonly simulateFailure?: string | null;
  }): OpsAlertRun {
    return {
      id: over.id,
      event: over.event ?? "workflow_run",
      status: over.status ?? "completed",
      conclusion: over.conclusion === undefined ? "failure" : over.conclusion,
      headBranch: over.headBranch === undefined ? "main" : over.headBranch,
      htmlUrl: RUN,
      headSha: SHA,
      updatedAt: over.updatedAt ?? failedAt,
      simulateFailure: over.simulateFailure === undefined ? null : over.simulateFailure,
    };
  }

  function issue(number: number, body: string): ExistingIssue {
    return { number, title: opsAlertTitle(OPS_ALERT_WORKFLOW_NAME), body };
  }

  it("opens a ci-failure issue when the latest real run failed", () => {
    const plan = planOpsAlertHealth([opsRun({ id: 4 })], []);
    expect(plan.apply).toBe(true);
    expect(plan.actions).toHaveLength(1);
    const action = plan.actions[0];
    expect(action?.type).toBe("open");
    if (action?.type !== "open") return;
    expect(action.title).toBe("CI failure: Ops Alert");
    expect(action.title).toBe(opsAlertTitle(OPS_ALERT_WORKFLOW_NAME));
    expect(action.labels).toEqual([CI_FAILURE_LABEL, CI_FAILURE_KIND_LABEL]);
    expect(action.body).toContain(opsAlertMarker(OPS_ALERT_WORKFLOW_NAME));
    expect(action.body).toContain("<!-- ops-alert:Ops Alert -->");
    expect(action.body).toContain(RUN);
    expect(action.body).toContain(`\`${SHA}\``);
  });

  it("updates the open issue instead of opening a second one", () => {
    const plan = planOpsAlertHealth(
      [opsRun({ id: 8, updatedAt: succeededAt })],
      [
        issue(
          3,
          `${opsAlertMarker(OPS_ALERT_WORKFLOW_NAME)}\n<!-- ops-alert-run:${failedAt} -->\n`,
        ),
      ],
    );
    expect(plan.actions.map((action) => action.type)).toEqual(["update"]);
    const action = plan.actions[0];
    expect(action?.type).toBe("update");
    if (action?.type !== "update") return;
    expect(action.number).toBe(3);
    expect(action.body).toContain("<!-- ops-alert:Ops Alert -->");
  });

  it("closes the issue once the latest real run succeeded", () => {
    const plan = planOpsAlertHealth(
      [opsRun({ id: 9, conclusion: "success", updatedAt: succeededAt })],
      [
        issue(
          3,
          `${opsAlertMarker(OPS_ALERT_WORKFLOW_NAME)}\n<!-- ops-alert-run:${failedAt} -->\n`,
        ),
      ],
    );
    expect(plan.actions.map((action) => action.type)).toEqual(["close"]);
    const action = plan.actions[0];
    expect(action?.type).toBe("close");
    if (action?.type !== "close") return;
    expect(action.number).toBe(3);
    expect(action.comment).toContain("succeeded");
  });

  it("ignores a newer drill when judging a failed run", () => {
    const plan = planOpsAlertHealth(
      [
        opsRun({
          id: 12,
          event: "workflow_dispatch",
          conclusion: "success",
          updatedAt: "2026-12-08T11:00:00Z",
          simulateFailure: "success",
        }),
        opsRun({ id: 4 }),
      ],
      [],
    );
    expect(plan.actions[0]?.type).toBe("open");
    const drill = opsRun({ id: 1, event: "workflow_dispatch", simulateFailure: null });
    expect(isOpsAlertDrill(drill)).toBe(true);
  });

  it("ignores a newer drill failure and keeps a successful real run quiet", () => {
    const plan = planOpsAlertHealth(
      [
        opsRun({
          id: 12,
          event: "workflow_dispatch",
          conclusion: "failure",
          updatedAt: "2026-12-08T11:00:00Z",
          simulateFailure: "failure",
        }),
        opsRun({ id: 4, conclusion: "success", updatedAt: succeededAt }),
      ],
      [],
    );
    expect(plan.apply).toBe(false);
    expect(plan.actions).toEqual([]);
  });

  it("does not open or close for a cancelled Ops Alert run", () => {
    const plan = planOpsAlertHealth(
      [opsRun({ id: 5, conclusion: "cancelled" })],
      [
        issue(
          3,
          `${opsAlertMarker(OPS_ALERT_WORKFLOW_NAME)}\n<!-- ops-alert-run:${failedAt} -->\n`,
        ),
      ],
    );
    expect(plan.apply).toBe(false);
    expect(plan.actions).toEqual([]);
  });

  it("ignores a run that is still in progress and a run off main", () => {
    const plan = planOpsAlertHealth(
      [
        opsRun({ id: 7, status: "in_progress", conclusion: null, updatedAt: succeededAt }),
        opsRun({ id: 2, headBranch: "feature" }),
      ],
      [],
    );
    expect(plan.reason).toBe("no completed Ops Alert run on main");
    expect(plan.actions).toEqual([]);
  });

  it("does not comment again for a run that is already recorded", () => {
    const opened = planOpsAlertHealth([opsRun({ id: 4 })], []);
    const action = opened.actions[0];
    if (action?.type !== "open") throw new Error("expected an open");
    const again = planOpsAlertHealth([opsRun({ id: 4 })], [issue(3, action.body)]);
    expect(again.apply).toBe(false);
    expect(again.actions).toEqual([]);
  });
});

describe("github payloads", () => {
  it("reads a first-parent git log and drops other apps' check runs", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(parseFirstParentLog(`${sha}\t2026-12-08T10:00:00+09:00\n\n`)).toEqual([
      { sha, committedAt: "2026-12-08T10:00:00+09:00" },
    ]);
    expect(() => parseFirstParentLog("not-a-sha\t2026-12-08T10:00:00Z\n")).toThrow(/sha/);
    expect(
      parseCheckRunList({
        check_runs: [
          {
            name: CHECK_CONTEXT,
            status: "completed",
            conclusion: "success",
            started_at: OLD,
            app: { slug: "github-actions" },
          },
          {
            name: CHECK_CONTEXT,
            status: "completed",
            conclusion: "failure",
            started_at: OLD,
            app: { slug: "other" },
          },
          { name: "lint", status: "completed", conclusion: "failure", started_at: OLD },
        ],
      }),
    ).toEqual([{ status: "completed", conclusion: "success", startedAt: OLD }]);
  });

  it("reads a workflow run and a simulate_failure input when present", () => {
    expect(
      parseWorkflowRunList({
        workflow_runs: [
          {
            id: 4,
            event: "workflow_dispatch",
            status: "completed",
            conclusion: "failure",
            head_branch: "main",
            html_url: RUN,
            head_sha: SHA,
            updated_at: "2026-12-08T08:00:00Z",
            inputs: { simulate_failure: "failure" },
          },
        ],
      }),
    ).toEqual([
      {
        id: 4,
        event: "workflow_dispatch",
        status: "completed",
        conclusion: "failure",
        headBranch: "main",
        htmlUrl: RUN,
        headSha: SHA,
        updatedAt: "2026-12-08T08:00:00Z",
        simulateFailure: "failure",
      },
    ]);
  });
});
