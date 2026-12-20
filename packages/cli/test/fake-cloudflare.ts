/**
 * An in-memory Cloudflare account for `hapsu cf` tests: the REST API the CLI reads and deletes
 * through, the R2 S3 and Iceberg REST endpoints teardown empties the bucket with, the deployed
 * Workers' HTTP behaviour (workers.dev), and a fake Wrangler that applies the create and deploy
 * commands to the same state.
 *
 * Foreign resources (another PoC stack, the staging Workers, production-named streams) can be
 * seeded to prove teardown never touches them.
 */

import { readFileSync } from "node:fs";
import type { WranglerResult, WranglerRunner } from "../src/cf/wrangler.ts";

export const CF_ACCOUNT = "0123456789abcdef0123456789abcdef";
export const DEPLOY_TOKEN = "deploy-token-value-0123456789";
export const DATA_TOKEN = "data-token-value-0123456789abc";
export const SQL_TOKEN = "sql-token-value-0123456789abcd";
export const ANALYTICS_TOKEN = "analytics-token-value-0123456789";
export const SUBDOMAIN = "acme";
export const S3 = "https://s3.fake.test";

interface Catalog {
  status: string;
  compaction?: string;
  targetSizeMb?: string;
  snapshot?: string;
  age?: string;
  minSnapshotsToKeep?: number;
  credential?: boolean;
  tables: Set<string>;
}

interface Worker {
  secrets: Record<string, string>;
  config: Record<string, unknown>;
  workersDev: boolean;
  /** Bindings other than vars and secrets (pipelines, rate limiters, DO namespaces), by name. */
  others?: { type: string; name: string }[];
}

export interface WranglerCall {
  readonly args: readonly string[];
  readonly cwd: string | undefined;
  /** Contents of `-c` and `--secrets-file` at call time (they are deleted afterwards). */
  readonly config?: Record<string, unknown>;
  readonly configPath?: string;
  readonly secrets?: Record<string, string>;
  readonly secretsPath?: string;
}

export interface ApiCall {
  readonly method: string;
  readonly path: string;
}

let nextId = 1;
const id = () => (nextId++).toString(16).padStart(32, "0");

/** Real body Cloudflare returned for `GET /r2/buckets` on a fresh account (HTTP 403). */
export const R2_NOT_ENABLED_BODY = {
  success: false,
  result: null,
  errors: [{ code: 10042, message: "Please enable R2 through the Cloudflare Dashboard." }],
};

/** Real body Cloudflare returned for `GET /containers/applications` on a Free account (HTTP 401). */
export const CONTAINERS_FREE_PLAN_BODY = {
  success: false,
  result: null,
  errors: [
    {
      code: 1000,
      message:
        '{"error":"Unauthorized: You do not have access to Cloudflare Containers. Deploying containers requires the Workers Paid plan. Upgrade your plan at https://dash.cloudflare.com/?to=/:account/workers/plans"}',
    },
  ],
};

export class FakeCloudflare {
  readonly tokens = new Set([DEPLOY_TOKEN, DATA_TOKEN, SQL_TOKEN, ANALYTICS_TOKEN]);
  /** Tokens verified via `/user/tokens/verify` instead of `/accounts/{id}/tokens/verify`. */
  readonly userOwnedTokens = new Set<string>();
  /** Accounts returned by GET /accounts. Defaults to the single CF_ACCOUNT. */
  accounts: { id: string; name?: string }[] = [{ id: CF_ACCOUNT, name: "Acme Corp" }];
  /** Whether the fake account has an active Workers Paid subscription. */
  workersPaid = true;
  /** Whether R2 is enabled on the fake account (false simulates HTTP 403 / code 10042). */
  r2Enabled = true;
  /**
   * When true and `workersPaid` is false, `GET /containers/applications` answers like a real Free
   * account: HTTP 401, code 1000, "Deploying containers requires the Workers Paid plan".
   */
  paidGatesContainers = false;
  /** Subdomains rejected with 409 when registering via PUT /workers/subdomain. */
  readonly takenSubdomains = new Set<string>();
  /** Active Cloudflare zones returned by GET /zones. Empty by default so non-domain tests skip prompts. */
  zones: { id: string; name: string; status: string }[] = [];
  /** Attached Workers Custom Domains (GET/PUT/DELETE /workers/domains). */
  readonly domains: {
    id: string;
    zone_id: string;
    zone_name: string;
    hostname: string;
    service: string;
    environment: string;
  }[] = [];
  /** DNS-over-HTTPS queries received, in order. */
  readonly dohQueries: { readonly name: string; readonly type: string }[] = [];
  /**
   * Overrides the DNS-over-HTTPS answer (return undefined for the default: an address for every
   * attached Custom Domain, NXDOMAIN for any other name).
   */
  doh?: ((name: string, type: string) => Response | undefined) | undefined;
  /** Hostnames that simulate an existing conflicting DNS record (HTTP 409 / code 100117). */
  readonly conflictingHostnames = new Set<string>();
  /**
   * Whether Cloudflare Zero Trust is enabled on this fake account.
   * False by default so non-Access interactive tests skip the Access prompt cleanly.
   */
  zeroTrustEnabled = false;
  /**
   * False models a token without any Access permission, as seen live (2026-12-10, issue #188):
   * the application and policy lists answer 200 with an empty list, everything else 403.
   */
  accessPermission = true;
  /** Overrides the answer to reading one Access policy. */
  accessPolicyRead?: (() => Response) | undefined;
  /** Cloudflare Zero Trust Access applications (GET/POST/DELETE /access/apps). */
  readonly accessApps: {
    id: string;
    name: string;
    domain: string;
    aud: string;
    type: string;
    policies: unknown[];
    /** Managed OAuth, which the CLI does not turn on itself: tests set it on the created app. */
    oauth_configuration?: { enabled: boolean };
  }[] = [];
  readonly buckets = new Map<string, Set<string>>();
  /** Optional object text bodies keyed by bucket -> key -> content (for `_hapsu/instance.json`). */
  readonly bucketObjects = new Map<string, Map<string, string>>();
  /** Order in which S3 object keys were deleted (to verify marker-deleted-last). */
  readonly deletedBucketKeys: { readonly bucket: string; readonly key: string }[] = [];
  readonly catalogs = new Map<string, Catalog>();
  /** Overrides the answer to deleting a bucket's catalog record (undefined: the default). */
  catalogDelete?: ((bucket: string) => Response | undefined) | undefined;
  /** Overrides the answer to reading a bucket's catalog (undefined: the default). */
  catalogRead?: ((bucket: string) => Response | undefined) | undefined;
  readonly streams = new Map<string, string>();
  readonly streamSchemas = new Map<string, unknown>();
  readonly sinks = new Map<string, string>();
  readonly pipelines = new Map<string, string>();
  /** Run state per pipeline name for GET `/pipelines/v1/pipelines/:id` (default `running`). */
  readonly pipelineStatus = new Map<string, { status: string; failure_reason?: string }>();
  /** The catalog token each sink holds, by sink name (`--catalog-token`, Update Sink). */
  readonly sinkTokens = new Map<string, string>();
  readonly sinkVersions = new Map<string, number>();
  /** Pipelines whose sink changed since the last Update Pipeline Tables. */
  readonly outdatedPipelines = new Set<string>();
  /** The catalog maintenance credential, by bucket (`--token`, POST credential). */
  readonly catalogTokens = new Map<string, string>();
  /** Overrides the answer to Update Sink (undefined: the default). */
  sinkPatch?: ((sink: string) => Response | undefined) | undefined;
  /**
   * Overrides any account API answer (`path` after /accounts/<id>); undefined: the default.
   * Lets a test fail one write (5xx, empty 200, malformed JSON) and then recover.
   */
  respond?: ((method: string, path: string) => Response | undefined) | undefined;
  /** Pipeline GETs answered `starting` after each Update Pipeline Tables, before it reports running. */
  restartGets = 1;
  private readonly restarting = new Map<string, number>();
  /** Overrides the pipeline GET body (undefined: the computed one). */
  pipelineRead?: ((pipeline: string) => Record<string, unknown> | undefined) | undefined;
  /** Every R2 SQL query received, with the token it carried. */
  readonly sqlQueries: { readonly token: string; readonly query: string }[] = [];
  readonly workers = new Map<string, Worker>();
  readonly workflows = new Map<string, string>();
  /** Workflow instances keyed by workflow name (GET/POST/PATCH `/workflows/:name/instances`). */
  readonly workflowInstances = new Map<
    string,
    {
      id: string;
      status: string;
      created_on: string;
      params?: Record<string, unknown>;
      output?: unknown;
      error?: unknown;
      steps?: unknown[];
      rollbackRequested?: boolean;
    }[]
  >();
  /** Durable Object namespaces, created by a deploy from the config's `exports`. */
  readonly namespaces: { id: string; script: string; class: string; name: string }[] = [];
  readonly containerApps: {
    id: string;
    name: string;
    durable_objects: { namespace_id: string };
  }[] = [];
  readonly images = new Map<string, string[]>();
  readonly multipart = new Map<string, number>();
  subdomain: string | null = SUBDOMAIN;
  /** Path prefixes (after /accounts/<id>) answered 403. */
  readonly deny = new Set<string>();
  /** Custom handler for POST /client/v4/graphql (for testing Pipelines drop metrics). */
  graphql?:
    | ((body: { query: string; variables: Record<string, unknown> }, token: string) => Response)
    | undefined;
  readonly graphqlCalls: { token: string; variables: Record<string, unknown> }[] = [];
  readonly calls: WranglerCall[] = [];
  /** Every settings PATCH body received, in order. */
  readonly settingsPatches: { readonly worker: string; readonly payload: unknown }[] = [];
  readonly api: ApiCall[] = [];
  /** Returns a failure for a matching Wrangler call (once each time it matches). */
  failWrangler?: ((args: readonly string[]) => string | undefined) | undefined;
  /** Every text any request or Wrangler call carried, to look for leaked secrets. */
  readonly ingestEvents: unknown[] = [];
  readonly workerRequests: Request[] = [];

