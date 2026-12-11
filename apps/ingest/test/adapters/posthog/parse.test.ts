import { describe, expect, it } from "vitest";
import { posthogAdapter } from "../../../src/adapters/posthog/index.ts";
import type { PostHogPayload } from "../../../src/adapters/posthog/parse.ts";
import { bodyEncoding, parseCaptureBody } from "../../../src/adapters/posthog/parse.ts";
import type { IngestRoute } from "../../../src/adapters/types.ts";
import { requestInfo, utf8Body } from "./helpers.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = ["6.3.segment-posthog#dropped-fields"] as const;

const KEY = "phc_secret_project_key_1234567890";

function routeFor(path: string): IngestRoute<PostHogPayload> {
  const route = posthogAdapter.ingestRoutes.find((r) => r.method === "POST" && r.path === path);
  if (!route) throw new Error(`no route ${path}`);
  return route;
}

describe("posthogAdapter routes", () => {
  it("is the posthog protocol", () => {
    expect(posthogAdapter.protocol).toBe("posthog");
  });
  it("registers legacy v0 routes and Capture v1 routes, each with and without trailing slash", () => {
    expect(posthogAdapter.ingestRoutes.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /batch/",
      "POST /batch",
      "POST /i/v0/ai/batch/",
      "POST /i/v0/ai/batch",
      "POST /capture/",
      "POST /capture",
      "POST /e/",
      "POST /e",
      "POST /i/v0/e/",
      "POST /i/v0/e",
      "POST /i/v1/analytics/events",
      "POST /i/v1/analytics/events/",
      "POST /i/v1/ai/events",
      "POST /i/v1/ai/events/",
    ]);
  });
  it("answers success with 200 {status: 1} on legacy routes and 200 {results: {}} on Capture v1 routes", () => {
    for (const route of posthogAdapter.ingestRoutes) {
      if (route.path.startsWith("/i/v1/")) {
        expect(route.success(), route.path).toEqual({ status: 200, body: { results: {} } });
      } else {
        expect(route.success(), route.path).toEqual({ status: 200, body: { status: 1 } });
      }
    }
  });
});

describe("bodyEncoding", () => {
  it.each([
    [{ "content-encoding": "gzip" }, "", "gzip"],
    [{ "content-encoding": "GZIP" }, "", "gzip"],
    [{}, "compression=gzip-js", "gzip"],
    [{}, "compression=gzip", "gzip"],
    // Nothing named: the shell looks at the body (posthog-js sends headerless gzip).
    [{}, "", "detect"],
    [{ "content-type": "text/plain" }, "", "detect"],
    [{ "content-encoding": "" }, "compression=", "detect"],
    [{ "content-encoding": "identity" }, "", "identity"],
    [{}, "compression=base64", "identity"],
  ])("headers %j query %j → %s", (headers, query, expected) => {
    expect(bodyEncoding(requestInfo({ headers, query }))).toBe(expected);
  });
});

