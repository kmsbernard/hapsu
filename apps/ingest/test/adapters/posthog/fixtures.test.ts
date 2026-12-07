import { NORMALIZATION_VERSION } from "@hapsu/core";
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import { posthogAdapter } from "../../../src/adapters/posthog/index.ts";
import type { NormalizeContext, NormalizeResult } from "../../../src/adapters/types.ts";
import {
  bodyBytes,
  expectSendable,
  type Fixture,
  PYTHON_FIXTURES,
  RN_FIXTURES,
  requestOf,
} from "./helpers.ts";

const PROJECT = "proj_1";
const FAKE_KEY = "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00";
// Geo is always offered: client events must use it, server events must ignore it.
const GEO = { country: "kr", region: "Seoul", city: "Seoul" };

async function replay(fixture: Fixture, receivedAt: string): Promise<NormalizeResult> {
  const request = requestOf(fixture);
  const route = posthogAdapter.ingestRoutes.find(
    (r) => r.method === fixture.request.method && r.path === fixture.request.path,
  );
  if (!route)
    throw new Error(`no ingest route for ${fixture.request.method} ${fixture.request.path}`);
  const parsed = route.parse(request, bodyBytes(fixture));
  if (!parsed.ok) throw new Error(`parse failed: ${parsed.error.kind}`);
  expect(parsed.writeKey).toBe(FAKE_KEY);
  const context: NormalizeContext = {
    projectId: PROJECT,
    receivedAt: new Date(receivedAt),
    geo: GEO,
  };
  const result = await route.normalize(parsed.payload, context);
  expectSendable(result);
  // The key never reaches a row.
  expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  return result;
}

