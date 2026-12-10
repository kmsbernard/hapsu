// spec: 6.7.requirements
import { introspectWorkflowInstance } from "cloudflare:test";
import { env, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { CLI_PATH, NODE_PATH, STAGE_SCRIPT_PATH } from "../src/container.ts";
import {
  type ImportParams,
  importFinalizeCommand,
  importLoadCommand,
  importPlanCommand,
  importReleaseCommand,
  MAX_EXPORT_RESTARTS_PER_BATCH,
  MAX_LEASE_BUSY_RETRIES,
  MAX_POLLS_PER_BATCH,
  parseImportPlan,
  parsePreparedBatches,
  parseStageReport,
  stageAdvanceWatermarkCommand,
  stageBatchCommand,
  stageCleanupRunCommand,
  stageExportStartCommand,
  stageExportStatusCommand,
  stagePrepareRunCommand,
  stageRefreshLockCommand,
  stageVerifyCommand,
  validateImportParams,
} from "../src/import-workflow.ts";
import { DEFAULT_JOB_STEP_POLICY, type JobRunner, runJobStep } from "../src/run-job.ts";
import { attachFake, FakeContainer, POSTHOG_KEY } from "./helpers.ts";

function jsonLine(fields: Record<string, unknown>): string {
  return `${JSON.stringify(fields)}\n`;
}

function impReport(fields: Record<string, unknown>): string {
  return jsonLine({ job: "import", ...fields });
}

const BASE_PARAMS: ImportParams = {
  runId: "run-2026-06-20",
  posthogHost: "https://us.posthog.com",
  posthogProjectId: "12345",
  projectId: "default",
  now: "2026-06-20T12:00:00Z",
};

type IntrospectedInstance = Awaited<ReturnType<typeof introspectWorkflowInstance>>;
const activeInstances: IntrospectedInstance[] = [];

let logs: MockInstance<typeof console.log>;
beforeEach(() => {
  logs = vi.spyOn(console, "log");
});
afterEach(async () => {
  try {
    await Promise.allSettled(activeInstances.splice(0).map((instance) => instance.dispose()));
  } finally {
    logs.mockRestore();
  }
});
const logged = () => logs.mock.calls.map((call) => call.join(" ")).join("\n");

async function startImport(id: string, fake: FakeContainer, params: ImportParams) {
  await attachFake(id, fake, env.IMPORT_CONTAINER);
  const instance = await introspectWorkflowInstance(env.IMPORT_WORKFLOW, id);
  activeInstances.push(instance);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
    await m.disableSleeps();
  });
  await env.IMPORT_WORKFLOW.create({ id, params });
  return instance;
}

/** Compact label for each container exec in `fake.jobs`. */
function cmdLabel(cmd: string[]): string {
  if (cmd[0] === NODE_PATH && cmd[1] === STAGE_SCRIPT_PATH) {
    return `node:${cmd[2]}`;
  }
  if (cmd[0] === CLI_PATH) {
    return `py:${cmd[1]}:${cmd[2]}`;
  }
  return cmd.join(" ");
}

function singleBatchPrep(fromDay = "2026-06-10", toDay = "2026-06-10", dayCount = 1) {
  return {
    exitCode: 0,
    stdout: jsonLine({
      ok: true,
      job: "prepare-run",
      status: "ready",
      from_day: fromDay,
      to_day: toDay,
      watermark: null,
      batches: [
        {
          index: 1,
          batch_run_id: "run-2026-06-20-b001",
          from_day: fromDay,
          to_day: toDay,
          day_count: dayCount,
        },
      ],
    }),
  };
}

