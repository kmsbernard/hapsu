/**
 * External clients used by the E2E runner:
 * - Hapsu CLI subprocess (`cf init`, `cf teardown`, `queue-delete-user`)
 * - Ingest HTTP requests (Segment `/v1/batch`, PostHog `/batch/`)
 * - Deployed MCP Worker Streamable HTTP JSON-RPC (`tools/call`)
 * - Cloudflare Workflows REST API (create instance, poll instance status)
 */

import { spawn } from "node:child_process";
import type { Redactor } from "./redact.ts";

export const CF_API = "https://api.cloudflare.com/client/v4";
export const REQUEST_TIMEOUT_MS = 30_000;

/** The timeout signal remains attached while callers consume the response body. */
export function fetchWithDeadline(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const caller = init.signal ?? (input instanceof Request ? input.signal : undefined);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  return fetchImpl(input, { ...init, signal });
}
export const E2E_INSTANCE_RE = /^hapsu-e2e-[a-z0-9]{6}$/;
const INIT_INSTANCE_LINE_RE = /hapsu cf init (hapsu-e2e-[a-z0-9]{6})\b/;

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliRunOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly onStderrChunk?: (chunk: string) => void;
}

export type CliRunner = (args: readonly string[], options: CliRunOptions) => Promise<CliResult>;

/** Extracts `hapsu-e2e-<6 chars>` from `hapsu cf init` progress output on stderr. */
export function extractInitInstanceName(text: string): string | null {
  const m = INIT_INSTANCE_LINE_RE.exec(text);
  return m?.[1] ?? null;
}

/** Spawns `node <cliPath> ...args`, streaming stderr chunks to `onStderrChunk`. */
export function createNodeCliRunner(cliPath: string): CliRunner {
  return (args, options) =>
    new Promise((resolve) => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(options.env)) {
        if (v !== undefined) env[k] = v;
      }
      const child = spawn(process.execPath, [cliPath, ...args], {
        cwd: options.cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => {
        errChunks.push(chunk);
        options.onStderrChunk?.(chunk.toString("utf8"));
      });
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
      }, options.timeoutMs ?? 900_000);
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: 127, stdout: "", stderr: err.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
        });
      });
    });
}

// --- Ingest payloads -------------------------------------------------------------------------

export interface ExpectedEvent {
  readonly event_id: string;
  readonly source_protocol: "segment" | "posthog";
  readonly event_kind: "track" | "identify";
  readonly event_name: string;
  readonly distinct_id: string;
}

export interface IngestFixture {
  readonly runId: string;
  readonly segAnonId: string;
  readonly segUserId: string;
  readonly phAnonId: string;
  readonly phUserId: string;
  readonly segmentBatch: Record<string, unknown>;
  readonly posthogBatch: Record<string, unknown>;
  readonly expectedEvents: readonly ExpectedEvent[];
  readonly expectedEdgeEventIds: readonly string[];
}

