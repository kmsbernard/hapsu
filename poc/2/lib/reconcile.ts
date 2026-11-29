/**
 * Loss accounting: reconciles the ledger with what the tables hold.
 *
 * Ledger categories, per main-lane (`e`) event:
 *
 * | category                 | acknowledged | in `events` | meaning                                  |
 * |--------------------------|--------------|-------------|------------------------------------------|
 * | acked_present            | yes          | yes         | the guarantee held                       |
 * | acked_missing            | yes          | no          | **loss** — the pass criterion is 0       |
 * | acked_late               | yes          | only late   | present, but after the late margin       |
 * | not_acked_present        | no           | yes         | allowed by at-least-once (e.g. timeout)  |
 * | not_acked_absent         | no           | no          | the SDK would retry or drop; not a loss  |
 *
 * plus `unexpected_ids` (rows in the run's ID space that the ledger never sent) and duplicates:
 * `duplicate_rows = rows − distinct IDs`, split into IDs the harness sent more than once (its own
 * retries after an unknown outcome) and IDs sent once (duplicated downstream of the Worker).
 *
 * Fault lanes: `x` events must be absent (rejected as designed), and the good events sent in the
 * same requests must be present. `f` events (byte flood) must be present when their request was
 * acknowledged and absent when it was limited. `p` probes follow the `e` rules.
 *
 * Query plan, exact without scanning the table repeatedly:
 *
 * 1. Seqs are grouped into blocks of 10,000 and blocks into groups whose send times span at most
 *    `groupSpanMs` (1 h). One `blockCountsSql` per group: COUNT(*) and COUNT(DISTINCT event_id)
 *    per block, bounded by the group's send window (− 10 min, + late margin) and its ID range.
 * 2. A block whose distinct count equals the number of seqs sent is complete: every sent seq is
 *    present (IDs are bounded to the block, so nothing else can fill the count). Only other
 *    blocks are listed one row per ID (`idCountsSql`, ≤ 10,000 rows = one page), and IDs still
 *    missing are searched again without the upper time bound to tell late rows from losses.
 * 3. If a group has duplicate rows, `idCountsSql(dupsOnly)` lists them (paged).
 * 4. `identity_edges` is listed per group (about 2% of events are identify).
 * 5. Lanes x, f and p are listed once over the whole run (they are small).
 *
 * At 5 M events: ~26 groups → ~26 count queries, ~26 edge listings, a few duplicate and drill
 * queries. Each reads only `event_id`, `project_id` and `__ingest_ts` of about one hour of files.
 */

import type { QueryEngine, QueryResult } from "../../../apps/mcp/src/sql/engine.ts";
import type { RunConfig } from "./config.ts";
import { BLOCK_SIZE, blockOf, type Lane, parseBlockPrefix, parseEventId } from "./ids.ts";
import {
  blockCountsSql,
  idCountsSql,
  MAX_LIMIT,
  type Scope,
  type Table,
  type Window,
} from "./sql.ts";
import type { ReqState, RunState } from "./state.ts";

export interface QueryLogEntry {
  readonly purpose: string;
  readonly bytesScanned: number | null;
  readonly filesScanned: number | null;
  readonly elapsedMs: number;
  readonly rows: number;
}

export interface MissingSample {
  readonly lane: Lane;
  readonly seq: number;
  readonly request: number;
  readonly kind: string;
  readonly statuses: readonly number[];
}

export interface LaneReconciliation {
  readonly lane: Lane;
  readonly sent: number;
  readonly acked: number;
  readonly ackedPresent: number;
  readonly ackedMissing: number;
  readonly ackedLate: number;
  readonly notAckedPresent: number;
  readonly notAckedAbsent: number;
  readonly unexpectedIds: number;
}

export interface DuplicateStats {
  readonly duplicateRows: number;
  readonly duplicateIds: number;
  readonly retryDuplicateIds: number;
  readonly platformDuplicateIds: number;
  /** duplicate rows / distinct present IDs. */
  readonly rate: number;
  /** Whether the per-ID listing matched rows − distinct from the counts (consistency check). */
  readonly consistent: boolean;
}

export interface EdgeReconciliation {
  readonly expected: number;
  readonly present: number;
  readonly missing: number;
  readonly late: number;
  readonly notAckedPresent: number;
  readonly unexpected: number;
  readonly duplicateRows: number;
}

export interface WindowLoss {
  readonly label: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly ackedEvents: number;
  readonly ackedMissing: number;
}

