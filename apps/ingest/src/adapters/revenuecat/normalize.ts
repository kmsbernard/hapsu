import {
  coerceJsonObject,
  hasInvalidCharacters,
  isSharedDistinctId,
  NORMALIZATION_VERSION,
  normalizeId,
  resolveEventId,
  resolveTime,
} from "@hapsu/core";
import type { EventsRow } from "@hapsu/schema";
import { compact, DEFAULT_PRIVACY, ipAddress } from "../hygiene.ts";
import type { NormalizeContext, NormalizeResult } from "../types.ts";
import type { RevenueCatPayload } from "./parse.ts";

/** Sending library name stored in `sdk_name` and `context.library.name`. */
export const REVENUECAT_SDK_NAME = "revenuecat-webhook";

/** Discard counter key for RevenueCat dashboard `TEST` events (brief 6.2). */
export const REVENUECAT_TEST_DISCARD_REASON = "revenuecat_test";

/** Prefix RevenueCat uses for its generated anonymous subscriber IDs. */
export const RC_ANONYMOUS_PREFIX = "$RCAnonymousID:";

/**
 * Reasons a RevenueCat delivery is quarantined (HTTP 200, not stored).
 * ID reasons append `@hapsu/core`'s `IdQuarantineReason`, JSON reasons append `JsonQuarantineReason`.
 */
export const REVENUECAT_REJECT_REASONS = {
  missingEventId: "revenuecat.missing_event_id",
  invalidEventId: "revenuecat.invalid_event_id",
  missingEventType: "revenuecat.missing_event_type",
  invalidEventType: "revenuecat.invalid_event_type",
  missingDistinctId: "revenuecat.missing_distinct_id",
} as const;

/** Subscriber attributes stripped from `traits` (credentials or IP handled via privacy setting). */
const STRIPPED_SUBSCRIBER_ATTRIBUTES = new Set(["$ip", "$apnsTokens", "$fcmTokens"]);

/** Keys moved out of `event` into canonical columns or `traits`. */
const EXTRACTED_EVENT_KEYS = new Set(["id", "event_timestamp_ms", "subscriber_attributes"]);

/** Allowed characters for unknown forward-compatible RevenueCat event types. */
const GENERIC_EVENT_TYPE_RE = /^[A-Z0-9_]+$/;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbsent(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

/**
 * Maps `event.type` and its distinguishing fields to the default event name of RevenueCat's
 * PostHog integration (brief 6.3). Returns `null` when `type` is invalid (must be quarantined).
 */
export function mapRevenueCatEventName(event: Json, eventType: string): string | null {
  switch (eventType) {
    case "INITIAL_PURCHASE":
      return event.period_type === "TRIAL" ? "rc_trial_started_event" : "rc_initial_purchase_event";
    case "RENEWAL":
      return event.is_trial_conversion === true ? "rc_trial_converted_event" : "rc_renewal_event";
    case "CANCELLATION":
      return event.period_type === "TRIAL" ? "rc_trial_cancelled_event" : "rc_cancellation_event";
    case "NON_RENEWING_PURCHASE":
      return "rc_non_subscription_purchase_event";
    default:
      return GENERIC_EVENT_TYPE_RE.test(eventType) ? `rc_${eventType.toLowerCase()}_event` : null;
  }
}

/** Non-string sentinel passed to `resolveTime` so an unparseable `event_timestamp_ms` yields `time_basis = "invalid"`. */
const INVALID_TIMESTAMP_SENTINEL = Symbol("invalid_timestamp");

/** Converts `event_timestamp_ms` into an input for `@hapsu/core`'s `resolveTime`. */
function originalAtFromMs(raw: unknown): unknown {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return INVALID_TIMESTAMP_SENTINEL;
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return INVALID_TIMESTAMP_SENTINEL;
  return date.toISOString();
}

/** Brief 6.3: RevenueCat `country_code` when it is two ASCII letters, uppercased; else NULL. */
function storefrontCountryCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[A-Za-z]{2}$/.test(trimmed) ? trimmed.toUpperCase() : null;
}

/** Extracts the raw RevenueCat subscriber ID (`app_user_id`, or `TRANSFER`/`PURCHASE_REDEEMED` substitute). */
function rawRevenueCatId(event: Json, eventType: string): unknown {
  if (!isAbsent(event.app_user_id)) return event.app_user_id;
  if (
    eventType === "TRANSFER" &&
    Array.isArray(event.transferred_to) &&
    event.transferred_to.length > 0
  ) {
    return event.transferred_to[0];
  }
  if (
    eventType === "PURCHASE_REDEEMED" &&
    Array.isArray(event.redeemed_by) &&
    event.redeemed_by.length > 0
  ) {
    return event.redeemed_by[0];
  }
  return undefined;
}

