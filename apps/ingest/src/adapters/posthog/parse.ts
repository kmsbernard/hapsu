import { parseTimestamp } from "@hapsu/core";
import { decodeBase64Utf8 } from "../base64.ts";
import type { BodyEncoding, ParsedRequest, RequestInfo } from "../types.ts";

/** A decoded PostHog capture request: the raw events and the batch-level send timestamp. */
export interface PostHogPayload {
  /** Raw events in request order. Not validated yet: normalize quarantines them one by one. */
  readonly events: readonly unknown[];
  /**
   * Batch-level send timestamp as sent: legacy `sent_at`, or Capture v1 `PostHog-Request-Timestamp`
   * header (when valid RFC 3339 / ISO 8601) falling back to batch body `created_at`.
   */
  readonly sentAt: unknown;
  /** Set only when the top-level request explicitly passed `historical_migration: true`. */
  readonly historicalMigration?: true;
  /** True on PostHog Capture v1 routes (`/i/v1/analytics/events`, `/i/v1/ai/events`). */
  readonly captureV1?: true;
}

// `compression` query values that mean a gzip body. posthog-js sends `gzip-js`; the pinned
// SDKs (posthog-react-native 4.x, posthog-python 7.x) use the Content-Encoding header instead.
const GZIP_QUERY_VALUES = new Set(["gzip", "gzip-js"]);

// posthog-js without fetch or gzip support: the JSON is base64, normally in a form's `data`
// field. Not a compression the shell undoes; `jsonText` decodes it.
const BASE64_QUERY_VALUE = "base64";

// Property keys that may carry the project key on legacy clients (posthog-js puts it in
// `properties.token`). They are removed when they equal the request's key so it never
// reaches a row.
const KEY_PROPERTY_NAMES = ["token", "api_key", "$token"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentEncoding(request: RequestInfo): string | null {
  const value = request.headers.get("content-encoding");
  return value === null ? null : value.trim().toLowerCase();
}

/**
 * Body compression of a capture request: `Content-Encoding: gzip`, or a `compression=gzip` /
 * `compression=gzip-js` query parameter. When the request names no encoding at all the shell
 * detects it from the body: posthog-js 1.455 posts gzip bytes to `/e/` as `text/plain` with
 * neither (recorded in test/fixtures/recorded-web). A named encoding the shell cannot read is
 * taken as identity; `parse` then rejects it.
 */
export function bodyEncoding(request: RequestInfo): BodyEncoding {
  const header = contentEncoding(request);
  if (header === "gzip" || header === "x-gzip") return "gzip";
  const query = request.query.get("compression")?.trim().toLowerCase();
  if (query !== undefined && GZIP_QUERY_VALUES.has(query)) return "gzip";
  const named = (header !== null && header !== "") || (query !== undefined && query !== "");
  return named ? "identity" : "detect";
}

/**
 * Body compression of a Capture v1 request: `Content-Encoding: gzip` / `x-gzip`, otherwise
 * uncompressed (`identity`). Unlike legacy `/e/`, Capture v1 does not use `?compression=gzip-js`
 * or headerless gzip detection (spec 6.2 `6.2.posthog-v1`).
 */
export function captureV1BodyEncoding(request: RequestInfo): BodyEncoding {
  const header = contentEncoding(request);
  return header === "gzip" || header === "x-gzip" ? "gzip" : "identity";
}

function unsupportedContentEncoding(request: RequestInfo): string | null {
  const header = contentEncoding(request);
  if (
    header !== null &&
    header !== "" &&
    header !== "identity" &&
    header !== "gzip" &&
    header !== "x-gzip"
  ) {
    return "content-encoding";
  }
  return null;
}

// An encoding the shell will not have undone. Reported as `unsupported` instead of letting
// JSON parsing fail with a misleading `malformed_body`.
function unsupportedEncoding(request: RequestInfo): string | null {
  const unsupportedHeader = unsupportedContentEncoding(request);
  if (unsupportedHeader !== null) return unsupportedHeader;
  const query = request.query.get("compression")?.trim().toLowerCase();
  if (
    query !== undefined &&
    query !== "" &&
    query !== BASE64_QUERY_VALUE &&
    !GZIP_QUERY_VALUES.has(query)
  ) {
    return "compression";
  }
  return null;
}

type ParsedText =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly detail: string };

function isJsonStart(text: string): boolean {
  return text.startsWith("{") || text.startsWith("[");
}

