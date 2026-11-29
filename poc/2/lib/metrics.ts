/**
 * Operational data for the report:
 *
 * - Worker CPU time per request, from the GraphQL Analytics API dataset
 *   `workersInvocationsAdaptive` (quantiles `cpuTimeP50` / `cpuTimeP99`, microseconds), one query
 *   per hour of the run. Needs an API token with **Account Analytics: Read**.
 * - Pipelines-side drops, from `pipelinesUserErrorsAdaptiveGroups` (count by `errorFamily` /
 *   `errorType`, e.g. deserialization / missing_field) and `pipelinesOperatorAdaptiveGroups`
 *   (`decodeErrors`, `recordsIn`), plus `pipelinesSinkAdaptiveGroups` (`recordsWritten`).
 *   Same token permission. Day 0 got an empty list from a token without it.
 * - The Worker's own `ingest.request` / `ingest.send` log lines and per-request `cpuTime`, from
 *   `wrangler tail --format json` captured during the run (tail.jsonl). Tail needs
 *   **Workers Tail: Read**; under heavy load tail may sample, so the report states its coverage.
 */

import { readFileSync } from "node:fs";

// --- tail capture ------------------------------------------------------------------------------

/** Splits a stream of concatenated (possibly pretty-printed) JSON objects. */
export function splitJsonObjects(text: string): unknown[] {
  const out: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = depth > 0;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          out.push(JSON.parse(text.slice(start, i + 1)));
        } catch {
          // A torn object at a restart: skipped.
        }
        start = -1;
      }
    }
  }
  return out;
}

interface TailItem {
  eventTimestamp?: number;
  cpuTime?: number;
  wallTime?: number;
  outcome?: string;
  event?: { request?: { url?: string }; response?: { status?: number } };
  logs?: { message?: unknown[] }[];
}

export interface TailSummary {
  readonly available: boolean;
  readonly items: number;
  readonly byStatus: Record<string, number>;
  readonly requestLines: number;
  readonly sendLines: number;
  readonly outcomes: Record<string, number>;
  /** Adapter rejections (`ingest.request.rejected`) on 200 answers, by reason. */
  readonly rejectedOn200: Record<string, number>;
  readonly rejectedOn200Total: number;
  /** Send-layer quarantine (`ingest.send.*.quarantined`), all reasons. */
  readonly quarantinedTotal: number;
  readonly sentRows: { readonly events: number; readonly identityEdges: number };
  readonly sendOutcomes: Record<string, number>;
  /** CPU ms per request from tail items that carry `cpuTime`. */
  readonly cpuMs: Quantiles | null;
  readonly cpuMsByHour: { readonly hour: string; readonly q: Quantiles }[];
}

export interface Quantiles {
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

export function quantiles(values: readonly number[]): Quantiles | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))] as number;
  return {
    n: s.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: s[s.length - 1] as number,
  };
}

function add(map: Record<string, number>, key: string, n = 1): void {
  map[key] = (map[key] ?? 0) + n;
}

function sumCounts(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  return Object.values(value as Record<string, unknown>).reduce<number>(
    (s, v) => s + (typeof v === "number" ? v : 0),
    0,
  );
}

/** Aggregates tail items for one project (lines of other projects are ignored). */
export function summarizeTail(items: readonly unknown[], projectId: string): TailSummary {
  const byStatus: Record<string, number> = {};
  const outcomes: Record<string, number> = {};
  const rejectedOn200: Record<string, number> = {};
  const sendOutcomes: Record<string, number> = {};
  let requestLines = 0;
  let sendLines = 0;
  let quarantinedTotal = 0;
  let sentEvents = 0;
  let sentEdges = 0;
  const cpu: number[] = [];
  const cpuHours = new Map<string, number[]>();
  for (const raw of items) {
    const item = raw as TailItem;
    const status = item.event?.response?.status;
    add(byStatus, status === undefined ? "none" : String(status));
    if (typeof item.cpuTime === "number") {
      cpu.push(item.cpuTime);
      const hour = new Date(item.eventTimestamp ?? 0).toISOString().slice(0, 13);
      const list = cpuHours.get(hour) ?? [];
      list.push(item.cpuTime);
      cpuHours.set(hour, list);
    }
    for (const log of item.logs ?? []) {
      for (const m of log.message ?? []) {
        if (!m || typeof m !== "object") continue;
        const rec = m as Record<string, unknown>;
        if (rec.project_id !== undefined && rec.project_id !== projectId) continue;
        if (rec.msg === "ingest.request") {
          requestLines++;
          add(outcomes, String(rec.outcome));
          if (rec.status === 200 && rec.rejected && typeof rec.rejected === "object") {
            for (const [k, v] of Object.entries(rec.rejected as Record<string, unknown>)) {
              if (typeof v === "number") add(rejectedOn200, k, v);
            }
          }
        } else if (rec.msg === "ingest.send") {
          sendLines++;
          add(sendOutcomes, String(rec.outcome));
          const ev = rec.events as Record<string, unknown> | undefined;
          const ed = rec.identity_edges as Record<string, unknown> | undefined;
          sentEvents += typeof ev?.sent_rows === "number" ? ev.sent_rows : 0;
          sentEdges += typeof ed?.sent_rows === "number" ? ed.sent_rows : 0;
          quarantinedTotal += sumCounts(ev?.quarantined) + sumCounts(ed?.quarantined);
        }
      }
    }
  }
  return {
    available: items.length > 0,
    items: items.length,
    byStatus,
    requestLines,
    sendLines,
    outcomes,
    rejectedOn200,
    rejectedOn200Total: Object.values(rejectedOn200).reduce((a, b) => a + b, 0),
    quarantinedTotal,
    sentRows: { events: sentEvents, identityEdges: sentEdges },
    sendOutcomes,
    cpuMs: quantiles(cpu),
    cpuMsByHour: [...cpuHours.entries()]
      .sort()
      .map(([hour, v]) => ({ hour, q: quantiles(v) as Quantiles })),
  };
}

