import type { IngestRoute, JsonResponse, ProtocolAdapter } from "../types.ts";
import { normalizeRevenueCat } from "./normalize.ts";
import { parseRevenueCatBody, type RevenueCatPayload, revenueCatBodyEncoding } from "./parse.ts";
import { verifyRevenueCatSignature } from "./signature.ts";

export {
  mapRevenueCatEventName,
  normalizeRevenueCat,
  RC_ANONYMOUS_PREFIX,
  REVENUECAT_REJECT_REASONS,
  REVENUECAT_SDK_NAME,
  REVENUECAT_TEST_DISCARD_REASON,
} from "./normalize.ts";
export {
  parseRevenueCatBody,
  type RevenueCatPayload,
  revenueCatBodyEncoding,
} from "./parse.ts";
export {
  REVENUECAT_SIGNATURE_HEADER,
  SIGNATURE_TOLERANCE_SECONDS,
  verifyRevenueCatSignature,
} from "./signature.ts";

/** RevenueCat treats only HTTP 200 as delivered (brief 6.2). */
const SUCCESS: JsonResponse = { status: 200, body: { ok: true } };

function webhookRoute(path: string): IngestRoute<RevenueCatPayload> {
  return {
    method: "POST",
    path,
    credential: "webhook",
    bodyEncoding: revenueCatBodyEncoding,
    verifySignature: verifyRevenueCatSignature,
    parse: parseRevenueCatBody,
    eventCount: () => 1,
    normalize: normalizeRevenueCat,
    success: () => SUCCESS,
  };
}

/**
 * RevenueCat webhook source adapter (`POST /webhooks/revenuecat`, brief 6.2 & 6.3). The URL is
 * typed into RevenueCat's dashboard by hand, so a trailing slash is accepted too.
 */
export const revenuecatAdapter: ProtocolAdapter = {
  protocol: "revenuecat",
  ingestRoutes: [webhookRoute("/webhooks/revenuecat"), webhookRoute("/webhooks/revenuecat/")],
  auxRoutes: [],
};
