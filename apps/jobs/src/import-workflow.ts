import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepRollbackConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Env } from "./env.ts";
import type { JobCommand, JobReport, JobStepResult, Json } from "./jobs.ts";
import { log } from "./log.ts";
import {
  DEFAULT_JOB_STEP_POLICY,
  type JobRunner,
  type JobStepPolicy,
  runJobAttempt,
  runJobStep,
  stopContainerStep,
} from "./run-job.ts";

/**
 * Instance params for `hapsu-jobs-import` (brief 6.9, work plan X2).
 * Nothing secret goes here: Workflows persists params.
 */
export interface ImportParams {
  /** Staging run ID under the bucket's `import/staging/` prefix (`import/staging/<runId>/manifest.json`). */
  runId: string;
  /** Override retention days (default: container's `HAPSU_TTL_RETENTION_DAYS`, 365). */
  retentionDays?: number;
  /** Optional reference instant (ISO 8601 UTC) used to fix the closed-partition line for the run. */
  now?: string;
  /** Keep staged chunk/manifest objects in R2 after commit (default false: delete after commit). */
  keepChunks?: boolean;
  /** Validate and plan without taking the lease or writing anything. */
  dryRun?: boolean;
}

export interface ImportPlan {
  status: "planned" | "noop";
  runId: string;
  days: string[];
  pendingChunks: number;
  skippedChunks: number;
}

export interface ImportSummary {
  status: "loaded" | "noop" | "dry_run";
  runId: string;
  daysLoaded: number;
  rowsLoaded: number;
  skippedChunks: number;
  plan: JobReport;
  finalize?: JobReport;
}

const PARAM_KEYS = new Set(["runId", "retentionDays", "now", "keepChunks", "dryRun"]);
const RUN_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Workflows allows 10,000 steps per instance; reserve overhead for plan/finalize/stop. */
export const MAX_IMPORT_DAYS = 4_000;

export const IMPORT_PLAN_POLICY: JobStepPolicy = {
  ...DEFAULT_JOB_STEP_POLICY,
  timeoutMs: 10 * 60_000,
};

/** One day partition of Parquet writing + fast-append commit. */
export const IMPORT_DAY_POLICY: JobStepPolicy = {
  ...DEFAULT_JOB_STEP_POLICY,
  timeoutMs: 30 * 60_000,
};

export const IMPORT_FINALIZE_POLICY: JobStepPolicy = {
  ...DEFAULT_JOB_STEP_POLICY,
  timeoutMs: 10 * 60_000,
};

const ROLLBACK_RELEASE_TIMEOUT_MS = 2 * 60_000;
const ROLLBACK_CONFIG: WorkflowStepRollbackConfig = {
  timeout: "5 minutes",
  retries: { limit: 2, delay: "30 seconds", backoff: "constant" },
};

export interface ValidatedImportParams {
  runId: string;
  retentionDays?: number;
  now: string;
  keepChunks: boolean;
  dryRun: boolean;
}

export function validateImportParams(params: unknown, eventTimestamp: Date): ValidatedImportParams {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error("params must be an object");
  }
  const p = params as Record<string, unknown>;
  const unknown = Object.keys(p).filter((k) => !PARAM_KEYS.has(k));
  if (unknown.length > 0) throw new Error(`unknown params: ${unknown.join(", ")}`);

  if (typeof p.runId !== "string" || !RUN_ID.test(p.runId) || p.runId.includes("..")) {
    throw new Error("runId must be 1-100 safe characters (letters, digits, '_', '.', '-')");
  }
  if (p.retentionDays !== undefined) {
    if (!Number.isInteger(p.retentionDays) || (p.retentionDays as number) < 1) {
      throw new Error("retentionDays must be an integer of at least 1");
    }
  }
  const now = p.now ?? eventTimestamp.toISOString();
  if (typeof now !== "string" || Number.isNaN(Date.parse(now))) {
    throw new Error("now must be a valid ISO 8601 timestamp");
  }
  if (p.keepChunks !== undefined && typeof p.keepChunks !== "boolean") {
    throw new Error("keepChunks must be a boolean");
  }
  if (p.dryRun !== undefined && typeof p.dryRun !== "boolean") {
    throw new Error("dryRun must be a boolean");
  }

  return {
    runId: p.runId,
    ...(p.retentionDays !== undefined ? { retentionDays: p.retentionDays as number } : {}),
    now,
    keepChunks: p.keepChunks === true,
    dryRun: p.dryRun === true,
  };
}

