import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryEngine } from "../../../apps/mcp/src/sql/engine.ts";
import { guardSql } from "../../../apps/mcp/src/sql/guard.ts";
import { makeConfig } from "../lib/config.ts";
import { blockPrefix } from "../lib/ids.ts";
import { summarizeTail } from "../lib/metrics.ts";
import { reconcile } from "../lib/reconcile.ts";
import { reportJson } from "../lib/report.ts";
import { RunState } from "../lib/state.ts";

/**
 * Full-run size (5.1 M events in 220,000 requests over 24.5 h): the ledger replay, the
 * reconciliation plan and the report must work at this size. The engine answers every block as
 * complete, so this measures the harness, not the fake engine.
 */
test("a 24.5-hour, 5-million-event ledger reconciles with few queries and reports", async () => {
  const RUN = "p2scale1";
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  const config = makeConfig({
    runId: RUN,
    mode: "full",
    startedAt: t0,
    ingestUrl: "http://ingest.invalid",
    sendfailUrl: null,
    projectId: "proj",
    namespace: "hapsu",
  });
  const state = new RunState();
  state.apply({ t: "run", at: t0, config });
  const requests = 220_000;
  const per = 23;
  const span = config.durationS * 1000;
  for (let id = 0; id < requests; id++) {
    const at = t0 + Math.floor((id / requests) * span);
    state.apply({
      t: "req",
      id,
      at,
      kind: "traffic",
      profile: "segment-py",
      target: "main",
      gzip: true,
      retry: true,
      e: [id * per, per],
    });
    state.apply({ t: "att", id, n: 1, at });
    state.apply({ t: "res", id, n: 1, at: at + 40, status: 200, ms: 40 });
  }
  const statements: string[] = [];
  const blocksOf = (sql: string) => {
    const lo = /event_id >= '[^']*-e-(\d+)'/.exec(sql)?.[1];
    const hi = /event_id < '[^']*-e-(\d+)'/.exec(sql)?.[1];
    return [Number(lo), hi === undefined ? Number(lo) : Number(hi)] as const;
  };
  const engine: QueryEngine = {
    explain: () => Promise.reject(new Error("unused")),
    query: async (sql) => {
      assert.ok(guardSql(sql).ok);
      statements.push(sql);
      const metrics = { bytesScanned: 0, filesScanned: 0, storageRequests: 0, cacheHits: 0 };
      if (sql.includes("AS blk")) {
        const [lo, hi] = blocksOf(sql);
        const rows: unknown[][] = [];
        for (let s = lo; s < hi; s += 10_000) {
          const n = Math.min(10_000, hi - s);
          rows.push([blockPrefix(RUN, "e", s / 10_000), n, n]);
        }
        const columns = ["blk", "n_rows", "n_ids"].map((name) => ({ name, type: "" }));
        return { ok: true, value: { columns, rows, metrics, elapsedMs: 1 } };
      }
      const columns = ["event_id", "n"].map((name) => ({ name, type: "" }));
      return { ok: true, value: { columns, rows: [], metrics, elapsedMs: 1 } };
    },
  };
  const started = Date.now();
  const r = await reconcile(state, engine);
  assert.equal(r.lanes.e.ackedPresent, requests * per);
  assert.equal(r.lanes.e.ackedMissing, 0);
  assert.equal(r.blocks.drilled, 0);
  const counts = statements.filter((s) => s.includes("AS blk")).length;
  assert.ok(counts >= 24 && counts <= 30, `${counts} count queries`);
  assert.ok(statements.length <= 2 * counts + 2, `${statements.length} statements`);
  const json = reportJson({
    state,
    recon: r,
    reconError: null,
    tail: summarizeTail([], "proj"),
    workers: null,
    pipelines: null,
    generatedAt: new Date(),
  });
  assert.ok(json.verdict);
  assert.ok(Date.now() - started < 60_000);
});
