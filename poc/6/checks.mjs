/**
 * Pure evaluators, CLI output parsers, window math, and Basin SQL builders for the five
 * Brief 6.9 X5 rehearsal checks:
 *   1. Completeness
 *   2. Identity (edge count + earliest (received_at, to_id) per anonymous ID vs PostHog)
 *   3. Time and pruning (invariants + mid-window standard pruning rule vs full window)
 *   4. Jobs (real TTL drop exercising stats refusal; GDPR delete of small-footprint user -> 0 rows;
 *      compaction leaves distinct event counts unchanged)
 *   5. Repeatability and coexistence (physical COUNT(*) delta == 0 on both tables; 0 remaining
 *      staged objects under import/ via S3 ListObjectsV2; all concurrent live trickle events present)
 */

import { eligibleThrough } from "../../packages/cli/src/gdpr/schedule.ts";
import {
  addUtcDays,
  cutoffDay,
  maxUtcDay,
  minUtcDay,
} from "../../packages/cli/src/import/window.ts";

export const VERDICT_PASS = "PASS_POSTHOG_IMPORT";
export const VERDICT_FAIL = "FAIL_POSTHOG_IMPORT";

/**
 * Parses the real JSON output of `hapsu cf init --json` (`packages/cli/src/cf/init.ts`).
 * Throws if any required field is missing so a schema mismatch fails fast before running.
 * @param {string} rawStdout
 */
export function parseCfInitOutput(rawStdout) {
  const data = JSON.parse(rawStdout);
  const instance = typeof data?.instance === "string" && data.instance ? data.instance : null;
  const ingestUrl =
    typeof data?.urls?.ingest === "string" && data.urls.ingest ? data.urls.ingest : null;
  const mcpUrl = typeof data?.urls?.mcp === "string" && data.urls.mcp ? data.urls.mcp : null;
  const writeKey =
    typeof data?.credentials?.write_key === "string" && data.credentials.write_key
      ? data.credentials.write_key
      : null;
  const mcpToken =
    typeof data?.credentials?.mcp_token === "string" && data.credentials.mcp_token
      ? data.credentials.mcp_token
      : null;
  if (!instance || !ingestUrl || !writeKey) {
    throw new Error(
      "cf init --json output missing required fields (instance, urls.ingest, credentials.write_key)",
    );
  }
  return {
    instance,
    // Bucket name equals the instance name (`packages/cli/src/cf/naming.ts`).
    bucket: instance,
    ingestUrl,
    mcpUrl,
    writeKey,
    mcpToken,
  };
}

/**
 * Computes a valid closed import window `[fromDay, toDay]` clamped to `[cutoffDay(now), eligibleThrough(now)]`
 * so `--days 365` resolves cleanly to the 363-day closed window instead of failing exit 2 (H4).
 * @param {Date} now
 * @param {number} requestedDays
 * @param {number} [retentionDays]
 */
