// Mixpanel Check A Level 3 comparison table & manifest /import classification tests (issue #125 / I14).
import { describe, expect, it } from "vitest";
import { type HapsuProbeResponse, type RawRequest, runCheckA } from "../core/index.ts";
import {
  BUILTIN_PROTOCOLS,
  mixpanelManifest,
  posthogManifest,
  segmentManifest,
} from "../protocols/index.ts";
import { createMixpanelOracle, MIXPANEL_COMPARISON_TABLE } from "../services/mixpanel/probes.ts";

function makeH5SimulatedOracle(now: Date) {
  const realOracle = createMixpanelOracle({ pollDelaysMs: [0] });
  const nowSec = Math.floor(now.getTime() / 1000);

  return {
    ...realOracle,
    async preflight() {
      return { ok: true, verdict: "PASS" as const, detail: "mocked scratch ready" };
    },
    async send(requests: readonly RawRequest[]) {
      // Exact observed vendor responses from H5 run `l3-mxamycy3` (`h5-observe-report.md`).
      return requests.map((_, idx) => {
        if (idx === 4) {
          // time-old-6-days: HTTP 200 with status: 0
          return {
            status: 200,
            body: { error: "time, 6.0 days in the past (max 5.0)", status: 0 },
          };
        }
        if (idx === 8) {
          // unknown-token-quiet: HTTP 200 with bare 1
          return { status: 200, body: 1 };
        }
        if (idx === 9) {
          // malformed-json-verbose: HTTP 200 with status: 0
          return { status: 200, body: { error: "data, missing or empty", status: 0 } };
        }
        return { status: 200, body: { error: null, status: 1 } };
      });
    },
    async *export(_window: { from: Date; to: Date }, runId: string) {
      // Exact observed vendor export rows from H5 run `l3-mxamycy3`:
      // kept: baseline-seconds, time-float-seconds, time-milliseconds, time-iso-string,
      //       time-future-1-hour (clamped to nowSec), duplicate-insert-id (1 row), empty-distinct-id.
      // absent: time-old-6-days (0), unknown-token-verbose (0), unknown-token-quiet (0),
      //         malformed-json-verbose (0), identify-event (0).
      const rows = [
        {
          event: "h5_baseline_sec",
          properties: {
            hapsu_harness_run_id: runId,
            hapsu_probe_id: "baseline-seconds",
            $insert_id: `${runId}-baseline-seconds`,
            distinct_id: `h5-user-${runId}`,
            time: nowSec - 10,
          },
        },
        {
          event: "h5_float_sec",
          properties: {
            hapsu_harness_run_id: runId,
            hapsu_probe_id: "time-float-seconds",
            $insert_id: `${runId}-time-float-seconds`,
            distinct_id: `h5-user-${runId}`,
            time: nowSec - 9,
          },
        },
        {
          event: "h5_time_ms",
          properties: {
            hapsu_harness_run_id: runId,
            hapsu_probe_id: "time-milliseconds",
            $insert_id: `${runId}-time-milliseconds`,
            distinct_id: `h5-user-${runId}`,
            time: nowSec - 8,
          },
        },
        {
          event: "h5_time_iso",
          properties: {
            hapsu_harness_run_id: runId,
            hapsu_probe_id: "time-iso-string",
            $insert_id: `${runId}-time-iso-string`,
            distinct_id: `h5-user-${runId}`,
            time: nowSec - 7,
          },
        },
        {
          event: "h5_future_1h",
          properties: {
            hapsu_harness_run_id: runId,
            hapsu_probe_id: "time-future-1-hour",
            $insert_id: `${runId}-time-future-1-hour`,
            distinct_id: `h5-user-${runId}`,
            time: nowSec,
          },
        },
        {
          event: "h5_dup_event",
          properties: {
            hapsu_harness_run_id: runId,
            hapsu_probe_id: "duplicate-insert-id",
            $insert_id: `${runId}-duplicate-insert-id`,
            distinct_id: `h5-user-${runId}`,
            time: nowSec,
            seq: 2,
          },
        },
        {
          event: "h5_empty_did",
          properties: {
            hapsu_harness_run_id: runId,
            hapsu_probe_id: "empty-distinct-id",
            $insert_id: `${runId}-empty-distinct-id`,
            distinct_id: `h5-uid-${runId}`,
            time: nowSec,
          },
        },
      ];
      for (const raw of rows) {
        yield { raw };
      }
    },
  };
}

