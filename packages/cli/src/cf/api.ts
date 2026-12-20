/**
 * The Cloudflare REST calls `hapsu` makes itself: every read (preflight, discovery, status)
 * and every delete (teardown). Creating resources and deploying Workers goes through Wrangler
 * (wrangler.ts), the path Cloudflare documents and the one provision.py proved.
 *
 * Error messages carry the HTTP status and Cloudflare's error codes and messages, never a
 * request header or a token.
 */

import { fetchWithRetry, NetworkRetryError, type RetryDeps, redactSecrets } from "../net.ts";
import { zeroTrustLinks } from "./blockers.ts";

export const CF_API = "https://api.cloudflare.com/client/v4";
/** Unified Cloudflare Zero Trust dashboard URL (moved under `dash.cloudflare.com` Oct 2026). */
export const ZERO_TRUST_DASHBOARD_URL = zeroTrustLinks().displayUrl;

const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
  "PUT",
  "DELETE",
]);

/** An ID no Access policy has: reading it tells "not found" apart from "not allowed". */
const NO_SUCH_ACCESS_POLICY = "00000000-0000-0000-0000-000000000000";

export interface CloudflareApiOptions extends RetryDeps {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxElapsedMs?: number;
}

export interface RequestOptions {
  /** Override method-based idempotency (e.g. true for read-only POST queries). */
  readonly idempotent?: boolean;
  /** Additional sensitive values to redact from any error message produced by this call. */
  readonly extraSecrets?: readonly string[];
  /** Optional caller abort signal (e.g. cancelling an in-flight polling probe). */
  readonly signal?: AbortSignal;
  /** Caps the attempts of this one request (1: never resent, not even after a 429). */
  readonly maxAttempts?: number;
}

export class ApiError extends Error {
  override name = "ApiError";
  readonly status: number;
  readonly codes: readonly number[];
  /** `METHOD /path` of the request, when the error came from one: Hapsu text, no response body. */
  readonly operation: string | undefined;

  constructor(message: string, status: number, codes: readonly number[] = [], operation?: string) {
    super(message);
    this.status = status;
    this.codes = codes;
    this.operation = operation;
  }
}

export interface SubscriptionInfo {
  readonly id: string;
  readonly state: string;
  readonly ratePlanId: string;
  readonly ratePlanPublicName: string;
  readonly componentNames: readonly string[];
}

/**
 * True when an account's subscription list contains an active Workers Paid plan.
 * Accepts documented active subscription states (`Paid`, `Provisioned`, `Trial`).
 */
export function hasWorkersPaidSubscription(subs: readonly SubscriptionInfo[]): boolean {
  return subs.some((s) => {
    const state = s.state.toLowerCase();
    if (
      state &&
      state !== "paid" &&
      state !== "provisioned" &&
      state !== "trial" &&
      state !== "active"
    ) {
      return false;
    }
    return (
      /workers[\s_-]*paid/i.test(s.ratePlanId) ||
      /workers[\s_-]*paid/i.test(s.ratePlanPublicName) ||
      s.componentNames.some((c) => /workers[\s_-]*paid/i.test(c))
    );
  });
}

interface EnvelopeError {
  readonly code?: number;
  readonly message?: string;
  /** Some Access endpoints put the text here instead of `message` (live 2026-12-09, issue #80). */
  readonly error?: string;
  readonly error_chain?: readonly EnvelopeError[];
}

function envelopeErrorText(e: EnvelopeError): string {
  return e.message ?? (typeof e.error === "string" ? e.error : "");
}

