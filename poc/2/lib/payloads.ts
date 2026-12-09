/**
 * Request bodies exactly as the four pinned SDKs send them. Envelopes, paths, headers and the
 * place of the write key come from the fixtures:
 *
 * - segment-rn: fixtures/segment/rn-legacy/2.20.5/recorded-ios/baseline-segment-2.json — `POST /v1/b`,
 *   `{batch, sentAt, writeKey}`, no compression, full device `context`, `_metadata`.
 * - segment-py: fixtures/segment/python/2.4.0/recorded/batch-all-types-gzip.json — `POST /v1/batch`,
 *   Basic auth plus body `writeKey`, `Content-Encoding: gzip` (`gzip=True`), library context.
 * - posthog-rn: fixtures/posthog/rn-ios/4.87.3/recorded-ios/*.json — `POST /batch/`,
 *   `{api_key, batch, sent_at}`, device `$` keys repeated in every event's `properties`.
 * - posthog-py: fixtures/posthog/python/7.91.4/recorded/capture-1.json and capture_gzip-1.json —
 *   `POST /batch/`, `{batch, historical_migration, sent_at, api_key}`, gzip optional.
 *
 * Event names, property keys and device values come from catalog.ts (generate.py's catalog).
 * Client IDs are the harness's event IDs (ids.ts), not UUIDs: the Worker keeps any client ID of
 * at most 128 characters as `event_id`, so this changes nothing on the ingest path.
 */

import { gzipSync } from "node:zlib";
import {
  APP_VERSIONS,
  CATEGORIES,
  DEVICES,
  EVENT_NAMES,
  GEOS,
  KEY_POOL,
  type KeyType,
  SERVER_EVENT_NAMES,
  STRING_VALUES,
  VIEWS,
} from "./catalog.ts";
import { eventId } from "./ids.ts";
import { intBetween, pick, rngFor } from "./rng.ts";
import type { Profile, ReqRecord } from "./types.ts";

export interface PayloadContext {
  readonly seed: string;
  readonly runId: string;
  readonly writeKey: string;
}

export interface BuiltRequest {
  readonly method: "POST";
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
  /** Bytes before compression. */
  readonly rawBytes: number;
}

type Json = Record<string, unknown>;

/** Distinct people the generator simulates; anonymous and user IDs are derived from the index. */
export const PEOPLE = 5_000;

export const PROBE_EVENT = "p2_probe";

const SEGMENT_RN_VERSION = "2.20.5";
const SEGMENT_PY_VERSION = "2.4.0";
const POSTHOG_RN_VERSION = "4.87.3";
const POSTHOG_PY_VERSION = "7.91.4";

export const PROFILE_PATHS: Readonly<Record<Profile, string>> = {
  "segment-rn": "/v1/b",
  "segment-py": "/v1/batch",
  "posthog-rn": "/batch/",
  "posthog-py": "/batch/",
};

export function protocolOf(profile: Profile): "segment" | "posthog" {
  return profile.startsWith("segment") ? "segment" : "posthog";
}

export interface Person {
  readonly anon: string;
  readonly user: string;
  readonly identified: boolean;
  readonly device: (typeof DEVICES)[number];
  readonly osVersion: string;
  readonly app: readonly [string, string];
  readonly geo: readonly [string, string, string];
  readonly wifi: boolean;
  readonly session: string;
}

function person(ctx: PayloadContext, rec: ReqRecord): Person {
  // One request comes from one device (RN) or one backend call site (Python).
  const r = rngFor(ctx.seed, "person", rec.id);
  const k = Math.floor(r() * PEOPLE);
  const device = pick(r, DEVICES);
  return {
    anon: `${ctx.runId}-anon-${k}`,
    user: `${ctx.runId}-user-${k}`,
    identified: r() < 0.6,
    device,
    osVersion: pick(r, device.osVersions),
    app: pick(r, APP_VERSIONS),
    geo: pick(r, GEOS),
    wifi: r() < 0.6,
    session: `${ctx.runId}-s-${k}-${Math.floor(rec.at / 1_800_000)}`,
  };
}

function propertyValue(r: () => number, key: string, type: KeyType): unknown {
  if (key === "category") return pick(r, CATEGORIES);
  if (key === "product_id") return `p_${intBetween(r, 0, 19_999)}`;
  if (key === "sku") return `SKU-${String(intBetween(r, 0, 19_999)).padStart(6, "0")}`;
  switch (type) {
    case "s":
      return pick(r, STRING_VALUES[key] ?? ["a", "b", "c"]);
    case "i":
      return intBetween(r, 0, key === "duration_ms" ? 60_000 : 60);
    case "f":
      return Math.round(r() * 100_000) / 100;
    case "b":
      return r() < 0.5;
    case "o":
      return key === "item"
        ? { id: `p_${intBetween(r, 0, 19_999)}`, qty: intBetween(r, 1, 4) }
        : { name: pick(r, ["reco_v2", "checkout_flow", "price_badge"]), variant: "test" };
  }
}

