import {
  cleanString,
  DETERMINISTIC_ID_PREFIX,
  deriveIdentityEdge,
  formatTimestamp,
  MAX_TIMESTAMP_US,
  MIN_TIMESTAMP_US,
  parseTimestamp,
  RANDOM_ID_PREFIX,
} from "@hapsu/core";
import type { IdentityEdgesRow } from "@hapsu/schema";
import { DEFAULT_LIMITS, resolveLimits, type SendLimits } from "../../pipeline/limits.ts";
import { checkRow } from "../../pipeline/validate.ts";
import type { ImportedEventsRow, ImportedIdentityEdgesRow } from "../posthog/stored.ts";
import type { Geo, NormalizeContext, PrivacySettings } from "../types.ts";
import {
  mixpanelEpochMicros,
  normalizeMixpanelTrackRecord,
  trackEventKindAndName,
} from "./normalize.ts";

/**
 * One stored Mixpanel event as Raw Data Export (`GET /api/2.0/export?time_in_ms=true`) returns it
 * (spec `6.9.mixpanel`). Known live-vs-import differences:
 *
 * - The export leaves out `$identify`, so device-to-user links come from the events themselves.
 * - React Native SDKs send no `$insert_id`, so their live rows have `h1:` IDs while exported rows
 *   carry the ID Mixpanel assigned. An event sent to both systems does not collapse.
 * - `distinct_id` is the canonical ID at export time, so a later merge changes it.
 */
export interface StoredMixpanelEvent {
  readonly event?: unknown;
  readonly properties?: unknown;
  readonly [key: string]: unknown;
}

/**
 * Keys Mixpanel adds on its servers. Read where a column needs them, then dropped. `$import` marks
 * rows sent to `/import` (measured on scratch, design §3.8.1). `$is_reshuffled` and
 * `$preshuffle_distinct_id` appeared on an event Mixpanel's ID merge rewrote (seeded project,
 * 2026-12-12), and `$distinct_id_before_identity` is Mixpanel's documented internal ID merge key
 * (#284). Mixpanel also fills `$user_id` on
 * exported events the client sent without one; that key is kept (spec `6.9.mixpanel`
 * `distinct_id_kind`).
 */
export const MIXPANEL_SERVER_ADDED_KEYS: ReadonlySet<string> = new Set([
  "$import",
  "$mp_api_endpoint",
  "$mp_api_timestamp_ms",
  "$mp_event_size",
  "$mp_raw_user_agent",
  "mp_processing_time_ms",
  "mp_country_code",
  "$region",
  "$city",
  "$distinct_id_before_identity",
  "$is_reshuffled",
  "$preshuffle_distinct_id",
]);

/** Neither the event time nor a Mixpanel receive stamp is usable, so there is no partition. */
export const MIXPANEL_IMPORT_TIME_UNUSABLE = "mixpanel.import_time_unusable";
/** Note on an accepted row whose ID is the live `h1:` hash because `$insert_id` was unusable. */
export const INSERT_ID_MISSING_NOTE = "insert_id_missing";

const US_PER_MS = 1_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
/** `received_at = s` only when `-5 min <= s - t <= 5 days`. `/track` refuses anything older. */
const MAX_AHEAD_US = 5 * MS_PER_MINUTE * US_PER_MS;
const MAX_LATE_US = 5 * MS_PER_DAY * US_PER_MS;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Converts wall-clock times of one IANA zone to UTC. Projects created before 2023 store and
 * export `time` as local wall-clock time written as if it were UTC.
 */
export class MixpanelProjectTimezone {
  readonly isUtc: boolean;
  private readonly format: Intl.DateTimeFormat;
  /** Milliseconds to add to a wall-clock time, per wall-clock minute. */
  private readonly shiftByMinute = new Map<number, number>();

  /** Throws a `RangeError` for an unknown zone. */
  constructor(zone: string) {
    this.format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    this.isUtc = this.format.resolvedOptions().timeZone === "UTC";
  }

