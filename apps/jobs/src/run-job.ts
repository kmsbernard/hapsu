import type {
  WorkflowBackoff,
  WorkflowDelayDuration,
  WorkflowRollbackContext,
  WorkflowStep,
  WorkflowStepConfig,
  WorkflowStepContext,
  WorkflowStepRollbackConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  classify,
  fitReport,
  type JobCommand,
  type JobReport,
  type JobRun,
  type JobRunRequest,
  type JobStepResult,
} from "./jobs.ts";
import { log } from "./log.ts";

/** The container side of a job step: the JobsContainer Durable Object's RPC surface. */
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

/**
 * A runner that takes a new Durable Object stub from `get` for every call (#292). A stub whose
 * instance went away, as on a host restart, keeps failing with "Connection closed: this Durable
 * Object instance is no longer active", so a step retry through the stub of the failed attempt
 * fails within seconds. Cloudflare's advice for that error is a new stub.
 */
export function freshStubRunner(get: () => JobRunner): JobRunner {
  return {
    runJob: (request) => get().runJob(request),
    stop: () => get().stop(),
  };
}

export const DEFAULT_JOB_STEP_POLICY: JobStepPolicy = {
  timeoutMs: 15 * 60_000,
  retries: { limit: 2, delay: "1 minute", backoff: "exponential" },
  maxReportBytes: 256 * 1024,
};

/** Time left for the step to return after the process is killed. */
const KILL_MARGIN_MS = 30_000;

/**
 * With `noRetryOnTimeout`, the step gives up this long before the Workflows step timeout,
 * counted from the start of the attempt, so container startup counts too. It is shorter than
 * KILL_MARGIN_MS, so a container that started quickly still reports its own timeout first.
 */
export const STEP_DEADLINE_MARGIN_MS = 15_000;

/** Per-call options of `runJobStep`. All optional; the TTL step uses none. */
export interface JobStepOptions {
  /**
   * Return instead of throwing for a terminal failure (exit 1 with a report) whose report this
   * accepts. The caller decides from `report.ok`, e.g. GDPR's `StalePrepare` commit.
   */
  acceptFailure?: (report: JobReport) => boolean;
  /**
   * Fail a timed-out attempt without retry, with this text after the error. Without it, a
   * timeout is retried like any other missing report. Used where a retry would time out again,
   * such as the Mixpanel `stage` step (#278). The attempt also has its own deadline,
   * `STEP_DEADLINE_MARGIN_MS` before the step timeout and measured from the attempt's start,
   * so a slow container start cannot let the Workflows timeout fire first and retry the step.
   * A process still running then is replaced by the next container start (`freshContainer`),
   * which the import rollback does first.
   */
  noRetryOnTimeout?: string;
  /** Persist and log this instead of the job's report, to keep step output small and fixed. */
  summarize?: (report: JobReport) => JobReport;
  /**
   * Shape of the report for `jobs.step.*` logs when it differs from `summarize` (for example,
   * omitting large arrays that later steps need in the persisted output). Defaults to `summarize`.
   */
  summarizeLog?: (report: JobReport) => JobReport;
  /**
   * Compensation Workflows runs when the instance fails, or is terminated with `--rollback`,
   * after this step started (saga rollback). It receives this step's output (undefined if the
   * step itself failed) and cannot run steps, so it calls `runJobAttempt` directly.
   */
  rollback?: {
    handler: (output: JobStepResult | undefined, error: Error) => Promise<void>;
    config: WorkflowStepRollbackConfig;
  };
}

/** What one attempt of a job command came to, after classification and logging. */
export type JobAttempt =
  | { kind: "ok"; run: JobRun; report: JobReport }
  | { kind: "accepted"; run: JobRun; report: JobReport }
  | { kind: "terminal"; run: JobRun; reason: string; errorCode?: string }
  | { kind: "retryable"; run: JobRun; reason: string };

/**
 * Runs one job command once in the runner's container, classifies the result and logs it.
 * `runJobStep` wraps it in a durable step; rollback handlers, which cannot run steps, call it
 * directly. Attempts after the first replace the container (see JobRunRequest).
 */
export async function runJobAttempt(
  runner: JobRunner,
  name: string,
  command: JobCommand,
  timeoutMs: number,
  attempt: number,
  options: Pick<JobStepOptions, "acceptFailure" | "summarize" | "summarizeLog"> & {
    freshContainer?: boolean;
  } = {},
): Promise<JobAttempt> {
  const run = await runner.runJob({
    argv: [command.job, ...command.args],
    timeoutMs: Math.max(timeoutMs - KILL_MARGIN_MS, 1_000),
    freshContainer: attempt > 1 || options.freshContainer === true,
    ...(command.runner ? { runner: command.runner } : {}),
    ...(command.source ? { source: command.source } : {}),
  });
  const outcome = classify(run);
  const fields = {
    step: name,
    job: command.job,
    args: command.args,
    attempt,
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    timedOut: run.timedOut,
    reusedContainer: run.reusedContainer,
  };
  if (outcome.kind === "retryable") {
    log("jobs.step.retryable", {
      ...fields,
      reason: outcome.reason,
      errorCode: outcome.errorCode,
      stderrTail: run.stderrTail,
    });
    return { kind: "retryable", run, reason: outcome.reason };
  }
  const summarize = (report: JobReport) => options.summarize?.(report) ?? report;
  const summarizeLog = (report: JobReport) =>
    options.summarizeLog ? options.summarizeLog(report) : summarize(report);
  if (outcome.kind === "terminal") {
    const report = outcome.report;
    if (report && options.acceptFailure?.(report)) {
      const kept = summarize(report);
      log("jobs.step.accepted_failure", {
        ...fields,
        reason: outcome.reason,
        report: summarizeLog(report),
      });
      return { kind: "accepted", run, report: kept };
    }
    log("jobs.step.failed", {
      ...fields,
      reason: outcome.reason,
      ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
      report: report && summarizeLog(report),
      stderrTail: run.stderrTail,
    });
    return {
      kind: "terminal",
      run,
      reason: outcome.reason,
      ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
    };
  }
  const kept = summarize(outcome.report);
  log("jobs.step.ok", { ...fields, report: summarizeLog(outcome.report) });
  return { kind: "ok", run, report: kept };
}

