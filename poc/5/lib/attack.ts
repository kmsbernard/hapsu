import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { DEFAULT_QUOTA } from "../../../apps/ingest/src/quota/config.ts";
import { queryDoInvocations } from "./cf-analytics.ts";
import { productionDefaultExtrapolation } from "./cost-model.ts";
import type { AttackSimulationResult } from "./types.ts";

const FLOOD_BODY_TARGET_BYTES = 4_990_000;
const FLOOD_EVENTS_PER_BATCH = 999;

interface HttpOutcome {
  readonly status: number;
  readonly code: string | null;
  readonly retryAfterS: number | null;
  readonly ms: number;
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const n = Number(header.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function makeSmallBatch(writeKey: string, runTag: string): string {
  return JSON.stringify({
    api_key: writeKey,
    batch: [
      {
        event: "poc5_quota_probe",
        distinct_id: `${runTag}-probe`,
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        properties: { $lib: "posthog-python", poc5_run_tag: runTag },
      },
    ],
  });
}

function makeFloodBatchGzip(
  writeKey: string,
  runTag: string,
): {
  readonly gzipped: Uint8Array;
  readonly estimatedOutputBytes: number;
} {
  const base = {
    event: "poc5_attack_flood",
    distinct_id: `${runTag}-attacker`,
    timestamp: new Date().toISOString(),
    properties: { $lib: "posthog-python", poc5_run_tag: runTag, pad: "" },
  };
  const overhead =
    JSON.stringify({ api_key: writeKey, batch: [] }).length +
    FLOOD_EVENTS_PER_BATCH * (JSON.stringify({ ...base, uuid: randomUUID() }).length + 1);
  const padLen = Math.max(
    64,
    Math.floor((FLOOD_BODY_TARGET_BYTES - overhead) / FLOOD_EVENTS_PER_BATCH),
  );
  const pad = "x".repeat(padLen);
  const batch = Array.from({ length: FLOOD_EVENTS_PER_BATCH }, () => ({
    ...base,
    uuid: randomUUID(),
    properties: { $lib: "posthog-python", poc5_run_tag: runTag, pad },
  }));
  const json = JSON.stringify({ api_key: writeKey, batch });
  return {
    gzipped: new Uint8Array(gzipSync(Buffer.from(json, "utf8"))),
    estimatedOutputBytes: Buffer.byteLength(json, "utf8"),
  };
}

/**
 * Parses `wrangler tail --format json` output for `ingest.request` lines belonging to the
 * leaked key's SHA-256 `key_id`, summing actual `output_bytes` accepted by the Worker.
 */
export function parseTailAcceptedBytes(tailPath: string, leakedWriteKey: string): number | null {
  const keyId = createHash("sha256").update(leakedWriteKey).digest("hex").slice(0, 32);
  let text: string;
  try {
    text = readFileSync(tailPath, "utf8");
  } catch {
    return null;
  }
  let totalOutputBytes = 0;
  let seen = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const item = JSON.parse(trimmed) as { logs?: Array<{ message?: unknown[] }> };
      for (const entry of item.logs ?? []) {
        for (const msg of entry.message ?? []) {
          const obj =
            typeof msg === "string" && msg.startsWith("{")
              ? (JSON.parse(msg) as Record<string, unknown>)
              : typeof msg === "object" && msg !== null
                ? (msg as Record<string, unknown>)
                : null;
          if (obj?.event !== "ingest.request") continue;
          if (obj.key_id !== keyId) continue;
          seen++;
          if (obj.status === 200 && typeof obj.output_bytes === "number") {
            totalOutputBytes += obj.output_bytes;
          }
        }
      }
    } catch {
      // ignore malformed tail lines
    }
  }
  return seen > 0 ? totalOutputBytes : null;
}

