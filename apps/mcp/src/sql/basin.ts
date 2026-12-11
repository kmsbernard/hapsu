/**
 * QueryEngine backed by the Basin SQL REST API.
 *
 *   POST https://api.sql.cloudflarestorage.com/api/v1/accounts/{account}/basin-sql/query/{bucket}
 *   Authorization: Bearer <token>
 *   {"query": "..."}
 *
 * Response shape measured in Day 0 (docs/day0-smoke-report.json, checks 1, 3, 6):
 *   {"result": {"request_id", "schema": [{"name", "descriptor"}], "rows": [{col: value}],
 *    "metrics": {"bytes_scanned", "files_scanned", "r2_requests_count", "cache_hits"}},
 *    "success": true, "errors": [], "messages": []}
 * Errors: {"result": null, "success": false, "errors": [{"code": 40004, "message": "invalid
 * query: ..."}]} with HTTP 400. EXPLAIN FORMAT JSON returns one row whose "plan" column is a
 * JSON string of the physical plan; scan nodes carry "table", "files" and "bytes".
 *
 * Error statuses observed so far (Day 0, PoC 1 docs/evidence/poc-1.json):
 *   400 code 40004 "invalid query: ..."          unsupported or invalid SQL (MIN_BY)
 *   404 code 40010 "iceberg table not found"     wrong table or namespace
 *   422 code 40015 "scan budget exceeded: ..."   pre-execution budget rejection, about 1 s, no
 *                                                metrics (count(DISTINCT) over a join, several
 *                                                count(DISTINCT), unbounded windows)
 * No budget rejection was ever seen with 400, and no other 422.
 */

import type { Env } from "../env.ts";
import {
  type Column,
  type ExplainResult,
  MAX_QUERY_TIMEOUT_MS,
  type QueryEngine,
  type QueryError,
  type QueryOptions,
  type QueryResult,
  type Result,
  type ScanMetrics,
} from "./engine.ts";

const API_BASE = "https://api.sql.cloudflarestorage.com/api/v1/accounts";

/** Basin's budget rejection (PoC 1: HTTP 422, code 40015). */
const BUDGET_CODE = 40015;
/**
 * The budget rejection's own wording. Used only for a 422 that arrives without the code, so a
 * changed code still reaches the agent with the budget hint; never for other statuses, where a
 * keyword match could mislabel invalid SQL.
 */
const BUDGET_MESSAGE = /^\s*(?:\[\d+\]\s*)?scan budget exceeded\b/i;
/** Cloudflare API codes for authentication failures sent with a non-401 status. */
const AUTH_CODES = new Set([9106, 9109, 10000, 10001]);
const MAX_MESSAGE_LENGTH = 1000;

export interface BasinSqlClientConfig {
  readonly accountId: string;
  readonly bucket: string;
  readonly token: string;
  /** Injected for tests. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
  /** Default timeout when a call passes none. Clamped to MAX_QUERY_TIMEOUT_MS. */
  readonly timeoutMs?: number;
}

interface BasinBody {
  result?: {
    schema?: unknown;
    rows?: unknown;
    metrics?: Record<string, unknown>;
  } | null;
  success?: boolean;
  errors?: unknown;
  messages?: unknown;
}

type RawResponse = { body: BasinBody; elapsedMs: number };

