import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { OPS_ALERT_WORKFLOW_NAME } from "../src/main-health.ts";
import { CI_FAILURE_LABEL, MAIN_BRANCH, RELEASE_WORKFLOW_NAME } from "../src/ops-alert.ts";
import { workflowOverrideHits } from "../src/overrides.ts";
import { repoRoot } from "./repo.ts";

const HARNESS_JSON_SECRETS = [
  "HARNESS_PROJECTS_JSON",
  "HARNESS_APPROVALS_JSON",
  "HARNESS_SEED_LEDGER_JSON",
] as const;

interface WorkflowStep {
  readonly id?: string;
  readonly run?: string;
  readonly env?: Readonly<Record<string, unknown>>;
  readonly uses?: string;
  readonly with?: { readonly script?: string };
}

function workflow(name: string): { steps: WorkflowStep[]; raw: string } {
  const raw = readFileSync(path.join(repoRoot, ".github/workflows", name), "utf8");
  const doc = parse(raw) as { jobs: Record<string, { steps: WorkflowStep[] }> };
  const job = Object.values(doc.jobs)[0];
  if (!job) throw new Error(`${name} has no job`);
  return { steps: job.steps, raw };
}

function elseBranch(script: string): string {
  const idx = script.search(/\n\s*else\b/);
  expect(idx).toBeGreaterThan(0);
  return script.slice(idx);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} is not a list of strings`);
  }
  return value.map((item) => item as string);
}

function issueVerdicts(src: string): string[] {
  const match = src.match(/ISSUE_VERDICTS = \[([^\]]+)\]/);
  expect(match?.[1]).toBeTruthy();
  return [...(match?.[1] ?? "").matchAll(/"([A-Z_]+)"/g)].map((hit) => hit[1] ?? "");
}

describe("workflow fail-closed secrets and drift issues", () => {
  it("checks changed issue rows in CI and all rows on the scheduled default-branch run", () => {
    for (const [name, command] of [
      ["ci.yml", "pnpm harness issues snapshot --check --changed"],
      ["issue-snapshot.yml", "pnpm harness issues snapshot --check"],
    ]) {
      const { steps, raw } = workflow(name ?? "");
      const doc = parse(raw);
      expect(doc.permissions).toEqual({ contents: "read", issues: "read" });
      const check = steps.find((step) => step.run === command);
      expect(check?.env?.GITHUB_TOKEN).toBe(`\${{ github.token }}`);
      expect(check).not.toHaveProperty("continue-on-error");
      if (name === "issue-snapshot.yml") {
        expect(doc.on.schedule.length).toBeGreaterThan(0);
        expect(steps.find((step) => step.uses === "actions/checkout@v4")?.with).toEqual({
          ref: "main",
        });
      }
    }
  });
  it("fails Check D and nightly E2E when secrets are empty", () => {
    for (const name of ["import-verify.yml", "nightly-e2e.yml"]) {
      const creds = workflow(name).steps.find((step) => step.id === "creds");
      expect(creds?.run, name).toBeTruthy();
      const branch = elseBranch(creds?.run ?? "");
      expect(branch, name).toMatch(/\bexit 1\b/);
      expect(branch, name).not.toMatch(/\bexit 0\b/);
      expect(branch, name).not.toMatch(/Skipping/);
      expect(branch.toLowerCase(), name).toContain("empty");
    }
  });

  it("runs seed-age before Check D and requires the ledger secret", () => {
    const { steps } = workflow("import-verify.yml");
    const creds = steps.find((step) => step.id === "creds");
    expect(creds?.env).toHaveProperty("HARNESS_SEED_LEDGER_JSON");
    expect(creds?.run).toContain('"$HARNESS_SEED_LEDGER_JSON"');
    const age = steps.findIndex((step) => (step.run ?? "").includes("pnpm harness seed-age"));
    const checkD = steps.findIndex((step) => (step.run ?? "").includes("e2e/src/run.ts"));
    const observe = steps.findIndex((step) => (step.run ?? "").includes("seed-age observe"));
    expect(age).toBeGreaterThanOrEqual(0);
    expect(checkD).toBeGreaterThan(age);
    expect(observe).toBeGreaterThan(checkD);
    expect(workflow("import-verify.yml").raw).toContain("name: seed-age-observations");
    expect(workflow("import-verify.yml").raw).not.toContain("contents: write");
  });

  it("reads harness JSON only from secrets", () => {
    const workflowDir = path.join(repoRoot, ".github/workflows");
    for (const name of readdirSync(workflowDir)) {
      const text = readFileSync(path.join(workflowDir, name), "utf8");
      expect(text, name).not.toMatch(/vars\.HARNESS_/);
    }
    const verify = readFileSync(path.join(workflowDir, "import-verify.yml"), "utf8");
    for (const secret of HARNESS_JSON_SECRETS) {
      expect(verify).toContain(`secrets.${secret}`);
      expect(verify).not.toContain(`vars.${secret}`);
    }
  });

  it("opens the sdk-drift issue on UPDATE_AVAILABLE while the schedule stays version-only", () => {
    const driftWorkflow = workflow("harness-drift.yml");
    const run = driftWorkflow.steps.find((step) => step.id === "drift");
    expect(run?.run).toContain("--check-versions-only");
    expect(run?.run).toContain('github.event_name }}" = "schedule"');
    const script = driftWorkflow.steps.find((step) =>
      step.uses?.startsWith("actions/github-script"),
    )?.with?.script;
    expect(script).toBeTruthy();
    const driftTs = readFileSync(path.join(repoRoot, "harness/core/drift.ts"), "utf8");
    expect(issueVerdicts(script ?? "")).toEqual(issueVerdicts(driftTs));
    expect(issueVerdicts(driftTs)).toEqual(["UPDATE_AVAILABLE", "NEEDS_REVIEW", "BROKEN"]);
    expect(script).toContain("report.needsIssue");
    expect(script).toContain("ISSUE_VERDICTS.includes");
  });

  it.each([
    ['HARNESS_SKIP_GOLDEN: "1"', ["HARNESS_SKIP_GOLDEN"]],
    ["HARNESS_FILTER_PROTOCOL: segment", ["HARNESS_FILTER_*"]],
    ["HARNESS_FILTER_SENDER: web", ["HARNESS_FILTER_*"]],
    ["HARNESS_FILTER_FIXTURE: journey", ["HARNESS_FILTER_*"]],
    ['QUALITY_PERSONS: "120"', ["QUALITY_*"]],
    ['QUALITY_SEED: "1"', ["QUALITY_*"]],
    ["QUALITY_PROTOCOL: segment", ["QUALITY_*"]],
    ["QUALITY_OUT_DIR: /tmp/out", ["QUALITY_*"]],
    ["HARNESS_SKIP_GOLDEN=1\nQUALITY_SEED=1", ["HARNESS_SKIP_GOLDEN", "QUALITY_*"]],
    ["pnpm harness quality --persons 120", []],
    ['HAPSU_NO_STORED_AUTH: "1"', []],
    ['HARNESS_FILTER: "1"', []],
  ])("override text %j -> %j", (text, expected) => {
    expect(workflowOverrideHits(text)).toEqual(expected);
  });

  it("does not set skip, filter, or quality overrides in any workflow", () => {
    const workflowDir = path.join(repoRoot, ".github/workflows");
    for (const name of readdirSync(workflowDir)) {
      const text = readFileSync(path.join(workflowDir, name), "utf8");
      expect(workflowOverrideHits(text), name).toEqual([]);
    }
  });

  it("installs uv before the tests and then runs the skip guard", () => {
    const steps = workflow("ci.yml").steps;
    const uv = steps.findIndex((step) => step.uses?.startsWith("astral-sh/setup-uv"));
    const sync = steps.findIndex(
      (step) => typeof step.run === "string" && step.run.includes("uv sync"),
    );
    const tests = steps.findIndex(
      (step) => typeof step.run === "string" && step.run.includes("pnpm test"),
    );
    const guard = steps.findIndex(
      (step) => typeof step.run === "string" && step.run.includes("skip-guard.ts"),
    );
    expect(uv).toBeGreaterThanOrEqual(0);
    expect(sync).toBeGreaterThan(uv);
    expect(tests).toBeGreaterThan(sync);
    expect(guard).toBeGreaterThan(tests);
    const testStep = steps[tests];
    expect(testStep?.run).toContain("pipefail");
    expect(String(testStep?.env?.HAPSU_VITEST_REPORT_DIR)).toContain(".vitest-reports");
    expect(steps[guard]?.run).toContain("--reports");
    expect(steps[guard]?.run).toContain("--log");
  });

  it("watches every scheduled workflow plus CI, main-health, and Release", () => {
    const workflowDir = path.join(repoRoot, ".github/workflows");
    const files = readdirSync(workflowDir).filter(
      (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
    );
    const expected = new Set<string>();
    for (const file of files) {
      const doc = asRecord(parse(readFileSync(path.join(workflowDir, file), "utf8")), file);
      const name = doc.name;
      if (typeof name !== "string" || name.length === 0) throw new Error(`${file} has no name`);
      const on = asRecord(doc.on, `${file} on`);
      if (on.schedule != null) expected.add(name);
      if (file === "ci.yml" || file === "main-health.yml" || file === "release.yml") {
        expected.add(name);
      }
    }

    const opsPath = path.join(workflowDir, "ops-alert.yml");
    const opsRaw = readFileSync(opsPath, "utf8");
    const ops = asRecord(parse(opsRaw), "ops-alert.yml");
    const on = asRecord(ops.on, "ops-alert on");
    const trigger = asRecord(on.workflow_run, "ops-alert workflow_run");
    const listed = stringList(trigger.workflows, "ops-alert workflows");
    // A new scheduled workflow that is not listed here fails this comparison.
    expect([...listed].sort()).toEqual([...expected].sort());
    expect(listed).toContain("Main Health");
    expect(listed).toContain(RELEASE_WORKFLOW_NAME);
    expect(listed).not.toContain(OPS_ALERT_WORKFLOW_NAME);
    expect(stringList(trigger.types, "ops-alert types")).toEqual(["completed"]);
    expect(stringList(trigger.branches, "ops-alert branches")).toEqual([MAIN_BRANCH, "v*.*.*"]);
    expect(MAIN_BRANCH).toBe("main");
    expect(RELEASE_WORKFLOW_NAME).toBe("Release (M3 Draft)");

    expect(CI_FAILURE_LABEL).toBe("ci-failure");
    expect(opsRaw).toContain(CI_FAILURE_LABEL);
    expect(readFileSync(path.join(repoRoot, "packages/checks/src/ops-alert.ts"), "utf8")).toContain(
      'export const CI_FAILURE_LABEL = "ci-failure"',
    );

    const dispatch = asRecord(on.workflow_dispatch, "ops-alert workflow_dispatch");
    const inputs = asRecord(dispatch.inputs, "ops-alert inputs");
    const simulate = asRecord(inputs.simulate_failure, "simulate_failure");
    expect(stringList(simulate.options, "simulate_failure options")).toEqual([
      "failure",
      "success",
    ]);
    expect(simulate.required).toBe(true);

    expect(ops.permissions).toEqual({ issues: "write", actions: "read", contents: "read" });
    expect(opsRaw).not.toMatch(/secrets\./);
    expect(opsRaw).toContain("github.token");
    expect(opsRaw).not.toMatch(/CF_API_TOKEN|CF_ACCOUNT_ID|HARNESS_/);
    expect(opsRaw).toContain("packages/checks/src/ops-alert.ts");
    expect(opsRaw).not.toMatch(/ref:\s*\$\{\{\s*github\.event\.workflow_run\.head_sha/);
    const runs = [...opsRaw.matchAll(/^\s*run:.*$/gm)].map((match) => match[0] ?? "");
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) expect(run).not.toContain("${{");
    const uses = [...opsRaw.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1] ?? "");
    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) expect(use).toMatch(/@[0-9a-f]{40}$/);
  });

  it("does not cancel an in-progress CI run for a push, and keeps the check job name", () => {
    const raw = readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
    const doc = asRecord(parse(raw), "ci.yml");
    expect(doc.name).toBe("CI");
    const jobs = asRecord(doc.jobs, "ci jobs");
    const check = asRecord(jobs.check, "check job");
    expect(check.name ?? "check").toBe("check");
    const concurrency = asRecord(doc.concurrency, "ci concurrency");
    // GitHub Actions expressions, not template placeholders.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow expression
    expect(concurrency["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
    expect(concurrency.group).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow expression
      "${{ github.workflow }}-${{ (github.event_name == 'pull_request' && github.ref) || github.sha }}",
    );
    expect(raw).not.toMatch(/cancel-in-progress:\s*true\b/);
    expect(String(concurrency.group)).toContain("github.sha");
  });

  it("runs main-health on a main push, after CI, and daily, and watches Ops Alert", () => {
    const raw = readFileSync(path.join(repoRoot, ".github/workflows/main-health.yml"), "utf8");
    const doc = asRecord(parse(raw), "main-health.yml");
    expect(doc.name).toBe("Main Health");
    const on = asRecord(doc.on, "main-health on");
    const push = asRecord(on.push, "main-health push");
    expect(stringList(push.branches, "main-health push branches")).toEqual(["main"]);
    const follow = asRecord(on.workflow_run, "main-health workflow_run");
    expect(stringList(follow.workflows, "main-health workflows")).toEqual(["CI"]);
    expect(stringList(follow.types, "main-health types")).toEqual(["completed"]);
    expect(stringList(follow.branches, "main-health branches")).toEqual(["main"]);
    if (!Array.isArray(on.schedule) || on.schedule.length === 0) {
      throw new Error("main-health schedule is empty");
    }
    const cron = asRecord(on.schedule[0], "main-health cron");
    expect(cron.cron).toBe("17 6 * * *");
    expect(doc.permissions).toEqual({ contents: "read", checks: "read", actions: "read" });

    const jobs = asRecord(doc.jobs, "main-health jobs");
    const commits = asRecord(jobs.commits, "commits job");
    expect(commits.permissions).toBeUndefined();
    expect(raw).toContain("packages/checks/src/main-health.ts commits");
    const watch = asRecord(jobs["watch-ops-alert"], "watch-ops-alert job");
    expect(watch.permissions).toEqual({
      contents: "read",
      actions: "read",
      issues: "write",
    });
    expect(raw).toContain("packages/checks/src/main-health.ts ops-alert");
    const uses = [...raw.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1] ?? "");
    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) expect(use).toMatch(/@[0-9a-f]{40}$/);
    expect(raw).not.toMatch(/CF_API_TOKEN|CF_ACCOUNT_ID/);
  });

  it("sets HAPSU_NO_STORED_AUTH=1 on every nightly step that runs hapsu or e2e", () => {
    const steps = workflow("nightly-e2e.yml").steps;
    const runners = steps.filter(
      (step) => typeof step.run === "string" && /\bhapsu\.js\b|e2e\/src\/run\.ts/.test(step.run),
    );
    expect(runners.length).toBeGreaterThan(0);
    for (const step of runners) {
      expect(String(step.env?.HAPSU_NO_STORED_AUTH)).toBe("1");
    }
  });

  it("runs merge-gate from the base checkout, read-only", () => {
    const raw = readFileSync(path.join(repoRoot, ".github/workflows/merge-gate.yml"), "utf8");
    const doc = asRecord(parse(raw), "merge-gate.yml");
    expect(doc.name).toBe("Merge Gate");
    const on = asRecord(doc.on, "merge-gate on");
    // pull_request and pull_request_review load the workflow from the merge
    // branch, so a head could replace this file. pull_request_target loads it
    // from the default branch.
    expect(Object.keys(on).sort()).toEqual(["pull_request_target"]);
    const pull = asRecord(on.pull_request_target, "merge-gate pull_request_target");
    expect(stringList(pull.types, "merge-gate pull_request_target types")).toEqual([
      "opened",
      "synchronize",
      "edited",
      "reopened",
      "labeled",
      "unlabeled",
    ]);
    expect(doc.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    expect(raw).not.toMatch(/:\s*write\b/);
    expect(raw).not.toMatch(/secrets\./);
    expect(raw).toContain("github.token");
    expect(raw).toContain("GITHUB_TOKEN");
    expect(raw).not.toMatch(/CF_API_TOKEN|CF_ACCOUNT_ID|HARNESS_/);
    expect(raw).not.toContain("head.sha");
    expect(raw).not.toContain("head.ref");
    expect(raw).not.toMatch(/refs\/pull/);
    expect(raw).not.toMatch(/\b(pnpm|npm|yarn|npx|bun)\b/);

    const jobs = asRecord(doc.jobs, "merge-gate jobs");
    const job = asRecord(jobs["merge-gate"], "merge-gate job");
    expect(job.name).toBe("merge-gate");
    expect(job.permissions).toBeUndefined();
    if (!Array.isArray(job.steps)) throw new Error("merge-gate steps are not a list");
    const steps = job.steps.map((step, index) => asRecord(step, `steps[${String(index)}]`));
    const checkouts = steps.filter(
      (step) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@"),
    );
    expect(checkouts).toHaveLength(1);
    const checkout = checkouts[0];
    if (checkout === undefined) throw new Error("missing checkout");
    const checkoutWith = asRecord(checkout.with, "checkout with");
    const baseSha = "$" + "{{ github.event.pull_request.base.sha }}";
    expect(checkoutWith.ref).toBe(baseSha);
    expect(checkoutWith["fetch-depth"]).toBe(1);
    expect(checkoutWith["persist-credentials"]).toBe(false);

    const setup = steps.find(
      (step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@"),
    );
    const setupWith = asRecord(setup?.with, "setup-node with");
    expect(setupWith["node-version-file"]).toBe(".nvmrc");

    const runs = steps
      .map((step) => step.run)
      .filter((run): run is string => typeof run === "string");
    expect(runs).toEqual(["node --experimental-strip-types packages/checks/src/merge-gate.ts"]);
    for (const run of runs) expect(run).not.toContain("${{");
    const gate = steps.find((step) => step.run === runs[0]);
    const env = asRecord(gate?.env, "merge-gate env");
    expect(Object.keys(env).sort()).toEqual([
      "GITHUB_API_URL",
      "GITHUB_EVENT_PATH",
      "GITHUB_REPOSITORY",
      "GITHUB_TOKEN",
      "HAPSU_BASE_SHA",
    ]);
    expect(env.HAPSU_BASE_SHA).toBe(baseSha);

    const uses = [...raw.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1] ?? "");
    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) expect(use).toMatch(/@[0-9a-f]{40}$/);
  });

  it("reads the G2 work plan from the pull request base SHA", () => {
    const { steps, raw } = workflow("merge-gate.yml");
    const step = steps.find((item) => (item.run ?? "").includes("merge-gate.ts"));
    expect(step).toBeTruthy();
    const baseExpr = "$" + "{{ github.event.pull_request.base.sha }}";
    expect(step?.env?.HAPSU_BASE_SHA).toBe(baseExpr);
    expect(step?.run ?? "").not.toContain("$" + "{{");
    expect(step?.run ?? "").not.toContain("git show");
    expect(raw).toContain("docs/gates.json");
    expect(raw).not.toMatch(/git show[^\n]*\$\{\{/);

    const script = readFileSync(path.join(repoRoot, "packages/checks/src/merge-gate.ts"), "utf8");
    expect(script).toContain("HAPSU_BASE_SHA");
    expect(script).toContain("fullBaseSha");
    expect(script).toContain("/contents/$" + "{GATES_REL}?ref=");
    expect(script).toContain("maintainerApprovalFromBase");
    expect(script).not.toMatch(/readFileSync\(path\.join\(root, GATES_REL\)/);
  });
});
