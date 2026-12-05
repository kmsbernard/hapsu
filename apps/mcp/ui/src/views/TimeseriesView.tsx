/**
 * Chat-native interactive time-series view for `metric_timeseries`.
 *
 * - Partial final UTC bucket renders dashed + hollow point with area fill stopped at the last
 *   completed bucket (no false "cliff to zero" outage visual).
 * - Single color-coded HTML legend with stable colors keyed to `payload.series` index.
 * - Borderless 3-stat strip + segmented controls (including dynamic non-preset range/interval)
 *   + optional Lines/Stacked toggle for additive multi-series breakdowns.
 */

import { useEffect, useMemo, useState } from "preact/hooks";
import {
  type CartesianModel,
  formatExactMetricValue,
  formatMetricValue,
  paletteColor,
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
  readonly loadingLabel?: string | null | undefined;
  readonly reloadError?: string | null | undefined;
  readonly isDark: boolean;
  readonly themeVersion: number;
  readonly onReload: (next: {
    readonly days: number;
    readonly interval: "hour" | "day" | "week";
  }) => void;
}

const METRIC_LABELS: Record<TimeseriesViewPayload["metric"], string> = {
  active_users: "Active users",
  events: "Events",
  revenue: "Revenue (USD)",
};

const INTERVAL_ADVERBS: Record<TimeseriesViewPayload["interval"], string> = {
  hour: "hourly",
  day: "daily",
  week: "weekly",
};

function computeSummaryForValues(
  vals: readonly number[],
  additive: boolean,
  metric: TimeseriesViewPayload["metric"],
  lastPartial: boolean,
): Record<string, unknown> {
  const completedCount = lastPartial ? Math.max(0, vals.length - 1) : vals.length;
  const completed = vals.slice(0, completedCount);
  const latestCompleted = completed.length > 0 ? (completed[completed.length - 1] ?? 0) : null;
  const prevCompleted = completed.length > 1 ? (completed[completed.length - 2] ?? 0) : null;
  const deltaPct =
    latestCompleted !== null && prevCompleted !== null && prevCompleted !== 0
      ? Number((((latestCompleted - prevCompleted) / Math.abs(prevCompleted)) * 100).toFixed(1))
      : null;
  const total = additive
    ? Number(vals.reduce((a, b) => a + b, 0).toFixed(metric === "revenue" ? 2 : 0))
    : null;
  const avgCompleted =
    completed.length > 0
      ? Number((completed.reduce((a, b) => a + b, 0) / completed.length).toFixed(1))
      : null;
  return {
    additive,
    total,
    avg_completed: avgCompleted,
    peak: vals.length > 0 ? Math.max(...vals) : 0,
    latest_completed: latestCompleted,
    delta_pct: deltaPct,
  };
}

