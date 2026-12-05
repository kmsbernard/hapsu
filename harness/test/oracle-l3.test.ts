import { describe, expect, it } from "vitest";
import { parseVerifyArgs } from "../cli/verify.ts";
import {
  bytesToUtf8,
  type CheckAOracleExtension,
  OracleBlockedError,
  type Probe,
  runCheckA,
  utf8ToBytes,
} from "../core/index.ts";
import { posthogManifest } from "../protocols/index.ts";
import { renderMixpanel } from "../protocols/mixpanel/render.ts";
import { createMixpanelOracle } from "../services/mixpanel/probes.ts";
import { createPostHogOracle } from "../services/posthog/probes.ts";

function makeFakeOracle(overrides: Partial<CheckAOracleExtension> = {}): CheckAOracleExtension {
  const probe: Probe = {
    id: "p1",
    description: "synthetic track probe",
    request: {
      method: "POST",
      path: "/v1/t",
      query: "",
      headers: { "content-type": "application/json" },
      body: utf8ToBytes(JSON.stringify({ event: "order_placed" })),
    },
  };
  return {
    async preflight() {
      return { ok: true, verdict: "PASS", detail: "ok" };
    },
    probes() {
      return [probe];
    },
    async send(reqs, role) {
      expect(role).toBe("scratch");
      return reqs.map(() => ({ status: 200, body: { status: 1 } }));
    },
    async *export() {
      yield { raw: { probeId: "p1", eventName: "order_placed" } };
    },
    summarizeStored(ev) {
      const r = ev.raw as { probeId?: string; eventName?: string };
      return { probeId: r.probeId, eventName: r.eventName };
    },
    ...overrides,
  };
}

describe("H5/H6b shared Check A runner (runCheckA)", () => {
  it("blocks before sending when preflight fails", async () => {
    let sent = false;
    const oracle = makeFakeOracle({
      async preflight() {
        return { ok: false, verdict: "BLOCKED_CREDENTIALS", detail: "missing key" };
      },
      async send() {
        sent = true;
        return [];
      },
    });
    const report = await runCheckA({
      service: "demo",
      oracle,
      mode: "observe",
      runId: "r1",
    });
    expect(report.verdict).toBe("BLOCKED_CREDENTIALS");
    expect(sent).toBe(false);
    expect(report.probes).toEqual([]);
  });

  it("returns OBSERVED in observe mode with vendor results and stored summaries", async () => {
    const report = await runCheckA({
      service: "demo",
      oracle: makeFakeOracle(),
      mode: "observe",
      runId: "r2",
    });
    expect(report.verdict).toBe("OBSERVED");
    expect(report.probes).toHaveLength(1);
    expect(report.probes[0]?.vendorStatus).toBe(200);
    expect(report.probes[0]?.vendorStoredCount).toBe(1);
    expect(report.unwaivedDifferences).toEqual([]);
  });

  it("fails on unwaived differences in diff mode and passes when waived in comparisonTable", async () => {
    const localRunner = async (probe: Probe) => ({
      probeId: probe.id,
      status: 200,
      body: { ok: true },
      events: [{ event_name: "order_placed" }, { event_name: "order_placed" }],
      identityEdges: [],
      rejected: {},
      discarded: {},
    });

    // Without comparisonTable entry -> FAIL
    const failReport = await runCheckA({
      service: "demo",
      oracle: makeFakeOracle({ comparisonTable: [] }),
      mode: "diff",
      runId: "r3",
      runLocalHapsu: localRunner,
    });
    expect(failReport.verdict).toBe("FAIL");
    expect(failReport.unwaivedDifferences).toHaveLength(1);
    expect(failReport.unwaivedDifferences[0]?.dimension).toBe("kept_count");

    // With comparisonTable waiver -> PASS and waiver recorded
    const passReport = await runCheckA({
      service: "demo",
      oracle: makeFakeOracle({
        comparisonTable: [
          {
            probeId: "p1",
            dimension: "kept_count",
            reason: "vendor dedup vs hapsu stream-both",
            briefRef: "brief §6.2",
          },
        ],
      }),
      mode: "diff",
      runId: "r4",
      runLocalHapsu: localRunner,
    });
    expect(passReport.verdict).toBe("PASS");
    expect(passReport.unwaivedDifferences).toEqual([]);
    expect(passReport.waivedDifferences).toHaveLength(1);
    expect(passReport.waivedDifferences[0]?.waiver?.briefRef).toBe("brief §6.2");
  });

  it("returns BLOCKED_RATE_LIMIT cleanly when export throws OracleBlockedError", async () => {
    const oracle = makeFakeOracle({
      export() {
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                return Promise.reject(new OracleBlockedError("BLOCKED_RATE_LIMIT", "HTTP 429"));
              },
            };
          },
        };
      },
    });
    const report = await runCheckA({
      service: "demo",
      oracle,
      mode: "observe",
      runId: "r5",
    });
    expect(report.verdict).toBe("BLOCKED_RATE_LIMIT");
    expect(report.detail).toContain("429");
  });
});

