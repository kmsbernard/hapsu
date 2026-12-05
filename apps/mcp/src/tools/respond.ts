/**
 * Builds the shared result and error envelopes, and runs every tool query through
 * runGuardedQuery: the same static guard and EXPLAIN threshold as agent-written SQL.
 */

import { TABLES } from "@hapsu/schema";
import type { QueryResult } from "../sql/engine.ts";
import { INGEST_TS_RULE, MAX_LIMIT, SCALAR_SUBQUERY_RULE } from "../sql/guard.ts";
import {
  type GuardedQueryError,
  type GuardedQueryResult,
  PRICE_PER_GB_USD,
  runGuardedQuery,
} from "../sql/guarded.ts";
import type {
  ExecutedQuery,
  Issue,
  ToolContext,
  ToolErrorCode,
  ToolFailure,
  ToolSuccess,
  Truncation,
} from "./types.ts";

/** Longest cell value returned as is; longer strings are cut to keep responses token-frugal. */
export const MAX_CELL_CHARS = 2_000;

export type RunResult =
  | { readonly ok: true; readonly result: GuardedQueryResult }
  | { readonly ok: false; readonly failure: ToolFailure };

/** Runs one tool query through the guard, the EXPLAIN threshold and the engine. */
export async function runToolQuery(
  tool: string,
  ctx: ToolContext,
  sql: string,
): Promise<RunResult> {
  const res = await runGuardedQuery(ctx.engine, sql, {
    maxScanBytes: ctx.maxScanBytes,
    ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  if (res.ok) return { ok: true, result: res.value };
  return { ok: false, failure: queryFailure(tool, sql, res.error) };
}

export function executedQuery(result: GuardedQueryResult): ExecutedQuery {
  return {
    sql: result.sql,
    elapsed_ms: result.elapsedMs,
    bytes_scanned: result.metrics.bytesScanned,
    files_scanned: result.metrics.filesScanned,
    r2_requests_count: result.metrics.storageRequests,
    cache_hits: result.metrics.cacheHits,
    estimated_bytes: result.estimatedBytes,
  };
}

export interface SuccessParts {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly format?: "rows" | "tsv";
  /** True when more rows exist (or may exist) than `rows` holds. */
  readonly moreRows?: boolean;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly warnings?: readonly Issue[];
  readonly notes?: readonly string[];
  readonly query: ExecutedQuery | null;
  readonly priorQueries?: readonly ExecutedQuery[];
  /** UI-only payload delivered via CallToolResult._meta.hapsu_ui (never in model text). */
  readonly uiMeta?: Readonly<Record<string, unknown>>;
}

export function success(tool: string, parts: SuccessParts): ToolSuccess {
  let shortened = 0;
  const rows = parts.rows.map((row) =>
    row.map((cell) => {
      if (typeof cell === "string" && cell.length > MAX_CELL_CHARS) {
        shortened++;
        return `${cell.slice(0, MAX_CELL_CHARS)}…[+${cell.length - MAX_CELL_CHARS} chars]`;
      }
      return cell;
    }),
  );
  const truncation: Truncation = {
    ...(parts.moreRows ? { rows: true as const } : {}),
    ...(shortened > 0 ? { cells: shortened } : {}),
  };
  const truncated = truncation.rows === true || truncation.cells !== undefined;
  const format = parts.format ?? "rows";
  return {
    ok: true,
    tool,
    format,
    columns: parts.columns,
    ...(format === "tsv" ? { tsv: toTsv(parts.columns, rows) } : { rows }),
    row_count: rows.length,
    truncated,
    ...(truncated ? { truncation } : {}),
    ...(parts.data ? { data: parts.data } : {}),
    warnings: parts.warnings ?? [],
    ...(parts.notes && parts.notes.length > 0 ? { notes: parts.notes } : {}),
    query: parts.query,
    ...(parts.priorQueries && parts.priorQueries.length > 0
      ? { prior_queries: parts.priorQueries }
      : {}),
    ...(parts.uiMeta ? { ui_meta: parts.uiMeta } : {}),
  };
}

export function columnNames(result: QueryResult): string[] {
  return result.columns.map((c) => c.name);
}

/**
 * Tab-separated values with a header line. NULL is \N; tab, newline, carriage return and
 * backslash inside values are written as \t, \n, \r and \\. Objects are JSON-encoded.
 */
export function toTsv(columns: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return "\\N";
    const s = typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
    return s.replace(/[\\\t\n\r]/g, (c) =>
      c === "\\" ? "\\\\" : c === "\t" ? "\\t" : c === "\n" ? "\\n" : "\\r",
    );
  };
  return [columns.map(cell).join("\t"), ...rows.map((r) => r.map(cell).join("\t"))].join("\n");
}

// --- failures ----------------------------------------------------------------------------------

export function failure(
  tool: string,
  code: ToolErrorCode,
  message: string,
  hint: string,
  extra: {
    retryable?: boolean;
    issues?: readonly Issue[];
    details?: Readonly<Record<string, unknown>>;
    query?: ToolFailure["query"];
  } = {},
): ToolFailure {
  return {
    ok: false,
    tool,
    error: {
      code,
      message,
      hint,
      retryable: extra.retryable ?? false,
      ...(extra.issues ? { issues: extra.issues } : {}),
      ...(extra.details ? { details: extra.details } : {}),
    },
    query: extra.query ?? null,
  };
}

const EVENTS = TABLES.events.table;
const EDGES = TABLES.identity_edges.table;

/** What to change, per guard rule. */
const GUARD_HINTS: Readonly<Record<string, string>> = {
  syntax:
    "Send exactly one read-only SELECT (or WITH ... SELECT). Not supported: DDL/DML, several statements, " +
    "WITH RECURSIVE, LATERAL, USING joins, named windows, backslashes in strings. Call get_schema for working examples.",
  unknown_table: `Read only <namespace>.${EVENTS} and <namespace>.${EDGES} (or CTEs you define). Call get_schema for the exact names.`,
  shadowed_table: `Rename the CTE: it may not be called ${EVENTS} or ${EDGES}.`,
  duplicate_name: "Give every table in a FROM clause its own alias, and every CTE its own name.",
  missing_ingest_ts_range: `${INGEST_TS_RULE} Put the bound in the WHERE clause of every SELECT that reads ${EVENTS}, including CTEs and subqueries.`,
  table_scalar_subquery: SCALAR_SUBQUERY_RULE,
  invalid_limit: `Use an integer literal for LIMIT (at most ${MAX_LIMIT}) and OFFSET.`,
};

/** What to change, per engine error kind. */
const ENGINE_HINTS: Readonly<Record<string, string>> = {
  budget_rejected:
    "The engine refused the query before running it; its message above says what went over budget. Measured " +
    "triggers: COUNT(DISTINCT) over the identity-merge join, several COUNT(DISTINCT) in one SELECT, and " +
    "unbounded window functions over long ranges. Use approx_distinct (about 1% error), add a GROUP BY, read " +
    "fewer columns, or narrow the __ingest_ts range. Do not add up unique counts from separate time ranges: " +
    "users active in several ranges are counted more than once.",
  invalid_sql:
    "Fix the SQL and call again. Check table and column names with get_schema. Known Basin SQL limits: MIN_BY " +
    "is not supported (use ROW_NUMBER() ... QUALIFY), and json_get_str returns NULL for numbers (use json_get_int, " +
    "json_get_float or json_get_bool).",
  timeout:
    "The query ran past the 30 s limit. Narrow the __ingest_ts range, filter on more selective columns, or " +
    "aggregate before returning rows.",
  upstream: "The query engine failed. Retry later; if it keeps failing, report it to the operator.",
  auth: "The server's Basin SQL credentials were refused. This is not fixable by changing the query: tell the operator.",
};

export function queryFailure(tool: string, sql: string, err: GuardedQueryError): ToolFailure {
  switch (err.kind) {
    case "guard_rejected": {
      const codes = [...new Set(err.errors.map((e) => e.code))];
      return failure(
        tool,
        "guard_rejected",
        `The query was not run: ${err.message}`,
        codes.map((c) => GUARD_HINTS[c] ?? "Fix the query and call again.").join(" "),
        {
          issues: err.errors.map((e) => ({ code: e.code, message: e.message })),
          query: { sql, stage: "guard" },
        },
      );
    }
    case "scan_limit_exceeded":
      return failure(
        tool,
        "scan_limit_exceeded",
        err.message,
        "Narrow the __ingest_ts range (it is the only column that prunes partitions) or read events fewer " +
          "times: every CTE reference and every subquery over events is its own scan. For funnels use the " +
          "two-scan form in get_schema (topic funnels).",
        {
          details: {
            estimated_bytes: err.estimatedBytes,
            max_scan_bytes: err.maxScanBytes,
            estimated_max_usd: usd(err.estimatedBytes),
            max_scan_usd: usd(err.maxScanBytes),
          },
          query: { sql: err.sql, stage: "explain" },
        },
      );
    case "scan_estimate_unavailable":
      return failure(
        tool,
        "scan_estimate_unavailable",
        err.message,
        "The cost check fails closed. Simplify the query (fewer joins and subqueries, a narrower __ingest_ts " +
          "range) and call again; if a simple query still fails, report it to the operator.",
        {
          ...(err.expectedScans !== undefined
            ? { details: { expected_scans: err.expectedScans, plan_scans: err.planScans ?? null } }
            : {}),
          query: { sql: err.sql, stage: "explain" },
        },
      );
    default: {
      const details = {
        ...(err.status !== undefined ? { status: err.status } : {}),
        ...(err.code !== undefined ? { engine_code: err.code } : {}),
      };
      return failure(
        tool,
        err.kind,
        `${err.stage === "explain" ? "EXPLAIN" : "Query"} failed (${err.kind}): ${err.message}`,
        ENGINE_HINTS[err.kind] ?? "Fix the query and call again.",
        {
          retryable: err.retryable,
          ...(Object.keys(details).length > 0 ? { details } : {}),
          query: { sql: err.sql, stage: err.stage },
        },
      );
    }
  }
}

/** Dollars at the Basin SQL price, rounded to 0.0001. */
function usd(bytes: number): number {
  return Math.round((bytes / 1e9) * PRICE_PER_GB_USD * 10_000) / 10_000;
}
