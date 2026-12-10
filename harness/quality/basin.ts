/**
 * Basin SQL compatibility run of the quality questions and the guide's SQL (issue #67, phase 2).
 *
 * `evaluate.py` answers the questions on DuckDB with the guide's functions emulated, and DuckDB
 * accepts more SQL than Basin SQL. This module runs the same SQL on a live instance's Basin SQL
 * and on DuckDB over the very same rows, and reports where the two engines disagree:
 *
 *   1. `replay`: the scenario, moved next to the present, is sent through the live ingest Worker
 *      (the real Pipelines and Iceberg tables).
 *   2. `query`: the stored rows are read back with Basin SQL into `events.jsonl` / `edges.jsonl`,
 *      every question and every ```sql block of docs/guides/sql-guide.md is run on Basin SQL and
 *      on DuckDB (evaluate.py) over those rows, and the results are compared.
 *
 * The comparison is engine against engine on identical rows, so it holds although a live replay
 * cannot keep the scenario's timeline (requests go out in minutes, not 21 days, so `sent_at`
 * correction moves times; a real IP decides the country). The simulation's truth is not used.
 *
 * Everything here except `basinQuery` and the CLI's replay is pure and unit-tested offline.
 */
import { type Row, sameRows } from "./questions.ts";
import { type SqlShape, sqlShape } from "./sql-shape.ts";

export interface SqlQuery {
  readonly id: string;
  readonly sql: string;
}

export interface GuideQuery extends SqlQuery {
  /** 1-based line of the block's opening fence in the guide. */
  readonly line: number;
  /** Set when the block is not a runnable statement (a fragment or a template with placeholders). */
  readonly skip?: string;
}

/** The guide's example project, replaced by the replayed project. */
export const GUIDE_PROJECT = "app-prod";

/**
 * The ```sql blocks of docs/guides/sql-guide.md as runnable statements against `projectId`.
 * Blocks that are fragments (not starting with SELECT, WITH or EXPLAIN) or carry template
 * placeholders (`<...>`, `{...}`, `:name`) are kept with a `skip` reason, so the report lists them.
 */
export function guideQueries(markdown: string, projectId: string): GuideQuery[] {
  const out: GuideQuery[] = [];
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").trim() !== "```sql") continue;
    const start = i + 1;
    const body: string[] = [];
    for (i = start; i < lines.length && (lines[i] ?? "").trim() !== "```"; i++) {
      body.push(lines[i] ?? "");
    }
    const sql = body
      .join("\n")
      .trim()
      .replace(/;\s*$/, "")
      .replaceAll(`'${GUIDE_PROJECT}'`, `'${projectId}'`);
    const id = `guide-L${start}`;
    const head = sql
      .replace(/^(--[^\n]*\n\s*)+/, "")
      .trimStart()
      .toUpperCase();
    let skip: string | undefined;
    if (!/^(SELECT|WITH|EXPLAIN)\b/.test(head)) skip = "fragment: not a SELECT, WITH or EXPLAIN";
    else if (/<[a-z_][^>\n]*>|\{\{?[a-z_]+\}?\}|(?<![:\w]):[a-z_]+\b/i.test(sql)) {
      skip = "template: contains placeholders";
    } else if (sql.includes(";")) skip = "several statements";
    out.push({ id, line: start, sql, ...(skip ? { skip } : {}) });
  }
  return out;
}

/**
 * Replaces `now()` with one UTC timestamp literal, so R2 SQL and DuckDB, queried seconds apart,
 * use the same rolling window: otherwise an event on the window edge counts on one engine only.
 */
export function pinNow(sql: string, atMs: number): string {
  const literal = new Date(atMs)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, "");
  return sql.replace(/\bnow\(\)/gi, `TIMESTAMP '${literal}'`);
}

export interface EngineResult {
  readonly rows?: readonly Row[];
  readonly error?: string;
  /** Basin only: HTTP status and Cloudflare error code of a failed query. */
  readonly status?: number;
  readonly code?: number;
}

