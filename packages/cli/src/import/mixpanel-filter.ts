/**
 * Server-side receive-stamp filter for the Mixpanel export of one batch (spec `6.9.mixpanel`
 * `__ingest_ts`, #268).
 *
 * The export selects by event date, but a batch keeps rows by receive day, so most of the
 * `[F - 6, T + 1]` request is thrown away after parsing. Mixpanel's `where` parameter can read the
 * receive stamp `$mp_api_timestamp_ms` (measured on 2026-12-15, #268), but not the event time. The
 * filter is therefore a superset of what the stager keeps, built from the stamp alone; the stager's
 * own row selection after download is unchanged, so the filter only removes bytes.
 *
 * With `s` the stamp, `F` the batch start and `E` the day after the batch end (UTC midnight, ms):
 * - rows without the stamp: all kept (their day comes from `mp_processing_time_ms` or event time);
 * - rows whose day is `s` (`-5 min <= s - t <= 5 days`): `s` is in `[F, E)`;
 * - backfills whose day is the event time `t >= F` (`s - t > 5 days`): `s > F + 5 days`;
 * - rows whose event time runs ahead of the stamp (`t - s > 5 min`), whose day is also `t`: kept
 *   when `s >= F - 1 day`, so any row up to one day ahead is kept. A row more than a day ahead of
 *   its stamp with the stamp before the batch is not exported: the one loss of the filter, decided
 *   by the PM in #268 (a device clock that ran more than a day ahead).
 */

import { addUtcDays } from "./window.ts";

const DAY_MS = 86_400_000;
/** How far an event time may run ahead of its stamp and still be exported. */
export const MIXPANEL_STAMP_AHEAD_DAYS = 1;
/** The `received_at` rule's lateness limit: a later stamp means the row is a backfill. */
export const MIXPANEL_STAMP_LATE_DAYS = 5;
const STAMP = 'properties["$mp_api_timestamp_ms"]';

export interface MixpanelStampBounds {
  /** Lowest stamp kept: `F - 1 day`. */
  readonly fromMs: number;
  /** Stamps from here up to `backfillMs` are dropped: `E`. */
  readonly endMs: number;
  /** Stamps from here on are kept as possible backfills: `F + 5 days`. */
  readonly backfillMs: number;
}

/** Bounds for the inclusive UTC batch `[fromDay, toDay]`. */
export function mixpanelStampBounds(fromDay: string, toDay: string): MixpanelStampBounds {
  const from = Date.parse(`${fromDay}T00:00:00Z`);
  return {
    fromMs: from - MIXPANEL_STAMP_AHEAD_DAYS * DAY_MS,
    endMs: Date.parse(`${addUtcDays(toDay, 1)}T00:00:00Z`),
    backfillMs: from + MIXPANEL_STAMP_LATE_DAYS * DAY_MS,
  };
}

/** The export's `where` expression for the batch `[fromDay, toDay]`. */
export function mixpanelStampWhere(fromDay: string, toDay: string): string {
  const { fromMs, endMs, backfillMs } = mixpanelStampBounds(fromDay, toDay);
  return `not defined(${STAMP}) or (${STAMP} >= ${fromMs} and (${STAMP} < ${endMs} or ${STAMP} >= ${backfillMs}))`;
}

/**
 * What the `where` expression selects, for tests: the same bounds applied to one exported event.
 * A stamp that is not a number is treated as undefined here; see the PR notes of #268.
 */
export function matchesMixpanelStampFilter(event: unknown, bounds: MixpanelStampBounds): boolean {
  const properties =
    typeof event === "object" && event !== null
      ? (event as { properties?: Record<string, unknown> }).properties
      : undefined;
  const s = properties?.$mp_api_timestamp_ms;
  if (typeof s !== "number") return true;
  return s >= bounds.fromMs && (s < bounds.endMs || s >= bounds.backfillMs);
}

/**
 * Rough stage-step cost per day of events at `batchDays`, from the rc.5 measurement (#268):
 * 155 µs per streamed line and 88 µs per row inside the batch. With the filter a request streams
 * about `batchDays + 2.1` days of lines: the batch, 1.1 days of look-ahead the stamp cannot
 * separate from backfills (measured), and the 1-day ahead margin.
 */
const US_PER_LINE = 155;
const US_PER_ROW = 88;
const EXTRA_LINE_DAYS = 2.1;
/** Half the 30-minute step limit, because runs of the same batch varied by 1.4x. */
export const STAGE_TARGET_SECONDS = 900;

/** Estimated events per day that fit a stage step of `batchDays` in `STAGE_TARGET_SECONDS`. */
export function estimatedMixpanelEventsPerDay(batchDays: number): number {
  const micros = (batchDays + EXTRA_LINE_DAYS) * US_PER_LINE + batchDays * US_PER_ROW;
  return Math.floor((STAGE_TARGET_SECONDS * 1_000_000) / micros);
}

/**
 * A one-line hint when `eventsPerDay` suggests a smaller batch than `batchDays`, else null.
 * An estimate: it does not account for projects whose export repeats events (#265).
 */
export function mixpanelBatchHint(eventsPerDay: number, batchDays: number): string | null {
  if (eventsPerDay <= estimatedMixpanelEventsPerDay(batchDays)) return null;
  const volume = `about ${Math.round(eventsPerDay).toLocaleString("en-US")} events a day recently`;
  for (let b = batchDays - 1; b >= 1; b--) {
    if (eventsPerDay <= estimatedMixpanelEventsPerDay(b)) {
      return `Batch size:   ${volume}; --batch-days ${b} is more likely to fit the 30-minute stage step (an estimate)`;
    }
  }
  return `Batch size:   ${volume}; even --batch-days 1 may not fit the 30-minute stage step (an estimate)`;
}
