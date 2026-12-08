import { describe, expect, it } from "vitest";
import {
  bytesToBase64,
  checkManifestConformance,
  compareGoldenRows,
  computeColumnDistribution,
  formatColumnDistributionMarkdown,
  formatGroupedRowChanges,
  groupFailures,
  type LoadedFixture,
  type ProtocolHarness,
  summarizeRowChanges,
  utf8ToBytes,
  validateRowsUpdateGuard,
} from "../core/index.ts";
import { posthogManifest, segmentManifest } from "../protocols/index.ts";

function makeLoadedFixture(overrides: Partial<LoadedFixture> = {}): LoadedFixture {
  return {
    format: 2,
    id: "fixtures/segment/rn-ios/2.24.2/identity-journey-03",
    protocol: "segment",
    scenario: "identity-journey",
    seq: 3,
    origin: "recorded",
    upstream: "worker",
    wire: "original",
    sender: { id: "rn-ios", version: "2.24.2" },
    received_at: "2026-12-05T00:00:00.000Z",
    client_ip: "192.0.2.10",
    request: {
      method: "POST",
      path: "/v1/b",
      query: "",
      headers: { "content-type": "application/json" },
      body_base64: bytesToBase64(utf8ToBytes('{"batch":[],"writeKey":"FAKE_WRITE_KEY_rn"}')),
      body_text: '{"batch":[],"writeKey":"FAKE_WRITE_KEY_rn"}',
    },
    response: { status: 200, body: { success: true } },
    expect: { rejected: [], discarded: {}, time_basis: ["client", "corrected"] },
    ...overrides,
  };
}

