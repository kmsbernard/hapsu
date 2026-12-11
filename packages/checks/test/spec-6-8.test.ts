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
    readonly threshold?: string;
    readonly measured: Record<string, unknown>;
  }[];
}

interface Poc2Report {
  readonly freshness: { readonly events: { readonly upper: { readonly p95: number } } };
  readonly operator_review: {
    readonly runbook_verdict: { readonly code: string };
  };
  readonly results: readonly {
    readonly id: string;
    readonly status: string;
    readonly measured: Record<string, unknown> | null;
  }[];
}

interface Poc3Report {
  readonly verdict: string;
  readonly followup_status: {
    readonly a_expiry_and_recheck: string;
    readonly b_pipelines_rewrite: string;
  };
  readonly criteria: readonly {
    readonly id: string;
    readonly verdict: string;
    readonly measured: Record<string, unknown>;
  }[];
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

interface PocReportsBundle {
  readonly poc1: Poc1Report;
  readonly poc2: Poc2Report;
  readonly poc3: Poc3Report;
  readonly poc4: Poc4Report;
  readonly poc5: Poc5Report;
  readonly g2State: "open" | "done";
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

function extractMatch(text: string, pattern: RegExp, label: string): RegExpExecArray {
  const match = pattern.exec(text);
  expect(match, label).not.toBeNull();
  return match as RegExpExecArray;
}

function extractNumber(text: string, pattern: RegExp, label: string): number {
  const match = extractMatch(text, pattern, label);
  const raw = match[1]?.replace(/,/g, "");
  expect(raw, label).toBeDefined();
  const value = Number(raw);
  expect(Number.isFinite(value), `${label} must be finite`).toBe(true);
  return value;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function mutateOnce(source: string, target: string, replacement: string): string {
  expect(source, `mutation target not found: ${target}`).toContain(target);
  const mutated = source.replace(target, replacement);
  expect(mutated).not.toBe(source);
  return mutated;
}

function assertCostSpecMatchesReport(markdown: string, report: Poc5Report): void {
  const costModel = report.criteria.empirical_cost_and_reconciliation.details.cost_model;
  const table = parseSpecTable(markdown, "6.8.cost");

  expect(table.headers).toHaveLength(5);
  expect(table.headers.slice(1, 4)).toEqual(costModel.tiers.map((tier) => tier.label));
  expect(costModel.tiers).toHaveLength(3);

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
  const expectedItems = [...numericRows.map((entry) => entry.item), gdprItem, totalItem];

  // Validate raw row count, column widths, and unique labels before indexing by item
  expect(table.rows).toHaveLength(expectedItems.length);
  for (const [index, row] of table.rows.entries()) {
    expect(row, `cost table row ${index + 1} column width`).toHaveLength(table.headers.length);
  }
  const rawItems = table.rows.map((row) => stripMarkdown(row[0] ?? ""));
  expect(new Set(rawItems).size, "duplicate item labels in 6.8.cost").toBe(rawItems.length);
  expect(rawItems).toEqual(expectedItems);

  const byItem = new Map(table.rows.map((row) => [stripMarkdown(row[0] ?? ""), row]));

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
    expect(parsedTotal, `Total @ ${tier.label}`).toEqual([tier.total_low_usd, tier.total_high_usd]);
    expect([roundCents(sumLow), roundCents(sumHigh)]).toEqual(parsedTotal);
  }

  // Check key measured model inputs and uncompressed GB bounds cited in spec 6.8
  const { low_bound_bytes, high_bound_bytes, weighted_blended_bytes } =
    costModel.measured_bytes_per_event;
  const compression = costModel.pricing_assumptions.assumed_parquet_compression_ratio;
  expect(markdown).toContain(String(low_bound_bytes));
  expect(markdown).toContain(high_bound_bytes.toLocaleString("en-US"));
  expect(markdown).toContain(weighted_blended_bytes.toLocaleString("en-US"));
  expect(markdown).toContain(`${compression}×`);

  const pipelinesDriver = byItem.get("Basin Pipelines (2 sets)")?.[4] ?? "";
  for (const tier of costModel.tiers) {
    expect(pipelinesDriver).toContain(
      `${tier.uncompressed_gb_low}–${tier.uncompressed_gb_high} GB`,
    );
  }

  const totalDriver = byItem.get(totalItem)?.[4] ?? "";
  const [t10, t50, t100] = costModel.tiers;
  if (!t10 || !t50 || !t100) throw new Error("expected 3 cost tiers in docs/evidence/poc-5.json");
  expect(totalDriver).toContain(`${formatUsd(t10.total_low_usd)}/mo at 10M`);
  expect(totalDriver).toContain(
    `${formatUsd(t50.total_low_usd)}–${formatUsd(t50.total_high_usd)}/mo at 50M`,
  );
  expect(totalDriver).toContain(
    `${formatUsd(t100.total_low_usd)}–${formatUsd(t100.total_high_usd)}/mo at 100M`,
  );
}

function assertDay0SpecMatchesReport(markdown: string, report: Day0Report): void {
  // Heading verdict, date, and PASS/WARN/FAIL counts
  const heading = /^## Day 0 Smoke Live Results \((.+)\)$/m.exec(markdown)?.[1];
  expect(heading, "Day 0 heading").toBeDefined();

  const date = report.generated_at.slice(0, 10);
  const counts = { PASS: 0, WARN: 0, FAIL: 0 };
  for (const result of report.results) {
    counts[result.status]++;
  }
  expect(report.verdict.failed_checks).toEqual([]);
  expect(heading).toContain(`Completed ${date}`);
  expect(heading).toContain(`\`${report.verdict.code}\``);
  expect(heading).toContain(`PASS ${counts.PASS} / WARN ${counts.WARN} / FAIL ${counts.FAIL}`);

  // Table structure and 9 check rows
  const table = parseSpecTable(markdown, "6.8.day0");
  expect(table.headers).toHaveLength(4);
  expect(report.results).toHaveLength(9);
  expect(table.rows).toHaveLength(report.results.length);

  const byId = new Map<number, { readonly result: string; readonly findings: string }>();
  for (const [index, row] of table.rows.entries()) {
    expect(row, `Day 0 row ${index + 1} column width`).toHaveLength(table.headers.length);
    const id = Number(stripMarkdown(row[0] ?? ""));
    const status = stripMarkdown(row[2] ?? "");
    const findings = row[3] ?? "";
    const jsonCheck = report.results[index];
    expect(jsonCheck).toBeDefined();
    expect(id).toBe(jsonCheck?.id);
    expect(status).toBe(jsonCheck?.status);
    expect(byId.has(id), `duplicate Day 0 id ${id}`).toBe(false);
    byId.set(id, { result: status, findings });
  }

  const detailsOf = (id: number): Record<string, unknown> => {
    const check = report.results.find((entry) => entry.id === id);
    expect(check).toBeDefined();
    return check?.details ?? {};
  };

  // Check 1: Partitioning & pruning
  const d1 = detailsOf(1);
  const f1 = byId.get(1)?.findings ?? "";
  expect(extractNumber(f1, /format_version=(\d+)/, "Day 0 check 1 format_version")).toBe(
    d1.format_version,
  );
  expect(extractMatch(f1, /sort_order=([^\s,`]+)/, "Day 0 check 1 sort_order")[1]).toBe(
    d1.sort_order,
  );
  expect(f1).toContain("system column #1 **`__ingest_ts`**");
  expect(d1.has___ingest_ts).toBe(true);
  expect((d1.columns as readonly string[])[0]).toBe("__ingest_ts");
  expect(f1).toContain("partition **`day(__ingest_ts)`**");
  expect(d1.partition_field_names).toEqual(["__ingest_ts_day"]);

  const fullMetrics = d1.actual_metrics_full as { files_scanned: number; bytes_scanned: number };
  const receivedAtMetrics = d1.actual_metrics_received_at_future as {
    files_scanned: number;
    bytes_scanned: number;
  };
  const ingestMetrics = d1.actual_metrics_ingest_ts_future as {
    files_scanned: number;
    bytes_scanned: number;
  };
  const fullMatch = extractMatch(f1, /full `(\d+) files \/ ([\d,]+) B`/, "Day 0 check 1 full");
  expect(Number(fullMatch[1])).toBe(fullMetrics.files_scanned);
  expect(Number(fullMatch[2]?.replace(/,/g, ""))).toBe(fullMetrics.bytes_scanned);
  const recvMatch = extractMatch(
    f1,
    /metadata `(\d+) files \/ ([\d,]+) B`/,
    "Day 0 check 1 received_at metadata",
  );
  expect(Number(recvMatch[1])).toBe(receivedAtMetrics.files_scanned);
  expect(Number(recvMatch[2]?.replace(/,/g, ""))).toBe(receivedAtMetrics.bytes_scanned);
  expect(d1.pruned_by_received_at).toBe(false);
  const ingestMatch = extractMatch(
    f1,
    /`__ingest_ts` `(\d+) files \/ ([\d,]+) B` \(manifest pruning triggered\)/,
    "Day 0 check 1 __ingest_ts pruning",
  );
  expect(Number(ingestMatch[1])).toBe(ingestMetrics.files_scanned);
  expect(Number(ingestMatch[2]?.replace(/,/g, ""))).toBe(ingestMetrics.bytes_scanned);
  expect(d1.pruned_by___ingest_ts).toBe(true);

  // Check 2: JSON & timestamp physical round-trip — bind Markdown physical-type claims to iceberg_types_subset
  const d2 = detailsOf(2);
  const f2 = byId.get(2)?.findings ?? "";
  const types = d2.iceberg_types_subset as Record<string, string>;

  const tsMatch = extractMatch(
    f2,
    /(\d+)\s+timestamp columns\s*=\s*`([^`]+)`/,
    "Day 0 check 2 timestamp columns claim",
  );
  const tsCols = ["received_at", "occurred_at", "original_at", "sent_at"] as const;
  expect(Number(tsMatch[1])).toBe(tsCols.length);
  for (const col of tsCols) {
    expect(types[col], `iceberg_types_subset.${col} vs Markdown`).toBe(tsMatch[2]);
  }

  const jsonColsMatch = extractMatch(
    f2,
    /`properties`\/`traits`\/`context`\s*=\s*`([^`]+)`/,
    "Day 0 check 2 JSON payload columns claim",
  );
  for (const col of ["properties", "traits", "context"] as const) {
    expect(types[col], `iceberg_types_subset.${col} vs Markdown`).toBe(jsonColsMatch[1]);
  }

  const normVerMatch = extractMatch(
    f2,
    /`normalization_version`\s*=\s*`([^`]+)`/,
    "Day 0 check 2 normalization_version claim",
  );
  expect(
    types.normalization_version,
    "iceberg_types_subset.normalization_version vs Markdown",
  ).toBe(normVerMatch[1]);

  expect(f2).toContain("Nested paths (`context.os.name`), `$` keys, and UTF-8 Korean strings OK");
  expect((d2.nested_context as { status: number }).status).toBe(200);
  expect((d2.dollar_key as { status: number }).status).toBe(200);
  expect((d2.timestamp_roundtrip as { status: number }).status).toBe(200);
  const numSection = d2.numeric_int_vs_str as {
    status: number;
    rows: readonly { amt_int: number; amt_str: null; kr_note: string }[];
  };
  expect(numSection.status).toBe(200);
  const numRow = numSection.rows[0];
  expect(numRow?.kr_note.length).toBeGreaterThan(0);
  const numGetterMatch = extractMatch(
    f2,
    /`json_get_int=(-?\d+)`\s*\/\s*`json_get_str=(null|[^`]+)`/,
    "Day 0 check 2 numeric getter claim",
  );
  expect(Number(numGetterMatch[1])).toBe(numRow?.amt_int);
  expect(numGetterMatch[2]).toBe(String(numRow?.amt_str));

  // Check 3: REST scan-byte metrics
  const d3 = detailsOf(3);
  const f3 = byId.get(3)?.findings ?? "";
  expect(d3.http_status).toBe(200);
  expect(d3.result_keys).toContain("metrics");
  expect(f3).toContain("`result.metrics`");
  const metricKeys = Object.keys(
    (d3.full_response_sample as { result: { metrics: Record<string, number> } }).result.metrics,
  );
  for (const key of metricKeys) {
    expect(f3).toContain(key);
  }

  // Check 4: Schema-violation drop & visibility latency
  const d4 = detailsOf(4);
  const f4 = byId.get(4)?.findings ?? "";
  const invalidCommitMatch = extractMatch(
    f4,
    /HTTP `(\d+) committed:(\d+)`/,
    "Day 0 check 4 violating send response",
  );
  const invalidBody = JSON.parse(String(d4.invalid_http_body)) as {
    result: { committed: number };
  };
  expect(Number(invalidCommitMatch[1])).toBe(d4.invalid_http_status);
  expect(Number(invalidCommitMatch[2])).toBe(invalidBody.result.committed);
  expect(
    extractNumber(f4, /\*\*(\d+) rows ingested \(silent drop\)\*\*/, "Day 0 check 4 silent drop"),
  ).toBe(d4.invalid_rows_landed);
  expect(
    extractNumber(f4, /valid row ingested \((\d+) row\)/, "Day 0 check 4 valid row ingested"),
  ).toBe(d4.valid_rows_landed);
  expect(extractNumber(f4, /~(\d+)\s*s \(~2 min\)/, "Day 0 check 4 visibility latency")).toBe(
    Math.round(report.bootstrap.latency_sec),
  );
  expect(f4).toContain("GraphQL pipeline dataset returned empty array");
  expect(d4.graphql_pipeline_datasets).toEqual([]);

  // Check 5: Account spend-cap API
  const d5 = detailsOf(5);
  const f5 = byId.get(5)?.findings ?? "";
  const alertStatus = extractNumber(
    f5,
    /Alerting API returned `HTTP (\d+)`/,
    "Day 0 check 5 alerting API status",
  );
  expect(alertStatus).toBe(d5.available_alerts_status);
  expect(alertStatus).toBe(d5.policies_status);
  expect(d5.has_detected_basin_or_r2_hard_cap).toBe(false);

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
  const revSection = d6.revenue_dedup_qualify as {
    status: number;
    rows: readonly { purchases: number; gross: number }[];
  };
  const sqlOkStatus = extractNumber(f6, /all returned `(\d+)`/, "Day 0 check 6 SQL status");
  expect(sqlOkStatus).toBe(notIn.status);
  expect(sqlOkStatus).toBe(notExists.status);
  expect(sqlOkStatus).toBe(revSection.status);

  const userA1Claim = extractNumber(
    f6,
    /\(`user_a1`, (\d+) rows\)/,
    "Day 0 check 6 user_a1 row count",
  );
  expect(userA1Claim).toBe(notIn.rows.find((row) => row.person_id === "user_a1")?.distinct_events);
  expect(userA1Claim).toBe(
    notExists.rows.find((row) => row.person_id === "user_a1")?.distinct_events,
  );

  const revMatch = extractMatch(
    f6,
    /`purchases=(\d+), gross=(\d+)`/,
    "Day 0 check 6 revenue collapse claim",
  );
  const revRow = revSection.rows[0];
  expect(Number(revMatch[1])).toBe(revRow?.purchases);
  expect(Number(revMatch[2])).toBe(revRow?.gross);
  expect(d6.revenue_exact_38).toBe(true);

  const minByClaim = extractNumber(
    f6,
    /`MIN_BY` unsupported \(`HTTP (\d+)`\)/,
    "Day 0 check 6 MIN_BY status",
  );
  expect(minByClaim).toBe((d6.min_by_support as { status: number }).status);

  // Check 7: TTL/GDPR two-phase commit, compaction & snapshots
  const d7 = detailsOf(7);
  const f7 = byId.get(7)?.findings ?? "";
  expect(
    extractNumber(
      f7,
      /`snapshot-expiration` minimum `(\d+)d`/,
      "Day 0 check 7 snapshot expiration minimum",
    ),
  ).toBe(d7.min_snapshot_days_confirmed);
  expect(extractNumber(f7, /On ([\d,]+) rows:/, "Day 0 check 7 bulk row count")).toBe(
    d7.c1_bulk_rows,
  );
  const commitMatch = extractMatch(
    f7,
    /`events` commit (\d+\.\d+)\s*s \/ `identity_edges` (\d+\.\d+)\s*s/,
    "Day 0 check 7 commit timings",
  );
  expect(commitMatch[1]).toBe((Number(d7.events_2phase_commit_ms) / 1000).toFixed(2));
  expect(commitMatch[2]).toBe((Number(d7.edges_delete_commit_ms) / 1000).toFixed(2));
  expect(
    extractNumber(f7, /(\d+) GDPR target rows remaining/, "Day 0 check 7 GDPR target remaining"),
  ).toBe(d7.gdpr_target_remaining);
  const keptMatch = extractMatch(
    f7,
    /([\d,]+)\/([\d,]+) kept rows intact/,
    "Day 0 check 7 kept rows intact",
  );
  expect(Number(keptMatch[1]?.replace(/,/g, ""))).toBe(d7.keep_rows_remaining);
  expect(Number(keptMatch[2]?.replace(/,/g, ""))).toBe(d7.keep_rows_expected);
  const prepMatch = extractMatch(
    f7,
    /during the (\d+)\s*s prepare window \(`snap_changed=(True|False)`/,
    "Day 0 check 7 prepare window",
  );
  expect(Number(prepMatch[1])).toBe(Math.round(Number(d7.c1_prep_seconds)));
  expect(prepMatch[2] === "True").toBe(d7.snapshot_changed_during_prep);

  // Check 8: Iceberg merge-on-read
  const d8 = detailsOf(8);
  const f8 = byId.get(8)?.findings ?? "";
  const posDelMatch = extractMatch(
    f8,
    /`added-position-deletes=(True|False)`/,
    "Day 0 check 8 added-position-deletes",
  );
  expect(posDelMatch[1] === "True").toBe(d8.used_position_delete_files);
  expect((d8.snapshot_summary as Record<string, string>)["total-position-deletes"]).toBe("0");
  expect(f8).toContain("`CoW`");

  // Check 9: Reserved words & identifiers
  const d9 = detailsOf(9);
  const f9 = byId.get(9)?.findings ?? "";
  expect(
    extractNumber(
      f9,
      /`SELECT`\/`WHERE`\/`GROUP BY`\/`ORDER BY` \(`(\d+)`\)/,
      "Day 0 check 9 unquoted SQL status",
    ),
  ).toBe(200);
  expect(d9.select_err).toBeNull();
  expect(d9.group_err).toBeNull();
}

function assertPocsSpecMatchesReports(markdown: string, reports: PocReportsBundle): void {
  const table = parseSpecTable(markdown, "6.8.pocs");
  expect(table.headers).toEqual(["#", "PoC", "What Is Verified", "Pass Criteria"]);
  expect(table.rows).toHaveLength(5);
  for (const [index, row] of table.rows.entries()) {
    expect(row, `6.8.pocs row ${index + 1} column width`).toHaveLength(table.headers.length);
    expect(stripMarkdown(row[1] ?? "").length).toBeGreaterThan(0);
    expect(stripMarkdown(row[2] ?? "").length).toBeGreaterThan(0);
    expect(stripMarkdown(row[3] ?? "").length).toBeGreaterThan(0);
  }
  expect(table.rows.map((row) => stripMarkdown(row[0] ?? ""))).toEqual(["1", "2", "3", "4", "5"]);

  // --- PoC 1 ---
  const { poc1, poc2, poc3, poc4, poc5, g2State } = reports;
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
  const timeline30MaxSec = extractNumber(c1, /30d\s*<\s*(\d+)\s*s/, "PoC 1 30d timeline threshold");
  const funnelMaxUsd = extractNumber(c1, /≤\s*\$(\d+\.\d+)/, "PoC 1 6-month funnel cost ceiling");
  const maxErrorPct = extractNumber(
    c1,
    /(\d+)% error on unique-user funnel & revenue sum/,
    "PoC 1 accuracy error threshold",
  );
  expect(maxErrorPct).toBe(0);
  expect(c1).toContain("record `EXPLAIN` estimate vs. `result.metrics.bytes_scanned`");

  const p1ById = new Map(poc1.criteria.map((entry) => [entry.id, entry]));
  const funnelLatency = p1ById.get("funnel_6m_latency");
  if (!funnelLatency) throw new Error("missing funnel_6m_latency in docs/evidence/poc-1.json");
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
  expect(p1ById.get("accuracy_funnel")?.threshold).toBe(`${maxErrorPct}%`);
  expect(p1ById.get("accuracy_revenue")?.verdict).toBe("pass");
  expect(p1ById.get("accuracy_revenue")?.threshold).toBe(`${maxErrorPct}%`);
  expect(p1ById.get("explain_vs_measured")?.verdict).toBe("measured");

  // --- PoC 2 ---
  const v2 = table.rows[1]?.[2] ?? "";
  const c2 = table.rows[1]?.[3] ?? "";
  const minSoakHours = extractNumber(v2, /≥\s*(\d+)\s*hours/, "PoC 2 soak duration requirement");
  const maxLostAcked = extractNumber(
    c2,
    /(\d+)\s+lost acknowledged events after pre-validation/,
    "PoC 2 lost acknowledged events criterion",
  );
  const visMaxSec = extractNumber(
    c2,
    /visibility latency p95\s+\*\*<\s*(\d+)\s*s\*\*/,
    "PoC 2 visibility latency p95 threshold",
  );
  const maxSchemaDrops = extractNumber(
    c2,
    /(\d+)\s+schema-violation drops at Pipelines/,
    "PoC 2 schema-violation drops criterion",
  );
  expect(c2).toContain("stable CPU ms/request");

  expect(poc2.operator_review.runbook_verdict.code).toBe("PASS");
  const p2ById = new Map(poc2.results.map((entry) => [entry.id, entry]));

  // Bind soak duration, zero loss, visibility p95, zero drops, deploys, and CPU stability
  expect(p2ById.get("C1")?.status).toBe("PASS");
  expect(Number(p2ById.get("C1")?.measured?.traffic_hours)).toBeGreaterThanOrEqual(minSoakHours);

  expect(maxLostAcked).toBe(0);
  expect(p2ById.get("C3")?.status).toBe("PASS");
  const c3Lanes = p2ById.get("C3")?.measured?.lanes as Record<string, { ackedMissing: number }>;
  expect(c3Lanes.e?.ackedMissing).toBe(maxLostAcked);
  expect(c3Lanes.p?.ackedMissing).toBe(maxLostAcked);
  expect(c3Lanes.f?.ackedMissing).toBe(maxLostAcked);
  expect(p2ById.get("C4")?.status).toBe("PASS");
  expect(Number(p2ById.get("C4")?.measured?.missing)).toBe(maxLostAcked);

  expect(p2ById.get("C5")?.status).toBe("PASS");
  expect(poc2.freshness.events.upper.p95).toBeLessThan(visMaxSec);

  expect(maxSchemaDrops).toBe(0);
  expect(p2ById.get("C6")?.status).toBe("PASS");
  expect(Number(p2ById.get("C6")?.measured?.rejected_leaked)).toBe(maxSchemaDrops);
  expect(p2ById.get("C7")?.status).toBe("PASS");
  expect(Number(p2ById.get("C7")?.measured?.userErrorsTotal)).toBe(maxSchemaDrops);
  expect(Number(p2ById.get("C7")?.measured?.decodeErrors)).toBe(maxSchemaDrops);

  expect(p2ById.get("C9")?.status).toBe("PASS");
  expect(p2ById.get("C10")?.status).toBe("PASS");

  // --- PoC 3 (preserve documented G1 exception for TTL < 30 s) ---
  const c3 = table.rows[2]?.[3] ?? "";
  const ttlMaxSec = extractNumber(c3, /TTL\s*<\s*(\d+)\s*s/, "PoC 3 TTL threshold");
  const maxOrphans = extractNumber(
    c3,
    /(\d+)\s+orphan files on failure/,
    "PoC 3 zero-orphan criterion",
  );
  const maxRecheckTargetRows = extractNumber(
    c3,
    /confirming (\d+) target rows/,
    "PoC 3 follow-up target rows criterion",
  );
  expect(c3).toContain("`snap_changed=True` concurrent commit succeeds");
  expect(c3).toContain("shared-device other-user data intact");
  expect(c3).toContain("Physical deletion of old R2 objects");
  expect(c3).toContain("rewriting a Pipelines-written partition");

  const p3ById = new Map(poc3.criteria.map((entry) => [entry.id, entry]));
  expect(poc3.verdict).toBe("NO_GO_POC3");
  expect(p3ById.get("ttl_under_30s")?.verdict).toBe("FAIL");
  expect(Number(p3ById.get("ttl_under_30s")?.measured.job_exec_s)).toBeGreaterThanOrEqual(
    ttlMaxSec,
  );
  expect(p3ById.get("concurrent_commit_snap_changed")?.verdict).toBe("PASS");
  expect(p3ById.get("gdpr_365_day_user_deleted")?.verdict).toBe("PASS");
  expect(p3ById.get("shared_device_other_user_intact")?.verdict).toBe("PASS");

  expect(maxOrphans).toBe(0);
  expect(p3ById.get("commit_failure_no_orphans")?.verdict).toBe("PASS");
  expect(Number(p3ById.get("commit_failure_no_orphans")?.measured.final_orphans)).toBe(maxOrphans);

  expect(maxRecheckTargetRows).toBe(0);
  expect(p3ById.get("recheck_no_resurrection")?.verdict).toBe("PASS");
  expect(Number(p3ById.get("recheck_no_resurrection")?.measured.target_rows_left)).toBe(
    maxRecheckTargetRows,
  );
  expect(Number(p3ById.get("recheck_no_resurrection")?.measured.days_changed)).toBe(0);
  expect(p3ById.get("old_files_gone_after_expiry")?.verdict).toBe("PASS");
  expect(Number(p3ById.get("old_files_gone_after_expiry")?.measured.still_in_r2)).toBe(0);
  expect(poc3.followup_status.a_expiry_and_recheck).toBe("PASS");
  expect(p3ById.get("followup_b_pipelines_rewrite")?.verdict).toBe("PASS");
  expect(poc3.followup_status.b_pipelines_rewrite).toBe("PASS");

  // --- PoC 4 ---
  const v4 = table.rows[3]?.[2] ?? "";
  const c4 = table.rows[3]?.[3] ?? "";
  const deployMaxMin = extractNumber(
    c4,
    /Initial deploy\s+\*\*<\s*(\d+)\s*min\*\*/,
    "PoC 4 initial deploy threshold",
  );
  const cacheMaxMs = extractNumber(c4, /cache hit\s+`<\s*(\d+)\s*ms`/, "PoC 4 cache hit threshold");
  expect(v4).toContain("teardown");
  expect(c4).toContain("OAuth/Access auth and static/`EXPLAIN` guardrails working");
  expect(poc4.verdict).toBe("PASS");
  expect(poc4.criteria.init.status).toBe("PASS");
  expect(poc4.criteria.init.measured.init_duration_s).toBeLessThan(deployMaxMin * 60);
  expect(poc4.criteria.auth.status).toBe("PASS");
  expect(poc4.criteria.guards.status).toBe("PASS");
  expect(poc4.criteria.cache.status).toBe("PASS");
  expect(poc4.criteria.cache.measured.p95_ms).toBeLessThan(cacheMaxMs);
  expect(poc4.criteria.teardown.status).toBe("PASS");

  // --- PoC 5 ---
  const poc5Row = table.rows[4];
  expect(poc5Row).toBeDefined();
  const verified = poc5Row?.[2] ?? "";
  const criteria = poc5Row?.[3] ?? "";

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

  // 1) Retry matrix statuses cited in Markdown match report
  for (const status of ["401", "400", "413", "429", "503"]) {
    expect(verified).toContain(status);
    expect(poc5.criteria.retry_matrix.details.required_statuses).toContain(status);
  }
  expect(poc5.criteria.retry_matrix.details.sdks.length).toBeGreaterThanOrEqual(6);
  for (const sdk of poc5.criteria.retry_matrix.details.sdks) {
    expect(sdk.required_statuses_covered, sdk.sdk).toBe(true);
  }

  // 2) PostHog RN & Python contract details cited in Markdown match report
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

  // 3) Promoted columns count cited in Markdown matches report matrix
  const corePromotedCount = extractNumber(
    verified,
    /eligible-row fill rates for the (\d+) promoted columns/,
    "PoC 5 promoted column count",
  );
  const corePromotedCols = [
    "session_id",
    "view_name",
    "platform",
    "os_name",
    "os_version",
    "app_version",
    "country_code",
  ] as const;
  const webPromotedCols = ["page_host", "page_path", "referrer_host"] as const;
  expect(corePromotedCount).toBe(corePromotedCols.length);
  const matrixCols = Object.keys(poc5.criteria.promoted_columns.details.local_matrix);
  for (const col of [...corePromotedCols, ...webPromotedCols]) {
    expect(matrixCols).toContain(col);
  }

  // 4) Explicitly bind Markdown "no Geo on Python server events" claim to report evidence
  expect(stripMarkdown(verified)).toMatch(/\bno Geo on Python server events\b/i);
  const noGeo = poc5.criteria.python_no_geo.details;
  expect(noGeo.local_verified).toBe(true);
  expect(noGeo.live.python_server_rows).toBeGreaterThan(0);
  expect(noGeo.live.python_server_geo_non_null_rows).toBe(0);
  expect(noGeo.live.python_server_context_geo_rows).toBe(0);
  expect(noGeo.live.python_server_device_non_null_rows).toBe(0);
  expect(noGeo.live.python_server_wrong_platform_rows).toBe(0);

  // 5) Cost model, 1-week $0 reconciliation, G2 schema freeze, error policy & DO quota bounds
  expect(verified).toContain("1-week bill reconciliation");
  const recon = poc5.criteria.empirical_cost_and_reconciliation.details.billing_reconciliation;
  expect(recon.duration_hours).toBe(168);
  expect(recon.variance.within_tolerance).toBe(true);
  const billedWeekUsd = extractNumber(criteria, /the week bills \$(\d+)/, "PoC 5 weekly invoice");
  expect(recon.invoice.total_incremental_usd).toBe(billedWeekUsd);

  expect(criteria).toContain("§6.8 cost model");
  expect(criteria).toContain("freeze the production stream schema");
  expect(poc5.g2_decision_cues.cost_table_locked).toBe(true);
  expect(poc5.g2_decision_cues.schema_freeze_ready).toBe(true);
  expect(g2State).toBe("done");

  expect(criteria).toContain("`401`");
  expect(criteria).toContain("`429` `quota_exceeded`");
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

  const quotaBoundsMatch = extractMatch(
    criteria,
    /default\s+(\d+)\s*GB\/day\s*·\s*(\d+)\s*GB\/hr,\s*worst case\s*~?\$(\d+)\/day/,
    "PoC 5 default DO quota bounds",
  );
  expect(Number(quotaBoundsMatch[1])).toBe(attack.production_default_extrapolation.daily_budget_gb);
  expect(Number(quotaBoundsMatch[2])).toBe(
    attack.production_default_extrapolation.hourly_budget_gb,
  );
  expect(Number(quotaBoundsMatch[3])).toBe(
    attack.production_default_extrapolation.worst_case_daily_usd,
  );
}

const SPEC_REL = "docs/spec/6.8-cost-and-gates.md";
const specMarkdown = readRepoFile(SPEC_REL);
const poc5 = readJson<Poc5Report>("docs/evidence/poc-5.json");
const day0 = readJson<Day0Report>("docs/day0-smoke-report.json");
const pocBundle: PocReportsBundle = {
  poc1: readJson<Poc1Report>("docs/evidence/poc-1.json"),
  poc2: readJson<Poc2Report>("docs/evidence/poc-2.json"),
  poc3: readJson<Poc3Report>("docs/evidence/poc-3.json"),
  poc4: readJson<Poc4Report>("docs/evidence/poc-4.json"),
  poc5,
  g2State: parseGates(readRepoFile(GATES_REL)).G2,
};

describe("spec 6.8.cost regression against docs/evidence/poc-5.json", () => {
  it("rejects approximate or placeholder cells in parseDollarRange", () => {
    expect(() => parseDollarRange("~$6 / mo")).toThrow();
    expect(() => parseDollarRange("TBD (measure)")).toThrow();
    expect(() => parseDollarRange("$2.50 – $10+")).toThrow();
    expect(parseDollarRange("**$5.51**")).toEqual([5.51, 5.51]);
    expect(parseDollarRange("**$8.07 – $14.71**")).toEqual([8.07, 14.71]);
  });

  it("matches all tier column headers, component dollar rows, and totals to docs/evidence/poc-5.json", () => {
    assertCostSpecMatchesReport(specMarkdown, poc5);
  });

  it("fails on duplicate cost rows, row width drift, or drifted dollar amounts", () => {
    const withDuplicate = mutateOnce(
      specMarkdown,
      "| Workers Paid base | $5.00 | $5.00 | $5.00 | Includes 10M requests |",
      [
        "| Workers Paid base | $99.00 | $99.00 | $99.00 | Duplicate row |",
        "| Workers Paid base | $5.00 | $5.00 | $5.00 | Includes 10M requests |",
      ].join("\n"),
    );
    expect(() => assertCostSpecMatchesReport(withDuplicate, poc5)).toThrow();

    const wrongWidth = mutateOnce(
      specMarkdown,
      "| Workers Paid base | $5.00 | $5.00 | $5.00 | Includes 10M requests |",
      "| Workers Paid base | $5.00 | $5.00 | $5.00 |",
    );
    expect(() => assertCostSpecMatchesReport(wrongWidth, poc5)).toThrow();

    const wrongAmount = mutateOnce(
      specMarkdown,
      "| Workers Paid base | $5.00 | $5.00 | $5.00 | Includes 10M requests |",
      "| Workers Paid base | $9.00 | $5.00 | $5.00 | Includes 10M requests |",
    );
    expect(() => assertCostSpecMatchesReport(wrongAmount, poc5)).toThrow();
  });
});

describe("spec 6.8.day0 regression against docs/day0-smoke-report.json", () => {
  it("matches the Day 0 heading and all nine check rows against docs/day0-smoke-report.json", () => {
    assertDay0SpecMatchesReport(specMarkdown, day0);
  });

  it("fails if Day 0 physical-type claims in Markdown drift from iceberg_types_subset", () => {
    const mutatedTimestamp = mutateOnce(
      specMarkdown,
      "4 timestamp columns = `timestamp`",
      "4 timestamp columns = `string`",
    );
    expect(() => assertDay0SpecMatchesReport(mutatedTimestamp, day0)).toThrow();

    const mutatedJsonCols = mutateOnce(
      specMarkdown,
      "`properties`/`traits`/`context` = `string`",
      "`properties`/`traits`/`context` = `json`",
    );
    expect(() => assertDay0SpecMatchesReport(mutatedJsonCols, day0)).toThrow();

    const mutatedNormVer = mutateOnce(
      specMarkdown,
      "`normalization_version` = `int`",
      "`normalization_version` = `string`",
    );
    expect(() => assertDay0SpecMatchesReport(mutatedNormVer, day0)).toThrow();
  });
});

describe("spec 6.8.pocs regression against docs/evidence/poc-5.json and poc-1..4.json", () => {
  it("matches all five mandatory PoC rows against committed reports", () => {
    assertPocsSpecMatchesReports(specMarkdown, pocBundle);
  });

  it("fails if material PoC 2, PoC 3, or PoC 5 claims drift in Markdown", () => {
    const mutatedPoc2Lost = mutateOnce(
      specMarkdown,
      "0 lost acknowledged events after pre-validation",
      "100 lost acknowledged events after pre-validation",
    );
    expect(() => assertPocsSpecMatchesReports(mutatedPoc2Lost, pocBundle)).toThrow();

    const mutatedPoc2Drops = mutateOnce(
      specMarkdown,
      "0 schema-violation drops at Pipelines",
      "10 schema-violation drops at Pipelines",
    );
    expect(() => assertPocsSpecMatchesReports(mutatedPoc2Drops, pocBundle)).toThrow();

    const mutatedPoc3Orphans = mutateOnce(
      specMarkdown,
      "0 orphan files on failure",
      "100 orphan files on failure",
    );
    expect(() => assertPocsSpecMatchesReports(mutatedPoc3Orphans, pocBundle)).toThrow();

    const mutatedPoc5NoGeo = mutateOnce(
      specMarkdown,
      "**no Geo on Python server events**",
      "**Geo on all Python server events**",
    );
    expect(() => assertPocsSpecMatchesReports(mutatedPoc5NoGeo, pocBundle)).toThrow();
  });
});
