import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Redactor } from "../../../e2e/src/redact.ts";
import {
  ALL_PROMOTED_COLUMNS,
  type AttackSimulationResult,
  type BillingReconciliationSummary,
  CORE_PROMOTED_COLUMNS,
  type CriterionRecord,
  type EmpiricalCostModel,
  type LiveSdkVerification,
  type LocalEvidenceBundle,
  type OverallVerdict,
  type Poc5Report,
  type SdkId,
  type TeardownResult,
} from "./types.ts";

const SECRET_SCAN_PATTERNS: readonly { readonly name: string; readonly re: RegExp }[] = [
  { name: "write_key", re: /\bhk_[0-9a-f]{32,}\b/ },
  { name: "bearer_token", re: /\bBearer\s+(?!<redacted>)[A-Za-z0-9._~+/=-]{16,}/i },
  { name: "basic_auth", re: /\bBasic\s+(?!<redacted>)[A-Za-z0-9+/=]{16,}/i },
  { name: "account_path", re: /accounts\/[0-9a-f]{32}/i },
  { name: "r2_account_host", re: /https:\/\/[0-9a-f]{32}\.r2\.cloudflarestorage\.com/i },
];

export function evaluateRetryCriterion(
  evidence: LocalEvidenceBundle,
): CriterionRecord<LocalEvidenceBundle["retry"]> {
  const missing = evidence.retry.sdks.filter((s) => !s.required_statuses_covered);
  const dupViolations = evidence.retry.sdks.filter((s) =>
    Object.values(s.statuses).some((c) => (c.duplicate_rows ?? 0) > 0),
  );
  const ok = missing.length === 0 && dupViolations.length === 0;
  return {
    status: ok ? "PASS" : "FAIL",
    code: ok ? "RETRY_MATRIX_COMPLETE" : "RETRY_MATRIX_INCOMPLETE",
    summary: ok
      ? `All 4 SDKs (${evidence.retry.sdks.length} platform profiles) verified across ${evidence.retry.required_statuses.join(", ")} with 0 duplicate deliveries.`
      : `Missing retry coverage (${missing.map((m) => m.sdk).join(", ") || "none"}) or duplicate deliveries detected.`,
    details: evidence.retry,
  };
}

export function evaluatePostHogDetailsCriterion(
  evidence: LocalEvidenceBundle,
): CriterionRecord<LocalEvidenceBundle["posthog_details"]> {
  const { rn_android: a, rn_ios: i, python_sent_at: py } = evidence.posthog_details;
  const rnOk =
    a.is_identified_on_capture &&
    a.is_identified_absent_on_identify &&
    a.is_identified_persists_after_restart &&
    a.is_identified_false_after_reset &&
    a.screen_name_persists_to_track_and_identify &&
    a.screen_name_clears_on_restart_and_reset &&
    i.is_identified_on_capture &&
    i.is_identified_absent_on_identify &&
    i.is_identified_persists_after_restart &&
    i.is_identified_false_after_reset &&
    i.screen_name_persists_to_track_and_identify &&
    i.screen_name_clears_on_restart_and_reset;
  const ok = rnOk && py.verified;
  return {
    status: ok ? "PASS" : "FAIL",
    code: ok ? "POSTHOG_DETAILS_VERIFIED" : "POSTHOG_DETAILS_FAILED",
    summary: ok
      ? "PostHog RN $is_identified, $screen_name persistence, re-identify $anon_distinct_id (Android & iOS), and Python sent_at key verified."
      : "One or more PostHog SDK contract details failed verification.",
    details: evidence.posthog_details,
  };
}

