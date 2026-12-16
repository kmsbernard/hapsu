/**
 * External clients used by the E2E runner:
 * - Hapsu CLI subprocess (`init`, `teardown`, `queue-delete-user`)
 * - Ingest HTTP requests (Segment `/v1/batch`, PostHog `/batch/`)
 * - Deployed MCP Worker Streamable HTTP JSON-RPC (`tools/call`)
 * - Cloudflare Workflows REST API (create instance, poll instance status)
 */

import { spawn } from "node:child_process";
import { ApiError, CloudflareApi } from "@hapsu/cli/src/cf/api.ts";
import {
  APPS,
  belongsTo as belongsToInstance,
  belongsToWorkerResource,
  instanceNames,
  TABLES,
} from "@hapsu/cli/src/cf/naming.ts";

export { CF_API } from "@hapsu/cli/src/cf/api.ts";
export { buildIngestFixture, type ExpectedEvent, type IngestFixture } from "./fixture.ts";
export { belongsToInstance };

import type { Redactor } from "./redact.ts";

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
export const E2E_INSTANCE_RE = /^hapsu-e2e[a-z0-9]{6}$/;
const INIT_INSTANCE_LINE_RE = /hapsu init (hapsu-e2e[a-z0-9]{6})\b/;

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

/** Extracts `hapsu-e2e<6 chars>` from `hapsu init` progress output on stderr. */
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

/** E2E redaction stays at the boundary; transport and retries belong to the CLI. */
async function cfApiRequest<T>(
  fetchImpl: typeof fetch,
  accountId: string,
  token: string,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  sleep: (ms: number) => Promise<void>,
  redactor: Redactor,
): Promise<T> {
  try {
    return await new CloudflareApi(token, accountId, fetchImpl, { sleep }).request<T>(
      method,
      path,
      body,
    );
  } catch (err) {
    const message = redactor.scrubText(err instanceof Error ? err.message : String(err));
    // Keep the HTTP status (0 = network error) so pollers can tell transient from permanent.
    throw err instanceof ApiError
      ? new ApiError(message, err.status, err.codes)
      : new Error(message);
  }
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

/** Status-poll attempts per poll when Cloudflare answers 5xx or the request fails on the network. */
export const WORKFLOW_POLL_ATTEMPTS = 3;
/** Wait between those attempts. */
export const WORKFLOW_POLL_RETRY_MS = 5_000;

/** A 5xx response or a network error (status 0); a 4xx is not transient here. */
function isTransientPollError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 0 || err.status >= 500);
}

