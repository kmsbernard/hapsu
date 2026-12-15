/**
 * Closed-partition retention window and export interval math (brief 6.9).
 *
 * Matches `apps/jobs/container/src/hapsu_jobs/import_load.py` and `gdpr_iceberg.py`
 * identically:
 *   earliestClosedDay = today(UTC) - retentionDays
 *   latestClosedDay   = eligibleThrough(now) = (now - 48h).date() - 1 day
 */

import { randomBytes } from "node:crypto";
import { eligibleThrough } from "../gdpr/schedule.ts";
import { UsageError } from "../io.ts";

export const DEFAULT_RETENTION_DAYS = 365;
export const DEFAULT_IMPORT_PREFIX = "import/";
export const MAX_EXPORT_WINDOW_DAYS = 7;
export const DEFAULT_BATCH_DAYS = 5;
export const DEFAULT_EXPORT_LOOKBACK_DAYS = 1;
/**
 * A Mixpanel batch `[F, T]` requests `[F - 6, T + 1]` (spec `6.9.mixpanel` `__ingest_ts`): the 5-day
 * lateness the `received_at` rule accepts, plus one day each side for project-timezone day
 * boundaries. Tied to that rule, so it is not an option.
 */
export const MIXPANEL_EXPORT_LOOKBACK_DAYS = 6;
export const MIXPANEL_EXPORT_LOOKAHEAD_DAYS = 1;
/** Maximum Mixpanel `rate_limited` waits per batch. Matches `apps/jobs/src/import-commands.ts`. */
export const MAX_RATE_LIMIT_WAITS = 8;
/** Maximum `export-status` poll steps per batch before timing out (~45 min at 15s→30s→60s backoff). */
export const MAX_POLLS_PER_BATCH = 45;
/** Conservative Workflows step budget cap (default limit 10,000; leave headroom for retries). */
export const MAX_ESTIMATED_IMPORT_STEPS = 6_000;
/** Matches `MAX_FUTURE_NOW_SKEW` in `apps/jobs/container/src/hapsu_jobs/import_load.py`. */
export const MAX_FUTURE_NOW_SKEW_MS = 5 * 60 * 1000;

/** Matches `SCOPE_TOKEN_PATTERN` in `apps/jobs/container/src/hapsu_jobs/import_load.py`. */
export const IMPORT_SCOPE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
/** Matches `RUN_ID_PATTERN` in `apps/jobs/container/src/hapsu_jobs/import_load.py`. */
export const IMPORT_RUN_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
export const UTC_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export interface AllowedDayWindow {
  readonly earliestDay: string;
  readonly latestClosedDay: string;
}

export interface ExportWindow {
  /** Inclusive start UTC day (YYYY-MM-DD). */
  readonly fromDay: string;
  /** Inclusive end UTC day (YYYY-MM-DD). */
  readonly toDay: string;
  /** PostHog `data_interval_start` (inclusive ISO UTC midnight). */
  readonly intervalStart: string;
  /** PostHog `data_interval_end` (exclusive ISO UTC midnight of `nextDay(toDay)`). */
  readonly intervalEnd: string;
}

/** Validates a YYYY-MM-DD UTC calendar date (rejecting impossible dates like 2026-02-30). */
export function parseUtcDay(raw: string, label = "date"): string {
  const value = raw.trim();
  if (!UTC_DAY_PATTERN.test(value)) {
    throw new UsageError(`invalid ${label} "${raw}": expected YYYY-MM-DD (UTC)`);
  }
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new UsageError(`invalid ${label} "${raw}": not a real calendar date`);
  }
  return value;
}

