/**
 * Every SQL statement the harness sends to Basin SQL. Each one goes through the product's own
 * guard (apps/mcp/src/sql/guard.ts) before it runs, so the PoC exercises the same rules agents
 * are held to: one read-only SELECT, an `__ingest_ts` lower bound on every `events` scan, and an
 * explicit LIMIT of at most 10,000.
 *
 * Pruning: `__ingest_ts` is the partition key (day) and the only column that prunes manifests
 * (Day 0 check 1). Every query bounds it on both sides to the send-time window of the seqs it
 * asks about, and also bounds `event_id` to that seq range, which Parquet column statistics can
 * use because IDs grow with time.
 */

import { guardSql, MAX_LIMIT } from "../../../apps/mcp/src/sql/guard.ts";
import { blockPrefixLength, idBounds, type Lane } from "./ids.ts";

export type Table = "events" | "identity_edges";

const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_VALUE = /^[A-Za-z0-9_.:-]+$/;

export function quote(value: string): string {
  if (!SAFE_VALUE.test(value)) throw new Error(`refusing to quote unexpected value: ${value}`);
  return `'${value}'`;
}

function table(namespace: string, t: Table): string {
  if (!SAFE_IDENT.test(namespace)) throw new Error(`bad namespace: ${namespace}`);
  return `${namespace}.${t}`;
}

/** `TIMESTAMP 'YYYY-MM-DD HH:MM:SS.mmm'` in UTC (the column is an Iceberg timestamp without zone). */
export function ts(ms: number): string {
  return `TIMESTAMP '${new Date(ms).toISOString().replace("T", " ").replace("Z", "")}'`;
}

export interface Scope {
  readonly namespace: string;
  readonly projectId: string;
  readonly runId: string;
}

export interface Window {
  readonly loMs: number;
  /** null: no upper bound (late-row search). */
  readonly hiMs: number | null;
}

function where(scope: Scope, lane: Lane, w: Window, seqLo: number, seqHi: number): string {
  const [idLo, idHi] = idBounds(scope.runId, lane, seqLo, seqHi);
  return [
    `__ingest_ts >= ${ts(w.loMs)}`,
    ...(w.hiMs !== null ? [`__ingest_ts < ${ts(w.hiMs)}`] : []),
    `project_id = ${quote(scope.projectId)}`,
    `event_id >= ${quote(idLo)}`,
    `event_id < ${quote(idHi)}`,
  ].join("\n  AND ");
}

/** Throws if the guard rejects the statement; returns the SQL it approved (unchanged here). */
export function guarded(sql: string): string {
  const result = guardSql(sql);
  if (!result.ok) {
    throw new Error(`guard rejected harness SQL: ${result.errors.map((e) => e.code).join(", ")}`);
  }
  return result.sql;
}

/** Rows and distinct IDs per 10,000-seq block. */
export function blockCountsSql(
  scope: Scope,
  lane: Lane,
  w: Window,
  seqLo: number,
  seqHi: number,
): string {
  const len = blockPrefixLength(scope.runId);
  return guarded(
    `SELECT substr(event_id, 1, ${len}) AS blk, COUNT(*) AS n_rows, COUNT(DISTINCT event_id) AS n_ids
FROM ${table(scope.namespace, "events")}
WHERE ${where(scope, lane, w, seqLo, seqHi)}
GROUP BY substr(event_id, 1, ${len})
ORDER BY blk
LIMIT ${MAX_LIMIT}`,
  );
}

/**
 * Row count per `event_id` in a seq range. `dupsOnly` keeps IDs with more than one row. Paged:
 * the caller repeats with `offset` while a page comes back full.
 */
export function idCountsSql(
  scope: Scope,
  t: Table,
  lane: Lane,
  w: Window,
  seqLo: number,
  seqHi: number,
  options: { dupsOnly?: boolean; offset?: number; limit?: number } = {},
): string {
  const limit = Math.min(options.limit ?? MAX_LIMIT, MAX_LIMIT);
  const offset = options.offset ?? 0;
  return guarded(
    `SELECT event_id, COUNT(*) AS n
FROM ${table(scope.namespace, t)}
WHERE ${where(scope, lane, w, seqLo, seqHi)}
GROUP BY event_id${options.dupsOnly ? "\nHAVING COUNT(*) > 1" : ""}
ORDER BY event_id
LIMIT ${limit}${offset > 0 ? ` OFFSET ${offset}` : ""}`,
  );
}

/** Probe rows of both tables in one statement (one billed query per poll). */
export function probePollSql(scope: Scope, loMs: number, seqLo: number, seqHi: number): string {
  const w = { loMs, hiMs: null };
  return guarded(
    `SELECT 'events' AS tbl, event_id
FROM ${table(scope.namespace, "events")}
WHERE ${where(scope, "p", w, seqLo, seqHi)}
UNION ALL
SELECT 'identity_edges' AS tbl, event_id
FROM ${table(scope.namespace, "identity_edges")}
WHERE ${where(scope, "p", w, seqLo, seqHi)}
LIMIT ${MAX_LIMIT}`,
  );
}

export { MAX_LIMIT };
