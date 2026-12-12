import { describe, expect, it } from "vitest";
import { guardSql } from "../../src/sql/guard.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import {
  buildUtcBuckets,
  metricTimeseriesSql,
  OTHER_SERIES_LABEL,
  startOfUtcBucket,
} from "../../src/tools/metric-timeseries.ts";
import { context, expectFailure, expectSuccess, fakeEngine, NOW, rowsResult } from "./helpers.ts";

const registry = createToolRegistry();

describe("metric_timeseries SQL & bucket alignment", () => {
  it("aligns UTC hour, day and ISO Monday week buckets accurately", () => {
    // NOW is 2026-11-29T12:34:56.789Z (Sunday)
    expect(startOfUtcBucket(NOW, "hour").toISOString()).toBe("2026-11-29T12:00:00.000Z");
    expect(startOfUtcBucket(NOW, "day").toISOString()).toBe("2026-11-29T00:00:00.000Z");
    expect(startOfUtcBucket(NOW, "week").toISOString()).toBe("2026-11-23T00:00:00.000Z");

    const daily7 = buildUtcBuckets(NOW, 7, "day");
    expect(daily7.labels).toEqual([
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
      "2026-11-28",
      "2026-11-29",
    ]);
  });

  it("generates guard-compliant SQL with SQL-side top-8 ranking for breakdowns and float/int price coalesce", () => {
    const ctx = context(fakeEngine());
    const start = startOfUtcBucket(NOW, "day");

    const cases = [
      {
        metric: "active_users" as const,
        interval: "day" as const,
        days: 30,
        merge_identity: false,
        include_sandbox: false,
      },
      {
        metric: "active_users" as const,
        interval: "day" as const,
        days: 30,
        merge_identity: true,
        include_sandbox: false,
        breakdown_by: "platform" as const,
      },
      {
        metric: "events" as const,
        interval: "hour" as const,
        days: 3,
        merge_identity: false,
        include_sandbox: false,
        event_name: "Purchase",
        breakdown_by: "event_name" as const,
      },
      {
        metric: "revenue" as const,
        interval: "week" as const,
        days: 90,
        merge_identity: false,
        include_sandbox: false,
        breakdown_by: "country_code" as const,
      },
    ];

    for (const input of cases) {
      const sql = metricTimeseriesSql(ctx, input, start, 500);
      const guarded = guardSql(sql);
      expect(guarded.ok, JSON.stringify(input)).toBe(true);
      if (input.breakdown_by) {
        expect(sql).toContain("DENSE_RANK() OVER (ORDER BY series_total DESC, series_key ASC)");
      }
      if (input.metric === "revenue") {
        expect(sql).toContain("source_protocol = 'revenuecat'");
        expect(sql).toContain("json_get_str(properties, 'environment') = 'PRODUCTION'");
        expect(sql).toContain(
          "COALESCE(json_get_float(properties, 'price'), CAST(json_get_int(properties, 'price') AS DOUBLE))",
        );
        expect(sql).toContain("GROUP BY project_id, event_id");
        expect(sql).toContain(`'${OTHER_SERIES_LABEL}'`);
      } else {
        expect(sql).toContain("approx_distinct(");
        expect(sql).not.toContain("COUNT(DISTINCT");
        if (input.metric === "active_users") {
          const q = input.merge_identity ? "e." : "";
          expect(sql).toContain(`${q}distinct_id_kind IN ('user', 'anonymous', 'unknown')`);
          expect(sql).toContain(`${q}event_kind IN ('track', 'screen', 'page')`);
        } else {
          expect(sql).not.toContain("distinct_id_kind IN ('user', 'anonymous', 'unknown')");
          expect(sql).not.toContain("event_kind IN ('track', 'screen', 'page')");
        }
      }
    }
  });

  it("allows explicit event_kind override on active_users while still excluding distinct_id_kind = 'group'", () => {
    const ctx = context(fakeEngine());
    const start = startOfUtcBucket(NOW, "day");
    const sql = metricTimeseriesSql(
      ctx,
      {
        metric: "active_users",
        interval: "day",
        days: 7,
        event_kind: "group",
        merge_identity: true,
        include_sandbox: false,
      },
      start,
      500,
    );
    expect(guardSql(sql).ok).toBe(true);
    expect(sql).toContain("e.distinct_id_kind IN ('user', 'anonymous', 'unknown')");
    expect(sql).toContain("e.event_kind = 'group'");
    expect(sql).not.toContain("event_kind IN ('track', 'screen', 'page')");
  });
});

