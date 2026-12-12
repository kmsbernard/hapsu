/**
 * The `shared` distinct_id_kind in the MCP tools: every per-person selection keeps person kinds
 * only (user, anonymous, unknown) and leaves out shared IDs stored before the kind existed;
 * edges with a shared ID take no part in identity merging; tools that drop shared rows from a
 * count of people say how many events they left out; get_user_timeline refuses a shared ID.
 */
import { describe, expect, it } from "vitest";
import { guardSql } from "../../src/sql/guard.ts";
import {
  edgeHasNoSharedIdSql,
  firstEdgeCte,
  PERSON_KINDS,
  personRowsSql,
  sharedExcludedNote,
  sharedRowsSql,
} from "../../src/tools/common.ts";
import { funnelSharedSql, funnelSql } from "../../src/tools/funnel.ts";
import { schemaGuide } from "../../src/tools/get-schema.ts";
import { userTimelineEventsSql } from "../../src/tools/get-user-timeline.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { metricTimeseriesSql, sharedEventsSql } from "../../src/tools/metric-timeseries.ts";
import { resolveIdentitySql, timelineSql } from "../../src/tools/resolve-identity.ts";
import { context, expectFailure, expectSuccess, fakeEngine, rowsResult } from "./helpers.ts";

const registry = createToolRegistry();
const PERSON = "distinct_id_kind IN ('user', 'anonymous', 'unknown')";
const NOT_SHARED_ID = "distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')";

describe("person-row rule (#252)", () => {
  it("the person kinds are user, anonymous and unknown", () => {
    expect(PERSON_KINDS).toEqual(["user", "anonymous", "unknown"]);
  });

  it("personRowsSql keeps person kinds and drops shared IDs stored before the kind existed", () => {
    expect(personRowsSql()).toBe(`${PERSON}\n  AND ${NOT_SHARED_ID}`);
    expect(personRowsSql("e.", "    ")).toBe(`e.${PERSON}\n    AND e.${NOT_SHARED_ID}`);
  });

  it("sharedRowsSql is the complement among non-group rows", () => {
    expect(sharedRowsSql("e.")).toBe(
      "(e.distinct_id_kind = 'shared' OR e.distinct_id IN ('$posthog_cookieless', '$mp_exempt'))",
    );
  });

  it("edges with a shared ID on either side are skipped", () => {
    expect(edgeHasNoSharedIdSql("e.")).toBe(
      "e.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')\n  AND e.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')",
    );
    const cte = firstEdgeCte("hapsu", "app");
    expect(cte).toContain("WHERE e.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')");
    expect(cte).toContain("AND e.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')");
    expect(cte).toContain("AND e.project_id = 'app'");
  });

  it("the excluded-events note says how many and why", () => {
    expect(sharedExcludedNote(12)).toMatch(/^Excluded 12 event\(s\) whose distinct_id is shared/);
    expect(sharedExcludedNote(12)).toContain(
      "unique users, funnels and identity are not available",
    );
  });
});

