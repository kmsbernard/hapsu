import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.ts";
import { type PeriodKind, periods, quotaConfig } from "./config.ts";

/** What an isolate asks for (gate.ts). All values are byte counts, non-negative integers. */
export interface ReserveRequest {
  /** The smallest grant that lets the waiting request through. */
  readonly min: number;
  /** What the isolate would like: a chunk, or `min` if that is larger. */
  readonly want: number;
  /** Emergency output bytes owned by this reservation (never also sent by a pending RPC). */
  readonly debt: number;
}

export interface ReserveReply {
  /** Bytes granted, counted as used now: 0, or between `min` and `want`. */
  readonly granted: number;
  /** Epoch ms after which the grant must not be spent (end of the UTC hour it counts in). */
  readonly expiresAt: number;
  /** Set when `min` did not fit: which budget is spent and when it resets. */
  readonly refused?: { readonly period: PeriodKind; readonly resetAt: number };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage (
  period TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL DEFAULT 0,
  grants INTEGER NOT NULL DEFAULT 0,
  refusals INTEGER NOT NULL DEFAULT 0,
  debt_bytes INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS budget (
  period_kind TEXT PRIMARY KEY CHECK (period_kind IN ('day', 'hour')),
  bytes INTEGER NOT NULL CHECK (bytes >= 0)
);
`;

/** Hour rows are kept two days and day rows 35 days, for the operator to look at. */
const KEEP_HOUR_ROWS_MS = 2 * 86_400_000;
const KEEP_DAY_ROWS_MS = 35 * 86_400_000;

function byteCount(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`reserve: ${name} must be a non-negative integer`);
  }
  return value;
}

/**
 * One object per write key, named by the key's hash (`ResolvedKey.limiterKey`, 32 hex
 * characters of its SHA-256), never the key. It holds counters only: bytes granted per UTC day
 * and hour, and optional per-key budget overrides. No event data, key or IP reaches it.
 *
 * Bytes are counted when granted, not when spent, so the bytes isolates let through on grants
 * never exceed the budget, however many isolates or locations ask and however fast (gate.ts).
 * Every call is one SQLite transaction with no await inside, so concurrent calls see each
 * other's writes. State is read from SQLite on every call, never cached in memory, so edits in
 * the dashboard's Data Studio take effect on the next call.
 *
 * Operator, in the dashboard: Durable Objects > <worker>_WriteKeyQuota > Data Studio, object
 * name = the `key_id` of the key's `ingest.request` log lines (also printed by `hapsu cf init`).
 *
 *   SELECT * FROM usage ORDER BY period DESC;                     -- usage per day and hour
 *   INSERT OR REPLACE INTO budget VALUES ('day', 300000000000);   -- raise this key's daily budget
 *   INSERT OR REPLACE INTO budget VALUES ('day', 0);              -- block this key
 *   DELETE FROM budget;                                           -- back to the deployment's vars
 *   UPDATE usage SET bytes = 0 WHERE period = 'day:2026-11-29';   -- reset a period
 *
 * Isolates that were refused ask again within 10 s, so a raise or reset applies within that.
 */
export class WriteKeyQuota extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(SCHEMA);
    });
  }

  reserve(request: ReserveRequest): ReserveReply {
    const min = byteCount("min", request.min);
    const want = byteCount("want", request.want);
    const debt = byteCount("debt", request.debt);
    if (want < min) throw new TypeError("reserve: want must be at least min");

    const now = Date.now();
    const p = periods(now);
    const sql = this.ctx.storage.sql;
    const config = quotaConfig(this.env);
    const budgets: Record<PeriodKind, number> = {
      day: config.dailyBytes,
      hour: config.hourlyBytes,
    };
    for (const row of sql.exec<{ period_kind: PeriodKind; bytes: number }>(
      "SELECT period_kind, bytes FROM budget",
    )) {
      budgets[row.period_kind] = row.bytes;
    }

    const used = (period: string): number | undefined =>
      sql.exec<{ bytes: number }>("SELECT bytes FROM usage WHERE period = ?", period).toArray()[0]
        ?.bytes;
    const hourUsed = used(p.hour);
    if (hourUsed === undefined) {
      // First call of this hour: drop rows nobody needs any more.
      sql.exec(
        "DELETE FROM usage WHERE (period LIKE 'hour:%' AND period < ?) OR (period LIKE 'day:%' AND period < ?)",
        periods(now - KEEP_HOUR_ROWS_MS).hour,
        periods(now - KEEP_DAY_ROWS_MS).day,
      );
    }
    const add = (period: string, bytes: number, column: "grants" | "refusals", debtBytes: number) =>
      sql.exec(
        `INSERT INTO usage (period, bytes, ${column}, debt_bytes) VALUES (?, ?, 1, ?)
         ON CONFLICT (period) DO UPDATE SET bytes = bytes + excluded.bytes,
           ${column} = ${column} + 1, debt_bytes = debt_bytes + excluded.debt_bytes`,
        period,
        bytes,
        debtBytes,
      );

    // Debt first: what was let through without asking is spent whatever the answer now.
    const dayLeft = budgets.day - ((used(p.day) ?? 0) + debt);
    const hourLeft = budgets.hour - ((hourUsed ?? 0) + debt);
    const left = Math.max(0, Math.min(dayLeft, hourLeft));
    if (left < min || (min === 0 && left === 0)) {
      add(p.day, debt, "refusals", debt);
      add(p.hour, debt, "refusals", debt);
      const period: PeriodKind = dayLeft <= hourLeft ? "day" : "hour";
      return {
        granted: 0,
        expiresAt: p.hourEnd,
        refused: { period, resetAt: period === "day" ? p.dayEnd : p.hourEnd },
      };
    }
    const granted = Math.min(want, left);
    add(p.day, granted + debt, "grants", debt);
    add(p.hour, granted + debt, "grants", debt);
    return { granted, expiresAt: p.hourEnd };
  }
}
