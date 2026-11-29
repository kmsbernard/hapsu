/**
 * Guarded execution for agent SQL: static guard -> EXPLAIN -> plan accounting -> byte ceiling
 * -> run.
 *
 * The static guard proves the query is read-only, that every `events` scan carries a syntactic
 * `__ingest_ts` lower bound, and that no scalar subquery reads a table (Basin runs those while
 * planning, so EXPLAIN cannot see them). It also counts the table scans the query implies.
 *
 * What the EXPLAIN check is, after PoC 1: Basin's estimate is the full size of the files left
 * after partition pruning, summed over scan nodes. It ignores column selection, so it is an
 * upper bound on the bytes read (PoC 1: 2.3 to 1,228 times the measured bytes_scanned), driven
 * by the __ingest_ts range and the number of scans, not by the columns. The ceiling therefore
 * bounds the worst-case cost of one query; it does not predict the bill. It holds only when the
 * plan covers every scan, so a plan that accounts for fewer scans than the static guard counted
 * is refused as unknown, like a plan with no sizes.
 *
 * Not covered here: the engine's own budget (HTTP 422 / 40015) still refuses some shapes the
 * ceiling lets through (unbilled as far as PoC 1 could tell), and every response carries the
 * estimate and the measured bytes_scanned so agents and operators see the real cost.
 */

import type { Env } from "../env.ts";
import {
  MAX_QUERY_TIMEOUT_MS,
  type QueryEngine,
  type QueryError,
  type QueryOptions,
  type QueryResult,
  type Result,
} from "./engine.ts";
import { type GuardIssue, type GuardOptions, type GuardWarningCode, guardSql } from "./guard.ts";

/** Basin SQL price per GB (10^9 bytes) scanned (brief 6.4; PoC 1 pricing check 2026-11-29). */
export const PRICE_PER_GB_USD = 0.0025;

/**
 * 200 GB of files after pruning: a worst case of $0.50 per query. Override with MAX_SCAN_BYTES.
 * Calibrated on PoC 1 at the target scale (600M rows over six months, about 90 GB of files per
 * full-range events scan):
 *  - passes: any single-scan six-month query (revenue: 90 GB estimated, 39 GB read), 30-day
 *    timelines (17.7 GB), and the recommended two-scan six-month funnel (181 GB, 47.5 GB read,
 *    $0.12);
 *  - refuses: a third full-range scan, such as the CTE-chain funnel (271 GB, about $0.15 read)
 *    or the three-reference CTE funnel written without scalar subqueries (six scans).
 * The old 10 GiB default refused every six-month query, even at 100M rows (15 GB estimated for
 * 1 to 6.5 GB read). What raising it gives up: one query may now cost up to $0.50 instead of
 * $0.027, and repeated queries are not bounded here (there is no per-agent budget).
 */
export const DEFAULT_MAX_SCAN_BYTES = 200_000_000_000;

export interface GuardedQueryOptions extends QueryOptions, GuardOptions {
  /** Reject when EXPLAIN's upper bound exceeds this many bytes. */
  readonly maxScanBytes: number;
}

export interface GuardedQueryResult extends QueryResult {
  /** The SQL actually executed (after the guard's LIMIT rewrite). */
  readonly sql: string;
  readonly limit: number;
  /** EXPLAIN's upper bound on bytes read (see the file comment). */
  readonly estimatedBytes: number;
  readonly warnings: readonly GuardIssue<GuardWarningCode>[];
}

export type GuardedQueryError =
  | {
      readonly kind: "guard_rejected";
      readonly errors: readonly GuardIssue[];
      readonly message: string;
    }
  | {
      readonly kind: "scan_limit_exceeded";
      readonly sql: string;
      readonly estimatedBytes: number;
      readonly maxScanBytes: number;
      readonly message: string;
    }
  | {
      readonly kind: "scan_estimate_unavailable";
      readonly sql: string;
      readonly message: string;
      /** Table scans the static guard counted, and those the plan accounted for. */
      readonly expectedScans?: number;
      readonly planScans?: number | null;
    }
  | (QueryError & { readonly stage: "explain" | "query"; readonly sql: string });

