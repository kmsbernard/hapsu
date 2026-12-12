/**
 * `pnpm harness measure mixpanel-import` — the live measurements of
 * docs/designs/remote-mixpanel-import.md §3.8 (items 1–12) and the items deferred from #230,
 * #231 and #232, against the `mixpanel/scratch` project only (issue #233 phase 2).
 *
 * Without `--confirm-live` it prints the plan and makes no request. With it, each selected step
 * writes synthetic data to `scratch` (run-tagged IDs, `example.com` emails, `$ip: 0` on profiles,
 * `ip=0` on `/track`), reads it back, and records only sanitized facts: counts, key names, shape
 * classes, status codes, header names and timings. No ID, email, token, secret, project ID or
 * property value is ever written to stdout or to the report.
 *
 * Credentials come only from the harness state directory (`credentials.env`, or the environment
 * through `inspectStateDir`): `HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN`,
 * `HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_USER`, `HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_SECRET`
 * and, for item 11 only, `HAPSU_HARNESS_MIXPANEL_SCRATCH_CONSUMER_USER` / `_CONSUMER_SECRET`.
 */
import fs from "node:fs";
import https from "node:https";
import zlib from "node:zlib";
import {
  MixpanelProjectTimezone,
  MixpanelTimezoneGuard,
  normalizeStoredMixpanelProfile,
  storedMixpanelTimes,
  TIMEZONE_MISMATCH_MAX_RATIO,
} from "../../apps/ingest/src/adapters/mixpanel/index.ts";
import type { HarnessProjectEntry } from "../core/index.ts";
import { consumeProjectBudget } from "./ledger.ts";
import { inspectStateDir } from "./state-dir.ts";

export type MeasureStepId =
  | "send-events"
  | "export-scan"
  | "empty-gzip"
  | "profiles-seed"
  | "profiles-query"
  | "session-expiry"
  | "consumer-role"
  | "profiles-memory";

export interface MeasureStepPlan {
  readonly id: MeasureStepId;
  /** Design §3.8 items and deferred issue items this step answers. */
  readonly answers: readonly string[];
  readonly writes: string;
  readonly reads: string;
  /** Requests counted against Mixpanel's 60 per hour query/export limits. */
  readonly quotaRequests: number;
  readonly cost: string;
}

export const MEASURE_STEPS: readonly MeasureStepPlan[] = [
  {
    id: "send-events",
    answers: [
      "§3.8 #1 $create_alias / $merge exported",
      "§3.8 #2 anonymous distinct_id shape",
      "§3.8 #3 server-added keys, /import row shape",
      "§3.8 #4 $mp_api_timestamp_ms presence and clock",
      "#230 $distinct_id_before_identity / $is_reshuffled / $preshuffle_distinct_id server-added?",
      "#232 delivery lag s - t for the 30-minute median probe rule",
    ],
    writes: "scratch: 5 /track events, 2 /import events ($merge and one plain), run-tagged",
    reads: "scratch: Raw Data Export of today (UTC), polled up to 5 times",
    quotaRequests: 5,
    cost: "free (Mixpanel free plan); no Cloudflare",
  },
  {
    id: "export-scan",
    answers: [
      "§3.8 #4 stamp presence ratio over recent days",
      "§3.8 #5 export throughput (rows/s, bytes/s)",
      "#230 timezone run-guard minimum-row floor evidence",
      "#232 delivery lag distribution",
    ],
    writes: "nothing",
    reads: "scratch: Raw Data Export of the last --days days (default 7), one request",
    quotaRequests: 1,
    cost: "free; no Cloudflare",
  },
  {
    id: "empty-gzip",
    answers: ["#230 empty gzip-declared export body"],
    writes: "nothing",
    reads: "scratch: Raw Data Export of one day with no events, with Accept-Encoding: gzip",
    quotaRequests: 1,
    cost: "free; no Cloudflare",
  },
  {
    id: "profiles-seed",
    answers: ["prerequisite for §3.8 #6–#10 (needs more than 1,000 profiles for a second page)"],
    writes:
      "scratch: --profiles synthetic profiles (default 1,050) in /engage batches of 50, one anonymous $device: profile, one with push token keys",
    reads: "nothing",
    quotaRequests: 0,
    cost: "free (ingestion is not the 60/hour query limit); no Cloudflare",
  },
  {
    id: "profiles-query",
    answers: [
      "§3.8 #7 per-page quota headers",
      "§3.8 #8 total on every page",
      "§3.8 #9 $last_seen format and where= filter",
      "§3.8 #10 profile distinct_id shapes, server-added keys, IP / push token keys",
      "#231 $ios_devices / $android_devices key names",
    ],
    writes: "nothing",
    reads:
      "scratch: /api/query/engage readiness polls until this run's profiles are indexed (up to 5), then up to 3 pages, plus 1 filtered query",
    quotaRequests: 9,
    cost: "free; no Cloudflare",
  },
  {
    id: "session-expiry",
    answers: ["§3.8 #6 session_id lifetime, expired-session answer, frozen result set"],
    writes: "nothing",
    reads:
      "scratch: page 1 of one /engage session after each --session-waits delay (needs profiles-seed and profiles-query in the same invocation)",
    quotaRequests: 4,
    cost: "free; waits up to the sum of --session-waits (default 60+300+900 s)",
  },
  {
    id: "consumer-role",
    answers: ["§3.8 #11 Consumer role can call /engage"],
    writes: "nothing",
    reads:
      "scratch: /api/query/engage page 0 with the Consumer-role service account (needs profiles-seed and profiles-query in the same invocation)",
    quotaRequests: 1,
    cost: "free; skipped without a Consumer-role credential",
  },
  {
    id: "profiles-memory",
    answers: [
      "§3.8 #12 (local proxy only): normalizer heap for --memory-profiles synthetic profiles",
      "#231 memory for large snapshots (normalizer share; container load/compaction/GDPR rewrite needs a staging run)",
    ],
    writes: "nothing (local only)",
    reads: "nothing (local only)",
    quotaRequests: 0,
    cost: "local CPU only",
  },
];

// ---------------------------------------------------------------------------
// Pure sanitizers (unit-tested; they decide what may leave this process)
// ---------------------------------------------------------------------------

/** Shape class of an ID, never the ID itself. */
export function distinctIdShape(value: unknown, deviceId?: string): string {
  if (typeof value === "number") return "number";
  if (typeof value !== "string") return value === undefined ? "missing" : typeof value;
  if (value === "") return "empty";
  if (deviceId !== undefined && value === deviceId) return "bare_device_id";
  if (deviceId !== undefined && value === `$device:${deviceId}`) return "device_prefixed";
  if (value.startsWith("$device:")) return "device_prefixed_other";
  return "other_string";
}

