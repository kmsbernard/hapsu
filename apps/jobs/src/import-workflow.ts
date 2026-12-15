import {
  type WorkflowDelayDuration,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepRollbackConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Env } from "./env.ts";
import {
  addStageDetails,
  batchTag,
  exportStartStepName,
  exportStatusStepName,
  exportWaitStepName,
  fetchProfilesStepName,
  finalizeStepName,
  IMPORT_STEP_NAMES,
  type ImportParams,
  type ImportPlan,
  importFinalizeCommand,
  importLoadCommand,
  importPlanCommand,
  importReleaseCommand,
  importSecretProblem,
  leaseWaitStepName,
  loadStepName,
  MAX_PROFILE_RESTARTS,
  MAX_RATE_LIMIT_WAITS,
  mixpanelStageStepName,
  type ParsedStageReport,
  type PreparedBatch,
  type PreparedProfiles,
  type ProfileFetchProgress,
  parseExportIds,
  parseImportPlan,
  parsePreparedBatches,
  parseProfileProgress,
  parseProfileStageReport,
  parseStageReport,
  planStepName,
  profileMarkerStepName,
  rateLimitSleepSeconds,
  rateLimitWaitStepName,
  refreshLockStepName,
  type StageDetails,
  stageAdvanceProfileMarkerCommand,
  stageAdvanceWatermarkCommand,
  stageBatchCommand,
  stageCleanupRunCommand,
  stageExportStartCommand,
  stageExportStatusCommand,
  stageFetchProfilesCommand,
  stagePrepareRunCommand,
  stageProfilesCommand,
  stageProfilesStepName,
  stageRefreshLockCommand,
  stageStepName,
  stageVerifyCommand,
  type ValidatedImportParams,
  validateImportParams,
  watermarkStepName,
} from "./import-commands.ts";
import type { JobReport, JobStepResult, Json } from "./jobs.ts";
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

export {
  DEFAULT_BATCH_DAYS,
  DEFAULT_EXPORT_LOOKBACK_DAYS,
  type ImportParams,
  type ImportPlan,
  type ImportPrivacyParams,
  importFinalizeCommand,
  importLoadCommand,
  importPlanCommand,
  importReleaseCommand,
  MAX_BATCH_PLAN_DAYS,
  MAX_PROFILE_RESTARTS,
  MAX_RATE_LIMIT_WAITS,
  type ParsedStageReport,
  type PreparedBatch,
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
  type ValidatedImportParams,
  validateImportParams,
} from "./import-commands.ts";

export interface ImportProfilesSummary {
  snapshotDay: string;
  /** Only profiles seen on or after this day were fetched. Null: all of them. */
  since: string | null;
  fetched: number;
  rowsLoaded: number;
  skippedChunks: number;
  /** Repeats of a profile on another page. The latest one was kept. */
  duplicates: number;
  rejected: Record<string, number>;
  discarded: Record<string, number>;
  restarts: number;
}

/** Totals cover events only. User profiles are in `profiles`. */
export interface ImportRunSummary {
  action: "import";
  status: "loaded" | "empty" | "up_to_date";
  runId: string;
  /** Null when no event day was due. */
  fromDay: string | null;
  toDay: string | null;
  totalBatches: number;
  completedBatches: number;
  daysLoaded: number;
  rowsLoaded: number;
  totalInputRows: number;
  exportedEdges: number;
  skippedChunks: number;
  hasRevenueCatEvents: boolean;
  watermark: Json | null;
  /** What a Mixpanel import left out, per reason. Absent for PostHog. */
  details?: StageDetails;
  /** Absent when the run imported no profiles. */
  profiles?: ImportProfilesSummary;
}

export interface ImportVerifySummary {
  action: "verify";
  status: "verified" | "verify_failed";
  ok: boolean;
  runId: string;
  verify: JobReport;
}

export type ImportSummary = ImportRunSummary | ImportVerifySummary;

/** Error codes where `prepare-run` fails strictly before taking the R2 run lock. */
const PRE_LOCK_ERROR_CODES = [
  "[run_locked]",
  "[config_error]",
  "[step_budget_exceeded]",
  "[posthog_host_unreachable]",
] as const;

