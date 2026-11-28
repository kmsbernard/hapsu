import {
  cleanString,
  coerceJsonObject,
  deriveIdentityEdge,
  type EventKind,
  NORMALIZATION_VERSION,
  normalizeId,
  normalizeOsName,
  normalizePlatform,
  type Platform,
  resolveEventId,
  resolveTime,
} from "@hapsu/core";
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import type { Geo, NormalizeContext, NormalizeResult, RejectedEvent } from "../types.ts";
import { CONTEXT_KEY_PATHS, CURRENT_VIEW_NAME_PATH } from "./context-keys.ts";
import type { PostHogPayload } from "./parse.ts";

/** `discarded` key for session replay events, dropped on receipt (brief 6.2). */
export const SNAPSHOT_DISCARD_REASON = "posthog.snapshot";

/**
 * Per-event quarantine codes. Stable: these strings are log keys.
 * `posthog.distinct_id_<reason>` uses `IdQuarantineReason` from @hapsu/core.
 */
export const POSTHOG_REJECT_REASONS = [
  "posthog.event_not_object",
  "posthog.event_name_missing",
  "posthog.event_name_invalid",
  "posthog.distinct_id_missing",
  "posthog.distinct_id_conflict",
  "posthog.distinct_id_not_scalar",
  "posthog.distinct_id_unsupported_type",
  "posthog.distinct_id_unsafe_integer",
  "posthog.distinct_id_non_integer_number",
  "posthog.distinct_id_blank",
  "posthog.distinct_id_too_long",
  "posthog.distinct_id_invalid_characters",
  "posthog.properties_too_deep",
  "posthog.properties_too_large",
  "posthog.traits_too_deep",
  "posthog.traits_too_large",
  "posthog.context_too_deep",
  "posthog.context_too_large",
] as const;

export type PostHogRejectReason = (typeof POSTHOG_REJECT_REASONS)[number];

/** PostHog event names with a fixed `event_kind`. Every other name, `$` or not, is `track`. */
const EVENT_KINDS: Readonly<Record<string, EventKind>> = {
  $screen: "screen",
  $pageview: "page",
  $identify: "identify",
  $groupidentify: "group",
  $create_alias: "alias",
};

/**
 * `$lib` values of PostHog server SDKs. Their events get `platform = 'server'`, NULL device
 * columns and no Geo: Geo from `request.cf` would be the data center's location. Any other
 * `$lib`, including a missing one, is not treated as a server SDK.
 */
export const SERVER_LIBS: ReadonlySet<string> = new Set([
  "posthog-python",
  "posthog-node",
  "posthog-ruby",
  "posthog-go",
  "posthog-php",
  "posthog-java",
  "posthog-server",
  "posthog-dotnet",
  "posthog-elixir",
  "posthog-rs",
]);

/**
 * `$lib` values of PostHog client SDKs. Only their events receive Geo (brief 6.2 common rule 1:
 * client requests are recognised by `$lib`). A missing or unknown `$lib` gets no Geo.
 */
export const CLIENT_LIBS: ReadonlySet<string> = new Set([
  "posthog-react-native",
  "posthog-ios",
  "posthog-android",
  "posthog-flutter",
  "web",
]);

/** Lowercased OS names (`os_name` values) that map to a `platform` value. */
const OS_PLATFORMS: Readonly<Record<string, Platform>> = {
  ios: "ios",
  ipados: "ios",
  android: "android",
};

/** Country codes Cloudflare uses for Tor (T1) and unknown (XX). Stored as NULL. */
const NON_COUNTRY_CODES = new Set(["T1", "XX"]);

type Row = EventsRow;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  // defineProperty, not assignment: a "__proto__" key must stay a plain key.
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** A string column value from a sanitized property: strings only, "" becomes null. */
function stringValue(value: unknown): string | null {
  return typeof value === "string" ? cleanString(value) : null;
}

// Sets `path` in `target`, creating objects on the way. Returns false when the path is taken
// (or an intermediate value is not an object), so the caller can leave the key in properties.
function claimPath(
  target: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): boolean {
  let node = target;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i] as string;
    if (!Object.hasOwn(node, key)) setOwn(node, key, {});
    const next = node[key];
    if (!isRecord(next)) return false;
    node = next;
  }
  const leaf = path[path.length - 1] as string;
  if (Object.hasOwn(node, leaf)) return false;
  setOwn(node, leaf, value);
  return true;
}

// `{...a, ...b}` when both are objects, otherwise the top-level value when present. Used for
// posthog-python, which sends `$set` / `$set_once` at the event's top level, not in properties.
function mergeTopLevel(fromProperties: unknown, topLevel: unknown): unknown {
  if (topLevel === undefined) return fromProperties;
  if (isRecord(fromProperties) && isRecord(topLevel)) return { ...fromProperties, ...topLevel };
  return topLevel;
}