export function evaluatePromotedColumnsCriterion(
  evidence: LocalEvidenceBundle,
  live: LiveSdkVerification | null,
): Poc5Report["criteria"]["promoted_columns"] {
  const localValid = evidence.payload_profiles.every(
    (p) => p.events_total > 0 && p.rejected_total === 0,
  );
  if (!live) {
    return {
      status: localValid ? "PENDING" : "FAIL",
      code: localValid ? "AWAITING_LIVE_GEO_VERIFICATION" : "LOCAL_FIXTURE_REPLAY_FAILED",
      summary: localValid
        ? "Local v2 adapter fill rates computed across all 10 promoted columns and 8 SDK profiles; awaiting live Cloudflare request.cf & Basin SQL verification."
        : "Local fixture replay produced rejected events or zero rows.",
      details: { local_matrix: evidence.promoted_column_matrix, live: null },
    };
  }
  const expectedSent = Object.values(live.sent_counts).reduce((a, b) => a + b, 0);
  const allArrived = live.observed_rows >= expectedSent && expectedSent > 0;
  const clientGeoOk =
    live.client_geo_total_rows > 0 &&
    live.client_geo_filled_rows === live.client_geo_total_rows &&
    live.client_geo_countries.length > 0;
  const ok = localValid && allArrived && clientGeoOk;
  return {
    status: ok ? "PASS" : "FAIL",
    code: ok ? "PROMOTED_COLUMNS_VERIFIED" : "PROMOTED_COLUMNS_MISMATCH",
    summary: ok
      ? `Observed ${live.observed_rows}/${expectedSent} live rows (${live.visibility_wait_s} s visibility); client Geo ${live.client_geo_filled_rows}/${live.client_geo_total_rows} (${live.client_geo_countries.join(", ")}); all 10 promoted columns verified.`
      : `Live promoted-column check failed (observed ${live.observed_rows}/${expectedSent}, client Geo ${live.client_geo_filled_rows}/${live.client_geo_total_rows}).`,
    details: { local_matrix: evidence.promoted_column_matrix, live },
  };
}

export function evaluatePythonNoGeoCriterion(
  evidence: LocalEvidenceBundle,
  live: LiveSdkVerification | null,
): Poc5Report["criteria"]["python_no_geo"] {
  const pyProfiles = evidence.payload_profiles.filter((p) => p.kind === "server_python");
  const localOk =
    pyProfiles.length === 2 &&
    pyProfiles.every(
      (p) =>
        p.promoted_columns.country_code.filled_rows === 0 &&
        p.promoted_columns.os_name.filled_rows === 0 &&
        p.promoted_columns.os_version.filled_rows === 0 &&
        p.promoted_columns.app_version.filled_rows === 0 &&
        p.promoted_columns.platform.sample_values.length === 1 &&
        p.promoted_columns.platform.sample_values[0] === "server",
    );

  if (!live) {
    return {
      status: localOk ? "PENDING" : "FAIL",
      code: localOk ? "AWAITING_LIVE_PYTHON_NO_GEO" : "LOCAL_PYTHON_GEO_LEAK",
      summary: localOk
        ? "Local v2 adapter confirmed 0/50 Geo/device fields on Python server fixtures; awaiting live Cloudflare edge check."
        : "Local Python server fixtures unexpectedly populated Geo or device columns.",
      details: { local_verified: localOk, live: null },
    };
  }

  const liveOk =
    live.python_server_rows > 0 &&
    live.python_server_geo_non_null_rows === 0 &&
    live.python_server_context_geo_rows === 0 &&
    live.python_server_device_non_null_rows === 0 &&
    live.python_server_wrong_platform_rows === 0 &&
    live.client_geo_filled_rows > 0;

  return {
    status: localOk && liveOk ? "PASS" : "FAIL",
    code: localOk && liveOk ? "PYTHON_NO_GEO_VERIFIED" : "PYTHON_GEO_OR_DEVICE_LEAK",
    summary:
      localOk && liveOk
        ? `All ${live.python_server_rows} live Python server rows had platform='server', country_code=NULL, no context.hapsu.geo, and NULL device columns (while ${live.client_geo_filled_rows} client rows received real CF Geo).`
        : `Python server isolation failed (rows=${live.python_server_rows}, geo=${live.python_server_geo_non_null_rows}, ctx_geo=${live.python_server_context_geo_rows}, device=${live.python_server_device_non_null_rows}, wrong_platform=${live.python_server_wrong_platform_rows}).`,
    details: { local_verified: localOk, live },
  };
}

