/**
 * The Cloudflare REST calls `hapsu cf` makes itself: every read (preflight, discovery, status)
 * and every delete (teardown). Creating resources and deploying Workers goes through Wrangler
 * (wrangler.ts), the path Cloudflare documents and the one provision.py proved.
 *
 * Error messages carry the HTTP status and Cloudflare's error codes and messages, never a
 * request header or a token.
 */

import { fetchWithRetry, NetworkRetryError, type RetryDeps, redactSecrets } from "../net.ts";

export const CF_API = "https://api.cloudflare.com/client/v4";

const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
  "PUT",
  "DELETE",
]);

export interface CloudflareApiOptions extends RetryDeps {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxElapsedMs?: number;
}

export interface RequestOptions {
  /** Override method-based idempotency (e.g. true for read-only POST queries). */
  readonly idempotent?: boolean;
}

export class ApiError extends Error {
  override name = "ApiError";
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

interface Envelope<T> {
  success?: boolean;
  result?: T;
  errors?: { code?: number; message?: string }[];
  result_info?: {
    page?: number;
    total_pages?: number;
    count?: number;
    total_count?: number;
    cursor?: string;
  };
}

export interface PipelineResource {
  readonly id: string;
  readonly name: string;
}

export interface CatalogInfo {
  readonly status: string;
  readonly catalogUri: string;
  readonly warehouse: string;
  readonly compaction: string | undefined;
  readonly compactionTargetSizeMb: string | undefined;
  readonly snapshotExpiration: string | undefined;
  readonly maxSnapshotAge: string | undefined;
  readonly minSnapshotsToKeep: number | undefined;
  /** "present" once a maintenance token is stored; compaction and expiration need it to run. */
  readonly credentialStatus: string | undefined;
}

export interface ContainerApp {
  readonly id: string;
  readonly name: string;
  readonly namespaceId: string | undefined;
}

export interface DurableObjectNamespaceInfo {
  readonly id: string;
  readonly name: string;
  /** The Worker that implements the class. */
  readonly script: string | undefined;
  readonly className: string | undefined;
}

export interface WorkflowStepInfo {
  readonly type?: string;
  readonly name?: string;
  readonly success?: boolean | null;
  readonly output?: unknown;
  readonly start?: string;
  readonly end?: string;
}

export interface WorkflowInstanceInfo {
  readonly id?: string;
  readonly status?: string;
  readonly output?: unknown;
  readonly error?: unknown;
  readonly steps?: readonly WorkflowStepInfo[];
}

export class CloudflareApi {
  private readonly retryOptions: CloudflareApiOptions;
  private readonly token: string;
  readonly accountId: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    token: string,
    accountId: string,
    fetchImpl: typeof fetch,
    options: CloudflareApiOptions = {},
  ) {
    this.token = token;
    this.accountId = accountId;
    this.fetchImpl = fetchImpl;
    this.retryOptions = options;
  }

  private get base(): string {
    return `${CF_API}/accounts/${this.accountId}`;
  }

  private get secrets(): readonly string[] {
    return [this.token, this.accountId];
  }

