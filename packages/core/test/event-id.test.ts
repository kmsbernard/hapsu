import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  deterministicIdInput,
  type EventIdInput,
  resolveEventId,
} from "../src/index.ts";

describe("canonicalJson", () => {
  it("sorts keys at every depth and drops whitespace", () => {
    const a = JSON.parse('{ "b": 1, "a": { "z": [3, {"y": 2, "x": 1}], "c": null } }');
    expect(canonicalJson(a)).toBe('{"a":{"c":null,"z":[3,{"x":1,"y":2}]},"b":1}');
  });
  it("ignores key order and insignificant formatting in the source text", () => {
    const a = JSON.parse('{"n": 1.0, "e": 1e2, "s": "\\u0041", "neg": -0}');
    const b = JSON.parse('{"neg":0,"s":"A","e":100,"n":1}');
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"e":100,"n":1,"neg":0,"s":"A"}');
  });
  it("keeps array order significant", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
  it("uses shortest round-trip numbers", () => {
    expect(canonicalJson([0.1, 1e21, 1e-7, 123456789.125])).toBe("[0.1,1e+21,1e-7,123456789.125]");
  });
  it("sorts keys by UTF-16 code unit", () => {
    expect(canonicalJson({ 화면: 1, b: 2, B: 3, a: 4 })).toBe('{"B":3,"a":4,"b":2,"화면":1}');
  });
  it("drops undefined members like JSON.stringify", () => {
    expect(canonicalJson({ a: undefined, b: [undefined] })).toBe('{"b":[null]}');
  });
  it("escapes strings like JSON.stringify", () => {
    expect(canonicalJson('a"b\\\n\ud800')).toBe('"a\\"b\\\\\\n\\ud800"');
  });
  it.each([[10n], [() => 1], [Symbol("x")], [new Date(0)], [new Map()]])(
    "throws on non-JSON value %#",
    (value) => {
      expect(() => canonicalJson(value)).toThrow(TypeError);
    },
  );
});

const base: EventIdInput = {
  clientId: undefined,
  projectId: "p1",
  sourceProtocol: "segment",
  distinctId: "u1",
  eventKind: "track",
  rawEventName: "Order Completed",
  hashTimestamp: "2026-11-28T10:00:00.000Z",
  properties: { revenue: 19.5, currency: "KRW", items: [{ sku: "a", qty: 1 }] },
  traits: null,
};

// Fixed vectors. The expected hashes were computed outside this code (`shasum -a 256` over the
// canonical string). If one of these changes, deduplication of retried events breaks across the
// release: do not update the constants, fix the code.
const vectors: { name: string; input: EventIdInput; canonical: string; hash: string }[] = [
  {
    name: "segment track",
    input: base,
    canonical:
      '{"distinct_id":"u1","event_kind":"track","event_name":"Order Completed","original_at":"2026-11-28T10:00:00.000Z","project_id":"p1","properties":{"currency":"KRW","items":[{"qty":1,"sku":"a"}],"revenue":19.5},"source_protocol":"segment","traits":null}',
    hash: "cd48d0649af959eef4f70ccba4ec05cadc1295c4866f863fc203c9d3e7b5cfdf",
  },
  {
    name: "posthog identify with traits",
    input: {
      ...base,
      projectId: "proj_x",
      sourceProtocol: "posthog",
      distinctId: "user-42",
      eventKind: "identify",
      rawEventName: "$identify",
      hashTimestamp: "2026-11-28T10:00:00+09:00",
      properties: {},
      traits: { plan: "pro", email: "a@example.com" },
    },
    canonical:
      '{"distinct_id":"user-42","event_kind":"identify","event_name":"$identify","original_at":"2026-11-28T10:00:00+09:00","project_id":"proj_x","properties":{},"source_protocol":"posthog","traits":{"email":"a@example.com","plan":"pro"}}',
    hash: "4018782ef64dbf48d01966d83e2356d6390cc62e58e87fa3ef8115769fa9be20",
  },
  {
    name: "segment screen, no event name, non-ASCII",
    input: {
      ...base,
      distinctId: "익명-1",
      eventKind: "screen",
      rawEventName: null,
      hashTimestamp: "2026-11-28 10:00:00",
      properties: { 화면: "홈", b: true, a: null },
    },
    canonical:
      '{"distinct_id":"익명-1","event_kind":"screen","event_name":null,"original_at":"2026-11-28 10:00:00","project_id":"p1","properties":{"a":null,"b":true,"화면":"홈"},"source_protocol":"segment","traits":null}',
    hash: "080e3be3b3e566e499176fdf7cbcd75f80fe50e3852b14d504d4481c294765d7",
  },
];

describe("h1: what the event is about", () => {
  const base = vectors[0]?.input as Parameters<typeof deterministicIdInput>[0];

  it("is hashed under its own key, apart from properties", () => {
    const input = deterministicIdInput({ ...base, about: { "page.url": "https://a.example/x" } });
    expect(JSON.parse(input).about).toEqual({ "page.url": "https://a.example/x" });
    expect(JSON.parse(input).properties).toEqual(JSON.parse(deterministicIdInput(base)).properties);
  });

  it("absent, null and empty are the same: an event with none hashes as it always did", () => {
    const plain = deterministicIdInput(base);
    expect(deterministicIdInput({ ...base, about: null })).toBe(plain);
    expect(deterministicIdInput({ ...base, about: {} })).toBe(plain);
    expect(plain).not.toContain('"about"');
  });

  it("a property of the same name is not the same thing", () => {
    const about = deterministicIdInput({ ...base, about: { k: 1 } });
    const property = deterministicIdInput({
      ...base,
      properties: { ...base.properties, about: { k: 1 } },
    });
    expect(about).not.toBe(property);
    expect(deterministicIdInput({ ...base, about: { k: 2 } })).not.toBe(about);
  });
});

