/**
 * GDPR deletion queue, format v1: the contract read by the weekly job
 * (apps/jobs/container/src/hapsu_jobs/gdpr_queue.py, README "Queue format v1").
 *
 * `parseQueue` applies the job's rules exactly, so this CLI never writes a file the job would
 * refuse: a refused file stops every deletion in it, not just the new one. `renderQueue`
 * produces the same bytes as the job's `render_queue` (JSON, 2-space indent, trailing newline).
 */

import { randomBytes } from "node:crypto";
import { codePointLength, ID_MAX_LENGTH } from "@hapsu/core";

export const QUEUE_FORMAT = "hapsu-gdpr-queue";
export const INDEX_FORMAT = "hapsu-gdpr-index";
export const FORMAT_VERSION = 1;

/** Default location in the data bucket, as in the job (`HAPSU_GDPR_STORE` default). */
export const DEFAULT_GDPR_PREFIX = "hapsu-jobs/gdpr/";
export const QUEUE_KEY = "queue.json";
export const INDEX_KEY = "index.json";

export const REQUEST_FIELDS = ["request_id", "project_id", "user_id", "requested_at"] as const;
export const MAX_REQUEST_ID_LENGTH = 128;

export interface DeleteRequest {
  readonly request_id: string;
  readonly project_id: string;
  readonly user_id: string;
  readonly requested_at: string;
}

/** The queue (or index) object is not a valid format v1 document. */
export class QueueFormatError extends Error {
  override name = "QueueFormatError";
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Exactly the characters Python's str.strip() removes (str.isspace()); JS \s differs (it
// includes U+FEFF and lacks \x1c-\x1f and U+0085).
export const PY_WHITESPACE_CLASS =
  "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_WHITESPACE = new RegExp(`^[${PY_WHITESPACE_CLASS}]+|[${PY_WHITESPACE_CLASS}]+$`, "gu");
const pyStrip = (s: string): string => s.replace(PY_WHITESPACE, "");

function text(raw: Record<string, unknown>, key: string, maxLength: number, where: string): string {
  const value = raw[key];
  if (typeof value !== "string" || pyStrip(value) === "") {
    throw new QueueFormatError(`${where}: ${key} must be a non-empty string`);
  }
  if (value !== pyStrip(value)) {
    throw new QueueFormatError(`${where}: ${key} has leading or trailing whitespace`);
  }
  if (codePointLength(value) > maxLength) {
    throw new QueueFormatError(`${where}: ${key} is longer than ${maxLength} characters`);
  }
  return value;
}

// What Python's datetime.fromisoformat accepts for the forms a writer would use, with a
// mandatory offset. Stricter than Python (no week dates, no space separator): fine for a writer,
// and existing files written by the job only ever contain what this CLI or the job wrote.
const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:\d{2})$/;

/** True when `value` is ISO 8601 with a UTC offset, as the job requires for `requested_at`. */
export function isIsoWithOffset(value: string): boolean {
  const m = ISO_WITH_OFFSET.exec(value);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number) as number[];
  const offset = m[8] as string;
  if (offset !== "Z" && (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(4, 6)) > 59))
    return false;
  const date = new Date(0);
  date.setUTCFullYear(y as number, (mo as number) - 1, d as number);
  return (
    (y as number) >= 1 &&
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === (mo as number) - 1 &&
    date.getUTCDate() === d &&
    (h as number) < 24 &&
    (mi as number) < 60 &&
    (s as number) < 60
  );
}

export function parseRequest(raw: unknown, where: string): DeleteRequest {
  if (!isObject(raw)) throw new QueueFormatError(`${where}: must be an object`);
  const unknown = Object.keys(raw)
    .filter((k) => !(REQUEST_FIELDS as readonly string[]).includes(k))
    .sort();
  if (unknown.length > 0) {
    throw new QueueFormatError(`${where}: unknown fields ${JSON.stringify(unknown)}`);
  }
  const requested_at = text(raw, "requested_at", 64, where);
  if (!isIsoWithOffset(requested_at)) {
    throw new QueueFormatError(
      `${where}: requested_at must be ISO 8601 with a UTC offset (for example Z)`,
    );
  }
  return {
    request_id: text(raw, "request_id", MAX_REQUEST_ID_LENGTH, where),
    project_id: text(raw, "project_id", ID_MAX_LENGTH, where),
    user_id: text(raw, "user_id", ID_MAX_LENGTH, where),
    requested_at,
  };
}

