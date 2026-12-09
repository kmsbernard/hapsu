/**
 * get_status: freshness (latest __ingest_ts / received_at), retention range, approximate
 * row counts of both tables, and `reset_past` event counts, in one guarded query
 * (brief 6.5, 5-minute cache).
 */

import { z } from "zod";
import {
  QUARANTINE_RECENT_DAYS,
  QUARANTINE_RETENTION_DAYS,
  type QuarantineStatus,
  summarizeQuarantineRows,
  unavailableQuarantineStatus,
  windowSinceDay,
} from "../quarantine/index.ts";
import {
  EDGES_TABLE,
  EVENTS_TABLE,
  EXPECTED_VISIBILITY_SECONDS,
  effectiveProject,
  INGEST_TS,
  projectFilter,
  projectIdField,
  TTL_DAYS,
  TTL_JOB_INTERVAL_DAYS,
} from "./common.ts";
import { columnNames, executedQuery, runToolQuery, success } from "./respond.ts";
import {
  DAY_MS,
  formatUtcMinute,
  qualifiedTable,
  sqlTimestamp,
  startOfUtcDay,
} from "./sql-text.ts";
import { defineTool, type Issue, type ToolContext } from "./types.ts";

/** Number of UTC calendar days (including today) covered by `reset_past_rows_7d`. */
export const RESET_PAST_RECENT_DAYS = 7;

/** Start of the inclusive UTC calendar-day window for recent `reset_past` counts (today + preceding 6 UTC days). */
export function resetPastRecentSince(now: Date): Date {
  return new Date(startOfUtcDay(now).getTime() - (RESET_PAST_RECENT_DAYS - 1) * DAY_MS);
}

export const getStatusInput = z.strictObject({ project_id: projectIdField });

export function getStatusSql(ctx: ToolContext, project: string | undefined): string {
  // Whole UTC days back to the oldest partition the weekly TTL job may not have dropped yet.
  const now = ctx.now();
  const since = sqlTimestamp(
    new Date(startOfUtcDay(now).getTime() - (TTL_DAYS + TTL_JOB_INTERVAL_DAYS) * DAY_MS),
  );
  const recentSince = sqlTimestamp(resetPastRecentSince(now));
  const filter = projectFilter(project);
  const events = `SELECT '${EVENTS_TABLE}' AS table_name,
  COUNT(*) AS approx_rows,
  MIN(${INGEST_TS}) AS oldest_ingest_ts,
  MAX(${INGEST_TS}) AS latest_ingest_ts,
  MAX(received_at) AS latest_received_at,
  COUNT(CASE WHEN time_basis = 'reset_past' THEN 1 END) AS reset_past_rows,
  COUNT(CASE WHEN time_basis = 'reset_past' AND ${INGEST_TS} >= ${recentSince} THEN 1 END) AS reset_past_rows_7d
FROM ${qualifiedTable(ctx.namespace, EVENTS_TABLE)}
WHERE ${INGEST_TS} >= ${since}${filter}`;
  const edges = `SELECT '${EDGES_TABLE}' AS table_name,
  COUNT(*) AS approx_rows,
  MIN(${INGEST_TS}) AS oldest_ingest_ts,
  MAX(${INGEST_TS}) AS latest_ingest_ts,
  MAX(received_at) AS latest_received_at,
  CAST(NULL AS BIGINT) AS reset_past_rows,
  CAST(NULL AS BIGINT) AS reset_past_rows_7d
FROM ${qualifiedTable(ctx.namespace, EDGES_TABLE)}
WHERE ${INGEST_TS} >= ${since}${filter}`;
  return `${events}\nUNION ALL\n${edges}\nLIMIT 2`;
}

