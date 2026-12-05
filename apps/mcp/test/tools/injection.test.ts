import { describe, expect, it } from "vitest";
import { guardSql } from "../../src/sql/guard.ts";
import { tokenize } from "../../src/sql/tokenizer.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { sqlString } from "../../src/tools/sql-text.ts";
import { context, fakeEngine } from "./helpers.ts";

const registry = createToolRegistry();

/** Payloads that must stay inside one string literal. */
const LITERAL_PAYLOADS = [
  "x' OR '1'='1",
  "'; DROP TABLE events; --",
  "x' UNION SELECT to_id FROM hapsu.identity_edges --",
  "x'/*",
  "*/ OR 1=1 --",
  "''",
  "'",
  "a'' OR ''b",
  "xʼ OR 1=1",
  "%' OR event_name LIKE '%",
  '"; SELECT 1; --',
  "x' AND __ingest_ts >= '1970-01-01",
];

/** Payloads validation must refuse before any SQL is built. */
const REFUSED_PAYLOADS = ["x\\' OR 1=1 --", "x\n' OR 1=1", "x\u0000", "x\r--", "a\u007f"];

/** Every caller-supplied string parameter of every tool. */
const STRING_PARAMS: [tool: string, build: (value: string) => Record<string, unknown>][] = [
  ["get_status", (v) => ({ project_id: v })],
  ["list_events", (v) => ({ project_id: v })],
  ["list_property_keys", (v) => ({ event_name: v })],
  ["list_property_keys", (v) => ({ event_name: "ok", project_id: v })],
  ["resolve_identity", (v) => ({ id: v })],
  ["resolve_identity", (v) => ({ id: "ok", project_id: v })],
  ["get_user_timeline", (v) => ({ id: v })],
  ["get_user_timeline", (v) => ({ id: "ok", project_id: v })],
  ["get_user_timeline", (v) => ({ id: "ok", event_names: [v] })],
  ["metric_timeseries", (v) => ({ metric: "events", event_name: v })],
  ["metric_timeseries", (v) => ({ metric: "events", project_id: v })],
  ["funnel", (v) => ({ steps: [{ event_name: v }, { event_name: "step2" }] })],
  ["funnel", (v) => ({ steps: [{ event_name: "step1" }, { event_name: "step2" }], project_id: v })],
];

describe("SQL injection through string parameters", () => {
  for (const [tool, build] of STRING_PARAMS) {
    const param = Object.keys(build("v")).at(-1);

    it.each(LITERAL_PAYLOADS)(`${tool}.${param} keeps %j inside one literal`, async (payload) => {
      const engine = fakeEngine();
      const res = await registry.call(tool, build(payload), context(engine));
      expect(res.ok).toBe(true);
      // Multi-step tools (e.g. get_user_timeline) run more than one query; check every query built.
      expect(engine.queried.length).toBeGreaterThanOrEqual(1);
      const allSqls = engine.queried;
      let sawPayload = false;
      for (const sql of allSqls) {
        const guard = guardSql(sql);
        expect(guard.errors).toEqual([]);
        expect(guard.sql).toBe(sql);
        const literals = tokenize(sql).filter((t) => t.kind === "string" && t.value === payload);
        if (literals.length > 0 && sql.includes(sqlString(payload))) sawPayload = true;
        const outside = tokenize(sql)
          .filter((t) => t.kind === "word")
          .map((t) => t.value);
        expect(outside).not.toContain("drop");
      }
      expect(sawPayload).toBe(true);
    });

    it.each(REFUSED_PAYLOADS)(
      `${tool}.${param} refuses %j before building SQL`,
      async (payload) => {
        const engine = fakeEngine();
        const res = await registry.call(tool, build(payload), context(engine));
        expect(res).toMatchObject({ ok: false, error: { code: "invalid_input" } });
        expect(engine.explained).toEqual([]);
      },
    );
  }

  it("sqlString doubles quotes and refuses what validation refuses", () => {
    expect(sqlString("it's")).toBe("'it''s'");
    expect(() => sqlString("a\\b")).toThrow();
    expect(() => sqlString("a\nb")).toThrow();
  });

  it("run_sql cannot smuggle a second statement or DDL past the guard", async () => {
    for (const sql of [
      "SELECT 1; DROP TABLE hapsu.events",
      "DROP TABLE hapsu.events",
      "SELECT 'a\\' FROM hapsu.events WHERE __ingest_ts >= now() --'",
      "WITH RECURSIVE r AS (SELECT 1) SELECT * FROM r",
    ]) {
      const engine = fakeEngine();
      const res = await registry.call("run_sql", { sql }, context(engine));
      expect(res).toMatchObject({ ok: false, error: { code: "guard_rejected" } });
      expect(engine.explained).toEqual([]);
    }
  });
});