export class BasinSqlClient implements QueryEngine {
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly config: BasinSqlClientConfig) {
    if (!config.accountId || !config.bucket || !config.token) {
      throw new Error("BasinSqlClient needs accountId, bucket and token");
    }
    this.url = `${API_BASE}/${encodeURIComponent(config.accountId)}/basin-sql/query/${encodeURIComponent(config.bucket)}`;
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init));
    this.defaultTimeoutMs = clampTimeout(config.timeoutMs ?? MAX_QUERY_TIMEOUT_MS);
  }

  async explain(
    sql: string,
    options: QueryOptions = {},
  ): Promise<Result<ExplainResult, QueryError>> {
    const res = await this.request(`EXPLAIN FORMAT JSON ${sql}`, options);
    if (!res.ok) return res;
    const plans = planValues(res.value.body.result?.rows);
    return {
      ok: true,
      value: {
        estimatedBytes: estimatePlanBytes(plans),
        scans: countPlanScans(plans),
        plan: plans.length === 1 ? plans[0] : plans,
        elapsedMs: res.value.elapsedMs,
      },
    };
  }

  async query(sql: string, options: QueryOptions = {}): Promise<Result<QueryResult, QueryError>> {
    const res = await this.request(sql, options);
    if (!res.ok) return res;
    const result = res.value.body.result ?? {};
    const columns = parseColumns(result.schema, result.rows);
    return {
      ok: true,
      value: {
        columns,
        rows: parseRows(result.rows, columns),
        metrics: parseMetrics(result.metrics),
        elapsedMs: res.value.elapsedMs,
      },
    };
  }

  private async request(
    sql: string,
    options: QueryOptions,
  ): Promise<Result<RawResponse, QueryError>> {
    const timeoutMs =
      options.timeoutMs !== undefined ? clampTimeout(options.timeoutMs) : this.defaultTimeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onCallerAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onCallerAbort);
    if (options.signal?.aborted) controller.abort();

    const started = Date.now();
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: sql }),
        signal: controller.signal,
      });
      const text = await response.text();
      const elapsedMs = Date.now() - started;
      let body: BasinBody | undefined;
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object") body = parsed as BasinBody;
      } catch {
        body = undefined;
      }
      if (
        response.ok &&
        body &&
        body.success !== false &&
        body.result &&
        typeof body.result === "object"
      ) {
        return { ok: true, value: { body, elapsedMs } };
      }
      return { ok: false, error: this.classify(response.status, body, text) };
    } catch (err) {
      if (timedOut) {
        return {
          ok: false,
          error: {
            kind: "timeout",
            message: `query timed out after ${timeoutMs} ms`,
            retryable: true,
          },
        };
      }
      if (options.signal?.aborted) {
        return {
          ok: false,
          error: { kind: "upstream", message: "request aborted by caller", retryable: false },
        };
      }
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: {
          kind: "upstream",
          message: this.redact(`network error: ${detail}`),
          retryable: true,
        },
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  private classify(status: number, body: BasinBody | undefined, text: string): QueryError {
    const first = Array.isArray(body?.errors)
      ? (body.errors[0] as { code?: unknown } | undefined)
      : undefined;
    const code =
      typeof first?.code === "number" || typeof first?.code === "string" ? first.code : undefined;
    const message = this.redact(errorMessage(status, body, text));
    const base = { message, status, ...(code !== undefined ? { code } : {}) };

    if (status === 401 || status === 403 || (typeof code === "number" && AUTH_CODES.has(code))) {
      return { kind: "auth", ...base, retryable: false };
    }
    if (status === 408 || status === 504) return { kind: "timeout", ...base, retryable: true };
    // The engine's message names what went over budget and what to change (approximate
    // functions, GROUP BY, fewer columns), so it is passed on as is.
    if (
      code === BUDGET_CODE ||
      code === String(BUDGET_CODE) ||
      (status === 422 && BUDGET_MESSAGE.test(message))
    ) {
      return { kind: "budget_rejected", ...base, retryable: false };
    }
    // 400 (measured: 40004 invalid query) and any other 422: the engine refused this query as
    // written, so the agent should change it rather than retry.
    if (status === 400 || status === 422) return { kind: "invalid_sql", ...base, retryable: false };
    // A table or namespace that does not exist (measured: 404, code 40010 "iceberg table not
    // found"). The query is wrong, not the engine, so the agent should fix it rather than retry.
    if (status === 404) return { kind: "invalid_sql", ...base, retryable: false };
    if (status === 429 || status >= 500) return { kind: "upstream", ...base, retryable: true };
    // 200 with success:false or no result, or any other status.
    return { kind: "upstream", ...base, retryable: false };
  }

  /** Removes the token and account ID from text that may reach logs or agents. */
  private redact(text: string): string {
    let out = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
    for (const secret of [this.config.token, this.config.accountId]) {
      if (secret.length > 0) out = out.split(secret).join("[redacted]");
    }
    return out;
  }
}

/** Builds a client from Worker bindings. Throws naming (never printing) missing bindings. */
export function basinSqlClientFromEnv(
  env: Env,
  overrides: Partial<BasinSqlClientConfig> = {},
): BasinSqlClient {
  const missing = (["BASIN_ACCOUNT_ID", "BASIN_BUCKET", "BASIN_SQL_TOKEN"] as const).filter(
    (k) => !env[k],
  );
  if (missing.length > 0) throw new Error(`missing Worker secrets: ${missing.join(", ")}`);
  return new BasinSqlClient({
    accountId: env.BASIN_ACCOUNT_ID as string,
    bucket: env.BASIN_BUCKET as string,
    token: env.BASIN_SQL_TOKEN as string,
    ...overrides,
  });
}

function clampTimeout(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return MAX_QUERY_TIMEOUT_MS;
  return Math.min(ms, MAX_QUERY_TIMEOUT_MS);
}

function errorMessage(status: number, body: BasinBody | undefined, text: string): string {
  const parts: string[] = [];
  if (Array.isArray(body?.errors)) {
    for (const e of body.errors) {
      if (e && typeof e === "object") {
        const { code, message } = e as { code?: unknown; message?: unknown };
        if (typeof message === "string")
          parts.push(code !== undefined ? `[${String(code)}] ${message}` : message);
      }
    }
  }
  if (parts.length === 0 && Array.isArray(body?.messages)) {
    for (const m of body.messages) if (typeof m === "string") parts.push(m);
  }
  let message = parts.join("; ");
  if (!message)
    message = body ? `HTTP ${status} without an error message` : `HTTP ${status}: ${text.trim()}`;
  return message.length > MAX_MESSAGE_LENGTH ? `${message.slice(0, MAX_MESSAGE_LENGTH)}…` : message;
}

