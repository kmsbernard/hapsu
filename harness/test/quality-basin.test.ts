// Issue #67 phase 2 runner (harness/quality/basin.ts): the pure parts, offline. The live run
// itself (`pnpm harness quality-basin`) needs a disposable instance and is never run in CI.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  basinQuery,
  basinRowsToArrays,
  compareEngines,
  dumpedRow,
  dumpSql,
  type EngineResult,
  GUIDE_PROJECT,
  guideQueries,
  normalizeCell,
  pinNow,
  summarize,
  withinApproxBound,
} from "../quality/basin.ts";
import { buildScenario } from "../quality/index.ts";

const GUIDE = fs.readFileSync(
  path.resolve(import.meta.dirname, "../../docs/guides/sql-guide.md"),
  "utf8",
);

describe("guideQueries", () => {
  it("takes every ```sql block of the guide, points it at the project, and says why a block is skipped", () => {
    const queries = guideQueries(GUIDE, "proj_x");
    expect(queries.length).toBe((GUIDE.match(/^```sql$/gm) ?? []).length);
    const runnable = queries.filter((q) => !q.skip);
    expect(runnable.length).toBeGreaterThan(15);
    for (const q of runnable) {
      expect(q.sql).not.toContain(`'${GUIDE_PROJECT}'`);
      expect(q.sql.endsWith(";")).toBe(false);
      expect(q.id).toBe(`guide-L${q.line}`);
    }
    // A DuckDB-only setup block is not a Basin query.
    expect(queries.find((q) => q.sql.startsWith("INSTALL"))?.skip).toMatch(/fragment/);
  });

  it("skips templates and multi-statement blocks", () => {
    const md = [
      "```sql",
      "SELECT * FROM hapsu.events WHERE event_name = '<event>'",
      "```",
      "```sql",
      "SELECT 1; SELECT 2",
      "```",
      "```sql",
      "-- a comment first",
      "SELECT 1 FROM hapsu.events WHERE project_id = 'app-prod' AND occurred_at >= TIMESTAMP '2026-11-01 00:00:00';",
      "```",
    ].join("\n");
    const [template, multi, plain] = guideQueries(md, "p1");
    expect(template?.skip).toMatch(/template/);
    expect(multi?.skip).toMatch(/several/);
    expect(plain?.skip).toBeUndefined();
    expect(plain?.sql).toContain("project_id = 'p1'");
    // A time literal's colons are not a `:name` placeholder.
    expect(plain?.sql).toContain("00:00:00");
  });
});

describe("engine comparison", () => {
  it("normalizes cells both engines may spell differently", () => {
    expect(normalizeCell("2026-11-09 10:00:00")).toBe("2026-11-09T10:00:00");
    expect(normalizeCell("2026-11-09T10:00:00.000Z")).toBe("2026-11-09T10:00:00");
    expect(normalizeCell("2026-11-09T10:00:00.120000+00:00")).toBe("2026-11-09T10:00:00.12");
    expect(normalizeCell("42")).toBe(42);
    expect(normalizeCell(119.50000000001)).toBe(119.5);
    expect(normalizeCell(true)).toBe(1);
    expect(normalizeCell(null)).toBeNull();
    expect(normalizeCell("KR")).toBe("KR");
  });

  it("orders Basin's row objects by its schema", () => {
    expect(basinRowsToArrays([{ name: "b" }, { name: "a" }], [{ a: 1, b: "x" }, { a: 2 }])).toEqual(
      [
        ["x", 1],
        [null, 2],
      ],
    );
  });

  it("classifies each query as same, an engine's error, or a value mismatch", () => {
    const queries = ["q1", "q2", "q3", "q4", "q5"].map((id) => ({ id, sql: "SELECT 1" }));
    const basin = new Map<string, EngineResult>([
      ["q1", { rows: [["2026-11-09 00:00:00", "3"]] }],
      ["q2", { error: "invalid query", status: 400, code: 40004 }],
      ["q3", { rows: [[1]] }],
      ["q4", { rows: [[1]] }],
      ["q5", { error: "x" }],
    ]);
    const duck = new Map<string, EngineResult>([
      ["q1", { rows: [["2026-11-09T00:00:00", 3]] }],
      ["q2", { rows: [[1]] }],
      ["q3", { error: "Binder Error" }],
      ["q4", { rows: [[2]] }],
      ["q5", { error: "y" }],
    ]);
    const verdicts = compareEngines(queries, basin, duck).map((c) => c.verdict);
    expect(verdicts).toEqual([
      "same",
      "basin_error",
      "duckdb_error",
      "value_mismatch",
      "both_error",
    ]);
    const { counts, discrepancies } = summarize(compareEngines(queries, basin, duck));
    expect(counts.same).toBe(1);
    expect(discrepancies).toBe(4);
  });
});

describe("engine comparison: Basin SQL semantics measured live", () => {
  it("accepts approx_distinct estimates within the bound, and nothing else", () => {
    // Measured on the live run of 2026-12-09: 2903 vs exact 2889; 96 vs 97.
    expect(withinApproxBound(2903, 2889)).toBe(true);
    expect(withinApproxBound(96, 97)).toBe(true);
    expect(withinApproxBound(38, 39)).toBe(true);
    expect(withinApproxBound(3000, 2889)).toBe(false);
    expect(withinApproxBound(10, 12)).toBe(false);
    const approx = {
      id: "a",
      sql: "SELECT page_path, approx_distinct(event_id) FROM t GROUP BY 1",
    };
    const exact = { id: "e", sql: "SELECT page_path, COUNT(DISTINCT event_id) FROM t GROUP BY 1" };
    const offByEstimate = new Map<string, EngineResult>([
      [
        "a",
        {
          rows: [
            ["/", 96],
            ["/app", 167],
          ],
        },
      ],
      [
        "e",
        {
          rows: [
            ["/", 96],
            ["/app", 167],
          ],
        },
      ],
    ]);
    const duck = new Map<string, EngineResult>([
      [
        "a",
        {
          rows: [
            ["/", 97],
            ["/app", 167],
          ],
        },
      ],
      [
        "e",
        {
          rows: [
            ["/", 97],
            ["/app", 167],
          ],
        },
      ],
    ]);
    expect(compareEngines([approx, exact], offByEstimate, duck).map((c) => c.verdict)).toEqual([
      "approx",
      "value_mismatch",
    ]);
    // A different key is never an estimate.
    const otherKey = new Map<string, EngineResult>([
      [
        "a",
        {
          rows: [
            ["/x", 97],
            ["/app", 167],
          ],
        },
      ],
    ]);
    expect(compareEngines([approx], otherKey, duck)[0]?.verdict).toBe("value_mismatch");
    const { counts, discrepancies } = summarize(compareEngines([approx], offByEstimate, duck));
    expect(counts.approx).toBe(1);
    expect(discrepancies).toBe(0);
  });

  it("accepts a LIMIT cut through tied rows only when the rows above the tie agree", () => {
    const q = { id: "t", sql: "SELECT id, n FROM t ORDER BY n DESC LIMIT 3" };
    const duck = new Map<string, EngineResult>([
      [
        "t",
        {
          rows: [
            ["a", 3],
            ["b", 1],
            ["c", 1],
          ],
        },
      ],
    ]);
    const tiePick = new Map<string, EngineResult>([
      [
        "t",
        {
          rows: [
            ["a", 3],
            ["d", 1],
            ["b", 1],
          ],
        },
      ],
    ]);
    expect(compareEngines([q], tiePick, duck)[0]?.verdict).toBe("same_up_to_ties");
    const wrongHead = new Map<string, EngineResult>([
      [
        "t",
        {
          rows: [
            ["z", 3],
            ["b", 1],
            ["c", 1],
          ],
        },
      ],
    ]);
    expect(compareEngines([q], wrongHead, duck)[0]?.verdict).toBe("value_mismatch");
    const noLimit = { id: "t", sql: "SELECT id, n FROM t ORDER BY n DESC" };
    expect(compareEngines([noLimit], tiePick, duck)[0]?.verdict).toBe("value_mismatch");
  });

  it("dumps every project when asked, so unfiltered guide queries see the same tables", () => {
    expect(dumpSql("events", null, "2026-12-10 00:00:00", null, 5)).toBe(
      "SELECT * FROM hapsu.events WHERE __ingest_ts >= TIMESTAMP '2026-12-10 00:00:00' ORDER BY event_id, received_at LIMIT 5",
    );
  });
});

describe("Basin access, offline", () => {
  const config = (respond: (url: string, body: string) => Response) => ({
    accountId: "acct",
    bucket: "bkt",
    token: "tok",
    fetch: (async (input: string | URL | Request, init?: RequestInit) =>
      respond(String(input), String(init?.body))) as typeof fetch,
  });

  it("posts the query to the Basin SQL endpoint and returns rows in schema order", async () => {
    let seen = "";
    const res = await basinQuery(
      config((url, body) => {
        seen = `${url} ${body}`;
        return Response.json({
          success: true,
          result: { schema: [{ name: "n" }, { name: "c" }], rows: [{ c: "KR", n: 2 }] },
        });
      }),
      "SELECT 1",
    );
    expect(seen).toBe(
      'https://api.sql.cloudflarestorage.com/api/v1/accounts/acct/basin-sql/query/bkt {"query":"SELECT 1"}',
    );
    expect(res).toEqual({ rows: [[2, "KR"]] });
  });

  it("returns a query error with its status and code instead of throwing", async () => {
    const res = await basinQuery(
      config(() =>
        Response.json(
          {
            success: false,
            result: null,
            errors: [{ code: 40004, message: "invalid query: MIN_BY" }],
          },
          { status: 400 },
        ),
      ),
      "SELECT MIN_BY(a, b) FROM t",
    );
    expect(res).toEqual({ error: "invalid query: MIN_BY", status: 400, code: 40004 });
    const net = await basinQuery(
      {
        ...config(() => new Response()),
        fetch: (() => Promise.reject(new Error("offline"))) as typeof fetch,
      },
      "SELECT 1",
    );
    expect(net.error).toBe("network: offline");
  });

  it("reads rows back in keyset pages and makes JSON columns loadable", () => {
    expect(dumpSql("events", "p", "2026-12-10 00:00:00", null, 10)).toBe(
      "SELECT * FROM hapsu.events WHERE project_id = 'p' AND __ingest_ts >= TIMESTAMP '2026-12-10 00:00:00' ORDER BY event_id, received_at LIMIT 10",
    );
    expect(
      dumpSql(
        "identity_edges",
        "p",
        "2026-12-10 00:00:00",
        { eventId: "e1", receivedAt: "2026-12-10 01:00:00.5" },
        10,
      ),
    ).toContain(
      "AND (event_id > 'e1' OR (event_id = 'e1' AND received_at > TIMESTAMP '2026-12-10 01:00:00.5'))",
    );
    expect(dumpedRow({ properties: '{"a":1}', traits: null, context: "not json" })).toEqual({
      properties: { a: 1 },
      traits: null,
      context: "not json",
    });
  });
});

describe("live replay timeline", () => {
  it("moves the same scenario to another start without changing who did what", () => {
    const here = buildScenario({ persons: 40 });
    const moved = buildScenario({ persons: 40, startMs: here.startMs + 30 * 86_400_000 });
    expect(moved.startMs - here.startMs).toBe(30 * 86_400_000);
    expect(moved.actions.length).toBe(here.actions.length);
    expect(moved.actions.map((a) => [a.personId, a.kind, a.name])).toEqual(
      here.actions.map((a) => [a.personId, a.kind, a.name]),
    );
  });
});

describe("pinned now()", () => {
  it("gives both engines the same rolling window", () => {
    const at = Date.UTC(2026, 11, 10, 3, 4, 5, 678);
    expect(pinNow("WHERE a >= now() - INTERVAL '7 days' AND b < NOW()", at)).toBe(
      "WHERE a >= TIMESTAMP '2026-12-10 03:04:05' - INTERVAL '7 days' AND b < TIMESTAMP '2026-12-10 03:04:05'",
    );
    expect(pinNow("SELECT known_at FROM t", at)).toBe("SELECT known_at FROM t");
  });
});