/** `properties` before sanitizing: the event's properties plus top-level `$set` / `$set_once`. */
function rawProperties(event: Record<string, unknown>): unknown {
  const source = event.properties;
  if (event.$set === undefined && event.$set_once === undefined) return source;
  const base: Record<string, unknown> =
    source === undefined || source === null
      ? {}
      : isRecord(source)
        ? { ...source }
        : { value: source };
  for (const key of ["$set", "$set_once"] as const) {
    const merged = mergeTopLevel(base[key], event[key]);
    if (merged !== undefined) setOwn(base, key, merged);
  }
  return base;
}

type DistinctId = { ok: true; value: string } | { ok: false; reason: PostHogRejectReason };

/**
 * Top-level `distinct_id` first, else `properties.distinct_id`. Both present and different
 * (after lossless string conversion, so 42 and "42" agree) is a conflict.
 */
function resolveDistinctId(event: Record<string, unknown>): DistinctId {
  const top = normalizeId(event.distinct_id);
  const nested = normalizeId(isRecord(event.properties) ? event.properties.distinct_id : undefined);
  if (top.status === "quarantine")
    return { ok: false, reason: `posthog.distinct_id_${top.reason}` };
  if (top.status === "ok") {
    if (nested.status === "absent" || (nested.status === "ok" && nested.value === top.value)) {
      return { ok: true, value: top.value };
    }
    return { ok: false, reason: "posthog.distinct_id_conflict" };
  }
  if (nested.status === "quarantine") {
    return { ok: false, reason: `posthog.distinct_id_${nested.reason}` };
  }
  if (nested.status === "ok") return { ok: true, value: nested.value };
  return { ok: false, reason: "posthog.distinct_id_missing" };
}

function platformOf(isServer: boolean, lib: string | null, osName: string | null): Platform {
  if (isServer) return "server";
  const fromOs = osName === null ? undefined : OS_PLATFORMS[osName];
  if (fromOs !== undefined) return fromOs;
  return normalizePlatform(lib === "web" ? "web" : null);
}

function countryCode(geo: Geo): string | null {
  const code = geo.country?.trim().toUpperCase();
  if (code === undefined || !/^[A-Z]{2}$/.test(code) || NON_COUNTRY_CODES.has(code)) return null;
  return code;
}

function geoContext(geo: Geo): Record<string, string> | null {
  const out: Record<string, string> = {};
  const region = cleanString(geo.region);
  const city = cleanString(geo.city);
  if (region !== null) out.region = region;
  if (city !== null) out.city = city;
  return Object.keys(out).length > 0 ? out : null;
}

// Optional columns that are null are left out of the row: Pipelines stores a missing key as
// NULL, and explicit nulls are billed bytes (see pipeline/validate.ts).
function withoutNulls(row: Record<string, unknown>): Row {
  for (const [key, value] of Object.entries(row)) if (value === null) delete row[key];
  return row as unknown as Row;
}

type EventOutcome =
  | { kind: "row"; row: Row; edge: IdentityEdgesRow | null }
  | { kind: "rejected"; reason: PostHogRejectReason }
  | { kind: "discarded"; reason: string };

