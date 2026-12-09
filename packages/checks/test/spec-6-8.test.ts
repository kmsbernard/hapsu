// spec: 6.8.cost
// spec: 6.8.day0
// spec: 6.8.pocs

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GATES_REL, parseGates } from "../src/issue-audit.ts";
import { repoRoot, splitTableRow } from "./repo.ts";

interface MarkdownTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

interface Poc5CostTier {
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

interface Poc5Report {
  readonly poc: string;
  readonly mode: string;
  readonly verdict: string;
  readonly criteria: {
    readonly retry_matrix: {
      readonly status: string;
      readonly details: {
        readonly required_statuses: readonly string[];
        readonly sdks: readonly {
          readonly sdk: string;
          readonly required_statuses_covered: boolean;
        }[];
        readonly policy_evidence: {
          readonly decision_8_keep_401: {
            readonly all_four_sdks_drop_401_on_first_attempt: boolean;
            readonly android_long_401_confirmed: boolean;
          };
          readonly decision_13_quota_429_cap_60s: {
            readonly segment_rn_survives_and_delivers: boolean;
            readonly posthog_rn_drops_after_4_attempts_ignoring_retry_after: boolean;
            readonly segment_python_requeues_with_retry_after: boolean;
            readonly posthog_python_drops_after_4_attempts: boolean;
          };
        };
      };
    };
    readonly posthog_sdk_details: {
      readonly status: string;
      readonly details: {
        readonly rn_android: {
          readonly is_identified_on_capture: boolean;
          readonly is_identified_absent_on_identify: boolean;
          readonly is_identified_persists_after_restart: boolean;
          readonly is_identified_false_after_reset: boolean;
          readonly screen_name_persists_to_track_and_identify: boolean;
          readonly screen_name_clears_on_restart_and_reset: boolean;
          readonly reidentify_without_reset_anon_is_previous_user: boolean;
        };
        readonly rn_ios: {
          readonly is_identified_on_capture: boolean;
          readonly is_identified_absent_on_identify: boolean;
          readonly is_identified_persists_after_restart: boolean;
          readonly is_identified_false_after_reset: boolean;
          readonly screen_name_persists_to_track_and_identify: boolean;
          readonly screen_name_clears_on_restart_and_reset: boolean;
          readonly reidentify_without_reset_anon_is_previous_user: boolean;
        };
        readonly python_sent_at: {
          readonly verified: boolean;
          readonly key_name: string;
        };
      };
    };
    readonly promoted_columns: {
      readonly status: string;
      readonly details: {
        readonly local_matrix: Readonly<Record<string, unknown>>;
      };
    };
    readonly python_no_geo: {
      readonly status: string;
      readonly details: {
        readonly local_verified: boolean;
        readonly live: {
          readonly python_server_rows: number;
          readonly python_server_geo_non_null_rows: number;
          readonly python_server_context_geo_rows: number;
          readonly python_server_device_non_null_rows: number;
          readonly python_server_wrong_platform_rows: number;
        };
      };
    };
    readonly empirical_cost_and_reconciliation: {
      readonly status: string;
      readonly details: {
        readonly cost_model: {
          readonly pricing_assumptions: {
            readonly workers_paid_base_usd: number;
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
          readonly tiers: readonly Poc5CostTier[];
        };
        readonly billing_reconciliation: {
          readonly duration_hours: number;
          readonly modeled_incremental_usd: number;
          readonly invoice: {
            readonly total_incremental_usd: number;
          };
          readonly variance: {
            readonly within_tolerance: boolean;
          };
        };
      };
    };
    readonly leaked_key_attack: {
      readonly status: string;
      readonly details: {
        readonly flood: {
          readonly quota_exceeded_429: number;
          readonly overshoot_bytes: number;
          readonly max_observed_retry_after_s: number;
        };
        readonly post_window_refusal: {
          readonly status: number;
          readonly error_code: string;
          readonly retry_after_s: number;
        };
        readonly unaffected_second_key: {
          readonly requests: number;
          readonly ok_200: number;
        };
        readonly production_default_extrapolation: {
          readonly daily_budget_gb: number;
          readonly hourly_budget_gb: number;
          readonly worst_case_daily_usd: number;
        };
      };
    };
    readonly teardown: {
      readonly status: string;
    };
  };
  readonly g2_decision_cues: {
    readonly schema_freeze_ready: boolean;
    readonly cost_table_locked: boolean;
  };
}

interface Day0Report {
  readonly generated_at: string;
  readonly verdict: {
    readonly code: string;
    readonly failed_checks: readonly unknown[];
  };
  readonly bootstrap: {
    readonly latency_sec: number;
  };
  readonly results: readonly {
    readonly id: number;
    readonly name: string;
    readonly status: "PASS" | "WARN" | "FAIL";
    readonly summary: string;
    readonly details: Record<string, unknown>;
  }[];
}

interface Poc1Report {
  readonly verdict: { readonly code: string; readonly failed_criteria: readonly unknown[] };
  readonly criteria: readonly {
    readonly id: string;
    readonly verdict: string;
    readonly measured: Record<string, unknown>;
  }[];
}

interface Poc2Report {
  readonly freshness: { readonly events: { readonly upper: { readonly p95: number } } };
  readonly operator_review: {
    readonly runbook_verdict: { readonly code: string };
  };
  readonly results: readonly { readonly id: string; readonly status: string }[];
}

interface Poc3Report {
  readonly verdict: string;
  readonly followup_status: {
    readonly a_expiry_and_recheck: string;
    readonly b_pipelines_rewrite: string;
  };
  readonly criteria: readonly { readonly id: string; readonly verdict: string }[];
}

interface Poc4Report {
  readonly verdict: string;
  readonly criteria: {
    readonly init: {
      readonly status: string;
      readonly measured: { readonly init_duration_s: number };
    };
    readonly auth: { readonly status: string };
    readonly guards: { readonly status: string };
    readonly cache: { readonly status: string; readonly measured: { readonly p95_ms: number } };
    readonly teardown: { readonly status: string };
  };
}

function readRepoFile(rel: string): string {
  return readFileSync(path.join(repoRoot, rel), "utf8");
}

function readJson<T>(rel: string): T {
  return JSON.parse(readRepoFile(rel)) as T;
}

function stripMarkdown(cell: string): string {
  return cell.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
}

function parseSpecTable(markdown: string, specId: string): MarkdownTable {
  const lines = markdown.split("\n");
  const markerRe = new RegExp(
    `^\\s*<!--\\s*spec-id:\\s*${specId.replace(/\./g, "\\.")}\\s*-->\\s*$`,
  );
  let fence = false;
  let markerIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    if (markerRe.test(line)) {
      markerIndex = i;
      break;
    }
  }
  if (markerIndex < 0) {
    throw new Error(`Missing spec-id marker ${specId}`);
  }
  let headerIndex = markerIndex + 1;
  while (headerIndex < lines.length && (lines[headerIndex] ?? "").trim() === "") {
    headerIndex++;
  }
  const headerLine = lines[headerIndex] ?? "";
  const delimLine = lines[headerIndex + 1] ?? "";
  if (!headerLine.trim().startsWith("|") || !delimLine.includes("---")) {
    throw new Error(`Expected markdown table immediately after spec-id ${specId}`);
  }
  const headers = splitTableRow(headerLine);
  const rows: string[][] = [];
  for (let i = headerIndex + 2; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.trim().startsWith("|")) break;
    rows.push(splitTableRow(line));
  }
  return { headers, rows };
}

