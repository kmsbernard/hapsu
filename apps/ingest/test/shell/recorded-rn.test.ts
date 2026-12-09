import { SELF } from "cloudflare:test";
import { base64ToBytes, type Format2FixtureFile } from "@hapsu/harness/core";
import { type EventsRow, eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Vite } from "vitest/node";
import { FLAGS_RESPONSE, REMOTE_CONFIG_RESPONSE } from "../../src/adapters/posthog/aux.ts";
import { DEFAULT_LIMITS } from "../../src/pipeline/limits.ts";
import { checkRow } from "../../src/pipeline/validate.ts";
import { captureLogs, fakeStreams, ORIGIN, POSTHOG_KEY, SEOUL_CF, WRITE_KEYS } from "./helpers.ts";

declare global {
  interface ImportMeta {
    glob: Vite.ImportGlobFunction;
  }
}

type Recording = Format2FixtureFile;

interface SegmentEvent {
  messageId: string;
  type: string;
  event?: string;
  name?: string;
  userId?: string;
  anonymousId: string;
  previousId?: string;
}

interface PostHogEvent {
  uuid: string;
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
}

const segment = import.meta.glob<Recording>(
  [
    "../../../../fixtures/segment/rn-{android,ios}/2.24.2/recorded-{android,ios}/*.json",
    "!../../../../fixtures/segment/rn-{android,ios}/2.24.2/recorded-{android,ios}/*.rows.json",
    "!../../../../fixtures/segment/rn-{android,ios}/2.24.2/recorded-{android,ios}/*.calls.json",
  ],
  { eager: true, import: "default" },
);
const posthog = import.meta.glob<Recording>(
  [
    "../../../../fixtures/posthog/rn-{android,ios}/4.87.3/recorded-{android,ios}/*.json",
    "!../../../../fixtures/posthog/rn-{android,ios}/4.87.3/recorded-{android,ios}/*.rows.json",
    "!../../../../fixtures/posthog/rn-{android,ios}/4.87.3/recorded-{android,ios}/*.calls.json",
  ],
  { eager: true, import: "default" },
);

afterEach(() => vi.restoreAllMocks());

const segmentNames: Record<string, string> = {
  screen: "$screen",
  group: "$groupidentify",
  alias: "$create_alias",
  identify: "$identify",
};

function expectSegmentRow(row: EventsRow, event: SegmentEvent) {
  expect(row).toMatchObject({
    event_id: event.messageId,
    event_kind: event.type,
    event_name: event.event ?? segmentNames[event.type],
    distinct_id: event.userId ?? event.anonymousId,
    distinct_id_kind: event.userId ? "user" : "anonymous",
    anonymous_id: event.anonymousId,
    sdk_name: "analytics-react-native",
    sdk_version: "2.24.2",
  });
  expect(row.user_id).toBe(event.userId);
  expect(row.view_name).toBe(event.name);
  expect(row.session_id).toBeUndefined();
  expect(row.context).not.toHaveProperty("traits");
}

const contextPaths: Record<string, string> = {
  $os_name: "os.name",
  $os_version: "os.version",
  $device_name: "device.name",
  $device_manufacturer: "device.manufacturer",
  $device_type: "hapsu.device_class",
  $app_name: "app.name",
  $app_namespace: "app.namespace",
  $app_version: "app.version",
  $app_build: "app.build",
  $lib: "library.name",
  $lib_version: "library.version",
  $screen_height: "screen.height",
  $screen_width: "screen.width",
  $locale: "locale",
  $timezone: "timezone",
};
const posthogKinds: Record<string, string> = {
  $screen: "screen",
  $groupidentify: "group",
  $create_alias: "alias",
  $identify: "identify",
};

function expectPostHogRow(row: EventsRow, event: PostHogEvent) {
  const p = event.properties;
  const identified = event.event === "$identify" || p.$is_identified === true;
  expect(row).toMatchObject({
    event_id: event.uuid,
    event_kind: posthogKinds[event.event] ?? "track",
    event_name: event.event,
    distinct_id: event.distinct_id,
    distinct_id_kind: identified ? "user" : p.$is_identified === false ? "anonymous" : "unknown",
    sdk_name: "posthog-react-native",
    sdk_version: "4.87.3",
    session_id: p.$session_id,
  });
  expect(p.$session_id).toEqual(expect.any(String));
  expect(row.user_id).toBe(identified ? event.distinct_id : undefined);
  expect(row.anonymous_id).toBe(
    p.$is_identified === false ? event.distinct_id : p.$anon_distinct_id,
  );
  expect(row.view_name).toBe(event.event === "$screen" ? p.$screen_name : undefined);
  const hapsu = (row.context.hapsu ?? {}) as Record<string, unknown>;
  expect(hapsu.current_view_name).toBe(event.event === "$screen" ? undefined : p.$screen_name);
  // A group event's traits are the group's; everywhere else the user's.
  const isGroup = event.event === "$groupidentify";
  expect(row.traits).toEqual(isGroup ? p.$group_set : p.$set);
  expect(hapsu.groups).toEqual(p.$groups);
  expect(row.context.groupId).toBe(isGroup ? p.$group_key : undefined);
  expect(hapsu.group_type).toBe(isGroup ? p.$group_type : undefined);
  const retained = { ...p };
  delete retained.$groups;
  if (isGroup) {
    delete retained.$group_set;
    delete retained.$group_key;
    delete retained.$group_type;
  }
  for (const [key, path] of Object.entries(contextPaths)) {
    if (!Object.hasOwn(p, key)) continue;
    expect(row.context).toHaveProperty(path, p[key]);
    delete retained[key];
  }
  delete retained.$screen_name;
  if (!isGroup) delete retained.$set;
  expect(row.properties).toEqual(retained);
}

