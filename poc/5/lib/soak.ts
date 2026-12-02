import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import {
  collectAnalyticsSnapshot,
  runGuardedBasinSql,
  sqlQuote,
  sqlTimestamp,
} from "./cf-analytics.ts";
import { reconcileBillingWindow } from "./cost-model.ts";
import type {
  BillingReconciliationSummary,
  DailyAnalyticsSnapshot,
  InvoiceReconciliationInput,
} from "./types.ts";

export interface SoakState {
  readonly version: 1;
  readonly instance: string;
  readonly project_id: string;
  readonly run_tag: string;
  readonly started_at: string;
  readonly target_days: number;
  readonly target_events_per_day: number;
  readonly target_total_events: number;
  updated_at: string;
  completed: boolean;
  events_sent: number;
  edges_expected: number;
  output_bytes_estimated: number;
  event_requests: number;
  aux_requests: number;
  failed_requests: number;
  by_sdk_events: Record<string, number>;
  daily_snapshots: DailyAnalyticsSnapshot[];
}

export interface SoakTrafficProfile {
  readonly sdk:
    | "segment-rn"
    | "posthog-rn"
    | "segment-python"
    | "posthog-python"
    | "segment-web"
    | "posthog-web";
  readonly weight: number;
  readonly batchSize: number;
  readonly estimatedOutputBytesPerEvent: number;
}

/**
 * Realistic 6-SDK traffic blend for the 7-day billing reconciliation run
 * (default 200,000 events/day = 1.4M events/week, ~2.1 GB uncompressed, < $1 incremental).
 */
export const DEFAULT_SOAK_TRAFFIC_MIX: readonly SoakTrafficProfile[] = Object.freeze([
  { sdk: "segment-rn", weight: 0.2, batchSize: 10, estimatedOutputBytesPerEvent: 1330 },
  { sdk: "posthog-rn", weight: 0.2, batchSize: 10, estimatedOutputBytesPerEvent: 1425 },
  { sdk: "segment-python", weight: 0.2, batchSize: 25, estimatedOutputBytesPerEvent: 750 },
  { sdk: "posthog-python", weight: 0.2, batchSize: 25, estimatedOutputBytesPerEvent: 1015 },
  { sdk: "segment-web", weight: 0.1, batchSize: 5, estimatedOutputBytesPerEvent: 1530 },
  { sdk: "posthog-web", weight: 0.1, batchSize: 5, estimatedOutputBytesPerEvent: 3215 },
]);

function saveStateAtomic(path: string, state: SoakState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function loadSoakState(path: string): SoakState | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as SoakState;
}

