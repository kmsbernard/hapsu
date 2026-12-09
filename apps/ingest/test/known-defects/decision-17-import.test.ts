/**
 * Decision 17 (issue #111): support Segment `POST /v1/import` as an alias of `POST /v1/batch`
 * for `analytics-ruby`, `analytics-java`, `Analytics.NET`, and classic `analytics-android`
 * (accepted, not verified by live recording in v0).
 *
 * Verifies Basic Auth / body writeKey, batch parsing, gzip, auth failures (401), quota &
 * rate-limiting (429), malformed payloads (400), and >30d timestamp normalization preserved.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env.ts";
import app from "../../src/index.ts";
import type { WriteKeyQuota } from "../../src/quota/object.ts";
import { SecretKeyResolver } from "../../src/shell/keys.ts";
import {
  basic,
  captureLogs,
  fakeStreams,
  gzip,
  json,
  ORIGIN,
  post,
  SEGMENT_KEY,
  SEOUL_CF,
} from "../shell/helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

function importBody(
  libraryName = "analytics-ruby",
  extraMessage: Record<string, unknown> = {},
  extraTop: Record<string, unknown> = {},
) {
  return {
    batch: [
      {
        type: "track",
        event: "Order Completed",
        userId: "user-import",
        messageId: "msg-import",
        timestamp: new Date().toISOString(),
        context: { library: { name: libraryName, version: "2.2.0" } },
        ...extraMessage,
      },
    ],
    ...extraTop,
  };
}

describe("decision 17: Segment POST /v1/import alias of /v1/batch (#111)", () => {
  it("accepts a valid batch with Basic Auth for server SDKs (Ruby, Java, .NET) without Geo", async () => {
    for (const library of ["analytics-ruby", "analytics-java", "Analytics.NET"]) {
      const streams = fakeStreams();
      captureLogs();
      const res = await post("/v1/import", json(importBody(library)), {
        headers: { authorization: basic(SEGMENT_KEY) },
      });
      expect(res.status, library).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(streams.eventRows).toHaveLength(1);
      expect(streams.eventRows[0]).toMatchObject({
        project_id: "proj_segment_py",
        source_protocol: "segment",
        event_name: "Order Completed",
        distinct_id: "user-import",
        platform: "server",
      });
      expect(streams.eventRows[0]?.country_code).toBeUndefined();
    }
  });

  it("accepts classic analytics-android with client Geo enrichment and body writeKey", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post(
      "/v1/import",
      json(importBody("analytics-android", {}, { writeKey: "FAKE_WRITE_KEY_rn" })),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(streams.eventRows).toHaveLength(1);
    expect(streams.eventRows[0]).toMatchObject({
      project_id: "proj_segment_rn",
      source_protocol: "segment",
      platform: "android",
      country_code: "KR",
    });
  });

  it("accepts gzip-compressed /v1/import batches", async () => {
    const streams = fakeStreams();
    captureLogs();
    const compressed = await gzip(json(importBody("analytics-java")));
    const res = await post("/v1/import", compressed, {
      headers: {
        authorization: basic(SEGMENT_KEY),
        "content-encoding": "gzip",
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(streams.eventRows).toHaveLength(1);
  });

  it("returns 401 when write key is missing or unknown", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();

    const missing = await post("/v1/import", json(importBody()));
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "missing_write_key" });

    const unknown = await post("/v1/import", json(importBody()), {
      headers: { authorization: basic("revoked-import-key") },
    });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: "unknown_write_key" });

    expect(streams.eventRows).toHaveLength(0);
    expect(logs.text()).not.toContain("revoked-import-key");
  });

  it("returns 400 on malformed JSON, non-array batch, or corrupt gzip", async () => {
    const streams = fakeStreams();
    captureLogs();
    const headers = { authorization: basic(SEGMENT_KEY) };

    const badJson = await post("/v1/import", "{not json", { headers });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ error: "malformed_body" });

    const badBatch = await post("/v1/import", json({ batch: "nope" }), { headers });
    expect(badBatch.status).toBe(400);
    expect(await badBatch.json()).toEqual({ error: "malformed_body" });

    const badGzip = await post("/v1/import", json(importBody()), {
      headers: { ...headers, "content-encoding": "gzip" },
    });
    expect(badGzip.status).toBe(400);
    expect(await badGzip.json()).toEqual({ error: "bad_gzip" });

    expect(streams.eventRows).toHaveLength(0);
  });

  it("enforces WriteKeyQuota (429 quota_exceeded with Retry-After) and rate limiting on /v1/import", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const quotaKey = "FAKE_IMPORT_QUOTA_EXHAUSTED_KEY";
    const resolver = await SecretKeyResolver.fromSecret(
      JSON.stringify({ [quotaKey]: "proj_import_quota" }),
    );
    const resolved = await resolver.resolve(quotaKey);
    expect(resolved).not.toBeNull();
    const limiterKey = resolved?.limiterKey as string;
    const ns = env.WRITE_KEY_QUOTA as NonNullable<Env["WRITE_KEY_QUOTA"]>;

    await runInDurableObject(ns.getByName(limiterKey), (_: WriteKeyQuota, state) => {
      state.storage.sql.exec("DELETE FROM budget");
      state.storage.sql.exec("INSERT INTO budget VALUES ('day', 1)");
    });

    const testEnv: Env = {
      ...env,
      INGEST_WRITE_KEYS: JSON.stringify({ [quotaKey]: "proj_import_quota" }),
    };
    const quotaRes = await app.fetch(
      new Request(`${ORIGIN}/v1/import`, {
        method: "POST",
        body: json(importBody()),
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "192.0.2.17",
          authorization: basic(quotaKey),
        },
        cf: SEOUL_CF,
      } as RequestInit),
      testEnv,
    );
    expect(quotaRes.status).toBe(429);
    expect(await quotaRes.json()).toEqual({ error: "quota_exceeded" });
    const retryAfter = Number(quotaRes.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(logs.text()).not.toContain(quotaKey);

    vi.spyOn(env.KEY_RATE_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const rateRes = await post("/v1/import", json(importBody()), {
      headers: { authorization: basic(SEGMENT_KEY) },
    });
    expect(rateRes.status).toBe(429);
    expect(await rateRes.json()).toEqual({ error: "rate_limited" });

    expect(streams.eventRows).toHaveLength(0);
  });

  it("preserves existing >30d timestamp normalization (reset_past) on /v1/import", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post(
      "/v1/import",
      json(importBody("analytics-ruby", { timestamp: "2020-01-01T00:00:00.000Z" })),
      { headers: { authorization: basic(SEGMENT_KEY) } },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(streams.eventRows).toHaveLength(1);
    const row = streams.eventRows[0] as Record<string, unknown>;
    expect(row.time_basis).toBe("reset_past");
    expect(row.occurred_at).toBe(row.received_at);
  });
});
