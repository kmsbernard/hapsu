/**
 * What exists of one instance in the account, read from the Cloudflare API alone. There is no
 * local state file: init resumes, status reports and teardown deletes from this snapshot, so
 * they work from any machine and after any partial failure.
 */

import {
  type AccessApp,
  ApiError,
  type CatalogInfo,
  type CloudflareApi,
  type ContainerApp,
  type DurableObjectNamespaceInfo,
  isZeroTrustNotEnabledError,
  type PipelineResource,
  type WorkerBinding,
  type WorkerDomain,
} from "./api.ts";
import { type BucketS3Options, inspectBucketMarker } from "./bucket.ts";
import { type BucketMarkerState, extractWorkerMarker } from "./marker.ts";
import {
  APPS,
  type App,
  belongsToWorkerResource,
  type InstanceNames,
  TABLES,
  type Table,
} from "./naming.ts";
import { RELEASE_VERSION_VAR } from "./source.ts";
import { type WriteKeysState, writeKeysProblem, writeKeysState } from "./write-keys.ts";

/** Secret names each Worker needs before it can serve (values are never read back). */
export const REQUIRED_SECRETS: Readonly<Record<App, readonly string[]>> = {
  // The public Worker holds no secret it needs: no R2 or catalog token (brief 6.7). Its write
  // keys are the plain-text variable INGEST_WRITE_KEYS (`Snapshot.writeKeys`, issue #320).
  ingest: [],
  mcp: ["BASIN_ACCOUNT_ID", "BASIN_BUCKET", "BASIN_SQL_TOKEN", "MCP_AUTH_TOKENS"],
  jobs: ["HAPSU_CATALOG_TOKEN", "HAPSU_CATALOG_URI", "HAPSU_CATALOG_WAREHOUSE"],
};

/**
 * The ingest Worker's per-write-key byte quota class (apps/ingest/src/quota/object.ts): the
 * spend bound. An instance whose ingest Worker lacks this namespace is not complete.
 */
export const QUOTA_CLASS = "WriteKeyQuota";

export interface WorkerState {
  readonly secrets: readonly string[];
  /** Set when the secret list could not be read, so `secrets` is empty but not confirmed. */
  readonly secretsUnreadable?: true;
  /** Plain-text `HAPSU_INSTANCE` var on this Worker if present and non-empty, else null. */
  readonly marker: string | null;
  /** False when `/workers/scripts/<name>/settings` could not be read. */
  readonly markerReadable: boolean;
  /**
   * Names of the Worker's settings bindings and Secrets (any type). Absent when the settings
   * could not be read, so no name is confirmed missing.
   */
  readonly bindingNames?: readonly string[];
}

export interface Snapshot {
  readonly bucket: boolean;
  /** Populated when `discover` is given S3 credentials (`init`, `teardown`). */
  readonly bucketMarker?: BucketMarkerState;
  readonly catalog: CatalogInfo | null;
  readonly streams: Partial<Record<Table, PipelineResource>>;
  readonly sinks: Partial<Record<Table, PipelineResource>>;
  readonly pipelines: Partial<Record<Table, PipelineResource>>;
  readonly workers: Partial<Record<App, WorkerState>>;
  /** True when every Workflow of the jobs Worker exists. */
  readonly workflow: boolean;
  /** The instance's Workflows that exist. */
  readonly existingWorkflows: readonly string[];
  readonly containerApps: readonly ContainerApp[];
  /**
   * Durable Object namespaces of the instance: implemented by one of its Workers, or named
   * after one of its Workers (one whose Worker is already gone). Deleting a Worker with `force`
   * deletes the namespaces it implements, with their objects.
   */
  readonly durableObjects: readonly DurableObjectNamespaceInfo[];
  /** Workers Custom Domains attached to this instance's Workers. */
  readonly domains: readonly WorkerDomain[];
  /** Cloudflare Access applications owned by this instance (`name === names.worker.mcp`). */
  readonly accessApps: readonly AccessApp[];
  /** False when Access applications could not be listed (missing permission, Zero Trust off, or API error). */
  readonly accessReadable: boolean;
  /** Reason `accessReadable` is false (for honest diagnostics/warnings). */
  readonly accessReadError?: string;
  /** True when the reason is that Zero Trust is not set up, so there are no applications. */
  readonly zeroTrustOff?: boolean;
  /**
   * Where the ingest Worker's write-key map lives (absent when the Worker does not exist):
   * the plain-text variable, a legacy secret, or nowhere.
   */
  readonly writeKeys: WriteKeysState;
  /** Value of the MCP Worker's `ACCESS_AUD` plain variable if configured, else null. */
  readonly mcpAccessAud: string | null;
  /**
   * The deployed Hapsu release: the MCP Worker's `HAPSU_VERSION` plain variable, or null when
   * the Worker is missing, its settings are unreadable, or it predates the variable.
   */
  readonly mcpVersion: string | null;
  readonly subdomain: string | null;
}

