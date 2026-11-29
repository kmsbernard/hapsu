/**
 * Run configuration (stored in the run directory, never holds a secret) and the deterministic
 * schedule derived from it: event rate over time, bursts, faults and deploys.
 *
 * Secrets and account identifiers come only from the environment (see `envInputs`).
 */

import { FAULT_KINDS, type FaultKind, type Profile } from "./types.ts";

export interface RunConfig {
  readonly runId: string;
  /** Seed for every payload; equal to the run ID unless overridden. */
  readonly seed: string;
  readonly mode: "full" | "short";
  /** Wall-clock start (ms). */
  readonly startedAt: number;
  readonly durationS: number;
  readonly ingestUrl: string;
  /** Second Worker whose events `send()` fails while broken (optional). */
  readonly sendfailUrl: string | null;
  readonly projectId: string;
  readonly namespace: string;
  readonly steadyRate: number;
  readonly burstRate: number;
  readonly burstEveryS: number;
  readonly burstDurationS: number;
  readonly burstOffsetS: number;
  /** Steady traffic: request share per profile. */
  readonly steadyMix: Readonly<Record<Profile, number>>;
  /** Burst traffic above the steady rate: request share per profile (backend backfill). */
  readonly burstMix: Readonly<Record<Profile, number>>;
  /** [min, max] events per request. */
  readonly batch: Readonly<Record<Profile, readonly [number, number]>>;
  readonly burstBatch: readonly [number, number];
  /** Share of requests sent gzip-compressed, per profile. */
  readonly gzipShare: Readonly<Record<Profile, number>>;
  readonly identifyShare: number;
  readonly probeIntervalS: number;
  /** Every n-th probe is a PostHog `$identify`, so `identity_edges` freshness is measured too. */
  readonly probeIdentifyEvery: number;
  readonly pollIntervalS: number;
  readonly faultEveryS: number;
  readonly faultFirstAtS: number;
  readonly faultKinds: readonly FaultKind[];
  /** Traffic requests that carry broken events during one schema_violation fault. */
  readonly schemaViolationRequests: number;
  readonly ipFloodRequests: number;
  readonly byteFloodRequests: number;
  readonly sendfailWindowS: number;
  /** Share of new traffic requests routed to the send-failure Worker during its window. */
  readonly sendfailShare: number;
  readonly deployEveryS: number;
  readonly deployFirstAtS: number;
  readonly maxInflight: number;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly maxRetryAgeS: number;
  /** Worker MAX_BATCH_EVENTS (apps/ingest/wrangler.jsonc). */
  readonly maxBatchEvents: number;
  /** Rows may become visible this long after their last send attempt and still count. */
  readonly lateMarginS: number;
}

export const DEFAULT_STEADY_MIX: Record<Profile, number> = {
  "segment-rn": 0.35,
  "segment-py": 0.15,
  "posthog-rn": 0.35,
  "posthog-py": 0.15,
};

export const DEFAULT_BURST_MIX: Record<Profile, number> = {
  "segment-rn": 0,
  "segment-py": 0.5,
  "posthog-rn": 0,
  "posthog-py": 0.5,
};

/**
 * SDK batch defaults: Segment RN flushes at 20 events or 30 s, PostHog RN every 10 s or 20
 * events (one device sends small batches); the Python SDKs send up to 100 per request.
 */
export const DEFAULT_BATCH: Record<Profile, readonly [number, number]> = {
  "segment-rn": [1, 20],
  "segment-py": [5, 100],
  "posthog-rn": [1, 20],
  "posthog-py": [5, 100],
};

/** segment-analytics-python is used with gzip=True (brief 6.2); posthog-python's gzip is opt-in. */
export const DEFAULT_GZIP: Record<Profile, number> = {
  "segment-rn": 0,
  "segment-py": 1,
  "posthog-rn": 0,
  "posthog-py": 0.5,
};

