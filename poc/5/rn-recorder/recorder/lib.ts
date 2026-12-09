/**
 * Manifest-driven helpers shared by the RN recorder, post-processor, and self-test (H2b, §8).
 *
 * Classification, decoding, wire-event extraction, key discovery, and fake keys all come from
 * `@hapsu/harness/protocols` and `harness/credentials.json`. No protocol names are hardcoded.
 */
import { gunzipSync, gzipSync } from "node:zlib";
import {
  allCredentialValues,
  type DecodedRequest,
  type Format2FixtureFile,
  type ProtocolHarness,
  type RawRequest as WireRawRequest,
} from "../../../../harness/core/index.ts";
import credentials from "../../../../harness/credentials.json" with { type: "json" };
import { BUILTIN_PROTOCOLS } from "../../../../harness/protocols/index.ts";

export type Sdk = string;
export type Platform = "android" | "ios";

/**
 * Fake keys built dynamically from registered protocol manifests and `harness/credentials.json`.
 * Keeps `<protocol>` and `<protocol>Personal` entries for backwards compatibility without
 * naming any protocol here.
 */
export const FAKE_KEYS: Record<string, string> = (() => {
  const out: Record<string, string> = {};
  for (const manifest of BUILTIN_PROTOCOLS) {
    const preferred =
      manifest.wire.fakeKeys["rn-ios"] ??
      manifest.wire.fakeKeys["rn-android"] ??
      Object.values(manifest.wire.fakeKeys)[0];
    if (preferred) out[manifest.protocol] = preferred;
  }
  if (credentials.personalKeys) {
    for (const [proto, list] of Object.entries(credentials.personalKeys)) {
      if (list[0]) out[`${proto}Personal`] = list[0];
    }
  }
  return out;
})();

const ALL_FAKES = new Set<string>([
  ...Object.values(FAKE_KEYS),
  ...allCredentialValues(credentials),
  ...BUILTIN_PROTOCOLS.flatMap((m) => Object.values(m.wire.fakeKeys)),
]);

/** Prefix of the recorder's own control API; never recorded as SDK traffic. */
export const CONTROL_PREFIX = "/_rec/";

export type RouteKind = "ingest" | "aux" | "other";

export interface ClassifiedRequest {
  readonly sdk: Sdk | null;
  readonly kind: RouteKind;
  readonly manifest: ProtocolHarness | null;
}

/** Classifies a request against every registered protocol manifest (§6.1, §6.5). */
export function classifyRequest(
  method: string,
  path: string,
  query = "",
  headers: Record<string, string> = {},
): ClassifiedRequest {
  const rawReq: WireRawRequest = {
    method: method.toUpperCase(),
    path,
    query,
    headers,
    body: null,
  };
  for (const manifest of BUILTIN_PROTOCOLS) {
    const result = manifest.wire.classify(rawReq);
    if (result.kind !== "unknown") {
      return { sdk: manifest.protocol, kind: result.kind, manifest };
    }
  }
  return { sdk: null, kind: "other", manifest: null };
}

/** Which protocol manifest claims a request, and whether it is ingest, aux, or other. */
export function classifyPath(
  method: string,
  path: string,
  query = "",
  headers: Record<string, string> = {},
): { sdk: Sdk | null; kind: RouteKind } {
  const { sdk, kind } = classifyRequest(method, path, query, headers);
  return { sdk, kind };
}

// ---------------------------------------------------------------------------------------------
// Key discovery, fail-closed verification, and legacy key replacement.

export interface KeyRewrite {
  /** Distinct real key values found and replaced (never written anywhere). */
  replacedCount: number;
  /** Where keys were found (manifest-derived). */
  locations: string[];
}

function fakeFor(sdk: Sdk | null, authHeader: string | undefined, value: string): string {
  if (sdk !== null) {
    const bearer = authHeader ? /^Bearer\s+(.+)$/i.exec(authHeader.trim())?.[1] : undefined;
    if (bearer === value && FAKE_KEYS[`${sdk}Personal`]) {
      return FAKE_KEYS[`${sdk}Personal`] as string;
    }
    if (FAKE_KEYS[sdk]) return FAKE_KEYS[sdk] as string;
  }
  return Object.values(FAKE_KEYS)[0] ?? "FAKE_KEY";
}

