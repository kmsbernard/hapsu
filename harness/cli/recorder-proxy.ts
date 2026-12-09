// Shared manifest-driven HTTP/HTTPS recorder proxy & Format 2 fixture writer (H4, design §5, §8).
// ZERO hardcoded protocol, vendor, or SDK names — all classification, decoding, key checking,
// header allowlisting, and stub responses come strictly from `ProtocolHarness`.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import zlib from "node:zlib";
import {
  bytesToBase64,
  type DecodedRequest,
  type Format2FixtureFile,
  findStubResponseFor,
  isGzipMagic,
  type ProtocolHarness,
  type RawRequest,
  type Sender,
  type WireEvent,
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

const FORWARDED_RESPONSE_HEADERS = new Set([
  "content-type",
  "retry-after",
  "cache-control",
  "vary",
  "access-control-allow-origin",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-allow-credentials",
  "access-control-expose-headers",
  "access-control-max-age",
]);

export interface PlannedFaultStep {
  readonly status?: number | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
  /** `"drop"` destroys the socket; `"respond"` / `"answer"` / omitted sends the planned HTTP status. */
  readonly action?: "respond" | "answer" | "drop" | undefined;
  /** `"ingest"` = ingest only, `"known"` = classified ingest/aux only, `"all"` = every route incl. unknown. */
  readonly routes?: "ingest" | "known" | "all" | undefined;
  /** Optional exact protocol filter (omitted matches every protocol). */
  readonly protocol?: string | undefined;
  /** Optional path regex filter. */
  readonly pathPattern?: RegExp | undefined;
  /** Remaining applications: `> 0` counts down, `-1` applies until cleared, `0` is exhausted (default `1`). */
  times?: number | undefined;
  /**
   * Wait this many milliseconds after the step is taken and before the planned
   * action (the HTTP answer, or a socket drop). Omitted, zero, or a non-finite
   * value does not wait.
   */
  readonly delayMs?: number | undefined;
}

export type ProxyAnsweredBy = "plan" | "drop" | "stub" | "forward" | "worker" | "upstream-error";

export interface RecordedProxyExchange {
  readonly seq: number;
  readonly protocol: string | null;
  readonly routeKind: "ingest" | "aux" | "unknown";
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly answeredBy: ProxyAnsweredBy;
  readonly fixturePath: string | null;
}

export interface ProxyExchangeDetail extends RecordedProxyExchange {
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly remoteAddress: string | undefined;
  readonly manifest: ProtocolHarness | null;
  readonly query: string;
  readonly rawHeaders: Readonly<Record<string, string>>;
  readonly filteredHeaders: Readonly<Record<string, string>>;
  readonly rawBody: Buffer;
  readonly decoded: DecodedRequest;
  readonly wireEvents: readonly WireEvent[];
  readonly faultStep: PlannedFaultStep | null;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly responseBody: unknown;
  readonly responseBodyText: string;
  readonly upstreamMeta?: unknown;
  readonly transformMeta?: unknown;
  readonly arrivalMeta?: unknown;
}

export interface ProxyArrivalDetail {
  readonly startedAt: number;
  readonly protocol: string | null;
  readonly manifest: ProtocolHarness | null;
  readonly routeKind: "ingest" | "aux" | "unknown";
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly rawHeaders: Readonly<Record<string, string>>;
  readonly rawBody: Buffer;
  readonly decoded: DecodedRequest;
  readonly wireEvents: readonly WireEvent[];
  readonly transformMeta?: unknown;
}

export interface CustomUpstreamRequest {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly rawHeaders: Readonly<Record<string, string>>;
  readonly rawBody: Buffer;
  readonly manifest: ProtocolHarness | null;
  readonly routeKind: "ingest" | "aux" | "unknown";
}

export interface CustomUpstreamResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly answeredBy?: "forward" | "worker" | "stub" | "upstream-error" | undefined;
  readonly meta?: unknown;
}

export type RecorderUpstream =
  | "stub"
  | { readonly forwardUrl: string }
  | { readonly handle: (req: CustomUpstreamRequest) => Promise<CustomUpstreamResponse> };

export interface ProxyIncomingRequest {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly rawHeaders: Record<string, string>;
  readonly rawBody: Buffer;
}

