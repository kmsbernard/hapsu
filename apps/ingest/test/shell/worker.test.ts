// spec: 6.2.common.2
// spec: 6.7.requirements
// The HTTP shell through SELF.fetch: write key handling, the error response policy (brief 6.2
// rule 2) row by row, input limits, rate limits, aux routes and the request log line.
import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizePostHog } from "../../src/adapters/posthog/normalize.ts";
import { SEGMENT_SETTINGS_RESPONSE } from "../../src/adapters/segment/index.ts";
import app, { ADAPTERS, ROUTE_TEMPLATES } from "../../src/index.ts";
import { DEFAULT_SHELL_LIMITS } from "../../src/shell/config.ts";
import {
  MAX_METHOD_CHARS,
  MAX_PATH_CHARS,
  notFoundLogRecord,
  routeTemplates,
} from "../../src/shell/not-found.ts";
import { ERROR_STATUS, type ErrorCode } from "../../src/shell/responses.ts";
import {
  basic,
  captureLogs,
  fakeStreams,
  gzip,
  json,
  ORIGIN,
  POSTHOG_KEY,
  post,
  posthogBatch,
  SEGMENT_KEY,
  segmentBatch,
} from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const BYTE_LIMIT_KEY = "FAKE_BYTE_LIMIT_KEY";

/** Period of every limiter in wrangler.jsonc (`simple.period`, 10 s). */
const LIMITER_PERIOD_MS = 10_000;

function limiterWindow(): number {
  return Math.floor(Date.now() / LIMITER_PERIOD_MS);
}

/**
 * Runs `run` inside one limiter window. Miniflare's emulated `simple` limiters count in windows
 * aligned to the wall clock (`floor(Date.now() / period)`) and start every key from zero in a new
 * one, so a run that crosses a rollover is let through up to twice the limit (#361: a run that
 * started 5 s before a rollover and took longer admitted 3,001 of 3,001). This waits for the next
 * window to start, so the run has the whole period, and then checks that it ended in that same
 * window: the limiter reads the clock between the two readings here, so none of its calls fell
 * in another window. A run too slow for one window fails with that reason, never with a count
 * that mixes two windows. Callers sleep up to 10 s here and pass a Vitest timeout that covers it.
 */
async function inOneLimiterWindow<T>(run: () => Promise<T>): Promise<T> {
  const next = (limiterWindow() + 1) * LIMITER_PERIOD_MS;
  await new Promise((resolve) => setTimeout(resolve, next - Date.now() + 50));
  const window = limiterWindow();
  const startedAt = Date.now();
  const result = await run();
  if (limiterWindow() !== window) {
    throw new Error(
      `the run took ${Date.now() - startedAt} ms and reached the next ${LIMITER_PERIOD_MS} ms limiter window`,
    );
  }
  return result;
}

function notFoundLines(logs: ReturnType<typeof captureLogs>): unknown[] {
  return logs.calls.flat().filter((a) => (a as { msg?: string }).msg === "ingest.not_found");
}

async function expectError(res: Response, code: ErrorCode): Promise<void> {
  expect(res.status).toBe(ERROR_STATUS[code]);
  expect(await res.json()).toEqual({ error: code });
}

describe("error response policy (brief 6.2 rule 2)", () => {
  it("maps each failure to the status chosen from the SDK retry table", () => {
    expect(ERROR_STATUS).toEqual({
      not_found: 404,
      missing_write_key: 401,
      unknown_write_key: 401,
      missing_webhook_token: 401,
      unknown_webhook_token: 401,
      invalid_webhook_signature: 401,
      malformed_body: 400,
      bad_gzip: 400,
      read_failed: 400,
      historical_migration_not_supported: 400,
      body_too_large: 413,
      output_too_large: 413,
      wire_too_large: 413,
      too_many_events: 413,
      unsupported_encoding: 415,
      rate_limited: 429,
      byte_limited: 429,
      quota_exceeded: 429,
      send_failed: 503,
      quota_unavailable: 503,
      config_error: 503,
      internal_error: 500,
    });
  });

  it("success: 200 with the route's own body (Segment)", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post("/v1/batch", json(segmentBatch(2)), {
      headers: { authorization: basic(SEGMENT_KEY) },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(streams.eventRows).toHaveLength(2);
    expect(streams.eventRows[0]).toMatchObject({ project_id: "proj_segment_py" });
  });

  it("success: 200 with the route's own body (PostHog)", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post("/batch/", json(posthogBatch(3)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 1 });
    expect(streams.eventRows).toHaveLength(3);
    expect(streams.eventRows[0]).toMatchObject({ project_id: "proj_posthog" });
  });

  it("auth failure, missing key: 401", async () => {
    const streams = fakeStreams();
    captureLogs();
    await expectError(await post("/v1/batch", json(segmentBatch(1))), "missing_write_key");
    const { api_key: _, ...keyless } = posthogBatch(1);
    await expectError(await post("/batch/", json(keyless)), "missing_write_key");
    expect(streams.events).toEqual([]);
  });

  it("auth failure, unknown or revoked key: 401", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const res = await post("/v1/batch", json(segmentBatch(1)), {
      headers: { authorization: basic("revoked-key-123") },
    });
    await expectError(res, "unknown_write_key");
    await expectError(
      await post("/batch/", json({ ...posthogBatch(1), api_key: "phc_unknown_key_456" })),
      "unknown_write_key",
    );
    expect(streams.events).toEqual([]);
    expect(logs.text()).not.toContain("revoked-key-123");
    expect(logs.text()).not.toContain("phc_unknown_key_456");
  });

  // `hapsu keys migrate` checks each pasted key this way before it replaces the legacy secret
  // (packages/cli/src/cf/keys.ts, issue #320): the answer tells a live key from an unknown one,
  // and nothing reaches a stream.
  it("an empty Segment batch checks the key and sends nothing: 200 known, 401 unknown", async () => {
    const streams = fakeStreams();
    captureLogs();
    const known = await post("/v1/batch", json({ batch: [] }), {
      headers: { authorization: basic(SEGMENT_KEY) },
    });
    expect(known.status).toBe(200);
    expect(await known.json()).toEqual({ success: true });
    const unknown = await post("/v1/batch", json({ batch: [] }), {
      headers: { authorization: basic("not-a-key-789") },
    });
    await expectError(unknown, "unknown_write_key");
    expect(streams.events).toEqual([]);
    expect(streams.edges).toEqual([]);
  });

  it("an empty batch with the body writeKey matches the key exactly (hapsu keys migrate probe)", async () => {
    const streams = fakeStreams();
    captureLogs();
    const exact = await post("/v1/batch", json({ batch: [], writeKey: SEGMENT_KEY }));
    expect(exact.status).toBe(200);
    // Basic auth would stop at the colon and accept this; the body key does not.
    const longer = await post("/v1/batch", json({ batch: [], writeKey: `${SEGMENT_KEY}:extra` }));
    await expectError(longer, "unknown_write_key");
    expect(streams.events).toEqual([]);
  });

  it("per-event validation failure: the bad event is quarantined, the batch answers 200", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const body = segmentBatch(3);
    // No userId and no anonymousId: the adapter cannot pick a distinct_id.
    const bad = body.batch[1] as Record<string, unknown>;
    delete bad.userId;
    const res = await post("/v1/batch", json(body), {
      headers: { authorization: basic(SEGMENT_KEY) },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(streams.eventRows.map((r) => (r as { distinct_id: string }).distinct_id)).toEqual([
      "user-0",
      "user-2",
    ]);
    expect(logs.requestLines()[0]).toMatchObject({
      status: 200,
      events_in: 3,
      rejected: { "segment.missing_distinct_id": 1 },
    });
  });

  it("events send() failure: 503 so the SDK retries the batch", async () => {
    const streams = fakeStreams({ failEvents: true });
    const logs = captureLogs();
    const res = await post("/batch/", json(posthogBatch(2)));
    await expectError(res, "send_failed");
    expect(streams.events).toHaveLength(1);
    expect(streams.edges).toEqual([]);
    expect(logs.requestLines()[0]).toMatchObject({ status: 503, outcome: "send_failed" });
  });

  it("malformed body: 400", async () => {
    fakeStreams();
    captureLogs();
    const auth = { authorization: basic(SEGMENT_KEY) };
    await expectError(await post("/v1/batch", "{not json", { headers: auth }), "malformed_body");
    await expectError(
      await post("/v1/batch", json({ batch: "nope" }), { headers: auth }),
      "malformed_body",
    );
    await expectError(await post("/batch/", json([1, 2])), "malformed_body");
  });

  it("body that claims gzip but is not: 400", async () => {
    fakeStreams();
    captureLogs();
    const res = await post("/batch/", json(posthogBatch(1)), {
      headers: { "content-encoding": "gzip" },
    });
    await expectError(res, "bad_gzip");
  });

  it("unexpected exception: 500 with only the error name logged", async () => {
    fakeStreams();
    const logs = captureLogs();
    vi.spyOn(env.KEY_RATE_LIMITER, "limit").mockImplementation(async () => ({ success: true }));
    vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(new TypeError(`secret ${SEGMENT_KEY}`));
    const res = await post("/v1/batch", json(segmentBatch(1)), {
      headers: { authorization: basic(SEGMENT_KEY) },
    });
    await expectError(res, "internal_error");
    expect(logs.requestLines()[0]).toMatchObject({ detail: "TypeError" });
    expect(logs.text()).not.toContain(SEGMENT_KEY);
  });
});

