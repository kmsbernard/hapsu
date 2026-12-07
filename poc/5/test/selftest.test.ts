import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { Redactor } from "../../../e2e/src/redact.ts";
import { parseTailAcceptedBytes, runAttackSimulation } from "../lib/attack.ts";
import {
  buildEmpiricalCostModel,
  productionDefaultExtrapolation,
  reconcileBillingWindow,
} from "../lib/cost-model.ts";
import { collectLocalEvidence } from "../lib/evidence.ts";
import { runLiveSdkVerification } from "../lib/live-sdk.ts";
import {
  buildPoc5Report,
  evaluateAttackCriterion,
  evaluatePythonNoGeoCriterion,
  renderPoc5Markdown,
  scanForLeaks,
  writePoc5Reports,
} from "../lib/report.ts";
import {
  buildSoakReconciliation,
  computeSyntheticSoakOutputBytes,
  loadSoakState,
  runBillingSoak,
  type SoakState,
} from "../lib/soak.ts";
import { ALL_PROMOTED_COLUMNS, type InvoiceReconciliationInput } from "../lib/types.ts";
import { main as poc5Main } from "../poc5.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "hapsu-poc5-selftest-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("1. collectLocalEvidence aggregates all I7/I8/Web evidence with 0 rejected events", async () => {
  const ev = await collectLocalEvidence(repoRoot);
  assert.equal(ev.normalization_version, 2);
  assert.equal(ev.retry.sdks.length, 6);
  for (const sdk of ev.retry.sdks) {
    assert.equal(sdk.required_statuses_covered, true, `${sdk.sdk} missing required statuses`);
  }
  assert.equal(
    ev.retry.policy_evidence.decision_8_keep_401.all_four_sdks_drop_401_on_first_attempt,
    true,
  );
  assert.equal(ev.retry.policy_evidence.decision_8_keep_401.android_long_401_confirmed, true);
  assert.equal(
    ev.retry.policy_evidence.decision_13_quota_429_cap_60s.segment_rn_survives_and_delivers,
    true,
  );
  assert.equal(
    ev.retry.policy_evidence.decision_13_quota_429_cap_60s
      .posthog_rn_drops_after_4_attempts_ignoring_retry_after,
    true,
  );

  // PostHog details (Android, iOS, Python sent_at)
  for (const plat of [ev.posthog_details.rn_android, ev.posthog_details.rn_ios]) {
    assert.equal(plat.is_identified_on_capture, true);
    assert.equal(plat.is_identified_absent_on_identify, true);
    assert.equal(plat.is_identified_persists_after_restart, true);
    assert.equal(plat.is_identified_false_after_reset, true);
    assert.equal(plat.screen_name_persists_to_track_and_identify, true);
    assert.equal(plat.screen_name_clears_on_restart_and_reset, true);
    assert.equal(plat.reidentify_without_reset_anon_is_previous_user, false);
  }
  assert.equal(ev.posthog_details.python_sent_at.verified, true);
  assert.equal(ev.posthog_details.python_sent_at.key_name, "sent_at");

  // Payload profiles across all 8 SDK profiles (4 primary × platforms + 2 web)
  assert.equal(ev.payload_profiles.length, 8);
  for (const profile of ev.payload_profiles) {
    assert.ok(profile.events_total > 0, `${profile.sdk} had 0 events`);
    assert.equal(profile.rejected_total, 0, `${profile.sdk} had rejected events`);
    assert.ok(profile.output_event_json_bytes_mean > 400, `${profile.sdk} output bytes too low`);
    if (profile.kind === "server_python") {
      assert.equal(profile.promoted_columns.country_code.filled_rows, 0);
      assert.equal(profile.promoted_columns.os_name.filled_rows, 0);
      assert.equal(profile.promoted_columns.app_version.filled_rows, 0);
      assert.deepEqual(profile.promoted_columns.platform.sample_values, ["server"]);
    }
    if (profile.kind === "client_web") {
      assert.equal(profile.promoted_columns.page_host.fill_rate, 1);
      assert.equal(profile.promoted_columns.page_path.fill_rate, 1);
      assert.deepEqual(profile.promoted_columns.platform.sample_values, ["web"]);
    }
  }

  // All 10 promoted columns present in matrix
  for (const col of ALL_PROMOTED_COLUMNS) {
    assert.ok(ev.promoted_column_matrix[col], `missing promoted column ${col}`);
  }
});

