/**
 * Generic chart view for `render_chart`.
 * Renders Chart.js charts (line, bar, stacked_bar, area, heatmap), KPI grids, and data tables
 * with a built-in Chart/Table accessibility toggle.
 */

import { useMemo, useState } from "preact/hooks";
import {
  type ChartSpec,
  cellToLabel,
  formatMetricValue,
  type KpiCard,
  prepareChartData,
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
  readonly uiTruncated: boolean;
  readonly sourceSql?: string | undefined;
  readonly query: QuerySummary | null;
  readonly cache?: CacheSummary | undefined;
  readonly warnings: readonly { readonly code: string; readonly message: string }[];
  readonly metaMissing: boolean;
}

export function ChartView({
  payload,
  themeVersion,
}: {
  readonly payload: ChartViewPayload;
  readonly themeVersion: number;
}) {
  const { spec, columns, rows } = payload;
  const canPlot =
    spec.chart_type !== "table" &&
    spec.chart_type !== "kpi" &&
    columns.length > 0 &&
    rows.length > 0;
  const [viewMode, setViewMode] = useState<"chart" | "table">(canPlot ? "chart" : "table");

  const prepared = useMemo(() => prepareChartData(spec, columns, rows), [spec, columns, rows]);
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

  return (
    <div class="shell">
      <div class="header">
        <div>
          <h1 class="title">{spec.title}</h1>
          {spec.subtitle && <p class="subtitle">{spec.subtitle}</p>}
        </div>
        <div class="toolbar">
          {payload.dataSource === "assistant_provided" ? (
            <span class="badge badge-warn">Data provided by assistant</span>
          ) : (
            <span class="badge badge-accent">Verified Basin SQL</span>
          )}
          {canPlot && (
            <>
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
                Table ({rows.length})
              </button>
            </>
          )}
        </div>
      </div>

      {payload.metaMissing && (
        <div class="banner banner-warn">
          Full UI metadata was not forwarded by the host; rendering baseline view from tool output.
        </div>
      )}

      {payload.warnings.map((w, i) => (
        <div key={i} class="banner banner-warn">
          {w.message}
        </div>
      ))}

      {kpiCards.length > 0 ? (
        <div class="kpi-grid">
          {kpiCards.map((kpi, i) => (
            <div key={i} class="kpi-card">
              <div class="kpi-label">{kpi.label}</div>
              <div class="kpi-value">{kpi.value}</div>
              {kpi.delta && <div class="kpi-delta">{kpi.delta}</div>}
            </div>
          ))}
        </div>
      ) : spec.chart_type === "kpi" ? (
        <div class="empty-state">No KPI values returned for this chart.</div>
      ) : null}

      {spec.chart_type !== "kpi" &&
        (rows.length === 0 ? (
          <div class="empty-state">No rows returned for this chart.</div>
        ) : !showTable ? (
          <ChartCanvas
            model={prepared}
            chartType={
              spec.chart_type === "line" ||
              spec.chart_type === "bar" ||
              spec.chart_type === "stacked_bar" ||
              spec.chart_type === "area" ||
              spec.chart_type === "heatmap"
                ? spec.chart_type
                : "bar"
            }
            yFormat={yFormat}
            ariaLabel={`${spec.title} (${spec.chart_type} chart)`}
            themeVersion={themeVersion}
          />
        ) : (
          <div class="table-wrap">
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

      <MetaFooter query={payload.query} cache={payload.cache} unverifiedSql={payload.sourceSql} />
    </div>
  );
}
