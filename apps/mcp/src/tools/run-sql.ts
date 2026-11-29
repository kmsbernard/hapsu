/**
 * run_sql: agent-written read-only SQL through the static guard, the EXPLAIN scan-byte check
 * and the engine (brief 6.4, 6.5). Never cached.
 */

import { z } from "zod";
import { DEFAULT_LIMIT, MAX_LIMIT } from "../sql/guard.ts";
import { columnNames, executedQuery, runToolQuery, success } from "./respond.ts";
import { defineTool } from "./types.ts";

export const MAX_SQL_LENGTH = 20_000;

export const runSqlInput = z.strictObject({
  sql: z
    .string()
    .min(1, "must not be empty")
    .max(MAX_SQL_LENGTH, `must be at most ${MAX_SQL_LENGTH} characters`)
    .describe("One read-only SELECT or WITH ... SELECT statement."),
  format: z
    .enum(["rows", "tsv"])
    .default("rows")
    .describe(
      "rows: columns + JSON row arrays (default). tsv: one tab-separated string, fewer tokens.",
    ),
});

export const runSqlTool = defineTool({
  name: "run_sql",
  description:
    "Runs one read-only SELECT on the events and identity_edges tables (Basin SQL, DataFusion dialect). " +
    "Call get_schema first: every SELECT reading events must bound __ingest_ts in its own WHERE clause or the " +
    "query is refused, and the response explains what to change. Count events with COUNT(DISTINCT event_id), " +
    "reduce to one row per event_id before summing, and filter users on distinct_id. Results default to " +
    `LIMIT ${DEFAULT_LIMIT} (max ${MAX_LIMIT}, page with OFFSET); 30 s timeout. Each CTE reference is a new scan, ` +
    "scalar subqueries over tables are refused, and queries whose EXPLAIN upper bound exceeds the per-query " +
    "limit are refused before running. Returns the SQL actually run, elapsed time, estimated and measured bytes, " +
    "files scanned, and guard warnings.",
  input: runSqlInput,
  cacheTtlSeconds: null,
  async handler(input, ctx) {
    const run = await runToolQuery("run_sql", ctx, input.sql);
    if (!run.ok) return run.failure;
    const { result } = run;
    // The guard always sets a LIMIT, so reaching it means more rows may exist.
    const atLimit = result.limit > 0 && result.rows.length >= result.limit;
    return success("run_sql", {
      columns: columnNames(result),
      rows: result.rows,
      format: input.format,
      moreRows: atLimit,
      warnings: result.warnings,
      notes: atLimit
        ? [
            `The result reached LIMIT ${result.limit}; more rows may exist. Aggregate in SQL, or page with OFFSET.`,
          ]
        : [],
      query: executedQuery(result),
    });
  },
});
