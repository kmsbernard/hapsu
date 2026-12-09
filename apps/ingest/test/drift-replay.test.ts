// Offline local Worker candidate replay for SDK drift comparison (H7, design §11, brief §6.2).
// Zero live vendor or Cloudflare calls — replays Format 2 fixtures through the real local
// `hapsu-ingest` Worker in Miniflare (`replayOnce` with fixed `Date` and `SEOUL_CF`).
// spec: 6.2.common.6
import { driftReplayInput } from "virtual:hapsu-drift-replay-input";
import {
  base64ToBytes,
  bytesToBase64,
  checkScenarioCoverageAlignment,
  compareRecordingsNormalized,
  type Format2FixtureFile,
  fixtureToRawRequest,
  loadFixtureFile,
  type NormalizedCanonicalRow,
  type NormalizedRecordingSnapshot,
  type NormalizedWireRequest,
  type ProtocolHarness,
  toSerializableRowsFile,
  utf8ToBytes,
} from "@hapsu/harness/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import posthogPyFixture from "../../../fixtures/posthog/python/7.91.4/recorded/all-call-types-01.json" with {
  type: "json",
};
import posthogPyGolden from "../../../fixtures/posthog/python/7.91.4/recorded/all-call-types-01.rows.json" with {
  type: "json",
};
import posthogPyV1Fixture from "../../../fixtures/posthog/python-v1/8.15.2/recorded/all-call-types-01.json" with {
  type: "json",
};
import segmentPyFixture from "../../../fixtures/segment/python/2.4.0/recorded/all-call-types-01.json" with {
  type: "json",
};
import segmentPyGolden from "../../../fixtures/segment/python/2.4.0/recorded/all-call-types-01.rows.json" with {
  type: "json",
};
import segmentWebFixture from "../../../fixtures/segment/web/1.84.4/recorded/segment-desktop-06.json" with {
  type: "json",
};
import segmentWebGolden from "../../../fixtures/segment/web/1.84.4/recorded/segment-desktop-06.rows.json" with {
  type: "json",
};
import { isExplicitlyPendingUnadaptedFixture, MANIFESTS, replayOnce } from "./harness-runner.ts";
import { SEOUL_CF } from "./shell/helpers.ts";

interface DriftReplayFixtureResult {
  readonly id: string;
  readonly scenario: string;
  readonly routeKind: "ingest" | "aux" | "unknown";
  readonly adapted: boolean;
  readonly status: number;
  readonly responseBody: unknown;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly events: readonly Record<string, unknown>[];
  readonly identityEdges: readonly Record<string, unknown>[];
  readonly rejectedCount: number;
  readonly rejected: Readonly<Record<string, number>>;
  readonly discarded: Readonly<Record<string, number>>;
}

interface DriftReplayBatchOutput {
  readonly protocol: string;
  readonly replayedFixtures: number;
  readonly adaptedFixtures: number;
  readonly unadaptedFixtures: number;
  readonly totalRows: number;
  readonly totalRejected: number;
  readonly results: readonly DriftReplayFixtureResult[];
}

function sumCounts(counts: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const n of Object.values(counts)) {
    if (typeof n === "number" && Number.isFinite(n)) total += n;
  }
  return total;
}

function toNormalizedCanonicalRows(
  scenario: string,
  events: readonly Record<string, unknown>[],
): NormalizedCanonicalRow[] {
  return events.map((ev) => {
    const evKind = String(ev.event_kind ?? "");
    return {
      callType: evKind ? `${scenario}:${evKind}` : scenario,
      event_kind: evKind,
      platform: String(ev.platform ?? ""),
      time_basis: String(ev.time_basis ?? ""),
      distinct_id_kind: String(ev.distinct_id_kind ?? ""),
      ...(ev.context && typeof ev.context === "object"
        ? { context: ev.context as Record<string, unknown> }
        : {}),
    };
  });
}