export interface Reconciliation {
  readonly lanes: Record<Lane, LaneReconciliation>;
  readonly duplicates: DuplicateStats;
  readonly edges: EdgeReconciliation;
  /** x events (rejected as designed) found in `events`. Must be 0. */
  readonly rejectedLeaked: number;
  /** Good events in acknowledged requests that also carried x events, missing. Must be 0. */
  readonly batchMatesMissing: number;
  readonly batchMatesChecked: number;
  /** f events of limited (429) requests found in `events`. Must be 0. */
  readonly limitedLeaked: number;
  readonly windows: WindowLoss[];
  readonly missingSamples: MissingSample[];
  readonly queries: QueryLogEntry[];
  readonly blocks: { readonly total: number; readonly complete: number; readonly drilled: number };
}

export interface ReconcileOptions {
  readonly groupSpanMs?: number;
  readonly maxBlocksPerGroup?: number;
  /** Labeled time windows (deploys, send failure) whose acknowledged events are counted apart. */
  readonly windows?: readonly { label: string; startMs: number; endMs: number }[];
  readonly retries?: number;
}

const BEFORE_MS = 10 * 60_000;

class Runner {
  readonly log: QueryLogEntry[] = [];
  constructor(
    private readonly engine: QueryEngine,
    private readonly retries: number,
  ) {}

  async run(purpose: string, sql: string): Promise<QueryResult> {
    let last = "";
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const res = await this.engine.query(sql);
      if (res.ok) {
        this.log.push({
          purpose,
          bytesScanned: res.value.metrics.bytesScanned,
          filesScanned: res.value.metrics.filesScanned,
          elapsedMs: res.value.elapsedMs,
          rows: res.value.rows.length,
        });
        return res.value;
      }
      last = `${res.error.kind}: ${res.error.message}`;
      if (!res.error.retryable) break;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
    throw new Error(`query failed (${purpose}): ${last}`);
  }

  /** Pages an ID listing until a short page. Returns event_id → row count. */
  async idCounts(purpose: string, page: (offset: number) => string): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (let offset = 0; ; offset += MAX_LIMIT) {
      const res = await this.run(purpose, page(offset));
      const idCol = res.columns.findIndex((c) => c.name === "event_id");
      const nCol = res.columns.findIndex((c) => c.name === "n");
      for (const row of res.rows) out.set(String(row[idCol]), Number(row[nCol]));
      if (res.rows.length < MAX_LIMIT) return out;
    }
  }
}

/** Per-seq ledger facts for one lane, in typed arrays (5 M seqs ≈ 30 MB). */
class LaneLedger {
  readonly attempts: Uint16Array;
  readonly acked: Uint8Array;
  readonly ident: Uint8Array;
  readonly req: Int32Array;
  /** 1 present in window, 2 present only after it (late). */
  readonly present: Uint8Array;
  readonly blockMin: Float64Array;
  readonly blockMax: Float64Array;
  readonly blockSent: Uint32Array;

  constructor(readonly size: number) {
    this.attempts = new Uint16Array(size);
    this.acked = new Uint8Array(size);
    this.ident = new Uint8Array(size);
    this.req = new Int32Array(size).fill(-1);
    this.present = new Uint8Array(size);
    const blocks = Math.ceil(size / BLOCK_SIZE);
    this.blockMin = new Float64Array(blocks).fill(Number.POSITIVE_INFINITY);
    this.blockMax = new Float64Array(blocks).fill(Number.NEGATIVE_INFINITY);
    this.blockSent = new Uint32Array(blocks);
  }

  add(rs: ReqState, range: readonly [number, number] | undefined): void {
    if (!range || rs.attempts === 0) return;
    const ident = new Set(rs.rec.ident ?? []);
    const last = rs.ackAttemptAt ?? rs.lastAttemptAt ?? rs.rec.at;
    for (let i = 0; i < range[1]; i++) {
      const seq = range[0] + i;
      if (seq >= this.size) continue;
      if (this.attempts[seq] === 0) {
        const b0 = blockOf(seq);
        this.blockSent[b0] = (this.blockSent[b0] as number) + 1;
      }
      this.attempts[seq] = Math.min(65535, (this.attempts[seq] as number) + rs.attempts);
      if (rs.final === "acked") this.acked[seq] = 1;
      if (ident.has(i)) this.ident[seq] = 1;
      this.req[seq] = rs.rec.id;
      const b = blockOf(seq);
      this.blockMin[b] = Math.min(this.blockMin[b] as number, rs.rec.at);
      this.blockMax[b] = Math.max(this.blockMax[b] as number, last);
    }
  }
}