  /** The UTC instant of a wall-clock time, both in epoch microseconds. */
  toUtcMicros(wallMicros: number): number {
    if (this.isUtc) return wallMicros;
    const minute = Math.floor(wallMicros / (MS_PER_MINUTE * US_PER_MS));
    let shift = this.shiftByMinute.get(minute);
    if (shift === undefined) {
      shift = this.shiftAt(minute * MS_PER_MINUTE);
      // A batch spans about 12 days (17,280 minutes), so this only bounds odd data.
      if (this.shiftByMinute.size >= 100_000) this.shiftByMinute.clear();
      this.shiftByMinute.set(minute, shift);
    }
    return wallMicros + shift * US_PER_MS;
  }

  private shiftAt(wallMs: number): number {
    // Transitions are months apart, so a day either side sees the offset before and after one.
    const before = this.offsetAt(wallMs - MS_PER_DAY);
    const after = this.offsetAt(wallMs + MS_PER_DAY);
    // A repeated wall-clock time matches both offsets: the larger one is the earlier instant.
    for (const offset of [Math.max(before, after), Math.min(before, after)]) {
      if (this.offsetAt(wallMs - offset) === offset) return -offset;
    }
    // A wall-clock time the clocks skipped: read it with the offset in force before the change.
    return -before;
  }

  /** UTC offset in milliseconds at an instant. */
  private offsetAt(utcMs: number): number {
    const part: Record<string, number> = {};
    for (const { type, value } of this.format.formatToParts(utcMs)) part[type] = Number(value);
    const wall = Date.UTC(
      part.year as number,
      (part.month as number) - 1,
      part.day as number,
      part.hour as number,
      part.minute as number,
      part.second as number,
    );
    return wall - Math.floor(utcMs / 1_000) * 1_000;
  }
}

/** True for a zone name `Intl` knows. */
export function isKnownTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The two clocks of one exported row, in epoch microseconds UTC. Null when unusable. */
export interface StoredMixpanelTimes {
  /** Event time `t`, converted from the project timezone. */
  readonly eventMicros: number | null;
  /** Mixpanel's receive stamp `s`. */
  readonly stampMicros: number | null;
  /** `__ingest_ts`: the stamp when it is plausible for this event, else the event time. */
  readonly receivedMicros: number | null;
}

const ISO_OFFSET = /(?:[Zz]|[+-]\d{2}(?::?\d{2})?)$/;

/**
 * An exported time in epoch microseconds UTC. One without an offset is wall-clock time of the
 * project. Null when unreadable or outside the supported range.
 */
export function storedTimeMicros(raw: unknown, zone: MixpanelProjectTimezone): number | null {
  let micros: number | null;
  if (typeof raw === "number") {
    const wall = mixpanelEpochMicros(raw);
    micros = wall === null ? null : zone.toUtcMicros(wall);
  } else {
    const parsed = parseTimestamp(raw);
    if (parsed.status !== "ok") return null;
    // A string with an offset names an instant, so there is nothing to convert.
    micros = ISO_OFFSET.test((raw as string).slice(10))
      ? parsed.epochMicros
      : zone.toUtcMicros(parsed.epochMicros);
  }
  // The parsers checked the wall-clock time. Converting it can move it out of the range.
  return micros !== null && micros >= MIN_TIMESTAMP_US && micros < MAX_TIMESTAMP_US ? micros : null;
}

function stampMicros(properties: Record<string, unknown>): number | null {
  for (const key of ["$mp_api_timestamp_ms", "mp_processing_time_ms"]) {
    const raw = properties[key];
    const micros = typeof raw === "number" ? mixpanelEpochMicros(raw) : null;
    if (micros !== null) return micros;
  }
  return null;
}