/**
 * Polls `GET /accounts/{account_id}/workflows/{workflow_name}/instances/{instance_id}` until terminal.
 *
 * On top of the shared transport's own retries, a poll that still ends in a 5xx or a network error
 * is retried up to {@link WORKFLOW_POLL_ATTEMPTS} attempts, {@link WORKFLOW_POLL_RETRY_MS} apart,
 * but never past `timeoutMs`. A 4xx fails at once. A terminal status (including `errored` and
 * `terminated`) is returned at once for the caller to judge.
 */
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
  const deadlineAt = startedAt + options.timeoutMs;
  for (;;) {
    let inst: WorkflowInstance;
    for (let attempt = 1; ; attempt++) {
      try {
        inst = await cfApiRequest<WorkflowInstance>(
          fetchImpl,
          accountId,
          token,
          "GET",
          `/workflows/${workflowName}/instances/${instanceId}`,
          undefined,
          options.sleep,
          options.redactor,
        );
        break;
      } catch (err) {
        if (!isTransientPollError(err)) throw err;
        const message = (err as Error).message;
        if (attempt >= WORKFLOW_POLL_ATTEMPTS) {
          throw new Error(`${message} (status poll failed ${attempt} of ${attempt} attempts)`);
        }
        if (options.now().getTime() + WORKFLOW_POLL_RETRY_MS >= deadlineAt) {
          throw new Error(
            `${message} (status poll failed ${attempt} of ${WORKFLOW_POLL_ATTEMPTS} attempts; ` +
              `no retry past the ${Math.round(options.timeoutMs / 1000)}s workflow timeout)`,
          );
        }
        options.log?.(
          `${workflowName} ${instanceId}: status poll attempt ${attempt} of ${WORKFLOW_POLL_ATTEMPTS} failed, retrying in ${WORKFLOW_POLL_RETRY_MS / 1000}s: ${message}`,
        );
        await options.sleep(WORKFLOW_POLL_RETRY_MS);
      }
    }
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
    if (!belongsToWorkerResource(image.name.split("/").pop() ?? "", instance)) return [];
    return image.tags.length
      ? image.tags.map((tag) => `image       ${image.name}:${tag}`)
      : [`image       ${image.name}`];
  });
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
  const api = new CloudflareApi(token, accountId, fetchImpl, { sleep });
  const [buckets, streams, sinks, pipelines, workers, workflows, apps, namespaces] =
    await Promise.all([
      api.listBuckets(),
      api.listPipelineResources("streams"),
      api.listPipelineResources("sinks"),
      api.listPipelineResources("pipelines"),
      api.listWorkers(),
      api.listWorkflows(),
      api.request<{ id?: string; name?: string; durable_objects?: { namespace_id?: string } }[]>(
        "GET",
        "/containers/applications",
      ),
      api.list<{ id?: string; name?: string; script?: string; class?: string }>(
        "/workers/durable_objects/namespaces",
      ),
    ]).catch((err: unknown) => {
      throw new Error(redactor.scrubText(err instanceof Error ? err.message : String(err)));
    });
  const names = instanceNames(instance);
  const exactStreams = new Set<string>(TABLES.map((t) => names.stream[t]));
  const exactSinks = new Set<string>(TABLES.map((t) => names.sink[t]));
  const exactPipelines = new Set<string>(TABLES.map((t) => names.pipeline[t]));
  const exactWorkers = new Set<string>(APPS.map((a) => names.worker[a]));
  const exactWorkflows = new Set<string>(names.workflows);
  const found: string[] = [];
  for (const b of buckets) {
    if (b === names.bucket) {
      found.push(`bucket      ${b}`);
    }
  }
  for (const [label, items, exact] of [
    ["pipeline", pipelines, exactPipelines],
    ["sink", sinks, exactSinks],
    ["stream", streams, exactStreams],
  ] as const) {
    for (const item of items) {
      if (typeof item.name === "string" && exact.has(item.name)) {
        found.push(`${label.padEnd(11)} ${item.name}`);
      }
    }
  }
  for (const w of workers ?? []) {
    if (exactWorkers.has(w)) {
      found.push(`worker      ${w}`);
    }
  }
  for (const wf of workflows) {
    if (typeof wf.name === "string" && exactWorkflows.has(wf.name)) {
      found.push(`workflow    ${wf.name}`);
    }
  }
  const matchingNsIds = new Set<string>();
  for (const ns of namespaces) {
    const matchesScript = typeof ns.script === "string" && exactWorkers.has(ns.script);
    const matchesName = typeof ns.name === "string" && belongsToWorkerResource(ns.name, instance);
    if (matchesScript || matchesName) {
      if (typeof ns.id === "string") matchingNsIds.add(ns.id);
      found.push(`do-namespace ${ns.name || `${ns.script ?? "?"}/${ns.class ?? "?"}`}`);
    }
  }
  for (const app of apps ?? []) {
    const nsId = app.durable_objects?.namespace_id;
    const matchesNs = typeof nsId === "string" && matchingNsIds.has(nsId);
    const matchesName = typeof app.name === "string" && belongsToWorkerResource(app.name, instance);
    if (matchesNs || matchesName) {
      found.push(`container   ${app.name ?? app.id ?? "unknown"}`);
    }
  }
  return found;
}
