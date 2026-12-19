/**
 * Live check of the per-write-key byte quota (src/quota/) on a deployed ingest Worker. Deploy
 * an instance with a small budget first, so the flood is cheap:
 *
 *   hapsu init --label quota --quota-daily 100MB --quota-hourly 1GB ...
 *   HAPSU_WRITE_KEY=<key> HAPSU_WRITE_KEY_2=<second key> node --experimental-strip-types \
 *     apps/ingest/scripts/quota-check.ts --url https://<instance>-ingest.<sub>.workers.dev \
 *     --daily-budget 100000000 --tail-file <wrangler-tail.jsonl>
 *
 * The keys come from the environment only and are never printed. Every byte accepted is a
 * real event written to the instance's stream (at most the budget plus the measured
 * overshoot, billed at ~$0.10/GB: Pipelines sink plus transform).
 *
 * Phases, from one machine:
 *
 * 1. `latency`: `--latency-requests` sequential one-event PostHog batches with key 1, timed
 *    on the client (p50, p99). Most are spent from the isolate's chunk; the first of each
 *    isolate and every reservation after it (64 KB, doubling up to 8 MB) call the quota object.
 * 2. `flood`: key 1, gzip bodies that inflate to ~4.99 MB of 999 events (under the batch cap,
 *    so they are sent), `--concurrency` in parallel, until `--seconds` pass or 5 s after the
 *    first 429 `quota_exceeded`. Accepted output bytes come from complete request logs,
 *    compared with `--daily-budget`. `byte_limited` 429s (the flood limiter) are counted apart.
 * 3. `refusal`: after 21 s (limiter windows clear), one more flood body with key 1: expected
 *    429 `quota_exceeded` with Retry-After. (A small body may still fit in what is left of
 *    the budget, which is correct.)
 * 4. `other_key`: `--latency-requests` small requests with key 2: expected all 200.
 *
 * With required `--tail-file <path>` (the output of `wrangler tail <worker> --format json` captured
 * during the run; scripts/quota-live.sh does this), it also reads the Worker's own
 * `ingest.request` lines: object calls by result (each is one billed Durable Object request),
 * outcomes, the object call time, and server-side duration p50/p99 of requests that called the
 * object against those spent from the isolate's chunk (the cost the quota adds per request).
 *
 * Exit code: 0 accepted <= budget + allowed overshoot and the refusal and other key behave,
 * 1 otherwise, 2 usage error.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

const BODY_SIZE = 4_990_000;
const FLOOD_EVENTS = 999;
/** Grants are counted when made, so accepted bytes may not exceed the budget at all. */
const ALLOWED_OVERSHOOT_BYTES = 0;

function usage(message: string): never {
  console.error(`quota-check: ${message}`);
  console.error(
    "usage: HAPSU_WRITE_KEY=<key> HAPSU_WRITE_KEY_2=<key> node --experimental-strip-types " +
      "apps/ingest/scripts/quota-check.ts --url <ingest URL> --daily-budget <bytes> --tail-file <wrangler-tail.jsonl> " +
      "[--seconds 120] [--concurrency 8] [--latency-requests 300] [--json]",
  );
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    "daily-budget": { type: "string" },
    seconds: { type: "string", default: "120" },
    concurrency: { type: "string", default: "8" },
    "latency-requests": { type: "string", default: "300" },
    "tail-file": { type: "string" },
    "tail-wait": { type: "string", default: "15" },
    json: { type: "boolean", default: false },
  },
});
const positiveInt = (name: string, raw: string | undefined): number => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) usage(`--${name} must be a positive integer`);
  return n;
};
if (!values.url) usage("--url is required");
if (!values["tail-file"]) usage("--tail-file is required to verify actual output-byte accounting");
const base = values.url.replace(/\/+$/, "");
const key1 = process.env.HAPSU_WRITE_KEY ?? "";
const key2 = process.env.HAPSU_WRITE_KEY_2 ?? "";
if (key1 === "" || key2 === "") usage("HAPSU_WRITE_KEY and HAPSU_WRITE_KEY_2 are required");
const budget = positiveInt("daily-budget", values["daily-budget"]);
const seconds = positiveInt("seconds", values.seconds);
const concurrency = positiveInt("concurrency", values.concurrency);
const latencyRequests = positiveInt("latency-requests", values["latency-requests"]);
const say = (line: string) => {
  if (!values.json) console.log(line);
};

interface Answer {
  status: number;
  code: string | undefined;
  retryAfter: string | null;
  ms: number;
}