export function TimeseriesView({
  payload,
  loading,
  loadingLabel,
  reloadError,
  isDark,
  themeVersion,
  onReload,
}: TimeseriesViewProps) {
  const [viewMode, setViewMode] = useState<"chart" | "table">("chart");
  const [selectedSeries, setSelectedSeries] = useState<string>("__all__");
  const [stacked, setStacked] = useState(false);

  useEffect(() => {
    if (selectedSeries !== "__all__" && !payload.series.some((s) => s.name === selectedSeries)) {
      setSelectedSeries("__all__");
    }
  }, [payload.series, selectedSeries]);

  useEffect(() => {
    if (!payload.additive || payload.series.length <= 1) setStacked(false);
  }, [payload.additive, payload.series.length]);

  // Assign colors from original `payload.series` index so focusing a series never changes its color.
  const coloredSeries = useMemo(
    () =>
      payload.series.map((s, origIdx) => {
        const completedIdx = payload.lastBucketPartial
          ? Math.max(0, s.values.length - 2)
          : s.values.length - 1;
        return {
          ...s,
          color: paletteColor(origIdx, isDark),
          latestVal: completedIdx >= 0 ? (s.values[completedIdx] ?? 0) : 0,
        };
      }),
    [payload.series, payload.lastBucketPartial, isDark],
  );

  const visibleSeries = useMemo(() => {
    if (selectedSeries === "__all__") return coloredSeries;
    const match = coloredSeries.find((s) => s.name === selectedSeries);
    return match ? [match] : coloredSeries;
  }, [coloredSeries, selectedSeries]);

  const isStacked = stacked && payload.additive && visibleSeries.length > 1;

  const activeSummary = useMemo(() => {
    if (selectedSeries === "__all__") return payload.summary;
    const focused = payload.series.find((s) => s.name === selectedSeries);
    if (!focused) return payload.summary;
    return computeSummaryForValues(
      focused.values,
      payload.additive,
      payload.metric,
      payload.lastBucketPartial,
    );
  }, [
    payload.summary,
    payload.series,
    payload.additive,
    payload.metric,
    payload.lastBucketPartial,
    selectedSeries,
  ]);

  const model: CartesianModel = useMemo(
    () => ({
      kind: "cartesian",
      labels: payload.buckets,
      datasets: visibleSeries.map((s) => ({
        label: s.name,
        values: s.values,
        color: s.color,
      })),
      stacked: isStacked,
      fill: visibleSeries.length === 1 || isStacked,
      horizontal: false,
    }),
    [payload.buckets, visibleSeries, isStacked],
  );

  const rangeOptions = useMemo(() => {
    const base = [7, 30, 90];
    if (!base.includes(payload.days)) base.push(payload.days);
    return base.sort((a, b) => a - b);
  }, [payload.days]);

  const intervalOptions = useMemo(() => {
    const base: ("hour" | "day" | "week")[] = ["day", "week"];
    if (payload.interval === "hour") base.unshift("hour");
    return base;
  }, [payload.interval]);

  const fmt = (v: unknown) => (typeof v === "number" ? formatMetricValue(v, payload.yFormat) : "—");
  const exact = (v: unknown) =>
    typeof v === "number" ? formatExactMetricValue(v, payload.yFormat) : undefined;

  const deltaNum = typeof activeSummary.delta_pct === "number" ? activeSummary.delta_pct : null;
  const deltaClass =
    deltaNum === null
      ? "stat-delta"
      : deltaNum > 0
        ? "stat-delta stat-delta-up"
        : deltaNum < 0
          ? "stat-delta stat-delta-down"
          : "stat-delta";
  const deltaText =
    deltaNum === null
      ? null
      : `${deltaNum > 0 ? "▲" : deltaNum < 0 ? "▼" : ""}${Math.abs(deltaNum)}%`;

  const title = payload.eventName
    ? `${METRIC_LABELS[payload.metric]} · ${payload.eventName}`
    : METRIC_LABELS[payload.metric];

  const scopeParts = [
    payload.projectId,
    `${INTERVAL_ADVERBS[payload.interval]} (UTC)`,
    payload.breakdownBy ? `by ${payload.breakdownBy}` : null,
    payload.mergeIdentity ? "identity merged" : null,
  ].filter(Boolean);

  return (
    <div class="shell">
      <div class="header">
        <div>
          <h1 class="title">{title}</h1>
          <p class="subtitle">{scopeParts.join(" · ")}</p>
        </div>
        <div class="toolbar">
          <fieldset class="seg-group" aria-label="Time range">
            {rangeOptions.map((d) => (
              <button
                key={d}
                type="button"
                disabled={loading}
                class={payload.days === d ? "seg-btn seg-btn-active" : "seg-btn"}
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
          </fieldset>
          <fieldset class="seg-group" aria-label="Interval">
            {intervalOptions.map((iv) => (
              <button
                key={iv}
                type="button"
                disabled={loading}
                class={payload.interval === iv ? "seg-btn seg-btn-active" : "seg-btn"}
                onClick={() => onReload({ days: payload.days, interval: iv })}
              >
                {iv === "hour" ? "Hour" : iv === "day" ? "Day" : "Week"}
              </button>
            ))}
          </fieldset>
          {payload.additive && payload.series.length > 1 && viewMode === "chart" && (
            <fieldset class="seg-group" aria-label="Series stacking">
              <button
                type="button"
                class={!stacked ? "seg-btn seg-btn-active" : "seg-btn"}
                onClick={() => setStacked(false)}
              >
                Lines
              </button>
              <button
                type="button"
                class={stacked ? "seg-btn seg-btn-active" : "seg-btn"}
                onClick={() => setStacked(true)}
              >
                Stacked
              </button>
            </fieldset>
          )}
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

      <div class={loading ? "is-loading" : undefined}>
        {"latest_completed" in activeSummary && (
          <div class="stat-strip" style="margin-bottom: 10px;">
            {payload.additive && typeof activeSummary.total === "number" ? (
              <div class="stat-item">
                <div class="stat-val" title={exact(activeSummary.total)}>
                  {fmt(activeSummary.total)}
                </div>
                <div class="stat-label">total ({payload.days}d)</div>
              </div>
            ) : (
              <div class="stat-item">
                <div class="stat-val" title={exact(activeSummary.avg_completed)}>
                  {fmt(activeSummary.avg_completed)}
                </div>
                <div class="stat-label">avg / {payload.interval}</div>
              </div>
            )}
            <div class="stat-item">
              <div class="stat-val-row">
                <span class="stat-val" title={exact(activeSummary.latest_completed)}>
                  {fmt(activeSummary.latest_completed)}
                </span>
                {deltaText && <span class={deltaClass}>{deltaText}</span>}
              </div>
              <div class="stat-label">last {payload.interval}</div>
            </div>
            {payload.additive ? (
              <div class="stat-item">
                <div class="stat-val" title={exact(activeSummary.avg_completed)}>
                  {fmt(activeSummary.avg_completed)}
                </div>
                <div class="stat-label">avg / {payload.interval}</div>
              </div>
            ) : (
              <div class="stat-item">
                <div class="stat-val" title={exact(activeSummary.peak)}>
                  {fmt(activeSummary.peak)}
                </div>
                <div class="stat-label">peak ({payload.interval})</div>
              </div>
            )}
          </div>
        )}

        {coloredSeries.length > 1 && (
          <div class="legend-bar" style="margin-bottom: 8px;">
            <button
              type="button"
              class={
                selectedSeries === "__all__" ? "legend-chip legend-chip-active" : "legend-chip"
              }
              onClick={() => setSelectedSeries("__all__")}
            >
              All ({coloredSeries.length})
            </button>
            {coloredSeries.map((s) => {
              const active = selectedSeries === s.name;
              const dim = selectedSeries !== "__all__" && !active;
              return (
                <button
                  key={s.name}
                  type="button"
                  class={`legend-chip${active ? " legend-chip-active" : ""}${dim ? " legend-chip-dim" : ""}`}
                  title={`${s.name}: ${formatExactMetricValue(s.latestVal, payload.yFormat)} last ${payload.interval}`}
                  onClick={() => setSelectedSeries(active ? "__all__" : s.name)}
                >
                  <span class="legend-dot" style={{ background: s.color }} />
                  <span>{s.name}</span>
                  <span class="legend-val">{formatMetricValue(s.latestVal, payload.yFormat)}</span>
                </button>
              );
            })}
            {payload.omittedSeries > 0 && (
              <span class="legend-val">+{payload.omittedSeries} not shown</span>
            )}
          </div>
        )}

        {payload.buckets.length === 0 ? (
          <div class="empty-state">No data in the last {payload.days}d.</div>
        ) : viewMode === "chart" ? (
          <ChartCanvas
            model={model}
            chartType={visibleSeries.length === 1 || isStacked ? "area" : "line"}
            yFormat={payload.yFormat}
            ariaLabel={`${title} time-series chart`}
            themeVersion={themeVersion}
            partialLastBucket={payload.lastBucketPartial}
            interval={payload.interval}
            showTotalInTooltip={payload.additive}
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
                      <td
                        key={s.name}
                        title={formatExactMetricValue(s.values[bi] ?? 0, payload.yFormat)}
                      >
                        {formatMetricValue(s.values[bi] ?? 0, payload.yFormat)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <MetaFooter
        query={payload.query}
        cache={payload.cache}
        loadingLabel={loading ? loadingLabel : null}
        dataToggle={
          payload.buckets.length > 0
            ? {
                active: viewMode === "table",
                label: viewMode === "table" ? "Chart" : "Data",
                onToggle: () => setViewMode((v) => (v === "chart" ? "table" : "chart")),
              }
            : undefined
        }
      />
    </div>
  );
}
