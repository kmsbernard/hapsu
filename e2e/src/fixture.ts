export interface ExpectedEvent {
  readonly event_id: string;
  readonly source_protocol: "segment" | "posthog";
  readonly event_kind: "track" | "identify";
  readonly event_name: string;
  readonly distinct_id: string;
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
}

/** Builds deterministic Segment + PostHog batches (6 events, 2 identify edges) for one E2E run. */
export function buildIngestFixture(runId: string, now: Date): IngestFixture {
  const segAnonId = `e2e-seg-anon-${runId}`;
  const segUserId = `e2e-seg-user-${runId}`;
  const phAnonId = `e2e-ph-anon-${runId}`;
  const phUserId = `e2e-ph-user-${runId}`;

  const t = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();

  const segTrackAnonId = `e2e-${runId}-seg-1`;
  const segIdentifyId = `e2e-${runId}-seg-2`;
  const segTrackUserId = `e2e-${runId}-seg-3`;
  const phTrackAnonId = `e2e-${runId}-ph-1`;
  const phIdentifyId = `e2e-${runId}-ph-2`;
  const phTrackUserId = `e2e-${runId}-ph-3`;

  const segContext = { library: { name: "analytics-python", version: "2.3.3" } };
  const segmentBatch = {
    sentAt: t(0),
    batch: [
      {
        type: "track",
        event: "e2e_segment_signup",
        anonymousId: segAnonId,
        messageId: segTrackAnonId,
        timestamp: t(-3000),
        properties: { run_id: runId, amount: 42 },
        context: segContext,
      },
      {
        type: "identify",
        userId: segUserId,
        anonymousId: segAnonId,
        messageId: segIdentifyId,
        timestamp: t(-2000),
        traits: { plan: "e2e" },
        context: segContext,
      },
      {
        type: "track",
        event: "e2e_segment_purchase",
        userId: segUserId,
        anonymousId: segAnonId,
        messageId: segTrackUserId,
        timestamp: t(-1000),
        properties: { run_id: runId, amount: 99 },
        context: segContext,
      },
    ],
  };

  const rnProps = {
    $lib: "posthog-react-native",
    $lib_version: "4.87.3",
    $os_name: "iOS",
    $os_version: "18.1",
    $app_version: "1.0.0",
  };
  const pyProps = {
    $lib: "posthog-python",
    $lib_version: "7.91.4",
    $is_identified: true,
  };
  const posthogBatch = {
    sent_at: t(0),
    batch: [
      {
        event: "e2e_posthog_view",
        distinct_id: phAnonId,
        uuid: phTrackAnonId,
        timestamp: t(-3000),
        properties: { ...rnProps, run_id: runId, count: 7 },
      },
      {
        event: "$identify",
        distinct_id: phUserId,
        uuid: phIdentifyId,
        timestamp: t(-2000),
        properties: {
          ...rnProps,
          $anon_distinct_id: phAnonId,
          $set: { tier: "pro" },
          run_id: runId,
        },
      },
      {
        event: "e2e_posthog_action",
        distinct_id: phUserId,
        uuid: phTrackUserId,
        timestamp: t(-1000),
        properties: { ...pyProps, run_id: runId, score: 3.5 },
      },
    ],
  };

  const expectedEvents: ExpectedEvent[] = [
    {
      event_id: segTrackAnonId,
      source_protocol: "segment",
      event_kind: "track",
      event_name: "e2e_segment_signup",
      distinct_id: segAnonId,
    },
    {
      event_id: segIdentifyId,
      source_protocol: "segment",
      event_kind: "identify",
      event_name: "$identify",
      distinct_id: segUserId,
    },
    {
      event_id: segTrackUserId,
      source_protocol: "segment",
      event_kind: "track",
      event_name: "e2e_segment_purchase",
      distinct_id: segUserId,
    },
    {
      event_id: phTrackAnonId,
      source_protocol: "posthog",
      event_kind: "track",
      event_name: "e2e_posthog_view",
      distinct_id: phAnonId,
    },
    {
      event_id: phIdentifyId,
      source_protocol: "posthog",
      event_kind: "identify",
      event_name: "$identify",
      distinct_id: phUserId,
    },
    {
      event_id: phTrackUserId,
      source_protocol: "posthog",
      event_kind: "track",
      event_name: "e2e_posthog_action",
      distinct_id: phUserId,
    },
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
    expectedEdgeEventIds: [segIdentifyId, phIdentifyId],
  };
}
