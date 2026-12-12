import { describe, expect, it } from "vitest";
import { guardSql } from "../../src/sql/guard.ts";
import { funnelSql } from "../../src/tools/funnel.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { context, expectSuccess, fakeEngine, rowsResult } from "./helpers.ts";

const registry = createToolRegistry();

describe("funnel SQL & execution", () => {
  it("generates PoC 1 verified 2-scan SQL for 2-step and 3-step funnels (merged & raw)", () => {
    const ctx = context(fakeEngine());

    const sql3Merged = funnelSql(ctx, {
      steps: [
        { event_name: "product_viewed" },
        { event_name: "product_added" },
        { event_name: "order_completed" },
      ],
      days: 30,
      conversion_window_hours: 48,
      merge_identity: true,
    });
    expect(guardSql(sql3Merged).ok).toBe(true);
    expect(sql3Merged).toContain("WITH first_edge AS");
    expect(sql3Merged).toContain("INTERVAL '48 hours'");
    expect(sql3Merged).toContain("SUM(CASE WHEN last3 >= t2 THEN 1 ELSE 0 END) AS step3");
    expect(sql3Merged).not.toContain("COUNT(DISTINCT");
    expect(
      sql3Merged.match(/AND e\.distinct_id_kind IN \('user', 'anonymous', 'unknown'\)/g),
    ).toHaveLength(2);
    expect(sql3Merged).not.toContain("event_kind <> 'group'");

    const sql2Raw = funnelSql(ctx, {
      steps: [{ event_name: "signup" }, { event_name: "purchase" }],
      days: 7,
      merge_identity: false,
    });
    expect(guardSql(sql2Raw).ok).toBe(true);
    expect(sql2Raw).not.toContain("first_edge");
    expect(sql2Raw).not.toContain("last3");
    expect(
      sql2Raw.match(/AND e\.distinct_id_kind IN \('user', 'anonymous', 'unknown'\)/g),
    ).toHaveLength(2);
    expect(sql2Raw).not.toContain("event_kind <> 'group'");
  });

  it("computes exact conversion rates, drop-offs, and ui_meta for 3 steps", async () => {
    const engine = fakeEngine({
      query: () => rowsResult(["step1", "step2", "step3"], [[1000, 400, 100]]),
    });

    const res = expectSuccess(
      await registry.call(
        "funnel",
        {
          steps: [
            { event_name: "app_open", label: "Opened App" },
            { event_name: "signup", label: "Signed Up" },
            { event_name: "purchase", label: "Purchased" },
          ],
          days: 30,
        },
        context(engine),
        { includeUiMeta: true },
      ),
    );

    expect(res.data).toMatchObject({
      overall_conversion_pct: 10,
      merge_identity: true,
    });
    const steps = (res.data as { steps: Record<string, unknown>[] }).steps;
    expect(steps).toEqual([
      {
        step: 1,
        label: "Opened App",
        event_name: "app_open",
        users: 1000,
        conversion_from_start_pct: 100,
        conversion_from_prev_pct: 100,
        drop_off_users: 0,
        drop_off_pct: 0,
      },
      {
        step: 2,
        label: "Signed Up",
        event_name: "signup",
        users: 400,
        conversion_from_start_pct: 40,
        conversion_from_prev_pct: 40,
        drop_off_users: 600,
        drop_off_pct: 60,
      },
      {
        step: 3,
        label: "Purchased",
        event_name: "purchase",
        users: 100,
        conversion_from_start_pct: 10,
        conversion_from_prev_pct: 25,
        drop_off_users: 300,
        drop_off_pct: 75,
      },
    ]);
    expect(res.ui_meta).toMatchObject({
      v: 1,
      view: "funnel",
      overall_conversion_pct: 10,
    });
  });

  it("handles zero step-1 users without NaN and rejects repeated steps before querying", async () => {
    const engine = fakeEngine({
      query: () => rowsResult(["step1", "step2"], [[0, 0]]),
    });
    const zeroRes = expectSuccess(
      await registry.call(
        "funnel",
        { steps: [{ event_name: "a" }, { event_name: "b" }], conversion_window_hours: 24 },
        context(engine),
      ),
    );
    expect(zeroRes.data).toMatchObject({ overall_conversion_pct: 0 });
    expect(zeroRes.notes?.some((n) => n.includes("first step-1 event"))).toBe(true);

    const dupEngine = fakeEngine();
    const dupRes = await registry.call(
      "funnel",
      { steps: [{ event_name: "click" }, { event_name: "click" }] },
      context(dupEngine),
    );
    expect(dupRes).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(dupEngine.queried).toEqual([]);
  });
});