export async function runGuardedQuery(
  engine: QueryEngine,
  sql: string,
  options: GuardedQueryOptions,
): Promise<Result<GuardedQueryResult, GuardedQueryError>> {
  const started = Date.now();
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1, Math.min(options.timeoutMs ?? MAX_QUERY_TIMEOUT_MS, MAX_QUERY_TIMEOUT_MS))
    : MAX_QUERY_TIMEOUT_MS;
  const deadline = started + timeoutMs;
  const timeout = (
    stage: "explain" | "query",
    executedSql: string,
  ): Result<never, GuardedQueryError> => ({
    ok: false,
    error: {
      kind: "timeout",
      stage,
      sql: executedSql,
      retryable: true,
      message: `The shared EXPLAIN and query timeout of ${timeoutMs} ms was exhausted.`,
    },
  });
  const guard = guardSql(sql, options);
  if (!guard.ok || guard.limit === null || guard.tableScans === null) {
    return {
      ok: false,
      error: {
        kind: "guard_rejected",
        errors: guard.errors,
        message: guard.errors.map((e) => e.message).join("\n"),
      },
    };
  }

  const queryOptions: QueryOptions = {
    ...(options.signal ? { signal: options.signal } : {}),
  };

  const explainBudget = deadline - Date.now();
  if (explainBudget <= 0) return timeout("explain", guard.sql);
  const explain = await engine.explain(guard.sql, { ...queryOptions, timeoutMs: explainBudget });
  if (!explain.ok)
    return { ok: false, error: { ...explain.error, stage: "explain", sql: guard.sql } };

  const estimatedBytes = explain.value.estimatedBytes;
  if (estimatedBytes === null) {
    // Fail closed: an unreadable plan must not be treated as a cheap one.
    return {
      ok: false,
      error: {
        kind: "scan_estimate_unavailable",
        sql: guard.sql,
        message: "The engine's plan did not report a scan size, so the cost check cannot pass.",
      },
    };
  }
  const planScans = explain.value.scans;
  // undefined: an engine that does not count plan scans (not Basin); null: unreadable plan.
  if (planScans !== undefined && (planScans === null || planScans < guard.tableScans)) {
    // Fail closed: part of the query is missing from the plan, so the estimate does not cover it.
    return {
      ok: false,
      error: {
        kind: "scan_estimate_unavailable",
        sql: guard.sql,
        expectedScans: guard.tableScans,
        planScans,
        message:
          `The query reads tables ${guard.tableScans} time(s) (a CTE counts once per reference), but the ` +
          `engine's plan accounts for ${planScans ?? "none"} of those scans, so its estimate does not cover ` +
          "the whole query and the cost check cannot pass.",
      },
    };
  }
  if (estimatedBytes > options.maxScanBytes) {
    return {
      ok: false,
      error: {
        kind: "scan_limit_exceeded",
        sql: guard.sql,
        estimatedBytes,
        maxScanBytes: options.maxScanBytes,
        message:
          `The query may read up to ${formatScanCost(estimatedBytes)} over ${guard.tableScans} table scan(s), ` +
          `above the per-query limit of ${formatScanCost(options.maxScanBytes)}. This bound is EXPLAIN's: the ` +
          "full size of the files left after __ingest_ts pruning, once per scan, whatever columns are read. " +
          "Real scans are usually several times smaller, but only fewer scans or a narrower __ingest_ts range " +
          "lower the bound.",
      },
    };
  }

  const queryBudget = deadline - Date.now();
  if (queryBudget <= 0) return timeout("query", guard.sql);
  const run = await engine.query(guard.sql, { ...queryOptions, timeoutMs: queryBudget });
  if (!run.ok) return { ok: false, error: { ...run.error, stage: "query", sql: guard.sql } };
  return {
    ok: true,
    value: {
      ...run.value,
      elapsedMs: Math.max(Date.now() - started, explain.value.elapsedMs + run.value.elapsedMs),
      sql: guard.sql,
      limit: guard.limit,
      estimatedBytes,
      warnings: guard.warnings,
    },
  };
}

/** Reads MAX_SCAN_BYTES from the environment, falling back to the default when unset or invalid. */
export function maxScanBytesFromEnv(env: Env): number {
  const raw = env.MAX_SCAN_BYTES?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return DEFAULT_MAX_SCAN_BYTES;
}

/** "181.0 GB ($0.45)": decimal units and dollars, as Basin bills them. */
export function formatScanCost(bytes: number): string {
  const gb = bytes / 1e9;
  const usd = gb * PRICE_PER_GB_USD;
  const size = gb >= 1 ? `${gb.toFixed(1)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
  return `${size} ($${usd.toFixed(usd >= 0.01 ? 2 : 4)})`;
}
