/**
 * metric_timeseries: UTC time-series aggregation for active_users, events, and RevenueCat revenue.
 *
 * Basin SQL invariants (PoC 1 + brief 6.3/6.5):
 * - Always uses `approx_distinct` for distinct counts (avoids 422 scan-budget rejections on
 *   identity-merged joins or multiple distinct aggregates).
 * - Revenue enforces `source_protocol = 'revenuecat'`, `environment = 'PRODUCTION'` by default,
 *   coalesces `json_get_float` / `json_get_int` for whole-number prices, and collapses retries via
 *   `GROUP BY project_id, event_id`.
 * - Breakdowns rank top-8 series in SQL over the already-aggregated rows (collapsing the tail into
 *   `(other)` for additive metrics) so `ORDER BY bucket LIMIT N` never cuts off the newest buckets.
 * - Parses engine timestamps via `parseEngineTimestamp` (supporting both strings and numeric epochs),
 *   fails loudly if returned rows match no expected bucket, and fills empty UTC buckets with 0 in
 *   the Worker. Never sums non-additive unique counts across days or breakdown series.
 */

import { z } from "zod";
import { MAX_LIMIT } from "../sql/guard.ts";
import {
  EVENTS_TABLE,
  effectiveProject,
  eventKindField,
  firstEdgeCte,
  INGEST_LOOKBACK_MS,
  INGEST_TS,
  noRowsForProjectWarning,
  personRowsSql,
  projectFilter,
  projectIdField,
  sharedExcludedNote,
  sharedRowsSql,
} from "./common.ts";
import { parseEngineTimestamp } from "./get-status.ts";
import { columnNames, executedQuery, failure, runToolQuery, success } from "./respond.ts";
import {
  DAY_MS,
  qualifiedTable,
  sqlInteger,
  sqlString,
  sqlTimestamp,
  sqlValue,
  startOfUtcDay,
} from "./sql-text.ts";
import { defineTool, type Issue, type ToolContext } from "./types.ts";
import { fitUiArray, UI_META_VERSION } from "./ui-meta.ts";

export const METRICS = ["active_users", "events", "revenue"] as const;
export type TimeseriesMetric = (typeof METRICS)[number];

export const INTERVALS = ["hour", "day", "week"] as const;
export type TimeseriesInterval = (typeof INTERVALS)[number];

export const BREAKDOWN_COLUMNS = [
  "platform",
  "country_code",
  "os_name",
  "app_version",
  "event_name",
] as const;
export type BreakdownColumn = (typeof BREAKDOWN_COLUMNS)[number];

const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
export const MAX_HOURLY_DAYS = 14;
export const MAX_TIMESERIES_DAYS = 180;
export const MAX_BREAKDOWN_SERIES = 8;
export const OTHER_SERIES_LABEL = "(other)";

export const metricTimeseriesInput = z.strictObject({
  metric: z
    .enum(METRICS)
    .describe(
      "Metric to plot: active_users (approx_distinct), events (approx_distinct event_id), or revenue (RevenueCat USD).",
    ),
  interval: z
    .enum(INTERVALS)
    .default("day")
    .describe("UTC bucket size: hour (max 14 days), day (default), or week (ISO Monday UTC)."),
  days: z
    .number()
    .int()
    .min(1)
    .max(MAX_TIMESERIES_DAYS)
    .default(30)
    .describe(
      `Lookback window in UTC days (1–${MAX_TIMESERIES_DAYS}, default 30; max ${MAX_HOURLY_DAYS} for hour).`,
    ),
  event_name: sqlValue(200)
    .optional()
    .describe(
      "Optional event_name filter (for active_users or events; not combined with revenue).",
    ),
  event_kind: eventKindField
    .optional()
    .describe(
      "Optional event_kind filter (for active_users or events; active_users defaults to track/screen/page when omitted).",
    ),
  breakdown_by: z
    .enum(BREAKDOWN_COLUMNS)
    .optional()
    .describe("Optional promoted-column breakdown (top 8 series ranked in SQL)."),
  merge_identity: z
    .boolean()
    .default(false)
    .describe("For active_users: merge anonymous_id → account via identity_edges (default false)."),
  include_sandbox: z
    .boolean()
    .default(false)
    .describe(
      "For revenue: include RevenueCat SANDBOX deliveries (default false, PRODUCTION only).",
    ),
  project_id: projectIdField,
});

export type MetricTimeseriesInput = z.output<typeof metricTimeseriesInput>;

