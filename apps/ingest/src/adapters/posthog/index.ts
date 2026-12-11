import type {
  IngestRoute,
  JsonResponse,
  ProtocolAdapter,
  RequestInfo,
  RouteRejection,
} from "../types.ts";
import { posthogAuxRoutes } from "./aux.ts";
import { normalizePostHog } from "./normalize.ts";
import {
  bodyEncoding,
  captureV1BodyEncoding,
  type PostHogPayload,
  parseCaptureBody,
  parseCaptureV1Body,
} from "./parse.ts";

export { posthogAuxRoutes } from "./aux.ts";
export { CONTEXT_KEY_PATHS } from "./context-keys.ts";
export {
  classifyPostHogLib,
  POSTHOG_REJECT_REASONS,
  type PostHogRejectReason,
  type PostHogSenderClass,
  type PostHogSenderSignals,
  SNAPSHOT_DISCARD_REASON,
} from "./normalize.ts";
export {
  bearerWriteKey,
  captureV1BodyEncoding,
  type PostHogPayload,
  parseCaptureV1Body,
} from "./parse.ts";
export {
  extractPostHogGeo,
  type ImportedEventsRow,
  type ImportedIdentityEdgesRow,
  isPostHogServerAddedKey,
  type NormalizeStoredBatchResult,
  type NormalizeStoredOptions,
  normalizeStoredPostHogBatch,
  normalizeStoredPostHogEvent,
  POSTHOG_EVENT_TO_PERSON_PROPERTIES,
  POSTHOG_SERVER_ADDED_KEYS,
  STORED_POSTHOG_REJECT_REASONS,
  type StoredEventOutcome,
  type StoredPostHogEvent,
  type StoredPostHogRejectReason,
  type StoredRejectedEvent,
  type StoredRejectReason,
} from "./stored.ts";

/** What legacy PostHog capture answers on success; pinned legacy SDKs only check for HTTP 200. */
const SUCCESS: JsonResponse = { status: 200, body: { status: 1 } };

/**
 * What PostHog Capture v1 answers on success (spec 6.2 `6.2.posthog-v1-responses`).
 * Every Capture v1 SDK requires a JSON object containing a `results` map (`{}` = all ok) and
 * treats legacy `{"status": 1}` as a malformed 2xx response.
 */
export const CAPTURE_V1_SUCCESS: JsonResponse = { status: 200, body: { results: {} } };

/**
 * PostHog-shaped 400 validation error returned post-auth when live ingest receives
 * `historical_migration: true` (decision #16, brief §6.2).
 */
export const HISTORICAL_MIGRATION_ERROR: JsonResponse = {
  status: 400,
  body: {
    type: "validation_error",
    code: "historical_migration_not_supported",
    detail:
      "Live ingest does not accept historical_migration: true. Use `hapsu import posthog` to import historical PostHog events.",
    attr: "historical_migration",
  },
};

function rejectHistoricalMigration(payload: PostHogPayload): RouteRejection | null {
  return payload.historicalMigration
    ? {
        code: "historical_migration_not_supported",
        detail: "historical_migration is not supported on live ingest",
        response: HISTORICAL_MIGRATION_ERROR,
      }
    : null;
}

function ingestRoute(path: string, shape: "batch" | "capture"): IngestRoute<PostHogPayload> {
  return {
    method: "POST",
    path,
    credential: "write_key",
    bodyEncoding,
    parse: (request: RequestInfo, body: Uint8Array) => parseCaptureBody(shape, request, body),
    reject: rejectHistoricalMigration,
    eventCount: (payload) => payload.events.length,
    normalize: normalizePostHog,
    success: () => SUCCESS,
  };
}

function captureV1Route(path: string): IngestRoute<PostHogPayload> {
  return {
    method: "POST",
    path,
    credential: "write_key",
    bodyEncoding: captureV1BodyEncoding,
    parse: parseCaptureV1Body,
    reject: rejectHistoricalMigration,
    eventCount: (payload) => payload.events.length,
    normalize: normalizePostHog,
    success: () => CAPTURE_V1_SUCCESS,
  };
}

/**
 * PostHog capture adapter:
 * - Legacy v0 (`posthog-react-native` 4.x, `posthog` 7.x in V0 mode, `posthog-js`):
 *   `/batch/`, `/i/v0/ai/batch/`, `/capture/`, `/e/`, and `/i/v0/e/` (each with and without
 *   trailing slash).
 * - Capture v1 (`posthog-react-native` 5.x, `posthog` 8.x, `posthog-node` 6.x):
 *   `/i/v1/analytics/events` and `/i/v1/ai/events` (each with and without trailing slash),
 *   using `Authorization: Bearer <write_key>` and returning `200 {"results": {}}`.
 */
export const posthogAdapter: ProtocolAdapter = {
  protocol: "posthog",
  ingestRoutes: [
    ingestRoute("/batch/", "batch"),
    ingestRoute("/batch", "batch"),
    ingestRoute("/i/v0/ai/batch/", "batch"),
    ingestRoute("/i/v0/ai/batch", "batch"),
    ingestRoute("/capture/", "capture"),
    ingestRoute("/capture", "capture"),
    ingestRoute("/e/", "capture"),
    ingestRoute("/e", "capture"),
    ingestRoute("/i/v0/e/", "capture"),
    ingestRoute("/i/v0/e", "capture"),
    captureV1Route("/i/v1/analytics/events"),
    captureV1Route("/i/v1/analytics/events/"),
    captureV1Route("/i/v1/ai/events"),
    captureV1Route("/i/v1/ai/events/"),
  ],
  auxRoutes: posthogAuxRoutes,
};
