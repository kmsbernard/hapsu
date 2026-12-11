/**
 * Recording proxy for the React Native SDK recordings (task I8).
 *
 *   node --experimental-strip-types harness/recorders/rn/recorder/recorder.ts [options]
 *
 *   --port <n>         listen port (default 8787)
 *   --host <addr>      listen address (default 0.0.0.0, so a phone on the same Wi-Fi reaches it)
 *   --session <name>   session folder name (default: date and time)
 *   --upstream <x>     `worker` (default: local hapsu-ingest) or an http(s) base URL
 *   --no-adb           do not run `adb reverse` for connected Android devices
 *
 * Every request the SDKs make is recorded under sessions/<session>/<NN>-<scenario>/:
 * requests.jsonl (one line per request: method, path, query, headers and body with every key
 * replaced by the fake one, raw gzip bytes, timing, attempt number, the answer, and the rows the
 * Worker produced), timeline.jsonl (steps, phases, plan changes, app starts, app state changes)
 * and run.json (what ran, on which device). Requests outside a scenario go to `00-unscoped`.
 *
 * The sample app and recorder/ctl.ts drive it through the control API under /_rec/ on the same
 * port; see README.md.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRecorderProxy,
  type PlannedFaultStep,
  type ProxyExchangeDetail,
  type RecorderProxyHandle,
} from "../../../../harness/cli/recorder-proxy.ts";
import {
  allCredentialValues,
  bytesToBase64,
  type Format2FixtureFile,
} from "../../../../harness/core/index.ts";
import credentials from "../../../../harness/credentials.json" with { type: "json" };
import { BUILTIN_PROTOCOLS } from "../../../../harness/protocols/index.ts";
import {
  AttemptCounter,
  buildRnFormat2Fixture,
  CONTROL_PREFIX,
  extractRecorderEventIds,
  FAKE_KEYS,
  inspectRequestWithManifest,
  type PlanStep,
  type Platform,
  platformFromOs,
  platformFromUserAgent,
  type RewrittenRequest,
  rewriteKeys,
  type Sdk,
  scriptedResponse,
} from "./lib.ts";
import {
  isValidDelayMs,
  KIT_DIR,
  loadScenarios,
  MAX_DELAY_MS,
  type Scenario,
  type Step,
} from "./scenarios.ts";
import {
  startWorkerUpstream,
  stubUpstream,
  type Upstream,
  urlUpstream,
  type WorkerObservation,
} from "./upstream.ts";

export const RECORDER_VERSION = 1;

export interface RecordedRequest {
  v: number;
  seq: number;
  run: string;
  scenario: string;
  received_at: string;
  /** ms since the run started. */
  t_ms: number;
  latency_ms: number;
  remote: "loopback" | "lan";
  platform: Platform | null;
  platform_source: "payload" | "user-agent" | "device" | null;
  sdk: Sdk | null;
  route_kind: "ingest" | "aux" | "other";
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  key_rewrite: { replaced: number; locations: string[] };
  gzip: boolean;
  wire_bytes: number;
  body_bytes: number;
  body_text: string | null;
  /** Wire bytes (after key replacement) for gzip bodies only. */
  raw_body_base64: string | null;
  events: number | null;
  event_ids: string[];
  event_names: string[];
  probe_ids: string[];
  /** 1 = first time any of these events was sent; n = n-th send. */
  attempt: number;
  answered_by: "worker" | "stub" | "plan" | "drop" | "upstream-error";
  plan: { status?: number; retry_after?: number; action?: string; delay_ms?: number } | null;
  status: number;
  response_headers: Record<string, string>;
  response_body: string;
  worker: WorkerObservation | null;
}

export interface TimelineEntry {
  at: string;
  t_ms: number;
  type:
    | "start"
    | "stop"
    | "step"
    | "phase"
    | "plan"
    | "recover"
    | "mark"
    | "device"
    | "app_start"
    | "appstate";
  [key: string]: unknown;
}

export interface DeviceInfo {
  platform?: Platform;
  os_version?: string;
  model?: string;
  manufacturer?: string;
  is_device?: boolean;
  app_version?: string;
  app_build?: string;
  react_native?: string;
  expo_sdk?: string;
  sdk_versions?: Record<string, string>;
  proxy_url?: string;
}

interface Run {
  id: string;
  seq: number;
  scenario: Scenario | null;
  dir: string;
  started: number;
  stopped: number | null;
  step: number;
  phase: string | null;
  counter: AttemptCounter;
  requests: number;
  byStatus: Record<string, number>;
  bySdk: Record<string, { requests: number; failed: number; last_status: number | null }>;
  recent: Record<string, unknown>[];
  devices: DeviceInfo[];
  planLog: Record<string, unknown>[];
}

