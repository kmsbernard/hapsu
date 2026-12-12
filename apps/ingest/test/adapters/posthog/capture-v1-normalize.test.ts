// spec: 6.3.posthog-v1
import { JSON_MAX_BYTES, NORMALIZATION_VERSION } from "@hapsu/core";
import type { EventsRow } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import { DEFAULT_PRIVACY } from "../../../src/adapters/hygiene.ts";
import {
  bearerWriteKey,
  captureV1BodyEncoding,
  parseCaptureV1Body,
  SNAPSHOT_DISCARD_REASON,
} from "../../../src/adapters/posthog/index.ts";
import { normalizePostHog } from "../../../src/adapters/posthog/normalize.ts";
import type { Geo, NormalizeResult, PrivacySettings } from "../../../src/adapters/types.ts";
import { expectSendable, requestInfo, utf8Body } from "./helpers.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.3.posthog-v1#auth-key-hygiene",
  "6.3.posthog-v1#batch-envelope-sent-at",
  "6.3.posthog-v1#skew-correction-opt-out-offset",
  "6.3.posthog-v1#session-id",
  "6.3.posthog-v1#window-id",
  "6.3.posthog-v1#options-object",
  "6.3.posthog-v1#uuid-event-id",
  "6.3.posthog-v1#distinct-id-identify-groupidentify-create-alias-set-set-once",
  "6.3.posthog-v1#properties-context-platform-country-code-snapshot",
  "6.3.posthog-v1#source-protocol-normalization-version",
] as const;

const KEY = "phc_capture_v1_secret_key_1234567890";
const RECEIVED = "2026-12-09T12:00:00.000Z";
const SEOUL: Geo = { country: "KR", region: "Seoul", city: "Seoul" };
const PY_V1_LIB = { $lib: "posthog-python", $lib_version: "8.15.2", $is_server: true };
const NODE_V1_LIB = { $lib: "posthog-node", $lib_version: "6.8.3", $is_server: true };
const RN_V1_LIB = {
  $lib: "posthog-react-native",
  $lib_version: "5.1.0",
  $os_name: "iOS",
  $os_version: "27.2",
  $app_version: "1.0.0",
};

interface RunOptions {
  sentAt?: unknown;
  geo?: Geo | null;
  clientIp?: string | null;
  privacy?: Partial<PrivacySettings>;
}

async function runV1(events: unknown[], options: RunOptions = {}): Promise<NormalizeResult> {
  const result = await normalizePostHog(
    { events, sentAt: options.sentAt, captureV1: true },
    {
      projectId: "proj_posthog",
      receivedAt: new Date(RECEIVED),
      geo: options.geo ?? null,
      clientIp: options.clientIp ?? null,
      privacy: { ...DEFAULT_PRIVACY, ...options.privacy },
    },
  );
  expectSendable(result);
  return result;
}

async function oneV1(event: Record<string, unknown>, options: RunOptions = {}): Promise<EventsRow> {
  const result = await runV1([{ distinct_id: "user-1", uuid: "uuid-1", ...event }], options);
  expect(result.rejected).toEqual([]);
  expect(result.events).toHaveLength(1);
  return result.events[0] as EventsRow;
}

describe("Capture v1 bodyEncoding and Bearer auth helpers", () => {
  it.each([
    [{ "content-encoding": "gzip" }, "", "gzip"],
    [{ "content-encoding": "GZIP" }, "", "gzip"],
    [{ "content-encoding": "x-gzip" }, "", "gzip"],
    [{ "content-encoding": "identity" }, "", "identity"],
    [{}, "", "identity"],
    // Unlike legacy /e/, Capture v1 does not use ?compression=gzip-js or headerless detection.
    [{}, "compression=gzip-js", "identity"],
    [{}, "compression=gzip", "identity"],
    [{ "content-type": "text/plain" }, "", "identity"],
  ])("captureV1BodyEncoding headers %j query %j → %s", (headers, query, expected) => {
    expect(
      captureV1BodyEncoding(requestInfo({ path: "/i/v1/analytics/events", headers, query })),
    ).toBe(expected);
  });

  it.each([
    [undefined, null],
    ["", null],
    ["   ", null],
    ["Bearer", null],
    ["Bearer   ", null],
    ["Basic dXNlcjo=", null],
    ["phc_no_scheme", null],
    [`Bearer ${KEY}`, KEY],
    [`bearer   ${KEY}  `, KEY],
    [`BEARER ${KEY}`, KEY],
  ])("bearerWriteKey(%j) → %j", (header, expected) => {
    const headers = new Headers();
    if (header !== undefined) headers.set("authorization", header);
    expect(bearerWriteKey(headers)).toBe(expected);
  });
});

