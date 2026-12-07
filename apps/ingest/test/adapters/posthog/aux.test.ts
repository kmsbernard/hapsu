import { describe, expect, it } from "vitest";
import { posthogAdapter } from "../../../src/adapters/posthog/index.ts";
import type { AuxRoute } from "../../../src/adapters/types.ts";
import { type Fixture, PYTHON_FIXTURES, RN_FIXTURES, requestOf } from "./helpers.ts";

function aux(method: string, path: string): AuxRoute {
  const route = posthogAdapter.auxRoutes.find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`no aux route ${method} ${path}`);
  return route;
}

const FLAGS_OFF = {
  flags: {},
  errorsWhileComputingFlags: false,
  quotaLimited: [],
  supportedCompression: ["gzip", "gzip-js"],
  hasFeatureFlags: false,
  sessionRecording: false,
  surveys: false,
};

describe("aux routes", () => {
  it("lists every side call of the pinned SDKs", () => {
    expect(posthogAdapter.auxRoutes.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /array/:token/config",
      "POST /flags/",
      "POST /flags",
      "POST /decide/",
      "POST /decide",
      "GET /flags/definitions",
      "GET /flags/definitions/",
      "GET /api/feature_flag/local_evaluation",
      "GET /api/feature_flag/local_evaluation/",
      "GET /api/surveys/",
      "GET /api/surveys",
      "GET /api/projects/:projectId/feature_flags/:key/remote_config",
    ]);
  });

  it.each([
    [
      "remote config (RN start-up): flags, replay and surveys off; gzip-js advertised",
      "GET",
      "/array/:token/config",
      {
        supportedCompression: ["gzip", "gzip-js"],
        hasFeatureFlags: false,
        sessionRecording: false,
        surveys: false,
      },
    ],
    ["/flags/ (v2 RN, v4 Python): no flag enabled", "POST", "/flags/", FLAGS_OFF],
    ["/flags without slash", "POST", "/flags", FLAGS_OFF],
    [
      "legacy /decide/: v3 and v4 shapes",
      "POST",
      "/decide/",
      { ...FLAGS_OFF, featureFlags: {}, featureFlagPayloads: {} },
    ],
    [
      "Python local evaluation definitions: no flags",
      "GET",
      "/flags/definitions",
      { flags: [], group_type_mapping: {}, cohorts: {} },
    ],
    [
      "older Python local evaluation path",
      "GET",
      "/api/feature_flag/local_evaluation",
      { flags: [], group_type_mapping: {}, cohorts: {} },
    ],
    ["surveys: none", "GET", "/api/surveys/", { surveys: [] }],
    [
      "Python remote config payload: none",
      "GET",
      "/api/projects/:projectId/feature_flags/:key/remote_config",
      null,
    ],
  ])("%s", (_name, method, path, body) => {
    const response = aux(method, path).respond(
      { method, path, query: new URLSearchParams(), headers: new Headers() },
      { token: "phc_anything", projectId: "@current", key: "flag" },
    );
    expect(response).toEqual({ status: 200, body });
  });

  it("never echoes the key from the path or query", () => {
    const key = "phc_secret_in_path";
    for (const route of posthogAdapter.auxRoutes) {
      const response = route.respond(
        {
          method: route.method,
          path: route.path,
          query: new URLSearchParams({ token: key }),
          headers: new Headers(),
        },
        { token: key },
      );
      expect(JSON.stringify(response)).not.toContain(key);
    }
  });

  it("answers each recorded or constructed side call", () => {
    const sideCalls = [
      PYTHON_FIXTURES.featureEnabledFlags,
      PYTHON_FIXTURES.sendFeatureFlagsFlags,
      PYTHON_FIXTURES.localEvaluationDefinitions,
      PYTHON_FIXTURES.localEvaluationFlags,
      RN_FIXTURES.remoteConfig,
      RN_FIXTURES.flags,
    ] as Fixture[];
    for (const fixture of sideCalls) {
      const route = posthogAdapter.auxRoutes.find(
        (r) =>
          r.method === fixture.request.method &&
          new RegExp(`^${r.path.replace(/:[^/]+/g, "[^/]+")}$`).test(fixture.request.path),
      );
      expect(route, `${fixture.request.method} ${fixture.request.path}`).toBeDefined();
      expect(route?.respond(requestOf(fixture), {}).status).toBe(200);
    }
  });
});