/**
 * Runs one job command in the run's container as one durable step and returns its report.
 *
 * - Exit 0 with `ok` returns. Structured transient/unknown-commit failures throw a retryable
 *   error; other exit 1 failures and exit 2 throw NonRetryableError, unless
 *   `options.acceptFailure` takes the report, which is then returned.
 * - A missing report (timeout, kill, lost container, start failure) throws a plain error,
 *   which Workflows retries per `policy.retries`. With `options.noRetryOnTimeout`, a timeout
 *   throws NonRetryableError (`[step_timeout]`) instead. Retries start from a fresh container so a
 *   stray earlier attempt cannot keep running beside the new one.
 * - The step result holds the redacted report (or its summary) and the command arguments,
 *   never the environment. The caller stops the container with `stopContainerStep` in a
 *   `finally`.
 *
 * GDPR (src/gdpr-workflow.ts) composes the same primitive: a plan step, one step per unit
 * with a distinct, deterministic name, the commits and finalize, then `stopContainerStep`.
 * A step that completed is not rerun when the Workflow resumes.
 */
export async function runJobStep(
  step: WorkflowStep,
  runner: JobRunner,
  name: string,
  command: JobCommand,
  policy: JobStepPolicy = DEFAULT_JOB_STEP_POLICY,
  options: JobStepOptions = {},
): Promise<JobStepResult> {
  const { rollback } = options;
  return doStep<JobStepResult>(
    step,
    name,
    { retries: policy.retries, timeout: policy.timeoutMs },
    async (ctx): Promise<JobStepResult> => {
      const hint = options.noRetryOnTimeout;
      const timeoutError = () =>
        new NonRetryableError(
          `${name}: [step_timeout] timed out at the ${Math.round(policy.timeoutMs / 60_000)}-minute step limit, not retried. ${hint}`,
        );
      const attempt = runJobAttempt(runner, name, command, policy.timeoutMs, ctx.attempt, options);
      const result =
        hint === undefined
          ? await attempt
          : await withDeadline(attempt, policy.timeoutMs - STEP_DEADLINE_MARGIN_MS, () => {
              log("jobs.step.deadline", { step: name, job: command.job, attempt: ctx.attempt });
              return timeoutError();
            });
      if (result.kind === "retryable") {
        if (result.run.timedOut && hint !== undefined) throw timeoutError();
        throw new Error(`${name}: ${result.reason}`);
      }
      if (result.kind === "terminal") {
        const codeTag = result.errorCode ? `[${result.errorCode}] ` : "";
        throw new NonRetryableError(
          `${name}: exit ${result.run.exitCode}: ${codeTag}${result.reason}`,
        );
      }
      const { report, truncated } = fitReport(result.report, policy.maxReportBytes);
      return {
        job: command.job,
        exitCode: result.run.exitCode,
        durationMs: result.run.durationMs,
        attempt: ctx.attempt,
        reusedContainer: result.run.reusedContainer,
        reportTruncated: truncated,
        args: command.args,
        report,
      };
    },
    rollback && {
      rollback: ({ output, error }) => rollback.handler(output, error),
      rollbackConfig: rollback.config,
    },
  );
}

/** Settles like `promise`, or rejects with `onDeadline()` after `ms`, whichever comes first. */
function withDeadline<T>(promise: Promise<T>, ms: number, onDeadline: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onDeadline()), ms);
  });
  // The attempt may still settle after the deadline; nothing waits for it then.
  promise.catch(() => {});
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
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
  rollback?: {
    rollback: (ctx: WorkflowRollbackContext<T>) => Promise<void>;
    rollbackConfig: WorkflowStepRollbackConfig;
  },
): Promise<T> {
  // `step` is an RPC stub, so call `do` on it directly (it has no `bind`).
  const untyped = step as unknown as {
    do(
      name: string,
      config: WorkflowStepConfig,
      callback: (ctx: WorkflowStepContext) => Promise<T>,
      rollback?: unknown,
    ): Promise<T>;
  };
  return rollback
    ? untyped.do(name, config, callback, rollback)
    : untyped.do(name, config, callback);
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
    log("jobs.container.stopped", result);
  } catch (error) {
    log("jobs.container.stop_failed", { error: String(error) });
  }
}
