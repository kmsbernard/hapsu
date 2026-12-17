// spec: 6.7.requirements
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { QuarantineQueryRequest, QuarantineStore } from "../../src/quarantine/index.ts";
import type { QueryEngine } from "../../src/sql/engine.ts";
import { guardSql } from "../../src/sql/guard.ts";
import {
  getStatusTool,
  parseEngineTimestamp,
  ZERO_EVENTS_NOTE,
} from "../../src/tools/get-status.ts";
import { createToolRegistry, MAX_CELL_CHARS, toTsv } from "../../src/tools/index.ts";
import { MAX_LINKED_IDS } from "../../src/tools/resolve-identity.ts";
import { context, expectSuccess, fakeEngine, NOW, rowsResult } from "./helpers.ts";

const registry = createToolRegistry();
const SQL = "SELECT event_id FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'";

describe("result envelope", () => {
  it("returns columns, row arrays, the executed SQL and measured metrics", async () => {
    const engine = fakeEngine({ query: rowsResult(["event_id"], [["e1"], ["e2"]]) });
    const res = expectSuccess(
      await registry.call("run_sql", { sql: `${SQL} LIMIT 10` }, context(engine)),
    );
    expect(res).toEqual({
      ok: true,
      tool: "run_sql",
      format: "rows",
      columns: ["event_id"],
      rows: [["e1"], ["e2"]],
      row_count: 2,
      truncated: false,
      warnings: [],
      query: {
        sql: `${SQL} LIMIT 10`,
        elapsed_ms: expect.any(Number),
        bytes_scanned: 1234,
        files_scanned: 3,
        r2_requests_count: 4,
        cache_hits: 0,
        estimated_bytes: 1000,
      },
    });
  });

  it("run_sql passes guard warnings through with the result", async () => {
    const engine = fakeEngine({ query: rowsResult(["event_id"], []) });
    const res = expectSuccess(
      await registry.call("run_sql", { sql: `${SQL} AND user_id = 'u'` }, context(engine)),
    );
    expect(res.warnings.map((w) => w.code)).toEqual([
      "identity_column_without_distinct_id",
      "limit_applied",
    ]);
    expect(res.warnings[0]?.message).toContain("PostHog rows may be missed");
  });

  it("run_sql flags truncation when the result reaches the LIMIT", async () => {
    const engine = fakeEngine({ query: rowsResult(["event_id"], [["a"], ["b"]]) });
    const res = expectSuccess(
      await registry.call("run_sql", { sql: `${SQL} LIMIT 2` }, context(engine)),
    );
    expect(res).toMatchObject({ truncated: true, truncation: { rows: true } });
    expect(res.notes?.[0]).toContain("OFFSET");
  });

  it("run_sql clamps LIMIT and says so", async () => {
    const engine = fakeEngine();
    const res = expectSuccess(
      await registry.call("run_sql", { sql: `${SQL} LIMIT 50000` }, context(engine)),
    );
    expect(engine.queried[0]).toBe(`${SQL} LIMIT 10000`);
    expect(res.warnings.map((w) => w.code)).toContain("limit_clamped");
  });

  it("shortens huge cells and reports how many", async () => {
    const big = "x".repeat(MAX_CELL_CHARS + 10);
    const engine = fakeEngine({ query: rowsResult(["properties"], [[big], ["small"]]) });
    const res = expectSuccess(await registry.call("run_sql", { sql: SQL }, context(engine)));
    expect(res).toMatchObject({ truncated: true, truncation: { cells: 1 } });
    expect(res.rows?.[0]?.[0]).toBe(`${"x".repeat(MAX_CELL_CHARS)}…[+10 chars]`);
    expect(res.rows?.[1]?.[0]).toBe("small");
  });

  it("returns TSV when asked", async () => {
    const engine = fakeEngine({
      query: rowsResult(
        ["a", "b"],
        [
          ["x\ty", null],
          [1, { k: "v" }],
        ],
      ),
    });
    const res = expectSuccess(
      await registry.call("run_sql", { sql: SQL, format: "tsv" }, context(engine)),
    );
    expect(res.format).toBe("tsv");
    expect(res.rows).toBeUndefined();
    expect(res.tsv).toBe('a\tb\nx\\ty\t\\N\n1\t{"k":"v"}');
    expect(res.row_count).toBe(2);
  });

  it("toTsv escapes backslashes and line breaks", () => {
    expect(toTsv(["c"], [["a\\b\nc\rd"]])).toBe("c\na\\\\b\\nc\\rd");
  });

  it("list_events asks for one extra row to know whether it truncated", async () => {
    const rows = [
      ["track", "a", 3, "t", "t"],
      ["track", "b", 2, "t", "t"],
      ["track", "c", 1, "t", "t"],
    ];
    const engine = fakeEngine({
      query: rowsResult(
        ["event_kind", "event_name", "approx_events", "first_seen", "last_seen"],
        rows,
      ),
    });
    const res = expectSuccess(await registry.call("list_events", { limit: 2 }, context(engine)));
    expect(engine.queried[0]).toMatch(/LIMIT 3$/);
    expect(res.rows).toEqual(rows.slice(0, 2));
    expect(res).toMatchObject({ truncated: true, truncation: { rows: true }, row_count: 2 });

    const exact = fakeEngine({
      query: rowsResult(["event_kind", "event_name"], rows.slice(0, 2)),
    });
    const res2 = expectSuccess(await registry.call("list_events", { limit: 2 }, context(exact)));
    expect(res2.truncated).toBe(false);
  });
});