async function send(body: string | Uint8Array, gzip: boolean): Promise<Answer> {
  const started = performance.now();
  const res = await fetch(`${base}/batch/`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(gzip ? { "content-encoding": "gzip" } : {}),
    },
    body,
  });
  const text = await res.text();
  const ms = performance.now() - started;
  let code: string | undefined;
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    code = typeof parsed.error === "string" ? parsed.error : undefined;
  } catch {
    code = undefined;
  }
  return { status: res.status, code, retryAfter: res.headers.get("retry-after"), ms };
}

function small(key: string): string {
  return JSON.stringify({
    api_key: key,
    batch: [
      {
        event: "hapsu_quota_check",
        distinct_id: "hapsu-quota-check",
        uuid: crypto.randomUUID(),
        properties: { $lib: "posthog-python", $lib_version: "7.91.4" },
      },
    ],
  });
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round((sorted[Math.max(0, i)] as number) * 10) / 10;
}

async function sequential(key: string, n: number) {
  const ms: number[] = [];
  const statuses: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    const a = await send(small(key), false);
    ms.push(a.ms);
    const s = `${a.status}${a.code ? ` ${a.code}` : ""}`;
    statuses[s] = (statuses[s] ?? 0) + 1;
  }
  ms.sort((a, b) => a - b);
  return { requests: n, statuses, p50_ms: percentile(ms, 50), p99_ms: percentile(ms, 99) };
}

/** The flood body: ~4.99 MB of input. Output bytes are measured by the Worker logs. */
function floodBody(): { wire: Uint8Array; bodyBytes: number } {
  const skeleton = JSON.stringify({
    api_key: key1,
    batch: Array.from({ length: FLOOD_EVENTS }, () => ({
      event: "hapsu_quota_flood",
      distinct_id: "hapsu-quota-check",
      properties: { pad: "" },
    })),
  });
  const pad = Math.floor((BODY_SIZE - skeleton.length) / FLOOD_EVENTS);
  const body = skeleton.replaceAll('"pad":""', `"pad":"${"x".repeat(pad)}"`);
  return { wire: gzipSync(body), bodyBytes: Buffer.byteLength(body) };
}

async function flood() {
  const { wire, bodyBytes } = floodBody();
  const started = Date.now();
  const deadline = started + seconds * 1000;
  let stopAt = deadline;
  const statuses: Record<string, number> = {};
  let accepted = 0;
  let sent = 0;
  let firstRefusal: { request: number; seconds: number; retry_after: string | null } | undefined;
  const loop = async () => {
    while (Date.now() < stopAt) {
      const i = ++sent;
      let a: Answer;
      try {
        a = await send(wire, true);
      } catch {
        statuses.network_error = (statuses.network_error ?? 0) + 1;
        continue;
      }
      const s = `${a.status}${a.code ? ` ${a.code}` : ""}`;
      statuses[s] = (statuses[s] ?? 0) + 1;
      if (a.status === 200) accepted += bodyBytes;
      if (a.code === "quota_exceeded" && !firstRefusal) {
        firstRefusal = {
          request: i,
          seconds: (Date.now() - started) / 1000,
          retry_after: a.retryAfter,
        };
        stopAt = Math.min(deadline, Date.now() + 5_000);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, loop));
  return {
    body_bytes: bodyBytes,
    sent,
    seconds: (Date.now() - started) / 1000,
    statuses,
    accepted_input_bytes: accepted,
    budget_bytes: budget,
    ...(firstRefusal && { first_refusal: firstRefusal }),
  };
}

/** Every top-level JSON value in `text` (wrangler tail prints them one after another). */
function jsonValues(text: string): unknown[] {
  const out: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") {
      if (depth++ === 0) start = i;
    } else if (c === "}" && depth > 0 && --depth === 0) {
      try {
        out.push(JSON.parse(text.slice(start, i + 1)));
      } catch {
        // A line of tail chatter that happened to contain braces.
      }
    }
  }
  return out;
}

interface RequestLine {
  msg: "ingest.request";
  outcome: string;
  status: number;
  duration_ms: number;
  key_id?: string;
  output_bytes?: number;
  quota_source?: "local" | "waited" | "rpc";
  timings_ms?: Record<string, number>;
  quota_call?: string;
  quota_call_ms?: number;
  quota_failed_open?: boolean;
}

function requestLines(value: unknown, out: RequestLine[] = []): RequestLine[] {
  if (Array.isArray(value)) for (const v of value) requestLines(v, out);
  else if (typeof value === "object" && value !== null) {
    if ((value as { msg?: unknown }).msg === "ingest.request") out.push(value as RequestLine);
    else for (const v of Object.values(value)) requestLines(v, out);
  }
  return out;
}

