import { describe, expect, it } from "vitest";
import { guardSql } from "../../src/sql/guard.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { context, expectSuccess, fakeEngine, NOW } from "./helpers.ts";

const registry = createToolRegistry();

/** Calls a tool against a fake engine and returns the one SQL it sent. */
async function sqlOf(tool: string, input: unknown, ctxOverrides = {}) {
  const engine = fakeEngine();
  const res = await registry.call(tool, input, context(engine, ctxOverrides));
  expectSuccess(res);
  expect(engine.queried).toHaveLength(1);
  // The same guarded SQL goes to EXPLAIN first and then to the query.
  expect(engine.explained).toEqual(engine.queried);
  const sql = engine.queried[0] as string;
  const guard = guardSql(sql);
  expect(guard.errors).toEqual([]);
  // Tools set their own LIMIT, so the guard never rewrites their SQL.
  expect(guard.sql).toBe(sql);
  expect(guard.warnings).toEqual([]);
  return sql;
}

describe("generated SQL", () => {
  it("get_status: both tables since the oldest partition the weekly TTL job may keep", async () => {
    expect(await sqlOf("get_status", {})).toBe(
      `SELECT 'events' AS table_name,
  COUNT(*) AS approx_rows,
  MIN(__ingest_ts) AS oldest_ingest_ts,
  MAX(__ingest_ts) AS latest_ingest_ts,
  MAX(received_at) AS latest_received_at
FROM hapsu.events
WHERE __ingest_ts >= TIMESTAMP '2025-11-22 00:00:00'
UNION ALL
SELECT 'identity_edges' AS table_name,
  COUNT(*) AS approx_rows,
  MIN(__ingest_ts) AS oldest_ingest_ts,
  MAX(__ingest_ts) AS latest_ingest_ts,
  MAX(received_at) AS latest_received_at
FROM hapsu.identity_edges
WHERE __ingest_ts >= TIMESTAMP '2025-11-22 00:00:00'
LIMIT 2`,
    );
  });

  it("get_status: project_id filters both tables", async () => {
    const sql = await sqlOf("get_status", { project_id: "app" });
    expect(sql.match(/AND project_id = 'app'/g)).toHaveLength(2);
  });

  it("list_events: default 30 days, occurred_at mapped to an __ingest_ts lower bound", async () => {
    expect(await sqlOf("list_events", {})).toBe(
      `SELECT event_kind, event_name,
  approx_distinct(event_id) AS approx_events,
  MIN(occurred_at) AS first_seen,
  MAX(occurred_at) AS last_seen
FROM hapsu.events
WHERE __ingest_ts >= TIMESTAMP '2026-10-30 12:29:00'
  AND occurred_at >= TIMESTAMP '2026-10-30 12:34:00'
GROUP BY event_kind, event_name
ORDER BY approx_events DESC, event_kind, event_name
LIMIT 201`,
    );
  });

  it("list_events: days, event_kind, limit and project_id", async () => {
    expect(
      await sqlOf("list_events", { days: 1, event_kind: "screen", limit: 5, project_id: "app" }),
    ).toBe(
      `SELECT event_kind, event_name,
  approx_distinct(event_id) AS approx_events,
  MIN(occurred_at) AS first_seen,
  MAX(occurred_at) AS last_seen
FROM hapsu.events
WHERE __ingest_ts >= TIMESTAMP '2026-11-28 12:29:00'
  AND occurred_at >= TIMESTAMP '2026-11-28 12:34:00'
  AND project_id = 'app'
  AND event_kind = 'screen'
GROUP BY event_kind, event_name
ORDER BY approx_events DESC, event_kind, event_name
LIMIT 6`,
    );
  });

  it("list_events: the context's default project applies when the input has none", async () => {
    const sql = await sqlOf("list_events", {}, { defaultProjectId: "default_app" });
    expect(sql).toContain("AND project_id = 'default_app'");
    const overridden = await sqlOf(
      "list_events",
      { project_id: "other" },
      { defaultProjectId: "default_app" },
    );
    expect(overridden).toContain("AND project_id = 'other'");
    expect(overridden).not.toContain("default_app");
  });

  it("list_property_keys: most recent rows of one event", async () => {
    expect(await sqlOf("list_property_keys", { event_name: "Purchase" })).toBe(
      `SELECT properties
FROM hapsu.events
WHERE __ingest_ts >= TIMESTAMP '2026-11-22 12:34:00'
  AND event_name = 'Purchase'
ORDER BY __ingest_ts DESC
LIMIT 200`,
    );
  });

  it("list_property_keys: traits skips NULL rows; options are applied", async () => {
    expect(
      await sqlOf("list_property_keys", {
        event_name: "$identify",
        event_kind: "identify",
        column: "traits",
        sample_size: 50,
        days: 1,
        project_id: "app",
      }),
    ).toBe(
      `SELECT traits
FROM hapsu.events
WHERE __ingest_ts >= TIMESTAMP '2026-11-28 12:34:00'
  AND event_name = '$identify'
  AND event_kind = 'identify'
  AND project_id = 'app'
  AND traits IS NOT NULL
ORDER BY __ingest_ts DESC
LIMIT 50`,
    );
  });

  it("resolve_identity: first edge per from_id, identify/observed only, cycle protection", async () => {
    expect(await sqlOf("resolve_identity", { id: "user-42" })).toBe(
      `WITH first_edge AS (
  SELECT project_id, from_id, to_id, received_at
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id, e1.received_at,
           ROW_NUMBER() OVER (PARTITION BY e1.project_id, e1.from_id ORDER BY e1.received_at, e1.to_id) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
      )
  ) ranked
  WHERE rn = 1
),
person AS (
  SELECT project_id, to_id AS person_id FROM first_edge WHERE from_id = 'user-42'
  UNION
  SELECT project_id, to_id AS person_id FROM first_edge WHERE to_id = 'user-42'
)
SELECT p.project_id, p.person_id, p.person_id AS distinct_id, 'account' AS role,
       CAST(NULL AS TIMESTAMP) AS linked_at
FROM person p
UNION ALL
SELECT p.project_id, p.person_id, fe.from_id AS distinct_id, 'anonymous' AS role,
       fe.received_at AS linked_at
FROM person p
JOIN first_edge fe ON fe.project_id = p.project_id AND fe.to_id = p.person_id
ORDER BY 1, 2, 4, 5, 3
LIMIT 1001`,
    );
  });

  it("resolve_identity: project_id scopes the edges", async () => {
    const sql = await sqlOf("resolve_identity", { id: "u", project_id: "app" });
    expect(sql).toContain(
      "WHERE e1.edge_type IN ('identify', 'observed')\n      AND e1.project_id = 'app'\n      AND NOT EXISTS (",
    );
  });

  it("run_sql: sends the agent's SQL with the guard's LIMIT", async () => {
    const engine = fakeEngine();
    const sql = "SELECT event_id FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'";
    expectSuccess(await registry.call("run_sql", { sql }, context(engine)));
    expect(engine.queried).toEqual([`${sql}\nLIMIT 500`]);
  });

  it("uses the context clock, not the wall clock", async () => {
    const later = new Date(NOW.getTime() + 86_400_000);
    const sql = await sqlOf("list_property_keys", { event_name: "x" }, { now: () => later });
    expect(sql).toContain("TIMESTAMP '2026-11-23 12:34:00'");
  });

  it("uses the context namespace", async () => {
    const sql = await sqlOf("list_events", {}, { namespace: "tenant_1" });
    expect(sql).toContain("FROM tenant_1.events");
  });
});
