import { describe, expect, it } from "vitest";
import {
  appendTimelineEvents,
  buildChartJsConfig,
  estimateScanCostUsd,
  filterTimelineEvents,
  formatBucketTick,
  formatBucketTooltipTitle,
  formatBytes,
  formatCursorShort,
  formatElapsed,
  formatExactMetricValue,
  formatMetricValue,
  formatShortDayHeading,
  groupEventsByUtcDay,
  heatmapIntensity,
  paletteColor,
  parseTsv,
  prepareChartData,
  prepareDomHeatmap,
  safeParseJsonValue,
  splitLimitNotice,
  type TimelineEvent,
  timeseriesIntervalOptions,
  truncateMiddle,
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

  it("prepares DOM heatmap with automatic log scale (>50x range) and distinguishes missing vs zero", () => {
    const prepared = prepareChartData(
      { title: "Events", chart_type: "heatmap", x: "platform", series: "event_name", y: ["n"] },
      ["platform", "event_name", "n"],
      [
        ["ios", "$screen", 6_100_000],
        ["ios", "order_completed", 41_000],
        ["web", "order_completed", 0],
      ],
    );
    expect(prepared.kind).toBe("heatmap");
    if (prepared.kind !== "heatmap") return;

    const dm = prepareDomHeatmap(prepared);
    expect(dm.scale).toBe("log");
    expect(dm.hasMissing).toBe(true);
    expect(dm.grid.get("$screen")?.get("web")).toBeUndefined(); // missing -> "–"
    expect(dm.grid.get("order_completed")?.get("web")).toBe(0); // explicit zero -> "0"
    expect(heatmapIntensity(41_000, dm)).toBeGreaterThan(0.5); // log scale keeps 41K clearly visible vs 6.1M
    expect(heatmapIntensity(0, dm)).toBe(0);
  });

  it("uses linear scale for narrow-range DOM heatmaps", () => {
    const dm = prepareDomHeatmap({
      kind: "heatmap",
      xLabels: ["D1", "D7"],
      yLabels: ["W1"],
      points: [
        { x: "D1", y: "W1", v: 50 },
        { x: "D7", y: "W1", v: 20 },
      ],
    });
    expect(dm.scale).toBe("linear");
    expect(dm.hasMissing).toBe(false);
    expect(heatmapIntensity(35, dm)).toBeCloseTo(0.5, 5);
  });

  it("scales a heatmap from the shown cells when duplicate (x, y) rows replace earlier ones", () => {
    const heatmap = (rows: readonly (readonly unknown[])[]) => {
      const prepared = prepareChartData(
        { title: "Dup", chart_type: "heatmap", x: "x", series: "y", y: ["n"] },
        ["x", "y", "n"],
        rows,
      );
      if (prepared.kind !== "heatmap") throw new Error("expected a heatmap");
      return prepareDomHeatmap(prepared);
    };
    // Replaced 9,000 and 0.001 would have set the max, the min and a log scale.
    const dm = heatmap([
      ["a", "r", 9_000],
      ["b", "r", 0.001],
      ["a", "r", 10],
      ["b", "r", 20],
    ]);
    expect([...(dm.grid.get("r") ?? [])]).toEqual([
      ["a", 10],
      ["b", 20],
    ]);
    expect(dm).toMatchObject({ min: 10, max: 20, scale: "linear" });
    expect(heatmapIntensity(20, dm)).toBe(1);

    expect(heatmap([["a", "r", null]])).toMatchObject({ min: 0, max: 0, scale: "linear" });
  });

  function chartLabels(labels: readonly string[], interval?: "hour" | "day" | "week") {
    const cfg = buildChartJsConfig({
      model: {
        kind: "cartesian",
        labels,
        datasets: [{ label: "n", values: labels.map(() => 1), color: "#2563eb" }],
        stacked: false,
        fill: false,
        horizontal: false,
      },
      chartType: "line",
      yFormat: "number",
      colors: { text: "#000", muted: "#666", border: "#eee", bg: "#fff" },
      animate: false,
      interval,
    }) as unknown as {
      data: { labels: string[] };
      options: {
        plugins: {
          tooltip: { callbacks: { title: (items: { dataIndex: number }[]) => string } };
        };
      };
    };
    return {
      ticks: cfg.data.labels,
      titles: labels.map((_, i) => cfg.options.plugins.tooltip.callbacks.title([{ dataIndex: i }])),
    };
  }

  it("shows the time of sub-day SQL timestamps when no interval is given", () => {
    expect(
      chartLabels(["2026-12-10 00:00:00", "2026-12-10 01:00:00", "2026-12-10T02:30:00.000000Z"]),
    ).toEqual({
      ticks: ["Dec 10 00:00", "Dec 10 01:00", "Dec 10 02:30"],
      titles: ["Dec 10, 00:00 UTC", "Dec 10, 01:00 UTC", "Dec 10, 02:30 UTC"],
    });
    // A written offset is never relabelled as UTC.
    expect(chartLabels(["2026-12-10T01:00:00+09:00"]).titles).toEqual(["Dec 10, 01:00 +09:00"]);
    // Across years the year stays visible.
    expect(chartLabels(["2025-12-10 01:00:00", "2026-12-10 01:00:00"])).toEqual({
      ticks: ["Dec 10, 2025 01:00", "Dec 10, 2026 01:00"],
      titles: ["Dec 10, 2025, 01:00 UTC", "Dec 10, 2026, 01:00 UTC"],
    });
  });

  it("keeps day labels for midnight-only timestamps and explicit intervals", () => {
    expect(chartLabels(["2026-12-10 00:00:00", "2026-12-11 00:00:00"])).toEqual({
      ticks: ["Dec 10", "Dec 11"],
      titles: ["Dec 10, 2026", "Dec 11, 2026"],
    });
    expect(chartLabels(["2026-12-10 01:00:00"], "day").ticks).toEqual(["Dec 10"]);
    expect(chartLabels(["2026-12-10 00:00", "2026-12-10 01:00"], "hour")).toEqual({
      ticks: ["Dec 10 00:00", "Dec 10 01:00"],
      titles: ["Dec 10, 00:00 UTC", "Dec 10, 01:00 UTC"],
    });
  });

  it("leaves category labels that start with a date untouched", () => {
    const labels = [
      "2026-12-10_control",
      "2026-12-10_variant",
      "2026-12-10 control",
      "2026-12-10T01:00_b",
      "2026-12-10-3",
      "2026-12-10 99:00",
    ];
    expect(chartLabels(labels)).toEqual({ ticks: labels, titles: labels });
  });

  it("offers the hour interval on ranges of up to 7 days", () => {
    expect(timeseriesIntervalOptions(7, "day")).toEqual(["hour", "day", "week"]);
    expect(timeseriesIntervalOptions(1, "week")).toEqual(["hour", "day", "week"]);
    expect(timeseriesIntervalOptions(8, "day")).toEqual(["day", "week"]);
    expect(timeseriesIntervalOptions(14, "hour")).toEqual(["hour", "day", "week"]);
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

  it("filters, groups, and appends timeline events with deduplication", () => {
    const ev1: TimelineEvent = {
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
    };
    const ev2: TimelineEvent = {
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
    };

    expect(
      filterTimelineEvents([ev1, ev2], { search: "onerror", kind: "all", platform: "web" }),
    ).toHaveLength(1);
    expect(groupEventsByUtcDay([ev1, ev2]).map((g) => [g.day, g.events.length])).toEqual([
      ["2026-12-04", 1],
      ["2026-12-03", 1],
    ]);
    expect(appendTimelineEvents([ev1], [ev1, ev2]).map((e) => e.event_id)).toEqual(["1", "2"]);
    expect(safeParseJsonValue("not json")).toEqual({ parsed: "not json", isJson: false });
    expect(safeParseJsonValue('{"ok":true}')).toEqual({ parsed: { ok: true }, isJson: true });
  });

  it("formats compact values without trailing zeros, dates, cursors, elapsed times, and scan costs", () => {
    expect(formatMetricValue(246_000, "number")).toBe("246K");
    expect(formatMetricValue(2_500_000, "number")).toBe("2.5M");
    expect(formatMetricValue(36.94, "percent")).toBe("36.9%");
    expect(formatMetricValue(100, "percent")).toBe("100%");
    expect(formatMetricValue(19.5, "currency")).toBe("$19.50");
    expect(formatMetricValue(0, "currency")).toBe("$0");
    expect(formatExactMetricValue(98_721_334, "number")).toBe("98,721,334");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatElapsed(420)).toBe("420 ms");
    expect(formatElapsed(9918)).toBe("9.9 s");
    expect(estimateScanCostUsd(5 * 1024 * 1024)).toBe("<$0.0001");
    expect(estimateScanCostUsd(10_000_000_000)).toBe("$0.025");

    expect(formatBucketTick("2026-05-04", { interval: "day" })).toBe("May 4");
    expect(formatBucketTick("2026-05-04", { interval: "day", showYear: true })).toBe("May 4, 2026");
    expect(formatBucketTooltipTitle("2026-10-19", { interval: "week" })).toBe("Oct 19 – Oct 25");
    expect(formatBucketTooltipTitle("2026-11-01", { interval: "day", partial: true })).toBe(
      "Nov 1, 2026 · partial",
    );
    expect(formatShortDayHeading("2026-10-31")).toBe("OCT 31");
    expect(formatCursorShort("2026-10-31T15:38:28.668Z|ev-1")).toBe("Oct 31, 15:38 UTC");
    expect(truncateMiddle("e58b3de9-d24b-40c4-bd6f-44e36cb1895c", 18)).toMatch(/^e58b3de9.+895c$/);
    expect(paletteColor(0, false)).not.toBe(paletteColor(0, true));
  });

  it("stops area fill before partial final bucket and bridges with dashed line + hollow point", () => {
    const cfg = buildChartJsConfig({
      model: {
        kind: "cartesian",
        labels: ["2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01"],
        datasets: [{ label: "active_users", values: [220, 230, 235, 0], color: "#60a5fa" }],
        stacked: false,
        fill: true,
        horizontal: false,
      },
      chartType: "area",
      yFormat: "number",
      colors: { text: "#fff", muted: "#94a3b8", border: "#334155", bg: "#0f172a" },
      animate: false,
      partialLastBucket: true,
      interval: "day",
    }) as {
      type: string;
      data: {
        labels: string[];
        datasets: {
          data: (number | null)[];
          fill: boolean;
          borderDash?: number[];
          _hapsuPartialBridge?: boolean;
        }[];
      };
      options: {
        plugins: {
          tooltip: {
            filter: (item: {
              dataset: { _hapsuPartialBridge?: boolean };
              dataIndex: number;
            }) => boolean;
            callbacks: { title: (items: { dataIndex: number }[]) => string };
          };
        };
      };
    };

    expect(cfg.type).toBe("line");
    expect(cfg.data.labels).toEqual(["Oct 29", "Oct 30", "Oct 31", "Nov 1"]);
    expect(cfg.data.datasets).toHaveLength(2);
    // Main filled series sets final partial slot to null so area wedge stops at Oct 31.
    expect(cfg.data.datasets[0]?.data).toEqual([220, 230, 235, null]);
    expect(cfg.data.datasets[0]?.fill).toBe(true);
    // Dashed bridge carries [Oct 31, Nov 1] with fill: false.
    expect(cfg.data.datasets[1]?.data).toEqual([null, null, 235, 0]);
    expect(cfg.data.datasets[1]?.fill).toBe(false);
    expect(cfg.data.datasets[1]?.borderDash).toEqual([4, 4]);
    // Tooltip shows main series at Oct 31, bridge only at Nov 1, with "partial" title.
    expect(
      cfg.options.plugins.tooltip.filter({ dataset: { _hapsuPartialBridge: true }, dataIndex: 2 }),
    ).toBe(false);
    expect(
      cfg.options.plugins.tooltip.filter({ dataset: { _hapsuPartialBridge: true }, dataIndex: 3 }),
    ).toBe(true);
    expect(cfg.options.plugins.tooltip.callbacks.title([{ dataIndex: 3 }])).toBe(
      "Nov 1, 2026 · partial",
    );
  });

  it("falls back to bar chart for 1–2 bucket line series and adds Total footer for additive multi-series", () => {
    const cfg = buildChartJsConfig({
      model: {
        kind: "cartesian",
        labels: ["2026-10-30", "2026-10-31"],
        datasets: [
          { label: "ios", values: [100, 120], color: "#2563eb" },
          { label: "android", values: [90, 110], color: "#0d9488" },
        ],
        stacked: false,
        fill: false,
        horizontal: false,
      },
      chartType: "line",
      yFormat: "number",
      colors: { text: "#000", muted: "#666", border: "#ddd", bg: "#fff" },
      animate: false,
      showTotalInTooltip: true,
    }) as {
      type: string;
      options: {
        plugins: {
          tooltip: {
            callbacks: {
              footer?: (items: { parsed: { y: number } }[]) => string;
            };
          };
        };
      };
    };

    expect(cfg.type).toBe("bar");
    expect(
      cfg.options.plugins.tooltip.callbacks.footer?.([
        { parsed: { y: 120 } },
        { parsed: { y: 110 } },
      ]),
    ).toBe("Total: 230");
  });
});

describe("splitLimitNotice (render_chart automatic LIMIT, issue #405)", () => {
  const added = {
    code: "limit_applied",
    message: "No LIMIT given; LIMIT 500 was added (maximum 10000).",
  };
  const other = { code: "unknown_project", message: "Project x has no rows." };

  it("LIMIT added, rows below the limit: quiet footer note, no banner", () => {
    const out = splitLimitNotice([added, other], 14, 500);
    expect(out.footerNote).toBe(added.message);
    expect(out.banners).toEqual([other]);
  });

  it("LIMIT added and the result reached it: visible warning banner, no footer note", () => {
    const out = splitLimitNotice([added, other], 500, 500);
    expect(out.footerNote).toBeNull();
    expect(out.banners).toEqual([
      {
        code: "limit_applied",
        message: `${added.message} The result reached it; rows may be missing.`,
      },
      other,
    ]);
  });

  it("unknown limit (no ui_meta) keeps the banner unchanged", () => {
    expect(splitLimitNotice([added], 14, null)).toEqual({ banners: [added], footerNote: null });
  });

  it("without limit_applied leaves warnings untouched", () => {
    expect(splitLimitNotice([other], 500, 500)).toEqual({ banners: [other], footerNote: null });
  });
});
