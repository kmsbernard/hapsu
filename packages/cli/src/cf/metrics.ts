/**
 * Basin Pipelines drop metrics from Cloudflare's GraphQL Analytics API.
 *
 * Datasets documented at https://developers.cloudflare.com/basin-pipelines/observability/metrics/:
 *   - `pipelinesUserErrorsAdaptiveGroups` (`count`, `dimensions { errorFamily, errorType }`)
 *   - `pipelinesOperatorAdaptiveGroups` (`sum { bytesIn, recordsIn, decodeErrors }`, `streamId_neq: ""`)
 *
 * Requires an API token with **Account > Account Analytics > Read**
 * (https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/).
 *
 * NOTE: Response parsing is pinned to Cloudflare's documented response shape and has not yet
 * been verified against a live account with `Account Analytics: Read`.
 */

import { fetchWithRetry, NetworkRetryError, type RetryDeps } from "../net.ts";
import { CF_API, type PipelineResource } from "./api.ts";
import { TABLES, type Table } from "./naming.ts";

export const CF_GRAPHQL = `${CF_API}/graphql`;

/** Matches the Cloudflare dashboard's default window for Pipelines metrics. */
export const DEFAULT_METRICS_HOURS = 24;

/** Adaptive GraphQL datasets retain at least 31 days; cap CLI lookback at 30 days. */
export const MAX_METRICS_HOURS = 720;

// Group over the whole window: selecting date would turn 4 types over 30 days into 120
// groups and silently lose the bottom 20 at limit 100. Surface any future type-limit overflow.
export const PIPELINE_DROPS_QUERY = `query PipelineDrops(
  $accountTag: String!
  $pipelineId: String!
  $datetimeStart: Time!
  $datetimeEnd: Time!
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      pipelinesOperatorAdaptiveGroups(
        limit: 10000
        filter: {
          pipelineId: $pipelineId
          streamId_neq: ""
          datetime_geq: $datetimeStart
          datetime_leq: $datetimeEnd
        }
      ) {
        sum {
          bytesIn
          recordsIn
          decodeErrors
        }
      }
      pipelinesUserErrorsAdaptiveGroups(
        limit: 100
        filter: {
          pipelineId: $pipelineId
          datetime_geq: $datetimeStart
          datetime_leq: $datetimeEnd
        }
        orderBy: [count_DESC]
      ) {
        count
        dimensions {
          errorFamily
          errorType
        }
      }
    }
  }
}`;

export interface PipelineDropMetrics {
  readonly pipelineId: string;
  readonly available: boolean;
  /** True if the error breakdown reached the query limit; counts may be incomplete. */
  readonly truncated?: boolean;
  /** Total dropped events from `pipelinesUserErrorsAdaptiveGroups.count`. */
  readonly dropped: number;
  /** Total decode errors from `pipelinesOperatorAdaptiveGroups.sum.decodeErrors`. */
  readonly decodeErrors: number;
  /** Total records read from streams (`pipelinesOperatorAdaptiveGroups.sum.recordsIn`). */
  readonly recordsIn: number;
  /** Dropped events grouped by `${errorFamily}/${errorType}` across the window. */
  readonly byError: Record<string, number>;
  readonly error?: string;
}

export interface InstanceDropMetrics {
  readonly windowHours: number;
  readonly start: string;
  readonly end: string;
  readonly available: boolean;
  readonly pipelines: Partial<Record<Table, PipelineDropMetrics>>;
  readonly reason?: string;
}

interface GraphqlBody {
  data?: {
    viewer?: {
      accounts?: {
        pipelinesOperatorAdaptiveGroups?: {
          sum?: { bytesIn?: number; recordsIn?: number; decodeErrors?: number };
        }[];
        pipelinesUserErrorsAdaptiveGroups?: {
          count?: number;
          dimensions?: { date?: string; errorFamily?: string; errorType?: string };
        }[];
      }[];
    };
  } | null;
  errors?: { message?: string }[] | null;
}

