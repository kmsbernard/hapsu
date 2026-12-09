// spec: 6.2.mixpanel
// spec: 6.2.mixpanel-responses
// spec: 6.2.common.3
// spec: 6.2.common.5
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureLogs, fakeStreams, gzip, ORIGIN, SEOUL_CF } from "../../shell/helpers.ts";

const MIXPANEL_PY_KEY = "FAKE_MIXPANEL_TOKEN_python000001";
const MIXPANEL_WEB_KEY = "FAKE_MIXPANEL_TOKEN_web000000001";
const MIXPANEL_RN_KEY = "FAKE_MIXPANEL_TOKEN_rn0000000001";

afterEach(() => {
  vi.restoreAllMocks();
});

function post(
  path: string,
  body: BodyInit,
  headers: Record<string, string> = { "content-type": "application/json" },
) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers,
    body,
    cf: SEOUL_CF,
  } as RequestInit);
}

describe("Mixpanel Worker routes & responses (spec 6.2.mixpanel, 6.2.mixpanel-responses)", () => {
  it("accepts /track, /engage, /groups with and without trailing slash; bare 1 vs verbose=1 object", async () => {
    const streams = fakeStreams();

    // Non-verbose /track/ → bare 1
    const r1 = await post(
      "/track/",
      JSON.stringify([
        {
          event: "order_completed",
          properties: {
            token: MIXPANEL_RN_KEY,
            distinct_id: "$device:d1",
            $device_id: "d1",
            mp_lib: "react-native",
            $os: "iOS",
            time: Date.now(),
          },
        },
      ]),
    );
    expect(r1.status).toBe(200);
    expect(await r1.json()).toBe(1);

    // Verbose query /track?verbose=1 → {"status":1,"error":null}
    const r2 = await post(
      "/track?verbose=1",
      JSON.stringify({
        event: "signup",
        properties: {
          token: MIXPANEL_WEB_KEY,
          distinct_id: "u1",
          mp_lib: "web",
          time: Date.now() / 1000,
        },
      }),
    );
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ status: 1, error: null });

    // Verbose form /engage → {"status":1,"error":null}
    const r3 = await post(
      "/engage",
      new URLSearchParams({
        data: JSON.stringify({
          $token: MIXPANEL_PY_KEY,
          $distinct_id: "u1",
          $set: { plan: "pro" },
        }),
        verbose: "1",
        ip: "0",
      }).toString(),
      { "content-type": "application/x-www-form-urlencoded" },
    );
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({ status: 1, error: null });

    // Non-verbose /groups/ → bare 1
    const r4 = await post(
      "/groups/",
      JSON.stringify([
        {
          $token: MIXPANEL_RN_KEY,
          $group_key: "company",
          $group_id: "acme",
          $set: { seats: 5 },
        },
      ]),
    );
    expect(r4.status).toBe(200);
    expect(await r4.json()).toBe(1);

    // Every emitted row passes stream pre-validation (spec 6.2.common.3).
    expect(streams.eventRows).toHaveLength(4);
    for (const row of streams.eventRows) {
      expect(eventsRowSchema.safeParse(row).success).toBe(true);
    }
    for (const edge of streams.edgeRows) {
      expect(identityEdgesRowSchema.safeParse(edge).success).toBe(true);
    }
  });

  it("answers legacy GET /track?data=... with 404 not_found", async () => {
    const res = await SELF.fetch(`${ORIGIN}/track?data=e30=`, { method: "GET" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("answers unknown/missing/empty-array token with 200 status:0 invalid token and stores nothing", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();

    const unknown = await post(
      "/track",
      JSON.stringify([
        { event: "e", properties: { token: "FAKE_UNKNOWN_TOKEN", distinct_id: "u" } },
      ]),
    );
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({ status: 0, error: "invalid token" });

    const emptyArr = await post("/track", "[]");
    expect(emptyArr.status).toBe(200);
    expect(await emptyArr.json()).toEqual({ status: 0, error: "invalid token" });

    const nullFirst = await post(
      "/track",
      JSON.stringify([
        null,
        { event: "e", properties: { token: MIXPANEL_PY_KEY, distinct_id: "u" } },
      ]),
    );
    expect(nullFirst.status).toBe(200);
    expect(await nullFirst.json()).toEqual({ status: 0, error: "invalid token" });

    expect(streams.eventRows).toHaveLength(0);
    expect(logs.requestLines()[0]?.outcome).toBe("unknown_write_key");
  });

  it("answers malformed_body and bad_gzip with 200 status:0, and accepts valid gzip", async () => {
    const streams = fakeStreams();

    const badJson = await post("/track", "{bad-json");
    expect(badJson.status).toBe(200);
    expect(await badJson.json()).toEqual({ status: 0, error: "malformed_body" });

    const badGzip = await post("/track", new Uint8Array([0x1f, 0x8b, 0x08, 0xff]), {
      "content-type": "application/json",
      "content-encoding": "gzip",
    });
    expect(badGzip.status).toBe(200);
    expect(await badGzip.json()).toEqual({ status: 0, error: "bad_gzip" });

    const goodGzip = await post(
      "/track",
      await gzip(
        JSON.stringify([
          {
            event: "gz_ok",
            properties: { token: MIXPANEL_PY_KEY, distinct_id: "u1", mp_lib: "python" },
          },
        ]),
      ),
      { "content-type": "application/json", "content-encoding": "gzip" },
    );
    expect(goodGzip.status).toBe(200);
    expect(await goodGzip.json()).toBe(1);
    expect(streams.eventRows).toHaveLength(1);
  });

  it("quarantines bad sibling records (e.g. [valid, null]) and returns 200 with valid rows stored", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();

    const res = await post(
      "/track/",
      JSON.stringify([
        {
          event: "good",
          properties: { token: MIXPANEL_RN_KEY, distinct_id: "u1", mp_lib: "react-native" },
        },
        null,
        { event: "wrong_tok", properties: { token: MIXPANEL_PY_KEY, distinct_id: "u2" } },
      ]),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toBe(1);
    expect(streams.eventRows).toHaveLength(1);
    expect(logs.requestLines()[0]?.rejected).toEqual({
      "mixpanel.record_not_object": 1,
      "mixpanel.token_mismatch": 1,
    });
  });

  it("enforces caps (413/415), rate limits (429 with Retry-After), and 503 send_failed shape (spec 6.2.common.5)", async () => {
    fakeStreams();

    // 415 unsupported_encoding
    const enc415 = await post("/track", "[]", {
      "content-type": "application/json",
      "content-encoding": "br",
    });
    expect(enc415.status).toBe(415);
    expect(await enc415.json()).toEqual({ status: 0, error: "unsupported_encoding" });

    // 413 too_many_events (> 1000 records)
    const tooMany = Array.from({ length: 1001 }, (_, i) => ({
      event: "e",
      properties: { token: MIXPANEL_PY_KEY, distinct_id: `u${i}` },
    }));
    const res413 = await post("/track", JSON.stringify(tooMany));
    expect(res413.status).toBe(413);
    expect(await res413.json()).toEqual({ status: 0, error: "too_many_events" });

    // 429 rate_limited with Retry-After
    vi.spyOn(env.IP_RATE_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const res429 = await post(
      "/track",
      JSON.stringify([{ event: "e", properties: { token: MIXPANEL_PY_KEY, distinct_id: "u" } }]),
    );
    expect(res429.status).toBe(429);
    expect(res429.headers.get("retry-after")).toBeTruthy();
    expect(await res429.json()).toEqual({ status: 0, error: "rate_limited" });

    // 503 send_failed keeps unchanged {"error":"send_failed"} body (no status:0)
    vi.spyOn(env.EVENTS_STREAM, "send").mockRejectedValueOnce(new Error("pipeline down"));
    const res503 = await post(
      "/track",
      JSON.stringify([{ event: "e", properties: { token: MIXPANEL_PY_KEY, distinct_id: "u" } }]),
    );
    expect(res503.status).toBe(503);
    expect(await res503.json()).toEqual({ error: "send_failed" });
  });
});
