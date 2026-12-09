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
import { recordQuarantineCounts } from "../quarantine/recorder.ts";
import { quotaConfig } from "../quota/config.ts";
import { isolateQuotaGate, type QuotaDecision } from "../quota/gate.ts";
import { readBody } from "./body.ts";
import { ConfigError, privacySettings, shellLimits } from "./config.ts";
import { geoFromCf } from "./geo.ts";
import {
  extractWebhookToken,
  keyResolverFromSecret,
  type ResolvedKey,
  type ResolvedWebhookToken,
  webhookResolverFromSecret,
  webhookSecretFromEnv,
} from "./keys.ts";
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
  else if (record.status >= 400 || record.outcome !== "ok") console.warn(record);
  else console.log(record);
}

/**
 * Runs one ingest request in a single linear pipeline, cheapest rejection first:
 *
 * 1. method and path (the router; unknown paths never get here);
 * 2. pre-body webhook auth (for `credential === "webhook"`): check `Authorization` token in
 *    constant time before reading any body byte; charge per-IP limit ONLY on failed token auth;
 * 3. headers only: `Content-Encoding` the shell can decode, declared `Content-Length`;
 * 4. pre-body rate limit: per-IP limit for SDK write-key routes (keys live in the body), or
 *    per-token request limit for pre-authenticated webhook routes;
 * 5. body read with streaming gzip and wire/body size caps;
 * 6. optional webhook signature verification over exact raw body bytes before JSON parsing;
 * 7. adapter `parse` (JSON envelope, plus write key extraction on SDK routes);
 * 8. post-body write-key auth + per-key request limit (for SDK routes);
 * 9. per-key/per-token byte rate limit, optional post-auth route rejection, then per-batch event cap;
 * 10. normalize and validate once, enforcing the total output cap;
 * 11. admit valid output bytes against quota, then send the prepared rows.
 */