export interface ProxyTransformedRequest extends ProxyIncomingRequest {
  readonly meta?: unknown;
}

export interface RecorderProxyOptions {
  readonly manifests: readonly ProtocolHarness[];
  readonly defaultSender?: Sender | undefined;
  readonly outDir?: string | undefined;
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly scenario?: string | undefined;
  readonly upstream: RecorderUpstream;
  readonly tls?: { readonly key: string | Buffer; readonly cert: string | Buffer } | undefined;
  readonly allowAnyKey?: boolean | undefined;
  /** Additional known-fake key values permitted alongside manifest `fakeKeys` (e.g. `harness/credentials.json`). */
  readonly extraAllowedKeys?: Iterable<string> | undefined;
  readonly initialPlan?: readonly PlannedFaultStep[] | undefined;
  /** Whether planned fault responses are persisted as Format 2 fixtures (default: false, B2). */
  readonly recordPlannedFaults?: boolean | undefined;
  /** Whether to retain summary entries in `handle.exchanges` (default: true; set false for long-running sessions). */
  readonly retainExchanges?: boolean | undefined;
  /** Optional base response headers merged into every response (e.g. CORS headers for browser SDKs). */
  readonly responseHeaders?: ((req: http.IncomingMessage) => Record<string, string>) | undefined;
  /** Optional interceptor called before SDK proxy processing (return `true` if request was handled). */
  readonly intercept?:
    | ((
        req: http.IncomingMessage,
        res: http.ServerResponse,
        rawBody: Buffer,
      ) => Promise<boolean> | boolean)
    | undefined;
  /** Optional pre-classification request transform (used for legacy key-rewriting compatibility). */
  readonly transformRequest?:
    | ((
        incoming: ProxyIncomingRequest,
      ) => Promise<ProxyTransformedRequest> | ProxyTransformedRequest)
    | undefined;
  readonly onRefusedKey?:
    | ((info: {
        readonly method: string;
        readonly path: string;
        readonly protocol: string | null;
      }) => void)
    | undefined;
  readonly onArrival?: ((arrival: ProxyArrivalDetail) => Promise<unknown> | unknown) | undefined;
  /**
   * Optional cap on request body bytes, enforced while chunks stream in and before any
   * interception, authentication, or decoding. An oversized request is answered `413` and its
   * connection is closed (a declared `content-length` above the cap is refused before reading).
   */
  readonly maxRequestBytes?: number | undefined;
  /**
   * Optional cap on gzip-decompressed body bytes, enforced with a bounded inflate before the
   * manifest decoder runs. A body that expands past it (or is not valid gzip) is answered `413`.
   */
  readonly maxDecodedBytes?: number | undefined;
  /** Called once for every request refused by `maxRequestBytes` or `maxDecodedBytes`. */
  readonly onBodyTooLarge?:
    | ((info: {
        readonly method: string;
        readonly path: string;
        readonly stage: "wire" | "decoded";
      }) => void)
    | undefined;
  readonly onExchange?: ((exchange: ProxyExchangeDetail) => Promise<void> | void) | undefined;
  readonly onError?: ((err: unknown) => void) | undefined;
}

export interface RecorderProxyHandle {
  readonly port: number;
  readonly url: string;
  readonly outDir: string | null;
  readonly recordedFiles: readonly string[];
  readonly exchanges: readonly RecordedProxyExchange[];
  getRefusedKeyCount(): number;
  getPlan(): readonly PlannedFaultStep[];
  setPlan(steps: readonly PlannedFaultStep[]): void;
  pushPlan(step: PlannedFaultStep): void;
  setManifests(manifests: readonly ProtocolHarness[]): void;
  close(): Promise<void>;
}

export function filterRecordedHeaders(
  raw: http.IncomingHttpHeaders | Readonly<Record<string, string>>,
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

function normalizeIncomingHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const lower = k.toLowerCase();
    if (typeof v === "string") out[lower] = v;
    else if (Array.isArray(v)) out[lower] = v.join(", ");
  }
  return out;
}

