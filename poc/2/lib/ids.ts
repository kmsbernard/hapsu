/**
 * Event identity for PoC 2 loss accounting.
 *
 * Every event the harness sends carries a client ID (Segment `messageId`, PostHog `uuid`) that
 * the Worker keeps as `event_id` unchanged (packages/core/src/event-id.ts: client IDs of at most
 * 128 code points are used as is). The ID encodes the run, a lane and a zero-padded sequence:
 *
 *   p2k3x9qa-e-0000123456
 *   └ run ─┘ │ └ seq ────┘
 *            lane
 *
 * Zero padding makes lexicographic order equal numeric order, so a seq range is an `event_id`
 * range predicate and a block of 10,000 seqs is a fixed-length prefix (`substr`). '-' (0x2D) is
 * followed by '.' (0x2E) in ASCII, so `event_id >= 'R-e-' AND event_id < 'R-e.'` selects exactly
 * one lane of one run.
 */

export const LANES = ["e", "p", "x", "f"] as const;
/**
 * - `e`: steady and burst traffic; must be present once acknowledged.
 * - `p`: freshness probes.
 * - `x`: broken on purpose; must never reach a table.
 * - `f`: byte-limit flood; present only if acknowledged, absent if limited.
 */
export type Lane = (typeof LANES)[number];

export const SEQ_DIGITS = 10;
/** Seqs per reconciliation block. Equal to the guard's MAX_LIMIT so a block lists in one page. */
export const BLOCK_SIZE = 10_000;
export const BLOCK_DIGITS = SEQ_DIGITS - 4;

const RUN_ID = /^p2[a-z0-9]{6}$/;

export function assertRunId(runId: string): void {
  if (!RUN_ID.test(runId)) throw new Error(`run ID must match ${RUN_ID}: ${runId}`);
}

export function newRunId(random: () => number = Math.random): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = "p2";
  for (let i = 0; i < 6; i++) id += alphabet[Math.floor(random() * alphabet.length)];
  return id;
}

export function eventId(runId: string, lane: Lane, seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 0 || seq >= 10 ** SEQ_DIGITS) {
    throw new RangeError(`seq out of range: ${seq}`);
  }
  return `${runId}-${lane}-${String(seq).padStart(SEQ_DIGITS, "0")}`;
}

export interface ParsedEventId {
  readonly runId: string;
  readonly lane: Lane;
  readonly seq: number;
}

const EVENT_ID = /^(p2[a-z0-9]{6})-([epxf])-(\d{10})$/;

export function parseEventId(id: string): ParsedEventId | null {
  const m = EVENT_ID.exec(id);
  if (!m) return null;
  return { runId: m[1] as string, lane: m[2] as Lane, seq: Number(m[3]) };
}

export function blockOf(seq: number): number {
  return Math.floor(seq / BLOCK_SIZE);
}

/** `event_id` prefix shared by every seq of a block; its length is `blockPrefixLength`. */
export function blockPrefix(runId: string, lane: Lane, block: number): string {
  return `${runId}-${lane}-${String(block).padStart(BLOCK_DIGITS, "0")}`;
}

export function blockPrefixLength(runId: string): number {
  return runId.length + 3 + BLOCK_DIGITS;
}

/** Parses a value of `substr(event_id, 1, blockPrefixLength)` back into a block number. */
export function parseBlockPrefix(runId: string, lane: Lane, prefix: string): number | null {
  const head = `${runId}-${lane}-`;
  if (!prefix.startsWith(head)) return null;
  const digits = prefix.slice(head.length);
  return /^\d+$/.test(digits) && digits.length === BLOCK_DIGITS ? Number(digits) : null;
}

/** Half-open `event_id` bounds for seqs [lo, hi) of one lane. */
export function idBounds(runId: string, lane: Lane, lo: number, hi: number): [string, string] {
  const upper = hi >= 10 ** SEQ_DIGITS ? `${runId}-${lane}.` : eventId(runId, lane, hi);
  return [eventId(runId, lane, lo), upper];
}

/** Bounds covering every seq of a lane. */
export function laneBounds(runId: string, lane: Lane): [string, string] {
  return [`${runId}-${lane}-`, `${runId}-${lane}.`];
}
