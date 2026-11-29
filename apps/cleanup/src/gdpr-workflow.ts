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
 * Instance params. Nothing secret or personal goes here: Workflows persists params.
 *
 * Scheduled runs are started by the scheduled TTL instance (`startGdprStep`) with no params,
 * so the defaults are the real run. Operators trigger the others by hand:
 *
 *   wrangler workflows trigger hapsu-cleanup-gdpr '{"action":"plan"}'
 *       plan only: claims the queue into a batch (or reports the open one) and stops. The job
 *       has no non-claiming plan for the R2 queue, so this is not side-effect free; the next
 *       run resumes the batch it opened.
 *   wrangler workflows trigger hapsu-cleanup-gdpr '{"batch":"20261129T183700Z-a1b2c3"}'
 *       a real run that refuses to touch anything unless the open batch is that one.
 *   wrangler workflows trigger hapsu-cleanup-gdpr '{"action":"abort","batch":"..."}'
 *       remove the batch's uncommitted files and restore compaction; it stays open.
 */
export interface GdprParams {
  action?: "run" | "plan" | "abort";
  batch?: string;
}

/** The parts of a run that later steps need, read from the plan step's report. */
export interface GdprPlan {
  status: "planned" | "resumed" | "empty";
  batchId: string | undefined;
  units: string[];
  tables: string[];
}

/** Commit order the job requires: events first, so the edges that justified a deletion outlive it. */
export const TABLE_ORDER = ["events", "identity_edges"] as const;
/** As `gdpr.run` does: after this many StalePrepare rounds for one table the run fails. */
export const MAX_STALE_ROUNDS = 3;
/**
 * Most units one instance takes on. Workflows allows 10,000 steps per instance by default
 * (Workers Paid; `limits.steps` raises it to 25,000); a run uses one step per unit plus about
 * a dozen (plan, pause, commits, finalize, stop) and up to MAX_STALE_ROUNDS re-rewrites of
 * the units a commit lists as stale. A year of daily partitions over both tables is ~732.
 */
export const MAX_UNITS = 8_000;

// Timeouts per attempt. None are measured on real data yet.
/** Reads all of identity_edges and lists the files of both tables. */
export const PLAN_POLICY: JobStepPolicy = { ...DEFAULT_JOB_STEP_POLICY, timeoutMs: 30 * 60_000 };
/** Waits up to HAPSU_COMPACTION_WAIT_SECONDS (900 s) for a running compaction. */
export const PAUSE_POLICY: JobStepPolicy = { ...DEFAULT_JOB_STEP_POLICY, timeoutMs: 30 * 60_000 };
/** Reads and rewrites every file of one day partition. */
export const REWRITE_POLICY: JobStepPolicy = { ...DEFAULT_JOB_STEP_POLICY, timeoutMs: 60 * 60_000 };
/** Lost races are retried inside the job (HAPSU_COMMIT_MAX_ATTEMPTS), not by the Workflow. */
export const COMMIT_POLICY: JobStepPolicy = { ...DEFAULT_JOB_STEP_POLICY, timeoutMs: 30 * 60_000 };
/** Restores compaction, then scans the still-open partitions for deferred rows. */
export const FINALIZE_POLICY: JobStepPolicy = {
  ...DEFAULT_JOB_STEP_POLICY,
  timeoutMs: 60 * 60_000,
};
export const ABORT_POLICY: JobStepPolicy = { ...DEFAULT_JOB_STEP_POLICY, timeoutMs: 30 * 60_000 };
/**
 * Retries of the compaction-restoring abort that Workflows runs as the pause step's rollback.
 * Every failure is retried, including the job's own `ok: false` (abort is always safe):
 * 1 + 8 attempts over about four hours.
 */
export const ABORT_ROLLBACK_CONFIG: WorkflowStepRollbackConfig = {
  retries: { limit: 8, delay: "1 minute", backoff: "exponential" },
  timeout: ABORT_POLICY.timeoutMs,
};

const PARAM_KEYS = new Set(["action", "batch"]);
const ACTIONS = new Set(["run", "plan", "abort"]);
/** `gdpr.plan` names batches `<now:%Y%m%dT%H%M%SZ>-<6 hex>`. */
const BATCH = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;
const UNIT = /^(events|identity_edges)\/\d{4}-\d{2}-\d{2}$/;
const STALE_UNIT = /(?:events|identity_edges)\/\d{4}-\d{2}-\d{2}/g;

/** Params after validation, with the default action filled in. */
export interface GdprRequest {
  action: "run" | "plan" | "abort";
  batch: string | undefined;
}