/** Aligns `date` down to the start of its UTC hour, day, or ISO Monday week. */
export function startOfUtcBucket(date: Date, interval: TimeseriesInterval): Date {
  const ms = date.getTime();
  if (interval === "hour") return new Date(Math.floor(ms / HOUR_MS) * HOUR_MS);
  if (interval === "day") return startOfUtcDay(date);
  const dayStart = startOfUtcDay(date);
  const dow = dayStart.getUTCDay(); // 0=Sun..6=Sat
  const offsetDays = dow === 0 ? 6 : dow - 1;
  return new Date(dayStart.getTime() - offsetDays * DAY_MS);
}

export function formatBucketLabel(date: Date, interval: TimeseriesInterval): string {
  const iso = date.toISOString();
  if (interval === "hour") return `${iso.slice(0, 10)} ${iso.slice(11, 13)}:00`;
  return iso.slice(0, 10);
}

/** Normalizes an engine timestamp (string without zone, ISO string, or numeric epoch/us) to a UTC bucket label. */
export function normalizeBucketValue(raw: unknown, interval: TimeseriesInterval): string | null {
  const parsed = parseEngineTimestamp(raw);
  if (!parsed) return null;
  return formatBucketLabel(startOfUtcBucket(parsed, interval), interval);
}

/** Computes the complete ordered list of UTC bucket labels from window start through `now`. */
export function buildUtcBuckets(
  now: Date,
  days: number,
  interval: TimeseriesInterval,
): {
  readonly start: Date;
  readonly labels: readonly string[];
  readonly lastBucketPartial: boolean;
} {
  const stepMs = interval === "hour" ? HOUR_MS : interval === "day" ? DAY_MS : WEEK_MS;
  const endBucket = startOfUtcBucket(now, interval);
  const rawStart =
    interval === "hour"
      ? new Date(endBucket.getTime() - (days * 24 - 1) * HOUR_MS)
      : startOfUtcBucket(new Date(now.getTime() - (days - 1) * DAY_MS), interval);

  const labels: string[] = [];
  for (let t = rawStart.getTime(); t <= endBucket.getTime(); t += stepMs) {
    labels.push(formatBucketLabel(new Date(t), interval));
  }
  const lastBucketPartial = now.getTime() < endBucket.getTime() + stepMs;
  return { start: rawStart, labels, lastBucketPartial };
}

function buildBaseGroupedSql(
  ctx: ToolContext,
  input: MetricTimeseriesInput,
  bucketStart: Date,
): string {
  const ev = qualifiedTable(ctx.namespace, EVENTS_TABLE);
  const project = effectiveProject(input, ctx);
  const ingestFrom = new Date(bucketStart.getTime() - INGEST_LOOKBACK_MS);
  const qualifier = input.metric === "active_users" && input.merge_identity ? "e." : "";
  const timeWhere = [
    `${qualifier}${INGEST_TS} >= ${sqlTimestamp(ingestFrom)}`,
    `${qualifier}occurred_at >= ${sqlTimestamp(bucketStart)}`,
  ].join("\n  AND ");

  const extraFilters: string[] = [];
  if (input.metric === "active_users") {
    extraFilters.push(personRowsSql(qualifier));
  }
  if (input.event_name)
    extraFilters.push(`${qualifier}event_name = ${sqlString(input.event_name)}`);
  if (input.event_kind) {
    extraFilters.push(`${qualifier}event_kind = ${sqlString(input.event_kind)}`);
  } else if (input.metric === "active_users") {
    extraFilters.push(`${qualifier}event_kind IN ('track', 'screen', 'page')`);
  }
  const extraSql = extraFilters.length > 0 ? `\n  AND ${extraFilters.join("\n  AND ")}` : "";
  const bdCol = input.breakdown_by;

  if (input.metric === "revenue") {
    const envFilter = input.include_sandbox
      ? ""
      : `\n    AND json_get_str(properties, 'environment') = 'PRODUCTION'`;
    const bdInner = bdCol ? `, MIN(COALESCE(${bdCol}, '(unknown)')) AS series_key` : "";
    const bdOuter = bdCol ? ", series_key" : "";
    const groupBy = bdCol ? "GROUP BY 1, 2" : "GROUP BY 1";
    // Coalesce float/int getters so whole-number JSON prices are never dropped if json_get_float returns NULL.
    const priceExpr =
      "COALESCE(json_get_float(properties, 'price'), CAST(json_get_int(properties, 'price') AS DOUBLE))";
    return `SELECT date_trunc(${sqlString(input.interval)}, occurred_at) AS bucket${bdOuter},
       SUM(amount) AS value
FROM (
  SELECT project_id, event_id, MIN(occurred_at) AS occurred_at,
         MAX(${priceExpr}) AS amount${bdInner}
  FROM ${ev}
  WHERE ${INGEST_TS} >= ${sqlTimestamp(ingestFrom)}
    AND occurred_at >= ${sqlTimestamp(bucketStart)}${projectFilter(project).replace("\n  ", "\n    ")}
    AND source_protocol = 'revenuecat'${envFilter}
  GROUP BY project_id, event_id
) per_event
WHERE amount IS NOT NULL
${groupBy}`;
  }

  const bdSelect = bdCol ? `, COALESCE(${qualifier}${bdCol}, '(unknown)') AS series_key` : "";
  const groupBy = bdCol ? "GROUP BY 1, 2" : "GROUP BY 1";

  if (input.metric === "active_users" && input.merge_identity) {
    return `SELECT date_trunc(${sqlString(input.interval)}, e.occurred_at) AS bucket${bdSelect},
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS value
FROM ${ev} e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE ${timeWhere}${projectFilter(project, "e.")}${extraSql}
${groupBy}`;
  }

  const agg =
    input.metric === "active_users" ? "approx_distinct(distinct_id)" : "approx_distinct(event_id)";

  return `SELECT date_trunc(${sqlString(input.interval)}, occurred_at) AS bucket${bdSelect},
       ${agg} AS value
FROM ${ev}
WHERE ${timeWhere}${projectFilter(project)}${extraSql}
${groupBy}`;
}