/** Poll backoff schedule for PostHog file download batch exports (15s → 30s → 60s steady-state). */
export const EXPORT_POLL_DELAYS: readonly WorkflowDelayDuration[] = [
  "15 seconds",
  "30 seconds",
  "60 seconds",
];
/** Max `export-status` polls per export attempt (~44 min). */
export const MAX_POLLS_PER_BATCH = 45;
/** Max fresh `export-start` restarts per batch on `export_restart_required`. */
export const MAX_EXPORT_RESTARTS_PER_BATCH = 2;

/** Bounded wait when another job (TTL / GDPR) holds the PyIceberg lease (5 min × 18 = 90 min). */
export const LEASE_BUSY_RETRY_DELAY: WorkflowDelayDuration = "5 minutes";
export const MAX_LEASE_BUSY_RETRIES = 18;

/** Short container steps (`prepare-run`, `export-start`, `export-status`, `refresh-lock`, `watermark`, `cleanup-run`). */
export const IMPORT_SHORT_STEP_POLICY: JobStepPolicy = {
  ...DEFAULT_JOB_STEP_POLICY,
  timeoutMs: 5 * 60_000,
  retries: { limit: 2, delay: "30 seconds", backoff: "exponential" },
};

/**
 * What a Mixpanel `stage` step that hit its time limit tells the user (#278). A retry would read
 * the same export again and time out again, so the run fails at once and names a smaller
 * `--batch-days`: half the current value, at least 1.
 */
export function mixpanelStageTimeoutHint(batchDays: number): string {
  if (batchDays <= 1) {
    return "The batch is already one day (--batch-days 1), so a smaller --batch-days cannot help.";
  }
  const smaller = Math.max(1, Math.floor(batchDays / 2));
  return `Rerun with --batch-days ${smaller} (this run used ${batchDays}).`;
}

/** Container `stage` step (stream export parts → normalize/sort → upload chunks & baselines). Locked at 30 min. */
export const IMPORT_STAGE_POLICY: JobStepPolicy = {
  ...DEFAULT_JOB_STEP_POLICY,
  timeoutMs: 30 * 60_000,
};

/**
 * One `fetch-profiles` step (#292). Its pages are read again on retry, so a retry only costs time,
 * and it outlasts a container or host restart: 4 retries after 2, 4, 8 and 16 minutes. Worst case
 * of one step: 5 attempts of at most 30 minutes plus 30 minutes of delays, 3 hours.
 */
export const IMPORT_PROFILE_FETCH_POLICY: JobStepPolicy = {
  ...IMPORT_STAGE_POLICY,
  retries: { limit: 4, delay: "2 minutes", backoff: "exponential" },
};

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

/** Remote `--verify` (HogQL + Basin SQL + R2 baselines). */
export const IMPORT_VERIFY_POLICY: JobStepPolicy = {
  ...DEFAULT_JOB_STEP_POLICY,
  timeoutMs: 15 * 60_000,
};

const ROLLBACK_TIMEOUT_MS = 2 * 60_000;
const ROLLBACK_CONFIG: WorkflowStepRollbackConfig = {
  timeout: "5 minutes",
  retries: { limit: 2, delay: "30 seconds", backoff: "constant" },
};

