import type { Pipeline, PipelineRecord } from "cloudflare:pipelines";
import type { EventsRow, IdentityEdgesRow, TableName } from "@hapsu/schema";
import type { Env } from "../env.ts";
import { chunkBySize } from "./chunk.ts";
import {
  EDGE_DROP_REASONS,
  type EdgeDropReason,
  edgeDiscardReason,
  observedEdgeCache,
  observedEdgeKey,
} from "./edges.ts";
import { DEFAULT_MAX_OUTPUT_BYTES, resolveLimits, type SendLimits } from "./limits.ts";
import type { LruSet } from "./lru.ts";
import { checkRow, QUARANTINE_REASONS, type QuarantineReason } from "./validate.ts";

export interface Streams {
  events: Pipeline;
  identityEdges: Pipeline;
}

export function streamsFromEnv(env: Env): Streams {
  return { events: env.EVENTS_STREAM, identityEdges: env.IDENTITY_EDGES_STREAM };
}

export interface SendRowsInput {
  /** Normalized rows in request order. */
  events: readonly EventsRow[];
  /** Normalized edges in request order. */
  identityEdges: readonly IdentityEdgesRow[];
  /** Parent index in events for each edge; never inferred from possibly duplicated event IDs. */
  identityEdgeEventIndices: readonly number[];
}

export interface SendRowsOptions {
  limits?: Partial<SendLimits>;
  /** Serialized valid rows per request, plus `maxRowBytes` for each event over that limit. */
  maxOutputBytes?: number;
  /** Cache for `observed` edge suppression; defaults to the per-isolate cache, `null` disables. */
  observedEdgeCache?: LruSet | null;
  /** Extra fields for the log line. Never pass write keys here. */
  logContext?: { project_id?: string; route?: string };
}

export interface QuarantinedRow {
  stream: TableName;
  /** Index into the input array of that stream. */
  index: number;
  reason: QuarantineReason;
  /** Field names and issue codes only, no values. */
  detail: string;
}

export interface DroppedEdge {
  /** Index into `identityEdges`. */
  index: number;
  reason: EdgeDropReason;
}

export interface SendFailure {
  /** `name: message` of the error `send()` threw, truncated. */
  error: string;
  /** Whether the client should retry the request (HTTP 503 rather than 200). */
  retryable: boolean;
}

export interface StreamReport {
  /** Input indices of rows whose `send()` resolved. */
  sent: number[];
  /** Input indices of valid rows not sent: their chunk failed, a later chunk, or skipped. */
  unsent: number[];
  bytesSent: number;
  chunksSent: number;
  chunksTotal: number;
  failure: SendFailure | null;
  /** True when the stream was not attempted because the events send failed. */
  skipped: boolean;
}

export interface SendRowsResult {
  /**
   * False only when an events `send()` failed. Quarantined rows and edge failures leave it
   * true: the HTTP layer answers 200 (brief 6.2 rule 2) and the operator sees the log line.
   */
  ok: boolean;
  /** Meaningful when `ok` is false: answer 503 so the SDK retries the whole batch. */
  retryable: boolean;
  events: StreamReport;
  identityEdges: StreamReport;
  quarantined: QuarantinedRow[];
  droppedEdges: DroppedEdge[];
  /** The record that was logged. */
  log: SendLogRecord;
  timings_ms: { events_send: number; edges_send: number };
}

export type SendOutcome = "ok" | "events_failed" | "edges_failed";

interface StreamLog {
  received: number;
  sent_rows: number;
  sent_bytes: number;
  sent_chunks: number;
  unsent_rows: number;
  quarantined: Record<QuarantineReason, number>;
  error: string | null;
}

/**
 * The per-request log line. Versioned by `v`: rename or remove a field only with a new `v`.
 * Holds counts only, never row values or keys.
 */
export interface SendLogRecord {
  msg: "ingest.send";
  v: 1;
  outcome: SendOutcome;
  project_id?: string;
  route?: string;
  events: StreamLog;
  identity_edges: StreamLog & { dropped: Record<EdgeDropReason, number> };
}

interface Prepared<Row> {
  index: number;
  row: Row;
  bytes: number;
}

const MAX_ERROR_LENGTH = 200;

function describeError(error: unknown): string {
  const text =
    error instanceof Error ? `${error.name}: ${error.message}` : `non-error: ${typeof error}`;
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}

function emptyReport(): StreamReport {
  return {
    sent: [],
    unsent: [],
    bytesSent: 0,
    chunksSent: 0,
    chunksTotal: 0,
    failure: null,
    skipped: false,
  };
}

function zeroCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
}

/**
 * Sends prepared rows in size-bounded chunks, in order, stopping at the first failure.
 * `onChunkSent` runs after each chunk's `send()` resolves.
 */
async function sendChunks<Row>(
  stream: Pipeline,
  rows: readonly Prepared<Row>[],
  maxSendBytes: number,
  onChunkSent?: (chunk: readonly Prepared<Row>[]) => void,
): Promise<StreamReport> {
  const report = emptyReport();
  const chunks = chunkBySize(rows, maxSendBytes);
  report.chunksTotal = chunks.length;
  for (const [i, chunk] of chunks.entries()) {
    try {
      // Generated row interfaces lack an index signature; the rows are plain JSON objects.
      await stream.send(chunk.map((p) => p.row) as unknown as PipelineRecord[]);
    } catch (error) {
      // Rows were validated against the stream schema, so a failure is the platform's.
      // Retrying is the safe answer: a 4xx makes the SDK drop good events (brief 6.2 rule 2).
      report.failure = { error: describeError(error), retryable: true };
      for (const rest of chunks.slice(i)) for (const p of rest) report.unsent.push(p.index);
      break;
    }
    report.chunksSent += 1;
    for (const p of chunk) {
      report.sent.push(p.index);
      report.bytesSent += p.bytes;
    }
    onChunkSent?.(chunk);
  }
  return report;
}

function streamLog(
  received: number,
  report: StreamReport,
  quarantined: readonly QuarantinedRow[],
): StreamLog {
  const counts = zeroCounts(QUARANTINE_REASONS);
  for (const q of quarantined) counts[q.reason] += 1;
  return {
    received,
    sent_rows: report.sent.length,
    sent_bytes: report.bytesSent,
    sent_chunks: report.chunksSent,
    unsent_rows: report.unsent.length,
    quarantined: counts,
    error: report.failure?.error ?? null,
  };
}

/** Validates and measures a batch without sending or charging quota. */
export function prepareRows(input: SendRowsInput, options: SendRowsOptions = {}): PreparedRows {
  const preparer = createRowPreparer(options);
  input.events.forEach(preparer.addEvent);
  input.identityEdges.forEach((row, index) => {
    preparer.addEdge(row, index, input.identityEdgeEventIndices[index]);
  });
  return preparer.finish(input);
}

/** Incremental preparation bounds shared-context expansion while adapters build rows. */
export function createRowPreparer(options: SendRowsOptions = {}) {
  const limits = resolveLimits(options.limits);
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new RangeError("maxOutputBytes must be a positive integer");
  }
  const cache =
    options.observedEdgeCache === undefined ? observedEdgeCache : options.observedEdgeCache;
  const quarantined: QuarantinedRow[] = [];
  const droppedEdges: DroppedEdge[] = [];

  let outputBytes = 0;
  // Events dropped for their size count toward the cap, at the row limit each, but are not
  // output and never reach the quota. A small body can expand into 1,000 of them (a batch-level
  // page URL that grows when percent-encoded), and each costs as much CPU as a valid row.
  let oversizedBytes = 0;
  const checkCap = () => {
    if (outputBytes + oversizedBytes > maxOutputBytes) throw new OutputTooLargeError();
  };
  const measure = (bytes: number) => {
    outputBytes += bytes;
    checkCap();
  };
  const events: Prepared<EventsRow>[] = [];
  const validParents = new Set<number>();
  const addEvent = (row: EventsRow, index: number) => {
    const check = checkRow("events", row, limits);
    if (check.ok) {
      measure(check.bytes);
      events.push({ index, row, bytes: check.bytes });
      validParents.add(index);
    } else {
      quarantined.push({ stream: "events", index, reason: check.reason, detail: check.detail });
      if (check.reason === "row_too_large") {
        oversizedBytes += limits.maxRowBytes;
        checkCap();
      }
    }
  };
  const edges: Prepared<IdentityEdgesRow>[] = [];
  const observedInRequest = new Set<string>();
  const addEdge = (row: IdentityEdgesRow, index: number, parent: number | undefined) => {
    if (parent === undefined || !validParents.has(parent)) {
      droppedEdges.push({ index, reason: "parent_quarantined" });
      return;
    }
    const check = checkRow("identity_edges", row, limits);
    if (!check.ok) {
      quarantined.push({
        stream: "identity_edges",
        index,
        reason: check.reason,
        detail: check.detail,
      });
      return;
    }
    const discard = edgeDiscardReason(row);
    if (discard) {
      droppedEdges.push({ index, reason: discard });
      return;
    }
    if (row.edge_type === "observed") {
      const key = observedEdgeKey(row);
      if (observedInRequest.has(key) || cache?.has(key)) {
        droppedEdges.push({ index, reason: "duplicate_observed" });
        return;
      }
      observedInRequest.add(key);
    }
    measure(check.bytes);
    edges.push({ index, row, bytes: check.bytes });
  };

  return {
    addEvent,
    addEdge,
    finish: (input: SendRowsInput): PreparedRows => ({
      input,
      options,
      limits,
      cache,
      quarantined,
      droppedEdges,
      events,
      edges,
      outputBytes,
    }),
  };
}