describe("write key location", () => {
  it("Segment: Basic Auth header", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post("/v1/batch", json(segmentBatch(1)), {
      headers: { authorization: basic("FAKE_WRITE_KEY_rn") },
    });
    expect(res.status).toBe(200);
    expect(streams.eventRows[0]).toMatchObject({ project_id: "proj_segment_rn" });
  });

  it("Segment: body writeKey", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post("/v1/b", json(segmentBatch(1, { writeKey: SEGMENT_KEY })));
    expect(res.status).toBe(200);
    expect(streams.eventRows[0]).toMatchObject({ project_id: "proj_segment_py" });
  });

  it("Segment: header wins over body", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post("/v1/b", json(segmentBatch(1, { writeKey: SEGMENT_KEY })), {
      headers: { authorization: basic("FAKE_WRITE_KEY_rn") },
    });
    expect(res.status).toBe(200);
    expect(streams.eventRows[0]).toMatchObject({ project_id: "proj_segment_rn" });
  });

  it("PostHog: body api_key; the key never reaches a row", async () => {
    const streams = fakeStreams();
    captureLogs();
    const body = posthogBatch(1);
    (body.batch[0]?.properties as Record<string, unknown>).token = POSTHOG_KEY;
    const res = await post("/capture/", json(body));
    expect(res.status).toBe(200);
    expect(JSON.stringify(streams.eventRows)).not.toContain(POSTHOG_KEY);
  });
});

describe("body limits", () => {
  it("gzip bomb: 413 once the decompressed size passes the limit, without reading it all", async () => {
    fakeStreams();
    const logs = captureLogs();
    // 256 MB of zeros gzips to about 250 KB; the shell must stop after 5 MB decompressed.
    const zeros = new Uint8Array(1 << 20);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 256; i++) controller.enqueue(zeros);
        controller.close();
      },
    });
    const bomb = new Uint8Array(
      await new Response(source.pipeThrough(new CompressionStream("gzip"))).arrayBuffer(),
    );
    expect(bomb.byteLength).toBeLessThan(DEFAULT_SHELL_LIMITS.maxWireBytes);

    // Sent in 1 KB pieces on demand, counting what the Worker pulls.
    const piece = 1024;
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bomb.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(bomb.slice(offset, offset + piece));
        offset += piece;
      },
    });
    const res = await post("/batch/", body, { headers: { "content-encoding": "gzip" } });
    await expectError(res, "body_too_large");
    const line = logs.requestLines()[0];
    // About 5 KB of this bomb decompresses to 5 MB; the Worker stops far short of the end.
    expect(line?.wire_bytes).toBeGreaterThan(0);
    expect(line?.wire_bytes).toBeLessThan(bomb.byteLength / 2);
    expect(line?.body_bytes).toBe(0);
  });

  it("plain body over 5 MB: 413", async () => {
    fakeStreams();
    captureLogs();
    const big = json({ ...posthogBatch(1), pad: "x".repeat(DEFAULT_SHELL_LIMITS.maxBodyBytes) });
    await expectError(await post("/batch/", big), "wire_too_large");
  });

  it("gzip body that decompresses to just over 5 MB: 413", async () => {
    fakeStreams();
    captureLogs();
    const big = json({ ...posthogBatch(1), pad: "x".repeat(DEFAULT_SHELL_LIMITS.maxBodyBytes) });
    const res = await post("/batch/", await gzip(big), {
      headers: { "content-encoding": "gzip" },
    });
    await expectError(res, "body_too_large");
  });

  it("gzip body just under 5 MB decompressed is accepted", async () => {
    const streams = fakeStreams();
    captureLogs();
    const head = json(posthogBatch(1));
    const pad = DEFAULT_SHELL_LIMITS.maxBodyBytes - head.length - 20;
    const body = `${head.slice(0, -1)},"pad":"${"x".repeat(pad)}"}`;
    expect(body.length).toBeLessThanOrEqual(DEFAULT_SHELL_LIMITS.maxBodyBytes);
    const res = await post("/batch/", await gzip(body), {
      headers: { "content-encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(1);
  });

  it("declared Content-Length over the limit: 413 before the body is read", async () => {
    fakeStreams();
    const logs = captureLogs();
    const limit = vi.spyOn(env.IP_RATE_LIMITER, "limit");
    // Through the app directly: fetch() would recompute Content-Length from the body.
    const request = new Request(`${ORIGIN}/batch/`, {
      method: "POST",
      body: json(posthogBatch(1)),
      headers: { "content-length": String(DEFAULT_SHELL_LIMITS.maxWireBytes + 1) },
    });
    expect(request.headers.get("content-length")).toBe(
      String(DEFAULT_SHELL_LIMITS.maxWireBytes + 1),
    );
    const res = await app.fetch(request, env);
    await expectError(res, "wire_too_large");
    expect(logs.requestLines()[0]).toMatchObject({ wire_bytes: 0 });
    expect(limit).not.toHaveBeenCalled();
  });

  it("unsupported Content-Encoding: 415", async () => {
    const streams = fakeStreams();
    captureLogs();
    for (const encoding of ["br", "deflate", "gzip, br", "zstd"]) {
      const res = await post("/v1/batch", json(segmentBatch(1)), {
        headers: { authorization: basic(SEGMENT_KEY), "content-encoding": encoding },
      });
      await expectError(res, "unsupported_encoding");
    }
    expect(streams.events).toEqual([]);
  });

  it.each(["gzip", "x-gzip"])("Segment body with Content-Encoding: %s", async (encoding) => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post("/v1/batch", await gzip(json(segmentBatch(2))), {
      headers: { authorization: basic(SEGMENT_KEY), "content-encoding": encoding },
    });
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(2);
  });

  it("unsupported PostHog compression query: 415", async () => {
    fakeStreams();
    const logs = captureLogs();
    await expectError(
      await post("/batch/?compression=lz64", json(posthogBatch(1))),
      "unsupported_encoding",
    );
    // The client's own text never reaches the request log.
    await expectError(
      await post("/e/?compression=user%40example.com", json(posthogBatch(1))),
      "unsupported_encoding",
    );
    expect(logs.text()).toContain("unsupported compression value");
    expect(logs.text()).not.toMatch(/lz64|example\.com/);
  });

  it("PostHog compression=gzip-js query is decompressed", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post("/batch/?compression=gzip-js", await gzip(json(posthogBatch(2))));
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(2);
  });

  it("batch over the event cap: 413, nothing sent", async () => {
    const streams = fakeStreams();
    captureLogs();
    const cap = DEFAULT_SHELL_LIMITS.maxBatchEvents;
    await expectError(await post("/batch/", json(posthogBatch(cap + 1))), "too_many_events");
    expect(streams.events).toEqual([]);
    const ok = await post("/batch/", json(posthogBatch(cap)));
    expect(ok.status).toBe(200);
    expect(streams.eventRows).toHaveLength(cap);
  });
});

