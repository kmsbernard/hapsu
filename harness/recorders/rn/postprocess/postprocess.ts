/**
 * Turns a recording session into fixtures and results (task I8).
 *
 *   node --experimental-strip-types harness/recorders/rn/postprocess/postprocess.ts <session-dir>
 *        [--fixtures-out <dir>] [--results-out <dir>] [--force]
 *
 * (a) fixtures/<protocol>/rn-<platform>/<version>/recorded-<platform>/<scenario>-<n>.json, in
 *     Format 2 (§7.1: `format: 2`, `request.body_base64`, `request.body_text`, `response`), with
 *     a README naming device, OS, SDK version and date. Only first attempts the upstream (local
 *     stub or Worker) answered 2xx, from scenarios marked `fixtures: true`. A complete run also
 *     gets `<scenario>.calls.json` for each protocol that scenario records (Segment, PostHog,
 *     Mixpanel).
 * (b) results/<sdk>-<version>-<platform>.{json,md} in the shape of apps/ingest/contract/results/:
 *     the observed retry table, the Segment 401 long run, the PostHog identity answers (PoC 5 ②),
 *     the fill rate of the promoted columns (PoC 5 ③), and two diffs: against the committed
 *     reference recording (`reference_fixtures` in scenarios.json) and against the retry table in apps/ingest/src/shell/responses.ts.
 *
 * An existing recorded-<platform> folder is never overwritten without --force, and nothing
 * outside it is touched.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_PROTOCOLS } from "../../../../harness/protocols/index.ts";
import {
  buildRnFormat2Fixture,
  FAKE_KEYS,
  HOP_BY_HOP,
  type Platform,
  type Sdk,
} from "../recorder/lib.ts";
import type { DeviceInfo, RecordedRequest, TimelineEntry } from "../recorder/recorder.ts";
import {
  KIT_DIR,
  loadScenarios,
  REPO_DIR,
  type Scenario,
  type ScenarioFile,
} from "../recorder/scenarios.ts";
import { callsForScenarioRun } from "./calls.ts";

type Json = Record<string, unknown>;
const SDKS: Sdk[] = ["segment", "posthog"];
const PLATFORMS: Platform[] = ["android", "ios"];

export interface PostprocessOptions {
  session: string;
  fixturesOut: string;
  resultsOut: string;
  force: boolean;
  responsesTs: string;
  fixturesRoot: string;
}

interface Run {
  id: string;
  dir: string;
  scenario: Scenario | null;
  meta: Json;
  requests: RecordedRequest[];
  timeline: TimelineEntry[];
  platform: Platform | null;
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as T);
}

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

function isOk(status: number): boolean {
  return status >= 200 && status < 300;
}

/** A recorded SDK with no `scenarios.json` entry. Callers skip the SDK when nothing was recorded. */
function missingSdk(sdk: string): never {
  throw new Error(`scenarios.json has no sdk ${sdk}`);
}

function parseBody(r: RecordedRequest): Json | null {
  if (r.body_text === null) return null;
  try {
    const v = JSON.parse(r.body_text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}

function batchOf(r: RecordedRequest): Json[] {
  const body = parseBody(r);
  return Array.isArray(body?.batch) ? (body.batch as Json[]) : [];
}

function loadRuns(sessionDir: string, file: ScenarioFile): Run[] {
  const runs: Run[] = [];
  for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(sessionDir, entry.name);
    if (!existsSync(join(dir, "run.json")) && !existsSync(join(dir, "requests.jsonl"))) continue;
    const meta = existsSync(join(dir, "run.json"))
      ? (JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as Json)
      : {};
    const scenarioId = String(meta.scenario ?? entry.name.replace(/^\d+-/, ""));
    const requests = readJsonl<RecordedRequest>(join(dir, "requests.jsonl"));
    const timeline = readJsonl<TimelineEntry>(join(dir, "timeline.jsonl"));
    const counts: Record<string, number> = {};
    for (const r of requests) if (r.platform) counts[r.platform] = (counts[r.platform] ?? 0) + 1;
    const devices = (meta.devices as DeviceInfo[] | undefined) ?? [];
    const byCount = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] as
      | Platform
      | undefined;
    const platform = byCount ?? devices[0]?.platform ?? null;
    // Requests the recorder could not attribute get the run's platform.
    for (const r of requests) if (r.platform === null) r.platform = platform;
    runs.push({
      id: entry.name,
      dir,
      scenario: file.scenarios.find((s) => s.id === scenarioId) ?? null,
      meta,
      requests,
      timeline,
      platform,
    });
  }
  return runs.sort((a, b) => a.id.localeCompare(b.id));
}

/** The latest run of each scenario on a platform. */
function latestRuns(runs: Run[], platform: Platform): Map<string, Run> {
  const out = new Map<string, Run>();
  for (const run of runs) {
    if (run.scenario === null || run.platform !== platform) continue;
    out.set(run.scenario.id, run);
  }
  return out;
}

