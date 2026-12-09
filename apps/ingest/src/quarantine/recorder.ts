import type { RejectedEvent } from "../adapters/types.ts";
import type { Env } from "../env.ts";
import type { QuarantinedRow } from "../pipeline/send.ts";
import {
  MAX_RECORD_ENTRIES,
  QUARANTINE_COUNTERS_OBJECT_NAME,
  QUARANTINE_REASON_RE,
  type QuarantineCountIncrement,
  type QuarantineKind,
  utcDayString,
} from "./object.ts";

/** Hard bound on distinct pending keys buffered in one isolate if the DO stalls. */
export const MAX_PENDING_KEYS = 2048;

const FALLBACK_REASON = "unknown_reason";

function sanitizeReason(raw: string): string {
  return QUARANTINE_REASON_RE.test(raw) ? raw : FALLBACK_REASON;
}

export interface BuildQuarantineIncrementsInput {
  readonly projectId: string;
  readonly receivedAt: Date;
  readonly rejected: readonly RejectedEvent[];
  readonly quarantined: readonly QuarantinedRow[];
  readonly discarded: Readonly<Record<string, number>>;
}

/**
 * Aggregates one accepted ingest request's quarantined (adapter + pre-validation) and
 * intentionally discarded events into coalesced DO counter increments.
 *
 * Returns an empty array for clean requests so clean traffic triggers zero DO calls.
 */
export function buildQuarantineIncrements(
  input: BuildQuarantineIncrementsInput,
): QuarantineCountIncrement[] {
  const day = utcDayString(input.receivedAt.getTime());
  const byKey = new Map<string, { kind: QuarantineKind; reason: string; count: number }>();

  const add = (kind: QuarantineKind, rawReason: string, delta: number) => {
    if (!Number.isSafeInteger(delta) || delta <= 0) return;
    const reason = sanitizeReason(rawReason);
    const key = `${kind}\0${reason}`;
    const existing = byKey.get(key);
    if (existing) existing.count += delta;
    else byKey.set(key, { kind, reason, count: delta });
  };

  for (const r of input.rejected) {
    add("quarantined", r.reason, 1);
  }
  for (const q of input.quarantined) {
    const reason = q.stream === "events" ? q.reason : `${q.stream}.${q.reason}`;
    add("quarantined", reason, 1);
  }
  for (const [reason, count] of Object.entries(input.discarded)) {
    add("discarded", reason, count);
  }

  return [...byKey.values()].map((item) => ({
    project_id: input.projectId,
    day,
    kind: item.kind,
    reason: item.reason,
    count: item.count,
  }));
}

export type QuarantineBatchSender = (batch: readonly QuarantineCountIncrement[]) => Promise<void>;

/**
 * Per-isolate coalescer for `QuarantineCounters` flushes.
 *
 * Never uses unawaited timers: every non-empty enqueue immediately joins or starts the single
 * in-flight drain promise, which callers attach to `ctx.waitUntil(...)`. Under low traffic each
 * request's counts are flushed deterministically before `waitUntil` settles; under concurrent
 * bursts, all requests arriving while an RPC is in flight coalesce into the next single RPC.
 */
export class QuarantineCounterRecorder {
  private readonly pending = new Map<string, QuarantineCountIncrement>();
  private inFlight: Promise<void> | null = null;

  enqueue(
    entries: readonly QuarantineCountIncrement[],
    send: QuarantineBatchSender,
  ): Promise<void> {
    if (entries.length === 0) return Promise.resolve();

    for (const entry of entries) {
      if (entry.count <= 0) continue;
      const key = `${entry.project_id}\0${entry.day}\0${entry.kind}\0${entry.reason}`;
      const existing = this.pending.get(key);
      if (existing) {
        this.pending.set(key, { ...existing, count: existing.count + entry.count });
      } else if (this.pending.size < MAX_PENDING_KEYS) {
        this.pending.set(key, entry);
      }
    }

    if (this.pending.size === 0) return Promise.resolve();
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = this.drain(send);
    return this.inFlight;
  }

  private async drain(send: QuarantineBatchSender): Promise<void> {
    try {
      while (this.pending.size > 0) {
        const batch = [...this.pending.values()];
        this.pending.clear();
        for (let i = 0; i < batch.length; i += MAX_RECORD_ENTRIES) {
          await send(batch.slice(i, i + MAX_RECORD_ENTRIES));
        }
      }
    } catch (error) {
      // Never fail ingest HTTP 200 or leak payload details when the counter DO is unavailable.
      console.warn({
        msg: "ingest.quarantine_counter_error",
        v: 1,
        error: error instanceof Error ? error.name : typeof error,
      });
    } finally {
      this.inFlight = null;
    }
  }

  get pendingSize(): number {
    return this.pending.size;
  }
}

/** Shared per-isolate recorder used by `handleIngest`. */
export const isolateQuarantineRecorder = new QuarantineCounterRecorder();

/**
 * Schedules recording of quarantined/discarded counts on `QUARANTINE_COUNTERS` if bound.
 * Uses `executionCtx.waitUntil(...)` when available (0 ms added to response latency) and awaits
 * directly when called without an `ExecutionContext` (e.g., direct unit tests).
 */
export async function recordQuarantineCounts(
  env: Env,
  input: BuildQuarantineIncrementsInput,
  executionCtx?: ExecutionContext,
  recorder: QuarantineCounterRecorder = isolateQuarantineRecorder,
): Promise<void> {
  const namespace = env.QUARANTINE_COUNTERS;
  if (!namespace) return;
  const entries = buildQuarantineIncrements(input);
  if (entries.length === 0) return;

  const flushPromise = recorder.enqueue(entries, async (batch) => {
    await namespace.getByName(QUARANTINE_COUNTERS_OBJECT_NAME).record(batch);
  });
  if (executionCtx) {
    executionCtx.waitUntil(flushPromise);
  } else {
    await flushPromise;
  }
}
