/**
 * Server-side receive-stamp filter for the Mixpanel export of one batch (spec `6.9.mixpanel`
 * `__ingest_ts`, #268).
 *
 * The export selects by event date, but a batch keeps rows by receive day, so most of the
 * `[F - 6, T + 1]` request is thrown away after parsing. #268 measured that the export's `where`
 * parameter applies a filter on `properties["$mp_api_timestamp_ms"]`; a probe of
 * `properties["time"]` matched nothing, and `event["$time"]` was not tried live. This filter uses
 * only the receive stamp. It is a superset of what the stager keeps, apart from the one corner
 * below; the stager's own row selection after download is unchanged.
 *
 * With `s` the stamp, `F` the batch start and `E` the day after the batch end (UTC midnight, ms):
 * - a stamp that is not a number of at least the 2000-01-01 epoch in ms (missing, a string, zero,
 *   epoch seconds): passed through to the stager's own parser, which takes a valid epoch-seconds
 *   value as the stamp and falls back to `mp_processing_time_ms` or the event time only for an
 *   unusable one. In Mixpanel's expression rules a comparison of a missing or non-numeric value is
 *   undefined (not false), and `not` of undefined is true, so `not (s >= MIN)` passes all of them;
 * - rows whose day is `s` (`-5 min <= s - t <= 5 days`): `s` is in `[F, E)`;
 * - possible backfills, whose day is the event time `t >= F` (`s - t > 5 days`): `s >= F + 5 days`;
 * - rows whose event time runs ahead of the stamp (`t - s > 5 min`), whose day is also `t`: kept
 *   when `s >= F - 1 day`, so any row up to one day ahead is kept. A row more than a day ahead of
 *   its stamp can have its stamp before `F - 1 day` and is then not exported: the one loss of the
 *   filter, decided by the PM in #268 (a device clock that ran more than a day ahead).
 */

import { MIN_TIMESTAMP_US } from "@hapsu/core";
import { addUtcDays } from "./window.ts";

const DAY_MS = 86_400_000;
/** How far an event time may run ahead of its stamp and still be exported. */
export const MIXPANEL_STAMP_AHEAD_DAYS = 1;
/** The `received_at` rule's lateness limit: a later stamp means the row is a backfill. */
export const MIXPANEL_STAMP_LATE_DAYS = 5;
/** Smallest stamp the stager reads as milliseconds (2000-01-01 UTC); epoch seconds are below it. */
export const MIXPANEL_STAMP_MIN_MS = MIN_TIMESTAMP_US / 1_000;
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
  return `not (${STAMP} >= ${MIXPANEL_STAMP_MIN_MS}) or (${STAMP} >= ${fromMs} and (${STAMP} < ${endMs} or ${STAMP} >= ${backfillMs}))`;
}

/**
 * Mixpanel's documented comparison of a property with a number: undefined (null here) unless the
 * value is a number. `and` and `or` treat undefined as false; `not` of undefined is true.
 */
function atLeast(value: unknown, bound: number): boolean | null {
  return typeof value === "number" && Number.isFinite(value) ? value >= bound : null;
}
function below(value: unknown, bound: number): boolean | null {
  return typeof value === "number" && Number.isFinite(value) ? value < bound : null;
}
const truthy = (value: boolean | null): boolean => value === true;

/**
 * What the `where` expression selects, for tests: the expression evaluated on one exported event
 * with Mixpanel's documented semantics (a comparison of a missing or non-numeric value is
 * undefined; `and` and `or` treat it as false, and `not` of it is true).
 */
export function matchesMixpanelStampFilter(event: unknown, bounds: MixpanelStampBounds): boolean {
  const properties =
    typeof event === "object" && event !== null
      ? (event as { properties?: Record<string, unknown> }).properties
      : undefined;
  const s = properties?.$mp_api_timestamp_ms;
  const usable = truthy(atLeast(s, MIXPANEL_STAMP_MIN_MS));
  return (
    !usable ||
    (truthy(atLeast(s, bounds.fromMs)) &&
      (truthy(below(s, bounds.endMs)) || truthy(atLeast(s, bounds.backfillMs))))
  );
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

export interface MixpanelBatchHintInput {
  /** Recent export rows per date, repeats included, from the timezone check's download. */
  readonly rowsPerDay: number;
  /** `--batch-days` of the run. */
  readonly batchDays: number;
  /** Longest batch the run actually has, when its window is known; else `batchDays`. */
  readonly longestBatchDays?: number;
  /** Estimated Workflow steps of the run at another `--batch-days`, when its window is known. */
  readonly stepsAt?: (batchDays: number) => number;
  readonly maxSteps?: number;
}

/**
 * A one-line hint when the recent volume is above the estimate for the run's longest batch, else
 * null. An estimate: it does not account for projects whose export repeats rows (#265).
 */
export function mixpanelBatchHint(input: MixpanelBatchHintInput): string | null {
  const longest = Math.min(input.batchDays, input.longestBatchDays ?? input.batchDays);
  const { rowsPerDay } = input;
  if (rowsPerDay <= estimatedMixpanelEventsPerDay(longest)) return null;
  const head = `Batch size:   about ${Math.round(rowsPerDay).toLocaleString("en-US")} recent export rows a day`;
  const target = "the estimate for the 900-second stage target (half the 30-minute limit)";
  let smaller: number | null = null;
  for (let b = longest - 1; b >= 1; b--) {
    if (rowsPerDay <= estimatedMixpanelEventsPerDay(b)) {
      smaller = b;
      break;
    }
  }
  if (smaller === null) {
    return longest === 1
      ? `${head}; even a one-day batch is above ${target}, and no smaller --batch-days exists`
      : `${head}; no smaller --batch-days meets ${target}, not even 1`;
  }
  const steps = input.stepsAt?.(smaller);
  if (steps !== undefined && input.maxSteps !== undefined && steps > input.maxSteps) {
    return `${head}; --batch-days ${smaller} would meet ${target}, but this range then needs ${steps} Workflow steps (cap: ${input.maxSteps}); split the range with --from and --to and use --batch-days ${smaller}`;
  }
  // Without both --from and --to the run's batches and steps are not known here.
  return input.stepsAt
    ? `${head}; --batch-days ${smaller} meets ${target}`
    : `${head}; --batch-days ${smaller} meets ${target} for a full batch; a long range may need --from and --to to stay under the 6,000-step cap`;
}
