import type { EventsRow } from "../../../packages/schema/src/index.ts";

export type CriterionStatus = "PASS" | "FAIL" | "PENDING" | "SKIP";

export type OverallVerdict =
  | "PASS"
  | "OFFLINE_EVIDENCE_ONLY"
  | "REHEARSAL_PASS_PENDING_SOAK"
  | "PARTIAL_NO_INVOICE"
  | "FAIL";

export type SdkId =
  | "segment-rn-android"
  | "segment-rn-ios"
  | "posthog-rn-android"
  | "posthog-rn-ios"
  | "segment-python"
  | "posthog-python"
  | "segment-web"
  | "posthog-web";

export type PrimarySdkFamily =
  | "segment-rn"
  | "posthog-rn"
  | "segment-python"
  | "posthog-python"
  | "segment-web"
  | "posthog-web";

export const CORE_PROMOTED_COLUMNS = [
  "session_id",
  "view_name",
  "platform",
  "os_name",
  "os_version",
  "app_version",
  "country_code",
] as const satisfies readonly (keyof EventsRow)[];

export const WEB_PROMOTED_COLUMNS = [
  "page_host",
  "page_path",
  "referrer_host",
] as const satisfies readonly (keyof EventsRow)[];

export const ALL_PROMOTED_COLUMNS = [
  ...CORE_PROMOTED_COLUMNS,
  ...WEB_PROMOTED_COLUMNS,
] as const satisfies readonly (keyof EventsRow)[];

export type PromotedColumn = (typeof ALL_PROMOTED_COLUMNS)[number];

export interface CriterionRecord<TDetails = Record<string, unknown>> {
  status: CriterionStatus;
  code: string;
  summary: string;
  duration_s?: number | null;
  details: TDetails;
}

// --- C1: Retry Matrix ---------------------------------------------------------------------------

export interface RetryMatrixCell {
  readonly status_key: string;
  readonly attempts: number | null;
  readonly outcome: string;
  readonly delays_s: readonly number[];
  readonly survived_restart: boolean | null;
  readonly delivered_after_recovery: boolean | null;
  readonly duplicate_rows: number | null;
  readonly notes?: string;
}

export interface SdkRetryProfile {
  readonly sdk: SdkId;
  readonly package_name: string;
  readonly version: string;
  readonly platform: string;
  readonly source_file: string;
  readonly required_statuses_covered: boolean;
  readonly statuses: Readonly<Record<string, RetryMatrixCell>>;
  readonly long_401?: {
    readonly verdict: string;
    readonly idle_attempts: number;
    readonly idle_duration_s: number;
    readonly probe_deliveries_after_recovery: number;
  } | null;
}

export interface RetryEvidence {
  readonly required_statuses: readonly string[];
  readonly sdks: readonly SdkRetryProfile[];
  readonly policy_evidence: {
    readonly decision_8_keep_401: {
      readonly all_four_sdks_drop_401_on_first_attempt: boolean;
      readonly android_long_401_confirmed: boolean;
      readonly ios_long_401_note: string;
    };
    readonly decision_13_quota_429_cap_60s: {
      readonly segment_rn_survives_and_delivers: boolean;
      readonly posthog_rn_drops_after_4_attempts_ignoring_retry_after: boolean;
      readonly segment_python_requeues_with_retry_after: boolean;
      readonly posthog_python_drops_after_4_attempts: boolean;
    };
  };
}

// --- C2: PostHog SDK Details --------------------------------------------------------------------

export interface PostHogRnIdentitySummary {
  readonly platform: "android" | "ios";
  readonly is_identified_on_capture: boolean;
  readonly is_identified_absent_on_identify: boolean;
  readonly is_identified_persists_after_restart: boolean;
  readonly is_identified_false_after_reset: boolean;
  readonly screen_name_persists_to_track_and_identify: boolean;
  readonly screen_name_clears_on_restart_and_reset: boolean;
  readonly reidentify_without_reset_anon_is_previous_user: boolean;
  readonly reidentify_without_reset_note: string;
  readonly session_id_changes_after_reset: boolean;
}

export interface PostHogDetailsEvidence {
  readonly rn_android: PostHogRnIdentitySummary;
  readonly rn_ios: PostHogRnIdentitySummary;
  readonly python_sent_at: {
    readonly verified: boolean;
    readonly key_name: string | null;
    readonly fixture_file: string;
    readonly sample_value: string | null;
  };
}

// --- C3 & C5a: Promoted Columns & Payload Sizing ------------------------------------------------

export interface ColumnFillStat {
  readonly eligible_rows: number;
  readonly filled_rows: number;
  readonly fill_rate: number | null;
  readonly sample_values: readonly string[];
}