function firstEvent(fixture: Fixture): Record<string, unknown> {
  const body = JSON.parse(fixture.request.body_text ?? "null") as {
    batch: Record<string, unknown>[];
  };
  return body.batch[0] as Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------
// posthog-python 7.91.4 (recorded)

const PY_RECEIVED = "2026-11-28T18:32:58.000Z";
const PY_HOST_PROPS = {
  $python_runtime: "CPython",
  $python_version: "3.12.13",
  $geoip_disable: true,
  $is_server: true,
};
const PY_LIBRARY = { library: { name: "posthog-python", version: "7.91.4" } };
const PY_HOST_OS = { os: { name: "Mac OS X", version: "27.2.1" } };

/** The columns every posthog-python row shares. */
function pythonRow(row: Partial<EventsRow> & Pick<EventsRow, "event_id">): EventsRow {
  return {
    project_id: PROJECT,
    received_at: "2026-11-28T18:32:58.000000Z",
    occurred_at: "2026-11-28T18:32:58.000000Z",
    time_basis: "corrected",
    event_kind: "track",
    event_name: "",
    distinct_id: "user-42",
    distinct_id_kind: "unknown",
    platform: "server",
    properties: {},
    context: {},
    source_protocol: "posthog",
    sdk_name: "posthog-python",
    sdk_version: "7.91.4",
    normalization_version: NORMALIZATION_VERSION,
    ...row,
  };
}

describe("posthog-python 7.91.4 fixture replay", () => {
  it("routes every recorded request to an ingest or aux route", () => {
    for (const fixture of Object.values(PYTHON_FIXTURES) as Fixture[]) {
      const routes =
        fixture.request.path === "/batch/" ? posthogAdapter.ingestRoutes : posthogAdapter.auxRoutes;
      const known = routes.some(
        (r) => r.method === fixture.request.method && r.path === fixture.request.path,
      );
      expect(known, `${fixture.request.method} ${fixture.request.path}`).toBe(true);
    }
  });

  it("capture: host OS moves to context, device columns stay NULL, no Geo", async () => {
    const result = await replay(PYTHON_FIXTURES.capture, PY_RECEIVED);
    expect(result).toEqual({
      events: [
        pythonRow({
          event_id: "34f2b8e7-61dc-4b7e-8183-70a280e6a54b",
          occurred_at: "2026-11-28T18:32:57.999886Z",
          original_at: "2026-11-28T18:32:57.227407Z",
          sent_at: "2026-11-28T18:32:57.227521Z",
          event_name: "order_completed",
          properties: { order_id: "o-1", amount: 12000, currency: "KRW", ...PY_HOST_PROPS },
          context: { ...PY_HOST_OS, ...PY_LIBRARY },
        }),
      ],
      identityEdges: [],
      identityEdgeEventIndices: [],
      rejected: [],
      discarded: {},
    });
  });

  it("capture with gzip: the shell's encoding is gzip; a future timestamp resets", async () => {
    const fixture = PYTHON_FIXTURES.captureGzip;
    const route = posthogAdapter.ingestRoutes.find((r) => r.path === "/batch/");
    expect(route?.bodyEncoding(requestOf(fixture))).toBe("gzip");
    // The recorded wire bytes really are the gzip of the stored body.
    const raw = Uint8Array.from(atob(fixture.request.body_base64), (c) => c.charCodeAt(0));
    const inflated = await new Response(
      new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip")),
    ).text();
    expect(inflated).toBe(fixture.request.body_text);

    const result = await replay(fixture, PY_RECEIVED);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "542702d1-2ea2-491c-9f23-3fae1648f8e0",
        time_basis: "reset_future",
        original_at: "2026-11-29T03:00:00.000000Z",
        sent_at: "2026-11-28T18:32:57.230743Z",
        event_name: "order_completed",
        properties: { order_id: "o-2", amount: 3500, ...PY_HOST_PROPS },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
    ]);
  });

  it("capture with groups and $session_id", async () => {
    const result = await replay(PYTHON_FIXTURES.captureGroupsSession, PY_RECEIVED);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "f722469e-ff4c-430e-8c13-2e756eefdacb",
        occurred_at: "2026-11-28T18:32:57.999981Z",
        original_at: "2026-11-28T18:32:57.231477Z",
        sent_at: "2026-11-28T18:32:57.231496Z",
        event_name: "report_exported",
        session_id: "sess-1",
        properties: {
          $session_id: "sess-1",
          format: "csv",
          $python_runtime: "CPython",
          $python_version: "3.12.13",
          $geoip_disable: true,
          $is_server: true,
        },
        context: { ...PY_HOST_OS, ...PY_LIBRARY, hapsu: { groups: { company: "acme" } } },
      }),
    ]);
  });

  it("personless capture keeps the SDK-generated distinct_id", async () => {
    const result = await replay(PYTHON_FIXTURES.capturePersonless, PY_RECEIVED);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "75a7ac0e-250a-48a5-af44-aa31c041c843",
        occurred_at: "2026-11-28T18:32:57.999986Z",
        original_at: "2026-11-28T18:32:57.232086Z",
        sent_at: "2026-11-28T18:32:57.232100Z",
        event_name: "cron_ran",
        distinct_id: "e2634f6c-bc5a-4d2b-bbc1-8f05ba6b8412",
        properties: {
          job: "ttl",
          $python_runtime: "CPython",
          $python_version: "3.12.13",
          $process_person_profile: false,
          $geoip_disable: true,
          $is_server: true,
        },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
    ]);
  });

  it("set(): top-level $set becomes traits", async () => {
    const result = await replay(PYTHON_FIXTURES.set, PY_RECEIVED);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "1f345d0f-0dd8-4455-8b9c-1ed015ca3ef8",
        occurred_at: "2026-11-28T18:32:57.999982Z",
        original_at: "2026-11-28T18:32:57.232597Z",
        sent_at: "2026-11-28T18:32:57.232615Z",
        event_name: "$set",
        properties: { $geoip_disable: true, $is_server: true },
        traits: { plan: "pro", email: "a@example.com" },
        context: PY_LIBRARY,
      }),
    ]);
  });

  it("set_once(): top-level $set_once stays in properties", async () => {
    const result = await replay(PYTHON_FIXTURES.setOnce, PY_RECEIVED);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "edc2a3b3-9786-4818-aa53-c599dc14fb9c",
        occurred_at: "2026-11-28T18:32:57.999985Z",
        original_at: "2026-11-28T18:32:57.233071Z",
        sent_at: "2026-11-28T18:32:57.233086Z",
        event_name: "$set_once",
        properties: {
          $geoip_disable: true,
          $is_server: true,
          $set_once: { first_seen: "2026-11-01" },
        },
        context: PY_LIBRARY,
      }),
    ]);
  });

  it("group_identify(): $groupidentify is a group row", async () => {
    const result = await replay(PYTHON_FIXTURES.groupIdentify, PY_RECEIVED);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "9e375cb4-eeb5-459a-b73d-c16ab902ec22",
        occurred_at: "2026-11-28T18:32:57.999983Z",
        original_at: "2026-11-28T18:32:57.233583Z",
        sent_at: "2026-11-28T18:32:57.233600Z",
        event_kind: "group",
        event_name: "$groupidentify",
        distinct_id: "4f222b6d-5a99-478c-b536-7b50889f5aec",
        properties: { $geoip_disable: true, $is_server: true },
        traits: { name: "Acme", employees: 11 },
        context: { ...PY_LIBRARY, groupId: "acme", hapsu: { group_type: "company" } },
      }),
    ]);
    expect(result.identityEdges).toEqual([]);
  });

  it("alias(): $create_alias row and an alias edge", async () => {
    const result = await replay(PYTHON_FIXTURES.alias, PY_RECEIVED);
    const row = pythonRow({
      event_id: "1f11642f-b23b-4d04-9dd5-abfc47b8d075",
      occurred_at: "2026-11-28T18:32:57.999985Z",
      original_at: "2026-11-28T18:32:57.234104Z",
      sent_at: "2026-11-28T18:32:57.234119Z",
      event_kind: "alias",
      event_name: "$create_alias",
      distinct_id: "anon-7",
      properties: {
        distinct_id: "anon-7",
        alias: "user-42",
        $geoip_disable: true,
        $is_server: true,
      },
      context: PY_LIBRARY,
    });
    expect(result.events).toEqual([row]);
    expect(result.identityEdges).toEqual<IdentityEdgesRow[]>([
      {
        project_id: PROJECT,
        from_id: "user-42",
        to_id: "anon-7",
        received_at: row.received_at,
        occurred_at: row.occurred_at,
        event_id: row.event_id,
        edge_type: "alias",
        source_protocol: "posthog",
        normalization_version: NORMALIZATION_VERSION,
      },
    ]);
  });

  it("$identify sent through capture(): user row with both IDs and an identify edge", async () => {
    const result = await replay(PYTHON_FIXTURES.identifyManual, PY_RECEIVED);
    const row = pythonRow({
      event_id: "3bcdbac4-3738-4cca-8067-ea690ecd345f",
      occurred_at: "2026-11-28T18:32:57.999983Z",
      original_at: "2026-11-28T18:32:57.234625Z",
      sent_at: "2026-11-28T18:32:57.234642Z",
      event_kind: "identify",
      event_name: "$identify",
      distinct_id_kind: "user",
      user_id: "user-42",
      anonymous_id: "anon-7",
      properties: { $anon_distinct_id: "anon-7", ...PY_HOST_PROPS },
      traits: { plan: "pro" },
      context: { ...PY_HOST_OS, ...PY_LIBRARY },
    });
    expect(result.events).toEqual([row]);
    expect(result.identityEdges).toEqual<IdentityEdgesRow[]>([
      {
        project_id: PROJECT,
        from_id: "anon-7",
        to_id: "user-42",
        received_at: row.received_at,
        occurred_at: row.occurred_at,
        event_id: row.event_id,
        edge_type: "identify",
        source_protocol: "posthog",
        normalization_version: NORMALIZATION_VERSION,
      },
    ]);
  });

  it("capture_exception(): $exception is a track row", async () => {
    const fixture = PYTHON_FIXTURES.captureException;
    const input = firstEvent(fixture).properties as Record<string, unknown>;
    const result = await replay(fixture, PY_RECEIVED);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "610e0262-fc0b-4a08-b4f1-91b7b3858869",
        occurred_at: "2026-11-28T18:32:57.999964Z",
        original_at: "2026-11-28T18:32:57.235397Z",
        sent_at: "2026-11-28T18:32:57.235433Z",
        event_name: "$exception",
        properties: {
          $exception_list: input.$exception_list,
          $exception_level: "error",
          ...PY_HOST_PROPS,
        },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
    ]);
  });

  it.each([
    [
      "feature_enabled",
      PYTHON_FIXTURES.featureEnabledBatch,
      "d740741e-9a68-4a96-a322-32a5718e33a7",
      "2026-11-28T18:32:57.236497Z",
      "2026-11-28T18:32:57.236513Z",
      "2026-11-28T18:32:57.999984Z",
    ],
    [
      "local evaluation",
      PYTHON_FIXTURES.localEvaluationBatch,
      "c5988ff8-d406-4d12-bc75-2b0f8d390c80",
      "2026-11-28T18:32:57.239059Z",
      "2026-11-28T18:32:57.239074Z",
      "2026-11-28T18:32:57.999985Z",
    ],
  ])(
    "%s: $feature_flag_called is a track row",
    async (_name, fixture, uuid, original, sent, occurred) => {
      const result = await replay(fixture, PY_RECEIVED);
      expect(result.events).toEqual([
        pythonRow({
          event_id: uuid,
          occurred_at: occurred,
          original_at: original,
          sent_at: sent,
          event_name: "$feature_flag_called",
          properties: {
            $feature_flag: "new-checkout",
            $feature_flag_response: null,
            locally_evaluated: false,
            "$feature/new-checkout": null,
            $feature_flag_error: "flag_missing",
            ...PY_HOST_PROPS,
          },
          context: { ...PY_HOST_OS, ...PY_LIBRARY },
        }),
      ]);
    },
  );

  it("send_feature_flags: the batch after the /flags call", async () => {
    const result = await replay(PYTHON_FIXTURES.sendFeatureFlagsBatch, PY_RECEIVED);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "77b586a2-7db2-4079-adb2-5a0134128018",
        occurred_at: "2026-11-28T18:32:57.999985Z",
        original_at: "2026-11-28T18:32:57.237436Z",
        sent_at: "2026-11-28T18:32:57.237451Z",
        event_name: "checkout_viewed",
        properties: PY_HOST_PROPS,
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// posthog-react-native 4.87.3 (constructed from the SDK source, not recorded)

const RN_SESSION = "019ac9e2-0000-7000-8000-00000000a001";
const RN_ANON = "019ac9e1-ffff-7000-8000-0000000000aa";
const RN_IOS_CONTEXT = {
  device: { manufacturer: "Apple", name: "iPhone 15" },
  app: { build: "17", name: "Hapsu Demo", namespace: "dev.hapsu.demo", version: "1.4.0" },
  os: { name: "iOS", version: "18.1" },
  locale: "ko-KR",
  timezone: "Asia/Seoul",
  screen: { height: 852, width: 393 },
  library: { name: "posthog-react-native", version: "4.87.3" },
  hapsu: { device_class: "Mobile", geo: { region: "Seoul", city: "Seoul" } },
};
const RN_IOS_CONTEXT_ON_HOME = {
  ...RN_IOS_CONTEXT,
  hapsu: { ...RN_IOS_CONTEXT.hapsu, current_view_name: "Home" },
};

/** The columns every posthog-react-native iOS row shares. */
function iosRow(row: Partial<EventsRow> & Pick<EventsRow, "event_id">): EventsRow {
  return {
    project_id: PROJECT,
    received_at: "2026-11-29T03:05:00.000000Z",
    occurred_at: "2026-11-29T03:05:00.000000Z",
    time_basis: "corrected",
    event_kind: "track",
    event_name: "",
    distinct_id: RN_ANON,
    distinct_id_kind: "unknown",
    session_id: RN_SESSION,
    platform: "ios",
    os_name: "ios",
    os_version: "18.1",
    app_version: "1.4.0",
    country_code: "KR",
    properties: {},
    context: RN_IOS_CONTEXT,
    source_protocol: "posthog",
    sdk_name: "posthog-react-native",
    sdk_version: "4.87.3",
    normalization_version: NORMALIZATION_VERSION,
    ...row,
  };
}

const RN_RECEIVED = "2026-11-29T03:05:00.000Z";

describe("posthog-react-native 4.87.3 constructed sample replay", () => {
  it("routes every sample to an ingest or aux route", () => {
    for (const fixture of Object.values(RN_FIXTURES) as Fixture[]) {
      const routes =
        fixture.request.path === "/batch/" ? posthogAdapter.ingestRoutes : posthogAdapter.auxRoutes;
      const known = routes.some((r) => {
        if (r.method !== fixture.request.method) return false;
        const pattern = new RegExp(`^${r.path.replace(/:[^/]+/g, "[^/]+")}$`);
        return pattern.test(fixture.request.path);
      });
      expect(known, `${fixture.request.method} ${fixture.request.path}`).toBe(true);
    }
  });

  it("anonymous session: $screen sets view_name; the next event carries it as current_view_name", async () => {
    const result = await replay(RN_FIXTURES.anonymousSession, RN_RECEIVED);
    // received 03:05:00, sent 03:00:05 → occurred = original + 4m55s.
    expect(result.events).toEqual([
      iosRow({
        event_id: "019ac9e2-0001-7000-8000-000000000001",
        occurred_at: "2026-11-29T03:04:55.000000Z",
        original_at: "2026-11-29T03:00:00.000000Z",
        sent_at: "2026-11-29T03:00:05.000000Z",
        event_kind: "screen",
        event_name: "$screen",
        view_name: "Home",
        distinct_id_kind: "anonymous",
        anonymous_id: RN_ANON,
        properties: {
          $is_emulator: false,
          $session_id: RN_SESSION,
          $process_person_profile: true,
          $is_identified: false,
        },
      }),
      iosRow({
        event_id: "019ac9e2-0002-7000-8000-000000000002",
        occurred_at: "2026-11-29T03:04:56.250000Z",
        original_at: "2026-11-29T03:00:01.250000Z",
        sent_at: "2026-11-29T03:00:05.000000Z",
        event_name: "product_viewed",
        distinct_id_kind: "anonymous",
        anonymous_id: RN_ANON,
        properties: {
          $is_emulator: false,
          product_id: "p-1",
          $session_id: RN_SESSION,
          $process_person_profile: true,
          $is_identified: false,
        },
        context: RN_IOS_CONTEXT_ON_HOME,
      }),
    ]);
    expect(result.identityEdges).toEqual([]);
  });

  it("identify: $identify row and edge; the next event is identified", async () => {
    const result = await replay(RN_FIXTURES.identify, RN_RECEIVED);
    const identify = iosRow({
      event_id: "019ac9e2-0003-7000-8000-000000000003",
      occurred_at: "2026-11-29T03:04:57.000000Z",
      original_at: "2026-11-29T03:01:00.000000Z",
      sent_at: "2026-11-29T03:01:03.000000Z",
      event_kind: "identify",
      event_name: "$identify",
      distinct_id: "user-42",
      distinct_id_kind: "user",
      user_id: "user-42",
      anonymous_id: RN_ANON,
      properties: {
        $is_emulator: false,
        $anon_distinct_id: RN_ANON,
        $set_once: { first_login: "2026-11-29" },
        $session_id: RN_SESSION,
      },
      traits: { email: "a@example.com", plan: "pro" },
      context: RN_IOS_CONTEXT_ON_HOME,
    });
    expect(result.events).toEqual([
      identify,
      iosRow({
        event_id: "019ac9e2-0004-7000-8000-000000000004",
        occurred_at: "2026-11-29T03:04:59.000000Z",
        original_at: "2026-11-29T03:01:02.000000Z",
        sent_at: "2026-11-29T03:01:03.000000Z",
        event_name: "checkout_started",
        distinct_id: "user-42",
        distinct_id_kind: "user",
        user_id: "user-42",
        properties: {
          $is_emulator: false,
          cart_size: 2,
          $session_id: RN_SESSION,
          $process_person_profile: true,
          $is_identified: true,
        },
        context: RN_IOS_CONTEXT_ON_HOME,
      }),
    ]);
    expect(result.identityEdges).toEqual<IdentityEdgesRow[]>([
      {
        project_id: PROJECT,
        from_id: RN_ANON,
        to_id: "user-42",
        received_at: identify.received_at,
        occurred_at: identify.occurred_at,
        event_id: identify.event_id,
        edge_type: "identify",
        source_protocol: "posthog",
        normalization_version: NORMALIZATION_VERSION,
      },
    ]);
  });

  it("constructed user-valued $anon_distinct_id still makes an edge", async () => {
    const result = await replay(RN_FIXTURES.reidentify, RN_RECEIVED);
    expect(result.events).toEqual([
      iosRow({
        event_id: "019ac9e2-0005-7000-8000-000000000005",
        occurred_at: "2026-11-29T03:04:59.500000Z",
        original_at: "2026-11-29T03:02:00.000000Z",
        sent_at: "2026-11-29T03:02:00.500000Z",
        event_kind: "identify",
        event_name: "$identify",
        distinct_id: "user-77",
        distinct_id_kind: "user",
        user_id: "user-77",
        anonymous_id: "user-42",
        properties: {
          $is_emulator: false,
          $anon_distinct_id: "user-42",
          $session_id: RN_SESSION,
        },
        context: RN_IOS_CONTEXT_ON_HOME,
      }),
    ]);
    expect(result.identityEdges.map((e) => [e.from_id, e.to_id, e.edge_type])).toEqual([
      ["user-42", "user-77", "identify"],
    ]);
  });

  it("alias, group, $set with $unset, and a discarded $snapshot", async () => {
    const result = await replay(RN_FIXTURES.misc, RN_RECEIVED);
    const base = { distinct_id: "user-77", sent_at: "2026-11-29T03:03:04.000000Z" };
    expect(result.discarded).toEqual({ "posthog.snapshot": 1 });
    expect(result.rejected).toEqual([]);
    expect(result.events).toEqual([
      iosRow({
        ...base,
        event_id: "019ac9e2-0006-7000-8000-000000000006",
        occurred_at: "2026-11-29T03:04:56.000000Z",
        original_at: "2026-11-29T03:03:00.000000Z",
        event_kind: "alias",
        event_name: "$create_alias",
        properties: {
          $is_emulator: false,
          $session_id: RN_SESSION,
          distinct_id: "user-77",
          alias: "legacy-77",
        },
      }),
      iosRow({
        ...base,
        event_id: "019ac9e2-0007-7000-8000-000000000007",
        occurred_at: "2026-11-29T03:04:57.000000Z",
        original_at: "2026-11-29T03:03:01.000000Z",
        event_kind: "group",
        event_name: "$groupidentify",
        properties: { $is_emulator: false, $session_id: RN_SESSION },
        traits: { name: "Acme" },
        context: {
          ...RN_IOS_CONTEXT,
          groupId: "acme",
          hapsu: { ...RN_IOS_CONTEXT.hapsu, group_type: "company" },
        },
      }),
      iosRow({
        ...base,
        event_id: "019ac9e2-0008-7000-8000-000000000008",
        occurred_at: "2026-11-29T03:04:58.000000Z",
        original_at: "2026-11-29T03:03:02.000000Z",
        event_name: "$set",
        distinct_id_kind: "user",
        user_id: "user-77",
        properties: {
          $is_emulator: false,
          $unset: ["plan"],
          $session_id: RN_SESSION,
          $process_person_profile: true,
          $is_identified: true,
        },
      }),
    ]);
    expect(result.identityEdges.map((e) => [e.from_id, e.to_id, e.edge_type])).toEqual([
      ["legacy-77", "user-77", "alias"],
    ]);
  });

  it("Android: platform android from $os_name", async () => {
    const result = await replay(RN_FIXTURES.android, RN_RECEIVED);
    expect(result.events).toEqual([
      iosRow({
        event_id: "019ac9e2-000a-7000-8000-00000000000a",
        occurred_at: "2026-11-29T03:04:59.700000Z",
        original_at: "2026-11-29T03:04:00.000000Z",
        sent_at: "2026-11-29T03:04:00.300000Z",
        event_name: "app_opened",
        distinct_id_kind: "anonymous",
        anonymous_id: RN_ANON,
        platform: "android",
        os_name: "android",
        os_version: "15",
        properties: {
          $is_emulator: true,
          $session_id: RN_SESSION,
          $process_person_profile: true,
          $is_identified: false,
        },
        context: {
          ...RN_IOS_CONTEXT,
          device: { manufacturer: "Google", name: "Pixel 8" },
          os: { name: "Android", version: "15" },
          screen: { height: 915, width: 412 },
        },
      }),
    ]);
  });
});