/** Formats a Date as YYYY-MM-DD in UTC. */
export function formatUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Adds `deltaDays` (positive or negative integer) to a validated YYYY-MM-DD UTC date. */
export function addUtcDays(day: string, deltaDays: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const ms = Date.UTC(y, m - 1, d) + deltaDays * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

/** `today(UTC) - retentionDays`, matching Python `ttl.cutoff_day`. */
export function cutoffDay(now: Date, retentionDays = DEFAULT_RETENTION_DAYS): string {
  const todayUtc = formatUtcDay(now);
  return addUtcDays(todayUtc, -retentionDays);
}

/** Inclusive `[earliestDay, latestClosedDay]` accepted by `hapsu-jobs import`. */
export function allowedDayWindow(
  now: Date,
  retentionDays = DEFAULT_RETENTION_DAYS,
): AllowedDayWindow {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new UsageError(`invalid retention days "${retentionDays}": expected a positive integer`);
  }
  const earliestDay = cutoffDay(now, retentionDays);
  const latestClosedDay = eligibleThrough(now);
  if (earliestDay > latestClosedDay) {
    throw new UsageError(
      `retention (${retentionDays} days) leaves no closed UTC days before ${latestClosedDay}`,
    );
  }
  return { earliestDay, latestClosedDay };
}

/** Validates an explicit `[fromDay, toDay]` range against the closed retention window. */
export function validateRequestedRange(
  fromDay: string,
  toDay: string,
  window: AllowedDayWindow,
): void {
  if (fromDay > toDay) {
    throw new UsageError(`--from (${fromDay}) must be on or before --to (${toDay})`);
  }
  if (fromDay < window.earliestDay) {
    throw new UsageError(
      `--from (${fromDay}) is older than the retention cutoff ${window.earliestDay} (weekly TTL would drop those partitions)`,
    );
  }
  if (toDay > window.latestClosedDay) {
    throw new UsageError(
      `--to (${toDay}) is inside the open partition window; only UTC days through ${window.latestClosedDay} (ended >= 48 h ago) may be imported`,
    );
  }
}

export function minUtcDay(a: string, b: string): string {
  return a.localeCompare(b) <= 0 ? a : b;
}

export function maxUtcDay(a: string, b: string): string {
  return a.localeCompare(b) >= 0 ? a : b;
}

/**
 * Expands a requested `[fromDay, toDay]` receive-time window into a PostHog export superset
 * `[exportFromDay, exportToDay]` so boundary events whose PostHog export filter timestamp
 * (`inserted_at`/`_timestamp` or client `timestamp`) crosses UTC midnight relative to
 * `created_at` are never dropped between runs.
 *
 * Because `toDay <= eligibleThrough(now)` (`today(UTC) - 3 days`), extending `toDay` by +1 day
 * is always strictly in the past (at least 24 h before `now`).
 */
export function exportSupersetRange(
  fromDay: string,
  toDay: string,
  lookbackDays = DEFAULT_EXPORT_LOOKBACK_DAYS,
  lookaheadDays = 1,
): { readonly exportFromDay: string; readonly exportToDay: string } {
  if (!Number.isInteger(lookbackDays) || lookbackDays < 0 || lookbackDays > 30) {
    throw new UsageError("--export-lookback-days must be an integer between 0 and 30");
  }
  return {
    exportFromDay: addUtcDays(fromDay, -lookbackDays),
    exportToDay: addUtcDays(toDay, lookaheadDays),
  };
}

/** Splits an inclusive `[fromDay, toDay]` range into PostHog windows of at most `maxDays` days. */
export function splitIntoExportWindows(
  fromDay: string,
  toDay: string,
  maxDays = MAX_EXPORT_WINDOW_DAYS,
): ExportWindow[] {
  if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > MAX_EXPORT_WINDOW_DAYS) {
    throw new UsageError(`export window days must be between 1 and ${MAX_EXPORT_WINDOW_DAYS}`);
  }
  if (fromDay > toDay) return [];
  const windows: ExportWindow[] = [];
  let cursor = fromDay;
  while (cursor <= toDay) {
    const candidateEnd = addUtcDays(cursor, maxDays - 1);
    const end = minUtcDay(candidateEnd, toDay);
    const exclusiveNext = addUtcDays(end, 1);
    windows.push({
      fromDay: cursor,
      toDay: end,
      intervalStart: `${cursor}T00:00:00Z`,
      intervalEnd: `${exclusiveNext}T00:00:00Z`,
    });
    cursor = exclusiveNext;
  }
  return windows;
}

