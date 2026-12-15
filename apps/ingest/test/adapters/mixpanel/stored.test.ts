// spec: 6.9.mixpanel
import { NORMALIZATION_VERSION } from "@hapsu/core";
import { eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import {
  INSERT_ID_MISSING_NOTE,
  isKnownTimezone,
  MIXPANEL_IMPORT_TIME_UNUSABLE,
  MixpanelProjectTimezone,
  MixpanelTimezoneGuard,
  type NormalizeStoredMixpanelOptions,
  normalizeMixpanelTrackRecord,
  normalizeStoredMixpanelEvent,
  type StoredMixpanelOutcome,
  storedMixpanelIdentity,
  storedMixpanelTimes,
} from "../../../src/adapters/mixpanel/index.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.9.mixpanel#everything-not-listed-below",
  "6.9.mixpanel#project-id",
  "6.9.mixpanel#event-id",
  "6.9.mixpanel#received-at",
  "6.9.mixpanel#original-at-occurred-at-time-basis-sent-at",
  "6.9.mixpanel#ingest-ts",
  "6.9.mixpanel#distinct-id-kind",
  "6.9.mixpanel#country-code-context-hapsu-geo",
  "6.9.mixpanel#keys-mixpanel-added-on-its-servers",
  "6.9.mixpanel#identity-edges",
  "6.9.mixpanel#timezone-run-guard",
  "6.9.mixpanel#discards-quarantine-and-stream-integrity",
] as const;

type Props = Record<string, unknown>;

const UTC = new MixpanelProjectTimezone("UTC");
const MINUTE = 60_000;
const DAY = 86_400_000;
/** 2026-06-10T10:00:00.123Z */
const T = Date.UTC(2026, 5, 10, 10, 0, 0, 123);
const S = T + 2_000;

const iso = (ms: number) => new Date(ms).toISOString().replace("Z", "000Z");

/** An export record as a React Native app's event comes back, with every server-added key. */
function stored(props: Props = {}, event: unknown = "Order Completed"): Record<string, unknown> {
  return {
    event,
    properties: {
      time: T,
      distinct_id: "user-1",
      $user_id: "user-1",
      $device_id: "device-1",
      $insert_id: "insert-1",
      mp_lib: "react-native",
      $lib_version: "3.1.0",
      $os: "iOS",
      $os_version: "18.1",
      amount: 4200,
      $mp_api_endpoint: "api.mixpanel.com",
      $mp_api_timestamp_ms: S,
      $mp_event_size: 512,
      $mp_raw_user_agent: "okhttp/4",
      mp_processing_time_ms: S + 500,
      mp_country_code: "KR",
      $region: "Seoul",
      $city: "Gangnam-gu",
      ...props,
    },
  };
}

function normalize(
  event: unknown,
  options: Partial<NormalizeStoredMixpanelOptions> = {},
): Promise<StoredMixpanelOutcome> {
  return normalizeStoredMixpanelEvent(event, { projectId: "my-app", timezone: UTC, ...options });
}

async function row(event: unknown, options: Partial<NormalizeStoredMixpanelOptions> = {}) {
  const outcome = await normalize(event, options);
  if (outcome.kind !== "row") throw new Error(`rejected: ${outcome.reason}`);
  return outcome;
}

