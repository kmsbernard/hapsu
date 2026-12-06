// Shared manifest-driven HTTP/HTTPS recorder proxy & Format 2 fixture writer (H4, design §5, §8).
// ZERO hardcoded protocol, vendor, or SDK names — all classification, decoding, key checking,
// header allowlisting, and stub responses come strictly from `ProtocolHarness`.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import {
  bytesToBase64,
  type Format2FixtureFile,
  findStubResponse,
  type ProtocolHarness,
  type RawRequest,
  type Sender,
} from "../core/index.ts";

/** Allowlisted headers persisted in Format 2 fixtures (never cookies or personal auth outside fake keys, §7.1). */
export const DEFAULT_RECORDED_HEADER_ALLOWLIST = new Set([
  "authorization",
  "content-type",
  "content-encoding",
  "user-agent",
  "origin",
  "access-control-request-method",
  "access-control-request-headers",
]);

export interface PlannedFaultStep {
  readonly status?: number | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
  readonly action?: "respond" | "drop" | undefined;
  readonly routes?: "ingest" | "all" | undefined;
  times: number;
}

export interface RecordedProxyExchange {
  readonly seq: number;
  readonly protocol: string | null;
  readonly routeKind: "ingest" | "aux" | "unknown";
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly answeredBy: "plan" | "stub" | "forward";
  readonly fixturePath: string | null;
}

export interface RecorderProxyOptions {
  readonly manifests: readonly ProtocolHarness[];
  readonly defaultSender?: Sender | undefined;
  readonly outDir?: string | undefined;
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly scenario?: string | undefined;
  readonly upstream: "stub" | { readonly forwardUrl: string };
  readonly tls?: { readonly key: string | Buffer; readonly cert: string | Buffer } | undefined;
  readonly allowAnyKey?: boolean | undefined;
  readonly initialPlan?: readonly PlannedFaultStep[] | undefined;
}

export interface RecorderProxyHandle {
  readonly port: number;
  readonly url: string;
  readonly outDir: string | null;
  readonly recordedFiles: readonly string[];
  readonly exchanges: readonly RecordedProxyExchange[];
  getRefusedKeyCount(): number;
  setPlan(steps: readonly PlannedFaultStep[]): void;
  close(): Promise<void>;
}

export function filterRecordedHeaders(
  raw: http.IncomingHttpHeaders,
  extraAllowed?: readonly string[],
): Record<string, string> {
  const allowed =
    extraAllowed && extraAllowed.length > 0
      ? new Set([...DEFAULT_RECORDED_HEADER_ALLOWLIST, ...extraAllowed.map((h) => h.toLowerCase())])
      : DEFAULT_RECORDED_HEADER_ALLOWLIST;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const lower = k.toLowerCase();
    if (!allowed.has(lower)) continue;
    if (typeof v === "string") out[lower] = v;
    else if (Array.isArray(v)) out[lower] = v.join(", ");
  }
  return out;
}

function takeFault(
  plan: PlannedFaultStep[],
  routeKind: "ingest" | "aux" | "unknown",
): PlannedFaultStep | null {
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    if (!step || step.times <= 0) continue;
    const scope = step.routes ?? "ingest";
    if (scope === "ingest" && routeKind !== "ingest") continue;
    step.times--;
    if (step.times <= 0) plan.splice(i, 1);
    return step;
  }
  return null;
}

/**
 * Starts one unified manifest-driven recorder proxy (HTTP or HTTPS, port 0 by default)
 * supporting stub or forwarded upstreams, planned fault injection, fail-closed key guards,
 * unknown-request capture, and Format 2 fixture persistence (§5, §6.1, §8).
 */
