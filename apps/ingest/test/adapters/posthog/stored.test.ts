import { NORMALIZATION_VERSION } from "@hapsu/core";
import { eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import {
  extractPostHogGeo,
  type ImportedEventsRow,
  type ImportedIdentityEdgesRow,
  isPostHogServerAddedKey,
  normalizeStoredPostHogBatch,
  normalizeStoredPostHogEvent,
  SNAPSHOT_DISCARD_REASON,
  type StoredPostHogEvent,
} from "../../../src/adapters/posthog/index.ts";
import { normalizePostHog } from "../../../src/adapters/posthog/normalize.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.9.rows#everything-not-listed-below",
  "6.9.rows#project-id",
  "6.9.rows#event-id",
  "6.9.rows#received-at-confirmed",
  "6.9.rows#original-at-occurred-at-time-basis-sent-at-confirmed",
  "6.9.rows#ingest-ts-confirmed",
  "6.9.rows#country-code-context-hapsu-geo",
  "6.9.rows#keys-posthog-added-on-its-servers",
  "6.9.rows#identity-edges",
  "6.9.rows#discards-and-quarantine",
] as const;

const PROJECT = "my-app";

function stripIngestTs<T extends { __ingest_ts: string }>(row: T): Omit<T, "__ingest_ts"> {
  const { __ingest_ts: _, ...rest } = row;
  return rest;
}

/**
 * Simulates PostHog's real server-side ingestion pipeline on a client event payload:
 * - `normalizeOsAlias` (`nodejs/src/common/utils/event.ts`)
 * - `personInitialAndUTMProperties` (`nodejs/src/common/utils/db/utils.ts`)
 * - GeoIP transformation (`$geoip_*` in properties + `$set`, `$initial_geoip_*` in `$set_once`)
 * - Groups enrichment (`$group_0..4` from `$groups`)
 * - Capture & plugin metadata (`$ip`, `$sent_at`, `$plugins_succeeded`, `$transformations_succeeded`)
 */