/** Format class of a timestamp value, for `$last_seen` and friends. */
export function timestampFormat(value: unknown): string {
  if (typeof value === "number") return value > 1e12 ? "epoch_ms" : "epoch_s";
  if (typeof value !== "string") return value === undefined ? "missing" : typeof value;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value)) return "iso_no_offset";
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)) return "iso_utc_z";
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}:?\d{2}$/.test(value)) {
    return "iso_with_offset";
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+$/.test(value)) return "iso_fraction_no_offset";
  return "other_string";
}

/** Sorted key names of an object; values are dropped. */
export function keyNames(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  return Object.keys(value).sort();
}

export interface Distribution {
  readonly count: number;
  readonly min: number | null;
  readonly median: number | null;
  readonly p95: number | null;
  readonly max: number | null;
}

/** Order statistics of seconds; empty input gives nulls. */
export function distribution(values: readonly number[]): Distribution {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const at = (q: number) =>
    sorted.length === 0
      ? null
      : (sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))] ?? null);
  return {
    count: sorted.length,
    min: sorted[0] ?? null,
    median: at(0.5),
    p95: at(0.95),
    max: sorted.at(-1) ?? null,
  };
}

/**
 * IPv6 in full (8 groups) or compressed (`::`) form, not inside a longer word: `12:00:00` and
 * `std::string` are not addresses, `2001:db8::1`, `fe80::1` and `::ffff:192.0.2.1` are.
 */
export const IPV6 =
  /(?<![\w:.])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?|::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?::\d{1,3}(?:\.\d{1,3}){3})?(?![\w:])/gi;

/** Longest first, so `user:secret` and its Base64 form go before `user` alone. */
function bySecretLength(secrets: readonly string[]): string[] {
  return [...new Set(secrets)].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);
}

/**
 * Removes every known secret or identifier from a free-text vendor message. Redaction runs on
 * the whole text before it is cut to 300 characters: a cut first could leave a secret's prefix
 * too short for either the literal match or the opaque-token pattern.
 */
export function scrubText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of bySecretLength(secrets)) out = out.split(secret).join("<redacted>");
  out = out
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(IPV6, "<ip>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/\b\d{5,}\b/g, "<number>")
    .replace(/[A-Za-z0-9+/=_-]{24,}/g, "<opaque>");
  return out.slice(0, 300);
}

/** Every form a service account can take on the wire: the parts, the pair, the Basic token. */
export function credentialForms(user: string, secret: string): string[] {
  const pair = `${user}:${secret}`;
  return [user, secret, pair, Buffer.from(pair).toString("base64"), basic(user, secret)];
}

/** A finite number, else `null`: vendor fields that should be numbers never pass through raw. */
export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Identifier-like text we keep as is: key names, enum values, error codes. */
const SAFE_TOKEN = /^\$?[A-Za-z_][A-Za-z0-9_$:.-]{0,79}$/;

/**
 * Sanitizes a result value for the report: numbers, booleans and null pass; strings are kept
 * only when they are short identifiers with no known secret and no long digit run, and are
 * scrubbed otherwise; arrays and objects are walked (object keys too); anything else is null.
 */
export function sanitizeValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return sanitizeString(value, secrets);
  if (depth > 6) return null;
  if (Array.isArray(value))
    return value.slice(0, 200).map((v) => sanitizeValue(v, secrets, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 200)) {
      out[sanitizeString(k, secrets)] = sanitizeValue(v, secrets, depth + 1);
    }
    return out;
  }
  return null;
}

function sanitizeString(value: string, secrets: readonly string[]): string {
  const known = bySecretLength(secrets).some((secret) => value.includes(secret));
  // An identifier-shaped IPv6 address (`fe80::1`) is still an address, not a key name.
  IPV6.lastIndex = 0;
  const address = IPV6.test(value);
  IPV6.lastIndex = 0;
  if (!known && !address && SAFE_TOKEN.test(value) && !/\d{5,}/.test(value)) return value;
  return scrubText(value, secrets);
}

/**
 * Timezone run-guard evidence on prefixes of one export: the guard's verdict and ratio after the
 * first N two-stamp rows. Shows how many rows a verdict needs before it stops moving (#230).
 */
export function guardFloorEvidence(
  records: readonly unknown[],
  prefixes: readonly number[] = [10, 25, 50, 100, 250, 500, 1000, 5000],
): {
  readonly rows: number;
  readonly rowsWithBothStamps: number;
  readonly rowsAhead: number;
  readonly mismatch: boolean;
  readonly maxRatio: number;
  readonly byPrefix: readonly {
    readonly twoStampRows: number;
    readonly rowsAhead: number;
    readonly mismatch: boolean;
  }[];
} {
  const zone = new MixpanelProjectTimezone("UTC");
  const guard = new MixpanelTimezoneGuard();
  const byPrefix: { twoStampRows: number; rowsAhead: number; mismatch: boolean }[] = [];
  const wanted = [...prefixes].sort((a, b) => a - b);
  for (const record of records) {
    guard.observe(storedMixpanelTimes(record, zone));
    const next = wanted[0];
    if (next !== undefined && guard.rowsWithBothStamps === next) {
      byPrefix.push({
        twoStampRows: guard.rowsWithBothStamps,
        rowsAhead: guard.rowsAhead,
        mismatch: guard.mismatch,
      });
      wanted.shift();
    }
  }
  return {
    rows: records.length,
    rowsWithBothStamps: guard.rowsWithBothStamps,
    rowsAhead: guard.rowsAhead,
    mismatch: guard.mismatch,
    maxRatio: TIMEZONE_MISMATCH_MAX_RATIO,
    byPrefix,
  };
}

/** Delivery lag `s - t` in seconds and stamp presence over exported records (UTC project). */
export function lagEvidence(records: readonly unknown[]): {
  readonly rows: number;
  readonly withApiStamp: number;
  readonly withProcessingStamp: number;
  readonly lagSeconds: Distribution;
} {
  const zone = new MixpanelProjectTimezone("UTC");
  let withApiStamp = 0;
  let withProcessingStamp = 0;
  const lags: number[] = [];
  for (const record of records) {
    const props =
      typeof record === "object" && record !== null
        ? ((record as { properties?: Record<string, unknown> }).properties ?? {})
        : {};
    if (typeof props.$mp_api_timestamp_ms === "number") withApiStamp++;
    if (typeof props.mp_processing_time_ms === "number") withProcessingStamp++;
    const times = storedMixpanelTimes(record, zone);
    if (times.eventMicros !== null && times.stampMicros !== null) {
      lags.push((times.stampMicros - times.eventMicros) / 1e6);
    }
  }
  return {
    rows: records.length,
    withApiStamp,
    withProcessingStamp,
    lagSeconds: distribution(lags),
  };
}