export interface RecorderOptions {
  port: number;
  host: string;
  session: string;
  upstream: string;
  adb: boolean;
  sessionsDir: string;
  /** Optional directory to also emit Format 2 fixtures per recorded request (§7.1, H2b). */
  format2OutDir?: string | undefined;
  /** Optional protocol filter for Format 2 output (prevents scattering unrelated SDKs). */
  format2Protocol?: string | undefined;
  /** Optional explicit sender ID override for Format 2 output (e.g. `rn-js`, `rn-ios`, `rn-android`). */
  format2Sender?: string | undefined;
  /** Refuse requests carrying any key not listed in manifest fakeKeys / credentials (§6.1). */
  failClosedKeys?: boolean | undefined;
  /** Optional scenario ID to auto-start on launch (used by unattended runs). */
  scenario?: string | undefined;
  /** Optional recording mode hint (`payloads` | `faults`) used to auto-select a scenario in unattended mode. */
  mode?: "payloads" | "faults" | undefined;
  /** Automatically save and shut down with exit 0 when the in-app driver posts a completion mark. */
  exitOnDriverFinish?: boolean | undefined;
  /** Internal callback invoked after responding 200 to a driver-finished mark when `exitOnDriverFinish` is true. */
  onDriverFinished?: ((label: string) => void) | undefined;
}

export function defaultOptions(): RecorderOptions {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    port: 8787,
    host: "0.0.0.0",
    session: `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`,
    upstream: "worker",
    adb: true,
    sessionsDir: join(KIT_DIR, "sessions"),
  };
}

