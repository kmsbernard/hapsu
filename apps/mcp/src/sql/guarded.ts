/**
 * Guarded execution for agent SQL: static guard -> EXPLAIN estimate -> byte threshold -> run.
 *
 * The static guard proves the query is read-only and that every `events` scan carries a
 * syntactic `__ingest_ts` lower bound; the EXPLAIN threshold catches what it cannot judge,
 * such as a bound that is far in the past.
 */

import type { Env } from "../env.ts";
import type { QueryEngine, QueryError, QueryOptions, QueryResult, Result } from "./engine.ts";
import { type GuardIssue, type GuardOptions, type GuardWarningCode, guardSql } from "./guard.ts";

/** 10 GiB: about $0.025 at $0.0025/GB. Override with MAX_SCAN_BYTES. */
export const DEFAULT_MAX_SCAN_BYTES = 10 * 1024 ** 3;

export interface GuardedQueryOptions extends QueryOptions, GuardOptions {
  /** Reject when EXPLAIN estimates more bytes than this. */
  readonly maxScanBytes: number;
}

export interface GuardedQueryResult extends QueryResult {
  /** The SQL actually executed (after the guard's LIMIT rewrite). */
  readonly sql: string;
  readonly limit: number;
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
  | { readonly kind: "scan_estimate_unavailable"; readonly sql: string; readonly message: string }
  | (QueryError & { readonly stage: "explain" | "query"; readonly sql: string });

export async function runGuardedQuery(
  engine: QueryEngine,
  sql: string,
  options: GuardedQueryOptions,
): Promise<Result<GuardedQueryResult, GuardedQueryError>> {
  const guard = guardSql(sql, options);
  if (!guard.ok || guard.limit === null) {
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
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };

  const explain = await engine.explain(guard.sql, queryOptions);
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
  if (estimatedBytes > options.maxScanBytes) {
    return {
      ok: false,
      error: {
        kind: "scan_limit_exceeded",
        sql: guard.sql,
        estimatedBytes,
        maxScanBytes: options.maxScanBytes,
        message:
          `EXPLAIN estimates ${formatBytes(estimatedBytes)} scanned, above the ${formatBytes(options.maxScanBytes)} limit. ` +
          "Narrow the __ingest_ts range, select fewer columns, or filter on more selective columns.",
      },
    };
  }

  const run = await engine.query(guard.sql, queryOptions);
  if (!run.ok) return { ok: false, error: { ...run.error, stage: "query", sql: guard.sql } };
  return {
    ok: true,
    value: {
      ...run.value,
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

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${bytes} B`;
}
