/**
 * list_projects (#334): the project_ids that have event rows in the retained range, with an
 * approximate row count and the oldest and latest __ingest_ts of each. One events scan over the
 * same range as get_status, reading only project_id and __ingest_ts. 5-minute cache, like
 * get_status; an empty result is never cached (#325).
 */

import { z } from "zod";
import {
  EVENTS_TABLE,
  INGEST_TS,
  retainedSince,
  TTL_DAYS,
  TTL_JOB_INTERVAL_DAYS,
  unknownProjectWarning,
} from "./common.ts";
import { columnNames, executedQuery, runToolQuery, success } from "./respond.ts";
import { qualifiedTable, sqlInteger, sqlTimestamp } from "./sql-text.ts";
import { defineTool, type Issue, type ToolContext } from "./types.ts";

/** Most projects returned. */
export const MAX_PROJECTS = 1000;

export const listProjectsInput = z.strictObject({});

export function listProjectsSql(ctx: ToolContext, now: Date = ctx.now()): string {
  return `SELECT project_id,
  COUNT(*) AS approx_rows,
  MIN(${INGEST_TS}) AS oldest_ingest_ts,
  MAX(${INGEST_TS}) AS latest_ingest_ts
FROM ${qualifiedTable(ctx.namespace, EVENTS_TABLE)}
WHERE ${INGEST_TS} >= ${sqlTimestamp(retainedSince(now))}
GROUP BY project_id
ORDER BY latest_ingest_ts DESC, project_id
LIMIT ${sqlInteger(MAX_PROJECTS + 1)}`;
}

export const listProjectsTool = defineTool({
  name: "list_projects",
  description:
    "Lists the project_ids that have event rows in the retained range (the last " +
    `${TTL_DAYS + TTL_JOB_INTERVAL_DAYS} days by ${INGEST_TS}), most recently ingested first, with an ` +
    "approximate row count (COUNT(*), at-least-once duplicates included) and the oldest and latest " +
    `${INGEST_TS}. data.default_project_id is the server's DEFAULT_PROJECT_ID (null when unset). Use it ` +
    "to find the project_id to pass to the other tools, or when a filtered result is unexpectedly empty. " +
    "A project whose write key exists but has never received an event is not listed.",
  input: listProjectsInput,
  cacheTtlSeconds: 300,
  async handler(_input, ctx) {
    const run = await runToolQuery("list_projects", ctx, listProjectsSql(ctx));
    if (!run.ok) return run.failure;
    const { result } = run;
    const columns = columnNames(result);
    const more = result.rows.length > MAX_PROJECTS;
    const rows = more ? result.rows.slice(0, MAX_PROJECTS) : result.rows;
    const projectAt = columns.indexOf("project_id");
    const projects = new Set(rows.map((r) => String(r[projectAt])));

    const defaultProject = ctx.defaultProjectId ?? null;
    // With more rows than shown, a missing default may be on a later page: say nothing.
    const defaultHasRows =
      defaultProject === null ? null : projects.has(defaultProject) ? true : more ? null : false;
    const warnings: Issue[] = [...result.warnings];
    if (defaultProject !== null && defaultHasRows === false) {
      warnings.push(unknownProjectWarning({}, defaultProject));
    }

    const notes = [
      "Lists project_ids that have event rows in the retained range; a project whose write key exists but has never received an event is not listed.",
      "approx_rows counts rows, including at-least-once duplicates.",
    ];
    if (more) {
      notes.push(
        `Only the ${MAX_PROJECTS} most recently ingested projects are shown; use run_sql for the rest.`,
      );
    }
    return success("list_projects", {
      columns,
      rows,
      moreRows: more,
      data: {
        project_count: rows.length,
        default_project_id: defaultProject,
        default_project_has_rows: defaultHasRows,
      },
      warnings,
      notes,
      query: executedQuery(result),
    });
  },
});