/** Applies the `received_at` rule to one exported record. Never uses the wall clock. */
export function storedMixpanelTimes(
  event: unknown,
  zone: MixpanelProjectTimezone,
): StoredMixpanelTimes {
  const properties = isRecord(event) && isRecord(event.properties) ? event.properties : {};
  const t = storedTimeMicros(properties.time, zone);
  const s = stampMicros(properties);
  let received = t ?? s;
  if (t !== null && s !== null && s - t >= -MAX_AHEAD_US && s - t <= MAX_LATE_US) received = s;
  return { eventMicros: t, stampMicros: s, receivedMicros: received };
}

/** Share of two-stamp rows whose event time may run ahead of the stamp before a batch fails. */
export const TIMEZONE_MISMATCH_MAX_RATIO = 0.01;

/**
 * Timezone run guard. An event cannot reach Mixpanel before it happened, so many event times ahead
 * of the receive stamp mean the project timezone is wrong. Only zones east of UTC show up this
 * way: a zone west of UTC looks like late delivery.
 */
export class MixpanelTimezoneGuard {
  rowsWithBothStamps = 0;
  rowsAhead = 0;

  observe(times: StoredMixpanelTimes): void {
    if (times.eventMicros === null || times.stampMicros === null) return;
    this.rowsWithBothStamps++;
    if (times.eventMicros - times.stampMicros > MAX_AHEAD_US) this.rowsAhead++;
  }

  get mismatch(): boolean {
    return this.rowsAhead > this.rowsWithBothStamps * TIMEZONE_MISMATCH_MAX_RATIO;
  }
}

export interface NormalizeStoredMixpanelOptions {
  readonly projectId: string;
  readonly timezone: MixpanelProjectTimezone;
  readonly privacy?: PrivacySettings;
  readonly limits?: Partial<SendLimits>;
}

export type StoredMixpanelOutcome =
  | {
      readonly kind: "row";
      readonly row: ImportedEventsRow;
      readonly edge: ImportedIdentityEdgesRow | null;
      readonly droppedEdgeReason?: string;
      readonly notes?: readonly string[];
    }
  | { readonly kind: "rejected"; readonly reason: string; readonly detail?: string };

function text(value: unknown): string | null {
  return typeof value === "string" ? cleanString(value) : null;
}

function storedGeo(properties: Record<string, unknown>): Geo | null {
  const country = text(properties.mp_country_code);
  const region = text(properties.$region);
  const city = text(properties.$city);
  return country === null && region === null && city === null ? null : { country, region, city };
}

/** A copy of `properties` without server-added keys and with `time` in UTC. */
function prepareProperties(
  properties: Record<string, unknown>,
  eventMicros: number | null,
  zone: MixpanelProjectTimezone,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    // No export row has carried an address, and `context.ip` is NULL on every imported row.
    if (key === "ip" || MIXPANEL_SERVER_ADDED_KEYS.has(key)) continue;
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (zone.isUtc) return out;
  if (eventMicros !== null) {
    out.time =
      eventMicros % US_PER_MS === 0 ? eventMicros / US_PER_MS : formatTimestamp(eventMicros);
  } else if (out.time !== undefined && out.time !== null && out.time !== "") {
    // The wall-clock value can look valid to the live adapter although its instant is not.
    out.time = "invalid";
  }
  return out;
}

/**
 * Normalizes one stored Mixpanel event through the live `/track` adapter, adds the import-only
 * `observed` edge, validates the rows and sets `__ingest_ts = received_at` (spec `6.9.mixpanel`).
 */
