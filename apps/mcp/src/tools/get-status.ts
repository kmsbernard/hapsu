/**
 * get_status: freshness (latest __ingest_ts / received_at), retention range and approximate
 * row counts of both tables, in one guarded query (brief 6.5, 5-minute cache).
 */

import { z } from "zod";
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
import { defineTool, type ToolContext } from "./types.ts";

export const getStatusInput = z.strictObject({ project_id: projectIdField });

export function getStatusSql(ctx: ToolContext, project: string | undefined): string {
  // Whole UTC days back to the oldest partition the weekly TTL job may not have dropped yet.
  const since = sqlTimestamp(
    new Date(startOfUtcDay(ctx.now()).getTime() - (TTL_DAYS + TTL_JOB_INTERVAL_DAYS) * DAY_MS),
  );
  const part = (label: string, table: string) =>
    `SELECT '${label}' AS table_name,
  COUNT(*) AS approx_rows,
  MIN(${INGEST_TS}) AS oldest_ingest_ts,
  MAX(${INGEST_TS}) AS latest_ingest_ts,
  MAX(received_at) AS latest_received_at
FROM ${qualifiedTable(ctx.namespace, table)}
WHERE ${INGEST_TS} >= ${since}${projectFilter(project)}`;
  return `${part(EVENTS_TABLE, EVENTS_TABLE)}\nUNION ALL\n${part(EDGES_TABLE, EDGES_TABLE)}\nLIMIT 2`;
}

export const getStatusTool = defineTool({
  name: "get_status",
  description:
    "Checks whether data is arriving and what range is queryable: per table (events, identity_edges) the " +
    "latest __ingest_ts and received_at, the lag behind now, the oldest retained __ingest_ts and an approximate " +
    "row count (COUNT(*), so at-least-once duplicates are included). Use it before analysis when results look " +
    `empty or stale; new events take about ${EXPECTED_VISIBILITY_SECONDS} s to become queryable.`,
  input: getStatusInput,
  cacheTtlSeconds: 300,
  async handler(input, ctx) {
    const sql = getStatusSql(ctx, effectiveProject(input, ctx));
    const run = await runToolQuery("get_status", ctx, sql);
    if (!run.ok) return run.failure;
    const { result } = run;
    const columns = columnNames(result);
    const now = ctx.now();

    const at = (name: string) => columns.indexOf(name);
    const freshness: Record<string, unknown> = {};
    for (const row of result.rows) {
      const table = String(row[at("table_name")]);
      const latest = parseEngineTimestamp(row[at("latest_ingest_ts")]);
      freshness[table] = {
        ingest_lag_seconds:
          latest === null
            ? null
            : Math.max(0, Math.round((now.getTime() - latest.getTime()) / 1000)),
      };
    }

    return success("get_status", {
      columns,
      rows: result.rows,
      data: {
        now: now.toISOString(),
        freshness,
        retention: {
          ttl_days: TTL_DAYS,
          cutoff: `${formatUtcMinute(new Date(now.getTime() - TTL_DAYS * DAY_MS))} UTC`,
          note: `Partitions older than ${TTL_DAYS} days by ${INGEST_TS} are dropped by a weekly job, so up to ${TTL_JOB_INTERVAL_DAYS} more days may still be visible.`,
        },
        expected_visibility_seconds: EXPECTED_VISIBILITY_SECONDS,
      },
      warnings: result.warnings,
      notes: [
        "approx_rows counts rows, including at-least-once duplicates; count events with COUNT(DISTINCT event_id).",
        "A NULL latest_ingest_ts means no rows in the retained range (for the selected project).",
      ],
      query: executedQuery(result),
    });
  },
});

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