/** Builds deterministic Segment + PostHog batches (6 events, 2 identify edges) for one E2E run. */
export function buildIngestFixture(runId: string, now: Date): IngestFixture {
  const segAnonId = `e2e-seg-anon-${runId}`;
  const segUserId = `e2e-seg-user-${runId}`;
  const phAnonId = `e2e-ph-anon-${runId}`;
  const phUserId = `e2e-ph-user-${runId}`;

  const t = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();

  const segTrackAnonId = `e2e-${runId}-seg-1`;
  const segIdentifyId = `e2e-${runId}-seg-2`;
  const segTrackUserId = `e2e-${runId}-seg-3`;
  const phTrackAnonId = `e2e-${runId}-ph-1`;
  const phIdentifyId = `e2e-${runId}-ph-2`;
  const phTrackUserId = `e2e-${runId}-ph-3`;

  const segContext = { library: { name: "analytics-python", version: "2.3.3" } };
  const segmentBatch = {
    sentAt: t(0),
    batch: [
      {
        type: "track",
        event: "e2e_segment_signup",
        anonymousId: segAnonId,
        messageId: segTrackAnonId,
        timestamp: t(-3000),
        properties: { run_id: runId, amount: 42 },
        context: segContext,
      },
      {
        type: "identify",
        userId: segUserId,
        anonymousId: segAnonId,
        messageId: segIdentifyId,
        timestamp: t(-2000),
        traits: { plan: "e2e" },
        context: segContext,
      },
      {
        type: "track",
        event: "e2e_segment_purchase",
        userId: segUserId,
        anonymousId: segAnonId,
        messageId: segTrackUserId,
        timestamp: t(-1000),
        properties: { run_id: runId, amount: 99 },
        context: segContext,
      },
    ],
  };

  const rnProps = {
    $lib: "posthog-react-native",
    $lib_version: "4.87.3",
    $os_name: "iOS",
    $os_version: "18.1",
    $app_version: "1.0.0",
  };
  const pyProps = {
    $lib: "posthog-python",
    $lib_version: "7.91.4",
    $is_identified: true,
  };
  const posthogBatch = {
    sent_at: t(0),
    batch: [
      {
        event: "e2e_posthog_view",
        distinct_id: phAnonId,
        uuid: phTrackAnonId,
        timestamp: t(-3000),
        properties: { ...rnProps, run_id: runId, count: 7 },
      },
      {
        event: "$identify",
        distinct_id: phUserId,
        uuid: phIdentifyId,
        timestamp: t(-2000),
        properties: {
          ...rnProps,
          $anon_distinct_id: phAnonId,
          $set: { tier: "pro" },
          run_id: runId,
        },
      },
      {
        event: "e2e_posthog_action",
        distinct_id: phUserId,
        uuid: phTrackUserId,
        timestamp: t(-1000),
        properties: { ...pyProps, run_id: runId, score: 3.5 },
      },
    ],
  };

  const expectedEvents: ExpectedEvent[] = [
    {
      event_id: segTrackAnonId,
      source_protocol: "segment",
      event_kind: "track",
      event_name: "e2e_segment_signup",
      distinct_id: segAnonId,
    },
    {
      event_id: segIdentifyId,
      source_protocol: "segment",
      event_kind: "identify",
      event_name: "$identify",
      distinct_id: segUserId,
    },
    {
      event_id: segTrackUserId,
      source_protocol: "segment",
      event_kind: "track",
      event_name: "e2e_segment_purchase",
      distinct_id: segUserId,
    },
    {
      event_id: phTrackAnonId,
      source_protocol: "posthog",
      event_kind: "track",
      event_name: "e2e_posthog_view",
      distinct_id: phAnonId,
    },
    {
      event_id: phIdentifyId,
      source_protocol: "posthog",
      event_kind: "identify",
      event_name: "$identify",
      distinct_id: phUserId,
    },
    {
      event_id: phTrackUserId,
      source_protocol: "posthog",
      event_kind: "track",
      event_name: "e2e_posthog_action",
      distinct_id: phUserId,
    },
  ];

  return {
    runId,
    segAnonId,
    segUserId,
    phAnonId,
    phUserId,
    segmentBatch,
    posthogBatch,
    expectedEvents,
    expectedEdgeEventIds: [segIdentifyId, phIdentifyId],
  };
}

// --- MCP Streamable HTTP client --------------------------------------------------------------

export interface McpToolEnvelope {
  readonly ok: boolean;
  readonly tool?: string;
  readonly columns?: readonly string[];
  readonly rows?: readonly (readonly unknown[])[];
  readonly row_count?: number;
  readonly data?: Record<string, unknown>;
  readonly warnings?: readonly { code?: string; message?: string }[];
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly retryable?: boolean;
    readonly issues?: readonly { code?: string; message?: string }[];
  };
  readonly query?: {
    readonly sql?: string;
    readonly stage?: string;
    readonly elapsed_ms?: number;
    readonly bytes_scanned?: number | null;
    readonly files_scanned?: number | null;
    readonly estimated_bytes?: number | null;
  } | null;
}

