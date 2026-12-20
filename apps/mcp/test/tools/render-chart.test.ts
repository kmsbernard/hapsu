import { describe, expect, it } from "vitest";
import { createToolRegistry } from "../../src/tools/index.ts";
import { MAX_INLINE_BYTES } from "../../src/tools/render-chart.ts";
import { context, expectFailure, expectSuccess, fakeEngine, rowsResult } from "./helpers.ts";

const registry = createToolRegistry();

describe("render_chart validation table", () => {
  const invalidCases: readonly [string, Record<string, unknown>, string][] = [
    [
      "missing both sql and inline data",
      { title: "X", chart_type: "bar", x: "d", y: ["n"] },
      "invalid_data_source",
    ],
    [
      "both sql and inline data provided",
      {
        title: "X",
        chart_type: "bar",
        x: "d",
        y: ["n"],
        sql: "SELECT 1",
        columns: ["d", "n"],
        rows: [["a", 1]],
      },
      "invalid_data_source",
    ],
    [
      "columns without rows",
      { title: "X", chart_type: "bar", x: "d", y: ["n"], columns: ["d", "n"] },
      "invalid_data_source",
    ],
    [
      "rows without columns",
      { title: "X", chart_type: "bar", x: "d", y: ["n"], rows: [["a", 1]] },
      "invalid_data_source",
    ],
    [
      "source_sql combined with sql mode",
      {
        title: "X",
        chart_type: "table",
        sql: "SELECT 1",
        source_sql: "SELECT 1",
      },
      "invalid_data_source",
    ],
    [
      "assistant-typed kpis combined with sql mode",
      {
        title: "X",
        chart_type: "line",
        x: "d",
        y: ["n"],
        sql: "SELECT 1",
        kpis: [{ label: "Fake", value: "$1M" }],
      },
      "invalid_data_source",
    ],
    [
      "line chart missing x",
      { title: "X", chart_type: "line", y: ["n"], columns: ["d", "n"], rows: [["a", 1]] },
      "missing_axis",
    ],
    [
      "bar chart missing y",
      { title: "X", chart_type: "bar", x: "d", columns: ["d", "n"], rows: [["a", 1]] },
      "missing_axis",
    ],
    [
      "heatmap missing series",
      {
        title: "Cohort",
        chart_type: "heatmap",
        x: "day",
        y: ["pct"],
        columns: ["day", "cohort", "pct"],
        rows: [["d1", "w1", 40]],
      },
      "missing_axis",
    ],
    [
      "heatmap with multiple y columns",
      {
        title: "Cohort",
        chart_type: "heatmap",
        x: "day",
        series: "cohort",
        y: ["a", "b"],
        columns: ["day", "cohort", "a", "b"],
        rows: [["d1", "w1", 40, 20]],
      },
      "invalid_axis",
    ],
    [
      "series combined with multiple y columns",
      {
        title: "Multi",
        chart_type: "line",
        x: "day",
        series: "platform",
        y: ["a", "b"],
        columns: ["day", "platform", "a", "b"],
        rows: [["d1", "ios", 1, 2]],
      },
      "invalid_axis",
    ],
    [
      "duplicate column names",
      {
        title: "Dup",
        chart_type: "bar",
        x: "a",
        y: ["a"],
        columns: ["a", "a"],
        rows: [[1, 2]],
      },
      "duplicate_columns",
    ],
    [
      "row length mismatch",
      {
        title: "Mismatch",
        chart_type: "bar",
        x: "d",
        y: ["n"],
        columns: ["d", "n"],
        rows: [["2026-12-01"]],
      },
      "row_length_mismatch",
    ],
    [
      "unknown x column in inline data",
      {
        title: "Missing col",
        chart_type: "bar",
        x: "missing",
        y: ["n"],
        columns: ["d", "n"],
        rows: [["a", 1]],
      },
      "unknown_column",
    ],
    [
      "non-numeric y column",
      {
        title: "Bad Y",
        chart_type: "bar",
        x: "d",
        y: ["label"],
        columns: ["d", "label"],
        rows: [["2026-12-01", "not-a-number"]],
      },
      "non_numeric_y",
    ],
    [
      "kpi chart without kpis, sql or rows",
      { title: "Empty KPI", chart_type: "kpi" },
      "invalid_data_source",
    ],
  ];

  it.each(invalidCases)("rejects %s", async (_label, input, expectedIssueCode) => {
    const engine = fakeEngine();
    const res = expectFailure(await registry.call("render_chart", input, context(engine)));
    expect(res.error.code).toBe("invalid_input");
    expect(res.error.issues?.some((i) => i.code === expectedIssueCode)).toBe(true);
    expect(engine.queried).toEqual([]);
  });

  it("rejects inline payloads over 64 KB", async () => {
    const bigRow = Array.from({ length: 10 }, () => "x".repeat(180));
    const rows = Array.from({ length: 40 }, () => bigRow);
    const cols = Array.from({ length: 10 }, (_, i) => `c${i}`);
    expect(JSON.stringify({ columns: cols, rows }).length).toBeGreaterThan(MAX_INLINE_BYTES);

    const res = expectFailure(
      await registry.call(
        "render_chart",
        { title: "Too big", chart_type: "table", columns: cols, rows },
        context(fakeEngine()),
      ),
    );
    expect(res.error.code).toBe("invalid_input");
    expect(res.error.issues?.some((i) => i.code === "inline_too_large")).toBe(true);
  });
});

