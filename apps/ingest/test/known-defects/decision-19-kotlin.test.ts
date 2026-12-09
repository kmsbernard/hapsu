/**
 * Current behavior, decision 19 undecided.
 *
 * analytics-kotlin is not on the library list, so the stored track has no country_code.
 * The work-plan row is Undecided. This test records that behavior and names no option.
 * When the decision is made, update this test deliberately.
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

describe("decision 19", () => {
  it("current behavior, decision 19 undecided", async () => {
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
    const row = streams.eventRows[0] as Record<string, unknown> | undefined;
    expect(res.status).toBe(200);
    expect(row).toBeTruthy();
    expect(row?.country_code ?? null).toBeNull();
  });
});
