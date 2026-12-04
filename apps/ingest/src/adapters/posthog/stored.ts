import { cleanString, parseTimestamp } from "@hapsu/core";
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import { DEFAULT_LIMITS, resolveLimits, type SendLimits } from "../../pipeline/limits.ts";
import { checkRow } from "../../pipeline/validate.ts";
import { ipAddress } from "../hygiene.ts";
import type { Geo, PrivacySettings } from "../types.ts";
import {
  normalizePostHogEvent,
  type PostHogRejectReason,
  SNAPSHOT_DISCARD_REASON,
} from "./normalize.ts";

/**
 * One stored PostHog event as emitted by PostHog's File Download Export / S3 Batch Export
 * (`events` model).
 *
 * Known live-vs-import differences documented here (brief 6.9):
 * - `$autocapture`: PostHog deletes `properties.$elements` at ingestion and writes
 *   `elements_chain`; v0 import ignores `elements_chain` rather than reconstructing `$elements`.
 * - Server-SDK `$ip`: stored `properties.$ip` cannot distinguish a forwarded user IP from a
 *   datacenter IP, so server/unknown-`$lib` events never populate `context.ip` even if
 *   `privacy.collectIp` is enabled.
 * - `posthog-js` landing-page `$set_once.$initial_*`: when a client-sent `$initial_*` value
 *   equals the event's own property (e.g. `$initial_current_url === $current_url`), it cannot be
 *   distinguished from PostHog's server-side `personInitialAndUTMProperties` lift and is stripped.
 * - Export-only columns (`person_id`, `person_properties`, `elements_chain`, `team_id`,
 *   `_inserted_at`) are ignored.
 */
export interface StoredPostHogEvent {
  readonly uuid?: unknown;
  readonly event?: unknown;
  readonly distinct_id?: unknown;
  readonly timestamp?: unknown;
  /** PostHog server receive time (`created_at`). Optional: falls back to `timestamp`. */
  readonly created_at?: unknown;
  /** JSON-encoded string (batch/file-download exports) or already-parsed object. */
  readonly properties?: unknown;
  readonly [key: string]: unknown;
}

/** Validated `events` row ready for Iceberg import, carrying its backdated `__ingest_ts`. */
export interface ImportedEventsRow extends EventsRow {
  readonly __ingest_ts: string;
}

/** Validated `identity_edges` row ready for Iceberg import, carrying its backdated `__ingest_ts`. */
export interface ImportedIdentityEdgesRow extends IdentityEdgesRow {
  readonly __ingest_ts: string;
}

export interface NormalizeStoredOptions {
  readonly projectId: string;
  readonly privacy?: PrivacySettings;
  readonly limits?: Partial<SendLimits>;
}

/** Import-specific rejection codes in addition to live `POSTHOG_REJECT_REASONS`. */
export const STORED_POSTHOG_REJECT_REASONS = [
  "posthog.properties_invalid_json",
  "posthog.import_uuid_missing",
  "posthog.import_timestamp_missing",
  "posthog.import_timestamp_invalid",
  "posthog.import_schema_invalid",
  "posthog.import_json_too_deep",
  "posthog.import_json_too_large",
  "posthog.import_unserializable",
  "posthog.import_row_too_large",
] as const;

export type StoredPostHogRejectReason = (typeof STORED_POSTHOG_REJECT_REASONS)[number];
export type StoredRejectReason = PostHogRejectReason | StoredPostHogRejectReason;

export interface StoredRejectedEvent {
  readonly index: number;
  readonly reason: StoredRejectReason;
  readonly detail?: string;
}

export type StoredEventOutcome =
  | {
      readonly kind: "row";
      readonly row: ImportedEventsRow;
      readonly edge: ImportedIdentityEdgesRow | null;
      readonly droppedEdgeReason?: string;
    }
  | { readonly kind: "rejected"; readonly reason: StoredRejectReason; readonly detail?: string }
  | { readonly kind: "discarded"; readonly reason: string };

export interface NormalizeStoredBatchResult {
  readonly events: ImportedEventsRow[];
  readonly identityEdges: ImportedIdentityEdgesRow[];
  readonly rejected: StoredRejectedEvent[];
  readonly rejectedCounts: Record<string, number>;
  readonly discarded: Record<string, number>;
  readonly droppedEdgeCounts: Record<string, number>;
}

/**
 * Exact property keys PostHog's capture/plugin/transformation servers add that clients never send
 * (brief 6.9). `$ip` is read first (client SDK events only, when `privacy.collectIp` is enabled)
 * and then dropped from all property containers; the rest are dropped unconditionally.
 */
