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

function batchEvents(fixture: Fixture): Record<string, unknown>[] {
  const body = JSON.parse(fixture.request.body_text ?? "null") as {
    batch: Record<string, unknown>[];
  };
  return body.batch;
}

// ---------------------------------------------------------------------------------------------
// posthog-python 7.91.4 (recorded)

const PY_GZIP_RECEIVED = "2026-11-28T18:32:58.000Z";
const PY_GZIP_HOST_PROPS = {
  $python_runtime: "CPython",
  $python_version: "3.12.13",
  $geoip_disable: true,
  $is_server: true,
};
const PY_HOST_PROPS = {
  $python_runtime: "CPython",
  $python_version: "3.11.15",
  $geoip_disable: true,
  $is_server: true,
};
const PY_LIBRARY = { library: { name: "posthog-python", version: "7.91.4" } };
const PY_HOST_OS = { os: { name: "Mac OS X", version: "27.2.1" } };

/** The columns every posthog-python row shares. */
function pythonRow(row: Partial<EventsRow> & Pick<EventsRow, "event_id">): EventsRow {
  return {
    project_id: PROJECT,
    received_at: "2026-12-09T11:53:52.217000Z",
    occurred_at: "2026-12-09T11:53:52.217000Z",
    sent_at: "2026-12-09T11:53:52.216011Z",
    time_basis: "corrected",
    event_kind: "track",
    event_name: "",
    distinct_id: "ph-plain-user",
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
        fixture.request.path === "/batch/" || fixture.request.path === "/i/v0/ai/batch/"
          ? posthogAdapter.ingestRoutes
          : posthogAdapter.auxRoutes;
      const known = routes.some((r) => {
        if (r.method !== fixture.request.method) return false;
        const pattern = new RegExp(`^${r.path.replace(/:[^/]+/g, "[^/]+")}$`);
        return pattern.test(fixture.request.path);
      });
      expect(known, `${fixture.request.method} ${fixture.request.path}`).toBe(true);
    }
  });

  it("batch-all-call-types-plain-01: normalizes every capture-side call type, server platform, no Geo", async () => {
    const fixture = PYTHON_FIXTURES.batchAllTypes;
    const result = await replay(fixture, fixture.received_at);
    const exceptionInput = batchEvents(fixture).find((e) => e.event === "$exception")
      ?.properties as Record<string, unknown>;

    expect(result.rejected).toEqual([]);
    expect(result.discarded).toEqual({});
    expect(result.events).toEqual([
      pythonRow({
        event_id: "02004b4d-aedf-5fe7-a0fe-16dfcb12e710",
        occurred_at: "2026-12-09T11:53:52.214666Z",
        original_at: "2026-12-09T11:53:52.213677Z",
        event_name: "order_completed",
        properties: { amount: 12000, currency: "KRW", ...PY_HOST_PROPS },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
      pythonRow({
        event_id: "76e971e3-081b-5af3-9d0f-dbc140288dfe",
        occurred_at: "2026-12-09T11:53:52.214848Z",
        original_at: "2026-12-09T11:53:52.213859Z",
        event_name: "report_exported",
        session_id: "ph-plain-sess",
        properties: { $session_id: "ph-plain-sess", ...PY_HOST_PROPS },
        context: { ...PY_HOST_OS, ...PY_LIBRARY, hapsu: { groups: { company: "acme" } } },
      }),
      pythonRow({
        event_id: "38721c74-285f-5ef8-aacd-49e8bd2f15a0",
        occurred_at: "2026-12-09T11:53:52.215030Z",
        original_at: "2026-12-09T11:53:52.214041Z",
        event_name: "cron_ran",
        distinct_id: "229d3d75-3f93-48a4-8b49-c339eb93bdb7",
        properties: { job: "ttl", $process_person_profile: false, ...PY_HOST_PROPS },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
      pythonRow({
        event_id: "3acfdd07-7f66-59b2-bf79-d72fd49720d6",
        occurred_at: "2026-12-09T11:53:52.215223Z",
        original_at: "2026-12-09T11:53:52.214234Z",
        event_name: "invoice_paid",
        distinct_id: "1234567",
        properties: PY_HOST_PROPS,
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
      pythonRow({
        event_id: "91c38467-7bf8-5a8a-8070-2014dcef2845",
        occurred_at: "2026-12-09T11:53:52.215371Z",
        original_at: "2026-12-09T11:53:52.214382Z",
        event_name: "결제_완료 🎉",
        properties: { 상품: "커피", note: "naïve – ✓", ...PY_HOST_PROPS },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
      pythonRow({
        event_id: "1c5b8c7c-ba3d-5e4f-a6c0-6082d6e878ba",
        occurred_at: "2026-12-09T11:53:52.215414Z",
        original_at: "2026-12-09T11:53:52.214425Z",
        event_name: "$set",
        properties: { $geoip_disable: true, $is_server: true },
        traits: { plan: "pro" },
        context: PY_LIBRARY,
      }),
      pythonRow({
        event_id: "2adf78b0-80dd-5c64-be22-fd216a4e5037",
        occurred_at: "2026-12-09T11:53:52.215432Z",
        original_at: "2026-12-09T11:53:52.214443Z",
        event_name: "$set_once",
        properties: {
          $geoip_disable: true,
          $is_server: true,
          $set_once: { first_seen: "2026-11-01" },
        },
        context: PY_LIBRARY,
      }),
      pythonRow({
        event_id: "575b8c1b-3eae-5abf-a2d3-9dfd7cdb3ae6",
        occurred_at: "2026-12-09T11:53:52.215457Z",
        original_at: "2026-12-09T11:53:52.214468Z",
        event_kind: "group",
        event_name: "$groupidentify",
        distinct_id: "7d3503ca-fc46-4098-be2b-0f6a661e48a7",
        properties: { $geoip_disable: true, $is_server: true },
        traits: { name: "Acme" },
        context: { ...PY_LIBRARY, groupId: "acme", hapsu: { group_type: "company" } },
      }),
      pythonRow({
        event_id: "74f14374-f3b5-570b-9b7e-d9a841283d46",
        occurred_at: "2026-12-09T11:53:52.215472Z",
        original_at: "2026-12-09T11:53:52.214483Z",
        event_kind: "alias",
        event_name: "$create_alias",
        distinct_id: "ph-plain-anon",
        properties: {
          distinct_id: "ph-plain-anon",
          alias: "ph-plain-user",
          $geoip_disable: true,
          $is_server: true,
        },
        context: PY_LIBRARY,
      }),
      pythonRow({
        event_id: "b39be1ef-6798-534e-a6ac-cd07b7bbf950",
        occurred_at: "2026-12-09T11:53:52.215555Z",
        original_at: "2026-12-09T11:53:52.214566Z",
        event_kind: "identify",
        event_name: "$identify",
        distinct_id_kind: "user",
        user_id: "ph-plain-user",
        anonymous_id: "ph-plain-anon",
        properties: { $anon_distinct_id: "ph-plain-anon", ...PY_HOST_PROPS },
        traits: { plan: "pro" },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
      pythonRow({
        event_id: "4430d8fb-2085-5b49-8227-45238512fca9",
        occurred_at: "2026-12-09T11:53:52.215726Z",
        original_at: "2026-12-09T11:53:52.214737Z",
        event_kind: "screen",
        event_name: "$screen",
        view_name: "홈",
        properties: PY_HOST_PROPS,
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
      pythonRow({
        event_id: "f69ea388-bbb5-5877-b347-b1fdab025879",
        occurred_at: "2026-12-09T11:53:52.216448Z",
        original_at: "2026-12-09T11:53:52.215459Z",
        event_name: "$exception",
        properties: {
          $exception_list: exceptionInput.$exception_list,
          $exception_level: "error",
          ...PY_HOST_PROPS,
        },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
      pythonRow({
        event_id: "7316328a-964e-5a25-bead-16adb7192f54",
        occurred_at: "2026-12-09T11:53:52.216904Z",
        original_at: "2026-12-09T11:53:52.215915Z",
        event_name: "context_event",
        distinct_id: "ph-plain-ctx-user",
        properties: {
          request_path: "/checkout",
          $context_tags: ["request_path"],
          ...PY_HOST_PROPS,
        },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
    ]);

    expect(result.identityEdges).toEqual<IdentityEdgesRow[]>([
      {
        project_id: PROJECT,
        from_id: "ph-plain-user",
        to_id: "ph-plain-anon",
        received_at: "2026-12-09T11:53:52.217000Z",
        occurred_at: "2026-12-09T11:53:52.215472Z",
        event_id: "74f14374-f3b5-570b-9b7e-d9a841283d46",
        edge_type: "alias",
        source_protocol: "posthog",
        normalization_version: NORMALIZATION_VERSION,
      },
      {
        project_id: PROJECT,
        from_id: "ph-plain-anon",
        to_id: "ph-plain-user",
        received_at: "2026-12-09T11:53:52.217000Z",
        occurred_at: "2026-12-09T11:53:52.215555Z",
        event_id: "b39be1ef-6798-534e-a6ac-cd07b7bbf950",
        edge_type: "identify",
        source_protocol: "posthog",
        normalization_version: NORMALIZATION_VERSION,
      },
    ]);
  });

  it("capture_gzip-1: the shell's encoding is gzip; a future timestamp resets", async () => {
    const fixture = PYTHON_FIXTURES.captureGzip;
    const route = posthogAdapter.ingestRoutes.find((r) => r.path === "/batch/");
    expect(route?.bodyEncoding(requestOf(fixture))).toBe("gzip");
    // The recorded wire bytes really are the gzip of the stored body.
    const raw = Uint8Array.from(atob(fixture.request.body_base64), (c) => c.charCodeAt(0));
    const inflated = await new Response(
      new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip")),
    ).text();
    expect(inflated).toBe(fixture.request.body_text);

    const result = await replay(fixture, PY_GZIP_RECEIVED);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "542702d1-2ea2-491c-9f23-3fae1648f8e0",
        distinct_id: "user-42",
        received_at: "2026-11-28T18:32:58.000000Z",
        occurred_at: "2026-11-28T18:32:58.000000Z",
        time_basis: "reset_future",
        original_at: "2026-11-29T03:00:00.000000Z",
        sent_at: "2026-11-28T18:32:57.230743Z",
        event_name: "order_completed",
        properties: { order_id: "o-2", amount: 3500, ...PY_GZIP_HOST_PROPS },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
    ]);
  });

  it("ai-batch-all-call-types-plain-01: capture_ai routes to /i/v0/ai/batch/", async () => {
    const fixture = PYTHON_FIXTURES.aiBatch;
    const result = await replay(fixture, fixture.received_at);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "2bfd0093-2071-5f22-b296-0d8353b91f0b",
        received_at: "2026-12-09T11:53:52.224000Z",
        sent_at: "2026-12-09T11:53:52.224054Z",
        occurred_at: "2026-12-09T11:53:52.215618Z",
        original_at: "2026-12-09T11:53:52.215672Z",
        event_name: "$ai_generation",
        properties: {
          $ai_model: "m-1",
          $ai_input_tokens: 12,
          $ai_output_tokens: 3,
          ...PY_HOST_PROPS,
        },
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
    ]);
  });

  it("remote-evaluation-batch-01: $feature_flag_called and send_feature_flags checkout_viewed", async () => {
    const fixture = PYTHON_FIXTURES.remoteEvaluationBatch;
    const result = await replay(fixture, fixture.received_at);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "f7456cec-98b8-4534-835e-5e45ef5a14d9",
        received_at: "2026-12-09T11:53:52.274000Z",
        sent_at: "2026-12-09T11:53:52.273827Z",
        occurred_at: "2026-12-09T11:53:52.267890Z",
        original_at: "2026-12-09T11:53:52.267717Z",
        distinct_id: "flag-user",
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
      pythonRow({
        event_id: "74663160-ebf8-445b-beb0-c08c4485e4d7",
        received_at: "2026-12-09T11:53:52.274000Z",
        sent_at: "2026-12-09T11:53:52.273827Z",
        occurred_at: "2026-12-09T11:53:52.273924Z",
        original_at: "2026-12-09T11:53:52.273751Z",
        distinct_id: "flag-user",
        event_name: "checkout_viewed",
        properties: PY_HOST_PROPS,
        context: { ...PY_HOST_OS, ...PY_LIBRARY },
      }),
    ]);
  });

  it("local-evaluation-batch-01: $feature_flag_called is a track row", async () => {
    const fixture = PYTHON_FIXTURES.localEvaluationBatch;
    const result = await replay(fixture, fixture.received_at);
    expect(result.events).toEqual([
      pythonRow({
        event_id: "8746f456-8781-4bc6-8bd6-6e028bf1a368",
        received_at: "2026-12-09T11:53:54.285000Z",
        sent_at: "2026-12-09T11:53:54.284767Z",
        occurred_at: "2026-12-09T11:53:54.283878Z",
        original_at: "2026-12-09T11:53:54.283645Z",
        distinct_id: "flag-user",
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