export class OutputTooLargeError extends Error {
  override name = "OutputTooLargeError";
}

/** Validated rows and their measured bytes, reused verbatim after quota admission. */
export interface PreparedRows {
  input: SendRowsInput;
  options: SendRowsOptions;
  limits: SendLimits;
  cache: LruSet | null;
  quarantined: QuarantinedRow[];
  droppedEdges: DroppedEdge[];
  events: Prepared<EventsRow>[];
  edges: Prepared<IdentityEdgesRow>[];
  outputBytes: number;
}

/**
 * Validates and sends one request's rows to the two Pipelines streams.
 *
 * - Every row is checked against the stream schema and size limits; a failing row is
 *   quarantined alone and the rest of its batch continues.
 * - Edges also pass the discard filter and the `observed` suppression cache.
 * - Rows go out in input order, in `send()` calls of at most `maxSendBytes`.
 * - Events are sent first. If an events `send()` fails, the result is not ok and edges are
 *   skipped, since the client will retry the whole batch. An edges failure is logged but
 *   leaves the result ok: edges can be rebuilt from `events` (brief 6.3).
 * - Exactly one log line is written per call.
 */
export async function sendRows(
  streams: Streams,
  input: SendRowsInput,
  options: SendRowsOptions = {},
): Promise<SendRowsResult> {
  return sendPreparedRows(streams, prepareRows(input, options));
}

export async function sendPreparedRows(
  streams: Streams,
  prepared: PreparedRows,
): Promise<SendRowsResult> {
  const { input, options, limits, cache, quarantined, droppedEdges, events, edges } = prepared;
  const eventsStarted = performance.now();
  const eventsReport = await sendChunks(streams.events, events, limits.maxSendBytes);

  const events_send = performance.now() - eventsStarted;
  const edgesStarted = performance.now();
  let edgesReport: StreamReport;
  if (eventsReport.failure) {
    edgesReport = { ...emptyReport(), unsent: edges.map((p) => p.index), skipped: true };
  } else {
    // Remember observed edges only once sent, so a failed send does not suppress the retry.
    edgesReport = await sendChunks(streams.identityEdges, edges, limits.maxSendBytes, (chunk) => {
      if (!cache) return;
      for (const p of chunk) if (p.row.edge_type === "observed") cache.add(observedEdgeKey(p.row));
    });
  }

  const edges_send = performance.now() - edgesStarted;
  const outcome: SendOutcome = eventsReport.failure
    ? "events_failed"
    : edgesReport.failure
      ? "edges_failed"
      : "ok";

  const dropped = zeroCounts(EDGE_DROP_REASONS);
  for (const d of droppedEdges) dropped[d.reason] += 1;

  const log: SendLogRecord = {
    msg: "ingest.send",
    v: 1,
    outcome,
    ...(options.logContext?.project_id !== undefined && {
      project_id: options.logContext.project_id,
    }),
    ...(options.logContext?.route !== undefined && { route: options.logContext.route }),
    events: streamLog(
      input.events.length,
      eventsReport,
      quarantined.filter((q) => q.stream === "events"),
    ),
    identity_edges: {
      ...streamLog(
        input.identityEdges.length,
        edgesReport,
        quarantined.filter((q) => q.stream === "identity_edges"),
      ),
      dropped,
    },
  };
  // Workers Logs indexes the fields of a logged object.
  if (outcome === "events_failed") console.error(log);
  else if (outcome === "edges_failed") console.warn(log);
  else console.log(log);

  return {
    ok: eventsReport.failure === null,
    retryable: eventsReport.failure?.retryable ?? false,
    events: eventsReport,
    identityEdges: edgesReport,
    quarantined,
    droppedEdges,
    log,
    timings_ms: { events_send, edges_send },
  };
}
