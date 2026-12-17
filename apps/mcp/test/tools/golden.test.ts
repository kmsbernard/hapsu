// spec: 6.7.requirements
/**
 * M6 golden tests: replays apps/mcp/test/golden/tools/<tool>.json, recorded on the real engine against
 * the PoC 1 dataset, without network.
 *
 * A fake engine answers only the exact (kind, SQL) pairs the recording saw, in order. So a
 * change to any tool's SQL fails here until the
 * change is written out in `revisedSql` below (which replays the old rows against the new SQL
 * text and is therefore no evidence that the new SQL ran on Basin), and a
 * change to how a tool turns the engine's answer into its envelope fails the output comparison.
 * Ground-truth checks the recorder stored (PoC 1 ground_truth.json / local_truth.json) must hold.
 *
 * The goldens are a frozen recording: the PoC 1 recorder scripts were removed with `poc/` (#219).
 */

import { describe, expect, it } from "vitest";
import { toolContextFromEnv } from "../../src/mcp/context.ts";
import { unavailableQuarantineStatus } from "../../src/quarantine/index.ts";
import type {
  ExplainResult,
  QueryEngine,
  QueryError,
  QueryResult,
  Result,
} from "../../src/sql/engine.ts";
import { noRowsForProjectWarning, unknownProjectWarning } from "../../src/tools/common.ts";
import {
  RESET_PAST_RECENT_DAYS,
  resetPastRecentSince,
  SENDER_INFERRED_PREDICATE,
  unknownSdkPredicate,
  ZERO_EVENTS_NOTE,
} from "../../src/tools/get-status.ts";
import { createToolRegistry, V0_TOOLS } from "../../src/tools/index.ts";
import { sqlTimestamp } from "../../src/tools/sql-text.ts";
import type { ToolContext } from "../../src/tools/types.ts";
import getSchemaResponse from "../fixtures/get-schema-response.json";
import getSchema from "../golden/tools/get_schema.json";
import getStatus from "../golden/tools/get_status.json";
import listEvents from "../golden/tools/list_events.json";
import listPropertyKeys from "../golden/tools/list_property_keys.json";
import resolveIdentity from "../golden/tools/resolve_identity.json";
import runSql from "../golden/tools/run_sql.json";

interface RecordedCall {
  readonly kind: "explain" | "query";
  readonly sql: string;
  readonly result: unknown;
}

interface GoldenCase {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly context?: { readonly maxScanBytes?: number };
  readonly calls: readonly RecordedCall[];
  readonly response: unknown;
  readonly ground_truth?: readonly { source: string; match: boolean; note?: string }[];
  readonly legacy_resolve_identity?: { readonly same_rows: boolean };
}

interface GoldenFile {
  readonly tool: string;
  readonly now: string;
  readonly context: { readonly namespace: string; readonly defaultProjectId: string };
  readonly cases: readonly GoldenCase[];
}

const FILES = [
  getSchema,
  getStatus,
  listEvents,
  listPropertyKeys,
  resolveIdentity,
  runSql,
] as unknown as GoldenFile[];

/** Review fixes over immutable PoC recordings. Identity SQL and get_status reset_past SQL
 * changes are explicit and retain the recorded rows; executable SQLite regressions cover
 * tombstones and project collisions, and unit tests in outputs.test.ts cover reset_past counts.
 * The updated guide is a local snapshot, not a claim of a new live Basin recording. */