describe("Layer 3 golden rows & update guard (H1b)", () => {
  it("groups a deliberate mapping change across multiple fixtures and senders into one summary line (§7.4)", () => {
    const fIos = makeLoadedFixture({
      id: "fixtures/segment/rn-ios/2.24.2/identity-journey-03",
      sender: { id: "rn-ios", version: "2.24.2" },
    });
    const fAndroid = makeLoadedFixture({
      id: "fixtures/segment/rn-android/2.24.2/identity-journey-03",
      sender: { id: "rn-android", version: "2.24.2" },
    });

    const baseRow = {
      event_id: "e1",
      event_kind: "screen",
      event_name: "$screen",
      view_name: null,
      platform: "ios",
    };
    const expected = { events: [baseRow, { ...baseRow, event_id: "e2" }], identity_edges: [] };
    const actual = {
      events: [
        { ...baseRow, view_name: "Home" },
        { ...baseRow, event_id: "e2", view_name: "Home" },
      ],
      identityEdges: [],
    };

    const c1 = compareGoldenRows(fIos, actual, expected as never);
    const c2 = compareGoldenRows(fAndroid, actual, expected as never);

    expect(c1.changedColumns).toEqual(["view_name"]);
    const grouped = groupFailures([...c1.failures, ...c2.failures]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({
      check: "golden_rows",
      groupKey: "events.view_name:NULL → <string> #e5465c8c",
      count: 4,
      senders: ["rn-android", "rn-ios"],
    });

    const summary = formatGroupedRowChanges(summarizeRowChanges([...c1.diffs, ...c2.diffs]));
    expect(summary).toContain("view_name: NULL → <string> #e5465c8c");
    expect(summary).toContain("4 row(s)");
    expect(summary).toContain("rn-android, rn-ios");
  });

  it("preserves literal enum values derived from @hapsu/schema TABLES (`enum`) in grouped diffs (B2)", () => {
    const f = makeLoadedFixture();
    const expected = {
      events: [{ event_id: "e1", platform: "web", time_basis: "client", country_code: "US" }],
      identity_edges: [],
    };
    const actual = {
      events: [{ event_id: "e1", platform: "ios", time_basis: "invalid", country_code: "KR" }],
      identityEdges: [],
    };
    const cmp = compareGoldenRows(f, actual, expected as never);
    const keys = cmp.failures.map((item) => item.groupKey);
    expect(keys).toContain('events.platform:"web" → "ios"');
    expect(keys).toContain('events.time_basis:"client" → "invalid"');
    expect(keys).toContain('events.country_code:"US" → "KR"');
    expect(keys.some((key) => key.includes("#"))).toBe(false);
  });

  it("puts an 8-hex hash of the before/after values on non-enum string group keys", () => {
    const f = makeLoadedFixture();
    const home = compareGoldenRows(
      f,
      { events: [{ event_id: "e1", view_name: "Home" }], identityEdges: [] },
      { events: [{ event_id: "e1", view_name: null }], identity_edges: [] } as never,
    );
    const settings = compareGoldenRows(
      f,
      { events: [{ event_id: "e1", view_name: "Settings" }], identityEdges: [] },
      { events: [{ event_id: "e1", view_name: null }], identity_edges: [] } as never,
    );
    expect(home.failures[0]?.groupKey).toBe("events.view_name:NULL → <string> #e5465c8c");
    expect(settings.failures[0]?.groupKey).toBe("events.view_name:NULL → <string> #b0514862");
    expect(groupFailures([...home.failures, ...settings.failures])).toHaveLength(2);
  });

  it("refuses rows update when changed columns fall outside --expect or --reason is empty (§7.4)", () => {
    const noReason = validateRowsUpdateGuard({
      changedColumns: ["view_name"],
      expectColumns: ["view_name"],
      reason: "   ",
    });
    expect(noReason.ok).toBe(false);

    const outsideExpect = validateRowsUpdateGuard({
      changedColumns: ["view_name", "platform"],
      expectColumns: ["view_name"],
      reason: "fix view_name mapping",
    });
    expect(outsideExpect.ok).toBe(false);
    expect(outsideExpect.unexpectedColumns).toEqual(["platform"]);

    const withinExpect = validateRowsUpdateGuard({
      changedColumns: ["view_name"],
      expectColumns: ["view_name"],
      reason: "populate view_name for screen events",
    });
    expect(withinExpect.ok).toBe(true);

    const firstGen = validateRowsUpdateGuard({
      changedColumns: [],
      expectColumns: [],
      reason: "initial golden rows",
      firstGeneration: true,
    });
    expect(firstGen.ok).toBe(true);
  });

  it("computes first-generation per-sender column distributions (§7.4)", () => {
    const dist = computeColumnDistribution([
      {
        protocol: "segment",
        senderId: "python",
        events: [
          { platform: "server", view_name: null },
          { platform: "server", view_name: "Pricing" },
        ],
      },
    ]);
    const platform = dist.find((d) => d.column === "platform");
    const viewName = dist.find((d) => d.column === "view_name");
    expect(platform).toMatchObject({ fillRatePct: 100, distinctCount: 1, samples: ["server"] });
    expect(viewName).toMatchObject({ fillRatePct: 50, distinctCount: 1, samples: ["Pricing"] });
    const md = formatColumnDistributionMarkdown(dist);
    expect(md).toContain("| segment | python | `platform` | 100.0% (2/2) |");
  });
});

describe("manifest conformance negative tests (H1c, §6.5)", () => {
  it("catches overlapping classification, missed findKeys, missing stub, uncovered route, and broken render", async () => {
    const fixture = makeLoadedFixture();

    // 1. Overlapping classification: duplicate manifest claiming the same path
    const greedyManifest: ProtocolHarness = {
      ...posthogManifest,
      wire: {
        ...posthogManifest.wire,
        classify: () => ({ kind: "ingest" }),
      },
    };
    const overlapFailures = await checkManifestConformance(
      [segmentManifest, greedyManifest],
      [fixture],
    );
    expect(overlapFailures.some((f) => f.check === "conformance_classify")).toBe(true);

    // 2. Key-location check: findKeys returns empty while fake key is present in body
    const blindFindKeys: ProtocolHarness = {
      ...segmentManifest,
      wire: {
        ...segmentManifest.wire,
        findKeys: () => [],
      },
    };
    const keyFailures = await checkManifestConformance([blindFindKeys], [fixture]);
    expect(keyFailures.some((f) => f.check === "conformance_find_keys")).toBe(true);

    // 3. Missing stub response for a classified route
    const noStubs: ProtocolHarness = {
      ...segmentManifest,
      wire: {
        ...segmentManifest.wire,
        stubResponses: [],
      },
    };
    const stubFailures = await checkManifestConformance([noStubs], [fixture]);
    expect(stubFailures.some((f) => f.check === "conformance_stub")).toBe(true);

    // 4. Uncovered adapter route not listed in manifest.uncovered
    const withUnmappedRoute: ProtocolHarness = {
      ...segmentManifest,
      adapter: {
        protocol: "segment",
        ingestRoutes: [{ method: "POST", path: "/v1/untested-route" }],
        auxRoutes: [],
      },
    };
    const routeFailures = await checkManifestConformance([withUnmappedRoute], [fixture]);
    expect(
      routeFailures.some(
        (f) => f.groupKey === "conformance_route_coverage:POST /v1/untested-route",
      ),
    ).toBe(true);

    // 5. Broken render round-trip (renders invalid JSON)
    const brokenRender: ProtocolHarness = {
      ...segmentManifest,
      wire: {
        ...segmentManifest.wire,
        render: () => ({
          method: "POST",
          path: "/v1/batch",
          query: "",
          headers: { "content-type": "application/json" },
          body: utf8ToBytes("{not-json"),
        }),
      },
    };
    const renderFailures = await checkManifestConformance([brokenRender], [fixture]);
    expect(renderFailures.some((f) => f.check === "conformance_render")).toBe(true);

    // 6. Adapted manifest missing wire.render without waiver fails conformance (B5)
    const missingRender: ProtocolHarness = {
      ...segmentManifest,
      adapter: {
        protocol: "segment",
        ingestRoutes: [{ method: "POST", path: "/v1/b" }],
        auxRoutes: [],
      },
      wire: {
        ...segmentManifest.wire,
        render: undefined,
      },
    };
    const missingRenderFailures = await checkManifestConformance([missingRender], [fixture]);
    expect(missingRenderFailures.some((f) => f.groupKey === "conformance_render:missing")).toBe(
      true,
    );

    // 7. Renderer emitting wrong kind fails conformance (B5)
    const wrongKindRender: ProtocolHarness = {
      ...segmentManifest,
      wire: {
        ...segmentManifest.wire,
        render: (_calls, ctx) => ({
          method: "POST",
          path: "/v1/batch",
          query: "",
          headers: { "content-type": "application/json" },
          body: utf8ToBytes(
            JSON.stringify({
              writeKey: ctx.key,
              batch: [{ type: "track", event: "Wrong", messageId: ctx.eventIds[0] }],
            }),
          ),
        }),
      },
    };
    const wrongKindFailures = await checkManifestConformance([wrongKindRender], [fixture]);
    expect(wrongKindFailures.some((f) => f.groupKey.startsWith("conformance_render:kind:"))).toBe(
      true,
    );
  });
});
