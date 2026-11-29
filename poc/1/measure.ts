// biome-ignore-all lint/suspicious/noExplicitAny: harness script reading dynamic results
// PoC 1 measurements against an already loaded stack (poc/1/STACK). Every query goes through the
// product's guardSql and BasinSqlClient (30 s timeout), so the numbers describe what hapsu-mcp
// does. Writes poc/1/results/measurements.json. Prints no secrets.
//
//   HAPSU_ENV_FILE=/path/to/.env node --experimental-transform-types --no-warnings poc/1/measure.ts \
//     [--only verify,counts,json,timeline,funnel,revenue,edges,context,concurrency,split] [--dry]
//
// Cost guard: a query whose EXPLAIN estimate exceeds 200 GB is skipped and recorded; measuring
// stops once measured bytes pass 2 TB.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const POC = `${ROOT}/poc/1`;
const { BasinSqlClient } = await import(`${ROOT}/apps/mcp/src/sql/basin.ts`);
const { guardSql } = await import(`${ROOT}/apps/mcp/src/sql/guard.ts`);
const { resolveIdentitySql } = await import(`${ROOT}/apps/mcp/src/tools/resolve-identity.ts`);

// ---------------------------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------------------------

const envFile = process.env.HAPSU_ENV_FILE ?? `${ROOT}/.env`;
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = line.trim().match(/^(?:export\s+)?([A-Z0-9_]+)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
}
const prefix = process.env.HAPSU_STACK_PREFIX ?? readFileSync(`${POC}/STACK`, "utf8").trim();
const state = JSON.parse(readFileSync(`${ROOT}/poc/.state/${prefix}.json`, "utf8"));
const token = process.env.CF_API_TOKEN ?? "";
const accountId = process.env.CF_ACCOUNT_ID ?? state.account_id;
const bucket = state.bucket;
if (!token || !accountId) throw new Error("CF_API_TOKEN / CF_ACCOUNT_ID not set");
const NS = "hapsu";
const EV = `${NS}.events`;
const ED = `${NS}.identity_edges`;
const PROJECT = "hapsu-poc";

const args = process.argv.slice(2);
const only = (() => {
  const i = args.indexOf("--only");
  return i >= 0 ? new Set(args[i + 1].split(",")) : null;
})();
const DRY = args.includes("--dry");
const want = (g: string) => !only || only.has(g);

const gt = JSON.parse(readFileSync(`${POC}/results/ground_truth.json`, "utf8"));
const lt = JSON.parse(readFileSync(`${POC}/results/local_truth.json`, "utf8"));
const START = gt.window.start.slice(0, 10); // 2026-05-01
const END = gt.window.end.slice(0, 10); // 2026-11-01

// ---------------------------------------------------------------------------------------------
// Pricing and guards
// ---------------------------------------------------------------------------------------------

/** Basin SQL: $0.0025 per GB of compressed data scanned, 10 MB minimum per query (pricing page,
 * checked 2026-11-29). GB taken as 10^9 bytes. */
const PRICE_PER_GB = 0.0025;
const MIN_BILLED = 10e6;
const SKIP_ESTIMATE_BYTES = 200e9;
const STOP_TOTAL_BYTES = 2e12;
const EXTENDED_TIMEOUT_MS = 300_000;
const cost = (bytes: number | null) =>
  bytes === null ? null : (Math.max(bytes, MIN_BILLED) / 1e9) * PRICE_PER_GB;

const redact = (s: string) => s.split(token).join("<token>").split(accountId).join("<account>");

// ---------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------

interface Attempt {
  phase: "explain" | "query" | "query_extended";
  status: number | null;
  ok: boolean;
  elapsed_ms: number;
  error_kind?: string;
  error_code?: number | string;
  error_message?: string;
  raw_error_body?: string;
  bytes_scanned?: number | null;
  files_scanned?: number | null;
  r2_requests?: number | null;
  cache_hits?: number | null;
  estimated_bytes?: number | null;
  rows?: unknown[][];
  columns?: string[];
}

interface QueryRecord {
  id: string;
  group: string;
  description: string;
  sql: string;
  guard: { ok: boolean; errors: string[]; warnings: string[]; bypassed: boolean };
  explain?: Attempt;
  runs: (Attempt & { label: string })[];
  skipped?: string;
  check?: { expected: unknown; actual: unknown; pass: boolean; note?: string };
  started_at: string;
}

const records: QueryRecord[] = [];
let totalBytes = 0;
let stopped = false;