function extractGenericAuthTokens(authHeader: string | undefined): string[] {
  if (!authHeader) return [];
  const out: string[] = [];
  const trimmed = authHeader.trim();
  const basic = /^Basic\s+(.+)$/i.exec(trimmed)?.[1];
  if (basic) {
    try {
      const user = Buffer.from(basic, "base64").toString("utf8").split(":")[0] ?? "";
      if (user) out.push(user);
    } catch {
      // Ignore invalid base64
    }
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(trimmed)?.[1];
  if (bearer) out.push(bearer);
  return out;
}

export function takePlannedFaultStep(
  plan: PlannedFaultStep[],
  routeKind: "ingest" | "aux" | "unknown",
  protocol: string | null = null,
  reqPath = "",
): PlannedFaultStep | null {
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    if (!step) continue;
    if (step.action !== "drop" && step.status === undefined) continue;
    const remaining = step.times ?? 1;
    if (remaining === 0) continue;
    const scope = step.routes ?? "ingest";
    if (scope === "ingest" && routeKind !== "ingest") continue;
    if (scope === "known" && routeKind === "unknown") continue;
    if (step.protocol && step.protocol !== protocol) continue;
    if (step.pathPattern && !step.pathPattern.test(reqPath)) continue;
    if (remaining > 0) {
      step.times = remaining - 1;
      if (step.times === 0) plan.splice(i, 1);
    }
    return { ...step };
  }
  return null;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Waits `delayMs` when it is a positive finite number (clamped to Node's 32-bit timer limit).
 * Resolves early and clears the timer if `signal` aborts.
 */
export async function waitForPlannedDelay(
  delayMs: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs <= 0) return;
  if (signal?.aborted) return;
  const clamped = Math.min(delayMs, MAX_TIMEOUT_MS);
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, clamped);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type LimitedBody = { readonly ok: true; readonly body: Buffer } | { readonly ok: false };

/**
 * Reads a request body, stopping as soon as more than `maxBytes` arrive (`undefined` = no cap).
 * On overflow the data listener is detached and the rest is discarded, so nothing more is buffered.
 */
function readRequestBody(
  req: http.IncomingMessage,
  maxBytes: number | undefined,
): Promise<LimitedBody> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onAborted);
    };
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (maxBytes !== undefined && total > maxBytes) {
        settled = true;
        cleanup();
        chunks.length = 0;
        // Keep reading but discard: nothing more is buffered, and the client can still read the
        // 413 instead of losing it to a reset caused by unread bytes.
        req.resume();
        resolve({ ok: false });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: true, body: Buffer.concat(chunks) });
    };
    const onError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAborted = () => onError(new Error("request aborted"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onAborted);
  });
}

/** True when the body is gzip and inflates past `maxBytes` (or is not valid gzip). */
function gzipExceeds(
  headers: Readonly<Record<string, string>>,
  body: Buffer,
  maxBytes: number,
): boolean {
  const ce = (headers["content-encoding"] ?? "").toLowerCase();
  if (!ce.includes("gzip") && !isGzipMagic(new Uint8Array(body))) return false;
  try {
    zlib.gunzipSync(body, { maxOutputLength: maxBytes });
    return false;
  } catch {
    return true;
  }
}

function isBodylessStatus(status: number): boolean {
  return status === 204 || status === 304 || (status >= 100 && status < 200);
}

function serializeResponseBody(status: number, body: unknown): string {
  if (isBodylessStatus(status) || body === undefined) return "";
  return typeof body === "string" ? body : JSON.stringify(body);
}

