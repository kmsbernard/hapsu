/**
 * Live contract suite: the real Python SDKs against hapsu-ingest running locally.
 *
 *   pnpm --filter @hapsu/ingest contract            # both SDKs
 *   pnpm --filter @hapsu/ingest contract segment    # one SDK (segment | posthog)
 *
 * Run it when a pinned SDK version changes (brief 6.2 common rule 6), not on every commit:
 * it downloads the SDKs from PyPI and takes several minutes, because the retry scenarios wait
 * out each SDK's real backoff. See contract/README.md.
 *
 * What runs:
 * 1. Two local copies of the Worker through wrangler's `createTestHarness()` (Cloudflare's
 *    integration test API, workerd under Miniflare): `main` with the wrangler.jsonc limits,
 *    `limits` with MAX_BATCH_EVENTS=5 so the real Worker answers 413. Each gets a test
 *    INGEST_WRITE_KEYS secret, and its Pipelines bindings are overridden with service
 *    bindings to contract/capture/worker.ts, which logs every record it is sent.
 * 2. A control server for the Python scripts: it opens one HTTP proxy per scenario in front
 *    of a Worker (pass-through, or answering a planned status first), records every request
 *    the SDK makes, and returns the rows and `ingest.*` log lines the Worker produced.
 * 3. One `uv run --script` per SDK (contract/sdk/*_contract.py), each pinning its exact SDK
 *    version. They assert, and write contract/results/<sdk>-<version>.{json,md}.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { gunzipSync } from "node:zlib";
import { createTestHarness, type TestHarness } from "wrangler";

const CONTRACT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = dirname(CONTRACT_DIR);
const SDK_SCRIPTS: Record<string, string> = {
  segment: join(CONTRACT_DIR, "sdk", "segment_contract.py"),
  posthog: join(CONTRACT_DIR, "sdk", "posthog_contract.py"),
};

/** Fake keys only. The first two are the fixture keys (fixtures/*\/README.md). */
const WRITE_KEYS: Record<string, string> = {
  FAKE_WRITE_KEY_python: "contract_segment",
  FAKE_WRITE_KEY_python_fault503: "contract_segment_fault503",
  FAKE_WRITE_KEY_python_fault503once: "contract_segment_fault503once",
  phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00: "contract_posthog",
  phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAULT503: "contract_posthog_fault503",
  phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAULTONE: "contract_posthog_fault503once",
};
const FAIL_PROJECTS = "contract_segment_fault503,contract_posthog_fault503";
const FAIL_ONCE_PROJECTS = "contract_segment_fault503once,contract_posthog_fault503once";
const LIMITS_MAX_BATCH_EVENTS = 5;

function fail(message: string): never {
  console.error(`\ncontract: ${message}\n`);
  process.exit(2);
}

// ---------------------------------------------------------------------------------------------
// Preflight: uv, and the SDK environments (the only step that needs the network).

