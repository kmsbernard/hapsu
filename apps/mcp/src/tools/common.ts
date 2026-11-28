import { TABLES } from "@hapsu/schema";
import { z } from "zod";
import { sqlString, sqlValue } from "./sql-text.ts";
import type { ToolContext } from "./types.ts";

export const EVENTS_TABLE = TABLES.events.table;
export const EDGES_TABLE = TABLES.identity_edges.table;
export const INGEST_TS = TABLES.events.systemColumns[0].name;

/** Retention of both tables (brief 6.4: 365-day TTL, dropped weekly). */
export const TTL_DAYS = 365;
/** The TTL job runs weekly, so partitions can outlive the TTL by up to this many days. */
export const TTL_JOB_INTERVAL_DAYS = 7;
/** Measured ingest-to-queryable delay (Day 0 check 4: about 119 s). */
export const EXPECTED_VISIBILITY_SECONDS = 120;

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
