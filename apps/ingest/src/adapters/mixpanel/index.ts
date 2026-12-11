import { mixpanelErrorResponse } from "../../shell/responses.ts";
import type { IngestRoute, JsonResponse, ProtocolAdapter, RequestInfo } from "../types.ts";
import { mixpanelAuxRoutes } from "./aux.ts";
import { normalizeMixpanel } from "./normalize.ts";
import {
  bodyEncoding,
  type MixpanelPayload,
  type MixpanelRouteKind,
  parseMixpanelBody,
} from "./parse.ts";

export {
  MIXPANEL_FLAGS_RESPONSE,
  MIXPANEL_IMPORT_REFUSAL_BODY,
  MIXPANEL_RECORD_RESPONSE,
  MIXPANEL_SETTINGS_RESPONSE,
  mixpanelAuxRoutes,
} from "./aux.ts";
export {
  CONTEXT_KEY_PATHS,
  DEVICE_ID_PATH,
  DIRECT_REFERRER,
  EVENT_CONTEXT_KEY_PATHS,
  GEO_PATH,
  GROUP_ID_PATH,
  GROUP_TYPE_PATH,
  IP_KEYS,
  IP_PATH,
  PAGE_SEARCH_KEYS,
  PAGE_TITLE_PATH,
  PAGE_URL_KEYS,
} from "./context-keys.ts";
export {
  CLIENT_LIBS,
  classifyMixpanelLib,
  type MixpanelSenderClass,
  type MixpanelSenderKind,
  platformFromOsName,
  SERVER_LIBS,
} from "./libraries.ts";
export {
  MIXPANEL_REJECT_REASONS,
  type MixpanelEventOutcome,
  normalizeMixpanel,
  normalizeMixpanelEngageRecord,
  normalizeMixpanelGroupsRecord,
  normalizeMixpanelTrackRecord,
  resolveMixpanelTime,
} from "./normalize.ts";
export {
  bodyEncoding,
  type MixpanelPayload,
  type MixpanelRecordItem,
  type MixpanelRouteKind,
  parseMixpanelBody,
} from "./parse.ts";
export {
  INSERT_ID_MISSING_NOTE,
  isKnownTimezone,
  MIXPANEL_IMPORT_TIME_UNUSABLE,
  MIXPANEL_SERVER_ADDED_KEYS,
  MixpanelProjectTimezone,
  MixpanelTimezoneGuard,
  type NormalizeStoredMixpanelOptions,
  normalizeStoredMixpanelEvent,
  type StoredMixpanelEvent,
  type StoredMixpanelOutcome,
  type StoredMixpanelTimes,
  storedMixpanelIdentity,
  storedMixpanelTimes,
  TIMEZONE_MISMATCH_MAX_RATIO,
} from "./stored.ts";
export {
  EMPTY_PROFILE,
  MIXPANEL_PROFILE_REMOVED_KEYS,
  type NormalizeStoredMixpanelProfileOptions,
  normalizeStoredMixpanelProfile,
  type StoredMixpanelProfile,
  type StoredMixpanelProfileOutcome,
} from "./stored-profile.ts";

/** Verbose success response (brief §6.2 "Mixpanel responses" and H5). */
export const MIXPANEL_VERBOSE_SUCCESS: JsonResponse = {
  status: 200,
  body: { status: 1, error: null },
};

/** Non-verbose success response: bare JSON number `1` (brief §6.2 & amendment 11). */
export const MIXPANEL_QUIET_SUCCESS: JsonResponse = {
  status: 200,
  body: 1,
};

function ingestRoute(path: string, routeKind: MixpanelRouteKind): IngestRoute<MixpanelPayload> {
  return {
    method: "POST",
    path,
    credential: "write_key",
    bodyEncoding,
    parse: (request: RequestInfo, body: Uint8Array) => parseMixpanelBody(routeKind, request, body),
    eventCount: (payload) => payload.records.length,
    normalize: normalizeMixpanel,
    errorResponse: (code) => mixpanelErrorResponse(code),
    success: (_request, payload) =>
      payload?.verbose ? MIXPANEL_VERBOSE_SUCCESS : MIXPANEL_QUIET_SUCCESS,
  };
}

/**
 * Mixpanel ingest adapter (brief §6.2 "Mixpanel Adapter" & §6.3 "Mixpanel Mapping Table"):
 *
 * - Ingest: `POST /track`, `/engage`, and `/groups` (each with and without a trailing slash).
 * - Auxiliary routes: `GET /flags`, `POST /record`, `GET /settings`, and `POST /import` refusal
 *   (each with and without a trailing slash). `GET /flags/definitions` is shared with PostHog.
 */
export const mixpanelAdapter: ProtocolAdapter = {
  protocol: "mixpanel",
  ingestRoutes: [
    ingestRoute("/track", "track"),
    ingestRoute("/track/", "track"),
    ingestRoute("/engage", "engage"),
    ingestRoute("/engage/", "engage"),
    ingestRoute("/groups", "groups"),
    ingestRoute("/groups/", "groups"),
  ],
  auxRoutes: mixpanelAuxRoutes,
};
