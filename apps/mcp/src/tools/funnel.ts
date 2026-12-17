/**
 * funnel: ordered 2- or 3-step conversion funnel using the verified 2-scan template
 * (brief 6.3, 6.5; get_schema topic `funnels`).
 *
 * - Scan 1 finds each person's earliest step-1 timestamp `t1`.
 * - Scan 2 scans step 2 (and optional step 3) once, computing the earliest step-2 timestamp at or
 *   after `t1` and (for 3 steps) the latest step-3 timestamp.
 * - Without `conversion_window_hours` this 2-scan form is exact; with `conversion_window_hours`,
 *   the window is anchored to each person's first step-1 event in the range.
 */

import { z } from "zod";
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
import { UI_META_VERSION } from "./ui-meta.ts";

export const MAX_FUNNEL_DAYS = 180;
export const MAX_CONVERSION_WINDOW_HOURS = 720;

const funnelStepSchema = z.strictObject({
  event_name: sqlValue(200).describe("Exact event_name for this step."),
  event_kind: eventKindField.optional().describe("Optional event_kind filter for this step."),
  label: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe("Optional human-readable label for display."),
});

export const funnelInput = z.strictObject({
  steps: z
    .array(funnelStepSchema)
    .min(2, "funnel needs at least 2 steps")
    .max(3, "The 2-scan funnel supports 2 or 3 steps")
    .describe("Ordered list of 2 or 3 distinct funnel steps."),
  days: z
    .number()
    .int()
    .min(1)
    .max(MAX_FUNNEL_DAYS)
    .default(30)
    .describe(`Lookback window in UTC days (1–${MAX_FUNNEL_DAYS}, default 30).`),
  conversion_window_hours: z
    .number()
    .int()
    .min(1)
    .max(MAX_CONVERSION_WINDOW_HOURS)
    .optional()
    .describe(
      `Optional maximum hours after each person's first step-1 event in the range for downstream steps to count (1–${MAX_CONVERSION_WINDOW_HOURS}).`,
    ),
  merge_identity: z
    .boolean()
    .default(true)
    .describe("Merge anonymous_id → account via identity_edges (default true)."),
  project_id: projectIdField,
});

export type FunnelInput = z.output<typeof funnelInput>;

function stepPredicate(
  step: { readonly event_name: string; readonly event_kind?: string | undefined },
  qualifier: string,
): string {
  const parts = [`${qualifier}event_name = ${sqlString(step.event_name)}`];
  if (step.event_kind) parts.push(`${qualifier}event_kind = ${sqlString(step.event_kind)}`);
  return parts.join(" AND ");
}

/**
 * Generates the verified 2-scan ordered funnel SQL for 2 or 3 steps (docs/evidence/poc-1.json).
 * No window functions over `events` and no `COUNT(DISTINCT)` on the identity join.
 */
