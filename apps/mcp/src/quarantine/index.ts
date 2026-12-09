/**
 * Read-only client and summary builder for `QuarantineCounters` (exported by `hapsu-ingest`
 * and bound into `hapsu-mcp` over a one-way cross-script Durable Object binding).
 *
 * All reads degrade gracefully when the binding is absent (e.g., local CLI `hapsu tool call`
 * or older deployments) or when the DO call fails or times out.
 */

import { DAY_MS, startOfUtcDay } from "../tools/sql-text.ts";

/** Singleton Durable Object name used by `hapsu-ingest` (`QuarantineCounters`). */
export const QUARANTINE_COUNTERS_OBJECT_NAME = "default";

/** Default UTC calendar days retained by `QuarantineCounters` (inclusive of today). */
export const QUARANTINE_RETENTION_DAYS = 35;

/** Default inclusive UTC calendar-day window for recent quarantine/discard counts. */
export const QUARANTINE_RECENT_DAYS = 7;

/** Bound on how long `get_status` waits for the DO RPC before degrading gracefully. */
export const QUARANTINE_READ_TIMEOUT_MS = 5_000;

export type QuarantineKind = "quarantined" | "discarded";

export interface QuarantineQueryRequest {
  readonly project_id?: string;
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

export interface QuarantineCountersStub {
  query(request?: QuarantineQueryRequest): Promise<QuarantineQueryReply> | QuarantineQueryReply;
}

export interface QuarantineCountersNamespace {
  getByName(name: string): QuarantineCountersStub;
}

export interface QuarantineStore {
  query(request?: QuarantineQueryRequest): Promise<QuarantineQueryReply>;
}

export interface QuarantineDayBreakdown {
  readonly day: string;
  readonly quarantined_total: number;
  readonly discarded_total: number;
  readonly quarantined_by_reason: Readonly<Record<string, number>>;
  readonly discarded_by_reason: Readonly<Record<string, number>>;
}

export interface QuarantineStatus {
  readonly available: boolean;
  readonly unavailable_reason?: string;
  readonly retention_days: number;
  readonly window_since_day: string;
  readonly recent_window_days: number;
  readonly recent_since_day: string;
  readonly quarantined_total: number | null;
  readonly recent_7d_quarantined: number | null;
  readonly discarded_total: number | null;
  readonly recent_7d_discarded: number | null;
  readonly by_reason: Readonly<Record<string, number>>;
  readonly discarded_by_reason: Readonly<Record<string, number>>;
  readonly by_day: readonly QuarantineDayBreakdown[];
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Formats a Date as a UTC calendar day string (`YYYY-MM-DD`). */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Inclusive oldest UTC calendar day in a window of `days` calendar days including `now`. */
export function windowSinceDay(now: Date, days: number): string {
  const start = startOfUtcDay(now).getTime();
  return utcDay(new Date(start - (days - 1) * DAY_MS));
}

function sortedRecord(map: ReadonlyMap<string, number>): Record<string, number> {
  const entries = [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return Object.fromEntries(entries);
}

function parseReply(raw: unknown): QuarantineQueryReply {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("malformed_reply");
  }
  const obj = raw as { rows?: unknown; retention_days?: unknown };
  if (!Array.isArray(obj.rows)) {
    throw new Error("malformed_reply");
  }
  const retentionDays =
    typeof obj.retention_days === "number" &&
    Number.isSafeInteger(obj.retention_days) &&
    obj.retention_days > 0
      ? obj.retention_days
      : QUARANTINE_RETENTION_DAYS;
  const rows: QuarantineCountRow[] = [];
  for (const item of obj.rows) {
    if (typeof item !== "object" || item === null) throw new Error("malformed_reply");
    const r = item as Record<string, unknown>;
    if (
      typeof r.day !== "string" ||
      !DAY_RE.test(r.day) ||
      (r.kind !== "quarantined" && r.kind !== "discarded") ||
      typeof r.reason !== "string" ||
      r.reason.length === 0 ||
      typeof r.count !== "number" ||
      !Number.isSafeInteger(r.count) ||
      r.count < 0
    ) {
      throw new Error("malformed_reply");
    }
    rows.push({ day: r.day, kind: r.kind, reason: r.reason, count: r.count });
  }
  return { rows, retention_days: retentionDays };
}

/** Wraps a cross-script `QUARANTINE_COUNTERS` Durable Object binding with timeout and validation. */
export function quarantineStoreFromNamespace(
  namespace: QuarantineCountersNamespace,
  timeoutMs = QUARANTINE_READ_TIMEOUT_MS,
): QuarantineStore {
  return {
    async query(request: QuarantineQueryRequest = {}): Promise<QuarantineQueryReply> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const rpc = Promise.resolve().then(() =>
          namespace.getByName(QUARANTINE_COUNTERS_OBJECT_NAME).query(request),
        );
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error("quarantine counter store timed out");
            err.name = "QuarantineStoreTimeout";
            reject(err);
          }, timeoutMs);
        });
        const raw = await Promise.race([rpc, timeout]);
        return parseReply(raw);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