/** BasinSqlClient with a fetch that keeps the last raw response (status and body). */
function capturingClient(timeoutMs?: number) {
  const seen: { status: number | null; body: string } = { status: null, body: "" };
  const fetchImpl: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const text = await res.text();
    seen.status = res.status;
    seen.body = text;
    return new Response(text, { status: res.status, headers: res.headers });
  };
  const client = new BasinSqlClient({
    accountId,
    bucket,
    token,
    fetch: fetchImpl,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  return { client, seen };
}

/** Raw REST call with a long timeout: used only to learn how long a query that hit the
 * product's 30 s timeout actually takes. */
async function rawQuery(sql: string, timeoutMs: number): Promise<Attempt> {
  const url = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${accountId}/basin-sql/query/${bucket}`;
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: sql }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const elapsed = Date.now() - started;
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    const m = body?.result?.metrics ?? {};
    const ok = res.ok && body?.success !== false && body?.result;
    const err = body?.errors?.[0];
    return {
      phase: "query_extended",
      status: res.status,
      ok: Boolean(ok),
      elapsed_ms: elapsed,
      ...(ok
        ? {
            bytes_scanned: m.bytes_scanned ?? null,
            files_scanned: m.files_scanned ?? null,
            r2_requests: m.r2_requests_count ?? null,
            cache_hits: m.cache_hits ?? null,
            columns: (body.result.schema ?? []).map((c: any) => c.name),
            rows: (body.result.rows ?? [])
              .slice(0, 50)
              .map((r: any) => (Array.isArray(r) ? r : Object.values(r))),
          }
        : {
            error_code: err?.code,
            error_message: redact(String(err?.message ?? text.slice(0, 500))),
            raw_error_body: redact(text.slice(0, 4000)),
          }),
    };
  } catch (e) {
    return {
      phase: "query_extended",
      status: null,
      ok: false,
      elapsed_ms: Date.now() - started,
      error_kind: "timeout_or_network",
      error_message: redact(String(e)),
    };
  }
}

interface RunOptions {
  description: string;
  /** Times to run the query (first = cold). */
  repeat?: number;
  /** Re-run once without the product's 30 s timeout when it times out or fails with 5xx. */
  extendOnTimeout?: boolean;
  /** Tables outside the product schema (comparison tables) cannot pass guardSql. */
  bypassGuard?: boolean;
  maxRows?: number;
  check?: (rows: unknown[][], cols: string[]) => QueryRecord["check"];
}

function rowsOf(res: any, maxRows: number): { rows: unknown[][]; cols: string[] } {
  const cols = res.columns.map((c: any) => c.name);
  return { rows: res.rows.slice(0, maxRows), cols };
}

async function runQuery(
  id: string,
  group: string,
  sql: string,
  o: RunOptions,
): Promise<QueryRecord> {
  const rec: QueryRecord = {
    id,
    group,
    description: o.description,
    sql,
    guard: { ok: true, errors: [], warnings: [], bypassed: Boolean(o.bypassGuard) },
    runs: [],
    started_at: new Date().toISOString(),
  };
  records.push(rec);
  let execSql = sql;
  if (!o.bypassGuard) {
    const g = guardSql(sql, { defaultLimit: 10_000, maxLimit: 10_000 });
    rec.guard = {
      ok: g.ok,
      errors: g.errors.map((e: any) => `${e.code}: ${e.message}`),
      warnings: g.warnings.map((w: any) => w.code),
      bypassed: false,
    };
    if (!g.ok) {
      rec.skipped = "guard_rejected";
      console.log(`[${id}] GUARD REJECTED ${rec.guard.errors.join(" | ")}`);
      return rec;
    }
    execSql = g.sql;
    rec.sql = execSql;
  }
  if (DRY) {
    rec.skipped = "dry_run";
    return rec;
  }
  if (stopped || totalBytes > STOP_TOTAL_BYTES) {
    stopped = true;
    rec.skipped = "cost_guard_total";
    return rec;
  }

  // EXPLAIN (not billed).
  {
    const { client, seen } = capturingClient();
    const t = Date.now();
    const r = await client.explain(execSql);
    rec.explain = r.ok
      ? {
          phase: "explain",
          status: seen.status,
          ok: true,
          elapsed_ms: r.value.elapsedMs,
          estimated_bytes: r.value.estimatedBytes,
        }
      : {
          phase: "explain",
          status: r.error.status ?? null,
          ok: false,
          elapsed_ms: Date.now() - t,
          error_kind: r.error.kind,
          error_code: r.error.code,
          error_message: r.error.message,
          raw_error_body: redact(seen.body.slice(0, 4000)),
        };
  }
  const est = rec.explain?.estimated_bytes ?? null;
  if (est !== null && est > SKIP_ESTIMATE_BYTES) {
    rec.skipped = "cost_guard_estimate";
    console.log(`[${id}] SKIP estimate ${(est / 1e9).toFixed(1)} GB`);
    return rec;
  }

  const repeat = o.repeat ?? 1;
  for (let i = 0; i < repeat; i++) {
    const { client, seen } = capturingClient();
    const t = Date.now();
    const r = await client.query(execSql);
    const label = i === 0 ? "cold" : `warm${i}`;
    if (r.ok) {
      const { rows, cols } = rowsOf(r.value, o.maxRows ?? 50);
      const m = r.value.metrics;
      totalBytes += m.bytesScanned ?? 0;
      rec.runs.push({
        label,
        phase: "query",
        status: seen.status,
        ok: true,
        elapsed_ms: r.value.elapsedMs,
        bytes_scanned: m.bytesScanned,
        files_scanned: m.filesScanned,
        r2_requests: m.storageRequests,
        cache_hits: m.cacheHits,
        columns: cols,
        rows,
      });
      if (i === 0 && o.check) rec.check = o.check(r.value.rows, cols);
    } else {
      rec.runs.push({
        label,
        phase: "query",
        status: r.error.status ?? seen.status,
        ok: false,
        elapsed_ms: Date.now() - t,
        error_kind: r.error.kind,
        error_code: r.error.code,
        error_message: r.error.message,
        raw_error_body: redact(seen.body.slice(0, 4000)),
      });
      const retryable = r.error.kind === "timeout" || r.error.kind === "upstream";
      if (o.extendOnTimeout && retryable) {
        const ext = await rawQuery(execSql, EXTENDED_TIMEOUT_MS);
        totalBytes += ext.bytes_scanned ?? 0;
        rec.runs.push({ ...ext, label: `${label}_extended` });
        if (ext.ok && o.check && ext.rows && !rec.check)
          rec.check = o.check(ext.rows, ext.columns ?? []);
      }
      break; // do not repeat a failing query
    }
  }
  const last = rec.runs[rec.runs.length - 1];
  console.log(
    `[${id}] est=${fmtB(est)} ` +
      rec.runs
        .map((x) =>
          x.ok
            ? `${x.label}:${x.status} ${(x.elapsed_ms / 1000).toFixed(1)}s ${fmtB(x.bytes_scanned ?? null)} files=${x.files_scanned}`
            : `${x.label}:${x.status} ${x.error_kind ?? ""} ${x.error_code ?? ""} ${(x.error_message ?? "").slice(0, 160)}`,
        )
        .join(" | ") +
      (rec.check ? ` check=${rec.check.pass ? "PASS" : "FAIL"}` : "") +
      ` total=${fmtB(totalBytes)}`,
  );
  void last;
  save();
  return rec;
}

function fmtB(b: number | null | undefined): string {
  if (b === null || b === undefined) return "?";
  if (b >= 1e9) return `${(b / 1e9).toFixed(2)}GB`;
  if (b >= 1e6) return `${(b / 1e6).toFixed(1)}MB`;
  return `${b}B`;
}

const started = new Date().toISOString();
const outPath = `${POC}/results/measurements${only ? `-${[...only].join("_")}` : ""}.json`;
function save() {
  if (DRY) return;
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        started_at: started,
        saved_at: new Date().toISOString(),
        stack_prefix: prefix,
        price_per_gb: PRICE_PER_GB,
        min_billed_bytes: MIN_BILLED,
        total_bytes_scanned: totalBytes,
        total_cost_usd: records
          .flatMap((r) => r.runs)
          .reduce((s, x) => s + (x.ok ? (cost(x.bytes_scanned ?? 0) ?? 0) : 0), 0),
        stopped_by_cost_guard: stopped,
        records,
      },
      null,
      2,
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// SQL builders
// ---------------------------------------------------------------------------------------------

const ts = (d: string) => `TIMESTAMP '${d} 00:00:00'`;
/** Whole generated range by __ingest_ts (covers every row). */
const ingestAll = (alias = "") =>
  `${alias}__ingest_ts >= ${ts(START)} AND ${alias}__ingest_ts < ${ts(END)}`;
/** Brief 6.3 pruning rule for occurred_at in [a, b). */
const ingestFor = (a: string, b: string, alias = "") =>
  `${alias}__ingest_ts >= ${ts(a)} - INTERVAL '5 minutes' AND ${alias}__ingest_ts < ${ts(b)} + INTERVAL '30 days' + INTERVAL '10 minutes'`;
const proj = (alias = "") => `${alias}project_id = '${PROJECT}'`;

const RESOLVED_CTE = `first_edge AS (
  SELECT project_id, from_id, to_id FROM ${ED}
  WHERE project_id = '${PROJECT}' AND edge_type IN ('identify', 'observed')
  QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, from_id ORDER BY received_at, to_id) = 1
),
resolved AS (
  SELECT project_id, from_id, to_id FROM first_edge
  WHERE from_id NOT IN (SELECT to_id FROM ${ED} WHERE project_id = '${PROJECT}')
)`;

type FinalForm = "count_star" | "count_distinct" | "approx";

/** Ordered three-step funnel exactly as poc/lib/generate/README.md defines the ground truth. */
function funnelSql(merged: boolean, form: FinalForm, ingest = ingestFor(START, END, "e.")): string {
  const agg = (cte: string) =>
    form === "count_star"
      ? `(SELECT COUNT(*) FROM ${cte})`
      : form === "count_distinct"
        ? `(SELECT COUNT(DISTINCT actor) FROM ${cte})`
        : `(SELECT approx_distinct(actor) FROM ${cte})`;
  return `WITH ${merged ? `${RESOLVED_CTE},\n` : ""}a AS (
  SELECT ${merged ? "COALESCE(r.to_id, e.distinct_id)" : "e.distinct_id"} AS actor,
         e.event_name, e.occurred_at, e.properties
  FROM ${EV} e${merged ? "\n  LEFT JOIN resolved r ON r.project_id = e.project_id AND r.from_id = e.distinct_id" : ""}
  WHERE ${ingest}
    AND ${proj("e.")}
    AND e.occurred_at >= ${ts(START)} AND e.occurred_at < ${ts(END)}
    AND e.event_name IN ('product_viewed', 'product_added', 'order_completed')
),
s1 AS (SELECT actor, MIN(occurred_at) AS t1 FROM a
       WHERE event_name = 'product_viewed' AND json_get_str(properties, 'category') = 'electronics'
       GROUP BY actor),
s2 AS (SELECT a.actor, MIN(a.occurred_at) AS t2 FROM a JOIN s1 ON a.actor = s1.actor
       WHERE a.event_name = 'product_added' AND a.occurred_at >= s1.t1 GROUP BY a.actor),
s3 AS (SELECT DISTINCT a.actor FROM a JOIN s2 ON a.actor = s2.actor
       WHERE a.event_name = 'order_completed' AND a.occurred_at >= s2.t2)
SELECT ${agg("s1")} AS step1, ${agg("s2")} AS step2, ${agg("s3")} AS step3`;
}

/**
 * The same ordered funnel in one scan of events. The README form references CTE `a` three times
 * and Basin SQL inlines CTEs, so it scans the events columns once per reference. Here the step is
 * computed in the scan and the ordering is resolved with per-actor windows over that one result.
 */
function funnelSingleScanSql(merged: boolean, ingest = ingestFor(START, END, "e.")): string {
  return `WITH ${merged ? `${RESOLVED_CTE},\n` : ""}a AS (
  SELECT ${merged ? "COALESCE(r.to_id, e.distinct_id)" : "e.distinct_id"} AS actor, e.occurred_at,
         CASE WHEN e.event_name = 'product_viewed' AND json_get_str(e.properties, 'category') = 'electronics' THEN 1
              WHEN e.event_name = 'product_added' THEN 2
              WHEN e.event_name = 'order_completed' THEN 3 END AS step
  FROM ${EV} e${merged ? "\n  LEFT JOIN resolved r ON r.project_id = e.project_id AND r.from_id = e.distinct_id" : ""}
  WHERE ${ingest}
    AND ${proj("e.")}
    AND e.occurred_at >= ${ts(START)} AND e.occurred_at < ${ts(END)}
    AND e.event_name IN ('product_viewed', 'product_added', 'order_completed')
),
b AS (SELECT actor, step, occurred_at,
             MIN(CASE WHEN step = 1 THEN occurred_at END) OVER (PARTITION BY actor) AS t1
      FROM a WHERE step IS NOT NULL),
c AS (SELECT actor, step, occurred_at, t1,
             MIN(CASE WHEN step = 2 AND occurred_at >= t1 THEN occurred_at END) OVER (PARTITION BY actor) AS t2
      FROM b WHERE t1 IS NOT NULL),
p AS (SELECT actor, MAX(t2) AS t2, MAX(CASE WHEN step = 3 AND occurred_at >= t2 THEN 1 ELSE 0 END) AS done
      FROM c GROUP BY actor)
SELECT COUNT(*) AS step1, COUNT(t2) AS step2, SUM(done) AS step3 FROM p`;
}

/**
 * The same ordered funnel with no window functions and no DISTINCT aggregates (both are budget
 * gated) and every CTE referenced exactly once, so Basin's CTE inlining cannot multiply scans:
 * one scan for step 1 (the only one that reads properties) and one narrow scan each for steps 2
 * and 3, chained with LEFT JOIN + GROUP BY. Exact by the same argument as the README form
 * (earliest step-1 time, then earliest step-2 time at or after it).
 */
function funnelChainSql(merged: boolean, ingest = ingestFor(START, END, "e.")): string {
  const actor = merged ? "COALESCE(r.to_id, e.distinct_id)" : "e.distinct_id";
  const join = merged
    ? "\n  LEFT JOIN resolved r ON r.project_id = e.project_id AND r.from_id = e.distinct_id"
    : "";
  const where = (cond: string) => `WHERE ${ingest}
    AND ${proj("e.")}
    AND e.occurred_at >= ${ts(START)} AND e.occurred_at < ${ts(END)}
    AND ${cond}`;
  return `WITH ${merged ? `${RESOLVED_CTE},\n` : ""}p1 AS (
  SELECT ${actor} AS actor, MIN(e.occurred_at) AS t1
  FROM ${EV} e${join}
  ${where("e.event_name = 'product_viewed' AND json_get_str(e.properties, 'category') = 'electronics'")}
  GROUP BY 1
),
p2 AS (
  SELECT p1.actor, MIN(CASE WHEN x.occurred_at >= p1.t1 THEN x.occurred_at END) AS t2
  FROM p1 LEFT JOIN (
    SELECT ${actor} AS actor, e.occurred_at
    FROM ${EV} e${join}
    ${where("e.event_name = 'product_added'")}
  ) x ON x.actor = p1.actor
  GROUP BY p1.actor
),
p3 AS (
  SELECT p2.actor, p2.t2, MAX(CASE WHEN y.occurred_at >= p2.t2 THEN 1 ELSE 0 END) AS done
  FROM p2 LEFT JOIN (
    SELECT ${actor} AS actor, e.occurred_at
    FROM ${EV} e${join}
    ${where("e.event_name = 'order_completed'")}
  ) y ON y.actor = p2.actor
  GROUP BY p2.actor, p2.t2
)
SELECT COUNT(*) AS step1, COUNT(t2) AS step2, SUM(done) AS step3 FROM p3`;
}

/**
 * Two scans: step 1 (reads properties) and one narrow scan for steps 2 and 3 together. "Some
 * step-3 event at or after t2" is the same as "the latest step-3 event is at or after t2", so
 * one aggregation per actor gives t2 = MIN(step-2 time >= t1) and m3 = MAX(step-3 time).
 */
function funnelTwoScanSql(merged: boolean, ingest = ingestFor(START, END, "e.")): string {
  const actor = merged ? "COALESCE(r.to_id, e.distinct_id)" : "e.distinct_id";
  const join = merged
    ? "\n  LEFT JOIN resolved r ON r.project_id = e.project_id AND r.from_id = e.distinct_id"
    : "";
  const where = (cond: string) => `WHERE ${ingest}
    AND ${proj("e.")}
    AND e.occurred_at >= ${ts(START)} AND e.occurred_at < ${ts(END)}
    AND ${cond}`;
  return `WITH ${merged ? `${RESOLVED_CTE},\n` : ""}p1 AS (
  SELECT ${actor} AS actor, MIN(e.occurred_at) AS t1
  FROM ${EV} e${join}
  ${where("e.event_name = 'product_viewed' AND json_get_str(e.properties, 'category') = 'electronics'")}
  GROUP BY 1
),
p AS (
  SELECT p1.actor,
         MIN(CASE WHEN x.event_name = 'product_added' AND x.occurred_at >= p1.t1 THEN x.occurred_at END) AS t2,
         MAX(CASE WHEN x.event_name = 'order_completed' THEN x.occurred_at END) AS m3
  FROM p1 LEFT JOIN (
    SELECT ${actor} AS actor, e.event_name, e.occurred_at
    FROM ${EV} e${join}
    ${where("e.event_name IN ('product_added', 'order_completed')")}
  ) x ON x.actor = p1.actor
  GROUP BY p1.actor
)
SELECT COUNT(*) AS step1, COUNT(t2) AS step2, SUM(CASE WHEN m3 >= t2 THEN 1 ELSE 0 END) AS step3 FROM p`;
}

/** Unordered "users who did each step" count: the simple count form, exact or approximate. */
function stepUsersSql(merged: boolean, approx: boolean): string {
  const f = (cond: string) =>
    approx
      ? `approx_distinct(CASE WHEN ${cond} THEN actor END)`
      : `COUNT(DISTINCT CASE WHEN ${cond} THEN actor END)`;
  return `WITH ${merged ? `${RESOLVED_CTE},\n` : ""}a AS (
  SELECT ${merged ? "COALESCE(r.to_id, e.distinct_id)" : "e.distinct_id"} AS actor, e.event_name, e.properties
  FROM ${EV} e${merged ? "\n  LEFT JOIN resolved r ON r.project_id = e.project_id AND r.from_id = e.distinct_id" : ""}
  WHERE ${ingestFor(START, END, "e.")}
    AND ${proj("e.")}
    AND e.occurred_at >= ${ts(START)} AND e.occurred_at < ${ts(END)}
    AND e.event_name IN ('product_viewed', 'product_added', 'order_completed')
)
SELECT ${f("event_name = 'product_viewed' AND json_get_str(properties, 'category') = 'electronics'")} AS viewed_electronics,
       ${f("event_name = 'product_added'")} AS added,
       ${f("event_name = 'order_completed'")} AS ordered
FROM a`;
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const relErr = (a: number | null, e: number) => (a === null ? null : (a - e) / e);

function checkSteps(expected: Record<string, number>, exact: boolean) {
  return (rows: unknown[][]) => {
    const r = rows[0] ?? [];
    const actual = { step1: num(r[0]), step2: num(r[1]), step3: num(r[2]) };
    const errs = (["step1", "step2", "step3"] as const).map((k) => relErr(actual[k], expected[k]));
    return {
      expected,
      actual,
      pass: exact
        ? errs.every((e) => e === 0)
        : errs.every((e) => e !== null && Math.abs(e) < 0.05),
      note: `relative error ${errs.map((e) => (e === null ? "n/a" : `${(e * 100).toFixed(3)}%`)).join(", ")}`,
    };
  };
}

// ---------------------------------------------------------------------------------------------
// Measurement groups
// ---------------------------------------------------------------------------------------------

async function verify() {
  // Rows per ingest day against ground truth.
  await runQuery(
    "V1_rows_per_day",
    "verify",
    `SELECT CAST(__ingest_ts AS DATE) AS day, COUNT(*) AS n FROM ${EV}
WHERE ${ingestAll()} AND ${proj()}
GROUP BY 1 ORDER BY 1`,
    {
      description: "COUNT(*) per day(__ingest_ts) vs ground_truth.events.rows_by_ingest_day",
      maxRows: 400,
      check: (rows) => {
        const exp = gt.events.rows_by_ingest_day as Record<string, number>;
        const act = Object.fromEntries(rows.map((r) => [String(r[0]).slice(0, 10), Number(r[1])]));
        const bad = Object.keys(exp).filter((d) => act[d] !== exp[d]);
        return {
          expected: { days: Object.keys(exp).length, total: gt.events.total_rows },
          actual: { days: rows.length, total: rows.reduce((s, r) => s + Number(r[1]), 0) },
          pass: bad.length === 0 && rows.length === Object.keys(exp).length,
          note: bad.length ? `mismatched days: ${bad.slice(0, 5).join(", ")}` : "every day matches",
        };
      },
    },
  );
  // Pruning: one day vs whole table (EXPLAIN plus execution).
  await runQuery(
    "V2_prune_one_day",
    "verify",
    `SELECT COUNT(*) AS n FROM ${EV} WHERE __ingest_ts >= ${ts("2026-10-15")} AND __ingest_ts < ${ts("2026-10-16")}`,
    {
      description: "partition pruning: one day(__ingest_ts) partition",
      check: (rows) => ({
        expected: gt.events.rows_by_ingest_day["2026-10-15"],
        actual: num(rows[0]?.[0]),
        pass: num(rows[0]?.[0]) === gt.events.rows_by_ingest_day["2026-10-15"],
      }),
    },
  );
  await runQuery(
    "V3_prune_whole_table",
    "verify",
    `SELECT COUNT(*) AS n FROM ${EV} WHERE __ingest_ts >= TIMESTAMP '2000-01-01 00:00:00'`,
    {
      description: "no effective pruning: whole table (includes the bootstrap row)",
      check: (rows) => ({
        expected: gt.events.total_rows + 1,
        actual: num(rows[0]?.[0]),
        pass: num(rows[0]?.[0]) === gt.events.total_rows + 1,
        note: "+1 for the Pipelines bootstrap row",
      }),
    },
  );
  // Same column read at both ranges, so bytes compare like for like.
  await runQuery(
    "V4_prune_one_day_column",
    "verify",
    `SELECT COUNT(DISTINCT event_name) AS n FROM ${EV} WHERE __ingest_ts >= ${ts("2026-10-15")} AND __ingest_ts < ${ts("2026-10-16")}`,
    { description: "one day, reads event_name" },
  );
  await runQuery(
    "V5_whole_table_column",
    "verify",
    `SELECT COUNT(DISTINCT event_name) AS n FROM ${EV} WHERE ${ingestAll()}`,
    { description: "six months, reads event_name" },
  );
  await runQuery(
    "V6_edges_by_type",
    "verify",
    `SELECT edge_type, COUNT(*) AS n FROM ${ED} WHERE ${proj()} GROUP BY 1 ORDER BY 1`,
    {
      description: "identity_edges rows by edge_type",
      check: (rows) => {
        const act = Object.fromEntries(rows.map((r) => [String(r[0]), Number(r[1])]));
        const exp = gt.identity_edges.rows_by_edge_type;
        const same =
          Object.keys(exp).length === Object.keys(act).length &&
          Object.keys(exp).every((k) => act[k] === exp[k]);
        return { expected: exp, actual: act, pass: same };
      },
    },
  );
}

async function counts() {
  const exp = gt.events;
  await runQuery(
    "C1_total_distinct_exact",
    "counts",
    `SELECT COUNT(*) AS rows_, COUNT(DISTINCT event_id) AS events FROM ${EV} WHERE ${ingestAll()} AND ${proj()}`,
    {
      description: "six-month event count, COUNT(DISTINCT event_id)",
      repeat: 2,
      extendOnTimeout: true,
      check: (rows) => ({
        expected: [exp.total_rows, exp.distinct_event_ids],
        actual: [num(rows[0]?.[0]), num(rows[0]?.[1])],
        pass: num(rows[0]?.[0]) === exp.total_rows && num(rows[0]?.[1]) === exp.distinct_event_ids,
      }),
    },
  );
  await runQuery(
    "C2_total_distinct_approx",
    "counts",
    `SELECT COUNT(*) AS rows_, approx_distinct(event_id) AS events FROM ${EV} WHERE ${ingestAll()} AND ${proj()}`,
    {
      description: "six-month event count, approx_distinct(event_id)",
      repeat: 2,
      check: (rows) => {
        const e = relErr(num(rows[0]?.[1]), exp.distinct_event_ids);
        return {
          expected: exp.distinct_event_ids,
          actual: num(rows[0]?.[1]),
          pass: e !== null && Math.abs(e) < 0.05,
          note: `relative error ${e === null ? "n/a" : (e * 100).toFixed(3)}%`,
        };
      },
    },
  );
  const monthCheck = (approx: boolean) => (rows: unknown[][]) => {
    const em = exp.by_ingest_month as Record<string, { rows: number; distinct_event_ids: number }>;
    const act = Object.fromEntries(
      rows.map((r) => [String(r[0]).slice(0, 7), [Number(r[1]), Number(r[2])]]),
    );
    const errs = Object.entries(em).map(([m, v]) =>
      relErr(act[m]?.[1] ?? null, v.distinct_event_ids),
    );
    const rowsOk = Object.entries(em).every(([m, v]) => act[m]?.[0] === v.rows);
    return {
      expected: em,
      actual: act,
      pass:
        rowsOk &&
        (approx ? errs.every((e) => e !== null && Math.abs(e) < 0.05) : errs.every((e) => e === 0)),
      note: `max |relative error| ${(Math.max(...errs.map((e) => Math.abs(e ?? 1))) * 100).toFixed(3)}%`,
    };
  };
  await runQuery(
    "C3_month_distinct_exact",
    "counts",
    `SELECT date_trunc('month', __ingest_ts) AS month, COUNT(*) AS rows_, COUNT(DISTINCT event_id) AS events
FROM ${EV} WHERE ${ingestAll()} AND ${proj()} GROUP BY 1 ORDER BY 1`,
    {
      description: "per-month COUNT(DISTINCT event_id)",
      extendOnTimeout: true,
      check: monthCheck(false),
    },
  );
  await runQuery(
    "C4_month_distinct_approx",
    "counts",
    `SELECT date_trunc('month', __ingest_ts) AS month, COUNT(*) AS rows_, approx_distinct(event_id) AS events
FROM ${EV} WHERE ${ingestAll()} AND ${proj()} GROUP BY 1 ORDER BY 1`,
    { description: "per-month approx_distinct(event_id)", check: monthCheck(true) },
  );
  await runQuery(
    "C5_users_exact",
    "counts",
    `SELECT COUNT(DISTINCT distinct_id) AS users FROM ${EV} WHERE ${ingestAll()} AND ${proj()}`,
    {
      description: "six-month unique distinct_id, exact",
      extendOnTimeout: true,
      check: (rows) => ({
        expected: exp.distinct_distinct_ids,
        actual: num(rows[0]?.[0]),
        pass: num(rows[0]?.[0]) === exp.distinct_distinct_ids,
      }),
    },
  );
  await runQuery(
    "C6_users_approx",
    "counts",
    `SELECT approx_distinct(distinct_id) AS users FROM ${EV} WHERE ${ingestAll()} AND ${proj()}`,
    {
      description: "six-month unique distinct_id, approx",
      check: (rows) => {
        const e = relErr(num(rows[0]?.[0]), exp.distinct_distinct_ids);
        return {
          expected: exp.distinct_distinct_ids,
          actual: num(rows[0]?.[0]),
          pass: e !== null && Math.abs(e) < 0.05,
          note: `relative error ${e === null ? "n/a" : (e * 100).toFixed(3)}%`,
        };
      },
    },
  );
  for (const approx of [false, true]) {
    await runQuery(
      approx ? "C8_persons_merged_approx" : "C7_persons_merged_exact",
      "counts",
      `WITH ${RESOLVED_CTE}
SELECT ${approx ? "approx_distinct" : "COUNT(DISTINCT "}${approx ? "(" : ""}COALESCE(r.to_id, e.distinct_id)) AS persons
FROM ${EV} e LEFT JOIN resolved r ON r.project_id = e.project_id AND r.from_id = e.distinct_id
WHERE ${ingestAll("e.")} AND ${proj("e.")}`,
      {
        description: `six-month unique persons after identity merge, ${approx ? "approx" : "exact"}`,
        extendOnTimeout: !approx,
        check: (rows) => {
          const e = relErr(num(rows[0]?.[0]), exp.distinct_persons_merged);
          return {
            expected: exp.distinct_persons_merged,
            actual: num(rows[0]?.[0]),
            pass: approx ? e !== null && Math.abs(e) < 0.05 : e === 0,
            note: `relative error ${e === null ? "n/a" : (e * 100).toFixed(3)}%`,
          };
        },
      },
    );
  }
}

async function json() {
  const exp = lt.json_properties_6m;
  await runQuery(
    "J1_properties_getters_6m",
    "json",
    `SELECT
  SUM(CASE WHEN event_name = 'product_viewed' AND json_get_str(properties, 'category') = 'electronics' THEN 1 ELSE 0 END) AS electronics_views,
  SUM(CASE WHEN event_name = 'product_added' THEN json_get_int(properties, 'quantity') END) AS added_quantity_sum,
  SUM(CASE WHEN event_name = 'product_viewed' THEN CAST(ROUND(json_get_float(properties, 'price') * 100) AS BIGINT) END) AS viewed_price_cents_sum,
  SUM(CASE WHEN event_name = 'product_added' AND json_get_bool(properties, 'is_promo') THEN 1 ELSE 0 END) AS added_is_promo_true,
  SUM(CASE WHEN event_name = 'product_added' THEN 1 ELSE 0 END) AS added_rows,
  SUM(CASE WHEN event_name = 'product_viewed' AND json_get_str(properties, 'experiment', 'variant') = 'test' THEN 1 ELSE 0 END) AS viewed_experiment_variant_test,
  COUNT(CASE WHEN event_name = 'product_added' THEN json_get_str(properties, 'quantity') END) AS added_quantity_as_str_non_null
