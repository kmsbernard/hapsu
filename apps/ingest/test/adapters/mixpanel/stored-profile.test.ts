// spec: 6.9.mixpanel-profiles
import { NORMALIZATION_VERSION } from "@hapsu/core";
import { eventsRowSchema } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import {
  EMPTY_PROFILE,
  MixpanelProjectTimezone,
  type NormalizeStoredMixpanelProfileOptions,
  normalizeMixpanelEngageRecord,
  normalizeStoredMixpanelProfile,
} from "../../../src/adapters/mixpanel/index.ts";

// The two rows about fetching and verifying are covered in packages/cli/test/import-mixpanel-profiles.test.ts.
// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.9.mixpanel-profiles#everything-not-listed-below",
  "6.9.mixpanel-profiles#event-kind-event-name",
  "6.9.mixpanel-profiles#distinct-id-distinct-id-kind",
  "6.9.mixpanel-profiles#traits",
  "6.9.mixpanel-profiles#removed-and-privacy-stripped-keys",
  "6.9.mixpanel-profiles#received-at-ingest-ts",
  "6.9.mixpanel-profiles#occurred-at-original-at-time-basis",
  "6.9.mixpanel-profiles#event-id",
] as const;

type Props = Record<string, unknown>;
type Imported = { occurred_at: string; received_at: string; traits?: unknown };

const S = "2026-06-17";
const S_MIDNIGHT = "2026-06-17T00:00:00.000000Z";
const S_MINUS_30 = "2026-05-18T00:00:00.000000Z";
const LAST_SEEN = "2026-06-10T10:00:00";

const PROPS: Props = {
  $email: "ada@example.com",
  $name: "Ada",
  $created: "2025-01-02T03:04:05",
  $last_seen: LAST_SEEN,
  $transactions: [{ $amount: 5 }],
  $country_code: "KR",
  $region: "Seoul",
  $city: "Gangnam-gu",
  $timezone: "Asia/Seoul",
  plan: "pro",
};

const profile = (props: Props = {}, id: unknown = "user-1") => ({
  $distinct_id: id,
  $properties: { ...PROPS, ...props },
});

const normalize = (value: unknown, options: Partial<NormalizeStoredMixpanelProfileOptions> = {}) =>
  normalizeStoredMixpanelProfile(value, {
    projectId: "my-app",
    snapshotDay: S,
    timezone: new MixpanelProjectTimezone("UTC"),
    ...options,
  });

async function row(value: unknown, options: Partial<NormalizeStoredMixpanelProfileOptions> = {}) {
  const outcome = await normalize(value, options);
  if (outcome.kind !== "row") throw new Error(`${outcome.kind}: ${outcome.reason}`);
  return outcome.row;
}

/** A live `/engage` `$set`, as the SDK sends it. */
async function live($set: Props, at: string) {
  const outcome = await normalizeMixpanelEngageRecord(
    { record: { $distinct_id: "user-1", $time: Date.parse(at), $set }, tokenStatus: "ok" },
    { projectId: "my-app", receivedAt: new Date(at), geo: null },
  );
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome.row;
}

