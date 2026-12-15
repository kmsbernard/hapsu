import {
  type WorkflowDelayDuration,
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
  freshStubRunner,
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
 *   wrangler workflows trigger hapsu-jobs-gdpr '{"action":"plan"}'
 *       preview (`gdpr plan --dry-run`): what a real plan would claim, resolve, rewrite and
 *       defer, in counts. Read-only: takes no lease, writes nothing to R2 or the catalog.
 *   wrangler workflows trigger hapsu-jobs-gdpr '{"action":"claim"}'
 *       a real plan, then stop: claims the queue into a batch (or reports the open one), puts
 *       back compaction an abandoned batch left disabled, releases the lease. The next run
 *       resumes the batch it opened.
 *   wrangler workflows trigger hapsu-jobs-gdpr '{"batch":"20261129T183700Z-a1b2c3"}'
 *       a real run that refuses to touch anything unless the open batch is that one.
 *   wrangler workflows trigger hapsu-jobs-gdpr '{"action":"abort","batch":"..."}'
 *       remove the batch's uncommitted files and restore compaction; it stays open. Refused
 *       while another run holds the lease.
 *   wrangler workflows trigger hapsu-jobs-gdpr '{"action":"status"}'
 *       read-only: open batch, lease holder and expiry, compaction now versus saved, queue.
 *   wrangler workflows trigger hapsu-jobs-gdpr '{"action":"restore-compaction"}'
 *       put back compaction an abandoned batch left disabled. Refused while a run holds the lease.
 *
 * Every unit that changes anything runs under the job's lease (container/README.md "Lease"),
 * owned by this instance's ID: a second instance is refused, a retried step continues.
 */
export interface GdprParams {
  action?: GdprAction;
  batch?: string;
}

export type GdprAction = "run" | "plan" | "claim" | "abort" | "status" | "restore-compaction";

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
 * Bounded wait when a history import holds the shared lease (`lease.kind === "import"`):
 * 1 min × 30 = 30 min (brief 6.4 / 6.9, remote-posthog-import design §3.8).
 * Non-import lease conflicts (e.g. another GDPR run) stay terminal immediately.
 */
export const IMPORT_LEASE_WAIT_DELAY: WorkflowDelayDuration = "1 minute";
export const MAX_IMPORT_LEASE_WAITS = 30;
/**
 * Most units one instance takes on. Workflows allows 10,000 steps per instance by default
 * (Workers Paid; `limits.steps` raises it to 25,000); a run uses one step per unit plus about
 * a dozen (plan, pause, commits, finalize, stop), up to MAX_IMPORT_LEASE_WAITS wait+plan pairs
 * when an import holds the lease, and up to MAX_STALE_ROUNDS re-rewrites of the units a commit
 * lists as stale. A year of daily partitions over both tables is ~732.
 */
// Retries of the same step do not consume new steps; stale rewrites and import-lease waits do.
// Reserve all four rewrite rounds, two tables' four commit rounds, import-lease wait/plan pairs,
// and fixed/cleanup steps.
export const MAX_UNITS = Math.floor(
  (10_000 - 16 - 2 * MAX_IMPORT_LEASE_WAITS) / (1 + MAX_STALE_ROUNDS),
);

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
/** Reads a few small objects and the compaction settings (status), or writes the lease (release). */
export const STATUS_POLICY: JobStepPolicy = DEFAULT_JOB_STEP_POLICY;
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
const ACTIONS = new Set<string>(["run", "plan", "claim", "abort", "status", "restore-compaction"]);
/** Actions that act on no particular batch. */
const NO_BATCH = new Set<string>(["plan", "claim", "status", "restore-compaction"]);
/** `gdpr.plan` names batches `<now:%Y%m%dT%H%M%SZ>-<6 hex>`. */
const BATCH = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;
const UNIT = /^(events|identity_edges)\/\d{4}-\d{2}-\d{2}$/;
/** The job's lease owner rule (gdpr_lease.OWNER_PATTERN), which Workflows instance IDs meet. */
const OWNER = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/;

/** Params after validation, with the default action filled in. */
export interface GdprRequest {
  action: GdprAction;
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
    throw new Error(`action must be one of ${[...ACTIONS].join(", ")}`);
  }
  if (p.batch !== undefined && (typeof p.batch !== "string" || !BATCH.test(p.batch))) {
    throw new Error("batch must be a batch ID as plan prints it (YYYYMMDDTHHMMSSZ-xxxxxx)");
  }
  if (action === "abort" && p.batch === undefined) throw new Error("abort needs batch");
  if (NO_BATCH.has(action) && p.batch !== undefined) throw new Error(`${action} takes no batch`);
  return { action: action as GdprAction, batch: p.batch as string | undefined };
}