const ROW_TESTS: Record<(typeof COVERED_ROWS)[number], () => Promise<void>> = {
  "6.9.mixpanel#everything-not-listed-below": async () => {
    const { row: imported, edge } = await row(stored({ ip: "203.0.113.7" }), {
      privacy: { collectIp: true, collectUserAgent: true, stripUrlQuery: false },
    });
    // The same event through live `/track`, without the keys only Mixpanel's servers add.
    const live = await normalizeMixpanelTrackRecord(
      {
        record: {
          event: "Order Completed",
          properties: {
            time: T,
            distinct_id: "user-1",
            $user_id: "user-1",
            $device_id: "device-1",
            $insert_id: "insert-1",
            mp_lib: "react-native",
            $lib_version: "3.1.0",
            $os: "iOS",
            $os_version: "18.1",
            amount: 4200,
          },
        },
        tokenStatus: "ok",
      },
      false,
      {
        projectId: "my-app",
        receivedAt: new Date(S),
        geo: { country: "KR", region: "Seoul", city: "Gangnam-gu" },
      },
    );
    if (!live.ok) throw new Error(live.reason);
    const { __ingest_ts: _a, ...eventsRow } = imported;
    expect(eventsRow).toEqual(live.row);
    expect(eventsRow).toMatchObject({
      source_protocol: "mixpanel",
      normalization_version: NORMALIZATION_VERSION,
      platform: "ios",
    });
    expect(imported.traits ?? null).toBeNull();
    expect(JSON.stringify(imported)).not.toContain("203.0.113.7");
    expect(eventsRowSchema.safeParse(eventsRow).success).toBe(true);
    const { __ingest_ts: _b, ...edgesRow } = edge ?? { __ingest_ts: "" };
    expect(identityEdgesRowSchema.safeParse(edgesRow).success).toBe(true);
  },

  "6.9.mixpanel#project-id": async () => {
    const outcome = await row(stored({ project_id: "other" }), { projectId: "shop" });
    expect(outcome.row.project_id).toBe("shop");
    expect(outcome.edge?.project_id).toBe("shop");
  },

  "6.9.mixpanel#event-id": async () => {
    const withId = await row(stored());
    expect(withId.row.event_id).toBe("insert-1");
    expect(withId.notes).toBeUndefined();

    const missing = await row(stored({ $insert_id: undefined }));
    expect(missing.row.event_id).toMatch(/^h1:[0-9a-f]{64}$/);
    expect(missing.notes).toEqual([INSERT_ID_MISSING_NOTE]);
    // The server's own stamps differ between exports and must not reach the hash.
    const again = await row(stored({ $insert_id: undefined, mp_processing_time_ms: S + 9_000 }));
    expect(again.row.event_id).toBe(missing.row.event_id);
  },

  "6.9.mixpanel#received-at": async () => {
    const at = async (props: Props) => (await row(stored(props))).row.received_at;
    const gap = (ms: number) => ({ $mp_api_timestamp_ms: T + ms, mp_processing_time_ms: T + ms });
    expect(await at({})).toBe(iso(S));
    // Both ends of `-5 min <= s - t <= 5 days`, then one millisecond past each.
    expect(await at(gap(-5 * MINUTE))).toBe(iso(T - 5 * MINUTE));
    expect(await at(gap(-5 * MINUTE - 1))).toBe(iso(T));
    expect(await at(gap(5 * DAY))).toBe(iso(T + 5 * DAY));
    expect(await at(gap(5 * DAY + 1))).toBe(iso(T));
    // The stamp falls back to the processing time, then to the event time.
    expect(await at({ $mp_api_timestamp_ms: undefined })).toBe(iso(S + 500));
    expect(await at({ $mp_api_timestamp_ms: "soon" })).toBe(iso(S + 500));
    expect(await at({ $mp_api_timestamp_ms: undefined, mp_processing_time_ms: undefined })).toBe(
      iso(T),
    );
    // Only the stamp is usable.
    expect(await at({ time: undefined })).toBe(iso(S));
    expect(await at({ time: "yesterday" })).toBe(iso(S));
    // Neither: never the wall clock.
    const none = { time: -1, $mp_api_timestamp_ms: null, mp_processing_time_ms: null };
    expect(await normalize(stored(none))).toEqual({
      kind: "rejected",
      reason: MIXPANEL_IMPORT_TIME_UNUSABLE,
    });
  },

  "6.9.mixpanel#original-at-occurred-at-time-basis-sent-at": async () => {
    const times = async (props: Props, zone = UTC) => {
      const { row: r } = await row(stored(props), { timezone: zone });
      return [r.original_at ?? null, r.occurred_at, r.time_basis, r.sent_at ?? null];
    };
    expect(await times({})).toEqual([iso(T), iso(T), "client", null]);
    // Backfilled 90 days later: kept as client time, not reset to the import date.
    expect(await times({ $mp_api_timestamp_ms: T + 90 * DAY })).toEqual([
      iso(T),
      iso(T),
      "client",
      null,
    ]);
    expect(await times({ time: undefined })).toEqual([null, iso(S), "received", null]);
    expect(await times({ time: "yesterday" })).toEqual([null, iso(S), "invalid", null]);
    // 10:00 in Seoul is 01:00 UTC.
    const seoul = new MixpanelProjectTimezone("Asia/Seoul");
    expect(await times({ $mp_api_timestamp_ms: T - 9 * 60 * MINUTE + 2_000 }, seoul)).toEqual([
      iso(T - 9 * 60 * MINUTE),
      iso(T - 9 * 60 * MINUTE),
      "client",
      null,
    ]);
  },

  "6.9.mixpanel#ingest-ts": async () => {
    for (const props of [{}, { $mp_api_timestamp_ms: T + 90 * DAY }, { time: undefined }]) {
      const { row: r, edge } = await row(stored(props));
      expect(r.__ingest_ts).toBe(r.received_at);
      expect(edge?.__ingest_ts).toBe(r.received_at);
      const lead = Date.parse(r.occurred_at) - Date.parse(r.received_at);
      expect(lead).toBeLessThanOrEqual(5 * MINUTE);
      expect(lead).toBeGreaterThanOrEqual(-30 * DAY);
      // The stager drops rows by this value before full normalization, so the two must agree.
      const early = storedMixpanelTimes(stored(props), UTC).receivedMicros as number;
      expect(iso(early / 1_000)).toBe(r.__ingest_ts);
    }
  },

  "6.9.mixpanel#distinct-id-kind": async () => {
    const kind = async (props: Props) => (await row(stored(props))).row.distinct_id_kind;
    expect(await kind({})).toBe("user");
    expect(await kind({ distinct_id: "$device:device-1", $user_id: undefined })).toBe("anonymous");
    // A pre-login event that Mixpanel rewrote to the account's canonical ID.
    expect(await kind({ distinct_id: "user-1", $user_id: undefined })).toBe("unknown");
    // Mixpanel fills `$user_id` (equal to `distinct_id`) on exported events the client sent
    // without one. It is kept, so the row is `user` and carries `user_id`.
    const filled = (await row(stored({ distinct_id: "seed-marker", $user_id: "seed-marker" }))).row;
    expect(filled).toMatchObject({ distinct_id_kind: "user", user_id: "seed-marker" });
  },

  "6.9.mixpanel#country-code-context-hapsu-geo": async () => {
    const client = (await row(stored())).row;
    expect(client.country_code).toBe("KR");
    expect(client.context).toMatchObject({
      hapsu: { geo: { region: "Seoul", city: "Gangnam-gu" } },
    });
    for (const lib of ["python", "my-own-sender", undefined]) {
      const other = (await row(stored({ mp_lib: lib }))).row;
      expect(other.country_code ?? null).toBeNull();
      expect(JSON.stringify(other.context)).not.toContain("Seoul");
    }
  },

  "6.9.mixpanel#keys-mixpanel-added-on-its-servers": async () => {
    // `$import` marks `/import` rows. The ID merge keys are on events Mixpanel's ID merge rewrote
    // (#284). Each is dropped on its own and together.
    const added = {
      $import: true,
      $distinct_id_before_identity: "$device:device-1",
      $is_reshuffled: true,
      $preshuffle_distinct_id: "$device:device-1",
    };
    const base = { $insert_id: "insert-1", amount: 4200 };
    for (const [key, value] of Object.entries(added)) {
      expect((await row(stored({ [key]: value }))).row.properties).toEqual(base);
    }
    const { row: r } = await row(stored(added));
    expect(r.properties).toEqual(base);
    // Dropped after use: the receive stamp still sets `received_at`.
    expect(r.received_at).toBe(iso(S));
  },

  "6.9.mixpanel#identity-edges": async () => {
    const edge = async (props: Props, event?: string) => {
      const e = (await row(stored(props, event))).edge;
      return e && [e.edge_type, e.from_id, e.to_id];
    };
    const observed = ["observed", "$device:device-1", "user-1"];
    expect(await edge({})).toEqual(observed);
    expect(await edge({ mp_lib: "web" }, "$mp_web_page_view")).toEqual(observed);
    expect((await row(stored())).edge).toMatchObject({
      received_at: iso(S),
      __ingest_ts: iso(S),
      event_id: "insert-1",
    });
    expect(await edge({ $user_id: undefined })).toBeNull();
    expect(await edge({ $device_id: undefined })).toBeNull();
    // A `$user_id` that Mixpanel filled in still links the device: an import-only observed edge.
    expect(await edge({ distinct_id: "user-9", $user_id: "user-9" })).toEqual([
      "observed",
      "$device:device-1",
      "user-9",
    ]);
    // Placeholder IDs join strangers, so they link nothing.
    expect(await edge({ $device_id: "guest" })).toBeNull();
    expect(await edge({ $user_id: "undefined" })).toBeNull();
    // `$create_alias` and `$identify` keep their live mapping.
    expect(await edge({ distinct_id: "user-1", alias: "nick" }, "$create_alias")).toEqual([
      "alias",
      "user-1",
      "nick",
    ]);
    expect(
      await edge({ $identified_id: "user-1", $anon_distinct_id: "$device:device-1" }, "$identify"),
    ).toEqual(["identify", "$device:device-1", "user-1"]);
    // `$merge` joins two accounts, which the import does not do. It is a plain event.
    expect((await row(stored({}, "$merge"))).row.event_kind).toBe("track");
  },

  "6.9.mixpanel#timezone-run-guard": async () => {
    const guard = (ahead: number, total: number, aheadMs = 9 * 60 * MINUTE) => {
      const g = new MixpanelTimezoneGuard();
      for (let i = 0; i < total; i++) {
        const stamp = i < ahead ? T - aheadMs : T;
        g.observe(storedMixpanelTimes(stored({ $mp_api_timestamp_ms: stamp }), UTC));
      }
      return g;
    };
    expect(guard(1, 100).mismatch).toBe(false);
    expect(guard(2, 100).mismatch).toBe(true);
    expect(guard(100, 100, 5 * MINUTE).mismatch).toBe(false);
    expect(guard(0, 0).mismatch).toBe(false);
    // Rows without both stamps are not evidence either way.
    const g = guard(1, 100);
    const unstamped = { $mp_api_timestamp_ms: undefined, mp_processing_time_ms: undefined };
    g.observe(storedMixpanelTimes(stored(unstamped), UTC));
    g.observe(storedMixpanelTimes(stored({ time: undefined }), UTC));
    expect([g.rowsAhead, g.rowsWithBothStamps]).toEqual([1, 100]);
  },

  "6.9.mixpanel#discards-quarantine-and-stream-integrity": async () => {
    const reason = async (event: unknown, options?: Partial<NormalizeStoredMixpanelOptions>) => {
      const outcome = await normalize(event, options);
      return outcome.kind === "rejected" ? outcome.reason : null;
    };
    const noIds = { distinct_id: undefined, $user_id: undefined, $device_id: undefined };
    expect(await reason(stored(noIds))).toBe("mixpanel.missing_distinct_id");
    expect(await reason(stored({}, ""))).toBe("mixpanel.event_name_missing");
    expect(await reason(stored({ distinct_id: "x".repeat(2_000) }))).toBe(
      "mixpanel.invalid_distinct_id.too_long",
    );
    expect(await reason("not an object")).toBe(MIXPANEL_IMPORT_TIME_UNUSABLE);
    expect(await reason(stored({ big: "x".repeat(400_000) }))).toBe(
      "mixpanel.properties_too_large",
    );
    expect(await reason(stored(), { limits: { maxRowBytes: 100 } })).toBe(
      "mixpanel.import_row_too_large",
    );
  },
};