test("2. buildEmpiricalCostModel and productionDefaultExtrapolation compute accurate bounds", async () => {
  const ev = await collectLocalEvidence(repoRoot);
  const model = buildEmpiricalCostModel(ev.payload_profiles, 7.2);

  assert.equal(model.pricing_assumptions.assumed_parquet_compression_ratio, 7.2);
  assert.equal(model.tiers.length, 3);
  const [t10, t50, t100] = model.tiers;
  assert.ok(t10 && t50 && t100);
  // 10M events/mo fits entirely inside 50 GB Pipelines free tier
  assert.equal(t10.pipelines_sink_low_usd, 0);
  assert.equal(t10.pipelines_sink_high_usd, 0);
  assert.ok(t10.total_low_usd >= 5 && t10.total_high_usd < 10);
  // 100M events/mo exceeds 50 GB free tier so Pipelines sink > $0
  assert.ok(t100.pipelines_sink_high_usd > 0);
  assert.ok(t100.total_low_usd < t100.total_high_usd);

  const def = productionDefaultExtrapolation();
  assert.equal(def.daily_budget_gb, 100);
  assert.equal(def.hourly_budget_gb, 12);
  assert.equal(def.worst_case_daily_usd, 6);
  assert.equal(def.min_hours_to_exhaust_daily, 8.33);
  assert.equal(def.max_boundary_burst_gb, 24);
});

test("3. reconcileBillingWindow checks tolerance boundaries strictly", () => {
  const baseInput = {
    windowStart: "2026-12-01T00:00:00Z",
    windowEnd: "2026-12-08T00:00:00Z",
    ledgerEventsSent: 1_400_000,
    ledgerEdgesExpected: 28_000,
    ledgerOutputBytes: 2_100_000_000,
    ledgerEventRequests: 140_000,
    ledgerAuxRequests: 14_000,
    basinSqlEventsObserved: 1_400_000,
    dailySnapshots: [
      {
        date: "2026-12-01..2026-12-08",
        start_iso: "2026-12-01T00:00:00Z",
        end_iso: "2026-12-08T00:00:00Z",
        workers_requests: 155_000,
        workers_errors: 0,
        do_requests: 280,
        pipelines_events_bytes_in: 2_150_000_000,
        pipelines_events_records_in: 1_400_000,
        pipelines_events_decode_errors: 0,
        pipelines_events_user_errors: 0,
        pipelines_edges_bytes_in: 10_000_000,
        pipelines_edges_records_in: 28_000,
        pipelines_edges_decode_errors: 0,
        pipelines_edges_user_errors: 0,
      },
    ],
  };

  // No invoice -> within_tolerance null
  const noInv = reconcileBillingWindow({ ...baseInput, invoice: null });
  assert.equal(noInv.duration_hours, 168);
  assert.equal(noInv.variance.within_tolerance, null);

  // Matching invoice -> PASS
  const goodInv: InvoiceReconciliationInput = {
    billing_period_start: "2026-12-01",
    billing_period_end: "2026-12-08",
    source: "cf-dashboard",
    total_incremental_usd: 0.12,
  };
  const good = reconcileBillingWindow({ ...baseInput, invoice: goodInv });
  assert.equal(good.variance.within_tolerance, true);

  // Huge billing divergence -> FAIL
  const bad = reconcileBillingWindow({
    ...baseInput,
    invoice: { ...goodInv, total_incremental_usd: 15.0 },
  });
  assert.equal(bad.variance.within_tolerance, false);
});

