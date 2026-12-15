/**
 * Read-only checks of a Mixpanel service account before `hapsu import mixpanel` stores it
 * (spec `6.9.mixpanel`, design §3.3): one or two `/export` requests (before retries) for the
 * credential and the project timezone, each read in full, and one `/engage` request for the
 * profile count.
 */

import {
  isKnownTimezone,
  MixpanelProjectTimezone,
  storedMixpanelTimes,
} from "@hapsu/ingest/src/adapters/mixpanel/stored.ts";
import { UsageError } from "../io.ts";
import { MixpanelClient, MixpanelExportError } from "./mixpanel-client.ts";
import { MIXPANEL_REGIONS, type MixpanelRegion } from "./scope.ts";
import { addUtcDays, formatUtcDay } from "./window.ts";

/** What `MixpanelClient.countProfiles()` returns: the profile total and Mixpanel's page size. */
export type ProfileTotals = Awaited<ReturnType<MixpanelClient["countProfiles"]>>;

/** Events the timezone check reads. */
export const TIMEZONE_PROBE_EVENTS = 1_000;
/** Dates the timezone check requests first. */
export const TIMEZONE_PROBE_RECENT_DAYS = 2;
/** Dates it requests once more when those hold fewer than `TIMEZONE_PROBE_EVENTS` events. */
export const TIMEZONE_PROBE_DAYS = 7;
/** Largest median distance between event time and receive time of a correct timezone. */
export const TIMEZONE_PROBE_MAX_OFFSET_MINUTES = 30;

/** Shorter than the import's: somebody is waiting for the answer. */
const PROBE_IDLE_TIMEOUT_MS = 2 * 60_000;
const RETRY_DELAY_MS = 2_000;

/** Same shape as `hapsu-jobs` accepts, which refuses offsets such as `+09:00`. */
const TIMEZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

export function parseMixpanelTimezone(raw: string): string {
  const zone = raw.trim();
  if (zone.length > 64 || !TIMEZONE_NAME.test(zone) || !isKnownTimezone(zone)) {
    throw new UsageError(
      `invalid --mixpanel-timezone "${raw}": expected an IANA timezone name such as Asia/Seoul`,
    );
  }
  return zone;
}

export function parseMixpanelRegion(raw: string): MixpanelRegion {
  const region = MIXPANEL_REGIONS.find((r) => r === raw.trim().toLowerCase());
  if (!region) {
    throw new UsageError(
      `invalid --mixpanel-region "${raw}": expected ${MIXPANEL_REGIONS.join(", ")}`,
    );
  }
  return region;
}

/** One exported event, reduced to its clocks so that no user data outlives the request. */
export interface EventClocks {
  readonly properties: Readonly<Record<string, unknown>>;
}

/** What one sampled export request returned. */
export interface EventSample {
  readonly clocks: EventClocks[];
  /** Events in the whole download, sampled or not. */
  readonly events: number;
}

/**
 * Reads the clocks of up to `TIMEZONE_PROBE_EVENTS` events at evenly spaced positions in the
 * export of the `days` dates ending yesterday by the UTC calendar. The export is not in random
 * order: its first lines can all be late arrivals (#269), so the sample keeps every `stride`-th
 * line of the whole download and doubles the stride each time it fills up, which leaves between
 * half and all of `TIMEZONE_PROBE_EVENTS`. Positions are in export order, so a busy date weighs
 * more than a quiet one.
 */
export async function sampleEventClocks(
  client: MixpanelClient,
  now: Date,
  days: number,
): Promise<EventSample> {
  // Ends yesterday: in a project timezone behind UTC, the current UTC day may not have begun.
  const toDay = addUtcDays(formatUtcDay(now), -1);
  const fromDay = addUtcDays(toDay, 1 - days);
  let clocks: EventClocks[] = [];
  let seen = 0;
  let stride = 1;
  const read = (line: string) => {
    if (line.trim() === "") return;
    // Only a sampled line is parsed.
    if (seen++ % stride !== 0) return;
    let event: { properties?: Record<string, unknown> } | null = null;
    try {
      event = JSON.parse(line);
    } catch {
      // Reported below, without the line: it can hold user data.
    }
    const properties = event?.properties;
    if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
      throw new MixpanelExportError("Mixpanel export returned an unreadable event", "transient");
    }
    const { time, $mp_api_timestamp_ms, mp_processing_time_ms } = properties;
    clocks.push({ properties: { time, $mp_api_timestamp_ms, mp_processing_time_ms } });
    if (clocks.length >= TIMEZONE_PROBE_EVENTS) {
      clocks = clocks.filter((_, i) => i % 2 === 0);
      stride *= 2;
    }
  };

  const decoder = new TextDecoder();
  let rest = "";
  // `limit` is never sent (spec 6.9).
  for await (const chunk of client.exportEvents(fromDay, toDay)) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) read(line);
  }
  read(rest + decoder.decode());
  return { clocks, events: seen };
}

export type TimezoneCheck =
  | { readonly status: "ok"; readonly events: number }
  | { readonly status: "unchecked" }
  | {
      readonly status: "mismatch";
      readonly events: number;
      /** Median of receive time minus event time. Negative: events seem to come from the future. */
      readonly offsetMinutes: number;
      readonly message: string;
    };

