/** `hapsu cf status`: what exists of an instance, its URLs and whether its config is complete. */

import { EXIT_FAILED, EXIT_OK, type Io, redacting } from "../io.ts";
import { describeNetworkError, fetchWithRetry, type RetryDeps } from "../net.ts";
import { table } from "../text.ts";
import { CloudflareApi } from "./api.ts";
import type { Tokens } from "./context.ts";
import {
  discover,
  isComplete,
  missingSecrets,
  QUOTA_CLASS,
  quotaNamespace,
  workerUrl,
} from "./instance.ts";
import { fetchPipelineDrops, formatPipelineDrops, pipelineDropsJson } from "./metrics.ts";
import { APPS, type InstanceNames, TABLES } from "./naming.ts";
import { webhookSourcesFromSecrets } from "./webhook.ts";

async function health(io: Io, url: string | null, retry: RetryDeps): Promise<string> {
  if (!url) return "-";
  try {
    const { response: res } = await fetchWithRetry(
      (signal) => io.fetch(`${url}/healthz`, { signal }),
      {
        idempotent: true,
        maxAttempts: 3,
        ...retry,
      },
    );
    await res.body?.cancel();
    return `HTTP ${res.status}`;
  } catch (err) {
    return describeNetworkError(err);
  }
}

export async function runStatus(
  o: { names: InstanceNames; tokens: Tokens; accountId: string; json: boolean; hours?: number },
  rawIo: Io,
): Promise<number> {
  const io = redacting(rawIo, {
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    analytics: o.tokens.analytics,
    account: o.accountId,
  });
  const retry: RetryDeps = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, retry);
  const n = o.names;
  const s = await discover(api, n);
  const dropsPromise = fetchPipelineDrops({
    accountId: o.accountId,
    token: o.tokens.analytics,
    pipelines: s.pipelines,
    now: rawIo.now(),
    ...(o.hours !== undefined ? { hours: o.hours } : {}),
    fetchImpl: rawIo.fetch,
    retry,
  });
  const yes = (b: boolean) => (b ? "yes" : "MISSING");
  const rows: string[][] = [["RESOURCE", "NAME", "STATE"]];
  rows.push(["bucket", n.bucket, yes(s.bucket)]);
  const catalogState = (() => {
    if (!s.catalog) return "MISSING";
    const targetNote =
      s.catalog.compactionTargetSizeMb === undefined
        ? ""
        : s.catalog.compactionTargetSizeMb === "128"
          ? " (128MB)"
          : ` (${s.catalog.compactionTargetSizeMb}MB, expected 128MB)`;
    const ageNote =
      s.catalog.maxSnapshotAge === undefined
        ? "?"
        : s.catalog.maxSnapshotAge === "1d"
          ? "1d"
          : `${s.catalog.maxSnapshotAge}, expected 1d`;
    const retainNote =
      s.catalog.minSnapshotsToKeep === undefined
        ? ""
        : s.catalog.minSnapshotsToKeep === 5
          ? ", retain 5"
          : `, retain ${s.catalog.minSnapshotsToKeep}, expected 5`;
    return `${s.catalog.status}, compaction ${s.catalog.compaction ?? "?"}${targetNote}, snapshot expiration ${s.catalog.snapshotExpiration ?? "?"} (${ageNote}${retainNote})`;
  })();
  rows.push(["catalog", n.bucket, catalogState]);
  for (const t of TABLES) {
    rows.push(["stream", n.stream[t], yes(s.streams[t] !== undefined)]);
    rows.push(["sink", n.sink[t], yes(s.sinks[t] !== undefined)]);
    rows.push(["pipeline", n.pipeline[t], yes(s.pipelines[t] !== undefined)]);
  }
  const workerSubdomains: Partial<Record<(typeof APPS)[number], boolean | null>> = {};
  await Promise.all(
    APPS.map(async (app) => {
      if (!s.workers[app]) return;
      workerSubdomains[app] = await api.workerSubdomainEnabled(n.worker[app]).catch(() => null);
    }),
  );
  const workers: Record<string, unknown> = {};
  for (const app of APPS) {
    const w = s.workers[app];
    const missing = missingSecrets(s, app);
    const workersDev = w ? (workerSubdomains[app] ?? null) : null;
    // cleanup is always private; ingest/mcp may also have workers.dev disabled behind a Custom Domain.
    const url =
      app === "cleanup" || workersDev === false ? null : workerUrl(s.subdomain, n.worker[app]);
    const h = w && url ? await health(rawIo, url, retry) : "-";
    const state = !w
      ? "MISSING"
      : missing.length
        ? `secrets missing: ${missing.join(", ")}`
        : "secrets set";
    const ingress = !w
      ? ""
      : url
        ? `, /healthz ${h}`
        : app !== "cleanup" && workersDev === false
          ? ", workers.dev off"
          : "";
    rows.push(["worker", n.worker[app], `${state}${ingress}`]);
    workers[app] = {
      name: n.worker[app],
      exists: w !== undefined,
      workers_dev: workersDev,
      url: w ? url : null,
      missing_secrets: missing,
      healthz: h,
    };
  }
  for (const name of n.workflows) {
    rows.push(["workflow", name, yes(s.existingWorkflows.includes(name))]);
  }
  rows.push([
    "container",
    s.containerApps.map((a) => a.name).join(", ") || "-",
    yes(s.containerApps.length > 0),
  ]);
  // The ingest Worker's spend bound (apps/ingest/src/quota/): without it ingest answers 503.
  const quota = quotaNamespace(s, n);
  rows.push([
    "quota",
    quota?.name || `${n.worker.ingest} ${QUOTA_CLASS}`,
    quota ? "yes (Durable Object, per write key)" : "MISSING",
  ]);
  const webhookSources = webhookSourcesFromSecrets(s.workers.ingest?.secrets ?? []);
  rows.push([
    "webhooks",
    n.worker.ingest,
    webhookSources.length > 0 ? webhookSources.join(", ") : "none",
  ]);
  const drops = await dropsPromise;
  const complete = isComplete(s);
  const ingestUrl =
    s.workers.ingest && workerSubdomains.ingest !== false
      ? workerUrl(s.subdomain, n.worker.ingest)
      : null;
  const mcpBaseUrl =
    s.workers.mcp && workerSubdomains.mcp !== false ? workerUrl(s.subdomain, n.worker.mcp) : null;
  const urls = {
    ingest: ingestUrl,
    mcp: mcpBaseUrl ? `${mcpBaseUrl}/mcp` : null,
  };
  if (o.json) {
    io.stdout(
      `${JSON.stringify({ instance: n.instance, complete, urls, workers, webhooks: webhookSources, pipeline_drops: pipelineDropsJson(drops), resources: rows.slice(1).map(([kind, name, state]) => ({ kind, name, state })) }, null, 2)}\n`,
    );
  } else {
    io.stdout(
      `${table(rows)}\n\n` +
        (urls.ingest ? `Ingest URL  ${urls.ingest}\n` : "") +
        (urls.mcp ? `MCP URL     ${urls.mcp}\n` : "") +
        (drops ? `${formatPipelineDrops(drops)}\n` : "") +
        `Config: ${complete ? "complete" : `incomplete; run hapsu cf init --name ${n.instance} to finish it`}\n`,
    );
  }
  return complete ? EXIT_OK : EXIT_FAILED;
}