test("4. runLiveSdkVerification validates live Geo on clients and no-Geo on Python servers (pass + leak fail)", async () => {
  const receivedEvents: Record<string, unknown>[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith("https://ingest.test")) {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      const parsed = JSON.parse(bodyStr) as {
        batch?: Record<string, unknown>[];
        properties?: Record<string, unknown>;
      };
      const items = Array.isArray(parsed.batch) ? parsed.batch : [parsed];
      for (const item of items) {
        const props = (item.properties ?? {}) as Record<string, unknown>;
        const sdk = String(props.poc5_sdk ?? "unknown");
        const isWeb = sdk.includes("web");
        receivedEvents.push({
          event_id: item.messageId ?? item.uuid ?? `ev-${receivedEvents.length}`,
          event_kind: item.type ?? "track",
          event_name: item.event ?? "$pageview",
          view_name: null,
          page_host: isWeb ? "127.0.0.1" : null,
          page_path: isWeb ? "/direct" : null,
          referrer_host: null,
          distinct_id: "u1",
          distinct_id_kind: "user",
          user_id: "u1",
          anonymous_id: null,
          session_id: sdk.startsWith("posthog") ? "s1" : null,
          platform: isWeb ? "web" : sdk.includes("ios") ? "ios" : "android",
          os_name: isWeb ? "mac os x" : sdk.includes("ios") ? "ios" : "android",
          os_version: "16",
          app_version: isWeb ? null : "1.0.0",
          country_code: "KR",
          source_protocol: sdk.startsWith("segment") ? "segment" : "posthog",
          sdk_name: sdk,
          sdk_version: "1.0.0",
          properties: JSON.stringify(props),
          context: JSON.stringify({ hapsu: { geo: { country: "KR" } } }),
        });
      }
      return jsonResponse({ success: true });
    }
    if (url.includes("/basin-sql/query/")) {
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { query: string };
      if (reqBody.query.includes("COUNT(DISTINCT event_id)")) {
        return jsonResponse({
          success: true,
          result: {
            schema: [{ name: "n" }],
            rows: [{ n: receivedEvents.length }],
            metrics: { bytes_scanned: 1024, files_scanned: 1, r2_requests_count: 1, cache_hits: 0 },
          },
          errors: [],
        });
      }
      if (reqBody.query.includes("identity_edges")) {
        return jsonResponse({
          success: true,
          result: {
            schema: [{ name: "n" }],
            rows: [{ n: 12 }],
            metrics: { bytes_scanned: 512, files_scanned: 1, r2_requests_count: 1, cache_hits: 0 },
          },
          errors: [],
        });
      }
      return jsonResponse({
        success: true,
        result: {
          schema: [],
          rows: receivedEvents,
          metrics: { bytes_scanned: 25_000, files_scanned: 2, r2_requests_count: 2, cache_hits: 0 },
        },
        errors: [],
      });
    }
    throw new Error(`Unexpected URL in mock fetch: ${url}`);
  };

  let injectPythonGeoLeak = false;
  const mockPython = async ({ runTag }: { runTag: string }) => {
    for (const sdk of ["segment-python", "posthog-python"]) {
      receivedEvents.push({
        event_id: `${runTag}-${sdk}-1`,
        event_kind: "track",
        event_name: "Order Completed",
        view_name: null,
        page_host: null,
        page_path: null,
        referrer_host: null,
        distinct_id: "py-u1",
        distinct_id_kind: "user",
        user_id: "py-u1",
        anonymous_id: null,
        session_id: null,
        platform: "server",
        os_name: null,
        os_version: null,
        app_version: null,
        country_code: injectPythonGeoLeak ? "US" : null,
        source_protocol: sdk.startsWith("segment") ? "segment" : "posthog",
        sdk_name: sdk,
        sdk_version: "2.4.0",
        properties: JSON.stringify({ poc5_run_tag: runTag, poc5_sdk: sdk }),
        context: JSON.stringify(injectPythonGeoLeak ? { hapsu: { geo: { country: "US" } } } : {}),
      });
    }
    return {
      ok: true,
      segment: { sent_events: 1, errors: [] },
      posthog: { sent_events: 1, errors: [] },
    };
  };

  // Pass case
  const liveOk = await runLiveSdkVerification({
    repoRoot,
    instance: "hapsu-p6-test01",
    bucket: "hapsu-p6-test01",
    projectId: "p6",
    ingestUrl: "https://ingest.test",
    writeKey: "hk_00000000000000000000000000000001",
    accountId: "11111111111111111111111111111111",
    sqlToken: "tok_test_sql",
    visibilityTimeoutMs: 5_000,
    pollIntervalMs: 10,
    fetchImpl: fakeFetch,
    pythonSender: mockPython,
    sleep: async () => {},
  });
  assert.equal(liveOk.python_server_rows, 2);
  assert.equal(liveOk.python_server_geo_non_null_rows, 0);
  assert.deepEqual(liveOk.client_geo_countries, ["KR"]);
  assert.ok(liveOk.client_geo_filled_rows > 100);
  assert.ok(liveOk.parquet_compression_ratio !== null && liveOk.parquet_compression_ratio > 0);

  // Failure injection: Python server leaks Geo
  receivedEvents.length = 0;
  injectPythonGeoLeak = true;
  const liveLeak = await runLiveSdkVerification({
    repoRoot,
    instance: "hapsu-p6-test01",
    bucket: "hapsu-p6-test01",
    projectId: "p6",
    ingestUrl: "https://ingest.test",
    writeKey: "hk_00000000000000000000000000000001",
    accountId: "11111111111111111111111111111111",
    sqlToken: "tok_test_sql",
    visibilityTimeoutMs: 5_000,
    pollIntervalMs: 10,
    fetchImpl: fakeFetch,
    pythonSender: mockPython,
    sleep: async () => {},
  });
  const ev = await collectLocalEvidence(repoRoot);
  const noGeoCrit = evaluatePythonNoGeoCriterion(ev, liveLeak);
  assert.equal(noGeoCrit.status, "FAIL");
  assert.equal(noGeoCrit.code, "PYTHON_GEO_OR_DEVICE_LEAK");
});

