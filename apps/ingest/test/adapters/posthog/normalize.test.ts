// spec: 6.3.segment-posthog
// spec: 6.7.requirements
import { JSON_MAX_BYTES, NORMALIZATION_VERSION } from "@hapsu/core";
import type { EventsRow } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import { DEFAULT_PRIVACY } from "../../../src/adapters/hygiene.ts";
import { CONTEXT_KEY_PATHS } from "../../../src/adapters/posthog/context-keys.ts";
import {
  normalizePostHog,
  POSTHOG_REJECT_REASONS,
  SNAPSHOT_DISCARD_REASON,
} from "../../../src/adapters/posthog/normalize.ts";
import type { Geo, NormalizeResult, PrivacySettings } from "../../../src/adapters/types.ts";
import { expectSendable } from "./helpers.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.3.segment-posthog#event-id",
  "6.3.segment-posthog#event-kind-event-name",
  "6.3.segment-posthog#view-name",
  "6.3.segment-posthog#page-host-page-path-referrer-host",
  "6.3.segment-posthog#distinct-id-distinct-id-kind",
  "6.3.segment-posthog#user-id-anonymous-id",
  "6.3.segment-posthog#original-at-sent-at",
  "6.3.segment-posthog#session-id",
  "6.3.segment-posthog#platform-os-name-os-version-app-version",
  "6.3.segment-posthog#country-code",
  "6.3.segment-posthog#properties-traits",
  "6.3.segment-posthog#context",
  "6.3.segment-posthog#dropped-fields",
] as const;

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
  clientIp?: string | null;
  privacy?: Partial<PrivacySettings>;
}

async function run(events: unknown[], options: RunOptions = {}): Promise<NormalizeResult> {
  const result = await normalizePostHog(
    { events, sentAt: options.sentAt },
    {
      projectId: "proj_1",
      receivedAt: new Date(RECEIVED),
      geo: options.geo ?? null,
      clientIp: options.clientIp ?? null,
      privacy: { ...DEFAULT_PRIVACY, ...options.privacy },
    },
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
  it("6.3.segment-posthog#event-id uses the client uuid", async () => {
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
  ])("6.3.segment-posthog#event-kind-event-name %s → %s / %s", async (event, kind, name) => {
    const row = await one({ event });
    expect([row.event_kind, row.event_name]).toEqual([kind, name]);
  });
});