function scrub(text: string, token: string, accountId: string): string {
  let out = text;
  if (token.length >= 8) out = out.split(token).join("<analytics>");
  if (accountId.length >= 8) out = out.split(accountId).join("<account>");
  return out;
}

async function queryPipeline(options: {
  accountId: string;
  token: string;
  pipelineId: string;
  start: string;
  end: string;
  fetchImpl: typeof fetch;
  retry?: RetryDeps;
}): Promise<PipelineDropMetrics> {
  const { accountId, token, pipelineId, start, end, fetchImpl } = options;
  const unavailable = (error: string): PipelineDropMetrics => ({
    pipelineId,
    available: false,
    dropped: 0,
    decodeErrors: 0,
    recordsIn: 0,
    byError: {},
    error: scrub(error, token, accountId),
  });

  const serialized = JSON.stringify({
    query: PIPELINE_DROPS_QUERY,
    variables: {
      accountTag: accountId,
      pipelineId,
      datetimeStart: start,
      datetimeEnd: end,
    },
  });
  let res: Response;
  try {
    const result = await fetchWithRetry(
      (signal) =>
        fetchImpl(CF_GRAPHQL, {
          signal,
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: serialized,
        }),
      {
        // Read-only GraphQL query: safe to retry on transient network/429/5xx failures.
        idempotent: true,
        secrets: [token, accountId],
        ...(options.retry ?? {}),
      },
    );
    res = result.response;
  } catch (err) {
    return unavailable(
      err instanceof NetworkRetryError
        ? err.message
        : err instanceof Error
          ? err.message
          : "network error",
    );
  }

  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    return unavailable(err instanceof Error ? err.message : "response body failed");
  }
  let body: GraphqlBody | null = null;
  try {
    body = text ? (JSON.parse(text) as GraphqlBody) : null;
  } catch {
    body = null;
  }

  if (res.status === 401 || res.status === 403) {
    return unavailable(`HTTP ${res.status} (Account > Account Analytics > Read required)`);
  }
  const gqlErrors = (body?.errors ?? [])
    .map((e) => e.message?.trim())
    .filter((m): m is string => Boolean(m));
  if (gqlErrors.length > 0) {
    return unavailable(gqlErrors.join("; "));
  }
  if (!res.ok) {
    return unavailable(`HTTP ${res.status}`);
  }

  const accounts = body?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) {
    // A token without Account Analytics: Read can get an empty accounts list on HTTP 200.
    // Never mistake that for zero drops.
    return unavailable(
      "no analytics access for account (Account > Account Analytics > Read required)",
    );
  }

  const account = accounts[0] ?? {};
  let recordsIn = 0;
  let decodeErrors = 0;
  for (const row of account.pipelinesOperatorAdaptiveGroups ?? []) {
    recordsIn += Number(row.sum?.recordsIn ?? 0);
    decodeErrors += Number(row.sum?.decodeErrors ?? 0);
  }

  let dropped = 0;
  const byError: Record<string, number> = {};
  for (const row of account.pipelinesUserErrorsAdaptiveGroups ?? []) {
    const count = Number(row.count ?? 0);
    if (count <= 0) continue;
    dropped += count;
    const family = row.dimensions?.errorFamily ?? "unknown";
    const type = row.dimensions?.errorType ?? "unknown";
    const key = `${family}/${type}`;
    byError[key] = (byError[key] ?? 0) + count;
  }

  const truncated = (account.pipelinesUserErrorsAdaptiveGroups?.length ?? 0) >= 100;
  return { pipelineId, available: true, truncated, dropped, decodeErrors, recordsIn, byError };
}

