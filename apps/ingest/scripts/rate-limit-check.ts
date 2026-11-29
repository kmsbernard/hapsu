/**
 * Live check of the deployed ingest Worker's rate limiters (src/shell/rate-limit.ts). Run it
 * after every deploy:
 *
 *   HAPSU_WRITE_KEY=<write key> node --experimental-strip-types \
 *     apps/ingest/scripts/rate-limit-check.ts --url https://<instance>-ingest.<sub>.workers.dev
 *
 * The write key is read from HAPSU_WRITE_KEY (or --write-key, which leaves it in the shell
 * history). Nothing is printed that contains it. `--json` prints the result as one JSON object.
 *
 * What it does, from one machine, so every request lands in one Cloudflare location:
 *
 * 1. `ip`: POST /v1/track with a random unknown write key, as fast as `--concurrency` allows,
 *    for `--seconds`. Expected: 401 until IP_RATE_LIMITER engages, then 429 `rate_limited`.
 *    Nothing reaches a stream.
 * 2. `bytes`: after two limiter periods of silence, POST /batch/ with the real key and a gzip
 *    body that inflates to ~4.99 MB of 1,001 events, one over the batch cap. The Worker counts
 *    the body against KEY_BYTES_LIMITER and then answers 413 `too_many_events`, so nothing
 *    reaches a stream either. Expected: 413 until the limiter engages, then 429
 *    `byte_limited`. The request rate stays far below the IP limit.
 *
 * KEY_RATE_LIMITER (3,000 requests / 10 s) cannot be checked from one address: every request
 * passes IP_RATE_LIMITER (500 / 10 s) first. It is the same binding type and code path as the
 * other two, so a pass on those is the evidence for it.
 *
 * The verdict per limiter is `engaged` (at least one 429 with the limiter's code), `not_engaged`
 * (none, while the client sent at least ENGAGE_FACTOR times the configured rate), or
 * `inconclusive` (none, but the client was too slow to expect one). Workers Rate Limiting is
 * per location and eventually consistent: measured on workers.dev in November 2026, a
 * limiter let through about 2x its limit indefinitely and 3x or more under a 5x flood before
 * rejecting, so this check asks whether a limiter engages under a clear flood, not whether it
 * stops at the configured number. The measured overshoot is reported for each limiter.
 *
 * Exit code: 0 every limiter checked engaged, 1 one did not, 3 inconclusive, 2 usage error.
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

const PERIOD_SECONDS = 10;
/** A flood this many times the configured rate is expected to be limited (measured ~2-3x). */
const ENGAGE_FACTOR = 4;
/** Decompressed size of one byte-phase body; under MAX_BODY_BYTES (5,000,000). */
const BYTE_BODY_SIZE = 4_990_000;

type Verdict = "engaged" | "not_engaged" | "inconclusive";

interface PhaseResult {
  limiter: "IP_RATE_LIMITER" | "KEY_BYTES_LIMITER";
  verdict: Verdict;
  /** Configured limit per 10 s, in requests or KB. */
  limit: number;
  /** Units one request adds (1 for requests, KB for bytes). */
  unit_per_request: number;
  sent: number;
  seconds: number;
  statuses: Record<string, number>;
  /** Responses carrying the limiter's own 429 code. */
  limited: number;
  first_limited?: { request: number; seconds: number };
  /** Units the limiter allowed per 10 s window, and that divided by the limit. */
  allowed_per_window: number[];
  overshoot_max: number;
  /** Units the client offered per 10 s on average, divided by the limit. */
  offered_factor: number;
  note?: string;
}

function usage(message: string): never {
  console.error(`rate-limit-check: ${message}`);
  console.error(
    "usage: HAPSU_WRITE_KEY=<key> node --experimental-strip-types " +
      "apps/ingest/scripts/rate-limit-check.ts --url <ingest URL> [--phase ip,bytes] " +
      "[--seconds 30] [--concurrency 64] [--ip-limit 500] [--bytes-limit 50000] " +
      "[--batch-cap 1000] [--json]",
  );
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    "write-key": { type: "string" },
    phase: { type: "string", default: "ip,bytes" },
    seconds: { type: "string", default: "30" },
    concurrency: { type: "string", default: "64" },
    "ip-limit": { type: "string", default: "500" },
    "bytes-limit": { type: "string", default: "50000" },
    "batch-cap": { type: "string", default: "1000" },
    json: { type: "boolean", default: false },
  },
});