/**
 * How many events `active_users` left out because their `distinct_id` is shared by many visitors
 * (#252): the same range and event filters, over the shared rows only. Delivery is at-least-once,
 * so events are counted once per (project_id, event_id), never per row.
 */
export function sharedEventsSql(
  ctx: ToolContext,
  input: MetricTimeseriesInput,
  bucketStart: Date,
): string {
  const ev = qualifiedTable(ctx.namespace, EVENTS_TABLE);
  const ingestFrom = new Date(bucketStart.getTime() - INGEST_LOOKBACK_MS);
  const filters = [
    `${INGEST_TS} >= ${sqlTimestamp(ingestFrom)}`,
    `occurred_at >= ${sqlTimestamp(bucketStart)}`,
    sharedRowsSql(),
  ];
  if (input.event_name) filters.push(`event_name = ${sqlString(input.event_name)}`);
  filters.push(
    input.event_kind
      ? `event_kind = ${sqlString(input.event_kind)}`
      : "event_kind IN ('track', 'screen', 'page')",
  );
  return `SELECT COUNT(*) AS shared_events
FROM (
  SELECT DISTINCT project_id, event_id
  FROM ${ev}
  WHERE ${filters.join("\n    AND ")}${projectFilter(effectiveProject(input, ctx))}
) AS shared_deliveries`;
}

export function metricTimeseriesSql(
  ctx: ToolContext,
  input: MetricTimeseriesInput,
  bucketStart: Date,
  fetchLimit: number,
): string {
  const project = effectiveProject(input, ctx);
  const needsMerge = input.metric === "active_users" && input.merge_identity;
  const baseQuery = buildBaseGroupedSql(ctx, input, bucketStart);

  if (!input.breakdown_by) {
    const prefix = needsMerge ? `WITH ${firstEdgeCte(ctx.namespace, project)}\n` : "";
    return `${prefix}${baseQuery}\nORDER BY 1\nLIMIT ${sqlInteger(fetchLimit)}`;
  }

  // Rank breakdown series in SQL over the already-aggregated rows (single scan of `events`) so
  // the row count is bounded by buckets × (MAX_BREAKDOWN_SERIES + 1) and never cuts newest buckets.
  const ctes: string[] = [];
  if (needsMerge) ctes.push(firstEdgeCte(ctx.namespace, project));
  ctes.push(`grouped AS (\n  ${baseQuery.replaceAll("\n", "\n  ")}\n)`);
  ctes.push(`with_totals AS (
  SELECT bucket, series_key, value,
         SUM(value) OVER (PARTITION BY series_key) AS series_total
  FROM grouped
)`);
  ctes.push(`ranked AS (
  SELECT bucket, series_key, value,
         DENSE_RANK() OVER (ORDER BY series_total DESC, series_key ASC) AS series_rank
  FROM with_totals
)`);

  const additive = input.metric !== "active_users";
  if (additive) {
    return `WITH ${ctes.join(",\n")}
SELECT bucket,
       CASE WHEN series_rank <= ${sqlInteger(MAX_BREAKDOWN_SERIES)} THEN series_key ELSE ${sqlString(OTHER_SERIES_LABEL)} END AS series_key,
       SUM(value) AS value
FROM ranked
GROUP BY 1, 2
ORDER BY 1, 2
LIMIT ${sqlInteger(fetchLimit)}`;
  }

  return `WITH ${ctes.join(",\n")}
SELECT bucket, series_key, value
FROM ranked
WHERE series_rank <= ${sqlInteger(MAX_BREAKDOWN_SERIES)}
ORDER BY 1, 2
LIMIT ${sqlInteger(fetchLimit)}`;
}

