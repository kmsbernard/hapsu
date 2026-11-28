// One case per cell of the Segment column of the brief's 6.3 mapping table, plus the Segment
// items of 6.2 "common adapter rules" and the identity_edges send conditions.
import { NORMALIZATION_VERSION } from "@hapsu/core";
import type { EventsRow } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import {
  context,
  expectColumns,
  normalize,
  one,
  PYTHON_LIBRARY,
  RN_LIBRARY,
  SEOUL,
} from "./helpers.ts";

/** Expected columns; `undefined` means absent (NULL). */
type Columns = { [K in keyof EventsRow]?: EventsRow[K] | undefined };

const T = "2026-11-29T00:00:00.000Z";
const anon = { anonymousId: "a1" };
const track = (extra: Record<string, unknown> = {}) => ({
  type: "track",
  event: "Clicked",
  messageId: "m1",
  timestamp: T,
  ...anon,
  ...extra,
});

describe("event_id", () => {
  it("messageId → event_id", async () => {
    expect((await one(track({ messageId: "msg-123" }))).row.event_id).toBe("msg-123");
  });
  it("no messageId but an original time → deterministic h1:", async () => {
    const a = (await one(track({ messageId: undefined }))).row.event_id;
    const b = (await one(track({ messageId: undefined }))).row.event_id;
    expect(a).toMatch(/^h1:[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });
  it("no messageId and no original time → random r1:", async () => {
    const { row } = await one(track({ messageId: undefined, timestamp: undefined }));
    expect(row.event_id).toMatch(/^r1:/);
  });
  it("messageId over 128 characters → c1: hash", async () => {
    expect((await one(track({ messageId: "x".repeat(129) }))).row.event_id).toMatch(/^c1:/);
  });
  it("screens differing only by name get different h1: IDs", async () => {
    const screen = (name: string) => ({ type: "screen", name, timestamp: T, ...anon });
    const a = (await one(screen("Home"))).row.event_id;
    const b = (await one(screen("Cart"))).row.event_id;
    expect(a).toMatch(/^h1:/);
    expect(a).not.toBe(b);
  });
});

describe("event_kind / event_name", () => {
  const cases: [Record<string, unknown>, EventsRow["event_kind"], string][] = [
    [{ type: "track", event: "Order Completed" }, "track", "Order Completed"],
    [{ type: "screen", name: "Home" }, "screen", "$screen"],
    [{ type: "page", name: "Pricing" }, "page", "$pageview"],
    [{ type: "identify", traits: {} }, "identify", "$identify"],
    [{ type: "group", groupId: "g1" }, "group", "$groupidentify"],
    [{ type: "alias", previousId: "a0", userId: "u1" }, "alias", "$create_alias"],
    [{ type: "Track", event: "Mixed Case" }, "track", "Mixed Case"],
  ];
  it.each(cases)("%j → %s / %s", async (message, kind, name) => {
    const { row } = await one({ ...anon, ...message });
    expect(row.event_kind).toBe(kind);
    expect(row.event_name).toBe(name);
  });
});

describe("view_name", () => {
  const cases: [string, Record<string, unknown>, string | undefined][] = [
    ["screen name", { type: "screen", name: "Home" }, "Home"],
    ["page name", { type: "page", name: "Pricing" }, "Pricing"],
    ["unnamed page → NULL", { type: "page", name: null }, undefined],
    ["track → NULL", { type: "track", event: "E", name: "Ignored" }, undefined],
  ];
  it.each(cases)("%s", async (_, message, expected) => {
    expect((await one({ ...anon, ...message })).row.view_name).toBe(expected);
  });
});

describe("distinct_id / distinct_id_kind / user_id / anonymous_id", () => {
  const cases: [string, Record<string, unknown>, Columns][] = [
    [
      "userId and anonymousId → user",
      { userId: "u1", anonymousId: "a1" },
      { distinct_id: "u1", distinct_id_kind: "user", user_id: "u1", anonymous_id: "a1" },
    ],
    [
      "userId only → user",
      { userId: "u1", anonymousId: null },
      { distinct_id: "u1", distinct_id_kind: "user", user_id: "u1", anonymous_id: undefined },
    ],
    [
      "anonymousId only → anonymous",
      { userId: null, anonymousId: "a1" },
      { distinct_id: "a1", distinct_id_kind: "anonymous", user_id: undefined, anonymous_id: "a1" },
    ],
    [
      "numeric userId → lossless string",
      { userId: 42, anonymousId: undefined },
      { distinct_id: "42", user_id: "42" },
    ],
    [
      "case and leading zeros kept",
      { userId: "007-AbC", anonymousId: undefined },
      { distinct_id: "007-AbC", user_id: "007-AbC" },
    ],
    [
      "empty userId → falls back to anonymousId",
      { userId: "", anonymousId: "a1" },
      { distinct_id: "a1", distinct_id_kind: "anonymous", user_id: undefined },
    ],
  ];
  it.each(cases)("%s", async (_, ids, expected) => {
    const { row } = await one({ type: "track", event: "E", ...ids });
    expectColumns(row, expected);
  });
});

describe("original_at / sent_at", () => {
  const base = { type: "track", event: "E", ...anon };
  // RECEIVED is 2026-11-29T00:00:10Z.
  const cases: [string, Record<string, unknown>, unknown, Partial<EventsRow>][] = [
    [
      "originalTimestamp wins over timestamp",
      { originalTimestamp: "2026-11-29T00:00:01Z", timestamp: "2026-11-29T00:00:05Z" },
      undefined,
      {
        original_at: "2026-11-29T00:00:01.000000Z",
        occurred_at: "2026-11-29T00:00:01.000000Z",
        time_basis: "client",
      },
    ],
    [
      "timestamp when no originalTimestamp",
      { timestamp: "2026-11-29T00:00:05Z" },
      undefined,
      { original_at: "2026-11-29T00:00:05.000000Z", time_basis: "client" },
    ],
    [
      "batch sentAt corrects the clock",
      { timestamp: "2026-11-29T00:00:05Z" },
      "2026-11-29T00:00:08Z",
      {
        sent_at: "2026-11-29T00:00:08.000000Z",
        occurred_at: "2026-11-29T00:00:07.000000Z",
        time_basis: "corrected",
      },
    ],
    [
      "event sentAt wins over batch sentAt",
      { timestamp: "2026-11-29T00:00:05Z", sentAt: "2026-11-29T00:00:06Z" },
      "2026-11-29T00:00:08Z",
      {
        sent_at: "2026-11-29T00:00:06.000000Z",
        occurred_at: "2026-11-29T00:00:09.000000Z",
        time_basis: "corrected",
      },
    ],
    [
      "no time at all → received",
      {},
      undefined,
      { occurred_at: "2026-11-29T00:00:10.000000Z", time_basis: "received" },
    ],
    [
      "unparseable timestamp → invalid, original_at NULL",
      { timestamp: "yesterday" },
      undefined,
      { occurred_at: "2026-11-29T00:00:10.000000Z", time_basis: "invalid" },
    ],
  ];
  it.each(cases)("%s", async (_, times, batchSentAt, expected) => {
    const { row } = await one({ ...base, ...times }, { batchSentAt });
    expect(row).toMatchObject({ received_at: "2026-11-29T00:00:10.000000Z", ...expected });
  });
});

describe("session_id", () => {
  it("is NULL by default even when the payload has session-like fields", async () => {
    const { row } = await one(
      track({ properties: { session_id: "s1" }, context: { sessionId: "s2" } }),
    );
    expect(row).not.toHaveProperty("session_id");
  });
});

describe("platform / os_name / os_version / app_version", () => {
  const os = (name: string) => ({ os: { name, version: "18.1" }, app: { version: "1.4.0" } });
  const cases: [string, Record<string, unknown>, Columns][] = [
    [
      "Python server → server, device columns NULL even with context.os",
      { library: PYTHON_LIBRARY, ...os("Linux") },
      { platform: "server", os_name: undefined, os_version: undefined, app_version: undefined },
    ],
    [
      "RN on iOS",
      { library: RN_LIBRARY, ...os("iOS") },
      { platform: "ios", os_name: "ios", os_version: "18.1", app_version: "1.4.0" },
    ],
    [
      "RN on iPadOS → ios platform, os_name kept",
      { library: RN_LIBRARY, ...os("iPadOS") },
      { platform: "ios", os_name: "ipados" },
    ],
    [
      "RN on Android",
      { library: RN_LIBRARY, ...os("Android") },
      { platform: "android", os_name: "android" },
    ],
    [
      "RN with empty native strings → unknown, NULL columns",
      { library: RN_LIBRARY, os: { name: "", version: "" }, app: { version: "" } },
      { platform: "unknown", os_name: undefined, os_version: undefined, app_version: undefined },
    ],
    [
      "analytics.js → web",
      { library: { name: "analytics.js", version: "2.0" } },
      { platform: "web" },
    ],
    [
      "no library (direct HTTP) → from context.os",
      { ...os("Android") },
      { platform: "android", os_name: "android", os_version: "18.1" },
    ],
    ["no library, no os → unknown", {}, { platform: "unknown" }],
  ];
  it.each(cases)("%s", async (_, ctx, expected) => {
    const { row } = await one(track({ context: ctx }));
    expectColumns(row, expected);
  });
});

describe("country_code and context.geo (client SDK requests only)", () => {
  const cases: [
    string,
    Record<string, unknown>,
    typeof SEOUL | null,
    string | undefined,
    unknown,
  ][] = [
    ["client + cf geo", { library: RN_LIBRARY }, SEOUL, "KR", { region: "Seoul", city: "Seoul" }],
    [
      "lowercase country is uppercased",
      { library: RN_LIBRARY },
      { country: "us", region: null, city: "Austin" },
      "US",
      { city: "Austin" },
    ],
    [
      "T1 → NULL",
      { library: RN_LIBRARY },
      { country: "T1", region: null, city: null },
      undefined,
      undefined,
    ],
    [
      "XX → NULL",
      { library: RN_LIBRARY },
      { country: "XX", region: null, city: null },
      undefined,
      undefined,
    ],
    ["client without cf geo", { library: RN_LIBRARY }, null, undefined, undefined],
    ["Python server → no geo", { library: PYTHON_LIBRARY }, SEOUL, undefined, undefined],
    ["no library → no geo", {}, SEOUL, undefined, undefined],
  ];
  it.each(cases)("%s", async (_, ctx, geo, country, contextGeo) => {
    const { row } = await one(track({ context: ctx }), { geo });
    expect(row.country_code).toBe(country);
    expect(row.context.geo).toEqual(contextGeo);
  });

  it("server events keep a context.geo the sender supplied, untouched", async () => {
    const { row } = await one(track({ context: { library: PYTHON_LIBRARY, geo: { city: "X" } } }), {
      geo: SEOUL,
    });
    expect(row.context.geo).toEqual({ city: "X" });
    expect(row).not.toHaveProperty("country_code");
  });

  it("cf geo is merged over a client-supplied context.geo", async () => {
    const { row } = await one(
      track({ context: { library: RN_LIBRARY, geo: { city: "Busan", postal: "1" } } }),
      { geo: SEOUL },
    );
    expect(row.context.geo).toEqual({ city: "Seoul", region: "Seoul", postal: "1" });
  });
});

describe("properties / traits", () => {
  it("properties pass through", async () => {
    expect((await one(track({ properties: { a: 1 } }))).row.properties).toEqual({ a: 1 });
  });
  it("missing properties → {}", async () => {
    expect((await one(track({ properties: undefined }))).row.properties).toEqual({});
  });
  it("array properties → wrapped as {value}", async () => {
    expect((await one(track({ properties: [1, 2] }))).row.properties).toEqual({ value: [1, 2] });
  });
  it("identify traits → traits", async () => {
    const { row } = await one({ type: "identify", userId: "u1", traits: { plan: "pro" } });
    expect(row.traits).toEqual({ plan: "pro" });
  });
  it("group traits → traits", async () => {
    const { row } = await one({ type: "group", userId: "u1", groupId: "g", traits: { n: 1 } });
    expect(row.traits).toEqual({ n: 1 });
  });
  it("identify without traits → NULL traits", async () => {
    expect((await one({ type: "identify", userId: "u1" })).row).not.toHaveProperty("traits");
  });
  it("top-level traits on a track are not stored", async () => {
    expect((await one(track({ traits: { x: 1 } }))).row).not.toHaveProperty("traits");
  });
  it("invalid characters in strings are replaced", async () => {
    const { row } = await one(track({ event: "a\u0000b", properties: { k: "\uD800" } }));
    expect(row.event_name).toBe("a�b");
    expect(row.properties).toEqual({ k: "�" });
  });
});

describe("context", () => {
  it("repeated context.traits is dropped (every event kind)", async () => {
    for (const message of [
      track({ context: { traits: { email: "e" }, locale: "ko-KR" } }),
      { type: "identify", userId: "u1", traits: { t: 1 }, context: { traits: { t: 1 } } },
    ]) {
      const { row } = await one(message);
      expect(row.context).not.toHaveProperty("traits");
    }
  });
  it("groupId, previousId and category move into context as given IDs / text", async () => {
    const { row } = await one({
      type: "page",
      userId: "u1",
      name: "P",
      category: "Docs",
      groupId: 9,
      previousId: "p0",
    });
    expect(row.context).toEqual({ category: "Docs", groupId: "9", previousId: "p0" });
    expect(row).not.toHaveProperty("groupId");
  });
  it("null category / groupId / previousId are not added", async () => {
    const { row } = await one(track({ category: null, groupId: null, previousId: null }));
    expect(row.context).toEqual({});
  });
  it("batch-level context is merged under the event's own", async () => {
    const { row } = await one(track({ context: { locale: "en-US" } }), {
      batchContext: { locale: "ko-KR", device: { type: "server" } },
    });
    expect(row.context).toEqual({ locale: "en-US", device: { type: "server" } });
  });
  it("missing context → {}", async () => {
    expect((await one(track())).row.context).toEqual({});
  });
  it("scalar context → wrapped as {value}", async () => {
    expect((await one(track({ context: "x" }))).row.context).toEqual({ value: "x" });
  });
});

describe("discarded fields", () => {
  it("_metadata, per-event integrations and body writeKey never reach the row", async () => {
    const { row } = await one(
      track({
        _metadata: { bundled: ["X"] },
        integrations: { All: false },
        writeKey: "SECRET_KEY",
        context: { library: RN_LIBRARY },
      }),
    );
    const json = JSON.stringify(row);
    expect(json).not.toContain("_metadata");
    expect(json).not.toContain("integrations");
    expect(json).not.toContain("SECRET_KEY");
  });
});

describe("sdk_name / sdk_version / source_protocol / normalization_version / project_id", () => {
  it("from context.library", async () => {
    const { row } = await one(track({ context: { library: PYTHON_LIBRARY } }));
    expect(row).toMatchObject({
      sdk_name: "analytics-python",
      sdk_version: "2.4.0",
      source_protocol: "segment",
      normalization_version: NORMALIZATION_VERSION,
      project_id: context().projectId,
    });
  });
  it("direct HTTP call without library → NULL", async () => {
    const { row } = await one(track());
    expect(row).not.toHaveProperty("sdk_name");
    expect(row).not.toHaveProperty("sdk_version");
  });
});

describe("identity_edges", () => {
  const ids = { userId: "u1", anonymousId: "a1" };
  const cases: [string, Record<string, unknown>, string | null][] = [
    [
      "① identify, client SDK",
      { type: "identify", ...ids, context: { library: RN_LIBRARY } },
      "identify",
    ],
    [
      "① identify, server SDK",
      { type: "identify", ...ids, context: { library: PYTHON_LIBRARY } },
      "identify",
    ],
    [
      "② server SDK track with both IDs → observed",
      { ...track(ids), context: { library: PYTHON_LIBRARY } },
      "observed",
    ],
    ["② not for a client SDK track", { ...track(ids), context: { library: RN_LIBRARY } }, null],
    ["② not for an unknown sender", track(ids), null],
    [
      "② not without anonymousId",
      { ...track({ userId: "u1", anonymousId: null }), context: { library: PYTHON_LIBRARY } },
      null,
    ],
    ["④ alias → alias edge", { type: "alias", userId: "u2", previousId: "u1" }, "alias"],
    [
      "identify with placeholder anonymousId → none",
      { type: "identify", userId: "u1", anonymousId: "undefined" },
      null,
    ],
    [
      "identify with userId = anonymousId → none",
      { type: "identify", userId: "x", anonymousId: "x" },
      null,
    ],
  ];
  it.each(cases)("%s", async (_, message, edgeType) => {
    const { row, edges } = await one(message);
    if (edgeType === null) {
      expect(edges).toEqual([]);
      return;
    }
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ edge_type: edgeType, event_id: row.event_id });
  });

  it("alias edge goes previousId → userId", async () => {
    const { edges } = await one({ type: "alias", userId: "u2", previousId: "u1" });
    expect(edges[0]).toMatchObject({ from_id: "u1", to_id: "u2" });
  });

  it("rows and edges keep request order across a batch", async () => {
    const result = await normalize([
      { type: "identify", userId: "u1", anonymousId: "a1" },
      track(),
      { type: "identify", userId: "u2", anonymousId: "a2" },
    ]);
    expect(result.events.map((r) => r.event_kind)).toEqual(["identify", "track", "identify"]);
    expect(result.identityEdges.map((e) => e.to_id)).toEqual(["u1", "u2"]);
  });
});
