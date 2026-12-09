/**
 * Open decision 16. An event older than 30 days is answered 200 and stored at arrival time
 * (time_basis reset_past; original_at keeps the client's time). The same happens for a
 * PostHog batch marked historical_migration. Spec 6.3 does reset the stored time. The finding
 * is that the caller is not told, so a history replay lands on today's date.
 *
 * The pin is the worker response plus the stored row. It goes red when that silent rewrite
 * stops: the body says the time was reset, the request is refused, or the stored time stays
 * the client's. Keeping the behavior and only documenting it leaves the pin in place until
 * the Found row is withdrawn.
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
  readonly status: number;
  readonly body: unknown;
  readonly row: Record<string, unknown> | undefined;
}

function bareSuccess(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const keys = Object.keys(body).sort();
  if (keys.length !== 1) return false;
  if (keys[0] === "success") return (body as { success?: unknown }).success === true;
  if (keys[0] === "status") return (body as { status?: unknown }).status === 1;
  return false;
}

/** Accepted, stored at arrival, and the body does not mention the reset. */
function silentArrival(stored: Stored): boolean {
  const row = stored.row;
  if (stored.status !== 200 || !row || !bareSuccess(stored.body)) return false;
  if (row.time_basis !== "reset_past") return false;
  const occurred = String(row.occurred_at);
  const received = String(row.received_at);
  const original = String(row.original_at ?? "");
  return occurred === received && original.slice(0, 4) === "2020";
}

async function sendSegment(): Promise<Stored> {
  const streams = fakeStreams();
  captureLogs();
  const res = await post(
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
  const body: unknown = await res.json();
  return { status: res.status, body, row: streams.eventRows[0] as Record<string, unknown> };
}

async function sendPostHog(): Promise<Stored> {
  const streams = fakeStreams();
  captureLogs();
  const res = await post(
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
  const body: unknown = await res.json();
  return { status: res.status, body, row: streams.eventRows[0] as Record<string, unknown> };
}

describe("decision 16 old events", () => {
  it("the worker answers both old events", async () => {
    const segment = await sendSegment();
    const posthog = await sendPostHog();
    expect(segment.status).toBeGreaterThanOrEqual(200);
    expect(posthog.status).toBeGreaterThanOrEqual(200);
  });

  it.fails("decision-16-silent-reset-past", async () => {
    const segment = await sendSegment();
    const posthog = await sendPostHog();
    expect(silentArrival(segment)).toBe(false);
    expect(silentArrival(posthog)).toBe(false);
  });
});