/** Every registration of the platform's device merged, later non-empty values winning. */
function deviceFor(runs: Run[], platform: Platform): DeviceInfo | null {
  let found: DeviceInfo | null = null;
  const merge = (d: DeviceInfo) => {
    const defined = Object.fromEntries(
      Object.entries(d).filter(([, v]) => v !== null && v !== undefined && v !== ""),
    );
    found = { ...(found ?? {}), ...defined } as DeviceInfo;
  };
  for (const run of runs) {
    for (const d of (run.meta.devices as DeviceInfo[] | undefined) ?? [])
      if (d.platform === platform) merge(d);
    for (const t of run.timeline) {
      const d = t.device as DeviceInfo | undefined;
      if (d?.platform === platform) merge(d);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// (a) Fixtures.

function fixtureRequests(run: Run, sdk: Sdk): RecordedRequest[] {
  return run.requests.filter(
    (r) =>
      r.sdk === sdk &&
      (r.answered_by === "worker" || r.answered_by === "stub") &&
      isOk(r.status) &&
      r.attempt === 1,
  );
}

/** Resolves the recorded SDK version from reported `device.sdk_versions`, falling back to scenarios.json. */
function resolvedSdkVersion(info: ScenarioFile["sdks"][Sdk], device: DeviceInfo | null): string {
  const reported = device?.sdk_versions?.[info.package];
  if (typeof reported === "string" && reported.trim().length > 0) return reported.trim();
  return info.version;
}

function resolvedSenderId(
  sdk: Sdk,
  platform: Platform,
  version: string,
  requests: readonly RecordedRequest[],
): string {
  const usesCaptureV1 =
    sdk === "posthog" &&
    (version.startsWith("5.") || requests.some((r) => r.path.startsWith("/i/v1/")));
  if (usesCaptureV1) return `rn-${platform}-v1`;
  // The pinned backward-compatibility sender `segment/rn-legacy` (2.20.x, built from
  // `app/variants/segment-legacy`) is one sender for both platforms; `recorded-<platform>` splits them.
  if (isSegmentLegacyVersion(sdk, version)) return "rn-legacy";
  return `rn-${platform}`;
}

/** Segment RN 2.20.x is the pinned legacy sender (`harness/protocols/segment` `rn-legacy`). */
export function isSegmentLegacyVersion(sdk: string, version: string): boolean {
  return sdk === "segment" && version.startsWith("2.20.");
}

function fixtureOf(
  sdk: Sdk,
  info: ScenarioFile["sdks"][Sdk],
  run: Run,
  r: RecordedRequest,
  seq: number,
  platform: Platform,
  sessionMeta: Json,
  version: string,
  senderId: string,
): Json {
  const bodyBase64 =
    r.gzip && r.raw_body_base64 !== null
      ? r.raw_body_base64
      : r.body_text !== null
        ? Buffer.from(r.body_text, "utf8").toString("base64")
        : "";
  const upstream: "stub" | "worker" =
    r.answered_by === "stub" || String(sessionMeta.upstream ?? "").startsWith("stub")
      ? "stub"
      : "worker";
  const manifest = BUILTIN_PROTOCOLS.find((m) => m.protocol === info.protocol) ?? null;
  void sdk;
  return buildRnFormat2Fixture({
    scenario: run.scenario?.id ?? "unscoped",
    seq,
    upstream,
    sender: {
      id: senderId,
      package: info.package,
      version,
      device: platform,
    },
    receivedAt: r.received_at,
    method: r.method,
    path: r.path,
    query: r.query,
    requestHeaders: r.headers,
    bodyBase64,
    bodyText: r.body_text,
    status: r.status,
    responseHeaders: r.response_headers,
    responseBodyText: r.response_body,
    manifest,
  }) as unknown as Json;
}

function assertFakeKeysOnly(sdk: Sdk, fixture: Json, name: string): void {
  const text = JSON.stringify(fixture);
  const req = fixture.request as Json | undefined;
  const bodyText = (req?.body_text ?? null) as string | null;
  let parsed: Json | null = null;
  if (typeof bodyText === "string" && bodyText.length > 0) {
    try {
      parsed = JSON.parse(bodyText) as Json;
    } catch {
      parsed = null;
    }
  }
  if (
    sdk === "segment" &&
    parsed &&
    "writeKey" in parsed &&
    parsed.writeKey !== FAKE_KEYS.segment
  ) {
    throw new Error(`${name}: writeKey is not the fake key`);
  }
  if (sdk === "posthog" && parsed && "api_key" in parsed && parsed.api_key !== FAKE_KEYS.posthog) {
    throw new Error(`${name}: api_key is not the fake key`);
  }
  for (const m of text.matchAll(/phc_[A-Za-z0-9]{20,}/g)) {
    if (m[0] !== FAKE_KEYS.posthog) throw new Error(`${name}: unexpected PostHog key`);
  }
}

interface FixtureWrite {
  sdk: Sdk;
  platform: Platform;
  dir: string;
  files: { name: string; scenario: string; method: string; path: string; events: string }[];
  calls: string[];
}

function callsText(run: Run, protocol: string): string | null {
  if (run.scenario === null || !run.scenario.fixtures) return null;
  const stepsTotal =
    typeof run.meta.steps_total === "number" ? run.meta.steps_total : run.scenario.steps.length;
  const produced = callsForScenarioRun(run.scenario, run.timeline, {
    requireComplete: false,
    stepsTotal,
  });
  return produced.find((item) => item.protocol === protocol)?.text ?? null;
}

/** Mixpanel request fixtures are written by the recorder. This adds only the calls file. */
function writeMixpanelCalls(opts: PostprocessOptions, runs: Run[], platform: Platform): string[] {
  const written: string[] = [];
  for (const run of latestRuns(runs, platform).values()) {
    if (run.scenario === null || !run.scenario.sdks.includes("mixpanel")) continue;
    const text = callsText(run, "mixpanel");
    if (text === null) continue;
    const sender = mixpanelSenderId(run);
    if (sender === null) continue;
    const variant = sender.startsWith("rn-") ? sender.slice("rn-".length) : sender;
    const dir = join(
      opts.fixturesOut,
      "mixpanel",
      sender,
      mixpanelVersion(run),
      `recorded-${variant}`,
    );
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${run.scenario.id}.calls.json`);
    writeFileSync(path, text);
    written.push(path);
  }
  return written;
}

function mixpanelVersion(run: Run): string {
  const devices = run.meta.devices;
  if (Array.isArray(devices)) {
    for (const device of devices) {
      if (typeof device !== "object" || device === null || Array.isArray(device)) continue;
      const versions = (device as Json).sdk_versions;
      if (typeof versions !== "object" || versions === null || Array.isArray(versions)) continue;
      const version = (versions as Json)["mixpanel-react-native"];
      if (typeof version === "string" && version.length > 0) return version;
    }
  }
  return "4.1.0";
}

/** Same body shapes as harness/protocols/mixpanel/rn-results.py sender_for. */
function mixpanelSenderId(run: Run): string | null {
  const request = run.requests.find(
    (item) => item.sdk === "mixpanel" && item.body_text !== null && item.body_text.length > 0,
  );
  const body = request?.body_text?.trimStart() ?? "";
  if (body.startsWith("[")) return "rn-ios";
  if (body.length > 0) {
    const data = new URLSearchParams(body).get("data");
    if (data !== null) return data.startsWith("[") ? "rn-js" : "rn-android";
  }
  if (run.platform === "ios") return "rn-ios";
  if (run.platform === "android") return "rn-android";
  return null;
}

function writeFixtures(
  opts: PostprocessOptions,
  file: ScenarioFile,
  runs: Run[],
  platform: Platform,
  sdk: Sdk,
  device: DeviceInfo | null,
  sessionMeta: Json,
): FixtureWrite | null {
  const info = file.sdks[sdk];
  const sdkMeta = info ?? missingSdk(sdk);
  const version = resolvedSdkVersion(sdkMeta, device);
  const latest = latestRuns(runs, platform);
  const sdkReqs = [...latest.values()].flatMap((run) => fixtureRequests(run, sdk));
  const senderId = resolvedSenderId(sdk, platform, version, sdkReqs);
  const items: { name: string; fixture: Json; r: RecordedRequest; run: Run }[] = [];
  const counts: Record<string, number> = {};
  for (const run of latest.values()) {
    if (!run.scenario?.fixtures || !run.scenario.sdks.includes(sdk)) continue;
    for (const r of fixtureRequests(run, sdk)) {
      if (r.platform !== platform) continue;
      const id = run.scenario.id;
      const seq = (counts[id] ?? 0) + 1;
      counts[id] = seq;
      const name = `${id}-${seq}.json`;
      const fixture = fixtureOf(
        sdk,
        sdkMeta,
        run,
        r,
        seq,
        platform,
        sessionMeta,
        version,
        senderId,
      );
      assertFakeKeysOnly(sdk, fixture, name);
      items.push({ name, fixture, r, run });
    }
  }
  if (items.length === 0) return null;
  const dir = join(opts.fixturesOut, sdkMeta.protocol, senderId, version, `recorded-${platform}`);
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    if (!opts.force) {
      throw new Error(`${dir} already exists; pass --force to replace its contents`);
    }
    rmSync(dir, { recursive: true });
  }
  mkdirSync(dir, { recursive: true });
  for (const item of items) {
    writeFileSync(join(dir, item.name), `${JSON.stringify(item.fixture, null, 2)}\n`);
  }
  const calls: string[] = [];
  const scenariosWritten = new Set(
    items.flatMap((item) => (item.run.scenario === null ? [] : [item.run.scenario.id])),
  );
  for (const run of latest.values()) {
    if (run.scenario === null || !scenariosWritten.has(run.scenario.id)) continue;
    const text = callsText(run, sdkMeta.protocol);
    if (text === null) continue;
    const path = join(dir, `${run.scenario.id}.calls.json`);
    writeFileSync(path, text);
    calls.push(path);
  }
  const files = items.map((i) => ({
    name: i.name,
    scenario: i.run.scenario?.id ?? "",
    method: i.r.method,
    path: i.r.path,
    events: i.r.event_names.join(", "),
  }));
  const date = String(sessionMeta.started_at ?? "").slice(0, 10);
  const lines = [
    `# ${sdkMeta.package} ${version}: recorded on ${platform}`,
    "",
    `Recorded from the real SDK running in the sample app \`harness/recorders/rn/app\` (task I8), not`,
    `constructed. Generated by \`harness/recorders/rn/postprocess/postprocess.ts\`; do not edit by hand.`,
    "",
    "| | |",
    "|---|---|",
    `| Date | ${date} |`,
    `| SDK | \`${sdkMeta.package}\` ${version} |`,
    `| Platform | ${platform} |`,
    `| Device | ${device?.manufacturer ?? "?"} ${device?.model ?? "?"} (${device?.is_device === false ? "emulator / simulator" : device?.is_device ? "physical device" : "?"}) |`,
    `| OS version | ${device?.os_version ?? "?"} |`,
    `| React Native | ${device?.react_native ?? "?"} (Expo SDK ${device?.expo_sdk ?? "?"} development build) |`,
    `| App version | ${device?.app_version ?? "?"} (${device?.app_build ?? "?"}) |`,
    `| Recorder session | \`${String(sessionMeta.session ?? "")}\` |`,
    "",
    "Keys are the fixture fakes (`FAKE_WRITE_KEY_rn`, `phc_FAKE…00`); the recorder replaces any",
    "other key before writing. Each file is one HTTP request answered 2xx on its first attempt by",
    "the upstream its `upstream` field names (`stub`: the recorder's local stub; `worker`: a",
    "hapsu-ingest Worker). `scenario` names the step list in",
    "`harness/recorders/rn/scenarios/scenarios.json` that produced it, and `seq` is the request's",
    "position among that scenario's files.",
    "",
    "| File | Scenario | Request | Events |",
    "|---|---|---|---|",
    ...files.map((f) => `| \`${f.name}\` | ${f.scenario} | ${f.method} ${f.path} | ${f.events} |`),
    "",
  ];
  writeFileSync(join(dir, "README.md"), lines.join("\n"));
  return { sdk, platform, dir, files, calls };
}

// ---------------------------------------------------------------------------------------------
// responses.ts retry table.

export interface ExpectedRow {
  text: string;
  category: string;
  attempts: number | null;
}

/** Reads the table in the doc comment of responses.ts; the column is checked by its header. */
export function readResponsesTable(
  path: string,
  column: number,
  expectedHeader: string,
): Record<string, ExpectedRow> {
  const out: Record<string, ExpectedRow> = {};
  const lines = readFileSync(path, "utf8").split("\n");
  let headerOk = false;
  for (const line of lines) {
    const m = /^\s*\*\s*(\|.*\|)\s*$/.exec(line);
    if (!m?.[1]) continue;
    const cells = m[1]
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells[0] === "Status") {
      headerOk = cells[column]?.split(" (")[0] === expectedHeader;
      continue;
    }
    if (!headerOk || !/^(\d{3}|2xx)$/.test(cells[0] ?? "")) continue;
    const text = cells[column] ?? "";
    out[cells[0] as string] = { text, ...categorize(text) };
  }
  if (!headerOk) throw new Error(`responses.ts: column ${column} does not match ${expectedHeader}`);
  return out;
}

/**
 * Loads pinned retry expectations from `responses.ts`, failing closed on missing/unreadable
 * files, invalid table headers, or missing entries for existing SDK versions. Only the
 * explicitly pending PostHog Capture v1 RN line (`posthog-react-native` 5.x, pending #64 / I15)
 * and the pinned legacy Segment RN sender (2.20.x, `rn-legacy`, payload scenarios only) may fall
 * back to an empty expectation map when its exact version header is not in `responses.ts` — and
 * only after confirming `responses.ts` is readable and carries the column header of the version
 * pinned in scenarios.json.
 */
export function loadExpectedResponsesTable(
  responsesTs: string,
  sdk: Sdk,
  sdkMeta: ScenarioFile["sdks"][Sdk],
  version: string,
): Record<string, ExpectedRow> {
  const headerFor = (v: string) => `${sdk === "segment" ? "Segment RN" : sdkMeta.package} ${v}`;
  const expectedHeader = headerFor(version);
  try {
    return readResponsesTable(responsesTs, sdkMeta.responses_ts_column, expectedHeader);
  } catch (err) {
    const isPendingPostHogV1 =
      sdk === "posthog" && sdkMeta.package === "posthog-react-native" && version.startsWith("5.");
    const isHeaderMismatch =
      err instanceof Error &&
      err.message ===
        `responses.ts: column ${sdkMeta.responses_ts_column} does not match ${expectedHeader}`;
    // The pinned legacy Segment sender (2.20.x, `rn-legacy`) records payload scenarios only; its
    // retry behaviour has no column in responses.ts, so it compares against no expectations.
    const isPinnedSegmentLegacy = isSegmentLegacyVersion(sdk, version);
    if ((isPendingPostHogV1 || isPinnedSegmentLegacy) && isHeaderMismatch) {
      readResponsesTable(responsesTs, sdkMeta.responses_ts_column, headerFor(sdkMeta.version));
      return {};
    }
    throw err;
  }
}

export function categorize(text: string): { category: string; attempts: number | null } {
  const t = text.toLowerCase();
  if (t.includes("kept") || t.includes("resent every flush"))
    return { category: "kept_until_recovery", attempts: null };
  if (t.includes("halved")) return { category: "batch_halved_then_dropped", attempts: null };
  const retries = /(\d+)\s+retries/.exec(t);
  if (retries) return { category: "retried_then_dropped", attempts: Number(retries[1]) + 1 };
  if (t.includes("dequeued") || t.includes("done")) return { category: "delivered", attempts: 1 };
  if (t.includes("dropped")) return { category: "dropped_first_attempt", attempts: 1 };
  return { category: "unknown", attempts: null };
}

// ---------------------------------------------------------------------------------------------
// Retry analysis.

export interface RetryObservation {
  scenario: string;
  attempts: number;
  probe_events: number;
  probe_events_delivered: number;
  attempts_before_restart: number;
  attempts_after_restart: number;
  delays_s: number[];
  median_delay_s: number | null;
  total_s: number;
  batch_sizes: (number | null)[];
  wire_bytes_total: number;
  wire_bytes_mean: number;
  requests_per_hour: number | null;
  retry_after_s: number | null;
  min_delay_vs_retry_after: number | null;
  restarted: boolean;
  survived_restart: boolean | null;
  recovered: boolean;
  delivered_after_recovery: boolean;
  delivery_delay_s: number | null;
  rows_delivered: number | null;
  duplicate_rows: number | null;
  duplicate_deliveries: number;
  outcome: string;
  notes: string[];
}

function firstAt(
  timeline: TimelineEntry[],
  type: TimelineEntry["type"],
  after = -1,
): number | null {
  for (const t of timeline) if (t.type === type && t.t_ms > after) return t.t_ms;
  return null;
}

export function analyzeRetry(run: Run, sdk: Sdk): RetryObservation | null {
  const spec = run.scenario?.retry;
  const reqs = run.requests.filter((r) => r.sdk === sdk && r.route_kind === "ingest");
  const probeIds = new Set(reqs.flatMap((r) => r.probe_ids));
  if (probeIds.size === 0) return null;
  const probeReqs = reqs.filter((r) => r.event_ids.some((id) => probeIds.has(id)));
  const failing = probeReqs.filter((r) => r.answered_by === "plan" || r.answered_by === "drop");
  const notes: string[] = [];
  const first = failing[0]?.t_ms ?? probeReqs[0]?.t_ms ?? 0;
  const recoverAt = firstAt(run.timeline, "recover", first);
  const restartAt = firstAt(run.timeline, "app_start", first);
  const delays: number[] = [];
  for (let i = 1; i < failing.length; i++) {
    delays.push(
      round(
        ((failing[i] as RecordedRequest).t_ms - (failing[i - 1] as RecordedRequest).t_ms) / 1000,
      ),
    );
  }
  const total = failing.length > 1 ? ((failing.at(-1) as RecordedRequest).t_ms - first) / 1000 : 0;
  const before = failing.filter((r) => restartAt === null || r.t_ms < restartAt).length;
  const after = failing.length - before;
  const delivered = probeReqs.filter((r) => r.answered_by === "worker" && isOk(r.status));
  const deliveredAfter = delivered.filter((r) => recoverAt !== null && r.t_ms >= recoverAt);
  const perId = new Map<string, number>();
  for (const r of delivered)
    for (const id of r.event_ids) if (probeIds.has(id)) perId.set(id, (perId.get(id) ?? 0) + 1);
  const duplicateDeliveries = [...perId.values()].reduce((s, n) => s + Math.max(0, n - 1), 0);
  let rows: number | null = null;
  let duplicateRows: number | null = null;
  if (delivered.some((r) => r.worker !== null)) {
    const rowCount = new Map<string, number>();
    for (const r of delivered) {
      for (const row of r.worker?.rows ?? []) {
        const id = String(row.event_id);
        if (probeIds.has(id)) rowCount.set(id, (rowCount.get(id) ?? 0) + 1);
      }
    }
    rows = [...rowCount.values()].reduce((s, n) => s + n, 0);
    duplicateRows = [...rowCount.values()].reduce((s, n) => s + Math.max(0, n - 1), 0);
  }
  const sizes = failing.map((r) => r.events);
  // PostHog's 413 path: the next attempt carries half the previous batch.
  const halved = sizes.some((size, i) => {
    const prev = sizes[i - 1];
    return (
      i > 0 &&
      size !== null &&
      prev !== null &&
      prev !== undefined &&
      prev > 1 &&
      size === Math.floor(prev / 2)
    );
  });
  const allDelivered = perId.size === probeIds.size;
  let outcome: string;
  if (failing.length === 0) outcome = delivered.length > 0 ? "delivered" : "not_sent";
  else if (halved)
    outcome = allDelivered ? "batch_halved_then_delivered" : "batch_halved_then_dropped";
  else if (deliveredAfter.length > 0)
    outcome = allDelivered ? "kept_until_recovery" : "partially_kept";
  else if (failing.length === 1) outcome = "dropped_first_attempt";
  else outcome = "retried_then_dropped";
  if (recoverAt === null)
    notes.push("the run has no recovery step: delivery after recovery not observed");
  if (restartAt === null) notes.push("the app was not restarted during the run");
  const lastFail = failing.at(-1)?.t_ms ?? null;
  if (outcome === "retried_then_dropped" && lastFail !== null && recoverAt !== null) {
    notes.push(`last attempt ${round((recoverAt - lastFail) / 1000)} s before recovery`);
  }
  const windowEnd = recoverAt ?? run.requests.at(-1)?.t_ms ?? first;
  const windowH = (windowEnd - first) / 3_600_000;
  const retryAfter = spec?.retry_after ?? null;
  const wire = failing.reduce((s, r) => s + r.wire_bytes, 0);
  return {
    scenario: run.scenario?.id ?? run.id,
    attempts: failing.length,
    probe_events: probeIds.size,
    probe_events_delivered: perId.size,
    attempts_before_restart: before,
    attempts_after_restart: after,
    delays_s: delays,
    median_delay_s: median(delays),
    total_s: round(total),
    batch_sizes: sizes,
    wire_bytes_total: wire,
    wire_bytes_mean: failing.length ? Math.round(wire / failing.length) : 0,
    requests_per_hour: windowH > 0 ? round(failing.length / windowH, 1) : null,
    retry_after_s: retryAfter,
    min_delay_vs_retry_after:
      retryAfter && delays.length ? round(Math.min(...delays) / retryAfter) : null,
    restarted: restartAt !== null,
    // Survived = the SDK sent the probe events again after the app restarted.
    survived_restart:
      restartAt === null
        ? null
        : after > 0 || deliveredAfter.some((r) => r.t_ms > (restartAt as number)),
    recovered: recoverAt !== null,
    delivered_after_recovery: deliveredAfter.length > 0,
    delivery_delay_s:
      deliveredAfter[0] && recoverAt !== null
        ? round((deliveredAfter[0].t_ms - recoverAt) / 1000)
        : null,
    rows_delivered: rows,
    duplicate_rows: duplicateRows,
    duplicate_deliveries: duplicateDeliveries,
    outcome,
    notes,
  };
}

const RETRY_KEYS: { scenario: string; key: string; responsesRow: string | null }[] = [
  { scenario: "err-400", key: "400", responsesRow: "400" },
  { scenario: "err-401", key: "401", responsesRow: "401" },
  { scenario: "err-413", key: "413", responsesRow: "413" },
  { scenario: "err-429-retry-after", key: "429+Retry-After", responsesRow: "429" },
  { scenario: "err-429", key: "429", responsesRow: "429" },
  { scenario: "err-503", key: "503", responsesRow: "503" },
  { scenario: "err-network", key: "network error", responsesRow: null },
];

function compareRetry(expected: ExpectedRow | null, observed: RetryObservation | null): string {
  if (observed === null) return "not_recorded";
  if (expected === null) return "not_in_table";
  if (expected.category === "unknown") return "unknown";
  if (expected.category !== observed.outcome) return "MISMATCH";
  if (expected.attempts !== null && expected.attempts !== observed.attempts) return "MISMATCH";
  return "match";
}

// ---------------------------------------------------------------------------------------------
// Segment 401 long run.

export interface PhaseStats {
  phase: string;
  duration_s: number;
  attempts: number;
  requests_per_hour: number | null;
  median_interval_s: number | null;
  wire_bytes: number;
  bytes_per_hour: number | null;
  events_per_request_max: number;
  probe_in_last_attempt: boolean | null;
}

export function analyzeLong(run: Run, sdk: Sdk): Json | null {
  const reqs = run.requests.filter((r) => r.sdk === sdk && r.route_kind === "ingest");
  if (reqs.length === 0) return null;
  const probeIds = new Set(reqs.flatMap((r) => r.probe_ids));
  const end = run.timeline.find((t) => t.type === "stop")?.t_ms ?? reqs.at(-1)?.t_ms ?? 0;
  const phases = run.timeline
    .filter((t) => t.type === "phase")
    .map((t) => ({ phase: String(t.phase), at: t.t_ms }));
  const stats: PhaseStats[] = [];
  for (const [i, p] of phases.entries()) {
    const until = phases[i + 1]?.at ?? end;
    const inPhase = reqs.filter((r) => r.t_ms >= p.at && r.t_ms < until);
    const failing = inPhase.filter((r) => r.answered_by !== "worker");
    const intervals: number[] = [];
    for (let j = 1; j < failing.length; j++) {
      intervals.push(
        ((failing[j] as RecordedRequest).t_ms - (failing[j - 1] as RecordedRequest).t_ms) / 1000,
      );
    }
    const hours = (until - p.at) / 3_600_000;
    const bytes = failing.reduce((s, r) => s + r.wire_bytes, 0);
    const last = failing.at(-1);
    stats.push({
      phase: p.phase,
      duration_s: Math.round((until - p.at) / 1000),
      attempts: failing.length,
      requests_per_hour: hours > 0 ? round(failing.length / hours, 1) : null,
      median_interval_s: median(intervals) === null ? null : round(median(intervals) as number),
      wire_bytes: bytes,
      bytes_per_hour: hours > 0 ? Math.round(bytes / hours) : null,
      events_per_request_max: Math.max(0, ...failing.map((r) => r.events ?? 0)),
      probe_in_last_attempt: last ? last.event_ids.some((id) => probeIds.has(id)) : null,
    });
  }
  // Verdict from the idle foreground phase: constant cadence to the end with the probe still in
  // the batch = retries forever; probe gone long before the end = gave up.
  const idle = stats.find((s) => s.phase === "idle-foreground") ?? stats[0];
  const idleStart = phases.find((p) => p.phase === idle?.phase)?.at ?? 0;
  const idleEnd = idleStart + (idle?.duration_s ?? 0) * 1000;
  const idleFails = reqs.filter(
    (r) => r.t_ms >= idleStart && r.t_ms < idleEnd && r.answered_by !== "worker",
  );
  const intervals: number[] = [];
  for (let j = 1; j < idleFails.length; j++) {
    intervals.push(
      ((idleFails[j] as RecordedRequest).t_ms - (idleFails[j - 1] as RecordedRequest).t_ms) / 1000,
    );
  }
  const q = Math.max(1, Math.floor(intervals.length / 4));
  const early = median(intervals.slice(0, q));
  const late = median(intervals.slice(-q));
  const lastProbe = [...idleFails]
    .reverse()
    .find((r) => r.event_ids.some((id) => probeIds.has(id)));
  const med = median(intervals);
  let verdict = "inconclusive";
  if (idleFails.length >= 10 && med !== null && lastProbe) {
    const tail = (idleEnd - lastProbe.t_ms) / 1000;
    if (tail <= 3 * med && late !== null && early !== null && late <= 1.5 * early)
      verdict = "retries_forever";
    else if (tail > 3 * med) verdict = "gave_up";
    else verdict = "retries_with_growing_interval";
  } else if (idleFails.length > 0 && idleFails.length < 10) {
    verdict = idleFails.length === 1 ? "gave_up" : "inconclusive";
  }
  const recover = firstAt(run.timeline, "recover");
  const deliveredProbe = reqs.filter(
    (r) =>
      r.answered_by === "worker" && isOk(r.status) && r.event_ids.some((id) => probeIds.has(id)),
  );
  const perDay = idle?.requests_per_hour != null ? Math.round(idle.requests_per_hour * 24) : null;
  return {
    verdict,
    idle_median_interval_s: med === null ? null : round(med),
    idle_early_vs_late_interval_s: [
      early === null ? null : round(early),
      late === null ? null : round(late),
    ],
    idle_requests_per_day_per_device: perDay,
    idle_mb_per_day_per_device:
      idle?.bytes_per_hour != null ? round((idle.bytes_per_hour * 24) / 1_000_000, 1) : null,
    phases: stats,
    recovered: recover !== null,
    probe_deliveries_after_recovery: deliveredProbe.filter(
      (r) => recover !== null && r.t_ms >= recover,
    ).length,
    battery:
      "not measured by the recorder; see CHECKLIST.md for the optional adb batterystats reading",
  };
}

// ---------------------------------------------------------------------------------------------
// Identity journey (PoC 5 ②).

function propsOf(e: Json): Json {
  return (e.properties ?? {}) as Json;
}

function phaseAt(run: Run, t: number): string | null {
  let phase: string | null = null;
  for (const entry of run.timeline)
    if (entry.type === "phase" && entry.t_ms <= t) phase = String(entry.phase);
  return phase;
}

export function analyzeIdentity(run: Run, sdk: Sdk): Json | null {
  const reqs = fixtureRequests(run, sdk).filter((r) => r.route_kind === "ingest");
  if (reqs.length === 0) return null;
  const events = reqs.flatMap((r) => batchOf(r).map((e) => ({ e, phase: phaseAt(run, r.t_ms) })));
  if (sdk === "segment") {
    return {
      events: events.map(({ e, phase }) => ({
        type: e.type,
        name: e.event ?? e.name ?? null,
        userId: e.userId ?? null,
        anonymousId: e.anonymousId ?? null,
        context_traits_keys: Object.keys(((e.context as Json | undefined)?.traits ?? {}) as Json),
        phase,
      })),
    };
  }
  const rowsOut = events.map(({ e, phase }) => {
    const p = propsOf(e);
    return {
      event: e.event,
      distinct_id: e.distinct_id ?? p.distinct_id ?? null,
      $is_identified: "$is_identified" in p ? p.$is_identified : "(absent)",
      $screen_name: p.$screen_name ?? null,
      $anon_distinct_id: p.$anon_distinct_id ?? null,
      $session_id: p.$session_id ?? null,
      phase,
    };
  });
  const isIdentified = rowsOut.filter((r) => r.$is_identified !== "(absent)");
  const absent = [
    ...new Set(rowsOut.filter((r) => r.$is_identified === "(absent)").map((r) => String(r.event))),
  ];
  const ofEvent = (name: string) => rowsOut.find((r) => r.event === name);
  const reidentify = rowsOut.filter(
    (r) => r.event === "$identify" && r.distinct_id === "rn-user-B",
  )[0];
  const afterSettings = ofEvent("after_settings");
  const afterRestart = ofEvent("after_restart");
  const afterReset = ofEvent("after_reset");
  const anon = ofEvent("anon_event");
  const identifyA = rowsOut.find((r) => r.event === "$identify" && r.distinct_id === "rn-user-A");
  const answers = {
    is_identified: {
      anon_event: anon?.$is_identified ?? null,
      user_a_event: ofEvent("user_a_event")?.$is_identified ?? null,
      after_restart: afterRestart?.$is_identified ?? null,
      after_reset: afterReset?.$is_identified ?? null,
      absent_on: absent,
      present_on_events: isIdentified.length,
    },
    screen_name: {
      anon_event: anon?.$screen_name ?? null,
      identify_a: identifyA?.$screen_name ?? null,
      after_settings: afterSettings?.$screen_name ?? null,
      after_restart: afterRestart?.$screen_name ?? null,
      after_reset: afterReset?.$screen_name ?? null,
    },
    reidentify_without_reset: {
      anon_distinct_id: reidentify?.$anon_distinct_id ?? null,
      is_previous_user: reidentify ? reidentify.$anon_distinct_id === "rn-user-A" : null,
    },
    session_id: {
      distinct_values: [...new Set(rowsOut.map((r) => r.$session_id).filter((v) => v !== null))]
        .length,
      changes_after_reset: anon && afterReset ? anon.$session_id !== afterReset.$session_id : null,
    },
  };
  // What fixtures/posthog/README.md states from the source, checked against the recording.
  const claims = [
    {
      claim: "capture() events carry $is_identified (boolean)",
      observed:
        typeof anon?.$is_identified === "boolean" &&
        typeof ofEvent("user_a_event")?.$is_identified === "boolean",
    },
    {
      claim: "$identify does not carry $is_identified",
      observed: identifyA ? identifyA.$is_identified === "(absent)" : null,
    },
    {
      claim:
        "screen(name) makes later events of the session, including $identify, carry $screen_name",
      observed: identifyA
        ? identifyA.$screen_name === "Home" && anon?.$screen_name === "Home"
        : null,
    },
    {
      claim: "identify(B) while identified as A without reset() sends $anon_distinct_id = A",
      observed: answers.reidentify_without_reset.is_previous_user,
    },
  ].map((c) => ({
    ...c,
    verdict: c.observed === null ? "not_recorded" : c.observed ? "confirmed" : "CONTRADICTED",
  }));
  return { events: rowsOut, answers, readme_claims: claims };
}

// ---------------------------------------------------------------------------------------------
// Promoted columns (PoC 5 ③).

const PROMOTED = [
  "session_id",
  "view_name",
  "platform",
  "os_name",
  "os_version",
  "app_version",
  "country_code",
] as const;

function payloadValue(sdk: Sdk, e: Json, column: (typeof PROMOTED)[number]): unknown {
  const ctx = (e.context ?? {}) as Json;
  const p = propsOf(e);
  if (sdk === "segment") {
    switch (column) {
      case "session_id":
        return null;
      case "view_name":
        return e.type === "screen" || e.type === "page" ? (e.name ?? null) : undefined;
      case "platform":
        return ((ctx.os ?? {}) as Json).name ?? null;
      case "os_name":
        return ((ctx.os ?? {}) as Json).name ?? null;
      case "os_version":
        return ((ctx.os ?? {}) as Json).version ?? null;
      case "app_version":
        return ((ctx.app ?? {}) as Json).version ?? null;
      case "country_code":
        return undefined;
    }
  }
  switch (column) {
    case "session_id":
      return p.$session_id ?? null;
    case "view_name":
      return e.event === "$screen" ? (p.$screen_name ?? null) : undefined;
    case "platform":
      return p.$os_name ?? p.$os ?? null;
    case "os_name":
      return p.$os_name ?? p.$os ?? null;
    case "os_version":
      return p.$os_version ?? null;
    case "app_version":
      return p.$app_version ?? null;
    case "country_code":
      return undefined;
  }
}

function filled(v: unknown): boolean {
  return v !== null && v !== undefined && v !== "" && v !== "unknown";
}

export function promotedColumns(runs: Run[], sdk: Sdk, platform: Platform): Json | null {
  const reqs = runs.flatMap((run) =>
    fixtureRequests(run, sdk).filter((r) => r.route_kind === "ingest" && r.platform === platform),
  );
  const rows = reqs.flatMap((r) => r.worker?.rows ?? []);
  const events = reqs.flatMap((r) => batchOf(r));
  if (events.length === 0) return null;
  const columns: Json = {};
  for (const column of PROMOTED) {
    const eligibleRows = rows.filter((row) =>
      column === "view_name" ? row.event_kind === "screen" || row.event_kind === "page" : true,
    );
    const rowFilled = eligibleRows.filter((row) => filled(row[column]));
    const payloadEligible = events
      .map((e) => payloadValue(sdk, e, column))
      .filter((v) => v !== undefined);
    const payloadFilled = payloadEligible.filter(filled);
    columns[column] = {
      eligible_rows: eligibleRows.length,
      filled_rows: rowFilled.length,
      fill_rate: eligibleRows.length ? round(rowFilled.length / eligibleRows.length, 3) : null,
      values: [...new Set(rowFilled.map((row) => String(row[column])))].slice(0, 5),
      payload_eligible: column === "country_code" ? null : payloadEligible.length,
      payload_filled: column === "country_code" ? null : payloadFilled.length,
      payload_values: [...new Set(payloadFilled.map(String))].slice(0, 5),
    };
  }
  return {
    rows: rows.length,
    events: events.length,
    observed_rows: rows.length > 0,
    columns,
    note:
      rows.length === 0
        ? "no Worker rows in this session (upstream was not the local Worker): payload side only"
        : "country_code comes from request.cf, which the local Worker fakes; check it on staging",
  };
}

// ---------------------------------------------------------------------------------------------
// Diff against the committed reference recording (`reference_fixtures` in scenarios.json).

function flatten(value: unknown, prefix: string, out: Map<string, string>): void {
  if (Array.isArray(value)) {
    out.set(prefix, "array");
    if (value.length > 0) flatten(value[0], `${prefix}[]`, out);
    return;
  }
  if (value !== null && typeof value === "object") {
    out.set(prefix || "(root)", "object");
    for (const [k, v] of Object.entries(value as Json))
      flatten(v, prefix ? `${prefix}.${k}` : k, out);
    return;
  }
  out.set(prefix, value === null ? "null" : typeof value);
}

function sdkKeys(sdk: Sdk, e: Json): Map<string, string> {
  const all = new Map<string, string>();
  flatten(e, "", all);
  const out = new Map<string, string>();
  for (const [k, t] of all) {
    if (sdk === "segment" && /^(properties|traits)\./.test(k)) continue;
    if (sdk === "posthog" && /^properties\.[^$]/.test(k)) continue;
    if (sdk === "posthog" && /^properties\.\$(set|set_once)\./.test(k)) continue;
    out.set(k, t);
  }
  return out;
}

function eventGroup(sdk: Sdk, e: Json): string {
  if (sdk === "segment") return String(e.type ?? "?");
  const name = String(e.event ?? "?");
  return name.startsWith("$") ? name : "(custom event)";
}

const NATIVE_FIELDS: Record<Sdk, string[]> = {
  segment: [
    "context.os.name",
    "context.os.version",
    "context.device.type",
    "context.device.manufacturer",
    "context.device.model",
    "context.library.name",
    "context.library.version",
    "context.app.version",
    "context.locale",
    "context.timezone",
    "context.network.wifi",
  ],
  posthog: [
    "properties.$os_name",
    "properties.$os_version",
    "properties.$device_type",
    "properties.$device_manufacturer",
    "properties.$device_name",
    "properties.$lib",
    "properties.$lib_version",
    "properties.$app_version",
    "properties.$is_emulator",
    "properties.$locale",
    "properties.$timezone",
  ],
};

function pick(e: Json, path: string): unknown {
  let cur: unknown = e;
  for (const part of path.split("."))
    cur = cur && typeof cur === "object" ? (cur as Json)[part] : undefined;
  return cur;
}

function referenceEvents(
  root: string,
  sdk: Sdk,
  dir: string,
  platform: Platform,
): { events: Json[]; headers: Json[] } {
  const resolvedDir = dir.replaceAll("{platform}", platform);
  const full = join(root, "..", resolvedDir);
  if (!existsSync(full)) return { events: [], headers: [] };
  const events: Json[] = [];
  const headers: Json[] = [];
  for (const name of readdirSync(full)) {
    if (!name.endsWith(".json") || name.endsWith(".rows.json") || name.endsWith(".calls.json"))
      continue;
    const f = JSON.parse(readFileSync(join(full, name), "utf8")) as Json;
    const req = f.request as Json | undefined;
    const bodyText = (req?.body_text ?? null) as string | null;
    const body = typeof bodyText === "string" ? (JSON.parse(bodyText) as Json) : null;
    const batch = Array.isArray(body?.batch) ? (body.batch as Json[]) : [];
    const mine = batch.filter((e) => {
      const os = String(pick(e, "context.os.name") ?? pick(e, "properties.$os_name") ?? "");
      return platform === "android" ? /android/i.test(os) : /ios/i.test(os);
    });
    if (mine.length > 0) headers.push((req?.headers ?? {}) as Json);
    events.push(...mine);
  }
  void sdk;
  return { events, headers };
}

export function diffReference(
  fixturesRoot: string,
  file: ScenarioFile,
  runs: Run[],
  sdk: Sdk,
  platform: Platform,
): Json {
  const recordedReqs = runs.flatMap((run) =>
    run.scenario?.fixtures
      ? fixtureRequests(run, sdk).filter(
          (r) => r.route_kind === "ingest" && r.platform === platform,
        )
      : [],
  );
  const recorded = recordedReqs.flatMap(batchOf);
  const sdkMeta = file.sdks[sdk] ?? missingSdk(sdk);
  const reference = referenceEvents(fixturesRoot, sdk, sdkMeta.reference_fixtures, platform);
  if (recorded.length === 0) return { status: "no recorded events" };
  if (reference.events.length === 0) {
    return {
      status: `no reference ${platform} events in ${sdkMeta.reference_fixtures}`,
    };
  }
  const groups = new Set([...recorded, ...reference.events].map((e) => eventGroup(sdk, e)));
  const perGroup: Json = {};
  for (const g of [...groups].sort()) {
    const rec = new Map<string, string>();
    const con = new Map<string, string>();
    for (const e of recorded.filter((x) => eventGroup(sdk, x) === g))
      for (const [k, t] of sdkKeys(sdk, e)) rec.set(k, t);
    for (const e of reference.events.filter((x) => eventGroup(sdk, x) === g))
      for (const [k, t] of sdkKeys(sdk, e)) con.set(k, t);
    if (rec.size === 0 || con.size === 0) {
      perGroup[g] = { only: rec.size === 0 ? "reference" : "recorded" };
      continue;
    }
    const onlyRecorded = [...rec.keys()].filter((k) => !con.has(k)).sort();
    const onlyReference = [...con.keys()].filter((k) => !rec.has(k)).sort();
    const typeChanged = [...rec.keys()]
      .filter((k) => con.has(k) && con.get(k) !== rec.get(k))
      .map((k) => `${k}: reference ${con.get(k)}, recorded ${rec.get(k)}`);
    perGroup[g] = {
      only_recorded: onlyRecorded,
      only_reference: onlyReference,
      type_changed: typeChanged,
    };
  }
  const values: Json = {};
  const fields = NATIVE_FIELDS[sdk];
  if (fields === undefined) throw new Error(`no native fields for sdk ${sdk}`);
  for (const path of fields) {
    const r = [...new Set(recorded.map((e) => JSON.stringify(pick(e, path) ?? null)))];
    const c = [...new Set(reference.events.map((e) => JSON.stringify(pick(e, path) ?? null)))];
    values[path] = {
      recorded: r.slice(0, 4),
      reference: c.slice(0, 4),
      same: r.join() === c.join(),
    };
  }
  const recHeaders = [...new Set(recordedReqs.flatMap((r) => Object.keys(r.headers)))]
    .filter((h) => !HOP_BY_HOP.has(h))
    .sort();
  const conHeaders = [...new Set(reference.headers.flatMap((h) => Object.keys(h)))].sort();
  const headerValues: Json = {};
  for (const h of ["content-type", "user-agent", "content-encoding"]) {
    headerValues[h] = {
      recorded: [...new Set(recordedReqs.map((r) => r.headers[h] ?? null))].slice(0, 3),
      reference: [
        ...new Set(reference.headers.map((x) => (x[h] as string | undefined) ?? null)),
      ].slice(0, 3),
    };
  }
  const bodyKeys = (bodies: (Json | null)[]) =>
    [...new Set(bodies.flatMap((b) => Object.keys(b ?? {})))].sort();
  return {
    status: "compared",
    recorded_events: recorded.length,
    reference_events: reference.events.length,
    body_keys: { recorded: bodyKeys(recordedReqs.map(parseBody)), reference: null },
    headers: { recorded: recHeaders, reference: conHeaders, values: headerValues },
    per_event_type: perGroup,
    native_values: values,
  };
}

// ---------------------------------------------------------------------------------------------
// Worker outcome on the recorded traffic.

function workerFindings(
  runs: Run[],
  sdk: Sdk,
  platform: Platform,
): { happy: Json; findings: string[] } {
  const happy: Json = {};
  const findings: string[] = [];
  for (const run of runs) {
    if (!run.scenario || run.platform !== platform) continue;
    if (run.scenario.group === "retry" || run.scenario.group === "retry-long") continue;
    const reqs = run.requests.filter((r) => r.sdk === sdk && r.answered_by === "worker");
    if (reqs.length === 0) continue;
    const statuses: Record<string, number> = {};
    const rejected: Record<string, number> = {};
    const discarded: Record<string, number> = {};
    let rows = 0;
    for (const r of reqs) {
      statuses[String(r.status)] = (statuses[String(r.status)] ?? 0) + 1;
      rows += r.worker?.rows.length ?? 0;
      const log = r.worker?.request_log as { rejected?: Json; discarded?: Json } | null | undefined;
      for (const [k, v] of Object.entries(log?.rejected ?? {}))
        rejected[k] = (rejected[k] ?? 0) + Number(v);
      for (const [k, v] of Object.entries(log?.discarded ?? {}))
        discarded[k] = (discarded[k] ?? 0) + Number(v);
      if (!isOk(r.status)) {
        findings.push(
          `${run.scenario.id}: the Worker answered ${r.status} to ${r.method} ${r.path} (${r.response_body.slice(0, 80)})`,
        );
      }
    }
    for (const [k, v] of Object.entries(rejected)) {
      findings.push(`${run.scenario.id}: the Worker quarantined ${v} event(s) as ${k}`);
    }
    happy[run.scenario.id] = { requests: reqs.length, statuses, rows, rejected, discarded };
  }
  return { happy, findings };
}

// ---------------------------------------------------------------------------------------------
// Report.

function mdTable(header: string[], rows: (string | number | null | undefined)[][]): string[] {
  return [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.map((c) => String(c ?? "-").replace(/\|/g, "\\|")).join(" | ")} |`),
  ];
}

function renderMd(result: Json): string {
  const out: string[] = [];
  const r = result as {
    sdk: string;
    version: string;
    platform: string;
    device: DeviceInfo | null;
    recorded_at: string;
    scenarios_missing: string[];
    retry_table: Record<
      string,
      {
        expected_responses_ts: ExpectedRow | null;
        observed: RetryObservation | null;
        verdict: string;
      }
    >;
    differences_from_responses_ts: string[];
    adapter_findings: string[];
    segment_401_long: Json | null;
    identity: Json | null;
    promoted_columns: Json | null;
    reference_diff: Json;
    happy_path: Json;
    aux_calls: Json[];
  };
  out.push(`# ${r.sdk} ${r.version} on ${r.platform}: recorded results`, "");
  out.push(
    `Generated by \`harness/recorders/rn/postprocess/postprocess.ts\`; do not edit. Recorded ${r.recorded_at} on ` +
      `${r.device?.manufacturer ?? "?"} ${r.device?.model ?? "?"}, ${r.platform} ${r.device?.os_version ?? "?"}` +
      `${r.device?.is_device === false ? " (emulator / simulator)" : ""}.`,
    "",
  );
  if (r.scenarios_missing.length > 0)
    out.push(`Missing scenarios: ${r.scenarios_missing.join(", ")}.`, "");
  out.push("## Observed retry behavior (app in foreground, SDK defaults)", "");
  out.push(
    ...mdTable(
      [
        "Status",
        "Attempts",
        "Delays (s)",
        "Outcome",
        "Survived restart",
        "After recovery",
        "responses.ts",
        "Verdict",
      ],
      Object.entries(r.retry_table).map(([k, v]) => [
        k,
        v.observed?.attempts ?? null,
        v.observed
          ? JSON.stringify(v.observed.delays_s.slice(0, 12)) +
            (v.observed.delays_s.length > 12 ? "…" : "")
          : null,
        v.observed?.outcome ?? "not recorded",
        v.observed?.survived_restart === null || v.observed === null
          ? "-"
          : v.observed.survived_restart
            ? "yes"
            : "no",
        v.observed
          ? v.observed.delivered_after_recovery
            ? `delivered after ${v.observed.delivery_delay_s} s, ${v.observed.duplicate_deliveries} duplicate(s)`
            : "not delivered"
          : null,
        v.expected_responses_ts?.text ?? "(no row)",
        v.verdict,
      ]),
    ),
    "",
  );
  out.push("## Differences from apps/ingest/src/shell/responses.ts", "");
  out.push(
    ...(r.differences_from_responses_ts.length
      ? r.differences_from_responses_ts.map((d) => `- ${d}`)
      : ["- none"]),
    "",
  );
  if (r.segment_401_long) {
    const l = r.segment_401_long as {
      verdict: string;
      phases: PhaseStats[];
      idle_requests_per_day_per_device: number | null;
      idle_mb_per_day_per_device: number | null;
      idle_median_interval_s: number | null;
      probe_deliveries_after_recovery: number;
    };
    out.push("## Segment 401 long run (work plan decision 8)", "");
    out.push(
      `Verdict: **${l.verdict}**. Idle foreground: median interval ${l.idle_median_interval_s} s, ` +
        `${l.idle_requests_per_day_per_device} requests and ${l.idle_mb_per_day_per_device} MB per device per day if it never stops. ` +
        `Probe deliveries after recovery: ${l.probe_deliveries_after_recovery}.`,
      "",
    );
    out.push(
      ...mdTable(
        [
          "Phase",
          "Duration (s)",
          "Attempts",
          "Per hour",
          "Median interval (s)",
          "Bytes/hour",
          "Max events/request",
          "Probe in last attempt",
        ],
        l.phases.map((p) => [
          p.phase,
          p.duration_s,
          p.attempts,
          p.requests_per_hour,
          p.median_interval_s,
          p.bytes_per_hour,
          p.events_per_request_max,
          String(p.probe_in_last_attempt),
        ]),
      ),
      "",
    );
  }
  if (r.identity) {
    out.push("## Identity journey", "");
    const id = r.identity as {
      answers?: Json;
      readme_claims?: { claim: string; verdict: string }[];
    };
    if (id.answers) out.push("```json", JSON.stringify(id.answers, null, 2), "```", "");
    if (id.readme_claims) {
      out.push(
        ...mdTable(
          ["Claim in fixtures/posthog/README.md", "Verdict"],
          id.readme_claims.map((c) => [c.claim, c.verdict]),
        ),
        "",
      );
    }
  }
  if (r.promoted_columns) {
    const p = r.promoted_columns as { columns: Record<string, Json>; note: string };
    out.push("## Promoted columns (PoC 5 ③)", "", p.note, "");
    out.push(
      ...mdTable(
        [
          "Column",
          "Fill rate (rows)",
          "Filled/eligible",
          "Values",
          "Payload filled/eligible",
          "Payload values",
        ],
        Object.entries(p.columns).map(([k, v]) => [
          k,
          v.fill_rate as number | null,
          `${v.filled_rows}/${v.eligible_rows}`,
          (v.values as string[]).join(", "),
          v.payload_eligible === null ? "-" : `${v.payload_filled}/${v.payload_eligible}`,
          (v.payload_values as string[]).join(", "),
        ]),
      ),
      "",
    );
  }
  out.push("## Adapter findings", "");
  out.push(
    ...(r.adapter_findings.length ? r.adapter_findings.map((d) => `- ${d}`) : ["- none"]),
    "",
  );
  out.push(
    "## Against the committed reference recording",
    "",
    "```json",
    JSON.stringify(r.reference_diff, null, 2),
    "```",
    "",
  );
  out.push("## Side calls", "");
  out.push(
    ...mdTable(
      ["Method", "Path", "Query", "Statuses", "Count"],
      r.aux_calls.map((a) => [
        String(a.method),
        String(a.path),
        String(a.query),
        JSON.stringify(a.statuses),
        Number(a.count),
      ]),
    ),
    "",
  );
  return out.join("\n");
}

export interface PostprocessSummary {
  fixtures: FixtureWrite[];
  results: string[];
  calls: string[];
  platforms: Platform[];
}

export function runPostprocess(opts: PostprocessOptions): PostprocessSummary {
  const file = loadScenarios();
  const sessionDir = resolve(opts.session);
  const sessionMeta = JSON.parse(readFileSync(join(sessionDir, "session.json"), "utf8")) as Json;
  const runs = loadRuns(sessionDir, file);
  const platforms = PLATFORMS.filter((p) =>
    runs.some((r) => r.platform === p && r.scenario !== null),
  );
  const summary: PostprocessSummary = { fixtures: [], results: [], calls: [], platforms };
  mkdirSync(opts.resultsOut, { recursive: true });
  for (const platform of platforms) {
    const device = deviceFor(runs, platform);
    const latest = latestRuns(runs, platform);
    for (const sdk of SDKS) {
      const info = file.sdks[sdk];
      const relevant = file.scenarios.filter((s) => s.sdks.includes(sdk));
      if (!relevant.some((s) => latest.has(s.id))) continue;
      const sdkMeta = info ?? missingSdk(sdk);
      const version = resolvedSdkVersion(sdkMeta, device);
      const written = writeFixtures(opts, file, runs, platform, sdk, device, sessionMeta);
      if (written) {
        summary.fixtures.push(written);
        summary.calls.push(...written.calls);
      }

      const expected = loadExpectedResponsesTable(opts.responsesTs, sdk, sdkMeta, version);
      const retryTable: Json = {};
      const differences: string[] = [];
      for (const k of RETRY_KEYS) {
        const run = latest.get(k.scenario);
        const observed = run ? analyzeRetry(run, sdk) : null;
        const exp = k.responsesRow ? (expected[k.responsesRow] ?? null) : null;
        const verdict = compareRetry(exp, observed);
        retryTable[k.key] = { expected_responses_ts: exp, observed, verdict };
        if (verdict === "MISMATCH" && observed) {
          differences.push(
            `${k.key}: responses.ts says "${exp?.text}" (${exp?.category}${exp?.attempts ? `, ${exp.attempts} attempts` : ""}); ` +
              `observed ${observed.outcome} after ${observed.attempts} attempt(s), delays ${JSON.stringify(observed.delays_s.slice(0, 8))} s`,
          );
        }
        if (
          observed &&
          k.key === "429+Retry-After" &&
          observed.min_delay_vs_retry_after !== null &&
          observed.min_delay_vs_retry_after < 0.9
        ) {
          differences.push(
            `429+Retry-After: the SDK retried sooner than Retry-After (shortest delay ${round((observed.min_delay_vs_retry_after ?? 0) * (observed.retry_after_s ?? 0))} s)`,
          );
        }
        if (verdict === "not_in_table" && observed) {
          differences.push(
            `${k.key}: not in the table; observed ${observed.outcome} after ${observed.attempts} attempt(s)`,
          );
        }
      }
      const longRun = latest.get("segment-401-long");
      const long = sdk === "segment" && longRun ? analyzeLong(longRun, sdk) : null;
      if (
        (long?.verdict === "retries_forever" ||
          long?.verdict === "retries_with_growing_interval") &&
        expected["401"]?.category === "dropped_first_attempt"
      ) {
        differences.push(
          "401 long run: responses.ts expects a first-attempt drop; the SDK kept retrying",
        );
      }
      const identityRun = latest.get("identity-journey");
      const identity = identityRun ? analyzeIdentity(identityRun, sdk) : null;
      const promoted = promotedColumns([...latest.values()], sdk, platform);
      const { happy, findings } = workerFindings([...latest.values()], sdk, platform);
      if (promoted) {
        for (const [col, v] of Object.entries(promoted.columns as Record<string, Json>)) {
          if (
            promoted.observed_rows &&
            v.payload_filled !== null &&
            Number(v.payload_filled) > 0 &&
            Number(v.filled_rows) === 0
          ) {
            findings.push(
              `${col}: the payload carries it (${(v.payload_values as string[]).join(", ")}) but no Worker row has it`,
            );
          }
        }
      }
      const auxMap = new Map<string, Json>();
      for (const run of latest.values()) {
        for (const r of run.requests.filter((x) => x.sdk === sdk && x.route_kind !== "ingest")) {
          const key = `${r.method} ${r.path} ${r.query}`;
          const entry = auxMap.get(key) ?? {
            method: r.method,
            path: r.path,
            query: r.query,
            statuses: {},
            count: 0,
          };
          const statuses = entry.statuses as Record<string, number>;
          statuses[String(r.status)] = (statuses[String(r.status)] ?? 0) + 1;
          entry.count = Number(entry.count) + 1;
          auxMap.set(key, entry);
        }
      }
      const result: Json = {
        sdk: sdkMeta.results_name,
        package: sdkMeta.package,
        version,
        platform,
        device,
        recorded_at: String(sessionMeta.started_at ?? ""),
        session: sessionMeta.session ?? null,
        upstream: sessionMeta.upstream ?? null,
        generated_by: "harness/recorders/rn/postprocess/postprocess.ts",
        scenarios_run: relevant.filter((s) => latest.has(s.id)).map((s) => s.id),
        scenarios_missing: relevant.filter((s) => !latest.has(s.id)).map((s) => s.id),
        happy_path: happy,
        aux_calls: [...auxMap.values()],
        retry_table: retryTable,
        segment_401_long: long,
        identity,
        promoted_columns: promoted,
        reference_diff: diffReference(opts.fixturesRoot, file, [...latest.values()], sdk, platform),
        differences_from_responses_ts: differences,
        adapter_findings: findings,
      };
      const base = join(opts.resultsOut, `${sdkMeta.results_name}-${version}-${platform}`);
      writeFileSync(`${base}.json`, `${JSON.stringify(result, null, 2)}\n`);
      writeFileSync(`${base}.md`, `${renderMd(result)}\n`);
      summary.results.push(`${base}.json`, `${base}.md`);
    }
    summary.calls.push(...writeMixpanelCalls(opts, runs, platform));
  }
  return summary;
}

function parseArgs(argv: string[]): PostprocessOptions {
  const args = argv.filter((a) => a !== "--");
  const session = args.find(
    (a) =>
      !a.startsWith("--") &&
      !["--fixtures-out", "--results-out"].includes(args[args.indexOf(a) - 1] ?? ""),
  );
  if (!session)
    throw new Error(
      "usage: postprocess.ts <session-dir> [--fixtures-out d] [--results-out d] [--force]",
    );
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  return {
    session,
    fixturesOut: resolve(flag("--fixtures-out") ?? join(REPO_DIR, "fixtures")),
    resultsOut: resolve(flag("--results-out") ?? join(KIT_DIR, "results")),
    force: args.includes("--force"),
    responsesTs: join(REPO_DIR, "apps", "ingest", "src", "shell", "responses.ts"),
    fixturesRoot: join(REPO_DIR, "fixtures"),
  };
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const summary = runPostprocess(opts);
    for (const f of summary.fixtures) {
      console.log(`fixtures: ${relative(REPO_DIR, f.dir)} (${f.files.length} files)`);
    }
    for (const c of summary.calls) console.log(`calls:    ${relative(REPO_DIR, c)}`);
    for (const r of summary.results) console.log(`results:  ${relative(REPO_DIR, r)}`);
    if (summary.platforms.length === 0)
      console.log("no scenario runs with a known platform in this session");
  } catch (error) {
    console.error(`postprocess: ${(error as Error).message}`);
    process.exit(1);
  }
}
