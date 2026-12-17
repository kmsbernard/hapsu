/**
 * Queue operations with the contract's compare-and-swap protocol (README "R2 layout"):
 *
 *   1. GET queue.json (identity encoding) and keep its ETag; a missing object is an empty queue.
 *   2. Validate it with the job's rules. A file the job would refuse is never rewritten.
 *   3. Change the request list (append, or remove one).
 *   4. PUT with `If-None-Match: *` when the object did not exist, `If-Match: "<etag>"` otherwise.
 *   5. On 412, wait briefly and start again from 1 with the same request (same request_id).
 *
 * Every attempt re-reads, so a concurrent `queue-delete-user` or the job's claim is never
 * overwritten: whichever write loses re-applies its change on top of the winner's.
 */

import {
  claimedBy,
  type DeleteRequest,
  EMPTY_INDEX,
  INDEX_KEY,
  type IndexBatch,
  parseIndex,
  parseQueue,
  QUEUE_KEY,
  type QueueIndex,
  renderQueue,
} from "./queue.ts";
import { type ObjectStore, PreconditionFailed, StoreError } from "./store.ts";

/** Same budget as the job's QUEUE_CAS_ATTEMPTS. */
export const CAS_ATTEMPTS = 8;

export interface QueueState {
  readonly requests: DeleteRequest[];
  /** null: queue.json does not exist yet. */
  readonly etag: string | null;
}

export async function readQueue(store: ObjectStore): Promise<QueueState> {
  const obj = await store.get(QUEUE_KEY);
  if (obj === null) return { requests: [], etag: null };
  return { requests: parseQueue(obj.data), etag: obj.etag };
}

export async function readIndex(store: ObjectStore): Promise<QueueIndex> {
  const obj = await store.get(INDEX_KEY);
  return obj === null ? EMPTY_INDEX : parseIndex(obj.data);
}

