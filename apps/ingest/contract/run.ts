/**
 * Manifest-driven Python SDK recorder & live contract runner (H2a, design §8).
 *
 *   pnpm --filter @hapsu/ingest contract [protocol...] [--mode payloads|faults]
 *                                        [--upstream worker|stub] [--out DIR] [--tls]
 *
 * Zero hardcoded protocol names, write keys, or route regexes:
 * - Discovers every protocol manifest in `@hapsu/harness/protocols` with a `python-uv` sender
 *   and `driverScript`.
 * - Reads write keys and fault-injection keys from `harness/credentials.json`.
 * - Classifies, decodes, counts wire events, and enforces fail-closed key verification via
 *   `manifest.wire.{classify,decode,events,findKeys}` on every proxied request.
 * - Answers stub requests via `findStubResponse(manifest.wire, ...)` when `--upstream stub`.
 * - Binds port 0 everywhere and writes outputs to a per-run scratch directory (`--out` or
 *   `os.tmpdir()`), so multiple runs execute concurrently on one machine without colliding.
 * - Generates a per-run self-signed localhost TLS cert for `transport: "https-required"`
 *   senders (or `--tls`), failing closed with `BLOCKED_ENV` if TLS is unavailable or disabled.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
  allCredentialValues,
  bytesToBase64,
  contractWriteKeysFromCredentials,
  findStubResponse,
  type ProtocolHarness,
  type RawRequest,
  type Sender,
} from "@hapsu/harness/core";
import credentials from "@hapsu/harness/credentials.json" with { type: "json" };
import { BUILTIN_PROTOCOLS } from "@hapsu/harness/protocols";
import { createTestHarness, type TestHarness } from "wrangler";

const CONTRACT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = dirname(CONTRACT_DIR);
const REPO_ROOT = dirname(dirname(APP_DIR));

const LIMITS_MAX_BATCH_EVENTS = 5;
const KEPT_RESPONSE_HEADERS = ["content-type", "retry-after"];

export interface PythonDriverEntry {
  readonly manifest: ProtocolHarness;
  readonly sender: Sender;
  readonly scriptPath: string;
}

export function discoverPythonDrivers(
  manifests: readonly ProtocolHarness[] = BUILTIN_PROTOCOLS,
): readonly PythonDriverEntry[] {
  const entries: PythonDriverEntry[] = [];
  for (const manifest of manifests) {
    for (const sender of manifest.senders) {
      if (sender.runtime === "python-uv" && sender.driverScript) {
        entries.push({
          manifest,
          sender,
          scriptPath: resolve(REPO_ROOT, sender.driverScript),
        });
      }
    }
  }
  return entries;
}

export interface ParsedContractArgs {
  readonly protocols: readonly string[];
  readonly mode: "payloads" | "faults";
  readonly upstream: "worker" | "stub";
  readonly outDir?: string | undefined;
  readonly forceTls: boolean;
  readonly noTls: boolean;
  readonly writeCommittedResults: boolean;
  readonly writeLegacyFixtures: boolean;
}

export function parseContractArgs(argv: readonly string[]): ParsedContractArgs {
  const protocols: string[] = [];
  let mode: "payloads" | "faults" = "faults";
  let upstream: "worker" | "stub" = "worker";
  let outDir: string | undefined;
  let forceTls = false;
  let noTls = false;
  let writeCommittedResults = false;
  let writeLegacyFixtures = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") continue;
    if (arg === "--mode" || arg.startsWith("--mode=")) {
      const val = arg === "--mode" ? argv[++i] : arg.slice("--mode=".length);
      if (val !== "payloads" && val !== "faults") {
        fail(`invalid --mode "${val ?? ""}" (expected: payloads | faults)`);
      }
      mode = val;
    } else if (arg === "--upstream" || arg.startsWith("--upstream=")) {
      const val = arg === "--upstream" ? argv[++i] : arg.slice("--upstream=".length);
      if (val !== "worker" && val !== "stub") {
        fail(`invalid --upstream "${val ?? ""}" (expected: worker | stub)`);
      }
      upstream = val;
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const val = arg === "--out" ? argv[++i] : arg.slice("--out=".length);
      if (!val) fail("--out requires a directory path");
      outDir = resolve(val);
    } else if (arg === "--tls") {
      forceTls = true;
    } else if (arg === "--no-tls") {
      noTls = true;
    } else if (arg === "--write-results") {
      writeCommittedResults = true;
    } else if (arg === "--write-legacy-fixtures") {
      writeLegacyFixtures = true;
    } else if (arg.startsWith("-")) {
      fail(`unknown option "${arg}"`);
    } else {
      protocols.push(arg);
    }
  }

  if (forceTls && noTls) {
    fail("conflicting options: --tls and --no-tls cannot be used together");
  }

  return {
    protocols,
    mode,
    upstream,
    outDir,
    forceTls,
    noTls,
    writeCommittedResults,
    writeLegacyFixtures,
  };
}

function fail(message: string): never {
  console.error(`\ncontract: ${message}\n`);
  process.exit(2);
}

// ---------------------------------------------------------------------------------------------
// Per-run self-signed localhost TLS cert (for `transport: "https-required"` senders, §8).

export interface LocalTlsMaterial {
  readonly dir: string;
  readonly keyPath: string;
  readonly certPath: string;
  readonly key: Buffer;
  readonly cert: Buffer;
  cleanup(): void;
}

export function createLocalTlsCert(): LocalTlsMaterial {
  const dir = mkdtempSync(join(tmpdir(), "hapsu-contract-tls-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  const res = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { encoding: "utf8" },
  );
  if (res.error || res.status !== 0 || !existsSync(keyPath) || !existsSync(certPath)) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(
      `BLOCKED_ENV: openssl failed to generate a per-run localhost TLS certificate (${res.error?.message ?? res.stderr?.trim() ?? `exit ${res.status}`})`,
    );
  }
  return {
    dir,
    keyPath,
    certPath,
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// ---------------------------------------------------------------------------------------------
// Preflight: uv, TLS enforcement, and SDK environments.

function preflight(
  drivers: readonly PythonDriverEntry[],
  opts: ParsedContractArgs,
): LocalTlsMaterial | null {
  for (const d of drivers) {
    if (d.sender.transport === "https-required" && opts.noTls) {
      fail(
        `BLOCKED_ENV: sender ${d.manifest.protocol}/${d.sender.id} has transport="https-required" and cannot run over plain http (--no-tls).`,
      );
    }
  }

  let tls: LocalTlsMaterial | null = null;
  const needsTls = opts.forceTls || drivers.some((d) => d.sender.transport === "https-required");
  if (needsTls) {
    try {
      tls = createLocalTlsCert();
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }

  const uv = spawnSync("uv", ["--version"], { encoding: "utf8" });
  if (uv.error || uv.status !== 0) {
    tls?.cleanup();
    fail(
      "BLOCKED_ENV: `uv` was not found on PATH. The Python recorder runs each SDK in its own " +
        "uv environment. Install uv (https://docs.astral.sh/uv/) and run again.",
    );
  }
  for (const d of drivers) {
    console.log(`contract: preparing ${d.manifest.protocol} (${d.sender.id}) via uv sync --script`);
    const sync = spawnSync("uv", ["sync", "--script", d.scriptPath], { encoding: "utf8" });
    if (sync.status !== 0) {
      tls?.cleanup();
      fail(
        `could not install pinned SDK for ${d.manifest.protocol}/${d.sender.id} with uv. ` +
          `The first run needs network access to PyPI (later runs use uv's cache).\n\n${sync.stderr.trim()}`,
      );
    }
  }
  return tls;
}

// ---------------------------------------------------------------------------------------------
// Local Worker targets (only started when `--upstream worker`).

const CONTRACT_CREDS = contractWriteKeysFromCredentials(credentials);
const WRITE_KEYS: Readonly<Record<string, string>> = CONTRACT_CREDS.writeKeys;
const FAIL_PROJECTS = CONTRACT_CREDS.failProjects.join(",");
const FAIL_ONCE_PROJECTS = CONTRACT_CREDS.failOnceProjects.join(",");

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
  at: number;
  kind: "row" | "request" | "send";
  stream?: string;
  value: unknown;
}

function parseInspected(message: string): unknown {
  return runInNewContext(`(${message})`, Object.create(null), { timeout: 50 });
}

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
// Manifest-driven scenario proxies.

export interface PlanStep {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  times?: number;
  action?: "answer" | "drop";
}

export interface ProxyRequest {
  seq: number;
  at: number;
  t_ms: number;
  protocol: string;
  route_kind: "ingest" | "aux" | "unknown";
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  wire_bytes: number;
  body_base64: string;
  body_text: string | null;
  raw_body_base64: string | null;
  events: number | null;
  event_ids: string[];
  answered_by: "plan" | "drop" | "worker" | "stub";
  status: number;
  response_headers: Record<string, string>;
  response_body: string;
}

interface Proxy {
  id: string;
  protocol: string;
  manifest: ProtocolHarness;
  target: string;
  server: Server;
  url: string;
  opened: number;
  plan: PlanStep[];
  ingestOnlyPlan: boolean;
  pathPattern: RegExp | null;
  requests: ProxyRequest[];
}

function readAll(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function takeStep(
  proxy: Proxy,
  path: string,
  routeKind: "ingest" | "aux" | "unknown",
): PlanStep | null {
  if (proxy.ingestOnlyPlan && routeKind !== "ingest") return null;
  if (proxy.pathPattern !== null && !proxy.pathPattern.test(path)) return null;
  for (const step of proxy.plan) {
    const times = step.times ?? 1;
    if (times === 0) continue;
    if (times > 0) step.times = times - 1;
    return step;
  }
  return null;
}

function buildAllowedFakeKeys(manifest: ProtocolHarness): Set<string> {
  const allowed = new Set<string>(allCredentialValues(credentials));
  for (const v of Object.values(manifest.wire.fakeKeys)) {
    if (v.length > 0) allowed.add(v);
  }
  return allowed;
}

async function handleProxied(
  proxy: Proxy,
  upstreamMode: "worker" | "stub",
  target: Target | undefined,
  onRefusedKey: () => void,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const raw = await readAll(req);
  const at = Date.now();
  const url = new URL(req.url ?? "/", "http://proxy.invalid");
  const method = (req.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers[k.toLowerCase()] = v;
    else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
  }

  const rawReq: RawRequest = {
    method,
    path: url.pathname,
    query: url.search.replace(/^\?/, ""),
    headers,
    body: raw.length > 0 ? new Uint8Array(raw) : null,
  };

  const classification = proxy.manifest.wire.classify(rawReq);
  const decoded = await proxy.manifest.wire.decode(rawReq);
  const wireEvents =
    classification.kind === "ingest" ? proxy.manifest.wire.events(decoded, rawReq) : [];

  // Fail-closed key check (§6.1): refuse to forward or record any real/unlisted credential.
  const allowedKeys = buildAllowedFakeKeys(proxy.manifest);
  const foundKeys = proxy.manifest.wire.findKeys(decoded, rawReq);
  const unknownKeys = foundKeys.filter((k) => !allowedKeys.has(k));
  if (unknownKeys.length > 0) {
    onRefusedKey();
    console.error(
      `contract: REFUSED non-fake key on ${proxy.protocol} ${method} ${url.pathname} (fail-closed; nothing recorded)`,
    );
    const body = JSON.stringify({
      error: "refused_non_fake_key",
      detail:
        "Recorder refused request carrying a key not listed in manifest fakeKeys / harness/credentials.json.",
    });
    res.writeHead(403, {
      "content-type": "application/json",
      "content-length": String(body.length),
    });
    res.end(body);
    return;
  }

  const step = takeStep(proxy, url.pathname, classification.kind);
  let status: number;
  let responseHeaders: Record<string, string>;
  let responseBody: string;
  let answeredBy: ProxyRequest["answered_by"];

  if (step !== null && step.action === "drop") {
    answeredBy = "drop";
    status = 0;
    responseHeaders = {};
    responseBody = "";
  } else if (step !== null && step.status !== undefined) {
    answeredBy = "plan";
    status = step.status;
    responseHeaders = { "content-type": "application/json", ...step.headers };
    responseBody = JSON.stringify(step.body ?? { error: "contract_fault" });
  } else if (upstreamMode === "stub") {
    answeredBy = "stub";
    const stub = findStubResponse(proxy.manifest.wire, method, url.pathname);
    if (stub) {
      status = stub.status;
      responseHeaders = { "content-type": "application/json", ...(stub.headers ?? {}) };
      responseBody =
        stub.status === 204
          ? ""
          : typeof stub.body === "string"
            ? stub.body
            : JSON.stringify(stub.body);
    } else {
      status = 404;
      responseHeaders = { "content-type": "application/json" };
      responseBody = JSON.stringify({ error: "stub_unknown_route" });
    }
  } else {
    if (!target) {
      throw new Error(`No Worker target "${proxy.target}" available`);
    }
    answeredBy = "worker";
    const forward: Record<string, string> = { ...headers };
    delete forward.host;
    delete forward.connection;
    delete forward["content-length"];
    const upstream = await target.harness.fetch(new URL(url.pathname + url.search, target.url), {
      method,
      headers: forward,
      ...(raw.length > 0 && method !== "GET" && method !== "HEAD" && { body: raw }),
    });
    status = upstream.status;
    responseBody = await upstream.text();
    responseHeaders = {};
    for (const name of KEPT_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders[name] = value;
    }
  }

  const eventIds = wireEvents.map((e) => e.id).filter((id): id is string => typeof id === "string");
  proxy.requests.push({
    seq: proxy.requests.length + 1,
    at,
    t_ms: at - proxy.opened,
    protocol: proxy.protocol,
    route_kind: classification.kind,
    method,
    path: url.pathname,
    query: url.search.replace(/^\?/, ""),
    headers,
    wire_bytes: raw.length,
    body_base64: bytesToBase64(new Uint8Array(raw)),
    body_text: decoded.text,
    raw_body_base64: headers["content-encoding"] === "gzip" ? raw.toString("base64") : null,
    events: classification.kind === "ingest" ? wireEvents.length : null,
    event_ids: eventIds,
    answered_by: answeredBy,
    status,
    response_headers: responseHeaders,
    response_body: responseBody,
  });

  if (answeredBy === "drop") {
    req.socket.destroy();
    return;
  }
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

function sendJson(res: ServerResponse, status: number, value: unknown) {
  const out = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { "content-type": "application/json", "content-length": out.length });
  res.end(out);
}

export async function startControlServer(options: {
  readonly drivers: readonly PythonDriverEntry[];
  readonly targets: Readonly<Record<string, Target>>;
  readonly mode: "payloads" | "faults";
  readonly upstream: "worker" | "stub";
  readonly outDir: string;
  readonly tls: LocalTlsMaterial | null;
}) {
  const manifestByProtocol = new Map(options.drivers.map((d) => [d.manifest.protocol, d.manifest]));
  const senderByProtocol = new Map(options.drivers.map((d) => [d.manifest.protocol, d.sender]));
  const proxies = new Map<string, Proxy>();
  const captured: Captured[] = [];
  const read: Record<string, number> = {};
  let refusedKeyCount = 0;
  const refresh = () => {
    for (const [name, target] of Object.entries(options.targets)) {
      read[name] = collect(name, target.harness, captured, read[name] ?? 0);
    }
  };

  const control = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://control.invalid");
      const parts = url.pathname.split("/").filter(Boolean);
      if (req.method === "GET" && url.pathname === "/info") {
        const protoParam = url.searchParams.get("protocol");
        const sender = protoParam ? senderByProtocol.get(protoParam) : undefined;
        const manifest = protoParam ? manifestByProtocol.get(protoParam) : undefined;
        return sendJson(res, 200, {
          mode: options.mode,
          upstream: options.upstream,
          out_dir: options.outDir,
          write_keys: WRITE_KEYS,
          fault_keys: credentials.contractFaultKeys ?? {},
          revoked_keys: credentials.revokedTestKeys ?? {},
          limits_max_batch_events: LIMITS_MAX_BATCH_EVENTS,
          ca_cert_path: options.tls?.certPath ?? null,
          ...(manifest ? { protocol: manifest.protocol, fake_keys: manifest.wire.fakeKeys } : {}),
          ...(sender
            ? {
                sender: {
                  id: sender.id,
                  package: sender.package,
                  version: sender.version,
                  transport: sender.transport,
                  class: sender.class,
                },
              }
            : {}),
        });
      }
      if (req.method === "POST" && url.pathname === "/proxies") {
        const input = JSON.parse((await readAll(req)).toString("utf8") || "{}") as {
          protocol?: string;
          target?: string;
          plan?: PlanStep[];
          ingest_only_plan?: boolean;
          path_pattern?: string;
          tls?: boolean;
        };
        const protocol = input.protocol ?? options.drivers[0]?.manifest.protocol;
        const manifest = protocol ? manifestByProtocol.get(protocol) : undefined;
        if (!protocol || !manifest) {
          return sendJson(res, 400, { error: `unknown protocol "${protocol ?? ""}"` });
        }
        const sender = senderByProtocol.get(protocol);
        if (sender?.transport === "https-required" && input.tls === false) {
          return sendJson(res, 400, {
            error: `BLOCKED_ENV: sender ${protocol}/${sender.id} requires HTTPS`,
          });
        }
        const useTls =
          input.tls === true ||
          (input.tls !== false && (options.tls !== null || sender?.transport === "https-required"));
        if (useTls && !options.tls) {
          return sendJson(res, 500, {
            error: "BLOCKED_ENV: TLS requested but no certificate was initialized",
          });
        }

        const targetName = input.target ?? "main";
        const target = options.targets[targetName];
        if (options.upstream === "worker" && target === undefined) {
          return sendJson(res, 400, { error: "unknown target" });
        }

        const id = `p${proxies.size + 1}`;
        const server: Server = useTls
          ? createHttpsServer({
              key: options.tls?.key,
              cert: options.tls?.cert,
            })
          : createServer();
        const proxy: Proxy = {
          id,
          protocol,
          manifest,
          target: targetName,
          server,
          url: "",
          opened: Date.now(),
          plan: input.plan ?? [],
          ingestOnlyPlan: input.ingest_only_plan ?? true,
          pathPattern: input.path_pattern ? new RegExp(input.path_pattern) : null,
          requests: [],
        };
        proxy.server.on("request", (preq, pres) => {
          handleProxied(
            proxy,
            options.upstream,
            target,
            () => {
              refusedKeyCount++;
            },
            preq,
            pres,
          ).catch((error: unknown) => {
            console.error(`contract: proxy ${id} failed`, error);
            if (!pres.headersSent) pres.writeHead(502);
            pres.end();
          });
        });
        const port = await listen(proxy.server);
        proxy.url = `${useTls ? "https" : "http"}://127.0.0.1:${port}`;
        proxy.opened = Date.now();
        proxies.set(id, proxy);
        return sendJson(res, 200, { id, url: proxy.url, opened: proxy.opened, tls: useTls });
      }
      if (req.method === "GET" && parts[0] === "proxies" && parts[1] !== undefined) {
        const proxy = proxies.get(parts[1]);
        if (proxy === undefined) return sendJson(res, 404, { error: "unknown proxy" });
        return sendJson(res, 200, { id: proxy.id, opened: proxy.opened, requests: proxy.requests });
      }
      if (req.method === "GET" && url.pathname === "/captured") {
        if (options.upstream === "worker") {
          await new Promise((r) => setTimeout(r, 300));
          refresh();
        }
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
    getRefusedKeyCount: () => refusedKeyCount,
    close: async () => {
      for (const proxy of proxies.values()) proxy.server.close();
      control.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------

function runSdkDriver(
  entry: PythonDriverEntry,
  controlUrl: string,
  opts: ParsedContractArgs,
  outDir: string,
  tls: LocalTlsMaterial | null,
): Promise<number> {
  return new Promise((resolvePromise) => {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HAPSU_CONTRACT_CONTROL: controlUrl,
      HAPSU_CONTRACT_PROTOCOL: entry.manifest.protocol,
      HAPSU_CONTRACT_MODE: opts.mode,
      HAPSU_CONTRACT_UPSTREAM: opts.upstream,
      HAPSU_CONTRACT_OUT_DIR: outDir,
      ...(opts.writeCommittedResults ? { HAPSU_CONTRACT_WRITE_RESULTS: "1" } : {}),
      ...(opts.writeLegacyFixtures ? { HAPSU_CONTRACT_WRITE_LEGACY_FIXTURES: "1" } : {}),
      ...(tls
        ? {
            HAPSU_CONTRACT_CA_CERT: tls.certPath,
            REQUESTS_CA_BUNDLE: tls.certPath,
            SSL_CERT_FILE: tls.certPath,
          }
        : {}),
    };
    const child = spawn("uv", ["run", "--script", entry.scriptPath], {
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });
    const prefix = (chunk: Buffer, stream: NodeJS.WriteStream) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line !== "") stream.write(`[${entry.manifest.protocol}] ${line}\n`);
      }
    };
    child.stdout.on("data", (c: Buffer) => prefix(c, process.stdout));
    child.stderr.on("data", (c: Buffer) => prefix(c, process.stderr));
    child.on("close", (code) => resolvePromise(code ?? 1));
  });
}

function formatOutputs(paths: readonly string[]): void {
  const existing = paths.filter((p) => existsSync(p));
  if (existing.length === 0) return;
  const biome = spawnSync(
    join(REPO_ROOT, "node_modules", ".bin", "biome"),
    ["format", "--write", ...existing],
    { encoding: "utf8" },
  );
  if (biome.status !== 0) {
    console.error(`contract: could not format outputs:\n${biome.stderr}`);
  }
}

async function main() {
  const opts = parseContractArgs(process.argv.slice(2));
  const allDrivers = discoverPythonDrivers();
  const byProtocol = new Map(allDrivers.map((d) => [d.manifest.protocol, d]));
  const selected =
    opts.protocols.length === 0
      ? allDrivers
      : opts.protocols.map((p) => {
          const entry = byProtocol.get(p);
          if (!entry) {
            fail(
              `unknown protocol "${p}" (registered python-uv manifests: ${[...byProtocol.keys()].join(", ")})`,
            );
          }
          return entry;
        });

  const tls = preflight(selected, opts);
  const outDir = opts.outDir ?? mkdtempSync(join(tmpdir(), "hapsu-python-record-"));
  console.log(
    `contract: mode=${opts.mode} upstream=${opts.upstream} protocols=${selected.map((d) => d.manifest.protocol).join(",")} out=${outDir}`,
  );

  const harnesses: Record<string, TestHarness> =
    opts.upstream === "worker"
      ? {
          main: ingestHarness("main", {}),
          limits: ingestHarness("limits", { MAX_BATCH_EVENTS: String(LIMITS_MAX_BATCH_EVENTS) }),
        }
      : {};

  let control: Awaited<ReturnType<typeof startControlServer>> | null = null;
  const shutdown = async () => {
    await control?.close();
    await Promise.allSettled(Object.values(harnesses).map((h) => h.close()));
    tls?.cleanup();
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
    control = await startControlServer({
      drivers: selected,
      targets,
      mode: opts.mode,
      upstream: opts.upstream,
      outDir,
      tls,
    });
    const codes = await Promise.all(
      selected.map((entry) => runSdkDriver(entry, control?.url as string, opts, outDir, tls)),
    );
    if (opts.writeCommittedResults || opts.writeLegacyFixtures) {
      const toFormat: string[] = [];
      if (opts.writeCommittedResults) toFormat.push(join(CONTRACT_DIR, "results"));
      if (opts.writeLegacyFixtures) {
        for (const d of selected) {
          toFormat.push(join(REPO_ROOT, "fixtures", d.manifest.protocol, d.sender.id));
        }
      }
      formatOutputs(toFormat);
    }
    const failed = selected.filter((_, i) => codes[i] !== 0).map((d) => d.manifest.protocol);
    const refusedKeys = control.getRefusedKeyCount();
    if (refusedKeys > 0) {
      console.error(
        `\ncontract: FAILED — refused ${refusedKeys} request(s) carrying a non-fake key (fail-closed §6.1)`,
      );
      process.exitCode = 1;
    } else if (failed.length > 0) {
      console.error(`\ncontract: FAILED for ${failed.join(", ")}`);
      process.exitCode = 1;
    } else {
      console.log(
        `\ncontract: passed for ${selected.map((d) => d.manifest.protocol).join(", ")} (scratch outputs in ${outDir})`,
      );
    }
  } finally {
    await shutdown();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