/** Validates params. Throws on bad input. */
export function gdprParams(params: unknown): GdprRequest {
  const p = (params ?? {}) as Record<string, unknown>;
  if (typeof p !== "object" || Array.isArray(p)) throw new Error("params must be an object");
  const unknown = Object.keys(p).filter((k) => !PARAM_KEYS.has(k));
  if (unknown.length > 0) throw new Error(`unknown params: ${unknown.join(", ")}`);
  const action = p.action ?? "run";
  if (typeof action !== "string" || !ACTIONS.has(action)) {
    throw new Error("action must be run, plan or abort");
  }
  if (p.batch !== undefined && (typeof p.batch !== "string" || !BATCH.test(p.batch))) {
    throw new Error("batch must be a batch ID as plan prints it (YYYYMMDDTHHMMSSZ-xxxxxx)");
  }
  if (action === "abort" && p.batch === undefined) throw new Error("abort needs batch");
  if (action === "plan" && p.batch !== undefined) throw new Error("plan takes no batch");
  return { action: action as GdprRequest["action"], batch: p.batch as string | undefined };
}

/** `hapsu-cleanup gdpr <action> ...`. Arguments are batch IDs, unit keys and table names only. */
export function gdprCommand(action: string, ...args: string[]): JobCommand {
  return { job: "gdpr", args: [action, ...args] };
}

/** Reads the plan report (already validated by the job) and rejects anything unexpected. */
export function readPlan(report: JobReport): GdprPlan {
  const status = report.status;
  if (status === "empty") return { status, batchId: undefined, units: [], tables: [] };
  if (status !== "planned" && status !== "resumed") {
    throw new Error(`plan reported status ${String(status)}`);
  }
  const batchId = report.batch_id;
  if (typeof batchId !== "string" || !BATCH.test(batchId)) {
    throw new Error("plan reported no valid batch_id");
  }
  const units = report.units;
  if (!Array.isArray(units) || !units.every((u) => typeof u === "string" && UNIT.test(u))) {
    throw new Error("plan reported malformed units");
  }
  const tables = report.tables;
  if (!Array.isArray(tables) || !tables.every((t) => typeof t === "string")) {
    throw new Error("plan reported malformed tables");
  }
  return { status, batchId, units: units as string[], tables: tables as string[] };
}

/** A commit that found partitions changed since they were rewritten (the job's StalePrepare). */
export function isStalePrepare(report: JobReport): boolean {
  return report.ok === false && typeof report.error === "string"
    ? report.error.startsWith("StalePrepare:")
    : false;
}

/** The units a StalePrepare error lists, restricted to `table`. */
export function staleUnits(report: JobReport, table: string): string[] {
  const error = typeof report.error === "string" ? report.error : "";
  const units = [...new Set(error.match(STALE_UNIT) ?? [])];
  return units.filter((u) => u.startsWith(`${table}/`));
}

type JsonObject = { [key: string]: Json };

function isObject(value: Json | undefined): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function pick(value: JsonObject, keys: string[]): JsonObject {
  const out: JsonObject = {};
  for (const key of keys) if (value[key] !== undefined) out[key] = value[key] as Json;
  return out;
}

const REPORT_KEYS = ["job", "action", "ok", "status", "batch_id", "error"];

/** Compaction per table: the state before, after, and whether it was put back. */
function compactionSummary(value: Json | undefined): JsonObject | undefined {
  if (!isObject(value)) return undefined;
  const out: JsonObject = {};
  for (const [table, record] of Object.entries(value)) {
    if (!isObject(record)) continue;
    const state = (r: Json | undefined) => (isObject(r) ? (r.state ?? null) : null);
    out[table] = {
      before: state(record.before),
      after: state(record.after),
      restored: record.restored ?? null,
    };
  }
  return out;
}

/** The plan step's persisted output: what later steps need, plus counts. */
export function summarizePlan(report: JobReport): JobReport {
  return {
    ok: report.ok,
    ...pick(report, [
      ...REPORT_KEYS,
      "phase",
      "eligible_through_day",
      "requests",
      "targets",
      "conflicts",
      "unit_count",
      "tables",
      "units",
      "stale_requests_removed",
      "carry_over_waiting",
    ]),
  };
}

/**
 * The finalize step's persisted output. The full report (per-partition counts, request IDs,
 * conflict tombstones) is in R2 at `batches/<batch>/report.json`; the step keeps totals only.
 */