function buildSyntheticBatchRequest(
  profile: SoakTrafficProfile,
  writeKey: string,
  runTag: string,
  seqStart: number,
  nowIso: string,
): {
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
  readonly events: number;
  readonly edges: number;
  readonly estimatedOutputBytes: number;
} {
  const count = profile.batchSize;
  let edges = 0;

  if (profile.sdk.startsWith("segment")) {
    const isServer = profile.sdk === "segment-python";
    const isWeb = profile.sdk === "segment-web";
    const batch = Array.from({ length: count }, (_, i) => {
      const seq = seqStart + i;
      const isIdentify = seq % 50 === 0;
      const userId = `u-${seq % 5000}`;
      const anonId = `a-${seq % 5000}`;
      if (isIdentify) edges++;
      return {
        type: isIdentify ? "identify" : "track",
        ...(isIdentify ? { traits: { plan: "pro" } } : { event: "Order Completed" }),
        userId: isIdentify || seq % 3 !== 0 ? userId : undefined,
        anonymousId: anonId,
        messageId: `${runTag}-${profile.sdk}-${seq}`,
        timestamp: nowIso,
        originalTimestamp: nowIso,
        properties: isIdentify
          ? undefined
          : {
              revenue: 19900,
              currency: "KRW",
              poc5_run_tag: runTag,
              poc5_sdk: profile.sdk,
            },
        context: isServer
          ? { library: { name: "analytics-python", version: "2.4.0" } }
          : isWeb
            ? {
                library: { name: "analytics.js", version: "next-1.84.4" },
                page: {
                  url: "https://example.com/checkout?step=2",
                  path: "/checkout",
                  referrer: "https://ref.example.org/",
                },
              }
            : {
                library: { name: "analytics-react-native", version: "2.24.2" },
                os: { name: "iOS", version: "18.1" },
                app: { version: "1.0.0" },
              },
      };
    });
    const json = JSON.stringify({ writeKey, sentAt: nowIso, batch });
    return {
      path: isServer ? "/v1/batch" : "/v1/b",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        authorization: `Basic ${Buffer.from(`${writeKey}:`).toString("base64")}`,
      },
      body: new Uint8Array(gzipSync(Buffer.from(json, "utf8"))),
      events: count,
      edges,
      estimatedOutputBytes: count * profile.estimatedOutputBytesPerEvent,
    };
  }

  // PostHog batch
  const isServer = profile.sdk === "posthog-python";
  const isWeb = profile.sdk === "posthog-web";
  const batch = Array.from({ length: count }, (_, i) => {
    const seq = seqStart + i;
    const isIdentify = seq % 50 === 0;
    const userId = `u-${seq % 5000}`;
    const anonId = `a-${seq % 5000}`;
    if (isIdentify) edges++;
    const baseProps: Record<string, unknown> = {
      poc5_run_tag: runTag,
      poc5_sdk: profile.sdk,
      $lib: isServer ? "posthog-python" : isWeb ? "web" : "posthog-react-native",
      $lib_version: isServer ? "7.91.4" : isWeb ? "1.455.4" : "4.87.3",
    };
    if (!isServer && !isWeb) {
      baseProps.$os_name = "Android";
      baseProps.$os_version = "16";
      baseProps.$app_version = "1.0.0";
      baseProps.$session_id = `sess-${seq % 500}`;
      baseProps.$is_identified = !isIdentify && seq % 3 !== 0;
    } else if (isWeb) {
      baseProps.$current_url = "https://example.com/checkout?step=2";
      baseProps.$pathname = "/checkout";
      baseProps.$referring_domain = "ref.example.org";
      baseProps.$session_id = `websess-${seq % 500}`;
      baseProps.$os = "Mac OS X";
      baseProps.$os_version = "15.0";
    }
    if (isIdentify) {
      baseProps.$anon_distinct_id = anonId;
      baseProps.$set = { plan: "pro" };
    } else {
      baseProps.revenue = 19900;
      baseProps.currency = "KRW";
    }
    return {
      event: isIdentify ? "$identify" : "order_completed",
      distinct_id: isIdentify || seq % 3 !== 0 ? userId : anonId,
      uuid: randomUUID(),
      timestamp: nowIso,
      properties: baseProps,
    };
  });
  const json = JSON.stringify({ api_key: writeKey, sent_at: nowIso, batch });
  return {
    path: "/batch/",
    headers: {
      "content-type": "application/json",
      "content-encoding": "gzip",
    },
    body: new Uint8Array(gzipSync(Buffer.from(json, "utf8"))),
    events: count,
    edges,
    estimatedOutputBytes: count * profile.estimatedOutputBytesPerEvent,
  };
}

export interface RunSoakOptions {
  readonly stateFile: string;
  readonly instance: string;
  readonly projectId: string;
  readonly ingestUrl: string;
  readonly writeKey: string;
  readonly days?: number;
  readonly eventsPerDay?: number;
  readonly auxCallEveryNBatches?: number;
  readonly tickIntervalMs?: number;
  readonly maxTicks?: number;
  readonly accountId?: string;
  readonly apiToken?: string;
  readonly doNamespaceId?: string | null;
  readonly eventsPipelineId?: string | null;
  readonly edgesPipelineId?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly onProgress?: (state: SoakState) => void;
}

/**
 * Runs (or resumes) the 7-day realistic multi-SDK traffic generator for PoC 5 billing
 * reconciliation. Persists state atomically on every checkpoint so restarts never lose ledger
 * totals, and records UTC-daily Cloudflare GraphQL Analytics snapshots.
 */