function makeExpectedHapsuResponse(probeId: string, runId: string, now: Date): HapsuProbeResponse {
  const nowSec = Math.floor(now.getTime() / 1000);
  const iso = (sec: number) => new Date(sec * 1000).toISOString();
  const base = {
    probeId,
    status: 200,
    body: { status: 1, error: null },
    identityEdges: [] as Record<string, unknown>[],
    rejected: {},
    discarded: {},
  };

  switch (probeId) {
    case "baseline-seconds":
      return {
        ...base,
        events: [
          {
            event_id: `${runId}-baseline-seconds`,
            event_name: "h5_baseline_sec",
            occurred_at: iso(nowSec - 10),
          },
        ],
      };
    case "time-float-seconds":
      return {
        ...base,
        events: [
          {
            event_id: `${runId}-time-float-seconds`,
            event_name: "h5_float_sec",
            occurred_at: new Date((now.getTime() / 1000 - 9.456) * 1000).toISOString(),
          },
        ],
      };
    case "time-milliseconds":
      return {
        ...base,
        events: [
          {
            event_id: `${runId}-time-milliseconds`,
            event_name: "h5_time_ms",
            occurred_at: new Date(now.getTime() - 8_000).toISOString(),
          },
        ],
      };
    case "time-iso-string":
      return {
        ...base,
        events: [
          {
            event_id: `${runId}-time-iso-string`,
            event_name: "h5_time_iso",
            occurred_at: new Date(now.getTime() - 7_000).toISOString(),
          },
        ],
      };
    case "time-old-6-days":
      return {
        ...base,
        events: [
          {
            event_id: `${runId}-time-old-6-days`,
            event_name: "h5_old_6d",
            occurred_at: iso(nowSec - 6 * 86_400),
          },
        ],
      };
    case "time-future-1-hour":
      return {
        ...base,
        events: [
          {
            event_id: `${runId}-time-future-1-hour`,
            event_name: "h5_future_1h",
            occurred_at: now.toISOString(),
          },
        ],
      };
    case "duplicate-insert-id":
      return {
        ...base,
        events: [
          {
            event_id: `${runId}-duplicate-insert-id`,
            event_name: "h5_dup_event",
            occurred_at: now.toISOString(),
          },
          {
            event_id: `${runId}-duplicate-insert-id`,
            event_name: "h5_dup_event",
            occurred_at: now.toISOString(),
          },
        ],
      };
    case "unknown-token-verbose":
    case "unknown-token-quiet":
      return {
        ...base,
        status: 200,
        body: { status: 0, error: "invalid token" },
        events: [],
      };
    case "malformed-json-verbose":
      return {
        ...base,
        status: 200,
        body: { status: 0, error: "malformed_body" },
        events: [],
      };
    case "empty-distinct-id":
      return {
        ...base,
        events: [
          {
            event_id: `${runId}-empty-distinct-id`,
            event_name: "h5_empty_did",
            occurred_at: now.toISOString(),
          },
        ],
      };
    case "identify-event":
      return {
        ...base,
        events: [
          {
            event_id: `${runId}-identify`,
            event_name: "$identify",
            occurred_at: now.toISOString(),
          },
        ],
        identityEdges: [{ edge_type: "identify" }],
      };
    default:
      throw new Error(`Unexpected Mixpanel probeId: ${probeId}`);
  }
}