interface Envelope<T> {
  success?: boolean;
  result?: T;
  errors?: EnvelopeError[];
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

export interface WorkflowStepAttemptInfo {
  readonly success?: boolean | null;
  readonly error?: { readonly name?: string; readonly message?: string } | null;
  readonly start?: string;
  readonly end?: string;
}

export interface WorkflowStepInfo {
  /** `step`, `sleep`, `waitForEvent`, `rollback` (a step's saga rollback), `termination`. */
  readonly type?: string;
  readonly name?: string;
  readonly success?: boolean | null;
  readonly output?: unknown;
  readonly start?: string;
  readonly end?: string;
  readonly attempts?: readonly WorkflowStepAttemptInfo[];
}

export interface WorkflowInstanceInfo {
  readonly id?: string;
  readonly status?: string;
  readonly output?: unknown;
  readonly error?: unknown;
  readonly params?: Record<string, unknown>;
  readonly steps?: readonly WorkflowStepInfo[];
}

export interface WorkflowInstanceSummary {
  readonly id: string;
  readonly status: string;
  readonly createdOn?: string;
  readonly versionId?: string;
}

export interface WorkerSettings {
  readonly bindings: WorkerBinding[];
  readonly limits?: {
    readonly cpu_ms?: number;
    readonly subrequests?: number;
  };
}

/** Cloudflare Workflow terminal statuses (run is no longer executing or rolling back). */
export const TERMINAL_WORKFLOW_STATUSES: ReadonlySet<string> = new Set([
  "complete",
  "errored",
  "terminated",
]);

/** Known non-terminal Cloudflare Workflow statuses (including `rollingBack` and `"unknown"`). */
export const NON_TERMINAL_WORKFLOW_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "paused",
  "waiting",
  "waitingForPause",
  "rollingBack",
  "unknown",
]);

/**
 * True while a Cloudflare Workflow instance may still be executing or rolling back.
 * Fails closed on any non-empty status outside `TERMINAL_WORKFLOW_STATUSES` (e.g. `rollingBack`,
 * `unknown`, or future Cloudflare active statuses) so upgrade/secret guards never interrupt work.
 */
export function isWorkflowNonTerminal(status: string | undefined): boolean {
  if (typeof status !== "string") return false;
  const trimmed = status.trim();
  if (trimmed === "") return false;
  return !TERMINAL_WORKFLOW_STATUSES.has(trimmed);
}

export interface ZoneInfo {
  readonly id: string;
  readonly name: string;
  readonly status: string;
}

export interface WorkerDomain {
  readonly id: string;
  readonly zoneId: string;
  readonly zoneName: string;
  readonly hostname: string;
  readonly service: string;
  readonly environment: string;
}

export interface AccessPolicyInput {
  readonly name: string;
  readonly decision: "allow" | "non_identity";
  readonly include: readonly Record<string, unknown>[];
}

export interface AccessApp {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly aud: string;
  readonly type: string;
  /** Policy names reported by Cloudflare on the application object. */
  readonly policies: readonly string[];
  /** Additional self-hosted domains / destination URIs configured on the application. */
  readonly selfHostedDomains: readonly string[];
}

/** Options of a settings PATCH that sets plain-text variables (`setWorkerPlainVar(s)`). */
export interface PlainVarsOptions {
  readonly exports?: Readonly<Record<string, unknown>>;
  readonly bindings?: readonly WorkerBinding[];
  readonly idempotent?: boolean;
  readonly maxAttempts?: number;
}