/**
 * The `data` field of a form-encoded body, or null. Finds the one field instead of parsing the
 * whole form: this runs before the write key is checked, on a body of up to 5 MB.
 */
function formData(body: string): string | null {
  const at = body.startsWith("data=") ? 0 : body.indexOf("&data=") + 1;
  const end = body.indexOf("&", at);
  // Null when there was no such field: the slice then holds some other one.
  return new URLSearchParams(body.slice(at, end === -1 ? undefined : end)).get("data");
}

/**
 * The JSON text of a legacy capture body, decoded by content and not by `Content-Type`
 * (`sendBeacon` may post a form as `text/plain`), as the Mixpanel adapter does:
 *
 * 1. a body that starts with `{` or `[` is JSON;
 * 2. a form's `data` field is JSON when it starts with `{` or `[`, else base64 of JSON;
 * 3. with `?compression=base64`, a body that is neither is base64 of JSON.
 *
 * Every step shrinks the text, so the shell's cap on the decompressed body still bounds it.
 */
function jsonText(request: RequestInfo, body: Uint8Array): ParsedText {
  // Non-fatal decoding: invalid UTF-8 becomes U+FFFD, as the brief's string hygiene asks.
  const text = new TextDecoder().decode(body).trim();
  if (isJsonStart(text)) return { ok: true, text };
  const data = formData(text)?.trim();
  if (data !== undefined && isJsonStart(data)) return { ok: true, text: data };
  const base64 = request.query.get("compression")?.trim().toLowerCase() === BASE64_QUERY_VALUE;
  if (data === undefined && !base64) return { ok: false, detail: "body is not valid JSON" };
  // A "+" the client did not percent-encode reads as a space in a form.
  const decoded = decodeBase64Utf8(data?.replaceAll(" ", "+") ?? text);
  return decoded === null
    ? { ok: false, detail: "body is not valid base64" }
    : { ok: true, text: decoded };
}

/**
 * Extracts the project write key from `Authorization: Bearer <write_key>` (case-insensitive
 * `Bearer ` scheme, trimmed non-empty token). Used exclusively on Capture v1 routes.
 */
export function bearerWriteKey(headers: Headers): string | null {
  const raw = headers.get("authorization");
  if (raw === null) return null;
  const match = /^bearer\s+(.+)$/i.exec(raw.trim());
  if (!match?.[1]) return null;
  const token = match[1].trim();
  return token === "" ? null : token;
}