describe("executable SQL uses the person-row rule (#252)", () => {
  const ctx = context(fakeEngine());
  const start = new Date("2026-11-01T00:00:00Z");
  const base = { interval: "day", days: 30, include_sandbox: false } as const;

  it("metric_timeseries active_users, raw and merged", () => {
    const raw = metricTimeseriesSql(
      ctx,
      { ...base, metric: "active_users", merge_identity: false },
      start,
      100,
    );
    expect(raw).toContain(`AND ${PERSON}\n  AND ${NOT_SHARED_ID}`);
    expect(raw).not.toContain("<> 'group'");
    const merged = metricTimeseriesSql(
      ctx,
      { ...base, metric: "active_users", merge_identity: true },
      start,
      100,
    );
    expect(merged).toContain(`AND e.${PERSON}\n  AND e.${NOT_SHARED_ID}`);
    expect(merged).toContain("WHERE e.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')");
    expect(guardSql(raw).ok).toBe(true);
    expect(guardSql(merged).ok).toBe(true);
  });

  it("metric_timeseries events is not a count of people and keeps shared rows", () => {
    const sql = metricTimeseriesSql(
      ctx,
      { ...base, metric: "events", merge_identity: false },
      start,
      100,
    );
    expect(sql).not.toContain("distinct_id_kind");
  });

  it("the shared-events count uses the same range and event filters over shared rows only", () => {
    const sql = sharedEventsSql(
      ctx,
      { ...base, metric: "active_users", merge_identity: true, event_name: "Signed Up" },
      start,
    );
    // At-least-once delivery: one count per (project_id, event_id), not per row (review N8).
    expect(sql).toMatch(
      /SELECT COUNT\(\*\) AS shared_events\nFROM \(\n  SELECT DISTINCT project_id, event_id\n/,
    );
    expect(sql).toContain(sharedRowsSql());
    expect(sql).toContain("event_name = 'Signed Up'");
    expect(sql).toContain("event_kind IN ('track', 'screen', 'page')");
    expect(guardSql(sql).ok).toBe(true);
  });

  it("funnel scans and its shared count", () => {
    const input = {
      steps: [{ event_name: "A" }, { event_name: "B" }],
      days: 30,
      merge_identity: true,
    };
    const sql = funnelSql(ctx, input);
    expect(
      sql.match(/AND e\.distinct_id_kind IN \('user', 'anonymous', 'unknown'\)/g),
    ).toHaveLength(2);
    expect(
      sql.match(/AND e\.distinct_id NOT IN \('\$posthog_cookieless', '\$mp_exempt'\)/g),
    ).toHaveLength(2);
    const shared = funnelSharedSql(ctx, input);
    expect(shared).toMatch(
      /SELECT COUNT\(\*\) AS shared_events\nFROM \(\n  SELECT DISTINCT e\.project_id, e\.event_id\n/,
    );
    expect(shared).toContain(sharedRowsSql("e."));
    expect(shared).toContain("e.event_name = 'A'");
    expect(guardSql(shared).ok).toBe(true);
  });

  it("resolve_identity and both timelines", () => {
    expect(resolveIdentitySql(ctx, { id: "u" })).toContain(
      "WHERE e.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')",
    );
    expect(timelineSql(ctx, ["u"])).toContain(`AND ${PERSON}\n  AND ${NOT_SHARED_ID}`);
    const events = userTimelineEventsSql(ctx, {
      distinctIds: ["u"],
      project: undefined,
      days: 7,
      fetchLimit: 10,
      cursor: undefined,
      eventNames: undefined,
    } as Parameters<typeof userTimelineEventsSql>[1]);
    expect(events).toContain(`AND ${PERSON}\n  AND ${NOT_SHARED_ID}`);
  });

  it("every get_schema recipe that names distinct_id_kind keeps person kinds, never <> 'group'", () => {
    const sqls = schemaGuide("hapsu").flatMap((t) => t.sql ?? []);
    const withKind = sqls.filter((s) => s.includes("distinct_id_kind"));
    expect(withKind.length).toBeGreaterThan(15);
    for (const s of withKind) {
      expect(s).not.toContain("distinct_id_kind <> 'group'");
      expect(s).toContain("distinct_id_kind IN ('user', 'anonymous', 'unknown')");
      expect(s).toContain(NOT_SHARED_ID);
    }
    const merges = sqls.filter((s) => s.includes("first_edge AS ("));
    expect(merges.length).toBeGreaterThan(0);
    for (const s of merges)
      expect(s).toContain("from_id NOT IN ('$posthog_cookieless', '$mp_exempt')");
  });

  it("get_schema defines the shared kind and the rule for older rows", () => {
    const text = schemaGuide("hapsu")
      .map((t) => t.text)
      .join("\n");
    expect(text).toContain("a value many visitors share ('shared'");
    expect(text).toContain("which keep $posthog_cookieless under 'anonymous'");
    expect(text).toContain("'not available for these events'");
  });
});

describe("tools report the shared events they leave out (#252)", () => {
  const shared = (n: number) => (sql: string) =>
    sql.includes("AS shared_events")
      ? rowsResult(["shared_events"], [[n]])
      : rowsResult(["bucket", "value"], [["2026-11-29", 3]]);

  it("metric_timeseries active_users: note and data.shared_events_excluded", async () => {
    const engine = fakeEngine({ query: shared(41) });
    const res = expectSuccess(
      await registry.call(
        "metric_timeseries",
        { metric: "active_users", interval: "day", days: 1 },
        context(engine),
      ),
    );
    expect(engine.queried.filter((q) => q.includes("AS shared_events"))).toHaveLength(1);
    expect(res.data?.shared_events_excluded).toBe(41);
    expect(res.notes).toContain(sharedExcludedNote(41));
  });

  it("metric_timeseries active_users with no shared events adds no note", async () => {
    const res = expectSuccess(
      await registry.call(
        "metric_timeseries",
        { metric: "active_users", interval: "day", days: 1 },
        context(fakeEngine({ query: shared(0) })),
      ),
    );
    expect(res.data?.shared_events_excluded).toBe(0);
    expect(res.notes?.some((n) => n.startsWith("Excluded"))).toBe(false);
  });

  it("metric_timeseries events runs no shared count", async () => {
    const engine = fakeEngine({ query: shared(5) });
    const res = expectSuccess(
      await registry.call(
        "metric_timeseries",
        { metric: "events", interval: "day", days: 1 },
        context(engine),
      ),
    );
    expect(engine.queried.some((q) => q.includes("AS shared_events"))).toBe(false);
    expect(res.data).not.toHaveProperty("shared_events_excluded");
  });

  it("a failed shared count is a warning, not a failure", async () => {
    const engine = fakeEngine({
      query: (sql) =>
        sql.includes("AS shared_events")
          ? { ok: false, error: { kind: "engine", status: 500, message: "boom" } as never }
          : rowsResult(["bucket", "value"], [["2026-11-29", 3]]),
    });
    const res = expectSuccess(
      await registry.call(
        "metric_timeseries",
        { metric: "active_users", interval: "day", days: 1 },
        context(engine),
      ),
    );
    expect(res.data?.shared_events_excluded).toBeNull();
    expect(res.warnings?.map((w) => w.code)).toContain("shared_events_count_failed");
  });

  it("funnel: note and data.shared_events_excluded", async () => {
    const engine = fakeEngine({
      query: (sql) =>
        sql.includes("AS shared_events")
          ? rowsResult(["shared_events"], [[7]])
          : rowsResult(["step1", "step2"], [[10, 4]]),
    });
    const res = expectSuccess(
      await registry.call(
        "funnel",
        { steps: [{ event_name: "A" }, { event_name: "B" }] },
        context(engine),
      ),
    );
    expect(res.data?.shared_events_excluded).toBe(7);
    expect(res.notes?.[0]).toBe(sharedExcludedNote(7));
  });
});

describe("a shared ID is not a person (#252)", () => {
  it.each(["$posthog_cookieless", "$mp_exempt"])(
    "get_user_timeline refuses %s with code shared_id and runs no query",
    async (id) => {
      const engine = fakeEngine();
      const res = expectFailure(await registry.call("get_user_timeline", { id }, context(engine)));
      expect(res.error.code).toBe("invalid_input");
      expect(res.error.issues?.map((i) => i.code)).toEqual(["shared_id"]);
      expect(res.error.message).toContain("shared by many visitors");
      expect(engine.queried).toEqual([]);
    },
  );

  it("resolve_identity says a shared ID links to no one and omits timeline_sql", async () => {
    const res = expectSuccess(
      await registry.call(
        "resolve_identity",
        { id: "$posthog_cookieless" },
        context(fakeEngine({ query: rowsResult(["project_id", "person_id", "distinct_id"], []) })),
      ),
    );
    expect(res.data).not.toHaveProperty("timeline_sql");
    expect(res.notes?.[0]).toContain("shared by many visitors");
  });

  it("an ordinary ID still gets a timeline", async () => {
    const res = expectSuccess(
      await registry.call(
        "resolve_identity",
        { id: "user-42" },
        context(fakeEngine({ query: rowsResult(["project_id", "person_id", "distinct_id"], []) })),
      ),
    );
    expect(res.data).toHaveProperty("timeline_sql");
  });
});
