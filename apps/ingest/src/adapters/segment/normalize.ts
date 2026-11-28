import {
  cleanString,
  coerceJsonObject,
  deriveIdentityEdge,
  type EventKind,
  NORMALIZATION_VERSION,
  normalizeEventKind,
  normalizeId,
  normalizeOsName,
  resolveEventId,
  resolveTime,
} from "@hapsu/core";
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import type { Geo, NormalizeContext, NormalizeResult, RejectedEvent } from "../types.ts";
import { classifyLibrary, platformFromOsName } from "./libraries.ts";

/** Decoded request body, shared by the batch and the single-call routes. */
export interface SegmentPayload {
  /** The request's messages in order (`batch` items, or the one single-call body). */
  readonly messages: readonly unknown[];
  /** Batch-level `sentAt`; an event-level `sentAt` takes precedence. */
  readonly batchSentAt: unknown;
  /**
   * Batch-level `context` (HTTP API `/v1/batch`), shallow-merged under each message's own
   * `context`. Undefined when absent or not an object.
   */
  readonly batchContext: Record<string, unknown> | undefined;
}

/** `event_name` constants for non-track kinds (brief 6.3 mapping table). */
export const SEGMENT_EVENT_NAMES: Readonly<Record<Exclude<EventKind, "track">, string>> = {
  screen: "$screen",
  page: "$pageview",
  identify: "$identify",
  group: "$groupidentify",
  alias: "$create_alias",
};

/**
 * Reasons an event is quarantined. Stable log keys. ID reasons carry the @hapsu/core
 * `IdQuarantineReason` as a suffix (e.g. `segment.invalid_user_id.too_long`) and JSON reasons
 * the `JsonQuarantineReason` (e.g. `segment.properties_too_large`).
 */