/**
 * Starts one unified manifest-driven recorder proxy (HTTP or HTTPS, port 0 by default)
 * supporting stub, URL-forwarded, or custom upstreams, planned fault injection, fail-closed
 * key guards, unknown-request capture with redaction, and Format 2 fixture persistence (§5, §6.1, §8).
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
  const extraAllowedKeys = new Set<string>();
  if (options.extraAllowedKeys) {
    for (const k of options.extraAllowedKeys) {
      if (k) extraAllowedKeys.add(k);
    }
  }
  let activeManifests: readonly ProtocolHarness[] = [...options.manifests];
  let refusedKeyCount = 0;
  let seq = 0;

  const computeManifestMetadata = () => {
    const allowedFakeKeys = new Set<string>(extraAllowedKeys);
    const extraAllowedHeaders: string[] = [];
    for (const m of activeManifests) {
      for (const k of Object.values(m.wire.fakeKeys)) {
        if (k) allowedFakeKeys.add(k);
      }
      for (const h of m.wire.recordedHeaders ?? []) extraAllowedHeaders.push(h);
    }
    return { allowedFakeKeys, extraAllowedHeaders };
  };

  let { allowedFakeKeys, extraAllowedHeaders } = computeManifestMetadata();
  let closing = false;
  const closeController = new AbortController();
  const inFlight = new Set<Promise<void>>();

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const startedAt = Date.now();
    let baseRespHeaders: Record<string, string> = {};
    const reqAbort = new AbortController();
    const abortRequest = () => {
      if (!reqAbort.signal.aborted) reqAbort.abort();
    };
    const onResClose = () => {
      if (!res.writableEnded) abortRequest();
    };
    const onReqAborted = () => {
      abortRequest();
    };
    closeController.signal.addEventListener("abort", abortRequest, { once: true });
    res.on("close", onResClose);
    req.on("aborted", onReqAborted);
    try {
      if (closing) {
        req.socket.destroy();
        return;
      }
      const refuseTooLarge = (stage: "wire" | "decoded") => {
        options.onBodyTooLarge?.({
          method: (req.method ?? "POST").toUpperCase(),
          path: new URL(req.url ?? "/", `http://${host}`).pathname,
          stage,
        });
        const errBody = JSON.stringify({ error: "body_too_large" });
        res.writeHead(413, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(errBody)),
        });
        // The rest of the body is discarded, never buffered. Once the answer is flushed the
        // connection is dropped shortly after, so a client that keeps sending cannot hold it.
        res.end(errBody, () => {
          const socket = req.socket;
          setTimeout(() => socket.destroy(), 1_000).unref();
        });
      };
      const maxRequestBytes = options.maxRequestBytes;
      if (maxRequestBytes !== undefined) {
        const declared = Number(req.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxRequestBytes) {
          req.resume();
          refuseTooLarge("wire");
          return;
        }
      }
      const read = await readRequestBody(req, maxRequestBytes);
      if (closing || reqAbort.signal.aborted || res.destroyed) return;
      if (!read.ok) {
        refuseTooLarge("wire");
        return;
      }
      const incomingBody = read.body;
      if (
        options.maxDecodedBytes !== undefined &&
        incomingBody.length > 0 &&
        gzipExceeds(normalizeIncomingHeaders(req.headers), incomingBody, options.maxDecodedBytes)
      ) {
        refuseTooLarge("decoded");
        return;
      }

      if (options.intercept) {
        const handled = await options.intercept(req, res, incomingBody);
        if (handled) return;
      }

      baseRespHeaders = options.responseHeaders ? options.responseHeaders(req) : {};
      const parsedUrl = new URL(req.url ?? "/", `http://${host}`);
      const incomingReq: ProxyIncomingRequest = {
        method: (req.method ?? "POST").toUpperCase(),
        path: parsedUrl.pathname,
        query: parsedUrl.search.startsWith("?") ? parsedUrl.search.slice(1) : "",
        rawHeaders: normalizeIncomingHeaders(req.headers),
        rawBody: incomingBody,
      };

      const transformed: ProxyTransformedRequest = options.transformRequest
        ? await options.transformRequest(incomingReq)
        : incomingReq;

      const { method, path: reqPath, query, rawHeaders, rawBody } = transformed;
      const filteredHeaders = filterRecordedHeaders(rawHeaders, extraAllowedHeaders);

      const rawReq: RawRequest = {
        method,
        path: reqPath,
        query,
        headers: rawHeaders,
        body: rawBody.length > 0 ? new Uint8Array(rawBody) : null,
      };

      let matchedManifest: ProtocolHarness | null = null;
      let routeKind: "ingest" | "aux" | "unknown" = "unknown";
      let classifiedSenderId: string | undefined;

      for (const manifest of activeManifests) {
        const cls = manifest.wire.classify(rawReq);
        if (cls.kind !== "unknown") {
          matchedManifest = manifest;
          routeKind = cls.kind;
          classifiedSenderId = cls.sender;
          break;
        }
      }

      const activeManifest = matchedManifest ?? activeManifests[0] ?? null;
      let decoded: DecodedRequest;
      try {
        decoded = activeManifest
          ? await activeManifest.wire.decode(rawReq)
          : { text: rawBody.length > 0 ? rawBody.toString("utf8") : null, json: null };
      } catch (err) {
        options.onError?.(err);
        const detail = err instanceof Error && err.message ? err.message : String(err);
        const errBody = JSON.stringify({
          error: "decode_failed",
          detail,
        });
        res.writeHead(400, {
          ...baseRespHeaders,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(errBody)),
        });
        res.end(errBody);
        return;
      }

      // Fail-closed key check (§6.1):
      // - Classified routes: check matched manifest + protocol-neutral Basic/Bearer tokens
      //   (avoids cross-manifest false positives like raw non-Bearer Authorization parsers).
      // - Unknown routes: scan every registered manifest (falling back to empty decoded body
      //   if a manifest's decoder throws so header/query keys are still checked) + Basic/Bearer.
      const foundKeys = new Set<string>();
      if (!options.allowAnyKey) {
        if (matchedManifest) {
          for (const k of matchedManifest.wire.findKeys(decoded, rawReq)) {
            if (k) foundKeys.add(k);
          }
          for (const token of extractGenericAuthTokens(rawHeaders.authorization)) {
            foundKeys.add(token);
          }
        } else {
          for (const m of activeManifests) {
            let d: DecodedRequest = decoded;
            if (m !== activeManifest) {
              try {
                d = await m.wire.decode(rawReq);
              } catch {
                d = { text: null, json: null };
              }
            }
            for (const k of m.wire.findKeys(d, rawReq)) {
              if (k) foundKeys.add(k);
            }
          }
          for (const token of extractGenericAuthTokens(rawHeaders.authorization)) {
            foundKeys.add(token);
          }
        }
        const unknownKeys = [...foundKeys].filter((k) => !allowedFakeKeys.has(k));
        if (unknownKeys.length > 0) {
          refusedKeyCount++;
          options.onRefusedKey?.({
            method,
            path: reqPath,
            protocol: matchedManifest?.protocol ?? null,
          });
          const errBody = JSON.stringify({
            error: "refused_non_fake_key",
            detail:
              "Recorder refused to write a request carrying a key not listed in manifest fakeKeys.",
          });
          res.writeHead(403, {
            ...baseRespHeaders,
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(errBody)),
          });
          res.end(errBody);
          return;
        }
      }

      const wireEvents: readonly WireEvent[] =
        matchedManifest && routeKind === "ingest"
          ? matchedManifest.wire.events(decoded, rawReq)
          : [];

      const arrivalMeta = options.onArrival
        ? await options.onArrival({
            startedAt,
            protocol: matchedManifest?.protocol ?? null,
            manifest: matchedManifest,
            routeKind,
            method,
            path: reqPath,
            query,
            rawHeaders,
            rawBody,
            decoded,
            wireEvents,
            transformMeta: transformed.meta,
          })
        : undefined;
      if (closing || reqAbort.signal.aborted || res.destroyed) return;

      // Apply planned fault step if active for this route kind / protocol / path.
      const fault = takePlannedFaultStep(
        plan,
        routeKind,
        matchedManifest?.protocol ?? null,
        reqPath,
      );
      if (fault) {
        await waitForPlannedDelay(fault.delayMs, reqAbort.signal);
        if (closing || reqAbort.signal.aborted || res.destroyed) return;
      }
      let respStatus = 200;
      let respHeaders: Record<string, string> = {
        ...baseRespHeaders,
        "content-type": "application/json",
      };
      let respBody: unknown = { ok: true };
      let answeredBy: ProxyAnsweredBy = "stub";
      let upstreamMeta: unknown;

      if (fault) {
        if (fault.action === "drop") {
          answeredBy = "drop";
          respStatus = 0;
          respHeaders = {};
          respBody = null;
          seq++;
          const detail: ProxyExchangeDetail = {
            seq,
            startedAt,
            finishedAt: Date.now(),
            remoteAddress: req.socket.remoteAddress,
            protocol: matchedManifest?.protocol ?? null,
            manifest: matchedManifest,
            routeKind,
            method,
            path: reqPath,
            query,
            rawHeaders,
            filteredHeaders,
            rawBody,
            decoded,
            wireEvents,
            faultStep: fault,
            status: 0,
            answeredBy: "drop",
            responseHeaders: {},
            responseBody: null,
            responseBodyText: "",
            fixturePath: null,
            transformMeta: transformed.meta,
            arrivalMeta,
          };
          if (options.retainExchanges !== false) {
            exchanges.push({
              seq,
              protocol: detail.protocol,
              routeKind,
              method,
              path: reqPath,
              status: 0,
              answeredBy: "drop",
              fixturePath: null,
            });
          }
          await options.onExchange?.(detail);
          req.socket.destroy();
          return;
        }
        answeredBy = "plan";
        respStatus = fault.status ?? 503;
        respHeaders = {
          ...baseRespHeaders,
          "content-type": "application/json",
          ...(fault.headers ?? {}),
        };
        respBody = fault.body ?? { error: "planned_fault", status: respStatus };
      } else if (options.upstream === "stub") {
        answeredBy = "stub";
        const stub = (matchedManifest
          ? findStubResponseFor(matchedManifest.wire, rawReq)
          : null) ?? {
          status: 404,
          body: { error: "stub_unknown_route" },
        };
        respStatus = stub.status;
        respHeaders = {
          ...baseRespHeaders,
          "content-type": "application/json",
          ...(stub.headers ?? {}),
        };
        respBody = stub.body;
      } else if ("handle" in options.upstream) {
        try {
          const up = await options.upstream.handle({
            method,
            path: reqPath,
            query,
            rawHeaders,
            rawBody,
            manifest: matchedManifest,
            routeKind,
          });
          answeredBy = up.answeredBy ?? "forward";
          respStatus = up.status;
          respHeaders = { ...baseRespHeaders, ...up.headers };
          respBody = up.body;
          upstreamMeta = up.meta;
        } catch (err) {
          options.onError?.(err);
          answeredBy = "upstream-error";
          respStatus = 502;
          respHeaders = { ...baseRespHeaders, "content-type": "application/json" };
          respBody = {
            error: "recorder_upstream_error",
            detail: err instanceof Error ? err.message : String(err),
          };
        }
      } else {
        answeredBy = "forward";
        const base = options.upstream.forwardUrl.replace(/\/$/, "");
        const targetUrl = `${base}${reqPath}${query ? `?${query}` : ""}`;
        let fwdRes: Response;
        try {
          fwdRes = await fetch(targetUrl, {
            method,
            headers: filteredHeaders,
            ...(rawBody.length > 0 && method !== "GET" && method !== "HEAD"
              ? { body: new Uint8Array(rawBody) }
              : {}),
          });
        } catch (err) {
          const errBody = JSON.stringify({
            error: "upstream_unreachable",
            detail: err instanceof Error ? err.message : String(err),
          });
          res.writeHead(502, {
            ...baseRespHeaders,
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(errBody)),
          });
          res.end(errBody);
          return;
        }
        respStatus = fwdRes.status;
        respHeaders = { ...baseRespHeaders };
        fwdRes.headers.forEach((v, k) => {
          if (FORWARDED_RESPONSE_HEADERS.has(k.toLowerCase())) {
            respHeaders[k.toLowerCase()] = v;
          }
        });
        if (!isBodylessStatus(respStatus) && !respHeaders["content-type"]) {
          respHeaders["content-type"] = "application/json";
        }
        if (isBodylessStatus(respStatus)) {
          respBody = null;
        } else {
          const text = await fwdRes.text();
          if (text === "") {
            respBody = "";
          } else {
            try {
              respBody = JSON.parse(text);
            } catch {
              respBody = text;
            }
          }
        }
      }

      if (closing || reqAbort.signal.aborted || res.destroyed) return;

      const bodyless = isBodylessStatus(respStatus);
      if (bodyless) {
        for (const k of Object.keys(respHeaders)) {
          if (k.toLowerCase() === "content-length") delete respHeaders[k];
        }
      }

      seq++;
      let fixturePath: string | null = null;
      const shouldWriteFixture =
        Boolean(options.outDir) && (answeredBy !== "plan" || options.recordPlannedFaults === true);
      if (shouldWriteFixture && options.outDir) {
        const sender =
          options.defaultSender ??
          (routeKind === "unknown"
            ? { id: "unknown", version: "0.0.0" }
            : ((classifiedSenderId
                ? matchedManifest?.senders.find((s) => s.id === classifiedSenderId)
                : undefined) ??
              matchedManifest?.senders[0] ?? { id: "unknown", version: "0.0.0" }));
        const scenario =
          options.scenario ?? (routeKind === "unknown" ? "unknown" : "recorded-delivery");
        // Fail-closed on unknown routes (N24, N-a): drop authorization, query & body unless a fake key was verified.
        const redactUnknownPayload =
          routeKind === "unknown" && !options.allowAnyKey && foundKeys.size === 0;
        const savedHeaders = redactUnknownPayload
          ? Object.fromEntries(
              Object.entries(filteredHeaders).filter(([k]) => k.toLowerCase() !== "authorization"),
            )
          : filteredHeaders;
        const fixture: Format2FixtureFile = {
          format: 2,
          scenario,
          seq,
          origin: "recorded",
          upstream: options.upstream === "stub" ? "stub" : "worker",
          sender: { id: sender.id, version: sender.version },
          received_at: new Date(startedAt).toISOString(),
          client_ip: "192.0.2.10",
          request: {
            method,
            path: reqPath,
            query: redactUnknownPayload ? "" : query,
            headers: savedHeaders,
            body_base64: redactUnknownPayload ? "" : bytesToBase64(new Uint8Array(rawBody)),
            body_text: redactUnknownPayload ? null : decoded.text,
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

      const responseBodyText = serializeResponseBody(respStatus, respBody);
      const exchangeDetail: ProxyExchangeDetail = {
        seq,
        startedAt,
        finishedAt: Date.now(),
        remoteAddress: req.socket.remoteAddress,
        protocol: matchedManifest?.protocol ?? null,
        manifest: matchedManifest,
        routeKind,
        method,
        path: reqPath,
        query,
        rawHeaders,
        filteredHeaders,
        rawBody,
        decoded,
        wireEvents,
        faultStep: fault,
        status: respStatus,
        answeredBy,
        responseHeaders: respHeaders,
        responseBody: respBody,
        responseBodyText,
        fixturePath,
        upstreamMeta,
        transformMeta: transformed.meta,
        arrivalMeta,
      };
      if (options.retainExchanges !== false) {
        exchanges.push({
          seq,
          protocol: exchangeDetail.protocol,
          routeKind,
          method,
          path: reqPath,
          status: respStatus,
          answeredBy,
          fixturePath,
        });
      }
      await options.onExchange?.(exchangeDetail);

      if (bodyless || respBody === undefined) {
        res.writeHead(respStatus, respHeaders);
        res.end();
      } else {
        const outBuf = Buffer.from(responseBodyText);
        res.writeHead(respStatus, { ...respHeaders, "content-length": String(outBuf.length) });
        res.end(outBuf);
      }
    } catch (err) {
      if (closing || reqAbort.signal.aborted) return;
      options.onError?.(err);
      if (!res.headersSent) {
        const detail = err instanceof Error && err.message ? err.message : String(err);
        const errBody = JSON.stringify({
          error: "recorder_internal_error",
          detail,
        });
        res.writeHead(500, {
          ...baseRespHeaders,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(errBody)),
        });
        res.end(errBody);
      } else {
        res.end();
      }
    } finally {
      closeController.signal.removeEventListener("abort", abortRequest);
      res.off("close", onResClose);
      req.off("aborted", onReqAborted);
    }
  };

  const trackedHandler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const p = handler(req, res).finally(() => {
      inFlight.delete(p);
    });
    inFlight.add(p);
  };

  const server = options.tls
    ? https.createServer({ key: options.tls.key, cert: options.tls.cert }, trackedHandler)
    : http.createServer(trackedHandler);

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
    getPlan: () => plan.map((s) => ({ ...s })),
    setPlan(steps) {
      plan.length = 0;
      for (const s of steps) plan.push({ ...s });
    },
    pushPlan(step) {
      plan.push({ ...step });
    },
    setManifests(manifests) {
      activeManifests = [...manifests];
      ({ allowedFakeKeys, extraAllowedHeaders } = computeManifestMetadata());
    },
    close: async () => {
      closing = true;
      closeController.abort();
      const closedServer = new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
      });
      await Promise.allSettled([...inFlight]);
      await closedServer;
    },
  };
}