function trackProperties(r: () => number, name: string): Json {
  const props: Json = {};
  if (name === "order_completed") {
    props.order_id = `o-${Math.floor(r() * 1e9)}`;
    props.revenue = pick(r, [9.9, 19, 19.9, 25, 29.9, 45, 49, 99, 129, 150]);
    props.currency = pick(r, STRING_VALUES.currency as readonly string[]);
  }
  const n = intBetween(r, 3, 7);
  for (let i = 0; i < n; i++) {
    const [key, type] = pick(r, KEY_POOL);
    props[key] = propertyValue(r, key, type);
  }
  return props;
}

function isoMs(ms: number): string {
  return new Date(ms).toISOString();
}

/** Original event time: creation time minus a small per-event delay (stable across retries). */
function eventTime(ctx: PayloadContext, rec: ReqRecord, lane: string, seq: number): string {
  const r = rngFor(ctx.seed, "t", lane, seq);
  return isoMs(rec.at - Math.floor(r() * 5_000));
}

// --- Segment -----------------------------------------------------------------------------------

function segmentRnContext(p: Person): Json {
  const [w, h, density] = p.device.screen;
  return {
    app: { build: p.app[1], name: "Hapsu Demo", namespace: "com.hapsu.demo", version: p.app[0] },
    device: {
      id: `${p.anon}-device`,
      manufacturer: p.device.manufacturer,
      model: p.device.model,
      name: p.device.name,
      type: p.device.platform,
    },
    library: { name: "analytics-react-native", version: SEGMENT_RN_VERSION },
    locale: p.geo[0],
    network: { cellular: !p.wifi, wifi: p.wifi },
    os: { name: p.device.platform === "ios" ? "iOS" : "Android", version: p.osVersion },
    screen: { width: w, height: h, density },
    timezone: p.geo[1],
    traits: {},
    instanceId: `${p.anon}-instance`,
  };
}

function segmentEvent(
  ctx: PayloadContext,
  rec: ReqRecord,
  p: Person,
  lane: "e" | "p" | "x" | "f",
  seq: number,
  identify: boolean,
  probe: boolean,
): Json {
  const rn = rec.profile === "segment-rn";
  const r = rngFor(ctx.seed, "ev", lane, seq);
  const common: Json = {
    messageId: eventId(ctx.runId, lane, seq),
    timestamp: eventTime(ctx, rec, lane, seq),
    context: rn
      ? segmentRnContext(p)
      : { library: { name: "analytics-python", version: SEGMENT_PY_VERSION } },
    integrations: {},
  };
  if (rn) common._metadata = { bundled: [], unbundled: [], bundledIds: [] };
  if (identify) {
    return {
      ...common,
      type: "identify",
      userId: p.user,
      anonymousId: p.anon,
      traits: { plan: pick(r, STRING_VALUES.plan as readonly string[]) },
    };
  }
  // Server events carry only userId: both IDs on a non-identify server event would emit an
  // `observed` edge whose suppression depends on the isolate's LRU, which the ledger cannot
  // predict. Identify edges are deterministic.
  const ids: Json = rn
    ? { anonymousId: p.anon, ...(p.identified && { userId: p.user }) }
    : { userId: p.user };
  if (probe) return { ...common, ...ids, type: "track", event: PROBE_EVENT, properties: {} };
  if (rn && r() < 0.2) {
    return { ...common, ...ids, type: "screen", name: pick(r, VIEWS), properties: {} };
  }
  const name = pick(r, rn ? EVENT_NAMES : SERVER_EVENT_NAMES);
  return { ...common, ...ids, type: "track", event: name, properties: trackProperties(r, name) };
}

// --- PostHog -----------------------------------------------------------------------------------

function posthogRnProperties(p: Person): Json {
  const [w, h] = p.device.screen;
  return {
    $screen_name: "Home",
    $device_type: "Mobile",
    $app_build: p.app[1],
    $app_name: "Hapsu Demo",
    $app_namespace: "com.hapsu.demo",
    $app_version: p.app[0],
    $device_manufacturer: p.device.manufacturer,
    $device_name: p.device.name,
    $os_name: p.device.platform === "ios" ? "iOS" : "Android",
    $os_version: p.osVersion,
    $is_emulator: false,
    $locale: p.geo[0],
    $timezone: p.geo[1],
    $screen_height: h,
    $screen_width: w,
    $lib: "posthog-react-native",
    $lib_version: POSTHOG_RN_VERSION,
    $network_wifi: p.wifi,
    $network_carrier: p.geo[2],
    $session_id: p.session,
  };
}