export interface TargetBatch {
  /** 1-based batch index. */
  readonly index: number;
  /** Deterministic sub-run ID matching `IMPORT_RUN_ID_PATTERN` (<= 100 chars). */
  readonly batchRunId: string;
  /** Inclusive start UTC day (YYYY-MM-DD). */
  readonly fromDay: string;
  /** Inclusive end UTC day (YYYY-MM-DD). */
  readonly toDay: string;
  /** Number of target UTC days in this batch. */
  readonly dayCount: number;
}

/** Truncated run-ID prefix shared by `splitIntoTargetBatches` and `cleanup-run` orphan sweeps. */
export function batchRunBase(runId: string): string {
  const maxBase = 95; // reserves 5 chars for `-bNNN` within 100-char IMPORT_RUN_ID_PATTERN
  return runId.length > maxBase ? runId.slice(0, maxBase) : runId;
}

/** Sub-run ID of the 1-based batch `index` of a run: `<batchRunBase(runId)>-b<NNN>`. */
export function targetBatchRunId(runId: string, index: number): string {
  return `${batchRunBase(runId)}-b${String(index).padStart(3, "0")}`;
}

/** True when a staging key belongs to a batch of `runId` (`<batchRunBase(runId)>-bNNN/...`). */
export function isStagingKeyForRun(key: string, runId: string): boolean {
  const prefix = `${batchRunBase(runId)}-b`;
  if (!key.startsWith(prefix)) return false;
  return /^\d{3}\//.test(key.slice(prefix.length));
}

/**
 * Splits a target `[fromDay, toDay]` range into disjoint, stateless day batches for remote
 * `ImportWorkflow` execution. Each batch gets a deterministic `<runId>-b<NNN>` sub-run ID.
 */
export function splitIntoTargetBatches(
  runId: string,
  fromDay: string,
  toDay: string,
  batchDays = DEFAULT_BATCH_DAYS,
): TargetBatch[] {
  validateImportRunId(runId, "runId");
  if (!Number.isInteger(batchDays) || batchDays < 1 || batchDays > 30) {
    throw new UsageError("--batch-days must be an integer between 1 and 30");
  }
  if (fromDay > toDay) return [];
  const batches: TargetBatch[] = [];
  let cursor = fromDay;
  let index = 1;
  while (cursor <= toDay) {
    const candidateEnd = addUtcDays(cursor, batchDays - 1);
    const end = minUtcDay(candidateEnd, toDay);
    const exclusiveNext = addUtcDays(end, 1);
    const dayCount = Math.round(
      (Date.parse(`${exclusiveNext}T00:00:00Z`) - Date.parse(`${cursor}T00:00:00Z`)) / DAY_MS,
    );
    batches.push({
      index,
      batchRunId: targetBatchRunId(runId, index),
      fromDay: cursor,
      toDay: end,
      dayCount,
    });
    cursor = exclusiveNext;
    index++;
  }
  return batches;
}

/**
 * Estimates nominal worst-case Cloudflare Workflow step count (excluding `step.sleep`, which
 * does not count toward the step cap) for a remote import run so huge `--batch-days 1` runs fail
 * fast with split guidance instead of hitting `IMPORT_WORKFLOW` `limits.steps` (25,000, leaving
 * >4× headroom for export restarts, lease waits, and per-day lock heartbeats).
 *
 * Per batch nominal bound (single export attempt, no lease waits):
 *   1 (`export-start`) + `maxPollsPerBatch` (`export-status`) + 1 (`stage`)
 *   + 1 (`plan`) + `2 * dayCount` (`load <day>` + `refresh-lock`)
 *   + 1 (`finalize`) + 1 (`advance-watermark`)
 * Plus 4 fixed steps (`prepare-run`, `cleanup-run`, `stop-container`, overhead).
 */
