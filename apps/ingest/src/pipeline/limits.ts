import { JSON_MAX_BYTES, JSON_MAX_DEPTH } from "@hapsu/core";

export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

/**
 * Size limits applied before `send()`. Pipelines answers success for a record it later drops,
 * so anything that might exceed a platform limit is quarantined here instead.
 *
 * All sizes are UTF-8 bytes of the JSON serialization, never string length.
 */
export interface SendLimits {
  /** Upper bound for one `send()` call: the JSON array of its records. Brief 6.2 rule 3: 5 MB. */
  maxSendBytes: number;
  /** Upper bound for one serialized row. */
  maxRowBytes: number;
  /** Upper bound for each serialized JSON column (`properties`, `traits`, `context`). */
  maxJsonColumnBytes: number;
  /** Maximum object/array nesting in a JSON column; the column's own object is depth 1. */
  maxJsonDepth: number;
}

export const DEFAULT_LIMITS: Readonly<SendLimits> = Object.freeze({
  // Decimal 5 MB, which is below 5 MiB, so either reading of "5 MB" holds.
  maxSendBytes: 5_000_000,
  // SDK events are 1-3 KB; Segment itself caps a message at 32 KB. 1 MB leaves room for any
  // legitimate event while keeping five or more rows per send.
  maxRowBytes: 1_000_000,
  // Shared with the adapters' coerceJsonObject, so both layers agree on what is too large.
  maxJsonColumnBytes: JSON_MAX_BYTES,
  maxJsonDepth: JSON_MAX_DEPTH,
});

export function resolveLimits(overrides: Partial<SendLimits> | undefined): SendLimits {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new RangeError(`send limit ${name} must be a positive integer`);
    }
  }
  // "[" + row + "]": every row that passes the row limit must fit in a send on its own.
  if (limits.maxRowBytes + 2 > limits.maxSendBytes) {
    throw new RangeError("maxRowBytes + 2 must not exceed maxSendBytes");
  }
  return limits;
}
