#!/usr/bin/env node
/**
 * PoC 6 — PostHog History Import Rehearsal (Work Plan X5, Brief 6.9).
 *
 * Subcommands:
 *   sample   Inspect a real PostHog export (1 closed day via API or local --from-files) with
 *            zero Cloudflare resources; records export columns, timestamp bounds, delivery lag,
 *            and RN 3.x/4.x + Python 7.x normalization (closes X1 real-row verification).
 *   run      Full disposable rehearsal (requires --approve-cost): provisions hapsu-p6-<6chars>
 *            via `hapsu cf init --name <instance> --teardown-on-failure`, primes both tables
 *            (including `identity_edges`), trickles live events throughout the import, imports
 *            PostHog history + --verify, checks all 5 Brief 6.9 criteria independently so a
 *            single check error preserves earlier measurements, ALWAYS tears down in `finally`
 *            (and on SIGINT/SIGTERM), and ALWAYS writes redacted poc/6/report.{json,md}.
 *   selftest Offline test suite (zero network, zero Cloudflare/PostHog calls).
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BasinSqlClient } from "../../apps/mcp/src/sql/basin.ts";
import { CloudflareApi } from "../../packages/cli/src/cf/api.ts";
import { eligibleThrough } from "../../packages/cli/src/gdpr/schedule.ts";
import { R2Store, r2CredentialsFromToken } from "../../packages/cli/src/gdpr/store.ts";
import { PostHogClient } from "../../packages/cli/src/import/posthog-client.ts";
import { resolveInputFiles } from "../../packages/cli/src/import/stage.ts";
import { addUtcDays, splitIntoExportWindows } from "../../packages/cli/src/import/window.ts";
import { MEANINGLESS_IDS } from "../../packages/core/src/ids.ts";
import {
  buildTimeAndPruningQueries,
  computeRehearsalWindow,
  evaluateCompleteness,
  evaluateIdentity,
  evaluateJobs,
  evaluateRehearsal,
  evaluateRepeatabilityAndCoexistence,
  evaluateTimeAndPruning,
  findNewCompactionSnapshot,
  hogqlLit,
  parseCfInitOutput,
  splitDateSlices,
  sqlLit,
  VERDICT_FAIL,
} from "./checks.mjs";
import { redactText, writeReports } from "./report.mjs";
import { inspectExportFiles } from "./sample.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const HAPSU_BIN = join(ROOT, "packages/cli/dist/hapsu.js");

const PRIME_TIMEOUT_MS = 10 * 60_000;
const TTL_POLL_TIMEOUT_MS = 30 * 60_000;
const GDPR_POLL_TIMEOUT_MS = 60 * 60_000;

const HELP = `Usage:
  node --experimental-transform-types poc/6/poc6.mjs selftest
  node --experimental-transform-types poc/6/poc6.mjs sample [options]
  node --experimental-transform-types poc/6/poc6.mjs run --approve-cost --posthog-project <id> [options]

Subcommands:
  selftest                 Run offline self-tests (zero Cloudflare or PostHog calls).
  sample                   Inspect a real PostHog export (1 closed UTC day or --from-files)
                           to confirm export columns, delivery lag, and RN 3.x/4.x + Python 7.x
                           normalization without creating Cloudflare resources.
  run                      Run the full X5 rehearsal against a disposable hapsu-p6-<6chars>
                           instance (always torn down in finally), writing poc/6/report.{json,md}.
                           Requires --approve-cost (estimated < $0.50; see poc/6/README.md).

Options:
  --approve-cost           Required for 'run': confirms human approval of estimated rehearsal cost.
  --posthog-project <id>   PostHog project ID (API mode; reads POSTHOG_API_KEY from env).
  --posthog-host <url>     PostHog host (default https://us.posthog.com).
  --from-files <path>      Local .jsonl / .jsonl.gz file or directory (for 'sample' only).
  --project <id>           Hapsu project_id on the disposable instance (default p6-rehearsal).
  --days <n>               Number of closed UTC days to import (default 365; clamped to retention).
  --batch-days <n>         Target UTC days per remote batch, 1-30 (default 5).
  --sample-day <YYYY-MM-DD>
                           Specific closed UTC day for 'sample' (default latest closed day).
  --lookback-days <n>      Value for --export-lookback-days (default 1).
  --live-events <n>        Minimum live synthetic events trickled during import (default 12).
  --compaction-wait-minutes <n>
                           Minutes to wait for a post-baseline Iceberg replace compaction snapshot (default 120).
  --single-token           Pass --single-token to 'hapsu init'.
  --out-dir <dir>          Where to write report.json and report.md (default poc/6).
  -h, --help               Show this help.

Environment (never passed via flags):
  POSTHOG_API_KEY          PostHog Personal API Key (env only).
  CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID
  CLOUDFLARE_API_TOKEN / CF_API_TOKEN
  HAPSU_DATA_TOKEN         (optional if using --single-token)
`;

function firstEnv(names) {
  for (const n of names) {
    const v = process.env[n]?.trim();
    if (v) return v;
  }
  return undefined;
}

function collectEnvSecrets() {
  return [
    process.env.CLOUDFLARE_ACCOUNT_ID,
    process.env.CF_ACCOUNT_ID,
    process.env.CLOUDFLARE_API_TOKEN,
    process.env.CF_API_TOKEN,
    process.env.POSTHOG_API_KEY,
    process.env.HAPSU_DATA_TOKEN,
  ].filter((v) => typeof v === "string" && v.length >= 4);
}

/** Parses an integer flag strictly, returning `{ ok, value, error }` (R9). */
export function parseIntFlag(name, raw, defaultValue, { min = 1 } = {}) {
  if (raw === undefined) return { ok: true, value: defaultValue };
  if (!/^\d+$/.test(String(raw).trim())) {
    return {
      ok: false,
      error: `--${name} must be an integer >= ${min} (got ${JSON.stringify(raw)})`,
    };
  }
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isSafeInteger(n) || n < min) {
    return {
      ok: false,
      error: `--${name} must be an integer >= ${min} (got ${JSON.stringify(raw)})`,
    };
  }
  return { ok: true, value: n };
}

/**
 * Runs the built `hapsu` CLI without throwing on non-zero exit codes so callers can inspect
 * JSON output (e.g., `--verify` mismatches that exit 1) and always write reports.
 */
