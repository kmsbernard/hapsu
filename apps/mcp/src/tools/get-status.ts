/**
 * get_status: freshness (latest __ingest_ts / received_at), retention range, approximate
 * row counts of both tables, `reset_past`, inferred-client (`context.hapsu.sender_inferred`),
 * and unlisted `sdk_name` event counts, in one guarded query (brief 6.5, 5-minute cache).
 */

import { z } from "zod";
import {
  QUARANTINE_RECENT_DAYS,
  QUARANTINE_RETENTION_DAYS,
  type QuarantineStatus,
  summarizeQuarantineRows,
  unavailableQuarantineStatus,
  windowSinceDay,
} from "../quarantine/index.ts";
import {
  EDGES_TABLE,
  EVENTS_TABLE,
  EXPECTED_VISIBILITY_SECONDS,
  effectiveProject,
  INGEST_TS,
  projectFilter,
  projectIdField,
  retainedSince,
  TTL_DAYS,
  TTL_JOB_INTERVAL_DAYS,
  unknownProjectWarning,
} from "./common.ts";
import { columnNames, executedQuery, runToolQuery, success } from "./respond.ts";
import {
  DAY_MS,
  formatUtcMinute,
  qualifiedTable,
  sqlString,
  sqlTimestamp,
  startOfUtcDay,
} from "./sql-text.ts";
import { defineTool, type Issue, type ToolContext } from "./types.ts";

/** Number of UTC calendar days (including today) covered by `*_rows_7d` counts. */
export const RESET_PAST_RECENT_DAYS = 7;

/**
 * Known `sdk_name` values (lowercased) per `source_protocol`. Kept in sync with
 * `apps/ingest/src/adapters/` (enforced by `packages/checks/test/sdk-allowlist-parity.test.ts`).
 * Rows with a non-empty `sdk_name` outside their protocol's list are counted in `get_status`
 * (`unknown_sdk_rows` / `unknown_sdk_rows_7d`); NULL `sdk_name` (direct HTTP calls, Mixpanel
 * `/engage` and `/groups`) is excluded so normal direct calls do not warn.
 */
export const KNOWN_SDK_NAMES: Readonly<Record<string, readonly string[]>> = {
  segment: [
    // Server allowlist
    "analytics-python",
    "analytics-node",
    "@segment/analytics-node",
    "analytics-go",
    "analytics-ruby",
    "analytics-java",
    "analytics-php",
    "analytics.net",
    // Client allowlist
    "analytics-react-native",
    "analytics-swift",
    "analytics-ios",
    "analytics-android",
    "analytics.js",
    "analytics-next",
    // Dual-use (Android-guarded)
    "analytics-kotlin",
  ],
  posthog: [
    // Server allowlist
    "posthog-python",
    "posthog-node",
    "posthog-ruby",
    "posthog-go",
    "posthog-php",
    "posthog-java",
    "posthog-server",
    "posthog-dotnet",
    "posthog-elixir",
    "posthog-rs",
    // Client allowlist
    "posthog-react-native",
    "posthog-ios",
    "posthog-android",
    "posthog-flutter",
    "web",
  ],
  mixpanel: [
    // Server allowlist (verified from official Mixpanel server SDK sources)
    "python",
    "node",
    "ruby",
    "jdk",
    "go",
    "php",
    // Client allowlist (including standalone native apps per amendment 13)
    "web",
    "react-native",
    "swift",
    "iphone",
    "android",
  ],
  revenuecat: ["revenuecat-webhook"],
};

/** SQL predicate matching events classified via the mobile-payload client fallback. */
export const SENDER_INFERRED_PREDICATE =
  "json_get_bool(context, 'hapsu', 'sender_inferred') = true";

