import {
  cleanString,
  coerceJsonObject,
  deriveIdentityEdge,
  type EventKind,
  isSharedDistinctId,
  NORMALIZATION_VERSION,
  normalizeId,
  normalizeOsName,
  normalizePlatform,
  type Platform,
  POSTHOG_COOKIELESS_ID,
  resolveEventId,
  resolveTime,
} from "@hapsu/core";
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import {
  compact,
  countryCode,
  DEFAULT_PRIVACY,
  dropKeys,
  geoContext,
  ipAddress,
  pageColumns,
  stripUrlKeys,
  withoutQuery,
} from "../hygiene.ts";
import type {
  NormalizeContext,
  NormalizeResult,
  PrivacySettings,
  RejectedEvent,
} from "../types.ts";
import {
  CONTEXT_KEY_PATHS,
  CURRENT_VIEW_NAME_PATH,
  DIRECT_REFERRER,
  EVENT_CONTEXT_KEY_PATHS,
  GEO_PATH,
  GROUP_ID_PATH,
  GROUP_TYPE_PATH,
  HEATMAP_DATA_KEY,
  HEATMAP_EVENT,
  IP_KEYS,
  IP_PATH,
  PAGE_TITLE_PATH,
  PAGE_URL_KEYS,
  SENDER_INFERRED_PATH,
  USER_AGENT_KEYS,
  WEB_VITALS_EVENT,
  WEB_VITALS_METRIC_KEY,
  WEB_VITALS_PAGE_URL_KEYS,
} from "./context-keys.ts";
import type { PostHogPayload } from "./parse.ts";

/** `discarded` key for session replay events, dropped on receipt (brief 6.2). */
export const SNAPSHOT_DISCARD_REASON = "posthog.snapshot";

/**
 * Per-event quarantine codes. Stable: these strings are log keys.
 * `posthog.distinct_id_<reason>` uses `IdQuarantineReason` from @hapsu/core.
 */