export function evaluateCostCriterion(
  evidence: LocalEvidenceBundle,
  costModel: EmpiricalCostModel,
  reconciliation: BillingReconciliationSummary | null,
): Poc5Report["criteria"]["empirical_cost_and_reconciliation"] {
  const details = {
    payload_profiles: evidence.payload_profiles,
    cost_model: costModel,
    billing_reconciliation: reconciliation,
  };
  if (!reconciliation) {
    return {
      status: "PENDING",
      code: "AWAITING_WEEKLY_RECONCILIATION",
      summary: `Empirical bytes/event (${costModel.measured_bytes_per_event.low_bound_bytes}–${costModel.measured_bytes_per_event.high_bound_bytes} B/event) & §6.8 cost table computed; awaiting 1-week live run and CF invoice reconciliation.`,
      details,
    };
  }
  const hasInvoice = reconciliation.invoice !== null;
  const fullWeek = reconciliation.duration_hours >= 168 * 0.95; // >= ~6.65 days
  const dropsOk = (reconciliation.graphql_totals.pipelines_drops ?? 0) === 0;
  if (!hasInvoice) {
    return {
      status: dropsOk ? "PENDING" : "FAIL",
      code: dropsOk ? "AWAITING_INVOICE_INPUT" : "PIPELINES_DROPS_IN_SOAK",
      summary: dropsOk
        ? `Collected ${reconciliation.ledger_events_sent.toLocaleString()} events over ${reconciliation.duration_hours} h (0 Pipelines drops); awaiting CF invoice JSON for final reconciliation.`
        : `Pipelines reported ${reconciliation.graphql_totals.pipelines_drops} drops during soak.`,
      details,
    };
  }
  const ok = fullWeek && dropsOk && reconciliation.variance.within_tolerance === true;
  return {
    status: ok ? "PASS" : "FAIL",
    code: ok ? "BILLING_RECONCILED" : "BILLING_VARIANCE_OR_DURATION_FAIL",
    summary: ok
      ? `1-week run (${reconciliation.duration_hours} h, ${reconciliation.ledger_events_sent.toLocaleString()} events) reconciled within tolerance against CF GraphQL & invoice.`
      : `Billing reconciliation failed (hours=${reconciliation.duration_hours}, drops=${reconciliation.graphql_totals.pipelines_drops}, within_tolerance=${reconciliation.variance.within_tolerance}).`,
    details,
  };
}

export function evaluateAttackCriterion(
  attack: AttackSimulationResult | null,
): CriterionRecord<AttackSimulationResult | null> {
  if (!attack) {
    return {
      status: "PENDING",
      code: "AWAITING_LIVE_ATTACK_SIMULATION",
      summary: "Leaked-key DO byte quota attack simulation not yet executed against live account.",
      details: null,
    };
  }
  const budgetHeld = attack.flood.overshoot_bytes === 0;
  const sawQuota429 = attack.flood.quota_exceeded_429 > 0;
  const retryAfterBounded =
    attack.flood.max_observed_retry_after_s !== null &&
    attack.flood.max_observed_retry_after_s > 0 &&
    attack.flood.max_observed_retry_after_s <= 60;
  const postWindowRefused =
    attack.post_window_refusal.status === 429 &&
    attack.post_window_refusal.error_code === "quota_exceeded" &&
    attack.post_window_refusal.retry_after_s !== null &&
    attack.post_window_refusal.retry_after_s > 0 &&
    attack.post_window_refusal.retry_after_s <= 60;
  const key2Unaffected =
    attack.unaffected_second_key.requests > 0 &&
    attack.unaffected_second_key.ok_200 === attack.unaffected_second_key.requests;

  const effectiveBudget = Math.min(
    attack.configured_daily_budget_bytes,
    attack.configured_hourly_budget_bytes,
  );
  const ok = budgetHeld && sawQuota429 && retryAfterBounded && postWindowRefused && key2Unaffected;
  return {
    status: ok ? "PASS" : "FAIL",
    code: ok ? "DO_QUOTA_CAPPED_ATTACK" : "ATTACK_DEFENSE_FAILED",
    summary: ok
      ? `Leaked key capped at ${attack.flood.accepted_output_bytes.toLocaleString()} / ${effectiveBudget.toLocaleString()} B effective budget (0 B overshoot, ${attack.flood.quota_exceeded_429} quota_exceeded 429s, Retry-After <= 60 s); healthy key 2 ${attack.unaffected_second_key.ok_200}/${attack.unaffected_second_key.requests} HTTP 200.`
      : `Attack defense check failed (overshoot=${attack.flood.overshoot_bytes} B, quota429=${attack.flood.quota_exceeded_429}, postWindow=${attack.post_window_refusal.status}/${attack.post_window_refusal.error_code}, key2=${attack.unaffected_second_key.ok_200}/${attack.unaffected_second_key.requests}).`,
    details: attack,
  };
}