describe("parse /batch/", () => {
  const route = routeFor("/batch/");

  it("extracts api_key and keeps it out of the payload", () => {
    const body = { api_key: KEY, batch: [{ event: "e" }], sent_at: "2026-11-29T00:00:00Z" };
    const parsed = route.parse(requestInfo(), utf8Body(body));
    expect(parsed).toEqual({
      ok: true,
      writeKey: KEY,
      payload: { events: [{ event: "e" }], sentAt: "2026-11-29T00:00:00Z" },
    });
    if (parsed.ok) expect(JSON.stringify(parsed.payload)).not.toContain(KEY);
  });

  it("6.3.segment-posthog#dropped-fields removes properties.token / api_key / $token equal to the key, keeps other values", () => {
    const body = {
      api_key: KEY,
      batch: [
        {
          event: "e",
          properties: { token: KEY, $token: KEY, api_key: KEY, other: `${KEY}x`, token2: 1 },
        },
      ],
    };
    const parsed = route.parse(requestInfo(), utf8Body(body));
    expect(parsed.ok && parsed.payload).toEqual({
      events: [{ event: "e", properties: { other: `${KEY}x`, token2: 1 } }],
      sentAt: undefined,
    });
  });

  it("keeps a properties.token that is not the key", () => {
    const body = { api_key: KEY, batch: [{ event: "e", properties: { token: "abc" } }] };
    const parsed = route.parse(requestInfo(), utf8Body(body));
    expect(parsed.ok && parsed.payload).toEqual({
      events: [{ event: "e", properties: { token: "abc" } }],
      sentAt: undefined,
    });
  });

  it("decodes invalid UTF-8 with replacement characters instead of failing", () => {
    const prefix = new TextEncoder().encode(`{"api_key":"${KEY}","batch":[{"event":"a`);
    const suffix = new TextEncoder().encode(`"}]}`);
    const body = new Uint8Array([...prefix, 0xff, ...suffix]);
    const parsed = route.parse(requestInfo(), body);
    expect(parsed.ok && parsed.payload.events).toEqual([{ event: "a�" }]);
  });

  it.each([
    ["not JSON", new TextEncoder().encode("{nope"), "malformed_body"],
    ["JSON array", utf8Body([{ api_key: KEY }]), "malformed_body"],
    ["no batch", utf8Body({ api_key: KEY, event: "e" }), "malformed_body"],
    ["batch not an array", utf8Body({ api_key: KEY, batch: {} }), "malformed_body"],
    ["no api_key", utf8Body({ batch: [] }), "missing_write_key"],
    ["empty api_key", utf8Body({ api_key: " ", batch: [] }), "missing_write_key"],
    ["numeric api_key", utf8Body({ api_key: 123, batch: [] }), "missing_write_key"],
  ])("%s → %s", (_name, body, kind) => {
    const parsed = route.parse(requestInfo(), body);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.kind).toBe(kind);
      expect(parsed.error.detail).not.toContain(KEY);
    }
  });

  it("an empty batch parses to no events", () => {
    const parsed = route.parse(requestInfo(), utf8Body({ api_key: KEY, batch: [] }));
    expect(parsed.ok && parsed.payload.events).toEqual([]);
  });

  it("flags historical_migration: true and ignores false or omitted", () => {
    const flagged = route.parse(
      requestInfo(),
      utf8Body({ api_key: KEY, historical_migration: true, batch: [{ event: "e" }] }),
    );
    expect(flagged).toEqual({
      ok: true,
      writeKey: KEY,
      payload: { events: [{ event: "e" }], sentAt: undefined, historicalMigration: true },
    });

    const explicitFalse = route.parse(
      requestInfo(),
      utf8Body({ api_key: KEY, historical_migration: false, batch: [{ event: "e" }] }),
    );
    expect(explicitFalse).toEqual({
      ok: true,
      writeKey: KEY,
      payload: { events: [{ event: "e" }], sentAt: undefined },
    });

    for (const nonBoolean of ["true", 1, null, "false", 0]) {
      const parsed = route.parse(
        requestInfo(),
        utf8Body({ api_key: KEY, historical_migration: nonBoolean, batch: [{ event: "e" }] }),
      );
      expect(parsed, `historical_migration=${JSON.stringify(nonBoolean)}`).toEqual({
        ok: true,
        writeKey: KEY,
        payload: { events: [{ event: "e" }], sentAt: undefined },
      });
    }

    const nestedMember = route.parse(
      requestInfo(),
      utf8Body({
        api_key: KEY,
        batch: [
          {
            event: "e",
            historical_migration: true,
            properties: { historical_migration: true },
          },
        ],
      }),
    );
    expect(nestedMember.ok && nestedMember.payload.historicalMigration).toBeUndefined();
  });

  it.each([
    [{ "content-encoding": "br" }, ""],
    [{ "content-encoding": "deflate" }, ""],
    [{}, "compression=lz64"],
    [{ "content-encoding": "br" }, "compression=base64"],
  ])("unsupported encoding headers %j query %j", (headers, query) => {
    const parsed = route.parse(
      requestInfo({ headers, query }),
      utf8Body({ api_key: KEY, batch: [] }),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.kind).toBe("unsupported");
  });

  it("a gzip request (already decompressed by the shell) parses normally", () => {
    const parsed = route.parse(
      requestInfo({ headers: { "content-encoding": "gzip" }, query: "compression=gzip-js" }),
      utf8Body({ api_key: KEY, batch: [] }),
    );
    expect(parsed.ok).toBe(true);
  });
});