export interface McpCallResult {
  readonly status: number;
  readonly envelope: McpToolEnvelope | undefined;
  readonly rawText: string;
}

/** Parses a JSON-RPC response sent either as plain JSON or as SSE `data:` frames. */
export function parseMcpRpcBody(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trimStart();
  const payload = trimmed.startsWith("{")
    ? trimmed
    : text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter((line) => line.length > 0)
        .join("");
  if (!payload) return undefined;
  try {
    const parsed = JSON.parse(payload) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function callMcpTool(
  fetchImpl: typeof fetch,
  mcpUrl: string,
  mcpToken: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<McpCallResult> {
  const res = await fetchWithDeadline(fetchImpl, mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${mcpToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const rawText = await res.text();
  const rpc = parseMcpRpcBody(rawText);
  const result = rpc?.result as { content?: { text?: string }[] } | undefined;
  const blockText = result?.content?.[0]?.text;
  let envelope: McpToolEnvelope | undefined;
  if (typeof blockText === "string") {
    try {
      envelope = JSON.parse(blockText) as McpToolEnvelope;
    } catch {
      envelope = undefined;
    }
  }
  return { status: res.status, envelope, rawText };
}

// --- Cloudflare Workflows REST API -----------------------------------------------------------

export interface WorkflowStepRecord {
  readonly type?: string;
  readonly name?: string;
  readonly success?: boolean | null;
  readonly output?: unknown;
  readonly start?: string;
  readonly end?: string;
}

export interface WorkflowInstance {
  readonly id?: string;
  readonly status?: string;
  readonly output?: unknown;
  readonly error?: unknown;
  readonly steps?: readonly WorkflowStepRecord[];
}

export const WORKFLOW_TERMINAL_STATUSES = new Set(["complete", "errored", "terminated"]);

interface CfEnvelope<T> {
  success?: boolean;
  result?: T;
  errors?: { code?: number; message?: string }[];
}

async function cfApiRequest<T>(
  fetchImpl: typeof fetch,
  accountId: string,
  token: string,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  sleep: (ms: number) => Promise<void>,
  redactor: Redactor,
  retries = 4,
): Promise<T> {
  const url = `${CF_API}/accounts/${accountId}${path}`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res: Response;
    try {
      res = await fetchWithDeadline(fetchImpl, url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (err) {
      if (attempt === retries) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`${method} ${path}: ${redactor.scrubText(msg)}`);
      }
      await sleep((2 + attempt * 3) * 1000);
      continue;
    }
    if ((res.status >= 500 || res.status === 429) && attempt < retries) {
      await sleep((2 + attempt * 3) * 1000);
      continue;
    }
    const text = await res.text();
    let envelope: CfEnvelope<T> | null = null;
    try {
      envelope = text ? (JSON.parse(text) as CfEnvelope<T>) : null;
    } catch {
      envelope = null;
    }
    if (
      res.status >= 300 ||
      !envelope ||
      envelope.result === undefined ||
      envelope.success === false
    ) {
      const details = (envelope?.errors ?? [])
        .map((e) => `${e.code ?? "?"} ${e.message ?? ""}`.trim())
        .join("; ");
      throw new Error(
        `${method} ${path}: HTTP ${res.status}${details ? ` (${redactor.scrubText(details)})` : ""}`,
      );
    }
    return envelope?.result as T;
  }
  throw new Error(`${method} ${path}: retries exhausted`);
}

/**
 * Triggers a Cloudflare Workflow instance via the official REST API:
 * `POST /accounts/{account_id}/workflows/{workflow_name}/instances` with `{ instance_id, params }`.
 */
export async function triggerWorkflow(
  fetchImpl: typeof fetch,
  accountId: string,
  token: string,
  workflowName: string,
  instanceId: string,
  params: Record<string, unknown>,
  sleep: (ms: number) => Promise<void>,
  redactor: Redactor,
): Promise<string> {
  const result = await cfApiRequest<{ id?: string }>(
    fetchImpl,
    accountId,
    token,
    "POST",
    `/workflows/${workflowName}/instances`,
    { instance_id: instanceId, params },
    sleep,
    redactor,
  );
  return typeof result?.id === "string" && result.id.length > 0 ? result.id : instanceId;
}

/** Polls `GET /accounts/{account_id}/workflows/{workflow_name}/instances/{instance_id}` until terminal. */
export async function waitWorkflowInstance(
  fetchImpl: typeof fetch,
  accountId: string,
  token: string,
  workflowName: string,
  instanceId: string,
  options: {
    timeoutMs: number;
    pollMs: number;
    now: () => Date;
    sleep: (ms: number) => Promise<void>;
    redactor: Redactor;
    log?: (line: string) => void;
  },
): Promise<WorkflowInstance> {
  const startedAt = options.now().getTime();
  let lastLine = "";
  for (;;) {
    const inst = await cfApiRequest<WorkflowInstance>(
      fetchImpl,
      accountId,
      token,
      "GET",
      `/workflows/${workflowName}/instances/${instanceId}`,
      undefined,
      options.sleep,
      options.redactor,
    );
    const status = inst?.status ?? "unknown";
    const steps = (inst?.steps ?? []).filter((s) => s.type === "step");
    const done = steps.filter((s) => s.success !== null && s.success !== undefined).length;
    const line = `${workflowName} ${instanceId}: ${status} (${done}/${steps.length} steps)`;
    if (line !== lastLine) {
      options.log?.(line);
      lastLine = line;
    }
    if (WORKFLOW_TERMINAL_STATUSES.has(status)) {
      return inst;
    }
    if (options.now().getTime() - startedAt >= options.timeoutMs) {
      throw new Error(
        `${workflowName} ${instanceId} did not finish within ${Math.round(options.timeoutMs / 1000)}s (last status: ${status})`,
      );
    }
    await options.sleep(options.pollMs);
  }
}

/** Parses a Workflow instance or step `output` field (object or JSON string). */
export function parseWorkflowOutput(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Finds a Workflow step by logical name (stripping the `-<n>` suffix Cloudflare appends). */
export function findWorkflowStepOutput(
  inst: WorkflowInstance,
  stepName: string,
): Record<string, unknown> | undefined {
  for (const s of inst.steps ?? []) {
    if (s.type !== "step" || typeof s.name !== "string") continue;
    const normalized = s.name.replace(/-\d+$/, "");
    if (normalized === stepName) {
      return parseWorkflowOutput(s.output);
    }
  }
  return undefined;
}

// --- Post-teardown Cloudflare resource listing -----------------------------------------------

/**
 * Matches `packages/cli/src/cf/naming.ts`'s `belongsTo`: true when a Cloudflare resource name
 * belongs to the disposable E2E instance.
 */
export function belongsToInstance(resourceName: string, instance: string): boolean {
  const ident = instance.replaceAll("-", "_");
  return (
    resourceName === instance ||
    resourceName.startsWith(`${instance}-`) ||
    resourceName.startsWith(`${ident}_`)
  );
}

/** Use Wrangler's supported registry listing rather than guessing the registry API. */
export async function listRegistryImages(
  wrangler: CliRunner,
  instance: string,
  options: CliRunOptions,
): Promise<string[]> {
  const result = await wrangler(
    ["containers", "images", "list", "--json", "--filter", instance],
    options,
  );
  if (result.code !== 0) throw new Error(`registry images: Wrangler exited ${result.code}`);
  const start = /^\[\s*(?:\]|\{|$)/m.exec(result.stdout)?.index;
  if (start === undefined) throw new Error("registry images: missing JSON listing");
  const images: unknown = JSON.parse(
    result.stdout.slice(start, result.stdout.lastIndexOf("]") + 1),
  );
  if (!Array.isArray(images)) throw new Error("registry images: malformed listing");
  return images.flatMap((image: { name?: unknown; tags?: unknown }) => {
    if (
      typeof image.name !== "string" ||
      !Array.isArray(image.tags) ||
      !image.tags.every((tag) => typeof tag === "string")
    )
      throw new Error("registry images: malformed image");
    if (!belongsToInstance(image.name.split("/").pop() ?? "", instance)) return [];
    return image.tags.length
      ? image.tags.map((tag) => `image       ${image.name}:${tag}`)
      : [`image       ${image.name}`];
  });
}

interface CfPagedEnvelope<T> extends CfEnvelope<T[] | { buckets: T[] }> {
  result_info?: {
    page?: number;
    total_pages?: number;
    total_count?: number;
    cursor?: string;
  };
}

async function cfApiList<T>(
  fetchImpl: typeof fetch,
  accountId: string,
  token: string,
  path: string,
  sleep: (ms: number) => Promise<void>,
  redactor: Redactor,
  perPage = 100,
): Promise<T[]> {
  const out: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  const bucketListing = path === "/r2/buckets";
  for (let page = 1; page <= 100; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const pagination = bucketListing
      ? `per_page=${perPage}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
      : `page=${page}&per_page=${perPage}`;
    const url = `${CF_API}/accounts/${accountId}${path}${sep}${pagination}`;
    let pageEnvelope: CfPagedEnvelope<T> | null = null;
    for (let attempt = 0; attempt <= 4; attempt++) {
      let res: Response;
      try {
        res = await fetchWithDeadline(fetchImpl, url, {
          method: "GET",
          headers: { authorization: `Bearer ${token}` },
        });
      } catch (err) {
        if (attempt === 4) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`GET ${path}: ${redactor.scrubText(msg)}`);
        }
        await sleep((2 + attempt * 3) * 1000);
        continue;
      }
      if ((res.status >= 500 || res.status === 429) && attempt < 4) {
        await sleep((2 + attempt * 3) * 1000);
        continue;
      }
      const text = await res.text();
      try {
        pageEnvelope = text ? (JSON.parse(text) as CfPagedEnvelope<T>) : null;
      } catch {
        pageEnvelope = null;
      }
      if (res.status >= 300 || !pageEnvelope || pageEnvelope.success === false) {
        const details = (pageEnvelope?.errors ?? [])
          .map((e) => `${e.code ?? "?"} ${e.message ?? ""}`.trim())
          .join("; ");
        throw new Error(
          `GET ${path}: HTTP ${res.status}${details ? ` (${redactor.scrubText(details)})` : ""}`,
        );
      }
      break;
    }
    const result = pageEnvelope?.result;
    const items = Array.isArray(result) ? result : bucketListing ? result?.buckets : undefined;
    if (!Array.isArray(items)) throw new Error(`GET ${path}: malformed listing`);
    out.push(...items);
    const info = pageEnvelope?.result_info;
    if (bucketListing) {
      cursor = info?.cursor;
      if (!cursor) return out;
      if (cursors.has(cursor)) throw new Error(`GET ${path}: repeated cursor`);
      cursors.add(cursor);
      continue;
    }
    const totalPages =
      info?.total_pages ??
      (info?.total_count !== undefined ? Math.ceil(info.total_count / perPage) : undefined);
    if (items.length === 0 || totalPages === undefined || page >= totalPages) return out;
  }
  throw new Error(`GET ${path}: pagination limit exceeded`);
}

/**
 * Independently lists every Cloudflare resource type belonging to `instance` (buckets, streams,
 * sinks, pipelines, Workers, Workflows, container applications, Durable Object namespaces), with
 * retries on transient network errors. Does not call `/workers/subdomain` because the account's
 * subdomain is not an instance resource.
 */
export async function listInstanceResources(
  fetchImpl: typeof fetch,
  accountId: string,
  token: string,
  instance: string,
  sleep: (ms: number) => Promise<void>,
  redactor: Redactor,
): Promise<string[]> {
  const [bucketsRaw, streams, sinks, pipelines, workers, workflows, apps, namespaces] =
    await Promise.all([
      cfApiList<{ name?: string }>(
        fetchImpl,
        accountId,
        token,
        "/r2/buckets",
        sleep,
        redactor,
        1000,
      ),
      cfApiList<{ name?: string }>(
        fetchImpl,
        accountId,
        token,
        "/pipelines/v1/streams",
        sleep,
        redactor,
      ),
      cfApiList<{ name?: string }>(
        fetchImpl,
        accountId,
        token,
        "/pipelines/v1/sinks",
        sleep,
        redactor,
      ),
      cfApiList<{ name?: string }>(
        fetchImpl,
        accountId,
        token,
        "/pipelines/v1/pipelines",
        sleep,
        redactor,
      ),
      cfApiRequest<{ id?: string }[]>(
        fetchImpl,
        accountId,
        token,
        "GET",
        "/workers/scripts",
        undefined,
        sleep,
        redactor,
      ),
      cfApiList<{ name?: string }>(fetchImpl, accountId, token, "/workflows", sleep, redactor),
      cfApiRequest<{ id?: string; name?: string; durable_objects?: { namespace_id?: string } }[]>(
        fetchImpl,
        accountId,
        token,
        "GET",
        "/containers/applications",
        undefined,
        sleep,
        redactor,
      ),
      cfApiList<{ id?: string; name?: string; script?: string; class?: string }>(
        fetchImpl,
        accountId,
        token,
        "/workers/durable_objects/namespaces",
        sleep,
        redactor,
      ),
    ]);

  const found: string[] = [];
  const buckets = bucketsRaw;
  for (const b of buckets) {
    if (typeof b.name === "string" && belongsToInstance(b.name, instance)) {
      found.push(`bucket      ${b.name}`);
    }
  }
  for (const [label, items] of [
    ["pipeline", pipelines],
    ["sink", sinks],
    ["stream", streams],
  ] as const) {
    for (const item of items) {
      if (typeof item.name === "string" && belongsToInstance(item.name, instance)) {
        found.push(`${label.padEnd(11)} ${item.name}`);
      }
    }
  }
  for (const w of workers ?? []) {
    if (typeof w.id === "string" && belongsToInstance(w.id, instance)) {
      found.push(`worker      ${w.id}`);
    }
  }
  for (const wf of workflows) {
    if (typeof wf.name === "string" && belongsToInstance(wf.name, instance)) {
      found.push(`workflow    ${wf.name}`);
    }
  }
  const matchingNsIds = new Set<string>();
  for (const ns of namespaces) {
    const matchesScript = typeof ns.script === "string" && belongsToInstance(ns.script, instance);
    const matchesName = typeof ns.name === "string" && belongsToInstance(ns.name, instance);
    if (matchesScript || matchesName) {
      if (typeof ns.id === "string") matchingNsIds.add(ns.id);
      found.push(`do-namespace ${ns.name || `${ns.script ?? "?"}/${ns.class ?? "?"}`}`);
    }
  }
  for (const app of apps ?? []) {
    const nsId = app.durable_objects?.namespace_id;
    const matchesNs = typeof nsId === "string" && matchingNsIds.has(nsId);
    const matchesName = typeof app.name === "string" && belongsToInstance(app.name, instance);
    if (matchesNs || matchesName) {
      found.push(`container   ${app.name ?? app.id ?? "unknown"}`);
    }
  }
  return found;
}