function revisedSql(sql: string): string {
  return (
    sql
      .replace(
        "received_at, to_id\n",
        "received_at, CASE WHEN to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END, to_id\n",
      )
      .replace(
        "MAX(CASE WHEN side = 2 THEN 1 ELSE 0 END) OVER (PARTITION BY project_id, node) AS is_target,",
        "MAX(CASE WHEN side = 2 AND edge_type IN ('identify', 'observed') THEN 1 ELSE 0 END)\n             OVER (PARTITION BY project_id, node) AS is_target,",
      )
      .replace(
        "AND is_target = 0 AND rn = 1\n",
        "AND is_target = 0 AND rn = 1\n    AND to_id NOT LIKE 'hapsu:erased:%'\n",
      )
      // #252: edges with a shared ID on either side take no part (written before the project filter).
      .replace(
        /\n {2}CROSS JOIN side s(\n {2}WHERE (e\.project_id = [^\n]*))?\n\),/,
        (_m, _w, project: string | undefined) =>
          "\n  CROSS JOIN side s\n  WHERE e.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')\n" +
          "    AND e.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')" +
          (project ? `\n    AND ${project}` : "") +
          "\n),",
      )
  );
}

function revisedGetStatusSql(sql: string, nowIso: string): string {
  const recentSince = sqlTimestamp(resetPastRecentSince(new Date(nowIso)));
  const unknownSdk = unknownSdkPredicate();
  return sql
    .replace(
      "  MAX(received_at) AS latest_received_at\nFROM hapsu.events",
      `  MAX(received_at) AS latest_received_at,\n  COUNT(CASE WHEN time_basis = 'reset_past' THEN 1 END) AS reset_past_rows,\n  COUNT(CASE WHEN time_basis = 'reset_past' AND __ingest_ts >= ${recentSince} THEN 1 END) AS reset_past_rows_7d,\n  COUNT(CASE WHEN ${SENDER_INFERRED_PREDICATE} THEN 1 END) AS sender_inferred_rows,\n  COUNT(CASE WHEN ${SENDER_INFERRED_PREDICATE} AND __ingest_ts >= ${recentSince} THEN 1 END) AS sender_inferred_rows_7d,\n  COUNT(CASE WHEN ${unknownSdk} THEN 1 END) AS unknown_sdk_rows,\n  COUNT(CASE WHEN ${unknownSdk} AND __ingest_ts >= ${recentSince} THEN 1 END) AS unknown_sdk_rows_7d\nFROM hapsu.events`,
    )
    .replace(
      "  MAX(received_at) AS latest_received_at\nFROM hapsu.identity_edges",
      "  MAX(received_at) AS latest_received_at,\n  CAST(NULL AS BIGINT) AS reset_past_rows,\n  CAST(NULL AS BIGINT) AS reset_past_rows_7d,\n  CAST(NULL AS BIGINT) AS sender_inferred_rows,\n  CAST(NULL AS BIGINT) AS sender_inferred_rows_7d,\n  CAST(NULL AS BIGINT) AS unknown_sdk_rows,\n  CAST(NULL AS BIGINT) AS unknown_sdk_rows_7d\nFROM hapsu.identity_edges",
    );
}

/** True when a recorded get_status query result has approx_rows = 0 for both tables. */
function goldenNoRows(call: GoldenCase["calls"][number] | undefined): boolean {
  if (!call) return false;
  const result = call.result as Result<QueryResult, QueryError>;
  if (!result.ok) return false;
  const names = result.value.columns.map((col) => col.name);
  const count = (table: string) =>
    result.value.rows.find((r) => r[names.indexOf("table_name")] === table)?.[
      names.indexOf("approx_rows")
    ];
  return count("events") === 0 && count("identity_edges") === 0;
}