export interface ConfigInput {
  readonly runId: string;
  readonly mode: "full" | "short";
  readonly startedAt: number;
  readonly ingestUrl: string;
  readonly sendfailUrl: string | null;
  readonly projectId: string;
  readonly namespace: string;
  readonly overrides?: Partial<RunConfig>;
}

export function makeConfig(input: ConfigInput): RunConfig {
  const full: RunConfig = {
    runId: input.runId,
    seed: input.runId,
    mode: input.mode,
    startedAt: input.startedAt,
    durationS: 24 * 3600 + 1800,
    ingestUrl: input.ingestUrl.replace(/\/$/, ""),
    sendfailUrl: input.sendfailUrl ? input.sendfailUrl.replace(/\/$/, "") : null,
    projectId: input.projectId,
    namespace: input.namespace,
    steadyRate: 50,
    burstRate: 1000,
    burstEveryS: 3600,
    burstDurationS: 30,
    burstOffsetS: 900,
    steadyMix: DEFAULT_STEADY_MIX,
    burstMix: DEFAULT_BURST_MIX,
    batch: DEFAULT_BATCH,
    burstBatch: [50, 100],
    gzipShare: DEFAULT_GZIP,
    identifyShare: 0.02,
    probeIntervalS: 20,
    probeIdentifyEvery: 3,
    pollIntervalS: 15,
    faultEveryS: 1200,
    faultFirstAtS: 600,
    faultKinds: FAULT_KINDS,
    schemaViolationRequests: 20,
    ipFloodRequests: 700,
    byteFloodRequests: 80,
    sendfailWindowS: 300,
    sendfailShare: 0.2,
    deployEveryS: 3 * 3600,
    deployFirstAtS: 2 * 3600 + 450,
    maxInflight: 64,
    timeoutMs: 30_000,
    maxAttempts: 15,
    maxRetryAgeS: 3600,
    maxBatchEvents: 1000,
    lateMarginS: 1800,
  };
  const short: Partial<RunConfig> = {
    durationS: 600,
    steadyRate: 10,
    burstRate: 300,
    burstEveryS: 100_000,
    burstDurationS: 30,
    burstOffsetS: 240,
    probeIntervalS: 10,
    pollIntervalS: 10,
    faultEveryS: 40,
    faultFirstAtS: 30,
    schemaViolationRequests: 5,
    sendfailWindowS: 40,
    sendfailShare: 0.5,
    deployEveryS: 100_000,
    deployFirstAtS: 330,
    maxRetryAgeS: 300,
    lateMarginS: 300,
  };
  return { ...full, ...(input.mode === "short" ? short : {}), ...input.overrides };
}

// --- rate schedule -----------------------------------------------------------------------------

export interface Window {
  readonly startS: number;
  readonly endS: number;
}

/** Burst windows that start within the run. */
export function burstWindows(c: RunConfig): Window[] {
  const out: Window[] = [];
  for (let s = c.burstOffsetS; s < c.durationS; s += c.burstEveryS) {
    out.push({ startS: s, endS: Math.min(s + c.burstDurationS, c.durationS) });
  }
  return out;
}

export function inBurst(c: RunConfig, elapsedS: number): boolean {
  if (elapsedS < c.burstOffsetS) return false;
  const into = (elapsedS - c.burstOffsetS) % c.burstEveryS;
  return into < c.burstDurationS;
}

/** Main-lane events the schedule asks for between run start and `elapsedS` (exact integral). */
export function scheduledEvents(c: RunConfig, elapsedS: number): number {
  const t = Math.max(0, Math.min(elapsedS, c.durationS));
  let burstSeconds = 0;
  for (const w of burstWindows(c)) {
    if (w.startS >= t) break;
    burstSeconds += Math.min(w.endS, t) - w.startS;
  }
  return c.steadyRate * t + (c.burstRate - c.steadyRate) * burstSeconds;
}

