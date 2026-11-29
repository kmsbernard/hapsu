/**
 * The Cloudflare REST calls `hapsu cf` makes itself: every read (preflight, discovery, status)
 * and every delete (teardown). Creating resources and deploying Workers goes through Wrangler
 * (wrangler.ts), the path Cloudflare documents and the one provision.py proved.
 *
 * Error messages carry the HTTP status and Cloudflare's error codes and messages, never a
 * request header or a token.
 */

export const CF_API = "https://api.cloudflare.com/client/v4";

export class ApiError extends Error {
  override name = "ApiError";
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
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
  readonly snapshotExpiration: string | undefined;
  readonly maxSnapshotAge: string | undefined;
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

export class CloudflareApi {
  constructor(
    private readonly token: string,
    readonly accountId: string,
    private readonly fetchImpl: typeof fetch,
  ) {}

  private get base(): string {
    return `${CF_API}/accounts/${this.accountId}`;
  }

  async raw(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Envelope<unknown> | null }> {
    let res: Response;
    try {
      res = await this.fetchImpl(path.startsWith("https://") ? path : `${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (err) {
      throw new ApiError(
        `${method} ${redactPath(path)}: ${err instanceof Error ? err.message : "network error"}`,
        0,
      );
    }
    const text = await res.text();
    let parsed: Envelope<unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Envelope<unknown>) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
  }

  async get<T>(path: string): Promise<T> {
    const { status, body } = await this.raw("GET", path);
    if (status !== 200 || body?.success === false) throw apiError("GET", path, status, body);
    return body?.result as T;
  }

  /** GET that answers null on 404 (and on the "not found" codes Cloudflare sends with 4xx). */
  async getOptional<T>(path: string): Promise<T | null> {
    const { status, body } = await this.raw("GET", path);
    if (status === 404) return null;
    if (status !== 200 || body?.success === false) throw apiError("GET", path, status, body);
    return body?.result as T;
  }

  /** Every page of a `page`/`per_page` listing. */
  async list<T>(path: string, perPage = 100): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 1000; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const { status, body } = await this.raw(
        "GET",
        `${path}${sep}page=${page}&per_page=${perPage}`,
      );
      if (status !== 200 || body?.success === false) throw apiError("GET", path, status, body);
      const items = (body?.result ?? []) as T[];
      out.push(...items);
      const info = body?.result_info;
      const totalPages =
        info?.total_pages ??
        (info?.total_count !== undefined ? Math.ceil(info.total_count / perPage) : undefined);
      if (items.length === 0 || totalPages === undefined || page >= totalPages) break;
    }
    return out;
  }

  /** DELETE; a 404 counts as done. */
  async delete(path: string): Promise<void> {
    const { status, body } = await this.raw("DELETE", path);
    if (status === 404 || (status < 300 && body?.success !== false)) return;
    throw apiError("DELETE", path, status, body);
  }

  async post(path: string, payload?: unknown): Promise<void> {
    const { status, body } = await this.raw("POST", path, payload ?? {});
    if (status >= 300 || body?.success === false) throw apiError("POST", path, status, body);
  }

  // --- Reads -------------------------------------------------------------------------------

  async listBuckets(): Promise<string[]> {
    const result = await this.get<{ buckets?: { name?: string }[] } | { name?: string }[]>(
      "/r2/buckets?per_page=1000",
    );
    const buckets = Array.isArray(result) ? result : (result?.buckets ?? []);
    return buckets.map((b) => b.name).filter((n): n is string => typeof n === "string");
  }

  async catalog(bucket: string): Promise<CatalogInfo | null> {
    const { status, body } = await this.raw("GET", `/r2-catalog/${bucket}`);
    if (
      status === 404 ||
      (body?.success === false && status < 500 && status !== 401 && status !== 403)
    )
      return null;
    if (status !== 200) throw apiError("GET", `/r2-catalog/${bucket}`, status, body);
    const r = (body?.result ?? {}) as {
      status?: string;
      catalog_uri?: string;
      name?: string;
      credential_status?: string;
      maintenance_config?: {
        compaction?: { state?: string };
        snapshot_expiration?: { state?: string; max_snapshot_age?: string };
      };
    };
    return {
      status: r.status ?? "unknown",
      catalogUri: r.catalog_uri ?? "",
      warehouse: r.name ?? "",
      compaction: r.maintenance_config?.compaction?.state,
      snapshotExpiration: r.maintenance_config?.snapshot_expiration?.state,
      maxSnapshotAge: r.maintenance_config?.snapshot_expiration?.max_snapshot_age,
      credentialStatus: r.credential_status,
    };
  }

  listPipelineResources(kind: "streams" | "sinks" | "pipelines"): Promise<PipelineResource[]> {
    return this.list<PipelineResource>(`/pipelines/v1/${kind}`);
  }

  async listWorkers(): Promise<string[]> {
    const scripts = await this.get<{ id?: string }[]>("/workers/scripts");
    return (scripts ?? []).map((s) => s.id).filter((n): n is string => typeof n === "string");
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
}

function redactPath(path: string): string {
  return path.replace(/accounts\/[0-9a-f]{32}/g, "accounts/<account>");
}

function apiError(
  method: string,
  path: string,
  status: number,
  body: Envelope<unknown> | null,
): ApiError {
  const errors = (body?.errors ?? [])
    .map((e) => `${e.code ?? "?"} ${e.message ?? ""}`.trim())
    .join("; ");
  return new ApiError(
    `${method} ${redactPath(path)}: HTTP ${status}${errors ? ` (${errors})` : ""}`,
    status,
  );
}