describe("6.9.mixpanel row rules", () => {
  it.each(COVERED_ROWS)("%s", async (id) => {
    expect(ROW_TESTS[id]).toBeTypeOf("function");
    await ROW_TESTS[id]();
  });
});

describe("retry determinism", () => {
  it("never gives a random ID to a record without $insert_id and a usable time", async () => {
    const event = stored({ $insert_id: undefined, time: undefined });
    const first = await row(event);
    const second = await row(event);
    expect(first.row.event_id).toMatch(/^h1:/);
    expect(second).toEqual(first);
    expect(first.edge?.event_id).toBe(first.row.event_id);
    expect(first.row.original_at ?? null).toBeNull();
    const other = await row(
      stored({ $insert_id: undefined, time: undefined, $mp_api_timestamp_ms: S + 1 }),
    );
    expect(other.row.event_id).not.toBe(first.row.event_id);
  });
});

describe("a time that leaves the supported range when converted to UTC", () => {
  const seoul = new MixpanelProjectTimezone("Asia/Seoul");
  const newYork = new MixpanelProjectTimezone("America/New_York");
  const none = { $mp_api_timestamp_ms: undefined, mp_processing_time_ms: undefined };

  it.each([
    // 2000-01-01 01:00 in Seoul is 1999-12-31 16:00 UTC.
    ["before 2000, as a number", seoul, Date.UTC(2000, 0, 1, 1)],
    ["before 2000, as a string", seoul, "2000-01-01T01:00:00"],
    // 2199-12-31 23:00 in New York is 2200-01-01 04:00 UTC.
    ["after 2199, as a number", newYork, Date.UTC(2199, 11, 31, 23)],
    ["after 2199, as a string", newYork, "2199-12-31T23:00:00"],
  ])("is unusable: %s", async (_label, timezone, time) => {
    expect(await normalize(stored({ time, ...none }), { timezone })).toEqual({
      kind: "rejected",
      reason: MIXPANEL_IMPORT_TIME_UNUSABLE,
    });

    const event = stored({ time, $insert_id: undefined });
    const { row: r } = await row(event, { timezone });
    expect([r.original_at ?? null, r.occurred_at, r.received_at, r.time_basis]).toEqual([
      null,
      iso(S),
      iso(S),
      "invalid",
    ]);
    expect(r.event_id).toMatch(/^h1:/);

    const guard = new MixpanelTimezoneGuard();
    guard.observe(storedMixpanelTimes(event, timezone));
    expect([guard.rowsWithBothStamps, guard.rowsAhead]).toEqual([0, 0]);
  });

  it("keeps the first and last instants inside the range", async () => {
    const first = stored({ time: Date.UTC(2000, 0, 1, 9), ...none });
    expect((await row(first, { timezone: seoul })).row.received_at).toBe(
      "2000-01-01T00:00:00.000000Z",
    );
    const last = stored({ time: Date.UTC(2199, 11, 31, 18, 59, 59), ...none });
    expect((await row(last, { timezone: newYork })).row.received_at).toBe(
      "2199-12-31T23:59:59.000000Z",
    );
  });
});

