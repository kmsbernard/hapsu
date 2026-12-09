// spec: 6.3.mixpanel
// spec: 6.3.models
// spec: 6.2.common.1
import {
  deterministicIdInput,
  JSON_MAX_BYTES,
  MEANINGLESS_IDS,
  NORMALIZATION_VERSION,
} from "@hapsu/core";
import { buildScenario, CI_PERSONS, deliver, QUALITY_RENDERERS } from "@hapsu/harness/quality";
import { describe, expect, it } from "vitest";
import resentEvidence from "../../../../../harness/protocols/mixpanel/results/resent-verification.json" with {
  type: "json",
};
import { DEFAULT_PRIVACY } from "../../../src/adapters/hygiene.ts";
import {
  CLIENT_LIBS,
  classifyMixpanelLib,
  MIXPANEL_REJECT_REASONS,
  type MixpanelPayload,
  type MixpanelRouteKind,
  normalizeMixpanel,
  parseMixpanelBody,
  SERVER_LIBS,
} from "../../../src/adapters/mixpanel/index.ts";
import type { Geo, NormalizeContext, PrivacySettings } from "../../../src/adapters/types.ts";
import { expectSendable } from "../posthog/helpers.ts";

const RECEIVED = new Date("2026-12-09T12:00:00.000Z");
const RECEIVED_SEC = RECEIVED.getTime() / 1000;
const RECEIVED_MS = RECEIVED.getTime();
const SEOUL: Geo = { country: "KR", region: "Seoul", city: "Seoul" };

async function run(
  routeKind: MixpanelRouteKind,
  records: readonly unknown[],
  options: {
    disableRequestGeo?: boolean;
    geo?: Geo | null;
    clientIp?: string | null;
    privacy?: PrivacySettings;
    tokenStatuses?: readonly ("ok" | "missing" | "mismatch")[];
  } = {},
) {
  const payload: MixpanelPayload = {
    routeKind,
    records: records.map((record, i) => ({
      record,
      tokenStatus: options.tokenStatuses?.[i] ?? "ok",
    })),
    verbose: false,
    disableRequestGeo: options.disableRequestGeo ?? false,
  };
  const ctx: NormalizeContext = {
    projectId: "proj_mp",
    receivedAt: RECEIVED,
    geo: options.geo === undefined ? SEOUL : options.geo,
    clientIp: options.clientIp ?? "198.51.100.42",
    privacy: options.privacy ?? DEFAULT_PRIVACY,
  };
  const result = await normalizeMixpanel(payload, ctx);
  expectSendable(result);
  return result;
}

describe("6.3.mixpanel row: event_kind / event_name", () => {
  it("maps /track special events and regular track events, quarantining missing/empty/non-string event", async () => {
    const res = await run("track", [
      { event: "$identify", properties: { distinct_id: "u1", time: RECEIVED_SEC } },
      {
        event: "$create_alias",
        properties: { distinct_id: "u1", alias: "u2", time: RECEIVED_SEC },
      },
      { event: "$mp_web_page_view", properties: { distinct_id: "u1", time: RECEIVED_SEC } },
      { event: "$mp_page_view", properties: { distinct_id: "u1", time: RECEIVED_SEC } },
      { event: "$ae_first_open", properties: { distinct_id: "u1", time: RECEIVED_SEC } },
      { event: "$merge", properties: { distinct_id: "u1", time: RECEIVED_SEC } },
      { event: "Order Completed", properties: { distinct_id: "u1", time: RECEIVED_SEC } },
      { event: "", properties: { distinct_id: "u1" } },
      { event: "   ", properties: { distinct_id: "u1" } },
      { event: 123, properties: { distinct_id: "u1" } },
      { properties: { distinct_id: "u1" } },
    ]);

    expect(res.events.map((e) => [e.event_kind, e.event_name])).toEqual([
      ["identify", "$identify"],
      ["alias", "$create_alias"],
      ["page", "$pageview"],
      ["screen", "$screen"],
      ["track", "$ae_first_open"],
      ["track", "$merge"],
      ["track", "Order Completed"],
    ]);
    expect(res.rejected).toEqual([
      { index: 7, reason: MIXPANEL_REJECT_REASONS.eventNameMissing },
      { index: 8, reason: MIXPANEL_REJECT_REASONS.eventNameMissing },
      { index: 9, reason: MIXPANEL_REJECT_REASONS.eventNameInvalid },
      { index: 10, reason: MIXPANEL_REJECT_REASONS.eventNameMissing },
    ]);
  });

  it("maps /engage to identify/$identify and /groups to group/$groupidentify", async () => {
    const engage = await run("engage", [{ $distinct_id: "u1", $set: { plan: "pro" } }]);
    expect(engage.events[0]?.event_kind).toBe("identify");
    expect(engage.events[0]?.event_name).toBe("$identify");

    const groups = await run("groups", [
      { $group_key: "company", $group_id: "acme", $set: { seats: 10 } },
    ]);
    expect(groups.events[0]?.event_kind).toBe("group");
    expect(groups.events[0]?.event_name).toBe("$groupidentify");
  });
});

