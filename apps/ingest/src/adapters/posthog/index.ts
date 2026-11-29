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

/** What PostHog capture answers on success; both pinned SDKs only check for HTTP 200. */
const SUCCESS: JsonResponse = { status: 200, body: { status: 1 } };

function ingestRoute(path: string, shape: "batch" | "capture"): IngestRoute<PostHogPayload> {
  return {
    method: "POST",
    path,
    bodyEncoding,
    parse: (request: RequestInfo, body: Uint8Array) => parseCaptureBody(shape, request, body),
    eventCount: (payload) => payload.events.length,
    normalize: normalizePostHog,
    success: () => SUCCESS,
  };
}

/**
 * PostHog legacy capture (posthog-react-native 4.x, posthog-python 7.x in V0 mode).
 *
 * - `/batch/` is what both SDKs send. `/i/v0/ai/batch/` is posthog-python's `capture_ai()`
 *   lane, same body. `/capture/` takes a batch or a single event. Each path is registered
 *   with and without the trailing slash.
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
  ],
  auxRoutes: posthogAuxRoutes,
};