  /**
   * The ingest Worker's write-key map text, from the plain-text variable or (instances made
   * before 0.1.0-rc.6) the legacy secret, as the Worker reads `env.INGEST_WRITE_KEYS`.
   */
  writeKeysText(worker: string): string | undefined {
    const w = this.workers.get(worker);
    if (!w) return undefined;
    const vars = (w.config.vars ?? {}) as Record<string, unknown>;
    const v = vars.INGEST_WRITE_KEYS;
    return typeof v === "string" ? v : w.secrets.INGEST_WRITE_KEYS;
  }

  /** The ingest Worker's write-key map, parsed ({} when absent). */
  writeKeys(worker: string): Record<string, string> {
    return JSON.parse(this.writeKeysText(worker) ?? "{}") as Record<string, string>;
  }

  seedForeign(): void {
    this.buckets.set("hapsu-p2-abc123", new Set(["data/1.parquet"]));
    this.catalogs.set("hapsu-p2-abc123", { status: "active", tables: new Set(["events"]) });
    this.streams.set("hapsu_p2_abc123_events_stream", id());
    this.streams.set("events_stream", id());
    this.pipelines.set("hapsu_p2_abc123_events_pipeline", id());
    for (const w of ["hapsu-ingest-staging", "hapsu-mcp-staging", "hapsu-jobs-staging"]) {
      this.workers.set(w, {
        secrets: { X: "y" },
        config: {},
        workersDev: !w.includes("jobs"),
      });
    }
    const ns = {
      id: id(),
      script: "hapsu-jobs-staging",
      class: "JobsContainer",
      name: "hapsu-jobs-staging_JobsContainer",
    };
    this.namespaces.push(ns, {
      id: id(),
      script: "hapsu-ingest-staging",
      class: "WriteKeyQuota",
      name: "hapsu-ingest-staging_WriteKeyQuota",
    });
    this.containerApps.push({
      id: id(),
      name: "hapsu-jobs-staging-jobscontainer",
      durable_objects: { namespace_id: ns.id },
    });
    this.workflows.set("hapsu-jobs-ttl-staging", "hapsu-jobs-staging");
    this.images.set("hapsu-jobs-staging-jobscontainer", ["old"]);
  }

  /** Names of every resource, for before/after comparisons. */
  inventory(): string[] {
    return [
      ...[...this.buckets.keys()].map((b) => `bucket ${b}`),
      ...[...this.streams.keys()].map((s) => `stream ${s}`),
      ...[...this.sinks.keys()].map((s) => `sink ${s}`),
      ...[...this.pipelines.keys()].map((s) => `pipeline ${s}`),
      ...[...this.workers.keys()].map((s) => `worker ${s}`),
      ...this.accessApps.map((a) => `access ${a.domain}`),
      ...this.domains.map((d) => `domain ${d.hostname}`),
      ...[...this.workflows.keys()].map((s) => `workflow ${s}`),
      ...this.containerApps.map((a) => `container ${a.name}`),
      ...this.namespaces.map((n) => `do-namespace ${n.name}`),
      ...[...this.images.keys()].map((s) => `image ${s}`),
    ].sort();
  }

  // --- Wrangler -------------------------------------------------------------------------------

  wrangler(): WranglerRunner {
    return {
      display: "/repo/node_modules/.bin/wrangler",
      run: async (args, options = {}) => this.runWrangler(args, options.cwd),
    };
  }