describe("MixpanelProjectTimezone", () => {
  const utc = (zone: string, wall: string) =>
    new Date(
      new MixpanelProjectTimezone(zone).toUtcMicros(Date.parse(`${wall}Z`) * 1_000) / 1_000,
    ).toISOString();

  it.each([
    ["Asia/Seoul", "2026-06-10T09:30:00", "2026-06-10T00:30:00.000Z"],
    ["Asia/Kolkata", "2026-06-10T05:30:00", "2026-06-10T00:00:00.000Z"],
    ["America/New_York", "2026-01-10T09:00:00", "2026-01-10T14:00:00.000Z"],
    ["America/New_York", "2026-07-10T09:00:00", "2026-07-10T13:00:00.000Z"],
    // 01:30 happens twice on 1 November 2026: the first time still in daylight time.
    ["America/New_York", "2026-11-01T01:30:00", "2026-11-01T05:30:00.000Z"],
    ["America/New_York", "2026-11-01T02:30:00", "2026-11-01T07:30:00.000Z"],
    ["Europe/London", "2026-10-25T01:30:00", "2026-10-25T00:30:00.000Z"],
    // 02:30 does not exist on 8 March 2026: read with the offset before the change.
    ["America/New_York", "2026-03-08T02:30:00", "2026-03-08T07:30:00.000Z"],
    ["America/New_York", "2026-03-08T01:59:59", "2026-03-08T06:59:59.000Z"],
    ["America/New_York", "2026-03-08T03:00:00", "2026-03-08T07:00:00.000Z"],
  ])("%s %s is %s", (zone, wall, expected) => {
    expect(utc(zone, wall)).toBe(expected);
  });

  it("leaves a time string with its own offset alone", () => {
    const seoul = new MixpanelProjectTimezone("Asia/Seoul");
    const at = (time: string) => storedMixpanelTimes(stored({ time }), seoul).eventMicros;
    expect(at("2026-06-10T09:00:00Z")).toBe(Date.UTC(2026, 5, 10, 9) * 1_000);
    expect(at("2026-06-10T09:00:00+09:00")).toBe(Date.UTC(2026, 5, 10, 0) * 1_000);
    expect(at("2026-06-10T09:00:00")).toBe(Date.UTC(2026, 5, 10, 0) * 1_000);
  });

  it("knows which zone names exist", () => {
    expect(isKnownTimezone("America/New_York")).toBe(true);
    expect(isKnownTimezone("Mars/Olympus")).toBe(false);
    expect(new MixpanelProjectTimezone("Etc/UTC").isUtc).toBe(true);
    expect(() => new MixpanelProjectTimezone("Mars/Olympus")).toThrow(RangeError);
  });
});

