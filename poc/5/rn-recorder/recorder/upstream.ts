/**
 * Where the RN recorder forwards SDK requests it does not answer with a planned fault (H2b, §8).
 *
 * - `worker` (default): local `hapsu-ingest` via wrangler `createTestHarness()`, bound with
 *   `harness/credentials.json` (`writeKeys`), observing rows and logs.
 * - `stub`: manifest-driven stub upstream (`findStubResponseFor(manifest.wire, ...)`) for recording
 *   protocols before an adapter exists.
 * - an `http(s)://` base URL: plain forwarding.
 */
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { findStubResponseFor, type RawRequest } from "../../../../harness/core/index.ts";
import credentials from "../../../../harness/credentials.json" with { type: "json" };
import { classifyRequest } from "./lib.ts";
import { REPO_DIR } from "./scenarios.ts";

export interface UpstreamRequest {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: Buffer;
}

export interface WorkerObservation {
  /** The Worker's `ingest.request` log line (no body, no key). */
  request_log: Record<string, unknown> | null;
  /** `ingest.send` line, when the Worker sent rows. */
  send_log: Record<string, unknown> | null;
  rows: Record<string, unknown>[];
  edges: Record<string, unknown>[];
}

export interface UpstreamResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  observed: WorkerObservation | null;
}

export interface Upstream {
  label: string;
  /** Project ID per fake key, for the results. */
  projects: Record<string, string>;
  forward(req: UpstreamRequest): Promise<UpstreamResponse>;
  close(): Promise<void>;
}

const APP_DIR = join(REPO_DIR, "apps", "ingest");
const CAPTURE_WORKER = join(APP_DIR, "contract", "capture", "worker.ts");
const KEPT_RESPONSE_HEADERS = ["content-type", "retry-after"];
const FORWARD_DROPPED = new Set(["host", "connection", "content-length", "transfer-encoding"]);

/** Single source of truth for write keys (`harness/credentials.json`, §6.1). */
export const WRITE_KEYS: Record<string, string> = { ...credentials.writeKeys };

function forwardHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (!FORWARD_DROPPED.has(k)) out[k] = v;
  return out;
}

function keptResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of KEPT_RESPONSE_HEADERS) {
    const value = headers.get(name);
    if (value !== null) out[name] = value;
  }
  return out;
}

function parseInspected(message: string): Record<string, unknown> | null {
  try {
    return runInNewContext(`(${message})`, Object.create(null), { timeout: 50 }) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/** Manifest-driven stub upstream (`--upstream stub`, §6.1 / §8). */
export function stubUpstream(): Upstream {
  return {
    label: "stub (manifest)",
    projects: { ...WRITE_KEYS },
    forward: async (req) => {
      const { manifest } = classifyRequest(req.method, req.path, req.query, req.headers);
      const rawReq: RawRequest = {
        method: req.method.toUpperCase(),
        path: req.path,
        query: req.query,
        headers: req.headers,
        body: req.body.length > 0 ? new Uint8Array(req.body) : null,
      };
      const stub = manifest ? findStubResponseFor(manifest.wire, rawReq) : undefined;
      if (!stub) {
        return {
          status: 404,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: "stub_unknown_route" }),
          observed: null,
        };
      }
      const body =
        stub.status === 204 || stub.body === null || stub.body === undefined
          ? ""
          : typeof stub.body === "string"
            ? stub.body
            : JSON.stringify(stub.body);
      return {
        status: stub.status,
        headers: { "content-type": "application/json", ...(stub.headers ?? {}) },
        body,
        observed: null,
      };
    },
    close: async () => {},
  };
}

export async function startWorkerUpstream(): Promise<Upstream> {
  const { createTestHarness } = await import("wrangler");
  const harness = createTestHarness({
    root: APP_DIR,
    workers: [
      {
        configPath: "./wrangler.jsonc",
        secrets: { INGEST_WRITE_KEYS: JSON.stringify(WRITE_KEYS) },
        bindingOverrides: { EVENTS_STREAM: "rn-rec-events", IDENTITY_EDGES_STREAM: "rn-rec-edges" },
      },
      {
        config: {
          name: "rn-rec-events",
          main: CAPTURE_WORKER,
          compatibility_date: "2026-11-01",
          vars: { STREAM: "events" },
        },
      },
      {
        config: {
          name: "rn-rec-edges",
          main: CAPTURE_WORKER,
          compatibility_date: "2026-11-01",
          vars: { STREAM: "identity_edges" },
        },
      },
    ],
  });
  const { url } = await harness.listen();
  const mutex = new Mutex();
  let read = 0;

  const collect = (into: WorkerObservation): void => {
    const logs = harness.getLogs();
    for (const log of logs.slice(read)) {
      const message = log.message;
      if (message.startsWith('{"msg":"contract.capture"')) {
        const line = JSON.parse(message) as { stream: string; records: Record<string, unknown>[] };
        (line.stream === "events" ? into.rows : into.edges).push(...line.records);
      } else if (/^\{\s*msg: 'ingest\.request'/.test(message)) {
        into.request_log = parseInspected(message);
      } else if (/^\{\s*msg: 'ingest\.send'/.test(message)) {
        into.send_log = parseInspected(message);
      }
    }
    read = logs.length;
  };

  return {
    label: `hapsu-ingest (local, ${url.href})`,
    projects: { ...WRITE_KEYS },
    forward: (req) =>
      mutex.run(async () => {
        const target = new URL(req.path + (req.query ? `?${req.query}` : ""), url);
        const res = await harness.fetch(target, {
          method: req.method,
          headers: { ...forwardHeaders(req.headers), "cf-connecting-ip": "192.0.2.10" },
          ...(req.body.length > 0 && req.method !== "GET" && { body: req.body }),
        });
        const body = await res.text();
        const observed: WorkerObservation = {
          request_log: null,
          send_log: null,
          rows: [],
          edges: [],
        };
        const isIngest =
          classifyRequest(req.method, req.path, req.query, req.headers).kind === "ingest";
        for (let waited = 0; waited <= 1000; waited += 50) {
          collect(observed);
          if (!isIngest || observed.request_log !== null) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        if (isIngest && res.status < 300) {
          await new Promise((r) => setTimeout(r, 50));
          collect(observed);
        }
        return {
          status: res.status,
          headers: keptResponseHeaders(res.headers),
          body,
          observed,
        };
      }),
    close: async () => {
      await harness.close();
    },
  };
}

export function urlUpstream(base: string): Upstream {
  const root = base.replace(/\/$/, "");
  return {
    label: root,
    projects: {},
    forward: async (req) => {
      const res = await fetch(`${root}${req.path}${req.query ? `?${req.query}` : ""}`, {
        method: req.method,
        headers: forwardHeaders(req.headers),
        ...(req.body.length > 0 && req.method !== "GET" && { body: req.body }),
      });
      return {
        status: res.status,
        headers: keptResponseHeaders(res.headers),
        body: await res.text(),
        observed: null,
      };
    },
    close: async () => {},
  };
}