  private runWrangler(args: readonly string[], cwd: string | undefined): WranglerResult {
    const flag = (name: string) => {
      const i = args.indexOf(name);
      return i >= 0 ? args[i + 1] : undefined;
    };
    const call: WranglerCall = { args, cwd };
    const configPath = flag("-c");
    const secretsPath = flag("--secrets-file");
    const record: WranglerCall = {
      ...call,
      ...(configPath ? { configPath, config: JSON.parse(readFileSync(configPath, "utf8")) } : {}),
      ...(secretsPath
        ? { secretsPath, secrets: JSON.parse(readFileSync(secretsPath, "utf8")) }
        : {}),
    };
    this.calls.push(record);
    const failure = this.failWrangler?.(args);
    if (failure !== undefined) return { code: 1, output: failure };
    const ok = (output = "ok"): WranglerResult => ({ code: 0, output });
    const [a, b, c, d, e] = args;
    if (a === "--version") return ok("wrangler 4.124.0");
    if (a === "r2" && b === "bucket" && c === "create" && d) {
      this.buckets.set(d, new Set());
      this.bucketObjects.set(d, new Map());
      return ok();
    }
    if (a === "basin" && b === "catalog") {
      const bucket = c === "enable" ? d : e;
      if (!bucket || !this.buckets.has(bucket)) return { code: 1, output: "bucket not found" };
      if (c === "enable") {
        this.catalogs.set(bucket, { status: "active", tables: new Set() });
        return ok();
      }
      const cat = this.catalogs.get(bucket);
      if (!cat) return { code: 1, output: "catalog not enabled" };
      const maintenanceToken = flag("--token");
      if (maintenanceToken) {
        cat.credential = true;
        this.catalogTokens.set(bucket, maintenanceToken);
      }
      if (c === "compaction") {
        cat.compaction = "enabled";
        const targetSize = flag("--target-size");
        if (targetSize) cat.targetSizeMb = targetSize;
      }
      if (c === "snapshot-expiration") {
        cat.snapshot = "enabled";
        cat.age = `${flag("--older-than-days")}d`;
        const retainLast = flag("--retain-last");
        if (retainLast) cat.minSnapshotsToKeep = Number(retainLast);
      }
      return ok();
    }
    if (a === "basin" && b === "pipelines") {
      if (c === "streams" && d === "create" && e) {
        this.streams.set(e, id());
        this.streamSchemas.set(
          e,
          JSON.parse(readFileSync(flag("--schema-file") as string, "utf8")),
        );
      } else if (c === "sinks" && d === "create" && e) {
        const bucket = flag("--bucket") as string;
        this.sinks.set(e, id());
        this.sinkTokens.set(e, flag("--catalog-token") as string);
        this.sinkVersions.set(e, 1);
        this.catalogs.get(bucket)?.tables.add(flag("--table") as string);
      } else if (c === "create" && d) this.pipelines.set(d, id());
      else return { code: 1, output: `unknown ${args.join(" ")}` };
      return ok();
    }
    if (a === "deploy" && record.config) {
      const name = record.config.name as string;
      const prev = this.workers.get(name);
      const routes = Array.isArray(record.config.routes) ? record.config.routes : [];
      const workersDev =
        record.config.workers_dev !== undefined
          ? Boolean(record.config.workers_dev)
          : routes.length === 0;
      this.workers.set(name, {
        secrets: { ...(prev?.secrets ?? {}), ...(record.secrets ?? {}) },
        config: args.includes("--keep-vars")
          ? {
              ...record.config,
              vars: { ...(prev?.config.vars as object), ...(record.config.vars as object) },
            }
          : record.config,
        workersDev,
      });
      for (const w of (record.config.workflows ?? []) as { name: string }[])
        this.workflows.set(w.name, name);
      const exportsMap = (record.config.exports ?? {}) as Record<string, { type?: string }>;
      for (const [cls, e] of Object.entries(exportsMap)) {
        if (e.type !== "durable-object") continue;
        if (!this.namespaces.some((n) => n.script === name && n.class === cls))
          this.namespaces.push({ id: id(), script: name, class: cls, name: `${name}_${cls}` });
      }
      if (Array.isArray(record.config.containers) && record.config.containers.length > 0) {
        const cls = (record.config.containers[0] as { class_name: string }).class_name;
        const ns = this.namespaces.find((n) => n.script === name && n.class === cls);
        if (!ns) return { code: 1, output: `fake wrangler: no Durable Object export ${cls}` };
        const appName = `${name}-jobscontainer`;
        if (!this.containerApps.some((x) => x.name === appName)) {
          this.containerApps.push({
            id: id(),
            name: appName,
            durable_objects: { namespace_id: ns.id },
          });
        }
        this.images.set(appName, ["deadbeef"]);
      }
      // Real Wrangler prints every var the config names, value included, in its bindings table.
      const varLines = Object.entries((record.config.vars ?? {}) as Record<string, unknown>).map(
        ([k, v]) => `env.${k} (${JSON.stringify(v)})      Environment Variable`,
      );
      return ok([...varLines, `Deployed ${name}`].join("\n"));
    }
    if (a === "containers" && b === "images" && c === "list") {
      const filter = flag("--filter") ?? "";
      const list = [...this.images.entries()]
        .filter(([n]) => n.includes(filter))
        .map(([n, tags]) => ({ name: n, tags }));
      return ok(`⛅️ wrangler\n${JSON.stringify(list)}`);
    }
    if (a === "containers" && b === "images" && c === "delete" && d) {
      const [n, t] = d.split(":") as [string, string];
      const tags = (this.images.get(n) ?? []).filter((x) => x !== t);
      if (tags.length) this.images.set(n, tags);
      else this.images.delete(n);
      return ok();
    }
    return { code: 1, output: `fake wrangler: unsupported ${args.join(" ")}` };
  }

  // --- HTTP -----------------------------------------------------------------------------------

