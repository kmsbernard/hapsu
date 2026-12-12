import { describe, expect, it } from "vitest";
import { guardSql } from "../../src/sql/guard.ts";
import {
  formatCompositeCursor,
  parseCursor,
  userTimelineEventsSql,
} from "../../src/tools/get-user-timeline.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { MAX_UI_META_BYTES, utf8ByteLength } from "../../src/tools/ui-meta.ts";
import { context, expectFailure, expectSuccess, fakeEngine, rowsResult } from "./helpers.ts";

const registry = createToolRegistry();

const ID_COLS = ["project_id", "person_id", "distinct_id", "role", "linked_at"] as const;
const EV_COLS = [
  "project_id",
  "event_id",
  "occurred_at",
  "event_kind",
  "event_name",
  "view_name",
  "page_path",
  "platform",
  "os_name",
  "app_version",
  "distinct_id",
  "session_id",
  "properties",
  "context",
] as const;

describe("get_user_timeline", () => {
  it("generates guard-compliant DESC SQL with composite (occurred_at, event_id) cursor", () => {
    const ctx = context(fakeEngine());
    const parsed = parseCursor("2026-12-01T12:34:56.789Z|ev-42");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const sql = userTimelineEventsSql(ctx, {
      distinctIds: ["u1", "anon-1"],
      project: "app-prod",
      days: 7,
      cursor: parsed.cursor,
      eventNames: ["Purchase", "Signup"],
      fetchLimit: 225,
    });
    expect(sql).toContain("ORDER BY occurred_at DESC, event_id DESC");
    expect(sql).toContain(
      "(occurred_at < TIMESTAMP '2026-12-01 12:34:56.789000' OR (occurred_at = TIMESTAMP '2026-12-01 12:34:56.789000' AND event_id < 'ev-42'))",
    );
    expect(sql).toContain("AND distinct_id_kind IN ('user', 'anonymous', 'unknown')");
    expect(sql).toContain("event_name IN ('Purchase', 'Signup')");
    expect(guardSql(sql).ok).toBe(true);
  });

  it("rejects zone-less and loose date cursors cleanly", () => {
    for (const bad of [
      "2026-12-04 12:00:00",
      "2026",
      "Dec 5 2026",
      "not-a-date",
      "2026-12-01T00:00:00Z|bad\\id",
    ]) {
      const parsed = parseCursor(bad);
      expect(parsed.ok, bad).toBe(false);
    }
    expect(formatCompositeCursor("2026-12-04 12:00:00", "ev-1")).toBe(
      "2026-12-04T12:00:00.000000Z|ev-1",
    );
  });

  it.each([
    ["2026-12-10T12:00:00Z", "2026-12-10 12:00:00.000000"],
    ["2026-12-10T12:00:00.5Z", "2026-12-10 12:00:00.500000"],
    ["2026-12-10T12:00:00.123Z", "2026-12-10 12:00:00.123000"],
    ["2026-12-10T12:00:00.1237Z", "2026-12-10 12:00:00.123700"],
    ["2026-12-10T12:00:00.123789Z", "2026-12-10 12:00:00.123789"],
    ["2026-12-10T12:00:00.000009Z", "2026-12-10 12:00:00.000009"],
    ["2026-12-10T21:00:00.123789+09:00", "2026-12-10 12:00:00.123789"],
  ])("keeps the full precision of cursor %s in SQL", (before, literal) => {
    const parsed = parseCursor(before);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const sql = userTimelineEventsSql(context(fakeEngine()), {
      distinctIds: ["u1"],
      project: undefined,
      days: 7,
      cursor: parsed.cursor,
      eventNames: undefined,
      fetchLimit: 26,
    });
    expect(sql).toContain(`occurred_at < TIMESTAMP '${literal}'`);
    expect(guardSql(sql).ok).toBe(true);
  });

  it.each([
    ["2026-12-10 12:00:00.123789", "2026-12-10T12:00:00.123789Z|e"],
    ["2026-12-10T12:00:00.123789Z", "2026-12-10T12:00:00.123789Z|e"],
    ["2026-12-10T12:00:00.123456789Z", "2026-12-10T12:00:00.123456Z|e"],
    [Date.UTC(2026, 11, 10, 12) * 1000 + 123_789, "2026-12-10T12:00:00.123789Z|e"],
    [Date.UTC(2026, 11, 10, 12) + 123, "2026-12-10T12:00:00.123000Z|e"],
  ])("formats engine timestamp %s as a microsecond cursor", (occurredAt, cursor) => {
    expect(formatCompositeCursor(occurredAt, "e")).toBe(cursor);
  });

  it("pages through events in the same millisecond without dropping any", async () => {
    // Newest first. ev-2 and ev-0 share a microsecond; ev-9 is older but has the largest ID.
    const stored = [
      ["ev-2", "2026-12-04 10:00:00.123789"],
      ["ev-0", "2026-12-04 10:00:00.123789"],
      ["ev-9", "2026-12-04 10:00:00.123456"],
      ["ev-1", "2026-12-04 10:00:00.123000"],
    ] as const;
    const toRow = ([id, at]: readonly [string, string]) =>
      EV_COLS.map((c) =>
        c === "project_id"
          ? "app"
          : c === "event_id"
            ? id
            : c === "occurred_at"
              ? at
              : c === "distinct_id"
                ? "u1"
                : null,
      );
    const engine = fakeEngine({
      query: (sql) => {
        if (sql.includes("identity_edges")) return rowsResult(ID_COLS, []);
        // Applies the generated cursor predicate; both sides have six fractional digits.
        const m =
          /occurred_at < TIMESTAMP '([^']+)' OR \(occurred_at = TIMESTAMP '([^']+)' AND event_id < '([^']+)'/.exec(
            sql,
          );
        const after = stored.filter(
          ([id, at]) => !m || at < String(m[1]) || (at === m[2] && id < String(m[3])),
        );
        return rowsResult(EV_COLS, after.map(toRow));
      },
    });

    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < stored.length; page++) {
      const res = expectSuccess(
        await registry.call(
          "get_user_timeline",
          { id: "u1", limit: 1, ...(before ? { before } : {}) },
          context(engine),
          { includeUiMeta: true },
        ),
      );
      const ui = res.ui_meta as { events: { event_id: string }[] };
      seen.push(...ui.events.map((e) => e.event_id));
      before = (res.data as { next_before: string | null }).next_before ?? undefined;
      if (!before) break;
    }
    expect(seen).toEqual(["ev-2", "ev-0", "ev-9", "ev-1"]);
    expect(before).toBeUndefined();
  });

  it("runs two steps, deduplicates retries, emits composite next_before, and echoes event_names/limit in ui_meta", async () => {
    const engine = fakeEngine({
      query: (sql) => {
        if (sql.includes("identity_edges")) {
          return rowsResult(ID_COLS, [
            ["app", "user-1", "user-1", "account", null],
            ["app", "user-1", "anon-9", "anonymous", "2026-11-28 00:00:00"],
          ]);
        }
        return rowsResult(EV_COLS, [
          [
            "app",
            "ev-3",
            "2026-12-04 10:05:00",
            "track",
            "Purchase",
            null,
            null,
            "ios",
            "ios",
            "2.1.0",
            "user-1",
            "sess-1",
            '{"amount":19,"secret_prop":"only-in-ui"}',
            '{"device":{"model":"iPhone"}}',
          ],
          // Retry duplicate of ev-3
          [
            "app",
            "ev-3",
            "2026-12-04 10:05:01",
            "track",
            "Purchase",
            null,
            null,
            "ios",
            "ios",
            "2.1.0",
            "user-1",
            "sess-1",
            '{"amount":19,"secret_prop":"only-in-ui"}',
            "{}",
          ],
          // Same millisecond tie as ev-1 (boundary row when limit=2)
          [
            "app",
            "ev-2",
            "2026-12-04 10:00:00.500",
            "track",
            "Purchase",
            null,
            null,
            "ios",
            "ios",
            "2.1.0",
            "anon-9",
            "sess-1",
            "{}",
            "{}",
          ],
          [
            "app",
            "ev-1",
            "2026-12-04 10:00:00.500",
            "track",
            "Purchase",
            null,
            null,
            "ios",
            "ios",
            "2.1.0",
            "anon-9",
            "sess-1",
            "{}",
            "{}",
          ],
        ]);
      },
    });

    const res = expectSuccess(
      await registry.call(
        "get_user_timeline",
        { id: "anon-9", days: 7, limit: 2, event_names: ["Purchase"] },
        context(engine),
        { includeUiMeta: true },
      ),
    );

    expect(engine.queried).toHaveLength(2);
    expect(res.format).toBe("tsv");
    expect(res.row_count).toBe(2);
    expect(res.truncated).toBe(true);
    expect(res.columns).not.toContain("properties");
    expect(res.tsv).not.toContain("only-in-ui");
    expect(res.prior_queries).toHaveLength(1);
    expect(res.data).toMatchObject({
      input_id: "anon-9",
      project_id: "app",
      person_ids: ["user-1"],
      distinct_ids: ["user-1", "anon-9"],
      duplicates_removed: 1,
      next_before: "2026-12-04T10:00:00.500000Z|ev-2",
    });
    expect(res.ui_meta).toMatchObject({
      v: 1,
      view: "timeline",
      limit: 2,
      event_names: ["Purchase"],
      next_before: "2026-12-04T10:00:00.500000Z|ev-2",
      more_rows: true,
      duplicates_removed: 1,
      total_events: 2,
    });
    expect(JSON.stringify(res.ui_meta)).toContain("only-in-ui");
  });

  it("anchors ui_meta.next_before to the truncated UI slice when events exceed 512 KB", async () => {
    // 40 events × 20 KB properties ≈ 800 KB > 512 KB cap
    const bigProps = JSON.stringify({ pad: "x".repeat(20_000) });
    const rows = Array.from({ length: 40 }, (_, i) => [
      "app",
      `ev-${String(40 - i).padStart(3, "0")}`,
      `2026-12-04 10:${String(59 - i).padStart(2, "0")}:00`,
      "track",
      "Heavy",
      null,
      null,
      "ios",
      null,
      null,
      "u1",
      null,
      bigProps,
      "{}",
    ]);
    const engine = fakeEngine({
      query: (sql) =>
        sql.includes("identity_edges") ? rowsResult(ID_COLS, []) : rowsResult(EV_COLS, rows),
    });

    const res = expectSuccess(
      await registry.call("get_user_timeline", { id: "u1", limit: 40 }, context(engine), {
        includeUiMeta: true,
      }),
    );
    const uiMeta = res.ui_meta as {
      ui_truncated: boolean;
      more_rows: boolean;
      next_before: string | null;
      events: { event_id: string; occurred_at: string }[];
    };
    expect(uiMeta.ui_truncated).toBe(true);
    expect(uiMeta.more_rows).toBe(true);
    expect(uiMeta.events.length).toBeGreaterThan(10);
    expect(uiMeta.events.length).toBeLessThan(40);
    expect(utf8ByteLength(JSON.stringify(uiMeta))).toBeLessThanOrEqual(MAX_UI_META_BYTES);

    const lastUiEvent = uiMeta.events[uiMeta.events.length - 1];
    expect(uiMeta.next_before).toBe(
      formatCompositeCursor(lastUiEvent?.occurred_at, lastUiEvent?.event_id),
    );
  });

  it("includes properties and context in TSV when include_properties is true", async () => {
    const engine = fakeEngine({
      query: (sql) =>
        sql.includes("identity_edges")
          ? rowsResult(ID_COLS, [])
          : rowsResult(EV_COLS, [
              [
                "app",
                "ev-1",
                "2026-12-04 10:00:00",
                "track",
                "Click",
                null,
                null,
                "web",
                null,
                null,
                "u1",
                null,
                '{"button":"buy"}',
                '{"page":{"path":"/buy"}}',
              ],
            ]),
    });

    const res = expectSuccess(
      await registry.call(
        "get_user_timeline",
        { id: "u1", include_properties: true },
        context(engine),
      ),
    );
    expect(res.columns).toContain("properties");
    expect(res.columns).toContain("context");
    expect(res.tsv).toContain('{"button":"buy"}');
  });

  it("stops before Step 2 when linked IDs span multiple projects without project_id", async () => {
    const engine = fakeEngine({
      query: () =>
        rowsResult(ID_COLS, [
          ["proj-a", "u1", "u1", "account", null],
          ["proj-b", "u1", "u1", "account", null],
        ]),
    });
    const res = expectFailure(
      await registry.call("get_user_timeline", { id: "u1" }, context(engine)),
    );
    expect(res.error.code).toBe("invalid_input");
    expect(res.error.details).toEqual({ projects: ["proj-a", "proj-b"] });
    expect(engine.queried).toHaveLength(1);
  });

  it("refuses unlinked IDs matching events across multiple projects without project_id", async () => {
    const engine = fakeEngine({
      query: (sql) =>
        sql.includes("identity_edges")
          ? rowsResult(ID_COLS, [])
          : rowsResult(EV_COLS, [
              [
                "proj-a",
                "e1",
                "2026-12-04 10:00:00",
                "track",
                "Open",
                null,
                null,
                "ios",
                null,
                null,
                "shared",
                null,
                "{}",
                "{}",
              ],
              [
                "proj-b",
                "e2",
                "2026-12-04 09:00:00",
                "track",
                "Open",
                null,
                null,
                "ios",
                null,
                null,
                "shared",
                null,
                "{}",
                "{}",
              ],
            ]),
    });
    const res = expectFailure(
      await registry.call("get_user_timeline", { id: "shared" }, context(engine)),
    );
    expect(res.error.code).toBe("invalid_input");
    expect(res.error.details).toEqual({ projects: ["proj-a", "proj-b"] });
  });

  it("refuses unsafe project_id returned from identity_edges instead of throwing internal", async () => {
    const engine = fakeEngine({
      query: () => rowsResult(ID_COLS, [["bad\\proj", "u1", "u1", "account", null]]),
    });
    const res = expectFailure(
      await registry.call("get_user_timeline", { id: "u1" }, context(engine)),
    );
    expect(res.error.code).toBe("invalid_input");
    expect(engine.queried).toHaveLength(1);
  });

  it("rejects an invalid before cursor before touching the engine", async () => {
    const engine = fakeEngine();
    const res = expectFailure(
      await registry.call(
        "get_user_timeline",
        { id: "u1", before: "2026-12-04 12:00:00" },
        context(engine),
      ),
    );
    expect(res.error.code).toBe("invalid_input");
    expect(engine.queried).toEqual([]);
  });

  it("skips unsafe linked IDs with a warning", async () => {
    const engine = fakeEngine({
      query: (sql) =>
        sql.includes("identity_edges")
          ? rowsResult(ID_COLS, [
              ["app", "u1", "u1", "account", null],
              ["app", "u1", "bad\\id", "anonymous", "2026-12-01 00:00:00"],
            ])
          : rowsResult(EV_COLS, []),
    });
    const res = expectSuccess(
      await registry.call("get_user_timeline", { id: "u1" }, context(engine)),
    );
    expect(res.warnings.some((w) => w.code === "skipped_unsafe_ids")).toBe(true);
    expect(engine.queried[1]).not.toContain("bad\\id");
  });
});
