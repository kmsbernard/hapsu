import { JSON_MAX_BYTES } from "@hapsu/core";
import type { EventsRow } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import { CONTEXT_KEY_PATHS } from "../../../src/adapters/posthog/context-keys.ts";
import {
  normalizePostHog,
  POSTHOG_REJECT_REASONS,
  SNAPSHOT_DISCARD_REASON,
} from "../../../src/adapters/posthog/normalize.ts";
import type { Geo, NormalizeResult } from "../../../src/adapters/types.ts";
import { expectSendable } from "./helpers.ts";

const RECEIVED = "2026-11-29T12:00:00.000Z";
const SEOUL: Geo = { country: "KR", region: "Seoul", city: "Seoul" };
const RN_LIB = { $lib: "posthog-react-native", $lib_version: "4.87.3" };
const PY_LIB = { $lib: "posthog-python", $lib_version: "7.91.4" };

describe("identity and hash regressions", () => {
  it.each(["$identify", "$create_alias"])(
    "validates raw IDs for %s before sanitizing",
    async (event) => {
      const field = event === "$identify" ? "$anon_distinct_id" : "alias";
      const result = await run(
        ["anon\u0000", "anon\ud800", "anon\ufffd"].map((id) => ({
          event,
          distinct_id: "user",
          properties: { [field]: id },
        })),
      );
      expect(result.rejected).toEqual([
        { index: 0, reason: "posthog.identity_id_invalid" },
        { index: 1, reason: "posthog.identity_id_invalid" },
      ]);
      expect(result.events).toHaveLength(1);
      expect(result.identityEdges.map((edge) => edge.from_id)).toEqual(["anon\ufffd"]);
      expect(result.identityEdgeEventIndices).toEqual([0]);
    },
  );

  it.each(["constructor", "toString", "__proto__"])(
    "treats prototype name %s as data",
    async (name) => {
      const row = await one({ event: name, properties: { $os: name } });
      expect(row.event_kind).toBe("track");
      expect(row.event_name).toBe(name);
      expect(row.platform).toBe("unknown");
    },
  );

  it("keeps screen names in UUID-less deterministic hashes", async () => {
    const rows = await run(
      ["Home", "Checkout", "Home"].map((name) => ({
        event: "$screen",
        distinct_id: "user",
        timestamp: RECEIVED,
        properties: { $screen_name: name },
      })),
    );
    const ids = rows.events.map((row) => row.event_id);
    expect(ids.every((id) => id.startsWith("h1:"))).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]).toBe(ids[2]);
  });
});

interface RunOptions {
  sentAt?: unknown;
  geo?: Geo | null;
}

async function run(events: unknown[], options: RunOptions = {}): Promise<NormalizeResult> {
  const result = await normalizePostHog(
    { events, sentAt: options.sentAt },
    { projectId: "proj_1", receivedAt: new Date(RECEIVED), geo: options.geo ?? null },
  );
  expectSendable(result);
  return result;
}

async function one(event: Record<string, unknown>, options: RunOptions = {}): Promise<EventsRow> {
  const result = await run([{ distinct_id: "d-1", uuid: "u-1", ...event }], options);
  expect(result.rejected).toEqual([]);
  expect(result.events).toHaveLength(1);
  return result.events[0] as EventsRow;
}

async function rejection(event: unknown): Promise<string | undefined> {
  const result = await run([event]);
  expect(result.events).toEqual([]);
  return result.rejected[0]?.reason;
}

describe("event_id ← uuid", () => {
  it("uses the client uuid", async () => {
    expect((await one({ event: "e", uuid: "abc" })).event_id).toBe("abc");
  });
  it("without uuid: h1: when there is a timestamp, r1: when there is none", async () => {
    const hashed = await one({ event: "e", uuid: undefined, timestamp: "2026-11-29T11:00:00Z" });
    expect(hashed.event_id).toMatch(/^h1:[0-9a-f]{64}$/);
    const random = await one({ event: "e", uuid: undefined });
    expect(random.event_id).toMatch(/^r1:/);
  });
});

