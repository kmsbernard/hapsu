// biome-ignore-all lint/suspicious/noExplicitAny: reads PoC 1's untyped measurement records
/**
 * Builds poc/1/golden/guard-cases.json: PoC 1's measured queries as a dataset for the scan
 * guard (apps/mcp/test/sql/poc1-guard.test.ts).
 *
 *   HAPSU_ENV_FILE=/path/to/.env node --experimental-transform-types --no-warnings \
 *     poc/1/golden/record-guard-cases.ts && pnpm format
 *
 * For every distinct PoC 1 query: the product's static guard decision, then, only when the
 * guard accepts it, a fresh EXPLAIN on the real engine (EXPLAIN is not billed and, for queries
 * the guard accepts, executes nothing; a refused scalar subquery is never sent, because Basin
 * would run it while planning). The 600M-row queries ran on hapsu.events_x6, which the product
 * guard does not know; the guard sees them with events_x6 renamed to events, and EXPLAIN runs
 * the original. Measured outcomes (status, engine code, bytes_scanned) come from PoC 1's records.
 * Also adds the three-reference funnel rewritten without scalar subqueries (CROSS JOIN form),
 * which PoC 1 did not run, so its estimate is known at both scales.
 */

import { writeFileSync } from "node:fs";
import { guardSql } from "../../../apps/mcp/src/sql/guard.ts";
import { basinClient, GOLDEN, RESULTS, readJson } from "./lib.ts";

const FILES = [
  "measurements.json",
  "measurements-funnel_chain.json",
  "measurements-funnel_two_scan.json",
  "measurements-funnel_single_scale6.json",
];

/** Timeline queries repeat one shape 120 times; keep a few. */
const KEEP_TIMELINES = new Set([
  "T_7d_00_heavy_resolve",
  "T_7d_00_heavy_timeline",
  "T_7d_26_random_unlinked_resolve",
  "T_30d_00_heavy_timeline",
  "Z_x6_T_7d_0_heavy",
  "Z_x6_T_30d_0_heavy",
]);

interface Source {
  id: string;
  sql: string;
  explain_estimated_bytes: number | null;
  status: number | null;
  engine_code: number | string | null;
  bytes_scanned: number | null;
  skipped: string | null;
}

const sources: Source[] = [];
const seen = new Set<string>();
for (const f of FILES) {
  for (const r of readJson<any>(`${RESULTS}/${f}`).records) {
    if (!r.sql || seen.has(r.id)) continue;
    if (r.id.startsWith("X")) continue; // comparison tables outside the product schema
    if (r.id.startsWith("Q")) continue; // concurrency: same SQL as F2/R1/T
    if ((r.id.startsWith("T_") || r.id.startsWith("Z_x6_T")) && !KEEP_TIMELINES.has(r.id)) continue;
    seen.add(r.id);
    const run = r.runs.find((x: any) => x.phase === "query") ?? null;
    sources.push({
      id: r.id,
      sql: r.sql,
      explain_estimated_bytes: r.explain?.estimated_bytes ?? null,
      status: run?.status ?? null,
      engine_code: run?.error_code ?? null,
      bytes_scanned: run?.bytes_scanned ?? null,
      skipped: r.skipped ?? null,
    });
  }
}

// The README funnel without scalar subqueries: what an agent gets told to write instead.
const crossJoin = (sql: string) =>
  sql.replace(
    "SELECT (SELECT COUNT(*) FROM s1) AS step1, (SELECT COUNT(*) FROM s2) AS step2, (SELECT COUNT(*) FROM s3) AS step3",
    "SELECT c1.n AS step1, c2.n AS step2, c3.n AS step3\n" +
      "FROM (SELECT COUNT(*) AS n FROM s1) c1\n" +
      "CROSS JOIN (SELECT COUNT(*) AS n FROM s2) c2\n" +
      "CROSS JOIN (SELECT COUNT(*) AS n FROM s3) c3",
  );
const f2 = sources.find((s) => s.id === "F2_merged_ordered_exact");
if (!f2) throw new Error("F2 missing from PoC 1 records");
for (const [id, sql] of [
  ["F2x_merged_cte_cross_join", crossJoin(f2.sql)],
  [
    "Z1x_x6_merged_cte_cross_join",
    crossJoin(f2.sql).replace(/hapsu\.events\b(?!_)/g, "hapsu.events_x6"),
  ],
] as const) {
  if (sql === f2.sql) throw new Error("cross-join rewrite did not apply");
  sources.push({
    id,
    sql,
    explain_estimated_bytes: null,
    status: null,
    engine_code: null,
    bytes_scanned: null,
    skipped: "not run in PoC 1",
  });
}

const client = basinClient();
const cases = [];
for (const s of sources) {
  const staticSql = s.sql.replace(/hapsu\.events_x6\b/g, "hapsu.events");
  const g = guardSql(staticSql, { defaultLimit: 10_000, maxLimit: 10_000 });
  let explain: { estimated_bytes: number | null; scans: number | null } | null = null;
  if (g.ok) {
    // The recorded SQL already carries the guard's LIMIT, so it is what the product would send.
    const res = await client.explain(s.sql);
    if (!res.ok) throw new Error(`${s.id}: EXPLAIN failed: ${res.error.message}`);
    explain = { estimated_bytes: res.value.estimatedBytes, scans: res.value.scans };
  }
  cases.push({
    id: s.id,
    scale: s.sql.includes("events_x6") ? "600M" : "100M",
    sql: staticSql,
    guard: { ok: g.ok, errors: g.errors.map((e) => e.code), table_scans: g.tableScans },
    explain,
    poc1: {
      explain_estimated_bytes: s.explain_estimated_bytes,
      status: s.status,
      engine_code: s.engine_code,
      bytes_scanned: s.bytes_scanned,
      skipped: s.skipped,
    },
  });
  console.log(
    `${s.id} guard=${g.ok ? "ok" : g.errors.map((e) => e.code).join(",")} scans=${g.tableScans} ` +
      `est=${explain?.estimated_bytes ?? "-"} plan_scans=${explain?.scans ?? "-"}`,
  );
}

writeFileSync(
  `${GOLDEN}/guard-cases.json`,
  `${JSON.stringify(
    {
      recorded_at: new Date().toISOString(),
      note: "PoC 1 queries with the M6 static guard decision and a fresh EXPLAIN (estimate, scan nodes). poc1.* are PoC 1's own measurements. Rebuild with record-guard-cases.ts.",
      cases,
    },
    null,
    1,
  )}\n`,
);
console.log(`wrote ${cases.length} cases`);