FROM ${EV}
WHERE ${ingestAll()} AND ${proj()} AND event_name IN ('product_viewed', 'product_added')`,
    {
      description: "json_get_str/int/float/bool and nested path over six months of properties",
      repeat: 2,
      extendOnTimeout: true,
      check: (rows, cols) => {
        const act = Object.fromEntries(cols.map((c, i) => [c, num(rows[0]?.[i])]));
        const bad = Object.keys(exp).filter((k) => act[k] !== exp[k]);
        return {
          expected: exp,
          actual: act,
          pass: bad.length === 0,
          note: bad.length ? `differs: ${bad.join(", ")}` : "all exact",
        };
      },
    },
  );
  await runQuery(
    "J2_context_nested_1m",
    "json",
    `SELECT json_get_str(context, 'os', 'name') AS os, COUNT(*) AS n FROM ${EV}
WHERE __ingest_ts >= ${ts("2026-10-01")} AND __ingest_ts < ${ts(END)} AND ${proj()}
GROUP BY 1 ORDER BY 1 NULLS FIRST`,
    {
      description: "nested json_get_str(context, 'os', 'name') over one month",
      check: (rows) => {
        // local_truth.py writes SQL NULL as "None".
        const act = Object.fromEntries(rows.map((r) => [String(r[0] ?? "None"), Number(r[1])]));
        const e = lt.json_context_os_1m;
        return {
          expected: e,
          actual: act,
          pass:
            JSON.stringify(Object.entries(act).sort()) === JSON.stringify(Object.entries(e).sort()),
        };
      },
    },
  );
}

function timelineSql(ids: string[], a: string, b: string): string {
  return `SELECT occurred_at, event_kind, event_name, view_name, distinct_id, properties
