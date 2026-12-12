import {
  cleanString,
  coerceJsonObject,
  deriveIdentityEdge,
  type EventKind,
  isSharedDistinctId,
  JSON_MAX_BYTES,
  NORMALIZATION_VERSION,
  normalizeEventKind,
  normalizeId,
  normalizeOsName,
  replaceInvalidCharacters,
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
} from "../hygiene.ts";
import type {
  NormalizeContext,
  NormalizeResult,
  PrivacySettings,
  RejectedEvent,
} from "../types.ts";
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

/** True when `value` is a string with at least one non-whitespace character after cleaning. */
function hasNonEmptyString(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const cleaned = cleanString(value);
  return cleaned !== null && cleaned.trim().length > 0;
}

function field(object: unknown, name: string): unknown {
  return isRecord(object) ? object[name] : undefined;
}

function nested(object: Json, key: string, name: string): unknown {
  return field(object[key], name);
}

export { countryCode } from "../hygiene.ts";

const encoder = new TextEncoder();

/**
 * Context keys a client's value never reaches a row through: repeated `traits` are dropped,
 * `hapsu` is Hapsu's own, and `ip` is validated and put back separately. They are taken out
 * before a context is measured, so a large one never rejects an event.
 */
const UNSTORED_CONTEXT_KEYS = ["traits", "hapsu", "ip"] as const;

const PAGE_FIELDS = ["url", "path", "search", "title", "referrer"] as const;

/**
 * Bytes of one member, `"key":value,`, of a cleaned object's JSON. A string over the limit on
 * its own is not serialized: any size over the limit rejects the event alike.
 */
function memberBytes(key: string, value: unknown): number {
  if (typeof value === "string" && value.length > JSON_MAX_BYTES) return value.length;
  return encoder.encode(`${JSON.stringify(key)}:${JSON.stringify(value)},`).byteLength;
}

function membersBytes(object: Json): number {
  let bytes = 0;
  for (const [key, value] of Object.entries(object)) bytes += memberBytes(key, value);
  return bytes;
}

/** The parts of a page URL that `resolvePage` works with, in the URL parser's spelling. */
interface PageAddress {
  readonly origin: string;
  readonly pathname: string;
  readonly search: string;
}

/** The address `url` names when it is an absolute http(s) URL, else null. */
function pageAddress(url: unknown): PageAddress | null {
  if (typeof url !== "string") return null;
  try {
    const { protocol, origin, pathname, search } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? { origin, pathname, search } : null;
  } catch {
    return null;
  }
}

/** A `context.page` split into what `resolvePage` reads and the rest, which it only keeps. */
interface PageParts {
  readonly fields: Json;
  /** `memberBytes` of every key of `fields`. */
  readonly fieldSizes: ReadonlyMap<string, number>;
  readonly rest: Json;
  readonly restBytes: number;
  /** `pageAddress` of `fields.url`, parsed on the first call only. */
  address(): PageAddress | null;
}

function pageParts(page: unknown): PageParts {
  const fields: Json = {};
  const fieldSizes = new Map<string, number>();
  const rest: Json = isRecord(page) ? { ...page } : {};
  for (const field of PAGE_FIELDS) {
    if (!Object.hasOwn(rest, field)) continue;
    fields[field] = rest[field];
    fieldSizes.set(field, memberBytes(field, rest[field]));
    delete rest[field];
  }
  let address: PageAddress | null | undefined;
  return {
    fields,
    fieldSizes,
    rest,
    restBytes: membersBytes(rest),
    address: () => {
      if (address === undefined) address = pageAddress(fields.url);
      return address;
    },
  };
}

/** JSON bytes of a page's members once `resolved` replaced its fields; kept ones are known. */
function pageMembersBytes(page: PageParts, resolved: Json): number {
  let bytes = page.restBytes;
  for (const [key, value] of Object.entries(resolved)) {
    const known = value === page.fields[key] ? page.fieldSizes.get(key) : undefined;
    bytes += known ?? memberBytes(key, value);
  }
  return bytes;
}

/** Longer than any library or OS name the sender rules know. */
const KNOWN_NAME_MAX_LENGTH = 64;

/** A name for `classifyLibrary`: one too long to be known counts as absent, like any unknown. */
function classifiable(name: string | null): string | null {
  const trimmed = name?.trim() ?? "";
  return trimmed.length > KNOWN_NAME_MAX_LENGTH ? null : trimmed;
}

/** What a context says about its sender, each part read from one of its keys. */
interface SenderFacts {
  readonly library: { readonly name: string | null; readonly classifiable: string | null };
  readonly os: { readonly name: string | null; readonly classifiable: string | null };
  readonly hasDeviceIdentity: boolean;
}