// ---------------------------------------------------------------------------
// Arguments and plan
// ---------------------------------------------------------------------------

export interface MeasureArgs {
  readonly confirmLive: boolean;
  readonly steps: readonly MeasureStepId[];
  readonly out: string | null;
  readonly markdown: boolean;
  readonly days: number;
  readonly profiles: number;
  readonly memoryProfiles: number;
  readonly sessionWaits: readonly number[];
  readonly emptyDay: string | null;
}

/** Steps that read the profiles profiles-seed wrote in this invocation. */
export const PROFILE_DEPENDENT_STEPS: readonly MeasureStepId[] = [
  "profiles-query",
  "session-expiry",
  "consumer-role",
];

export function parseMeasureArgs(argv: readonly string[]): MeasureArgs | { error: string } {
  const [target, ...rest] = argv;
  if (target !== "mixpanel-import") {
    return {
      error:
        "Usage: pnpm harness measure mixpanel-import [--confirm-live] [--only a,b] [--out PATH] [--markdown] [--days N] [--profiles N] [--memory-profiles N] [--session-waits 60,300,900] [--empty-day YYYY-MM-DD]",
    };
  }
  const all = MEASURE_STEPS.map((s) => s.id);
  let steps: MeasureStepId[] = [...all];
  let out: string | null = null;
  let confirmLive = false;
  let markdown = false;
  let days = 7;
  let profiles = 1_050;
  let memoryProfiles = 100_000;
  let sessionWaits = [60, 300, 900];
  let emptyDay: string | null = null;
  const num = (v: string | undefined, name: string, min: number, max: number) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max)
      throw new Error(`${name} must be ${min}..${max}`);
    return n;
  };
  try {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      const value = rest[i + 1];
      if (arg === "--confirm-live") confirmLive = true;
      else if (arg === "--markdown") markdown = true;
      else if (arg === "--out") {
        out = value ?? null;
        i++;
      } else if (arg === "--only") {
        const ids = (value ?? "").split(",").filter(Boolean);
        const unknown = ids.filter((id) => !all.includes(id as MeasureStepId));
        if (ids.length === 0 || unknown.length > 0) {
          return { error: `--only takes step ids from: ${all.join(", ")}` };
        }
        steps = ids as MeasureStepId[];
        i++;
      } else if (arg === "--days") {
        days = num(value, "--days", 1, 30);
        i++;
      } else if (arg === "--profiles") {
        profiles = num(value, "--profiles", 1, 5_000);
        i++;
      } else if (arg === "--memory-profiles") {
        memoryProfiles = num(value, "--memory-profiles", 1, 2_000_000);
        i++;
      } else if (arg === "--session-waits") {
        sessionWaits = (value ?? "").split(",").map((v) => num(v, "--session-waits", 0, 3_600));
        i++;
      } else if (arg === "--empty-day") {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "")) return { error: "--empty-day is YYYY-MM-DD" };
        emptyDay = value ?? null;
        i++;
      } else return { error: `Unknown option ${arg}` };
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  // These steps read the profiles that profiles-seed wrote under this invocation's run ID, after
  // profiles-query saw them indexed. A run ID is never reused across invocations.
  const needsSeed = steps.filter((id) => PROFILE_DEPENDENT_STEPS.includes(id));
  if (needsSeed.length > 0 && !steps.includes("profiles-seed")) {
    return {
      error: `${needsSeed.join(", ")} need profiles-seed in the same invocation (they read the profiles it writes under this run's ID)`,
    };
  }
  if (needsSeed.some((id) => id !== "profiles-query") && !steps.includes("profiles-query")) {
    return {
      error:
        "session-expiry and consumer-role need profiles-query in the same invocation (it waits until the seeded profiles are indexed)",
    };
  }
  return {
    confirmLive,
    steps,
    out,
    markdown,
    days,
    profiles,
    memoryProfiles,
    sessionWaits,
    emptyDay,
  };
}

// ---------------------------------------------------------------------------
// Live runner
// ---------------------------------------------------------------------------

export interface MeasureDeps {
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
  readonly env: NodeJS.ProcessEnv;
  /** Raw GET without transparent decompression (empty-gzip step). */
  readonly rawGet: (
    url: string,
    headers: Readonly<Record<string, string>>,
  ) => Promise<{ status: number; headers: Record<string, string>; body: Buffer }>;
}

export interface StepResult {
  readonly id: MeasureStepId;
  readonly status:
    | "OBSERVED"
    | "NOT_RUN"
    | "BLOCKED_ENV"
    | "BLOCKED_CREDENTIALS"
    | "BLOCKED_RATE_LIMIT"
    | "ERROR";
  readonly answers: readonly string[];
  readonly detail?: string;
  readonly results?: Record<string, unknown>;
}

export interface MeasureReport {
  readonly schema: 1;
  readonly service: "mixpanel";
  readonly role: "scratch";
  readonly started_at: string;
  readonly finished_at: string;
  readonly region: string | null;
  readonly live: boolean;
  readonly steps: readonly StepResult[];
}

class StepBlocked extends Error {
  readonly status: StepResult["status"];
  constructor(status: StepResult["status"], message: string) {
    super(message);
    this.status = status;
  }
}

const QUERY_HOSTS: Readonly<Record<string, string>> = {
  us: "https://mixpanel.com",
  eu: "https://eu.mixpanel.com",
  in: "https://in.mixpanel.com",
};

function regionOf(exportHost: string): string {
  const host = new URL(exportHost).hostname;
  if (host.includes("-eu") || host.startsWith("eu.")) return "eu";
  if (host.includes("-in") || host.startsWith("in.")) return "in";
  return "us";
}