export function funnelSql(ctx: ToolContext, input: FunnelInput): string {
  const ev = qualifiedTable(ctx.namespace, EVENTS_TABLE);
  const project = effectiveProject(input, ctx);
  const fromDate = startOfUtcDay(new Date(ctx.now().getTime() - (input.days - 1) * DAY_MS));
  const ingestFrom = new Date(fromDate.getTime() - INGEST_LOOKBACK_MS);

  const timeWhere = (indent: string) =>
    `e.${INGEST_TS} >= ${sqlTimestamp(ingestFrom)}\n${indent}AND e.occurred_at >= ${sqlTimestamp(fromDate)}${projectFilter(project, "e.").replace("\n  ", `\n${indent}`)}`;

  const actorExpr = input.merge_identity ? "COALESCE(fe.to_id, e.distinct_id)" : "e.distinct_id";
  const fromEvents = (indent: string) =>
    input.merge_identity
      ? `FROM ${ev} e\n${indent}LEFT JOIN first_edge fe\n${indent}  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id`
      : `FROM ${ev} e`;

  const step1 = input.steps[0] as FunnelInput["steps"][number];
  const step2 = input.steps[1] as FunnelInput["steps"][number];
  const step3 = input.steps[2];

  const windowBound =
    input.conversion_window_hours !== undefined
      ? ` AND x.occurred_at <= s.t1 + INTERVAL '${sqlInteger(input.conversion_window_hours)} hours'`
      : "";

  const downstreamEventNames = [
    ...new Set([step2.event_name, ...(step3 ? [step3.event_name] : [])]),
  ];
  const downstreamFilter =
    downstreamEventNames.length === 1
      ? `e.event_name = ${sqlString(downstreamEventNames[0] as string)}`
      : `e.event_name IN (${downstreamEventNames.map(sqlString).join(", ")})`;

  const ctes: string[] = [];
  if (input.merge_identity) ctes.push(firstEdgeCte(ctx.namespace, project));

  ctes.push(`step1 AS (
  SELECT e.project_id, ${actorExpr} AS person_id, MIN(e.occurred_at) AS t1
  ${fromEvents("  ")}
  WHERE ${timeWhere("  ")}
    AND ${personRowsSql("e.", "    ")}
    AND ${stepPredicate(step1, "e.")}
  GROUP BY 1, 2
)`);

  const step2Case = `MIN(CASE WHEN ${stepPredicate(step2, "x.")} AND x.occurred_at >= s.t1${windowBound} THEN x.occurred_at END) AS t2`;
  const step3Case = step3
    ? `,\n         MAX(CASE WHEN ${stepPredicate(step3, "x.")}${windowBound} THEN x.occurred_at END) AS last3`
    : "";

  ctes.push(`per_person AS (
  SELECT s.project_id, s.person_id,
         ${step2Case}${step3Case}
  FROM step1 s
  LEFT JOIN (
    SELECT e.project_id, ${actorExpr} AS person_id, e.event_kind, e.event_name, e.occurred_at
    ${fromEvents("    ")}
    WHERE ${timeWhere("    ")}
      AND ${personRowsSql("e.", "      ")}
      AND ${downstreamFilter}
  ) x ON x.project_id = s.project_id AND x.person_id = s.person_id
  GROUP BY s.project_id, s.person_id
)`);

  const selectCols = [
    "COUNT(*) AS step1",
    "COUNT(t2) AS step2",
    ...(step3 ? ["SUM(CASE WHEN last3 >= t2 THEN 1 ELSE 0 END) AS step3"] : []),
  ];

  return `WITH ${ctes.join(",\n")}
SELECT ${selectCols.join(",\n       ")}
FROM per_person
LIMIT 1`;
}

/**
 * How many step-1 events the funnel left out because their `distinct_id` is shared by many
 * visitors (#252): same range, over the shared rows only, once per (project_id, event_id) since
 * delivery is at-least-once.
 */
export function funnelSharedSql(ctx: ToolContext, input: FunnelInput): string {
  const ev = qualifiedTable(ctx.namespace, EVENTS_TABLE);
  const project = effectiveProject(input, ctx);
  const fromDate = startOfUtcDay(new Date(ctx.now().getTime() - (input.days - 1) * DAY_MS));
  const ingestFrom = new Date(fromDate.getTime() - INGEST_LOOKBACK_MS);
  const step1 = input.steps[0] as FunnelInput["steps"][number];
  return `SELECT COUNT(*) AS shared_events
FROM (
  SELECT DISTINCT e.project_id, e.event_id
  FROM ${ev} e
  WHERE e.${INGEST_TS} >= ${sqlTimestamp(ingestFrom)}
    AND e.occurred_at >= ${sqlTimestamp(fromDate)}${projectFilter(project, "e.")}
    AND ${sharedRowsSql("e.")}
    AND ${stepPredicate(step1, "e.")}
) AS shared_deliveries`;
}

