// Replays the request captures under fixtures/segment/ through the adapter's own route:
// bodyEncoding → parse → normalize, and asserts the complete resulting rows. Python captures
// are recorded from the real SDK; React Native captures are constructed from SDK source (see
// fixtures/segment/README.md).
import { NORMALIZATION_VERSION } from "@hapsu/core";
import type { Format2FixtureFile } from "@hapsu/harness/core";
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import pyAllTypes from "../../../../../fixtures/segment/python/2.4.0/recorded/batch-all-types-gzip.json";
import pyNumericIds from "../../../../../fixtures/segment/python/2.4.0/recorded/batch-numeric-ids-plain.json";
import rnAndroid from "../../../../../fixtures/segment/rn-legacy/2.20.5/constructed/batch-android.json";
import rnIos from "../../../../../fixtures/segment/rn-legacy/2.20.5/constructed/batch-ios.json";
import { segmentAdapter } from "../../../src/adapters/segment/index.ts";
import type { Geo, NormalizeResult } from "../../../src/adapters/types.ts";
import { expectSendable, PROJECT, request, SEOUL } from "./helpers.ts";

async function replay(capture: Format2FixtureFile, geo: Geo | null) {
  const route = segmentAdapter.ingestRoutes.find(
    (r) => r.method === capture.request.method && r.path === capture.request.path,
  );
  if (!route) throw new Error(`no route for ${capture.request.path}`);
  const info = request(capture.request.path, { ...capture.request.headers });
  const encoding = route.bodyEncoding(info);
  const parsed = route.parse(info, new TextEncoder().encode(capture.request.body_text ?? ""));
  if (!parsed.ok) throw new Error(parsed.error.detail);
  const result: NormalizeResult = await route.normalize(parsed.payload, {
    projectId: PROJECT,
    receivedAt: new Date(capture.received_at),
    geo,
  });
  expectSendable(result);
  // The body write key never reaches a row or an edge.
  expect(JSON.stringify(result)).not.toContain("FAKE_WRITE_KEY");
  return { encoding, writeKey: parsed.writeKey, result };
}

const common = {
  project_id: PROJECT,
  source_protocol: "segment",
  normalization_version: NORMALIZATION_VERSION,
} as const;

