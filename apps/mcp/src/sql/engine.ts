/**
 * Engine-neutral query interface. BasinSqlClient implements it today; if Basin SQL fails the
 * PoC 1 gate, a DuckDB-backed engine implements the same interface and nothing above changes.
 * Keep Basin-specific names and shapes out of this file.
 */

/** Hard ceiling for one query (brief 6.4: timeout 30 s or less). */
export const MAX_QUERY_TIMEOUT_MS = 30_000;

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export interface Column {
  readonly name: string;
  /** Engine-reported type name, for display only (e.g. "int64", "Utf8"). */
  readonly type: string;
}

/** Measured scan cost of an executed query. Fields the engine does not report are null. */
export interface ScanMetrics {
  readonly bytesScanned: number | null;
  readonly filesScanned: number | null;
  /** Object-storage requests made (Basin: r2_requests_count). */
  readonly storageRequests: number | null;
  readonly cacheHits: number | null;
}

export interface QueryResult {
  readonly columns: readonly Column[];
  /** One array per row, in `columns` order. */
  readonly rows: readonly (readonly unknown[])[];
  readonly metrics: ScanMetrics;
  readonly elapsedMs: number;
}

export interface ExplainResult {
  /**
   * Estimated bytes the query would scan. 0 when the plan reads no table (for example every
   * file was pruned), null when the plan scans a table but reports no size: callers that gate
   * on cost must treat null as unknown, not as cheap.
   */
  readonly estimatedBytes: number | null;
  /** The engine's plan, for diagnostics only. Its shape is engine-specific. */
  readonly plan: unknown;
  readonly elapsedMs: number;
}

export interface QueryOptions {
  /** Milliseconds before the request is aborted. Clamped to MAX_QUERY_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * Why a query failed.
 * - budget_rejected: the engine refused the query up front as too expensive (resource budget).
 * - invalid_sql: the engine could not parse, plan or type-check the query.
 * - upstream: the engine or its gateway failed (502/5xx, unexpected response, network error).
 * - timeout: no answer within the timeout.
 * - auth: credentials missing, wrong or lacking permission.
 * Messages never contain credentials.
 */
export type QueryErrorKind = "budget_rejected" | "invalid_sql" | "upstream" | "timeout" | "auth";

export interface QueryError {
  readonly kind: QueryErrorKind;
  readonly message: string;
  /** HTTP status of the engine's response, when there was one. */
  readonly status?: number;
  /** Engine error code, when the engine sent one (Basin: errors[0].code, e.g. 40004). */
  readonly code?: number | string;
  /** True when retrying the same query later may succeed. */
  readonly retryable: boolean;
}

export interface QueryEngine {
  /** Estimates scan cost without running (or billing) the query. */
  explain(sql: string, options?: QueryOptions): Promise<Result<ExplainResult, QueryError>>;
  /** Runs a read-only query. */
  query(sql: string, options?: QueryOptions): Promise<Result<QueryResult, QueryError>>;
}