function summarizeTail(path: string) {
  const lines = requestLines(jsonValues(readFileSync(path, "utf8")));
  const count = (f: (l: RequestLine) => string | undefined) => {
    const c: Record<string, number> = {};
    for (const l of lines) {
      const k = f(l);
      if (k !== undefined) c[k] = (c[k] ?? 0) + 1;
    }
    return c;
  };
  const durations = (pred: (l: RequestLine) => boolean) => {
    const ms = lines
      .filter((l) => l.outcome === "ok" && pred(l))
      .map((l) => l.duration_ms)
      .sort((a, b) => a - b);
    return { n: ms.length, p50_ms: percentile(ms, 50), p99_ms: percentile(ms, 99) };
  };
  const callMs = lines
    .map((l) => l.quota_call_ms)
    .filter((m): m is number => typeof m === "number")
    .sort((a, b) => a - b);
  const keyId = createHash("sha256").update(key1).digest("hex").slice(0, 32);
  const accepted = lines.filter(
    (line) => line.key_id === keyId && line.status === 200 && typeof line.output_bytes === "number",
  );
  const stages = [...new Set(lines.flatMap((line) => Object.keys(line.timings_ms ?? {})))];
  return {
    accepted_output_requests: accepted.length,
    accepted_output_bytes: accepted.reduce((sum, line) => sum + (line.output_bytes ?? 0), 0),
    timings_ms: Object.fromEntries(
      stages.map((stage) => {
        const ms = lines
          .filter((line) => line.outcome === "ok")
          .map((line) => line.timings_ms?.[stage])
          .filter((n): n is number => typeof n === "number")
          .sort((a, b) => a - b);
        return [stage, { n: ms.length, p50: percentile(ms, 50), p99: percentile(ms, 99) }];
      }),
    ),
    request_lines: lines.length,
    outcomes: count((l) => l.outcome),
    // Each is one RPC call, so one billed Durable Object request.
    object_calls: count((l) => l.quota_call),
    failed_open: lines.filter((l) => l.quota_failed_open).length,
    object_call_ms: { p50: percentile(callMs, 50), p99: percentile(callMs, 99) },
    ok_duration_spent_locally: durations((l) => l.quota_source === "local"),
    ok_duration_waited: durations((l) => l.quota_source === "waited"),
    ok_duration_with_object_call: durations((l) => l.quota_source === "rpc"),
  };
}

say(`quota-check ${base}`);
say(`latency: ${latencyRequests} sequential one-event requests with key 1 ...`);
const latency = await sequential(key1, latencyRequests);
say(JSON.stringify(latency));
say(`flood: ~${BODY_SIZE / 1e6} MB bodies with key 1, concurrency ${concurrency} ...`);
const floodResult = await flood();
say(JSON.stringify(floodResult));
// Two limiter periods of silence, so the probe meets the quota and not the flood limiters.
say("waiting 21 s for the rate limiter windows to clear ...");
await new Promise((resolve) => setTimeout(resolve, 21_000));
// A flood-sized body: a small one may still fit in the last bytes of the budget, correctly.
const refusal = await send(floodBody().wire, true);
say(`refusal: ${JSON.stringify(refusal)}`);
say(`other key: ${latencyRequests} sequential requests with key 2 ...`);
const other = await sequential(key2, latencyRequests);
say(JSON.stringify(other));

let server: ReturnType<typeof summarizeTail> | undefined;
if (values["tail-file"]) {
  const wait = positiveInt("tail-wait", values["tail-wait"]);
  say(`waiting ${wait} s for the last log lines, then reading ${values["tail-file"]} ...`);
  await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  server = summarizeTail(values["tail-file"]);
  say(JSON.stringify(server));
}

const ok =
  server !== undefined &&
  server.accepted_output_requests ===
    (latency.statuses["200"] ?? 0) +
      (floodResult.statuses["200"] ?? 0) +
      (refusal.status === 200 ? 1 : 0) &&
  server.accepted_output_bytes <= budget + ALLOWED_OVERSHOOT_BYTES &&
  floodResult.first_refusal !== undefined &&
  refusal.status === 429 &&
  refusal.code === "quota_exceeded" &&
  refusal.retryAfter !== null &&
  other.statuses["200"] === latencyRequests;
if (values.json) {
  console.log(
    JSON.stringify({
      url: base,
      latency,
      flood: floodResult,
      refusal,
      other_key: other,
      ...(server && { server }),
      ok,
    }),
  );
}
say(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
