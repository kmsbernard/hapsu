import { posthogManifest, segmentManifest } from "@hapsu/harness/protocols";
import { describe, expect, it } from "vitest";
import {
  buildIngestFixture,
  listInstanceResources,
  triggerWorkflow,
  waitWorkflowInstance,
} from "../src/clients.ts";
import { Redactor } from "../src/redact.ts";

const INSTANCE = "hapsu-e2e-abc123";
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
            { name: page === "1" ? "hapsu_other_pipeline" : "hapsu_e2e_abc123_extra_pipeline" },
          ],
          result_info: { total_pages: 2 },
        });
      }
      return Response.json({ result: [] });
    };
    expect(
      await listInstanceResources(fetchImpl, ACCOUNT, TOKEN, INSTANCE, async () => {}, redactor),
    ).toEqual(["pipeline    hapsu_e2e_abc123_extra_pipeline"]);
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
