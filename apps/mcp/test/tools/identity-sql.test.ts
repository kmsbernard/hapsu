// spec: 6.7.requirements
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { QueryEngine } from "../../src/sql/engine.ts";
import { guardSql } from "../../src/sql/guard.ts";
import { firstEdgeCte } from "../../src/tools/common.ts";
import { funnelSql } from "../../src/tools/funnel.ts";
import { schemaGuide } from "../../src/tools/get-schema.ts";
import { userTimelineEventsSql } from "../../src/tools/get-user-timeline.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { listEventsSql } from "../../src/tools/list-events.ts";
import { metricTimeseriesSql, startOfUtcBucket } from "../../src/tools/metric-timeseries.ts";
import { resolveIdentitySql } from "../../src/tools/resolve-identity.ts";
import { context, expectSuccess, fakeEngine, NOW, rowsResult } from "./helpers.ts";

// Local SQLite executes the actual window/join SQL. Only dialect-specific timestamps,
// JSON getters and approximate aggregates are translated; identity logic is unchanged.
const db = (env as unknown as { SQL_REGRESSION_DB: D1Database }).SQL_REGRESSION_DB;
function sqlite(sql: string): string {
  expect(guardSql(sql).errors).toEqual([]);
  return sql
    .replaceAll("hapsu.", "")
    .replace(
      /now\(\) - INTERVAL '([0-9]+) days'( - INTERVAL '5 minutes')?/g,
      "'2026-10-01 00:00:00'",
    )
    .replace(/TIMESTAMP ('[^']*')/g, "$1")
    .replaceAll("approx_distinct(", "COUNT(DISTINCT ")
    .replace(/date_trunc\('day', ([^)]+)\)/g, "substr($1, 1, 10)")
    .replaceAll(
      "json_get_str(e.properties, 'category')",
      "json_extract(e.properties, '$.category')",
    )
    .replaceAll(
      "json_get_str(context, 'device', 'model')",
      "json_extract(context, '$.device.model')",
    );
}

async function query(sql: string) {
  return (await db.prepare(sqlite(sql)).all()).results;
}

const engine: QueryEngine = {
  ...fakeEngine(),
  async query(sql) {
    const result = await query(sql);
    const columns = result[0] ? Object.keys(result[0]) : [];
    return rowsResult(
      columns,
      result.map((r) => columns.map((c) => r[c])),
    );
  },
};
const ctx = context(engine);
const registry = createToolRegistry();
const resolve = async (id: string, project_id?: string) =>
  expectSuccess(
    await registry.call("resolve_identity", { id, ...(project_id ? { project_id } : {}) }, ctx),
  );
const example = (topic: string) =>
  schemaGuide("hapsu").find((g) => g.topic === topic)?.sql?.[0] ?? "";

beforeEach(async () => {
  await db.exec("DROP TABLE IF EXISTS identity_edges; DROP TABLE IF EXISTS events;");
  await db.exec(
    "CREATE TABLE identity_edges (project_id TEXT, from_id TEXT, to_id TEXT, received_at TEXT, edge_type TEXT);",
  );
  await db.exec(
    "CREATE TABLE events (project_id TEXT, event_id TEXT, distinct_id TEXT, distinct_id_kind TEXT, event_kind TEXT, event_name TEXT, view_name TEXT, page_path TEXT, platform TEXT, os_name TEXT, app_version TEXT, session_id TEXT, occurred_at TEXT, __ingest_ts TEXT, properties TEXT, context TEXT);",
  );
});

async function edge(project: string, from: string, to: string, time: string, kind = "identify") {
  await db
    .prepare("INSERT INTO identity_edges VALUES (?, ?, ?, ?, ?)")
    .bind(project, from, to, time, kind)
    .run();
}
async function event(
  project: string,
  id: string,
  distinct: string,
  name = "product_viewed",
  time = "2026-11-29 10:00:00",
  distinctIdKind = "user",
  eventKind = "track",
) {
  await db
    .prepare(
      "INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'web', NULL, NULL, NULL, ?, ?, ?, '{}')",
    )
    .bind(
      project,
      id,
      distinct,
      distinctIdKind,
      eventKind,
      name,
      time,
      time,
      '{"category":"electronics"}',
    )
    .run();
}