FROM ${EV}
WHERE ${ingestFor(a, b)}
  AND occurred_at >= ${ts(a)} AND occurred_at < ${ts(b)}
  AND ${proj()}
  AND distinct_id IN (${ids.map((i) => `'${i.replaceAll("'", "''")}'`).join(", ")})
ORDER BY occurred_at
LIMIT 10000`;
}

async function timelines() {
  const ctx = { namespace: NS, defaultProjectId: PROJECT } as any;
  for (const [win, samples] of Object.entries(lt.timelines as Record<string, any[]>)) {
    const [a, b] = lt.windows[win];
    for (const [i, s] of samples.entries()) {
      const base = `T_${win}_${String(i).padStart(2, "0")}_${s.group}`;
      // Step 1: resolve_identity's own SQL.
      const res = await runQuery(
        `${base}_resolve`,
        `timeline_${win}_resolve`,
        resolveIdentitySql(ctx, { id: s.input_id }),
        {
          description: `resolve_identity for a ${s.group} person`,
          maxRows: 1001,
          check: (rows, cols) => {
            const at = cols.indexOf("distinct_id");
            const ids = [...new Set(rows.map((r) => String(r[at])))].sort();
            const actual = ids.length ? ids : [s.input_id];
            return {
              expected: s.distinct_ids,
              actual,
              pass: JSON.stringify(actual) === JSON.stringify(s.distinct_ids),
            };
          },
        },
      );
      const ids = (res.check?.actual as string[]) ?? s.distinct_ids;
      // Step 2: the timeline itself.
      await runQuery(`${base}_timeline`, `timeline_${win}`, timelineSql(ids, a, b), {
        description: `${win} unsorted timeline, ${s.group}, ${ids.length} distinct_id(s), expected ${s.expected_rows} rows`,
        repeat: i < 3 ? 2 : 1,
        maxRows: 0,
        extendOnTimeout: true,
        // check() sees every returned row; only the stored copy is trimmed.
        check: (rows) => ({
          expected: Math.min(s.expected_rows, 10_000),
          actual: rows.length,
          pass: rows.length === Math.min(s.expected_rows, 10_000),
        }),
      });
    }
  }
}

async function funnel() {
  const raw = gt.funnel.raw_distinct_id;
  const merged = gt.funnel.merged_person;
  await runQuery("F1_raw_ordered_exact", "funnel", funnelSql(false, "count_star"), {
    description: "6-month 3-step ordered funnel, distinct_id actor (no merge), exact",
    repeat: 2,
    extendOnTimeout: true,
    check: checkSteps(raw, true),
  });
  await runQuery("F2_merged_ordered_exact", "funnel", funnelSql(true, "count_star"), {
    description:
      "6-month 3-step ordered funnel with identity-merge LEFT JOIN (standard CTE), exact",
    repeat: 2,
    extendOnTimeout: true,
    check: checkSteps(merged, true),
  });
  await runQuery("F3_merged_ordered_count_distinct", "funnel", funnelSql(true, "count_distinct"), {
    description: "same as F2, final counts as COUNT(DISTINCT actor)",
    extendOnTimeout: true,
    check: checkSteps(merged, true),
  });
  await runQuery("F4_merged_ordered_approx", "funnel", funnelSql(true, "approx"), {
    description: "same as F2, final counts as approx_distinct(actor)",
    extendOnTimeout: true,
    check: checkSteps(merged, false),
  });
  await runQuery("F5_raw_step_users_exact", "funnel", stepUsersSql(false, false), {
    description: "6-month users per step (unordered), COUNT(DISTINCT), no merge",
    extendOnTimeout: true,
  });
  await runQuery("F6_raw_step_users_approx", "funnel", stepUsersSql(false, true), {
    description: "6-month users per step (unordered), approx_distinct, no merge",
  });
  await runQuery("F7_merged_step_users_exact", "funnel", stepUsersSql(true, false), {
    description: "6-month persons per step (unordered), COUNT(DISTINCT), merged",
    extendOnTimeout: true,
  });
  await runQuery("F8_merged_step_users_approx", "funnel", stepUsersSql(true, true), {
    description: "6-month persons per step (unordered), approx_distinct, merged",
  });
  // Cross-check of F5..F8 against each other (no ground truth for the unordered form).
  const get = (id: string) =>
    records
      .find((r) => r.id === id)
      ?.runs.find((x) => x.ok)
      ?.rows?.[0]?.map(Number);
  for (const [exact, approx] of [
    ["F5_raw_step_users_exact", "F6_raw_step_users_approx"],
    ["F7_merged_step_users_exact", "F8_merged_step_users_approx"],
  ]) {
    const e = get(exact);
    const ap = get(approx);
    const rec = records.find((r) => r.id === approx);
    if (rec && e && ap)
      rec.check = {
        expected: e,
        actual: ap,
        pass: ap.every((v, i) => Math.abs(v - e[i]) / e[i] < 0.05),
        note: `vs ${exact}: ${ap.map((v, i) => `${(((v - e[i]) / e[i]) * 100).toFixed(3)}%`).join(", ")}`,
      };
  }
  save();
}

async function funnelSingle() {
  await runQuery("F9_raw_ordered_single_scan", "funnel", funnelSingleScanSql(false), {
    description: "6-month ordered funnel, one scan + per-actor windows, no merge, exact",
    repeat: 2,
    extendOnTimeout: true,
    check: checkSteps(gt.funnel.raw_distinct_id, true),
  });
  await runQuery("F10_merged_ordered_single_scan", "funnel", funnelSingleScanSql(true), {
    description: "6-month ordered funnel, one scan + per-actor windows, identity merge, exact",
    repeat: 2,
    extendOnTimeout: true,
    check: checkSteps(gt.funnel.merged_person, true),
  });
}

async function funnelChain() {
  const x6 = (sql: string) => sql.replace(/hapsu\.events\b(?!_)/g, `${NS}.events_x6`);
  await runQuery("F11_raw_ordered_chain", "funnel", funnelChainSql(false), {
    description:
      "6-month ordered funnel, CTE chain (each CTE used once, no windows/DISTINCT), no merge, exact",
    repeat: 2,
    extendOnTimeout: true,
    check: checkSteps(gt.funnel.raw_distinct_id, true),
  });
  await runQuery("F12_merged_ordered_chain", "funnel", funnelChainSql(true), {
    description: "6-month ordered funnel, CTE chain, identity merge, exact",
    repeat: 2,
    extendOnTimeout: true,
    check: checkSteps(gt.funnel.merged_person, true),
  });
  // 600M variants on events_x6 (scale6.py); a stack without that table records a 404 here.
  await runQuery("Z9_x6_funnel_chain_merged", "scale6", x6(funnelChainSql(true)), {
    bypassGuard: true,
    extendOnTimeout: true,
    repeat: 2,
    description: "600M: ordered funnel, CTE chain, merged",
    check: checkSteps(gt.funnel.merged_person, true),
  });
  await runQuery("Z10_x6_funnel_chain_raw", "scale6", x6(funnelChainSql(false)), {
    bypassGuard: true,
    extendOnTimeout: true,
    description: "600M: ordered funnel, CTE chain, no merge",
    check: checkSteps(gt.funnel.raw_distinct_id, true),
  });
}

async function funnelTwoScan() {
  const x6 = (sql: string) => sql.replace(/hapsu\.events\b(?!_)/g, `${NS}.events_x6`);
  await runQuery("F13_raw_ordered_two_scan", "funnel", funnelTwoScanSql(false), {
    description: "6-month ordered funnel, two scans (step 1 | steps 2+3), no merge, exact",
    repeat: 2,
    extendOnTimeout: true,
    check: checkSteps(gt.funnel.raw_distinct_id, true),
  });
  await runQuery("F14_merged_ordered_two_scan", "funnel", funnelTwoScanSql(true), {
    description: "6-month ordered funnel, two scans, identity merge, exact",
    repeat: 2,
    extendOnTimeout: true,
    check: checkSteps(gt.funnel.merged_person, true),
  });
  await runQuery("Z11_x6_funnel_two_scan_merged", "scale6", x6(funnelTwoScanSql(true)), {
    bypassGuard: true,
    extendOnTimeout: true,
    repeat: 2,
    description: "600M: ordered funnel, two scans, merged",
    check: checkSteps(gt.funnel.merged_person, true),
  });
  await runQuery("Z12_x6_funnel_two_scan_raw", "scale6", x6(funnelTwoScanSql(false)), {
    bypassGuard: true,
    extendOnTimeout: true,
    description: "600M: ordered funnel, two scans, no merge",
    check: checkSteps(gt.funnel.raw_distinct_id, true),
  });
}

async function revenue() {
  const r = gt.revenue;
  const filt = `${ingestAll()} AND ${proj()} AND event_name = 'order_completed'`;
  const cents = "CAST(ROUND(json_get_float(properties, 'revenue') * 100) AS BIGINT)";
  const check2 = (cents_: number, count: number) => (rows: unknown[][]) => ({
    expected: [cents_, count],
    actual: [num(rows[0]?.[0]), num(rows[0]?.[1])],
    pass: num(rows[0]?.[0]) === cents_ && num(rows[0]?.[1]) === count,
  });
  await runQuery(
    "R1_dedup_qualify",
    "revenue",
    `SELECT SUM(${cents}) AS cents, COUNT(*) AS purchases