/** SQL predicate matching events with a non-empty `sdk_name` outside their protocol's known list. */
export function unknownSdkPredicate(): string {
  const knownBranches = Object.entries(KNOWN_SDK_NAMES).map(([protocol, names]) => {
    const list = names.map(sqlString).join(", ");
    return `(source_protocol = ${sqlString(protocol)} AND LOWER(TRIM(sdk_name)) IN (${list}))`;
  });
  return `sdk_name IS NOT NULL AND TRIM(sdk_name) <> '' AND NOT (${knownBranches.join(" OR ")})`;
}

/** Start of the inclusive UTC calendar-day window for recent 7d counts (today + preceding 6 UTC days). */
export function resetPastRecentSince(now: Date): Date {
  return new Date(startOfUtcDay(now).getTime() - (RESET_PAST_RECENT_DAYS - 1) * DAY_MS);
}

/**
 * Next step appended to `notes` only when both tables have zero rows in the retained range
 * (for the selected project, if any), so a new instance's first `get_status` says what to check (#326).
 */
export const ZERO_EVENTS_NOTE =
  `No events yet: new events take about ${EXPECTED_VISIBILITY_SECONDS} s (about ${EXPECTED_VISIBILITY_SECONDS / 60} minutes) to appear. ` +
  "If none appear after that, check that the sender uses a valid write key and the instance's ingest URL.";

export const getStatusInput = z.strictObject({ project_id: projectIdField });

export function getStatusSql(
  ctx: ToolContext,
  project: string | undefined,
  now: Date = ctx.now(),
): string {
  const since = sqlTimestamp(retainedSince(now));
  const recentSince = sqlTimestamp(resetPastRecentSince(now));
  const filter = projectFilter(project);
  const unknownSdk = unknownSdkPredicate();
  const events = `SELECT '${EVENTS_TABLE}' AS table_name,
  COUNT(*) AS approx_rows,
  MIN(${INGEST_TS}) AS oldest_ingest_ts,
  MAX(${INGEST_TS}) AS latest_ingest_ts,
  MAX(received_at) AS latest_received_at,
  COUNT(CASE WHEN time_basis = 'reset_past' THEN 1 END) AS reset_past_rows,
  COUNT(CASE WHEN time_basis = 'reset_past' AND ${INGEST_TS} >= ${recentSince} THEN 1 END) AS reset_past_rows_7d,
  COUNT(CASE WHEN ${SENDER_INFERRED_PREDICATE} THEN 1 END) AS sender_inferred_rows,
  COUNT(CASE WHEN ${SENDER_INFERRED_PREDICATE} AND ${INGEST_TS} >= ${recentSince} THEN 1 END) AS sender_inferred_rows_7d,
  COUNT(CASE WHEN ${unknownSdk} THEN 1 END) AS unknown_sdk_rows,
  COUNT(CASE WHEN ${unknownSdk} AND ${INGEST_TS} >= ${recentSince} THEN 1 END) AS unknown_sdk_rows_7d
FROM ${qualifiedTable(ctx.namespace, EVENTS_TABLE)}
WHERE ${INGEST_TS} >= ${since}${filter}`;
  const edges = `SELECT '${EDGES_TABLE}' AS table_name,
  COUNT(*) AS approx_rows,
  MIN(${INGEST_TS}) AS oldest_ingest_ts,
  MAX(${INGEST_TS}) AS latest_ingest_ts,
  MAX(received_at) AS latest_received_at,
  CAST(NULL AS BIGINT) AS reset_past_rows,
  CAST(NULL AS BIGINT) AS reset_past_rows_7d,
  CAST(NULL AS BIGINT) AS sender_inferred_rows,
  CAST(NULL AS BIGINT) AS sender_inferred_rows_7d,
  CAST(NULL AS BIGINT) AS unknown_sdk_rows,
  CAST(NULL AS BIGINT) AS unknown_sdk_rows_7d
FROM ${qualifiedTable(ctx.namespace, EDGES_TABLE)}
WHERE ${INGEST_TS} >= ${since}${filter}`;
  return `${events}\nUNION ALL\n${edges}\nLIMIT 2`;
}

