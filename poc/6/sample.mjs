/**
 * Real PostHog export sample inspector (closes X1 real-row check & measures X5 RN 3.x/4.x +
 * Python 7.x normalization, timestamp ranges for export-filter identification, and
 * `created_at - timestamp` delivery lag distribution).
 *
 * Reads `.jsonl` or `.jsonl.gz` files strictly splitting on `\n` (never U+2028/U+2029),
 * counts malformed JSON lines without quoting raw row text, and normalizes every row
 * through `@hapsu/ingest`'s `normalizeStoredPostHogEvent`.
 */

import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import { normalizeStoredPostHogEvent } from "../../apps/ingest/src/adapters/posthog/stored.ts";

async function isGzip(filePath) {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(2);
    const { bytesRead } = await fh.read(buf, 0, 2, 0);
    return bytesRead >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  } finally {
    await fh.close();
  }
}

async function* readLinesByNewline(stream) {
  const decoder = new TextDecoder("utf-8");
  let remainder = "";
  for await (const chunk of stream) {
    remainder += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let start = 0;
    while (true) {
      const nl = remainder.indexOf("\n", start);
      if (nl === -1) break;
      const line = remainder.slice(start, nl);
      yield line.endsWith("\r") ? line.slice(0, -1) : line;
      start = nl + 1;
    }
    if (start > 0) remainder = remainder.slice(start);
  }
  remainder += decoder.decode();
  if (remainder.length > 0) {
    yield remainder.endsWith("\r") ? remainder.slice(0, -1) : remainder;
  }
}