FROM (SELECT project_id, event_id, received_at, properties FROM ${EV}
      WHERE ${filt}
      QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY received_at) = 1) t`,
    {
      description: "revenue with duplicates collapsed by QUALIFY ROW_NUMBER() (get_schema pattern)",
      repeat: 2,
      extendOnTimeout: true,
      check: check2(r.sum_cents_dedup, r.purchase_distinct_event_ids),
    },
  );
  await runQuery(
    "R2_dedup_group_by",
    "revenue",
    `SELECT SUM(c) AS cents, COUNT(*) AS purchases
FROM (SELECT project_id, event_id, MAX(${cents}) AS c FROM ${EV}
      WHERE ${filt} GROUP BY project_id, event_id) t`,
    {
      description:
        "revenue with duplicates collapsed by GROUP BY event_id (get_schema alternative)",
      repeat: 2,
      extendOnTimeout: true,
      check: check2(r.sum_cents_dedup, r.purchase_distinct_event_ids),
    },
  );
  await runQuery(
    "R3_naive",
    "revenue",
    `SELECT SUM(${cents}) AS cents, COUNT(*) AS purchase_rows FROM ${EV} WHERE ${filt}`,
    {
      description: "revenue without dedup (shows the at-least-once over-count)",
      check: check2(r.sum_cents_naive, r.purchase_rows),
    },
  );
  await runQuery(
    "R4_purchases_count_distinct",
    "revenue",
    `SELECT COUNT(DISTINCT event_id) AS purchases FROM ${EV} WHERE ${filt}`,
    {
      description: "purchases, COUNT(DISTINCT event_id)",
      extendOnTimeout: true,
      check: (rows) => ({
        expected: r.purchase_distinct_event_ids,
        actual: num(rows[0]?.[0]),
        pass: num(rows[0]?.[0]) === r.purchase_distinct_event_ids,
      }),
    },
  );
  await runQuery(
    "R5_purchases_approx",
    "revenue",
    `SELECT approx_distinct(event_id) AS purchases FROM ${EV} WHERE ${filt}`,
    {
      description: "purchases, approx_distinct(event_id)",
      check: (rows) => {
        const e = relErr(num(rows[0]?.[0]), r.purchase_distinct_event_ids);
        return {
          expected: r.purchase_distinct_event_ids,
          actual: num(rows[0]?.[0]),
          pass: e !== null && Math.abs(e) < 0.05,
          note: `relative error ${e === null ? "n/a" : (e * 100).toFixed(3)}%`,
        };
      },
    },
  );
}

async function edges() {
  const ie = gt.identity_edges;
  await runQuery(
    "E1_resolution_counts",
    "edges",
    `WITH ${RESOLVED_CTE}
