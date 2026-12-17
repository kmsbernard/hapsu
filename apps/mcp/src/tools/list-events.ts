/**
 * list_events: approximate counts and first/last time per (event_kind, event_name) over the
 * last N days (brief 6.5, default 30 days, 10-minute cache).
 */

import { z } from "zod";
import {
  EVENTS_TABLE,
  effectiveProject,
  eventKindField,
  INGEST_TS,
  noRowsForProjectWarning,
  projectFilter,
  projectIdField,
} from "./common.ts";
import { columnNames, executedQuery, runToolQuery, success } from "./respond.ts";
import {
  DAY_MS,
  MINUTE_MS,
  qualifiedTable,
  sqlInteger,
  sqlString,
  sqlTimestamp,
} from "./sql-text.ts";
import { defineTool, type ToolContext } from "./types.ts";

export const listEventsInput = z.strictObject({
  days: z
    .number()
    .int()
    .min(1)
    .max(365)
    .default(30)
    .describe("Look back this many days of occurred_at (1-365, default 30)."),
  event_kind: eventKindField.optional().describe("Only this event_kind."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(200)
    .describe("Most event names to return, most frequent first (1-1000, default 200)."),
  project_id: projectIdField,
});

export type ListEventsInput = z.output<typeof listEventsInput>;

export function listEventsSql(ctx: ToolContext, input: ListEventsInput): string {
  const from = new Date(ctx.now().getTime() - input.days * DAY_MS);
  // occurred_at >= a  =>  __ingest_ts >= a - 5 minutes (brief 6.3). The window ends now, so the
  // upper bound (b + 30 days + 10 minutes) lies in the future and is left out.
  const ingestFrom = new Date(from.getTime() - 5 * MINUTE_MS);
  const kind =
    input.event_kind === undefined ? "" : `\n  AND event_kind = ${sqlString(input.event_kind)}`;
  const project = effectiveProject(input, ctx);
  const grouping =
    project === undefined ? "project_id, event_kind, event_name" : "event_kind, event_name";
  return `SELECT ${grouping},
  approx_distinct(event_id) AS approx_events,
  MIN(occurred_at) AS first_seen,
  MAX(occurred_at) AS last_seen
FROM ${qualifiedTable(ctx.namespace, EVENTS_TABLE)}
WHERE ${INGEST_TS} >= ${sqlTimestamp(ingestFrom)}
  AND occurred_at >= ${sqlTimestamp(from)}${projectFilter(project)}${kind}
GROUP BY ${grouping}
ORDER BY approx_events DESC, ${grouping}
LIMIT ${sqlInteger(input.limit + 1)}`;
}

export const listEventsTool = defineTool({
  name: "list_events",
  description:
    "Lists the event names that occurred in the last N days (default 30) with their event_kind, an " +
    "approximate deduplicated count (approx_distinct(event_id)) and first/last occurred_at, most frequent " +
    "first. Without a project filter, returns a separate row per project_id and event name. " +
    "Use it to find exact event_name spellings before writing SQL. Non-track kinds use fixed names: " +
    "$screen, $pageview, $identify, $groupidentify, $create_alias.",
  input: listEventsInput,
  cacheTtlSeconds: 600,
  async handler(input, ctx) {
    const run = await runToolQuery("list_events", ctx, listEventsSql(ctx, input));
    if (!run.ok) return run.failure;
    const { result } = run;
    const more = result.rows.length > input.limit;
    const project = effectiveProject(input, ctx);
    const warnings =
      project !== undefined && result.rows.length === 0
        ? [...result.warnings, noRowsForProjectWarning(input, project)]
        : result.warnings;
    return success("list_events", {
      columns: columnNames(result),
      rows: more ? result.rows.slice(0, input.limit) : result.rows,
      moreRows: more,
      warnings,
      notes: more
        ? [
            `Only the ${input.limit} most frequent names are shown; raise limit or filter by event_kind.`,
          ]
        : [],
      query: executedQuery(result),
    });
  },
});
