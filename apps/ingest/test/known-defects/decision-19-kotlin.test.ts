/**
 * Decision 19 (issue #113): sender classification for unlisted SDK library names & `analytics-kotlin`.
 *
 * - Strict server allowlist: known server SDKs (`analytics-node`, `analytics-python`,
 *   `posthog-python`, `posthog-node`, etc.) stay `server` (no Geo, device columns NULL,
 *   Segment emits `observed` edge) even when a payload carries spoofed mobile OS + device fields.
 *   Unlisted libraries are never inferred as server.
 * - `analytics-kotlin` (Segment): classified as explicit `client` (`platform = 'android'`, gets
 *   Geo, no `sender_inferred`, no `observed` edge) ONLY when `context.os.name` is Android
 *   (case-insensitive); classified as `unknown` (no Geo, no `observed` edge) when `context.os.name`
 *   is missing or non-Android (e.g., JVM Linux/macOS/Windows).
 * - Unlisted libraries (Segment & PostHog): inferred as `client` (gets Geo + stamps
 *   `context.hapsu.sender_inferred = true`) ONLY when the payload proves a mobile device:
 *     - Segment: mobile OS (`ios` / `ipados` / `android`) + non-empty string `context.device.model`
 *       or `context.device.id`.
 *     - PostHog: mobile OS (`$os_name` or `$os` in `ios` / `ipados` / `android`) + non-empty string
 *       `$device_model`, `$model`, or `$device_id`, and NOT `$geoip_disable: true`.
 * - Never uses HTTP `User-Agent` headers (or `context.userAgent` / `$raw_user_agent`) for
 *   sender classification.
 */
import { describe, expect, it } from "vitest";
import {
  basic,
  captureLogs,
  fakeStreams,
  json,
  POSTHOG_KEY,
  post,
  SEGMENT_KEY,
  SEOUL_CF,
} from "../shell/helpers.ts";

const MOBILE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