describe("form and base64 bodies", () => {
  const body = { api_key: KEY, batch: [{ event: "e", note: "한>>>???" }] };
  const base64 = (value: unknown) =>
    btoa(Array.from(utf8Body(value), (b) => String.fromCharCode(b)).join(""));
  const text = (value: string) => new TextEncoder().encode(value);
  const form = (data: string) => text(new URLSearchParams({ v: "1", data, ip: "0" }).toString());

  it.each<[string, string, Uint8Array]>([
    ["form base64", "compression=base64", form(base64(body))],
    ["form base64 without the query", "", form(base64(body))],
    ["form JSON", "", form(JSON.stringify(body))],
    ["form base64 with unescaped + and =", "compression=base64", text(`data=${base64(body)}`)],
    ["raw base64", "compression=BASE64", text(`${base64(body)}\n`)],
    ["plain JSON despite the query", "compression=base64", utf8Body(body)],
  ])("%s, on every legacy route", (_name, query, bytes) => {
    expect(base64(body)).toContain("+");
    for (const path of ["/batch/", "/i/v0/ai/batch/", "/capture/", "/e/", "/i/v0/e/"]) {
      const parsed = routeFor(path).parse(requestInfo({ path, query }), bytes);
      expect(parsed, path).toEqual({
        ok: true,
        writeKey: KEY,
        payload: { events: body.batch, sentAt: undefined },
      });
    }
  });

  it.each<[string, string, Uint8Array]>([
    ["base64 without the query or a form", "", text(base64(body))],
    ["not base64", "compression=base64", text("***")],
    ["form data not base64", "", form("***")],
    ["empty form data", "", form("")],
    ["no data field", "", text("other=1&metadata=2")],
    ["empty body", "compression=base64", text("")],
    ["base64 of something else", "compression=base64", text(btoa("hello"))],
    ["base64 of a JSON scalar", "compression=base64", text(btoa("1"))],
  ])("%s → malformed_body", (_name, query, bytes) => {
    const parsed = routeFor("/e/").parse(requestInfo({ path: "/e/", query }), bytes);
    expect(parsed.ok || parsed.error.kind).toBe("malformed_body");
  });
});