describe("metric_timeseries execution & validation", () => {
  it("rejects hourly ranges over 14 days, revenue + event_name, and merge_identity on events", async () => {
    const engine = fakeEngine();
    for (const input of [
      { metric: "events", interval: "hour", days: 15 },
      { metric: "revenue", event_name: "Purchase" },
      { metric: "events", merge_identity: true },
    ]) {
      const res = expectFailure(await registry.call("metric_timeseries", input, context(engine)));
      expect(res.error.code).toBe("invalid_input");
    }
    expect(engine.queried).toEqual([]);
  });

  it("zero-fills missing UTC buckets, accepts numeric epoch timestamps, and never sums active_users", async () => {
    // 2026-11-27T00:00:00Z as microseconds (Basin numeric timestamp format)
    const nov27Us = Date.UTC(2026, 10, 27) * 1000;
    const engine = fakeEngine({
      query: () =>
        rowsResult(
          ["bucket", "value"],
          [
            [nov27Us, 100],
            // 2026-11-28 is missing → zero-filled
            ["2026-11-29 00:00:00", 40],
          ],
        ),
    });

    const res = expectSuccess(
      await registry.call(
        "metric_timeseries",
        { metric: "active_users", interval: "day", days: 3 },
        context(engine),
        { includeUiMeta: true },
      ),
    );
    expect(res.format).toBe("tsv");
    expect(res.row_count).toBe(3);
    expect(res.tsv).toContain("2026-11-27\t100");
    expect(res.tsv).toContain("2026-11-28\t0");

    const summary = (res.data as { summary: Record<string, unknown> }).summary;
    expect(summary.additive).toBe(false);
    expect(summary.total).toBeNull();
    expect(summary.avg_completed).toBe(50);
    expect(summary.peak).toBe(100);
    expect(summary.current_partial).toBe(40);
  });

  it("refuses instead of silently zero-filling when rawLimit is hit", async () => {
    // days=2, breakdown_by set → rawLimit = 2 * 9 + 25 = 43
    const rows = Array.from({ length: 43 }, (_, i) => ["2026-11-28 00:00:00", `s${i}`, 1]);
    const engine = fakeEngine({
      query: () => rowsResult(["bucket", "series_key", "value"], rows),
    });
    const res = expectFailure(
      await registry.call(
        "metric_timeseries",
        { metric: "events", interval: "day", days: 2, breakdown_by: "event_name" },
        context(engine),
      ),
    );
    expect(res.error.code).toBe("invalid_input");
    expect(res.error.message).toContain("truncate recent buckets");
  });

  it("fails loudly if returned rows match no expected UTC bucket", async () => {
    const engine = fakeEngine({
      query: () => rowsResult(["bucket", "value"], [["1999-01-01 00:00:00", 50]]),
    });
    const res = expectFailure(
      await registry.call(
        "metric_timeseries",
        { metric: "events", interval: "day", days: 3 },
        context(engine),
      ),
    );
    expect(res.error.code).toBe("internal");
    expect(res.error.message).toContain("none matched expected");
  });

  it("keeps real 'other' series distinct from synthetic '(other)' and omits zero rows in breakdown TSV", async () => {
    const engine = fakeEngine({
      query: () =>
        rowsResult(
          ["bucket", "series_key", "value"],
          [
            ["2026-11-28 00:00:00", "other", 100],
            ["2026-11-28 00:00:00", OTHER_SERIES_LABEL, 25],
          ],
        ),
    });

    const res = expectSuccess(
      await registry.call(
        "metric_timeseries",
        { metric: "revenue", interval: "day", days: 2, breakdown_by: "country_code" },
        context(engine),
        { includeUiMeta: true },
      ),
    );
    // TSV omits the 2026-11-29 zero rows to save LLM tokens, while ui_meta keeps all zero-filled buckets.
    expect(res.row_count).toBe(2);
    const uiMeta = res.ui_meta as { series: { name: string; values: number[] }[] };
    expect(uiMeta.series).toEqual([
      { name: "other", values: [100, 0] },
      { name: OTHER_SERIES_LABEL, values: [25, 0] },
    ]);
  });
});