describe("get_status", () => {
  const STATUS_COLUMNS = [
    "table_name",
    "approx_rows",
    "oldest_ingest_ts",
    "latest_ingest_ts",
    "latest_received_at",
    "reset_past_rows",
    "reset_past_rows_7d",
    "sender_inferred_rows",
    "sender_inferred_rows_7d",
    "unknown_sdk_rows",
    "unknown_sdk_rows_7d",
  ];

  it("adds ingest lag, zero reset_past/sender_inferred/unknown_sdk counts without warnings, and the retention window", async () => {
    const engine = fakeEngine({
      query: rowsResult(STATUS_COLUMNS, [
        [
          "events",
          100,
          "2026-01-01T00:00:00",
          "2026-11-29T12:30:56.123456",
          "2026-11-29T12:30:00",
          0,
          0,
          0,
          0,
          0,
          0,
        ],
        ["identity_edges", 0, null, null, null, null, null, null, null, null, null],
      ]),
    });
    const res = expectSuccess(await registry.call("get_status", {}, context(engine)));
    expect(res.data).toMatchObject({
      now: NOW.toISOString(),
      freshness: {
        events: { ingest_lag_seconds: 241 },
        identity_edges: { ingest_lag_seconds: null },
      },
      reset_past: {
        retained_rows: 0,
        recent_7d_rows: 0,
        recent_window_days: 7,
        recent_since: "2026-11-23T00:00:00.000Z",
      },
      sender_inferred: {
        retained_rows: 0,
        recent_7d_rows: 0,
        recent_window_days: 7,
        recent_since: "2026-11-23T00:00:00.000Z",
      },
      unknown_sdk: {
        retained_rows: 0,
        recent_7d_rows: 0,
        recent_window_days: 7,
        recent_since: "2026-11-23T00:00:00.000Z",
      },
      retention: { ttl_days: 365, cutoff: "2025-11-29 12:34:00 UTC" },
      expected_visibility_seconds: 120,
    });
    expect(res.warnings).toEqual([]);
    expect(res.rows).toHaveLength(2);
  });

  it("adds the zero-events next-step note only when both tables have no rows (#326)", async () => {
    const statusFor = (eventRows: number, edgeRows = 0) =>
      fakeEngine({
        query: rowsResult(STATUS_COLUMNS, [
          [
            "events",
            eventRows,
            eventRows === 0 ? null : "2026-01-01T00:00:00",
            eventRows === 0 ? null : "2026-11-29T12:30:56.123456",
            eventRows === 0 ? null : "2026-11-29T12:30:00",
            0,
            0,
            0,
            0,
            0,
            0,
          ],
          ["identity_edges", edgeRows, null, null, null, null, null, null, null, null, null],
        ]),
      });
    const withEvents = expectSuccess(await registry.call("get_status", {}, context(statusFor(5))));
    const empty = expectSuccess(await registry.call("get_status", {}, context(statusFor(0))));
    const edgesOnly = expectSuccess(
      await registry.call("get_status", {}, context(statusFor(0, 3))),
    );

    expect(ZERO_EVENTS_NOTE).toBe(
      "No events yet: new events take about 120 s (about 2 minutes) to appear. " +
        "If none appear after that, check that the sender uses a valid write key and the instance's ingest URL.",
    );
    expect(withEvents.notes).toHaveLength(6);
    expect(withEvents.notes).not.toContain(ZERO_EVENTS_NOTE);
    expect(edgesOnly.notes).toEqual(withEvents.notes);
    expect(empty.notes).toEqual([...(withEvents.notes ?? []), ZERO_EVENTS_NOTE]);
    expect(empty.warnings).toEqual([]);
    // No other field changes: the hint lives only in notes.
    expect(Object.keys(empty).sort()).toEqual(Object.keys(withEvents).sort());
    expect(Object.keys(empty.data as object).sort()).toEqual(
      Object.keys(withEvents.data as object).sort(),
    );
  });

  it("surfaces non-zero reset_past, sender_inferred, and unknown_sdk counts in data and warnings", async () => {
    const engine = fakeEngine({
      query: rowsResult(STATUS_COLUMNS, [
        [
          "events",
          500,
          "2026-01-01T00:00:00",
          "2026-11-29T12:30:56.123456",
          "2026-11-29T12:30:00",
          42,
          12,
          9,
          4,
          15,
          7,
        ],
        [
          "identity_edges",
          10,
          "2026-01-01T00:00:00",
          "2026-11-29T12:30:00",
          "2026-11-29T12:30:00",
          null,
          null,
          null,
          null,
          null,
          null,
        ],
      ]),
    });
    const res = expectSuccess(await registry.call("get_status", {}, context(engine)));
    expect(res.data).toMatchObject({
      reset_past: {
        retained_rows: 42,
        recent_7d_rows: 12,
        recent_window_days: 7,
        recent_since: "2026-11-23T00:00:00.000Z",
      },
      sender_inferred: {
        retained_rows: 9,
        recent_7d_rows: 4,
        recent_window_days: 7,
        recent_since: "2026-11-23T00:00:00.000Z",
      },
      unknown_sdk: {
        retained_rows: 15,
        recent_7d_rows: 7,
        recent_window_days: 7,
        recent_since: "2026-11-23T00:00:00.000Z",
      },
    });
    expect(res.warnings).toEqual([
      {
        code: "reset_past_events_present",
        message: expect.stringContaining(
          "42 retained event row(s) (12 in the 7 UTC calendar days including today, since 2026-11-23T00:00:00.000Z)",
        ),
      },
      {
        code: "sender_inferred_events_present",
        message: expect.stringContaining(
          "9 retained event row(s) (4 in the 7 UTC calendar days including today, since 2026-11-23T00:00:00.000Z)",
        ),
      },
      {
        code: "unknown_sdk_events_present",
        message: expect.stringContaining(
          "15 retained event row(s) (7 in the 7 UTC calendar days including today, since 2026-11-23T00:00:00.000Z)",
        ),
      },
    ]);
    expect(res.warnings[0]?.message).toContain("hapsu import posthog");
    expect(res.warnings[0]?.message).toContain("hapsu import mixpanel");
    expect(res.warnings[0]?.message).toContain("(Segment has no historical importer in v0)");
    expect(res.warnings[0]?.message).not.toContain("Mixpanel have no historical importer");
    expect(res.warnings[1]?.message).toContain("context.hapsu.sender_inferred = true");
    expect(res.warnings[2]?.message).toContain("unlisted sdk_name");
  });

  it("uses a single clock snapshot across SQL, metric windows, warnings, and quarantine when crossing UTC midnight", async () => {
    const timestamps = [new Date("2026-11-29T23:59:59.999Z"), new Date("2026-11-30T00:00:00.000Z")];
    let nowCalls = 0;
    const advancingNow = () => timestamps[Math.min(nowCalls++, timestamps.length - 1)] as Date;

    const engine = fakeEngine({
      query: rowsResult(STATUS_COLUMNS, [
        [
          "events",
          500,
          "2026-01-01T00:00:00",
          "2026-11-29T23:59:00.000000",
          "2026-11-29T23:59:00",
          4,
          2,
          3,
          1,
          5,
          2,
        ],
        ["identity_edges", 0, null, null, null, null, null, null, null, null, null],
      ]),
    });
    const quarantineRequests: QuarantineQueryRequest[] = [];
    const quarantineStore: QuarantineStore = {
      async query(req = {}) {
        quarantineRequests.push(req);
        return {
          rows: [
            {
              day: "2026-11-23",
              kind: "quarantined",
              reason: "segment.missing_distinct_id",
              count: 2,
            },
          ],
          retention_days: 35,
        };
      },
    };

    const res = expectSuccess(
      await getStatusTool.handler({}, context(engine, { now: advancingNow, quarantineStore })),
    );

    expect(nowCalls).toBe(1);
    const sql = engine.queried[0] as string;
    expect(sql).toContain("__ingest_ts >= TIMESTAMP '2025-11-22 00:00:00'");
    expect(sql).not.toContain("2025-11-23 00:00:00");
    expect(sql.match(/__ingest_ts >= TIMESTAMP '2026-11-23 00:00:00'/g)).toHaveLength(3);
    expect(sql).not.toContain("2026-11-24 00:00:00");

    expect(quarantineRequests).toEqual([{ since_day: "2026-10-26" }]);
    expect(res.data).toMatchObject({
      now: "2026-11-29T23:59:59.999Z",
      reset_past: {
        retained_rows: 4,
        recent_7d_rows: 2,
        recent_window_days: 7,
        recent_since: "2026-11-23T00:00:00.000Z",
      },
      sender_inferred: {
        retained_rows: 3,
        recent_7d_rows: 1,
        recent_window_days: 7,
        recent_since: "2026-11-23T00:00:00.000Z",
      },
      unknown_sdk: {
        retained_rows: 5,
        recent_7d_rows: 2,
        recent_window_days: 7,
        recent_since: "2026-11-23T00:00:00.000Z",
      },
      quarantine: {
        available: true,
        window_since_day: "2026-10-26",
        recent_since_day: "2026-11-23",
        quarantined_total: 2,
        recent_7d_quarantined: 2,
      },
    });
    expect(res.warnings.map((w) => w.code)).toEqual([
      "reset_past_events_present",
      "sender_inferred_events_present",
      "unknown_sdk_events_present",
      "quarantined_events_present",
    ]);
    for (const warning of res.warnings.slice(0, 3)) {
      expect(warning.message).toContain("since 2026-11-23T00:00:00.000Z");
    }
    expect(res.warnings[3]?.message).toContain("since 2026-11-23");
  });

  describe("executable SQL boundary checks for the 7-UTC-calendar-day reset_past, sender_inferred, and unknown_sdk windows", () => {
    const db = (env as unknown as { SQL_REGRESSION_DB: D1Database }).SQL_REGRESSION_DB;

    function sqliteEngine(): QueryEngine {
      return {
        ...fakeEngine(),
        async query(sql) {
          expect(guardSql(sql).errors).toEqual([]);
          const translated = sql
            .replaceAll("hapsu.", "")
            .replace(/TIMESTAMP ('[^']*')/g, "$1")
            .replaceAll("CAST(NULL AS BIGINT)", "CAST(NULL AS INTEGER)")
            .replaceAll(
              "json_get_bool(context, 'hapsu', 'sender_inferred')",
              "(CASE WHEN json_type(context, '$.hapsu.sender_inferred') = 'true' THEN 1 WHEN json_type(context, '$.hapsu.sender_inferred') = 'false' THEN 0 ELSE NULL END)",
            );
          const rows = (await db.prepare(translated).all()).results;
          const columns = rows[0] ? Object.keys(rows[0]) : STATUS_COLUMNS;
          return rowsResult(
            columns,
            rows.map((r) => columns.map((c) => r[c])),
          );
        },
      };
    }

    beforeEach(async () => {
      await db.exec("DROP TABLE IF EXISTS events; DROP TABLE IF EXISTS identity_edges;");
      await db.exec(
        "CREATE TABLE events (project_id TEXT, __ingest_ts TEXT, received_at TEXT, time_basis TEXT, source_protocol TEXT, sdk_name TEXT, context TEXT);",
      );
      await db.exec(
        "CREATE TABLE identity_edges (project_id TEXT, __ingest_ts TEXT, received_at TEXT);",
      );
    });

    async function insertEvent(
      project: string,
      ingestTs: string,
      timeBasis: string,
      opts: {
        sourceProtocol?: string;
        sdkName?: string | null;
        context?: Record<string, unknown>;
      } = {},
    ) {
      await db
        .prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(
          project,
          ingestTs,
          ingestTs,
          timeBasis,
          opts.sourceProtocol ?? "segment",
          opts.sdkName === undefined ? "analytics-react-native" : opts.sdkName,
          JSON.stringify(opts.context ?? {}),
        )
        .run();
    }

    it("excludes just before, and includes exactly at and just after the 7-UTC-day cutoff (2026-11-23 00:00:00)", async () => {
      // Outside retention cutoff (2025-11-22 00:00:00) -> excluded from all counts.
      await insertEvent("app", "2025-11-21 23:59:59", "reset_past");
      // Just before 7-UTC-day cutoff (2026-11-23 00:00:00) -> retained only, excluded from recent_7d_rows.
      await insertEvent("app", "2026-11-22 23:59:59", "reset_past");
      // Exactly at cutoff -> included in both retained_rows and recent_7d_rows.
      await insertEvent("app", "2026-11-23 00:00:00", "reset_past");
      // Just after cutoff -> included in both retained_rows and recent_7d_rows.
      await insertEvent("app", "2026-11-23 00:00:01", "reset_past");
      // Today (day 7 of the 7 UTC calendar days Nov 23..29) -> included in both.
      await insertEvent("app", "2026-11-29 12:00:00", "reset_past");
      // Ordinary corrected event inside window -> counted in approx_rows only.
      await insertEvent("app", "2026-11-29 12:30:00", "corrected");
      // Different project -> excluded when project_id = 'app'.
      await insertEvent("other", "2026-11-29 12:30:00", "reset_past");

      const res = expectSuccess(
        await registry.call("get_status", { project_id: "app" }, context(sqliteEngine())),
      );
      expect(res.data).toMatchObject({
        reset_past: {
          retained_rows: 4,
          recent_7d_rows: 3,
          recent_window_days: 7,
          recent_since: "2026-11-23T00:00:00.000Z",
        },
        sender_inferred: {
          retained_rows: 0,
          recent_7d_rows: 0,
          recent_window_days: 7,
          recent_since: "2026-11-23T00:00:00.000Z",
        },
        unknown_sdk: {
          retained_rows: 0,
          recent_7d_rows: 0,
          recent_window_days: 7,
          recent_since: "2026-11-23T00:00:00.000Z",
        },
      });
      const eventsRow = res.rows?.find((r) => r[0] === "events");
      const edgesRow = res.rows?.find((r) => r[0] === "identity_edges");
      expect(eventsRow?.[1]).toBe(5); // approx_rows inside retention for 'app'
      expect(eventsRow?.[5]).toBe(4); // reset_past_rows
      expect(eventsRow?.[6]).toBe(3); // reset_past_rows_7d
      expect(eventsRow?.[7]).toBe(0); // sender_inferred_rows
      expect(eventsRow?.[8]).toBe(0); // sender_inferred_rows_7d
      expect(eventsRow?.[9]).toBe(0); // unknown_sdk_rows
      expect(eventsRow?.[10]).toBe(0); // unknown_sdk_rows_7d
      expect(edgesRow?.[5]).toBeNull();
      expect(edgesRow?.[6]).toBeNull();
      expect(edgesRow?.[7]).toBeNull();
      expect(edgesRow?.[8]).toBeNull();
      expect(edgesRow?.[9]).toBeNull();
      expect(edgesRow?.[10]).toBeNull();
      expect(res.warnings).toEqual([
        {
          code: "reset_past_events_present",
          message: expect.stringContaining(
            "4 retained event row(s) (3 in the 7 UTC calendar days including today, since 2026-11-23T00:00:00.000Z)",
          ),
        },
      ]);
    });

    it("counts sender_inferred and unknown_sdk rows accurately across protocols, casing, NULLs, and the 7d cutoff", async () => {
      // Known SDKs across every protocol (including mixed casing/padding and analytics-kotlin) -> NOT counted.
      await insertEvent("app", "2026-11-29 12:00:00", "corrected", {
        sourceProtocol: "segment",
        sdkName: "  Analytics-Node  ",
      });
      await insertEvent("app", "2026-11-29 12:00:00", "corrected", {
        sourceProtocol: "segment",
        sdkName: "analytics-kotlin",
      });
      await insertEvent("app", "2026-11-29 12:00:00", "corrected", {
        sourceProtocol: "posthog",
        sdkName: "web",
      });
      await insertEvent("app", "2026-11-29 12:00:00", "corrected", {
        sourceProtocol: "mixpanel",
        sdkName: "react-native",
      });
      await insertEvent("app", "2026-11-29 12:00:00", "corrected", {
        sourceProtocol: "revenuecat",
        sdkName: "revenuecat-webhook",
      });
      // NULL and blank sdk_name (e.g. direct HTTP curl, Mixpanel /engage) -> NOT counted as unknown_sdk.
      await insertEvent("app", "2026-11-29 12:00:00", "corrected", {
        sourceProtocol: "segment",
        sdkName: null,
      });
      await insertEvent("app", "2026-11-29 12:00:00", "corrected", {
        sourceProtocol: "mixpanel",
        sdkName: null,
      });
      await insertEvent("app", "2026-11-29 12:00:00", "corrected", {
        sourceProtocol: "posthog",
        sdkName: "   ",
      });
      // Non-boolean / false sender_inferred values -> NOT counted as sender_inferred.
      await insertEvent("app", "2026-11-29 12:00:00", "corrected", {
        sourceProtocol: "posthog",
        sdkName: "posthog-react-native",
        context: { hapsu: { sender_inferred: false } },
      });
      await insertEvent("app", "2026-11-29 12:00:00", "corrected", {
        sourceProtocol: "posthog",
        sdkName: "posthog-react-native",
        context: { hapsu: { sender_inferred: "true" } },
      });

      // Unlisted SDK + inferred mobile client BEFORE 7d cutoff -> retained only (both counts +1).
      await insertEvent("app", "2026-11-22 23:59:59", "corrected", {
        sourceProtocol: "segment",
        sdkName: "analytics-flutter",
        context: { hapsu: { sender_inferred: true } },
      });
      // Unlisted SDK + inferred mobile client AT 7d cutoff -> retained + 7d (both counts +1).
      await insertEvent("app", "2026-11-23 00:00:00", "corrected", {
        sourceProtocol: "posthog",
        sdkName: "custom-posthog-ios",
        context: { hapsu: { sender_inferred: true } },
      });
      // Absent sdk_name + inferred mobile client INSIDE 7d -> sender_inferred only (+1), NOT unknown_sdk.
      await insertEvent("app", "2026-11-29 12:05:00", "corrected", {
        sourceProtocol: "posthog",
        sdkName: null,
        context: { hapsu: { sender_inferred: true } },
      });
      // Unlisted SDK WITHOUT mobile proof (wrong protocol mismatch: posthog-python on segment) INSIDE 7d -> unknown_sdk only (+1).
      await insertEvent("app", "2026-11-29 12:10:00", "corrected", {
        sourceProtocol: "segment",
        sdkName: "posthog-python",
      });
      // Different project -> excluded.
      await insertEvent("other", "2026-11-29 12:10:00", "corrected", {
        sourceProtocol: "segment",
        sdkName: "custom-other",
        context: { hapsu: { sender_inferred: true } },
      });

      const res = expectSuccess(
        await registry.call("get_status", { project_id: "app" }, context(sqliteEngine())),
      );
      expect(res.data).toMatchObject({
        reset_past: { retained_rows: 0, recent_7d_rows: 0 },
        sender_inferred: {
          retained_rows: 3,
          recent_7d_rows: 2,
          recent_window_days: 7,
          recent_since: "2026-11-23T00:00:00.000Z",
        },
        unknown_sdk: {
          retained_rows: 3,
          recent_7d_rows: 2,
          recent_window_days: 7,
          recent_since: "2026-11-23T00:00:00.000Z",
        },
      });
      expect(res.warnings.map((w) => w.code)).toEqual([
        "sender_inferred_events_present",
        "unknown_sdk_events_present",
      ]);
      expect(res.warnings[0]?.message).toContain(
        "3 retained event row(s) (2 in the 7 UTC calendar days including today, since 2026-11-23T00:00:00.000Z)",
      );
      expect(res.warnings[1]?.message).toContain(
        "3 retained event row(s) (2 in the 7 UTC calendar days including today, since 2026-11-23T00:00:00.000Z)",
      );
    });

    it("returns integer zero counts and no warning when events table has no reset_past, sender_inferred, or unknown_sdk rows", async () => {
      await insertEvent("app", "2026-11-29 12:00:00", "corrected");
      const res = expectSuccess(
        await registry.call("get_status", { project_id: "app" }, context(sqliteEngine())),
      );
      expect(res.data).toMatchObject({
        reset_past: {
          retained_rows: 0,
          recent_7d_rows: 0,
          recent_window_days: 7,
          recent_since: "2026-11-23T00:00:00.000Z",
        },
        sender_inferred: {
          retained_rows: 0,
          recent_7d_rows: 0,
          recent_window_days: 7,
          recent_since: "2026-11-23T00:00:00.000Z",
        },
        unknown_sdk: {
          retained_rows: 0,
          recent_7d_rows: 0,
          recent_window_days: 7,
          recent_since: "2026-11-23T00:00:00.000Z",
        },
      });
      expect(res.warnings).toEqual([]);
    });

    it("counts a single pre-cutoff reset_past row in retained_rows (1) but not recent_7d_rows (0)", async () => {
      await insertEvent("app", "2026-11-22 23:59:59", "reset_past");
      const res = expectSuccess(
        await registry.call("get_status", { project_id: "app" }, context(sqliteEngine())),
      );
      expect(res.data).toMatchObject({
        reset_past: {
          retained_rows: 1,
          recent_7d_rows: 0,
          recent_window_days: 7,
          recent_since: "2026-11-23T00:00:00.000Z",
        },
      });
      expect(res.warnings).toHaveLength(1);
    });
  });

  it("parses engine timestamps as UTC", () => {
    expect(parseEngineTimestamp("2026-11-29 12:00:00")?.toISOString()).toBe(
      "2026-11-29T12:00:00.000Z",
    );
    expect(parseEngineTimestamp("2026-11-29T12:00:00.123456")?.toISOString()).toBe(
      "2026-11-29T12:00:00.123Z",
    );
    expect(parseEngineTimestamp("2026-11-29T12:00:00+09:00")?.toISOString()).toBe(
      "2026-11-29T03:00:00.000Z",
    );
    expect(parseEngineTimestamp(1_764_417_600_000_000)?.toISOString()).toBe(
      "2025-11-29T12:00:00.000Z",
    );
    expect(parseEngineTimestamp("nope")).toBeNull();
    expect(parseEngineTimestamp(null)).toBeNull();
  });
});

describe("resolve_identity", () => {
  const COLUMNS = ["project_id", "person_id", "distinct_id", "role", "linked_at"];

  it("returns the linked ID set and a guarded timeline query", async () => {
    const engine = fakeEngine({
      query: rowsResult(COLUMNS, [
        ["app", "user-42", "user-42", "account", null],
        ["app", "user-42", "anon-1", "anonymous", "2026-11-01T00:00:00"],
        ["app", "user-42", "anon-2", "anonymous", "2026-11-02T00:00:00"],
      ]),
    });
    const res = expectSuccess(
      await registry.call("resolve_identity", { id: "anon-1" }, context(engine)),
    );
    expect(res.data).toMatchObject({
      input_id: "anon-1",
      person_ids: ["user-42"],
      distinct_ids: ["user-42", "anon-1", "anon-2"],
    });
    const timeline = res.data?.timeline_sql as string;
    expect(timeline).toContain("AND project_id = 'app'");
    expect(timeline).toContain("AND distinct_id IN ('user-42', 'anon-1', 'anon-2')");
    expect(timeline).toContain("AND distinct_id_kind IN ('user', 'anonymous', 'unknown')");
    const guard = guardSql(timeline);
    expect(guard.errors).toEqual([]);
    expect(guard.warnings).toEqual([]);
  });

  it("returns the ID alone when nothing links it", async () => {
    const engine = fakeEngine({ query: rowsResult(COLUMNS, []) });
    const res = expectSuccess(
      await registry.call("resolve_identity", { id: "lonely" }, context(engine)),
    );
    expect(res.data).toMatchObject({ distinct_ids: ["lonely"], person_ids: [] });
    expect(res.notes?.[0]).toContain("Use it directly as distinct_id");
    expect(res.data?.timeline_sql).toContain("IN ('lonely')");
  });

  it("warns when the ID is linked in several projects", async () => {
    const engine = fakeEngine({
      query: rowsResult(COLUMNS, [
        ["a", "u", "u", "account", null],
        ["b", "u", "u", "account", null],
      ]),
    });
    const res = expectSuccess(
      await registry.call("resolve_identity", { id: "u" }, context(engine)),
    );
    expect(res.notes?.join(" ")).toContain("2 projects");
    expect(res.data?.timeline_sql).toBeUndefined();
    expect(res.data?.person_ids).toBeUndefined();
    expect(res.data?.distinct_ids).toBeUndefined();
    expect(res.data?.projects).toEqual([
      { project_id: "a", person_ids: ["u"], distinct_ids: ["u"] },
      { project_id: "b", person_ids: ["u"], distinct_ids: ["u"] },
    ]);
  });

  it("omits timeline_sql when an ID cannot be written as a literal", async () => {
    const engine = fakeEngine({
      query: rowsResult(COLUMNS, [["app", "u", "bad\\id", "anonymous", null]]),
    });
    const res = expectSuccess(
      await registry.call("resolve_identity", { id: "u" }, context(engine)),
    );
    expect(res.data?.timeline_sql).toBeUndefined();
  });

  it("truncates at the linked-ID cap", async () => {
    const rows = Array.from({ length: MAX_LINKED_IDS + 1 }, (_, i) => [
      "app",
      "u",
      `a${i}`,
      "anonymous",
      null,
    ]);
    const engine = fakeEngine({ query: rowsResult(COLUMNS, rows) });
    const res = expectSuccess(
      await registry.call("resolve_identity", { id: "u" }, context(engine)),
    );
    expect(res.row_count).toBe(MAX_LINKED_IDS);
    expect(res.truncated).toBe(true);
    expect(res.notes?.join(" ")).toContain("batches");
  });
});