export function estimateWorstCaseImportSteps(
  batches: readonly TargetBatch[],
  maxPollsPerBatch = MAX_POLLS_PER_BATCH,
): number {
  let steps = 4;
  for (const b of batches) {
    steps += 1 + maxPollsPerBatch + 1 + 1 + b.dayCount * 2 + 1 + 1;
  }
  return steps;
}

/**
 * Steps set aside for a profile snapshot, whose size is not known before its first request: 1 million
 * profiles (1,000 pages, 200 fetch steps of 5 pages, #299) read three times, 8 rate-limit waits each
 * time (a lock refresh and another fetch), then stage, plan, load, finalize and marker. This is the
 * largest profile count the run's step estimate covers.
 */
export const PROFILE_STEP_ALLOWANCE = 3 * (200 + 2 * MAX_RATE_LIMIT_WAITS) + 5;

/**
 * The same estimate `hapsu-jobs` makes in `prepare-run` (`apps/jobs/container/src/stage/cli.ts`):
 * a Mixpanel batch has no export polls, but each of its rate-limit waits adds a lock refresh and
 * another `stage`; a run that imports profiles adds {@link PROFILE_STEP_ALLOWANCE}.
 */
export function estimateImportRunSteps(
  source: "posthog" | "mixpanel",
  batches: readonly TargetBatch[],
  profiles: boolean,
): number {
  return (
    estimateWorstCaseImportSteps(
      batches,
      source === "mixpanel" ? 2 * MAX_RATE_LIMIT_WAITS : MAX_POLLS_PER_BATCH,
    ) + (source === "mixpanel" && profiles ? PROFILE_STEP_ALLOWANCE : 0)
  );
}

/** Validates a Hapsu `project_id` or scope token against X2's `SCOPE_TOKEN_PATTERN`. */
export function validateImportProjectId(raw: string, label = "--project"): string {
  const value = raw.trim();
  if (!IMPORT_SCOPE_PATTERN.test(value)) {
    throw new UsageError(
      `invalid ${label} "${raw}": must match ${IMPORT_SCOPE_PATTERN.source} (1-64 letters, digits, _, ., -)`,
    );
  }
  return value;
}

/** Validates an explicit `--run-id` / `--attach` ID against X2's `RUN_ID_PATTERN`. */
export function validateImportRunId(raw: string, label = "--run-id"): string {
  const value = raw.trim();
  if (!IMPORT_RUN_ID_PATTERN.test(value) || value.includes("..")) {
    throw new UsageError(
      `invalid ${label} "${raw}": must match ${IMPORT_RUN_ID_PATTERN.source} and contain no ".."`,
    );
  }
  return value;
}

/** Generates a valid X2 `run_id` (`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$`). */
export function newImportRunId(now: Date, source: "posthog" | "mixpanel" = "posthog"): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const suffix = randomBytes(4).toString("hex");
  return `${source}-${stamp}-${suffix}`;
}

/**
 * Generates a unique Cloudflare Workflow instance ID for one import attempt of `runId`,
 * so retries after an errored attempt and `--run-id` re-runs never collide
 * with a previous Workflow instance (N2). Replaces dots with hyphens so the ID also satisfies
 * Cloudflare Workflows instance ID and `gdpr_lease.py` owner rules (`[A-Za-z0-9_-]`).
 */
export function newWorkflowInstanceId(runId: string): string {
  const suffix = randomBytes(4).toString("hex");
  const safeBase = runId.replace(/[^A-Za-z0-9_-]/g, "-");
  const maxBase = 90; // Cloudflare instance IDs <= 100 chars; reserve 10 chars for "-w<8hex>"
  const base = safeBase.length > maxBase ? safeBase.slice(0, maxBase) : safeBase;
  return `${base}-w${suffix}`;
}

/** Normalizes an R2 prefix to either "" or ending with "/". */
export function normalizePrefix(raw: string | undefined): string {
  const trimmed = (raw ?? DEFAULT_IMPORT_PREFIX).trim().replace(/^\/+/, "");
  if (!trimmed) return "";
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}