SELECT (SELECT COUNT(*) FROM first_edge) AS from_ids_with_edges, (SELECT COUNT(*) FROM resolved) AS resolved_from_ids`,
    {
      description: "standard merge CTE over all edges",
      repeat: 2,
      extendOnTimeout: true,
      check: (rows) => ({
        expected: [ie.from_ids_with_edges, ie.resolved_from_ids],
        actual: [num(rows[0]?.[0]), num(rows[0]?.[1])],
        pass:
          num(rows[0]?.[0]) === ie.from_ids_with_edges &&
          num(rows[0]?.[1]) === ie.resolved_from_ids,
      }),
    },
  );
  const shared = gt.hard_cases.shared_devices as any[];
  const sample = [
    ...shared.filter((s) => s.same_received_at_tie).slice(0, 100),
    ...shared.filter((s) => !s.same_received_at_tie).slice(0, 100),
  ];
  const cycles = (gt.hard_cases.cycles as any[]).slice(0, 100);
  const aliases = (gt.hard_cases.alias_edges as any[]).slice(0, 100);
  const ids = [
    ...new Set([
      ...sample.map((s) => s.from_id),
      ...cycles.flatMap((c) => [c.a, c.b]),
      ...aliases.map((a) => a.from_id),
    ]),
  ];
  const expect = new Map<string, string>();
  for (const s of sample) expect.set(s.from_id, s.resolved_to_id);
  for (const c of cycles) {
    expect.set(c.a, c.a_resolves_to);
    expect.set(c.b, c.b_resolves_to);
  }
  for (const a of aliases) expect.set(a.from_id, a.resolved_to_id);
  await runQuery(
    "E2_hard_cases",
    "edges",
    `WITH ${RESOLVED_CTE}
