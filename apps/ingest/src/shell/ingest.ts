import type {
  BodyEncoding,
  IngestRoute,
  JsonResponse,
  NormalizeResult,
  ProtocolAdapter,
  RequestError,
  RequestInfo,
} from "../adapters/types.ts";
import type { Env } from "../env.ts";
import {
  createRowPreparer,
  OutputTooLargeError,
  sendPreparedRows,
  streamsFromEnv,
} from "../pipeline/send.ts";
import { quotaConfig } from "../quota/config.ts";
import { isolateQuotaGate, type QuotaDecision } from "../quota/gate.ts";
import { readBody } from "./body.ts";
import { ConfigError, privacySettings, shellLimits } from "./config.ts";
import { geoFromCf } from "./geo.ts";
import { keyResolverFromSecret } from "./keys.ts";
import { emitQuarantineSamples, quarantineSampleRate } from "./quarantine.ts";
import { bodyKilobytes, checkLimit, ipLimiterKey, type LimitOutcome } from "./rate-limit.ts";
import {
  ERROR_STATUS,
  type ErrorCode,
  errorBody,
  RATE_LIMIT_RETRY_AFTER_SECONDS,
} from "./responses.ts";

/**
 * The per-request log line, one per ingest request. It complements the send layer's
 * `ingest.send` line (rows sent, quarantined, chunked) with what happened before it: the HTTP
 * answer, sizes, and events the adapter rejected or discarded. Versioned by `v`.
 *
 * Never holds a body, a write key, the Authorization header or an IP.
 */
export interface RequestLogRecord {
  msg: "ingest.request";
  v: 1;
  protocol: ProtocolAdapter["protocol"];
  /** Route pattern, e.g. "/v1/batch". */
  route: string;
  status: number;
  outcome: "ok" | ErrorCode;
  project_id?: string;
  /**
   * Non-secret identifier of the write key (32 hex characters of its SHA-256): the name of its
   * quota object, for the operator to look it up in Data Studio (src/quota/object.ts).
   */
  key_id?: string;
  encoding?: BodyEncoding;
  /** Body bytes read from the wire (stops at the limit). */
  wire_bytes: number;
  /** Body bytes after decompression; 0 when the body was not read to the end. */
  body_bytes: number;
  /** Input events in the request, once parsed. */
  events_in?: number;
  /** Events the adapter quarantined, by reason. */
  rejected: Record<string, number>;
  /** Events the adapter dropped on purpose, by reason. */
  discarded: Record<string, number>;
  /** Rate limiters that threw and were bypassed. The line is then logged at error level. */
  rate_limit_failed_open?: ("ip" | "key" | "bytes")[];
  /** Name of what each bypassed limiter threw, in the same order. */
  rate_limit_errors?: string[];
  /** The quota object call this request made, if any; most requests make none. */
  quota_call?: "granted" | "refused" | "failed";
  quota_call_ms?: number;
  quota_granted_bytes?: number;
  /** Let through on the quota's emergency allowance: the object failed. Logged at error level. */
  quota_failed_open?: true;
  /** Name of the quota object's fault ("QuotaTimeout" for a timeout). */
  quota_error?: string;
  /** Why the request failed, in words that never contain request content. */
  detail?: string;
  output_bytes?: number;
  quota_source?: QuotaDecision["source"];
  timings_ms: Record<
    | "body"
    | "parse"
    | "limit"
    | "key"
    | "normalize"
    | "validate"
    | "quota"
    | "events_send"
    | "edges_send",
    number
  >;
  duration_ms: number;
}

const SUPPORTED_CONTENT_ENCODINGS = new Set(["", "identity", "gzip", "x-gzip"]);
const GZIP_CONTENT_ENCODINGS = new Set(["gzip", "x-gzip"]);

const PARSE_ERROR_CODES: Record<RequestError["kind"], ErrorCode> = {
  malformed_body: "malformed_body",
  missing_write_key: "missing_write_key",
  unsupported: "unsupported_encoding",
};

function json(response: JsonResponse): Response {
  return new Response(JSON.stringify(response.body), {
    status: response.status,
    headers: { "content-type": "application/json", ...response.headers },
  });
}

function requestInfo(request: Request): RequestInfo {
  const url = new URL(request.url);
  return {
    method: request.method,
    path: url.pathname,
    query: url.searchParams,
    headers: request.headers,
  };
}

function countByReason(rejected: NormalizeResult["rejected"]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of rejected) counts[r.reason] = (counts[r.reason] ?? 0) + 1;
  return counts;
}

function writeLog(record: RequestLogRecord): void {
  // Workers Logs indexes the fields of a logged object. A limiter that failed open is an
  // error whatever the answer was: the request succeeded, so the status would hide it.
  // So is a quota object fault.
  if (
    record.status >= 500 ||
    record.rate_limit_failed_open ||
    record.quota_failed_open ||
    record.quota_call === "failed"
  )
    console.error(record);
  else if (record.status >= 400) console.warn(record);
  else console.log(record);
}