export async function fetchPipelineDrops(options: {
  accountId: string;
  token: string;
  pipelines: Partial<Record<Table, PipelineResource>>;
  now: Date;
  hours?: number;
  fetchImpl: typeof fetch;
  retry?: RetryDeps;
}): Promise<InstanceDropMetrics | null> {
  const entries = TABLES.flatMap((t) => {
    const p = options.pipelines[t];
    return p ? [[t, p] as const] : [];
  });
  if (entries.length === 0) return null;

  const windowHours = options.hours ?? DEFAULT_METRICS_HOURS;
  const end = options.now.toISOString();
  const start = new Date(options.now.getTime() - windowHours * 3_600_000).toISOString();

  const settled = await Promise.all(
    entries.map(
      async ([table, p]) =>
        [
          table,
          await queryPipeline({
            accountId: options.accountId,
            token: options.token,
            pipelineId: p.id,
            start,
            end,
            fetchImpl: options.fetchImpl,
            ...(options.retry ? { retry: options.retry } : {}),
          }),
        ] as const,
    ),
  );

  const pipelines: Partial<Record<Table, PipelineDropMetrics>> = {};
  const errors: string[] = [];
  let availableCount = 0;
  for (const [table, m] of settled) {
    pipelines[table] = m;
    if (m.available) availableCount += 1;
    else if (m.error) errors.push(m.error);
  }

  const available = availableCount === entries.length;
  const uniqueErrors = [...new Set(errors)];
  return {
    windowHours,
    start,
    end,
    available,
    pipelines,
    ...(uniqueErrors.length > 0 ? { reason: uniqueErrors.join("; ") } : {}),
  };
}

/** The adaptive datasets are sampled: an instance that stored 27 rows has read `records_in 0`. */
export const SAMPLED_COUNTS_NOTE =
  "Note: Cloudflare Pipelines counts are sampled estimates and may read 0 at low volume; a 0 here does not mean events were lost.";

/** Summary for `hapsu status`: one line, plus the sampling note when any count is shown. */
export function formatPipelineDrops(metrics: InstanceDropMetrics): string {
  const prefix = `Pipeline drops (${metrics.windowHours}h):`;
  const parts: string[] = [];
  for (const table of TABLES) {
    const m = metrics.pipelines[table];
    if (!m) continue;
    if (!m.available) {
      parts.push(`${table} unavailable`);
      continue;
    }
    const breakdown = Object.entries(m.byError)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    const stats = `records_in ${m.recordsIn}, decode_errors ${m.decodeErrors}${m.truncated ? "; truncated, counts are lower bounds" : ""}`;
    parts.push(
      breakdown
        ? `${table} ${m.dropped} (${breakdown}; ${stats})`
        : `${table} ${m.dropped} (${stats})`,
    );
  }
  if (!metrics.available) {
    const detail = metrics.reason ? ` (${metrics.reason})` : "";
    const anyAvailable = Object.values(metrics.pipelines).some((m) => m?.available);
    if (!anyAvailable) {
      return `${prefix} unavailable${detail}; set HAPSU_ANALYTICS_TOKEN or grant Account > Account Analytics > Read`;
    }
    return `${prefix} ${parts.join("; ")}${detail}\n${SAMPLED_COUNTS_NOTE}`;
  }
  return `${prefix} ${parts.join("; ")}\n${SAMPLED_COUNTS_NOTE}`;
}

/** JSON shape for `hapsu status --json` (snake_case, matching status.ts). */
export function pipelineDropsJson(
  metrics: InstanceDropMetrics | null,
): Record<string, unknown> | null {
  if (!metrics) return null;
  const pipelines: Record<string, unknown> = {};
  for (const table of TABLES) {
    const m = metrics.pipelines[table];
    if (!m) continue;
    pipelines[table] = {
      pipeline_id: m.pipelineId,
      available: m.available,
      dropped: m.available ? m.dropped : null,
      decode_errors: m.available ? m.decodeErrors : null,
      records_in: m.available ? m.recordsIn : null,
      truncated: m.truncated ?? false,
      by_error: m.byError,
      ...(m.error !== undefined ? { error: m.error } : {}),
    };
  }
  return {
    window_hours: metrics.windowHours,
    start: metrics.start,
    end: metrics.end,
    available: metrics.available,
    pipelines,
    ...(metrics.reason !== undefined ? { reason: metrics.reason } : {}),
  };
}