  readonly fetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const auth = request.headers.get("authorization") ?? "";
    if (url.hostname === "api.cloudflare.com") return this.cfApi(request, url, auth);
    if (url.hostname === "cloudflare-dns.com") return this.dnsQuery(request, url);
    if (url.hostname === "api.sql.cloudflarestorage.com") return this.sqlQuery(request, auth);
    if (this.subdomain && url.hostname.endsWith(`.${this.subdomain}.workers.dev`))
      return this.workerHttp(request, url, auth);
    const customDomain = this.domains.find((d) => d.hostname === url.hostname.toLowerCase());
    if (customDomain) return this.workerHttp(request, url, auth, customDomain.service);
    if (url.origin === S3) return this.s3(request, url);
    if (url.hostname === "catalog.fake.test") return this.iceberg(request, url);
    throw new Error(`fake: unexpected ${url.origin}`);
  };

  /** R2 SQL (`POST <account>/basin-sql/query/<bucket>`): an empty result for a live token. */
  private async sqlQuery(request: Request, auth: string): Promise<Response> {
    const token = auth.replace(/^Bearer /, "");
    this.sqlQueries.push({ token, query: ((await request.json()) as { query: string }).query });
    if (!this.tokens.has(token)) return this.json(null, 401);
    return this.json({ schema: [{ name: "event_id" }], rows: [] });
  }

  private accessError(status: number, code: number, message: string): Response {
    return Response.json({ success: false, result: null, errors: [{ code, message }] }, { status });
  }

  private dnsQuery(request: Request, url: URL): Response {
    const name = (url.searchParams.get("name") ?? "").toLowerCase();
    const type = url.searchParams.get("type") ?? "A";
    this.dohQueries.push({ name, type });
    if (request.headers.get("accept") !== "application/dns-json")
      return new Response("bad request", { status: 400 });
    const override = this.doh?.(name, type);
    if (override) return override;
    return this.domains.some((d) => d.hostname === name)
      ? Response.json({
          Status: 0,
          Answer: [
            type === "AAAA"
              ? { name, type: 28, TTL: 300, data: "2606:4700::1" }
              : { name, type: 1, TTL: 300, data: "104.16.0.1" },
          ],
        })
      : Response.json({ Status: 3 });
  }

  private json(result: unknown, status = 200, extra: Record<string, unknown> = {}): Response {
    return Response.json(
      {
        success: status < 300,
        result,
        errors: status < 300 ? [] : [{ code: status, message: "fake error" }],
        ...extra,
      },
      { status },
    );
  }

  private async cfApi(request: Request, url: URL, auth: string): Promise<Response> {
    const token = auth.replace(/^Bearer /, "");
    const path = url.pathname.replace("/client/v4", "");
    this.api.push({ method: request.method, path: `${path}${url.search}` });
    if (path === "/accounts")
      return this.tokens.has(token) ? this.json(this.accounts) : this.json(null, 401);
    if (path.endsWith("/tokens/verify")) {
      if (!this.tokens.has(token)) return this.json(null, 401);
      const isUserEndpoint = path === "/user/tokens/verify";
      if (!isUserEndpoint && !path.startsWith(`/accounts/${CF_ACCOUNT}/`)) {
        return this.json(null, 401);
      }
      if (this.userOwnedTokens.has(token) && !isUserEndpoint) return this.json(null, 401);
      if (!this.userOwnedTokens.has(token) && isUserEndpoint) return this.json(null, 401);
      return this.json({ id: `id-${token.slice(0, 6)}`, status: "active" });
    }
    if (!this.tokens.has(token)) return this.json(null, 401);
    if (path === "/zones" && request.method === "GET") {
      if (this.deny.has("/zones")) return this.json(null, 403);
      const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
      const perPage = Math.max(1, Number(url.searchParams.get("per_page") ?? "50"));
      const totalPages = Math.max(1, Math.ceil(this.zones.length / perPage));
      const slice = this.zones.slice((page - 1) * perPage, page * perPage);
      return this.json(slice, 200, { result_info: { page, total_pages: totalPages } });
    }
    if (path === "/graphql" && request.method === "POST") {
      const body = (await request.json()) as {
        query: string;
        variables: Record<string, unknown>;
      };
      this.graphqlCalls.push({ token, variables: body.variables });
      if (this.graphql) return this.graphql(body, token);
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                pipelinesOperatorAdaptiveGroups: [],
                pipelinesUserErrorsAdaptiveGroups: [],
              },
            ],
          },
        },
        errors: null,
      });
    }
    const prefix = `/accounts/${CF_ACCOUNT}`;
    if (!path.startsWith(prefix)) return this.json(null, 404);
    const p = path.slice(prefix.length);
    for (const denied of this.deny) if (p.startsWith(denied)) return this.json(null, 403);
    const m = request.method;
    const responded = this.respond?.(m, p);
    if (responded) return responded;
    const seg = p.split("/").filter(Boolean);

    if (p === "/subscriptions" && m === "GET") {
      return this.json(
        this.workersPaid
          ? [
              {
                id: "sub-workers-paid",
                state: "Paid",
                rate_plan: { id: "workers_paid", public_name: "Workers Paid" },
                component_values: [],
              },
            ]
          : [],
      );
    }
    if (p === "/r2/buckets" && m === "GET") {
      if (!this.r2Enabled) {
        return Response.json(R2_NOT_ENABLED_BODY, { status: 403 });
      }
      return this.json({ buckets: [...this.buckets.keys()].map((name) => ({ name })) });
    }
    if (seg[0] === "r2" && seg[1] === "buckets" && seg[2] && m === "DELETE") {
      const objs = this.buckets.get(seg[2]);
      if (!objs) return this.json(null, 404);
      if (objs.size > 0 || (this.multipart.get(seg[2]) ?? 0) > 0) return this.json(null, 409);
      this.buckets.delete(seg[2]);
      this.bucketObjects.delete(seg[2]);
      return this.json(null);
    }
    if (p === "/r2-catalog" && m === "GET") return this.json({ warehouses: [] });
    if (seg[0] === "basin-catalog" && seg[1] && seg[2] === "delete" && m === "POST") {
      const override = this.catalogDelete?.(seg[1]);
      if (override) return override;
      const cat = this.catalogs.get(seg[1]);
      if (!cat) return this.json(null, 404);
      // Without force, Cloudflare refuses a catalog that still registers tables (seen live).
      if (cat.tables.size > 0 && url.searchParams.get("force") !== "true")
        return this.accessError(409, 10409, "WarehouseNotEmpty");
      this.catalogs.delete(seg[1]);
      return new Response(null, { status: 204 });
    }
    if (seg[0] === "basin-catalog" && seg[1] && seg[2] === "credential" && m === "GET") {
      const t = this.catalogTokens.get(seg[1]);
      return this.json({ status: t && this.tokens.has(t) ? "valid" : "invalid" });
    }
    // Current Basin Catalog routes, with the documented wire shapes (issue #340 review).
    if (
      seg[0] === "basin-catalog" &&
      seg[1] &&
      seg[2] === "credential" &&
      !seg[3] &&
      m === "POST"
    ) {
      const cat = this.catalogs.get(seg[1]);
      const body = (await request.json()) as { token?: unknown };
      if (!cat) return this.json(null, 404);
      if (typeof body.token !== "string") return this.json(null, 400);
      cat.credential = true;
      this.catalogTokens.set(seg[1], body.token);
      return this.json(null);
    }
    if (seg[0] === "basin-catalog" && seg[1] && seg[2] === "maintenance-configs") {
      const cat = this.catalogs.get(seg[1]);
      if (!cat) return this.json(null, 404);
      const config = () => ({
        compaction: {
          state: cat.compaction ?? "disabled",
          target_size_mb: cat.targetSizeMb ?? "128",
        },
        snapshot_expiration: {
          state: cat.snapshot ?? "disabled",
          max_snapshot_age: cat.age ?? "7d",
          min_snapshots_to_keep: cat.minSnapshotsToKeep ?? 100,
        },
      });
      if (m === "GET")
        return this.json({
          credential_status: cat.credential ? "present" : "absent",
          maintenance_config: config(),
        });
      if (m !== "POST") return this.json(null, 405);
      const body = (await request.json()) as Record<string, Record<string, unknown> | undefined>;
      const c = body.compaction;
      const x = body.snapshot_expiration;
      const states = ["enabled", "disabled"];
      if (
        Object.keys(body).some((k) => k !== "compaction" && k !== "snapshot_expiration") ||
        (c &&
          (!states.includes(c.state as string) ||
            !["64", "128", "256", "512"].includes(c.target_size_mb as string))) ||
        (x &&
          (!states.includes(x.state as string) ||
            typeof x.max_snapshot_age !== "string" ||
            typeof x.min_snapshots_to_keep !== "number"))
      )
        return this.accessError(400, 10001, "invalid maintenance config");
      if (c) {
        cat.compaction = c.state as string;
        cat.targetSizeMb = c.target_size_mb as string;
      }
      if (x) {
        cat.snapshot = x.state as string;
        cat.age = x.max_snapshot_age as string;
        cat.minSnapshotsToKeep = x.min_snapshots_to_keep as number;
      }
      return this.json(config());
    }
    if (seg[0] === "r2-catalog" && seg[1]) {
      const cat = this.catalogs.get(seg[1]);
      if (seg[2] === "disable" && m === "POST") {
        if (cat) cat.status = "inactive";
        return this.json(null);
      }
      const readOverride = m === "GET" ? this.catalogRead?.(seg[1]) : undefined;
      if (readOverride) return readOverride;
      if (!cat) return this.json(null, 404);
      return this.json({
        status: cat.status,
        name: `${CF_ACCOUNT}_${seg[1]}`,
        catalog_uri: `https://catalog.fake.test/${CF_ACCOUNT}/${seg[1]}`,
        credential_status: cat.credential ? "present" : "absent",
        maintenance_config: {
          compaction: {
            state: cat.compaction ?? "disabled",
            ...(cat.targetSizeMb !== undefined ? { target_size_mb: cat.targetSizeMb } : {}),
          },
          snapshot_expiration: {
            state: cat.snapshot ?? "disabled",
            max_snapshot_age: cat.age,
            ...(cat.minSnapshotsToKeep !== undefined
              ? { min_snapshots_to_keep: cat.minSnapshotsToKeep }
              : {}),
          },
        },
      });
    }
    if (seg[0] === "pipelines" && seg[1] === "v1") {
      const kind = seg[2] as "streams" | "sinks" | "pipelines";
      const map = this[kind];
      if (m === "GET" && !seg[3]) {
        const items = [...map.entries()].map(([name, rid]) => ({ id: rid, name }));
        return this.json(items, 200, { result_info: { page: 1, total_pages: 1 } });
      }
      if (m === "GET" && kind === "streams" && seg[3]) {
        const entry = [...map.entries()].find(([, rid]) => rid === seg[3]);
        return entry
          ? this.json({ id: entry[1], name: entry[0], schema: this.streamSchemas.get(entry[0]) })
          : this.json(null, 404);
      }
      const named = [...map.entries()].find(([, rid]) => rid === seg[3])?.[0];
      if (kind === "sinks" && m === "PATCH" && named) {
        const override = this.sinkPatch?.(named);
        if (override) return override;
        const t = ((await request.json()) as { config?: { token?: string } }).config?.token;
        // As seen live (issue #340): a token the catalog refuses is rejected, the sink unchanged.
        if (!t || !this.tokens.has(t))
          return this.accessError(
            422,
            1012,
            "could not authenticate against the catalog with the provided token",
          );
        this.sinkTokens.set(named, t);
        this.sinkVersions.set(named, (this.sinkVersions.get(named) ?? 1) + 1);
        this.outdatedPipelines.add(named.replace(/_sink$/, "_pipeline"));
        return this.json({ id: seg[3], name: named, version: this.sinkVersions.get(named) });
      }
      if (kind === "pipelines" && named && m === "POST" && seg[4] === "update_tables") {
        this.outdatedPipelines.delete(named);
        this.restarting.set(named, this.restartGets);
        return this.json({ id: seg[3], name: named });
      }
      if (kind === "pipelines" && named && m === "GET" && !seg[4]) {
        const read = this.pipelineRead?.(named);
        if (read) return this.json(read);
        const t = this.sinkTokens.get(named.replace(/_pipeline$/, "_sink"));
        const ok = t === undefined || this.tokens.has(t);
        const set = this.pipelineStatus.get(named);
        const left = this.restarting.get(named) ?? 0;
        if (left > 0) {
          // Not healthy at once: the pipeline restarts after the roll (seen live, ~1 minute).
          this.restarting.set(named, left - 1);
          return this.json({ id: seg[3], name: named, status: "starting", outdated: false });
        }
        return this.json({
          id: seg[3],
          name: named,
          outdated: this.outdatedPipelines.has(named),
          ...(set ??
            (ok
              ? { status: "running" }
              : {
                  status: "failed",
                  failure_reason: "Basin Catalog: failed to authenticate catalog (Forbidden).",
                })),
        });
      }
      if (m === "DELETE" && seg[3]) {
        const entry = [...map.entries()].find(([, rid]) => rid === seg[3]);
        if (!entry) return this.json(null, 404);
        map.delete(entry[0]);
        return this.json(null);
      }
    }
    if (p === "/workers/scripts" && m === "GET")
      return this.json([...this.workers.keys()].map((n) => ({ id: n })));
    if (seg[0] === "workers" && seg[1] === "scripts" && seg[2]) {
      const w = this.workers.get(seg[2]);
      if (seg[3] === "deployments" && m === "GET")
        return w
          ? this.json({ deployments: [{ versions: [{ version_id: "v1", percentage: 100 }] }] })
          : this.json(null, 404);
      if (seg[3] === "subdomain" && m === "GET")
        return w
          ? this.json({ enabled: w.workersDev, previews_enabled: w.config.preview_urls === true })
          : this.json(null, 404);
      if (seg[3] === "subdomain" && m === "POST") {
        if (!w) return this.json(null, 404);
        const body = (await request.json().catch(() => ({}))) as {
          enabled?: boolean;
          previews_enabled?: boolean;
        };
        if (typeof body.enabled === "boolean") w.workersDev = body.enabled;
        if (typeof body.previews_enabled === "boolean")
          w.config.preview_urls = body.previews_enabled;
        return this.json({
          enabled: w.workersDev,
          previews_enabled: w.config.preview_urls === true,
        });
      }
      if (seg[3] === "secrets") {
        if (!w) return this.json(null, 404);
        if (m === "DELETE" && seg[4]) {
          const name = decodeURIComponent(seg[4]);
          if (!(name in w.secrets)) return this.json(null, 404);
          delete w.secrets[name];
          return this.json(null);
        }
        if (m === "PUT") {
          const payload = (await request.json()) as {
            name?: string;
            text?: string;
            type?: string;
          };
          if (typeof payload.name !== "string" || typeof payload.text !== "string") {
            return this.json(null, 400);
          }
          w.secrets[payload.name] = payload.text;
          return this.json({ name: payload.name, type: payload.type ?? "secret_text" });
        }
        return this.json(Object.keys(w.secrets).map((name) => ({ name, type: "secret_text" })));
      }
      if (seg[3] === "settings" && m === "GET") {
        if (!w) return this.json(null, 404);
        const vars = (w.config.vars ?? {}) as Record<string, string>;
        const bindings = [
          ...Object.entries(vars).map(([name, text]) => ({ type: "plain_text", name, text })),
          ...Object.keys(w.secrets).map((name) => ({ type: "secret_text", name })),
          ...(w.others ?? []),
        ];
        const limits = w.config.limits as { cpu_ms?: number; subrequests?: number } | undefined;
        return this.json({ bindings, ...(limits ? { limits } : {}) });
      }
      if (seg[3] === "settings" && m === "PATCH") {
        if (!w) return this.json(null, 404);
        const ct = request.headers.get("content-type") ?? "";
        if (!ct.includes("multipart/form-data")) {
          return Response.json(
            {
              success: false,
              result: null,
              errors: [{ code: 10201, message: "Missing settings part in multipart upload." }],
            },
            { status: 400 },
          );
        }
        const form = await request.formData();
        const part = form.get("settings");
        const raw =
          typeof part === "string"
            ? part
            : part && typeof part.text === "function"
              ? await part.text()
              : null;
        if (raw === null) {
          return Response.json(
            {
              success: false,
              result: null,
              errors: [{ code: 10201, message: "Missing settings part in multipart upload." }],
            },
            { status: 400 },
          );
        }
        // Models the real live-verified Cloudflare PATCH /settings contract: `bindings` replaces
        // all bindings unless existing secrets/vars are explicitly carried via `{type:"inherit",name}`.
        const parsed = JSON.parse(raw) as {
          bindings?: { type: string; name: string; text?: string }[];
          exports?: Record<string, { type?: string; storage?: string }>;
        };
        this.settingsPatches.push({ worker: seg[2] as string, payload: parsed });
        // Live 2026-12-16 (issue #320): a Worker that implements Durable Objects must declare
        // every provisioned class in `exports`, or the PATCH is refused and nothing changes.
        const provisioned = this.namespaces.filter((n) => n.script === seg[2]).map((n) => n.class);
        const missing = provisioned.filter(
          (cls) =>
            parsed.exports?.[cls]?.type !== "durable-object" || !parsed.exports[cls]?.storage,
        );
        if (missing.length > 0) {
          return Response.json(
            {
              success: false,
              result: null,
              errors: [
                {
                  code: 100402,
                  message: `Durable Object exports reconciliation failed: ${missing.map((c) => `[provisioned_class_missing_from_config] class '${c}'`).join("; ")}`,
                },
              ],
            },
            { status: 400 },
          );
        }
        if (Array.isArray(parsed.bindings)) {
          const prevVars = (w.config.vars ?? {}) as Record<string, string>;
          const prevSecrets = w.secrets;
          const nextVars: Record<string, string> = {};
          const nextSecrets: Record<string, string> = {};
          for (const b of parsed.bindings) {
            if (b.type === "plain_text" && typeof b.text === "string") {
              nextVars[b.name] = b.text;
            } else if (b.type === "secret_text" && typeof b.text === "string") {
              nextSecrets[b.name] = b.text;
            } else if (b.type === "inherit") {
              if (b.name in prevVars) nextVars[b.name] = prevVars[b.name] as string;
              if (b.name in prevSecrets) nextSecrets[b.name] = prevSecrets[b.name] as string;
            }
          }
          // A binding the PATCH does not name (or inherit) is removed, as on Cloudflare.
          const named = new Set(parsed.bindings.map((b) => b.name));
          if (w.others) w.others = w.others.filter((b) => named.has(b.name));
          w.config.vars = nextVars;
          w.secrets = nextSecrets;
        }
        return this.json({ bindings: parsed.bindings ?? [] });
      }
      if (m === "DELETE") {
        if (!w) return this.json(null, 404);
        this.workers.delete(seg[2]);
        for (let i = this.namespaces.length - 1; i >= 0; i--)
          if (this.namespaces[i]?.script === seg[2]) this.namespaces.splice(i, 1);
        return this.json(null);
      }
    }
    if (p === "/workers/subdomain" && m === "GET")
      return this.subdomain ? this.json({ subdomain: this.subdomain }) : this.json(null, 404);
    if (p === "/workers/subdomain" && m === "PUT") {
      const body = (await request.json().catch(() => ({}))) as { subdomain?: string };
      const sub = (body.subdomain ?? "").trim().toLowerCase();
      if (!sub || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(sub)) {
        return Response.json(
          {
            success: false,
            result: null,
            errors: [{ code: 10018, message: "Invalid subdomain format" }],
          },
          { status: 400 },
        );
      }
      if (this.takenSubdomains.has(sub)) {
        return Response.json(
          {
            success: false,
            result: null,
            errors: [{ code: 10036, message: "Subdomain is already taken" }],
          },
          { status: 409 },
        );
      }
      this.subdomain = sub;
      return this.json({ subdomain: sub });
    }
    if (p === "/workers/domains" && m === "GET") {
      const svc = url.searchParams.get("service");
      const items = svc ? this.domains.filter((d) => d.service === svc) : this.domains;
      return this.json(items, 200, { result_info: { page: 1, total_pages: 1 } });
    }
    if (p === "/workers/domains" && m === "PUT") {
      const body = (await request.json()) as {
        zone_id?: string;
        hostname?: string;
        service?: string;
        environment?: string;
      };
      const host = (body.hostname ?? "").toLowerCase();
      if (this.conflictingHostnames.has(host)) {
        return Response.json(
          {
            success: false,
            result: null,
            errors: [
              // Verbatim live payload (2026-12-10, issue #80 LC3).
              {
                code: 100117,
                message: `Hostname '${host}' already has externally managed DNS records (A, CNAME, etc). Delete them first or try a different hostname.`,
              },
            ],
          },
          { status: 409 },
        );
      }
      const zone =
        this.zones.find((z) => z.id === body.zone_id) ??
        this.zones.find((z) => host === z.name || host.endsWith(`.${z.name}`));
      const existingIdx = this.domains.findIndex((d) => d.hostname === host);
      const record = {
        id: existingIdx >= 0 ? (this.domains[existingIdx]?.id as string) : id(),
        zone_id: body.zone_id ?? zone?.id ?? "",
        zone_name: zone?.name ?? "",
        hostname: host,
        service: body.service ?? "",
        environment: body.environment ?? "production",
      };
      if (existingIdx >= 0) this.domains[existingIdx] = record;
      else this.domains.push(record);
      return this.json(record);
    }
    if (seg[0] === "workers" && seg[1] === "domains" && seg[2] && m === "DELETE") {
      const i = this.domains.findIndex((d) => d.id === seg[2]);
      if (i < 0) return this.json(null, 404);
      this.domains.splice(i, 1);
      return this.json(null);
    }
    if (p === "/workers/durable_objects/namespaces")
      return this.json(this.namespaces, 200, { result_info: { page: 1, total_pages: 1 } });
    if (p === "/workflows" && m === "GET") {
      return this.json(
        [...this.workflows.entries()].map(([name, script_name]) => ({ name, script_name })),
        200,
        { result_info: { page: 1, total_pages: 1 } },
      );
    }
    if (seg[0] === "workflows" && seg[1] && seg[2] === "instances") {
      const wfName = decodeURIComponent(seg[1]);
      if (!this.workflows.has(wfName)) return this.json(null, 404);
      const list = this.workflowInstances.get(wfName) ?? [];
      if (m === "GET" && !seg[3]) {
        const statusFilter = url.searchParams.get("status");
        const filtered = statusFilter ? list.filter((i) => i.status === statusFilter) : list;
        return this.json(
          filtered.map((i) => ({ id: i.id, status: i.status, created_on: i.created_on })),
          200,
          { result_info: { page: 1, total_pages: 1 } },
        );
      }
      if (m === "POST" && !seg[3]) {
        const body = (await request.json()) as {
          instance_id?: string;
          params?: Record<string, unknown>;
        };
        const instId = body.instance_id || id();
        const entry = {
          id: instId,
          status: "queued",
          created_on: new Date().toISOString(),
          ...(body.params ? { params: body.params } : {}),
          steps: [],
        };
        this.workflowInstances.set(wfName, [...list, entry]);
        return this.json({ id: instId });
      }
      if (seg[3] && !seg[4] && m === "GET") {
        const instId = decodeURIComponent(seg[3]);
        const found = list.find((i) => i.id === instId);
        return found ? this.json(found) : this.json(null, 404);
      }
      if (seg[3] && seg[4] === "status" && m === "PATCH") {
        const instId = decodeURIComponent(seg[3]);
        const found = list.find((i) => i.id === instId);
        if (!found) return this.json(null, 404);
        const body = (await request.json()) as { status?: string; rollback?: boolean };
        if (body.status === "terminate") {
          found.status = "terminated";
          found.rollbackRequested = body.rollback === true;
        }
        return this.json({ id: found.id, status: found.status });
      }
    }
    if (seg[0] === "workflows" && seg[1] && !seg[2] && m === "GET") {
      const wfName = decodeURIComponent(seg[1]);
      return this.workflows.has(wfName) ? this.json({ name: wfName }) : this.json(null, 404);
    }
    if (seg[0] === "workflows" && seg[1] && !seg[2] && m === "DELETE") {
      if (!this.workflows.delete(seg[1])) return this.json(null, 404);
      this.workflowInstances.delete(seg[1]);
      return this.json(null);
    }
    if (p === "/containers/applications" && m === "GET") {
      if (this.paidGatesContainers && !this.workersPaid) {
        return Response.json(CONTAINERS_FREE_PLAN_BODY, { status: 401 });
      }
      return this.json(this.containerApps);
    }
    if (seg[0] === "containers" && seg[1] === "applications" && seg[2] && m === "DELETE") {
      const i = this.containerApps.findIndex((x) => x.id === seg[2]);
      if (i < 0) return this.json(null, 404);
      this.containerApps.splice(i, 1);
      return this.json(null);
    }
    // Needs "Access: Organizations, Identity Providers, and Groups", which Hapsu never asks for.
    if (p === "/access/organizations") return this.accessError(403, 10000, "Authentication error");
    if (seg[0] === "access" && (seg[1] === "apps" || seg[1] === "policies")) {
      if (!this.zeroTrustEnabled) {
        return Response.json(
          {
            success: false,
            result: null,
            errors: [
              {
                code: 11021,
                message: "access.api.error.organization_not_found: Zero Trust is not enabled",
              },
            ],
          },
          { status: 400 },
        );
      }
      if (seg[1] === "policies" && seg[2] && this.accessPolicyRead) return this.accessPolicyRead();
      if (!this.accessPermission) {
        if (m === "GET" && !seg[2])
          return this.json([], 200, { result_info: { page: 1, total_pages: 1 } });
        if (m === "GET" && seg[1] === "apps") return this.accessError(404, 12045, "not found");
        // This payload carries its text in `error`, not `message`.
        return Response.json(
          { success: false, errors: [{ code: 1010, error: "auth.forbidden" }] },
          { status: 403 },
        );
      }
      if (seg[1] === "policies") {
        return seg[2]
          ? this.accessError(404, 12135, "access.api.error.not_found")
          : this.json([], 200, { result_info: { page: 1, total_pages: 1 } });
      }
      if (m === "GET" && !seg[2]) {
        return this.json(this.accessApps, 200, { result_info: { page: 1, total_pages: 1 } });
      }
      if (m === "POST" && !seg[2]) {
        const body = (await request.json()) as {
          name?: string;
          domain?: string;
          type?: string;
          policies?: unknown[];
        };
        const app = {
          id: `app-${id()}`,
          name: body.name ?? "",
          domain: (body.domain ?? "").toLowerCase(),
          aud: `aud_${id()}${id()}`,
          type: body.type ?? "self_hosted",
          policies: Array.isArray(body.policies) ? body.policies : [],
        };
        this.accessApps.push(app);
        return this.json(app);
      }
      if (m === "DELETE" && seg[2]) {
        const i = this.accessApps.findIndex((a) => a.id === seg[2]);
        if (i < 0) return this.json(null, 404);
        this.accessApps.splice(i, 1);
        return this.json(null);
      }
    }
    return this.json(null, 404);
  }

  private async workerHttp(
    request: Request,
    url: URL,
    auth: string,
    customService?: string,
  ): Promise<Response> {
    this.workerRequests.push(request);
    const name = customService ?? (url.hostname.split(".")[0] as string);
    const w = this.workers.get(name);
    if (!w || (!customService && !w.workersDev)) return new Response("not found", { status: 404 });
    // Simulate Cloudflare Access edge challenge on protected Custom Domains.
    if (customService) {
      const accessApp = this.accessApps.find((a) => a.domain === url.hostname.toLowerCase());
      if (accessApp && !request.headers.get("cf-access-client-id")) {
        // With only Service Auth policies there is no login to redirect to: the live edge answers
        // 403 with no Location header (2026-12-10, issue #80 LC4).
        const policies = accessApp.policies as { decision?: string }[];
        if (policies.length > 0 && policies.every((x) => x.decision === "non_identity")) {
          return new Response("<title>Error ・ Cloudflare Access</title>", {
            status: 403,
            headers: {
              "content-type": "text/html;charset=UTF-8",
              "cf-access-domain": accessApp.domain,
              "cf-access-aud": accessApp.aud,
            },
          });
        }
        // Managed OAuth replaces the login redirect, on /healthz too (seen live with an Allow
        // policy, 2026-12-10, issue #72). Its effect on a Service Auth only app was not observed.
        if (accessApp.oauth_configuration?.enabled) {
          return new Response(null, {
            status: 401,
            headers: {
              "www-authenticate": `Bearer realm="OAuth", error="invalid_token", error_description="Missing or invalid access token", resource_metadata="https://${url.host}/.well-known/cloudflare-access-protected-resource${url.pathname}"`,
            },
          });
        }
        return new Response(null, {
          status: 302,
          headers: {
            location: `https://acme.cloudflareaccess.com/cdn-cgi/access/login/${accessApp.domain}?kid=${accessApp.aud}`,
          },
        });
      }
    }
    if (url.pathname === "/healthz") return Response.json({ ok: true });
    if (name.endsWith("-ingest") && url.pathname === "/v1/batch") {
      const text = this.writeKeysText(name);
      if (text === undefined) return Response.json({ error: "config_error" }, { status: 503 });
      const keys = JSON.parse(text) as Record<string, string>;
      const body = (await request.json()) as { batch?: unknown[]; writeKey?: string };
      // Like the Worker: Basic auth (user name up to the first colon), else the body writeKey.
      const key = auth
        ? Buffer.from(auth.replace(/^Basic /, ""), "base64")
            .toString()
            .split(":")[0]
        : body.writeKey;
      if (key === undefined || !Object.hasOwn(keys, key))
        return Response.json({ error: "unknown_write_key" }, { status: 401 });
      this.ingestEvents.push(...(body.batch ?? []));
      return Response.json({ success: true });
    }
    if (name.endsWith("-ingest") && url.pathname === "/v1/track") {
      const text = this.writeKeysText(name);
      if (text === undefined) return Response.json({ error: "config_error" }, { status: 503 });
      const keys = JSON.parse(text) as Record<string, string>;
      const key = Buffer.from(auth.replace(/^Basic /, ""), "base64")
        .toString()
        .replace(/:$/, "");
      if (!keys[key]) return Response.json({ error: "unauthorized" }, { status: 401 });
      this.ingestEvents.push(await request.json());
      return Response.json({ success: true });
    }
    if (name.endsWith("-ingest") && url.pathname === "/capture/") {
      const text = this.writeKeysText(name);
      if (text === undefined) return Response.json({ error: "config_error" }, { status: 503 });
      const keys = JSON.parse(text) as Record<string, string>;
      const body = (await request.json()) as Record<string, unknown>;
      const key = typeof body.api_key === "string" ? body.api_key : "";
      if (!keys[key]) return Response.json({ error: "unauthorized" }, { status: 401 });
      this.ingestEvents.push(body);
      return Response.json({ status: 1 });
    }
    if (name.endsWith("-mcp") && url.pathname === "/mcp") {
      const tokens = (w.secrets.MCP_AUTH_TOKENS ?? "").split(",");
      if (!auth.startsWith("Bearer ") || !tokens.includes(auth.slice(7)))
        return new Response("unauthorized", {
          status: 401,
          headers: { "www-authenticate": 'Bearer realm="hapsu-mcp"' },
        });
      return new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "get_schema" }, { name: "run_sql" }] } })}\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    }
    return new Response("not found", { status: 404 });
  }

  setBucketObject(bucket: string, key: string, body: string): void {
    let keys = this.buckets.get(bucket);
    if (!keys) {
      keys = new Set();
      this.buckets.set(bucket, keys);
    }
    keys.add(key);
    let bodies = this.bucketObjects.get(bucket);
    if (!bodies) {
      bodies = new Map();
      this.bucketObjects.set(bucket, bodies);
    }
    bodies.set(key, body);
  }

  seedBucketMarker(bucket: string, instance: string, disposable = false): void {
    this.setBucketObject(
      bucket,
      "_hapsu/instance.json",
      `${JSON.stringify({ hapsu: 1, instance, disposable, created_at: "2026-12-09T00:00:00.000Z" })}\n`,
    );
  }

  private async s3(request: Request, url: URL): Promise<Response> {
    const [, rawBucket = "", ...rest] = url.pathname.split("/");
    const bucket = decodeURIComponent(rawBucket);
    const key = rest.map(decodeURIComponent).join("/");
    const objs = this.buckets.get(bucket);
    if (!objs) return new Response("<Error/>", { status: 404 });
    if (request.method === "GET" && url.searchParams.get("list-type") === "2") {
      const keys = [...objs];
      return new Response(
        `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`,
      );
    }
    if (request.method === "POST" && url.searchParams.has("delete")) {
      const body = await request.text();
      const bodies = this.bucketObjects.get(bucket);
      for (const m of body.matchAll(/<Key>(.*?)<\/Key>/g)) {
        const k = m[1] as string;
        objs.delete(k);
        bodies?.delete(k);
        this.deletedBucketKeys.push({ bucket, key: k });
      }
      return new Response("<DeleteResult/>");
    }
    if (request.method === "GET" && url.searchParams.has("uploads")) {
      const n = this.multipart.get(bucket) ?? 0;
      return new Response(
        `<ListMultipartUploadsResult>${n > 0 ? "<Upload><Key>meta/x</Key><UploadId>u1</UploadId></Upload>" : ""}</ListMultipartUploadsResult>`,
      );
    }
    if (request.method === "DELETE" && url.searchParams.has("uploadId")) {
      this.multipart.set(bucket, Math.max(0, (this.multipart.get(bucket) ?? 0) - 1));
      return new Response(null, { status: 204 });
    }
    if (key && request.method === "PUT") {
      const text = await request.text();
      this.setBucketObject(bucket, key, text);
      return new Response(null, { status: 200 });
    }
    if (key && request.method === "GET") {
      if (!objs.has(key))
        return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      const text = this.bucketObjects.get(bucket)?.get(key) ?? "";
      return new Response(text, { status: 200 });
    }
    if (key && request.method === "DELETE") {
      objs.delete(key);
      this.bucketObjects.get(bucket)?.delete(key);
      this.deletedBucketKeys.push({ bucket, key });
      return new Response(null, { status: 204 });
    }
    return new Response("<Error/>", { status: 400 });
  }

  private async iceberg(request: Request, url: URL): Promise<Response> {
    const parts = url.pathname.split("/").filter(Boolean); // account, bucket, v1, ...
    const bucket = parts[1] as string;
    const cat = this.catalogs.get(bucket);
    if (!cat) return new Response("{}", { status: 404 });
    const rest = parts.slice(3);
    if (rest[0] === "config") return Response.json({ overrides: { prefix: "wh" } });
    if (rest[0] === "wh" && rest[1] === "namespaces" && rest[3] === "tables") {
      if (request.method === "GET")
        return Response.json({
          identifiers: [...cat.tables].map((name) => ({ namespace: ["hapsu"], name })),
        });
      if (request.method === "DELETE" && rest[4]) {
        cat.tables.delete(rest[4]);
        return new Response(null, { status: 204 });
      }
    }
    if (rest[0] === "wh" && rest[1] === "namespaces" && request.method === "DELETE")
      return new Response(null, { status: 204 });
    return new Response("{}", { status: 404 });
  }
}
