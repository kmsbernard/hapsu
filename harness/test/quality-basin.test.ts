// Issue #67 phase 2 runner (harness/quality/basin.ts): the pure parts, offline. The live run
// itself (`pnpm harness quality-basin`) needs a disposable instance and is never run in CI.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runQualityBasin } from "../cli/quality-basin.ts";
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
  unlimitedId,
  unlimitedQueries,
  withinApproxBound,
} from "../quality/basin.ts";
import { buildScenario } from "../quality/index.ts";
import type { Row } from "../quality/questions.ts";
import { sqlShape } from "../quality/sql-shape.ts";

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

/** Verdict of one query; `all` is DuckDB's result without the LIMIT. */
function verdict(sql: string, basin: Row[], duck: Row[], all?: Row[]) {
  const duckdb = new Map<string, EngineResult>([["q", { rows: duck }]]);
  if (all) duckdb.set(unlimitedId("q"), { rows: all });
  return compareEngines([{ id: "q", sql }], new Map([["q", { rows: basin }]]), duckdb)[0]?.verdict;
}

describe("same_up_to_ties: only the rows at the boundary sort key may differ", () => {
  const byCount = "SELECT id, n FROM t ORDER BY n DESC LIMIT 3";
  const all: Row[] = [
    ["a", 3],
    ["b", 1],
    ["c", 1],
    ["d", 1],
  ];
  const duck = all.slice(0, 3);

  it("accepts another pick of the tied rows, proven by the result without the LIMIT", () => {
    const pick: Row[] = [
      ["a", 3],
      ["d", 1],
      ["b", 1],
    ];
    expect(verdict(byCount, pick, duck, all)).toBe("same_up_to_ties");
    expect(verdict(byCount, pick, duck)).toBe("value_mismatch");
    expect(verdict("SELECT id, n FROM t ORDER BY n DESC", pick, duck, all)).toBe("value_mismatch");
    expect(verdict("SELECT id, n FROM t LIMIT 3", pick, duck, all)).toBe("value_mismatch");
  });

  it("rejects a tied row that is not in the full result, or is there only once", () => {
    const invented: Row[] = [
      ["a", 3],
      ["zz", 1],
      ["b", 1],
    ];
    expect(verdict(byCount, invented, duck, all)).toBe("value_mismatch");
    const repeated: Row[] = [
      ["a", 3],
      ["b", 1],
      ["b", 1],
    ];
    expect(verdict(byCount, repeated, duck, all)).toBe("value_mismatch");
  });

  it("rejects any difference above the boundary, and another boundary", () => {
    const wrongHead: Row[] = [
      ["z", 3],
      ["b", 1],
      ["c", 1],
    ];
    expect(verdict(byCount, wrongHead, duck, all)).toBe("value_mismatch");
    const wrongBoundary: Row[] = [
      ["a", 3],
      ["b", 1],
      ["c", 0],
    ];
    expect(verdict(byCount, wrongBoundary, duck, all)).toBe("value_mismatch");
  });

  it("rejects a difference when the LIMIT cut nothing", () => {
    expect(verdict(byCount, [["wrong", 1]], [["correct", 1]])).toBe("value_mismatch");
    expect(verdict(byCount, [["wrong", 1]], [["correct", 1]], [["correct", 1]])).toBe(
      "value_mismatch",
    );
    // Exactly as many rows as the limit: every row belongs to the result.
    const pick: Row[] = [
      ["a", 3],
      ["b", 1],
      ["d", 1],
    ];
    expect(verdict(byCount, pick, duck, duck)).toBe("value_mismatch");
  });

  it("rejects wrong text behind a text tie-breaker", () => {
    const sql = "SELECT id, n FROM t ORDER BY n DESC, id ASC LIMIT 2";
    const right: Row[] = [
      ["a", 3],
      ["b", 1],
    ];
    const wrong: Row[] = [
      ["a", 3],
      ["z", 1],
    ];
    expect(verdict(sql, wrong, right)).toBe("value_mismatch");
    // Even if "z" exists further down: its sort key is another one.
    expect(verdict(sql, wrong, right, [...right, ["z", 1]])).toBe("value_mismatch");
  });

  it("rejects wrong text in a text-only ordered result", () => {
    const sql = "SELECT id FROM t ORDER BY id ASC LIMIT 2";
    expect(verdict(sql, [["wrong1"], ["wrong2"]], [["a"], ["b"]])).toBe("value_mismatch");
    expect(verdict(sql, [["wrong1"], ["wrong2"]], [["a"], ["b"]], [["a"], ["b"], ["c"]])).toBe(
      "value_mismatch",
    );
  });
});