export const POSTHOG_SERVER_ADDED_KEYS: ReadonlySet<string> = new Set([
  "$ip",
  "$sent_at",
  "$plugins_succeeded",
  "$plugins_failed",
  "$plugins_deferred",
  "$transformations_succeeded",
  "$transformations_failed",
  "$transformations_skipped",
  "$group_0",
  "$group_1",
  "$group_2",
  "$group_3",
  "$group_4",
]);

/**
 * Event properties PostHog's server ingestion (`personInitialAndUTMProperties` in
 * `nodejs/src/common/persons/person-property-utils.ts`) automatically copies into
 * `properties.$set[K]` and `properties.$set_once[$initial_<K>]`.
 */
export const POSTHOG_EVENT_TO_PERSON_PROPERTIES: ReadonlySet<string> = new Set([
  // Mobile & web event-to-person properties
  "$app_build",
  "$app_name",
  "$app_namespace",
  "$app_version",
  "$browser",
  "$browser_version",
  "$device_type",
  "$current_url",
  "$pathname",
  "$os",
  "$os_name",
  "$os_version",
  "$referring_domain",
  "$referrer",
  "$screen_height",
  "$screen_width",
  "$viewport_height",
  "$viewport_width",
  "$raw_user_agent",
  // Campaign / UTM properties
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_name",
  "utm_term",
  "gclid",
  "gad_source",
  "gclsrc",
  "dclid",
  "gbraid",
  "wbraid",
  "fbclid",
  "msclkid",
  "twclid",
  "li_fat_id",
  "mc_cid",
  "igshid",
  "ttclid",
  "rdt_cid",
  "irclid",
  "_kx",
  "epik",
  "qclid",
  "sccid",
  "oppref",
  "bfcid",
]);

/** Map from `$initial_<key>` back to the source event property key(s) in `POSTHOG_EVENT_TO_PERSON_PROPERTIES`. */
const INITIAL_TO_SOURCE_KEYS: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const key of POSTHOG_EVENT_TO_PERSON_PROPERTIES) {
    const initialKey = `$initial_${key.replace("$", "")}`;
    const list = map.get(initialKey) ?? [];
    list.push(key);
    map.set(initialKey, list);
  }
  // PostHog aliases `$os_name` into `$initial_os` as well as `$os`.
  const initialOs = map.get("$initial_os") ?? [];
  if (!initialOs.includes("$os_name")) initialOs.push("$os_name");
  map.set("$initial_os", initialOs);
  return map;
})();

/** Client SDK opt-out flag: starts with `$geoip_` but is sent by clients and preserved on live rows. */
const CLIENT_GEOIP_DISABLE_KEY = "$geoip_disable";