function preflight(sdks: string[]): void {
  const uv = spawnSync("uv", ["--version"], { encoding: "utf8" });
  if (uv.error || uv.status !== 0) {
    fail(
      "`uv` was not found on PATH. The live contract suite runs each Python SDK in its own " +
        "uv environment. Install uv (https://docs.astral.sh/uv/) and run again.",
    );
  }
  for (const sdk of sdks) {
    const script = SDK_SCRIPTS[sdk] as string;
    console.log(`contract: preparing the ${sdk} environment (uv sync --script)`);
    const sync = spawnSync("uv", ["sync", "--script", script], { encoding: "utf8" });
    if (sync.status !== 0) {
      fail(
        `could not install the pinned ${sdk} SDK with uv. The first run needs network ` +
          `access to PyPI (later runs use uv's cache).\n\n${sync.stderr.trim()}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The Worker, twice.

function captureWorker(name: string, stream: string) {
  return {
    config: {
      name,
      main: join(CONTRACT_DIR, "capture", "worker.ts"),
      compatibility_date: "2026-11-01",
      vars: { STREAM: stream, FAIL_PROJECTS, FAIL_ONCE_PROJECTS },
    },
  };
}

function ingestHarness(label: string, vars: Record<string, string>): TestHarness {
  const events = `contract-${label}-events`;
  const edges = `contract-${label}-edges`;
  return createTestHarness({
    root: APP_DIR,
    workers: [
      {
        configPath: "./wrangler.jsonc",
        vars,
        secrets: { INGEST_WRITE_KEYS: JSON.stringify(WRITE_KEYS) },
        bindingOverrides: { EVENTS_STREAM: events, IDENTITY_EDGES_STREAM: edges },
      },
      captureWorker(events, "events"),
      captureWorker(edges, "identity_edges"),
    ],
  });
}

interface Target {
  harness: TestHarness;
  url: URL;
}

// ---------------------------------------------------------------------------------------------
// Log lines → rows and `ingest.*` records.

interface Captured {
  target: string;
  /** Wall-clock ms of the log line. */
  at: number;
  kind: "row" | "request" | "send";
  stream?: string;
  value: unknown;
}

/**
 * `console.log(object)` reaches the harness formatted like `util.inspect` (unquoted keys,
 * single-quoted strings), not JSON. The Worker's `ingest.*` records hold counts and fixed
 * strings only, so they are read back as JavaScript object literals in an empty context.
 */
function parseInspected(message: string): unknown {
  return runInNewContext(`(${message})`, Object.create(null), { timeout: 50 });
}

/** Reads the log lines after `from` (the harness log is append-only); returns the new length. */
function collect(target: string, harness: TestHarness, into: Captured[], from: number): number {
  const logs = harness.getLogs();
  for (const log of logs.slice(from)) {
    const message = log.message;
    if (message.startsWith('{"msg":"contract.capture"')) {
      const line = JSON.parse(message) as { stream: string; records: unknown[] };
      for (const record of line.records) {
        into.push({ target, at: log.timestamp, kind: "row", stream: line.stream, value: record });
      }
    } else if (/^\{\s*msg: 'ingest\.(request|send)'/.test(message)) {
      const value = parseInspected(message) as { msg: string };
      const kind = value.msg === "ingest.request" ? "request" : "send";
      into.push({ target, at: log.timestamp, kind, value });
    }
  }
  return logs.length;
}

// ---------------------------------------------------------------------------------------------
// Scenario proxies.

interface PlanStep {
  /** Answer this status instead of forwarding. Absent: forward to the Worker. */
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** How many matching requests this step answers; -1 = all of them. Default 1. */
  times?: number;
}

interface ProxyRequest {
  seq: number;
  at: number;
  /** ms since the proxy was opened. */
  t_ms: number;
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  wire_bytes: number;
  /** Decompressed body as text (JSON bodies only), for fixtures and resend comparison. */
  body_text: string | null;
  raw_body_base64: string | null;
  events: number | null;
  event_ids: string[];
  answered_by: "plan" | "worker";
  status: number;
  response_headers: Record<string, string>;
  response_body: string;
}

interface Proxy {
  id: string;
  target: string;
  server: Server;
  url: string;
  opened: number;
  plan: PlanStep[];
  pathPattern: RegExp | null;
  requests: ProxyRequest[];
}

const KEPT_RESPONSE_HEADERS = ["content-type", "retry-after"];

function readAll(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function describeBody(raw: Buffer, encoding: string | undefined) {
  let text: string | null = null;
  try {
    const bytes = encoding === "gzip" ? gunzipSync(raw) : raw;
    text = bytes.length > 0 ? bytes.toString("utf8") : null;
  } catch {
    text = null;
  }
  let events: number | null = null;
  const ids: string[] = [];
  if (text !== null) {
    try {
      const parsed = JSON.parse(text) as { batch?: unknown };
      if (Array.isArray(parsed.batch)) {
        events = parsed.batch.length;
        for (const e of parsed.batch as Record<string, unknown>[]) {
          const id = e.messageId ?? e.uuid;
          if (typeof id === "string") ids.push(id);
        }
      }
    } catch {
      // Not JSON: kept as text.
    }
  }
  return { text, events, ids };
}

function takeStep(proxy: Proxy, path: string): PlanStep | null {
  if (proxy.pathPattern !== null && !proxy.pathPattern.test(path)) return null;
  for (const step of proxy.plan) {
    const times = step.times ?? 1;
    if (times === 0) continue;
    if (times > 0) step.times = times - 1;
    return step;
  }
  return null;
}

async function handleProxied(
  proxy: Proxy,
  target: Target,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const raw = await readAll(req);
  const at = Date.now();
  const url = new URL(req.url ?? "/", "http://proxy.invalid");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers[k] = v;
  }
  const body = describeBody(raw, headers["content-encoding"]);
  const step = takeStep(proxy, url.pathname);
  let status: number;
  let responseHeaders: Record<string, string>;
  let responseBody: string;
  let answeredBy: "plan" | "worker";
  if (step !== null && step.status !== undefined) {
    answeredBy = "plan";
    status = step.status;
    responseHeaders = { "content-type": "application/json", ...step.headers };
    responseBody = JSON.stringify(step.body ?? { error: "contract_fault" });
  } else {
    answeredBy = "worker";
    const forward: Record<string, string> = { ...headers };
    delete forward.host;
    delete forward.connection;
    delete forward["content-length"];
    const upstream = await target.harness.fetch(new URL(url.pathname + url.search, target.url), {
      method: req.method ?? "GET",
      headers: forward,
      ...(raw.length > 0 && { body: raw }),
    });
    status = upstream.status;
    responseBody = await upstream.text();
    responseHeaders = {};
    for (const name of KEPT_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders[name] = value;
    }
  }
  proxy.requests.push({
    seq: proxy.requests.length + 1,
    at,
    t_ms: at - proxy.opened,
    method: req.method ?? "GET",
    path: url.pathname,
    query: url.search.replace(/^\?/, ""),
    headers,
    wire_bytes: raw.length,
    body_text: body.text,
    raw_body_base64: headers["content-encoding"] === "gzip" ? raw.toString("base64") : null,
    events: body.events,
    event_ids: body.ids,
    answered_by: answeredBy,
    status,
    response_headers: responseHeaders,
    response_body: responseBody,
  });
  const out = Buffer.from(responseBody);
  res.writeHead(status, { ...responseHeaders, "content-length": String(out.length) });
  res.end(out);
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

// ---------------------------------------------------------------------------------------------
// Control server.

async function sendJson(res: ServerResponse, status: number, value: unknown) {
  const out = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { "content-type": "application/json", "content-length": out.length });
  res.end(out);
}

async function startControl(targets: Record<string, Target>) {
  const proxies = new Map<string, Proxy>();
  const captured: Captured[] = [];
  const read: Record<string, number> = {};
  const refresh = () => {
    for (const [name, target] of Object.entries(targets)) {
      read[name] = collect(name, target.harness, captured, read[name] ?? 0);
    }
  };

  const control = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://control.invalid");
      const parts = url.pathname.split("/").filter(Boolean);
      if (req.method === "GET" && url.pathname === "/info") {
        return sendJson(res, 200, {
          write_keys: WRITE_KEYS,
          limits_max_batch_events: LIMITS_MAX_BATCH_EVENTS,
        });
      }
      if (req.method === "POST" && url.pathname === "/proxies") {
        const input = JSON.parse((await readAll(req)).toString("utf8") || "{}") as {
          target?: string;
          plan?: PlanStep[];
          path_pattern?: string;
          label?: string;
        };
        const targetName = input.target ?? "main";
        const target = targets[targetName];
        if (target === undefined) return sendJson(res, 400, { error: "unknown target" });
        const id = `p${proxies.size + 1}`;
        const proxy: Proxy = {
          id,
          target: targetName,
          server: createServer(),
          url: "",
          opened: Date.now(),
          plan: input.plan ?? [],
          pathPattern: input.path_pattern ? new RegExp(input.path_pattern) : null,
          requests: [],
        };
        proxy.server.on("request", (preq, pres) => {
          handleProxied(proxy, target, preq, pres).catch((error: unknown) => {
            console.error(`contract: proxy ${id} failed`, error);
            if (!pres.headersSent) pres.writeHead(502);
            pres.end();
          });
        });
        const port = await listen(proxy.server);
        proxy.url = `http://127.0.0.1:${port}`;
        proxy.opened = Date.now();
        proxies.set(id, proxy);
        return sendJson(res, 200, { id, url: proxy.url, opened: proxy.opened });
      }
      if (req.method === "GET" && parts[0] === "proxies" && parts[1] !== undefined) {
        const proxy = proxies.get(parts[1]);
        if (proxy === undefined) return sendJson(res, 404, { error: "unknown proxy" });
        return sendJson(res, 200, { id: proxy.id, opened: proxy.opened, requests: proxy.requests });
      }
      if (req.method === "GET" && url.pathname === "/captured") {
        // Give the runtime a moment to deliver log lines of requests that just finished.
        await new Promise((r) => setTimeout(r, 300));
        refresh();
        const since = Number(url.searchParams.get("since") ?? "0");
        return sendJson(res, 200, { next: captured.length, items: captured.slice(since) });
      }
      return sendJson(res, 404, { error: "not found" });
    } catch (error) {
      return sendJson(res, 500, { error: String(error) });
    }
  });
  const port = await listen(control);
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const proxy of proxies.values()) proxy.server.close();
      control.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------

