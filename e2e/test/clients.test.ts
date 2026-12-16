import { posthogManifest, segmentManifest } from "@hapsu/harness/protocols";
import { describe, expect, it } from "vitest";
import {
  buildIngestFixture,
  listInstanceResources,
  triggerWorkflow,
  WORKFLOW_POLL_ATTEMPTS,
  WORKFLOW_POLL_RETRY_MS,
  waitWorkflowInstance,
} from "../src/clients.ts";
import { Redactor } from "../src/redact.ts";

const INSTANCE = "hapsu-e2eabc123";
const ACCOUNT = "account-secret-123";
const TOKEN = "token-secret-456";
const redactor = new Redactor({ account: ACCOUNT, token: TOKEN });

describe("shared Cloudflare transport", () => {
  it("honours Retry-After on Workflow creation and keeps the deadline attached", async () => {
    const delays: number[] = [];
    const requests: RequestInit[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      requests.push(init ?? {});
      return requests.length === 1
        ? new Response(null, { status: 429, headers: { "retry-after": "2" } })
        : Response.json({ success: true, result: { id: "created" } }, { status: 201 });
    };
    const id = await triggerWorkflow(
      fetchImpl,
      ACCOUNT,
      TOKEN,
      "cleanup",
      "requested",
      { run: 1 },
      async (ms) => {
        delays.push(ms);
      },
      redactor,
    );
    expect(id).toBe("created");
    expect(delays).toEqual([2000]);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(String(request.body))).toEqual({
        instance_id: "requested",
        params: { run: 1 },
      });
    }
  });

  it("does not replay Workflow creation after an ambiguous connection failure", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }),
      });
    };
    await expect(
      triggerWorkflow(
        fetchImpl,
        ACCOUNT,
        TOKEN,
        "cleanup",
        "requested",
        {},
        async () => {},
        redactor,
      ),
    ).rejects.toThrow(/ECONNRESET/);
    expect(calls).toBe(1);
  });

  it("retries transient Workflow status reads using the shared policy", async () => {
    let calls = 0;
    const delays: number[] = [];
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return calls === 1
        ? new Response(null, { status: 503 })
        : Response.json({ success: true, result: { status: "complete" } });
    };
    const result = await waitWorkflowInstance(fetchImpl, ACCOUNT, TOKEN, "cleanup", "run", {
      timeoutMs: 1000,
      pollMs: 10,
      now: () => new Date(0),
      sleep: async (ms) => {
        delays.push(ms);
      },
      redactor,
    });
    expect(result.status).toBe("complete");
    expect(calls).toBe(2);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(250);
    expect(delays[0]).toBeLessThanOrEqual(500);
  });
});

describe("Workflow status poll retry (#308)", () => {
  const internalError = () =>
    Response.json(
      {
        success: false,
        errors: [{ code: 10001, message: "workflows.api.error.internal_server" }],
      },
      { status: 500 },
    );
  const instance = (status: string) => Response.json({ success: true, result: { status } });

  /** The shared transport retries each request itself; a single-attempt `fetch` sequence is
   * driven per poll here by answering every transport attempt the same way. */
  function harness(answer: (poll: number) => Response | Error, timeoutMs = 600_000) {
    let clock = 0;
    let poll = 0;
    const pollSleeps: number[] = [];
    const lines: string[] = [];
    let current: Response | Error | undefined;
    const fetchImpl: typeof fetch = async () => {
      current ??= answer(++poll);
      if (current instanceof Error) throw current;
      // A fresh Response per transport attempt; clones of one body can stall each other.
      return new Response(await current.clone().text(), {
        status: current.status,
        headers: current.headers,
      });
    };
    const run = () =>
      waitWorkflowInstance(fetchImpl, ACCOUNT, TOKEN, "cleanup", "run", {
        timeoutMs,
        pollMs: 10_000,
        now: () => new Date(clock),
        sleep: async (ms) => {
          // Only the poll loop's own waits move the clock and start the next poll; the
          // transport's jittered backoff (< 5s) stays out so the deadline maths is exact.
          if (ms === WORKFLOW_POLL_RETRY_MS || ms === 10_000) {
            clock += ms;
            pollSleeps.push(ms);
            current = undefined;
          }
        },
        redactor,
        log: (line) => lines.push(line),
      });
    return { run, pollSleeps, lines, polls: () => poll };
  }

  it("passes when a 500 is followed by success", async () => {
    const h = harness((n) => (n === 1 ? internalError() : instance("complete")));
    const result = await h.run();
    expect(result.status).toBe("complete");
    expect(h.polls()).toBe(2);
    expect(h.pollSleeps).toEqual([WORKFLOW_POLL_RETRY_MS]);
    expect(h.lines.some((l) => /status poll attempt 1 of 3 failed/.test(l))).toBe(true);
  });

  it("fails with the last error and the attempt count after repeated 5xx", async () => {
    const h = harness(() => internalError());
    await expect(h.run()).rejects.toThrow(
      /HTTP 500 \(10001 workflows\.api\.error\.internal_server\).*status poll failed 3 of 3 attempts/,
    );
    expect(h.polls()).toBe(WORKFLOW_POLL_ATTEMPTS);
  });

  it("retries a network error", async () => {
    const h = harness((n) =>
      n === 1
        ? new TypeError("fetch failed", {
            cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }),
          })
        : instance("complete"),
    );
    const result = await h.run();
    expect(result.status).toBe("complete");
    expect(h.polls()).toBe(2);
  });

  it("fails a 4xx at once without retry", async () => {
    const h = harness(() =>
      Response.json(
        { success: false, errors: [{ code: 10007, message: "instance not found" }] },
        { status: 404 },
      ),
    );
    await expect(h.run()).rejects.toThrow(/HTTP 404/);
    expect(h.polls()).toBe(1);
    expect(h.pollSleeps).toEqual([]);
  });

  it.each(["errored", "terminated"])("returns a %s Workflow at once", async (status) => {
    const h = harness(() => instance(status));
    const result = await h.run();
    expect(result.status).toBe(status);
    expect(h.polls()).toBe(1);
    expect(h.pollSleeps).toEqual([]);
  });

  it("resets the attempt count after a good poll", async () => {
    const answers = ["500", "running", "500", "500", "complete"];
    const h = harness((n) => {
      const a = answers[n - 1] ?? "complete";
      return a === "500" ? internalError() : instance(a);
    });
    const result = await h.run();
    expect(result.status).toBe("complete");
    expect(h.polls()).toBe(5);
  });

  it("never retries past the workflow timeout", async () => {
    // 7s budget: the first retry wait (5s) fits, a second would end at 10s+ and does not.
    const h = harness(() => internalError(), 7_000);
    await expect(h.run()).rejects.toThrow(
      /HTTP 500.*status poll failed 2 of 3 attempts; no retry past the 7s workflow timeout/,
    );
    expect(h.polls()).toBe(2);
    expect(h.pollSleeps).toEqual([WORKFLOW_POLL_RETRY_MS]);
  });
});