describe("approx: only approx_distinct columns may differ", () => {
  const counts =
    "SELECT platform, COUNT(*) AS n, approx_distinct(event_id) AS users FROM t GROUP BY 1";

  it("accepts an estimate within the bound next to equal exact columns", () => {
    expect(verdict(counts, [["web", 100, 101]], [["web", 100, 100]])).toBe("approx");
    expect(verdict(counts, [["web", 100, 110]], [["web", 100, 100]])).toBe("value_mismatch");
  });

  it("rejects an exact count that is off by one", () => {
    expect(verdict(counts, [["web", 101, 100]], [["web", 100, 100]])).toBe("value_mismatch");
  });

  it("rejects a wrong numeric grouping key, and pairs rows by it", () => {
    const sql = "SELECT cohort, approx_distinct(event_id) FROM t GROUP BY 1";
    expect(verdict(sql, [[101, 100]], [[100, 100]])).toBe("value_mismatch");
    const duck: Row[] = [
      [1, 500],
      [2, 100],
    ];
    expect(
      verdict(
        sql,
        [
          [2, 101],
          [1, 501],
        ],
        duck,
      ),
    ).toBe("approx");
    expect(
      verdict(
        sql,
        [
          [1, 100],
          [2, 500],
        ],
        duck,
      ),
    ).toBe("value_mismatch");
  });

  it("keeps values derived from an estimate, and estimates it cannot place, exact", () => {
    const derived = "SELECT platform, approx_distinct(a) + COUNT(*) AS x FROM t GROUP BY 1";
    expect(verdict(derived, [["web", 101]], [["web", 100]])).toBe("value_mismatch");
    const inner = "SELECT u FROM (SELECT approx_distinct(a) AS u FROM t) x";
    expect(verdict(inner, [[101]], [[100]])).toBe("value_mismatch");
  });
});