describe("6.3.mixpanel row: event_id & h1: hash input about (spec 6.3.models)", () => {
  it("uses $insert_id verbatim (c1: if >128 chars), else h1: when time is usable, else r1:", async () => {
    const longId = "x".repeat(129);
    const res = await run("track", [
      {
        event: "purchase",
        properties: { distinct_id: "u1", time: RECEIVED_SEC, $insert_id: "ins-123" },
      },
      {
        event: "purchase",
        properties: { distinct_id: "u1", time: RECEIVED_SEC, $insert_id: longId },
      },
      {
        event: "purchase",
        properties: { distinct_id: "u1", time: RECEIVED_MS },
      },
      {
        event: "purchase",
        properties: { distinct_id: "u1" },
      },
    ]);

    expect(res.events[0]?.event_id).toBe("ins-123");
    expect(res.events[0]?.properties.$insert_id).toBe("ins-123");
    expect(res.events[1]?.event_id).toMatch(/^c1:[0-9a-f]{64}$/);
    expect(res.events[2]?.event_id).toMatch(/^h1:[0-9a-f]{64}$/);
    expect(res.events[3]?.event_id).toMatch(/^r1:[0-9a-f-]{36}$/);
  });

  it("uses String(n) as h1: hash time input and ignores $mp_metadata.$mp_event_id", async () => {
    const floatSec = 1796817599.3379872;
    const base = {
      event: "click",
      $mp_metadata: { $mp_event_id: "011215502d41a181" },
      properties: { distinct_id: "u1", time: floatSec, button: "buy" },
    };
    const sameDifferentMeta = {
      event: "click",
      $mp_metadata: { $mp_event_id: "ffffffffffffffff" },
      properties: { distinct_id: "u1", time: floatSec, button: "buy" },
    };
    const res = await run("track", [base, sameDifferentMeta]);
    expect(res.events[0]?.event_id).toBe(res.events[1]?.event_id);
    expect(res.events[0]?.event_id).toMatch(/^h1:/);

    // Verify exact hash input uses String(floatSec).
    const expectedInput = deterministicIdInput({
      projectId: "proj_mp",
      sourceProtocol: "mixpanel",
      distinctId: "u1",
      eventKind: "track",
      rawEventName: "click",
      hashTimestamp: String(floatSec),
      properties: { button: "buy" },
      traits: null,
      about: {},
    });
    expect(expectedInput).toContain(`"original_at":"${String(floatSec)}"`);
  });

  it("distinguishes h1: hashes via about keys on /track, /engage, and /groups", async () => {
    const trackPages = await run("track", [
      {
        event: "$mp_web_page_view",
        properties: {
          distinct_id: "u1",
          time: RECEIVED_SEC,
          $current_url: "https://example.test/a",
          utm_source: "google",
          $device_id: "dev-1",
          $user_id: "u1",
        },
      },
      {
        event: "$mp_web_page_view",
        properties: {
          distinct_id: "u1",
          time: RECEIVED_SEC,
          $current_url: "https://example.test/b",
          utm_source: "google",
          $device_id: "dev-1",
          $user_id: "u1",
        },
      },
    ]);
    expect(trackPages.events[0]?.event_id).not.toBe(trackPages.events[1]?.event_id);

    const engageDiffDevice = await run("engage", [
      { $distinct_id: "u1", $time: RECEIVED_SEC, $device_id: "dev-1", $set: { plan: "pro" } },
      { $distinct_id: "u1", $time: RECEIVED_SEC, $device_id: "dev-2", $set: { plan: "pro" } },
      { $distinct_id: "u1", $set: { plan: "pro" } },
    ]);
    expect(engageDiffDevice.events[0]?.event_id).toMatch(/^h1:/);
    expect(engageDiffDevice.events[1]?.event_id).toMatch(/^h1:/);
    expect(engageDiffDevice.events[0]?.event_id).not.toBe(engageDiffDevice.events[1]?.event_id);
    // Web /engage without $time gets r1:
    expect(engageDiffDevice.events[2]?.event_id).toMatch(/^r1:/);

    const groupsDiff = await run("groups", [
      { $group_key: "company", $group_id: "acme", $time: RECEIVED_SEC, $set: { seats: 5 } },
      { $group_key: "company", $group_id: "beta", $time: RECEIVED_SEC, $set: { seats: 5 } },
      { $group_key: "company", $group_id: "acme", $set: { seats: 5 } },
    ]);
    expect(groupsDiff.events[0]?.event_id).toMatch(/^h1:/);
    expect(groupsDiff.events[0]?.event_id).not.toBe(groupsDiff.events[1]?.event_id);
    expect(groupsDiff.events[2]?.event_id).toMatch(/^r1:/);
  });
});

describe("6.3.mixpanel row: original_at / sent_at", () => {
  it("handles Unix seconds (truncated to us), Unix ms, ISO 8601, absent, invalid, and 30d/5m bounds", async () => {
    const thirtyOneDaysAgo = RECEIVED_SEC - 31 * 86_400;
    const tenMinFuture = RECEIVED_SEC + 600;
    const res = await run("track", [
      // Float seconds truncated (not rounded) to microseconds: .3379877 → .337987
      { event: "sec", properties: { distinct_id: "u1", time: 1796817590.3379877 } },
      // Integer milliseconds
      { event: "ms", properties: { distinct_id: "u1", time: RECEIVED_MS - 5000 } },
      // ISO 8601 string
      { event: "iso", properties: { distinct_id: "u1", time: "2026-12-09T11:59:00.123456Z" } },
      // Absent
      { event: "absent", properties: { distinct_id: "u1" } },
      // Out-of-range number (1970) and non-date string → invalid, NOT quarantined
      { event: "old_num", properties: { distinct_id: "u1", time: 100 } },
      { event: "bad_str", properties: { distinct_id: "u1", time: "not-a-date" } },
      // Bounds: > 30d past → reset_past, > 5m future → reset_future
      { event: "past", properties: { distinct_id: "u1", time: thirtyOneDaysAgo } },
      { event: "future", properties: { distinct_id: "u1", time: tenMinFuture } },
    ]);

    expect(res.rejected).toEqual([]);
    expect(res.events).toHaveLength(8);
    // sent_at is always NULL (absent after compact).
    for (const row of res.events) {
      expect(row.sent_at).toBeUndefined();
    }
    expect(res.events[0]?.original_at).toBe("2026-12-09T11:59:50.337987Z");
    expect(res.events[0]?.time_basis).toBe("client");
    expect(res.events[1]?.original_at).toBe("2026-12-09T11:59:55.000000Z");
    expect(res.events[1]?.time_basis).toBe("client");
    expect(res.events[2]?.original_at).toBe("2026-12-09T11:59:00.123456Z");
    expect(res.events[2]?.time_basis).toBe("client");
    expect(res.events[3]?.original_at).toBeUndefined();
    expect(res.events[3]?.time_basis).toBe("received");
    expect(res.events[4]?.original_at).toBeUndefined();
    expect(res.events[4]?.time_basis).toBe("invalid");
    expect(res.events[5]?.original_at).toBeUndefined();
    expect(res.events[5]?.time_basis).toBe("invalid");
    expect(res.events[6]?.time_basis).toBe("reset_past");
    expect(res.events[6]?.occurred_at).toBe("2026-12-09T12:00:00.000000Z");
    expect(res.events[7]?.time_basis).toBe("reset_future");
    expect(res.events[7]?.occurred_at).toBe("2026-12-09T12:00:00.000000Z");
  });
});

