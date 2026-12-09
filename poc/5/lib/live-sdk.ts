import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import type { EventsRow } from "../../../packages/schema/src/index.ts";
import { runGuardedBasinSql, sqlQuote, sqlTimestamp } from "./cf-analytics.ts";
import { computePromotedColumnStats } from "./evidence.ts";
import type { ColumnFillStat, LiveSdkVerification, PromotedColumn } from "./types.ts";

export interface PythonSendOutput {
  readonly ok: boolean;
  readonly segment: { readonly sent_events: number; readonly errors: readonly string[] };
  readonly posthog: { readonly sent_events: number; readonly errors: readonly string[] };
}

export type PythonSender = (options: {
  ingestUrl: string;
  writeKey: string;
  runTag: string;
  scriptPath: string;
}) => Promise<PythonSendOutput>;

export const defaultPythonSender: PythonSender = ({ ingestUrl, writeKey, runTag, scriptPath }) =>
  new Promise((resolve, reject) => {
    const child = spawn("uv", ["run", "--script", scriptPath], {
      env: {
        ...process.env,
        POC5_INGEST_URL: ingestUrl,
        POC5_WRITE_KEY: writeKey,
        POC5_RUN_TAG: runTag,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", (e) => reject(e));
    child.on("close", (code) => {
      const stdout = Buffer.concat(out).toString("utf8").trim();
      const stderr = Buffer.concat(err).toString("utf8").trim();
      if (code !== 0) {
        reject(new Error(`live_python_send.py exited with code ${code}: ${stderr || stdout}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as PythonSendOutput);
      } catch (e) {
        reject(new Error(`Invalid JSON from live_python_send.py: ${String(e)} (${stdout})`));
      }
    });
  });

function isGzipBytes(buf: Uint8Array): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function isFixtureRequestFile(name: string): boolean {
  return name.endsWith(".json") && !name.endsWith(".rows.json") && !name.endsWith(".meta.json");
}

interface LiveFixtureFile {
  readonly format?: number;
  readonly method?: string;
  readonly path?: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly request?: {
    readonly method?: string;
    readonly path?: string;
    readonly headers?: Record<string, string>;
    readonly body_base64?: string;
    readonly body_text?: string | null;
  };
}

function readLiveFixture(file: string): {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
} {
  const raw = JSON.parse(readFileSync(file, "utf8")) as LiveFixtureFile;
  const request = raw.format === 2 ? raw.request : undefined;
  const method = (request?.method ?? raw.method ?? "POST").toUpperCase();
  const path = request?.path ?? raw.path ?? "";
  const headers = request?.headers ?? raw.headers ?? {};
  let text: string | null = null;
  if (typeof request?.body_text === "string" && request.body_text.length > 0) {
    text = request.body_text;
  } else if (typeof request?.body_base64 === "string" && request.body_base64.length > 0) {
    const bytes = new Uint8Array(Buffer.from(request.body_base64, "base64"));
    const plain = isGzipBytes(bytes) ? gunzipSync(bytes) : bytes;
    text = Buffer.from(plain).toString("utf8");
  } else if (typeof raw.body === "string") {
    text = raw.body;
  }
  const parsed = text
    ? (JSON.parse(text) as Record<string, unknown>)
    : raw.body && typeof raw.body === "object" && !Array.isArray(raw.body)
      ? (raw.body as Record<string, unknown>)
      : null;
  return { method, path, headers, body: parsed };
}

function rewriteSegmentEvent(
  event: Record<string, unknown>,
  writeKey: string,
  runTag: string,
  sdkLabel: string,
  nowIso: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...event,
    messageId: `${runTag}-${sdkLabel}-${randomUUID().slice(0, 8)}`,
    timestamp: nowIso,
    originalTimestamp: nowIso,
    sentAt: nowIso,
  };
  if (typeof next.writeKey === "string") next.writeKey = writeKey;
  const props =
    next.properties && typeof next.properties === "object" && !Array.isArray(next.properties)
      ? { ...(next.properties as Record<string, unknown>) }
      : {};
  props.poc5_run_tag = runTag;
  props.poc5_sdk = sdkLabel;
  next.properties = props;
  return next;
}

function rewritePostHogEvent(
  event: Record<string, unknown>,
  writeKey: string,
  runTag: string,
  sdkLabel: string,
  nowIso: string,
): Record<string, unknown> {
  const props =
    event.properties && typeof event.properties === "object" && !Array.isArray(event.properties)
      ? { ...(event.properties as Record<string, unknown>) }
      : {};
  if (typeof props.token === "string") props.token = writeKey;
  props.poc5_run_tag = runTag;
  props.poc5_sdk = sdkLabel;
  return {
    ...event,
    uuid: randomUUID(),
    timestamp: nowIso,
    properties: props,
  };
}

interface ReplayPreparedRequest {
  readonly sdkLabel: string;
  readonly protocol: "segment" | "posthog";
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly eventCount: number;
}

function prepareRnReplayRequests(
  repoRoot: string,
  writeKey: string,
  runTag: string,
  nowIso: string,
): ReplayPreparedRequest[] {
  const prepared: ReplayPreparedRequest[] = [];
  const specs: Array<{ sdkLabel: string; protocol: "segment" | "posthog"; dir: string }> = [
    {
      sdkLabel: "segment-rn-android",
      protocol: "segment",
      dir: "fixtures/segment/rn-android/2.24.2/recorded-android",
    },
    {
      sdkLabel: "segment-rn-ios",
      protocol: "segment",
      dir: "fixtures/segment/rn-ios/2.24.2/recorded-ios",
    },
    {
      sdkLabel: "posthog-rn-android",
      protocol: "posthog",
      dir: "fixtures/posthog/rn-android/4.87.3/recorded-android",
    },
    {
      sdkLabel: "posthog-rn-ios",
      protocol: "posthog",
      dir: "fixtures/posthog/rn-ios/4.87.3/recorded-ios",
    },
  ];

  for (const spec of specs) {
    const absDir = join(repoRoot, spec.dir);
    const files = readdirSync(absDir).filter(isFixtureRequestFile).sort();
    for (const file of files) {
      const raw = readLiveFixture(join(absDir, file));
      if (raw.method !== "POST" || !raw.body) continue;
      const path = raw.path || (spec.protocol === "segment" ? "/v1/b" : "/batch/");
      const batch = Array.isArray(raw.body.batch)
        ? (raw.body.batch as Record<string, unknown>[])
        : [];
      if (batch.length === 0) continue;

      if (spec.protocol === "segment") {
        const rewritten = {
          ...raw.body,
          writeKey,
          sentAt: nowIso,
          batch: batch.map((e) => rewriteSegmentEvent(e, writeKey, runTag, spec.sdkLabel, nowIso)),
        };
        const headers: Record<string, string> = {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from(`${writeKey}:`).toString("base64")}`,
        };
        if (raw.headers["user-agent"]) headers["user-agent"] = raw.headers["user-agent"];
        prepared.push({
          sdkLabel: spec.sdkLabel,
          protocol: "segment",
          path,
          headers,
          body: JSON.stringify(rewritten),
          eventCount: batch.length,
        });
      } else {
        const rewritten = {
          ...raw.body,
          api_key: writeKey,
          sent_at: nowIso,
          batch: batch.map((e) => rewritePostHogEvent(e, writeKey, runTag, spec.sdkLabel, nowIso)),
        };
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (raw.headers["user-agent"]) headers["user-agent"] = raw.headers["user-agent"];
        prepared.push({
          sdkLabel: spec.sdkLabel,
          protocol: "posthog",
          path,
          headers,
          body: JSON.stringify(rewritten),
          eventCount: batch.length,
        });
      }
    }
  }
  return prepared;
}

function prepareWebReplayRequests(
  repoRoot: string,
  writeKey: string,
  runTag: string,
  nowIso: string,
): ReplayPreparedRequest[] {
  const prepared: ReplayPreparedRequest[] = [];
  const dirs = [
    {
      dir: "fixtures/segment/web/1.84.4/recorded",
      sdkLabel: "segment-web",
      protocol: "segment" as const,
    },
    {
      dir: "fixtures/posthog/web/1.455.4/recorded",
      sdkLabel: "posthog-web",
      protocol: "posthog" as const,
    },
  ];

  for (const spec of dirs) {
    const absDir = join(repoRoot, spec.dir);
    const files = readdirSync(absDir).filter(isFixtureRequestFile).sort();
    for (const file of files) {
      const req = readLiveFixture(join(absDir, file));
      if (req.method !== "POST" || !req.body) continue;
      if (req.path.startsWith("/flags")) continue;

      if (spec.protocol === "segment") {
        const batch = Array.isArray(req.body.batch)
          ? (req.body.batch as Record<string, unknown>[])
          : null;
        const rewritten = batch
          ? {
              ...req.body,
              writeKey,
              sentAt: nowIso,
              batch: batch.map((event) =>
                rewriteSegmentEvent(event, writeKey, runTag, spec.sdkLabel, nowIso),
              ),
            }
          : rewriteSegmentEvent(req.body, writeKey, runTag, spec.sdkLabel, nowIso);
        if (!batch) rewritten.writeKey = writeKey;
        const headers: Record<string, string> = {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from(`${writeKey}:`).toString("base64")}`,
        };
        if (req.headers["user-agent"]) headers["user-agent"] = req.headers["user-agent"];
        prepared.push({
          sdkLabel: spec.sdkLabel,
          protocol: "segment",
          path: req.path,
          headers,
          body: JSON.stringify(rewritten),
          eventCount: batch ? batch.length : 1,
        });
      } else {
        const batch = Array.isArray(req.body.batch)
          ? (req.body.batch as Record<string, unknown>[])
          : null;
        if (batch && batch.length === 0) continue;
        const events = batch ?? [req.body];
        const rewritten = batch
          ? {
              ...req.body,
              api_key: writeKey,
              sent_at: nowIso,
              batch: events.map((event) =>
                rewritePostHogEvent(event, writeKey, runTag, spec.sdkLabel, nowIso),
              ),
            }
          : rewritePostHogEvent(req.body, writeKey, runTag, spec.sdkLabel, nowIso);
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (req.headers["user-agent"]) headers["user-agent"] = req.headers["user-agent"];
        prepared.push({
          sdkLabel: spec.sdkLabel,
          protocol: "posthog",
          path: req.path || "/batch/",
          headers,
          body: JSON.stringify(rewritten),
          eventCount: events.length,
        });
      }
    }
  }
  return prepared;
}

function classifySdkKind(sdkName: string): "client_rn" | "server_python" | "client_web" {
  if (sdkName.includes("python")) return "server_python";
  if (sdkName.includes("web") || sdkName === "analytics.js") return "client_web";
  return "client_rn";
}

function hasGeoInContext(contextJson: unknown): boolean {
  if (typeof contextJson !== "string" || contextJson.length === 0) return false;
  try {
    const parsed = JSON.parse(contextJson) as { hapsu?: { geo?: unknown } };
    return parsed?.hapsu?.geo !== undefined && parsed.hapsu.geo !== null;
  } catch {
    return false;
  }
}

function extractRunSdkLabel(row: Record<string, unknown>): string {
  if (typeof row.properties === "string") {
    try {
      const p = JSON.parse(row.properties) as { poc5_sdk?: unknown };
      if (typeof p.poc5_sdk === "string" && p.poc5_sdk.length > 0) return p.poc5_sdk;
    } catch {
      // ignore
    }
  }
  const proto = String(row.source_protocol ?? "unknown");
  const platform = String(row.platform ?? "unknown");
  const sdk = String(row.sdk_name ?? "");
  if (platform === "server" || sdk.includes("python")) return `${proto}-python`;
  if (platform === "web") return `${proto}-web`;
  return `${proto}-rn-${platform}`;
}

export interface LiveSdkOptions {
  readonly repoRoot: string;
  readonly instance: string;
  readonly bucket: string;
  readonly namespace?: string;
  readonly projectId: string;
  readonly ingestUrl: string;
  readonly writeKey: string;
  readonly accountId: string;
  readonly sqlToken: string;
  readonly runTag?: string;
  readonly visibilityTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly pythonSender?: PythonSender;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/**
 * Sends live Python SDK events + replayed real RN and Web fixtures to the deployed
 * `hapsu-ingest` Worker, polls Basin SQL until visible, and verifies real Cloudflare
 * `request.cf` Geo, Python server no-Geo isolation, and live 10-column promoted fill rates.
 */
export async function runLiveSdkVerification(
  options: LiveSdkOptions,
): Promise<LiveSdkVerification> {
  const fetchFn = options.fetchImpl ?? fetch;
  const pythonSender = options.pythonSender ?? defaultPythonSender;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const now = options.now ?? (() => Date.now());
  const namespace = options.namespace ?? "hapsu";
  const runTag = options.runTag ?? `p6-${randomUUID().slice(0, 8)}`;
  const visibilityTimeoutMs = options.visibilityTimeoutMs ?? 300_000;
  const pollIntervalMs = options.pollIntervalMs ?? 15_000;

  const base = options.ingestUrl.replace(/\/+$/, "");
  // Exclude any verify probe sent earlier by `hapsu cf init` (which runs >25 s prior to live-sdk)
  // using received_at >= runStart, while keeping __ingest_ts bounded for manifest pruning.
  const runStartDate = new Date(now() - 2_000);
  const ingestBoundDate = new Date(now() - 60_000);
  const nowIso = new Date(now()).toISOString();

  const sentCounts: Record<string, number> = {};
  const replayReqs = [
    ...prepareRnReplayRequests(options.repoRoot, options.writeKey, runTag, nowIso),
    ...prepareWebReplayRequests(options.repoRoot, options.writeKey, runTag, nowIso),
  ];

  // 1. Send replayed RN & Web payloads to the live Cloudflare Worker.
  // Retry briefly on HTTP 401 only (handles straggler edge isolates immediately after
  // `wrangler secret put INGEST_WRITE_KEYS`); all other non-2xx errors fail immediately.
  let totalExpectedEvents = 0;
  for (const req of replayReqs) {
    let res: Response | null = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      res = await fetchFn(`${base}${req.path}`, {
        method: "POST",
        headers: req.headers,
        body: req.body,
      });
      if (res.status !== 401 || attempt === 5) break;
      await res.text();
      await sleep(3_000);
    }
    if (!res || res.status < 200 || res.status >= 300) {
      const bodyText = res ? await res.text() : "no response";
      throw new Error(
        `Live replay failed for ${req.sdkLabel} ${req.path}: HTTP ${res?.status ?? 0} (${bodyText.slice(0, 200)})`,
      );
    }
    await res.text();
    sentCounts[req.sdkLabel] = (sentCounts[req.sdkLabel] ?? 0) + req.eventCount;
    totalExpectedEvents += req.eventCount;
  }

  // 2. Send real Python SDK events via live_python_send.py
  const pyOut = await pythonSender({
    ingestUrl: base,
    writeKey: options.writeKey,
    runTag,
    scriptPath: join(options.repoRoot, "poc/5/sdk/live_python_send.py"),
  });
  if (!pyOut.ok) {
    throw new Error(
      `Live Python SDK send reported errors: ${JSON.stringify({ segment: pyOut.segment.errors, posthog: pyOut.posthog.errors })}`,
    );
  }
  sentCounts["segment-python"] = pyOut.segment.sent_events;
  sentCounts["posthog-python"] = pyOut.posthog.sent_events;
  totalExpectedEvents += pyOut.segment.sent_events + pyOut.posthog.sent_events;

  // 3. Poll Basin SQL until all rows for this project appear (or visibility timeout).
  // Note: identify/group/alias rows have empty `properties`, so we scope by project_id +
  // __ingest_ts (manifest pruning) + received_at >= runStartDate (excludes earlier cf init verify).
  const pollStart = now();
  const countSql = `SELECT COUNT(DISTINCT event_id) AS n
FROM ${namespace}.events
WHERE __ingest_ts >= ${sqlTimestamp(ingestBoundDate)}
  AND received_at >= ${sqlTimestamp(runStartDate)}
  AND project_id = ${sqlQuote(options.projectId)}
LIMIT 10`;

  let observedDistinct = 0;
  while (now() - pollStart <= visibilityTimeoutMs) {
    try {
      const res = await runGuardedBasinSql({
        accountId: options.accountId,
        bucket: options.bucket,
        token: options.sqlToken,
        sql: countSql,
        fetchImpl: fetchFn,
      });
      observedDistinct = Number(res.rows[0]?.n ?? 0);
      if (observedDistinct >= totalExpectedEvents) break;
    } catch {
      // Table may still be initializing its first commit on a brand-new instance
    }
    await sleep(pollIntervalMs);
  }
  const visibilityWaitS = Math.round(((now() - pollStart) / 1000) * 100) / 100;

  // 4. Fetch all rows for this project to verify Geo and promoted columns
  const fetchSql = `SELECT
  event_id, event_kind, event_name, view_name, page_host, page_path, referrer_host,
  distinct_id, distinct_id_kind, user_id, anonymous_id, session_id,
  platform, os_name, os_version, app_version, country_code,
  source_protocol, sdk_name, sdk_version, properties, context
FROM ${namespace}.events
WHERE __ingest_ts >= ${sqlTimestamp(ingestBoundDate)}
  AND received_at >= ${sqlTimestamp(runStartDate)}
  AND project_id = ${sqlQuote(options.projectId)}
LIMIT 10000`;

  const rowsRes = await runGuardedBasinSql({
    accountId: options.accountId,
    bucket: options.bucket,
    token: options.sqlToken,
    sql: fetchSql,
    fetchImpl: fetchFn,
  });

  const edgesSql = `SELECT COUNT(*) AS n
FROM ${namespace}.identity_edges
WHERE project_id = ${sqlQuote(options.projectId)}
  AND received_at >= ${sqlTimestamp(runStartDate)}
LIMIT 10`;

  let observedEdges = 0;
  try {
    const edgesRes = await runGuardedBasinSql({
      accountId: options.accountId,
      bucket: options.bucket,
      token: options.sqlToken,
      sql: edgesSql,
      fetchImpl: fetchFn,
    });
    observedEdges = Number(edgesRes.rows[0]?.n ?? 0);
  } catch {
    observedEdges = 0;
  }

  // Deduplicate by event_id for clean fill-rate calculation
  const deduped = new Map<string, Record<string, unknown>>();
  for (const row of rowsRes.rows) {
    const id = String(row.event_id ?? "");
    if (id && !deduped.has(id)) deduped.set(id, row);
  }
  const uniqueRows = [...deduped.values()];

  const bySdk = new Map<string, EventsRow[]>();
  const clientCountries = new Set<string>();
  let clientTotal = 0;
  let clientGeoFilled = 0;
  let pyRows = 0;
  let pyGeoNonNull = 0;
  let pyContextGeo = 0;
  let pyDeviceNonNull = 0;
  let pyWrongPlatform = 0;

  for (const row of uniqueRows) {
    const label = extractRunSdkLabel(row);
    const list = bySdk.get(label) ?? [];
    list.push(row as unknown as EventsRow);
    bySdk.set(label, list);

    const kind = classifySdkKind(label);
    if (kind === "server_python") {
      pyRows++;
      if (row.country_code !== null && row.country_code !== undefined && row.country_code !== "") {
        pyGeoNonNull++;
      }
      if (hasGeoInContext(row.context)) {
        pyContextGeo++;
      }
      if (row.os_name || row.os_version || row.app_version) {
        pyDeviceNonNull++;
      }
      if (row.platform !== "server") {
        pyWrongPlatform++;
      }
    } else {
      clientTotal++;
      if (typeof row.country_code === "string" && /^[A-Z]{2}$/.test(row.country_code)) {
        clientGeoFilled++;
        clientCountries.add(row.country_code);
      }
    }
  }

  const livePromoted: Record<string, Record<PromotedColumn, ColumnFillStat>> = {};
  for (const [sdkLabel, sdkRows] of [...bySdk.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    livePromoted[sdkLabel] = computePromotedColumnStats(sdkRows, classifySdkKind(sdkLabel));
  }

  // Estimate live Parquet compression ratio if bytes_scanned > 0
  const approxUncompressedBytes = uniqueRows.reduce(
    (sum, r) => sum + Buffer.byteLength(JSON.stringify(r), "utf8"),
    0,
  );
  const scannedBytes = rowsRes.metrics.bytesScanned ?? 0;
  const parquetCompressionRatio =
    scannedBytes > 0 && approxUncompressedBytes > 0
      ? Math.round((approxUncompressedBytes / scannedBytes) * 100) / 100
      : null;

  return {
    instance: options.instance,
    project_id: options.projectId,
    run_tag: runTag,
    sent_counts: sentCounts,
    observed_rows: uniqueRows.length,
    observed_edges: observedEdges,
    visibility_wait_s: visibilityWaitS,
    client_geo_countries: [...clientCountries].sort(),
    client_geo_filled_rows: clientGeoFilled,
    client_geo_total_rows: clientTotal,
    python_server_rows: pyRows,
    python_server_geo_non_null_rows: pyGeoNonNull,
    python_server_context_geo_rows: pyContextGeo,
    python_server_device_non_null_rows: pyDeviceNonNull,
    python_server_wrong_platform_rows: pyWrongPlatform,
    live_promoted_columns: livePromoted,
    parquet_compression_ratio: parquetCompressionRatio,
  };
}