export interface AttackSimulationOptions {
  readonly instance: string;
  readonly ingestUrl: string;
  readonly leakedWriteKey: string;
  readonly healthyWriteKey: string;
  readonly configuredDailyBudgetBytes: number;
  readonly configuredHourlyBudgetBytes?: number;
  readonly configuredChunkBytes?: number;
  readonly latencyRequests?: number;
  readonly concurrency?: number;
  readonly maxFloodSeconds?: number;
  readonly postExceedSustainSeconds?: number;
  readonly postWindowWaitSeconds?: number;
  readonly secondKeyRequests?: number;
  readonly tailFilePath?: string;
  readonly accountId?: string;
  readonly apiToken?: string;
  readonly doNamespaceId?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/**
 * Simulates a leaked public write-key Denial-of-Wallet attack against `hapsu-ingest`:
 * 1. Baseline latency with key 1 (mostly served from 8 MB isolate chunk)
 * 2. Concurrent ~4.99 MB gzipped flood on key 1 until `429 quota_exceeded` + sustain
 * 3. Wait past 10 s Rate Limiting window (`postWindowWaitSeconds`, default 21 s) and confirm
 *    persistent `429 quota_exceeded` with `Retry-After` capped at <= 60 s
 * 4. Confirm key 2 (healthy app key) continues returning 100% HTTP 200
 * 5. Verify accepted output bytes <= configured daily budget (0 B overshoot) + extrapolate
 *    default production spend bound (100 GB/day · 12 GB/hr = ~$6/day worst case).
 */
export async function runAttackSimulation(
  options: AttackSimulationOptions,
): Promise<AttackSimulationResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const now = options.now ?? (() => Date.now());
  const base = options.ingestUrl.replace(/\/+$/, "");
  const runTag = `p6atk-${randomUUID().slice(0, 6)}`;

  const latencyRequests = options.latencyRequests ?? 50;
  const concurrency = options.concurrency ?? 8;
  const maxFloodSeconds = options.maxFloodSeconds ?? 120;
  const postExceedSustainSeconds = options.postExceedSustainSeconds ?? 5;
  const postWindowWaitSeconds = options.postWindowWaitSeconds ?? 21;
  const secondKeyRequests = options.secondKeyRequests ?? 20;
  const configuredHourly = options.configuredHourlyBudgetBytes ?? DEFAULT_QUOTA.hourlyBytes;
  const configuredChunk = options.configuredChunkBytes ?? DEFAULT_QUOTA.chunkBytes;

