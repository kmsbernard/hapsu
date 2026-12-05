import type { EventsRow } from "@hapsu/schema";
import type { TimeBasis } from "./strings.ts";

/** Microseconds per millisecond, second, minute and day. Timestamps are epoch microseconds. */
const US_PER_MS = 1_000;
const US_PER_MINUTE = 60_000_000;
const US_PER_DAY = 86_400_000_000;

/** Earliest occurred_at relative to received_at: received_at - 30 days. */
export const MAX_PAST_SKEW_US = 30 * US_PER_DAY;
/** Latest occurred_at relative to received_at: received_at + 5 minutes. */
export const MAX_FUTURE_SKEW_US = 5 * US_PER_MINUTE;

/**
 * Accepted client timestamps: instants in [2000-01-01T00:00:00Z, 2200-01-01T00:00:00Z).
 * Anything outside is "invalid" (original_at stored as NULL). The upper bound keeps epoch
 * microseconds well inside Number.MAX_SAFE_INTEGER (about year 2255).
 */
export const MIN_TIMESTAMP_US = Date.UTC(2000, 0, 1) * US_PER_MS;
/** Exclusive upper bound of accepted client timestamps (2200-01-01T00:00:00Z). */
export const MAX_TIMESTAMP_US = Date.UTC(2200, 0, 1) * US_PER_MS;

/** Result of `parseTimestamp`. `epochMicros` is an integer count of microseconds since epoch. */
export type TimestampResult =
  | { readonly status: "ok"; readonly epochMicros: number }
  | { readonly status: "absent" }
  | { readonly status: "invalid" };

// RFC 3339 / ISO 8601 extended date-time. Seconds are required; the fraction may have 1-9
// digits ("." or ","); the offset is optional (none = UTC) and may be Z, ±HH, ±HHMM or ±HH:MM.
const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?(?:([Zz])|([+-])(\d{2})(?::?(\d{2}))?)?$/;

/**
 * Parses a client-supplied timestamp. Never throws.
 *
 * - null, undefined and "" are `absent`.
 * - Only ISO 8601 date-time strings are accepted (see the pattern above). Strings without an
 *   offset are UTC. Numbers, date-only strings and anything else are `invalid`.
 * - Calendar fields are range-checked (no Feb 30, no hour 24, no leap second 60).
 * - Fractions beyond microseconds are truncated.
 * - Instants outside [MIN_TIMESTAMP_US, MAX_TIMESTAMP_US) are `invalid`.
 */
export function parseTimestamp(value: unknown): TimestampResult {
  if (value === null || value === undefined || value === "") return { status: "absent" };
  if (typeof value !== "string") return { status: "invalid" };
  const m = ISO_DATE_TIME.exec(value);
  if (!m) return { status: "invalid" };
  const [, y, mo, d, h, mi, s, frac, , sign, oh, om] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return { status: "invalid" };
  }
  const offsetHours = oh === undefined ? 0 : Number(oh);
  const offsetMinutes = om === undefined ? 0 : Number(om);
  if (offsetHours > 23 || offsetMinutes > 59) return { status: "invalid" };

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1) {
    return { status: "invalid" }; // day overflowed into the next month
  }
  date.setUTCHours(hour, minute, second, 0);
  const fracMicros = frac === undefined ? 0 : Number(frac.padEnd(6, "0").slice(0, 6));
  const offsetMicros = (sign === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes) * US_PER_MINUTE;
  const epochMicros = date.getTime() * US_PER_MS + fracMicros - offsetMicros;
  if (epochMicros < MIN_TIMESTAMP_US || epochMicros >= MAX_TIMESTAMP_US) {
    return { status: "invalid" };
  }
  return { status: "ok", epochMicros };
}

/** Formats epoch microseconds as `YYYY-MM-DDTHH:MM:SS.ffffffZ` (always six fraction digits). */
export function formatTimestamp(epochMicros: number): string {
  const ms = Math.floor(epochMicros / US_PER_MS);
  const micros = epochMicros - ms * US_PER_MS;
  const iso = new Date(ms).toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
  return `${iso.slice(0, -1)}${String(micros).padStart(3, "0")}Z`;
}

/** Inputs to `resolveTime`. Raw values are passed as they appeared in the payload. */
export interface TimeInput {
  /** When the Worker received the request. Must be a valid Date (throws otherwise). */
  readonly receivedAt: Date;
  /**
   * Optional exact server receive time in epoch microseconds (used by historical imports whose
   * source carries microsecond timestamps). Overrides `receivedAt.getTime() * 1000` when set.
   * Must be a safe integer in `[MIN_TIMESTAMP_US, MAX_TIMESTAMP_US)`.
   */
  readonly receivedAtMicros?: number | undefined;
  /** Raw event time (Segment `originalTimestamp` ?? `timestamp`, PostHog `timestamp`). */
  readonly originalAt: unknown;
  /** Raw send time, already chosen event level over batch level by the caller. */
  readonly sentAt: unknown;
  /** PostHog `properties.$ignore_sent_at`. Only `true` disables sent_at correction. */
  readonly ignoreSentAt?: boolean | undefined;
  /**
   * PostHog legacy `offset` in milliseconds. Used only when `originalAt` is absent: then
   * original_at = sent_at - offset. Ignored unless it is a finite number.
   */
  readonly offsetMs?: unknown;
}

