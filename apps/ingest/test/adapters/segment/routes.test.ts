import { describe, expect, it } from "vitest";
import {
  basicAuthWriteKey,
  SEGMENT_SETTINGS_RESPONSE,
  type SegmentPayload,
  segmentAdapter,
} from "../../../src/adapters/segment/index.ts";
import type { IngestRoute } from "../../../src/adapters/types.ts";
import { basic, bytes, context, request } from "./helpers.ts";

function route(path: string): IngestRoute<SegmentPayload> {
  const found = segmentAdapter.ingestRoutes.find((r) => r.path === path);
  if (!found) throw new Error(`no route ${path}`);
  return found;
}

const batchBody = (extra: Record<string, unknown> = {}) => ({
  batch: [{ type: "track", event: "E", anonymousId: "a1" }],
  sentAt: "2026-11-29T00:00:00Z",
  ...extra,
});

describe("routes", () => {
  it("registers the SDK and HTTP API ingest paths, all POST", () => {
    expect(segmentAdapter.protocol).toBe("segment");
    expect(segmentAdapter.ingestRoutes.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /v1/b",
      "POST /v1/batch",
      "POST /v1/import",
      "POST /v1/track",
      "POST /v1/identify",
      "POST /v1/page",
      "POST /v1/screen",
      "POST /v1/group",
      "POST /v1/alias",
      // analytics.js one-letter paths.
      "POST /v1/t",
      "POST /v1/i",
      "POST /v1/p",
      "POST /v1/s",
      "POST /v1/g",
      "POST /v1/a",
    ]);
  });

  it("answers success with 200 {success: true}", () => {
    for (const r of segmentAdapter.ingestRoutes) {
      expect(r.success()).toEqual({ status: 200, body: { success: true } });
    }
  });
});

describe("settings aux route", () => {
  it("GET /v1/projects/:writeKey/settings returns integrations['Segment.io'] for any key", () => {
    expect(segmentAdapter.auxRoutes).toHaveLength(1);
    const settings = segmentAdapter.auxRoutes[0];
    if (!settings) throw new Error("missing route");
    expect(settings.method).toBe("GET");
    expect(settings.path).toBe("/v1/projects/:writeKey/settings");
    const response = settings.respond(request("/v1/projects/anything/settings", {}, "GET"), {
      writeKey: "anything",
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ integrations: { "Segment.io": {} } });
    expect(response.body).toBe(SEGMENT_SETTINGS_RESPONSE);
    // No apiHost: the RN SDK would otherwise send events there instead of to its proxy.
    expect(JSON.stringify(response.body)).not.toContain("apiHost");
    expect(JSON.stringify(response.body)).not.toContain("anything");
  });
});

describe("bodyEncoding", () => {
  const cases: [Record<string, string>, string][] = [
    [{}, "identity"],
    [{ "content-encoding": "gzip" }, "gzip"],
    [{ "content-encoding": " GZIP " }, "gzip"],
    [{ "content-encoding": "x-gzip" }, "gzip"],
    [{ "content-encoding": "X-GZIP" }, "gzip"],
    [{ "content-encoding": "not-gzip" }, "identity"],
    [{ "content-encoding": "identity" }, "identity"],
  ];
  it.each(cases)("%j → %s", (headers, expected) => {
    expect(route("/v1/batch").bodyEncoding(request("/v1/batch", headers))).toBe(expected);
    expect(route("/v1/import").bodyEncoding(request("/v1/import", headers))).toBe(expected);
  });
});

describe("write key", () => {
  const batch = route("/v1/batch");

  it("from Basic Auth (Python)", () => {
    const parsed = batch.parse(
      request("/v1/batch", { authorization: basic("key_basic") }),
      bytes(batchBody()),
    );
    expect(parsed).toMatchObject({ ok: true, writeKey: "key_basic" });
  });

  it("from Basic Auth on /v1/import (Ruby, Java, .NET, classic Android)", () => {
    const parsed = route("/v1/import").parse(
      request("/v1/import", { authorization: basic("key_import") }),
      bytes(batchBody()),
    );
    expect(parsed).toMatchObject({ ok: true, writeKey: "key_import" });
  });

  it("from the body (React Native /v1/b)", () => {
    const parsed = route("/v1/b").parse(
      request("/v1/b"),
      bytes(batchBody({ writeKey: "key_body" })),
    );
    expect(parsed).toMatchObject({ ok: true, writeKey: "key_body" });
  });

  it("Basic Auth wins when both are present", () => {
    const parsed = batch.parse(
      request("/v1/batch", { authorization: basic("key_basic") }),
      bytes(batchBody({ writeKey: "key_body" })),
    );
    expect(parsed).toMatchObject({ ok: true, writeKey: "key_basic" });
  });

  it("falls back to the body when the header is Bearer or undecodable", () => {
    for (const authorization of ["Bearer token", "Basic !!!", "Basic Og=="]) {
      const parsed = batch.parse(
        request("/v1/batch", { authorization }),
        bytes(batchBody({ writeKey: "key_body" })),
      );
      expect(parsed).toMatchObject({ ok: true, writeKey: "key_body" });
    }
  });

  it("missing everywhere → missing_write_key, without echoing anything", () => {
    const parsed = batch.parse(request("/v1/batch"), bytes(batchBody({ writeKey: "" })));
    expect(parsed).toMatchObject({ ok: false, error: { kind: "missing_write_key" } });
  });

  it("Basic Auth without colon uses the whole decoded value", () => {
    expect(basicAuthWriteKey(new Headers({ authorization: `Basic ${btoa("k1")}` }))).toBe("k1");
  });

  it("body writeKey is not part of the payload handed to normalize", () => {
    const parsed = route("/v1/track").parse(
      request("/v1/track"),
      bytes({ writeKey: "SECRET_KEY", event: "E", anonymousId: "a1" }),
    );
    if (!parsed.ok) throw new Error(parsed.error.detail);
    expect(JSON.stringify(parsed.payload)).not.toContain("SECRET_KEY");
  });
});