describe("browser SDK transport", () => {
  const SITE = "https://app.example.com";

  it("posthog-js default: gzip bytes on /e/ with no Content-Encoding and no query", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const res = await post("/e/", await gzip(json(posthogBatch(2))), {
      headers: { "content-type": "text/plain" },
    });
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(2);
    // The log says what the body turned out to be.
    expect(logs.text()).toContain('"encoding":"gzip"');
  });

  it("an uncompressed body on the same route is read as it is", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post("/e/", json(posthogBatch(1)), {
      headers: { "content-type": "text/plain" },
    });
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(1);
  });

  describe("posthog-js fallback transports", () => {
    const base64 = (value: unknown) => {
      const bytes = new TextEncoder().encode(json(value));
      return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
    };
    const event = {
      event: "signup",
      uuid: "0192f0c0-0000-7000-8000-000000000001",
      properties: { token: POSTHOG_KEY, distinct_id: "user-1", plan: "프로" },
    };
    const form = { "content-type": "application/x-www-form-urlencoded" };
    const formBody = (data: string) => new URLSearchParams({ data }).toString();

    it.each<[string, string, string, Record<string, string>]>([
      ["JSON event on /i/v0/e/", "/i/v0/e/", json(event), {}],
      ["JSON event on /i/v0/e", "/i/v0/e", json(event), {}],
      ["JSON array", "/e/", json([event]), {}],
      ["form, base64", "/e/?compression=base64", formBody(base64(event)), form],
      ["form, base64, no query", "/e/", formBody(base64([event])), form],
      ["form, plain JSON", "/capture/", formBody(json(event)), form],
      ["form as text/plain", "/i/v0/e/", formBody(base64(event)), { "content-type": "text/plain" }],
      ["raw base64", "/e/?compression=base64", base64(event), { "content-type": "text/plain" }],
    ])("%s", async (_name, path, body, headers) => {
      const streams = fakeStreams();
      const logs = captureLogs();
      const res = await post(path, body, { headers });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 1 });
      expect(streams.eventRows).toHaveLength(1);
      expect(streams.eventRows[0]).toMatchObject({
        event_name: "signup",
        distinct_id: "user-1",
        properties: { plan: "프로" },
      });
      expect(JSON.stringify(streams.eventRows)).not.toContain(POSTHOG_KEY);
      expect(logs.text()).not.toContain(POSTHOG_KEY);
    });

    it("headerless gzip on /i/v0/e/", async () => {
      const streams = fakeStreams();
      captureLogs();
      const res = await post("/i/v0/e/", await gzip(json(posthogBatch(2))));
      expect(res.status).toBe(200);
      expect(streams.eventRows).toHaveLength(2);
    });

    it("an unknown token is 401, like an unknown api_key", async () => {
      fakeStreams();
      captureLogs();
      const body = json([{ event: "e", properties: { token: "phc_unknown", distinct_id: "d" } }]);
      await expectError(await post("/e/", body), "unknown_write_key");
    });

    it("no key anywhere is 401, malformed base64 is 400", async () => {
      const streams = fakeStreams();
      captureLogs();
      const path = "/i/v0/e/?compression=base64";
      await expectError(await post(path, base64([{ event: "e" }])), "missing_write_key");
      await expectError(await post(path, "data=%%%", { headers: form }), "malformed_body");
      expect(streams.events).toEqual([]);
    });

    it("the body caps hold for base64 and form bodies, plain and gzipped", async () => {
      fakeStreams();
      captureLogs();
      const big = formBody("A".repeat(DEFAULT_SHELL_LIMITS.maxBodyBytes));
      const path = "/e/?compression=base64";
      await expectError(await post(path, big, { headers: form }), "wire_too_large");
      const gzipped = { ...form, "content-encoding": "gzip" };
      await expectError(await post(path, await gzip(big), { headers: gzipped }), "body_too_large");
    });

    it("gzip inside base64 is not inflated", async () => {
      fakeStreams();
      captureLogs();
      const bytes = await gzip(json(event));
      const body = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
      await expectError(await post("/e/?compression=base64", body), "malformed_body");
    });

    it("Capture v1 takes none of it: no key in the body, no base64", async () => {
      fakeStreams();
      captureLogs();
      const path = "/i/v1/analytics/events";
      await expectError(await post(path, json([event])), "missing_write_key");
      await expectError(
        await post(`${path}?compression=base64`, base64({ batch: [event] }), {
          headers: { authorization: `Bearer ${POSTHOG_KEY}` },
        }),
        "malformed_body",
      );
    });
  });

  it.each([
    ["t", "track", { event: "Order Completed" }],
    ["i", "identify", {}],
    ["p", "page", { name: "Home" }],
    ["s", "screen", { name: "Home" }],
    ["g", "group", { groupId: "g1" }],
    ["a", "alias", { previousId: "anon-1" }],
  ])("analytics.js /v1/%s is a %s call", async (letter, kind, extra) => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post(
      `/v1/${letter}`,
      json({ userId: "user-1", messageId: `m-${letter}`, writeKey: SEGMENT_KEY, ...extra }),
      { headers: { "content-type": "text/plain" } },
    );
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(1);
    expect(streams.eventRows[0]).toMatchObject({ event_kind: kind, event_id: `m-${letter}` });
    expect(JSON.stringify(streams.eventRows)).not.toContain(SEGMENT_KEY);
  });

  it.each(["/v1/t", "/e/", "/i/v0/e/", "/v1/projects/k/settings", "/flags/", "/nope"])(
    "preflight on %s: 204, the origin echoed, the asked headers allowed, nothing logged",
    async (path) => {
      const logs = captureLogs();
      const res = await SELF.fetch(`${ORIGIN}${path}`, {
        method: "OPTIONS",
        headers: {
          origin: SITE,
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization,content-type",
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
      expect(res.headers.get("access-control-allow-credentials")).toBe("true");
      expect(res.headers.get("access-control-allow-methods")).toContain("POST");
      expect(res.headers.get("access-control-allow-headers")).toBe("authorization,content-type");
      expect(logs.text()).toBe("");
    },
  );

  it("a page can read successes, fixed answers and errors alike", async () => {
    fakeStreams();
    captureLogs();
    const origin = { origin: SITE };
    const responses = [
      await post("/batch/", json(posthogBatch(1)), { headers: origin }),
      await SELF.fetch(`${ORIGIN}/v1/projects/k/settings`, { headers: origin }),
      // An error must be readable too, or the SDK sees a network failure and retries blindly.
      await post("/batch/", "not json", { headers: origin }),
      await SELF.fetch(`${ORIGIN}/nope`, { headers: origin }),
    ];
    expect(responses.map((r) => r.status)).toEqual([200, 200, 400, 404]);
    for (const res of responses) {
      expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
      expect(res.headers.get("vary")?.toLowerCase()).toContain("origin");
    }
  });

  it("a request without an Origin (a server SDK, a native app) gets no CORS grant", async () => {
    fakeStreams();
    captureLogs();
    const res = await post("/batch/", json(posthogBatch(1)));
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("rate limits", () => {
  it("per key: 429 with Retry-After, keyed by a hash of the key", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const limit = vi
      .spyOn(env.KEY_RATE_LIMITER, "limit")
      .mockImplementation(async () => ({ success: false }));
    const res = await post("/batch/", json(posthogBatch(1)));
    await expectError(res, "rate_limited");
    expect(res.headers.get("retry-after")).toBe("10");
    expect(streams.events).toEqual([]);
    const key = limit.mock.calls[0]?.[0].key ?? "";
    expect(key).toMatch(/^key:[0-9a-f]{32}$/);
    expect(key).not.toContain(POSTHOG_KEY);
    expect(logs.requestLines()[0]).toMatchObject({ detail: "key", project_id: "proj_posthog" });
  });

  it("per IP: 429 before the body is read", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const limit = vi
      .spyOn(env.IP_RATE_LIMITER, "limit")
      .mockImplementation(async () => ({ success: false }));
    const res = await post("/batch/", json(posthogBatch(1)), { ip: "198.51.100.7" });
    await expectError(res, "rate_limited");
    expect(limit).toHaveBeenCalledWith({ key: "ip:198.51.100.7" });
    expect(streams.events).toEqual([]);
    expect(logs.requestLines()[0]).toMatchObject({ wire_bytes: 0, detail: "ip" });
    // The IP is a limiter key only, never logged.
    expect(logs.text()).not.toContain("198.51.100.7");
  });

  it("the emulated binding counts per key and rejects past the configured limit", async () => {
    fakeStreams();
    captureLogs();
    // Miniflare emulates `simple` limiters; the limit is 3,000 per 10 s (wrangler.jsonc).
    const key = `test:${crypto.randomUUID()}`;
    // The other key's call is in the same window too: after a rollover any key is allowed, so
    // outside it a counter shared by every key would pass.
    const { results, other } = await inOneLimiterWindow(async () => {
      const successes: boolean[] = [];
      for (let i = 0; i < 3001; i++) {
        successes.push((await env.KEY_RATE_LIMITER.limit({ key })).success);
      }
      return {
        results: successes,
        other: await env.KEY_RATE_LIMITER.limit({ key: `${key}:other` }),
      };
    });
    // Exactly the first 3,000 are allowed: one more, or one fewer, fails here.
    expect(results.indexOf(false)).toBe(3000);
    expect(results.filter(Boolean)).toHaveLength(3000);
    // Another key has its own count.
    expect(other.success).toBe(true);
  }, 30_000);

  it.each([
    ["key", "KEY_RATE_LIMITER"],
    ["bytes", "KEY_BYTES_LIMITER"],
    ["ip", "IP_RATE_LIMITER"],
  ] as const)(
    "a %s limiter that throws lets the request through and is logged at error level",
    async (which, binding) => {
      const streams = fakeStreams();
      const logs = captureLogs();
      const error = vi.spyOn(console, "error");
      vi.spyOn(env[binding], "limit").mockRejectedValue(new TypeError("limiter down for key:x"));
      const res = await post("/batch/", json(posthogBatch(1)));
      expect(res.status).toBe(200);
      expect(streams.eventRows).toHaveLength(1);
      const line = logs.requestLines()[0];
      expect(line).toMatchObject({
        status: 200,
        rate_limit_failed_open: [which],
        rate_limit_errors: ["TypeError"],
      });
      // Logged through console.error although the answer was 200, and without the message.
      expect(error.mock.calls.flat()).toContain(line);
      expect(logs.text()).not.toContain("limiter down");
    },
  );

  it("a healthy limiter leaves no failed-open fields and a 200 is not an error", async () => {
    fakeStreams();
    const logs = captureLogs();
    const error = vi.spyOn(console, "error");
    const res = await post("/batch/", json(posthogBatch(1)));
    expect(res.status).toBe(200);
    const line = logs.requestLines()[0];
    expect(line?.rate_limit_failed_open).toBeUndefined();
    expect(line?.rate_limit_errors).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
  });
});

describe("byte limit per key", () => {
  it("counts decompressed kilobytes, not wire bytes", async () => {
    const streams = fakeStreams();
    captureLogs();
    const limit = vi
      .spyOn(env.KEY_BYTES_LIMITER, "limit")
      .mockImplementation(async () => ({ success: true }));
    const head = json(posthogBatch(1));
    const body = `${head.slice(0, -1)},"pad":"${"x".repeat(1_234_567 - head.length - 9)}"}`;
    expect(body.length).toBe(1_234_567);
    const wire = await gzip(body);
    expect(wire.byteLength).toBeLessThan(10_000);
    const res = await post("/batch/", wire, { headers: { "content-encoding": "gzip" } });
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(1);
    const [options] = limit.mock.calls[0] ?? [];
    expect(options?.delta).toBe(1235);
    expect(options?.key).toMatch(/^key:[0-9a-f]{32}$/);
  });

  it("rejects a key under its request limit once its bytes pass the limit: 429 byte_limited", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    // Small gzip bodies that inflate to ~4.99 MB each, from a key no other test uses.
    const head = json({ ...posthogBatch(1), api_key: BYTE_LIMIT_KEY });
    const size = 4_990_000;
    const body = `${head.slice(0, -1)},"pad":"${"x".repeat(size - head.length - 9)}"}`;
    const wire = await gzip(body);
    const delta = Math.ceil(size / 1000);
    // Allowed while the count is below 50,000 KB (wrangler.jsonc), so the call that crosses
    // the limit is still allowed and the next one is not.
    const expectedAllowed = Math.floor((50_000 - 1) / delta) + 1;

    const statuses = await inOneLimiterWindow(async () => {
      const seen: number[] = [];
      for (let i = 0; i <= expectedAllowed; i++) {
        const res = await post("/batch/", wire, { headers: { "content-encoding": "gzip" } });
        seen.push(res.status);
        if (res.status !== 200) {
          await expectError(res, "byte_limited");
          expect(res.headers.get("retry-after")).toBe("10");
        }
      }
      return seen;
    });
    expect(statuses).toEqual([...Array(expectedAllowed).fill(200), 429]);
    expect(streams.eventRows).toHaveLength(expectedAllowed);
    expect(logs.requestLines().at(-1)).toMatchObject({
      status: 429,
      outcome: "byte_limited",
      detail: "bytes",
      project_id: "proj_bytes",
    });
    // A request-rate rejection is told apart in the log.
    expect(logs.requestLines().filter((l) => l.outcome === "rate_limited")).toEqual([]);
  }, 30_000);
});

describe("byte quota per key (src/quota/)", () => {
  const allow = { limit: async () => ({ success: true }) } as RateLimit;
  function outputEnv(reserve: ReturnType<typeof vi.fn>) {
    return {
      ...env,
      INGEST_WRITE_KEYS: JSON.stringify({ output_key: "output_project" }),
      IP_RATE_LIMITER: allow,
      KEY_RATE_LIMITER: allow,
      KEY_BYTES_LIMITER: allow,
      QUOTA_CHUNK_BYTES: 1,
      WRITE_KEY_QUOTA: { getByName: () => ({ reserve }) } as never,
    };
  }
  function outputRequest(batch: unknown[], context?: unknown) {
    return new Request(`${ORIGIN}/v1/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: json({ writeKey: "output_key", batch, context }),
    });
  }

  it("bills expanded Segment context and both streams using exact UTF-8 output bytes", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const reserve = vi.fn(async (req: { want: number }) => ({
      granted: req.want,
      expiresAt: Date.now() + 3_600_000,
    }));
    const batch = Array.from({ length: 10 }, (_, i) => ({
      type: "identify",
      userId: `u${i}`,
      anonymousId: `a${i}`,
    }));
    const request = outputRequest(batch, { shared: "한".repeat(80_000) });
    const inputBytes = new TextEncoder().encode(await request.clone().text()).byteLength;
    const response = await app.fetch(request, outputEnv(reserve));
    expect(response.status).toBe(200);
    const outputBytes = [...streams.eventRows, ...streams.edgeRows].reduce(
      (sum, row) => sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
      0,
    );
    expect(outputBytes).toBeGreaterThan(inputBytes * 9);
    expect(reserve).toHaveBeenCalledExactlyOnceWith({
      min: outputBytes,
      want: outputBytes,
      debt: 0,
    });
    expect(logs.requestLines()[0]?.output_bytes).toBe(outputBytes);
    expect(Object.keys(logs.requestLines()[0]?.timings_ms ?? {}).sort()).toEqual([
      "body",
      "edges_send",
      "events_send",
      "key",
      "limit",
      "normalize",
      "parse",
      "quota",
      "validate",
    ]);
    for (const duration of Object.values(logs.requestLines()[0]?.timings_ms ?? {}))
      expect(duration).toBeGreaterThanOrEqual(0);
  });

  it.each([undefined, 1_000_000])(
    "rejects amplified output at cap %s before quota or send",
    async (cap) => {
      const streams = fakeStreams();
      const logs = captureLogs();
      const reserve = vi.fn();
      const batch = Array.from({ length: 1000 }, () => ({
        type: "track",
        event: "tap",
        userId: "u",
      }));
      const response = await app.fetch(outputRequest(batch, { shared: "x".repeat(250_000) }), {
        ...outputEnv(reserve),
        MAX_OUTPUT_BYTES: cap,
      });
      await expectError(response, "output_too_large");
      expect(reserve).not.toHaveBeenCalled();
      expect(streams.eventRows).toEqual([]);
      expect(streams.edgeRows).toEqual([]);
      expect(logs.requestLines()[0]?.quota_source).toBeUndefined();
    },
  );

  it("1,000 messages under a shared context over 256 KB: rejected quickly, nothing billed", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const reserve = vi.fn();
    const body = await gzip(
      json({
        writeKey: "output_key",
        context: { a: Array(2_300_000).fill(1) },
        batch: Array(1_000).fill({ type: "track", event: "e", userId: "u" }),
      }),
    );
    const request = new Request(`${ORIGIN}/v1/batch`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body,
    });
    const response = await app.fetch(request, outputEnv(reserve));
    expect(response.status).toBe(200);
    const line = logs.requestLines()[0];
    expect(line?.rejected).toEqual({ "segment.context_too_large": 1_000 });
    // 21.5 s when every message processed the shared context again.
    expect(line?.timings_ms.normalize).toBeLessThan(1_000);
    expect(reserve).not.toHaveBeenCalled();
    expect(streams.eventRows).toEqual([]);
  });

  // page_path is the percent-encoded URL path, three times the size of the Korean text, which
  // takes every row over the 1 MB row limit.
  const oversizedPage = { page: { url: `https://h.example/${"한".repeat(87_000)}` } };
  const tracks = (n: number) => Array(n).fill({ type: "track", event: "e", userId: "u" });

  it("1,000 rows over the row limit from a shared page URL: 413 quickly, nothing billed", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const reserve = vi.fn();
    const response = await app.fetch(
      outputRequest(tracks(1_000), oversizedPage),
      outputEnv(reserve),
    );
    await expectError(response, "output_too_large");
    // 3.3 s when all 1,000 rows were built and dropped.
    const timings = logs.requestLines()[0]?.timings_ms;
    expect((timings?.normalize ?? Infinity) + (timings?.validate ?? Infinity)).toBeLessThan(500);
    expect(reserve).not.toHaveBeenCalled();
    expect(streams.eventRows).toEqual([]);
  });

  it("a few rows over the row limit are dropped alone and never billed", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const reserve = vi.fn(async (req: { want: number }) => ({
      granted: req.want,
      expiresAt: Date.now() + 3_600_000,
    }));
    const valid = { type: "track", event: "ok", userId: "u", context: { page: {} } };
    const response = await app.fetch(
      outputRequest([...tracks(9), valid], oversizedPage),
      outputEnv(reserve),
    );
    expect(response.status).toBe(200);
    expect(streams.eventRows.map((row) => row.event_name)).toEqual(["ok"]);
    const sent = new TextEncoder().encode(json(streams.eventRows[0])).byteLength;
    expect(logs.requestLines()[0]?.output_bytes).toBe(sent);
  });

  it("records each stream wait separately in the request timings", async () => {
    fakeStreams();
    const logs = captureLogs();
    vi.spyOn(env.EVENTS_STREAM, "send").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    vi.spyOn(env.IDENTITY_EDGES_STREAM, "send").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    const reserve = vi.fn(async (req: { want: number }) => ({
      granted: req.want,
      expiresAt: Date.now() + 3_600_000,
    }));
    const response = await app.fetch(
      outputRequest([{ type: "identify", userId: "u", anonymousId: "a" }]),
      outputEnv(reserve),
    );
    expect(response.status).toBe(200);
    const timing = logs.requestLines()[0]?.timings_ms;
    expect(timing?.events_send).toBeGreaterThanOrEqual(10);
    expect(timing?.edges_send).toBeGreaterThanOrEqual(20);
  });

  it("does not send or charge edges of a Segment identify row over 1 MB", async () => {
    const streams = fakeStreams();
    captureLogs();
    const reserve = vi.fn();
    const response = await app.fetch(
      outputRequest([
        {
          type: "identify",
          userId: "user",
          anonymousId: "anonymous",
          properties: { pad: "x".repeat(250_000) },
          traits: { pad: "x".repeat(250_000) },
          context: { library: { name: "x".repeat(250_000) } },
        },
      ]),
      outputEnv(reserve),
    );
    expect(response.status).toBe(200);
    expect(streams.eventRows).toEqual([]);
    expect(streams.edgeRows).toEqual([]);
    expect(reserve).not.toHaveBeenCalled();
  });

  /** The quota object name for a key: what keys.ts derives, and what the log line shows. */
  async function keyId(writeKey: string): Promise<string> {
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(writeKey)),
    );
    return Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function quotaNamespace() {
    const ns = env.WRITE_KEY_QUOTA;
    if (!ns) throw new Error("WRITE_KEY_QUOTA missing");
    return ns;
  }

  const phBatch = (key: string, n = 1) => ({ ...posthogBatch(n), api_key: key });

  it("a key over its budget: 429 quota_exceeded with Retry-After; other keys unaffected", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const key = "FAKE_QUOTA_KEY_over";
    const id = await keyId(key);
    // Pinned: `hapsu init` prints the same name for a key (packages/cli quotaObjectName).
    expect(id).toBe("4204c8154c7e9b1cded7e36a786452bc");
    const body = json(phBatch(key));
    const normalized = await normalizePostHog(
      { events: phBatch(key).batch, sentAt: undefined },
      {
        projectId: key.endsWith("over") ? "proj_quota_over" : "proj_quota_fault",
        receivedAt: new Date(),
        geo: null,
      },
    );
    const size = normalized.events.reduce(
      (sum, row) => sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
      0,
    );
    // The operator's per-key override (Data Studio): room for exactly three bodies today.
    await runInDurableObject(quotaNamespace().getByName(id), (_, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO budget VALUES ('day', ?)", 3 * size);
    });
    const statuses: number[] = [];
    let refused: Response | undefined;
    for (let i = 0; i < 5; i++) {
      const res = await post("/batch/", body);
      statuses.push(res.status);
      if (res.status !== 200) refused = res;
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    expect(streams.eventRows).toHaveLength(3);
    await expectError(refused as Response, "quota_exceeded");
    const retryAfter = Number(refused?.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);

    const lines = logs.requestLines();
    expect(lines[0]).toMatchObject({
      status: 200,
      key_id: id,
      quota_call: "granted",
      quota_granted_bytes: 3 * size,
    });
    // Spent locally: no object call.
    expect(lines[1]?.quota_call).toBeUndefined();
    expect(lines[3]).toMatchObject({
      status: 429,
      outcome: "quota_exceeded",
      detail: "day",
      project_id: "proj_quota_over",
      key_id: id,
      quota_call: "refused",
    });
    // The second refusal is answered from the isolate's memory.
    expect(lines[4]).toMatchObject({ outcome: "quota_exceeded" });
    expect(lines[4]?.quota_call).toBeUndefined();
    expect(logs.text()).not.toContain(key);

    // Another key of the same isolate is not affected.
    const other = await post("/batch/", json(phBatch("FAKE_QUOTA_KEY_other")));
    expect(other.status).toBe(200);
  });

  it("counts valid output bytes rather than decompressed padding or refused batches", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const head = json(posthogBatch(1));
    const body = `${head.slice(0, -1)},"pad":"${"x".repeat(1_234_567 - head.length - 9)}"}`;
    const res = await post("/batch/", await gzip(body), {
      headers: { "content-encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    expect(logs.requestLines()[0]?.body_bytes).toBe(1_234_567);
    expect(logs.requestLines()[0]?.output_bytes).toBe(
      streams.eventRows.reduce(
        (sum, row) => sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
        0,
      ),
    );
    const id = await keyId(POSTHOG_KEY);
    const before = await quotaUsage(id);
    // Over the batch cap: answered 413 before the quota, so nothing is counted.
    const tooMany = await post(
      "/batch/",
      json(posthogBatch(DEFAULT_SHELL_LIMITS.maxBatchEvents + 1)),
    );
    expect(tooMany.status).toBe(413);
    expect(await quotaUsage(id)).toEqual(before);

    async function quotaUsage(name: string) {
      return runInDurableObject(quotaNamespace().getByName(name), (_, state) =>
        state.storage.sql.exec("SELECT * FROM usage").toArray(),
      );
    }
  });

  it("an object fault on a key with no earlier grant: 503 quota_unavailable, logged at error level", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const error = vi.spyOn(console, "error");
    const ns = quotaNamespace();
    vi.spyOn(ns, "getByName").mockImplementation(
      () =>
        ({
          reserve: () => Promise.reject(new TypeError("object down for FAKE_QUOTA_KEY_cold")),
        }) as never,
    );
    const res = await post("/batch/", json(phBatch("FAKE_QUOTA_KEY_cold")));
    await expectError(res, "quota_unavailable");
    expect(streams.events).toEqual([]);
    const line = logs.requestLines()[0];
    expect(line).toMatchObject({
      status: 503,
      outcome: "quota_unavailable",
      detail: "TypeError",
      quota_call: "failed",
      quota_error: "TypeError",
    });
    expect(error.mock.calls.flat()).toContain(line);
    expect(logs.text()).not.toContain("object down");
  });

  it("an object fault after a grant: let through on the emergency allowance, loudly", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const error = vi.spyOn(console, "error");
    const key = "FAKE_QUOTA_KEY_fault";
    const body = json(phBatch(key));
    const normalized = await normalizePostHog(
      { events: phBatch(key).batch, sentAt: undefined },
      { projectId: "proj_quota_fault", receivedAt: new Date(), geo: null },
    );
    const size = normalized.events.reduce(
      (sum, row) => sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
      0,
    );
    // A tiny override so the isolate's chunk is spent by the first request.
    await runInDurableObject(quotaNamespace().getByName(await keyId(key)), (_, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO budget VALUES ('day', ?)", size);
    });
    expect((await post("/batch/", body)).status).toBe(200);
    vi.spyOn(quotaNamespace(), "getByName").mockImplementation(
      () => ({ reserve: () => Promise.reject(new RangeError("overloaded")) }) as never,
    );
    const res = await post("/batch/", body);
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(2);
    const line = logs.requestLines()[1];
    expect(line).toMatchObject({
      status: 200,
      quota_failed_open: true,
      quota_error: "RangeError",
      quota_call: "failed",
    });
    expect(error.mock.calls.flat()).toContain(line);
  });

  it("missing WRITE_KEY_QUOTA binding: the Worker refuses to serve (503 config_error)", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const original = env.WRITE_KEY_QUOTA;
    try {
      env.WRITE_KEY_QUOTA = undefined;
      await expectError(await post("/batch/", json(posthogBatch(1))), "config_error");
    } finally {
      env.WRITE_KEY_QUOTA = original;
    }
    expect(streams.events).toEqual([]);
    expect(logs.requestLines()[0]?.detail).toContain("WRITE_KEY_QUOTA is missing");
    expect((await post("/batch/", json(posthogBatch(1)))).status).toBe(200);
  });

  it("an invalid quota var: 503", async () => {
    fakeStreams();
    captureLogs();
    const original = env.QUOTA_DAILY_BYTES;
    try {
      env.QUOTA_DAILY_BYTES = "100GB";
      await expectError(await post("/batch/", json(posthogBatch(1))), "config_error");
    } finally {
      env.QUOTA_DAILY_BYTES = original;
    }
  });
});

