/**
 * Pure Preact DOM conversion funnel view for `funnel`.
 *
 * Replaces the duplicated Chart.js horizontal bar + table with one compact, selectable,
 * width-independent visual: headline conversion rate, proportional step bars with previous-step
 * ghost tracks, and inline step-to-step continuation/drop-off connectors (~250 px tall).
 */

import { useMemo, useState } from "preact/hooks";
import { formatExactMetricValue, formatMetricValue } from "../../../src/ui/transforms.ts";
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
  readonly loadingLabel?: string | null | undefined;
  readonly reloadError?: string | null | undefined;
  readonly onReload: (days: number) => void;
}

export function FunnelView({
  payload,
  loading,
  loadingLabel,
  reloadError,
  onReload,
}: FunnelViewProps) {
  const [showData, setShowData] = useState(false);

  const rangeOptions = useMemo(() => {
    const base = [7, 30, 90];
    if (!base.includes(payload.days)) base.push(payload.days);
    return base.sort((a, b) => a - b);
  }, [payload.days]);

  const first = payload.steps[0];
  const last = payload.steps[payload.steps.length - 1];
  const entered = first?.users ?? 0;
  const converted = last?.users ?? 0;

  const scopeParts = [
    payload.projectId,
    `last ${payload.days}d (UTC)`,
    payload.conversionWindowHours
      ? `within ${payload.conversionWindowHours}h of step 1`
      : `any time within ${payload.days}d`,
    payload.mergeIdentity ? "identity merged" : "raw distinct_id",
  ].filter(Boolean);

  return (
    <div class="shell">
      <div class="header">
        <div>
          <h1 class="title">Conversion funnel</h1>
          <p class="subtitle">{scopeParts.join(" · ")}</p>
        </div>
        <fieldset class="seg-group" aria-label="Time range">
          {rangeOptions.map((d) => (
            <button
              key={d}
              type="button"
              disabled={loading || payload.rawSteps.length < 2}
              class={payload.days === d ? "seg-btn seg-btn-active" : "seg-btn"}
              onClick={() => onReload(d)}
            >
              {d}d
            </button>
          ))}
        </fieldset>
      </div>

      {reloadError && <div class="banner banner-error">Reload failed: {reloadError}</div>}

      {payload.warnings.map((w, i) => (
        <div key={i} class="banner banner-warn">
          {w.message}
        </div>
      ))}

      <div class={loading ? "is-loading" : undefined}>
        {payload.steps.length === 0 ? (
          <div class="empty-state">No funnel steps available.</div>
        ) : showData ? (
          <div class="table-wrap-auto">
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
                    <td title={formatExactMetricValue(s.users, "number")}>
                      {formatMetricValue(s.users, "number")}
                    </td>
                    <td title={formatExactMetricValue(s.conversion_from_start_pct, "percent")}>
                      {formatMetricValue(s.conversion_from_start_pct, "percent")}
                    </td>
                    <td title={formatExactMetricValue(s.conversion_from_prev_pct, "percent")}>
                      {formatMetricValue(s.conversion_from_prev_pct, "percent")}
                    </td>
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
        ) : (
          <>
            <div class="funnel-headline" style="margin-bottom: 10px;">
              <span
                class="funnel-headline-pct"
                title={formatExactMetricValue(payload.overallConversionPct, "percent")}
              >
                {formatMetricValue(payload.overallConversionPct, "percent")}
              </span>
              <span class="funnel-headline-sub">
                converted ·{" "}
                <span title={formatExactMetricValue(converted, "number")}>
                  {formatMetricValue(converted, "number")}
                </span>{" "}
                of{" "}
                <span title={formatExactMetricValue(entered, "number")}>
                  {formatMetricValue(entered, "number")}
                </span>{" "}
                users
              </span>
            </div>

            <div class="funnel-list">
              {payload.steps.map((s, idx) => {
                const prev = idx > 0 ? payload.steps[idx - 1] : null;
                const prevPct = prev ? prev.conversion_from_start_pct : s.conversion_from_start_pct;
                const fillWidth =
                  s.users > 0 ? `max(2px, ${Math.min(100, s.conversion_from_start_pct)}%)` : "0%";
                const prevWidth =
                  prev && prev.users > 0 ? `max(2px, ${Math.min(100, prevPct)}%)` : "0%";
                const showRawEvent =
                  s.label.toLowerCase().replaceAll(" ", "_") !== s.event_name.toLowerCase();

                return (
                  <div key={s.step}>
                    {idx > 0 && (
                      <div class="funnel-connector">
                        ↓{" "}
                        <span title={formatExactMetricValue(s.conversion_from_prev_pct, "percent")}>
                          {formatMetricValue(s.conversion_from_prev_pct, "percent")}
                        </span>{" "}
                        continued ·{" "}
                        <span title={formatExactMetricValue(s.drop_off_users, "number")}>
                          {formatMetricValue(s.drop_off_users, "number")}
                        </span>{" "}
                        dropped
                      </div>
                    )}
                    <div class="funnel-step">
                      <div class="funnel-step-head">
                        <div class="funnel-step-left">
                          <span class="funnel-step-num">{s.step}</span>
                          <span class="funnel-step-label" title={s.event_name}>
                            {s.label}
                          </span>
                          {showRawEvent && <span class="funnel-step-event">{s.event_name}</span>}
                        </div>
                        <div class="funnel-step-nums">
                          <span
                            class="funnel-step-users"
                            title={formatExactMetricValue(s.users, "number")}
                          >
                            {formatMetricValue(s.users, "number")}
                          </span>
                          <span
                            class="funnel-step-pct"
                            title={formatExactMetricValue(s.conversion_from_start_pct, "percent")}
                          >
                            {formatMetricValue(s.conversion_from_start_pct, "percent")}
                          </span>
                        </div>
                      </div>
                      <div class="funnel-track" role="presentation">
                        {idx > 0 && <div class="funnel-prev" style={{ width: prevWidth }} />}
                        <div class="funnel-fill" style={{ width: fillWidth }} />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      <MetaFooter
        query={payload.query}
        cache={payload.cache}
        loadingLabel={loading ? loadingLabel : null}
        dataToggle={
          payload.steps.length > 0
            ? {
                active: showData,
                label: showData ? "Funnel" : "Data",
                onToggle: () => setShowData((v) => !v),
              }
            : undefined
        }
      />
    </div>
  );
}
