// Self-test of the Layer 1 harness checks (§12).
// Verifies two things using the EXACT `replayOnce` imported from `harness-runner.ts` (B1):
// 1. Every Layer 1 bug alteration from §12 (plus CORS, schema, attribution, response, aux,
//    missing-pass, and duplicate-ID checks) fails the expected invariant.
// 2. Real Worker replay wiring feeds request.cf and toggles all three privacy vars.
import {
  type Call,
  checkLayer1Invariants,
  checkLayer2CallFacts,
  fixtureToRawRequest,
  type LoadedFixture,
  loadFixtureFile,
  type ProtocolHarness,
  type Sender,
} from "@hapsu/harness/core";
import credentials from "@hapsu/harness/credentials.json" with { type: "json" };
import { afterEach, describe, expect, it, vi } from "vitest";
import rcPurchaseCalls from "../../../fixtures/revenuecat/webhook/1.0/constructed/initial-purchase.calls.json";
import rcPurchaseFixture from "../../../fixtures/revenuecat/webhook/1.0/constructed/initial-purchase-01.json";
import segPythonFixture from "../../../fixtures/segment/python/2.4.0/recorded/all-call-types-01.json";
import segWebCampaignFixture from "../../../fixtures/segment/web/1.84.4/recorded/segment-desktop-06.json";
import segWebIdentifyFixture from "../../../fixtures/segment/web/1.84.4/recorded/segment-desktop-16.json";
import {
  CREDENTIAL_VALUES,
  MANIFESTS,
  replayOnce,
  SECOND_CLIENT_IP,
  US_CF,
} from "./harness-runner.ts";
import { SEOUL_CF } from "./shell/helpers.ts";