/** Parses queue.json bytes with the job's rules. Throws QueueFormatError. */
export function parseQueue(data: Uint8Array | string): DeleteRequest[] {
  let doc: unknown;
  try {
    doc = JSON.parse(
      typeof data === "string" ? data : new TextDecoder("utf-8", { fatal: true }).decode(data),
    );
  } catch (err) {
    throw new QueueFormatError(`queue is not JSON: ${err instanceof Error ? err.name : "error"}`);
  }
  if (!isObject(doc) || doc.format !== QUEUE_FORMAT) {
    throw new QueueFormatError(`queue format must be '${QUEUE_FORMAT}'`);
  }
  if (doc.version !== FORMAT_VERSION) {
    throw new QueueFormatError(
      `unsupported queue version ${JSON.stringify(doc.version)}; this CLI writes ${FORMAT_VERSION}`,
    );
  }
  const unknown = Object.keys(doc)
    .filter((k) => !["format", "version", "requests"].includes(k))
    .sort();
  if (unknown.length > 0) {
    throw new QueueFormatError(`queue has unknown top-level fields ${JSON.stringify(unknown)}`);
  }
  if (!Array.isArray(doc.requests)) throw new QueueFormatError("queue requests must be a list");
  const requests = doc.requests.map((r, i) => parseRequest(r, `requests[${i}]`));
  const seen = new Set<string>();
  requests.forEach((r, i) => {
    if (seen.has(r.request_id)) throw new QueueFormatError(`requests[${i}]: duplicate request_id`);
    seen.add(r.request_id);
  });
  return requests;
}

/** Same bytes as the job's render_queue: fields in contract order, indent 2, newline. */
export function renderQueue(requests: readonly DeleteRequest[]): string {
  const doc = {
    format: QUEUE_FORMAT,
    version: FORMAT_VERSION,
    requests: requests.map((r) => ({
      request_id: r.request_id,
      project_id: r.project_id,
      user_id: r.user_id,
      requested_at: r.requested_at,
    })),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export interface IndexBatch {
  readonly batch_id: string;
  readonly status: string;
  readonly request_ids: readonly string[];
  /** Kept when the job wrote them (the job always does); `queue-delete-user history` shows them. */
  readonly created_at?: string;
  readonly finished_at?: string | null;
  readonly carry_over?: boolean;
}

/** The job's index.json, reduced to what cancel, list and history need. */
export interface QueueIndex {
  readonly open_batch: string | null;
  readonly batches: readonly IndexBatch[];
}

export const EMPTY_INDEX: QueueIndex = { open_batch: null, batches: [] };

/** Parses index.json. Unreadable means "cannot tell what was claimed", so callers must stop. */
export function parseIndex(data: Uint8Array | string): QueueIndex {
  let doc: unknown;
  try {
    doc = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
  } catch {
    throw new QueueFormatError("index.json is not JSON");
  }
  if (!isObject(doc) || doc.format !== INDEX_FORMAT || doc.version !== FORMAT_VERSION) {
    throw new QueueFormatError("index.json has an unknown format or version");
  }
  const batches = Array.isArray(doc.batches) ? doc.batches : null;
  if (!batches) throw new QueueFormatError("index.json batches must be a list");
  return {
    open_batch: typeof doc.open_batch === "string" ? doc.open_batch : null,
    batches: batches.map((b, i) => {
      if (
        !isObject(b) ||
        typeof b.batch_id !== "string" ||
        !Array.isArray(b.request_ids) ||
        !b.request_ids.every((r) => typeof r === "string")
      ) {
        throw new QueueFormatError(`index.json batches[${i}] is malformed`);
      }
      return {
        batch_id: b.batch_id,
        status: typeof b.status === "string" ? b.status : "unknown",
        request_ids: b.request_ids as string[],
        ...(typeof b.created_at === "string" ? { created_at: b.created_at } : {}),
        ...(typeof b.finished_at === "string" || b.finished_at === null
          ? { finished_at: b.finished_at }
          : {}),
        ...(typeof b.carry_over === "boolean" ? { carry_over: b.carry_over } : {}),
      };
    }),
  };
}

/** The batch that claimed `requestId`, if any. */
export function claimedBy(index: QueueIndex, requestId: string): IndexBatch | undefined {
  return index.batches.find((b) => b.request_ids.includes(requestId));
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A new request ID: `req_` + ULID (48-bit millisecond time, 80 random bits). Unique in practice
 * and never reused, which the job relies on (it treats an ID seen in any batch as done).
 */
export function newRequestId(now: Date, random: (n: number) => Uint8Array = randomBytes): string {
  let time = now.getTime();
  let timePart = "";
  for (let i = 0; i < 10; i++) {
    timePart = CROCKFORD[time % 32] + timePart;
    time = Math.floor(time / 32);
  }
  const bytes = random(10);
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let randPart = "";
  for (let i = 0; i < 16; i++) {
    randPart = CROCKFORD[Number(bits & 31n)] + randPart;
    bits >>= 5n;
  }
  return `req_${timePart}${randPart}`;
}

/** `requested_at`: UTC, second precision, `Z` offset (2026-11-29T10:00:00Z). */
export function formatRequestedAt(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}