describe("6.3.mixpanel rows: distinct_id, distinct_id_kind, user_id, anonymous_id, identity_edges (spec 6.3.models)", () => {
  it("resolves /track distinct_id fallback order and placeholders, quarantining unresolvable or invalid IDs", async () => {
    const res = await run("track", [
      // 0: explicit distinct_id ($device:)
      {
        event: "e",
        properties: { distinct_id: "$device:d1", $device_id: "d1", time: RECEIVED_SEC },
      },
      // 1: empty distinct_id → fallback to $user_id
      {
        event: "e",
        properties: {
          distinct_id: "",
          $user_id: "u-only",
          $device_id: "d2",
          mp_lib: "python",
          time: RECEIVED_SEC,
        },
      },
      // 2: empty distinct_id on $identify → fallback to $identified_id
      {
        event: "$identify",
        properties: {
          $identified_id: "u-ident",
          $anon_distinct_id: "$device:d3",
          time: RECEIVED_SEC,
        },
      },
      // 3: empty distinct_id → fallback to $device:<$device_id>
      {
        event: "e",
        properties: { $device_id: "d4", time: RECEIVED_SEC },
      },
      // 4: placeholder $device_id counts as absent in fallback → quarantined
      {
        event: "e",
        properties: { $device_id: "guest", time: RECEIVED_SEC },
      },
      // 5: $identify with $device: distinct_id → user_id NULL, distinct_id_kind anonymous, no edge
      {
        event: "$identify",
        properties: {
          distinct_id: "$device:d5",
          $anon_distinct_id: "$device:d0",
          time: RECEIVED_SEC,
        },
      },
      // 6: invalid $anon_distinct_id on $identify → quarantined
      {
        event: "$identify",
        properties: { distinct_id: "u6", $anon_distinct_id: "bad\u0000id", time: RECEIVED_SEC },
      },
      // 7: invalid alias on $create_alias → quarantined
      {
        event: "$create_alias",
        properties: { distinct_id: "u7", alias: { bad: true }, time: RECEIVED_SEC },
      },
      // 8: $anon_distinct_id on non-identify is an ordinary property (does not quarantine)
      {
        event: "regular",
        properties: { distinct_id: "u8", $anon_distinct_id: { arbitrary: 1 }, time: RECEIVED_SEC },
      },
    ]);

    expect(res.rejected.map((r) => [r.index, r.reason])).toEqual([
      [4, MIXPANEL_REJECT_REASONS.missingDistinctId],
      [6, "mixpanel.invalid_anon_id.invalid_characters"],
      [7, "mixpanel.invalid_alias.not_scalar"],
    ]);

    expect(res.events[0]).toMatchObject({
      distinct_id: "$device:d1",
      distinct_id_kind: "anonymous",
      anonymous_id: "$device:d1",
    });
    expect(res.events[0]?.user_id).toBeUndefined();

    // Index 1: Python server with $user_id + $device_id → user kind + observed edge!
    expect(res.events[1]).toMatchObject({
      distinct_id: "u-only",
      distinct_id_kind: "user",
      user_id: "u-only",
      anonymous_id: "$device:d2",
    });

    // Index 2: $identify via $identified_id → user kind + identify edge!
    expect(res.events[2]).toMatchObject({
      distinct_id: "u-ident",
      distinct_id_kind: "user",
      user_id: "u-ident",
      anonymous_id: "$device:d3",
    });

    // Index 3: fallback to $device:d4
    expect(res.events[3]).toMatchObject({
      distinct_id: "$device:d4",
      distinct_id_kind: "anonymous",
      anonymous_id: "$device:d4",
    });

    // Index 5: $identify with $device: distinct_id
    expect(res.events[4]).toMatchObject({
      distinct_id: "$device:d5",
      distinct_id_kind: "anonymous",
      anonymous_id: "$device:d0",
    });
    expect(res.events[4]?.user_id).toBeUndefined();

    // Edges: observed from index 1, identify from index 2, none from index 5
    expect(res.identityEdges).toHaveLength(2);
    expect(res.identityEdges[0]).toMatchObject({
      from_id: "$device:d2",
      to_id: "u-only",
      edge_type: "observed",
      source_protocol: "mixpanel",
    });
    expect(res.identityEdges[1]).toMatchObject({
      from_id: "$device:d3",
      to_id: "u-ident",
      edge_type: "identify",
      source_protocol: "mixpanel",
    });
  });

  it("ignores non-$device: $anon_distinct_id for client/unknown senders but accepts it for known server senders", async () => {
    const res = await run("track", [
      // Client switching account A → B: must NOT set anonymous_id or emit edge
      {
        event: "$identify",
        properties: {
          distinct_id: "user-B",
          $anon_distinct_id: "user-A",
          mp_lib: "web",
          time: RECEIVED_SEC,
        },
      },
      // Unknown sender (e.g. web with property_blacklist removing mp_lib): same rule
      {
        event: "$identify",
        properties: {
          distinct_id: "user-B",
          $anon_id: "user-A",
          time: RECEIVED_SEC,
        },
      },
      // Known server sender (python): non-$device: $anon_id IS accepted and emits identify edge
      {
        event: "$identify",
        properties: {
          distinct_id: "user-B",
          $anon_id: "srv-anon-1",
          mp_lib: "python",
          time: RECEIVED_SEC,
        },
      },
      // Placeholder after $device: prefix ($device:guest) is ignored even for known servers
      {
        event: "$identify",
        properties: {
          distinct_id: "user-C",
          $anon_distinct_id: "$device:guest",
          mp_lib: "python",
          time: RECEIVED_SEC,
        },
      },
    ]);

    expect(res.events[0]?.anonymous_id).toBeUndefined();
    expect(res.events[1]?.anonymous_id).toBeUndefined();
    expect(res.events[2]?.anonymous_id).toBe("srv-anon-1");
    expect(res.events[3]?.anonymous_id).toBeUndefined();
    expect(res.identityEdges).toHaveLength(1);
    expect(res.identityEdges[0]).toMatchObject({
      from_id: "srv-anon-1",
      to_id: "user-B",
      edge_type: "identify",
    });
  });

  it("drops every placeholder $device_id value and emits Mixpanel alias edges in existing → alias direction", async () => {
    for (const placeholder of MEANINGLESS_IDS.filter((v) => v.length > 0)) {
      const r = await run("track", [
        {
          event: "e",
          properties: { distinct_id: "u1", $device_id: placeholder, time: RECEIVED_SEC },
        },
      ]);
      expect(r.events[0]?.anonymous_id, `placeholder "${placeholder}"`).toBeUndefined();
    }

    const aliasRes = await run("track", [
      {
        event: "$create_alias",
        properties: {
          distinct_id: "$device:dev-1",
          alias: "acct-1",
          mp_lib: "web",
          time: RECEIVED_SEC,
        },
      },
    ]);
    expect(aliasRes.events[0]?.properties.alias).toBe("acct-1");
    expect(aliasRes.identityEdges).toHaveLength(1);
    expect(aliasRes.identityEdges[0]).toMatchObject({
      from_id: "$device:dev-1",
      to_id: "acct-1",
      edge_type: "alias",
    });
  });

  it("never emits identity edges for /engage or /groups and uses compact JSON synthetic group IDs", async () => {
    const engage = await run("engage", [
      { $distinct_id: "u1", $user_id: "u1", $device_id: "dev-1", $set: { plan: "pro" } },
      { $distinct_id: "$device:dev-1", $user_id: "u1", $device_id: "dev-1", $set_once: { a: 1 } },
      { $user_id: "u-fallback", $set: { b: 2 } },
      { $device_id: "dev-fallback", $set: { c: 3 } },
      { $distinct_id: "u-plain" },
    ]);
    expect(engage.identityEdges).toEqual([]);
    expect(engage.events.map((e) => [e.distinct_id, e.distinct_id_kind, e.anonymous_id])).toEqual([
      ["u1", "user", undefined],
      ["$device:dev-1", "anonymous", undefined],
      ["u-fallback", "user", undefined],
      ["$device:dev-fallback", "anonymous", undefined],
      ["u-plain", "unknown", undefined],
    ]);
    expect(engage.events[0]?.context).toEqual({ device: { id: "dev-1" } });

    // /groups: compact JSON array disambiguates ("a:b", "c") vs ("a", "b:c") and sets distinct_id_kind = 'group'
    const groups = await run("groups", [
      { $group_key: "a:b", $group_id: "c", $set: { name: "One" } },
      { $group_key: "a", $group_id: "b:c", $set: { name: "Two" } },
      { $group_key: "company", $set: { name: "Missing ID" } },
      { $group_id: "acme", $set: { name: "Missing Key" } },
      { $group_key: "company", $group_id: "x".repeat(200), $set: { name: "Too Long" } },
    ]);
    expect(groups.identityEdges).toEqual([]);
    expect(groups.events[0]?.distinct_id).toBe('$group:["a:b","c"]');
    expect(groups.events[1]?.distinct_id).toBe('$group:["a","b:c"]');
    expect(groups.events[0]?.distinct_id_kind).toBe("group");
    expect(groups.events[0]?.context).toEqual({ groupId: "c", hapsu: { group_type: "a:b" } });
    expect(groups.rejected.map((r) => [r.index, r.reason])).toEqual([
      [2, MIXPANEL_REJECT_REASONS.missingGroupId],
      [3, MIXPANEL_REJECT_REASONS.missingGroupKey],
      [4, MIXPANEL_REJECT_REASONS.groupDistinctIdTooLong],
    ]);
  });

  const PROFILE_GROUP_OPS = [
    {
      op: "$set",
      value: { plan: "pro", seats: 5 },
      expectedTraits: { plan: "pro", seats: 5 },
      expectedProperties: {},
    },
    {
      op: "$set_once",
      value: { first_seen: "2026-12-09" },
      expectedTraits: undefined,
      expectedProperties: { $set_once: { first_seen: "2026-12-09" } },
    },
    {
      op: "$add",
      value: { login_count: 1 },
      expectedTraits: undefined,
      expectedProperties: { $add: { login_count: 1 } },
    },
    {
      op: "$append",
      value: { tags: "beta" },
      expectedTraits: undefined,
      expectedProperties: { $append: { tags: "beta" } },
    },
    {
      op: "$union",
      value: { roles: ["admin", "owner"] },
      expectedTraits: undefined,
      expectedProperties: { $union: { roles: ["admin", "owner"] } },
    },
    {
      op: "$remove",
      value: { tags: "legacy" },
      expectedTraits: undefined,
      expectedProperties: { $remove: { tags: "legacy" } },
    },
    {
      op: "$unset",
      value: ["prop_a", "prop_b"],
      expectedTraits: undefined,
      expectedProperties: { $unset: ["prop_a", "prop_b"] },
    },
    {
      op: "$delete",
      value: "",
      expectedTraits: undefined,
      // Under packages/core's coerceJsonObject contract, empty strings stay "" (only promoted
      // columns map "" -> null) and the $delete operation key remains stored in properties.
      expectedProperties: { $delete: "" },
    },
  ] as const;

  const PROFILE_GROUP_ENDPOINTS = [
    {
      routeKind: "engage" as const,
      actorFields: { $distinct_id: "u1", $user_id: "u1" },
      expectedKind: "identify",
      expectedDistinctId: "u1",
      expectedDistinctIdKind: "user",
    },
    {
      routeKind: "groups" as const,
      actorFields: { $group_key: "company", $group_id: "acme" },
      expectedKind: "group",
      expectedDistinctId: '$group:["company","acme"]',
      expectedDistinctIdKind: "group",
    },
  ] as const;

  it.each(
    PROFILE_GROUP_ENDPOINTS.flatMap((endpoint) =>
      PROFILE_GROUP_OPS.map((opCase) => ({
        label: `/${endpoint.routeKind} ${opCase.op}`,
        endpoint,
        opCase,
      })),
    ),
  )(
    "stores all 8 contracted profile/group operations without applying them: $label",
    async ({ endpoint, opCase }) => {
      const res = await run(endpoint.routeKind, [
        {
          ...endpoint.actorFields,
          $time: RECEIVED_SEC,
          [opCase.op]: opCase.value,
        },
      ]);
      expect(res.rejected).toEqual([]);
      expect(res.identityEdges).toEqual([]);
      expect(res.events).toHaveLength(1);
      const row = res.events[0];
      expect(row?.event_kind).toBe(endpoint.expectedKind);
      expect(row?.distinct_id).toBe(endpoint.expectedDistinctId);
      expect(row?.distinct_id_kind).toBe(endpoint.expectedDistinctIdKind);
      expect(row?.traits).toEqual(opCase.expectedTraits);
      expect(row?.properties).toEqual(opCase.expectedProperties);
    },
  );

  it.each(PROFILE_GROUP_ENDPOINTS)(
    "stores a combined-operation /$routeKind record as a single row with $set in traits and other ops in properties",
    async (endpoint) => {
      const res = await run(endpoint.routeKind, [
        {
          ...endpoint.actorFields,
          $time: RECEIVED_SEC,
          $set: { plan: "pro", note: "a\u0000b" },
          $set_once: { first_seen: "2026-12-09" },
          $add: { login_count: 2 },
          $unset: ["legacy_a", "legacy_b"],
          $delete: "",
        },
      ]);
      expect(res.rejected).toEqual([]);
      expect(res.identityEdges).toEqual([]);
      expect(res.events).toHaveLength(1);
      const row = res.events[0];
      expect(row?.event_kind).toBe(endpoint.expectedKind);
      expect(row?.distinct_id).toBe(endpoint.expectedDistinctId);
      expect(row?.distinct_id_kind).toBe(endpoint.expectedDistinctIdKind);
      expect(row?.traits).toEqual({ plan: "pro", note: "a\uFFFDb" });
      expect(row?.properties).toEqual({
        $set_once: { first_seen: "2026-12-09" },
        $add: { login_count: 2 },
        $unset: ["legacy_a", "legacy_b"],
        $delete: "",
      });
    },
  );
});

