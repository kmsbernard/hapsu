import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSnapshotFromFixtureDir,
  evaluateSdkDrift,
  fetchLatestRegistryVersion,
  parseDriftArgs,
} from "../cli/drift.ts";
import {
  classifyRetryAttempts,
  compareRecordingsNormalized,
  driftNeedsIssue,
  formatDriftMarkdown,
  type NormalizedRecordingSnapshot,
  type ProtocolHarness,
} from "../core/index.ts";
import { posthogManifest, revenuecatManifest, segmentManifest } from "../protocols/index.ts";
import { BUILTIN_RUNTIMES } from "../runtimes/index.ts";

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

  it("produces NO_NEW_VERSION, COMPATIBLE_WITH_ADDITIONS, NATIVE_UPDATE_DUE, and NOT_MONITORED without opening an issue", async () => {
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
    // Amendment 14: these verdicts are not issue verdicts.
    expect(report.needsIssue).toBe(false);
    expect(formatDriftMarkdown(report)).toContain("COMPATIBLE_WITH_ADDITIONS");
  });

  it("sets needsIssue=true on UPDATE_AVAILABLE, NEEDS_REVIEW, or BROKEN and parses CLI flags strictly", async () => {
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
    // with canonical journey scenario slugs (matching poc/5/web-recorder/record.mjs).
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
    // 1. Losing `context.library.name` on `track` alone inside a mixed `[identify, track]` batch
    //    must report BROKEN on `batch-numeric-ids-plain:track`.
    // 2. Splitting the same `[identify, track]` batch into two separate 1-event batch requests
    //    must report COMPATIBLE (0 diffs).
    const segPyFile = path.resolve(
      import.meta.dirname,
      "../../fixtures/segment/python/2.4.0/recorded/batch-numeric-ids-plain.json",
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
        path.join(tmpBasePy, "batch-numeric-ids-plain.json"),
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
        path.join(tmpLossPy, "batch-numeric-ids-plain.json"),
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

      // Case 2: split the single 2-event batch into two 1-event batches (same scenario).
      for (let i = 0; i < origBody.batch.length; i++) {
        const splitBody = { ...origBody, batch: [origBody.batch[i]] };
        const splitText = JSON.stringify(splitBody);
        fs.writeFileSync(
          path.join(tmpSplitPy, `batch-numeric-ids-plain-0${i + 1}.json`),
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
            d.detail.includes("batch-numeric-ids-plain:track") &&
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