const ROW_TESTS: Record<(typeof COVERED_ROWS)[number], () => Promise<void>> = {
  "6.9.mixpanel-profiles#everything-not-listed-below": async () => {
    const { __ingest_ts: _, ...imported } = await row(profile());
    expect(imported).toMatchObject({
      project_id: "my-app",
      source_protocol: "mixpanel",
      normalization_version: NORMALIZATION_VERSION,
      platform: "unknown",
      properties: {},
      context: {},
    });
    expect(imported.sdk_name ?? null).toBeNull();
    expect(imported.sdk_version ?? null).toBeNull();
    expect(imported.country_code ?? null).toBeNull();
    expect(eventsRowSchema.safeParse(imported).success).toBe(true);
    // Except for its time and ID it is the row a live `$set` of the same traits writes.
    const sent = await live(PROPS, "2026-06-10T10:00:00Z");
    const timeAndId = ["event_id", "received_at", "occurred_at", "original_at", "time_basis"];
    const rest = (r: object) =>
      Object.fromEntries(Object.entries(r).filter(([key]) => !timeAndId.includes(key)));
    expect(rest(imported)).toEqual(rest(sent));
  },

  "6.9.mixpanel-profiles#event-kind-event-name": async () => {
    expect(await row(profile())).toMatchObject({
      event_kind: "identify",
      event_name: "$identify",
    });
  },

  "6.9.mixpanel-profiles#distinct-id-distinct-id-kind": async () => {
    for (const [id, distinct_id, distinct_id_kind] of [
      ["user-1", "user-1", "unknown"],
      [4, "4", "unknown"],
      ["$device:abc", "$device:abc", "anonymous"],
    ] as const) {
      const imported = await row(profile({}, id));
      expect(imported).toMatchObject({ distinct_id, distinct_id_kind });
      expect(imported.user_id ?? null).toBeNull();
      expect(imported.anonymous_id ?? null).toBeNull();
    }
  },

  "6.9.mixpanel-profiles#traits": async () => {
    expect((await row(profile())).traits).toEqual(PROPS);
    // A key every JavaScript object already has is an ordinary trait.
    const odd = JSON.parse('{"$distinct_id":"u","$properties":{"__proto__":"x","plan":"pro"}}');
    expect(JSON.parse(JSON.stringify((await row(odd)).traits))).toEqual(
      JSON.parse('{"__proto__":"x","plan":"pro"}'),
    );
  },

  "6.9.mixpanel-profiles#removed-and-privacy-stripped-keys": async () => {
    const value = profile({
      $ip: "203.0.113.7",
      ip: "203.0.113.8",
      $ios_devices: ["apns-token"],
      $android_devices: ["fcm-token"],
      $user_id: "server-user",
      $device_id: "server-device",
      $initial_referrer: "https://a.example/x?q=1",
      $referrer: "https://b.example/y?q=2",
      $current_url: "https://c.example/z?q=3",
    });
    const privacy = { collectIp: true, collectUserAgent: true, stripUrlQuery: false };
    const kept = await row(value, { privacy });
    expect(JSON.stringify(kept)).not.toMatch(/203\.0\.113|apns-token|fcm-token/);
    // Mixpanel adds `$user_id` and `$device_id` to profiles on its servers; both are dropped.
    expect(kept.traits).not.toHaveProperty("$user_id");
    expect(kept.traits).not.toHaveProperty("$device_id");
    expect(JSON.stringify(kept)).not.toMatch(/server-user|server-device/);
    expect(Object.keys(kept.traits as Props)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^\$?ip$|_devices$/)]),
    );
    expect(kept.traits).toMatchObject({ $referrer: "https://b.example/y?q=2" });

    const stripped = await row(value, { privacy: { ...privacy, stripUrlQuery: true } });
    expect(stripped.traits).toMatchObject({
      $initial_referrer: "https://a.example/x",
      $referrer: "https://b.example/y",
      $current_url: "https://c.example/z",
    });
  },

  "6.9.mixpanel-profiles#received-at-ingest-ts": async () => {
    for (const lastSeen of [LAST_SEEN, "2020-01-01T00:00:00", undefined]) {
      expect(await row(profile({ $last_seen: lastSeen }))).toMatchObject({
        received_at: S_MIDNIGHT,
        __ingest_ts: S_MIDNIGHT,
      });
    }
  },

  "6.9.mixpanel-profiles#occurred-at-original-at-time-basis": async () => {
    for (const [lastSeen, expected] of [
      [LAST_SEEN, "2026-06-10T10:00:00.000000Z"],
      ["2026-05-18T00:00:00", S_MINUS_30],
      ["2026-05-17T23:59:59", S_MINUS_30],
      ["2020-01-01T00:00:00", S_MINUS_30],
      ["2026-06-17T00:00:00", S_MIDNIGHT],
      ["2026-06-19T08:00:00", S_MIDNIGHT],
      [undefined, S_MINUS_30],
      ["yesterday", S_MINUS_30],
      [{ at: 1 }, S_MINUS_30],
    ] as const) {
      const imported = await row(profile({ $last_seen: lastSeen }));
      expect(imported, String(lastSeen)).toMatchObject({
        occurred_at: expected,
        original_at: expected,
        time_basis: "client",
      });
      // The real value stays readable.
      expect((imported.traits as Props).$last_seen).toEqual(lastSeen);
    }
    const seoul = await row(profile(), { timezone: new MixpanelProjectTimezone("Asia/Seoul") });
    expect(seoul.occurred_at).toBe("2026-06-10T01:00:00.000000Z");
  },

  "6.9.mixpanel-profiles#event-id": async () => {
    const id = async (lastSeen: unknown, snapshotDay: string) =>
      (await row(profile({ $last_seen: lastSeen }), { snapshotDay })).event_id;
    // Unchanged profiles keep their ID on every snapshot day, also where the limited time moves.
    for (const lastSeen of [LAST_SEEN, "2020-01-01T00:00:00", undefined, "yesterday"]) {
      const first = await id(lastSeen, S);
      expect(first).toMatch(/^h1:/);
      expect(await id(lastSeen, "2026-07-30"), String(lastSeen)).toBe(first);
    }
    const ids = await Promise.all(
      [
        LAST_SEEN,
        "2026-06-10T10:00:01",
        "2020-01-01T00:00:00",
        "2019-01-01T00:00:00",
        undefined,
      ].map((lastSeen) => id(lastSeen, S)),
    );
    expect(new Set(ids).size).toBe(ids.length);
  },
};