function laneSummary(lane: Lane, L: LaneLedger, unexpected: number): LaneReconciliation {
  let sent = 0;
  let acked = 0;
  let ackedPresent = 0;
  let ackedMissing = 0;
  let ackedLate = 0;
  let notAckedPresent = 0;
  let notAckedAbsent = 0;
  for (let s = 0; s < L.size; s++) {
    if (L.attempts[s] === 0) continue;
    sent++;
    const present = L.present[s] as number;
    if (L.acked[s]) {
      acked++;
      if (present === 1) ackedPresent++;
      else if (present === 2) ackedLate++;
      else ackedMissing++;
    } else if (present) notAckedPresent++;
    else notAckedAbsent++;
  }
  return {
    lane,
    sent,
    acked,
    ackedPresent,
    ackedMissing,
    ackedLate,
    notAckedPresent,
    notAckedAbsent,
    unexpectedIds: unexpected,
  };
}

interface Group {
  readonly firstBlock: number;
  readonly lastBlock: number;
  readonly window: Window;
}

function groups(L: LaneLedger, spanMs: number, maxBlocks: number, lateMs: number): Group[] {
  const out: Group[] = [];
  const blocks = L.blockSent.length;
  let start = -1;
  let lo = 0;
  let hi = 0;
  const close = (end: number) => {
    if (start >= 0) {
      out.push({
        firstBlock: start,
        lastBlock: end,
        window: { loMs: lo - BEFORE_MS, hiMs: hi + lateMs },
      });
    }
    start = -1;
  };
  for (let b = 0; b < blocks; b++) {
    if (L.blockSent[b] === 0) {
      close(b - 1);
      continue;
    }
    const bMin = L.blockMin[b] as number;
    const bMax = L.blockMax[b] as number;
    if (start >= 0 && (Math.max(hi, bMax) - lo > spanMs || b - start >= maxBlocks)) close(b - 1);
    if (start < 0) {
      start = b;
      lo = bMin;
      hi = bMax;
    } else {
      lo = Math.min(lo, bMin);
      hi = Math.max(hi, bMax);
    }
  }
  close(blocks - 1);
  return out;
}