describe("GDPR tombstones in executable SQL", () => {
  it.each(["2026-11-01", "2026-11-02"])(
    "keeps shared anonymous IDs unattributed when the next owner is at %s",
    async (nextTime) => {
      await edge("p", "shared", "hapsu:erased:abc", "2026-11-01");
      await edge("p", "shared", "b", nextTime);
      await edge("p", "own-b", "b", "2026-11-03");
      const shared = await resolve("shared");
      expect(shared.rows).toEqual([]);
      expect(shared.data).toMatchObject({ person_ids: [], distinct_ids: ["shared"] });
      const b = await resolve("b");
      expect(b.data).toMatchObject({ person_ids: ["b"], distinct_ids: ["b", "own-b"] });
      expect(JSON.stringify(b)).not.toContain('"hapsu:erased:abc"');
      for (const topic of ["identity_merge", "funnels", "unique_counts"]) {
        const sql = example(topic);
        const cte = sql.slice(0, sql.indexOf(") ranked") + ") ranked".length);
        expect(cte).not.toContain("NOT LIKE 'hapsu:erased:%'");
        expect(sql).toContain("WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'");
        const first = sql.slice(0, sql.indexOf("\n)") + 2);
        expect(await query(`${first} SELECT * FROM first_edge`)).toEqual([
          { project_id: "p", from_id: "own-b", to_id: "b" },
        ]);
      }
      await event("p", "e1", "shared");
      await event("p", "e2", "own-b");
      expect(await query(example("identity_merge"))).toEqual(
        expect.arrayContaining([
          { project_id: "p", person_id: "shared", events: 1 },
          { project_id: "p", person_id: "b", events: 1 },
        ]),
      );
      expect(await query(example("unique_counts"))).toEqual([{ project_id: "p", persons: 2 }]);
    },
  );

  it("retains lexical ties for real owners and does not let a later tombstone displace the first owner", async () => {
    await edge("p", "shared", "b", "2026-11-01");
    await edge("p", "shared", "a", "2026-11-01");
    await edge("p", "shared", "hapsu:erased:abc", "2026-11-02");
    expect((await resolve("shared")).data?.person_ids).toEqual(["a"]);
    expect((await resolve("b")).data?.distinct_ids).toEqual(["b"]);
  });

  it("preserves cycle protection and ignores alias edges", async () => {
    await edge("p", "a", "b", "2026-11-01");
    await edge("p", "b", "a", "2026-11-01");
    await edge("p", "alias", "a", "2026-11-01", "alias");
    expect(await query(resolveIdentitySql(ctx, { id: "a" }))).toEqual([]);
    expect((await resolve("alias")).data?.person_ids).toEqual([]);
  });

  // posthog-js `alias("u")` while anonymous: `$create_alias` with distinct_id = the anonymous
  // ID, stored as an alias edge u -> anon. The identify edge anon -> u may come before or after.
  it.each([
    ["before", "2026-11-01", "2026-11-02"],
    ["after", "2026-11-02", "2026-11-01"],
  ])(
    "an alias edge that targets an anonymous ID does not cancel its identify edge (alias %s)",
    async (_order, aliasTime, identifyTime) => {
      await edge("p", "u", "anon", aliasTime, "alias");
      await edge("p", "anon", "u", identifyTime);
      await event("p", "e1", "anon");
      await event("p", "e2", "u");
      const linked = [{ project_id: "p", from_id: "anon", to_id: "u" }];
      for (const topic of ["identity_merge", "funnels", "unique_counts"]) {
        const sql = example(topic);
        const first = sql.slice(0, sql.indexOf("\n)") + 2);
        expect(await query(`${first} SELECT * FROM first_edge`)).toEqual(linked);
      }
      expect(
        await query(`WITH ${firstEdgeCte("hapsu", undefined)} SELECT * FROM first_edge`),
      ).toEqual(linked);
      expect((await resolve("anon")).data).toMatchObject({
        person_ids: ["u"],
        distinct_ids: ["u", "anon"],
      });
      expect(await query(example("unique_counts"))).toEqual([{ project_id: "p", persons: 1 }]);
    },
  );

  it("an alias edge alone still merges nothing, in either direction", async () => {
    await edge("p", "u", "anon", "2026-11-01", "alias");
    expect((await resolve("anon")).data?.person_ids).toEqual([]);
    expect((await resolve("u")).data?.person_ids).toEqual([]);
    expect(
      await query(`WITH ${firstEdgeCte("hapsu", undefined)} SELECT * FROM first_edge`),
    ).toEqual([]);
  });
});