describe("event_kind / event_name", () => {
  it.each([
    ["order_completed", "track", "order_completed"],
    ["$feature_flag_called", "track", "$feature_flag_called"],
    ["$set", "track", "$set"],
    ["$exception", "track", "$exception"],
    ["$screen", "screen", "$screen"],
    ["$pageview", "page", "$pageview"],
    ["$identify", "identify", "$identify"],
    ["$groupidentify", "group", "$groupidentify"],
    ["$create_alias", "alias", "$create_alias"],
  ])("%s → %s / %s", async (event, kind, name) => {
    const row = await one({ event });
    expect([row.event_kind, row.event_name]).toEqual([kind, name]);
  });
});

describe("view_name ← $screen_name", () => {
  it("$screen: view_name, removed from properties", async () => {
    const row = await one({ event: "$screen", properties: { $screen_name: "Home", tab: 1 } });
    expect(row.view_name).toBe("Home");
    expect(row.properties).toEqual({ tab: 1 });
    expect(row.context).toEqual({});
  });
  it("other events: context.current_view_name, removed from properties", async () => {
    const row = await one({ event: "tap", properties: { $screen_name: "Home" } });
    expect(row.view_name).toBeUndefined();
    expect(row.context).toEqual({ current_view_name: "Home" });
    expect(row.properties).toEqual({});
  });
  it("$pageview is not $screen: current_view_name", async () => {
    const row = await one({ event: "$pageview", properties: { $screen_name: "Home" } });
    expect(row.view_name).toBeUndefined();
    expect(row.context).toEqual({ current_view_name: "Home" });
  });
  it("$screen without a name: NULL", async () => {
    expect((await one({ event: "$screen" })).view_name).toBeUndefined();
  });
  it("$screen with a non-string name: NULL, kept in properties", async () => {
    const row = await one({ event: "$screen", properties: { $screen_name: 7 } });
    expect(row.view_name).toBeUndefined();
    expect(row.properties).toEqual({ $screen_name: 7 });
  });
});

describe("distinct_id", () => {
  it("top-level distinct_id", async () => {
    expect((await one({ event: "e", distinct_id: "top" })).distinct_id).toBe("top");
  });
  it("falls back to properties.distinct_id", async () => {
    const row = await one({ event: "e", distinct_id: undefined, properties: { distinct_id: "p" } });
    expect(row.distinct_id).toBe("p");
  });
  it("both present and equal (after string conversion): kept", async () => {
    const row = await one({ event: "e", distinct_id: 42, properties: { distinct_id: "42" } });
    expect(row.distinct_id).toBe("42");
    expect(row.properties).toEqual({ distinct_id: "42" });
  });
  it("both present and different: quarantined, the rest of the batch continues", async () => {
    const result = await run([
      { event: "ok", distinct_id: "a" },
      { event: "bad", distinct_id: "a", properties: { distinct_id: "b" } },
      { event: "ok2", properties: { distinct_id: "c" } },
    ]);
    expect(result.rejected).toEqual([{ index: 1, reason: "posthog.distinct_id_conflict" }]);
    expect(result.events.map((r) => r.distinct_id)).toEqual(["a", "c"]);
  });
  it("properties.distinct_id that cannot be converted conflicts with a valid top-level one", async () => {
    const reason = await rejection({
      event: "e",
      distinct_id: "a",
      properties: { distinct_id: {} },
    });
    expect(reason).toBe("posthog.distinct_id_conflict");
  });
});