export const getStatusTool = defineTool({
  name: "get_status",
  description:
    "Checks whether data is arriving and what range is queryable: per table (events, identity_edges) the " +
    "latest __ingest_ts and received_at, the lag behind now, the oldest retained __ingest_ts, an approximate " +
    "row count (COUNT(*), so at-least-once duplicates are included), retained and recent " +
    `${RESET_PAST_RECENT_DAYS}-UTC-calendar-day (including today, __ingest_ts >= UTC midnight 6 days ago) ` +
    "events counts for time_basis = 'reset_past' (>30-day events clamped to arrival time), " +
    "context.hapsu.sender_inferred = true (unlisted/absent SDKs inferred as mobile clients), and unlisted " +
    "non-empty sdk_name values, plus quarantined/discarded ingest event counts per reason and UTC day (last " +
    `${QUARANTINE_RETENTION_DAYS} UTC days and recent ${QUARANTINE_RECENT_DAYS} UTC days). Use it before ` +
    "analysis when results look empty, stale, missing a class of events, or unexpectedly spiked; new events " +
    `take about ${EXPECTED_VISIBILITY_SECONDS} s to become queryable.`,
  input: getStatusInput,
  cacheTtlSeconds: 300,
  async handler(input, ctx) {
    const project = effectiveProject(input, ctx);
    const now = ctx.now();
    const sql = getStatusSql(ctx, project, now);
    const [run, quarantineResult] = await Promise.all([
      runToolQuery("get_status", ctx, sql),
      readQuarantineStatus(ctx, project, now),
    ]);
    if (!run.ok) return run.failure;
    const { result } = run;
    const columns = columnNames(result);
    const recentSinceIso = resetPastRecentSince(now).toISOString();

    const at = (name: string) => columns.indexOf(name);
    const freshness: Record<string, unknown> = {};
    const resetPastCol = at("reset_past_rows");
    const resetPastRecentCol = at("reset_past_rows_7d");
    const senderInferredCol = at("sender_inferred_rows");
    const senderInferredRecentCol = at("sender_inferred_rows_7d");
    const unknownSdkCol = at("unknown_sdk_rows");
    const unknownSdkRecentCol = at("unknown_sdk_rows_7d");
    let resetPastRows: number | null = null;
    let resetPastRows7d: number | null = null;
    let senderInferredRows: number | null = null;
    let senderInferredRows7d: number | null = null;
    let unknownSdkRows: number | null = null;
    let unknownSdkRows7d: number | null = null;
    const approxRows: Record<string, number | null> = {};

    for (const row of result.rows) {
      const table = String(row[at("table_name")]);
      const latest = parseEngineTimestamp(row[at("latest_ingest_ts")]);
      freshness[table] = {
        ingest_lag_seconds:
          latest === null
            ? null
            : Math.max(0, Math.round((now.getTime() - latest.getTime()) / 1000)),
      };
      approxRows[table] = parseRowCount(row[at("approx_rows")]);
      if (table === EVENTS_TABLE) {
        if (resetPastCol >= 0) resetPastRows = parseRowCount(row[resetPastCol]);
        if (resetPastRecentCol >= 0) resetPastRows7d = parseRowCount(row[resetPastRecentCol]);
        if (senderInferredCol >= 0) senderInferredRows = parseRowCount(row[senderInferredCol]);
        if (senderInferredRecentCol >= 0) {
          senderInferredRows7d = parseRowCount(row[senderInferredRecentCol]);
        }
        if (unknownSdkCol >= 0) unknownSdkRows = parseRowCount(row[unknownSdkCol]);
        if (unknownSdkRecentCol >= 0) unknownSdkRows7d = parseRowCount(row[unknownSdkRecentCol]);
      }
    }

    // Both tables have zero rows in the retained range (for the selected project, if any).
    const noRetainedRows = approxRows[EVENTS_TABLE] === 0 && approxRows[EDGES_TABLE] === 0;

    const warnings: Issue[] = [...result.warnings];
    if ((resetPastRows ?? 0) > 0 || (resetPastRows7d ?? 0) > 0) {
      warnings.push({
        code: "reset_past_events_present",
        message:
          `${resetPastRows ?? 0} retained event row(s) (${resetPastRows7d ?? 0} in the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, since ${recentSinceIso}) ` +
          "have time_basis = 'reset_past' (events older than 30 days clamped to arrival time; original_at is preserved). " +
          "If this is an unintended historical replay, use `hapsu import posthog` for PostHog history or `hapsu import mixpanel` for Mixpanel history (Segment has no historical importer).",
      });
    }
    if ((senderInferredRows ?? 0) > 0 || (senderInferredRows7d ?? 0) > 0) {
      warnings.push({
        code: "sender_inferred_events_present",
        message:
          `${senderInferredRows ?? 0} retained event row(s) (${senderInferredRows7d ?? 0} in the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, since ${recentSinceIso}) ` +
          "have context.hapsu.sender_inferred = true (unlisted or absent sdk_name inferred as a mobile client from payload OS and device fields). " +
          "Inspect the breakdown via run_sql (GROUP BY source_protocol, sdk_name, platform) to verify these senders are genuine mobile clients.",
      });
    }
    if ((unknownSdkRows ?? 0) > 0 || (unknownSdkRows7d ?? 0) > 0) {
      warnings.push({
        code: "unknown_sdk_events_present",
        message:
          `${unknownSdkRows ?? 0} retained event row(s) (${unknownSdkRows7d ?? 0} in the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, since ${recentSinceIso}) ` +
          "carry an unlisted sdk_name (outside the built-in Segment, PostHog, Mixpanel, and RevenueCat SDK allowlists). " +
          "Unlisted libraries without mobile device proof receive no request.cf Geo and emit no observed edges; inspect sdk_name values via run_sql (GROUP BY source_protocol, sdk_name, platform).",
      });
    }

    // A project is in effect and neither table has a row in the retained range (#334).
    if (project !== undefined && noRetainedRows) {
      warnings.push(unknownProjectWarning(input, project));
    }

    const quarantine = quarantineResult.status;
    if (quarantineResult.errorWarning) {
      warnings.push(quarantineResult.errorWarning);
    } else if (quarantine.available && (quarantine.quarantined_total ?? 0) > 0) {
      const topReasons = Object.entries(quarantine.by_reason)
        .slice(0, 5)
        .map(([reason, count]) => `${reason}=${count}`)
        .join(", ");
      warnings.push({
        code: "quarantined_events_present",
        message:
          `${quarantine.quarantined_total} event(s) were quarantined in the last ${quarantine.retention_days} UTC days ` +
          `(${quarantine.recent_7d_quarantined ?? 0} in the ${quarantine.recent_window_days} UTC calendar days including today, since ${quarantine.recent_since_day}; ` +
          `top reasons: ${topReasons}). ` +
          "Quarantined events are answered HTTP 200 by ingest and not stored in Basin; inspect data.quarantine.by_reason and data.quarantine.by_day.",
      });
    }

    return success("get_status", {
      columns,
      rows: result.rows,
      data: {
        now: now.toISOString(),
        freshness,
        reset_past: {
          retained_rows: resetPastRows,
          recent_7d_rows: resetPastRows7d,
          recent_window_days: RESET_PAST_RECENT_DAYS,
          recent_since: recentSinceIso,
        },
        sender_inferred: {
          retained_rows: senderInferredRows,
          recent_7d_rows: senderInferredRows7d,
          recent_window_days: RESET_PAST_RECENT_DAYS,
          recent_since: recentSinceIso,
        },
        unknown_sdk: {
          retained_rows: unknownSdkRows,
          recent_7d_rows: unknownSdkRows7d,
          recent_window_days: RESET_PAST_RECENT_DAYS,
          recent_since: recentSinceIso,
        },
        quarantine,
        retention: {
          ttl_days: TTL_DAYS,
          cutoff: `${formatUtcMinute(new Date(now.getTime() - TTL_DAYS * DAY_MS))} UTC`,
          note: `Partitions older than ${TTL_DAYS} days by ${INGEST_TS} are dropped by a weekly job, so up to ${TTL_JOB_INTERVAL_DAYS} more days may still be visible.`,
        },
        expected_visibility_seconds: EXPECTED_VISIBILITY_SECONDS,
      },
      warnings,
      notes: [
        "approx_rows counts rows, including at-least-once duplicates; count events with COUNT(DISTINCT event_id).",
        "A NULL latest_ingest_ts means no rows in the retained range (for the selected project).",
        `reset_past_rows (and reset_past_rows_7d for the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, __ingest_ts >= ${recentSinceIso}) counts events older than 30 days whose occurred_at was clamped to received_at (original_at preserved).`,
        `sender_inferred_rows (and sender_inferred_rows_7d for the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, __ingest_ts >= ${recentSinceIso}) counts events with context.hapsu.sender_inferred = true (unlisted/absent sdk_name inferred as a mobile client from payload OS and device fields).`,
        `unknown_sdk_rows (and unknown_sdk_rows_7d for the ${RESET_PAST_RECENT_DAYS} UTC calendar days including today, __ingest_ts >= ${recentSinceIso}) counts events with a non-empty sdk_name outside the built-in per-protocol SDK allowlists (NULL sdk_name from direct HTTP calls or Mixpanel /engage and /groups is excluded).`,
        `data.quarantine reports per-reason and per-UTC-day quarantined and intentionally discarded ingest counts over the last ${quarantine.retention_days} UTC days (recent ${quarantine.recent_window_days}d since ${quarantine.recent_since_day}); quarantined events return HTTP 200 and are not stored in Basin.`,
        ...(noRetainedRows ? [ZERO_EVENTS_NOTE] : []),
      ],
      query: executedQuery(result),
    });
  },
});

