/**
 * `--verify` count comparison (brief 6.9):
 * Compares per-day, per-event-name counts in PostHog (HogQL API or local export files), or the
 * baselines written while staging a Mixpanel export, against `COUNT(DISTINCT event_id)` in Hapsu via Basin SQL, reconciling differences
 * against the run's counted discards and rejections.
 */

import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import { qualifiedTable, sqlString } from "@hapsu/mcp/src/tools/sql-text.ts";
import { addUtcDays, minUtcDay } from "./window.ts";

const VERIFY_SLICE_DAYS = 30;
const VERIFY_ROW_LIMIT = 10_000;
/**
 * Maximum share of PostHog HogQL rows that may be omitted by PostHog's own File Download Batch
 * Export (e.g. server-side 7-day `timestamp` lookback cutoff on historical windows and cross-day
 * duplicate UUID deduplication) before `--verify` fails hard. Hapsu-side loss (`missing_in_hapsu`)
 * is ALWAYS a hard failure (0 tolerance).
 */
export const DEFAULT_MAX_EXPORT_OMISSION_RATIO = 0.02;

export interface VerifyMismatch {
  readonly day: string;
  readonly eventName: string;
  readonly sourceCount: number;
  readonly explainedLoss: number;
  readonly expectedImported: number;
  readonly hapsuCount: number;
  readonly reason: "missing_in_hapsu" | "source_export_mismatch";
}

export interface VerifySurplus {
  readonly day: string;
  readonly eventName: string;
  readonly expectedImported: number;
  readonly hapsuCount: number;
  readonly extra: number;
}

/**
 * Where the source counts come from. `staged-export` has no second source to ask: the counts are
 * the ones recorded while staging, so it proves that everything exported arrived, not that the
 * vendor exported everything.
 */
export type VerifySourceKind = "posthog-hogql" | "local-files" | "staged-export";

export interface VerifyReport {
  readonly ok: boolean;
  readonly sourceKind: VerifySourceKind;
  readonly fromDay: string;
  readonly toDay: string;
  readonly checkedPairs: number;
  readonly totalSourceEvents: number;
  readonly totalExplainedLoss: number;
  readonly totalExportedDistinct: number;
  readonly totalExpectedImported: number;
  readonly totalHapsuEvents: number;
  readonly totalExportOmissions: number;
  readonly exportOmissionRatio: number;
  readonly mismatches: readonly VerifyMismatch[];
  readonly exportOmissions: readonly VerifyMismatch[];
  readonly surpluses: readonly VerifySurplus[];
  readonly truncatedSlices: readonly string[];
}

/** Printed with every profile check, because the counts cannot show it. */
export const PROFILE_SNAPSHOT_NOTE =
  "User profiles reflect Mixpanel's state when the import ran. Earlier values of a profile are not available and were not imported.";

export interface ProfileVerifyDay {
  /** Snapshot day `S`. */
  readonly day: string;
  readonly expected: number;
  readonly hapsuCount: number;
}

export interface ProfileVerifyReport {
  /** False when Hapsu holds fewer profiles of any snapshot day than were staged. */
  readonly ok: boolean;
  readonly days: readonly ProfileVerifyDay[];
  readonly totalExpected: number;
  readonly totalHapsu: number;
  readonly missing: readonly ProfileVerifyDay[];
  /** More than expected, for example after a second import onto the same day. Never a failure. */
  readonly surpluses: readonly ProfileVerifyDay[];
  readonly note: string;
}

