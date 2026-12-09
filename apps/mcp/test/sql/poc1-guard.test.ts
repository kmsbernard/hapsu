// spec: 6.7.requirements
/**
 * The scan guard against PoC 1's own measurements (poc/1/golden/guard-cases.json, rebuilt by
 * poc/1/golden/record-guard-cases.ts). Each case carries the SQL PoC 1 ran, a fresh EXPLAIN of
 * it on the real engine (estimate and scan nodes; only for queries the static guard accepts) and
 * what PoC 1 measured when it ran it. The table below is the intended decision for every case.
 */

import { describe, expect, it } from "vitest";
import cases from "../../../../poc/1/golden/guard-cases.json";
import type { QueryEngine } from "../../src/sql/engine.ts";
import { DEFAULT_MAX_SCAN_BYTES, runGuardedQuery } from "../../src/sql/guarded.ts";

type Outcome =
  | "runs"
  | "budget_rejected" // passes the guard; the engine's own 422 / 40015 refuses it
  | "refused_scalar_subquery"
  | "refused_scan_limit";

const SCALAR: Outcome = "refused_scalar_subquery";

/**
 * Intended decision per PoC 1 query at the default ceiling (200 GB of files). Refused: every
 * query that hid scans in scalar subqueries (their EXPLAIN said 0 B; Z1 then read 142.5 GB), and
 * anything at the 600M target scale whose worst case passes $0.50 (three or more full-range
 * scans: the CTE chain, at about $0.15 real, and the three-reference CTE funnel). Everything the
 * brief needs runs, including the two-scan six-month funnel at 600M ($0.12 real).
 */
const EXPECTED: Record<string, Outcome> = {
  V1_rows_per_day: "runs",
  V2_prune_one_day: "runs",
  V3_prune_whole_table: "runs",
  V4_prune_one_day_column: "runs",
  V5_whole_table_column: "runs",
  V6_edges_by_type: "runs",
  E1_resolution_counts: SCALAR,
  E2_hard_cases: "runs",
  J1_properties_getters_6m: "runs",
  J2_context_nested_1m: "runs",
  C1_total_distinct_exact: "runs",
  C2_total_distinct_approx: "runs",
  C3_month_distinct_exact: "runs",
  C4_month_distinct_approx: "runs",
  C5_users_exact: "runs",
  C6_users_approx: "runs",
  C7_persons_merged_exact: "budget_rejected",
  C8_persons_merged_approx: "runs",
  R1_dedup_qualify: "runs",
  R2_dedup_group_by: "runs",
  R3_naive: "runs",
  R4_purchases_count_distinct: "runs",
  R5_purchases_approx: "runs",
  F1_raw_ordered_exact: SCALAR,
  F2_merged_ordered_exact: SCALAR,
  F3_merged_ordered_count_distinct: SCALAR,
  F4_merged_ordered_approx: SCALAR,
  F5_raw_step_users_exact: "budget_rejected",
  F6_raw_step_users_approx: "runs",
  F7_merged_step_users_exact: "budget_rejected",
  F8_merged_step_users_approx: "runs",
  T_7d_00_heavy_resolve: "runs",
  T_7d_00_heavy_timeline: "runs",
  T_7d_26_random_unlinked_resolve: "runs",
  T_30d_00_heavy_timeline: "runs",
  "S_raw_2026-05": SCALAR,
  "S_raw_2026-06": SCALAR,
  "S_raw_2026-07": SCALAR,
  "S_raw_2026-08": SCALAR,
  "S_raw_2026-09": SCALAR,
  "S_raw_2026-10": SCALAR,
  "S_merged_2026-05": SCALAR,
  "S_merged_2026-06": SCALAR,
  "S_merged_2026-07": SCALAR,
  "S_merged_2026-08": SCALAR,
  "S_merged_2026-09": SCALAR,
  "S_merged_2026-10": SCALAR,
  F11_raw_ordered_chain: "runs",
  F12_merged_ordered_chain: "runs",
  Z9_x6_funnel_chain_merged: "refused_scan_limit",
  Z10_x6_funnel_chain_raw: "refused_scan_limit",
  F13_raw_ordered_two_scan: "runs",
  F14_merged_ordered_two_scan: "runs",
  Z11_x6_funnel_two_scan_merged: "runs",
  Z12_x6_funnel_two_scan_raw: "runs",
  F9_raw_ordered_single_scan: "budget_rejected",
  F10_merged_ordered_single_scan: "budget_rejected",
  Z0_x6_rows: "runs",
  Z1_x6_funnel_cte_merged: SCALAR,
  Z2_x6_funnel_single_scan_merged: "budget_rejected",
  Z3_x6_funnel_single_scan_raw: "budget_rejected",
  Z4_x6_revenue_qualify: "runs",
  Z5_x6_revenue_group_by: "runs",
  Z6_x6_events_exact: "runs",
  Z7_x6_events_approx: "runs",
  Z8_x6_users_exact: "runs",
  Z_x6_T_7d_0_heavy: "runs",
  Z_x6_T_30d_0_heavy: "runs",
  F2x_merged_cte_cross_join: "runs",
  Z1x_x6_merged_cte_cross_join: "refused_scan_limit",
};

