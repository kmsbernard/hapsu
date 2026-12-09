/**
 * Open decision 17. Segment POST /v1/import is not a route, so the worker answers 404.
 * analytics-ruby, analytics-java, Analytics.NET, and the classic Android SDK are reported
 * to post historical batches there. None of those SDKs was run. The pin sends the same
 * batch body POST /v1/batch accepts, which is the body those SDKs post, and expects the
 * route to store it. A 404 drops the batch.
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

async function postImport(): Promise<{ status: number; stored: number }> {
  const streams = fakeStreams();
  captureLogs();
  const res = await post("/v1/import", json(body), {
    headers: { authorization: basic(SEGMENT_KEY) },
  });
  return { status: res.status, stored: streams.eventRows.length };
}

describe("decision 17 Segment import", () => {
  it("the import path answers", async () => {
    const outcome = await postImport();
    expect(outcome.status).toBeGreaterThanOrEqual(200);
  });

  it.fails("decision-17-segment-import", async () => {
    const outcome = await postImport();
    expect(outcome.status).toBe(200);
    expect(outcome.stored).toBeGreaterThan(0);
  });
});
