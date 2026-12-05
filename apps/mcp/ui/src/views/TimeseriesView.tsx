/**
 * Interactive time-series view for `metric_timeseries`.
 *
 * - Client-side series focus pills switch between precomputed series without summing non-additive
 *   unique user counts.
 * - Range (7d / 30d / 90d) and interval (day / week) buttons invoke `metric_timeseries` via the
 *   MCP Apps host bridge, hitting ToolResultCache when cached.
 */

import { useEffect, useMemo, useState } from "preact/hooks";
import {
  type CartesianModel,
  formatMetricValue,
  PALETTE,
  type ValueFormat,
} from "../../../src/ui/transforms.ts";
import { ChartCanvas } from "../components/ChartCanvas.tsx";
import { type CacheSummary, MetaFooter, type QuerySummary } from "../components/MetaFooter.tsx";

export interface TimeseriesSeries {
  readonly name: string;
  readonly values: readonly number[];
}

export interface TimeseriesViewPayload {
  readonly metric: "active_users" | "events" | "revenue";
  readonly interval: "hour" | "day" | "week";
  readonly days: number;
  readonly projectId: string | null;
  readonly eventName: string | null;
  readonly eventKind: string | null;
  readonly breakdownBy: string | null;
  readonly mergeIdentity: boolean;
  readonly includeSandbox: boolean;
  readonly additive: boolean;
  readonly yFormat: ValueFormat;
  readonly buckets: readonly string[];
  readonly lastBucketPartial: boolean;
  readonly series: readonly TimeseriesSeries[];
  readonly omittedSeries: number;
  readonly summary: Record<string, unknown>;
  readonly query: QuerySummary | null;
  readonly cache?: CacheSummary | undefined;
  readonly warnings: readonly { readonly code: string; readonly message: string }[];
  readonly metaMissing: boolean;
}

export interface TimeseriesViewProps {
  readonly payload: TimeseriesViewPayload;
  readonly loading: boolean;
  readonly reloadError?: string | null | undefined;
  readonly themeVersion: number;
  readonly onReload: (next: {
    readonly days: number;
    readonly interval: "hour" | "day" | "week";
  }) => void;
}

const METRIC_LABELS: Record<TimeseriesViewPayload["metric"], string> = {
  active_users: "Active Users",
  events: "Events",
  revenue: "Revenue (USD)",
};

const INTERVAL_ADVERBS: Record<TimeseriesViewPayload["interval"], string> = {
  hour: "hourly",
  day: "daily",
  week: "weekly",
};

