import type { IngestRoute, JsonResponse, ProtocolAdapter, RequestInfo } from "../types.ts";
import { posthogAuxRoutes } from "./aux.ts";
import { normalizePostHog } from "./normalize.ts";
import { bodyEncoding, type PostHogPayload, parseCaptureBody } from "./parse.ts";

export { posthogAuxRoutes } from "./aux.ts";
export { CONTEXT_KEY_PATHS } from "./context-keys.ts";
export {
  POSTHOG_REJECT_REASONS,
  type PostHogRejectReason,
  SNAPSHOT_DISCARD_REASON,
} from "./normalize.ts";
export type { PostHogPayload } from "./parse.ts";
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

/** What PostHog capture answers on success; both pinned SDKs only check for HTTP 200. */
const SUCCESS: JsonResponse = { status: 200, body: { status: 1 } };

function ingestRoute(path: string, shape: "batch" | "capture"): IngestRoute<PostHogPayload> {
  return {
    method: "POST",
    path,
    credential: "write_key",
    bodyEncoding,
    parse: (request: RequestInfo, body: Uint8Array) => parseCaptureBody(shape, request, body),
    eventCount: (payload) => payload.events.length,
    normalize: normalizePostHog,
    success: () => SUCCESS,
  };
}

/**
 * PostHog legacy capture (posthog-react-native 4.x, posthog-python 7.x in V0 mode, posthog-js).
 *
 * - `/batch/` is what the React Native and Python SDKs send. `/i/v0/ai/batch/` is
 *   posthog-python's `capture_ai()` lane, same body. `/capture/` takes a batch or a single
 *   event. `/e/` is posthog-js's default (recorded with 1.455.4): the same batch object.
 *   Each path is registered with and without the trailing slash.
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
  ],
  auxRoutes: posthogAuxRoutes,
};
