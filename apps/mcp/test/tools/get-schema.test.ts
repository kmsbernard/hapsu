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
    expect(res.columns).toEqual(["table", "column", "type", "required", "description", "enum"]);
    const expected = [TABLES.events, TABLES.identity_edges].flatMap((t) =>
      [...t.systemColumns, ...t.fields].map((c) => [
        `hapsu.${t.table}`,
        c.name,
        c.type,
        c.required,
        c.description,
        "enum" in c ? c.enum.join("|") : null,
      ]),
    );
    expect(res.rows).toEqual(expected);
    // events: 27 user columns + __ingest_ts; identity_edges: 9 + __ingest_ts.
    expect(res.rows?.filter((r) => r[0] === "hapsu.events")).toHaveLength(28);
    expect(res.rows?.filter((r) => r[0] === "hapsu.identity_edges")).toHaveLength(10);
    expect(res.rows?.[0]?.slice(0, 2)).toEqual(["hapsu.events", "__ingest_ts"]);
    expect(res.query).toBeNull();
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
  });

  it("the funnel example reads events twice and the merge CTE only from identity_edges", () => {
    const funnel = guide.find((g) => g.topic === "funnels")?.sql?.[0] ?? "";
    expect(funnel.match(/FROM hapsu\.events e/g)).toHaveLength(2);
    // first_edge (2 edges scans) is referenced twice: 2 events scans + 4 edges scans.
    expect(guardSql(funnel).tableScans).toBe(6);
    expect(funnel).not.toMatch(/OVER \(PARTITION BY (?!e1\.project_id)/);
    expect(funnel).not.toMatch(/COUNT\(DISTINCT/);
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
    expect(guard.warnings.filter((w) => w.code === "identity_column_without_distinct_id")).toEqual(
      [],
    );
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
