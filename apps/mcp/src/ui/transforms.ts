/**
 * Pure, DOM-free transforms shared between the MCP Apps viewer (`apps/mcp/ui/`) and the
 * workerd Vitest suite (`apps/mcp/test/`).
 *
 * Security invariants:
 * - Never use plain objects `{}` keyed by untrusted data values; always use `Map`.
 * - Colors come strictly from `PALETTE` / `PALETTE_DARK` by index, never from data.
 * - All numbers are coerced via `toFiniteNumber` so NaN/Infinity never corrupt scales.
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

export const PALETTE_DARK = [
  "#60a5fa", // blue
  "#2dd4bf", // teal
  "#fbbf24", // amber
  "#a78bfa", // violet
  "#fb7185", // rose
  "#34d399", // emerald
  "#fb923c", // orange
  "#818cf8", // indigo
] as const;

export function paletteColor(index: number, dark = false): string {
  const arr = dark ? PALETTE_DARK : PALETTE;
  return arr[index % arr.length] as string;
}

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
  /** One per non-null row in query order; a later point replaces an earlier one at the same cell. */
  readonly points: readonly HeatmapPoint[];
}

export interface DomHeatmapModel {
  readonly xLabels: readonly string[];
  readonly yLabels: readonly string[];
  /** Lookup: yLabel -> xLabel -> numeric value (undefined means no row / missing). */
  readonly grid: ReadonlyMap<string, ReadonlyMap<string, number>>;
  readonly min: number;
  readonly max: number;
  readonly scale: "linear" | "log";
  readonly hasMissing: boolean;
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

function stripTrailingZeros(numStr: string): string {
  return numStr.includes(".") ? numStr.replace(/\.?0+$/, "") : numStr;
}

/** Compact display format without noisy trailing zeros (e.g. `246K`, `2.5M`, `36.9%`, `$19.50`). */
export function formatMetricValue(value: number | null, format: ValueFormat = "number"): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (format === "currency") {
    const abs = Math.abs(value);
    const sign = value < 0 ? "-" : "";
    if (abs >= 1_000_000_000)
      return `${sign}$${stripTrailingZeros((abs / 1_000_000_000).toFixed(2))}B`;
    if (abs >= 1_000_000) return `${sign}$${stripTrailingZeros((abs / 1_000_000).toFixed(2))}M`;
    if (abs >= 10_000) return `${sign}$${stripTrailingZeros((abs / 1_000).toFixed(1))}K`;
    if (abs === 0) return "$0";
    return `${sign}$${abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (format === "percent") {
    // Expects 0–100 percentage values (e.g. 36.94 → "36.9%").
    return `${stripTrailingZeros(value.toFixed(1))}%`;
  }
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${stripTrailingZeros((value / 1_000_000_000).toFixed(2))}B`;
  if (abs >= 1_000_000) return `${stripTrailingZeros((value / 1_000_000).toFixed(2))}M`;
  if (abs >= 10_000) return `${stripTrailingZeros((value / 1_000).toFixed(1))}K`;
  return Number.isInteger(value)
    ? value.toLocaleString("en-US")
    : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** Exact full-precision value for `title` hover tooltips. */
export function formatExactMetricValue(
  value: number | null,
  format: ValueFormat = "number",
): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (format === "currency") {
    const sign = value < 0 ? "-" : "";
    return `${sign}$${Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (format === "percent") return `${Number(value.toFixed(2))}%`;
  return value.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function estimateScanCostUsd(bytes: number | null | undefined): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return null;
  // Matches apps/mcp/src/sql/guarded.ts PRICE_PER_GB_USD ($0.0025 per 10^9 bytes).
  const usd = (bytes / 1_000_000_000) * 0.0025;
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

interface ParsedBucketLabel {
  readonly y: number;
  readonly m: number;
  readonly d: number;
  /** `HH:MM` as written in the label, or null for a pure date. */
  readonly hhmm: string | null;
  /** `UTC`, or the label's own non-zero offset (`+09:00`). */
  readonly zone: string;
  readonly midnight: boolean;
}

const ISO_DATE_OR_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?: ?(Z|UTC|[+-]\d{2}(?::?\d{2})?))?)?$/;

/**
 * Parses a whole ISO date (`2026-05-04`) or ISO timestamp (`2026-05-04 01:00:00`). Anything else,
 * such as the category label `2026-12-10_control`, is not a date and returns null.
 */
function parseYmd(s: string): ParsedBucketLabel | null {
  const m = ISO_DATE_OR_TIMESTAMP.exec(s);
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (Number(m[4] ?? 0) > 23 || Number(m[5] ?? 0) > 59 || Number(m[6] ?? 0) > 59) return null;
  const offset = m[8];
  return {
    y: Number(m[1]),
    m: month,
    d: day,
    hhmm: m[4] === undefined ? null : `${m[4]}:${m[5]}`,
    zone: offset !== undefined && /[1-9]/.test(offset) ? offset : "UTC",
    midnight: !/[1-9]/.test(`${m[4] ?? ""}${m[5] ?? ""}${m[6] ?? ""}${m[7] ?? ""}`),
  };
}

/**
 * True when a label carries a non-midnight time. Two distinct times on one date always include
 * one, so checking every label of a series this way also finds any sub-day series.
 */
export function hasTimeOfDay(label: string): boolean {
  const parsed = parseYmd(label);
  return parsed !== null && !parsed.midnight;
}

interface BucketFormatOptions {
  readonly interval?: "hour" | "day" | "week" | undefined;
  /** Without `interval`: show the time, also on midnight. Defaults to whether this label has one. */
  readonly showTime?: boolean | undefined;
  readonly showYear?: boolean | undefined;
}

function showsTime(parsed: ParsedBucketLabel, opts: BucketFormatOptions): boolean {
  if (parsed.hhmm === null) return false;
  if (opts.interval !== undefined) return opts.interval === "hour";
  return opts.showTime ?? !parsed.midnight;
}

/** Formats a UTC bucket string directly without local timezone shifts (`2026-05-04` -> `May 4`). */
export function formatBucketTick(label: string, opts: BucketFormatOptions = {}): string {
  const ymd = parseYmd(label);
  if (!ymd) return label;
  const date = `${SHORT_MONTHS[ymd.m - 1] ?? ""} ${ymd.d}`;
  if (showsTime(ymd, opts)) {
    // Known hourly buckets span at most 14 days; a caller's own timestamps can span years.
    const year = opts.showYear && opts.interval === undefined ? `, ${ymd.y}` : "";
    return `${date}${year} ${ymd.hhmm}`;
  }
  return opts.showYear ? `${date}, ${ymd.y}` : date;
}

/** Formats a UTC bucket string for chart tooltips (e.g. `Oct 19 – Oct 25 · partial`). */
export function formatBucketTooltipTitle(
  label: string,
  opts: BucketFormatOptions & { readonly partial?: boolean } = {},
): string {
  const ymd = parseYmd(label);
  let base = label;
  if (ymd) {
    const date = `${SHORT_MONTHS[ymd.m - 1] ?? ""} ${ymd.d}`;
    if (showsTime(ymd, opts)) {
      const year = opts.showYear && opts.interval === undefined ? `, ${ymd.y}` : "";
      base = `${date}${year}, ${ymd.hhmm} ${ymd.zone}`;
    } else if (opts.interval === "week") {
      const end = new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d + 6));
      const endMon = SHORT_MONTHS[end.getUTCMonth()] ?? "";
      base = `${date} – ${endMon} ${end.getUTCDate()}`;
    } else {
      base = `${date}, ${ymd.y}`;
    }
  }
  return opts.partial ? `${base} · partial` : base;
}

/** Interval buttons for `metric_timeseries`: `hour` stays available on ranges of up to 7 days. */
export function timeseriesIntervalOptions(
  days: number,
  interval: "hour" | "day" | "week",
): readonly ("hour" | "day" | "week")[] {
  return days <= 7 || interval === "hour" ? ["hour", "day", "week"] : ["day", "week"];
}

/** Formats a UTC day heading for the timeline (`2026-10-31` -> `OCT 31`). */
export function formatShortDayHeading(day: string): string {
  const ymd = parseYmd(day);
  if (!ymd) return day;
  return `${(SHORT_MONTHS[ymd.m - 1] ?? "").toUpperCase()} ${ymd.d}`;
}

/** Formats a cursor string (`2026-10-31T15:38:28.668Z|ev-1`) as `Oct 31, 15:38 UTC`. */
export function formatCursorShort(cursor: string): string {
  const tsPart = cursor.split("|")[0] ?? cursor;
  const ymd = parseYmd(tsPart);
  if (!ymd) return tsPart.slice(0, 19);
  const mon = SHORT_MONTHS[ymd.m - 1] ?? "";
  return ymd.hhmm ? `${mon} ${ymd.d}, ${ymd.hhmm} ${ymd.zone}` : `${mon} ${ymd.d}`;
}

export function truncateMiddle(text: string, maxLen = 18): string {
  if (text.length <= maxLen) return text;
  const head = Math.ceil((maxLen - 1) * 0.55);
  const tail = maxLen - 1 - head;
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

/**
 * Converts tabular columns + rows + ChartSpec into a Chart.js-ready or heatmap model.
 * Uses `Map` exclusively so untrusted series/category labels like `__proto__` are safe.
 */
export function prepareChartData(
  spec: ChartSpec,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  dark = false,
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
      if (val !== null) points.push({ x: xv, y: yv, v: val });
    }
    return { kind: "heatmap", xLabels, yLabels, points };
  }

  if (xIdx === undefined || yCols.length === 0) {
    return { kind: "table", columns, rows };
  }

  const stacked = spec.chart_type === "stacked_bar";
  const fill = spec.chart_type === "area";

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
        color: paletteColor(colorIdx, dark),
      });
      colorIdx++;
    }
    return { kind: "cartesian", labels: xOrder, datasets, stacked, fill, horizontal: false };
  }

  const labels = rows.map((row) => cellToLabel(row[xIdx]));
  const datasets: ChartDataset[] = [];
  for (let i = 0; i < yCols.length; i++) {
    const colName = yCols[i] as string;
    const yIdx = colIndex.get(colName);
    if (yIdx === undefined) continue;
    datasets.push({
      label: colName,
      values: rows.map((row) => toFiniteNumber(row[yIdx])),
      color: paletteColor(i, dark),
    });
  }
  return { kind: "cartesian", labels, datasets, stacked, fill, horizontal: false };
}

/**
 * Prepares a DOM-table heatmap model with automatic log-scale selection when dynamic range > 50×,
 * distinguishing missing combinations (`undefined`) from actual zero cells (`0`). The scale comes
 * from the cells that are shown, so a value replaced by a duplicate `(x, y)` row never affects it.
 */
export function prepareDomHeatmap(model: HeatmapModel): DomHeatmapModel {
  const grid = new Map<string, Map<string, number>>();
  for (const p of model.points) {
    let row = grid.get(p.y);
    if (!row) {
      row = new Map();
      grid.set(p.y, row);
    }
    row.set(p.x, p.v);
  }

  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let positiveMin = Number.POSITIVE_INFINITY;
  for (const row of grid.values()) {
    for (const v of row.values()) {
      if (v < min) min = v;
      if (v > max) max = v;
      if (v > 0 && v < positiveMin) positiveMin = v;
    }
  }

  const scale: "linear" | "log" = max > 0 && max / positiveMin > 50 ? "log" : "linear";

  let hasMissing = false;
  for (const y of model.yLabels) {
    const row = grid.get(y);
    for (const x of model.xLabels) {
      if (!row?.has(x)) {
        hasMissing = true;
        break;
      }
    }
    if (hasMissing) break;
  }

  return {
    xLabels: model.xLabels,
    yLabels: model.yLabels,
    grid,
    min: Number.isFinite(min) ? min : 0,
    max: Number.isFinite(max) ? max : 0,
    scale,
    hasMissing,
  };
}

/** Normalized intensity ∈ [0, 1] for a DOM heatmap cell using linear or log scaling. */
export function heatmapIntensity(
  value: number,
  model: Pick<DomHeatmapModel, "min" | "max" | "scale">,
): number {
  if (!Number.isFinite(value)) return 0;
  if (model.max <= model.min) return value > 0 ? 0.6 : 0.1;
  if (model.scale === "log" && value >= 0 && model.max > 0) {
    const lo = Math.log1p(Math.max(0, model.min));
    const hi = Math.log1p(model.max);
    if (hi <= lo) return 0.5;
    return Math.max(0, Math.min(1, (Math.log1p(value) - lo) / (hi - lo)));
  }
  return Math.max(0, Math.min(1, (value - model.min) / (model.max - model.min)));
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

/** Appends older timeline events while deduplicating by `(project_id, event_id)`. */
export function appendTimelineEvents(
  existing: readonly TimelineEvent[],
  older: readonly TimelineEvent[],
): readonly TimelineEvent[] {
  const seen = new Set<string>();
  const out: TimelineEvent[] = [];
  for (const ev of existing) {
    const key = `${ev.project_id ?? ""}\0${ev.event_id ?? ""}`;
    seen.add(key);
    out.push(ev);
  }
  for (const ev of older) {
    const key = `${ev.project_id ?? ""}\0${ev.event_id ?? ""}`;
    if (ev.event_id && seen.has(key)) continue;
    seen.add(key);
    out.push(ev);
  }
  return out;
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
 * Pure, DOM-free Chart.js configuration builder for cartesian charts (line, area, bar, stacked bar).
 *
 * Key invariants:
 * - Category scales NEVER receive a numeric `ticks.callback`.
 * - Partial final bucket renders as a dashed segment + hollow point with area fill stopping at
 *   the last completed bucket (eliminating false "cliff to zero" outage visuals).
 * - 1–2 bucket line/area series automatically fall back to bars so a single dot never looks broken.
 * - Tooltip sorts series descending and adds a `Total` footer for additive multi-series charts.
 */
export function buildChartJsConfig(opts: {
  readonly model: CartesianModel;
  readonly chartType: "line" | "bar" | "stacked_bar" | "area";
  readonly yFormat: ValueFormat;
  readonly colors: ChartThemeColors;
  readonly animate: boolean;
  readonly partialLastBucket?: boolean | undefined;
  readonly interval?: "hour" | "day" | "week" | undefined;
  readonly showTotalInTooltip?: boolean | undefined;
  readonly hideLegend?: boolean | undefined;
}): Record<string, unknown> {
  const {
    model,
    chartType,
    yFormat,
    colors,
    animate,
    partialLastBucket = false,
    interval,
    showTotalInTooltip = false,
    hideLegend = true,
  } = opts;

  const lastIdx = model.labels.length - 1;
  const crossesYear =
    model.labels.length >= 2 && model.labels[0]?.slice(0, 4) !== model.labels[lastIdx]?.slice(0, 4);

  // 1–2 points on a line chart looks broken; render as bars instead.
  const wantsLine = chartType === "line" || chartType === "area";
  const isLine = wantsLine && model.labels.length > 2;
  const hasPartialTail = isLine && partialLastBucket && model.labels.length >= 2;

  const builtDatasets: Record<string, unknown>[] = [];
  for (let i = 0; i < model.datasets.length; i++) {
    const ds = model.datasets[i] as ChartDataset;
    const dense = model.labels.length > 14 && !ds.values.some((v) => v === null);
    const stackedArea = isLine && model.stacked && model.fill;
    const fillMode = stackedArea ? (i === 0 ? "origin" : "-1") : model.fill;

    if (hasPartialTail && (model.fill || stackedArea)) {
      // Main filled series stops at the last completed bucket so the area wedge never plunges to 0.
      const completedData = [...ds.values.slice(0, lastIdx), null];
      builtDatasets.push({
        label: ds.label,
        data: completedData,
        borderColor: ds.color,
        backgroundColor: hexToRgba(ds.color, stackedArea ? 0.35 : 0.16),
        borderWidth: 2,
        fill: fillMode,
        tension: 0.2,
        pointRadius: dense ? 0 : 2.5,
        pointHoverRadius: 4,
        pointBackgroundColor: ds.color,
      });
      // Dashed 2-point bridge to the partial bucket, with hollow final point and zero area fill.
      const bridgeData: (number | null)[] = Array.from({ length: model.labels.length }, () => null);
      bridgeData[lastIdx - 1] = ds.values[lastIdx - 1] ?? null;
      bridgeData[lastIdx] = ds.values[lastIdx] ?? null;
      builtDatasets.push({
        label: ds.label,
        data: bridgeData,
        borderColor: ds.color,
        backgroundColor: "transparent",
        borderWidth: 2,
        borderDash: [4, 4],
        fill: false,
        tension: 0,
        pointRadius: (ctx: { readonly dataIndex: number }) => (ctx.dataIndex === lastIdx ? 3.5 : 0),
        pointHoverRadius: 4.5,
        pointBackgroundColor: colors.bg,
        pointBorderColor: ds.color,
        pointBorderWidth: 2,
        _hapsuPartialBridge: true,
      });
    } else if (hasPartialTail) {
      // Unfilled line: use Chart.js native `segment.borderDash` + hollow final point.
      builtDatasets.push({
        label: ds.label,
        data: [...ds.values],
        borderColor: ds.color,
        backgroundColor: hexToRgba(ds.color, 0.08),
        borderWidth: 2,
        fill: false,
        tension: 0.2,
        segment: {
          borderDash: (ctx: { readonly p1DataIndex: number }) =>
            ctx.p1DataIndex === lastIdx ? [4, 4] : undefined,
        },
        pointRadius: (ctx: { readonly dataIndex: number }) =>
          ctx.dataIndex === lastIdx ? 3.5 : dense ? 0 : 2.5,
        pointHoverRadius: 4.5,
        pointBackgroundColor: (ctx: { readonly dataIndex: number }) =>
          ctx.dataIndex === lastIdx ? colors.bg : ds.color,
        pointBorderColor: ds.color,
        pointBorderWidth: (ctx: { readonly dataIndex: number }) =>
          ctx.dataIndex === lastIdx ? 2 : 1,
      });
    } else {
      builtDatasets.push({
        label: ds.label,
        data: [...ds.values],
        borderColor: ds.color,
        backgroundColor: isLine
          ? hexToRgba(ds.color, model.fill ? 0.16 : 0.08)
          : hexToRgba(ds.color, 0.85),
        borderWidth: isLine ? 2 : 0,
        fill: isLine ? fillMode : false,
        tension: isLine ? 0.2 : 0,
        pointRadius: isLine ? (dense ? 0 : 2.5) : 0,
        pointHoverRadius: 4,
        borderRadius: isLine ? 0 : 3,
      });
    }
  }

  const labelFormat: BucketFormatOptions = {
    interval,
    showTime: model.labels.some(hasTimeOfDay),
    showYear: crossesYear,
  };
  const formattedLabels = model.labels.map((raw) => formatBucketTick(raw, labelFormat));

  const categoryScale = {
    stacked: model.stacked,
    grid: { display: false },
    border: { display: false },
    ticks: {
      color: colors.muted,
      font: { size: 11 },
      ...(model.horizontal ? {} : { maxTicksLimit: 7, autoSkip: true, maxRotation: 0 }),
    },
  };
  const valueScale = {
    stacked: model.stacked,
    beginAtZero: true,
    border: { display: false },
    grid: { color: colors.border },
    ticks: {
      color: colors.muted,
      font: { size: 11 },
      maxTicksLimit: 5,
      callback: (val: unknown) =>
        typeof val === "number" ? formatMetricValue(val, yFormat) : String(val),
    },
  };

  return {
    type: isLine ? "line" : "bar",
    data: {
      labels: formattedLabels,
      datasets: builtDatasets,
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      indexAxis: model.horizontal ? "y" : "x",
      animation: animate ? { duration: 160 } : false,
      interaction: { mode: "index", axis: model.horizontal ? "y" : "x", intersect: false },
      plugins: {
        legend: {
          display: !hideLegend && model.datasets.length > 1,
          position: "bottom",
          labels: { color: colors.text, boxWidth: 10, padding: 12, font: { size: 11 } },
        },
        tooltip: {
          filter: (item: {
            readonly dataset: { readonly _hapsuPartialBridge?: boolean };
            readonly dataIndex: number;
          }) => {
            if (item.dataset._hapsuPartialBridge) return item.dataIndex === lastIdx;
            if (hasPartialTail && (model.fill || (isLine && model.stacked && model.fill))) {
              return item.dataIndex !== lastIdx;
            }
            return true;
          },
          itemSort: (
            a: { readonly parsed: { readonly x?: number; readonly y?: number } },
            b: { readonly parsed: { readonly x?: number; readonly y?: number } },
          ) => {
            const av = (model.horizontal ? a.parsed.x : a.parsed.y) ?? 0;
            const bv = (model.horizontal ? b.parsed.x : b.parsed.y) ?? 0;
            return bv - av;
          },
          callbacks: {
            title: (items: readonly { readonly dataIndex: number }[]) => {
              const idx = items[0]?.dataIndex;
              const raw = idx !== undefined ? model.labels[idx] : undefined;
              if (!raw) return "";
              return formatBucketTooltipTitle(raw, {
                ...labelFormat,
                partial: partialLastBucket && idx === lastIdx,
              });
            },
            label: (ctx: {
              readonly dataset: { readonly label?: string };
              readonly parsed: { readonly x?: unknown; readonly y?: unknown };
            }) => {
              const rawVal = model.horizontal ? ctx.parsed.x : ctx.parsed.y;
              const num = typeof rawVal === "number" ? rawVal : null;
              return ` ${ctx.dataset.label ?? ""}: ${formatExactMetricValue(num, yFormat)}`;
            },
            ...(showTotalInTooltip && model.datasets.length > 1
              ? {
                  footer: (
                    items: readonly {
                      readonly parsed: { readonly x?: number; readonly y?: number };
                    }[],
                  ) => {
                    const sum = items.reduce(
                      (acc, item) =>
                        acc + ((model.horizontal ? item.parsed.x : item.parsed.y) ?? 0),
                      0,
                    );
                    return `Total: ${formatExactMetricValue(sum, yFormat)}`;
                  },
                }
              : {}),
          },
        },
      },
      scales: model.horizontal
        ? { x: valueScale, y: categoryScale }
        : { x: categoryScale, y: valueScale },
    },
  };
}

export interface Notice {
  readonly code: string;
  readonly message: string;
}

/**
 * Splits off the guard's automatic-LIMIT notice (`limit_applied`). When the result stayed below the
 * added limit nothing was cut, so it becomes a quiet footer note; when the result reached the limit
 * (or the limit is unknown) it stays a visible warning banner. Other warnings are untouched.
 */
export function splitLimitNotice(
  warnings: readonly Notice[],
  totalRows: number,
  limit: number | null,
): { readonly banners: readonly Notice[]; readonly footerNote: string | null } {
  const notice = warnings.find((w) => w.code === "limit_applied");
  if (!notice || limit === null) return { banners: warnings, footerNote: null };
  if (totalRows < limit) {
    return { banners: warnings.filter((w) => w !== notice), footerNote: notice.message };
  }
  const cut = {
    ...notice,
    message: `${notice.message} The result reached it; rows may be missing.`,
  };
  return { banners: warnings.map((w) => (w === notice ? cut : w)), footerNote: null };
}