function loadTestFixture(
  protocol: string,
  relativePath: string,
  raw: unknown,
): { manifest: ProtocolHarness; sender: Sender; fixture: LoadedFixture } {
  const manifest = MANIFESTS.find((m) => m.protocol === protocol);
  if (!manifest) throw new Error(`Missing manifest ${protocol}`);
  const fixture = loadFixtureFile(relativePath, raw, manifest);
  const sender = manifest.senders.find((s) => s.id === fixture.sender.id);
  if (!sender) throw new Error(`Missing sender ${fixture.sender.id}`);
  return { manifest, sender, fixture };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("harness Layer 1 self-test (§12)", () => {
  // Keep `replayOnce` calls in chronological `received_at` order across tests so fake clocks
  // never move backwards across QuotaGate leases within a single Worker isolate (2026-12-04
  // revenuecat → 2026-12-09T11:53Z segment-python → 2026-12-09T12:31Z segment-web-06 →
  // 2026-12-09T12:31Z segment-web-16).
  it("Layer 2 self-test (vendor webhook): catches altered event_name on RevenueCat delivery", async () => {
    const rcCtx = loadTestFixture(
      "revenuecat",
      "fixtures/revenuecat/webhook/1.0/constructed/initial-purchase-01.json",
      rcPurchaseFixture,
    );
    const rcPass = await replayOnce(rcCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: rcCtx.fixture.client_ip,
      expectRequestLog: true,
    });
    const rcBase = checkLayer2CallFacts({
      scenarioId: "fixtures/revenuecat/webhook/1.0/constructed/initial-purchase",
      protocol: rcCtx.manifest.protocol,
      sender: rcCtx.sender,
      calls: rcPurchaseCalls.calls,
      events: rcPass.events,
      identityEdges: rcPass.identityEdges,
    });
    expect(rcBase.failures).toEqual([]);

    const rcBadName = checkLayer2CallFacts({
      scenarioId: "fixtures/revenuecat/webhook/1.0/constructed/initial-purchase",
      protocol: rcCtx.manifest.protocol,
      sender: rcCtx.sender,
      calls: rcPurchaseCalls.calls,
      events: rcPass.events.map((r) => ({ ...r, event_name: "wrong_vendor_event" })),
      identityEdges: rcPass.identityEdges,
    });
    expect(rcBadName.failures.some((f) => f.check === "call_fact")).toBe(true);
  });

  it("catches every Layer 1 alteration when applied to real Worker output", async () => {
    // Run earlier segment-python fixture (2026-12-09T11:53Z) before segment-web (2026-12-09T12:31Z).
    const serverCtx = loadTestFixture(
      "segment",
      "fixtures/segment/python/2.4.0/recorded/all-call-types-01.json",
      segPythonFixture,
    );
    const serverRaw = fixtureToRawRequest(serverCtx.fixture);
    const serverDecoded = await serverCtx.manifest.wire.decode(serverRaw);
    const serverWireEvents = serverCtx.manifest.wire.events(serverDecoded, serverRaw);

    const basePassA = await replayOnce(serverCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: serverCtx.fixture.client_ip,
      expectRequestLog: true,
    });
    const basePassB = await replayOnce(serverCtx.fixture, {
      cf: US_CF,
      clientIp: SECOND_CLIENT_IP,
      expectRequestLog: true,
    });
    const baseStrict = await replayOnce(serverCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: serverCtx.fixture.client_ip,
      strictPrivacy: true,
      expectRequestLog: true,
    });

    const webCtx = loadTestFixture(
      "segment",
      "fixtures/segment/web/1.84.4/recorded/segment-desktop-06.json",
      segWebCampaignFixture,
    );
    const webRaw = fixtureToRawRequest(webCtx.fixture);
    const webDecoded = await webCtx.manifest.wire.decode(webRaw);
    const webWireEvents = webCtx.manifest.wire.events(webDecoded, webRaw);

    const webPassA = await replayOnce(webCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: webCtx.fixture.client_ip,
      expectRequestLog: true,
    });
    const webPassB = await replayOnce(webCtx.fixture, {
      cf: US_CF,
      clientIp: SECOND_CLIENT_IP,
      expectRequestLog: true,
    });
    const webStrict = await replayOnce(webCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: webCtx.fixture.client_ip,
      strictPrivacy: true,
      expectRequestLog: true,
    });

    const baseInput = {
      fixture: serverCtx.fixture,
      manifest: serverCtx.manifest,
      sender: serverCtx.sender,
      routeKind: "ingest" as const,
      decoded: serverDecoded,
      wireEvents: serverWireEvents,
      credentialValues: CREDENTIAL_VALUES,
      passA: basePassA,
      passB: basePassB,
      strictPass: baseStrict,
    };

    // Sanity: unaltered real output passes every check.
    expect(checkLayer1Invariants(baseInput)).toEqual([]);

    // 1. Time rows altered to time_basis='invalid', occurred_at=received_at → caught by time_basis
    const badTime = checkLayer1Invariants({
      ...baseInput,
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
      ...baseInput,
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
      ...baseInput,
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
      ...baseInput,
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
      ...baseInput,
      passA: {
        ...basePassA,
        events: [
          ...basePassA.events,
          { ...(basePassA.events[0] as Record<string, unknown>), event_id: "dup-extra-id" },
        ],
      },
    });
    expect(duplicated.some((f) => f.check === "row_count")).toBe(true);

    // 6. A URL query left in place under strict privacy (isolated from User-Agent, B2)
    // Start from the real strict output (UA already stripped!) and put ONLY the URL query back.
    const webStrictWithUrlQuery = {
      ...webStrict,
      events: webStrict.events.map((r, i) =>
        i === 0
          ? {
              ...r,
              context: {
                ...(r.context as Record<string, unknown>),
                page: {
                  ...((r.context as { page?: Record<string, unknown> }).page ?? {}),
                  url: "http://127.0.0.1:18765/campaign?extra=keep#fragment",
                },
              },
            }
          : r,
      ),
    };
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
      strictPass: webStrictWithUrlQuery,
    });
    expect(queryLeaked.some((f) => f.groupKey.startsWith("privacy:url_query_leaked:"))).toBe(true);
    expect(queryLeaked.some((f) => f.groupKey === "privacy:user_agent_leaked")).toBe(false);

    // Additional Layer 1 negative checks (N1, N2, N3):
    // 7. Wildcard CORS `*` without credentials fails response_cors
    const badCors = checkLayer1Invariants({
      fixture: webCtx.fixture,
      manifest: webCtx.manifest,
      sender: webCtx.sender,
      routeKind: "ingest",
      decoded: webDecoded,
      wireEvents: webWireEvents,
      credentialValues: CREDENTIAL_VALUES,
      passA: {
        ...webPassA,
        headers: { "access-control-allow-origin": "*" },
      },
      passB: webPassB,
      strictPass: webStrict,
    });
    expect(badCors.some((f) => f.groupKey === "response_cors:allow_origin")).toBe(true);
    expect(badCors.some((f) => f.groupKey === "response_cors:allow_credentials")).toBe(true);

    // 8. Missing passB / strictPass on ingest fails loudly (never silently skips)
    const missingPasses = checkLayer1Invariants({
      ...baseInput,
      passB: undefined,
      strictPass: undefined,
    });
    expect(missingPasses.some((f) => f.groupKey === "geo:missing_passB")).toBe(true);
    expect(missingPasses.some((f) => f.groupKey === "privacy:missing_strict_pass")).toBe(true);

    // 9. Schema invalid row, wrong attribution, wrong response body, and aux emitting a row
    const badSchema = checkLayer1Invariants({
      ...baseInput,
      passA: {
        ...basePassA,
        events: basePassA.events.map((r, i) => (i === 0 ? { ...r, event_kind: "bogus" } : r)),
      },
    });
    expect(badSchema.some((f) => f.check === "schema_events")).toBe(true);

    const badAttr = checkLayer1Invariants({
      ...baseInput,
      passA: {
        ...basePassA,
        events: basePassA.events.map((r, i) => (i === 0 ? { ...r, sdk_name: "wrong-sdk" } : r)),
      },
    });
    expect(badAttr.some((f) => f.check === "sdk_name")).toBe(true);

    const badBody = checkLayer1Invariants({
      ...baseInput,
      passA: { ...basePassA, body: { wrong: true } },
    });
    expect(badBody.some((f) => f.check === "response_body")).toBe(true);

    const auxWithRow = checkLayer1Invariants({
      ...baseInput,
      routeKind: "aux",
    });
    expect(auxWithRow.some((f) => f.check === "aux_zero_rows")).toBe(true);
  });

  it("wiring assertion (§12): shared replayOnce applies request.cf and toggles all privacy vars", async () => {
    const webCtx = loadTestFixture(
      "segment",
      "fixtures/segment/web/1.84.4/recorded/segment-desktop-06.json",
      segWebCampaignFixture,
    );

    const passKR = await replayOnce(webCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: webCtx.fixture.client_ip,
      expectRequestLog: true,
    });
    const passUS = await replayOnce(webCtx.fixture, {
      cf: US_CF,
      clientIp: SECOND_CLIENT_IP,
      expectRequestLog: true,
    });
    const passWithIp = await replayOnce(webCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: webCtx.fixture.client_ip,
      privacyOverrides: { PRIVACY_COLLECT_IP: "true" },
      expectRequestLog: true,
    });
    const passStrict = await replayOnce(webCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: webCtx.fixture.client_ip,
      strictPrivacy: true,
      expectRequestLog: true,
    });

    // 1. Fixed request.cf actually flows through replayOnce into the Worker.
    expect(passKR.events.length).toBeGreaterThan(0);
    expect(passKR.events.every((r) => r.country_code === "KR")).toBe(true);
    expect(passUS.events.every((r) => r.country_code === "US")).toBe(true);

    // 2. URL query switch: default pass keeps `extra=keep`, strict pass removes it.
    expect(JSON.stringify(passKR.events)).toContain("extra=keep");
    expect(JSON.stringify(passStrict.events)).not.toContain("extra=keep");

    // 3. User-Agent switch: default pass keeps `Mozilla/`, strict pass removes it.
    expect(JSON.stringify(passKR.events)).toContain("Mozilla/");
    expect(JSON.stringify(passStrict.events)).not.toContain("Mozilla/");

    // 4. IP switch: PRIVACY_COLLECT_IP=true keeps client_ip, strict pass removes it.
    expect(JSON.stringify(passWithIp.events)).toContain(webCtx.fixture.client_ip);
    expect(JSON.stringify(passStrict.events)).not.toContain(webCtx.fixture.client_ip);
  });

  it("Layer 2 self-test (§12 rows 3 & 4): catches removed identity edges and altered event_name / event_kind", async () => {
    // Real client web identify fixture -> emits an identity edge + identify row.
    const webIdentifyCtx = loadTestFixture(
      "segment",
      "fixtures/segment/web/1.84.4/recorded/segment-desktop-16.json",
      segWebIdentifyFixture,
    );
    const idPass = await replayOnce(webIdentifyCtx.fixture, {
      cf: SEOUL_CF,
      clientIp: webIdentifyCtx.fixture.client_ip,
      expectRequestLog: true,
    });
    expect(idPass.events.length).toBeGreaterThan(0);
    expect(idPass.identityEdges.length).toBeGreaterThan(0);

    const identifyUser = String(idPass.events[0]?.user_id ?? idPass.events[0]?.distinct_id);
    const markedTrackRow = {
      ...(idPass.events[0] as Record<string, unknown>),
      event_id: "selftest-marked-track-1",
      event_kind: "track",
      event_name: "Order Completed",
      properties: { hapsu_step: "selftest#1" },
    };
    const scenarioEvents = [...idPass.events, markedTrackRow];
    const scenarioCalls: readonly Call[] = [
      { kind: "identify", user: identifyUser, edge: true },
      { marker: "selftest#1", kind: "track", name: "Order Completed", user: identifyUser },
    ];

    // Baseline passes Layer 2 cleanly.
    const baseline = checkLayer2CallFacts({
      scenarioId: "selftest-identity-journey",
      protocol: webIdentifyCtx.manifest.protocol,
      sender: webIdentifyCtx.sender,
      calls: scenarioCalls,
      events: scenarioEvents,
      identityEdges: idPass.identityEdges,
    });
    expect(baseline.failures).toEqual([]);
    expect(baseline.matchedCalls).toBe(2);

    // §12 row 3: Identity edges removed -> caught by Layer 2 edge_fact
    const edgesRemoved = checkLayer2CallFacts({
      scenarioId: "selftest-identity-journey",
      protocol: webIdentifyCtx.manifest.protocol,
      sender: webIdentifyCtx.sender,
      calls: scenarioCalls,
      events: scenarioEvents,
      identityEdges: [],
    });
    expect(edgesRemoved.failures.some((f) => f.check === "edge_fact")).toBe(true);

    // §12 row 4a: A row's event_name changed -> caught by Layer 2 call_fact
    const badName = checkLayer2CallFacts({
      scenarioId: "selftest-identity-journey",
      protocol: webIdentifyCtx.manifest.protocol,
      sender: webIdentifyCtx.sender,
      calls: scenarioCalls,
      events: scenarioEvents.map((r) =>
        r.event_id === "selftest-marked-track-1" ? { ...r, event_name: "Wrong Name" } : r,
      ),
      identityEdges: idPass.identityEdges,
    });
    expect(badName.failures.some((f) => f.groupKey === "call_fact:event_name")).toBe(true);

    // §12 row 4b: A row's event_kind changed -> caught by Layer 2 call_fact
    const badKind = checkLayer2CallFacts({
      scenarioId: "selftest-identity-journey",
      protocol: webIdentifyCtx.manifest.protocol,
      sender: webIdentifyCtx.sender,
      calls: scenarioCalls,
      events: scenarioEvents.map((r) =>
        r.event_id === "selftest-marked-track-1" ? { ...r, event_kind: "page" } : r,
      ),
      identityEdges: idPass.identityEdges,
    });
    expect(badKind.failures.some((f) => f.groupKey === "call_fact:event_kind")).toBe(true);
  });
});