export function readTail(path: string, projectId: string): TailSummary {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    // No capture.
  }
  return summarizeTail(splitJsonObjects(text), projectId);
}

// --- GraphQL Analytics -------------------------------------------------------------------------

const GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";

export interface GraphqlConfig {
  readonly accountId: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
}

async function graphql(
  cfg: GraphqlConfig,
  query: string,
  variables: Record<string, unknown>,
): Promise<{ data: unknown; errors: string[] }> {
  const f = cfg.fetch ?? fetch;
  const res = await f(GRAPHQL, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let body: { data?: unknown; errors?: { message?: string }[] } = {};
  try {
    body = JSON.parse(text);
  } catch {
    return { data: null, errors: [`HTTP ${res.status}: not JSON`] };
  }
  const errors = (body.errors ?? []).map((e) => String(e.message ?? "error"));
  if (!res.ok && errors.length === 0) errors.push(`HTTP ${res.status}`);
  const scrub = (s: string) =>
    s.split(cfg.accountId).join("[account]").split(cfg.token).join("[token]");
  return { data: body.data ?? null, errors: errors.map(scrub) };
}

function accountNode(data: unknown, field: string): Record<string, unknown>[] {
  const accounts = (data as { viewer?: { accounts?: Record<string, unknown>[] } } | null)?.viewer
    ?.accounts;
  const list = accounts?.[0]?.[field];
  return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
}

function hours(startMs: number, endMs: number): [number, number][] {
  const out: [number, number][] = [];
  for (let t = startMs; t < endMs; t += 3_600_000) out.push([t, Math.min(t + 3_600_000, endMs)]);
  return out;
}

export interface CpuHour {
  readonly start: string;
  readonly requests: number;
  readonly errors: number;
  /** Milliseconds (the dataset reports microseconds). */
  readonly cpuP50Ms: number | null;
  readonly cpuP99Ms: number | null;
}

export interface WorkerMetrics {
  readonly available: boolean;
  readonly errors: string[];
  readonly hours: CpuHour[];
}

const WORKERS_QUERY = `query ($accountTag: string!, $start: Time!, $end: Time!, $script: string!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    workersInvocationsAdaptive(limit: 100, filter: { scriptName: $script, datetime_geq: $start, datetime_leq: $end }) {
      dimensions { scriptName }
      sum { requests errors subrequests }
      quantiles { cpuTimeP50 cpuTimeP99 }
    }
  } }
}`;

export async function workerMetrics(
  cfg: GraphqlConfig,
  script: string,
  startMs: number,
  endMs: number,
): Promise<WorkerMetrics> {
  const out: CpuHour[] = [];
  const errors: string[] = [];
  for (const [a, b] of hours(startMs, endMs)) {
    const r = await graphql(cfg, WORKERS_QUERY, {
      accountTag: cfg.accountId,
      start: new Date(a).toISOString(),
      end: new Date(b).toISOString(),
      script,
    });
    if (r.errors.length > 0) {
      errors.push(...r.errors);
      continue;
    }
    const rows = accountNode(r.data, "workersInvocationsAdaptive");
    let requests = 0;
    let errs = 0;
    let p50: number | null = null;
    let p99: number | null = null;
    for (const row of rows) {
      const sum = row.sum as Record<string, number> | undefined;
      const q = row.quantiles as Record<string, number> | undefined;
      requests += sum?.requests ?? 0;
      errs += sum?.errors ?? 0;
      // One row per script (status is not a dimension here), so the quantiles are the hour's.
      if (typeof q?.cpuTimeP50 === "number") p50 = q.cpuTimeP50 / 1000;
      if (typeof q?.cpuTimeP99 === "number") p99 = q.cpuTimeP99 / 1000;
    }
    out.push({
      start: new Date(a).toISOString(),
      requests,
      errors: errs,
      cpuP50Ms: p50,
      cpuP99Ms: p99,
    });
  }
  return {
    available: out.some((h) => h.requests > 0),
    errors: [...new Set(errors)].slice(0, 5),
    hours: out,
  };
}

export interface PipelineMetrics {
  readonly available: boolean;
  readonly errors: string[];
  /** Dropped events by `errorFamily/errorType`. */
  readonly userErrors: Record<string, number>;
  readonly userErrorsTotal: number;
  readonly decodeErrors: number;
  readonly recordsIn: number;
  readonly recordsWritten: number;
  readonly uncompressedBytesWritten: number;
  readonly pipelines: string[];
}

/**
 * Filters are written inline (GraphQL literals) rather than as variables, so the query does not
 * depend on the names of the generated filter input types. Values are validated first.
 */
function pipelinesQuery(startIso: string, endIso: string, pipelineIds: readonly string[]): string {
  for (const v of [startIso, endIso, ...pipelineIds]) {
    if (!/^[A-Za-z0-9:.-]+$/.test(v)) throw new Error("unexpected GraphQL filter value");
  }
  const ids =
    pipelineIds.length > 0
      ? `, pipelineId_in: [${pipelineIds.map((i) => `"${i}"`).join(", ")}]`
      : "";
  const time = `datetime_geq: "${startIso}", datetime_leq: "${endIso}"${ids}`;
  return `query ($accountTag: string!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    pipelinesUserErrorsAdaptiveGroups(limit: 100, filter: { ${time} }) {
      count
      dimensions { pipelineId errorFamily errorType }
    }
    pipelinesOperatorAdaptiveGroups(limit: 100, filter: { ${time}, streamId_neq: "" }) {
      sum { recordsIn bytesIn decodeErrors }
      dimensions { pipelineId }
    }
    pipelinesSinkAdaptiveGroups(limit: 100, filter: { ${time} }) {
      sum { recordsWritten bytesWritten uncompressedBytesWritten }
      dimensions { pipelineId }
    }
  } }
}`;
}

export async function pipelineMetrics(
  cfg: GraphqlConfig,
  pipelineIds: readonly string[],
  startMs: number,
  endMs: number,
): Promise<PipelineMetrics> {
  const userErrors: Record<string, number> = {};
  const errors: string[] = [];
  const pipelines = new Set<string>();
  let decodeErrors = 0;
  let recordsIn = 0;
  let recordsWritten = 0;
  let uncompressed = 0;
  let answered = 0;
  for (const [a, b] of hours(startMs, endMs)) {
    const r = await graphql(
      cfg,
      pipelinesQuery(new Date(a).toISOString(), new Date(b).toISOString(), pipelineIds),
      { accountTag: cfg.accountId },
    );
    if (r.errors.length > 0) {
      errors.push(...r.errors);
      continue;
    }
    answered++;
    for (const row of accountNode(r.data, "pipelinesUserErrorsAdaptiveGroups")) {
      const d = row.dimensions as Record<string, string>;
      pipelines.add(d.pipelineId ?? "?");
      add(userErrors, `${d.errorFamily}/${d.errorType}`, Number(row.count ?? 0));
    }
    for (const row of accountNode(r.data, "pipelinesOperatorAdaptiveGroups")) {
      const s = row.sum as Record<string, number>;
      pipelines.add((row.dimensions as Record<string, string>).pipelineId ?? "?");
      decodeErrors += s.decodeErrors ?? 0;
      recordsIn += s.recordsIn ?? 0;
    }
    for (const row of accountNode(r.data, "pipelinesSinkAdaptiveGroups")) {
      const s = row.sum as Record<string, number>;
      recordsWritten += s.recordsWritten ?? 0;
      uncompressed += s.uncompressedBytesWritten ?? 0;
    }
  }
  return {
    // Empty answers are what Day 0 saw without the permission: not proof of zero drops.
    available: answered > 0 && recordsIn > 0,
    errors: [...new Set(errors)].slice(0, 5),
    userErrors,
    userErrorsTotal: Object.values(userErrors).reduce((x, y) => x + y, 0),
    decodeErrors,
    recordsIn,
    recordsWritten,
    uncompressedBytesWritten: uncompressed,
    pipelines: [...pipelines],
  };
}