describe("independent prefix inventory", () => {
  it("finds unexpected instance resources on later pages", async () => {
    const pages: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/r2/buckets")) return Response.json({ result: { buckets: [] } });
      if (url.pathname.endsWith("/pipelines/v1/pipelines")) {
        const page = url.searchParams.get("page") ?? "";
        pages.push(page);
        return Response.json({
          result: [
            { name: page === "1" ? "hapsu_other_pipeline" : "hapsu_e2eabc123_events_pipeline" },
          ],
          result_info: { total_pages: 2 },
        });
      }
      return Response.json({ result: [] });
    };
    expect(
      await listInstanceResources(fetchImpl, ACCOUNT, TOKEN, INSTANCE, async () => {}, redactor),
    ).toEqual(["pipeline    hapsu_e2eabc123_events_pipeline"]);
    expect(pages).toEqual(["1", "2"]);
  });

  it.each(["/pipelines/v1/streams", "/workers/scripts"])(
    "rejects missing results for %s instead of reporting an empty account",
    async (malformedPath) => {
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes(malformedPath)) return Response.json({ success: true });
        return Response.json({ result: url.includes("/r2/buckets") ? { buckets: [] } : [] });
      };
      await expect(
        listInstanceResources(fetchImpl, ACCOUNT, TOKEN, INSTANCE, async () => {}, redactor),
      ).rejects.toThrow();
    },
  );
});

describe("H8 manifest-rendered E2E fixtures (§6.4, §10)", () => {
  it("renders Segment and PostHog batches through protocol manifests and decodes cleanly to expected events", async () => {
    const fixture = buildIngestFixture("run-h8-test", new Date("2026-12-06T12:00:00.000Z"));
    const batches = fixture.renderRequests("wk_test_key_h8");
    expect(batches).toHaveLength(2);

    const byProto = new Map(batches.map((b) => [b.protocol, b]));
    const seg = byProto.get("segment");
    const ph = byProto.get("posthog");
    if (!seg || !ph) throw new Error("expected segment and posthog batches");
    expect(seg.request.path).toBe("/v1/batch");
    expect(ph.request.path).toBe("/batch/");

    const segDecoded = await segmentManifest.wire.decode(seg.request);
    const segEvents = segmentManifest.wire.events(segDecoded, seg.request);
    const phDecoded = await posthogManifest.wire.decode(ph.request);
    const phEvents = posthogManifest.wire.events(phDecoded, ph.request);

    const renderedIds = [...segEvents, ...phEvents].map((e) => e.id);
    expect(renderedIds).toEqual(fixture.expectedEvents.map((e) => e.event_id));
    expect(fixture.expectedEdgeEventIds).toEqual(["e2e-run-h8-test-seg-2", "e2e-run-h8-test-ph-2"]);
    // Manifest-pinned SDK versions propagate automatically without duplication in e2e/src/fixture.ts.
    expect(segmentManifest.wire.findKeys(segDecoded, seg.request)).toContain("wk_test_key_h8");
    expect(posthogManifest.wire.findKeys(phDecoded, ph.request)).toContain("wk_test_key_h8");
  });
});
