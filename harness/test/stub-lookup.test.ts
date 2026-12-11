import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  createRecorderProxy,
  type ProxyExchangeDetail,
  waitForPlannedDelay,
} from "../cli/recorder-proxy.ts";
import {
  findStubResponse,
  findStubResponseFor,
  type RawRequest,
  type StubResponse,
  utf8ToBytes,
  type WireSpec,
} from "../core/index.ts";
import { BUILTIN_PROTOCOLS, mixpanelManifest, posthogManifest } from "../protocols/index.ts";

const VERBOSE_BODY = { status: 1, error: null };
const INGEST_ROUTES = ["/track", "/track/", "/engage", "/engage/", "/groups", "/groups/"] as const;

function request(partial: Partial<RawRequest> & Pick<RawRequest, "path">): RawRequest {
  return {
    method: partial.method ?? "POST",
    path: partial.path,
    query: partial.query ?? "",
    headers: partial.headers ?? {},
    body: partial.body === undefined ? null : partial.body,
  };
}

function concretePath(pattern: string): string {
  if (pattern === "*") return "/any";
  return pattern.replace(/:([A-Za-z0-9_]+)/g, "sample");
}

const SEGMENT_OK = { success: true };
const SEGMENT_SETTINGS = { integrations: { "Segment.io": {} } };
const POSTHOG_OK = { status: 1 };
const POSTHOG_V1_OK = { results: {} };
const POSTHOG_REMOTE_CONFIG = {
  supportedCompression: ["gzip", "gzip-js"],
  hasFeatureFlags: false,
  sessionRecording: false,
  surveys: false,
};
const POSTHOG_FLAGS = {
  flags: {},
  errorsWhileComputingFlags: false,
  quotaLimited: [],
  supportedCompression: ["gzip", "gzip-js"],
  hasFeatureFlags: false,
  sessionRecording: false,
  surveys: false,
};
const POSTHOG_DECIDE = {
  flags: {},
  errorsWhileComputingFlags: false,
  quotaLimited: [],
  supportedCompression: ["gzip", "gzip-js"],
  hasFeatureFlags: false,
  sessionRecording: false,
  surveys: false,
  featureFlags: {},
  featureFlagPayloads: {},
};
const POSTHOG_FLAG_DEFS = { flags: [], group_type_mapping: {}, cohorts: {} };
const POSTHOG_SURVEYS = { surveys: [] };
const MIXPANEL_FLAGS = { code: 200, flags: {} };
const MIXPANEL_FLAG_DEFS = { flags: [] };
const MIXPANEL_IMPORT_REFUSED = { status: 0, error: "import_not_supported" };
const EMPTY_OBJECT = {};
const MIXPANEL_SETTINGS = { sdk_config: { config: {} } };
const REVENUECAT_OK = { ok: true };

/**
 * `findStubResponse` on bb21da4 for every stub route. Pattern paths are filled
 * with `sample`. The reviewer checked this dump against the H17 head.
 */