test("5. runAttackSimulation verifies DO byte quota cap, 0 overshoot, key-2 isolation, and fail branches", async () => {
  const leakedKey = "hk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const healthyKey = "hk_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const hourlyBudget = 20_000_000; // 20 MB small synthetic cap for fast test

  let usedBytes = 0;
  let clock = 1_700_000_000_000;
  let allowOvershoot = false;
  let breakKey2 = false;
  let badRetryAfter = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/graphql")) {
      return jsonResponse({
        data: {
          viewer: {
            accounts: [
              {
                durableObjectsInvocationsAdaptiveGroups: [
                  { sum: { requests: 4 }, dimensions: { namespaceId: "ns-1" } },
                ],
              },
            ],
          },
        },
      });
    }
    clock += 200;
    const rawBody =
      init?.body instanceof Uint8Array
        ? gunzipSync(init.body).toString("utf8")
        : String(init?.body ?? "");
    const parsed = JSON.parse(rawBody) as { api_key: string };
    const byteLen = Buffer.byteLength(rawBody, "utf8");
    if (parsed.api_key === healthyKey) {
      return breakKey2
        ? jsonResponse({ error: "quota_exceeded" }, 429)
        : jsonResponse({ status: 1 });
    }
    if (!allowOvershoot && usedBytes + byteLen > hourlyBudget) {
      return jsonResponse({ error: "quota_exceeded" }, 429, {
        "retry-after": badRetryAfter ? "120" : "60",
      });
    }
    usedBytes += byteLen;
    if (allowOvershoot && usedBytes > hourlyBudget + 10_000_000) {
      return jsonResponse({ error: "quota_exceeded" }, 429, { "retry-after": "60" });
    }
    return jsonResponse({ status: 1 });
  };

  // Pass case
  const passRes = await runAttackSimulation({
    instance: "hapsu-p6-atk001",
    ingestUrl: "https://ingest.test",
    leakedWriteKey: leakedKey,
    healthyWriteKey: healthyKey,
    configuredDailyBudgetBytes: 2_000_000_000,
    configuredHourlyBudgetBytes: hourlyBudget,
    latencyRequests: 5,
    concurrency: 2,
    maxFloodSeconds: 15,
    postExceedSustainSeconds: 1,
    postWindowWaitSeconds: 21,
    secondKeyRequests: 4,
    accountId: "11111111111111111111111111111111",
    apiToken: "tok_test",
    doNamespaceId: "ns-1",
    fetchImpl: mockFetch,
    sleep: async () => {},
    now: () => clock,
  });
  assert.equal(passRes.flood.overshoot_bytes, 0);
  assert.ok(passRes.flood.quota_exceeded_429 > 0);
  assert.equal(passRes.post_window_refusal.status, 429);
  assert.equal(passRes.post_window_refusal.error_code, "quota_exceeded");
  assert.equal(passRes.unaffected_second_key.ok_200, 4);
  assert.equal(passRes.do_invocations_graphql, 4);
  assert.equal(evaluateAttackCriterion(passRes).status, "PASS");

  // Failure injection: overshoot > 0
  usedBytes = 0;
  allowOvershoot = true;
  const overRes = await runAttackSimulation({
    instance: "hapsu-p6-atk001",
    ingestUrl: "https://ingest.test",
    leakedWriteKey: leakedKey,
    healthyWriteKey: healthyKey,
    configuredDailyBudgetBytes: 2_000_000_000,
    configuredHourlyBudgetBytes: hourlyBudget,
    latencyRequests: 2,
    concurrency: 2,
    maxFloodSeconds: 10,
    postExceedSustainSeconds: 1,
    postWindowWaitSeconds: 1,
    secondKeyRequests: 2,
    fetchImpl: mockFetch,
    sleep: async () => {},
    now: () => clock,
  });
  assert.ok(overRes.flood.overshoot_bytes > 0);
  assert.equal(evaluateAttackCriterion(overRes).status, "FAIL");

  // Failure injection: healthy key 2 broken
  usedBytes = 0;
  allowOvershoot = false;
  breakKey2 = true;
  const k2Res = await runAttackSimulation({
    instance: "hapsu-p6-atk001",
    ingestUrl: "https://ingest.test",
    leakedWriteKey: leakedKey,
    healthyWriteKey: healthyKey,
    configuredDailyBudgetBytes: 2_000_000_000,
    configuredHourlyBudgetBytes: hourlyBudget,
    latencyRequests: 2,
    concurrency: 2,
    maxFloodSeconds: 10,
    postExceedSustainSeconds: 1,
    postWindowWaitSeconds: 1,
    secondKeyRequests: 2,
    fetchImpl: mockFetch,
    sleep: async () => {},
    now: () => clock,
  });
  assert.equal(evaluateAttackCriterion(k2Res).status, "FAIL");

  // Failure injection: Retry-After exceeds 60 s cap
  usedBytes = 0;
  breakKey2 = false;
  badRetryAfter = true;
  const raRes = await runAttackSimulation({
    instance: "hapsu-p6-atk001",
    ingestUrl: "https://ingest.test",
    leakedWriteKey: leakedKey,
    healthyWriteKey: healthyKey,
    configuredDailyBudgetBytes: 2_000_000_000,
    configuredHourlyBudgetBytes: hourlyBudget,
    latencyRequests: 2,
    concurrency: 2,
    maxFloodSeconds: 10,
    postExceedSustainSeconds: 1,
    postWindowWaitSeconds: 1,
    secondKeyRequests: 2,
    fetchImpl: mockFetch,
    sleep: async () => {},
    now: () => clock,
  });
  assert.equal(evaluateAttackCriterion(raRes).status, "FAIL");
});