const positiveInt = (name: string, raw: string | undefined): number => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) usage(`--${name} must be a positive integer`);
  return n;
};

if (!values.url) usage("--url is required");
const base = values.url.replace(/\/+$/, "");
const writeKey = values["write-key"] ?? process.env.HAPSU_WRITE_KEY ?? "";
const phases = new Set((values.phase ?? "").split(",").map((p) => p.trim()));
for (const p of phases) if (p !== "ip" && p !== "bytes") usage(`unknown phase ${p}`);
if (phases.has("bytes") && writeKey === "") usage("the bytes phase needs HAPSU_WRITE_KEY");
const seconds = positiveInt("seconds", values.seconds);
const concurrency = positiveInt("concurrency", values.concurrency);
const ipLimit = positiveInt("ip-limit", values["ip-limit"]);
const bytesLimit = positiveInt("bytes-limit", values["bytes-limit"]);
const batchCap = positiveInt("batch-cap", values["batch-cap"]);

const say = (line: string) => {
  if (!values.json) console.log(line);
};

/** The error code of a JSON error body, or undefined. */
async function errorCode(res: Response): Promise<string | undefined> {
  const text = await res.text();
  try {
    const body = JSON.parse(text) as { error?: unknown };
    return typeof body.error === "string" ? body.error : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Sends `request()` from `workers` parallel loops for `seconds`, counting statuses and the
 * responses whose 429 body carries `limitedCode`, per 10 s window.
 */
async function flood(opts: {
  limiter: PhaseResult["limiter"];
  limit: number;
  unitPerRequest: number;
  limitedCode: string;
  workers: number;
  request: () => Promise<Response>;
}): Promise<PhaseResult> {
  const started = Date.now();
  const deadline = started + seconds * 1000;
  const statuses: Record<string, number> = {};
  const allowedPerWindow: number[] = [];
  let sent = 0;
  let limited = 0;
  let firstLimited: PhaseResult["first_limited"];
  const loop = async () => {
    while (Date.now() < deadline) {
      const i = sent++;
      let status: string;
      let code: string | undefined;
      try {
        const res = await opts.request();
        status = String(res.status);
        code = await errorCode(res);
      } catch {
        status = "network_error";
      }
      const at = Date.now() - started;
      statuses[status] = (statuses[status] ?? 0) + 1;
      const w = Math.floor(at / (PERIOD_SECONDS * 1000));
      while (allowedPerWindow.length <= w) allowedPerWindow.push(0);
      if (status === "429" && code === opts.limitedCode) {
        limited++;
        firstLimited ??= { request: i + 1, seconds: at / 1000 };
      } else if (status !== "429" && status !== "network_error") {
        allowedPerWindow[w] = (allowedPerWindow[w] ?? 0) + opts.unitPerRequest;
      }
    }
  };
  await Promise.all(Array.from({ length: opts.workers }, loop));
  const elapsed = (Date.now() - started) / 1000;
  // The last window is partial; leave it out of the overshoot unless it is the only one.
  const full = allowedPerWindow.length > 1 ? allowedPerWindow.slice(0, -1) : allowedPerWindow;
  const offered = (sent * opts.unitPerRequest * PERIOD_SECONDS) / elapsed / opts.limit;
  const verdict: Verdict =
    limited > 0 ? "engaged" : offered >= ENGAGE_FACTOR ? "not_engaged" : "inconclusive";
  return {
    limiter: opts.limiter,
    verdict,
    limit: opts.limit,
    unit_per_request: opts.unitPerRequest,
    sent,
    seconds: Math.round(elapsed * 10) / 10,
    statuses,
    limited,
    ...(firstLimited && { first_limited: firstLimited }),
    allowed_per_window: allowedPerWindow,
    overshoot_max: Math.round((Math.max(0, ...full) / opts.limit) * 100) / 100,
    offered_factor: Math.round(offered * 100) / 100,
    ...(verdict === "inconclusive" && {
      note: `offered ${offered.toFixed(1)}x the limit; raise --concurrency or --seconds`,
    }),
  };
}

function ipPhase(): Promise<PhaseResult> {
  const unknownKey = `rlcheck-unknown-${randomUUID()}`;
  const body = JSON.stringify({
    type: "track",
    event: "hapsu_rate_limit_check",
    anonymousId: "hapsu-rate-limit-check",
  });
  const auth = `Basic ${Buffer.from(`${unknownKey}:`).toString("base64")}`;
  return flood({
    limiter: "IP_RATE_LIMITER",
    limit: ipLimit,
    unitPerRequest: 1,
    limitedCode: "rate_limited",
    workers: concurrency,
    request: () =>
      fetch(`${base}/v1/track`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: auth },
        body,
      }),
  });
}

