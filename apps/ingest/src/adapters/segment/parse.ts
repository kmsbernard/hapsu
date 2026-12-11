import type { BodyEncoding, ParsedRequest, RequestInfo } from "../types.ts";
import type { SegmentPayload } from "./normalize.ts";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `gzip` when `Content-Encoding` names gzip (segment-analytics-python with `gzip=True`) or its
 * alias `x-gzip` (RFC 9110).
 */
export function segmentBodyEncoding(request: RequestInfo): BodyEncoding {
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  return encoding.split(",").some((token) => /^(x-)?gzip$/.test(token.trim()))
    ? "gzip"
    : "identity";
}

/**
 * Write key from `Authorization: Basic base64("<writeKey>:")`, the HTTP API's Basic scheme
 * (sent by segment-analytics-python). Null when the header is absent, another scheme
 * (e.g. OAuth `Bearer`), or not decodable.
 */
export function basicAuthWriteKey(headers: Headers): string | null {
  const header = headers.get("authorization")?.trim();
  if (!header) return null;
  const match = /^basic\s+([A-Za-z0-9+/=_-]+)$/i.exec(header);
  if (!match?.[1]) return null;
  let decoded: string;
  try {
    const binary = atob(match[1].replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  const user = colon === -1 ? decoded : decoded.slice(0, colon);
  return user === "" ? null : user;
}

/** Body `writeKey` (sent by the React Native SDK and, alongside Basic Auth, by Python). */
function bodyWriteKey(body: Json): string | null {
  return typeof body.writeKey === "string" && body.writeKey !== "" ? body.writeKey : null;
}

function decodeJsonObject(body: Uint8Array): Json | null {
  let value: unknown;
  try {
    // Non-fatal decoding: invalid UTF-8 becomes U+FFFD (brief 6.2: replaced, not rejected).
    value = JSON.parse(new TextDecoder("utf-8").decode(body));
  } catch {
    return null;
  }
  return isRecord(value) ? value : null;
}

/**
 * Write key resolution: Basic Auth first, then body `writeKey` (brief 6.2: both allowed).
 * When both are present the header wins. The key is never part of an error detail.
 */
function withWriteKey(
  request: RequestInfo,
  body: Json,
  payload: SegmentPayload,
): ParsedRequest<SegmentPayload> {
  const writeKey = basicAuthWriteKey(request.headers) ?? bodyWriteKey(body);
  if (writeKey === null) {
    return {
      ok: false,
      error: {
        kind: "missing_write_key",
        detail: "no Basic Authorization header and no body writeKey",
      },
    };
  }
  return { ok: true, writeKey, payload };
}

/** `POST /v1/b` (React Native), `POST /v1/batch` (Python, HTTP API), and `POST /v1/import` (batch alias): `{ batch: [...] }`. */
export function parseBatch(request: RequestInfo, raw: Uint8Array): ParsedRequest<SegmentPayload> {
  const body = decodeJsonObject(raw);
  if (body === null) {
    return { ok: false, error: { kind: "malformed_body", detail: "body is not a JSON object" } };
  }
  if (!Array.isArray(body.batch)) {
    return { ok: false, error: { kind: "malformed_body", detail: "body.batch is not an array" } };
  }
  return withWriteKey(request, body, {
    messages: body.batch,
    batchSentAt: body.sentAt,
    batchContext: isRecord(body.context) ? body.context : undefined,
  });
}

/**
 * HTTP API single calls (`POST /v1/track` and friends): the body is one message whose type is
 * given by the path. The body `writeKey` is removed before the message is normalized.
 */
export function parseSingle(
  type: string,
): (request: RequestInfo, raw: Uint8Array) => ParsedRequest<SegmentPayload> {
  return (request, raw) => {
    const body = decodeJsonObject(raw);
    if (body === null) {
      return { ok: false, error: { kind: "malformed_body", detail: "body is not a JSON object" } };
    }
    const { writeKey: _writeKey, ...message } = body;
    return withWriteKey(request, body, {
      messages: [{ ...message, type }],
      batchSentAt: undefined,
      batchContext: undefined,
    });
  };
}