describe("6.3.posthog-v1 row-by-row mapping contract", () => {
  it("6.3.posthog-v1#auth-key-hygiene authenticates exclusively via Bearer and strips key from properties", () => {
    // Missing Authorization header fails even when body carries legacy api_key.
    const bodyOnlyKey = parseCaptureV1Body(
      requestInfo({ path: "/i/v1/analytics/events" }),
      utf8Body({ api_key: KEY, created_at: RECEIVED, batch: [{ event: "e", distinct_id: "u" }] }),
    );
    expect(bodyOnlyKey.ok).toBe(false);
    if (!bodyOnlyKey.ok) {
      expect(bodyOnlyKey.error.kind).toBe("missing_write_key");
      expect(bodyOnlyKey.error.detail).not.toContain(KEY);
    }

    // Valid Bearer extracts write key and strips properties.token / api_key / $token equal to it.
    const parsed = parseCaptureV1Body(
      requestInfo({
        path: "/i/v1/analytics/events",
        headers: { authorization: `bearer  ${KEY} ` },
      }),
      utf8Body({
        created_at: RECEIVED,
        batch: [
          {
            event: "e",
            distinct_id: "u",
            properties: {
              token: KEY,
              api_key: KEY,
              $token: KEY,
              other: "keep",
              unrelated_token: "not-the-key",
            },
          },
        ],
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.writeKey).toBe(KEY);
    expect(parsed.payload.captureV1).toBe(true);
    expect(parsed.payload.events).toEqual([
      {
        event: "e",
        distinct_id: "u",
        properties: { other: "keep", unrelated_token: "not-the-key" },
      },
    ]);
    expect(JSON.stringify(parsed.payload)).not.toContain(KEY);
  });

  it("6.3.posthog-v1#batch-envelope-sent-at prefers valid PostHog-Request-Timestamp header over created_at and ignores legacy sent_at", async () => {
    // 1. Valid PostHog-Request-Timestamp wins over created_at (retries reflect actual send time).
    const headerTs = "2026-12-09T11:59:58.123456+00:00";
    const createdTs = "2026-12-09T11:55:00.000Z";
    const withHeader = parseCaptureV1Body(
      requestInfo({
        path: "/i/v1/analytics/events",
        headers: {
          authorization: `Bearer ${KEY}`,
          "posthog-request-timestamp": headerTs,
        },
      }),
      utf8Body({
        created_at: createdTs,
        sent_at: "2026-12-09T11:00:00.000Z",
        batch: [
          {
            event: "order_completed",
            distinct_id: "u1",
            uuid: "u-1",
            timestamp: "2026-12-09T11:59:48.123456+00:00",
          },
        ],
      }),
    );
    expect(withHeader.ok).toBe(true);
    if (!withHeader.ok) return;
    expect(withHeader.payload.sentAt).toBe(headerTs);
    const res1 = await normalizePostHog(withHeader.payload, {
      projectId: "proj_posthog",
      receivedAt: new Date(RECEIVED),
      geo: null,
    });
    expect(res1.events[0]?.sent_at).toBe("2026-12-09T11:59:58.123456Z");
    expect(res1.events[0]?.time_basis).toBe("corrected");
    // Event was 10s before PostHog-Request-Timestamp -> occurred_at is received_at - 10s.
    expect(res1.events[0]?.occurred_at).toBe("2026-12-09T11:59:50.000000Z");

    // 2. Absent or invalid PostHog-Request-Timestamp falls back to created_at.
    for (const badHeader of [undefined, "not-a-timestamp", "1999-01-01T00:00:00Z"]) {
      const headers: Record<string, string> = { authorization: `Bearer ${KEY}` };
      if (badHeader !== undefined) headers["posthog-request-timestamp"] = badHeader;
      const fallback = parseCaptureV1Body(
        requestInfo({ path: "/i/v1/analytics/events", headers }),
        utf8Body({
          created_at: createdTs,
          batch: [
            { event: "e", distinct_id: "u1", uuid: "u-2", timestamp: "2026-12-09T11:54:50.000Z" },
          ],
        }),
      );
      expect(fallback.ok).toBe(true);
      if (!fallback.ok) continue;
      expect(fallback.payload.sentAt).toBe(createdTs);
      const res = await normalizePostHog(fallback.payload, {
        projectId: "proj_posthog",
        receivedAt: new Date(RECEIVED),
        geo: null,
      });
      expect(res.events[0]?.sent_at).toBe("2026-12-09T11:55:00.000000Z");
      expect(res.events[0]?.time_basis).toBe("corrected");
    }

    // 3. Both absent (even if legacy sent_at is present) -> sent_at is NULL.
    const neither = parseCaptureV1Body(
      requestInfo({ path: "/i/v1/analytics/events", headers: { authorization: `Bearer ${KEY}` } }),
      utf8Body({
        sent_at: "2026-12-09T11:59:00.000Z",
        batch: [
          { event: "e", distinct_id: "u1", uuid: "u-3", timestamp: "2026-12-09T11:59:00.000Z" },
        ],
      }),
    );
    expect(neither.ok).toBe(true);
    if (!neither.ok) return;
    expect(neither.payload.sentAt).toBeUndefined();
    const res3 = await normalizePostHog(neither.payload, {
      projectId: "proj_posthog",
      receivedAt: new Date(RECEIVED),
      geo: null,
    });
    expect(res3.events[0]?.sent_at).toBeUndefined();
    expect(res3.events[0]?.time_basis).toBe("client");
  });

  it("6.3.posthog-v1#skew-correction-opt-out-offset honors options.disable_skew_correction and $ignore_sent_at while ignoring legacy offset", async () => {
    const sentAt = "2026-12-09T13:00:00.000Z"; // device clock +1h ahead
    const ts = "2026-12-09T11:50:00.000Z";

    // Capture v1 options.disable_skew_correction: true -> client time_basis, valid sent_at still stored.
    const viaOptions = await oneV1(
      {
        event: "options_lifted",
        timestamp: ts,
        options: { disable_skew_correction: true, process_person_profile: false },
      },
      { sentAt },
    );
    expect(viaOptions.time_basis).toBe("client");
    expect(viaOptions.occurred_at).toBe("2026-12-09T11:50:00.000000Z");
    expect(viaOptions.sent_at).toBe("2026-12-09T13:00:00.000000Z");

    // Defensive fallback: properties.$ignore_sent_at: true also disables skew correction.
    const viaProp = await oneV1(
      {
        event: "legacy_flag",
        timestamp: ts,
        options: {},
        properties: { $ignore_sent_at: true },
      },
      { sentAt },
    );
    expect(viaProp.time_basis).toBe("client");
    expect(viaProp.occurred_at).toBe("2026-12-09T11:50:00.000000Z");
    expect(viaProp.sent_at).toBe("2026-12-09T13:00:00.000000Z");

    // Future (> +5m) or past (< -30d) still reset to received_at when skew correction is disabled.
    const tooFuture = await oneV1(
      {
        event: "future",
        timestamp: "2026-12-09T12:10:00.000Z",
        options: { disable_skew_correction: true },
      },
      { sentAt },
    );
    expect(tooFuture.time_basis).toBe("reset_future");
    expect(tooFuture.occurred_at).toBe("2026-12-09T12:00:00.000000Z");

    const tooPast = await oneV1(
      {
        event: "past",
        timestamp: "2026-10-01T00:00:00.000Z",
        options: { disable_skew_correction: true },
      },
      { sentAt },
    );
    expect(tooPast.time_basis).toBe("reset_past");
    expect(tooPast.occurred_at).toBe("2026-12-09T12:00:00.000000Z");

    // Capture v1 has no `offset` field: missing timestamp with legacy `offset` uses `received`.
    const withOffset = await oneV1({ event: "no_ts", offset: 5000 }, { sentAt });
    expect(withOffset.time_basis).toBe("received");
    expect(withOffset.original_at).toBeUndefined();
  });

  it("6.3.posthog-v1#session-id reads top-level session_id first, falls back to properties.$session_id, and never copies into properties", async () => {
    const topOnly = await oneV1({
      event: "e",
      session_id: "sess-top-1",
      properties: { a: 1 },
    });
    expect(topOnly.session_id).toBe("sess-top-1");
    expect(topOnly.properties).toEqual({ a: 1 });
    expect(Object.hasOwn(topOnly.properties, "$session_id")).toBe(false);

    const both = await oneV1({
      event: "e",
      session_id: "sess-top",
      properties: { $session_id: "sess-prop" },
    });
    expect(both.session_id).toBe("sess-top");

    const propFallback = await oneV1({
      event: "e",
      session_id: "",
      properties: { $session_id: "sess-prop" },
    });
    expect(propFallback.session_id).toBe("sess-prop");

    const nonStringFallback = await oneV1({
      event: "e",
      session_id: 12345,
      properties: { $session_id: "sess-prop-2" },
    });
    expect(nonStringFallback.session_id).toBe("sess-prop-2");

    const absent = await oneV1({ event: "e", session_id: null, properties: {} });
    expect(absent.session_id).toBeUndefined();
  });

  it("6.3.posthog-v1#window-id preserves clean non-empty top-level window_id as properties.$window_id when absent", async () => {
    const lifted = await oneV1({
      event: "report_exported",
      window_id: "win-1",
      properties: { a: 1 },
    });
    expect(lifted.properties).toEqual({ a: 1, $window_id: "win-1" });

    // Cleans NUL / lone surrogate when lifting (replaced with U+FFFD).
    const cleaned = await oneV1({
      event: "report_exported",
      window_id: "win\u00001",
    });
    expect(cleaned.properties).toEqual({ $window_id: "win\ufffd1" });

    // Does not overwrite existing properties.$window_id.
    const existing = await oneV1({
      event: "report_exported",
      window_id: "win-top",
      properties: { $window_id: "win-prop" },
    });
    expect(existing.properties).toEqual({ $window_id: "win-prop" });

    // Empty / non-string top-level window_id is ignored.
    for (const bad of ["", null, 42, {}]) {
      const row = await oneV1({ event: "e", window_id: bad, properties: { ok: true } });
      expect(row.properties).toEqual({ ok: true });
    }

    // Oversized window_id still passes through JSON byte-size enforcement.
    const huge = await runV1([
      {
        event: "e",
        distinct_id: "u1",
        uuid: "u-huge",
        window_id: "x".repeat(JSON_MAX_BYTES + 100),
      },
    ]);
    expect(huge.events).toEqual([]);
    expect(huge.rejected).toEqual([{ index: 0, reason: "posthog.properties_too_large" }]);
  });

  it("6.3.posthog-v1#options-object drops options after consuming disable_skew_correction, never suppresses storage/edges, and tolerates absent/non-object options", async () => {
    // process_person_profile: false never suppresses row storage or identity_edges.
    const res = await runV1([
      {
        event: "$identify",
        uuid: "id-opt-1",
        distinct_id: "user-opt",
        timestamp: RECEIVED,
        options: {
          process_person_profile: false,
          disable_skew_correction: true,
          cookieless_mode: "on_reject",
        },
        properties: {
          $anon_distinct_id: "anon-opt",
          $set: { plan: "pro" },
          ...RN_V1_LIB,
        },
      },
    ]);
    expect(res.events).toHaveLength(1);
    expect(res.identityEdges).toHaveLength(1);
    expect(res.identityEdges[0]).toMatchObject({
      from_id: "anon-opt",
      to_id: "user-opt",
      edge_type: "identify",
    });
    const row = res.events[0] as EventsRow;
    expect(Object.hasOwn(row.properties, "options")).toBe(false);
    expect(Object.hasOwn(row.properties, "disable_skew_correction")).toBe(false);
    expect(Object.hasOwn(row.properties, "process_person_profile")).toBe(false);
    expect(Object.hasOwn(row.context, "options")).toBe(false);

    // Absent, null, array, string, number options are treated as {}.
    for (const opts of [undefined, null, [], "bad", 42]) {
      const r = await oneV1({ event: "ok", options: opts });
      expect(r.event_name).toBe("ok");
    }
  });

  it("6.3.posthog-v1#uuid-event-id maps event.uuid to event_id with c1:/h1:/r1: fallbacks", async () => {
    const withUuid = await oneV1({
      event: "e",
      uuid: "01a25a14-0c00-7482-a888-f978c90b76b7",
    });
    expect(withUuid.event_id).toBe("01a25a14-0c00-7482-a888-f978c90b76b7");

    const longUuid = await oneV1({ event: "e", uuid: "x".repeat(129) });
    expect(longUuid.event_id).toMatch(/^c1:/);

    const hashed = await oneV1({ event: "e", uuid: undefined, timestamp: RECEIVED });
    expect(hashed.event_id).toMatch(/^h1:/);

    const random = await oneV1({ event: "e", uuid: undefined, timestamp: undefined });
    expect(random.event_id).toMatch(/^r1:/);
  });

  it("6.3.posthog-v1#distinct-id-identify-groupidentify-create-alias-set-set-once matches canonical identity, group, alias, and $set/$set_once rules", async () => {
    // 1. Conflict between top-level distinct_id and properties.distinct_id quarantines.
    const conflict = await runV1([
      { event: "e", distinct_id: "a", properties: { distinct_id: "b" } },
    ]);
    expect(conflict.events).toEqual([]);
    expect(conflict.rejected).toEqual([{ index: 0, reason: "posthog.distinct_id_conflict" }]);

    // 2. $identify emits identify edge and user_id / anonymous_id even without $is_identified.
    const identifyRes = await runV1([
      {
        event: "$identify",
        uuid: "id-1",
        distinct_id: "user-42",
        timestamp: RECEIVED,
        options: { process_person_profile: true },
        properties: { $anon_distinct_id: "anon-42", $set: { plan: "pro" }, ...PY_V1_LIB },
      },
    ]);
    expect(identifyRes.events[0]).toMatchObject({
      event_kind: "identify",
      event_name: "$identify",
      distinct_id: "user-42",
      distinct_id_kind: "user",
      user_id: "user-42",
      anonymous_id: "anon-42",
      traits: { plan: "pro" },
    });
    expect(identifyRes.identityEdges).toEqual([
      expect.objectContaining({
        from_id: "anon-42",
        to_id: "user-42",
        edge_type: "identify",
      }),
    ]);

    // 3. Synthetic server $groupidentify gets distinct_id_kind = 'group', while RN real-actor keeps person kind.
    const groupRes = await runV1([
      {
        event: "$groupidentify",
        uuid: "grp-server",
        distinct_id: "$company_acme",
        timestamp: RECEIVED,
        options: { process_person_profile: true },
        properties: {
          $group_type: "company",
          $group_key: "acme",
          $group_set: { name: "Acme" },
          ...NODE_V1_LIB,
        },
      },
      {
        event: "$groupidentify",
        uuid: "grp-rn",
        distinct_id: "rn-user-1",
        timestamp: RECEIVED,
        options: {},
        properties: {
          $group_type: "company",
          $group_key: "acme",
          $group_set: { name: "Acme" },
          $is_identified: true,
          ...RN_V1_LIB,
        },
      },
    ]);
    expect(groupRes.events[0]).toMatchObject({
      event_kind: "group",
      distinct_id: "$company_acme",
      distinct_id_kind: "group",
      traits: { name: "Acme" },
    });
    expect(groupRes.events[0]?.user_id).toBeUndefined();
    expect(groupRes.events[0]?.anonymous_id).toBeUndefined();
    expect(groupRes.events[1]).toMatchObject({
      event_kind: "group",
      distinct_id: "rn-user-1",
      distinct_id_kind: "user",
      user_id: "rn-user-1",
    });

    // 4. $create_alias emits alias edge (properties.alias -> distinct_id) for both Python and Node/RN directions.
    const aliasRes = await runV1([
      {
        event: "$create_alias",
        uuid: "alias-py",
        distinct_id: "py-anon",
        timestamp: RECEIVED,
        options: { process_person_profile: true },
        properties: { distinct_id: "py-anon", alias: "py-user", ...PY_V1_LIB },
      },
      {
        event: "$create_alias",
        uuid: "alias-node",
        distinct_id: "node-user",
        timestamp: RECEIVED,
        options: { process_person_profile: true },
        properties: { distinct_id: "node-user", alias: "node-anon", ...NODE_V1_LIB },
      },
    ]);
    expect(aliasRes.identityEdges).toEqual([
      expect.objectContaining({ from_id: "py-user", to_id: "py-anon", edge_type: "alias" }),
      expect.objectContaining({ from_id: "node-anon", to_id: "node-user", edge_type: "alias" }),
    ]);
    expect(aliasRes.events[0]?.properties.alias).toBe("py-user");
    expect(aliasRes.events[1]?.properties.alias).toBe("node-anon");

    // 5. Standalone $set / $set_once stay event_kind='track' with $set -> traits and $set_once in properties.
    const setRes = await runV1([
      {
        event: "$set",
        uuid: "set-1",
        distinct_id: "u1",
        timestamp: RECEIVED,
        options: { process_person_profile: true },
        properties: { $set: { plan: "pro" }, ...PY_V1_LIB },
      },
      {
        event: "$set_once",
        uuid: "set-once-1",
        distinct_id: "u1",
        timestamp: RECEIVED,
        options: { process_person_profile: true },
        properties: { $set_once: { first_seen: "2026-12-09" }, ...PY_V1_LIB },
      },
    ]);
    expect(setRes.events[0]).toMatchObject({
      event_kind: "track",
      event_name: "$set",
      traits: { plan: "pro" },
    });
    expect(Object.hasOwn(setRes.events[0]?.properties ?? {}, "$set")).toBe(false);
    expect(setRes.events[1]).toMatchObject({
      event_kind: "track",
      event_name: "$set_once",
    });
    expect(setRes.events[1]?.traits).toBeUndefined();
    expect(setRes.events[1]?.properties.$set_once).toEqual({ first_seen: "2026-12-09" });
  });

  it("6.3.posthog-v1#distinct-id-identify-groupidentify-create-alias-set-set-once applies the cookieless sentinel rule (#252): no edge on either side, $identify anonymous_id NULL", async () => {
    const sentinel = "$posthog_cookieless";
    const res = await runV1([
      {
        event: "$identify",
        uuid: "v1-cl-1",
        distinct_id: "user-cl",
        options: { cookieless_mode: "always" },
        properties: { $anon_distinct_id: sentinel, ...RN_V1_LIB },
      },
      {
        event: "$create_alias",
        uuid: "v1-cl-2",
        distinct_id: "user-cl",
        properties: { alias: sentinel, ...RN_V1_LIB },
      },
      {
        event: "$create_alias",
        uuid: "v1-cl-3",
        distinct_id: sentinel,
        properties: { alias: "alias-cl", ...RN_V1_LIB },
      },
    ]);
    expect(res.events).toHaveLength(3);
    expect(res.events[0]).toMatchObject({ distinct_id_kind: "user", user_id: "user-cl" });
    expect(res.events[0]?.anonymous_id).toBeUndefined();
    expect(res.identityEdges).toEqual([]);
  });

  it("6.3.posthog-v1#properties-context-platform-country-code-snapshot enforces context moves, Decision #19 sender classification, and $snapshot discard", async () => {
    // Python & Node server SDKs -> platform='server', NULL device columns, no Geo, $is_server stays in properties.
    const pyRow = await oneV1(
      {
        event: "order_completed",
        properties: {
          ...PY_V1_LIB,
          $os: "Mac OS X",
          $os_version: "27.2.1",
          $app_version: "9.9.9",
          $groups: { company: "acme" },
        },
      },
      { geo: SEOUL },
    );
    expect(pyRow.platform).toBe("server");
    expect(pyRow.os_name).toBeUndefined();
    expect(pyRow.os_version).toBeUndefined();
    expect(pyRow.app_version).toBeUndefined();
    expect(pyRow.country_code).toBeUndefined();
    expect(pyRow.properties.$is_server).toBe(true);
    expect(pyRow.context).toMatchObject({
      library: { name: "posthog-python", version: "8.15.2" },
      hapsu: { groups: { company: "acme" } },
    });

    const nodeRow = await oneV1(
      {
        event: "order_completed",
        properties: { ...NODE_V1_LIB, $os_name: "iOS", $device_model: "iPhone16,1" },
      },
      { geo: SEOUL },
    );
    expect(nodeRow.platform).toBe("server");
    expect(nodeRow.country_code).toBeUndefined();

    // RN 5.1.0 -> explicit client SDK, platform from $os_name, Geo enriched unless $geoip_disable.
    const rnRow = await oneV1(
      {
        event: "order_completed",
        session_id: "rn-sess",
        properties: { ...RN_V1_LIB, $device_type: "Mobile" },
      },
      { geo: SEOUL },
    );
    expect(rnRow.platform).toBe("ios");
    expect(rnRow.os_name).toBe("ios");
    expect(rnRow.os_version).toBe("27.2");
    expect(rnRow.app_version).toBe("1.0.0");
    expect(rnRow.country_code).toBe("KR");
    expect(rnRow.context).toMatchObject({
      hapsu: { device_class: "Mobile", geo: { region: "Seoul", city: "Seoul" } },
    });

    // Unlisted $lib with mobile device proof -> inferred client; without proof (even with $is_server: true) -> unknown.
    const inferred = await oneV1(
      {
        event: "custom",
        properties: {
          $lib: "custom-mobile-sdk",
          $os_name: "Android",
          $device_model: "Pixel 9",
        },
      },
      { geo: SEOUL },
    );
    expect(inferred.platform).toBe("android");
    expect(inferred.country_code).toBe("KR");
    expect(inferred.context).toMatchObject({ hapsu: { sender_inferred: true } });

    const unlistedServerFlag = await oneV1(
      {
        event: "custom",
        properties: { $lib: "custom-unlisted", $is_server: true },
      },
      { geo: SEOUL },
    );
    expect(unlistedServerFlag.platform).toBe("unknown");
    expect(unlistedServerFlag.country_code).toBeUndefined();
    expect(unlistedServerFlag.properties.$is_server).toBe(true);

    // $snapshot is discarded on receipt.
    const snap = await runV1([{ event: "$snapshot", distinct_id: "u1", uuid: "s1" }]);
    expect(snap.events).toEqual([]);
    expect(snap.rejected).toEqual([]);
    expect(snap.discarded).toEqual({ [SNAPSHOT_DISCARD_REASON]: 1 });
  });

  it("6.3.posthog-v1#source-protocol-normalization-version emits source_protocol='posthog' and NORMALIZATION_VERSION=2", async () => {
    const row = await oneV1({ event: "order_completed", properties: PY_V1_LIB });
    expect(row.source_protocol).toBe("posthog");
    expect(row.normalization_version).toBe(NORMALIZATION_VERSION);
    expect(row.normalization_version).toBe(2);
  });
});
