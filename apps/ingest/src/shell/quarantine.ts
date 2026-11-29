import type { TableName } from "@hapsu/schema";
import type { ProtocolAdapter, RejectedEvent } from "../adapters/types.ts";
import type { Env } from "../env.ts";
import type { QuarantinedRow } from "../pipeline/send.ts";
import { unitInterval } from "./config.ts";

/**
 * Default fraction of requests hitting a quarantine reason that emit a sample log (0..1).
 * The first occurrence of each `(stage, stream, reason)` in an isolate always emits so rare
 * bugs are visible; subsequent hits emit at this steady-state rate.
 */
export const DEFAULT_QUARANTINE_SAMPLE_RATE = 0.1;

/** Reads `QUARANTINE_SAMPLE_RATE` from `vars` (default 0.1); throws `ConfigError` if invalid. */
export function quarantineSampleRate(env: Env): number {
  return unitInterval(
    "QUARANTINE_SAMPLE_RATE",
    env.QUARANTINE_SAMPLE_RATE,
    DEFAULT_QUARANTINE_SAMPLE_RATE,
  );
}

/** Bound on distinct `(stage, stream, reason)` keys tracked per isolate. */
export const MAX_SAMPLER_KEYS = 256;

const MAX_DETAIL_LENGTH = 200;
const PPM_SCALE = 1_000_000;

export type QuarantineStage = "adapter" | "validate";

/**
 * Sampled per-reason quarantine log record (`msg: "ingest.quarantine_sample"`). Versioned by `v`.
 *
 * Emitted at most once per `(stage, stream, reason)` per request, subject to the isolate's
 * sampling rate. Never holds event bodies, property keys/values, event names, user/event
 * identifiers, write keys or client IPs.
 */
export interface QuarantineSampleLogRecord {
  msg: "ingest.quarantine_sample";
  v: 1;
  stage: QuarantineStage;
  stream: TableName;
  reason: string;
  /** Schema column names and issue codes only (validate stage); never payload values. */
  detail?: string;
  /** 0-based position of the sampled item in the request/stream input. */
  index: number;
  /** Items in this request quarantined with this same `(stage, stream, reason)`. */
  reason_count: number;
  /** Total input events in the request (adapter) or rows checked for this stream (validate). */
  batch_size: number;
  protocol: ProtocolAdapter["protocol"];
  route: string;
  project_id: string;
  /** Non-secret 32-hex SHA-256 prefix of the write key (matches `ingest.request.key_id`). */
  key_id: string;
  sample_rate: number;
}

/**
 * Deterministic per-key fractional sampler using integer ppm arithmetic (zero randomness, zero
 * floating-point drift, zero external calls). For any `rate` in `(0, 1)`, the first occurrence of
 * each key emits immediately and subsequent occurrences emit at the configured steady-state rate.
 */
export class QuarantineSampler {
  private readonly buckets = new Map<string, number>();

  constructor(readonly maxKeys = MAX_SAMPLER_KEYS) {}

  sample(key: string, rate: number): boolean {
    if (rate <= 0) return false;
    if (rate >= 1) return true;
    const step = Math.max(1, Math.round(rate * PPM_SCALE));
    let acc = this.buckets.get(key);
    if (acc === undefined) {
      if (this.buckets.size >= this.maxKeys) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      // Prime so the very first occurrence reaches PPM_SCALE and emits.
      acc = PPM_SCALE - step;
    }
    acc += step;
    if (acc >= PPM_SCALE) {
      this.buckets.set(key, acc - PPM_SCALE);
      return true;
    }
    this.buckets.set(key, acc);
    return false;
  }

  get size(): number {
    return this.buckets.size;
  }

  clear(): void {
    this.buckets.clear();
  }
}

/** Per-isolate quarantine sample state. Recycled with the isolate; never shared externally. */
export const quarantineSampler = new QuarantineSampler();

function truncateDetail(detail: string): string {
  return detail.length > MAX_DETAIL_LENGTH ? `${detail.slice(0, MAX_DETAIL_LENGTH)}…` : detail;
}

export interface EmitQuarantineSamplesInput {
  readonly rejected: readonly RejectedEvent[];
  readonly quarantined: readonly QuarantinedRow[];
  readonly eventsIn: number;
  readonly validatedCounts: Readonly<Record<TableName, number>>;
  readonly context: {
    readonly protocol: ProtocolAdapter["protocol"];
    readonly route: string;
    readonly project_id: string;
    readonly key_id: string;
  };
  readonly sampleRate: number;
  readonly sampler?: QuarantineSampler;
}

interface Candidate {
  readonly stage: QuarantineStage;
  readonly stream: TableName;
  readonly reason: string;
  readonly detail?: string;
  readonly index: number;
  count: number;
  readonly batchSize: number;
}

/**
 * Emits at most one `ingest.quarantine_sample` warning log per `(stage, stream, reason)` in the
 * request, gated by `sampleRate`. Does nothing when nothing was quarantined or `sampleRate === 0`.
 */
export function emitQuarantineSamples(
  input: EmitQuarantineSamplesInput,
): QuarantineSampleLogRecord[] {
  if (input.sampleRate <= 0 || (input.rejected.length === 0 && input.quarantined.length === 0)) {
    return [];
  }

  const byKey = new Map<string, Candidate>();
  for (const r of input.rejected) {
    const key = `adapter:events:${r.reason}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      byKey.set(key, {
        stage: "adapter",
        stream: "events",
        reason: r.reason,
        index: r.index,
        count: 1,
        batchSize: input.eventsIn,
      });
    }
  }
  for (const q of input.quarantined) {
    const key = `validate:${q.stream}:${q.reason}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      byKey.set(key, {
        stage: "validate",
        stream: q.stream,
        reason: q.reason,
        detail: truncateDetail(q.detail),
        index: q.index,
        count: 1,
        batchSize: input.validatedCounts[q.stream],
      });
    }
  }

  const sampler = input.sampler ?? quarantineSampler;
  const emitted: QuarantineSampleLogRecord[] = [];
  for (const [key, c] of byKey) {
    if (!sampler.sample(key, input.sampleRate)) continue;
    const record: QuarantineSampleLogRecord = {
      msg: "ingest.quarantine_sample",
      v: 1,
      stage: c.stage,
      stream: c.stream,
      reason: c.reason,
      ...(c.detail !== undefined && { detail: c.detail }),
      index: c.index,
      reason_count: c.count,
      batch_size: c.batchSize,
      protocol: input.context.protocol,
      route: input.context.route,
      project_id: input.context.project_id,
      key_id: input.context.key_id,
      sample_rate: input.sampleRate,
    };
    console.warn(record);
    emitted.push(record);
  }
  return emitted;
}
