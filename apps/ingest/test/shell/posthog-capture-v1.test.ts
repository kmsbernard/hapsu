// spec: 6.2.adapters
// spec: 6.2.posthog-v1
// spec: 6.2.posthog-v1-responses
import { createExecutionContext, SELF, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { posthogAdapter } from "../../src/adapters/posthog/index.ts";
import { segmentAdapter } from "../../src/adapters/segment/index.ts";
import type { Env } from "../../src/env.ts";
import app from "../../src/index.ts";
import { QUARANTINE_COUNTERS_OBJECT_NAME } from "../../src/quarantine/object.ts";
import {
  captureLogs,
  fakeStreams,
  gzip,
  json,
  ORIGIN,
  POSTHOG_KEY,
  post,
  SEOUL_CF,
} from "./helpers.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.2.posthog-v1#target-sdks",
  "6.2.posthog-v1#routes",
  "6.2.posthog-v1#authentication",
  "6.2.posthog-v1#headers",
  "6.2.posthog-v1#compression-envelope",
  "6.2.posthog-v1#historical-migration",
  "6.2.posthog-v1#sender-classification",
  "6.2.posthog-v1#auxiliary-calls-snapshot",
  "6.2.posthog-v1#limits-quota",
  "6.2.posthog-v1#contract-tests",
  "6.2.posthog-v1-responses#accepted-every-event-stored-quarantined-on-its-own-or-discarded-as-snapshot",
  "6.2.posthog-v1-responses#malformed-body-bad-gzip-read-failure-or-post-auth-historical-migration-true",
  "6.2.posthog-v1-responses#missing-empty-unknown-or-revoked-authorization-bearer-write-key",
  "6.2.posthog-v1-responses#unknown-route-e-g-capture-v1-sent-to-a-worker-without-64",
  "6.2.posthog-v1-responses#body-5-mb-output-over-cap-or-batch-1-000-events",
  "6.2.posthog-v1-responses#unsupported-content-encoding",
  "6.2.posthog-v1-responses#rate-limit-byte-limit-or-byte-quota-exceeded",
  "6.2.posthog-v1-responses#events-stream-send-failure-quota-do-unavailable-config-error-or-unexpected-exception",
] as const;

const V1_ROUTES = [
  "/i/v1/analytics/events",
  "/i/v1/analytics/events/",
  "/i/v1/ai/events",
  "/i/v1/ai/events/",
] as const;

