/**
 * In-memory stand-in for Basin SQL that understands exactly the statement shapes in lib/sql.ts.
 * Every statement must pass the product guard first; anything it does not recognise throws, so a
 * change to the harness SQL cannot silently bypass the tests.
 */

import type { QueryEngine, QueryResult } from "../../../apps/mcp/src/sql/engine.ts";
import { guardSql } from "../../../apps/mcp/src/sql/guard.ts";

export interface FakeRow {
  readonly table: "events" | "identity_edges";
  readonly project_id: string;
  readonly event_id: string;
  readonly ingestMs: number;
  /** Wall-clock time from which queries see the row (emulates commit delay). */
  readonly visibleAt?: number;
}

const tsValue = (s: string) => Date.parse(`${s.replace(" ", "T")}Z`);

function filter(part: string, rows: readonly FakeRow[]): FakeRow[] {
  const table = /FROM \w+\.(events|identity_edges)/.exec(part)?.[1];
  if (!table) throw new Error(`fake engine: no table in ${part}`);
  const lo = /__ingest_ts >= TIMESTAMP '([^']+)'/.exec(part)?.[1];
  const hi = /__ingest_ts < TIMESTAMP '([^']+)'/.exec(part)?.[1];
  const project = /project_id = '([^']+)'/.exec(part)?.[1];
  const idLo = /event_id >= '([^']+)'/.exec(part)?.[1];
  const idHi = /event_id < '([^']+)'/.exec(part)?.[1];
  if (lo === undefined || project === undefined || idLo === undefined || idHi === undefined) {
    throw new Error(`fake engine: unrecognised predicates in ${part}`);
  }
  return rows.filter(
    (r) =>
      r.table === table &&
      r.project_id === project &&
      (r.visibleAt === undefined || r.visibleAt <= Date.now()) &&
      r.ingestMs >= tsValue(lo) &&
      (hi === undefined || r.ingestMs < tsValue(hi)) &&
      r.event_id >= idLo &&
      r.event_id < idHi,
  );
}

function result(columns: string[], rows: unknown[][]): QueryResult {
  return {
    columns: columns.map((name) => ({ name, type: "unknown" })),
    rows,
    metrics: { bytesScanned: 1000, filesScanned: 1, storageRequests: 1, cacheHits: 0 },
    elapsedMs: 1,
  };
}

export class FakeEngine implements QueryEngine {
  readonly statements: string[] = [];
  constructor(readonly rows: FakeRow[]) {}

  async explain(): Promise<never> {
    throw new Error("not used");
  }

  async query(sql: string) {
    const guard = guardSql(sql);
    if (!guard.ok || guard.sql !== sql) {
      throw new Error(`guard rejected or rewrote harness SQL: ${JSON.stringify(guard.errors)}`);
    }
    this.statements.push(sql);
    const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1]);
    const offset = Number(/OFFSET (\d+)/.exec(sql)?.[1] ?? 0);
    if (sql.includes("UNION ALL")) {
      const rows = sql.split("UNION ALL").flatMap((part) => {
        const tbl = /SELECT '(\w+)' AS tbl/.exec(part)?.[1] as string;
        return filter(part, this.rows).map((r) => [tbl, r.event_id]);
      });
      return { ok: true as const, value: result(["tbl", "event_id"], rows.slice(0, limit)) };
    }
    const matched = filter(sql, this.rows);
    const blk = /substr\(event_id, 1, (\d+)\) AS blk/.exec(sql);
    if (blk) {
      const len = Number(blk[1]);
      const groups = new Map<string, { rows: number; ids: Set<string> }>();
      for (const r of matched) {
        const key = r.event_id.slice(0, len);
        const g = groups.get(key) ?? { rows: 0, ids: new Set<string>() };
        g.rows++;
        g.ids.add(r.event_id);
        groups.set(key, g);
      }
      const out = [...groups.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, g]) => [k, g.rows, g.ids.size]);
      return { ok: true as const, value: result(["blk", "n_rows", "n_ids"], out.slice(0, limit)) };
    }
    if (/SELECT event_id, COUNT\(\*\) AS n/.test(sql)) {
      const counts = new Map<string, number>();
      for (const r of matched) counts.set(r.event_id, (counts.get(r.event_id) ?? 0) + 1);
      let out = [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
      if (sql.includes("HAVING COUNT(*) > 1")) out = out.filter(([, n]) => n > 1);
      return {
        ok: true as const,
        value: result(["event_id", "n"], out.slice(offset, offset + limit)),
      };
    }
    throw new Error(`fake engine: unrecognised statement ${sql}`);
  }
}