/** True when `key` is unconditionally a server-added PostHog property. */
export function isPostHogServerAddedKey(key: string): boolean {
  if (key === CLIENT_GEOIP_DISABLE_KEY) return false;
  if (POSTHOG_SERVER_ADDED_KEYS.has(key)) return true;
  return (
    key.startsWith("$geoip_") ||
    key.startsWith("$initial_geoip_") ||
    key.startsWith("$plugin_time_")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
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

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Extracts `Geo` from PostHog's stored `$geoip_*` properties before they are stripped.
 * `region` uses `$geoip_subdivision_1_name` only (not `_code`) so `context.hapsu.geo.region`
 * matches live Cloudflare `request.cf.region` (names, or NULL when absent).
 */
export function extractPostHogGeo(properties: Record<string, unknown>): Geo | null {
  const country = stringValue(properties.$geoip_country_code);
  const region = stringValue(properties.$geoip_subdivision_1_name);
  const city = stringValue(properties.$geoip_city_name);
  if (country === null && region === null && city === null) return null;
  return { country, region, city };
}

function isLiftedSetEntry(
  key: string,
  value: unknown,
  eventProps: Record<string, unknown>,
): boolean {
  if (!POSTHOG_EVENT_TO_PERSON_PROPERTIES.has(key)) return false;
  if (Object.hasOwn(eventProps, key) && valuesEqual(value, eventProps[key])) return true;
  // PostHog aliases `$os_name` to `$os` before lifting into `$set.$os`.
  if (
    key === "$os" &&
    Object.hasOwn(eventProps, "$os_name") &&
    valuesEqual(value, eventProps.$os_name)
  ) {
    return true;
  }
  return false;
}

function isLiftedSetOnceEntry(
  key: string,
  value: unknown,
  eventProps: Record<string, unknown>,
): boolean {
  const sources = INITIAL_TO_SOURCE_KEYS.get(key);
  if (!sources) return false;
  for (const src of sources) {
    if (
      Object.hasOwn(eventProps, src) &&
      eventProps[src] !== null &&
      eventProps[src] !== undefined &&
      valuesEqual(value, eventProps[src])
    ) {
      return true;
    }
  }
  return false;
}

function stripContainer(
  source: Record<string, unknown>,
  eventProps: Record<string, unknown>,
  mode: "$set" | "$set_once" | "$group_set",
): { value: Record<string, unknown>; removed: number } {
  const out: Record<string, unknown> = {};
  let removed = 0;
  for (const [key, value] of Object.entries(source)) {
    if (
      isPostHogServerAddedKey(key) ||
      (mode === "$set" && isLiftedSetEntry(key, value, eventProps)) ||
      (mode === "$set_once" && isLiftedSetOnceEntry(key, value, eventProps))
    ) {
      removed++;
      continue;
    }
    setOwn(out, key, value);
  }
  return { value: out, removed };
}

const NESTED_TRAIT_CONTAINERS = ["$set", "$set_once", "$group_set"] as const;

/**
 * Returns a fresh copy of `properties` with PostHog server-added keys stripped:
 * - Unconditional server keys (`$ip`, `$sent_at`, `$geoip_*` except `$geoip_disable`,
 *   `$initial_geoip_*`, `$plugins_*`, `$plugin_time_*`, `$transformations_*`, `$group_0..4`).
 * - Aliased `$os` when `$os_name` is present with the same value (`normalizeOsAlias`).
 * - Server-lifted `$set[K]` and `$set_once[$initial_<K>]` entries whose value matches the
 *   event's own property (`personInitialAndUTMProperties`).
 *
 * If stripping removes every key from `$set` / `$set_once` / `$group_set` (with at least one key
 * removed), the empty container key itself is dropped so it matches live rows.
 */
function stripServerKeys(properties: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const dropAliasedOs =
    properties.$is_server !== true &&
    Object.hasOwn(properties, "$os_name") &&
    Object.hasOwn(properties, "$os") &&
    valuesEqual(properties.$os, properties.$os_name);

  for (const [key, value] of Object.entries(properties)) {
    if (isPostHogServerAddedKey(key)) continue;
    if (dropAliasedOs && key === "$os") continue;
    setOwn(out, key, value);
  }

  for (const containerKey of NESTED_TRAIT_CONTAINERS) {
    if (!Object.hasOwn(out, containerKey)) continue;
    const nested = out[containerKey];
    if (!isRecord(nested)) continue;
    const stripped = stripContainer(nested, properties, containerKey);
    if (stripped.removed > 0 && Object.keys(stripped.value).length === 0) {
      delete out[containerKey];
    } else {
      setOwn(out, containerKey, stripped.value);
    }
  }
  return out;
}

function parseProperties(raw: unknown): { ok: true; value: unknown } | { ok: false } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: {} };
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return { ok: true, value: parsed === null ? {} : parsed };
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, value: raw };
}

function resolveImportReceivedMicros(
  event: Record<string, unknown>,
):
  | { ok: true; micros: number }
  | { ok: false; reason: "posthog.import_timestamp_missing" | "posthog.import_timestamp_invalid" } {
  const created = parseTimestamp(event.created_at);
  if (created.status === "ok") return { ok: true, micros: created.epochMicros };
  const ts = parseTimestamp(event.timestamp);
  if (ts.status === "ok") return { ok: true, micros: ts.epochMicros };
  if (created.status === "absent" && ts.status === "absent") {
    return { ok: false, reason: "posthog.import_timestamp_missing" };
  }
  return { ok: false, reason: "posthog.import_timestamp_invalid" };
}