async function normalizeEvent(
  event: unknown,
  sentAt: unknown,
  context: NormalizeContext,
): Promise<EventOutcome> {
  if (!isRecord(event)) return { kind: "rejected", reason: "posthog.event_not_object" };

  const rawName = event.event;
  if (rawName === undefined || rawName === null || rawName === "") {
    return { kind: "rejected", reason: "posthog.event_name_missing" };
  }
  if (typeof rawName !== "string")
    return { kind: "rejected", reason: "posthog.event_name_invalid" };
  if (rawName === "$snapshot") return { kind: "discarded", reason: SNAPSHOT_DISCARD_REASON };
  const eventName = cleanString(rawName) as string;

  const distinctId = resolveDistinctId(event);
  if (!distinctId.ok) return { kind: "rejected", reason: distinctId.reason };

  const coerced = coerceJsonObject(rawProperties(event));
  if (coerced.status === "quarantine") {
    return { kind: "rejected", reason: `posthog.properties_${coerced.reason}` };
  }
  // A fresh sanitized copy, so keys can be moved out of it.
  const properties: Record<string, unknown> = coerced.status === "ok" ? coerced.value : {};

  const eventKind = EVENT_KINDS[eventName] ?? "track";

  // Column inputs, read before the context keys are moved out of properties.
  const lib = stringValue(properties.$lib);
  const isServer = lib !== null && SERVER_LIBS.has(lib);
  const isClient = lib !== null && CLIENT_LIBS.has(lib);
  const libVersion = stringValue(properties.$lib_version);
  const osName = normalizeOsName(stringValue(properties.$os_name) ?? stringValue(properties.$os));
  const osVersion = stringValue(properties.$os_version);
  const appVersion = stringValue(properties.$app_version);
  const sessionId = stringValue(properties.$session_id);
  const isIdentified = properties.$is_identified;
  const ignoreSentAt = properties.$ignore_sent_at === true;
  const geoipDisabled = properties.$geoip_disable === true;

  // `$set` → traits (moved). `$set_once` and `$unset` stay in properties.
  let traits: Record<string, unknown> | null = null;
  if (Object.hasOwn(properties, "$set")) {
    const traitsResult = coerceJsonObject(properties.$set);
    delete properties.$set;
    if (traitsResult.status === "quarantine") {
      return { kind: "rejected", reason: `posthog.traits_${traitsResult.reason}` };
    }
    if (traitsResult.status === "ok") traits = traitsResult.value;
  }

  // Allowlisted `$` keys → Segment context paths (moved, not copied).
  const rawContext: Record<string, unknown> = {};
  for (const [key, path] of CONTEXT_KEY_PATHS) {
    if (Object.hasOwn(properties, key) && claimPath(rawContext, path, properties[key])) {
      delete properties[key];
    }
  }
  let viewName: string | null = null;
  if (Object.hasOwn(properties, "$screen_name")) {
    const screenName = properties.$screen_name;
    if (eventKind === "screen") {
      if (typeof screenName === "string") {
        viewName = cleanString(screenName);
        delete properties.$screen_name;
      }
    } else if (claimPath(rawContext, CURRENT_VIEW_NAME_PATH, screenName)) {
      delete properties.$screen_name;
    }
  }

  // Geo for client SDK events only, and never when the event opted out of GeoIP.
  let country: string | null = null;
  if (isClient && !geoipDisabled && context.geo !== null) {
    country = countryCode(context.geo);
    const geo = geoContext(context.geo);
    if (geo !== null) setOwn(rawContext, "geo", geo);
  }

  const contextResult = coerceJsonObject(rawContext);
  if (contextResult.status === "quarantine") {
    return { kind: "rejected", reason: `posthog.context_${contextResult.reason}` };
  }
  const rowContext = contextResult.status === "ok" ? contextResult.value : {};

  // Identity: `$identify` is always `user`; other rows follow `$is_identified`.
  let distinctIdKind: Row["distinct_id_kind"] = "unknown";
  let userId: string | null = null;
  let anonymousId: string | null = null;
  if (eventKind === "identify") {
    distinctIdKind = "user";
    userId = distinctId.value;
    const anon = normalizeId(properties.$anon_distinct_id);
    anonymousId = anon.status === "ok" ? anon.value : null;
  } else if (isIdentified === true) {
    distinctIdKind = "user";
    userId = distinctId.value;
  } else if (isIdentified === false) {
    distinctIdKind = "anonymous";
    anonymousId = distinctId.value;
  }

  const time = resolveTime({
    receivedAt: context.receivedAt,
    originalAt: event.timestamp,
    sentAt,
    ignoreSentAt,
    offsetMs: event.offset,
  });

  const { eventId } = await resolveEventId({
    clientId: event.uuid,
    projectId: context.projectId,
    sourceProtocol: "posthog",
    distinctId: distinctId.value,
    eventKind,
    rawEventName: eventName,
    hashTimestamp: time.hashTimestamp,
    properties,
    traits,
  });

  const row = withoutNulls({
    project_id: context.projectId,
    event_id: eventId,
    ...time.columns,
    event_kind: eventKind,
    event_name: eventName,
    view_name: viewName,
    distinct_id: distinctId.value,
    distinct_id_kind: distinctIdKind,
    user_id: userId,
    anonymous_id: anonymousId,
    session_id: sessionId,
    platform: platformOf(isServer, lib, osName),
    os_name: isServer ? null : osName,
    os_version: isServer ? null : osVersion,
    app_version: isServer ? null : appVersion,
    country_code: country,
    properties,
    traits,
    context: rowContext,
    source_protocol: "posthog",
    sdk_name: lib,
    sdk_version: libVersion,
    normalization_version: NORMALIZATION_VERSION,
  });

  return { kind: "row", row, edge: deriveIdentityEdge(row, { isServerSdk: isServer }) };
}

/** Normalizes the events of one PostHog capture request (brief 6.3, PostHog mapping column). */
export async function normalizePostHog(
  payload: PostHogPayload,
  context: NormalizeContext,
): Promise<NormalizeResult> {
  const events: Row[] = [];
  const identityEdges: IdentityEdgesRow[] = [];
  const rejected: RejectedEvent[] = [];
  const discarded: Record<string, number> = {};
  for (const [index, event] of payload.events.entries()) {
    const outcome = await normalizeEvent(event, payload.sentAt, context);
    if (outcome.kind === "row") {
      events.push(outcome.row);
      if (outcome.edge !== null) identityEdges.push(outcome.edge);
    } else if (outcome.kind === "rejected") {
      rejected.push({ index, reason: outcome.reason });
    } else {
      discarded[outcome.reason] = (discarded[outcome.reason] ?? 0) + 1;
    }
  }
  return { events, identityEdges, rejected, discarded };
}