export function summarizeFinalize(report: JobReport): JobReport {
  const out: JobReport = { ok: report.ok, ...pick(report, REPORT_KEYS) };
  const full = report.report;
  if (!isObject(full)) return out;
  const tables: JsonObject = {};
  if (isObject(full.tables)) {
    for (const [table, value] of Object.entries(full.tables)) {
      if (!isObject(value)) continue;
      tables[table] = pick(value, [
        "partitions_scanned",
        "rows_deleted",
        "rows_tombstoned",
        "files_rewritten",
        "files_removed",
        "bytes_read",
        "bytes_rewritten",
      ]);
      if (isObject(value.commit)) {
        (tables[table] as JsonObject).commit = pick(value.commit, [
          "snapshot_id",
          "commit_ms",
          "attempts",
          "snap_changed",
        ]);
      }
    }
  }
  out.summary = {
    ...pick(full, ["conflicts", "carry_over", "peak_memory_mb", "units", "duration_ms"]),
    requests: Array.isArray(full.requests) ? full.requests.length : 0,
    deferred_partitions: Array.isArray(full.deferred) ? full.deferred.length : 0,
    reingested_partitions: Array.isArray(full.reingested_after_deletion)
      ? full.reingested_after_deletion.length
      : 0,
    tables,
    compaction: compactionSummary(full.compaction) ?? null,
  };
  return out;
}

export function summarizeAbort(report: JobReport): JobReport {
  const out: JobReport = { ok: report.ok, ...pick(report, [...REPORT_KEYS, "orphans_removed"]) };
  const compaction = compactionSummary(report.compaction);
  if (compaction) out.compaction = compaction;
  return out;
}

/**
 * The pause step's rollback: abort the batch (remove uncommitted replacement files, put
 * compaction back to its saved setting), then stop the container. Workflows runs it when the
 * instance fails after pause started (any unit's terminal failure, retries exhausted, an
 * uncaught error) and on `wrangler workflows instances terminate --rollback`. A failed or
 * `ok: false` abort throws, so ABORT_ROLLBACK_CONFIG retries it.
 */
export async function abortInRollback(runner: JobRunner, batchId: string): Promise<void> {
  try {
    // A fresh container: the forward run's container was stopped, or holds a killed attempt.
    const result = await runJobAttempt(
      runner,
      "abort (rollback)",
      gdprCommand("abort", "--batch", batchId),
      ABORT_POLICY.timeoutMs,
      1,
      { acceptFailure: () => true, summarize: summarizeAbort, freshContainer: true },
    );
    if (result.kind !== "ok") {
      const reason = result.kind === "accepted" ? String(result.report.error) : result.reason;
      log("cleanup.gdpr.abort_failed", { batch: batchId, reason });
      throw new Error(`abort of ${batchId} failed: ${reason}`);
    }
    log("cleanup.gdpr.aborted", { batch: batchId, report: result.report });
  } finally {
    try {
      await runner.stop();
    } catch (error) {
      log("cleanup.container.stop_failed", { error: String(error) });
    }
  }
}

/** What a GDPR instance returns. Counts and IDs of the batch only. */
export interface GdprOutput {
  action: "run" | "plan" | "abort";
  status: string;
  batchId?: string;
  units?: number;
  finalize?: JobReport;
  abort?: JobReport;
}

/**
 * Weekly GDPR batch delete (brief 6.4): the job's units as durable steps in the instance's
 * own container, in the job's order (container/README.md "Units"):
 *
 *   plan -> pause -> rewrite <unit> (one step each) -> commit events -> commit identity_edges
 *   -> finalize, then stop the container.
 *
 * Step names are fixed by the batch's units ("rewrite events/2026-01-01"), so a resumed
 * instance replays finished steps from their stored results. Compaction: once pause has
 * started, finalize restores it on success, and on every failure the pause step's rollback
 * runs `gdpr abort`. The batch stays open after an abort; the next plan resumes it.
 */
export class GdprWorkflow extends WorkflowEntrypoint<Env, GdprParams> {
  async run(event: Readonly<WorkflowEvent<GdprParams>>, step: WorkflowStep): Promise<GdprOutput> {
    let params: GdprRequest;
    try {
      params = gdprParams(event.payload);
    } catch (error) {
      const message = `invalid params: ${(error as Error).message}`;
      log("cleanup.workflow.failed", { instanceId: event.instanceId, error: message });
      throw new NonRetryableError(message);
    }
    // Code outside steps reruns when the instance resumes, so this line can repeat.
    log("cleanup.workflow.start", {
      instanceId: event.instanceId,
      job: "gdpr",
      action: params.action,
      batch: params.batch,
    });
    const runner = this.env.GDPR_CONTAINER.getByName(event.instanceId);
    try {
      const output = await runGdpr(step, runner, params);
      log("cleanup.workflow.done", { instanceId: event.instanceId, ok: true, ...output });
      return output;
    } catch (error) {
      log("cleanup.workflow.failed", { instanceId: event.instanceId, error: String(error) });
      throw error;
    } finally {
      await stopContainerStep(step, runner);
    }
  }
}