function execHapsuCli(args, env = process.env) {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [HAPSU_BIN, ...args],
      { cwd: ROOT, env, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err && typeof err.code === "number" ? err.code : err ? 1 : 0;
        resolvePromise({
          code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

function tryParseJson(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function daysBetweenUtc(laterDay, earlierDay) {
  return Math.round(
    (Date.parse(`${laterDay}T00:00:00Z`) - Date.parse(`${earlierDay}T00:00:00Z`)) / 86_400_000,
  );
}

/**
 * Recursively finds `.jsonl` and `.jsonl.gz` export files inside `dir`, sorted deterministically.
 */
export async function findExportFilesRecursive(dir) {
  const found = [];
  async function walk(cur) {
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith("hapsu-spool-")) continue;
        await walk(full);
      } else if (ent.isFile() && (ent.name.endsWith(".jsonl") || ent.name.endsWith(".jsonl.gz"))) {
        found.push(full);
      }
    }
  }
  await walk(dir);
  return found;
}

/**
 * Starts trickling live synthetic events into `hapsu-ingest` throughout the import (H2, F4).
 * All network/HTTP errors are captured internally — never produces an unhandled rejection.
 * Calling `stop()` stops the loop, ensures at least `minCount` events were attempted, and
 * returns `{ sentCount, errors, ids }`.
 */
export function startLiveTrickle(
  ingestUrl,
  writeKey,
  runTag,
  minCount,
  { intervalMs = 5_000, fetchImpl = fetch } = {},
) {
  const endpoint = `${ingestUrl.replace(/\/+$/, "")}/capture/`;
  const targetMin = Math.max(1, Number(minCount) || 1);
  const ids = [];
  const errors = [];
  let seq = 0;
  let stopped = false;
  let stopPromise = null;

  async function sendOne() {
    const idx = seq++;
    const uuid = `poc6-live-${runTag}-${String(idx).padStart(4, "0")}`;
    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: writeKey,
          uuid,
          event: "poc6_live_coexistence",
          distinct_id: `poc6-live-user-${idx % 3}`,
          timestamp: new Date().toISOString(),
          properties: {
            $lib: "posthog-python",
            $lib_version: "7.91.4",
            rehearsal_tag: runTag,
          },
        }),
      });
      if (!res.ok) {
        errors.push(`event ${idx}: HTTP ${res.status}`);
        return;
      }
      ids.push(uuid);
    } catch (err) {
      errors.push(`event ${idx}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let wakeSleep = null;
  function interruptibleSleep(ms) {
    return new Promise((resolveSleep) => {
      const timer = setTimeout(() => {
        wakeSleep = null;
        resolveSleep();
      }, ms);
      wakeSleep = () => {
        clearTimeout(timer);
        wakeSleep = null;
        resolveSleep();
      };
    });
  }

  const loopPromise = (async () => {
    const initialBurst = Math.min(3, targetMin);
    for (let i = 0; i < initialBurst && !stopped; i++) {
      await sendOne();
    }
    while (!stopped) {
      await interruptibleSleep(intervalMs);
      if (stopped) break;
      await sendOne();
    }
    while (seq < targetMin) {
      await sendOne();
    }
    return { sentCount: ids.length, errors, ids };
  })();
  loopPromise.catch(() => {});

  return {
    stop() {
      if (!stopPromise) {
        stopped = true;
        if (wakeSleep) wakeSleep();
        stopPromise = loopPromise;
      }
      return stopPromise;
    },
  };
}

/**
 * Waits for both `hapsu.events` and `hapsu.identity_edges` (created by `hapsu cf init`'s
 * verification `track` + `$identify` events) to flush through Pipelines and answer Basin SQL.
 */
async function waitForTablesReady(engine, projectId, startedAt, timeoutMs = PRIME_TIMEOUT_MS) {
  const lowerBound = new Date(startedAt.getTime() - 5 * 60_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ev = await engine.query(
      `SELECT COUNT(*) AS n FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND __ingest_ts >= TIMESTAMP '${lowerBound}'`,
    );
    const ed = await engine.query(
      `SELECT COUNT(*) AS n FROM hapsu.identity_edges WHERE project_id = ${sqlLit(projectId)} AND __ingest_ts >= TIMESTAMP '${lowerBound}'`,
    );
    if (ev.ok && ed.ok && Number(ed.value.rows?.[0]?.[0] ?? 0) >= 1) {
      return;
    }
    await sleep(10_000);
  }
  throw new Error(
    `timed out after ${Math.round(timeoutMs / 1000)}s waiting for Pipelines to create hapsu.events and hapsu.identity_edges`,
  );
}

/**
 * Reads Iceberg snapshots for `<namespace>.<table>` directly from the R2 Data Catalog REST API.
 */
export async function listIcebergSnapshots(
  catalogUri,
  warehouse,
  token,
  namespace,
  table,
  fetchImpl = fetch,
) {
  const uri = catalogUri.replace(/\/+$/, "");
  const headers = { authorization: `Bearer ${token}` };
  const cfgRes = await fetchImpl(`${uri}/v1/config?warehouse=${encodeURIComponent(warehouse)}`, {
    headers,
  });
  if (!cfgRes.ok) throw new Error(`catalog config HTTP ${cfgRes.status}`);
  const cfg = await cfgRes.json();
  const prefix = cfg?.overrides?.prefix;
  const base = prefix ? `${uri}/v1/${prefix}` : `${uri}/v1`;
  const tblRes = await fetchImpl(
    `${base}/namespaces/${encodeURIComponent(namespace)}/tables/${encodeURIComponent(table)}`,
    { headers },
  );
  if (tblRes.status === 404) return [];
  if (!tblRes.ok) throw new Error(`catalog load table HTTP ${tblRes.status}`);
  const payload = await tblRes.json();
  const snapshots = payload?.metadata?.snapshots ?? [];
  return snapshots.map((s) => ({
    id: s["snapshot-id"] ?? s.snapshot_id ?? null,
    timestampMs: s["timestamp-ms"] ?? s.timestamp_ms ?? null,
    operation: String(s?.summary?.operation ?? ""),
  }));
}

/**
 * Parses `TtlWorkflow` completion output into Check 4 metrics (`apps/jobs/container/.../ttl.py`).
 */
export function parseTtlReport(ttlInfo, targetTable = "hapsu.events") {
  const wfOk = ttlInfo?.status === "complete";
  const report = ttlInfo?.output?.report;
  const tables = Array.isArray(report?.tables) ? report.tables : [];
  const ev = tables.find((t) => t?.table === targetTable) ?? null;
  const status = String(ev?.status ?? "missing");
  const ttlDropped = wfOk && Boolean(report?.ok) && status === "dropped";
  const deletedFilesFromSummary = Number(ev?.snapshot?.summary?.["deleted-data-files"] ?? 0);
  const ttlDroppedFiles =
    deletedFilesFromSummary > 0 ? deletedFilesFromSummary : Number(ev?.files ?? 0);
  const errText = String(ev?.error ?? "");
  const statsRefusal = status === "error" && /statistics|rewrite|bounds/i.test(errText);
  const ttlRewritesNeeded = ttlDropped ? 0 : statsRefusal ? 1 : status === "dropped" ? 0 : 1;
  return {
    ttlDropped,
    ttlDroppedFiles,
    ttlRewritesNeeded,
    ttlTableStatus: status,
    ttlError: errText || null,
  };
}

async function pollWorkflow(cfApi, workflowName, instanceId, { intervalMs, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  let info = { status: "queued", output: null };
  while (Date.now() < deadline) {
    info = await cfApi.getWorkflowInstance(workflowName, instanceId);
    const st = String(info?.status ?? "");
    if (["complete", "errored", "terminated"].includes(st)) return info;
    await sleep(intervalMs);
  }
  return { ...info, status: `timeout_after_${Math.round(timeoutMs / 1000)}s` };
}

async function runSample(flags) {
  const filesFlag = flags["from-files"] ?? [];
  let tempDir = null;
  try {
    let files;
    if (filesFlag.length > 0) {
      files = await resolveInputFiles(filesFlag);
    } else {
      const phProject = flags["posthog-project"]?.trim();
      const apiKey = firstEnv(["POSTHOG_API_KEY"]);
      if (!phProject) throw new Error("sample needs --posthog-project <id> or --from-files <path>");
      if (!apiKey) throw new Error("POSTHOG_API_KEY must be set in the environment");
      const day = flags["sample-day"]?.trim() || eligibleThrough(new Date());
      const [win] = splitIntoExportWindows(day, day, 7);
      tempDir = await mkdtemp(join(tmpdir(), "hapsu-poc6-sample-"));
      const client = new PostHogClient({
        host: flags["posthog-host"] || process.env.POSTHOG_HOST || "https://us.posthog.com",
        projectId: phProject,
        apiKey,
      });
      const res = await client.exportWindowToDir(win, tempDir, (m) =>
        process.stderr.write(`[poc6/sample] ${m}\n`),
      );
      files = [...res.localFiles];
    }

    const summary = await inspectExportFiles(files, {
      projectId: flags.project || "sample-check",
    });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function sqlOneRow(engine, sql) {
  const res = await engine.query(sql);
  if (!res.ok) throw new Error(`Basin SQL failed: ${res.error.message}`);
  const cols = res.value.columns.map((c) => c.name.toLowerCase());
  const row = res.value.rows[0] ?? [];
  return Object.fromEntries(cols.map((c, i) => [c, row[i]]));
}

async function sqlAllRows(engine, sql) {
  const res = await engine.query(sql);
  if (!res.ok) throw new Error(`Basin SQL failed: ${res.error.message}`);
  const cols = res.value.columns.map((c) => c.name.toLowerCase());
  return res.value.rows.map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
}

async function sumScalarOverSlices(engine, slices, buildSql, col = "n") {
  let total = 0;
  for (const s of slices) {
    const row = await sqlOneRow(engine, buildSql(s));
    total += Number(row[col] ?? 0);
  }
  return total;
}

function normalizeTsSecond(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  const iso = s.includes("T") ? s : s.replace(" ", "T");
  const hasZone = /[Zz]|[+-]\d{2}:?\d{2}$/.test(iso);
  const d = new Date(hasZone ? iso : `${iso}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 19);
}

