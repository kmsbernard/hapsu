/**
 * G-02. One open ci-failure issue per workflow: open, update, close, and BLOCKED_*.
 * The drill and the main-branch guard are the same planner the workflow runs.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AlertAction,
  type AlertPlan,
  artifactDownloadOutcome,
  CI_FAILURE_KIND_LABEL,
  CI_FAILURE_LABEL,
  DRILL_WORKFLOW_NAME,
  describeRun,
  dispositionOf,
  type ExistingIssue,
  type Invocation,
  inspectReportFiles,
  invocationFromEnv,
  planForInvocation,
  planOpsAlert,
  RELEASE_WORKFLOW_NAME,
  type ReportInspection,
  readReportTree,
  shouldHandle,
  stageFromJobs,
} from "../src/ops-alert.ts";

const RUN = "https://github.com/acme/hapsu/actions/runs/10";
const SHA = "abc123";
const AT = "2026-12-08T01:00:00Z";
const EARLIER = "2026-12-08T00:00:00Z";
const LATER = "2026-12-08T02:00:00Z";

const BLOCKED = [
  "BLOCKED_ENV",
  "BLOCKED_CREDENTIALS",
  "BLOCKED_RATE_LIMIT",
  "BLOCKED_STALE_SEED",
  "BLOCKED_STALE_SEED_SUSPECTED",
  "BLOCKED_APPROVAL",
  "BLOCKED_NEEDS_HUMAN",
] as const;

function issue(number: number, title: string, body: string): ExistingIssue {
  return { number, title, body };
}

function ciIssue(number: number, runAt = EARLIER): ExistingIssue {
  return issue(
    number,
    "CI failure: CI",
    `<!-- ops-alert:CI -->\n\nWorkflow \`CI\` failed.\n\n<!-- ops-alert-run:${runAt} -->\n`,
  );
}

function failurePlan(
  openIssues: readonly ExistingIssue[],
  closedIssues: readonly ExistingIssue[] = [],
): AlertPlan {
  return planOpsAlert({
    workflowName: "CI",
    disposition: "failure",
    runUrl: RUN,
    headSha: SHA,
    stage: "check / Tests",
    verdict: "failure",
    runAt: AT,
    openIssues,
    closedIssues,
  });
}

function only(plan: AlertPlan): AlertAction {
  expect(plan.actions).toHaveLength(1);
  const action = plan.actions[0];
  if (!action) throw new Error("missing action");
  return action;
}

function report(verdict: string, extra: Record<string, unknown> = {}): ReportInspection {
  return inspectReportFiles([
    {
      name: "report.json",
      text: JSON.stringify({ verdict, failed_stages: [], stages: [], ...extra }),
    },
  ]);
}

describe("ops alert issues", () => {
  it("opens when none exists", () => {
    const plan = failurePlan([
      issue(3, "SDK Drift Detected: posthog", "weekly drift, not an ops alert"),
    ]);
    const action = only(plan);
    expect(action.type).toBe("open");
    if (action.type !== "open") return;
    expect(action.title).toBe("CI failure: CI");
    expect(action.labels).toEqual([CI_FAILURE_LABEL, CI_FAILURE_KIND_LABEL]);
    expect(action.labels).toEqual(["ci-failure", "kind:defect"]);
    expect(action.body).toContain("<!-- ops-alert:CI -->");
    expect(action.body).toContain(RUN);
    expect(action.body).toContain(`\`${SHA}\``);
    expect(action.body).toContain("`check / Tests`");
    expect(action.body).toContain("<!-- ops-alert-run:2026-12-08T01:00:00Z -->");
    expect(plan.actions.some((item) => item.type === "update")).toBe(false);
  });

  it("updates the open issue and does not open another", () => {
    const plan = failurePlan([
      ciIssue(7),
      issue(8, "CI failure: Nightly Staging E2E", "<!-- ops-alert:Nightly Staging E2E -->"),
    ]);
    expect(plan.actions.map((action) => action.type)).toEqual(["update"]);
    const action = only(plan);
    if (action.type !== "update") return;
    expect(action.number).toBe(7);
    expect(action.body).toContain("<!-- ops-alert:CI -->");
    expect(action.body).toContain(RUN);
    expect(action.body).toContain(`\`${SHA}\``);
    expect(action.body).toContain("`check / Tests`");
    expect(action.comment).toContain(RUN);
    expect(action.comment).toContain(`\`${SHA}\``);
    expect(action.comment).toContain("`check / Tests`");
  });

  it("closes a duplicate open issue instead of keeping two", () => {
    const plan = failurePlan([ciIssue(4), ciIssue(9)]);
    expect(plan.actions.map((action) => action.type)).toEqual(["update", "close"]);
    expect(plan.actions.map((action) => (action.type === "open" ? 0 : action.number))).toEqual([
      4, 9,
    ]);
    const duplicate = plan.actions[1];
    expect(duplicate?.type).toBe("close");
  });

  it("closes the open issue on success", () => {
    const plan = planOpsAlert({
      workflowName: "CI",
      disposition: "success",
      runUrl: RUN,
      headSha: SHA,
      stage: "",
      verdict: "success",
      runAt: AT,
      openIssues: [ciIssue(7)],
      closedIssues: [],
    });
    const action = only(plan);
    expect(action.type).toBe("close");
    if (action.type !== "close") return;
    expect(action.number).toBe(7);
    expect(action.comment).toContain("succeeded");
    expect(action.comment).toContain(RUN);
    expect(action.comment).toContain(`\`${SHA}\``);
    expect(action.body).toContain("<!-- ops-alert-run:2026-12-08T01:00:00Z -->");
    expect(plan.apply).toBe(true);
  });

  it("does nothing on success when no issue is open", () => {
    const plan = planOpsAlert({
      workflowName: "CI",
      disposition: "success",
      runUrl: RUN,
      headSha: SHA,
      stage: "",
      verdict: "success",
      runAt: AT,
      openIssues: [],
      closedIssues: [ciIssue(7)],
    });
    expect(plan.actions).toEqual([]);
    expect(plan.apply).toBe(false);
  });

  it("does not close an issue when the run was cancelled", () => {
    const inspection = inspectReportFiles([]);
    expect(dispositionOf("cancelled", inspection)).toBe("ignore");
    const plan = planOpsAlert({
      workflowName: "CI",
      disposition: "ignore",
      runUrl: RUN,
      headSha: SHA,
      stage: "",
      verdict: "",
      runAt: AT,
      openIssues: [ciIssue(7)],
      closedIssues: [],
    });
    expect(plan.actions).toEqual([]);
  });

  it("ignores an older failure once a newer run is tracked", () => {
    const plan = failurePlan([ciIssue(7, LATER)]);
    expect(plan.actions).toEqual([]);
    expect(plan.reason).toContain("stale");
  });

  it("does not reopen after a newer success closed the issue", () => {
    const closed = issue(
      7,
      "CI failure: CI",
      `<!-- ops-alert:CI -->\n<!-- ops-alert-run:${LATER} -->\n`,
    );
    const plan = failurePlan([], [closed]);
    expect(plan.actions).toEqual([]);
  });
});

describe("BLOCKED_* verdicts", () => {
  it.each(BLOCKED)("%s on a successful conclusion is a failure", (verdict) => {
    const inspection = report(verdict);
    expect(inspection.blocked).toEqual([verdict]);
    expect(inspection.stage).toBe(verdict);
    expect(dispositionOf("success", inspection)).toBe("failure");
    expect(dispositionOf("cancelled", inspection)).toBe("failure");
  });

  it.each([
    ["success", "success"],
    ["failure", "failure"],
    ["timed_out", "failure"],
    ["startup_failure", "failure"],
    ["cancelled", "ignore"],
    ["skipped", "ignore"],
    ["neutral", "ignore"],
    ["stale", "ignore"],
    ["action_required", "ignore"],
    ["", "ignore"],
  ] as const)("conclusion %j with no blocked verdict is %s", (conclusion, disposition) => {
    expect(dispositionOf(conclusion, inspectReportFiles([]))).toBe(disposition);
  });

  it("opens from a Check D report whose verdict is BLOCKED_* even when the run succeeded", () => {
    const inspection = inspectReportFiles([
      {
        name: "hapsu-import-report.json",
        text: JSON.stringify({
          schema_version: 1,
          check: "check_d",
          verdict: "BLOCKED_APPROVAL",
          ok: false,
          failed_stages: [],
          stages: [],
        }),
      },
    ]);
    const plan = planForInvocation({
      invocation: runInvocation({
        workflowName: "Nightly Import Verification",
        conclusion: "success",
      }),
      inspection,
      jobs: [{ name: "import-verify", conclusion: "success", steps: [] }],
      openIssues: [],
      closedIssues: [],
    });
    const action = only(plan);
    expect(action.type).toBe("open");
    if (action.type !== "open") return;
    expect(action.title).toBe("CI failure: Nightly Import Verification");
    expect(action.body).toContain("<!-- ops-alert:Nightly Import Verification -->");
    expect(action.body).toContain("`BLOCKED_APPROVAL`");
    expect(action.body).toContain(RUN);
    expect(action.body).toContain(`\`${SHA}\``);
  });

  it("names BLOCKED_STALE_SEED_SUSPECTED and leaves a generic FAIL unnamed as that", () => {
    const suspected = report("BLOCKED_STALE_SEED_SUSPECTED");
    expect(suspected.blocked).toEqual(["BLOCKED_STALE_SEED_SUSPECTED"]);
    expect(suspected.verdict).toBe("BLOCKED_STALE_SEED_SUSPECTED");
    const suspectedPlan = planForInvocation({
      invocation: runInvocation({
        workflowName: "Nightly Import Verification",
        conclusion: "failure",
      }),
      inspection: suspected,
      jobs: [{ name: "import-verify", conclusion: "failure", steps: [] }],
      openIssues: [],
      closedIssues: [],
    });
    const suspectedAction = only(suspectedPlan);
    expect(suspectedAction.type).toBe("open");
    if (suspectedAction.type !== "open") return;
    expect(suspectedAction.body).toContain("`BLOCKED_STALE_SEED_SUSPECTED`");

    const generic = report("FAIL");
    expect(generic.blocked).toEqual([]);
    expect(generic.verdict).toBe("FAIL");
    const genericPlan = planForInvocation({
      invocation: runInvocation({
        workflowName: "Nightly Import Verification",
        conclusion: "failure",
      }),
      inspection: generic,
      jobs: [{ name: "import-verify", conclusion: "failure", steps: [] }],
      openIssues: [],
      closedIssues: [],
    });
    const genericAction = only(genericPlan);
    expect(genericAction.type).toBe("open");
    if (genericAction.type !== "open") return;
    expect(genericAction.body).toContain("`FAIL`");
    expect(genericAction.body).not.toContain("BLOCKED_STALE_SEED_SUSPECTED");
  });

  it("reads BLOCKED_* from a markdown summary artifact", () => {
    const inspection = inspectReportFiles([
      { name: "summary.md", text: "## Check\n\n**BLOCKED_STALE_SEED**\n" },
    ]);
    expect(inspection.blocked).toEqual(["BLOCKED_STALE_SEED"]);
    expect(dispositionOf("success", inspection)).toBe("failure");
  });

  it("reads a nested verdict and ignores a passing drift report", () => {
    const blocked = inspectReportFiles([
      { name: "nested.json", text: JSON.stringify({ results: [{ verdict: "BLOCKED_ENV" }] }) },
    ]);
    expect(blocked.blocked).toEqual(["BLOCKED_ENV"]);
    const drift = inspectReportFiles([
      {
        name: "harness-drift-report.json",
        text: JSON.stringify({
          needsIssue: true,
          results: [{ verdict: "UPDATE_AVAILABLE" }, { verdict: "COMPATIBLE" }],
        }),
      },
    ]);
    expect(drift.blocked).toEqual([]);
    expect(dispositionOf("success", drift)).toBe("success");
  });

  it("does not treat a passing note that merely mentions the word as a verdict", () => {
    const inspection = inspectReportFiles([
      {
        name: "report.json",
        text: JSON.stringify({ verdict: "PASS", detail: "not BLOCKED_ENV", failed_stages: [] }),
      },
      { name: "note.md", text: "The token NOT_BLOCKED_ENV and a bare BLOCKED_ are not verdicts." },
    ]);
    expect(inspection.blocked).toEqual([]);
    expect(dispositionOf("success", inspection)).toBe("success");
  });
});

describe("failing stage", () => {
  it("uses failed_stages from the nightly report ahead of the jobs API", () => {
    const inspection = inspectReportFiles([
      {
        name: "hapsu-e2e-report.json",
        text: JSON.stringify({
          schema_version: 1,
          verdict: "FAIL",
          ok: false,
          failed_stages: ["cf_init", "cf_teardown"],
          stages: [
            { id: "cf_init", status: "fail" },
            { id: "ingest", status: "pass" },
            { id: "cf_teardown", status: "fail" },
          ],
        }),
      },
    ]);
    const described = describeRun("failure", inspection, [
      {
        name: "e2e",
        conclusion: "failure",
        steps: [{ name: "Run nightly staging E2E", conclusion: "failure" }],
      },
    ]);
    expect(described.disposition).toBe("failure");
    expect(described.stage).toBe("cf_init, cf_teardown");
    expect(described.verdict).toBe("FAIL");
  });

  it("uses a failing stage id when failed_stages is absent", () => {
    const inspection = inspectReportFiles([
      {
        name: "report.json",
        text: JSON.stringify({
          stages: [
            { id: "ingest", status: "fail" },
            { id: "mcp_checks", status: "pass" },
          ],
        }),
      },
    ]);
    expect(inspection.stage).toBe("ingest");
  });

  it("uses the failed job and step names when the report names no stage", () => {
    const jobs = [
      {
        name: "check",
        conclusion: "failure",
        steps: [
          { name: "Install dependencies", conclusion: "success" },
          { name: "Tests", conclusion: "failure" },
          { name: "Skip guard", conclusion: "skipped" },
        ],
      },
    ];
    expect(stageFromJobs(jobs)).toBe("check / Tests");
    const described = describeRun("failure", inspectReportFiles([]), jobs);
    expect(described.stage).toBe("check / Tests");
    const plan = planForInvocation({
      invocation: runInvocation({ workflowName: "CI", conclusion: "failure" }),
      inspection: inspectReportFiles([]),
      jobs,
      openIssues: [],
      closedIssues: [],
    });
    const action = only(plan);
    if (action.type !== "open") return;
    expect(action.body).toContain("`check / Tests`");
    expect(action.body).toContain(RUN);
    expect(action.body).toContain(`\`${SHA}\``);
  });

  it("reads a report tree of json and markdown", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ops-alert-"));
    try {
      mkdirSync(path.join(dir, "nightly-import-verify-report"));
      writeFileSync(
        path.join(dir, "nightly-import-verify-report", "hapsu-import-report.json"),
        `${JSON.stringify({ verdict: "BLOCKED_CREDENTIALS", failed_stages: [] })}\n`,
      );
      writeFileSync(path.join(dir, "note.txt"), "sidecar note BLOCKED_ENV\n");
      const inspection = inspectReportFiles(readReportTree(dir));
      expect([...inspection.blocked].sort()).toEqual(["BLOCKED_CREDENTIALS", "BLOCKED_ENV"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("who is watched", () => {
  it("handles workflow runs on main and the drill on any branch", () => {
    expect(shouldHandle(runInvocation({ workflowName: "CI", headBranch: "main" }))).toBe(true);
    expect(shouldHandle(runInvocation({ workflowName: "CI", headBranch: "feature" }))).toBe(false);
    expect(shouldHandle(runInvocation({ workflowName: "CI", headBranch: "v1.2.3" }))).toBe(false);
    expect(
      shouldHandle(runInvocation({ workflowName: RELEASE_WORKFLOW_NAME, headBranch: "v1.2.3" })),
    ).toBe(true);
    expect(
      shouldHandle(
        runInvocation({ workflowName: RELEASE_WORKFLOW_NAME, headBranch: "v1.2.3-rc.1" }),
      ),
    ).toBe(true);
    expect(
      shouldHandle(runInvocation({ workflowName: RELEASE_WORKFLOW_NAME, headBranch: "feature" })),
    ).toBe(false);
    expect(
      shouldHandle(runInvocation({ workflowName: "Nightly Staging E2E", headBranch: "feature" })),
    ).toBe(false);
    expect(
      shouldHandle({
        event: "workflow_dispatch",
        simulate: "failure",
        workflowName: DRILL_WORKFLOW_NAME,
        conclusion: "failure",
        headBranch: null,
        headSha: SHA,
        runUrl: RUN,
        runId: null,
        runAt: AT,
      }),
    ).toBe(true);
  });

  it("opens for Release on a version tag", () => {
    const plan = planForInvocation({
      invocation: runInvocation({
        workflowName: RELEASE_WORKFLOW_NAME,
        headBranch: "v1.2.3",
        conclusion: "failure",
      }),
      inspection: inspectReportFiles([]),
      jobs: [],
      openIssues: [],
      closedIssues: [],
    });
    const action = only(plan);
    expect(action.type).toBe("open");
    if (action.type !== "open") return;
    expect(action.title).toBe(`CI failure: ${RELEASE_WORKFLOW_NAME}`);
  });

  it("does not open or close for CI on a pull-request branch", () => {
    const plan = planForInvocation({
      invocation: runInvocation({
        workflowName: "CI",
        headBranch: "feature",
        conclusion: "failure",
      }),
      inspection: inspectReportFiles([]),
      jobs: [],
      openIssues: [ciIssue(7)],
      closedIssues: [],
    });
    expect(plan.apply).toBe(false);
    expect(plan.actions).toEqual([]);
  });

  it("drills open and close without a real failing run", () => {
    const opened = planForInvocation({
      invocation: drill("failure"),
      inspection: report("PASS"),
      jobs: [],
      openIssues: [],
      closedIssues: [],
    });
    const open = only(opened);
    expect(open.type).toBe("open");
    if (open.type !== "open") return;
    expect(open.title).toBe(`CI failure: ${DRILL_WORKFLOW_NAME}`);
    expect(open.body).toContain("<!-- ops-alert:Ops Alert Drill -->");
    expect(open.body).toContain("`simulate_failure`");
    expect(open.body).toContain(RUN);

    const closed = planForInvocation({
      invocation: drill("success"),
      inspection: report("PASS"),
      jobs: [],
      openIssues: [issue(12, open.title, open.body)],
      closedIssues: [],
    });
    const close = only(closed);
    expect(close.type).toBe("close");
    if (close.type !== "close") return;
    expect(close.number).toBe(12);
    expect(close.comment).toContain("succeeded");
  });

  it("reads the drill and a workflow_run from the environment", () => {
    expect(
      invocationFromEnv({
        OPS_EVENT: "workflow_dispatch",
        OPS_SIMULATE: "success",
        OPS_HEAD_SHA: SHA,
        OPS_RUN_URL: RUN,
      }),
    ).toMatchObject({
      event: "workflow_dispatch",
      simulate: "success",
      workflowName: DRILL_WORKFLOW_NAME,
      runId: null,
    });
    expect(
      invocationFromEnv({
        OPS_EVENT: "workflow_run",
        OPS_WORKFLOW: "CI",
        OPS_CONCLUSION: "failure",
        OPS_HEAD_BRANCH: "main",
        OPS_HEAD_SHA: SHA,
        OPS_RUN_URL: RUN,
        OPS_RUN_ID: "10",
        OPS_RUN_AT: AT,
      }),
    ).toMatchObject({
      event: "workflow_run",
      workflowName: "CI",
      conclusion: "failure",
      headBranch: "main",
      runId: "10",
    });
  });

  it.each([
    [0, "", "ok"],
    [1, "no artifacts found", "none"],
    [1, "no valid artifacts found to download", "none"],
    [1, "authentication required", "error"],
    [
      1,
      "error downloading x: error extracting zip archive: zip: not a valid zip file",
      "unreadable",
    ],
    [1, "error downloading x: error extracting zip archive: no space left on device", "error"],
  ] as const)("artifact download status %s %j -> %s", (status, detail, outcome) => {
    expect(artifactDownloadOutcome(status, detail)).toBe(outcome);
  });
});

function runInvocation(over: {
  readonly workflowName: string;
  readonly conclusion?: string;
  readonly headBranch?: string;
}): Invocation {
  return {
    event: "workflow_run",
    simulate: null,
    workflowName: over.workflowName,
    conclusion: over.conclusion ?? "failure",
    headBranch: over.headBranch ?? "main",
    headSha: SHA,
    runUrl: RUN,
    runId: "10",
    runAt: AT,
  };
}

function drill(simulate: "failure" | "success"): Invocation {
  return {
    event: "workflow_dispatch",
    simulate,
    workflowName: DRILL_WORKFLOW_NAME,
    conclusion: simulate,
    headBranch: null,
    headSha: SHA,
    runUrl: RUN,
    runId: null,
    runAt: AT,
  };
}
