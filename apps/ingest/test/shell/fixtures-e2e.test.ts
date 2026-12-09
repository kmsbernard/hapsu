// Replays every recorded or constructed SDK request under fixtures/ through the whole Worker
// (SELF.fetch: routing, body read and gzip, key lookup, rate limits, normalize, sendRows) with
// the fixtures' own headers, and asserts the status, the body and the rows that reached the
// streams. The rows are compared with what the route's adapter produces for the same request,
// whose exact columns the adapter fixture tests pin down.
import { SELF } from "cloudflare:test";
import { base64ToBytes, type Format2FixtureFile } from "@hapsu/harness/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pyAllCallTypes from "../../../../fixtures/segment/python/2.4.0/recorded/all-call-types-01.json";
import pyAllTypesGzip from "../../../../fixtures/segment/python/2.4.0/recorded/batch-all-types-gzip-01.json";
import pyAllTypesPlain from "../../../../fixtures/segment/python/2.4.0/recorded/batch-all-types-non-ascii-plain-01.json";
import rnAndroid from "../../../../fixtures/segment/rn-legacy/2.20.5/constructed/batch-android.json";
import rnIos from "../../../../fixtures/segment/rn-legacy/2.20.5/recorded-ios/baseline-segment-2.json";
import { posthogAdapter } from "../../src/adapters/posthog/index.ts";
import { segmentAdapter } from "../../src/adapters/segment/index.ts";
import type { Geo, ProtocolAdapter, RequestInfo } from "../../src/adapters/types.ts";
import { PYTHON_FIXTURES, RN_FIXTURES } from "../adapters/posthog/helpers.ts";
import { captureLogs, fakeStreams, ORIGIN, SEOUL_CF, WRITE_KEYS } from "./helpers.ts";

const GEO: Geo = { country: "KR", region: "Seoul", city: "Seoul" };
const RECEIVED_AT = new Date("2026-11-29T01:02:03.456Z");
// Hop-by-hop or recomputed headers that the capture server saw but a replay must not copy.
const DROPPED_HEADERS = new Set(["host", "content-length", "connection"]);

interface Replay {
  name: string;
  adapter: ProtocolAdapter;
  method: string;
  path: string;
  query: string;
  headers: Readonly<Record<string, string>>;
  /** Decompressed body bytes, or null for no body. */
  body: Uint8Array | null;
  /** Bytes on the wire. */
  wire: Uint8Array | null;
}

function isGzip(headers: Readonly<Record<string, string>>): boolean {
  return headers["content-encoding"]?.toLowerCase() === "gzip";
}

function format2Replay(
  name: string,
  adapter: ProtocolAdapter,
  fixture: Format2FixtureFile,
): Replay {
  const body =
    fixture.request.body_text === null ? null : new TextEncoder().encode(fixture.request.body_text);
  const wire =
    fixture.request.body_base64.length > 0 ? base64ToBytes(fixture.request.body_base64) : null;
  return {
    name,
    adapter,
    method: fixture.request.method,
    path: fixture.request.path,
    query: fixture.request.query,
    headers: fixture.request.headers,
    body,
    wire,
  };
}

const REPLAYS: Replay[] = [
  format2Replay(
    "segment python all-call-types-01",
    segmentAdapter,
    pyAllCallTypes as Format2FixtureFile,
  ),
  format2Replay(
    "segment python batch-all-types-gzip-01",
    segmentAdapter,
    pyAllTypesGzip as Format2FixtureFile,
  ),
  format2Replay(
    "segment python batch-all-types-non-ascii-plain-01",
    segmentAdapter,
    pyAllTypesPlain as Format2FixtureFile,
  ),
  format2Replay("segment rn-legacy recorded-ios", segmentAdapter, rnIos as Format2FixtureFile),
  format2Replay("segment rn batch-android", segmentAdapter, rnAndroid as Format2FixtureFile),
  ...Object.entries(PYTHON_FIXTURES).map(([n, f]) =>
    format2Replay(`posthog python ${n}`, posthogAdapter, f),
  ),
  ...Object.entries(RN_FIXTURES).map(([n, f]) =>
    format2Replay(`posthog rn ${n}`, posthogAdapter, f),
  ),
];

async function send(replay: Replay): Promise<Response> {
  const headers = Object.fromEntries(
    Object.entries(replay.headers).filter(([name]) => !DROPPED_HEADERS.has(name.toLowerCase())),
  );
  const query = replay.query ? `?${replay.query}` : "";
  return SELF.fetch(`${ORIGIN}${replay.path}${query}`, {
    method: replay.method,
    headers: { ...headers, "cf-connecting-ip": "192.0.2.10" },
    ...(replay.wire !== null && replay.method !== "GET" && { body: replay.wire }),
    cf: SEOUL_CF,
  } as RequestInit);
}

function info(replay: Replay): RequestInfo {
  return {
    method: replay.method,
    path: replay.path,
    query: new URLSearchParams(replay.query),
    headers: new Headers(replay.headers),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(RECEIVED_AT);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("fixture replay through the Worker", () => {
  for (const replay of REPLAYS) {
    const ingest = replay.adapter.ingestRoutes.find(
      (r) => r.method === replay.method && r.path === replay.path,
    );
    const aux = replay.adapter.auxRoutes.find((r) => r.method === replay.method);

    if (ingest) {
      it(`${replay.name}: ${replay.method} ${replay.path}`, async () => {
        const streams = fakeStreams();
        const logs = captureLogs();
        const res = await send(replay);

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(ingest.success().body);

        // What the adapter makes of the same request, with the project its key maps to.
        const parsed = ingest.parse(info(replay), replay.body ?? new Uint8Array());
        if (!parsed.ok) throw new Error(parsed.error.detail);
        if (parsed.writeKey === undefined) throw new Error("expected writeKey on SDK fixture");
        const projectId = WRITE_KEYS[parsed.writeKey];
        expect(projectId).toBeDefined();
        const expected = await ingest.normalize(parsed.payload, {
          projectId: projectId as string,
          receivedAt: RECEIVED_AT,
          geo: GEO,
        });
        expect(streams.eventRows).toEqual(expected.events);
        expect(streams.eventRows.length).toBeGreaterThan(0);
        // Edges after the send layer's filters: every one the Worker sent is one the adapter made.
        for (const edge of streams.edgeRows) expect(expected.identityEdges).toContainEqual(edge);

        const [line] = logs.requestLines();
        expect(line).toMatchObject({
          protocol: replay.adapter.protocol,
          route: replay.path,
          status: 200,
          outcome: "ok",
          project_id: projectId,
          encoding: isGzip(replay.headers) ? "gzip" : "identity",
        });
        // No key in any log line.
        for (const key of Object.keys(WRITE_KEYS)) expect(logs.text()).not.toContain(key);
      });
    } else {
      it(`${replay.name}: aux ${replay.method} ${replay.path}`, async () => {
        const streams = fakeStreams();
        captureLogs();
        const res = await send(replay);
        expect(aux, "fixture must hit an aux route").toBeDefined();
        expect(res.status).toBe(200);
        const routes = replay.adapter.auxRoutes.filter((r) => r.method === replay.method);
        const bodies = routes.map((r) => r.respond(info(replay), {}).body);
        expect(bodies).toContainEqual(await res.json());
        expect(streams.events).toEqual([]);
      });
    }
  }
});