export const funnelTool = defineTool({
  name: "funnel",
  description:
    "Computes an ordered 2- or 3-step conversion funnel using a verified 2-scan Basin SQL template " +
    "with optional identity_edges merging (default true), over person kinds only (distinct_id_kind IN ('user', 'anonymous', 'unknown')); " +
    "step-1 events whose distinct_id is shared by many visitors are left out and counted in data.shared_events_excluded. " +
    "Exact without conversion_window_hours; when " +
    "conversion_window_hours is set, the window is anchored to each person's first step-1 event in the range. " +
    "Steps must be distinct. Returns per-step users, conversion rates, and drop-off counts, and renders an " +
    "interactive horizontal funnel view in MCP Apps hosts.",
  input: funnelInput,
  cacheTtlSeconds: 600,
  ui: { view: "funnel", visibility: ["model", "app"] },
  async handler(input, ctx) {
    const stepKeys = input.steps.map((s) => `${s.event_name}\0${s.event_kind ?? ""}`);
    if (new Set(stepKeys).size < stepKeys.length) {
      return failure(
        "funnel",
        "invalid_input",
        "Funnel steps must have distinct (event_name, event_kind) pairs.",
        "Remove the repeated step, distinguish steps by event_kind, or write a custom run_sql query if you need repeated-event funnels.",
        {
          issues: [
            {
              code: "repeated_funnel_step",
              message: "The 2-scan ordered funnel cannot repeat the same event across steps.",
            },
          ],
        },
      );
    }

    const sql = funnelSql(ctx, input);
    const run = await runToolQuery("funnel", ctx, sql);
    if (!run.ok) return run.failure;

    const { result } = run;
    const cols = columnNames(result);
    const row = result.rows[0] ?? [];

    const readCount = (name: string): number => {
      const idx = cols.indexOf(name);
      const val = idx >= 0 ? Number(row[idx] ?? 0) : 0;
      return Number.isFinite(val) ? val : 0;
    };

    const counts = input.steps.map((_, i) => readCount(`step${i + 1}`));
    const startUsers = counts[0] ?? 0;

    const stepStats = input.steps.map((step, i) => {
      const users = counts[i] ?? 0;
      const prevUsers = i === 0 ? users : (counts[i - 1] ?? 0);
      const fromStart = startUsers > 0 ? Number(((users / startUsers) * 100).toFixed(2)) : 0;
      const fromPrev =
        i === 0 ? 100 : prevUsers > 0 ? Number(((users / prevUsers) * 100).toFixed(2)) : 0;
      const dropOff = i === 0 ? 0 : Math.max(0, prevUsers - users);
      const dropOffPct =
        i === 0 ? 0 : prevUsers > 0 ? Number(((dropOff / prevUsers) * 100).toFixed(2)) : 0;

      return {
        step: i + 1,
        label: step.label ?? step.event_name,
        event_name: step.event_name,
        ...(step.event_kind ? { event_kind: step.event_kind } : {}),
        users,
        conversion_from_start_pct: fromStart,
        conversion_from_prev_pct: fromPrev,
        drop_off_users: dropOff,
        drop_off_pct: dropOffPct,
      };
    });

    const finalStep = stepStats[stepStats.length - 1];
    const overallConversionPct = finalStep?.conversion_from_start_pct ?? 0;

    const textColumns = [
      "step",
      "label",
      "event_name",
      "users",
      "conversion_from_start_pct",
      "conversion_from_prev_pct",
      "drop_off_users",
    ];
    const textRows = stepStats.map((s) => [
      s.step,
      s.label,
      s.event_name,
      s.users,
      s.conversion_from_start_pct,
      s.conversion_from_prev_pct,
      s.drop_off_users,
    ]);

    // The funnel counts people only; say how many shared-ID step-1 events that left out (#252).
    let sharedEventsExcluded: number | null = null;
    const warnings: Issue[] = [...result.warnings];
    const project = effectiveProject(input, ctx);
    if (project !== undefined && (stepStats[0]?.users ?? 0) === 0) {
      warnings.push(noRowsForProjectWarning(input, project));
    }
    const shared = await runToolQuery("funnel", ctx, funnelSharedSql(ctx, input));
    if (shared.ok) {
      const at = columnNames(shared.result).indexOf("shared_events");
      const n = Number(shared.result.rows[0]?.[at] ?? 0);
      sharedEventsExcluded = Number.isFinite(n) ? n : null;
    } else {
      warnings.push({
        code: "shared_events_count_failed",
        message:
          "Could not count the step-1 events left out because their distinct_id is shared by many visitors (distinct_id_kind = 'shared'); the funnel counts are unaffected.",
      });
    }

    const notes = [
      ...(sharedEventsExcluded !== null && sharedEventsExcluded > 0
        ? [sharedExcludedNote(sharedEventsExcluded)]
        : []),
      input.merge_identity
        ? "Users are merged across anonymous and account IDs via identity_edges."
        : "Users are counted by raw distinct_id (merge_identity: false).",
      ...(input.conversion_window_hours !== undefined
        ? [
            `The ${input.conversion_window_hours}h conversion window is anchored to each person's first step-1 event in the range.`,
          ]
        : []),
    ];

    const uiMeta = {
      v: UI_META_VERSION,
      view: "funnel",
      project_id: effectiveProject(input, ctx) ?? null,
      days: input.days,
      conversion_window_hours: input.conversion_window_hours ?? null,
      merge_identity: input.merge_identity,
      overall_conversion_pct: overallConversionPct,
      steps: stepStats,
      raw_steps: input.steps,
      ui_truncated: false,
    };

    return success("funnel", {
      columns: textColumns,
      rows: textRows,
      format: "rows",
      data: {
        project_id: effectiveProject(input, ctx) ?? null,
        days: input.days,
        conversion_window_hours: input.conversion_window_hours ?? null,
        merge_identity: input.merge_identity,
        overall_conversion_pct: overallConversionPct,
        steps: stepStats,
        shared_events_excluded: sharedEventsExcluded,
      },
      warnings,
      notes,
      query: executedQuery(result),
      uiMeta,
    });
  },
});