async function normalizeOne(
  event: unknown,
  options: { readonly projectId: string; readonly privacy?: PrivacySettings },
  limits: SendLimits,
): Promise<StoredEventOutcome> {
  if (!isRecord(event)) return { kind: "rejected", reason: "posthog.event_not_object" };

  // Match live discard order: `$snapshot` is discarded before inspecting timestamps or properties.
  if (event.event === "$snapshot") {
    return { kind: "discarded", reason: SNAPSHOT_DISCARD_REASON };
  }

  // Every stored PostHog event carries a `uuid`; a missing or blank one indicates a malformed
  // export row (falling back to `h1:` would vary with timestamp spelling across export formats).
  // Pass raw string without `cleanString` (identifiers are lossless; `resolveEventId` handles length).
  const uuid =
    typeof event.uuid === "string" && event.uuid.trim() !== "" && !event.uuid.includes("\0")
      ? event.uuid
      : null;
  if (uuid === null) return { kind: "rejected", reason: "posthog.import_uuid_missing" };

  const received = resolveImportReceivedMicros(event);
  if (!received.ok) return { kind: "rejected", reason: received.reason };

  const parsedProps = parseProperties(event.properties);
  if (!parsedProps.ok) {
    return { kind: "rejected", reason: "posthog.properties_invalid_json" };
  }

  let geo: Geo | null = null;
  let storedIp: string | null = null;
  let cleanedProps: unknown = parsedProps.value;
  if (isRecord(parsedProps.value)) {
    geo = extractPostHogGeo(parsedProps.value);
    storedIp = ipAddress(parsedProps.value.$ip);
    cleanedProps = stripServerKeys(parsedProps.value);
  }

  // Prepare the event for live `normalizePostHogEvent`: no `offset` and no `sentAt` so row 2
  // of the time decision table runs against PostHog's receive time without re-correcting skew.
  const prepared: Record<string, unknown> = {
    uuid,
    event: event.event,
    distinct_id: event.distinct_id,
    timestamp: event.timestamp,
    properties: cleanedProps,
  };

  const outcome = await normalizePostHogEvent(prepared, undefined, {
    projectId: options.projectId,
    receivedAt: new Date(Math.floor(received.micros / 1_000)),
    receivedAtMicros: received.micros,
    geo,
    clientIp: storedIp,
    ...(options.privacy ? { privacy: options.privacy } : {}),
  });

  if (outcome.kind !== "row") return outcome;

  const rowCheck = checkRow("events", outcome.row, limits);
  if (!rowCheck.ok) {
    return {
      kind: "rejected",
      reason: `posthog.import_${rowCheck.reason}`,
      detail: rowCheck.detail,
    };
  }

  let edge: ImportedIdentityEdgesRow | null = null;
  let droppedEdgeReason: string | undefined;
  if (outcome.edge !== null) {
    const edgeCheck = checkRow("identity_edges", outcome.edge, limits);
    if (edgeCheck.ok) {
      edge = { ...outcome.edge, __ingest_ts: outcome.edge.received_at };
    } else {
      // Match live ingest: keep the valid event row and quarantine only the invalid edge.
      droppedEdgeReason = edgeCheck.reason;
    }
  }

  const row: ImportedEventsRow = {
    ...outcome.row,
    __ingest_ts: outcome.row.received_at,
  };

  return droppedEdgeReason === undefined
    ? { kind: "row", row, edge }
    : { kind: "row", row, edge, droppedEdgeReason };
}

/**
 * Normalizes one stored PostHog event (brief 6.9) through the live PostHog adapter's
 * `normalizePostHogEvent`, validates the resulting row(s) against `eventsRowSchema` /
 * `identityEdgesRowSchema` and the ingest size limits, and attaches `__ingest_ts = received_at`.
 */
export async function normalizeStoredPostHogEvent(
  event: unknown,
  options: NormalizeStoredOptions,
): Promise<StoredEventOutcome> {
  const limits = options.limits ? resolveLimits(options.limits) : DEFAULT_LIMITS;
  return normalizeOne(event, options, limits);
}

/** Normalizes a batch of stored PostHog events, counting every reject and discard by reason. */
export async function normalizeStoredPostHogBatch(
  events: Iterable<unknown>,
  options: NormalizeStoredOptions,
): Promise<NormalizeStoredBatchResult> {
  const limits = options.limits ? resolveLimits(options.limits) : DEFAULT_LIMITS;
  const rows: ImportedEventsRow[] = [];
  const edges: ImportedIdentityEdgesRow[] = [];
  const rejected: StoredRejectedEvent[] = [];
  const rejectedCounts: Record<string, number> = {};
  const discarded: Record<string, number> = {};
  const droppedEdgeCounts: Record<string, number> = {};

  let index = 0;
  for (const event of events) {
    const outcome = await normalizeOne(event, options, limits);
    if (outcome.kind === "row") {
      rows.push(outcome.row);
      if (outcome.edge !== null) edges.push(outcome.edge);
      if (outcome.droppedEdgeReason !== undefined) {
        droppedEdgeCounts[outcome.droppedEdgeReason] =
          (droppedEdgeCounts[outcome.droppedEdgeReason] ?? 0) + 1;
      }
    } else if (outcome.kind === "rejected") {
      rejected.push(
        outcome.detail !== undefined
          ? { index, reason: outcome.reason, detail: outcome.detail }
          : { index, reason: outcome.reason },
      );
      rejectedCounts[outcome.reason] = (rejectedCounts[outcome.reason] ?? 0) + 1;
    } else {
      discarded[outcome.reason] = (discarded[outcome.reason] ?? 0) + 1;
    }
    index++;
  }

  return {
    events: rows,
    identityEdges: edges,
    rejected,
    rejectedCounts,
    discarded,
    droppedEdgeCounts,
  };
}
