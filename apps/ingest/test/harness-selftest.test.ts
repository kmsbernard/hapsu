// Self-test of the Layer 1 harness checks (§12).
// Verifies two things:
// 1. Every Layer 1 bug alteration from §12 fails the expected invariant (with golden rows left out).
// 2. Real Worker replay wiring actually feeds request.cf and switches strict privacy vars.
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  allCredentialValues,
  attachAdapters,
  base64ToBytes,
  checkLayer1Invariants,
  type Format2Fixture,
  fixtureToRawRequest,
  loadFixtureFile,
  matchLegacySidecar,
  type ProtocolHarness,
  type ReplayPassOutput,
  type Sender,
} from "@hapsu/harness/core";
import credentials from "@hapsu/harness/credentials.json" with { type: "json" };
import { BUILTIN_PROTOCOLS } from "@hapsu/harness/protocols";
import { afterEach, describe, expect, it, vi } from "vitest";
import segPythonFixture from "../../../fixtures/segment/python/2.4.0/batch-numeric-ids-plain.json";
import { ADAPTERS } from "../src/index.ts";
import segWebFixture from "./fixtures/recorded-web/segment-desktop.json";
import { captureLogs, fakeStreams, ORIGIN, SEOUL_CF } from "./shell/helpers.ts";

const US_CF = { country: "US", region: "California", city: "San Francisco" };
const SECOND_IP = "198.51.100.20";
const CREDENTIAL_VALUES = allCredentialValues(credentials);
const MANIFESTS = attachAdapters(BUILTIN_PROTOCOLS, ADAPTERS);