  async function sendPostHog(body: string | Uint8Array, gzip: boolean): Promise<HttpOutcome> {
    const started = now();
    const res = await fetchFn(`${base}/batch/`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(gzip ? { "content-encoding": "gzip" } : {}),
      },
      body: body as BodyInit,
    });
    const text = await res.text();
    const ms = Math.max(0, now() - started);
    let code: string | null = null;
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === "string") code = parsed.error;
    } catch {
      // non-JSON error
    }
    return {
      status: res.status,
      code,
      retryAfterS: parseRetryAfter(res.headers.get("retry-after")),
      ms,
    };
  }

  const startIso = new Date(now()).toISOString();

  // Phase 1: Baseline latency on key 1
  const baselineLatencies: number[] = [];
  let baselineOk = 0;
  let baselineAcceptedBytes = 0;
  for (let i = 0; i < latencyRequests; i++) {
    const body = makeSmallBatch(options.leakedWriteKey, runTag);
    const out = await sendPostHog(body, false);
    if (out.status === 200) {
      baselineOk++;
      baselineLatencies.push(out.ms);
      baselineAcceptedBytes += Buffer.byteLength(body, "utf8");
    }
  }

  // Phase 2: Concurrent flood on key 1
  const floodPayload = makeFloodBatchGzip(options.leakedWriteKey, runTag);
  const statusCounts: Record<string, number> = {};
  let requestsSent = 0;
  let quotaExceeded429 = 0;
  let byteLimited429 = 0;
  let rateLimited429 = 0;
  let flood200Count = 0;
  let firstQuotaRetryAfter: number | null = null;
  let maxRetryAfter: number | null = null;
  let firstQuotaAt: number | null = null;

  const floodStarted = now();
  const hardDeadline = floodStarted + maxFloodSeconds * 1000;

  async function workerLoop(): Promise<void> {
    while (now() < hardDeadline) {
      if (firstQuotaAt !== null && now() - firstQuotaAt >= postExceedSustainSeconds * 1000) {
        break;
      }
      const out = await sendPostHog(floodPayload.gzipped, true);
      requestsSent++;
      const statusKey = String(out.status);
      statusCounts[statusKey] = (statusCounts[statusKey] ?? 0) + 1;
      if (out.status === 200) {
        flood200Count++;
      } else if (out.status === 429) {
        if (out.code === "quota_exceeded") {
          quotaExceeded429++;
          if (firstQuotaAt === null) {
            firstQuotaAt = now();
            firstQuotaRetryAfter = out.retryAfterS;
          }
          if (out.retryAfterS !== null) {
            maxRetryAfter =
              maxRetryAfter === null ? out.retryAfterS : Math.max(maxRetryAfter, out.retryAfterS);
          }
        } else if (out.code === "byte_limited") {
          byteLimited429++;
        } else if (out.code === "rate_limited") {
          rateLimited429++;
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => workerLoop()));
  const floodDurationS = Math.round(((now() - floodStarted) / 1000) * 100) / 100;

  // Phase 3: Wait past 10 s Rate Limiting window and verify persistent 429 quota_exceeded
  await sleep(postWindowWaitSeconds * 1000);
  const refusalOutcome = await sendPostHog(floodPayload.gzipped, true);
  if (refusalOutcome.retryAfterS !== null) {
    maxRetryAfter =
      maxRetryAfter === null
        ? refusalOutcome.retryAfterS
        : Math.max(maxRetryAfter, refusalOutcome.retryAfterS);
  }

  // Phase 4: Verify second key is completely unaffected
  let key2Ok = 0;
  for (let i = 0; i < secondKeyRequests; i++) {
    const out = await sendPostHog(makeSmallBatch(options.healthyWriteKey, runTag), false);
    if (out.status === 200) key2Ok++;
  }

  const endIso = new Date(now()).toISOString();

  // Exact output bytes from wrangler tail if provided (wait briefly for tail flush); otherwise
  // conservative estimate from 200 count.
  if (options.tailFilePath) {
    await sleep(5_000);
  }
  const tailBytes = options.tailFilePath
    ? parseTailAcceptedBytes(options.tailFilePath, options.leakedWriteKey)
    : null;
  const effectiveBudget = Math.min(options.configuredDailyBudgetBytes, configuredHourly);
  const acceptedOutputBytes =
    tailBytes ?? baselineAcceptedBytes + flood200Count * floodPayload.estimatedOutputBytes;
  const overshootBytes = Math.max(0, acceptedOutputBytes - effectiveBudget);

  // Best-effort GraphQL DO invocation count
  let doInvocations: number | null = null;
  if (options.accountId && options.apiToken) {
    doInvocations = await queryDoInvocations({
      accountId: options.accountId,
      apiToken: options.apiToken,
      namespaceId: options.doNamespaceId ?? null,
      startIso,
      endIso,
      fetchImpl: fetchFn,
    });
  }

  return {
    instance: options.instance,
    configured_daily_budget_bytes: options.configuredDailyBudgetBytes,
    configured_hourly_budget_bytes: configuredHourly,
    configured_chunk_bytes: configuredChunk,
    latency_baseline: {
      requests: latencyRequests,
      ok_200: baselineOk,
      p50_ms: percentile(baselineLatencies, 0.5),
      p95_ms: percentile(baselineLatencies, 0.95),
      p99_ms: percentile(baselineLatencies, 0.99),
    },
    flood: {
      duration_s: floodDurationS,
      requests_sent: requestsSent,
      status_counts: statusCounts,
      quota_exceeded_429: quotaExceeded429,
      byte_limited_429: byteLimited429,
      rate_limited_429: rateLimited429,
      accepted_output_bytes: acceptedOutputBytes,
      overshoot_bytes: overshootBytes,
      first_quota_exceeded_retry_after_s: firstQuotaRetryAfter,
      max_observed_retry_after_s: maxRetryAfter,
    },
    post_window_refusal: {
      waited_s: postWindowWaitSeconds,
      status: refusalOutcome.status,
      error_code: refusalOutcome.code,
      retry_after_s: refusalOutcome.retryAfterS,
    },
    unaffected_second_key: {
      requests: secondKeyRequests,
      ok_200: key2Ok,
    },
    do_invocations_graphql: doInvocations,
    production_default_extrapolation: productionDefaultExtrapolation(),
  };
}