function decodeBasicUser(value: string): string | null {
  const match = /^Basic\s+(.+)$/i.exec(value.trim());
  if (!match?.[1]) return null;
  try {
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    const user = decoded.split(":")[0] ?? "";
    return user === "" ? null : user;
  } catch {
    return null;
  }
}

export interface RawRequest {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  /** Bytes as they came off the wire (possibly gzip). */
  wire: Buffer;
}

export interface RewrittenRequest extends RawRequest {
  /** Decompressed body as UTF-8, or null for an empty or undecodable body. */
  bodyText: string | null;
  gzip: boolean;
  /** True when `wire` differs from what the SDK sent because a key was replaced. */
  wireRewritten: boolean;
  keys: KeyRewrite;
}

export function decodeBody(wire: Buffer, encoding: string | undefined): string | null {
  if (wire.length === 0) return null;
  try {
    const isGzip =
      encoding?.toLowerCase() === "gzip" ||
      (wire.length >= 2 && wire[0] === 0x1f && wire[1] === 0x8b);
    const bytes = isGzip ? gunzipSync(wire) : wire;
    return bytes.toString("utf8");
  } catch {
    return null;
  }
}

function syncDecodedRequest(bodyText: string | null): DecodedRequest {
  if (bodyText === null) return { text: null, json: null };
  try {
    return { text: bodyText, json: JSON.parse(bodyText) };
  } catch {
    return { text: bodyText, json: null };
  }
}

function toWireRequest(raw: RawRequest): WireRawRequest {
  return {
    method: raw.method.toUpperCase(),
    path: raw.path,
    query: raw.query,
    headers: raw.headers,
    body: raw.wire.length > 0 ? new Uint8Array(raw.wire) : null,
  };
}

/**
 * Fail-closed key check via `manifest.wire.{decode,findKeys}` (§6.1).
 * Returns any discovered key value that is NOT listed in `ALL_FAKES` / `manifest.wire.fakeKeys`.
 */
export async function findUnlistedKeys(
  raw: RawRequest,
  manifest: ProtocolHarness | null,
): Promise<{
  readonly decoded: DecodedRequest;
  readonly foundKeys: readonly string[];
  readonly unlistedKeys: readonly string[];
}> {
  const wireReq = toWireRequest(raw);
  const found = new Set<string>();
  let decoded: DecodedRequest;

  if (manifest) {
    decoded = await manifest.wire.decode(wireReq);
    for (const k of manifest.wire.findKeys(decoded, wireReq)) found.add(k);
  } else {
    // Unclassified route (B3): fail closed by scanning through every registered manifest's
    // decoder/findKeys plus generic Basic/Bearer Authorization credentials.
    const bodyText = decodeBody(raw.wire, raw.headers["content-encoding"]);
    decoded = syncDecodedRequest(bodyText);
    for (const m of BUILTIN_PROTOCOLS) {
      const mDecoded = await m.wire.decode(wireReq);
      for (const k of m.wire.findKeys(mDecoded, wireReq)) found.add(k);
    }
    const auth = raw.headers.authorization;
    if (auth) {
      const basicUser = decodeBasicUser(auth);
      if (basicUser) found.add(basicUser);
      const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim())?.[1];
      if (bearer) found.add(bearer);
    }
  }

  const allowed = new Set<string>([
    ...ALL_FAKES,
    ...(manifest ? Object.values(manifest.wire.fakeKeys) : []),
  ]);
  const foundKeys = [...found];
  const unlistedKeys = foundKeys.filter((k) => !allowed.has(k));
  return { decoded, foundKeys, unlistedKeys };
}

/**
 * Manifest-driven key replacement (kept for PoC 5 selftest compatibility; new Format 2
 * recordings use `findUnlistedKeys` fail-closed instead).
 * Discovers keys strictly via `manifest.wire.findKeys` (zero hardcoded field or protocol names).
 */