type Case = (typeof cases.cases)[number];

/** Replays one case: the recorded EXPLAIN, then PoC 1's measured outcome. */
function engineFor(c: Case): QueryEngine {
  return {
    async explain() {
      if (!c.explain)
        throw new Error(`${c.id}: the guard accepted a query that has no recorded plan`);
      return {
        ok: true,
        value: {
          estimatedBytes: c.explain.estimated_bytes,
          scans: c.explain.scans,
          plan: null,
          elapsedMs: 0,
        },
      };
    },
    async query() {
      if (c.poc1.status === 422) {
        return {
          ok: false,
          error: {
            kind: "budget_rejected",
            message: "scan budget exceeded",
            status: 422,
            code: c.poc1.engine_code ?? 40015,
            retryable: false,
          },
        };
      }
      return {
        ok: true,
        value: {
          columns: [],
          rows: [],
          metrics: {
            bytesScanned: c.poc1.bytes_scanned,
            filesScanned: null,
            storageRequests: null,
            cacheHits: null,
          },
          elapsedMs: 0,
        },
      };
    },
  };
}

async function decide(c: Case): Promise<Outcome | string> {
  const res = await runGuardedQuery(engineFor(c), c.sql, {
    maxScanBytes: DEFAULT_MAX_SCAN_BYTES,
    defaultLimit: 10_000,
    maxLimit: 10_000,
  });
  if (res.ok) return "runs";
  const e = res.error;
  if (e.kind === "guard_rejected")
    return e.errors.some((x) => x.code === "table_scalar_subquery") ? SCALAR : `guard:${e.message}`;
  if (e.kind === "scan_limit_exceeded") return "refused_scan_limit";
  if (e.kind === "budget_rejected") return "budget_rejected";
  return e.kind;
}

describe("scan guard on PoC 1's queries", () => {
  it("covers every case in the dataset, and the dataset covers every row of the table", () => {
    expect(cases.cases.map((c) => c.id).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(cases.cases.map((c) => [c.id, c] as const))("%s", async (id, c) => {
    expect(await decide(c)).toBe(EXPECTED[id]);
  });

  it("closes the bypass: every query PoC 1 saw estimate 0 B while reading data is refused before EXPLAIN", () => {
    const hidden = cases.cases.filter(
      (c) => c.poc1.explain_estimated_bytes === 0 && (c.poc1.bytes_scanned ?? 0) > 0,
    );
    expect(hidden.map((c) => c.id)).toContain("Z1_x6_funnel_cte_merged");
    for (const c of hidden) {
      expect(c.guard.errors, c.id).toContain("table_scalar_subquery");
      expect(c.explain, c.id).toBeNull(); // never sent: Basin would run it while planning
    }
  });

  it("counts table scans exactly as the real plans do, for every accepted query", () => {
    for (const c of cases.cases) {
      if (c.explain) expect(c.explain.scans, c.id).toBe(c.guard.table_scans);
    }
  });

  it("treats the estimate as an upper bound: no query PoC 1 ran read more than its estimate", () => {
    for (const c of cases.cases) {
      if (c.explain?.estimated_bytes && c.poc1.bytes_scanned !== null) {
        expect(c.poc1.bytes_scanned, c.id).toBeLessThanOrEqual(c.explain.estimated_bytes);
      }
    }
  });

  it("reproduces PoC 1's EXPLAIN estimates on a fresh run", () => {
    for (const c of cases.cases) {
      if (c.explain && c.poc1.explain_estimated_bytes !== null) {
        expect(c.explain.estimated_bytes, c.id).toBe(c.poc1.explain_estimated_bytes);
      }
    }
  });

  it("refuses what PoC 1 measured above the brief's $0.15 per six-month funnel at 600M", () => {
    // Z1 read 142.5 GB ($0.36); the chain form (Z9/Z10) was skipped at 271 GB estimated and
    // extrapolates to about $0.15. The two-scan form (Z11, $0.12) must run.
    for (const id of [
      "Z1_x6_funnel_cte_merged",
      "Z9_x6_funnel_chain_merged",
      "Z10_x6_funnel_chain_raw",
    ])
      expect(EXPECTED[id]).not.toBe("runs");
    expect(EXPECTED.Z11_x6_funnel_two_scan_merged).toBe("runs");
  });
});
