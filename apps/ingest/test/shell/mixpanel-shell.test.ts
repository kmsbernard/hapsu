// Shell behaviors for Mixpanel routes (issue #59 / I11, brief §6.2 "Mixpanel responses"):
// per-route error responses, unknown-token 200 status:0, undecodable body 200 status:0 vs
// interrupted upload 400 read_failed, valid gzip over cap 413, and passing parsed form flags
// (verbose) through payload to success(). (Spec tag 6.2.mixpanel-responses stays waived until #124.)

import { env } from "cloudflare:workers";
import type { EventsRow } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IngestRoute, RequestInfo } from "../../src/adapters/types.ts";
import { OutputTooLargeError } from "../../src/pipeline/send.ts";
import { handleIngest } from "../../src/shell/ingest.ts";
import { ERROR_STATUS, type ErrorCode, mixpanelErrorResponse } from "../../src/shell/responses.ts";
import { captureLogs, fakeStreams, gzip, ORIGIN, SEGMENT_KEY } from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

interface TestMixpanelPayload {
  readonly records: readonly { readonly event: string }[];
  readonly verbose: boolean;
}

const decoder = new TextDecoder();

/** Minimal Mixpanel-shaped route exercising the shell contract without implementing #124. */
function makeMixpanelShellRoute(
  overrides: Partial<IngestRoute<TestMixpanelPayload>> = {},
): IngestRoute<TestMixpanelPayload> {
  return {
    method: "POST",
    path: "/track",
    credential: "write_key",
    bodyEncoding: (req) => {
      const ce = (req.headers.get("content-encoding") ?? "").trim().toLowerCase();
      return ce === "gzip" || ce === "x-gzip" ? "gzip" : "identity";
    },
    parse: (_req, body) => {
      const text = decoder.decode(body).trim();
      let rawJson: string;
      let verbose = false;
      if (text.startsWith("[") || text.startsWith("{")) {
        rawJson = text;
      } else {
        const params = new URLSearchParams(text);
        const data = params.get("data");
        if (data === null) {
          return { ok: false, error: { kind: "malformed_body", detail: "missing data field" } };
        }
        rawJson = data;
        verbose = params.get("verbose") === "1";
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        return { ok: false, error: { kind: "malformed_body", detail: "invalid json" } };
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const first = list[0];
      if (
        typeof first !== "object" ||
        first === null ||
        Array.isArray(first) ||
        typeof (first as { properties?: { token?: unknown } }).properties?.token !== "string" ||
        (first as { properties: { token: string } }).properties.token === ""
      ) {
        return { ok: false, error: { kind: "missing_write_key", detail: "missing token" } };
      }
      const token = (first as { properties: { token: string } }).properties.token;
      return {
        ok: true,
        writeKey: token,
        payload: {
          records: list.map((item) => ({
            event:
              typeof item === "object" &&
              item !== null &&
              typeof (item as { event?: unknown }).event === "string"
                ? (item as { event: string }).event
                : "unknown",
          })),
          verbose,
        },
      };
    },
    eventCount: (payload) => payload.records.length,
    normalize: async (payload, ctx) => {
      const iso = ctx.receivedAt.toISOString();
      const events: EventsRow[] = payload.records.map((rec, i) => {
        const row: EventsRow = {
          project_id: ctx.projectId,
          event_id: `mp-shell-test-${i}`,
          received_at: iso,
          occurred_at: iso,
          original_at: null,
          sent_at: null,
          time_basis: "client",
          event_kind: "track",
          event_name: rec.event,
          view_name: null,
          distinct_id: "user-1",
          distinct_id_kind: "user",
          user_id: "user-1",
          anonymous_id: null,
          session_id: null,
          platform: "web",
          os_name: null,
          os_version: null,
          app_version: null,
          country_code: null,
          page_host: null,
          page_path: null,
          referrer_host: null,
          properties: {},
          context: {},
          traits: null,
          source_protocol: "mixpanel",
          sdk_name: "web",
          sdk_version: "2.87.0",
          normalization_version: 2,
        };
        ctx.onRow?.(row, null, i, -1);
        return row;
      });
      return {
        events,
        identityEdges: [],
        identityEdgeEventIndices: [],
        rejected: [],
        discarded: {},
      };
    },
    errorResponse: (code) => mixpanelErrorResponse(code),
    success: (req: RequestInfo, payload: TestMixpanelPayload) => ({
      status: 200,
      body: req.query.get("verbose") === "1" || payload.verbose ? { status: 1, error: null } : 1,
    }),
    ...overrides,
  };
}

function makeRequest(
  pathAndQuery: string,
  body: BodyInit | null,
  headers: Record<string, string> = {},
): Request {
  return new Request(`${ORIGIN}${pathAndQuery}`, {
    method: "POST",
    body,
    headers: {
      "cf-connecting-ip": "192.0.2.59",
      ...headers,
    },
  });
}

function trackJson(token: string, count = 1): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, i) => ({
      event: `ev_${i}`,
      properties: { token },
    })),
  );
}