export interface SdkPayloadProfile {
  readonly sdk: SdkId;
  readonly protocol: "segment" | "posthog";
  readonly version: string;
  readonly kind: "client_rn" | "server_python" | "client_web";
  readonly fixture_count: number;
  readonly event_requests: number;
  readonly aux_requests: number;
  readonly aux_calls_by_path: Readonly<Record<string, number>>;
  readonly aux_to_event_request_ratio: number;
  readonly events_total: number;
  readonly identity_edges_total: number;
  readonly rejected_total: number;
  readonly batch_size_mean: number;
  readonly batch_size_min: number;
  readonly batch_size_max: number;
  readonly wire_bytes_per_event_mean: number;
  readonly decompressed_input_bytes_per_event_mean: number;
  readonly output_event_json_bytes_mean: number;
  readonly output_event_json_bytes_p50: number;
  readonly output_event_json_bytes_p95: number;
  readonly output_total_bytes_per_event_incl_edges: number;
  readonly promoted_columns: Readonly<Record<PromotedColumn, ColumnFillStat>>;
}

export interface LocalEvidenceBundle {
  readonly generated_at: string;
  readonly normalization_version: number;
  readonly retry: RetryEvidence;
  readonly posthog_details: PostHogDetailsEvidence;
  readonly payload_profiles: readonly SdkPayloadProfile[];
  readonly promoted_column_matrix: Readonly<
    Record<PromotedColumn, Readonly<Record<SdkId, ColumnFillStat>>>
  >;
}

// --- C3 (Live) & C4 (Python No Geo) -------------------------------------------------------------

export interface LiveSdkVerification {
  readonly instance: string;
  readonly project_id: string;
  readonly run_tag: string;
  readonly sent_counts: Readonly<Record<string, number>>;
  readonly observed_rows: number;
  readonly observed_edges: number;
  readonly visibility_wait_s: number;
  readonly client_geo_countries: readonly string[];
  readonly client_geo_filled_rows: number;
  readonly client_geo_total_rows: number;
  readonly python_server_rows: number;
  readonly python_server_geo_non_null_rows: number;
  readonly python_server_context_geo_rows: number;
  readonly python_server_device_non_null_rows: number;
  readonly python_server_wrong_platform_rows: number;
  readonly live_promoted_columns: Readonly<
    Record<string, Readonly<Record<PromotedColumn, ColumnFillStat>>>
  >;
  readonly parquet_compression_ratio: number | null;
}

// --- C5: Cost Model & 1-Week Billing Reconciliation ---------------------------------------------

export interface MonthlyCostTier {
  readonly monthly_events: number;
  readonly label: string;
  readonly assumed_batch_size: number;
  readonly assumed_aux_ratio: number;
  readonly workers_paid_base_usd: number;
  readonly workers_extra_requests_usd: number;
  readonly pipelines_sink_low_usd: number;
  readonly pipelines_sink_high_usd: number;
  readonly r2_storage_usd: number;
  readonly basin_catalog_ops_usd: number;
  readonly basin_sql_usd: number;
  readonly cleanup_ttl_usd: number;
  readonly total_low_usd: number;
  readonly total_high_usd: number;
  readonly uncompressed_gb_low: number;
  readonly uncompressed_gb_high: number;
}

export interface EmpiricalCostModel {
  readonly pricing_assumptions: {
    readonly workers_paid_base_usd: number;
    readonly workers_included_requests: number;
    readonly workers_extra_per_million_usd: number;
    readonly pipelines_free_gb: number;
    readonly pipelines_sink_per_gb_usd: number;
    readonly r2_free_gb: number;
    readonly r2_storage_per_gb_month_usd: number;
    readonly catalog_free_ops: number;
    readonly catalog_per_million_ops_usd: number;
    readonly basin_sql_free_gb: number;
    readonly basin_sql_per_gb_usd: number;
    readonly assumed_parquet_compression_ratio: number;
  };
  readonly measured_bytes_per_event: {
    readonly segment_python: number;
    readonly posthog_python: number;
    readonly segment_rn: number;
    readonly posthog_rn: number;
    readonly segment_web: number;
    readonly posthog_web: number;
    readonly low_bound_bytes: number;
    readonly high_bound_bytes: number;
    readonly weighted_blended_bytes: number;
  };
  readonly tiers: readonly MonthlyCostTier[];
}

export interface DailyAnalyticsSnapshot {
  readonly date: string;
  readonly start_iso: string;
  readonly end_iso: string;
  readonly workers_requests: number | null;
  readonly workers_errors: number | null;
  readonly do_requests: number | null;
  readonly pipelines_events_bytes_in: number | null;
  readonly pipelines_events_records_in: number | null;
  readonly pipelines_events_decode_errors: number | null;
  readonly pipelines_events_user_errors: number | null;
  readonly pipelines_edges_bytes_in: number | null;
  readonly pipelines_edges_records_in: number | null;
  readonly pipelines_edges_decode_errors: number | null;
  readonly pipelines_edges_user_errors: number | null;
}