function descriptorType(descriptor: unknown): string {
  if (typeof descriptor === "string") return descriptor;
  if (descriptor && typeof descriptor === "object") {
    const type = (descriptor as { type?: unknown }).type;
    if (typeof type === "string") return type;
    if (type && typeof type === "object" && typeof (type as { name?: unknown }).name === "string") {
      return (type as { name: string }).name;
    }
  }
  return "unknown";
}

function parseColumns(schema: unknown, rows: unknown): Column[] {
  if (Array.isArray(schema)) {
    const columns: Column[] = [];
    for (const field of schema) {
      if (
        field &&
        typeof field === "object" &&
        typeof (field as { name?: unknown }).name === "string"
      ) {
        const f = field as { name: string; descriptor?: unknown };
        columns.push({ name: f.name, type: descriptorType(f.descriptor) });
      }
    }
    if (columns.length > 0) return columns;
  }
  // No schema: fall back to the keys of the first row.
  if (Array.isArray(rows) && rows[0] && typeof rows[0] === "object" && !Array.isArray(rows[0])) {
    return Object.keys(rows[0]).map((name) => ({ name, type: "unknown" }));
  }
  return [];
}

function parseRows(rows: unknown, columns: readonly Column[]): unknown[][] {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    if (Array.isArray(row)) return row;
    if (row && typeof row === "object") {
      const record = row as Record<string, unknown>;
      return columns.map((c) => record[c.name] ?? null);
    }
    return [row];
  });
}

function parseMetrics(metrics: Record<string, unknown> | undefined): ScanMetrics {
  const num = (key: string): number | null => {
    const v = metrics?.[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  return {
    bytesScanned: num("bytes_scanned"),
    filesScanned: num("files_scanned"),
    storageRequests: num("r2_requests_count"),
    cacheHits: num("cache_hits"),
  };
}

/** Plan objects from EXPLAIN rows. Plans arrive as JSON strings inside row values. */
function planValues(rows: unknown): unknown[] {
  const plans: unknown[] = [];
  if (!Array.isArray(rows)) return plans;
  for (const row of rows) {
    const values = row && typeof row === "object" ? Object.values(row) : [row];
    for (const v of values) {
      if (typeof v === "string" && /^\s*[[{]/.test(v)) {
        try {
          plans.push(JSON.parse(v));
        } catch {
          // Not JSON: ignored, and the estimate becomes unknown below.
        }
      } else if (v && typeof v === "object") {
        plans.push(v);
      }
    }
  }
  return plans;
}

const SCAN_NODE_NAME = /DataSource|Scan|Parquet/i;
/**
 * Nodes that stand in for an input with no rows: EmptyExec when every file was pruned, and
 * PlaceholderRowExec when an aggregate over pruned input was answered from statistics (M6
 * probes: `COUNT(*), MAX(received_at)` over a future __ingest_ts range, or get_status for an
 * unknown project). Basin also emits PlaceholderRowExec for a scalar subquery it folded while
 * planning, which is why the static guard refuses table-reading scalar subqueries outright.
 */
const EMPTY_NODE_NAME = /^(?:EmptyExec|PlaceholderRowExec)$/;

function isScanNode(record: Record<string, unknown>): boolean {
  return "table" in record || (typeof record.name === "string" && SCAN_NODE_NAME.test(record.name));
}

/**
 * Sums the "bytes" of every plan node (ported from day0 run_smoke.py _sum_plan_bytes, which
 * also counted "bytes_scanned"). Returns 0 when the plan reads no table, and null when there
 * is no parseable plan or a scan node reports no size.
 */
export function estimatePlanBytes(plans: readonly unknown[]): number | null {
  if (plans.length === 0) return null;
  let total = 0;
  let unknown = false;

  const walk = (node: unknown): void => {
    if (typeof node === "string" && /^\s*[[{]/.test(node)) {
      try {
        walk(JSON.parse(node));
      } catch {
        // Ignore non-JSON strings.
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    let sized = false;
    for (const key of ["bytes", "bytes_scanned"]) {
      const v = record[key];
      if (typeof v === "number" && Number.isFinite(v)) {
        total += v;
        sized = true;
      }
    }
    if (isScanNode(record) && !sized) unknown = true;
    for (const v of Object.values(record)) if (v && typeof v === "object") walk(v);
  };

  for (const plan of plans) walk(plan);
  return unknown ? null : total;
}

/**
 * Table scans a plan accounts for: scan nodes (DataSourceExec, DistributedLeafExec, anything
 * naming a table) plus empty-input nodes. null when there is no parseable plan.
 */
export function countPlanScans(plans: readonly unknown[]): number | null {
  if (plans.length === 0) return null;
  let scans = 0;
  const walk = (node: unknown): void => {
    if (typeof node === "string" && /^\s*[[{]/.test(node)) {
      try {
        walk(JSON.parse(node));
      } catch {
        // Ignore non-JSON strings.
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (
      isScanNode(record) ||
      (typeof record.name === "string" && EMPTY_NODE_NAME.test(record.name))
    )
      scans++;
    for (const v of Object.values(record)) if (v && typeof v === "object") walk(v);
  };
  for (const plan of plans) walk(plan);
  return scans;
}