export async function handleIngest(
  request: Request,
  env: Env,
  protocol: ProtocolAdapter["protocol"],
  // biome-ignore lint/suspicious/noExplicitAny: each route has its own payload type
  route: IngestRoute<any>,
  executionCtx?: ExecutionContext,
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
    const defaultStatus = ERROR_STATUS[code];
    const formatted = route.errorResponse?.(code, defaultStatus) ?? {
      status: defaultStatus,
      body: errorBody(code),
    };
    const mergedHeaders =
      formatted.headers || headers ? { ...formatted.headers, ...headers } : undefined;
    return finish(
      json({
        status: formatted.status,
        body: formatted.body,
        ...(mergedHeaders && { headers: mergedHeaders }),
      }),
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

    const isWebhook = route.credential === "webhook";

    const enforceIpLimit = async (): Promise<Response | null> => {
      const ip = await timed("limit", () =>
        checkLimit(env.IP_RATE_LIMITER, ipLimiterKey(request.headers)),
      );
      failedOpen("ip", ip);
      return ip.allowed
        ? null
        : fail("rate_limited", "ip", { "retry-after": String(RATE_LIMIT_RETRY_AFTER_SECONDS) });
    };

    const enforceKeyRequestLimit = async (limiterKey: string): Promise<Response | null> => {
      const key = await timed("limit", () => checkLimit(env.KEY_RATE_LIMITER, `key:${limiterKey}`));
      failedOpen("key", key);
      return key.allowed
        ? null
        : fail("rate_limited", "key", { "retry-after": String(RATE_LIMIT_RETRY_AFTER_SECONDS) });
    };

    // 2. Pre-body webhook auth: resolve token from Authorization header before reading any byte;
    //    charge per-IP limit only when token auth fails.
    let preAuth: ResolvedWebhookToken | null = null;
    if (isWebhook) {
      const token = extractWebhookToken(request.headers);
      if (token === null) {
        const blocked = await enforceIpLimit();
        return blocked ?? fail("missing_webhook_token");
      }
      const rawWebhookSecret = webhookSecretFromEnv(env, protocol);
      const matched = await timed("key", async () => {
        const resolver = await webhookResolverFromSecret(protocol, rawWebhookSecret);
        return resolver.resolve(token);
      });
      if (matched === null) {
        const blocked = await enforceIpLimit();
        return blocked ?? fail("unknown_webhook_token");
      }
      preAuth = matched;
      log.project_id = preAuth.projectId;
      log.key_id = preAuth.limiterKey;
    }

    // 3. Headers (reads no body bytes).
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

    // 4. Pre-body rate limit: per-token for pre-authenticated webhooks, per-IP for SDK routes.
    const preBodyLimit = preAuth
      ? await enforceKeyRequestLimit(preAuth.limiterKey)
      : await enforceIpLimit();
    if (preBodyLimit !== null) return preBodyLimit;

    // 5. Body read (streaming gzip + wire/body caps).
    const read = await timed("body", () => readBody(request.body, encoding, limits));
    log.wire_bytes = read.wireBytes;
    log.encoding = read.encoding;
    if (!read.ok) return fail(read.reason);
    log.body_bytes = read.body.byteLength;

    // 6. Optional webhook signature check over exact raw body bytes before JSON parsing.
    if (preAuth?.signingSecret !== undefined) {
      if (!route.verifySignature) {
        throw new ConfigError(`webhook route ${route.path} does not support signing_secret`);
      }
      const sigSecret = preAuth.signingSecret;
      const verify = route.verifySignature;
      const sig = await timed("key", () => verify(info, read.body, sigSecret, receivedAt));
      if (!sig.ok) return fail("invalid_webhook_signature", sig.detail);
    }

    // 7. Parse.
    const parsed = await timed("parse", () => route.parse(info, read.body));
    if (!parsed.ok) return fail(PARSE_ERROR_CODES[parsed.error.kind], parsed.error.detail);
    const payload = parsed.payload;
    log.events_in = route.eventCount(payload);

    // 8. Post-body write-key auth + per-key request limit (SDK routes).
    let resolved: ResolvedKey;
    if (preAuth !== null) {
      resolved = preAuth;
    } else {
      if (parsed.writeKey === undefined) return fail("missing_write_key");
      const writeKey = parsed.writeKey;
      const keyResolved = await timed("key", async () => {
        const resolver = await keyResolverFromSecret(env.INGEST_WRITE_KEYS);
        return resolver.resolve(writeKey);
      });
      if (keyResolved === null) return fail("unknown_write_key");
      resolved = keyResolved;
      log.project_id = resolved.projectId;
      log.key_id = resolved.limiterKey;
      const blocked = await enforceKeyRequestLimit(resolved.limiterKey);
      if (blocked !== null) return blocked;
    }

    // 9. Per-key / per-token byte rate limit.
    const bytes = await timed("limit", () =>
      checkLimit(env.KEY_BYTES_LIMITER, `key:${resolved.limiterKey}`, bodyKilobytes(read.body)),
    );
    failedOpen("bytes", bytes);
    if (!bytes.allowed) {
      return fail("byte_limited", "bytes", {
        "retry-after": String(RATE_LIMIT_RETRY_AFTER_SECONDS),
      });
    }

    // Post-auth route-level rejection (e.g., PostHog `historical_migration: true`).
    const rejected = route.reject?.(payload);
    if (rejected) {
      log.outcome = rejected.code;
      log.detail = rejected.detail;
      return finish(json(rejected.response));
    }

    // 10. Batch cap.
    if (log.events_in > limits.maxBatchEvents) {
      return fail("too_many_events", `more than ${limits.maxBatchEvents} events`);
    }

    const preparer = createRowPreparer({
      maxOutputBytes: limits.maxOutputBytes,
      logContext: { project_id: resolved.projectId, route: route.path },
    });
    const result: NormalizeResult = await timed("normalize", () =>
      route.normalize(payload, {
        projectId: resolved.projectId,
        receivedAt,
        // Webhooks are server senders: never enrich with request.cf Geo or request IP.
        geo: isWebhook ? null : geoFromCf(request.cf as IncomingRequestCfProperties | undefined),
        // Read only when the deployment collects IP addresses; never logged.
        clientIp: isWebhook
          ? null
          : privacy.collectIp
            ? request.headers.get("cf-connecting-ip")
            : null,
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
    await recordQuarantineCounts(
      env,
      {
        projectId: resolved.projectId,
        receivedAt,
        rejected: result.rejected,
        quarantined: sent.quarantined,
        discarded: result.discarded,
      },
      executionCtx,
    );

    return finish(json(route.success(info, payload)));
  } catch (error) {
    if (error instanceof OutputTooLargeError) return fail("output_too_large");
    if (error instanceof ConfigError) return fail("config_error", error.message);
    // Only the error's name: messages can quote input.
    return fail("internal_error", error instanceof Error ? error.name : typeof error);
  }
}
