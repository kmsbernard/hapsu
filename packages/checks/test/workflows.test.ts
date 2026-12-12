import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { OPS_ALERT_WORKFLOW_NAME } from "../src/main-health.ts";
import {
  CI_FAILURE_LABEL,
  MAIN_BRANCH,
  RELEASE_WORKFLOW_NAME,
  REPORT_ARTIFACTS,
} from "../src/ops-alert.ts";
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
  it("audits live GitHub issue staleness fail-closed in CI, matches release caller permissions, and reconciles queue safely", () => {
    const ci = workflow("ci.yml");
    const ciDoc = parse(ci.raw);
    expect(ciDoc.permissions).toEqual({
      contents: "read",
      issues: "read",
      "pull-requests": "read",
    });
    expect(ciDoc.on.pull_request.types).toContain("edited");
    const audit = ci.steps.find(
      (step) => step.run === "node --experimental-strip-types packages/checks/src/issue-audit.ts",
    );
    expect(audit?.env?.GITHUB_TOKEN).toBe(`\${{ github.token }}`);
    expect(String(audit?.env?.GITHUB_PR_NUMBER ?? "")).toContain("pull_request.number");
    expect(audit).not.toHaveProperty("continue-on-error");

    // Reusable workflow caller in release.yml must grant every permission ci.yml requires
    const releaseRaw = readFileSync(path.join(repoRoot, ".github/workflows/release.yml"), "utf8");
    const releaseDoc = parse(releaseRaw);
    expect(releaseDoc.jobs.ci.uses).toBe("./.github/workflows/ci.yml");
    for (const [perm, level] of Object.entries(ciDoc.permissions as Record<string, string>)) {
      expect(releaseDoc.jobs.ci.permissions?.[perm], `release.jobs.ci.${perm}`).toBe(level);
    }

    // The CLI is the scoped package `@hapsu/cli`: npm publishes scoped packages as restricted
    // unless access is public, and pnpm packs it as `hapsu-cli-<version>.tgz`.
    const releaseRun = (job: string) =>
      (releaseDoc.jobs[job].steps as { run?: string }[]).map((step) => step.run ?? "").join("\n");
    expect(releaseRun("package")).toContain("pnpm --filter @hapsu/cli pack ");
    expect(releaseRun("package")).toContain("/hapsu-cli-${EXPECTED_VERSION}.tgz");
    expect(releaseRun("publish")).toContain(
      'npm publish "$TARBALL" --access public --provenance --tag "$DIST_TAG"',
    );
    expect(releaseRun("github-release")).toContain("npx @hapsu/cli@${VERSION} init");

    // npm dist-tags (#256, runbook §2.4): the decision comes from the registry in `prepare`
    // (dry-run included), never from a switch or fixture data, and `latest` moves in the
    // `release`-gated publish job with the same OIDC credential and no secret.
    const distTagScript =
      "node --experimental-strip-types packages/checks/src/release-dist-tags.ts";
    const prepareTags = (releaseDoc.jobs.prepare.steps as WorkflowStep[]).find(
      (s) => s.id === "tags",
    );
    expect(prepareTags?.run).toBe(`${distTagScript} --version "$VERSION"`);
    expect(prepareTags).not.toHaveProperty("if");
    expect(releaseDoc.jobs.prepare.outputs.npm_dist_tag).toBe(
      `\${{ steps.tags.outputs.npm_dist_tag }}`,
    );
    expect(releaseDoc.jobs.prepare.outputs.move_latest).toBe(
      `\${{ steps.tags.outputs.move_latest }}`,
    );
    expect(releaseRaw).not.toContain("--registry-json");
    expect(releaseRaw).not.toMatch(/inputs\.|vars\.[A-Z_]*(LATEST|DIST_TAG)/);
    const publishJob = releaseDoc.jobs.publish;
    expect(publishJob.environment).toEqual({ name: "release" });
    expect(publishJob.permissions).toEqual({ contents: "read", "id-token": "write" });
    const publishSteps = publishJob.steps as (WorkflowStep & { if?: string; name?: string })[];
    const publishIdx = publishSteps.findIndex((s) => s.run?.includes("npm publish "));
    const latestIdx = publishSteps.findIndex((s) => s.id === "latest");
    expect(latestIdx).toBeGreaterThan(publishIdx);
    const latest = publishSteps[latestIdx];
    expect(latest?.if).toBe("needs.prepare.outputs.move_latest == 'true'");
    expect(latest?.run).toContain(`${distTagScript} --version "$VERSION"`);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell variable in the workflow
    expect(latest?.run).toContain('npm dist-tag add "@hapsu/cli@${VERSION}" latest');
    expect(JSON.stringify(latest)).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/);
    expect(releaseRaw.match(/npm dist-tag (add|rm) "/g)).toHaveLength(1);
    expect(publishSteps.find((s) => s.id === "dist-tags")?.env?.LATEST_OUTCOME).toBe(
      `\${{ steps.latest.outcome }}`,
    );
    const ghRelease = releaseRun("github-release");
    expect(ghRelease).toContain("npm dist-tags moved to");
    expect(ghRelease).toMatch(/if \[ "\$LATEST_STATUS" = "failed" \]; then[\s\S]*exit 1/);

    // `pnpm --filter <name>` exits 0 when no package matches, so a stale name skips the build.
    for (const file of ["nightly-e2e.yml", "import-verify.yml"]) {
      expect(workflow(file).raw, file).toContain("pnpm --filter @hapsu/cli build");
    }

    const unblock = workflow("issue-unblock.yml");
    const unblockDoc = parse(unblock.raw);
    expect(unblockDoc.permissions).toEqual({ contents: "read", issues: "write" });
    expect(unblockDoc.on.issues.types).toEqual(["closed", "reopened"]);
    expect(unblockDoc.on.schedule.length).toBeGreaterThan(0);
    expect(unblock.raw).toContain("packages/checks/src/issue-unblock.ts");
    const runs = [...unblock.raw.matchAll(/^\s*run:.*$/gm)].map((match) => match[0] ?? "");
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) expect(run).not.toContain("${{");
    const uses = [...unblock.raw.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1] ?? "");
    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) expect(use).toMatch(/@[0-9a-f]{40}$/);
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
    // One observation log per service; PostHog keeps the original artifact name.
    const raw = workflow("import-verify.yml").raw;
    expect(raw).toContain(
      "SEED_OBS_ARTIFACT: \u0024{{ (inputs.service || 'posthog') == 'posthog' && 'seed-age-observations' || format('seed-age-observations-{0}', inputs.service) }}",
    );
    expect(raw).toContain("name: \u0024{{ env.SEED_OBS_ARTIFACT }}");
    expect(raw).toContain('--name "$SEED_OBS_ARTIFACT"');
    expect(raw).not.toContain("--name seed-age-observations");
    expect(steps[observe]?.run).toContain('--service "$IMPORT_SERVICE"');
    expect(steps[observe]?.env).toHaveProperty("IMPORT_SERVICE");
    expect(workflow("import-verify.yml").raw).not.toContain("contents: write");
  });

  it("runs Mixpanel Check D only on dispatch, from its own secrets, and keeps the PostHog nightly", () => {
    const { steps, raw } = workflow("import-verify.yml");
    const doc = parse(raw) as {
      on: Record<string, unknown> & { workflow_dispatch?: { inputs?: Record<string, unknown> } };
    };
    // No pull_request or push trigger: a PR can never start a live Check D.
    expect(Object.keys(doc.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect((doc.on.workflow_dispatch?.inputs?.service as { default?: string })?.default).toBe(
      "posthog",
    );
    expect(raw).toContain("inputs.service || 'posthog'");

    const creds = steps.find((step) => step.id === "creds");
    for (const secret of [
      "HAPSU_HARNESS_POSTHOG_SEEDED_API_KEY",
      "HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_USER",
      "HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_SECRET",
      "HARNESS_SEED_LEDGER_MIXPANEL_JSON",
    ]) {
      expect(creds?.env?.[secret]).toBe(`\${{ secrets.${secret} }}`);
      expect(creds?.run).toContain(`"$${secret}"`);
    }
    // An unknown service fails instead of falling through to a green skip.
    expect(creds?.run).toMatch(
      /\*\)\s*\n\s*echo "::error::[^\n]*unknown service[^\n]*"\s*\n\s*exit 1/,
    );

    const prepare = steps.find((step) => (step.run ?? "").includes("credentials.env"));
    expect(prepare?.run).toContain('"$STATE_DIR/ledger/seed-mixpanel.json"');
    expect(prepare?.run).toContain("HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_SECRET=%s");
    // The seeded project token (a write credential) never reaches Check D.
    expect(raw).not.toContain("HAPSU_HARNESS_MIXPANEL_SEEDED_TOKEN");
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

  it("opens the sdk-drift issue on UPDATE_AVAILABLE and NATIVE_UPDATE_DUE while the schedule stays version-only", () => {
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
    expect(issueVerdicts(driftTs)).toEqual([
      "UPDATE_AVAILABLE",
      "NATIVE_UPDATE_DUE",
      "NEEDS_REVIEW",
      "BROKEN",
    ]);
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
    expect(RELEASE_WORKFLOW_NAME).toBe("Release");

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

  it("classifies every uploaded artifact as an ops-alert report or not", () => {
    // ops-alert never downloads these, so a BLOCKED_* verdict inside one would go unseen.
    const notReports = [
      "hapsu-jobs-stage-bundle",
      "hapsu-npm-tarball",
      // seed-age-observations (posthog) or seed-age-observations-<service>
      "\u0024{{ env.SEED_OBS_ARTIFACT }}",
    ];
    const workflowDir = path.join(repoRoot, ".github/workflows");
    const uploaded = new Set<string>();
    for (const file of readdirSync(workflowDir)) {
      const doc = parse(readFileSync(path.join(workflowDir, file), "utf8")) as {
        jobs: Record<string, { steps?: { uses?: string; with?: { name?: string } }[] }>;
      };
      for (const step of Object.values(doc.jobs).flatMap((job) => job.steps ?? [])) {
        if (!step.uses?.startsWith("actions/upload-artifact@")) continue;
        uploaded.add(step.with?.name ?? `${file}: unnamed`);
      }
    }
    expect([...uploaded].sort()).toEqual([...REPORT_ARTIFACTS, ...notReports].sort());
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
});
