// Replays every recorded or constructed SDK request under fixtures/ through the whole Worker
// (SELF.fetch: routing, body read and gzip, key lookup, rate limits, normalize, sendRows) with
// the fixtures' own headers, and asserts the status, the body and the rows that reached the
// streams. The rows are compared with what the route's adapter produces for the same request,
// whose exact columns the adapter fixture tests pin down.
import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pyAllTypes from "../../../../fixtures/segment/python/2.4.0/batch-all-types-gzip.json";
import pyNumericIds from "../../../../fixtures/segment/python/2.4.0/batch-numeric-ids-plain.json";
import rnAndroid from "../../../../fixtures/segment/react-native/2.20.5/batch-android.json";
import rnIos from "../../../../fixtures/segment/react-native/2.20.5/batch-ios.json";
import { posthogAdapter } from "../../src/adapters/posthog/index.ts";
import { segmentAdapter } from "../../src/adapters/segment/index.ts";
import type { Geo, ProtocolAdapter, RequestInfo } from "../../src/adapters/types.ts";
import { type Fixture, PYTHON_FIXTURES, RN_FIXTURES } from "../adapters/posthog/helpers.ts";
import { captureLogs, fakeStreams, gzip, ORIGIN, SEOUL_CF, WRITE_KEYS } from "./helpers.ts";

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
  headers: Record<string, string>;
  /** Decompressed body bytes, or null for no body. */
  body: Uint8Array | null;
  /** Bytes on the wire. */
  wire: () => Promise<Uint8Array | null>;
}

function base64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function isGzip(headers: Record<string, string>): boolean {
  return headers["content-encoding"]?.toLowerCase() === "gzip";
}

interface SegmentCapture {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

function segmentReplay(name: string, capture: SegmentCapture): Replay {
  const body = new TextEncoder().encode(JSON.stringify(capture.body));
  return {
    name,
    adapter: segmentAdapter,
    method: capture.method,
    path: capture.path,
    query: "",
    headers: capture.headers,
    body,
    // The Segment captures store the decompressed body only, so gzip requests are re-encoded.
    wire: async () => (isGzip(capture.headers) ? gzip(body) : body),
  };
}

function posthogReplay(name: string, fixture: Fixture): Replay {
  const body = fixture.body === null ? null : new TextEncoder().encode(fixture.body);
  return {
    name,
    adapter: posthogAdapter,
    method: fixture.method,
    path: fixture.path,
    query: fixture.query,
    headers: fixture.headers,
    body,
    wire: async () => (fixture.raw_body_base64 ? base64(fixture.raw_body_base64) : body),
  };
}

const REPLAYS: Replay[] = [
  segmentReplay("segment python batch-all-types-gzip", pyAllTypes as SegmentCapture),
  segmentReplay("segment python batch-numeric-ids-plain", pyNumericIds as SegmentCapture),
  segmentReplay("segment rn batch-ios", rnIos as SegmentCapture),
  segmentReplay("segment rn batch-android", rnAndroid as SegmentCapture),
  ...Object.entries(PYTHON_FIXTURES).map(([n, f]) => posthogReplay(`posthog python ${n}`, f)),
  ...Object.entries(RN_FIXTURES).map(([n, f]) => posthogReplay(`posthog rn ${n}`, f)),
];

async function send(replay: Replay): Promise<Response> {
  const headers = Object.fromEntries(
    Object.entries(replay.headers).filter(([name]) => !DROPPED_HEADERS.has(name.toLowerCase())),
  );
  const query = replay.query ? `?${replay.query}` : "";
  const wire = await replay.wire();
  return SELF.fetch(`${ORIGIN}${replay.path}${query}`, {
    method: replay.method,
    headers: { ...headers, "cf-connecting-ip": "192.0.2.10" },
    ...(wire !== null && replay.method !== "GET" && { body: wire }),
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
