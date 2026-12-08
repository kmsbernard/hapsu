import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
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

function issueVerdicts(src: string): string[] {
  const match = src.match(/ISSUE_VERDICTS = \[([^\]]+)\]/);
  expect(match?.[1]).toBeTruthy();
  return [...(match?.[1] ?? "").matchAll(/"([A-Z_]+)"/g)].map((hit) => hit[1] ?? "");
}

describe("workflow fail-closed secrets and drift issues", () => {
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
});