describe("segment-analytics-python 2.4.0 (recorded)", () => {
  const python = {
    ...common,
    received_at: "2026-11-28T18:35:02.682000Z",
    sent_at: "2026-11-28T18:35:02.669307Z",
    time_basis: "corrected",
    platform: "server",
    sdk_name: "analytics-python",
    sdk_version: "2.4.0",
  } as const;
  const library = { library: { name: "analytics-python", version: "2.4.0" } };
  const at661 = {
    original_at: "2026-11-28T18:34:02.661000Z",
    occurred_at: "2026-11-28T18:34:02.673693Z",
  };
  const at662 = {
    original_at: "2026-11-28T18:34:02.662000Z",
    occurred_at: "2026-11-28T18:34:02.674693Z",
  };

  it("batch-all-types-gzip: every call type, server platform, no geo even when cf geo is known", async () => {
    const { encoding, writeKey, result } = await replay(pyAllTypes as Format2FixtureFile, SEOUL);
    expect(encoding).toBe("gzip");
    expect(writeKey).toBe("FAKE_WRITE_KEY_python");
    expect(result.rejected).toEqual([]);
    expect(result.discarded).toEqual({});
    const expected: EventsRow[] = [
      {
        ...python,
        ...at661,
        event_id: "cff6aad0-9b61-430b-816b-af79158d8783",
        event_kind: "identify",
        event_name: "$identify",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        anonymous_id: "anon-7",
        properties: {},
        traits: { email: "a@example.com", plan: "pro" },
        context: library,
      },
      {
        ...python,
        ...at662,
        event_id: "dafd05eb-c0af-4eb5-a240-4a4467414f03",
        event_kind: "track",
        event_name: "Order Completed",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        anonymous_id: "anon-7",
        properties: { items: [{ sku: "s-1" }], order_id: "o-1", revenue: 19.99 },
        // The recording sends context.ip (203.0.113.7); IP addresses are never stored.
        context: library,
      },
      {
        ...python,
        ...at662,
        event_id: "01346e74-e61b-4b06-988c-a8e91cb26964",
        event_kind: "track",
        event_name: "Signup Started",
        distinct_id: "anon-only",
        distinct_id_kind: "anonymous",
        anonymous_id: "anon-only",
        properties: {},
        context: library,
      },
      {
        ...python,
        ...at662,
        event_id: "10565177-36fa-4497-a32d-b57227c5d0e8",
        event_kind: "page",
        event_name: "$pageview",
        view_name: "Pricing",
        page_path: "/pricing",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        properties: { path: "/pricing" },
        // A page call's own path is the page: context.page says the same as page_path.
        context: { ...library, category: "Docs", page: { path: "/pricing" } },
      },
      {
        ...python,
        ...at662,
        event_id: "dcaa6541-c808-47dc-99f9-86b7b2c1d567",
        event_kind: "page",
        event_name: "$pageview",
        page_path: "/",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        properties: { path: "/" },
        context: { ...library, page: { path: "/" } },
      },
      {
        ...python,
        ...at662,
        event_id: "6894b5ae-b2cf-4ad6-a243-059259c4edbc",
        event_kind: "screen",
        event_name: "$screen",
        view_name: "Home",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        properties: { tab: "feed" },
        context: library,
      },
      {
        ...python,
        ...at662,
        event_id: "68a1bb6d-b789-4a02-951e-31cc59bbd739",
        event_kind: "group",
        event_name: "$groupidentify",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        properties: {},
        traits: { name: "Acme" },
        context: { ...library, groupId: "org-9" },
      },
      {
        ...python,
        ...at662,
        event_id: "a5ace6d3-788e-4e1b-9fb8-477514ef0406",
        event_kind: "alias",
        event_name: "$create_alias",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        properties: {},
        context: { ...library, previousId: "anon-7" },
      },
    ];
    expect(result.events).toStrictEqual(expected);

    const edge = { ...common, from_id: "anon-7", to_id: "user-42" } as const;
    const edges: IdentityEdgesRow[] = [
      {
        ...edge,
        ...pick(expected[0]),
        edge_type: "identify",
      },
      { ...edge, ...pick(expected[1]), edge_type: "observed" },
      { ...edge, ...pick(expected[7]), edge_type: "alias" },
    ];
    expect(result.identityEdges).toStrictEqual(edges);
  });

  it("batch-numeric-ids-plain: SDK-stringified numeric IDs, no gzip", async () => {
    const { encoding, writeKey, result } = await replay(pyNumericIds as Format2FixtureFile, null);
    expect(encoding).toBe("identity");
    expect(writeKey).toBe("FAKE_WRITE_KEY_python");
    const times = {
      received_at: "2026-11-28T18:37:02.697000Z",
      sent_at: "2026-11-28T18:37:02.694839Z",
      original_at: "2026-11-28T18:36:02.689000Z",
      occurred_at: "2026-11-28T18:36:02.691161Z",
    };
    const expected: EventsRow[] = [
      {
        ...python,
        ...times,
        event_id: "caf2becd-32c3-4a69-82d0-05745afcb759",
        event_kind: "track",
        event_name: "Report Exported",
        distinct_id: "1234567",
        distinct_id_kind: "user",
        user_id: "1234567",
        properties: { rows: 10 },
        context: library,
      },
      {
        ...python,
        ...times,
        event_id: "9f2456de-c5a6-4f3c-a08f-7548d8be58a3",
        event_kind: "identify",
        event_name: "$identify",
        distinct_id: "1234567",
        distinct_id_kind: "user",
        user_id: "1234567",
        anonymous_id: "987",
        properties: {},
        traits: { name: "N" },
        context: library,
      },
    ];
    expect(result.events).toStrictEqual(expected);
    expect(result.identityEdges).toStrictEqual([
      {
        ...common,
        ...pick(expected[1]),
        from_id: "987",
        to_id: "1234567",
        edge_type: "identify",
      },
    ]);
  });
});

function pick(row: EventsRow | undefined) {
  if (!row) throw new Error("missing row");
  return { received_at: row.received_at, occurred_at: row.occurred_at, event_id: row.event_id };
}