export function importPlanCommand(params: ValidatedImportParams, owner: string): JobCommand {
  const args = ["plan", "--run-id", params.runId, "--owner", owner, "--now", params.now];
  if (params.retentionDays !== undefined) {
    args.push("--retention-days", String(params.retentionDays));
  }
  if (params.dryRun) {
    args.push("--dry-run");
  } else if (!params.keepChunks) {
    args.push("--keep-lease-on-noop");
  }
  return { job: "import", args };
}

export function importLoadCommand(
  params: ValidatedImportParams,
  day: string,
  owner: string,
): JobCommand {
  const args = [
    "load",
    "--run-id",
    params.runId,
    "--day",
    day,
    "--owner",
    owner,
    "--now",
    params.now,
  ];
  if (params.retentionDays !== undefined) {
    args.push("--retention-days", String(params.retentionDays));
  }
  if (params.keepChunks) args.push("--keep-chunks");
  return { job: "import", args };
}

export function importFinalizeCommand(params: ValidatedImportParams, owner: string): JobCommand {
  const args = ["finalize", "--run-id", params.runId, "--owner", owner];
  if (params.keepChunks) args.push("--keep-manifest");
  return { job: "import", args };
}

export function importReleaseCommand(owner: string): JobCommand {
  return { job: "import", args: ["release", "--owner", owner] };
}

export function parseImportPlan(report: JobReport): ImportPlan {
  const status = report.status;
  if (status !== "planned" && status !== "noop") {
    throw new Error(`unexpected import plan status: ${String(status)}`);
  }
  const runId = typeof report.run_id === "string" ? report.run_id : "";
  const rawDays = report.days;
  if (!Array.isArray(rawDays) || !rawDays.every((d) => typeof d === "string" && DAY.test(d))) {
    throw new Error("import plan report has invalid days array");
  }
  const days = rawDays as string[];
  if (days.length > MAX_IMPORT_DAYS) {
    throw new Error(`import plan has ${days.length} days, exceeding limit ${MAX_IMPORT_DAYS}`);
  }
  return {
    status,
    runId,
    days,
    pendingChunks: typeof report.pending_chunks === "number" ? report.pending_chunks : 0,
    skippedChunks: typeof report.skipped_chunks === "number" ? report.skipped_chunks : 0,
  };
}

function summarizePlanLog(report: JobReport): JobReport {
  const { days: _, ...rest } = report;
  return rest;
}

function summarizeDayReport(report: JobReport): JobReport {
  return {
    ok: report.ok,
    status: report.status ?? null,
    day: report.day ?? null,
    rows: report.rows ?? 0,
    skipped_chunks: report.skipped_chunks ?? 0,
  };
}

async function releaseOnRollback(runner: JobRunner, instanceId: string): Promise<void> {
  try {
    const attempt = await runJobAttempt(
      runner,
      "rollback-release",
      importReleaseCommand(instanceId),
      ROLLBACK_RELEASE_TIMEOUT_MS,
      1,
      { freshContainer: true },
    );
    if (attempt.kind === "ok") {
      log("jobs.import.lease_released", {
        instanceId,
        status: attempt.report.status,
      });
      return;
    }
    const reason = attempt.kind === "accepted" ? String(attempt.report.error) : attempt.reason;
    log("jobs.import.lease_release_failed", {
      instanceId,
      reason,
    });
    if (attempt.kind === "retryable") {
      throw new Error(`import lease release failed (retryable): ${reason}`);
    }
  } finally {
    try {
      await runner.stop();
    } catch (error) {
      log("jobs.container.stop_failed", { error: String(error) });
    }
  }
}

/**
 * On-demand PostHog history import Workflow (brief 6.9, work plan X2):
 *
 *   plan → load <YYYY-MM-DD> (one Workflow step per closed day partition) → finalize
 *
 * Uses `IMPORT_CONTAINER` (`standard-1`), holds the shared GDPR/import lease for the duration of
 * the run, releases the lease via saga rollback on failure, and always stops its container.
 */