describe("h1: deterministic event ID", () => {
  it.each(vectors)("$name: canonical input", ({ input, canonical }) => {
    expect(deterministicIdInput(input)).toBe(canonical);
  });
  it.each(vectors)("$name: fixed hash", async ({ input, hash }) => {
    expect(await resolveEventId(input)).toEqual({ eventId: `h1:${hash}`, source: "deterministic" });
  });

  it("does not depend on property key order or source formatting", async () => {
    const reordered = {
      ...base,
      properties: JSON.parse(
        '{ "items": [ {"sku":"a", "qty": 1.0} ], "revenue": 19.50, "currency": "KRW" }',
      ),
    };
    expect(await resolveEventId(reordered)).toEqual(await resolveEventId(base));
  });

  const changes: [string, Partial<EventIdInput>][] = [
    ["project_id", { projectId: "p2" }],
    ["source_protocol", { sourceProtocol: "posthog" }],
    ["distinct_id", { distinctId: "u2" }],
    ["event_kind", { eventKind: "screen" }],
    ["raw event name", { rawEventName: "Order Refunded" }],
    ["raw event name null", { rawEventName: null }],
    [
      "original_at raw string (same instant, different text)",
      { hashTimestamp: "2026-11-28T10:00:00Z" },
    ],
    ["properties value", { properties: { ...base.properties, revenue: 20 } }],
    [
      "properties array order",
      { properties: { ...base.properties, items: [{ qty: 1 }, { sku: "a" }] } },
    ],
    ["traits {} vs null", { traits: {} }],
    ["traits value", { traits: { plan: "pro" } }],
  ];
  it.each(changes)("changes when %s changes", async (_name, change) => {
    const a = await resolveEventId(base);
    const b = await resolveEventId({ ...base, ...change });
    expect(b.source).toBe("deterministic");
    expect(b.eventId).not.toBe(a.eventId);
  });

  it("moves properties and traits as separate members (no merge collisions)", async () => {
    const a = await resolveEventId({ ...base, properties: { plan: "pro" }, traits: null });
    const b = await resolveEventId({ ...base, properties: {}, traits: { plan: "pro" } });
    expect(a.eventId).not.toBe(b.eventId);
  });
});

describe("client event IDs", () => {
  it.each([
    ["Segment messageId", "ajs-next-1732838400000-abc"],
    ["PostHog uuid", "0192f3b2-7c1e-7d4a-9a8b-1f2e3d4c5b6a"],
    ["keeps case and surrounding whitespace", " AbC "],
    ["exactly 128 code points", "a".repeat(128)],
    ["128 astral code points (256 UTF-16 units)", "😀".repeat(128)],
  ])("uses %s as is", async (_name, id) => {
    expect(await resolveEventId({ ...base, clientId: id })).toEqual({
      eventId: id,
      source: "client",
    });
  });

  it("stringifies a safe integer client ID", async () => {
    expect(await resolveEventId({ ...base, clientId: 42 })).toEqual({
      eventId: "42",
      source: "client",
    });
  });

  // Expected hashes computed outside this code (Python hashlib over the UTF-8 bytes).
  it.each([
    [
      "129 code points",
      "a".repeat(129),
      "c12cb024a2e5551cca0e08fce8f1c5e314555cc3fef6329ee994a3db752166ae",
    ],
    [
      "129 astral code points",
      "😀".repeat(129),
      "f1725ce917cd79b27f8cf381e84926a321c7bafa2130510be9722254f8ad4dff",
    ],
    [
      "1000 chars",
      "x".repeat(1000),
      "44f8354494a5ba03ba1792a8d3e9c534c47a9181980fde7a3f44b06ef2ae7c7f",
    ],
  ])("hashes a client ID of %s with the c1: prefix", async (_name, id, hash) => {
    const result = await resolveEventId({ ...base, clientId: id });
    expect(result).toEqual({ eventId: `c1:${hash}`, source: "client_hashed" });
    expect(result.eventId).toHaveLength(67);
  });

  it("uses the client ID even without an original time", async () => {
    const result = await resolveEventId({ ...base, clientId: "m1", hashTimestamp: null });
    expect(result).toEqual({ eventId: "m1", source: "client" });
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["empty string", ""],
    ["whitespace only", "   "],
    ["unsafe integer", 2 ** 53],
    ["fraction", 1.5],
    ["object", { id: "x" }],
    ["array", ["x"]],
    ["boolean", true],
    ["lone surrogate", "id\ud800"],
    ["NUL", "id\u0000"],
  ])("falls back to a generated ID when the client ID is %s", async (_name, clientId) => {
    const result = await resolveEventId({ ...base, clientId });
    expect(result.source).toBe("deterministic");
    expect(result.eventId).toBe(`h1:${vectors[0]?.hash}`);
  });
});

describe("r1: random event ID", () => {
  const UUID_V4 = /^r1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  it("is issued when there is no client ID and no original time", async () => {
    const a = await resolveEventId({ ...base, hashTimestamp: null });
    const b = await resolveEventId({ ...base, hashTimestamp: null });
    expect(a.source).toBe("random");
    expect(a.eventId).toMatch(UUID_V4);
    expect(b.eventId).toMatch(UUID_V4);
    expect(a.eventId).not.toBe(b.eventId); // repeated clicks are not collapsed
  });
});
