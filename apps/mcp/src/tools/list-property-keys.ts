/**
 * list_property_keys: samples the most recent rows of one event and infers its JSON key paths
 * in the Worker (brief 6.5, 15-minute cache). The PII rule for examples is in property-keys.ts.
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
import { inferKeys, type JsonColumn, MAX_KEYS } from "./property-keys.ts";
import { executedQuery, runToolQuery, success } from "./respond.ts";
import {
  DAY_MS,
  qualifiedTable,
  sqlInteger,
  sqlString,
  sqlTimestamp,
  sqlValue,
} from "./sql-text.ts";
import { defineTool, type ToolContext } from "./types.ts";

/** Constant column names; the caller picks one, never supplies the text. */
const JSON_COLUMNS = ["properties", "traits", "context"] as const satisfies readonly JsonColumn[];

export const listPropertyKeysInput = z.strictObject({
  event_name: sqlValue(200).describe("Exact event_name to sample (see list_events)."),
  event_kind: eventKindField.optional().describe("Only this event_kind."),
  column: z
    .enum(JSON_COLUMNS)
    .default("properties")
    .describe("JSON column to inspect (default properties)."),
  sample_size: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(200)
    .describe("Most recent rows to sample (1-1000, default 200)."),
  days: z
    .number()
    .int()
    .min(1)
    .max(30)
    .default(7)
    .describe("Sample only rows ingested in the last N days (1-30, default 7)."),
  project_id: projectIdField,
});

export type ListPropertyKeysInput = z.output<typeof listPropertyKeysInput>;

export function listPropertyKeysSql(ctx: ToolContext, input: ListPropertyKeysInput): string {
  const since = new Date(ctx.now().getTime() - input.days * DAY_MS);
  const kind =
    input.event_kind === undefined ? "" : `\n  AND event_kind = ${sqlString(input.event_kind)}`;
  const notNull = input.column === "traits" ? `\n  AND ${input.column} IS NOT NULL` : "";
  return `SELECT ${input.column}
FROM ${qualifiedTable(ctx.namespace, EVENTS_TABLE)}
WHERE ${INGEST_TS} >= ${sqlTimestamp(since)}
  AND event_name = ${sqlString(input.event_name)}${kind}${projectFilter(effectiveProject(input, ctx))}${notNull}
ORDER BY ${INGEST_TS} DESC
LIMIT ${sqlInteger(input.sample_size)}`;
}

export const KEY_COLUMNS = ["key", "types", "getter", "fill_rate", "examples", "examples_redacted"];

export const listPropertyKeysTool = defineTool({
  name: "list_property_keys",
  description:
    "Shows which JSON keys an event carries, so you can read them with the right getter. Samples the most " +
    "recent rows of one event_name and reports per key path: observed types with counts, the getter call to " +
    "copy (json_get_str / json_get_int / json_get_float / json_get_bool; json_get_str returns NULL for numbers), " +
    "the approximate fill rate in the sample and up to 3 example values. Examples of personal or identifying " +
    "keys and values are redacted. column picks properties (default), traits or context.",
  input: listPropertyKeysInput,
  cacheTtlSeconds: 900,
  async handler(input, ctx) {
    const run = await runToolQuery("list_property_keys", ctx, listPropertyKeysSql(ctx, input));
    if (!run.ok) return run.failure;
    const { result } = run;
    const inference = inferKeys(
      result.rows.map((r) => r[0]),
      input.column,
    );
    const notes: string[] = [];
    const project = effectiveProject(input, ctx);
    const warnings =
      project !== undefined && inference.sampledRows === 0
        ? [...result.warnings, noRowsForProjectWarning(input, project)]
        : result.warnings;
    if (inference.sampledRows === 0) {
      notes.push(
        `No ${input.event_name} rows in the last ${input.days} days. Check the spelling with list_events or raise days.`,
      );
    }
    if (inference.keyLimitReached) {
      notes.push(
        `More than ${MAX_KEYS} key paths were seen; only the first ${MAX_KEYS} are listed.`,
      );
    }
    notes.push(
      "fill_rate is the share of sampled rows (duplicates included) where the key is present and not null.",
    );
    return success("list_property_keys", {
      columns: KEY_COLUMNS,
      rows: inference.keys.map((k) => [
        k.key,
        k.types,
        k.getter,
        k.fill_rate,
        k.examples,
        k.examples_redacted,
      ]),
      moreRows: inference.keyLimitReached,
      data: {
        event_name: input.event_name,
        column: input.column,
        sampled_rows: inference.sampledRows,
        unparseable_rows: inference.unparseableRows,
        null_rows: inference.nullRows,
      },
      warnings,
      notes,
      query: executedQuery(result),
    });
  },
});
