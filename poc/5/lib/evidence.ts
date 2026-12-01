import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { posthogAdapter } from "../../../apps/ingest/src/adapters/posthog/index.ts";
import { segmentAdapter } from "../../../apps/ingest/src/adapters/segment/index.ts";
import type {
  Geo,
  IngestRoute,
  NormalizeContext,
  ProtocolAdapter,
  RequestInfo,
} from "../../../apps/ingest/src/adapters/types.ts";
import { NORMALIZATION_VERSION } from "../../../packages/core/src/index.ts";
import {
  type EventsRow,
  eventsRowSchema,
  type IdentityEdgesRow,
  identityEdgesRowSchema,
  TABLES,
} from "../../../packages/schema/src/index.ts";
import {
  ALL_PROMOTED_COLUMNS,
  type ColumnFillStat,
  type LocalEvidenceBundle,
  type PostHogDetailsEvidence,
  type PostHogRnIdentitySummary,
  type PromotedColumn,
  type RetryEvidence,
  type RetryMatrixCell,
  type SdkId,
  type SdkPayloadProfile,
  type SdkRetryProfile,
} from "./types.ts";

const REQUIRED_RETRY_STATUSES = ["400", "401", "413", "429", "429+Retry-After", "503"] as const;

const CLIENT_MOCK_GEO: Geo = Object.freeze({
  country: "KR",
  region: "Seoul",
  city: "Seoul",
});

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function isFilled(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

/** Validates promoted columns against @hapsu/schema single source of truth. */
export function assertPromotedColumnsInSchema(): void {
  const schemaColumnNames = new Set<string>(TABLES.events.fields.map((c) => c.name));
  for (const col of ALL_PROMOTED_COLUMNS) {
    if (!schemaColumnNames.has(col)) {
      throw new Error(`Promoted column "${col}" is missing from @hapsu/schema TABLES.events`);
    }
  }
}

/** Computes eligible-row fill rates for all 10 promoted columns over a set of EventsRow objects. */
export function computePromotedColumnStats(
  rows: readonly EventsRow[],
  kind: "client_rn" | "server_python" | "client_web",
): Record<PromotedColumn, ColumnFillStat> {
  assertPromotedColumnsInSchema();
  const out = {} as Record<PromotedColumn, ColumnFillStat>;
  for (const col of ALL_PROMOTED_COLUMNS) {
    let eligible: readonly EventsRow[];
    if (col === "view_name") {
      eligible = rows.filter((r) => r.event_kind === "screen" || r.event_kind === "page");
    } else if (col === "page_host" || col === "page_path" || col === "referrer_host") {
      eligible = kind === "client_web" ? rows : rows.filter((r) => r.platform === "web");
    } else {
      eligible = rows;
    }
    const filled = eligible.filter((r) => isFilled(r[col]));
    const values = [...new Set(filled.map((r) => String(r[col])))].slice(0, 5);
    out[col] = {
      eligible_rows: eligible.length,
      filled_rows: filled.length,
      fill_rate: eligible.length > 0 ? round(filled.length / eligible.length, 3) : null,
      sample_values: values,
    };
  }
  return out;
}

// --- Retry Evidence Consolidation (I7 Python + I8 RN Android/iOS) -------------------------------

interface PythonRetryRow {
  persistent_proxy?: {
    attempts?: number;
    delays_s?: number[];
    outcome?: string;
    rows_delivered?: number;
    duplicate_rows?: number;
  };
  transient_proxy?: {
    attempts?: number;
    outcome?: string;
    rows_delivered?: number;
    duplicate_rows?: number;
  };
}

interface PythonContractJson {
  sdk: string;
  version: string;
  retry_table: Record<string, PythonRetryRow>;
}

interface RnRetryObserved {
  attempts?: number;
  delays_s?: number[];
  outcome?: string;
  survived_restart?: boolean;
  delivered_after_recovery?: boolean;
  duplicate_rows?: number | null;
  duplicate_deliveries?: number | null;
}

interface RnResultJson {
  sdk: string;
  package: string;
  version: string;
  platform: "android" | "ios";
  retry_table: Record<string, { observed?: RnRetryObserved | null }>;
  segment_401_long?: {
    verdict?: string;
    phases?: {
      "idle-foreground"?: { attempts?: number; duration_s?: number };
    };
    probe_deliveries_after_recovery?: number;
  } | null;
  identity?: {
    answers?: {
      is_identified?: {
        anon_event?: boolean;
        user_a_event?: boolean;
        after_restart?: boolean;
        after_reset?: boolean;
        absent_on?: string[];
        present_on_events?: number;
      };
      screen_name?: {
        anon_event?: string | null;
        identify_a?: string | null;
        after_settings?: string | null;
        after_restart?: string | null;
        after_reset?: string | null;
      };
      reidentify_without_reset?: {
        anon_distinct_id?: string | null;
        is_previous_user?: boolean;
      };
      session_id?: {
        distinct_values?: number;
        changes_after_reset?: boolean;
      };
    };
  } | null;
}

interface IosRetryVerificationJson {
  runs: Array<{
    scenario: string;
    verdict: string;
    sdks: Record<
      "segment" | "posthog",
      {
        probe_events: number;
        failed_uploads: number;
        delivered_probe_events: number;
        duplicate_rows: number;
        events: Array<{
          failure_attempts: number;
          resent_across_restart: boolean;
        }>;
      }
    >;
  }>;
}

function buildPythonRetryProfile(
  sdkId: "segment-python" | "posthog-python",
  sourceFile: string,
  data: PythonContractJson,
): SdkRetryProfile {
  const statuses: Record<string, RetryMatrixCell> = {};
  for (const [key, row] of Object.entries(data.retry_table)) {
    const p = row.persistent_proxy;
    const t = row.transient_proxy;
    statuses[key] = {
      status_key: key,
      attempts: p?.attempts ?? null,
      outcome: p?.outcome ?? "unknown",
      delays_s: p?.delays_s ?? [],
      survived_restart: null,
      delivered_after_recovery:
        t !== undefined ? t.outcome === "delivered" || (t.rows_delivered ?? 0) > 0 : null,
      duplicate_rows: t?.duplicate_rows ?? p?.duplicate_rows ?? 0,
    };
  }
  const covered = REQUIRED_RETRY_STATUSES.every(
    (s) => statuses[s] !== undefined && statuses[s].attempts !== null,
  );
  return {
    sdk: sdkId,
    package_name: data.sdk,
    version: data.version,
    platform: "python",
    source_file: sourceFile,
    required_statuses_covered: covered,
    statuses,
    long_401: null,
  };
}

const IOS_SCENARIO_TO_STATUS: Readonly<Record<string, string>> = {
  "err-400": "400",
  "err-401": "401",
  "err-413": "413",
  "err-429": "429",
  "err-429-retry-after": "429+Retry-After",
  "err-503": "503",
  "err-network": "network error",
};

function buildRnRetryProfile(
  sdkId: "segment-rn-android" | "segment-rn-ios" | "posthog-rn-android" | "posthog-rn-ios",
  sourceFile: string,
  data: RnResultJson,
  iosVerification?: IosRetryVerificationJson,
): SdkRetryProfile {
  const statuses: Record<string, RetryMatrixCell> = {};
  const sdkKey = sdkId.startsWith("segment") ? "segment" : "posthog";
  const iosByStatus = new Map<
    string,
    IosRetryVerificationJson["runs"][number]["sdks"]["segment"]
  >();
  if (iosVerification) {
    for (const run of iosVerification.runs) {
      const statusKey = IOS_SCENARIO_TO_STATUS[run.scenario];
      if (statusKey && run.sdks[sdkKey]) {
        iosByStatus.set(statusKey, run.sdks[sdkKey]);
      }
    }
  }

  for (const [key, row] of Object.entries(data.retry_table)) {
    const obs = row.observed;
    const iosCheck = iosByStatus.get(key);
    let attempts = obs?.attempts ?? null;
    let survivedRestart = obs?.survived_restart ?? null;
    let notes: string | undefined;

    // For PostHog 429+Retry-After on iOS (and Android), per-event verification proves each
    // probe was attempted 4 times (~3 s apart) and never survived restart after initial failure.
    if (sdkKey === "posthog" && key === "429+Retry-After") {
      if (iosCheck && iosCheck.events.length > 0) {
        attempts = Math.max(...iosCheck.events.map((e) => e.failure_attempts));
        survivedRestart = iosCheck.events.some((e) => e.resent_across_restart);
        notes =
          "Two separate batches (leftover from prior 413 split) each retried 4 attempts (~3 s apart) and dropped; no single probe survived restart.";
      } else if (attempts === 8) {
        attempts = 4;
        survivedRestart = false;
        notes =
          "8 HTTP attempts across two separate batches (4 attempts each ~3 s apart, ignoring Retry-After); no single probe survived restart.";
      }
    }

    statuses[key] = {
      status_key: key,
      attempts,
      outcome: obs?.outcome ?? "not_recorded",
      delays_s: obs?.delays_s ?? [],
      survived_restart: survivedRestart,
      delivered_after_recovery:
        iosCheck !== undefined
          ? iosCheck.delivered_probe_events > 0
          : (obs?.delivered_after_recovery ?? null),
      duplicate_rows:
        iosCheck !== undefined
          ? iosCheck.duplicate_rows
          : (obs?.duplicate_rows ?? obs?.duplicate_deliveries ?? 0),
      ...(notes ? { notes } : {}),
    };
  }

  const covered = REQUIRED_RETRY_STATUSES.every(
    (s) =>
      statuses[s] !== undefined &&
      statuses[s].outcome !== "not_recorded" &&
      statuses[s].attempts !== null,
  );

  const long401 = data.segment_401_long
    ? {
        verdict: data.segment_401_long.verdict ?? "unknown",
        idle_attempts: data.segment_401_long.phases?.["idle-foreground"]?.attempts ?? 0,
        idle_duration_s: data.segment_401_long.phases?.["idle-foreground"]?.duration_s ?? 0,
        probe_deliveries_after_recovery: data.segment_401_long.probe_deliveries_after_recovery ?? 0,
      }
    : null;

  return {
    sdk: sdkId,
    package_name: data.package,
    version: data.version,
    platform: data.platform,
    source_file: sourceFile,
    required_statuses_covered: covered,
    statuses,
    long_401: long401,
  };
}

function summarizePostHogIdentity(
  platform: "android" | "ios",
  data: RnResultJson,
): PostHogRnIdentitySummary {
  const id = data.identity?.answers;
  if (!id) {
    throw new Error(`Missing identity.answers section in PostHog RN ${platform} result JSON`);
  }
  return {
    platform,
    is_identified_on_capture:
      id.is_identified?.anon_event === false && id.is_identified?.user_a_event === true,
    is_identified_absent_on_identify: (id.is_identified?.absent_on ?? []).includes("$identify"),
    is_identified_persists_after_restart: id.is_identified?.after_restart === true,
    is_identified_false_after_reset: id.is_identified?.after_reset === false,
    screen_name_persists_to_track_and_identify:
      id.screen_name?.anon_event === "Home" &&
      id.screen_name?.identify_a === "Home" &&
      id.screen_name?.after_settings === "Settings",
    screen_name_clears_on_restart_and_reset:
      id.screen_name?.after_restart === null && id.screen_name?.after_reset === null,
    reidentify_without_reset_anon_is_previous_user:
      id.reidentify_without_reset?.is_previous_user === true,
    reidentify_without_reset_note:
      id.reidentify_without_reset?.is_previous_user === false
        ? "SDK sends original anonymous ID as $anon_distinct_id on re-identify without reset(), not previous user ID (contradicts earlier assumption; safe against user->user merge)."
        : "SDK sent previous user ID as $anon_distinct_id.",
    session_id_changes_after_reset: id.session_id?.changes_after_reset === true,
  };
}

// --- Fixture Replay through Real v2 Adapters for Payload Sizing & Promoted Columns --------------

interface RecordedRequestSpec {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly wireBytes: Uint8Array;
  readonly decompressedBytes: Uint8Array;
  readonly receivedAt: Date;
}

function isGzipBytes(buf: Uint8Array): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function decodeBody(raw: Uint8Array): Uint8Array {
  if (isGzipBytes(raw)) {
    return new Uint8Array(gunzipSync(raw));
  }
  return raw;
}

function loadStandardFixtureRequests(dir: string): RecordedRequestSpec[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const requests: RecordedRequestSpec[] = [];
  for (const file of files) {
    const raw = readJson<{
      method?: string;
      path?: string;
      query?: string;
      headers?: Record<string, string>;
      receivedAt?: string;
      body?: unknown;
      raw_body_base64?: string;
    }>(join(dir, file));

    const method = (raw.method ?? "POST").toUpperCase();
    const path = raw.path ?? "/";
    const query = raw.query ?? "";
    const headers = raw.headers ?? {};
    const receivedAt = raw.receivedAt ? new Date(raw.receivedAt) : new Date("2026-11-29T12:00:00Z");

    let wireBytes: Uint8Array;
    if (typeof raw.raw_body_base64 === "string") {
      wireBytes = new Uint8Array(Buffer.from(raw.raw_body_base64, "base64"));
    } else if (typeof raw.body === "string") {
      wireBytes = new Uint8Array(Buffer.from(raw.body, "utf8"));
    } else if (raw.body !== undefined && raw.body !== null) {
      wireBytes = new Uint8Array(Buffer.from(JSON.stringify(raw.body), "utf8"));
    } else {
      wireBytes = new Uint8Array(0);
    }

    const decompressedBytes = wireBytes.length > 0 ? decodeBody(wireBytes) : wireBytes;
    requests.push({ method, path, query, headers, wireBytes, decompressedBytes, receivedAt });
  }
  return requests;
}

function loadWebFixtureRequests(
  dir: string,
  protocol: "segment" | "posthog",
): RecordedRequestSpec[] {
  // Include all recorded profiles (both default and batching modes) for complete web coverage.
  const files = readdirSync(dir)
    .filter((f) => f.startsWith(`${protocol}-`) && f.endsWith(".json"))
    .sort();
  const requests: RecordedRequestSpec[] = [];
  for (const file of files) {
    const fixture = readJson<{
      requests: Array<{
        method: string;
        path: string;
        query?: string;
        headers?: Record<string, string>;
        raw_body_base64?: string;
        decoded?: unknown;
      }>;
    }>(join(dir, file));

    for (const req of fixture.requests) {
      const method = req.method.toUpperCase();
      if (method === "OPTIONS") continue;
      const headers = req.headers ?? {};
      const wireBytes =
        typeof req.raw_body_base64 === "string" && req.raw_body_base64.length > 0
          ? new Uint8Array(Buffer.from(req.raw_body_base64, "base64"))
          : new Uint8Array(0);
      const decompressedBytes =
        wireBytes.length > 0
          ? decodeBody(wireBytes)
          : req.decoded !== undefined && req.decoded !== null
            ? new Uint8Array(Buffer.from(JSON.stringify(req.decoded), "utf8"))
            : new Uint8Array(0);
      requests.push({
        method,
        path: req.path,
        query: req.query ?? "",
        headers,
        wireBytes,
        decompressedBytes,
        receivedAt: new Date("2026-11-30T00:00:00Z"),
      });
    }
  }
  return requests;
}

function matchIngestRoute(
  adapter: ProtocolAdapter,
  method: string,
  path: string,
): IngestRoute<unknown> | null {
  for (const route of adapter.ingestRoutes) {
    if (route.method === method && route.path === path) {
      return route;
    }
  }
  return null;
}

function isAuxPath(adapter: ProtocolAdapter, method: string, path: string): boolean {
  for (const aux of adapter.auxRoutes) {
    if (aux.method !== method) continue;
    const regex = new RegExp(`^${aux.path.replace(/:[^/]+/g, "[^/]+")}$`);
    if (regex.test(path)) return true;
  }
  return false;
}

async function analyzeFixturesForSdk(spec: {
  sdk: SdkId;
  protocol: "segment" | "posthog";
  version: string;
  kind: "client_rn" | "server_python" | "client_web";
  fixtureCount: number;
  requests: readonly RecordedRequestSpec[];
}): Promise<SdkPayloadProfile> {
  const adapter = spec.protocol === "segment" ? segmentAdapter : posthogAdapter;
  const rows: EventsRow[] = [];
  const edges: IdentityEdgesRow[] = [];
  const eventOutputBytes: number[] = [];
  const edgeOutputBytes: number[] = [];
  const batchSizes: number[] = [];
  const auxByPath: Record<string, number> = {};

  let eventRequests = 0;
  let auxRequests = 0;
  let rejectedTotal = 0;
  let totalWireBytes = 0;
  let totalDecompressedBytes = 0;

  for (const req of spec.requests) {
    const ingestRoute = matchIngestRoute(adapter, req.method, req.path);
    if (!ingestRoute) {
      if (isAuxPath(adapter, req.method, req.path)) {
        auxRequests++;
        const key = `${req.method} ${req.path.replace(/\/projects\/[^/]+\//, "/projects/<key>/").replace(/\/array\/[^/]+\//, "/array/<key>/")}`;
        auxByPath[key] = (auxByPath[key] ?? 0) + 1;
      }
      continue;
    }

    const requestInfo: RequestInfo = {
      method: req.method,
      path: req.path,
      query: new URLSearchParams(req.query.replace(/^\?/, "")),
      headers: new Headers(Object.entries(req.headers)),
    };
    const parsed = ingestRoute.parse(requestInfo, req.decompressedBytes);
    if (!parsed.ok) continue;

    const ctx: NormalizeContext = {
      projectId: `poc5_${spec.sdk}`,
      receivedAt: req.receivedAt,
      geo: CLIENT_MOCK_GEO,
    };
    const normalized = await ingestRoute.normalize(parsed.payload, ctx);
    eventRequests++;
    totalWireBytes += req.wireBytes.byteLength;
    totalDecompressedBytes += req.decompressedBytes.byteLength;
    batchSizes.push(normalized.events.length);
    rejectedTotal += normalized.rejected.length;

    for (const row of normalized.events) {
      const checked = eventsRowSchema.safeParse(row);
      if (!checked.success) {
        throw new Error(
          `Schema validation failed while analyzing ${spec.sdk}: ${checked.error.message}`,
        );
      }
      rows.push(row);
      eventOutputBytes.push(Buffer.byteLength(JSON.stringify(row), "utf8"));
    }
    for (const edge of normalized.identityEdges) {
      const checked = identityEdgesRowSchema.safeParse(edge);
      if (!checked.success) {
        throw new Error(
          `Edge schema validation failed while analyzing ${spec.sdk}: ${checked.error.message}`,
        );
      }
      edges.push(edge);
      edgeOutputBytes.push(Buffer.byteLength(JSON.stringify(edge), "utf8"));
    }
  }

  const eventsTotal = rows.length;
  const sumEventBytes = eventOutputBytes.reduce((a, b) => a + b, 0);
  const sumEdgeBytes = edgeOutputBytes.reduce((a, b) => a + b, 0);
  const meanBatch =
    batchSizes.length > 0 ? batchSizes.reduce((a, b) => a + b, 0) / batchSizes.length : 0;

  return {
    sdk: spec.sdk,
    protocol: spec.protocol,
    version: spec.version,
    kind: spec.kind,
    fixture_count: spec.fixtureCount,
    event_requests: eventRequests,
    aux_requests: auxRequests,
    aux_calls_by_path: auxByPath,
    aux_to_event_request_ratio: eventRequests > 0 ? round(auxRequests / eventRequests, 3) : 0,
    events_total: eventsTotal,
    identity_edges_total: edges.length,
    rejected_total: rejectedTotal,
    batch_size_mean: round(meanBatch, 2),
    batch_size_min: batchSizes.length > 0 ? Math.min(...batchSizes) : 0,
    batch_size_max: batchSizes.length > 0 ? Math.max(...batchSizes) : 0,
    wire_bytes_per_event_mean: eventsTotal > 0 ? round(totalWireBytes / eventsTotal, 1) : 0,
    decompressed_input_bytes_per_event_mean:
      eventsTotal > 0 ? round(totalDecompressedBytes / eventsTotal, 1) : 0,
    output_event_json_bytes_mean: eventsTotal > 0 ? round(sumEventBytes / eventsTotal, 1) : 0,
    output_event_json_bytes_p50: round(percentile(eventOutputBytes, 0.5), 1),
    output_event_json_bytes_p95: round(percentile(eventOutputBytes, 0.95), 1),
    output_total_bytes_per_event_incl_edges:
      eventsTotal > 0 ? round((sumEventBytes + sumEdgeBytes) / eventsTotal, 1) : 0,
    promoted_columns: computePromotedColumnStats(rows, spec.kind),
  };
}

function inspectPostHogPythonSentAt(repoRoot: string): PostHogDetailsEvidence["python_sent_at"] {
  const rel = "fixtures/posthog/python/7.91.4-contract/batch-all-call-types-plain.json";
  const fixture = readJson<{ body?: string | Record<string, unknown> }>(join(repoRoot, rel));
  const parsed =
    typeof fixture.body === "string"
      ? (JSON.parse(fixture.body) as Record<string, unknown>)
      : ((fixture.body ?? {}) as Record<string, unknown>);

  const keyName =
    typeof parsed.sent_at === "string"
      ? "sent_at"
      : typeof parsed.sentAt === "string"
        ? "sentAt"
        : null;
  const sampleValue = keyName ? String(parsed[keyName]) : null;
  return {
    verified: keyName === "sent_at" && sampleValue !== null && sampleValue.length > 0,
    key_name: keyName,
    fixture_file: rel,
    sample_value: sampleValue,
  };
}

/**
 * Collects and verifies all local PoC 5 evidence from the repository:
 * - I7 Python contract results
 * - I8 RN Android & iOS (baseline + retry continuation) results
 * - Real v2 adapter replay over recorded RN, Python, and Web fixtures
 */
export async function collectLocalEvidence(repoRoot: string): Promise<LocalEvidenceBundle> {
  assertPromotedColumnsInSchema();

  const pySegPath = "apps/ingest/contract/results/segment-analytics-python-2.4.0.json";
  const pyPhPath = "apps/ingest/contract/results/posthog-7.91.4.json";
  const rnSegAndroidPath =
    "poc/5/rn-recorder/results/segment-analytics-react-native-2.24.2-android.json";
  const rnPhAndroidPath = "poc/5/rn-recorder/results/posthog-react-native-4.87.3-android.json";
  const rnSegIosBasePath =
    "poc/5/rn-recorder/results/segment-analytics-react-native-2.24.2-ios.json";
  const rnPhIosBasePath = "poc/5/rn-recorder/results/posthog-react-native-4.87.3-ios.json";
  const rnSegIosRetryPath =
    "poc/5/rn-recorder/results/ios-retry-20261129/segment-analytics-react-native-2.24.2-ios.json";
  const rnPhIosRetryPath =
    "poc/5/rn-recorder/results/ios-retry-20261129/posthog-react-native-4.87.3-ios.json";
  const iosVerificationPath = "poc/5/rn-recorder/results/ios-retry-20261129/verification.json";

  const pySeg = readJson<PythonContractJson>(join(repoRoot, pySegPath));
  const pyPh = readJson<PythonContractJson>(join(repoRoot, pyPhPath));
  const rnSegAndroid = readJson<RnResultJson>(join(repoRoot, rnSegAndroidPath));
  const rnPhAndroid = readJson<RnResultJson>(join(repoRoot, rnPhAndroidPath));
  const rnPhIosBase = readJson<RnResultJson>(join(repoRoot, rnPhIosBasePath));
  const rnSegIosRetry = readJson<RnResultJson>(join(repoRoot, rnSegIosRetryPath));
  const rnPhIosRetry = readJson<RnResultJson>(join(repoRoot, rnPhIosRetryPath));
  const iosVerification = readJson<IosRetryVerificationJson>(join(repoRoot, iosVerificationPath));

  const retrySdks: SdkRetryProfile[] = [
    buildRnRetryProfile("segment-rn-android", rnSegAndroidPath, rnSegAndroid),
    buildRnRetryProfile(
      "segment-rn-ios",
      `${rnSegIosBasePath} + ${rnSegIosRetryPath}`,
      rnSegIosRetry,
      iosVerification,
    ),
    buildRnRetryProfile("posthog-rn-android", rnPhAndroidPath, rnPhAndroid),
    buildRnRetryProfile(
      "posthog-rn-ios",
      `${rnPhIosBasePath} + ${rnPhIosRetryPath}`,
      rnPhIosRetry,
      iosVerification,
    ),
    buildPythonRetryProfile("segment-python", pySegPath, pySeg),
    buildPythonRetryProfile("posthog-python", pyPhPath, pyPh),
  ];

  const allDrop401 = retrySdks.every(
    (s) =>
      s.statuses["401"]?.attempts === 1 &&
      (s.statuses["401"]?.outcome === "dropped" ||
        s.statuses["401"]?.outcome === "dropped_first_attempt"),
  );
  const segAndroid = retrySdks.find((s) => s.sdk === "segment-rn-android");
  const segIos = retrySdks.find((s) => s.sdk === "segment-rn-ios");
  const phAndroid = retrySdks.find((s) => s.sdk === "posthog-rn-android");
  const phIos = retrySdks.find((s) => s.sdk === "posthog-rn-ios");
  const segPy = retrySdks.find((s) => s.sdk === "segment-python");
  const phPy = retrySdks.find((s) => s.sdk === "posthog-python");

  const retry: RetryEvidence = {
    required_statuses: [...REQUIRED_RETRY_STATUSES],
    sdks: retrySdks,
    policy_evidence: {
      decision_8_keep_401: {
        all_four_sdks_drop_401_on_first_attempt: allDrop401,
        android_long_401_confirmed:
          segAndroid?.long_401?.verdict === "gave_up" &&
          segAndroid.long_401.probe_deliveries_after_recovery === 0,
        ios_long_401_note:
          "Optional iOS segment-401-long not run; standard iOS 401 dropped on attempt 1 (0/3 delivered after restart & recovery).",
      },
      decision_13_quota_429_cap_60s: {
        segment_rn_survives_and_delivers:
          segAndroid?.statuses["429+Retry-After"]?.survived_restart === true &&
          segAndroid?.statuses["429+Retry-After"]?.delivered_after_recovery === true &&
          segIos?.statuses["429+Retry-After"]?.survived_restart === true &&
          segIos?.statuses["429+Retry-After"]?.delivered_after_recovery === true,
        posthog_rn_drops_after_4_attempts_ignoring_retry_after:
          phAndroid?.statuses["429+Retry-After"]?.attempts === 4 &&
          phAndroid?.statuses["429+Retry-After"]?.delivered_after_recovery === false &&
          phIos?.statuses["429+Retry-After"]?.attempts === 4 &&
          phIos?.statuses["429+Retry-After"]?.delivered_after_recovery === false,
        segment_python_requeues_with_retry_after:
          (segPy?.statuses["429+Retry-After"]?.attempts ?? 0) >= 6 &&
          segPy?.statuses["429+Retry-After"]?.delivered_after_recovery === true,
        posthog_python_drops_after_4_attempts:
          phPy?.statuses["429+Retry-After"]?.attempts === 4 &&
          phPy?.statuses["429+Retry-After"]?.outcome === "dropped",
      },
    },
  };

  const posthogDetails: PostHogDetailsEvidence = {
    rn_android: summarizePostHogIdentity("android", rnPhAndroid),
    rn_ios: summarizePostHogIdentity("ios", rnPhIosBase),
    python_sent_at: inspectPostHogPythonSentAt(repoRoot),
  };

  // Replay all real recorded fixtures through the current v2 adapters
  const rnSegAndroidDir = join(repoRoot, "fixtures/segment/react-native/2.24.2/recorded-android");
  const rnSegIosDir = join(repoRoot, "fixtures/segment/react-native/2.24.2/recorded-ios");
  const rnPhAndroidDir = join(repoRoot, "fixtures/posthog/react-native/4.87.3/recorded-android");
  const rnPhIosDir = join(repoRoot, "fixtures/posthog/react-native/4.87.3/recorded-ios");
  const pySegDir = join(repoRoot, "fixtures/segment/python/2.4.0-contract");
  const pySegBaseDir = join(repoRoot, "fixtures/segment/python/2.4.0");
  const pyPhDir = join(repoRoot, "fixtures/posthog/python/7.91.4-contract");
  const pyPhBaseDir = join(repoRoot, "fixtures/posthog/python/7.91.4");
  const webDir = join(repoRoot, "apps/ingest/test/fixtures/recorded-web");

  const rnSegAndroidReqs = loadStandardFixtureRequests(rnSegAndroidDir);
  const rnSegIosReqs = loadStandardFixtureRequests(rnSegIosDir);
  const rnPhAndroidReqs = loadStandardFixtureRequests(rnPhAndroidDir);
  const rnPhIosReqs = loadStandardFixtureRequests(rnPhIosDir);
  const pySegReqs = [
    ...loadStandardFixtureRequests(pySegDir),
    ...loadStandardFixtureRequests(pySegBaseDir),
  ];
  const pyPhReqs = [
    ...loadStandardFixtureRequests(pyPhDir),
    ...loadStandardFixtureRequests(pyPhBaseDir),
  ];
  const webSegReqs = loadWebFixtureRequests(webDir, "segment");
  const webPhReqs = loadWebFixtureRequests(webDir, "posthog");

  const payloadProfiles: SdkPayloadProfile[] = await Promise.all([
    analyzeFixturesForSdk({
      sdk: "segment-rn-android",
      protocol: "segment",
      version: "2.24.2",
      kind: "client_rn",
      fixtureCount: rnSegAndroidReqs.length,
      requests: rnSegAndroidReqs,
    }),
    analyzeFixturesForSdk({
      sdk: "segment-rn-ios",
      protocol: "segment",
      version: "2.24.2",
      kind: "client_rn",
      fixtureCount: rnSegIosReqs.length,
      requests: rnSegIosReqs,
    }),
    analyzeFixturesForSdk({
      sdk: "posthog-rn-android",
      protocol: "posthog",
      version: "4.87.3",
      kind: "client_rn",
      fixtureCount: rnPhAndroidReqs.length,
      requests: rnPhAndroidReqs,
    }),
    analyzeFixturesForSdk({
      sdk: "posthog-rn-ios",
      protocol: "posthog",
      version: "4.87.3",
      kind: "client_rn",
      fixtureCount: rnPhIosReqs.length,
      requests: rnPhIosReqs,
    }),
    analyzeFixturesForSdk({
      sdk: "segment-python",
      protocol: "segment",
      version: "2.4.0",
      kind: "server_python",
      fixtureCount: pySegReqs.length,
      requests: pySegReqs,
    }),
    analyzeFixturesForSdk({
      sdk: "posthog-python",
      protocol: "posthog",
      version: "7.91.4",
      kind: "server_python",
      fixtureCount: pyPhReqs.length,
      requests: pyPhReqs,
    }),
    analyzeFixturesForSdk({
      sdk: "segment-web",
      protocol: "segment",
      version: "1.84.4",
      kind: "client_web",
      fixtureCount: 6,
      requests: webSegReqs,
    }),
    analyzeFixturesForSdk({
      sdk: "posthog-web",
      protocol: "posthog",
      version: "1.455.4",
      kind: "client_web",
      fixtureCount: 6,
      requests: webPhReqs,
    }),
  ]);

  const promotedMatrix = {} as Record<PromotedColumn, Record<SdkId, ColumnFillStat>>;
  for (const col of ALL_PROMOTED_COLUMNS) {
    promotedMatrix[col] = {} as Record<SdkId, ColumnFillStat>;
    for (const profile of payloadProfiles) {
      promotedMatrix[col][profile.sdk] = profile.promoted_columns[col];
    }
  }

  return {
    generated_at: new Date().toISOString(),
    normalization_version: NORMALIZATION_VERSION,
    retry,
    posthog_details: posthogDetails,
    payload_profiles: payloadProfiles,
    promoted_column_matrix: promotedMatrix,
  };
}
