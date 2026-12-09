// spec: 6.2.mixpanel
// Mixpanel auxiliary routes, explicit `/import` refusal, and PostHog/Segment coexistence tests
// (brief §6.2 "Mixpanel Adapter" & "Mixpanel responses", issue #125 / I14).
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MIXPANEL_FLAGS_RESPONSE,
  MIXPANEL_IMPORT_REFUSAL_BODY,
  mixpanelAdapter,
  mixpanelAuxRoutes,
} from "../../src/adapters/mixpanel/index.ts";
import {
  DECIDE_RESPONSE,
  FLAG_DEFINITIONS_RESPONSE,
  FLAGS_RESPONSE,
  REMOTE_CONFIG_RESPONSE,
  SURVEYS_RESPONSE,
} from "../../src/adapters/posthog/aux.ts";
import {
  basic,
  captureLogs,
  fakeStreams,
  json,
  ORIGIN,
  POSTHOG_KEY,
  post,
  posthogBatch,
  SEGMENT_KEY,
  segmentBatch,
} from "./helpers.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = ["6.2.mixpanel#import", "6.2.mixpanel#auxiliary-calls"] as const;

const MIXPANEL_KEY = "FAKE_MIXPANEL_TOKEN_python000001";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Mixpanel /import refusal (brief §6.2, decision 15 / #109)", () => {
  it.each(["/import", "/import/"])(
    "6.2.mixpanel#import POST %s returns 400 import_not_supported without reading body, auth, rate limits, or emitting rows",
    async (path) => {
      const streams = fakeStreams();
      const logs = captureLogs();
      const ipLimit = vi.spyOn(env.IP_RATE_LIMITER, "limit");
      const keyLimit = vi.spyOn(env.KEY_RATE_LIMITER, "limit");

      // Unauthenticated, malformed body, and bad gzip header: none are read or validated.
      for (const init of [
        { method: "POST" },
        { method: "POST", body: "{not-valid-json" },
        {
          method: "POST",
          headers: {
            "content-encoding": "gzip",
            authorization: "Basic invalid",
          },
          body: "not-a-gzip-stream",
        },
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: json([
            {
              event: "historical_signup",
              properties: { token: MIXPANEL_KEY, distinct_id: "u1", time: 1700000000 },
            },
          ]),
        },
      ]) {
        const res = await SELF.fetch(`${ORIGIN}${path}`, init);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ status: 0, error: "import_not_supported" });
      }

      expect(streams.eventRows).toEqual([]);
      expect(streams.edgeRows).toEqual([]);
      expect(ipLimit).not.toHaveBeenCalled();
      expect(keyLimit).not.toHaveBeenCalled();
      expect(logs.requestLines()).toEqual([]);
    },
  );

  it("GET /import and GET /import/ return 404 not_found", async () => {
    for (const path of ["/import", "/import/"]) {
      const res = await SELF.fetch(`${ORIGIN}${path}`, { method: "GET" });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });

  it("does not collide with Segment POST /v1/import", async () => {
    const streams = fakeStreams();
    captureLogs();

    const segRes = await post("/v1/import", json(segmentBatch(1)), {
      headers: { authorization: basic(SEGMENT_KEY) },
    });
    expect(segRes.status).toBe(200);
    expect(await segRes.json()).toEqual({ success: true });
    expect(streams.eventRows).toHaveLength(1);
    expect(streams.eventRows[0]).toMatchObject({
      source_protocol: "segment",
      event_name: "Order Completed",
    });

    // Mixpanel POST /import still returns 400 and emits no additional rows.
    const mpRes = await SELF.fetch(`${ORIGIN}/import`, {
      method: "POST",
      headers: { authorization: basic(SEGMENT_KEY), "content-type": "application/json" },
      body: json(segmentBatch(1)),
    });
    expect(mpRes.status).toBe(400);
    expect(await mpRes.json()).toEqual(MIXPANEL_IMPORT_REFUSAL_BODY);
    expect(streams.eventRows).toHaveLength(1);
  });
});