describe("distinct_id_kind / user_id / anonymous_id", () => {
  it("$identify: user, user_id = distinct_id, anonymous_id = $anon_distinct_id", async () => {
    const row = await one({
      event: "$identify",
      distinct_id: "user-1",
      properties: { $anon_distinct_id: "anon-1" },
    });
    expect([row.distinct_id_kind, row.user_id, row.anonymous_id]).toEqual([
      "user",
      "user-1",
      "anon-1",
    ]);
    expect(row.properties).toEqual({ $anon_distinct_id: "anon-1" });
  });
  it("$identify without $anon_distinct_id: user, anonymous_id NULL, no edge", async () => {
    const result = await run([{ event: "$identify", distinct_id: "user-1" }]);
    expect(result.events[0]?.anonymous_id).toBeUndefined();
    expect(result.identityEdges).toEqual([]);
  });
  it("$identify with an unconvertible $anon_distinct_id: row kept, anonymous_id NULL", async () => {
    const result = await run([
      {
        event: "$identify",
        distinct_id: "user-1",
        properties: { $anon_distinct_id: "x".repeat(201) },
      },
    ]);
    expect(result.events[0]?.anonymous_id).toBeUndefined();
    expect(result.identityEdges).toEqual([]);
  });
  it.each([
    [true, "user", "d-1", undefined],
    [false, "anonymous", undefined, "d-1"],
    [undefined, "unknown", undefined, undefined],
    ["true", "unknown", undefined, undefined],
  ])("ordinary row with $is_identified=%s → %s", async (flag, kind, userId, anonId) => {
    const row = await one({ event: "e", properties: { $is_identified: flag } });
    expect([row.distinct_id_kind, row.user_id, row.anonymous_id]).toEqual([kind, userId, anonId]);
  });
  it("$is_identified applies to non-identify kinds too ($screen)", async () => {
    const row = await one({ event: "$screen", properties: { $is_identified: true } });
    expect(row.distinct_id_kind).toBe("user");
  });
});

describe("identity_edges", () => {
  it("only $identify with $anon_distinct_id emits an identify edge", async () => {
    const result = await run([
      {
        event: "$identify",
        distinct_id: "user-1",
        uuid: "i-1",
        properties: { $anon_distinct_id: "anon-1" },
      },
      {
        event: "tap",
        distinct_id: "user-1",
        properties: { $is_identified: true, $anon_distinct_id: "a" },
      },
    ]);
    expect(result.identityEdges).toEqual([
      {
        project_id: "proj_1",
        from_id: "anon-1",
        to_id: "user-1",
        received_at: "2026-11-29T12:00:00.000000Z",
        occurred_at: "2026-11-29T12:00:00.000000Z",
        event_id: "i-1",
        edge_type: "identify",
        source_protocol: "posthog",
        normalization_version: 1,
      },
    ]);
  });
  it.each(["anon-1", "undefined", "null", ""])(
    "self-reference or meaningless $anon_distinct_id %j: no edge",
    async (anon) => {
      const distinct = anon === "anon-1" ? "anon-1" : "user-1";
      const result = await run([
        { event: "$identify", distinct_id: distinct, properties: { $anon_distinct_id: anon } },
      ]);
      expect(result.identityEdges).toEqual([]);
    },
  );
  it("$create_alias: alias edge from properties.alias to distinct_id", async () => {
    const result = await run([
      { event: "$create_alias", distinct_id: "user-1", properties: { alias: "old-1" } },
    ]);
    expect(result.identityEdges.map((e) => [e.from_id, e.to_id, e.edge_type])).toEqual([
      ["old-1", "user-1", "alias"],
    ]);
  });
});

