/**
 * The two layers that keep EXPLAIN honest, on plans recorded from the real engine
 * (test/fixtures/basin-responses.json, one-day probes on the PoC 1 stack):
 *  1. the static guard refuses table-reading scalar subqueries, which Basin runs while planning
 *     and folds into literals (A, B, E, H, J below: their scans are missing from the plan);
 *  2. runGuardedQuery refuses a plan that accounts for fewer scans than the guard counted.
 */

import { describe, expect, it } from "vitest";
import { BasinSqlClient } from "../../src/sql/basin.ts";
import { guardSql } from "../../src/sql/guard.ts";
import { runGuardedQuery } from "../../src/sql/guarded.ts";
import recorded from "../fixtures/basin-responses.json";

type Probe = keyof typeof recorded.plans;

/** A Basin client whose EXPLAIN answers with the recorded plan of `explainAs`. */
function clientAnswering(explainAs: Probe) {
  const queried: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(init.body as string) as { query: string };
    if (query.startsWith("EXPLAIN ")) return Response.json(recorded.plans[explainAs].body);
    queried.push(query);
    return Response.json({ result: { rows: [], metrics: { bytes_scanned: 1 } }, success: true });
  }) as unknown as typeof fetch;
  return {
    client: new BasinSqlClient({ accountId: "acc", bucket: "b", token: "t", fetch: fetchImpl }),
    queried,
  };
}

const run = (probe: Probe, explainAs: Probe = probe) => {
  const { client, queried } = clientAnswering(explainAs);
  return runGuardedQuery(client, recorded.plans[probe].sql, { maxScanBytes: 200e9 }).then(
    (res) => ({ res, queried }),
  );
};

describe("scalar subqueries over tables (folded while planning)", () => {
  it.each([
    ["A_select_scalar", "in the SELECT list"],
    ["B_where_scalar", "in WHERE"],
    ["E_having_scalar", "in HAVING"],
    ["H_scalar_in_derived", "in a derived table's SELECT list"],
    ["J_mixed", "next to a normal scan"],
    ["F_correlated_scalar", "correlated (planned as a join, refused for simplicity)"],
    ["F1_raw_ordered_exact", "PoC 1 F1: through CTEs"],
  ] as const)("refuses %s (%s) before EXPLAIN", async (probe, _where) => {
    const g = guardSql(recorded.plans[probe].sql);
    expect(g.ok).toBe(false);
    expect(g.errors.map((e) => e.code)).toContain("table_scalar_subquery");
    expect(g.errors[0]?.message).toContain("CROSS JOIN");
  });

  it("allows scalar subqueries that read no table", () => {
    const sql =
      "SELECT (SELECT 1) AS one, COUNT(*) AS n FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'";
    expect(guardSql(sql)).toMatchObject({ ok: true, tableScans: 1 });
  });

  it("the recorded plans show the folding: A is a literal, J lost one of its two scans", async () => {
    const { client } = clientAnswering("A_select_scalar");
    const a = await client.explain("x");
    expect(a.ok && a.value.estimatedBytes).toBe(0);
    expect(JSON.stringify(a.ok && a.value.plan)).toContain("640048 as n");
    const j = await clientAnswering("J_mixed").client.explain("x");
    expect(j.ok && j.value).toMatchObject({ estimatedBytes: 94859652, scans: 1 });
  });
});

describe("plan accounting", () => {
  it.each([
    ["C_cross_join", 2],
    ["D_in_subquery", 2],
    ["G_exists", 2],
    ["I_empty", 1],
    ["K_empty_group", 1],
    ["L_status_noproject", 2],
    ["M_empty_max", 1],
  ] as const)("runs %s: the plan accounts for its %i scan(s)", async (probe, scans) => {
    expect(guardSql(recorded.plans[probe].sql).tableScans).toBe(scans);
    const { res, queried } = await run(probe);
    expect(res.ok).toBe(true);
    expect(queried).toHaveLength(1);
  });

  it("refuses a plan with fewer scans than the query implies, and does not run it", async () => {
    // C reads events twice; answering with J's plan (one scan, the other folded) is what an
    // engine that hides a scan looks like.
    const { res, queried } = await run("C_cross_join", "J_mixed");
    expect(res).toMatchObject({
      ok: false,
      error: { kind: "scan_estimate_unavailable", expectedScans: 2, planScans: 1 },
    });
    expect(queried).toEqual([]);
  });
});

describe("table scan count (CTEs inlined at every reference)", () => {
  const D = "__ingest_ts >= TIMESTAMP '2026-10-15 00:00:00'";
  it.each([
    ["one scan", `SELECT COUNT(*) FROM hapsu.events WHERE ${D}`, 1],
    ["unreferenced CTE", `WITH a AS (SELECT 1 AS x FROM hapsu.events WHERE ${D}) SELECT 1`, 0],
    [
      "CTE referenced three times",
      `WITH a AS (SELECT distinct_id FROM hapsu.events WHERE ${D}) SELECT * FROM a x JOIN a y ON x.distinct_id = y.distinct_id UNION ALL SELECT distinct_id, distinct_id FROM a`,
      3,
    ],
    [
      "CTE over CTE",
      `WITH a AS (SELECT distinct_id FROM hapsu.events WHERE ${D}), b AS (SELECT * FROM a x JOIN a y ON x.distinct_id = y.distinct_id) SELECT * FROM b p JOIN b q ON p.distinct_id = q.distinct_id`,
      4,
    ],
    [
      "IN and EXISTS subqueries",
      `SELECT 1 FROM hapsu.events e WHERE e.${D} AND e.distinct_id IN (SELECT from_id FROM hapsu.identity_edges) AND EXISTS (SELECT 1 FROM hapsu.identity_edges x WHERE x.to_id = e.distinct_id)`,
      3,
    ],
  ] as const)("%s", (_name, sql, scans) => {
    expect(guardSql(sql)).toMatchObject({ ok: true, tableScans: scans });
  });
});