describe("mixpanelErrorResponse (brief 6.2 Mixpanel responses table)", () => {
  const EXPECTED: Record<ErrorCode, { status: number; body: unknown }> = {
    not_found: { status: 404, body: { status: 0, error: "not_found" } },
    missing_write_key: { status: 200, body: { status: 0, error: "invalid token" } },
    unknown_write_key: { status: 200, body: { status: 0, error: "invalid token" } },
    missing_webhook_token: { status: 401, body: { status: 0, error: "missing_webhook_token" } },
    unknown_webhook_token: { status: 401, body: { status: 0, error: "unknown_webhook_token" } },
    invalid_webhook_signature: {
      status: 401,
      body: { status: 0, error: "invalid_webhook_signature" },
    },
    malformed_body: { status: 200, body: { status: 0, error: "malformed_body" } },
    bad_gzip: { status: 200, body: { status: 0, error: "bad_gzip" } },
    read_failed: { status: 400, body: { status: 0, error: "read_failed" } },
    historical_migration_not_supported: {
      status: 400,
      body: { status: 0, error: "historical_migration_not_supported" },
    },
    body_too_large: { status: 413, body: { status: 0, error: "body_too_large" } },
    output_too_large: { status: 413, body: { status: 0, error: "output_too_large" } },
    wire_too_large: { status: 413, body: { status: 0, error: "wire_too_large" } },
    too_many_events: { status: 413, body: { status: 0, error: "too_many_events" } },
    unsupported_encoding: { status: 415, body: { status: 0, error: "unsupported_encoding" } },
    rate_limited: { status: 429, body: { status: 0, error: "rate_limited" } },
    byte_limited: { status: 429, body: { status: 0, error: "byte_limited" } },
    quota_exceeded: { status: 429, body: { status: 0, error: "quota_exceeded" } },
    send_failed: { status: 503, body: { error: "send_failed" } },
    quota_unavailable: { status: 503, body: { error: "quota_unavailable" } },
    config_error: { status: 503, body: { error: "config_error" } },
    internal_error: { status: 500, body: { error: "internal_error" } },
  };

  it("covers every ErrorCode row in ERROR_STATUS", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(Object.keys(ERROR_STATUS).sort());
    for (const code of Object.keys(ERROR_STATUS) as ErrorCode[]) {
      expect(mixpanelErrorResponse(code), code).toEqual(EXPECTED[code]);
    }
  });
});

