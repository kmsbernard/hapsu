// spec: 6.2.common.4
// Per-event quarantine (brief 6.2 common rules 1 and 4): each bad event is rejected with a
// stable `segment.` reason while the rest of the batch still produces rows.
import { ID_MAX_LENGTH, JSON_MAX_BYTES, JSON_MAX_DEPTH } from "@hapsu/core";
import { describe, expect, it } from "vitest";
import { SEGMENT_REJECT_REASONS } from "../../../src/adapters/segment/index.ts";
import { normalize } from "./helpers.ts";

const ok = { type: "track", event: "OK", anonymousId: "a1" };
const deep = (depth: number): unknown => (depth === 0 ? 1 : { d: deep(depth - 1) });
const large = { blob: "x".repeat(JSON_MAX_BYTES) };

const cases: [reason: string, message: unknown][] = [
  [SEGMENT_REJECT_REASONS.notAnObject, "not an object"],
  [SEGMENT_REJECT_REASONS.notAnObject, [ok]],
  [SEGMENT_REJECT_REASONS.unsupportedType, { ...ok, type: "pageview" }],
  [SEGMENT_REJECT_REASONS.unsupportedType, { ...ok, type: undefined }],
  [SEGMENT_REJECT_REASONS.unsupportedType, { ...ok, type: 7 }],
  [SEGMENT_REJECT_REASONS.missingEventName, { ...ok, event: undefined }],
  [SEGMENT_REJECT_REASONS.missingEventName, { ...ok, event: "" }],
  [SEGMENT_REJECT_REASONS.missingEventName, { ...ok, event: "   " }],
  [SEGMENT_REJECT_REASONS.invalidEventName, { ...ok, event: 12 }],
  [SEGMENT_REJECT_REASONS.missingDistinctId, { ...ok, anonymousId: undefined }],
  [SEGMENT_REJECT_REASONS.missingDistinctId, { ...ok, anonymousId: null, userId: "" }],
  ["segment.invalid_user_id.too_long", { ...ok, userId: "u".repeat(ID_MAX_LENGTH + 1) }],
  ["segment.invalid_user_id.unsafe_integer", { ...ok, userId: 2 ** 53 }],
  ["segment.invalid_user_id.non_integer_number", { ...ok, userId: 1.5 }],
  ["segment.invalid_user_id.not_scalar", { ...ok, userId: { id: 1 } }],
  ["segment.invalid_user_id.not_scalar", { ...ok, userId: ["u1"] }],
  ["segment.invalid_user_id.blank", { ...ok, userId: "  " }],
  ["segment.invalid_user_id.unsupported_type", { ...ok, userId: true }],
  ["segment.invalid_user_id.invalid_characters", { ...ok, userId: "u\u0000" }],
  // An invalid userId is not rescued by a valid anonymousId: that would misattribute the event.
  ["segment.invalid_user_id.too_long", { ...ok, anonymousId: "a1", userId: "u".repeat(201) }],
  ["segment.invalid_anonymous_id.too_long", { ...ok, anonymousId: "a".repeat(201) }],
  ["segment.invalid_anonymous_id.blank", { ...ok, userId: "u1", anonymousId: " " }],
  ["segment.invalid_group_id.not_scalar", { ...ok, type: "group", groupId: { g: 1 } }],
  ["segment.invalid_previous_id.unsafe_integer", { ...ok, type: "alias", previousId: 2 ** 60 }],
  ["segment.properties_too_deep", { ...ok, properties: deep(JSON_MAX_DEPTH + 1) }],
  ["segment.properties_too_large", { ...ok, properties: large }],
  ["segment.context_too_deep", { ...ok, context: deep(JSON_MAX_DEPTH + 1) }],
  ["segment.context_too_large", { ...ok, context: large }],
  ["segment.traits_too_deep", { ...ok, type: "identify", traits: deep(JSON_MAX_DEPTH + 1) }],
  ["segment.traits_too_large", { ...ok, type: "group", traits: large }],
];