export async function runBillingSoak(options: RunSoakOptions): Promise<SoakState> {
  const fetchFn = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const now = options.now ?? (() => Date.now());
  const base = options.ingestUrl.replace(/\/+$/, "");

  const days = options.days ?? 7;
  const eventsPerDay = options.eventsPerDay ?? 200_000;
  const targetTotalEvents = Math.max(1, Math.round(days * eventsPerDay));
  const auxEvery = options.auxCallEveryNBatches ?? 10;

  let state = loadSoakState(options.stateFile);
  if (!state) {
    const startIso = new Date(now()).toISOString();
    state = {
      version: 1,
      instance: options.instance,
      project_id: options.projectId,
      run_tag: `p6soak-${randomUUID().slice(0, 6)}`,
      started_at: startIso,
      target_days: days,
      target_events_per_day: eventsPerDay,
      target_total_events: targetTotalEvents,
      updated_at: startIso,
      completed: false,
      events_sent: 0,
      edges_expected: 0,
      output_bytes_estimated: 0,
      event_requests: 0,
      aux_requests: 0,
      failed_requests: 0,
      by_sdk_events: {},
      daily_snapshots: [],
    };
    saveStateAtomic(options.stateFile, state);
  }

  // Spread target events evenly across the exact wall-clock duration (default 1 tick/min)
  // so batch-size rounding never finishes early and brief outages catch up smoothly.
  const totalDurationMs = days * 86_400_000;
  const tickIntervalMs = options.tickIntervalMs ?? 60_000;
  const startMs = Date.parse(state.started_at);

  let ticksExecuted = 0;
  let lastSnapshotDay =
    state.daily_snapshots.length > 0
      ? state.daily_snapshots[state.daily_snapshots.length - 1]?.date
      : new Date(state.started_at).toISOString().slice(0, 10);

  let mixCursor = 0;

  while (state.events_sent < state.target_total_events) {
    if (options.maxTicks !== undefined && ticksExecuted >= options.maxTicks) {
      break;
    }
    const tickStart = now();
    const elapsedForBudget = Math.min(
      totalDurationMs,
      Math.max(0, tickStart - startMs) + tickIntervalMs,
    );
    const targetByEndOfTick = Math.min(
      state.target_total_events,
      Math.ceil((elapsedForBudget / totalDurationMs) * state.target_total_events),
    );
    let consecutiveFailures = 0;

    while (state.events_sent < targetByEndOfTick && consecutiveFailures < 5) {
      const profile = DEFAULT_SOAK_TRAFFIC_MIX[mixCursor % DEFAULT_SOAK_TRAFFIC_MIX.length];
      mixCursor++;
      if (!profile) break;

      const req = buildSyntheticBatchRequest(
        profile,
        options.writeKey,
        state.run_tag,
        state.events_sent,
        new Date(now()).toISOString(),
      );

      let batchOk = false;
      try {
        const res = await fetchFn(`${base}${req.path}`, {
          method: "POST",
          headers: req.headers,
          body: req.body as BodyInit,
        });
        await res.text();
        if (res.status >= 200 && res.status < 300) {
          batchOk = true;
          consecutiveFailures = 0;
          state.events_sent += req.events;
          state.edges_expected += req.edges;
          state.output_bytes_estimated += req.estimatedOutputBytes;
          state.event_requests++;
          state.by_sdk_events[profile.sdk] = (state.by_sdk_events[profile.sdk] ?? 0) + req.events;
        } else {
          state.failed_requests++;
          consecutiveFailures++;
        }
      } catch {
        state.failed_requests++;
        consecutiveFailures++;
      }

      if (!batchOk) {
        await sleep(2_000);
        continue;
      }

      // Periodically emit realistic SDK auxiliary calls (/settings or /flags/)
      if (state.event_requests > 0 && state.event_requests % auxEvery === 0) {
        const isSeg = profile.sdk.startsWith("segment");
        try {
          const auxRes = await fetchFn(
            isSeg ? `${base}/v1/projects/${options.writeKey}/settings` : `${base}/flags/?v=4`,
            isSeg
              ? { method: "GET" }
              : {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ api_key: options.writeKey, distinct_id: "aux-probe" }),
                },
          );
          await auxRes.text();
          state.aux_requests++;
        } catch {
          // Transient aux error does not abort the 7-day soak
        }
      }
    }

    // Collect daily GraphQL snapshot when UTC day rolls over
    const currentDay = new Date(now()).toISOString().slice(0, 10);
    if (options.accountId && options.apiToken && lastSnapshotDay && currentDay > lastSnapshotDay) {
      try {
        const snap = await collectAnalyticsSnapshot({
          accountId: options.accountId,
          apiToken: options.apiToken,
          ingestScriptName: `${options.instance}-ingest`,
          doNamespaceId: options.doNamespaceId ?? null,
          eventsPipelineId: options.eventsPipelineId ?? null,
          edgesPipelineId: options.edgesPipelineId ?? null,
          dateLabel: lastSnapshotDay,
          startIso: `${lastSnapshotDay}T00:00:00Z`,
          endIso: `${lastSnapshotDay}T23:59:59Z`,
          fetchImpl: fetchFn,
        });
        state.daily_snapshots.push(snap);
        lastSnapshotDay = currentDay;
      } catch {
        // Retry daily snapshot collection on the next tick
      }
    }

    state.updated_at = new Date(now()).toISOString();
    state.completed = state.events_sent >= state.target_total_events;
    saveStateAtomic(options.stateFile, state);
    options.onProgress?.(state);

    ticksExecuted++;
    if (!state.completed && (options.maxTicks === undefined || ticksExecuted < options.maxTicks)) {
      const elapsed = now() - tickStart;
      const remaining = Math.max(0, tickIntervalMs - elapsed);
      if (remaining > 0) await sleep(remaining);
    }
  }

  return state;
}