async function runHogQl(phHost, phProject, apiKey, hogql) {
  const client = new PostHogClient({
    host: phHost || "https://us.posthog.com",
    projectId: phProject,
    apiKey,
  });
  const res = await client.runHogQlQuery(hogql);
  return res.results;
}

function meaninglessHogQlList() {
  return MEANINGLESS_IDS.map((id) => hogqlLit(id.toLowerCase())).join(", ");
}

async function queryPostHogIdentifyEdgeCount(phHost, phProject, apiKey, slices) {
  const bad = meaninglessHogQlList();
  let total = 0;
  for (const s of slices) {
    // Filter `event = '$identify'` + `coalesce(created_at, timestamp)` in a subquery first so
    // ClickHouse skips decoding `properties` JSON on non-matching rows (avoids 504 query_timeout).
    const hogql = [
      "SELECT count() AS n",
      "FROM (",
      "  SELECT distinct_id, properties",
      "  FROM events",
      "  WHERE event = '$identify'",
      `    AND coalesce(created_at, timestamp) >= toDateTime('${s.from} 00:00:00', 'UTC')`,
      `    AND coalesce(created_at, timestamp) < toDateTime('${s.exclusiveEnd} 00:00:00', 'UTC')`,
      ")",
      "WHERE trimBoth(JSONExtractString(properties, '$anon_distinct_id')) != ''",
      "  AND trimBoth(distinct_id) != ''",
      "  AND JSONExtractString(properties, '$anon_distinct_id') != distinct_id",
      `  AND lower(trimBoth(JSONExtractString(properties, '$anon_distinct_id'))) NOT IN (${bad})`,
      `  AND lower(trimBoth(distinct_id)) NOT IN (${bad})`,
    ].join("\n");
    const rows = await runHogQl(phHost, phProject, apiKey, hogql);
    total += Number(rows?.[0]?.[0] ?? 0);
  }
  return total;
}

async function queryPostHogFirstLinksForIds(phHost, phProject, apiKey, slices, anonIds) {
  const earliestAll = new Map();
  const earliestWithin7dLag = new Map();
  if (anonIds.length === 0) return { earliestAll, earliestWithin7dLag };
  const bad = meaninglessHogQlList();
  const inList = anonIds.map((id) => hogqlLit(id)).join(", ");
  for (const s of slices) {
    const hogql = [
      "SELECT",
      "  JSONExtractString(properties, '$anon_distinct_id') AS anon_id,",
      "  toString(toTimeZone(ev_ts, 'UTC')) AS ts,",
      "  distinct_id,",
      "  toString(toTimeZone(client_ts, 'UTC')) AS client_ts",
      "FROM (",
      "  SELECT distinct_id, properties, coalesce(created_at, timestamp) AS ev_ts, timestamp AS client_ts",
      "  FROM events",
      "  WHERE event = '$identify'",
      `    AND coalesce(created_at, timestamp) >= toDateTime('${s.from} 00:00:00', 'UTC')`,
      `    AND coalesce(created_at, timestamp) < toDateTime('${s.exclusiveEnd} 00:00:00', 'UTC')`,
      ")",
      `WHERE JSONExtractString(properties, '$anon_distinct_id') IN (${inList})`,
      "  AND trimBoth(distinct_id) != ''",
      "  AND JSONExtractString(properties, '$anon_distinct_id') != distinct_id",
      `  AND lower(trimBoth(distinct_id)) NOT IN (${bad})`,
      "LIMIT 10000",
    ].join("\n");
    const rows = await runHogQl(phHost, phProject, apiKey, hogql);
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 4) continue;
      const anonId = String(row[0]);
      const ts = normalizeTsSecond(row[1]);
      const toId = String(row[2]);
      const clientTs = normalizeTsSecond(row[3]);
      if (!ts) continue;
      const prevAll = earliestAll.get(anonId);
      if (
        !prevAll ||
        ts < prevAll.firstTs ||
        (ts === prevAll.firstTs && toId < prevAll.firstToId)
      ) {
        earliestAll.set(anonId, { firstTs: ts, firstToId: toId, clientTs });
      }
      // PostHog File Download Batch Exports omits historical rows with client `timestamp` more
      // than ~7 days older than the export interval start; track the earliest exportable row too.
      const lagMs = clientTs != null ? Date.parse(`${ts}Z`) - Date.parse(`${clientTs}Z`) : 0;
      if (lagMs <= 7 * 86_400_000) {
        const prevExp = earliestWithin7dLag.get(anonId);
        if (
          !prevExp ||
          ts < prevExp.firstTs ||
          (ts === prevExp.firstTs && toId < prevExp.firstToId)
        ) {
          earliestWithin7dLag.set(anonId, { firstTs: ts, firstToId: toId, clientTs });
        }
      }
    }
  }
  return { earliestAll, earliestWithin7dLag };
}