export interface InvoiceReconciliationInput {
  readonly billing_period_start: string;
  readonly billing_period_end: string;
  readonly source: string;
  readonly workers_requests?: number;
  readonly workers_extra_usd?: number;
  readonly do_requests?: number;
  readonly do_usd?: number;
  readonly pipelines_gb_billed?: number;
  readonly pipelines_usd?: number;
  readonly r2_gb_month?: number;
  readonly r2_usd?: number;
  readonly catalog_ops?: number;
  readonly catalog_usd?: number;
  readonly basin_sql_gb_scanned?: number;
  readonly basin_sql_usd?: number;
  readonly total_incremental_usd?: number;
  readonly notes?: string;
}

export interface BillingReconciliationSummary {
  readonly window_start: string;
  readonly window_end: string;
  readonly duration_hours: number;
  readonly ledger_events_sent: number;
  readonly ledger_edges_expected: number;
  readonly ledger_output_bytes: number;
  readonly ledger_event_requests: number;
  readonly ledger_aux_requests: number;
  readonly basin_sql_events_observed: number | null;
  readonly graphql_totals: {
    readonly workers_requests: number | null;
    readonly do_requests: number | null;
    readonly pipelines_bytes_in: number | null;
    readonly pipelines_records_in: number | null;
    readonly pipelines_drops: number | null;
  };
  readonly daily_snapshots: readonly DailyAnalyticsSnapshot[];
  readonly modeled_incremental_usd: number;
  readonly invoice: InvoiceReconciliationInput | null;
  readonly variance: {
    readonly pipelines_bytes_ratio: number | null;
    readonly workers_requests_ratio: number | null;
    readonly incremental_usd_diff: number | null;
    readonly within_tolerance: boolean | null;
  };
}

// --- C6: Leaked-Key Attack Simulation -----------------------------------------------------------

export interface AttackSimulationResult {
  readonly instance: string;
  readonly configured_daily_budget_bytes: number;
  readonly configured_hourly_budget_bytes: number;
  readonly configured_chunk_bytes: number;
  readonly latency_baseline: {
    readonly requests: number;
    readonly ok_200: number;
    readonly p50_ms: number | null;
    readonly p95_ms: number | null;
    readonly p99_ms: number | null;
  };
  readonly flood: {
    readonly duration_s: number;
    readonly requests_sent: number;
    readonly status_counts: Readonly<Record<string, number>>;
    readonly quota_exceeded_429: number;
    readonly byte_limited_429: number;
    readonly rate_limited_429: number;
    readonly accepted_output_bytes: number;
    readonly overshoot_bytes: number;
    readonly first_quota_exceeded_retry_after_s: number | null;
    readonly max_observed_retry_after_s: number | null;
  };
  readonly post_window_refusal: {
    readonly waited_s: number;
    readonly status: number;
    readonly error_code: string | null;
    readonly retry_after_s: number | null;
  };
  readonly unaffected_second_key: {
    readonly requests: number;
    readonly ok_200: number;
  };
  readonly do_invocations_graphql: number | null;
  readonly production_default_extrapolation: {
    readonly daily_budget_gb: number;
    readonly hourly_budget_gb: number;
    readonly worst_case_daily_usd: number;
    readonly min_hours_to_exhaust_daily: number;
    readonly max_boundary_burst_gb: number;
  };
}

// --- C7: Teardown -------------------------------------------------------------------------------

export interface TeardownResult {
  readonly instance: string | null;
  readonly ok: boolean;
  readonly duration_s: number;
  readonly deleted_count: number | null;
  readonly leftovers_count: number | null;
  readonly verification_errors: readonly string[];
  readonly remaining_do_namespaces: number | null;
  readonly kept_for_debug: boolean;
}

// --- Full PoC 5 Report --------------------------------------------------------------------------

export interface Poc5Report {
  readonly poc: "poc-5";
  readonly task_id: "P6";
  readonly mode: "offline-evidence" | "live" | "selftest";
  readonly generated_at: string;
  readonly verdict: OverallVerdict;
  readonly criteria: {
    readonly retry_matrix: CriterionRecord<RetryEvidence>;
    readonly posthog_sdk_details: CriterionRecord<PostHogDetailsEvidence>;
    readonly promoted_columns: CriterionRecord<{
      readonly local_matrix: LocalEvidenceBundle["promoted_column_matrix"];
      readonly live: LiveSdkVerification | null;
    }>;
    readonly python_no_geo: CriterionRecord<{
      readonly local_verified: boolean;
      readonly live: LiveSdkVerification | null;
    }>;
    readonly empirical_cost_and_reconciliation: CriterionRecord<{
      readonly payload_profiles: readonly SdkPayloadProfile[];
      readonly cost_model: EmpiricalCostModel;
      readonly billing_reconciliation: BillingReconciliationSummary | null;
    }>;
    readonly leaked_key_attack: CriterionRecord<AttackSimulationResult | null>;
    readonly teardown: CriterionRecord<TeardownResult | null>;
  };
  readonly g2_decision_cues: {
    readonly schema_freeze_ready: boolean;
    readonly error_policy_401_evidence: string;
    readonly error_policy_429_evidence: string;
    readonly cost_table_locked: boolean;
  };
}