export interface DiscoverOptions {
  /** When provided and the bucket exists, inspects `_hapsu/instance.json` via S3. */
  readonly bucketS3?: Omit<BucketS3Options, "bucket">;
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

export async function discover(
  api: CloudflareApi,
  names: InstanceNames,
  options: DiscoverOptions = {},
): Promise<Snapshot> {
  let accessReadable = true;
  let accessReadError: string | undefined;
  let zeroTrustOff = false;
  const [
    buckets,
    streams,
    sinks,
    pipelines,
    workers,
    workflows,
    apps,
    namespaces,
    allDomains,
    allAccessApps,
    subdomain,
  ] = await Promise.all([
    api.listBuckets(),
    api.listPipelineResources("streams"),
    api.listPipelineResources("sinks"),
    api.listPipelineResources("pipelines"),
    api.listWorkers(),
    api.listWorkflows(),
    api.listContainerApps(),
    api.listDurableObjectNamespaces(),
    api.listWorkerDomains(),
    // Never let an Access API failure break status/upgrade/teardown/init for instances that do
    // not use Access; strict validation happens in `preflightAccess()` when Access is requested.
    api.listAccessApps().catch((err: unknown) => {
      if (err instanceof ApiError) {
        accessReadable = false;
        accessReadError = err.message;
        zeroTrustOff = isZeroTrustNotEnabledError(err.status, err.message);
        return [] as AccessApp[];
      }
      throw err;
    }),
    api.workersSubdomain(),
  ]);
  const bucket = buckets.includes(names.bucket);
  const [catalog, bucketMarker] = await Promise.all([
    bucket ? api.catalog(names.bucket) : Promise.resolve(null),
    bucket && options.bucketS3
      ? inspectBucketMarker({ ...options.bucketS3, bucket: names.bucket }).catch(
          (err: unknown): BucketMarkerState => ({
            kind: "unreadable",
            error: err instanceof Error ? err.message : String(err),
          }),
        )
      : Promise.resolve(undefined),
  ]);
  const workerStates: Partial<Record<App, WorkerState>> = {};
  let mcpAccessAud: string | null = null;
  let mcpVersion: string | null = null;
  let writeKeys: WriteKeysState = { kind: "absent" };
  for (const app of APPS) {
    if (workers.includes(names.worker[app])) {
      const [secretsRead, bindingsResult] = await Promise.all([
        api.readWorkerSecretNames(names.worker[app]),
        api
          .workerSettingsBindings(names.worker[app])
          .then((bindings) => ({ ok: true as const, bindings }))
          .catch(() => ({ ok: false as const, bindings: null })),
      ]);
      const secrets = secretsRead ?? [];
      workerStates[app] = {
        secrets,
        ...(secretsRead === null ? { secretsUnreadable: true as const } : {}),
        marker: extractWorkerMarker(bindingsResult.bindings),
        markerReadable: bindingsResult.ok,
        // A Secret of a var's name counts too, even if a partial settings read omits it.
        ...(bindingsResult.bindings
          ? {
              bindingNames: [
                ...new Set([...bindingsResult.bindings.map((b) => b.name), ...secrets]),
              ],
            }
          : {}),
      };
      if (app === "ingest") writeKeys = writeKeysState(bindingsResult.bindings, secrets);
      if (app === "mcp" && bindingsResult.bindings) {
        mcpAccessAud = mcpAccessAudOf(bindingsResult.bindings);
        const versionBinding = bindingsResult.bindings.find(
          (b) =>
            b.type === "plain_text" && b.name === RELEASE_VERSION_VAR && typeof b.text === "string",
        );
        mcpVersion = versionBinding?.text?.trim() || null;
      }
    }
  }
  // Container applications Wrangler created for the jobs Worker are tied to it through its
  // Durable Object namespace (wrangler's own lookup in `wrangler delete`); the generated-name
  // check (`<instance>-<app>` + `-`/`_`) also finds an application whose Worker is already gone
  // without capturing other instances by prefix (§3.2).
  const scripts = new Set<string>(APPS.map((a) => names.worker[a]));
  const durableObjects = namespaces.filter(
    (n) =>
      (n.script !== undefined && scripts.has(n.script)) ||
      belongsToWorkerResource(n.name, names.instance),
  );
  const namespaceIds = new Set(
    durableObjects.filter((n) => n.script === names.worker.jobs).map((n) => n.id),
  );
  const containerApps = apps.filter(
    (a) =>
      (a.namespaceId !== undefined && namespaceIds.has(a.namespaceId)) ||
      belongsToWorkerResource(a.name, names.instance),
  );
  const domains = allDomains.filter((d) => scripts.has(d.service));
  const accessApps = allAccessApps.filter((a) => a.name === names.worker.mcp);
  return {
    bucket,
    ...(bucketMarker !== undefined ? { bucketMarker } : {}),
    catalog,
    streams: byName(streams, names.stream),
    sinks: byName(sinks, names.sink),
    pipelines: byName(pipelines, names.pipeline),
    workers: workerStates,
    workflow: names.workflows.every((name) => workflows.some((w) => w.name === name)),
    existingWorkflows: names.workflows.filter((name) => workflows.some((w) => w.name === name)),
    containerApps,
    durableObjects,
    domains,
    accessApps,
    accessReadable,
    ...(accessReadError ? { accessReadError } : {}),
    ...(zeroTrustOff ? { zeroTrustOff } : {}),
    writeKeys,
    mcpAccessAud,
    mcpVersion,
    subdomain,
  };
}

/** The MCP Worker's `ACCESS_AUD` plain variable, trimmed, or null when unset or blank. */
export function mcpAccessAudOf(bindings: readonly WorkerBinding[] | null): string | null {
  const aud = bindings?.find(
    (b) => b.type === "plain_text" && b.name === "ACCESS_AUD" && typeof b.text === "string",
  );
  return aud?.text?.trim() || null;
}

/** True when the instance's MCP Worker has Cloudflare Access configured (app or `ACCESS_AUD`). */
export function isMcpAccessProtected(
  snapshot: Pick<Snapshot, "mcpAccessAud" | "accessApps">,
): boolean {
  return Boolean(snapshot.mcpAccessAud || snapshot.accessApps.length > 0);
}

/** Custom Domains attached to a specific Worker of this instance. */
export function workerDomains(snapshot: Snapshot, worker: string): WorkerDomain[] {
  return snapshot.domains.filter((d) => d.service === worker);
}

/** The ingest Worker's quota namespace, if deployed. */
export function quotaNamespace(
  snapshot: Snapshot,
  names: InstanceNames,
): DurableObjectNamespaceInfo | undefined {
  return snapshot.durableObjects.find(
    (n) => n.script === names.worker.ingest && n.className === QUOTA_CLASS,
  );
}

export function missingSecrets(snapshot: Snapshot, app: App): string[] {
  const have = new Set(snapshot.workers[app]?.secrets ?? []);
  return REQUIRED_SECRETS[app].filter((s) => !have.has(s));
}

/** Every resource of the instance that exists, as `kind name` lines (for prompts and listings). */
export function existing(snapshot: Snapshot, names: InstanceNames): string[] {
  const out: string[] = [];
  for (const a of snapshot.accessApps) out.push(`access      ${a.domain} (${a.name})`);
  for (const d of snapshot.domains) out.push(`domain      ${d.hostname} (${d.service})`);
  for (const app of APPS) if (snapshot.workers[app]) out.push(`worker      ${names.worker[app]}`);
  for (const name of snapshot.existingWorkflows) out.push(`workflow    ${name}`);
  for (const a of snapshot.containerApps) out.push(`container   ${a.name}`);
  for (const d of snapshot.durableObjects)
    out.push(`do-namespace ${d.name || `${d.script ?? "?"}/${d.className ?? "?"}`}`);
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

export function isComplete(snapshot: Snapshot, expectedInstance?: string): boolean {
  return (
    snapshot.bucket &&
    (snapshot.bucketMarker === undefined ||
      (snapshot.bucketMarker.kind === "valid" &&
        (expectedInstance === undefined ||
          snapshot.bucketMarker.marker.instance === expectedInstance))) &&
    snapshot.catalog?.status === "active" &&
    snapshot.catalog.compaction === "enabled" &&
    snapshot.catalog.credentialStatus === "present" &&
    snapshot.catalog.snapshotExpiration === "enabled" &&
    snapshot.catalog.maxSnapshotAge === "1d" &&
    (snapshot.catalog.minSnapshotsToKeep === undefined ||
      snapshot.catalog.minSnapshotsToKeep === 5) &&
    TABLES.every((t) => snapshot.streams[t] && snapshot.sinks[t] && snapshot.pipelines[t]) &&
    APPS.every((a) => {
      const w = snapshot.workers[a];
      return (
        w !== undefined &&
        missingSecrets(snapshot, a).length === 0 &&
        (a !== "ingest" || writeKeysProblem(snapshot.writeKeys) === null) &&
        w.markerReadable === true &&
        w.marker !== null &&
        (expectedInstance === undefined || w.marker === expectedInstance)
      );
    }) &&
    snapshot.durableObjects.some((n) => n.className === QUOTA_CLASS) &&
    snapshot.workflow &&
    snapshot.containerApps.length > 0
  );
}

export function workerUrl(subdomain: string | null, worker: string): string | null {
  return subdomain ? `https://${worker}.${subdomain}.workers.dev` : null;
}

/**
 * Resolves the active HTTPS base URL for a public Worker (`ingest` or `mcp`), preferring
 * an attached Custom Domain (prioritizing `preferredHostname` when just attached) over
 * `workers.dev`, and returning `null` when `workers.dev` is disabled and no Custom Domain exists.
 */
export function workerIngressUrl(
  snapshot: Snapshot,
  worker: string,
  workersDev: boolean | null,
  preferredHostname?: string,
): string | null {
  const custom = workerDomains(snapshot, worker);
  if (custom.length > 0) {
    const preferred = preferredHostname
      ? custom.find((d) => d.hostname === preferredHostname)
      : undefined;
    const chosen = preferred ?? custom[0];
    return chosen ? `https://${chosen.hostname}` : null;
  }
  if (workersDev === false) return null;
  return workerUrl(snapshot.subdomain, worker);
}