describe("time: timestamp, batch sent_at, offset, $ignore_sent_at", () => {
  it("timestamp + batch sent_at → corrected", async () => {
    const row = await one(
      { event: "e", timestamp: "2026-11-29T11:59:00Z" },
      { sentAt: "2026-11-29T11:59:30Z" },
    );
    expect(row).toMatchObject({
      original_at: "2026-11-29T11:59:00.000000Z",
      sent_at: "2026-11-29T11:59:30.000000Z",
      occurred_at: "2026-11-29T11:59:30.000000Z",
      time_basis: "corrected",
    });
  });
  it("$ignore_sent_at=true → client time, sent_at still stored", async () => {
    const row = await one(
      { event: "e", timestamp: "2026-11-29T11:59:00Z", properties: { $ignore_sent_at: true } },
      { sentAt: "2026-11-29T11:59:30Z" },
    );
    expect(row).toMatchObject({
      occurred_at: "2026-11-29T11:59:00.000000Z",
      sent_at: "2026-11-29T11:59:30.000000Z",
      time_basis: "client",
    });
    expect(row.properties).toEqual({ $ignore_sent_at: true });
  });
  it("$ignore_sent_at that is not literally true does not disable correction", async () => {
    const row = await one(
      { event: "e", timestamp: "2026-11-29T11:59:00Z", properties: { $ignore_sent_at: "true" } },
      { sentAt: "2026-11-29T11:59:30Z" },
    );
    expect(row.time_basis).toBe("corrected");
  });
  it("legacy offset without timestamp: original_at = sent_at - offset", async () => {
    const row = await one({ event: "e", offset: 4_000 }, { sentAt: "2026-11-29T11:59:30Z" });
    expect(row).toMatchObject({
      original_at: "2026-11-29T11:59:26.000000Z",
      occurred_at: "2026-11-29T11:59:56.000000Z",
      time_basis: "corrected",
    });
    expect(row.event_id).toBe("u-1");
  });
  it("offset is ignored when timestamp is present", async () => {
    const row = await one(
      { event: "e", timestamp: "2026-11-29T11:59:00Z", offset: 4_000 },
      { sentAt: "2026-11-29T11:59:30Z" },
    );
    expect(row.original_at).toBe("2026-11-29T11:59:00.000000Z");
  });
  it("offset without sent_at: received time", async () => {
    const row = await one({ event: "e", offset: 4_000 });
    expect(row).toMatchObject({
      occurred_at: "2026-11-29T12:00:00.000000Z",
      time_basis: "received",
    });
    expect(row.original_at).toBeUndefined();
  });
  it("offset-derived time feeds the h1: hash when there is no uuid", async () => {
    const a = await one(
      { event: "e", uuid: undefined, offset: 4_000 },
      { sentAt: "2026-11-29T11:59:30Z" },
    );
    const b = await one(
      { event: "e", uuid: undefined, offset: 5_000 },
      { sentAt: "2026-11-29T11:59:31Z" },
    );
    expect(a.event_id).toMatch(/^h1:/);
    expect(a.event_id).toBe(b.event_id); // same derived original_at
  });
  it("Python-style timestamps with +00:00 and microseconds", async () => {
    const row = await one(
      { event: "e", timestamp: "2026-11-29T11:59:00.123456+00:00" },
      { sentAt: "2026-11-29T11:59:00.123999+00:00" },
    );
    expect(row.original_at).toBe("2026-11-29T11:59:00.123456Z");
    expect(row.occurred_at).toBe("2026-11-29T11:59:59.999457Z");
  });
  it("unparseable timestamp: invalid, original_at NULL, not quarantined", async () => {
    const row = await one({ event: "e", timestamp: "yesterday" });
    expect(row.time_basis).toBe("invalid");
    expect(row.original_at).toBeUndefined();
  });
});

describe("session_id ← properties.$session_id", () => {
  it.each([
    ["s-1", "s-1"],
    ["", undefined],
    [123, undefined],
    [undefined, undefined],
  ])("%j → %j (kept in properties)", async (value, expected) => {
    const row = await one({ event: "e", properties: { $session_id: value } });
    expect(row.session_id).toBe(expected);
  });
});

describe("platform / os_name / os_version / app_version / sdk", () => {
  it.each([
    [
      "RN iOS",
      { ...RN_LIB, $os_name: "iOS", $os_version: "18.1", $app_version: "1.4.0" },
      ["ios", "ios", "18.1", "1.4.0"],
    ],
    [
      "RN iPadOS",
      { ...RN_LIB, $os_name: "iPadOS", $os_version: "18.1" },
      ["ios", "ipados", "18.1", undefined],
    ],
    [
      "RN Android",
      { ...RN_LIB, $os_name: "Android", $os_version: "15" },
      ["android", "android", "15", undefined],
    ],
    [
      "$os when $os_name is absent",
      { ...RN_LIB, $os: "Android" },
      ["android", "android", undefined, undefined],
    ],
    [
      "posthog-js web",
      { $lib: "web", $os: "Mac OS X", $os_version: "15.1" },
      ["web", "mac os x", "15.1", undefined],
    ],
    [
      "Python server: device columns NULL",
      { ...PY_LIB, $os: "Linux", $os_version: "6.1", $app_version: "9" },
      ["server", undefined, undefined, undefined],
    ],
    [
      "unknown $lib keeps device columns",
      { $lib: "my-http", $os: "iOS" },
      ["ios", "ios", undefined, undefined],
    ],
    ["no $lib, no OS", {}, ["unknown", undefined, undefined, undefined]],
  ])("%s", async (_name, properties, expected) => {
    const row = await one({ event: "e", properties });
    expect([row.platform, row.os_name, row.os_version, row.app_version]).toEqual(expected);
  });
  it("sdk_name / sdk_version from $lib / $lib_version", async () => {
    const row = await one({ event: "e", properties: RN_LIB });
    expect([row.sdk_name, row.sdk_version]).toEqual(["posthog-react-native", "4.87.3"]);
  });
  it("direct HTTP call without $lib: sdk columns NULL", async () => {
    const row = await one({ event: "e" });
    expect([row.sdk_name, row.sdk_version]).toEqual([undefined, undefined]);
  });
});

