import { describe, expect, it } from "vitest";
import type { QueryError, QueryErrorKind } from "../../src/sql/engine.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { context, expectFailure, fakeEngine } from "./helpers.ts";

const registry = createToolRegistry();
const GOOD_SQL = "SELECT event_id FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'";
const KINDS: QueryErrorKind[] = ["budget_rejected", "invalid_sql", "upstream", "timeout", "auth"];

const engineError = (kind: QueryErrorKind): QueryError => ({
  kind,
  message: `engine says ${kind}`,
  status: 400,
  code: 40004,
  retryable: kind === "upstream" || kind === "timeout",
});

describe("engine error envelopes", () => {
  for (const stage of ["explain", "query"] as const) {
    it.each(KINDS)(`${stage} %s`, async (kind) => {
      const err = engineError(kind);
      const engine = fakeEngine(
        stage === "explain"
          ? { explain: { ok: false, error: err } }
          : { query: { ok: false, error: err } },
      );
      const res = expectFailure(await registry.call("run_sql", { sql: GOOD_SQL }, context(engine)));
      expect(res.tool).toBe("run_sql");
      expect(res.error.code).toBe(kind);
      expect(res.error.retryable).toBe(err.retryable);
      expect(res.error.message).toContain(`engine says ${kind}`);
      expect(res.error.hint.length).toBeGreaterThan(20);
      expect(res.error.details).toEqual({ status: 400, engine_code: 40004 });
      expect(res.query).toEqual({ sql: `${GOOD_SQL}\nLIMIT 500`, stage });
      if (stage === "explain") expect(engine.queried).toEqual([]);
    });
  }

  it("hints are specific to the kind", async () => {
    const hint = async (kind: QueryErrorKind) => {
      const engine = fakeEngine({ query: { ok: false, error: engineError(kind) } });
      return expectFailure(await registry.call("run_sql", { sql: GOOD_SQL }, context(engine))).error
        .hint;
    };
    expect(await hint("budget_rejected")).toContain("approx_distinct");
    expect(await hint("budget_rejected")).toContain("Do not add up unique counts");
    expect(await hint("invalid_sql")).toContain("MIN_BY");
    expect(await hint("timeout")).toContain("30 s");
    expect(await hint("auth")).toContain("operator");
    expect(await hint("upstream")).toContain("Retry");
  });

  it("convenience tools return the same envelope", async () => {
    const engine = fakeEngine({ query: { ok: false, error: engineError("timeout") } });
    const res = expectFailure(await registry.call("list_events", {}, context(engine)));
    expect(res).toMatchObject({
      tool: "list_events",
      error: { code: "timeout", retryable: true },
      query: { sql: engine.queried[0], stage: "query" },
    });
  });
});

describe("scan check envelopes", () => {
  it("scan_limit_exceeded carries the estimate and the limit, and nothing runs", async () => {
    const engine = fakeEngine({
      explain: { ok: true, value: { estimatedBytes: 2_000, scans: 100, plan: {}, elapsedMs: 1 } },
    });
    const res = expectFailure(
      await registry.call("run_sql", { sql: GOOD_SQL }, context(engine, { maxScanBytes: 1_000 })),
    );
    expect(res.error).toMatchObject({
      code: "scan_limit_exceeded",
      retryable: false,
      details: { estimated_bytes: 2_000, max_scan_bytes: 1_000 },
    });
    expect(res.error.hint).toContain("__ingest_ts");
    expect(res.query?.stage).toBe("explain");
    expect(engine.queried).toEqual([]);
  });

  it("scan_estimate_unavailable fails closed", async () => {
    const engine = fakeEngine({
      explain: { ok: true, value: { estimatedBytes: null, scans: 100, plan: {}, elapsedMs: 1 } },
    });
    const res = expectFailure(await registry.call("get_status", {}, context(engine)));
    expect(res.error.code).toBe("scan_estimate_unavailable");
    expect(engine.queried).toEqual([]);
  });

  it("convenience tools obey the same scan limit as run_sql", async () => {
    const engine = fakeEngine({
      explain: { ok: true, value: { estimatedBytes: 5_000, scans: 100, plan: {}, elapsedMs: 1 } },
    });
    const ctx = context(engine, { maxScanBytes: 1_000 });
    for (const [tool, input] of [
      ["get_status", {}],
      ["list_events", {}],
      ["list_property_keys", { event_name: "x" }],
      ["resolve_identity", { id: "x" }],
    ] as const) {
      const res = expectFailure(await registry.call(tool, input, ctx));
      expect(res.error.code).toBe("scan_limit_exceeded");
    }
    expect(engine.queried).toEqual([]);
  });
});

describe("guard rejection envelopes", () => {
  const cases: [code: string, sql: string, hint: string][] = [
    ["syntax", "DELETE FROM hapsu.events", "read-only SELECT"],
    ["unknown_table", "SELECT * FROM hapsu.users", "<namespace>.events"],
    [
      "shadowed_table",
      "WITH events AS (SELECT 1 AS x) SELECT x FROM events",
      "may not be called events",
    ],
    [
      "duplicate_name",
      "SELECT 1 FROM hapsu.identity_edges e, hapsu.identity_edges e",
      "its own alias",
    ],
    ["missing_ingest_ts_range", "SELECT event_id FROM hapsu.events", "__ingest_ts >= a - INTERVAL"],
    [
      "invalid_limit",
      "SELECT event_id FROM hapsu.events WHERE __ingest_ts >= now() LIMIT 1.5",
      "integer literal",
    ],
  ];

  it.each(cases)("%s", async (code, sql, hint) => {
    const engine = fakeEngine();
    const res = expectFailure(await registry.call("run_sql", { sql }, context(engine)));
    expect(res.error.code).toBe("guard_rejected");
    expect(res.error.retryable).toBe(false);
    expect(res.error.issues?.map((i) => i.code)).toContain(code);
    expect(res.error.message).toContain("The query was not run");
    expect(res.error.hint).toContain(hint);
    expect(res.query).toEqual({ sql, stage: "guard" });
    expect(engine.explained).toEqual([]);
  });

  it("explains the __ingest_ts rule in the message itself", async () => {
    const res = expectFailure(
      await registry.call(
        "run_sql",
        { sql: "SELECT COUNT(*) FROM hapsu.events WHERE received_at >= now() - INTERVAL '1 day'" },
        context(fakeEngine()),
      ),
    );
    expect(res.error.message).toContain("received_at or occurred_at alone scan every manifest");
  });
});