test("6. parseTailAcceptedBytes sums output_bytes strictly for matching key_id", async () => {
  await withTempDir((dir) => {
    const key = "hk_1234567890abcdef1234567890abcdef";
    const keyId = createHash("sha256").update(key).digest("hex").slice(0, 32);
    const tailPath = join(dir, "tail.jsonl");
    const lines = [
      JSON.stringify({
        logs: [
          {
            message: [
              JSON.stringify({
                event: "ingest.request",
                key_id: keyId,
                status: 200,
                output_bytes: 5000,
              }),
            ],
          },
        ],
      }),
      JSON.stringify({
        logs: [
          {
            message: [
              JSON.stringify({
                event: "ingest.request",
                key_id: keyId,
                status: 429,
                output_bytes: 9999,
              }),
            ],
          },
        ],
      }),
      JSON.stringify({
        logs: [
          {
            message: [
              JSON.stringify({
                event: "ingest.request",
                key_id: "otherkey",
                status: 200,
                output_bytes: 7777,
              }),
            ],
          },
        ],
      }),
      JSON.stringify({
        logs: [
          {
            message: [
              JSON.stringify({
                event: "ingest.request",
                key_id: keyId,
                status: 200,
                output_bytes: 3500,
              }),
            ],
          },
        ],
      }),
    ];
    writeFileSync(tailPath, lines.join("\n"));
    assert.equal(parseTailAcceptedBytes(tailPath, key), 8500);
  });
});