export class ImportWorkflow extends WorkflowEntrypoint<Env, ImportParams> {
  async run(
    event: Readonly<WorkflowEvent<ImportParams>>,
    step: WorkflowStep,
  ): Promise<ImportSummary> {
    let params: ValidatedImportParams;
    try {
      params = validateImportParams(event.payload, event.timestamp);
    } catch (error) {
      const message = `invalid params: ${(error as Error).message}`;
      log("jobs.workflow.failed", { instanceId: event.instanceId, job: "import", error: message });
      throw new NonRetryableError(message);
    }

    log("jobs.workflow.start", {
      instanceId: event.instanceId,
      job: "import",
      runId: params.runId,
      dryRun: params.dryRun,
    });

    const runner = this.env.IMPORT_CONTAINER.getByName(event.instanceId);
    try {
      const planStep: JobStepResult = await runJobStep(
        step,
        runner,
        "plan",
        importPlanCommand(params, event.instanceId),
        IMPORT_PLAN_POLICY,
        {
          summarizeLog: summarizePlanLog,
          ...(params.dryRun
            ? {}
            : {
                rollback: {
                  config: ROLLBACK_CONFIG,
                  handler: async () => {
                    await releaseOnRollback(runner, event.instanceId);
                  },
                },
              }),
        },
      );

      let plan: ImportPlan;
      try {
        plan = parseImportPlan(planStep.report);
      } catch (error) {
        throw new NonRetryableError((error as Error).message);
      }

      if (params.dryRun) {
        log("jobs.workflow.done", {
          instanceId: event.instanceId,
          job: "import",
          runId: params.runId,
          status: "dry_run",
          days: plan.days.length,
        });
        return {
          status: "dry_run",
          runId: params.runId,
          daysLoaded: 0,
          rowsLoaded: 0,
          skippedChunks: plan.skippedChunks,
          plan: summarizePlanLog(planStep.report),
        };
      }

      if (plan.status === "noop" || plan.days.length === 0) {
        let finalizeReport: JobReport | undefined;
        if (!params.keepChunks) {
          const finStep = await runJobStep(
            step,
            runner,
            "finalize",
            importFinalizeCommand(params, event.instanceId),
            IMPORT_FINALIZE_POLICY,
          );
          finalizeReport = finStep.report;
        }
        log("jobs.workflow.done", {
          instanceId: event.instanceId,
          job: "import",
          runId: params.runId,
          status: "noop",
          skippedChunks: plan.skippedChunks,
        });
        return {
          status: "noop",
          runId: params.runId,
          daysLoaded: 0,
          rowsLoaded: 0,
          skippedChunks: plan.skippedChunks,
          plan: summarizePlanLog(planStep.report),
          ...(finalizeReport ? { finalize: finalizeReport } : {}),
        };
      }

      let rowsLoaded = 0;
      let skippedChunks = plan.skippedChunks;
      for (const day of plan.days) {
        const dayStep = await runJobStep(
          step,
          runner,
          `load ${day}`,
          importLoadCommand(params, day, event.instanceId),
          IMPORT_DAY_POLICY,
          { summarize: summarizeDayReport },
        );
        rowsLoaded += typeof dayStep.report.rows === "number" ? dayStep.report.rows : 0;
        skippedChunks +=
          typeof dayStep.report.skipped_chunks === "number" ? dayStep.report.skipped_chunks : 0;
      }

      const finStep = await runJobStep(
        step,
        runner,
        "finalize",
        importFinalizeCommand(params, event.instanceId),
        IMPORT_FINALIZE_POLICY,
      );

      log("jobs.workflow.done", {
        instanceId: event.instanceId,
        job: "import",
        runId: params.runId,
        status: "loaded",
        daysLoaded: plan.days.length,
        rowsLoaded,
        skippedChunks,
      });

      return {
        status: "loaded",
        runId: params.runId,
        daysLoaded: plan.days.length,
        rowsLoaded,
        skippedChunks,
        plan: summarizePlanLog(planStep.report),
        finalize: finStep.report as Record<string, Json> & { ok: boolean },
      };
    } catch (error) {
      log("jobs.workflow.failed", {
        instanceId: event.instanceId,
        job: "import",
        runId: params.runId,
        error: String(error),
      });
      throw error;
    } finally {
      await stopContainerStep(step, runner);
    }
  }
}
