import { bytesToUtf8, type Call, type ProtocolHarness, type RawRequest } from "@hapsu/harness/core";
import { posthogManifest, segmentManifest } from "@hapsu/harness/protocols";

export interface ExpectedEvent {
  readonly event_id: string;
  readonly source_protocol: "segment" | "posthog";
  readonly event_kind: "track" | "identify";
  readonly event_name: string;
  readonly distinct_id: string;
}

export interface RenderedIngestBatch {
  readonly protocol: "segment" | "posthog";
  readonly checkName: string;
  readonly request: RawRequest;
  readonly eventCount: number;
  readonly isAccepted: (status: number, body: Record<string, unknown> | null) => boolean;
}

export interface IngestFixture {
  readonly runId: string;
  readonly segAnonId: string;
  readonly segUserId: string;
  readonly phAnonId: string;
  readonly phUserId: string;
  readonly segmentBatch: Record<string, unknown>;
  readonly posthogBatch: Record<string, unknown>;
  readonly expectedEvents: readonly ExpectedEvent[];
  readonly expectedEdgeEventIds: readonly string[];
  /** Renders ready-to-send wire requests through each protocol manifest's `wire.render` (H8, §6.4). */
  renderRequests(writeKey: string): readonly RenderedIngestBatch[];
}

function renderSync(
  manifest: ProtocolHarness,
  calls: readonly Call[],
  options: {
    readonly key: string;
    readonly now: Date;
    readonly eventIds: readonly string[];
    readonly senderId: string;
  },
): RawRequest {
  const render = manifest.wire.render;
  if (!render) {
    throw new Error(`Protocol manifest "${manifest.protocol}" does not implement wire.render`);
  }
  const rendered = render(calls, options);
  if (rendered instanceof Promise) {
    throw new Error(`Expected synchronous wire.render for protocol "${manifest.protocol}"`);
  }
  return rendered;
}

function parseRenderedJson(req: RawRequest): Record<string, unknown> {
  return JSON.parse(bytesToUtf8(req.body ?? new Uint8Array(0))) as Record<string, unknown>;
}

/**
 * Builds deterministic Segment + PostHog batches (6 events, 2 identify edges) for one E2E run
 * strictly via each protocol manifest's `wire.render` (H8, §6.4, §10) so SDK versions and wire
 * envelopes have a single source of truth.
 */
export function buildIngestFixture(runId: string, now: Date): IngestFixture {
  const segAnonId = `e2e-seg-anon-${runId}`;
  const segUserId = `e2e-seg-user-${runId}`;
  const phAnonId = `e2e-ph-anon-${runId}`;
  const phUserId = `e2e-ph-user-${runId}`;

  const t = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();

  const segEventIds = [`e2e-${runId}-seg-1`, `e2e-${runId}-seg-2`, `e2e-${runId}-seg-3`] as const;
  const phEventIds = [`e2e-${runId}-ph-1`, `e2e-${runId}-ph-2`, `e2e-${runId}-ph-3`] as const;

  const segCalls: readonly Call[] = [
    {
      kind: "track",
      name: "e2e_segment_signup",
      anonymousId: segAnonId,
      timestamp: t(-3000),
      properties: { run_id: runId, amount: 42 },
    },
    {
      kind: "identify",
      user: segUserId,
      anonymousId: segAnonId,
      timestamp: t(-2000),
      traits: { plan: "e2e" },
      edge: true,
    },
    {
      kind: "track",
      name: "e2e_segment_purchase",
      user: segUserId,
      anonymousId: segAnonId,
      timestamp: t(-1000),
      properties: { run_id: runId, amount: 99 },
    },
  ];

  const phCalls: readonly Call[] = [
    {
      kind: "track",
      name: "e2e_posthog_view",
      anonymousId: phAnonId,
      timestamp: t(-3000),
      properties: { run_id: runId, count: 7 },
    },
    {
      kind: "identify",
      user: phUserId,
      anonymousId: phAnonId,
      timestamp: t(-2000),
      traits: { tier: "pro" },
      properties: { run_id: runId },
      edge: true,
    },
    {
      kind: "track",
      name: "e2e_posthog_action",
      user: phUserId,
      timestamp: t(-1000),
      properties: { run_id: runId, score: 3.5 },
    },
  ];

  const renderRequests = (writeKey: string): readonly RenderedIngestBatch[] => {
    const segReq = renderSync(segmentManifest, segCalls, {
      key: writeKey,
      now,
      eventIds: segEventIds,
      senderId: "python",
    });
    const phReq = renderSync(posthogManifest, phCalls, {
      key: writeKey,
      now,
      eventIds: phEventIds,
      senderId: "rn-ios",
    });

    return [
      {
        protocol: "segment",
        checkName: "segment_batch_accepted",
        request: segReq,
        eventCount: segCalls.length,
        isAccepted: (status, body) => status === 200 && body?.success === true,
      },
      {
        protocol: "posthog",
        checkName: "posthog_batch_accepted",
        request: phReq,
        eventCount: phCalls.length,
        isAccepted: (status, body) => status === 200 && body?.status === 1,
      },
    ];
  };

  // Preview batches rendered with each manifest's fake key (never a live credential).
  const [segPreview, phPreview] = renderRequests(
    segmentManifest.wire.fakeKeys.python ?? "wk_e2e_preview",
  );
  if (!segPreview || !phPreview) {
    throw new Error("Expected rendered Segment and PostHog preview batches");
  }
  const segmentBatch = parseRenderedJson(segPreview.request);
  const posthogBatch = parseRenderedJson(phPreview.request);

  const toExpected = (
    protocol: "segment" | "posthog",
    calls: readonly Call[],
    ids: readonly string[],
  ): ExpectedEvent[] =>
    calls.map((call, idx) => ({
      event_id: ids[idx] as string,
      source_protocol: protocol,
      event_kind: call.kind === "identify" ? "identify" : "track",
      event_name: call.kind === "identify" ? "$identify" : (call.name ?? ""),
      distinct_id: call.user ?? call.anonymousId ?? "",
    }));

  const expectedEvents: ExpectedEvent[] = [
    ...toExpected("segment", segCalls, segEventIds),
    ...toExpected("posthog", phCalls, phEventIds),
  ];

  const expectedEdgeEventIds = [
    ...segCalls.flatMap((c, i) => (c.edge ? [segEventIds[i] as string] : [])),
    ...phCalls.flatMap((c, i) => (c.edge ? [phEventIds[i] as string] : [])),
  ];

  return {
    runId,
    segAnonId,
    segUserId,
    phAnonId,
    phUserId,
    segmentBatch,
    posthogBatch,
    expectedEvents,
    expectedEdgeEventIds,
    renderRequests,
  };
}
