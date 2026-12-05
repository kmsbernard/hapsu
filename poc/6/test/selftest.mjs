/**
 * Offline self-test for PoC 6 (X5 PostHog History Import Rehearsal harness).
 * Runs with zero network, zero Cloudflare, and zero PostHog calls:
 *   node --experimental-transform-types poc/6/test/selftest.mjs
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { parseListObjectsV2Xml } from "../../../packages/cli/src/gdpr/store.ts";
import {
  buildTimeAndPruningQueries,
  computeRehearsalWindow,
  evaluateCompleteness,
  evaluateIdentity,
  evaluateJobs,
  evaluateRehearsal,
  evaluateRepeatabilityAndCoexistence,
  evaluateTimeAndPruning,
  findNewCompactionSnapshot,
  hogqlLit,
  parseCfInitOutput,
  splitDateSlices,
  VERDICT_FAIL,
  VERDICT_PASS,
} from "../checks.mjs";
import { listIcebergSnapshots, parseIntFlag, parseTtlReport, startLiveTrickle } from "../poc6.mjs";
import { writeReports } from "../report.mjs";
import { inspectExportFiles } from "../sample.mjs";

export async function runSelftest() {
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 1. Real `hapsu cf init --json` parser (H1, H3)
  await test("parseCfInitOutput parses real cf init --json shape and derives bucket === instance", () => {
    const sample = JSON.stringify({
      ok: true,
      instance: "hapsu-p6-abc123",
      project: "p6-rehearsal",
      urls: {
        ingest: "https://hapsu-p6-abc123-ingest.example.workers.dev",
        mcp: "https://hapsu-p6-abc123-mcp.example.workers.dev",
      },
      credentials: {
        write_key: "wk_secret_1234",
        mcp_token: "mcp_secret_5678",
      },
      total_seconds: 95.2,
    });
    const parsed = parseCfInitOutput(sample);
    assert.equal(parsed.instance, "hapsu-p6-abc123");
    assert.equal(parsed.bucket, "hapsu-p6-abc123");
    assert.equal(parsed.ingestUrl, "https://hapsu-p6-abc123-ingest.example.workers.dev");
    assert.equal(parsed.mcpUrl, "https://hapsu-p6-abc123-mcp.example.workers.dev");
    assert.equal(parsed.writeKey, "wk_secret_1234");
    assert.equal(parsed.mcpToken, "mcp_secret_5678");

    assert.throws(() => parseCfInitOutput(JSON.stringify({ instance: "hapsu-p6-abc123" })));
  });

  // 2. Rehearsal window clamping & date slicing (H4, F6, F7)
  await test("computeRehearsalWindow clamps --days 365 to retention cutoff and picks midDay", () => {
    const now = new Date("2026-12-04T12:00:00Z");
    const win = computeRehearsalWindow(now, 365, 365);
    assert.equal(win.earliestAllowed, "2025-12-04");
    assert.equal(win.fromDay, "2025-12-04");
    assert.equal(win.toDay, "2026-12-01");
    assert.equal(win.exclusiveEnd, "2026-12-02");
    assert.equal(win.actualDays, 363);
    assert.ok(win.midDay > win.fromDay && win.midDay < win.toDay);

    const shortWin = computeRehearsalWindow(now, 7, 365);
    assert.equal(shortWin.actualDays, 7);
    assert.equal(shortWin.fromDay, "2026-11-25");
    assert.equal(shortWin.toDay, "2026-12-01");

    const slices = splitDateSlices(win.fromDay, win.toDay, 30);
    assert.equal(slices[0].from, win.fromDay);
    assert.equal(slices[slices.length - 1].to, win.toDay);
    assert.equal(slices[slices.length - 1].exclusiveEnd, win.exclusiveEnd);
    assert.equal(slices.length, 13);
  });

  // 3. All 5 check evaluators — pass & fail paths
  await test("Check 1 (completeness): passes on 0 mismatches & 0 truncations; fails otherwise", () => {
    const ok = evaluateCompleteness({
      ok: true,
      checkedPairs: 100,
      totalSourceEvents: 5000,
      totalExplainedLoss: 50,
      totalExpectedImported: 4950,
      totalHapsuEvents: 4950,
      mismatches: [],
      truncatedSlices: [],
    });
    assert.equal(ok.pass, true);
    assert.equal(
      evaluateCompleteness({
        ok: false,
        checkedPairs: 100,
        totalSourceEvents: 5000,
        totalExplainedLoss: 0,
        totalExpectedImported: 5000,
        totalHapsuEvents: 4999,
        mismatches: [{ day: "2026-06-10" }],
        truncatedSlices: [],
      }).pass,
      false,
    );
    // Remote container snake_case verify report shape:
    const snakeOk = evaluateCompleteness({
      ok: true,
      checked_pairs: 42,
      total_hogql_events: 10_000,
      total_explained_loss: 200,
      total_exported_distinct: 9_800,
      total_hapsu_events: 9_800,
      total_export_omissions: 0,
      export_omission_ratio: 0,
      mismatch_count: 0,
      truncated_slices: [],
    });
    assert.equal(snakeOk.pass, true);
    assert.equal(snakeOk.measured.hapsu_events, 9_800);
    assert.equal(snakeOk.measured.expected_imported, 9_800);
    assert.equal(
      evaluateCompleteness({
        ok: false,
        checked_pairs: 42,
        total_hogql_events: 10_000,
        total_explained_loss: 0,
        total_exported_distinct: 10_000,
        total_hapsu_events: 9_999,
        mismatch_count: 1,
        truncated_slices: [],
      }).pass,
      false,
    );
  });

  await test("Check 2 (identity): requires 100% lossless export->Hapsu edges, <=10% PostHog omission, verified first-links (F1)", () => {
    assert.equal(
      evaluateIdentity({
        hogqlIdentifyEdges: 100,
        exportedIdentifyEdges: 96,
        importedIdentifyEdges: 96,
        firstLinkVerified: true,
        checkedAnonIds: 40,
        firstLinkCutoffOmitted: 2,
        firstLinkMismatches: 0,
      }).pass,
      true,
    );
    // Any Hapsu loss (imported < exported) must FAIL hard.
    assert.equal(
      evaluateIdentity({
        hogqlIdentifyEdges: 100,
        exportedIdentifyEdges: 96,
        importedIdentifyEdges: 95,
        firstLinkVerified: true,
        checkedAnonIds: 40,
        firstLinkMismatches: 0,
      }).pass,
      false,
    );
    // >10% PostHog export omission exceeds safety ceiling and must FAIL.
    assert.equal(
      evaluateIdentity({
        hogqlIdentifyEdges: 100,
        exportedIdentifyEdges: 80,
        importedIdentifyEdges: 80,
        firstLinkVerified: true,
        checkedAnonIds: 40,
        firstLinkMismatches: 0,
      }).pass,
      false,
    );
    // Unverified first-link (e.g. --from-files without PostHog API) must NOT pass vacuously.
    assert.equal(
      evaluateIdentity({
        hogqlIdentifyEdges: 42,
        exportedIdentifyEdges: 42,
        importedIdentifyEdges: 42,
        firstLinkVerified: false,
        checkedAnonIds: 0,
        firstLinkMismatches: 0,
      }).pass,
      false,
    );
  });

  await test("Check 3 (time_and_pruning): builds sliced SQL and verifies 0 violations & equal pruning count", () => {
    assert.equal(
      evaluateTimeAndPruning({
        outsideTimeBoundRows: 0,
        ingestTsMismatchRows: 0,
        pruningWindowFrom: "2026-06-10 00:00:00",
        pruningWindowTo: "2026-06-11 00:00:00",
        pruningQueryDistinct: 1200,
        fullWindowQueryDistinct: 1200,
      }).pass,
      true,
    );
    assert.equal(
      evaluateTimeAndPruning({
        outsideTimeBoundRows: 0,
        ingestTsMismatchRows: 1,
        pruningWindowFrom: "2026-06-10 00:00:00",
        pruningWindowTo: "2026-06-11 00:00:00",
        pruningQueryDistinct: 1200,
        fullWindowQueryDistinct: 1200,
      }).pass,
      false,
    );
    const sqls = buildTimeAndPruningQueries({
      projectId: "app'prod",
      importFrom: "2025-12-04",
      importToExclusive: "2026-12-02",
      probeFrom: "2026-06-03 00:00:00",
      probeTo: "2026-06-04 00:00:00",
      probeIngestFrom: "2026-06-02 23:55:00",
      probeIngestTo: "2026-07-04 00:10:00",
    });
    assert.ok(
      sqls.invariantsSqlForSlice("2026-06-01", "2026-07-01").includes("project_id = 'app''prod'"),
    );
    assert.ok(sqls.pruningQuerySql.includes("__ingest_ts >= TIMESTAMP '2026-06-02 23:55:00'"));
    assert.ok(
      sqls
        .fullWindowQuerySqlForSlice("2026-06-01", "2026-07-01")
        .includes("occurred_at >= TIMESTAMP '2026-06-03 00:00:00'"),
    );
  });

  await test("Check 4 (jobs): requires real TTL drop, finalized GDPR with 0 anon/user/edge rows, and observed compaction (F2, F3)", () => {
    const base = {
      ttlDropped: true,
      ttlDroppedFiles: 2,
      ttlRewritesNeeded: 0,
      gdprFinalized: true,
      gdprRemainingEvents: 0,
      gdprRemainingAnonEvents: 0,
      gdprRemainingEdges: 0,
      compactionObserved: true,
      countBeforeCompaction: 10_000,
      countAfterCompaction: 10_000,
    };
    assert.equal(evaluateJobs(base).pass, true);
    assert.equal(evaluateJobs({ ...base, ttlDropped: false }).pass, false);
    assert.equal(evaluateJobs({ ...base, ttlRewritesNeeded: 1 }).pass, false);
    assert.equal(evaluateJobs({ ...base, gdprRemainingAnonEvents: 1 }).pass, false);
    assert.equal(evaluateJobs({ ...base, compactionObserved: false }).pass, false);
  });

  await test("parseTtlReport parses real TtlWorkflow output and detects stats-refusal errors", () => {
    const dropped = parseTtlReport({
      status: "complete",
      output: {
        report: {
          ok: true,
          tables: [
            {
              table: "hapsu.events",
              status: "dropped",
              files: 3,
              snapshot: { id: 99, summary: { operation: "delete", "deleted-data-files": "3" } },
            },
          ],
        },
      },
    });
    assert.equal(dropped.ttlDropped, true);
    assert.equal(dropped.ttlDroppedFiles, 3);
    assert.equal(dropped.ttlRewritesNeeded, 0);

    const refused = parseTtlReport({
      status: "errored",
      output: {
        report: {
          ok: false,
          tables: [
            {
              table: "hapsu.events",
              status: "error",
              error:
                "PyIceberg cannot prove from column statistics that every file is expired; a delete would rewrite data files",
            },
          ],
        },
      },
    });
    assert.equal(refused.ttlDropped, false);
    assert.equal(refused.ttlRewritesNeeded, 1);
  });

  await test("Check 5 (repeatability_and_coexistence): requires 0 physical rows added, 0 staged objects, 0 live send errors", () => {
    const base = {
      secondRunStatus: "noop",
      eventsRowsAdded: 0,
      edgesRowsAdded: 0,
      remainingStagedObjects: 0,
      liveSentCount: 12,
      liveSendErrors: 0,
      liveFoundCount: 12,
    };
    assert.equal(evaluateRepeatabilityAndCoexistence(base).pass, true);
    assert.equal(
      evaluateRepeatabilityAndCoexistence({
        ...base,
        secondRunStatus: "loaded",
        secondRunRowsLoaded: 0,
      }).pass,
      true,
    );
    // `loaded` with missing or positive secondRunRowsLoaded must NOT pass vacuously!
    assert.equal(
      evaluateRepeatabilityAndCoexistence({ ...base, secondRunStatus: "loaded" }).pass,
      false,
    );
    assert.equal(
      evaluateRepeatabilityAndCoexistence({
        ...base,
        secondRunStatus: "loaded",
        secondRunRowsLoaded: 5,
      }).pass,
      false,
    );
    assert.equal(evaluateRepeatabilityAndCoexistence({ ...base, eventsRowsAdded: 1 }).pass, false);
    assert.equal(evaluateRepeatabilityAndCoexistence({ ...base, edgesRowsAdded: 1 }).pass, false);
    assert.equal(
      evaluateRepeatabilityAndCoexistence({ ...base, remainingStagedObjects: 2 }).pass,
      false,
    );
    assert.equal(evaluateRepeatabilityAndCoexistence({ ...base, liveSendErrors: 1 }).pass, false);
  });

  // 4. Verdict aggregation
  await test("evaluateRehearsal emits PASS_POSTHOG_IMPORT iff all 5 checks pass", () => {
    const passing = [
      evaluateCompleteness({
        ok: true,
        checkedPairs: 1,
        totalSourceEvents: 10,
        totalExplainedLoss: 0,
        totalExpectedImported: 10,
        totalHapsuEvents: 10,
        mismatches: [],
        truncatedSlices: [],
      }),
      evaluateIdentity({
        expectedIdentifyEdges: 1,
        importedIdentifyEdges: 1,
        firstLinkVerified: true,
        checkedAnonIds: 1,
        firstLinkMismatches: 0,
      }),
      evaluateTimeAndPruning({
        outsideTimeBoundRows: 0,
        ingestTsMismatchRows: 0,
        pruningWindowFrom: "2026-06-10 00:00:00",
        pruningWindowTo: "2026-06-11 00:00:00",
        pruningQueryDistinct: 10,
        fullWindowQueryDistinct: 10,
      }),
      evaluateJobs({
        ttlDropped: true,
        ttlDroppedFiles: 1,
        ttlRewritesNeeded: 0,
        gdprFinalized: true,
        gdprRemainingEvents: 0,
        gdprRemainingAnonEvents: 0,
        gdprRemainingEdges: 0,
        compactionObserved: true,
        countBeforeCompaction: 10,
        countAfterCompaction: 10,
      }),
      evaluateRepeatabilityAndCoexistence({
        secondRunStatus: "noop",
        eventsRowsAdded: 0,
        edgesRowsAdded: 0,
        remainingStagedObjects: 0,
        liveSentCount: 5,
        liveSendErrors: 0,
        liveFoundCount: 5,
      }),
    ];
    assert.equal(evaluateRehearsal(passing).verdict, VERDICT_PASS);
    assert.equal(
      evaluateRehearsal([...passing.slice(0, 4), { ...passing[4], pass: false }]).verdict,
      VERDICT_FAIL,
    );
  });

  // 5. Concurrent live trickle helper — happy path & error containment (H2, F4)
  await test("startLiveTrickle trickles events and captures HTTP/network errors without unhandled rejections", async () => {
    let unhandled = 0;
    const onUnhandled = () => {
      unhandled++;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let calls = 0;
      const trickleOk = startLiveTrickle("https://ingest.example", "wk_test", "tag1", 5, {
        intervalMs: 5,
        fetchImpl: async () => {
          calls++;
          return new Response(JSON.stringify({ status: 1 }), { status: 200 });
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      const okRes = await trickleOk.stop();
      assert.ok(okRes.sentCount >= 5);
      assert.equal(okRes.errors.length, 0);
      assert.equal(calls, okRes.sentCount);

      // Failing fetch must NEVER emit unhandledRejection even if caller waits before stopping
      const trickleErr = startLiveTrickle("https://ingest.example", "wk_test", "tag2", 3, {
        intervalMs: 5,
        fetchImpl: async () => {
          throw new Error("simulated connection reset");
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      const errRes = await trickleErr.stop();
      assert.equal(errRes.sentCount, 0);
      assert.ok(errRes.errors.length >= 3);
      assert.equal(unhandled, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  // 6. S3 ListObjectsV2 XML parser + Iceberg REST snapshot reader (F3, F5)
  await test("parseListObjectsV2Xml handles XML entities, truncation, and watermark filtering", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok&amp;1</NextContinuationToken>
  <Contents><Key>import/watermarks/p1/posthog.json</Key></Contents>
  <Contents><Key>import/run-1/manifest.json</Key></Contents>
  <Contents><Key>import/run-1/events/2026-06-01/chunk&amp;a.ndjson.gz</Key></Contents>
</ListBucketResult>`;
    const parsed = parseListObjectsV2Xml(xml);
    assert.equal(parsed.isTruncated, true);
    assert.equal(parsed.nextContinuationToken, "tok&1");
    assert.deepEqual(parsed.keys, [
      "import/watermarks/p1/posthog.json",
      "import/run-1/manifest.json",
      "import/run-1/events/2026-06-01/chunk&a.ndjson.gz",
    ]);
    const rel = parsed.keys.map((k) => k.slice("import/".length));
    const leftover = rel.filter((k) => !k.startsWith("watermarks/"));
    assert.equal(leftover.length, 2);
  });

  await test("listIcebergSnapshots detects replace compaction snapshot from catalog REST metadata", async () => {
    const snaps = await listIcebergSnapshots(
      "https://catalog.example",
      "wh-1",
      "tok",
      "hapsu",
      "events",
      async (url) => {
        if (String(url).includes("/v1/config")) {
          return new Response(JSON.stringify({ overrides: { prefix: "p1" } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            metadata: {
              snapshots: [
                { "snapshot-id": 1, "timestamp-ms": 1000, summary: { operation: "append" } },
                { "snapshot-id": 2, "timestamp-ms": 2000, summary: { operation: "replace" } },
              ],
            },
          }),
          { status: 200 },
        );
      },
    );
    assert.equal(snaps.length, 2);
    assert.equal(
      snaps.some((s) => s.operation === "replace"),
      true,
    );
  });

  await test("findNewCompactionSnapshot ignores pre-baseline replace snapshots and detects post-baseline replace (R2)", () => {
    const snaps = [
      { id: 1, timestampMs: 1_000, operation: "append" },
      { id: 2, timestampMs: 2_000, operation: "replace" }, // pre-baseline!
      { id: 3, timestampMs: 5_000, operation: "overwrite" }, // GDPR, not compaction!
    ];
    assert.equal(findNewCompactionSnapshot(snaps, new Set([2]), 3_000), null);
    assert.equal(findNewCompactionSnapshot(snaps, new Set(), 3_000), null); // timestampMs < baselineMs
    const withNew = [...snaps, { id: 4, timestampMs: 6_000, operation: "replace" }];
    const hit = findNewCompactionSnapshot(withNew, new Set([2]), 3_000);
    assert.equal(hit?.id, 4);
    assert.equal(hit?.timestampMs, 6_000);
  });

  await test("hogqlLit escapes backslashes and quotes; parseIntFlag rejects malformed integers (R7, R9)", () => {
    assert.equal(hogqlLit("a\\b'c"), "'a\\\\b\\'c'");
    assert.deepEqual(parseIntFlag("days", "365", 365, { min: 1 }), { ok: true, value: 365 });
    assert.equal(parseIntFlag("days", "abc", 365, { min: 1 }).ok, false);
    assert.equal(parseIntFlag("days", "0", 365, { min: 1 }).ok, false);
    assert.deepEqual(parseIntFlag("compaction-wait-minutes", "0", 120, { min: 0 }), {
      ok: true,
      value: 0,
    });
    assert.deepEqual(parseIntFlag("compaction-wait-minutes", undefined, 120, { min: 0 }), {
      ok: true,
      value: 120,
    });
  });

  // 7. Real-export sample inspector (RN 3.x + RN 4.x + Python 7.x + lag + U+2028 + malformed line + bounds)
  await test("inspectExportFiles profiles RN 3.x/4.x, Python 7.x, lag, U+2028, malformed lines, and timestamp bounds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poc6-selftest-"));
    try {
      const rows = [
        {
          uuid: "u-rn3",
          event: "App Opened",
          distinct_id: "user-1",
          timestamp: "2026-06-08T10:00:00.000000Z",
          created_at: "2026-06-10T10:00:00.000000Z", // 2-day offline lag!
          properties: JSON.stringify({
            $lib: "posthog-react-native",
            $lib_version: "3.12.0",
            $os_name: "iOS",
            $app_version: "1.9.0",
            $geoip_country_code: "KR",
            note: "hello\u2028world",
          }),
        },
        {
          uuid: "u-rn4",
          event: "$identify",
          distinct_id: "user-1",
          timestamp: "2026-06-10T11:00:00.000000Z",
          created_at: "2026-06-10T11:00:02.000000Z",
          properties: JSON.stringify({
            $lib: "posthog-react-native",
            $lib_version: "4.87.3",
            $anon_distinct_id: "anon-1",
            $os_name: "Android",
          }),
        },
        {
          uuid: "u-py7",
          event: "subscription_renewed",
          distinct_id: "user-1",
          timestamp: "2026-06-10T12:00:00.000000Z",
          created_at: "2026-06-10T12:00:01.000000Z",
          properties: JSON.stringify({
            $lib: "posthog-python",
            $lib_version: "7.91.4",
            $ip: "10.0.0.1",
          }),
        },
        {
          uuid: "u-snap",
          event: "$snapshot",
          distinct_id: "user-1",
          timestamp: "2026-06-10T12:05:00.000000Z",
          created_at: "2026-06-10T12:05:01.000000Z",
          properties: JSON.stringify({ $lib: "posthog-js", $lib_version: "1.455.4" }),
        },
      ];
      const gzPath = join(dir, "sample.jsonl.gz");
      const content = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n{broken json line\n`;
      await writeFile(gzPath, gzipSync(Buffer.from(content)));

      const summary = await inspectExportFiles([gzPath], { projectId: "test-proj" });
      assert.equal(summary.total_rows, 4);
      assert.equal(summary.malformed_lines, 1);
      assert.equal(summary.accepted_events, 3);
      assert.equal(summary.accepted_edges, 1);
      assert.equal(summary.has_created_at, true);
      assert.equal(summary.timestamp_bounds.min_timestamp, "2026-06-08T10:00:00.000Z");
      assert.equal(summary.timestamp_bounds.max_created_at, "2026-06-10T12:05:01.000Z");
      assert.equal(summary.discarded["posthog.snapshot"], 1);
      assert.equal(summary.delivery_lag_seconds.over_1d_rows, 1);
      assert.equal(summary.sdk_breakdown["posthog-react-native@3.x"].rows, 1);
      assert.equal(summary.sdk_breakdown["posthog-react-native@4.x"].rows, 1);
      assert.equal(summary.sdk_breakdown["posthog-python@7.x"].rows, 1);
      assert.equal(summary.sdk_breakdown["posthog-python@7.x"].with_country_code, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // 8. Report writer, teardown wording & secret/account-ID redaction
  await test("writeReports scrubs tokens/account IDs and distinguishes verified vs unverified teardown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poc6-rep-"));
    try {
      const secretAccount = "0123456789abcdef0123456789abcdef";
      const secretPhKey = "phx_very_secret_personal_key";
      const secretCfTok = "cf_very_secret_api_token";
      const nestedDir = join(dir, "nested", "sub");
      await writeReports(
        nestedDir,
        {
          verdict: VERDICT_PASS,
          ok: true,
          passed: 5,
          total: 5,
          started_at: "2026-12-04T00:00:00Z",
          finished_at: "2026-12-04T00:10:00Z",
          instance_label: "hapsu-p6-<disposable>",
          window: { from: "2025-12-04", to: "2026-12-01", days: 363 },
          teardown: { ok: true, verified_zero_leftovers: true, note: `cleaned ${secretAccount}` },
          commands_executed: ["hapsu init --name hapsu-p6-<disposable>  # provision"],
          checks: [
            {
              id: "completeness",
              name: "Completeness",
              pass: true,
              measured: { note: `${secretPhKey} ${secretCfTok}` },
              criterion: "ok",
            },
          ],
        },
        [secretAccount, secretPhKey, secretCfTok],
      );
      const rawJson = await readFile(join(nestedDir, "report.json"), "utf-8");
      const rawMd = await readFile(join(nestedDir, "report.md"), "utf-8");
      for (const secret of [secretAccount, secretPhKey, secretCfTok]) {
        assert.equal(rawJson.includes(secret), false, `report.json leaked ${secret}`);
        assert.equal(rawMd.includes(secret), false, `report.md leaked ${secret}`);
      }
      assert.ok(rawMd.includes("PASS_POSTHOG_IMPORT"));
      assert.ok(rawMd.includes("0 leftovers verified"));
      assert.ok(rawMd.includes("## User CLI Commands Executed"));
      assert.ok(rawMd.includes("hapsu init --name hapsu-p6-<disposable>"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  console.log(`\npoc6 selftest: ${passed} passed, ${failed} failed`);
  return failed === 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runSelftest().then((ok) => process.exit(ok ? 0 : 1));
}
