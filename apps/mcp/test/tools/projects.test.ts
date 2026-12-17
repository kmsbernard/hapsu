// spec: 6.5.tools
/**
 * #334: list_projects, the get_status unknown_project warning and the no_rows_for_project
 * warning of the windowed tools.
 */

import { describe, expect, it } from "vitest";
import { noRowsForProjectWarning, unknownProjectWarning } from "../../src/tools/common.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { listProjectsSql, MAX_PROJECTS } from "../../src/tools/list-projects.ts";
import type { Issue } from "../../src/tools/types.ts";
import { context, expectFailure, expectSuccess, fakeEngine, rowsResult } from "./helpers.ts";

const registry = createToolRegistry();
const PROJECT_COLUMNS = ["project_id", "approx_rows", "oldest_ingest_ts", "latest_ingest_ts"];
const codes = (warnings: readonly Issue[]) => warnings.map((w) => w.code);

describe("list_projects", () => {
  it("runs one events scan over the retained range, grouped by project_id", () => {
    const engine = fakeEngine();
    expect(listProjectsSql(context(engine))).toBe(
      `SELECT project_id,
  COUNT(*) AS approx_rows,
  MIN(__ingest_ts) AS oldest_ingest_ts,
  MAX(__ingest_ts) AS latest_ingest_ts
FROM hapsu.events
WHERE __ingest_ts >= TIMESTAMP '2025-11-22 00:00:00'
GROUP BY project_id
ORDER BY latest_ingest_ts DESC, project_id
LIMIT 1001`,
    );
  });

  it("takes no input and is cached for 300 s", () => {
    const listed = registry.list().find((t) => t.name === "list_projects");
    expect(listed?.cacheTtlSeconds).toBe(300);
    expect(listed?.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(Object.keys((listed?.inputSchema.properties as object) ?? {})).toEqual([]);
  });

  it("refuses unknown input fields", async () => {
    const res = expectFailure(
      await registry.call("list_projects", { project_id: "x" }, context(fakeEngine())),
    );
    expect(res.error.code).toBe("invalid_input");
  });

  it("returns the rows and data fields, without a default project", async () => {
    const rows = [
      ["app", 7, "2026-01-01 00:00:00", "2026-11-29 12:00:00"],
      ["web", 3, "2026-02-01 00:00:00", "2026-11-28 12:00:00"],
    ];
    const engine = fakeEngine({ query: rowsResult(PROJECT_COLUMNS, rows) });
    const res = expectSuccess(await registry.call("list_projects", {}, context(engine)));
    expect(engine.queried).toHaveLength(1);
    expect(res.columns).toEqual(PROJECT_COLUMNS);
    expect(res.rows).toEqual(rows);
    expect(res.truncated).toBe(false);
    expect(res.data).toEqual({
      project_count: 2,
      default_project_id: null,
      default_project_has_rows: null,
    });
    expect(res.warnings).toEqual([]);
  });

  it.each([
    ["default project listed", "app", true],
    ["default project absent", "ap", false],
  ] as const)("%s, with no warning (#334)", async (_name, defaultProjectId, hasRows) => {
    const engine = fakeEngine({
      query: rowsResult(PROJECT_COLUMNS, [["app", 7, "2026-01-01", "2026-11-29"]]),
    });
    const res = expectSuccess(
      await registry.call("list_projects", {}, context(engine, { defaultProjectId })),
    );
    expect(res.data).toMatchObject({
      default_project_id: defaultProjectId,
      default_project_has_rows: hasRows,
    });
    expect(res.warnings).toEqual([]);
  });

  it("returns no rows on an empty instance (never cached, #325)", async () => {
    const engine = fakeEngine({ query: rowsResult(PROJECT_COLUMNS, []) });
    const res = expectSuccess(await registry.call("list_projects", {}, context(engine)));
    expect(res.row_count).toBe(0);
    expect(res.data).toMatchObject({ project_count: 0 });
  });

  it(`caps the list at ${MAX_PROJECTS} projects and does not guess about the default`, async () => {
    const rows = Array.from({ length: MAX_PROJECTS + 1 }, (_, i) => [`p${i}`, 1, "a", "b"]);
    const engine = fakeEngine({ query: rowsResult(PROJECT_COLUMNS, rows) });
    const res = expectSuccess(
      await registry.call("list_projects", {}, context(engine, { defaultProjectId: "other" })),
    );
    expect(res.row_count).toBe(MAX_PROJECTS);
    expect(res.truncation).toEqual({ rows: true });
    expect(res.data).toMatchObject({
      project_count: MAX_PROJECTS,
      default_project_has_rows: null,
    });
    expect(res.warnings).toEqual([]);
  });
});

describe("get_status unknown_project", () => {
  const STATUS_COLUMNS = ["table_name", "approx_rows", "latest_ingest_ts"];
  const status = (events: number, edges: number) =>
    fakeEngine({
      query: rowsResult(STATUS_COLUMNS, [
        ["events", events, events === 0 ? null : "2026-11-29 12:00:00"],
        ["identity_edges", edges, edges === 0 ? null : "2026-11-29 12:00:00"],
      ]),
    });

  it.each([
    ["input project, both tables empty", { project_id: "ap" }, undefined, 0, 0, true],
    ["default project, both tables empty", {}, "ap", 0, 0, true],
    ["no project, both tables empty", {}, undefined, 0, 0, false],
    ["input project, events present", { project_id: "app" }, undefined, 5, 0, false],
    ["input project, edges present", { project_id: "app" }, undefined, 0, 2, false],
  ] as const)("%s", async (_name, input, defaultProjectId, events, edges, warns) => {
    const ctx = context(status(events, edges), defaultProjectId ? { defaultProjectId } : {});
    const res = expectSuccess(await registry.call("get_status", input, ctx));
    const project = ("project_id" in input ? input.project_id : defaultProjectId) ?? "";
    const expected = warns ? [unknownProjectWarning(input, project)] : [];
    expect(res.warnings.filter((w) => w.code === "unknown_project")).toEqual(expected);
  });

  it("names the input, or the server default, in the exact text", () => {
    expect(unknownProjectWarning({ project_id: "ap" }, "ap").message).toBe(
      'No rows for project_id "ap" in the retained range (the last 372 days by __ingest_ts). ' +
        "The project_id may be misspelled, or its first events have not arrived yet (new events take " +
        "about 120 s to become queryable). Call list_projects for the project_ids that have data.",
    );
    expect(unknownProjectWarning({}, "ap").message).toBe(
      `No rows for the server's DEFAULT_PROJECT_ID "ap" in the retained range (the last 372 days by ` +
        "__ingest_ts). The project_id may be misspelled, or its first events have not arrived yet (new " +
        "events take about 120 s to become queryable). Call list_projects, or pass project_id explicitly.",
    );
  });
});

describe("no_rows_for_project", () => {
  it("has the exact text", () => {
    expect(noRowsForProjectWarning({ project_id: "ap" }, "ap")).toEqual({
      code: "no_rows_for_project",
      message:
        'No rows matched project_id "ap" in this window. If the project_id may be wrong, call ' +
        "list_projects (or get_status, which checks the whole retained range).",
    });
    expect(noRowsForProjectWarning({}, "ap").message).toContain(
      `the server's DEFAULT_PROJECT_ID "ap"`,
    );
  });

  const EMPTY = () => rowsResult([], []);
  /**
   * The funnel's final aggregate always returns one row, so its empty answer is zero counts.
   * The shared-events count query gets its own result.
   */
  const funnelAnswer = (counts: readonly number[]) => (sql: string) =>
    sql.includes("AS shared_events")
      ? rowsResult(["shared_events"], [[0]])
      : rowsResult(["step1", "step2"], [counts]);
  /** Tool, input, the tool's real empty answer, and a non-empty answer to every query. */
  const TOOLS = [
    [
      "list_events",
      {},
      EMPTY,
      () =>
        rowsResult(
          ["event_kind", "event_name", "approx_events", "first_seen", "last_seen"],
          [["track", "Purchase", 3, "a", "b"]],
        ),
    ],
    [
      "list_property_keys",
      { event_name: "Purchase" },
      EMPTY,
      () => rowsResult(["properties"], [["{}"]]),
    ],
    [
      "metric_timeseries",
      { metric: "events" },
      EMPTY,
      () => rowsResult(["bucket", "value"], [["2026-11-29 00:00:00", 5]]),
    ],
    [
      "funnel",
      { steps: [{ event_name: "a" }, { event_name: "b" }] },
      funnelAnswer([0, 0]),
      funnelAnswer([1, 0]),
    ],
    ["get_user_timeline", { id: "u1" }, EMPTY, undefined],
  ] as const;

  for (const [tool, input, empty, nonEmpty] of TOOLS) {
    describe(tool, () => {
      it("warns on an empty result for the project_id input", async () => {
        const res = expectSuccess(
          await registry.call(
            tool,
            { ...input, project_id: "ap" },
            context(fakeEngine({ query: empty })),
          ),
        );
        expect(res.warnings).toContainEqual(noRowsForProjectWarning({ project_id: "ap" }, "ap"));
      });

      it("warns on an empty result for the server default", async () => {
        const res = expectSuccess(
          await registry.call(
            tool,
            input,
            context(fakeEngine({ query: empty }), { defaultProjectId: "ap" }),
          ),
        );
        expect(res.warnings).toContainEqual(noRowsForProjectWarning({}, "ap"));
      });

      it("does not warn without a project", async () => {
        const res = expectSuccess(
          await registry.call(tool, input, context(fakeEngine({ query: empty }))),
        );
        expect(codes(res.warnings)).not.toContain("no_rows_for_project");
      });

      if (tool === "funnel") {
        it("uses the zero-count aggregate row, not an empty row set", async () => {
          const engine = fakeEngine({ query: funnelAnswer([0, 0]) });
          const res = expectSuccess(
            await registry.call(tool, { ...input, project_id: "ap" }, context(engine)),
          );
          expect(res.row_count).toBeGreaterThan(0);
          expect(engine.queried.some((sql) => sql.includes("AS shared_events"))).toBe(true);
          expect(codes(res.warnings)).toContain("no_rows_for_project");
        });
      }

      if (nonEmpty) {
        it("does not warn when rows match", async () => {
          const res = expectSuccess(
            await registry.call(
              tool,
              { ...input, project_id: "app" },
              context(fakeEngine({ query: nonEmpty })),
            ),
          );
          expect(codes(res.warnings)).not.toContain("no_rows_for_project");
        });
      }
    });
  }

  it("resolve_identity does not warn: an unlinked ID is normal", async () => {
    const res = expectSuccess(
      await registry.call(
        "resolve_identity",
        { id: "u1", project_id: "ap" },
        context(fakeEngine({ query: EMPTY })),
      ),
    );
    expect(codes(res.warnings)).not.toContain("no_rows_for_project");
  });
});