/** The sender facts of `context`; a key it does not have is taken from `inherited`. */
function senderFacts(context: Json, inherited?: SenderFacts): SenderFacts {
  const named = (name: string | null) => ({ name, classifiable: classifiable(name) });
  const { library, os, device } = context;
  const kept = (key: string) => (Object.hasOwn(context, key) ? undefined : inherited);
  return {
    library: kept("library")?.library ?? named(text(field(library, "name"))),
    os: kept("os")?.os ?? named(normalizeOsName(text(field(os, "name")))),
    hasDeviceIdentity:
      kept("device")?.hasDeviceIdentity ??
      (hasNonEmptyString(field(device, "model")) || hasNonEmptyString(field(device, "id"))),
  };
}

/** The batch-level `context`, checked, cleaned and measured once for all messages. */
export type SharedContext =
  | {
      readonly ok: true;
      /** Cleaned, without `page`, `ip` and the keys that are never stored. */
      readonly value: Readonly<Json>;
      /** `memberBytes` of every key of `value`, and their sum. */
      readonly sizes: ReadonlyMap<string, number>;
      readonly bytes: number;
      readonly page: PageParts;
      readonly sender: SenderFacts;
      /** The batch context's `ip` when it is a valid address. */
      readonly ip: string | null;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Checks the batch-level `context` once. Up to 1,000 messages share it, and a message that is
 * rejected counts toward neither the output cap nor the quota, so no work proportional to the
 * shared context may be done for a message before it is known to be accepted. A few KB of gzip
 * would otherwise cost many seconds of CPU.
 */
export function prepareSharedContext(batchContext: SegmentPayload["batchContext"]): SharedContext {
  const stored: Json = { ...batchContext };
  dropKeys(stored, UNSTORED_CONTEXT_KEYS);
  const checked = coerceJsonObject(stored);
  if (checked.status === "quarantine") {
    return { ok: false, reason: `segment.context_${checked.reason}` };
  }
  const value = checked.status === "ok" ? checked.value : {};
  const page = pageParts(value.page);
  delete value.page;
  const sizes = new Map<string, number>();
  let bytes = 0;
  for (const [key, item] of Object.entries(value)) {
    const size = memberBytes(key, item);
    sizes.set(key, size);
    bytes += size;
  }
  const ip = ipAddress(batchContext?.ip);
  return { ok: true, value, sizes, bytes, page, sender: senderFacts(value), ip };
}

/**
 * The one page an event is on, from `context.page` and, on a page call, the call's own
 * properties (analytics.js sends both, identical; a server or a virtual page view states only
 * the properties). Only the page's own fields (`PAGE_FIELDS`); empty when there are none.
 *
 * A page call's own field wins when it is a usable string: any other type is ignored, an
 * empty `url` or `path` is ignored (they have no empty form), and so is a `path` that does
 * not start with "/". A path is a path: anything from a "?" or "#" on is not part of it. An
 * empty `search`, `title` or `referrer` is a statement ("none").
 *
 * The URL is the page's address, and what the call states is made to agree with it:
 * 1. the address is the call's own `url`, else the context's;
 * 2. if the call states a `path` the address does not already have, the address moves to that
 *    path (a virtual page view) and loses its query, which belonged to the page left behind;
 * 3. if the call states a `search` the address does not already have, that becomes its query;
 * 4. a `path` the call states is stored as the address has it, in the URL parser's spelling.
 * An address that already says what the call states is kept exactly as sent, byte for byte.
 * One the call moves or re-queries is rewritten by the URL parser (never by joining text)
 * without credentials or fragment.
 *
 * What this does not do: fields the call does not state are kept as the SDK reported them,
 * even where the SDK's own `path` or `search` differs from its `url` (analytics.js reports a
 * canonical link's URL beside the browser's real query). `search` is stored in the client's
 * spelling. An address that is not an absolute http(s) URL cannot be edited: a call that
 * moves the path leaves no URL rather than a wrong one, and a `search` stated beside such an
 * address is stored without touching it. The page columns, not these fields, are the
 * normalized page: they come from the address alone.
 */
function resolvePage(kind: EventKind, properties: unknown, contextPage: PageParts): Json {
  const page: Json = { ...contextPage.fields };
  if (kind === "page" && isRecord(properties)) {
    const own: Partial<Record<(typeof PAGE_FIELDS)[number], string>> = {};
    for (const field of PAGE_FIELDS) {
      const value = properties[field];
      // Cleaned here: the context this is compared with and written into already is.
      if (typeof value === "string") own[field] = replaceInvalidCharacters(value);
    }
    if (own.url === "") delete own.url;
    if (own.path !== undefined) {
      const path = own.path.replace(/[?#].*$/s, "");
      if (path.startsWith("/")) own.path = path;
      else delete own.path;
    }

    // 1. The address.
    if (own.url !== undefined && own.url !== page.url) {
      page.url = own.url;
      delete page.path;
      delete page.search;
    }
    for (const field of ["title", "referrer"] as const) {
      if (own[field] !== undefined) page[field] = own[field];
    }
    // 2-4. Path and query, through the parsed address when there is one. Nothing to
    // do, and no URL to parse, when the call states neither.
    if (own.path !== undefined || own.search !== undefined) {
      const address =
        page.url === contextPage.fields.url ? contextPage.address() : pageAddress(page.url);
      if (address === null) {
        if (own.path !== undefined && own.path !== page.path) {
          page.path = own.path;
          delete page.url;
          delete page.search;
        }
        if (own.search !== undefined) page.search = own.search;
      } else {
        // What the call asks for is worked out on the bare origin, and applied only where it
        // differs: assigning a part it already has can still respell the address ("/page?"
        // loses its "?"). Nothing here parses the context's address again.
        const wanted = new URL(address.origin);
        if (own.path !== undefined) wanted.pathname = own.path;
        const pathname = own.path !== undefined ? wanted.pathname : address.pathname;
        const moved = pathname !== address.pathname;
        if (own.search !== undefined) wanted.search = own.search;
        const requeried = own.search !== undefined && wanted.search !== address.search;
        if (moved || requeried) {
          // The query as the parser writes it, which keeps a lone "?" that `search` hides.
          const query = wanted.href.indexOf("?");
          const search = query === -1 ? "" : wanted.href.slice(query);
          page.url = `${address.origin}${pathname}${search}`;
        }
        if (own.path !== undefined) page.path = pathname;
        if (own.search !== undefined) page.search = own.search;
        else if (moved) delete page.search;
      }
    }
  }
  // analytics.js sends `referrer: ""` for a direct visit. Absent means "no referrer" in both
  // protocols, so the empty string is not kept.
  if (page.referrer === "") delete page.referrer;
  return page;
}

/**
 * Applies the deployment's privacy settings to the stored JSON of one row, in place. It
 * covers the fields Segment's SDKs write: `context.userAgent` / `userAgentData`, and the page
 * in `context.page` and in a page call's own properties (which repeat it). An app's own
 * properties, traits and custom context keys are not inspected. `context.ip` is decided
 * where the context is built.
 */
function applyPrivacy(
  stored: { kind: EventKind; properties: Json; context: Json },
  privacy: PrivacySettings,
): void {
  const { kind, properties, context } = stored;
  if (!privacy.collectUserAgent) dropKeys(context, ["userAgent", "userAgentData"]);
  if (!privacy.stripUrlQuery) return;
  for (const holder of [context.page, kind === "page" ? properties : null]) {
    stripUrlKeys(holder, ["url", "referrer", "path"]);
    // `search` is nothing but the query.
    dropKeys(holder, ["search"]);
  }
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
 * A caller with several messages passes the same `shared` for all of them.
 */
export async function normalizeSegmentMessage(
  message: unknown,
  payload: SegmentPayload,
  context: NormalizeContext,
  shared: SharedContext = prepareSharedContext(payload.batchContext),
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
  // A value many visitors share (#252): stored as `shared`, never as a person's ID.
  const sharedId = isSharedDistinctId(distinctId);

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
  // A batch context that fails on its own rejects the message without being touched again.
  if (!shared.ok) return reject(shared.reason);
  const rawContext = message.context;
  const eventContext: Json = isRecord(rawContext)
    ? { ...rawContext }
    : isAbsent(rawContext)
      ? {}
      : { value: rawContext };
  // Removed here; put back below only when the deployment collects IP addresses.
  const payloadIp = Object.hasOwn(eventContext, "ip") ? ipAddress(eventContext.ip) : shared.ip;
  dropKeys(eventContext, UNSTORED_CONTEXT_KEYS);
  // Cleaned and checked for depth alone; the size limit is on the merged context below.
  const ownJson = coerceJsonObject({ ...eventContext, ...moved }, { maxBytes: Infinity });
  if (ownJson.status === "quarantine") return reject(`segment.context_${ownJson.reason}`);
  const own = ownJson.status === "ok" ? ownJson.value : {};
  const privacy = context.privacy ?? DEFAULT_PRIVACY;
  // One page per row: context.page, the page columns and the event ID all use this result.
  const contextPage = Object.hasOwn(own, "page") ? pageParts(own.page) : shared.page;
  delete own.page;
  const pageFields = resolvePage(kind, message.properties, contextPage);

  const { library, os, hasDeviceIdentity } = senderFacts(own, shared.sender);
  const libraryName = library.name;
  const osName = os.name;
  const sender = classifyLibrary(library.classifiable, {
    osName: os.classifiable,
    hasDeviceIdentity,
  });
  // What Hapsu adds. The IP the payload states (a server forwarding its user's address), else
  // the request's own for client SDK events. A server SDK's request address is its data
  // center's.
  const added: Json = {};
  if (privacy.collectIp) {
    const ip = payloadIp ?? (sender.kind === "client" ? ipAddress(context.clientIp) : null);
    if (ip !== null) added.ip = ip;
  }
  const hapsu: Json = {};
  let country: string | null = null;
  if (sender.kind === "client" && context.geo !== null) {
    country = countryCode(context.geo.country);
    const geo = geoContext(context.geo);
    if (geo !== null) hapsu.geo = geo;
  }
  if (sender.inferred) hapsu.sender_inferred = true;
  if (Object.keys(hapsu).length > 0) added.hapsu = hapsu;

  // The merged context's exact JSON size, from the sizes of its parts: what the shared context
  // holds is not read again until the message is accepted. The last member has no comma, so
  // the braces add 1 (an empty object is far from the limit).
  let contextBytes = 1 + shared.bytes + membersBytes(own) + membersBytes(added);
  for (const key of Object.keys(own)) contextBytes -= shared.sizes.get(key) ?? 0;
  const pageBytes = pageMembersBytes(contextPage, pageFields);
  if (pageBytes > 0) contextBytes += memberBytes("page", {}) - 1 + pageBytes;
  if (contextBytes > JSON_MAX_BYTES) return reject("segment.context_too_large");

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

  // Accepted: build the context. Both sides are clean, so a shallow merge is enough. Nested
  // values of the batch context are the same objects in every row, so only the top level and
  // `page`, which are new objects, may be changed.
  const finalContext: Json = { ...shared.value, ...own };
  if (pageBytes > 0) finalContext.page = { ...contextPage.rest, ...pageFields };
  Object.assign(finalContext, added);

  // Page columns, from the same page the row's context.page describes.
  const page = pageColumns({
    url: nested(finalContext, "page", "url"),
    path: nested(finalContext, "page", "path"),
    referrer: nested(finalContext, "page", "referrer"),
  });
  // What the event is about beyond its properties: the group, the other ID of an identify or
  // alias, the category of a page or screen, and the page. Part of the `h1:` ID through `about`, so two page views at one instant
  // that differ only by URL, or two group calls that differ only by group, are two events.
  const about: Json = {};
  for (const key of ["groupId", "previousId"]) {
    if (finalContext[key] !== undefined) about[key] = finalContext[key];
  }
  // The call's own top-level category, which only page and screen calls have a use for. A
  // `category` key in a client's context is ambient, like the rest of the context.
  if ((kind === "page" || kind === "screen") && moved.category !== undefined) {
    about.category = finalContext.category;
  }
  // distinct_id is the userId when there is one; the anonymous ID then only shows here.
  if (user !== null && anonymous !== null) about.anonymousId = anonymous;
  for (const key of ["url", "path"]) {
    const value = nested(finalContext, "page", key);
    if (value !== undefined) about[`page.${key}`] = value;
  }

  // platform / device columns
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
    about,
  });

  // Last, and only on what is stored: the event ID above is computed from the event as sent,
  // so no privacy setting can change one.
  applyPrivacy({ kind, properties, context: finalContext }, privacy);

  const row: EventsRow = compact({
    project_id: context.projectId,
    event_id: eventId,
    ...time.columns,
    event_kind: kind,
    event_name: eventName,
    view_name: viewName,
    ...page,
    distinct_id: distinctId,
    distinct_id_kind: sharedId ? "shared" : user !== null ? "user" : "anonymous",
    user_id: sharedId ? null : user,
    anonymous_id: sharedId || isSharedDistinctId(anonymous) ? null : anonymous,
    // The one registered Segment source of a session ID (Segment's spec has none).
    session_id: text(finalContext.sessionId),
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

  const edge = sharedId ? null : deriveIdentityEdge(row, { isServerSdk: isServer });
  // A shared ID (#252) is never one end of an identity edge.
  const sharedEdge =
    edge !== null && (isSharedDistinctId(edge.from_id) || isSharedDistinctId(edge.to_id));
  return { ok: true, row, edge: sharedEdge ? null : edge };
}

/** Normalizes every message of a request; bad messages are quarantined one at a time. */
export async function normalizeSegmentPayload(
  payload: SegmentPayload,
  context: NormalizeContext,
): Promise<NormalizeResult> {
  const events: EventsRow[] = [];
  const identityEdges: IdentityEdgesRow[] = [];
  const identityEdgeEventIndices: number[] = [];
  const rejected: RejectedEvent[] = [];
  const shared = prepareSharedContext(payload.batchContext);
  for (const [index, message] of payload.messages.entries()) {
    const outcome = await normalizeSegmentMessage(message, payload, context, shared);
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
