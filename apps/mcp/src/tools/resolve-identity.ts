/**
 * resolve_identity: every distinct_id linked to one ID through identity_edges, using the
 * standard reading of brief 6.3 (first edge per from_id by received_at then to_id, with GDPR
 * tombstones winning equal-time ties and excluded only after ranking; identify and
 * observed edges only; from_ids that also appear as a to_id are dropped to block cycles).
 * Step one of the two-step user timeline; 5-minute cache.
 */

import { isSharedDistinctId } from "@hapsu/core";
import { z } from "zod";
import {
  EDGES_TABLE,
  EVENTS_TABLE,
  edgeHasNoSharedIdSql,
  effectiveProject,
  INGEST_TS,
  personRowsSql,
  projectFilter,
  projectIdField,
} from "./common.ts";
import { columnNames, executedQuery, runToolQuery, success } from "./respond.ts";
import { isSqlSafe, qualifiedTable, sqlInteger, sqlString, sqlValue } from "./sql-text.ts";
import { defineTool, type ToolContext } from "./types.ts";

export const MAX_LINKED_IDS = 1000;
/** Most IDs put into the suggested timeline query's IN list. */
export const MAX_TIMELINE_IDS = 200;

export const resolveIdentityInput = z.strictObject({
  id: sqlValue(256).describe(
    "The ID you have: an account ID (user_id), an anonymous ID (anonymous_id) or any distinct_id.",
  ),
  project_id: projectIdField,
});

export type ResolveIdentityInput = z.output<typeof resolveIdentityInput>;

/**
 * One scan of identity_edges (PoC 1 finding 5: the previous form referenced its first_edge CTE
 * three times and NOT EXISTS read the table again; Basin SQL inlines CTEs, so it read the table
 * once per reference).
 *
 * Same result as the standard reading in get_schema's identity_merge topic:
 *  - `node` keys every edge twice, once by from_id (side 1) and once by to_id (side 2), through a
 *    CROSS JOIN with a two-row constant, so one window over (project_id, node) sees both roles.
 *    `is_target` replaces NOT EXISTS (the from_id appears as the to_id of some identify or
 *    observed edge; an alias edge neither merges nor blocks), and
 *    `rn` ranks the node's own identify/observed edges first, by received_at, tombstone priority,
 *    then to_id. Tombstones are excluded after ranking so later users cannot inherit the ID.
 *  - `hit` replaces the person CTE: a first edge belongs to the answer when its to_id is the
 *    person, i.e. when some first edge in the same (project_id, to_id) group has from_id = id,
 *    or the to_id is the id itself.
 *  - Edges with a shared ID on either side (#252; only rows stored before the `shared` kind have
 *    one) are skipped before ranking, so a shared ID never links to anyone.
 *  - Each linked row is emitted twice (account row and anonymous row) by the same CROSS JOIN;
 *    DISTINCT folds the repeated account rows. Anonymous rows are already unique (one first edge
 *    per from_id), and no from_id can equal a person_id (a to_id is never a resolved from_id).
 */
export function resolveIdentitySql(ctx: ToolContext, input: ResolveIdentityInput): string {
  const ed = qualifiedTable(ctx.namespace, EDGES_TABLE);
  const id = sqlString(input.id);
  return `WITH side AS (
  SELECT 1 AS n
  UNION ALL
  SELECT 2 AS n
),
keyed AS (
  SELECT e.project_id, e.from_id, e.to_id, e.received_at, e.edge_type, s.n AS side,
         CASE WHEN s.n = 1 THEN e.from_id ELSE e.to_id END AS node
  FROM ${ed} e
  CROSS JOIN side s
  WHERE ${edgeHasNoSharedIdSql("e.", "    ")}${projectFilter(effectiveProject(input, ctx), "e.").replace("\n  AND", "\n    AND")}
),
first_edge AS (
  SELECT project_id, from_id, to_id, received_at,
         MAX(CASE WHEN from_id = ${id} OR to_id = ${id} THEN 1 ELSE 0 END)
           OVER (PARTITION BY project_id, to_id) AS hit
  FROM (
    SELECT project_id, from_id, to_id, received_at, side, edge_type,
           MAX(CASE WHEN side = 2 AND edge_type IN ('identify', 'observed') THEN 1 ELSE 0 END)
             OVER (PARTITION BY project_id, node) AS is_target,
           ROW_NUMBER() OVER (
             PARTITION BY project_id, node
             ORDER BY CASE WHEN side = 1 AND edge_type IN ('identify', 'observed') THEN 0 ELSE 1 END,
                      received_at, CASE WHEN to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END, to_id
           ) AS rn
    FROM keyed
  ) ranked
  WHERE side = 1 AND edge_type IN ('identify', 'observed') AND is_target = 0 AND rn = 1
    AND to_id NOT LIKE 'hapsu:erased:%'
)
SELECT DISTINCT fe.project_id, fe.to_id AS person_id,
       CASE WHEN s.n = 1 THEN fe.to_id ELSE fe.from_id END AS distinct_id,
       CASE WHEN s.n = 1 THEN 'account' ELSE 'anonymous' END AS role,
       CASE WHEN s.n = 1 THEN CAST(NULL AS TIMESTAMP) ELSE fe.received_at END AS linked_at
FROM first_edge fe
CROSS JOIN side s
WHERE fe.hit = 1
ORDER BY 1, 2, 4, 5, 3
LIMIT ${sqlInteger(MAX_LINKED_IDS + 1)}`;
}