export function rewriteKeys(raw: RawRequest): RewrittenRequest {
  const { sdk, manifest } = classifyRequest(raw.method, raw.path, raw.query, raw.headers);
  const encoding = raw.headers["content-encoding"];
  const gzip =
    encoding?.toLowerCase() === "gzip" ||
    (raw.wire.length >= 2 && raw.wire[0] === 0x1f && raw.wire[1] === 0x8b);
  const bodyText = decodeBody(raw.wire, encoding);
  const decoded = syncDecodedRequest(bodyText);
  const wireReq = toWireRequest(raw);

  const candidates = new Set<string>();
  if (manifest) {
    for (const k of manifest.wire.findKeys(decoded, wireReq)) candidates.add(k);
  } else {
    for (const m of BUILTIN_PROTOCOLS) {
      for (const k of m.wire.findKeys(decoded, wireReq)) candidates.add(k);
    }
  }

  const found = new Map<string, string>();
  const locations: string[] = [];
  for (const key of candidates) {
    if (!key || ALL_FAKES.has(key)) continue;
    if (!found.has(key)) {
      found.set(key, fakeFor(sdk, raw.headers.authorization, key));
    }
    locations.push("manifest.findKeys");
  }

  if (found.size === 0) {
    return {
      ...raw,
      bodyText,
      gzip,
      wireRewritten: false,
      keys: { replacedCount: 0, locations: [] },
    };
  }

  const replaceAll = (text: string): string => {
    let out = text;
    for (const [real, fake] of found) {
      out = out.split(real).join(fake);
      const encoded = encodeURIComponent(real);
      if (encoded !== real) out = out.split(encoded).join(fake);
    }
    return out;
  };
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw.headers)) {
    if (name.toLowerCase() === "authorization") {
      const user = decodeBasicUser(value);
      if (user !== null && found.has(user)) {
        headers[name] = `Basic ${Buffer.from(`${found.get(user)}:`).toString("base64")}`;
        continue;
      }
    }
    headers[name] = replaceAll(value);
  }
  const newBody = bodyText === null ? null : replaceAll(bodyText);
  let wire = raw.wire;
  if (newBody !== null && newBody !== bodyText) {
    const plain = Buffer.from(newBody, "utf8");
    wire = gzip ? gzipSync(plain) : plain;
  }
  return {
    method: raw.method,
    path: replaceAll(raw.path),
    query: replaceAll(raw.query),
    headers,
    wire,
    bodyText: newBody,
    gzip,
    wireRewritten: wire !== raw.wire,
    keys: { replacedCount: found.size, locations },
  };
}

// ---------------------------------------------------------------------------------------------
// Body inspection (manifest-driven).

export interface BatchInfo {
  /** Number of wire events in the request, or null when the request is not an ingest event batch. */
  events: number | null;
  /** Event IDs extracted via `manifest.wire.events`, in order. */
  eventIds: string[];
  /** Event names extracted via `manifest.wire.events`, in order. */
  eventNames: string[];
  /** IDs of the sample app's probe events (`hapsu_probe`). */
  probeIds: string[];
  /** OS name the payload reports, for platform attribution. */
  osName: string | null;
}

function extractOsAndProbes(json: unknown): { probeIds: string[]; osName: string | null } {
  const probeIds: string[] = [];
  let osName: string | null = null;
  if (!json || typeof json !== "object") return { probeIds, osName };
  const list = Array.isArray(json)
    ? json
    : Array.isArray((json as { batch?: unknown }).batch)
      ? (json as { batch: unknown[] }).batch
      : [json];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const e = raw as Record<string, unknown>;
    const props = (e.properties ?? {}) as Record<string, unknown>;
    const context = (e.context ?? {}) as { os?: { name?: unknown } };
    const id = e.messageId ?? e.uuid ?? props.$insert_id;
    if (e.event === "hapsu_probe" && typeof id === "string") probeIds.push(id);
    const os = context.os?.name ?? props.$os_name ?? props.$os;
    if (osName === null && typeof os === "string") osName = os;
  }
  return { probeIds, osName };
}

/**
 * Extracts recorder correlation IDs from decoded wire events, preferring canonical `id` and
 * falling back to transport-only `correlationId` when a wire record has no canonical event_id.
 */