export interface WorkerBinding {
  readonly type: string;
  readonly name: string;
  readonly text?: string;
  readonly [key: string]: unknown;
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
    const callSecrets = options.extraSecrets?.length
      ? [...this.secrets, ...options.extraSecrets]
      : this.secrets;
    const url = path.startsWith("https://") ? path : `${this.base}${path}`;
    const isFormFactory = typeof body === "function";
    const serialized = body === undefined || isFormFactory ? undefined : JSON.stringify(body);
    let result: Awaited<ReturnType<typeof fetchWithRetry>>;
    try {
      result = await fetchWithRetry(
        (signal) => {
          const reqBody = isFormFactory ? (body as () => FormData)() : serialized;
          return this.fetchImpl(url, {
            signal,
            method,
            headers: {
              authorization: `Bearer ${this.token}`,
              ...(serialized === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(reqBody === undefined ? {} : { body: reqBody }),
          });
        },
        {
          idempotent,
          secrets: callSecrets,
          ...(options.signal ? { signal: options.signal } : {}),
          ...this.retryOptions,
          ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
        },
      );
    } catch (err) {
      const msg =
        err instanceof NetworkRetryError
          ? err.message
          : redactSecrets(err instanceof Error ? err.message : "network error", callSecrets);
      const operation = `${method} ${redactPath(path, callSecrets)}`;
      throw new ApiError(`${operation}: ${msg}`, 0, [], operation);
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
        secrets: [...this.secrets, ...(options.extraSecrets ?? [])],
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
  async list<T>(path: string, perPage = 100, options: RequestOptions = {}): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 1000; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const { status, body, attempts, retryAfterExceededSec } = await this.raw(
        "GET",
        `${path}${sep}page=${page}&per_page=${perPage}`,
        undefined,
        options,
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

  /**
   * A strict read of whether the bucket's R2 Data Catalog record exists, for cleanup evidence
   * (issue #351): only a 404 means absent, a successful answer means present, and anything
   * else is unknown (unlike `catalog()`, which reads many failed answers as no catalog).
   */
  async catalogRecord(
    bucket: string,
  ): Promise<
    | { kind: "absent" }
    | { kind: "present"; status: string; catalogUri: string; warehouse: string }
    | { kind: "unknown"; detail: string }
  > {
    try {
      const { status, body } = await this.raw("GET", `/r2-catalog/${bucket}`);
      if (status === 404) return { kind: "absent" };
      if (status === 200 && body?.success !== false && body?.result) {
        const r = body.result as { status?: unknown; catalog_uri?: unknown; name?: unknown };
        const str = (v: unknown, d: string) => (typeof v === "string" ? v : d);
        return {
          kind: "present",
          status: str(r.status, "unknown"),
          catalogUri: str(r.catalog_uri, ""),
          warehouse: str(r.name, ""),
        };
      }
      const errs = (body?.errors ?? []).map((e) => e.message).join("; ");
      return { kind: "unknown", detail: `HTTP ${status}${errs ? ` ${errs}` : ""}` };
    } catch (err) {
      return { kind: "unknown", detail: err instanceof Error ? err.message : String(err) };
    }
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

  /** A pipeline's run state (`running`, `failed`, ...) and, when failed, Cloudflare's reason. */
  async getPipelineStatus(
    id: string,
  ): Promise<{ readonly status: string | null; readonly failureReason: string | null }> {
    const r = await this.get<{ status?: unknown; failure_reason?: unknown } | null>(
      `/pipelines/v1/pipelines/${id}`,
    );
    return {
      status: typeof r?.status === "string" ? r.status.trim() || null : null,
      failureReason: typeof r?.failure_reason === "string" ? r.failure_reason : null,
    };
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
    return (await this.readWorkerSecretNames(script)) ?? [];
  }

  /** Like `workerSecretNames`, but null when the list could not be read (404 or no result). */
  async readWorkerSecretNames(script: string): Promise<string[] | null> {
    const secrets = await this.getOptional<{ name?: string }[]>(
      `/workers/scripts/${script}/secrets`,
    );
    if (secrets === null || secrets === undefined) return null;
    return secrets.map((s) => s.name).filter((n): n is string => typeof n === "string");
  }

  /**
   * Adds or updates one Worker secret without redeploying the script bundle
   * (`PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets`).
   * `extraSecrets` may pass individual sensitive values inside `text` so each is redacted
   * separately from any upstream error message. Returns true only when Cloudflare acknowledged
   * the write (`success: true`); a 2xx without it is an unconfirmed outcome.
   */
  async putWorkerSecret(
    script: string,
    name: string,
    text: string,
    extraSecrets: readonly string[] = [],
  ): Promise<boolean> {
    const path = `/workers/scripts/${script}/secrets`;
    const extra = [text, ...extraSecrets];
    const callSecrets = [...this.secrets, ...extra];
    const { status, body, attempts, retryAfterExceededSec } = await this.raw(
      "PUT",
      path,
      { name, text, type: "secret_text" },
      { extraSecrets: extra },
    );
    if (status >= 300 || body?.success === false) {
      throw apiError("PUT", path, status, body, {
        attempts,
        secrets: callSecrets,
        ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
      });
    }
    return body?.success === true;
  }

  /** Deletes a secret from a deployed Worker (`DELETE /workers/scripts/{script}/secrets/{name}`). */
  async deleteWorkerSecret(script: string, name: string): Promise<void> {
    await this.delete(
      `/workers/scripts/${encodeURIComponent(script)}/secrets/${encodeURIComponent(name)}?url_encoded=true`,
    );
  }

  async workersSubdomain(options: RequestOptions = {}): Promise<string | null> {
    const { status, body, attempts, retryAfterExceededSec } = await this.raw(
      "GET",
      "/workers/subdomain",
      undefined,
      options,
    );
    if (status === 404) return null;
    if (status !== 200 || body?.success === false) {
      throw apiError("GET", "/workers/subdomain", status, body, {
        attempts,
        secrets: this.secrets,
        ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
      });
    }
    const r = body?.result as { subdomain?: string } | null | undefined;
    return r?.subdomain || null;
  }

  /**
   * Registers the account's `workers.dev` subdomain (`PUT /accounts/{id}/workers/subdomain`).
   * Requires `Workers Scripts Write` (already held by the deploy token).
   */
  async registerWorkersSubdomain(subdomain: string, options: RequestOptions = {}): Promise<string> {
    const result = await this.request<{ subdomain?: string }>(
      "PUT",
      "/workers/subdomain",
      { subdomain },
      { idempotent: true, ...options },
    );
    return result?.subdomain || subdomain;
  }

  /**
   * Lists all pages of account subscriptions (`GET /accounts/{id}/subscriptions`).
   * Requires `Account > Billing > Read`. Throws `ApiError` on non-200.
   */
  async listSubscriptions(options: RequestOptions = {}): Promise<SubscriptionInfo[]> {
    const items = await this.list<RawSubscription>("/subscriptions", 50, options);
    return items.map((s) => ({
      id: typeof s.id === "string" ? s.id : "",
      state: typeof s.state === "string" ? s.state : "",
      ratePlanId: typeof s.rate_plan?.id === "string" ? s.rate_plan.id : "",
      ratePlanPublicName:
        typeof s.rate_plan?.public_name === "string" ? s.rate_plan.public_name : "",
      componentNames: Array.isArray(s.component_values)
        ? s.component_values.map((c) => (typeof c?.name === "string" ? c.name : "")).filter(Boolean)
        : [],
    }));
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

  /**
   * Lists instances of a Cloudflare Workflow (`GET /workflows/{workflow_name}/instances`),
   * sorted newest-first by `created_on`.
   */
  async listWorkflowInstances(
    workflowName: string,
    options: RequestOptions & { readonly status?: string } = {},
  ): Promise<WorkflowInstanceSummary[]> {
    const query = options.status ? `?status=${encodeURIComponent(options.status)}` : "";
    const items = await this.list<{
      id?: string;
      status?: string;
      created_on?: string;
      version_id?: string;
    }>(`/workflows/${encodeURIComponent(workflowName)}/instances${query}`, 50, options);
    return items
      .filter(
        (item): item is { id: string; status?: string; created_on?: string; version_id?: string } =>
          typeof item.id === "string" && item.id.length > 0,
      )
      .map((item) => ({
        id: item.id,
        status: item.status ?? "unknown",
        ...(typeof item.created_on === "string" ? { createdOn: item.created_on } : {}),
        ...(typeof item.version_id === "string" ? { versionId: item.version_id } : {}),
      }))
      .sort((a, b) => (b.createdOn ?? "").localeCompare(a.createdOn ?? ""));
  }

  /**
   * Terminates an active Workflow instance (`PATCH /workflows/{workflow_name}/instances/{id}/status`).
   * Passes `rollback: true` by default so Step 0's saga rollback releases locks/leases and cleans staging.
   */
  async terminateWorkflowInstance(
    workflowName: string,
    instanceId: string,
    options: { readonly rollback?: boolean } = {},
  ): Promise<void> {
    const rollback = options.rollback !== false;
    await this.request(
      "PATCH",
      `/workflows/${encodeURIComponent(workflowName)}/instances/${encodeURIComponent(instanceId)}/status`,
      {
        status: "terminate",
        ...(rollback ? { rollback: true } : {}),
      },
      { idempotent: true },
    );
  }

  /** Active Cloudflare zones in this account (uses root `/zones` endpoint). */
  async listActiveZones(options: RequestOptions = {}): Promise<ZoneInfo[]> {
    const items = await this.list<{ id?: string; name?: string; status?: string }>(
      `${CF_API}/zones?account.id=${encodeURIComponent(this.accountId)}&status=active`,
      50,
      options,
    );
    return items
      .filter(
        (z): z is { id: string; name: string } & typeof z =>
          typeof z.id === "string" && typeof z.name === "string",
      )
      .map((z) => ({ id: z.id, name: z.name.toLowerCase(), status: z.status ?? "active" }));
  }

  /** Every Workers Custom Domain attached in this account. */
  async listWorkerDomains(): Promise<WorkerDomain[]> {
    const items = await this.list<{
      id?: string;
      zone_id?: string;
      zone_name?: string;
      hostname?: string;
      service?: string;
      environment?: string;
    }>("/workers/domains");
    return items
      .filter(
        (d): d is { id: string; hostname: string; service: string } & typeof d =>
          typeof d.id === "string" &&
          typeof d.hostname === "string" &&
          typeof d.service === "string",
      )
      .map((d) => ({
        id: d.id,
        zoneId: d.zone_id ?? "",
        zoneName: d.zone_name ?? "",
        hostname: d.hostname.toLowerCase(),
        service: d.service,
        environment: d.environment ?? "production",
      }));
  }

  /**
   * Attaches a Custom Domain to a Worker (Cloudflare creates the DNS record and TLS certificate).
   * Matches current Cloudflare Attach Worker Domain API (`zone_id` optional, no `environment` field).
   */
  async attachWorkerDomain(params: {
    readonly zoneId?: string;
    readonly hostname: string;
    readonly service: string;
  }): Promise<WorkerDomain> {
    const payload: Record<string, string> = {
      hostname: params.hostname,
      service: params.service,
      ...(params.zoneId ? { zone_id: params.zoneId } : {}),
    };
    const { status, body, attempts, retryAfterExceededSec } = await this.raw(
      "PUT",
      "/workers/domains",
      payload,
      { idempotent: true },
    );
    if (status >= 300 || body?.success === false) {
      const errorCodes = extractEnvelopeErrorCodes(body);
      const codes = new Set(errorCodes);
      const cfErrors = (body?.errors ?? [])
        .map((e) => [e.code, envelopeErrorText(e)].filter(Boolean).join(" "))
        .filter(Boolean)
        .join("; ");
      const cfDetail = cfErrors ? redactSecrets(cfErrors, this.secrets) : "";
      if (status === 409 || codes.has(100117)) {
        throw new ApiError(
          `cannot attach Custom Domain "${params.hostname}"${cfDetail ? ` (${cfDetail})` : ""}: check for an existing conflicting DNS record (CNAME, A, or AAAA) on this hostname, remove it in Cloudflare DNS, or choose another hostname.`,
          status,
          errorCodes,
        );
      }
      if (status === 403) {
        throw new ApiError(
          `permission denied attaching Custom Domain "${params.hostname}" (HTTP 403${cfDetail ? `: ${cfDetail}` : ""}): verify your deploy token has Account > Workers Scripts > Edit (and Zone > Workers Routes > Edit if your account enforces zone-level route permissions).`,
          status,
          errorCodes,
        );
      }
      throw apiError("PUT", "/workers/domains", status, body, {
        attempts,
        secrets: this.secrets,
        ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
      });
    }
    const r = (body?.result ?? {}) as {
      id?: string;
      zone_id?: string;
      zone_name?: string;
      hostname?: string;
      service?: string;
      environment?: string;
    };
    return {
      id: r.id ?? "",
      zoneId: r.zone_id ?? params.zoneId ?? "",
      zoneName: r.zone_name ?? "",
      hostname: (r.hostname ?? params.hostname).toLowerCase(),
      service: r.service ?? params.service,
      environment: r.environment ?? "production",
    };
  }

  /** Detaches a Workers Custom Domain by ID. */
  async deleteWorkerDomain(domainId: string): Promise<void> {
    await this.delete(`/workers/domains/${encodeURIComponent(domainId)}`);
  }

  /** Enables or disables a Worker's `workers.dev` route (and preview URLs). */
  async setWorkerSubdomainEnabled(
    script: string,
    enabled: boolean,
    previewsEnabled = false,
  ): Promise<void> {
    await this.post(
      `/workers/scripts/${script}/subdomain`,
      { enabled, previews_enabled: previewsEnabled },
      { idempotent: true },
    );
  }

  /** Reads a Worker's current settings (`bindings` and `limits`) from `/workers/scripts/{script}/settings`. */
  async workerSettings(script: string): Promise<WorkerSettings> {
    const result = await this.get<{
      bindings?: WorkerBinding[];
      limits?: { cpu_ms?: number; subrequests?: number };
    }>(`/workers/scripts/${script}/settings`);
    return {
      bindings: Array.isArray(result?.bindings) ? result.bindings : [],
      ...(result?.limits ? { limits: result.limits } : {}),
    };
  }

  /** Reads a Worker's current bindings from `/workers/scripts/{script}/settings`. */
  async workerSettingsBindings(script: string): Promise<WorkerBinding[]> {
    return (await this.workerSettings(script)).bindings;
  }

  /**
   * Upserts a single `plain_text` variable on a Worker via `PATCH /workers/scripts/{script}/settings`
   * (multipart/form-data `settings` JSON Blob). Preserves every other binding—including secrets—using
   * Cloudflare's documented `{"type":"inherit","name":...}` bindings (live-verified 2026-12-04),
   * then re-reads `workerSecretNames` as a fail-closed safeguard that no secret was lost. A
   * secret of the same name is replaced by the variable (live-verified 2026-12-16, issue #320).
   *
   * A Worker that implements Durable Objects must pass its `exports` (the DO classes as in its
   * wrangler config): without them Cloudflare refuses the PATCH with 100402 "Durable Object
   * exports reconciliation failed" (live 2026-12-16).
   *
   * `bindings`: build the PATCH from these (the caller's own validated read) instead of a fresh
   * GET. `idempotent: false`: never resend the PATCH after a 5xx or a dropped connection; the
   * caller reconciles instead (write-keys.ts).
   */
  async setWorkerPlainVar(
    script: string,
    name: string,
    value: string,
    options: PlainVarsOptions = {},
  ): Promise<void> {
    await this.setWorkerPlainVars(script, { [name]: value }, options);
  }

  /**
   * `setWorkerPlainVar` for several variables in one PATCH (the ingest quotas, issue #332): the
   * same request, with one `plain_text` binding per variable and every other binding inherited.
   */
  async setWorkerPlainVars(
    script: string,
    vars: Readonly<Record<string, string>>,
    options: PlainVarsOptions = {},
  ): Promise<void> {
    const written = (n: string) => Object.hasOwn(vars, n);
    const existingBindings = options.bindings ?? (await this.workerSettingsBindings(script));
    const priorSecrets = existingBindings
      .filter((b) => (b.type === "secret_text" || b.type === "secret_key") && !written(b.name))
      .map((b) => b.name);
    const inherited = existingBindings
      .filter((b) => !written(b.name))
      .map((b) => ({ type: "inherit", name: b.name }));
    const settingsPayload = JSON.stringify({
      bindings: [
        ...inherited,
        ...Object.entries(vars).map(([name, text]) => ({ type: "plain_text", name, text })),
      ],
      ...(options.exports && Object.keys(options.exports).length > 0
        ? { exports: options.exports }
        : {}),
    });
    const path = `/workers/scripts/${script}/settings`;
    const { status, body, attempts, retryAfterExceededSec } = await this.raw(
      "PATCH",
      path,
      () => {
        const form = new FormData();
        form.set("settings", new Blob([settingsPayload], { type: "application/json" }));
        return form;
      },
      {
        idempotent: options.idempotent ?? true,
        ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
      },
    );
    if (status >= 300 || body?.success === false) {
      throw apiError("PATCH", path, status, body, {
        attempts,
        secrets: this.secrets,
        ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
      });
    }
    if (priorSecrets.length > 0) {
      const afterSecrets = new Set(await this.workerSecretNames(script));
      const dropped = priorSecrets.filter((s) => !afterSecrets.has(s));
      if (dropped.length > 0) {
        throw new ApiError(
          `PATCH ${path} unexpectedly dropped Worker secrets (${dropped.join(", ")}). Re-deploy or rotate them immediately.`,
          500,
        );
      }
    }
  }

  /**
   * Lists Cloudflare Zero Trust Access applications in the account. An empty result means there
   * are none: when the token may not read them, this throws a 401/403 `ApiError`.
   */
  async listAccessApps(options: RequestOptions = {}): Promise<AccessApp[]> {
    const items = await this.list<RawAccessApp>("/access/apps", 50, options);
    if (items.length === 0) await this.confirmAccessReadable(options);
    return items.map(parseAccessApp).filter((a): a is AccessApp => a !== null);
  }

  /**
   * Without any Access permission `GET /access/apps` answers 200 with an empty list, and so does
   * `GET /access/policies`. Reading one policy that does not exist does tell the two apart, with
   * the same `Access: Apps and Policies` permission: 404 (12135) when allowed, 403 (1010) when
   * not (live 2026-12-10, issue #188). `GET /access/organizations` is no substitute: it needs
   * another permission and answers 403 to a correctly scoped deploy token. Any other answer, such
   * as a proxy's HTML page, proves nothing and is an error.
   */
  private async confirmAccessReadable(options: RequestOptions): Promise<void> {
    const path = `/access/policies/${NO_SUCH_ACCESS_POLICY}`;
    const { status, body, attempts, retryAfterExceededSec } = await this.raw(
      "GET",
      path,
      undefined,
      options,
    );
    const cfDetail = formatCfErrors(body, this.secrets);
    if (!isZeroTrustNotEnabledError(status, cfDetail)) {
      if (status === 200 && body?.success === true) return;
      if (status === 404 && body?.success === false && isAccessPolicyNotFound(body)) return;
      if (status === 200 || status === 404) {
        throw new ApiError(
          `Cloudflare returned an empty Access application list, and whether this token may read Access applications could not be confirmed (GET ${path}: HTTP ${status}${cfDetail ? `: ${cfDetail}` : ", unrecognized response"}).`,
          status,
          extractEnvelopeErrorCodes(body),
        );
      }
      if (status === 401 || status === 403) {
        throw new ApiError(
          `Cloudflare returned an empty Access application list, but this token may not read Access applications (HTTP ${status}${cfDetail ? `: ${cfDetail}` : ""}): grant Account > Access: Apps and Policies > Edit on your deploy token.`,
          status,
          extractEnvelopeErrorCodes(body),
        );
      }
    }
    throw apiError("GET", path, status, body, {
      attempts,
      secrets: this.secrets,
      ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
    });
  }

  /** Creates a Self-hosted Cloudflare Access application with inline policies. */
  async createAccessApp(params: {
    readonly name: string;
    readonly domain: string;
    readonly sessionDuration?: string;
    readonly policies: readonly AccessPolicyInput[];
  }): Promise<AccessApp> {
    const { status, body, attempts, retryAfterExceededSec } = await this.raw(
      "POST",
      "/access/apps",
      {
        name: params.name,
        domain: params.domain,
        type: "self_hosted",
        session_duration: params.sessionDuration ?? "24h",
        policies: params.policies,
      },
    );
    if (status >= 300 || body?.success === false) {
      const errorCodes = extractEnvelopeErrorCodes(body);
      const cfDetail = formatCfErrors(body, this.secrets);
      if (isZeroTrustNotEnabledError(status, cfDetail)) {
        throw new ApiError(
          `Cloudflare Zero Trust is not enabled on this account${cfDetail ? ` (${cfDetail})` : ""}. Complete the one-time Zero Trust setup at ${ZERO_TRUST_DASHBOARD_URL} and retry.`,
          status,
          errorCodes,
        );
      }
      if (status === 403) {
        throw new ApiError(
          `permission denied creating Cloudflare Access application "${params.domain}" (HTTP 403${cfDetail ? `: ${cfDetail}` : ""}): grant Account > Access: Apps and Policies > Edit on your deploy token.`,
          status,
          errorCodes,
        );
      }
      throw apiError("POST", "/access/apps", status, body, {
        attempts,
        secrets: this.secrets,
        ...(retryAfterExceededSec !== undefined ? { retryAfterExceededSec } : {}),
      });
    }
    const r = (body?.result ?? {}) as RawAccessApp;
    const parsed = parseAccessApp({
      ...r,
      name: r.name ?? params.name,
      domain: r.domain ?? params.domain,
      policies: r.policies ?? params.policies.map((p) => ({ name: p.name })),
    });
    if (!parsed) {
      throw new ApiError(
        `POST /access/apps succeeded but response was missing required id or aud field`,
        status,
      );
    }
    return parsed;
  }

  /** Deletes a Cloudflare Zero Trust Access application by ID. */
  async deleteAccessApp(appId: string): Promise<void> {
    await this.delete(`/access/apps/${encodeURIComponent(appId)}`);
  }
}

interface RawSubscription {
  readonly id?: string;
  readonly state?: string;
  readonly rate_plan?: { readonly id?: string; readonly public_name?: string };
  readonly component_values?: readonly { readonly name?: string }[];
}

interface RawAccessApp {
  readonly id?: string;
  readonly name?: string;
  readonly domain?: string;
  readonly aud?: string;
  readonly type?: string;
  readonly policies?: readonly (string | { readonly name?: string })[];
  readonly self_hosted_domains?: readonly string[];
  readonly destinations?: readonly { readonly uri?: string }[];
}

function parseAccessApp(r: RawAccessApp): AccessApp | null {
  if (
    typeof r.id !== "string" ||
    !r.id ||
    typeof r.name !== "string" ||
    typeof r.domain !== "string" ||
    typeof r.aud !== "string" ||
    !r.aud
  ) {
    return null;
  }
  const policies = Array.isArray(r.policies)
    ? r.policies
        .map((p) => (typeof p === "string" ? p : typeof p?.name === "string" ? p.name : ""))
        .filter(Boolean)
    : [];
  const selfHosted = new Set<string>();
  if (Array.isArray(r.self_hosted_domains)) {
    for (const d of r.self_hosted_domains) {
      if (typeof d === "string" && d.trim()) selfHosted.add(d.trim().toLowerCase());
    }
  }
  if (Array.isArray(r.destinations)) {
    for (const dest of r.destinations) {
      if (typeof dest?.uri === "string" && dest.uri.trim()) {
        selfHosted.add(dest.uri.trim().toLowerCase());
      }
    }
  }
  return {
    id: r.id,
    name: r.name,
    domain: r.domain.toLowerCase(),
    aud: r.aud,
    type: r.type ?? "self_hosted",
    policies,
    selfHostedDomains: [...selfHosted],
  };
}

/** Extracts numeric Cloudflare error codes (including nested `error_chain`) from an envelope. */
export function extractEnvelopeErrorCodes(body: Envelope<unknown> | null | undefined): number[] {
  if (!Array.isArray(body?.errors)) return [];
  const out = new Set<number>();
  const walk = (errs: readonly EnvelopeError[]) => {
    for (const e of errs) {
      if (typeof e?.code === "number" && Number.isInteger(e.code)) out.add(e.code);
      if (Array.isArray(e?.error_chain)) walk(e.error_chain);
    }
  };
  walk(body.errors);
  return [...out];
}

/** Formats Cloudflare error objects from a parsed REST API envelope, scrubbing secrets. */
export function formatEnvelopeErrors(
  body: Envelope<unknown> | null | undefined,
  secrets: readonly string[] = [],
): string {
  return formatCfErrors(body ?? null, secrets);
}

/** True for the error Cloudflare sends when an Access policy ID does not exist. */
function isAccessPolicyNotFound(body: Envelope<unknown>): boolean {
  return (
    extractEnvelopeErrorCodes(body).includes(12135) ||
    /\baccess\.api\.error\.not_found\b/.test(formatCfErrors(body, []))
  );
}

function formatCfErrors(body: Envelope<unknown> | null, secrets: readonly string[]): string {
  // A response that is not from Cloudflare can carry any JSON here.
  const errors = Array.isArray(body?.errors) ? body.errors.filter(Boolean) : [];
  const raw = errors
    .map((e) => `${e.code ?? "?"} ${envelopeErrorText(e)}`.trim())
    .filter(Boolean)
    .join("; ");
  return raw ? redactSecrets(raw, secrets) : "";
}

/** True when a Cloudflare Access API error indicates Zero Trust is not yet initialized. */
export function isZeroTrustNotEnabledError(status: number, message: string): boolean {
  if (status !== 400 && status !== 403 && status !== 404) return false;
  return /zero\s*trust|organization.*not\s*found|access\.api\.error\.(organization|not_enabled)/i.test(
    message,
  );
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
  const errors = formatCfErrors(body, secrets);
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
  const operation = `${method} ${redactPath(path, secrets)}`;
  return new ApiError(
    `${operation}: HTTP ${status}${errors ? ` (${errors})` : ""}${suffix}`,
    status,
    extractEnvelopeErrorCodes(body),
    operation,
  );
}