describe("@segment/analytics-react-native 2.20.5 (constructed from source)", () => {
  const geoContext = { hapsu: { geo: { region: "Seoul", city: "Seoul" } } };
  const rnContext = (os: object, device: object, geo: object = geoContext) => ({
    app: { build: "42", name: "Hapsu Demo", namespace: "dev.hapsu.demo", version: "1.4.0" },
    device,
    library: { name: "analytics-react-native", version: "2.20.5" },
    locale: "ko-KR",
    network: { cellular: false, wifi: true },
    os,
    screen: { width: 393, height: 852, density: 3 },
    timezone: "Asia/Seoul",
    instanceId: "5f0c7a52-3b0e-4b8f-9a39-1f9a2b7c6d10",
    ...geo,
  });

  it("batch-ios: client platform columns, cf geo, repeated context.traits and _metadata dropped", async () => {
    const { encoding, writeKey, result } = await replay(rnIos as Format2FixtureFile, SEOUL);
    expect(encoding).toBe("identity");
    expect(writeKey).toBe("FAKE_WRITE_KEY_rn");
    expect(result.rejected).toEqual([]);

    const ctx = rnContext(
      { name: "iOS", version: "18.1" },
      {
        id: "B1D0E8A4-6C1F-4E7A-9C55-0D6E3F2A1B9C",
        manufacturer: "Apple",
        model: "iPhone15,2",
        name: "iPhone",
        type: "ios",
      },
    );
    const rn = {
      ...common,
      received_at: "2026-11-28T18:40:30.400000Z",
      sent_at: "2026-11-28T18:40:30.000000Z",
      time_basis: "corrected",
      anonymous_id: "rn-anon-1",
      platform: "ios",
      os_name: "ios",
      os_version: "18.1",
      app_version: "1.4.0",
      country_code: "KR",
      sdk_name: "analytics-react-native",
      sdk_version: "2.20.5",
    } as const;
    const at = (original: string, occurred: string) => ({
      original_at: `2026-11-28T18:40:${original}000Z`,
      occurred_at: `2026-11-28T18:40:${occurred}000Z`,
    });
    const id = (n: number) => `0b6c8f1e-6d4a-4f53-8a57-6a2a3c1d9e0${n}`;
    const expected: EventsRow[] = [
      {
        ...rn,
        ...at("00.120", "00.520"),
        event_id: id(1),
        event_kind: "track",
        event_name: "App Opened",
        distinct_id: "rn-anon-1",
        distinct_id_kind: "anonymous",
        properties: { from_background: false },
        context: ctx,
      },
      {
        ...rn,
        ...at("01.250", "01.650"),
        event_id: id(2),
        event_kind: "screen",
        event_name: "$screen",
        view_name: "Home",
        distinct_id: "rn-anon-1",
        distinct_id_kind: "anonymous",
        properties: {},
        context: ctx,
      },
      {
        ...rn,
        ...at("05.000", "05.400"),
        event_id: id(3),
        event_kind: "identify",
        event_name: "$identify",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        properties: {},
        traits: { email: "a@example.com", plan: "pro" },
        context: ctx,
      },
      {
        ...rn,
        ...at("09.500", "09.900"),
        event_id: id(4),
        event_kind: "track",
        event_name: "Order Completed",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        properties: { order_id: "o-1", revenue: 19.99 },
        context: ctx,
      },
      {
        ...rn,
        ...at("10.000", "10.400"),
        event_id: id(5),
        event_kind: "group",
        event_name: "$groupidentify",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        properties: {},
        traits: { name: "Acme" },
        context: { ...ctx, groupId: "org-9" },
      },
      {
        ...rn,
        ...at("11.000", "11.400"),
        event_id: id(6),
        event_kind: "alias",
        event_name: "$create_alias",
        distinct_id: "user-43",
        distinct_id_kind: "user",
        user_id: "user-43",
        properties: {},
        context: { ...ctx, previousId: "user-42" },
      },
    ];
    expect(result.events).toStrictEqual(expected);
    // Client SDK: identify and alias edges only, no `observed` edge for the track with both IDs.
    expect(result.identityEdges).toStrictEqual([
      {
        ...common,
        ...pick(expected[2]),
        from_id: "rn-anon-1",
        to_id: "user-42",
        edge_type: "identify",
      },
      {
        ...common,
        ...pick(expected[5]),
        from_id: "user-42",
        to_id: "user-43",
        edge_type: "alias",
      },
    ]);
  });

  it("batch-android: android platform, empty native strings stay in context", async () => {
    const { result } = await replay(rnAndroid as Format2FixtureFile, {
      country: "T1",
      region: null,
      city: null,
    });
    expect(result.events).toStrictEqual([
      {
        ...common,
        event_id: "7a1e2b3c-4d5e-4f60-8172-93a4b5c6d701",
        received_at: "2026-11-28T18:41:02.300000Z",
        sent_at: "2026-11-28T18:41:02.000000Z",
        original_at: "2026-11-28T18:41:00.000000Z",
        occurred_at: "2026-11-28T18:41:00.300000Z",
        time_basis: "corrected",
        event_kind: "track",
        event_name: "Signup Started",
        distinct_id: "rn-anon-2",
        distinct_id_kind: "anonymous",
        anonymous_id: "rn-anon-2",
        platform: "android",
        os_name: "android",
        os_version: "15",
        app_version: "1.4.0",
        properties: {},
        context: {
          ...rnContext(
            { name: "Android", version: "15" },
            { id: "", manufacturer: "Google", model: "Pixel 8", name: "shiba", type: "android" },
            // T1 (Tor) gives no country_code, and no region/city means no context.hapsu.geo.
            {},
          ),
        },
        sdk_name: "analytics-react-native",
        sdk_version: "2.20.5",
      },
    ]);
    expect(result.identityEdges).toEqual([]);
  });
});