const POSTHOG_PY_PROPERTIES: Json = {
  $python_runtime: "CPython",
  $python_version: "3.12.13",
  $os: "Linux",
  $os_version: "6.8.0",
  $lib: "posthog-python",
  $lib_version: POSTHOG_PY_VERSION,
  $geoip_disable: true,
  $is_server: true,
};

function posthogEvent(
  ctx: PayloadContext,
  rec: ReqRecord,
  p: Person,
  lane: "e" | "p" | "x" | "f",
  seq: number,
  identify: boolean,
  probe: boolean,
): Json {
  const rn = rec.profile === "posthog-rn";
  const r = rngFor(ctx.seed, "ev", lane, seq);
  const base = rn ? posthogRnProperties(p) : { ...POSTHOG_PY_PROPERTIES };
  const common = {
    timestamp: eventTime(ctx, rec, lane, seq),
    uuid: eventId(ctx.runId, lane, seq),
  };
  if (identify) {
    return {
      ...common,
      distinct_id: p.user,
      event: "$identify",
      properties: {
        ...base,
        $anon_distinct_id: p.anon,
        $set: { plan: pick(r, STRING_VALUES.plan as readonly string[]) },
      },
    };
  }
  const distinctId = rn ? (p.identified ? p.user : p.anon) : p.user;
  const flags = rn ? { $process_person_profile: true, $is_identified: p.identified } : {};
  if (probe) {
    return { ...common, distinct_id: distinctId, event: PROBE_EVENT, properties: { ...base } };
  }
  if (rn && r() < 0.2) {
    return {
      ...common,
      distinct_id: distinctId,
      event: "$screen",
      properties: { ...base, ...flags, $screen_name: pick(r, VIEWS) },
    };
  }
  const name = pick(r, rn ? EVENT_NAMES : SERVER_EVENT_NAMES);
  return {
    ...common,
    distinct_id: distinctId,
    event: name,
    properties: { ...base, ...trackProperties(r, name), ...flags },
  };
}

// --- broken events (lane x) --------------------------------------------------------------------

export const BROKEN_KINDS = {
  segment: [
    "missing_event_name",
    "missing_distinct_id",
    "distinct_id_too_long",
    "properties_too_deep",
    "unsupported_type",
  ],
  posthog: [
    "event_name_missing",
    "distinct_id_missing",
    "distinct_id_conflict",
    "distinct_id_too_long",
    "properties_too_deep",
  ],
} as const;

function deep(levels: number): Json {
  let value: Json = { leaf: true };
  for (let i = 0; i < levels; i++) value = { nested: value };
  return value;
}

/**
 * An event the Worker must quarantine (brief 6.2 rule 1 and 4, or a JSON limit). It still carries
 * the harness ID, so if it ever reached a table the verifier would find it.
 */
export function brokenEvent(
  ctx: PayloadContext,
  rec: ReqRecord,
  p: Person,
  seq: number,
): { event: Json; kind: string } {
  const r = rngFor(ctx.seed, "broken", seq);
  const protocol = protocolOf(rec.profile);
  if (protocol === "segment") {
    const kind = pick(r, BROKEN_KINDS.segment);
    const good = segmentEvent(ctx, rec, p, "x", seq, false, false);
    const event: Json = { ...good, type: "track", event: "broken_event" };
    if (kind === "missing_event_name") delete event.event;
    if (kind === "missing_distinct_id") {
      delete event.userId;
      delete event.anonymousId;
    }
    if (kind === "distinct_id_too_long") {
      delete event.userId;
      event.anonymousId = "a".repeat(300);
    }
    if (kind === "properties_too_deep") event.properties = deep(40);
    if (kind === "unsupported_type") event.type = "bogus";
    return { event, kind };
  }
  const kind = pick(r, BROKEN_KINDS.posthog);
  const good = posthogEvent(ctx, rec, p, "x", seq, false, false);
  const event: Json = { ...good, event: "broken_event" };
  const props = { ...(event.properties as Json) };
  if (kind === "event_name_missing") delete event.event;
  if (kind === "distinct_id_missing") delete event.distinct_id;
  if (kind === "distinct_id_conflict") props.distinct_id = `${p.user}-other`;
  if (kind === "distinct_id_too_long") event.distinct_id = "d".repeat(300);
  if (kind === "properties_too_deep") Object.assign(props, { deep: deep(40) });
  event.properties = props;
  return { event, kind };
}

