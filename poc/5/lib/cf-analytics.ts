import { BasinSqlClient } from "../../../apps/mcp/src/sql/basin.ts";
import type { ScanMetrics } from "../../../apps/mcp/src/sql/engine.ts";
import { guardSql } from "../../../apps/mcp/src/sql/guard.ts";
import type { DailyAnalyticsSnapshot } from "./types.ts";

export const CF_API_BASE = "https://api.cloudflare.com/client/v4";

export interface CfCredentials {
  readonly accountId: string;
  readonly apiToken: string;
  readonly sqlToken?: string;
}

export interface SqlQueryOutput {
  readonly rows: readonly Record<string, unknown>[];
  readonly metrics: ScanMetrics;
}

/**
 * Runs a read-only SQL query through Hapsu's own static SQL guard and BasinSqlClient.
 */
export async function runGuardedBasinSql(options: {
  accountId: string;
  bucket: string;
  token: string;
  sql: string;
  fetchImpl?: typeof fetch;
}): Promise<SqlQueryOutput> {
  const checked = guardSql(options.sql);
  if (!checked.ok) {
    throw new Error(
      `Static SQL guard rejected PoC 5 query: ${checked.errors.map((e) => e.code).join(", ")}`,
    );
  }
  const client = new BasinSqlClient({
    accountId: options.accountId,
    bucket: options.bucket,
    token: options.token,
    ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
  });
  const res = await client.query(checked.sql);
  if (!res.ok) {
    throw new Error(`Basin SQL error (${res.error.code}): ${res.error.message}`);
  }
  const columns = res.value.columns;
  const rows: Record<string, unknown>[] = res.value.rows.map((tuple) => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < columns.length; i++) {
      const col = columns[i];
      if (col) obj[col.name] = tuple[i];
    }
    return obj;
  });
  return { rows, metrics: res.value.metrics };
}

/** Format a UTC Date into Basin SQL TIMESTAMP literal. */
export function sqlTimestamp(date: Date): string {
  return `TIMESTAMP '${date.toISOString().replace("T", " ").replace("Z", "")}'`;
}

/** Safely quote an alphanumeric/hyphen/underscore literal for Basin SQL. */
export function sqlQuote(value: string): string {
  if (!/^[A-Za-z0-9_.:-]+$/.test(value)) {
    throw new Error(`Refusing to interpolate unsafe SQL literal: ${value}`);
  }
  return `'${value}'`;
}

async function graphqlQuery<T>(options: {
  apiToken: string;
  query: string;
  variables: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<{ data: T | null; errors: readonly string[] }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const res = await fetchFn(`${CF_API_BASE}/graphql`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ query: options.query, variables: options.variables }),
  });
  if (!res.ok) {
    return { data: null, errors: [`HTTP ${res.status}`] };
  }
  const parsed = (await res.json()) as {
    data?: T | null;
    errors?: Array<{ message?: string }> | null;
  };
  const errors = (parsed.errors ?? [])
    .map((e) => e.message ?? "unknown GraphQL error")
    .filter(Boolean);
  return { data: parsed.data ?? null, errors };
}

