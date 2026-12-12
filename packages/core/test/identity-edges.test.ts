import { type EventsRow, eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import { deriveIdentityEdge, MEANINGLESS_IDS, NORMALIZATION_VERSION } from "../src/index.ts";

const base: EventsRow = {
  project_id: "p1",
  event_id: "e1",
  received_at: "2026-11-29T00:00:00.000000Z",
  occurred_at: "2026-11-28T23:59:50.000000Z",
  original_at: null,
  sent_at: null,
  time_basis: "received",
  event_kind: "track",
  event_name: "Order Completed",
  distinct_id: "u1",
  distinct_id_kind: "user",
  user_id: "u1",
  anonymous_id: "anon1",
  platform: "server",
  properties: {},
  traits: null,
  context: {},
  source_protocol: "segment",
  normalization_version: NORMALIZATION_VERSION,
};

const segmentIdentify: EventsRow = { ...base, event_kind: "identify", event_name: "$identify" };
const posthogIdentify: EventsRow = {
  ...base,
  source_protocol: "posthog",
  event_kind: "identify",
  event_name: "$identify",
  distinct_id: "u1",
  user_id: "u1",
  anonymous_id: "ph-anon",
};
const mixpanelBase: EventsRow = {
  ...base,
  source_protocol: "mixpanel",
  distinct_id: "u1",
  user_id: "u1",
  anonymous_id: "$device:mp-dev-1",
};
const mixpanelIdentify: EventsRow = {
  ...mixpanelBase,
  event_kind: "identify",
  event_name: "$identify",
};

type Case = [name: string, row: EventsRow, isServerSdk: boolean, expected: object | null];

const cases: Case[] = [
  // ① Segment identify with both IDs.
  [
    "① segment identify (client SDK)",
    segmentIdentify,
    false,
    { from_id: "anon1", to_id: "u1", edge_type: "identify" },
  ],
  [
    "① segment identify (server SDK)",
    segmentIdentify,
    true,
    { from_id: "anon1", to_id: "u1", edge_type: "identify" },
  ],
  [
    "① segment identify without anonymous_id",
    { ...segmentIdentify, anonymous_id: null },
    false,
    null,
  ],
  [
    "① segment identify without user_id",
    { ...segmentIdentify, user_id: null, distinct_id: "anon1", distinct_id_kind: "anonymous" },
    false,
    null,
  ],
  // ② Segment server SDK, non-identify, both IDs → observed.
  ["② segment server track", base, true, { from_id: "anon1", to_id: "u1", edge_type: "observed" }],
  [
    "② segment server screen",
    { ...base, event_kind: "screen", event_name: "$screen" },
    true,
    { from_id: "anon1", to_id: "u1", edge_type: "observed" },
  ],
  [
    "② segment server page",
    { ...base, event_kind: "page", event_name: "$pageview" },
    true,
    { from_id: "anon1", to_id: "u1", edge_type: "observed" },
  ],
  [
    "② segment server group",
    { ...base, event_kind: "group", event_name: "$groupidentify" },
    true,
    { from_id: "anon1", to_id: "u1", edge_type: "observed" },
  ],
  ["② segment client track: no edge", base, false, null],
  ["② segment server track without anonymous_id", { ...base, anonymous_id: null }, true, null],
  ["② segment server track without user_id", { ...base, user_id: null }, true, null],
  // ③ PostHog $identify with $anon_distinct_id.
  [
    "③ posthog identify",
    posthogIdentify,
    false,
    { from_id: "ph-anon", to_id: "u1", edge_type: "identify" },
  ],
  [
    "③ posthog identify from server SDK",
    posthogIdentify,
    true,
    { from_id: "ph-anon", to_id: "u1", edge_type: "identify" },
  ],
  [
    "③ posthog identify without $anon_distinct_id",
    { ...posthogIdentify, anonymous_id: null },
    false,
    null,
  ],
  ["③ posthog track with both IDs: no edge", { ...base, source_protocol: "posthog" }, false, null],
  [
    "③ posthog server track with both IDs: no edge (② is Segment only)",
    { ...base, source_protocol: "posthog" },
    true,
    null,
  ],
  // ④ alias → recorded as alias.
  [
    "④ segment alias: context.previousId → user_id",
    {
      ...base,
      event_kind: "alias",
      event_name: "$create_alias",
      anonymous_id: null,
      context: { previousId: "old-1" },
    },
    false,
    { from_id: "old-1", to_id: "u1", edge_type: "alias" },
  ],
  [
    "④ segment alias from server SDK is alias, not observed",
    { ...base, event_kind: "alias", event_name: "$create_alias", context: { previousId: "old-1" } },
    true,
    { from_id: "old-1", to_id: "u1", edge_type: "alias" },
  ],
  [
    "④ segment alias: numeric previousId is stringified",
    { ...base, event_kind: "alias", event_name: "$create_alias", context: { previousId: 77 } },
    false,
    { from_id: "77", to_id: "u1", edge_type: "alias" },
  ],
  [
    "④ segment alias without previousId",
    { ...base, event_kind: "alias", event_name: "$create_alias", context: {} },
    false,
    null,
  ],
  [
    "④ segment alias with object previousId",
    {
      ...base,
      event_kind: "alias",
      event_name: "$create_alias",
      context: { previousId: { id: 1 } },
    },
    false,
    null,
  ],
  [
    "④ posthog $create_alias: properties.alias → distinct_id",
    {
      ...base,
      source_protocol: "posthog",
      event_kind: "alias",
      event_name: "$create_alias",
      properties: { alias: "email@example.com" },
    },
    false,
    { from_id: "email@example.com", to_id: "u1", edge_type: "alias" },
  ],
  [
    "④ posthog $create_alias without alias",
    { ...base, source_protocol: "posthog", event_kind: "alias", event_name: "$create_alias" },
    false,
    null,
  ],
  // ⑤ Mixpanel /track: $identify, server observed, $create_alias; /engage & /groups emit none.
  [
    "⑤ mixpanel $identify (client SDK, $device: anonymous_id → distinct_id)",
    mixpanelIdentify,
    false,
    { from_id: "$device:mp-dev-1", to_id: "u1", edge_type: "identify" },
  ],
  [
    "⑤ mixpanel $identify (server SDK, $device: anonymous_id → distinct_id)",
    mixpanelIdentify,
    true,
    { from_id: "$device:mp-dev-1", to_id: "u1", edge_type: "identify" },
  ],
  [
    "⑤ mixpanel $identify (server SDK, non-$device: anonymous_id → distinct_id)",
    { ...mixpanelIdentify, anonymous_id: "backend-anon-1" },
    true,
    { from_id: "backend-anon-1", to_id: "u1", edge_type: "identify" },
  ],
  [
    "⑤ mixpanel $identify (client SDK, non-$device: anonymous_id links nothing)",
    { ...mixpanelIdentify, anonymous_id: "prev-account-a" },
    false,
    null,
  ],
  [
    "⑤ mixpanel $identify (distinct_id is a $device: ID → no edge)",
    {
      ...mixpanelIdentify,
      distinct_id: "$device:mp-dev-2",
      distinct_id_kind: "anonymous",
      user_id: null,
    },
    false,
    null,
  ],
  [
    "⑤ mixpanel $identify (server SDK, distinct_id is a $device: ID → no edge)",
    {
      ...mixpanelIdentify,
      distinct_id: "$device:mp-dev-2",
      distinct_id_kind: "anonymous",
      user_id: null,
    },
    true,
    null,
  ],
  [
    "⑤ mixpanel /engage profile row (event_kind = identify, anonymous_id = null → no edge)",
    { ...mixpanelIdentify, anonymous_id: null, platform: "unknown", traits: { plan: "pro" } },
    false,
    null,
  ],
  [
    "⑤ mixpanel /engage profile row even with isServerSdk = true → no edge",
    { ...mixpanelIdentify, anonymous_id: null, platform: "unknown", traits: { plan: "pro" } },
    true,
    null,
  ],
  [
    "⑤ mixpanel server track with both IDs → observed",
    mixpanelBase,
    true,
    { from_id: "$device:mp-dev-1", to_id: "u1", edge_type: "observed" },
  ],
  [
    "⑤ mixpanel server screen ($mp_page_view) with both IDs → observed",
    { ...mixpanelBase, event_kind: "screen", event_name: "$screen" },
    true,
    { from_id: "$device:mp-dev-1", to_id: "u1", edge_type: "observed" },
  ],
  [
    "⑤ mixpanel server page ($mp_web_page_view) with both IDs → observed",
    { ...mixpanelBase, event_kind: "page", event_name: "$pageview" },
    true,
    { from_id: "$device:mp-dev-1", to_id: "u1", edge_type: "observed" },
  ],
  [
    "⑤ mixpanel client track with both IDs → no edge",
    { ...mixpanelBase, platform: "web" },
    false,
    null,
  ],
  [
    "⑤ mixpanel server track without anonymous_id → no edge",
    { ...mixpanelBase, anonymous_id: null },
    true,
    null,
  ],
  [
    "⑤ mixpanel server track without user_id → no edge",
    { ...mixpanelBase, user_id: null },
    true,
    null,
  ],
  [
    "⑤ mixpanel server track with $device: user_id → no edge",
    { ...mixpanelBase, user_id: "$device:mp-dev-2" },
    true,
    null,
  ],
  [
    "⑤ mixpanel /groups row emits no edge (even with isServerSdk = true and IDs)",
    {
      ...mixpanelBase,
      event_kind: "group",
      event_name: "$groupidentify",
      distinct_id: '$group:["company","acme"]',
      distinct_id_kind: "unknown",
    },
    true,
    null,
  ],
  [
    "⑤ mixpanel $create_alias (web): distinct_id ($device:D) → properties.alias (U)",
    {
      ...mixpanelBase,
      event_kind: "alias",
      event_name: "$create_alias",
      distinct_id: "$device:mp-dev-1",
      distinct_id_kind: "anonymous",
      user_id: null,
      properties: { alias: "u1" },
    },
    false,
    { from_id: "$device:mp-dev-1", to_id: "u1", edge_type: "alias" },
  ],
  [
    "⑤ mixpanel $create_alias (RN): account → alias (existing ID → new name)",
    {
      ...mixpanelBase,
      event_kind: "alias",
      event_name: "$create_alias",
      distinct_id: "rn-mp-user-1",
      properties: { alias: "rn-mp-user-1-alias" },
    },
    false,
    { from_id: "rn-mp-user-1", to_id: "rn-mp-user-1-alias", edge_type: "alias" },
  ],
  [
    "⑤ mixpanel $create_alias from server SDK is alias, not observed",
    {
      ...mixpanelBase,
      event_kind: "alias",
      event_name: "$create_alias",
      distinct_id: "u1",
      properties: { alias: "u1-alias" },
    },
    true,
    { from_id: "u1", to_id: "u1-alias", edge_type: "alias" },
  ],
  [
    "⑤ mixpanel $create_alias: numeric properties.alias is stringified",
    {
      ...mixpanelBase,
      event_kind: "alias",
      event_name: "$create_alias",
      distinct_id: "$device:mp-dev-1",
      properties: { alias: 77 },
    },
    false,
    { from_id: "$device:mp-dev-1", to_id: "77", edge_type: "alias" },
  ],
  [
    "⑤ mixpanel $create_alias without properties.alias → no edge",
    {
      ...mixpanelBase,
      event_kind: "alias",
      event_name: "$create_alias",
      properties: {},
    },
    false,
    null,
  ],
  [
    "⑤ mixpanel $create_alias with object properties.alias → no edge",
    {
      ...mixpanelBase,
      event_kind: "alias",
      event_name: "$create_alias",
      properties: { alias: { id: 1 } },
    },
    false,
    null,
  ],
  // Discard filter: self reference.
  [
    "discard: segment identify from_id = to_id",
    { ...segmentIdentify, anonymous_id: "u1" },
    false,
    null,
  ],
  ["discard: segment observed from_id = to_id", { ...base, anonymous_id: "u1" }, true, null],
  [
    "discard: posthog identify from_id = to_id",
    { ...posthogIdentify, anonymous_id: "u1" },
    false,
    null,
  ],
  [
    "discard: alias from_id = to_id",
    { ...base, event_kind: "alias", event_name: "$create_alias", context: { previousId: "u1" } },
    false,
    null,
  ],
  [
    "discard: mixpanel identify from_id = to_id (server)",
    { ...mixpanelIdentify, anonymous_id: "u1" },
    true,
    null,
  ],
  [
    "discard: mixpanel observed from_id = to_id",
    { ...mixpanelBase, anonymous_id: "u1" },
    true,
    null,
  ],
  [
    "discard: mixpanel alias from_id = to_id",
    {
      ...mixpanelBase,
      event_kind: "alias",
      event_name: "$create_alias",
      distinct_id: "u1",
      properties: { alias: "u1" },
    },
    false,
    null,
  ],
];

describe("deriveIdentityEdge send conditions", () => {
  it.each(cases)("%s", (_name, row, isServerSdk, expected) => {
    expect(eventsRowSchema.safeParse(row).success).toBe(true);
    const edge = deriveIdentityEdge(row, { isServerSdk });
    if (expected === null) {
      expect(edge).toBeNull();
      return;
    }
    expect(edge).toEqual({
      project_id: row.project_id,
      received_at: row.received_at,
      occurred_at: row.occurred_at,
      event_id: row.event_id,
      source_protocol: row.source_protocol,
      normalization_version: row.normalization_version,
      ...expected,
    });
    expect(identityEdgesRowSchema.safeParse(edge).success).toBe(true);
  });

  it("copies normalization_version from the row", () => {
    const edge = deriveIdentityEdge(
      { ...segmentIdentify, normalization_version: 7 },
      { isServerSdk: false },
    );
    expect(edge?.normalization_version).toBe(7);
  });
});

describe("deriveIdentityEdge discard filter (meaningless IDs)", () => {
  const variants = [...MEANINGLESS_IDS, "NULL", " none ", "   "];
  it.each(variants.map((id) => [id]))("drops from_id %j", (id) => {
    expect(
      deriveIdentityEdge({ ...segmentIdentify, anonymous_id: id }, { isServerSdk: false }),
    ).toBeNull();
    expect(deriveIdentityEdge({ ...base, anonymous_id: id }, { isServerSdk: true })).toBeNull();
    expect(
      deriveIdentityEdge({ ...posthogIdentify, anonymous_id: id }, { isServerSdk: false }),
    ).toBeNull();
    expect(
      deriveIdentityEdge({ ...mixpanelIdentify, anonymous_id: id }, { isServerSdk: true }),
    ).toBeNull();
    expect(
      deriveIdentityEdge(
        { ...mixpanelIdentify, anonymous_id: `$device:${id}` },
        { isServerSdk: false },
      ),
    ).toBeNull();
    expect(
      deriveIdentityEdge({ ...mixpanelBase, anonymous_id: `$device:${id}` }, { isServerSdk: true }),
    ).toBeNull();
  });
  it.each(variants.map((id) => [id]))("drops to_id %j", (id) => {
    expect(
      deriveIdentityEdge({ ...segmentIdentify, user_id: id }, { isServerSdk: false }),
    ).toBeNull();
    expect(deriveIdentityEdge({ ...base, user_id: id }, { isServerSdk: true })).toBeNull();
    expect(
      deriveIdentityEdge({ ...posthogIdentify, distinct_id: id }, { isServerSdk: false }),
    ).toBeNull();
    expect(
      deriveIdentityEdge({ ...mixpanelIdentify, distinct_id: id }, { isServerSdk: false }),
    ).toBeNull();
    expect(deriveIdentityEdge({ ...mixpanelBase, user_id: id }, { isServerSdk: true })).toBeNull();
  });
  it.each(variants.map((id) => [id]))("drops alias from_id %j", (id) => {
    const row: EventsRow = {
      ...base,
      event_kind: "alias",
      event_name: "$create_alias",
      context: { previousId: id },
    };
    expect(deriveIdentityEdge(row, { isServerSdk: false })).toBeNull();
    const mpAliasFrom: EventsRow = {
      ...mixpanelBase,
      event_kind: "alias",
      event_name: "$create_alias",
      distinct_id: `$device:${id}`,
      properties: { alias: "u1" },
    };
    expect(deriveIdentityEdge(mpAliasFrom, { isServerSdk: false })).toBeNull();
    const mpAliasTo: EventsRow = {
      ...mixpanelBase,
      event_kind: "alias",
      event_name: "$create_alias",
      distinct_id: "$device:mp-dev-1",
      properties: { alias: id },
    };
    expect(deriveIdentityEdge(mpAliasTo, { isServerSdk: false })).toBeNull();
  });

  it("emits no edge for RevenueCat webhook rows (even with both IDs and isServerSdk)", () => {
    const rcRow: EventsRow = {
      ...base,
      source_protocol: "revenuecat",
      event_kind: "track",
      event_name: "rc_initial_purchase_event",
      user_id: "u1",
      anonymous_id: "$RCAnonymousID:abc",
    };
    expect(deriveIdentityEdge(rcRow, { isServerSdk: true })).toBeNull();
    expect(
      deriveIdentityEdge({ ...rcRow, event_kind: "identify" }, { isServerSdk: true }),
    ).toBeNull();
    expect(deriveIdentityEdge({ ...rcRow, event_kind: "alias" }, { isServerSdk: true })).toBeNull();
  });
});

describe("deriveIdentityEdge discard filter (shared IDs, #252)", () => {
  const aliasRow = (
    protocol: "segment" | "posthog" | "mixpanel",
    a: string,
    b: string,
  ): EventsRow => ({
    ...base,
    source_protocol: protocol,
    event_kind: "alias",
    event_name: "$create_alias",
    distinct_id: a,
    user_id: protocol === "segment" ? a : null,
    anonymous_id: null,
    properties: protocol === "segment" ? {} : { alias: b },
    context: protocol === "segment" ? { previousId: b } : {},
  });
  it("control: an alias between two ordinary IDs writes an edge on every protocol", () => {
    for (const p of ["segment", "posthog", "mixpanel"] as const) {
      expect(deriveIdentityEdge(aliasRow(p, "u1", "u2"), { isServerSdk: false })).not.toBeNull();
    }
  });
  it.each([["$posthog_cookieless"], ["$mp_exempt"]])(
    "never writes an edge with %s on either side, on any protocol or edge type",
    (shared) => {
      for (const p of ["segment", "posthog", "mixpanel"] as const) {
        expect(
          deriveIdentityEdge(aliasRow(p, "u1", shared), { isServerSdk: false }),
          `${p} alias to`,
        ).toBeNull();
        expect(
          deriveIdentityEdge(aliasRow(p, shared, "u1"), { isServerSdk: false }),
          `${p} alias from`,
        ).toBeNull();
      }
      expect(
        deriveIdentityEdge({ ...segmentIdentify, anonymous_id: shared }, { isServerSdk: false }),
      ).toBeNull();
      expect(
        deriveIdentityEdge({ ...segmentIdentify, user_id: shared }, { isServerSdk: false }),
      ).toBeNull();
      expect(
        deriveIdentityEdge({ ...base, anonymous_id: shared }, { isServerSdk: true }),
      ).toBeNull();
      expect(
        deriveIdentityEdge({ ...posthogIdentify, anonymous_id: shared }, { isServerSdk: false }),
      ).toBeNull();
      expect(
        deriveIdentityEdge({ ...posthogIdentify, distinct_id: shared }, { isServerSdk: false }),
      ).toBeNull();
      expect(
        deriveIdentityEdge({ ...mixpanelIdentify, anonymous_id: shared }, { isServerSdk: true }),
      ).toBeNull();
      expect(
        deriveIdentityEdge({ ...mixpanelIdentify, distinct_id: shared }, { isServerSdk: false }),
      ).toBeNull();
      expect(
        deriveIdentityEdge({ ...mixpanelBase, user_id: shared }, { isServerSdk: true }),
      ).toBeNull();
    },
  );
});