test("7. runBillingSoak checkpoints, resumes, rolls UTC days, and reconciles cleanly", async () => {
  await withTempDir(async (dir) => {
    const stateFile = join(dir, "soak-state.json");
    let clock = Date.parse("2026-12-01T23:55:00Z");

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/graphql")) {
        return jsonResponse({
          data: {
            viewer: {
              accounts: [
                {
                  workersInvocationsAdaptive: [{ sum: { requests: 20, errors: 0 } }],
                  durableObjectsInvocationsAdaptiveGroups: [
                    { sum: { requests: 2 }, dimensions: { namespaceId: "ns" } },
                  ],
                  pipelinesOperatorAdaptiveGroups: [
                    { sum: { bytesIn: 300_000, recordsIn: 200, decodeErrors: 0 } },
                  ],
                  pipelinesUserErrorsAdaptiveGroups: [],
                },
              ],
            },
          },
        });
      }
      if (url.includes("/basin-sql/query/")) {
        return jsonResponse({
          success: true,
          result: {
            schema: [{ name: "n" }],
            rows: [{ n: 200 }],
            metrics: { bytes_scanned: 4096, files_scanned: 1, r2_requests_count: 1, cache_hits: 0 },
          },
          errors: [],
        });
      }
      return jsonResponse({ success: true });
    };

    // Part 1: Run 1 tick then stop
    const part1 = await runBillingSoak({
      stateFile,
      instance: "hapsu-p6-soak01",
      projectId: "p6_healthy",
      ingestUrl: "https://ingest.test",
      writeKey: "hk_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      days: 2,
      eventsPerDay: 100,
      tickIntervalMs: 86_400_000,
      maxTicks: 1,
      accountId: "11111111111111111111111111111111",
      apiToken: "tok_test",
      doNamespaceId: "ns",
      eventsPipelineId: "pipe-ev",
      edgesPipelineId: "pipe-ed",
      fetchImpl: mockFetch,
      sleep: async () => {},
      now: () => clock,
    });
    assert.equal(part1.completed, false);
    assert.ok(part1.events_sent >= 100);
    assert.ok(loadSoakState(stateFile) !== null);

    // Part 2: Advance across UTC day rollover and resume to completion
    clock = Date.parse("2026-12-03T01:00:00Z");
    const part2 = await runBillingSoak({
      stateFile,
      instance: "hapsu-p6-soak01",
      projectId: "p6_healthy",
      ingestUrl: "https://ingest.test",
      writeKey: "hk_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      days: 2,
      eventsPerDay: 100,
      tickIntervalMs: 86_400_000,
      accountId: "11111111111111111111111111111111",
      apiToken: "tok_test",
      doNamespaceId: "ns",
      eventsPipelineId: "pipe-ev",
      edgesPipelineId: "pipe-ed",
      fetchImpl: mockFetch,
      sleep: async () => {},
      now: () => clock,
    });
    assert.equal(part2.completed, true);
    assert.ok(part2.events_sent >= 200);
    assert.equal(part2.daily_snapshots.length, 1);

    const recon = await buildSoakReconciliation({
      state: part2,
      accountId: "11111111111111111111111111111111",
      apiToken: "tok_test",
      sqlToken: "tok_test",
      bucket: "hapsu-p6-soak01",
      doNamespaceId: "ns",
      eventsPipelineId: "pipe-ev",
      edgesPipelineId: "pipe-ed",
      fetchImpl: mockFetch,
    });
    assert.equal(recon.basin_sql_events_observed, 200);
    assert.equal(recon.graphql_totals.pipelines_drops, 0);
  });
});

