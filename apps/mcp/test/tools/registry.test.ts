import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createToolRegistry, ToolRegistry } from "../../src/tools/index.ts";
import { defineTool } from "../../src/tools/types.ts";
import { context, expectFailure, expectSuccess, fakeEngine } from "./helpers.ts";

const registry = createToolRegistry();

describe("ToolRegistry.list", () => {
  it("lists all registered tools with their cache TTLs (brief 6.5 + 2026-12-05 amendment + #334)", () => {
    const listed = registry.list();
    expect(listed.map((t) => [t.name, t.cacheTtlSeconds])).toEqual([
      ["get_schema", null],
      ["get_status", 300],
      ["list_events", 600],
      ["list_property_keys", 900],
      ["resolve_identity", 300],
      ["run_sql", null],
      ["list_projects", 300],
      ["render_chart", null],
      ["get_user_timeline", 300],
      ["metric_timeseries", 600],
      ["funnel", 600],
    ]);
  });

  it("gives every tool a description and an object JSON Schema", () => {
    for (const tool of registry.list()) {
      expect(tool.description.length).toBeGreaterThan(80);
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("marks defaulted fields optional and required fields required", () => {
    const byName = Object.fromEntries(registry.list().map((t) => [t.name, t.inputSchema]));
    expect(byName.list_property_keys?.required).toEqual(["event_name"]);
    expect(byName.resolve_identity?.required).toEqual(["id"]);
    expect(byName.run_sql?.required).toEqual(["sql"]);
    expect(byName.list_events?.required ?? []).toEqual([]);
    expect(byName.list_events?.properties).toMatchObject({
      days: { type: "integer", minimum: 1, maximum: 365, default: 30 },
      event_kind: { enum: ["track", "screen", "page", "identify", "group", "alias"] },
    });
  });

  it("rejects duplicate tool names", () => {
    const tool = defineTool({
      name: "x",
      description: "x",
      input: z.strictObject({}),
      cacheTtlSeconds: null,
      handler: async () => {
        throw new Error("unused");
      },
    });
    expect(() => new ToolRegistry([tool, tool])).toThrow(/duplicate/);
  });
});

describe("ToolRegistry.call", () => {
  it("returns unknown_tool for a name it does not have", async () => {
    const res = expectFailure(await registry.call("drop_table", {}, context(fakeEngine())));
    expect(res.error.code).toBe("unknown_tool");
    expect(res.error.hint).toContain("run_sql");
  });

  it("treats a missing input as {}", async () => {
    expectSuccess(await registry.call("get_schema", undefined, context(fakeEngine())));
  });

  it("refuses a misconfigured context without touching the engine", async () => {
    for (const overrides of [
      { namespace: "hapsu; DROP TABLE x" },
      { namespace: "Hapsu" },
      { maxScanBytes: 0 },
      { defaultProjectId: "a\\b" },
      { now: () => new Date(Number.NaN) },
    ]) {
      const engine = fakeEngine();
      const res = expectFailure(await registry.call("list_events", {}, context(engine, overrides)));
      expect(res.error.code).toBe("internal");
      expect(res.error.message).toContain("misconfigured");
      expect(engine.explained).toEqual([]);
    }
  });

  it("turns a handler exception into an internal error envelope", async () => {
    const boom = defineTool({
      name: "boom",
      description: "x",
      input: z.strictObject({}),
      cacheTtlSeconds: null,
      handler: async () => {
        throw new Error("kaput");
      },
    });
    const res = expectFailure(
      await new ToolRegistry([boom]).call("boom", {}, context(fakeEngine())),
    );
    expect(res.error).toMatchObject({ code: "internal", retryable: true });
    expect(res.error.message).toContain("kaput");
  });
});

describe("input validation", () => {
  const invalid: [string, unknown, string][] = [
    ["get_schema", { extra: 1 }, "extra"],
    ["get_schema", "text", "(input)"],
    ["get_status", { project_id: "" }, "project_id"],
    ["get_status", { project_id: 5 }, "project_id"],
    ["get_status", { projectId: "a" }, "projectId"],
    ["list_events", { days: 0 }, "days"],
    ["list_events", { days: 366 }, "days"],
    ["list_events", { days: 1.5 }, "days"],
    ["list_events", { days: "30" }, "days"],
    ["list_events", { event_kind: "click" }, "event_kind"],
    ["list_events", { limit: 1001 }, "limit"],
    ["list_events", { project_id: "x".repeat(129) }, "project_id"],
    ["list_property_keys", {}, "event_name"],
    ["list_property_keys", { event_name: "" }, "event_name"],
    ["list_property_keys", { event_name: "x".repeat(201) }, "event_name"],
    ["list_property_keys", { event_name: "a\\b" }, "event_name"],
    ["list_property_keys", { event_name: "a\nb" }, "event_name"],
    ["list_property_keys", { event_name: "a", column: "raw" }, "column"],
    ["list_property_keys", { event_name: "a", sample_size: 0 }, "sample_size"],
    ["list_property_keys", { event_name: "a", sample_size: 1001 }, "sample_size"],
    ["list_property_keys", { event_name: "a", days: 31 }, "days"],
    ["list_property_keys", { event_name: "a", event_kind: "TRACK" }, "event_kind"],
    ["resolve_identity", {}, "id"],
    ["resolve_identity", { id: "" }, "id"],
    ["resolve_identity", { id: "x".repeat(257) }, "id"],
    ["resolve_identity", { id: "a\u0000b" }, "id"],
    ["resolve_identity", { id: ["a"] }, "id"],
    ["run_sql", {}, "sql"],
    ["run_sql", { sql: "" }, "sql"],
    ["run_sql", { sql: "x".repeat(20_001) }, "sql"],
    ["run_sql", { sql: "SELECT 1", format: "csv" }, "format"],
  ];

  it.each(invalid)("%s rejects %j", async (tool, input, field) => {
    const engine = fakeEngine();
    const res = expectFailure(await registry.call(tool, input, context(engine)));
    expect(res.error.code).toBe("invalid_input");
    expect(res.error.retryable).toBe(false);
    expect(res.error.issues?.some((i) => i.message.startsWith(field))).toBe(true);
    expect(res.error.message).toContain(field);
    expect(res.query).toBeNull();
    expect(engine.explained).toEqual([]);
    expect(engine.queried).toEqual([]);
  });

  it("accepts Unicode, quotes and $ in event names", async () => {
    const engine = fakeEngine();
    expectSuccess(
      await registry.call(
        "list_property_keys",
        { event_name: "결제 완료 'v2' $x" },
        context(engine),
      ),
    );
    expect(engine.queried[0]).toContain("event_name = '결제 완료 ''v2'' $x'");
  });
});