export interface CasOptions {
  /** Waits between attempts after a 412. */
  readonly sleep: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

async function backoff(options: CasOptions, attempt: number): Promise<void> {
  const random = options.random ?? Math.random;
  await options.sleep(Math.round((50 + random() * 150) * attempt));
}

async function writeQueue(
  store: ObjectStore,
  state: QueueState,
  next: readonly DeleteRequest[],
): Promise<void> {
  const body = renderQueue(next);
  if (state.etag === null) await store.put(QUEUE_KEY, body, { ifNoneMatch: true });
  else await store.put(QUEUE_KEY, body, { ifMatch: state.etag });
}

// --- add -----------------------------------------------------------------------------------------

export type AddResult =
  | {
      readonly status: "queued";
      readonly request: DeleteRequest;
      readonly attempts: number;
      readonly queue: string;
    }
  | { readonly status: "dry_run"; readonly request: DeleteRequest; readonly queue: string }
  | { readonly status: "duplicate"; readonly existing: DeleteRequest }
  | { readonly status: "declined"; readonly request: DeleteRequest };

export interface AddOptions extends CasOptions {
  readonly request: DeleteRequest;
  readonly dryRun: boolean;
  /**
   * Called once, after the first read showed the request is not a duplicate and before the
   * first write. Returning false stops without writing.
   */
  readonly confirm: (request: DeleteRequest, pending: readonly DeleteRequest[]) => Promise<boolean>;
}

function findDuplicate(
  requests: readonly DeleteRequest[],
  r: DeleteRequest,
): DeleteRequest | undefined {
  return requests.find((q) => q.project_id === r.project_id && q.user_id === r.user_id);
}

/** Appends one request. Refuses a (project, user) pair that is already queued. */
export async function addRequest(store: ObjectStore, options: AddOptions): Promise<AddResult> {
  const { request } = options;
  let confirmed = false;
  for (let attempt = 1; attempt <= CAS_ATTEMPTS; attempt++) {
    const state = await readQueue(store);
    const existing = findDuplicate(state.requests, request);
    if (existing) return { status: "duplicate", existing };
    if (state.requests.some((r) => r.request_id === request.request_id)) {
      throw new StoreError(
        `request_id ${request.request_id} is already in the queue; not reusing it`,
      );
    }
    const next = [...state.requests, request];
    const queue = renderQueue(next);
    // Validate what is about to be written with the reader's own rules.
    parseQueue(queue);
    if (options.dryRun) return { status: "dry_run", request, queue };
    if (!confirmed) {
      if (!(await options.confirm(request, state.requests))) return { status: "declined", request };
      confirmed = true;
    }
    try {
      await writeQueue(store, state, next);
      return { status: "queued", request, attempts: attempt, queue };
    } catch (err) {
      if (!(err instanceof PreconditionFailed)) throw err;
      await backoff(options, attempt);
    }
  }
  throw new StoreError(
    `queue.json kept changing; gave up after ${CAS_ATTEMPTS} attempts (nothing was queued)`,
  );
}

// --- cancel --------------------------------------------------------------------------------------

export type CancelResult =
  | { readonly status: "cancelled"; readonly request: DeleteRequest; readonly attempts: number }
  | { readonly status: "dry_run"; readonly request: DeleteRequest; readonly queue: string }
  | { readonly status: "claimed"; readonly batch: IndexBatch }
  /** Removed from the queue, but the job claimed it in the same moment: it will be processed. */
  | {
      readonly status: "claimed_during_cancel";
      readonly request: DeleteRequest;
      readonly batch: IndexBatch;
    }
  /**
   * Not in queue.json and not claimed in index.json: never queued, or already processed (the
   * job's finalize removes claimed requests from the queue). Either way nothing to cancel.
   */
  | { readonly status: "not_found" };

export interface CancelOptions extends CasOptions {
  readonly requestId: string;
  readonly dryRun: boolean;
}

/**
 * Removes a request that no batch has claimed. The job claims by recording the batch and its
 * request IDs in index.json before anything else, so a request listed there is past the point
 * of cancellation; index.json is read on every attempt and again after the write. A request
 * that is not in queue.json cannot be cancelled either (it may already have been processed).
 */
export async function cancelRequest(
  store: ObjectStore,
  options: CancelOptions,
): Promise<CancelResult> {
  for (let attempt = 1; attempt <= CAS_ATTEMPTS; attempt++) {
    const index = await readIndex(store);
    const batch = claimedBy(index, options.requestId);
    if (batch) return { status: "claimed", batch };
    const state = await readQueue(store);
    const request = state.requests.find((r) => r.request_id === options.requestId);
    if (!request) return { status: "not_found" };
    const next = state.requests.filter((r) => r.request_id !== options.requestId);
    if (options.dryRun) return { status: "dry_run", request, queue: renderQueue(next) };
    try {
      await writeQueue(store, state, next);
    } catch (err) {
      if (!(err instanceof PreconditionFailed)) throw err;
      await backoff(options, attempt);
      continue;
    }
    const after = claimedBy(await readIndex(store), options.requestId);
    if (after) return { status: "claimed_during_cancel", request, batch: after };
    return { status: "cancelled", request, attempts: attempt };
  }
  throw new StoreError(
    `queue.json kept changing; gave up after ${CAS_ATTEMPTS} attempts (nothing was cancelled)`,
  );
}

// --- list ----------------------------------------------------------------------------------------

export interface ListedRequest extends DeleteRequest {
  /** Batch that already claimed it (the job is removing it from the queue), or null. */
  readonly claimed_by: string | null;
}

export interface Listing {
  /** Requests in queue.json, in queue order. */
  readonly requests: ListedRequest[];
  /** The batch the job is running now (index.json `open_batch`), if any. */
  readonly openBatch: IndexBatch | null;
}

export async function listRequests(store: ObjectStore, projectId?: string): Promise<Listing> {
  const [state, index] = await Promise.all([readQueue(store), readIndex(store)]);
  return {
    requests: state.requests
      .filter((r) => projectId === undefined || r.project_id === projectId)
      .map((r) => ({ ...r, claimed_by: claimedBy(index, r.request_id)?.batch_id ?? null })),
    openBatch: index.batches.find((b) => b.batch_id === index.open_batch) ?? null,
  };
}

// --- history -------------------------------------------------------------------------------------

/** Batches `--history` shows: the latest ones in index.json. */
export const HISTORY_LIMIT = 20;

export interface HistoryBatch {
  readonly batch_id: string;
  readonly status: string;
  readonly created_at: string | null;
  readonly finished_at: string | null;
  readonly carry_over: boolean | null;
  readonly request_ids: readonly string[];
  /** batches/<batch_id>/report.json as the job stored it (identifier-free), or null. */
  readonly report: unknown;
}

export interface History {
  /** Newest first. */
  readonly batches: HistoryBatch[];
  /** Batches in index.json, including those beyond the limit. */
  readonly total: number;
}

const reportKey = (batchId: string): string => `batches/${batchId}/report.json`;

// Iceberg snapshot IDs are 64-bit integers: keep every digit (JSON.rawJSON, Node 22+).
const rawJSON = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;
function lossless(_key: string, value: unknown, context?: { source?: string }): unknown {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    !Number.isSafeInteger(value) &&
    context?.source !== undefined &&
    /^-?\d+$/.test(context.source)
    ? rawJSON(context.source)
    : value;
}

/** Parses a report, keeping integers beyond 2^53 exact when it is printed again. */
export function parseReport(text: string): unknown {
  return JSON.parse(text, lossless as (key: string, value: unknown) => unknown);
}

/** The latest batches in index.json (newest first) with each one's final report, if any. */
export async function listHistory(store: ObjectStore): Promise<History> {
  const index = await readIndex(store);
  const latest = index.batches.slice(-HISTORY_LIMIT).reverse();
  const batches = await Promise.all(
    latest.map(async (b): Promise<HistoryBatch> => {
      const obj = await store.get(reportKey(b.batch_id));
      let report: unknown = null;
      if (obj !== null) {
        try {
          report = parseReport(new TextDecoder().decode(obj.data));
        } catch {
          throw new StoreError(`${store.describe(reportKey(b.batch_id))} is not JSON`);
        }
      }
      return {
        batch_id: b.batch_id,
        status: b.status,
        created_at: b.created_at ?? null,
        finished_at: b.finished_at ?? null,
        carry_over: b.carry_over ?? null,
        request_ids: b.request_ids,
        report,
      };
    }),
  );
  return { batches, total: index.batches.length };
}
