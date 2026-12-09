import type { BodyEncoding, ParsedRequest, RequestInfo } from "../types.ts";

/** Which Mixpanel ingest route received the request. */
export type MixpanelRouteKind = "track" | "engage" | "groups";

/**
 * One parsed Mixpanel record after extracting and stripping its project token.
 * Token status is determined in `parseMixpanelBody` so project tokens never reach `normalize`
 * or any log/row.
 */
export interface MixpanelRecordItem {
  /** Raw record value with `token` / `$token` stripped when it was a JSON object. */
  readonly record: unknown;
  /** Whether this record carried a token matching the request's first-record token. */
  readonly tokenStatus: "ok" | "missing" | "mismatch";
}

/** A decoded Mixpanel ingest request (`/track`, `/engage`, or `/groups`). */
export interface MixpanelPayload {
  readonly routeKind: MixpanelRouteKind;
  /** Records in request order; non-object items after index 0 are quarantined individually. */
  readonly records: readonly MixpanelRecordItem[];
  /** True when `verbose=1` appeared in the query string or form body. */
  readonly verbose: boolean;
  /** True when `ip=0` appeared in the query string or form body (disables request Geo and IP fallback). */
  readonly disableRequestGeo: boolean;
}

const decoder = new TextDecoder();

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

/**
 * Body compression of a Mixpanel request: `Content-Encoding: gzip` / `x-gzip` is decompressed
 * by the shell before parsing; otherwise identity (brief §6.2 "Mixpanel Adapter" → "Body").
 */
export function bodyEncoding(request: RequestInfo): BodyEncoding {
  const ce = (request.headers.get("content-encoding") ?? "").trim().toLowerCase();
  return ce === "gzip" || ce === "x-gzip" ? "gzip" : "identity";
}

function decodeBase64Utf8(encoded: string): string | null {
  try {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

function extractToken(routeKind: MixpanelRouteKind, record: unknown): string | null {
  if (!isRecord(record)) return null;
  if (routeKind === "track") {
    const props = record.properties;
    if (!isRecord(props)) return null;
    const tok = props.token;
    return typeof tok === "string" && tok.trim() !== "" ? tok : null;
  }
  const tok = record.$token;
  return typeof tok === "string" && tok.trim() !== "" ? tok : null;
}

function stripToken(routeKind: MixpanelRouteKind, record: unknown): unknown {
  if (!isRecord(record)) return record;
  if (routeKind === "track") {
    if (!isRecord(record.properties) || !Object.hasOwn(record.properties, "token")) {
      return record;
    }
    const cleanedProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record.properties)) {
      if (k === "token") continue;
      setOwn(cleanedProps, k, v);
    }
    return { ...record, properties: cleanedProps };
  }
  if (!Object.hasOwn(record, "$token")) return record;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k === "$token") continue;
    setOwn(cleaned, k, v);
  }
  return cleaned;
}

/**
 * Decodes a Mixpanel `/track`, `/engage`, or `/groups` request body (brief §6.2 "Body" and
 * "Write key"):
 *
 * 1. Decoded by content, not by `Content-Type` (`sendBeacon` posts form data as `text/plain`):
 *    - First non-whitespace char `[` or `{` → direct JSON.
 *    - Otherwise form-encoded `data=...`, where `data` starting with `[` or `{` is JSON and
 *      anything else is base64 of UTF-8 JSON.
 *    - Anything else is `malformed_body` (answered 200 `{"status":0,"error":"malformed_body"}`).
 * 2. The JSON is one record object or an array of records.
 * 3. The first record's token (`properties.token` on `/track`, `$token` on `/engage`/`/groups`)
 *    resolves the project. An empty array, non-object first element, or missing token returns
 *    `missing_write_key` (answered 200 `{"status":0,"error":"invalid token"}`) regardless of later
 *    records.
 * 4. Later records whose token is missing or differs from the first record's token are tagged so
 *    `normalize` quarantines them individually, and every record's token is stripped here.
 */
export function parseMixpanelBody(
  routeKind: MixpanelRouteKind,
  request: RequestInfo,
  body: Uint8Array,
): ParsedRequest<MixpanelPayload> {
  const text = decoder.decode(body);
  const trimmed = text.trimStart();

  let formParams: URLSearchParams | null = null;
  let jsonText: string;

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    jsonText = trimmed;
  } else {
    formParams = new URLSearchParams(text);
    const dataField = formParams.get("data");
    if (dataField === null) {
      return {
        ok: false,
        error: { kind: "malformed_body", detail: "body is neither JSON nor form data=" },
      };
    }
    const dataTrimmed = dataField.trim();
    if (dataTrimmed === "") {
      return {
        ok: false,
        error: { kind: "malformed_body", detail: "form data field is empty" },
      };
    }
    if (dataTrimmed.startsWith("[") || dataTrimmed.startsWith("{")) {
      jsonText = dataTrimmed;
    } else {
      const decoded = decodeBase64Utf8(dataTrimmed);
      if (decoded === null) {
        return {
          ok: false,
          error: { kind: "malformed_body", detail: "form data field is not valid base64" },
        };
      }
      jsonText = decoded;
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return {
      ok: false,
      error: { kind: "malformed_body", detail: "body is not valid JSON" },
    };
  }

  if (!Array.isArray(parsed) && !isRecord(parsed)) {
    return {
      ok: false,
      error: { kind: "malformed_body", detail: "JSON payload must be an object or array" },
    };
  }

  const rawRecords: readonly unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const firstToken = rawRecords.length > 0 ? extractToken(routeKind, rawRecords[0]) : null;
  if (firstToken === null) {
    return {
      ok: false,
      error: { kind: "missing_write_key", detail: "first record has no project token" },
    };
  }

  const records: MixpanelRecordItem[] = rawRecords.map((item, idx) => {
    if (idx === 0) {
      return { record: stripToken(routeKind, item), tokenStatus: "ok" };
    }
    if (!isRecord(item)) {
      return { record: item, tokenStatus: "ok" };
    }
    const tok = extractToken(routeKind, item);
    const tokenStatus = tok === null ? "missing" : tok === firstToken ? "ok" : "mismatch";
    return { record: stripToken(routeKind, item), tokenStatus };
  });

  const verbose = request.query.get("verbose") === "1" || formParams?.get("verbose") === "1";
  const disableRequestGeo = request.query.get("ip") === "0" || formParams?.get("ip") === "0";

  return {
    ok: true,
    writeKey: firstToken,
    payload: {
      routeKind,
      records,
      verbose,
      disableRequestGeo,
    },
  };
}