it("names a record the way its row would be named", () => {
  expect(storedMixpanelIdentity(stored({}, "$mp_web_page_view"))).toEqual({
    eventName: "$pageview",
    insertId: "insert-1",
  });
  expect(storedMixpanelIdentity({ event: " " })).toEqual({ eventName: null, insertId: "" });
  expect(storedMixpanelIdentity(null)).toEqual({ eventName: null, insertId: "" });
});

describe("#252 shared IDs in history import", () => {
  const exempt = () =>
    stored(
      {
        distinct_id: undefined,
        $user_id: undefined,
        $device_id: undefined,
        $insert_id: undefined,
        $mp_exempt: true,
        mp_lib: "web",
      },
      "$mp_web_page_view",
    );

  it("an exported exempt event without $insert_id gets the same h1: ID on every normalisation", async () => {
    const first = await normalize(exempt());
    const second = await normalize(exempt());
    expect(first.kind).toBe("row");
    expect(second.kind).toBe("row");
    if (first.kind !== "row" || second.kind !== "row") return;
    expect(first.row).toMatchObject({ distinct_id: "$mp_exempt", distinct_id_kind: "shared" });
    expect(first.row.event_id).toMatch(/^h1:/);
    expect(second.row.event_id).toBe(first.row.event_id);
    expect(first.notes).toEqual([INSERT_ID_MISSING_NOTE]);
    expect(first.edge).toBeNull();
  });

  it.each([["$mp_exempt"], ["$posthog_cookieless"]])(
    "an imported $create_alias with %s on either side writes no edge",
    async (shared) => {
      for (const [from, alias] of [
        ["user-1", shared],
        [shared, "user-1"],
      ]) {
        const out = await normalize(
          stored(
            { distinct_id: from, $user_id: undefined, $device_id: undefined, alias },
            "$create_alias",
          ),
        );
        expect(out.kind).toBe("row");
        if (out.kind === "row") expect(out.edge, `${from} -> ${alias}`).toBeNull();
      }
    },
  );

  it("control: an imported $create_alias between two ordinary IDs writes an edge", async () => {
    const out = await normalize(
      stored(
        { distinct_id: "user-1", $user_id: undefined, $device_id: undefined, alias: "user-2" },
        "$create_alias",
      ),
    );
    expect(out.kind === "row" && out.edge).toMatchObject({ from_id: "user-1", to_id: "user-2" });
  });
});
