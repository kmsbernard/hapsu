import { DEFAULT_QUOTA, SINK_DOLLARS_PER_GB } from "../../../apps/ingest/src/quota/config.ts";
import type {
  BillingReconciliationSummary,
  DailyAnalyticsSnapshot,
  EmpiricalCostModel,
  InvoiceReconciliationInput,
  MonthlyCostTier,
  SdkId,
  SdkPayloadProfile,
} from "./types.ts";

/** Cloudflare pricing constants from brief §6.8 and docs/guides/costs-and-quotas.md. */
export const PRICING = Object.freeze({
  workers_paid_base_usd: 5.0,
  workers_included_requests: 10_000_000,
  workers_extra_per_million_usd: 0.3,
  pipelines_free_gb: 50,
  pipelines_sink_per_gb_usd: SINK_DOLLARS_PER_GB, // $0.06 / uncompressed GB
  r2_free_gb: 10,
  r2_storage_per_gb_month_usd: 0.015,
  catalog_free_ops: 1_000_000,
  catalog_per_million_ops_usd: 9.0,
  basin_sql_free_gb: 10,
  basin_sql_per_gb_usd: 0.0025,
  assumed_parquet_compression_ratio: 7.0,
});

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundMetric(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function average(nums: readonly number[]): number {
  const valid = nums.filter((n) => Number.isFinite(n) && n > 0);
  if (valid.length === 0) return 0;
  return valid.reduce((a, b) => a + b, 0) / valid.length;
}

function bytesForSdk(profiles: readonly SdkPayloadProfile[], ids: readonly SdkId[]): number {
  const values = profiles
    .filter((p) => ids.includes(p.sdk))
    .map((p) => p.output_total_bytes_per_event_incl_edges);
  return roundMetric(average(values), 1);
}

/**
 * Projects realistic monthly Cloudflare pay-as-you-go costs at 10M / 50M / 100M events/mo
 * using empirical uncompressed output bytes/event measured from real SDK fixtures through
 * the current v2 normalizer (matching Pipelines sink billing).
 */
export function buildEmpiricalCostModel(
  profiles: readonly SdkPayloadProfile[],
  observedParquetCompressionRatio?: number | null,
): EmpiricalCostModel {
  const compressionRatio =
    observedParquetCompressionRatio && observedParquetCompressionRatio > 1
      ? roundMetric(observedParquetCompressionRatio, 2)
      : PRICING.assumed_parquet_compression_ratio;

  const segmentPython = bytesForSdk(profiles, ["segment-python"]);
  const posthogPython = bytesForSdk(profiles, ["posthog-python"]);
  const segmentRn = bytesForSdk(profiles, ["segment-rn-android", "segment-rn-ios"]);
  const posthogRn = bytesForSdk(profiles, ["posthog-rn-android", "posthog-rn-ios"]);
  const segmentWeb = bytesForSdk(profiles, ["segment-web"]);
  const posthogWeb = bytesForSdk(profiles, ["posthog-web"]);

  const allMeasured = [
    segmentPython,
    posthogPython,
    segmentRn,
    posthogRn,
    segmentWeb,
    posthogWeb,
  ].filter((n) => n > 0);

  const lowBoundBytes = allMeasured.length > 0 ? Math.min(...allMeasured) : 800;
  const highBoundBytes = allMeasured.length > 0 ? Math.max(...allMeasured) : 2500;
  // Realistic blended app mix: 35% mobile RN (Segment+PostHog), 35% Python server, 30% Web.
  const rnAvg = average([segmentRn, posthogRn]);
  const pyAvg = average([segmentPython, posthogPython]);
  const webAvg = average([segmentWeb, posthogWeb]);
  const blendedParts: number[] = [];
  if (rnAvg > 0) blendedParts.push(rnAvg * 0.35);
  if (pyAvg > 0) blendedParts.push(pyAvg * 0.35);
  if (webAvg > 0) blendedParts.push(webAvg * 0.3);
  const weightSum = (rnAvg > 0 ? 0.35 : 0) + (pyAvg > 0 ? 0.35 : 0) + (webAvg > 0 ? 0.3 : 0);
  const weightedBlendedBytes =
    weightSum > 0 ? roundMetric(blendedParts.reduce((a, b) => a + b, 0) / weightSum, 1) : 1200;

  // Empirically observed batch sizes and aux call ratios across real SDKs.
  // In production apps, mobile SDKs flush ~5-20 events/batch; server SDKs flush ~20-100;
  // web default endpoints send 1 event/request unless batching is enabled.
  const tierSpecs = [
    {
      monthly_events: 10_000_000,
      label: "10M events/mo",
      assumed_batch_size: 10,
      assumed_aux_ratio: 0.15,
      // 6-month midpoint storage (~60M events accumulated), ~200 GB SQL scan/mo
      assumed_sql_scan_gb: 210,
      assumed_catalog_ops: 250_000,
    },
    {
      monthly_events: 50_000_000,
      label: "50M events/mo",
      assumed_batch_size: 10,
      assumed_aux_ratio: 0.15,
      assumed_sql_scan_gb: 800,
      assumed_catalog_ops: 1_050_000,
    },
    {
      monthly_events: 100_000_000,
      label: "100M events/mo",
      assumed_batch_size: 10,
      assumed_aux_ratio: 0.15,
      assumed_sql_scan_gb: 2_000,
      assumed_catalog_ops: 1_500_000,
    },
  ] as const;

  const tiers: MonthlyCostTier[] = tierSpecs.map((spec) => {
    const eventRequests = spec.monthly_events / spec.assumed_batch_size;
    const totalRequests = eventRequests * (1 + spec.assumed_aux_ratio);
    const extraRequests = Math.max(0, totalRequests - PRICING.workers_included_requests);
    const workersExtraUsd = roundUsd(
      (extraRequests / 1_000_000) * PRICING.workers_extra_per_million_usd,
    );

    const uncompressedGbLow = roundMetric((spec.monthly_events * lowBoundBytes) / 1e9, 2);
    const uncompressedGbHigh = roundMetric((spec.monthly_events * highBoundBytes) / 1e9, 2);
    const uncompressedGbBlended = (spec.monthly_events * weightedBlendedBytes) / 1e9;

    const pipelinesSinkLowUsd = roundUsd(
      Math.max(0, uncompressedGbLow - PRICING.pipelines_free_gb) *
        PRICING.pipelines_sink_per_gb_usd,
    );
    const pipelinesSinkHighUsd = roundUsd(
      Math.max(0, uncompressedGbHigh - PRICING.pipelines_free_gb) *
        PRICING.pipelines_sink_per_gb_usd,
    );

    // 365-day retention evaluated at 6-month steady-state midpoint (6x monthly compressed GB)
    const r2StoredGb = (uncompressedGbBlended * 6) / compressionRatio;
    const r2StorageUsd = roundUsd(
      Math.max(0, r2StoredGb - PRICING.r2_free_gb) * PRICING.r2_storage_per_gb_month_usd,
    );

    const catalogOpsUsd = roundUsd(
      (Math.max(0, spec.assumed_catalog_ops - PRICING.catalog_free_ops) / 1_000_000) *
        PRICING.catalog_per_million_ops_usd,
    );

    const basinSqlUsd = roundUsd(
      Math.max(0, spec.assumed_sql_scan_gb - PRICING.basin_sql_free_gb) *
        PRICING.basin_sql_per_gb_usd,
    );

    const cleanupTtlUsd = 0;

    const fixedPart =
      PRICING.workers_paid_base_usd +
      workersExtraUsd +
      r2StorageUsd +
      catalogOpsUsd +
      basinSqlUsd +
      cleanupTtlUsd;

    return {
      monthly_events: spec.monthly_events,
      label: spec.label,
      assumed_batch_size: spec.assumed_batch_size,
      assumed_aux_ratio: spec.assumed_aux_ratio,
      workers_paid_base_usd: PRICING.workers_paid_base_usd,
      workers_extra_requests_usd: workersExtraUsd,
      pipelines_sink_low_usd: pipelinesSinkLowUsd,
      pipelines_sink_high_usd: pipelinesSinkHighUsd,
      r2_storage_usd: r2StorageUsd,
      basin_catalog_ops_usd: catalogOpsUsd,
      basin_sql_usd: basinSqlUsd,
      cleanup_ttl_usd: cleanupTtlUsd,
      total_low_usd: roundUsd(fixedPart + pipelinesSinkLowUsd),
      total_high_usd: roundUsd(fixedPart + pipelinesSinkHighUsd),
      uncompressed_gb_low: uncompressedGbLow,
      uncompressed_gb_high: uncompressedGbHigh,
    };
  });

  return {
    pricing_assumptions: {
      ...PRICING,
      assumed_parquet_compression_ratio: compressionRatio,
    },
    measured_bytes_per_event: {
      segment_python: segmentPython,
      posthog_python: posthogPython,
      segment_rn: segmentRn,
      posthog_rn: posthogRn,
      segment_web: segmentWeb,
      posthog_web: posthogWeb,
      low_bound_bytes: lowBoundBytes,
      high_bound_bytes: highBoundBytes,
      weighted_blended_bytes: weightedBlendedBytes,
    },
    tiers,
  };
}

/**
 * Computes worst-case spend cap numbers for the default WriteKeyQuota budgets
 * (100 GB/day UTC, 12 GB/hour) from apps/ingest/src/quota/config.ts.
 */
export function productionDefaultExtrapolation() {
  const dailyGb = DEFAULT_QUOTA.dailyBytes / 1e9;
  const hourlyGb = DEFAULT_QUOTA.hourlyBytes / 1e9;
  return {
    daily_budget_gb: roundMetric(dailyGb, 2),
    hourly_budget_gb: roundMetric(hourlyGb, 2),
    worst_case_daily_usd: roundUsd(dailyGb * PRICING.pipelines_sink_per_gb_usd),
    min_hours_to_exhaust_daily: roundMetric(dailyGb / hourlyGb, 2),
    max_boundary_burst_gb: roundMetric(hourlyGb * 2, 2),
  };
}

function sumNullable(values: readonly (number | null)[]): number | null {
  const present = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (present.length === 0) return null;
  return present.reduce((a, b) => a + b, 0);
}

/**
 * Reconciles 7-day ledger totals against Cloudflare GraphQL Analytics snapshots
 * and optional actual Cloudflare Billing/Usage invoice data.
 */
export function reconcileBillingWindow(input: {
  windowStart: string;
  windowEnd: string;
  ledgerEventsSent: number;
  ledgerEdgesExpected: number;
  ledgerOutputBytes: number;
  ledgerEventRequests: number;
  ledgerAuxRequests: number;
  basinSqlEventsObserved: number | null;
  dailySnapshots: readonly DailyAnalyticsSnapshot[];
  invoice: InvoiceReconciliationInput | null;
}): BillingReconciliationSummary {
  const startMs = Date.parse(input.windowStart);
  const endMs = Date.parse(input.windowEnd);
  const durationHours =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? roundMetric((endMs - startMs) / 3_600_000, 2)
      : 0;

  const workersRequests = sumNullable(input.dailySnapshots.map((d) => d.workers_requests));
  const doRequests = sumNullable(input.dailySnapshots.map((d) => d.do_requests));
  const pipelinesBytesIn = sumNullable(
    input.dailySnapshots.map((d) =>
      d.pipelines_events_bytes_in === null && d.pipelines_edges_bytes_in === null
        ? null
        : (d.pipelines_events_bytes_in ?? 0) + (d.pipelines_edges_bytes_in ?? 0),
    ),
  );
  const pipelinesRecordsIn = sumNullable(
    input.dailySnapshots.map((d) =>
      d.pipelines_events_records_in === null && d.pipelines_edges_records_in === null
        ? null
        : (d.pipelines_events_records_in ?? 0) + (d.pipelines_edges_records_in ?? 0),
    ),
  );
  const pipelinesDrops = sumNullable(
    input.dailySnapshots.map((d) => {
      const vals = [
        d.pipelines_events_decode_errors,
        d.pipelines_events_user_errors,
        d.pipelines_edges_decode_errors,
        d.pipelines_edges_user_errors,
      ].filter((v): v is number => typeof v === "number");
      return vals.length > 0 ? vals.reduce((a, b) => a + b, 0) : null;
    }),
  );

  // Modeled incremental cost above the $5 Workers Paid base plan for this 1-week window.
  const totalLedgerRequests = input.ledgerEventRequests + input.ledgerAuxRequests;
  const modeledExtraWorkerUsd =
    (Math.max(0, totalLedgerRequests - PRICING.workers_included_requests) / 1_000_000) *
    PRICING.workers_extra_per_million_usd;
  const ledgerGb = input.ledgerOutputBytes / 1e9;
  const modeledPipelinesUsd =
    Math.max(0, ledgerGb - PRICING.pipelines_free_gb) * PRICING.pipelines_sink_per_gb_usd;
  const modeledIncrementalUsd = roundUsd(modeledExtraWorkerUsd + modeledPipelinesUsd);

  const pipelinesBytesRatio =
    pipelinesBytesIn !== null && input.ledgerOutputBytes > 0
      ? roundMetric(pipelinesBytesIn / input.ledgerOutputBytes, 3)
      : null;
  const workersRequestsRatio =
    workersRequests !== null && totalLedgerRequests > 0
      ? roundMetric(workersRequests / totalLedgerRequests, 3)
      : null;

  const incrementalUsdDiff =
    input.invoice?.total_incremental_usd !== undefined
      ? roundUsd(input.invoice.total_incremental_usd - modeledIncrementalUsd)
      : null;

  // Tolerance: Pipelines GraphQL bytes within [0.85, 1.25] of Worker output JSON bytes
  // (accounting for Pipelines internal envelope/metadata), and invoice incremental cost
  // within $0.50 or 20% of modeled incremental cost.
  const bytesOk =
    pipelinesBytesRatio === null || (pipelinesBytesRatio >= 0.85 && pipelinesBytesRatio <= 1.25);
  const invoiceOk =
    incrementalUsdDiff === null ||
    Math.abs(incrementalUsdDiff) <= Math.max(0.5, modeledIncrementalUsd * 0.2);
  const withinTolerance =
    input.invoice !== null && pipelinesBytesRatio !== null ? bytesOk && invoiceOk : null;

  return {
    window_start: input.windowStart,
    window_end: input.windowEnd,
    duration_hours: durationHours,
    ledger_events_sent: input.ledgerEventsSent,
    ledger_edges_expected: input.ledgerEdgesExpected,
    ledger_output_bytes: input.ledgerOutputBytes,
    ledger_event_requests: input.ledgerEventRequests,
    ledger_aux_requests: input.ledgerAuxRequests,
    basin_sql_events_observed: input.basinSqlEventsObserved,
    graphql_totals: {
      workers_requests: workersRequests,
      do_requests: doRequests,
      pipelines_bytes_in: pipelinesBytesIn,
      pipelines_records_in: pipelinesRecordsIn,
      pipelines_drops: pipelinesDrops,
    },
    daily_snapshots: input.dailySnapshots,
    modeled_incremental_usd: modeledIncrementalUsd,
    invoice: input.invoice,
    variance: {
      pipelines_bytes_ratio: pipelinesBytesRatio,
      workers_requests_ratio: workersRequestsRatio,
      incremental_usd_diff: incrementalUsdDiff,
      within_tolerance: withinTolerance,
    },
  };
}