function runSdk(sdk: string, controlUrl: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("uv", ["run", "--script", SDK_SCRIPTS[sdk] as string], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HAPSU_CONTRACT_CONTROL: controlUrl },
    });
    const prefix = (chunk: Buffer, stream: NodeJS.WriteStream) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line !== "") stream.write(`[${sdk}] ${line}\n`);
      }
    };
    child.stdout.on("data", (c: Buffer) => prefix(c, process.stdout));
    child.stderr.on("data", (c: Buffer) => prefix(c, process.stderr));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** Results and fixtures are committed: format them the way `pnpm lint` expects. */
function formatOutputs(): void {
  const repo = dirname(dirname(APP_DIR));
  // Only what this suite writes; existing fixtures are never touched.
  const paths = [join(CONTRACT_DIR, "results")];
  for (const protocol of ["segment", "posthog"]) {
    const dir = join(repo, "fixtures", protocol, "python");
    for (const entry of existsSync(dir) ? readdirSync(dir) : []) {
      if (entry.endsWith("-contract")) paths.push(join(dir, entry));
    }
  }
  const biome = spawnSync(
    join(repo, "node_modules", ".bin", "biome"),
    ["format", "--write", ...paths],
    {
      encoding: "utf8",
    },
  );
  if (biome.status !== 0) {
    console.error(`contract: could not format results and fixtures:\n${biome.stderr}`);
  }
}