describe("Mixpanel auxiliary routes (brief §6.2)", () => {
  it("lists Mixpanel's dedicated aux routes and never echoes tokens or query strings", () => {
    expect(mixpanelAuxRoutes.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /flags",
      "GET /flags/",
      "POST /record",
      "POST /record/",
      "GET /settings",
      "GET /settings/",
      "POST /import",
      "POST /import/",
    ]);
    expect(mixpanelAdapter.auxRoutes).toBe(mixpanelAuxRoutes);

    const secret = "mp_secret_token_never_echo";
    for (const route of mixpanelAuxRoutes) {
      const res = route.respond(
        {
          method: route.method,
          path: route.path,
          query: new URLSearchParams({ token: secret, mp_lib: "python" }),
          headers: new Headers({ authorization: `Basic ${btoa(`${secret}:`)}` }),
        },
        {},
      );
      expect(JSON.stringify(res)).not.toContain(secret);
    }
  });

  it.each([
    ["GET", "/flags", 200, { code: 200, flags: {} }],
    ["GET", "/flags/", 200, { code: 200, flags: {} }],
    [
      "GET",
      "/flags?mp_lib=python&lib_version=5.6.0&token=secret_tok",
      200,
      { code: 200, flags: {} },
    ],
    ["GET", "/flags/?token=secret_tok", 200, { code: 200, flags: {} }],
    ["GET", "/flags/definitions", 200, { flags: [], group_type_mapping: {}, cohorts: {} }],
    ["GET", "/flags/definitions/", 200, { flags: [], group_type_mapping: {}, cohorts: {} }],
    [
      "GET",
      "/flags/definitions?mp_lib=python&lib_version=5.6.0&token=secret_tok",
      200,
      { flags: [], group_type_mapping: {}, cohorts: {} },
    ],
    ["POST", "/record", 200, {}],
    ["POST", "/record/", 200, {}],
    ["GET", "/settings", 200, { sdk_config: { config: {} } }],
    ["GET", "/settings/", 200, { sdk_config: { config: {} } }],
    ["GET", "/settings/?token=secret_tok", 200, { sdk_config: { config: {} } }],
  ] as const)(
    "6.2.mixpanel#auxiliary-calls %s %s returns %i with fixed body, zero rows, and no rate-limit/log side effects",
    async (method, path, expectedStatus, expectedBody) => {
      const streams = fakeStreams();
      const logs = captureLogs();
      const ipLimit = vi.spyOn(env.IP_RATE_LIMITER, "limit");

      const res = await SELF.fetch(`${ORIGIN}${path}`, {
        method,
        ...(method === "POST"
          ? {
              headers: { "content-type": "application/octet-stream" },
              body: new Uint8Array([0xff, 0x00, 0xfe, 0x01]),
            }
          : {}),
      });
      expect(res.status).toBe(expectedStatus);
      const body = await res.json();
      expect(body).toEqual(expectedBody);
      expect(JSON.stringify(body)).not.toContain("secret_tok");
      expect(streams.eventRows).toEqual([]);
      expect(streams.edgeRows).toEqual([]);
      expect(ipLimit).not.toHaveBeenCalled();
      expect(logs.requestLines()).toEqual([]);
    },
  );

  it.each([
    "/flags",
    "/flags/",
    "/flags/definitions",
    "/flags/definitions/",
    "/record",
    "/record/",
    "/settings",
    "/settings/",
    "/import",
    "/import/",
  ])("answers CORS preflight (OPTIONS) and echoes Origin with credentials on %s", async (path) => {
    const origin = "https://app.example.test";
    const preflight = await SELF.fetch(`${ORIGIN}${path}`, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method":
          path.startsWith("/record") || path.startsWith("/import") ? "POST" : "GET",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("keeps unsupported legacy Mixpanel GET transports and wrong methods on 404", async () => {
    for (const [method, path] of [
      ["GET", "/track?data=e30%3D"],
      ["GET", "/engage?data=e30%3D"],
      ["GET", "/groups?data=e30%3D"],
      ["GET", "/record"],
      ["GET", "/record/"],
      ["POST", "/settings"],
      ["POST", "/settings/"],
    ] as const) {
      const res = await SELF.fetch(`${ORIGIN}${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });
});

describe("PostHog and Segment coexistence on shared & nearby paths", () => {
  it("separates GET /flags (Mixpanel) from POST /flags (PostHog) with and without trailing slash", async () => {
    const streams = fakeStreams();

    for (const path of ["/flags", "/flags/", "/flags/?v=2", "/flags/?v=4&config=true"]) {
      const phRes = await SELF.fetch(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: json({ api_key: POSTHOG_KEY, distinct_id: "u1" }),
      });
      expect(phRes.status, `PostHog POST ${path}`).toBe(200);
      expect(await phRes.json()).toEqual(FLAGS_RESPONSE);
    }

    for (const path of ["/flags", "/flags/", "/flags?mp_lib=python&token=tok"]) {
      const mpRes = await SELF.fetch(`${ORIGIN}${path}`, { method: "GET" });
      expect(mpRes.status, `Mixpanel GET ${path}`).toBe(200);
      expect(await mpRes.json()).toEqual(MIXPANEL_FLAGS_RESPONSE);
    }

    expect(streams.eventRows).toEqual([]);
  });

  it("serves shared GET /flags/definitions for both PostHog and Mixpanel callers", async () => {
    for (const path of ["/flags/definitions", "/flags/definitions/"]) {
      const phRes = await SELF.fetch(`${ORIGIN}${path}?token=${POSTHOG_KEY}`, {
        method: "GET",
        headers: {
          authorization: "Bearer phx_fake_personal_key",
          "user-agent": "posthog-python/8.15.2",
        },
      });
      expect(phRes.status).toBe(200);
      expect(await phRes.json()).toEqual(FLAG_DEFINITIONS_RESPONSE);

      const mpRes = await SELF.fetch(
        `${ORIGIN}${path}?mp_lib=python&lib_version=5.6.0&token=${MIXPANEL_KEY}`,
        {
          method: "GET",
          headers: { authorization: basic(MIXPANEL_KEY) },
        },
      );
      expect(mpRes.status).toBe(200);
      const mpBody = (await mpRes.json()) as Record<string, unknown>;
      expect(mpBody).toEqual(FLAG_DEFINITIONS_RESPONSE);
      expect(mpBody.flags).toEqual([]);
    }
  });

  it("preserves all remaining PostHog aux and ingest routes alongside Mixpanel", async () => {
    const streams = fakeStreams();
    captureLogs();

    const decide = await SELF.fetch(`${ORIGIN}/decide/?v=3`, { method: "POST", body: "{}" });
    expect(decide.status).toBe(200);
    expect(await decide.json()).toEqual(DECIDE_RESPONSE);

    const config = await SELF.fetch(`${ORIGIN}/array/${POSTHOG_KEY}/config`);
    expect(config.status).toBe(200);
    expect(await config.json()).toEqual(REMOTE_CONFIG_RESPONSE);

    const surveys = await SELF.fetch(`${ORIGIN}/api/surveys/?token=${POSTHOG_KEY}`);
    expect(surveys.status).toBe(200);
    expect(await surveys.json()).toEqual(SURVEYS_RESPONSE);

    const localEval = await SELF.fetch(
      `${ORIGIN}/api/feature_flag/local_evaluation?token=${POSTHOG_KEY}`,
    );
    expect(localEval.status).toBe(200);
    expect(await localEval.json()).toEqual(FLAG_DEFINITIONS_RESPONSE);

    const remoteConfig = await SELF.fetch(
      `${ORIGIN}/api/projects/@current/feature_flags/flag_a/remote_config`,
    );
    expect(remoteConfig.status).toBe(200);
    expect(await remoteConfig.json()).toBeNull();

    // PostHog legacy /batch/ and Capture v1 /i/v1/analytics/events still ingest normally.
    const legacyRes = await post("/batch/", json(posthogBatch(1)));
    expect(legacyRes.status).toBe(200);
    expect(await legacyRes.json()).toEqual({ status: 1 });

    const v1Res = await post(
      "/i/v1/analytics/events",
      json({
        created_at: "2026-12-09T12:00:00.000Z",
        batch: [
          {
            event: "v1_coexist_event",
            distinct_id: "u1",
            uuid: "019c0000-0000-7000-8000-000000000001",
            timestamp: "2026-12-09T12:00:00.000Z",
            properties: { $lib: "posthog-python", $lib_version: "8.15.2" },
          },
        ],
      }),
      { headers: { authorization: `Bearer ${POSTHOG_KEY}` } },
    );
    expect(v1Res.status).toBe(200);
    expect(await v1Res.json()).toEqual({ results: {} });

    // Segment short screen route `/v1/s` still ingests normally.
    const segScreenRes = await post(
      "/v1/s",
      json({
        type: "screen",
        name: "Home",
        userId: "u1",
        messageId: "seg-screen-coexist-1",
        timestamp: "2026-12-09T12:00:00.000Z",
        context: { library: { name: "analytics.js", version: "1.84.4" } },
      }),
      { headers: { authorization: basic(SEGMENT_KEY) } },
    );
    expect(segScreenRes.status).toBe(200);
    expect(await segScreenRes.json()).toEqual({ success: true });

    expect(streams.eventRows).toHaveLength(3);
  });

  it("preserves fractional seconds on Mixpanel /track (spec §6.2 difference #5 local assertion)", async () => {
    const streams = fakeStreams();
    captureLogs();
    const nowMs = Date.now();
    const floatSec = Math.floor(nowMs / 1000 - 10) + 0.456;

    const res = await post(
      "/track?verbose=1",
      json([
        {
          event: "fractional_time_check",
          properties: {
            token: MIXPANEL_KEY,
            distinct_id: "u-frac",
            time: floatSec,
            $insert_id: "frac-id-1",
            mp_lib: "python",
          },
        },
      ]),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 1, error: null });
    expect(streams.eventRows).toHaveLength(1);
    const occurredAt = String(streams.eventRows[0]?.occurred_at ?? "");
    expect(occurredAt).toMatch(/\.456000Z$|\.456Z$/);
  });
});
