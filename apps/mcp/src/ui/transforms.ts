/**
 * Pure, DOM-free transforms shared between the MCP Apps viewer (`apps/mcp/ui/`) and the
 * workerd Vitest suite (`apps/mcp/test/`).
 *
 * Security invariants:
 * - Never use plain objects `{}` keyed by untrusted data values; always use `Map`.
 * - Colors come strictly from `PALETTE` by index, never from data.
 * - All numbers are coerced via `toFiniteNumber` so NaN/Infinity never corrupt chart scales.
 */

export const PALETTE = [
  "#2563eb", // blue
  "#0d9488", // teal
  "#d97706", // amber
  "#7c3aed", // violet
  "#e11d48", // rose
  "#059669", // emerald
  "#ea580c", // orange
  "#4f46e5", // indigo
] as const;

export type ValueFormat = "number" | "percent" | "currency";
export type ChartType = "line" | "bar" | "stacked_bar" | "area" | "heatmap" | "table" | "kpi";

export interface KpiCard {
  readonly label: string;
  readonly value: string;
  readonly delta?: string;
}

export interface ChartSpec {
  readonly title: string;
  readonly subtitle?: string;
  readonly chart_type: ChartType;
  readonly x?: string;
  readonly y?: readonly string[];
  readonly series?: string;
  readonly y_format?: ValueFormat;
  readonly kpis?: readonly KpiCard[];
}

export interface ChartDataset {
  readonly label: string;
  readonly values: readonly (number | null)[];
  readonly color: string;
}

export interface CartesianModel {
  readonly kind: "cartesian";
  readonly labels: readonly string[];
  readonly datasets: readonly ChartDataset[];
  readonly stacked: boolean;
  readonly fill: boolean;
  readonly horizontal: boolean;
}

export interface HeatmapPoint {
  readonly x: string;
  readonly y: string;
  readonly v: number;
}

export interface HeatmapModel {
  readonly kind: "heatmap";
  readonly xLabels: readonly string[];
  readonly yLabels: readonly string[];
  readonly points: readonly HeatmapPoint[];
  readonly min: number;
  readonly max: number;
}

export interface TableModel {
  readonly kind: "table";
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
}

export type PreparedChart = CartesianModel | HeatmapModel | TableModel;