/** Of a refused offset. 30.1 minutes must not read as the 30 that are allowed. */
function formatRefusedOffset(minutes: number): string {
  const abs = Math.max(Math.round(Math.abs(minutes)), TIMEZONE_PROBE_MAX_OFFSET_MINUTES + 1);
  return `${Math.floor(abs / 60)}h ${String(abs % 60).padStart(2, "0")}m`;
}

/** Mixpanel receives most events seconds after they happen, unless the timezone is wrong. */
export function checkTimezone(clocks: readonly EventClocks[], zoneName: string): TimezoneCheck {
  const zone = new MixpanelProjectTimezone(zoneName);
  const lags: number[] = [];
  for (const event of clocks) {
    const { eventMicros, stampMicros } = storedMixpanelTimes(event, zone);
    if (eventMicros !== null && stampMicros !== null) lags.push(stampMicros - eventMicros);
  }
  if (lags.length === 0) return { status: "unchecked" };
  lags.sort((a, b) => a - b);
  const mid = lags.length >> 1;
  const median =
    lags.length % 2 === 1
      ? (lags[mid] as number)
      : ((lags[mid - 1] as number) + (lags[mid] as number)) / 2;
  const offsetMinutes = median / 60_000_000;
  if (Math.abs(offsetMinutes) <= TIMEZONE_PROBE_MAX_OFFSET_MINUTES) {
    return { status: "ok", events: lags.length };
  }
  const side = offsetMinutes < 0 ? "after" : "before";
  return {
    status: "mismatch",
    events: lags.length,
    offsetMinutes,
    message: `with timezone ${zoneName}, event times are ${formatRefusedOffset(offsetMinutes)} ${side} the time Mixpanel received the events (median of ${lags.length} recent events)`,
  };
}

export interface MixpanelProbeOptions {
  readonly region: MixpanelRegion;
  readonly projectId: string;
  /** `username:secret`. */
  readonly serviceAccount: string;
  readonly profiles: boolean;
  readonly fetch: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: Date;
}

export type MixpanelProbeResult =
  | {
      readonly ok: true;
      readonly clocks: readonly EventClocks[];
      /** Exported events per date in the dates the timezone check read, repeats included. */
      readonly eventsPerDay: number;
      /** Null when profiles are off or Mixpanel gave no count. */
      readonly profiles: ProfileTotals | null;
      /** Why there is no count. */
      readonly profilesProblem?: string;
    }
  | {
      readonly ok: false;
      readonly reason: "auth" | "unavailable";
      /** Hapsu's description: never Mixpanel's response text (#295). */
      readonly detail: string;
      readonly httpStatus?: number;
    };

/** Checks that the service account can read the project's events and, if wanted, its profiles. */
export async function probeMixpanel(options: MixpanelProbeOptions): Promise<MixpanelProbeResult> {
  const client = new MixpanelClient({
    region: options.region,
    projectId: options.projectId,
    serviceAccount: options.serviceAccount,
    fetch: options.fetch,
    idleTimeoutMs: PROBE_IDLE_TIMEOUT_MS,
  });
  // One retry: each request counts toward 60 per hour.
  const ask = async <T>(request: () => Promise<T>): Promise<T | MixpanelExportError> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await request();
      } catch (err) {
        if (!(err instanceof MixpanelExportError)) throw err;
        if (err.kind !== "transient" || attempt === 2) return err;
        await options.sleep(RETRY_DELAY_MS);
      }
    }
  };

  // Two dates are enough on a busy project. Fewer than `TIMEZONE_PROBE_EVENTS` rows there also
  // reads seven, which can be large when earlier dates were busy (a weekday-only project on a
  // Monday). At most two export requests before retries; each may retry once, all count toward
  // the export quota.
  let sampledDays = TIMEZONE_PROBE_RECENT_DAYS;
  let sample = await ask(() => sampleEventClocks(client, options.now, sampledDays));
  if (!(sample instanceof MixpanelExportError) && sample.events < TIMEZONE_PROBE_EVENTS) {
    sampledDays = TIMEZONE_PROBE_DAYS;
    sample = await ask(() => sampleEventClocks(client, options.now, sampledDays));
  }
  const clocks = sample instanceof MixpanelExportError ? sample : sample.clocks;
  if (clocks instanceof MixpanelExportError) {
    return {
      ok: false,
      reason: clocks.kind === "auth" ? "auth" : "unavailable",
      detail: clocks.summary,
      ...(clocks.status !== undefined ? { httpStatus: clocks.status } : {}),
    };
  }
  const eventsPerDay = (sample as EventSample).events / sampledDays;
  if (!options.profiles) return { ok: true, clocks, eventsPerDay, profiles: null };
  const profiles = await ask(() => client.countProfiles());
  if (!(profiles instanceof MixpanelExportError))
    return { ok: true, clocks, eventsPerDay, profiles };
  if (profiles.kind === "auth") {
    return {
      ok: false,
      reason: "auth",
      detail: `the service account can export events but not user profiles; pass --no-profiles to import events only (${profiles.summary})`,
      ...(profiles.status !== undefined ? { httpStatus: profiles.status } : {}),
    };
  }
  return { ok: true, clocks, eventsPerDay, profiles: null, profilesProblem: profiles.summary };
}