function basic(user: string, secret: string): string {
  return `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
}

function rateHeaderNames(headers: Headers | Record<string, string>): string[] {
  const names = headers instanceof Headers ? [...headers.keys()] : Object.keys(headers);
  return names.filter((n) => /rate|retry-after|quota/i.test(n)).sort();
}

interface Ctx {
  readonly deps: MeasureDeps;
  readonly project: HarnessProjectEntry;
  readonly token: string;
  readonly user: string;
  readonly secret: string;
  readonly runId: string;
  readonly region: string;
  readonly stateDir: string;
  readonly secrets: readonly string[];
  /** What earlier steps of this invocation established; later steps check it. */
  readonly run: { seededProfiles: number | null; profilesIndexed: boolean };
  /** Credentials a step loads itself (Consumer role); redacted from the whole report. */
  readonly extraSecrets: string[];
}

/** Polls before profiles-query reads the seeded profiles: /engage indexing is asynchronous. */
export const PROFILE_INDEX_WAITS_SECONDS: readonly number[] = [30, 60, 120, 240, 480];

function requireSeeded(ctx: Ctx): number {
  if (ctx.run.seededProfiles === null) {
    throw new StepBlocked(
      "BLOCKED_ENV",
      "profiles-seed did not complete in this invocation; its profiles are what this step reads",
    );
  }
  return ctx.run.seededProfiles;
}

function requireIndexed(ctx: Ctx): void {
  requireSeeded(ctx);
  if (!ctx.run.profilesIndexed) {
    throw new StepBlocked(
      "BLOCKED_ENV",
      "profiles-query did not see this run's profiles indexed; this step would read none",
    );
  }
}

function spend(ctx: Ctx, op: string): void {
  const budget = consumeProjectBudget({
    stateDir: ctx.stateDir,
    service: "mixpanel",
    role: "scratch",
    limitPerHour: 55,
    op: `measure:${ctx.runId}:${op}`,
  });
  if (!budget.ok) throw new StepBlocked("BLOCKED_RATE_LIMIT", "scratch hourly budget exhausted");
}

async function exportRange(
  ctx: Ctx,
  from: string,
  to: string,
): Promise<{
  status: number;
  ms: number;
  bytes: number;
  records: unknown[];
  rateHeaders: string[];
}> {
  spend(ctx, `export:${from}..${to}`);
  const host = (ctx.project.export_host ?? "https://data.mixpanel.com").replace(/\/$/, "");
  const params = new URLSearchParams({
    project_id: ctx.project.project_id,
    from_date: from,
    to_date: to,
    time_in_ms: "true",
  });
  const t0 = Date.now();
  const res = await ctx.deps.fetch(`${host}/api/2.0/export?${params}`, {
    headers: { Authorization: basic(ctx.user, ctx.secret), Accept: "text/plain" },
  });
  const text = await res.text();
  const ms = Date.now() - t0;
  if (res.status === 429) throw new StepBlocked("BLOCKED_RATE_LIMIT", "export returned 429");
  if (res.status === 401 || res.status === 403) {
    throw new StepBlocked("BLOCKED_CREDENTIALS", `export returned ${res.status}`);
  }
  const records: unknown[] = [];
  if (res.ok) {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // counted below as bytes only
      }
    }
  }
  return {
    status: res.status,
    ms,
    bytes: Buffer.byteLength(text),
    records,
    rateHeaders: rateHeaderNames(res.headers),
  };
}

async function postIngest(
  ctx: Ctx,
  path: "/track" | "/engage" | "/import",
  records: readonly unknown[],
): Promise<{ status: number; verboseStatus: number | null; error: string | null }> {
  const host = ctx.project.host.replace(/\/$/, "");
  const isImport = path === "/import";
  // `ip=0` on /track: Mixpanel adds no location from this machine's address.
  const query = isImport
    ? `strict=1&project_id=${encodeURIComponent(ctx.project.project_id)}`
    : path === "/track"
      ? "verbose=1&ip=0"
      : "verbose=1";
  const res = await ctx.deps.fetch(`${host}${path}?${query}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(isImport ? { Authorization: basic(ctx.user, ctx.secret) } : {}),
    },
    body: JSON.stringify(records),
  });
  const text = await res.text();
  if (res.status === 429) throw new StepBlocked("BLOCKED_RATE_LIMIT", `${path} returned 429`);
  if (res.status === 401 || res.status === 403) {
    throw new StepBlocked("BLOCKED_CREDENTIALS", `${path} returned ${res.status}`);
  }
  let parsed: { status?: unknown; error?: unknown } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    parsed = {};
  }
  return {
    status: res.status,
    verboseStatus: numberOrNull(parsed.status),
    error: typeof parsed.error === "string" ? scrubText(parsed.error, ctx.secrets) : null,
  };
}

async function engageQuery(
  ctx: Ctx,
  form: Readonly<Record<string, string>>,
  auth?: { user: string; secret: string },
): Promise<{ status: number; ms: number; body: Record<string, unknown>; rateHeaders: string[] }> {
  spend(ctx, `engage:${form.page ?? "0"}`);
  const host = QUERY_HOSTS[ctx.region] ?? "https://mixpanel.com";
  const t0 = Date.now();
  const res = await ctx.deps.fetch(
    `${host}/api/query/engage?project_id=${encodeURIComponent(ctx.project.project_id)}`,
    {
      method: "POST",
      headers: {
        Authorization: basic(auth?.user ?? ctx.user, auth?.secret ?? ctx.secret),
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams(form).toString(),
    },
  );
  const text = await res.text();
  const ms = Date.now() - t0;
  if (res.status === 429) throw new StepBlocked("BLOCKED_RATE_LIMIT", "/engage returned 429");
  // A refusal of the scratch account stops the run. The Consumer-role probe passes its own
  // account and records 401/403 as its answer instead.
  if (!auth && (res.status === 401 || res.status === 403)) {
    throw new StepBlocked("BLOCKED_CREDENTIALS", `/engage returned ${res.status}`);
  }
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: res.status, ms, body, rateHeaders: rateHeaderNames(res.headers) };
}

const RUN_TAG = "hapsu_measure_run";