function v1Headers(extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${POSTHOG_KEY}`,
    "posthog-sdk-info": "posthog-python/8.15.2",
    "posthog-attempt": "1",
    "posthog-request-id": "01a25a14-0c00-7482-a888-f978c90b76b7",
    "posthog-request-timestamp": new Date().toISOString(),
    "user-agent": "posthog-python/8.15.2",
    ...extra,
  };
}

function v1Event(overrides: Record<string, unknown> = {}) {
  return {
    event: "order_completed",
    uuid: "01a25a14-0c00-7482-a888-000000000001",
    distinct_id: "user-v1-1",
    timestamp: new Date().toISOString(),
    options: {},
    properties: {
      amount: 42,
      $lib: "posthog-python",
      $lib_version: "8.15.2",
      $is_server: true,
      $geoip_disable: true,
    },
    ...overrides,
  };
}

function v1Body(events: unknown[] = [v1Event()], extra: Record<string, unknown> = {}) {
  return {
    created_at: new Date().toISOString(),
    batch: events,
    ...extra,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("6.2.adapters & 6.2.posthog-v1 wire contract", () => {
  it("6.2.posthog-v1#target-sdks accepts Python 8.15.2, Node 6.8.3, and RN 5.1.0 iOS/Android payloads alongside legacy v0 routes", async () => {
    const streams = fakeStreams();
    captureLogs();

    // Segment + PostHog (legacy + Capture v1) remain mounted together (spec 6.2.adapters).
    expect(segmentAdapter.ingestRoutes.some((r) => r.path === "/v1/batch")).toBe(true);
    expect(posthogAdapter.ingestRoutes.some((r) => r.path === "/batch/")).toBe(true);
    expect(posthogAdapter.ingestRoutes.some((r) => r.path === "/i/v1/analytics/events")).toBe(true);
    expect(posthogAdapter.ingestRoutes.some((r) => r.path === "/i/v1/ai/events")).toBe(true);

    const res = await post(
      "/i/v1/analytics/events",
      json(
        v1Body([
          v1Event({
            uuid: "01a25a14-0c00-7482-a888-000000000011",
            properties: { $lib: "posthog-python", $lib_version: "8.15.2", $is_server: true },
          }),
          v1Event({
            uuid: "01a25a14-0c00-7482-a888-000000000012",
            properties: { $lib: "posthog-node", $lib_version: "6.8.3", $is_server: true },
          }),
          v1Event({
            uuid: "01a25a14-0c00-7482-a888-000000000013",
            session_id: "rn-ios-sess",
            properties: {
              $lib: "posthog-react-native",
              $lib_version: "5.1.0",
              $os_name: "iOS",
              $os_version: "27.2",
              $app_version: "1.0.0",
            },
          }),
          v1Event({
            uuid: "01a25a14-0c00-7482-a888-000000000014",
            session_id: "rn-android-sess",
            properties: {
              $lib: "posthog-react-native",
              $lib_version: "5.1.0",
              $os_name: "Android",
              $os_version: "16",
              $app_version: "1.0.0",
            },
          }),
        ]),
      ),
      { headers: v1Headers() },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: {} });
    expect(
      streams.eventRows.map((r) => [r.sdk_name, r.sdk_version, r.platform, r.country_code]),
    ).toEqual([
      ["posthog-python", "8.15.2", "server", undefined],
      ["posthog-node", "6.8.3", "server", undefined],
      ["posthog-react-native", "5.1.0", "ios", "KR"],
      ["posthog-react-native", "5.1.0", "android", "KR"],
    ]);

    // Legacy /batch/ still returns { status: 1 } untouched.
    const legacyRes = await post(
      "/batch/",
      json({
        api_key: POSTHOG_KEY,
        batch: [v1Event({ uuid: "01a25a14-0c00-7482-a888-000000000015" })],
      }),
    );
    expect(legacyRes.status).toBe(200);
    expect(await legacyRes.json()).toEqual({ status: 1 });
  });

  it("6.2.posthog-v1#routes serves analytics and AI Capture v1 paths with/without trailing slash and answers CORS OPTIONS with 204", async () => {
    for (const routePath of V1_ROUTES) {
      const streams = fakeStreams();
      captureLogs();
      const postRes = await post(routePath, json(v1Body()), { headers: v1Headers() });
      expect(postRes.status, routePath).toBe(200);
      expect(await postRes.json()).toEqual({ results: {} });
      expect(streams.eventRows).toHaveLength(1);

      const corsRes = await SELF.fetch(`${ORIGIN}${routePath}`, {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example.com",
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization, content-type",
        },
      });
      expect(corsRes.status, `OPTIONS ${routePath}`).toBe(204);
      expect(corsRes.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
      expect(corsRes.headers.get("access-control-allow-credentials")).toBe("true");
    }

    for (const routePath of V1_ROUTES) {
      const route = posthogAdapter.ingestRoutes.find((r) => r.path === routePath);
      expect(route?.credential, routePath).toBe("write_key");
    }
  });

  it("6.2.posthog-v1#authentication reads exclusively from Authorization: Bearer, never logs key, and strips matching properties", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();

    // Case-insensitive Bearer scheme with extra whitespace succeeds and strips matching key properties.
    const okRes = await post(
      "/i/v1/analytics/events",
      json(
        v1Body([
          v1Event({
            properties: {
              $lib: "posthog-python",
              $lib_version: "8.15.2",
              token: POSTHOG_KEY,
              api_key: POSTHOG_KEY,
              $token: POSTHOG_KEY,
              keep: "yes",
            },
          }),
        ]),
      ),
      { headers: { authorization: `  bEaReR   ${POSTHOG_KEY}  ` } },
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ results: {} });
    expect(streams.eventRows).toHaveLength(1);
    expect(streams.eventRows[0]?.properties).toEqual({ keep: "yes" });
    expect(JSON.stringify(streams.eventRows)).not.toContain(POSTHOG_KEY);
    expect(logs.text()).not.toContain(POSTHOG_KEY);

    // Body api_key is NOT accepted as fallback on Capture v1.
    const fallbackRes = await post(
      "/i/v1/analytics/events",
      json({ api_key: POSTHOG_KEY, created_at: new Date().toISOString(), batch: [v1Event()] }),
    );
    expect(fallbackRes.status).toBe(401);
    expect(await fallbackRes.json()).toEqual({ error: "missing_write_key" });
  });

  it("6.2.posthog-v1#headers prefers PostHog-Request-Timestamp over created_at, makes PostHog-* optional, and never uses PostHog-Sdk-Info or User-Agent for classification", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
    const streams = fakeStreams();
    captureLogs();

    // Direct HTTP caller with no PostHog-* headers and misleading User-Agent/PostHog-Sdk-Info.
    const res = await post(
      "/i/v1/analytics/events",
      json({
        created_at: "2026-12-09T11:55:00.000Z",
        batch: [
          {
            event: "direct_http",
            uuid: "01a25a14-0c00-7482-a888-000000000021",
            distinct_id: "u1",
            timestamp: "2026-12-09T11:59:50.000Z",
            properties: {},
          },
        ],
      }),
      {
        headers: {
          authorization: `Bearer ${POSTHOG_KEY}`,
          "posthog-sdk-info": "posthog-react-native/5.1.0",
          "posthog-request-timestamp": "2026-12-09T11:59:58.000Z",
          "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
        },
        cf: SEOUL_CF,
      },
    );
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(1);
    // Preferred PostHog-Request-Timestamp (11:59:58Z) over created_at (11:55:00Z).
    expect(streams.eventRows[0]?.sent_at).toBe("2026-12-09T11:59:58.000000Z");
    expect(streams.eventRows[0]?.occurred_at).toBe("2026-12-09T11:59:52.000000Z");
    // Neither PostHog-Sdk-Info nor User-Agent classified this sender as client -> unknown, no Geo.
    expect(streams.eventRows[0]?.platform).toBe("unknown");
    expect(streams.eventRows[0]?.country_code).toBeUndefined();
  });

  it("6.2.posthog-v1#compression-envelope supports gzip, x-gzip, uncompressed JSON, empty batch, and rejects headerless gzip or ?compression=gzip-js", async () => {
    const streams = fakeStreams();
    captureLogs();

    // gzip + x-gzip both decompress and ingest.
    const gz = await gzip(json(v1Body([v1Event({ uuid: "gz-1" })])));
    for (const enc of ["gzip", "x-gzip"]) {
      const res = await post("/i/v1/analytics/events", gz, {
        headers: v1Headers({ "content-encoding": enc }),
      });
      expect(res.status, enc).toBe(200);
      expect(await res.json()).toEqual({ results: {} });
    }
    expect(streams.eventRows).toHaveLength(2);

    // Empty batch -> 200 {"results": {}} and 0 additional rows.
    const emptyRes = await post("/i/v1/analytics/events", json(v1Body([])), {
      headers: v1Headers(),
    });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ results: {} });
    expect(streams.eventRows).toHaveLength(2);

    // Headerless gzip (even with ?compression=gzip-js) is NOT sniffed on Capture v1 -> 400 malformed_body.
    const headerless = await post("/i/v1/analytics/events?compression=gzip-js", gz, {
      headers: v1Headers({ "content-type": "text/plain" }),
    });
    expect(headerless.status).toBe(400);
    expect(await headerless.json()).toEqual({ error: "malformed_body" });
  });

  it("6.2.posthog-v1#historical-migration rejects authenticated historical_migration: true post-auth with 400 and preserves 401 unauthenticated", async () => {
    for (const routePath of V1_ROUTES) {
      const streams = fakeStreams();
      captureLogs();
      const res = await post(routePath, json(v1Body([v1Event()], { historical_migration: true })), {
        headers: v1Headers(),
      });
      expect(res.status, routePath).toBe(400);
      expect(await res.json()).toEqual({
        type: "validation_error",
        code: "historical_migration_not_supported",
        detail: expect.stringContaining("hapsu import posthog"),
        attr: "historical_migration",
      });
      expect(streams.events).toEqual([]);
    }

    // Unauthenticated still receives 401.
    const unauth = await post(
      "/i/v1/analytics/events",
      json(v1Body([v1Event()], { historical_migration: true })),
      { headers: { authorization: "Bearer phc_unknown_key" } },
    );
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toEqual({ error: "unknown_write_key" });
  });

  it("6.2.posthog-v1#sender-classification applies Decision #19 strictly from properties.$lib", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post(
      "/i/v1/analytics/events",
      json(
        v1Body([
          // Known server SDK with mobile fields stays server (no Geo).
          v1Event({
            uuid: "s-1",
            properties: {
              $lib: "posthog-node",
              $lib_version: "6.8.3",
              $os_name: "iOS",
              $device_model: "iPhone16,1",
            },
          }),
          // Unlisted SDK with mobile proof infers client + sender_inferred=true.
          v1Event({
            uuid: "s-2",
            properties: {
              $lib: "acme-rn-wrapper",
              $os_name: "Android",
              $device_model: "Pixel 9",
            },
          }),
          // Unlisted SDK without mobile proof remains unknown (no Geo).
          v1Event({
            uuid: "s-3",
            properties: { $lib: "acme-backend", $is_server: true },
          }),
        ]),
      ),
      { headers: v1Headers(), cf: SEOUL_CF },
    );
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(3);
    expect(streams.eventRows[0]).toMatchObject({ platform: "server" });
    expect(streams.eventRows[0]?.country_code).toBeUndefined();
    expect(streams.eventRows[1]).toMatchObject({
      platform: "android",
      country_code: "KR",
      context: expect.objectContaining({
        hapsu: expect.objectContaining({ sender_inferred: true }),
      }),
    });
    expect(streams.eventRows[2]).toMatchObject({ platform: "unknown" });
    expect(streams.eventRows[2]?.country_code).toBeUndefined();
  });

  it("6.2.posthog-v1#auxiliary-calls-snapshot serves aux routes and discards $snapshot on Capture v1 with 200 {results: {}} and QuarantineCounters", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();

    // Aux routes used by RN 5.1.0, Python 8.15.2, and Node 6.8.3.
    const cfgRes = await SELF.fetch(`${ORIGIN}/array/${POSTHOG_KEY}/config`);
    expect(cfgRes.status).toBe(200);
    const flagsV2 = await SELF.fetch(`${ORIGIN}/flags/?v=2`, { method: "POST", body: "{}" });
    expect(flagsV2.status).toBe(200);
    const flagsV4 = await SELF.fetch(`${ORIGIN}/flags/?v=4`, { method: "POST", body: "{}" });
    expect(flagsV4.status).toBe(200);
    const defsRes = await SELF.fetch(`${ORIGIN}/flags/definitions`);
    expect(defsRes.status).toBe(200);

    // $snapshot discarded on Capture v1 and recorded in QuarantineCounters.
    const ctx = createExecutionContext();
    const snapReq = new Request(`${ORIGIN}/i/v1/analytics/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...v1Headers(),
      },
      body: json(
        v1Body([{ event: "$snapshot", uuid: "snap-1", distinct_id: "u1", properties: {} }]),
      ),
    });
    const snapRes = await app.fetch(snapReq, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(snapRes.status).toBe(200);
    expect(await snapRes.json()).toEqual({ results: {} });
    expect(streams.events).toEqual([]);
    expect(logs.requestLines()[0]?.discarded).toEqual({ "posthog.snapshot": 1 });

    const stub = env.QUARANTINE_COUNTERS?.getByName(QUARANTINE_COUNTERS_OBJECT_NAME);
    expect(stub).toBeDefined();
    if (stub) {
      const reply = await stub.query({ project_id: "proj_posthog" });
      expect(
        reply.rows.some(
          (r) => r.kind === "discarded" && r.reason === "posthog.snapshot" && r.count >= 1,
        ),
      ).toBe(true);
    }
  });

  it("6.2.posthog-v1#limits-quota enforces shell batch/body caps and WriteKeyQuota DO budget on Capture v1", async () => {
    fakeStreams();
    captureLogs();
    const quotaNamespace = env.WRITE_KEY_QUOTA as NonNullable<Env["WRITE_KEY_QUOTA"]>;
    const quotaSpy = vi.spyOn(quotaNamespace, "getByName");

    // Use a cold key so the isolate quota gate must perform a real WriteKeyQuota DO reservation.
    const ok = await post("/i/v1/analytics/events", json(v1Body()), {
      headers: v1Headers({ authorization: "Bearer FAKE_QUOTA_KEY_other" }),
    });
    expect(ok.status).toBe(200);
    expect(quotaSpy).toHaveBeenCalled();

    // Exceeds batch cap (1,001 events) -> 413 too_many_events.
    const tooMany = Array.from({ length: 1001 }, (_, i) => v1Event({ uuid: `m-${i}` }));
    const overBatch = await post("/i/v1/analytics/events", json(v1Body(tooMany)), {
      headers: v1Headers(),
    });
    expect(overBatch.status).toBe(413);
    expect(await overBatch.json()).toEqual({ error: "too_many_events" });
  });

  it("6.2.posthog-v1#contract-tests verifies both analytics and AI Capture v1 routes end to end", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post(
      "/i/v1/ai/events",
      json(
        v1Body([
          v1Event({
            event: "$ai_generation",
            uuid: "ai-1",
            properties: {
              $ai_model: "m-1",
              $ai_input_tokens: 12,
              $ai_output_tokens: 3,
              $lib: "posthog-python",
              $lib_version: "8.15.2",
            },
          }),
        ]),
      ),
      { headers: v1Headers() },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: {} });
    expect(streams.eventRows[0]).toMatchObject({
      event_kind: "track",
      event_name: "$ai_generation",
      source_protocol: "posthog",
      normalization_version: 2,
    });
  });
});

