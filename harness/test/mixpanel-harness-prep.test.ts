import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { inspectRequestWithManifest } from "../../harness/recorders/rn/recorder/lib.ts";
import {
  bytesToBase64,
  bytesToUtf8,
  CONTROLLED_RANDOM_ID_PREFIX,
  checkLayer1Invariants,
  checkLayer2CallFacts,
  createControlledRandomIdGenerator,
  createDeterministicUuidGenerator,
  type Format2FixtureFile,
  fixtureToRawRequest,
  gunzipBytes,
  gunzipBytesSync,
  gzipBytes,
  installDeterministicRandomUuid,
  loadFixtureFile,
  type Probe,
  type RandomUuidTarget,
  type RawRequest,
  runCheckA,
  type Sender,
  type UuidV4,
  utf8ToBytes,
} from "../core/index.ts";
import {
  mixpanelManifest,
  posthogManifest,
  revenuecatManifest,
  segmentManifest,
} from "../protocols/index.ts";
import { classifyMixpanelTime } from "../protocols/mixpanel/index.ts";
import { createMixpanelOracle } from "../services/mixpanel/probes.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const R1_UUID_V4_RE = /^r1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function walkFixtureFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Import export fixtures are not Format 2 requests (Check C replays them).
      if (entry.name === "export") continue;
      results.push(...walkFixtureFiles(full));
    } else if (
      entry.name.endsWith(".json") &&
      !entry.name.endsWith(".calls.json") &&
      !entry.name.endsWith(".rows.json") &&
      !entry.name.endsWith(".meta.json")
    ) {
      results.push(full);
    }
  }
  return results.sort();
}

function getMixpanelSender(id: string): Sender {
  const sender = mixpanelManifest.senders.find((s) => s.id === id);
  if (!sender) throw new Error(`Missing Mixpanel sender "${id}"`);
  return sender;
}

function makeMixpanelRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project_id: "proj_mixpanel_web",
    event_id: "h1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    received_at: "2026-12-05T17:07:53.000000Z",
    occurred_at: "2026-12-05T17:07:53.000000Z",
    original_at: null,
    sent_at: null,
    time_basis: "client",
    event_kind: "track",
    event_name: "order_completed",
    distinct_id: "u-1",
    distinct_id_kind: "user",
    platform: "ios",
    properties: {},
    context: {},
    source_protocol: "mixpanel",
    sdk_name: "react-native",
    normalization_version: 2,
    ...overrides,
  };
}

function makePass(
  events: readonly Record<string, unknown>[],
  overrides: Partial<{
    status: number;
    headers: Readonly<Record<string, string>>;
    body: unknown;
    geoCountry: string;
    logsText: string;
  }> = {},
) {
  return {
    status: overrides.status ?? 200,
    headers: overrides.headers ?? {},
    body: overrides.body ?? { status: 1, error: null },
    events,
    identityEdges: [],
    rejected: {},
    discarded: {},
    logsText: overrides.logsText ?? "",
    geoCountry: overrides.geoCountry,
  };
}