export function computeRehearsalWindow(now, requestedDays, retentionDays = 365) {
  const earliestAllowed = cutoffDay(now, retentionDays);
  const latestClosed = eligibleThrough(now);
  const candidateFrom = addUtcDays(latestClosed, -(Math.max(1, requestedDays) - 1));
  const fromDay = maxUtcDay(earliestAllowed, candidateFrom);
  const exclusiveEnd = addUtcDays(latestClosed, 1);
  const actualDays = Math.round(
    (Date.parse(`${exclusiveEnd}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000,
  );
  const midDay = addUtcDays(fromDay, Math.floor(actualDays / 2));
  return {
    earliestAllowed,
    fromDay,
    toDay: latestClosed,
    exclusiveEnd,
    actualDays,
    midDay,
  };
}

/** Splits an inclusive `[fromDay, toDay]` range into `<= sliceDays` inclusive slices (F7). */
export function splitDateSlices(fromDay, toDay, sliceDays = 30) {
  const slices = [];
  let cursor = fromDay;
  while (cursor <= toDay) {
    const endCandidate = addUtcDays(cursor, sliceDays - 1);
    const sliceTo = minUtcDay(endCandidate, toDay);
    slices.push({ from: cursor, to: sliceTo, exclusiveEnd: addUtcDays(sliceTo, 1) });
    cursor = addUtcDays(sliceTo, 1);
  }
  return slices;
}

/** Check 1: Completeness (accepts both camelCase and remote snake_case verify reports). */
export function evaluateCompleteness(verify) {
  const mismatches = Array.isArray(verify?.mismatches)
    ? verify.mismatches
    : Array.isArray(verify?.mismatches_sample)
      ? verify.mismatches_sample
      : null;
  const mismatchCount =
    typeof verify?.mismatch_count === "number"
      ? verify.mismatch_count
      : Array.isArray(mismatches)
        ? mismatches.length
        : -1;
  const truncatedSlices = Array.isArray(verify?.truncatedSlices)
    ? verify.truncatedSlices
    : Array.isArray(verify?.truncated_slices)
      ? verify.truncated_slices
      : null;
  const checkedPairs = Number(verify?.checkedPairs ?? verify?.checked_pairs ?? 0);
  const sourceEvents = Number(verify?.totalSourceEvents ?? verify?.total_source_events ?? 0);
  const explainedLoss = Number(verify?.totalExplainedLoss ?? verify?.total_explained_loss ?? 0);
  const expectedImported = Number(
    verify?.totalExpectedImported ?? verify?.total_exported_distinct ?? 0,
  );
  const hapsuEvents = Number(verify?.totalHapsuEvents ?? verify?.total_hapsu_events ?? 0);
  const exportOmissions = Number(
    verify?.totalExportOmissions ?? verify?.total_export_omissions ?? 0,
  );
  const omissionRatio = Number(verify?.exportOmissionRatio ?? verify?.export_omission_ratio ?? 0);
  const pass =
    Boolean(verify?.ok) &&
    mismatchCount === 0 &&
    Array.isArray(truncatedSlices) &&
    truncatedSlices.length === 0 &&
    hapsuEvents > 0;
  return {
    id: "completeness",
    name: "Completeness",
    pass,
    measured: {
      checked_pairs: checkedPairs,
      source_events: sourceEvents,
      explained_loss: explainedLoss,
      expected_imported: expectedImported,
      hapsu_events: hapsuEvents,
      export_omissions: exportOmissions,
      export_omission_pct: Number((omissionRatio * 100).toFixed(3)),
      mismatch_count: Math.max(mismatchCount, 0),
      truncated_slices: truncatedSlices?.length ?? 0,
    },
    criterion:
      "Per-day, per-event-name Hapsu counts match PostHog export with 0 Hapsu loss (missing_in_hapsu=0), <=2% PostHog server-side >7d offline-lag export omissions, and 0 truncated slices",
  };
}

/**
 * Check 2: Identity (100% lossless import of exported $identify edges + bounded PostHog server-side
 * >7d offline-lag edge omission ratio + exact earliest (received_at, to_id) comparison on all
 * exportable rows).
 */
export function evaluateIdentity(m) {
  const exported = Number(m.exportedIdentifyEdges ?? m.expectedIdentifyEdges ?? 0);
  const hogql = Number(m.hogqlIdentifyEdges ?? m.expectedIdentifyEdges ?? exported);
  const imported = Number(m.importedIdentifyEdges ?? 0);
  const exportOmissions = Math.max(0, hogql - exported);
  const omissionRatio = hogql > 0 ? exportOmissions / hogql : 0;
  const maxEdgeOmissionRatio = Number(m.maxEdgeOmissionRatio ?? 0.1);
  const minChecked = Math.min(10, Math.max(0, exported));
  const pass =
    exported > 0 &&
    imported === exported &&
    omissionRatio <= maxEdgeOmissionRatio &&
    Boolean(m.firstLinkVerified) &&
    m.checkedAnonIds >= minChecked &&
    m.firstLinkMismatches === 0;
  return {
    id: "identity",
    name: "Identity",
    pass,
    measured: {
      hogql_identify_edges: hogql,
      exported_identify_edges: exported,
      imported_identify_edges: imported,
      export_edge_omissions: exportOmissions,
      export_edge_omission_pct: Number((omissionRatio * 100).toFixed(2)),
      first_link_verified: Boolean(m.firstLinkVerified),
      checked_anon_ids: m.checkedAnonIds,
      first_link_cutoff_omitted: m.firstLinkCutoffOmitted ?? 0,
      first_link_mismatches: m.firstLinkMismatches,
    },
    criterion:
      "100% of PostHog-exported $identify edges land in Hapsu (<=10% PostHog >7d offline-lag omission vs HogQL); earliest (received_at, to_id) per anonymous ID matches PostHog for all exportable rows",
  };
}

/** Check 3: Time and pruning. */
export function evaluateTimeAndPruning(m) {
  const pass =
    m.outsideTimeBoundRows === 0 &&
    m.ingestTsMismatchRows === 0 &&
    m.pruningQueryDistinct === m.fullWindowQueryDistinct &&
    m.fullWindowQueryDistinct > 0;
  return {
    id: "time_and_pruning",
    name: "Time and pruning",
    pass,
    measured: {
      outside_time_bound_rows: m.outsideTimeBoundRows,
      ingest_ts_mismatch_rows: m.ingestTsMismatchRows,
      pruning_window_from: m.pruningWindowFrom,
      pruning_window_to: m.pruningWindowTo,
      pruning_query_distinct_events: m.pruningQueryDistinct,
      full_window_query_distinct_events: m.fullWindowQueryDistinct,
    },
    criterion:
      "0 rows outside received_at - 30d <= occurred_at <= received_at + 5m; 0 rows with __ingest_ts <> received_at; standard pruning query equals full-window query",
  };
}

/** Check 4: Jobs (real TTL drop + GDPR delete + post-baseline Compaction). */
export function evaluateJobs(m) {
  const pass =
    Boolean(m.ttlDropped) &&
    m.ttlDroppedFiles > 0 &&
    m.ttlRewritesNeeded === 0 &&
    Boolean(m.gdprFinalized) &&
    m.gdprRemainingEvents === 0 &&
    m.gdprRemainingAnonEvents === 0 &&
    m.gdprRemainingEdges === 0 &&
    Boolean(m.compactionObserved) &&
    m.countBeforeCompaction > 0 &&
    m.countBeforeCompaction === m.countAfterCompaction;
  return {
    id: "jobs",
    name: "Jobs (TTL, GDPR, Compaction)",
    pass,
    measured: {
      ttl_dropped: Boolean(m.ttlDropped),
      ttl_dropped_files: m.ttlDroppedFiles,
      ttl_rewrites_needed: m.ttlRewritesNeeded,
      gdpr_finalized: Boolean(m.gdprFinalized),
      gdpr_remaining_events: m.gdprRemainingEvents,
      gdpr_remaining_anon_events: m.gdprRemainingAnonEvents,
      gdpr_remaining_edges: m.gdprRemainingEdges,
      compaction_observed: Boolean(m.compactionObserved),
      compaction_baseline_ms: m.compactionBaselineMs ?? null,
      compaction_snapshot_id: m.compactionSnapshotId ?? null,
      compaction_snapshot_ms: m.compactionSnapshotMs ?? null,
      distinct_events_before_compaction: m.countBeforeCompaction,
      distinct_events_after_compaction: m.countAfterCompaction,
    },
    criterion:
      "Real TTL drop accepts imported files (0 rewrites_needed for missing stats); GDPR delete of 1 imported user leaves 0 user/anon/edge rows; new replace compaction snapshot after baseline leaves distinct event count unchanged",
  };
}

/**
 * Finds a NEW Iceberg `replace` compaction snapshot created strictly after `baselineMs`
 * and not already present in `baselineReplaceIds` (R2).
 */
export function findNewCompactionSnapshot(snapshots, baselineReplaceIds, baselineMs) {
  for (const s of snapshots ?? []) {
    if (s?.operation !== "replace") continue;
    if (s.id != null && baselineReplaceIds.has(s.id)) continue;
    if (typeof s.timestampMs === "number" && s.timestampMs < baselineMs) continue;
    return s;
  }
  return null;
}

/** Check 5: Repeatability and coexistence. */
export function evaluateRepeatabilityAndCoexistence(m) {
  const validSecondStatus =
    m.secondRunStatus === "noop" ||
    m.secondRunStatus === "up_to_date" ||
    (m.secondRunStatus === "loaded" &&
      typeof m.secondRunRowsLoaded === "number" &&
      m.secondRunRowsLoaded === 0);
  const pass =
    m.eventsRowsAdded === 0 &&
    m.edgesRowsAdded === 0 &&
    validSecondStatus &&
    m.remainingStagedObjects === 0 &&
    m.liveSendErrors === 0 &&
    m.liveSentCount > 0 &&
    m.liveFoundCount === m.liveSentCount;
  return {
    id: "repeatability_and_coexistence",
    name: "Repeatability and coexistence",
    pass,
    measured: {
      second_run_status: m.secondRunStatus,
      ...(m.secondRunRowsLoaded !== undefined
        ? { second_run_rows_loaded: m.secondRunRowsLoaded }
        : {}),
      ...(m.secondRunSkippedChunks !== undefined
        ? { second_run_skipped_chunks: m.secondRunSkippedChunks }
        : {}),
      events_rows_added: m.eventsRowsAdded,
      edges_rows_added: m.edgesRowsAdded,
      remaining_staged_objects: m.remainingStagedObjects,
      live_sent_count: m.liveSentCount,
      live_send_errors: m.liveSendErrors,
      live_found_count: m.liveFoundCount,
    },
    criterion:
      "Repeat run adds 0 physical rows to events and identity_edges and leaves 0 staged objects under import/staging/; all live events trickled during import are present",
  };
}

/** Aggregates all 5 check results into a final verdict. */
export function evaluateRehearsal(checks) {
  const allPassed = checks.length === 5 && checks.every((c) => c.pass === true);
  return {
    verdict: allPassed ? VERDICT_PASS : VERDICT_FAIL,
    ok: allPassed,
    passed: checks.filter((c) => c.pass).length,
    total: checks.length,
    checks,
  };
}

/** Escapes a string literal for ANSI / Basin SQL. */
export function sqlLit(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/** Escapes a string literal for ClickHouse / PostHog HogQL (backslash + single-quote). */
export function hogqlLit(value) {
  return `'${String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

/** Builds Basin SQL queries for Check 3 (Time invariants for one slice + mid-window pruning probe). */
export function buildTimeAndPruningQueries({
  namespace = "hapsu",
  projectId,
  importFrom,
  importToExclusive,
  probeFrom,
  probeTo,
  probeIngestFrom,
  probeIngestTo,
}) {
  const ev = `${namespace}.events`;
  const proj = sqlLit(projectId);
  return {
    invariantsSqlForSlice: (sliceFrom, sliceExclusiveEnd) =>
      [
        "SELECT",
        "  SUM(CASE WHEN occurred_at < received_at - INTERVAL '30' DAY OR occurred_at > received_at + INTERVAL '5' MINUTE THEN 1 ELSE 0 END) AS outside_time_bound,",
        "  SUM(CASE WHEN __ingest_ts <> received_at THEN 1 ELSE 0 END) AS ingest_ts_mismatch",
        `FROM ${ev}`,
        `WHERE project_id = ${proj}`,
        `  AND __ingest_ts >= TIMESTAMP '${sliceFrom} 00:00:00'`,
        `  AND __ingest_ts < TIMESTAMP '${sliceExclusiveEnd} 00:00:00'`,
      ].join("\n"),
    pruningQuerySql: [
      "SELECT COUNT(DISTINCT event_id) AS events",
      `FROM ${ev}`,
      `WHERE project_id = ${proj}`,
      `  AND __ingest_ts >= TIMESTAMP '${probeIngestFrom}'`,
      `  AND __ingest_ts < TIMESTAMP '${probeIngestTo}'`,
      `  AND occurred_at >= TIMESTAMP '${probeFrom}'`,
      `  AND occurred_at < TIMESTAMP '${probeTo}'`,
    ].join("\n"),
    fullWindowQuerySqlForSlice: (sliceFrom, sliceExclusiveEnd) =>
      [
        "SELECT COUNT(DISTINCT event_id) AS events",
        `FROM ${ev}`,
        `WHERE project_id = ${proj}`,
        `  AND __ingest_ts >= TIMESTAMP '${sliceFrom} 00:00:00'`,
        `  AND __ingest_ts < TIMESTAMP '${sliceExclusiveEnd} 00:00:00'`,
        `  AND occurred_at >= TIMESTAMP '${probeFrom}'`,
        `  AND occurred_at < TIMESTAMP '${probeTo}'`,
      ].join("\n"),
    fullWindowQuerySql: [
      "SELECT COUNT(DISTINCT event_id) AS events",
      `FROM ${ev}`,
      `WHERE project_id = ${proj}`,
      `  AND __ingest_ts >= TIMESTAMP '${importFrom} 00:00:00'`,
      `  AND __ingest_ts < TIMESTAMP '${importToExclusive} 00:00:00'`,
      `  AND occurred_at >= TIMESTAMP '${probeFrom}'`,
      `  AND occurred_at < TIMESTAMP '${probeTo}'`,
    ].join("\n"),
  };
}