/** A failed Basin SQL count query. `retryable` is the engine's own judgment. */
export class VerifyQueryError extends Error {
  override name = "VerifyQueryError";
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface QueryHapsuCountsOptions {
  readonly engine: QueryEngine;
  readonly namespace: string;
  readonly projectId: string;
  readonly fromDay: string;
  readonly toDay: string;
}

/**
 * Queries `COUNT(DISTINCT event_id)` per `(day, event_name)` from Hapsu in <=30-day slices
 * so even 365-day projects with many event names stay below Basin SQL's row cap.
 */
export async function queryHapsuEventCountsByDay(
  options: QueryHapsuCountsOptions,
): Promise<{ counts: Map<string, number>; truncatedSlices: string[] }> {
  const counts = new Map<string, number>();
  const truncatedSlices: string[] = [];
  const table = qualifiedTable(options.namespace, "events");
  const projectLiteral = sqlString(options.projectId);

  let cursor = options.fromDay;
  while (cursor <= options.toDay) {
    const candidateEnd = addUtcDays(cursor, VERIFY_SLICE_DAYS - 1);
    const sliceEnd = minUtcDay(candidateEnd, options.toDay);
    const exclusiveNext = addUtcDays(sliceEnd, 1);

    const sql = [
      "SELECT",
      "  CAST(__ingest_ts AS DATE) AS day,",
      "  event_name,",
      "  COUNT(DISTINCT event_id) AS events",
      `FROM ${table}`,
      `WHERE project_id = ${projectLiteral}`,
      `  AND __ingest_ts >= TIMESTAMP '${cursor} 00:00:00'`,
      `  AND __ingest_ts < TIMESTAMP '${exclusiveNext} 00:00:00'`,
      "GROUP BY 1, 2",
      "ORDER BY 1, 2",
      `LIMIT ${VERIFY_ROW_LIMIT}`,
    ].join("\n");

    const res = await options.engine.query(sql);
    if (!res.ok) {
      throw new VerifyQueryError(
        `Basin SQL verify query failed (${cursor}..${sliceEnd}): ${res.error.message}`,
        res.error.retryable,
      );
    }
    const cols = res.value.columns.map((c) => c.name.toLowerCase());
    const dayIdx = cols.indexOf("day");
    const nameIdx = cols.indexOf("event_name");
    const cntIdx = cols.indexOf("events");
    if (dayIdx === -1 || nameIdx === -1 || cntIdx === -1) {
      throw new Error(`Basin SQL verify query returned unexpected columns: ${cols.join(", ")}`);
    }

    if (res.value.rows.length >= VERIFY_ROW_LIMIT) {
      truncatedSlices.push(`basin:${cursor}..${sliceEnd}`);
    }

    for (const row of res.value.rows) {
      const day = normalizeSqlDate(row[dayIdx]);
      const eventName = String(row[nameIdx] ?? "");
      const cnt = Number(row[cntIdx] ?? 0);
      if (!day || !Number.isFinite(cnt)) continue;
      const key = `${day}\0${eventName}`;
      counts.set(key, (counts.get(key) ?? 0) + cnt);
    }

    cursor = exclusiveNext;
  }

  return { counts, truncatedSlices };
}

/** A day whose imported rows hold more physical rows than distinct `event_id`s (#306, #310). */
export interface ImportedCopiesDay {
  readonly day: string;
  readonly physical: number;
  readonly distinct: number;
}

/**
 * Days in `[fromDay, toDay]` where imported `events` rows (`__ingest_ts = received_at`, which
 * live rows never have) of the project hold more physical rows than distinct `event_id`s. The
 * load step drops IDs already stored, so any such day is a failure.
 */
export async function queryHapsuImportedCopies(
  options: QueryHapsuCountsOptions,
): Promise<ImportedCopiesDay[]> {
  const copies: ImportedCopiesDay[] = [];
  let cursor = options.fromDay;
  while (cursor <= options.toDay) {
    const sliceEnd = minUtcDay(addUtcDays(cursor, VERIFY_SLICE_DAYS - 1), options.toDay);
    const exclusiveNext = addUtcDays(sliceEnd, 1);
    const sql = [
      "SELECT",
      "  CAST(__ingest_ts AS DATE) AS day,",
      "  COUNT(*) AS physical_rows,",
      "  COUNT(DISTINCT event_id) AS distinct_ids",
      `FROM ${qualifiedTable(options.namespace, "events")}`,
      `WHERE project_id = ${sqlString(options.projectId)}`,
      `  AND __ingest_ts >= TIMESTAMP '${cursor} 00:00:00'`,
      `  AND __ingest_ts < TIMESTAMP '${exclusiveNext} 00:00:00'`,
      "  AND __ingest_ts = received_at",
      "GROUP BY 1",
    ].join("\n");
    const res = await options.engine.query(sql);
    if (!res.ok) {
      throw new VerifyQueryError(
        `Basin SQL copies query failed (${cursor}..${sliceEnd}): ${res.error.message}`,
        res.error.retryable,
      );
    }
    const names = res.value.columns.map((c) => c.name.toLowerCase());
    const [dayIdx, physIdx, distIdx] = ["day", "physical_rows", "distinct_ids"].map((n) =>
      names.indexOf(n),
    ) as [number, number, number];
    if (dayIdx === -1 || physIdx === -1 || distIdx === -1) {
      throw new Error(`Basin SQL copies query returned unexpected columns: ${names.join(", ")}`);
    }
    for (const row of res.value.rows) {
      const day = normalizeSqlDate(row[dayIdx]);
      const physical = Number(row[physIdx] ?? 0);
      const distinct = Number(row[distIdx] ?? 0);
      if (day && physical > distinct) copies.push({ day, physical, distinct });
    }
    cursor = exclusiveNext;
  }
  return copies;
}

/**
 * Imported Mixpanel profiles per snapshot day. The exact `__ingest_ts` separates them from live
 * `$identify` rows of the same day, which would otherwise hide missing ones.
 */
export async function queryHapsuProfileCounts(
  options: Pick<QueryHapsuCountsOptions, "engine" | "namespace" | "projectId"> & {
    readonly days: readonly string[];
  },
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (let i = 0; i < options.days.length; i += VERIFY_SLICE_DAYS) {
    const days = options.days.slice(i, i + VERIFY_SLICE_DAYS);
    const sql = [
      "SELECT",
      "  CAST(__ingest_ts AS DATE) AS day,",
      "  COUNT(DISTINCT event_id) AS profiles",
      `FROM ${qualifiedTable(options.namespace, "events")}`,
      `WHERE project_id = ${sqlString(options.projectId)}`,
      "  AND source_protocol = 'mixpanel'",
      "  AND event_name = '$identify'",
      // The bounds repeat what `IN` says, for partition pruning.
      `  AND __ingest_ts >= TIMESTAMP '${days[0]} 00:00:00'`,
      `  AND __ingest_ts <= TIMESTAMP '${days.at(-1)} 00:00:00'`,
      `  AND __ingest_ts IN (${days.map((day) => `TIMESTAMP '${day} 00:00:00'`).join(", ")})`,
      "GROUP BY 1",
    ].join("\n");
    const res = await options.engine.query(sql);
    if (!res.ok) {
      throw new VerifyQueryError(
        `Basin SQL profile verify query failed: ${res.error.message}`,
        res.error.retryable,
      );
    }
    const names = res.value.columns.map((c) => c.name.toLowerCase());
    const dayIdx = names.indexOf("day");
    const countIdx = names.indexOf("profiles");
    if (dayIdx === -1 || countIdx === -1) {
      throw new Error(
        `Basin SQL profile verify query returned unexpected columns: ${names.join(", ")}`,
      );
    }
    for (const row of res.value.rows) {
      const day = normalizeSqlDate(row[dayIdx]);
      if (day) counts.set(day, Number(row[countIdx] ?? 0));
    }
  }
  return counts;
}

export function reconcileProfiles(
  expected: ReadonlyMap<string, number>,
  hapsu: ReadonlyMap<string, number>,
): ProfileVerifyReport {
  const days = [...expected].map(([day, count]) => ({
    day,
    expected: count,
    hapsuCount: hapsu.get(day) ?? 0,
  }));
  const missing = days.filter((d) => d.hapsuCount < d.expected);
  return {
    ok: missing.length === 0,
    days,
    totalExpected: days.reduce((sum, d) => sum + d.expected, 0),
    totalHapsu: days.reduce((sum, d) => sum + d.hapsuCount, 0),
    missing,
    surpluses: days.filter((d) => d.hapsuCount > d.expected),
    note: PROFILE_SNAPSHOT_NOTE,
  };
}

export interface ReconcileInput {
  readonly sourceKind: VerifySourceKind;
  readonly fromDay: string;
  readonly toDay: string;
  readonly sourceCounts: ReadonlyMap<string, number>;
  readonly explainedLoss: ReadonlyMap<string, number>;
  readonly expectedDistinct: ReadonlyMap<string, number>;
  readonly hapsuCounts: ReadonlyMap<string, number>;
  readonly truncatedSlices: readonly string[];
  readonly maxExportOmissionRatio?: number;
}

/**
 * Reconciles per-(day, event_name) source counts against Hapsu's `COUNT(DISTINCT event_id)`.
 *
 * Fails whenever:
 *   1. Either PostHog HogQL or Basin SQL hit its row limit (`truncatedSlices.length > 0`).
 *   2. `hapsuCount < expectedLocal` (`missing_in_hapsu`, 0 tolerance).
 *   3. PostHog HogQL reports more distinct events than PostHog's File Download Batch Export
 *      delivered (`source_export_mismatch`) AND either there is no local staging baseline
 *      (`expectedDistinct.size === 0`) or the omission share exceeds `maxExportOmissionRatio`
 *      (default 2%, covering PostHog's server-side 7-day `timestamp` lookback cutoff on historical
 *      windows and cross-day duplicate UUID deduplication).
 */
export function reconcileCounts(input: ReconcileInput): VerifyReport {
  const maxOmissionRatio = input.maxExportOmissionRatio ?? DEFAULT_MAX_EXPORT_OMISSION_RATIO;
  const allKeys = new Set<string>([
    ...input.sourceCounts.keys(),
    ...input.expectedDistinct.keys(),
    ...input.hapsuCounts.keys(),
  ]);
  const sortedKeys = [...allKeys].sort();

  const mismatches: VerifyMismatch[] = [];
  const exportOmissions: VerifyMismatch[] = [];
  const surpluses: VerifySurplus[] = [];
  let totalSourceEvents = 0;
  let totalExplainedLoss = 0;
  let totalExportedDistinct = 0;
  let totalExpectedImported = 0;
  let totalHapsuEvents = 0;
  let totalExportOmissions = 0;

  for (const key of sortedKeys) {
    const sep = key.indexOf("\0");
    const day = sep === -1 ? key : key.slice(0, sep);
    const eventName = sep === -1 ? "" : key.slice(sep + 1);

    const sourceCount = input.sourceCounts.get(key) ?? 0;
    const explainedLoss = input.explainedLoss.get(key) ?? 0;
    const expectedFromSource = Math.max(0, sourceCount - explainedLoss);
    const expectedLocal = input.expectedDistinct.get(key) ?? 0;
    const expectedImported = input.expectedDistinct.size > 0 ? expectedLocal : expectedFromSource;
    const hapsuCount = input.hapsuCounts.get(key) ?? 0;

    totalSourceEvents += sourceCount;
    totalExplainedLoss += explainedLoss;
    totalExportedDistinct += expectedLocal;
    totalExpectedImported += expectedImported;
    totalHapsuEvents += hapsuCount;

    if (hapsuCount < expectedLocal) {
      mismatches.push({
        day,
        eventName,
        sourceCount,
        explainedLoss,
        expectedImported: expectedLocal,
        hapsuCount,
        reason: "missing_in_hapsu",
      });
    } else if (input.sourceKind === "posthog-hogql" && expectedFromSource > hapsuCount) {
      const entry: VerifyMismatch = {
        day,
        eventName,
        sourceCount,
        explainedLoss,
        expectedImported: expectedFromSource,
        hapsuCount,
        reason: "source_export_mismatch",
      };
      if (input.expectedDistinct.size > 0) {
        exportOmissions.push(entry);
        totalExportOmissions += expectedFromSource - hapsuCount;
      } else {
        mismatches.push(entry);
      }
    } else if (hapsuCount > expectedImported) {
      surpluses.push({
        day,
        eventName,
        expectedImported,
        hapsuCount,
        extra: hapsuCount - expectedImported,
      });
    }
  }

  const exportOmissionRatio = totalSourceEvents > 0 ? totalExportOmissions / totalSourceEvents : 0;
  if (exportOmissions.length > 0 && exportOmissionRatio > maxOmissionRatio) {
    mismatches.push(...exportOmissions);
  }

  return {
    ok: mismatches.length === 0 && input.truncatedSlices.length === 0,
    sourceKind: input.sourceKind,
    fromDay: input.fromDay,
    toDay: input.toDay,
    checkedPairs: sortedKeys.length,
    totalSourceEvents,
    totalExplainedLoss,
    totalExportedDistinct,
    totalExpectedImported,
    totalHapsuEvents,
    totalExportOmissions,
    exportOmissionRatio,
    mismatches,
    exportOmissions,
    surpluses,
    truncatedSlices: input.truncatedSlices,
  };
}

function normalizeSqlDate(raw: unknown): string | null {
  if (typeof raw === "string") {
    const m = raw.trim().match(/^(\d{4}-\d{2}-\d{2})/);
    return m?.[1] ?? null;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = Math.abs(raw) < 100_000 ? raw * 86_400_000 : raw;
    return new Date(ms).toISOString().slice(0, 10);
  }
  return null;
}
