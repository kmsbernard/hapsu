import type { AuxRoute, IngestRoute, JsonResponse, ProtocolAdapter } from "../types.ts";
import { normalizeSegmentPayload, type SegmentPayload } from "./normalize.ts";
import { parseBatch, parseSingle, segmentBodyEncoding } from "./parse.ts";

export {
  classifyLibrary,
  platformFromOsName,
  type SenderClass,
  type SenderKind,
  type SenderSignals,
} from "./libraries.ts";
export {
  countryCode,
  normalizeSegmentMessage,
  normalizeSegmentPayload,
  SEGMENT_EVENT_NAMES,
  SEGMENT_REJECT_REASONS,
  type SegmentPayload,
} from "./normalize.ts";
export { basicAuthWriteKey, parseBatch, parseSingle, segmentBodyEncoding } from "./parse.ts";

/**
 * What the Segment API answers on success. segment-analytics-python accepts any 2xx and the
 * React Native SDK checks `response.ok`; the body mirrors api.segment.io.
 */
function success(): JsonResponse {
  return { status: 200, body: { success: true } };
}

function ingestRoute(
  path: string,
  parse: IngestRoute<SegmentPayload>["parse"],
): IngestRoute<SegmentPayload> {
  return {
    method: "POST",
    path,
    credential: "write_key",
    bodyEncoding: segmentBodyEncoding,
    parse,
    eventCount: (payload) => payload.messages.length,
    normalize: normalizeSegmentPayload,
    success,
  };
}

/** HTTP API single-call endpoints and the message type each one implies. */
const SINGLE_CALL_TYPES = ["track", "identify", "page", "screen", "group", "alias"] as const;

/**
 * Minimal settings for `@segment/analytics-react-native` 2.20.x. `SegmentDestination.update`
 * reads `integrations["Segment.io"]` and only uses its optional `apiHost`; leaving `apiHost`
 * out keeps the SDK on its configured `proxy`. `DestinationMetadataEnrichment` defaults
 * `unbundledIntegrations` to []. Nothing here depends on the write key.
 */
/**
 * analytics.js (analytics-next) default endpoints: one message per request, the type given by
 * a one-letter path (recorded with @segment/analytics-next 1.84.4 for p, t, i and g).
 */
const SHORT_CALL_TYPES = {
  t: "track",
  i: "identify",
  p: "page",
  s: "screen",
  g: "group",
  a: "alias",
} as const satisfies Record<string, (typeof SINGLE_CALL_TYPES)[number]>;

export const SEGMENT_SETTINGS_RESPONSE = Object.freeze({
  integrations: Object.freeze({ "Segment.io": Object.freeze({}) }),
});

const settingsRoute: AuxRoute = {
  method: "GET",
  path: "/v1/projects/:writeKey/settings",
  respond: () => ({ status: 200, body: SEGMENT_SETTINGS_RESPONSE }),
};

export const segmentAdapter: ProtocolAdapter = {
  protocol: "segment",
  ingestRoutes: [
    // React Native: `proxy` + `useSegmentEndpoints: true` appends "/b".
    ingestRoute("/v1/b", parseBatch),
    // segment-analytics-python (`host` + "/v1/batch") and the HTTP API batch call.
    ingestRoute("/v1/batch", parseBatch),
    // Alias of /v1/batch for analytics-ruby, analytics-java, Analytics.NET, and classic analytics-android (#111).
    ingestRoute("/v1/import", parseBatch),
    ...SINGLE_CALL_TYPES.map((type) => ingestRoute(`/v1/${type}`, parseSingle(type))),
    ...Object.entries(SHORT_CALL_TYPES).map(([letter, type]) =>
      ingestRoute(`/v1/${letter}`, parseSingle(type)),
    ),
  ],
  auxRoutes: [settingsRoute],
};