describe("6.2.posthog-v1-responses status and body matrix", () => {
  it("6.2.posthog-v1-responses#accepted-every-event-stored-quarantined-on-its-own-or-discarded-as-snapshot answers 200 {results: {}} and records quarantined rows", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const ctx = createExecutionContext();
    const req = new Request(`${ORIGIN}/i/v1/analytics/events`, {
      method: "POST",
      headers: { "content-type": "application/json", ...v1Headers() },
      body: json(
        v1Body([
          v1Event({ uuid: "valid-1" }),
          { event: "bad_row", uuid: "bad-1", properties: {} }, // missing distinct_id -> quarantined
          { event: "$snapshot", uuid: "snap-2", distinct_id: "u1", properties: {} }, // discarded
        ]),
      ),
    });
    const res = await app.fetch(req, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: {} });
    expect(streams.eventRows).toHaveLength(1);
    expect(logs.requestLines()[0]?.rejected).toEqual({ "posthog.distinct_id_missing": 1 });
    expect(logs.requestLines()[0]?.discarded).toEqual({ "posthog.snapshot": 1 });

    const stub = env.QUARANTINE_COUNTERS?.getByName(QUARANTINE_COUNTERS_OBJECT_NAME);
    if (stub) {
      const reply = await stub.query({ project_id: "proj_posthog" });
      expect(
        reply.rows.some(
          (r) =>
            r.kind === "quarantined" && r.reason === "posthog.distinct_id_missing" && r.count >= 1,
        ),
      ).toBe(true);
    }
  });

  it("6.2.posthog-v1-responses#malformed-body-bad-gzip-read-failure-or-post-auth-historical-migration-true returns 400 with stable error shapes", async () => {
    fakeStreams();
    captureLogs();

    const notJson = await post("/i/v1/analytics/events", "{bad", { headers: v1Headers() });
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toEqual({ error: "malformed_body" });

    const noBatch = await post(
      "/i/v1/analytics/events",
      json({ created_at: new Date().toISOString() }),
      {
        headers: v1Headers(),
      },
    );
    expect(noBatch.status).toBe(400);
    expect(await noBatch.json()).toEqual({ error: "malformed_body" });

    const badGzip = await post("/i/v1/analytics/events", "not-actually-gzip", {
      headers: v1Headers({ "content-encoding": "gzip" }),
    });
    expect(badGzip.status).toBe(400);
    expect(await badGzip.json()).toEqual({ error: "bad_gzip" });

    const histMig = await post(
      "/i/v1/analytics/events",
      json(v1Body([v1Event()], { historical_migration: true })),
      { headers: v1Headers() },
    );
    expect(histMig.status).toBe(400);
    expect(await histMig.json()).toMatchObject({
      type: "validation_error",
      code: "historical_migration_not_supported",
      attr: "historical_migration",
    });
  });

  it("6.2.posthog-v1-responses#missing-empty-unknown-or-revoked-authorization-bearer-write-key returns 401", async () => {
    fakeStreams();
    captureLogs();

    for (const auth of [undefined, "", "Bearer", "Bearer   ", "Basic dXNlcjo=", "phc_raw"]) {
      const headers: Record<string, string> = {};
      if (auth !== undefined) headers.authorization = auth;
      const res = await post("/i/v1/analytics/events", json(v1Body()), { headers });
      expect(res.status, `auth=${String(auth)}`).toBe(401);
      expect(await res.json()).toEqual({ error: "missing_write_key" });
    }

    const unknown = await post("/i/v1/analytics/events", json(v1Body()), {
      headers: { authorization: "Bearer phc_revoked_or_unknown_key" },
    });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: "unknown_write_key" });
  });

  it("6.2.posthog-v1-responses#unknown-route-e-g-capture-v1-sent-to-a-worker-without-64 returns 404 {error: not_found}", async () => {
    const res = await post("/i/v1/unknown/events", json(v1Body()), { headers: v1Headers() });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("6.2.posthog-v1-responses#body-5-mb-output-over-cap-or-batch-1-000-events returns 413", async () => {
    fakeStreams();
    captureLogs();

    const originalMaxBody = env.MAX_BODY_BYTES;
    const originalMaxWire = env.MAX_WIRE_BYTES;
    const originalMaxOutput = env.MAX_OUTPUT_BYTES;
    try {
      (env as unknown as Record<string, unknown>).MAX_WIRE_BYTES = "100";
      const wireOver = await post(
        "/i/v1/analytics/events",
        json(v1Body([v1Event({ properties: { pad: "x".repeat(200) } })])),
        { headers: v1Headers() },
      );
      expect(wireOver.status).toBe(413);
      expect(await wireOver.json()).toEqual({ error: "wire_too_large" });

      (env as unknown as Record<string, unknown>).MAX_WIRE_BYTES = "5000000";
      (env as unknown as Record<string, unknown>).MAX_BODY_BYTES = "100";
      const gzOver = await gzip(json(v1Body([v1Event({ properties: { pad: "a".repeat(300) } })])));
      const bodyOver = await post("/i/v1/analytics/events", gzOver, {
        headers: v1Headers({ "content-encoding": "gzip" }),
      });
      expect(bodyOver.status).toBe(413);
      expect(await bodyOver.json()).toEqual({ error: "body_too_large" });

      (env as unknown as Record<string, unknown>).MAX_BODY_BYTES = "5000000";
      (env as unknown as Record<string, unknown>).MAX_OUTPUT_BYTES = "100";
      const outOver = await post("/i/v1/analytics/events", json(v1Body()), {
        headers: v1Headers(),
      });
      expect(outOver.status).toBe(413);
      expect(await outOver.json()).toEqual({ error: "output_too_large" });
    } finally {
      (env as unknown as Record<string, unknown>).MAX_BODY_BYTES = originalMaxBody;
      (env as unknown as Record<string, unknown>).MAX_WIRE_BYTES = originalMaxWire;
      (env as unknown as Record<string, unknown>).MAX_OUTPUT_BYTES = originalMaxOutput;
    }
  });

  it("6.2.posthog-v1-responses#unsupported-content-encoding returns 415 {error: unsupported_encoding}", async () => {
    fakeStreams();
    captureLogs();
    for (const enc of ["br", "deflate", "zstd"]) {
      const res = await post("/i/v1/analytics/events", json(v1Body()), {
        headers: v1Headers({ "content-encoding": enc }),
      });
      expect(res.status, enc).toBe(415);
      expect(await res.json()).toEqual({ error: "unsupported_encoding" });
    }
  });

  it("6.2.posthog-v1-responses#rate-limit-byte-limit-or-byte-quota-exceeded returns 429 with Retry-After", async () => {
    fakeStreams();
    captureLogs();

    vi.spyOn(env.KEY_RATE_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const rl = await post("/i/v1/analytics/events", json(v1Body()), { headers: v1Headers() });
    expect(rl.status).toBe(429);
    expect(rl.headers.get("retry-after")).toBe("10");
    expect(await rl.json()).toEqual({ error: "rate_limited" });

    vi.spyOn(env.KEY_BYTES_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const bl = await post("/i/v1/analytics/events", json(v1Body()), { headers: v1Headers() });
    expect(bl.status).toBe(429);
    expect(bl.headers.get("retry-after")).toBe("10");
    expect(await bl.json()).toEqual({ error: "byte_limited" });

    // Quota DO exceeded -> 429 quota_exceeded with Retry-After <= 60 (using a fresh cold key).
    const quotaNamespace = env.WRITE_KEY_QUOTA as NonNullable<Env["WRITE_KEY_QUOTA"]>;
    vi.spyOn(quotaNamespace, "getByName").mockReturnValue({
      reserve: async () => ({
        granted: 0,
        expiresAt: Date.now() + 60_000,
        refused: { period: "hour", resetAt: Date.now() + 45_000 },
      }),
    } as never);
    const q = await post("/i/v1/analytics/events", json(v1Body()), {
      headers: v1Headers({ authorization: "Bearer FAKE_QUOTA_KEY_over" }),
    });
    expect(q.status).toBe(429);
    expect(Number(q.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect(await q.json()).toEqual({ error: "quota_exceeded" });
  });

  it("6.2.posthog-v1-responses#events-stream-send-failure-quota-do-unavailable-config-error-or-unexpected-exception returns 503", async () => {
    fakeStreams({ failEvents: true });
    captureLogs();
    const sendFail = await post("/i/v1/analytics/events", json(v1Body()), { headers: v1Headers() });
    expect(sendFail.status).toBe(503);
    expect(await sendFail.json()).toEqual({ error: "send_failed" });

    // Quota DO unavailable on a cold key with no prior grant -> 503 quota_unavailable.
    fakeStreams();
    const quotaNamespace = env.WRITE_KEY_QUOTA as NonNullable<Env["WRITE_KEY_QUOTA"]>;
    vi.spyOn(quotaNamespace, "getByName").mockReturnValue({
      reserve: async () => {
        throw new Error("do down");
      },
    } as never);
    const quotaDown = await post("/i/v1/analytics/events", json(v1Body()), {
      headers: v1Headers({ authorization: "Bearer FAKE_QUOTA_KEY_cold" }),
    });
    expect(quotaDown.status).toBe(503);
    expect(await quotaDown.json()).toEqual({ error: "quota_unavailable" });

    // Missing INGEST_WRITE_KEYS secret -> 503 config_error.
    const originalKeys = env.INGEST_WRITE_KEYS;
    try {
      (env as unknown as Record<string, unknown>).INGEST_WRITE_KEYS = "";
      const cfgErr = await post("/i/v1/analytics/events", json(v1Body()), { headers: v1Headers() });
      expect(cfgErr.status).toBe(503);
      expect(await cfgErr.json()).toEqual({ error: "config_error" });
    } finally {
      (env as unknown as Record<string, unknown>).INGEST_WRITE_KEYS = originalKeys;
    }
  });
});