/** Builds an unavailable `QuarantineStatus` envelope without failing `get_status`. */
export function unavailableQuarantineStatus(
  unavailableReason: string,
  options: { now: Date; retentionDays?: number; recentWindowDays?: number },
): QuarantineStatus {
  const retentionDays = options.retentionDays ?? QUARANTINE_RETENTION_DAYS;
  const recentWindowDays = options.recentWindowDays ?? QUARANTINE_RECENT_DAYS;
  return {
    available: false,
    unavailable_reason: unavailableReason,
    retention_days: retentionDays,
    window_since_day: windowSinceDay(options.now, retentionDays),
    recent_window_days: recentWindowDays,
    recent_since_day: windowSinceDay(options.now, recentWindowDays),
    quarantined_total: null,
    recent_7d_quarantined: null,
    discarded_total: null,
    recent_7d_discarded: null,
    by_reason: {},
    discarded_by_reason: {},
    by_day: [],
  };
}

/** Summarizes raw `(day, kind, reason, count)` rows into the `data.quarantine` status block. */
export function summarizeQuarantineRows(
  rows: readonly QuarantineCountRow[],
  options: { now: Date; retentionDays?: number; recentWindowDays?: number },
): QuarantineStatus {
  const retentionDays = options.retentionDays ?? QUARANTINE_RETENTION_DAYS;
  const recentWindowDays = options.recentWindowDays ?? QUARANTINE_RECENT_DAYS;
  const sinceDay = windowSinceDay(options.now, retentionDays);
  const recentSinceDay = windowSinceDay(options.now, recentWindowDays);

  let quarantinedTotal = 0;
  let recent7dQuarantined = 0;
  let discardedTotal = 0;
  let recent7dDiscarded = 0;

  const byReason = new Map<string, number>();
  const discardedByReason = new Map<string, number>();
  const dayBuckets = new Map<
    string,
    {
      quarantinedTotal: number;
      discardedTotal: number;
      quarantinedByReason: Map<string, number>;
      discardedByReason: Map<string, number>;
    }
  >();

  for (const row of rows) {
    if (row.count <= 0 || row.day < sinceDay) continue;
    let bucket = dayBuckets.get(row.day);
    if (!bucket) {
      bucket = {
        quarantinedTotal: 0,
        discardedTotal: 0,
        quarantinedByReason: new Map(),
        discardedByReason: new Map(),
      };
      dayBuckets.set(row.day, bucket);
    }

    if (row.kind === "quarantined") {
      quarantinedTotal += row.count;
      if (row.day >= recentSinceDay) recent7dQuarantined += row.count;
      byReason.set(row.reason, (byReason.get(row.reason) ?? 0) + row.count);
      bucket.quarantinedTotal += row.count;
      bucket.quarantinedByReason.set(
        row.reason,
        (bucket.quarantinedByReason.get(row.reason) ?? 0) + row.count,
      );
    } else {
      discardedTotal += row.count;
      if (row.day >= recentSinceDay) recent7dDiscarded += row.count;
      discardedByReason.set(row.reason, (discardedByReason.get(row.reason) ?? 0) + row.count);
      bucket.discardedTotal += row.count;
      bucket.discardedByReason.set(
        row.reason,
        (bucket.discardedByReason.get(row.reason) ?? 0) + row.count,
      );
    }
  }

  const byDay: QuarantineDayBreakdown[] = [...dayBuckets.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([day, bucket]) => ({
      day,
      quarantined_total: bucket.quarantinedTotal,
      discarded_total: bucket.discardedTotal,
      quarantined_by_reason: sortedRecord(bucket.quarantinedByReason),
      discarded_by_reason: sortedRecord(bucket.discardedByReason),
    }));

  return {
    available: true,
    retention_days: retentionDays,
    window_since_day: sinceDay,
    recent_window_days: recentWindowDays,
    recent_since_day: recentSinceDay,
    quarantined_total: quarantinedTotal,
    recent_7d_quarantined: recent7dQuarantined,
    discarded_total: discardedTotal,
    recent_7d_discarded: recent7dDiscarded,
    by_reason: sortedRecord(byReason),
    discarded_by_reason: sortedRecord(discardedByReason),
    by_day: byDay,
  };
}
