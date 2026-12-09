/**
 * Open decision 19. A library that is not in libraries.ts is neither client nor server, so
 * it gets no country_code and no observed edge. analytics-kotlin, Segment's current Android
 * SDK, is not on the list. A constructed track was the evidence; no device was installed.
 *
 * The pin sends that track through the worker with request geo. The correct behavior for
 * this client SDK is country_code from that geo. An observed edge is not asserted: observed
 * edges are emitted for server libraries, and classifying Kotlin as a server would be wrong.
 */
import { describe, expect, it } from "vitest";
import {
  basic,
  captureLogs,
  fakeStreams,
  json,
  post,
  SEGMENT_KEY,
  SEOUL_CF,
} from "../shell/helpers.ts";

async function sendKotlin(): Promise<{ status: number; row: Record<string, unknown> | undefined }> {
  const streams = fakeStreams();
  captureLogs();
  const res = await post(
    "/v1/track",
    json({
      event: "Application Opened",
      userId: "user-1",
      anonymousId: "anon-1",
      messageId: "msg-kotlin",
      timestamp: "2026-12-09T00:00:00.000Z",
      context: {
        library: { name: "analytics-kotlin", version: "1.22.0" },
        os: { name: "Android", version: "14" },
      },
    }),
    { headers: { authorization: basic(SEGMENT_KEY) }, cf: SEOUL_CF },
  );
  return { status: res.status, row: streams.eventRows[0] as Record<string, unknown> | undefined };
}

describe("decision 19 analytics-kotlin", () => {
  it("stores the track", async () => {
    const outcome = await sendKotlin();
    expect(outcome.status).toBe(200);
    expect(outcome.row).toBeTruthy();
  });

  it.fails("decision-19-analytics-kotlin", async () => {
    const outcome = await sendKotlin();
    expect(outcome.row?.country_code).toBe("KR");
  });
});