function parseArgs(argv: string[]): RecorderOptions {
  const options = defaultOptions();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--port") options.port = Number(value());
    else if (arg === "--host") options.host = value();
    else if (arg === "--session") options.session = value();
    else if (arg === "--upstream") options.upstream = value();
    else if (arg === "--sessions-dir") options.sessionsDir = value();
    else if (arg === "--format2-out") options.format2OutDir = resolve(value());
    else if (arg === "--protocol") options.format2Protocol = value();
    else if (arg === "--sender") options.format2Sender = value();
    else if (arg === "--scenario") options.scenario = value();
    else if (arg === "--mode") {
      const modeVal = value();
      if (modeVal !== "payloads" && modeVal !== "faults") {
        throw new Error(`--mode must be payloads or faults (got ${modeVal})`);
      }
      options.mode = modeVal;
    } else if (arg === "--unattended" || arg === "--exit-on-driver-finish") {
      options.exitOnDriverFinish = true;
    } else if (arg === "--fail-closed-keys") options.failClosedKeys = true;
    else if (arg === "--no-adb") options.adb = false;
    else if (arg === "--") continue;
    else throw new Error(`unknown option ${arg}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(options.session))
    throw new Error("--session: letters, digits, . _ -");
  return options;
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const out = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { "content-type": "application/json", "content-length": out.length });
  res.end(out);
}

function toProxyFaultStep(step: PlanStep): PlannedFaultStep {
  const protocol = step.sdk === "both" ? undefined : step.sdk;
  // RN legacy `routes: "all"` targets classified ingest+aux routes only, never unknown routes (N1).
  const routes = step.routes === "all" ? "known" : "ingest";
  const delay = isValidDelayMs(step.delayMs) && step.delayMs > 0 ? { delayMs: step.delayMs } : {};
  if (step.action === "drop") {
    return {
      action: "drop",
      times: step.times,
      ...(protocol ? { protocol } : {}),
      ...delay,
      routes,
    };
  }
  const scripted = scriptedResponse(step);
  return {
    status: scripted.status,
    headers: scripted.headers,
    body: scripted.body,
    times: step.times,
    ...(protocol ? { protocol } : {}),
    ...delay,
    routes,
  };
}

function isLoopback(address: string | undefined): boolean {
  return (
    !address || address === "::1" || address.startsWith("127.") || address === "::ffff:127.0.0.1"
  );
}

export interface Recorder {
  url: string;
  port: number;
  sessionDir: string;
  startedScenario: string | null;
  close(): Promise<void>;
}

const DRIVER_FINISHED_MARKS = new Set(["driver-finished", "h3-driver-finished"]);

export class UnsupportedScenarioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedScenarioError";
  }
}

export function resolveInitialScenario(
  options: Pick<RecorderOptions, "scenario" | "exitOnDriverFinish" | "format2Protocol" | "mode">,
  scenarios: readonly Scenario[] = loadScenarios().scenarios,
): Scenario | null {
  const mode = options.mode ?? "payloads";
  if (options.scenario) {
    const explicit = scenarios.find((s) => s.id === options.scenario);
    if (!explicit) {
      throw new UnsupportedScenarioError(
        `BLOCKED_ENV: unknown scenario "${options.scenario}" for protocol "${options.format2Protocol ?? "any"}" (mode=${mode}).`,
      );
    }
    if (options.format2Protocol && !explicit.sdks.includes(options.format2Protocol)) {
      throw new UnsupportedScenarioError(
        `BLOCKED_ENV: scenario "${explicit.id}" supports [${explicit.sdks.join(", ")}] and is incompatible with protocol "${options.format2Protocol}" (mode=${mode}).`,
      );
    }
    return explicit;
  }
  if (!options.exitOnDriverFinish) return null;
  const protocol = options.format2Protocol;
  if (!protocol) {
    throw new UnsupportedScenarioError(
      `BLOCKED_ENV: --unattended requires --protocol or --scenario (mode=${mode}).`,
    );
  }
  const targetGroup = mode === "faults" ? "retry" : "payload";
  if (targetGroup === "payload") {
    const baseline = scenarios.find(
      (s) => s.id === `baseline-${protocol}` && s.sdks.includes(protocol),
    );
    if (baseline) return baseline;
  }
  const match = scenarios.find((s) => s.group === targetGroup && s.sdks.includes(protocol));
  if (!match) {
    throw new UnsupportedScenarioError(
      `BLOCKED_ENV: no unattended scenario in catalog for protocol "${protocol}" with --mode ${mode} (group "${targetGroup}"). Pass a compatible --scenario <id> or add a matching scenario to scenarios.json.`,
    );
  }
  return match;
}

/** Starts the recorder; the CLI below and the self-test both call this. */
export async function startRecorder(
  options: RecorderOptions,
  log: (line: string) => void = console.log,
): Promise<Recorder> {
  const initialScenario = resolveInitialScenario(options);
  const sessionDir = join(options.sessionsDir, options.session);
  mkdirSync(sessionDir, { recursive: true });
  const upstream: Upstream =
    options.upstream === "worker"
      ? await startWorkerUpstream()
      : options.upstream === "stub"
        ? stubUpstream()
        : urlUpstream(options.upstream);
  const failClosedKeys =
    options.failClosedKeys ?? (options.format2OutDir !== undefined || options.upstream === "stub");
  const format2SeqByScenario = new Map<string, number>();

  let runSeq = 0;
  let proxyRef: RecorderProxyHandle | null = null;
  let current: Run | null = null;
  let unscoped: Run | null = null;
  let closed = false;
  const devices: DeviceInfo[] = [];
  let lastPlatform: Platform | null = null;
  let globalSeq = 0;

  interface PinnedArrival {
    run: Run;
    attempt: number;
  }

  const sessionMeta = {
    v: RECORDER_VERSION,
    session: options.session,
    started_at: new Date().toISOString(),
    upstream: upstream.label,
    projects: upstream.projects,
    runs: [] as { id: string; scenario: string; started_at: string; stopped_at: string | null }[],
  };
  const writeSession = () =>
    writeFileSync(join(sessionDir, "session.json"), `${JSON.stringify(sessionMeta, null, 2)}\n`);
  writeSession();

  const newRun = (scenario: Scenario | null): Run => {
    const seq = scenario === null ? 0 : ++runSeq;
    const id = `${String(seq).padStart(2, "0")}-${scenario?.id ?? "unscoped"}`;
    const run: Run = {
      id,
      seq,
      scenario,
      dir: join(sessionDir, id),
      started: Date.now(),
      stopped: null,
      // Index of the last step run; -1 before the first.
      step: -1,
      phase: null,
      counter: new AttemptCounter(),
      requests: 0,
      byStatus: {},
      bySdk: {},
      recent: [],
      devices: [],
      planLog: [],
    };
    mkdirSync(run.dir, { recursive: true });
    sessionMeta.runs.push({
      id,
      scenario: scenario?.id ?? "unscoped",
      started_at: new Date(run.started).toISOString(),
      stopped_at: null,
    });
    writeSession();
    return run;
  };

  const timeline = (run: Run, entry: Omit<TimelineEntry, "at" | "t_ms">) => {
    const now = Date.now();
    const line: TimelineEntry = {
      at: new Date(now).toISOString(),
      t_ms: now - run.started,
      ...entry,
    } as TimelineEntry;
    appendFileSync(join(run.dir, "timeline.jsonl"), `${JSON.stringify(line)}\n`);
  };

  const writeRunMeta = (run: Run) => {
    const meta = {
      v: RECORDER_VERSION,
      id: run.id,
      session: options.session,
      scenario: run.scenario?.id ?? "unscoped",
      group: run.scenario?.group ?? null,
      retry: run.scenario?.retry ?? null,
      started_at: new Date(run.started).toISOString(),
      stopped_at: run.stopped === null ? null : new Date(run.stopped).toISOString(),
      step: run.step,
      steps_total: run.scenario?.steps.length ?? 0,
      requests: run.requests,
      by_status: run.byStatus,
      by_sdk: run.bySdk,
      devices: run.devices,
      upstream: upstream.label,
    };
    writeFileSync(join(run.dir, "run.json"), `${JSON.stringify(meta, null, 2)}\n`);
  };

  const activeRun = (): Run => {
    if (current !== null) return current;
    if (unscoped === null) {
      unscoped = newRun(null);
      timeline(unscoped, { type: "start", scenario: "unscoped" });
    }
    return unscoped;
  };

  const stopCurrent = () => {
    if (current === null) return null;
    const run = current;
    run.stopped = Date.now();
    timeline(run, { type: "stop" });
    writeRunMeta(run);
    const entry = sessionMeta.runs.find((r) => r.id === run.id);
    if (entry) entry.stopped_at = new Date(run.stopped).toISOString();
    writeSession();
    current = null;
    proxyRef?.setPlan([]);
    log(`recorder: stopped ${run.id} (${run.requests} requests) → ${run.dir}`);
    return run;
  };

  const applyPlan = (run: Run, step: PlanStep, source: string) => {
    proxyRef?.pushPlan(toProxyFaultStep(step));
    const entry = { ...step, source };
    run.planLog.push(entry);
    timeline(run, { type: "plan", step: entry });
    log(
      `recorder: plan ${step.action === "drop" ? "drop connection" : step.status} ` +
        `for ${step.sdk} ${step.routes} ${step.times === -1 ? "until recovered" : `× ${step.times}`}` +
        (step.retryAfter !== undefined ? `, Retry-After ${step.retryAfter}` : "") +
        (step.delayMs !== undefined ? `, delay ${step.delayMs}ms` : ""),
    );
  };

  const recover = (run: Run, source: string) => {
    proxyRef?.setPlan([]);
    timeline(run, { type: "recover", source });
    log("recorder: recovered (forwarding everything)");
  };

  const failFromScenario = (run: Run) => {
    const spec = run.scenario?.retry;
    if (!spec) throw new Error("this scenario has no retry spec");
    applyPlan(
      run,
      {
        ...(spec.drop ? { action: "drop" as const } : { status: spec.status ?? 503 }),
        ...(spec.retry_after !== undefined && { retryAfter: spec.retry_after }),
        ...(spec.body !== undefined && { body: spec.body }),
        ...(spec.delay_ms !== undefined && { delayMs: spec.delay_ms }),
        times: spec.times ?? -1,
        sdk: spec.sdk ?? "both",
        routes: "ingest",
      },
      "scenario",
    );
  };

  const runStep = (run: Run, index: number): Step | null => {
    const step = run.scenario?.steps[index] ?? null;
    run.step = index;
    timeline(run, {
      type: "step",
      index,
      ko: step?.ko ?? null,
      do: step?.do ?? null,
      args: step?.args ?? {},
      ...(step?.marker !== undefined && { marker: step.marker }),
    });
    if (step?.phase) {
      run.phase = step.phase;
      timeline(run, { type: "phase", phase: step.phase });
    }
    if (step?.proxy === "fail") failFromScenario(run);
    else if (step?.proxy === "recover") recover(run, "scenario");
    writeRunMeta(run);
    return step;
  };

  // -------------------------------------------------------------------------------------------
  // SDK traffic persistence (driven by shared `createRecorderProxy`).

  const recordSdkExchange = async (ex: ProxyExchangeDetail): Promise<void> => {
    if (closed) return;
    const pinned = ex.arrivalMeta as PinnedArrival | null | undefined;
    if (pinned === null) return;
    const run = pinned?.run ?? activeRun();
    const kind = ex.routeKind === "unknown" ? "other" : ex.routeKind;
    const sdk: Sdk | null = ex.protocol;
    const rewritten: RewrittenRequest = (ex.transformMeta as RewrittenRequest | undefined) ?? {
      method: ex.method,
      path: ex.path,
      query: ex.query,
      headers: { ...ex.rawHeaders },
      wire: ex.rawBody,
      bodyText: ex.decoded.text,
      gzip:
        ex.rawHeaders["content-encoding"]?.toLowerCase() === "gzip" ||
        (ex.rawBody.length >= 2 && ex.rawBody[0] === 0x1f && ex.rawBody[1] === 0x8b),
      wireRewritten: false,
      keys: { replacedCount: 0, locations: [] },
    };

    const { decoded, info } = await inspectRequestWithManifest(rewritten, ex.manifest, kind);
    const bodyText = decoded.text ?? rewritten.bodyText;
    const attempt =
      pinned !== undefined
        ? pinned.attempt
        : run.counter.next(sdk, rewritten.method, ex.path, info.eventIds);
    let platform: Platform | null = platformFromOs(info.osName);
    let platformSource: RecordedRequest["platform_source"] = platform ? "payload" : null;
    if (!platform) {
      platform = platformFromUserAgent(ex.rawHeaders["user-agent"]);
      if (platform) platformSource = "user-agent";
    }
    if (!platform && lastPlatform) {
      platform = lastPlatform;
      platformSource = "device";
    }

    const status = ex.status;
    const responseHeaders = { ...ex.responseHeaders };
    const responseBody = ex.responseBodyText;
    const answeredBy: RecordedRequest["answered_by"] =
      ex.answeredBy === "drop" ||
      ex.answeredBy === "plan" ||
      ex.answeredBy === "stub" ||
      ex.answeredBy === "upstream-error" ||
      ex.answeredBy === "worker"
        ? ex.answeredBy
        : options.upstream === "stub"
          ? "stub"
          : "worker";
    const observed = (ex.upstreamMeta as WorkerObservation | null | undefined) ?? null;

    const recordedHeaders = { ...rewritten.headers };
    delete recordedHeaders.host;
    const retryAfterHeader = ex.faultStep?.headers?.["retry-after"];
    const record: RecordedRequest = {
      v: RECORDER_VERSION,
      seq: ++globalSeq,
      run: run.id,
      scenario: run.scenario?.id ?? "unscoped",
      received_at: new Date(ex.startedAt).toISOString(),
      t_ms: ex.startedAt - run.started,
      latency_ms: ex.finishedAt - ex.startedAt,
      remote: isLoopback(ex.remoteAddress) ? "loopback" : "lan",
      platform,
      platform_source: platformSource,
      sdk,
      route_kind: kind,
      method: rewritten.method,
      path: rewritten.path,
      query: rewritten.query,
      headers: recordedHeaders,
      key_rewrite: { replaced: rewritten.keys.replacedCount, locations: rewritten.keys.locations },
      gzip: rewritten.gzip,
      wire_bytes: rewritten.wire.length,
      body_bytes: bodyText === null ? 0 : Buffer.byteLength(bodyText),
      body_text: bodyText,
      raw_body_base64: rewritten.gzip ? rewritten.wire.toString("base64") : null,
      events: info.events,
      event_ids: info.eventIds,
      event_names: info.eventNames,
      probe_ids: info.probeIds,
      attempt,
      answered_by: answeredBy,
      plan:
        ex.faultStep === null
          ? null
          : {
              ...(ex.faultStep.status !== undefined && { status: ex.faultStep.status }),
              ...(retryAfterHeader !== undefined && { retry_after: Number(retryAfterHeader) }),
              ...(ex.faultStep.action !== undefined && { action: ex.faultStep.action }),
              ...(ex.faultStep.delayMs !== undefined && { delay_ms: ex.faultStep.delayMs }),
            },
      status,
      response_headers: responseHeaders,
      response_body: responseBody,
      worker: observed,
    };
    appendFileSync(join(run.dir, "requests.jsonl"), `${JSON.stringify(record)}\n`);
    if (
      options.format2OutDir &&
      ex.manifest &&
      answeredBy !== "drop" &&
      ex.faultStep === null &&
      (!options.format2Protocol || ex.manifest.protocol === options.format2Protocol)
    ) {
      const baseSenderId = platform === "android" ? "rn-android" : "rn-ios";
      const isV1Path = ex.path.startsWith("/i/v1/");
      const preferredSenderId =
        options.format2Sender ?? (isV1Path ? `${baseSenderId}-v1` : baseSenderId);
      const senderMeta =
        ex.manifest.senders.find((s) => s.id === preferredSenderId) ??
        ex.manifest.senders.find((s) => s.id === baseSenderId) ??
        ex.manifest.senders.find((s) => s.runtime === "rn-expo") ??
        ex.manifest.senders[0];
      const resolvedSenderId = senderMeta?.id ?? preferredSenderId;
      const reportedVersions = [...devices]
        .reverse()
        .find((d) => d.sdk_versions !== undefined)?.sdk_versions;
      const reportedVersion =
        senderMeta?.package && reportedVersions?.[senderMeta.package]
          ? reportedVersions[senderMeta.package]
          : undefined;
      const resolvedVersion = reportedVersion ?? senderMeta?.version ?? "0.0.0";
      // `rn-legacy` covers both platforms, so its folder is named after the platform, not the sender.
      const variant =
        options.format2Sender && resolvedSenderId !== "rn-legacy"
          ? resolvedSenderId.replace(/^rn-/, "").replace(/-v1$/, "")
          : (platform ?? "ios");
      const f2Dir = join(
        options.format2OutDir,
        ex.manifest.protocol,
        resolvedSenderId,
        resolvedVersion,
        `recorded-${variant}`,
      );
      mkdirSync(f2Dir, { recursive: true });
      const seqKey = `${f2Dir}:${record.scenario}`;
      const f2Seq = (format2SeqByScenario.get(seqKey) ?? 0) + 1;
      format2SeqByScenario.set(seqKey, f2Seq);
      const f2Fixture: Format2FixtureFile = buildRnFormat2Fixture({
        scenario: record.scenario,
        seq: f2Seq,
        upstream: answeredBy === "stub" || options.upstream === "stub" ? "stub" : "worker",
        sender: {
          id: resolvedSenderId,
          ...(senderMeta?.package ? { package: senderMeta.package } : {}),
          version: resolvedVersion,
        },
        receivedAt: record.received_at,
        method: record.method,
        path: record.path,
        query: record.query,
        requestHeaders: recordedHeaders,
        bodyBase64: bytesToBase64(new Uint8Array(rewritten.wire)),
        bodyText,
        status,
        responseHeaders,
        responseBodyText: responseBody,
        manifest: ex.manifest,
      });
      writeFileSync(
        join(f2Dir, `${record.scenario}-${String(f2Seq).padStart(2, "0")}.json`),
        `${JSON.stringify(f2Fixture, null, 2)}\n`,
      );
    }
    run.requests += 1;
    run.byStatus[String(status)] = (run.byStatus[String(status)] ?? 0) + 1;
    const key = sdk ?? "other";
    const s = run.bySdk[key] ?? { requests: 0, failed: 0, last_status: null };
    run.bySdk[key] = s;
    s.requests += 1;
    if (status < 200 || status >= 300) s.failed += 1;
    s.last_status = status;
    run.recent.unshift({
      seq: record.seq,
      t: record.received_at,
      sdk,
      method: record.method,
      path: record.path,
      status,
      answered_by: answeredBy,
      events: record.events,
      names: record.event_names.slice(0, 6),
      attempt,
      bytes: record.wire_bytes,
      rows: observed?.rows.length ?? null,
    });
    run.recent.length = Math.min(run.recent.length, 30);
    if (run.requests === 1 || run.requests % 10 === 0 || run.stopped !== null) writeRunMeta(run);
    log(
      `[${run.id}] #${record.seq} ${sdk ?? "?"} ${record.method} ${record.path} ` +
        `${record.events === null ? "" : `${record.events} ev `}attempt ${attempt} → ` +
        `${answeredBy === "drop" ? "dropped" : status} (${answeredBy})`,
    );
  };

  // -------------------------------------------------------------------------------------------
  // Control API.

  const status = () => {
    const run = current ?? unscoped;
    return {
      session: options.session,
      session_dir: sessionDir,
      upstream: upstream.label,
      run:
        run === null
          ? null
          : {
              id: run.id,
              scenario: run.scenario?.id ?? "unscoped",
              title_ko: run.scenario?.title_ko ?? null,
              started_at: new Date(run.started).toISOString(),
              elapsed_s: Math.round((Date.now() - run.started) / 1000),
              step: run.step,
              steps_total: run.scenario?.steps.length ?? 0,
              phase: run.phase,
              requests: run.requests,
              by_status: run.byStatus,
              by_sdk: run.bySdk,
              recent: run.recent,
            },
      plan: proxyRef?.getPlan() ?? [],
      devices: devices.slice(-3),
    };
  };

  const handleControl = async (req: IncomingMessage, res: ServerResponse, body: Buffer) => {
    const url = new URL(req.url ?? "/", "http://recorder.invalid");
    const route = `${req.method} ${url.pathname.slice(CONTROL_PREFIX.length - 1)}`;
    let input: Record<string, unknown> = {};
    if (body.length > 0) {
      try {
        input = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      } catch {
        return sendJson(res, 400, { error: "body must be JSON" });
      }
    }
    try {
      switch (route) {
        case "GET /status":
          return sendJson(res, 200, status());
        case "GET /scenarios":
          return sendJson(res, 200, loadScenarios());
        case "POST /start": {
          const id = String(input.scenario ?? "");
          const scenario = loadScenarios().scenarios.find((s) => s.id === id);
          if (!scenario) return sendJson(res, 404, { error: `unknown scenario ${id}` });
          stopCurrent();
          proxyRef?.setPlan([]);
          current = newRun(scenario);
          if (lastPlatform !== null) current.devices.push(...devices.slice(-1));
          timeline(current, { type: "start", scenario: id });
          writeRunMeta(current);
          log(`recorder: started ${current.id} (${scenario.title_ko})`);
          return sendJson(res, 200, status());
        }
        case "POST /stop": {
          const run = stopCurrent();
          return sendJson(res, 200, { stopped: run?.id ?? null, dir: run?.dir ?? null });
        }
        case "POST /step": {
          const run = activeRun();
          const index = Number(input.index ?? run.step + 1);
          const step = runStep(run, index);
          return sendJson(res, 200, { index, step, status: status() });
        }
        case "POST /fail": {
          const run = activeRun();
          const times = input.times === undefined ? -1 : Number(input.times);
          const sdk = (input.sdk as Sdk | "both" | undefined) ?? "both";
          const delayRaw = input.delay_ms ?? input.delayMs;
          let delayMs: number | undefined;
          if (delayRaw !== undefined) {
            if (!isValidDelayMs(delayRaw)) {
              return sendJson(res, 400, {
                error: `delay_ms must be a finite number between 0 and ${MAX_DELAY_MS}`,
              });
            }
            delayMs = delayRaw;
          }
          applyPlan(
            run,
            {
              ...(input.drop === true
                ? { action: "drop" as const }
                : { status: Number(input.status ?? 503) }),
              ...(input.retry_after !== undefined && { retryAfter: Number(input.retry_after) }),
              ...(input.body !== undefined && { body: input.body }),
              ...(delayMs !== undefined && { delayMs }),
              times,
              sdk,
              routes: input.routes === "all" ? "all" : "ingest",
            },
            "control",
          );
          return sendJson(res, 200, status());
        }
        case "POST /recover":
          recover(activeRun(), "control");
          return sendJson(res, 200, status());
        case "POST /mark": {
          const run = activeRun();
          const label = String(input.label ?? "mark");
          timeline(run, { type: "mark", label, data: input.data ?? null });
          if (typeof input.phase === "string") {
            run.phase = input.phase;
            timeline(run, { type: "phase", phase: input.phase });
          }
          if (options.exitOnDriverFinish && DRIVER_FINISHED_MARKS.has(label)) {
            res.once("finish", () => {
              options.onDriverFinished?.(label);
            });
          }
          return sendJson(res, 200, { ok: true });
        }
        case "POST /device": {
          const run = activeRun();
          const device = (input.device ?? {}) as DeviceInfo;
          devices.push(device);
          if (device.platform === "android" || device.platform === "ios") {
            lastPlatform = device.platform;
          }
          if (!run.devices.some((d) => JSON.stringify(d) === JSON.stringify(device))) {
            run.devices.push(device);
          }
          timeline(run, { type: input.event === "app_start" ? "app_start" : "device", device });
          writeRunMeta(run);
          log(
            `recorder: ${input.event === "app_start" ? "app started" : "device"} on ${device.platform} ${device.os_version} ${device.model ?? ""}`,
          );
          return sendJson(res, 200, status());
        }
        case "POST /appstate": {
          timeline(activeRun(), { type: "appstate", state: String(input.state ?? "") });
          return sendJson(res, 200, { ok: true });
        }
        case "GET /requests": {
          const run = current ?? unscoped;
          return sendJson(res, 200, { run: run?.id ?? null, dir: run?.dir ?? null });
        }
        default:
          return sendJson(res, 404, { error: `unknown control route ${route}` });
      }
    } catch (error) {
      return sendJson(res, 500, { error: String(error) });
    }
  };

  proxyRef = await createRecorderProxy({
    manifests: BUILTIN_PROTOCOLS,
    port: options.port,
    host: options.host,
    allowAnyKey: !failClosedKeys,
    retainExchanges: false,
    extraAllowedKeys: [...Object.values(FAKE_KEYS), ...allCredentialValues(credentials)],
    intercept: async (req, res, rawBody) => {
      const pathname = (req.url ?? "/").split("?")[0] ?? "/";
      if (!pathname.startsWith(CONTROL_PREFIX)) return false;
      await handleControl(req, res, rawBody);
      return true;
    },
    ...(failClosedKeys
      ? {}
      : {
          transformRequest: (incoming) => {
            const rewritten = rewriteKeys({
              method: incoming.method,
              path: incoming.path,
              query: incoming.query,
              headers: incoming.rawHeaders,
              wire: incoming.rawBody,
            });
            return {
              method: rewritten.method,
              path: rewritten.path,
              query: rewritten.query,
              rawHeaders: rewritten.headers,
              rawBody: rewritten.wire,
              meta: rewritten,
            };
          },
        }),
    upstream: {
      handle: async (uReq) => {
        try {
          const up = await upstream.forward({
            method: uReq.method,
            path: uReq.path,
            query: uReq.query,
            headers: { ...uReq.rawHeaders },
            body: uReq.rawBody,
          });
          return {
            status: up.status,
            headers: up.headers,
            body: up.body,
            answeredBy: options.upstream === "stub" ? "stub" : "worker",
            meta: up.observed,
          };
        } catch (error) {
          log(`recorder: upstream failed: ${String(error)}`);
          return {
            status: 502,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ error: "recorder_upstream_error" }),
            answeredBy: "upstream-error",
            meta: null,
          };
        }
      },
    },
    onRefusedKey: ({ method, path }) => {
      const runId = (current ?? unscoped)?.id ?? "unscoped";
      log(`[${runId}] REFUSED non-fake key on ${method} ${path} (fail-closed; nothing written)`);
    },
    onArrival: (arrival) => {
      if (closed) return null;
      const run = activeRun();
      const eventIds = extractRecorderEventIds(arrival.wireEvents);
      const attempt = run.counter.next(arrival.protocol, arrival.method, arrival.path, eventIds);
      return { run, attempt } satisfies PinnedArrival;
    },
    onExchange: recordSdkExchange,
    onError: (error) => {
      log(`recorder: request failed: ${String(error)}`);
    },
  });

  if (initialScenario !== null) {
    current = newRun(initialScenario);
    timeline(current, { type: "start", scenario: initialScenario.id });
    writeRunMeta(current);
    log(`recorder: auto-started ${current.id} (${initialScenario.title_ko})`);
  }

  const activeProxy = proxyRef;
  return {
    url: `http://127.0.0.1:${activeProxy.port}`,
    port: activeProxy.port,
    sessionDir,
    startedScenario: initialScenario?.id ?? null,
    close: async () => {
      closed = true;
      let closeError: unknown;
      try {
        await activeProxy.close();
      } catch (err) {
        closeError = err;
      }
      try {
        stopCurrent();
        if (unscoped !== null) {
          const u = unscoped as Run;
          u.stopped = Date.now();
          writeRunMeta(u);
        }
      } catch (err) {
        if (closeError === undefined) closeError = err;
      } finally {
        try {
          await upstream.close();
        } catch (err) {
          if (closeError === undefined) closeError = err;
        }
      }
      if (closeError !== undefined) {
        throw closeError;
      }
    },
  };
}

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal) out.push(a.address);
    }
  }
  return out;
}