SELECT from_id, to_id FROM resolved WHERE from_id IN (${ids.map((i) => `'${i}'`).join(", ")})`,
    {
      description: `standard merge on hard cases: ${sample.length} shared devices (100 with same-received_at ties), ${cycles.length} cycles, ${aliases.length} alias decoys`,
      maxRows: 10_000,
      check: (rows) => {
        const got = new Map(rows.map((r) => [String(r[0]), String(r[1])]));
        const bad = [...expect.entries()].filter(([f, t]) => (got.get(f) ?? f) !== t);
        return {
          expected: expect.size,
          actual: expect.size - bad.length,
          pass: bad.length === 0,
          note: bad.length
            ? `wrong: ${bad
                .slice(0, 3)
                .map(([f]) => f)
                .join(", ")}`
            : "all resolve as ground truth",
        };
      },
    },
  );
}

async function context() {
  const ctxTruth = existsSync(`${POC}/results/ctx_ground_truth.json`)
    ? JSON.parse(readFileSync(`${POC}/results/ctx_ground_truth.json`, "utf8"))
    : null;
  for (const t of ["events_ctx_after", "events_ctx_before"]) {
    const tbl = `${NS}.${t}`;
    const w = `__ingest_ts >= ${ts("2026-05-01")} AND __ingest_ts < ${ts("2026-06-01")}`;
    await runQuery(
      `X1_${t}_category_filter`,
      "context",
      `SELECT COUNT(*) AS n FROM ${tbl} WHERE ${w} AND event_name = 'product_viewed' AND json_get_str(properties, 'category') = 'electronics'`,
      {
        description: `${t}: properties filter (one month, 10M rows)`,
        bypassGuard: true,
        repeat: 2,
        ...(ctxTruth
          ? {
              check: (rows: unknown[][]) => ({
                expected: ctxTruth.electronics_views,
                actual: num(rows[0]?.[0]),
                pass: num(rows[0]?.[0]) === ctxTruth.electronics_views,
              }),
            }
          : {}),
      },
    );
    await runQuery(
      `X2_${t}_properties_scan`,
      "context",
      `SELECT SUM(length(properties)) AS chars FROM ${tbl} WHERE ${w}`,
      {
        description: `${t}: read the whole properties column (one month)`,
        bypassGuard: true,
      },
    );
    await runQuery(
      `X3_${t}_device_from_context`,
      "context",
      `SELECT json_get_str(context, 'device', 'model') AS model, COUNT(DISTINCT distinct_id) AS users FROM ${tbl} WHERE ${w} AND source_protocol = 'posthog' GROUP BY 1 ORDER BY 2 DESC LIMIT 5`,
      {
        description: `${t}: device breakdown from context (the product path for device keys)`,
        bypassGuard: true,
      },
    );
  }
}

async function concurrency() {
  const t7 = (lt.timelines["7d"] as any[]).slice(0, 3);
  const [a, b] = lt.windows["7d"];
  const run = async (label: string, jobs: [string, string][]) => {
    const t0 = Date.now();
    const recs = await Promise.all(
      jobs.map(([id, sql]) =>
        runQuery(`${label}_${id}`, label, sql, {
          description: `concurrent (${jobs.length}) ${id}`,
        }),
      ),
    );
    const wall = Date.now() - t0;
    records.push({
      id: `${label}_wall`,
      group: label,
      description: `wall time of ${jobs.length} concurrent queries`,
      sql: "",
      guard: { ok: true, errors: [], warnings: [], bypassed: false },
      runs: [
        {
          label: "wall",
          phase: "query",
          status: null,
          ok: recs.every((r) => r.runs.every((x) => x.ok)),
          elapsed_ms: wall,
        },
      ],
      started_at: new Date(t0).toISOString(),
    });
    console.log(`[${label}] wall ${(wall / 1000).toFixed(1)}s`);
    save();
  };
  const revenueSql = `SELECT SUM(CAST(ROUND(json_get_float(properties, 'revenue') * 100) AS BIGINT)) AS cents, COUNT(*) AS purchases
