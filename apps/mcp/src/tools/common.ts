import { SHARED_DISTINCT_IDS } from "@hapsu/core";
import { TABLES } from "@hapsu/schema";
import { z } from "zod";
import { DAY_MS, qualifiedTable, sqlString, sqlValue, startOfUtcDay } from "./sql-text.ts";
import type { Issue, ToolContext } from "./types.ts";

export const EVENTS_TABLE = TABLES.events.table;
export const EDGES_TABLE = TABLES.identity_edges.table;
export const INGEST_TS = TABLES.events.systemColumns[0].name;

/** Retention of both tables (brief 6.4: 365-day TTL, dropped weekly). */
export const TTL_DAYS = 365;
/** The TTL job runs weekly, so partitions can outlive the TTL by up to this many days. */
export const TTL_JOB_INTERVAL_DAYS = 7;
/** Measured ingest-to-queryable delay (Day 0 check 4: about 119 s). */
export const EXPECTED_VISIBILITY_SECONDS = 120;
/** Partition-pruning invariant margins (brief 6.3: occurred_at ∈ [a, b) → __ingest_ts ∈ [a - 5m, b + 30d + 10m)). */
export const INGEST_LOOKBACK_MS = 5 * 60 * 1000;
export const INGEST_LOOKAHEAD_MS = (30 * 24 * 60 + 10) * 60 * 1000;

export const projectIdField = sqlValue(128)
  .optional()
  .describe(
    "Only this project_id. Defaults to the server's configured project, or every project when none is configured.",
  );

/** The project a convenience tool filters on, or undefined for every project. */
export function effectiveProject(
  input: { project_id?: string | undefined },
  ctx: ToolContext,
): string | undefined {
  return input.project_id ?? ctx.defaultProjectId;
}

/**
 * Start of the retained range: whole UTC days back to the oldest partition the weekly TTL job
 * may not have dropped yet. Shared by get_status and list_projects.
 */
export function retainedSince(now: Date): Date {
  return new Date(startOfUtcDay(now).getTime() - (TTL_DAYS + TTL_JOB_INTERVAL_DAYS) * DAY_MS);
}

/** How a tool names the project in effect: the caller's input, or the server default. */
function projectLabel(input: { project_id?: string | undefined }, project: string): string {
  return input.project_id === undefined
    ? `the server's DEFAULT_PROJECT_ID ${JSON.stringify(project)}`
    : `project_id ${JSON.stringify(project)}`;
}

/**
 * get_status (#334): a project is in effect and both tables have zero rows in the whole
 * retained range, so the project has no data at all.
 */
export function unknownProjectWarning(
  input: { project_id?: string | undefined },
  project: string,
): Issue {
  return {
    code: "unknown_project",
    message:
      `No rows for ${projectLabel(input, project)} in the retained range (the last ` +
      `${TTL_DAYS + TTL_JOB_INTERVAL_DAYS} days by ${INGEST_TS}). The project_id may be misspelled, or its ` +
      `first events have not arrived yet (new events take about ${EXPECTED_VISIBILITY_SECONDS} s to become ` +
      "queryable). " +
      (input.project_id === undefined
        ? "Call list_projects, or pass project_id explicitly."
        : "Call list_projects for the project_ids that have data."),
  };
}

/**
 * Windowed tools (#334): a project is in effect and the result is empty. Not proof the project
 * is unknown (it may have no rows in this window), so it points at list_projects.
 */
export function noRowsForProjectWarning(
  input: { project_id?: string | undefined },
  project: string,
): Issue {
  return {
    code: "no_rows_for_project",
    message:
      `No rows matched ${projectLabel(input, project)} in this window. If the project_id may be wrong, ` +
      "call list_projects (or get_status, which checks the whole retained range).",
  };
}

/** `AND <qualifier>project_id = '...'`, or "" for every project. */
export function projectFilter(project: string | undefined, qualifier = ""): string {
  return project === undefined ? "" : `\n  AND ${qualifier}project_id = ${sqlString(project)}`;
}

/** event_kind values from the schema, so the enum is never restated by hand. */
const eventsKind = TABLES.events.fields.find((f) => f.name === "event_kind");
export const EVENT_KINDS = (eventsKind && "enum" in eventsKind ? eventsKind.enum : []) as readonly [
  string,
  ...string[],
];