// --- fault and deploy schedule -----------------------------------------------------------------

export interface ScheduledAction {
  readonly atS: number;
  readonly action: "fault" | "deploy";
  readonly kind?: FaultKind;
  /** Position in the schedule, used as the action's identity in the ledger. */
  readonly index: number;
}

/**
 * Faults cycle through `faultKinds` every `faultEveryS`, deploys every `deployEveryS`. Nothing is
 * scheduled in the last `lateMarginS / 2` so every injected event is checked before the run ends.
 */
export function actionSchedule(c: RunConfig): ScheduledAction[] {
  const out: ScheduledAction[] = [];
  const last = c.durationS - Math.min(c.lateMarginS / 2, c.durationS * 0.1);
  let i = 0;
  for (let s = c.faultFirstAtS; s < last && c.faultKinds.length > 0; s += c.faultEveryS) {
    out.push({
      atS: s,
      action: "fault",
      kind: c.faultKinds[i % c.faultKinds.length] as FaultKind,
      index: i,
    });
    i++;
  }
  let d = 0;
  for (let s = c.deployFirstAtS; s < last; s += c.deployEveryS) {
    out.push({ atS: s, action: "deploy", index: d++ });
  }
  return out.sort((a, b) => a.atS - b.atS || (a.action === "deploy" ? 1 : -1));
}

// --- environment inputs ------------------------------------------------------------------------

export interface EnvInputs {
  readonly ingestUrl: string | undefined;
  readonly writeKey: string | undefined;
  readonly floodWriteKey: string | undefined;
  readonly sendfailUrl: string | undefined;
  readonly sendfailBreakCmd: string | undefined;
  readonly sendfailRestoreCmd: string | undefined;
  readonly deployCmd: string | undefined;
  readonly tailCmd: string | undefined;
  readonly projectId: string | undefined;
  readonly accountId: string | undefined;
  readonly apiToken: string | undefined;
  readonly sqlToken: string | undefined;
  readonly bucket: string | undefined;
  readonly namespace: string | undefined;
  readonly workerScript: string | undefined;
  readonly pipelineIds: string[];
}

export function envInputs(env: NodeJS.ProcessEnv = process.env): EnvInputs {
  const v = (name: string) => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };
  return {
    ingestUrl: v("P2_INGEST_URL"),
    writeKey: v("P2_WRITE_KEY"),
    floodWriteKey: v("P2_FLOOD_WRITE_KEY"),
    sendfailUrl: v("P2_SENDFAIL_URL"),
    sendfailBreakCmd: v("P2_SENDFAIL_BREAK_CMD"),
    sendfailRestoreCmd: v("P2_SENDFAIL_RESTORE_CMD"),
    deployCmd: v("P2_DEPLOY_CMD"),
    tailCmd: v("P2_TAIL_CMD"),
    projectId: v("P2_PROJECT_ID"),
    accountId: v("CF_ACCOUNT_ID"),
    apiToken: v("CF_API_TOKEN"),
    sqlToken: v("P2_SQL_TOKEN") ?? v("CF_API_TOKEN"),
    bucket: v("P2_BUCKET") ?? v("HAPSU_STACK_BUCKET"),
    namespace: v("P2_NAMESPACE") ?? v("HAPSU_STACK_NAMESPACE"),
    workerScript: v("P2_WORKER_SCRIPT"),
    pipelineIds: (v("P2_PIPELINE_IDS") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

/** Values that must never appear in files the harness writes. */
export function secretValues(inputs: EnvInputs): string[] {
  return [
    inputs.writeKey,
    inputs.floodWriteKey,
    inputs.apiToken,
    inputs.sqlToken,
    inputs.accountId,
  ].filter((s): s is string => typeof s === "string" && s.length >= 4);
}

export function redact(text: string, secrets: readonly string[]): string {
  let out = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  for (const s of secrets) out = out.split(s).join("[redacted]");
  return out;
}
