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
  /** Equal except where an `ORDER BY ... LIMIT` cut through tied rows (either engine's pick is right). */
  | "same_up_to_ties"
  /**
   * Equal except for counts the query takes with `approx_distinct`, each within
   * `APPROX_DISTINCT_BOUND`: Basin SQL's `approx_distinct` is an estimate, DuckDB's emulation exact.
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
const keyOf = (row: Cells) => JSON.stringify(row.map((v) => (typeof v === "number" ? 0 : v)));

/** Rows paired by their non-numeric cells, numbers within the approx bound. */
function sameApprox(basin: readonly Cells[], duck: readonly Cells[]): boolean {
  if (basin.length !== duck.length) return false;
  const sort = (rows: readonly Cells[]) => [...rows].sort((x, y) => (keyOf(x) < keyOf(y) ? -1 : 1));
  const b = sort(basin);
  const d = sort(duck);
  return b.every((row, i) => {
    const other = d[i] as Cells;
    if (keyOf(row) !== keyOf(other)) return false;
    return row.every((v, j) => {
      const w = other[j];
      return typeof v === "number" && typeof w === "number" ? withinApproxBound(v, w) : v === w;
    });
  });
}

/**
 * For `ORDER BY ... LIMIT n`: the rows before the last tied group must be the same, and the tied
 * group (rows whose numbers equal the last row's) the same size with the same numbers.
 */
function sameUpToTies(basin: readonly Cells[], duck: readonly Cells[]): boolean {
  if (basin.length !== duck.length || basin.length === 0) return false;
  const numbers = (row: Cells) => JSON.stringify(row.filter((v) => typeof v === "number"));
  const split = (rows: readonly Cells[]) => {
    const last = numbers(rows[rows.length - 1] as Cells);
    let i = rows.length;
    while (i > 0 && numbers(rows[i - 1] as Cells) === last) i--;
    return { head: rows.slice(0, i), tied: rows.length - i, last };
  };
  const b = split(basin);
  const d = split(duck);
  return b.tied === d.tied && b.last === d.last && sameRows(b.head, d.head);
}

/** Engine against engine, per query; `same` needs equal rows up to order and `normalizeCell`. */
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
      if (sameRows(bRows, dRows)) verdict = "same";
      else if (/\bLIMIT\s+\d+\s*$/i.test(sql) && sameUpToTies(bRows, dRows)) {
        verdict = "same_up_to_ties";
      } else if (/\bapprox_distinct\s*\(/i.test(sql) && sameApprox(bRows, dRows)) {
        verdict = "approx";
      } else verdict = "value_mismatch";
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
