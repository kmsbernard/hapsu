// spec: 6.2.common.6
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseContractArgs, rewritePep723PackagePin } from "../../apps/ingest/contract/run.ts";
import { parseWebRecorderArgs } from "../../harness/recorders/web/helpers.mjs";
import {
  buildSnapshotFromFixtureDir,
  driftExitCode,
  evaluateSdkDrift,
  fetchLatestRegistryVersion,
  parseDriftArgs,
  runDrift,
} from "../cli/drift.ts";
import {
  buildScratchRecordPlan,
  collectFormat2FixtureFiles,
  loadFaultOutcomesFromPaths,
  recordScratchAndBuildSnapshots,
  replayFixtureDirThroughWorker,
  type WorkerReplayResult,
} from "../cli/drift-scratch.ts";
import {
  checkScenarioCoverageAlignment,
  classifyRetryAttempts,
  compareRecordingsNormalized,
  driftNeedsIssue,
  formatDriftMarkdown,
  type NormalizedRecordingSnapshot,
  normalizeFaultScenarios,
  type ProtocolHarness,
} from "../core/index.ts";
import { posthogManifest, revenuecatManifest, segmentManifest } from "../protocols/index.ts";
import { BUILTIN_RUNTIMES } from "../runtimes/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function baseSnapshot(
  overrides?: Partial<NormalizedRecordingSnapshot>,
): NormalizedRecordingSnapshot {
  return {
    requests: [
      {
        method: "POST",
        path: "/v1/batch",
        routeKind: "ingest",
        status: 200,
        headers: {
          "content-type": "application/json",
          "user-agent": "analytics-python/2.3.3",
          date: "Sat, 05 Dec 2026 12:00:00 GMT",
          "content-length": "412",
        },
        callType: "track",
        json: {
          sentAt: "2026-12-05T12:00:00.000Z",
          batch: [
            {
              type: "track",
              event: "Order Completed",
              messageId: "11111111-1111-4111-8111-111111111111",
              anonymousId: "anon-aaa-111",
              timestamp: "2026-12-05T11:59:59.000Z",
              context: {
                library: { name: "analytics-python", version: "2.3.3" },
                sessionId: "sess-111",
              },
              properties: { amount: 42 },
            },
          ],
        },
      },
    ],
    rows: [
      {
        callType: "track",
        event_kind: "track",
        platform: "server",
        time_basis: "client",
        distinct_id_kind: "anonymous_id",
        context: { library: { name: "analytics-python", version: "2.3.3" } },
      },
    ],
    rejectedCount: 0,
    faults: [
      {
        faultId: "429-retry-after",
        attemptClass: "retried",
        delivered: true,
        retryAfterHonored: true,
      },
      {
        faultId: "400-bad-request",
        attemptClass: "single",
        delivered: false,
        retryAfterHonored: null,
      },
    ],
    ...overrides,
  };
}

describe("H7 normalized SDK drift comparison (§11)", () => {
  it("returns COMPATIBLE when only volatile values (UUIDs, timestamps, versions, session/anon IDs, headers) differ", () => {
    const committed = baseSnapshot();
    const candidate = baseSnapshot({
      requests: [
        {
          method: "POST",
          path: "/v1/batch",
          routeKind: "ingest",
          status: 200,
          headers: {
            "content-type": "application/json",
            "user-agent": "analytics-python/2.4.0",
            date: "Mon, 14 Dec 2026 06:23:00 GMT",
            "content-length": "428",
            "x-request-id": "req-different-uuid",
          },
          callType: "track",
          json: {
            sentAt: "2026-12-14T06:23:01.456Z",
            batch: [
              {
                type: "track",
                event: "Order Completed",
                messageId: "99999999-9999-4999-8999-999999999999",
                anonymousId: "anon-zzz-999",
                timestamp: "2026-12-14T06:23:00.123Z",
                context: {
                  library: { name: "analytics-python", version: "2.4.0" },
                  sessionId: "sess-999",
                },
                properties: { amount: 99 },
              },
            ],
          },
        },
      ],
      rows: [
        {
          callType: "track",
          event_kind: "track",
          platform: "server",
          time_basis: "client",
          distinct_id_kind: "anonymous_id",
          context: { library: { name: "analytics-python", version: "2.4.0" } },
        },
      ],
    });

    const cmp = compareRecordingsNormalized(committed, candidate);
    expect(cmp.verdict).toBe("COMPATIBLE");
    expect(cmp.diffs).toEqual([]);
    expect(classifyRetryAttempts(1, true)).toBe("single");
    expect(classifyRetryAttempts(3, true)).toBe("retried");
    expect(classifyRetryAttempts(3, false)).toBe("exhausted");
  });

  it("returns COMPATIBLE_WITH_ADDITIONS for additive JSON key paths and headers when rows & routes stay identical", () => {
    const committed = baseSnapshot();
    const firstReq = committed.requests[0];
    if (!firstReq) throw new Error("expected request");
    const candidate = baseSnapshot({
      requests: [
        {
          ...firstReq,
          headers: { ...firstReq.headers, "x-sdk-retry-attempt": "0" },
          json: {
            ...(firstReq.json as Record<string, unknown>),
            sdk_meta: { transport: "https" },
          },
        },
      ],
    });
    const cmp = compareRecordingsNormalized(committed, candidate);
    expect(cmp.verdict).toBe("COMPATIBLE_WITH_ADDITIONS");
    expect(cmp.diffs.every((d) => d.severity === "addition")).toBe(true);
  });

  it("returns NEEDS_REVIEW on unknown requests, canonical column changes, context key changes, or retry class changes", () => {
    const committed = baseSnapshot();

    // Unknown request
    const withUnknown = baseSnapshot({
      requests: [
        ...committed.requests,
        {
          method: "GET",
          path: "/v1/new-config-endpoint",
          routeKind: "unknown",
          status: 404,
          headers: {},
        },
      ],
    });
    expect(compareRecordingsNormalized(committed, withUnknown).verdict).toBe("NEEDS_REVIEW");

    // Canonical column (`time_basis`) changed
    const firstRow = committed.rows[0];
    if (!firstRow) throw new Error("expected row");
    const changedTimeBasis = baseSnapshot({
      rows: [{ ...firstRow, time_basis: "received" }],
    });
    expect(compareRecordingsNormalized(committed, changedTimeBasis).verdict).toBe("NEEDS_REVIEW");

    // Context key path changed
    const changedContext = baseSnapshot({
      rows: [
        {
          ...firstRow,
          context: {
            library: { name: "analytics-python", version: "2.4.0" },
            os: { name: "Linux" },
          },
        },
      ],
    });
    expect(compareRecordingsNormalized(committed, changedContext).verdict).toBe("NEEDS_REVIEW");

    // Retry-After honored changed
    const changedRetry = baseSnapshot({
      faults: [
        {
          faultId: "429-retry-after",
          attemptClass: "retried",
          delivered: true,
          retryAfterHonored: false,
        },
        {
          faultId: "400-bad-request",
          attemptClass: "single",
          delivered: false,
          retryAfterHonored: null,
        },
      ],
    });
    expect(compareRecordingsNormalized(committed, changedRetry).verdict).toBe("NEEDS_REVIEW");
  });

  it("returns BROKEN when requests are rejected, rows are lost, key types change incompatibly, or a fault drops delivery", () => {
    const committed = baseSnapshot();
    const firstReq = committed.requests[0];
    if (!firstReq) throw new Error("expected request");

    // Rejected ingest request
    const rejected = baseSnapshot({
      requests: [{ ...firstReq, status: 400 }],
    });
    expect(compareRecordingsNormalized(committed, rejected).verdict).toBe("BROKEN");

    // Lost row
    const lostRows = baseSnapshot({ rows: [] });
    expect(compareRecordingsNormalized(committed, lostRows).verdict).toBe("BROKEN");

    // Incompatible JSON value type change (`amount`: number -> string)
    const badType = baseSnapshot({
      requests: [
        {
          ...firstReq,
          json: {
            sentAt: "2026-12-05T12:00:00.000Z",
            batch: [
              {
                type: "track",
                event: "Order Completed",
                messageId: "m1",
                anonymousId: "a1",
                timestamp: "2026-12-05T11:59:59.000Z",
                context: { library: { name: "x", version: "1.0" }, sessionId: "s" },
                properties: { amount: "42" },
              },
            ],
          },
        },
      ],
    });
    expect(compareRecordingsNormalized(committed, badType).verdict).toBe("BROKEN");

    // Faults snapshot compared with itself must stay COMPATIBLE (B1).
    const faultsSnap = baseSnapshot({
      requests: [...committed.requests, { ...firstReq, status: 429 }],
    });
    expect(compareRecordingsNormalized(faultsSnap, faultsSnap).verdict).toBe("COMPATIBLE");

    // Semantic header value change (`content-type` or `content-encoding`) -> NEEDS_REVIEW (N20).
    const changedCt = baseSnapshot({
      requests: [{ ...firstReq, headers: { ...firstReq.headers, "content-type": "text/plain" } }],
    });
    expect(compareRecordingsNormalized(committed, changedCt).verdict).toBe("NEEDS_REVIEW");

    const addedGzip = baseSnapshot({
      requests: [{ ...firstReq, headers: { ...firstReq.headers, "content-encoding": "gzip" } }],
    });
    expect(compareRecordingsNormalized(committed, addedGzip).verdict).toBe("NEEDS_REVIEW");

    // Inflated row count -> NEEDS_REVIEW (N20).
    const firstRow = committed.rows[0];
    if (!firstRow) throw new Error("expected row");
    const inflatedRows = baseSnapshot({ rows: [firstRow, firstRow, firstRow] });
    expect(compareRecordingsNormalized(committed, inflatedRows).verdict).toBe("NEEDS_REVIEW");

    // Delivered fault regressed to dropped
    const faultDropped = baseSnapshot({
      faults: [
        {
          faultId: "429-retry-after",
          attemptClass: "exhausted",
          delivered: false,
          retryAfterHonored: false,
        },
        {
          faultId: "400-bad-request",
          attemptClass: "single",
          delivered: false,
          retryAfterHonored: null,
        },
      ],
    });
    expect(compareRecordingsNormalized(committed, faultDropped).verdict).toBe("BROKEN");
  });
});

