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

/** Consecutive chunk RPC failures in one drain before dropping remaining queued work. */
export const MAX_CONSECUTIVE_FAILURES = 4;

/** Maximum snapshot passes in a single drain loop to keep `waitUntil` strictly bounded. */
export const MAX_DRAIN_PASSES = 16;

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
  if (input.projectId.trim() === "") return [];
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

export interface QuarantineCounterRecorderOptions {
  readonly maxBatchEntries?: number;
  readonly maxPendingKeys?: number;
  readonly maxConsecutiveFailures?: number;
  readonly maxDrainPasses?: number;
}

/**
 * Per-isolate coalescer for `QuarantineCounters` flushes.
 *
 * Never uses unawaited timers: every non-empty enqueue immediately joins or starts the single
 * in-flight drain promise, which callers attach to `ctx.waitUntil(...)`. Under low traffic each
 * request's counts are flushed deterministically before `waitUntil` settles; under concurrent
 * bursts, all requests arriving while an RPC is in flight coalesce into the next pass.
 *
 * Best-effort loss policy:
 * - RPC errors are isolated per chunk: an already-attempted failed chunk is dropped rather than
 *   blindly retried (avoiding double-counting an ambiguous commit), while remaining unsent chunks
 *   in the snapshot and any newly queued concurrent increments are still attempted.
 * - After `maxConsecutiveFailures` consecutive chunk failures (or `maxDrainPasses` passes), the
 *   drain stops, drops remaining queued work with a structured warning, and resets cleanly so a
 *   prolonged DO outage cannot loop unboundedly or wedge `waitUntil`.
 * - Distinct pending keys are capped at `maxPendingKeys` (2,048); excess new keys are dropped
 *   with a structured warning.
 */
export class QuarantineCounterRecorder {
  private readonly pending = new Map<string, QuarantineCountIncrement>();
  private inFlight: Promise<void> | null = null;
  private readonly maxBatchEntries: number;
  private readonly maxPendingKeys: number;
  private readonly maxConsecutiveFailures: number;
  private readonly maxDrainPasses: number;

  constructor(options: QuarantineCounterRecorderOptions = {}) {
    this.maxBatchEntries = options.maxBatchEntries ?? MAX_RECORD_ENTRIES;
    this.maxPendingKeys = options.maxPendingKeys ?? MAX_PENDING_KEYS;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? MAX_CONSECUTIVE_FAILURES;
    this.maxDrainPasses = options.maxDrainPasses ?? MAX_DRAIN_PASSES;
  }

  enqueue(
    entries: readonly QuarantineCountIncrement[],
    send: QuarantineBatchSender,
  ): Promise<void> {
    if (entries.length === 0) return Promise.resolve();

    let overflowDropped = 0;
    for (const entry of entries) {
      if (entry.count <= 0) continue;
      const key = `${entry.project_id}\0${entry.day}\0${entry.kind}\0${entry.reason}`;
      const existing = this.pending.get(key);
      if (existing) {
        this.pending.set(key, { ...existing, count: existing.count + entry.count });
      } else if (this.pending.size < this.maxPendingKeys) {
        this.pending.set(key, entry);
      } else {
        overflowDropped += 1;
      }
    }

    if (overflowDropped > 0) {
      console.warn({
        msg: "ingest.quarantine_counter_dropped",
        v: 1,
        reason: "pending_key_limit",
        dropped_entries: overflowDropped,
      });
    }

    if (this.pending.size === 0) return Promise.resolve();
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = this.drain(send);
    return this.inFlight;
  }

  private async drain(send: QuarantineBatchSender): Promise<void> {
    let consecutiveFailures = 0;
    let passes = 0;
    try {
      while (this.pending.size > 0) {
        if (passes >= this.maxDrainPasses) {
          const dropped = this.pending.size;
          this.pending.clear();
          console.warn({
            msg: "ingest.quarantine_counter_dropped",
            v: 1,
            reason: "drain_pass_limit",
            dropped_entries: dropped,
          });
          return;
        }
        passes += 1;
        const batch = [...this.pending.values()];
        this.pending.clear();
        for (let i = 0; i < batch.length; i += this.maxBatchEntries) {
          const chunk = batch.slice(i, i + this.maxBatchEntries);
          try {
            await send(chunk);
            consecutiveFailures = 0;
          } catch (error) {
            consecutiveFailures += 1;
            // Never fail ingest HTTP 200 or leak payload details, and never blindly retry an
            // already-attempted chunk (it may have committed before rejecting). Continue draining
            // remaining unsent chunks and any concurrent callers' pending entries.
            console.warn({
              msg: "ingest.quarantine_counter_error",
              v: 1,
              error: error instanceof Error ? error.name : typeof error,
              chunk_entries: chunk.length,
              consecutive_failures: consecutiveFailures,
            });
            if (consecutiveFailures >= this.maxConsecutiveFailures) {
              const remainingInSnapshot = batch.length - (i + chunk.length);
              const remainingPending = this.pending.size;
              this.pending.clear();
              if (remainingInSnapshot > 0 || remainingPending > 0) {
                console.warn({
                  msg: "ingest.quarantine_counter_dropped",
                  v: 1,
                  reason: "consecutive_failures",
                  dropped_entries: remainingInSnapshot + remainingPending,
                });
              }
              return;
            }
          }
        }
      }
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
 * Uses `executionCtx.waitUntil(...)` when available (no awaited DO latency on HTTP response)
 * and awaits directly when called without an `ExecutionContext` (e.g., direct unit tests).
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
