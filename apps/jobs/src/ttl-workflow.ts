import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Env } from "./env.ts";
import { startGdprStep } from "./gdpr-workflow.ts";
import type { JobCommand, JobStepResult } from "./jobs.ts";
import { log } from "./log.ts";
import {
  DEFAULT_JOB_STEP_POLICY,
  freshStubRunner,
  type JobStepPolicy,
  runJobStep,
  stopContainerStep,
} from "./run-job.ts";

/**
 * Instance params. Nothing secret goes here: Workflows persists params.
 *
 * The weekly run is started by the Workflow's own `schedules` (wrangler.jsonc), which carries
 * no params, so the defaults are the real run: no params means "drop what is past retention".
 * A dry run must be asked for explicitly:
 * `wrangler workflows trigger hapsu-jobs-ttl '{"dryRun":true}'`.
 */
export interface TtlParams {
  dryRun?: boolean;
  /** UTC date to count from, YYYY-MM-DD. Defaults to the schedule's trigger date, else the instance's creation date. */
  asOf?: string;
  retentionDays?: number;
  tables?: string[];
}

/** The parts of a Workflow event that decide the command. */
export type TtlEventInfo = Pick<WorkflowEvent<TtlParams>, "timestamp" | "schedule">;

/** Metadata-only and ~10 s of work; the rest of the budget covers a cold container start. */
export const TTL_STEP_POLICY: JobStepPolicy = DEFAULT_JOB_STEP_POLICY;

const PARAM_KEYS = new Set(["dryRun", "asOf", "retentionDays", "tables"]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TABLE = /^[a-z_][a-z0-9_]{0,63}$/;

/** Validates params and builds the `hapsu-jobs ttl` command. Throws on bad input. */
export function ttlCommand(params: unknown, event: TtlEventInfo): JobCommand {
  const p = (params ?? {}) as Record<string, unknown>;
  if (typeof p !== "object" || Array.isArray(p)) throw new Error("params must be an object");
  const unknown = Object.keys(p).filter((k) => !PARAM_KEYS.has(k));
  if (unknown.length > 0) throw new Error(`unknown params: ${unknown.join(", ")}`);
  if (p.dryRun !== undefined && typeof p.dryRun !== "boolean")
    throw new Error("dryRun must be a boolean");
  // Fixed per instance, so a retry or resume after midnight keeps the same cutoff.
  const counted = event.schedule ? new Date(event.schedule.scheduledTime) : event.timestamp;
  const asOf = p.asOf ?? counted.toISOString().slice(0, 10);
  if (typeof asOf !== "string" || !DATE.test(asOf) || Number.isNaN(Date.parse(asOf))) {
    throw new Error("asOf must be YYYY-MM-DD");
  }
  const args = [];
  if (p.dryRun === true) args.push("--dry-run");
  args.push("--as-of", asOf);
  if (p.retentionDays !== undefined) {
    if (!Number.isInteger(p.retentionDays) || (p.retentionDays as number) < 1) {
      throw new Error("retentionDays must be an integer of at least 1");
    }
    args.push("--retention-days", String(p.retentionDays));
  }
  if (p.tables !== undefined) {
    if (!Array.isArray(p.tables) || p.tables.length === 0)
      throw new Error("tables must be a non-empty array");
    for (const table of p.tables) {
      if (typeof table !== "string" || !TABLE.test(table))
        throw new Error(`invalid table name: ${String(table)}`);
      args.push("--table", table);
    }
  }
  return { job: "ttl", args };
}

/**
 * Weekly TTL (brief 6.4): one job step in the instance's own container, then the container is
 * stopped. Scheduled instances get platform-assigned IDs, so a duplicate firing is a second
 * instance; it runs in its own container (one Durable Object per instance) and the job's
 * idempotence makes it report `noop`.
 *
 * A scheduled instance then starts the week's GDPR Workflow (src/gdpr-workflow.ts) as its last
 * step, also when TTL failed. Manual instances never do; trigger GDPR separately.
 */
export class TtlWorkflow extends WorkflowEntrypoint<Env, TtlParams> {
  async run(event: Readonly<WorkflowEvent<TtlParams>>, step: WorkflowStep): Promise<JobStepResult> {
    let command: JobCommand;
    try {
      command = ttlCommand(event.payload, event);
    } catch (error) {
      const message = `invalid params: ${(error as Error).message}`;
      log("jobs.workflow.failed", { instanceId: event.instanceId, error: message });
      throw new NonRetryableError(message);
    }
    // Code outside steps reruns when the instance resumes, so these two lines can repeat.
    log("jobs.workflow.start", {
      instanceId: event.instanceId,
      trigger: event.schedule ? "schedule" : "manual",
      cron: event.schedule?.cron,
      job: command.job,
      args: command.args,
    });
    const runner = freshStubRunner(() => this.env.JOBS_CONTAINER.getByName(event.instanceId));
    let result: JobStepResult;
    try {
      result = await runJobStep(step, runner, "ttl", command, TTL_STEP_POLICY);
      log("jobs.workflow.done", {
        instanceId: event.instanceId,
        ok: true,
        report: result.report,
      });
    } catch (error) {
      log("jobs.workflow.failed", { instanceId: event.instanceId, error: String(error) });
      throw error;
    } finally {
      await stopContainerStep(step, runner);
      // A failed TTL committed nothing (the job fails before committing, or its commit did not
      // land), so it is no reason to skip the GDPR run. A failure to start GDPR fails this
      // instance too, so it is not hidden; both failures are logged.
      if (event.schedule) await startGdpr(step, this.env, event.instanceId);
    }
    return result;
  }
}

async function startGdpr(step: WorkflowStep, env: Env, instanceId: string): Promise<void> {
  try {
    const gdpr = await startGdprStep(step, env, instanceId);
    log("jobs.gdpr.started", { instanceId, gdprInstanceId: gdpr.id, created: gdpr.created });
  } catch (error) {
    log("jobs.gdpr.start_failed", { instanceId, error: String(error) });
    throw error;
  }
}