describe("malformed bodies", () => {
  const cases: [string, string | object][] = [
    ["not JSON", "{nope"],
    ["JSON array", [1, 2]],
    ["batch missing", { sentAt: "x" }],
    ["batch not an array", { batch: {} }],
  ];
  it.each(cases)("%s → malformed_body", (_, body) => {
    const parsed = route("/v1/batch").parse(
      request("/v1/batch", { authorization: basic("k") }),
      bytes(body),
    );
    expect(parsed).toMatchObject({ ok: false, error: { kind: "malformed_body" } });
  });

  it("single call with a non-object body → malformed_body", () => {
    const parsed = route("/v1/track").parse(request("/v1/track"), bytes("[]"));
    expect(parsed).toMatchObject({ ok: false, error: { kind: "malformed_body" } });
  });

  it("an empty batch parses and normalizes to nothing", async () => {
    const parsed = route("/v1/batch").parse(
      request("/v1/batch", { authorization: basic("k") }),
      bytes({ batch: [] }),
    );
    if (!parsed.ok) throw new Error(parsed.error.detail);
    const result = await route("/v1/batch").normalize(parsed.payload, context());
    expect(result).toEqual({
      events: [],
      identityEdges: [],
      identityEdgeEventIndices: [],
      rejected: [],
      discarded: {},
    });
  });

  it("invalid UTF-8 in the body is replaced, not rejected", async () => {
    const prefix = bytes('{"writeKey":"k","batch":[{"type":"track","anonymousId":"a1","event":"x');
    const suffix = bytes('"}]}');
    const raw = new Uint8Array([...prefix, 0xff, ...suffix]);
    const parsed = route("/v1/b").parse(request("/v1/b"), raw);
    if (!parsed.ok) throw new Error(parsed.error.detail);
    const result = await route("/v1/b").normalize(parsed.payload, context());
    expect(result.events[0]?.event_name).toBe("x�");
  });
});

describe("parsed payloads", () => {
  it("batch: messages, batch sentAt and batch context", () => {
    const parsed = route("/v1/batch").parse(
      request("/v1/batch", { authorization: basic("k") }),
      bytes(batchBody({ context: { locale: "ko-KR" }, integrations: { All: false } })),
    );
    expect(parsed).toEqual({
      ok: true,
      writeKey: "k",
      payload: {
        messages: [{ type: "track", event: "E", anonymousId: "a1" }],
        batchSentAt: "2026-11-29T00:00:00Z",
        batchContext: { locale: "ko-KR" },
      },
    });
  });

  it.each(["track", "identify", "page", "screen", "group", "alias"])(
    "/v1/%s: the path sets the message type",
    async (type) => {
      const r = route(`/v1/${type}`);
      const parsed = r.parse(
        request(`/v1/${type}`, { authorization: basic("k") }),
        bytes({
          type: "something-else",
          event: "E",
          userId: "u1",
          previousId: "p",
          groupId: "g",
          sentAt: "2026-11-29T00:00:09Z",
        }),
      );
      if (!parsed.ok) throw new Error(parsed.error.detail);
      expect(parsed.payload.messages).toHaveLength(1);
      expect(parsed.payload.batchSentAt).toBeUndefined();
      const result = await r.normalize(parsed.payload, context());
      expect(result.rejected).toEqual([]);
      expect(result.events[0]?.event_kind).toBe(type);
      // Single-call sentAt is the event-level sentAt.
      expect(result.events[0]?.sent_at).toBe("2026-11-29T00:00:09.000000Z");
    },
  );
});