export function extractRecorderEventIds(
  wireEvents: readonly {
    readonly id?: string | undefined;
    readonly correlationId?: string | undefined;
  }[],
): string[] {
  return wireEvents
    .map((e) => e.id ?? e.correlationId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

/** Manifest-driven async inspection: decodes via `manifest.wire.decode` & extracts events via `manifest.wire.events`. */
export async function inspectRequestWithManifest(
  raw: RawRequest,
  manifest: ProtocolHarness | null,
  routeKind: RouteKind,
): Promise<{ decoded: DecodedRequest; info: BatchInfo }> {
  const wireReq = toWireRequest(raw);
  const decoded = manifest
    ? await manifest.wire.decode(wireReq)
    : syncDecodedRequest(decodeBody(raw.wire, raw.headers["content-encoding"]));
  const { probeIds, osName } = extractOsAndProbes(decoded.json);
  if (!manifest || routeKind !== "ingest") {
    return {
      decoded,
      info: { events: null, eventIds: [], eventNames: [], probeIds, osName },
    };
  }
  const wireEvents = manifest.wire.events(decoded, wireReq);
  const eventIds = extractRecorderEventIds(wireEvents);
  const eventNames = wireEvents.map((e) => e.name ?? (e.kind ? `(${e.kind})` : "?"));
  return {
    decoded,
    info: {
      events: wireEvents.length,
      eventIds,
      eventNames,
      probeIds,
      osName,
    },
  };
}

export function platformFromOs(os: string | null | undefined): Platform | null {
  if (!os) return null;
  const v = os.toLowerCase();
  if (v.includes("android")) return "android";
  if (v === "ios" || v === "ipados" || v.includes("iphone")) return "ios";
  return null;
}

export function platformFromUserAgent(ua: string | undefined): Platform | null {
  if (!ua) return null;
  if (/okhttp|android/i.test(ua)) return "android";
  if (/CFNetwork|Darwin|iPhone|iOS/i.test(ua)) return "ios";
  return null;
}

// ---------------------------------------------------------------------------------------------
// Scripted answers.

export interface PlanStep {
  /** Status to answer instead of forwarding. Absent with `action: "drop"`. */
  status?: number;
  /** `Retry-After` header value in seconds. */
  retryAfter?: number;
  /** Optional custom response body (JSON value or string) instead of the default error object. */
  body?: unknown;
  /** Optional delay in milliseconds before answering or dropping. */
  delayMs?: number;
  /** How many matching requests this step answers; -1 = every one until cleared. */
  times: number;
  /** Which SDK's requests it applies to. */
  sdk: Sdk | "both";
  /** Which routes: event uploads only (default) or every SDK route. */
  routes: "ingest" | "all";
  /** "answer" (default) or "drop": close the connection without an answer (network error). */
  action?: "answer" | "drop";
}

/** The Worker's own error codes per status, so a scripted answer looks like a real one. */
export const ERROR_CODE_FOR_STATUS: Record<number, string> = {
  400: "malformed_body",
  401: "unknown_write_key",
  413: "too_many_events",
  415: "unsupported_encoding",
  429: "rate_limited",
  500: "internal_error",
  503: "send_failed",
};

export function planMatches(step: PlanStep, sdk: Sdk | null, kind: RouteKind): boolean {
  if (step.times === 0 || sdk === null) return false;
  if (step.sdk !== "both" && step.sdk !== sdk) return false;
  if (step.routes === "ingest" && kind !== "ingest") return false;
  return kind !== "other";
}

/** Takes the first matching step and counts it down; returns null to forward. */
export function takeStep(plan: PlanStep[], sdk: Sdk | null, kind: RouteKind): PlanStep | null {
  for (const [i, step] of plan.entries()) {
    if (!planMatches(step, sdk, kind)) continue;
    if (step.times > 0) step.times -= 1;
    if (step.times === 0) plan.splice(i, 1);
    return { ...step };
  }
  return null;
}

export function scriptedResponse(step: PlanStep): {
  status: number;
  headers: Record<string, string>;
  body: string;
} {
  const status = step.status ?? 503;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (step.retryAfter !== undefined) headers["retry-after"] = String(step.retryAfter);
  const body =
    status === 204
      ? ""
      : step.body !== undefined
        ? typeof step.body === "string"
          ? step.body
          : JSON.stringify(step.body)
        : JSON.stringify({ error: ERROR_CODE_FOR_STATUS[status] ?? "error" });
  return {
    status,
    headers,
    body,
  };
}

// ---------------------------------------------------------------------------------------------
// Attempt numbering: how many times the SDK has sent this batch.

export class AttemptCounter {
  private readonly seen = new Map<string, number>();
  private readonly noIds = new Map<string, number>();

  next(sdk: Sdk | null, method: string, path: string, eventIds: string[]): number {
    if (eventIds.length === 0) {
      const key = `${sdk}:${method}:${path}`;
      const n = (this.noIds.get(key) ?? 0) + 1;
      this.noIds.set(key, n);
      return n;
    }
    let max = 0;
    for (const id of eventIds) max = Math.max(max, this.seen.get(`${sdk}:${id}`) ?? 0);
    for (const id of eventIds) {
      const key = `${sdk}:${id}`;
      this.seen.set(key, (this.seen.get(key) ?? 0) + 1);
    }
    return max + 1;
  }
}

/** Headers dropped from fixtures: per-connection or recomputed on replay. */
export const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);

/** Allowlisted headers kept in recorded fixtures (never cookies, §7.1). */
export const ADAPTER_FIXTURE_HEADERS = [
  "content-type",
  "content-encoding",
  "user-agent",
  "authorization",
  "if-none-match",
];

/** Backwards-compat export for untouched PoC 5 postprocess.ts. */
export const POSTHOG_FIXTURE_HEADERS = ADAPTER_FIXTURE_HEADERS;

/** Filters request headers to the §7.1 allowlist (+ manifest recordedHeaders; never cookies). */
export function filterFixtureRequestHeaders(
  headers: Readonly<Record<string, string>>,
  manifest?: ProtocolHarness | null,
): Record<string, string> {
  const allowed = new Set<string>([
    ...ADAPTER_FIXTURE_HEADERS,
    "x-retry-count",
    ...(manifest?.wire.recordedHeaders ?? []).map((h) => h.toLowerCase()),
  ]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (allowed.has(lower)) out[lower] = v;
  }
  return out;
}

/** Filters observed response headers by dropping hop-by-hop connection headers. */
export function filterFixtureResponseHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (!HOP_BY_HOP.has(lower)) out[lower] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Shared Format 2 fixture builder for BOTH live RN `recorder.ts` and `postprocess.ts` (§7.1).
 * Guarantees identical allowlisted request headers (no cookies), upstream labeling, and observed
 * response headers across both writers.
 */
export function buildRnFormat2Fixture(args: {
  readonly scenario: string;
  readonly seq: number;
  readonly upstream: "stub" | "worker";
  readonly sender: Format2FixtureFile["sender"];
  readonly receivedAt: string;
  readonly clientIp?: string | undefined;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly bodyBase64: string;
  readonly bodyText: string | null;
  readonly status: number;
  readonly responseHeaders?: Readonly<Record<string, string>> | undefined;
  readonly responseBodyText: string;
  readonly manifest?: ProtocolHarness | null | undefined;
}): Format2FixtureFile {
  const manifest =
    args.manifest ??
    BUILTIN_PROTOCOLS.find((m) =>
      m.senders.some((s) => s.id === args.sender.id || s.package === args.sender.package),
    );
  const f2Headers = filterFixtureRequestHeaders(args.requestHeaders, manifest);
  const respHeaders = filterFixtureResponseHeaders(args.responseHeaders);
  let parsedRespBody: unknown = null;
  if (args.responseBodyText.length > 0) {
    try {
      parsedRespBody = JSON.parse(args.responseBodyText);
    } catch {
      parsedRespBody = args.responseBodyText;
    }
  }
  return {
    format: 2,
    scenario: args.scenario,
    seq: args.seq,
    origin: "recorded",
    upstream: args.upstream,
    sender: args.sender,
    received_at: args.receivedAt,
    client_ip: args.clientIp ?? "192.0.2.10",
    request: {
      method: args.method,
      path: args.path,
      query: args.query,
      headers: f2Headers,
      body_base64: args.bodyBase64,
      body_text: args.bodyText,
    },
    response: {
      status: args.status,
      ...(respHeaders !== undefined ? { headers: respHeaders } : {}),
      body: parsedRespBody,
    },
  };
}