function parseUtcMs(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const iso = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
  const hasZone = /[Zz]|[+-]\d{2}:?\d{2}$/.test(iso);
  const ms = Date.parse(hasZone ? iso : `${iso}Z`);
  return Number.isNaN(ms) ? null : ms;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

function sdkMajorKey(sdkName, sdkVersion) {
  const name = sdkName || "(none)";
  if (!sdkVersion) return `${name}@unknown`;
  const major = String(sdkVersion).split(".")[0] || "unknown";
  return `${name}@${major}.x`;
}

/**
 * Inspects one or more real PostHog export files without touching Cloudflare.
 * @param {string[]} filePaths
 * @param {{ projectId?: string, maxRows?: number }} [opts]
 */
export async function inspectExportFiles(filePaths, opts = {}) {
  const projectId = opts.projectId ?? "sample-check";
  const maxRows = opts.maxRows ?? Number.POSITIVE_INFINITY;

  const topLevelColumns = {};
  const sdkBreakdown = {};
  const discarded = {};
  const rejected = {};
  const timeBasisCounts = {};
  const lagSeconds = [];

  let totalRows = 0;
  let malformedLines = 0;
  let acceptedEvents = 0;
  let acceptedEdges = 0;
  let rowsWithCreatedAt = 0;
  let crossDayLagRows = 0;
  let lagOver1DayRows = 0;
  let lagOver7DaysRows = 0;
  let minTsMs = Number.POSITIVE_INFINITY;
  let maxTsMs = Number.NEGATIVE_INFINITY;
  let minCreatedMs = Number.POSITIVE_INFINITY;
  let maxCreatedMs = Number.NEGATIVE_INFINITY;

  for (const filePath of filePaths) {
    if (totalRows >= maxRows) break;
    const gz = await isGzip(filePath);
    const fsStream = createReadStream(filePath);
    const stream = gz ? fsStream.pipe(createGunzip()) : fsStream;
    try {
      for await (const rawLine of readLinesByNewline(stream)) {
        if (totalRows >= maxRows) break;
        const line = rawLine.trim();
        if (!line) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          malformedLines++;
          continue;
        }
        if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
          malformedLines++;
          continue;
        }
        totalRows++;

        for (const k of Object.keys(obj)) {
          topLevelColumns[k] = (topLevelColumns[k] ?? 0) + 1;
        }

        const createdMs = parseUtcMs(obj.created_at);
        const tsMs = parseUtcMs(obj.timestamp);
        if (tsMs !== null) {
          if (tsMs < minTsMs) minTsMs = tsMs;
          if (tsMs > maxTsMs) maxTsMs = tsMs;
        }
        if (createdMs !== null) {
          rowsWithCreatedAt++;
          if (createdMs < minCreatedMs) minCreatedMs = createdMs;
          if (createdMs > maxCreatedMs) maxCreatedMs = createdMs;
          if (tsMs !== null) {
            const lagSec = Math.round((createdMs - tsMs) / 1000);
            lagSeconds.push(lagSec);
            const createdDay = new Date(createdMs).toISOString().slice(0, 10);
            const tsDay = new Date(tsMs).toISOString().slice(0, 10);
            if (createdDay !== tsDay) crossDayLagRows++;
            if (lagSec > 86_400) lagOver1DayRows++;
            if (lagSec > 7 * 86_400) lagOver7DaysRows++;
          }
        }

        const outcome = await normalizeStoredPostHogEvent(obj, { projectId });
        if (outcome.kind === "discarded") {
          discarded[outcome.reason] = (discarded[outcome.reason] ?? 0) + 1;
          continue;
        }
        if (outcome.kind === "rejected") {
          rejected[outcome.reason] = (rejected[outcome.reason] ?? 0) + 1;
          continue;
        }

        acceptedEvents++;
        if (outcome.edge) acceptedEdges++;
        const row = outcome.row;
        timeBasisCounts[row.time_basis] = (timeBasisCounts[row.time_basis] ?? 0) + 1;
        const sdkKey = sdkMajorKey(row.sdk_name, row.sdk_version);
        if (!sdkBreakdown[sdkKey]) {
          sdkBreakdown[sdkKey] = {
            rows: 0,
            with_user_id: 0,
            with_session_id: 0,
            with_country_code: 0,
            with_os_name: 0,
            with_app_version: 0,
          };
        }
        const b = sdkBreakdown[sdkKey];
        b.rows++;
        if (row.user_id != null) b.with_user_id++;
        if (row.session_id != null) b.with_session_id++;
        if (row.country_code != null) b.with_country_code++;
        if (row.os_name != null) b.with_os_name++;
        if (row.app_version != null) b.with_app_version++;
      }
    } finally {
      fsStream.destroy();
    }
  }

  lagSeconds.sort((a, b) => a - b);
  return {
    files_inspected: filePaths.length,
    total_rows: totalRows,
    malformed_lines: malformedLines,
    accepted_events: acceptedEvents,
    accepted_edges: acceptedEdges,
    discarded,
    rejected,
    time_basis: timeBasisCounts,
    has_created_at: rowsWithCreatedAt > 0,
    rows_with_created_at: rowsWithCreatedAt,
    timestamp_bounds: {
      min_timestamp: Number.isFinite(minTsMs) ? new Date(minTsMs).toISOString() : null,
      max_timestamp: Number.isFinite(maxTsMs) ? new Date(maxTsMs).toISOString() : null,
      min_created_at: Number.isFinite(minCreatedMs) ? new Date(minCreatedMs).toISOString() : null,
      max_created_at: Number.isFinite(maxCreatedMs) ? new Date(maxCreatedMs).toISOString() : null,
    },
    top_level_columns: Object.fromEntries(
      Object.entries(topLevelColumns).sort(([a], [b]) => a.localeCompare(b)),
    ),
    delivery_lag_seconds: {
      samples: lagSeconds.length,
      p50: percentile(lagSeconds, 0.5),
      p95: percentile(lagSeconds, 0.95),
      p99: percentile(lagSeconds, 0.99),
      max: lagSeconds.length > 0 ? lagSeconds[lagSeconds.length - 1] : null,
      cross_utc_day_rows: crossDayLagRows,
      over_1d_rows: lagOver1DayRows,
      over_7d_rows: lagOver7DaysRows,
    },
    sdk_breakdown: Object.fromEntries(
      Object.entries(sdkBreakdown).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}