async function replayDriftBatch(
  protocol: string,
  items: readonly {
    readonly id: string;
    readonly protocol: string;
    readonly raw: Format2FixtureFile;
  }[],
  manifests: readonly ProtocolHarness[] = MANIFESTS,
): Promise<DriftReplayBatchOutput> {
  const manifestByProto = new Map(manifests.map((m) => [m.protocol, m]));
  const prepared = items.map((item) => {
    const manifest = manifestByProto.get(item.protocol);
    if (!manifest) {
      throw new Error(`Unknown protocol "${item.protocol}" in drift replay batch (${item.id})`);
    }
    const fixture = loadFixtureFile(item.id, item.raw, manifest);
    const ts = Date.parse(fixture.received_at);
    if (Number.isNaN(ts)) {
      throw new Error(`Invalid received_at on ${fixture.id}: "${fixture.received_at}"`);
    }
    return { inputId: item.id, fixture, manifest, ts };
  });

  // Sort chronologically so per-isolate WriteKeyQuota clocks never move backwards.
  prepared.sort((a, b) => a.ts - b.ts || a.inputId.localeCompare(b.inputId));

  const results: DriftReplayFixtureResult[] = [];
  let adaptedFixtures = 0;
  let unadaptedFixtures = 0;
  let totalRows = 0;
  let totalRejected = 0;

  for (const { inputId, fixture, manifest } of prepared) {
    const rawReq = fixtureToRawRequest(fixture);
    const cls = manifest.wire.classify(rawReq);
    const pendingUnadapted = isExplicitlyPendingUnadaptedFixture(
      manifest,
      fixture.sender.id,
      rawReq.method,
      rawReq.path,
    );

    if (pendingUnadapted) {
      unadaptedFixtures++;
      results.push({
        id: inputId,
        scenario: fixture.scenario,
        routeKind: cls.kind,
        adapted: false,
        status: fixture.response.status,
        responseBody: fixture.response.body,
        responseHeaders: fixture.response.headers ?? {},
        events: [],
        identityEdges: [],
        rejectedCount: 0,
        rejected: {},
        discarded: {},
      });
      continue;
    }

    const isIngest = cls.kind === "ingest";
    const passA = await replayOnce(fixture, {
      cf: SEOUL_CF,
      clientIp: fixture.client_ip,
      expectRequestLog: isIngest,
    });
    const serialized = toSerializableRowsFile(passA.events, passA.identityEdges);
    const rejectedCount = sumCounts(passA.rejected);
    adaptedFixtures++;
    totalRows += serialized.events.length;
    totalRejected += rejectedCount;

    results.push({
      id: inputId,
      scenario: fixture.scenario,
      routeKind: cls.kind,
      adapted: true,
      status: passA.status,
      responseBody: passA.body,
      responseHeaders: passA.headers,
      events: serialized.events as unknown as Record<string, unknown>[],
      identityEdges: serialized.identity_edges as unknown as Record<string, unknown>[],
      rejectedCount,
      rejected: passA.rejected,
      discarded: passA.discarded,
    });
  }

  return {
    protocol,
    replayedFixtures: results.length,
    adaptedFixtures,
    unadaptedFixtures,
    totalRows,
    totalRejected,
    results,
  };
}

