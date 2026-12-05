import { describe, expect, it } from "vitest";
import {
  buildChartJsConfig,
  estimateScanCostUsd,
  filterTimelineEvents,
  formatBytes,
  formatMetricValue,
  groupEventsByUtcDay,
  parseTsv,
  prepareChartData,
  safeParseJsonValue,
  type TimelineEvent,
} from "../../src/ui/transforms.ts";

describe("UI pure transforms", () => {
  it("pivots series safely even with prototype-pollution keys", () => {
    const prepared = prepareChartData(
      { title: "Series", chart_type: "line", x: "day", y: ["users"], series: "platform" },
      ["day", "platform", "users"],
      [
        ["2026-12-01", "__proto__", 10],
        ["2026-12-01", "constructor", 5],
        ["2026-12-02", "__proto__", 20],
        ["2026-12-02", "toString", 7],
      ],
    );
    expect(prepared.kind).toBe("cartesian");
    if (prepared.kind === "cartesian") {
      expect(prepared.labels).toEqual(["2026-12-01", "2026-12-02"]);
      expect(prepared.datasets.map((d) => [d.label, d.values])).toEqual([
        ["__proto__", [10, 20]],
        ["constructor", [5, null]],
        ["toString", [null, 7]],
      ]);
    }
  });

  it("prepares heatmap points with min/max bounds", () => {
    const prepared = prepareChartData(
      { title: "Retention", chart_type: "heatmap", x: "day", series: "cohort", y: ["pct"] },
      ["cohort", "day", "pct"],
      [
        ["2026-11-01", "D1", 42.5],
        ["2026-11-01", "D7", 18.0],
        ["2026-11-08", "D1", 50.0],
      ],
    );
    expect(prepared).toEqual({
      kind: "heatmap",
      xLabels: ["D1", "D7"],
      yLabels: ["2026-11-01", "2026-11-08"],
      points: [
        { x: "D1", y: "2026-11-01", v: 42.5 },
        { x: "D7", y: "2026-11-01", v: 18 },
        { x: "D1", y: "2026-11-08", v: 50 },
      ],
      min: 18,
      max: 50,
    });
  });

  it("round-trips TSV escaping and NULL markers", () => {
    const tsv = "a\tb\nc\\td\t\\N\nline1\\nline2\tval\\\\2";
    expect(parseTsv(tsv)).toEqual({
      columns: ["a", "b"],
      rows: [
        ["c\td", null],
        ["line1\nline2", "val\\2"],
      ],
    });
  });

  it("filters and groups timeline events including adversarial strings", () => {
    const events: TimelineEvent[] = [
      {
        project_id: "p",
        event_id: "1",
        occurred_at: "2026-12-04 14:00:00",
        event_kind: "track",
        event_name: '<img src=x onerror="alert(1)">',
        view_name: null,
        page_path: "javascript:alert(1)",
        platform: "web",
        os_name: null,
        app_version: null,
        distinct_id: "u1",
        session_id: null,
        properties: '{"bad":"</script>\u202e\u0000"}',
        context: "{}",
      },
      {
        project_id: "p",
        event_id: "2",
        occurred_at: "2026-12-03 09:00:00",
        event_kind: "screen",
        event_name: "$screen",
        view_name: "Home",
        page_path: null,
        platform: "ios",
        os_name: "ios",
        app_version: "1.0",
        distinct_id: "u1",
        session_id: null,
        properties: "{}",
        context: "{}",
      },
    ];

    expect(
      filterTimelineEvents(events, { search: "onerror", kind: "all", platform: "web" }),
    ).toHaveLength(1);
    expect(
      filterTimelineEvents(events, { search: "", kind: "screen", platform: "all" }),
    ).toHaveLength(1);
    const grouped = groupEventsByUtcDay(events);
    expect(grouped.map((g) => [g.day, g.events.length])).toEqual([
      ["2026-12-04", 1],
      ["2026-12-03", 1],
    ]);
    expect(safeParseJsonValue("not json")).toEqual({ parsed: "not json", isJson: false });
    expect(safeParseJsonValue('{"ok":true}')).toEqual({ parsed: { ok: true }, isJson: true });
  });

  it("formats metric values, bytes and Basin SQL scan costs aligned with guarded.ts", () => {
    expect(formatMetricValue(1234, "number")).toBe("1,234");
    expect(formatMetricValue(42.567, "percent")).toBe("42.57%");
    expect(formatMetricValue(19.5, "currency")).toBe("$19.50");
    expect(formatMetricValue(-12500, "currency")).toBe("-$12.5K");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(estimateScanCostUsd(5 * 1024 * 1024)).toBe("<$0.0001");
    // 10 GB (10^10 bytes) × $0.0025/GB = $0.025 (matches guarded.ts PRICE_PER_GB_USD)
    expect(estimateScanCostUsd(10_000_000_000)).toBe("$0.025");
  });

  it("builds horizontal funnel Chart.js config without overriding category labels or reading parsed.y", () => {
    const cfg = buildChartJsConfig({
      model: {
        kind: "cartesian",
        labels: ["1. Opened (100%)", "2. Signed Up (40%)", "3. Purchased (10%)"],
        datasets: [{ label: "Users", values: [1000, 400, 100], color: "#2563eb" }],
        stacked: false,
        fill: false,
        horizontal: true,
      },
      chartType: "bar",
      yFormat: "number",
      ariaLabel: "Funnel",
      colors: { text: "#000", muted: "#666", border: "#ddd", bg: "#fff" },
      animate: false,
    }) as {
      options: {
        indexAxis: string;
        scales: {
          x: { beginAtZero?: boolean; ticks: { callback?: (v: unknown) => string } };
          y: { beginAtZero?: boolean; ticks: { callback?: (v: unknown) => string } };
        };
        plugins: {
          tooltip: {
            callbacks: {
              label: (ctx: {
                dataset: { label: string };
                parsed: { x: number; y: number };
              }) => string;
            };
          };
        };
      };
    };

    expect(cfg.options.indexAxis).toBe("y");
    // Category axis (y) MUST NOT have a numeric callback (which would render 0, 1, 2).
    expect(cfg.options.scales.y.ticks.callback).toBeUndefined();
    // Value axis (x) gets beginAtZero and metric formatting.
    expect(cfg.options.scales.x.beginAtZero).toBe(true);
    expect(cfg.options.scales.x.ticks.callback?.(1000)).toBe("1,000");
    // Tooltip reads parsed.x (user count), not parsed.y (category index 1).
    expect(
      cfg.options.plugins.tooltip.callbacks.label({
        dataset: { label: "Users" },
        parsed: { x: 400, y: 1 },
      }),
    ).toBe("Users: 400");
  });

  it("builds vertical bar/line Chart.js config with value formatting on y and tooltip reading parsed.y", () => {
    const cfg = buildChartJsConfig({
      model: {
        kind: "cartesian",
        labels: ["2026-12-01", "2026-12-02"],
        datasets: [{ label: "Revenue", values: [120.5, 250], color: "#2563eb" }],
        stacked: false,
        fill: true,
        horizontal: false,
      },
      chartType: "area",
      yFormat: "currency",
      ariaLabel: "Revenue",
      colors: { text: "#000", muted: "#666", border: "#ddd", bg: "#fff" },
      animate: false,
    }) as {
      options: {
        indexAxis: string;
        scales: {
          x: { ticks: { callback?: (v: unknown) => string } };
          y: { beginAtZero?: boolean; ticks: { callback?: (v: unknown) => string } };
        };
        plugins: {
          tooltip: {
            callbacks: {
              label: (ctx: {
                dataset: { label: string };
                parsed: { x: number; y: number };
              }) => string;
            };
          };
        };
      };
    };

    expect(cfg.options.indexAxis).toBe("x");
    expect(cfg.options.scales.x.ticks.callback).toBeUndefined();
    expect(cfg.options.scales.y.beginAtZero).toBe(true);
    expect(cfg.options.scales.y.ticks.callback?.(120.5)).toBe("$120.50");
    expect(
      cfg.options.plugins.tooltip.callbacks.label({
        dataset: { label: "Revenue" },
        parsed: { x: 0, y: 120.5 },
      }),
    ).toBe("Revenue: $120.50");
  });
});