export const SEGMENT_REJECT_REASONS = {
  notAnObject: "segment.not_an_object",
  unsupportedType: "segment.unsupported_type",
  missingEventName: "segment.missing_event_name",
  invalidEventName: "segment.invalid_event_name",
  missingDistinctId: "segment.missing_distinct_id",
} as const;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbsent(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

/** A free-text value: strings cleaned, finite numbers stringified, anything else null. */
function text(value: unknown): string | null {
  if (typeof value === "string") return cleanString(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function nested(object: Json, key: string, field: string): unknown {
  const inner = object[key];
  return isRecord(inner) ? inner[field] : undefined;
}

/** ISO alpha-2 uppercase, or null for missing, malformed, `T1` (Tor) and `XX` (unknown). */
export function countryCode(value: string | null): string | null {
  const code = value?.trim().toUpperCase() ?? "";
  if (!/^[A-Z]{2}$/.test(code) || code === "T1" || code === "XX") return null;
  return code;
}

/** `context.geo` from `request.cf`: region and city only (country goes to `country_code`). */
function cfGeoContext(geo: Geo): Json | null {
  const out: Json = {};
  const region = cleanString(geo.region);
  const city = cleanString(geo.city);
  if (region !== null) out.region = region;
  if (city !== null) out.city = city;
  return Object.keys(out).length > 0 ? out : null;
}

/** Drops null-valued keys: an absent optional column is stored as NULL by Pipelines. */
function compact<Row extends object>(row: Row): Row {
  return Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)) as Row;
}

type EventOutcome =
  | { readonly ok: true; readonly row: EventsRow; readonly edge: IdentityEdgesRow | null }
  | { readonly ok: false; readonly reason: string };

function reject(reason: string): EventOutcome {
  return { ok: false, reason };
}

/**
 * Normalizes one Segment message into an `events` row (and its identity edge, if any),
 * following the Segment column of the brief's 6.3 mapping table. Never throws on client input.
 */
export async function normalizeSegmentMessage(
  message: unknown,
  payload: SegmentPayload,
  context: NormalizeContext,
): Promise<EventOutcome> {
  if (!isRecord(message)) return reject(SEGMENT_REJECT_REASONS.notAnObject);

  // event_kind / event_name
  const kind = typeof message.type === "string" ? normalizeEventKind(message.type) : null;
  if (kind === null) return reject(SEGMENT_REJECT_REASONS.unsupportedType);
  let eventName: string;
  let rawEventName: string | null = null;
  let viewName: string | null = null;
  if (kind === "track") {
    if (isAbsent(message.event)) return reject(SEGMENT_REJECT_REASONS.missingEventName);
    if (typeof message.event !== "string") return reject(SEGMENT_REJECT_REASONS.invalidEventName);
    const cleaned = cleanString(message.event);
    if (cleaned === null || cleaned.trim() === "") {
      return reject(SEGMENT_REJECT_REASONS.missingEventName);
    }
    eventName = cleaned;
    rawEventName = message.event;
  } else {
    eventName = SEGMENT_EVENT_NAMES[kind];
    if (kind === "screen" || kind === "page") {
      viewName = text(message.name);
      // Screen/page carry their name outside `properties`, so it stands in for the original
      // event name in the h1: hash; otherwise two screens differing only by name would collide.
      rawEventName = viewName;
    }
  }

  // distinct_id / distinct_id_kind / user_id / anonymous_id
  const userId = normalizeId(message.userId);
  if (userId.status === "quarantine") return reject(`segment.invalid_user_id.${userId.reason}`);
  const anonymousId = normalizeId(message.anonymousId);
  if (anonymousId.status === "quarantine") {
    return reject(`segment.invalid_anonymous_id.${anonymousId.reason}`);
  }
  const user = userId.status === "ok" ? userId.value : null;
  const anonymous = anonymousId.status === "ok" ? anonymousId.value : null;
  const distinctId = user ?? anonymous;
  if (distinctId === null) return reject(SEGMENT_REJECT_REASONS.missingDistinctId);

  // groupId / previousId move into context as lossless string IDs.
  const moved: Json = {};
  for (const key of ["groupId", "previousId"] as const) {
    const id = normalizeId(message[key]);
    if (id.status === "quarantine") {
      return reject(
        `segment.invalid_${key === "groupId" ? "group_id" : "previous_id"}.${id.reason}`,
      );
    }
    if (id.status === "ok") moved[key] = id.value;
  }
  if (!isAbsent(message.category)) moved.category = message.category;

  // context: batch context under the event's own, repeated `traits` dropped, moved fields added.
  const rawContext = message.context;
  const eventContext: Json = isRecord(rawContext)
    ? { ...rawContext }
    : isAbsent(rawContext)
      ? {}
      : { value: rawContext };
  const merged: Json = { ...payload.batchContext, ...eventContext, ...moved };
  delete merged.traits;

  const libraryName = text(nested(merged, "library", "name"));
  const sender = classifyLibrary(libraryName);
  let country: string | null = null;
  if (sender.kind === "client" && context.geo !== null) {
    country = countryCode(context.geo.country);
    const geo = cfGeoContext(context.geo);
    if (geo !== null) {
      merged.geo = isRecord(merged.geo) ? { ...merged.geo, ...geo } : geo;
    }
  }

  const contextJson = coerceJsonObject(merged);
  if (contextJson.status === "quarantine") return reject(`segment.context_${contextJson.reason}`);
  const finalContext = contextJson.status === "ok" ? contextJson.value : {};

  const propertiesJson = coerceJsonObject(message.properties);
  if (propertiesJson.status === "quarantine") {
    return reject(`segment.properties_${propertiesJson.reason}`);
  }
  const properties = propertiesJson.status === "ok" ? propertiesJson.value : {};

  let traits: Json | null = null;
  if (kind === "identify" || kind === "group") {
    const traitsJson = coerceJsonObject(message.traits);
    if (traitsJson.status === "quarantine") return reject(`segment.traits_${traitsJson.reason}`);
    traits = traitsJson.status === "ok" ? traitsJson.value : null;
  }

  // platform / device columns
  const osName = normalizeOsName(text(nested(finalContext, "os", "name")));
  const isServer = sender.kind === "server";
  const platform = sender.platform ?? platformFromOsName(osName);

  // time
  const originalAt = isAbsent(message.originalTimestamp)
    ? message.timestamp
    : message.originalTimestamp;
  const sentAt = isAbsent(message.sentAt) ? payload.batchSentAt : message.sentAt;
  const time = resolveTime({ receivedAt: context.receivedAt, originalAt, sentAt });

  const { eventId } = await resolveEventId({
    clientId: message.messageId,
    projectId: context.projectId,
    sourceProtocol: "segment",
    distinctId,
    eventKind: kind,
    rawEventName,
    hashTimestamp: time.hashTimestamp,
    properties,
    traits,
  });

  const row: EventsRow = compact({
    project_id: context.projectId,
    event_id: eventId,
    ...time.columns,
    event_kind: kind,
    event_name: eventName,
    view_name: viewName,
    distinct_id: distinctId,
    distinct_id_kind: user !== null ? "user" : "anonymous",
    user_id: user,
    anonymous_id: anonymous,
    session_id: null,
    platform,
    os_name: isServer ? null : osName,
    os_version: isServer ? null : text(nested(finalContext, "os", "version")),
    app_version: isServer ? null : text(nested(finalContext, "app", "version")),
    country_code: country,
    properties,
    traits,
    context: finalContext,
    source_protocol: "segment",
    sdk_name: libraryName,
    sdk_version: text(nested(finalContext, "library", "version")),
    normalization_version: NORMALIZATION_VERSION,
  });

  return { ok: true, row, edge: deriveIdentityEdge(row, { isServerSdk: isServer }) };
}

/** Normalizes every message of a request; bad messages are quarantined one at a time. */
export async function normalizeSegmentPayload(
  payload: SegmentPayload,
  context: NormalizeContext,
): Promise<NormalizeResult> {
  const events: EventsRow[] = [];
  const identityEdges: IdentityEdgesRow[] = [];
  const rejected: RejectedEvent[] = [];
  for (const [index, message] of payload.messages.entries()) {
    const outcome = await normalizeSegmentMessage(message, payload, context);
    if (!outcome.ok) {
      rejected.push({ index, reason: outcome.reason });
      continue;
    }
    events.push(outcome.row);
    if (outcome.edge !== null) identityEdges.push(outcome.edge);
  }
  return { events, identityEdges, rejected, discarded: {} };
}
