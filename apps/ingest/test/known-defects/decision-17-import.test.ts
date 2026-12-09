/**
 * Current behavior, decision 17 undecided.
 *
 * POST /v1/import answers 404. The SDKs were not run; the body is the batch shape
 * POST /v1/batch accepts. The work-plan row is Undecided. This test records that
 * behavior and names no option. When the decision is made, update this test deliberately.
 */
import { describe, expect, it } from "vitest";
import { basic, captureLogs, fakeStreams, json, post, SEGMENT_KEY } from "../shell/helpers.ts";

const body = {
  batch: [
    {
      type: "track",
      event: "Order Completed",
      userId: "user-import",
      messageId: "msg-import",
      timestamp: "2026-12-01T00:00:00.000Z",
      context: { library: { name: "analytics-ruby", version: "2.2.0" } },
    },
  ],
};

describe("decision 17", () => {
  it("current behavior, decision 17 undecided", async () => {
    const streams = fakeStreams();
    captureLogs();
    const res = await post("/v1/import", json(body), {
      headers: { authorization: basic(SEGMENT_KEY) },
    });
    expect(res.status).toBe(404);
    expect(streams.eventRows).toHaveLength(0);
  });
});