/** Lists Durable Object namespaces belonging to an instance (`<instance>-ingest`). */
export async function listInstanceDoNamespaces(options: {
  accountId: string;
  apiToken: string;
  instance: string;
  fetchImpl?: typeof fetch;
}): Promise<{ id: string; name: string; script: string; class: string }[]> {
  const fetchFn = options.fetchImpl ?? fetch;
  const res = await fetchFn(
    `${CF_API_BASE}/accounts/${options.accountId}/workers/durable_objects/namespaces?per_page=1000`,
    {
      headers: { authorization: `Bearer ${options.apiToken}` },
    },
  );
  if (!res.ok) {
    throw new Error(`Failed to list DO namespaces: HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    result?: Array<{ id?: string; name?: string; script?: string; class?: string }>;
  };
  return (body.result ?? [])
    .filter(
      (n) =>
        (n.name ?? "").startsWith(options.instance) ||
        (n.script ?? "").startsWith(options.instance),
    )
    .map((n) => ({
      id: n.id ?? "",
      name: n.name ?? "",
      script: n.script ?? "",
      class: n.class ?? "",
    }));
}

/** Lists Pipelines IDs for an instance (`<instance_underscore>_events_pipeline` & `identity_edges`). */
export async function findInstancePipelineIds(options: {
  accountId: string;
  apiToken: string;
  instance: string;
  fetchImpl?: typeof fetch;
}): Promise<{ eventsPipelineId: string | null; edgesPipelineId: string | null }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const res = await fetchFn(
    `${CF_API_BASE}/accounts/${options.accountId}/pipelines/v1/pipelines?per_page=100`,
    {
      headers: { authorization: `Bearer ${options.apiToken}` },
    },
  );
  if (!res.ok) {
    return { eventsPipelineId: null, edgesPipelineId: null };
  }
  const body = (await res.json()) as {
    result?: Array<{ id?: string; name?: string }>;
  };
  const prefix = options.instance.replaceAll("-", "_");
  let eventsPipelineId: string | null = null;
  let edgesPipelineId: string | null = null;
  for (const p of body.result ?? []) {
    if (p.name === `${prefix}_events_pipeline` && p.id) eventsPipelineId = p.id;
    if (p.name === `${prefix}_identity_edges_pipeline` && p.id) edgesPipelineId = p.id;
  }
  return { eventsPipelineId, edgesPipelineId };
}

const DO_INVOCATIONS_QUERY = `query DoInvocations($accountTag: String!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      durableObjectsInvocationsAdaptiveGroups(
        limit: 100
        filter: { datetime_geq: $start, datetime_leq: $end }
      ) {
        sum { requests }
        dimensions { namespaceId }
      }
    }
  }
}`;

export async function queryDoInvocations(options: {
  accountId: string;
  apiToken: string;
  namespaceId: string | null;
  startIso: string;
  endIso: string;
  fetchImpl?: typeof fetch;
}): Promise<number | null> {
  const res = await graphqlQuery<{
    viewer?: {
      accounts?: Array<{
        durableObjectsInvocationsAdaptiveGroups?: Array<{
          sum?: { requests?: number };
          dimensions?: { namespaceId?: string };
        }>;
      }>;
    };
  }>({
    apiToken: options.apiToken,
    query: DO_INVOCATIONS_QUERY,
    variables: {
      accountTag: options.accountId,
      start: options.startIso,
      end: options.endIso,
    },
    fetchImpl: options.fetchImpl,
  });
  if (res.errors.length > 0 || !res.data) return null;
  const groups = res.data.viewer?.accounts?.[0]?.durableObjectsInvocationsAdaptiveGroups ?? [];
  return groups
    .filter((g) => !options.namespaceId || g.dimensions?.namespaceId === options.namespaceId)
    .reduce((sum, g) => sum + (g.sum?.requests ?? 0), 0);
}

const WORKERS_INVOCATIONS_QUERY = `query WorkersInvocations($accountTag: String!, $scriptName: String!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(
        limit: 1000
        filter: { scriptName: $scriptName, datetime_geq: $start, datetime_leq: $end }
      ) {
        sum { requests errors }
      }
    }
  }
}`;

const PIPELINE_WINDOW_QUERY = `query PipelineWindow($accountTag: String!, $pipelineId: String!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      pipelinesOperatorAdaptiveGroups(
        limit: 10000
        filter: { pipelineId: $pipelineId, streamId_neq: "", datetime_geq: $start, datetime_leq: $end }
      ) {
        sum { bytesIn recordsIn decodeErrors }
      }
      pipelinesUserErrorsAdaptiveGroups(
        limit: 100
        filter: { pipelineId: $pipelineId, datetime_geq: $start, datetime_leq: $end }
      ) {
        count
      }
    }
  }
}`;

async function queryOnePipelineWindow(options: {
  accountId: string;
  apiToken: string;
  pipelineId: string | null;
  startIso: string;
  endIso: string;
  fetchImpl?: typeof fetch;
}): Promise<{
  bytesIn: number | null;
  recordsIn: number | null;
  decodeErrors: number | null;
  userErrors: number | null;
}> {
  if (!options.pipelineId) {
    return { bytesIn: null, recordsIn: null, decodeErrors: null, userErrors: null };
  }
  const res = await graphqlQuery<{
    viewer?: {
      accounts?: Array<{
        pipelinesOperatorAdaptiveGroups?: Array<{
          sum?: { bytesIn?: number; recordsIn?: number; decodeErrors?: number };
        }>;
        pipelinesUserErrorsAdaptiveGroups?: Array<{ count?: number }>;
      }>;
    };
  }>({
    apiToken: options.apiToken,
    query: PIPELINE_WINDOW_QUERY,
    variables: {
      accountTag: options.accountId,
      pipelineId: options.pipelineId,
      start: options.startIso,
      end: options.endIso,
    },
    fetchImpl: options.fetchImpl,
  });
  if (res.errors.length > 0 || !res.data) {
    return { bytesIn: null, recordsIn: null, decodeErrors: null, userErrors: null };
  }
  const acct = res.data.viewer?.accounts?.[0];
  const op = acct?.pipelinesOperatorAdaptiveGroups ?? [];
  const errs = acct?.pipelinesUserErrorsAdaptiveGroups ?? [];
  return {
    bytesIn: op.reduce((s, g) => s + (g.sum?.bytesIn ?? 0), 0),
    recordsIn: op.reduce((s, g) => s + (g.sum?.recordsIn ?? 0), 0),
    decodeErrors: op.reduce((s, g) => s + (g.sum?.decodeErrors ?? 0), 0),
    userErrors: errs.reduce((s, g) => s + (g.count ?? 0), 0),
  };
}

/**
 * Collects one UTC-day (or custom window) Cloudflare GraphQL Analytics snapshot covering
 * Workers requests/errors, WriteKeyQuota DO requests, and both Pipelines sets.
 */
export async function collectAnalyticsSnapshot(options: {
  accountId: string;
  apiToken: string;
  ingestScriptName: string;
  doNamespaceId: string | null;
  eventsPipelineId: string | null;
  edgesPipelineId: string | null;
  dateLabel: string;
  startIso: string;
  endIso: string;
  fetchImpl?: typeof fetch;
}): Promise<DailyAnalyticsSnapshot> {
  const [workersRes, doRequests, eventsPipe, edgesPipe] = await Promise.all([
    graphqlQuery<{
      viewer?: {
        accounts?: Array<{
          workersInvocationsAdaptive?: Array<{ sum?: { requests?: number; errors?: number } }>;
        }>;
      };
    }>({
      apiToken: options.apiToken,
      query: WORKERS_INVOCATIONS_QUERY,
      variables: {
        accountTag: options.accountId,
        scriptName: options.ingestScriptName,
        start: options.startIso,
        end: options.endIso,
      },
      fetchImpl: options.fetchImpl,
    }),
    queryDoInvocations({
      accountId: options.accountId,
      apiToken: options.apiToken,
      namespaceId: options.doNamespaceId,
      startIso: options.startIso,
      endIso: options.endIso,
      fetchImpl: options.fetchImpl,
    }),
    queryOnePipelineWindow({
      accountId: options.accountId,
      apiToken: options.apiToken,
      pipelineId: options.eventsPipelineId,
      startIso: options.startIso,
      endIso: options.endIso,
      fetchImpl: options.fetchImpl,
    }),
    queryOnePipelineWindow({
      accountId: options.accountId,
      apiToken: options.apiToken,
      pipelineId: options.edgesPipelineId,
      startIso: options.startIso,
      endIso: options.endIso,
      fetchImpl: options.fetchImpl,
    }),
  ]);

  let workersRequests: number | null = null;
  let workersErrors: number | null = null;
  if (workersRes.errors.length === 0 && workersRes.data) {
    const groups = workersRes.data.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? [];
    workersRequests = groups.reduce((s, g) => s + (g.sum?.requests ?? 0), 0);
    workersErrors = groups.reduce((s, g) => s + (g.sum?.errors ?? 0), 0);
  }

  return {
    date: options.dateLabel,
    start_iso: options.startIso,
    end_iso: options.endIso,
    workers_requests: workersRequests,
    workers_errors: workersErrors,
    do_requests: doRequests,
    pipelines_events_bytes_in: eventsPipe.bytesIn,
    pipelines_events_records_in: eventsPipe.recordsIn,
    pipelines_events_decode_errors: eventsPipe.decodeErrors,
    pipelines_events_user_errors: eventsPipe.userErrors,
    pipelines_edges_bytes_in: edgesPipe.bytesIn,
    pipelines_edges_records_in: edgesPipe.recordsIn,
    pipelines_edges_decode_errors: edgesPipe.decodeErrors,
    pipelines_edges_user_errors: edgesPipe.userErrors,
  };
}