describe("project-scoped identity and event counts", () => {
  it("keeps the same account ID separate across projects and requires a project for a timeline", async () => {
    await edge("p1", "anon1", "u", "2026-11-01");
    await edge("p2", "anon2", "u", "2026-11-01");
    const all = await resolve("u");
    expect(all.data).toEqual({
      input_id: "u",
      projects: [
        { project_id: "p1", person_ids: ["u"], distinct_ids: ["u", "anon1"] },
        { project_id: "p2", person_ids: ["u"], distinct_ids: ["u", "anon2"] },
      ],
    });
    expect(all.notes?.join(" ")).toContain("pass project_id");
    const one = await resolve("u", "p1");
    expect(one.data?.timeline_sql).toContain("project_id = 'p1'");
    expect(one.data?.distinct_ids).toEqual(["u", "anon1"]);
  });

  it("counts duplicate event IDs once per project in list_events and identity_merge", async () => {
    await event("p1", "same-id", "u");
    await event("p1", "same-id", "u");
    await event("p2", "same-id", "u");
    const sql = listEventsSql(ctx, { days: 30, limit: 20 });
    expect((await query(sql)).map((r) => [r.project_id, r.approx_events])).toEqual([
      ["p1", 1],
      ["p2", 1],
    ]);
    expect(await query(example("identity_merge"))).toEqual(
      expect.arrayContaining([
        { project_id: "p1", person_id: "u", events: 1 },
        { project_id: "p2", person_id: "u", events: 1 },
      ]),
    );
    expect(await query(example("unique_counts"))).toEqual([
      { project_id: "p1", persons: 1 },
      { project_id: "p2", persons: 1 },
    ]);
  });

  it("does not complete a funnel using another project's events with the same person ID", async () => {
    await event("p1", "e1", "u");
    await event("p2", "e2", "u", "product_added");
    await event("p2", "e3", "u", "order_completed");
    expect(await query(example("funnels"))).toEqual([{ step1: 1, step2: 0, step3: 0 }]);
    await event("p1", "e4", "u", "product_added");
    await event("p1", "e5", "u", "order_completed");
    expect(await query(example("funnels"))).toEqual([{ step1: 1, step2: 1, step3: 1 }]);
  });
});