/**
 * Runs one ingest request. Order, cheapest rejection first:
 *
 * 1. method and path (the router; unknown paths never get here);
 * 2. headers only: `Content-Encoding` the shell can decode, declared `Content-Length`;
 * 3. per-IP rate limit, before any body byte is read;
 * 4. body read with streaming gzip and both size limits;
 * 5. adapter `parse` (JSON, write key extraction);
 * 6. write key → project (one SHA-256), then the per-key request and byte limits;
 * 7. per-batch event cap;
 * 8. normalize and validate once, enforcing the total output cap;
 * 9. admit valid output bytes against quota, then send the prepared rows.
 *
 * The per-key limit needs the key, which PostHog and Segment RN carry only in the body, so it
 * cannot come before the body read; the per-IP limit covers that gap.
 */
export async function handleIngest(
  request: Request,
  env: Env,
  protocol: ProtocolAdapter["protocol"],
  // biome-ignore lint/suspicious/noExplicitAny: each route has its own payload type
  route: IngestRoute<any>,
): Promise<Response> {
  const started = Date.now();
  const receivedAt = new Date();
  const log: RequestLogRecord = {
    msg: "ingest.request",
    v: 1,
    protocol,
    route: route.path,
    status: 0,
    outcome: "ok",
    wire_bytes: 0,
    body_bytes: 0,
    rejected: {},
    discarded: {},
    duration_ms: 0,
    timings_ms: {
      body: 0,
      parse: 0,
      limit: 0,
      key: 0,
      normalize: 0,
      validate: 0,
      quota: 0,
      events_send: 0,
      edges_send: 0,
    },
  };
  const timed = async <T>(
    stage: keyof RequestLogRecord["timings_ms"],
    run: () => T | Promise<T>,
  ): Promise<T> => {
    const start = performance.now();
    try {
      return await run();
    } finally {
      log.timings_ms[stage] +=
        performance.now() - start - (stage === "normalize" ? log.timings_ms.validate : 0);
    }
  };
  const finish = (response: Response): Response => {
    log.status = response.status;
    log.duration_ms = Date.now() - started;
    writeLog(log);
    return response;
  };
  const fail = (code: ErrorCode, detail?: string, headers?: Record<string, string>) => {
    log.outcome = code;
    if (detail !== undefined) log.detail = detail;
    return finish(
      json({ status: ERROR_STATUS[code], body: errorBody(code), ...(headers && { headers }) }),
    );
  };
  const failedOpen = (which: "ip" | "key" | "bytes", outcome: LimitOutcome) => {
    if (!outcome.failedOpen) return;
    log.rate_limit_failed_open = [...(log.rate_limit_failed_open ?? []), which];
    log.rate_limit_errors = [...(log.rate_limit_errors ?? []), outcome.error ?? "unknown"];
  };

  const quotaLog = (decision: QuotaDecision) => {
    log.quota_source = decision.source;
    if (decision.call) {
      log.quota_call = decision.call.result;
      log.quota_call_ms = decision.call.ms;
      log.quota_granted_bytes = decision.call.grantedBytes;
      if (decision.call.error !== undefined) log.quota_error = decision.call.error;
    }
    if (decision.allowed && decision.failedOpen !== undefined) {
      log.quota_failed_open = true;
      log.quota_error = decision.failedOpen;
    }
  };

  try {
    const limits = shellLimits(env);
    const sampleRate = quarantineSampleRate(env);
    const quota = quotaConfig(env);
    const privacy = privacySettings(env);
    const info = requestInfo(request);

    // 2. Headers. The adapter contract cannot say "this encoding is not supported", so the
    // shell rejects anything other than identity or gzip before reading a byte.
    const contentEncoding = (request.headers.get("content-encoding") ?? "").trim().toLowerCase();
    if (!SUPPORTED_CONTENT_ENCODINGS.has(contentEncoding)) {
      return fail("unsupported_encoding", "content-encoding not supported");
    }
    const encoding = route.bodyEncoding(info);
    log.encoding = encoding;
    if (GZIP_CONTENT_ENCODINGS.has(contentEncoding) && encoding !== "gzip") {
      return fail("unsupported_encoding", "content-encoding not supported on this route");
    }
    const declared = request.headers.get("content-length");
    if (declared !== null && Number(declared) > limits.maxWireBytes) {
      return fail("wire_too_large", "declared content-length over the limit");
    }

    // 3. Per-IP limit.
    const ip = await timed("limit", () =>
      checkLimit(env.IP_RATE_LIMITER, ipLimiterKey(request.headers)),
    );
    failedOpen("ip", ip);
    if (!ip.allowed) {
      return fail("rate_limited", "ip", { "retry-after": String(RATE_LIMIT_RETRY_AFTER_SECONDS) });
    }

    // 4. Body.
    const read = await timed("body", () => readBody(request.body, encoding, limits));
    log.wire_bytes = read.wireBytes;
    // What the body was read as: `detect` is resolved by now.
    log.encoding = read.encoding;
    if (!read.ok) return fail(read.reason);
    log.body_bytes = read.body.byteLength;

    // 5. Parse.
    const parsed = await timed("parse", () => route.parse(info, read.body));
    if (!parsed.ok) return fail(PARSE_ERROR_CODES[parsed.error.kind], parsed.error.detail);
    log.events_in = route.eventCount(parsed.payload);

    // 6. Key → project, then the per-key request and byte limits.
    const resolved = await timed("key", async () => {
      const resolver = await keyResolverFromSecret(env.INGEST_WRITE_KEYS);
      return resolver.resolve(parsed.writeKey);
    });
    if (resolved === null) return fail("unknown_write_key");
    log.project_id = resolved.projectId;
    log.key_id = resolved.limiterKey;
    const limiterKey = `key:${resolved.limiterKey}`;
    const key = await timed("limit", () => checkLimit(env.KEY_RATE_LIMITER, limiterKey));
    failedOpen("key", key);
    if (!key.allowed) {
      return fail("rate_limited", "key", { "retry-after": String(RATE_LIMIT_RETRY_AFTER_SECONDS) });
    }
    const bytes = await timed("limit", () =>
      checkLimit(env.KEY_BYTES_LIMITER, limiterKey, bodyKilobytes(read.body)),
    );
    failedOpen("bytes", bytes);
    if (!bytes.allowed) {
      return fail("byte_limited", "bytes", {
        "retry-after": String(RATE_LIMIT_RETRY_AFTER_SECONDS),
      });
    }

    // 7. Batch cap.
    if (log.events_in > limits.maxBatchEvents) {
      return fail("too_many_events", `more than ${limits.maxBatchEvents} events`);
    }

    const preparer = createRowPreparer({
      maxOutputBytes: limits.maxOutputBytes,
      logContext: { project_id: resolved.projectId, route: route.path },
    });
    const result: NormalizeResult = await timed("normalize", () =>
      route.normalize(parsed.payload, {
        projectId: resolved.projectId,
        receivedAt,
        geo: geoFromCf(request.cf as IncomingRequestCfProperties | undefined),
        // Read only when the deployment collects IP addresses; never logged.
        clientIp: privacy.collectIp ? request.headers.get("cf-connecting-ip") : null,
        privacy,
        onRow: (row, edge, eventIndex, edgeIndex) => {
          const start = performance.now();
          try {
            preparer.addEvent(row, eventIndex);
            if (edge !== null) preparer.addEdge(edge, edgeIndex, eventIndex);
          } finally {
            log.timings_ms.validate += performance.now() - start;
          }
        },
      }),
    );
    log.rejected = countByReason(result.rejected);
    log.discarded = { ...result.discarded };
    const prepared = preparer.finish(result);
    log.output_bytes = prepared.outputBytes;

    // Bill valid output once, including edges, before either stream sends anything.
    if (prepared.outputBytes > 0) {
      const namespace = env.WRITE_KEY_QUOTA as NonNullable<Env["WRITE_KEY_QUOTA"]>;
      const admitted = await timed("quota", () =>
        isolateQuotaGate(quota).admit(resolved.limiterKey, prepared.outputBytes, (keyId, req) =>
          namespace.getByName(keyId).reserve(req),
        ),
      );
      quotaLog(admitted);
      if (!admitted.allowed) {
        if (admitted.reason === "exceeded") {
          return fail("quota_exceeded", admitted.period, {
            "retry-after": String(admitted.retryAfterSeconds),
          });
        }
        return fail("quota_unavailable", admitted.error);
      }
    }
    const sent = await sendPreparedRows(streamsFromEnv(env), prepared);
    Object.assign(log.timings_ms, sent.timings_ms);
    emitQuarantineSamples({
      rejected: result.rejected,
      quarantined: sent.quarantined,
      eventsIn: log.events_in,
      validatedCounts: {
        events: result.events.length,
        identity_edges: result.identityEdges.length,
      },
      context: {
        protocol,
        route: route.path,
        project_id: resolved.projectId,
        key_id: resolved.limiterKey,
      },
      sampleRate,
    });
    if (!sent.ok) return fail("send_failed", "events send() failed");

    return finish(json(route.success()));
  } catch (error) {
    if (error instanceof OutputTooLargeError) return fail("output_too_large");
    if (error instanceof ConfigError) return fail("config_error", error.message);
    // Only the error's name: messages can quote input.
    return fail("internal_error", error instanceof Error ? error.name : typeof error);
  }
}