export async function normalizeStoredMixpanelEvent(
  event: unknown,
  options: NormalizeStoredMixpanelOptions,
): Promise<StoredMixpanelOutcome> {
  const limits = options.limits ? resolveLimits(options.limits) : DEFAULT_LIMITS;
  const times = storedMixpanelTimes(event, options.timezone);
  if (times.receivedMicros === null) {
    return { kind: "rejected", reason: MIXPANEL_IMPORT_TIME_UNUSABLE };
  }

  // A usable time came out of `properties`, so both the event and its properties are objects.
  const record = event as Record<string, unknown>;
  const rawProperties = record.properties as Record<string, unknown>;
  const properties = prepareProperties(rawProperties, times.eventMicros, options.timezone);
  const context: NormalizeContext = {
    projectId: options.projectId,
    receivedAt: new Date(Math.floor(times.receivedMicros / US_PER_MS)),
    receivedAtMicros: times.receivedMicros,
    geo: storedGeo(rawProperties),
    ...(options.privacy ? { privacy: options.privacy } : {}),
  };
  const normalize = (props: Record<string, unknown>) =>
    normalizeMixpanelTrackRecord(
      { record: { event: record.event, properties: props }, tokenStatus: "ok" },
      false,
      context,
      // An exported exempt-shaped event without `$insert_id` gets the timestamp hash, never the
      // live random ID, so a re-import is deterministic (#252).
      { deterministicExemptId: true },
    );

  const outcome = await normalize(properties);
  if (!outcome.ok) return { kind: "rejected", reason: outcome.reason };

  const liveRow = outcome.row;
  let eventId = liveRow.event_id;
  if (eventId.startsWith(RANDOM_ID_PREFIX) && eventId !== rawProperties.$insert_id) {
    // Live ingest gives a random ID to an event without `$insert_id` or a valid time. A retried
    // batch must produce the same rows, so hash the receive stamp in place of the missing time.
    const stamped = await normalize({ ...properties, time: times.receivedMicros / US_PER_MS });
    if (stamped.ok) eventId = stamped.row.event_id;
  }
  const insertIdMissing =
    eventId.startsWith(DETERMINISTIC_ID_PREFIX) && eventId !== rawProperties.$insert_id;

  const row: ImportedEventsRow = {
    ...liveRow,
    event_id: eventId,
    __ingest_ts: liveRow.received_at,
  };
  const { __ingest_ts: _ingestTs, ...eventsRow } = row;
  const rowCheck = checkRow("events", eventsRow, limits);
  if (!rowCheck.ok) {
    return {
      kind: "rejected",
      reason: `mixpanel.import_${rowCheck.reason}`,
      detail: rowCheck.detail,
    };
  }

  // The export leaves out `$identify`, so an event carrying both IDs is the only evidence of the
  // link. `$create_alias` keeps its live mapping.
  const liveEdge: IdentityEdgesRow | null =
    liveRow.event_kind === "identify" || liveRow.event_kind === "alias"
      ? outcome.edge && { ...outcome.edge, event_id: eventId }
      : deriveIdentityEdge(eventsRow, { isServerSdk: true });
  let edge: ImportedIdentityEdgesRow | null = null;
  let droppedEdgeReason: string | undefined;
  if (liveEdge !== null) {
    const edgeCheck = checkRow("identity_edges", liveEdge, limits);
    if (edgeCheck.ok) edge = { ...liveEdge, __ingest_ts: liveEdge.received_at };
    else droppedEdgeReason = edgeCheck.reason;
  }

  return {
    kind: "row",
    row,
    edge,
    ...(droppedEdgeReason === undefined ? {} : { droppedEdgeReason }),
    ...(insertIdMissing ? { notes: [INSERT_ID_MISSING_NOTE] } : {}),
  };
}

/** Where a rejected record counts: its event name in Hapsu and its `$insert_id`. */
export function storedMixpanelIdentity(event: unknown): {
  readonly eventName: string | null;
  readonly insertId: string;
} {
  if (!isRecord(event)) return { eventName: null, insertId: "" };
  const name = text(event.event);
  const insertId = isRecord(event.properties) ? event.properties.$insert_id : undefined;
  return {
    eventName: name === null || name.trim() === "" ? null : trackEventKindAndName(name).eventName,
    insertId: typeof insertId === "string" ? insertId : "",
  };
}