describe("quarantine", () => {
  it.each(cases)("%s", async (reason, message) => {
    const result = await normalize([ok, message, ok]);
    expect(result.rejected).toEqual([{ index: 1, reason }]);
    expect(result.events.map((r) => r.event_name)).toEqual(["OK", "OK"]);
    expect(result.discarded).toEqual({});
  });

  it("every reason is protocol-prefixed", () => {
    for (const [reason] of cases) expect(reason).toMatch(/^segment\.[a-z_.]+$/);
  });

  it("a depth just inside the limit is accepted", async () => {
    const result = await normalize([{ ...ok, properties: deep(JSON_MAX_DEPTH) }]);
    expect(result.rejected).toEqual([]);
  });
});

describe("batch-level context", () => {
  // Many keys, the costly shape, filled up to 2,000 bytes below the limit.
  const keys = Object.fromEntries(Array.from({ length: 18_000 }, (_, i) => [`key${i}`, 1]));
  const pad = "x".repeat(JSON_MAX_BYTES - 2_000 - JSON.stringify(keys).length);
  const nearLimit = { ...keys, pad };

  it.each([
    ["segment.context_too_large", large],
    ["segment.context_too_large", { page: large }],
    ["segment.context_too_deep", deep(JSON_MAX_DEPTH + 1)],
  ])("%s: rejects each message that gets as far as its context", async (reason, shared) => {
    const result = await normalize([ok, "not an object", { ...ok, context: { own: 1 } }], {
      batchContext: shared as Record<string, unknown>,
    });
    expect(result.events).toEqual([]);
    expect(result.rejected).toEqual([
      { index: 0, reason },
      { index: 1, reason: SEGMENT_REJECT_REASONS.notAnObject },
      { index: 2, reason },
    ]);
  });

  it.each(["traits", "hapsu", "ip"])(
    "a large or deep %s is never stored, so never counted",
    async (key) => {
      for (const value of [large, deep(JSON_MAX_DEPTH + 1)]) {
        const batch = await normalize([ok], { batchContext: { [key]: value, kept: 1 } });
        const own = await normalize([{ ...ok, context: { [key]: value, kept: 1 } }]);
        expect(batch.rejected).toEqual([]);
        expect(batch.events[0]?.context).toEqual({ kept: 1 });
        expect(own.events[0]?.context).toEqual({ kept: 1 });
      }
    },
  );

  it("the merged context is measured to the byte, whichever side its parts come from", async () => {
    const messages = [
      ok,
      { ...ok, context: { own: "한" } },
      { ...ok, context: { shared: "short" } },
      { ...ok, context: { page: { title: "own" } } },
      { ...ok, type: "page", properties: { path: "/moved", title: "T" } },
    ];
    const base = { page: { url: "https://h.example/a?q=1", referrer: "", extra: 1 }, other: 1 };
    const size = (context: unknown) => new TextEncoder().encode(JSON.stringify(context)).length;
    const options = { geo: { country: "KR", region: "Seoul", city: "서울" } };
    for (const message of messages) {
      const client = { library: { name: "analytics.js" } };
      const withPad = (pad: number) =>
        normalize([message], {
          ...options,
          batchContext: { ...base, ...client, shared: "s", pad: "x".repeat(pad) },
        });
      const empty = (await withPad(0)).events[0]?.context;
      const room = JSON_MAX_BYTES - size(empty);
      const fits = await withPad(room);
      expect(fits.rejected).toEqual([]);
      expect(size(fits.events[0]?.context)).toBe(JSON_MAX_BYTES);
      expect((await withPad(room + 1)).rejected).toEqual([
        { index: 0, reason: "segment.context_too_large" },
      ]);
    }
  });

  it("one message's privacy edits and page never show in another's row", async () => {
    const batchContext = {
      page: { url: "https://h.example/a?q=1", title: "Shared" },
      nested: { a: "bad\u0000" },
    };
    const result = await normalize([{ ...ok, type: "page", properties: { title: "Own" } }, ok], {
      batchContext,
      privacy: { stripUrlQuery: true },
    });
    expect(result.events.map((r) => r.context)).toEqual([
      { page: { url: "https://h.example/a", title: "Own" }, nested: { a: "bad\uFFFD" } },
      { page: { url: "https://h.example/a", title: "Shared" }, nested: { a: "bad\uFFFD" } },
    ]);
    expect(batchContext.page.url).toBe("https://h.example/a?q=1");
  });

  it("library, os, device and ip are inherited one by one", async () => {
    const batchContext = {
      library: { name: "custom" },
      os: { name: " iOS " },
      device: { model: "iPhone16,2" },
      ip: " 192.0.2.7 ",
    };
    const contexts = [
      {},
      { library: { name: "Analytics-Python" } },
      { os: { name: "Linux" } },
      { device: {} },
      { ip: "192.0.2.8" },
      { ip: null },
      { library: { name: "x".repeat(100) } },
    ];
    const result = await normalize(
      contexts.map((context) => ({ ...ok, context })),
      { batchContext, privacy: { collectIp: true } },
    );
    const seen = result.events.map((r) => [
      r.platform,
      r.os_name,
      r.context.ip,
      (r.context.hapsu as { sender_inferred?: boolean } | undefined)?.sender_inferred,
    ]);
    expect(seen).toEqual([
      ["ios", "ios", "192.0.2.7", true],
      ["server", undefined, "192.0.2.7", undefined],
      ["unknown", "linux", "192.0.2.7", undefined],
      ["ios", "ios", "192.0.2.7", undefined],
      ["ios", "ios", "192.0.2.8", true],
      ["ios", "ios", undefined, true],
      ["ios", "ios", "192.0.2.7", true],
    ]);
  });

  // Rejected messages count toward neither the output cap nor the quota, so the shared context
  // must not be processed for each one. These took 0.5 to 100 s when it was.
  const badProperties = { properties: deep(JSON_MAX_DEPTH + 1) };
  const emoji = "😀".repeat(60_000);
  const badPage = (properties: Record<string, unknown>) => ({
    type: "page",
    properties: { ...properties, bad: deep(JSON_MAX_DEPTH + 1) },
  });
  it.each<[string, string, Record<string, unknown>, Record<string, unknown>]>([
    ["over the limit", "segment.context_too_large", { a: Array(2_300_000).fill(1) }, {}],
    ["under the limit, bad properties", "segment.properties_too_deep", nearLimit, badProperties],
    [
      "under the limit, pushed over by the message",
      "segment.context_too_large",
      nearLimit,
      { context: { own: "x".repeat(4_000) } },
    ],
    [
      "page under the limit, pushed over by a page call",
      "segment.context_too_large",
      { page: nearLimit },
      { type: "page", properties: { title: "x".repeat(4_000) } },
    ],
    [
      "page.title an object",
      "segment.properties_too_deep",
      { page: { title: nearLimit } },
      badProperties,
    ],
    [
      "page.title an object, pushed over by the message",
      "segment.context_too_large",
      { page: { title: nearLimit } },
      { context: { own: "x".repeat(4_000) } },
    ],
    ["ip of 4.6 MB", "segment.properties_too_deep", { ip: " ".repeat(4_600_000) }, badProperties],
    ["long os.name", "segment.properties_too_deep", { os: { name: emoji } }, badProperties],
    [
      "long library.name, own os and device",
      "segment.properties_too_deep",
      { library: { name: emoji } },
      { ...badProperties, context: { os: { name: "iOS" }, device: {} } },
    ],
    ["long device.id", "segment.properties_too_deep", { device: { id: emoji } }, badProperties],
    [
      "long page.url, path replaced",
      "segment.properties_too_deep",
      { page: { url: `https://h.example/${emoji}` } },
      badPage({ path: "/x" }),
    ],
    [
      "long page.url, query replaced",
      "segment.context_too_large",
      { page: { url: `https://h.example/${emoji}` } },
      badPage({ search: "?x" }),
    ],
    [
      "long page.url, title replaced",
      "segment.properties_too_deep",
      { page: { url: `https://h.example/${"a".repeat(250_000)}` } },
      badPage({ title: "t" }),
    ],
  ])("1,000 rejected messages are cheap: context %s", async (_name, reason, shared, extra) => {
    const started = performance.now();
    const result = await normalize(Array(1_000).fill({ ...ok, ...extra }), {
      batchContext: shared,
    });
    const elapsed = performance.now() - started;
    expect(result.rejected).toHaveLength(1_000);
    expect(new Set(result.rejected.map((r) => r.reason))).toEqual(new Set([reason]));
    expect(elapsed).toBeLessThan(500);
  });
});