function expectedResponse(file: GoldenFile, c: GoldenCase): unknown {
  const expected = structuredClone(c.response) as {
    query?: { sql: string; r2_requests_count?: number | null; cache_hits?: number | null } | null;
    data?: Record<string, unknown>;
    notes?: string[];
    rows?: unknown[][];
    warnings?: unknown[];
  };
  const call = c.calls.find((call) => call.kind === "query");
  if (call && expected.query) {
    const result = call.result as Result<QueryResult, QueryError>;
    if (result.ok) {
      expected.query.r2_requests_count = result.value.metrics.storageRequests;
      expected.query.cache_hits = result.value.metrics.cacheHits;
    }
    if (file.tool === "resolve_identity") expected.query.sql = revisedSql(expected.query.sql);
    if (file.tool === "get_status") {
      const now = new Date(file.now);
      const recentSinceIso = resetPastRecentSince(now).toISOString();
      const quarantine = unavailableQuarantineStatus(
        "quarantine counter store is not configured in this environment",
        { now },
      );
      expected.query.sql = revisedGetStatusSql(expected.query.sql, file.now);
      if (expected.data) {
        expected.data.reset_past = {
          retained_rows: null,
          recent_7d_rows: null,
          recent_window_days: RESET_PAST_RECENT_DAYS,
          recent_since: recentSinceIso,
        };
        expected.data.sender_inferred = {
          retained_rows: null,
          recent_7d_rows: null,
          recent_window_days: RESET_PAST_RECENT_DAYS,
          recent_since: recentSinceIso,
        };
        expected.data.unknown_sdk = {
          retained_rows: null,
          recent_7d_rows: null,
          recent_window_days: RESET_PAST_RECENT_DAYS,
          recent_since: recentSinceIso,
        };
        expected.data.quarantine = quarantine;
      }
      expected.notes = [
        ...(expected.notes ?? []),
        `reset_past_rows (and reset_past_rows_7d for the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, __ingest_ts >= ${recentSinceIso}) counts events older than 30 days whose occurred_at was clamped to received_at (original_at preserved).`,
        `sender_inferred_rows (and sender_inferred_rows_7d for the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, __ingest_ts >= ${recentSinceIso}) counts events with context.hapsu.sender_inferred = true (unlisted/absent sdk_name inferred as a mobile client from payload OS and device fields).`,
        `unknown_sdk_rows (and unknown_sdk_rows_7d for the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, __ingest_ts >= ${recentSinceIso}) counts events with a non-empty sdk_name outside the built-in per-protocol SDK allowlists (NULL sdk_name from direct HTTP calls or Mixpanel /engage and /groups is excluded).`,
        `data.quarantine reports per-reason and per-UTC-day quarantined and intentionally discarded ingest counts over the last ${quarantine.retention_days} UTC days (recent ${quarantine.recent_window_days}d since ${quarantine.recent_since_day}); quarantined events return HTTP 200 and are not stored in Basin.`,
        // #326: a recorded case with zero rows in both tables also carries the next-step note.
        ...(goldenNoRows(call) ? [ZERO_EVENTS_NOTE] : []),
      ];
    }
  }
  // Decision #20 (#77): resolve_identity timeline_sql excludes synthetic group actors.
  if (file.tool === "resolve_identity" && typeof expected.data?.timeline_sql === "string") {
    expected.data.timeline_sql = expected.data.timeline_sql.replace(
      "\nORDER BY occurred_at",
      "\n  AND distinct_id_kind IN ('user', 'anonymous', 'unknown')\n  AND distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')\nORDER BY occurred_at",
    );
  }
  // get_schema is static (no engine calls), so its documentation can change without a new
  // recording: the expected envelope is a local snapshot, regenerated with
  //   node --experimental-transform-types --no-warnings apps/mcp/test/fixtures/snapshot-get-schema.ts
  if (file.tool === "get_schema") return getSchemaResponse;
  // Newly explicit safe paths retain product/platform names. Other recorded redactions stay.
  if (file.tool === "list_property_keys" && c.input.column === "context") {
    const examples: Record<string, string[]> = {
      "app.name": ["Hapsu Demo"],
      "os.name": ["Android", "iOS", "Mac OS X"],
      "library.name": ["analytics-python", "posthog-react-native", "posthog-python"],
    };
    for (const row of expected.rows ?? []) {
      const values = examples[String(row[0])];
      if (values) {
        row[4] = values;
        row[5] = null;
      }
    }
  }
  // #334: a recorded empty result with a project in effect also carries a project warning.
  const projectWarning = goldenProjectWarning(file, c);
  if (projectWarning) expected.warnings = [...(expected.warnings ?? []), projectWarning];
  return expected;
}