test("8. writePoc5Reports scrubs secrets and scanForLeaks rejects unscrubbed tokens", async () => {
  const ev = await collectLocalEvidence(repoRoot);
  const model = buildEmpiricalCostModel(ev.payload_profiles);
  const report = buildPoc5Report({
    mode: "offline-evidence",
    evidence: ev,
    costModel: model,
  });
  assert.equal(report.verdict, "OFFLINE_EVIDENCE_ONLY");

  // Verify scanForLeaks catches raw write key and account path
  const rawLeakText =
    "accounts/0123456789abcdef0123456789abcdef hk_0123456789abcdef0123456789abcdef Bearer supersecrettoken123456";
  const hits = scanForLeaks(rawLeakText);
  assert.ok(hits.includes("account_path"));
  assert.ok(hits.includes("write_key"));
  assert.ok(hits.includes("bearer_token"));

  // Verify Redactor scrubs cleanly and writes valid report.json + report.md
  await withTempDir((dir) => {
    const redactor = new Redactor({ CF_API_TOKEN: "secret_token_value_12345" });
    redactor.addWriteKey("hk_0123456789abcdef0123456789abcdef");
    const md = renderPoc5Markdown(report);
    assert.ok(md.includes("OFFLINE_EVIDENCE_ONLY"));
    assert.ok(md.includes("Promoted Column Eligible-Row Fill Rates"));
    const { jsonPath, mdPath } = writePoc5Reports(dir, report, redactor);
    assert.ok(existsSync(jsonPath));
    assert.ok(existsSync(mdPath));
    assert.deepEqual(scanForLeaks(readFileSync(jsonPath, "utf8")), []);
    assert.deepEqual(scanForLeaks(readFileSync(mdPath, "utf8")), []);
  });
});

test("9. poc5.ts CLI evidence subcommand runs offline and emits clean reports", async () => {
  await withTempDir(async (dir) => {
    const code = await poc5Main(["evidence", "--output-dir", dir]);
    assert.equal(code, 0);
    const json = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as {
      verdict: string;
      criteria: {
        retry_matrix: { status: string };
        posthog_sdk_details: { status: string };
      };
    };
    assert.equal(json.verdict, "OFFLINE_EVIDENCE_ONLY");
    assert.equal(json.criteria.retry_matrix.status, "PASS");
    assert.equal(json.criteria.posthog_sdk_details.status, "PASS");
    assert.ok(existsSync(join(dir, "report.md")));
  });
});