export const eventKindField = z.enum(EVENT_KINDS);

/** The person kinds of `distinct_id_kind` (#252): every per-person selection keeps only these. */
export const PERSON_KINDS = ["user", "anonymous", "unknown"] as const;

const PERSON_KINDS_SQL = PERSON_KINDS.map((k) => sqlString(k)).join(", ");
const SHARED_IDS_SQL = SHARED_DISTINCT_IDS.map((id) => sqlString(id)).join(", ");

/**
 * The person-row rule (#252, spec 6.3): `distinct_id_kind` is a person kind, and `distinct_id`
 * is not a shared ID. The second half is the query-time rule for rows stored before the
 * `shared` kind existed, which keep `$posthog_cookieless` under 'anonymous'. Conditions are
 * joined with `\n<indent>AND `.
 */
export function personRowsSql(qualifier = "", indent = "  "): string {
  return [
    `${qualifier}distinct_id_kind IN (${PERSON_KINDS_SQL})`,
    `${qualifier}distinct_id NOT IN (${SHARED_IDS_SQL})`,
  ].join(`\n${indent}AND `);
}

/**
 * The rows a person query leaves out because their `distinct_id` is shared by many visitors:
 * `shared` rows and, from before that kind, rows whose `distinct_id` is a shared ID.
 */
export function sharedRowsSql(qualifier = ""): string {
  return `(${qualifier}distinct_id_kind = 'shared' OR ${qualifier}distinct_id IN (${SHARED_IDS_SQL}))`;
}

/** `identity_edges` rows with a shared ID on either side (only rows stored before #252 have one). */
export function edgeHasNoSharedIdSql(qualifier = "", indent = "  "): string {
  return [
    `${qualifier}from_id NOT IN (${SHARED_IDS_SQL})`,
    `${qualifier}to_id NOT IN (${SHARED_IDS_SQL})`,
  ].join(`\n${indent}AND `);
}

/** The note a tool adds when it leaves `shared` rows out of a count of people. */
export function sharedExcludedNote(count: number): string {
  return (
    `Excluded ${count} event(s) whose distinct_id is shared by many visitors (distinct_id_kind = 'shared', ` +
    "for example PostHog cookieless_mode or Mixpanel consent_mode 'exempt' before consent): they count as " +
    "events, but unique users, funnels and identity are not available for them."
  );
}

/**
 * Single-scan cycle-safe, tombstone-safe `first_edge` CTE over `identity_edges` (brief 6.3, PoC 1).
 * `is_target` counts identify/observed edges only: an `alias` edge takes no part in the merge,
 * so it must not block one either (an alias that names an anonymous ID as its target would
 * otherwise cancel that ID's identify edge).
 * Edges with a shared ID on either side (stored before #252) take no part.
 * Shared by `metric_timeseries` and `funnel` so identity-merge rules never drift.
 */
export function firstEdgeCte(namespace: string, project: string | undefined): string {
  const ed = qualifiedTable(namespace, EDGES_TABLE);
  return `first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT project_id, from_id, to_id, side, edge_type,
           MAX(CASE WHEN side = 2 AND edge_type IN ('identify', 'observed') THEN 1 ELSE 0 END)
             OVER (PARTITION BY project_id, node) AS is_target,
           ROW_NUMBER() OVER (
             PARTITION BY project_id, node
             ORDER BY CASE WHEN side = 1 AND edge_type IN ('identify', 'observed') THEN 0 ELSE 1 END,
                      received_at, CASE WHEN to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END, to_id
           ) AS rn
    FROM (
      SELECT e.project_id, e.from_id, e.to_id, e.received_at, e.edge_type, s.n AS side,
             CASE WHEN s.n = 1 THEN e.from_id ELSE e.to_id END AS node
      FROM ${ed} e
      CROSS JOIN (SELECT 1 AS n UNION ALL SELECT 2 AS n) s
      WHERE ${edgeHasNoSharedIdSql("e.", "        ")}${projectFilter(project, "e.").replace("\n  AND", "\n        AND")}
    ) keyed
  ) ranked
  WHERE side = 1 AND edge_type IN ('identify', 'observed') AND is_target = 0 AND rn = 1
    AND to_id NOT LIKE 'hapsu:erased:%'
)`;
}