describe("group actor scoping in executable SQL (Decision #20 / #77)", () => {
  it.each(["$company_acme", '$group:["company","acme"]'])(
    "excludes synthetic group actor %s from resolve_identity timeline, get_user_timeline, active_users, and get_schema recipes even on ID collision",
    async (collidingId) => {
      // Synthetic group actor row colliding with a real user account of identical text.
      await event(
        "p1",
        "ev-synthetic-group",
        collidingId,
        "$groupidentify",
        "2026-11-29 09:00:00",
        "group",
        "group",
      );
      // Real user's own track event + real-person Segment/PostHog JS group call.
      await event(
        "p1",
        "ev-user-track",
        collidingId,
        "Order Completed",
        "2026-11-29 10:00:00",
        "user",
        "track",
      );
      await event(
        "p1",
        "ev-user-group-call",
        collidingId,
        "$groupidentify",
        "2026-11-29 10:05:00",
        "user",
        "group",
      );
      // Another user whose only event is bookkeeping ($identify): excluded from default active_users.
      await event(
        "p1",
        "ev-bookkeeping-only",
        "user-identify-only",
        "$identify",
        "2026-11-29 10:10:00",
        "user",
        "identify",
      );
      // Standalone synthetic group actor with no colliding user.
      await event(
        "p1",
        "ev-other-group",
        "$company_other",
        "$groupidentify",
        "2026-11-29 10:15:00",
        "group",
        "group",
      );

      // 1. resolve_identity timeline_sql: includes real user rows (track + real-person group), excludes synthetic group row.
      const resolved = await resolve(collidingId, "p1");
      const timelineRows = await query(resolved.data?.timeline_sql as string);
      expect(timelineRows.map((r) => [r.event_name, r.occurred_at])).toEqual([
        ["Order Completed", "2026-11-29 10:00:00"],
        ["$groupidentify", "2026-11-29 10:05:00"],
      ]);

      // 2. get_user_timeline SQL: excludes synthetic group row, preserves real-person rows.
      const utSql = userTimelineEventsSql(ctx, {
        distinctIds: [collidingId],
        project: "p1",
        days: 7,
        cursor: undefined,
        eventNames: undefined,
        fetchLimit: 50,
      });
      const utRows = await query(utSql);
      expect(utRows.map((r) => r.event_id)).toEqual(["ev-user-group-call", "ev-user-track"]);

      // 3. metric_timeseries active_users (unmerged & merged): excludes synthetic group actors AND bookkeeping rows by default.
      const dayStart = startOfUtcBucket(NOW, "day");
      for (const merge of [false, true]) {
        const auSql = metricTimeseriesSql(
          ctx,
          {
            metric: "active_users",
            interval: "day",
            days: 1,
            merge_identity: merge,
            include_sandbox: false,
            project_id: "p1",
          },
          dayStart,
          50,
        );
        expect(await query(auSql)).toEqual([{ bucket: "2026-11-29", value: 1 }]);
      }

      // 4. metric_timeseries active_users with explicit event_kind='group': counts only the real person, not synthetic group actors.
      const explicitGroupSql = metricTimeseriesSql(
        ctx,
        {
          metric: "active_users",
          interval: "day",
          days: 1,
          event_kind: "group",
          merge_identity: false,
          include_sandbox: false,
          project_id: "p1",
        },
        dayStart,
        50,
      );
      expect(await query(explicitGroupSql)).toEqual([{ bucket: "2026-11-29", value: 1 }]);

      // 5. get_schema identity_merge, unique_counts, context, funnels, and query_cost exclude synthetic group actors.
      expect(await query(example("unique_counts"))).toEqual([{ project_id: "p1", persons: 2 }]);
      expect(await query(example("context"))).toEqual([
        { project_id: "p1", device_model: null, users: 2 },
      ]);
      expect(
        example("funnels").match(/AND e\.distinct_id_kind IN \('user', 'anonymous', 'unknown'\)/g),
      ).toHaveLength(2);
      expect(
        example("query_cost").match(/AND distinct_id_kind IN \('user', 'anonymous', 'unknown'\)/g),
      ).toHaveLength(2);
    },
  );

  it.each(["$company_acme", '$group:["company","acme"]'])(
    "funnel excludes synthetic group actor %s at step 1 and step 2 (raw & merged) while keeping real-person group calls eligible",
    async (collidingId) => {
      // Synthetic group actor at 01:00, colliding person purchasing at 02:00, synthetic group update at 03:00,
      // and standalone group-only actor at 04:00. No person has done $groupidentify yet.
      await event(
        "p1",
        "ev-g-1",
        collidingId,
        "$groupidentify",
        "2026-11-29 01:00:00",
        "group",
        "group",
      );
      await event(
        "p1",
        "ev-u-buy",
        collidingId,
        "purchase",
        "2026-11-29 02:00:00",
        "user",
        "track",
      );
      await event(
        "p1",
        "ev-g-2",
        collidingId,
        "$groupidentify",
        "2026-11-29 03:00:00",
        "group",
        "group",
      );
      await event(
        "p1",
        "ev-g-only",
        "$company_other",
        "$groupidentify",
        "2026-11-29 04:00:00",
        "group",
        "group",
      );

      for (const merge of [false, true]) {
        const groupToBuy = funnelSql(ctx, {
          steps: [{ event_name: "$groupidentify" }, { event_name: "purchase" }],
          days: 7,
          merge_identity: merge,
          project_id: "p1",
        });
        expect(await query(groupToBuy)).toEqual([{ step1: 0, step2: 0 }]);

        const buyToGroup = funnelSql(ctx, {
          steps: [{ event_name: "purchase" }, { event_name: "$groupidentify" }],
          days: 7,
          merge_identity: merge,
          project_id: "p1",
        });
        expect(await query(buyToGroup)).toEqual([{ step1: 1, step2: 0 }]);
      }

      // Context recipe on this same dataset: 1 real person (collidingId), 0 synthetic group actors counted.
      expect(await query(example("context"))).toEqual([
        { project_id: "p1", device_model: null, users: 1 },
      ]);

      // Real-person Segment / PostHog JS/RN group calls remain eligible in both step 1 and step 2,
      // including across an anonymous -> account identity merge.
      await edge("p1", "anon-real", "user-real", "2026-11-29 05:30:00");
      await event(
        "p1",
        "ev-real-g1",
        "anon-real",
        "$groupidentify",
        "2026-11-29 05:00:00",
        "anonymous",
        "group",
      );
      await event(
        "p1",
        "ev-real-buy",
        "user-real",
        "purchase",
        "2026-11-29 06:00:00",
        "user",
        "track",
      );
      await event(
        "p1",
        "ev-real-g2",
        "user-real",
        "$groupidentify",
        "2026-11-29 07:00:00",
        "user",
        "group",
      );

      // Merged: anon-real ($groupidentify) -> user-real (purchase) converts (step1=1, step2=1);
      // raw: anon-real and user-real are separate IDs so step1=2 (anon-real + user-real) and step2=0.
      const mergedGroupToBuy = funnelSql(ctx, {
        steps: [{ event_name: "$groupidentify" }, { event_name: "purchase" }],
        days: 7,
        merge_identity: true,
        project_id: "p1",
      });
      expect(await query(mergedGroupToBuy)).toEqual([{ step1: 1, step2: 1 }]);

      const rawGroupToBuy = funnelSql(ctx, {
        steps: [{ event_name: "$groupidentify" }, { event_name: "purchase" }],
        days: 7,
        merge_identity: false,
        project_id: "p1",
      });
      expect(await query(rawGroupToBuy)).toEqual([{ step1: 2, step2: 0 }]);

      // purchase -> $groupidentify: collidingId (02:00, no real-person group) + user-real (06:00 -> 07:00).
      for (const merge of [false, true]) {
        const buyToGroup = funnelSql(ctx, {
          steps: [{ event_name: "purchase" }, { event_name: "$groupidentify" }],
          days: 7,
          merge_identity: merge,
          project_id: "p1",
        });
        expect(await query(buyToGroup)).toEqual([{ step1: 2, step2: 1 }]);
      }
    },
  );
});
