/**
 * The load generator: steady traffic, bursts, probes, scheduled faults and deploys, through the
 * public ingest endpoint, with every request recorded in the ledger before it is sent.
 *
 * Node's fetch (undici) with keep-alive is enough for this load: at 1,000 events/s and burst
 * batches of 50–100 events the generator sends ~15–30 requests/s, and the measured local ceiling
 * is far above that (README "Throughput"). One process, one event loop; payload building and
 * gzip are synchronous and take well under a millisecond per request.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { join } from "node:path";
import type { QueryEngine } from "../../../apps/mcp/src/sql/engine.ts";
import {
  actionSchedule,
  type EnvInputs,
  inBurst,
  type RunConfig,
  redact,
  type ScheduledAction,
  scheduledEvents,
  secretValues,
} from "./config.ts";
import { buildFaultRequest, type FaultKeys, type PlannedRequest, planFault } from "./faults.ts";
import { parseEventId } from "./ids.ts";
import type { Ledger } from "./ledger.ts";
import { type BuiltRequest, buildRequest, type PayloadContext } from "./payloads.ts";
import { intBetween, rngFor, weighted } from "./rng.ts";
import { probePollSql } from "./sql.ts";
import { decide, type ReqState, type RunState, retryDelayMs } from "./state.ts";
import type { FaultKind, Profile, ReqRecord, ResponseRecord, Target } from "./types.ts";

export interface GeneratorOptions {
  readonly runDir: string;
  readonly inputs: EnvInputs;
  /** Basin SQL client for the freshness poller; null disables polling (local runs). */
  readonly engine: QueryEngine | null;
  readonly log?: (line: string) => void;
  /** Repository root, the working directory of deploy and tail commands. */
  readonly repoRoot: string;
}

interface Due {
  readonly at: number;
  readonly rs: ReqState;
}

const TICK_MS = 10;
const PROGRESS_MS = 30_000;
const FAULT_CONCURRENCY = 50;
const UNSEEN_PROBE_GIVE_UP_MS = 30 * 60_000;
const DRAIN_PROBES_MS = 10 * 60_000;

export class Generator {
  private readonly c: RunConfig;
  private readonly ctx: PayloadContext;
  private readonly keys: FaultKeys;
  private readonly secrets: string[];
  private readonly log: (line: string) => void;
  private inflight = 0;
  /** Fault requests in flight; they do not hold back traffic (maxInflight). */
  private faultInflight = 0;
  private readonly ready: ReqState[] = [];
  private due: Due[] = [];
  private stopping = false;
  private stopReason = "";
  private schemaViolationLeft = 0;
  private sendfailUntil = 0;
  private readonly actions: ScheduledAction[];
  private readonly actionsDone = new Set<string>();
  private nextProbeAt = 0;
  private lastPollAt = 0;
  private polling = false;
  private readonly seenEvents = new Set<number>();
  private readonly seenEdges = new Set<number>();
  private readonly children = new Set<ChildProcess>();
  private tailStream: WriteStream | null = null;
  private readonly tally = new Map<string, number>();
  private readonly base: { eSeq: number; elapsedS: number };
  private readonly busy = new Set<Promise<unknown>>();

  constructor(
    private readonly state: RunState,
    private readonly ledger: Ledger,
    private readonly opts: GeneratorOptions,
  ) {
    this.c = state.config as RunConfig;
    const writeKey = opts.inputs.writeKey;
    if (!writeKey) throw new Error("P2_WRITE_KEY is not set");
    this.ctx = { seed: this.c.seed, runId: this.c.runId, writeKey };
    this.keys = { writeKey, floodWriteKey: opts.inputs.floodWriteKey ?? null };
    this.secrets = secretValues(opts.inputs);
    this.log = opts.log ?? ((line) => console.log(line));
    this.actions = actionSchedule(this.c);
    for (const f of state.faults) this.actionsDone.add(`fault:${f.index}`);
    for (const d of state.deploys) this.actionsDone.add(`deploy:${d.index}`);
    for (const s of state.seen)
      (s.table === "events" ? this.seenEvents : this.seenEdges).add(s.seq);
    const last = state.resumes[state.resumes.length - 1];
    this.base = last
      ? { eSeq: last.eSeq, elapsedS: last.elapsedMs / 1000 }
      : { eSeq: 0, elapsedS: 0 };
  }