/** Basin returns rows as objects; the comparison needs them in the schema's column order. */
export function basinRowsToArrays(
  schema: readonly { readonly name: string }[],
  rows: readonly Record<string, unknown>[],
): Row[] {
  return rows.map((row) =>
    schema.map(({ name }) => {
      const v = row[name];
      return v === undefined ? null : (v as string | number | null);
    }),
  );
}

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]00:?00)?$/;

/**
 * One cell as both engines should agree on it: numbers (and numeric strings, which a JSON API
 * may use for 64-bit integers and decimals) rounded to 1e-6, timestamps as
 * `YYYY-MM-DDTHH:MM:SS[.fff]` in UTC without trailing zeros, booleans as themselves.
 */
export function normalizeCell(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return Math.round(value * 1e6) / 1e6;
  if (typeof value === "string") {
    const ts = TIMESTAMP.exec(value);
    if (ts) {
      const fraction = (ts[3] ?? "").replace(/0+$/, "");
      return `${ts[1]}T${ts[2]}${fraction === "." ? "" : fraction}`;
    }
    if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) {
      return Math.round(Number(value) * 1e6) / 1e6;
    }
    return value;
  }
  return JSON.stringify(value);
}

export type EngineVerdict =
  | "same"
  /**
   * Equal except where an `ORDER BY ... LIMIT` cut through rows with equal sort keys, and every row
   * either engine picked there is in the full result (either engine's pick is right).
   */
  | "same_up_to_ties"
  /**
   * Equal except in the output columns that are an `approx_distinct(...)` call, each within
   * `withinApproxBound`: Basin SQL's `approx_distinct` is an estimate, DuckDB's emulation exact.
   */
  | "approx"
  | "basin_error"
  | "duckdb_error"
  | "both_error"
  | "value_mismatch";

export interface EngineComparison {
  readonly id: string;
  readonly verdict: EngineVerdict;
  readonly basin?: EngineResult | undefined;
  readonly duckdb?: EngineResult | undefined;
}

/**
 * How far Basin SQL's `approx_distinct` may be from the exact count and still count as the same
 * answer: 3% (at least 1). Measured on the live run of 2026-12-09: up to 0.5% on ~2,900 distinct
 * values and one off on groups of 38 to 177 (PoC 1 measured 0.3-1.0% on large tables).
 */
export function withinApproxBound(estimate: number, exact: number): boolean {
  return Math.abs(estimate - exact) <= Math.max(1, Math.ceil(Math.abs(exact) * 0.03));
}

type Cells = readonly (string | number | null)[];

const rowOrder = (x: Cells, y: Cells) => {
  for (let i = 0; i < x.length; i++) {
    const [a, b] = [x[i], y[i]];
    if (a === b) continue;
    if (typeof a === "number" && typeof b === "number") return a - b;
    return JSON.stringify(a) < JSON.stringify(b) ? -1 : 1;
  }
  return 0;
};

/** Rows paired by every column that is not an estimate, the estimates within the approx bound. */
function sameApprox(shape: SqlShape, basin: readonly Cells[], duck: readonly Cells[]): boolean {
  const { columns } = shape;
  if (!columns?.some((c) => c.approx) || basin.length !== duck.length) return false;
  if ([...basin, ...duck].some((row) => row.length !== columns.length)) return false;
  const split = (rows: readonly Cells[]) =>
    rows
      .map((row) => ({
        exact: JSON.stringify(row.filter((_, i) => !columns[i]?.approx)),
        estimates: row.filter((_, i) => columns[i]?.approx),
      }))
      .sort((x, y) =>
        x.exact === y.exact ? rowOrder(x.estimates, y.estimates) : x.exact < y.exact ? -1 : 1,
      );
  const d = split(duck);
  return split(basin).every((row, i) => {
    const other = d[i];
    return (
      row.exact === other?.exact &&
      row.estimates.every((v, j) => {
        const w = other.estimates[j];
        return typeof v === "number" && typeof w === "number" ? withinApproxBound(v, w) : v === w;
      })
    );
  });
}

