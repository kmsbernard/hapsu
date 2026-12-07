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
import { revenuecatManifest, segmentManifest } from "../protocols/index.ts";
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
    // Decision 5: only NEEDS_REVIEW or BROKEN triggers a GitHub issue.
    expect(report.needsIssue).toBe(false);
    expect(formatDriftMarkdown(report)).toContain("COMPATIBLE_WITH_ADDITIONS");
  });

  it("sets needsIssue=true on NEEDS_REVIEW or BROKEN and parses CLI flags strictly", async () => {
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

    // Version-only update -> UPDATE_AVAILABLE (non-issue) and registry outage -> CHECK_ERROR (non-issue, B1/N19).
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
    expect(versionOnly.needsIssue).toBe(false);

    // Real Format 2 fixture directory snapshot builds cleanly and compares COMPATIBLE with itself (B1).
    const rcFixturesDir = path.resolve(
      import.meta.dirname,
      "../../fixtures/revenuecat/webhook/1.0/constructed",
    );
    const rcSnap = await buildSnapshotFromFixtureDir(revenuecatManifest, rcFixturesDir);
    expect(rcSnap.requests.length).toBeGreaterThan(0);
    expect(rcSnap.rows.length).toBeGreaterThan(0);
    expect(compareRecordingsNormalized(rcSnap, rcSnap).verdict).toBe("COMPATIBLE");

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