describe("write key fallbacks on capture routes", () => {
  const event = (token: unknown = KEY) => ({ event: "e", properties: { token, a: 1 } });
  const clean = { event: "e", properties: { a: 1 } };
  const capture = ["/capture/", "/capture", "/e/", "/e", "/i/v0/e/", "/i/v0/e"];

  it.each<[string, unknown, unknown[]]>([
    ["top-level token, one event", { token: KEY, event: "e" }, [{ event: "e" }]],
    ["top-level token, batch", { token: KEY, batch: [event()] }, [clean]],
    ["properties.token, one event", event(), [clean]],
    [
      "first event's properties.token, batch",
      { batch: [event(), { event: "f" }] },
      [clean, { event: "f" }],
    ],
    ["first event's properties.token, array", [event(), event(), 7], [clean, clean, 7]],
    ["blank top-level token falls through", { token: " ", batch: [event()] }, [clean]],
  ])("%s", (_name, body, events) => {
    for (const path of capture) {
      const parsed = routeFor(path).parse(requestInfo({ path }), utf8Body(body));
      expect(parsed, path).toEqual({
        ok: true,
        writeKey: KEY,
        payload: { events, sentAt: undefined },
      });
    }
  });

  it("api_key wins over token", () => {
    const body = { api_key: KEY, token: "other", batch: [event("third")] };
    const parsed = routeFor("/e/").parse(requestInfo({ path: "/e/" }), utf8Body(body));
    expect(parsed).toMatchObject({
      ok: true,
      writeKey: KEY,
      payload: { events: [event("third")] },
    });
  });

  it.each<[string, unknown]>([
    ["no key", { event: "e", properties: {} }],
    ["an unusable api_key is not replaced by a token", { api_key: "", token: KEY, event: "e" }],
    ["non-string token", event(5)],
    ["empty array", []],
    ["array whose first item is not an event", [null, event()]],
    ["array whose first event has no token", [{ event: "e" }, event()]],
  ])("%s → missing_write_key", (_name, body) => {
    const parsed = routeFor("/e/").parse(requestInfo({ path: "/e/" }), utf8Body(body));
    expect(parsed.ok || parsed.error.kind).toBe("missing_write_key");
    if (!parsed.ok) expect(parsed.error.detail).not.toContain(KEY);
  });

  it("batch routes still need api_key", () => {
    for (const body of [{ token: KEY, batch: [] }, { batch: [event()] }]) {
      const parsed = routeFor("/batch/").parse(requestInfo(), utf8Body(body));
      expect(parsed.ok || parsed.error.kind).toBe("missing_write_key");
    }
  });

  it("historical_migration is still flagged with a token", () => {
    const body = { token: KEY, historical_migration: true, batch: [event()] };
    const parsed = routeFor("/e/").parse(requestInfo({ path: "/e/" }), utf8Body(body));
    expect(parsed.ok && parsed.payload.historicalMigration).toBe(true);
  });
});

describe("parse /capture/", () => {
  const route = routeFor("/capture/");

  it("accepts a single event with api_key and sent_at at its top level", () => {
    const body = {
      api_key: KEY,
      event: "e",
      distinct_id: "d",
      properties: {},
      sent_at: "2026-11-29T00:00:00Z",
    };
    const parsed = route.parse(requestInfo({ path: "/capture/" }), utf8Body(body));
    expect(parsed).toEqual({
      ok: true,
      writeKey: KEY,
      payload: {
        events: [{ event: "e", distinct_id: "d", properties: {} }],
        sentAt: "2026-11-29T00:00:00Z",
      },
    });
  });

  it("accepts a batch body too", () => {
    const parsed = route.parse(
      requestInfo({ path: "/capture/" }),
      utf8Body({ api_key: KEY, batch: [{ event: "e" }] }),
    );
    expect(parsed.ok && parsed.payload.events).toEqual([{ event: "e" }]);
  });

  it("flags historical_migration: true on single-event capture without leaking it into the event", () => {
    const parsed = route.parse(
      requestInfo({ path: "/capture/" }),
      utf8Body({
        api_key: KEY,
        historical_migration: true,
        event: "e",
        distinct_id: "d",
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      writeKey: KEY,
      payload: {
        events: [{ event: "e", distinct_id: "d" }],
        sentAt: undefined,
        historicalMigration: true,
      },
    });
  });

  it("rejects a body with neither batch nor event", () => {
    const parsed = route.parse(requestInfo({ path: "/capture/" }), utf8Body({ api_key: KEY }));
    expect(parsed.ok || parsed.error.kind).toBe("malformed_body");
  });

  it("normalizes a single captured event end to end", async () => {
    const parsed = parseCaptureBody(
      "capture",
      requestInfo({ path: "/capture/" }),
      utf8Body({ api_key: KEY, event: "signup", distinct_id: "d", properties: { token: KEY } }),
    );
    if (!parsed.ok) throw new Error("parse failed");
    const result = await route.normalize(parsed.payload, {
      projectId: "p",
      receivedAt: new Date("2026-11-29T00:00:00Z"),
      geo: null,
    });
    expect(result.events.map((r) => [r.event_name, r.distinct_id, r.properties])).toEqual([
      ["signup", "d", {}],
    ]);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});