export function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function cellToLabel(value: unknown): string {
  if (value === null || value === undefined) return "(null)";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function formatMetricValue(value: number | null, format: ValueFormat = "number"): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (format === "currency") {
    const abs = Math.abs(value);
    const sign = value < 0 ? "-" : "";
    if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
    if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
    return `${sign}$${abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (format === "percent") {
    // Expects 0–100 percentage values (e.g. 42.5 → "42.5%"), matching SQL percentage outputs.
    return `${Number(value.toFixed(2))}%`;
  }
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return Number.isInteger(value)
    ? value.toLocaleString("en-US")
    : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function estimateScanCostUsd(bytes: number | null | undefined): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return null;
  // Matches apps/mcp/src/sql/guarded.ts PRICE_PER_GB_USD ($0.0025 per 10^9 bytes).
  const usd = (bytes / 1_000_000_000) * 0.0025;
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

/**
 * Converts tabular columns + rows + ChartSpec into a Chart.js-ready model.
 * Uses `Map` exclusively so untrusted series/category labels like `__proto__` are safe.
 */
export function prepareChartData(
  spec: ChartSpec,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
): PreparedChart {
  if (spec.chart_type === "table" || spec.chart_type === "kpi") {
    return { kind: "table", columns, rows };
  }

  const colIndex = new Map<string, number>();
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    if (col !== undefined && !colIndex.has(col)) colIndex.set(col, i);
  }

  const xIdx = spec.x !== undefined ? colIndex.get(spec.x) : undefined;
  const yCols = spec.y ?? [];
  const seriesIdx = spec.series !== undefined ? colIndex.get(spec.series) : undefined;

  if (spec.chart_type === "heatmap") {
    const yValIdx = yCols[0] !== undefined ? colIndex.get(yCols[0]) : undefined;
    if (xIdx === undefined || seriesIdx === undefined || yValIdx === undefined) {
      return { kind: "table", columns, rows };
    }
    const xSeen = new Set<string>();
    const ySeen = new Set<string>();
    const xLabels: string[] = [];
    const yLabels: string[] = [];
    const points: HeatmapPoint[] = [];
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;

    for (const row of rows) {
      const xv = cellToLabel(row[xIdx]);
      const yv = cellToLabel(row[seriesIdx]);
      const val = toFiniteNumber(row[yValIdx]);
      if (!xSeen.has(xv)) {
        xSeen.add(xv);
        xLabels.push(xv);
      }
      if (!ySeen.has(yv)) {
        ySeen.add(yv);
        yLabels.push(yv);
      }
      if (val !== null) {
        points.push({ x: xv, y: yv, v: val });
        if (val < min) min = val;
        if (val > max) max = val;
      }
    }
    return {
      kind: "heatmap",
      xLabels,
      yLabels,
      points,
      min: Number.isFinite(min) ? min : 0,
      max: Number.isFinite(max) ? max : 0,
    };
  }

  if (xIdx === undefined || yCols.length === 0) {
    return { kind: "table", columns, rows };
  }

  const stacked = spec.chart_type === "stacked_bar";
  const fill = spec.chart_type === "area";

  // Series pivot mode: one y column grouped by `series`.
  if (seriesIdx !== undefined && yCols.length === 1) {
    const yIdx = colIndex.get(yCols[0] as string);
    if (yIdx === undefined) return { kind: "table", columns, rows };

    const xOrder: string[] = [];
    const xPos = new Map<string, number>();
    const seriesMap = new Map<string, Map<number, number | null>>();

    for (const row of rows) {
      const xLabel = cellToLabel(row[xIdx]);
      let xi = xPos.get(xLabel);
      if (xi === undefined) {
        xi = xOrder.length;
        xPos.set(xLabel, xi);
        xOrder.push(xLabel);
      }
      const sLabel = cellToLabel(row[seriesIdx]);
      let bucket = seriesMap.get(sLabel);
      if (!bucket) {
        bucket = new Map();
        seriesMap.set(sLabel, bucket);
      }
      bucket.set(xi, toFiniteNumber(row[yIdx]));
    }

    const datasets: ChartDataset[] = [];
    let colorIdx = 0;
    for (const [label, bucket] of seriesMap) {
      const values = xOrder.map((_, i) => bucket.get(i) ?? null);
      datasets.push({
        label,
        values,
        color: PALETTE[colorIdx % PALETTE.length] as string,
      });
      colorIdx++;
    }
    return { kind: "cartesian", labels: xOrder, datasets, stacked, fill, horizontal: false };
  }

  // Multi-y or single-y mode (no pivot).
  const labels = rows.map((row) => cellToLabel(row[xIdx]));
  const datasets: ChartDataset[] = [];
  for (let i = 0; i < yCols.length; i++) {
    const colName = yCols[i] as string;
    const yIdx = colIndex.get(colName);
    if (yIdx === undefined) continue;
    datasets.push({
      label: colName,
      values: rows.map((row) => toFiniteNumber(row[yIdx])),
      color: PALETTE[i % PALETTE.length] as string,
    });
  }
  return { kind: "cartesian", labels, datasets, stacked, fill, horizontal: false };
}

/** Parses a TSV string produced by `toTsv` back into `{ columns, rows }` for fallback rendering. */
export function parseTsv(tsv: string): {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly (string | null)[])[];
} {
  if (!tsv) return { columns: [], rows: [] };
  const lines = tsv.split("\n");
  const decodeCell = (raw: string): string | null => {
    if (raw === "\\N") return null;
    let out = "";
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === "\\" && i + 1 < raw.length) {
        const next = raw[i + 1];
        if (next === "t") out += "\t";
        else if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "\\") out += "\\";
        else out += `\\${next}`;
        i++;
      } else {
        out += ch;
      }
    }
    return out;
  };
  const header = (lines[0] ?? "").split("\t").map((c) => decodeCell(c) ?? "");
  const rows = lines
    .slice(1)
    .filter((l) => l.length > 0)
    .map((line) => line.split("\t").map(decodeCell));
  return { columns: header, rows };
}

export interface TimelineEvent {
  readonly project_id: string | null;
  readonly event_id: string | null;
  readonly occurred_at: string | null;
  readonly event_kind: string | null;
  readonly event_name: string | null;
  readonly view_name: string | null;
  readonly page_path: string | null;
  readonly platform: string | null;
  readonly os_name: string | null;
  readonly app_version: string | null;
  readonly distinct_id: string | null;
  readonly session_id: string | null;
  readonly properties: unknown;
  readonly context: unknown;
  readonly payload_truncated?: boolean;
}

/** Filters timeline events in-memory by free-text query, event_kind and platform. */
export function filterTimelineEvents(
  events: readonly TimelineEvent[],
  filter: { readonly search: string; readonly kind: string; readonly platform: string },
): readonly TimelineEvent[] {
  const q = filter.search.trim().toLowerCase();
  return events.filter((ev) => {
    if (filter.kind !== "all" && (ev.event_kind ?? "") !== filter.kind) return false;
    if (filter.platform !== "all" && (ev.platform ?? "") !== filter.platform) return false;
    if (!q) return true;
    const hay = [
      ev.event_name,
      ev.view_name,
      ev.page_path,
      ev.distinct_id,
      ev.event_id,
      typeof ev.properties === "string" ? ev.properties : "",
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

/** Groups events by UTC date string (`YYYY-MM-DD`) preserving existing order. */
export function groupEventsByUtcDay(
  events: readonly TimelineEvent[],
): readonly { readonly day: string; readonly events: readonly TimelineEvent[] }[] {
  const groups = new Map<string, TimelineEvent[]>();
  for (const ev of events) {
    const ts = ev.occurred_at ?? "";
    const day = ts.length >= 10 ? ts.slice(0, 10) : "Unknown date";
    let list = groups.get(day);
    if (!list) {
      list = [];
      groups.set(day, list);
    }
    list.push(ev);
  }
  return [...groups.entries()].map(([day, list]) => ({ day, events: list }));
}

/** Safely parses a JSON string (or passes through an object) for the lazy JSON tree inspector. */
export function safeParseJsonValue(raw: unknown): {
  readonly parsed: unknown;
  readonly isJson: boolean;
} {
  if (raw === null || raw === undefined) return { parsed: null, isJson: true };
  if (typeof raw !== "string") return { parsed: raw, isJson: true };
  try {
    return { parsed: JSON.parse(raw), isJson: true };
  } catch {
    return { parsed: raw, isJson: false };
  }
}

export interface ChartThemeColors {
  readonly text: string;
  readonly muted: string;
  readonly border: string;
  readonly bg: string;
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return `rgba(37, 99, 235, ${alpha})`;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Pure, DOM-free Chart.js configuration builder so scale roles, horizontal bar labels, and
 * tooltip formatting are unit-tested directly in Vitest.
 *
 * Key invariant (fixes horizontal bar / funnel axis bug):
 * - Category scales NEVER receive a numeric `ticks.callback` (which would turn step labels into
 *   "0, 1, 2"). Only the value axis gets `beginAtZero: true` and `formatMetricValue`.
 * - Tooltip reads `parsed.x` when `model.horizontal` is true, else `parsed.y`.
 */
export function buildChartJsConfig(opts: {
  readonly model: CartesianModel | HeatmapModel;
  readonly chartType: "line" | "bar" | "stacked_bar" | "area" | "heatmap";
  readonly yFormat: ValueFormat;
  readonly ariaLabel: string;
  readonly colors: ChartThemeColors;
  readonly animate: boolean;
}): Record<string, unknown> {
  const { model, chartType, yFormat, ariaLabel, colors, animate } = opts;

  if (model.kind === "heatmap") {
    const span = Math.max(model.max - model.min, 1e-9);
    const xCount = Math.max(model.xLabels.length, 1);
    const yCount = Math.max(model.yLabels.length, 1);
    return {
      type: "matrix",
      data: {
        datasets: [
          {
            label: ariaLabel,
            data: model.points.map((p) => ({ x: p.x, y: p.y, v: p.v })),
            backgroundColor(ctx: { readonly raw?: unknown }) {
              const raw = ctx.raw as { v?: number } | undefined;
              const ratio =
                raw?.v !== undefined ? Math.max(0, Math.min(1, (raw.v - model.min) / span)) : 0;
              return hexToRgba("#2563eb", 0.12 + ratio * 0.8);
            },
            borderColor: colors.bg,
            borderWidth: 1,
            width: ({
              chart,
            }: {
              readonly chart: { readonly chartArea?: { readonly width: number } };
            }) => Math.max(8, (chart.chartArea?.width ?? 240) / xCount - 2),
            height: ({
              chart,
            }: {
              readonly chart: { readonly chartArea?: { readonly height: number } };
            }) => Math.max(8, (chart.chartArea?.height ?? 200) / yCount - 2),
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: animate ? { duration: 180 } : false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: () => "",
              label: (ctx: {
                readonly raw: { readonly x: string; readonly y: string; readonly v: number };
              }) => `${ctx.raw.y} × ${ctx.raw.x}: ${formatMetricValue(ctx.raw.v, yFormat)}`,
            },
          },
        },
        scales: {
          x: {
            type: "category",
            labels: [...model.xLabels],
            offset: true,
            grid: { display: false },
            ticks: { color: colors.muted, maxRotation: 45, autoSkip: true },
          },
          y: {
            type: "category",
            labels: [...model.yLabels],
            offset: true,
            reverse: true,
            grid: { display: false },
            ticks: { color: colors.muted },
          },
        },
      },
    };
  }

  const isLine = chartType === "line" || chartType === "area";
  const categoryScale = {
    stacked: model.stacked,
    grid: { display: false },
    ticks: {
      color: colors.muted,
      ...(model.horizontal ? {} : { maxTicksLimit: 10, autoSkip: true }),
    },
  };
  const valueScale = {
    stacked: model.stacked,
    beginAtZero: true,
    grid: { color: colors.border },
    ticks: {
      color: colors.muted,
      callback: (val: unknown) =>
        typeof val === "number" ? formatMetricValue(val, yFormat) : String(val),
    },
  };

  return {
    type: isLine ? "line" : "bar",
    data: {
      labels: [...model.labels],
      datasets: model.datasets.map((ds) => ({
        label: ds.label,
        data: [...ds.values],
        borderColor: ds.color,
        backgroundColor: isLine
          ? hexToRgba(ds.color, model.fill ? 0.2 : 0.08)
          : hexToRgba(ds.color, 0.85),
        borderWidth: isLine ? 2 : 1,
        fill: model.fill,
        tension: isLine ? 0.2 : 0,
        pointRadius: isLine
          ? model.labels.length > 40 && !ds.values.some((v) => v === null)
            ? 0
            : 2.5
          : 0,
        pointHoverRadius: 4,
        borderRadius: isLine ? 0 : 3,
      })),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      indexAxis: model.horizontal ? "y" : "x",
      animation: animate ? { duration: 180 } : false,
      interaction: { mode: "index", axis: model.horizontal ? "y" : "x", intersect: false },
      plugins: {
        legend: {
          display: model.datasets.length > 1,
          position: "bottom",
          labels: { color: colors.text, boxWidth: 10, padding: 12, font: { size: 11 } },
        },
        tooltip: {
          callbacks: {
            label: (ctx: {
              readonly dataset: { readonly label?: string };
              readonly parsed: { readonly x?: unknown; readonly y?: unknown };
            }) => {
              const rawVal = model.horizontal ? ctx.parsed.x : ctx.parsed.y;
              const num = typeof rawVal === "number" ? rawVal : null;
              return `${ctx.dataset.label ?? ""}: ${formatMetricValue(num, yFormat)}`;
            },
          },
        },
      },
      scales: model.horizontal
        ? { x: valueScale, y: categoryScale }
        : { x: categoryScale, y: valueScale },
    },
  };
}