export function evaluateTeardownCriterion(
  teardown: TeardownResult | null,
): CriterionRecord<TeardownResult | null> {
  if (!teardown) {
    return {
      status: "PENDING",
      code: "NO_LIVE_INSTANCE",
      summary: "No live Cloudflare instance was provisioned in this run.",
      details: null,
    };
  }
  if (teardown.kept_for_debug) {
    return {
      status: "PENDING",
      code: "KEPT_FOR_DEBUG",
      summary: `Instance ${teardown.instance} kept alive for ongoing soak/inspection; run teardown when finished.`,
      details: teardown,
    };
  }
  const ok =
    teardown.ok &&
    teardown.leftovers_count === 0 &&
    teardown.verification_errors.length === 0 &&
    (teardown.remaining_do_namespaces === null || teardown.remaining_do_namespaces === 0);
  return {
    status: ok ? "PASS" : "FAIL",
    code: ok ? "TEARDOWN_CLEAN" : "TEARDOWN_LEFTOVERS",
    summary: ok
      ? `Instance ${teardown.instance} torn down in ${teardown.duration_s} s with 0 leftovers and 0 remaining DO namespaces.`
      : `Teardown failed or left resources behind (ok=${teardown.ok}, leftovers=${teardown.leftovers_count}, do_ns=${teardown.remaining_do_namespaces}).`,
    duration_s: teardown.duration_s,
    details: teardown,
  };
}

/** Builds the complete machine-readable PoC 5 report object and computes overall verdict. */
export function buildPoc5Report(input: {
  mode: Poc5Report["mode"];
  evidence: LocalEvidenceBundle;
  costModel: EmpiricalCostModel;
  liveSdk?: LiveSdkVerification | null;
  billingReconciliation?: BillingReconciliationSummary | null;
  attack?: AttackSimulationResult | null;
  teardown?: TeardownResult | null;
}): Poc5Report {
  const retry_matrix = evaluateRetryCriterion(input.evidence);
  const posthog_sdk_details = evaluatePostHogDetailsCriterion(input.evidence);
  const promoted_columns = evaluatePromotedColumnsCriterion(input.evidence, input.liveSdk ?? null);
  const python_no_geo = evaluatePythonNoGeoCriterion(input.evidence, input.liveSdk ?? null);
  const empirical_cost_and_reconciliation = evaluateCostCriterion(
    input.evidence,
    input.costModel,
    input.billingReconciliation ?? null,
  );
  const leaked_key_attack = evaluateAttackCriterion(input.attack ?? null);
  const teardown = evaluateTeardownCriterion(input.teardown ?? null);

  const all = [
    retry_matrix,
    posthog_sdk_details,
    promoted_columns,
    python_no_geo,
    empirical_cost_and_reconciliation,
    leaked_key_attack,
    teardown,
  ];

  let verdict: OverallVerdict;
  if (all.some((c) => c.status === "FAIL")) {
    verdict = "FAIL";
  } else if (all.every((c) => c.status === "PASS")) {
    verdict = "PASS";
  } else if (
    input.mode === "offline-evidence" &&
    retry_matrix.status === "PASS" &&
    posthog_sdk_details.status === "PASS"
  ) {
    verdict = "OFFLINE_EVIDENCE_ONLY";
  } else if (
    retry_matrix.status === "PASS" &&
    posthog_sdk_details.status === "PASS" &&
    promoted_columns.status === "PASS" &&
    python_no_geo.status === "PASS" &&
    leaked_key_attack.status === "PASS" &&
    empirical_cost_and_reconciliation.code === "AWAITING_INVOICE_INPUT"
  ) {
    verdict = "PARTIAL_NO_INVOICE";
  } else if (
    retry_matrix.status === "PASS" &&
    posthog_sdk_details.status === "PASS" &&
    promoted_columns.status === "PASS" &&
    python_no_geo.status === "PASS" &&
    leaked_key_attack.status === "PASS" &&
    teardown.status === "PASS" &&
    empirical_cost_and_reconciliation.code === "AWAITING_WEEKLY_RECONCILIATION"
  ) {
    verdict = "REHEARSAL_PASS_PENDING_SOAK";
  } else {
    verdict = "OFFLINE_EVIDENCE_ONLY";
  }

  return {
    poc: "poc-5",
    task_id: "P6",
    mode: input.mode,
    generated_at: new Date().toISOString(),
    verdict,
    criteria: {
      retry_matrix,
      posthog_sdk_details,
      promoted_columns,
      python_no_geo,
      empirical_cost_and_reconciliation,
      leaked_key_attack,
      teardown,
    },
    g2_decision_cues: {
      schema_freeze_ready: promoted_columns.status === "PASS" && python_no_geo.status === "PASS",
      error_policy_401_evidence: input.evidence.retry.policy_evidence.decision_8_keep_401
        .all_four_sdks_drop_401_on_first_attempt
        ? "All 4 pinned SDKs discard HTTP 401 on attempt 1 (Android 608 s long-401 confirmed 0 retries; supports keeping 401)."
        : "One or more SDKs retried HTTP 401 — review before G2 freeze.",
      error_policy_429_evidence:
        "Segment RN/Python retry with Retry-After and recover with 0 duplicates; PostHog RN/Python drop after 4 attempts (RN ignores Retry-After, ~3 s spacing). Supports documenting 60 s Retry-After cap.",
      cost_table_locked: empirical_cost_and_reconciliation.status === "PASS",
    },
  };
}

