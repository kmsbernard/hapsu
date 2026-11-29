/** Ledger record shapes shared by the generator, the state replay and the verifier. */

export const PROFILES = ["segment-rn", "segment-py", "posthog-rn", "posthog-py"] as const;
export type Profile = (typeof PROFILES)[number];

export const FAULT_KINDS = [
  /** Valid batch with broken events mixed in: 200, broken events quarantined, mates kept. */
  "schema_violation",
  /** Tiny gzip body that inflates far past 5 MB: 413 body_too_large. */
  "gzip_bomb",
  /** Plain body over 5 MB on the wire: 413 wire_too_large. */
  "oversize_plain",
  /** gzip body of real events, over 5 MB once decompressed: 413 body_too_large. */
  "oversize_gzip",
  /** More events than MAX_BATCH_EVENTS: 413 too_many_events. */
  "too_many_events",
  /** Truncated JSON: 400 malformed_body. */
  "malformed_json",
  /** Content-Encoding gzip on bytes that are not gzip: 400 bad_gzip. */
  "bad_gzip",
  /** A write key the Worker does not know: 401 unknown_write_key. */
  "unknown_key",
  /** More decompressed bytes on one key than KEY_BYTES_LIMITER allows: some 429 byte_limited. */
  "byte_rate_limit",
  /** Events `send()` fails on a fault Worker: 503 send_failed, then recovery after restore. */
  "send_failure",
  /** More requests from this IP than IP_RATE_LIMITER allows: some 429 rate_limited. */
  "ip_rate_limit",
] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

export type RequestKind = "traffic" | "probe" | FaultKind;
export type Target = "main" | "sendfail";

/** Seq range: [first seq, count]. */
export type SeqRange = readonly [number, number];

export interface RunRecord {
  readonly t: "run";
  readonly at: number;
  readonly config: unknown;
}

export interface ResumeRecord {
  readonly t: "resume";
  readonly at: number;
  /** Main-lane seq the rate schedule continues from (no catch-up for downtime). */
  readonly eSeq: number;
  /** Elapsed run time at the resume point (ms). */
  readonly elapsedMs: number;
}

export interface ReqRecord {
  readonly t: "req";
  readonly id: number;
  /** Creation time (ms). Event timestamps derive from it, so retries keep them. */
  readonly at: number;
  readonly kind: RequestKind;
  readonly profile: Profile;
  readonly target: Target;
  readonly gzip: boolean;
  /** Retried on 429/5xx/network errors, as SDKs do. Fault requests are sent once. */
  readonly retry: boolean;
  readonly e?: SeqRange;
  readonly p?: SeqRange;
  readonly x?: SeqRange;
  readonly f?: SeqRange;
  /** Offsets within `e` (or `p`) whose event is an identify and must produce one edge. */
  readonly ident?: readonly number[];
  /** Fault requests only: what the answer must be. */
  readonly expect?: Expectation;
}

export interface Expectation {
  /** Statuses that satisfy the fault. */
  readonly statuses: readonly number[];
  /** Error codes (`{"error": code}`) that satisfy it, when the status is an error. */
  readonly codes?: readonly string[];
}

export interface AttemptRecord {
  readonly t: "att";
  readonly id: number;
  readonly n: number;
  readonly at: number;
}

export interface ResponseRecord {
  readonly t: "res";
  readonly id: number;
  readonly n: number;
  readonly at: number;
  /** 0 when no HTTP answer arrived (network error or timeout). */
  readonly status: number;
  /** `error` field of the JSON body, when present. */
  readonly code?: string;
  readonly ms: number;
  readonly err?: string;
}

export interface FaultRecord {
  readonly t: "fault";
  readonly at: number;
  readonly kind: FaultKind;
  /** Position in the action schedule (config.ts actionSchedule). */
  readonly index: number;
  readonly phase: "start" | "end" | "skip";
  readonly detail?: string;
}

export interface DeployRecord {
  readonly t: "deploy";
  readonly at: number;
  readonly index: number;
  readonly phase: "start" | "end";
  readonly rc?: number;
  readonly ms?: number;
  readonly tail?: string;
}

export interface ProbeSeenRecord {
  readonly t: "seen";
  readonly at: number;
  /** Probe seq. */
  readonly seq: number;
  readonly table: "events" | "identity_edges";
  /** The previous poll's time: the row became visible in (prevAt, at]. */
  readonly prevAt: number;
}

export interface StopRecord {
  readonly t: "stop";
  readonly at: number;
  readonly reason: string;
}

export type LedgerRecord =
  | RunRecord
  | ResumeRecord
  | ReqRecord
  | AttemptRecord
  | ResponseRecord
  | FaultRecord
  | DeployRecord
  | ProbeSeenRecord
  | StopRecord;