describe("sqlShape", () => {
  it("reads the outermost SELECT only", () => {
    const shape = sqlShape(`-- LIMIT 9, approx_distinct(x)
WITH w AS (SELECT a, b FROM t ORDER BY a LIMIT 5)
SELECT w.project_id, DATE_TRUNC('day, FROM', w.at) AS day, COUNT(*) n, /* , */ approx_distinct(CASE WHEN b THEN a END) AS "Users"
FROM w WHERE x = 'LIMIT 3' GROUP BY 1, 2 ORDER BY n DESC NULLS LAST, project_id, 2 LIMIT 10 -- end`);
    expect(shape.columns).toEqual([
      { name: "project_id", approx: false },
      { name: "day", approx: false },
      { name: "n", approx: false },
      { name: null, approx: true },
    ]);
    expect(shape.orderBy).toEqual([2, 0, 1]);
    expect(shape.limit).toBe(10);
    expect(shape.withoutLimit).toMatch(/project_id, 2$/);
  });

  it("gives up, so the comparison stays exact, on what it cannot read", () => {
    expect(sqlShape("SELECT * FROM t ORDER BY a LIMIT 3").orderBy).toBeNull();
    expect(sqlShape("SELECT a FROM t ORDER BY hidden LIMIT 3").orderBy).toBeNull();
    expect(sqlShape("SELECT a FROM t UNION ALL SELECT b FROM u ORDER BY 1 LIMIT 3").columns).toBe(
      null,
    );
    expect(sqlShape("SELECT a FROM t ORDER BY a LIMIT 3 OFFSET 2").limit).toBeNull();
    expect(sqlShape("SELECT 'open FROM t").columns).toBeNull();
  });

  it("places every approx_distinct and every ORDER BY ... LIMIT of the guide", () => {
    const queries = guideQueries(GUIDE, "p").filter((q) => !q.skip);
    const limited = queries.filter((q) => /ORDER BY [^()]*LIMIT \d+$/.test(q.sql));
    expect(limited.length).toBeGreaterThan(3);
    expect(unlimitedQueries(queries).map((q) => q.id)).toEqual(
      limited.map((q) => unlimitedId(q.id)),
    );
    for (const { id, sql } of queries) {
      const code = sql.replace(/--.*$/gm, "");
      const estimates = sqlShape(sql).columns?.filter((c) => c.approx).length ?? 0;
      expect([id, estimates]).toEqual([id, (code.match(/approx_distinct\(/g) ?? []).length]);
    }
  });
});

const haveUv = spawnSync("uv", ["--version"], { stdio: "ignore" }).status === 0;

describe("evaluate.py", () => {
  // Like python-parity: in GitHub Actions a missing uv fails instead of skipping.
  it.skipIf(!haveUv && !process.env.GITHUB_ACTIONS)(
    "keeps a stored __ingest_ts, and stamps one only on rows without it",
    { timeout: 120_000 },
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-evaluate-"));
      try {
        const row = { project_id: "p", received_at: "2026-12-09T12:00:00Z" };
        const rows = [
          { ...row, event_id: "live", __ingest_ts: "2026-12-09T12:10:00Z" },
          { ...row, event_id: "offline" },
        ];
        const jsonl = rows.map((r) => `${JSON.stringify(r)}\n`).join("");
        fs.writeFileSync(path.join(dir, "events.jsonl"), jsonl);
        fs.writeFileSync(path.join(dir, "edges.jsonl"), jsonl);
        const tables = ["events", "identity_edges"];
        fs.writeFileSync(
          path.join(dir, "queries.json"),
          JSON.stringify(
            tables.flatMap((t) => [
              {
                id: `${t}-after`,
                sql: `SELECT COUNT(*) FROM hapsu.${t} WHERE __ingest_ts >= TIMESTAMP '2026-12-09 12:05:00'`,
              },
              { id: t, sql: `SELECT event_id, __ingest_ts FROM hapsu.${t} ORDER BY 1` },
            ]),
          ),
        );
        const script = path.resolve(import.meta.dirname, "../quality/evaluate.py");
        const run = spawnSync("uv", ["run", "-q", "--script", script, dir], { encoding: "utf8" });
        expect(run.stderr).toBe("");
        expect(run.status).toBe(0);
        const results = JSON.parse(fs.readFileSync(path.join(dir, "results.json"), "utf8"));
        expect(results).toEqual(
          tables.flatMap((t) => [
            { id: `${t}-after`, rows: [[1]] },
            {
              id: t,
              rows: [
                ["live", "2026-12-09T12:10:00"],
                ["offline", "2026-12-09T12:00:02"],
              ],
            },
          ]),
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("quality-basin CLI, offline", () => {
  let dir: string;
  let output: string[];
  const fetchStub = vi.fn<typeof fetch>();
  const replayFile = () => path.join(dir, "replay.json");
  const saved = () => JSON.parse(fs.readFileSync(replayFile(), "utf8"));
  const save = (protocols: string[], statuses: Record<string, Record<string, number>>) =>
    fs.writeFileSync(
      replayFile(),
      JSON.stringify({
        persons: 20,
        startMs: Date.UTC(2026, 10, 17),
        protocols,
        sentFrom: "2026-12-09T19:00:00.000Z",
        sentTo: "2026-12-09T20:00:00.000Z",
        statuses,
      }),
    );
  const replay = (...args: string[]) =>
    runQualityBasin([
      ..."replay --ingest-url https://ingest.invalid --confirm-live --persons 20".split(" "),
      ...["--rps", "1000000", "--concurrency", "64", "--out", dir, ...args],
    ]);
  const query = (...args: string[]) => runQualityBasin(["query", "--out", dir, ...args]);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-quality-basin-"));
    output = [];
    const capture = (...parts: unknown[]) => void output.push(parts.join(" "));
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    fetchStub.mockReset().mockImplementation(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchStub);
    vi.stubEnv("BASIN_ACCOUNT_ID", "acct");
    vi.stubEnv("BASIN_BUCKET", "bkt");
    vi.stubEnv("BASIN_SQL_TOKEN", "tok");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sends a protocol with failed requests again on resume, and skips it once it is complete", async () => {
    // As an earlier version saved it: listed as replayed although a request failed.
    save(["segment"], { segment: { "500": 1 } });
    expect(await replay("--protocol", "segment")).toBe(0);
    const sent = fetchStub.mock.calls.length;
    expect(sent).toBeGreaterThan(100);
    expect(saved()).toMatchObject({ protocols: ["segment"], statuses: { segment: { 200: sent } } });

    expect(await replay("--protocol", "segment")).toBe(0);
    expect(fetchStub.mock.calls.length).toBe(sent);
    expect(output.join("\n")).toContain("segment: already replayed");
  });

  it("does not record a protocol as replayed when one request fails, and keeps failing", async () => {
    fetchStub.mockImplementationOnce(async () => new Response("", { status: 400 }));
    expect(await replay("--protocol", "segment")).toBe(1);
    expect(saved().protocols).toEqual([]);
    expect(saved().statuses.segment["400"]).toBe(1);
    // Another protocol's success does not hide it.
    expect(await replay("--protocol", "posthog")).toBe(1);
    expect(saved().protocols).toEqual(["posthog"]);
    expect(output.at(-1)).toContain("not fully replayed: segment");
  });

  it("refuses an unknown --protocol without a request", async () => {
    save(["segment"], { segment: { "200": 5 } });
    for (const args of [["--protocol", "typo"], ["--protocol"]]) {
      expect(await query(...args)).toBe(1);
      expect(await replay(...args)).toBe(1);
      expect(output.at(-1)).toContain("Unknown --protocol");
    }
    expect(fetchStub).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, "basin-report.json"))).toBe(false);
  });

  it("refuses a query of protocols without a completed replay, without a request", async () => {
    save(["segment", "mixpanel"], { segment: { "200": 5 }, mixpanel: { "200": 4, "500": 1 } });
    for (const protocol of ["posthog", "mixpanel"]) {
      expect(await query("--protocol", protocol)).toBe(1);
      expect(output.at(-1)).toContain(`no completed replay of ${protocol}`);
    }
    save([], {});
    expect(await query()).toBe(1);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, "basin-report.json"))).toBe(false);
  });
});