describe("configuration", () => {
  it("missing or invalid INGEST_WRITE_KEYS: 503, secret content never logged", async () => {
    fakeStreams();
    const logs = captureLogs();
    const original = env.INGEST_WRITE_KEYS;
    try {
      env.INGEST_WRITE_KEYS = undefined;
      await expectError(await post("/batch/", json(posthogBatch(1))), "config_error");
      env.INGEST_WRITE_KEYS = '{"leaky-secret-key": ';
      await expectError(await post("/batch/", json(posthogBatch(1))), "config_error");
    } finally {
      env.INGEST_WRITE_KEYS = original;
    }
    expect(logs.text()).not.toContain("leaky-secret-key");
    expect((await post("/batch/", json(posthogBatch(1)))).status).toBe(200);
  });

  it("an invalid limit var: 503", async () => {
    fakeStreams();
    captureLogs();
    const original = env.MAX_BATCH_EVENTS;
    try {
      env.MAX_BATCH_EVENTS = "lots";
      await expectError(await post("/batch/", json(posthogBatch(1))), "config_error");
    } finally {
      env.MAX_BATCH_EVENTS = original;
    }
  });
});

describe("privacy vars", () => {
  const VARS = [
    "PRIVACY_COLLECT_IP",
    "PRIVACY_COLLECT_USER_AGENT",
    "PRIVACY_STRIP_URL_QUERY",
  ] as const;
  async function withVars<T>(
    vars: Partial<Record<(typeof VARS)[number], string>>,
    run: () => Promise<T>,
  ): Promise<T> {
    const original = Object.fromEntries(VARS.map((name) => [name, env[name]]));
    try {
      Object.assign(env, vars);
      return await run();
    } finally {
      Object.assign(env, original);
    }
  }
  const rnEvent = {
    api_key: POSTHOG_KEY,
    batch: [
      {
        event: "$pageview",
        distinct_id: "user-1",
        uuid: "0192f0c0-0000-7000-8000-00000000aaaa",
        properties: {
          $lib: "web",
          $current_url: "https://a.example.com/x?token=SECRET",
          $raw_user_agent: "Mozilla/5.0 (X11)",
        },
      },
    ],
  };
  const fromBrowser = { headers: { "cf-connecting-ip": "198.51.100.9" } };

  it("defaults: no IP address anywhere, User-Agent and whole URL kept", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    expect((await post("/e/", json(rnEvent), fromBrowser)).status).toBe(200);
    expect(streams.eventRows[0]).toMatchObject({
      context: {
        userAgent: "Mozilla/5.0 (X11)",
        page: { url: rnEvent.batch[0]?.properties.$current_url },
      },
    });
    expect(JSON.stringify(streams.eventRows) + logs.text()).not.toContain("198.51.100.9");
  });

  it("PRIVACY_COLLECT_IP=true: the browser's address is stored in context.ip and never logged", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    await withVars({ PRIVACY_COLLECT_IP: "true" }, async () => {
      expect((await post("/e/", json(rnEvent), fromBrowser)).status).toBe(200);
    });
    expect(streams.eventRows[0]).toHaveProperty("context.ip", "198.51.100.9");
    expect(logs.text()).not.toContain("198.51.100.9");
  });

  it("PRIVACY_COLLECT_USER_AGENT=false and PRIVACY_STRIP_URL_QUERY=true", async () => {
    const streams = fakeStreams();
    captureLogs();
    await withVars(
      { PRIVACY_COLLECT_USER_AGENT: "false", PRIVACY_STRIP_URL_QUERY: "true" },
      async () => {
        expect((await post("/e/", json(rnEvent), fromBrowser)).status).toBe(200);
      },
    );
    expect(JSON.stringify(streams.eventRows)).not.toMatch(/Mozilla|SECRET/);
    expect(streams.eventRows[0]).toHaveProperty("context.page.url", "https://a.example.com/x");
  });

  it.each(VARS.flatMap((name) => ["yes", "", " ", "1"].map((value) => [name, value] as const)))(
    "%s = %j is not true or false: 503, never a guess",
    async (name, value) => {
      fakeStreams();
      captureLogs();
      await withVars({ [name]: value }, async () => {
        await expectError(await post("/batch/", json(posthogBatch(1))), "config_error");
      });
    },
  );

  it("a var that is not set at all means the default", async () => {
    const streams = fakeStreams();
    captureLogs();
    const original = Object.fromEntries(VARS.map((name) => [name, env[name]]));
    try {
      for (const name of VARS) delete env[name];
      expect((await post("/e/", json(rnEvent), fromBrowser)).status).toBe(200);
    } finally {
      Object.assign(env, original);
    }
    expect(streams.eventRows[0]).toHaveProperty("context.userAgent");
    expect(streams.eventRows[0]).not.toHaveProperty("context.ip");
  });
});

