import type { AuxRoute, JsonResponse } from "../types.ts";

// Fixed answers to Mixpanel SDK side calls and explicit `/import` refusal (brief §6.2
// "Mixpanel Adapter", issue #125 / I14). Every handler is a pure fixed response: no body read,
// no token lookup, no rate limit, no storage.
//
// Shared path note: `GET /flags/definitions` (and `/flags/definitions/`) is already registered by
// `posthogAuxRoutes` with `{"flags": [], "group_type_mapping": {}, "cohorts": {}}`. Both the
// PostHog Python SDK and Mixpanel Python SDK 5.6.0 (`LocalFeatureFlagsProvider`, which reads only
// `payload["flags"]`) accept that shared response, so Mixpanel does not register a duplicate route.

/** `GET /flags` and `/flags/` (remote feature flags, opt-in): healthy empty flag map. */
export const MIXPANEL_FLAGS_RESPONSE = Object.freeze({
  code: 200,
  flags: Object.freeze({}),
});

/** `POST /record` and `/record/` (web session replay, opt-in): accepted empty object, body unread. */
export const MIXPANEL_RECORD_RESPONSE = Object.freeze({});

/** `GET /settings` and `/settings/` (web `remote_settings_mode`): healthy empty remote config. */
export const MIXPANEL_SETTINGS_RESPONSE = Object.freeze({
  sdk_config: Object.freeze({
    config: Object.freeze({}),
  }),
});

/**
 * `POST /import` and `/import/` refusal body (brief §6.2, decision 15 / #109).
 * Returned with HTTP 400 without reading the body or credentials so Mixpanel Python SDK
 * `import_data()` raises a `MixpanelException` naming the reason.
 */
export const MIXPANEL_IMPORT_REFUSAL_BODY = Object.freeze({
  status: 0,
  error: "import_not_supported",
});

function fixed(
  method: string,
  paths: readonly string[],
  status: number,
  body: unknown,
): AuxRoute[] {
  const response: JsonResponse = { status, body };
  return paths.map((path) => ({ method, path, respond: () => response }));
}

export const mixpanelAuxRoutes: readonly AuxRoute[] = [
  ...fixed("GET", ["/flags", "/flags/"], 200, MIXPANEL_FLAGS_RESPONSE),
  ...fixed("POST", ["/record", "/record/"], 200, MIXPANEL_RECORD_RESPONSE),
  ...fixed("GET", ["/settings", "/settings/"], 200, MIXPANEL_SETTINGS_RESPONSE),
  ...fixed("POST", ["/import", "/import/"], 400, MIXPANEL_IMPORT_REFUSAL_BODY),
];
