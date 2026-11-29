/**
 * Where the recorder forwards SDK requests it does not answer itself.
 *
 * - `worker` (default): `hapsu-ingest` from apps/ingest/wrangler.jsonc, started locally the
 *   way the live contract suite starts it (apps/ingest/contract/run.ts): wrangler's
 *   `createTestHarness()`, a test `INGEST_WRITE_KEYS` secret with the sample app's fake keys,
 *   and both Pipelines bindings overridden by service bindings to
 *   apps/ingest/contract/capture/worker.ts, whose `send()` logs the records. That makes the rows
 *   the Worker produced for every recorded request observable without a Cloudflare account.
 * - an `http(s)://` base URL: plain forwarding, e.g. to `wrangler dev` or a staging Worker.
 *   No rows are observed then.
 *
 * Requests to the harness are serialized, so the log lines read after each one belong to it.
 */

import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { FAKE_KEYS } from "./lib.ts";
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

export const WRITE_KEYS: Record<string, string> = {
  [FAKE_KEYS.segment]: "rn_segment",
  [FAKE_KEYS.posthog]: "rn_posthog",
};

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

/** `console.log(object)` arrives `util.inspect`-formatted; see apps/ingest/contract/run.ts. */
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

export async function startWorkerUpstream(): Promise<Upstream> {
  // Resolved from the repository's root node_modules (pnpm install).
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
        // Log lines reach the harness shortly after the response; wait for the request line.
        const isIngest =
          /^\/(v1\/(b|batch|track|identify|screen|page|group|alias)|batch\/?|capture\/?)$/.test(
            req.path,
          );
        for (let waited = 0; waited <= 1000; waited += 50) {
          collect(observed);
          if (!isIngest || observed.request_log !== null) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        // One more short read for rows that trail the request line.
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
