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
 * - Delegates every per-scenario HTTP/HTTPS proxy to `@hapsu/harness/recorder-proxy`
 *   (`createRecorderProxy`), which handles manifest classification, decoding, event counting,
 *   fail-closed key verification, planned faults, and stub/worker forwarding.
 * - Binds port 0 everywhere and writes outputs to a per-run scratch directory (`--out` or
 *   `os.tmpdir()`), so multiple runs execute concurrently on one machine without colliding.
 * - Generates a per-run self-signed localhost TLS cert for `transport: "https-required"`
 *   senders (or `--tls`), failing closed with `BLOCKED_ENV` if TLS is unavailable or disabled.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
  allCredentialValues,
  bytesToBase64,
  contractWriteKeysFromCredentials,
  type ProtocolHarness,
  type Sender,
} from "@hapsu/harness/core";
import credentials from "@hapsu/harness/credentials.json" with { type: "json" };
import { BUILTIN_PROTOCOLS } from "@hapsu/harness/protocols";
import {
  createRecorderProxy,
  type PlannedFaultStep,
  type RecorderProxyHandle,
  type RecorderUpstream,
} from "@hapsu/harness/recorder-proxy";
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
  readonly extraPythonPath?: string | undefined;
}

function normalizePep503Name(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

/**
 * Rewrites a PEP 723 inline-script dependency pin for `packageName` in a scratch copy of a
 * Python driver script without touching the committed file. Throws if the PEP 723 block or
 * target dependency cannot be found so a scratch run can never silently reuse the old pin.
 */
export function rewritePep723PackagePin(
  scriptSource: string,
  packageName: string,
  targetVersion: string,
): string {
  const trimmedVersion = targetVersion.trim();
  if (!trimmedVersion) {
    throw new Error("rewritePep723PackagePin requires a non-empty targetVersion");
  }
  const lines = scriptSource.split("\n");
  const startIdx = lines.findIndex((l) => /^#\s*\/\/\/\s*script\s*$/.test(l));
  if (startIdx === -1) {
    throw new Error("Missing PEP 723 `# /// script` header");
  }
  const endIdx = lines.findIndex((l, idx) => idx > startIdx && /^#\s*\/\/\/\s*$/.test(l));
  if (endIdx === -1) {
    throw new Error("Unterminated PEP 723 `# ///` header");
  }

  const wantedNorm = normalizePep503Name(packageName);
  let replaced = false;
  const specRe = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]+\])?(.*)$/;

  for (let i = startIdx + 1; i < endIdx; i++) {
    const line = lines[i] as string;
    if (!line.includes("dependencies") && !line.trimStart().startsWith('# "')) continue;
    lines[i] = line.replace(/"([^"]+)"/g, (full, inner: string) => {
      const m = specRe.exec(inner.trim());
      if (!m?.[1]) return full;
      if (normalizePep503Name(m[1]) !== wantedNorm) return full;
      replaced = true;
      const extras = m[2] ?? "";
      const nextSpec =
        trimmedVersion === "latest" ? `${m[1]}${extras}` : `${m[1]}${extras}==${trimmedVersion}`;
      return `"${nextSpec}"`;
    });
  }

  if (!replaced) {
    throw new Error(
      `PEP 723 header does not declare a dependency matching package "${packageName}"`,
    );
  }
  return lines.join("\n");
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
  readonly sender?: string | undefined;
  readonly mode: "payloads" | "faults";
  readonly upstream: "worker" | "stub";
  readonly outDir?: string | undefined;
  readonly sdkVersion?: string | undefined;
  readonly forceTls: boolean;
  readonly noTls: boolean;
  readonly writeCommittedResults: boolean;
}