/** True when `rows` can be taken out of `pool`, each pool row at most once. */
function takenFrom(rows: readonly Cells[], pool: readonly Cells[]): boolean {
  const left = new Map<string, number>();
  for (const row of pool) {
    const key = JSON.stringify(row);
    left.set(key, (left.get(key) ?? 0) + 1);
  }
  return rows.every((row) => {
    const key = JSON.stringify(row);
    const n = left.get(key) ?? 0;
    left.set(key, n - 1);
    return n > 0;
  });
}

/**
 * For `ORDER BY ... LIMIT n` whose cut fell among rows with equal sort keys. `all` is the same
 * query's result without the LIMIT. The rows above the boundary sort key must be the same in
 * every column, and each engine's rows at the boundary must be as many, and all in `all`.
 */
function sameUpToTies(
  shape: SqlShape,
  basin: readonly Cells[],
  duck: readonly Cells[],
  all: readonly Cells[],
): boolean {
  const { orderBy, limit, columns } = shape;
  if (!orderBy || !columns || limit === null || limit === 0) return false;
  // Fewer rows than the limit, or no more rows than it: nothing was cut, so nothing may differ.
  if (basin.length !== limit || duck.length !== limit || all.length <= limit) return false;
  if ([...basin, ...duck, ...all].some((row) => row.length !== columns.length)) return false;
  const keyOf = (row: Cells) => JSON.stringify(orderBy.map((i) => row[i]));
  const boundary = keyOf(duck[limit - 1] as Cells);
  if (keyOf(basin[limit - 1] as Cells) !== boundary) return false;
  const above = (rows: readonly Cells[]) => rows.filter((row) => keyOf(row) !== boundary);
  const tied = (rows: readonly Cells[]) => rows.filter((row) => keyOf(row) === boundary);
  const eligible = tied(all);
  return (
    sameRows(above(basin), above(duck)) &&
    takenFrom(tied(basin), eligible) &&
    takenFrom(tied(duck), eligible)
  );
}

/** Result id of a query's tie check: the same query without its LIMIT, run on DuckDB only. */
export const unlimitedId = (id: string) => `${id}#unlimited`;

/**
 * The extra DuckDB queries `same_up_to_ties` needs: each query with a readable `ORDER BY ... LIMIT`,
 * without the LIMIT. Without its result a tie is not proven, and the query is a `value_mismatch`.
 */
export function unlimitedQueries(queries: readonly SqlQuery[]): SqlQuery[] {
  return queries.flatMap(({ id, sql }) => {
    const { orderBy, withoutLimit } = sqlShape(sql);
    return orderBy && withoutLimit !== null ? [{ id: unlimitedId(id), sql: withoutLimit }] : [];
  });
}

/**
 * Engine against engine, per query; `same` needs equal rows up to order and `normalizeCell`.
 * `duckdb` also carries the results of `unlimitedQueries`.
 */
export function compareEngines(
  queries: readonly SqlQuery[],
  basin: ReadonlyMap<string, EngineResult>,
  duckdb: ReadonlyMap<string, EngineResult>,
): EngineComparison[] {
  return queries.map(({ id, sql }) => {
    const b = basin.get(id);
    const d = duckdb.get(id);
    const bOk = b?.rows !== undefined;
    const dOk = d?.rows !== undefined;
    let verdict: EngineVerdict;
    if (!bOk && !dOk) verdict = "both_error";
    else if (!bOk) verdict = "basin_error";
    else if (!dOk) verdict = "duckdb_error";
    else {
      const norm = (rows: readonly Row[]) => rows.map((r) => r.map(normalizeCell));
      const bRows = norm(b?.rows ?? []);
      const dRows = norm(d?.rows ?? []);
      const shape = sqlShape(sql);
      const all = norm(duckdb.get(unlimitedId(id))?.rows ?? []);
      if (sameRows(bRows, dRows)) verdict = "same";
      else if (sameUpToTies(shape, bRows, dRows, all)) verdict = "same_up_to_ties";
      else if (sameApprox(shape, bRows, dRows)) verdict = "approx";
      else verdict = "value_mismatch";
    }
    return { id, verdict, basin: b, duckdb: d };
  });
}