/** Where the broken events of a request sit among its good ones. */
export function brokenPositions(seed: string, rec: ReqRecord): number[] {
  const good = rec.e?.[1] ?? 0;
  const broken = rec.x?.[1] ?? 0;
  const r = rngFor(seed, "slots", rec.id);
  const positions: number[] = [];
  for (let i = 0; i < broken; i++) positions.push(Math.floor(r() * (good + i + 1)));
  return positions;
}

// --- envelopes ---------------------------------------------------------------------------------

/** The events of a request in send order (good events with broken ones slotted in). */
export function requestEvents(ctx: PayloadContext, rec: ReqRecord): Json[] {
  const p = person(ctx, rec);
  const protocol = protocolOf(rec.profile);
  const make = protocol === "segment" ? segmentEvent : posthogEvent;
  const ident = new Set(rec.ident ?? []);
  const events: Json[] = [];
  const pushRange = (lane: "e" | "p" | "f", range: readonly [number, number] | undefined) => {
    if (!range) return;
    for (let i = 0; i < range[1]; i++) {
      events.push(make(ctx, rec, p, lane, range[0] + i, ident.has(i), lane === "p"));
    }
  };
  pushRange("e", rec.e);
  pushRange("p", rec.p);
  pushRange("f", rec.f);
  if (rec.x && rec.x[1] > 0) {
    const positions = brokenPositions(ctx.seed, rec);
    for (let i = 0; i < rec.x[1]; i++) {
      events.splice(positions[i] as number, 0, brokenEvent(ctx, rec, p, rec.x[0] + i).event);
    }
  }
  return events;
}

/**
 * Well-formed events for a seq range of any lane. Fault requests use it for lane `x`: the events
 * are valid, and must still be absent because the whole request is refused.
 */
export function laneEvents(
  ctx: PayloadContext,
  rec: ReqRecord,
  lane: "e" | "p" | "x" | "f",
  range: readonly [number, number],
): Json[] {
  const p = person(ctx, rec);
  const make = protocolOf(rec.profile) === "segment" ? segmentEvent : posthogEvent;
  return Array.from({ length: range[1] }, (_, i) =>
    make(ctx, rec, p, lane, range[0] + i, false, false),
  );
}

/** Wraps events in the profile's batch envelope. */
export function envelope(
  profile: Profile,
  events: readonly unknown[],
  writeKey: string,
  sentAt: Date,
): Json {
  switch (profile) {
    case "segment-rn":
    case "segment-py":
      return { batch: events, sentAt: sentAt.toISOString(), writeKey };
    case "posthog-rn":
      return { api_key: writeKey, batch: events, sent_at: sentAt.toISOString() };
    case "posthog-py":
      return {
        batch: events,
        historical_migration: false,
        sent_at: sentAt.toISOString(),
        api_key: writeKey,
      };
  }
}

export function profileHeaders(profile: Profile, writeKey: string, gzip: boolean): Json {
  const headers: Record<string, string> = {};
  switch (profile) {
    case "segment-rn":
      headers["content-type"] = "application/json; charset=utf-8";
      break;
    case "segment-py":
      headers["content-type"] = "application/json";
      headers["user-agent"] = `analytics-python/${SEGMENT_PY_VERSION}`;
      headers.authorization = `Basic ${Buffer.from(`${writeKey}:`).toString("base64")}`;
      break;
    case "posthog-rn":
      headers["content-type"] = "application/json";
      headers["user-agent"] = `posthog-react-native/${POSTHOG_RN_VERSION}`;
      break;
    case "posthog-py":
      headers["content-type"] = "application/json";
      headers["user-agent"] = `posthog-python/${POSTHOG_PY_VERSION}`;
      break;
  }
  if (gzip) headers["content-encoding"] = "gzip";
  return headers;
}

export function encodeBody(json: unknown, gzip: boolean): { body: Uint8Array; rawBytes: number } {
  const raw = Buffer.from(JSON.stringify(json), "utf8");
  return { body: gzip ? gzipSync(raw) : raw, rawBytes: raw.byteLength };
}

/** The full HTTP request for a traffic, probe or schema-violation record. */
export function buildRequest(ctx: PayloadContext, rec: ReqRecord, sentAt: Date): BuiltRequest {
  const events = requestEvents(ctx, rec);
  const { body, rawBytes } = encodeBody(
    envelope(rec.profile, events, ctx.writeKey, sentAt),
    rec.gzip,
  );
  return {
    method: "POST",
    path: PROFILE_PATHS[rec.profile],
    headers: profileHeaders(rec.profile, ctx.writeKey, rec.gzip) as Record<string, string>,
    body,
    rawBytes,
  };
}