/** The time columns of an `events` row. */
export type TimeColumns = Pick<
  EventsRow,
  "received_at" | "occurred_at" | "original_at" | "sent_at" | "time_basis"
> & { original_at: string | null; sent_at: string | null };

/** Result of `resolveTime`. */
export interface TimeResult {
  /** Ready to spread into an `EventsRow`. */
  readonly columns: TimeColumns;
  /**
   * The `original_at` input to the `h1:` event ID hash: the raw client string when it parsed,
   * the formatted `sent_at - offset` when it was derived from a PostHog legacy offset, and null
   * when there is no valid original time (the event ID must then be `r1:`).
   */
  readonly hashTimestamp: string | null;
}

/**
 * Computes `occurred_at` and `time_basis` from the brief's decision table (6.3).
 *
 * | original_at          | sent_at (and not ignored) | occurred_at                                  |
 * | valid                | valid                     | received - (sent - original), else reset      |
 * | valid                | absent/invalid/ignored    | original, else reset                          |
 * | absent               | any                       | received (`received`)                         |
 * | invalid/out of range | any                       | received (`invalid`), original_at NULL        |
 *
 * Row 1 resets when the corrected time is > received_at (`reset_future`) or
 * < received_at - 30 days (`reset_past`). Row 2 resets when original_at is
 * > received_at + 5 minutes or < received_at - 30 days. Resets set occurred_at to received_at.
 * An invalid sent_at is treated as absent and stored as NULL; a valid one is always stored.
 *
 * Guarantees received_at - 30 days <= occurred_at <= received_at + 5 minutes. Never throws on
 * client input.
 */
export function resolveTime(input: TimeInput): TimeResult {
  let received: number;
  if (input.receivedAtMicros !== undefined) {
    if (
      !Number.isSafeInteger(input.receivedAtMicros) ||
      input.receivedAtMicros < MIN_TIMESTAMP_US ||
      input.receivedAtMicros >= MAX_TIMESTAMP_US
    ) {
      throw new RangeError("resolveTime: invalid receivedAtMicros");
    }
    received = input.receivedAtMicros;
  } else {
    const receivedMs = input.receivedAt.getTime();
    if (!Number.isFinite(receivedMs)) throw new RangeError("resolveTime: invalid receivedAt");
    received = receivedMs * US_PER_MS;
  }

  const sentParsed = parseTimestamp(input.sentAt);
  const sent = sentParsed.status === "ok" ? sentParsed.epochMicros : null;

  let originalParsed = parseTimestamp(input.originalAt);
  let hashTimestamp: string | null =
    originalParsed.status === "ok" ? (input.originalAt as string) : null;
  if (
    originalParsed.status === "absent" &&
    sent !== null &&
    typeof input.offsetMs === "number" &&
    Number.isFinite(input.offsetMs)
  ) {
    const derived = sent - Math.round(input.offsetMs * US_PER_MS);
    originalParsed =
      derived >= MIN_TIMESTAMP_US && derived < MAX_TIMESTAMP_US
        ? { status: "ok", epochMicros: derived }
        : { status: "invalid" };
    hashTimestamp = originalParsed.status === "ok" ? formatTimestamp(derived) : null;
  }

  const base = {
    received_at: formatTimestamp(received),
    sent_at: sent === null ? null : formatTimestamp(sent),
  };
  const result = (occurred: number, basis: TimeBasis, original: number | null): TimeResult => ({
    columns: {
      ...base,
      occurred_at: formatTimestamp(occurred),
      original_at: original === null ? null : formatTimestamp(original),
      time_basis: basis,
    },
    hashTimestamp,
  });

  if (originalParsed.status === "absent") return result(received, "received", null);
  if (originalParsed.status === "invalid") return result(received, "invalid", null);

  const original = originalParsed.epochMicros;
  const earliest = received - MAX_PAST_SKEW_US;
  if (sent !== null && input.ignoreSentAt !== true) {
    const corrected = received - (sent - original);
    if (corrected > received) return result(received, "reset_future", original);
    if (corrected < earliest) return result(received, "reset_past", original);
    return result(corrected, "corrected", original);
  }
  if (original > received + MAX_FUTURE_SKEW_US) return result(received, "reset_future", original);
  if (original < earliest) return result(received, "reset_past", original);
  return result(original, "client", original);
}
