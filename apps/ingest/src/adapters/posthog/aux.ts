import type { AuxRoute, JsonResponse } from "../types.ts";

// Fixed answers to the side calls of posthog-react-native 4.x and posthog-python 7.x. Every
// answer is a 200 with a body the SDK parses without error, and every feature it describes is
// off: no feature flags, no session replay, no surveys. None depends on the key sent.

/** Compression this endpoint accepts. posthog-react-native disables compression without `gzip-js`. */
const SUPPORTED_COMPRESSION = ["gzip", "gzip-js"];

/**
 * posthog-react-native remote config (`GET /array/:token/config`, fetched at startup).
 * `hasFeatureFlags: false` stops the SDK from calling `/flags` on its own, `sessionRecording:
 * false` turns replay off and clears its cache, `surveys: false` means there are none.
 * Error tracking, logs and performance settings are left out so the app's own choices hold.
 */
export const REMOTE_CONFIG_RESPONSE = Object.freeze({
  supportedCompression: SUPPORTED_COMPRESSION,
  hasFeatureFlags: false,
  sessionRecording: false,
  surveys: false,
});

/**
 * `POST /flags/?v=2|4[&config=true]`: no flag is enabled. `flags` is the v2/v4 shape both
 * pinned SDKs read; the config fields matter when posthog-react-native asks with `config=true`.
 */
export const FLAGS_RESPONSE = Object.freeze({
  flags: {},
  errorsWhileComputingFlags: false,
  quotaLimited: [],
  ...REMOTE_CONFIG_RESPONSE,
});

/**
 * Legacy `POST /decide/` (posthog-react-native before 4.x, posthog-python before 4.x). Carries
 * both the v3 (`featureFlags`, `featureFlagPayloads`) and the v4 (`flags`) shapes.
 */
export const DECIDE_RESPONSE = Object.freeze({
  ...FLAGS_RESPONSE,
  featureFlags: {},
  featureFlagPayloads: {},
});

/** posthog-python local evaluation (`GET /flags/definitions`, only with a personal/secret key). */
export const FLAG_DEFINITIONS_RESPONSE = Object.freeze({
  flags: [],
  group_type_mapping: {},
  cohorts: {},
});

/** `GET /api/surveys/` (posthog-react-native `getSurveysStateless`). */
export const SURVEYS_RESPONSE = Object.freeze({ surveys: [] });

function fixed(method: string, paths: readonly string[], body: unknown): AuxRoute[] {
  const response: JsonResponse = { status: 200, body };
  return paths.map((path) => ({ method, path, respond: () => response }));
}

export const posthogAuxRoutes: readonly AuxRoute[] = [
  ...fixed("GET", ["/array/:token/config"], REMOTE_CONFIG_RESPONSE),
  ...fixed("POST", ["/flags/", "/flags"], FLAGS_RESPONSE),
  ...fixed("POST", ["/decide/", "/decide"], DECIDE_RESPONSE),
  ...fixed(
    "GET",
    [
      "/flags/definitions",
      "/flags/definitions/",
      "/api/feature_flag/local_evaluation",
      "/api/feature_flag/local_evaluation/",
    ],
    FLAG_DEFINITIONS_RESPONSE,
  ),
  ...fixed("GET", ["/api/surveys/", "/api/surveys"], SURVEYS_RESPONSE),
  // posthog-python `get_remote_config_payload(key)`: no payload for any flag.
  ...fixed("GET", ["/api/projects/:projectId/feature_flags/:key/remote_config"], null),
];