/** The #334 warning a recorded case gets: none, unknown_project or no_rows_for_project. */
function goldenProjectWarning(file: GoldenFile, c: GoldenCase): unknown {
  const input = c.input as { project_id?: string };
  const project = input.project_id ?? file.context.defaultProjectId;
  const call = c.calls.find((call) => call.kind === "query");
  const result = call?.result as Result<QueryResult, QueryError> | undefined;
  if (!result?.ok) return undefined;
  const { columns, rows } = result.value;
  if (file.tool === "get_status") {
    const at = columns.map((col) => col.name).indexOf("approx_rows");
    return rows.length > 0 && rows.every((row) => row[at] === 0)
      ? unknownProjectWarning(input, project)
      : undefined;
  }
  if (file.tool === "list_events" || file.tool === "list_property_keys") {
    return rows.length === 0 ? noRowsForProjectWarning(input, project) : undefined;
  }
  return undefined;
}

/** Answers the recorded calls in order; anything else is a changed query. */
function replayEngine(calls: readonly RecordedCall[]) {
  let next = 0;
  const unexpected: string[] = [];
  const answer = (kind: "explain" | "query", sql: string) => {
    const call = calls[next];
    if (!call || call.kind !== kind || call.sql !== sql) {
      unexpected.push(`${kind}: ${sql}`);
      throw new Error(
        `the tool sent SQL the golden does not hold (re-record against the real engine):\n${kind}: ${sql}`,
      );
    }
    next++;
    return call.result;
  };
  const engine: QueryEngine = {
    async explain(sql) {
      return answer("explain", sql) as Result<ExplainResult, QueryError>;
    },
    async query(sql) {
      return answer("query", sql) as Result<QueryResult, QueryError>;
    },
  };
  return { engine, unexpected, consumed: () => next };
}

/** Fields that may differ between runs (none are expected after recording, kept defensive). */
function stable(response: unknown): unknown {
  const r = structuredClone(response) as { query?: { elapsed_ms?: number } | null };
  if (r.query && "elapsed_ms" in r.query) r.query.elapsed_ms = 0;
  return r;
}

const registry = createToolRegistry();

describe("goldens cover every v0 tool", () => {
  it("has a golden file per baseline v0 tool", () => {
    expect(FILES.map((f) => f.tool).sort()).toEqual(V0_TOOLS.map((t) => t.name).sort());
  });

  it("covers the identity hard cases", () => {
    const names = resolveIdentity.cases.map((c) => c.name).join("\n");
    for (const s of [
      "shared device",
      "cycle, side a",
      "cycle, side b",
      "alias decoy",
      "unknown id",
    ])
      expect(names).toContain(s);
  });
});

for (const file of FILES) {
  describe(`golden: ${file.tool}`, () => {
    it.each(file.cases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
      const replay = replayEngine(
        file.tool === "resolve_identity"
          ? c.calls.map((call) => ({ ...call, sql: revisedSql(call.sql) }))
          : file.tool === "get_status"
            ? c.calls.map((call) => ({ ...call, sql: revisedGetStatusSql(call.sql, file.now) }))
            : c.calls,
      );
      const base = toolContextFromEnv({
        HAPSU_NAMESPACE: file.context.namespace,
        DEFAULT_PROJECT_ID: file.context.defaultProjectId,
      });
      const ctx: ToolContext = {
        ...base,
        engine: replay.engine,
        now: () => new Date(file.now),
        ...(c.context?.maxScanBytes !== undefined ? { maxScanBytes: c.context.maxScanBytes } : {}),
      };
      const response = await registry.call(file.tool, c.input, ctx);
      expect(replay.unexpected).toEqual([]);
      // Every recorded call was made: a tool that stops sending a query is a change too.
      expect(replay.consumed()).toBe(c.calls.length);
      expect(stable(response)).toEqual(stable(expectedResponse(file, c)));
      for (const t of c.ground_truth ?? [])
        expect(t.match, `${t.source} ${t.note ?? ""}`).toBe(true);
      if (c.legacy_resolve_identity) expect(c.legacy_resolve_identity.same_rows).toBe(true);
    });
  });
}