export const POSTHOG_REJECT_REASONS = [
  "posthog.event_not_object",
  "posthog.identity_id_invalid",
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

/**
 * The placeholder `distinct_id` posthog-js sends in `cookieless_mode` (`COOKIELESS_SENTINEL_VALUE`
 * in the SDK), shared by every visitor (#252). A row with it is stored as `shared`; it is never
 * stored as the `anonymous_id` of an `$identify` row and never appears on either side of an
 * identity edge.
 */
export const POSTHOG_COOKIELESS_SENTINEL = POSTHOG_COOKIELESS_ID;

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
 * `$lib` values of PostHog client SDKs. Explicit client SDKs receive Geo unless `$geoip_disable`
 * is true (brief 6.2 common rule 1, decision #19). Unlisted `$lib` values may infer client ONLY
 * via explicit mobile-payload proof (mobile OS + device model/id + not `$geoip_disable`), never
 * via HTTP User-Agent headers.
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

export interface PostHogSenderClass {
  readonly kind: "server" | "client" | "unknown";
  /** True when `kind === "client"` was inferred via the mobile-payload fallback. */
  readonly inferred: boolean;
}

export interface PostHogSenderSignals {
  /** Raw or normalized OS name from `$os_name` or `$os`, if any. */
  readonly osName?: string | null;
  /** True when `$device_model`, `$model`, or `$device_id` is a non-empty string. */
  readonly hasDeviceIdentity?: boolean;
  /** True when `$geoip_disable === true`. */
  readonly geoipDisabled?: boolean;
}

/**
 * Classifies a PostHog event's sender from `$lib` and explicit payload signals (never User-Agent).
 *
 * - `SERVER_LIBS` is a strict allowlist: never inferred and never overridden to client.
 * - `CLIENT_LIBS` are explicit client SDKs (`inferred = false`).
 * - Any unlisted or missing `$lib` infers client (`inferred = true`) ONLY when the payload proves
 *   a mobile device (iOS/iPadOS/Android OS + non-empty string `$device_model`, `$model`, or
 *   `$device_id`) and `$geoip_disable !== true`.
 */
export function classifyPostHogLib(
  lib: string | null,
  signals?: PostHogSenderSignals,
): PostHogSenderClass {
  const name = lib?.trim().toLowerCase() ?? "";
  if (SERVER_LIBS.has(name)) return { kind: "server", inferred: false };
  if (CLIENT_LIBS.has(name)) return { kind: "client", inferred: false };
  const os = normalizeOsName(signals?.osName);
  const isMobileOs = os !== null && Object.hasOwn(OS_PLATFORMS, os);
  if (isMobileOs && signals?.hasDeviceIdentity === true && signals?.geoipDisabled !== true) {
    return { kind: "client", inferred: true };
  }
  return { kind: "unknown", inferred: false };
}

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

/** True when `value` is a string with at least one non-whitespace character after cleaning. */
function hasNonEmptyString(value: unknown): boolean {
  const valueStr = stringValue(value);
  return valueStr !== null && valueStr.trim().length > 0;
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

/**
 * `properties` before sanitizing: the event's properties plus legacy top-level `$set` / `$set_once`
 * and Capture v1 top-level `window_id` (preserved as `properties.$window_id` when absent so it
 * passes JSON size/depth caps and matches legacy parity).
 */
function rawProperties(event: Record<string, unknown>, isCaptureV1: boolean): unknown {
  const source = event.properties;
  const topWindowId = isCaptureV1 ? stringValue(event.window_id) : null;
  const needsWindowId =
    topWindowId !== null &&
    (!isRecord(source) || !Object.hasOwn(source, "$window_id") || source.$window_id === undefined);
  if (event.$set === undefined && event.$set_once === undefined && !needsWindowId) return source;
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
  if (needsWindowId) setOwn(base, "$window_id", topWindowId);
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
  // The browser library is 'web' on every OS, as Segment's is; the OS stays in os_name.
  if (lib?.trim().toLowerCase() === "web") return "web";
  const fromOs =
    osName === null
      ? undefined
      : Object.hasOwn(OS_PLATFORMS, osName)
        ? OS_PLATFORMS[osName]
        : undefined;
  if (fromOs !== undefined) return fromOs;
  return normalizePlatform(null);
}

/**
 * Applies the deployment's privacy settings to the three JSON columns of one row, in place.
 * It names every posthog-js field it covers (context-keys.ts) and looks nowhere else.
 */
function applyPrivacy(
  stored: {
    properties: Record<string, unknown>;
    traits: Record<string, unknown> | null;
    context: Record<string, unknown>;
  },
  privacy: PrivacySettings,
  eventName: string,
): void {
  const { properties, traits, context } = stored;
  const containers = [properties, properties.$set, properties.$set_once, traits];
  // An IP address is stored in context.ip or not at all.
  for (const container of containers) dropKeys(container, IP_KEYS);
  if (!privacy.collectUserAgent) {
    delete context.userAgent;
    for (const container of containers) dropKeys(container, USER_AGENT_KEYS);
  }
  if (!privacy.stripUrlQuery) return;
  stripUrlKeys(context.page, ["url", "referrer", "path"]);
  for (const container of containers) stripUrlKeys(container, PAGE_URL_KEYS);
  if (eventName === WEB_VITALS_EVENT) {
    for (const [key, metric] of Object.entries(properties)) {
      if (WEB_VITALS_METRIC_KEY.test(key)) stripUrlKeys(metric, WEB_VITALS_PAGE_URL_KEYS);
    }
  }
  if (eventName === HEATMAP_EVENT && isRecord(properties[HEATMAP_DATA_KEY])) {
    // Keyed by page URL: the keys are rewritten, and pages that become one share their points.
    // The SDK's value is always an array of points. Anything else is not heatmap data and is
    // left out, so the result does not depend on the order the keys arrived in.
    const byPage: Record<string, unknown[]> = {};
    for (const [url, points] of Object.entries(properties[HEATMAP_DATA_KEY])) {
      if (!Array.isArray(points)) continue;
      const page = withoutQuery(url) as string;
      if (!Object.hasOwn(byPage, page)) setOwn(byPage, page, []);
      const list = byPage[page] as unknown[];
      for (const point of points) list.push(point);
    }
    properties[HEATMAP_DATA_KEY] = byPage;
  }
}

export type EventOutcome =
  | { kind: "row"; row: Row; edge: IdentityEdgesRow | null }
  | { kind: "rejected"; reason: PostHogRejectReason }
  | { kind: "discarded"; reason: string };

export interface NormalizePostHogEventOptions {
  /** True on PostHog Capture v1 routes (`/i/v1/analytics/events`, `/i/v1/ai/events`). */
  readonly captureV1?: boolean;
}

export async function normalizePostHogEvent(
  event: unknown,
  sentAt: unknown,
  context: NormalizeContext,
  options?: NormalizePostHogEventOptions,
): Promise<EventOutcome> {
  if (!isRecord(event)) return { kind: "rejected", reason: "posthog.event_not_object" };
  const isCaptureV1 = options?.captureV1 === true;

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

  const eventKind = Object.hasOwn(EVENT_KINDS, eventName)
    ? (EVENT_KINDS[eventName] as EventKind)
    : "track";
  // Identity must be lossless before general JSON hygiene replaces invalid characters.
  const raw = isRecord(event.properties) ? event.properties : {};
  const anon = normalizeId(raw.$anon_distinct_id);
  const alias = normalizeId(raw.alias);
  if (
    (eventKind === "identify" && anon.status === "quarantine") ||
    (eventKind === "alias" && alias.status === "quarantine")
  ) {
    return { kind: "rejected", reason: "posthog.identity_id_invalid" };
  }

  const coerced = coerceJsonObject(rawProperties(event, isCaptureV1));
  if (coerced.status === "quarantine") {
    return { kind: "rejected", reason: `posthog.properties_${coerced.reason}` };
  }
  // A fresh sanitized copy, so keys can be moved out of it.
  const properties: Record<string, unknown> = coerced.status === "ok" ? coerced.value : {};
  const privacy = context.privacy ?? DEFAULT_PRIVACY;
  // An IP address never stays in properties; whether it is stored at all is decided below.
  const payloadIp = ipAddress(properties.$ip);
  delete properties.$ip;

  // Column inputs, read before the context keys are moved out of properties.
  const lib = stringValue(properties.$lib);
  const libVersion = stringValue(properties.$lib_version);
  const osName = normalizeOsName(stringValue(properties.$os_name) ?? stringValue(properties.$os));
  const osVersion = stringValue(properties.$os_version);
  const appVersion = stringValue(properties.$app_version);
  const sessionId =
    (isCaptureV1 ? stringValue(event.session_id) : null) ?? stringValue(properties.$session_id);
  const isIdentified = properties.$is_identified;
  const eventOptions = isCaptureV1 && isRecord(event.options) ? event.options : null;
  const ignoreSentAt =
    properties.$ignore_sent_at === true || eventOptions?.disable_skew_correction === true;
  const geoipDisabled = properties.$geoip_disable === true;
  const hasDeviceIdentity =
    hasNonEmptyString(properties.$device_model) ||
    hasNonEmptyString(properties.$model) ||
    hasNonEmptyString(properties.$device_id);
  const sender = classifyPostHogLib(lib, { osName, hasDeviceIdentity, geoipDisabled });
  const isServer = sender.kind === "server";
  const isClient = sender.kind === "client";

  // traits (moved): the group's attributes (`$group_set`) on a group event, the user's (`$set`)
  // on every other. `$set_once` and `$unset` stay in properties, and so does a group event's
  // own `$set`, so one row never mixes user and group attributes.
  const traitsKey = eventKind === "group" ? "$group_set" : "$set";
  let traits: Record<string, unknown> | null = null;
  if (Object.hasOwn(properties, traitsKey)) {
    const traitsResult = coerceJsonObject(properties[traitsKey]);
    delete properties[traitsKey];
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

  // What the event is about, moved to context below. It stays part of the `h1:` event ID
  // through `about`: two page views at one instant that differ only by URL are two events.
  const about: Record<string, unknown> = {};

  const page = pageColumns({
    url: properties.$current_url,
    host: properties.$host,
    path: properties.$pathname,
    referrer: properties.$referrer,
    referrerHost: properties.$referring_domain,
  });
  for (const [key, path] of EVENT_CONTEXT_KEY_PATHS) {
    if (!Object.hasOwn(properties, key)) continue;
    const value = properties[key];
    if (key === "$referrer" && value === DIRECT_REFERRER) continue;
    if (key === "$groups" && !isRecord(value)) continue;
    if (claimPath(rawContext, path, value)) {
      about[key] = value;
      delete properties[key];
    }
  }
  // posthog-js sends the document title as plain `title`, on page views only. On any other
  // event a `title` property is the app's own.
  if (eventKind === "page" && typeof properties.title === "string") {
    if (claimPath(rawContext, PAGE_TITLE_PATH, properties.title)) {
      about.title = properties.title;
      delete properties.title;
    }
  }
  // `$groupidentify` names the group it describes: its key lands where Segment's groupId does.
  let syntheticGroupActor = false;
  if (eventKind === "group") {
    const rawGroupType = raw.$group_type;
    const rawGroupKey = raw.$group_key;
    if (
      typeof rawGroupType === "string" &&
      rawGroupType.trim() !== "" &&
      typeof rawGroupKey === "string" &&
      rawGroupKey.trim() !== "" &&
      distinctId.value === `$${rawGroupType}_${rawGroupKey}`
    ) {
      syntheticGroupActor = true;
    }
    const groupKey = normalizeId(properties.$group_key);
    if (groupKey.status === "ok" && claimPath(rawContext, GROUP_ID_PATH, groupKey.value)) {
      about.$group_key = groupKey.value;
      delete properties.$group_key;
    }
    const groupType = stringValue(properties.$group_type);
    if (groupType !== null && claimPath(rawContext, GROUP_TYPE_PATH, groupType)) {
      about.$group_type = groupType;
      delete properties.$group_type;
    }
  }

  // IP, only when the deployment collects it: the one the payload states (a server forwarding
  // its user's address), else the request's own for client SDK events. A server SDK's
  // request address is its data center's, so it is never used.
  if (privacy.collectIp) {
    const ip = payloadIp ?? (isClient ? ipAddress(context.clientIp) : null);
    if (ip !== null) claimPath(rawContext, IP_PATH, ip);
  }

  // Geo for client SDK events only, and never when the event opted out of GeoIP.
  let country: string | null = null;
  if (isClient && !geoipDisabled && context.geo !== null) {
    country = countryCode(context.geo.country);
    const geo = geoContext(context.geo);
    if (geo !== null) claimPath(rawContext, GEO_PATH, geo);
  }
  if (sender.inferred) {
    claimPath(rawContext, SENDER_INFERRED_PATH, true);
  }

  const contextResult = coerceJsonObject(rawContext);
  if (contextResult.status === "quarantine") {
    return { kind: "rejected", reason: `posthog.context_${contextResult.reason}` };
  }
  const rowContext = contextResult.status === "ok" ? contextResult.value : {};

  // Identity: a shared ID (the cookieless sentinel, or any other of SHARED_DISTINCT_IDS) is
  // `shared` whatever the event (#252); `$identify` is
  // otherwise always `user`; synthetic `$groupidentify` actors (`$<type>_<key>`) are `group` (not
  // a person, even if `$is_identified` is present); other rows follow `$is_identified`.
  const shared = isSharedDistinctId(distinctId.value);
  let distinctIdKind: Row["distinct_id_kind"] = "unknown";
  let userId: string | null = null;
  let anonymousId: string | null = null;
  if (shared) {
    distinctIdKind = "shared";
  } else if (eventKind === "identify") {
    distinctIdKind = "user";
    userId = distinctId.value;
    anonymousId = anon.status === "ok" && !isSharedDistinctId(anon.value) ? anon.value : null;
  } else if (syntheticGroupActor) {
    distinctIdKind = "group";
  } else if (isIdentified === true) {
    distinctIdKind = "user";
    userId = distinctId.value;
  } else if (isIdentified === false) {
    distinctIdKind = "anonymous";
    anonymousId = distinctId.value;
  }

  const time = resolveTime({
    receivedAt: context.receivedAt,
    receivedAtMicros: context.receivedAtMicros,
    originalAt: event.timestamp,
    sentAt,
    ignoreSentAt,
    offsetMs: isCaptureV1 ? undefined : event.offset,
  });

  const { eventId } = await resolveEventId({
    clientId: event.uuid,
    projectId: context.projectId,
    sourceProtocol: "posthog",
    distinctId: distinctId.value,
    eventKind,
    rawEventName: eventKind === "screen" ? viewName : eventName,
    hashTimestamp: time.hashTimestamp,
    properties,
    traits,
    about,
  });

  // Last, and only on what is stored: the event ID above is computed from the event as sent,
  // so no privacy setting can change one.
  applyPrivacy({ properties, traits, context: rowContext }, privacy, eventName);

  const row = compact<Row>({
    project_id: context.projectId,
    event_id: eventId,
    ...time.columns,
    event_kind: eventKind,
    event_name: eventName,
    view_name: viewName,
    ...page,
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

  const edge = shared ? null : deriveIdentityEdge(row, { isServerSdk: isServer });
  const sentinelEdge =
    edge !== null && (isSharedDistinctId(edge.from_id) || isSharedDistinctId(edge.to_id));
  return { kind: "row", row, edge: sentinelEdge ? null : edge };
}

/** Normalizes the events of one PostHog capture request (brief 6.3, PostHog mapping column). */
export async function normalizePostHog(
  payload: PostHogPayload,
  context: NormalizeContext,
): Promise<NormalizeResult> {
  const events: Row[] = [];
  const identityEdges: IdentityEdgesRow[] = [];
  const identityEdgeEventIndices: number[] = [];
  const rejected: RejectedEvent[] = [];
  const discarded: Record<string, number> = {};
  const eventOptions: NormalizePostHogEventOptions | undefined = payload.captureV1
    ? { captureV1: true }
    : undefined;
  for (const [index, event] of payload.events.entries()) {
    const outcome = await normalizePostHogEvent(event, payload.sentAt, context, eventOptions);
    if (outcome.kind === "row") {
      context.onRow?.(outcome.row, outcome.edge, events.length, identityEdges.length);
      events.push(outcome.row);
      if (outcome.edge !== null) {
        identityEdges.push(outcome.edge);
        identityEdgeEventIndices.push(events.length - 1);
      }
    } else if (outcome.kind === "rejected") {
      rejected.push({ index, reason: outcome.reason });
    } else {
      discarded[outcome.reason] = (discarded[outcome.reason] ?? 0) + 1;
    }
  }
  return { events, identityEdges, identityEdgeEventIndices, rejected, discarded };
}