/**
 * Reconciles a finished (or in-progress) soak state file against Basin SQL row counts,
 * Cloudflare GraphQL Analytics snapshots, and an optional actual Cloudflare invoice JSON.
 */
export async function buildSoakReconciliation(options: {
  state: SoakState;
  accountId: string;
  apiToken: string;
  sqlToken: string;
  bucket: string;
  namespace?: string;
  doNamespaceId?: string | null;
  eventsPipelineId?: string | null;
  edgesPipelineId?: string | null;
  invoice?: InvoiceReconciliationInput | null;
  fetchImpl?: typeof fetch;
}): Promise<BillingReconciliationSummary> {
  const namespace = options.namespace ?? "hapsu";
  const windowStart = options.state.started_at;
  const windowEnd = options.state.updated_at;

  // Query Basin SQL total distinct events for this soak run_tag
  let observedEvents: number | null = null;
  try {
    const startDate = new Date(Date.parse(windowStart) - 60_000);
    const sql = `SELECT COUNT(DISTINCT event_id) AS n
FROM ${namespace}.events
WHERE __ingest_ts >= ${sqlTimestamp(startDate)}
  AND project_id = ${sqlQuote(options.state.project_id)}
  AND json_get_str(properties, 'poc5_run_tag') = ${sqlQuote(options.state.run_tag)}
LIMIT 10`;
    const res = await runGuardedBasinSql({
      accountId: options.accountId,
      bucket: options.bucket,
      token: options.sqlToken,
      sql,
      fetchImpl: options.fetchImpl,
    });
    observedEvents = Number(res.rows[0]?.n ?? 0);
  } catch {
    observedEvents = null;
  }

  // Ensure we have at least one full-window GraphQL snapshot if daily_snapshots is empty
  let snapshots = [...options.state.daily_snapshots];
  if (snapshots.length === 0) {
    const whole = await collectAnalyticsSnapshot({
      accountId: options.accountId,
      apiToken: options.apiToken,
      ingestScriptName: `${options.state.instance}-ingest`,
      doNamespaceId: options.doNamespaceId ?? null,
      eventsPipelineId: options.eventsPipelineId ?? null,
      edgesPipelineId: options.edgesPipelineId ?? null,
      dateLabel: `${windowStart.slice(0, 10)}..${windowEnd.slice(0, 10)}`,
      startIso: windowStart,
      endIso: windowEnd,
      fetchImpl: options.fetchImpl,
    });
    snapshots = [whole];
  }

  return reconcileBillingWindow({
    windowStart,
    windowEnd,
    ledgerEventsSent: options.state.events_sent,
    ledgerEdgesExpected: options.state.edges_expected,
    ledgerOutputBytes: options.state.output_bytes_estimated,
    ledgerEventRequests: options.state.event_requests,
    ledgerAuxRequests: options.state.aux_requests,
    basinSqlEventsObserved: observedEvents,
    dailySnapshots: snapshots,
    invoice: options.invoice ?? null,
  });
}
