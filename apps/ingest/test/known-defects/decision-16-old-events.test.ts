/**
 * Decision 16 (issue #110): handling of events older than 30 days & PostHog `historical_migration: true`.
 *
 * - Authenticated PostHog live ingest requests with `historical_migration: true` are rejected
 *   with a PostHog-shaped 400 validation error directing the operator to `hapsu import posthog`,
 *   emitting zero rows and zero pipeline sends.
 * - Unauthenticated requests carrying `historical_migration: true` still return 401 (auth runs
 *   before the rejection so behavior is never leaked to unauthenticated callers).
 * - Ordinary >30-day events (PostHog with `historical_migration: false` or omitted, and Segment
 *   `/v1/batch`, `/v1/import`, and single-event routes) continue to return 200 with
 *   `time_basis = 'reset_past'`, `occurred_at = received_at`, and `original_at` preserved.
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env.ts";
import {
  basic,
  captureLogs,
  fakeStreams,
  gzip,
  json,
  POSTHOG_KEY,
  post,
  SEGMENT_KEY,
} from "../shell/helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const OLD_TIMESTAMP = "2020-01-01T00:00:00.000Z";
const OLD_TIMESTAMP_STORED = "2020-01-01T00:00:00.000000Z";

function posthogOldBatch(extraTop: Record<string, unknown> = {}) {
  return {
    api_key: POSTHOG_KEY,
    sent_at: new Date().toISOString(),
    batch: [
      {
        event: "order_completed",
        distinct_id: "user-old",
        uuid: "0192f0c0-0000-7000-8000-000000000016",
        timestamp: OLD_TIMESTAMP,
        properties: { $lib: "posthog-python", $lib_version: "7.91.4" },
      },
    ],
    ...extraTop,
  };
}

function segmentOldEvent() {
  return {
    type: "track",
    event: "Order Completed",
    userId: "user-old",
    messageId: "msg-old",
    timestamp: OLD_TIMESTAMP,
    context: { library: { name: "analytics-python", version: "2.4.0" } },
  };
}

describe("decision 16: old events & PostHog historical_migration (#110)", () => {
  it.each([
    "/batch/",
    "/batch",
    "/i/v0/ai/batch/",
    "/i/v0/ai/batch",
    "/capture/",
    "/capture",
    "/e/",
    "/e",
  ])(
    "rejects authenticated PostHog %s with historical_migration: true using a PostHog-shaped 400 and stores 0 rows",
    async (path) => {
      const streams = fakeStreams();
      const logs = captureLogs();
      const res = await post(path, json(posthogOldBatch({ historical_migration: true })));

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        type: "validation_error",
        code: "historical_migration_not_supported",
        detail: expect.stringContaining("hapsu import posthog"),
        attr: "historical_migration",
      });
      expect(streams.events).toEqual([]);
      expect(streams.edges).toEqual([]);
      expect(logs.requestLines()[0]).toMatchObject({
        status: 400,
        outcome: "historical_migration_not_supported",
        project_id: "proj_posthog",
      });
      expect(logs.text()).not.toContain(POSTHOG_KEY);
    },
  );

  it.each(["/capture/", "/e/"])(
    "rejects authenticated single-event PostHog %s with historical_migration: true",
    async (path) => {
      const streams = fakeStreams();
      captureLogs();
      const res = await post(
        path,
        json({
          api_key: POSTHOG_KEY,
          historical_migration: true,
          event: "order_completed",
          distinct_id: "user-old",
          timestamp: OLD_TIMESTAMP,
        }),
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        type: "validation_error",
        code: "historical_migration_not_supported",
        detail: expect.stringContaining("hapsu import posthog"),
        attr: "historical_migration",
      });
      expect(streams.events).toEqual([]);
      expect(streams.edges).toEqual([]);
    },
  );

  it.each([
    "/i/v1/analytics/events",
    "/i/v1/analytics/events/",
    "/i/v1/ai/events",
    "/i/v1/ai/events/",
  ])(
    "rejects authenticated PostHog Capture v1 %s with historical_migration: true using a PostHog-shaped 400 and stores 0 rows",
    async (path) => {
      const streams = fakeStreams();
      const logs = captureLogs();
      const res = await post(
        path,
        json({
          created_at: new Date().toISOString(),
          historical_migration: true,
          batch: [
            {
              event: "order_completed",
              distinct_id: "user-old",
              uuid: "0192f0c0-0000-7000-8000-000000000116",
              timestamp: OLD_TIMESTAMP,
              options: {},
              properties: { $lib: "posthog-python", $lib_version: "8.15.2" },
            },
          ],
        }),
        { headers: { authorization: `Bearer ${POSTHOG_KEY}` } },
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        type: "validation_error",
        code: "historical_migration_not_supported",
        detail: expect.stringContaining("hapsu import posthog"),
        attr: "historical_migration",
      });
      expect(streams.events).toEqual([]);
      expect(streams.edges).toEqual([]);
      expect(logs.requestLines()[0]).toMatchObject({
        status: 400,
        outcome: "historical_migration_not_supported",
        project_id: "proj_posthog",
      });
      expect(logs.text()).not.toContain(POSTHOG_KEY);
    },
  );

  it("still returns 401 for unauthenticated PostHog historical_migration: true (missing or unknown api_key)", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();

    const { api_key: _omitted, ...missingKeyBody } = posthogOldBatch({
      historical_migration: true,
    });
    const missing = await post("/batch/", json(missingKeyBody));
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "missing_write_key" });

    const badKey = "phc_unknown_historical_migration_key";
    const unknown = await post(
      "/batch/",
      json(posthogOldBatch({ api_key: badKey, historical_migration: true })),
    );
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: "unknown_write_key" });

    expect(streams.events).toEqual([]);
    expect(streams.edges).toEqual([]);
    expect(logs.text()).not.toContain(badKey);
  });

  it("accepts PostHog >30d events when historical_migration is false or omitted with time_basis reset_past and original_at preserved", async () => {
    for (const extra of [{ historical_migration: false }, {}]) {
      const streams = fakeStreams();
      captureLogs();
      const res = await post("/batch/", json(posthogOldBatch(extra)));

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 1 });
      expect(streams.eventRows).toHaveLength(1);
      const row = streams.eventRows[0] as Record<string, unknown>;
      expect(row.time_basis).toBe("reset_past");
      expect(row.occurred_at).toBe(row.received_at);
      expect(row.original_at).toBe(OLD_TIMESTAMP_STORED);
    }
  });

  it("preserves reset_past with original_at for Segment >30d events on /v1/batch, /v1/import, and /v1/track", async () => {
    const cases: [string, unknown][] = [
      ["/v1/batch", { batch: [segmentOldEvent()] }],
      ["/v1/import", { batch: [segmentOldEvent()] }],
      ["/v1/track", segmentOldEvent()],
    ];

    for (const [path, body] of cases) {
      const streams = fakeStreams();
      captureLogs();
      const res = await post(path, json(body), {
        headers: { authorization: basic(SEGMENT_KEY) },
      });

      expect(res.status, path).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(streams.eventRows).toHaveLength(1);
      const row = streams.eventRows[0] as Record<string, unknown>;
      expect(row.time_basis).toBe("reset_past");
      expect(row.occurred_at).toBe(row.received_at);
      expect(row.original_at).toBe(OLD_TIMESTAMP_STORED);
    }
  });

  it("does not trigger migration 400 for non-boolean top-level historical_migration or nested event/property flags", async () => {
    for (const nonBoolean of ["true", 1, null]) {
      const streams = fakeStreams();
      captureLogs();
      const res = await post(
        "/batch/",
        json(posthogOldBatch({ historical_migration: nonBoolean })),
      );
      expect(res.status, `top-level ${JSON.stringify(nonBoolean)}`).toBe(200);
      expect(await res.json()).toEqual({ status: 1 });
      expect(streams.eventRows).toHaveLength(1);
      const row = streams.eventRows[0] as Record<string, unknown>;
      expect(row.time_basis).toBe("reset_past");
      expect(row.original_at).toBe(OLD_TIMESTAMP_STORED);
    }

    const streams = fakeStreams();
    captureLogs();
    const res = await post(
      "/batch/",
      json({
        api_key: POSTHOG_KEY,
        sent_at: new Date().toISOString(),
        batch: [
          {
            event: "order_completed",
            distinct_id: "user-old",
            uuid: "0192f0c0-0000-7000-8000-000000000017",
            timestamp: OLD_TIMESTAMP,
            historical_migration: true,
            properties: {
              $lib: "posthog-python",
              $lib_version: "7.91.4",
              historical_migration: true,
            },
          },
        ],
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 1 });
    expect(streams.eventRows).toHaveLength(1);
    const row = streams.eventRows[0] as Record<string, unknown>;
    expect(row.time_basis).toBe("reset_past");
    expect(row.original_at).toBe(OLD_TIMESTAMP_STORED);
    expect(row.properties).toMatchObject({ historical_migration: true });
  });

  it("rejects gzip-compressed historical_migration: true with 400, zero rows, and zero quota admission", async () => {
    const quotaNamespace = env.WRITE_KEY_QUOTA as NonNullable<Env["WRITE_KEY_QUOTA"]>;
    const quotaSpy = vi.spyOn(quotaNamespace, "getByName");
    const body = await gzip(json(posthogOldBatch({ historical_migration: true })));

    const cases: [string, Record<string, string>][] = [
      ["/batch/", { "content-encoding": "gzip" }],
      ["/batch/?compression=gzip-js", {}],
      // Headerless gzip sniffing (posthog-js style on /e/)
      ["/e/", { "content-type": "text/plain" }],
    ];

    for (const [path, headers] of cases) {
      const streams = fakeStreams();
      captureLogs();
      const res = await post(path, body, { headers });
      expect(res.status, path).toBe(400);
      expect(await res.json()).toEqual({
        type: "validation_error",
        code: "historical_migration_not_supported",
        detail: expect.stringContaining("hapsu import posthog"),
        attr: "historical_migration",
      });
      expect(streams.events).toEqual([]);
      expect(streams.edges).toEqual([]);
    }
    expect(quotaSpy).not.toHaveBeenCalled();
  });

  it("includes CORS headers on migration 400, does not consume output-byte quota, and enforces rate/byte limiters first", async () => {
    const streams = fakeStreams();
    captureLogs();
    const quotaNamespace = env.WRITE_KEY_QUOTA as NonNullable<Env["WRITE_KEY_QUOTA"]>;
    const quotaSpy = vi.spyOn(quotaNamespace, "getByName");

    const origin = "https://app.example.com";
    const corsRes = await post("/batch/", json(posthogOldBatch({ historical_migration: true })), {
      headers: { origin },
    });
    expect(corsRes.status).toBe(400);
    expect(corsRes.headers.get("access-control-allow-origin")).toBe(origin);
    expect(corsRes.headers.get("access-control-allow-credentials")).toBe("true");
    expect(corsRes.headers.get("content-type")).toContain("application/json");
    expect(quotaSpy).not.toHaveBeenCalled();

    // Exhausted per-key request limiter returns 429 before the migration 400 hook.
    vi.spyOn(env.KEY_RATE_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const rateRes = await post("/batch/", json(posthogOldBatch({ historical_migration: true })));
    expect(rateRes.status).toBe(429);
    expect(await rateRes.json()).toEqual({ error: "rate_limited" });

    // Exhausted per-key byte limiter returns 429 before the migration 400 hook.
    vi.spyOn(env.KEY_BYTES_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const byteRes = await post("/batch/", json(posthogOldBatch({ historical_migration: true })));
    expect(byteRes.status).toBe(429);
    expect(await byteRes.json()).toEqual({ error: "byte_limited" });

    expect(streams.events).toEqual([]);
    expect(streams.edges).toEqual([]);
    expect(quotaSpy).not.toHaveBeenCalled();
  });
});
