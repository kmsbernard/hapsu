import { TABLES } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import { guardSql } from "../../src/sql/guard.ts";
import { createToolRegistry, schemaGuide } from "../../src/tools/index.ts";
import { context, expectSuccess, fakeEngine } from "./helpers.ts";

const registry = createToolRegistry();

async function getSchema(namespace = "hapsu") {
  const engine = fakeEngine();
  const res = expectSuccess(await registry.call("get_schema", {}, context(engine, { namespace })));
  expect(engine.explained).toEqual([]);
  expect(engine.queried).toEqual([]);
  return res;
}

describe("get_schema", () => {
  it("lists every column of both tables from TABLES, system columns included", async () => {
    const res = await getSchema();
    expect(res.columns).toEqual([
      "table",
      "column",
      "type",
      "required",
      "description",
      "enum",
      "max_length",
      "pii",
      "example",
    ]);
    const expected = [TABLES.events, TABLES.identity_edges].flatMap((t) =>
      [...t.systemColumns, ...t.fields].map((c) => [
        `hapsu.${t.table}`,
        c.name,
        c.type,
        c.required,
        c.description,
        "enum" in c ? c.enum.join("|") : null,
        "maxLength" in c ? c.maxLength : null,
        c.pii,
        c.type === "json" ? JSON.stringify(c.example) : c.example,
      ]),
    );
    expect(res.rows).toEqual(expected);
    // events: 30 user columns + __ingest_ts; identity_edges: 9 + __ingest_ts.
    expect(res.rows?.filter((r) => r[0] === "hapsu.events")).toHaveLength(31);
    expect(res.rows?.filter((r) => r[0] === "hapsu.identity_edges")).toHaveLength(10);
    expect(res.rows?.[0]?.slice(0, 2)).toEqual(["hapsu.events", "__ingest_ts"]);
    expect(res.query).toBeNull();
  });

  it("explains every enum value, table by table", async () => {
    const res = await getSchema();
    const enums = res.data?.enum_values as { columns: string[]; rows: unknown[][] };
    expect(enums.columns).toEqual(["table", "column", "value", "description"]);
    const expected = [TABLES.events, TABLES.identity_edges].flatMap((t) =>
      t.fields.flatMap((c) =>
        "enum" in c
          ? c.enum.map((value) => [
              `hapsu.${t.table}`,
              c.name,
              value,
              (c.enumDescriptions as Record<string, string>)[value],
            ])
          : [],
      ),
    );
    expect(enums.rows).toEqual(expected);
    expect(enums.rows.every((r) => typeof r[3] === "string" && r[3].length > 0)).toBe(true);
    expect(enums.rows).toContainEqual([
      "hapsu.events",
      "time_basis",
      "reset_past",
      expect.stringContaining("30 days"),
    ]);
  });

  it("lists the documented context paths with their source per protocol", async () => {
    const res = await getSchema();
    const paths = res.data?.context_paths as { columns: string[]; rows: unknown[][] };
    expect(paths.columns).toEqual([
      "path",
      "type",
      "segment",
      "posthog",
      "mixpanel",
      "pii",
      "description",
    ]);
    const context = TABLES.events.fields.find((c) => c.name === "context");
    const defined = context && "paths" in context ? context.paths : [];
    expect(paths.rows.map((r) => r[0])).toEqual(defined.map((p) => p.path));
    expect(paths.rows).toContainEqual([
      "os.name",
      "string",
      "context.os.name",
      "$os_name, else $os",
      "$os",
      "free_form",
      expect.any(String),
    ]);
    expect(paths.rows).toContainEqual([
      "groupId",
      "string",
      "groupId (top level)",
      "$group_key on $groupidentify",
      "$group_id on /groups",
      "free_form",
      expect.any(String),
    ]);
    // A path's own class wins over the column's.
    expect(paths.rows.find((r) => r[0] === "device.id")?.[5]).toBe("identifier");
    // Segment-only, PostHog-only, and Mixpanel-absent paths say so with a null source.
    expect(paths.rows.find((r) => r[0] === "device.type")?.[3]).toBeNull();
    expect(paths.rows.find((r) => r[0] === "device.type")?.[4]).toBeNull();
    expect(paths.rows.find((r) => r[0] === "hapsu.current_view_name")?.[2]).toBeNull();
    expect(paths.rows.find((r) => r[0] === "hapsu.current_view_name")?.[4]).toBeNull();
    expect(paths.rows).toContainEqual([
      "hapsu.sender_inferred",
      "boolean",
      "added by Hapsu",
      "added by Hapsu",
      null,
      "none",
      expect.stringContaining("json_get_bool(context, 'hapsu', 'sender_inferred')"),
    ]);
    // The guide names every path, so it cannot drift from the table.
    const guide = res.data?.guide as { topic: string; text: string }[];
    const text = guide.find((g) => g.topic === "context")?.text ?? "";
    for (const p of defined) expect(text).toContain(p.path);
  });

  it("defines every personal-data class the columns use", async () => {
    const res = await getSchema();
    const classes = res.data?.pii_classes as Record<string, string>;
    const used = new Set(res.rows?.map((r) => r[7] as string));
    for (const cls of used) expect(classes[cls]).toEqual(expect.any(String));
    const pii = (column: string) =>
      res.rows?.find((r) => r[0] === "hapsu.events" && r[1] === column)?.[7];
    expect(pii("distinct_id")).toBe("identifier");
    expect(pii("traits")).toBe("free_form");
    expect(pii("event_kind")).toBe("none");
  });

  it("covers every topic the brief requires", async () => {
    const res = await getSchema();
    const guide = res.data?.guide as { topic: string; text: string }[];
    expect(guide.map((g) => g.topic)).toEqual([
      "tables",
      "partition_pruning",
      "distinct_id",
      "at_least_once",
      "identity_merge",
      "query_cost",
      "funnels",
      "unique_counts",
      "user_timeline",
      "json_getters",
      "context",
      "web",
      "sessions",
      "active_users",
      "user_traits",
      "groups",
      "attribution",
      "backend_geo",
      "revenuecat",
      "mixpanel",
      "limits",
    ]);
    const text = (topic: string) => guide.find((g) => g.topic === topic)?.text ?? "";
    expect(text("partition_pruning")).toContain("a - 5 minutes");
    expect(text("partition_pruning")).toContain("b + 30 days + 10 minutes");
    expect(text("partition_pruning")).toContain("2026-12-08 00:10:00");
    expect(text("identity_merge")).toContain("MIN_BY is not");
    expect(text("identity_merge")).toContain(
      "'hapsu:erased:<random>': an erased user, not a person",
    );
    expect(text("json_getters")).toContain("json_get_str returns NULL for numeric");
    expect(text("context")).toContain("Segment");
    expect(text("at_least_once")).toContain("COUNT(DISTINCT event_id)");
    // PoC 1 findings.
    expect(text("query_cost")).toContain("scanned again every time it is referenced");
    expect(text("query_cost")).toContain("142.5 GB ($0.36)");
    expect(text("query_cost")).toContain("47.5 GB ($0.12)");
    expect(text("query_cost")).toContain("CROSS JOIN");
    expect(text("funnels")).toContain("two scans");
    expect(text("unique_counts")).toContain("approx_distinct");
    expect(text("unique_counts")).toContain("COUNT(DISTINCT) over the identity-merge join");
    expect(text("unique_counts")).toContain("cannot be added together");
    expect(text("revenuecat")).toContain("source_protocol = 'revenuecat'");
    expect(text("revenuecat")).toContain("json_get_float(properties, 'price')");
    expect(text("revenuecat")).toContain("environment");
    expect(text("revenuecat")).toContain("negative for refunds");
    expect(text("revenuecat")).toContain("rc_initial_purchase_event");
    // M9 (#60): Mixpanel protocol guide topic.
    expect(text("mixpanel")).toContain("source_protocol = 'mixpanel'");
    expect(text("mixpanel")).toContain("/track");
    expect(text("mixpanel")).toContain("/engage");
    expect(text("mixpanel")).toContain("/groups");
    expect(text("mixpanel")).toContain("distinct_id_kind = 'group'");
    expect(text("mixpanel")).toContain("keep person kinds only");
    expect(text("mixpanel")).toContain("$device:<uuid>");
    expect(text("mixpanel")).toContain("$set moves into traits");
    expect(text("mixpanel")).toContain("$set_once");
    expect(text("mixpanel")).toContain("no wire sent_at");
    expect(text("mixpanel")).toContain("time_basis = 'client'");
    expect(text("mixpanel")).toContain("r1:");
    expect(text("mixpanel")).toContain("occurred_at = received_at");
    expect(text("mixpanel")).toContain("delayed untimed web retries");
    expect(text("mixpanel")).toContain("sendBeacon");
    expect(text("sessions")).toContain("Mixpanel rows always have session_id NULL");
    // D14 (#66): fixed traits/traffic recipes, four missing recipes, and PostHog backend notes.
    expect(text("distinct_id")).toContain("distinct_id_kind = 'unknown'");
    expect(text("web")).toContain("merged persons");
    expect(text("active_users")).toContain("platform <> 'server'");
    expect(text("active_users")).toContain("posthog-python set()");
    expect(text("user_traits")).toContain("$set_once");
    expect(text("user_traits")).toContain("$unset");
    expect(text("user_traits")).toContain("posthog-python set()");
    expect(text("groups")).toContain("context.hapsu.groups");
    expect(text("groups")).toContain("event_kind = 'group'");
    expect(text("attribution")).toContain("first-touch");
    expect(text("backend_geo")).toContain("country_code = NULL");
    expect(text("backend_geo")).toContain("distinct_id_kind = 'unknown'");
  });

  it("the D14 fixed and added recipes exclude synthetic group actors and merge persons", () => {
    const webTraffic = guide.find((g) => g.topic === "web")?.sql?.[2] ?? "";
    expect(webTraffic).toContain("LEFT JOIN first_edge");
    expect(webTraffic).toContain("approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS visitors");
    expect(webTraffic).toContain("e.distinct_id_kind IN ('user', 'anonymous', 'unknown')");

    const clientActive = guide.find((g) => g.topic === "active_users")?.sql?.[1] ?? "";
    expect(clientActive).toContain("e.platform <> 'server'");
    expect(clientActive).toContain("e.distinct_id_kind IN ('user', 'anonymous', 'unknown')");

    const userTraits = guide.find((g) => g.topic === "user_traits")?.sql?.[0] ?? "";
    expect(userTraits).toContain("LEFT JOIN first_edge");
    // An imported Mixpanel profile can be dated 30 days before its partition (6.9.mixpanel-profiles),
    // so a 30-day window would hide it from the first day on.
    expect(userTraits).toContain("e.__ingest_ts >= now() - INTERVAL '365 days'");
    expect(userTraits).not.toContain("30 days");
    expect(userTraits.match(/e\.occurred_at >=/g)).toBeNull();
    expect(userTraits).toContain("e.distinct_id_kind IN ('user', 'anonymous', 'unknown')");
    expect(userTraits).toContain("e.event_kind <> 'group'");
    expect(userTraits).toContain("json_get_str(e.traits, 'plan') IS NOT NULL");

    const groupSqls = guide.find((g) => g.topic === "groups")?.sql ?? [];
    expect(groupSqls).toHaveLength(2);
    expect(groupSqls[0]).toContain("json_get_str(e.context, 'hapsu', 'groups', 'company')");
    expect(groupSqls[0]).toContain("e.distinct_id_kind IN ('user', 'anonymous', 'unknown')");
    expect(groupSqls[1]).toContain("e.source_protocol = 'segment'");
    expect(groupSqls[1]).toContain("e.event_kind = 'group'");
    expect(groupSqls[1]).toContain("json_get_str(e.context, 'groupId')");
    expect(groupSqls[1]).toContain("MIN(e.occurred_at) AS joined_at");
    expect(
      groupSqls[1]?.match(/e\.distinct_id_kind IN \('user', 'anonymous', 'unknown'\)/g),
    ).toHaveLength(2);

    const attribution = guide.find((g) => g.topic === "attribution")?.sql?.[0] ?? "";
    expect(attribution).toContain("json_get_str(e.context, 'campaign', 'source')");
    expect(attribution).toContain("t.touch_at <= s.signup_at");
    expect(
      attribution.match(/e\.distinct_id_kind IN \('user', 'anonymous', 'unknown'\)/g),
    ).toHaveLength(2);

    const backendGeo = guide.find((g) => g.topic === "backend_geo")?.sql?.[0] ?? "";
    expect(backendGeo).toContain("e.platform = 'server'");
    expect(backendGeo).toContain("e.platform <> 'server'");
    expect(backendGeo).toContain("e.country_code IS NOT NULL");
    expect(
      backendGeo.match(/e\.distinct_id_kind IN \('user', 'anonymous', 'unknown'\)/g),
    ).toHaveLength(2);
  });

  it("the revenuecat examples filter on source_protocol, production environment, and deduplicate per event_id", () => {
    const sqls = guide.find((g) => g.topic === "revenuecat")?.sql ?? [];
    expect(sqls.length).toBeGreaterThanOrEqual(2);
    for (const sql of sqls) {
      expect(sql).toContain("source_protocol = 'revenuecat'");
      expect(sql).toContain("json_get_str(properties, 'environment') = 'PRODUCTION'");
      expect(sql).toContain("json_get_float(properties, 'price')");
    }
    expect(sqls[0]).toContain("QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id");
    expect(sqls[1]).toContain("GROUP BY project_id, event_id");
  });

  it("the mixpanel examples filter on source_protocol, exclude synthetic groups on person queries, and use QUALIFY on /groups and /engage", () => {
    const sqls = guide.find((g) => g.topic === "mixpanel")?.sql ?? [];
    expect(sqls).toHaveLength(3);
    for (const sql of sqls) {
      expect(sql).toContain("source_protocol = 'mixpanel'");
    }
    // 1. User events & merged active persons.
    expect(sqls[0]).toContain("LEFT JOIN first_edge");
    expect(sqls[0]).toContain("e.distinct_id_kind IN ('user', 'anonymous', 'unknown')");
    expect(sqls[0]).toContain("e.event_kind IN ('track', 'screen', 'page')");
    expect(sqls[0]).toContain("approx_distinct(e.event_id)");
    expect(sqls[0]).toContain("approx_distinct(COALESCE(fe.to_id, e.distinct_id))");
    // 2. Latest group $set attribute from /groups keyed by (project_id, group_type, group_id).
    expect(sqls[1]).toContain("event_kind = 'group'");
    expect(sqls[1]).toContain("json_get_str(context, 'hapsu', 'group_type')");
    expect(sqls[1]).toContain("json_get_str(context, 'groupId')");
    expect(sqls[1]).toContain("json_get_str(traits, 'plan')");
    expect(sqls[1]).toContain("QUALIFY ROW_NUMBER() OVER (");
    // 3. First-write-wins $set_once from /engage properties.$set_once on merged persons.
    expect(sqls[2]).toContain("LEFT JOIN first_edge");
    expect(sqls[2]).toContain("e.distinct_id_kind IN ('user', 'anonymous', 'unknown')");
    expect(sqls[2]).toContain("e.event_kind = 'identify'");
    expect(sqls[2]).toContain("json_get_str(e.properties, '$set_once', 'first_seen')");
    expect(sqls[2]).toContain("ORDER BY e.occurred_at ASC, e.received_at ASC");
  });

  it("the funnel example reads events twice and the merge CTE only from identity_edges", () => {
    const funnel = guide.find((g) => g.topic === "funnels")?.sql?.[0] ?? "";
    expect(funnel.match(/FROM hapsu\.events e/g)).toHaveLength(2);
    // first_edge (2 edges scans) is referenced twice: 2 events scans + 4 edges scans.
    expect(guardSql(funnel).tableScans).toBe(6);
    expect(funnel).not.toMatch(/OVER \(PARTITION BY (?!e1\.project_id)/);
    expect(funnel).not.toMatch(/COUNT\(DISTINCT/);
  });

  it("top pages count every view, shared rows included, and visitors over person rows only", () => {
    // #252 review N7: a person filter in WHERE would drop every page view of a shared ID.
    const [views, visitors] = guide.find((g) => g.topic === "web")?.sql ?? [];
    expect(views).toContain("approx_distinct(event_id) AS views");
    expect(views).not.toContain("distinct_id");
    expect(visitors).toContain("approx_distinct(distinct_id) AS visitors");
    expect(visitors).toContain("distinct_id_kind IN ('user', 'anonymous', 'unknown')");
    expect(visitors).toContain("distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')");
    expect(visitors).not.toContain("AS views");
  });

  it("the session examples follow the inference rule that ran on Basin SQL", () => {
    const [fill, counts, ids] = guide.find((g) => g.topic === "sessions")?.sql ?? [];
    // Per event, not per stored row: retries must not skew the rate.
    expect(fill).toContain("approx_distinct(CASE WHEN session_id IS NOT NULL THEN event_id END)");
    expect(fill).not.toContain("COUNT(*)");
    for (const sql of [counts, ids]) {
      // One row per event first, server rows out, then the 30-minute gap per distinct_id.
      expect(sql).toContain("QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id");
      // A fallback only: an event with a stated session is never re-inferred, even when one
      // of its copies arrived without it. Every copy is ranked first (a stated session, then a
      // non-server copy), and only the surviving row is tested.
      expect(sql).toContain(
        "ORDER BY CASE WHEN session_id IS NOT NULL THEN 0 ELSE 1 END, CASE WHEN platform = 'server' THEN 1 ELSE 0 END, received_at) = 1\n  ) deduped\n  WHERE session_id IS NULL\n    AND platform <> 'server'",
      );
      // No filter on the copies before they are ranked, other than the time range and person
      // rows (every copy of an event has the same distinct_id).
      const inner = (sql as string).slice(0, (sql as string).indexOf("QUALIFY"));
      expect(inner).not.toMatch(/AND (session_id IS NULL|platform <> 'server')/);
      // A shared distinct_id has no device: never inferred as a session (#252 review N7).
      expect(inner).toContain(
        "AND distinct_id_kind IN ('user', 'anonymous', 'unknown')\n      AND distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')",
      );
      // Per device, so one account on two devices stays two streams where the SDK allows.
      expect(sql).toContain("COALESCE(anonymous_id, distinct_id) AS device_id");
      expect(sql).toContain(
        "LAG(occurred_at) OVER (PARTITION BY project_id, device_id ORDER BY occurred_at, event_id)",
      );
      expect(sql).toContain("> INTERVAL '30 minutes'");
      // A single scan of events.
      expect(guardSql(sql as string).tableScans).toBe(1);
    }
    expect(ids).toContain("ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS session_seq");
  });

  it("the merged unique-count example is approximate", () => {
    const sql = guide.find((g) => g.topic === "unique_counts")?.sql?.[0] ?? "";
    expect(sql).toContain("approx_distinct(COALESCE(fe.to_id, e.distinct_id))");
  });

  const guide = schemaGuide("hapsu");
  const examples = guide.flatMap((g) => (g.sql ?? []).map((sql, i) => [`${g.topic}#${i}`, sql]));

  it("has SQL examples", () => {
    expect(examples.length).toBeGreaterThanOrEqual(10);
  });

  it.each(examples)("example %s passes the run_sql guard without warnings", (_name, sql) => {
    const guard = guardSql(sql as string);
    expect(guard.errors).toEqual([]);
    expect(guard.ok).toBe(true);
    expect(
      guard.warnings.filter(
        (w) =>
          w.code === "identity_column_without_distinct_id" ||
          w.code === "distinct_id_count_without_person_kinds" ||
          w.code === "distinct_id_count_without_shared_id_exclusion",
      ),
    ).toEqual([]);
  });

  it("examples use the patterns the brief fixes", () => {
    const all = examples.map(([, sql]) => sql).join("\n");
    expect(all).toContain("QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id");
    expect(all).toContain("GROUP BY project_id, event_id");
    expect(all).toContain(
      "ROW_NUMBER() OVER (PARTITION BY e1.project_id, e1.from_id ORDER BY e1.received_at, CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END, e1.to_id)",
    );
    expect(all).toContain("LEFT JOIN first_edge");
    expect(all).toContain("edge_type IN ('identify', 'observed')");
    expect(all).toContain("json_get_int(");
    expect(all).toContain("json_get_float(");
    expect(all).toContain("json_get_bool(");
    expect(all).toContain("json_get_str(context, 'os', 'name')");
    expect(all).not.toMatch(/MIN_BY\s*\(/i);
  });

  it("uses the deployment's namespace in every example", async () => {
    const res = await getSchema("tenant_x");
    const guide = (res.data?.guide ?? []) as { sql?: string[] }[];
    const sql = guide.flatMap((g) => g.sql ?? []);
    expect(sql.length).toBeGreaterThan(0);
    for (const s of sql) {
      expect(s).toContain("tenant_x.");
      expect(s).not.toContain("hapsu.");
      expect(guardSql(s).ok).toBe(true);
    }
  });
});
