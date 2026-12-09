import { describe, expect, it } from "vitest";
import { guardSql } from "../../src/sql/guard.ts";
import { parseEngineTimestamp } from "../../src/tools/get-status.ts";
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
  ];

  it("adds ingest lag, zero reset_past counts without warnings, and the retention window", async () => {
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
        ],
        ["identity_edges", 0, null, null, null, null, null],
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
      },
      retention: { ttl_days: 365, cutoff: "2025-11-29 12:34:00 UTC" },
      expected_visibility_seconds: 120,
    });
    expect(res.warnings).toEqual([]);
    expect(res.rows).toHaveLength(2);
  });

  it("surfaces non-zero reset_past counts in data and warnings", async () => {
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
        ],
        [
          "identity_edges",
          10,
          "2026-01-01T00:00:00",
          "2026-11-29T12:30:00",
          "2026-11-29T12:30:00",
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
      },
    });
    expect(res.warnings).toEqual([
      {
        code: "reset_past_events_present",
        message: expect.stringContaining("42 retained event row(s) (12 in the last 7 UTC days)"),
      },
    ]);
    expect(res.warnings[0]?.message).toContain("hapsu import posthog");
    expect(res.warnings[0]?.message).toContain("Segment has no historical importer in v0");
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