describe("H5 Mixpanel renderer & oracle probes", () => {
  it("renders track, identify, alias, page, screen, set_profile (/engage), and group (/groups)", () => {
    const now = new Date("2026-12-06T00:00:00.000Z");

    const trackReq = renderMixpanel(
      [
        { kind: "track", name: "Signup", user: "u1", properties: { plan: "pro" } },
        { kind: "identify", user: "u1", anonymousId: "$device:a1" },
        { kind: "alias", user: "u1", previousId: "a1" },
        { kind: "page", user: "u1", properties: { $current_url: "https://example.test" } },
        { kind: "screen", user: "u1", name: "Home" },
      ],
      { key: "tok_fake", now, eventIds: ["id1", "id2", "id3", "id4", "id5"] },
    );
    expect(trackReq.path).toBe("/track");
    const parsed = JSON.parse(bytesToUtf8(trackReq.body ?? new Uint8Array(0))) as {
      event: string;
      properties: Record<string, unknown>;
    }[];
    expect(parsed.map((e) => e.event)).toEqual([
      "Signup",
      "$identify",
      "$create_alias",
      "$mp_web_page_view",
      "$mp_page_view",
    ]);
    expect(parsed[0]?.properties.$insert_id).toBe("id1");
    expect(parsed[1]?.properties.$identified_id).toBe("u1");
    expect(parsed[1]?.properties.$anon_id).toBe("$device:a1");
    expect(parsed[2]?.properties.alias).toBe("u1");

    const engageReq = renderMixpanel(
      [{ kind: "set_profile", user: "u1", traits: { email: "a@example.test" } }],
      { key: "tok_fake", now, eventIds: ["eng-1"] },
    );
    expect(engageReq.path).toBe("/engage");
    const engageBody = JSON.parse(bytesToUtf8(engageReq.body ?? new Uint8Array(0))) as {
      $token: string;
      $distinct_id: string;
      $set: Record<string, unknown>;
    }[];
    expect(engageBody[0]?.$token).toBe("tok_fake");
    expect(engageBody[0]?.$set.email).toBe("a@example.test");

    const groupReq = renderMixpanel(
      [{ kind: "group", user: "u1", groupId: "org_1", traits: { name: "Acme" } }],
      { key: "tok_fake", now, eventIds: ["grp-1"] },
    );
    expect(groupReq.path).toBe("/groups");
  });

  it("refuses sample role in send() and generates all 12 Decision 1 probes without real tokens", async () => {
    const oracle = createMixpanelOracle();
    await expect(oracle.send([], "sample" as unknown as "scratch")).rejects.toThrow(
      /SAFETY REFUSAL/,
    );
    const probes = oracle.probes({ runId: "test-run", now: new Date("2026-12-06T00:00:00.000Z") });
    expect(probes).toHaveLength(12);
    const ids = probes.map((p) => p.id);
    expect(ids).toContain("baseline-seconds");
    expect(ids).toContain("time-float-seconds");
    expect(ids).toContain("time-milliseconds");
    expect(ids).toContain("time-iso-string");
    expect(ids).toContain("time-old-6-days");
    expect(ids).toContain("duplicate-insert-id");
    expect(ids).toContain("unknown-token-verbose");
    expect(ids).toContain("unknown-token-quiet");
    expect(ids).toContain("malformed-json-verbose");
    expect(ids).toContain("empty-distinct-id");
    expect(ids).toContain("identify-event");
  });
});

describe("H6b PostHog oracle probes & CLI verify args", () => {
  it("refuses sample role in send() and rewrites placeholder key to local fake key while keeping unknown key", async () => {
    const oracle = createPostHogOracle();
    await expect(oracle.send([], "sample" as unknown as "scratch")).rejects.toThrow(
      /SAFETY REFUSAL/,
    );
    const probes = oracle.probes({ runId: "ph-test", now: new Date("2026-12-06T00:00:00.000Z") });
    expect(probes).toHaveLength(7);

    const baseline = probes.find((p) => p.id === "baseline-track");
    const unknown = probes.find((p) => p.id === "unknown-write-key");
    if (!baseline || !unknown || !oracle.toLocalHapsuRequest) {
      throw new Error("missing PostHog probes or toLocalHapsuRequest");
    }
    const localBaseline = oracle.toLocalHapsuRequest(baseline);
    const localUnknown = oracle.toLocalHapsuRequest(unknown);
    expect(bytesToUtf8(localBaseline.body ?? new Uint8Array(0))).toContain(
      posthogManifest.wire.fakeKeys.python ?? "",
    );
    expect(bytesToUtf8(localUnknown.body ?? new Uint8Array(0))).toContain(
      "phc_000000000000000000000000000000000000000000",
    );
  });

  it("parses --mode and --out-json in verify args", () => {
    expect(
      parseVerifyArgs([
        "mixpanel",
        "ingest",
        "--level=3",
        "--mode=observe",
        "--out-json",
        "/tmp/x.json",
      ]),
    ).toEqual({
      ok: true,
      service: "mixpanel",
      axis: "ingest",
      level: 3,
      mode: "observe",
      outJson: "/tmp/x.json",
    });
    expect(parseVerifyArgs(["mixpanel", "ingest", "--level=3", "--mode=bogus"]).ok).toBe(false);
  });
});