async function readQuarantineStatus(
  ctx: ToolContext,
  project: string | undefined,
  now: Date,
): Promise<{ readonly status: QuarantineStatus; readonly errorWarning?: Issue }> {
  if (!ctx.quarantineStore) {
    return {
      status: unavailableQuarantineStatus(
        ctx.quarantineUnavailableReason ??
          "quarantine counter store is not configured in this environment",
        { now },
      ),
    };
  }
  try {
    const sinceDay = windowSinceDay(now, QUARANTINE_RETENTION_DAYS);
    const reply = await ctx.quarantineStore.query({
      ...(project !== undefined ? { project_id: project } : {}),
      since_day: sinceDay,
    });
    return {
      status: summarizeQuarantineRows(reply.rows, {
        now,
        retentionDays: reply.retention_days,
        recentWindowDays: QUARANTINE_RECENT_DAYS,
      }),
    };
  } catch (err) {
    const label =
      err instanceof Error && err.name === "QuarantineStoreTimeout"
        ? "timeout"
        : err instanceof Error && err.message === "malformed_reply"
          ? "malformed_reply"
          : err instanceof Error
            ? err.name
            : typeof err;
    const reason = `quarantine counter store read failed (${label})`;
    return {
      status: unavailableQuarantineStatus(reason, { now }),
      errorWarning: {
        code: "quarantine_counts_unavailable",
        message: `Quarantine and discarded event counters could not be read (${label}); quarantined events may be present.`,
      },
    };
  }
}

function parseRowCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/**
 * Engine timestamps arrive as strings without a zone (UTC by contract) or as epoch numbers.
 * Returns null for anything else rather than guessing.
 */
export function parseEngineTimestamp(value: unknown): Date | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Basin returns Iceberg timestamps as microseconds when numeric.
    const ms = value > 1e14 ? value / 1000 : value;
    return new Date(ms);
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const s = value.trim().replace(" ", "T");
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
  const d = new Date(hasZone ? s : `${s}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}