export async function reconcile(
  state: RunState,
  engine: QueryEngine,
  options: ReconcileOptions = {},
): Promise<Reconciliation> {
  const c = state.config as RunConfig;
  const scope: Scope = { namespace: c.namespace, projectId: c.projectId, runId: c.runId };
  const runner = new Runner(engine, options.retries ?? 3);
  const lateMs = c.lateMarginS * 1000;
  const spanMs = options.groupSpanMs ?? 3_600_000;
  const maxBlocks = options.maxBlocksPerGroup ?? 50;

  const ledgers: Record<Lane, LaneLedger> = {
    e: new LaneLedger(state.next.e),
    p: new LaneLedger(state.next.p),
    x: new LaneLedger(state.next.x),
    f: new LaneLedger(state.next.f),
  };
  for (const rs of state.requests.values()) {
    for (const lane of ["e", "p", "x", "f"] as const) ledgers[lane].add(rs, rs.rec[lane]);
  }
  const E = ledgers.e;

  let completeBlocks = 0;
  let drilledBlocks = 0;
  let unexpectedE = 0;
  let countDupRows = 0;
  const dupCounts = new Map<number, number>();
  const edgeRows = new Map<number, number>();
  let edgeUnexpected = 0;
  let edgeLate = 0;

  const seqOf = (id: string, lane: Lane): number | null => {
    const parsed = parseEventId(id);
    return parsed && parsed.runId === c.runId && parsed.lane === lane ? parsed.seq : null;
  };

  for (const g of groups(E, spanMs, maxBlocks, lateMs)) {
    const seqLo = g.firstBlock * BLOCK_SIZE;
    const seqHi = Math.min((g.lastBlock + 1) * BLOCK_SIZE, E.size);
    const counts = await runner.run(
      `events blocks ${g.firstBlock}-${g.lastBlock}`,
      blockCountsSql(scope, "e", g.window, seqLo, seqHi),
    );
    const col = (name: string) => counts.columns.findIndex((x) => x.name === name);
    const byBlock = new Map<number, { rows: number; ids: number }>();
    for (const row of counts.rows) {
      const b = parseBlockPrefix(c.runId, "e", String(row[col("blk")]));
      if (b === null) continue;
      byBlock.set(b, { rows: Number(row[col("n_rows")]), ids: Number(row[col("n_ids")]) });
    }

    for (let b = g.firstBlock; b <= g.lastBlock; b++) {
      const sent = E.blockSent[b] as number;
      const found = byBlock.get(b) ?? { rows: 0, ids: 0 };
      countDupRows += found.rows - found.ids;
      const bLo = b * BLOCK_SIZE;
      const bHi = Math.min(bLo + BLOCK_SIZE, E.size);
      const blockFull = sent === bHi - bLo;
      if (found.ids === sent && blockFull) {
        completeBlocks++;
        E.present.fill(1, bLo, bHi);
        continue;
      }
      drilledBlocks++;
      const ids = await runner.idCounts(`events ids block ${b}`, (offset) =>
        idCountsSql(scope, "events", "e", g.window, bLo, bHi, { offset }),
      );
      for (const id of ids.keys()) {
        const seq = seqOf(id, "e");
        if (seq === null || seq >= E.size || E.attempts[seq] === 0) unexpectedE++;
        else E.present[seq] = 1;
      }
      let missingAcked = false;
      for (let s = bLo; s < bHi; s++) if (E.acked[s] && !E.present[s]) missingAcked = true;
      if (missingAcked) {
        const late = await runner.idCounts(`events late block ${b}`, (offset) =>
          idCountsSql(scope, "events", "e", { loMs: g.window.loMs, hiMs: null }, bLo, bHi, {
            offset,
          }),
        );
        for (const id of late.keys()) {
          const seq = seqOf(id, "e");
          if (seq !== null && seq < E.size && !E.present[seq] && (E.attempts[seq] as number) > 0)
            E.present[seq] = 2;
        }
      }
    }

    if (byBlock.size > 0 && [...byBlock.values()].some((v) => v.rows > v.ids)) {
      const dups = await runner.idCounts(`events dups ${g.firstBlock}-${g.lastBlock}`, (offset) =>
        idCountsSql(scope, "events", "e", g.window, seqLo, seqHi, { dupsOnly: true, offset }),
      );
      for (const [id, n] of dups) {
        const seq = seqOf(id, "e");
        if (seq !== null) dupCounts.set(seq, n);
      }
    }

    const edges = await runner.idCounts(`edges ${g.firstBlock}-${g.lastBlock}`, (offset) =>
      idCountsSql(scope, "identity_edges", "e", g.window, seqLo, seqHi, { offset }),
    );
    const record = (map: Map<string, number>, late: boolean) => {
      for (const [id, n] of map) {
        const seq = seqOf(id, "e");
        if (seq === null || seq >= E.size || !E.ident[seq]) {
          if (!late) edgeUnexpected++;
          continue;
        }
        if (!edgeRows.has(seq)) {
          edgeRows.set(seq, n);
          if (late) edgeLate++;
        }
      }
    };
    record(edges, false);
    let edgeMissing = false;
    for (let s = seqLo; s < seqHi && !edgeMissing; s++) {
      if (E.ident[s] && E.acked[s] && !edgeRows.has(s)) edgeMissing = true;
    }
    if (edgeMissing) {
      record(
        await runner.idCounts(`edges late ${g.firstBlock}-${g.lastBlock}`, (offset) =>
          idCountsSql(
            scope,
            "identity_edges",
            "e",
            { loMs: g.window.loMs, hiMs: null },
            seqLo,
            seqHi,
            { offset },
          ),
        ),
        true,
      );
    }
  }

  // Small lanes: one listing each over the whole run.
  const runWindow: Window = { loMs: c.startedAt - BEFORE_MS, hiMs: null };
  // Main-lane IDs beyond the last seq the ledger allocated: must be none.
  const beyond = await runner.idCounts("events beyond ledger", (offset) =>
    idCountsSql(scope, "events", "e", runWindow, E.size, 10 ** 10, { offset }),
  );
  unexpectedE += beyond.size;
  const unexpectedSmall: Record<Lane, number> = { e: unexpectedE, p: 0, x: 0, f: 0 };
  for (const lane of ["p", "x", "f"] as const) {
    const L = ledgers[lane];
    if (L.size === 0) continue;
    const ids = await runner.idCounts(`events lane ${lane}`, (offset) =>
      idCountsSql(scope, "events", lane, runWindow, 0, L.size, { offset }),
    );
    for (const id of ids.keys()) {
      const seq = seqOf(id, lane);
      if (seq === null || seq >= L.size || L.attempts[seq] === 0) unexpectedSmall[lane]++;
      else L.present[seq] = 1;
    }
  }

  // Duplicates.
  let dupIds = 0;
  let dupRowsListed = 0;
  let retryDupIds = 0;
  let platformDupIds = 0;
  for (const [seq, n] of dupCounts) {
    dupIds++;
    dupRowsListed += n - 1;
    if ((E.attempts[seq] as number) > 1) retryDupIds++;
    else platformDupIds++;
  }

  const lanes = {
    e: laneSummary("e", E, unexpectedSmall.e),
    p: laneSummary("p", ledgers.p, unexpectedSmall.p),
    x: laneSummary("x", ledgers.x, unexpectedSmall.x),
    f: laneSummary("f", ledgers.f, unexpectedSmall.f),
  };
  const distinctPresent = lanes.e.ackedPresent + lanes.e.ackedLate + lanes.e.notAckedPresent;

  // Edges.
  let expected = 0;
  let edgesPresent = 0;
  let edgesMissing = 0;
  let edgesNotAcked = 0;
  let edgeDupRows = 0;
  for (let s = 0; s < E.size; s++) {
    if (!E.ident[s]) continue;
    const n = edgeRows.get(s);
    if (n !== undefined) edgeDupRows += n - 1;
    if (E.acked[s]) {
      expected++;
      if (n !== undefined) edgesPresent++;
      else edgesMissing++;
    } else if (n !== undefined) edgesNotAcked++;
  }

  // Fault lanes.
  let rejectedLeaked = 0;
  for (let s = 0; s < ledgers.x.size; s++) if (ledgers.x.present[s]) rejectedLeaked++;
  rejectedLeaked += unexpectedSmall.x;
  let limitedLeaked = 0;
  for (let s = 0; s < ledgers.f.size; s++) {
    if (ledgers.f.present[s] && !ledgers.f.acked[s]) limitedLeaked++;
  }
  let batchMatesChecked = 0;
  let batchMatesMissing = 0;
  for (const rs of state.requests.values()) {
    if (!rs.rec.x || !rs.rec.e || rs.final !== "acked") continue;
    for (let i = 0; i < rs.rec.e[1]; i++) {
      batchMatesChecked++;
      if (!E.present[rs.rec.e[0] + i]) batchMatesMissing++;
    }
  }

  // Labeled windows: acknowledged events whose request was created inside the window.
  const windows: WindowLoss[] = (options.windows ?? []).map((w) => {
    let ackedEvents = 0;
    let ackedMissing = 0;
    for (const rs of state.requests.values()) {
      const range = rs.rec.e;
      if (!range || rs.final !== "acked") continue;
      const at = rs.ackAttemptAt ?? rs.rec.at;
      if (rs.rec.at > w.endMs || at < w.startMs) continue;
      for (let i = 0; i < range[1]; i++) {
        ackedEvents++;
        if (!E.present[range[0] + i]) ackedMissing++;
      }
    }
    return { ...w, ackedEvents, ackedMissing };
  });

  const missingSamples: MissingSample[] = [];
  for (const lane of ["e", "p", "f"] as const) {
    const L = ledgers[lane];
    for (let s = 0; s < L.size && missingSamples.length < 100; s++) {
      if (!L.acked[s] || L.present[s]) continue;
      const rs = state.requests.get(L.req[s] as number);
      missingSamples.push({
        lane,
        seq: s,
        request: L.req[s] as number,
        kind: rs?.rec.kind ?? "unknown",
        statuses: rs?.statuses ?? [],
      });
    }
  }

  return {
    lanes,
    duplicates: {
      duplicateRows: countDupRows,
      duplicateIds: dupIds,
      retryDuplicateIds: retryDupIds,
      platformDuplicateIds: platformDupIds,
      rate: distinctPresent > 0 ? countDupRows / distinctPresent : 0,
      consistent: dupRowsListed === countDupRows,
    },
    edges: {
      expected,
      present: edgesPresent,
      missing: edgesMissing,
      late: edgeLate,
      notAckedPresent: edgesNotAcked,
      unexpected: edgeUnexpected,
      duplicateRows: edgeDupRows,
    },
    rejectedLeaked,
    batchMatesMissing,
    batchMatesChecked,
    limitedLeaked,
    windows,
    missingSamples,
    queries: runner.log,
    blocks: {
      total: completeBlocks + drilledBlocks,
      complete: completeBlocks,
      drilled: drilledBlocks,
    },
  };
}

export type { Table };