describe("render_chart execution", () => {
  it("runs sql mode through the guard and returns verified rows + ui_meta", async () => {
    const engine = fakeEngine({
      query: () =>
        rowsResult(
          ["day", "users"],
          [
            ["2026-12-01", 100],
            ["2026-12-02", 125],
          ],
        ),
    });
    const res = expectSuccess(
      await registry.call(
        "render_chart",
        {
          title: "DAU",
          chart_type: "line",
          x: "day",
          y: ["users"],
          sql: "SELECT '2026-12-01' AS day, COUNT(DISTINCT distinct_id) AS users FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '7 days'",
        },
        context(engine),
        { includeUiMeta: true },
      ),
    );
    expect(engine.queried).toHaveLength(1);
    expect(res.data).toMatchObject({ mode: "sql", data_source: "basin_sql" });
    expect(res.rows).toEqual([
      ["2026-12-01", 100],
      ["2026-12-02", 125],
    ]);
    expect(res.ui_meta).toMatchObject({
      v: 1,
      view: "chart",
      mode: "sql",
      data_source: "basin_sql",
      total_rows: 2,
    });
  });

  it("reports the added LIMIT in the text result and the effective limit in ui_meta", async () => {
    const engine = fakeEngine({ query: () => rowsResult(["day", "n"], [["2026-12-01", 1]]) });
    const res = expectSuccess(
      await registry.call(
        "render_chart",
        {
          title: "No limit",
          chart_type: "line",
          x: "day",
          y: ["n"],
          sql: "SELECT 'a' AS day, 1 AS n FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'",
        },
        context(engine),
        { includeUiMeta: true },
      ),
    );
    expect(res.warnings).toContainEqual({
      code: "limit_applied",
      message: "No LIMIT given; LIMIT 500 was added (maximum 10000).",
    });
    expect(res.ui_meta).toMatchObject({ total_rows: 1, limit: 500 });
  });

  it("enforces __ingest_ts guard in sql mode", async () => {
    const engine = fakeEngine();
    const res = expectFailure(
      await registry.call(
        "render_chart",
        {
          title: "Unguarded",
          chart_type: "bar",
          x: "event_name",
          y: ["n"],
          sql: "SELECT event_name, COUNT(*) AS n FROM hapsu.events GROUP BY 1",
        },
        context(engine),
      ),
    );
    expect(res.error.code).toBe("guard_rejected");
    expect(engine.queried).toEqual([]);
  });

  it("reports column mismatches after SQL execution with teachable error", async () => {
    const engine = fakeEngine({
      query: () => rowsResult(["actual_day", "actual_cnt"], [["2026-12-01", 10]]),
    });
    const res = expectFailure(
      await registry.call(
        "render_chart",
        {
          title: "Mismatch",
          chart_type: "line",
          x: "wrong_day",
          y: ["actual_cnt"],
          sql: "SELECT '2026-12-01' AS actual_day, 10 AS actual_cnt FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'",
        },
        context(engine),
      ),
    );
    expect(res.error.code).toBe("invalid_input");
    expect(res.error.issues?.[0]?.code).toBe("unknown_column");
  });

  it("never executes source_sql in inline mode and marks data assistant_provided", async () => {
    const engine = fakeEngine();
    const res = expectSuccess(
      await registry.call(
        "render_chart",
        {
          title: "Inline",
          chart_type: "bar",
          x: "plan",
          y: ["mrr"],
          y_format: "currency",
          columns: ["plan", "mrr"],
          rows: [
            ["pro", 1200],
            ["team", 3400],
          ],
          source_sql: "SELECT plan, SUM(price) AS mrr FROM ...",
        },
        context(engine),
        { includeUiMeta: true },
      ),
    );
    expect(engine.queried).toEqual([]);
    expect(res.query).toBeNull();
    expect(res.data).toMatchObject({ mode: "inline", data_source: "assistant_provided" });
    expect(res.ui_meta).toMatchObject({
      mode: "inline",
      data_source: "assistant_provided",
      source_sql: "SELECT plan, SUM(price) AS mrr FROM ...",
    });
  });

  it("supports KPI-only charts without sql or rows and clips SQL results past 500 rows", async () => {
    const engine = fakeEngine();
    const res = expectSuccess(
      await registry.call(
        "render_chart",
        {
          title: "Weekly Snapshot",
          chart_type: "kpi",
          kpis: [
            { label: "DAU", value: "1,420", delta: "+8.2%" },
            { label: "Revenue", value: "$4,210" },
          ],
        },
        context(engine),
        { includeUiMeta: true },
      ),
    );
    expect(engine.queried).toEqual([]);
    expect(res.ui_meta).toMatchObject({ v: 1, view: "chart", mode: "inline" });

    // SQL mode with >500 rows clips cleanly to 500 and flags moreRows/ui_truncated.
    const bigRows = Array.from({ length: 505 }, (_, i) => [`d${i}`, i]);
    const bigEngine = fakeEngine({ query: () => rowsResult(["day", "n"], bigRows) });
    const clipped = expectSuccess(
      await registry.call(
        "render_chart",
        {
          title: "Clipped",
          chart_type: "line",
          x: "day",
          y: ["n"],
          sql: "SELECT 'a' AS day, 1 AS n FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day' LIMIT 600",
        },
        context(bigEngine),
        { includeUiMeta: true },
      ),
    );
    expect(clipped.row_count).toBe(500);
    expect(clipped.truncated).toBe(true);
    expect(clipped.ui_meta).toMatchObject({ total_rows: 505, ui_truncated: true });
  });
});
