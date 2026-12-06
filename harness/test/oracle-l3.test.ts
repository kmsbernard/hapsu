import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeProjectBudget } from "../cli/ledger.ts";
import { parseVerifyArgs } from "../cli/verify.ts";
import {
  bytesToUtf8,
  type CheckAOracleExtension,
  normalizeTimestampToMs,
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
      yield {
        raw: {
          probeId: "p1",
          eventId: "ev-1",
          eventName: "order_placed",
          timestamp: "2026-12-06T00:00:00.000Z",
        },
      };
    },
    summarizeStored(ev) {
      const r = ev.raw as {
        probeId?: string;
        eventId?: string;
        eventName?: string;
        timestamp?: string | number;
      };
      return {
        probeId: r.probeId,
        eventId: r.eventId,
        eventName: r.eventName,
        timestamp: r.timestamp ?? null,
      };
    },
    ...overrides,
  };
}

function makeTempStateDir(): {
  dir: string;
  cleanup: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-l3-test-"));
  const projects = {
    version: 1,
    projects: [
      {
        service: "mixpanel",
        role: "scratch",
        host: "https://api.mixpanel.example.test",
        export_host: "https://data.mixpanel.example.test",
        project_id: "999001",
      },
    ],
  };
  fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify(projects), "utf8");
  const credPath = path.join(dir, "credentials.env");
  fs.writeFileSync(
    credPath,
    [
      "HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN=REAL_SECRET_MP_TOKEN_ABC123",
      "HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_USER=svc_user",
      "HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_SECRET=svc_secret",
    ].join("\n"),
    "utf8",
  );
  fs.chmodSync(credPath, 0o600);
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("H5/H6b shared Check A runner (runCheckA — B1, B2, B3, N3)", () => {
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

  it("blocks when diff mode has no local runner callback", async () => {
    const report = await runCheckA({
      service: "demo",
      oracle: makeFakeOracle(),
      mode: "diff",
      runId: "r-nolocal",
    });
    expect(report.verdict).toBe("BLOCKED_ENV");
  });

  it("returns OBSERVED in observe mode and surfaces unassigned vendor rows (N3)", async () => {
    const oracle = makeFakeOracle({
      async *export() {
        yield { raw: { probeId: "p1", eventId: "ev-1", eventName: "order_placed" } };
        yield { raw: { eventId: "ev-stray", eventName: "stray_event" } };
      },
    });
    const report = await runCheckA({
      service: "demo",
      oracle,
      mode: "observe",
      runId: "r2",
    });
    expect(report.verdict).toBe("OBSERVED");
    expect(report.probes).toHaveLength(1);
    expect(report.probes[0]?.vendorStoredCount).toBe(1);
    expect(report.unassignedVendorRows).toHaveLength(1);
    expect(report.unassignedVendorRows[0]?.eventName).toBe("stray_event");
  });

  it("catches event_id, time, event_name, status_class, and body_acceptance mismatches in diff mode (B1)", async () => {
    const report = await runCheckA({
      service: "demo",
      oracle: makeFakeOracle({
        async send() {
          return [{ status: 200, body: { status: 0, error: "bad" } }];
        },
      }),
      mode: "diff",
      runId: "r-b1",
      runLocalHapsu: async (probe) => ({
        probeId: probe.id,
        status: 200,
        body: { status: 1 },
        events: [
          {
            event_id: "different-id",
            event_name: "wrong_name",
            occurred_at: "1970-01-01T00:00:00.000Z",
          },
        ],
        identityEdges: [],
        rejected: {},
        discarded: {},
      }),
    });
    expect(report.verdict).toBe("FAIL");
    expect(report.comparedDimensions).toContain("event_id");
    expect(report.comparedDimensions).toContain("time");
    expect(report.comparedDimensions).toContain("body_acceptance");
    const dims = report.unwaivedDifferences.map((d) => d.dimension);
    expect(dims).toContain("body_acceptance");
    expect(dims).toContain("event_name");
    expect(dims).toContain("event_id");
    expect(dims).toContain("time");
  });

  it("enforces value-pinned waivers and rejects wildcards or unexpected Hapsu values (B3)", async () => {
    const table = [
      {
        probeId: "p1",
        dimension: "kept_count" as const,
        expectedVendor: 1,
        expectedHapsu: 2,
        reason: "vendor dedup vs hapsu stream-both",
        briefRef: "brief §6.2",
      },
      {
        probeId: "p1",
        dimension: "status_class" as const,
        expectedVendor: 200,
        expectedHapsu: 401,
        reason: "vendor 200 vs hapsu 401",
        briefRef: "brief §6.2",
      },
      // Wildcard row must NEVER match!
      {
        probeId: "*",
        dimension: "kept_count" as const,
        expectedVendor: 1,
        expectedHapsu: 0,
        reason: "forbidden wildcard",
        briefRef: "none",
      },
    ];

    // Exact intended pair (vendor=1, hapsu=2) -> PASS with waiver.
    const passReport = await runCheckA({
      service: "demo",
      oracle: makeFakeOracle({ comparisonTable: table }),
      mode: "diff",
      runId: "r-b3-pass",
      runLocalHapsu: async (probe) => ({
        probeId: probe.id,
        status: 200,
        body: { status: 1 },
        events: [
          { event_id: "ev-1", event_name: "order_placed", occurred_at: "2026-12-06T00:00:00.000Z" },
          { event_id: "ev-1", event_name: "order_placed", occurred_at: "2026-12-06T00:00:00.000Z" },
        ],
        identityEdges: [],
        rejected: {},
        discarded: {},
      }),
    });
    expect(passReport.verdict).toBe("PASS");
    expect(passReport.waivedDifferences).toHaveLength(1);

    // Hapsu emits 0 rows (wrong count!) -> NOT waived -> FAIL (and wildcard row does not save it).
    const zeroRowsReport = await runCheckA({
      service: "demo",
      oracle: makeFakeOracle({ comparisonTable: table }),
      mode: "diff",
      runId: "r-b3-zero",
      runLocalHapsu: async (probe) => ({
        probeId: probe.id,
        status: 200,
        body: { status: 1 },
        events: [],
        identityEdges: [],
        rejected: {},
        discarded: {},
      }),
    });
    expect(zeroRowsReport.verdict).toBe("FAIL");
    expect(zeroRowsReport.unwaivedDifferences.some((d) => d.dimension === "kept_count")).toBe(true);

    // Hapsu returns 500 instead of 401 -> NOT waived -> FAIL!
    const status500Report = await runCheckA({
      service: "demo",
      oracle: makeFakeOracle({ comparisonTable: table }),
      mode: "diff",
      runId: "r-b3-500",
      runLocalHapsu: async (probe) => ({
        probeId: probe.id,
        status: 500,
        body: { error: "internal" },
        events: [
          { event_id: "ev-1", event_name: "order_placed", occurred_at: "2026-12-06T00:00:00.000Z" },
          { event_id: "ev-1", event_name: "order_placed", occurred_at: "2026-12-06T00:00:00.000Z" },
        ],
        identityEdges: [],
        rejected: {},
        discarded: {},
      }),
    });
    expect(status500Report.verdict).toBe("FAIL");
    expect(status500Report.unwaivedDifferences.some((d) => d.dimension === "status_class")).toBe(
      true,
    );
  });

  it("blocks with BLOCKED_ENV when canary baseline probe is missing from export (B2)", async () => {
    const oracle = makeFakeOracle({
      canaryProbeId: "p1",
      async *export() {
        // empty export despite vendor 200 accepted
      },
    });
    const report = await runCheckA({
      service: "demo",
      oracle,
      mode: "observe",
      runId: "r-canary",
    });
    expect(report.verdict).toBe("BLOCKED_ENV");
    expect(report.detail).toContain('canary "p1"');
  });

  it("returns BLOCKED_RATE_LIMIT cleanly when send or export throws OracleBlockedError", async () => {
    const exportBlocked = makeFakeOracle({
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
    const r1 = await runCheckA({
      service: "demo",
      oracle: exportBlocked,
      mode: "observe",
      runId: "r5",
    });
    expect(r1.verdict).toBe("BLOCKED_RATE_LIMIT");

    const sendBlocked = makeFakeOracle({
      async send() {
        throw new OracleBlockedError("BLOCKED_RATE_LIMIT", "ingest 429");
      },
    });
    const r2 = await runCheckA({
      service: "demo",
      oracle: sendBlocked,
      mode: "observe",
      runId: "r6",
    });
    expect(r2.verdict).toBe("BLOCKED_RATE_LIMIT");
  });

  it("normalizes ISO, Unix seconds, and Unix milliseconds timestamps accurately", () => {
    expect(normalizeTimestampToMs("2026-12-06T00:00:00.000Z")).toBe(1796515200000);
    expect(normalizeTimestampToMs(1796515200)).toBe(1796515200000);
    expect(normalizeTimestampToMs(1796515200.5)).toBe(1796515200500);
    expect(normalizeTimestampToMs(1796515200123)).toBe(1796515200123);
    expect(normalizeTimestampToMs(null)).toBeNull();
  });
});

describe("H5 Mixpanel renderer & oracle probes (B2, N1, N8, N10)", () => {
  it("renders track, identify, alias, page, screen, set_profile (/engage), and group (/groups) and rejects mixed batches (N10)", () => {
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

    expect(parsed[2]?.properties).toMatchObject({ distinct_id: "a1", alias: "u1" });
    // Call facts identify the row by its original distinct ID while preserving the SDK alias argument.
    const observedAlias = renderMixpanel(
      [{ kind: "alias", user: "a1", previousId: "a1", properties: { alias: "new-alias" } }],
      { key: "tok_fake", now, eventIds: ["alias-1"] },
    );
    expect(
      JSON.parse(bytesToUtf8(observedAlias.body ?? new Uint8Array(0)))[0].properties,
    ).toMatchObject({ distinct_id: "a1", alias: "new-alias" });

    const engageReq = renderMixpanel(
      [{ kind: "set_profile", user: "u1", traits: { email: "a@example.test" } }],
      { key: "tok_fake", now, eventIds: ["eng-1"] },
    );
    expect(engageReq.path).toBe("/engage");

    const groupReq = renderMixpanel(
      [{ kind: "group", user: "u1", groupId: "org_1", traits: { name: "Acme" } }],
      { key: "tok_fake", now, eventIds: ["grp-1"] },
    );
    expect(groupReq.path).toBe("/groups");

    // N10: mixed endpoints must throw!
    expect(() =>
      renderMixpanel(
        [
          { kind: "track", name: "A", user: "u1" },
          { kind: "set_profile", user: "u1" },
        ],
        { key: "tok_fake", now, eventIds: ["1", "2"] },
      ),
    ).toThrow(/cannot mix/);
    expect(() =>
      renderMixpanel(
        [
          { kind: "set_profile", user: "u1" },
          { kind: "track", name: "A", user: "u1" },
        ],
        { key: "tok_fake", now, eventIds: ["1", "2"] },
      ),
    ).toThrow(/cannot mix/);
  });

  it("refuses sample role, generates all 12 Decision 1 probes without real tokens, substitutes+redacts in send(), and blocks on 503/401/full-budget", async () => {
    const oracle = createMixpanelOracle({ pollDelaysMs: [0, 0] });
    await expect(oracle.send([], "sample" as unknown as "scratch")).rejects.toThrow(
      /SAFETY REFUSAL/,
    );
    const probes = oracle.probes({ runId: "test-run", now: new Date("2026-12-06T00:00:00.000Z") });
    expect(probes.map((p) => p.id)).toEqual([
      "baseline-seconds",
      "time-float-seconds",
      "time-milliseconds",
      "time-iso-string",
      "time-old-6-days",
      "time-future-1-hour",
      "duplicate-insert-id",
      "unknown-token-verbose",
      "unknown-token-quiet",
      "malformed-json-verbose",
      "empty-distinct-id",
      "identify-event",
    ]);
    for (const p of probes) {
      const body = bytesToUtf8(p.request.body ?? new Uint8Array(0));
      expect(body).not.toContain("REAL_SECRET_MP_TOKEN_ABC123");
    }

    const tmp = makeTempStateDir();
    const prevEnv = process.env.HAPSU_HARNESS_STATE_DIR;
    process.env.HAPSU_HARNESS_STATE_DIR = tmp.dir;
    try {
      // 1. Token substitution + redaction + all-503 export -> BLOCKED_ENV (B2)
      const sentBodies: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const u = String(url);
        if (u.includes("/track")) {
          sentBodies.push(String(init?.body ?? ""));
          return new Response(JSON.stringify({ status: 1, echo: "REAL_SECRET_MP_TOKEN_ABC123" }), {
            status: 200,
          });
        }
        return new Response("upstream down", { status: 503 });
      });

      const progressLog: string[] = [];
      const report503 = await runCheckA({
        service: "mixpanel",
        oracle,
        mode: "observe",
        runId: "mp-503",
        onProgress: (msg) => {
          progressLog.push(msg);
        },
      });
      expect(report503.verdict).toBe("BLOCKED_ENV");
      expect(progressLog.some((m) => m.includes("preflight"))).toBe(true);
      expect(progressLog.some((m) => m.includes("sending"))).toBe(true);
      expect(progressLog.some((m) => m.includes("read-back export"))).toBe(true);
      expect(sentBodies[0]).toContain("REAL_SECRET_MP_TOKEN_ABC123");
      expect(sentBodies[7]).toContain("00000000000000000000000000000000");

      // Confirm send() scrubs real token from response bodies
      const firstProbe = probes[0];
      if (!firstProbe) throw new Error("missing first probe");
      const sendRes = await oracle.send([firstProbe.request], "scratch");
      expect(JSON.stringify(sendRes[0]?.body)).not.toContain("REAL_SECRET_MP_TOKEN_ABC123");
      expect(JSON.stringify(sendRes[0]?.body)).toContain("<REDACTED>");

      // 2. 401 on export -> BLOCKED_CREDENTIALS (B2)
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
        if (String(url).includes("/track")) {
          return new Response(JSON.stringify({ status: 1 }), { status: 200 });
        }
        return new Response("unauthorized", { status: 401 });
      });
      const report401 = await runCheckA({
        service: "mixpanel",
        oracle,
        mode: "observe",
        runId: "mp-401",
      });
      expect(report401.verdict).toBe("BLOCKED_CREDENTIALS");

      // 3. Exhausted budget -> preflight blocks with BLOCKED_RATE_LIMIT BEFORE sending (N1)
      for (let i = 0; i < 55; i++) {
        consumeProjectBudget({
          stateDir: tmp.dir,
          service: "mixpanel",
          role: "scratch",
          limitPerHour: 55,
          op: `fill-${i}`,
        });
      }
      let fetchCalled = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        fetchCalled = true;
        return new Response("ok", { status: 200 });
      });
      const reportBudget = await runCheckA({
        service: "mixpanel",
        oracle,
        mode: "observe",
        runId: "mp-budget",
      });
      expect(reportBudget.verdict).toBe("BLOCKED_RATE_LIMIT");
      expect(fetchCalled).toBe(false);
    } finally {
      if (prevEnv === undefined) delete process.env.HAPSU_HARNESS_STATE_DIR;
      else process.env.HAPSU_HARNESS_STATE_DIR = prevEnv;
      tmp.cleanup();
    }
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
    const pyFakeKey = posthogManifest.wire.fakeKeys.python;
    expect(pyFakeKey).toBeTruthy();
    if (!baseline || !unknown || !oracle.toLocalHapsuRequest || !pyFakeKey) {
      throw new Error("missing PostHog probes, fake key, or toLocalHapsuRequest");
    }
    const localBaseline = oracle.toLocalHapsuRequest(baseline);
    const localUnknown = oracle.toLocalHapsuRequest(unknown);
    expect(bytesToUtf8(localBaseline.body ?? new Uint8Array(0))).toContain(pyFakeKey);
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