function simulatePostHogIngestion(
  rawProps: Record<string, unknown>,
  opts: {
    ip?: string;
    sentAt?: string;
    geo?: {
      country: string;
      countryName: string;
      region: string;
      regionCode: string;
      city: string;
    };
  } = {},
): Record<string, unknown> {
  const props: Record<string, unknown> = structuredClone(rawProps);
  const isServer = props.$is_server === true;

  // 1. normalizeOsAlias
  if (!isServer && props.$os_name !== undefined && !("$os" in props)) {
    props.$os = props.$os_name;
  }

  // 2. Capture & transformation metadata
  if (opts.ip) props.$ip = opts.ip;
  if (opts.sentAt) props.$sent_at = opts.sentAt;
  props.$plugins_succeeded = ["GeoIP (56578)"];
  props.$transformations_succeeded = ["GeoIP (56578)"];

  // 3. Groups enrichment ($group_0..4)
  if (
    typeof props.$groups === "object" &&
    props.$groups !== null &&
    !Array.isArray(props.$groups)
  ) {
    let idx = 0;
    for (const val of Object.values(props.$groups as Record<string, unknown>)) {
      if (idx <= 4) props[`$group_${idx}`] = val;
      idx++;
    }
  }

  // 4. GeoIP plugin (unless opted out)
  const existingSet =
    typeof props.$set === "object" && props.$set !== null && !Array.isArray(props.$set)
      ? ({ ...(props.$set as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const existingSetOnce =
    typeof props.$set_once === "object" &&
    props.$set_once !== null &&
    !Array.isArray(props.$set_once)
      ? ({ ...(props.$set_once as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  if (opts.geo && props.$geoip_disable !== true) {
    props.$geoip_country_code = opts.geo.country;
    props.$geoip_country_name = opts.geo.countryName;
    props.$geoip_subdivision_1_name = opts.geo.region;
    props.$geoip_subdivision_1_code = opts.geo.regionCode;
    props.$geoip_city_name = opts.geo.city;
    props.$geoip_latitude = 37.5665;
    props.$geoip_longitude = 126.978;
    props.$geoip_time_zone = "Asia/Seoul";
    existingSet.$geoip_country_code = opts.geo.country;
    existingSet.$geoip_city_name = opts.geo.city;
    existingSetOnce.$initial_geoip_country_code = opts.geo.country;
    existingSetOnce.$initial_geoip_city_name = opts.geo.city;
  }

  // Independent literal copy of PostHog's event-to-person properties so the parity test cannot
  // mask a missing key in `stored.ts`.
  const SIMULATED_EVENT_TO_PERSON_KEYS = [
    "$app_build",
    "$app_name",
    "$app_namespace",
    "$app_version",
    "$browser",
    "$browser_version",
    "$device_type",
    "$current_url",
    "$pathname",
    "$os",
    "$os_name",
    "$os_version",
    "$referring_domain",
    "$referrer",
    "$screen_height",
    "$screen_width",
    "$viewport_height",
    "$viewport_width",
    "$raw_user_agent",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_name",
    "utm_term",
    "gclid",
  ] as const;

  // 5. personInitialAndUTMProperties
  let touched = Object.keys(existingSet).length > 0 || Object.keys(existingSetOnce).length > 0;
  for (const key of SIMULATED_EVENT_TO_PERSON_KEYS) {
    if (!(key in props)) continue;
    if (isServer && (key === "$os" || key === "$os_version")) continue;
    touched = true;
    const value = props[key];
    if (!(key in existingSet)) existingSet[key] = value;
    const initialKey = `$initial_${key.replace("$", "")}`;
    if (value != null && !(initialKey in existingSetOnce)) {
      existingSetOnce[initialKey] = value;
    }
  }
  if (props.$os_name !== undefined && !isServer) {
    if (props.$os_name !== null && !("$initial_os" in existingSetOnce)) {
      existingSetOnce.$initial_os = props.$os_name;
    }
    delete existingSet.$os_name;
  }

  if (touched) {
    props.$set = existingSet;
    props.$set_once = existingSetOnce;
  }

  return props;
}

// spec: 6.9.rows
describe("cookieless sentinel in history import (#252)", () => {
  it("an imported $identify from $posthog_cookieless keeps the row, anonymous_id NULL, no edge", async () => {
    const stored = await normalizeStoredPostHogEvent(
      {
        uuid: "imp-cl-1",
        event: "$identify",
        distinct_id: "user-cl",
        timestamp: "2026-06-15T12:00:00.000000Z",
        created_at: "2026-06-15T12:00:02.000000Z",
        properties: JSON.stringify({ $anon_distinct_id: "$posthog_cookieless" }),
      },
      { projectId: PROJECT },
    );
    expect(stored.kind).toBe("row");
    if (stored.kind !== "row") return;
    expect(stored.row.user_id).toBe("user-cl");
    expect(stored.row.anonymous_id).toBeUndefined();
    expect(stored.edge).toBeNull();
  });
});

describe("PostHog stored-event normalization (brief 6.9)", () => {
  describe("row 1: live PostHog adapter parity under realistic PostHog ingestion", () => {
    it("6.9.rows#everything-not-listed-below matches the live PostHog adapter on RN 4.x after full PostHog server enrichment", async () => {
      const receivedAt = new Date("2026-06-15T10:00:05.000Z");
      const timestamp = "2026-06-15T10:00:01.000000Z";
      const clientProps = {
        $lib: "posthog-react-native",
        $lib_version: "4.87.3",
        $os_name: "iOS",
        $os_version: "18.1",
        $app_version: "2.4.0",
        $app_build: "240",
        $app_name: "HapsuApp",
        $app_namespace: "com.hapsu.app",
        $device_id: "dev-1",
        $device_type: "Mobile",
        $device_manufacturer: "Apple",
        $device_model: "iPhone16,2",
        $screen_width: 393,
        $screen_height: 852,
        $session_id: "sess-1",
        $screen_name: "Checkout",
        $is_identified: true,
        $groups: { company: "acme", team: "core" },
        plan: "pro",
        amount: 2900,
      };
      const live = await normalizePostHog(
        {
          events: [
            {
              uuid: "019ac2f4-6d1e-7c3a-9b0e-4f5a6b7c8d9e",
              event: "Order Completed",
              distinct_id: "user-42",
              timestamp,
              properties: clientProps,
            },
          ],
          sentAt: undefined,
        },
        {
          projectId: PROJECT,
          receivedAt,
          geo: { country: "KR", region: "Seoul", city: "Seoul" },
        },
      );
      expect(live.events).toHaveLength(1);

      const storedProps = simulatePostHogIngestion(clientProps, {
        ip: "203.0.113.7",
        sentAt: "2026-06-15T10:00:04.500Z",
        geo: {
          country: "KR",
          countryName: "South Korea",
          region: "Seoul",
          regionCode: "11",
          city: "Seoul",
        },
      });
      // Sanity-check that the simulated stored event actually carries PostHog's enrichment!
      expect(storedProps.$os).toBe("iOS");
      expect(storedProps.$group_0).toBe("acme");
      expect(storedProps.$group_1).toBe("core");
      expect((storedProps.$set as Record<string, unknown>).$app_version).toBe("2.4.0");
      expect((storedProps.$set_once as Record<string, unknown>).$initial_os).toBe("iOS");

      const stored = await normalizeStoredPostHogEvent(
        {
          uuid: "019ac2f4-6d1e-7c3a-9b0e-4f5a6b7c8d9e",
          event: "Order Completed",
          distinct_id: "user-42",
          timestamp,
          created_at: "2026-06-15T10:00:05.000000Z",
          properties: JSON.stringify(storedProps),
          person_id: "person-uuid-1",
          person_properties: JSON.stringify({ email: "ignored@example.com" }),
          elements_chain: "",
          team_id: 12345,
          _inserted_at: "2026-06-15T10:01:00.000000Z",
        },
        { projectId: PROJECT },
      );

      expect(stored.kind).toBe("row");
      if (stored.kind !== "row") return;
      expect(stored.row.__ingest_ts).toBe("2026-06-15T10:00:05.000000Z");
      expect(stored.row.traits).toBeUndefined();
      expect(stored.row.properties.$set_once).toBeUndefined();
      expect(stored.row.properties.$os).toBeUndefined();
      expect(stored.row.properties.$group_0).toBeUndefined();
      expect(stripIngestTs(stored.row)).toEqual(live.events[0]);
      expect(eventsRowSchema.safeParse(stripIngestTs(stored.row)).success).toBe(true);
      expect(stored.row.source_protocol).toBe("posthog");
      expect(stored.row.normalization_version).toBe(NORMALIZATION_VERSION);
    });

    it("matches live PostHog adapter on Python 7.x server event after PostHog enrichment", async () => {
      const receivedAt = new Date("2026-06-15T12:00:02.000Z");
      const timestamp = "2026-06-15T12:00:00.000000Z";
      const serverProps = {
        $lib: "posthog-python",
        $lib_version: "7.91.4",
        $os: "Linux",
        $os_version: "6.8.0",
        $is_server: true,
        $geoip_disable: true,
        amount: 9900,
      };
      const live = await normalizePostHog(
        {
          events: [
            {
              uuid: "py-evt-1",
              event: "Invoice Paid",
              distinct_id: "user-99",
              timestamp,
              properties: serverProps,
            },
          ],
          sentAt: undefined,
        },
        {
          projectId: PROJECT,
          receivedAt,
          geo: { country: "US", region: "Virginia", city: "Ashburn" },
        },
      );

      const storedProps = simulatePostHogIngestion(serverProps, {
        ip: "198.51.100.4",
        sentAt: "2026-06-15T12:00:01.000Z",
      });
      const stored = await normalizeStoredPostHogEvent(
        {
          uuid: "py-evt-1",
          event: "Invoice Paid",
          distinct_id: "user-99",
          timestamp,
          created_at: "2026-06-15T12:00:02.000000Z",
          properties: JSON.stringify(storedProps),
        },
        { projectId: PROJECT },
      );
      expect(stored.kind).toBe("row");
      if (stored.kind !== "row") return;
      expect(stripIngestTs(stored.row)).toEqual(live.events[0]);
    });

    it("accepts properties as JSON string, plain object, or non-object (wrapped as {value})", async () => {
      const base: StoredPostHogEvent = {
        uuid: "u-1",
        event: "Button Clicked",
        distinct_id: "u1",
        timestamp: "2026-05-01T00:00:00Z",
        created_at: "2026-05-01T00:00:02Z",
      };
      const fromString = await normalizeStoredPostHogEvent(
        { ...base, properties: JSON.stringify({ foo: "bar" }) },
        { projectId: PROJECT },
      );
      const fromObject = await normalizeStoredPostHogEvent(
        { ...base, properties: { foo: "bar" } },
        { projectId: PROJECT },
      );
      expect(fromString).toEqual(fromObject);

      const fromArray = await normalizeStoredPostHogEvent(
        { ...base, properties: JSON.stringify([1, 2, 3]) },
        { projectId: PROJECT },
      );
      expect(fromArray.kind).toBe("row");
      if (fromArray.kind === "row") {
        expect(fromArray.row.properties).toEqual({ value: [1, 2, 3] });
      }
    });

    it("normalizes posthog-react-native 3.x and third-party integration events cleanly", async () => {
      const rn3 = await normalizeStoredPostHogEvent(
        {
          uuid: "rn3-1",
          event: "$screen",
          distinct_id: "anon-rn3",
          timestamp: "2026-03-10 08:15:00.123456",
          created_at: "2026-03-10 08:15:02.654321",
          properties: JSON.stringify(
            simulatePostHogIngestion(
              {
                $lib: "posthog-react-native",
                $lib_version: "3.14.2",
                $os_name: "Android",
                $os_version: "14",
                $app_version: "1.9.0",
                $screen_name: "Home",
              },
              {
                geo: {
                  country: "US",
                  countryName: "United States",
                  region: "California",
                  regionCode: "CA",
                  city: "San Francisco",
                },
              },
            ),
          ),
        },
        { projectId: PROJECT },
      );
      expect(rn3.kind).toBe("row");
      if (rn3.kind === "row") {
        expect(rn3.row.event_kind).toBe("screen");
        expect(rn3.row.view_name).toBe("Home");
        expect(rn3.row.platform).toBe("android");
        expect(rn3.row.sdk_name).toBe("posthog-react-native");
        expect(rn3.row.sdk_version).toBe("3.14.2");
        expect(rn3.row.country_code).toBe("US");
        expect(rn3.row.context.hapsu).toEqual({
          geo: { region: "California", city: "San Francisco" },
        });
        expect(rn3.row.traits).toBeUndefined();
        expect(rn3.row.properties).toEqual({});
        expect(rn3.row.received_at).toBe("2026-03-10T08:15:02.654321Z");
        expect(rn3.row.__ingest_ts).toBe("2026-03-10T08:15:02.654321Z");
        expect(rn3.row.occurred_at).toBe("2026-03-10T08:15:00.123456Z");
      }

      // Third-party integration event (e.g. RevenueCat webhook without $lib).
      const revenueCat = await normalizeStoredPostHogEvent(
        {
          uuid: "rc-1",
          event: "rc_renewal_event",
          distinct_id: "user-99",
          timestamp: "2026-04-01T00:00:00Z",
          created_at: "2026-04-01T00:00:05Z",
          properties: JSON.stringify({
            product_id: "annual_pro",
            price_in_purchased_currency: 49.99,
            $geoip_country_code: "US", // unknown $lib must NOT receive geo
          }),
        },
        { projectId: PROJECT },
      );
      expect(revenueCat.kind).toBe("row");
      if (revenueCat.kind === "row") {
        expect(revenueCat.row.event_kind).toBe("track");
        expect(revenueCat.row.platform).toBe("unknown");
        expect(revenueCat.row.country_code).toBeUndefined();
        expect(revenueCat.row.properties).toEqual({
          product_id: "annual_pro",
          price_in_purchased_currency: 49.99,
        });
      }
    });
  });

  describe("row 2 & 3: project_id and event_id", () => {
    it("6.9.rows#project-id 6.9.rows#event-id sets operator project_id, preserves PostHog uuid, hashes >128-char uuid, and rejects missing uuid", async () => {
      const res = await normalizeStoredPostHogEvent(
        {
          uuid: "019ac2f4-aaaa-7bbb-8ccc-111111111111",
          event: "Signed Up",
          distinct_id: "u1",
          timestamp: "2026-05-01T00:00:00Z",
          created_at: "2026-05-01T00:00:01Z",
          properties: "{}",
        },
        { projectId: "custom-proj" },
      );
      expect(res.kind).toBe("row");
      if (res.kind === "row") {
        expect(res.row.project_id).toBe("custom-proj");
        expect(res.row.event_id).toBe("019ac2f4-aaaa-7bbb-8ccc-111111111111");
      }

      const longRes = await normalizeStoredPostHogEvent(
        {
          uuid: "x".repeat(200),
          event: "Ping",
          distinct_id: "u1",
          timestamp: "2026-05-01T00:00:00Z",
          created_at: "2026-05-01T00:00:01Z",
        },
        { projectId: PROJECT },
      );
      expect(longRes.kind).toBe("row");
      if (longRes.kind === "row") expect(longRes.row.event_id).toMatch(/^c1:[0-9a-f]{64}$/);

      for (const badUuid of [undefined, null, "", "   ", 123]) {
        const missing = await normalizeStoredPostHogEvent(
          {
            uuid: badUuid,
            event: "Ping",
            distinct_id: "u1",
            timestamp: "2026-05-01T00:00:00Z",
            created_at: "2026-05-01T00:00:01Z",
          },
          { projectId: PROJECT },
        );
        expect(missing).toEqual({ kind: "rejected", reason: "posthog.import_uuid_missing" });
      }
    });
  });

  describe("rows 4, 5 & 6: received_at, time decision table row 2, sent_at=NULL, __ingest_ts=received_at", () => {
    it("6.9.rows#received-at-confirmed 6.9.rows#original-at-occurred-at-time-basis-sent-at-confirmed 6.9.rows#ingest-ts-confirmed uses created_at when valid and applies decision table row 2 (client)", async () => {
      const res = await normalizeStoredPostHogEvent(
        {
          uuid: "t-1",
          event: "E",
          distinct_id: "u1",
          timestamp: "2026-06-01T11:59:50.123456Z",
          created_at: "2026-06-01T12:00:00.654321Z",
          properties: JSON.stringify({ $sent_at: "2026-06-01T11:59:59Z" }),
          offset: 999999,
        },
        { projectId: PROJECT },
      );
      expect(res.kind).toBe("row");
      if (res.kind !== "row") return;
      expect(res.row.received_at).toBe("2026-06-01T12:00:00.654321Z");
      expect(res.row.__ingest_ts).toBe("2026-06-01T12:00:00.654321Z");
      expect(res.row.occurred_at).toBe("2026-06-01T11:59:50.123456Z");
      expect(res.row.original_at).toBe("2026-06-01T11:59:50.123456Z");
      expect(res.row.sent_at).toBeUndefined();
      expect(res.row.time_basis).toBe("client");
    });

    it("falls back to timestamp for received_at when created_at is absent or invalid", async () => {
      for (const createdAt of [undefined, null, "", "not-a-date", "1999-12-31T23:59:59Z"]) {
        const res = await normalizeStoredPostHogEvent(
          {
            uuid: "t-fb",
            event: "E",
            distinct_id: "u1",
            timestamp: "2026-06-01T12:00:00.111222Z",
            created_at: createdAt,
          },
          { projectId: PROJECT },
        );
        expect(res.kind).toBe("row");
        if (res.kind !== "row") continue;
        expect(res.row.received_at).toBe("2026-06-01T12:00:00.111222Z");
        expect(res.row.__ingest_ts).toBe("2026-06-01T12:00:00.111222Z");
        expect(res.row.occurred_at).toBe("2026-06-01T12:00:00.111222Z");
        expect(res.row.original_at).toBe("2026-06-01T12:00:00.111222Z");
        expect(res.row.time_basis).toBe("client");
        expect(res.row.sent_at).toBeUndefined();
      }
    });

    it("resets occurred_at to received_at on reset_past (>30d before created_at) and reset_future (>5m after created_at)", async () => {
      const past = await normalizeStoredPostHogEvent(
        {
          uuid: "t-past",
          event: "E",
          distinct_id: "u1",
          timestamp: "2026-04-01T00:00:00.000000Z",
          created_at: "2026-06-01T00:00:00.000000Z",
        },
        { projectId: PROJECT },
      );
      expect(past.kind).toBe("row");
      if (past.kind === "row") {
        expect(past.row.time_basis).toBe("reset_past");
        expect(past.row.occurred_at).toBe("2026-06-01T00:00:00.000000Z");
        expect(past.row.original_at).toBe("2026-04-01T00:00:00.000000Z");
        expect(past.row.__ingest_ts).toBe(past.row.received_at);
      }

      const future = await normalizeStoredPostHogEvent(
        {
          uuid: "t-future",
          event: "E",
          distinct_id: "u1",
          timestamp: "2026-06-01T00:05:00.000001Z",
          created_at: "2026-06-01T00:00:00.000000Z",
        },
        { projectId: PROJECT },
      );
      expect(future.kind).toBe("row");
      if (future.kind === "row") {
        expect(future.row.time_basis).toBe("reset_future");
        expect(future.row.occurred_at).toBe("2026-06-01T00:00:00.000000Z");
        expect(future.row.original_at).toBe("2026-06-01T00:05:00.000001Z");
        expect(future.row.__ingest_ts).toBe(future.row.received_at);
      }

      const withinFiveMin = await normalizeStoredPostHogEvent(
        {
          uuid: "t-ok",
          event: "E",
          distinct_id: "u1",
          timestamp: "2026-06-01T00:05:00.000000Z",
          created_at: "2026-06-01T00:00:00.000000Z",
        },
        { projectId: PROJECT },
      );
      expect(withinFiveMin.kind).toBe("row");
      if (withinFiveMin.kind === "row") {
        expect(withinFiveMin.row.time_basis).toBe("client");
        expect(withinFiveMin.row.occurred_at).toBe("2026-06-01T00:05:00.000000Z");
      }
    });

    it("handles valid created_at with absent or invalid timestamp via row 3 (received / invalid)", async () => {
      const absentTs = await normalizeStoredPostHogEvent(
        {
          uuid: "t-abs",
          event: "E",
          distinct_id: "u1",
          created_at: "2026-06-01T00:00:00Z",
        },
        { projectId: PROJECT },
      );
      expect(absentTs.kind).toBe("row");
      if (absentTs.kind === "row") {
        expect(absentTs.row.time_basis).toBe("received");
        expect(absentTs.row.occurred_at).toBe("2026-06-01T00:00:00.000000Z");
        expect(absentTs.row.original_at).toBeUndefined();
      }

      const badTs = await normalizeStoredPostHogEvent(
        {
          uuid: "t-bad",
          event: "E",
          distinct_id: "u1",
          timestamp: "not-a-timestamp",
          created_at: "2026-06-01T00:00:00Z",
        },
        { projectId: PROJECT },
      );
      expect(badTs.kind).toBe("row");
      if (badTs.kind === "row") {
        expect(badTs.row.time_basis).toBe("invalid");
        expect(badTs.row.occurred_at).toBe("2026-06-01T00:00:00.000000Z");
        expect(badTs.row.original_at).toBeUndefined();
      }
    });

    it("quarantines rows where neither created_at nor timestamp is valid (never substitutes now)", async () => {
      const missing = await normalizeStoredPostHogEvent(
        { uuid: "m1", event: "E", distinct_id: "u1" },
        { projectId: PROJECT },
      );
      expect(missing).toEqual({ kind: "rejected", reason: "posthog.import_timestamp_missing" });

      for (const pair of [
        { created_at: "garbage", timestamp: undefined },
        { created_at: undefined, timestamp: "1999-01-01T00:00:00Z" },
        { created_at: "2200-01-01T00:00:00Z", timestamp: 1700000000000 },
      ]) {
        const res = await normalizeStoredPostHogEvent(
          { uuid: "b1", event: "E", distinct_id: "u1", ...pair },
          { projectId: PROJECT },
        );
        expect(res).toEqual({ kind: "rejected", reason: "posthog.import_timestamp_invalid" });
      }
    });
  });

  describe("row 7: country_code and context.hapsu.geo from $geoip_* (client SDKs only)", () => {
    it("6.9.rows#country-code-context-hapsu-geo extracts country, region name (no code fallback), and city for client SDKs", async () => {
      expect(
        extractPostHogGeo({
          $geoip_country_code: "kr",
          $geoip_subdivision_1_name: "Gyeonggi-do",
          $geoip_subdivision_1_code: "41",
          $geoip_city_name: "Seongnam-si",
        }),
      ).toEqual({ country: "kr", region: "Gyeonggi-do", city: "Seongnam-si" });

      // Code-only subdivision does NOT fill region (matches live request.cf.region which holds names).
      expect(extractPostHogGeo({ $geoip_subdivision_1_code: "CA" })).toBeNull();
      expect(extractPostHogGeo({})).toBeNull();

      const res = await normalizeStoredPostHogEvent(
        {
          uuid: "g-1",
          event: "$pageview",
          distinct_id: "u1",
          timestamp: "2026-06-01T00:00:00Z",
          created_at: "2026-06-01T00:00:01Z",
          properties: {
            $lib: "web",
            $current_url: "https://example.com/pricing",
            $geoip_country_code: "kr",
            $geoip_subdivision_1_name: "Seoul",
            $geoip_city_name: "Seoul",
          },
        },
        { projectId: PROJECT },
      );
      expect(res.kind).toBe("row");
      if (res.kind !== "row") return;
      expect(res.row.country_code).toBe("KR");
      expect(res.row.context.hapsu).toEqual({ geo: { region: "Seoul", city: "Seoul" } });
    });

    it("keeps geo NULL on server SDKs and when $geoip_disable is true (preserving $geoip_disable)", async () => {
      const server = await normalizeStoredPostHogEvent(
        {
          uuid: "g-srv",
          event: "Charge Succeeded",
          distinct_id: "u1",
          timestamp: "2026-06-01T00:00:00Z",
          created_at: "2026-06-01T00:00:01Z",
          properties: {
            $lib: "posthog-python",
            $lib_version: "7.91.4",
            $geoip_country_code: "US",
            $geoip_subdivision_1_name: "Virginia",
            $geoip_city_name: "Ashburn",
            $ip: "198.51.100.10",
          },
        },
        {
          projectId: PROJECT,
          privacy: { collectIp: true, collectUserAgent: true, stripUrlQuery: false },
        },
      );
      expect(server.kind).toBe("row");
      if (server.kind === "row") {
        expect(server.row.platform).toBe("server");
        expect(server.row.country_code).toBeUndefined();
        expect(server.row.context.hapsu).toBeUndefined();
        expect(server.row.context.ip).toBeUndefined();
      }

      const optedOut = await normalizeStoredPostHogEvent(
        {
          uuid: "g-off",
          event: "Open",
          distinct_id: "u1",
          timestamp: "2026-06-01T00:00:00Z",
          created_at: "2026-06-01T00:00:01Z",
          properties: {
            $lib: "posthog-react-native",
            $geoip_disable: true,
            $geoip_country_code: "US",
            $geoip_city_name: "New York",
          },
        },
        { projectId: PROJECT },
      );
      expect(optedOut.kind).toBe("row");
      if (optedOut.kind === "row") {
        expect(optedOut.row.country_code).toBeUndefined();
        expect(optedOut.row.context.hapsu).toBeUndefined();
        expect(optedOut.row.properties.$geoip_disable).toBe(true);
      }
    });
  });

  describe("row 8: PostHog server-added keys and enriched $set/$set_once dropped after use", () => {
    it("6.9.rows#keys-posthog-added-on-its-servers classifies server-added keys accurately while preserving client keys", () => {
      for (const k of [
        "$ip",
        "$sent_at",
        "$plugins_succeeded",
        "$plugins_failed",
        "$plugins_deferred",
        "$transformations_succeeded",
        "$transformations_failed",
        "$transformations_skipped",
        "$group_0",
        "$group_1",
        "$group_2",
        "$group_3",
        "$group_4",
        "$geoip_country_code",
        "$geoip_city_name",
        "$geoip_latitude",
        "$geoip_longitude",
        "$geoip_time_zone",
        "$initial_geoip_country_code",
        "$initial_geoip_city_name",
        "$plugin_time_geoip",
      ]) {
        expect(isPostHogServerAddedKey(k), k).toBe(true);
      }
      for (const k of [
        "$geoip_disable",
        "$lib",
        "$os_name",
        "$current_url",
        "$is_identified",
        "$groups",
        "$group_5",
        "token",
        "custom_prop",
      ]) {
        expect(isPostHogServerAddedKey(k), k).toBe(false);
      }
    });

    it("strips server keys & lifted person enrichment while preserving app-sent traits and differing values", async () => {
      const res = await normalizeStoredPostHogEvent(
        {
          uuid: "k-1",
          event: "Signup",
          distinct_id: "u1",
          timestamp: "2026-06-01T00:00:00Z",
          created_at: "2026-06-01T00:00:01Z",
          properties: {
            $lib: "web",
            $os_name: "macOS",
            $os: "macOS", // aliased by PostHog normalizeOsAlias
            $app_version: "3.0.0",
            utm_source: "newsletter",
            $ip: "203.0.113.5",
            $sent_at: "2026-06-01T00:00:00.500Z",
            $geoip_country_code: "US",
            $plugins_succeeded: ["GeoIP"],
            $transformations_succeeded: ["GeoIP (1)"],
            $transformations_failed: [],
            $transformations_skipped: [],
            $plugin_time_geoip: 1.2,
            $group_0: "acme",
            plan: "starter",
            $set: {
              email: "a@example.com",
              $app_version: "3.0.0", // lifted from event -> strip
              $os: "macOS", // lifted via $os_name alias -> strip
              utm_source: "override_source", // differs from event -> preserve
              $geoip_country_code: "US",
              $ip: "203.0.113.5",
            },
            $set_once: {
              first_plan: "free",
              $initial_app_version: "3.0.0", // lifted -> strip
              $initial_os: "macOS", // lifted via $os_name -> strip
              $initial_utm_source: "google", // differs from event -> preserve
              $initial_geoip_country_code: "US",
            },
          },
        },
        { projectId: PROJECT },
      );
      expect(res.kind).toBe("row");
      if (res.kind !== "row") return;
      expect(res.row.properties).toEqual({
        plan: "starter",
        $set_once: { first_plan: "free", $initial_utm_source: "google" },
      });
      expect(res.row.traits).toEqual({ email: "a@example.com", utm_source: "override_source" });
      expect(res.row.context.os).toEqual({ name: "macOS" });
      expect(res.row.context.ip).toBeUndefined();
    });

    it("strips server keys inside $group_set on $groupidentify and handles __proto__ safely", async () => {
      const group = await normalizeStoredPostHogEvent(
        {
          uuid: "grp-1",
          event: "$groupidentify",
          distinct_id: "u1",
          timestamp: "2026-06-01T00:00:00Z",
          created_at: "2026-06-01T00:00:01Z",
          properties: JSON.stringify({
            $group_type: "company",
            $group_key: "acme",
            $group_0: "acme",
            $group_set: { name: "Acme Corp", $geoip_country_code: "US" },
          }),
        },
        { projectId: PROJECT },
      );
      expect(group.kind).toBe("row");
      if (group.kind === "row") {
        expect(group.row.event_kind).toBe("group");
        expect(group.row.distinct_id_kind).toBe("unknown");
        expect(group.row.traits).toEqual({ name: "Acme Corp" });
        expect(group.row.context.groupId).toBe("acme");
        expect(group.row.context.hapsu).toEqual({ group_type: "company" });
      }

      const syntheticGroup = await normalizeStoredPostHogEvent(
        {
          uuid: "grp-synthetic-1",
          event: "$groupidentify",
          distinct_id: "$company_acme",
          timestamp: "2026-06-01T00:00:00Z",
          created_at: "2026-06-01T00:00:01Z",
          properties: JSON.stringify({
            $group_type: "company",
            $group_key: "acme",
            $group_set: { name: "Acme Corp" },
          }),
        },
        { projectId: PROJECT },
      );
      expect(syntheticGroup.kind).toBe("row");
      if (syntheticGroup.kind === "row") {
        expect(syntheticGroup.row.event_kind).toBe("group");
        expect(syntheticGroup.row.distinct_id_kind).toBe("group");
        expect(syntheticGroup.row.user_id).toBeUndefined();
        expect(syntheticGroup.row.anonymous_id).toBeUndefined();
      }

      const protoRes = await normalizeStoredPostHogEvent(
        {
          uuid: "proto-1",
          event: "ProtoTest",
          distinct_id: "u1",
          timestamp: "2026-06-01T00:00:00Z",
          created_at: "2026-06-01T00:00:01Z",
          properties: '{"__proto__":{"polluted":true},"ok":1,"$set":{"__proto__":{"p":2},"k":"v"}}',
        },
        { projectId: PROJECT },
      );
      expect(protoRes.kind).toBe("row");
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      if (protoRes.kind === "row") {
        expect(Object.hasOwn(protoRes.row.properties, "__proto__")).toBe(true);
        expect(Object.hasOwn(protoRes.row.traits as Record<string, unknown>, "__proto__")).toBe(
          true,
        );
      }
    });

    it("applies PrivacySettings when provided (e.g. stripUrlQuery and collectIp for client SDK)", async () => {
      const res = await normalizeStoredPostHogEvent(
        {
          uuid: "priv-1",
          event: "$pageview",
          distinct_id: "u1",
          timestamp: "2026-06-01T00:00:00Z",
          created_at: "2026-06-01T00:00:01Z",
          properties: {
            $lib: "web",
            $ip: "203.0.113.9",
            $current_url: "https://app.example.com/reset?token=secret#frag",
            $raw_user_agent: "Mozilla/5.0",
          },
        },
        {
          projectId: PROJECT,
          privacy: { collectIp: true, collectUserAgent: false, stripUrlQuery: true },
        },
      );
      expect(res.kind).toBe("row");
      if (res.kind !== "row") return;
      expect(res.row.context.ip).toBe("203.0.113.9");
      expect(res.row.context.userAgent).toBeUndefined();
      expect((res.row.context.page as Record<string, unknown>).url).toBe(
        "https://app.example.com/reset",
      );
    });
  });

  describe("row 9: identity_edges derived with original received_at and __ingest_ts", () => {
    it("6.9.rows#identity-edges emits identify and alias edges carrying received_at and __ingest_ts", async () => {
      const idRes = await normalizeStoredPostHogEvent(
        {
          uuid: "id-1",
          event: "$identify",
          distinct_id: "user-42",
          timestamp: "2026-02-10T09:00:00.000000Z",
          created_at: "2026-02-10T09:00:03.250000Z",
          properties: JSON.stringify({
            $anon_distinct_id: "anon-abc",
            $set: { plan: "pro", $geoip_country_code: "KR" },
          }),
        },
        { projectId: PROJECT },
      );
      expect(idRes.kind).toBe("row");
      if (idRes.kind === "row") {
        expect(idRes.row.event_kind).toBe("identify");
        expect(idRes.row.user_id).toBe("user-42");
        expect(idRes.row.anonymous_id).toBe("anon-abc");
        const edge = idRes.edge as ImportedIdentityEdgesRow;
        expect(edge).toEqual({
          project_id: PROJECT,
          from_id: "anon-abc",
          to_id: "user-42",
          received_at: "2026-02-10T09:00:03.250000Z",
          occurred_at: "2026-02-10T09:00:00.000000Z",
          event_id: "id-1",
          edge_type: "identify",
          source_protocol: "posthog",
          normalization_version: NORMALIZATION_VERSION,
          __ingest_ts: "2026-02-10T09:00:03.250000Z",
        });
        expect(identityEdgesRowSchema.safeParse(stripIngestTs(edge)).success).toBe(true);
      }

      const aliasRes = await normalizeStoredPostHogEvent(
        {
          uuid: "al-1",
          event: "$create_alias",
          distinct_id: "user-42",
          timestamp: "2026-02-10T09:01:00.000000Z",
          created_at: "2026-02-10T09:01:01.000000Z",
          properties: JSON.stringify({ alias: "legacy-id-42" }),
        },
        { projectId: PROJECT },
      );
      expect(aliasRes.kind).toBe("row");
      if (aliasRes.kind === "row") {
        expect(aliasRes.row.event_kind).toBe("alias");
        expect(aliasRes.edge).toEqual({
          project_id: PROJECT,
          from_id: "legacy-id-42",
          to_id: "user-42",
          received_at: "2026-02-10T09:01:01.000000Z",
          occurred_at: "2026-02-10T09:01:00.000000Z",
          event_id: "al-1",
          edge_type: "alias",
          source_protocol: "posthog",
          normalization_version: NORMALIZATION_VERSION,
          __ingest_ts: "2026-02-10T09:01:01.000000Z",
        });
      }
    });

    it("drops self-links and placeholder IDs on identity edges just like live", async () => {
      const selfLink = await normalizeStoredPostHogEvent(
        {
          uuid: "id-self",
          event: "$identify",
          distinct_id: "user-42",
          timestamp: "2026-02-10T09:00:00Z",
          created_at: "2026-02-10T09:00:01Z",
          properties: { $anon_distinct_id: "user-42" },
        },
        { projectId: PROJECT },
      );
      expect(selfLink.kind).toBe("row");
      if (selfLink.kind === "row") expect(selfLink.edge).toBeNull();

      const placeholder = await normalizeStoredPostHogEvent(
        {
          uuid: "id-ph",
          event: "$identify",
          distinct_id: "user-42",
          timestamp: "2026-02-10T09:00:00Z",
          created_at: "2026-02-10T09:00:01Z",
          properties: { $anon_distinct_id: "anonymous" },
        },
        { projectId: PROJECT },
      );
      expect(placeholder.kind).toBe("row");
      if (placeholder.kind === "row") expect(placeholder.edge).toBeNull();
    });
  });

  describe("row 10: discards and quarantine counted per reason, never silent", () => {
    it("6.9.rows#discards-and-quarantine counts $snapshot discards, missing uuid, invalid IDs, malformed JSON, missing timestamps, and size limits with details", async () => {
      const batch = await normalizeStoredPostHogBatch(
        [
          {
            uuid: "ok-1",
            event: "$identify",
            distinct_id: "user-1",
            timestamp: "2026-06-01T00:00:00Z",
            created_at: "2026-06-01T00:00:01Z",
            properties: JSON.stringify({ $anon_distinct_id: "anon-1" }),
          },
          {
            uuid: "snap-1",
            event: "$snapshot",
            distinct_id: "user-1",
            properties: "{not-json",
          },
          {
            event: "NoUuid",
            distinct_id: "user-1",
            timestamp: "2026-06-01T00:00:00Z",
          },
          {
            uuid: "bad-json",
            event: "Click",
            distinct_id: "user-1",
            timestamp: "2026-06-01T00:00:00Z",
            properties: "{broken",
          },
          {
            uuid: "no-ts",
            event: "Click",
            distinct_id: "user-1",
            properties: "{}",
          },
          {
            uuid: "no-id",
            event: "Click",
            timestamp: "2026-06-01T00:00:00Z",
            properties: "{}",
          },
          {
            uuid: "big-1",
            event: "Big",
            distinct_id: "user-1",
            timestamp: "2026-06-01T00:00:00Z",
            properties: { blob: "a".repeat(2000) },
          },
          "not-an-event",
        ],
        {
          projectId: PROJECT,
          limits: { maxRowBytes: 1000, maxJsonColumnBytes: 1000, maxSendBytes: 5000 },
        },
      );

      expect(batch.events).toHaveLength(1);
      expect(batch.identityEdges).toHaveLength(1);
      expect((batch.events[0] as ImportedEventsRow).event_id).toBe("ok-1");
      expect(batch.discarded).toEqual({ [SNAPSHOT_DISCARD_REASON]: 1 });
      expect(batch.droppedEdgeCounts).toEqual({});
      expect(batch.rejectedCounts).toEqual({
        "posthog.import_uuid_missing": 1,
        "posthog.properties_invalid_json": 1,
        "posthog.import_timestamp_missing": 1,
        "posthog.distinct_id_missing": 1,
        "posthog.import_json_too_large": 1,
        "posthog.event_not_object": 1,
      });
      const bigReject = batch.rejected.find((r) => r.reason === "posthog.import_json_too_large");
      expect(bigReject?.detail).toBe("properties");
    });

    it("validates limits eagerly once per batch even when the batch is empty", async () => {
      await expect(
        normalizeStoredPostHogBatch([], {
          projectId: PROJECT,
          limits: { maxRowBytes: 0 },
        }),
      ).rejects.toThrow(RangeError);
    });
  });

  describe("Decision #19 inferred-client & sender classification through stored PostHog imports", () => {
    const STORED_SEOUL = {
      country: "KR",
      countryName: "South Korea",
      region: "Seoul",
      regionCode: "11",
      city: "Seoul",
    };

    it.each([
      [
        "unlisted $lib + $os_name iOS + $device_model",
        {
          $lib: "custom-posthog-ios",
          $os_name: "iOS",
          $device_model: "iPhone16,2",
          $device_type: "Mobile",
          $screen_name: "Checkout",
          $groups: { company: "acme" },
        },
        "ios",
      ],
      [
        "unlisted $lib + $os Android + $model",
        {
          $lib: "custom-posthog-android",
          $os: "Android",
          $model: "Pixel 9",
          $device_type: "Mobile",
          $screen_name: "Checkout",
          $groups: { company: "acme" },
        },
        "android",
      ],
      [
        "absent $lib + $os iPadOS + $device_id",
        {
          $os: "iPadOS",
          $device_id: "ipad-dev-1",
          $device_type: "Tablet",
          $screen_name: "Checkout",
          $groups: { company: "acme" },
        },
        "ios",
      ],
    ])(
      "infers client with Geo, sender_inferred, hapsu.* coexistence, and live parity for %s",
      async (_label, clientProps, expectedPlatform) => {
        const storedProps = simulatePostHogIngestion(clientProps, {
          ip: "203.0.113.42",
          sentAt: "2026-02-10T09:00:01Z",
          geo: STORED_SEOUL,
        });
        const storedEvent: StoredPostHogEvent = {
          uuid: "0192f0c0-0000-7000-8000-000000000145",
          event: "purchase_started",
          distinct_id: "user-145",
          timestamp: "2026-02-10T09:00:00.000Z",
          created_at: "2026-02-10T09:00:01.000Z",
          properties: JSON.stringify(storedProps),
        };

        const storedOut = await normalizeStoredPostHogEvent(storedEvent, {
          projectId: PROJECT,
          privacy: { collectIp: true, collectUserAgent: true, stripUrlQuery: false },
        });
        expect(storedOut.kind).toBe("row");
        if (storedOut.kind !== "row") return;

        expect(storedOut.row.platform).toBe(expectedPlatform);
        expect(storedOut.row.country_code).toBe("KR");
        expect(storedOut.row.context.ip).toBe("203.0.113.42");
        expect(storedOut.row.context.hapsu).toEqual({
          device_class: clientProps.$device_type,
          current_view_name: "Checkout",
          groups: { company: "acme" },
          geo: { region: "Seoul", city: "Seoul" },
          sender_inferred: true,
        });

        // Matches live ingest row-for-row (modulo __ingest_ts).
        const live = await normalizePostHog(
          {
            events: [
              {
                uuid: storedEvent.uuid,
                event: storedEvent.event,
                distinct_id: storedEvent.distinct_id,
                timestamp: storedEvent.timestamp,
                properties: clientProps,
              },
            ],
            sentAt: undefined,
          },
          {
            projectId: PROJECT,
            receivedAt: new Date("2026-02-10T09:00:01.000Z"),
            geo: { country: "KR", region: "Seoul", city: "Seoul" },
            clientIp: "203.0.113.42",
            privacy: { collectIp: true, collectUserAgent: true, stripUrlQuery: false },
          },
        );
        expect(live.events).toHaveLength(1);
        expect(stripIngestTs(storedOut.row)).toEqual(live.events[0]);
      },
    );

    it.each([
      ["boolean true blocks inference, Geo, and stored IP", true, false],
      ["string 'true' does NOT block inference", "true", true],
      ["number 1 does NOT block inference", 1, true],
      ["number 0 does NOT block inference", 0, true],
      ["null does NOT block inference", null, true],
      ["object {} does NOT block inference", {}, true],
    ])(
      "handles $geoip_disable (%s) through stored.ts",
      async (_label, geoipDisableValue, expectInferred) => {
        const storedOut = await normalizeStoredPostHogEvent(
          {
            uuid: "0192f0c0-0000-7000-8000-000000000146",
            event: "app_opened",
            distinct_id: "user-145",
            timestamp: "2026-02-10T09:00:00.000Z",
            created_at: "2026-02-10T09:00:01.000Z",
            properties: {
              $lib: "custom-posthog-mobile",
              $os: "iOS",
              $device_model: "iPhone16,2",
              $geoip_disable: geoipDisableValue,
              $ip: "203.0.113.42",
              $geoip_country_code: "KR",
              $geoip_subdivision_1_name: "Seoul",
              $geoip_city_name: "Seoul",
            },
          },
          {
            projectId: PROJECT,
            privacy: { collectIp: true, collectUserAgent: true, stripUrlQuery: false },
          },
        );
        expect(storedOut.kind).toBe("row");
        if (storedOut.kind !== "row") return;

        if (expectInferred) {
          expect(storedOut.row.country_code).toBe("KR");
          expect(storedOut.row.context.ip).toBe("203.0.113.42");
          expect(storedOut.row.context.hapsu).toEqual({
            geo: { region: "Seoul", city: "Seoul" },
            sender_inferred: true,
          });
        } else {
          expect(storedOut.row.country_code).toBeUndefined();
          expect(storedOut.row.context.ip).toBeUndefined();
          expect(storedOut.row.context.hapsu).toBeUndefined();
        }
      },
    );

    it.each([
      [
        "desktop OS with $device_model",
        { $lib: "custom-desktop", $os: "Mac OS X", $device_model: "MacBookPro18,1" },
        "unknown",
      ],
      ["mobile OS without device model/id", { $lib: "custom-mobile", $os: "Android" }, "android"],
      [
        "only $raw_user_agent (never User-Agent heuristic)",
        {
          $lib: "custom-ua",
          $raw_user_agent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)",
        },
        "unknown",
      ],
      [
        "known server SDK posthog-python with spoofed mobile OS + device",
        { $lib: "posthog-python", $os: "iOS", $device_model: "iPhone16,2", $device_id: "dev-1" },
        "server",
      ],
    ])(
      "never infers client or leaks stored Geo/IP in stored.ts for %s",
      async (_label, extraProps, expectedPlatform) => {
        const storedOut = await normalizeStoredPostHogEvent(
          {
            uuid: "0192f0c0-0000-7000-8000-000000000147",
            event: "backend_or_unknown",
            distinct_id: "user-145",
            timestamp: "2026-02-10T09:00:00.000Z",
            created_at: "2026-02-10T09:00:01.000Z",
            properties: {
              ...extraProps,
              $ip: "198.51.100.7",
              $geoip_country_code: "KR",
              $geoip_subdivision_1_name: "Seoul",
              $geoip_city_name: "Seoul",
            },
          },
          {
            projectId: PROJECT,
            privacy: { collectIp: true, collectUserAgent: true, stripUrlQuery: false },
          },
        );
        expect(storedOut.kind).toBe("row");
        if (storedOut.kind !== "row") return;

        expect(storedOut.row.platform).toBe(expectedPlatform);
        expect(storedOut.row.country_code).toBeUndefined();
        expect(storedOut.row.context.ip).toBeUndefined();
        expect(storedOut.row.context.hapsu).toBeUndefined();
      },
    );
  });
});