function expectSegmentBatch(bodyText: string | null, rows: unknown[]) {
  const expectedEdges = [];
  if (typeof bodyText !== "string") throw new Error("Expected Segment JSON text");
  const { batch } = JSON.parse(bodyText) as { batch: SegmentEvent[] };
  expect(rows).toHaveLength(batch.length);
  for (const [i, event] of batch.entries()) {
    expectSegmentRow(eventsRowSchema.parse(rows[i]), event);
    if (event.type === "identify")
      expectedEdges.push([event.messageId, "identify", event.anonymousId, event.userId]);
    if (event.type === "alias")
      expectedEdges.push([event.messageId, "alias", event.previousId, event.userId]);
  }
  return expectedEdges;
}

function expectPostHogBatch(bodyText: string | null, rows: unknown[]) {
  const expectedEdges = [];
  if (typeof bodyText !== "string") throw new Error("Expected PostHog JSON text");
  const { batch } = JSON.parse(bodyText) as { batch: PostHogEvent[] };
  expect(rows).toHaveLength(batch.length);
  for (const [i, event] of batch.entries()) {
    expectPostHogRow(eventsRowSchema.parse(rows[i]), event);
    if (event.event === "$identify") {
      const anon = event.properties.$anon_distinct_id;
      if (event.distinct_id === "rn-user-B") expect(anon).toMatch(/^[0-9a-f-]{36}$/);
      expectedEdges.push([event.uuid, "identify", anon, event.distinct_id]);
    }
    if (event.event === "$create_alias")
      expectedEdges.push([event.uuid, "alias", event.properties.alias, event.distinct_id]);
  }
  return expectedEdges;
}

const auxResponses: Record<string, unknown> = {
  "GET /v1/projects/FAKE_WRITE_KEY_rn/settings": { integrations: { "Segment.io": {} } },
  [`GET /array/${POSTHOG_KEY}/config`]: REMOTE_CONFIG_RESPONSE,
  "POST /flags/?v=2": FLAGS_RESPONSE,
};

async function replay(
  protocol: "posthog" | "segment",
  platform: "android" | "ios",
  capture: Recording,
) {
  expect(capture.sender.device).toBe(platform);
  const streams = fakeStreams();
  const logs = captureLogs();
  const req = capture.request;
  const url = req.path + (req.query ? `?${req.query}` : "");
  const wire = req.body_base64.length > 0 ? base64ToBytes(req.body_base64) : null;
  const response = await SELF.fetch(ORIGIN + url, {
    method: req.method,
    headers: req.headers,
    ...(wire !== null && req.method !== "GET" ? { body: wire } : {}),
    cf: SEOUL_CF,
  } as RequestInit);
  expect(response.status).toBe(200);
  const output = JSON.stringify([streams.eventRows, streams.edgeRows, logs.text()]);
  for (const key of Object.keys(WRITE_KEYS)) expect(output).not.toContain(key);

  const route = `${req.method} ${url}`;
  if (Object.hasOwn(auxResponses, route)) {
    expect(await response.json()).toEqual(auxResponses[route]);
    expect(streams.eventRows).toEqual([]);
    expect(streams.edgeRows).toEqual([]);
    return;
  }

  const rows = streams.eventRows;
  for (const row of rows) {
    expect(checkRow("events", row, DEFAULT_LIMITS).ok).toBe(true);
    expect(row).toMatchObject({
      project_id: protocol === "segment" ? "proj_segment_rn" : "proj_posthog",
      source_protocol: protocol,
      platform,
      os_name: platform,
      os_version: platform === "ios" ? "27.2" : "16",
      app_version: "1.0.0",
      country_code: "KR",
    });
  }
  const edges = streams.edgeRows.map((row) => {
    expect(checkRow("identity_edges", row, DEFAULT_LIMITS).ok).toBe(true);
    const { event_id, edge_type, from_id, to_id } = identityEdgesRowSchema.parse(row);
    return [event_id, edge_type, from_id, to_id];
  });
  const isSegment = protocol === "segment";
  expect(route).toBe(isSegment ? "POST /v1/b" : "POST /batch/");
  expect(await response.json()).toEqual(isSegment ? { success: true } : { status: 1 });
  const expectedEdges = isSegment
    ? expectSegmentBatch(req.body_text, rows)
    : expectPostHogBatch(req.body_text, rows);
  expect(edges).toEqual(expectedEdges);
  const [request] = logs.requestLines();
  expect(request?.rejected).toEqual({});
  expect(request?.discarded).toEqual({});
  expect(request?.events_in).toBe(rows.length);
}

for (const [protocol, recordings, counts] of [
  ["segment", segment, { android: 19, ios: 20 }],
  ["posthog", posthog, { android: 26, ios: 27 }],
] as const) {
  for (const platform of ["android", "ios"] as const) {
    const files = Object.entries(recordings).filter(([path]) =>
      path.includes(`/recorded-${platform}/`),
    );
    describe(`${protocol} real RN recordings on ${platform}`, () => {
      it("contains the checkpoint requests", () => expect(files).toHaveLength(counts[platform]));
      for (const [path, capture] of files) {
        it(path.slice(path.lastIndexOf("/") + 1), () => replay(protocol, platform, capture));
      }
    });
  }
}