function summarizePrepareLog(report: JobReport): JobReport {
  const { batches, ...rest } = report;
  return {
    ...rest,
    ...(Array.isArray(batches) ? { batch_count: batches.length } : {}),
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

function isPreLockPrepareFailure(error: Error | undefined): boolean {
  const msg = String(error ?? "");
  return PRE_LOCK_ERROR_CODES.some((code) => msg.includes(code));
}

/**
 * Single Step 0 guard rollback:
 * - When `prepare-run` returned `up_to_date`: no-op (no lock was taken).
 * - When `prepare-run` itself failed (`step0Output === undefined`):
 *     * If the failure was a pre-lock validation/conflict error (`[run_locked]`, `[config_error]`,
 *       `[step_budget_exceeded]`, `[posthog_host_unreachable]`): no-op (zero wasted cold starts).
 *     * Otherwise (e.g. timeout/kill/crash after acquiring the lock): run owner-checked
 *       `cleanup-run --lock-only` so the lock is released immediately without ever sweeping
 *       another live run's staging keys.
 * - When `prepare-run` succeeded (`step0Output` defined): release any PyIceberg lease (import
 *   mode) and run full `cleanup-run` (sweeping this run's staging keys + releasing its lock),
 *   reusing the single rollback container and always stopping it in `finally`.
 */
async function rollbackImportRun(
  runner: JobRunner,
  params: ValidatedImportParams,
  instanceId: string,
  step0Output: JobStepResult | undefined,
  step0Error: Error | undefined,
): Promise<void> {
  if (step0Output?.report.status === "up_to_date") return;
  if (!step0Output && isPreLockPrepareFailure(step0Error)) return;

  const lockOnly = !step0Output;
  const retryableErrors: string[] = [];
  let containerWarm = false;
  try {
    if (!lockOnly && params.action === "import") {
      try {
        const rel = await runJobAttempt(
          runner,
          "rollback-release",
          importReleaseCommand(instanceId),
          ROLLBACK_TIMEOUT_MS,
          1,
          { freshContainer: true },
        );
        containerWarm = true;
        if (rel.kind === "ok") {
          log("jobs.import.lease_released", { instanceId, status: rel.report.status });
        } else {
          const reason = rel.kind === "accepted" ? String(rel.report.error) : rel.reason;
          log("jobs.import.lease_release_failed", { instanceId, reason });
          if (rel.kind === "retryable") {
            retryableErrors.push(`lease release: ${reason}`);
          }
        }
      } catch (error) {
        log("jobs.import.lease_release_failed", { instanceId, reason: String(error) });
        retryableErrors.push(`lease release: ${String(error)}`);
      }
    }

    try {
      const clean = await runJobAttempt(
        runner,
        "rollback-cleanup",
        stageCleanupRunCommand(params.runId, instanceId, { lockOnly, source: params.source }),
        ROLLBACK_TIMEOUT_MS,
        1,
        { freshContainer: !containerWarm },
      );
      if (clean.kind === "ok") {
        log("jobs.import.run_cleaned", {
          instanceId,
          runId: params.runId,
          lockOnly,
          sweptObjects: clean.report.swept_objects,
          lockReleased: clean.report.lock_released,
        });
      } else {
        const reason = clean.kind === "accepted" ? String(clean.report.error) : clean.reason;
        log("jobs.import.run_cleanup_failed", {
          instanceId,
          runId: params.runId,
          lockOnly,
          reason,
        });
        if (clean.kind === "retryable") {
          retryableErrors.push(`cleanup-run: ${reason}`);
        }
      }
    } catch (error) {
      log("jobs.import.run_cleanup_failed", {
        instanceId,
        runId: params.runId,
        lockOnly,
        reason: String(error),
      });
      retryableErrors.push(`cleanup-run: ${String(error)}`);
    }

    if (retryableErrors.length > 0) {
      throw new Error(`import rollback failed (retryable): ${retryableErrors.join("; ")}`);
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
 * Remote history import & verification Workflow (brief 6.9, Amendments 6 and 17).
 *
 * Pure orchestrator (no vendor or R2 code, no `nodejs_compat`, no R2 binding):
 * - Preflight: validate params & confirm the source's secret is bound before starting a container.
 * - Step 0: `prepare-run` with ONE guard saga rollback (never per-batch, never in `catch`).
 * - `action === "verify"`: `prepare-run --mode verify` → `verify` → `cleanup-run`.
 * - `action === "import"`: `prepare-run` → per-batch (`export-start` → `export-status` with
 *   `step.sleep` backoff & `export_restart_required` recovery → `stage` → empty-batch branch or
 *   `plan` with `lease_busy` 5m backoff cap 90m → `load <day>` with per-day lock heartbeat →
 *   `finalize` → `advance-watermark`) → best-effort `cleanup-run`.
 * - `source: "mixpanel"`: one `stage` per batch does export and staging together, with a 15-minute
 *   sleep on `rate_limited`. Everything before and after it is the same. After the event batches
 *   come the user profiles: `fetch-profiles` per 5 pages (#299) → `stage-profiles` → `plan` → `load` →
 *   `finalize` → `advance-profile-marker`. They can also run alone, without event days.
 * - Always stops `IMPORT_CONTAINER` (`standard-2`) in `finally`.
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

    const secretProblem = importSecretProblem(params, this.env);
    if (secretProblem) {
      const message = `preflight: [config_error] ${secretProblem}`;
      log("jobs.workflow.failed", {
        instanceId: event.instanceId,
        job: "import",
        action: params.action,
        runId: params.runId,
        error: message,
      });
      throw new NonRetryableError(message);
    }

    const runner = freshStubRunner(() => this.env.IMPORT_CONTAINER.getByName(event.instanceId));
    try {
      // Step 0: Acquire run lock, sweep stale staging orphans (import mode), save profile,
      // resolve batches, and register the ONE guard rollback for the entire run.
      const prepStep = await runJobStep(
        step,
        runner,
        "prepare-run",
        stagePrepareRunCommand(params, event.instanceId),
        IMPORT_SHORT_STEP_POLICY,
        {
          summarizeLog: summarizePrepareLog,
          rollback: {
            config: ROLLBACK_CONFIG,
            handler: async (output, error) => {
              await rollbackImportRun(runner, params, event.instanceId, output, error);
            },
          },
        },
      );

      if (params.action === "verify") {
        const verifyStep = await runJobStep(
          step,
          runner,
          "verify",
          stageVerifyCommand(params, event.instanceId),
          IMPORT_VERIFY_POLICY,
          { acceptFailure: (report) => report.error_code === "verify_failed" },
        );
        await this.bestEffortCleanup(step, runner, params, event.instanceId);
        const ok = verifyStep.report.ok === true;
        const status = ok ? "verified" : "verify_failed";
        log("jobs.workflow.done", {
          instanceId: event.instanceId,
          job: "import",
          action: "verify",
          runId: params.runId,
          status,
        });
        return {
          action: "verify",
          status,
          ok,
          runId: params.runId,
          verify: verifyStep.report,
        };
      }

      let prepared: ReturnType<typeof parsePreparedBatches>;
      try {
        prepared = parsePreparedBatches(prepStep.report);
      } catch (error) {
        throw new NonRetryableError((error as Error).message);
      }

      if (prepared.status === "up_to_date") {
        log("jobs.workflow.done", {
          instanceId: event.instanceId,
          job: "import",
          action: "import",
          runId: params.runId,
          status: "up_to_date",
        });
        return {
          action: "import",
          status: "up_to_date",
          runId: params.runId,
          fromDay: null,
          toDay: null,
          totalBatches: 0,
          completedBatches: 0,
          daysLoaded: 0,
          rowsLoaded: 0,
          totalInputRows: 0,
          exportedEdges: 0,
          skippedChunks: 0,
          hasRevenueCatEvents: false,
          watermark: prepared.watermark,
        };
      }

      const runFromDay = prepared.fromDay ?? prepared.batches[0]?.fromDay ?? null;
      const runToDay = prepared.toDay ?? prepared.batches.at(-1)?.toDay ?? null;

      let completedBatches = 0;
      let daysLoaded = 0;
      let rowsLoaded = 0;
      let totalInputRows = 0;
      let exportedEdges = 0;
      let skippedChunks = 0;
      let hasRevenueCatEvents = false;
      let details: StageDetails | undefined;
      let lastWatermark: Json | null = prepared.watermark;

      for (const batch of prepared.batches) {
        const tag = batchTag(batch.index);
        const staged =
          params.source === "mixpanel"
            ? await this.stageMixpanelBatch(step, runner, params, batch, tag, event.instanceId)
            : await this.exportAndStageBatch(step, runner, params, batch, tag, event.instanceId);

        totalInputRows += staged.totalInputRows;
        exportedEdges += staged.acceptedEdges;
        if (staged.hasRevenueCatEvents) hasRevenueCatEvents = true;
        if (staged.details) details = addStageDetails(details, staged.details);

        // Empty batch (0 chunks, no manifest.json) skips plan/load/finalize cleanly.
        if (staged.status === "staged") {
          const loaded = await this.loadStagedBatch(
            step,
            runner,
            params,
            batch,
            tag,
            event.instanceId,
          );
          rowsLoaded += loaded.rowsLoaded;
          daysLoaded += loaded.daysLoaded;
          skippedChunks += loaded.skippedChunks;
        }

        // Advance watermark contiguously after every batch once any input rows have been seen.
        if (!params.noWatermark && totalInputRows > 0) {
          const wmStep = await runJobStep(
            step,
            runner,
            watermarkStepName(tag),
            stageAdvanceWatermarkCommand(
              params,
              runFromDay ?? batch.fromDay,
              batch.toDay,
              event.instanceId,
            ),
            IMPORT_SHORT_STEP_POLICY,
          );
          if (wmStep.report.watermark !== undefined) {
            lastWatermark = wmStep.report.watermark;
          }
        }

        completedBatches++;
      }

      const profiles = prepared.profiles
        ? await this.importProfiles(
            step,
            runner,
            params,
            prepared.profiles,
            prepared.batches.length > 0,
            event.instanceId,
          )
        : undefined;

      await this.bestEffortCleanup(step, runner, params, event.instanceId);

      const finalStatus: ImportRunSummary["status"] =
        totalInputRows === 0 && !profiles?.fetched ? "empty" : "loaded";
      log("jobs.workflow.done", {
        instanceId: event.instanceId,
        job: "import",
        action: "import",
        runId: params.runId,
        status: finalStatus,
        totalBatches: prepared.batches.length,
        completedBatches,
        daysLoaded,
        rowsLoaded,
        totalInputRows,
        exportedEdges,
        skippedChunks,
        hasRevenueCatEvents,
        ...(details ? { details } : {}),
        ...(profiles ? { profiles } : {}),
      });

      return {
        action: "import",
        status: finalStatus,
        runId: params.runId,
        fromDay: runFromDay,
        toDay: runToDay,
        totalBatches: prepared.batches.length,
        completedBatches,
        daysLoaded,
        rowsLoaded,
        totalInputRows,
        exportedEdges,
        skippedChunks,
        hasRevenueCatEvents,
        watermark: lastWatermark,
        ...(details ? { details } : {}),
        ...(profiles ? { profiles } : {}),
      };
    } catch (error) {
      log("jobs.workflow.failed", {
        instanceId: event.instanceId,
        job: "import",
        action: params.action,
        runId: params.runId,
        error: String(error),
      });
      throw error;
    } finally {
      await stopContainerStep(step, runner);
    }
  }

  /**
   * Releases the R2 run lock and sweeps any remaining staging objects at the end of a completed
   * run. A failure here is logged rather than turning an already-loaded, watermarked run into
   * `errored` (the lock TTL and next `prepare-run` orphan sweep provide the backstop).
   */
  private async bestEffortCleanup(
    step: WorkflowStep,
    runner: JobRunner,
    { runId, source }: ValidatedImportParams,
    instanceId: string,
  ): Promise<void> {
    try {
      await runJobStep(
        step,
        runner,
        IMPORT_STEP_NAMES.cleanupRun,
        stageCleanupRunCommand(runId, instanceId, { source }),
        IMPORT_SHORT_STEP_POLICY,
      );
    } catch (error) {
      log("jobs.import.final_cleanup_failed", {
        instanceId,
        runId,
        error: String(error),
      });
    }
  }

  /**
   * Streams and stages one Mixpanel batch. On HTTP 429 the Workflow sleeps rather than the
   * container, so no container is billed for the wait, and the run lock is extended first. A
   * step that hits its time limit fails the run without retry and names a smaller `--batch-days`.
   */
  private async stageMixpanelBatch(
    step: WorkflowStep,
    runner: JobRunner,
    params: ValidatedImportParams,
    batch: PreparedBatch,
    tag: string,
    owner: string,
  ): Promise<ParsedStageReport> {
    for (let wait = 0; ; wait++) {
      const stepName = mixpanelStageStepName(tag, wait);
      const stageStep = await runJobStep(
        step,
        runner,
        stepName,
        stageBatchCommand(params, batch, [], owner),
        IMPORT_STAGE_POLICY,
        {
          acceptFailure: (report) => report.error_code === "rate_limited",
          noRetryOnTimeout: mixpanelStageTimeoutHint(params.batchDays),
        },
      );
      if (stageStep.report.ok !== false) {
        try {
          return parseStageReport(stageStep);
        } catch (error) {
          throw new NonRetryableError(`${stepName}: ${(error as Error).message}`);
        }
      }
      if (wait >= MAX_RATE_LIMIT_WAITS) {
        throw new NonRetryableError(
          `${stepName}: [rate_limited] ${String(stageStep.report.error ?? "rate limited")} (gave up after ${MAX_RATE_LIMIT_WAITS} waits)`,
        );
      }
      await runJobStep(
        step,
        runner,
        refreshLockStepName(tag, `rl${wait + 1}`),
        stageRefreshLockCommand(owner, params.source),
        IMPORT_SHORT_STEP_POLICY,
      );
      await step.sleep(
        rateLimitWaitStepName(tag, wait + 1),
        `${rateLimitSleepSeconds(stageStep.report)} seconds`,
      );
    }
  }

  /**
   * Copies user profiles as one snapshot on the run's last day. It runs after the event batches and
   * their watermark, so nothing that fails here undoes them, and `prepare-run` has recorded the
   * snapshot as owed, so the next run fetches it even when there are no new event days.
   */
  private async importProfiles(
    step: WorkflowStep,
    runner: JobRunner,
    params: ValidatedImportParams,
    profiles: PreparedProfiles,
    afterEvents: boolean,
    owner: string,
  ): Promise<ImportProfilesSummary> {
    const tag = batchTag(profiles.index);
    const { fetched, restarts } = await this.fetchProfiles(
      step,
      runner,
      params,
      profiles,
      tag,
      afterEvents,
      owner,
    );
    const stageStep = await runJobStep(
      step,
      runner,
      stageProfilesStepName(tag),
      stageProfilesCommand(params, profiles, fetched, owner),
      IMPORT_STAGE_POLICY,
    );
    let staged: ReturnType<typeof parseProfileStageReport>;
    try {
      staged = parseProfileStageReport(stageStep);
    } catch (error) {
      throw new NonRetryableError(`${stageProfilesStepName(tag)}: ${(error as Error).message}`);
    }
    const loaded =
      staged.status === "staged"
        ? await this.loadStagedBatch(
            step,
            runner,
            params,
            {
              batchRunId: profiles.batchRunId,
              fromDay: profiles.snapshotDay,
              toDay: profiles.snapshotDay,
            },
            tag,
            owner,
          )
        : { rowsLoaded: 0, skippedChunks: 0 };
    await runJobStep(
      step,
      runner,
      profileMarkerStepName(tag),
      stageAdvanceProfileMarkerCommand(params, profiles, owner),
      IMPORT_SHORT_STEP_POLICY,
    );
    return {
      snapshotDay: profiles.snapshotDay,
      since: profiles.sinceDay,
      fetched,
      rowsLoaded: loaded.rowsLoaded,
      skippedChunks: loaded.skippedChunks,
      duplicates: staged.duplicates,
      rejected: staged.rejected,
      discarded: staged.discarded,
      restarts,
    };
  }

  /**
   * Reads one complete profile result into staged row files. A lost Mixpanel session starts over at
   * page 0. On HTTP 429 the Workflow sleeps like for events and then tries the same session.
   */
  private async fetchProfiles(
    step: WorkflowStep,
    runner: JobRunner,
    params: ValidatedImportParams,
    profiles: PreparedProfiles,
    tag: string,
    afterEvents: boolean,
    owner: string,
  ): Promise<{ fetched: number; restarts: number }> {
    const incomplete = (stepName: string, reason: string) =>
      new NonRetryableError(
        `${stepName}: [profiles_incomplete] ${reason}. No profile was loaded. ${
          afterEvents ? "The events of this run are loaded and stay loaded. " : ""
        }Run the import again to fetch the profiles.`,
      );
    let restarts = 0;
    let position: ProfileFetchProgress | null = null;
    /** Waits since a page was last read, and in total. The total keeps step names unique. */
    let waits = 0;
    let totalWaits = 0;

    for (;;) {
      const page: number = position?.nextPage ?? 0;
      const stepName = fetchProfilesStepName(tag, restarts, page, waits);
      const { report } = await runJobStep(
        step,
        runner,
        stepName,
        stageFetchProfilesCommand(params, profiles, position, owner),
        IMPORT_PROFILE_FETCH_POLICY,
        {
          acceptFailure: ({ error_code }) =>
            error_code === "rate_limited" || error_code === "profiles_restart",
        },
      );
      if (report.error_code === "profiles_restart") {
        if (restarts >= MAX_PROFILE_RESTARTS) {
          throw incomplete(
            stepName,
            `${String(report.error ?? "the session was lost")} (gave up after ${MAX_PROFILE_RESTARTS} restarts)`,
          );
        }
        restarts++;
        position = null;
        waits = 0;
        continue;
      }

      try {
        position = parseProfileProgress(report);
      } catch (error) {
        throw new NonRetryableError(`${stepName}: ${(error as Error).message}`);
      }
      const advanced = (position?.nextPage ?? 0) > page;
      if (report.ok !== false) {
        if (!position || !advanced) {
          throw new NonRetryableError(`${stepName}: the report shows no page read`);
        }
        if (report.status === "complete") return { fetched: position.fetched, restarts };
        waits = 0;
        continue;
      }

      if (advanced) waits = 0;
      if (waits >= MAX_RATE_LIMIT_WAITS) {
        throw incomplete(
          stepName,
          `${String(report.error ?? "rate limited")} (gave up after ${MAX_RATE_LIMIT_WAITS} waits)`,
        );
      }
      waits++;
      totalWaits++;
      await runJobStep(
        step,
        runner,
        refreshLockStepName(tag, `rl${totalWaits}`),
        stageRefreshLockCommand(owner, params.source),
        IMPORT_SHORT_STEP_POLICY,
      );
      await step.sleep(
        rateLimitWaitStepName(tag, totalWaits),
        `${rateLimitSleepSeconds(report)} seconds`,
      );
    }
  }

  /**
   * Starts a PostHog export for one batch, polls until Completed via `step.sleep`, and streams +
   * stages the parts. Automatically restarts the export up to `MAX_EXPORT_RESTARTS_PER_BATCH`
   * times ONLY when PostHog reports `export_restart_required` (`FailedRetryable`, `Expired`,
   * `TimedOut`, 404/410 expired download, or `recordsCompleted` shortfall). Poll-cap exhaustion
   * fails loudly with `[export_timeout]` instead of launching overlapping exports.
   */
  private async exportAndStageBatch(
    step: WorkflowStep,
    runner: JobRunner,
    params: ValidatedImportParams,
    batch: PreparedBatch,
    tag: string,
    owner: string,
  ): Promise<ParsedStageReport> {
    let lastRestartReason = "export restart required";
    for (let restart = 0; restart <= MAX_EXPORT_RESTARTS_PER_BATCH; restart++) {
      const suffix = restart === 0 ? "" : ` r${restart}`;
      const startStep = await runJobStep(
        step,
        runner,
        exportStartStepName(tag, restart),
        stageExportStartCommand(params, batch),
        IMPORT_SHORT_STEP_POLICY,
      );
      let exportIds: string[];
      try {
        exportIds = parseExportIds(startStep.report);
      } catch (error) {
        throw new NonRetryableError((error as Error).message);
      }

      let exportCompleted = false;
      for (let poll = 1; poll <= MAX_POLLS_PER_BATCH; poll++) {
        const statusStep = await runJobStep(
          step,
          runner,
          exportStatusStepName(tag, restart, poll),
          stageExportStatusCommand(params, exportIds, owner),
          IMPORT_SHORT_STEP_POLICY,
          { acceptFailure: (report) => report.error_code === "export_restart_required" },
        );
        if (statusStep.report.ok === false) {
          lastRestartReason = String(statusStep.report.error ?? "export restart required");
          break;
        }
        if (statusStep.report.status === "completed") {
          exportCompleted = true;
          break;
        }
        if (statusStep.report.status !== "pending") {
          throw new NonRetryableError(
            `${exportStatusStepName(tag, restart, poll)}: unexpected status ${String(statusStep.report.status)}`,
          );
        }
        if (poll === MAX_POLLS_PER_BATCH) {
          throw new NonRetryableError(
            `export ${tag}: [export_timeout] PostHog export ${exportIds.join(",")} still pending after ${MAX_POLLS_PER_BATCH} polls`,
          );
        }
        const delay = EXPORT_POLL_DELAYS[
          Math.min(poll - 1, EXPORT_POLL_DELAYS.length - 1)
        ] as WorkflowDelayDuration;
        await step.sleep(exportWaitStepName(tag, restart, poll), delay);
      }

      if (!exportCompleted) {
        if (restart < MAX_EXPORT_RESTARTS_PER_BATCH) continue;
        throw new NonRetryableError(
          `export ${tag}: [export_restart_required] ${lastRestartReason} (exhausted ${MAX_EXPORT_RESTARTS_PER_BATCH + 1} attempts)`,
        );
      }

      const stageStep = await runJobStep(
        step,
        runner,
        stageStepName(tag, restart),
        stageBatchCommand(params, batch, exportIds, owner),
        IMPORT_STAGE_POLICY,
        { acceptFailure: (report) => report.error_code === "export_restart_required" },
      );
      if (stageStep.report.ok === false) {
        lastRestartReason = String(stageStep.report.error ?? "export restart required");
        if (restart < MAX_EXPORT_RESTARTS_PER_BATCH) continue;
        throw new NonRetryableError(
          `stage ${tag}${suffix}: [export_restart_required] ${lastRestartReason} (exhausted ${MAX_EXPORT_RESTARTS_PER_BATCH + 1} attempts)`,
        );
      }
      try {
        return parseStageReport(stageStep);
      } catch (error) {
        throw new NonRetryableError(`stage ${tag}${suffix}: ${(error as Error).message}`);
      }
    }

    throw new NonRetryableError(`export ${tag}: [export_restart_required] ${lastRestartReason}`);
  }

  /** Commits one staged batch: `plan`, one `load` per day, `finalize`. */
  private async loadStagedBatch(
    step: WorkflowStep,
    runner: JobRunner,
    params: ValidatedImportParams,
    batch: Pick<PreparedBatch, "batchRunId" | "fromDay" | "toDay">,
    tag: string,
    owner: string,
  ): Promise<{ daysLoaded: number; rowsLoaded: number; skippedChunks: number }> {
    const planStep = await this.planBatchWithLeaseWait(
      step,
      runner,
      params,
      batch.batchRunId,
      tag,
      owner,
    );
    let plan: ImportPlan;
    try {
      plan = parseImportPlan(planStep.report, batch);
    } catch (error) {
      throw new NonRetryableError((error as Error).message);
    }

    let daysLoaded = 0;
    let rowsLoaded = 0;
    for (const day of plan.status === "noop" ? [] : plan.days) {
      // Refresh the 2h R2 run lock before each additional day load so slow PyIceberg
      // retries never let the lock expire mid-batch.
      if (daysLoaded > 0) {
        await runJobStep(
          step,
          runner,
          refreshLockStepName(tag, `d${daysLoaded}`),
          stageRefreshLockCommand(owner, params.source),
          IMPORT_SHORT_STEP_POLICY,
        );
      }
      const dayStep = await runJobStep(
        step,
        runner,
        loadStepName(tag, day),
        importLoadCommand(batch.batchRunId, params, day, owner),
        IMPORT_DAY_POLICY,
        { summarize: summarizeDayReport },
      );
      rowsLoaded += typeof dayStep.report.rows === "number" ? dayStep.report.rows : 0;
      daysLoaded++;
    }
    await runJobStep(
      step,
      runner,
      finalizeStepName(tag),
      importFinalizeCommand(batch.batchRunId, owner),
      IMPORT_FINALIZE_POLICY,
    );
    // Skipped chunks come from the plan only: each day's load reports its share of them again.
    return { daysLoaded, rowsLoaded, skippedChunks: plan.skippedChunks };
  }

  /**
   * Plans a staged batch, backing off via `step.sleep("5 minutes")` (up to 90 minutes) when
   * another job (TTL / GDPR) holds the PyIceberg lease, refreshing our R2 run lock between waits.
   */
  private async planBatchWithLeaseWait(
    step: WorkflowStep,
    runner: JobRunner,
    params: ValidatedImportParams,
    batchRunId: string,
    tag: string,
    owner: string,
  ): Promise<JobStepResult> {
    for (let wait = 0; wait <= MAX_LEASE_BUSY_RETRIES; wait++) {
      const stepName = planStepName(tag, wait);
      const planStep = await runJobStep(
        step,
        runner,
        stepName,
        importPlanCommand(batchRunId, params, owner),
        IMPORT_PLAN_POLICY,
        {
          summarizeLog: summarizePlanLog,
          acceptFailure: (report) => report.error_code === "lease_busy",
        },
      );
      if (planStep.report.ok !== false) return planStep;
      if (wait >= MAX_LEASE_BUSY_RETRIES) {
        throw new NonRetryableError(
          `plan ${tag}: [lease_busy] ${String(planStep.report.error ?? "lease busy")} (waited ${MAX_LEASE_BUSY_RETRIES} × ${LEASE_BUSY_RETRY_DELAY})`,
        );
      }
      await runJobStep(
        step,
        runner,
        refreshLockStepName(tag, `w${wait + 1}`),
        stageRefreshLockCommand(owner, params.source),
        IMPORT_SHORT_STEP_POLICY,
      );
      await step.sleep(leaseWaitStepName(tag, wait + 1), LEASE_BUSY_RETRY_DELAY);
    }
    throw new NonRetryableError(`plan ${tag}: [lease_busy] lease still held`);
  }
}