describe("country_code / context.geo: client SDK requests only", () => {
  it.each([
    ["RN client", RN_LIB, SEOUL, "KR", { region: "Seoul", city: "Seoul" }],
    [
      "lowercase country",
      RN_LIB,
      { ...SEOUL, country: "kr" },
      "KR",
      { region: "Seoul", city: "Seoul" },
    ],
    [
      "T1 (Tor)",
      RN_LIB,
      { ...SEOUL, country: "T1" },
      undefined,
      { region: "Seoul", city: "Seoul" },
    ],
    [
      "XX (unknown)",
      RN_LIB,
      { ...SEOUL, country: "XX" },
      undefined,
      { region: "Seoul", city: "Seoul" },
    ],
    ["no region/city", RN_LIB, { country: "KR", region: null, city: null }, "KR", undefined],
    ["Python server", PY_LIB, SEOUL, undefined, undefined],
    ["no $lib (direct HTTP)", {}, SEOUL, undefined, undefined],
    ["unknown $lib", { $lib: "my-http" }, SEOUL, undefined, undefined],
    [
      "$geoip_disable on a client event",
      { ...RN_LIB, $geoip_disable: true },
      SEOUL,
      undefined,
      undefined,
    ],
  ])("%s", async (_name, properties, geo, country, contextGeo) => {
    const row = await one({ event: "e", properties }, { geo });
    expect(row.country_code).toBe(country);
    expect(row.context.geo).toEqual(contextGeo);
  });
  it("no request.cf geo at all", async () => {
    const row = await one({ event: "e", properties: RN_LIB }, { geo: null });
    expect(row.country_code).toBeUndefined();
    expect(row.context.geo).toBeUndefined();
  });
});

describe("properties / traits", () => {
  it("$set moves to traits; $set_once and $unset stay", async () => {
    const row = await one({
      event: "$set",
      properties: { $set: { plan: "pro" }, $set_once: { first: 1 }, $unset: ["old"], keep: true },
    });
    expect(row.traits).toEqual({ plan: "pro" });
    expect(row.properties).toEqual({ $set_once: { first: 1 }, $unset: ["old"], keep: true });
  });
  it("no $set: traits NULL; no properties: {}", async () => {
    const row = await one({ event: "e" });
    expect(row.traits).toBeUndefined();
    expect(row.properties).toEqual({});
  });
  it("top-level $set / $set_once (posthog-python) merge with the properties ones, top level wins", async () => {
    const row = await one({
      event: "$set",
      $set: { plan: "pro", seats: 3 },
      $set_once: { first: 2 },
      properties: { $set: { plan: "free", email: "a@b" }, $set_once: { first: 1, src: "ad" } },
    });
    expect(row.traits).toEqual({ plan: "pro", seats: 3, email: "a@b" });
    expect(row.properties).toEqual({ $set_once: { first: 2, src: "ad" } });
  });
  it("non-object $set is wrapped as {value}", async () => {
    const row = await one({ event: "$set", properties: { $set: "pro" } });
    expect(row.traits).toEqual({ value: "pro" });
  });
  it("non-object properties are wrapped as {value}", async () => {
    const row = await one({ event: "e", properties: [1, 2] });
    expect(row.properties).toEqual({ value: [1, 2] });
  });
  it("lone surrogates and NUL in strings are replaced", async () => {
    const row = await one({ event: "e\u0000", properties: { name: "a\uD800b" } });
    expect(row.event_name).toBe("e�");
    expect(row.properties).toEqual({ name: "a�b" });
  });
});

