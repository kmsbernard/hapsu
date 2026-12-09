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
 * Defense-in-depth syntax guard for reason keys: lowercase ASCII letters, digits, dots,
 * underscores, hyphens. Zero-PII relies on call sites passing bounded stable reason constants
 * rather than user-controlled strings; this pattern rejects obvious non-key values.
 */
export const QUARANTINE_REASON_RE = /^[a-z][a-z0-9_.-]{0,95}$/;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export interface QuarantineCountIncrement {
  readonly project_id: string;
  readonly day: string;
  readonly kind: QuarantineKind;
  readonly reason: string;
  readonly count: number;
}

export interface QuarantineRecordReply {
  /** Number of valid in-retention increments written to SQLite. */
  readonly recorded: number;
  /** Number of malformed entries skipped without aborting valid sibling entries. */
  readonly skipped: number;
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

/** Matches ingest's accepted project_id domain (src/shell/keys.ts: any non-blank string). */
function validateProjectId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError("project_id must be a non-empty string");
  }
  return value;
}

function parseIncrement(entry: unknown): QuarantineCountIncrement | null {
  if (typeof entry !== "object" || entry === null) return null;
  const e = entry as Record<string, unknown>;
  if (typeof e.project_id !== "string" || e.project_id.trim() === "") return null;
  if (typeof e.day !== "string" || !DAY_RE.test(e.day)) return null;
  if (e.kind !== "quarantined" && e.kind !== "discarded") return null;
  if (typeof e.reason !== "string" || !QUARANTINE_REASON_RE.test(e.reason)) return null;
  if (typeof e.count !== "number" || !Number.isSafeInteger(e.count) || e.count <= 0) return null;
  return {
    project_id: e.project_id,
    day: e.day,
    kind: e.kind,
    reason: e.reason,
    count: e.count,
  };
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

  record(entries: readonly QuarantineCountIncrement[]): QuarantineRecordReply {
    if (!Array.isArray(entries)) {
      throw new TypeError("record: entries must be an array");
    }
    if (entries.length > MAX_RECORD_ENTRIES) {
      throw new TypeError(`record: at most ${MAX_RECORD_ENTRIES} entries per call`);
    }
    if (entries.length === 0) return { recorded: 0, skipped: 0 };

    // Validate entries individually so one malformed entry can never abort valid sibling projects
    // sharing a coalesced batch.
    const valid: QuarantineCountIncrement[] = [];
    let skipped = 0;
    for (const raw of entries) {
      const parsed = parseIncrement(raw);
      if (parsed === null) skipped += 1;
      else valid.push(parsed);
    }

    let recorded = 0;
    if (valid.length > 0) {
      const cutoffDay = retentionCutoffDay(Date.now());
      const sql = this.ctx.storage.sql;

      this.ctx.storage.transactionSync(() => {
        if (this.lastPrunedDay !== cutoffDay) {
          sql.exec("DELETE FROM counts WHERE day < ?", cutoffDay);
          this.lastPrunedDay = cutoffDay;
        }
        for (const entry of valid) {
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
          recorded += 1;
        }
      });
    }

    if (skipped > 0) {
      console.warn({
        msg: "quarantine_counters.invalid_entries",
        v: 1,
        recorded,
        skipped,
      });
    }

    return { recorded, skipped };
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