export function TimeseriesView({
  payload,
  loading,
  reloadError,
  themeVersion,
  onReload,
}: TimeseriesViewProps) {
  const [viewMode, setViewMode] = useState<"chart" | "table">("chart");
  const [selectedSeries, setSelectedSeries] = useState<string>("__all__");

  useEffect(() => {
    if (selectedSeries !== "__all__" && !payload.series.some((s) => s.name === selectedSeries)) {
      setSelectedSeries("__all__");
    }
  }, [payload.series, selectedSeries]);

  const visibleSeries = useMemo(() => {
    if (selectedSeries === "__all__") return payload.series;
    const match = payload.series.find((s) => s.name === selectedSeries);
    return match ? [match] : payload.series;
  }, [payload.series, selectedSeries]);

  const activeSummary = useMemo(() => {
    if (selectedSeries === "__all__") return payload.summary;
    const focused = payload.series.find((s) => s.name === selectedSeries);
    if (!focused) return payload.summary;
    const vals = focused.values;
    const completed = vals.slice(0, Math.max(0, vals.length - 1));
    const latestCompleted = completed.length > 0 ? (completed[completed.length - 1] ?? 0) : null;
    const prevCompleted = completed.length > 1 ? (completed[completed.length - 2] ?? 0) : null;
    const deltaPct =
      latestCompleted !== null && prevCompleted !== null && prevCompleted !== 0
        ? Number((((latestCompleted - prevCompleted) / Math.abs(prevCompleted)) * 100).toFixed(1))
        : null;
    const total = payload.additive
      ? Number(vals.reduce((a, b) => a + b, 0).toFixed(payload.metric === "revenue" ? 2 : 0))
      : null;
    const avgCompleted =
      completed.length > 0
        ? Number((completed.reduce((a, b) => a + b, 0) / completed.length).toFixed(1))
        : null;
    return {
      additive: payload.additive,
      total,
      avg_completed: avgCompleted,
      peak: vals.length > 0 ? Math.max(...vals) : 0,
      latest_completed: latestCompleted,
      delta_pct: deltaPct,
      current_partial: vals[vals.length - 1] ?? 0,
    };
  }, [payload.summary, payload.series, payload.additive, payload.metric, selectedSeries]);

  const model: CartesianModel = useMemo(
    () => ({
      kind: "cartesian",
      labels: payload.buckets,
      datasets: visibleSeries.map((s, idx) => ({
        label: s.name,
        values: s.values,
        color: PALETTE[idx % PALETTE.length] as string,
      })),
      stacked: false,
      fill: visibleSeries.length === 1,
      horizontal: false,
    }),
    [payload.buckets, visibleSeries],
  );

  const summary = activeSummary;
  const fmt = (v: unknown) => (typeof v === "number" ? formatMetricValue(v, payload.yFormat) : "—");
  const deltaStr =
    typeof summary.delta_pct === "number"
      ? `${summary.delta_pct > 0 ? "+" : ""}${summary.delta_pct}% vs prior ${payload.interval}`
      : undefined;

  const title = payload.eventName
    ? `${METRIC_LABELS[payload.metric]} · ${payload.eventName}`
    : METRIC_LABELS[payload.metric];

  return (
    <div class="shell">
      <div class="header">
        <div>
          <h1 class="title">{title}</h1>
          <p class="subtitle">
            {payload.projectId ? `Project: ${payload.projectId} · ` : ""}
            Last {payload.days}d · {INTERVAL_ADVERBS[payload.interval]} (UTC)
            {payload.breakdownBy ? ` · by ${payload.breakdownBy}` : ""}
            {payload.mergeIdentity ? " · identity merged" : ""}
          </p>
        </div>
        <div class="toolbar">
          {([7, 30, 90] as const).map((d) => (
            <button
              key={d}
              type="button"
              disabled={loading}
              class={payload.days === d ? "btn btn-active" : "btn"}
              onClick={() =>
                onReload({
                  days: d,
                  interval: d > 14 && payload.interval === "hour" ? "day" : payload.interval,
                })
              }
            >
              {d}d
            </button>
          ))}
          {(["day", "week"] as const).map((iv) => (
            <button
              key={iv}
              type="button"
              disabled={loading}
              class={payload.interval === iv ? "btn btn-active" : "btn"}
              onClick={() => onReload({ days: payload.days, interval: iv })}
            >
              {iv}
            </button>
          ))}
          <button
            type="button"
            class={viewMode === "chart" ? "btn btn-active" : "btn"}
            onClick={() => setViewMode("chart")}
          >
            Chart
          </button>
          <button
            type="button"
            class={viewMode === "table" ? "btn btn-active" : "btn"}
            onClick={() => setViewMode("table")}
          >
            Table
          </button>
        </div>
      </div>

      {reloadError && <div class="banner banner-error">Reload failed: {reloadError}</div>}

      {payload.metaMissing && (
        <div class="banner banner-warn">
          Host omitted UI metadata; rendering baseline time-series from tool output.
        </div>
      )}

      {payload.warnings.map((w, i) => (
        <div key={i} class="banner banner-warn">
          {w.message}
        </div>
      ))}

      {"latest_completed" in summary && (
        <div class="kpi-grid">
          {payload.additive && typeof summary.total === "number" ? (
            <div class="kpi-card">
              <div class="kpi-label">Total ({payload.days}d)</div>
              <div class="kpi-value">{fmt(summary.total)}</div>
            </div>
          ) : (
            <div class="kpi-card">
              <div class="kpi-label">Avg / completed {payload.interval}</div>
              <div class="kpi-value">{fmt(summary.avg_completed)}</div>
            </div>
          )}
          <div class="kpi-card">
            <div class="kpi-label">Latest completed</div>
            <div class="kpi-value">{fmt(summary.latest_completed)}</div>
            {deltaStr && <div class="kpi-delta">{deltaStr}</div>}
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Peak ({payload.interval})</div>
            <div class="kpi-value">{fmt(summary.peak)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Current (partial UTC)</div>
            <div class="kpi-value">{fmt(summary.current_partial)}</div>
          </div>
        </div>
      )}

      {payload.series.length > 1 && (
        <div class="toolbar">
          <button
            type="button"
            class={selectedSeries === "__all__" ? "btn btn-active" : "btn"}
            onClick={() => setSelectedSeries("__all__")}
          >
            All ({payload.series.length})
          </button>
          {payload.series.map((s) => (
            <button
              key={s.name}
              type="button"
              class={selectedSeries === s.name ? "btn btn-active" : "btn"}
              onClick={() => setSelectedSeries(s.name)}
            >
              {s.name}
            </button>
          ))}
        </div>
      )}

      {payload.buckets.length === 0 ? (
        <div class="empty-state">No data in this window.</div>
      ) : viewMode === "chart" ? (
        <ChartCanvas
          model={model}
          chartType={visibleSeries.length === 1 ? "area" : "line"}
          yFormat={payload.yFormat}
          ariaLabel={`${title} time-series chart`}
          themeVersion={themeVersion}
        />
      ) : (
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Bucket (UTC)</th>
                {visibleSeries.map((s) => (
                  <th key={s.name}>{s.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {payload.buckets.map((bucket, bi) => (
                <tr key={bucket}>
                  <td>
                    {bucket}
                    {payload.lastBucketPartial && bi === payload.buckets.length - 1
                      ? " (partial)"
                      : ""}
                  </td>
                  {visibleSeries.map((s) => (
                    <td key={s.name}>{formatMetricValue(s.values[bi] ?? 0, payload.yFormat)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div class="banner">
        Timestamps are UTC. The final bucket ({payload.buckets[payload.buckets.length - 1] ?? "—"})
        is partial.
        {payload.omittedSeries > 0
          ? ` ${payload.omittedSeries} smaller breakdown series omitted.`
          : ""}
      </div>

      <MetaFooter query={payload.query} cache={payload.cache} />
    </div>
  );
}