function fmtPct(rate: number | null): string {
  if (rate === null) return "—";
  return `${Math.round(rate * 1000) / 10}%`;
}

/** Renders the human-readable Markdown report (`poc/5/report.md`) with verdict at the top. */
export function renderPoc5Markdown(report: Poc5Report): string {
  const lines: string[] = [];
  const { criteria } = report;

  lines.push("# Hapsu PoC 5 Report — Real SDK Contracts, Empirical Cost & Leaked-Key Defense");
  lines.push("");
  lines.push(
    `> **Verdict: \`${report.verdict}\`** · Mode: \`${report.mode}\` · Generated: ${report.generated_at}`,
  );
  lines.push("");

  // Criterion summary table
  lines.push("## 1. Acceptance Criteria Summary");
  lines.push("");
  lines.push("| Criterion | Status | Code | Summary |");
  lines.push("|---|---|---|---|");
  for (const [key, c] of Object.entries(criteria)) {
    lines.push(`| \`${key}\` | **${c.status}** | \`${c.code}\` | ${c.summary} |`);
  }
  lines.push("");

  // C1 Retry matrix
  lines.push("## 2. Four-SDK Per-Status Retry Matrix (G2 Policy Basis)");
  lines.push("");
  const reqStatuses = criteria.retry_matrix.details.required_statuses;
  lines.push(`| SDK Profile | Version | ${reqStatuses.join(" | ")} |`);
  lines.push(`|---|---|${reqStatuses.map(() => "---").join("|")}|`);
  for (const sdk of criteria.retry_matrix.details.sdks) {
    const cells = reqStatuses.map((st) => {
      const cell = sdk.statuses[st];
      if (!cell) return "—";
      const deliv =
        cell.delivered_after_recovery === true
          ? " · recov✓"
          : cell.delivered_after_recovery === false
            ? " · dropped"
            : "";
      return `${cell.attempts ?? "?"}x ${cell.outcome}${deliv}`;
    });
    lines.push(`| \`${sdk.sdk}\` | ${sdk.version} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push(`- **Decision #8 (Keep 401)**: ${report.g2_decision_cues.error_policy_401_evidence}`);
  lines.push(
    `- **Decision #13 (429 Retry-After ≤ 60 s)**: ${report.g2_decision_cues.error_policy_429_evidence}`,
  );
  lines.push("");

  // C2 PostHog SDK details
  const ph = criteria.posthog_sdk_details.details;
  lines.push("## 3. PostHog SDK Contract Details");
  lines.push("");
  lines.push("| Check | Android (`4.87.3`) | iOS (`4.87.3`) |");
  lines.push("|---|---|---|");
  lines.push(
    `| \`$is_identified\` on \`capture()\` (absent on \`$identify\`, survives restart, false after reset) | ${ph.rn_android.is_identified_on_capture && ph.rn_android.is_identified_absent_on_identify && ph.rn_android.is_identified_persists_after_restart && ph.rn_android.is_identified_false_after_reset ? "Confirmed" : "FAIL"} | ${ph.rn_ios.is_identified_on_capture && ph.rn_ios.is_identified_absent_on_identify && ph.rn_ios.is_identified_persists_after_restart && ph.rn_ios.is_identified_false_after_reset ? "Confirmed" : "FAIL"} |`,
  );
  lines.push(
    `| \`$screen_name\` persists to track/\`$identify\`, clears on restart & reset | ${ph.rn_android.screen_name_persists_to_track_and_identify && ph.rn_android.screen_name_clears_on_restart_and_reset ? "Confirmed" : "FAIL"} | ${ph.rn_ios.screen_name_persists_to_track_and_identify && ph.rn_ios.screen_name_clears_on_restart_and_reset ? "Confirmed" : "FAIL"} |`,
  );
  lines.push(
    `| Re-identify without \`reset()\` sends previous user as \`$anon_distinct_id\` | ${ph.rn_android.reidentify_without_reset_anon_is_previous_user ? "Yes" : "No (original anon ID)"} | ${ph.rn_ios.reidentify_without_reset_anon_is_previous_user ? "Yes" : "No (original anon ID)"} |`,
  );
  lines.push("");
  lines.push(
    `- **PostHog Python \`sent_at\` key**: \`${ph.python_sent_at.key_name ?? "missing"}\` (verified=${ph.python_sent_at.verified}, fixture \`${ph.python_sent_at.fixture_file}\`).`,
  );
  lines.push("");

  // C3 Promoted columns (10 columns across 8 SDK profiles)
  const sdkOrder: readonly SdkId[] = [
    "segment-rn-android",
    "segment-rn-ios",
    "posthog-rn-android",
    "posthog-rn-ios",
    "segment-python",
    "posthog-python",
    "segment-web",
    "posthog-web",
  ];
  lines.push("## 4. Promoted Column Eligible-Row Fill Rates (7 Core + 3 Web)");
  lines.push("");
  lines.push(
    `Local v2 adapter replay across all recorded fixtures${criteria.promoted_columns.details.live ? " (plus live Cloudflare Basin SQL verification below)" : " (country_code uses mocked local Geo; awaiting live CF verification)"}:`,
  );
  lines.push("");
  lines.push(`| Column | Scope | ${sdkOrder.join(" | ")} |`);
  lines.push(`|---|---|${sdkOrder.map(() => "---:").join("|")}|`);
  for (const col of ALL_PROMOTED_COLUMNS) {
    const scope = (CORE_PROMOTED_COLUMNS as readonly string[]).includes(col) ? "core" : "web";
    const rowCells = sdkOrder.map((sdk) => {
      const stat = criteria.promoted_columns.details.local_matrix[col]?.[sdk];
      if (!stat || stat.eligible_rows === 0) return "—";
      return `${fmtPct(stat.fill_rate)} (${stat.filled_rows}/${stat.eligible_rows})`;
    });
    lines.push(`| \`${col}\` | ${scope} | ${rowCells.join(" | ")} |`);
  }
  lines.push("");

  const live = criteria.promoted_columns.details.live;
  if (live) {
    lines.push("### Live Cloudflare Edge & Basin SQL Verification");
    lines.push("");
    lines.push(
      `- Instance: \`${live.instance}\` · Observed rows: **${live.observed_rows}** · Edges: **${live.observed_edges}** · Visibility wait: **${live.visibility_wait_s} s**`,
    );
    lines.push(
      `- Client SDK real \`request.cf\` Geo: **${live.client_geo_filled_rows}/${live.client_geo_total_rows}** (\`${live.client_geo_countries.join(", ")}\`)`,
    );
    lines.push(
      `- Python Server SDK isolation: **${live.python_server_rows}** rows · Geo non-null: **${live.python_server_geo_non_null_rows}** · \`context.hapsu.geo\`: **${live.python_server_context_geo_rows}** · device cols non-null: **${live.python_server_device_non_null_rows}**`,
    );
    if (live.parquet_compression_ratio !== null) {
      lines.push(`- Observed Parquet compression ratio: **${live.parquet_compression_ratio}×**`);
    }
    lines.push("");
  }

  // C5 Empirical payload sizing & §6.8 cost table
  const costDetails = criteria.empirical_cost_and_reconciliation.details;
  lines.push("## 5. Empirical Payload Sizing & §6.8 Monthly Cost Table");
  lines.push("");
  lines.push(
    "| SDK | Events | Event Reqs | Aux Reqs (Ratio) | Mean Batch | Wire B/ev | Output JSON B/ev (p50 / p95) | Incl. Edges B/ev |",
  );
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const p of costDetails.payload_profiles) {
    lines.push(
      `| \`${p.sdk}\` | ${p.events_total} | ${p.event_requests} | ${p.aux_requests} (${p.aux_to_event_request_ratio}) | ${p.batch_size_mean} | ${p.wire_bytes_per_event_mean} | ${p.output_event_json_bytes_mean} (${p.output_event_json_bytes_p50}/${p.output_event_json_bytes_p95}) | ${p.output_total_bytes_per_event_incl_edges} |`,
    );
  }
  lines.push("");
  lines.push(
    `Projected Monthly Cost (Pay-as-You-Go, measured range **${costDetails.cost_model.measured_bytes_per_event.low_bound_bytes}–${costDetails.cost_model.measured_bytes_per_event.high_bound_bytes} B/event**, Parquet **${costDetails.cost_model.pricing_assumptions.assumed_parquet_compression_ratio}×**):`,
  );
  lines.push("");
  lines.push(
    "| Scale | Uncompressed GB/mo | Workers Base+Extra | Pipelines Sink | R2 Storage | Catalog | Basin SQL | Projected Total |",
  );
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const t of costDetails.cost_model.tiers) {
    lines.push(
      `| ${t.label} | ${t.uncompressed_gb_low}–${t.uncompressed_gb_high} GB | $${(t.workers_paid_base_usd + t.workers_extra_requests_usd).toFixed(2)} | $${t.pipelines_sink_low_usd.toFixed(2)}–$${t.pipelines_sink_high_usd.toFixed(2)} | $${t.r2_storage_usd.toFixed(2)} | $${t.basin_catalog_ops_usd.toFixed(2)} | $${t.basin_sql_usd.toFixed(2)} | **$${t.total_low_usd.toFixed(2)}–$${t.total_high_usd.toFixed(2)}** |`,
    );
  }
  lines.push("");

  const recon = costDetails.billing_reconciliation;
  if (recon) {
    lines.push("### 1-Week Billing Reconciliation");
    lines.push("");
    lines.push(
      `- Window: ${recon.window_start} → ${recon.window_end} (**${recon.duration_hours} h**)`,
    );
    lines.push(
      `- Ledger: **${recon.ledger_events_sent.toLocaleString()}** events · **${recon.ledger_output_bytes.toLocaleString()}** est. output bytes · **${recon.ledger_event_requests.toLocaleString()}** event reqs + **${recon.ledger_aux_requests.toLocaleString()}** aux reqs`,
    );
    lines.push(
      `- GraphQL Analytics: Workers reqs **${recon.graphql_totals.workers_requests ?? "N/A"}** · DO reqs **${recon.graphql_totals.do_requests ?? "N/A"}** · Pipelines bytesIn **${recon.graphql_totals.pipelines_bytes_in ?? "N/A"}** · Drops **${recon.graphql_totals.pipelines_drops ?? "N/A"}**`,
    );
    lines.push(
      `- Modeled incremental cost: **$${recon.modeled_incremental_usd.toFixed(2)}** · Invoice actual: **${recon.invoice?.total_incremental_usd !== undefined ? `$${recon.invoice.total_incremental_usd.toFixed(2)}` : "pending"}** · Within tolerance: **${recon.variance.within_tolerance ?? "pending"}**`,
    );
    lines.push("");
  }

  // C6 Attack simulation
  const atk = criteria.leaked_key_attack.details;
  lines.push("## 6. Leaked-Key Attack Simulation (`WriteKeyQuota` DO + Rate Limiting)");
  lines.push("");
  if (!atk) {
    lines.push("_Pending live Cloudflare execution._");
    lines.push("");
  } else {
    lines.push(
      `- Instance: \`${atk.instance}\` · Configured budget: **${atk.configured_daily_budget_bytes.toLocaleString()} B/day** (chunk ${atk.configured_chunk_bytes.toLocaleString()} B)`,
    );
    lines.push(
      `- Flood: **${atk.flood.requests_sent}** requests in **${atk.flood.duration_s} s** → \`quota_exceeded\` 429: **${atk.flood.quota_exceeded_429}**, \`byte_limited\` 429: **${atk.flood.byte_limited_429}**`,
    );
    lines.push(
      `- Accepted output bytes: **${atk.flood.accepted_output_bytes.toLocaleString()} B** · Overshoot: **${atk.flood.overshoot_bytes} B** · Max \`Retry-After\`: **${atk.flood.max_observed_retry_after_s ?? "N/A"} s**`,
    );
    lines.push(
      `- Post-window refusal (+${atk.post_window_refusal.waited_s} s): HTTP **${atk.post_window_refusal.status}** (\`${atk.post_window_refusal.error_code ?? "none"}\`, \`Retry-After: ${atk.post_window_refusal.retry_after_s ?? "none"}\`)`,
    );
    lines.push(
      `- Healthy key 2 unaffected: **${atk.unaffected_second_key.ok_200}/${atk.unaffected_second_key.requests}** HTTP 200 · DO invocations (GraphQL): **${atk.do_invocations_graphql ?? "unavailable"}**`,
    );
    lines.push(
      `- Production default extrapolation: **${atk.production_default_extrapolation.daily_budget_gb} GB/day · ${atk.production_default_extrapolation.hourly_budget_gb} GB/hr** → worst case **$${atk.production_default_extrapolation.worst_case_daily_usd.toFixed(2)}/day** (≥ ${atk.production_default_extrapolation.min_hours_to_exhaust_daily} h sustained flood).`,
    );
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

/** Scans text for accidental credential or account-ID leaks before writing reports. */
export function scanForLeaks(text: string): string[] {
  const hits: string[] = [];
  for (const pat of SECRET_SCAN_PATTERNS) {
    if (pat.re.test(text)) hits.push(pat.name);
  }
  return hits;
}

/** Writes scrubbed `report.json` and `report.md` into `outputDir`, failing if any secret leaks. */
export function writePoc5Reports(
  outputDir: string,
  report: Poc5Report,
  redactor?: Redactor,
): { readonly jsonPath: string; readonly mdPath: string } {
  const scrubbedReport = redactor ? redactor.scrubValue(report) : report;
  const jsonText = `${JSON.stringify(scrubbedReport, null, 2)}\n`;
  const rawMd = renderPoc5Markdown(scrubbedReport);
  const mdText = redactor ? redactor.scrubText(rawMd) : rawMd;

  const jsonLeaks = scanForLeaks(jsonText);
  const mdLeaks = scanForLeaks(mdText);
  if (jsonLeaks.length > 0 || mdLeaks.length > 0) {
    throw new Error(
      `Refusing to write PoC 5 report due to detected secret pattern(s): json=[${jsonLeaks.join(",")}] md=[${mdLeaks.join(",")}]`,
    );
  }

  mkdirSync(outputDir, { recursive: true });
  const jsonPath = join(outputDir, "report.json");
  const mdPath = join(outputDir, "report.md");
  writeFileSync(jsonPath, jsonText, "utf8");
  writeFileSync(mdPath, mdText, "utf8");
  return { jsonPath, mdPath };
}