describe("6.3.mixpanel rows: sender class, platform, device columns, Geo, ip=0", () => {
  it("classifies verified server SDKs, standalone native clients (amendment 13), web, RN, and unknown", async () => {
    expect([...SERVER_LIBS].sort()).toEqual(["go", "jdk", "node", "php", "python", "ruby"]);
    expect([...CLIENT_LIBS.keys()].sort()).toEqual([
      "android",
      "iphone",
      "react-native",
      "swift",
      "web",
    ]);

    for (const srv of SERVER_LIBS) {
      expect(classifyMixpanelLib(srv)).toEqual({ kind: "server", platform: "server" });
    }
    expect(classifyMixpanelLib("web")).toEqual({ kind: "client", platform: "web" });
    expect(classifyMixpanelLib("swift")).toEqual({ kind: "client", platform: "ios" });
    expect(classifyMixpanelLib("iphone")).toEqual({ kind: "client", platform: "ios" });
    expect(classifyMixpanelLib("android")).toEqual({ kind: "client", platform: "android" });
    expect(classifyMixpanelLib("react-native")).toEqual({ kind: "client", platform: null });
    expect(classifyMixpanelLib("custom-sdk")).toEqual({ kind: "unknown", platform: null });
    expect(classifyMixpanelLib(null)).toEqual({ kind: "unknown", platform: null });

    const res = await run("track", [
      {
        event: "e",
        properties: {
          distinct_id: "u",
          mp_lib: "web",
          $os: "Mac OS X",
          $os_version: "15",
          $lib_version: "2.87.0",
        },
      },
      {
        event: "e",
        properties: {
          distinct_id: "u",
          mp_lib: "react-native",
          $os: "iPadOS",
          $os_version: "18.1",
          $app_version_string: "2.0.0",
        },
      },
      {
        event: "e",
        properties: {
          distinct_id: "u",
          mp_lib: "react-native",
          $os: "android",
          $os_version: 36,
          $app_version_string: "1.0.0",
        },
      },
      {
        event: "e",
        properties: { distinct_id: "u", mp_lib: "swift", $os: "iOS", $os_version: "18.0" },
      },
      { event: "e", properties: { distinct_id: "u", mp_lib: "iphone", $os: "iOS" } },
      { event: "e", properties: { distinct_id: "u", mp_lib: "android", $os: "Android" } },
      {
        event: "e",
        properties: {
          distinct_id: "u",
          mp_lib: "python",
          $os: "Linux",
          $os_version: "6.8",
          $app_version_string: "9.9",
        },
      },
      {
        event: "e",
        properties: { distinct_id: "u", mp_lib: "jdk", $os: "iOS", $os_version: "18.0" },
      },
      {
        event: "e",
        properties: {
          distinct_id: "u",
          mp_lib: "unlisted-lib",
          $os: "iOS",
          $os_version: "18.0",
          $model: "iPhone16,2",
        },
      },
    ]);

    expect(res.events[0]).toMatchObject({
      platform: "web",
      os_name: "mac os x",
      country_code: "KR",
      sdk_name: "web",
      sdk_version: "2.87.0",
    });
    expect(res.events[1]).toMatchObject({
      platform: "ios",
      os_name: "ipados",
      os_version: "18.1",
      app_version: "2.0.0",
      country_code: "KR",
    });
    // Numeric $os_version becomes decimal string in both column and context.os.version!
    expect(res.events[2]).toMatchObject({
      platform: "android",
      os_name: "android",
      os_version: "36",
      country_code: "KR",
    });
    expect(res.events[2]?.context.os).toEqual({ name: "android", version: "36" });
    expect(res.events[3]).toMatchObject({ platform: "ios", country_code: "KR" });
    expect(res.events[4]).toMatchObject({ platform: "ios", country_code: "KR" });
    expect(res.events[5]).toMatchObject({ platform: "android", country_code: "KR" });
    // Servers: platform='server', device columns NULL, no Geo (even if payload has $os='iOS')
    expect(res.events[6]?.platform).toBe("server");
    expect(res.events[6]?.os_name).toBeUndefined();
    expect(res.events[6]?.os_version).toBeUndefined();
    expect(res.events[6]?.app_version).toBeUndefined();
    expect(res.events[6]?.country_code).toBeUndefined();
    expect(res.events[7]?.platform).toBe("server");
    expect(res.events[7]?.os_name).toBeUndefined();
    expect(res.events[7]?.country_code).toBeUndefined();
    // Unlisted lib: unknown, device columns kept, platform from $os, NO Geo, NO sender_inferred!
    expect(res.events[8]).toMatchObject({ platform: "ios", os_name: "ios", os_version: "18.0" });
    expect(res.events[8]?.country_code).toBeUndefined();
    expect(res.events[8]?.context.hapsu).toBeUndefined();
  });

  it("disables Geo and request-IP fallback when ip=0 even for client senders, and filters T1/XX", async () => {
    const ipZero = await run(
      "track",
      [{ event: "e", properties: { distinct_id: "u", mp_lib: "web" } }],
      {
        disableRequestGeo: true,
        privacy: { collectIp: true, collectUserAgent: true, stripUrlQuery: false },
      },
    );
    expect(ipZero.events[0]?.country_code).toBeUndefined();
    expect(ipZero.events[0]?.context.hapsu).toBeUndefined();
    expect(ipZero.events[0]?.context.ip).toBeUndefined();

    // Explicit payload ip still works with collectIp: true even when ip=0
    const ipZeroPayload = await run(
      "track",
      [{ event: "e", properties: { distinct_id: "u", mp_lib: "python", ip: "203.0.113.7" } }],
      {
        disableRequestGeo: true,
        privacy: { collectIp: true, collectUserAgent: true, stripUrlQuery: false },
      },
    );
    expect(ipZeroPayload.events[0]?.context.ip).toBe("203.0.113.7");
    expect(ipZeroPayload.events[0]?.properties.ip).toBeUndefined();

    // Tor T1 / unknown XX country codes become NULL
    const tor = await run(
      "track",
      [{ event: "e", properties: { distinct_id: "u", mp_lib: "web" } }],
      { geo: { country: "T1", region: null, city: null } },
    );
    expect(tor.events[0]?.country_code).toBeUndefined();
  });
});