test("10. buildSoakReconciliation backfills null daily snapshots, covers final partial UTC day, includes identify rows, and accounts for exact synthetic + attack bytes", async () => {
  const state: SoakState = {
    version: 1,
    instance: "hapsu-p6-recon1",
    project_id: "p6",
    run_tag: "p6soak-recon1",
    started_at: "2026-12-02T01:45:10.000Z",
    target_days: 7,
    target_events_per_day: 200_000,
    target_total_events: 1_400_000,
    updated_at: "2026-12-04T01:45:10.000Z",
    completed: false,
    events_sent: 400_000,
    edges_expected: 8_000,
    output_bytes_estimated: 999_999_999, // intentionally stale old fixture estimate
    event_requests: 30_000,
    aux_requests: 3_000,
    failed_requests: 0,
    by_sdk_events: {
      "segment-rn": 50_000,
      "posthog-rn": 50_000,
      "segment-python": 125_000,
      "posthog-python": 125_000,
      "segment-web": 25_000,
      "posthog-web": 25_000,
    },
    daily_snapshots: [
      {
        date: "2026-12-02",
        start_iso: "2026-12-02T00:00:00Z",
        end_iso: "2026-12-02T23:59:59Z",
        workers_requests: 18_000,
        workers_errors: 0,
        do_requests: 1_200,
        pipelines_events_bytes_in: 350_000_000,
        pipelines_events_records_in: 220_000,
        pipelines_events_decode_errors: 0,
        pipelines_events_user_errors: 0,
        pipelines_edges_bytes_in: 10_000_000,
        pipelines_edges_records_in: 40_000,
        pipelines_edges_decode_errors: 0,
        pipelines_edges_user_errors: 0,
      },
      {
        // Simulates transient midnight GraphQL glitch with null workers/DO fields
        date: "2026-12-03",
        start_iso: "2026-12-03T00:00:00Z",
        end_iso: "2026-12-03T23:59:59Z",
        workers_requests: null,
        workers_errors: null,
        do_requests: null,
        pipelines_events_bytes_in: 160_000_000,
        pipelines_events_records_in: 200_000,
        pipelines_events_decode_errors: 0,
        pipelines_events_user_errors: 0,
        pipelines_edges_bytes_in: 12_000_000,
        pipelines_edges_records_in: 45_000,
        pipelines_edges_decode_errors: 0,
        pipelines_edges_user_errors: 0,
      },
      // 2026-12-04 partial day (00:00..01:45:10Z) intentionally absent
    ],
  };

  const queriedWindows: string[] = [];
  let observedSql = "";

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/basin-sql/query/")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query: string };
      observedSql = body.query;
      return jsonResponse({
        success: true,
        result: {
          schema: [{ name: "n" }],
          rows: [{ n: 400_000 }],
          metrics: { bytes_scanned: 4096, files_scanned: 2, r2_requests_count: 2, cache_hits: 0 },
        },
        errors: [],
      });
    }
    if (url.includes("/graphql")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        variables?: { start?: string; end?: string };
      };
      const start = body.variables?.start ?? "";
      const end = body.variables?.end ?? "";
      queriedWindows.push(`${start}..${end}`);
      const isPartialFinal = start.startsWith("2026-12-04");
      return jsonResponse({
        data: {
          viewer: {
            accounts: [
              {
                workersInvocationsAdaptive: [
                  { sum: { requests: isPartialFinal ? 1_200 : 16_500, errors: 0 } },
                ],
                durableObjectsInvocationsAdaptiveGroups: [
                  {
                    sum: { requests: isPartialFinal ? 90 : 1_100 },
                    dimensions: { namespaceId: "ns" },
                  },
                ],
                pipelinesOperatorAdaptiveGroups: [
                  {
                    sum: {
                      bytesIn: isPartialFinal ? 12_000_000 : 160_000_000,
                      recordsIn: isPartialFinal ? 15_000 : 200_000,
                      decodeErrors: 0,
                    },
                  },
                ],
                pipelinesUserErrorsAdaptiveGroups: [],
              },
            ],
          },
        },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const synth = await computeSyntheticSoakOutputBytes(
    state.by_sdk_events,
    state.project_id,
    state.run_tag,
  );
  assert.ok(synth.totalBytes > 300_000_000 && synth.totalBytes < 380_000_000);

  const recon = await buildSoakReconciliation({
    state,
    accountId: "11111111111111111111111111111111",
    apiToken: "tok_test",
    sqlToken: "tok_test",
    bucket: "hapsu-p6-recon1",
    doNamespaceId: "ns",
    eventsPipelineId: "pipe-ev",
    edgesPipelineId: "pipe-ed",
    extraAcceptedOutputBytes: 200_000_000,
    invoice: {
      billing_period_start: "2026-12-02",
      billing_period_end: "2026-12-04",
      source: "cf-dashboard",
      total_incremental_usd: 0,
    },
    fetchImpl: mockFetch,
  });

  // 1. Basin SQL filters by project_id + __ingest_ts without excluding Segment identify rows
  assert.ok(
    !observedSql.includes("poc5_run_tag"),
    "SQL should not filter out properties-less identify rows",
  );
  assert.ok(observedSql.includes("project_id = 'p6'"));
  assert.equal(recon.basin_sql_events_observed, 400_000);

  // 2. 2026-12-03 null workers/DO backfilled + 2026-12-04 partial day appended (2026-12-02 untouched)
  assert.equal(recon.daily_snapshots.length, 3);
  assert.equal(recon.daily_snapshots[1]?.workers_requests, 16_500);
  assert.equal(recon.daily_snapshots[1]?.do_requests, 1_100);
  assert.equal(recon.daily_snapshots[2]?.date, "2026-12-04");
  assert.equal(recon.daily_snapshots[2]?.end_iso, state.updated_at);
  assert.ok(
    !queriedWindows.some((w) => w.startsWith("2026-12-02")),
    "complete 12-02 snapshot should not be re-queried",
  );

  // 3. Exact synthetic bytes + attack bytes bring ratio squarely inside [0.85, 1.25]
  assert.equal(recon.ledger_output_bytes, synth.totalBytes + 200_000_000);
  assert.equal(recon.variance.within_tolerance, true);
});
