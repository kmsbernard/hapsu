import {
  cleanString,
  codePointLength,
  coerceJsonObject,
  deriveIdentityEdge,
  type EventKind,
  formatTimestamp,
  ID_MAX_LENGTH,
  isMeaninglessId,
  isSharedDistinctId,
  MAX_TIMESTAMP_US,
  MIN_TIMESTAMP_US,
  MIXPANEL_EXEMPT_ID,
  NORMALIZATION_VERSION,
  normalizeId,
  normalizeOsName,
  resolveEventId,
  resolveTime,
  type TimeResult,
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
} from "../hygiene.ts";
import type {
  NormalizeContext,
  NormalizeResult,
  PrivacySettings,
  RejectedEvent,
} from "../types.ts";
import {
  CONTEXT_KEY_PATHS,
  DEVICE_ID_PATH,
  DIRECT_REFERRER,
  EVENT_CONTEXT_KEY_PATHS,
  GEO_PATH,
  GROUP_ID_PATH,
  GROUP_TYPE_PATH,
  IP_KEYS,
  IP_PATH,
  PAGE_SEARCH_KEYS,
  PAGE_TITLE_PATH,
  PAGE_URL_KEYS,
} from "./context-keys.ts";
import { classifyMixpanelLib, platformFromOsName } from "./libraries.ts";
import type { MixpanelPayload, MixpanelRecordItem } from "./parse.ts";

const MIXPANEL_DEVICE_PREFIX = "$device:";
const MIN_TIMESTAMP_SEC = MIN_TIMESTAMP_US / 1_000_000;
const MAX_TIMESTAMP_SEC = MAX_TIMESTAMP_US / 1_000_000;
const MIN_TIMESTAMP_MS = MIN_TIMESTAMP_US / 1_000;
const MAX_TIMESTAMP_MS = MAX_TIMESTAMP_US / 1_000;

/** Stable per-record quarantine reasons for Mixpanel routes. */
export const MIXPANEL_REJECT_REASONS = {
  recordNotObject: "mixpanel.record_not_object",
  tokenMissing: "mixpanel.token_missing",
  tokenMismatch: "mixpanel.token_mismatch",
  eventNameMissing: "mixpanel.event_name_missing",
  eventNameInvalid: "mixpanel.event_name_invalid",
  missingDistinctId: "mixpanel.missing_distinct_id",
  missingGroupKey: "mixpanel.missing_group_key",
  missingGroupId: "mixpanel.missing_group_id",
  groupDistinctIdTooLong: "mixpanel.group_distinct_id_too_long",
} as const;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function setOwn(target: Json, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" ? cleanString(value) : null;
}