describe("ImportWorkflow param validation, parsers & command builders", () => {
  it("validates params, normalizes now to UTC ISO, applies defaults, and rejects invalid/secret keys", () => {
    const ts = new Date("2026-06-20T12:00:00Z");
    const ok = validateImportParams(
      {
        runId: "run_2026.1",
        posthogHost: "https://eu.posthog.com/",
        posthogProjectId: "99",
        projectId: "my-app",
        privacy: { collectIp: true, collectUserAgent: false, stripUrlQuery: true },
        fromDay: "2026-06-01",
        toDay: "2026-06-15",
        batchDays: 7,
        exportLookbackDays: 2,
        retentionDays: 90,
        now: "2026-06-20",
      },
      ts,
    );
    expect(ok).toEqual({
      action: "import",
      runId: "run_2026.1",
      posthogHost: "https://eu.posthog.com",
      posthogProjectId: "99",
      projectId: "my-app",
      privacy: { collectIp: true, collectUserAgent: false, stripUrlQuery: true },
      fromDay: "2026-06-01",
      toDay: "2026-06-15",
      batchDays: 7,
      exportLookbackDays: 2,
      noWatermark: false,
      retentionDays: 90,
      now: "2026-06-20T00:00:00.000Z",
    });

    const prepCmd = stagePrepareRunCommand(ok, "wf-1");
    expect(prepCmd.runner).toBe("node-stage");
    expect(prepCmd.job).toBe("prepare-run");
    expect(prepCmd.args).toContain("--collect-ip");
    expect(prepCmd.args).toContain("--no-user-agent");
    expect(prepCmd.args).toContain("--strip-query-string");
    expect(prepCmd.args).toContain("--batch-days");
    expect(prepCmd.args).toContain("7");

    expect(stageRefreshLockCommand("wf-1")).toEqual({
      runner: "node-stage",
      job: "refresh-lock",
      args: ["--owner", "wf-1"],
    });
    expect(stageCleanupRunCommand("run_2026.1", "wf-1")).toEqual({
      runner: "node-stage",
      job: "cleanup-run",
      args: ["--run-id", "run_2026.1", "--owner", "wf-1"],
    });
    expect(stageCleanupRunCommand("run_2026.1", "wf-1", { lockOnly: true })).toEqual({
      runner: "node-stage",
      job: "cleanup-run",
      args: ["--run-id", "run_2026.1", "--owner", "wf-1", "--lock-only"],
    });
    expect(stageExportStartCommand(ok, { fromDay: "2026-06-01", toDay: "2026-06-07" }).runner).toBe(
      "node-stage",
    );
    expect(stageExportStatusCommand(ok, ["e1", "e2"], "wf-1").args).toContain("e1,e2");
    expect(
      stageBatchCommand(
        ok,
        { batchRunId: "run_2026.1-b001", fromDay: "2026-06-01", toDay: "2026-06-07" },
        ["e1"],
        "wf-1",
      ).args,
    ).toContain("--strip-query-string");
    expect(stageAdvanceWatermarkCommand(ok, "2026-06-01", "2026-06-07", "wf-1").args).toContain(
      "2026-06-07",
    );
    expect(stageVerifyCommand({ ...ok, action: "verify" }, "wf-1").job).toBe("verify");
    expect(importPlanCommand("run_2026.1-b001", ok, "wf-1").args).toContain("--keep-lease-on-noop");
    expect(importLoadCommand("run_2026.1-b001", ok, "2026-06-01", "wf-1").job).toBe("import");
    expect(importFinalizeCommand("run_2026.1-b001", "wf-1")).toEqual({
      job: "import",
      args: ["finalize", "--run-id", "run_2026.1-b001", "--owner", "wf-1"],
    });
    expect(importReleaseCommand("wf-1")).toEqual({
      job: "import",
      args: ["release", "--owner", "wf-1"],
    });

    for (const bad of [
      null,
      {},
      { ...BASE_PARAMS, runId: "../escape" },
      { ...BASE_PARAMS, posthogHost: "http://us.posthog.com" },
      { ...BASE_PARAMS, posthogHost: "https://user:pass@us.posthog.com" },
      { ...BASE_PARAMS, posthogProjectId: "bad/id" },
      { ...BASE_PARAMS, projectId: "" },
      { ...BASE_PARAMS, apiKey: "phx_secret" },
      { ...BASE_PARAMS, keepChunks: true },
      { ...BASE_PARAMS, action: "delete" },
      { ...BASE_PARAMS, fromDay: "2026-02-30" },
      { ...BASE_PARAMS, fromDay: "2026-06-15", toDay: "2026-06-10" },
      { ...BASE_PARAMS, batchDays: 31 },
      { ...BASE_PARAMS, batchDays: 0 },
      { ...BASE_PARAMS, exportLookbackDays: 31 },
      { ...BASE_PARAMS, retentionDays: 0 },
      { ...BASE_PARAMS, now: "not-a-date" },
      { ...BASE_PARAMS, privacy: { extra: true } },
      { ...BASE_PARAMS, privacy: { collectIp: "yes" } },
    ]) {
      expect(() => validateImportParams(bad, ts)).toThrow();
    }
  });

  it("strictly validates prepare-run, stage, and plan reports", () => {
    expect(
      parsePreparedBatches({
        ok: true,
        status: "up_to_date",
        watermark: { last_completed_day: "2026-06-17" },
      }),
    ).toEqual({
      status: "up_to_date",
      fromDay: null,
      toDay: null,
      batches: [],
      watermark: { last_completed_day: "2026-06-17" },
    });
    expect(() => parsePreparedBatches({ ok: true, status: "ready", batches: [] })).toThrow();

    expect(
      parseStageReport({
        reportTruncated: false,
        report: {
          ok: true,
          status: "staged",
          chunks: 2,
          total_input_rows: 100,
          accepted_edges: 12,
          has_revenuecat_events: true,
        },
      }),
    ).toEqual({
      status: "staged",
      chunks: 2,
      totalInputRows: 100,
      acceptedEdges: 12,
      hasRevenueCatEvents: true,
    });
    for (const badStage of [
      {
        reportTruncated: true,
        report: { ok: true, status: "staged", chunks: 1, total_input_rows: 1 },
      },
      {
        reportTruncated: false,
        report: { ok: true, status: "unknown", chunks: 1, total_input_rows: 1 },
      },
      {
        reportTruncated: false,
        report: { ok: true, status: "staged", chunks: 0, total_input_rows: 1 },
      },
      {
        reportTruncated: false,
        report: { ok: true, status: "empty", chunks: 1, total_input_rows: 1 },
      },
      { reportTruncated: false, report: { ok: true, status: "staged", total_input_rows: 1 } },
      { reportTruncated: false, report: { ok: true, status: "staged", chunks: 1 } },
      {
        reportTruncated: false,
        report: {
          ok: true,
          status: "staged",
          chunks: 1,
          total_input_rows: 1,
          has_revenuecat_events: "yes",
        },
      },
      {
        reportTruncated: false,
        report: {
          ok: true,
          status: "staged",
          chunks: 1,
          total_input_rows: 1,
          accepted_edges: -1,
        },
      },
    ]) {
      expect(() => parseStageReport(badStage)).toThrow();
    }

    expect(
      parseImportPlan(
        {
          ok: true,
          status: "planned",
          run_id: "r1-b001",
          days: ["2026-06-10", "2026-06-11"],
          pending_chunks: 3,
          skipped_chunks: 1,
        },
        { fromDay: "2026-06-10", toDay: "2026-06-11" },
      ),
    ).toEqual({
      status: "planned",
      runId: "r1-b001",
      days: ["2026-06-10", "2026-06-11"],
      pendingChunks: 3,
      skippedChunks: 1,
    });
    expect(() =>
      parseImportPlan({ ok: true, status: "planned", run_id: "r1", days: ["not-a-day"] }),
    ).toThrow();
    expect(() =>
      parseImportPlan(
        { ok: true, status: "planned", run_id: "r1", days: ["2026-06-09"] },
        { fromDay: "2026-06-10", toDay: "2026-06-11" },
      ),
    ).toThrow(/outside batch range/);
  });

  it("includes [errorCode] tag in NonRetryableError thrown by runJobStep", async () => {
    const fakeRunner: JobRunner = {
      runJob: async () => ({
        exitCode: 1,
        stdout: jsonLine({ ok: false, error: "bad api key", error_code: "posthog_auth" }),
        stderrTail: "",
        durationMs: 5,
        timedOut: false,
        reusedContainer: true,
      }),
      stop: async () => ({ wasRunning: false }),
    };
    const fakeStep = {
      do: async <T>(_name: string, _cfg: unknown, cb: (ctx: { attempt: number }) => Promise<T>) =>
        cb({ attempt: 1 }),
    } as unknown as WorkflowStep;

    const err = await runJobStep(
      fakeStep,
      fakeRunner,
      "export-start b001",
      { runner: "node-stage", job: "export-start", args: [] },
      DEFAULT_JOB_STEP_POLICY,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NonRetryableError);
    expect((err as Error).message).toContain("[posthog_auth]");
    expect((err as Error).message).toContain("bad api key");
  });
});