async function replayLive(
  fixture: Format2Fixture,
  options: {
    readonly cf: { readonly country: string; readonly region: string; readonly city: string };
    readonly clientIp: string;
    readonly strictPrivacy?: boolean | undefined;
  },
): Promise<ReplayPassOutput> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(fixture.received_at));

  const strictVars = {
    PRIVACY_COLLECT_IP: "false",
    PRIVACY_COLLECT_USER_AGENT: "false",
    PRIVACY_STRIP_URL_QUERY: "true",
  } as const;
  const originalEnv: Record<string, unknown> = {};
  if (options.strictPrivacy) {
    for (const [k, v] of Object.entries(strictVars)) {
      originalEnv[k] = (env as unknown as Record<string, unknown>)[k];
      (env as unknown as Record<string, unknown>)[k] = v;
    }
  }

  try {
    const streams = fakeStreams();
    const logs = captureLogs();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(fixture.request.headers)) {
      if (!["host", "content-length", "connection"].includes(k.toLowerCase())) {
        headers[k] = v;
      }
    }
    headers["cf-connecting-ip"] = options.clientIp;
    const wire =
      fixture.request.body_base64.length > 0 ? base64ToBytes(fixture.request.body_base64) : null;
    const query = fixture.request.query ? `?${fixture.request.query}` : "";
    const res = await SELF.fetch(`${ORIGIN}${fixture.request.path}${query}`, {
      method: fixture.request.method,
      headers,
      ...(wire ? { body: wire } : {}),
      cf: options.cf,
    } as RequestInit);
    const text = await res.text();
    const outHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      outHeaders[k.toLowerCase()] = v;
    });
    const reqLine = logs.requestLines()[0];
    return {
      status: res.status,
      headers: outHeaders,
      body: text ? JSON.parse(text) : null,
      events: streams.eventRows as Record<string, unknown>[],
      identityEdges: streams.edgeRows as Record<string, unknown>[],
      rejected: reqLine?.rejected ?? {},
      discarded: reqLine?.discarded ?? {},
      logsText: logs.text(),
      geoCountry: options.cf.country,
    };
  } finally {
    if (options.strictPrivacy) {
      for (const [k, v] of Object.entries(originalEnv)) {
        (env as unknown as Record<string, unknown>)[k] = v;
      }
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}

async function loadTestFixture(
  protocol: string,
  relativePath: string,
  raw: unknown,
  predicate?: (f: Format2Fixture) => boolean,
): Promise<{ manifest: ProtocolHarness; sender: Sender; fixture: Format2Fixture }> {
  const manifest = MANIFESTS.find((m) => m.protocol === protocol);
  if (!manifest) throw new Error(`Missing manifest ${protocol}`);
  const sidecar = matchLegacySidecar(relativePath, manifest.legacySidecars ?? []);
  const fixtures = await loadFixtureFile(relativePath, raw, manifest, sidecar);
  const fixture = predicate ? fixtures.find(predicate) : fixtures[0];
  if (!fixture) throw new Error(`No matching fixture in ${relativePath}`);
  const sender = manifest.senders.find((s) => s.id === fixture.sender.id);
  if (!sender) throw new Error(`Missing sender ${fixture.sender.id}`);
  return { manifest, sender, fixture };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("harness Layer 1 self-test (§12)", () => {
  it("catches every Layer 1 alteration when applied to real Worker output", async () => {
    const serverCtx = await loadTestFixture(
      "segment",
      "fixtures/segment/python/2.4.0/batch-numeric-ids-plain.json",
      segPythonFixture,
    );
    const serverRaw = fixtureToRawRequest(serverCtx.fixture);
    const serverDecoded = await serverCtx.manifest.wire.decode(serverRaw);
    const serverWireEvents = serverCtx.manifest.wire.events(serverDecoded, serverRaw);

    const basePassA = await replayLive(serverCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: serverCtx.fixture.client_ip,
    });
    const basePassB = await replayLive(serverCtx.fixture, {
      cf: US_CF,
      clientIp: SECOND_IP,
    });
    const baseStrict = await replayLive(serverCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: serverCtx.fixture.client_ip,
      strictPrivacy: true,
    });

    // Sanity: unaltered real output passes every check.
    const clean = checkLayer1Invariants({
      fixture: serverCtx.fixture,
      manifest: serverCtx.manifest,
      sender: serverCtx.sender,
      routeKind: "ingest",
      decoded: serverDecoded,
      wireEvents: serverWireEvents,
      credentialValues: CREDENTIAL_VALUES,
      passA: basePassA,
      passB: basePassB,
      strictPass: baseStrict,
    });
    expect(clean).toEqual([]);

    // 1. Time rows altered to time_basis='invalid', occurred_at=received_at → caught by time_basis
    const badTime = checkLayer1Invariants({
      fixture: serverCtx.fixture,
      manifest: serverCtx.manifest,
      sender: serverCtx.sender,
      routeKind: "ingest",
      decoded: serverDecoded,
      wireEvents: serverWireEvents,
      credentialValues: CREDENTIAL_VALUES,
      passA: {
        ...basePassA,
        events: basePassA.events.map((r) => ({
          ...r,
          time_basis: "invalid",
          occurred_at: r.received_at,
        })),
      },
    });
    expect(badTime.some((f) => f.check === "time_basis")).toBe(true);

    // 2. All rows removed and listed as rejected → caught by declared_rejections
    const allRejected = checkLayer1Invariants({
      fixture: serverCtx.fixture,
      manifest: serverCtx.manifest,
      sender: serverCtx.sender,
      routeKind: "ingest",
      decoded: serverDecoded,
      wireEvents: serverWireEvents,
      credentialValues: CREDENTIAL_VALUES,
      passA: {
        ...basePassA,
        events: [],
        rejected: { simulated_quarantine: serverWireEvents.length },
      },
    });
    expect(allRejected.some((f) => f.check === "declared_rejections")).toBe(true);

    // 3. A key copied into properties → caught by key_leak
    const leakedKey = Object.keys(credentials.writeKeys)[0] as string;
    const keyLeaked = checkLayer1Invariants({
      fixture: serverCtx.fixture,
      manifest: serverCtx.manifest,
      sender: serverCtx.sender,
      routeKind: "ingest",
      decoded: serverDecoded,
      wireEvents: serverWireEvents,
      credentialValues: CREDENTIAL_VALUES,
      passA: {
        ...basePassA,
        events: basePassA.events.map((r, i) =>
          i === 0 ? { ...r, properties: { ...(r.properties as object), leaked: leakedKey } } : r,
        ),
      },
    });
    expect(keyLeaked.some((f) => f.check === "key_leak")).toBe(true);

    // 4. A server sender's country_code made to follow request.cf → caught by geo
    const serverGeoLeak = checkLayer1Invariants({
      fixture: serverCtx.fixture,
      manifest: serverCtx.manifest,
      sender: serverCtx.sender,
      routeKind: "ingest",
      decoded: serverDecoded,
      wireEvents: serverWireEvents,
      credentialValues: CREDENTIAL_VALUES,
      passA: {
        ...basePassA,
        events: basePassA.events.map((r) => ({ ...r, country_code: "KR" })),
      },
      passB: {
        ...basePassB,
        events: basePassB.events.map((r) => ({ ...r, country_code: "US" })),
      },
    });
    expect(serverGeoLeak.some((f) => f.check === "geo")).toBe(true);

    // 5. A row duplicated under a new event_id → caught by row_count
    const duplicated = checkLayer1Invariants({
      fixture: serverCtx.fixture,
      manifest: serverCtx.manifest,
      sender: serverCtx.sender,
      routeKind: "ingest",
      decoded: serverDecoded,
      wireEvents: serverWireEvents,
      credentialValues: CREDENTIAL_VALUES,
      passA: {
        ...basePassA,
        events: [
          ...basePassA.events,
          { ...(basePassA.events[0] as Record<string, unknown>), event_id: "dup-extra-id" },
        ],
      },
    });
    expect(duplicated.some((f) => f.check === "row_count")).toBe(true);

    // 6. A URL query left in place under strict privacy → caught by privacy
    const webCtx = await loadTestFixture(
      "segment",
      "apps/ingest/test/fixtures/recorded-web/segment-desktop.json",
      segWebFixture,
      (f) => f.scenario.includes("/campaign") && f.request.method === "POST",
    );
    const webRaw = fixtureToRawRequest(webCtx.fixture);
    const webDecoded = await webCtx.manifest.wire.decode(webRaw);
    const webWireEvents = webCtx.manifest.wire.events(webDecoded, webRaw);

    const webPassA = await replayLive(webCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: webCtx.fixture.client_ip,
    });
    const webPassB = await replayLive(webCtx.fixture, {
      cf: US_CF,
      clientIp: SECOND_IP,
    });
    // Pass the non-strict output as strictPass so the URL query `extra=keep` stays in place!
    const queryLeaked = checkLayer1Invariants({
      fixture: webCtx.fixture,
      manifest: webCtx.manifest,
      sender: webCtx.sender,
      routeKind: "ingest",
      decoded: webDecoded,
      wireEvents: webWireEvents,
      credentialValues: CREDENTIAL_VALUES,
      passA: webPassA,
      passB: webPassB,
      strictPass: webPassA,
    });
    expect(queryLeaked.some((f) => f.check === "privacy")).toBe(true);
  });

  it("wiring assertion (§12): live Worker replay applies request.cf and toggles strict privacy", async () => {
    const webCtx = await loadTestFixture(
      "segment",
      "apps/ingest/test/fixtures/recorded-web/segment-desktop.json",
      segWebFixture,
      (f) => f.scenario.includes("/campaign") && f.request.method === "POST",
    );

    const passKR = await replayLive(webCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: webCtx.fixture.client_ip,
    });
    const passUS = await replayLive(webCtx.fixture, {
      cf: US_CF,
      clientIp: SECOND_IP,
    });
    const passStrict = await replayLive(webCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: webCtx.fixture.client_ip,
      strictPrivacy: true,
    });

    // Fixed request.cf actually flows into the Worker and sets country_code.
    expect(passKR.events.length).toBeGreaterThan(0);
    expect(passKR.events.every((r) => r.country_code === "KR")).toBe(true);
    expect(passUS.events.every((r) => r.country_code === "US")).toBe(true);

    // Default pass keeps the URL query `extra=keep`; strict privacy pass removes it.
    expect(JSON.stringify(passKR.events)).toContain("extra=keep");
    expect(JSON.stringify(passStrict.events)).not.toContain("extra=keep");
  });
});