async function main() {
  const requested = process.argv.slice(2).filter((a) => a !== "--");
  const sdks = requested.length === 0 ? Object.keys(SDK_SCRIPTS) : requested;
  for (const sdk of sdks) {
    if (!(sdk in SDK_SCRIPTS)) fail(`unknown SDK "${sdk}" (expected: segment, posthog)`);
  }
  preflight(sdks);

  const harnesses: Record<string, TestHarness> = {
    main: ingestHarness("main", {}),
    limits: ingestHarness("limits", { MAX_BATCH_EVENTS: String(LIMITS_MAX_BATCH_EVENTS) }),
  };
  let control: Awaited<ReturnType<typeof startControl>> | null = null;
  const shutdown = async () => {
    await control?.close();
    await Promise.allSettled(Object.values(harnesses).map((h) => h.close()));
  };
  process.on("SIGINT", () => {
    shutdown().finally(() => process.exit(130));
  });

  try {
    const targets: Record<string, Target> = {};
    for (const [name, harness] of Object.entries(harnesses)) {
      const { url } = await harness.listen();
      targets[name] = { harness, url };
      console.log(`contract: hapsu-ingest (${name}) listening on ${url.href}`);
    }
    control = await startControl(targets);
    const codes = await Promise.all(sdks.map((sdk) => runSdk(sdk, control?.url as string)));
    formatOutputs();
    const failed = sdks.filter((_, i) => codes[i] !== 0);
    if (failed.length > 0) {
      console.error(`\ncontract: FAILED for ${failed.join(", ")}`);
      process.exitCode = 1;
    } else {
      console.log(`\ncontract: passed for ${sdks.join(", ")}`);
    }
  } finally {
    await shutdown();
  }
}

await main();
