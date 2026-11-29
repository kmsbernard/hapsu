/**
 * Run state rebuilt from the ledger. Used by the generator (to resume) and by the verifier (as
 * the record of what was sent and acknowledged).
 *
 * "Acknowledged" means: at least one attempt of the request got a 2xx answer. Only then does the
 * Worker promise its events are in the stream (brief 6.2 rule 2 and 6.3: at-least-once). Every
 * other outcome — 429 (limited as designed), 503, 5xx, timeouts, connection errors — is "not
 * acknowledged": the events may or may not be stored, and the harness, like an SDK, retries.
 */

import type { RunConfig } from "./config.ts";
import type { Lane } from "./ids.ts";
import type {
  DeployRecord,
  FaultRecord,
  LedgerRecord,
  ProbeSeenRecord,
  ReqRecord,
  ResponseRecord,
  ResumeRecord,
  StopRecord,
} from "./types.ts";

export type Final = "acked" | "rejected" | "abandoned";

export interface ReqState {
  readonly rec: ReqRecord;
  attempts: number;
  /** Status of each answered attempt, in order (0 = no HTTP answer). */
  readonly statuses: number[];
  readonly codes: (string | null)[];
  firstAttemptAt: number | null;
  lastAttemptAt: number | null;
  /** Attempt number whose answer is still unknown (crash between `att` and `res`). */
  openAttempt: number | null;
  /** Start of the acknowledged attempt. */
  ackAttemptAt: number | null;
  ackAt: number | null;
  final: Final | null;
}

export function isRetryable(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export type Decision = "acked" | "retry" | "rejected" | "abandoned";

/** What to do after an answer. Mirrors SDK behaviour (apps/ingest/src/shell/responses.ts). */
export function decide(rs: ReqState, res: ResponseRecord, c: RunConfig): Decision {
  if (res.status >= 200 && res.status < 300) return "acked";
  if (!rs.rec.retry) {
    // A fault request limited before the Worker looked at it (another fault's flood in the same
    // window) proves nothing about the fault: send it again after Retry-After.
    const limitedFirst =
      res.status === 429 && rs.rec.expect !== undefined && !rs.rec.expect.statuses.includes(429);
    return limitedFirst && rs.attempts < 4 ? "retry" : "rejected";
  }
  if (!isRetryable(res.status)) return "rejected";
  const ageS = (res.at - rs.rec.at) / 1000;
  if (rs.attempts >= c.maxAttempts || ageS >= c.maxRetryAgeS) return "abandoned";
  return "retry";
}

/** Delay before the next attempt: Retry-After for 429 (the Worker sends 10 s), else backoff. */
export function retryDelayMs(status: number, attempt: number, random: () => number): number {
  const backoff = Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1));
  const base = status === 429 ? Math.max(10_000, backoff) : backoff;
  return Math.round(base * (0.8 + random() * 0.4));
}

export class RunState {
  config: RunConfig | null = null;
  readonly requests = new Map<number, ReqState>();
  nextId = 0;
  readonly next: Record<Lane, number> = { e: 0, p: 0, x: 0, f: 0 };
  readonly resumes: ResumeRecord[] = [];
  readonly faults: FaultRecord[] = [];
  readonly deploys: DeployRecord[] = [];
  readonly seen: ProbeSeenRecord[] = [];
  readonly stops: StopRecord[] = [];
  lastRecordAt = 0;
  /** Responses that refer to an unknown request (should be 0). */
  orphanResponses = 0;

  static fromRecords(records: Iterable<LedgerRecord>): RunState {
    const s = new RunState();
    for (const r of records) s.apply(r);
    return s;
  }

  apply(r: LedgerRecord): void {
    this.lastRecordAt = Math.max(this.lastRecordAt, r.at);
    switch (r.t) {
      case "run":
        this.config = r.config as RunConfig;
        break;
      case "resume":
        this.resumes.push(r);
        break;
      case "req": {
        this.requests.set(r.id, {
          rec: r,
          attempts: 0,
          statuses: [],
          codes: [],
          firstAttemptAt: null,
          lastAttemptAt: null,
          openAttempt: null,
          ackAttemptAt: null,
          ackAt: null,
          final: null,
        });
        this.nextId = Math.max(this.nextId, r.id + 1);
        for (const lane of ["e", "p", "x", "f"] as const) {
          const range = r[lane];
          if (range) this.next[lane] = Math.max(this.next[lane], range[0] + range[1]);
        }
        break;
      }
      case "att": {
        const rs = this.requests.get(r.id);
        if (!rs) break;
        rs.attempts = Math.max(rs.attempts, r.n);
        rs.firstAttemptAt ??= r.at;
        rs.lastAttemptAt = r.at;
        rs.openAttempt = r.n;
        break;
      }
      case "res": {
        const rs = this.requests.get(r.id);
        if (!rs) {
          this.orphanResponses++;
          break;
        }
        rs.statuses.push(r.status);
        rs.codes.push(r.code ?? null);
        if (rs.openAttempt === r.n) rs.openAttempt = null;
        if (rs.final !== null || this.config === null) break;
        const decision = decide(rs, r, this.config);
        if (decision === "acked") {
          rs.final = "acked";
          rs.ackAt = r.at;
          rs.ackAttemptAt = rs.lastAttemptAt;
        } else if (decision !== "retry") {
          rs.final = decision;
        }
        break;
      }
      case "fault":
        this.faults.push(r);
        break;
      case "deploy":
        this.deploys.push(r);
        break;
      case "seen":
        this.seen.push(r);
        break;
      case "stop":
        this.stops.push(r);
        break;
    }
  }

  /** Requests still waiting for an acknowledgement or a final failure. */
  unfinished(): ReqState[] {
    return [...this.requests.values()].filter((rs) => rs.final === null);
  }

  /** Whether the run finished on its own (not interrupted). */
  completed(): boolean {
    return this.stops.some((s) => s.reason === "complete");
  }
}