describe("geo", () => {
  it("client SDK events take country from request.cf; server events do not", async () => {
    const streams = fakeStreams();
    captureLogs();
    const client = posthogBatch(1);
    const props = client.batch[0]?.properties as Record<string, unknown>;
    props.$lib = "posthog-react-native";
    props.$lib_version = "4.87.3";
    await post("/batch/", json(client), { cf: { country: "JP", region: "Tokyo", city: "Tokyo" } });
    await post("/batch/", json(posthogBatch(1)), { cf: { country: "JP" } });
    const [clientRow, serverRow] = streams.eventRows as Record<string, unknown>[];
    expect(clientRow).toMatchObject({ country_code: "JP" });
    expect(serverRow).not.toHaveProperty("country_code");
  });
});

describe("routing", () => {
  it("Segment settings aux route answers without a valid key", async () => {
    const res = await SELF.fetch(`${ORIGIN}/v1/projects/anything/settings`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(SEGMENT_SETTINGS_RESPONSE);
  });

  it("PostHog aux routes answer fixed bodies", async () => {
    const flags = await SELF.fetch(`${ORIGIN}/flags/?v=2`, { method: "POST", body: "{}" });
    expect(flags.status).toBe(200);
    expect(await flags.json()).toMatchObject({ flags: {} });
    const config = await SELF.fetch(`${ORIGIN}/array/phc_x/config`);
    expect(await config.json()).toMatchObject({ hasFeatureFlags: false });
  });

  it("unknown path or method: 404 without touching a binding", async () => {
    const streams = fakeStreams();
    const limit = vi.spyOn(env.IP_RATE_LIMITER, "limit");
    await expectError(await SELF.fetch(`${ORIGIN}/v1/unknown`, { method: "POST" }), "not_found");
    await expectError(await SELF.fetch(`${ORIGIN}/v1/batch`), "not_found");
    expect(limit).not.toHaveBeenCalled();
    expect(streams.events).toEqual([]);
  });

  it("unknown path: the same 404, and one warn ingest.not_found line with no secrets", async () => {
    const logs = captureLogs();
    // A warning, not info: the capture helper merges levels, so read the warn spy itself.
    const warn = vi.spyOn(console, "warn");
    // Built at run time so the secret scan does not see a token-shaped literal.
    const key = ["phc", "k".repeat(43)].join("_");
    const auth = basic(SEGMENT_KEY);
    const res = await SELF.fetch(`${ORIGIN}/v1/wrong/${key}/x?api_key=${SEGMENT_KEY}#frag`, {
      method: "POST",
      headers: { authorization: auth, "x-write-key": SEGMENT_KEY },
      body: JSON.stringify({ writeKey: SEGMENT_KEY, event: "Order Completed" }),
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('{"error":"not_found"}');
    const line = {
      msg: "ingest.not_found",
      v: 1,
      method: "POST",
      path: `/<2 chars>/<5 chars>/<${String(key.length)} chars>/<1 chars>`,
      path_truncated: false,
    };
    expect(notFoundLines(logs)).toEqual([line]);
    expect(warn.mock.calls).toEqual([[line]]);
    const text = logs.text();
    for (const secret of [
      key,
      SEGMENT_KEY,
      auth,
      auth.slice(6),
      "api_key",
      "frag",
      "Order Completed",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it.each([
    [
      "/wrong/v1/projects/demoKey8/settings",
      "/<5 chars>/v1/projects/<8 chars>/settings",
      ["demoKey8", "wrong"],
    ],
    [
      "/wrong/v1/projects/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb/settings",
      "/<5 chars>/<2 chars>/<8 chars>/<16 chars>/<16 chars>/settings",
      ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"],
    ],
    [
      "/prefix/array/demo%4Bey8/config",
      "/<6 chars>/array/<10 chars>/config",
      ["demo%4Bey8", "demoKey8", "prefix"],
    ],
    ["/webhooks/revenuecat/demoToken8", "/webhooks/revenuecat/<10 chars>", ["demoToken8"]],
    // A key or token that spells a route word is still masked in its slot.
    [
      "/wrong/v1/projects/webhooks/settings",
      "/<5 chars>/v1/projects/<8 chars>/settings",
      ["webhooks"],
    ],
    ["/array/webhooks/config", "/array/<8 chars>/config", ["webhooks"]],
    ["/webhooks/revenuecat/identify", "/webhooks/revenuecat/<8 chars>", ["identify"]],
    // A token after a webhook endpoint is masked even when it spells a route.
    ["/webhooks/revenuecat/settings", "/webhooks/revenuecat/<8 chars>", ["settings"]],
    [
      "/x/webhooks/revenuecat/i/v1/analytics/events/",
      "/<1 chars>/webhooks/revenuecat/<1 chars>/<2 chars>/<9 chars>/<6 chars>/",
      ["analytics", "events"],
    ],
    [
      "/wrong/v1/projects/projects/settings/settings",
      "/<5 chars>/<2 chars>/<8 chars>/<8 chars>/<8 chars>/settings",
      ["projects"],
    ],
    // A prefixed URL and a doubled /v1 show the route; anything else is lengths only.
    ["/proxy/v1/batch", "/<5 chars>/v1/batch", ["proxy"]],
    ["/v1/v1/batch/", "/<2 chars>/v1/batch/", []],
    ["/v1/batch/extra", "/<2 chars>/<5 chars>/<5 chars>", ["batch", "extra"]],
    [
      "/users/a%40example.org/192.0.2.1",
      "/<5 chars>/<15 chars>/<9 chars>",
      ["example.org", "a%40", "a@", "192.0.2.1", "users"],
    ],
  ])("ingest.not_found masks every non-literal segment: %s", async (path, template, hidden) => {
    const logs = captureLogs();
    const res = await SELF.fetch(`${ORIGIN}${path}`, { method: "POST", body: "{}" });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('{"error":"not_found"}');
    expect(notFoundLines(logs)).toEqual([
      { msg: "ingest.not_found", v: 1, method: "POST", path: template, path_truncated: false },
    ]);
    const text = logs.text();
    for (const value of hidden) expect(text).not.toContain(value);
  });

  it("matched routes, refusals and preflights write no ingest.not_found line", async () => {
    fakeStreams();
    const logs = captureLogs();
    expect((await SELF.fetch(`${ORIGIN}/healthz`)).status).toBe(200);
    expect((await post("/v1/batch", json(segmentBatch(1)))).status).toBe(401);
    const preflight = await SELF.fetch(`${ORIGIN}/v1/batch`, {
      method: "OPTIONS",
      headers: { origin: "https://app.example", "access-control-request-method": "POST" },
    });
    expect(preflight.status).toBeLessThan(300);
    expect((await SELF.fetch(`${ORIGIN}/array/phc_x/config`)).status).toBe(200);
    expect(notFoundLines(logs)).toEqual([]);
  });

  it("ingest.not_found caps a long path", async () => {
    const logs = captureLogs();
    const path = `/${"v1/".repeat(500)}`;
    const res = await SELF.fetch(`${ORIGIN}${path}`, { method: "PUT" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(notFoundLines(logs)).toEqual([
      {
        msg: "ingest.not_found",
        v: 1,
        method: "PUT",
        path: `/${"<2 chars>/".repeat(500)}`.slice(0, MAX_PATH_CHARS),
        path_truncated: true,
      },
    ]);
  });

  it("ingest.not_found caps the method", () => {
    // workerd refuses unknown methods before the Worker runs; the cap is a backstop.
    expect(notFoundLogRecord("X".repeat(100), `${ORIGIN}/v1/batch`, ROUTE_TEMPLATES)).toEqual({
      msg: "ingest.not_found",
      v: 1,
      method: "X".repeat(MAX_METHOD_CHARS),
      path: "/v1/batch",
      path_truncated: false,
    });
  });

  it("a wrong method on a route logs the route", async () => {
    const logs = captureLogs();
    const res = await SELF.fetch(`${ORIGIN}/v1/batch`, { method: "GET" });
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(notFoundLines(logs)).toEqual([
      { msg: "ingest.not_found", v: 1, method: "GET", path: "/v1/batch", path_truncated: false },
    ]);
  });

  it("two equally long matching patterns: lengths only (spec 6.7 tie rule)", () => {
    const tie = routeTemplates(["/a/:x", "/:y/b"]);
    expect(notFoundLogRecord("GET", `${ORIGIN}/p/a/b`, tie).path).toBe(
      "/<1 chars>/<1 chars>/<1 chars>",
    );
    // Without the tie the longest pattern shows.
    expect(notFoundLogRecord("GET", `${ORIGIN}/p/a/b`, routeTemplates(["/a/:x"])).path).toBe(
      "/<1 chars>/a/<1 chars>",
    );
  });

  it("every registered route shows its fixed segments and masks its slots, whatever fills them", () => {
    const patterns = [
      "/healthz",
      ...ADAPTERS.flatMap((a) => [...a.ingestRoutes, ...a.auxRoutes].map((r) => r.path)),
    ];
    expect(patterns.length).toBeGreaterThan(20);
    const words = new Set(
      ROUTE_TEMPLATES.flat().filter((s): s is string => s !== null && s.length >= 8),
    );
    expect(words).toContain("webhooks");
    for (const word of ["paramval", ...words]) {
      for (const pattern of patterns) {
        const filled = pattern.replace(/:[A-Za-z0-9_]+/g, word);
        const expected = pattern.replace(/:[A-Za-z0-9_]+/g, `<${String(word.length)} chars>`);
        const got = notFoundLogRecord("GET", `${ORIGIN}${filled}`, ROUTE_TEMPLATES).path;
        expect(got, `${pattern} with ${word}`).toBe(expected);
        expect(
          notFoundLogRecord("GET", `${ORIGIN}/prefix${filled}`, ROUTE_TEMPLATES).path,
          `/prefix${pattern} with ${word}`,
        ).toBe(`/<6 chars>${expected}`);
      }
    }
  });

  it("/healthz still answers", async () => {
    const res = await SELF.fetch(`${ORIGIN}/healthz`);
    expect(await res.json()).toEqual({ ok: true, service: "hapsu-ingest" });
  });
});

describe("request log line", () => {
  it("one ingest.request line per request, with counts and no secrets", async () => {
    fakeStreams();
    const logs = captureLogs();
    const body = segmentBatch(2);
    const auth = basic(SEGMENT_KEY);
    const res = await post("/v1/batch", await gzip(json(body)), {
      headers: { authorization: auth, "content-encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    const lines = logs.requestLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      msg: "ingest.request",
      v: 1,
      protocol: "segment",
      route: "/v1/batch",
      status: 200,
      outcome: "ok",
      project_id: "proj_segment_py",
      encoding: "gzip",
      body_bytes: json(body).length,
      events_in: 2,
      rejected: {},
      discarded: {},
    });
    expect(lines[0]?.wire_bytes).toBeGreaterThan(0);
    expect(typeof lines[0]?.duration_ms).toBe("number");
    // The send layer's line is still there, once.
    expect(
      logs.calls.flat().filter((a) => (a as { msg?: string }).msg === "ingest.send"),
    ).toHaveLength(1);
    const text = logs.text();
    for (const secret of [SEGMENT_KEY, auth, auth.slice(6), "Order Completed"]) {
      expect(text).not.toContain(secret);
    }
  });
});
