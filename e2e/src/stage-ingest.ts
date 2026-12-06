import { bytesToUtf8 } from "@hapsu/harness/core";
import { fetchWithDeadline } from "./clients.ts";
import { type E2eContext, type InstanceInfo, skipFrom } from "./context.ts";

export async function stageIngest(ctx: E2eContext): Promise<boolean> {
  const { deps, fixture, runStage } = ctx;
  const active = ctx.info as InstanceInfo;
  const ok = await runStage("ingest", "Send Segment and PostHog events", async (checks) => {
    const baseUrl = active.ingestUrl.replace(/\/$/, "");
    const batches = fixture.renderRequests(active.writeKey);
    const countsByProtocol: Record<string, number> = {};

    for (const batch of batches) {
      const { request } = batch;
      const url = `${baseUrl}${request.path}${request.query ? `?${request.query}` : ""}`;
      const res = await fetchWithDeadline(deps.fetch, url, {
        method: request.method,
        headers: request.headers,
        ...(request.body ? { body: bytesToUtf8(request.body) } : {}),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      checks.push({
        name: batch.checkName,
        ok: batch.isAccepted(res.status, body),
        detail: `HTTP ${res.status}`,
      });
      countsByProtocol[`${batch.protocol}_events_sent`] = batch.eventCount;
    }

    return {
      ...countsByProtocol,
      expected_identity_edges: fixture.expectedEdgeEventIds.length,
    };
  });

  if (!ok) skipFrom(ctx, "wait_visibility", "skipped because ingest failed");
  return ok;
}
