import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.ts";

/** Well-known singleton Durable Object instance name for instance-wide quarantine counters. */
export const QUARANTINE_COUNTERS_OBJECT_NAME = "default";

/** UTC calendar days retained (inclusive of today), matching WriteKeyQuota day retention. */
export const QUARANTINE_RETENTION_DAYS = 35;

/** Maximum increments accepted in a single `record()` RPC call. */
export const MAX_RECORD_ENTRIES = 256;

export const QUARANTINE_KINDS = ["quarantined", "discarded"] as const;
export type QuarantineKind = (typeof QUARANTINE_KINDS)[number];

/**
 * Stable constant reason key pattern: lowercase ASCII letters, digits, dots, underscores, hyphens.
 * Prevents raw user identifiers, event names, or payload values from ever entering the counter store.
 */
export const QUARANTINE_REASON_RE = /^[a-z][a-z0-9_.-]{0,95}$/;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PROJECT_ID_LENGTH = 128;
const DAY_MS = 86_400_000;

export interface QuarantineCountIncrement {
  readonly project_id: string;
  readonly day: string;
  readonly kind: QuarantineKind;
  readonly reason: string;
  readonly count: number;
}

export interface QuarantineQueryRequest {
  /** Filter to one project_id; omitted returns totals summed across all projects. */
  readonly project_id?: string;
  /** Inclusive UTC start day (`YYYY-MM-DD`). Defaults to the 35-day retention cutoff. */
  readonly since_day?: string;
}

export interface QuarantineCountRow {
  readonly day: string;
  readonly kind: QuarantineKind;
  readonly reason: string;
  readonly count: number;
}

export interface QuarantineQueryReply {
  readonly rows: readonly QuarantineCountRow[];
  readonly retention_days: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS counts (
  project_id TEXT NOT NULL,
  day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('quarantined', 'discarded')),
  reason TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 0),
  PRIMARY KEY (project_id, day, kind, reason)
);
CREATE INDEX IF NOT EXISTS idx_counts_day ON counts (day);
`;

/** Formats an epoch millisecond timestamp as a UTC calendar day (`YYYY-MM-DD`). */
export function utcDayString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Inclusive oldest UTC calendar day retained for a window of `retentionDays` including today. */
export function retentionCutoffDay(
  nowMs: number,
  retentionDays = QUARANTINE_RETENTION_DAYS,
): string {
  const startOfDay = Math.floor(nowMs / DAY_MS) * DAY_MS;
  return utcDayString(startOfDay - (retentionDays - 1) * DAY_MS);
}

function validateDay(value: unknown, field: string): string {
  if (typeof value !== "string" || !DAY_RE.test(value)) {
    throw new TypeError(`${field} must be a UTC day string (YYYY-MM-DD)`);
  }
  return value;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateProjectId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_PROJECT_ID_LENGTH ||
    hasControlChar(value)
  ) {
    throw new TypeError("project_id must be a non-empty string up to 128 printable characters");
  }
  return value;
}

function validateIncrement(entry: unknown): QuarantineCountIncrement {
  if (typeof entry !== "object" || entry === null) {
    throw new TypeError("increment must be an object");
  }
  const e = entry as Record<string, unknown>;
  const project_id = validateProjectId(e.project_id);
  const day = validateDay(e.day, "day");
  const kind = e.kind;
  if (kind !== "quarantined" && kind !== "discarded") {
    throw new TypeError("kind must be 'quarantined' or 'discarded'");
  }
  const reason = e.reason;
  if (typeof reason !== "string" || !QUARANTINE_REASON_RE.test(reason)) {
    throw new TypeError("reason must be a stable lowercase key");
  }
  const count = e.count;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) {
    throw new TypeError("count must be a positive safe integer");
  }
  return { project_id, day, kind, reason, count };
}

/**
 * Instance-wide SQLite-backed Durable Object storing aggregate quarantined and intentionally
 * discarded ingest event counts keyed by `(project_id, day, kind, reason)` for 35 UTC days.
 *
 * Stores counters only: never holds event payloads, user/event IDs, write keys, or IPs.
 * Exported by `hapsu-ingest` (preserving zero R2 bindings/tokens on ingest) and read by
 * `hapsu-mcp` over a one-way cross-script Durable Object binding (`script_name`).
 */
export class QuarantineCounters extends DurableObject<Env> {
  private lastPrunedDay: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(SCHEMA);
    });
  }

  record(entries: readonly QuarantineCountIncrement[]): void {
    if (!Array.isArray(entries)) {
      throw new TypeError("record: entries must be an array");
    }
    if (entries.length > MAX_RECORD_ENTRIES) {
      throw new TypeError(`record: at most ${MAX_RECORD_ENTRIES} entries per call`);
    }
    if (entries.length === 0) return;

    const validated = entries.map(validateIncrement);
    const cutoffDay = retentionCutoffDay(Date.now());
    const sql = this.ctx.storage.sql;

    this.ctx.storage.transactionSync(() => {
      if (this.lastPrunedDay !== cutoffDay) {
        sql.exec("DELETE FROM counts WHERE day < ?", cutoffDay);
        this.lastPrunedDay = cutoffDay;
      }
      for (const entry of validated) {
        if (entry.day < cutoffDay) continue;
        sql.exec(
          `INSERT INTO counts (project_id, day, kind, reason, count)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (project_id, day, kind, reason)
           DO UPDATE SET count = count + excluded.count`,
          entry.project_id,
          entry.day,
          entry.kind,
          entry.reason,
          entry.count,
        );
      }
    });
  }

  query(request: QuarantineQueryRequest = {}): QuarantineQueryReply {
    if (typeof request !== "object" || request === null) {
      throw new TypeError("query: request must be an object");
    }
    const projectId =
      request.project_id !== undefined ? validateProjectId(request.project_id) : undefined;
    const sinceDay =
      request.since_day !== undefined
        ? validateDay(request.since_day, "since_day")
        : retentionCutoffDay(Date.now());

    const sql = this.ctx.storage.sql;
    const rawRows =
      projectId !== undefined
        ? sql
            .exec<{ day: string; kind: QuarantineKind; reason: string; count: number }>(
              `SELECT day, kind, reason, count
               FROM counts
               WHERE project_id = ? AND day >= ? AND count > 0
               ORDER BY day DESC, kind ASC, count DESC, reason ASC`,
              projectId,
              sinceDay,
            )
            .toArray()
        : sql
            .exec<{ day: string; kind: QuarantineKind; reason: string; count: number }>(
              `SELECT day, kind, reason, SUM(count) AS count
               FROM counts
               WHERE day >= ? AND count > 0
               GROUP BY day, kind, reason
               ORDER BY day DESC, kind ASC, count DESC, reason ASC`,
              sinceDay,
            )
            .toArray();

    return {
      rows: rawRows.map((r) => ({
        day: r.day,
        kind: r.kind,
        reason: r.reason,
        count: Number(r.count),
      })),
      retention_days: QUARANTINE_RETENTION_DAYS,
    };
  }
}
