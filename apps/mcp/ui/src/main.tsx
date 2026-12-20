/**
 * Hapsu MCP Apps single-file viewer entrypoint.
 *
 * Connects to the MCP Apps host via `@modelcontextprotocol/ext-apps`, synchronizes host theme &
 * CSS variables, parses tool results (supporting both `_meta.hapsu_ui` rich payloads and baseline
 * `content[0].text` fallback), and routes to the appropriate view by `tool`.
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  getDocumentTheme,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  appendTimelineEvents,
  type ChartSpec,
  parseTsv,
  type TimelineEvent,
} from "../../src/ui/transforms.ts";
import type { CacheSummary, QuerySummary } from "./components/MetaFooter.tsx";
import "./styles.css";
import { ChartView, type ChartViewPayload } from "./views/ChartView.tsx";
import {
  type FunnelRawStep,
  type FunnelStepStat,
  FunnelView,
  type FunnelViewPayload,
} from "./views/FunnelView.tsx";
import {
  type LinkedIdentity,
  TimelineView,
  type TimelineViewPayload,
} from "./views/TimelineView.tsx";
import {
  type TimeseriesSeries,
  TimeseriesView,
  type TimeseriesViewPayload,
} from "./views/TimeseriesView.tsx";

const SUPPORTED_UI_VERSION = 1;

interface EnvelopeBase {
  readonly ok: boolean;
  readonly tool?: string;
  readonly format?: "rows" | "tsv";
  readonly columns?: readonly string[];
  readonly rows?: readonly (readonly unknown[])[];
  readonly tsv?: string;
  readonly data?: Record<string, unknown>;
  readonly warnings?: readonly { readonly code: string; readonly message: string }[];
  readonly query?: QuerySummary | null;
  readonly prior_queries?: readonly QuerySummary[];
  readonly cache?: CacheSummary;
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly hint?: string;
  };
}

type ViewState =
  | { readonly kind: "waiting" }
  | {
      readonly kind: "error";
      readonly code: string;
      readonly message: string;
      readonly hint?: string | undefined;
    }
  | { readonly kind: "chart"; readonly payload: ChartViewPayload }
  | { readonly kind: "timeline"; readonly payload: TimelineViewPayload }
  | { readonly kind: "timeseries"; readonly payload: TimeseriesViewPayload }
  | { readonly kind: "funnel"; readonly payload: FunnelViewPayload }
  | { readonly kind: "unsupported"; readonly message: string };

function extractEnvelope(result: {
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
}): EnvelopeBase | null {
  const first = result.content?.find(
    (item) => item.type === "text" && typeof item.text === "string",
  );
  if (!first?.text) return null;
  try {
    const parsed = JSON.parse(first.text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as EnvelopeBase) : null;
  } catch {
    return null;
  }
}

function buildChartPayload(
  envelope: EnvelopeBase,
  uiMeta: Record<string, unknown> | undefined,
  lastInput: Record<string, unknown> | null,
): ViewState {
  if (uiMeta && typeof uiMeta.v === "number" && uiMeta.v !== SUPPORTED_UI_VERSION) {
    return {
      kind: "unsupported",
      message: `Viewer supports UI payload v${SUPPORTED_UI_VERSION}, received v${uiMeta.v}.`,
    };
  }

  const data = envelope.data ?? {};
  const spec = (uiMeta?.spec ?? data.chart ?? lastInput) as ChartSpec | undefined;
  if (!spec || typeof spec.title !== "string" || typeof spec.chart_type !== "string") {
    return { kind: "error", code: "invalid_payload", message: "Missing chart specification." };
  }

  const metaColumns = Array.isArray(uiMeta?.columns) ? (uiMeta.columns as string[]) : undefined;
  const metaRows = Array.isArray(uiMeta?.rows) ? (uiMeta.rows as unknown[][]) : undefined;
  const inputColumns = Array.isArray(lastInput?.columns) ? (lastInput.columns as string[]) : [];
  const inputRows = Array.isArray(lastInput?.rows) ? (lastInput.rows as unknown[][]) : [];

  const mode = (uiMeta?.mode ?? data.mode ?? (envelope.query ? "sql" : "inline")) as
    | "sql"
    | "inline";
  const columns = metaColumns ?? (mode === "sql" ? (envelope.columns ?? []) : inputColumns);
  const rows = metaRows ?? (mode === "sql" ? (envelope.rows ?? []) : inputRows);

  return {
    kind: "chart",
    payload: {
      mode,
      dataSource:
        (uiMeta?.data_source ?? data.data_source) === "assistant_provided"
          ? "assistant_provided"
          : "basin_sql",
      spec,
      columns,
      rows,
      totalRows: typeof uiMeta?.total_rows === "number" ? uiMeta.total_rows : rows.length,
      limit: typeof uiMeta?.limit === "number" ? uiMeta.limit : null,
      uiTruncated: uiMeta?.ui_truncated === true,
      sourceSql:
        typeof uiMeta?.source_sql === "string"
          ? uiMeta.source_sql
          : typeof lastInput?.source_sql === "string"
            ? lastInput.source_sql
            : undefined,
      query: envelope.query ?? null,
      cache: envelope.cache,
      warnings: envelope.warnings ?? [],
      metaMissing: !uiMeta && mode === "inline" && rows.length === 0 && spec.chart_type !== "kpi",
    },
  };
}

function buildTimelinePayload(
  envelope: EnvelopeBase,
  uiMeta: Record<string, unknown> | undefined,
): ViewState {
  if (uiMeta && typeof uiMeta.v === "number" && uiMeta.v !== SUPPORTED_UI_VERSION) {
    return {
      kind: "unsupported",
      message: `Viewer supports UI payload v${SUPPORTED_UI_VERSION}, received v${uiMeta.v}.`,
    };
  }

  const data = envelope.data ?? {};
  let events: TimelineEvent[];
  let metaMissing = false;

  if (Array.isArray(uiMeta?.events)) {
    events = uiMeta.events as TimelineEvent[];
  } else {
    metaMissing = true;
    const parsed =
      envelope.format === "tsv" && typeof envelope.tsv === "string"
        ? parseTsv(envelope.tsv)
        : { columns: envelope.columns ?? [], rows: envelope.rows ?? [] };
    const idx = (name: string) => parsed.columns.indexOf(name);
    const get = (row: readonly unknown[], name: string): string | null => {
      const i = idx(name);
      const val = i >= 0 ? row[i] : null;
      return val === null || val === undefined ? null : String(val);
    };
    events = parsed.rows.map((row) => ({
      project_id: typeof data.project_id === "string" ? data.project_id : null,
      event_id: get(row, "event_id"),
      occurred_at: get(row, "occurred_at"),
      event_kind: get(row, "event_kind"),
      event_name: get(row, "event_name"),
      view_name: get(row, "view_name"),
      page_path: get(row, "page_path"),
      platform: get(row, "platform"),
      os_name: null,
      app_version: null,
      distinct_id: get(row, "distinct_id"),
      session_id: get(row, "session_id"),
      properties: get(row, "properties"),
      context: get(row, "context"),
    }));
  }

  const linkedIdentities: LinkedIdentity[] = Array.isArray(uiMeta?.linked_identities)
    ? (uiMeta.linked_identities as LinkedIdentity[])
    : Array.isArray(data.distinct_ids)
      ? (data.distinct_ids as string[]).map((d) => ({
          distinct_id: d,
          role: "linked",
          linked_at: null,
        }))
      : [];

  return {
    kind: "timeline",
    payload: {
      inputId: String(uiMeta?.input_id ?? data.input_id ?? ""),
      projectId:
        typeof uiMeta?.project_id === "string"
          ? uiMeta.project_id
          : typeof data.project_id === "string"
            ? data.project_id
            : null,
      personIds: Array.isArray(uiMeta?.person_ids)
        ? (uiMeta.person_ids as string[])
        : Array.isArray(data.person_ids)
          ? (data.person_ids as string[])
          : [],
      linkedIdentities,
      linkedIdentitiesTotal:
        typeof uiMeta?.linked_identities_total === "number"
          ? uiMeta.linked_identities_total
          : linkedIdentities.length,
      days:
        typeof uiMeta?.days === "number"
          ? uiMeta.days
          : typeof data.days === "number"
            ? data.days
            : 7,
      limit: typeof uiMeta?.limit === "number" ? uiMeta.limit : 200,
      eventNames: Array.isArray(uiMeta?.event_names) ? (uiMeta.event_names as string[]) : undefined,
      before: typeof uiMeta?.before === "string" ? uiMeta.before : null,
      nextBefore:
        typeof uiMeta?.next_before === "string"
          ? uiMeta.next_before
          : typeof data.next_before === "string"
            ? data.next_before
            : null,
      moreRows: uiMeta?.more_rows === true || Boolean(data.next_before),
      duplicatesRemoved:
        typeof uiMeta?.duplicates_removed === "number"
          ? uiMeta.duplicates_removed
          : typeof data.duplicates_removed === "number"
            ? data.duplicates_removed
            : 0,
      events,
      totalEvents: typeof uiMeta?.total_events === "number" ? uiMeta.total_events : events.length,
      uiTruncated: uiMeta?.ui_truncated === true,
      query: envelope.query ?? null,
      priorQueries: envelope.prior_queries,
      cache: envelope.cache,
      warnings: envelope.warnings ?? [],
      metaMissing,
    },
  };
}

function buildTimeseriesPayload(
  envelope: EnvelopeBase,
  uiMeta: Record<string, unknown> | undefined,
): ViewState {
  if (uiMeta && typeof uiMeta.v === "number" && uiMeta.v !== SUPPORTED_UI_VERSION) {
    return {
      kind: "unsupported",
      message: `Viewer supports UI payload v${SUPPORTED_UI_VERSION}, received v${uiMeta.v}.`,
    };
  }
  const data = envelope.data ?? {};
  const metric = (uiMeta?.metric ?? data.metric ?? "events") as TimeseriesViewPayload["metric"];
  const interval = (uiMeta?.interval ??
    data.interval ??
    "day") as TimeseriesViewPayload["interval"];

  let buckets: string[];
  let series: TimeseriesSeries[];
  let metaMissing = false;

  if (Array.isArray(uiMeta?.buckets) && Array.isArray(uiMeta?.series)) {
    buckets = uiMeta.buckets as string[];
    series = uiMeta.series as TimeseriesSeries[];
  } else {
    metaMissing = true;
    const parsed =
      envelope.format === "tsv" && typeof envelope.tsv === "string"
        ? parseTsv(envelope.tsv)
        : { columns: envelope.columns ?? [], rows: envelope.rows ?? [] };
    const bucketOrder: string[] = [];
    const bucketSeen = new Set<string>();
    const seriesMap = new Map<string, Map<string, number>>();
    const hasBreakdown = parsed.columns.length >= 3;
    for (const row of parsed.rows) {
      const b = String(row[0] ?? "");
      if (!b) continue;
      if (!bucketSeen.has(b)) {
        bucketSeen.add(b);
        bucketOrder.push(b);
      }
      const sName = hasBreakdown ? String(row[1] ?? "(unknown)") : metric;
      const val = Number(row[hasBreakdown ? 2 : 1] ?? 0);
      let m = seriesMap.get(sName);
      if (!m) {
        m = new Map();
        seriesMap.set(sName, m);
      }
      m.set(b, Number.isFinite(val) ? val : 0);
    }
    buckets = bucketOrder;
    series = [...seriesMap.entries()].map(([name, m]) => ({
      name,
      values: buckets.map((b) => m.get(b) ?? 0),
    }));
  }

  return {
    kind: "timeseries",
    payload: {
      metric,
      interval,
      days:
        typeof uiMeta?.days === "number"
          ? uiMeta.days
          : typeof data.days === "number"
            ? data.days
            : 30,
      projectId:
        typeof uiMeta?.project_id === "string"
          ? uiMeta.project_id
          : typeof data.project_id === "string"
            ? data.project_id
            : null,
      eventName: typeof uiMeta?.event_name === "string" ? uiMeta.event_name : null,
      eventKind: typeof uiMeta?.event_kind === "string" ? uiMeta.event_kind : null,
      breakdownBy:
        typeof uiMeta?.breakdown_by === "string"
          ? uiMeta.breakdown_by
          : typeof data.breakdown_by === "string"
            ? data.breakdown_by
            : null,
      mergeIdentity: uiMeta?.merge_identity === true,
      includeSandbox: uiMeta?.include_sandbox === true,
      additive:
        uiMeta?.additive !== undefined ? uiMeta.additive === true : metric !== "active_users",
      yFormat: metric === "revenue" ? "currency" : "number",
      buckets,
      lastBucketPartial: uiMeta?.last_bucket_partial !== false,
      series,
      omittedSeries: typeof uiMeta?.omitted_series === "number" ? uiMeta.omitted_series : 0,
      summary:
        (uiMeta?.summary as Record<string, unknown> | undefined) ??
        (data.summary as Record<string, unknown> | undefined) ??
        {},
      query: envelope.query ?? null,
      cache: envelope.cache,
      warnings: envelope.warnings ?? [],
      metaMissing,
    },
  };
}

function buildFunnelPayload(
  envelope: EnvelopeBase,
  uiMeta: Record<string, unknown> | undefined,
): ViewState {
  if (uiMeta && typeof uiMeta.v === "number" && uiMeta.v !== SUPPORTED_UI_VERSION) {
    return {
      kind: "unsupported",
      message: `Viewer supports UI payload v${SUPPORTED_UI_VERSION}, received v${uiMeta.v}.`,
    };
  }
  const data = envelope.data ?? {};
  const steps = (
    Array.isArray(uiMeta?.steps) ? uiMeta.steps : Array.isArray(data.steps) ? data.steps : []
  ) as FunnelStepStat[];
  const rawSteps = (
    Array.isArray(uiMeta?.raw_steps)
      ? uiMeta.raw_steps
      : steps.map((s) => ({
          event_name: s.event_name,
          ...(s.event_kind ? { event_kind: s.event_kind } : {}),
          label: s.label,
        }))
  ) as FunnelRawStep[];

  return {
    kind: "funnel",
    payload: {
      projectId:
        typeof uiMeta?.project_id === "string"
          ? uiMeta.project_id
          : typeof data.project_id === "string"
            ? data.project_id
            : null,
      days:
        typeof uiMeta?.days === "number"
          ? uiMeta.days
          : typeof data.days === "number"
            ? data.days
            : 30,
      conversionWindowHours:
        typeof uiMeta?.conversion_window_hours === "number"
          ? uiMeta.conversion_window_hours
          : typeof data.conversion_window_hours === "number"
            ? data.conversion_window_hours
            : null,
      mergeIdentity: uiMeta?.merge_identity !== false && data.merge_identity !== false,
      overallConversionPct:
        typeof uiMeta?.overall_conversion_pct === "number"
          ? uiMeta.overall_conversion_pct
          : typeof data.overall_conversion_pct === "number"
            ? data.overall_conversion_pct
            : 0,
      steps,
      rawSteps,
      query: envelope.query ?? null,
      cache: envelope.cache,
      warnings: envelope.warnings ?? [],
    },
  };
}

function parseResultToState(
  result: {
    readonly content?: readonly { readonly type: string; readonly text?: string }[];
    readonly isError?: boolean;
    readonly _meta?: Record<string, unknown>;
  },
  lastInput: Record<string, unknown> | null,
): ViewState {
  const envelope = extractEnvelope(result);
  if (!envelope) {
    return {
      kind: "error",
      code: "invalid_result",
      message: result.isError ? "Tool execution failed." : "Unrecognized tool output.",
    };
  }
  if (result.isError || !envelope.ok) {
    return {
      kind: "error",
      code: envelope.error?.code ?? "tool_error",
      message: envelope.error?.message ?? "Tool call returned an error.",
      hint: envelope.error?.hint,
    };
  }
  const uiMeta =
    result._meta && typeof result._meta.hapsu_ui === "object" && result._meta.hapsu_ui !== null
      ? (result._meta.hapsu_ui as Record<string, unknown>)
      : undefined;

  if (envelope.tool === "render_chart" || uiMeta?.view === "chart") {
    return buildChartPayload(envelope, uiMeta, lastInput);
  }
  if (envelope.tool === "get_user_timeline" || uiMeta?.view === "timeline") {
    return buildTimelinePayload(envelope, uiMeta);
  }
  if (envelope.tool === "metric_timeseries" || uiMeta?.view === "timeseries") {
    return buildTimeseriesPayload(envelope, uiMeta);
  }
  if (envelope.tool === "funnel" || uiMeta?.view === "funnel") {
    return buildFunnelPayload(envelope, uiMeta);
  }
  return {
    kind: "unsupported",
    message: `No viewer registered for tool "${envelope.tool ?? "unknown"}".`,
  };
}

function applyHostContext(
  ctx: McpUiHostContext | undefined,
  onThemeChange: (dark: boolean) => void,
) {
  if (!ctx) return;
  let themeChanged = false;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    themeChanged = true;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
    themeChanged = true;
  }
  if (themeChanged) onThemeChange(getDocumentTheme() === "dark");
}

function ViewerApp() {
  const [state, setState] = useState<ViewState>({ kind: "waiting" });
  const [loading, setLoading] = useState(false);
  const [loadingLabel, setLoadingLabel] = useState<string | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [isDark, setIsDark] = useState(false);
  const [themeVersion, setThemeVersion] = useState(0);
  const appRef = useRef<App | null>(null);
  const lastInputRef = useRef<Record<string, unknown> | null>(null);

  useEffect(() => {
    const app = new App({ name: "hapsu-viewer", version: "0.1.0" });
    appRef.current = app;
    const onThemeChange = (dark: boolean) => {
      setIsDark(dark);
      setThemeVersion((v) => v + 1);
    };

    // Register all handlers BEFORE app.connect() per MCP Apps spec.
    app.ontoolinput = (params) => {
      if (params.arguments && typeof params.arguments === "object") {
        lastInputRef.current = params.arguments as Record<string, unknown>;
      }
    };

    app.ontoolresult = (params) => {
      setLoading(false);
      setLoadingLabel(null);
      setReloadError(null);
      setState(
        parseResultToState(
          params as {
            content?: readonly { type: string; text?: string }[];
            isError?: boolean;
            _meta?: Record<string, unknown>;
          },
          lastInputRef.current,
        ),
      );
    };

    app.ontoolcancelled = (params) => {
      setLoading(false);
      setLoadingLabel(null);
      setState((prev) =>
        prev.kind === "waiting"
          ? {
              kind: "error",
              code: "cancelled",
              message: params.reason || "Tool execution was cancelled.",
            }
          : prev,
      );
    };

    app.onhostcontextchanged = (ctx) => {
      applyHostContext(ctx, onThemeChange);
    };

    app.onteardown = async () => ({});

    void app
      .connect()
      .then(() => {
        applyHostContext(app.getHostContext(), onThemeChange);
      })
      .catch((err) => {
        setState({
          kind: "error",
          code: "host_connection_failed",
          message: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      appRef.current = null;
    };
  }, []);

  const reloadTimeline = async (next: {
    readonly days: number;
    readonly before?: string | undefined;
  }) => {
    const app = appRef.current;
    if (!app || state.kind !== "timeline" || loading) return;
    const isPaging = Boolean(next.before);
    setLoading(true);
    setLoadingLabel(isPaging ? "Loading older events…" : `Loading ${next.days}d…`);
    setReloadError(null);
    try {
      const p = state.payload;
      const args: Record<string, unknown> = {
        id: p.inputId,
        days: next.days,
        limit: p.limit,
        ...(p.projectId ? { project_id: p.projectId } : {}),
        ...(p.eventNames && p.eventNames.length > 0 ? { event_names: p.eventNames } : {}),
        ...(next.before ? { before: next.before } : {}),
      };
      const res = await app.callServerTool({ name: "get_user_timeline", arguments: args });
      const parsed = parseResultToState(
        res as {
          content?: readonly { type: string; text?: string }[];
          isError?: boolean;
          _meta?: Record<string, unknown>;
        },
        args,
      );
      if (parsed.kind === "error") {
        setReloadError(parsed.message);
      } else if (isPaging && parsed.kind === "timeline") {
        // Append older page below existing events instead of replacing what the user was reading.
        const mergedEvents = appendTimelineEvents(p.events, parsed.payload.events);
        const accumulatedPrior: QuerySummary[] = [
          ...(p.priorQueries ?? []),
          ...(p.query ? [p.query] : []),
          ...(parsed.payload.priorQueries ?? []),
        ];
        setState({
          kind: "timeline",
          payload: {
            ...parsed.payload,
            events: mergedEvents,
            totalEvents: mergedEvents.length,
            before: null,
            duplicatesRemoved: p.duplicatesRemoved + parsed.payload.duplicatesRemoved,
            priorQueries: accumulatedPrior,
          },
        });
      } else {
        setState(parsed);
      }
    } catch (err) {
      setReloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setLoadingLabel(null);
    }
  };

  const reloadTimeseries = async (next: {
    readonly days: number;
    readonly interval: "hour" | "day" | "week";
  }) => {
    const app = appRef.current;
    if (!app || state.kind !== "timeseries" || loading) return;
    setLoading(true);
    setLoadingLabel(`Loading ${next.days}d (${next.interval})…`);
    setReloadError(null);
    try {
      const p = state.payload;
      const args: Record<string, unknown> = {
        metric: p.metric,
        interval: next.interval,
        days: next.days,
        ...(p.projectId ? { project_id: p.projectId } : {}),
        ...(p.eventName ? { event_name: p.eventName } : {}),
        ...(p.eventKind ? { event_kind: p.eventKind } : {}),
        ...(p.breakdownBy ? { breakdown_by: p.breakdownBy } : {}),
        ...(p.mergeIdentity ? { merge_identity: true } : {}),
        ...(p.includeSandbox ? { include_sandbox: true } : {}),
      };
      const res = await app.callServerTool({ name: "metric_timeseries", arguments: args });
      const parsed = parseResultToState(
        res as {
          content?: readonly { type: string; text?: string }[];
          isError?: boolean;
          _meta?: Record<string, unknown>;
        },
        args,
      );
      if (parsed.kind === "error") setReloadError(parsed.message);
      else setState(parsed);
    } catch (err) {
      setReloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setLoadingLabel(null);
    }
  };

  const reloadFunnel = async (days: number) => {
    const app = appRef.current;
    if (!app || state.kind !== "funnel" || loading) return;
    setLoading(true);
    setLoadingLabel(`Loading ${days}d funnel…`);
    setReloadError(null);
    try {
      const p = state.payload;
      const args: Record<string, unknown> = {
        steps: p.rawSteps,
        days,
        merge_identity: p.mergeIdentity,
        ...(p.projectId ? { project_id: p.projectId } : {}),
        ...(p.conversionWindowHours !== null
          ? { conversion_window_hours: p.conversionWindowHours }
          : {}),
      };
      const res = await app.callServerTool({ name: "funnel", arguments: args });
      const parsed = parseResultToState(
        res as {
          content?: readonly { type: string; text?: string }[];
          isError?: boolean;
          _meta?: Record<string, unknown>;
        },
        args,
      );
      if (parsed.kind === "error") setReloadError(parsed.message);
      else setState(parsed);
    } catch (err) {
      setReloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setLoadingLabel(null);
    }
  };

  if (state.kind === "waiting") {
    return (
      <div class="shell">
        <div class="empty-state">Waiting for Hapsu query result…</div>
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <div class="shell">
        <div class="banner banner-error">
          <strong>{state.code}:</strong> {state.message}
          {state.hint ? <div style="margin-top: 4px;">{state.hint}</div> : null}
        </div>
      </div>
    );
  }
  if (state.kind === "unsupported") {
    return (
      <div class="shell">
        <div class="banner banner-warn">{state.message}</div>
      </div>
    );
  }
  if (state.kind === "chart") {
    return <ChartView payload={state.payload} isDark={isDark} themeVersion={themeVersion} />;
  }
  if (state.kind === "timeseries") {
    return (
      <TimeseriesView
        payload={state.payload}
        loading={loading}
        loadingLabel={loadingLabel}
        reloadError={reloadError}
        isDark={isDark}
        themeVersion={themeVersion}
        onReload={reloadTimeseries}
      />
    );
  }
  if (state.kind === "funnel") {
    return (
      <FunnelView
        payload={state.payload}
        loading={loading}
        loadingLabel={loadingLabel}
        reloadError={reloadError}
        onReload={reloadFunnel}
      />
    );
  }
  return (
    <TimelineView
      payload={state.payload}
      loading={loading}
      loadingLabel={loadingLabel}
      reloadError={reloadError}
      onReload={reloadTimeline}
    />
  );
}

const root = document.getElementById("root");
if (root) {
  render(<ViewerApp />, root);
}