export interface BasinConfig {
  readonly accountId: string;
  readonly bucket: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
}

/**
 * One query on the Basin SQL REST API (apps/mcp/src/sql/basin.ts has the measured response
 * shape). Never throws for a query error: it comes back as `{ error, status, code }`.
 */
export async function basinQuery(config: BasinConfig, sql: string): Promise<EngineResult> {
  const doFetch = config.fetch ?? fetch;
  const url = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${encodeURIComponent(config.accountId)}/basin-sql/query/${encodeURIComponent(config.bucket)}`;
  let res: Response;
  try {
    res = await doFetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      body: JSON.stringify({ query: sql }),
    });
  } catch (error) {
    return { error: `network: ${(error as Error).message}` };
  }
  let body: {
    result?: { schema?: { name: string }[]; rows?: Record<string, unknown>[] } | null;
    success?: boolean;
    errors?: { code?: number; message?: string }[];
  };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { error: `HTTP ${res.status}: response is not JSON`, status: res.status };
  }
  if (!res.ok || body.success === false || !body.result) {
    const first = body.errors?.[0];
    return {
      error: first?.message ?? `HTTP ${res.status}`,
      status: res.status,
      ...(first?.code !== undefined ? { code: first.code } : {}),
    };
  }
  return { rows: basinRowsToArrays(body.result.schema ?? [], body.result.rows ?? []) };
}

/** The JSON columns Basin may hand back as strings; evaluate.py reads them as JSON values. */
const JSON_COLUMNS = ["properties", "traits", "context"] as const;

/** A row read back from Basin, made loadable by evaluate.py (JSON columns parsed). */
export function dumpedRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const column of JSON_COLUMNS) {
    const v = out[column];
    if (typeof v === "string") {
      try {
        out[column] = JSON.parse(v);
      } catch {
        // Kept as is; evaluate.py reports the row if it cannot load it.
      }
    }
  }
  return out;
}

/** Keyset-paged read of one table's rows for a project, ingested since `ingestFromSql`. */
export function dumpSql(
  table: "events" | "identity_edges",
  projectId: string | null,
  ingestFromSql: string,
  after: { readonly eventId: string; readonly receivedAt: string } | null,
  limit: number,
): string {
  const key = "event_id";
  const page = after
    ? ` AND (${key} > '${after.eventId}' OR (${key} = '${after.eventId}' AND received_at > TIMESTAMP '${after.receivedAt}'))`
    : "";
  const project = projectId === null ? "" : `project_id = '${projectId}' AND `;
  return `SELECT * FROM hapsu.${table} WHERE ${project}__ingest_ts >= TIMESTAMP '${ingestFromSql}'${page} ORDER BY ${key}, received_at LIMIT ${limit}`;
}

/** Counts per verdict, and whether the run shows any engine discrepancy. */
export function summarize(comparisons: readonly EngineComparison[]): {
  readonly counts: Readonly<Record<EngineVerdict, number>>;
  readonly discrepancies: number;
} {
  const counts: Record<EngineVerdict, number> = {
    same: 0,
    same_up_to_ties: 0,
    approx: 0,
    basin_error: 0,
    duckdb_error: 0,
    both_error: 0,
    value_mismatch: 0,
  };
  for (const c of comparisons) counts[c.verdict]++;
  return {
    counts,
    discrepancies:
      counts.basin_error + counts.duckdb_error + counts.both_error + counts.value_mismatch,
  };
}