describe("6.3.mixpanel rows: view_name, page columns, context, properties, traits, privacy, dropped", () => {
  it("populates view_name on $mp_page_view only, page.* columns/context, and moves only documented context keys", async () => {
    const res = await run("track", [
      {
        event: "$mp_web_page_view",
        id: 99,
        $mp_metadata: { $mp_event_id: "abc" },
        extra_top_level: "dropped",
        properties: {
          distinct_id: "u1",
          mp_lib: "web",
          $lib_version: "2.87.0",
          $current_url: "https://App.Example.COM:8443/pricing?utm_source=s&secret=1#top",
          current_url_path: "/logical-path",
          current_url_search: "?utm_source=s&secret=1",
          $referrer: "https://docs.other.test/start?q=2",
          $referring_domain: "localhost:62036",
          current_page_title: "Pricing",
          utm_source: "s",
          utm_medium: "cpc",
          utm_campaign: "launch",
          utm_term: "analytics",
          utm_content: "hero",
          $browser: "Chrome",
          $carrier: "KT",
          $mp_session_id: "ephemeral",
          time: RECEIVED_SEC,
        },
      },
      {
        event: "$mp_page_view",
        properties: {
          distinct_id: "u1",
          mp_lib: "react-native",
          $os: "iOS",
          current_page_title: "Checkout",
          time: RECEIVED_SEC,
        },
      },
      {
        event: "$mp_web_page_view",
        properties: {
          distinct_id: "u1",
          mp_lib: "web",
          $referrer: "$direct",
          $referring_domain: "$direct",
          current_url_path: "/fallback-only",
          time: RECEIVED_SEC,
        },
      },
    ]);

    const webPage = res.events[0];
    expect(webPage?.view_name).toBeUndefined();
    expect(webPage?.page_host).toBe("app.example.com");
    expect(webPage?.page_path).toBe("/pricing");
    expect(webPage?.referrer_host).toBe("localhost");
    expect(webPage?.session_id).toBeUndefined();
    expect(webPage?.context).toEqual({
      library: { name: "web", version: "2.87.0" },
      page: {
        url: "https://App.Example.COM:8443/pricing?utm_source=s&secret=1#top",
        path: "/logical-path",
        search: "?utm_source=s&secret=1",
        referrer: "https://docs.other.test/start?q=2",
        title: "Pricing",
      },
      campaign: {
        source: "s",
        medium: "cpc",
        name: "launch",
        term: "analytics",
        content: "hero",
      },
      hapsu: { geo: { region: "Seoul", city: "Seoul" } },
    });
    // Undocumented context keys stay in properties; moved & dropped keys are absent.
    expect(webPage?.properties.$browser).toBe("Chrome");
    expect(webPage?.properties.$carrier).toBe("KT");
    expect(webPage?.properties.$referring_domain).toBe("localhost:62036");
    expect(webPage?.properties.$current_url).toBeUndefined();
    expect(webPage?.properties.current_page_title).toBeUndefined();
    expect(webPage?.properties.time).toBeUndefined();
    expect(webPage?.properties.distinct_id).toBeUndefined();
    expect(webPage?.normalization_version).toBe(NORMALIZATION_VERSION);

    const mobileScreen = res.events[1];
    expect(mobileScreen?.event_kind).toBe("screen");
    expect(mobileScreen?.view_name).toBe("Checkout");
    expect(mobileScreen?.properties.current_page_title).toBe("Checkout");

    const directFallback = res.events[2];
    expect(directFallback?.page_host).toBeUndefined();
    expect(directFallback?.page_path).toBe("/fallback-only");
    expect(directFallback?.referrer_host).toBeUndefined();
    expect(
      (directFallback?.context.page as Record<string, unknown> | undefined)?.referrer,
    ).toBeUndefined();
  });

  it("strips URL queries/fragments and current_url_search across /track and /engage without altering event_id", async () => {
    const trackRec = {
      event: "$mp_web_page_view",
      properties: {
        distinct_id: "u1",
        mp_lib: "web",
        time: RECEIVED_SEC,
        $current_url: "https://example.test/page?tok=secret#hash",
        $referrer: "https://ref.test/in?tok=secret",
        $initial_referrer: "https://init.test/in?tok=secret",
        current_url_search: "?tok=secret",
      },
    };
    const engageRec = {
      $distinct_id: "u1",
      $time: RECEIVED_SEC,
      $ip: "203.0.113.5",
      $set: {
        $initial_referrer: "https://init.test/?tok=secret",
        current_url_search: "?tok=secret",
      },
      $set_once: { $current_url: "https://example.test/?tok=secret" },
    };

    const strictPrivacy: PrivacySettings = {
      collectIp: false,
      collectUserAgent: false,
      stripUrlQuery: true,
    };

    const baseTrack = await run("track", [trackRec]);
    const strictTrack = await run("track", [trackRec], { privacy: strictPrivacy });
    expect(strictTrack.events[0]?.event_id).toBe(baseTrack.events[0]?.event_id);
    expect(JSON.stringify(strictTrack.events[0])).not.toContain("tok=secret");
    expect(JSON.stringify(strictTrack.events[0])).not.toContain("#hash");
    expect(
      (strictTrack.events[0]?.context.page as Record<string, unknown> | undefined)?.search,
    ).toBeUndefined();

    const baseEngage = await run("engage", [engageRec]);
    const strictEngage = await run("engage", [engageRec], { privacy: strictPrivacy });
    expect(strictEngage.events[0]?.event_id).toBe(baseEngage.events[0]?.event_id);
    expect(JSON.stringify(strictEngage.events[0])).not.toContain("tok=secret");
    expect(JSON.stringify(strictEngage.events[0])).not.toContain("203.0.113.5");
  });

  it("quarantines non-object records, token mismatches, and oversized properties/traits", async () => {
    const huge = "a".repeat(JSON_MAX_BYTES + 10);
    const res = await run(
      "track",
      [
        null,
        { event: "ok", properties: { distinct_id: "u1" } },
        { event: "ok", properties: { distinct_id: "u1" } },
        { event: "big", properties: { distinct_id: "u1", blob: huge } },
      ],
      { tokenStatuses: ["ok", "missing", "mismatch", "ok"] },
    );
    expect(res.events).toEqual([]);
    expect(res.rejected).toEqual([
      { index: 0, reason: MIXPANEL_REJECT_REASONS.recordNotObject },
      { index: 1, reason: MIXPANEL_REJECT_REASONS.tokenMissing },
      { index: 2, reason: MIXPANEL_REJECT_REASONS.tokenMismatch },
      { index: 3, reason: "mixpanel.properties_too_large" },
    ]);
  });

  it("collapses recorded RN JS mode and Web SDK resent pairs onto identical event_ids across different received_at", async () => {
    for (const capture of resentEvidence.captures) {
      const [a1, a2] = capture.attempts;
      if (!a1 || !a2) throw new Error(`missing attempts in ${capture.id}`);
      const first = await normalizeMixpanel(
        {
          routeKind: "track",
          records: [{ record: a1.record, tokenStatus: "ok" }],
          verbose: false,
          disableRequestGeo: false,
        },
        {
          projectId: "proj_mp",
          receivedAt: new Date("2026-12-09T13:29:50.000Z"),
          geo: SEOUL,
          clientIp: "198.51.100.42",
          privacy: DEFAULT_PRIVACY,
        },
      );
      const second = await normalizeMixpanel(
        {
          routeKind: "track",
          records: [{ record: a2.record, tokenStatus: "ok" }],
          verbose: false,
          disableRequestGeo: false,
        },
        {
          projectId: "proj_mp",
          receivedAt: new Date("2026-12-09T13:29:54.000Z"),
          geo: SEOUL,
          clientIp: "198.51.100.42",
          privacy: DEFAULT_PRIVACY,
        },
      );
      expectSendable(first);
      expectSendable(second);
      expect(first.events).toHaveLength(1);
      expect(second.events).toHaveLength(1);
      expect(second.events[0]?.event_id, capture.id).toBe(first.events[0]?.event_id);
      if (capture.sender === "rn-js") {
        expect(first.events[0]?.event_id).toMatch(/^h1:[0-9a-f]{64}$/);
      } else {
        expect(first.events[0]?.event_id).toBe(
          (a1.record.properties as { $insert_id: string }).$insert_id,
        );
      }
    }
  });

  it("assigns distinct r1: IDs and time_basis='received' when normalizing a resent rendered Web /engage or /groups payload", async () => {
    const mixpanel = QUALITY_RENDERERS.find((r) => r.protocol === "mixpanel");
    expect(mixpanel).toBeDefined();
    if (!mixpanel) return;

    const scenario = buildScenario({ persons: CI_PERSONS });
    const batches = deliver(scenario, mixpanel.delivery);
    const webBatch = batches.find(
      (b) =>
        b.device.type === "web" &&
        b.actions.some((a) => a.kind === "identify" && Object.keys(a.traits).length > 0) &&
        b.actions.some((a) => a.kind === "group" && Object.keys(a.traits).length > 0),
    );
    expect(webBatch).toBeDefined();
    if (!webBatch) return;

    const rendered = mixpanel.render(webBatch);
    const requests = Array.isArray(rendered) ? rendered : [rendered];

    for (const routeKind of ["engage", "groups"] as const) {
      const req = requests.find((r) => r.path.startsWith(`/${routeKind}`));
      expect(req, routeKind).toBeDefined();
      if (!req) continue;
      const bodyStr = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
      const url = new URL(`https://ingest.test${req.path}`);
      const parsed = parseMixpanelBody(
        routeKind,
        {
          method: "POST",
          path: url.pathname,
          query: url.searchParams,
          headers: new Headers(req.headers),
        },
        new TextEncoder().encode(bodyStr),
      );
      expect(parsed.ok, routeKind).toBe(true);
      if (!parsed.ok) continue;

      for (const item of parsed.payload.records) {
        const rec = item.record as Record<string, unknown>;
        expect(rec, routeKind).not.toHaveProperty("$time");
        expect(rec, routeKind).not.toHaveProperty("$insert_id");
      }

      const t1 = new Date(webBatch.sendAt);
      const t2 = new Date(webBatch.sendAt + 15_000);
      const first = await normalizeMixpanel(parsed.payload, {
        projectId: mixpanel.projectId,
        receivedAt: t1,
        geo: SEOUL,
        clientIp: webBatch.device.ip,
        privacy: DEFAULT_PRIVACY,
      });
      const second = await normalizeMixpanel(parsed.payload, {
        projectId: mixpanel.projectId,
        receivedAt: t2,
        geo: SEOUL,
        clientIp: webBatch.device.ip,
        privacy: DEFAULT_PRIVACY,
      });
      expectSendable(first);
      expectSendable(second);
      expect(first.events.length).toBeGreaterThan(0);
      expect(second.events.length).toBe(first.events.length);
      for (let i = 0; i < first.events.length; i++) {
        const row1 = first.events[i];
        const row2 = second.events[i];
        expect(row1?.event_id).toMatch(/^r1:/);
        expect(row2?.event_id).toMatch(/^r1:/);
        expect(row2?.event_id).not.toBe(row1?.event_id);
        expect(row1?.time_basis).toBe("received");
        expect(row2?.time_basis).toBe("received");
        expect(row1?.occurred_at).toBe(row1?.received_at);
        expect(row2?.occurred_at).toBe(row2?.received_at);
      }
    }
  });

  it("follows spec §6.3 no-sent_at clock rules for skewed client clocks (-24h/-9h client, +3h reset_future)", async () => {
    const res = await run("track", [
      {
        event: "skew_minus_24h",
        properties: {
          distinct_id: "u1",
          mp_lib: "react-native",
          $os: "iOS",
          time: RECEIVED_MS - 86_400_000,
        },
      },
      {
        event: "skew_minus_9h",
        properties: {
          distinct_id: "u1",
          mp_lib: "react-native",
          $os: "iOS",
          time: RECEIVED_MS - 9 * 3_600_000,
        },
      },
      {
        event: "skew_plus_3h",
        properties: {
          distinct_id: "u1",
          mp_lib: "react-native",
          $os: "iOS",
          time: RECEIVED_MS + 3 * 3_600_000,
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    expect(res.events).toHaveLength(3);
    expect(res.events[0]?.time_basis).toBe("client");
    expect(Date.parse(res.events[0]?.occurred_at ?? "")).toBe(RECEIVED_MS - 86_400_000);
    expect(res.events[1]?.time_basis).toBe("client");
    expect(Date.parse(res.events[1]?.occurred_at ?? "")).toBe(RECEIVED_MS - 9 * 3_600_000);
    expect(res.events[2]?.time_basis).toBe("reset_future");
    expect(Date.parse(res.events[2]?.occurred_at ?? "")).toBe(RECEIVED_MS);
  });
});
