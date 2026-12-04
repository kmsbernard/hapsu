import { cleanString } from "@hapsu/core";
import type { BodyEncoding, ParsedRequest, RequestInfo } from "../types.ts";

/** Decoded RevenueCat webhook envelope: `{"api_version": "...", "event": {...}}`. */
export interface RevenueCatPayload {
  readonly apiVersion: string | null;
  readonly event: Record<string, unknown>;
}

const decoder = new TextDecoder("utf-8");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * RevenueCat sends uncompressed JSON so the shell hands the exact wire bytes to
 * `verifyRevenueCatSignature` before JSON parsing.
 */
export function revenueCatBodyEncoding(): BodyEncoding {
  return "identity";
}

/**
 * Parses the RevenueCat webhook envelope (`{"api_version": "...", "event": {...}}`).
 * Non-JSON bodies or envelopes without an `event` object fail with `malformed_body` (400).
 */
export function parseRevenueCatBody(
  _request: RequestInfo,
  body: Uint8Array,
): ParsedRequest<RevenueCatPayload> {
  if (body.byteLength === 0) {
    return { ok: false, error: { kind: "malformed_body", detail: "empty body" } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(body));
  } catch {
    return { ok: false, error: { kind: "malformed_body", detail: "invalid JSON" } };
  }
  if (!isRecord(parsed) || !isRecord(parsed.event)) {
    return {
      ok: false,
      error: { kind: "malformed_body", detail: "expected JSON object with event object" },
    };
  }
  const apiVersion =
    typeof parsed.api_version === "string"
      ? cleanString(parsed.api_version)
      : typeof parsed.api_version === "number" && Number.isFinite(parsed.api_version)
        ? String(parsed.api_version)
        : null;
  return {
    ok: true,
    payload: {
      apiVersion,
      event: parsed.event,
    },
  };
}
