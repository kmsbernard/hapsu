import assert from "node:assert/strict";
import { test } from "node:test";
import { makeConfig } from "../lib/config.ts";
import { eventId, type Lane } from "../lib/ids.ts";
import { reconcile } from "../lib/reconcile.ts";
import { RunState } from "../lib/state.ts";
import type { LedgerRecord, ReqRecord } from "../lib/types.ts";
import { FakeEngine, type FakeRow } from "./fake-engine.ts";

const RUN = "p2test01";
const PROJECT = "proj";
const T0 = Date.parse("2026-12-01T00:00:00Z");

interface Spec {
  readonly fields: Omit<ReqRecord, "t" | "id" | "at">;
  readonly statuses: readonly number[];
}

function ledger(specs: readonly Spec[]): { records: LedgerRecord[]; at: (id: number) => number } {
  const config = makeConfig({
    runId: RUN,
    mode: "full",
    startedAt: T0,
    ingestUrl: "http://ingest.invalid",
    sendfailUrl: null,
    projectId: PROJECT,
    namespace: "hapsu",
  });
  const records: LedgerRecord[] = [{ t: "run", at: T0, config }];
  const at = (id: number) => T0 + id * 1000;
  specs.forEach((s, id) => {
    records.push({ t: "req", id, at: at(id), ...s.fields });
    s.statuses.forEach((status, i) => {
      records.push({ t: "att", id, n: i + 1, at: at(id) + i * 10 });
      records.push({ t: "res", id, n: i + 1, at: at(id) + i * 10 + 5, status, ms: 5 });
    });
  });
  return { records, at };
}

const traffic = (lo: number, n: number, extra: Partial<ReqRecord> = {}): Spec["fields"] => ({
  kind: "traffic",
  profile: "segment-py",
  target: "main",
  gzip: true,
  retry: true,
  e: [lo, n],
  ...extra,
});

function rowsFor(
  lane: Lane,
  lo: number,
  n: number,
  ingestMs: number,
  table: FakeRow["table"] = "events",
): FakeRow[] {
  return Array.from({ length: n }, (_, i) => ({
    table,
    project_id: PROJECT,
    event_id: eventId(RUN, lane, lo + i),
    ingestMs,
  }));
}