function bytesPhase(): Promise<PhaseResult> {
  // batchCap + 1 events so the Worker answers 413 after counting the bytes and sends nothing.
  const events = batchCap + 1;
  const skeleton = JSON.stringify({
    api_key: writeKey,
    batch: Array.from({ length: events }, () => ({
      event: "hapsu_rate_limit_check",
      distinct_id: "hapsu-rate-limit-check",
      properties: { pad: "" },
    })),
  });
  const pad = Math.floor((BYTE_BODY_SIZE - skeleton.length) / events);
  if (pad < 0) usage("--batch-cap is too large for one body");
  const body = skeleton.replaceAll('"pad":""', `"pad":"${"x".repeat(pad)}"`);
  const wire = gzipSync(body);
  const kb = Math.ceil(Buffer.byteLength(body) / 1000);
  // Enough parallel requests to offer several times the limit without nearing the IP limit.
  const workers = Math.min(concurrency, 16);
  return flood({
    limiter: "KEY_BYTES_LIMITER",
    limit: bytesLimit,
    unitPerRequest: kb,
    limitedCode: "byte_limited",
    workers,
    request: () =>
      fetch(`${base}/batch/`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-encoding": "gzip" },
        body: wire,
      }),
  });
}

async function colo(): Promise<string | undefined> {
  try {
    const text = await (await fetch(`${base}/cdn-cgi/trace`)).text();
    return /^colo=(.+)$/m.exec(text)?.[1];
  } catch {
    return undefined;
  }
}

function describe(r: PhaseResult): string {
  const first = r.first_limited
    ? `first 429 at request ${r.first_limited.request} (${r.first_limited.seconds.toFixed(1)} s)`
    : "no 429";
  return [
    `${r.limiter}: ${r.verdict.toUpperCase()}`,
    `  sent ${r.sent} in ${r.seconds} s, offered ${r.offered_factor}x the limit; ${first}`,
    `  statuses ${JSON.stringify(r.statuses)}, limited ${r.limited}`,
    `  allowed per 10 s window ${JSON.stringify(r.allowed_per_window)} ` +
      `(limit ${r.limit}; max ${r.overshoot_max}x)`,
    ...(r.note ? [`  ${r.note}`] : []),
  ].join("\n");
}

const results: PhaseResult[] = [];
const location = await colo();
say(`rate-limit-check ${base}${location ? ` (client location ${location})` : ""}`);
say("KEY_RATE_LIMITER: not checkable from one address (IP_RATE_LIMITER is lower)");
if (phases.has("ip")) {
  say(`ip phase: ${seconds} s flood with an unknown write key ...`);
  const r = await ipPhase();
  results.push(r);
  say(describe(r));
}
if (phases.has("bytes")) {
  if (phases.has("ip")) {
    say(`waiting ${2 * PERIOD_SECONDS} s for the IP limiter window to clear ...`);
    await new Promise((resolve) => setTimeout(resolve, 2 * PERIOD_SECONDS * 1000));
  }
  say(`bytes phase: ${seconds} s of ~${BYTE_BODY_SIZE / 1e6} MB bodies with the write key ...`);
  const r = await bytesPhase();
  results.push(r);
  say(describe(r));
  if ((r.statuses["200"] ?? 0) > 0) {
    say(
      "  warning: some bodies were accepted (200): is --batch-cap the deployed MAX_BATCH_EVENTS?",
    );
  }
}

const verdicts = results.map((r) => r.verdict);
const code = verdicts.includes("not_engaged") ? 1 : verdicts.includes("inconclusive") ? 3 : 0;
if (values.json) {
  console.log(JSON.stringify({ url: base, client_location: location, results, exit_code: code }));
}
process.exit(code);