FROM (SELECT project_id, event_id, received_at, properties FROM ${EV}
      WHERE ${ingestAll()} AND ${proj()} AND event_name = 'order_completed'
      QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY received_at) = 1) t`;
  await run("Q3", [
    ["funnel_raw", funnelSql(false, "count_star")],
    ["funnel_merged", funnelSql(true, "count_star")],
    ["revenue", revenueSql],
  ]);
  await run("Q5", [
    ["funnel_merged", funnelSql(true, "count_star")],
    ["revenue", revenueSql],
    ...t7.map((s, i): [string, string] => [`timeline7d_${i}`, timelineSql(s.distinct_ids, a, b)]),
  ]);
}

async function split() {
  // Month-sized __ingest_ts ranges run sequentially; per-step counts summed client-side (the
  // only merge possible within run_sql's 10,000-row cap). Shows the over/under-count.
  const months: [string, string][] = [];
  for (let m = 5; m <= 10; m++)
    months.push([
      `2026-${String(m).padStart(2, "0")}-01`,
      m === 10 ? END : `2026-${String(m + 1).padStart(2, "0")}-01`,
    ]);
  for (const merged of [false, true]) {
    const tag = merged ? "merged" : "raw";
    const t0 = Date.now();
    const sums = [0, 0, 0];
    let bytes = 0;
    let ok = true;
    for (const [a, b] of months) {
      const rec = await runQuery(
        `S_${tag}_${a.slice(0, 7)}`,
        `split_${tag}`,
        funnelSql(merged, "count_star", `e.__ingest_ts >= ${ts(a)} AND e.__ingest_ts < ${ts(b)}`),
        {
          description: `funnel (${tag}) over __ingest_ts month ${a.slice(0, 7)}`,
          extendOnTimeout: true,
        },
      );
      const run = rec.runs.find((x) => x.ok);
      if (!run) ok = false;
      run?.rows?.[0]?.forEach((v, i) => {
        sums[i] += Number(v);
      });
      bytes += run?.bytes_scanned ?? 0;
    }
    const exp = merged ? gt.funnel.merged_person : gt.funnel.raw_distinct_id;
    records.push({
      id: `S_${tag}_total`,
      group: `split_${tag}`,
      description: `month-split funnel (${tag}): sequential total, naive client-side sum`,
      sql: "",
      guard: { ok: true, errors: [], warnings: [], bypassed: false },
      runs: [
        {
          label: "total",
          phase: "query",
          status: null,
          ok,
          elapsed_ms: Date.now() - t0,
          bytes_scanned: bytes,
        },
      ],
      check: {
        expected: exp,
        actual: { step1: sums[0], step2: sums[1], step3: sums[2] },
        pass: sums[0] === exp.step1 && sums[1] === exp.step2 && sums[2] === exp.step3,
        note: `relative error ${[sums[0] / exp.step1 - 1, sums[1] / exp.step2 - 1, sums[2] / exp.step3 - 1].map((e) => `${(e * 100).toFixed(2)}%`).join(", ")}`,
      },
      started_at: new Date(t0).toISOString(),
    });
    console.log(
      `[S_${tag}_total] ${((Date.now() - t0) / 1000).toFixed(1)}s ${fmtB(bytes)} sums=${sums} exp=${JSON.stringify(exp)}`,
    );
    save();
  }
}

/**
 * The 600M-row target, measured directly on hapsu.events_x6 (scale6.py: every events data file
 * referenced six times). Distinct users, persons and event_ids equal those of events, so the
 * funnel and revenue ground truth hold; row counts are 6x. The product guard knows only
 * `events`, so these run with the guard bypassed but are otherwise the same SQL.
 */
async function scale6() {
  const x6 = (sql: string) => sql.replace(/hapsu\.events\b(?!_)/g, `${NS}.events_x6`);
  const o = { bypassGuard: true, extendOnTimeout: true };
  await runQuery(
    "Z0_x6_rows",
    "scale6",
    x6(`SELECT COUNT(*) AS n FROM ${EV} WHERE ${ingestAll()} AND ${proj()}`),
    {
      ...o,
      description: "600M: row count",
      check: (rows) => ({
        expected: gt.events.total_rows * 6,
        actual: num(rows[0]?.[0]),
        pass: num(rows[0]?.[0]) === gt.events.total_rows * 6,
      }),
    },
  );
  await runQuery("Z1_x6_funnel_cte_merged", "scale6", x6(funnelSql(true, "count_star")), {
    ...o,
    description: "600M: ordered funnel, CTE form (get_schema/README shape), merged",
    check: checkSteps(gt.funnel.merged_person, true),
  });
  await runQuery("Z2_x6_funnel_single_scan_merged", "scale6", x6(funnelSingleScanSql(true)), {
    ...o,
    repeat: 2,
    description: "600M: ordered funnel, single scan, merged",
    check: checkSteps(gt.funnel.merged_person, true),
  });
  await runQuery("Z3_x6_funnel_single_scan_raw", "scale6", x6(funnelSingleScanSql(false)), {
    ...o,
    description: "600M: ordered funnel, single scan, no merge",
    check: checkSteps(gt.funnel.raw_distinct_id, true),
  });
  const r = gt.revenue;
  const filt = `${ingestAll()} AND ${proj()} AND event_name = 'order_completed'`;
  const cents = "CAST(ROUND(json_get_float(properties, 'revenue') * 100) AS BIGINT)";
  await runQuery(
    "Z4_x6_revenue_qualify",
    "scale6",
    x6(`SELECT SUM(${cents}) AS cents, COUNT(*) AS purchases
FROM (SELECT project_id, event_id, received_at, properties FROM ${EV}
      WHERE ${filt}
      QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY received_at) = 1) t`),
    {
      ...o,
      description: "600M: revenue, QUALIFY dedup (6 copies per event_id here)",
      check: (rows) => ({
        expected: [r.sum_cents_dedup, r.purchase_distinct_event_ids],
        actual: [num(rows[0]?.[0]), num(rows[0]?.[1])],
        pass:
          num(rows[0]?.[0]) === r.sum_cents_dedup &&
          num(rows[0]?.[1]) === r.purchase_distinct_event_ids,
      }),
    },
  );
  await runQuery(
    "Z5_x6_revenue_group_by",
    "scale6",
    x6(`SELECT SUM(c) AS cents, COUNT(*) AS purchases
FROM (SELECT project_id, event_id, MAX(${cents}) AS c FROM ${EV} WHERE ${filt} GROUP BY project_id, event_id) t`),
    {
      ...o,
      description: "600M: revenue, GROUP BY event_id dedup",
      check: (rows) => ({
        expected: [r.sum_cents_dedup, r.purchase_distinct_event_ids],
        actual: [num(rows[0]?.[0]), num(rows[0]?.[1])],
        pass:
          num(rows[0]?.[0]) === r.sum_cents_dedup &&
          num(rows[0]?.[1]) === r.purchase_distinct_event_ids,
      }),
    },
  );
  await runQuery(
    "Z6_x6_events_exact",
    "scale6",
    x6(`SELECT COUNT(DISTINCT event_id) AS events FROM ${EV} WHERE ${ingestAll()} AND ${proj()}`),
    {
      ...o,
      description: "600M: COUNT(DISTINCT event_id) (cardinality of 100M)",
      check: (rows) => ({
        expected: gt.events.distinct_event_ids,
        actual: num(rows[0]?.[0]),
        pass: num(rows[0]?.[0]) === gt.events.distinct_event_ids,
      }),
    },
  );
  await runQuery(
    "Z7_x6_events_approx",
    "scale6",
    x6(`SELECT approx_distinct(event_id) AS events FROM ${EV} WHERE ${ingestAll()} AND ${proj()}`),
    {
      ...o,
      description: "600M: approx_distinct(event_id)",
    },
  );
  await runQuery(
    "Z8_x6_users_exact",
    "scale6",
    x6(`SELECT COUNT(DISTINCT distinct_id) AS users FROM ${EV} WHERE ${ingestAll()} AND ${proj()}`),
    {
      ...o,
      description: "600M: COUNT(DISTINCT distinct_id)",
      check: (rows) => ({
        expected: gt.events.distinct_distinct_ids,
        actual: num(rows[0]?.[0]),
        pass: num(rows[0]?.[0]) === gt.events.distinct_distinct_ids,
      }),
    },
  );
  for (const [win, n] of [
    ["7d", 6],
    ["30d", 6],
  ] as const) {
    const [a, b] = lt.windows[win];
    for (const [i, s] of (lt.timelines[win] as any[]).slice(0, n).entries()) {
      await runQuery(
        `Z_x6_T_${win}_${i}_${s.group}`,
        `scale6_timeline_${win}`,
        x6(timelineSql(s.distinct_ids, a, b)),
        {
          ...o,
          description: `600M: ${win} timeline, ${s.group}`,
          check: (rows) => ({
            expected: Math.min(s.expected_rows * 6, 10_000),
            actual: rows.length,
            pass: rows.length === Math.min(s.expected_rows * 6, 10_000),
          }),
        },
      );
    }
  }
}

// ---------------------------------------------------------------------------------------------

const groups: [string, () => Promise<void>][] = [
  ["verify", verify],
  ["edges", edges],
  ["json", json],
  ["counts", counts],
  ["revenue", revenue],
  ["funnel", funnel],
  ["funnel_single", funnelSingle],
  ["funnel_chain", funnelChain],
  ["funnel_two_scan", funnelTwoScan],
  ["timeline", timelines],
  ["context", context],
  ["concurrency", concurrency],
  ["split", split],
  ["scale6", scale6],
];
for (const [name, fn] of groups) {
  if (!want(name)) continue;
  if (stopped) break;
  console.log(`== ${name}`);
  await fn();
}
save();
console.log(
  `done: ${records.length} records, ${fmtB(totalBytes)} scanned, wrote ${DRY ? "(dry run)" : outPath}`,
);