describe("MIXPANEL_COMPARISON_TABLE (spec §6.2, issue #125 / I14)", () => {
  it("contains exactly the six value-pinned entries for the four spec §6.2 differences", () => {
    expect(MIXPANEL_COMPARISON_TABLE).toHaveLength(6);
    expect(
      MIXPANEL_COMPARISON_TABLE.map((r) => ({
        probeId: r.probeId,
        dimension: r.dimension,
        expectedVendor: r.expectedVendor,
        expectedHapsu: r.expectedHapsu,
        briefRef: r.briefRef,
      })),
    ).toEqual([
      {
        probeId: "unknown-token-verbose",
        dimension: "body_acceptance",
        expectedVendor: "accepted",
        expectedHapsu: "rejected",
        briefRef: "brief §6.2",
      },
      {
        probeId: "unknown-token-quiet",
        dimension: "body_acceptance",
        expectedVendor: "accepted",
        expectedHapsu: "rejected",
        briefRef: "brief §6.2",
      },
      {
        probeId: "time-old-6-days",
        dimension: "body_acceptance",
        expectedVendor: "rejected",
        expectedHapsu: "accepted",
        briefRef: "brief §6.2",
      },
      {
        probeId: "time-old-6-days",
        dimension: "kept_count",
        expectedVendor: 0,
        expectedHapsu: 1,
        briefRef: "brief §6.2",
      },
      {
        probeId: "duplicate-insert-id",
        dimension: "kept_count",
        expectedVendor: 1,
        expectedHapsu: 2,
        briefRef: "brief §6.2",
      },
      {
        probeId: "identify-event",
        dimension: "kept_count",
        expectedVendor: 0,
        expectedHapsu: 1,
        briefRef: "brief §6.2",
      },
    ]);
    for (const row of MIXPANEL_COMPARISON_TABLE) {
      expect(row.probeId).not.toBe("*");
      expect(row.reason.length).toBeGreaterThan(20);
    }
  });

  it("passes Check A diff with 6 exact waivers and fails if any Hapsu behavior regresses", async () => {
    const now = new Date("2026-12-09T12:00:00.000Z");
    const runId = "l3-sim-pass";
    const oracle = makeH5SimulatedOracle(now);

    const passReport = await runCheckA({
      service: "mixpanel",
      oracle,
      mode: "diff",
      runId,
      now,
      runLocalHapsu: async (probe) => makeExpectedHapsuResponse(probe.id, runId, now),
    });

    expect(passReport.verdict).toBe("PASS");
    expect(passReport.unwaivedDifferences).toEqual([]);
    expect(passReport.waivedDifferences).toHaveLength(6);
    expect(passReport.waivedDifferences.map((d) => `${d.probeId}:${d.dimension}`)).toEqual([
      "time-old-6-days:body_acceptance",
      "time-old-6-days:kept_count",
      "duplicate-insert-id:kept_count",
      "unknown-token-verbose:body_acceptance",
      "unknown-token-quiet:body_acceptance",
      "identify-event:kept_count",
    ]);

    // Regression guard: if Hapsu unexpectedly returns HTTP 401 on unknown-token-verbose,
    // status_class is NOT in the comparison table and MUST fail diff mode.
    const failUnknown401 = await runCheckA({
      service: "mixpanel",
      oracle,
      mode: "diff",
      runId: "l3-sim-401",
      now,
      runLocalHapsu: async (probe) => {
        const res = makeExpectedHapsuResponse(probe.id, "l3-sim-401", now);
        if (probe.id === "unknown-token-verbose") {
          return { ...res, status: 401, body: { error: "unknown_write_key" } };
        }
        return res;
      },
    });
    expect(failUnknown401.verdict).toBe("FAIL");
    expect(
      failUnknown401.unwaivedDifferences.some(
        (d) => d.probeId === "unknown-token-verbose" && d.dimension === "status_class",
      ),
    ).toBe(true);

    // Regression guard: if Hapsu drops duplicate-insert-id completely (0 rows instead of 2),
    // the value-pinned kept_count (1 vs 2) waiver must NOT match.
    const failDupZero = await runCheckA({
      service: "mixpanel",
      oracle,
      mode: "diff",
      runId: "l3-sim-dup0",
      now,
      runLocalHapsu: async (probe) => {
        const res = makeExpectedHapsuResponse(probe.id, "l3-sim-dup0", now);
        if (probe.id === "duplicate-insert-id") {
          return { ...res, events: [] };
        }
        return res;
      },
    });
    expect(failDupZero.verdict).toBe("FAIL");
    expect(
      failDupZero.unwaivedDifferences.some(
        (d) => d.probeId === "duplicate-insert-id" && d.dimension === "kept_count",
      ),
    ).toBe(true);
  });
});

describe("Mixpanel /import and shared aux route manifest classification", () => {
  it("claims POST/OPTIONS /import exclusively for mixpanel without colliding with Segment /v1/import", () => {
    for (const path of ["/import", "/import/"]) {
      for (const method of ["POST", "OPTIONS"]) {
        const req: RawRequest = { method, path, query: "", headers: {}, body: null };
        const claimants = BUILTIN_PROTOCOLS.filter(
          (m) => m.wire.classify(req).kind !== "unknown",
        ).map((m) => m.protocol);
        expect(claimants, `${method} ${path}`).toEqual(["mixpanel"]);
        expect(mixpanelManifest.wire.classify(req)).toEqual({ kind: "aux" });
      }
    }

    const segImport: RawRequest = {
      method: "POST",
      path: "/v1/import",
      query: "",
      headers: {},
      body: null,
    };
    expect(segmentManifest.wire.classify(segImport)).toEqual({ kind: "ingest" });
    expect(mixpanelManifest.wire.classify(segImport)).toEqual({ kind: "unknown" });
    expect(posthogManifest.wire.classify(segImport)).toEqual({ kind: "unknown" });
  });
});