/** The lease owner for this instance's units: its instance ID. Throws if the job would refuse it. */
export function leaseOwner(instanceId: string): string {
  if (!OWNER.test(instanceId)) {
    throw new Error("instance ID is not a valid lease owner (1-100 letters, digits, - or _)");
  }
  return instanceId;
}

/** `hapsu-jobs gdpr <action> ...`. Arguments are batch IDs, unit keys and table names only. */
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

/**
 * A commit that found partitions changed since they were rewritten (the job's StalePrepare):
 * `status: "stale"` with the units in `stale_units`. The `error` text is for people only.
 */
export function isStalePrepare(report: JobReport): boolean {
  return report.ok === false && report.status === "stale" && Array.isArray(report.stale_units);
}

/**
 * A `plan` refused because a history import holds the shared lease: `ok: false`,
 * `error_code: "lease_busy"`, and `lease.kind === "import"`. Other lease conflicts (another
 * GDPR run, `lease_lost`, missing/unknown lease metadata) stay terminal immediately.
 */
export function isImportLeaseBusy(report: JobReport): boolean {
  return (
    report.ok === false &&
    report.error_code === "lease_busy" &&
    isObject(report.lease) &&
    report.lease.kind === "import"
  );
}

/** The units the report's `stale_units` lists, restricted to `table`. Rejects malformed entries. */
export function staleUnits(report: JobReport, table: string): string[] {
  const units = Array.isArray(report.stale_units) ? report.stale_units : [];
  if (!units.every((u) => typeof u === "string" && UNIT.test(u))) {
    throw new Error("commit reported malformed stale_units");
  }
  return [...new Set(units as string[])].filter((u) => u.startsWith(`${table}/`));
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

const REPORT_KEYS = ["job", "action", "ok", "status", "batch_id", "error", "error_code"];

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

const PLAN_LOG_KEYS = [
  ...REPORT_KEYS,
  "phase",
  "eligible_through_day",
  "requests",
  "targets",
  "conflicts",
  "unit_count",
  "tables",
  "stale_requests_removed",
  "carry_over_waiting",
  "lease",
];

/** The plan step's persisted output: what later steps need, plus counts. */
export function summarizePlan(report: JobReport): JobReport {
  return {
    ok: report.ok,
    ...pick(report, [...PLAN_LOG_KEYS, "units"]),
  };
}

/**
 * The plan step's log summary: counts and scalar fields only, without the `units` list
 * (up to MAX_UNITS strings, which would bloat a single log line past 64 KiB).
 */
export function summarizePlanForLog(report: JobReport): JobReport {
  const out: JobReport = { ok: report.ok, ...pick(report, PLAN_LOG_KEYS) };
  if (Array.isArray(report.units) && out.unit_count === undefined) {
    out.unit_count = report.units.length;
  }
  return out;
}

/**
 * The commit step's log summary: replaces a potentially large `stale_units` list with its
 * count and caps `error`, while keeping all scalar fields. The step's persisted output still
 * carries `stale_units` for `staleUnits()`.
 */
export function summarizeCommitForLog(report: JobReport): JobReport {
  const { stale_units, ...rest } = report;
  const out: JobReport = { ...rest, ok: report.ok };
  if (Array.isArray(stale_units)) out.stale_unit_count = stale_units.length;
  if (typeof out.error === "string" && out.error.length > 500) {
    out.error = `${out.error.slice(0, 500)}...`;
  }
  return out;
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
          "catalog_commit_attempts",
          "internal_retries",
          "internal_conflicts",
          "catalog_commit_ms",
          "commit_phase_ms",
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
  const out: JobReport = {
    ok: report.ok,
    ...pick(report, [...REPORT_KEYS, "orphans_removed", "lease"]),
  };
  const compaction = compactionSummary(report.compaction);
  if (compaction) out.compaction = compaction;
  return out;
}

/**
 * The preview's persisted output: counts, days and sizes. The request IDs it would claim stay
 * out of step output, as everywhere else (they are in R2 once claimed).
 */
export function summarizePreview(report: JobReport): JobReport {
  const out: JobReport = {
    ok: report.ok,
    ...pick(report, [
      ...REPORT_KEYS,
      "dry_run",
      "refused_by_lease",
      "lease",
      "phase",
      "eligible_through_day",
      "requests",
      "carried_requests",
      "carry_over_ready",
      "carry_over_waiting",
      "stale_requests_in_queue",
      "unplanned_batch_dropped",
      "targets",
      "anonymous_ids",
      "conflicts",
      "unit_count",
      "tables",
      "files_to_read",
      "bytes_to_read",
      "files_to_rewrite_at_most",
      "bytes_to_rewrite_at_most",
      "deferred_partitions",
      "compaction",
    ]),
  };
  if (Array.isArray(report.units)) out.units_remaining = report.units.length;
  return out;
}

/** `gdpr status` prints counts, states and batch IDs only; kept as the job printed it. */
export function summarizeStatus(report: JobReport): JobReport {
  return {
    ok: report.ok,
    ...pick(report, [
      ...REPORT_KEYS,
      "open_batch",
      "lease",
      "compaction",
      "queue",
      "carry_over",
      "batches_done",
    ]),
  };
}

export function summarizeRestore(report: JobReport): JobReport {
  return {
    ok: report.ok,
    ...pick(report, [...REPORT_KEYS, "compaction", "lease_taken_over_from"]),
  };
}

/**
 * The pause step's rollback: abort the batch (remove uncommitted replacement files, put
 * compaction back to its saved setting), then stop the container. Workflows runs it when the
 * instance fails after pause started (any unit's terminal failure, retries exhausted, an
 * uncaught error) and on `wrangler workflows instances terminate --rollback`. A failed or
 * `ok: false` abort throws, so ABORT_ROLLBACK_CONFIG retries it.
 *
 * Ownership: the abort runs with `--rollback --owner <this instance>`, so the job acts only
 * while this instance still owns the lease. If another run has taken it (this instance was
 * refused, or stalled past its lease), the batch is that run's now: the job touches nothing and
 * answers `not_owner`, which ends the rollback without a retry.
 */
export async function abortInRollback(
  runner: JobRunner,
  batchId: string,
  owner: string,
): Promise<void> {
  try {
    // A fresh container: the forward run's container was stopped, or holds a killed attempt.
    const result = await runJobAttempt(
      runner,
      "abort (rollback)",
      gdprCommand("abort", "--batch", batchId, "--owner", owner, "--rollback"),
      ABORT_POLICY.timeoutMs,
      1,
      { acceptFailure: () => true, summarize: summarizeAbort, freshContainer: true },
    );
    if (result.kind !== "ok") {
      const reason = result.kind === "accepted" ? String(result.report.error) : result.reason;
      log("jobs.gdpr.abort_failed", { batch: batchId, reason });
      throw new Error(`abort of ${batchId} failed: ${reason}`);
    }
    if (result.report.status === "not_owner") {
      log("jobs.gdpr.abort_skipped_not_owner", { batch: batchId, report: result.report });
      return;
    }
    if (result.report.status === "quarantined") {
      log("jobs.gdpr.commit_quarantined", { batch: batchId, report: result.report });
      return; // plan reconciles the catalog before any file GC or compaction restoration
    }
    log("jobs.gdpr.aborted", { instanceId: owner, batch: batchId, report: result.report });
  } finally {
    try {
      await runner.stop();
    } catch (error) {
      log("jobs.container.stop_failed", { error: String(error) });
    }
  }
}

/** What a GDPR instance returns. Counts and IDs of the batch only. */
export interface GdprOutput {
  action: GdprAction;
  status: string;
  batchId?: string;
  units?: number;
  finalize?: JobReport;
  abort?: JobReport;
  /** `plan` (preview), `status` and `restore-compaction`: the job's summarized report. */
  report?: JobReport;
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
 * runs `gdpr abort --rollback`. The batch stays open after an abort; the next plan resumes it.
 *
 * Mutual exclusion is the job's lease, owned by this instance's ID (`--owner`), not the
 * Workflow's concurrency limit: plan takes it — waiting up to `MAX_IMPORT_LEASE_WAITS ×
 * IMPORT_LEASE_WAIT_DELAY` via durable `step.sleep` if a history import holds the lease
 * (`lease.kind === "import"`), and failing immediately for any other live holder (such as
 * another GDPR run). Manual operator actions (`abort`, `restore-compaction`) also fail
 * immediately while any run holds the lease. Every later unit continues the lease (taken by
 * another instance meanwhile: that unit fails, terminal, and the rollback's abort finds
 * `not_owner` and touches nothing); finalize and abort release it. Paths that end after plan
 * without either release it with `gdpr release`.
 */
export class GdprWorkflow extends WorkflowEntrypoint<Env, GdprParams> {
  async run(event: Readonly<WorkflowEvent<GdprParams>>, step: WorkflowStep): Promise<GdprOutput> {
    let params: GdprRequest;
    let owner: string;
    try {
      params = gdprParams(event.payload);
      owner = leaseOwner(event.instanceId);
    } catch (error) {
      const message = `invalid params: ${(error as Error).message}`;
      log("jobs.workflow.failed", { instanceId: event.instanceId, error: message });
      throw new NonRetryableError(message);
    }
    // Code outside steps reruns when the instance resumes, so this line can repeat.
    log("jobs.workflow.start", {
      instanceId: event.instanceId,
      job: "gdpr",
      action: params.action,
      batch: params.batch,
    });
    const runner = freshStubRunner(() => this.env.GDPR_CONTAINER.getByName(event.instanceId));
    try {
      const output = await runGdpr(step, runner, params, owner);
      log("jobs.workflow.done", { instanceId: event.instanceId, ok: true, ...output });
      return output;
    } catch (error) {
      log("jobs.workflow.failed", { instanceId: event.instanceId, error: String(error) });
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
  owner: string,
): Promise<GdprOutput> {
  const lease = ["--owner", owner];
  if (params.action === "abort") {
    const batch = params.batch as string;
    const result = await runJobStep(
      step,
      runner,
      "abort",
      gdprCommand("abort", "--batch", batch, ...lease),
      ABORT_POLICY,
      { summarize: summarizeAbort },
    );
    return { action: "abort", status: "aborted", batchId: batch, abort: result.report };
  }
  if (params.action === "plan") {
    // The operator's preview: read-only, so it takes no lease and claims nothing.
    const result = await runJobStep(
      step,
      runner,
      "preview",
      gdprCommand("plan", "--dry-run"),
      PLAN_POLICY,
      { summarize: summarizePreview },
    );
    return { action: "plan", status: String(result.report.status), report: result.report };
  }
  if (params.action === "status") {
    const result = await runJobStep(step, runner, "status", gdprCommand("status"), STATUS_POLICY, {
      summarize: summarizeStatus,
    });
    return { action: "status", status: "ok", report: result.report };
  }
  if (params.action === "restore-compaction") {
    const result = await runJobStep(
      step,
      runner,
      "restore-compaction",
      gdprCommand("restore-compaction", ...lease),
      ABORT_POLICY,
      { summarize: summarizeRestore },
    );
    return {
      action: "restore-compaction",
      status: String(result.report.status),
      report: result.report,
    };
  }

  const planned = await planWithImportLeaseWait(step, runner, owner);
  let plan: GdprPlan;
  try {
    plan = readPlan(planned.report);
  } catch (error) {
    await releaseStep(step, runner, owner);
    throw new NonRetryableError((error as Error).message);
  }
  if (plan.status === "empty" || plan.batchId === undefined) {
    return { action: params.action, status: "empty" }; // plan released the lease
  }
  const batch = plan.batchId;
  const base = { action: params.action, batchId: batch, units: plan.units.length };
  // Nothing is touched before these checks, so failing here needs no abort; the lease that
  // plan took is given back so the next run need not wait for it to expire.
  if (params.batch !== undefined && params.batch !== batch) {
    await releaseStep(step, runner, owner);
    throw new NonRetryableError(`the open batch is ${batch}, not ${params.batch}`);
  }
  if (params.action === "claim") {
    await releaseStep(step, runner, owner);
    return { ...base, status: plan.status };
  }
  if (plan.units.length > MAX_UNITS) {
    await releaseStep(step, runner, owner);
    throw new NonRetryableError(
      `batch ${batch} has ${plan.units.length} units, more than one instance runs (${MAX_UNITS})`,
    );
  }

  await runJobStep(
    step,
    runner,
    "pause",
    gdprCommand("pause", "--batch", batch, ...lease),
    PAUSE_POLICY,
    {
      rollback: {
        handler: () => abortInRollback(runner, batch, owner),
        config: ABORT_ROLLBACK_CONFIG,
      },
    },
  );
  for (const unit of plan.units) {
    await rewriteStep(step, runner, batch, unit, 0, owner);
  }
  for (const table of TABLE_ORDER) {
    if (plan.tables.includes(table)) await commitSteps(step, runner, batch, table, owner);
  }
  const finalized = await runJobStep(
    step,
    runner,
    "finalize",
    gdprCommand("finalize", "--batch", batch, ...lease),
    FINALIZE_POLICY,
    { summarize: summarizeFinalize },
  );
  return { ...base, status: "finalized", finalize: finalized.report };
}

/**
 * Runs `gdpr plan`, waiting via durable `step.sleep` (bounded by `MAX_IMPORT_LEASE_WAITS ×
 * IMPORT_LEASE_WAIT_DELAY`) when a history import currently holds the shared lease
 * (`error_code === "lease_busy"` and `lease.kind === "import"`).
 *
 * Non-import lease conflicts (another GDPR run, missing/unknown lease metadata) are not
 * accepted and fail immediately as `NonRetryableError`. When the bound is exhausted, this
 * throws `NonRetryableError` without calling `gdpr release` (nothing was acquired) or
 * triggering `abort` rollback (`pause` has not started).
 */
async function planWithImportLeaseWait(
  step: WorkflowStep,
  runner: JobRunner,
  owner: string,
): Promise<JobStepResult> {
  const lease = ["--owner", owner];
  for (let wait = 0; ; wait++) {
    const stepName = wait === 0 ? "plan" : `plan (wait ${wait})`;
    const planned = await runJobStep(
      step,
      runner,
      stepName,
      gdprCommand("plan", ...lease),
      PLAN_POLICY,
      {
        acceptFailure: isImportLeaseBusy,
        summarize: summarizePlan,
        summarizeLog: summarizePlanForLog,
      },
    );
    if (planned.report.ok) return planned;
    if (wait >= MAX_IMPORT_LEASE_WAITS) {
      throw new NonRetryableError(
        `plan: [lease_busy] ${String(planned.report.error ?? "import holds the lease")} (waited ${MAX_IMPORT_LEASE_WAITS} × ${IMPORT_LEASE_WAIT_DELAY})`,
      );
    }
    log("jobs.gdpr.import_lease_wait", {
      instanceId: owner,
      wait: wait + 1,
      maxWaits: MAX_IMPORT_LEASE_WAITS,
      delay: IMPORT_LEASE_WAIT_DELAY,
      lease: planned.report.lease,
    });
    await step.sleep(`wait for import lease (${wait + 1})`, IMPORT_LEASE_WAIT_DELAY);
  }
}

/**
 * `gdpr release`: give back this instance's lease on a path that ends without finalize or
 * abort. Best effort: a failure is logged, not thrown (it must not hide why the run ends), and
 * the lease then expires by itself after HAPSU_GDPR_LEASE_SECONDS.
 */
async function releaseStep(step: WorkflowStep, runner: JobRunner, owner: string): Promise<void> {
  try {
    await runJobStep(
      step,
      runner,
      "release",
      gdprCommand("release", "--owner", owner),
      STATUS_POLICY,
    );
  } catch (error) {
    log("jobs.gdpr.release_failed", { error: String(error) });
  }
}

function rewriteStep(
  step: WorkflowStep,
  runner: JobRunner,
  batch: string,
  unit: string,
  round: number,
  owner: string,
): Promise<JobStepResult> {
  return runJobStep(
    step,
    runner,
    round === 0 ? `rewrite ${unit}` : `rewrite ${unit} (stale ${round})`,
    gdprCommand("rewrite", "--batch", batch, "--unit", unit, "--owner", owner),
    REWRITE_POLICY,
  );
}

/**
 * One table's phase 2. A lost race is retried inside the job; when it reports StalePrepare
 * (`status: "stale"`, the partitions changed since they were rewritten, listed in
 * `stale_units`), rewrite those units and commit again, at most MAX_STALE_ROUNDS times.
 * Transient and unknown-commit failures retry the same durable step; other failures stop.
 */
async function commitSteps(
  step: WorkflowStep,
  runner: JobRunner,
  batch: string,
  table: string,
  owner: string,
): Promise<JobStepResult> {
  for (let round = 0; ; round++) {
    const result = await runJobStep(
      step,
      runner,
      round === 0 ? `commit ${table}` : `commit ${table} (stale ${round})`,
      gdprCommand("commit", "--batch", batch, "--table", table, "--owner", owner),
      COMMIT_POLICY,
      { acceptFailure: isStalePrepare, summarizeLog: summarizeCommitForLog },
    );
    if (result.report.ok) return result;
    let units: string[];
    try {
      units = staleUnits(result.report, table);
    } catch (error) {
      throw new NonRetryableError(`commit ${table}: ${(error as Error).message}`);
    }
    if (units.length === 0 || round >= MAX_STALE_ROUNDS) {
      throw new NonRetryableError(
        `commit ${table}: partitions still changing after ${round + 1} attempts: ${String(result.report.error)}`,
      );
    }
    for (const unit of units) await rewriteStep(step, runner, batch, unit, round + 1, owner);
  }
}

const CHILD_ID_PREFIX = "gdpr-";
/** 128 bits of SHA-256 (32 lowercase hex chars): collision-resistant and well within 100 chars. */
const CHILD_ID_HASH_HEX = 32;
/** Max readable hint length: `gdpr-` (5) + hint + `-` (1) + 32 hex <= 100. */
const CHILD_ID_MAX_HINT = 100 - CHILD_ID_PREFIX.length - 1 - CHILD_ID_HASH_HEX;

/**
 * Derives a valid, deterministic, collision-resistant GDPR Workflow instance ID from a
 * scheduled TTL instance ID.
 *
 * Cloudflare assigns Cron-triggered Workflow instances system IDs such as
 * `"37 18 * * SUN-1795977420000"`, which contain spaces and `*` and are rejected by
 * `Workflow.create({ id })` (`instance.invalid_id`) and `leaseOwner` (both require
 * `/^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/`). Hashing the raw parent ID ensures a retried or
 * replayed start step finds the same child without colliding across distinct parent IDs.
 */
export async function gdprChildInstanceId(ttlInstanceId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ttlInstanceId));
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, CHILD_ID_HASH_HEX);
  const hint = ttlInstanceId
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, CHILD_ID_MAX_HINT)
    .replace(/-+$/, "");
  return leaseOwner(hint ? `${CHILD_ID_PREFIX}${hint}-${hash}` : `${CHILD_ID_PREFIX}${hash}`);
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
  return step.do(
    "start gdpr",
    { retries: { limit: 5, delay: "30 seconds", backoff: "exponential" }, timeout: "2 minutes" },
    async () => {
      const id = await gdprChildInstanceId(ttlInstanceId);
      try {
        const existing = await env.GDPR_WORKFLOW.get(id);
        return { id: existing.id, created: false };
      } catch {
        // Not created yet. A create that fails for another reason throws and is retried.
      }
      try {
        const instance = await env.GDPR_WORKFLOW.create({ id, params: {} });
        return { id: instance.id, created: true };
      } catch (error) {
        if (/instance\.invalid_id|invalid id/i.test(String(error))) {
          throw new NonRetryableError(`invalid GDPR instance ID ${id}: ${String(error)}`);
        }
        throw error;
      }
    },
  );
}
