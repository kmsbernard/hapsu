import type {
  WorkflowBackoff,
  WorkflowDelayDuration,
  WorkflowStep,
  WorkflowStepConfig,
  WorkflowStepContext,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  classify,
  fitReport,
  type JobCommand,
  type JobRun,
  type JobRunRequest,
  type JobStepResult,
} from "./jobs.ts";
import { log } from "./log.ts";

/** The container side of a job step: the CleanupContainer Durable Object's RPC surface. */
export interface JobRunner {
  runJob(request: JobRunRequest): Promise<JobRun>;
  stop(): Promise<{ wasRunning: boolean }>;
}

/** Timeout and retry policy of one job step. Retries apply only to `retryable` outcomes. */
export interface JobStepPolicy {
  /** Per attempt. The process is killed slightly earlier so the step sees a clean timeout. */
  timeoutMs: number;
  retries: { limit: number; delay: WorkflowDelayDuration; backoff: WorkflowBackoff };
  /** Reports above this many JSON bytes are persisted as a summary (step output cap: 1 MiB). */
  maxReportBytes: number;
}

export const DEFAULT_JOB_STEP_POLICY: JobStepPolicy = {
  timeoutMs: 15 * 60_000,
  retries: { limit: 2, delay: "1 minute", backoff: "exponential" },
  maxReportBytes: 256 * 1024,
};

/** Time left for the step to return after the process is killed. */
const KILL_MARGIN_MS = 30_000;

/**
 * Runs one job command in the run's container as one durable step and returns its report.
 *
 * - A finished job is final: exit 0 with `ok` returns; exit 1 (the job's own failure, such
 *   as a file straddling the TTL cutoff) and exit 2 (configuration) throw NonRetryableError.
 * - A missing report (timeout, kill, lost container, start failure) throws a plain error,
 *   which Workflows retries per `policy.retries`. Retries start from a fresh container so a
 *   stray earlier attempt cannot keep running beside the new one.
 * - The step result holds the redacted report and the command arguments, never the
 *   environment. The caller stops the container with `stopContainerStep` in a `finally`.
 *
 * GDPR (C2) composes the same primitive: a plan step, one step per partition (distinct,
 * deterministic names such as `gdpr events 2026-01-01`), and a finalize step, then
 * `stopContainerStep`. A step that completed is not rerun when the Workflow resumes.
 */
export async function runJobStep(
  step: WorkflowStep,
  runner: JobRunner,
  name: string,
  command: JobCommand,
  policy: JobStepPolicy = DEFAULT_JOB_STEP_POLICY,
): Promise<JobStepResult> {
  return doStep<JobStepResult>(
    step,
    name,
    { retries: policy.retries, timeout: policy.timeoutMs },
    async (ctx): Promise<JobStepResult> => {
      const run = await runner.runJob({
        argv: [command.job, ...command.args],
        timeoutMs: Math.max(policy.timeoutMs - KILL_MARGIN_MS, 1_000),
        freshContainer: ctx.attempt > 1,
      });
      const outcome = classify(run);
      const fields = {
        step: name,
        job: command.job,
        args: command.args,
        attempt: ctx.attempt,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        timedOut: run.timedOut,
        reusedContainer: run.reusedContainer,
      };
      if (outcome.kind === "retryable") {
        log("cleanup.step.retryable", {
          ...fields,
          reason: outcome.reason,
          stderrTail: run.stderrTail,
        });
        throw new Error(`${name}: ${outcome.reason}`);
      }
      if (outcome.kind === "terminal") {
        log("cleanup.step.failed", {
          ...fields,
          reason: outcome.reason,
          report: outcome.report,
          stderrTail: run.stderrTail,
        });
        throw new NonRetryableError(`${name}: exit ${run.exitCode}: ${outcome.reason}`);
      }
      log("cleanup.step.ok", { ...fields, report: outcome.report });
      const { report, truncated } = fitReport(outcome.report, policy.maxReportBytes);
      return {
        job: command.job,
        args: command.args,
        exitCode: run.exitCode,
        report,
        reportTruncated: truncated,
        durationMs: run.durationMs,
        attempt: ctx.attempt,
        reusedContainer: run.reusedContainer,
      };
    },
  );
}

/**
 * `step.do` with the result type taken as given. `Rpc.Serializable` cannot expand the
 * recursive `Json` type of a report (TS2589); a report is parsed JSON, so it is serializable.
 */
function doStep<T>(
  step: WorkflowStep,
  name: string,
  config: WorkflowStepConfig,
  callback: (ctx: WorkflowStepContext) => Promise<T>,
): Promise<T> {
  // `step` is an RPC stub, so call `do` on it directly (it has no `bind`).
  const untyped = step as unknown as {
    do(
      name: string,
      config: WorkflowStepConfig,
      callback: (ctx: WorkflowStepContext) => Promise<T>,
    ): Promise<T>;
  };
  return untyped.do(name, config, callback);
}

/**
 * Stops the run's container. Call from a `finally` around every job step. A failure here is
 * logged, not thrown, so it cannot hide the job's own error; the container's inactivity
 * timeout (src/container.ts) is the backstop.
 */
export async function stopContainerStep(step: WorkflowStep, runner: JobRunner): Promise<void> {
  try {
    const result = await step.do(
      "stop container",
      { retries: { limit: 3, delay: "5 seconds", backoff: "constant" }, timeout: "2 minutes" },
      () => runner.stop(),
    );
    log("cleanup.container.stopped", result);
  } catch (error) {
    log("cleanup.container.stop_failed", { error: String(error) });
  }
}