function adbReverse(port: number): string {
  const devices = spawnSync("adb", ["devices"], { encoding: "utf8" });
  if (devices.error || devices.status !== 0) return "adb not found: skipped `adb reverse`";
  const serials = devices.stdout
    .split("\n")
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p[1] === "device")
    .map((p) => p[0] as string);
  if (serials.length === 0) return "no Android device or emulator attached: skipped `adb reverse`";
  const results = serials.map((serial) => {
    const r = spawnSync("adb", ["-s", serial, "reverse", `tcp:${port}`, `tcp:${port}`], {
      encoding: "utf8",
    });
    return `${serial}: ${r.status === 0 ? "ok" : r.stderr.trim()}`;
  });
  return `adb reverse tcp:${port} → ${results.join(", ")}`;
}

async function main() {
  let options: RecorderOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`recorder: ${String((error as Error).message)}`);
    process.exit(2);
  }
  loadScenarios(); // fail fast on a broken scenarios.json
  try {
    resolveInitialScenario(options);
  } catch (error) {
    console.error(`recorder: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  let shuttingDown = false;
  let recorderRef: Recorder | null = null;
  const shutdown = (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nrecorder: saving and shutting down (${reason})`);
    const closing = recorderRef ? recorderRef.close() : Promise.resolve();
    void closing.then(
      () => {
        process.exit(0);
      },
      (err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        console.error(`recorder: failed to save session during shutdown (${reason}): ${detail}`);
        process.exit(1);
      },
    );
  };
  if (options.exitOnDriverFinish) {
    options.onDriverFinished = (label) => shutdown(`driver mark: ${label}`);
  }
  const recorder = await startRecorder(options);
  recorderRef = recorder;
  const lan = lanAddresses();
  console.log(
    [
      "",
      `recorder: session ${options.session} → ${recorder.sessionDir}`,
      `recorder: listening on ${options.host}:${recorder.port}`,
      `  Android emulator : http://10.0.2.2:${recorder.port}  (or http://localhost:${recorder.port} with adb reverse)`,
      `  iOS simulator    : http://127.0.0.1:${recorder.port}`,
      ...lan.map((ip) => `  device on Wi-Fi  : http://${ip}:${recorder.port}`),
      options.adb ? `  ${adbReverse(recorder.port)}` : "  adb reverse skipped (--no-adb)",
      `  control          : node --experimental-strip-types harness/recorders/rn/recorder/ctl.ts status`,
      ...(options.exitOnDriverFinish
        ? [
            `  unattended       : ${
              recorder.startedScenario ? `auto-started scenario ${recorder.startedScenario}; ` : ""
            }will save and exit 0 on driver-finished mark`,
            `  in-app driver    : launch the Expo dev build with EXPO_PUBLIC_HAPSU_DRIVE=1`,
          ]
        : []),
      "",
    ].join("\n"),
  );
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
