// Self-test of the Layer 1 harness checks (§12).
// Verifies two things using the EXACT `replayOnce` imported from `harness-runner.ts` (B1):
// 1. Every Layer 1 bug alteration from §12 (plus CORS, schema, attribution, response, aux,
//    missing-pass, and duplicate-ID checks) fails the expected invariant.
// 2. Real Worker replay wiring feeds request.cf and toggles all three privacy vars.
import {
  checkLayer1Invariants,
  fixtureToRawRequest,
  type LoadedFixture,
  loadFixtureFile,
  matchLegacySidecar,
  type ProtocolHarness,
  type Sender,
} from "@hapsu/harness/core";
import credentials from "@hapsu/harness/credentials.json" with { type: "json" };
import { afterEach, describe, expect, it, vi } from "vitest";
import segPythonFixture from "../../../fixtures/segment/python/2.4.0/batch-numeric-ids-plain.json";
import segWebFixture from "./fixtures/recorded-web/segment-desktop.json";
import {
  CREDENTIAL_VALUES,
  MANIFESTS,
  replayOnce,
  SECOND_CLIENT_IP,
  US_CF,
} from "./harness-runner.ts";
import { SEOUL_CF } from "./shell/helpers.ts";

async function loadTestFixture(
  protocol: string,
  relativePath: string,
  raw: unknown,
  predicate?: (f: LoadedFixture) => boolean,
): Promise<{ manifest: ProtocolHarness; sender: Sender; fixture: LoadedFixture }> {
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
    const webCtx = await loadTestFixture(
      "segment",
      "apps/ingest/test/fixtures/recorded-web/segment-desktop.json",
      segWebFixture,
      (f) => f.scenario.includes("/campaign") && f.request.method === "POST",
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
    const webCtx = await loadTestFixture(
      "segment",
      "apps/ingest/test/fixtures/recorded-web/segment-desktop.json",
      segWebFixture,
      (f) => f.scenario.includes("/campaign") && f.request.method === "POST",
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
});
