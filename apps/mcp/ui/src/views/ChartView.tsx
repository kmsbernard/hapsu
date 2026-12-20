/**
 * Generic chart view for `render_chart`.
 *
 * - Heatmap renders as a pure Preact DOM table with in-cell formatted values, automatic log scale
 *   when dynamic range > 50×, explicit `–` for missing rows vs `0` for zero cells, and a 5-step
 *   color scale legend.
 * - Line, area, bar, stacked bar use the borderless `ChartCanvas` + HTML legend.
 * - Only assistant-provided data shows a warning badge (Basin SQL provenance lives in the footer).
 */

import { useMemo, useState } from "preact/hooks";
import {
  type ChartSpec,
  cellToLabel,
  formatExactMetricValue,
  formatMetricValue,
  heatmapIntensity,
  hexToRgba,
  type KpiCard,
  prepareChartData,
  prepareDomHeatmap,
  splitLimitNotice,
  toFiniteNumber,
  type ValueFormat,
} from "../../../src/ui/transforms.ts";
import { ChartCanvas } from "../components/ChartCanvas.tsx";
import { type CacheSummary, MetaFooter, type QuerySummary } from "../components/MetaFooter.tsx";

export interface ChartViewPayload {
  readonly mode: "sql" | "inline";
  readonly dataSource: "basin_sql" | "assistant_provided";
  readonly spec: ChartSpec;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly totalRows: number;
  /** Row limit the SQL ran with (sql mode only); null when the host did not forward ui_meta. */
  readonly limit: number | null;
  readonly uiTruncated: boolean;
  readonly sourceSql?: string | undefined;
  readonly query: QuerySummary | null;
  readonly cache?: CacheSummary | undefined;
  readonly warnings: readonly { readonly code: string; readonly message: string }[];
  readonly metaMissing: boolean;
}

const RAMP_STEPS = [0.1, 0.3, 0.52, 0.74, 0.94] as const;