async function buildWireRequest(
  manifest: ProtocolHarness,
  f2: Format2FixtureFile,
  statusOverride?: number,
  responseBodyOverride?: unknown,
): Promise<NormalizedWireRequest> {
  const bodyBytes = f2.request.body_base64
    ? base64ToBytes(f2.request.body_base64)
    : f2.request.body_text
      ? utf8ToBytes(f2.request.body_text)
      : null;
  const rawReq = {
    method: f2.request.method,
    path: f2.request.path,
    query: f2.request.query ?? "",
    headers: f2.request.headers ?? {},
    body: bodyBytes,
  };
  const cls = manifest.wire.classify(rawReq);
  const decoded = await manifest.wire.decode(rawReq);
  const wireEvents = cls.kind === "ingest" ? manifest.wire.events(decoded, rawReq) : [];
  return {
    method: rawReq.method,
    path: rawReq.path,
    routeKind: cls.kind,
    status: statusOverride ?? f2.response.status,
    responseBody: responseBodyOverride !== undefined ? responseBodyOverride : f2.response.body,
    headers: rawReq.headers,
    scenario: f2.scenario,
    callType:
      wireEvents.length === 1 && wireEvents[0]?.kind
        ? `${f2.scenario}:${wireEvents[0].kind}`
        : `${f2.scenario}:${cls.kind}`,
    json: decoded.json,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("H7 offline Worker candidate replay & drift comparison (§11, 6.2.common.6)", () => {
  it("replays committed Segment and PostHog fixtures through local Worker, matches golden rows, and catches candidate rejections, time_basis drift, and scenario loss", async () => {
    const segManifest = MANIFESTS.find((m) => m.protocol === "segment");
    const phManifest = MANIFESTS.find((m) => m.protocol === "posthog");
    if (!segManifest || !phManifest) throw new Error("missing built-in manifests");

    const segPyF2 = segmentPyFixture as unknown as Format2FixtureFile;
    const segWebF2 = segmentWebFixture as unknown as Format2FixtureFile;
    const phPyF2 = posthogPyFixture as unknown as Format2FixtureFile;

    // Build a mutated Segment Python candidate whose `track` event has an invalid 1970 timestamp
    // (seconds misread as milliseconds) and a third event with missing IDs (quarantined by Worker).
    const parsedSegBody = JSON.parse(segPyF2.request.body_text ?? "{}") as {
      batch: Record<string, unknown>[];
      [k: string]: unknown;
    };
    const badTimeBody = JSON.stringify({
      ...parsedSegBody,
      batch: parsedSegBody.batch.map((ev) => ({ ...ev, timestamp: "1970-01-01T00:00:01.000Z" })),
    });
    const segPyTs = Date.parse(segPyF2.received_at);
    const badTimeFixture: Format2FixtureFile = {
      ...segPyF2,
      received_at: new Date(segPyTs + 60_000).toISOString(),
      request: {
        ...segPyF2.request,
        body_text: badTimeBody,
        body_base64: bytesToBase64(utf8ToBytes(badTimeBody)),
      },
    };

    const quarantinedBody = JSON.stringify({
      ...parsedSegBody,
      batch: [
        ...parsedSegBody.batch,
        {
          type: "track",
          event: "Missing Id",
          messageId: "bad-id-ev",
          timestamp: segPyF2.received_at,
        },
      ],
    });
    const quarantinedFixture: Format2FixtureFile = {
      ...segPyF2,
      received_at: new Date(segPyTs + 120_000).toISOString(),
      request: {
        ...segPyF2.request,
        body_text: quarantinedBody,
        body_base64: bytesToBase64(utf8ToBytes(quarantinedBody)),
      },
    };

    // Replay all fixtures in one chronological batch so WriteKeyQuota clocks stay monotonic.
    const batch = await replayDriftBatch("segment", [
      {
        id: "fixtures/segment/python/2.4.0/recorded/all-call-types-01",
        protocol: "segment",
        raw: segPyF2,
      },
      { id: "synthetic/segment/python/bad-time", protocol: "segment", raw: badTimeFixture },
      { id: "synthetic/segment/python/quarantined", protocol: "segment", raw: quarantinedFixture },
      {
        id: "fixtures/posthog/python/7.91.4/recorded/all-call-types-01",
        protocol: "posthog",
        raw: phPyF2,
      },
      {
        id: "fixtures/segment/web/1.84.4/recorded/segment-desktop-06",
        protocol: "segment",
        raw: segWebF2,
      },
    ]);

    expect(batch.adaptedFixtures).toBe(5);
    expect(batch.unadaptedFixtures).toBe(0);

    const byId = new Map(batch.results.map((r) => [r.id, r]));

    // 1. Replayed Segment Python matches golden `.rows.json` and response body -> COMPATIBLE.
    const segPyReplay = byId.get("fixtures/segment/python/2.4.0/recorded/all-call-types-01");
    if (!segPyReplay) throw new Error("missing Segment Python replay");
    const segPyReq = await buildWireRequest(
      segManifest,
      segPyF2,
      segPyReplay.status,
      segPyReplay.responseBody,
    );
    const segPyBaseline: NormalizedRecordingSnapshot = {
      requests: [segPyReq],
      rows: toNormalizedCanonicalRows(
        segPyF2.scenario,
        (segmentPyGolden as { events: readonly Record<string, unknown>[] }).events,
      ),
      rejectedCount: 0,
      scenarios: [segPyF2.scenario],
    };
    const segPyCandidate: NormalizedRecordingSnapshot = {
      requests: [segPyReq],
      rows: toNormalizedCanonicalRows(segPyF2.scenario, segPyReplay.events),
      rejectedCount: segPyReplay.rejectedCount,
      scenarios: [segPyF2.scenario],
    };
    const segPyCmp = compareRecordingsNormalized(segPyBaseline, segPyCandidate);
    expect(segPyCmp.verdict).toBe("COMPATIBLE");
    expect(segPyCmp.diffs).toEqual([]);
    expect(segPyCmp.scenarioAlignment.aligned).toBe(true);

    // 1b. Changed HTTP 200 response body with identical status & row count -> detected as diff!
    const changedBodyCandidate: NormalizedRecordingSnapshot = {
      ...segPyCandidate,
      requests: [{ ...segPyReq, responseBody: { accepted: true } }],
    };
    const changedBodyCmp = compareRecordingsNormalized(segPyBaseline, changedBodyCandidate);
    expect(changedBodyCmp.verdict).toBe("NEEDS_REVIEW");
    expect(changedBodyCmp.diffs.some((d) => d.category === "response")).toBe(true);

    // 1c. HTTP 200 error-like body flip (`{ success: true }` -> `{ success: false, error: ... }`) -> BROKEN!
    const flippedBodyCandidate: NormalizedRecordingSnapshot = {
      ...segPyCandidate,
      requests: [{ ...segPyReq, responseBody: { success: false, error: "rejected" } }],
    };
    const flippedBodyCmp = compareRecordingsNormalized(segPyBaseline, flippedBodyCandidate);
    expect(flippedBodyCmp.verdict).toBe("BROKEN");
    expect(
      flippedBodyCmp.diffs.some((d) => d.category === "response" && d.severity === "breaking"),
    ).toBe(true);

    // 2. Replayed Segment Web (including SEOUL_CF context.hapsu.geo) matches golden `.rows.json` -> COMPATIBLE.
    const segWebReplay = byId.get("fixtures/segment/web/1.84.4/recorded/segment-desktop-06");
    if (!segWebReplay) throw new Error("missing Segment Web replay");
    const segWebReq = await buildWireRequest(segManifest, segWebF2, segWebReplay.status);
    const segWebBaseline: NormalizedRecordingSnapshot = {
      requests: [segWebReq],
      rows: toNormalizedCanonicalRows(
        segWebF2.scenario,
        (segmentWebGolden as { events: readonly Record<string, unknown>[] }).events,
      ),
      rejectedCount: 0,
      scenarios: [segWebF2.scenario],
    };
    const segWebCandidate: NormalizedRecordingSnapshot = {
      requests: [segWebReq],
      rows: toNormalizedCanonicalRows(segWebF2.scenario, segWebReplay.events),
      rejectedCount: segWebReplay.rejectedCount,
      scenarios: [segWebF2.scenario],
    };
    expect(compareRecordingsNormalized(segWebBaseline, segWebCandidate).verdict).toBe("COMPATIBLE");

    // 3. Replayed PostHog Python matches golden `.rows.json` -> COMPATIBLE.
    const phPyReplay = byId.get("fixtures/posthog/python/7.91.4/recorded/all-call-types-01");
    if (!phPyReplay) throw new Error("missing PostHog Python replay");
    const phPyReq = await buildWireRequest(phManifest, phPyF2, phPyReplay.status);
    const phPyBaseline: NormalizedRecordingSnapshot = {
      requests: [phPyReq],
      rows: toNormalizedCanonicalRows(
        phPyF2.scenario,
        (posthogPyGolden as { events: readonly Record<string, unknown>[] }).events,
      ),
      rejectedCount: 0,
      scenarios: [phPyF2.scenario],
    };
    const phPyCandidate: NormalizedRecordingSnapshot = {
      requests: [phPyReq],
      rows: toNormalizedCanonicalRows(phPyF2.scenario, phPyReplay.events),
      rejectedCount: phPyReplay.rejectedCount,
      scenarios: [phPyF2.scenario],
    };
    expect(compareRecordingsNormalized(phPyBaseline, phPyCandidate).verdict).toBe("COMPATIBLE");

    // 4. Candidate with bad timestamp (1970) produces Worker `time_basis` drift -> NEEDS_REVIEW.
    const badTimeReplay = byId.get("synthetic/segment/python/bad-time");
    if (!badTimeReplay) throw new Error("missing badTime replay");
    const badTimeCandidate: NormalizedRecordingSnapshot = {
      requests: [segPyReq],
      rows: toNormalizedCanonicalRows(segPyF2.scenario, badTimeReplay.events),
      rejectedCount: badTimeReplay.rejectedCount,
      scenarios: [segPyF2.scenario],
    };
    const badTimeCmp = compareRecordingsNormalized(segPyBaseline, badTimeCandidate);
    expect(badTimeCmp.verdict).toBe("NEEDS_REVIEW");
    expect(badTimeCmp.diffs.some((d) => d.category === "canonical_row")).toBe(true);

    // 5. Candidate with Worker-quarantined event increases `rejectedCount` -> BROKEN.
    const quarantinedReplay = byId.get("synthetic/segment/python/quarantined");
    if (!quarantinedReplay) throw new Error("missing quarantined replay");
    expect(quarantinedReplay.rejectedCount).toBe(1);
    const quarantinedCandidate: NormalizedRecordingSnapshot = {
      requests: [segPyReq],
      rows: toNormalizedCanonicalRows(segPyF2.scenario, quarantinedReplay.events),
      rejectedCount: quarantinedReplay.rejectedCount,
      scenarios: [segPyF2.scenario],
    };
    const quarantinedCmp = compareRecordingsNormalized(segPyBaseline, quarantinedCandidate);
    expect(quarantinedCmp.verdict).toBe("BROKEN");
    expect(
      quarantinedCmp.diffs.some(
        (d) => d.category === "rejected_or_lost" && d.detail.includes("0 -> 1"),
      ),
    ).toBe(true);

    // 6. Missing baseline scenario in candidate -> scenario_coverage misalignment + BROKEN.
    const multiScenarioBase: NormalizedRecordingSnapshot = {
      requests: [segPyReq, segWebReq],
      rows: [...segPyBaseline.rows, ...segWebBaseline.rows],
      rejectedCount: 0,
      scenarios: [segPyF2.scenario, segWebF2.scenario],
    };
    const alignment = checkScenarioCoverageAlignment(multiScenarioBase, segPyCandidate);
    expect(alignment.aligned).toBe(false);
    expect(alignment.missingInCandidate).toEqual([segWebF2.scenario]);
    expect(alignment.baselineCoverageRatio).toBe(0.5);
    const missingScenarioCmp = compareRecordingsNormalized(multiScenarioBase, segPyCandidate);
    expect(missingScenarioCmp.verdict).toBe("BROKEN");
    expect(missingScenarioCmp.diffs.some((d) => d.category === "scenario_coverage")).toBe(true);
  });

  it("replays external candidate batch when HAPSU_DRIFT_REPLAY_INPUT_PATH is supplied, or exercises adapted + pending-unadapted batch smoke check in CI", async (ctx) => {
    if (driftReplayInput !== null) {
      const output = await replayDriftBatch(driftReplayInput.protocol, driftReplayInput.fixtures);
      (ctx.task.meta as { driftReplayOutput?: unknown }).driftReplayOutput = output;
      expect(output.replayedFixtures).toBe(driftReplayInput.fixtures.length);
      // Verify exact input IDs (including `.json` suffix) and response metadata are preserved.
      const inputIds = new Set(driftReplayInput.fixtures.map((f) => f.id));
      for (const res of output.results) {
        expect(inputIds.has(res.id)).toBe(true);
        expect(typeof res.status).toBe("number");
        expect(res).toHaveProperty("responseBody");
        expect(res.responseHeaders).toBeDefined();
      }
      return;
    }

    // Default CI run: exercise both legacy PostHog (`/batch/`) and Capture v1
    // (`/i/v1/analytics/events`), both adapted with `.json` suffix preserved.
    const smoke = await replayDriftBatch("posthog", [
      {
        id: "fixtures/posthog/python/7.91.4/recorded/all-call-types-01.json",
        protocol: "posthog",
        raw: posthogPyFixture as unknown as Format2FixtureFile,
      },
      {
        id: "fixtures/posthog/python-v1/8.15.2/recorded/all-call-types-01.json",
        protocol: "posthog",
        raw: posthogPyV1Fixture as unknown as Format2FixtureFile,
      },
    ]);
    expect(smoke.replayedFixtures).toBe(2);
    expect(smoke.adaptedFixtures).toBe(2);
    expect(smoke.unadaptedFixtures).toBe(0);
    expect(smoke.totalRows).toBeGreaterThan(0);
    expect(smoke.totalRejected).toBe(0);
    const legacySmoke = smoke.results.find(
      (r) => r.id === "fixtures/posthog/python/7.91.4/recorded/all-call-types-01.json",
    );
    expect(legacySmoke?.status).toBe(200);
    expect(legacySmoke?.responseBody).toEqual({ status: 1 });
    const v1Smoke = smoke.results.find(
      (r) => r.id === "fixtures/posthog/python-v1/8.15.2/recorded/all-call-types-01.json",
    );
    expect(v1Smoke?.status).toBe(200);
    expect(v1Smoke?.responseBody).toEqual({ results: {} });
  });
});
