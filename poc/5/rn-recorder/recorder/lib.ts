/**
 * Pure helpers shared by the recorder, the post-processor and the self-test: no server, no
 * file system. Everything here is deterministic so the self-test can check it directly.
 */
import { gunzipSync, gzipSync } from "node:zlib";

export type Sdk = "segment" | "posthog";
export type Platform = "android" | "ios";

/** The keys the sample app is built with, and the only keys any recording may contain. */
export const FAKE_KEYS = {
  segment: "FAKE_WRITE_KEY_rn",
  posthog: "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00",
  posthogPersonal: "phx_FAKEPERSONALKEYFAKEPERSONALKEYFAKE000000",
} as const;

/** Prefix of the recorder's own control API; never recorded as SDK traffic. */
export const CONTROL_PREFIX = "/_rec/";

export type RouteKind = "ingest" | "aux" | "other";

/** Which SDK sent a request, and whether it carries events (ingest) or is a side call. */
export function classifyPath(method: string, path: string): { sdk: Sdk | null; kind: RouteKind } {
  if (method === "POST" && path === "/v1/b") return { sdk: "segment", kind: "ingest" };
  if (method === "POST" && /^\/v1\/(batch|track|identify|screen|page|group|alias)$/.test(path)) {
    return { sdk: "segment", kind: "ingest" };
  }
  if (method === "GET" && /^\/v1\/projects\/[^/]+\/settings\/?$/.test(path)) {
    return { sdk: "segment", kind: "aux" };
  }
  if (method === "POST" && /^\/(batch|capture|e|track|engage)\/?$/.test(path)) {
    return { sdk: "posthog", kind: "ingest" };
  }
  if (/^\/(array\/[^/]+\/config|flags|decide|api\/surveys|i\/v\d+\/)/.test(path)) {
    return { sdk: "posthog", kind: "aux" };
  }
  return { sdk: null, kind: "other" };
}

// ---------------------------------------------------------------------------------------------
// Key replacement.

export interface KeyRewrite {
  /** Distinct real key values found and replaced (never written anywhere). */
  replacedCount: number;
  /** Where keys were found, e.g. "body.writeKey", "header.authorization". */
  locations: string[];
}

function fakeFor(sdk: Sdk | null, location: string): string {
  if (location === "header.authorization.bearer") return FAKE_KEYS.posthogPersonal;
  return sdk === "segment" ? FAKE_KEYS.segment : FAKE_KEYS.posthog;
}

const ALL_FAKES = new Set<string>(Object.values(FAKE_KEYS));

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
    const bytes = encoding?.toLowerCase() === "gzip" ? gunzipSync(wire) : wire;
    return bytes.toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Replaces every write key, project key and personal key in a request with the fake one for
 * its SDK: body fields (`writeKey`, `api_key`, `token`), Basic and Bearer authorization, path
 * segments (`/v1/projects/<key>/settings`, `/array/<key>/config`), query (`token`, `api_key`),
 * and any other place the same value appears. Keys that already are the fakes are kept.
 */
export function rewriteKeys(raw: RawRequest): RewrittenRequest {
  const { sdk } = classifyPath(raw.method, raw.path);
  const encoding = raw.headers["content-encoding"];
  const gzip = encoding?.toLowerCase() === "gzip";
  const bodyText = decodeBody(raw.wire, encoding);
  const found = new Map<string, string>(); // real → fake
  const locations: string[] = [];
  const note = (value: unknown, location: string) => {
    if (typeof value !== "string" || value === "" || ALL_FAKES.has(value)) return;
    if (!found.has(value)) found.set(value, fakeFor(sdk, location));
    locations.push(location);
  };

  if (bodyText !== null) {
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        note(parsed.writeKey, "body.writeKey");
        note(parsed.api_key, "body.api_key");
        note(parsed.token, "body.token");
        const batch = Array.isArray(parsed.batch) ? parsed.batch : [];
        for (const event of batch as Record<string, unknown>[]) {
          if (event && typeof event === "object") {
            note(event.writeKey, "body.batch[].writeKey");
            note(event.api_key, "body.batch[].api_key");
          }
        }
      }
    } catch {
      // Not JSON: only the generic value replacement below applies.
    }
  }
  const auth = raw.headers.authorization;
  if (auth !== undefined) {
    const user = decodeBasicUser(auth);
    if (user !== null) note(user, "header.authorization.basic");
    const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim())?.[1];
    if (bearer) note(bearer, "header.authorization.bearer");
  }
  const settings = /^\/v1\/projects\/([^/]+)\/settings/.exec(raw.path)?.[1];
  if (settings) note(decodeURIComponent(settings), "path.settings");
  const config = /^\/array\/([^/]+)\/config/.exec(raw.path)?.[1];
  if (config) note(decodeURIComponent(config), "path.array");
  const query = new URLSearchParams(raw.query);
  note(query.get("token"), "query.token");
  note(query.get("api_key"), "query.api_key");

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
    if (name === "authorization") {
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
// Body inspection.

export interface BatchInfo {
  /** Number of events in `batch`, or null when the body has no batch array. */
  events: number | null;
  /** Segment `messageId` / PostHog `uuid` of every event, in order. */
  eventIds: string[];
  /** Event names (Segment `type`/`event`, PostHog `event`), in order. */
  eventNames: string[];
  /** IDs of the sample app's probe events (`hapsu_probe`). */
  probeIds: string[];
  /** OS name the payload reports, for platform attribution. */
  osName: string | null;
}

export function inspectBody(bodyText: string | null): { json: unknown; info: BatchInfo } {
  const info: BatchInfo = {
    events: null,
    eventIds: [],
    eventNames: [],
    probeIds: [],
    osName: null,
  };
  if (bodyText === null) return { json: null, info };
  let json: unknown = null;
  try {
    json = JSON.parse(bodyText);
  } catch {
    return { json: null, info };
  }
  const batch = (json as { batch?: unknown })?.batch;
  if (!Array.isArray(batch)) return { json, info };
  info.events = batch.length;
  for (const raw of batch) {
    const e = (raw ?? {}) as Record<string, unknown>;
    const props = (e.properties ?? {}) as Record<string, unknown>;
    const context = (e.context ?? {}) as { os?: { name?: unknown } };
    const id = e.messageId ?? e.uuid;
    if (typeof id === "string") info.eventIds.push(id);
    const name =
      typeof e.event === "string" ? e.event : typeof e.type === "string" ? `(${e.type})` : "?";
    info.eventNames.push(name);
    if (e.event === "hapsu_probe" && typeof id === "string") info.probeIds.push(id);
    const os = context.os?.name ?? props.$os_name ?? props.$os;
    if (info.osName === null && typeof os === "string") info.osName = os;
  }
  return { json, info };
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
  return {
    status,
    headers,
    body: JSON.stringify({ error: ERROR_CODE_FOR_STATUS[status] ?? "error" }),
  };
}

// ---------------------------------------------------------------------------------------------
// Attempt numbering: how many times the SDK has sent this batch.

/**
 * Keeps, per SDK, how often each event ID was sent. A request's attempt number is one more than
 * the highest count among its events, so a resend of a whole batch, of part of it, or of it
 * merged with new events all count as a further attempt.
 */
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

/** Headers kept in PostHog fixtures (fixtures/posthog/README.md: "the headers an adapter reads"). */
export const POSTHOG_FIXTURE_HEADERS = [
  "content-type",
  "content-encoding",
  "user-agent",
  "authorization",
  "if-none-match",
];