/** Step two of the timeline pattern, ready to pass to run_sql (default range: 7 days). */
export function timelineSql(ctx: ToolContext, ids: readonly string[], project?: string): string {
  return `SELECT occurred_at, event_kind, event_name, view_name, distinct_id, properties
FROM ${qualifiedTable(ctx.namespace, EVENTS_TABLE)}
WHERE ${INGEST_TS} >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
  AND occurred_at >= now() - INTERVAL '7 days'${projectFilter(project)}
  AND distinct_id IN (${ids.map(sqlString).join(", ")})
  AND ${personRowsSql()}
ORDER BY occurred_at
LIMIT 500`;
}

export const resolveIdentityTool = defineTool({
  name: "resolve_identity",
  description:
    "Finds every distinct_id that belongs to the same person as the given ID, through identity_edges: the " +
    "account ID (role account) and the anonymous IDs first linked to it (role anonymous, with linked_at). " +
    "Works whether you pass the account ID or one of the anonymous IDs. Use it before looking at one person's " +
    "events: data.timeline_sql is a ready run_sql query over the last 7 days for all linked IDs. When multiple " +
    "projects match, data.projects groups the IDs and timeline_sql is omitted; pass project_id to scope it. An ID with no " +
    "links comes back alone.",
  input: resolveIdentityInput,
  cacheTtlSeconds: 300,
  async handler(input, ctx) {
    const run = await runToolQuery("resolve_identity", ctx, resolveIdentitySql(ctx, input));
    if (!run.ok) return run.failure;
    const { result } = run;
    const columns = columnNames(result);
    const more = result.rows.length > MAX_LINKED_IDS;
    const rows = more ? result.rows.slice(0, MAX_LINKED_IDS) : result.rows;

    const idAt = columns.indexOf("distinct_id");
    const personAt = columns.indexOf("person_id");
    const projectAt = columns.indexOf("project_id");
    const distinctIds = [...new Set(rows.map((r) => String(r[idAt])))];
    const personIds = [...new Set(rows.map((r) => String(r[personAt])))];
    const projects = [...new Set(rows.map((r) => String(r[projectAt])))];
    if (distinctIds.length === 0) distinctIds.push(input.id);

    const notes: string[] = [];
    const sharedInput = isSharedDistinctId(input.id);
    if (sharedInput) {
      notes.push(
        `${JSON.stringify(input.id)} is a distinct_id shared by many visitors (distinct_id_kind = 'shared'), not one person: ` +
          "it links to no one, and timeline_sql is omitted.",
      );
    } else if (rows.length === 0) {
      notes.push(
        "No identify or observed edge links this ID (or its links were dropped by cycle protection). Use it " +
          "directly as distinct_id.",
      );
    }
    if (projects.length > 1) {
      notes.push(
        `The ID is linked in ${projects.length} projects; pass project_id to generate a single-project timeline_sql.`,
      );
    }

    const project =
      effectiveProject(input, ctx) ?? (projects.length === 1 ? projects[0] : undefined);
    const timelineIds = distinctIds.slice(0, MAX_TIMELINE_IDS);
    const safe =
      !sharedInput && timelineIds.every(isSqlSafe) && (project === undefined || isSqlSafe(project));
    if (distinctIds.length > MAX_TIMELINE_IDS) {
      notes.push(
        `timeline_sql covers the first ${MAX_TIMELINE_IDS} of ${distinctIds.length} IDs; run it in batches for the rest.`,
      );
    }
    if (!safe && !sharedInput) {
      notes.push(
        "Some IDs contain characters that cannot be written as SQL literals here; timeline_sql is omitted.",
      );
    }

    return success("resolve_identity", {
      columns,
      rows,
      moreRows: more,
      data: {
        input_id: input.id,
        ...(projects.length > 1
          ? {
              projects: projects.map((projectId) => {
                const linked = rows.filter((r) => r[projectAt] === projectId);
                return {
                  project_id: projectId,
                  person_ids: [...new Set(linked.map((r) => String(r[personAt])))],
                  distinct_ids: [...new Set(linked.map((r) => String(r[idAt])))],
                };
              }),
            }
          : { person_ids: personIds, distinct_ids: distinctIds }),
        ...(safe && projects.length <= 1
          ? { timeline_sql: timelineSql(ctx, timelineIds, project) }
          : {}),
      },
      warnings: result.warnings,
      notes,
      query: executedQuery(result),
    });
  },
});