describe("H7 registry lookup, sender verdicts & Decision 5 issue policy", () => {
  const fakeManifest = {
    protocol: "synthetic-proto",
    wire: {} as ProtocolHarness["wire"],
    senders: [
      {
        id: "python",
        kind: "sdk",
        class: "server",
        runtime: "python-uv",
        package: "pkg-py",
        version: "1.0.0",
        reportsAs: ["py"],
        automated: true,
        transport: "http",
        steps: ["track"],
      },
      {
        id: "web",
        kind: "sdk",
        class: "client",
        runtime: "web-playwright",
        package: "pkg-web",
        version: "2.0.0",
        reportsAs: ["web"],
        automated: true,
        transport: "http",
        steps: ["track"],
      },
      {
        id: "rn-ios",
        kind: "sdk",
        class: "client",
        runtime: "rn-expo",
        package: "pkg-rn",
        version: "3.0.0",
        reportsAs: ["rn"],
        automated: false,
        transport: "http",
        steps: ["track"],
      },
      {
        id: "webhook",
        kind: "vendor",
        class: "server",
        runtime: "vendor-webhook",
        version: "1.0",
        reportsAs: ["wh"],
        automated: false,
        transport: "http",
        steps: ["track"],
      },
    ],
  } satisfies ProtocolHarness;

  it("produces NO_NEW_VERSION, COMPATIBLE_WITH_ADDITIONS, NATIVE_UPDATE_DUE, and NOT_MONITORED with amendment 15 issue policy", async () => {
    const stubFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("pypi.org/pypi/pkg-py/json")) {
        return new Response(JSON.stringify({ info: { version: "1.0.0" } }), { status: 200 });
      }
      if (url.includes("registry.npmjs.org/pkg-web/latest")) {
        return new Response(JSON.stringify({ version: "2.1.0" }), { status: 200 });
      }
      if (url.includes("registry.npmjs.org/pkg-rn/latest")) {
        return new Response(JSON.stringify({ version: "3.2.0" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const report = await evaluateSdkDrift({
      protocols: [fakeManifest],
      runtimes: BUILTIN_RUNTIMES,
      fetchImpl: stubFetch,
      now: () => new Date("2026-12-06T06:23:00.000Z"),
      recordAndSnapshot: async () => {
        const committed = baseSnapshot();
        const firstReq = committed.requests[0];
        if (!firstReq) throw new Error("expected request");
        const candidate = baseSnapshot({
          requests: [
            {
              ...firstReq,
              json: { ...(firstReq.json as Record<string, unknown>), extra_flag: true },
            },
          ],
        });
        return { committed, candidate };
      },
    });

    const bySender = Object.fromEntries(report.results.map((r) => [r.sender, r.verdict]));
    expect(bySender).toEqual({
      python: "NO_NEW_VERSION",
      web: "COMPATIBLE_WITH_ADDITIONS",
      "rn-ios": "NATIVE_UPDATE_DUE",
      webhook: "NOT_MONITORED",
    });
    // Amendment 15: NATIVE_UPDATE_DUE opens the sdk-drift issue, while NO_NEW_VERSION,
    // COMPATIBLE_WITH_ADDITIONS, and NOT_MONITORED stay quiet.
    expect(report.needsIssue).toBe(true);
    expect(driftNeedsIssue(report.results.filter((r) => r.verdict !== "NATIVE_UPDATE_DUE"))).toBe(
      false,
    );
    expect(formatDriftMarkdown(report)).toContain("COMPATIBLE_WITH_ADDITIONS");
    expect(formatDriftMarkdown(report)).toContain("`NATIVE_UPDATE_DUE`");
  });

  it("sets needsIssue=true on UPDATE_AVAILABLE, NATIVE_UPDATE_DUE, NEEDS_REVIEW, or BROKEN and parses CLI flags strictly", async () => {
    expect(
      driftNeedsIssue([
        {
          protocol: "p",
          sender: "web",
          runtime: "web-playwright",
          pinnedVersion: "1.0.0",
          latestVersion: "2.0.0",
          verdict: "BROKEN",
          detail: "broken",
          diffs: [],
        },
      ]),
    ).toBe(true);

    const reg = await fetchLatestRegistryVersion(
      "pypi",
      "pkg-fail",
      async () => new Response("", { status: 503 }),
    );
    expect(reg.ok).toBe(false);

    // Version-only update -> UPDATE_AVAILABLE (opens an issue, amendment 14). Registry outage -> CHECK_ERROR (non-issue).
    const versionOnly = await evaluateSdkDrift({
      protocols: [fakeManifest],
      runtimes: BUILTIN_RUNTIMES,
      checkVersionsOnly: true,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("pkg-py")) return new Response("", { status: 503 });
        if (url.includes("pkg-web")) {
          return new Response(JSON.stringify({ version: "2.1.0" }), { status: 200 });
        }
        return new Response(JSON.stringify({ version: "3.0.0" }), { status: 200 });
      },
    });
    const voBySender = Object.fromEntries(versionOnly.results.map((r) => [r.sender, r.verdict]));
    expect(voBySender.python).toBe("CHECK_ERROR");
    expect(voBySender.web).toBe("UPDATE_AVAILABLE");
    expect(versionOnly.needsIssue).toBe(true);
    expect(
      driftNeedsIssue([
        {
          protocol: "p",
          sender: "web",
          runtime: "web-playwright",
          pinnedVersion: "1.0.0",
          latestVersion: "2.0.0",
          verdict: "UPDATE_AVAILABLE",
          detail: "update",
          diffs: [],
        },
      ]),
    ).toBe(true);
    expect(
      driftNeedsIssue([
        {
          protocol: "p",
          sender: "rn-ios",
          runtime: "rn-expo",
          pinnedVersion: "3.0.0",
          latestVersion: "3.2.0",
          verdict: "NATIVE_UPDATE_DUE",
          detail: "native update due",
          diffs: [],
        },
      ]),
    ).toBe(true);
    expect(
      driftNeedsIssue([
        {
          protocol: "p",
          sender: "python",
          runtime: "python-uv",
          pinnedVersion: "1.0.0",
          latestVersion: null,
          verdict: "CHECK_ERROR",
          detail: "registry",
          diffs: [],
        },
      ]),
    ).toBe(false);

    // Real Format 2 fixture directory snapshots build cleanly and compare COMPATIBLE with themselves (B1).
    const rcFixturesDir = path.resolve(
      import.meta.dirname,
      "../../fixtures/revenuecat/webhook/1.0/constructed",
    );
    const rcSnap = await buildSnapshotFromFixtureDir(revenuecatManifest, rcFixturesDir);
    expect(rcSnap.requests.length).toBeGreaterThan(0);
    expect(rcSnap.rows.length).toBeGreaterThan(0);
    expect(compareRecordingsNormalized(rcSnap, rcSnap).verdict).toBe("COMPATIBLE");

    // Migrated Segment & PostHog web Format 2 directories ignore *.meta.json and compare COMPATIBLE
    // with canonical journey scenario slugs (matching harness/recorders/web/record.mjs).
    const segWebDir = path.resolve(
      import.meta.dirname,
      "../../fixtures/segment/web/1.84.4/recorded",
    );
    const segWebSnap = await buildSnapshotFromFixtureDir(segmentManifest, segWebDir);
    expect(segWebSnap.requests.length).toBe(114);
    expect(
      segWebSnap.requests.every((r) => typeof r.callType === "string" && !r.callType.includes("/")),
    ).toBe(true);
    expect(compareRecordingsNormalized(segWebSnap, segWebSnap).verdict).toBe("COMPATIBLE");

    // A pinned version directory also holds side recording sets (#252) that a scratch
    // re-recording never produces; drift reads only the journey set beside them.
    const segPinDir = path.resolve(import.meta.dirname, "../../fixtures/segment/web/1.84.4");
    expect(fs.existsSync(path.join(segPinDir, "recorded-no-storage"))).toBe(true);
    const segPinFiles = collectFormat2FixtureFiles(segPinDir);
    expect(segPinFiles.length).toBeGreaterThan(0);
    expect(
      segPinFiles.every((f) => path.basename(path.dirname(f)) === "recorded"),
      "side recording sets are skipped",
    ).toBe(true);

    // Per-call-type regression (§11): removing `context.page.url` from Segment desktop track calls
    // while retaining it on page/identify/group calls in the same journey MUST report BROKEN.
    const tmpMut = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-per-call-"));
    try {
      for (const name of fs.readdirSync(segWebDir)) {
        const src = path.join(segWebDir, name);
        const dst = path.join(tmpMut, name);
        if (
          name.startsWith("segment-desktop-") &&
          name.endsWith(".json") &&
          !name.endsWith(".rows.json")
        ) {
          const f2 = JSON.parse(fs.readFileSync(src, "utf8")) as {
            request: {
              path: string;
              method: string;
              body_text: string | null;
              body_base64: string;
            };
          };
          if (f2.request.method === "POST" && f2.request.path === "/v1/t" && f2.request.body_text) {
            const payload = JSON.parse(f2.request.body_text) as {
              context?: { page?: Record<string, unknown> };
            };
            if (payload.context?.page) delete payload.context.page.url;
            const nextText = JSON.stringify(payload);
            f2.request.body_text = nextText;
            f2.request.body_base64 = Buffer.from(nextText, "utf8").toString("base64");
          }
          fs.writeFileSync(dst, `${JSON.stringify(f2, null, 2)}\n`);
        } else {
          fs.copyFileSync(src, dst);
        }
      }
      const mutatedSnap = await buildSnapshotFromFixtureDir(segmentManifest, tmpMut);
      const mutCmp = compareRecordingsNormalized(segWebSnap, mutatedSnap);
      expect(mutCmp.verdict).toBe("BROKEN");
      expect(
        mutCmp.diffs.some(
          (d) =>
            d.category === "json_key" &&
            d.severity === "breaking" &&
            d.detail.includes("segment-desktop:track") &&
            d.detail.includes("context.page.url"),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpMut, { recursive: true, force: true });
    }

    // Mixed-batch regressions (§11):
    // 1. Losing `context.library.name` on `track` alone inside a mixed batch
    //    must report BROKEN on `all-call-types:track`.
    // 2. Splitting the same batch into separate 1-event batch requests
    //    must report COMPATIBLE (0 diffs).
    const segPyFile = path.resolve(
      import.meta.dirname,
      "../../fixtures/segment/python/2.4.0/recorded/all-call-types-01.json",
    );
    const tmpBasePy = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-py-base-"));
    const tmpLossPy = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-py-loss-"));
    const tmpSplitPy = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-py-split-"));
    try {
      const origRaw = JSON.parse(fs.readFileSync(segPyFile, "utf8")) as {
        scenario: string;
        seq: number;
        request: { body_text: string; body_base64: string };
      };
      fs.writeFileSync(
        path.join(tmpBasePy, "all-call-types-01.json"),
        `${JSON.stringify(origRaw, null, 2)}\n`,
      );

      const origBody = JSON.parse(origRaw.request.body_text) as {
        batch: { type: string; context?: { library?: Record<string, unknown> } }[];
      };

      // Case 1: drop context.library.name on track ONLY.
      const lossBody = JSON.parse(origRaw.request.body_text) as typeof origBody;
      for (const ev of lossBody.batch) {
        if (ev.type === "track" && ev.context?.library) {
          delete ev.context.library.name;
        }
      }
      const lossText = JSON.stringify(lossBody);
      fs.writeFileSync(
        path.join(tmpLossPy, "all-call-types-01.json"),
        `${JSON.stringify(
          {
            ...origRaw,
            request: {
              ...origRaw.request,
              body_text: lossText,
              body_base64: Buffer.from(lossText, "utf8").toString("base64"),
            },
          },
          null,
          2,
        )}\n`,
      );

      // Case 2: split the single multi-event batch into separate 1-event batches (same scenario).
      for (let i = 0; i < origBody.batch.length; i++) {
        const splitBody = { ...origBody, batch: [origBody.batch[i]] };
        const splitText = JSON.stringify(splitBody);
        fs.writeFileSync(
          path.join(tmpSplitPy, `all-call-types-${String(i + 1).padStart(2, "0")}.json`),
          `${JSON.stringify(
            {
              ...origRaw,
              seq: i + 1,
              request: {
                ...origRaw.request,
                body_text: splitText,
                body_base64: Buffer.from(splitText, "utf8").toString("base64"),
              },
            },
            null,
            2,
          )}\n`,
        );
      }

      const pyBaseSnap = await buildSnapshotFromFixtureDir(segmentManifest, tmpBasePy);
      const pyLossSnap = await buildSnapshotFromFixtureDir(segmentManifest, tmpLossPy);
      const pySplitSnap = await buildSnapshotFromFixtureDir(segmentManifest, tmpSplitPy);

      const lossCmp = compareRecordingsNormalized(pyBaseSnap, pyLossSnap);
      expect(lossCmp.verdict).toBe("BROKEN");
      expect(
        lossCmp.diffs.some(
          (d) =>
            d.category === "json_key" &&
            d.severity === "breaking" &&
            d.detail.includes("all-call-types:track") &&
            d.detail.includes("context.library.name"),
        ),
      ).toBe(true);

      const splitCmp = compareRecordingsNormalized(pyBaseSnap, pySplitSnap);
      expect(splitCmp.verdict).toBe("COMPATIBLE");
      expect(splitCmp.diffs).toEqual([]);

      // Case 3: HTTP rejection counting must count actual requests (1 failed 3-event batch ->
      // 2 failed 1-event batches must report BROKEN even though total logical events match).
      const tmpRejBase = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-rej-base-"));
      const tmpRejCand = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-rej-cand-"));
      try {
        const ev0 = origBody.batch[0];
        const ev1 = origBody.batch[1];
        const writeBatch = (dir: string, name: string, status: number, items: unknown[]) => {
          const text = JSON.stringify({ ...origBody, batch: items });
          fs.writeFileSync(
            path.join(dir, name),
            `${JSON.stringify(
              {
                ...origRaw,
                request: {
                  ...origRaw.request,
                  body_text: text,
                  body_base64: Buffer.from(text, "utf8").toString("base64"),
                },
                response: {
                  status,
                  body: status >= 400 ? { error: "unavailable" } : { success: true },
                },
              },
              null,
              2,
            )}\n`,
          );
        };
        // Baseline: 1 failed 503 batch (3 events) + 1 ok 200 batch (2 events)
        writeBatch(tmpRejBase, "batch-01.json", 503, [ev0, ev1, ev1]);
        writeBatch(tmpRejBase, "batch-02.json", 200, [ev0, ev1]);
        // Candidate: 2 failed 503 batches (1 event each) + 1 ok 200 batch (3 events)
        writeBatch(tmpRejCand, "batch-01.json", 503, [ev0]);
        writeBatch(tmpRejCand, "batch-02.json", 503, [ev1]);
        writeBatch(tmpRejCand, "batch-03.json", 200, [ev0, ev1, ev1]);

        const rejBaseSnap = await buildSnapshotFromFixtureDir(segmentManifest, tmpRejBase);
        const rejCandSnap = await buildSnapshotFromFixtureDir(segmentManifest, tmpRejCand);
        expect(rejBaseSnap.requests).toHaveLength(2);
        expect(rejCandSnap.requests).toHaveLength(3);
        const rejCmp = compareRecordingsNormalized(rejBaseSnap, rejCandSnap);
        expect(rejCmp.verdict).toBe("BROKEN");
        expect(
          rejCmp.diffs.some(
            (d) =>
              d.category === "rejected_or_lost" &&
              d.severity === "breaking" &&
              d.detail.includes("1 -> 2"),
          ),
        ).toBe(true);
      } finally {
        fs.rmSync(tmpRejBase, { recursive: true, force: true });
        fs.rmSync(tmpRejCand, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpBasePy, { recursive: true, force: true });
      fs.rmSync(tmpLossPy, { recursive: true, force: true });
      fs.rmSync(tmpSplitPy, { recursive: true, force: true });
    }

    const phWebDir = path.resolve(
      import.meta.dirname,
      "../../fixtures/posthog/web/1.455.4/recorded",
    );
    const phWebSnap = await buildSnapshotFromFixtureDir(posthogManifest, phWebDir);
    expect(phWebSnap.requests.length).toBe(116);
    expect(
      phWebSnap.requests.every((r) => typeof r.callType === "string" && !r.callType.includes("/")),
    ).toBe(true);
    expect(compareRecordingsNormalized(phWebSnap, phWebSnap).verdict).toBe("COMPATIBLE");

    // Empty/missing snapshots must return CHECK_ERROR, NEVER COMPATIBLE (B4).
    const emptyCompare = await evaluateSdkDrift({
      protocols: [fakeManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "web",
      fetchImpl: async () => new Response(JSON.stringify({ version: "2.1.0" }), { status: 200 }),
      recordAndSnapshot: async () => ({
        committed: { requests: [], rows: [], rejectedCount: 0 },
        candidate: { requests: [], rows: [], rejectedCount: 0 },
        committedLabel: "/missing/committed",
        candidateLabel: "/missing/candidate",
      }),
    });
    expect(emptyCompare.results[0]?.verdict).toBe("CHECK_ERROR");
    expect(emptyCompare.results[0]?.detail).toContain("/missing/candidate");
    expect(emptyCompare.needsIssue).toBe(false);

    expect(
      parseDriftArgs([
        "--protocol",
        "p",
        "--sender",
        "web",
        "--candidate-dir",
        "/tmp/cand",
        "--check-versions-only",
        "--json",
      ]),
    ).toEqual({
      ok: true,
      protocol: "p",
      sender: "web",
      candidateDir: "/tmp/cand",
      checkVersionsOnly: true,
      json: true,
      markdown: false,
    });
    // --candidate-dir without both --protocol and --sender is rejected (B4).
    expect(parseDriftArgs(["--candidate-dir", "/tmp/cand"]).ok).toBe(false);
    expect(parseDriftArgs(["--protocol", "p", "--candidate-dir", "/tmp/cand"]).ok).toBe(false);
    expect(parseDriftArgs(["--bogus"]).ok).toBe(false);

    // Intentionally pinned legacy senders report NOT_MONITORED without hitting any registry.
    let legacyFetchCalled = false;
    const legacyReport = await evaluateSdkDrift({
      protocols: [segmentManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-legacy",
      checkVersionsOnly: true,
      fetchImpl: async () => {
        legacyFetchCalled = true;
        return new Response("unexpected", { status: 500 });
      },
    });
    expect(legacyFetchCalled).toBe(false);
    expect(legacyReport.results).toHaveLength(1);
    expect(legacyReport.results[0]?.verdict).toBe("NOT_MONITORED");
    expect(legacyReport.results[0]?.detail).toContain("Pinned legacy sender");
    expect(legacyReport.needsIssue).toBe(false);
  });
});

describe("H7 scratch re-recording, scenario-coverage alignment & fault/Worker replay (#76)", () => {
  it("detects baseline vs candidate scenario-coverage misalignment (missing -> BROKEN, extra -> NEEDS_REVIEW)", () => {
    const base = baseSnapshot({
      scenarios: ["scenario-a", "scenario-b"],
    });
    const aligned = baseSnapshot({
      scenarios: ["scenario-a", "scenario-b"],
    });
    const missing = baseSnapshot({
      scenarios: ["scenario-a"],
    });
    const extra = baseSnapshot({
      scenarios: ["scenario-a", "scenario-b", "scenario-c"],
    });

    expect(checkScenarioCoverageAlignment(base, aligned)).toEqual({
      aligned: true,
      baselineScenarios: ["scenario-a", "scenario-b"],
      candidateScenarios: ["scenario-a", "scenario-b"],
      sharedScenarios: ["scenario-a", "scenario-b"],
      missingInCandidate: [],
      extraInCandidate: [],
      baselineCoverageRatio: 1,
    });
    expect(compareRecordingsNormalized(base, aligned).verdict).toBe("COMPATIBLE");

    const missingAlign = checkScenarioCoverageAlignment(base, missing);
    expect(missingAlign.aligned).toBe(false);
    expect(missingAlign.missingInCandidate).toEqual(["scenario-b"]);
    expect(missingAlign.baselineCoverageRatio).toBe(0.5);
    const missingCmp = compareRecordingsNormalized(base, missing);
    expect(missingCmp.verdict).toBe("BROKEN");
    expect(
      missingCmp.diffs.some(
        (d) =>
          d.category === "scenario_coverage" &&
          d.severity === "breaking" &&
          d.detail.includes("scenario-b"),
      ),
    ).toBe(true);

    const extraCmp = compareRecordingsNormalized(base, extra);
    expect(extraCmp.verdict).toBe("NEEDS_REVIEW");
    expect(
      extraCmp.diffs.some(
        (d) =>
          d.category === "scenario_coverage" &&
          d.severity === "review" &&
          d.detail.includes("scenario-c"),
      ),
    ).toBe(true);
  });

  it("normalizes fault outcomes from all committed Python/Node/web contract reports and flags regressions", () => {
    const resultFiles = [
      "apps/ingest/contract/results/segment-analytics-python-2.4.0.json",
      "apps/ingest/contract/results/posthog-7.91.4.json",
      "apps/ingest/contract/results/posthog-8.15.2.json",
      "apps/ingest/contract/results/mixpanel-5.6.0.json",
      "apps/ingest/contract/results/posthog-node-6.8.3.json",
    ];
    for (const rel of resultFiles) {
      const parsed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8")) as unknown;
      const outcomes = normalizeFaultScenarios(parsed);
      expect(outcomes.length, rel).toBeGreaterThan(10);
      // Comparing identical normalized fault sets must stay COMPATIBLE.
      const snap = baseSnapshot({ faults: outcomes });
      expect(compareRecordingsNormalized(snap, snap).verdict, rel).toBe("COMPATIBLE");
    }

    // Verify Retry-After tolerance band parsing on real Segment Python 429+Retry-After result.
    const segResults = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "apps/ingest/contract/results/segment-analytics-python-2.4.0.json"),
        "utf8",
      ),
    ) as unknown;
    const segFaults = normalizeFaultScenarios(segResults);
    const raPersistent = segFaults.find((f) => f.faultId === "seg-429-ra-persistent");
    expect(raPersistent).toEqual({
      faultId: "seg-429-ra-persistent",
      attemptClass: "exhausted",
      delivered: false,
      retryAfterHonored: true,
    });

    // Web recorder fault_scenarios shape
    const webFaults = normalizeFaultScenarios({
      fault_scenarios: [
        {
          id: "web-429-ra-first-only",
          status: 429,
          retry_after: 2,
          attempts: 2,
          statuses: [429, 200],
          delays_s: [2.05],
        },
        {
          id: "web-400",
          status: 400,
          retry_after: null,
          attempts: 1,
          statuses: [400],
          delays_s: [],
        },
      ],
    });
    expect(webFaults).toEqual([
      { faultId: "web-400", attemptClass: "single", delivered: false, retryAfterHonored: null },
      {
        faultId: "web-429-ra-first-only",
        attemptClass: "retried",
        delivered: true,
        retryAfterHonored: true,
      },
    ]);

    // Adding an unexpected fault case in candidate when baseline has faults -> NEEDS_REVIEW.
    const extraFaultCmp = compareRecordingsNormalized(
      baseSnapshot({ faults: webFaults }),
      baseSnapshot({
        faults: [
          ...webFaults,
          {
            faultId: "web-503",
            attemptClass: "exhausted",
            delivered: false,
            retryAfterHonored: null,
          },
        ],
      }),
    );
    expect(extraFaultCmp.verdict).toBe("NEEDS_REVIEW");
    expect(extraFaultCmp.diffs.some((d) => d.category === "fault")).toBe(true);
  });

  it("rewrites PEP 723 script pins safely for scratch Python runs and parses recorder version flags", () => {
    const sampleScript = [
      "# /// script",
      '# requires-python = ">=3.10"',
      '# dependencies = ["segment-analytics-python==2.4.0"]',
      "# [tool.uv]",
      '# prerelease = "allow"',
      "# ///",
      "import sys",
    ].join("\n");

    const bumped = rewritePep723PackagePin(sampleScript, "segment_analytics_python", "2.5.1");
    expect(bumped).toContain('# dependencies = ["segment-analytics-python==2.5.1"]');
    expect(bumped).toContain('# prerelease = "allow"');

    const unpinned = rewritePep723PackagePin(sampleScript, "segment-analytics-python", "latest");
    expect(unpinned).toContain('# dependencies = ["segment-analytics-python"]');

    expect(() => rewritePep723PackagePin("print('no header')", "pkg", "1.0.0")).toThrow(/PEP 723/);
    expect(() => rewritePep723PackagePin(sampleScript, "other-pkg", "1.0.0")).toThrow(/other-pkg/);

    expect(
      parseContractArgs([
        "segment",
        "--sender",
        "python",
        "--mode",
        "payloads",
        "--upstream",
        "stub",
        "--sdk-version",
        "2.5.1",
      ]),
    ).toMatchObject({
      protocols: ["segment"],
      sender: "python",
      mode: "payloads",
      upstream: "stub",
      sdkVersion: "2.5.1",
    });

    expect(
      parseWebRecorderArgs([
        "--protocol",
        "segment",
        "--mode",
        "faults",
        "--assets-root",
        "/tmp/scratch-pkg",
        "--sdk-version",
        "1.90.0",
        "--profiles",
        "desktop",
      ]),
    ).toEqual({
      protocolFilter: "segment",
      mode: "faults",
      outDir: null,
      profiles: ["desktop"],
      writeCommitted: false,
      assetsRoot: path.resolve("/tmp/scratch-pkg"),
      sdkVersion: "1.90.0",
    });
  });

  it("plans scratch re-recording for python-uv and web-playwright senders without mutating repo files", () => {
    const pySender = segmentManifest.senders.find((s) => s.id === "python");
    const webSender = segmentManifest.senders.find((s) => s.id === "web");
    const rnSender = segmentManifest.senders.find((s) => s.id === "rn-ios");
    if (!pySender || !webSender || !rnSender) throw new Error("missing senders");

    const pyPlan = buildScratchRecordPlan({
      protocol: segmentManifest,
      sender: pySender,
      targetVersion: "2.5.0",
      mode: "faults",
      scratchRoot: "/tmp/scratch-py",
      repoRoot: REPO_ROOT,
    });
    expect(pyPlan.ok).toBe(true);
    if (pyPlan.ok) {
      expect(pyPlan.runtime).toBe("python-uv");
      expect(pyPlan.steps).toHaveLength(1);
      expect(pyPlan.steps[0]?.args).toContain("--sdk-version");
      expect(pyPlan.steps[0]?.args).toContain("2.5.0");
      expect(pyPlan.steps[0]?.args).toContain("--upstream");
      expect(pyPlan.steps[0]?.args).toContain("stub");
      expect(pyPlan.steps[0]?.args).toContain("--mode");
      expect(pyPlan.steps[0]?.args).toContain("faults");
    }

    const webPlan = buildScratchRecordPlan({
      protocol: segmentManifest,
      sender: webSender,
      targetVersion: "1.90.0",
      mode: "payloads",
      profiles: ["desktop"],
      scratchRoot: "/tmp/scratch-web",
      repoRoot: REPO_ROOT,
    });
    expect(webPlan.ok).toBe(true);
    if (webPlan.ok) {
      expect(webPlan.runtime).toBe("web-playwright");
      expect(webPlan.steps).toHaveLength(2);
      expect(webPlan.steps[0]?.kind).toBe("install");
      expect(webPlan.steps[0]?.args).toContain("@segment/analytics-next@1.90.0");
      expect(webPlan.steps[0]?.args).toContain("--ignore-scripts");
      expect(webPlan.steps[1]?.kind).toBe("record");
      expect(webPlan.steps[1]?.args).toContain("--assets-root");
      expect(webPlan.steps[1]?.args).toContain("--sdk-version");
      expect(webPlan.steps[1]?.args).toContain("1.90.0");
      expect(webPlan.steps[1]?.args).toContain("--profiles");
      expect(webPlan.steps[1]?.args).toContain("desktop");
    }

    const rnPlan = buildScratchRecordPlan({
      protocol: segmentManifest,
      sender: rnSender,
      targetVersion: "2.25.0",
      mode: "payloads",
      scratchRoot: "/tmp/scratch-rn",
      repoRoot: REPO_ROOT,
    });
    expect(rnPlan.ok).toBe(false);
  });

  it("parses new drift CLI flags and rejects invalid flag combinations", () => {
    expect(
      parseDriftArgs([
        "--protocol",
        "segment",
        "--sender",
        "web",
        "--record-scratch",
        "--same-pin",
        "--mode",
        "faults",
        "--profiles",
        "desktop,iphone",
        "--no-worker-replay",
      ]),
    ).toEqual({
      ok: true,
      protocol: "segment",
      sender: "web",
      checkVersionsOnly: false,
      recordScratch: true,
      samePin: true,
      mode: "faults",
      profiles: ["desktop", "iphone"],
      noWorkerReplay: true,
      json: false,
      markdown: false,
    });

    expect(
      parseDriftArgs([
        "--protocol",
        "segment",
        "--sender",
        "web",
        "--candidate-dir",
        "/tmp/cand",
        "--baseline-dir",
        "/tmp/base",
      ]),
    ).toEqual({
      ok: true,
      protocol: "segment",
      sender: "web",
      candidateDir: "/tmp/cand",
      baselineDir: "/tmp/base",
      checkVersionsOnly: false,
      json: false,
      markdown: false,
    });

    expect(parseDriftArgs(["--record-scratch", "--check-versions-only"]).ok).toBe(false);
    expect(
      parseDriftArgs([
        "--protocol",
        "segment",
        "--sender",
        "web",
        "--record-scratch",
        "--candidate-dir",
        "/tmp/cand",
      ]).ok,
    ).toBe(false);
    expect(parseDriftArgs(["--baseline-dir", "/tmp/base"]).ok).toBe(false);
    expect(parseDriftArgs(["--mode", "invalid"]).ok).toBe(false);
  });

  it("orchestrates scratch re-recording, same-pin coverage alignment, Worker replay, and cleanup offline", async () => {
    const segWebSender = segmentManifest.senders.find((s) => s.id === "web");
    if (!segWebSender) throw new Error("missing segment web sender");

    const sampleCommittedDir = path.join(REPO_ROOT, "fixtures/segment/web/1.84.4/recorded");
    const sampleFixtureFile = path.join(sampleCommittedDir, "segment-desktop-06.json");
    const sampleFixtureRaw = fs.readFileSync(sampleFixtureFile, "utf8");
    const sampleGolden = JSON.parse(
      fs.readFileSync(path.join(sampleCommittedDir, "segment-desktop-06.rows.json"), "utf8"),
    ) as { events: readonly Record<string, unknown>[] };

    const seenScratchDirs: string[] = [];
    const fakeExec = (step: { readonly command: string; readonly args: readonly string[] }) => {
      const outIdx = step.args.indexOf("--out");
      if (outIdx !== -1) {
        const outDir = step.args[outIdx + 1] as string;
        const verIdx = step.args.indexOf("--sdk-version");
        const ver = verIdx !== -1 ? (step.args[verIdx + 1] as string) : "1.84.4";
        seenScratchDirs.push(outDir);
        const f2Dir = path.join(outDir, "fixtures", "segment", "web", ver, "recorded");
        fs.mkdirSync(f2Dir, { recursive: true });
        fs.writeFileSync(path.join(f2Dir, "segment-desktop-06.json"), sampleFixtureRaw, "utf8");
        fs.writeFileSync(
          path.join(outDir, "report.json"),
          JSON.stringify({
            fault_scenarios: [
              {
                id: "segment-429-ra-first-only",
                status: 429,
                retry_after: 2,
                attempts: 2,
                statuses: [429, 200],
                delays_s: [2.01],
              },
            ],
          }),
          "utf8",
        );
      }
      return { status: 0, stdout: "ok", stderr: "" };
    };

    const fakeWorkerReplay = (opts: { readonly fixtureDir: string }): WorkerReplayResult => {
      const f2Path = path.join(
        opts.fixtureDir,
        fs.readdirSync(opts.fixtureDir)[0] as string,
        "recorded",
        "segment-desktop-06.json",
      );
      return {
        rows: sampleGolden.events.map((ev) => ({
          callType: `segment-desktop:${String(ev.event_kind)}`,
          event_kind: String(ev.event_kind),
          platform: String(ev.platform),
          time_basis: String(ev.time_basis),
          distinct_id_kind: String(ev.distinct_id_kind),
          context: ev.context as Record<string, unknown>,
        })),
        rejectedCount: 0,
        statusByFilePath: new Map([[f2Path, 200]]),
        summary: {
          replayedFixtures: 1,
          adaptedFixtures: 1,
          unadaptedFixtures: 0,
          rowsProduced: sampleGolden.events.length,
          rejectedCount: 0,
        },
      };
    };

    // 1. Unexpected partial committed-vs-same-pin baseline coverage MUST fail closed (CHECK_ERROR,
    //    never COMPATIBLE) when --profiles is not restricted!
    const partialReport = await evaluateSdkDrift({
      protocols: [segmentManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterProtocol: "segment",
      filterSender: "web",
      fetchImpl: async () => new Response(JSON.stringify({ version: "1.99.0" }), { status: 200 }),
      recordAndSnapshot: ({ protocol, sender, latestVersion }) =>
        recordScratchAndBuildSnapshots({
          protocol,
          sender,
          latestVersion,
          mode: "faults",
          samePin: false,
          noWorkerReplay: false,
          repoRoot: REPO_ROOT,
          buildSnapshot: buildSnapshotFromFixtureDir,
          exec: fakeExec,
          replayWorker: fakeWorkerReplay,
        }),
    });

    expect(partialReport.results).toHaveLength(1);
    const partialRes = partialReport.results[0];
    expect(partialRes?.verdict).toBe("CHECK_ERROR");
    expect(partialRes?.detail).toContain("Incomplete same-pin baseline coverage");
    expect(partialRes?.baselineSource).toBe("same-pin-fresh");
    expect(partialRes?.committedSamePinAlignment?.aligned).toBe(false);
    expect(partialRes?.committedSamePinAlignment?.sharedScenarios).toEqual(["segment-desktop"]);
    expect(partialRes?.committedSamePinAlignment?.missingInCandidate.length).toBe(5);
    expect(driftExitCode(partialReport)).toBe(1);
    // Temp scratch dirs must be cleaned up automatically.
    expect(seenScratchDirs.length).toBe(2);
    for (const dir of seenScratchDirs) {
      expect(fs.existsSync(dir)).toBe(false);
    }
    const md = formatDriftMarkdown(partialReport);
    expect(md).toContain("Same-pin fresh vs committed coverage");
    expect(md).toContain("Worker replay:");

    // 1b. Explicitly restricted `--profiles desktop` covering BOTH expected desktop scenarios
    //     (`segment-desktop` and `segment-batching-desktop`) passes alignment and returns COMPATIBLE.
    const batchingFixtureFile = path.join(sampleCommittedDir, "segment-batching-desktop-07.json");
    const batchingFixtureRaw = fs.readFileSync(batchingFixtureFile, "utf8");
    const batchingGolden = JSON.parse(
      fs.readFileSync(
        path.join(sampleCommittedDir, "segment-batching-desktop-07.rows.json"),
        "utf8",
      ),
    ) as { events: readonly Record<string, unknown>[] };
    const fullDesktopExec = (step: {
      readonly command: string;
      readonly args: readonly string[];
    }) => {
      const outIdx = step.args.indexOf("--out");
      if (outIdx !== -1) {
        const outDir = step.args[outIdx + 1] as string;
        const verIdx = step.args.indexOf("--sdk-version");
        const ver = verIdx !== -1 ? (step.args[verIdx + 1] as string) : "1.84.4";
        const f2Dir = path.join(outDir, "fixtures", "segment", "web", ver, "recorded");
        fs.mkdirSync(f2Dir, { recursive: true });
        fs.writeFileSync(path.join(f2Dir, "segment-desktop-06.json"), sampleFixtureRaw, "utf8");
        fs.writeFileSync(
          path.join(f2Dir, "segment-batching-desktop-07.json"),
          batchingFixtureRaw,
          "utf8",
        );
      }
      return { status: 0, stdout: "ok", stderr: "" };
    };
    const fullDesktopReplay = (opts: { readonly fixtureDir: string }): WorkerReplayResult => {
      const verDir = fs.readdirSync(opts.fixtureDir)[0] as string;
      const p1 = path.join(opts.fixtureDir, verDir, "recorded", "segment-desktop-06.json");
      const p2 = path.join(opts.fixtureDir, verDir, "recorded", "segment-batching-desktop-07.json");
      return {
        rows: [
          ...sampleGolden.events.map((ev) => ({
            callType: `segment-desktop:${String(ev.event_kind)}`,
            event_kind: String(ev.event_kind),
            platform: String(ev.platform),
            time_basis: String(ev.time_basis),
            distinct_id_kind: String(ev.distinct_id_kind),
            context: ev.context as Record<string, unknown>,
          })),
          ...batchingGolden.events.map((ev) => ({
            callType: `segment-batching-desktop:${String(ev.event_kind)}`,
            event_kind: String(ev.event_kind),
            platform: String(ev.platform),
            time_basis: String(ev.time_basis),
            distinct_id_kind: String(ev.distinct_id_kind),
            context: ev.context as Record<string, unknown>,
          })),
        ],
        rejectedCount: 0,
        statusByFilePath: new Map([
          [p1, 200],
          [p2, 200],
        ]),
        responseByFilePath: new Map([
          [p1, { status: 200, body: { success: true } }],
          [p2, { status: 200, body: { success: true } }],
        ]),
        summary: {
          replayedFixtures: 2,
          adaptedFixtures: 2,
          unadaptedFixtures: 0,
          rowsProduced: sampleGolden.events.length + batchingGolden.events.length,
          rejectedCount: 0,
        },
      };
    };

    const fullDesktopReport = await evaluateSdkDrift({
      protocols: [segmentManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterProtocol: "segment",
      filterSender: "web",
      fetchImpl: async () => new Response(JSON.stringify({ version: "1.99.0" }), { status: 200 }),
      recordAndSnapshot: ({ protocol, sender, latestVersion }) =>
        recordScratchAndBuildSnapshots({
          protocol,
          sender,
          latestVersion,
          mode: "payloads",
          profiles: ["desktop"],
          samePin: false,
          noWorkerReplay: false,
          repoRoot: REPO_ROOT,
          buildSnapshot: buildSnapshotFromFixtureDir,
          exec: fullDesktopExec,
          replayWorker: fullDesktopReplay,
        }),
    });
    expect(fullDesktopReport.results[0]?.verdict).toBe("COMPATIBLE");
    expect(fullDesktopReport.results[0]?.committedSamePinAlignment?.aligned).toBe(true);
    expect(fullDesktopReport.results[0]?.committedSamePinAlignment?.sharedScenarios).toEqual([
      "segment-batching-desktop",
      "segment-desktop",
    ]);
    expect(driftExitCode(fullDesktopReport)).toBe(0);

    // 2. Same-pin check (`samePin: true`) runs even when registry returns pinned version,
    //    and flags missing committed scenarios when the fresh recording only covers 1 of 6.
    const samePinReport = await evaluateSdkDrift({
      protocols: [segmentManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterProtocol: "segment",
      filterSender: "web",
      samePin: true,
      fetchImpl: async () =>
        new Response(JSON.stringify({ version: segWebSender.version }), { status: 200 }),
      recordAndSnapshot: ({ protocol, sender, latestVersion }) =>
        recordScratchAndBuildSnapshots({
          protocol,
          sender,
          latestVersion,
          mode: "payloads",
          samePin: true,
          noWorkerReplay: false,
          repoRoot: REPO_ROOT,
          buildSnapshot: buildSnapshotFromFixtureDir,
          exec: fakeExec,
          replayWorker: fakeWorkerReplay,
        }),
    });
    expect(samePinReport.results[0]?.verdict).toBe("BROKEN");
    expect(samePinReport.results[0]?.scenarioAlignment?.aligned).toBe(false);
    expect(samePinReport.results[0]?.scenarioAlignment?.missingInCandidate.length).toBe(5);

    // 3. Failed scratch recording/replay reports CHECK_ERROR (never COMPATIBLE, 6.2.common.6).
    const failedReport = await evaluateSdkDrift({
      protocols: [segmentManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterProtocol: "segment",
      filterSender: "web",
      fetchImpl: async () => new Response(JSON.stringify({ version: "1.99.0" }), { status: 200 }),
      recordAndSnapshot: async () => {
        throw new Error("simulated scratch uv/playwright failure");
      },
    });
    expect(failedReport.results[0]?.verdict).toBe("CHECK_ERROR");
    expect(failedReport.results[0]?.detail).toContain("simulated scratch uv/playwright failure");
    expect(failedReport.needsIssue).toBe(false);

    // 4. replayFixtureDirThroughWorker maps batch output JSON cleanly & cleans up temp files.
    const tmpSingle = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-worker-unit-"));
    try {
      const f2Path = path.join(tmpSingle, "segment-desktop-06.json");
      fs.writeFileSync(f2Path, sampleFixtureRaw, "utf8");
      const replayed = replayFixtureDirThroughWorker({
        manifest: segmentManifest,
        fixtureDir: tmpSingle,
        repoRoot: REPO_ROOT,
        exec: (step) => {
          const outPath = step.env?.HAPSU_DRIFT_REPLAY_OUT_PATH as string;
          fs.writeFileSync(
            outPath,
            JSON.stringify({
              protocol: "segment",
              replayedFixtures: 1,
              adaptedFixtures: 1,
              unadaptedFixtures: 0,
              totalRows: 1,
              totalRejected: 0,
              results: [
                {
                  id: f2Path,
                  scenario: "segment-desktop",
                  routeKind: "ingest",
                  adapted: true,
                  status: 200,
                  events: sampleGolden.events,
                  identityEdges: [],
                  rejectedCount: 0,
                },
              ],
            }),
            "utf8",
          );
          return { status: 0, stdout: "", stderr: "" };
        },
      });
      expect(replayed.summary.adaptedFixtures).toBe(1);
      expect(replayed.rows).toHaveLength(sampleGolden.events.length);
      expect(replayed.statusByFilePath.get(f2Path)).toBe(200);
    } finally {
      fs.rmSync(tmpSingle, { recursive: true, force: true });
    }

    // 5. loadFaultOutcomesFromPaths reads committed contract results cleanly.
    const loadedFaults = loadFaultOutcomesFromPaths([
      path.join(REPO_ROOT, "apps/ingest/contract/results/segment-analytics-python-2.4.0.json"),
    ]);
    expect(loadedFaults.length).toBeGreaterThan(10);
  });

  it("keeps harness/cli/drift-scratch.ts free of hardcoded protocol names and preserves schedule version-only workflow", () => {
    const scratchSrc = fs
      .readFileSync(path.join(REPO_ROOT, "harness/cli/drift-scratch.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(scratchSrc).not.toMatch(/(segment|posthog|mixpanel|revenuecat)/i);

    const workflowRaw = fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/harness-drift.yml"),
      "utf8",
    );
    expect(workflowRaw).toContain("--check-versions-only");
    expect(workflowRaw).toContain("--record-scratch");
    expect(workflowRaw).toContain("--same-pin");
    expect(workflowRaw).toContain('HAPSU_NO_STORED_AUTH: "1"');
    expect(workflowRaw).toContain("shell: bash");
    expect(workflowRaw).toContain("set -o pipefail");
    expect(workflowRaw).toContain(
      "github.event_name == 'workflow_dispatch' && !inputs.check_versions_only",
    );
  });

  it("validates EVERY applicable Retry-After interval for persistent faults and distinguishes first-only plans", () => {
    // Persistent [429, 429, 429] with retry_after=2: baseline [2, 2] honors both intervals,
    // candidate [2, 0.1] violates the second interval and must NOT compare COMPATIBLE.
    const baseFaults = normalizeFaultScenarios({
      fault_scenarios: [
        {
          id: "sdk-429-ra-persistent",
          status: 429,
          mode: "persistent",
          retry_after: 2,
          attempts: 3,
          statuses: [429, 429, 429],
          delays_s: [2, 2],
          outcome: "dropped",
        },
      ],
    });
    const badCandidateFaults = normalizeFaultScenarios({
      fault_scenarios: [
        {
          id: "sdk-429-ra-persistent",
          status: 429,
          mode: "persistent",
          retry_after: 2,
          attempts: 3,
          statuses: [429, 429, 429],
          delays_s: [2, 0.1],
          outcome: "dropped",
        },
      ],
    });
    expect(baseFaults[0]?.retryAfterHonored).toBe(true);
    expect(badCandidateFaults[0]?.retryAfterHonored).toBe(false);
    const cmp = compareRecordingsNormalized(
      baseSnapshot({ faults: baseFaults }),
      baseSnapshot({ faults: badCandidateFaults }),
    );
    expect(cmp.verdict).toBe("NEEDS_REVIEW");
    expect(
      cmp.diffs.some(
        (d) => d.category === "fault" && d.detail.includes("Retry-After behavior changed"),
      ),
    ).toBe(true);

    // First-only plan (`planned_attempts: 1`): only the first 429 carried Retry-After, so a
    // shorter backoff on a subsequent non-429 retry still counts as retryAfterHonored=true.
    const firstOnlyFaults = normalizeFaultScenarios({
      fault_scenarios: [
        {
          id: "web-429-ra-first-only",
          status: 429,
          planned_attempts: 1,
          retry_after: 2,
          attempts: 3,
          statuses: [429, 503, 200],
          delays_s: [2.01, 0.2],
        },
      ],
    });
    expect(firstOnlyFaults[0]?.retryAfterHonored).toBe(true);
  });

  it("detects exact HTTP status changes (200 vs 202) and normalized response body changes even when row counts match", () => {
    const base = baseSnapshot({
      requests: [
        {
          ...(baseSnapshot().requests[0] as NonNullable<
            NormalizedRecordingSnapshot["requests"][number]
          >),
          status: 200,
          responseBody: { success: true, request_id: "11111111-1111-4111-8111-111111111111" },
        },
      ],
    });

    // Volatile UUID inside response body normalizes cleanly -> COMPATIBLE.
    const sameSemantics = baseSnapshot({
      requests: [
        {
          ...(base.requests[0] as NonNullable<NormalizedRecordingSnapshot["requests"][number]>),
          responseBody: { success: true, request_id: "99999999-9999-4999-8999-999999999999" },
        },
      ],
    });
    expect(compareRecordingsNormalized(base, sameSemantics).verdict).toBe("COMPATIBLE");

    // 200 -> 202 with identical rows -> NEEDS_REVIEW (not COMPATIBLE).
    const status202 = baseSnapshot({
      requests: [
        {
          ...(base.requests[0] as NonNullable<NormalizedRecordingSnapshot["requests"][number]>),
          status: 202,
          responseBody: { success: true },
        },
      ],
    });
    const cmp202 = compareRecordingsNormalized(base, status202);
    expect(cmp202.verdict).toBe("NEEDS_REVIEW");
    expect(cmp202.diffs.some((d) => d.category === "response" && d.detail.includes("202"))).toBe(
      true,
    );

    // Same 200 status & identical row count, different body shape -> NEEDS_REVIEW.
    const changedBody = baseSnapshot({
      requests: [
        {
          ...(base.requests[0] as NonNullable<NormalizedRecordingSnapshot["requests"][number]>),
          responseBody: { ok: true },
        },
      ],
    });
    const cmpBody = compareRecordingsNormalized(base, changedBody);
    expect(cmpBody.verdict).toBe("NEEDS_REVIEW");
    expect(cmpBody.diffs.some((d) => d.category === "response")).toBe(true);

    // Same 200 status, body flipped to error-like -> BROKEN.
    const errorBody = baseSnapshot({
      requests: [
        {
          ...(base.requests[0] as NonNullable<NormalizedRecordingSnapshot["requests"][number]>),
          responseBody: { status: 0, error: "invalid token" },
        },
      ],
    });
    const cmpErr = compareRecordingsNormalized(base, errorBody);
    expect(cmpErr.verdict).toBe("BROKEN");
    expect(cmpErr.diffs.some((d) => d.category === "response" && d.severity === "breaking")).toBe(
      true,
    );
  });

  it("catches cross-scenario status swaps (401<->400) and same-status error body swaps on the same endpoint", () => {
    const reqTemplate = {
      method: "POST",
      path: "/batch",
      routeKind: "ingest" as const,
      headers: { "content-type": "application/json" },
      json: { batch: [{ type: "track" }] },
    };

    // 1. Cross-scenario status swap (`bad-token` 401<->400, `bad-payload` 400<->401)
    const statusSwapBase: NormalizedRecordingSnapshot = {
      requests: [
        {
          ...reqTemplate,
          scenario: "bad-token",
          callType: "bad-token:track",
          status: 401,
          responseBody: { error: "rejected" },
        },
        {
          ...reqTemplate,
          scenario: "bad-payload",
          callType: "bad-payload:track",
          status: 400,
          responseBody: { error: "rejected" },
        },
      ],
      rows: [],
      rejectedCount: 0,
      scenarios: ["bad-payload", "bad-token"],
    };
    const statusSwapCand: NormalizedRecordingSnapshot = {
      requests: [
        {
          ...reqTemplate,
          scenario: "bad-token",
          callType: "bad-token:track",
          status: 400,
          responseBody: { error: "rejected" },
        },
        {
          ...reqTemplate,
          scenario: "bad-payload",
          callType: "bad-payload:track",
          status: 401,
          responseBody: { error: "rejected" },
        },
      ],
      rows: [],
      rejectedCount: 0,
      scenarios: ["bad-payload", "bad-token"],
    };
    const statusSwapCmp = compareRecordingsNormalized(statusSwapBase, statusSwapCand);
    expect(statusSwapCmp.verdict).toBe("BROKEN");
    expect(
      statusSwapCmp.diffs.some(
        (d) =>
          d.category === "response" &&
          d.detail.includes("[bad-token]") &&
          d.detail.includes("[401] -> [400]"),
      ),
    ).toBe(true);
    expect(
      statusSwapCmp.diffs.some(
        (d) =>
          d.category === "response" &&
          d.detail.includes("[bad-payload]") &&
          d.detail.includes("[400] -> [401]"),
      ),
    ).toBe(true);

    // 2. Cross-scenario same-status body swap (`unknown_write_key`<->`revoked_write_key` on HTTP 401)
    const bodySwapBase: NormalizedRecordingSnapshot = {
      requests: [
        {
          ...reqTemplate,
          scenario: "unknown-token",
          callType: "unknown-token:track",
          status: 401,
          responseBody: { error: "unknown_write_key" },
        },
        {
          ...reqTemplate,
          scenario: "revoked-token",
          callType: "revoked-token:track",
          status: 401,
          responseBody: { error: "revoked_write_key" },
        },
      ],
      rows: [],
      rejectedCount: 0,
      scenarios: ["revoked-token", "unknown-token"],
    };
    const bodySwapCand: NormalizedRecordingSnapshot = {
      requests: [
        {
          ...reqTemplate,
          scenario: "unknown-token",
          callType: "unknown-token:track",
          status: 401,
          responseBody: { error: "revoked_write_key" },
        },
        {
          ...reqTemplate,
          scenario: "revoked-token",
          callType: "revoked-token:track",
          status: 401,
          responseBody: { error: "unknown_write_key" },
        },
      ],
      rows: [],
      rejectedCount: 0,
      scenarios: ["revoked-token", "unknown-token"],
    };
    const bodySwapCmp = compareRecordingsNormalized(bodySwapBase, bodySwapCand);
    expect(bodySwapCmp.verdict).toBe("NEEDS_REVIEW");
    expect(
      bodySwapCmp.diffs.some(
        (d) =>
          d.category === "response" &&
          d.detail.includes("[unknown-token]") &&
          d.detail.includes("unknown_write_key") &&
          d.detail.includes("revoked_write_key"),
      ),
    ).toBe(true);
    expect(
      bodySwapCmp.diffs.some(
        (d) =>
          d.category === "response" &&
          d.detail.includes("[revoked-token]") &&
          d.detail.includes("revoked_write_key") &&
          d.detail.includes("unknown_write_key"),
      ),
    ).toBe(true);
  });

  it("returns non-zero exit code from runDrift() on CHECK_ERROR while still writing the JSON report", async () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-exit-"));
    const outJson = path.join(tmpOut, "report.json");
    try {
      const errCode = await runDrift(
        ["--protocol", "segment", "--sender", "python", "--out-json", outJson, "--json"],
        {
          fetchImpl: async () => new Response("registry down", { status: 503 }),
        },
      );
      expect(errCode).toBe(1);
      expect(fs.existsSync(outJson)).toBe(true);
      const written = JSON.parse(fs.readFileSync(outJson, "utf8")) as {
        results: { verdict: string }[];
      };
      expect(written.results[0]?.verdict).toBe("CHECK_ERROR");

      const okCode = await runDrift(
        ["--protocol", "segment", "--sender", "python", "--check-versions-only", "--json"],
        {
          fetchImpl: async () =>
            new Response(JSON.stringify({ info: { version: "2.4.0" } }), { status: 200 }),
        },
      );
      expect(okCode).toBe(0);
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it("preserves exact .json paths and real Worker 401 status + response body through the external replay bridge", async () => {
    const srcFixture = path.join(
      REPO_ROOT,
      "fixtures/segment/python/2.4.0/recorded/all-call-types-01.json",
    );
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-real-401-"));
    try {
      const dstPath = path.join(tmpDir, "all-call-types-01.json");
      const parsed = JSON.parse(fs.readFileSync(srcFixture, "utf8")) as {
        request: {
          headers: Record<string, string>;
          body_text: string;
          body_base64: string;
        };
        response: { status: number; body: unknown };
      };
      // Replace both Basic Auth header and body writeKey with an unknown key while leaving the
      // recorded fixture response as 200 `{ success: true }`.
      const unknownKey = "FAKE_UNKNOWN_KEY_for_401_bridge_test";
      parsed.request.headers.authorization = `Basic ${Buffer.from(`${unknownKey}:`).toString("base64")}`;
      const bodyObj = JSON.parse(parsed.request.body_text) as Record<string, unknown>;
      bodyObj.writeKey = unknownKey;
      const nextText = JSON.stringify(bodyObj);
      parsed.request.body_text = nextText;
      parsed.request.body_base64 = Buffer.from(nextText, "utf8").toString("base64");
      parsed.response = { status: 200, body: { success: true } };
      fs.writeFileSync(dstPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

      const replayed = replayFixtureDirThroughWorker({
        manifest: segmentManifest,
        fixtureDir: tmpDir,
        repoRoot: REPO_ROOT,
      });
      expect(replayed.statusByFilePath.has(dstPath)).toBe(true);
      expect(replayed.statusByFilePath.get(dstPath)).toBe(401);
      expect(replayed.responseByFilePath?.get(dstPath)?.body).toEqual({
        error: "unknown_write_key",
      });

      const candSnap = await buildSnapshotFromFixtureDir(segmentManifest, tmpDir, {
        workerReplay: replayed,
      });
      expect(candSnap.requests[0]?.status).toBe(401);
      expect(candSnap.requests[0]?.responseBody).toEqual({ error: "unknown_write_key" });

      const baseSnap = await buildSnapshotFromFixtureDir(segmentManifest, path.dirname(srcFixture));
      const cmp = compareRecordingsNormalized(baseSnap, candSnap);
      expect(cmp.verdict).toBe("BROKEN");
      expect(cmp.diffs.some((d) => d.category === "response" && d.detail.includes("401"))).toBe(
        true,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("cleans up hapsu-contract-sdk-ver-* scratch script dir when Python contract preflight fails (missing uv)", () => {
    const customTmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-contract-leak-check-"));
    try {
      const nodeBinDir = path.dirname(process.execPath);
      const res = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          path.join(REPO_ROOT, "apps/ingest/contract/run.ts"),
          "segment",
          "--sender",
          "python",
          "--mode",
          "payloads",
          "--upstream",
          "stub",
          "--sdk-version",
          "2.4.0",
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            TMPDIR: customTmp,
            // Restrict PATH to only the node binary directory (and /usr/bin if uv isn't there)
            // so `uv` is guaranteed missing while `node` still runs.
            PATH: nodeBinDir,
          },
        },
      );
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("BLOCKED_ENV");
      const leaked = fs
        .readdirSync(customTmp)
        .filter(
          (name) =>
            name.startsWith("hapsu-contract-sdk-ver-") || name.startsWith("hapsu-contract-tls-"),
        );
      expect(leaked).toEqual([]);
    } finally {
      fs.rmSync(customTmp, { recursive: true, force: true });
    }
  });
});

describe("H26 non-automated RN candidate snapshot comparison (#95)", () => {
  const rnManifest = {
    protocol: "synthetic-rn",
    wire: {} as ProtocolHarness["wire"],
    senders: [
      {
        id: "rn-ios",
        kind: "sdk",
        class: "client",
        runtime: "rn-expo",
        package: "pkg-rn",
        version: "3.0.0",
        reportsAs: ["rn"],
        automated: false,
        transport: "http",
        steps: ["track"],
      },
      {
        id: "rn-android-v1",
        kind: "sdk",
        class: "client",
        runtime: "rn-expo",
        package: "pkg-rn-v1",
        version: "5.1.0",
        reportsAs: ["rn"],
        automated: false,
        transport: "http",
        steps: ["track"],
      },
    ],
  } satisfies ProtocolHarness;

  const newerRnFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("pkg-rn-v1")) {
      return new Response(JSON.stringify({ version: "5.2.0" }), { status: 200 });
    }
    return new Response(JSON.stringify({ version: "3.1.0" }), { status: 200 });
  };

  it("compares non-automated RN snapshots when compareNonAutomated=true (compatible, additions, needs-review, breaking, empty/error)", async () => {
    const committed = baseSnapshot({ scenarios: ["baseline-rn"] });
    const firstReq = committed.requests[0];
    if (!firstReq) throw new Error("expected request");

    // 1. COMPATIBLE
    const compatReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-ios",
      compareNonAutomated: true,
      fetchImpl: newerRnFetch,
      recordAndSnapshot: async () => ({
        committed,
        candidate: baseSnapshot({ scenarios: ["baseline-rn"] }),
        baselineSource: "committed",
      }),
    });
    expect(compatReport.results[0]?.verdict).toBe("COMPATIBLE");
    expect(compatReport.results[0]?.scenarioAlignment?.aligned).toBe(true);
    expect(compatReport.results[0]?.baselineSource).toBe("committed");
    expect(compatReport.needsIssue).toBe(false);
    expect(driftExitCode(compatReport)).toBe(0);

    // 1b. COMPATIBLE_WITH_ADDITIONS (additive JSON key only -> needsIssue stays false)
    const additionsReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-ios",
      compareNonAutomated: true,
      fetchImpl: newerRnFetch,
      recordAndSnapshot: async () => ({
        committed,
        candidate: baseSnapshot({
          scenarios: ["baseline-rn"],
          requests: [
            {
              ...firstReq,
              json: { ...(firstReq.json as Record<string, unknown>), sdk_extra_field: "v2" },
            },
          ],
        }),
        baselineSource: "committed",
      }),
    });
    expect(additionsReport.results[0]?.verdict).toBe("COMPATIBLE_WITH_ADDITIONS");
    expect(additionsReport.needsIssue).toBe(false);
    expect(driftExitCode(additionsReport)).toBe(0);

    // 2. NEEDS_REVIEW (response status 200 -> 202 + extra scenario)
    const reviewReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-android-v1",
      compareNonAutomated: true,
      fetchImpl: newerRnFetch,
      recordAndSnapshot: async () => ({
        committed,
        candidate: baseSnapshot({
          scenarios: ["baseline-rn", "extra-rn"],
          requests: [{ ...firstReq, status: 202 }],
        }),
        baselineSource: "committed",
      }),
    });
    expect(reviewReport.results[0]?.verdict).toBe("NEEDS_REVIEW");
    expect(reviewReport.results[0]?.diffs.some((d) => d.category === "scenario_coverage")).toBe(
      true,
    );
    expect(reviewReport.results[0]?.diffs.some((d) => d.category === "response")).toBe(true);
    expect(reviewReport.needsIssue).toBe(true);
    expect(driftExitCode(reviewReport)).toBe(0);

    // 3. BROKEN (missing baseline scenario + rejected ingest)
    const brokenReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-ios",
      compareNonAutomated: true,
      fetchImpl: newerRnFetch,
      recordAndSnapshot: async () => ({
        committed,
        candidate: baseSnapshot({
          scenarios: ["different-scenario"],
          requests: [{ ...firstReq, status: 400 }],
        }),
        baselineSource: "committed",
      }),
    });
    expect(brokenReport.results[0]?.verdict).toBe("BROKEN");
    expect(brokenReport.results[0]?.scenarioAlignment?.missingInCandidate).toEqual(["baseline-rn"]);
    expect(brokenReport.needsIssue).toBe(true);
    expect(driftExitCode(brokenReport)).toBe(0);

    // 4. Empty candidate snapshot -> CHECK_ERROR with non-zero exit
    const emptyCandReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-ios",
      compareNonAutomated: true,
      fetchImpl: newerRnFetch,
      recordAndSnapshot: async () => ({
        committed,
        candidate: { requests: [], rows: [], rejectedCount: 0 },
        committedLabel: "/committed/rn-ios",
        candidateLabel: "/empty/rn-candidate",
      }),
    });
    expect(emptyCandReport.results[0]?.verdict).toBe("CHECK_ERROR");
    expect(emptyCandReport.results[0]?.detail).toContain("/empty/rn-candidate");
    expect(emptyCandReport.needsIssue).toBe(false);
    expect(driftExitCode(emptyCandReport)).toBe(1);

    // 5. Hook throws -> CHECK_ERROR with non-zero exit
    const throwReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-ios",
      compareNonAutomated: true,
      fetchImpl: newerRnFetch,
      recordAndSnapshot: async () => {
        throw new Error("simulated RN Worker replay failure");
      },
    });
    expect(throwReport.results[0]?.verdict).toBe("CHECK_ERROR");
    expect(throwReport.results[0]?.detail).toContain("simulated RN Worker replay failure");
    expect(throwReport.needsIssue).toBe(false);
    expect(driftExitCode(throwReport)).toBe(1);

    // 6. Hook returns null -> preserves NATIVE_UPDATE_DUE (never UPDATE_AVAILABLE)
    const nullReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-ios",
      compareNonAutomated: true,
      fetchImpl: newerRnFetch,
      recordAndSnapshot: async () => null,
    });
    expect(nullReport.results[0]?.verdict).toBe("NATIVE_UPDATE_DUE");
    expect(nullReport.needsIssue).toBe(true);
  });

  it("preserves NATIVE_UPDATE_DUE without compareNonAutomated, and preserves same-version / --check-versions-only behavior", async () => {
    let snapshotCalled = false;
    const spySnapshot = async () => {
      snapshotCalled = true;
      return { committed: baseSnapshot(), candidate: baseSnapshot() };
    };

    // Without compareNonAutomated (e.g. automated --record-scratch): preserves NATIVE_UPDATE_DUE
    // and never calls recordAndSnapshot for non-automated senders.
    const noCompareReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-ios",
      fetchImpl: newerRnFetch,
      recordAndSnapshot: spySnapshot,
    });
    expect(snapshotCalled).toBe(false);
    expect(noCompareReport.results[0]?.verdict).toBe("NATIVE_UPDATE_DUE");
    expect(noCompareReport.needsIssue).toBe(true);
    expect(driftExitCode(noCompareReport)).toBe(0);

    // Same version (3.0.0 === 3.0.0) without samePin -> NO_NEW_VERSION even with compareNonAutomated
    const sameVerReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-ios",
      compareNonAutomated: true,
      fetchImpl: async () => new Response(JSON.stringify({ version: "3.0.0" }), { status: 200 }),
      recordAndSnapshot: spySnapshot,
    });
    expect(snapshotCalled).toBe(false);
    expect(sameVerReport.results[0]?.verdict).toBe("NO_NEW_VERSION");
    expect(sameVerReport.needsIssue).toBe(false);

    // --check-versions-only -> NATIVE_UPDATE_DUE even with compareNonAutomated
    const versionsOnlyReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-ios",
      compareNonAutomated: true,
      checkVersionsOnly: true,
      fetchImpl: newerRnFetch,
      recordAndSnapshot: spySnapshot,
    });
    expect(snapshotCalled).toBe(false);
    expect(versionsOnlyReport.results[0]?.verdict).toBe("NATIVE_UPDATE_DUE");
    expect(versionsOnlyReport.needsIssue).toBe(true);

    // samePin=true + compareNonAutomated -> runs comparison even when version matches
    const samePinReport = await evaluateSdkDrift({
      protocols: [rnManifest],
      runtimes: BUILTIN_RUNTIMES,
      filterSender: "rn-ios",
      samePin: true,
      compareNonAutomated: true,
      fetchImpl: async () => new Response(JSON.stringify({ version: "3.0.0" }), { status: 200 }),
      recordAndSnapshot: spySnapshot,
    });
    expect(snapshotCalled).toBe(true);
    expect(samePinReport.results[0]?.verdict).toBe("COMPATIBLE");
    expect(samePinReport.needsIssue).toBe(false);
  });

  it("runs full CLI comparison via runDrift --candidate-dir for non-automated RN senders (including Worker replay, diffs, missing/empty dir, no-candidate, same-version, and --check-versions-only)", async () => {
    const segRnCommittedDir = path.join(REPO_ROOT, "fixtures/segment/rn-ios/2.24.2/recorded-ios");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-rn-cli-"));
    const candWorkerDir = path.join(tmpRoot, "cand-worker");
    const candBrokenDir = path.join(tmpRoot, "cand-broken");
    const candReviewDir = path.join(tmpRoot, "cand-review");
    const candEmptyDir = path.join(tmpRoot, "cand-empty");
    const candMissingDir = path.join(tmpRoot, "does-not-exist");
    const outJson = path.join(tmpRoot, "report.json");

    const fetchNewerSegRn: typeof fetch = async () =>
      new Response(JSON.stringify({ version: "2.25.0" }), { status: 200 });
    const fetchSameSegRn: typeof fetch = async () =>
      new Response(JSON.stringify({ version: "2.24.2" }), { status: 200 });

    const readOutReport = () =>
      JSON.parse(fs.readFileSync(outJson, "utf8")) as {
        needsIssue: boolean;
        results: {
          sender: string;
          verdict: string;
          detail: string;
          baselineSource?: string;
          scenarioAlignment?: { aligned: boolean; missingInCandidate: string[] };
          workerReplay?: {
            replayedFixtures: number;
            adaptedFixtures: number;
            rowsProduced: number;
          };
          diffs: { category: string; severity: string; detail: string }[];
        }[];
      };

    try {
      fs.mkdirSync(candWorkerDir, { recursive: true });
      fs.mkdirSync(candBrokenDir, { recursive: true });
      fs.mkdirSync(candReviewDir, { recursive: true });
      fs.mkdirSync(candEmptyDir, { recursive: true });

      const allFiles = fs.readdirSync(segRnCommittedDir).filter((n) => n.endsWith(".json"));
      const fixtureFiles = allFiles.filter(
        (n) => !n.endsWith(".rows.json") && !n.endsWith(".calls.json"),
      );

      // 1. Copy ONLY Format 2 `.json` fixtures (no `.rows.json` companions) into `candWorkerDir`,
      //    bumping `sender.version` to `2.25.0` to mimic a real fresh Mac RN candidate recording.
      for (const name of fixtureFiles) {
        const raw = JSON.parse(
          fs.readFileSync(path.join(segRnCommittedDir, name), "utf8"),
        ) as Record<string, unknown>;
        const senderObj = raw.sender as Record<string, unknown>;
        raw.sender = { ...senderObj, version: "2.25.0" };
        fs.writeFileSync(
          path.join(candWorkerDir, name),
          `${JSON.stringify(raw, null, 2)}\n`,
          "utf8",
        );
      }

      // 1a. Real end-to-end CLI run WITH offline Worker replay enabled (no --no-worker-replay).
      const workerCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candWorkerDir,
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: fetchNewerSegRn },
      );
      expect(workerCode).toBe(0);
      const workerReport = readOutReport();
      expect(workerReport.results).toHaveLength(1);
      expect(workerReport.results[0]?.verdict).toBe("COMPATIBLE");
      expect(workerReport.results[0]?.baselineSource).toBe("committed");
      expect(workerReport.results[0]?.scenarioAlignment?.aligned).toBe(true);
      expect(workerReport.results[0]?.workerReplay?.adaptedFixtures).toBeGreaterThan(0);
      expect(workerReport.results[0]?.workerReplay?.rowsProduced).toBeGreaterThan(0);
      expect(workerReport.needsIssue).toBe(false);

      // 2. Breaking candidate (missing `lifecycle` scenario + dropped `context.os.name` on track).
      for (const name of allFiles) {
        if (name.startsWith("lifecycle-") || name === "lifecycle.calls.json") continue;
        const src = path.join(segRnCommittedDir, name);
        const dst = path.join(candBrokenDir, name);
        if (name.endsWith(".rows.json") || name.endsWith(".calls.json")) {
          fs.copyFileSync(src, dst);
          continue;
        }
        const f2 = JSON.parse(fs.readFileSync(src, "utf8")) as {
          sender: Record<string, unknown>;
          request: { body_text: string; body_base64: string };
        };
        f2.sender = { ...f2.sender, version: "2.25.0" };
        if (name === "baseline-segment-2.json") {
          const body = JSON.parse(f2.request.body_text) as {
            batch: { context?: { os?: Record<string, unknown> } }[];
          };
          if (body.batch[0]?.context?.os) delete body.batch[0].context.os.name;
          const nextText = JSON.stringify(body);
          f2.request.body_text = nextText;
          f2.request.body_base64 = Buffer.from(nextText, "utf8").toString("base64");
        }
        fs.writeFileSync(dst, `${JSON.stringify(f2, null, 2)}\n`, "utf8");
      }
      const brokenCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candBrokenDir,
          "--no-worker-replay",
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: fetchNewerSegRn },
      );
      expect(brokenCode).toBe(0);
      const brokenReport = readOutReport();
      expect(brokenReport.results[0]?.verdict).toBe("BROKEN");
      expect(brokenReport.results[0]?.scenarioAlignment?.missingInCandidate).toContain("lifecycle");
      expect(
        brokenReport.results[0]?.diffs.some(
          (d) =>
            d.category === "scenario_coverage" &&
            d.severity === "breaking" &&
            d.detail.includes("lifecycle"),
        ),
      ).toBe(true);
      expect(brokenReport.needsIssue).toBe(true);

      // 3. Needs-review candidate (changed response body on `startup-1.json`).
      for (const name of allFiles) {
        const src = path.join(segRnCommittedDir, name);
        const dst = path.join(candReviewDir, name);
        if (name.endsWith(".rows.json") || name.endsWith(".calls.json")) {
          fs.copyFileSync(src, dst);
          continue;
        }
        const f2 = JSON.parse(fs.readFileSync(src, "utf8")) as {
          sender: Record<string, unknown>;
          response: { status: number; body: unknown };
        };
        f2.sender = { ...f2.sender, version: "2.25.0" };
        if (name === "startup-1.json") {
          f2.response.body = { integrations: { "Segment.io": {}, NewFlag: true } };
        }
        fs.writeFileSync(dst, `${JSON.stringify(f2, null, 2)}\n`, "utf8");
      }
      const reviewCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candReviewDir,
          "--no-worker-replay",
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: fetchNewerSegRn },
      );
      expect(reviewCode).toBe(0);
      const reviewReport = readOutReport();
      expect(reviewReport.results[0]?.verdict).toBe("NEEDS_REVIEW");
      expect(
        reviewReport.results[0]?.diffs.some(
          (d) => d.category === "response" && d.detail.includes("[startup]"),
        ),
      ).toBe(true);
      expect(reviewReport.needsIssue).toBe(true);

      // 4. Empty candidate directory -> CHECK_ERROR with non-zero exit code.
      const emptyCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candEmptyDir,
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: fetchNewerSegRn },
      );
      expect(emptyCode).toBe(1);
      const emptyReport = readOutReport();
      expect(emptyReport.results[0]?.verdict).toBe("CHECK_ERROR");
      expect(emptyReport.results[0]?.detail).toContain(candEmptyDir);
      expect(emptyReport.needsIssue).toBe(false);

      // 5. Missing candidate directory -> CHECK_ERROR with non-zero exit code.
      const missingCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candMissingDir,
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: fetchNewerSegRn },
      );
      expect(missingCode).toBe(1);
      const missingReport = readOutReport();
      expect(missingReport.results[0]?.verdict).toBe("CHECK_ERROR");
      expect(missingReport.results[0]?.detail).toContain(candMissingDir);
      expect(missingReport.needsIssue).toBe(false);

      // 6. Without --candidate-dir (both default and --record-scratch): preserves NATIVE_UPDATE_DUE.
      const noCandCode = await runDrift(
        ["--protocol", "segment", "--sender", "rn-ios", "--out-json", outJson, "--json"],
        { fetchImpl: fetchNewerSegRn },
      );
      expect(noCandCode).toBe(0);
      const noCandReport = readOutReport();
      expect(noCandReport.results[0]?.verdict).toBe("NATIVE_UPDATE_DUE");
      expect(noCandReport.needsIssue).toBe(true);

      const scratchRnCode = await runDrift(
        [
          "--protocol",
          "posthog",
          "--sender",
          "rn-ios-v1",
          "--record-scratch",
          "--out-json",
          outJson,
          "--json",
        ],
        {
          fetchImpl: async () =>
            new Response(JSON.stringify({ version: "5.2.0" }), { status: 200 }),
        },
      );
      expect(scratchRnCode).toBe(0);
      const scratchRnReport = readOutReport();
      expect(scratchRnReport.results[0]?.verdict).toBe("NATIVE_UPDATE_DUE");
      expect(scratchRnReport.needsIssue).toBe(true);

      // 7. Same-version without --same-pin stays NO_NEW_VERSION even with --candidate-dir.
      const sameVerCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candEmptyDir,
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: fetchSameSegRn },
      );
      expect(sameVerCode).toBe(0);
      const sameVerReport = readOutReport();
      expect(sameVerReport.results[0]?.verdict).toBe("NO_NEW_VERSION");
      expect(sameVerReport.needsIssue).toBe(false);

      // 8. --check-versions-only stays NATIVE_UPDATE_DUE even with --candidate-dir.
      const versionsOnlyCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candEmptyDir,
          "--check-versions-only",
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: fetchNewerSegRn },
      );
      expect(versionsOnlyCode).toBe(0);
      const versionsOnlyReport = readOutReport();
      expect(versionsOnlyReport.results[0]?.verdict).toBe("NATIVE_UPDATE_DUE");
      expect(versionsOnlyReport.needsIssue).toBe(true);

      // 9. Custom --baseline-dir + --candidate-dir works for newer v1 RN senders (e.g. posthog/rn-ios-v1),
      //    including fault outcome comparison when both directories carry fault reports.
      const phV1Base = path.join(tmpRoot, "ph-v1-base");
      const phV1Cand = path.join(tmpRoot, "ph-v1-cand");
      fs.mkdirSync(phV1Base, { recursive: true });
      fs.mkdirSync(phV1Cand, { recursive: true });
      const phRnSampleRaw = JSON.parse(
        fs.readFileSync(
          path.join(
            REPO_ROOT,
            "fixtures/posthog/rn-ios/4.87.3/recorded-ios/baseline-posthog-1.json",
          ),
          "utf8",
        ),
      ) as Record<string, unknown>;
      fs.writeFileSync(
        path.join(phV1Base, "baseline-posthog-1.json"),
        `${JSON.stringify(
          {
            ...phRnSampleRaw,
            sender: {
              ...(phRnSampleRaw.sender as Record<string, unknown>),
              id: "rn-ios-v1",
              version: "5.1.0",
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(phV1Cand, "baseline-posthog-1.json"),
        `${JSON.stringify(
          {
            ...phRnSampleRaw,
            sender: {
              ...(phRnSampleRaw.sender as Record<string, unknown>),
              id: "rn-ios-v1",
              version: "5.2.0",
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      const phV1Code = await runDrift(
        [
          "--protocol",
          "posthog",
          "--sender",
          "rn-ios-v1",
          "--baseline-dir",
          phV1Base,
          "--candidate-dir",
          phV1Cand,
          "--no-worker-replay",
          "--out-json",
          outJson,
          "--json",
        ],
        {
          fetchImpl: async () =>
            new Response(JSON.stringify({ version: "5.2.0" }), { status: 200 }),
        },
      );
      expect(phV1Code).toBe(0);
      const phV1Report = readOutReport();
      expect(phV1Report.results[0]?.verdict).toBe("COMPATIBLE");
      expect(phV1Report.results[0]?.baselineSource).toBe("custom-dir");
      expect(phV1Report.needsIssue).toBe(false);

      // Fault regression on RN candidate -> BROKEN when a previously delivered fault drops.
      fs.writeFileSync(
        path.join(phV1Base, "report.json"),
        JSON.stringify({
          fault_scenarios: [
            {
              id: "rn-429-ra",
              status: 429,
              retry_after: 2,
              attempts: 2,
              statuses: [429, 200],
              delays_s: [2.05],
              outcome: "delivered",
            },
          ],
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(phV1Cand, "report.json"),
        JSON.stringify({
          fault_scenarios: [
            {
              id: "rn-429-ra",
              status: 429,
              retry_after: 2,
              attempts: 3,
              statuses: [429, 429, 429],
              delays_s: [2.05, 2.05],
              outcome: "dropped",
            },
          ],
        }),
        "utf8",
      );
      const phV1FaultCode = await runDrift(
        [
          "--protocol",
          "posthog",
          "--sender",
          "rn-ios-v1",
          "--baseline-dir",
          phV1Base,
          "--candidate-dir",
          phV1Cand,
          "--no-worker-replay",
          "--out-json",
          outJson,
          "--json",
        ],
        {
          fetchImpl: async () =>
            new Response(JSON.stringify({ version: "5.2.0" }), { status: 200 }),
        },
      );
      expect(phV1FaultCode).toBe(0);
      const phV1FaultReport = readOutReport();
      expect(phV1FaultReport.results[0]?.verdict).toBe("BROKEN");
      expect(
        phV1FaultReport.results[0]?.diffs.some(
          (d) => d.category === "fault" && d.severity === "breaking",
        ),
      ).toBe(true);
      expect(phV1FaultReport.needsIssue).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it("fails closed on candidate provenance mismatches (stale version, wrong sender, wrong protocol, missing metadata, mixed directory) in both Worker-replay and --no-worker-replay modes", async () => {
    const segRnCommittedDir = path.join(REPO_ROOT, "fixtures/segment/rn-ios/2.24.2/recorded-ios");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-rn-prov-"));
    const outJson = path.join(tmpRoot, "report.json");
    const fetchNewerSegRn: typeof fetch = async () =>
      new Response(JSON.stringify({ version: "2.25.0" }), { status: 200 });

    const allFiles = fs.readdirSync(segRnCommittedDir).filter((n) => n.endsWith(".json"));
    const fixtureFiles = allFiles.filter((n) => !n.endsWith(".rows.json"));

    const writeCandidateDir = (
      name: string,
      mutate: (
        fileName: string,
        raw: Record<string, unknown>,
        idx: number,
      ) => Record<string, unknown>,
    ): string => {
      const dir = path.join(tmpRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      fixtureFiles.forEach((fileName, idx) => {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(segRnCommittedDir, fileName), "utf8"),
        ) as Record<string, unknown>;
        const next = mutate(fileName, parsed, idx);
        fs.writeFileSync(path.join(dir, fileName), `${JSON.stringify(next, null, 2)}\n`, "utf8");
      });
      return dir;
    };

    const readOutReport = () =>
      JSON.parse(fs.readFileSync(outJson, "utf8")) as {
        needsIssue: boolean;
        results: { verdict: string; detail: string }[];
      };

    const assertRejectedBothModes = async (dir: string, expectedSnippet: string) => {
      for (const extraArgs of [[], ["--no-worker-replay"]]) {
        const code = await runDrift(
          [
            "--protocol",
            "segment",
            "--sender",
            "rn-ios",
            "--candidate-dir",
            dir,
            ...extraArgs,
            "--out-json",
            outJson,
            "--json",
          ],
          { fetchImpl: fetchNewerSegRn },
        );
        expect(code, `${dir} (${extraArgs.join(" ") || "worker-replay"})`).toBe(1);
        const rep = readOutReport();
        expect(rep.results[0]?.verdict).toBe("CHECK_ERROR");
        expect(rep.results[0]?.detail).toContain(expectedSnippet);
        expect(rep.needsIssue).toBe(false);
      }
    };

    try {
      // 1. Stale version (unchanged 2.24.2 recording when registry latest is 2.25.0).
      const staleDir = writeCandidateDir("stale-2.24.2", (_f, raw) => raw);
      await assertRejectedBothModes(staleDir, 'expected sender.version="2.25.0", got "2.24.2"');

      // 1b. With --same-pin, the 2.24.2 candidate matches target version 2.24.2 -> COMPATIBLE.
      for (const name of allFiles) {
        if (name.endsWith(".rows.json")) {
          fs.copyFileSync(path.join(segRnCommittedDir, name), path.join(staleDir, name));
        }
      }
      const samePinCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          staleDir,
          "--same-pin",
          "--no-worker-replay",
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: fetchNewerSegRn },
      );
      expect(samePinCode).toBe(0);
      expect(readOutReport().results[0]?.verdict).toBe("COMPATIBLE");

      // 2. Wrong sender (`rn-android` fixtures passed for `--sender rn-ios`).
      const wrongSenderDir = writeCandidateDir("wrong-sender", (_f, raw) => ({
        ...raw,
        sender: {
          ...(raw.sender as Record<string, unknown>),
          id: "rn-android",
          version: "2.25.0",
        },
      }));
      await assertRejectedBothModes(
        wrongSenderDir,
        'expected sender.id="rn-ios", got "rn-android"',
      );

      // 3. Wrong protocol (explicit `protocol: "posthog"` or wrong package).
      const wrongProtoDir = writeCandidateDir("wrong-proto", (_f, raw) => ({
        ...raw,
        protocol: "posthog",
        sender: {
          ...(raw.sender as Record<string, unknown>),
          version: "2.25.0",
        },
      }));
      await assertRejectedBothModes(wrongProtoDir, 'expected protocol="segment", got "posthog"');

      const wrongPkgDir = writeCandidateDir("wrong-pkg", (_f, raw) => ({
        ...raw,
        sender: {
          ...(raw.sender as Record<string, unknown>),
          package: "posthog-react-native",
          version: "2.25.0",
        },
      }));
      await assertRejectedBothModes(
        wrongPkgDir,
        'expected sender.package="@segment/analytics-react-native", got "posthog-react-native"',
      );

      // 4. Missing sender metadata.
      const missingSenderDir = writeCandidateDir("missing-sender", (_f, raw, idx) => {
        if (idx === 0) {
          const copy = { ...raw };
          delete copy.sender;
          return copy;
        }
        return {
          ...raw,
          sender: { ...(raw.sender as Record<string, unknown>), version: "2.25.0" },
        };
      });
      await assertRejectedBothModes(missingSenderDir, "missing sender metadata");

      // 5. Mixed directory (17 valid rn-ios@2.25.0 captures + 1 stale 2.24.2 or rn-android capture).
      const mixedDir = writeCandidateDir("mixed-dir", (fileName, raw) => ({
        ...raw,
        sender: {
          ...(raw.sender as Record<string, unknown>),
          id: fileName === "startup-2.json" ? "rn-android" : "rn-ios",
          version: "2.25.0",
        },
      }));
      await assertRejectedBothModes(mixedDir, "startup-2.json");
      await assertRejectedBothModes(mixedDir, 'expected sender.id="rn-ios", got "rn-android"');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("fails closed on malformed/invalid capture files while skipping known companion files in both Worker-replay and --no-worker-replay modes", async () => {
    const segRnCommittedDir = path.join(REPO_ROOT, "fixtures/segment/rn-ios/2.24.2/recorded-ios");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-rn-corrupt-"));
    const candDir = path.join(tmpRoot, "cand");
    const outJson = path.join(tmpRoot, "report.json");
    const fetchNewerSegRn: typeof fetch = async () =>
      new Response(JSON.stringify({ version: "2.25.0" }), { status: 200 });

    const allFiles = fs.readdirSync(segRnCommittedDir).filter((n) => n.endsWith(".json"));

    const readOutReport = () =>
      JSON.parse(fs.readFileSync(outJson, "utf8")) as {
        needsIssue: boolean;
        results: { verdict: string; detail: string }[];
      };

    try {
      fs.mkdirSync(path.join(candDir, "results"), { recursive: true });
      for (const name of allFiles) {
        const src = path.join(segRnCommittedDir, name);
        const dst = path.join(candDir, name);
        if (name.endsWith(".rows.json")) {
          fs.copyFileSync(src, dst);
          continue;
        }
        const raw = JSON.parse(fs.readFileSync(src, "utf8")) as Record<string, unknown>;
        raw.sender = { ...(raw.sender as Record<string, unknown>), version: "2.25.0" };
        fs.writeFileSync(dst, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
      }

      // 1. Known non-capture companion/report/metadata files must be safely ignored.
      fs.writeFileSync(path.join(candDir, "run.json"), JSON.stringify({ scenario: "startup" }));
      fs.writeFileSync(path.join(candDir, "session.json"), JSON.stringify({ id: "sess-1" }));
      fs.writeFileSync(path.join(candDir, "report.json"), JSON.stringify({ summary: "ok" }));
      fs.writeFileSync(path.join(candDir, "meta.json"), JSON.stringify({ meta: true }));
      fs.writeFileSync(path.join(candDir, "startup.meta.json"), JSON.stringify({ meta: true }));
      fs.writeFileSync(path.join(candDir, "startup.calls.json"), JSON.stringify({ calls: [] }));
      fs.writeFileSync(
        path.join(candDir, "results", "faults.json"),
        JSON.stringify({ fault_scenarios: [] }),
      );

      const withCompanionsCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candDir,
          "--no-worker-replay",
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: fetchNewerSegRn },
      );
      expect(withCompanionsCode).toBe(0);
      expect(readOutReport().results[0]?.verdict).toBe("COMPATIBLE");

      // 2. Adding a corrupt capture JSON file (`{`) MUST fail closed (CHECK_ERROR, exit 1)
      //    identifying the exact file path in BOTH Worker-replay and --no-worker-replay modes.
      const corruptFile = path.join(candDir, "corrupt-capture.json");
      fs.writeFileSync(corruptFile, "{", "utf8");

      for (const extraArgs of [[], ["--no-worker-replay"]]) {
        const corruptCode = await runDrift(
          [
            "--protocol",
            "segment",
            "--sender",
            "rn-ios",
            "--candidate-dir",
            candDir,
            ...extraArgs,
            "--out-json",
            outJson,
            "--json",
          ],
          { fetchImpl: fetchNewerSegRn },
        );
        expect(corruptCode, `corrupt (${extraArgs.join(" ") || "worker-replay"})`).toBe(1);
        const rep = readOutReport();
        expect(rep.results[0]?.verdict).toBe("CHECK_ERROR");
        expect(rep.results[0]?.detail).toContain(corruptFile);
        expect(rep.needsIssue).toBe(false);
      }

      // Direct loader & Worker replay helper also fail closed rather than silently skipping.
      await expect(buildSnapshotFromFixtureDir(segmentManifest, candDir)).rejects.toThrow(
        /corrupt-capture\.json/,
      );
      expect(() =>
        replayFixtureDirThroughWorker({
          manifest: segmentManifest,
          fixtureDir: candDir,
          repoRoot: REPO_ROOT,
        }),
      ).toThrow(/corrupt-capture\.json/);

      fs.rmSync(corruptFile);

      // 3. Valid JSON that is NOT a Format 2 fixture (e.g. stray capture file) MUST also fail closed.
      const strayInvalid = path.join(candDir, "stray-invalid.json");
      fs.writeFileSync(strayInvalid, JSON.stringify({ unexpected: true }), "utf8");

      for (const extraArgs of [[], ["--no-worker-replay"]]) {
        const strayCode = await runDrift(
          [
            "--protocol",
            "segment",
            "--sender",
            "rn-ios",
            "--candidate-dir",
            candDir,
            ...extraArgs,
            "--out-json",
            outJson,
            "--json",
          ],
          { fetchImpl: fetchNewerSegRn },
        );
        expect(strayCode, `stray (${extraArgs.join(" ") || "worker-replay"})`).toBe(1);
        const rep = readOutReport();
        expect(rep.results[0]?.verdict).toBe("CHECK_ERROR");
        expect(rep.results[0]?.detail).toContain(strayInvalid);
        expect(rep.needsIssue).toBe(false);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("supports explicit --candidate-version with --candidate-dir without redundant registry fetches and enforces provenance & --same-pin checks", async () => {
    // parseDriftArgs validation
    expect(parseDriftArgs(["--candidate-version", "2.25.0"]).ok).toBe(false);
    expect(
      parseDriftArgs([
        "--protocol",
        "segment",
        "--sender",
        "rn-ios",
        "--candidate-dir",
        "/tmp/cand",
        "--candidate-version",
      ]).ok,
    ).toBe(false);
    const parsedOk = parseDriftArgs([
      "--protocol",
      "segment",
      "--sender",
      "rn-ios",
      "--candidate-dir",
      "/tmp/cand",
      "--candidate-version=2.25.0",
    ]);
    expect(parsedOk.ok).toBe(true);
    if (parsedOk.ok) expect(parsedOk.candidateVersion).toBe("2.25.0");

    const segRnCommittedDir = path.join(REPO_ROOT, "fixtures/segment/rn-ios/2.24.2/recorded-ios");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-cand-ver-"));
    const candDir = path.join(tmpRoot, "cand-2.25.0");
    const outJson = path.join(tmpRoot, "report.json");
    try {
      fs.mkdirSync(candDir, { recursive: true });
      for (const name of fs.readdirSync(segRnCommittedDir)) {
        if (!name.endsWith(".json")) continue;
        const src = path.join(segRnCommittedDir, name);
        const dst = path.join(candDir, name);
        if (name.endsWith(".rows.json")) {
          fs.copyFileSync(src, dst);
          continue;
        }
        const f2 = JSON.parse(fs.readFileSync(src, "utf8")) as {
          sender: Record<string, unknown>;
        };
        f2.sender = { ...f2.sender, version: "2.25.0" };
        fs.writeFileSync(dst, `${JSON.stringify(f2, null, 2)}\n`, "utf8");
      }

      let fetchCount = 0;
      const failIfFetched: typeof fetch = async () => {
        fetchCount += 1;
        throw new Error("registry should not be queried when --candidate-version is passed");
      };

      // 1. Explicit --candidate-version 2.25.0 compares offline with 0 fetches.
      const okCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candDir,
          "--candidate-version",
          "2.25.0",
          "--no-worker-replay",
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: failIfFetched },
      );
      expect(okCode).toBe(0);
      expect(fetchCount).toBe(0);
      const okReport = JSON.parse(fs.readFileSync(outJson, "utf8")) as {
        results: { verdict: string; latestVersion: string; detail: string }[];
      };
      expect(okReport.results[0]?.verdict).toBe("COMPATIBLE");
      expect(okReport.results[0]?.latestVersion).toBe("2.25.0");

      // 2. Provenance mismatch (--candidate-version 2.26.0 vs fixtures labeled 2.25.0) -> CHECK_ERROR (exit 1).
      const mismatchCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candDir,
          "--candidate-version",
          "2.26.0",
          "--no-worker-replay",
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: failIfFetched },
      );
      expect(mismatchCode).toBe(1);
      expect(fetchCount).toBe(0);
      const mismatchReport = JSON.parse(fs.readFileSync(outJson, "utf8")) as {
        results: { verdict: string; detail: string }[];
      };
      expect(mismatchReport.results[0]?.verdict).toBe("CHECK_ERROR");
      expect(mismatchReport.results[0]?.detail).toContain('expected sender.version="2.26.0"');

      // 3. --same-pin with non-pinned --candidate-version -> CHECK_ERROR (exit 1).
      const badSamePinCode = await runDrift(
        [
          "--protocol",
          "segment",
          "--sender",
          "rn-ios",
          "--candidate-dir",
          candDir,
          "--candidate-version",
          "2.25.0",
          "--same-pin",
          "--no-worker-replay",
          "--out-json",
          outJson,
          "--json",
        ],
        { fetchImpl: failIfFetched },
      );
      expect(badSamePinCode).toBe(1);
      expect(fetchCount).toBe(0);
      const badSamePinReport = JSON.parse(fs.readFileSync(outJson, "utf8")) as {
        results: { verdict: string; detail: string }[];
      };
      expect(badSamePinReport.results[0]?.verdict).toBe("CHECK_ERROR");
      expect(badSamePinReport.results[0]?.detail).toContain(
        "--same-pin requires --candidate-version",
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