// The full allowlist, written out independently of the source table.
const ALLOWLIST: readonly [string, Record<string, unknown>][] = [
  ["$os_name", { os: { name: "v" } }],
  ["$os", { os: { name: "v" } }],
  ["$os_version", { os: { version: "v" } }],
  ["$os_distro", { os: { distro: "v" } }],
  ["$app_name", { app: { name: "v" } }],
  ["$app_version", { app: { version: "v" } }],
  ["$app_build", { app: { build: "v" } }],
  ["$app_namespace", { app: { namespace: "v" } }],
  ["$app_language", { app: { language: "v" } }],
  ["$device_id", { device: { id: "v" } }],
  ["$device_type", { device: { type: "v" } }],
  ["$device_manufacturer", { device: { manufacturer: "v" } }],
  ["$device_model", { device: { model: "v" } }],
  ["$device_name", { device: { name: "v" } }],
  ["$locale", { locale: "v" }],
  ["$timezone", { timezone: "v" }],
  ["$screen_width", { screen: { width: "v" } }],
  ["$screen_height", { screen: { height: "v" } }],
  ["$screen_density", { screen: { density: "v" } }],
  ["$lib", { library: { name: "v" } }],
  ["$lib_version", { library: { version: "v" } }],
];

describe("context: allowlisted $ keys move to Segment paths", () => {
  it("the source table has exactly the keys tested here", () => {
    expect(CONTEXT_KEY_PATHS.map(([key]) => key).sort()).toEqual(
      ALLOWLIST.map(([key]) => key).sort(),
    );
  });
  it.each(ALLOWLIST)("%s", async (key, context) => {
    const row = await one({ event: "e", properties: { [key]: "v", other: 1 } });
    expect(row.context).toEqual(context);
    expect(row.properties).toEqual({ other: 1 });
  });
  it("values keep their JSON type", async () => {
    const row = await one({ event: "e", properties: { $screen_width: 393, $screen_density: 3 } });
    expect(row.context).toEqual({ screen: { width: 393, density: 3 } });
  });
  it("$os_name and $os together: $os_name claims os.name, $os stays in properties", async () => {
    const row = await one({ event: "e", properties: { $os_name: "iOS", $os: "Mac OS X" } });
    expect(row.context).toEqual({ os: { name: "iOS" } });
    expect(row.properties).toEqual({ $os: "Mac OS X" });
    expect(row.os_name).toBe("ios");
  });
  it.each([
    "$is_emulator",
    "$device_ios_idfv",
    "$app_foo",
    "$python_version",
    "$is_server",
    "$geoip_disable",
  ])("%s is not allowlisted and stays in properties", async (key) => {
    const row = await one({ event: "e", properties: { [key]: "v" } });
    expect(row.properties).toEqual({ [key]: "v" });
    expect(row.context).toEqual({});
  });
  it("a __proto__ property stays a plain key", async () => {
    const row = await one({
      event: "e",
      properties: JSON.parse('{"__proto__": {"x": 1}, "$locale": "ko"}'),
    });
    expect(Object.keys(row.properties)).toEqual(["__proto__"]);
    expect(row.context).toEqual({ locale: "ko" });
  });
});

describe("$snapshot", () => {
  it("is discarded on receipt and counted, without touching the rest", async () => {
    const result = await run([
      { event: "$snapshot", distinct_id: "d", properties: { $snapshot_data: [1] } },
      { event: "tap", distinct_id: "d" },
      { event: "$snapshot" }, // discarded before any other check
    ]);
    expect(result.discarded).toEqual({ [SNAPSHOT_DISCARD_REASON]: 2 });
    expect(result.rejected).toEqual([]);
    expect(result.events.map((r) => r.event_name)).toEqual(["tap"]);
  });
});

function nested(depth: number): unknown {
  let value: unknown = 1;
  for (let i = 0; i < depth; i++) value = { n: value };
  return value;
}

