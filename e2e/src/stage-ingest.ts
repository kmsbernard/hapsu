import { fetchWithDeadline } from "./clients.ts";
import { type E2eContext, type InstanceInfo, skipFrom } from "./context.ts";

export async function stageIngest(ctx: E2eContext): Promise<boolean> {
  const { deps, fixture, runStage } = ctx;
  const active = ctx.info as InstanceInfo;
  const ok = await runStage("ingest", "Send Segment and PostHog events", async (checks) => {
    const segAuth = `Basic ${Buffer.from(`${active.writeKey}:`).toString("base64")}`;
    const segRes = await fetchWithDeadline(
      deps.fetch,
      `${active.ingestUrl.replace(/\/$/, "")}/v1/batch`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: segAuth,
        },
        body: JSON.stringify(fixture.segmentBatch),
      },
    );
    const segBody = (await segRes.json().catch(() => null)) as { success?: unknown } | null;
    checks.push({
      name: "segment_batch_accepted",
      ok: segRes.status === 200 && segBody?.success === true,
      detail: `HTTP ${segRes.status}`,
    });

    const phRes = await fetchWithDeadline(
      deps.fetch,
      `${active.ingestUrl.replace(/\/$/, "")}/batch/`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...fixture.posthogBatch, api_key: active.writeKey }),
      },
    );
    const phBody = (await phRes.json().catch(() => null)) as { status?: unknown } | null;
    checks.push({
      name: "posthog_batch_accepted",
      ok: phRes.status === 200 && phBody?.status === 1,
      detail: `HTTP ${phRes.status}`,
    });

    return {
      segment_events_sent: 3,
      posthog_events_sent: 3,
      expected_identity_edges: fixture.expectedEdgeEventIds.length,
    };
  });

  if (!ok) skipFrom(ctx, "wait_visibility", "skipped because ingest failed");
  return ok;
}