export function ChartView({
  payload,
  isDark,
  themeVersion,
}: {
  readonly payload: ChartViewPayload;
  readonly isDark: boolean;
  readonly themeVersion: number;
}) {
  const { spec, columns, rows } = payload;
  const canPlot =
    spec.chart_type !== "table" &&
    spec.chart_type !== "kpi" &&
    columns.length > 0 &&
    rows.length > 0;
  const [viewMode, setViewMode] = useState<"chart" | "table">(canPlot ? "chart" : "table");

  const prepared = useMemo(
    () => prepareChartData(spec, columns, rows, isDark),
    [spec, columns, rows, isDark],
  );
  const domHeatmap = useMemo(
    () => (prepared.kind === "heatmap" ? prepareDomHeatmap(prepared) : null),
    [prepared],
  );

  const yFormat: ValueFormat = spec.y_format ?? "number";
  const showTable =
    spec.chart_type === "table" || viewMode === "table" || prepared.kind === "table";

  // When chart_type === "kpi" has SQL/inline rows without explicit `kpis`, derive KPI cards from row 0.
  const kpiCards: readonly KpiCard[] = useMemo(() => {
    if (spec.kpis && spec.kpis.length > 0) return spec.kpis;
    if (spec.chart_type !== "kpi" || columns.length === 0 || rows.length === 0) return [];
    const first = rows[0] ?? [];
    return columns.map((col, idx) => {
      const cell = first[idx];
      const num = toFiniteNumber(cell);
      return {
        label: col,
        value: num !== null ? formatMetricValue(num, yFormat) : cellToLabel(cell),
      };
    });
  }, [spec.kpis, spec.chart_type, columns, rows, yFormat]);

  const { banners, footerNote } = splitLimitNotice(
    payload.warnings,
    payload.totalRows,
    payload.limit,
  );
  const heatTintHex = isDark ? "#3b82f6" : "#2563eb";
  const hideCellText = (domHeatmap?.xLabels.length ?? 0) > 12;

  return (
    <div class="shell">
      <div class="header">
        <div>
          <h1 class="title">{spec.title}</h1>
          {spec.subtitle && <p class="subtitle">{spec.subtitle}</p>}
        </div>
        {payload.dataSource === "assistant_provided" && (
          <span class="badge badge-warn">Data provided by assistant</span>
        )}
      </div>

      {payload.metaMissing && (
        <div class="banner banner-warn">
          Full UI metadata was not forwarded by the host; rendering baseline view from tool output.
        </div>
      )}

      {banners.map((w, i) => (
        <div key={i} class="banner banner-warn">
          {w.message}
        </div>
      ))}

      {kpiCards.length > 0 ? (
        <div class="stat-strip">
          {kpiCards.map((kpi, i) => (
            <div key={i} class="stat-item">
              <div class="stat-val-row">
                <span class="stat-val">{kpi.value}</span>
                {kpi.delta && <span class="stat-delta">{kpi.delta}</span>}
              </div>
              <div class="stat-label">{kpi.label}</div>
            </div>
          ))}
        </div>
      ) : spec.chart_type === "kpi" ? (
        <div class="empty-state">No KPI values returned for this chart.</div>
      ) : null}

      {spec.chart_type !== "kpi" &&
        (rows.length === 0 ? (
          <div class="empty-state">No rows returned for this chart.</div>
        ) : !showTable && domHeatmap ? (
          <div>
            <div class="hm-wrap">
              <table class="hm-table" aria-label={spec.title}>
                <thead>
                  <tr>
                    <th class="hm-row-head" />
                    {domHeatmap.xLabels.map((x) => (
                      <th key={x}>{x}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {domHeatmap.yLabels.map((y) => {
                    const rowMap = domHeatmap.grid.get(y);
                    return (
                      <tr key={y}>
                        <th class="hm-row-head" scope="row">
                          {y}
                        </th>
                        {domHeatmap.xLabels.map((x) => {
                          const val = rowMap?.get(x);
                          if (val === undefined) {
                            return (
                              <td key={x} class="hm-cell hm-empty" title={`${y} × ${x}: no rows`}>
                                –
                              </td>
                            );
                          }
                          const intensity = heatmapIntensity(val, domHeatmap);
                          const alpha = 0.09 + intensity * 0.82;
                          const lightText = intensity >= 0.55;
                          return (
                            <td
                              key={x}
                              class={lightText ? "hm-cell hm-cell-light" : "hm-cell"}
                              style={{ backgroundColor: hexToRgba(heatTintHex, alpha) }}
                              title={`${y} × ${x}: ${formatExactMetricValue(val, yFormat)}`}
                            >
                              {hideCellText ? "" : formatMetricValue(val, yFormat)}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div class="hm-legend">
              <span>{formatMetricValue(domHeatmap.min, yFormat)}</span>
              <span class="hm-ramp" aria-hidden="true">
                {RAMP_STEPS.map((alpha, i) => (
                  <span
                    key={i}
                    class="hm-swatch"
                    style={{ backgroundColor: hexToRgba(heatTintHex, alpha) }}
                  />
                ))}
              </span>
              <span>{formatMetricValue(domHeatmap.max, yFormat)}</span>
              {domHeatmap.scale === "log" && <span>· log scale</span>}
              {domHeatmap.hasMissing && <span>· – no rows</span>}
            </div>
          </div>
        ) : !showTable && prepared.kind === "cartesian" ? (
          <div>
            {prepared.datasets.length > 1 && (
              <div class="legend-bar" style="margin-bottom: 8px;">
                {prepared.datasets.map((ds) => (
                  <span key={ds.label} class="legend-chip" style="cursor: default;">
                    <span class="legend-dot" style={{ background: ds.color }} />
                    <span>{ds.label}</span>
                  </span>
                ))}
              </div>
            )}
            <ChartCanvas
              model={prepared}
              chartType={
                spec.chart_type === "line" ||
                spec.chart_type === "bar" ||
                spec.chart_type === "stacked_bar" ||
                spec.chart_type === "area"
                  ? spec.chart_type
                  : "bar"
              }
              yFormat={yFormat}
              ariaLabel={`${spec.title} (${spec.chart_type} chart)`}
              themeVersion={themeVersion}
              showTotalInTooltip={spec.chart_type === "stacked_bar"}
            />
          </div>
        ) : (
          <div class="table-wrap-auto">
            <table class="data-table">
              <thead>
                <tr>
                  {columns.map((col, idx) => (
                    <th key={idx}>{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {columns.map((_, cIdx) => (
                      <td key={cIdx}>{cellToLabel(row[cIdx])}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}

      {payload.uiTruncated && (
        <div class="banner">
          Showing {rows.length} of {payload.totalRows} rows (capped to fit viewer transfer budget).
        </div>
      )}

      <MetaFooter
        query={payload.query}
        cache={payload.cache}
        note={footerNote}
        unverifiedSql={payload.sourceSql}
        dataToggle={
          canPlot
            ? {
                active: viewMode === "table",
                label: viewMode === "table" ? "Chart" : `Data (${rows.length})`,
                onToggle: () => setViewMode((v) => (v === "chart" ? "table" : "chart")),
              }
            : undefined
        }
      />
    </div>
  );
}