describe("Issue #123 — Mixpanel harness replay & oracle prep", () => {
  describe("1. Mixpanel wire manifest event-ID handling ($mp_event_id vs h1:)", () => {
    it("omits WireEvent.id for RN /track fixtures carrying only $mp_metadata.$mp_event_id so h1: rows pass Layer 1", async () => {
      const rnTrackFixtures = [
        "fixtures/mixpanel/rn-ios/4.1.0/recorded-ios/baseline-mixpanel-01.json",
        "fixtures/mixpanel/rn-android/4.1.0/recorded-android/baseline-mixpanel-01.json",
        "fixtures/mixpanel/rn-js/4.1.0/recorded-js/baseline-mixpanel-01.json",
      ];

      for (const rel of rnTrackFixtures) {
        const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8")) as unknown;
        const fixture = loadFixtureFile(rel, raw, mixpanelManifest);
        const sender = getMixpanelSender(fixture.sender.id);
        const rawReq = fixtureToRawRequest(fixture);
        const decoded = await mixpanelManifest.wire.decode(rawReq);
        const wireEvents = mixpanelManifest.wire.events(decoded, rawReq);

        expect(wireEvents.length, rel).toBeGreaterThan(0);
        for (const ev of wireEvents) {
          expect(
            ev.id,
            `${rel} must not use $mp_event_id as preservable WireEvent.id`,
          ).toBeUndefined();
          expect(
            ev.correlationId,
            `${rel} must still expose $mp_event_id as recorder correlationId`,
          ).toBeTruthy();
        }

        const makeRows = (country: string) =>
          wireEvents.map((ev, idx) =>
            makeMixpanelRow({
              project_id: "proj_mixpanel_rn",
              event_id: `h1:${String(idx).padStart(64, "a")}`,
              event_kind: ev.kind ?? "track",
              event_name: ev.name ?? "ev",
              platform: fixture.sender.id === "rn-ios" ? "ios" : "android",
              sdk_name: "react-native",
              country_code: country,
            }),
          );

        const passA = makePass(makeRows("KR"), {
          status: fixture.response.status,
          body: fixture.response.body,
          geoCountry: "KR",
        });
        const passB = makePass(makeRows("US"), {
          status: fixture.response.status,
          body: fixture.response.body,
          geoCountry: "US",
        });
        const strictPass = makePass(makeRows("KR"), {
          status: fixture.response.status,
          body: fixture.response.body,
          geoCountry: "KR",
        });

        const failures = checkLayer1Invariants({
          fixture,
          manifest: mixpanelManifest,
          sender,
          routeKind: "ingest",
          decoded,
          wireEvents,
          credentialValues: Object.values(mixpanelManifest.wire.fakeKeys),
          passA,
          passB,
          strictPass,
        });
        expect(failures, rel).toEqual([]);
      }
    });

    it("still requires preserving $insert_id on web/python /track and catches duplicate h1: IDs on RN batches", async () => {
      const pyRel = "fixtures/mixpanel/python/5.6.0/recorded/consumer-journey-01.json";
      const pyRaw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, pyRel), "utf8")) as unknown;
      const pyFixture = loadFixtureFile(pyRel, pyRaw, mixpanelManifest);
      const pySender = getMixpanelSender("python");
      const pyReq = fixtureToRawRequest(pyFixture);
      const pyDecoded = await mixpanelManifest.wire.decode(pyReq);
      const pyWireEvents = mixpanelManifest.wire.events(pyDecoded, pyReq);

      expect(pyWireEvents).toHaveLength(1);
      expect(pyWireEvents[0]?.id).toBeTruthy();

      // Negative: replacing a real $insert_id with an h1: hash must still fail Layer 1.
      const wrongIdRow = makeMixpanelRow({
        project_id: "proj_mixpanel_py",
        event_id: `h1:${"b".repeat(64)}`,
        platform: "server",
        sdk_name: "python",
        country_code: null,
      });
      const wrongIdPass = makePass([wrongIdRow], {
        status: pyFixture.response.status,
        body: pyFixture.response.body,
      });
      const pyFailures = checkLayer1Invariants({
        fixture: pyFixture,
        manifest: mixpanelManifest,
        sender: pySender,
        routeKind: "ingest",
        decoded: pyDecoded,
        wireEvents: pyWireEvents,
        credentialValues: Object.values(mixpanelManifest.wire.fakeKeys),
        passA: wrongIdPass,
        passB: wrongIdPass,
        strictPass: wrongIdPass,
      });
      expect(pyFailures.some((f) => f.groupKey === "event_ids:missing")).toBe(true);
      expect(pyFailures.some((f) => f.groupKey === "event_ids:unexpected")).toBe(true);

      // Negative: blank/whitespace $insert_id is treated as absent, never preserved.
      const blankReq: RawRequest = {
        method: "POST",
        path: "/track",
        query: "",
        headers: { "content-type": "application/json" },
        body: utf8ToBytes(
          JSON.stringify([
            {
              event: "click",
              properties: { $insert_id: "   ", token: "tok" },
              $mp_metadata: { $mp_event_id: "abcdef0123456789" },
            },
          ]),
        ),
      };
      const blankDecoded = await mixpanelManifest.wire.decode(blankReq);
      expect(mixpanelManifest.wire.events(blankDecoded, blankReq)[0]?.id).toBeUndefined();

      // Negative: RN multi-event batch emitting duplicate h1: IDs still fails with event_ids:duplicate.
      const rnRel = "fixtures/mixpanel/rn-ios/4.1.0/recorded-ios/baseline-mixpanel-01.json";
      const rnRaw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rnRel), "utf8")) as unknown;
      const rnFixture = loadFixtureFile(rnRel, rnRaw, mixpanelManifest);
      const rnSender = getMixpanelSender("rn-ios");
      const rnReq = fixtureToRawRequest(rnFixture);
      const rnDecoded = await mixpanelManifest.wire.decode(rnReq);
      const rnWireEvents = mixpanelManifest.wire.events(rnDecoded, rnReq);
      expect(rnWireEvents.length).toBe(2);

      const dupHash = `h1:${"c".repeat(64)}`;
      const dupPassA = makePass(
        [
          makeMixpanelRow({ event_id: dupHash, country_code: "KR" }),
          makeMixpanelRow({ event_id: dupHash, country_code: "KR" }),
        ],
        { status: rnFixture.response.status, body: rnFixture.response.body, geoCountry: "KR" },
      );
      const dupPassB = makePass(
        [
          makeMixpanelRow({ event_id: dupHash, country_code: "US" }),
          makeMixpanelRow({ event_id: dupHash, country_code: "US" }),
        ],
        { status: rnFixture.response.status, body: rnFixture.response.body, geoCountry: "US" },
      );
      const rnDupFailures = checkLayer1Invariants({
        fixture: rnFixture,
        manifest: mixpanelManifest,
        sender: rnSender,
        routeKind: "ingest",
        decoded: rnDecoded,
        wireEvents: rnWireEvents,
        credentialValues: Object.values(mixpanelManifest.wire.fakeKeys),
        passA: dupPassA,
        passB: dupPassB,
        strictPass: dupPassA,
      });
      expect(rnDupFailures.some((f) => f.groupKey === "event_ids:duplicate")).toBe(true);

      // Regression: Segment (messageId), PostHog (uuid), and RevenueCat (event.id) wire IDs stay intact.
      const segReq: RawRequest = {
        method: "POST",
        path: "/v1/b",
        query: "",
        headers: { "content-type": "application/json" },
        body: utf8ToBytes(
          JSON.stringify({
            writeKey: "k",
            batch: [{ type: "track", event: "e", messageId: "seg-1" }],
          }),
        ),
      };
      expect(
        segmentManifest.wire.events(await segmentManifest.wire.decode(segReq), segReq)[0]?.id,
      ).toBe("seg-1");

      const phReq: RawRequest = {
        method: "POST",
        path: "/batch/",
        query: "",
        headers: { "content-type": "application/json" },
        body: utf8ToBytes(
          JSON.stringify({ api_key: "k", batch: [{ event: "e", uuid: "ph-uuid-1" }] }),
        ),
      };
      expect(
        posthogManifest.wire.events(await posthogManifest.wire.decode(phReq), phReq)[0]?.id,
      ).toBe("ph-uuid-1");

      const rcReq: RawRequest = {
        method: "POST",
        path: "/webhooks/revenuecat",
        query: "",
        headers: { "content-type": "application/json" },
        body: utf8ToBytes(
          JSON.stringify({ api_version: "1.0", event: { id: "rc-id-1", type: "RENEWAL" } }),
        ),
      };
      expect(
        revenuecatManifest.wire.events(await revenuecatManifest.wire.decode(rcReq), rcReq)[0]?.id,
      ).toBe("rc-id-1");
    });

    it("separates canonical WireEvent.id from recorder correlationId and preserves RN recorder correlation across iOS, Android, and JS wire formats", async () => {
      const payload = [
        {
          event: "resent_probe",
          properties: { token: mixpanelManifest.wire.fakeKeys["rn-ios"], distinct_id: "u-1" },
          $mp_metadata: { $mp_event_id: "ev-origin-pin" },
        },
      ];
      const jsonText = JSON.stringify(payload);
      const wireCases: readonly {
        readonly label: string;
        readonly contentType: string;
        readonly body: Buffer;
      }[] = [
        {
          label: "ios-json",
          contentType: "application/json",
          body: Buffer.from(jsonText, "utf8"),
        },
        {
          label: "android-base64-form",
          contentType: "application/x-www-form-urlencoded",
          body: Buffer.from(
            `data=${encodeURIComponent(bytesToBase64(utf8ToBytes(jsonText)))}`,
            "utf8",
          ),
        },
        {
          label: "js-plain-form",
          contentType: "application/x-www-form-urlencoded",
          body: Buffer.from(`data=${encodeURIComponent(jsonText)}`, "utf8"),
        },
      ];

      for (const tc of wireCases) {
        const wireReq: RawRequest = {
          method: "POST",
          path: "/track/",
          query: "ip=1",
          headers: { "content-type": tc.contentType },
          body: new Uint8Array(tc.body),
        };
        const decoded = await mixpanelManifest.wire.decode(wireReq);
        const evs = mixpanelManifest.wire.events(decoded, wireReq);
        expect(evs, tc.label).toHaveLength(1);
        expect(evs[0]?.id, tc.label).toBeUndefined();
        expect(evs[0]?.correlationId, tc.label).toBe("ev-origin-pin");

        const inspected = await inspectRequestWithManifest(
          {
            method: "POST",
            path: "/track/",
            query: "ip=1",
            headers: { "content-type": tc.contentType },
            wire: tc.body,
          },
          mixpanelManifest,
          "ingest",
        );
        expect(inspected.info.eventIds, tc.label).toEqual(["ev-origin-pin"]);
      }

      // When both canonical $insert_id and $mp_event_id exist, canonical id wins for recorder eventIds.
      const bothBody = Buffer.from(
        JSON.stringify([
          {
            event: "both_ids",
            properties: { token: "tok", $insert_id: "canon-insert-1" },
            $mp_metadata: { $mp_event_id: "meta-fallback-1" },
          },
        ]),
        "utf8",
      );
      const bothInspected = await inspectRequestWithManifest(
        {
          method: "POST",
          path: "/track/",
          query: "",
          headers: { "content-type": "application/json" },
          wire: bothBody,
        },
        mixpanelManifest,
        "ingest",
      );
      expect(bothInspected.info.eventIds).toEqual(["canon-insert-1"]);

      // RN /engage and /groups also expose $mp_event_id via correlationId without setting canonical id.
      for (const route of ["/engage/", "/groups/"] as const) {
        const body = Buffer.from(
          JSON.stringify([
            {
              $token: "tok",
              $distinct_id: "u-1",
              $set: { plan: "pro" },
              $mp_metadata: { $mp_event_id: `meta-${route.slice(1, -1)}` },
            },
          ]),
          "utf8",
        );
        const req: RawRequest = {
          method: "POST",
          path: route,
          query: "",
          headers: { "content-type": "application/json" },
          body: new Uint8Array(body),
        };
        const evs = mixpanelManifest.wire.events(await mixpanelManifest.wire.decode(req), req);
        expect(evs[0]?.id, route).toBeUndefined();
        expect(evs[0]?.correlationId, route).toBe(`meta-${route.slice(1, -1)}`);
      }
    });
  });

  describe("2. /engage and /groups defaultExpect (NULL sdk_name, no Geo, received time_basis) & overrides", () => {
    it("resolves exact expectations across all 157 committed Mixpanel fixtures without altering /track or other protocols", async () => {
      const files = walkFixtureFiles(path.join(REPO_ROOT, "fixtures/mixpanel"));
      expect(files).toHaveLength(157);

      let trackCount = 0;
      let timedProfileGroupCount = 0;
      let untimedWebProfileGroupCount = 0;
      let untimedWebRecordCount = 0;

      for (const absPath of files) {
        const rel = path.relative(REPO_ROOT, absPath);
        const raw = JSON.parse(fs.readFileSync(absPath, "utf8")) as unknown;
        const fixture = loadFixtureFile(rel, raw, mixpanelManifest);
        const normPath = fixture.request.path.replace(/\/$/, "");

        if (normPath === "/track") {
          trackCount++;
          expect(fixture.expect.sdk_name_nullable, rel).toBeUndefined();
          expect(fixture.expect.geo, rel).toBeUndefined();
          expect(fixture.expect.time_basis, rel).toEqual(["client", "corrected"]);
        } else {
          expect(normPath === "/engage" || normPath === "/groups", rel).toBe(true);
          expect(fixture.expect.sdk_name_nullable, rel).toBe(true);
          expect(fixture.expect.geo, rel).toBe(false);
          if (fixture.sender.id === "web") {
            untimedWebProfileGroupCount++;
            expect(fixture.expect.time_basis, rel).toEqual(["received"]);
            const req = fixtureToRawRequest(fixture);
            const dec = await mixpanelManifest.wire.decode(req);
            untimedWebRecordCount += mixpanelManifest.wire.events(dec, req).length;
          } else {
            timedProfileGroupCount++;
            expect(fixture.expect.time_basis, rel).toEqual(["client", "corrected"]);
          }
        }
      }

      expect(trackCount).toBe(107);
      expect(timedProfileGroupCount).toBe(14);
      expect(untimedWebProfileGroupCount).toBe(36);
      expect(untimedWebRecordCount).toBe(42);

      // Existing protocols do not define defaultExpect and stay completely unaffected.
      expect(segmentManifest.wire.defaultExpect).toBeUndefined();
      expect(posthogManifest.wire.defaultExpect).toBeUndefined();
      expect(revenuecatManifest.wire.defaultExpect).toBeUndefined();
    });

    it("enforces NULL sdk_name, geo independence, and time_basis on /engage and /groups (positive and negative cases)", async () => {
      const webEngageRel = "fixtures/mixpanel/web/2.87.0/recorded/mixpanel-desktop-04.json";
      const webEngageRaw = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, webEngageRel), "utf8"),
      ) as Format2FixtureFile;
      const fixture = loadFixtureFile(webEngageRel, webEngageRaw, mixpanelManifest);
      const sender = getMixpanelSender("web");
      const rawReq = fixtureToRawRequest(fixture);
      const decoded = await mixpanelManifest.wire.decode(rawReq);
      const wireEvents = mixpanelManifest.wire.events(decoded, rawReq);
      const origin = fixture.request.headers.origin;
      const corsHeaders = origin
        ? {
            "access-control-allow-origin": origin,
            "access-control-allow-credentials": "true",
          }
        : {};

      const nextId = createControlledRandomIdGenerator(fixture.id);
      const stableId = nextId();
      const validRow = makeMixpanelRow({
        event_id: stableId,
        time_basis: "received",
        event_kind: "identify",
        event_name: "$identify",
        platform: "unknown",
        sdk_name: null,
        country_code: null,
      });

      const validPassA = makePass([validRow], {
        status: fixture.response.status,
        headers: corsHeaders,
        body: fixture.response.body,
        geoCountry: "KR",
      });
      const validPassB = makePass([validRow], {
        status: fixture.response.status,
        headers: corsHeaders,
        body: fixture.response.body,
        geoCountry: "US",
      });

      expect(
        checkLayer1Invariants({
          fixture,
          manifest: mixpanelManifest,
          sender,
          routeKind: "ingest",
          decoded,
          wireEvents,
          credentialValues: Object.values(mixpanelManifest.wire.fakeKeys),
          passA: validPassA,
          passB: validPassB,
          strictPass: validPassA,
        }),
      ).toEqual([]);

      // Negative 1: Geo leaking onto an /engage client row must fail geo:unexpected_dependence:client.
      const leakedGeoPassA = makePass([{ ...validRow, country_code: "KR" }], {
        status: fixture.response.status,
        headers: corsHeaders,
        body: fixture.response.body,
        geoCountry: "KR",
      });
      const leakedGeoPassB = makePass([{ ...validRow, country_code: "US" }], {
        status: fixture.response.status,
        headers: corsHeaders,
        body: fixture.response.body,
        geoCountry: "US",
      });
      const geoFailures = checkLayer1Invariants({
        fixture,
        manifest: mixpanelManifest,
        sender,
        routeKind: "ingest",
        decoded,
        wireEvents,
        credentialValues: Object.values(mixpanelManifest.wire.fakeKeys),
        passA: leakedGeoPassA,
        passB: leakedGeoPassB,
        strictPass: leakedGeoPassA,
      });
      expect(geoFailures.some((f) => f.groupKey === "geo:unexpected_dependence:client")).toBe(true);

      // Negative 2: Bogus non-null sdk_name on /engage still fails sdk_name check.
      const bogusSdkPass = makePass([{ ...validRow, sdk_name: "wrong-sdk" }], {
        status: fixture.response.status,
        headers: corsHeaders,
        body: fixture.response.body,
        geoCountry: "KR",
      });
      const sdkFailures = checkLayer1Invariants({
        fixture,
        manifest: mixpanelManifest,
        sender,
        routeKind: "ingest",
        decoded,
        wireEvents,
        credentialValues: Object.values(mixpanelManifest.wire.fakeKeys),
        passA: bogusSdkPass,
        passB: bogusSdkPass,
        strictPass: bogusSdkPass,
      });
      expect(sdkFailures.some((f) => f.groupKey === "sdk_name:wrong-sdk")).toBe(true);

      // Negative 3: Invalid time_basis on web /engage still fails time_basis check.
      const badTimePass = makePass([{ ...validRow, time_basis: "invalid" }], {
        status: fixture.response.status,
        headers: corsHeaders,
        body: fixture.response.body,
        geoCountry: "KR",
      });
      const timeFailures = checkLayer1Invariants({
        fixture,
        manifest: mixpanelManifest,
        sender,
        routeKind: "ingest",
        decoded,
        wireEvents,
        credentialValues: Object.values(mixpanelManifest.wire.fakeKeys),
        passA: badTimePass,
        passB: badTimePass,
        strictPass: badTimePass,
      });
      expect(timeFailures.some((f) => f.groupKey === "time_basis:invalid")).toBe(true);

      // Negative 4: NULL sdk_name on a /track fixture still fails sdk_name:null.
      const trackRel = "fixtures/mixpanel/python/5.6.0/recorded/consumer-journey-01.json";
      const trackRaw = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, trackRel), "utf8"),
      ) as unknown;
      const trackFixture = loadFixtureFile(trackRel, trackRaw, mixpanelManifest);
      const trackReq = fixtureToRawRequest(trackFixture);
      const trackDecoded = await mixpanelManifest.wire.decode(trackReq);
      const trackWireEvents = mixpanelManifest.wire.events(trackDecoded, trackReq);
      const nullSdkTrackPass = makePass(
        [
          makeMixpanelRow({
            project_id: "proj_mixpanel_py",
            event_id: trackWireEvents[0]?.id,
            platform: "server",
            sdk_name: null,
            country_code: null,
          }),
        ],
        { status: trackFixture.response.status, body: trackFixture.response.body },
      );
      const trackFailures = checkLayer1Invariants({
        fixture: trackFixture,
        manifest: mixpanelManifest,
        sender: getMixpanelSender("python"),
        routeKind: "ingest",
        decoded: trackDecoded,
        wireEvents: trackWireEvents,
        credentialValues: Object.values(mixpanelManifest.wire.fakeKeys),
        passA: nullSdkTrackPass,
        passB: nullSdkTrackPass,
        strictPass: nullSdkTrackPass,
      });
      expect(trackFailures.some((f) => f.groupKey === "sdk_name:null")).toBe(true);
    });

    it("supports explicit fixture expect overrides, transport-independent plain/gzip time inference, invalid $time classification, and ignores OPTIONS preflights", async () => {
      const baseFile: Format2FixtureFile = {
        format: 2,
        scenario: "override-test",
        seq: 1,
        origin: "constructed",
        upstream: "stub",
        sender: { id: "web", version: "2.87.0" },
        received_at: "2026-12-05T00:00:00.000Z",
        client_ip: "192.0.2.10",
        request: {
          method: "POST",
          path: "/engage/",
          query: "",
          headers: { "content-type": "application/json" },
          body_base64: bytesToBase64(
            utf8ToBytes(JSON.stringify([{ $token: "t", $distinct_id: "u", $set: { a: 1 } }])),
          ),
          body_text: JSON.stringify([{ $token: "t", $distinct_id: "u", $set: { a: 1 } }]),
        },
        response: { status: 200, body: 1 },
        expect: { sdk_name_nullable: false, geo: true, time_basis: ["client"] },
      };

      // Explicit fixture expect wins over WireSpec.defaultExpect.
      const overridden = loadFixtureFile(
        "fixtures/mixpanel/web/2.87.0/constructed/override-01.json",
        baseFile,
        mixpanelManifest,
      );
      expect(overridden.expect).toEqual({
        rejected: [],
        discarded: {},
        time_basis: ["client"],
        geo: true,
        sdk_name_nullable: false,
      });

      // Paired plain vs gzip transport-independence tests across web and native senders,
      // both JSON and base64-form bodies, timed/untimed/mixed/invalid/corrupt payloads.
      const loadProfileOrGroup = async (opts: {
        readonly senderId: "web" | "rn-android";
        readonly route: "/engage" | "/groups";
        readonly records: readonly Record<string, unknown>[];
        readonly formBase64?: boolean;
        readonly gzip?: boolean;
      }) => {
        const jsonText = JSON.stringify(opts.records);
        const wireText = opts.formBase64
          ? `data=${encodeURIComponent(bytesToBase64(utf8ToBytes(jsonText)))}`
          : jsonText;
        const plainBytes = utf8ToBytes(wireText);
        const wireBytes = opts.gzip ? await gzipBytes(plainBytes) : plainBytes;
        return loadFixtureFile(
          `fixtures/mixpanel/${opts.senderId}/test/constructed/pair-01.json`,
          {
            ...baseFile,
            expect: undefined,
            sender: {
              id: opts.senderId,
              version: opts.senderId === "web" ? "2.87.0" : "4.1.0",
            },
            request: {
              method: "POST",
              path: opts.route,
              query: "",
              headers: {
                "content-type": opts.formBase64
                  ? "application/x-www-form-urlencoded"
                  : "application/json",
                ...(opts.gzip ? { "content-encoding": "gzip" } : {}),
              },
              body_base64: bytesToBase64(wireBytes),
              body_text: opts.gzip ? null : wireText,
            },
          },
          mixpanelManifest,
        );
      };

      const timedWebPlain = await loadProfileOrGroup({
        senderId: "web",
        route: "/engage",
        records: [{ $token: "t", $distinct_id: "u", $time: 1796490473, $set: { a: 1 } }],
        gzip: false,
      });
      const timedWebGzip = await loadProfileOrGroup({
        senderId: "web",
        route: "/engage",
        records: [{ $token: "t", $distinct_id: "u", $time: 1796490473, $set: { a: 1 } }],
        gzip: true,
      });
      expect(timedWebPlain.expect.time_basis).toEqual(["client", "corrected"]);
      expect(timedWebGzip.expect).toEqual(timedWebPlain.expect);

      const untimedWebPlain = await loadProfileOrGroup({
        senderId: "web",
        route: "/groups",
        records: [{ $token: "t", $group_key: "company", $group_id: "acme", $set: { a: 1 } }],
        formBase64: true,
        gzip: false,
      });
      const untimedWebGzip = await loadProfileOrGroup({
        senderId: "web",
        route: "/groups",
        records: [{ $token: "t", $group_key: "company", $group_id: "acme", $set: { a: 1 } }],
        formBase64: true,
        gzip: true,
      });
      expect(untimedWebPlain.expect.time_basis).toEqual(["received"]);
      expect(untimedWebGzip.expect).toEqual(untimedWebPlain.expect);

      const timedAndroidPlain = await loadProfileOrGroup({
        senderId: "rn-android",
        route: "/engage",
        records: [{ $token: "t", $distinct_id: "u", $time: 1796490473000, $set: { a: 1 } }],
        formBase64: true,
        gzip: false,
      });
      const timedAndroidGzip = await loadProfileOrGroup({
        senderId: "rn-android",
        route: "/engage",
        records: [{ $token: "t", $distinct_id: "u", $time: 1796490473000, $set: { a: 1 } }],
        formBase64: true,
        gzip: true,
      });
      expect(timedAndroidPlain.expect.time_basis).toEqual(["client", "corrected"]);
      expect(timedAndroidGzip.expect).toEqual(timedAndroidPlain.expect);

      const untimedAndroidPlain = await loadProfileOrGroup({
        senderId: "rn-android",
        route: "/engage",
        records: [{ $token: "t", $distinct_id: "u", $set: { a: 1 } }],
        formBase64: true,
        gzip: false,
      });
      const untimedAndroidGzip = await loadProfileOrGroup({
        senderId: "rn-android",
        route: "/engage",
        records: [{ $token: "t", $distinct_id: "u", $set: { a: 1 } }],
        formBase64: true,
        gzip: true,
      });
      expect(untimedAndroidPlain.expect.time_basis).toEqual(["received"]);
      expect(untimedAndroidGzip.expect).toEqual(untimedAndroidPlain.expect);

      // Mixed batch of timed + untimed records gives identical expectations plain and gzipped.
      const mixedRecords = [
        { $token: "t", $distinct_id: "u", $time: 1796490473, $set: { a: 1 } },
        { $token: "t", $distinct_id: "u", $set: { b: 2 } },
      ];
      const mixedPlain = await loadProfileOrGroup({
        senderId: "web",
        route: "/engage",
        records: mixedRecords,
        gzip: false,
      });
      const mixedGzip = await loadProfileOrGroup({
        senderId: "web",
        route: "/engage",
        records: mixedRecords,
        gzip: true,
      });
      expect(mixedPlain.expect.time_basis).toEqual(["client", "corrected", "received"]);
      expect(mixedGzip.expect).toEqual(mixedPlain.expect);

      // Corrupt gzip body never guesses from sender name (both web and native stay strict default).
      const corruptGz = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
      for (const senderId of ["web", "rn-android"] as const) {
        const corruptLoaded = loadFixtureFile(
          `fixtures/mixpanel/${senderId}/test/constructed/corrupt-gz-01.json`,
          {
            ...baseFile,
            expect: undefined,
            sender: { id: senderId, version: "1.0.0" },
            request: {
              ...baseFile.request,
              headers: { "content-type": "application/json", "content-encoding": "gzip" },
              body_base64: bytesToBase64(corruptGz),
              body_text: null,
            },
          },
          mixpanelManifest,
        );
        expect(corruptLoaded.expect, senderId).toEqual({
          rejected: [],
          discarded: {},
          time_basis: ["client", "corrected"],
          geo: false,
          sdk_name_nullable: true,
        });
      }

      // Invalid $time values (spec §6.3) are classified as "invalid" (never usable or absent)
      // and never silently widen default time_basis to "received" or "invalid".
      expect(classifyMixpanelTime(undefined)).toBe("absent");
      expect(classifyMixpanelTime(null)).toBe("absent");
      expect(classifyMixpanelTime("")).toBe("absent");
      expect(classifyMixpanelTime(946684800)).toBe("ok"); // 2000-01-01T00:00:00Z (sec)
      expect(classifyMixpanelTime(1796490473.337987)).toBe("ok");
      expect(classifyMixpanelTime(7258118399.999999)).toBe("ok"); // < 2200-01-01 (sec)
      expect(classifyMixpanelTime(946684800000)).toBe("ok"); // 2000-01-01T00:00:00Z (ms)
      expect(classifyMixpanelTime(1796565418851)).toBe("ok");
      expect(classifyMixpanelTime(7258118399999)).toBe("ok"); // < 2200-01-01 (ms)
      expect(classifyMixpanelTime("2026-12-05T17:07:53Z")).toBe("ok");
      expect(classifyMixpanelTime("2026-12-05T17:07:53.123456+09:00")).toBe("ok");

      for (const badTime of [
        0,
        -1,
        946684799, // 1999-12-31T23:59:59Z (sec)
        7258118400, // 2200-01-01T00:00:00Z (sec, exclusive upper bound)
        1e10, // gap between seconds and ms ranges
        946684799999, // 1999-12-31T23:59:59.999Z (ms)
        7258118400000, // 2200-01-01T00:00:00.000Z (ms, exclusive upper bound)
        Number.NaN,
        Number.POSITIVE_INFINITY,
        "not-a-date",
        "   ",
        "1999-12-31T23:59:59Z",
        "2026-02-30T00:00:00Z",
        true,
        false,
        {},
        [],
      ]) {
        expect(classifyMixpanelTime(badTime), JSON.stringify(badTime)).toBe("invalid");
      }

      for (const badTime of [0, "not-a-date", true, {}] as const) {
        for (const gzip of [false, true]) {
          const singleBad = await loadProfileOrGroup({
            senderId: "web",
            route: "/engage",
            records: [{ $token: "t", $distinct_id: "u", $time: badTime, $set: { a: 1 } }],
            gzip,
          });
          expect(singleBad.expect.time_basis, `${String(badTime)} gzip=${String(gzip)}`).toEqual([
            "client",
            "corrected",
          ]);

          const mixedBadAndAbsent = await loadProfileOrGroup({
            senderId: "web",
            route: "/engage",
            records: [
              { $token: "t", $distinct_id: "u", $time: badTime, $set: { a: 1 } },
              { $token: "t", $distinct_id: "u", $set: { b: 2 } },
            ],
            gzip,
          });
          expect(
            mixedBadAndAbsent.expect.time_basis,
            `mixed ${String(badTime)} gzip=${String(gzip)}`,
          ).toEqual(["client", "corrected"]);
        }
      }

      // Cross-check pure-TS gunzipBytesSync against Web Crypto gzipBytes/gunzipBytes across
      // empty, tiny, dynamic-Huffman JSON, multi-byte UTF-8, concatenated members, and errors.
      const samples = [
        "",
        "a",
        JSON.stringify({
          msg: "한글 테스트 🎉",
          items: Array.from({ length: 80 }, (_, i) => `item-${i % 7}`),
        }),
        `data=${encodeURIComponent(bytesToBase64(utf8ToBytes(JSON.stringify(mixedRecords))))}`,
      ];
      for (const s of samples) {
        const rawBytes = utf8ToBytes(s);
        const compressed = await gzipBytes(rawBytes);
        expect(bytesToUtf8(gunzipBytesSync(compressed))).toBe(
          bytesToUtf8(await gunzipBytes(compressed)),
        );
        expect(bytesToUtf8(gunzipBytesSync(compressed))).toBe(s);
      }
      const part1 = await gzipBytes(utf8ToBytes("hello "));
      const part2 = await gzipBytes(utf8ToBytes("world"));
      const concat = new Uint8Array(part1.length + part2.length);
      concat.set(part1, 0);
      concat.set(part2, part1.length);
      expect(bytesToUtf8(gunzipBytesSync(concat))).toBe("hello world");
      expect(() => gunzipBytesSync(corruptGz)).toThrow();
      const largeCompressed = await gzipBytes(utf8ToBytes("x".repeat(2048)));
      expect(() => gunzipBytesSync(largeCompressed, 512)).toThrow(/max output size/);

      // OPTIONS preflight on /engage/ does not get defaultExpect overrides.
      const optionsLoaded = loadFixtureFile(
        "fixtures/mixpanel/web/2.87.0/constructed/preflight-01.json",
        {
          ...baseFile,
          expect: undefined,
          request: {
            method: "OPTIONS",
            path: "/engage/",
            query: "",
            headers: { origin: "http://localhost:3000" },
            body_base64: "",
            body_text: null,
          },
          response: { status: 204, body: null },
        },
        mixpanelManifest,
      );
      expect(optionsLoaded.expect).toEqual({
        rejected: [],
        discarded: {},
        time_basis: ["client", "corrected"],
      });
    });
  });

  describe("3. Controlled deterministic r1: ID generator for replay stability", () => {
    it("generates RFC 4122 v4 UUIDs matching Web Crypto SHA-256 and produces 42 unique stable r1: IDs across all 36 web profile/group fixtures", async () => {
      const seed = "fixtures/mixpanel/web/2.87.0/recorded/mixpanel-batching-desktop-05";
      const genA = createDeterministicUuidGenerator(seed);
      const genB = createDeterministicUuidGenerator(seed);
      const idA0 = genA();
      const idA1 = genA();
      const idB0 = genB();
      const idB1 = genB();

      expect(idA0).toMatch(UUID_V4_RE);
      expect(idA1).toMatch(UUID_V4_RE);
      expect(idA0).toBe(idB0);
      expect(idA1).toBe(idB1);
      expect(idA0).not.toBe(idA1);

      // Cross-check our pure-TS SHA-256 against Web Crypto crypto.subtle.digest across
      // single-block, boundary (55/56/64 bytes), multi-block, and multi-byte UTF-8 seeds.
      for (const boundarySeed of [
        seed,
        "a".repeat(53),
        "a".repeat(54),
        "a".repeat(55),
        "a".repeat(64),
        "한글-seed-🎉-".repeat(8),
      ]) {
        const derived = createDeterministicUuidGenerator(boundarySeed)();
        const expectedDigest = new Uint8Array(
          await crypto.subtle.digest("SHA-256", utf8ToBytes(`${boundarySeed}\u00000`)),
        );
        const expectedBytes = expectedDigest.slice(0, 16);
        expectedBytes[6] = ((expectedBytes[6] as number) & 0x0f) | 0x40;
        expectedBytes[8] = ((expectedBytes[8] as number) & 0x3f) | 0x80;
        const expectedHex = [...expectedBytes].map((b) => b.toString(16).padStart(2, "0")).join("");
        const expectedUuid = `${expectedHex.slice(0, 8)}-${expectedHex.slice(8, 12)}-${expectedHex.slice(12, 16)}-${expectedHex.slice(16, 20)}-${expectedHex.slice(20, 32)}`;
        expect(derived, boundarySeed).toBe(expectedUuid);
      }

      // Simulate two full replay passes across all 36 untimed web profile/group fixtures (42 records).
      const webFiles = walkFixtureFiles(path.join(REPO_ROOT, "fixtures/mixpanel/web"));
      const pass1AllIds: string[] = [];
      const pass2AllIds: string[] = [];

      for (const absPath of webFiles) {
        const rel = path.relative(REPO_ROOT, absPath);
        const raw = JSON.parse(fs.readFileSync(absPath, "utf8")) as unknown;
        const fixture = loadFixtureFile(rel, raw, mixpanelManifest);
        const normPath = fixture.request.path.replace(/\/$/, "");
        if (normPath !== "/engage" && normPath !== "/groups") continue;

        const req = fixtureToRawRequest(fixture);
        const dec = await mixpanelManifest.wire.decode(req);
        const count = mixpanelManifest.wire.events(dec, req).length;

        const r1Pass1 = createControlledRandomIdGenerator(fixture.id);
        const r1Pass2 = createControlledRandomIdGenerator(fixture.id);
        for (let i = 0; i < count; i++) {
          const a = r1Pass1();
          const b = r1Pass2();
          expect(a).toMatch(R1_UUID_V4_RE);
          expect(a.startsWith(CONTROLLED_RANDOM_ID_PREFIX)).toBe(true);
          expect(a).toBe(b);
          pass1AllIds.push(a);
          pass2AllIds.push(b);
        }
      }

      expect(pass1AllIds).toHaveLength(42);
      expect(new Set(pass1AllIds).size).toBe(42);
      expect(pass1AllIds).toEqual(pass2AllIds);
    });

    it("demonstrates uncontrolled random r1: IDs fail geo & strict-privacy Layer 1 checks while controlled IDs pass", async () => {
      const rel = "fixtures/mixpanel/web/2.87.0/recorded/mixpanel-batching-desktop-05.json";
      const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8")) as unknown;
      const fixture = loadFixtureFile(rel, raw, mixpanelManifest);
      const sender = getMixpanelSender("web");
      const rawReq = fixtureToRawRequest(fixture);
      const decoded = await mixpanelManifest.wire.decode(rawReq);
      const wireEvents = mixpanelManifest.wire.events(decoded, rawReq);
      expect(wireEvents).toHaveLength(2);

      const origin = fixture.request.headers.origin;
      const corsHeaders = origin
        ? {
            "access-control-allow-origin": origin,
            "access-control-allow-credentials": "true",
          }
        : {};

      const buildRowsWith = (nextId: () => string) =>
        wireEvents.map(() =>
          makeMixpanelRow({
            event_id: nextId(),
            time_basis: "received",
            event_kind: "identify",
            event_name: "$identify",
            platform: "unknown",
            sdk_name: null,
            country_code: null,
          }),
        );

      // Controlled: same seed per pass -> PASS across passA, passB, strictPass.
      const controlledFailures = checkLayer1Invariants({
        fixture,
        manifest: mixpanelManifest,
        sender,
        routeKind: "ingest",
        decoded,
        wireEvents,
        credentialValues: Object.values(mixpanelManifest.wire.fakeKeys),
        passA: makePass(buildRowsWith(createControlledRandomIdGenerator(fixture.id)), {
          status: fixture.response.status,
          headers: corsHeaders,
          body: fixture.response.body,
          geoCountry: "KR",
        }),
        passB: makePass(buildRowsWith(createControlledRandomIdGenerator(fixture.id)), {
          status: fixture.response.status,
          headers: corsHeaders,
          body: fixture.response.body,
          geoCountry: "US",
        }),
        strictPass: makePass(buildRowsWith(createControlledRandomIdGenerator(fixture.id)), {
          status: fixture.response.status,
          headers: corsHeaders,
          body: fixture.response.body,
          geoCountry: "KR",
        }),
      });
      expect(controlledFailures).toEqual([]);

      // Uncontrolled: fresh random UUID per pass -> FAIL on both geo independence and strict privacy event_ids.
      const randomNext = () => `r1:${crypto.randomUUID()}`;
      const uncontrolledFailures = checkLayer1Invariants({
        fixture,
        manifest: mixpanelManifest,
        sender,
        routeKind: "ingest",
        decoded,
        wireEvents,
        credentialValues: Object.values(mixpanelManifest.wire.fakeKeys),
        passA: makePass(buildRowsWith(randomNext), {
          status: fixture.response.status,
          headers: corsHeaders,
          body: fixture.response.body,
          geoCountry: "KR",
        }),
        passB: makePass(buildRowsWith(randomNext), {
          status: fixture.response.status,
          headers: corsHeaders,
          body: fixture.response.body,
          geoCountry: "US",
        }),
        strictPass: makePass(buildRowsWith(randomNext), {
          status: fixture.response.status,
          headers: corsHeaders,
          body: fixture.response.body,
          geoCountry: "KR",
        }),
      });
      expect(
        uncontrolledFailures.some((f) => f.groupKey === "geo:unexpected_dependence:client"),
      ).toBe(true);
      expect(uncontrolledFailures.some((f) => f.groupKey === "privacy:event_ids_changed")).toBe(
        true,
      );
    });

    it("installs and restores deterministic crypto.randomUUID safely across own, prototype, frozen, nested LIFO, thrown-error, and out-of-order overlapping calls", () => {
      expect(() => createDeterministicUuidGenerator("")).toThrow(/non-empty seed/);
      expect(() => createControlledRandomIdGenerator("")).toThrow(/non-empty seed/);
      expect(() => installDeterministicRandomUuid("")).toThrow(/non-empty seed/);

      // 1. Default globalThis.crypto (prototype-inherited randomUUID in Node)
      const expectedFirst = createDeterministicUuidGenerator("seed-global")();
      const restoreGlobal = installDeterministicRandomUuid("seed-global");
      try {
        expect(globalThis.crypto.randomUUID()).toBe(expectedFirst);
      } finally {
        restoreGlobal();
        restoreGlobal(); // idempotent second call
      }
      expect(Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID")).toBeUndefined();
      expect(globalThis.crypto.randomUUID()).toMatch(UUID_V4_RE);

      // 2. Own-property target
      const ownTarget: RandomUuidTarget = {
        randomUUID: () => "11111111-1111-4111-8111-111111111111",
      };
      const restoreOwn = installDeterministicRandomUuid("seed-own", ownTarget);
      expect(ownTarget.randomUUID()).toBe(createDeterministicUuidGenerator("seed-own")());
      restoreOwn();
      expect(ownTarget.randomUUID()).toBe("11111111-1111-4111-8111-111111111111");

      // 3. Frozen (non-extensible) instance with configurable prototype
      class FakeCrypto implements RandomUuidTarget {
        randomUUID(): UuidV4 {
          return "22222222-2222-4222-8222-222222222222";
        }
      }
      const frozenInstance = Object.freeze(new FakeCrypto());
      const restoreFrozen = installDeterministicRandomUuid("seed-frozen", frozenInstance);
      expect(frozenInstance.randomUUID()).toBe(createDeterministicUuidGenerator("seed-frozen")());
      restoreFrozen();
      expect(frozenInstance.randomUUID()).toBe("22222222-2222-4222-8222-222222222222");

      // 4. Overlapping out-of-order cleanup (A installed, B installed, A restored before B)
      // never overwrites B while active and restores the true original when B finishes.
      const originalFn = (): UuidV4 => "44444444-4444-4444-8444-444444444444";
      const overlapTarget: RandomUuidTarget = { randomUUID: originalFn };
      const restoreOverlapA = installDeterministicRandomUuid("overlap-A", overlapTarget);
      const patchedA = overlapTarget.randomUUID;
      const restoreOverlapB = installDeterministicRandomUuid("overlap-B", overlapTarget);
      const patchedB = overlapTarget.randomUUID;
      expect(patchedB).not.toBe(patchedA);
      expect(overlapTarget.randomUUID).toBe(patchedB);

      restoreOverlapA();
      expect(overlapTarget.randomUUID).toBe(patchedB);
      expect(overlapTarget.randomUUID()).toBe(createDeterministicUuidGenerator("overlap-B")());

      restoreOverlapB();
      expect(overlapTarget.randomUUID).toBe(originalFn);
      restoreOverlapA();
      restoreOverlapB();
      expect(overlapTarget.randomUUID).toBe(originalFn);

      // 5. Overlapping out-of-order cleanup on globalThis.crypto (prototype-inherited randomUUID)
      const restoreGlobalA = installDeterministicRandomUuid("global-overlap-A");
      const restoreGlobalB = installDeterministicRandomUuid("global-overlap-B");
      const globalB = globalThis.crypto.randomUUID;
      restoreGlobalA();
      expect(globalThis.crypto.randomUUID).toBe(globalB);
      restoreGlobalB();
      expect(Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID")).toBeUndefined();
      expect(globalThis.crypto.randomUUID()).toMatch(UUID_V4_RE);

      // 6. Overlapping out-of-order cleanup on sibling frozen instances sharing a prototype
      const frozenSibling1 = Object.freeze(new FakeCrypto());
      const frozenSibling2 = Object.freeze(new FakeCrypto());
      const restoreSibA = installDeterministicRandomUuid("sib-A", frozenSibling1);
      const restoreSibB = installDeterministicRandomUuid("sib-B", frozenSibling2);
      restoreSibA();
      expect(frozenSibling1.randomUUID()).toBe(createDeterministicUuidGenerator("sib-B")());
      restoreSibB();
      expect(frozenSibling1.randomUUID()).toBe("22222222-2222-4222-8222-222222222222");
      expect(frozenSibling2.randomUUID()).toBe("22222222-2222-4222-8222-222222222222");

      // 7. LIFO nesting + 3-deep mixed order + thrown-error cleanup via finally
      const lifoTarget: RandomUuidTarget = { randomUUID: originalFn };
      const refA = createDeterministicUuidGenerator("lifo-A");
      const refB = createDeterministicUuidGenerator("lifo-B");
      const refC = createDeterministicUuidGenerator("lifo-C");
      const restoreLifoA = installDeterministicRandomUuid("lifo-A", lifoTarget);
      expect(lifoTarget.randomUUID()).toBe(refA());
      expect(() => {
        const restoreLifoB = installDeterministicRandomUuid("lifo-B", lifoTarget);
        const restoreLifoC = installDeterministicRandomUuid("lifo-C", lifoTarget);
        try {
          expect(lifoTarget.randomUUID()).toBe(refC());
          restoreLifoB(); // remove middle entry while C is still top
          expect(lifoTarget.randomUUID()).toBe(refC());
          throw new Error("boom inside nested pass");
        } finally {
          restoreLifoC();
          restoreLifoB(); // idempotent
        }
      }).toThrow(/boom inside nested pass/);
      // After B and C unwind, A resumes cleanly at its next counter value, then restores original.
      expect(lifoTarget.randomUUID()).toBe(refA());
      expect(refB()).toMatch(UUID_V4_RE);
      restoreLifoA();
      expect(lifoTarget.randomUUID).toBe(originalFn);

      // 8. Negative: non-configurable own property throws clearly
      const locked = {} as RandomUuidTarget;
      Object.defineProperty(locked, "randomUUID", {
        value: () => "33333333-3333-4333-8333-333333333333",
        configurable: false,
        writable: false,
      });
      expect(() => installDeterministicRandomUuid("seed-locked", locked)).toThrow(
        /non-configurable/,
      );
    });
  });

  describe("4. Layer 2 call checker step markers inside stored operations (properties.$set_once.hapsu_step)", () => {
    const pySender = getMixpanelSender("python");

    it("finds markers inside properties.$set_once and other $-prefixed operations while preserving top-level matching", () => {
      const res = checkLayer2CallFacts({
        scenarioId: "fixtures/mixpanel/python/5.6.0/recorded/consumer-journey",
        protocol: "mixpanel",
        sender: pySender,
        calls: [
          { marker: "mp-py#5", kind: "set_profile", user: "mp-py-user-1" },
          { marker: "mp-py#6", kind: "set_profile", user: "mp-py-user-1" },
          { marker: "mp-py#add", kind: "set_profile", user: "mp-py-user-1" },
        ],
        events: [
          {
            event_id: "h1:1",
            event_kind: "identify",
            event_name: "$identify",
            distinct_id: "mp-py-user-1",
            traits: { plan: "pro", hapsu_step: "mp-py#5" },
            properties: {},
          },
          {
            event_id: "h1:2",
            event_kind: "identify",
            event_name: "$identify",
            distinct_id: "mp-py-user-1",
            traits: null,
            properties: {
              $set_once: { first_seen: "2026-12-05", hapsu_step: "mp-py#6" },
            },
          },
          {
            event_id: "h1:3",
            event_kind: "identify",
            event_name: "$identify",
            distinct_id: "mp-py-user-1",
            traits: null,
            properties: {
              $add: { logins: 1, hapsu_step: "mp-py#add" },
            },
          },
        ],
        identityEdges: [],
      });

      expect(res.failures).toEqual([]);
      expect(res.matchedCalls).toBe(3);
      expect(res.unclaimedRows).toBe(0);
    });

    it("ignores non-operation nested objects, deeply nested markers, and array ops, and still catches duplicates, discards, and user mismatches", () => {
      const res = checkLayer2CallFacts({
        scenarioId: "negative-op-markers",
        protocol: "mixpanel",
        sender: pySender,
        calls: [
          { marker: "user-nested#1", kind: "set_profile", user: "u1" },
          { marker: "deep-nested#2", kind: "set_profile", user: "u1" },
          { marker: "array-op#3", kind: "set_profile", user: "u1" },
          { marker: "dup#4", kind: "set_profile", user: "u1" },
          { marker: "discarded#5", kind: "set_profile", discarded: true },
          { marker: "wrong-user#6", kind: "set_profile", user: "expected-user" },
        ],
        events: [
          {
            event_id: "e1",
            event_kind: "identify",
            distinct_id: "u1",
            properties: { custom_nested: { hapsu_step: "user-nested#1" } },
          },
          {
            event_id: "e2",
            event_kind: "identify",
            distinct_id: "u1",
            properties: { $set_once: { deeper: { hapsu_step: "deep-nested#2" } } },
          },
          {
            event_id: "e3",
            event_kind: "identify",
            distinct_id: "u1",
            properties: { $unset: ["array-op#3"] },
          },
          {
            event_id: "e4a",
            event_kind: "identify",
            distinct_id: "u1",
            properties: { $set_once: { hapsu_step: "dup#4" } },
          },
          {
            event_id: "e4b",
            event_kind: "identify",
            distinct_id: "u1",
            traits: { hapsu_step: "dup#4" },
          },
          {
            event_id: "e5",
            event_kind: "identify",
            distinct_id: "u1",
            properties: { $set_once: { hapsu_step: "discarded#5" } },
          },
          {
            event_id: "e6",
            event_kind: "identify",
            distinct_id: "actual-other-user",
            properties: { $set_once: { hapsu_step: "wrong-user#6" } },
          },
        ],
        identityEdges: [],
      });

      const byDetail = (substr: string) => res.failures.find((f) => f.detail.includes(substr));
      expect(byDetail("user-nested#1")?.groupKey).toBe("call_fact:missing_marker");
      expect(byDetail("deep-nested#2")?.groupKey).toBe("call_fact:missing_marker");
      expect(byDetail("array-op#3")?.groupKey).toBe("call_fact:missing_marker");
      expect(byDetail("dup#4")?.groupKey).toBe("call_fact:duplicate_marker");
      expect(byDetail("discarded#5")?.groupKey).toBe("call_fact:unexpected_discarded_row");
      expect(byDetail("wrong-user#6")?.groupKey).toBe("call_fact:user_mismatch");
    });
  });

  describe("5. Mixpanel oracle toLocalHapsuRequest", () => {
    it("rewrites placeholder token to local fake key while preserving deliberate unknown tokens, malformed JSON, and null bodies", () => {
      const oracle = createMixpanelOracle();
      const localKey = mixpanelManifest.wire.fakeKeys.python;
      expect(localKey).toBeTruthy();
      expect(oracle.toLocalHapsuRequest).toBeTypeOf("function");
      if (!oracle.toLocalHapsuRequest || !localKey) {
        throw new Error("Expected Mixpanel oracle toLocalHapsuRequest and python fake key");
      }

      const probes = oracle.probes({
        runId: "mp-local-test",
        now: new Date("2026-12-06T00:00:00.000Z"),
      });

      for (const probe of probes) {
        const localReq = oracle.toLocalHapsuRequest(probe);
        const bodyText = bytesToUtf8(localReq.body ?? new Uint8Array(0));

        expect(bodyText, probe.id).not.toContain("__HAPSU_MIXPANEL_PLACEHOLDER_TOKEN__");

        if (probe.id === "unknown-token-verbose" || probe.id === "unknown-token-quiet") {
          expect(bodyText, probe.id).toContain("00000000000000000000000000000000");
          expect(bodyText, probe.id).not.toContain(localKey);
        } else if (probe.id === "malformed-json-verbose") {
          expect(bodyText).toBe("{not-valid-json");
        } else {
          expect(bodyText, probe.id).toContain(localKey);
          const parsed = JSON.parse(bodyText) as { properties?: { token?: string } }[];
          expect(parsed.length, probe.id).toBeGreaterThan(0);
          for (const rec of parsed) {
            expect(rec.properties?.token, probe.id).toBe(localKey);
          }
        }
      }

      // Edge case: probe with null body returns unchanged without throwing.
      const emptyProbe: Probe = {
        id: "empty-body",
        description: "no body",
        request: { method: "POST", path: "/track", query: "", headers: {}, body: null },
      };
      expect(oracle.toLocalHapsuRequest(emptyProbe)).toBe(emptyProbe.request);
    });

    it("passes rewritten local requests into runCheckA diff-mode local runner without hitting unknown-token on valid probes", async () => {
      const baseOracle = createMixpanelOracle({ pollDelaysMs: [0] });
      const localKey = mixpanelManifest.wire.fakeKeys.python;
      if (!localKey) throw new Error("Missing Mixpanel python fake key");

      const seenLocalTokens = new Map<string, string>();
      const report = await runCheckA({
        service: "mixpanel",
        mode: "diff",
        runId: "mp-diff-check",
        now: new Date("2026-12-06T00:00:00.000Z"),
        oracle: {
          ...baseOracle,
          async preflight() {
            return { ok: true, verdict: "PASS", detail: "ok" };
          },
          async send(reqs) {
            return reqs.map(() => ({ status: 200, body: { status: 1, error: null } }));
          },
          async *export() {
            yield {
              raw: {
                event: "h5_baseline_sec",
                properties: {
                  hapsu_probe_id: "baseline-seconds",
                  $insert_id: "mp-diff-check-baseline-seconds",
                  distinct_id: "h5-user-mp-diff-check",
                  time: Math.floor(Date.parse("2026-12-06T00:00:00.000Z") / 1000) - 10,
                },
              },
            };
          },
        },
        runLocalHapsu: async (probe, req) => {
          const text = bytesToUtf8(req.body ?? new Uint8Array(0));
          seenLocalTokens.set(probe.id, text);
          return {
            probeId: probe.id,
            status: 200,
            body: { status: 1, error: null },
            events:
              probe.id === "baseline-seconds"
                ? [
                    {
                      event_id: "mp-diff-check-baseline-seconds",
                      event_name: "h5_baseline_sec",
                      occurred_at: "2026-12-05T23:59:50.000Z",
                    },
                  ]
                : [],
            identityEdges: [],
            rejected: {},
            discarded: {},
          };
        },
      });

      expect(report.verdict).toBe("PASS");
      expect(seenLocalTokens.get("baseline-seconds")).toContain(localKey);
      expect(seenLocalTokens.get("duplicate-insert-id")).toContain(localKey);
      expect(seenLocalTokens.get("unknown-token-verbose")).toContain(
        "00000000000000000000000000000000",
      );
      expect(seenLocalTokens.get("unknown-token-quiet")).toContain(
        "00000000000000000000000000000000",
      );
    });
  });

  describe("6. gunzipBytesSync RFC 1951/1952 validation (dynamic Huffman & FHCRC)", () => {
    const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15] as const;

    class BitWriter {
      private readonly out: number[] = [];
      private buf = 0;
      private cnt = 0;

      write(val: number, bits: number): void {
        this.buf |= val << this.cnt;
        this.cnt += bits;
        while (this.cnt >= 8) {
          this.out.push(this.buf & 0xff);
          this.buf >>>= 8;
          this.cnt -= 8;
        }
      }

      writeCode(code: number, bits: number): void {
        // Canonical Huffman codes are transmitted MSB-first in DEFLATE.
        for (let i = bits - 1; i >= 0; i--) {
          this.write((code >>> i) & 1, 1);
        }
      }

      finish(): Uint8Array {
        if (this.cnt > 0) this.out.push(this.buf & 0xff);
        return Uint8Array.from(this.out);
      }
    }

    function canonicalCodes(
      lengths: readonly number[],
    ): Map<number, { code: number; bits: number }> {
      const maxBits = Math.max(0, ...lengths);
      const counts = new Array<number>(maxBits + 1).fill(0);
      for (const l of lengths) if (l > 0) counts[l] = (counts[l] as number) + 1;
      const nextCode = new Array<number>(maxBits + 1).fill(0);
      let code = 0;
      for (let bits = 1; bits <= maxBits; bits++) {
        code = (code + (counts[bits - 1] as number)) << 1;
        nextCode[bits] = code;
      }
      const map = new Map<number, { code: number; bits: number }>();
      for (let sym = 0; sym < lengths.length; sym++) {
        const l = lengths[sym] as number;
        if (l > 0) {
          const c = nextCode[l] as number;
          map.set(sym, { code: c, bits: l });
          nextCode[l] = c + 1;
        }
      }
      return map;
    }

    function wrapGzipMember(
      deflate: Uint8Array,
      payload: Uint8Array,
      opts: { fhcrc?: boolean; corruptFhcrc?: boolean; extra?: Uint8Array; fname?: string } = {},
    ): Uint8Array {
      let flg = 0;
      if (opts.fhcrc) flg |= 0x02;
      if (opts.extra) flg |= 0x04;
      if (opts.fname) flg |= 0x08;
      const headerParts: number[] = [0x1f, 0x8b, 0x08, flg, 0, 0, 0, 0, 0, 0xff];
      if (opts.extra) {
        headerParts.push(opts.extra.length & 0xff, (opts.extra.length >>> 8) & 0xff, ...opts.extra);
      }
      if (opts.fname) {
        headerParts.push(...utf8ToBytes(opts.fname), 0);
      }
      if (opts.fhcrc) {
        let hcrc = zlib.crc32(Uint8Array.from(headerParts)) & 0xffff;
        if (opts.corruptFhcrc) hcrc ^= 0x0001;
        headerParts.push(hcrc & 0xff, (hcrc >>> 8) & 0xff);
      }
      const crcVal = zlib.crc32(payload) >>> 0;
      const sizeVal = payload.length >>> 0;
      const trailer = new Uint8Array(8);
      const dv = new DataView(trailer.buffer);
      dv.setUint32(0, crcVal, true);
      dv.setUint32(4, sizeVal, true);
      return Uint8Array.from([...headerParts, ...deflate, ...trailer]);
    }

    /** Builds a dynamic DEFLATE block using raw literal/dist length arrays and encodes `payload` literals + EOB. */
    function buildDynamicGzip(
      litLengths: readonly number[],
      distLengths: readonly number[],
      payload: Uint8Array,
      overrides?: { hlit?: number; hdist?: number; clLengths?: readonly number[] },
    ): Uint8Array {
      const hlit = overrides?.hlit ?? litLengths.length;
      const hdist = overrides?.hdist ?? distLengths.length;
      // Complete 16-symbol code-length tree assigning 4 bits to lengths 0..15.
      const defaultCl = new Array<number>(19).fill(0);
      for (let i = 0; i < 16; i++) defaultCl[i] = 4;
      const clLengths = overrides?.clLengths ?? defaultCl;
      const clCodes = canonicalCodes(clLengths);

      const w = new BitWriter();
      w.write(1, 1); // bfinal
      w.write(2, 2); // btype = 2 (dynamic)
      w.write(hlit - 257, 5);
      w.write(hdist - 1, 5);
      w.write(19 - 4, 4); // hclen = 19
      for (let i = 0; i < 19; i++) {
        w.write(clLengths[CL_ORDER[i] as number] as number, 3);
      }
      if (!overrides?.clLengths) {
        for (const l of [...litLengths, ...distLengths]) {
          const entry = clCodes.get(l);
          if (!entry) throw new Error(`Missing cl code for length ${l}`);
          w.writeCode(entry.code, entry.bits);
        }
        const litCodes = canonicalCodes(litLengths);
        for (const byte of payload) {
          const entry = litCodes.get(byte);
          if (entry) w.writeCode(entry.code, entry.bits);
        }
        const eob = litCodes.get(256);
        if (eob) w.writeCode(eob.code, eob.bits);
      }
      return wrapGzipMember(w.finish(), payload);
    }

    it("rejects oversubscribed/incomplete Huffman trees, missing EOB, and reserved HLIT/HDIST counts, keeping defaultExpect aligned with wire.decode", async () => {
      const untimedEngage = utf8ToBytes(
        JSON.stringify([{ $token: "t", $distinct_id: "u", $set: { plan: "pro" } }]),
      );

      // Complete literal tree over 0..256: 0..254 length 8, 255..256 length 9 (255*2 + 2 = 512).
      const validLit = Array.from({ length: 257 }, (_, i) => (i < 255 ? 8 : 9));

      // 1. Oversubscribed distance tree (3 one-bit codes) with valid literal payload + CRC32.
      const oversubDistGz = buildDynamicGzip(validLit, [1, 1, 1], untimedEngage);
      expect(() => gunzipBytesSync(oversubDistGz)).toThrow(/Oversubscribed DEFLATE distance/);
      await expect(gunzipBytes(oversubDistGz)).rejects.toThrow();

      // 2. Incomplete literal/length tree (257 nine-bit codes).
      const incompleteLitGz = buildDynamicGzip(
        Array.from({ length: 257 }, () => 9),
        [0],
        untimedEngage,
      );
      expect(() => gunzipBytesSync(incompleteLitGz)).toThrow(/Incomplete DEFLATE literal/);
      await expect(gunzipBytes(incompleteLitGz)).rejects.toThrow();

      // Verify Mixpanel defaultExpect rejects malformed gzip (omits inferred time_basis) matching wire.decode.
      for (const badGz of [oversubDistGz, incompleteLitGz]) {
        const req: RawRequest = {
          method: "POST",
          path: "/engage",
          query: "",
          headers: { "content-type": "application/json", "content-encoding": "gzip" },
          body: badGz,
        };
        const decoded = await mixpanelManifest.wire.decode(req);
        expect(decoded.parseError).toBe("invalid gzip stream");
        const exp = mixpanelManifest.wire.defaultExpect?.(req);
        expect(exp?.time_basis).toBeUndefined();
      }

      // 3. Missing EOB (symbol 256 has code length 0; 0..255 complete with length 8).
      const missingEobLit = [...Array.from({ length: 256 }, () => 8), 0];
      const missingEobGz = buildDynamicGzip(missingEobLit, [0], new Uint8Array(0));
      expect(() => gunzipBytesSync(missingEobGz)).toThrow(/Missing end-of-block/);

      // 4. Reserved HLIT > 286 and HDIST > 30.
      const badHlitGz = buildDynamicGzip(validLit, [0], new Uint8Array(0), { hlit: 287 });
      expect(() => gunzipBytesSync(badHlitGz)).toThrow(/Invalid DEFLATE dynamic header counts/);
      const badHdistGz = buildDynamicGzip(validLit, [0], new Uint8Array(0), { hdist: 31 });
      expect(() => gunzipBytesSync(badHdistGz)).toThrow(/Invalid DEFLATE dynamic header counts/);

      // 5. Oversubscribed and incomplete code-length trees.
      const oversubCl = new Array<number>(19).fill(0);
      oversubCl[0] = 1;
      oversubCl[1] = 1;
      oversubCl[2] = 1;
      expect(() =>
        gunzipBytesSync(
          buildDynamicGzip(validLit, [0], new Uint8Array(0), { clLengths: oversubCl }),
        ),
      ).toThrow(/Oversubscribed DEFLATE code_length/);

      const incompleteCl = new Array<number>(19).fill(0);
      incompleteCl[0] = 1;
      expect(() =>
        gunzipBytesSync(
          buildDynamicGzip(validLit, [0], new Uint8Array(0), { clLengths: incompleteCl }),
        ),
      ).toThrow(/Incomplete DEFLATE code_length/);

      // 6. Incomplete distance tree with a single length-2 symbol is illegal per RFC 1951.
      const badSingleDistGz = buildDynamicGzip(validLit, [2], untimedEngage);
      expect(() => gunzipBytesSync(badSingleDistGz)).toThrow(/Incomplete DEFLATE distance/);

      // 7. Legal RFC 1951 single-symbol exceptions: single EOB (len=1) + empty or single len=1 dist tree.
      const singleEobLit = [...Array.from({ length: 256 }, () => 0), 1];
      const emptyDistGz = buildDynamicGzip(singleEobLit, [0], new Uint8Array(0));
      expect(gunzipBytesSync(emptyDistGz)).toEqual(new Uint8Array(0));
      expect(await gunzipBytes(emptyDistGz)).toEqual(new Uint8Array(0));

      const singleDistGz = buildDynamicGzip(singleEobLit, [1], new Uint8Array(0));
      expect(gunzipBytesSync(singleDistGz)).toEqual(new Uint8Array(0));
      expect(await gunzipBytes(singleDistGz)).toEqual(new Uint8Array(0));
    });

    it("verifies 16-bit FHCRC header checksum on single and concatenated gzip members", async () => {
      const p1 = utf8ToBytes(JSON.stringify([{ $token: "t", $distinct_id: "u", $set: { a: 1 } }]));
      const p2 = utf8ToBytes("second-member");
      const d1 = zlib.deflateRawSync(p1);
      const d2 = zlib.deflateRawSync(p2);

      // Single member with FEXTRA + FNAME + valid FHCRC succeeds and matches async gunzipBytes.
      const validSingle = wrapGzipMember(d1, p1, {
        fhcrc: true,
        extra: utf8ToBytes("EX"),
        fname: "engage.json",
      });
      expect(bytesToUtf8(gunzipBytesSync(validSingle))).toBe(bytesToUtf8(p1));
      expect(bytesToUtf8(await gunzipBytes(validSingle))).toBe(bytesToUtf8(p1));

      // 1-bit-flipped FHCRC on single member throws and blocks defaultExpect time inference.
      const corruptSingle = wrapGzipMember(d1, p1, {
        fhcrc: true,
        corruptFhcrc: true,
        extra: utf8ToBytes("EX"),
        fname: "engage.json",
      });
      expect(() => gunzipBytesSync(corruptSingle)).toThrow(/header CRC16 mismatch/);
      await expect(gunzipBytes(corruptSingle)).rejects.toThrow();
      const badReq: RawRequest = {
        method: "POST",
        path: "/engage",
        query: "",
        headers: { "content-type": "application/json", "content-encoding": "gzip" },
        body: corruptSingle,
      };
      expect(mixpanelManifest.wire.defaultExpect?.(badReq)?.time_basis).toBeUndefined();

      // Concatenated members: both valid FHCRC -> succeeds; second member corrupted -> throws.
      const m1 = wrapGzipMember(d1, p1, { fhcrc: true, fname: "part1" });
      const m2Valid = wrapGzipMember(d2, p2, { fhcrc: true, fname: "part2" });
      const m2Corrupt = wrapGzipMember(d2, p2, {
        fhcrc: true,
        corruptFhcrc: true,
        fname: "part2",
      });

      const concatValid = Uint8Array.from([...m1, ...m2Valid]);
      expect(bytesToUtf8(gunzipBytesSync(concatValid))).toBe(bytesToUtf8(p1) + bytesToUtf8(p2));

      const concatCorrupt = Uint8Array.from([...m1, ...m2Corrupt]);
      expect(() => gunzipBytesSync(concatCorrupt)).toThrow(/header CRC16 mismatch/);
      await expect(gunzipBytes(concatCorrupt)).rejects.toThrow();
    });
  });
});