function filterRun(runId: string): string {
  return `properties["${RUN_TAG}"] == "${runId}"`;
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function stepSendEvents(ctx: Ctx): Promise<Record<string, unknown>> {
  const { runId } = ctx;
  const nowSec = Math.floor(ctx.deps.now().getTime() / 1000);
  const deviceId = `hapsu-measure-${runId}-device`;
  const userId = `hapsu-measure-${runId}-user`;
  const base = { token: ctx.token, [RUN_TAG]: runId, mp_lib: "python", $lib_version: "measure" };
  const sent: { label: string; event: string; properties: Record<string, unknown> }[] = [
    {
      label: "anon_device_only",
      event: "measure_anon",
      properties: { ...base, time: nowSec - 4, $device_id: deviceId, $insert_id: `${runId}a1` },
    },
    {
      label: "identified_both_ids",
      event: "measure_identified",
      properties: {
        ...base,
        time: nowSec - 3,
        distinct_id: userId,
        $user_id: userId,
        $device_id: deviceId,
        $insert_id: `${runId}a2`,
      },
    },
    {
      label: "identify",
      event: "$identify",
      properties: {
        ...base,
        time: nowSec - 2,
        distinct_id: userId,
        $identified_id: userId,
        $anon_id: `$device:${deviceId}`,
        $insert_id: `${runId}a3`,
      },
    },
    {
      label: "create_alias",
      event: "$create_alias",
      properties: {
        ...base,
        time: nowSec - 1,
        distinct_id: `hapsu-measure-${runId}-prev`,
        alias: `hapsu-measure-${runId}-alias`,
        $insert_id: `${runId}a4`,
      },
    },
    {
      label: "plain_track",
      event: "measure_plain",
      properties: { ...base, time: nowSec, distinct_id: userId, $insert_id: `${runId}a5` },
    },
  ];
  const sendMs = ctx.deps.now().getTime();
  // `label` names a case for this file only; Mixpanel receives plain {event, properties}.
  const track = await postIngest(
    ctx,
    "/track",
    sent.map(({ event, properties }) => ({ event, properties })),
  );
  const { token: _t, ...importBase } = base;
  const imported = [
    {
      event: "$merge",
      properties: {
        ...importBase,
        time: nowSec,
        distinct_id: `hapsu-measure-${runId}-merge-a`,
        $distinct_ids: [`hapsu-measure-${runId}-merge-a`, `hapsu-measure-${runId}-merge-b`],
        $insert_id: `${runId}b1`,
      },
    },
    {
      event: "measure_import",
      properties: { ...importBase, time: nowSec, distinct_id: userId, $insert_id: `${runId}b2` },
    },
  ];
  const imp = await postIngest(ctx, "/import", imported);

  const day = utcDay(ctx.deps.now());
  let found: Record<string, unknown>[] = [];
  const polls: { status: number; ms: number; matched: number }[] = [];
  for (const waitMs of [30_000, 60_000, 120_000, 240_000, 480_000]) {
    await ctx.deps.sleep(waitMs);
    const res = await exportRange(ctx, day, day);
    found = res.records.filter(
      (r) =>
        typeof r === "object" &&
        r !== null &&
        (r as { properties?: Record<string, unknown> }).properties?.[RUN_TAG] === runId,
    ) as Record<string, unknown>[];
    polls.push({ status: res.status, ms: res.ms, matched: found.length });
    if (found.length >= sent.length + imported.length - 1) break;
  }

  const sentKeys = new Set<string>();
  for (const s of [...sent, ...imported])
    for (const k of Object.keys(s.properties)) sentKeys.add(k);
  const byName = new Map<string, Record<string, unknown>>();
  for (const r of found)
    byName.set(String(r.event), (r.properties ?? {}) as Record<string, unknown>);
  const serverAdded = new Set<string>();
  for (const props of byName.values()) {
    for (const k of Object.keys(props)) if (!sentKeys.has(k)) serverAdded.add(k);
  }
  const anon = byName.get("measure_anon");
  const stampVsSend: number[] = [];
  for (const props of byName.values()) {
    if (typeof props.$mp_api_timestamp_ms === "number") {
      stampVsSend.push((props.$mp_api_timestamp_ms - sendMs) / 1000);
    }
  }
  return {
    track: { status: track.status, verbose_status: track.verboseStatus, error: track.error },
    import: { status: imp.status, error: imp.error },
    export_polls: polls,
    exported_event_names: [...byName.keys()].sort(),
    item1_create_alias_exported: byName.has("$create_alias"),
    item1_merge_exported: byName.has("$merge"),
    identify_exported: byName.has("$identify"),
    item2_anonymous_distinct_id_shape: distinctIdShape(anon?.distinct_id, deviceId),
    item3_server_added_keys: [...serverAdded].sort(),
    item3_import_row_keys: keyNames(byName.get("measure_import")),
    item3_track_row_keys: keyNames(byName.get("measure_plain")),
    deferred_230_identity_keys_present: Object.fromEntries(
      ["$distinct_id_before_identity", "$is_reshuffled", "$preshuffle_distinct_id"].map((k) => [
        k,
        serverAdded.has(k),
      ]),
    ),
    item4_api_stamp_minus_send_seconds: distribution(stampVsSend),
    deferred_232_delivery_lag: lagEvidence(found),
  };
}

async function stepExportScan(ctx: Ctx, days: number): Promise<Record<string, unknown>> {
  const to = utcDay(ctx.deps.now());
  const from = utcDay(new Date(ctx.deps.now().getTime() - (days - 1) * 86_400_000));
  const res = await exportRange(ctx, from, to);
  return {
    days,
    status: res.status,
    rows: res.records.length,
    bytes: res.bytes,
    ms: res.ms,
    item5_rows_per_second: res.ms > 0 ? Math.round((res.records.length * 1000) / res.ms) : null,
    item5_bytes_per_second: res.ms > 0 ? Math.round((res.bytes * 1000) / res.ms) : null,
    rate_limit_header_names: res.rateHeaders,
    item4_and_232_lag: lagEvidence(res.records),
    deferred_230_guard_floor: guardFloorEvidence(res.records),
  };
}

async function stepEmptyGzip(ctx: Ctx, emptyDay: string | null): Promise<Record<string, unknown>> {
  spend(ctx, "empty-gzip");
  const day = emptyDay ?? utcDay(new Date(ctx.deps.now().getTime() + 86_400_000));
  const host = (ctx.project.export_host ?? "https://data.mixpanel.com").replace(/\/$/, "");
  const params = new URLSearchParams({
    project_id: ctx.project.project_id,
    from_date: day,
    to_date: day,
  });
  const res = await ctx.deps.rawGet(`${host}/api/2.0/export?${params}`, {
    Authorization: basic(ctx.user, ctx.secret),
    "Accept-Encoding": "gzip",
  });
  if (res.status === 429)
    throw new StepBlocked("BLOCKED_RATE_LIMIT", "empty-day export returned 429");
  if (res.status === 401 || res.status === 403) {
    throw new StepBlocked("BLOCKED_CREDENTIALS", `empty-day export returned ${res.status}`);
  }
  let gunzip: string;
  try {
    gunzip = `ok:${zlib.gunzipSync(res.body).length}_bytes`;
  } catch (err) {
    gunzip = `throws:${err instanceof Error ? ((err as NodeJS.ErrnoException).code ?? err.name) : "error"}`;
  }
  return {
    day_kind: emptyDay ? "given" : "tomorrow_utc",
    status: res.status,
    content_encoding: res.headers["content-encoding"] ?? null,
    content_length_header: res.headers["content-length"] ?? null,
    raw_body_bytes: res.body.length,
    gunzip_result: gunzip,
  };
}

async function stepProfilesSeed(ctx: Ctx, count: number): Promise<Record<string, unknown>> {
  const records: Record<string, unknown>[] = [];
  for (let i = 0; i < count; i++) {
    records.push({
      $token: ctx.token,
      $distinct_id: `hapsu-measure-${ctx.runId}-p${i}`,
      $ip: "0",
      $set: {
        [RUN_TAG]: ctx.runId,
        $email: `measure-${ctx.runId}-${i}@example.com`,
        $name: `Measure ${i}`,
        plan: i % 2 === 0 ? "free" : "pro",
      },
    });
  }
  records.push({
    $token: ctx.token,
    $distinct_id: `$device:hapsu-measure-${ctx.runId}-anon`,
    $ip: "0",
    $set: { [RUN_TAG]: ctx.runId, plan: "anon" },
  });
  const pushProfile = `hapsu-measure-${ctx.runId}-push`;
  records.push({
    $token: ctx.token,
    $distinct_id: pushProfile,
    $ip: "0",
    $set: { [RUN_TAG]: ctx.runId },
  });
  const unions = [
    {
      $token: ctx.token,
      $distinct_id: pushProfile,
      $ip: "0",
      $union: {
        $ios_devices: ["0000synthetic-ios-token"],
        $android_devices: ["0000synthetic-fcm"],
      },
    },
  ];
  const statuses: number[] = [];
  let refused = 0;
  for (let i = 0; i < records.length; i += 50) {
    const res = await postIngest(ctx, "/engage", records.slice(i, i + 50));
    statuses.push(res.status);
    if (res.verboseStatus !== 1) refused++;
  }
  const union = await postIngest(ctx, "/engage", unions);
  if (refused === 0) ctx.run.seededProfiles = records.length;
  return {
    profiles_sent: records.length,
    batches: statuses.length,
    batch_statuses: [...new Set(statuses)].sort(),
    batches_refused: refused,
    push_token_union_status: union.status,
    push_token_union_verbose_status: union.verboseStatus,
  };
}

interface EnginePage {
  readonly status: number;
  readonly ms: number;
  readonly page: number | null;
  readonly pageSize: number | null;
  readonly total: number | null;
  readonly totalPresent: boolean;
  readonly hasSession: boolean;
  readonly results: number;
  readonly rateHeaders: readonly string[];
  readonly error: string | null;
}

function pageSummary(ctx: Ctx, res: Awaited<ReturnType<typeof engageQuery>>): EnginePage {
  const results = Array.isArray(res.body.results) ? res.body.results.length : 0;
  return {
    status: res.status,
    ms: res.ms,
    page: numberOrNull(res.body.page),
    pageSize: numberOrNull(res.body.page_size),
    total: numberOrNull(res.body.total),
    totalPresent: res.body.total !== undefined,
    hasSession: typeof res.body.session_id === "string",
    results,
    rateHeaders: res.rateHeaders,
    error: typeof res.body.error === "string" ? scrubText(res.body.error, ctx.secrets) : null,
  };
}

async function waitForIndexedProfiles(
  ctx: Ctx,
  expected: number,
): Promise<{ polls: number; waited_seconds: number; last_total: number | null; ready: boolean }> {
  const where = filterRun(ctx.runId);
  let waited = 0;
  let lastTotal: number | null = null;
  let polls = 0;
  for (const waitSec of PROFILE_INDEX_WAITS_SECONDS) {
    await ctx.deps.sleep(waitSec * 1000);
    waited += waitSec;
    polls++;
    const res = await engageQuery(ctx, { where });
    lastTotal = numberOrNull(res.body.total);
    if (res.status === 200 && lastTotal !== null && lastTotal >= expected) {
      return { polls, waited_seconds: waited, last_total: lastTotal, ready: true };
    }
  }
  return { polls, waited_seconds: waited, last_total: lastTotal, ready: false };
}

async function stepProfilesQuery(ctx: Ctx): Promise<Record<string, unknown>> {
  const expected = requireSeeded(ctx);
  const indexWait = await waitForIndexedProfiles(ctx, expected);
  if (!indexWait.ready) {
    throw new StepBlocked(
      "BLOCKED_ENV",
      `seeded profiles not indexed after ${indexWait.waited_seconds} s (${indexWait.polls} polls, last total ${indexWait.last_total ?? "none"} of ${expected}); nothing measured`,
    );
  }
  ctx.run.profilesIndexed = true;
  const where = filterRun(ctx.runId);
  const pages: EnginePage[] = [];
  const profiles: Record<string, unknown>[] = [];
  let session: string | undefined;
  for (let page = 0; page < 3; page++) {
    const res = await engageQuery(ctx, {
      where,
      ...(session ? { session_id: session, page: String(page) } : {}),
    });
    pages.push(pageSummary(ctx, res));
    if (res.status !== 200) break;
    if (typeof res.body.session_id === "string") session = res.body.session_id;
    const results = Array.isArray(res.body.results) ? res.body.results : [];
    profiles.push(...(results as Record<string, unknown>[]));
    const size = typeof res.body.page_size === "number" ? res.body.page_size : 1000;
    if (results.length < size) break;
  }

  const sentTraitKeys = new Set([RUN_TAG, "$email", "$name", "plan"]);
  const serverKeys = new Set<string>();
  const shapes = new Map<string, number>();
  const lastSeenFormats = new Map<string, number>();
  let pushProfileKeys: string[] = [];
  for (const p of profiles) {
    const props = (p.$properties ?? {}) as Record<string, unknown>;
    for (const k of Object.keys(props)) if (!sentTraitKeys.has(k)) serverKeys.add(k);
    const id = String(p.$distinct_id ?? "");
    const shape = id.startsWith("$device:") ? "device_prefixed" : distinctIdShape(p.$distinct_id);
    shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
    const f = timestampFormat(props.$last_seen);
    lastSeenFormats.set(f, (lastSeenFormats.get(f) ?? 0) + 1);
    if (id.endsWith("-push")) pushProfileKeys = keyNames(props);
  }

  // Item 9: the documented $last_seen filter against the same rows counted here.
  const cutoff = new Date(ctx.deps.now().getTime() - 3_600_000).toISOString().slice(0, 19);
  const filtered = await engageQuery(ctx, {
    where: `${where} and properties["$last_seen"] >= "${cutoff}"`,
  });
  const clientCount = profiles.filter((p) => {
    const v = ((p.$properties ?? {}) as Record<string, unknown>).$last_seen;
    return typeof v === "string" && v >= cutoff;
  }).length;
  const firstTotals = pages.map((p) => p.total);
  return {
    index_wait: { ...indexWait, expected_profiles: expected },
    pages: pages.map((p) => ({
      status: p.status,
      ms: p.ms,
      page: p.page,
      page_size: p.pageSize,
      total_present: p.totalPresent,
      results: p.results,
      session_id_present: p.hasSession,
      rate_limit_header_names: p.rateHeaders,
      error: p.error,
    })),
    item8_total_on_every_page: pages.every((p) => p.totalPresent),
    item8_total_constant: new Set(firstTotals.map(String)).size === 1,
    item8_total_equals_rows: firstTotals[0] === profiles.length,
    profiles_read: profiles.length,
    item9_last_seen_formats: Object.fromEntries(lastSeenFormats),
    item9_filter_cutoff_kind: "utc_wall_clock_no_offset",
    item9_filter_status: filtered.status,
    item9_filter_total: numberOrNull(filtered.body.total),
    item9_filter_results: Array.isArray(filtered.body.results)
      ? filtered.body.results.length
      : null,
    item9_client_side_count: clientCount,
    item10_distinct_id_shapes: Object.fromEntries(shapes),
    item10_server_added_trait_keys: [...serverKeys].sort(),
    item10_ip_keys_present: [...serverKeys].filter((k) => /(^|\$)ip$/i.test(k)),
    item10_push_profile_keys: pushProfileKeys,
    deferred_231_push_token_keys: pushProfileKeys.filter((k) => /devices$/.test(k)),
  };
}

async function stepSessionExpiry(
  ctx: Ctx,
  waits: readonly number[],
): Promise<Record<string, unknown>> {
  requireIndexed(ctx);
  const where = filterRun(ctx.runId);
  const first = await engageQuery(ctx, { where });
  const session = typeof first.body.session_id === "string" ? first.body.session_id : null;
  const firstTotal = numberOrNull(first.body.total);
  const observations: Record<string, unknown>[] = [];
  if (session) {
    for (const waitSec of waits) {
      await ctx.deps.sleep(waitSec * 1000);
      const res = await engageQuery(ctx, { where, session_id: session, page: "1" });
      const s = pageSummary(ctx, res);
      observations.push({
        waited_seconds: waitSec,
        status: s.status,
        results: s.results,
        total_same_as_page0: s.total === firstTotal,
        error: s.error,
      });
    }
  }
  return {
    page0_status: first.status,
    page0_session_id_present: session !== null,
    observations,
  };
}

async function stepConsumerRole(ctx: Ctx): Promise<Record<string, unknown> | null> {
  const { credentials } = inspectStateDir(ctx.deps.env);
  const user = credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_CONSUMER_USER;
  const secret = credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_CONSUMER_SECRET;
  if (!user || !secret) return null;
  requireIndexed(ctx);
  // The Consumer account's own forms join the redaction list for this step's output.
  ctx.extraSecrets.push(...credentialForms(user, secret));
  const res = await engageQuery(ctx, { where: filterRun(ctx.runId) }, { user, secret });
  const s = pageSummary({ ...ctx, secrets: [...ctx.secrets, ...ctx.extraSecrets] }, res);
  return { status: s.status, results: s.results, error: s.error };
}

/** Local proxy for §3.8 #12: normalizer heap for N synthetic profiles. No network. */
export async function measureProfileNormalizerMemory(
  count: number,
): Promise<Record<string, unknown>> {
  const zone = new MixpanelProjectTimezone("UTC");
  const before = process.memoryUsage();
  let peakHeap = before.heapUsed;
  let rows = 0;
  const t0 = Date.now();
  const kept: unknown[] = [];
  for (let i = 0; i < count; i++) {
    const outcome = await normalizeStoredMixpanelProfile(
      {
        $distinct_id: `synthetic-${i}`,
        $properties: {
          $email: `synthetic-${i}@example.com`,
          $name: `Synthetic ${i}`,
          plan: i % 3 === 0 ? "pro" : "free",
          $last_seen: "2026-12-01T10:00:00",
        },
      },
      { projectId: "proj_measure", snapshotDay: "2026-12-10", timezone: zone },
    );
    if (outcome.kind === "row") {
      rows++;
      kept.push(outcome.row);
    }
    if (i % 10_000 === 0) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
  }
  const after = process.memoryUsage();
  peakHeap = Math.max(peakHeap, after.heapUsed);
  return {
    scope:
      "local normalizer only, rows held in memory like one stage step; not the container load, compaction or GDPR rewrite",
    profiles: count,
    rows,
    ms: Date.now() - t0,
    heap_used_delta_mib: Math.round(((peakHeap - before.heapUsed) / 1_048_576) * 10) / 10,
    rss_delta_mib: Math.round(((after.rss - before.rss) / 1_048_576) * 10) / 10,
    rows_kept: kept.length,
  };
}

export async function runMeasurements(
  args: MeasureArgs,
  deps: MeasureDeps,
): Promise<MeasureReport> {
  const started = deps.now().toISOString();
  const plan = MEASURE_STEPS.filter((s) => args.steps.includes(s.id));
  const steps: StepResult[] = [];
  const notRun = (s: MeasureStepPlan, detail: string): StepResult => ({
    id: s.id,
    status: "NOT_RUN",
    answers: s.answers,
    detail,
  });

  if (!args.confirmLive) {
    for (const s of plan) {
      steps.push(
        s.id === "profiles-memory"
          ? notRun(s, "local step; runs with --confirm-live together with the plan")
          : notRun(
              s,
              `plan only (pass --confirm-live): writes ${s.writes}; reads ${s.reads}; ${s.quotaRequests} quota request(s); ${s.cost}`,
            ),
      );
    }
    return {
      schema: 1,
      service: "mixpanel",
      role: "scratch",
      started_at: started,
      finished_at: deps.now().toISOString(),
      region: null,
      live: false,
      steps,
    };
  }

  const { state, credentials } = inspectStateDir(deps.env);
  const project = state.projects?.projects.find(
    (p) => p.service === "mixpanel" && p.role === "scratch",
  );
  const token = credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN;
  const user = credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_USER;
  const secret = credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_SECRET;
  const blockedAll = (status: StepResult["status"], detail: string): MeasureReport => ({
    schema: 1,
    service: "mixpanel",
    role: "scratch",
    started_at: started,
    finished_at: deps.now().toISOString(),
    region: null,
    live: true,
    steps: plan.map((s) => ({ id: s.id, status, answers: s.answers, detail })),
  });
  if (!state.exists || !state.projects || state.projectsErrors.length > 0) {
    return blockedAll("BLOCKED_ENV", "harness state directory or projects.json missing or invalid");
  }
  if (state.credentialsModeError)
    return blockedAll("BLOCKED_CREDENTIALS", "credentials.env mode wider than 0600");
  if (project?.role !== "scratch") {
    return blockedAll("BLOCKED_ENV", 'no mixpanel project with role "scratch"');
  }
  if (!token || !user || !secret) {
    return blockedAll("BLOCKED_CREDENTIALS", "missing mixpanel scratch token or service account");
  }
  const region = regionOf(project.export_host ?? "https://data.mixpanel.com");
  const runId = `mm${deps.now().getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ctx: Ctx = {
    deps,
    project,
    token,
    user,
    secret,
    runId,
    region,
    stateDir: state.stateDir,
    secrets: [token, ...credentialForms(user, secret), project.project_id, runId],
    run: { seededProfiles: null, profilesIndexed: false },
    extraSecrets: [],
  };

  for (const s of plan) {
    try {
      let results: Record<string, unknown> | null;
      switch (s.id) {
        case "send-events":
          results = await stepSendEvents(ctx);
          break;
        case "export-scan":
          results = await stepExportScan(ctx, args.days);
          break;
        case "empty-gzip":
          results = await stepEmptyGzip(ctx, args.emptyDay);
          break;
        case "profiles-seed":
          results = await stepProfilesSeed(ctx, args.profiles);
          break;
        case "profiles-query":
          results = await stepProfilesQuery(ctx);
          break;
        case "session-expiry":
          results = await stepSessionExpiry(ctx, args.sessionWaits);
          break;
        case "consumer-role":
          results = await stepConsumerRole(ctx);
          break;
        case "profiles-memory":
          results = await measureProfileNormalizerMemory(args.memoryProfiles);
          break;
      }
      steps.push(
        results === null
          ? notRun(
              s,
              "no Consumer-role credential (HAPSU_HARNESS_MIXPANEL_SCRATCH_CONSUMER_USER/_SECRET)",
            )
          : {
              id: s.id,
              status: "OBSERVED",
              answers: s.answers,
              results: reportResults(s.id, results, [...ctx.secrets, ...ctx.extraSecrets]),
            },
      );
    } catch (err) {
      if (err instanceof StepBlocked) {
        steps.push({
          id: s.id,
          status: err.status,
          answers: s.answers,
          detail: scrubText(err.message, [...ctx.secrets, ...ctx.extraSecrets]),
        });
        // A rate limit or credential refusal stops the run; never retry in a loop.
        if (err.status === "BLOCKED_RATE_LIMIT" || err.status === "BLOCKED_CREDENTIALS") break;
      } else {
        const message = err instanceof Error ? err.name : "error";
        steps.push({ id: s.id, status: "ERROR", answers: s.answers, detail: message });
      }
    }
  }

  return {
    schema: 1,
    service: "mixpanel",
    role: "scratch",
    started_at: started,
    finished_at: deps.now().toISOString(),
    region,
    live: true,
    steps,
  };
}

/**
 * The only result fields that may reach stdout, `--out` or `--markdown`, per step. A field a
 * step returns that is not listed here is dropped; every listed value is sanitized.
 */
export const STEP_RESULT_FIELDS: Readonly<Record<MeasureStepId, readonly string[]>> = {
  "send-events": [
    "track",
    "import",
    "export_polls",
    "exported_event_names",
    "item1_create_alias_exported",
    "item1_merge_exported",
    "identify_exported",
    "item2_anonymous_distinct_id_shape",
    "item3_server_added_keys",
    "item3_import_row_keys",
    "item3_track_row_keys",
    "deferred_230_identity_keys_present",
    "item4_api_stamp_minus_send_seconds",
    "deferred_232_delivery_lag",
  ],
  "export-scan": [
    "days",
    "status",
    "rows",
    "bytes",
    "ms",
    "item5_rows_per_second",
    "item5_bytes_per_second",
    "rate_limit_header_names",
    "item4_and_232_lag",
    "deferred_230_guard_floor",
  ],
  "empty-gzip": [
    "day_kind",
    "status",
    "content_encoding",
    "content_length_header",
    "raw_body_bytes",
    "gunzip_result",
  ],
  "profiles-seed": [
    "profiles_sent",
    "batches",
    "batch_statuses",
    "batches_refused",
    "push_token_union_status",
    "push_token_union_verbose_status",
  ],
  "profiles-query": [
    "index_wait",
    "pages",
    "item8_total_on_every_page",
    "item8_total_constant",
    "item8_total_equals_rows",
    "profiles_read",
    "item9_last_seen_formats",
    "item9_filter_cutoff_kind",
    "item9_filter_status",
    "item9_filter_total",
    "item9_filter_results",
    "item9_client_side_count",
    "item10_distinct_id_shapes",
    "item10_server_added_trait_keys",
    "item10_ip_keys_present",
    "item10_push_profile_keys",
    "deferred_231_push_token_keys",
  ],
  "session-expiry": ["page0_status", "page0_session_id_present", "observations"],
  "consumer-role": ["status", "results", "error"],
  "profiles-memory": [
    "scope",
    "profiles",
    "rows",
    "ms",
    "heap_used_delta_mib",
    "rss_delta_mib",
    "rows_kept",
  ],
};

/** Keeps only the step's allow-listed fields and sanitizes each value. */
export function reportResults(
  id: MeasureStepId,
  results: Record<string, unknown>,
  secrets: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of STEP_RESULT_FIELDS[id]) {
    if (Object.hasOwn(results, field)) out[field] = sanitizeValue(results[field], secrets);
  }
  return out;
}

/** Markdown for docs/designs/remote-mixpanel-import.md §3.8: one row per step. */
export function formatMeasureMarkdown(report: MeasureReport): string {
  const lines = [
    `Measured ${report.started_at.slice(0, 10)} on mixpanel/scratch (${report.region ?? "region n/a"}), synthetic data only.`,
    "",
    "| Step | Answers | Status | Result |",
    "|---|---|---|---|",
  ];
  for (const step of report.steps) {
    const result = step.results
      ? JSON.stringify(step.results).replace(/\|/g, "\\|")
      : (step.detail ?? "");
    lines.push(`| \`${step.id}\` | ${step.answers.join("; ")} | ${step.status} | ${result} |`);
  }
  return `${lines.join("\n")}\n`;
}

function defaultRawGet(
  url: string,
  headers: Readonly<Record<string, string>>,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") out[k.toLowerCase()] = v;
        }
        resolve({ status: res.statusCode ?? 0, headers: out, body: Buffer.concat(chunks) });
      });
    });
    req.on("error", reject);
  });
}

export async function runMeasureCommand(
  argv: readonly string[],
  deps: MeasureDeps = {
    fetch,
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    env: process.env,
    rawGet: defaultRawGet,
  },
): Promise<number> {
  const args = parseMeasureArgs(argv);
  if ("error" in args) {
    console.error(args.error);
    return 1;
  }
  const report = await runMeasurements(args, deps);
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) fs.writeFileSync(args.out, text, { encoding: "utf8", mode: 0o600 });
  console.log(args.markdown ? formatMeasureMarkdown(report) : text);
  if (!report.live) return 2;
  return report.steps.some((s) => s.status.startsWith("BLOCKED") || s.status === "ERROR") ? 2 : 0;
}