export const getStatusTool = defineTool({
  name: "get_status",
  description:
    "Checks whether data is arriving and what range is queryable: per table (events, identity_edges) the " +
    "latest __ingest_ts and received_at, the lag behind now, the oldest retained __ingest_ts, an approximate " +
    "row count (COUNT(*), so at-least-once duplicates are included), counts of events rows with " +
    `time_basis = 'reset_past' (retained and the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, ` +
    "i.e. __ingest_ts >= UTC midnight 6 days ago, flagging >30-day events clamped to arrival time), and " +
    `quarantined/discarded ingest event counts per reason and UTC day (last ${QUARANTINE_RETENTION_DAYS} UTC ` +
    `days and recent ${QUARANTINE_RECENT_DAYS} UTC days). Use it before analysis when results look empty, ` +
    "stale, missing a class of events, or unexpectedly spiked; new events take about " +
    `${EXPECTED_VISIBILITY_SECONDS} s to become queryable.`,
  input: getStatusInput,
  cacheTtlSeconds: 300,
  async handler(input, ctx) {
    const project = effectiveProject(input, ctx);
    const now = ctx.now();
    const sql = getStatusSql(ctx, project);
    const [run, quarantineResult] = await Promise.all([
      runToolQuery("get_status", ctx, sql),
      readQuarantineStatus(ctx, project, now),
    ]);
    if (!run.ok) return run.failure;
    const { result } = run;
    const columns = columnNames(result);
    const recentSinceIso = resetPastRecentSince(now).toISOString();

    const at = (name: string) => columns.indexOf(name);
    const freshness: Record<string, unknown> = {};
    const resetPastCol = at("reset_past_rows");
    const resetPastRecentCol = at("reset_past_rows_7d");
    let resetPastRows: number | null = null;
    let resetPastRows7d: number | null = null;

    for (const row of result.rows) {
      const table = String(row[at("table_name")]);
      const latest = parseEngineTimestamp(row[at("latest_ingest_ts")]);
      freshness[table] = {
        ingest_lag_seconds:
          latest === null
            ? null
            : Math.max(0, Math.round((now.getTime() - latest.getTime()) / 1000)),
      };
      if (table === EVENTS_TABLE) {
        if (resetPastCol >= 0) resetPastRows = parseRowCount(row[resetPastCol]);
        if (resetPastRecentCol >= 0) resetPastRows7d = parseRowCount(row[resetPastRecentCol]);
      }
    }

    const warnings: Issue[] = [...result.warnings];
    if ((resetPastRows ?? 0) > 0 || (resetPastRows7d ?? 0) > 0) {
      warnings.push({
        code: "reset_past_events_present",
        message:
          `${resetPastRows ?? 0} retained event row(s) (${resetPastRows7d ?? 0} in the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, since ${recentSinceIso}) ` +
          "have time_basis = 'reset_past' (events older than 30 days clamped to arrival time; original_at is preserved). " +
          "If this is an unintended historical replay, use `hapsu import posthog` for PostHog history (Segment has no historical importer in v0).",
      });
    }

    const quarantine = quarantineResult.status;
    if (quarantineResult.errorWarning) {
      warnings.push(quarantineResult.errorWarning);
    } else if (quarantine.available && (quarantine.quarantined_total ?? 0) > 0) {
      const topReasons = Object.entries(quarantine.by_reason)
        .slice(0, 5)
        .map(([reason, count]) => `${reason}=${count}`)
        .join(", ");
      warnings.push({
        code: "quarantined_events_present",
        message:
          `${quarantine.quarantined_total} event(s) were quarantined in the last ${quarantine.retention_days} UTC days ` +
          `(${quarantine.recent_7d_quarantined ?? 0} in the ${quarantine.recent_window_days} UTC calendar days including today, since ${quarantine.recent_since_day}; ` +
          `top reasons: ${topReasons}). ` +
          "Quarantined events are answered HTTP 200 by ingest and not stored in Basin; inspect data.quarantine.by_reason and data.quarantine.by_day.",
      });
    }

    return success("get_status", {
      columns,
      rows: result.rows,
      data: {
        now: now.toISOString(),
        freshness,
        reset_past: {
          retained_rows: resetPastRows,
          recent_7d_rows: resetPastRows7d,
          recent_window_days: RESET_PAST_RECENT_DAYS,
          recent_since: recentSinceIso,
        },
        quarantine,
        retention: {
          ttl_days: TTL_DAYS,
          cutoff: `${formatUtcMinute(new Date(now.getTime() - TTL_DAYS * DAY_MS))} UTC`,
          note: `Partitions older than ${TTL_DAYS} days by ${INGEST_TS} are dropped by a weekly job, so up to ${TTL_JOB_INTERVAL_DAYS} more days may still be visible.`,
        },
        expected_visibility_seconds: EXPECTED_VISIBILITY_SECONDS,
      },
      warnings,
      notes: [
        "approx_rows counts rows, including at-least-once duplicates; count events with COUNT(DISTINCT event_id).",
        "A NULL latest_ingest_ts means no rows in the retained range (for the selected project).",
        `reset_past_rows (and reset_past_rows_7d for the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, __ingest_ts >= ${recentSinceIso}) counts events older than 30 days whose occurred_at was clamped to received_at (original_at preserved).`,
        `data.quarantine reports per-reason and per-UTC-day quarantined and intentionally discarded ingest counts over the last ${quarantine.retention_days} UTC days (recent ${quarantine.recent_window_days}d since ${quarantine.recent_since_day}); quarantined events return HTTP 200 and are not stored in Basin.`,
      ],
      query: executedQuery(result),
    });
  },
});

async function readQuarantineStatus(
  ctx: ToolContext,
  project: string | undefined,
  now: Date,
): Promise<{ readonly status: QuarantineStatus; readonly errorWarning?: Issue }> {
  if (!ctx.quarantineStore) {
    return {
      status: unavailableQuarantineStatus(
        "quarantine counter store is not configured in this environment",
        { now },
      ),
    };
  }
  try {
    const sinceDay = windowSinceDay(now, QUARANTINE_RETENTION_DAYS);
    const reply = await ctx.quarantineStore.query({
      ...(project !== undefined ? { project_id: project } : {}),
      since_day: sinceDay,
    });
    return {
      status: summarizeQuarantineRows(reply.rows, {
        now,
        retentionDays: reply.retention_days,
        recentWindowDays: QUARANTINE_RECENT_DAYS,
      }),
    };
  } catch (err) {
    const label =
      err instanceof Error && err.name === "QuarantineStoreTimeout"
        ? "timeout"
        : err instanceof Error && err.message === "malformed_reply"
          ? "malformed_reply"
          : err instanceof Error
            ? err.name
            : typeof err;
    const reason = `quarantine counter store read failed (${label})`;
    return {
      status: unavailableQuarantineStatus(reason, { now }),
      errorWarning: {
        code: "quarantine_counts_unavailable",
        message: `Quarantine and discarded event counters could not be read (${label}); quarantined events may be present.`,
      },
    };
  }
}

function parseRowCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/**
 * Engine timestamps arrive as strings without a zone (UTC by contract) or as epoch numbers.
 * Returns null for anything else rather than guessing.
 */
export function parseEngineTimestamp(value: unknown): Date | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Basin returns Iceberg timestamps as microseconds when numeric.
    const ms = value > 1e14 ? value / 1000 : value;
    return new Date(ms);
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const s = value.trim().replace(" ", "T");
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
  const d = new Date(hasZone ? s : `${s}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}