export const metricTimeseriesTool = defineTool({
  name: "metric_timeseries",
  description:
    "Computes a UTC time-series for active_users (approx_distinct over person kinds only, distinct_id_kind IN ('user', 'anonymous', 'unknown'), " +
    "defaulting to event_kind IN ('track', 'screen', 'page'); events whose distinct_id is shared by many visitors are left out and counted in data.shared_events_excluded), events (approx_distinct event_id), or " +
    "RevenueCat revenue (source_protocol = 'revenuecat', deduplicated by event_id, PRODUCTION by default) " +
    "at hour/day/week granularity with empty UTC buckets zero-filled. Optional promoted-column breakdowns rank " +
    "the top 8 series in SQL (collapsing the tail into '(other)' for additive metrics). Renders an interactive " +
    "chart and KPI strip in MCP Apps hosts.",
  input: metricTimeseriesInput,
  cacheTtlSeconds: 600,
  ui: { view: "timeseries", visibility: ["model", "app"] },
  async handler(input, ctx) {
    const issues: Issue[] = [];
    if (input.interval === "hour" && input.days > MAX_HOURLY_DAYS) {
      issues.push({
        code: "range_too_wide_for_hourly",
        message: `interval "hour" supports at most ${MAX_HOURLY_DAYS} days (got ${input.days}).`,
      });
    }
    if (input.metric === "revenue" && (input.event_name || input.event_kind)) {
      issues.push({
        code: "invalid_revenue_filter",
        message:
          "revenue queries already filter source_protocol = 'revenuecat' and cannot combine with event_name/event_kind.",
      });
    }
    if (input.metric !== "active_users" && input.merge_identity) {
      issues.push({
        code: "invalid_merge_identity",
        message: "merge_identity only applies when metric is active_users.",
      });
    }
    if (issues.length > 0) {
      return failure(
        "metric_timeseries",
        "invalid_input",
        issues.map((i) => i.message).join(" "),
        "Adjust interval, days, or metric-specific flags and try again.",
        { issues },
      );
    }

    const { start, labels, lastBucketPartial } = buildUtcBuckets(
      ctx.now(),
      input.days,
      input.interval,
    );
    const labelSet = new Set(labels);
    const maxSeriesSlots = input.breakdown_by ? MAX_BREAKDOWN_SERIES + 1 : 1;
    const rawLimit = Math.min(MAX_LIMIT, labels.length * maxSeriesSlots + 25);
    const sql = metricTimeseriesSql(ctx, input, start, rawLimit);
    const run = await runToolQuery("metric_timeseries", ctx, sql);
    if (!run.ok) return run.failure;

    const { result } = run;
    if (result.rows.length >= rawLimit) {
      return failure(
        "metric_timeseries",
        "invalid_input",
        `Breakdown returned at least ${rawLimit} rows (expected at most ${labels.length * maxSeriesSlots} after top-${MAX_BREAKDOWN_SERIES} ranking), which would truncate recent buckets.`,
        "Narrow the days range, use a coarser interval (day/week), or omit breakdown_by.",
        { query: { sql: result.sql, stage: "query" } },
      );
    }

    const cols = columnNames(result);
    const idxBucket = cols.indexOf("bucket");
    const idxSeries = cols.indexOf("series_key");
    const idxVal = cols.indexOf("value");

    const warnings: Issue[] = [...result.warnings];
    const project = effectiveProject(input, ctx);
    if (project !== undefined && result.rows.length === 0) {
      warnings.push(noRowsForProjectWarning(input, project));
    }
    const notes: string[] = [];

    // active_users counts people only; say how many shared-ID events that left out (#252).
    let sharedEventsExcluded: number | null = null;
    if (input.metric === "active_users") {
      const shared = await runToolQuery(
        "metric_timeseries",
        ctx,
        sharedEventsSql(ctx, input, start),
      );
      if (shared.ok) {
        const at = columnNames(shared.result).indexOf("shared_events");
        const n = Number(shared.result.rows[0]?.[at] ?? 0);
        sharedEventsExcluded = Number.isFinite(n) ? n : null;
        if (sharedEventsExcluded !== null && sharedEventsExcluded > 0) {
          notes.push(sharedExcludedNote(sharedEventsExcluded));
        }
      } else {
        warnings.push({
          code: "shared_events_count_failed",
          message:
            "Could not count the events left out because their distinct_id is shared by many visitors (distinct_id_kind = 'shared'); the active_users values are unaffected.",
        });
      }
    }

    const additive = input.metric !== "active_users";
    const seriesTotals = new Map<string, number>();
    const grid = new Map<string, Map<string, number>>();
    const singleSeriesName =
      input.metric === "active_users"
        ? "active_users"
        : input.metric === "events"
          ? "events"
          : "revenue_usd";

    let matchedRows = 0;
    for (const row of result.rows) {
      const bucket = normalizeBucketValue(row[idxBucket], input.interval);
      if (!bucket || !labelSet.has(bucket)) continue;
      const num = Number(row[idxVal] ?? 0);
      if (!Number.isFinite(num)) continue;
      matchedRows++;
      const series = idxSeries >= 0 ? String(row[idxSeries] ?? "(unknown)") : singleSeriesName;

      let sMap = grid.get(series);
      if (!sMap) {
        sMap = new Map();
        grid.set(series, sMap);
      }
      sMap.set(bucket, (sMap.get(bucket) ?? 0) + num);
      seriesTotals.set(series, (seriesTotals.get(series) ?? 0) + num);
    }

    if (result.rows.length > 0 && matchedRows === 0) {
      return failure(
        "metric_timeseries",
        "internal",
        `Engine returned ${result.rows.length} row(s), but none matched expected ${input.interval} UTC buckets (${labels[0]}..${labels[labels.length - 1]}).`,
        "Verify date_trunc timestamp formatting on this Basin SQL version or query via run_sql.",
        { query: { sql: result.sql, stage: "query" } },
      );
    }

    // Keep `(other)` at the end; sort real series descending by total.
    const sortedSeries = [...seriesTotals.entries()]
      .sort((a, b) => {
        if (a[0] === OTHER_SERIES_LABEL) return 1;
        if (b[0] === OTHER_SERIES_LABEL) return -1;
        return b[1] - a[1];
      })
      .map(([k]) => k);

    let keptSeries: string[];
    let omittedSeriesCount = 0;
    if (sortedSeries.length === 0) {
      keptSeries = [singleSeriesName];
    } else if (sortedSeries.length <= MAX_BREAKDOWN_SERIES + (additive ? 1 : 0)) {
      keptSeries = sortedSeries;
    } else {
      // Defensive cap if SQL ties produce > MAX_BREAKDOWN_SERIES rows for DENSE_RANK <= 8.
      keptSeries = sortedSeries.slice(0, MAX_BREAKDOWN_SERIES);
      const rest = sortedSeries.slice(MAX_BREAKDOWN_SERIES);
      omittedSeriesCount = rest.length;
      if (additive) {
        const otherMap = grid.get(OTHER_SERIES_LABEL) ?? new Map<string, number>();
        for (const s of rest) {
          if (s === OTHER_SERIES_LABEL) continue;
          const m = grid.get(s);
          if (!m) continue;
          for (const [b, v] of m) {
            otherMap.set(b, (otherMap.get(b) ?? 0) + v);
          }
        }
        grid.set(OTHER_SERIES_LABEL, otherMap);
        if (!keptSeries.includes(OTHER_SERIES_LABEL)) keptSeries.push(OTHER_SERIES_LABEL);
      }
    }

    // Fill empty UTC buckets with 0 for every kept series.
    const seriesList = keptSeries.map((name) => {
      const m = grid.get(name);
      return {
        name,
        values: labels.map((b) => {
          const raw = m?.get(b) ?? 0;
          return input.metric === "revenue" ? Number(raw.toFixed(2)) : raw;
        }),
      };
    });

    // Build compact TSV text rows: omit zero rows on breakdowns to keep LLM token usage low
    // (the UI chart always receives the complete zero-filled series in `_meta.hapsu_ui`).
    const textColumns = input.breakdown_by
      ? ["bucket_utc", input.breakdown_by, "value"]
      : ["bucket_utc", "value"];
    const textRows: (string | number)[][] = [];
    for (let bi = 0; bi < labels.length; bi++) {
      const bucket = labels[bi] as string;
      for (const s of seriesList) {
        const val = s.values[bi] ?? 0;
        if (input.breakdown_by) {
          if (val !== 0) textRows.push([bucket, s.name, val]);
        } else {
          textRows.push([bucket, val]);
        }
      }
    }

    // Honest KPI summary (never sum non-additive active_users across buckets or series).
    const completedCount = lastBucketPartial ? Math.max(0, labels.length - 1) : labels.length;
    const primaryValues =
      !input.breakdown_by && seriesList[0]
        ? seriesList[0].values
        : additive
          ? labels.map((_, bi) => seriesList.reduce((acc, s) => acc + (s.values[bi] ?? 0), 0))
          : null;

    let summary: Record<string, unknown>;
    if (primaryValues) {
      const completed = primaryValues.slice(0, completedCount);
      const latestCompleted = completed.length > 0 ? (completed[completed.length - 1] ?? 0) : null;
      const prevCompleted = completed.length > 1 ? (completed[completed.length - 2] ?? 0) : null;
      const deltaPct =
        latestCompleted !== null && prevCompleted !== null && prevCompleted !== 0
          ? Number((((latestCompleted - prevCompleted) / Math.abs(prevCompleted)) * 100).toFixed(1))
          : null;
      const currentPartial = primaryValues[primaryValues.length - 1] ?? 0;
      const total = additive
        ? Number(
            primaryValues.reduce((a, b) => a + b, 0).toFixed(input.metric === "revenue" ? 2 : 0),
          )
        : null;
      const avgCompleted =
        completed.length > 0
          ? Number((completed.reduce((a, b) => a + b, 0) / completed.length).toFixed(1))
          : null;
      const peak = primaryValues.length > 0 ? Math.max(...primaryValues) : 0;

      summary = {
        additive,
        total,
        avg_completed: avgCompleted,
        peak,
        latest_completed: latestCompleted,
        delta_pct: deltaPct,
        current_partial: currentPartial,
      };
    } else {
      summary = {
        additive: false,
        note: "Unique users across breakdown series are non-additive; switch series in the viewer to inspect each segment.",
      };
    }

    notes.push(`Last bucket (${labels[labels.length - 1]} UTC) is partial.`);
    if (input.breakdown_by) {
      notes.push(
        "Zero-value breakdown rows are omitted from TSV text; the viewer plots all zero-filled UTC buckets.",
      );
    }
    if (input.metric === "active_users" || input.metric === "events") {
      notes.push(
        "Counts use approx_distinct (~0.3–1% error) to stay within Basin SQL scan budgets.",
      );
    }

    const uiMeta = fitUiArray(seriesList, (slice, uiTruncated) => ({
      v: UI_META_VERSION,
      view: "timeseries",
      metric: input.metric,
      interval: input.interval,
      days: input.days,
      project_id: effectiveProject(input, ctx) ?? null,
      event_name: input.event_name ?? null,
      event_kind: input.event_kind ?? null,
      breakdown_by: input.breakdown_by ?? null,
      merge_identity: input.merge_identity,
      include_sandbox: input.include_sandbox,
      additive,
      y_format: input.metric === "revenue" ? "currency" : "number",
      buckets: labels,
      last_bucket_partial: lastBucketPartial,
      series: slice,
      omitted_series: omittedSeriesCount,
      summary,
      ui_truncated: uiTruncated,
    }));

    return success("metric_timeseries", {
      columns: textColumns,
      rows: textRows,
      format: "tsv",
      data: {
        metric: input.metric,
        interval: input.interval,
        days: input.days,
        project_id: effectiveProject(input, ctx) ?? null,
        breakdown_by: input.breakdown_by ?? null,
        bucket_count: labels.length,
        last_bucket_partial: lastBucketPartial,
        summary,
        ...(input.metric === "active_users"
          ? { shared_events_excluded: sharedEventsExcluded }
          : {}),
      },
      warnings,
      notes,
      query: executedQuery(result),
      uiMeta,
    });
  },
});
