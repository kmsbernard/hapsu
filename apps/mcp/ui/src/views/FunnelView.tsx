/**
 * Interactive conversion funnel view for `funnel`.
 * Renders a Chart.js horizontal bar chart (`indexAxis: "y"`) plus per-step conversion & drop-off
 * breakdown and range switcher (7d / 30d / 90d).
 */

import { useMemo } from "preact/hooks";
import { type CartesianModel, formatMetricValue, PALETTE } from "../../../src/ui/transforms.ts";
import { ChartCanvas } from "../components/ChartCanvas.tsx";
import { type CacheSummary, MetaFooter, type QuerySummary } from "../components/MetaFooter.tsx";

export interface FunnelStepStat {
  readonly step: number;
  readonly label: string;
  readonly event_name: string;
  readonly event_kind?: string;
  readonly users: number;
  readonly conversion_from_start_pct: number;
  readonly conversion_from_prev_pct: number;
  readonly drop_off_users: number;
  readonly drop_off_pct: number;
}

export interface FunnelRawStep {
  readonly event_name: string;
  readonly event_kind?: string;
  readonly label?: string;
}

export interface FunnelViewPayload {
  readonly projectId: string | null;
  readonly days: number;
  readonly conversionWindowHours: number | null;
  readonly mergeIdentity: boolean;
  readonly overallConversionPct: number;
  readonly steps: readonly FunnelStepStat[];
  readonly rawSteps: readonly FunnelRawStep[];
  readonly query: QuerySummary | null;
  readonly cache?: CacheSummary | undefined;
  readonly warnings: readonly { readonly code: string; readonly message: string }[];
}

export interface FunnelViewProps {
  readonly payload: FunnelViewPayload;
  readonly loading: boolean;
  readonly reloadError?: string | null | undefined;
  readonly themeVersion: number;
  readonly onReload: (days: number) => void;
}

export function FunnelView({
  payload,
  loading,
  reloadError,
  themeVersion,
  onReload,
}: FunnelViewProps) {
  const model: CartesianModel = useMemo(
    () => ({
      kind: "cartesian",
      labels: payload.steps.map((s) => `${s.step}. ${s.label} (${s.conversion_from_start_pct}%)`),
      datasets: [
        {
          label: "Users",
          values: payload.steps.map((s) => s.users),
          color: PALETTE[0],
        },
      ],
      stacked: false,
      fill: false,
      horizontal: true,
    }),
    [payload.steps],
  );

  const first = payload.steps[0];
  const last = payload.steps[payload.steps.length - 1];
  const entered = first?.users ?? 0;
  const converted = last?.users ?? 0;
  const dropped = Math.max(0, entered - converted);

  return (
    <div class="shell">
      <div class="header">
        <div>
          <h1 class="title">Conversion Funnel ({payload.steps.length} steps)</h1>
          <p class="subtitle">
            {payload.projectId ? `Project: ${payload.projectId} · ` : ""}
            Last {payload.days}d (UTC)
            {payload.conversionWindowHours ? ` · ${payload.conversionWindowHours}h window` : ""}
            {payload.mergeIdentity ? " · identity merged" : " · raw distinct_id"}
          </p>
        </div>
        <div class="toolbar">
          {([7, 30, 90] as const).map((d) => (
            <button
              key={d}
              type="button"
              disabled={loading || payload.rawSteps.length < 2}
              class={payload.days === d ? "btn btn-active" : "btn"}
              onClick={() => onReload(d)}
            >
              {d}d
            </button>
          ))}
        </div>
      </div>

      {reloadError && <div class="banner banner-error">Reload failed: {reloadError}</div>}

      {payload.warnings.map((w, i) => (
        <div key={i} class="banner banner-warn">
          {w.message}
        </div>
      ))}

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Overall conversion</div>
          <div class="kpi-value">{formatMetricValue(payload.overallConversionPct, "percent")}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Entered (Step 1)</div>
          <div class="kpi-value">{formatMetricValue(entered, "number")}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Converted (Final)</div>
          <div class="kpi-value">{formatMetricValue(converted, "number")}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Total drop-off</div>
          <div class="kpi-value">{formatMetricValue(dropped, "number")}</div>
        </div>
      </div>

      {payload.steps.length === 0 ? (
        <div class="empty-state">No funnel steps available.</div>
      ) : (
        <>
          <ChartCanvas
            model={model}
            chartType="bar"
            yFormat="number"
            ariaLabel="Conversion funnel horizontal bar chart"
            themeVersion={themeVersion}
          />
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Step</th>
                  <th>Event</th>
                  <th>Users</th>
                  <th>From Step 1</th>
                  <th>From Previous</th>
                  <th>Drop-off</th>
                </tr>
              </thead>
              <tbody>
                {payload.steps.map((s) => (
                  <tr key={s.step}>
                    <td>
                      {s.step}. {s.label}
                    </td>
                    <td>{s.event_name}</td>
                    <td>{formatMetricValue(s.users, "number")}</td>
                    <td>{formatMetricValue(s.conversion_from_start_pct, "percent")}</td>
                    <td>{formatMetricValue(s.conversion_from_prev_pct, "percent")}</td>
                    <td>
                      {s.step === 1
                        ? "—"
                        : `${formatMetricValue(s.drop_off_users, "number")} (${formatMetricValue(s.drop_off_pct, "percent")})`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <MetaFooter query={payload.query} cache={payload.cache} />
    </div>
  );
}