describe("decision 19: sender classification for unlisted SDKs & analytics-kotlin (#113)", () => {
  describe("Segment: analytics-kotlin (Android-guarded)", () => {
    it.each(["Android", "android", "ANDROID"])(
      "classifies analytics-kotlin on %s as explicit client with Geo, no sender_inferred, and no observed edge",
      async (osName) => {
        const streams = fakeStreams();
        captureLogs();
        const res = await post(
          "/v1/track",
          json({
            event: "Application Opened",
            userId: "user-1",
            anonymousId: "anon-1",
            messageId: `msg-kotlin-${osName}`,
            timestamp: "2026-12-09T00:00:00.000Z",
            context: {
              library: { name: "analytics-kotlin", version: "1.22.0" },
              os: { name: osName, version: "14" },
            },
          }),
          { headers: { authorization: basic(SEGMENT_KEY) }, cf: SEOUL_CF },
        );

        expect(res.status).toBe(200);
        expect(streams.eventRows).toHaveLength(1);
        const row = streams.eventRows[0] as Record<string, unknown>;
        expect(row).toMatchObject({
          platform: "android",
          os_name: "android",
          os_version: "14",
          country_code: "KR",
          sdk_name: "analytics-kotlin",
        });
        expect((row.context as Record<string, unknown>).hapsu).toEqual({
          geo: { region: "Seoul", city: "Seoul" },
        });
        expect(streams.edgeRows).toEqual([]);
      },
    );

    it.each([
      ["JVM Linux", { os: { name: "Linux", version: "6.8" } }, "unknown", "linux"],
      ["JVM macOS", { os: { name: "Mac OS X", version: "15.1" } }, "unknown", "mac os x"],
      ["JVM Windows", { os: { name: "Windows", version: "11" } }, "unknown", "windows"],
      ["missing OS", {}, "unknown", undefined],
      [
        "non-Android OS even with device.model",
        { os: { name: "iOS", version: "18.1" }, device: { model: "iPhone16,2" } },
        "ios",
        "ios",
      ],
    ])(
      "classifies analytics-kotlin with %s as unknown (no Geo, no sender_inferred, no observed edge)",
      async (_label, extraCtx, expectedPlatform, expectedOs) => {
        const streams = fakeStreams();
        captureLogs();
        const res = await post(
          "/v1/track",
          json({
            event: "Server Job Finished",
            userId: "user-1",
            anonymousId: "anon-1",
            messageId: "msg-kotlin-jvm",
            timestamp: "2026-12-09T00:00:00.000Z",
            context: {
              library: { name: "analytics-kotlin", version: "1.22.0" },
              ...extraCtx,
            },
          }),
          {
            headers: {
              authorization: basic(SEGMENT_KEY),
              "user-agent": MOBILE_USER_AGENT,
            },
            cf: SEOUL_CF,
          },
        );

        expect(res.status).toBe(200);
        expect(streams.eventRows).toHaveLength(1);
        const row = streams.eventRows[0] as Record<string, unknown>;
        expect(row.platform).toBe(expectedPlatform);
        expect(row.os_name).toBe(expectedOs);
        expect(row.country_code).toBeUndefined();
        expect((row.context as Record<string, unknown>).hapsu).toBeUndefined();
        expect(streams.edgeRows).toEqual([]);
      },
    );

    it.each([
      [
        "batch Android inherited by event without os",
        {
          library: { name: "analytics-kotlin", version: "1.22.0" },
          os: { name: "Android", version: "14" },
        },
        {},
        "android",
        "android",
        "KR",
      ],
      [
        "event Linux overrides batch Android",
        {
          library: { name: "analytics-kotlin", version: "1.22.0" },
          os: { name: "Android", version: "14" },
        },
        { os: { name: "Linux", version: "6.8" } },
        "unknown",
        "linux",
        undefined,
      ],
      [
        "event Android overrides batch Linux",
        {
          library: { name: "analytics-kotlin", version: "1.22.0" },
          os: { name: "Linux", version: "6.8" },
        },
        { os: { name: "Android", version: "15" } },
        "android",
        "android",
        "KR",
      ],
      [
        "event empty os object clears batch Android",
        {
          library: { name: "analytics-kotlin", version: "1.22.0" },
          os: { name: "Android", version: "14" },
        },
        { os: {} },
        "unknown",
        undefined,
        undefined,
      ],
    ])(
      "enforces batch vs per-event OS override precedence on POST /v1/batch: %s",
      async (_label, batchContext, eventContext, expectedPlatform, expectedOs, expectedCountry) => {
        const streams = fakeStreams();
        captureLogs();
        const res = await post(
          "/v1/batch",
          json({
            context: batchContext,
            batch: [
              {
                type: "track",
                event: "Batch Event",
                userId: "user-1",
                anonymousId: "anon-1",
                messageId: "msg-kotlin-batch-precedence",
                timestamp: "2026-12-09T00:00:00.000Z",
                context: eventContext,
              },
            ],
          }),
          { headers: { authorization: basic(SEGMENT_KEY) }, cf: SEOUL_CF },
        );

        expect(res.status).toBe(200);
        expect(streams.eventRows).toHaveLength(1);
        const row = streams.eventRows[0] as Record<string, unknown>;
        expect(row.platform).toBe(expectedPlatform);
        expect(row.os_name).toBe(expectedOs);
        expect(row.country_code).toBe(expectedCountry);
        expect((row.context as Record<string, unknown>).hapsu).toEqual(
          expectedCountry ? { geo: { region: "Seoul", city: "Seoul" } } : undefined,
        );
        expect(streams.edgeRows).toEqual([]);
      },
    );
  });

  describe("Segment: unlisted library mobile-payload fallback & strict server allowlist", () => {
    it.each([
      [
        "iOS + device.model",
        {
          library: { name: "analytics-flutter", version: "1.0.0" },
          os: { name: "iOS", version: "18.1" },
          device: { model: "iPhone16,2" },
        },
        "ios",
      ],
      [
        "iPadOS + device.id",
        {
          library: { name: "custom-mobile-sdk", version: "2.0.0" },
          os: { name: "iPadOS", version: "18.1" },
          device: { id: "dev-ipad-1" },
        },
        "ios",
      ],
      [
        "android (lowercase) + device.id",
        {
          library: { name: "custom-android-sdk", version: "0.1.0" },
          os: { name: "android", version: "15" },
          device: { id: "dev-pixel-1" },
        },
        "android",
      ],
    ])(
      "infers client for unlisted Segment library with %s (gets Geo + context.hapsu.sender_inferred = true, no observed edge)",
      async (_label, ctx, expectedPlatform) => {
        const streams = fakeStreams();
        captureLogs();
        const res = await post(
          "/v1/track",
          json({
            event: "App Opened",
            userId: "user-1",
            anonymousId: "anon-1",
            messageId: "msg-unlisted-mobile",
            timestamp: "2026-12-09T00:00:00.000Z",
            context: ctx,
          }),
          { headers: { authorization: basic(SEGMENT_KEY) }, cf: SEOUL_CF },
        );

        expect(res.status).toBe(200);
        const row = streams.eventRows[0] as Record<string, unknown>;
        expect(row.platform).toBe(expectedPlatform);
        expect(row.country_code).toBe("KR");
        expect((row.context as Record<string, unknown>).hapsu).toEqual({
          geo: { region: "Seoul", city: "Seoul" },
          sender_inferred: true,
        });
        expect(streams.edgeRows).toEqual([]);
      },
    );

    it.each([
      [
        "desktop OS with device.model & device.id",
        {
          library: { name: "custom-desktop-sdk", version: "1.0.0" },
          os: { name: "macOS", version: "15.1" },
          device: { model: "MacBookPro18,1", id: "mac-1" },
        },
      ],
      [
        "mobile OS without device.model or device.id",
        {
          library: { name: "custom-sdk", version: "1.0.0" },
          os: { name: "iOS", version: "18.1" },
        },
      ],
      [
        "mobile OS with blank device.model & device.id",
        {
          library: { name: "custom-sdk", version: "1.0.0" },
          os: { name: "Android", version: "14" },
          device: { model: "   ", id: "" },
        },
      ],
      [
        "only HTTP User-Agent and context.userAgent (NO User-Agent heuristic)",
        {
          library: { name: "custom-sdk", version: "1.0.0" },
          userAgent: MOBILE_USER_AGENT,
        },
      ],
    ])(
      "keeps unlisted Segment library as unknown (no Geo, no sender_inferred) when %s",
      async (_label, ctx) => {
        const streams = fakeStreams();
        captureLogs();
        const res = await post(
          "/v1/track",
          json({
            event: "App Opened",
            userId: "user-1",
            anonymousId: "anon-1",
            messageId: "msg-unlisted-unknown",
            timestamp: "2026-12-09T00:00:00.000Z",
            context: ctx,
          }),
          {
            headers: {
              authorization: basic(SEGMENT_KEY),
              "user-agent": MOBILE_USER_AGENT,
            },
            cf: SEOUL_CF,
          },
        );

        expect(res.status).toBe(200);
        const row = streams.eventRows[0] as Record<string, unknown>;
        expect(row.country_code).toBeUndefined();
        expect((row.context as Record<string, unknown>).hapsu).toBeUndefined();
        expect(streams.edgeRows).toEqual([]);
      },
    );

    it.each(["analytics-node", "@segment/analytics-node", "analytics-python", "Analytics-Node"])(
      "never overrides known Segment server SDK %s even with spoofed mobile OS + device model/id",
      async (serverLib) => {
        const streams = fakeStreams();
        captureLogs();
        const res = await post(
          "/v1/track",
          json({
            event: "Order Completed",
            userId: "user-1",
            anonymousId: "anon-1",
            messageId: "msg-server-spoof",
            timestamp: "2026-12-09T00:00:00.000Z",
            context: {
              library: { name: serverLib, version: "1.0.0" },
              os: { name: "iOS", version: "18.1" },
              app: { version: "3.0.0" },
              device: { model: "iPhone16,2", id: "dev-spoof" },
            },
          }),
          {
            headers: {
              authorization: basic(SEGMENT_KEY),
              "user-agent": MOBILE_USER_AGENT,
            },
            cf: SEOUL_CF,
          },
        );

        expect(res.status).toBe(200);
        const row = streams.eventRows[0] as Record<string, unknown>;
        expect(row.platform).toBe("server");
        expect(row.os_name).toBeUndefined();
        expect(row.os_version).toBeUndefined();
        expect(row.app_version).toBeUndefined();
        expect(row.country_code).toBeUndefined();
        expect((row.context as Record<string, unknown>).hapsu).toBeUndefined();
        // Known server SDK still emits observed identity edge.
        expect(streams.edgeRows).toHaveLength(1);
        expect(streams.edgeRows[0]).toMatchObject({ edge_type: "observed" });
      },
    );
  });

  describe("PostHog: unlisted library mobile-payload fallback & strict server allowlist", () => {
    it.each([
      [
        "$os iOS + $device_model",
        { $lib: "custom-posthog-ios", $os: "iOS", $device_model: "iPhone16,2" },
        "ios",
      ],
      [
        "$os_name Android + $model",
        { $lib: "custom-posthog-android", $os_name: "Android", $model: "Pixel 9" },
        "android",
      ],
      [
        "$os iPadOS + $device_id",
        { $lib: "custom-posthog-ipad", $os: "iPadOS", $device_id: "ipad-dev-1" },
        "ios",
      ],
    ])(
      "infers client for unlisted PostHog $lib with %s (gets Geo + context.hapsu.sender_inferred = true)",
      async (_label, properties, expectedPlatform) => {
        const streams = fakeStreams();
        captureLogs();
        const res = await post(
          "/capture/",
          json({
            api_key: POSTHOG_KEY,
            event: "app_opened",
            distinct_id: "user-1",
            uuid: "0192f0c0-0000-7000-8000-000000000019",
            timestamp: "2026-12-09T00:00:00.000Z",
            properties,
          }),
          { cf: SEOUL_CF },
        );

        expect(res.status).toBe(200);
        const row = streams.eventRows[0] as Record<string, unknown>;
        expect(row.platform).toBe(expectedPlatform);
        expect(row.country_code).toBe("KR");
        expect((row.context as Record<string, unknown>).hapsu).toEqual({
          geo: { region: "Seoul", city: "Seoul" },
          sender_inferred: true,
        });
      },
    );

    it("does NOT infer client for unlisted PostHog mobile payload when $geoip_disable is true", async () => {
      const streams = fakeStreams();
      captureLogs();
      const res = await post(
        "/capture/",
        json({
          api_key: POSTHOG_KEY,
          event: "app_opened",
          distinct_id: "user-1",
          uuid: "0192f0c0-0000-7000-8000-000000000020",
          timestamp: "2026-12-09T00:00:00.000Z",
          properties: {
            $lib: "custom-posthog-mobile",
            $os: "iOS",
            $device_model: "iPhone16,2",
            $device_id: "dev-1",
            $geoip_disable: true,
          },
        }),
        { cf: SEOUL_CF },
      );

      expect(res.status).toBe(200);
      const row = streams.eventRows[0] as Record<string, unknown>;
      expect(row.country_code).toBeUndefined();
      expect((row.context as Record<string, unknown>).hapsu).toBeUndefined();
    });

    it.each([
      [
        "desktop OS with $device_model",
        { $lib: "custom-desktop", $os: "Mac OS X", $device_model: "MacBookPro18,1" },
      ],
      ["mobile OS without device fields", { $lib: "custom-mobile", $os: "Android" }],
      [
        "only HTTP User-Agent + $raw_user_agent (NO User-Agent heuristic)",
        { $lib: "custom-sdk", $raw_user_agent: MOBILE_USER_AGENT },
      ],
    ])(
      "keeps unlisted PostHog $lib as unknown (no Geo, no sender_inferred) when %s",
      async (_label, properties) => {
        const streams = fakeStreams();
        captureLogs();
        const res = await post(
          "/capture/",
          json({
            api_key: POSTHOG_KEY,
            event: "app_opened",
            distinct_id: "user-1",
            uuid: "0192f0c0-0000-7000-8000-000000000021",
            timestamp: "2026-12-09T00:00:00.000Z",
            properties,
          }),
          {
            headers: { "user-agent": MOBILE_USER_AGENT },
            cf: SEOUL_CF,
          },
        );

        expect(res.status).toBe(200);
        const row = streams.eventRows[0] as Record<string, unknown>;
        expect(row.country_code).toBeUndefined();
        expect((row.context as Record<string, unknown>).hapsu).toBeUndefined();
      },
    );

    it.each(["posthog-python", "posthog-node", "PostHog-Python"])(
      "never overrides known PostHog server SDK %s even with spoofed mobile OS + device fields",
      async (serverLib) => {
        const streams = fakeStreams();
        captureLogs();
        const res = await post(
          "/capture/",
          json({
            api_key: POSTHOG_KEY,
            event: "order_completed",
            distinct_id: "user-1",
            uuid: "0192f0c0-0000-7000-8000-000000000022",
            timestamp: "2026-12-09T00:00:00.000Z",
            properties: {
              $lib: serverLib,
              $os: "iOS",
              $os_version: "18.1",
              $app_version: "2.0.0",
              $device_model: "iPhone16,2",
              $device_id: "dev-spoof",
            },
          }),
          {
            headers: { "user-agent": MOBILE_USER_AGENT },
            cf: SEOUL_CF,
          },
        );

        expect(res.status).toBe(200);
        const row = streams.eventRows[0] as Record<string, unknown>;
        expect(row.platform).toBe("server");
        expect(row.os_name).toBeUndefined();
        expect(row.os_version).toBeUndefined();
        expect(row.app_version).toBeUndefined();
        expect(row.country_code).toBeUndefined();
        expect((row.context as Record<string, unknown>).hapsu).toBeUndefined();
      },
    );
  });
});