/** The steps of one GDPR instance (module functions, so tests can drive `run` directly). */
async function runGdpr(
  step: WorkflowStep,
  runner: JobRunner,
  params: GdprRequest,
): Promise<GdprOutput> {
  if (params.action === "abort") {
    const batch = params.batch as string;
    const result = await runJobStep(
      step,
      runner,
      "abort",
      gdprCommand("abort", "--batch", batch),
      ABORT_POLICY,
      { summarize: summarizeAbort },
    );
    return { action: "abort", status: "aborted", batchId: batch, abort: result.report };
  }

  const planned = await runJobStep(step, runner, "plan", gdprCommand("plan"), PLAN_POLICY, {
    summarize: summarizePlan,
  });
  let plan: GdprPlan;
  try {
    plan = readPlan(planned.report);
  } catch (error) {
    throw new NonRetryableError((error as Error).message);
  }
  if (plan.status === "empty" || plan.batchId === undefined) {
    return { action: params.action, status: "empty" };
  }
  const batch = plan.batchId;
  const base = { action: params.action, batchId: batch, units: plan.units.length };
  // Nothing is touched before these checks, so failing here needs no abort.
  if (params.batch !== undefined && params.batch !== batch) {
    throw new NonRetryableError(`the open batch is ${batch}, not ${params.batch}`);
  }
  if (params.action === "plan") return { ...base, status: plan.status };
  if (plan.units.length > MAX_UNITS) {
    throw new NonRetryableError(
      `batch ${batch} has ${plan.units.length} units, more than one instance runs (${MAX_UNITS})`,
    );
  }

  await runJobStep(step, runner, "pause", gdprCommand("pause", "--batch", batch), PAUSE_POLICY, {
    rollback: { handler: () => abortInRollback(runner, batch), config: ABORT_ROLLBACK_CONFIG },
  });
  for (const unit of plan.units) {
    await rewriteStep(step, runner, batch, unit, 0);
  }
  for (const table of TABLE_ORDER) {
    if (plan.tables.includes(table)) await commitSteps(step, runner, batch, table);
  }
  const finalized = await runJobStep(
    step,
    runner,
    "finalize",
    gdprCommand("finalize", "--batch", batch),
    FINALIZE_POLICY,
    { summarize: summarizeFinalize },
  );
  return { ...base, status: "finalized", finalize: finalized.report };
}

function rewriteStep(
  step: WorkflowStep,
  runner: JobRunner,
  batch: string,
  unit: string,
  round: number,
): Promise<JobStepResult> {
  return runJobStep(
    step,
    runner,
    round === 0 ? `rewrite ${unit}` : `rewrite ${unit} (stale ${round})`,
    gdprCommand("rewrite", "--batch", batch, "--unit", unit),
    REWRITE_POLICY,
  );
}

/**
 * One table's phase 2. A lost race is retried inside the job; when it reports StalePrepare
 * (a partition changed since it was rewritten), rewrite the listed units and commit again,
 * at most MAX_STALE_ROUNDS times. Any other failure is terminal.
 */
async function commitSteps(
  step: WorkflowStep,
  runner: JobRunner,
  batch: string,
  table: string,
): Promise<JobStepResult> {
  for (let round = 0; ; round++) {
    const result = await runJobStep(
      step,
      runner,
      round === 0 ? `commit ${table}` : `commit ${table} (stale ${round})`,
      gdprCommand("commit", "--batch", batch, "--table", table),
      COMMIT_POLICY,
      { acceptFailure: isStalePrepare },
    );
    if (result.report.ok) return result;
    const units = staleUnits(result.report, table);
    if (units.length === 0 || round >= MAX_STALE_ROUNDS) {
      throw new NonRetryableError(
        `commit ${table}: partitions still changing after ${round + 1} attempts: ${String(result.report.error)}`,
      );
    }
    for (const unit of units) await rewriteStep(step, runner, batch, unit, round + 1);
  }
}

/**
 * The scheduled TTL instance's last step: start this week's GDPR run (decision 10: same
 * schedule, after TTL). Runs after TTL's container is stopped, so the two never commit to the
 * same tables at once. The child ID derives from the TTL instance, so a retried or replayed
 * step finds the instance it already created instead of starting a second one.
 */
export async function startGdprStep(
  step: WorkflowStep,
  env: Env,
  ttlInstanceId: string,
): Promise<{ id: string; created: boolean }> {
  const id = `gdpr-${ttlInstanceId}`.slice(0, 100);
  return step.do(
    "start gdpr",
    { retries: { limit: 5, delay: "30 seconds", backoff: "exponential" }, timeout: "2 minutes" },
    async () => {
      try {
        const existing = await env.GDPR_WORKFLOW.get(id);
        return { id: existing.id, created: false };
      } catch {
        // Not created yet. A create that fails for another reason throws and is retried.
      }
      const instance = await env.GDPR_WORKFLOW.create({ id, params: {} });
      return { id: instance.id, created: true };
    },
  );
}