const BB21DA4_STUB_ROUTES: readonly {
  readonly protocol: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly body: unknown;
}[] = [
  { protocol: "segment", method: "POST", path: "/v1/b", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/batch", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/import", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/track", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/identify", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/page", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/screen", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/group", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/alias", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/t", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/i", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/p", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/s", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/g", status: 200, body: SEGMENT_OK },
  { protocol: "segment", method: "POST", path: "/v1/a", status: 200, body: SEGMENT_OK },
  {
    protocol: "segment",
    method: "GET",
    path: "/v1/projects/sample/settings",
    status: 200,
    body: SEGMENT_SETTINGS,
  },
  { protocol: "segment", method: "OPTIONS", path: "/v1/b", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/batch", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/import", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/track", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/identify", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/page", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/screen", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/group", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/alias", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/t", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/i", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/p", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/s", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/g", status: 204, body: null },
  { protocol: "segment", method: "OPTIONS", path: "/v1/a", status: 204, body: null },
  {
    protocol: "segment",
    method: "OPTIONS",
    path: "/v1/projects/sample/settings",
    status: 204,
    body: null,
  },
  { protocol: "posthog", method: "POST", path: "/batch/", status: 200, body: POSTHOG_OK },
  { protocol: "posthog", method: "POST", path: "/batch", status: 200, body: POSTHOG_OK },
  { protocol: "posthog", method: "POST", path: "/i/v0/ai/batch/", status: 200, body: POSTHOG_OK },
  { protocol: "posthog", method: "POST", path: "/i/v0/ai/batch", status: 200, body: POSTHOG_OK },
  { protocol: "posthog", method: "POST", path: "/capture/", status: 200, body: POSTHOG_OK },
  { protocol: "posthog", method: "POST", path: "/capture", status: 200, body: POSTHOG_OK },
  { protocol: "posthog", method: "POST", path: "/e/", status: 200, body: POSTHOG_OK },
  { protocol: "posthog", method: "POST", path: "/e", status: 200, body: POSTHOG_OK },
  {
    protocol: "posthog",
    method: "GET",
    path: "/array/sample/config",
    status: 200,
    body: POSTHOG_REMOTE_CONFIG,
  },
  { protocol: "posthog", method: "POST", path: "/flags/", status: 200, body: POSTHOG_FLAGS },
  { protocol: "posthog", method: "POST", path: "/flags", status: 200, body: POSTHOG_FLAGS },
  { protocol: "posthog", method: "POST", path: "/decide/", status: 200, body: POSTHOG_DECIDE },
  { protocol: "posthog", method: "POST", path: "/decide", status: 200, body: POSTHOG_DECIDE },
  {
    protocol: "posthog",
    method: "GET",
    path: "/flags/definitions",
    status: 200,
    body: POSTHOG_FLAG_DEFS,
  },
  {
    protocol: "posthog",
    method: "GET",
    path: "/flags/definitions/",
    status: 200,
    body: POSTHOG_FLAG_DEFS,
  },
  {
    protocol: "posthog",
    method: "GET",
    path: "/api/feature_flag/local_evaluation",
    status: 200,
    body: POSTHOG_FLAG_DEFS,
  },
  {
    protocol: "posthog",
    method: "GET",
    path: "/api/feature_flag/local_evaluation/",
    status: 200,
    body: POSTHOG_FLAG_DEFS,
  },
  { protocol: "posthog", method: "GET", path: "/api/surveys/", status: 200, body: POSTHOG_SURVEYS },
  { protocol: "posthog", method: "GET", path: "/api/surveys", status: 200, body: POSTHOG_SURVEYS },
  {
    protocol: "posthog",
    method: "GET",
    path: "/api/projects/sample/feature_flags/sample/remote_config",
    status: 200,
    body: null,
  },
  { protocol: "posthog", method: "OPTIONS", path: "/batch/", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/batch", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/i/v0/ai/batch/", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/i/v0/ai/batch", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/capture/", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/capture", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/e/", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/e", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/flags/", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/flags", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/decide/", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/decide", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/flags/definitions", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/flags/definitions/", status: 204, body: null },
  {
    protocol: "posthog",
    method: "OPTIONS",
    path: "/api/feature_flag/local_evaluation",
    status: 204,
    body: null,
  },
  {
    protocol: "posthog",
    method: "OPTIONS",
    path: "/api/feature_flag/local_evaluation/",
    status: 204,
    body: null,
  },
  { protocol: "posthog", method: "OPTIONS", path: "/api/surveys/", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/api/surveys", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/array/sample/config", status: 204, body: null },
  {
    protocol: "posthog",
    method: "OPTIONS",
    path: "/api/projects/sample/feature_flags/sample/remote_config",
    status: 204,
    body: null,
  },
  { protocol: "mixpanel", method: "POST", path: "/track", status: 200, body: VERBOSE_BODY },
  { protocol: "mixpanel", method: "POST", path: "/track/", status: 200, body: VERBOSE_BODY },
  { protocol: "mixpanel", method: "POST", path: "/engage", status: 200, body: VERBOSE_BODY },
  { protocol: "mixpanel", method: "POST", path: "/engage/", status: 200, body: VERBOSE_BODY },
  { protocol: "mixpanel", method: "POST", path: "/groups", status: 200, body: VERBOSE_BODY },
  { protocol: "mixpanel", method: "POST", path: "/groups/", status: 200, body: VERBOSE_BODY },
  { protocol: "mixpanel", method: "GET", path: "/flags", status: 200, body: MIXPANEL_FLAGS },
  { protocol: "mixpanel", method: "GET", path: "/flags/", status: 200, body: MIXPANEL_FLAGS },
  {
    protocol: "mixpanel",
    method: "GET",
    path: "/flags/definitions",
    status: 200,
    body: MIXPANEL_FLAG_DEFS,
  },
  {
    protocol: "mixpanel",
    method: "GET",
    path: "/flags/definitions/",
    status: 200,
    body: MIXPANEL_FLAG_DEFS,
  },
  { protocol: "mixpanel", method: "POST", path: "/record", status: 200, body: EMPTY_OBJECT },
  { protocol: "mixpanel", method: "POST", path: "/record/", status: 200, body: EMPTY_OBJECT },
  { protocol: "mixpanel", method: "GET", path: "/settings", status: 200, body: MIXPANEL_SETTINGS },
  { protocol: "mixpanel", method: "GET", path: "/settings/", status: 200, body: MIXPANEL_SETTINGS },
  { protocol: "mixpanel", method: "OPTIONS", path: "/track", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/track/", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/engage", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/engage/", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/groups", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/groups/", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/flags", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/flags/", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/flags/definitions", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/flags/definitions/", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/record", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/record/", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/settings", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/settings/", status: 204, body: null },
  {
    protocol: "revenuecat",
    method: "POST",
    path: "/webhooks/revenuecat",
    status: 200,
    body: REVENUECAT_OK,
  },
  {
    protocol: "revenuecat",
    method: "OPTIONS",
    path: "/webhooks/revenuecat",
    status: 204,
    body: null,
  },
];

/**
 * PostHog Capture v1 stub routes added in #63 (H14): analytics + AI lanes (with and without
 * trailing slash) and their OPTIONS preflight answers.
 */
const POSTHOG_CAPTURE_V1_STUB_ROUTES: readonly {
  readonly protocol: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly body: unknown;
}[] = [
  {
    protocol: "posthog",
    method: "POST",
    path: "/i/v1/analytics/events",
    status: 200,
    body: POSTHOG_V1_OK,
  },
  {
    protocol: "posthog",
    method: "POST",
    path: "/i/v1/analytics/events/",
    status: 200,
    body: POSTHOG_V1_OK,
  },
  {
    protocol: "posthog",
    method: "POST",
    path: "/i/v1/ai/events",
    status: 200,
    body: POSTHOG_V1_OK,
  },
  {
    protocol: "posthog",
    method: "POST",
    path: "/i/v1/ai/events/",
    status: 200,
    body: POSTHOG_V1_OK,
  },
  {
    protocol: "posthog",
    method: "OPTIONS",
    path: "/i/v1/analytics/events",
    status: 204,
    body: null,
  },
  {
    protocol: "posthog",
    method: "OPTIONS",
    path: "/i/v1/analytics/events/",
    status: 204,
    body: null,
  },
  { protocol: "posthog", method: "OPTIONS", path: "/i/v1/ai/events", status: 204, body: null },
  { protocol: "posthog", method: "OPTIONS", path: "/i/v1/ai/events/", status: 204, body: null },
];

/**
 * Mixpanel `/import` refusal stub routes added in #125 (I14): `POST /import` and `/import/`
 * return 400 `{"status": 0, "error": "import_not_supported"}` plus OPTIONS preflight 204.
 */
const MIXPANEL_IMPORT_REFUSAL_STUB_ROUTES: readonly {
  readonly protocol: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly body: unknown;
}[] = [
  {
    protocol: "mixpanel",
    method: "POST",
    path: "/import",
    status: 400,
    body: MIXPANEL_IMPORT_REFUSED,
  },
  {
    protocol: "mixpanel",
    method: "POST",
    path: "/import/",
    status: 400,
    body: MIXPANEL_IMPORT_REFUSED,
  },
  { protocol: "mixpanel", method: "OPTIONS", path: "/import", status: 204, body: null },
  { protocol: "mixpanel", method: "OPTIONS", path: "/import/", status: 204, body: null },
];

const EXPECTED_STUB_ROUTES = [
  ...BB21DA4_STUB_ROUTES,
  ...POSTHOG_CAPTURE_V1_STUB_ROUTES,
  ...MIXPANEL_IMPORT_REFUSAL_STUB_ROUTES,
  // Routes added in #216: the capture alias and the webhook path with a trailing slash.
  { protocol: "posthog", method: "POST", path: "/i/v0/e/", status: 200, body: POSTHOG_OK },
  { protocol: "posthog", method: "OPTIONS", path: "/i/v0/e/", status: 204, body: null },
  { protocol: "posthog", method: "POST", path: "/i/v0/e", status: 200, body: POSTHOG_OK },
  { protocol: "posthog", method: "OPTIONS", path: "/i/v0/e", status: 204, body: null },
  {
    protocol: "revenuecat",
    method: "POST",
    path: "/webhooks/revenuecat/",
    status: 200,
    body: { ok: true },
  },
  {
    protocol: "revenuecat",
    method: "OPTIONS",
    path: "/webhooks/revenuecat/",
    status: 204,
    body: null,
  },
];

function wireOf(stubResponses: readonly StubResponse[]): WireSpec {
  return { stubResponses } as WireSpec;
}

function verboseSplitHolds(wire: WireSpec, path: string): boolean {
  const verboseQuery = findStubResponseFor(wire, request({ path, query: "ip=1&verbose=1" }));
  const verboseForm = findStubResponseFor(
    wire,
    request({ path, body: utf8ToBytes("data=%7B%7D&verbose=1&ip=0") }),
  );
  const quiet = findStubResponseFor(wire, request({ path, query: "ip=1" }));
  const quietForm = findStubResponseFor(
    wire,
    request({ path, body: utf8ToBytes("data=%7B%7D&ip=1") }),
  );
  return (
    verboseQuery?.status === 200 &&
    JSON.stringify(verboseQuery.body) === JSON.stringify(VERBOSE_BODY) &&
    verboseForm?.status === 200 &&
    JSON.stringify(verboseForm.body) === JSON.stringify(VERBOSE_BODY) &&
    quiet?.status === 200 &&
    quiet.body === 1 &&
    quietForm?.status === 200 &&
    quietForm.body === 1
  );
}

function plainEntryFirst(stubs: readonly StubResponse[]): StubResponse[] {
  const groups = new Map<string, StubResponse[]>();
  const order: string[] = [];
  for (const stub of stubs) {
    const key = `${stub.method}\0${stub.path}`;
    const group = groups.get(key);
    if (group) group.push(stub);
    else {
      groups.set(key, [stub]);
      order.push(key);
    }
  }
  const out: StubResponse[] = [];
  for (const key of order) {
    const group = groups.get(key) ?? [];
    out.push(
      ...group.filter((stub) => stub.match === undefined),
      ...group.filter((stub) => stub.match !== undefined),
    );
  }
  return out;
}

function withoutMatch(stubs: readonly StubResponse[]): StubResponse[] {
  return stubs.map((stub) => {
    const { match: _match, ...rest } = stub;
    return rest;
  });
}

describe("request-aware stub lookup (H17)", () => {
  it("three-argument lookup matches the bb21da4 stub answers and Capture v1 additions", () => {
    const manifests = new Map(BUILTIN_PROTOCOLS.map((manifest) => [manifest.protocol, manifest]));
    for (const row of EXPECTED_STUB_ROUTES) {
      const manifest = manifests.get(row.protocol);
      expect(manifest, row.protocol).toBeDefined();
      if (!manifest) continue;
      const got = findStubResponse(manifest.wire, row.method, row.path);
      const label = `${row.protocol} ${row.method} ${row.path}`;
      expect(got?.status, label).toBe(row.status);
      expect(got?.body, label).toEqual(row.body);
    }

    const golden = EXPECTED_STUB_ROUTES.map(
      (row) => `${row.protocol} ${row.method} ${row.path}`,
    ).sort();
    const current: string[] = [];
    for (const manifest of BUILTIN_PROTOCOLS) {
      const seen = new Set<string>();
      for (const stub of manifest.wire.stubResponses) {
        const path = concretePath(stub.path);
        const key = `${manifest.protocol} ${stub.method.toUpperCase()} ${path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        current.push(key);
      }
    }
    expect(current.sort()).toEqual(golden);
  });

  it("ignores match when only method and path are supplied", () => {
    const wire = wireOf([
      {
        method: "POST",
        path: "/track",
        status: 200,
        match: { query: { verbose: "1" } },
        body: VERBOSE_BODY,
      },
      { method: "POST", path: "/track", status: 200, body: 1 },
    ]);
    expect(findStubResponse(wire, "post", "/track")?.body).toEqual(VERBOSE_BODY);
    expect(findStubResponseFor(wire, request({ path: "/track" }))?.body).toBe(1);
  });

  it("uses the first value when a query key is repeated", () => {
    // URLSearchParams.get returns the first value.
    expect(
      findStubResponseFor(
        mixpanelManifest.wire,
        request({ path: "/track", query: "verbose=1&verbose=0" }),
      )?.body,
    ).toEqual(VERBOSE_BODY);
    expect(
      findStubResponseFor(
        mixpanelManifest.wire,
        request({ path: "/track", query: "verbose=0&verbose=1" }),
      )?.body,
    ).toBe(1);
  });

  it("answers the verbose object or 1 on every Mixpanel ingest route", () => {
    for (const path of INGEST_ROUTES) {
      expect(verboseSplitHolds(mixpanelManifest.wire, path), path).toBe(true);
      expect(
        findStubResponseFor(mixpanelManifest.wire, request({ path, query: "verbose=0" }))?.body,
      ).toBe(1);
      expect(
        findStubResponseFor(mixpanelManifest.wire, request({ path, query: "Verbose=1" }))?.body,
      ).toBe(1);
    }
  });

  it("fails the verbose split when Mixpanel entries are reordered or the match is dropped", () => {
    const stubs = mixpanelManifest.wire.stubResponses;
    const reordered = { ...mixpanelManifest.wire, stubResponses: plainEntryFirst(stubs) };
    const dropped = { ...mixpanelManifest.wire, stubResponses: withoutMatch(stubs) };
    for (const path of ["/track", "/engage", "/groups"] as const) {
      expect(verboseSplitHolds(mixpanelManifest.wire, path)).toBe(true);
      expect(verboseSplitHolds(reordered, path)).toBe(false);
      expect(verboseSplitHolds(dropped, path)).toBe(false);
    }
  });

  it("lets the first matching entry win, including a header match", () => {
    const wire = wireOf([
      {
        method: "POST",
        path: "/v1/projects/:writeKey/settings",
        status: 200,
        match: { headers: { "X-Mode": "extra" } },
        body: { picked: "header" },
      },
      {
        method: "POST",
        path: "/v1/projects/:writeKey/settings",
        status: 200,
        body: { picked: "plain" },
      },
    ]);
    expect(
      findStubResponseFor(
        wire,
        request({
          path: "/v1/projects/sample/settings",
          headers: { "x-mode": "extra" },
        }),
      )?.body,
    ).toEqual({ picked: "header" });
    expect(
      findStubResponseFor(wire, request({ path: "/v1/projects/sample/settings" }))?.body,
    ).toEqual({ picked: "plain" });
  });

  it("returns undefined for an unknown route", () => {
    expect(
      findStubResponseFor(mixpanelManifest.wire, request({ path: "/not-a-mixpanel-route" })),
    ).toBeUndefined();
    expect(
      findStubResponse(mixpanelManifest.wire, "POST", "/not-a-mixpanel-route"),
    ).toBeUndefined();
  });
});

describe("recorder proxy body control (H17)", () => {
  it("answers an unknown route with 404 stub_unknown_route", async () => {
    const proxy = await createRecorderProxy({
      manifests: [mixpanelManifest],
      upstream: "stub",
      allowAnyKey: true,
    });
    try {
      const res = await fetch(`${proxy.url}/not-a-mixpanel-route`, { method: "POST" });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "stub_unknown_route" });
      expect(proxy.exchanges.at(-1)?.answeredBy).toBe("stub");
    } finally {
      await proxy.close();
    }
  });

  it("answers a planned fault body and status exactly once", async () => {
    const proxy = await createRecorderProxy({
      manifests: [mixpanelManifest],
      upstream: "stub",
      allowAnyKey: true,
      initialPlan: [
        {
          status: 200,
          body: { status: 0, error: "invalid token" },
          routes: "ingest",
        },
      ],
    });
    try {
      const first = await fetch(`${proxy.url}/track`, { method: "POST" });
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toContain("application/json");
      expect(await first.json()).toEqual({ status: 0, error: "invalid token" });
      expect(proxy.exchanges.at(-1)?.answeredBy).toBe("plan");

      const second = await fetch(`${proxy.url}/engage`, { method: "POST" });
      expect(second.status).toBe(200);
      expect(await second.json()).toBe(1);
      expect(proxy.exchanges.at(-1)?.answeredBy).toBe("stub");
    } finally {
      await proxy.close();
    }
  });

  it("serves the verbose and quiet Mixpanel bodies from the stub upstream", async () => {
    const proxy = await createRecorderProxy({
      manifests: [mixpanelManifest],
      upstream: "stub",
      allowAnyKey: true,
    });
    try {
      for (const path of ["/track", "/engage", "/groups"] as const) {
        const verbose = await fetch(`${proxy.url}${path}?verbose=1`, { method: "POST" });
        expect(verbose.status, path).toBe(200);
        expect(await verbose.json()).toEqual(VERBOSE_BODY);

        const form = await fetch(`${proxy.url}${path}`, {
          method: "POST",
          body: "verbose=1&ip=0",
        });
        expect(form.status, path).toBe(200);
        expect(await form.json()).toEqual(VERBOSE_BODY);

        const quiet = await fetch(`${proxy.url}${path}`, { method: "POST" });
        expect(quiet.status, path).toBe(200);
        expect(await quiet.json()).toBe(1);
      }
    } finally {
      await proxy.close();
    }
  });

  it("does not wait when delayMs is not a positive finite number", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (const delayMs of [Number.POSITIVE_INFINITY, 0, -1, Number.NaN]) {
        await expect(waitForPlannedDelay(delayMs)).resolves.toBeUndefined();
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delayMs waits before resolving and ignores a non-positive delay", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const order: string[] = [];
      const pending = waitForPlannedDelay(40).then(() => {
        order.push("done");
      });
      order.push("started");
      await vi.advanceTimersByTimeAsync(39);
      expect(order).toEqual(["started"]);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(order).toEqual(["started", "done"]);

      await expect(waitForPlannedDelay(undefined)).resolves.toBeUndefined();
      await expect(waitForPlannedDelay(0)).resolves.toBeUndefined();
      await expect(waitForPlannedDelay(-5)).resolves.toBeUndefined();
      await expect(waitForPlannedDelay(Number.NaN)).resolves.toBeUndefined();

      const ac = new AbortController();
      const abortedWait = waitForPlannedDelay(60_000, ac.signal);
      expect(vi.getTimerCount()).toBe(1);
      ac.abort();
      await expect(abortedWait).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delayMs delays the proxy answer", async () => {
    // Use real timers for live loopback HTTP: faking global setTimeout races
    // with TCP/HTTP delivery and interferes with Node 24 undici/http timers.
    // Measure from onArrival to response emission with a lower-bound check only
    // so scheduling jitter cannot cause false failures.
    let arrivedAt = 0;
    let emittedAt = 0;
    let capturedExchange: {
      method: string;
      path: string;
      status: number;
      answeredBy: string;
      responseBody: unknown;
    } | null = null;
    const proxy = await createRecorderProxy({
      manifests: [mixpanelManifest],
      upstream: "stub",
      allowAnyKey: true,
      initialPlan: [
        {
          status: 200,
          body: { status: 0, error: "held" },
          routes: "ingest",
          times: 1,
          delayMs: 200,
        },
      ],
      onArrival: () => {
        arrivedAt = performance.now();
      },
      onExchange: (detail) => {
        emittedAt = performance.now();
        capturedExchange = {
          method: detail.method,
          path: detail.path,
          status: detail.status,
          answeredBy: detail.answeredBy,
          responseBody: detail.responseBody,
        };
      },
    });
    try {
      const res = await fetch(`${proxy.url}/track`, { method: "POST" });
      const body = await res.json();
      const responseReceivedAt = performance.now();

      expect({ status: res.status, body }).toEqual({
        status: 200,
        body: { status: 0, error: "held" },
      });
      expect(proxy.getPlan()).toHaveLength(0);
      expect(arrivedAt).toBeGreaterThan(0);
      expect(emittedAt).toBeGreaterThanOrEqual(arrivedAt);
      // Allow a small margin for Node timer coalescing below the nominal 200ms delay.
      expect(emittedAt - arrivedAt).toBeGreaterThanOrEqual(180);
      expect(responseReceivedAt - arrivedAt).toBeGreaterThanOrEqual(180);
      expect(capturedExchange).toEqual({
        method: "POST",
        path: "/track",
        status: 200,
        answeredBy: "plan",
        responseBody: { status: 0, error: "held" },
      });
      const recorded = proxy.exchanges.find(
        (exchange) =>
          exchange.method === "POST" &&
          exchange.path === "/track" &&
          exchange.answeredBy === "plan",
      );
      expect(recorded).toMatchObject({
        method: "POST",
        path: "/track",
        status: 200,
        answeredBy: "plan",
      });
    } finally {
      await proxy.close();
    }
  });

  it("proxy.close() cancels a pending delayMs cleanly", async () => {
    let resolveArrived: (() => void) | undefined;
    const arrived = new Promise<void>((resolve) => {
      resolveArrived = resolve;
    });
    const proxy = await createRecorderProxy({
      manifests: [mixpanelManifest],
      upstream: "stub",
      allowAnyKey: true,
      initialPlan: [
        {
          status: 200,
          body: { status: 0, error: "held" },
          routes: "ingest",
          delayMs: 30_000,
        },
      ],
      onArrival: () => {
        resolveArrived?.();
      },
    });
    let closed = false;
    try {
      const pending = fetch(`${proxy.url}/track`, { method: "POST" }).then(
        () => "answered",
        () => "aborted",
      );
      await arrived;
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      const closeStarted = performance.now();
      await proxy.close();
      closed = true;
      const closeElapsedMs = performance.now() - closeStarted;
      expect(closeElapsedMs).toBeLessThan(2_000);
      await expect(pending).resolves.toBe("aborted");
    } finally {
      if (!closed) await proxy.close();
    }
  });

  it("serializes JSON null for HTTP 200 stub responses while keeping 204 responses empty", async () => {
    const exchanges: ProxyExchangeDetail[] = [];
    const proxy = await createRecorderProxy({
      manifests: [posthogManifest],
      upstream: "stub",
      allowAnyKey: true,
      onExchange: (detail) => {
        exchanges.push(detail);
      },
    });
    try {
      const remoteConfig = await fetch(
        `${proxy.url}/api/projects/@current/feature_flags/new-checkout/remote_config?token=${posthogManifest.wire.fakeKeys.python}`,
        { method: "GET" },
      );
      expect(remoteConfig.status).toBe(200);
      expect(remoteConfig.headers.get("content-length")).toBe("4");
      expect(await remoteConfig.text()).toBe("null");
      expect(exchanges.at(-1)?.responseBody).toBeNull();
      expect(exchanges.at(-1)?.responseBodyText).toBe("null");

      const preflight = await fetch(
        `${proxy.url}/api/projects/@current/feature_flags/new-checkout/remote_config`,
        { method: "OPTIONS" },
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("content-length")).toBeNull();
      expect(await preflight.text()).toBe("");
      expect(exchanges.at(-1)?.responseBodyText).toBe("");
    } finally {
      await proxy.close();
    }
  });

  describe("preserves empty and bodyless upstream responses separately from JSON null", () => {
    interface ForwardCase {
      readonly label: string;
      readonly status: number;
      readonly contentType?: string;
      readonly rawBody: string;
      readonly expectedText: string;
      readonly expectedContentLength: string | null;
      readonly expectedExchangeBody: unknown;
      readonly expectedExchangeText: string;
    }

    const forwardCases: readonly ForwardCase[] = [
      {
        label: "forwarded 200 JSON literal null",
        status: 200,
        contentType: "application/json",
        rawBody: "null",
        expectedText: "null",
        expectedContentLength: "4",
        expectedExchangeBody: null,
        expectedExchangeText: "null",
      },
      {
        label: "forwarded 200 JSON 0 bytes",
        status: 200,
        contentType: "application/json",
        rawBody: "",
        expectedText: "",
        expectedContentLength: "0",
        expectedExchangeBody: "",
        expectedExchangeText: "",
      },
      {
        label: "forwarded 200 text/plain 0 bytes",
        status: 200,
        contentType: "text/plain",
        rawBody: "",
        expectedText: "",
        expectedContentLength: "0",
        expectedExchangeBody: "",
        expectedExchangeText: "",
      },
      {
        label: "forwarded 200 text/plain OK",
        status: 200,
        contentType: "text/plain",
        rawBody: "OK",
        expectedText: "OK",
        expectedContentLength: "2",
        expectedExchangeBody: "OK",
        expectedExchangeText: "OK",
      },
      {
        label: "forwarded 204 empty",
        status: 204,
        rawBody: "",
        expectedText: "",
        expectedContentLength: null,
        expectedExchangeBody: null,
        expectedExchangeText: "",
      },
      {
        label: "forwarded 304 empty",
        status: 304,
        rawBody: "",
        expectedText: "",
        expectedContentLength: null,
        expectedExchangeBody: null,
        expectedExchangeText: "",
      },
    ];

    it.each(forwardCases)("$label", async (tc) => {
      const upstream = http.createServer((_req, res) => {
        const headers: Record<string, string> = {};
        if (tc.contentType) headers["content-type"] = tc.contentType;
        res.writeHead(tc.status, headers);
        res.end(tc.rawBody);
      });
      await new Promise<void>((resolve) => {
        upstream.listen(0, "127.0.0.1", () => resolve());
      });
      const upstreamPort = (upstream.address() as AddressInfo).port;
      const exchanges: ProxyExchangeDetail[] = [];
      const proxy = await createRecorderProxy({
        manifests: [posthogManifest],
        upstream: { forwardUrl: `http://127.0.0.1:${upstreamPort}` },
        allowAnyKey: true,
        onExchange: (detail) => {
          exchanges.push(detail);
        },
      });
      try {
        const res = await fetch(
          `${proxy.url}/api/projects/@current/feature_flags/new-checkout/remote_config?token=${posthogManifest.wire.fakeKeys.python}`,
          { method: "GET" },
        );
        expect(res.status).toBe(tc.status);
        expect(res.headers.get("content-length")).toBe(tc.expectedContentLength);
        expect(await res.text()).toBe(tc.expectedText);
        const detail = exchanges.at(-1);
        expect(detail).toBeDefined();
        expect(detail?.responseBody).toEqual(tc.expectedExchangeBody);
        expect(detail?.responseBodyText).toBe(tc.expectedExchangeText);
        if (tc.expectedContentLength === null) {
          expect(detail?.responseHeaders["content-length"]).toBeUndefined();
        }
      } finally {
        await proxy.close();
        await new Promise<void>((resolve, reject) => {
          upstream.close((err) => (err ? reject(err) : resolve()));
        });
      }
    });

    it.each([
      {
        label: "custom upstream 200 undefined body",
        status: 200,
        body: undefined,
        expectedText: "",
        expectedContentLength: null,
      },
      {
        label: "custom upstream 200 empty-string body",
        status: 200,
        body: "",
        expectedText: "",
        expectedContentLength: "0",
      },
      {
        label: "custom upstream 200 JSON null body",
        status: 200,
        body: null,
        expectedText: "null",
        expectedContentLength: "4",
      },
      {
        label: "custom upstream 304 with null body",
        status: 304,
        body: null,
        expectedText: "",
        expectedContentLength: null,
      },
    ])("$label", async (tc) => {
      const exchanges: ProxyExchangeDetail[] = [];
      const proxy = await createRecorderProxy({
        manifests: [posthogManifest],
        upstream: {
          handle: async () => ({
            status: tc.status,
            headers: tc.status === 304 ? {} : { "content-type": "application/json" },
            body: tc.body,
          }),
        },
        allowAnyKey: true,
        onExchange: (detail) => {
          exchanges.push(detail);
        },
      });
      try {
        const res = await fetch(
          `${proxy.url}/api/projects/@current/feature_flags/new-checkout/remote_config?token=${posthogManifest.wire.fakeKeys.python}`,
          { method: "GET" },
        );
        expect(res.status).toBe(tc.status);
        expect(await res.text()).toBe(tc.expectedText);
        if (tc.expectedContentLength === null) {
          expect(res.headers.get("content-length")).toBeNull();
        } else {
          expect(res.headers.get("content-length")).toBe(tc.expectedContentLength);
        }
        expect(exchanges.at(-1)?.responseBodyText).toBe(tc.expectedText);
      } finally {
        await proxy.close();
      }
    });

    it.each([
      {
        label: "stub 200 undefined body",
        body: undefined,
        expectedText: "",
        expectedContentLength: null,
      },
      {
        label: "stub 200 empty-string body",
        body: "",
        expectedText: "",
        expectedContentLength: "0",
      },
    ])("$label", async (tc) => {
      const stubManifest = {
        ...posthogManifest,
        wire: {
          ...posthogManifest.wire,
          stubResponses: [
            {
              method: "GET",
              path: "/api/projects/:projectId/feature_flags/:key/remote_config",
              status: 200,
              body: tc.body,
            },
          ],
        },
      };
      const exchanges: ProxyExchangeDetail[] = [];
      const proxy = await createRecorderProxy({
        manifests: [stubManifest],
        upstream: "stub",
        allowAnyKey: true,
        onExchange: (detail) => {
          exchanges.push(detail);
        },
      });
      try {
        const res = await fetch(
          `${proxy.url}/api/projects/@current/feature_flags/new-checkout/remote_config?token=${posthogManifest.wire.fakeKeys.python}`,
          { method: "GET" },
        );
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(tc.expectedText);
        if (tc.expectedContentLength === null) {
          expect(res.headers.get("content-length")).toBeNull();
        } else {
          expect(res.headers.get("content-length")).toBe(tc.expectedContentLength);
        }
        expect(exchanges.at(-1)?.responseBodyText).toBe(tc.expectedText);
      } finally {
        await proxy.close();
      }
    });
  });
});