/** Reads `subscriber_attributes[key].value` when `subscriber_attributes` is an object. */
function subscriberAttributeValue(attributes: Json | null, key: string): unknown {
  if (attributes === null || !Object.hasOwn(attributes, key)) return undefined;
  const entry = attributes[key];
  return isRecord(entry) ? entry.value : entry;
}

function emptyResult(overrides: Partial<NormalizeResult> = {}): NormalizeResult {
  return {
    events: [],
    identityEdges: [],
    identityEdgeEventIndices: [],
    rejected: [],
    discarded: {},
    ...overrides,
  };
}

/**
 * Normalizes one RevenueCat webhook delivery into zero or one canonical `events` row
 * (brief 6.2 Webhook Source Adapters, 6.3 RevenueCat Webhook Mapping Table).
 *
 * RevenueCat emits no `identity_edges` in v0.
 */
export async function normalizeRevenueCat(
  payload: RevenueCatPayload,
  ctx: NormalizeContext,
): Promise<NormalizeResult> {
  const event = payload.event;
  const privacy = ctx.privacy ?? DEFAULT_PRIVACY;
  const reject = (reason: string): NormalizeResult =>
    emptyResult({ rejected: [{ index: 0, reason }] });

  // 1. Event type & TEST discard (checked before requiring id/actor so minimal TEST payloads discard cleanly).
  if (isAbsent(event.type)) return reject(REVENUECAT_REJECT_REASONS.missingEventType);
  if (typeof event.type !== "string") return reject(REVENUECAT_REJECT_REASONS.invalidEventType);
  const eventType = event.type;
  if (eventType === "TEST") {
    return emptyResult({ discarded: { [REVENUECAT_TEST_DISCARD_REASON]: 1 } });
  }
  const eventName = mapRevenueCatEventName(event, eventType);
  if (eventName === null) return reject(REVENUECAT_REJECT_REASONS.invalidEventType);

  // 2. event_id: required string (missing or non-string → quarantine). >128 chars hashed via c1:.
  if (isAbsent(event.id)) return reject(REVENUECAT_REJECT_REASONS.missingEventId);
  if (typeof event.id !== "string" || event.id.trim() === "" || hasInvalidCharacters(event.id)) {
    return reject(REVENUECAT_REJECT_REASONS.invalidEventId);
  }

  // 3. Actor: $posthogUserId subscriber attribute when present and usable, else app_user_id
  //    (or transferred_to[0] / redeemed_by[0]). An unusable optional $posthogUserId falls back
  //    to the RevenueCat ID rather than quarantining (and losing) a real purchase delivery.
  //    user_id / anonymous_id always reflect the RevenueCat ID regardless of $posthogUserId.
  //    A shared ID (#252, #258) is many visitors, never one person: in $posthogUserId it is
  //    ignored like an absent attribute; as the RevenueCat ID the row is `shared`, with no
  //    user_id or anonymous_id. It is stored rather than quarantined so the purchase is kept.
  const rawAttrs = isRecord(event.subscriber_attributes) ? event.subscriber_attributes : null;
  const rawPhId = subscriberAttributeValue(rawAttrs, "$posthogUserId");
  let posthogUserId: string | null = null;
  if (!isAbsent(rawPhId)) {
    const phResult = normalizeId(rawPhId);
    if (phResult.status === "ok" && !isSharedDistinctId(phResult.value)) {
      posthogUserId = phResult.value;
    }
  }

  const rawRc = rawRevenueCatId(event, eventType);
  let rcId: string | null = null;
  if (!isAbsent(rawRc)) {
    const rcResult = normalizeId(rawRc);
    if (rcResult.status === "quarantine") {
      return reject(`revenuecat.invalid_app_user_id.${rcResult.reason}`);
    }
    if (rcResult.status === "ok") rcId = rcResult.value;
  }

  let distinctId: string;
  let distinctIdKind: EventsRow["distinct_id_kind"];
  if (posthogUserId !== null) {
    distinctId = posthogUserId;
    distinctIdKind = "unknown";
  } else if (rcId !== null) {
    distinctId = rcId;
    distinctIdKind = isSharedDistinctId(rcId)
      ? "shared"
      : rcId.startsWith(RC_ANONYMOUS_PREFIX)
        ? "anonymous"
        : "user";
  } else {
    return reject(REVENUECAT_REJECT_REASONS.missingDistinctId);
  }

  const personRcId = rcId !== null && !isSharedDistinctId(rcId) ? rcId : null;
  const userId =
    personRcId !== null && !personRcId.startsWith(RC_ANONYMOUS_PREFIX) ? personRcId : null;
  const anonymousId = personRcId?.startsWith(RC_ANONYMOUS_PREFIX) ? personRcId : null;

  // 4. Time: event_timestamp_ms → original_at, sent_at = NULL.
  const time = resolveTime({
    receivedAt: ctx.receivedAt,
    originalAt: originalAtFromMs(event.event_timestamp_ms),
    sentAt: null,
  });

  // 5. Traits & $ip (flattened {name: value}; strip $ip, $apnsTokens, $fcmTokens).
  let extractedIp: string | null = null;
  let traits: Json | null = null;
  if (rawAttrs !== null) {
    const flatTraits: Json = {};
    for (const [key, entry] of Object.entries(rawAttrs)) {
      if (key === "$ip") {
        if (privacy.collectIp) {
          extractedIp = ipAddress(isRecord(entry) ? entry.value : entry);
        }
        continue;
      }
      if (STRIPPED_SUBSCRIBER_ATTRIBUTES.has(key)) continue;
      const value = isRecord(entry) ? entry.value : entry;
      if (value !== undefined) flatTraits[key] = value;
    }
    if (Object.keys(flatTraits).length > 0) {
      const coercedTraits = coerceJsonObject(flatTraits);
      if (coercedTraits.status === "quarantine") {
        return reject(`revenuecat.traits_${coercedTraits.reason}`);
      }
      traits = coercedTraits.status === "ok" ? coercedTraits.value : null;
    }
  }

  // 6. Properties: event as sent without id, event_timestamp_ms and subscriber_attributes.
  const rawProperties: Json = {};
  for (const [key, value] of Object.entries(event)) {
    if (EXTRACTED_EVENT_KEYS.has(key)) continue;
    rawProperties[key] = value;
  }
  const coercedProperties = coerceJsonObject(rawProperties);
  if (coercedProperties.status === "quarantine") {
    return reject(`revenuecat.properties_${coercedProperties.reason}`);
  }
  const properties = coercedProperties.status === "ok" ? coercedProperties.value : {};

  // 7. Context: library.name = 'revenuecat-webhook', library.version = api_version, optional ip.
  const library: Json = { name: REVENUECAT_SDK_NAME };
  if (payload.apiVersion !== null) library.version = payload.apiVersion;
  const rawContext: Json = { library };
  if (extractedIp !== null) rawContext.ip = extractedIp;
  const coercedContext = coerceJsonObject(rawContext);
  if (coercedContext.status === "quarantine") {
    return reject(`revenuecat.context_${coercedContext.reason}`);
  }
  const contextObj = coercedContext.status === "ok" ? coercedContext.value : {};

  // 8. event_id resolution (keeps exact id when <= 128 code points, c1: SHA-256 when longer).
  const { eventId } = await resolveEventId({
    clientId: event.id,
    projectId: ctx.projectId,
    sourceProtocol: "revenuecat",
    distinctId,
    eventKind: "track",
    rawEventName: eventName,
    hashTimestamp: time.hashTimestamp,
    properties,
    traits,
  });

  // 9. Storefront country_code (two ASCII letters uppercased; else NULL).
  const storeCountry = storefrontCountryCode(event.country_code);

  const row: EventsRow = compact({
    project_id: ctx.projectId,
    event_id: eventId,
    ...time.columns,
    event_kind: "track",
    event_name: eventName,
    view_name: null,
    page_host: null,
    page_path: null,
    referrer_host: null,
    distinct_id: distinctId,
    distinct_id_kind: distinctIdKind,
    user_id: userId,
    anonymous_id: anonymousId,
    session_id: null,
    platform: "server",
    os_name: null,
    os_version: null,
    app_version: null,
    country_code: storeCountry,
    properties,
    traits,
    context: contextObj,
    source_protocol: "revenuecat",
    sdk_name: REVENUECAT_SDK_NAME,
    sdk_version: payload.apiVersion,
    normalization_version: NORMALIZATION_VERSION,
  });

  ctx.onRow?.(row, null, 0, -1);

  return {
    events: [row],
    identityEdges: [],
    identityEdgeEventIndices: [],
    rejected: [],
    discarded: {},
  };
}
