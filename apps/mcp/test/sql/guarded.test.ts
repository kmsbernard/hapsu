import { describe, expect, it, vi } from "vitest";
import type {
  ExplainResult,
  QueryEngine,
  QueryError,
  QueryResult,
  Result,
} from "../../src/sql/engine.ts";
import {
  DEFAULT_MAX_SCAN_BYTES,
  formatScanCost,
  maxScanBytesFromEnv,
  runGuardedQuery,
} from "../../src/sql/guarded.ts";

const SQL =
  "SELECT event_id FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day' AND user_id = 'u'";
const MAX = 1_000_000;

const RESULT: QueryResult = {
  columns: [{ name: "event_id", type: "Utf8" }],
  rows: [["e1"]],
  metrics: { bytesScanned: 10, filesScanned: 1, storageRequests: 1, cacheHits: 0 },
  elapsedMs: 5,
};

function fakeEngine(
  explain: Result<ExplainResult, QueryError>,
  query: Result<QueryResult, QueryError> = { ok: true, value: RESULT },
) {
  const engine = {
    explain: vi.fn(async () => explain),
    query: vi.fn(async () => query),
  };
  return engine satisfies QueryEngine;
}

const estimate = (
  estimatedBytes: number | null,
  scans: number | null = 1,
): Result<ExplainResult, QueryError> => ({
  ok: true,
  value: { estimatedBytes, scans, plan: {}, elapsedMs: 1 },
});

describe("runGuardedQuery", () => {
  it("runs guard -> explain -> query on the rewritten SQL", async () => {
    const engine = fakeEngine(estimate(500));
    const res = await runGuardedQuery(engine, SQL, { maxScanBytes: MAX, timeoutMs: 10_000 });
    const executed = `${SQL}\nLIMIT 500`;
    expect(engine.explain).toHaveBeenCalledWith(executed, { timeoutMs: 10_000 });
    expect(engine.query).toHaveBeenCalledWith(executed, { timeoutMs: 10_000 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toMatchObject({
      sql: executed,
      limit: 500,
      estimatedBytes: 500,
      rows: [["e1"]],
    });
    expect(res.value.warnings.map((w) => w.code)).toEqual([
      "identity_column_without_distinct_id",
      "limit_applied",
    ]);
  });

  it("does not call the engine when the guard rejects", async () => {
    const engine = fakeEngine(estimate(0));
    const res = await runGuardedQuery(engine, "SELECT * FROM hapsu.events", { maxScanBytes: MAX });
    expect(res).toMatchObject({ ok: false, error: { kind: "guard_rejected" } });
    expect(!res.ok && res.error.message).toContain("__ingest_ts");
    expect(engine.explain).not.toHaveBeenCalled();
    expect(engine.query).not.toHaveBeenCalled();
  });

  it("blocks before running when the estimate exceeds the threshold", async () => {
    const engine = fakeEngine(estimate(MAX + 1));
    const res = await runGuardedQuery(engine, SQL, { maxScanBytes: MAX });
    expect(res).toMatchObject({
      ok: false,
      error: { kind: "scan_limit_exceeded", estimatedBytes: MAX + 1, maxScanBytes: MAX },
    });
    expect(engine.query).not.toHaveBeenCalled();
  });

  it("allows an estimate equal to the threshold", async () => {
    const engine = fakeEngine(estimate(MAX));
    expect((await runGuardedQuery(engine, SQL, { maxScanBytes: MAX })).ok).toBe(true);
  });

  it("fails closed when the estimate is unknown", async () => {
    const engine = fakeEngine(estimate(null));
    const res = await runGuardedQuery(engine, SQL, { maxScanBytes: MAX });
    expect(res).toMatchObject({ ok: false, error: { kind: "scan_estimate_unavailable" } });
    expect(engine.query).not.toHaveBeenCalled();
  });

  it("passes engine errors through with the stage", async () => {
    const upstream: QueryError = {
      kind: "upstream",
      status: 502,
      message: "bad gateway",
      retryable: true,
    };
    const explainFails = fakeEngine({ ok: false, error: upstream });
    expect(await runGuardedQuery(explainFails, SQL, { maxScanBytes: MAX })).toMatchObject({
      ok: false,
      error: { kind: "upstream", stage: "explain", status: 502 },
    });
    expect(explainFails.query).not.toHaveBeenCalled();

    const budget: QueryError = {
      kind: "budget_rejected",
      status: 400,
      code: 40010,
      message: "budget",
      retryable: false,
    };
    const queryFails = fakeEngine(estimate(1), { ok: false, error: budget });
    expect(await runGuardedQuery(queryFails, SQL, { maxScanBytes: MAX })).toMatchObject({
      ok: false,
      error: { kind: "budget_rejected", stage: "query", code: 40010 },
    });
  });

  it("applies guard options", async () => {
    const engine = fakeEngine(estimate(1));
    const res = await runGuardedQuery(engine, SQL, { maxScanBytes: MAX, defaultLimit: 7 });
    expect(res.ok && res.value.limit).toBe(7);
  });
});

describe("maxScanBytesFromEnv", () => {
  it.each([
    [undefined, DEFAULT_MAX_SCAN_BYTES],
    ["", DEFAULT_MAX_SCAN_BYTES],
    ["abc", DEFAULT_MAX_SCAN_BYTES],
    ["0", DEFAULT_MAX_SCAN_BYTES],
    ["-5", DEFAULT_MAX_SCAN_BYTES],
    [" 1048576 ", 1048576],
  ])("%j -> %d", (raw, expected) => {
    expect(maxScanBytesFromEnv(raw === undefined ? {} : { MAX_SCAN_BYTES: raw })).toBe(expected);
  });
});

describe("default ceiling and plan accounting", () => {
  it("is 200 GB of files, a worst case of $0.50", () => {
    expect(DEFAULT_MAX_SCAN_BYTES).toBe(200_000_000_000);
    expect(formatScanCost(DEFAULT_MAX_SCAN_BYTES)).toBe("200.0 GB ($0.50)");
    expect(formatScanCost(94_859_652)).toBe("94.9 MB ($0.0002)");
  });

  it("refuses a plan that accounts for fewer scans than the query reads", async () => {
    const engine = fakeEngine(estimate(10, 0));
    expect(await runGuardedQuery(engine, SQL, { maxScanBytes: MAX })).toMatchObject({
      ok: false,
      error: { kind: "scan_estimate_unavailable", expectedScans: 1, planScans: 0 },
    });
    expect(engine.query).not.toHaveBeenCalled();
  });

  it("refuses when the plan's scan count is unknown", async () => {
    const engine = fakeEngine(estimate(10, null));
    expect(await runGuardedQuery(engine, SQL, { maxScanBytes: MAX })).toMatchObject({
      ok: false,
      error: { kind: "scan_estimate_unavailable", planScans: null },
    });
  });
});