export function parseContractArgs(argv: readonly string[]): ParsedContractArgs {
  const protocols: string[] = [];
  let sender: string | undefined;
  let mode: "payloads" | "faults" = "faults";
  let upstream: "worker" | "stub" = "worker";
  let outDir: string | undefined;
  let sdkVersion: string | undefined;
  let forceTls = false;
  let noTls = false;
  let writeCommittedResults = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") continue;
    if (arg === "--sender" || arg.startsWith("--sender=")) {
      const val = arg === "--sender" ? argv[++i] : arg.slice("--sender=".length);
      if (!val) fail("--sender requires a sender id");
      sender = val;
    } else if (arg === "--mode" || arg.startsWith("--mode=")) {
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
    } else if (arg === "--sdk-version" || arg.startsWith("--sdk-version=")) {
      const val = arg === "--sdk-version" ? argv[++i] : arg.slice("--sdk-version=".length);
      if (!val) fail("--sdk-version requires a version string");
      sdkVersion = val.trim();
    } else if (arg === "--tls") {
      forceTls = true;
    } else if (arg === "--no-tls") {
      noTls = true;
    } else if (arg === "--write-results") {
      writeCommittedResults = true;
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
    ...(sender ? { sender } : {}),
    mode,
    upstream,
    outDir,
    ...(sdkVersion ? { sdkVersion } : {}),
    forceTls,
    noTls,
    writeCommittedResults,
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

class ContractExitError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = "ContractExitError";
    this.exitCode = exitCode;
  }
}