describe("view_name ← $screen_name", () => {
  it("6.3.segment-posthog#view-name $screen: view_name, removed from properties", async () => {
    const row = await one({ event: "$screen", properties: { $screen_name: "Home", tab: 1 } });
    expect(row.view_name).toBe("Home");
    expect(row.properties).toEqual({ tab: 1 });
    expect(row.context).toEqual({});
  });
  it("other events: context.hapsu.current_view_name, removed from properties", async () => {
    const row = await one({ event: "tap", properties: { $screen_name: "Home" } });
    expect(row.view_name).toBeUndefined();
    expect(row.context).toEqual({ hapsu: { current_view_name: "Home" } });
    expect(row.properties).toEqual({});
  });
  it("$pageview is not $screen: current_view_name", async () => {
    const row = await one({ event: "$pageview", properties: { $screen_name: "Home" } });
    expect(row.view_name).toBeUndefined();
    expect(row.context).toEqual({ hapsu: { current_view_name: "Home" } });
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
  it("6.3.segment-posthog#distinct-id-distinct-id-kind top-level distinct_id", async () => {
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
  it("6.3.segment-posthog#user-id-anonymous-id $identify: user, user_id = distinct_id, anonymous_id = $anon_distinct_id", async () => {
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
  it("$groupidentify with synthetic $<type>_<key> distinct_id sets distinct_id_kind = 'group'", async () => {
    const row = await one({
      event: "$groupidentify",
      distinct_id: "$company_acme",
      properties: {
        $group_type: "company",
        $group_key: "acme",
        $group_set: { name: "Acme" },
      },
    });
    expect([row.distinct_id_kind, row.user_id, row.anonymous_id]).toEqual([
      "group",
      undefined,
      undefined,
    ]);
  });
  it("$groupidentify with synthetic $<type>_<key> stays 'group' with NULL user_id/anonymous_id even if $is_identified is set", async () => {
    for (const flag of [true, false]) {
      const row = await one({
        event: "$groupidentify",
        distinct_id: "$company_acme",
        properties: {
          $group_type: "company",
          $group_key: "acme",
          $is_identified: flag,
        },
      });
      expect([row.distinct_id_kind, row.user_id, row.anonymous_id]).toEqual([
        "group",
        undefined,
        undefined,
      ]);
    }
  });
  it.each([
    [
      "real person distinct_id with $is_identified=true (PostHog JS)",
      "$groupidentify",
      "user-42",
      { $group_type: "company", $group_key: "acme", $is_identified: true },
      "user",
      "user-42",
      undefined,
    ],
    [
      "real person distinct_id with $is_identified=false",
      "$groupidentify",
      "anon-42",
      { $group_type: "company", $group_key: "acme", $is_identified: false },
      "anonymous",
      undefined,
      "anon-42",
    ],
    [
      "real person distinct_id without $is_identified (PostHog RN / Python UUID)",
      "$groupidentify",
      "4f222b6d-5a99-478c-b536-7b50889f5aec",
      { $group_type: "company", $group_key: "acme" },
      "unknown",
      undefined,
      undefined,
    ],
    [
      "empty $group_type does not match",
      "$groupidentify",
      "$_acme",
      { $group_type: "", $group_key: "acme" },
      "unknown",
      undefined,
      undefined,
    ],
    [
      "empty $group_key does not match",
      "$groupidentify",
      "$company_",
      { $group_type: "company", $group_key: "" },
      "unknown",
      undefined,
      undefined,
    ],
    [
      "non-string $group_type / $group_key does not match",
      "$groupidentify",
      "$company_42",
      { $group_type: "company", $group_key: 42 },
      "unknown",
      undefined,
      undefined,
    ],
    [
      "track event with colliding distinct_id '$company_acme' is NOT marked 'group'",
      "Order Completed",
      "$company_acme",
      { $group_type: "company", $group_key: "acme", $is_identified: true },
      "user",
      "$company_acme",
      undefined,
    ],
  ])(
    "distinct_id_kind non-synthetic group case: %s",
    async (_label, eventName, distinctId, props, kind, userId, anonId) => {
      const row = await one({ event: eventName, distinct_id: distinctId, properties: props });
      expect([row.distinct_id_kind, row.user_id, row.anonymous_id]).toEqual([kind, userId, anonId]);
    },
  );
});

describe("identity_edges", () => {
  it("$identify with a user-valued $anon_distinct_id (re-identify A -> B): anonymous_id and the identify edge keep the previous user", async () => {
    const result = await run([
      {
        event: "$identify",
        distinct_id: "user-77",
        uuid: "reid-1",
        properties: { ...RN_LIB, $anon_distinct_id: "user-42" },
      },
    ]);
    const row = result.events[0];
    expect([row?.distinct_id_kind, row?.user_id, row?.anonymous_id]).toEqual([
      "user",
      "user-77",
      "user-42",
    ]);
    expect(result.identityEdges).toEqual([
      {
        project_id: "proj_1",
        from_id: "user-42",
        to_id: "user-77",
        received_at: "2026-11-29T12:00:00.000000Z",
        occurred_at: "2026-11-29T12:00:00.000000Z",
        event_id: "reid-1",
        edge_type: "identify",
        source_protocol: "posthog",
        normalization_version: NORMALIZATION_VERSION,
      },
    ]);
  });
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
        normalization_version: NORMALIZATION_VERSION,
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

// spec: 6.3.identity-edges
describe("cookieless sentinel $posthog_cookieless (#252)", () => {
  const SENTINEL = "$posthog_cookieless";
  it("6.3.segment-posthog#user-id-anonymous-id $identify with $anon_distinct_id = sentinel: anonymous_id NULL, no edge", async () => {
    const result = await run([
      {
        event: "$identify",
        distinct_id: "user-1",
        properties: { $anon_distinct_id: SENTINEL, $cookieless_mode: true, $is_identified: true },
      },
    ]);
    const row = result.events[0] as EventsRow;
    expect([row.distinct_id, row.distinct_id_kind, row.user_id, row.anonymous_id]).toEqual([
      "user-1",
      "user",
      "user-1",
      undefined,
    ]);
    // The raw value stays in properties, as for every $identify.
    expect(row.properties.$anon_distinct_id).toBe(SENTINEL);
    expect(result.identityEdges).toEqual([]);
  });
  it("6.3.segment-posthog#user-id-anonymous-id the sentinel rule needs no $cookieless_mode flag", async () => {
    const result = await run([
      { event: "$identify", distinct_id: "user-1", properties: { $anon_distinct_id: SENTINEL } },
    ]);
    expect(result.events[0]?.anonymous_id).toBeUndefined();
    expect(result.identityEdges).toEqual([]);
  });
  it("6.3.segment-posthog#user-id-anonymous-id the match is exact: other $-prefixed or differently cased ids still link", async () => {
    const result = await run([
      {
        event: "$identify",
        distinct_id: "user-1",
        properties: { $anon_distinct_id: "$POSTHOG_COOKIELESS" },
      },
      {
        event: "$identify",
        distinct_id: "user-2",
        properties: { $anon_distinct_id: "$posthog_cookieless_x" },
      },
    ]);
    expect(result.identityEdges.map((e) => [e.from_id, e.to_id])).toEqual([
      ["$POSTHOG_COOKIELESS", "user-1"],
      ["$posthog_cookieless_x", "user-2"],
    ]);
  });
  it.each([
    ["alias = sentinel", { distinct_id: "user-1", properties: { alias: SENTINEL } }],
    ["distinct_id = sentinel", { distinct_id: SENTINEL, properties: { alias: "alias-1" } }],
  ])("$create_alias with %s: row kept, no edge", async (_label, event) => {
    const result = await run([{ event: "$create_alias", ...event }]);
    expect(result.events).toHaveLength(1);
    expect(result.identityEdges).toEqual([]);
  });
  it("$identify whose distinct_id is the sentinel: shared, no anonymous_id, no edge", async () => {
    const result = await run([
      { event: "$identify", distinct_id: SENTINEL, properties: { $anon_distinct_id: "anon-1" } },
    ]);
    const row = result.events[0] as EventsRow;
    expect([row.distinct_id_kind, row.user_id, row.anonymous_id]).toEqual([
      "shared",
      undefined,
      undefined,
    ]);
    expect(result.identityEdges).toEqual([]);
  });
  it.each([
    ["$is_identified = false", { $is_identified: false, $cookieless_mode: true }],
    ["$is_identified = true", { $is_identified: true }],
    ["no $is_identified", {}],
  ])(
    "6.3.segment-posthog#distinct-id-distinct-id-kind sentinel distinct_id (%s) is shared, user_id and anonymous_id NULL",
    async (_label, properties) => {
      const row = await one({ event: "$pageview", distinct_id: SENTINEL, properties });
      expect([row.distinct_id, row.distinct_id_kind, row.user_id, row.anonymous_id]).toEqual([
        SENTINEL,
        "shared",
        undefined,
        undefined,
      ]);
    },
  );
  it("6.3.segment-posthog#distinct-id-distinct-id-kind the $cookieless_mode flag stays in properties and is not needed", async () => {
    const flagged = await one({
      event: "$pageview",
      distinct_id: SENTINEL,
      properties: { $cookieless_mode: true },
    });
    expect(flagged.properties.$cookieless_mode).toBe(true);
    const plain = await one({ event: "custom", distinct_id: SENTINEL });
    expect(plain.distinct_id_kind).toBe("shared");
  });
  it("6.3.segment-posthog#distinct-id-distinct-id-kind only the exact sentinel is shared", async () => {
    for (const id of ["$POSTHOG_COOKIELESS", "$posthog_cookieless_x", "$mp_exempt_lookalike"]) {
      const row = await one({ event: "e", distinct_id: id, properties: { $is_identified: false } });
      expect(row.distinct_id_kind, id).toBe("anonymous");
    }
  });
  it("the Mixpanel exempt constant sent as a PostHog distinct_id is shared too", async () => {
    const row = await one({
      event: "e",
      distinct_id: "$mp_exempt",
      properties: { $is_identified: false },
    });
    expect([row.distinct_id_kind, row.anonymous_id]).toEqual(["shared", undefined]);
  });
  it("$groupidentify sent with the sentinel as distinct_id is shared, not a group actor", async () => {
    const result = await run([
      {
        event: "$groupidentify",
        distinct_id: SENTINEL,
        properties: { $group_type: "company", $group_key: "acme", $group_set: { name: "Acme" } },
      },
    ]);
    expect(result.events[0]?.distinct_id_kind).toBe("shared");
    expect(result.identityEdges).toEqual([]);
  });
});

describe("time: timestamp, batch sent_at, offset, $ignore_sent_at", () => {
  it("6.3.segment-posthog#original-at-sent-at timestamp + batch sent_at → corrected", async () => {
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
  ])("6.3.segment-posthog#session-id %j → %j (kept in properties)", async (value, expected) => {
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
      "posthog-js web on a phone: the library decides, the OS stays in os_name",
      { $lib: "web", $os: "iOS", $os_version: "18.1" },
      ["web", "ios", "18.1", undefined],
    ],
    [
      "posthog-js web on Android",
      { $lib: "web", $os: "Android" },
      ["web", "android", undefined, undefined],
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
  ])(
    "6.3.segment-posthog#platform-os-name-os-version-app-version %s",
    async (_name, properties, expected) => {
      const row = await one({ event: "e", properties });
      expect([row.platform, row.os_name, row.os_version, row.app_version]).toEqual(expected);
    },
  );
  it("sdk_name / sdk_version from $lib / $lib_version", async () => {
    const row = await one({ event: "e", properties: RN_LIB });
    expect([row.sdk_name, row.sdk_version]).toEqual(["posthog-react-native", "4.87.3"]);
  });
  it("direct HTTP call without $lib: sdk columns NULL", async () => {
    const row = await one({ event: "e" });
    expect([row.sdk_name, row.sdk_version]).toEqual([undefined, undefined]);
  });
});

describe("country_code / context.hapsu.geo: client SDK requests only", () => {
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
  ])("6.3.segment-posthog#country-code %s", async (_name, properties, geo, country, contextGeo) => {
    const row = await one({ event: "e", properties }, { geo });
    expect(row.country_code).toBe(country);
    expect(row.context.hapsu).toEqual(contextGeo && { geo: contextGeo });
  });
  it("no request.cf geo at all", async () => {
    const row = await one({ event: "e", properties: RN_LIB }, { geo: null });
    expect(row.country_code).toBeUndefined();
    expect(row.context.hapsu).toBeUndefined();
  });

  it("unlisted $lib mobile-payload fallback infers client, respects $geoip_disable, ignores User-Agent, and never overrides known server SDKs", async () => {
    const inferred = await one(
      {
        event: "e",
        properties: { $lib: "custom-mobile", $os: "iOS", $device_model: "iPhone16,2" },
      },
      { geo: SEOUL, clientIp: "198.51.100.9", privacy: { collectIp: true } },
    );
    expect(inferred.platform).toBe("ios");
    expect(inferred.country_code).toBe("KR");
    expect(inferred.context.ip).toBe("198.51.100.9");
    expect(inferred.context.hapsu).toEqual({
      geo: { region: "Seoul", city: "Seoul" },
      sender_inferred: true,
    });

    // $model also counts as device identity, and sender_inferred is stamped even when geo is null.
    const inferredNoGeo = await one(
      {
        event: "e",
        properties: { $lib: "custom-android", $os_name: "Android", $model: "Pixel 8" },
      },
      { geo: null },
    );
    expect(inferredNoGeo.platform).toBe("android");
    expect(inferredNoGeo.country_code).toBeUndefined();
    expect(inferredNoGeo.context.hapsu).toEqual({ sender_inferred: true });

    // $geoip_disable: true blocks mobile-payload client inference completely (no Geo, no sender_inferred, no request IP).
    const optedOut = await one(
      {
        event: "e",
        properties: {
          $lib: "custom-mobile",
          $os: "iOS",
          $device_id: "dev-1",
          $geoip_disable: true,
        },
      },
      { geo: SEOUL, clientIp: "198.51.100.9", privacy: { collectIp: true } },
    );
    expect(optedOut.country_code).toBeUndefined();
    expect(optedOut.context.ip).toBeUndefined();
    expect(optedOut.context.hapsu).toBeUndefined();

    // Non-string / blank device fields or User-Agent alone stay unknown.
    for (const props of [
      { $lib: "custom-mobile", $os: "iOS", $device_model: "   ", $device_id: 123 },
      { $lib: "custom-desktop", $os: "Linux", $device_model: "Workstation" },
      { $lib: "custom-ua", $raw_user_agent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1)" },
    ]) {
      const unknown = await one({ event: "e", properties: props }, { geo: SEOUL });
      expect(unknown.country_code).toBeUndefined();
      expect(unknown.context.hapsu).toBeUndefined();
    }

    // Known server SDK with spoofed mobile OS + device fields stays server.
    const spoofedServer = await one(
      {
        event: "e",
        properties: {
          ...PY_LIB,
          $os: "iOS",
          $os_version: "18.1",
          $app_version: "1.0.0",
          $device_model: "iPhone16,2",
          $device_id: "dev-spoof",
        },
      },
      { geo: SEOUL, clientIp: "198.51.100.9", privacy: { collectIp: true } },
    );
    expect(spoofedServer.platform).toBe("server");
    expect(spoofedServer.os_name).toBeUndefined();
    expect(spoofedServer.os_version).toBeUndefined();
    expect(spoofedServer.app_version).toBeUndefined();
    expect(spoofedServer.country_code).toBeUndefined();
    expect(spoofedServer.context.ip).toBeUndefined();
    expect(spoofedServer.context.hapsu).toBeUndefined();
  });

  it.each([
    ["string 'true'", "true"],
    ["string 'false'", "false"],
    ["number 1", 1],
    ["number 0", 0],
    ["null", null],
    ["empty object", {}],
    ["empty array", []],
    ["empty string", ""],
    ["boolean false", false],
  ])(
    "treats non-true $geoip_disable (%s) as not disabling Geo or mobile-payload client inference",
    async (_label, geoipDisableValue) => {
      const inferred = await one(
        {
          event: "app_opened",
          properties: {
            $lib: "custom-mobile",
            $os: "iOS",
            $device_model: "iPhone16,2",
            $geoip_disable: geoipDisableValue,
          },
        },
        { geo: SEOUL, clientIp: "198.51.100.9", privacy: { collectIp: true } },
      );
      expect(inferred.platform).toBe("ios");
      expect(inferred.country_code).toBe("KR");
      expect(inferred.context.ip).toBe("198.51.100.9");
      expect(inferred.context.hapsu).toEqual({
        geo: { region: "Seoul", city: "Seoul" },
        sender_inferred: true,
      });

      const explicit = await one(
        {
          event: "app_opened",
          properties: {
            ...RN_LIB,
            $os_name: "iOS",
            $geoip_disable: geoipDisableValue,
          },
        },
        { geo: SEOUL },
      );
      expect(explicit.country_code).toBe("KR");
      expect(explicit.context.hapsu).toEqual({ geo: { region: "Seoul", city: "Seoul" } });
    },
  );

  it.each([
    [
      "track with Geo, groups, device_class, and current_view_name",
      {
        event: "checkout_clicked",
        properties: {
          $lib: "custom-mobile",
          $os_name: "iOS",
          $device_model: "iPhone16,2",
          $device_type: "Mobile",
          $screen_name: "Checkout",
          $groups: { company: "acme", workspace: "ws-1" },
        },
      },
      SEOUL,
      {
        device_class: "Mobile",
        current_view_name: "Checkout",
        groups: { company: "acme", workspace: "ws-1" },
        geo: { region: "Seoul", city: "Seoul" },
        sender_inferred: true,
      },
      undefined,
    ],
    [
      "track without Geo preserves groups, device_class, current_view_name, and sender_inferred",
      {
        event: "checkout_clicked",
        properties: {
          $lib: "custom-mobile",
          $os: "Android",
          $device_id: "dev-android-1",
          $device_type: "Mobile",
          $screen_name: "Cart",
          $groups: { company: "acme" },
        },
      },
      null,
      {
        device_class: "Mobile",
        current_view_name: "Cart",
        groups: { company: "acme" },
        sender_inferred: true,
      },
      undefined,
    ],
    [
      "$screen moves $screen_name to view_name while keeping device_class, groups, geo, and sender_inferred",
      {
        event: "$screen",
        properties: {
          $lib: "custom-mobile",
          $os_name: "iPadOS",
          $model: "iPad14,1",
          $device_type: "Tablet",
          $screen_name: "Home",
          $groups: { company: "acme" },
        },
      },
      SEOUL,
      {
        device_class: "Tablet",
        groups: { company: "acme" },
        geo: { region: "Seoul", city: "Seoul" },
        sender_inferred: true,
      },
      "Home",
    ],
    [
      "$groupidentify preserves group_type alongside device_class, current_view_name, geo, and sender_inferred",
      {
        event: "$groupidentify",
        properties: {
          $lib: "custom-mobile",
          $os: "Android",
          $device_model: "Pixel 9",
          $device_type: "Mobile",
          $screen_name: "OrgSettings",
          $group_type: "company",
          $group_key: "acme",
        },
      },
      SEOUL,
      {
        device_class: "Mobile",
        current_view_name: "OrgSettings",
        group_type: "company",
        geo: { region: "Seoul", city: "Seoul" },
        sender_inferred: true,
      },
      undefined,
    ],
  ])(
    "coexistence of hapsu.sender_inferred with PostHog hapsu.* keys: %s",
    async (_label, event, geo, expectedHapsu, expectedViewName) => {
      const row = await one(event, { geo });
      expect(row.view_name).toBe(expectedViewName);
      expect(row.context.hapsu).toEqual(expectedHapsu);
    },
  );
});

const WEB = {
  $lib: "web",
  $current_url: "https://App.Example.com:8443/pricing/?plan=pro&email=a%40b.co#faq",
  $host: "app.example.com:8443",
  $pathname: "/pricing/",
  $referrer: "https://www.google.com/search?q=hapsu",
  $referring_domain: "www.google.com",
};

describe("page_host / page_path / referrer_host and context.page", () => {
  it("6.3.segment-posthog#page-host-page-path-referrer-host a page view: host and path without port, query or fragment; URLs move to context.page", async () => {
    const row = await one({ event: "$pageview", properties: { ...WEB, title: "Pricing" } });
    expect(row).toMatchObject({
      event_kind: "page",
      platform: "web",
      page_host: "app.example.com",
      page_path: "/pricing/",
      referrer_host: "www.google.com",
    });
    expect(row.view_name).toBeUndefined();
    expect(row.context.page).toEqual({
      url: WEB.$current_url,
      path: "/pricing/",
      referrer: WEB.$referrer,
      title: "Pricing",
    });
    // Moved, not copied. Keys without a documented path stay.
    expect(row.properties).toEqual({
      $host: "app.example.com:8443",
      $referring_domain: "www.google.com",
    });
  });

  it("title is the page's only on a page view; elsewhere it is the app's own property", async () => {
    const track = await one({ event: "article_read", properties: { title: "My article" } });
    expect(track.properties).toEqual({ title: "My article" });
    expect(track.context).toEqual({});
    const odd = await one({ event: "$pageview", properties: { title: 7 } });
    expect(odd.properties).toEqual({ title: 7 });
    expect(odd.context).toEqual({});
  });

  it("every event with a page gets the columns, not only page views", async () => {
    const row = await one({ event: "signup_clicked", properties: WEB });
    expect(row).toMatchObject({ event_kind: "track", page_host: "app.example.com" });
    expect(row.page_path).toBe("/pricing/");
  });

  it.each([
    ["URL only", { $current_url: "https://a.example.com/x/y?z=1" }, ["a.example.com", "/x/y"]],
    [
      "$host and $pathname only",
      { $host: "A.example.com:3000", $pathname: "/x" },
      ["a.example.com", "/x"],
    ],
    // The URL is the address: host and path come from it together.
    [
      "the URL's path wins over a $pathname that disagrees",
      { $current_url: "https://a.example.com/x", $pathname: "/y" },
      ["a.example.com", "/x"],
    ],
    [
      "one spelling per page: dot segments are resolved",
      { $current_url: "https://a.example.com/a/../x" },
      ["a.example.com", "/x"],
    ],
    ["a $pathname with a query string is cut", { $pathname: "/x?token=1#f" }, [undefined, "/x"]],
    ["an unparseable URL", { $current_url: "not a url" }, [undefined, undefined]],
    ["a relative path is not a path", { $pathname: "x/y" }, [undefined, undefined]],
    ["an IPv6 host keeps its brackets", { $current_url: "http://[::1]:3000/x" }, ["[::1]", "/x"]],
    [
      "a trailing dot is not a different host",
      { $host: "Example.com.:443" },
      ["example.com", undefined],
    ],
    ["non-string values", { $current_url: 1, $host: {}, $pathname: [] }, [undefined, undefined]],
  ])("page: %s", async (_name, properties, [host, path]) => {
    const row = await one({ event: "$pageview", properties });
    expect([row.page_host, row.page_path]).toEqual([host, path]);
  });

  it.each([
    ["$referring_domain", { $referring_domain: "News.Example.com" }, "news.example.com"],
    ["$referrer when there is no domain", { $referrer: "https://t.co/abc" }, "t.co"],
    [
      "an app referrer",
      { $referrer: "android-app://com.google.android.gm/" },
      "com.google.android.gm",
    ],
    ["direct", { $referrer: "$direct", $referring_domain: "$direct" }, undefined],
    ["none", {}, undefined],
    // The same host in another spelling: an internal move must not look like an external one.
    [
      "an IPv6 domain is compressed like the page's",
      { $referring_domain: "[2001:0db8:0:0:0:0:0:1]" },
      "[2001:db8::1]",
    ],
    ["a domain with a path is not a domain", { $referring_domain: "a.example.com/x" }, undefined],
  ])("referrer_host: %s", async (_name, properties, expected) => {
    const row = await one({ event: "$pageview", properties });
    expect(row.referrer_host).toBe(expected);
  });

  it("a direct visit keeps PostHog's marker in properties and writes no context.page", async () => {
    const row = await one({ event: "$pageview", properties: { $referrer: "$direct" } });
    expect(row.properties).toEqual({ $referrer: "$direct" });
    expect(row.context).toEqual({});
  });

  it("app and server events have no page columns", async () => {
    const row = await one({ event: "e", properties: RN_LIB });
    expect(row).not.toHaveProperty("page_host");
    expect(row).not.toHaveProperty("page_path");
    expect(row).not.toHaveProperty("referrer_host");
  });

  it("UTM properties move to context.campaign under Segment's names", async () => {
    const row = await one({
      event: "$pageview",
      properties: {
        utm_source: "newsletter",
        utm_medium: "email",
        utm_campaign: "launch",
        utm_term: "analytics",
        utm_content: "hero",
        utm_other: "kept",
      },
    });
    expect(row.context.campaign).toEqual({
      source: "newsletter",
      medium: "email",
      name: "launch",
      term: "analytics",
      content: "hero",
    });
    expect(row.properties).toEqual({ utm_other: "kept" });
  });

  it("h1: IDs still tell two page views at one instant apart by URL, campaign and groups", async () => {
    const at = { uuid: undefined, timestamp: "2026-11-29T11:00:00Z", event: "$pageview" };
    const id = async (properties: Record<string, unknown>) =>
      (await one({ ...at, properties })).event_id;
    const base = await id({ $current_url: "https://a.example.com/x" });
    expect(base).toMatch(/^h1:/);
    // A retry of the same event is the same event.
    expect(await id({ $current_url: "https://a.example.com/x" })).toBe(base);
    expect(await id({ $current_url: "https://a.example.com/y" })).not.toBe(base);
    expect(await id({ $current_url: "https://a.example.com/x", utm_source: "ad" })).not.toBe(base);
    expect(
      await id({ $current_url: "https://a.example.com/x", $groups: { company: "acme" } }),
    ).not.toBe(base);
    // Device keys were never part of the ID and still are not.
    expect(await id({ $current_url: "https://a.example.com/x", $os: "iOS" })).toBe(base);
  });
});

describe("groups", () => {
  it("$groups on any event moves to context.hapsu.groups, keyed by group type", async () => {
    const row = await one({
      event: "report_exported",
      properties: { $groups: { company: "42", workspace: "42" }, format: "csv" },
    });
    expect(row.context).toEqual({ hapsu: { groups: { company: "42", workspace: "42" } } });
    expect(row.properties).toEqual({ format: "csv" });
  });

  it("a $groups that is not an object stays in properties", async () => {
    const row = await one({ event: "e", properties: { $groups: "acme" } });
    expect(row.properties).toEqual({ $groups: "acme" });
    expect(row.context).toEqual({});
  });

  it("$groupidentify: key to context.groupId, type to hapsu.group_type, $group_set to traits", async () => {
    const row = await one({
      event: "$groupidentify",
      properties: { $group_type: "company", $group_key: 42, $group_set: { name: "Acme" } },
    });
    expect(row.event_kind).toBe("group");
    expect(row.context).toEqual({ groupId: "42", hapsu: { group_type: "company" } });
    expect(row.traits).toEqual({ name: "Acme" });
    expect(row.properties).toEqual({});
  });

  it("a group event never mixes user and group attributes: its own $set stays in properties", async () => {
    const row = await one({
      event: "$groupidentify",
      properties: { $group_key: "acme", $group_set: { name: "Acme" }, $set: { plan: "pro" } },
    });
    expect(row.traits).toEqual({ name: "Acme" });
    expect(row.properties).toEqual({ $set: { plan: "pro" } });
  });

  it("group keys on other events are properties, not the event's group", async () => {
    const row = await one({
      event: "e",
      properties: { $group_key: "acme", $group_type: "company", $group_set: { name: "Acme" } },
    });
    expect(row.context).toEqual({});
    expect(row.traits).toBeUndefined();
    expect(row.properties).toEqual({
      $group_key: "acme",
      $group_type: "company",
      $group_set: { name: "Acme" },
    });
  });

  it("an unusable $group_key stays in properties", async () => {
    const row = await one({ event: "$groupidentify", properties: { $group_key: { id: 1 } } });
    expect(row.context).toEqual({});
    expect(row.properties).toEqual({ $group_key: { id: 1 } });
  });
});

describe("privacy: IP addresses (PRIVACY_COLLECT_IP, off by default)", () => {
  it("6.3.segment-posthog#dropped-fields off: neither properties.$ip nor the request's address is stored", async () => {
    const row = await one(
      { event: "e", properties: { ...RN_LIB, $ip: "203.0.113.7", keep: 1 } },
      { clientIp: "198.51.100.9" },
    );
    expect(row.properties).toEqual({ keep: 1 });
    expect(JSON.stringify(row)).not.toMatch(/203\.0\.113\.7|198\.51\.100\.9/);
  });

  const on = { privacy: { collectIp: true }, clientIp: "198.51.100.9" };
  it.each([
    ["a client SDK: the request's address", RN_LIB, "198.51.100.9"],
    ["posthog-js: the request's address", { $lib: "web" }, "198.51.100.9"],
    ["the payload's $ip wins", { ...RN_LIB, $ip: "203.0.113.7" }, "203.0.113.7"],
    ["a server forwarding its user's address", { ...PY_LIB, $ip: "2001:db8::1" }, "2001:db8::1"],
    ["a server SDK's own address is never used", PY_LIB, undefined],
    ["an unknown sender's address is never used", { $lib: "my-http" }, undefined],
    ["a $ip that is not an address is dropped", { ...PY_LIB, $ip: "not an ip" }, undefined],
    ["hex words are not an address", { ...PY_LIB, $ip: "dead.beef" }, undefined],
    ["octets over 255 are not an address", { ...PY_LIB, $ip: "999.999.999.999" }, undefined],
    [
      "an invalid $ip does not displace the request's address",
      { ...RN_LIB, $ip: "999.1.1.1" },
      "198.51.100.9",
    ],
    ["an IPv4-mapped IPv6 address", { ...PY_LIB, $ip: "::ffff:192.0.2.1" }, "::ffff:192.0.2.1"],
    ["a $ip that is not text is dropped", { ...PY_LIB, $ip: { v: 4 } }, undefined],
  ])("on: %s", async (_name, properties, expected) => {
    const row = await one({ event: "e", properties }, on);
    expect(row.context.ip).toBe(expected);
    // Stored in context.ip only: never left in properties.
    expect(row.properties).not.toHaveProperty("$ip");
  });

  it("on, but the request's address is unknown: nothing stored", async () => {
    const row = await one({ event: "e", properties: RN_LIB }, { privacy: { collectIp: true } });
    expect(row.context).not.toHaveProperty("ip");
  });
});

describe("privacy: User-Agent (PRIVACY_COLLECT_USER_AGENT, on by default)", () => {
  const properties = { $raw_user_agent: "Mozilla/5.0 (X11)", $browser: "Chrome" };
  it("on: $raw_user_agent moves to context.userAgent", async () => {
    const row = await one({ event: "e", properties });
    expect(row.context).toEqual({ userAgent: "Mozilla/5.0 (X11)" });
    expect(row.properties).toEqual({ $browser: "Chrome" });
  });
  it("off: the string is stored nowhere; the parsed browser name stays", async () => {
    const row = await one({ event: "e", properties }, { privacy: { collectUserAgent: false } });
    expect(JSON.stringify(row)).not.toContain("Mozilla");
    expect(row.properties).toEqual({ $browser: "Chrome" });
  });
});

describe("privacy: every container posthog-js repeats a field in", () => {
  // The strictest settings. Each value below is one the SDK really puts there: current and
  // first-touch values in $set / $set_once, the page URL in each $web_vitals metric.
  const strict = { privacy: { collectIp: false, collectUserAgent: false, stripUrlQuery: true } };
  const url = "https://a.example.com/p?token=SECRET#frag";
  const event = {
    event: "$web_vitals",
    properties: {
      $current_url: url,
      $pathname: "/p?token=SECRET",
      $prev_pageview_pathname: "/q?token=SECRET",
      $session_entry_pathname: "/p?token=SECRET",
      $raw_user_agent: "Mozilla/5.0",
      $web_vitals_LCP_event: { $current_url: url, navigationURL: url, value: 1200 },
      $set: { $ip: "203.0.113.7", $raw_user_agent: "Mozilla/5.0", $current_url: url, plan: "pro" },
      $set_once: {
        $ip: "203.0.113.7",
        $raw_user_agent: "Mozilla/5.0",
        $initial_raw_user_agent: "Mozilla/5.0",
        $initial_current_url: url,
        $initial_pathname: "/p?token=SECRET",
      },
    },
  };

  it("nothing the settings forbid is stored anywhere in the row", async () => {
    const row = await one(event, strict);
    expect(JSON.stringify(row)).not.toMatch(/SECRET|#frag|\?|203\.0\.113\.7|Mozilla/);
    expect(row.traits).toEqual({ $current_url: "https://a.example.com/p", plan: "pro" });
    expect(row.properties).toEqual({
      $prev_pageview_pathname: "/q",
      $session_entry_pathname: "/p",
      $web_vitals_LCP_event: {
        $current_url: "https://a.example.com/p",
        navigationURL: "https://a.example.com/p",
        value: 1200,
      },
      $set_once: { $initial_current_url: "https://a.example.com/p", $initial_pathname: "/p" },
    });
    expect(row.context).toEqual({ page: { url: "https://a.example.com/p", path: "/p" } });
    expect(row).toMatchObject({ page_host: "a.example.com", page_path: "/p" });
  });

  it("an IP address is dropped from $set and $set_once whatever the settings are", async () => {
    const row = await one(event, { privacy: { collectIp: true } });
    expect(JSON.stringify([row.properties, row.traits])).not.toContain("203.0.113.7");
  });

  it("the same event gets the same ID under any settings", async () => {
    const timed = { ...event, uuid: undefined, timestamp: "2026-11-29T11:00:00Z" };
    const loose = await one(timed);
    expect(loose.event_id).toMatch(/^h1:/);
    for (const collectIp of [false, true]) {
      for (const collectUserAgent of [false, true]) {
        for (const stripUrlQuery of [false, true]) {
          const privacy = { collectIp, collectUserAgent, stripUrlQuery };
          expect((await one(timed, { privacy, clientIp: "198.51.100.9" })).event_id).toBe(
            loose.event_id,
          );
        }
      }
    }
  });

  it("$$heatmap: the page URLs that key $heatmap_data lose their query; pages that become one share their points", async () => {
    const heatmap = {
      event: "$$heatmap",
      properties: {
        $heatmap_data: {
          "https://a.example.com/p?token=SECRET": [{ x: 1, y: 2, type: "click" }],
          "https://a.example.com/p?token=OTHER#frag": [{ x: 3, y: 4, type: "click" }],
          "https://a.example.com/q": [{ x: 5, y: 6, type: "rageclick" }],
        },
      },
    };
    const kept = await one(heatmap);
    expect(Object.keys(kept.properties.$heatmap_data as object)).toHaveLength(3);
    const row = await one(heatmap, strict);
    expect(JSON.stringify(row)).not.toMatch(/SECRET|OTHER|#frag|\?/);
    expect(row.properties.$heatmap_data).toEqual({
      "https://a.example.com/p": [
        { x: 1, y: 2, type: "click" },
        { x: 3, y: 4, type: "click" },
      ],
      "https://a.example.com/q": [{ x: 5, y: 6, type: "rageclick" }],
    });
  });

  it("$$heatmap: only arrays of points are heatmap data, so the result does not depend on key order", async () => {
    const buckets: [string, unknown][] = [
      ["https://a.example.com/p?v=1", [1]],
      ["https://a.example.com/p?v=2", { bad: true }],
      ["https://a.example.com/p?v=3", [3]],
      ["https://a.example.com/__proto__?v=4", [4]],
    ];
    const data = async (entries: [string, unknown][]) =>
      (
        await one(
          { event: "$$heatmap", properties: { $heatmap_data: Object.fromEntries(entries) } },
          strict,
        )
      ).properties.$heatmap_data as Record<string, unknown>;
    const forward = await data(buckets);
    const reversed = await data([...buckets].reverse());
    expect(forward["https://a.example.com/p"]).toEqual([1, 3]);
    expect(new Set(reversed["https://a.example.com/p"] as unknown[])).toEqual(new Set([1, 3]));
    expect(Object.keys(forward).sort()).toEqual([
      "https://a.example.com/__proto__",
      "https://a.example.com/p",
    ]);
    expect(Object.getPrototypeOf(forward)).toBe(Object.prototype);
  });

  it("$$heatmap: large point arrays under the 256 KB JSON limit do not overflow the call stack", async () => {
    const points = Array.from({ length: 130_000 }, () => 0);
    const row = await one(
      {
        event: "$$heatmap",
        properties: { $heatmap_data: { "https://a.example.com/p?token=SECRET": points } },
      },
      strict,
    );
    const stripped = row.properties.$heatmap_data as Record<string, unknown[]>;
    expect(Object.keys(stripped)).toEqual(["https://a.example.com/p"]);
    expect(stripped["https://a.example.com/p"]).toHaveLength(130_000);
  });

  it("a value under a URL key that is not a string cannot be a URL: it is removed, not kept unexamined", async () => {
    const row = await one(
      { event: "e", properties: { $session_entry_url: [{ $ip: "203.0.113.7" }], keep: 1 } },
      strict,
    );
    expect(row.properties).toEqual({ keep: 1 });
    // Without the setting the value is the app's business.
    const loose = await one({ event: "e", properties: { $session_entry_url: [1], keep: 1 } });
    expect(loose.properties).toEqual({ $session_entry_url: [1], keep: 1 });
  });

  it("the settings name SDK fields: an app's own properties are left alone", async () => {
    const app = {
      details: { navigationURL: "https://x.example.com/?a=1", url: "https://x.example.com/?b=2" },
      // SDK key names, but not where the SDK puts them: only the named containers are covered.
      nested: { $current_url: "https://x.example.com/?c=3", ip: "203.0.113.7" },
      link: "https://x.example.com/?d=4",
    };
    const row = await one({ event: "link_clicked", properties: app }, strict);
    expect(row.properties).toEqual(app);
  });

  it("$web_vitals metric keys are covered on that event only", async () => {
    const properties = { $web_vitals_LCP_event: { navigationURL: "https://x.example.com/?a=1" } };
    const row = await one({ event: "my_event", properties }, strict);
    expect(row.properties).toEqual(properties);
  });
});

describe("h1: event IDs and stored data are independent", () => {
  const at = { uuid: undefined, timestamp: "2026-11-29T11:00:00Z" };
  it("no property name can stand in for what the event is about", async () => {
    const id = async (properties: Record<string, unknown>) =>
      (await one({ ...at, event: "$pageview", properties })).event_id;
    const base = await id({ $current_url: "https://a.example.com/x" });
    // Properties named like the hash envelope's own keys are just properties.
    expect(await id({ $current_url: "https://a.example.com/x", about: 1 })).not.toBe(base);
    expect(await id({ about: { $current_url: "https://a.example.com/x" } })).not.toBe(base);
    expect(await id({ $current_url: "https://a.example.com/x", "hapsu:about": 1 })).not.toBe(
      await id({ $current_url: "https://a.example.com/x", "hapsu:about": 2 }),
    );
  });
});

describe("privacy: URL query strings (PRIVACY_STRIP_URL_QUERY, off by default)", () => {
  const url = "https://a.example.com/reset?token=SECRET&utm_source=mail#frag";
  const event = {
    event: "$pageview",
    uuid: undefined,
    timestamp: "2026-11-29T11:00:00Z",
    properties: {
      $current_url: url,
      $pathname: "/reset",
      $referrer: "https://r.example.com/out?email=SECRET",
      $session_entry_url: url,
      $session_entry_referrer: "https://r.example.com/out?email=SECRET",
      utm_source: "mail",
      $set: { $current_url: url, plan: "pro" },
      $set_once: { $initial_current_url: url, $initial_referrer: "$direct" },
    },
  };
  const strip = { privacy: { stripUrlQuery: true } };

  it("off: URLs are kept whole", async () => {
    const row = await one(event);
    expect(row.context.page).toMatchObject({ url });
    expect(JSON.stringify(row)).toContain("SECRET");
  });

  it("on: every URL-bearing field loses its query and fragment; hosts, paths and UTM stay", async () => {
    const row = await one(event, strip);
    expect(JSON.stringify(row)).not.toMatch(/SECRET|#frag|\?/);
    expect(row.context.page).toEqual({
      url: "https://a.example.com/reset",
      path: "/reset",
      referrer: "https://r.example.com/out",
    });
    expect(row.context.campaign).toEqual({ source: "mail" });
    expect(row.traits).toEqual({ $current_url: "https://a.example.com/reset", plan: "pro" });
    expect(row.properties).toEqual({
      $session_entry_url: "https://a.example.com/reset",
      $session_entry_referrer: "https://r.example.com/out",
      $set_once: {
        $initial_current_url: "https://a.example.com/reset",
        $initial_referrer: "$direct",
      },
    });
    expect(row).toMatchObject({
      page_host: "a.example.com",
      page_path: "/reset",
      referrer_host: "r.example.com",
    });
  });

  it("the setting never changes an event ID", async () => {
    const kept = await one(event);
    const stripped = await one(event, strip);
    expect(kept.event_id).toMatch(/^h1:/);
    expect(stripped.event_id).toBe(kept.event_id);
  });

  it("an app's own URL property is not touched", async () => {
    const row = await one(
      { event: "e", properties: { link: "https://x.example.com/?a=1" } },
      strip,
    );
    expect(row.properties).toEqual({ link: "https://x.example.com/?a=1" });
  });
});

describe("properties / traits", () => {
  it("6.3.segment-posthog#properties-traits $set moves to traits; $set_once and $unset stay", async () => {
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
  ["$device_type", { hapsu: { device_class: "v" } }],
  ["$device_manufacturer", { device: { manufacturer: "v" } }],
  ["$device_model", { device: { model: "v" } }],
  ["$device_name", { device: { name: "v" } }],
  ["$locale", { locale: "v" }],
  ["$timezone", { timezone: "v" }],
  ["$screen_width", { screen: { width: "v" } }],
  ["$screen_height", { screen: { height: "v" } }],
  ["$screen_density", { screen: { density: "v" } }],
  ["$raw_user_agent", { userAgent: "v" }],
  ["$lib", { library: { name: "v" } }],
  ["$lib_version", { library: { version: "v" } }],
];

describe("context: allowlisted $ keys move to Segment paths", () => {
  it("the source table has exactly the keys tested here", () => {
    expect(CONTEXT_KEY_PATHS.map(([key]) => key).sort()).toEqual(
      ALLOWLIST.map(([key]) => key).sort(),
    );
  });
  it.each(ALLOWLIST)("6.3.segment-posthog#context %s", async (key, context) => {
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
  it("6.3.segment-posthog#dropped-fields is discarded on receipt and counted, without touching the rest", async () => {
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
      normalization_version: NORMALIZATION_VERSION,
    });
  });
});