export async function createRecorderProxy(
  options: RecorderProxyOptions,
): Promise<RecorderProxyHandle> {
  if (options.outDir) {
    fs.mkdirSync(options.outDir, { recursive: true });
  }
  const host = options.host ?? "127.0.0.1";
  const recordedFiles: string[] = [];
  const exchanges: RecordedProxyExchange[] = [];
  const plan: PlannedFaultStep[] = (options.initialPlan ?? []).map((s) => ({ ...s }));
  let refusedKeyCount = 0;
  let seq = 0;

  const allowedFakeKeys = new Set<string>();
  const extraAllowedHeaders: string[] = [];
  for (const m of options.manifests) {
    for (const k of Object.values(m.wire.fakeKeys)) allowedFakeKeys.add(k);
    for (const h of m.wire.recordedHeaders ?? []) extraAllowedHeaders.push(h);
  }

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const rawBody = Buffer.concat(chunks);
    const parsedUrl = new URL(req.url ?? "/", `http://${host}`);
    const method = (req.method ?? "POST").toUpperCase();
    const headers = filterRecordedHeaders(req.headers, extraAllowedHeaders);

    const rawReq: RawRequest = {
      method,
      path: parsedUrl.pathname,
      query: parsedUrl.search.startsWith("?") ? parsedUrl.search.slice(1) : "",
      headers,
      body: rawBody.length > 0 ? new Uint8Array(rawBody) : null,
    };

    let matchedManifest: ProtocolHarness | null = null;
    let routeKind: "ingest" | "aux" | "unknown" = "unknown";
    let classifiedSenderId: string | undefined;

    for (const manifest of options.manifests) {
      const cls = manifest.wire.classify(rawReq);
      if (cls.kind !== "unknown") {
        matchedManifest = manifest;
        routeKind = cls.kind;
        classifiedSenderId = cls.sender;
        break;
      }
    }

    const activeManifest = matchedManifest ?? options.manifests[0] ?? null;
    const decoded = activeManifest
      ? await activeManifest.wire.decode(rawReq)
      : { text: rawBody.length > 0 ? rawBody.toString("utf8") : null, json: null };

    // Fail-closed key check across all registered manifests (§6.1).
    if (!options.allowAnyKey) {
      const foundKeys = new Set<string>();
      for (const m of options.manifests) {
        const d = m === activeManifest ? decoded : await m.wire.decode(rawReq);
        for (const k of m.wire.findKeys(d, rawReq)) {
          if (k) foundKeys.add(k);
        }
      }
      const unknownKeys = [...foundKeys].filter((k) => !allowedFakeKeys.has(k));
      if (unknownKeys.length > 0) {
        refusedKeyCount++;
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "refused_non_fake_key",
            detail:
              "Recorder refused to write a request carrying a key not listed in manifest fakeKeys.",
          }),
        );
        return;
      }
    }

    // Apply planned fault step if active for this route kind.
    const fault = takeFault(plan, routeKind);
    let respStatus = 200;
    let respHeaders: Record<string, string> = { "content-type": "application/json" };
    let respBody: unknown = { ok: true };
    let answeredBy: "plan" | "stub" | "forward" = "stub";

    if (fault) {
      answeredBy = "plan";
      if (fault.action === "drop") {
        seq++;
        exchanges.push({
          seq,
          protocol: matchedManifest?.protocol ?? null,
          routeKind,
          method,
          path: rawReq.path,
          status: 0,
          answeredBy: "plan",
          fixturePath: null,
        });
        req.socket.destroy();
        return;
      }
      respStatus = fault.status ?? 503;
      respHeaders = { "content-type": "application/json", ...(fault.headers ?? {}) };
      respBody = fault.body ?? { error: "planned_fault", status: respStatus };
    } else if (options.upstream === "stub") {
      answeredBy = "stub";
      const stub = (activeManifest
        ? findStubResponse(activeManifest.wire, method, rawReq.path)
        : null) ?? {
        status: routeKind === "unknown" ? 404 : 200,
        body: routeKind === "unknown" ? { error: "unknown_route" } : { ok: true },
      };
      respStatus = stub.status;
      respHeaders = { "content-type": "application/json", ...(stub.headers ?? {}) };
      respBody = stub.body;
    } else {
      answeredBy = "forward";
      const base = options.upstream.forwardUrl.replace(/\/$/, "");
      const targetUrl = `${base}${rawReq.path}${rawReq.query ? `?${rawReq.query}` : ""}`;
      const fwdRes = await fetch(targetUrl, {
        method,
        headers,
        ...(rawBody.length > 0 ? { body: rawBody } : {}),
      });
      respStatus = fwdRes.status;
      const ct = fwdRes.headers.get("content-type") ?? "application/json";
      respHeaders = { "content-type": ct };
      const text = await fwdRes.text();
      try {
        respBody = text ? JSON.parse(text) : null;
      } catch {
        respBody = text;
      }
    }

    seq++;
    let fixturePath: string | null = null;
    if (options.outDir) {
      const sender = options.defaultSender ??
        (classifiedSenderId
          ? activeManifest?.senders.find((s) => s.id === classifiedSenderId)
          : undefined) ??
        activeManifest?.senders[0] ?? { id: "unknown", version: "0.0.0" };
      const scenario =
        options.scenario ?? (routeKind === "unknown" ? "unknown" : "recorded-delivery");
      const fixture: Format2FixtureFile = {
        format: 2,
        scenario,
        seq,
        origin: "recorded",
        upstream: options.upstream === "stub" ? "stub" : "worker",
        sender: { id: sender.id, version: sender.version },
        received_at: new Date().toISOString(),
        client_ip: "192.0.2.10",
        request: {
          method,
          path: rawReq.path,
          query: rawReq.query,
          headers,
          body_base64: bytesToBase64(new Uint8Array(rawBody)),
          body_text: decoded.text,
        },
        response: {
          status: respStatus,
          ...(Object.keys(respHeaders).length > 0 ? { headers: respHeaders } : {}),
          body: respBody,
        },
      };
      const fileName = `${scenario}-${String(seq).padStart(2, "0")}.json`;
      fixturePath = path.join(options.outDir, fileName);
      fs.writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
      recordedFiles.push(fixturePath);
    }

    exchanges.push({
      seq,
      protocol: matchedManifest?.protocol ?? null,
      routeKind,
      method,
      path: rawReq.path,
      status: respStatus,
      answeredBy,
      fixturePath,
    });

    res.writeHead(respStatus, respHeaders);
    if (respStatus === 204 || respBody === null || respBody === undefined) {
      res.end();
    } else if (typeof respBody === "string") {
      res.end(respBody);
    } else {
      res.end(JSON.stringify(respBody));
    }
  };

  const server = options.tls
    ? https.createServer({ key: options.tls.key, cert: options.tls.cert }, handler)
    : http.createServer(handler);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind recorder proxy TCP port");
  }
  const scheme = options.tls ? "https" : "http";

  return {
    port: addr.port,
    url: `${scheme}://${host}:${addr.port}`,
    outDir: options.outDir ?? null,
    recordedFiles,
    exchanges,
    getRefusedKeyCount: () => refusedKeyCount,
    setPlan(steps) {
      plan.length = 0;
      for (const s of steps) plan.push({ ...s });
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
