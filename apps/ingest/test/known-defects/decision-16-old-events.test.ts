/**
 * Current behavior, decision 16 undecided.
 *
 * An event older than 30 days, including a PostHog batch marked historical_migration,
 * is stored with time_basis reset_past and occurred_at equal to received_at.
 * The work-plan row is Undecided. This test records that behavior and names no option.
 * When the decision is made, update this test deliberately.
 */
import { describe, expect, it } from "vitest";
import {
  basic,
  captureLogs,
  fakeStreams,
  json,
  POSTHOG_KEY,
  post,
  SEGMENT_KEY,
} from "../shell/helpers.ts";

interface Stored {
  readonly row: Record<string, unknown> | undefined;
}

async function sendSegment(): Promise<Stored> {
  const streams = fakeStreams();
  captureLogs();
  await post(
    "/v1/batch",
    json({
      batch: [
        {
          type: "track",
          event: "Order Completed",
          userId: "user-old",
          messageId: "msg-old",
          timestamp: "2020-01-01T00:00:00.000Z",
          context: { library: { name: "analytics-python", version: "2.4.0" } },
        },
      ],
    }),
    { headers: { authorization: basic(SEGMENT_KEY) } },
  );
  return { row: streams.eventRows[0] as Record<string, unknown> };
}

async function sendPostHog(): Promise<Stored> {
  const streams = fakeStreams();
  captureLogs();
  await post(
    "/batch/",
    json({
      api_key: POSTHOG_KEY,
      historical_migration: true,
      sent_at: new Date().toISOString(),
      batch: [
        {
          event: "order_completed",
          distinct_id: "user-old",
          uuid: "0192f0c0-0000-7000-8000-000000000016",
          timestamp: "2020-01-01T00:00:00.000Z",
          properties: { $lib: "posthog-python", $lib_version: "7.91.4" },
        },
      ],
    }),
  );
  return { row: streams.eventRows[0] as Record<string, unknown> };
}

describe("decision 16", () => {
  it("current behavior, decision 16 undecided", async () => {
    for (const outcome of [await sendSegment(), await sendPostHog()]) {
      expect(outcome.row?.time_basis).toBe("reset_past");
      expect(outcome.row?.occurred_at).toBe(outcome.row?.received_at);
    }
  });
});