  /** Runs until the schedule is done and every request is final, or until a signal. */
  async run(): Promise<"complete" | "interrupted"> {
    const onSignal = (sig: string) => {
      if (this.stopping) return;
      this.stopping = true;
      this.stopReason = `signal ${sig}`;
      this.log(
        `[p2] ${sig}: finishing in-flight requests, then stopping (resume continues the run)`,
      );
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    this.startTail();

    // Unanswered attempts from before a restart: their outcome is unknown, so resend.
    const now = Date.now();
    for (const rs of this.state.unfinished()) this.due.push({ at: now, rs });

    let lastProgress = 0;
    let trafficEndedAt = 0;
    try {
      for (;;) {
        const t = Date.now();
        const elapsedS = (t - this.c.startedAt) / 1000;
        const scheduleOver = elapsedS >= this.c.durationS;
        if (!this.stopping && !scheduleOver) {
          this.runDueActions(elapsedS);
          this.createProbes(t);
          this.createTraffic(elapsedS);
        }
        if (scheduleOver && trafficEndedAt === 0) {
          trafficEndedAt = t;
          this.log("[p2] schedule finished: draining retries and waiting for probes");
        }
        // While stopping, nothing new goes out; queued requests are resent by `resume`.
        if (!this.stopping) this.dispatch(t);
        this.maybePoll(t);
        if (t - lastProgress >= PROGRESS_MS) {
          lastProgress = t;
          this.progress(elapsedS);
        }
        if (this.stopping && this.inflight === 0 && this.faultInflight === 0) {
          await Promise.allSettled([...this.busy]);
          this.ledger.append({ t: "stop", at: Date.now(), reason: this.stopReason });
          return "interrupted";
        }
        if (scheduleOver && this.finished(t, trafficEndedAt)) {
          await Promise.allSettled([...this.busy]);
          this.ledger.append({ t: "stop", at: Date.now(), reason: "complete" });
          this.progress(elapsedS);
          return "complete";
        }
        await sleep(TICK_MS);
      }
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      this.ledger.flush();
      this.stopChildren();
    }
  }

  private finished(now: number, endedAt: number): boolean {
    if (
      this.inflight > 0 ||
      this.faultInflight > 0 ||
      this.ready.length > 0 ||
      this.due.length > 0 ||
      this.busy.size > 0
    ) {
      return false;
    }
    if (this.opts.engine === null) return true;
    return this.pendingProbes(now).length === 0 || now - endedAt > DRAIN_PROBES_MS;
  }

  // --- creation --------------------------------------------------------------------------------

  private alloc(lane: "e" | "p" | "x" | "f", n: number): number {
    const lo = this.state.next[lane];
    this.state.next[lane] += n;
    return lo;
  }

  private record(fields: Omit<ReqRecord, "t" | "id" | "at">, at = Date.now()): ReqState {
    const rec: ReqRecord = { t: "req", id: this.state.nextId, at, ...fields };
    // Applied to the state first so the seq counters advance; written with the first attempt.
    this.state.apply(rec);
    this.ledger.queue(rec);
    return this.state.requests.get(rec.id) as ReqState;
  }

  private createTraffic(elapsedS: number): void {
    const target =
      this.base.eSeq +
      scheduledEvents(this.c, elapsedS) -
      scheduledEvents(this.c, this.base.elapsedS);
    while (this.state.next.e < target && this.inflight + this.ready.length < this.c.maxInflight) {
      const id = this.state.nextId;
      const r = rngFor(this.c.seed, "req", id);
      const burst =
        inBurst(this.c, elapsedS) &&
        r() < (this.c.burstRate - this.c.steadyRate) / this.c.burstRate;
      const mix = burst ? this.c.burstMix : this.c.steadyMix;
      const profile = weighted(r, Object.entries(mix) as [Profile, number][]);
      const [lo, hi] = burst ? this.c.burstBatch : this.c.batch[profile];
      const n = intBetween(r, lo, hi);
      const gzip = r() < (this.c.gzipShare[profile] ?? 0);
      const eLo = this.alloc("e", n);
      const ident: number[] = [];
      for (let i = 0; i < n; i++) {
        if (rngFor(this.c.seed, "ident", eLo + i)() < this.c.identifyShare) ident.push(i);
      }
      let x: [number, number] | undefined;
      let kind: ReqRecord["kind"] = "traffic";
      if (this.schemaViolationLeft > 0) {
        this.schemaViolationLeft--;
        const nx = intBetween(r, 1, 3);
        x = [this.alloc("x", nx), nx];
        kind = "schema_violation";
      }
      let routed: Target = "main";
      if (Date.now() < this.sendfailUntil && r() < this.c.sendfailShare) {
        routed = "sendfail";
        kind = "send_failure";
      }
      const rs = this.record({
        kind,
        profile,
        target: routed,
        gzip,
        retry: true,
        e: [eLo, n],
        ...(ident.length > 0 && { ident }),
        ...(x && { x }),
      });
      this.ready.push(rs);
    }
  }

  private createProbes(now: number): void {
    if (now < this.nextProbeAt) return;
    this.nextProbeAt = now + this.c.probeIntervalS * 1000;
    const seq = this.alloc("p", 1);
    const identify = seq % this.c.probeIdentifyEvery === 0;
    const rs = this.record({
      kind: "probe",
      profile: identify ? "posthog-rn" : "segment-rn",
      target: "main",
      gzip: false,
      retry: true,
      p: [seq, 1],
      ...(identify && { ident: [0] }),
    });
    // Probes jump the queue so their send time is not inflated by a traffic backlog.
    this.ready.unshift(rs);
  }

  // --- actions ---------------------------------------------------------------------------------

  private runDueActions(elapsedS: number): void {
    for (const a of this.actions) {
      if (a.atS > elapsedS) break;
      const key = `${a.action}:${a.index}`;
      if (this.actionsDone.has(key)) continue;
      this.actionsDone.add(key);
      // After a restart, actions whose time passed long ago are recorded as skipped.
      const stale = elapsedS - a.atS > 120;
      if (a.action === "deploy") {
        if (stale || !this.opts.inputs.deployCmd) {
          this.ledger.append({ t: "deploy", at: Date.now(), index: a.index, phase: "start" });
          this.ledger.append({
            t: "deploy",
            at: Date.now(),
            index: a.index,
            phase: "end",
            rc: -1,
            tail: stale
              ? "skipped: missed while the generator was down"
              : "skipped: P2_DEPLOY_CMD not set",
          });
          continue;
        }
        this.track(this.deploy(a.index));
      } else {
        const kind = a.kind as FaultKind;
        if (stale) {
          this.ledger.append({
            t: "fault",
            at: Date.now(),
            kind,
            index: a.index,
            phase: "skip",
            detail: "missed while down",
          });
          continue;
        }
        this.track(this.fault(kind, a.index));
      }
    }
  }

  private track(p: Promise<unknown>): void {
    this.busy.add(p);
    p.catch((err) => this.log(`[p2] action failed: ${redact(String(err), this.secrets)}`)).finally(
      () => this.busy.delete(p),
    );
  }

  private async fault(kind: FaultKind, index: number): Promise<void> {
    const mark = (phase: "start" | "end" | "skip", detail?: string) =>
      this.ledger.append({
        t: "fault",
        at: Date.now(),
        kind,
        index,
        phase,
        ...(detail && { detail }),
      });
    if (kind === "schema_violation") {
      mark("start");
      this.schemaViolationLeft += this.c.schemaViolationRequests;
      mark("end", `${this.c.schemaViolationRequests} traffic requests carry broken events`);
      return;
    }
    if (kind === "send_failure") {
      if (!this.c.sendfailUrl) return mark("skip", "P2_SENDFAIL_URL not set");
      mark("start");
      if (this.opts.inputs.sendfailBreakCmd) {
        const r = await this.shell(this.opts.inputs.sendfailBreakCmd);
        if (r.rc !== 0) {
          // Half-broken state is unknown: route nothing to the fault Worker, restore it.
          this.log(`[p2] send-failure break command exited ${r.rc}; skipping this window`);
          if (this.opts.inputs.sendfailRestoreCmd)
            await this.shell(this.opts.inputs.sendfailRestoreCmd);
          return mark("end", `break failed (${r.rc}): ${r.tail.slice(-200)}`);
        }
      }
      this.sendfailUntil = Date.now() + this.c.sendfailWindowS * 1000;
      // Interruptible: on a signal the window ends early and the restore command still runs.
      while (Date.now() < this.sendfailUntil && !this.stopping) await sleep(500);
      this.sendfailUntil = 0;
      if (this.opts.inputs.sendfailRestoreCmd) {
        const r = await this.shell(this.opts.inputs.sendfailRestoreCmd);
        if (r.rc !== 0) this.log(`[p2] send-failure restore command exited ${r.rc}`);
      }
      return mark("end", "restored");
    }
    if (kind === "byte_rate_limit" && !this.keys.floodWriteKey) {
      return mark("skip", "P2_FLOOD_WRITE_KEY not set (the main key must not be byte-limited)");
    }
    if (kind === "ip_rate_limit") {
      // The limiter counts per fixed 10 s window, so a fixed number of requests can straddle two
      // windows and never trip it. Flood in rounds until it answers 429 (or give up).
      mark("start", `rounds of ${this.c.ipFloodRequests}`);
      let limited = false;
      for (let round = 0; round < 4 && !limited; round++) {
        const states = planFault(kind, (lane, n) => this.alloc(lane, n), this.c).map((p) =>
          this.record(p),
        );
        await this.sendAll(states);
        limited = states.some((rs) => rs.codes.includes("rate_limited"));
      }
      return mark("end", limited ? "limited" : "never limited");
    }
    const planned: PlannedRequest[] = planFault(kind, (lane, n) => this.alloc(lane, n), this.c);
    mark("start", `${planned.length} requests`);
    await this.sendAll(planned.map((p) => this.record(p)));
    mark("end");
  }

  /**
   * Sends fault requests FAULT_CONCURRENCY at a time, each once, except that one limited before
   * the Worker validated it is sent again after Retry-After (state.ts `decide`).
   */
  private async sendAll(states: readonly ReqState[]): Promise<void> {
    let next = 0;
    const worker = async () => {
      while (next < states.length && !this.stopping) {
        const rs = states[next++] as ReqState;
        while ((await this.attempt(rs)) === "retry") {
          await sleep(
            retryDelayMs(429, rs.attempts, rngFor(this.c.seed, "retry", rs.rec.id, rs.attempts)),
          );
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(FAULT_CONCURRENCY, states.length) }, worker));
  }

  private async deploy(index: number): Promise<void> {
    const started = Date.now();
    this.ledger.append({ t: "deploy", at: started, index, phase: "start" });
    this.log(`[p2] deploy ${index}: running P2_DEPLOY_CMD`);
    const r = await this.shell(this.opts.inputs.deployCmd as string);
    this.ledger.append({
      t: "deploy",
      at: Date.now(),
      index,
      phase: "end",
      rc: r.rc,
      ms: Date.now() - started,
      tail: r.tail,
    });
    this.log(`[p2] deploy ${index}: exit ${r.rc} after ${Date.now() - started} ms`);
  }

  private shell(cmd: string): Promise<{ rc: number; tail: string }> {
    return new Promise((resolve) => {
      const child = spawn("sh", ["-c", cmd], {
        cwd: this.opts.repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.children.add(child);
      let out = "";
      const keep = (b: Buffer) => {
        out = (out + b.toString()).slice(-4000);
      };
      child.stdout?.on("data", keep);
      child.stderr?.on("data", keep);
      child.on("close", (code) => {
        this.children.delete(child);
        resolve({ rc: code ?? -1, tail: redact(out, this.secrets).slice(-600) });
      });
      child.on("error", () => resolve({ rc: -1, tail: "spawn failed" }));
    });
  }

  private startTail(): void {
    const cmd = this.opts.inputs.tailCmd;
    if (!cmd) return;
    this.tailStream ??= createWriteStream(join(this.opts.runDir, "tail.jsonl"), { flags: "a" });
    const child = spawn("sh", ["-c", cmd], {
      cwd: this.opts.repoRoot,
      stdio: ["ignore", "pipe", "ignore"],
    });
    this.children.add(child);
    child.stdout?.pipe(this.tailStream, { end: false });
    child.on("close", (code) => {
      this.children.delete(child);
      if (this.stopping) return;
      this.log(`[p2] tail exited (${code}); restarting in 10 s`);
      setTimeout(() => {
        if (!this.stopping) this.startTail();
      }, 10_000);
    });
  }

  private stopChildren(): void {
    this.stopping = true;
    for (const child of this.children) child.kill("SIGTERM");
    this.tailStream?.end();
  }

  // --- sending ---------------------------------------------------------------------------------

  private dispatch(now: number): void {
    if (this.due.length > 0) {
      const still: Due[] = [];
      for (const d of this.due) {
        if (d.at <= now) this.ready.push(d.rs);
        else still.push(d);
      }
      this.due = still;
    }
    while (this.ready.length > 0 && this.inflight < this.c.maxInflight) {
      const rs = this.ready.shift() as ReqState;
      void this.attempt(rs).then((decision) => {
        if (decision === "retry") {
          const r = rngFor(this.c.seed, "retry", rs.rec.id, rs.attempts);
          const last = rs.statuses[rs.statuses.length - 1] ?? 0;
          this.due.push({ at: Date.now() + retryDelayMs(last, rs.attempts, r), rs });
        }
      });
    }
  }

  private build(rs: ReqState, sentAt: Date): BuiltRequest {
    const kind = rs.rec.kind;
    return kind === "traffic" ||
      kind === "probe" ||
      kind === "schema_violation" ||
      kind === "send_failure"
      ? buildRequest(this.ctx, rs.rec, sentAt)
      : buildFaultRequest(this.ctx, rs.rec, sentAt, this.keys);
  }

  /** One attempt: ledger first, then the request, then the answer in the ledger. */
  private async attempt(rs: ReqState): Promise<string> {
    if (rs.rec.retry) this.inflight++;
    else this.faultInflight++;
    const n = rs.attempts + 1;
    const started = Date.now();
    let built: BuiltRequest;
    try {
      built = this.build(rs, new Date(started));
    } catch (err) {
      if (rs.rec.retry) this.inflight--;
      else this.faultInflight--;
      this.log(`[p2] cannot build request ${rs.rec.id}: ${String(err)}`);
      return "rejected";
    }
    const att = { t: "att" as const, id: rs.rec.id, n, at: started };
    this.state.apply(att);
    this.ledger.queue(att);
    this.ledger.flush();

    const base = rs.rec.target === "sendfail" ? (this.c.sendfailUrl as string) : this.c.ingestUrl;
    let status = 0;
    let code: string | undefined;
    let err: string | undefined;
    try {
      const response = await fetch(base + built.path, {
        method: built.method,
        headers: built.headers,
        body: built.body,
        signal: AbortSignal.timeout(this.c.timeoutMs),
      });
      status = response.status;
      const text = await response.text();
      try {
        const body = JSON.parse(text) as { error?: unknown };
        if (typeof body?.error === "string") code = body.error;
      } catch {
        // Non-JSON answers (a platform error page) keep only the status.
      }
    } catch (e) {
      err =
        e instanceof Error
          ? `${e.name}: ${(e.cause as Error | undefined)?.message ?? e.message}`
          : String(e);
      err = redact(err, this.secrets).slice(0, 200);
    }
    const res: ResponseRecord = {
      t: "res",
      id: rs.rec.id,
      n,
      at: Date.now(),
      status,
      ms: Date.now() - started,
      ...(code !== undefined && { code }),
      ...(err !== undefined && { err }),
    };
    const decision = rs.final === null ? decide({ ...rs, attempts: n }, res, this.c) : "rejected";
    this.ledger.append(res);
    this.state.apply(res);
    if (rs.rec.retry) this.inflight--;
    else this.faultInflight--;
    const key = `${rs.rec.kind === "traffic" ? "traffic" : rs.rec.kind} ${status}${code ? ` ${code}` : ""}`;
    this.tally.set(key, (this.tally.get(key) ?? 0) + 1);
    return decision;
  }

  // --- freshness poller ------------------------------------------------------------------------

  private pendingProbes(now: number): ReqState[] {
    const out: ReqState[] = [];
    for (const rs of this.state.requests.values()) {
      if (rs.rec.kind !== "probe" || rs.final !== "acked" || !rs.rec.p) continue;
      if (now - (rs.ackAt ?? now) > UNSEEN_PROBE_GIVE_UP_MS) continue;
      const seq = rs.rec.p[0];
      const needEdge = (rs.rec.ident?.length ?? 0) > 0;
      if (!this.seenEvents.has(seq) || (needEdge && !this.seenEdges.has(seq))) out.push(rs);
    }
    return out;
  }

  private maybePoll(now: number): void {
    const engine = this.opts.engine;
    if (!engine || this.polling || now - this.lastPollAt < this.c.pollIntervalS * 1000) return;
    const pending = this.pendingProbes(now);
    if (pending.length === 0) {
      this.lastPollAt = now;
      return;
    }
    this.polling = true;
    const seqs = pending.map((rs) => (rs.rec.p as readonly [number, number])[0]);
    const lo = Math.min(...pending.map((rs) => rs.rec.at)) - 5 * 60_000;
    const sql = probePollSql(
      { namespace: this.c.namespace, projectId: this.c.projectId, runId: this.c.runId },
      lo,
      Math.min(...seqs),
      Math.max(...seqs) + 1,
    );
    const prevAt = this.lastPollAt;
    const p = engine
      .query(sql)
      .then((res) => {
        const at = Date.now();
        if (!res.ok) {
          this.log(`[p2] probe poll failed: ${res.error.kind}`);
          return;
        }
        const tblCol = res.value.columns.findIndex((col) => col.name === "tbl");
        const idCol = res.value.columns.findIndex((col) => col.name === "event_id");
        for (const row of res.value.rows) {
          const parsed = parseEventId(String(row[idCol]));
          if (parsed?.lane !== "p") continue;
          const table = row[tblCol] === "identity_edges" ? "identity_edges" : "events";
          const set = table === "events" ? this.seenEvents : this.seenEdges;
          if (set.has(parsed.seq)) continue;
          set.add(parsed.seq);
          this.ledger.queue({ t: "seen", at, seq: parsed.seq, table, prevAt: prevAt || at });
        }
        this.ledger.flush();
        this.lastPollAt = at;
      })
      .finally(() => {
        this.polling = false;
      });
    this.track(p);
  }

  private progress(elapsedS: number): void {
    let acked = 0;
    let open = 0;
    for (const rs of this.state.requests.values()) {
      if (rs.final === "acked") acked++;
      else if (rs.final === null) open++;
    }
    const tally = [...this.tally.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([k, v]) => `${k}:${v}`)
      .join(" ");
    this.log(
      `[p2] t=${Math.round(elapsedS)}s events=${this.state.next.e} requests=${this.state.nextId} acked=${acked} open=${open} inflight=${this.inflight} probes_seen=${this.seenEvents.size}/${this.state.next.p} | ${tally}`,
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