describe("handleIngest shell behaviors for Mixpanel routes (issue #59)", () => {
  it("passes request and parsed form verbose flag to route.success()", async () => {
    const streams = fakeStreams();
    captureLogs();
    const route = makeMixpanelShellRoute();

    // 1. Non-verbose JSON body -> bare JSON number 1.
    const quiet = await handleIngest(
      makeRequest("/track", trackJson(SEGMENT_KEY), { "content-type": "application/json" }),
      env,
      "mixpanel",
      route,
    );
    expect(quiet.status).toBe(200);
    expect(quiet.headers.get("content-type")).toBe("application/json");
    expect(await quiet.text()).toBe("1");

    // 2. Verbose via query string (?verbose=1) -> {"status":1,"error":null}.
    const verboseQuery = await handleIngest(
      makeRequest("/track?verbose=1", trackJson(SEGMENT_KEY), {
        "content-type": "application/json",
      }),
      env,
      "mixpanel",
      route,
    );
    expect(verboseQuery.status).toBe(200);
    expect(await verboseQuery.json()).toEqual({ status: 1, error: null });

    // 3. Verbose via form body (data=...&verbose=1) -> passed via parsed payload after body read.
    const verboseFormBody = new URLSearchParams({
      data: trackJson(SEGMENT_KEY),
      verbose: "1",
    }).toString();
    const verboseForm = await handleIngest(
      makeRequest("/track", verboseFormBody, {
        "content-type": "application/x-www-form-urlencoded",
      }),
      env,
      "mixpanel",
      route,
    );
    expect(verboseForm.status).toBe(200);
    expect(await verboseForm.json()).toEqual({ status: 1, error: null });

    // 4. Non-verbose form body (verbose=0) -> bare JSON number 1.
    const quietFormBody = new URLSearchParams({
      data: trackJson(SEGMENT_KEY),
      verbose: "0",
    }).toString();
    const quietForm = await handleIngest(
      makeRequest("/track", quietFormBody, {
        "content-type": "application/x-www-form-urlencoded",
      }),
      env,
      "mixpanel",
      route,
    );
    expect(quietForm.status).toBe(200);
    expect(await quietForm.text()).toBe("1");
    expect(streams.eventRows).toHaveLength(4);
  });

  it("answers unknown or missing token with 200 status:0 and logs warn without leaking the token", async () => {
    const streams = fakeStreams();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logs = captureLogs();
    const route = makeMixpanelShellRoute();

    const unknownRes = await handleIngest(
      makeRequest("/track", trackJson("revoked-mixpanel-token-xyz"), {
        "content-type": "application/json",
      }),
      env,
      "mixpanel",
      route,
    );
    expect(unknownRes.status).toBe(200);
    expect(await unknownRes.json()).toEqual({ status: 0, error: "invalid token" });

    // Empty array / missing token -> missing_write_key -> 200 status:0 invalid token.
    const emptyRes = await handleIngest(
      makeRequest("/track", "[]", { "content-type": "application/json" }),
      env,
      "mixpanel",
      route,
    );
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ status: 0, error: "invalid token" });

    // Also when parse returns ok: true with writeKey: undefined.
    const undefinedKeyRoute = makeMixpanelShellRoute({
      parse: () => ({ ok: true, payload: { records: [{ event: "x" }], verbose: false } }),
    });
    const undefRes = await handleIngest(
      makeRequest("/track", "[]", { "content-type": "application/json" }),
      env,
      "mixpanel",
      undefinedKeyRoute,
    );
    expect(undefRes.status).toBe(200);
    expect(await undefRes.json()).toEqual({ status: 0, error: "invalid token" });

    expect(streams.eventRows).toHaveLength(0);
    expect(logs.text()).not.toContain("revoked-mixpanel-token-xyz");
    expect(logs.requestLines().map((l) => [l.status, l.outcome])).toEqual([
      [200, "unknown_write_key"],
      [200, "missing_write_key"],
      [200, "missing_write_key"],
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(3);
  });

  it("answers malformed bodies with 200 status:0 and logs outcome malformed_body", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const route = makeMixpanelShellRoute();

    const res = await handleIngest(
      makeRequest("/track", "not-valid-form-or-json", { "content-type": "text/plain" }),
      env,
      "mixpanel",
      route,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 0, error: "malformed_body" });
    expect(streams.eventRows).toHaveLength(0);
    expect(logs.requestLines()[0]).toMatchObject({ status: 200, outcome: "malformed_body" });
  });

  it("distinguishes interrupted gzip upload (400 read_failed) from invalid gzip bytes (200 bad_gzip) and valid gzip over cap (413 body_too_large)", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const route = makeMixpanelShellRoute();

    // 1. Interrupted gzip upload -> 400 read_failed (transient; SDKs should resend).
    const compressed = await gzip(trackJson(SEGMENT_KEY, 10));
    const half = compressed.slice(0, Math.floor(compressed.byteLength / 2));
    let pulled = false;
    const interrupted = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!pulled) {
          pulled = true;
          controller.enqueue(half);
          return;
        }
        controller.error(new Error("connection dropped mid-upload"));
      },
    });
    const interruptedRes = await handleIngest(
      makeRequest("/track", interrupted, { "content-encoding": "gzip" }),
      env,
      "mixpanel",
      route,
    );
    expect(interruptedRes.status).toBe(400);
    expect(await interruptedRes.json()).toEqual({ status: 0, error: "read_failed" });

    // 2. Invalid gzip bytes -> 200 bad_gzip (permanent; do not retry forever).
    const badGzipRes = await handleIngest(
      makeRequest("/track", "definitely not gzip bytes", { "content-encoding": "gzip" }),
      env,
      "mixpanel",
      route,
    );
    expect(badGzipRes.status).toBe(200);
    expect(await badGzipRes.json()).toEqual({ status: 0, error: "bad_gzip" });

    // 3. Valid gzip body over the decompressed size cap -> 413 body_too_large.
    const smallLimitEnv = { ...env, MAX_BODY_BYTES: "256" };
    const overCap = await gzip(trackJson(SEGMENT_KEY, 20));
    expect(overCap.byteLength).toBeLessThan(256);
    const overCapRes = await handleIngest(
      makeRequest("/track", overCap, { "content-encoding": "gzip" }),
      smallLimitEnv,
      "mixpanel",
      route,
    );
    expect(overCapRes.status).toBe(413);
    expect(await overCapRes.json()).toEqual({ status: 0, error: "body_too_large" });

    expect(streams.eventRows).toHaveLength(0);
    expect(logs.requestLines().map((l) => [l.status, l.outcome])).toEqual([
      [400, "read_failed"],
      [200, "bad_gzip"],
      [413, "body_too_large"],
    ]);
  });

  it("formats 413, 415, and 429 with status:0 while keeping Retry-After and leaves 5xx unchanged", async () => {
    fakeStreams();
    captureLogs();
    const route = makeMixpanelShellRoute();

    // 415 unsupported_encoding
    const encRes = await handleIngest(
      makeRequest("/track", trackJson(SEGMENT_KEY), { "content-encoding": "br" }),
      env,
      "mixpanel",
      route,
    );
    expect(encRes.status).toBe(415);
    expect(await encRes.json()).toEqual({ status: 0, error: "unsupported_encoding" });

    // 413 too_many_events
    const batchCapRes = await handleIngest(
      makeRequest("/track", trackJson(SEGMENT_KEY, 3), { "content-type": "application/json" }),
      { ...env, MAX_BATCH_EVENTS: "2" },
      "mixpanel",
      route,
    );
    expect(batchCapRes.status).toBe(413);
    expect(await batchCapRes.json()).toEqual({ status: 0, error: "too_many_events" });

    // 413 output_too_large
    const outCapRoute = makeMixpanelShellRoute({
      normalize: async () => {
        throw new OutputTooLargeError("output cap exceeded");
      },
    });
    const outCapRes = await handleIngest(
      makeRequest("/track", trackJson(SEGMENT_KEY), { "content-type": "application/json" }),
      env,
      "mixpanel",
      outCapRoute,
    );
    expect(outCapRes.status).toBe(413);
    expect(await outCapRes.json()).toEqual({ status: 0, error: "output_too_large" });

    // 429 rate_limited preserves Retry-After header
    vi.spyOn(env.IP_RATE_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const rlRes = await handleIngest(
      makeRequest("/track", trackJson(SEGMENT_KEY), { "content-type": "application/json" }),
      env,
      "mixpanel",
      route,
    );
    expect(rlRes.status).toBe(429);
    expect(rlRes.headers.get("retry-after")).toBe("10");
    expect(await rlRes.json()).toEqual({ status: 0, error: "rate_limited" });

    // 429 byte_limited preserves Retry-After header
    vi.spyOn(env.KEY_BYTES_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const blRes = await handleIngest(
      makeRequest("/track", trackJson(SEGMENT_KEY), { "content-type": "application/json" }),
      env,
      "mixpanel",
      route,
    );
    expect(blRes.status).toBe(429);
    expect(blRes.headers.get("retry-after")).toBe("10");
    expect(await blRes.json()).toEqual({ status: 0, error: "byte_limited" });

    // 413 wire_too_large via declared content-length
    const wireCapRes = await handleIngest(
      makeRequest("/track", trackJson(SEGMENT_KEY), {
        "content-type": "application/json",
        "content-length": "9999999",
      }),
      env,
      "mixpanel",
      route,
    );
    expect(wireCapRes.status).toBe(413);
    expect(await wireCapRes.json()).toEqual({ status: 0, error: "wire_too_large" });

    // 429 quota_exceeded preserves Retry-After header and 503 quota_unavailable stays unchanged
    const fakeQuotaExceededEnv = {
      ...env,
      WRITE_KEY_QUOTA: {
        getByName: () => ({
          reserve: async () => ({
            granted: 0,
            expiresAt: Date.now() + 3_600_000,
            refused: { period: "hour" as const, resetAt: Date.now() + 42_000 },
          }),
        }),
      } as unknown as typeof env.WRITE_KEY_QUOTA,
    };
    const quotaExceededRes = await handleIngest(
      makeRequest("/track", trackJson("FAKE_QUOTA_KEY_over"), {
        "content-type": "application/json",
      }),
      fakeQuotaExceededEnv,
      "mixpanel",
      route,
    );
    expect(quotaExceededRes.status).toBe(429);
    const retryAfter = Number(quotaExceededRes.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(41);
    expect(retryAfter).toBeLessThanOrEqual(42);
    expect(await quotaExceededRes.json()).toEqual({ status: 0, error: "quota_exceeded" });

    const fakeQuotaUnavailableEnv = {
      ...env,
      WRITE_KEY_QUOTA: {
        getByName: () => ({
          reserve: async () => {
            throw new Error("DO unreachable");
          },
        }),
      } as unknown as typeof env.WRITE_KEY_QUOTA,
    };
    const quotaUnavailableRes = await handleIngest(
      makeRequest("/track", trackJson("FAKE_QUOTA_KEY_cold"), {
        "content-type": "application/json",
      }),
      fakeQuotaUnavailableEnv,
      "mixpanel",
      route,
    );
    expect(quotaUnavailableRes.status).toBe(503);
    expect(await quotaUnavailableRes.json()).toEqual({ error: "quota_unavailable" });

    // 503 send_failed stays unchanged (no status: 0)
    fakeStreams({ failEvents: true });
    const sendFailRes = await handleIngest(
      makeRequest("/track", trackJson(SEGMENT_KEY), { "content-type": "application/json" }),
      env,
      "mixpanel",
      route,
    );
    expect(sendFailRes.status).toBe(503);
    expect(await sendFailRes.json()).toEqual({ error: "send_failed" });

    // 503 config_error stays unchanged
    const badConfigRes = await handleIngest(
      makeRequest("/track", trackJson(SEGMENT_KEY), { "content-type": "application/json" }),
      { ...env, INGEST_WRITE_KEYS: "" },
      "mixpanel",
      route,
    );
    expect(badConfigRes.status).toBe(503);
    expect(await badConfigRes.json()).toEqual({ error: "config_error" });

    // 500 internal_error stays unchanged
    const boomRoute = makeMixpanelShellRoute({
      normalize: async () => {
        throw new RangeError("boom");
      },
    });
    const boomRes = await handleIngest(
      makeRequest("/track", trackJson(SEGMENT_KEY), { "content-type": "application/json" }),
      env,
      "mixpanel",
      boomRoute,
    );
    expect(boomRes.status).toBe(500);
    expect(await boomRes.json()).toEqual({ error: "internal_error" });
  });
});