// Every test here drives real Workflow instances through workerd. Sleeps and retry delays are
// disabled, so each takes well under a second alone, but with the whole workspace suite in parallel
// CI has exceeded Vitest's 5s default twice (runs 48157511664 and 48395378143).
describe("ImportWorkflow remote execution", { timeout: 30_000 }, () => {
  it("runs multi-batch import: leading empty batch, poll backoff, per-day lock heartbeat, exact watermark range, and single skippedChunks count", async () => {
    const fake = new FakeContainer([
      // Step 0: 2 batches (b001 empty, b002 staged with 2 days)
      {
        exitCode: 0,
        stdout: jsonLine({
          ok: true,
          job: "prepare-run",
          status: "ready",
          from_day: "2026-06-10",
          to_day: "2026-06-13",
          watermark: null,
          batches: [
            {
              index: 1,
              batch_run_id: "run-2026-06-20-b001",
              from_day: "2026-06-10",
              to_day: "2026-06-11",
              day_count: 2,
            },
            {
              index: 2,
              batch_run_id: "run-2026-06-20-b002",
              from_day: "2026-06-12",
              to_day: "2026-06-13",
              day_count: 2,
            },
          ],
        }),
      },
      // Batch 1 (leading empty batch): 0 rows -> skips plan/load/finalize AND skips watermark (cumulative rows still 0)
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e1"] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "completed", runs: [] }) },
      {
        exitCode: 0,
        stdout: jsonLine({
          ok: true,
          status: "empty",
          chunks: 0,
          total_input_rows: 0,
          has_revenuecat_events: false,
        }),
      },
      // Batch 2: pending -> completed -> stage -> plan -> load day 0 -> refresh-lock -> load day 1 -> finalize -> watermark
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e2"] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "pending", runs: [] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "completed", runs: [] }) },
      {
        exitCode: 0,
        stdout: jsonLine({
          ok: true,
          status: "staged",
          chunks: 3,
          total_input_rows: 500,
          accepted_edges: 25,
          has_revenuecat_events: true,
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          action: "plan",
          ok: true,
          status: "planned",
          run_id: "run-2026-06-20-b002",
          days: ["2026-06-12", "2026-06-13"],
          pending_chunks: 2,
          skipped_chunks: 1,
        }),
      },
      // Load reports skipped_chunks: 1 on day 1; Workflow must NOT double-count it!
      {
        exitCode: 0,
        stdout: impReport({
          ok: true,
          status: "loaded",
          day: "2026-06-12",
          rows: 200,
          skipped_chunks: 1,
        }),
      },
      { exitCode: 0, stdout: jsonLine({ ok: true, job: "refresh-lock", status: "refreshed" }) },
      {
        exitCode: 0,
        stdout: impReport({
          ok: true,
          status: "loaded",
          day: "2026-06-13",
          rows: 300,
          skipped_chunks: 0,
        }),
      },
      { exitCode: 0, stdout: impReport({ ok: true, status: "finalized", deleted_manifest: true }) },
      {
        exitCode: 0,
        stdout: jsonLine({
          ok: true,
          job: "advance-watermark",
          advanced: true,
          watermark: { last_completed_day: "2026-06-13" },
        }),
      },
      {
        exitCode: 0,
        stdout: jsonLine({ ok: true, status: "cleaned", swept_objects: 0, lock_released: true }),
      },
    ]);

    const instance = await startImport("imp-remote-ok", fake, BASE_PARAMS);
    await expect(instance.waitForStatus("complete")).resolves.not.toThrow();
    expect(await instance.getOutput()).toEqual({
      action: "import",
      status: "loaded",
      runId: BASE_PARAMS.runId,
      fromDay: "2026-06-10",
      toDay: "2026-06-13",
      totalBatches: 2,
      completedBatches: 2,
      daysLoaded: 2,
      rowsLoaded: 500,
      totalInputRows: 500,
      exportedEdges: 25,
      skippedChunks: 1,
      hasRevenueCatEvents: true,
      watermark: { last_completed_day: "2026-06-13" },
    });

    expect(fake.jobs.map((j) => cmdLabel(j.cmd))).toEqual([
      "node:prepare-run",
      "node:export-start",
      "node:export-status",
      "node:stage",
      "node:export-start",
      "node:export-status",
      "node:export-status",
      "node:stage",
      "py:import:plan",
      "py:import:load",
      "node:refresh-lock",
      "py:import:load",
      "py:import:finalize",
      "node:advance-watermark",
      "node:cleanup-run",
    ]);

    // Verify watermark covered-from spans from batch 1's start (2026-06-10) through batch 2's end (2026-06-13)!
    const wmJob = fake.jobs.find((j) => cmdLabel(j.cmd) === "node:advance-watermark");
    expect(wmJob?.cmd).toContain("--covered-from");
    expect(wmJob?.cmd[wmJob.cmd.indexOf("--covered-from") + 1]).toBe("2026-06-10");
    expect(wmJob?.cmd[wmJob.cmd.indexOf("--completed-through") + 1]).toBe("2026-06-13");

    // Verify POSTHOG_API_KEY only went to node-stage jobs, never Python jobs, never logged.
    for (const job of fake.jobs) {
      if (job.cmd[0] === CLI_PATH) {
        expect(job.options?.env?.POSTHOG_API_KEY).toBeUndefined();
      } else {
        expect(job.options?.env?.POSTHOG_API_KEY).toBe(POSTHOG_KEY);
      }
      expect(job.options?.env?.TMPDIR).toBe("/tmp");
      expect(job.options?.env?.HOME).toBe("/tmp");
    }
    expect(logged()).not.toContain(POSTHOG_KEY);
    expect(fake.running).toBe(false);
  });

  it("handles up_to_date, quiet PostHog, noop plan, noWatermark, and best-effort final cleanup failure", async () => {
    // 1. up_to_date
    const fakeUp = new FakeContainer([
      {
        exitCode: 0,
        stdout: jsonLine({
          ok: true,
          status: "up_to_date",
          watermark: { last_completed_day: "2026-06-17" },
          batches: [],
        }),
      },
    ]);
    const instUp = await startImport("imp-up-to-date", fakeUp, BASE_PARAMS);
    await expect(instUp.waitForStatus("complete")).resolves.not.toThrow();
    expect(await instUp.getOutput()).toMatchObject({ status: "up_to_date", totalBatches: 0 });
    expect(fakeUp.jobs.map((j) => cmdLabel(j.cmd))).toEqual(["node:prepare-run"]);

    // 2. noop plan + noWatermark + failing final cleanup-run still completes cleanly
    const fakeNoop = new FakeContainer([
      singleBatchPrep(),
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e-n"] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "completed", runs: [] }) },
      {
        exitCode: 0,
        stdout: jsonLine({ ok: true, status: "staged", chunks: 2, total_input_rows: 20 }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          ok: true,
          status: "noop",
          run_id: "run-2026-06-20-b001",
          days: [],
          pending_chunks: 0,
          skipped_chunks: 2,
        }),
      },
      { exitCode: 0, stdout: impReport({ ok: true, status: "finalized" }) },
      // Final cleanup fails terminally -> logged as warning, run still completes!
      { exitCode: 1, stdout: jsonLine({ ok: false, error: "r2 blip", error_code: "store_error" }) },
    ]);
    const instNoop = await startImport("imp-noop-nowm", fakeNoop, {
      ...BASE_PARAMS,
      noWatermark: true,
    });
    await expect(instNoop.waitForStatus("complete")).resolves.not.toThrow();
    expect(await instNoop.getOutput()).toMatchObject({
      status: "loaded",
      daysLoaded: 0,
      skippedChunks: 2,
    });
    expect(fakeNoop.jobs.map((j) => cmdLabel(j.cmd))).toEqual([
      "node:prepare-run",
      "node:export-start",
      "node:export-status",
      "node:stage",
      "py:import:plan",
      "py:import:finalize",
      "node:cleanup-run",
    ]);
    expect(logged()).toContain("jobs.import.final_cleanup_failed");
  });

  // The four runs below used to share one test. Together they drive the production
  // caps (45 export polls and 18 lease waits) as durable steps. Sleeps and retry
  // delays are already disabled, so the time is the steps themselves.
  it("restarts an export and a stage, waits out one lease_busy, and loads", async () => {
    const fakeRec = new FakeContainer([
      singleBatchPrep(),
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e-dead-1"] }) },
      {
        exitCode: 1,
        stdout: jsonLine({
          ok: false,
          error: "FailedRetryable",
          error_code: "export_restart_required",
        }),
      },
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e-exp-2"] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "completed", runs: [] }) },
      {
        exitCode: 1,
        stdout: jsonLine({
          ok: false,
          error: "410 expired",
          error_code: "export_restart_required",
        }),
      },
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e-ok-3"] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "completed", runs: [] }) },
      {
        exitCode: 0,
        stdout: jsonLine({ ok: true, status: "staged", chunks: 1, total_input_rows: 10 }),
      },
      {
        exitCode: 1,
        stdout: impReport({ ok: false, error: "lease held by gdpr", error_code: "lease_busy" }),
      },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "refreshed" }) },
      {
        exitCode: 0,
        stdout: impReport({
          ok: true,
          status: "planned",
          run_id: "run-2026-06-20-b001",
          days: ["2026-06-10"],
          pending_chunks: 1,
          skipped_chunks: 0,
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({ ok: true, status: "loaded", day: "2026-06-10", rows: 10 }),
      },
      { exitCode: 0, stdout: impReport({ ok: true, status: "finalized" }) },
      {
        exitCode: 0,
        stdout: jsonLine({
          ok: true,
          advanced: true,
          watermark: { last_completed_day: "2026-06-10" },
        }),
      },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }) },
    ]);
    const instRec = await startImport("imp-recover", fakeRec, BASE_PARAMS);
    await expect(instRec.waitForStatus("complete")).resolves.not.toThrow();
    expect(await instRec.getOutput()).toMatchObject({ status: "loaded", rowsLoaded: 10 });
  });

  it("fails with export_timeout at the poll cap without starting a second export", async () => {
    const fakePollTimeout = new FakeContainer([], (args) => {
      if (args.includes("prepare-run")) return singleBatchPrep();
      if (args.includes("export-start"))
        return { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e-slow"] }) };
      if (args.includes("export-status"))
        return { exitCode: 0, stdout: jsonLine({ ok: true, status: "pending", runs: [] }) };
      if (args.includes("release"))
        return { exitCode: 0, stdout: impReport({ ok: true, status: "released" }) };
      if (args.includes("cleanup-run"))
        return {
          exitCode: 0,
          stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }),
        };
      return undefined;
    });
    const instPoll = await startImport("imp-poll-cap", fakePollTimeout, BASE_PARAMS);
    await expect(instPoll.waitForStatus("errored")).resolves.not.toThrow();
    expect(
      fakePollTimeout.jobs.filter((j) => cmdLabel(j.cmd) === "node:export-start"),
    ).toHaveLength(1);
    expect(
      fakePollTimeout.jobs.filter((j) => cmdLabel(j.cmd) === "node:export-status"),
    ).toHaveLength(MAX_POLLS_PER_BATCH);
    expect(logged()).toContain("[export_timeout]");
  });

  it("fails with export_restart_required once the restart cap is exhausted", async () => {
    const fakeRestartEx = new FakeContainer([], (args) => {
      if (args.includes("prepare-run")) return singleBatchPrep();
      if (args.includes("export-start"))
        return { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e-bad"] }) };
      if (args.includes("export-status")) {
        return {
          exitCode: 1,
          stdout: jsonLine({
            ok: false,
            error: "FailedRetryable",
            error_code: "export_restart_required",
          }),
        };
      }
      if (args.includes("release"))
        return { exitCode: 0, stdout: impReport({ ok: true, status: "released" }) };
      if (args.includes("cleanup-run"))
        return {
          exitCode: 0,
          stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }),
        };
      return undefined;
    });
    const instRestartEx = await startImport("imp-restart-ex", fakeRestartEx, BASE_PARAMS);
    await expect(instRestartEx.waitForStatus("errored")).resolves.not.toThrow();
    expect(fakeRestartEx.jobs.filter((j) => cmdLabel(j.cmd) === "node:export-start")).toHaveLength(
      MAX_EXPORT_RESTARTS_PER_BATCH + 1,
    );
    expect(logged()).toContain("[export_restart_required]");
  });

  it("fails with lease_busy once the lease wait cap is exhausted", async () => {
    const fakeLeaseEx = new FakeContainer([], (args) => {
      if (args.includes("prepare-run")) return singleBatchPrep();
      if (args.includes("export-start"))
        return { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e1"] }) };
      if (args.includes("export-status"))
        return { exitCode: 0, stdout: jsonLine({ ok: true, status: "completed", runs: [] }) };
      if (args.includes("stage"))
        return {
          exitCode: 0,
          stdout: jsonLine({ ok: true, status: "staged", chunks: 1, total_input_rows: 10 }),
        };
      if (args.includes("plan"))
        return {
          exitCode: 1,
          stdout: impReport({ ok: false, error: "held by ttl", error_code: "lease_busy" }),
        };
      if (args.includes("refresh-lock"))
        return { exitCode: 0, stdout: jsonLine({ ok: true, status: "refreshed" }) };
      if (args.includes("release"))
        return { exitCode: 0, stdout: impReport({ ok: true, status: "released" }) };
      if (args.includes("cleanup-run"))
        return {
          exitCode: 0,
          stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }),
        };
      return undefined;
    });
    const instLeaseEx = await startImport("imp-lease-ex", fakeLeaseEx, BASE_PARAMS);
    await expect(instLeaseEx.waitForStatus("errored")).resolves.not.toThrow();
    expect(fakeLeaseEx.jobs.filter((j) => cmdLabel(j.cmd) === "py:import:plan")).toHaveLength(
      MAX_LEASE_BUSY_RETRIES + 1,
    );
    expect(fakeLeaseEx.jobs.filter((j) => cmdLabel(j.cmd) === "node:refresh-lock")).toHaveLength(
      MAX_LEASE_BUSY_RETRIES,
    );
    expect(logged()).toContain("[lease_busy]");
  });

  it("fails fast on gdpr_batch_open without burning lease_busy retries and runs Step 0 rollback", async () => {
    const fakeOpenBatch = new FakeContainer([], (args) => {
      if (args.includes("prepare-run")) return singleBatchPrep();
      if (args.includes("export-start"))
        return { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e1"] }) };
      if (args.includes("export-status"))
        return { exitCode: 0, stdout: jsonLine({ ok: true, status: "completed", runs: [] }) };
      if (args.includes("stage"))
        return {
          exitCode: 0,
          stdout: jsonLine({ ok: true, status: "staged", chunks: 1, total_input_rows: 10 }),
        };
      if (args.includes("plan"))
        return {
          exitCode: 1,
          stdout: impReport({
            ok: false,
            error:
              "GdprBatchOpenError: GDPR deletion batch 20261129T100000Z-a1b2c3 (phase=planned) is still open; resume and finalize it before running history import",
            error_code: "gdpr_batch_open",
            open_batch: "20261129T100000Z-a1b2c3",
            open_batch_phase: "planned",
          }),
        };
      if (args.includes("release"))
        return { exitCode: 0, stdout: impReport({ ok: true, status: "not_owner" }) };
      if (args.includes("cleanup-run"))
        return {
          exitCode: 0,
          stdout: jsonLine({ ok: true, status: "cleaned", swept_objects: 2, lock_released: true }),
        };
      return undefined;
    });
    const instOpen = await startImport("imp-gdpr-open", fakeOpenBatch, BASE_PARAMS);
    await expect(instOpen.waitForStatus("errored")).resolves.not.toThrow();
    expect(fakeOpenBatch.jobs.filter((j) => cmdLabel(j.cmd) === "py:import:plan")).toHaveLength(1);
    expect(fakeOpenBatch.jobs.filter((j) => cmdLabel(j.cmd) === "node:refresh-lock")).toHaveLength(
      0,
    );
    expect(fakeOpenBatch.jobs.map((j) => cmdLabel(j.cmd))).toEqual([
      "node:prepare-run",
      "node:export-start",
      "node:export-status",
      "node:stage",
      "py:import:plan",
      "py:import:release",
      "node:cleanup-run",
    ]);
    expect(logged()).toContain("[gdpr_batch_open]");
    expect(fakeOpenBatch.running).toBe(false);
  });

  it("rejects malformed stage reports without advancing watermark, and handles terminal export_failed / run_lock_lost", async () => {
    // 1. Malformed stage report (missing chunks) fails loudly and never advances watermark
    const fakeBadStage = new FakeContainer([
      singleBatchPrep(),
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e1"] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "completed", runs: [] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "bogus" }) },
      { exitCode: 0, stdout: impReport({ ok: true, status: "released" }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }) },
    ]);
    const instBad = await startImport("imp-bad-stage", fakeBadStage, BASE_PARAMS);
    await expect(instBad.waitForStatus("errored")).resolves.not.toThrow();
    expect(fakeBadStage.jobs.map((j) => cmdLabel(j.cmd))).not.toContain("node:advance-watermark");
    expect(fakeBadStage.jobs.map((j) => cmdLabel(j.cmd))).toContain("node:cleanup-run");

    // 2. Terminal export_failed stops immediately (no restart)
    const fakeTermExp = new FakeContainer([
      singleBatchPrep(),
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e1"] }) },
      {
        exitCode: 1,
        stdout: jsonLine({ ok: false, error: "billing error", error_code: "export_failed" }),
      },
      { exitCode: 0, stdout: impReport({ ok: true, status: "released" }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }) },
    ]);
    const instTermExp = await startImport("imp-term-exp", fakeTermExp, BASE_PARAMS);
    await expect(instTermExp.waitForStatus("errored")).resolves.not.toThrow();
    expect(fakeTermExp.jobs.filter((j) => cmdLabel(j.cmd) === "node:export-start")).toHaveLength(1);
    expect(logged()).toContain("[export_failed]");

    // 3. Unexpected export-status value fails cleanly
    const fakeBadStatus = new FakeContainer([
      singleBatchPrep(),
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e1"] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "weird" }) },
      { exitCode: 0, stdout: impReport({ ok: true, status: "released" }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }) },
    ]);
    const instBadStatus = await startImport("imp-bad-status", fakeBadStatus, BASE_PARAMS);
    await expect(instBadStatus.waitForStatus("errored")).resolves.not.toThrow();

    // 4. refresh-lock returning run_lock_lost aborts immediately
    const fakeLockLost = new FakeContainer([
      singleBatchPrep("2026-06-10", "2026-06-11", 2),
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e1"] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "completed", runs: [] }) },
      {
        exitCode: 0,
        stdout: jsonLine({ ok: true, status: "staged", chunks: 2, total_input_rows: 10 }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          ok: true,
          status: "planned",
          run_id: "run-2026-06-20-b001",
          days: ["2026-06-10", "2026-06-11"],
          pending_chunks: 2,
          skipped_chunks: 0,
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({ ok: true, status: "loaded", day: "2026-06-10", rows: 5 }),
      },
      {
        exitCode: 1,
        stdout: jsonLine({ ok: false, error: "lost lock", error_code: "run_lock_lost" }),
      },
      { exitCode: 0, stdout: impReport({ ok: true, status: "released" }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "cleaned", lock_released: false }) },
    ]);
    const instLost = await startImport("imp-lock-lost", fakeLockLost, BASE_PARAMS);
    await expect(instLost.waitForStatus("errored")).resolves.not.toThrow();
    expect(logged()).toContain("[run_lock_lost]");
  });

  it("Step 0 rollback: single warm container on mid-run fail, lock-only on prepare-run crash, no-op on run_locked, retries on transient, survives terminal release", async () => {
    // 1. Mid-run failure: rollback runs release + cleanup-run on ONE container start (2 total starts: main + rollback)
    const fakeFail = new FakeContainer([
      singleBatchPrep(),
      { exitCode: 0, stdout: jsonLine({ ok: true, export_ids: ["e1"] }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "completed", runs: [] }) },
      {
        exitCode: 0,
        stdout: jsonLine({ ok: true, status: "staged", chunks: 1, total_input_rows: 5 }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          ok: true,
          status: "planned",
          run_id: "run-2026-06-20-b001",
          days: ["2026-06-10"],
          pending_chunks: 1,
          skipped_chunks: 0,
        }),
      },
      {
        exitCode: 1,
        stdout: impReport({ ok: false, error: "corrupt chunk", error_code: "terminal" }),
      },
      // Terminal release error must STILL allow cleanup-run to execute on the same warm container!
      {
        exitCode: 1,
        stdout: impReport({ ok: false, error: "lease store error", error_code: "terminal" }),
      },
      {
        exitCode: 0,
        stdout: jsonLine({ ok: true, status: "cleaned", swept_objects: 2, lock_released: true }),
      },
    ]);
    const instFail = await startImport("imp-rb-mid", fakeFail, BASE_PARAMS);
    await expect(instFail.waitForStatus("errored")).resolves.not.toThrow();
    expect(fakeFail.jobs.map((j) => cmdLabel(j.cmd))).toEqual([
      "node:prepare-run",
      "node:export-start",
      "node:export-status",
      "node:stage",
      "py:import:plan",
      "py:import:load",
      "py:import:release",
      "node:cleanup-run",
    ]);
    expect(fakeFail.starts).toHaveLength(2); // 1 for main run + 1 shared by both rollback commands
    expect(logged()).toContain("jobs.import.run_cleaned");
    expect(fakeFail.running).toBe(false);

    // 2. Rollback retries when cleanup-run fails retryably
    const fakeRbRetry = new FakeContainer([
      singleBatchPrep(),
      {
        exitCode: 1,
        stdout: jsonLine({ ok: false, error: "bad key", error_code: "posthog_auth" }),
      },
      // Rollback attempt 1: release ok, cleanup transient
      { exitCode: 0, stdout: impReport({ ok: true, status: "released" }) },
      { exitCode: 1, stdout: jsonLine({ ok: false, error: "503", error_code: "transient" }) },
      // Rollback attempt 2: both ok
      { exitCode: 0, stdout: impReport({ ok: true, status: "released" }) },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }) },
    ]);
    const instRbRetry = await startImport("imp-rb-retry", fakeRbRetry, BASE_PARAMS);
    await expect(instRbRetry.waitForStatus("errored")).resolves.not.toThrow();
    expect(fakeRbRetry.jobs.filter((j) => cmdLabel(j.cmd) === "node:cleanup-run")).toHaveLength(2);

    // 3. prepare-run fails after retries (crash/store_error, NOT run_locked) -> lock-only cleanup!
    const fakePrepCrash = new FakeContainer([
      { exitCode: 1, stdout: jsonLine({ ok: false, error: "r2 down", error_code: "store_error" }) },
      {
        exitCode: 0,
        stdout: jsonLine({
          ok: true,
          status: "cleaned",
          lock_only: true,
          swept_objects: 0,
          lock_released: true,
        }),
      },
    ]);
    const instPrepCrash = await startImport("imp-prep-crash", fakePrepCrash, BASE_PARAMS);
    await expect(instPrepCrash.waitForStatus("errored")).resolves.not.toThrow();
    expect(fakePrepCrash.jobs.map((j) => cmdLabel(j.cmd))).toEqual([
      "node:prepare-run",
      "node:cleanup-run",
    ]);
    expect(fakePrepCrash.jobs[1]?.cmd).toContain("--lock-only");

    // 4. prepare-run refused with run_locked -> rollback is a complete no-op!
    const fakeLocked = new FakeContainer([
      { exitCode: 1, stdout: jsonLine({ ok: false, error: "locked", error_code: "run_locked" }) },
    ]);
    const instLocked = await startImport("imp-rb-locked", fakeLocked, BASE_PARAMS);
    await expect(instLocked.waitForStatus("errored")).resolves.not.toThrow();
    expect(fakeLocked.jobs.map((j) => cmdLabel(j.cmd))).toEqual(["node:prepare-run"]);
  });

  it("action: verify handles verified pass, verify_failed summary, and nothing_imported rollback", async () => {
    // 1. Verified PASS
    const fakeOk = new FakeContainer([
      { exitCode: 0, stdout: jsonLine({ ok: true, mode: "verify", status: "ready" }) },
      {
        exitCode: 0,
        stdout: jsonLine({
          ok: true,
          job: "verify",
          status: "verified",
          from_day: "2026-06-10",
          to_day: "2026-06-15",
          mismatch_count: 0,
          report_key: "reports/ver-1-verify.json",
        }),
      },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }) },
    ]);
    const instOk = await startImport("ver-ok", fakeOk, {
      ...BASE_PARAMS,
      action: "verify",
      runId: "ver-1",
    });
    await expect(instOk.waitForStatus("complete")).resolves.not.toThrow();
    expect(await instOk.getOutput()).toMatchObject({
      action: "verify",
      status: "verified",
      ok: true,
      verify: { mismatch_count: 0, report_key: "reports/ver-1-verify.json" },
    });

    // 2. Verify MISMATCH returns structured verify_failed summary & cleans up lock
    const fakeMismatch = new FakeContainer([
      { exitCode: 0, stdout: jsonLine({ ok: true, mode: "verify", status: "ready" }) },
      {
        exitCode: 1,
        stdout: jsonLine({
          ok: false,
          job: "verify",
          status: "verify_failed",
          error_code: "verify_failed",
          error: "2 mismatch(es) found",
          mismatch_count: 2,
          report_key: "reports/ver-2-verify.json",
        }),
      },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }) },
    ]);
    const instMis = await startImport("ver-mismatch", fakeMismatch, {
      ...BASE_PARAMS,
      action: "verify",
      runId: "ver-2",
    });
    await expect(instMis.waitForStatus("complete")).resolves.not.toThrow();
    expect(await instMis.getOutput()).toMatchObject({
      action: "verify",
      status: "verify_failed",
      ok: false,
      verify: { mismatch_count: 2, report_key: "reports/ver-2-verify.json" },
    });

    // 3. Verify nothing_imported -> errors, rollback runs cleanup-run ONLY (no py:import:release)
    const fakeNothing = new FakeContainer([
      { exitCode: 0, stdout: jsonLine({ ok: true, mode: "verify", status: "ready" }) },
      {
        exitCode: 1,
        stdout: jsonLine({
          ok: false,
          error: "nothing imported yet",
          error_code: "nothing_imported",
        }),
      },
      { exitCode: 0, stdout: jsonLine({ ok: true, status: "cleaned", lock_released: true }) },
    ]);
    const instNothing = await startImport("ver-nothing", fakeNothing, {
      ...BASE_PARAMS,
      action: "verify",
      runId: "ver-3",
    });
    await expect(instNothing.waitForStatus("errored")).resolves.not.toThrow();
    expect(fakeNothing.jobs.map((j) => cmdLabel(j.cmd))).toEqual([
      "node:prepare-run",
      "node:verify",
      "node:cleanup-run",
    ]);
    expect(fakeNothing.running).toBe(false);
  });
});
