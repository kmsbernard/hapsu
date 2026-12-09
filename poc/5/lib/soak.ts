import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { posthogAdapter } from "../../../apps/ingest/src/adapters/posthog/index.ts";
import { segmentAdapter } from "../../../apps/ingest/src/adapters/segment/index.ts";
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
 * (default 200,000 events/day = 1.4M events/week, ~1.2 GB normalized output, < $1 incremental).
 * `estimatedOutputBytesPerEvent` matches the actual normalized Worker output (events + edges)
 * produced by `buildSyntheticBatchRequest`.
 */
export const DEFAULT_SOAK_TRAFFIC_MIX: readonly SoakTrafficProfile[] = Object.freeze([
  { sdk: "segment-rn", weight: 0.2, batchSize: 10, estimatedOutputBytesPerEvent: 894 },
  { sdk: "posthog-rn", weight: 0.2, batchSize: 10, estimatedOutputBytesPerEvent: 963 },
  { sdk: "segment-python", weight: 0.2, batchSize: 25, estimatedOutputBytesPerEvent: 869 },
  { sdk: "posthog-python", weight: 0.2, batchSize: 25, estimatedOutputBytesPerEvent: 673 },
  { sdk: "segment-web", weight: 0.1, batchSize: 5, estimatedOutputBytesPerEvent: 959 },
  { sdk: "posthog-web", weight: 0.1, batchSize: 5, estimatedOutputBytesPerEvent: 1047 },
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
 * Deterministically measures the exact normalized Worker output JSON byte size per event
 * (events + identity_edges) for the synthetic soak payloads in `DEFAULT_SOAK_TRAFFIC_MIX`
 * by running a full 100-event %50 cycle per SDK through the real Segment/PostHog adapters.
 */
export async function computeSyntheticSoakOutputBytes(
  bySdkEvents: Readonly<Record<string, number>>,
  projectId: string,
  runTag: string,
): Promise<{
  readonly totalBytes: number;
  readonly perSdkBytesPerEvent: Readonly<Record<string, number>>;
}> {
  const sampleNowIso = "2026-12-05T12:00:00.000Z";
  const receivedAt = new Date(sampleNowIso);
  const sampleGeo = { country: "KR", region: "Seoul", city: "Seoul" };
  const perSdkBytesPerEvent: Record<string, number> = {};

  for (const profile of DEFAULT_SOAK_TRAFFIC_MIX) {
    const sampleProfile: SoakTrafficProfile = { ...profile, batchSize: 100 };
    const req = buildSyntheticBatchRequest(sampleProfile, "hk_sample_key", runTag, 0, sampleNowIso);
    const rawBody = new Uint8Array(gunzipSync(req.body));
    const adapter = profile.sdk.startsWith("segment") ? segmentAdapter : posthogAdapter;
    const route = adapter.ingestRoutes.find((r) => r.path === req.path);
    if (!route) {
      perSdkBytesPerEvent[profile.sdk] = profile.estimatedOutputBytesPerEvent;
      continue;
    }
    const parsed = route.parse(
      {
        method: "POST",
        path: req.path,
        query: new URLSearchParams(),
        headers: new Headers(req.headers),
      },
      rawBody,
    );
    if (!parsed.ok) {
      perSdkBytesPerEvent[profile.sdk] = profile.estimatedOutputBytesPerEvent;
      continue;
    }
    const norm = await route.normalize(parsed.payload, {
      projectId,
      receivedAt,
      geo: sampleGeo,
    });
    let bytes = 0;
    for (const ev of norm.events) bytes += Buffer.byteLength(JSON.stringify(ev), "utf8");
    for (const edge of norm.identityEdges) bytes += Buffer.byteLength(JSON.stringify(edge), "utf8");
    perSdkBytesPerEvent[profile.sdk] =
      norm.events.length > 0 ? bytes / norm.events.length : profile.estimatedOutputBytesPerEvent;
  }

  let totalBytes = 0;
  for (const [sdk, count] of Object.entries(bySdkEvents)) {
    if (!Number.isFinite(count) || count <= 0) continue;
    const rate = perSdkBytesPerEvent[sdk];
    if (rate !== undefined) {
      totalBytes += count * rate;
    }
  }
  return { totalBytes: Math.round(totalBytes), perSdkBytesPerEvent };
}

function listUtcDatesInclusive(startIso: string, endIso: string): string[] {
  const startDay = startIso.slice(0, 10);
  const endDay = endIso.slice(0, 10);
  const startMs = Date.parse(`${startDay}T00:00:00Z`);
  const endMs = Date.parse(`${endDay}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return [];
  }
  const days: string[] = [];
  for (let ms = startMs; ms <= endMs; ms += 86_400_000) {
    days.push(new Date(ms).toISOString().slice(0, 10));
  }
  return days;
}

function snapshotHasNullMetric(snap: DailyAnalyticsSnapshot): boolean {
  return (
    snap.workers_requests === null ||
    snap.workers_errors === null ||
    snap.do_requests === null ||
    snap.pipelines_events_bytes_in === null ||
    snap.pipelines_edges_bytes_in === null
  );
}

/**
 * Reconciles a finished (or in-progress) soak state file against Basin SQL row counts,
 * Cloudflare GraphQL Analytics snapshots, and an optional actual Cloudflare invoice JSON.
 *
 * Non-destructively backfills any `null` fields in previously captured daily snapshots and
 * appends any missing UTC days (including the final partial UTC day up to `windowEnd`).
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
  /** Additional Worker output bytes accepted on the same instance during the snapshot window (e.g. Day 1 attack). */
  extraAcceptedOutputBytes?: number;
  invoice?: InvoiceReconciliationInput | null;
  fetchImpl?: typeof fetch;
}): Promise<BillingReconciliationSummary> {
  const namespace = options.namespace ?? "hapsu";
  const windowStart = options.state.started_at;
  const windowEnd = options.state.updated_at;

  // Query Basin SQL total distinct events for this soak window (by project_id + __ingest_ts so
  // Segment identify events without a `properties` object are included cleanly).
  let observedEvents: number | null = null;
  try {
    const startDate = new Date(Date.parse(windowStart));
    const endDate = new Date(Date.parse(windowEnd) + 300_000);
    const sql = `SELECT COUNT(DISTINCT event_id) AS n
FROM ${namespace}.events
WHERE __ingest_ts >= ${sqlTimestamp(startDate)}
  AND __ingest_ts <= ${sqlTimestamp(endDate)}
  AND project_id = ${sqlQuote(options.state.project_id)}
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

  // Backfill any daily snapshot with null metrics (e.g. transient midnight GraphQL glitch)
  // and cover any missing UTC days up through `windowEnd` (including the final partial day).
  const byDate = new Map<string, DailyAnalyticsSnapshot>();
  for (const snap of options.state.daily_snapshots) {
    byDate.set(snap.date, snap);
  }

  const endDay = windowEnd.slice(0, 10);
  const targetDates = listUtcDatesInclusive(windowStart, windowEnd);
  for (const date of targetDates) {
    const existing = byDate.get(date);
    const isFinalPartialDay = date === endDay;
    const dayStartIso = `${date}T00:00:00Z`;
    const dayEndIso = isFinalPartialDay ? windowEnd : `${date}T23:59:59Z`;

    if (isFinalPartialDay && Date.parse(dayEndIso) <= Date.parse(dayStartIso)) {
      continue;
    }

    if (!existing || snapshotHasNullMetric(existing)) {
      try {
        const fresh = await collectAnalyticsSnapshot({
          accountId: options.accountId,
          apiToken: options.apiToken,
          ingestScriptName: `${options.state.instance}-ingest`,
          doNamespaceId: options.doNamespaceId ?? null,
          eventsPipelineId: options.eventsPipelineId ?? null,
          edgesPipelineId: options.edgesPipelineId ?? null,
          dateLabel: date,
          startIso: existing?.start_iso ?? dayStartIso,
          endIso: existing?.end_iso ?? dayEndIso,
          fetchImpl: options.fetchImpl,
        });
        if (existing) {
          byDate.set(date, {
            ...existing,
            workers_requests: existing.workers_requests ?? fresh.workers_requests,
            workers_errors: existing.workers_errors ?? fresh.workers_errors,
            do_requests: existing.do_requests ?? fresh.do_requests,
            pipelines_events_bytes_in:
              existing.pipelines_events_bytes_in ?? fresh.pipelines_events_bytes_in,
            pipelines_events_records_in:
              existing.pipelines_events_records_in ?? fresh.pipelines_events_records_in,
            pipelines_events_decode_errors:
              existing.pipelines_events_decode_errors ?? fresh.pipelines_events_decode_errors,
            pipelines_events_user_errors:
              existing.pipelines_events_user_errors ?? fresh.pipelines_events_user_errors,
            pipelines_edges_bytes_in:
              existing.pipelines_edges_bytes_in ?? fresh.pipelines_edges_bytes_in,
            pipelines_edges_records_in:
              existing.pipelines_edges_records_in ?? fresh.pipelines_edges_records_in,
            pipelines_edges_decode_errors:
              existing.pipelines_edges_decode_errors ?? fresh.pipelines_edges_decode_errors,
            pipelines_edges_user_errors:
              existing.pipelines_edges_user_errors ?? fresh.pipelines_edges_user_errors,
          });
        } else {
          byDate.set(date, fresh);
        }
      } catch {
        // Keep existing snapshot (if any) if live GraphQL backfill fails transiently
      }
    }
  }

  let snapshots = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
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

  // Compute exact normalized Worker output bytes for the synthetic soak mix (+ any extra
  // same-instance accepted bytes such as Day 1 attack simulation inside the same UTC window).
  const syntheticMeasured = await computeSyntheticSoakOutputBytes(
    options.state.by_sdk_events,
    options.state.project_id,
    options.state.run_tag,
  );
  const soakOutputBytes =
    syntheticMeasured.totalBytes > 0
      ? syntheticMeasured.totalBytes
      : options.state.output_bytes_estimated;
  const ledgerOutputBytes = soakOutputBytes + Math.max(0, options.extraAcceptedOutputBytes ?? 0);

  return reconcileBillingWindow({
    windowStart,
    windowEnd,
    ledgerEventsSent: options.state.events_sent,
    ledgerEdgesExpected: options.state.edges_expected,
    ledgerOutputBytes,
    ledgerEventRequests: options.state.event_requests,
    ledgerAuxRequests: options.state.aux_requests,
    basinSqlEventsObserved: observedEvents,
    dailySnapshots: snapshots,
    invoice: options.invoice ?? null,
  });
}
