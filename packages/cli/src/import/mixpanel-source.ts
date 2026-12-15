/** Feeds stored Mixpanel events (`@hapsu/ingest` `mixpanel/stored.ts`) to the shared stager. */

import {
  type MixpanelProjectTimezone,
  MixpanelTimezoneGuard,
  normalizeStoredMixpanelEvent,
  type StoredMixpanelTimes,
  storedMixpanelIdentity,
  storedMixpanelTimes,
} from "@hapsu/ingest/src/adapters/mixpanel/stored.ts";
import { MixpanelExportError } from "./mixpanel-client.ts";
import type { AddStreamOptions, StageSource } from "./stage.ts";

/** Too many events happened "after" Mixpanel received them: the project timezone is wrong. */
export class TimezoneMismatchError extends Error {
  override name = "TimezoneMismatchError";
  constructor(
    readonly rowsAhead: number,
    readonly rowsWithBothStamps: number,
    zone: string,
  ) {
    super(
      `${rowsAhead} of ${rowsWithBothStamps} events this batch can keep are more than 5 minutes ahead of the time Mixpanel received them, so ${zone} is likely not this project's timezone; check --mixpanel-timezone against the project's timezone in Mixpanel and rerun with it`,
    );
  }
}

/** One source per batch: the timezone guard counts across the rows of that batch. */
export function mixpanelStageSource(
  zoneName: string,
  timezone: MixpanelProjectTimezone,
): StageSource {
  const guard = new MixpanelTimezoneGuard();
  // The stager asks for the times of one event up to three times in a row.
  let lastEvent: unknown;
  let lastTimes: StoredMixpanelTimes | undefined;
  const timesOf = (event: Record<string, unknown>): StoredMixpanelTimes => {
    if (event !== lastEvent || !lastTimes) {
      lastEvent = event;
      lastTimes = storedMixpanelTimes(event, timezone);
    }
    return lastTimes;
  };
  const receiveDay = (event: Record<string, unknown>): string | null => {
    const micros = timesOf(event).receivedMicros;
    return micros === null ? null : new Date(Math.floor(micros / 1_000)).toISOString().slice(0, 10);
  };
  return {
    source: "mixpanel",
    normalize: (event, options) => normalizeStoredMixpanelEvent(event, { ...options, timezone }),
    receiveDay,
    observe: (event) => guard.observe(timesOf(event)),
    assertBatch() {
      if (guard.mismatch) {
        throw new TimezoneMismatchError(guard.rowsAhead, guard.rowsWithBothStamps, zoneName);
      }
    },
    lossKey(event) {
      const day = receiveDay(event);
      const { eventName, insertId } = storedMixpanelIdentity(event);
      return day === null || eventName === null ? null : { day, eventName, dedupeKey: insertId };
    },
  };
}

/**
 * Anything but an event record means the export broke off: Mixpanel does not document how a failed
 * export ends. The message leaves out the line, which can hold user data.
 */
export const MIXPANEL_STREAM_OPTIONS: AddStreamOptions = {
  invalidLine: (lineNo) =>
    new MixpanelExportError(
      `Mixpanel export line ${lineNo} is not an event record; treating the export as incomplete`,
      "transient",
    ),
  isRecord: (value) => Object.hasOwn(value, "event") && Object.hasOwn(value, "properties"),
};