test("reconcile classifies loss, late rows, retries, duplicates, leaks and edges exactly", async () => {
  const ok = [200];
  const specs: Spec[] = [
    /* 0 */ { fields: traffic(0, 100), statuses: ok }, // 3 rows deleted -> loss
    /* 1 */ { fields: traffic(100, 100), statuses: ok }, // seq 150 late
    /* 2 */ { fields: traffic(200, 100), statuses: [0, 200] }, // timeout then 200: both landed
    /* 3 */ { fields: traffic(300, 100, { ident: [0, 10] }), statuses: ok }, // platform dup 350, edge 310 lost
    /* 4 */ { fields: traffic(400, 100), statuses: Array(15).fill(429) }, // abandoned, absent
    /* 5 */ { fields: traffic(500, 100), statuses: [0, 503, 503] }, // not acked but stored
    /* 6 */ { fields: traffic(600, 100, { kind: "schema_violation", x: [0, 2] }), statuses: ok },
    /* 7 */ {
      fields: {
        kind: "byte_rate_limit",
        profile: "segment-py",
        target: "main",
        gzip: true,
        retry: false,
        f: [0, 30],
      },
      statuses: ok,
    },
    /* 8 */ {
      fields: {
        kind: "byte_rate_limit",
        profile: "segment-py",
        target: "main",
        gzip: true,
        retry: false,
        f: [30, 30],
      },
      statuses: [429],
    },
    /* 9 */ {
      fields: {
        kind: "probe",
        profile: "segment-rn",
        target: "main",
        gzip: false,
        retry: true,
        p: [0, 1],
      },
      statuses: ok,
    },
  ];
  // Fill the rest up to 25,050 seqs (three blocks, the last one partial), all fine.
  for (let lo = 700; lo < 25_050; lo += 50) specs.push({ fields: traffic(lo, 50), statuses: ok });
  const { records, at } = ledger(specs);
  const state = RunState.fromRecords(records);
  assert.equal(state.requests.get(4)?.final, "abandoned");
  assert.equal(state.requests.get(5)?.final, null);

  const rows: FakeRow[] = [];
  specs.forEach((s, id) => {
    const ingest = at(id) + 60_000;
    const e = s.fields.e;
    if (e && id !== 4) rows.push(...rowsFor("e", e[0], e[1], ingest));
    if (s.fields.f && id === 7) rows.push(...rowsFor("f", 0, 30, ingest));
    if (s.fields.p) rows.push(...rowsFor("p", 0, 1, ingest));
  });
  const drop = (id: string) =>
    rows.splice(
      rows.findIndex((r) => r.event_id === id && r.table === "events"),
      1,
    );
  for (const s of [5, 6, 7, 650]) drop(eventId(RUN, "e", s));
  // Late: only after the 30-minute margin.
  drop(eventId(RUN, "e", 150));
  rows.push({
    table: "events",
    project_id: PROJECT,
    event_id: eventId(RUN, "e", 150),
    ingestMs: at(1) + 2 * 3_600_000,
  });
  // Harness retry duplicates (request 2 sent twice) and one platform duplicate.
  rows.push(...rowsFor("e", 200, 100, at(2) + 61_000));
  rows.push(...rowsFor("e", 350, 1, at(3) + 62_000));
  // Leaks: an x event, a limited flood event, an ID beyond the ledger, another project's row.
  rows.push(...rowsFor("x", 1, 1, at(6) + 60_000));
  rows.push(...rowsFor("f", 40, 1, at(8) + 60_000));
  rows.push(...rowsFor("e", 25_050, 1, at(9) + 60_000));
  rows.push({
    table: "events",
    project_id: "other",
    event_id: eventId(RUN, "e", 9),
    ingestMs: at(0) + 60_000,
  });
  // Edges: request 3's identify events 300 and 310; 310 lost.
  rows.push(...rowsFor("e", 300, 1, at(3) + 60_000, "identity_edges"));

  const engine = new FakeEngine(rows);
  const r = await reconcile(state, engine, {
    windows: [{ label: "deploy 0", startMs: at(0) - 1, endMs: at(1) + 1 }],
  });

  assert.deepEqual(r.lanes.e, {
    lane: "e",
    sent: 25_050,
    acked: 25_050 - 200,
    ackedPresent: 25_050 - 200 - 4 - 1,
    ackedMissing: 4,
    ackedLate: 1,
    notAckedPresent: 100,
    notAckedAbsent: 100,
    unexpectedIds: 1,
  });
  assert.deepEqual(r.duplicates, {
    duplicateRows: 101,
    duplicateIds: 101,
    retryDuplicateIds: 100,
    platformDuplicateIds: 1,
    rate: 101 / (25_050 - 200 - 4 - 1 + 1 + 100),
    consistent: true,
  });
  assert.equal(r.edges.expected, 2);
  assert.equal(r.edges.present, 1);
  assert.equal(r.edges.missing, 1);
  assert.equal(r.rejectedLeaked, 1);
  assert.equal(r.batchMatesChecked, 100);
  assert.equal(r.batchMatesMissing, 1);
  assert.equal(r.limitedLeaked, 1);
  assert.equal(r.lanes.f.ackedMissing, 0);
  assert.equal(r.lanes.p.ackedPresent, 1);
  assert.deepEqual(
    r.missingSamples.map((m) => m.seq),
    [5, 6, 7, 650],
  );
  assert.equal(r.windows[0]?.ackedMissing, 3);
  // Blocks 1 and 2 (the last one, all of whose 5,050 seqs were sent) are settled by counts
  // alone; only block 0, which holds every anomaly, is listed per ID.
  assert.deepEqual(r.blocks, { total: 3, complete: 2, drilled: 1 });
  assert.ok(engine.statements.length < 20, `issued ${engine.statements.length} statements`);
});

test("a perfect run is settled by one count query per group", async () => {
  const specs: Spec[] = [];
  for (let lo = 0; lo < 30_000; lo += 100)
    specs.push({ fields: traffic(lo, 100), statuses: [200] });
  const { records, at } = ledger(specs);
  const state = RunState.fromRecords(records);
  const rows = specs.flatMap((s, id) =>
    rowsFor("e", (s.fields.e as [number, number])[0], 100, at(id) + 90_000),
  );
  const engine = new FakeEngine(rows);
  const r = await reconcile(state, engine);
  assert.equal(r.lanes.e.ackedMissing, 0);
  assert.equal(r.lanes.e.ackedPresent, 30_000);
  assert.deepEqual(r.blocks, { total: 3, complete: 3, drilled: 0 });
  // counts + edges per group, plus the beyond-ledger check: no per-ID listing of events.
  assert.equal(engine.statements.filter((s) => s.includes("AS blk")).length, 1);
  assert.equal(engine.statements.length, 3);
});

test("groups split when send times span more than the group span", async () => {
  // Two requests three hours apart: two groups, each with its own __ingest_ts window.
  const specs: Spec[] = [
    { fields: traffic(0, 10), statuses: [200] },
    { fields: traffic(10, 10), statuses: [200] },
  ];
  const { records } = ledger(specs);
  const shifted = records.map((r) =>
    (r.t === "req" || r.t === "att" || r.t === "res") && r.id === 1
      ? { ...r, at: r.at + 3 * 3_600_000 }
      : r,
  );
  const state = RunState.fromRecords(shifted);
  const rows = [
    ...rowsFor("e", 0, 10, T0 + 60_000),
    ...rowsFor("e", 10, 10, T0 + 3 * 3_600_000 + 61_000),
  ];
  const engine = new FakeEngine(rows);
  const r = await reconcile(state, engine, { maxBlocksPerGroup: 1 });
  assert.equal(r.lanes.e.ackedMissing, 0);
  assert.equal(r.lanes.e.ackedPresent, 20);
});