  async raw(
    method: string,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<{
    status: number;
    body: Envelope<unknown> | null;
    attempts: number;
    retryAfterExceededSec?: number;
  }> {
    const idempotent = options.idempotent ?? IDEMPOTENT_METHODS.has(method.toUpperCase());
    const url = path.startsWith("https://") ? path : `${this.base}${path}`;
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    let result: Awaited<ReturnType<typeof fetchWithRetry>>;
    try {
      result = await fetchWithRetry(
        (signal) =>
          this.fetchImpl(url, {
            signal,
            method,
            headers: {
              authorization: `Bearer ${this.token}`,
              ...(serialized === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(serialized === undefined ? {} : { body: serialized }),
          }),
        {
          idempotent,
          secrets: this.secrets,
          ...this.retryOptions,
        },
      );
    } catch (err) {
      const msg =
        err instanceof NetworkRetryError
          ? err.message
          : redactSecrets(err instanceof Error ? err.message : "network error", this.secrets);
      throw new ApiError(`${method} ${redactPath(path, this.secrets)}: ${msg}`, 0);
    }
    const res = result.response;
    const text = await res.text();
    let parsed: Envelope<unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Envelope<unknown>) : null;
    } catch {
      parsed = null;
    }
    return {
      status: res.status,
      body: parsed,
      attempts: result.attempts,
      ...(result.retryAfterExceededSec !== undefined
        ? { retryAfterExceededSec: result.retryAfterExceededSec }
        : {}),
    };
  }

  /** A REST call requiring a result, including POST-created Workflow instances. */
  async request<T>(
    method: string,
    path: string,
    payload?: unknown,
    options: RequestOptions = {},
  ): Promise<T> {
    const { status, body, attempts, retryAfterExceededSec } = await this.raw(
      method,
      path,
      payload,
      options,
    );
    if (status >= 300 || !body || body.result === undefined || body.success === false)
      throw apiError(method, path, status, body, {
        attempts,
        secrets: this.secrets,
        ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
      });
    return body.result as T;
  }

  async get<T>(path: string): Promise<T> {
    const { status, body, attempts, retryAfterExceededSec } = await this.raw("GET", path);
    if (status !== 200 || body?.success === false)
      throw apiError("GET", path, status, body, {
        attempts,
        secrets: this.secrets,
        ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
      });
    return body?.result as T;
  }

  /** GET that answers null on 404 (and on the "not found" codes Cloudflare sends with 4xx). */
  async getOptional<T>(path: string): Promise<T | null> {
    const { status, body, attempts, retryAfterExceededSec } = await this.raw("GET", path);
    if (status === 404) return null;
    if (status !== 200 || body?.success === false)
      throw apiError("GET", path, status, body, {
        attempts,
        secrets: this.secrets,
        ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
      });
    return body?.result as T;
  }

  /** Every page of a `page`/`per_page` listing. */
  async list<T>(path: string, perPage = 100): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 1000; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const { status, body, attempts, retryAfterExceededSec } = await this.raw(
        "GET",
        `${path}${sep}page=${page}&per_page=${perPage}`,
      );
      if (status !== 200 || body?.success === false)
        throw apiError("GET", path, status, body, {
          attempts,
          secrets: this.secrets,
          ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
        });
      const items = body?.result as T[];
      if (!Array.isArray(items)) throw new ApiError("listing malformed", status);
      out.push(...items);
      const info = body?.result_info;
      const totalPages =
        info?.total_pages ??
        (info?.total_count !== undefined ? Math.ceil(info.total_count / perPage) : undefined);
      if (items.length === 0 || totalPages === undefined || page >= totalPages) return out;
    }
    throw new ApiError("listing pagination limit exceeded", 200);
  }

  /** DELETE; a 404 counts as done. */
  async delete(path: string): Promise<void> {
    const { status, body, attempts, retryAfterExceededSec } = await this.raw("DELETE", path);
    if (status === 404 || (status < 300 && body?.success !== false)) return;
    throw apiError("DELETE", path, status, body, {
      attempts,
      secrets: this.secrets,
      ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
    });
  }

  async post(path: string, payload?: unknown, options: RequestOptions = {}): Promise<void> {
    const { status, body, attempts, retryAfterExceededSec } = await this.raw(
      "POST",
      path,
      payload ?? {},
      options,
    );
    if (status >= 300 || body?.success === false)
      throw apiError("POST", path, status, body, {
        attempts,
        secrets: this.secrets,
        ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
      });
  }

  // --- Reads -------------------------------------------------------------------------------

  async listBuckets(): Promise<string[]> {
    const found: string[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const path = `/r2/buckets?per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const { status, body, attempts } = await this.raw("GET", path);
      if (status !== 200 || body?.success === false)
        throw apiError("GET", path, status, body, { attempts, secrets: this.secrets });
      const result = body?.result as
        | { buckets?: { name?: string }[] }
        | { name?: string }[]
        | undefined;
      const buckets = Array.isArray(result) ? result : result?.buckets;
      if (!Array.isArray(buckets)) throw new ApiError("bucket listing malformed", status);
      found.push(...buckets.map((b) => b.name).filter((n): n is string => typeof n === "string"));
      cursor = body?.result_info?.cursor;
      if (cursor && seen.has(cursor)) throw new ApiError("bucket listing repeated cursor", status);
      if (cursor) seen.add(cursor);
    } while (cursor);
    return found;
  }

  async catalog(bucket: string): Promise<CatalogInfo | null> {
    const { status, body, attempts, retryAfterExceededSec } = await this.raw(
      "GET",
      `/r2-catalog/${bucket}`,
    );
    if (
      status === 404 ||
      (body?.success === false &&
        status < 500 &&
        status !== 401 &&
        status !== 403 &&
        status !== 429)
    )
      return null;
    if (status !== 200)
      throw apiError("GET", `/r2-catalog/${bucket}`, status, body, {
        attempts,
        secrets: this.secrets,
        ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
      });
    const r = (body?.result ?? {}) as {
      status?: string;
      catalog_uri?: string;
      name?: string;
      credential_status?: string;
      maintenance_config?: {
        compaction?: { state?: string; target_size_mb?: string | number };
        snapshot_expiration?: {
          state?: string;
          max_snapshot_age?: string;
          min_snapshots_to_keep?: number;
        };
      };
    };
    const rawTarget = r.maintenance_config?.compaction?.target_size_mb;
    const rawMinKeep = r.maintenance_config?.snapshot_expiration?.min_snapshots_to_keep;
    return {
      status: r.status ?? "unknown",
      catalogUri: r.catalog_uri ?? "",
      warehouse: r.name ?? "",
      compaction: r.maintenance_config?.compaction?.state,
      compactionTargetSizeMb:
        typeof rawTarget === "string" || typeof rawTarget === "number"
          ? String(rawTarget)
          : undefined,
      snapshotExpiration: r.maintenance_config?.snapshot_expiration?.state,
      maxSnapshotAge: r.maintenance_config?.snapshot_expiration?.max_snapshot_age,
      minSnapshotsToKeep: typeof rawMinKeep === "number" ? rawMinKeep : undefined,
      credentialStatus: r.credential_status,
    };
  }

  listPipelineResources(kind: "streams" | "sinks" | "pipelines"): Promise<PipelineResource[]> {
    return this.list<PipelineResource>(`/pipelines/v1/${kind}`);
  }

  async listWorkers(): Promise<string[]> {
    const scripts = await this.request<{ id?: string }[]>("GET", "/workers/scripts");
    return (scripts ?? []).map((s) => s.id).filter((n): n is string => typeof n === "string");
  }

  async hasActiveDeployment(script: string): Promise<boolean> {
    const result = await this.request<{ deployments: { versions: { percentage: number }[] }[] }>(
      "GET",
      `/workers/scripts/${script}/deployments`,
    );
    return result.deployments[0]?.versions.some((version) => version.percentage > 0) ?? false;
  }

  async workerSubdomainEnabled(script: string): Promise<boolean> {
    const result = await this.request<{ enabled?: unknown } | null>(
      "GET",
      `/workers/scripts/${script}/subdomain`,
    );
    if (!result || typeof result !== "object" || typeof result.enabled !== "boolean") {
      throw new ApiError(
        `GET /workers/scripts/${script}/subdomain: missing boolean enabled flag`,
        200,
      );
    }
    return result.enabled;
  }

  async workerSecretNames(script: string): Promise<string[]> {
    const secrets = await this.getOptional<{ name?: string }[]>(
      `/workers/scripts/${script}/secrets`,
    );
    return (secrets ?? []).map((s) => s.name).filter((n): n is string => typeof n === "string");
  }

  async workersSubdomain(): Promise<string | null> {
    const r = await this.getOptional<{ subdomain?: string }>("/workers/subdomain");
    return r?.subdomain || null;
  }

  async listWorkflows(): Promise<{ name: string; scriptName: string | undefined }[]> {
    const items = await this.list<{ name?: string; script_name?: string }>("/workflows");
    return items
      .filter((w): w is { name: string; script_name?: string } => typeof w.name === "string")
      .map((w) => ({ name: w.name, scriptName: w.script_name }));
  }

  async listContainerApps(): Promise<ContainerApp[]> {
    const apps = await this.get<
      { id?: string; name?: string; durable_objects?: { namespace_id?: string } }[]
    >("/containers/applications");
    return (apps ?? [])
      .filter(
        (a): a is { id: string; name: string; durable_objects?: { namespace_id?: string } } =>
          typeof a.id === "string" && typeof a.name === "string",
      )
      .map((a) => ({ id: a.id, name: a.name, namespaceId: a.durable_objects?.namespace_id }));
  }

  /** Every Durable Object namespace in the account. */
  async listDurableObjectNamespaces(): Promise<DurableObjectNamespaceInfo[]> {
    const items = await this.list<{ id?: string; name?: string; script?: string; class?: string }>(
      "/workers/durable_objects/namespaces",
    );
    return items
      .filter((n): n is { id: string } & typeof n => typeof n.id === "string")
      .map((n) => ({ id: n.id, name: n.name ?? "", script: n.script, className: n.class }));
  }

  /** Checks whether a Cloudflare Workflow exists (`GET /workflows/{workflow_name}`). */
  async getWorkflow(workflowName: string): Promise<{ readonly name?: string }> {
    return this.get<{ readonly name?: string }>(`/workflows/${encodeURIComponent(workflowName)}`);
  }

  /**
   * Starts a Cloudflare Workflow instance (`POST /workflows/{workflow_name}/instances`).
   * Returns the instance ID assigned/confirmed by Cloudflare.
   */
  async triggerWorkflow(
    workflowName: string,
    instanceId: string,
    params: Record<string, unknown>,
  ): Promise<string> {
    const result = await this.request<{ id?: string }>(
      "POST",
      `/workflows/${encodeURIComponent(workflowName)}/instances`,
      { instance_id: instanceId, params },
    );
    return typeof result?.id === "string" && result.id.length > 0 ? result.id : instanceId;
  }

  /** Fetches the status, steps and output of a Workflow instance. */
  async getWorkflowInstance(
    workflowName: string,
    instanceId: string,
  ): Promise<WorkflowInstanceInfo> {
    return this.get<WorkflowInstanceInfo>(
      `/workflows/${encodeURIComponent(workflowName)}/instances/${encodeURIComponent(instanceId)}`,
    );
  }
}

function redactPath(path: string, secrets: readonly string[] = []): string {
  return redactSecrets(path, secrets);
}

function apiError(
  method: string,
  path: string,
  status: number,
  body: Envelope<unknown> | null,
  meta: {
    readonly attempts?: number;
    readonly retryAfterExceededSec?: number;
    readonly secrets?: readonly string[];
  } = {},
): ApiError {
  const secrets = meta.secrets ?? [];
  const errors = redactSecrets(
    (body?.errors ?? []).map((e) => `${e.code ?? "?"} ${e.message ?? ""}`.trim()).join("; "),
    secrets,
  );
  const notes: string[] = [];
  if (meta.retryAfterExceededSec !== undefined) {
    notes.push(`Retry-After ${meta.retryAfterExceededSec}s exceeds retry limit`);
  }
  if (meta.attempts !== undefined && meta.attempts > 1) {
    notes.push(`after ${meta.attempts} attempts`);
  } else if (meta.retryAfterExceededSec !== undefined && meta.attempts !== undefined) {
    notes.push(`attempt ${meta.attempts}`);
  }
  const suffix = notes.length > 0 ? ` (${notes.join("; ")})` : "";
  return new ApiError(
    `${method} ${redactPath(path, secrets)}: HTTP ${status}${errors ? ` (${errors})` : ""}${suffix}`,
    status,
  );
}