function stripKeyFromEvent(event: unknown, writeKey: string): unknown {
  if (!isRecord(event) || !isRecord(event.properties)) return event;
  const properties = event.properties;
  if (!KEY_PROPERTY_NAMES.some((name) => properties[name] === writeKey)) return event;
  const cleaned: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(properties)) {
    if (KEY_PROPERTY_NAMES.includes(name) && value === writeKey) continue;
    Object.defineProperty(cleaned, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { ...event, properties: cleaned };
}

type Shape = "batch" | "capture";

function nonBlank(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** `properties.token` of one event. */
function eventToken(event: unknown): string | null {
  return isRecord(event) && isRecord(event.properties) ? nonBlank(event.properties.token) : null;
}

/**
 * The write key of a legacy body. `api_key` decides whenever it is there, valid or not. A
 * `capture` body without one may name the project as `token`, or in its first event's
 * `properties.token` (posthog-js, and direct callers of the capture API).
 */
function legacyWriteKey(shape: Shape, body: Record<string, unknown>): string | null {
  if (shape === "batch" || Object.hasOwn(body, "api_key")) return nonBlank(body.api_key);
  return nonBlank(body.token) ?? eventToken(Array.isArray(body.batch) ? body.batch[0] : body);
}

/**
 * Decodes a capture request body (already decompressed by the shell).
 *
 * - `batch`: `{"api_key": ..., "batch": [...], "sent_at": ...}` (what both pinned SDKs send).
 * - `capture`: the same batch object, or one event object carrying `api_key` (and optionally
 *   `sent_at`) at its top level, as in the PostHog capture API, or a bare array of events.
 *
 * The body may be JSON, a form's `data` field or base64 (`jsonText`). The write key is the
 * body's `api_key`, or on `capture` a `token` (`legacyWriteKey`); a bare array has only its
 * first event's `properties.token`. It is never put in an error detail, and any
 * `properties.token` / `api_key` / `$token` equal to it is removed from the events.
 */
export function parseCaptureBody(
  shape: Shape,
  request: RequestInfo,
  body: Uint8Array,
): ParsedRequest<PostHogPayload> {
  const unsupported = unsupportedEncoding(request);
  if (unsupported !== null) {
    return {
      ok: false,
      // Never the client's own text: the detail is logged.
      error: { kind: "unsupported", detail: `unsupported ${unsupported} value` },
    };
  }

  const decoded = jsonText(request, body);
  if (!decoded.ok) {
    return { ok: false, error: { kind: "malformed_body", detail: decoded.detail } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded.text);
  } catch {
    return { ok: false, error: { kind: "malformed_body", detail: "body is not valid JSON" } };
  }
  // A bare array is a batch with no envelope.
  const envelope = shape === "capture" && Array.isArray(parsed) ? { batch: parsed } : parsed;
  if (!isRecord(envelope)) {
    return { ok: false, error: { kind: "malformed_body", detail: "body is not a JSON object" } };
  }

  const writeKey = legacyWriteKey(shape, envelope);
  if (writeKey === null) {
    const detail =
      shape === "batch" ? "body has no api_key string" : "body has no api_key or token string";
    return { ok: false, error: { kind: "missing_write_key", detail } };
  }
  const { api_key: _apiKey, ...rest } = envelope;
  // Only the request's own key: any other `token` is left as the client sent it.
  if (rest.token === writeKey) delete rest.token;

  const historicalMigration = rest.historical_migration === true;

  let events: readonly unknown[];
  if (Array.isArray(rest.batch)) {
    events = rest.batch;
  } else if (shape === "capture" && "event" in rest) {
    const { sent_at: _sentAt, historical_migration: _historicalMigration, ...event } = rest;
    events = [event];
  } else {
    const detail =
      shape === "batch" ? "body has no batch array" : "body has neither a batch array nor an event";
    return { ok: false, error: { kind: "malformed_body", detail } };
  }

  return {
    ok: true,
    writeKey,
    payload: {
      events: events.map((event) => stripKeyFromEvent(event, writeKey)),
      sentAt: rest.sent_at,
      ...(historicalMigration ? { historicalMigration: true as const } : {}),
    },
  };
}

/**
 * Decodes a PostHog Capture v1 request (`POST /i/v1/analytics/events` or `POST /i/v1/ai/events`),
 * already decompressed by the shell.
 *
 * - Authenticates exclusively via `Authorization: Bearer <write_key>` (never body `api_key`).
 * - Envelope is `{"created_at": "<RFC3339>", "batch": [ ... ]}` (optional `historical_migration`).
 * - Resolves `sentAt` from `PostHog-Request-Timestamp` when valid RFC 3339 / ISO 8601, falling
 *   back to `created_at`.
 * - Strips any `properties.token` / `api_key` / `$token` equal to the authenticated write key.
 */
export function parseCaptureV1Body(
  request: RequestInfo,
  body: Uint8Array,
): ParsedRequest<PostHogPayload> {
  const unsupported = unsupportedContentEncoding(request);
  if (unsupported !== null) {
    return {
      ok: false,
      // Never the client's own text: the detail is logged.
      error: { kind: "unsupported", detail: `unsupported ${unsupported} value` },
    };
  }

  const writeKey = bearerWriteKey(request.headers);
  if (writeKey === null) {
    return {
      ok: false,
      error: { kind: "missing_write_key", detail: "missing or non-Bearer Authorization header" },
    };
  }

  let parsed: unknown;
  try {
    // Non-fatal decoding: invalid UTF-8 becomes U+FFFD, as the brief's string hygiene asks.
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return { ok: false, error: { kind: "malformed_body", detail: "body is not valid JSON" } };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: { kind: "malformed_body", detail: "body is not a JSON object" } };
  }
  if (!Array.isArray(parsed.batch)) {
    return { ok: false, error: { kind: "malformed_body", detail: "body has no batch array" } };
  }

  const historicalMigration = parsed.historical_migration === true;
  const headerTs = request.headers.get("posthog-request-timestamp")?.trim();
  const sentAt =
    headerTs !== undefined && parseTimestamp(headerTs).status === "ok"
      ? headerTs
      : parsed.created_at;

  return {
    ok: true,
    writeKey,
    payload: {
      events: parsed.batch.map((event) => stripKeyFromEvent(event, writeKey)),
      sentAt,
      captureV1: true,
      ...(historicalMigration ? { historicalMigration: true as const } : {}),
    },
  };
}