async function queryHapsuFirstLinksForIds(engine, projectId, slices, anonIds) {
  const earliest = new Map();
  if (anonIds.length === 0) return earliest;
  const inList = anonIds.map((id) => sqlLit(id)).join(", ");
  for (const s of slices) {
    const rows = await sqlAllRows(
      engine,
      `SELECT from_id, received_at, to_id FROM hapsu.identity_edges WHERE project_id = ${sqlLit(projectId)} AND edge_type = 'identify' AND from_id IN (${inList}) AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
    );
    for (const row of rows) {
      const anonId = String(row.from_id);
      const ts = normalizeTsSecond(row.received_at);
      const toId = String(row.to_id);
      if (!ts) continue;
      const prev = earliest.get(anonId);
      if (!prev || ts < prev.firstTs || (ts === prev.firstTs && toId < prev.firstToId)) {
        earliest.set(anonId, { firstTs: ts, firstToId: toId });
      }
    }
  }
  return earliest;
}

async function waitForLiveEvents(
  engine,
  projectId,
  runTag,
  expectedCount,
  startedAt,
  timeoutMs = 240_000,
) {
  if (expectedCount <= 0) return 0;
  const lowerBound = new Date(startedAt.getTime() - 5 * 60_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
  const deadline = Date.now() + timeoutMs;
  const sql = `SELECT COUNT(DISTINCT event_id) AS n FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND event_name = 'poc6_live_coexistence' AND event_id LIKE ${sqlLit(`poc6-live-${runTag}-%`)} AND __ingest_ts >= TIMESTAMP '${lowerBound}'`;
  let found = 0;
  while (Date.now() < deadline) {
    try {
      const row = await sqlOneRow(engine, sql);
      found = Number(row.n ?? 0);
      if (found >= expectedCount) return found;
    } catch {
      // Pipelines may still be flushing the live batch
    }
    await sleep(15_000);
  }
  return found;
}

async function teardownInstance(instanceName, recordCmd) {
  const args = ["teardown", "--name", instanceName, "--yes", "--json"];
  recordCmd?.(args);
  const res = await execHapsuCli(args);
  const parsed = tryParseJson(res.stdout);
  const leftovers = Array.isArray(parsed?.leftovers) ? parsed.leftovers : [];
  const verificationErrors = Array.isArray(parsed?.verificationErrors)
    ? parsed.verificationErrors
    : [];
  const verifiedZeroLeftovers =
    res.code === 0 &&
    Boolean(parsed?.ok) &&
    leftovers.length === 0 &&
    verificationErrors.length === 0;
  return {
    ok: res.code === 0,
    verified_zero_leftovers: verifiedZeroLeftovers,
    leftovers,
    verification_errors: verificationErrors,
    exit_code: res.code,
  };
}

const CANONICAL_CHECK_ORDER = [
  "completeness",
  "identity",
  "time_and_pruning",
  "jobs",
  "repeatability_and_coexistence",
];

function orderedChecks(checksById) {
  const out = [];
  for (const id of CANONICAL_CHECK_ORDER) {
    if (checksById.has(id)) out.push(checksById.get(id));
  }
  return out;
}

/**
 * Core orchestration with guaranteed `finally` teardown, signal cleanup, per-check isolation,
 * PII/secret redaction, and report writing.
 */
async function runRehearsal(flags) {
  if (!flags["approve-cost"]) {
    process.stderr.write(
      "Refusing to provision Cloudflare resources without --approve-cost.\n" +
        "Review the estimated rehearsal cost (< $0.50) in poc/6/README.md and re-run with --approve-cost.\n",
    );
    return 2;
  }

  if (flags["from-files"]?.length) {
    process.stderr.write(
      "--from-files is only supported by 'poc6.mjs sample'; 'run' executes remote-only PostHog imports via --posthog-project.\n",
    );
    return 2;
  }

  // R9: Validate numeric flags upfront before touching Cloudflare.
  const daysParsed = parseIntFlag("days", flags.days, 365, { min: 1 });
  const batchDaysParsed = parseIntFlag("batch-days", flags["batch-days"], 5, { min: 1 });
  const lookbackParsed = parseIntFlag("lookback-days", flags["lookback-days"], 1, { min: 0 });
  const liveParsed = parseIntFlag("live-events", flags["live-events"], 12, { min: 1 });
  const compWaitParsed = parseIntFlag(
    "compaction-wait-minutes",
    flags["compaction-wait-minutes"],
    120,
    { min: 0 },
  );
  for (const p of [daysParsed, batchDaysParsed, lookbackParsed, liveParsed, compWaitParsed]) {
    if (!p.ok) {
      process.stderr.write(`invalid argument: ${p.error}\n`);
      return 2;
    }
  }

  const startedAt = new Date();
  const accountId = firstEnv(["CLOUDFLARE_ACCOUNT_ID", "CF_ACCOUNT_ID"]);
  const cfToken = firstEnv(["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN"]);
  const posthogKey = firstEnv(["POSTHOG_API_KEY"]);
  const dataToken = firstEnv(["HAPSU_DATA_TOKEN"]) || cfToken;
  const secrets = [accountId, cfToken, posthogKey, dataToken];
  // S1: User/anonymous IDs are scrubbed from free-text error strings only, never whole-report JSON.
  const piiIds = [];
  const redactErr = (err) =>
    redactText(err instanceof Error ? err.message : String(err), [...secrets, ...piiIds]);

  if (!accountId || !cfToken) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set in env");
  }
  const phProject = flags["posthog-project"]?.trim();
  const phHost = flags["posthog-host"] || process.env.POSTHOG_HOST || "https://us.posthog.com";
  if (!phProject || !posthogKey) {
    throw new Error("set --posthog-project + POSTHOG_API_KEY (remote-only import)");
  }

  const projectId = flags.project?.trim() || "p6-rehearsal";
  const daysCount = daysParsed.value;
  const batchDays = Math.min(30, batchDaysParsed.value);
  const lookbackDays = lookbackParsed.value;
  const liveCount = liveParsed.value;
  const compactionWaitMinutes = compWaitParsed.value;
  const outDir = resolve(flags["out-dir"] || HERE);

  const win = computeRehearsalWindow(startedAt, daysCount, 365);
  const slices = splitDateSlices(win.fromDay, win.toDay, 30);
  const fixedNowIso = startedAt.toISOString();

  // R4: Generate the disposable instance name upfront so SIGINT or partial init always knows what to tear down.
  const plannedInstanceName = `hapsu-p6${randomBytes(3).toString("hex")}`;
  let instanceName = null;
  const knownInstanceNames = new Set([plannedInstanceName]);
  const maskInstanceName = (text) => {
    let out = text;
    for (const name of knownInstanceNames) {
      if (name) out = out.replaceAll(name, "hapsu-p6-<disposable>");
    }
    return out;
  };
  let teardownPromise = null;
  let teardownResult = { ok: false, verified_zero_leftovers: false, note: "not started" };
  let trickle = null;
  let compTrickle = null;
  let reportPromise = null;
  let reportWritten = false;
  let fatalError = null;
  const checksById = new Map();
  let importOutput = null;
  let statusCheck = null;
  let cleanupSecretResult = null;
  const executedCommands = [];
  const recordCmd = (args, label) => {
    const cmdLine = `hapsu ${args.join(" ")}`;
    executedCommands.push(label ? `${cmdLine}  # ${label}` : cmdLine);
    process.stderr.write(`[poc6] $ ${cmdLine}\n`);
  };
  const timings = {};

  // Env without POSTHOG_API_KEY for post-setup runs (proves single-CF-token DX!).
  const cfOnlyEnv = { ...process.env };
  delete cfOnlyEnv.POSTHOG_API_KEY;

  async function ensureTeardown() {
    if (!instanceName) return teardownResult;
    if (!teardownPromise) {
      const target = instanceName;
      teardownPromise = teardownInstance(target, (args) => recordCmd(args, "teardown"))
        .then((r) => {
          teardownResult = r;
          instanceName = null;
          return r;
        })
        .catch((err) => {
          teardownResult = {
            ok: false,
            verified_zero_leftovers: false,
            error: redactErr(err),
          };
          return teardownResult;
        });
    }
    return teardownPromise;
  }

  // S1 + S3: Shared promise so signal handler & finally await the same write; reportWritten flips only on success.
  function persistReportOnce(errorMsg) {
    if (reportPromise) return reportPromise;
    reportPromise = (async () => {
      const checks = orderedChecks(checksById);
      const verdict =
        !errorMsg && checks.length === 5
          ? evaluateRehearsal(checks)
          : {
              verdict: VERDICT_FAIL,
              ok: false,
              passed: checks.filter((c) => c.pass).length,
              total: 5,
              checks,
            };
      const finishedAt = new Date();
      await writeReports(
        outDir,
        {
          ...verdict,
          ...(errorMsg ? { error: errorMsg } : {}),
          started_at: startedAt.toISOString(),
          finished_at: finishedAt.toISOString(),
          instance_label: "hapsu-p6-<disposable>",
          window: { from: win.fromDay, to: win.toDay, days: win.actualDays, mid_day: win.midDay },
          teardown: teardownResult,
          timings_s: timings,
          commands_executed: executedCommands.map((c) =>
            maskInstanceName(redactText(c, [...secrets, ...piiIds])),
          ),
          ...(importOutput ? { import_output: importOutput } : {}),
          ...(statusCheck ? { status_check: statusCheck } : {}),
          ...(cleanupSecretResult ? { cleanup_secret: cleanupSecretResult } : {}),
        },
        secrets,
      );
      reportWritten = true;
      return verdict;
    })().catch((err) => {
      reportPromise = null;
      throw err;
    });
    return reportPromise;
  }

  let signalHandled = false;
  const onSignal = (sig) => {
    if (signalHandled) return;
    signalHandled = true;
    process.stderr.write(`[poc6] received ${sig}; stopping live trickle and tearing down...\n`);
    Promise.resolve()
      .then(() => trickle?.stop().catch(() => {}))
      .then(() => compTrickle?.stop().catch(() => {}))
      .then(() => ensureTeardown())
      .then(() => persistReportOnce(`interrupted by ${sig}`).catch(() => {}))
      .finally(() => {
        process.exit(sig === "SIGINT" ? 130 : 143);
      });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    // 1. Provision disposable instance using the exact user command: `hapsu init ...`
    const tInit = Date.now();
    instanceName = plannedInstanceName;
    const initArgs = [
      "init",
      "--disposable",
      "--name",
      plannedInstanceName,
      "--project",
      projectId,
      "--teardown-on-failure",
      "--yes",
      "--json",
    ];
    if (flags["single-token"]) initArgs.push("--single-token");
    recordCmd(initArgs, "provision disposable instance");
    const initRes = await execHapsuCli(initArgs);
    if (initRes.code !== 0) {
      throw new Error(
        `hapsu init exited ${initRes.code}: ${redactText(initRes.stderr.slice(-500), secrets)}`,
      );
    }
    const initInfo = parseCfInitOutput(initRes.stdout);
    instanceName = initInfo.instance;
    knownInstanceNames.add(instanceName);
    const { bucket, ingestUrl, writeKey, mcpToken } = initInfo;
    secrets.push(writeKey, mcpToken);
    timings.init_s = Math.round((Date.now() - tInit) / 1000);
    process.stderr.write(`[poc6] init done in ${timings.init_s}s\n`);

    const engine = new BasinSqlClient({ accountId, bucket, token: dataToken, fetch });
    const cfApi = new CloudflareApi(cfToken, accountId, fetch);
    const runTag = startedAt
      .toISOString()
      .replace(/[^0-9]/g, "")
      .slice(0, 14);

    // 1b. Wait for `hapsu.events` and `hapsu.identity_edges` (from `init`'s verification track + $identify) to flush.
    const tPrime = Date.now();
    await waitForTablesReady(engine, projectId, startedAt);
    timings.tables_ready_s = Math.round((Date.now() - tPrime) / 1000);
    process.stderr.write(`[poc6] tables ready in ${timings.tables_ready_s}s\n`);

    // 2. Start live event trickle throughout the entire historical import (Check 5, H2 + F4)
    trickle = startLiveTrickle(ingestUrl, writeKey, runTag, liveCount);

    // 3. First remote import using the exact user command (`hapsu import posthog ... --wait`)
    const tImp1 = Date.now();
    const imp1Args = [
      "import",
      "posthog",
      "--name",
      instanceName,
      "--posthog-project",
      phProject,
      "--posthog-host",
      phHost,
      "--project",
      projectId,
      "--from",
      win.fromDay,
      "--to",
      win.toDay,
      "--batch-days",
      String(batchDays),
      "--export-lookback-days",
      String(lookbackDays),
      "--now",
      fixedNowIso,
      "--wait",
      "--yes",
      "--json",
    ];
    recordCmd(imp1Args, "initial remote import (stores POSTHOG_API_KEY once)");
    const imp1Res = await execHapsuCli(imp1Args);
    const imp1 = tryParseJson(imp1Res.stdout);
    timings.import_first_run_s = Math.round((Date.now() - tImp1) / 1000);
    if (!imp1 || imp1Res.code !== 0) {
      throw new Error(
        `first remote import exited ${imp1Res.code}: ${redactText((imp1Res.stdout || imp1Res.stderr).slice(-800), secrets)}`,
      );
    }
    importOutput = imp1.output ?? imp1;
    process.stderr.write(
      `[poc6] first import done in ${timings.import_first_run_s}s (status=${importOutput?.status ?? "?"}, rows=${importOutput?.rowsLoaded ?? "?"}, days=${importOutput?.daysLoaded ?? "?"})\n`,
    );

    const liveSummary = await trickle.stop();
    trickle = null;

    // 3b. Verify `hapsu status --name <instance> --json` shows import status & stored key
    const statusArgs = ["status", "--name", instanceName, "--json"];
    recordCmd(statusArgs, "inspect instance + import status");
    const statusRes = await execHapsuCli(statusArgs, cfOnlyEnv);
    const statusParsed = tryParseJson(statusRes.stdout);
    statusCheck = {
      ok:
        statusRes.code === 0 &&
        statusParsed?.import?.readable === true &&
        statusParsed?.import?.posthog_api_key_stored === true,
      exit_code: statusRes.code,
      readable: statusParsed?.import?.readable ?? null,
      posthog_api_key_stored: statusParsed?.import?.posthog_api_key_stored ?? null,
      watermark_day: statusParsed?.import?.watermark_day ?? null,
      latest_run_status: statusParsed?.import?.latest_run?.status ?? null,
    };
    if (!statusCheck.ok) {
      throw new Error(
        `hapsu status post-import check failed (exit=${statusRes.code}, readable=${statusCheck.readable}, key_stored=${statusCheck.posthog_api_key_stored})`,
      );
    }

    // 4. Remote `--verify` using ONLY CLOUDFLARE_API_TOKEN (no POSTHOG_API_KEY in env, reuses saved profile!)
    const tVer = Date.now();
    const verifyArgs = [
      "import",
      "posthog",
      "--name",
      instanceName,
      "--verify",
      "--from",
      win.fromDay,
      "--to",
      win.toDay,
      "--now",
      fixedNowIso,
      "--wait",
      "--yes",
      "--json",
    ];
    recordCmd(verifyArgs, "remote --verify (single CF token, saved profile & stored PostHog key)");
    const verRes = await execHapsuCli(verifyArgs, cfOnlyEnv);
    const verJson = tryParseJson(verRes.stdout);
    timings.verify_s = Math.round((Date.now() - tVer) / 1000);
    if (!verJson) {
      throw new Error(
        `remote --verify exited ${verRes.code} with non-JSON stdout: ${redactText(verRes.stderr.slice(-500), secrets)}`,
      );
    }

    // Record Check 1 immediately so later check errors never lose it (R3).
    const c1 = evaluateCompleteness(verJson.verify ?? verJson);
    checksById.set("completeness", c1);
    process.stderr.write(
      `[poc6] verify done in ${timings.verify_s}s (pass=${c1.pass}, hapsu=${c1.measured.hapsu_events}, mismatches=${c1.measured.mismatch_count}, omissions=${c1.measured.export_omission_pct}%)\n`,
    );

    // 5. Check 5 (Repeatability & Coexistence) BEFORE GDPR/TTL mutate counts (F5, H6, R3)
    try {
      const beforeRepeatEvents = await sumScalarOverSlices(
        engine,
        slices,
        (s) =>
          `SELECT COUNT(*) AS n FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
      );
      const beforeRepeatEdges = await sumScalarOverSlices(
        engine,
        slices,
        (s) =>
          `SELECT COUNT(*) AS n FROM hapsu.identity_edges WHERE project_id = ${sqlLit(projectId)} AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
      );

      // Single-token repeat run (`--no-watermark`, no POSTHOG_API_KEY in env, reuses saved profile!)
      const tImp2 = Date.now();
      const imp2Args = [
        "import",
        "posthog",
        "--name",
        instanceName,
        "--from",
        win.fromDay,
        "--to",
        win.toDay,
        "--batch-days",
        String(batchDays),
        "--export-lookback-days",
        String(lookbackDays),
        "--now",
        fixedNowIso,
        "--no-watermark",
        "--wait",
        "--yes",
        "--json",
      ];
      recordCmd(imp2Args, "repeat --no-watermark import (single CF token, idempotency check)");
      const imp2Res = await execHapsuCli(imp2Args, cfOnlyEnv);
      const imp2 = tryParseJson(imp2Res.stdout);
      timings.import_repeat_run_s = Math.round((Date.now() - tImp2) / 1000);

      const afterRepeatEvents = await sumScalarOverSlices(
        engine,
        slices,
        (s) =>
          `SELECT COUNT(*) AS n FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
      );
      const afterRepeatEdges = await sumScalarOverSlices(
        engine,
        slices,
        (s) =>
          `SELECT COUNT(*) AS n FROM hapsu.identity_edges WHERE project_id = ${sqlLit(projectId)} AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
      );

      const r2Creds = await r2CredentialsFromToken(dataToken, accountId, fetch);
      const importStore = new R2Store({
        accountId,
        bucket,
        prefix: "import/staging/",
        credentials: r2Creds,
        fetch,
      });
      const remainingStagedKeys = await importStore.list();

      const liveFound = await waitForLiveEvents(
        engine,
        projectId,
        runTag,
        liveSummary.sentCount,
        startedAt,
      );

      const c5 = evaluateRepeatabilityAndCoexistence({
        secondRunStatus: imp2?.output?.status ?? imp2?.status ?? `exit_${imp2Res.code}`,
        secondRunRowsLoaded:
          typeof imp2?.output?.rowsLoaded === "number" ? imp2.output.rowsLoaded : undefined,
        secondRunSkippedChunks:
          typeof imp2?.output?.skippedChunks === "number" ? imp2.output.skippedChunks : undefined,
        eventsRowsAdded: afterRepeatEvents - beforeRepeatEvents,
        edgesRowsAdded: afterRepeatEdges - beforeRepeatEdges,
        remainingStagedObjects: remainingStagedKeys.length,
        liveSentCount: liveSummary.sentCount,
        liveSendErrors: liveSummary.errors.length,
        liveFoundCount: liveFound,
      });
      checksById.set("repeatability_and_coexistence", c5);
      process.stderr.write(
        `[poc6] repeat+coexistence done in ${timings.import_repeat_run_s}s (pass=${c5.pass}, events_added=${c5.measured.events_rows_added}, edges_added=${c5.measured.edges_rows_added}, staged_left=${c5.measured.remaining_staged_objects}, live=${liveFound}/${liveSummary.sentCount})\n`,
      );
    } catch (err) {
      checksById.set("repeatability_and_coexistence", {
        id: "repeatability_and_coexistence",
        name: "Repeatability and coexistence",
        pass: false,
        error: redactErr(err),
        measured: {},
        criterion:
          "Repeat run adds 0 physical rows to events and identity_edges and leaves 0 staged objects under import/staging/; all live events trickled during import are present",
      });
    }

    // 6. Check 2: Identity (F1, R3, R5, R7)
    try {
      const importedIdentifyEdges = await sumScalarOverSlices(
        engine,
        slices,
        (s) =>
          `SELECT COUNT(*) AS n FROM hapsu.identity_edges WHERE project_id = ${sqlLit(projectId)} AND edge_type = 'identify' AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
      );
      const hogqlIdentifyEdges = await queryPostHogIdentifyEdgeCount(
        phHost,
        phProject,
        posthogKey,
        slices,
      );
      // Compare Hapsu's imported $identify edges against the real edge count staged by ImportWorkflow
      // (exportedEdges summed from container `stage` reports) — never fabricate exported === imported!
      const exportedIdentifyEdges =
        typeof importOutput?.exportedEdges === "number" ? importOutput.exportedEdges : -1;

      const sampledAnonSet = new Set();
      for (let i = slices.length - 1; i >= 0 && sampledAnonSet.size < 100; i--) {
        const s = slices[i];
        const rows = await sqlAllRows(
          engine,
          `SELECT DISTINCT from_id FROM hapsu.identity_edges WHERE project_id = ${sqlLit(projectId)} AND edge_type = 'identify' AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00' ORDER BY from_id LIMIT ${100 - sampledAnonSet.size}`,
        );
        for (const r of rows) {
          if (r.from_id != null) {
            const anon = String(r.from_id);
            sampledAnonSet.add(anon);
            piiIds.push(anon); // S1: scrub sampled IDs from free-text error strings only
          }
        }
      }
      const sampledAnonIds = [...sampledAnonSet].sort();
      const hapsuFirstLinks = await queryHapsuFirstLinksForIds(
        engine,
        projectId,
        slices,
        sampledAnonIds,
      );

      let firstLinkVerified = false;
      let checkedAnonIds = 0;
      let firstLinkCutoffOmitted = 0;
      let firstLinkMismatches = 0;
      if (sampledAnonIds.length > 0) {
        const { earliestAll, earliestWithin7dLag } = await queryPostHogFirstLinksForIds(
          phHost,
          phProject,
          posthogKey,
          slices,
          sampledAnonIds,
        );
        firstLinkVerified = true;
        for (const anonId of sampledAnonIds) {
          const h = hapsuFirstLinks.get(anonId);
          const pAll = earliestAll.get(anonId);
          const pExp = earliestWithin7dLag.get(anonId);
          checkedAnonIds++;
          if (h && pAll && h.firstTs === pAll.firstTs && h.firstToId === pAll.firstToId) {
            continue;
          }
          if (h && pExp && h.firstTs === pExp.firstTs && h.firstToId === pExp.firstToId) {
            // PostHog had an earlier >7d-offline-lag $identify that PostHog's Batch Export omitted.
            firstLinkCutoffOmitted++;
            continue;
          }
          firstLinkMismatches++;
        }
      }

      checksById.set(
        "identity",
        evaluateIdentity({
          hogqlIdentifyEdges,
          exportedIdentifyEdges,
          importedIdentifyEdges,
          firstLinkVerified,
          checkedAnonIds,
          firstLinkCutoffOmitted,
          firstLinkMismatches,
        }),
      );
    } catch (err) {
      checksById.set("identity", {
        id: "identity",
        name: "Identity",
        pass: false,
        error: redactErr(err),
        measured: {},
        criterion:
          "One identify edge per imported $identify with usable $anon_distinct_id; earliest (received_at, to_id) per anonymous ID matches PostHog",
      });
    }

    // 7. Check 3: Time & pruning invariants (F6 mid-window probe + F7 sliced queries, R3)
    let oldestImportedDay = win.fromDay;
    try {
      const firstRow = await sqlOneRow(
        engine,
        `SELECT MIN(__ingest_ts) AS first_ts FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND __ingest_ts >= TIMESTAMP '${win.fromDay} 00:00:00' AND __ingest_ts < TIMESTAMP '${win.exclusiveEnd} 00:00:00'`,
      );
      if (firstRow?.first_ts) {
        const isoDay = String(firstRow.first_ts).slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(isoDay)) oldestImportedDay = isoDay;
      }
    } catch {
      // Fall back to win.fromDay
    }
    try {
      const probeDay = win.midDay;
      const probeFrom = `${probeDay} 00:00:00`;
      const probeTo = `${addUtcDays(probeDay, 1)} 00:00:00`;
      const probeIngestFrom = `${addUtcDays(probeDay, -1)} 23:55:00`;
      const probeIngestTo = `${addUtcDays(probeDay, 31)} 00:10:00`;
      const tpSql = buildTimeAndPruningQueries({
        projectId,
        importFrom: win.fromDay,
        importToExclusive: win.exclusiveEnd,
        probeFrom,
        probeTo,
        probeIngestFrom,
        probeIngestTo,
      });
      let outsideTimeBoundRows = 0;
      let ingestTsMismatchRows = 0;
      for (const s of slices) {
        const inv = await sqlOneRow(engine, tpSql.invariantsSqlForSlice(s.from, s.exclusiveEnd));
        outsideTimeBoundRows += Number(inv.outside_time_bound ?? 0);
        ingestTsMismatchRows += Number(inv.ingest_ts_mismatch ?? 0);
      }
      const prunRow = await sqlOneRow(engine, tpSql.pruningQuerySql);
      const fullWindowQueryDistinct = await sumScalarOverSlices(
        engine,
        slices,
        (s) => tpSql.fullWindowQuerySqlForSlice(s.from, s.exclusiveEnd),
        "events",
      );

      checksById.set(
        "time_and_pruning",
        evaluateTimeAndPruning({
          outsideTimeBoundRows,
          ingestTsMismatchRows,
          pruningWindowFrom: probeFrom,
          pruningWindowTo: probeTo,
          pruningQueryDistinct: Number(prunRow.events ?? 0),
          fullWindowQueryDistinct,
        }),
      );
    } catch (err) {
      checksById.set("time_and_pruning", {
        id: "time_and_pruning",
        name: "Time and pruning",
        pass: false,
        error: redactErr(err),
        measured: {},
        criterion:
          "0 rows outside received_at - 30d <= occurred_at <= received_at + 5m; 0 rows with __ingest_ts <> received_at; standard pruning query equals full-window query",
      });
    }

    // 8. Check 4: Jobs — (a) Small-victim GDPR, (b) Post-baseline Compaction (R2), (c) Real TTL drop (F2)
    try {
      let victimUserId = null;
      for (let i = slices.length - 1; i >= 0 && !victimUserId; i--) {
        const s = slices[i];
        const v = await sqlOneRow(
          engine,
          `SELECT user_id, COUNT(*) AS n FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND user_id IS NOT NULL AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00' GROUP BY user_id HAVING COUNT(*) BETWEEN 1 AND 50 ORDER BY n ASC LIMIT 1`,
        );
        if (v.user_id) victimUserId = String(v.user_id);
      }
      if (!victimUserId) {
        const fallback = await sqlOneRow(
          engine,
          `SELECT user_id, COUNT(*) AS n FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND user_id IS NOT NULL AND __ingest_ts >= TIMESTAMP '${slices[slices.length - 1].from} 00:00:00' AND __ingest_ts < TIMESTAMP '${slices[slices.length - 1].exclusiveEnd} 00:00:00' GROUP BY user_id ORDER BY n ASC LIMIT 1`,
        );
        if (fallback.user_id) victimUserId = String(fallback.user_id);
      }

      let gdprFinalized = false;
      let gdprRemainingEvents = -1;
      let gdprRemainingAnonEvents = -1;
      let gdprRemainingEdges = -1;
      if (victimUserId) {
        piiIds.push(victimUserId); // S1: scrub victim user_id from free-text error strings only
        // Find sole anonymous IDs linked only to victimUserId (matches gdpr_predicate.py, R6).
        const candidateAnons = new Set();
        for (const s of slices) {
          const rows = await sqlAllRows(
            engine,
            `SELECT DISTINCT from_id FROM hapsu.identity_edges WHERE project_id = ${sqlLit(projectId)} AND to_id = ${sqlLit(victimUserId)} AND edge_type IN ('identify', 'observed') AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
          );
          for (const r of rows) {
            if (r.from_id != null) {
              const anon = String(r.from_id);
              candidateAnons.add(anon);
              piiIds.push(anon);
            }
          }
        }
        const sharedOrUserAnons = new Set();
        const candidateList = [...candidateAnons];
        if (candidateList.length > 0) {
          const inList = candidateList.map(sqlLit).join(", ");
          for (const s of slices) {
            const otherOwners = await sqlAllRows(
              engine,
              `SELECT DISTINCT from_id FROM hapsu.identity_edges WHERE project_id = ${sqlLit(projectId)} AND from_id IN (${inList}) AND to_id <> ${sqlLit(victimUserId)} AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
            );
            for (const r of otherOwners) {
              if (r.from_id != null) sharedOrUserAnons.add(String(r.from_id));
            }
            const asTarget = await sqlAllRows(
              engine,
              `SELECT DISTINCT to_id FROM hapsu.identity_edges WHERE project_id = ${sqlLit(projectId)} AND to_id IN (${inList}) AND (edge_type IN ('identify', 'observed') OR from_id <> ${sqlLit(victimUserId)}) AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
            );
            for (const r of asTarget) {
              if (r.to_id != null) sharedOrUserAnons.add(String(r.to_id));
            }
          }
        }
        const soleVictimAnons = candidateList.filter((a) => !sharedOrUserAnons.has(a));

        const tGdpr = Date.now();
        // R6: Pass `--` before victimUserId so IDs starting with `-` are never parsed as flags.
        const qArgs = [
          "queue-delete-user",
          "--project",
          projectId,
          "--bucket",
          bucket,
          "--yes",
          "--",
          victimUserId,
        ];
        recordCmd(
          [
            "queue-delete-user",
            "--project",
            projectId,
            "--bucket",
            bucket,
            "--yes",
            "--",
            "<victim-user-id>",
          ],
          "queue GDPR deletion of 1 small-footprint imported user",
        );
        const qRes = await execHapsuCli(qArgs);
        if (qRes.code === 0) {
          const gdprId = await cfApi.triggerWorkflow(
            `${instanceName}-jobs-gdpr`,
            `p6-gdpr-${runTag}`,
            { action: "run" },
          );
          const gdprInfo = await pollWorkflow(cfApi, `${instanceName}-jobs-gdpr`, gdprId, {
            intervalMs: 10_000,
            timeoutMs: GDPR_POLL_TIMEOUT_MS,
          });
          gdprFinalized =
            gdprInfo?.status === "complete" && gdprInfo?.output?.status === "finalized";
        }
        timings.gdpr_s = Math.round((Date.now() - tGdpr) / 1000);

        gdprRemainingEvents = await sumScalarOverSlices(
          engine,
          slices,
          (s) =>
            `SELECT COUNT(*) AS n FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND (user_id = ${sqlLit(victimUserId)} OR distinct_id = ${sqlLit(victimUserId)}) AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
        );
        gdprRemainingAnonEvents =
          soleVictimAnons.length === 0
            ? 0
            : await sumScalarOverSlices(
                engine,
                slices,
                (s) =>
                  `SELECT COUNT(*) AS n FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND distinct_id IN (${soleVictimAnons.map(sqlLit).join(", ")}) AND user_id IS NULL AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
              );
        gdprRemainingEdges = await sumScalarOverSlices(
          engine,
          slices,
          (s) =>
            `SELECT COUNT(*) AS n FROM hapsu.identity_edges WHERE project_id = ${sqlLit(projectId)} AND (to_id = ${sqlLit(victimUserId)} OR from_id = ${sqlLit(victimUserId)}) AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
        );
      }

      // (b) R2 + S2: Post-baseline Compaction observation via Iceberg REST catalog snapshots.
      // Keep a gentle secondary live trickle running (distinct tag suffix so Check 5 is untouched)
      // so the catalog continuously receives small live files eligible for automatic compaction.
      const countBeforeCompaction = await sumScalarOverSlices(
        engine,
        slices,
        (s) =>
          `SELECT COUNT(DISTINCT event_id) AS n FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
      );
      const compactionBaselineMs = Date.now();
      let compactionObserved = false;
      let compactionSnapshotId = null;
      let compactionSnapshotMs = null;
      const catInfo = await cfApi.catalog(bucket).catch(() => null);
      if (catInfo?.catalogUri && catInfo?.warehouse && compactionWaitMinutes > 0) {
        const baselineSnaps = await listIcebergSnapshots(
          catInfo.catalogUri,
          catInfo.warehouse,
          dataToken,
          "hapsu",
          "events",
        ).catch(() => []);
        const baselineReplaceIds = new Set(
          baselineSnaps.filter((s) => s.operation === "replace" && s.id != null).map((s) => s.id),
        );
        compTrickle = startLiveTrickle(ingestUrl, writeKey, `${runTag}-comp`, 3, {
          intervalMs: 10_000,
        });
        try {
          const compDeadline = Date.now() + compactionWaitMinutes * 60_000;
          while (Date.now() < compDeadline) {
            await sleep(15_000);
            try {
              const snaps = await listIcebergSnapshots(
                catInfo.catalogUri,
                catInfo.warehouse,
                dataToken,
                "hapsu",
                "events",
              );
              const hit = findNewCompactionSnapshot(
                snaps,
                baselineReplaceIds,
                compactionBaselineMs,
              );
              if (hit) {
                compactionObserved = true;
                compactionSnapshotId = hit.id;
                compactionSnapshotMs = hit.timestampMs;
                break;
              }
            } catch {
              // Transient catalog read error; keep polling until deadline
            }
          }
        } finally {
          await compTrickle.stop().catch(() => {});
          compTrickle = null;
        }
      }
      const countAfterCompaction = await sumScalarOverSlices(
        engine,
        slices,
        (s) =>
          `SELECT COUNT(DISTINCT event_id) AS n FROM hapsu.events WHERE project_id = ${sqlLit(projectId)} AND __ingest_ts >= TIMESTAMP '${s.from} 00:00:00' AND __ingest_ts < TIMESTAMP '${s.exclusiveEnd} 00:00:00'`,
      );

      // (c) Real TTL drop on the oldest actually-imported day partition (F2)
      const tTtl = Date.now();
      const todayUtc = startedAt.toISOString().slice(0, 10);
      const ttlRetentionDays = Math.max(1, daysBetweenUtc(todayUtc, oldestImportedDay) - 1);
      const ttlId = await cfApi.triggerWorkflow(`${instanceName}-jobs-ttl`, `p6-ttl-${runTag}`, {
        dryRun: false,
        asOf: todayUtc,
        retentionDays: ttlRetentionDays,
      });
      const ttlInfo = await pollWorkflow(cfApi, `${instanceName}-jobs-ttl`, ttlId, {
        intervalMs: 5_000,
        timeoutMs: TTL_POLL_TIMEOUT_MS,
      });
      timings.ttl_s = Math.round((Date.now() - tTtl) / 1000);
      const ttlParsed = parseTtlReport(ttlInfo);

      checksById.set(
        "jobs",
        evaluateJobs({
          ttlDropped: ttlParsed.ttlDropped,
          ttlDroppedFiles: ttlParsed.ttlDroppedFiles,
          ttlRewritesNeeded: ttlParsed.ttlRewritesNeeded,
          gdprFinalized,
          gdprRemainingEvents,
          gdprRemainingAnonEvents,
          gdprRemainingEdges,
          compactionObserved,
          compactionBaselineMs,
          compactionSnapshotId,
          compactionSnapshotMs,
          countBeforeCompaction,
          countAfterCompaction,
        }),
      );
    } catch (err) {
      checksById.set("jobs", {
        id: "jobs",
        name: "Jobs (TTL, GDPR, Compaction)",
        pass: false,
        error: redactErr(err),
        measured: {},
        criterion:
          "Real TTL drop accepts imported files (0 rewrites_needed for missing stats); GDPR delete of 1 imported user leaves 0 user/anon/edge rows; new replace compaction snapshot after baseline leaves distinct event count unchanged",
      });
    }

    // 9. Post-cutover secret cleanup (`hapsu import posthog --cleanup-secret`, single CF token!)
    try {
      const cleanArgs = [
        "import",
        "posthog",
        "--name",
        instanceName,
        "--cleanup-secret",
        "--yes",
        "--json",
      ];
      recordCmd(cleanArgs, "delete temporary POSTHOG_API_KEY secret from <instance>-jobs");
      const cleanRes = await execHapsuCli(cleanArgs, cfOnlyEnv);
      const cleanParsed = tryParseJson(cleanRes.stdout);
      cleanupSecretResult = {
        ok: cleanRes.code === 0 && cleanParsed?.ok === true,
        exit_code: cleanRes.code,
        status: cleanParsed?.status ?? null,
      };
    } catch (err) {
      cleanupSecretResult = { ok: false, error: redactErr(err) };
    }

    // Teardown BEFORE writing report so report records real teardown verification.
    await ensureTeardown();
    const verdict = await persistReportOnce(null);
    process.stdout.write(
      `PoC 6 finished: ${verdict.verdict} (${verdict.passed}/${verdict.total})\n`,
    );
    return verdict.ok ? 0 : 1;
  } catch (err) {
    fatalError = redactErr(err);
    process.stderr.write(`[poc6] rehearsal error: ${fatalError}\n`);
    return 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (trickle) {
      await trickle.stop().catch(() => {});
      trickle = null;
    }
    if (compTrickle) {
      await compTrickle.stop().catch(() => {});
      compTrickle = null;
    }
    await ensureTeardown();
    if (!reportWritten || reportPromise) {
      try {
        await persistReportOnce(fatalError ?? "aborted before completing all checks");
      } catch (repErr) {
        process.stderr.write(`[poc6] failed to write failure report: ${redactErr(repErr)}\n`);
      }
    }
  }
}

async function main() {
  const { values: flags, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "approve-cost": { type: "boolean" },
      "posthog-project": { type: "string" },
      "posthog-host": { type: "string" },
      "from-files": { type: "string", multiple: true },
      project: { type: "string" },
      days: { type: "string" },
      "batch-days": { type: "string" },
      "sample-day": { type: "string" },
      "lookback-days": { type: "string" },
      "live-events": { type: "string" },
      "compaction-wait-minutes": { type: "string" },
      "single-token": { type: "boolean" },
      "out-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });

  const [cmd] = positionals;
  if (flags.help || !cmd) {
    process.stdout.write(HELP);
    process.exit(flags.help ? 0 : 2);
  }
  if (cmd === "selftest") {
    const { runSelftest } = await import("./test/selftest.mjs");
    const ok = await runSelftest();
    process.exit(ok ? 0 : 1);
  }
  if (cmd === "sample") {
    process.exit(await runSample(flags));
  }
  if (cmd === "run") {
    process.exit(await runRehearsal(flags));
  }
  process.stderr.write(`unknown subcommand: ${cmd}\n`);
  process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    const msg = redactText(err instanceof Error ? err.message : String(err), collectEnvSecrets());
    process.stderr.write(`poc6 error: ${msg}\n`);
    process.exit(1);
  });
}
