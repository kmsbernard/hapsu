/**
 * What exists of one instance in the account, read from the Cloudflare API alone. There is no
 * local state file: init resumes, status reports and teardown deletes from this snapshot, so
 * they work from any machine and after any partial failure.
 */

import type { CatalogInfo, CloudflareApi, ContainerApp, PipelineResource } from "./api.ts";
import { APPS, type App, belongsTo, type InstanceNames, TABLES, type Table } from "./naming.ts";

/** Secret names each Worker needs before it can serve (values are never read back). */
export const REQUIRED_SECRETS: Readonly<Record<App, readonly string[]>> = {
  // The public Worker gets its write keys and nothing else: no R2 or catalog token (brief 6.7).
  ingest: ["INGEST_WRITE_KEYS"],
  mcp: ["BASIN_ACCOUNT_ID", "BASIN_BUCKET", "BASIN_SQL_TOKEN", "MCP_AUTH_TOKENS"],
  cleanup: ["HAPSU_CATALOG_TOKEN", "HAPSU_CATALOG_URI", "HAPSU_CATALOG_WAREHOUSE"],
};

export interface WorkerState {
  readonly secrets: readonly string[];
}

export interface Snapshot {
  readonly bucket: boolean;
  readonly catalog: CatalogInfo | null;
  readonly streams: Partial<Record<Table, PipelineResource>>;
  readonly sinks: Partial<Record<Table, PipelineResource>>;
  readonly pipelines: Partial<Record<Table, PipelineResource>>;
  readonly workers: Partial<Record<App, WorkerState>>;
  /** True when every Workflow of the cleanup Worker exists. */
  readonly workflow: boolean;
  /** The instance's Workflows that exist. */
  readonly existingWorkflows: readonly string[];
  readonly containerApps: readonly ContainerApp[];
  readonly subdomain: string | null;
}

function byName(
  items: readonly PipelineResource[],
  names: Readonly<Record<Table, string>>,
): Partial<Record<Table, PipelineResource>> {
  const out: Partial<Record<Table, PipelineResource>> = {};
  for (const t of TABLES) {
    const found = items.find((i) => i.name === names[t]);
    if (found) out[t] = found;
  }
  return out;
}

export async function discover(api: CloudflareApi, names: InstanceNames): Promise<Snapshot> {
  const [buckets, streams, sinks, pipelines, workers, workflows, apps, subdomain] =
    await Promise.all([
      api.listBuckets(),
      api.listPipelineResources("streams"),
      api.listPipelineResources("sinks"),
      api.listPipelineResources("pipelines"),
      api.listWorkers(),
      api.listWorkflows(),
      api.listContainerApps(),
      api.workersSubdomain(),
    ]);
  const bucket = buckets.includes(names.bucket);
  const catalog = bucket ? await api.catalog(names.bucket) : null;
  const workerStates: Partial<Record<App, WorkerState>> = {};
  for (const app of APPS) {
    if (workers.includes(names.worker[app])) {
      workerStates[app] = { secrets: await api.workerSecretNames(names.worker[app]) };
    }
  }
  // Container applications Wrangler created for the cleanup Worker are tied to it through its
  // Durable Object namespace (wrangler's own lookup in `wrangler delete`); the name check also
  // finds an application whose Worker is already gone.
  const namespaceIds = workerStates.cleanup
    ? new Set(await api.durableObjectNamespaces(names.worker.cleanup))
    : new Set<string>();
  const containerApps = apps.filter(
    (a) =>
      (a.namespaceId !== undefined && namespaceIds.has(a.namespaceId)) ||
      belongsTo(a.name, names.instance),
  );
  return {
    bucket,
    catalog,
    streams: byName(streams, names.stream),
    sinks: byName(sinks, names.sink),
    pipelines: byName(pipelines, names.pipeline),
    workers: workerStates,
    workflow: names.workflows.every((name) => workflows.some((w) => w.name === name)),
    existingWorkflows: names.workflows.filter((name) => workflows.some((w) => w.name === name)),
    containerApps,
    subdomain,
  };
}

export function missingSecrets(snapshot: Snapshot, app: App): string[] {
  const have = new Set(snapshot.workers[app]?.secrets ?? []);
  return REQUIRED_SECRETS[app].filter((s) => !have.has(s));
}

/** Every resource of the instance that exists, as `kind name` lines (for prompts and listings). */
export function existing(snapshot: Snapshot, names: InstanceNames): string[] {
  const out: string[] = [];
  for (const app of APPS) if (snapshot.workers[app]) out.push(`worker      ${names.worker[app]}`);
  for (const name of snapshot.existingWorkflows) out.push(`workflow    ${name}`);
  for (const a of snapshot.containerApps) out.push(`container   ${a.name}`);
  for (const t of TABLES) if (snapshot.pipelines[t]) out.push(`pipeline    ${names.pipeline[t]}`);
  for (const t of TABLES) if (snapshot.sinks[t]) out.push(`sink        ${names.sink[t]}`);
  for (const t of TABLES) if (snapshot.streams[t]) out.push(`stream      ${names.stream[t]}`);
  if (snapshot.bucket) {
    out.push(
      `bucket      ${names.bucket}${snapshot.catalog ? ` (catalog ${snapshot.catalog.status}, tables ${TABLES.map((t) => `hapsu.${t}`).join(", ")})` : ""}`,
    );
  }
  return out;
}

export function isComplete(snapshot: Snapshot): boolean {
  return (
    snapshot.bucket &&
    snapshot.catalog?.status === "active" &&
    snapshot.catalog.compaction === "enabled" &&
    snapshot.catalog.credentialStatus === "present" &&
    snapshot.catalog.snapshotExpiration === "enabled" &&
    TABLES.every((t) => snapshot.streams[t] && snapshot.sinks[t] && snapshot.pipelines[t]) &&
    APPS.every((a) => snapshot.workers[a] && missingSecrets(snapshot, a).length === 0) &&
    snapshot.workflow &&
    snapshot.containerApps.length > 0
  );
}

export function workerUrl(subdomain: string | null, worker: string): string | null {
  return subdomain ? `https://${worker}.${subdomain}.workers.dev` : null;
}