describe("per-event quarantine reasons", () => {
  const cases: [string, unknown][] = [
    [
      "posthog.identity_id_invalid",
      { event: "$identify", distinct_id: "d", properties: { $anon_distinct_id: "a\u0000" } },
    ],
    ["posthog.event_not_object", null],
    ["posthog.event_not_object", ["e"]],
    ["posthog.event_name_missing", { distinct_id: "d" }],
    ["posthog.event_name_missing", { event: "", distinct_id: "d" }],
    ["posthog.event_name_invalid", { event: 7, distinct_id: "d" }],
    ["posthog.distinct_id_missing", { event: "e" }],
    [
      "posthog.distinct_id_conflict",
      { event: "e", distinct_id: "a", properties: { distinct_id: "b" } },
    ],
    ["posthog.distinct_id_not_scalar", { event: "e", distinct_id: { id: 1 } }],
    ["posthog.distinct_id_unsupported_type", { event: "e", distinct_id: true }],
    ["posthog.distinct_id_unsafe_integer", { event: "e", distinct_id: 2 ** 60 }],
    ["posthog.distinct_id_non_integer_number", { event: "e", distinct_id: 1.5 }],
    ["posthog.distinct_id_blank", { event: "e", distinct_id: "   " }],
    ["posthog.distinct_id_too_long", { event: "e", distinct_id: "x".repeat(201) }],
    ["posthog.distinct_id_invalid_characters", { event: "e", distinct_id: "a\u0000" }],
    ["posthog.distinct_id_blank", { event: "e", properties: { distinct_id: " " } }],
    ["posthog.properties_too_deep", { event: "e", distinct_id: "d", properties: nested(40) }],
    [
      "posthog.properties_too_large",
      { event: "e", distinct_id: "d", properties: { big: "x".repeat(JSON_MAX_BYTES) } },
    ],
    [
      // `{"value":…}` is one byte longer than `{"$set":…}`: a scalar $set at the limit overflows.
      "posthog.traits_too_large",
      {
        event: "$set",
        distinct_id: "d",
        properties: { $set: "x".repeat(JSON_MAX_BYTES - '{"$set":""}'.length) },
      },
    ],
    [
      // Nested one level deeper in context (os.name) than in properties ($os).
      "posthog.context_too_deep",
      { event: "e", distinct_id: "d", properties: { $os: nested(31) } },
    ],
    [
      "posthog.context_too_large",
      {
        event: "e",
        distinct_id: "d",
        properties: { $os: "x".repeat(JSON_MAX_BYTES - '{"$os":""}'.length) },
      },
    ],
  ];

  it.each(cases)("%s", async (reason, event) => {
    expect(await rejection(event)).toBe(reason);
  });

  it("covers every reachable code", () => {
    // traits is a subtree of the already-checked properties, so it can never be deeper.
    const unreachable = new Set(["posthog.traits_too_deep"]);
    const tested = new Set(cases.map(([reason]) => reason));
    for (const reason of POSTHOG_REJECT_REASONS) {
      if (!unreachable.has(reason)) expect(tested, reason).toContain(reason);
    }
  });

  it("reports the index of each rejected event", async () => {
    const result = await run([
      { event: "a", distinct_id: "d" },
      5,
      { event: "b" },
      { event: "c", distinct_id: "d" },
    ]);
    expect(result.rejected).toEqual([
      { index: 1, reason: "posthog.event_not_object" },
      { index: 2, reason: "posthog.distinct_id_missing" },
    ]);
    expect(result.events).toHaveLength(2);
  });
});

describe("row shape", () => {
  it("leaves NULL optional columns out instead of writing null", async () => {
    const row = await one({ event: "e" });
    expect(Object.values(row)).not.toContain(null);
    expect(row).toEqual({
      project_id: "proj_1",
      event_id: "u-1",
      received_at: "2026-11-29T12:00:00.000000Z",
      occurred_at: "2026-11-29T12:00:00.000000Z",
      time_basis: "received",
      event_kind: "track",
      event_name: "e",
      distinct_id: "d-1",
      distinct_id_kind: "unknown",
      platform: "unknown",
      properties: {},
      context: {},
      source_protocol: "posthog",
      normalization_version: 1,
    });
  });
});