describe("Mixpanel profile rows", () => {
  it.each(COVERED_ROWS)("%s", async (id) => {
    expect(ROW_TESTS[id]).toBeTypeOf("function");
    await ROW_TESTS[id]();
  });

  it("lets a live value win over an older snapshot, and a snapshot over older live values", async () => {
    /** What the `user_traits` recipe keeps: the latest `occurred_at`, then `received_at`. */
    const latestPlan = (a: Imported, b: Imported) => {
      const rank = (r: Imported) => `${r.occurred_at} ${r.received_at}`;
      return ((rank(a) > rank(b) ? a : b).traits as Props).plan;
    };
    const snapshot = await row(profile({ plan: "free" }));
    const quiet = await row(profile({ plan: "free", $last_seen: "2025-12-01T00:00:00" }));
    const upgraded = await live({ plan: "pro" }, "2026-06-12T00:00:00Z");
    const before = await live({ plan: "trial" }, "2026-06-01T00:00:00Z");
    expect(latestPlan(snapshot, upgraded)).toBe("pro");
    expect(latestPlan(quiet, before)).toBe("trial");
    expect(latestPlan(snapshot, before)).toBe("free");
  });

  it("rejects a profile without a usable ID or with too much data, and skips an empty one", async () => {
    for (const id of [undefined, "", null, {}]) {
      expect(await normalize({ $distinct_id: id, $properties: PROPS })).toEqual({
        kind: "rejected",
        reason: expect.stringMatching(/^mixpanel\.(missing|invalid)_distinct_id/),
      });
    }
    expect((await normalize("not a profile")).kind).toBe("rejected");
    const large = await normalize(profile({ bio: "x".repeat(300 * 1024) }));
    expect(large).toMatchObject({ kind: "rejected", reason: expect.stringMatching(/^mixpanel\./) });
    for (const $properties of [{}, undefined, { $ip: "203.0.113.7", $ios_devices: ["t"] }]) {
      expect(await normalize({ $distinct_id: "user-1", $properties })).toEqual({
        kind: "discarded",
        reason: EMPTY_PROFILE,
      });
    }
    // Nothing is left once the query string is stripped.
    const search = { $distinct_id: "user-1", $properties: { current_url_search: "?q=1" } };
    const privacy = { collectIp: false, collectUserAgent: true, stripUrlQuery: true };
    expect((await normalize(search)).kind).toBe("row");
    expect(await normalize(search, { privacy })).toEqual({
      kind: "discarded",
      reason: EMPTY_PROFILE,
    });
  });
});