function claimPath(target: Json, path: readonly string[], value: unknown): boolean {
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

/**
 * Epoch microseconds of a numeric Mixpanel time, truncated (not rounded): Unix seconds or Unix
 * milliseconds in `[2000, 2200)`. Null for any other number.
 */
export function mixpanelEpochMicros(rawTime: number): number | null {
  const [intPart = "0", fracPart = ""] = String(rawTime).split(".");
  let epochMicros: number;
  if (rawTime >= MIN_TIMESTAMP_SEC && rawTime < MAX_TIMESTAMP_SEC) {
    epochMicros = Number(intPart) * 1_000_000 + Number(fracPart.padEnd(6, "0").slice(0, 6));
  } else if (rawTime >= MIN_TIMESTAMP_MS && rawTime < MAX_TIMESTAMP_MS) {
    epochMicros = Number(intPart) * 1_000 + Number(fracPart.padEnd(3, "0").slice(0, 3));
  } else {
    return null;
  }
  return epochMicros >= MIN_TIMESTAMP_US && epochMicros < MAX_TIMESTAMP_US ? epochMicros : null;
}

/**
 * Resolves a Mixpanel timestamp (`properties.time` on `/track` or `$time` on `/engage`/`/groups`)
 * per brief §6.3:
 *
 * - Number in Unix seconds `[2000, 2200)` → truncated (not rounded) to microseconds; `hashTimestamp`
 *   is `String(n)`.
 * - Number in Unix milliseconds `[2000, 2200)` → truncated (not rounded) to microseconds;
 *   `hashTimestamp` is `String(n)`.
 * - String → parsed as ISO 8601 by `@hapsu/core` `resolveTime`; `hashTimestamp` is the string.
 * - Absent (`undefined`, `null`, `""`) → `time_basis = "received"`, `original_at = NULL`,
 *   `hashTimestamp = null` (produces `r1:` when no `$insert_id`).
 * - Anything else (including out-of-range numbers) → `time_basis = "invalid"`, `original_at = NULL`,
 *   `hashTimestamp = null`.
 * - `sent_at` is always NULL (Mixpanel has no send time).
 */
export function resolveMixpanelTime(
  rawTime: unknown,
  receivedAt: Date,
  receivedAtMicros?: number,
): TimeResult {
  if (typeof rawTime === "number") {
    if (!Number.isFinite(rawTime)) {
      return resolveTime({
        receivedAt,
        receivedAtMicros,
        originalAt: rawTime,
        sentAt: undefined,
      });
    }
    const epochMicros = mixpanelEpochMicros(rawTime);
    if (epochMicros !== null) {
      const resolved = resolveTime({
        receivedAt,
        receivedAtMicros,
        originalAt: formatTimestamp(epochMicros),
        sentAt: undefined,
      });
      return { columns: resolved.columns, hashTimestamp: String(rawTime) };
    }
    return resolveTime({
      receivedAt,
      receivedAtMicros,
      originalAt: rawTime,
      sentAt: undefined,
    });
  }

  return resolveTime({
    receivedAt,
    receivedAtMicros,
    originalAt: rawTime,
    sentAt: undefined,
  });
}

function resolveDevicePrefixedId(
  rawDeviceId: ReturnType<typeof normalizeId>,
): { ok: true; value: string | null } | { ok: false; reason: string } {
  if (rawDeviceId.status === "quarantine") {
    return { ok: false, reason: `mixpanel.invalid_device_id.${rawDeviceId.reason}` };
  }
  if (rawDeviceId.status === "absent" || isMeaninglessId(rawDeviceId.value)) {
    return { ok: true, value: null };
  }
  const prefixed = `${MIXPANEL_DEVICE_PREFIX}${rawDeviceId.value}`;
  if (codePointLength(prefixed) > ID_MAX_LENGTH) {
    return { ok: false, reason: "mixpanel.invalid_device_id.too_long" };
  }
  return { ok: true, value: prefixed };
}

/**
 * Applies deployment privacy settings to the stored JSON columns of one Mixpanel row, in place,
 * AFTER `event_id` has been computed (brief §6.3, §6.7).
 */
function applyPrivacy(
  stored: { properties: Json; traits: Json | null; context: Json },
  privacy: PrivacySettings,
): void {
  const { properties, traits, context } = stored;
  const containers = [properties, properties.$set, properties.$set_once, traits];
  for (const container of containers) dropKeys(container, IP_KEYS);
  if (!privacy.stripUrlQuery) return;
  stripUrlKeys(context.page, ["url", "referrer"]);
  dropKeys(context.page, ["search"]);
  for (const container of containers) {
    stripUrlKeys(container, PAGE_URL_KEYS);
    dropKeys(container, PAGE_SEARCH_KEYS);
  }
}

export type MixpanelEventOutcome =
  | { readonly ok: true; readonly row: EventsRow; readonly edge: IdentityEdgesRow | null }
  | { readonly ok: false; readonly reason: string };

function reject(reason: string): MixpanelEventOutcome {
  return { ok: false, reason };
}

/** The row's `event_kind` and `event_name` for a cleaned `/track` event name. */
export function trackEventKindAndName(rawName: string): { kind: EventKind; eventName: string } {
  switch (rawName) {
    case "$identify":
      return { kind: "identify", eventName: "$identify" };
    case "$create_alias":
      return { kind: "alias", eventName: "$create_alias" };
    case "$mp_web_page_view":
      return { kind: "page", eventName: "$pageview" };
    case "$mp_page_view":
      return { kind: "screen", eventName: "$screen" };
    default:
      return { kind: "track", eventName: cleanString(rawName) as string };
  }
}

/** Options of `normalizeMixpanelTrackRecord` that only history import sets. */
export interface MixpanelTrackOptions {
  /**
   * Hash a filled-in `$mp_exempt` event without `$insert_id` into an `h1:` ID instead of the live
   * random `r1:` (#252). History import must give the same rows on every run, so it sets this.
   */
  readonly deterministicExemptId?: boolean;
}

/** Normalizes one Mixpanel `/track` record (brief §6.3 "Mixpanel Mapping Table"). */
export async function normalizeMixpanelTrackRecord(
  item: MixpanelRecordItem,
  disableRequestGeo: boolean,
  context: NormalizeContext,
  options: MixpanelTrackOptions = {},
): Promise<MixpanelEventOutcome> {
  if (!isRecord(item.record)) return reject(MIXPANEL_REJECT_REASONS.recordNotObject);
  if (item.tokenStatus === "missing") return reject(MIXPANEL_REJECT_REASONS.tokenMissing);
  if (item.tokenStatus === "mismatch") return reject(MIXPANEL_REJECT_REASONS.tokenMismatch);

  const record = item.record;
  const rawEvent = record.event;
  if (rawEvent === undefined || rawEvent === null || rawEvent === "") {
    return reject(MIXPANEL_REJECT_REASONS.eventNameMissing);
  }
  if (typeof rawEvent !== "string") {
    return reject(MIXPANEL_REJECT_REASONS.eventNameInvalid);
  }
  const cleanedRawEvent = cleanString(rawEvent);
  if (cleanedRawEvent === null || cleanedRawEvent.trim() === "") {
    return reject(MIXPANEL_REJECT_REASONS.eventNameMissing);
  }
  const { kind: eventKind, eventName } = trackEventKindAndName(cleanedRawEvent);

  const rawProps: Json = isRecord(record.properties) ? record.properties : {};

  // Identity IDs: lossless check BEFORE general JSON hygiene replaces invalid chars.
  const rawDistinctId = normalizeId(rawProps.distinct_id);
  if (rawDistinctId.status === "quarantine") {
    return reject(`mixpanel.invalid_distinct_id.${rawDistinctId.reason}`);
  }
  const rawUserId = normalizeId(rawProps.$user_id);
  if (rawUserId.status === "quarantine") {
    return reject(`mixpanel.invalid_user_id.${rawUserId.reason}`);
  }
  const rawDeviceId = normalizeId(rawProps.$device_id);
  const devicePrefixed = resolveDevicePrefixedId(rawDeviceId);
  if (!devicePrefixed.ok) return reject(devicePrefixed.reason);

  let rawIdentifiedId: ReturnType<typeof normalizeId> = { status: "absent" };
  let rawAnonDistinctId: ReturnType<typeof normalizeId> = { status: "absent" };
  let rawAnonId: ReturnType<typeof normalizeId> = { status: "absent" };
  if (eventKind === "identify") {
    rawIdentifiedId = normalizeId(rawProps.$identified_id);
    if (rawIdentifiedId.status === "quarantine") {
      return reject(`mixpanel.invalid_identified_id.${rawIdentifiedId.reason}`);
    }
    rawAnonDistinctId = normalizeId(rawProps.$anon_distinct_id);
    if (rawAnonDistinctId.status === "quarantine") {
      return reject(`mixpanel.invalid_anon_id.${rawAnonDistinctId.reason}`);
    }
    rawAnonId = normalizeId(rawProps.$anon_id);
    if (rawAnonId.status === "quarantine") {
      return reject(`mixpanel.invalid_anon_id.${rawAnonId.reason}`);
    }
  }
  if (eventKind === "alias") {
    const rawAlias = normalizeId(rawProps.alias);
    if (rawAlias.status === "quarantine") {
      return reject(`mixpanel.invalid_alias.${rawAlias.reason}`);
    }
  }

  const sentDistinctId =
    rawDistinctId.status === "ok"
      ? rawDistinctId.value
      : rawUserId.status === "ok"
        ? rawUserId.value
        : eventKind === "identify" && rawIdentifiedId.status === "ok"
          ? rawIdentifiedId.value
          : devicePrefixed.value;
  // Exempt events (#252): mixpanel-browser `consent_mode: 'exempt'` sends `$mp_exempt: true`
  // events with no ID field at all. Only that shape is stored under the shared constant
  // `$mp_exempt`. Each raw ID field is checked on its own, before any fallback or placeholder
  // rule: a field is absent when the key is missing, null or "" (`normalizeId` "absent"). An event
  // with `$mp_exempt: true` and any ID present (even a placeholder such as `$device_id: "guest"`,
  // or `$identified_id` on a non-identify event) follows the normal rules for that ID. An identify
  // or alias always names an ID, so those stay rejected.
  const exemptFill =
    sentDistinctId === null &&
    rawProps.$mp_exempt === true &&
    eventKind !== "identify" &&
    eventKind !== "alias" &&
    [rawProps.distinct_id, rawProps.$user_id, rawProps.$device_id, rawProps.$identified_id].every(
      (v) => normalizeId(v).status === "absent",
    );
  if (sentDistinctId === null && !exemptFill) {
    return reject(MIXPANEL_REJECT_REASONS.missingDistinctId);
  }
  const distinctId = sentDistinctId ?? MIXPANEL_EXEMPT_ID;
  // A shared ID (also one a client sent) is many visitors, never one person: the row is
  // `shared`, and a shared ID is never a user_id or anonymous_id (so it links no one).
  const sharedId = isSharedDistinctId(distinctId);

  // Coerce properties (non-object properties wrapped as `{ value: ... }`, matching common rule 1).
  const propsResult = coerceJsonObject(record.properties);
  if (propsResult.status === "quarantine") {
    return reject(`mixpanel.properties_${propsResult.reason}`);
  }
  const properties: Json = propsResult.status === "ok" ? propsResult.value : {};
  const privacy = context.privacy ?? DEFAULT_PRIVACY;

  // Read time & client ID before dropping `time` from properties.
  const rawTime = properties.time;
  const rawInsertId = properties.$insert_id;

  // Read payload IP and drop it from properties unconditionally.
  const payloadIp = ipAddress(properties.ip);
  delete properties.ip;
  delete properties.time;
  delete properties.distinct_id;
  delete properties.$user_id;

  // Sender & device column inputs (read before moving keys to context).
  const lib = stringValue(properties.mp_lib);
  const libVersion = stringValue(properties.$lib_version);
  const osName = normalizeOsName(stringValue(properties.$os));
  const rawOsVersion = properties.$os_version;
  const osVersion =
    typeof rawOsVersion === "number" && Number.isFinite(rawOsVersion)
      ? String(rawOsVersion)
      : stringValue(rawOsVersion);
  const appVersion = stringValue(properties.$app_version_string);

  const sender = classifyMixpanelLib(lib);
  const isServer = sender.kind === "server";
  const isClient = sender.kind === "client";
  const platform = sender.platform ?? platformFromOsName(osName);

  // Move allowlisted context keys out of properties.
  const rawContext: Json = {};
  for (const [key, path] of CONTEXT_KEY_PATHS) {
    if (!Object.hasOwn(properties, key)) continue;
    let value = properties[key];
    if (key === "$os_version" && typeof value === "number" && Number.isFinite(value)) {
      value = String(value);
    } else if (key === "$device_id" && rawDeviceId.status === "ok") {
      value = rawDeviceId.value;
    }
    if (value === null || value === undefined || value === "") {
      delete properties[key];
      continue;
    }
    if (claimPath(rawContext, path, value)) {
      delete properties[key];
    }
  }

  // Page columns, page/campaign context keys, view_name, and `h1:` hash input `about`.
  const about: Json = {};
  const page = pageColumns({
    url: properties.$current_url,
    path: properties.current_url_path,
    referrer: properties.$referrer,
    referrerHost: properties.$referring_domain,
  });

  for (const [key, path] of EVENT_CONTEXT_KEY_PATHS) {
    if (!Object.hasOwn(properties, key)) continue;
    const value = properties[key];
    if (value === null || value === undefined || value === "") {
      delete properties[key];
      continue;
    }
    if (key === "$referrer" && value === DIRECT_REFERRER) continue;
    if (claimPath(rawContext, path, value)) {
      about[key] = value;
      delete properties[key];
    }
  }

  let viewName: string | null = null;
  if (Object.hasOwn(properties, "current_page_title")) {
    const titleVal = properties.current_page_title;
    if (eventKind === "screen") {
      viewName = stringValue(titleVal);
      if (titleVal !== null && titleVal !== undefined && titleVal !== "") {
        about.current_page_title = titleVal;
      }
    } else if (eventKind === "page") {
      if (titleVal !== null && titleVal !== undefined && titleVal !== "") {
        if (claimPath(rawContext, PAGE_TITLE_PATH, titleVal)) {
          about.current_page_title = titleVal;
          delete properties.current_page_title;
        }
      } else {
        delete properties.current_page_title;
      }
    } else if (titleVal !== null && titleVal !== undefined && titleVal !== "") {
      about.current_page_title = titleVal;
    }
  }

  if (rawDeviceId.status === "ok") about.$device_id = rawDeviceId.value;
  if (rawUserId.status === "ok") about.$user_id = rawUserId.value;

  // IP (only when PRIVACY_COLLECT_IP is on; request-address fallback off when ip=0 or non-client).
  if (privacy.collectIp) {
    const ip = payloadIp ?? (isClient && !disableRequestGeo ? ipAddress(context.clientIp) : null);
    if (ip !== null) claimPath(rawContext, IP_PATH, ip);
  }

  // Geo (client senders only, and never when ip=0).
  let country: string | null = null;
  if (isClient && !disableRequestGeo && context.geo !== null) {
    country = countryCode(context.geo.country);
    const geo = geoContext(context.geo);
    if (geo !== null) claimPath(rawContext, GEO_PATH, geo);
  }

  const contextResult = coerceJsonObject(rawContext);
  if (contextResult.status === "quarantine") {
    return reject(`mixpanel.context_${contextResult.reason}`);
  }
  const rowContext: Json = contextResult.status === "ok" ? contextResult.value : {};

  // distinct_id_kind, user_id, anonymous_id (brief §6.3).
  const isDeviceDistinct = distinctId.startsWith(MIXPANEL_DEVICE_PREFIX);
  let distinctIdKind: EventsRow["distinct_id_kind"];
  if (sharedId) {
    distinctIdKind = "shared";
  } else if (isDeviceDistinct) {
    distinctIdKind = "anonymous";
  } else if (
    eventKind === "identify" ||
    (rawUserId.status === "ok" && distinctId === rawUserId.value)
  ) {
    distinctIdKind = "user";
  } else {
    distinctIdKind = "unknown";
  }

  const sentUserId =
    eventKind === "identify"
      ? isDeviceDistinct
        ? null
        : distinctId
      : rawUserId.status === "ok"
        ? rawUserId.value
        : null;
  const userId = sharedId || isSharedDistinctId(sentUserId) ? null : sentUserId;

  let anonymousId: string | null;
  if (eventKind === "identify") {
    const chosenAnon =
      rawAnonDistinctId.status === "ok"
        ? rawAnonDistinctId.value
        : rawAnonId.status === "ok"
          ? rawAnonId.value
          : null;
    if (chosenAnon === null) {
      anonymousId = null;
    } else if (chosenAnon.startsWith(MIXPANEL_DEVICE_PREFIX)) {
      anonymousId = isMeaninglessId(chosenAnon.slice(MIXPANEL_DEVICE_PREFIX.length))
        ? null
        : chosenAnon;
    } else {
      anonymousId = isServer ? chosenAnon : null;
    }
  } else {
    anonymousId = devicePrefixed.value;
  }
  if (sharedId || isSharedDistinctId(anonymousId)) anonymousId = null;

  const time = resolveMixpanelTime(rawTime, context.receivedAt, context.receivedAtMicros);
  const { eventId } = await resolveEventId({
    clientId: rawInsertId,
    projectId: context.projectId,
    sourceProtocol: "mixpanel",
    distinctId,
    eventKind,
    rawEventName: rawEvent,
    // A filled-in exempt event has no ID and an hour-rounded time, so two different live events
    // would hash alike: without `$insert_id` it gets a random `r1:` ID instead of `h1:`. History
    // import keeps `h1:` (`deterministicExemptId`) so a re-import gives the same rows.
    hashTimestamp: exemptFill && !options.deterministicExemptId ? null : time.hashTimestamp,
    properties,
    traits: null,
    about,
  });

  // Apply privacy AFTER event_id so privacy settings never change event_id.
  applyPrivacy({ properties, traits: null, context: rowContext }, privacy);

  const row = compact<EventsRow>({
    project_id: context.projectId,
    event_id: eventId,
    ...time.columns,
    event_kind: eventKind,
    event_name: eventName,
    view_name: viewName,
    ...page,
    distinct_id: distinctId,
    distinct_id_kind: distinctIdKind,
    user_id: userId,
    anonymous_id: anonymousId,
    session_id: null,
    platform,
    os_name: isServer ? null : osName,
    os_version: isServer ? null : osVersion,
    app_version: isServer ? null : appVersion,
    country_code: country,
    properties,
    traits: null,
    context: rowContext,
    source_protocol: "mixpanel",
    sdk_name: lib,
    sdk_version: libVersion,
    normalization_version: NORMALIZATION_VERSION,
  });

  return { ok: true, row, edge: deriveIdentityEdge(row, { isServerSdk: isServer }) };
}

/**
 * Normalizes one Mixpanel `/engage` profile-update record (brief §6.3). A profile import passes
 * `hashTimestamp`, because its `$time` moves with the snapshot day and must not change `event_id`.
 */
export async function normalizeMixpanelEngageRecord(
  item: MixpanelRecordItem,
  context: NormalizeContext,
  options: { readonly hashTimestamp?: string } = {},
): Promise<MixpanelEventOutcome> {
  if (!isRecord(item.record)) return reject(MIXPANEL_REJECT_REASONS.recordNotObject);
  if (item.tokenStatus === "missing") return reject(MIXPANEL_REJECT_REASONS.tokenMissing);
  if (item.tokenStatus === "mismatch") return reject(MIXPANEL_REJECT_REASONS.tokenMismatch);

  const record = item.record;

  const rawDistinctId = normalizeId(record.$distinct_id);
  if (rawDistinctId.status === "quarantine") {
    return reject(`mixpanel.invalid_distinct_id.${rawDistinctId.reason}`);
  }
  const rawUserId = normalizeId(record.$user_id);
  if (rawUserId.status === "quarantine") {
    return reject(`mixpanel.invalid_user_id.${rawUserId.reason}`);
  }
  const rawDeviceId = normalizeId(record.$device_id);
  const devicePrefixed = resolveDevicePrefixedId(rawDeviceId);
  if (!devicePrefixed.ok) return reject(devicePrefixed.reason);

  const distinctId =
    rawDistinctId.status === "ok"
      ? rawDistinctId.value
      : rawUserId.status === "ok"
        ? rawUserId.value
        : devicePrefixed.value;
  if (distinctId === null) {
    return reject(MIXPANEL_REJECT_REASONS.missingDistinctId);
  }

  // A shared ID (#252) is many visitors: `shared`, and never a user_id.
  const sharedId = isSharedDistinctId(distinctId);
  const distinctIdKind: EventsRow["distinct_id_kind"] = sharedId
    ? "shared"
    : distinctId.startsWith(MIXPANEL_DEVICE_PREFIX)
      ? "anonymous"
      : rawUserId.status === "ok" && distinctId === rawUserId.value
        ? "user"
        : "unknown";
  const userId =
    rawUserId.status === "ok" && !sharedId && !isSharedDistinctId(rawUserId.value)
      ? rawUserId.value
      : null;

  // `$set` → traits; remaining operations and other keys → properties.
  let traits: Json | null = null;
  if (Object.hasOwn(record, "$set")) {
    const traitsResult = coerceJsonObject(record.$set);
    if (traitsResult.status === "quarantine") {
      return reject(`mixpanel.traits_${traitsResult.reason}`);
    }
    if (traitsResult.status === "ok") traits = traitsResult.value;
  }

  const droppedKeys = new Set([
    "$token",
    "$mp_metadata",
    "id",
    "$time",
    "$distinct_id",
    "$user_id",
    "$device_id",
    "$ip",
    "$set",
  ]);
  const rawRest: Json = {};
  for (const [k, v] of Object.entries(record)) {
    if (droppedKeys.has(k)) continue;
    setOwn(rawRest, k, v);
  }
  const propsResult = coerceJsonObject(rawRest);
  if (propsResult.status === "quarantine") {
    return reject(`mixpanel.properties_${propsResult.reason}`);
  }
  const properties: Json = propsResult.status === "ok" ? propsResult.value : {};

  const privacy = context.privacy ?? DEFAULT_PRIVACY;
  const rawContext: Json = {};
  if (rawDeviceId.status === "ok") {
    claimPath(rawContext, DEVICE_ID_PATH, rawDeviceId.value);
  }
  if (privacy.collectIp) {
    const payloadIp = ipAddress(record.$ip);
    if (payloadIp !== null) claimPath(rawContext, IP_PATH, payloadIp);
  }
  const contextResult = coerceJsonObject(rawContext);
  if (contextResult.status === "quarantine") {
    return reject(`mixpanel.context_${contextResult.reason}`);
  }
  const rowContext: Json = contextResult.status === "ok" ? contextResult.value : {};

  const about: Json = {};
  if (rawDeviceId.status === "ok") about.$device_id = rawDeviceId.value;
  if (rawUserId.status === "ok") about.$user_id = rawUserId.value;

  const time = resolveMixpanelTime(record.$time, context.receivedAt, context.receivedAtMicros);
  const { eventId } = await resolveEventId({
    clientId: undefined,
    projectId: context.projectId,
    sourceProtocol: "mixpanel",
    distinctId,
    eventKind: "identify",
    rawEventName: null,
    hashTimestamp: options.hashTimestamp ?? time.hashTimestamp,
    properties,
    traits,
    about,
  });

  applyPrivacy({ properties, traits, context: rowContext }, privacy);

  const row = compact<EventsRow>({
    project_id: context.projectId,
    event_id: eventId,
    ...time.columns,
    event_kind: "identify",
    event_name: "$identify",
    view_name: null,
    page_host: null,
    page_path: null,
    referrer_host: null,
    distinct_id: distinctId,
    distinct_id_kind: distinctIdKind,
    user_id: userId,
    anonymous_id: null,
    session_id: null,
    platform: "unknown",
    os_name: null,
    os_version: null,
    app_version: null,
    country_code: null,
    properties,
    traits,
    context: rowContext,
    source_protocol: "mixpanel",
    sdk_name: null,
    sdk_version: null,
    normalization_version: NORMALIZATION_VERSION,
  });

  // `/engage` rows never emit an identity edge (`anonymous_id` is always NULL).
  return { ok: true, row, edge: null };
}

/** Normalizes one Mixpanel `/groups` group-update record (brief §6.3, Decision #20 `#77`). */
export async function normalizeMixpanelGroupsRecord(
  item: MixpanelRecordItem,
  context: NormalizeContext,
): Promise<MixpanelEventOutcome> {
  if (!isRecord(item.record)) return reject(MIXPANEL_REJECT_REASONS.recordNotObject);
  if (item.tokenStatus === "missing") return reject(MIXPANEL_REJECT_REASONS.tokenMissing);
  if (item.tokenStatus === "mismatch") return reject(MIXPANEL_REJECT_REASONS.tokenMismatch);

  const record = item.record;

  const rawGroupKey = normalizeId(record.$group_key);
  if (rawGroupKey.status === "absent") return reject(MIXPANEL_REJECT_REASONS.missingGroupKey);
  if (rawGroupKey.status === "quarantine") {
    return reject(`mixpanel.invalid_group_key.${rawGroupKey.reason}`);
  }
  const rawGroupId = normalizeId(record.$group_id);
  if (rawGroupId.status === "absent") return reject(MIXPANEL_REJECT_REASONS.missingGroupId);
  if (rawGroupId.status === "quarantine") {
    return reject(`mixpanel.invalid_group_id.${rawGroupId.reason}`);
  }

  const distinctId = `$group:${JSON.stringify([rawGroupKey.value, rawGroupId.value])}`;
  if (codePointLength(distinctId) > ID_MAX_LENGTH) {
    return reject(MIXPANEL_REJECT_REASONS.groupDistinctIdTooLong);
  }

  let traits: Json | null = null;
  if (Object.hasOwn(record, "$set")) {
    const traitsResult = coerceJsonObject(record.$set);
    if (traitsResult.status === "quarantine") {
      return reject(`mixpanel.traits_${traitsResult.reason}`);
    }
    if (traitsResult.status === "ok") traits = traitsResult.value;
  }

  const droppedKeys = new Set([
    "$token",
    "$mp_metadata",
    "id",
    "$time",
    "$group_key",
    "$group_id",
    "$ip",
    "$set",
  ]);
  const rawRest: Json = {};
  for (const [k, v] of Object.entries(record)) {
    if (droppedKeys.has(k)) continue;
    setOwn(rawRest, k, v);
  }
  const propsResult = coerceJsonObject(rawRest);
  if (propsResult.status === "quarantine") {
    return reject(`mixpanel.properties_${propsResult.reason}`);
  }
  const properties: Json = propsResult.status === "ok" ? propsResult.value : {};

  const privacy = context.privacy ?? DEFAULT_PRIVACY;
  const rawContext: Json = {};
  claimPath(rawContext, GROUP_ID_PATH, rawGroupId.value);
  claimPath(rawContext, GROUP_TYPE_PATH, rawGroupKey.value);
  if (privacy.collectIp) {
    const payloadIp = ipAddress(record.$ip);
    if (payloadIp !== null) claimPath(rawContext, IP_PATH, payloadIp);
  }
  const contextResult = coerceJsonObject(rawContext);
  if (contextResult.status === "quarantine") {
    return reject(`mixpanel.context_${contextResult.reason}`);
  }
  const rowContext: Json = contextResult.status === "ok" ? contextResult.value : {};

  const about: Json = {
    $group_key: rawGroupKey.value,
    $group_id: rawGroupId.value,
  };

  const time = resolveMixpanelTime(record.$time, context.receivedAt, context.receivedAtMicros);
  const { eventId } = await resolveEventId({
    clientId: undefined,
    projectId: context.projectId,
    sourceProtocol: "mixpanel",
    distinctId,
    eventKind: "group",
    rawEventName: null,
    hashTimestamp: time.hashTimestamp,
    properties,
    traits,
    about,
  });

  applyPrivacy({ properties, traits, context: rowContext }, privacy);

  const row = compact<EventsRow>({
    project_id: context.projectId,
    event_id: eventId,
    ...time.columns,
    event_kind: "group",
    event_name: "$groupidentify",
    view_name: null,
    page_host: null,
    page_path: null,
    referrer_host: null,
    distinct_id: distinctId,
    distinct_id_kind: "group",
    user_id: null,
    anonymous_id: null,
    session_id: null,
    platform: "unknown",
    os_name: null,
    os_version: null,
    app_version: null,
    country_code: null,
    properties,
    traits,
    context: rowContext,
    source_protocol: "mixpanel",
    sdk_name: null,
    sdk_version: null,
    normalization_version: NORMALIZATION_VERSION,
  });

  // `/groups` rows never emit an identity edge.
  return { ok: true, row, edge: null };
}

/** Normalizes every record of a Mixpanel ingest request; bad records are quarantined individually. */
export async function normalizeMixpanel(
  payload: MixpanelPayload,
  context: NormalizeContext,
): Promise<NormalizeResult> {
  const events: EventsRow[] = [];
  const identityEdges: IdentityEdgesRow[] = [];
  const identityEdgeEventIndices: number[] = [];
  const rejected: RejectedEvent[] = [];

  for (const [index, item] of payload.records.entries()) {
    let outcome: MixpanelEventOutcome;
    if (payload.routeKind === "track") {
      outcome = await normalizeMixpanelTrackRecord(item, payload.disableRequestGeo, context);
    } else if (payload.routeKind === "engage") {
      outcome = await normalizeMixpanelEngageRecord(item, context);
    } else {
      outcome = await normalizeMixpanelGroupsRecord(item, context);
    }
    if (!outcome.ok) {
      rejected.push({ index, reason: outcome.reason });
      continue;
    }
    context.onRow?.(outcome.row, outcome.edge, events.length, identityEdges.length);
    events.push(outcome.row);
    if (outcome.edge !== null) {
      identityEdges.push(outcome.edge);
      identityEdgeEventIndices.push(events.length - 1);
    }
  }

  return { events, identityEdges, identityEdgeEventIndices, rejected, discarded: {} };
}