function parseDollarRange(cell: string): readonly [number, number] {
  const plain = stripMarkdown(cell);
  const single = /^\$(\d+(?:\.\d{2}))$/.exec(plain);
  if (single?.[1]) {
    const val = Number(single[1]);
    return [val, val];
  }
  const range = /^\$(\d+(?:\.\d{2}))\s*[–-]\s*\$(\d+(?:\.\d{2}))$/.exec(plain);
  if (range?.[1] && range[2]) {
    return [Number(range[1]), Number(range[2])];
  }
  throw new Error(`Expected exact dollar value or range, got ${JSON.stringify(cell)}`);
}

function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}

function extractNumber(text: string, pattern: RegExp, label: string): number {
  const match = pattern.exec(text);
  expect(match?.[1], label).toBeDefined();
  const value = Number(match?.[1]);
  expect(Number.isFinite(value), `${label} must be finite`).toBe(true);
  return value;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

const SPEC_REL = "docs/spec/6.8-cost-and-gates.md";
const specMarkdown = readRepoFile(SPEC_REL);
const poc5 = readJson<Poc5Report>("poc/5/report.json");
const day0 = readJson<Day0Report>("docs/day0-smoke-report.json");

describe("spec 6.8.cost regression against poc/5/report.json", () => {
  const costModel = poc5.criteria.empirical_cost_and_reconciliation.details.cost_model;
  const table = parseSpecTable(specMarkdown, "6.8.cost");

  it("rejects approximate or placeholder cells in parseDollarRange", () => {
    expect(() => parseDollarRange("~$6 / mo")).toThrow();
    expect(() => parseDollarRange("TBD (measure)")).toThrow();
    expect(() => parseDollarRange("$2.50 – $10+")).toThrow();
    expect(parseDollarRange("**$5.51**")).toEqual([5.51, 5.51]);
    expect(parseDollarRange("**$8.07 – $14.71**")).toEqual([8.07, 14.71]);
  });

  it("matches all tier column headers, component dollar rows, and totals to poc/5/report.json", () => {
    expect(table.headers.slice(1, 4)).toEqual(costModel.tiers.map((tier) => tier.label));
    expect(costModel.tiers).toHaveLength(3);

    const byItem = new Map(table.rows.map((row) => [stripMarkdown(row[0] ?? ""), row]));
    const numericRows: readonly {
      readonly item: string;
      readonly fromTier: (tier: Poc5CostTier) => readonly [number, number];
    }[] = [
      {
        item: "Workers Paid base",
        fromTier: (t) => [t.workers_paid_base_usd, t.workers_paid_base_usd],
      },
      {
        item: "Additional Workers requests",
        fromTier: (t) => [t.workers_extra_requests_usd, t.workers_extra_requests_usd],
      },
      {
        item: "Basin Pipelines (2 sets)",
        fromTier: (t) => [t.pipelines_sink_low_usd, t.pipelines_sink_high_usd],
      },
      {
        item: "R2 Storage (incl. 1–7d snapshots)",
        fromTier: (t) => [t.r2_storage_usd, t.r2_storage_usd],
      },
      {
        item: "Basin Catalog",
        fromTier: (t) => [t.basin_catalog_ops_usd, t.basin_catalog_ops_usd],
      },
      {
        item: "Basin SQL queries (incl. metadata cache)",
        fromTier: (t) => [t.basin_sql_usd, t.basin_sql_usd],
      },
      {
        item: "Weekly TTL job (hapsu-jobs)",
        fromTier: (t) => [t.cleanup_ttl_usd, t.cleanup_ttl_usd],
      },
    ];

    const totalItem = "Total (confirmed G2 model)";
    const gdprItem = "Weekly GDPR batch (hapsu-jobs)";
    expect([...byItem.keys()]).toEqual([
      ...numericRows.map((entry) => entry.item),
      gdprItem,
      totalItem,
    ]);

    for (const [tierIndex, tier] of costModel.tiers.entries()) {
      const col = tierIndex + 1;
      let sumLow = 0;
      let sumHigh = 0;
      for (const entry of numericRows) {
        const row = byItem.get(entry.item);
        expect(row, `missing row ${entry.item}`).toBeDefined();
        const parsed = parseDollarRange(row?.[col] ?? "");
        const expected = entry.fromTier(tier);
        expect(parsed, `${entry.item} @ ${tier.label}`).toEqual(expected);
        sumLow += parsed[0];
        sumHigh += parsed[1];
      }

      const totalRow = byItem.get(totalItem);
      expect(totalRow).toBeDefined();
      const parsedTotal = parseDollarRange(totalRow?.[col] ?? "");
      expect(parsedTotal, `Total @ ${tier.label}`).toEqual([
        tier.total_low_usd,
        tier.total_high_usd,
      ]);
      expect([roundCents(sumLow), roundCents(sumHigh)]).toEqual(parsedTotal);
    }

    // Check key measured model inputs and uncompressed GB bounds cited in spec 6.8
    const { low_bound_bytes, high_bound_bytes, weighted_blended_bytes } =
      costModel.measured_bytes_per_event;
    const compression = costModel.pricing_assumptions.assumed_parquet_compression_ratio;
    expect(specMarkdown).toContain(String(low_bound_bytes));
    expect(specMarkdown).toContain(high_bound_bytes.toLocaleString("en-US"));
    expect(specMarkdown).toContain(weighted_blended_bytes.toLocaleString("en-US"));
    expect(specMarkdown).toContain(`${compression}×`);

    const pipelinesDriver = byItem.get("Basin Pipelines (2 sets)")?.[4] ?? "";
    for (const tier of costModel.tiers) {
      expect(pipelinesDriver).toContain(
        `${tier.uncompressed_gb_low}–${tier.uncompressed_gb_high} GB`,
      );
    }

    const totalDriver = byItem.get(totalItem)?.[4] ?? "";
    const [t10, t50, t100] = costModel.tiers;
    if (!t10 || !t50 || !t100) throw new Error("expected 3 cost tiers in poc/5/report.json");
    expect(totalDriver).toContain(`${formatUsd(t10.total_low_usd)}/mo at 10M`);
    expect(totalDriver).toContain(
      `${formatUsd(t50.total_low_usd)}–${formatUsd(t50.total_high_usd)}/mo at 50M`,
    );
    expect(totalDriver).toContain(
      `${formatUsd(t100.total_low_usd)}–${formatUsd(t100.total_high_usd)}/mo at 100M`,
    );
  });
});

describe("spec 6.8.day0 regression against docs/day0-smoke-report.json", () => {
  const table = parseSpecTable(specMarkdown, "6.8.day0");

  it("matches the Day 0 heading verdict, date, and PASS/WARN/FAIL counts", () => {
    const heading = /^## Day 0 Smoke Live Results \((.+)\)$/m.exec(specMarkdown)?.[1];
    expect(heading).toBeDefined();

    const date = day0.generated_at.slice(0, 10);
    const counts = { PASS: 0, WARN: 0, FAIL: 0 };
    for (const result of day0.results) {
      counts[result.status]++;
    }
    expect(day0.verdict.failed_checks).toEqual([]);
    expect(heading).toContain(`Completed ${date}`);
    expect(heading).toContain(`\`${day0.verdict.code}\``);
    expect(heading).toContain(`PASS ${counts.PASS} / WARN ${counts.WARN} / FAIL ${counts.FAIL}`);
  });

  it("matches all nine Day 0 check IDs, statuses, and key measured findings", () => {
    expect(day0.results).toHaveLength(9);
    expect(table.rows).toHaveLength(day0.results.length);

    const byId = new Map<number, { readonly result: string; readonly findings: string }>();
    for (const [index, row] of table.rows.entries()) {
      const id = Number(stripMarkdown(row[0] ?? ""));
      const status = stripMarkdown(row[2] ?? "");
      const findings = row[3] ?? "";
      const jsonCheck = day0.results[index];
      expect(jsonCheck).toBeDefined();
      expect(id).toBe(jsonCheck?.id);
      expect(status).toBe(jsonCheck?.status);
      byId.set(id, { result: status, findings });
    }

    const detailsOf = (id: number): Record<string, unknown> => {
      const check = day0.results.find((entry) => entry.id === id);
      expect(check).toBeDefined();
      return check?.details ?? {};
    };

    // Check 1: Partitioning & pruning
    const d1 = detailsOf(1);
    const f1 = byId.get(1)?.findings ?? "";
    expect(d1.format_version).toBe(2);
    expect(d1.has___ingest_ts).toBe(true);
    expect(d1.pruned_by_received_at).toBe(false);
    expect(d1.pruned_by___ingest_ts).toBe(true);
    const fullMetrics = d1.actual_metrics_full as { files_scanned: number; bytes_scanned: number };
    const receivedAtMetrics = d1.actual_metrics_received_at_future as {
      files_scanned: number;
      bytes_scanned: number;
    };
    const ingestMetrics = d1.actual_metrics_ingest_ts_future as {
      files_scanned: number;
      bytes_scanned: number;
    };
    expect(f1).toContain(`format_version=${String(d1.format_version)}`);
    expect(f1).toContain(`sort_order=${String(d1.sort_order)}`);
    expect(f1).toContain("day(__ingest_ts)");
    expect(f1).toContain(
      `${fullMetrics.files_scanned} files / ${fullMetrics.bytes_scanned.toLocaleString("en-US")} B`,
    );
    expect(f1).toContain(
      `metadata \`${receivedAtMetrics.files_scanned} files / ${receivedAtMetrics.bytes_scanned.toLocaleString("en-US")} B\``,
    );
    expect(f1).toContain(
      `${ingestMetrics.files_scanned} files / ${ingestMetrics.bytes_scanned.toLocaleString("en-US")} B`,
    );

    // Check 2: JSON & timestamp physical round-trip
    const d2 = detailsOf(2);
    const f2 = byId.get(2)?.findings ?? "";
    const types = d2.iceberg_types_subset as Record<string, string>;
    expect(types.received_at).toBe("timestamp");
    expect(types.occurred_at).toBe("timestamp");
    expect(types.original_at).toBe("timestamp");
    expect(types.sent_at).toBe("timestamp");
    expect(types.properties).toBe("string");
    expect(types.traits).toBe("string");
    expect(types.context).toBe("string");
    expect(types.normalization_version).toBe("int");
    const numRow = (
      d2.numeric_int_vs_str as { rows: readonly { amt_int: number; amt_str: null }[] }
    ).rows[0];
    expect(f2).toContain(`json_get_int=${String(numRow?.amt_int)}`);
    expect(f2).toContain(`json_get_str=${String(numRow?.amt_str)}`);

    // Check 3: REST scan-byte metrics
    const d3 = detailsOf(3);
    const f3 = byId.get(3)?.findings ?? "";
    const metricKeys = Object.keys(
      (d3.full_response_sample as { result: { metrics: Record<string, number> } }).result.metrics,
    );
    for (const key of metricKeys) {
      expect(f3).toContain(key);
    }

    // Check 4: Schema-violation drop & visibility latency
    const d4 = detailsOf(4);
    const f4 = byId.get(4)?.findings ?? "";
    expect(d4.invalid_http_status).toBe(200);
    expect(d4.invalid_rows_landed).toBe(0);
    expect(d4.valid_rows_landed).toBe(1);
    expect(d4.graphql_pipeline_datasets).toEqual([]);
    expect(f4).toContain("200 committed:1");
    expect(f4).toContain(`${String(d4.invalid_rows_landed)} rows ingested`);
    expect(f4).toContain(`${String(d4.valid_rows_landed)} row`);
    expect(f4).toContain(`~${Math.round(day0.bootstrap.latency_sec)} s`);

    // Check 5: Account spend-cap API
    const d5 = detailsOf(5);
    const f5 = byId.get(5)?.findings ?? "";
    expect(d5.available_alerts_status).toBe(403);
    expect(d5.policies_status).toBe(403);
    expect(d5.has_detected_basin_or_r2_hard_cap).toBe(false);
    expect(f5).toContain(`HTTP ${String(d5.available_alerts_status)}`);

    // Check 6: Edge JOIN, windows & revenue collapse
    const d6 = detailsOf(6);
    const f6 = byId.get(6)?.findings ?? "";
    const notIn = d6.merged_user_cte_not_in as {
      status: number;
      rows: readonly { person_id: string; distinct_events: number }[];
    };
    const notExists = d6.merged_user_cte_not_exists as {
      status: number;
      rows: readonly { person_id: string; distinct_events: number }[];
    };
    expect(notIn.status).toBe(200);
    expect(notExists.status).toBe(200);
    const userA1Rows = notIn.rows.find((row) => row.person_id === "user_a1")?.distinct_events;
    expect(userA1Rows).toBe(
      notExists.rows.find((row) => row.person_id === "user_a1")?.distinct_events,
    );
    const revRow = (
      d6.revenue_dedup_qualify as { rows: readonly { purchases: number; gross: number }[] }
    ).rows[0];
    const minByStatus = (d6.min_by_support as { status: number }).status;
    expect(d6.revenue_exact_38).toBe(true);
    expect(f6).toContain(`\`user_a1\`, ${String(userA1Rows)} rows`);
    expect(f6).toContain(`purchases=${String(revRow?.purchases)}, gross=${String(revRow?.gross)}`);
    expect(f6).toContain(`HTTP ${String(minByStatus)}`);

    // Check 7: TTL/GDPR two-phase commit, compaction & snapshots
    const d7 = detailsOf(7);
    const f7 = byId.get(7)?.findings ?? "";
    const eventsCommitSec = (Number(d7.events_2phase_commit_ms) / 1000).toFixed(2);
    const edgesCommitSec = (Number(d7.edges_delete_commit_ms) / 1000).toFixed(2);
    expect(f7).toContain(`${String(d7.min_snapshot_days_confirmed)}d`);
    expect(f7).toContain(Number(d7.c1_bulk_rows).toLocaleString("en-US"));
    expect(f7).toContain(`${eventsCommitSec} s`);
    expect(f7).toContain(`${edgesCommitSec} s`);
    expect(f7).toContain(`${String(d7.gdpr_target_remaining)} GDPR target rows`);
    expect(f7).toContain(
      `${Number(d7.keep_rows_remaining).toLocaleString("en-US")}/${Number(d7.keep_rows_expected).toLocaleString("en-US")}`,
    );
    expect(f7).toContain(`${Math.round(Number(d7.c1_prep_seconds))} s`);
    expect(d7.snapshot_changed_during_prep).toBe(false);
    expect(f7).toContain("snap_changed=False");

    // Check 8: Iceberg merge-on-read
    const d8 = detailsOf(8);
    const f8 = byId.get(8)?.findings ?? "";
    expect(d8.used_position_delete_files).toBe(false);
    expect((d8.snapshot_summary as Record<string, string>)["total-position-deletes"]).toBe("0");
    expect(f8).toContain("CoW");
    expect(f8).toContain("added-position-deletes=False");

    // Check 9: Reserved words & identifiers
    const d9 = detailsOf(9);
    const f9 = byId.get(9)?.findings ?? "";
    expect(d9.select_err).toBeNull();
    expect(d9.group_err).toBeNull();
    expect(f9).toContain("200");
  });
});

describe("spec 6.8.pocs regression against poc/5/report.json and poc/1..4/report.json", () => {
  const table = parseSpecTable(specMarkdown, "6.8.pocs");

  it("lists all five mandatory PoCs with complete cells", () => {
    expect(table.headers).toEqual(["#", "PoC", "What Is Verified", "Pass Criteria"]);
    expect(table.rows.map((row) => stripMarkdown(row[0] ?? ""))).toEqual(["1", "2", "3", "4", "5"]);
    for (const row of table.rows) {
      expect(stripMarkdown(row[1] ?? "").length).toBeGreaterThan(0);
      expect(stripMarkdown(row[2] ?? "").length).toBeGreaterThan(0);
      expect(stripMarkdown(row[3] ?? "").length).toBeGreaterThan(0);
    }
  });

  it("verifies the PoC 5 row scope and pass criteria directly against poc/5/report.json", () => {
    const poc5Row = table.rows[4];
    expect(poc5Row).toBeDefined();
    const verified = poc5Row?.[2] ?? "";
    const criteria = poc5Row?.[3] ?? "";

    // Overall PoC 5 report verdict and all 7 acceptance criteria PASS
    expect(poc5.poc).toBe("poc-5");
    expect(poc5.mode).toBe("live");
    expect(poc5.verdict).toBe("PASS");
    expect(poc5.criteria.retry_matrix.status).toBe("PASS");
    expect(poc5.criteria.posthog_sdk_details.status).toBe("PASS");
    expect(poc5.criteria.promoted_columns.status).toBe("PASS");
    expect(poc5.criteria.python_no_geo.status).toBe("PASS");
    expect(poc5.criteria.empirical_cost_and_reconciliation.status).toBe("PASS");
    expect(poc5.criteria.leaked_key_attack.status).toBe("PASS");
    expect(poc5.criteria.teardown.status).toBe("PASS");

    // 1) Retry matrix statuses cited in doc row match report
    for (const status of ["401", "400", "413", "429", "503"]) {
      expect(verified).toContain(status);
      expect(poc5.criteria.retry_matrix.details.required_statuses).toContain(status);
    }
    expect(poc5.criteria.retry_matrix.details.sdks.length).toBeGreaterThanOrEqual(6);
    for (const sdk of poc5.criteria.retry_matrix.details.sdks) {
      expect(sdk.required_statuses_covered, sdk.sdk).toBe(true);
    }

    // 2) PostHog RN & Python contract details cited in doc row match report
    for (const token of ["$is_identified", "$screen_name", "$anon_distinct_id", "sent_at"]) {
      expect(verified).toContain(token);
    }
    const ph = poc5.criteria.posthog_sdk_details.details;
    for (const plat of [ph.rn_android, ph.rn_ios]) {
      expect(plat.is_identified_on_capture).toBe(true);
      expect(plat.is_identified_absent_on_identify).toBe(true);
      expect(plat.is_identified_persists_after_restart).toBe(true);
      expect(plat.is_identified_false_after_reset).toBe(true);
      expect(plat.screen_name_persists_to_track_and_identify).toBe(true);
      expect(plat.screen_name_clears_on_restart_and_reset).toBe(true);
      expect(plat.reidentify_without_reset_anon_is_previous_user).toBe(false);
    }
    expect(ph.python_sent_at.verified).toBe(true);
    expect(ph.python_sent_at.key_name).toBe("sent_at");

    // 3) All 7 core + 3 web promoted columns present in poc/5/report.json
    const matrixCols = Object.keys(poc5.criteria.promoted_columns.details.local_matrix);
    for (const col of [
      "session_id",
      "view_name",
      "platform",
      "os_name",
      "os_version",
      "app_version",
      "country_code",
      "page_host",
      "page_path",
      "referrer_host",
    ]) {
      expect(matrixCols).toContain(col);
    }

    // 4) No Geo on Python server events
    const noGeo = poc5.criteria.python_no_geo.details;
    expect(noGeo.local_verified).toBe(true);
    expect(noGeo.live.python_server_rows).toBeGreaterThan(0);
    expect(noGeo.live.python_server_geo_non_null_rows).toBe(0);
    expect(noGeo.live.python_server_context_geo_rows).toBe(0);
    expect(noGeo.live.python_server_device_non_null_rows).toBe(0);
    expect(noGeo.live.python_server_wrong_platform_rows).toBe(0);

    // 5) Cost model, 1-week $0 reconciliation, G2 schema freeze, error policy & DO quota bounds
    const recon = poc5.criteria.empirical_cost_and_reconciliation.details.billing_reconciliation;
    expect(recon.duration_hours).toBe(168);
    expect(recon.invoice.total_incremental_usd).toBe(0);
    expect(recon.variance.within_tolerance).toBe(true);
    expect(criteria).toContain("bills $0");

    expect(poc5.g2_decision_cues.cost_table_locked).toBe(true);
    expect(poc5.g2_decision_cues.schema_freeze_ready).toBe(true);
    expect(parseGates(readRepoFile(GATES_REL)).G2).toBe("done");

    const retryPolicy = poc5.criteria.retry_matrix.details.policy_evidence;
    expect(retryPolicy.decision_8_keep_401.all_four_sdks_drop_401_on_first_attempt).toBe(true);
    expect(retryPolicy.decision_8_keep_401.android_long_401_confirmed).toBe(true);

    const retryCapSec = extractNumber(criteria, /capped at (\d+)\s*s/, "PoC 5 Retry-After cap");

    const attack = poc5.criteria.leaked_key_attack.details;
    expect(attack.flood.quota_exceeded_429).toBeGreaterThan(0);
    expect(attack.flood.overshoot_bytes).toBe(0);
    expect(attack.flood.max_observed_retry_after_s).toBeLessThanOrEqual(retryCapSec);
    expect(attack.post_window_refusal.status).toBe(429);
    expect(attack.post_window_refusal.error_code).toBe("quota_exceeded");
    expect(attack.post_window_refusal.retry_after_s).toBeLessThanOrEqual(retryCapSec);
    expect(attack.unaffected_second_key.ok_200).toBe(attack.unaffected_second_key.requests);

    const quotaBoundsMatch =
      /default\s+(\d+)\s*GB\/day\s*·\s*(\d+)\s*GB\/hr,\s*worst case\s*~?\$(\d+)\/day/.exec(
        criteria,
      );
    expect(quotaBoundsMatch).not.toBeNull();
    expect(Number(quotaBoundsMatch?.[1])).toBe(
      attack.production_default_extrapolation.daily_budget_gb,
    );
    expect(Number(quotaBoundsMatch?.[2])).toBe(
      attack.production_default_extrapolation.hourly_budget_gb,
    );
    expect(Number(quotaBoundsMatch?.[3])).toBe(
      attack.production_default_extrapolation.worst_case_daily_usd,
    );
  });

  it("verifies PoC 1-4 pass-criteria rows against poc/1..4/report.json", () => {
    // PoC 1
    const poc1 = readJson<Poc1Report>("poc/1/report.json");
    const c1 = table.rows[0]?.[3] ?? "";
    expect(poc1.verdict.code).toBe("PASS");
    expect(poc1.verdict.failed_criteria).toEqual([]);
    const funnelMaxSec = extractNumber(
      c1,
      /6-month funnel\s+\*\*<\s*(\d+)\s*s\*\*/,
      "PoC 1 6-month funnel latency threshold",
    );
    const timeline7MaxSec = extractNumber(
      c1,
      /7d timeline p95\s*<\s*(\d+)\s*s/,
      "PoC 1 7d timeline p95 threshold",
    );
    const timeline30MaxSec = extractNumber(
      c1,
      /30d\s*<\s*(\d+)\s*s/,
      "PoC 1 30d timeline threshold",
    );
    const funnelMaxUsd = extractNumber(c1, /≤\s*\$(\d+\.\d+)/, "PoC 1 6-month funnel cost ceiling");

    const p1ById = new Map(poc1.criteria.map((entry) => [entry.id, entry]));
    const funnelLatency = p1ById.get("funnel_6m_latency");
    if (!funnelLatency) throw new Error("missing funnel_6m_latency in poc/1/report.json");
    const twoScan = (
      funnelLatency.measured.forms as {
        two_scan: { cold_s_600m: number; usd_600m: number };
      }
    ).two_scan;
    expect(twoScan.cold_s_600m).toBeLessThan(funnelMaxSec);
    expect(twoScan.usd_600m).toBeLessThanOrEqual(funnelMaxUsd);
    expect(Number(p1ById.get("timeline_7d_p95")?.measured.p95_two_step_s)).toBeLessThan(
      timeline7MaxSec,
    );
    expect(Number(p1ById.get("timeline_30d_p95")?.measured.p95_two_step_s)).toBeLessThan(
      timeline30MaxSec,
    );
    expect(p1ById.get("accuracy_funnel")?.verdict).toBe("pass");
    expect(p1ById.get("accuracy_revenue")?.verdict).toBe("pass");

    // PoC 2
    const poc2 = readJson<Poc2Report>("poc/2/report.json");
    const c2 = table.rows[1]?.[3] ?? "";
    const visMaxSec = extractNumber(
      c2,
      /visibility latency p95\s+\*\*<\s*(\d+)\s*s\*\*/,
      "PoC 2 visibility latency p95 threshold",
    );
    expect(poc2.operator_review.runbook_verdict.code).toBe("PASS");
    expect(poc2.freshness.events.upper.p95).toBeLessThan(visMaxSec);
    const p2ById = new Map(poc2.results.map((entry) => [entry.id, entry.status]));
    for (const checkId of ["C1", "C3", "C4", "C5", "C6", "C7", "C9", "C10"]) {
      expect(p2ById.get(checkId), `PoC 2 ${checkId}`).toBe("PASS");
    }

    // PoC 3 (G1 approved with documented TTL < 30 s exception; core concurrency, GDPR & follow-ups PASS)
    const poc3 = readJson<Poc3Report>("poc/3/report.json");
    const c3 = table.rows[2]?.[3] ?? "";
    expect(c3).toContain("TTL < 30 s");
    expect(c3).toContain("snap_changed=True");
    const p3ById = new Map(poc3.criteria.map((entry) => [entry.id, entry.verdict]));
    expect(poc3.verdict).toBe("NO_GO_POC3");
    expect(p3ById.get("ttl_under_30s")).toBe("FAIL");
    expect(p3ById.get("concurrent_commit_snap_changed")).toBe("PASS");
    expect(p3ById.get("gdpr_365_day_user_deleted")).toBe("PASS");
    expect(p3ById.get("shared_device_other_user_intact")).toBe("PASS");
    expect(p3ById.get("commit_failure_no_orphans")).toBe("PASS");
    expect(poc3.followup_status.a_expiry_and_recheck).toBe("PASS");
    expect(poc3.followup_status.b_pipelines_rewrite).toBe("PASS");

    // PoC 4
    const poc4 = readJson<Poc4Report>("poc/4/report.json");
    const c4 = table.rows[3]?.[3] ?? "";
    const deployMaxMin = extractNumber(
      c4,
      /Initial deploy\s+\*\*<\s*(\d+)\s*min\*\*/,
      "PoC 4 initial deploy threshold",
    );
    const cacheMaxMs = extractNumber(
      c4,
      /cache hit\s+`<\s*(\d+)\s*ms`/,
      "PoC 4 cache hit threshold",
    );
    expect(poc4.verdict).toBe("PASS");
    expect(poc4.criteria.init.status).toBe("PASS");
    expect(poc4.criteria.init.measured.init_duration_s).toBeLessThan(deployMaxMin * 60);
    expect(poc4.criteria.auth.status).toBe("PASS");
    expect(poc4.criteria.guards.status).toBe("PASS");
    expect(poc4.criteria.cache.status).toBe("PASS");
    expect(poc4.criteria.cache.measured.p95_ms).toBeLessThan(cacheMaxMs);
    expect(poc4.criteria.teardown.status).toBe("PASS");
  });
});