function preflight(
  drivers: readonly PythonDriverEntry[],
  opts: ParsedContractArgs,
): LocalTlsMaterial | null {
  for (const d of drivers) {
    if (d.sender.transport === "https-required" && opts.noTls) {
      throw new ContractExitError(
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
      throw new ContractExitError(err instanceof Error ? err.message : String(err));
    }
  }

  const uv = spawnSync("uv", ["--version"], { encoding: "utf8" });
  if (uv.error || uv.status !== 0) {
    tls?.cleanup();
    throw new ContractExitError(
      "BLOCKED_ENV: `uv` was not found on PATH. The Python recorder runs each SDK in its own " +
        "uv environment. Install uv (https://docs.astral.sh/uv/) and run again.",
    );
  }
  for (const d of drivers) {
    console.log(`contract: preparing ${d.manifest.protocol} (${d.sender.id}) via uv sync --script`);
    const sync = spawnSync("uv", ["sync", "--script", d.scriptPath], { encoding: "utf8" });
    if (sync.status !== 0) {
      tls?.cleanup();
      throw new ContractExitError(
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
  answered_by: "plan" | "drop" | "worker" | "stub" | "upstream-error";
  status: number;
  response_headers: Record<string, string>;
  response_body: string;
}

interface Proxy {
  id: string;
  protocol: string;
  handle: RecorderProxyHandle;
  url: string;
  opened: number;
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

function buildWorkerUpstream(target: Target): RecorderUpstream {
  return {
    handle: async (req) => {
      const forward: Record<string, string> = { ...req.rawHeaders };
      delete forward.host;
      delete forward.connection;
      delete forward["content-length"];
      const queryPart = req.query ? `?${req.query}` : "";
      const upstream = await target.harness.fetch(new URL(req.path + queryPart, target.url), {
        method: req.method,
        headers: forward,
        ...(req.rawBody.length > 0 &&
          req.method !== "GET" &&
          req.method !== "HEAD" && { body: req.rawBody }),
      });
      const responseBody = await upstream.text();
      const responseHeaders: Record<string, string> = {};
      for (const name of KEPT_RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value !== null) responseHeaders[name] = value;
      }
      return {
        status: upstream.status,
        headers: responseHeaders,
        body: responseBody,
        answeredBy: "worker",
      };
    },
  };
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
  const manifestByProtocol = new Map<string, ProtocolHarness>();
  const defaultSenderByProtocol = new Map<string, Sender>();
  const senderByProtocolId = new Map<string, Sender>();
  for (const d of options.drivers) {
    if (!manifestByProtocol.has(d.manifest.protocol)) {
      manifestByProtocol.set(d.manifest.protocol, d.manifest);
    }
    if (!defaultSenderByProtocol.has(d.manifest.protocol)) {
      defaultSenderByProtocol.set(d.manifest.protocol, d.sender);
    }
    senderByProtocolId.set(`${d.manifest.protocol}:${d.sender.id}`, d.sender);
  }
  const resolveSender = (protocol: string | null, senderId: string | null): Sender | undefined => {
    if (!protocol) return undefined;
    if (senderId) return senderByProtocolId.get(`${protocol}:${senderId}`);
    return defaultSenderByProtocol.get(protocol);
  };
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
        const senderParam = url.searchParams.get("sender");
        const sender = resolveSender(protoParam, senderParam);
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
          ...(manifest
            ? {
                protocol: manifest.protocol,
                fake_keys: manifest.wire.fakeKeys,
                recorded_headers: [...(manifest.wire.recordedHeaders ?? [])],
              }
            : {}),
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
          sender?: string;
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
        const sender = resolveSender(protocol, input.sender ?? null);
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
        const ingestOnly = input.ingest_only_plan ?? true;
        const pathPattern = input.path_pattern ? new RegExp(input.path_pattern) : undefined;
        const initialPlan: PlannedFaultStep[] = (input.plan ?? []).map((step) => ({
          ...(step.status !== undefined ? { status: step.status } : {}),
          ...(step.headers !== undefined ? { headers: step.headers } : {}),
          body: step.body ?? { error: "contract_fault" },
          ...(step.action !== undefined ? { action: step.action } : {}),
          routes: ingestOnly ? "ingest" : "all",
          ...(pathPattern ? { pathPattern } : {}),
          times: step.times ?? 1,
        }));
        const requests: ProxyRequest[] = [];
        let opened = Date.now();
        const handle = await createRecorderProxy({
          manifests: [manifest],
          upstream: options.upstream === "stub" ? "stub" : buildWorkerUpstream(target as Target),
          extraAllowedKeys: allCredentialValues(credentials),
          initialPlan,
          ...(useTls && options.tls
            ? { tls: { key: options.tls.key, cert: options.tls.cert } }
            : {}),
          onRefusedKey: ({ method, path }) => {
            refusedKeyCount++;
            console.error(
              `contract: REFUSED non-fake key on ${protocol} ${method} ${path} (fail-closed; nothing recorded)`,
            );
          },
          onError: (err) => {
            console.error(`contract: proxy ${id} failed`, err);
          },
          onExchange: (ex) => {
            // Do not record upstream transport errors as valid Worker/stub exchanges (B2).
            if (ex.answeredBy === "upstream-error") return;
            const eventIds = ex.wireEvents
              .map((e) => e.id)
              .filter((eid): eid is string => typeof eid === "string");
            const answeredBy: ProxyRequest["answered_by"] =
              ex.answeredBy === "plan" ||
              ex.answeredBy === "drop" ||
              ex.answeredBy === "stub" ||
              ex.answeredBy === "worker"
                ? ex.answeredBy
                : "upstream-error";
            requests.push({
              seq: requests.length + 1,
              at: ex.startedAt,
              t_ms: ex.startedAt - opened,
              protocol,
              route_kind: ex.routeKind,
              method: ex.method,
              path: ex.path,
              query: ex.query,
              headers: { ...ex.rawHeaders },
              wire_bytes: ex.rawBody.length,
              body_base64: bytesToBase64(new Uint8Array(ex.rawBody)),
              body_text: ex.decoded.text,
              raw_body_base64:
                ex.rawHeaders["content-encoding"] === "gzip" ? ex.rawBody.toString("base64") : null,
              events: ex.routeKind === "ingest" ? ex.wireEvents.length : null,
              event_ids: eventIds,
              answered_by: answeredBy,
              status: ex.status,
              response_headers: { ...ex.responseHeaders },
              response_body: ex.responseBodyText,
            });
          },
        });
        opened = Date.now();
        const proxy: Proxy = {
          id,
          protocol,
          handle,
          url: handle.url,
          opened,
          requests,
        };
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
      await Promise.all([...proxies.values()].map((proxy) => proxy.handle.close()));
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
    const existingPythonPath = process.env.PYTHONPATH;
    const pythonPath = entry.extraPythonPath
      ? existingPythonPath
        ? `${entry.extraPythonPath}${delimiter}${existingPythonPath}`
        : entry.extraPythonPath
      : existingPythonPath;
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(pythonPath ? { PYTHONPATH: pythonPath } : {}),
      HAPSU_CONTRACT_CONTROL: controlUrl,
      HAPSU_CONTRACT_PROTOCOL: entry.manifest.protocol,
      HAPSU_CONTRACT_SENDER: entry.sender.id,
      HAPSU_CONTRACT_MODE: opts.mode,
      HAPSU_CONTRACT_UPSTREAM: opts.upstream,
      HAPSU_CONTRACT_OUT_DIR: outDir,
      ...(opts.writeCommittedResults ? { HAPSU_CONTRACT_WRITE_RESULTS: "1" } : {}),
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

export function selectPythonDrivers(
  allDrivers: readonly PythonDriverEntry[],
  opts: Pick<ParsedContractArgs, "protocols" | "sender">,
): readonly PythonDriverEntry[] {
  const firstByProtocol = new Map<string, PythonDriverEntry>();
  for (const d of allDrivers) {
    if (!firstByProtocol.has(d.manifest.protocol)) {
      firstByProtocol.set(d.manifest.protocol, d);
    }
  }
  if (opts.protocols.length === 0) {
    return opts.sender
      ? allDrivers.filter((d) => d.sender.id === opts.sender)
      : [...firstByProtocol.values()];
  }
  return opts.protocols.map((p) => {
    const entry = opts.sender
      ? allDrivers.find((d) => d.manifest.protocol === p && d.sender.id === opts.sender)
      : firstByProtocol.get(p);
    if (!entry) {
      throw new Error(
        `unknown protocol/sender "${p}${opts.sender ? `/${opts.sender}` : ""}" (registered python-uv drivers: ${allDrivers.map((d) => `${d.manifest.protocol}/${d.sender.id}`).join(", ")})`,
      );
    }
    return entry;
  });
}

async function main() {
  const opts = parseContractArgs(process.argv.slice(2));
  const allDrivers = discoverPythonDrivers();
  let selected: readonly PythonDriverEntry[];
  try {
    selected = selectPythonDrivers(allDrivers, opts);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  let scratchScriptDir: string | null = null;
  let tls: LocalTlsMaterial | null = null;
  let harnesses: Record<string, TestHarness> = {};
  let control: Awaited<ReturnType<typeof startControlServer>> | null = null;
  const shutdown = async () => {
    await control?.close();
    await Promise.allSettled(Object.values(harnesses).map((h) => h.close()));
    tls?.cleanup();
    if (scratchScriptDir) {
      rmSync(scratchScriptDir, { recursive: true, force: true });
      scratchScriptDir = null;
    }
  };
  const onSigInt = () => {
    shutdown().finally(() => process.exit(130));
  };
  process.on("SIGINT", onSigInt);

  try {
    if (opts.sdkVersion) {
      if (selected.length !== 1) {
        throw new ContractExitError(
          `--sdk-version requires exactly one selected driver (matched ${selected.length})`,
        );
      }
      const target = selected[0] as PythonDriverEntry;
      if (!target.sender.package) {
        throw new ContractExitError(
          `--sdk-version requires sender ${target.manifest.protocol}/${target.sender.id} to declare a package name`,
        );
      }
      const rewritten = rewritePep723PackagePin(
        readFileSync(target.scriptPath, "utf8"),
        target.sender.package,
        opts.sdkVersion,
      );
      scratchScriptDir = mkdtempSync(join(tmpdir(), "hapsu-contract-sdk-ver-"));
      const scratchScriptPath = join(scratchScriptDir, basename(target.scriptPath));
      writeFileSync(scratchScriptPath, rewritten, "utf8");
      selected = [
        {
          ...target,
          sender: { ...target.sender, version: opts.sdkVersion },
          scriptPath: scratchScriptPath,
          extraPythonPath: dirname(target.scriptPath),
        },
      ];
    }

    tls = preflight(selected, opts);
    const outDir = opts.outDir ?? mkdtempSync(join(tmpdir(), "hapsu-python-record-"));
    console.log(
      `contract: mode=${opts.mode} upstream=${opts.upstream} protocols=${selected.map((d) => d.manifest.protocol).join(",")} out=${outDir}`,
    );

    harnesses =
      opts.upstream === "worker"
        ? {
            main: ingestHarness("main", {}),
            limits: ingestHarness("limits", { MAX_BATCH_EVENTS: String(LIMITS_MAX_BATCH_EVENTS) }),
          }
        : {};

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
    if (opts.writeCommittedResults) {
      formatOutputs([join(CONTRACT_DIR, "results")]);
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
  } catch (err) {
    if (err instanceof ContractExitError) {
      console.error(`\ncontract: ${err.message}\n`);
      process.exitCode = err.exitCode;
    } else {
      throw err;
    }
  } finally {
    process.off("SIGINT", onSigInt);
    await shutdown();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
