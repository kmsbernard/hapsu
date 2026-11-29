/**
 * report.json (machine-readable, Day 0 shape: `verdict` + `results[]` with a measured value,
 * threshold and status per pass criterion) and report.md (Korean, verdict first).
 *
 * Pass criteria (brief 6.8, PoC 2 row):
 *   C3 acknowledged events lost = 0, C5 freshness p95 < 150 s, C6 schema-violation drops = 0
 *   (Worker pre-isolation), C10 CPU ms per request stable; the others check that the run itself
 *   was valid (duration, load, faults, deploys, counters).
 */

import { burstWindows, type RunConfig } from "./config.ts";
import { checkFault, type FaultCheck } from "./faults.ts";
import type { PipelineMetrics, Quantiles, TailSummary, WorkerMetrics } from "./metrics.ts";
import { quantiles } from "./metrics.ts";
import type { Reconciliation } from "./reconcile.ts";
import type { ReqState, RunState } from "./state.ts";
import { FAULT_KINDS, type FaultKind } from "./types.ts";

export type Status = "PASS" | "FAIL" | "WARN" | "NOT_MEASURED";

export interface Criterion {
  readonly id: string;
  readonly name: string;
  readonly status: Status;
  /** Part of the brief's pass criteria (a FAIL here fails the PoC). */
  readonly core: boolean;
  readonly threshold: string;
  readonly measured: unknown;
  readonly summary: string;
}

export interface ReportInputs {
  readonly state: RunState;
  readonly recon: Reconciliation | null;
  readonly reconError: string | null;
  readonly tail: TailSummary;
  readonly workers: WorkerMetrics | null;
  readonly pipelines: PipelineMetrics | null;
  readonly generatedAt: Date;
}

// --- derived run facts -------------------------------------------------------------------------

export interface LagStats {
  readonly table: "events" | "identity_edges";
  readonly probes: number;
  readonly seen: number;
  /** Upper bound (seen poll − acknowledged send), seconds. */
  readonly upper: Quantiles | null;
  /** Lower bound (previous poll − send), seconds. */
  readonly lower: Quantiles | null;
  readonly byHour: { readonly hour: string; readonly q: Quantiles }[];
  readonly byPhase: Record<string, Quantiles | null>;
}

function phaseOf(c: RunConfig, state: RunState, at: number): string {
  const s = (at - c.startedAt) / 1000;
  for (const w of burstWindows(c)) if (s >= w.startS && s < w.endS + 60) return "burst";
  const starts = state.deploys.filter((d) => d.phase === "start" && d.rc === undefined);
  for (const d of starts) {
    const end = state.deploys.find((e) => e.phase === "end" && e.index === d.index);
    if (at >= d.at && at < (end?.at ?? d.at) + 120_000) return "deploy";
  }
  for (const f of state.faults) {
    if (f.phase !== "start" || (f.kind !== "ip_rate_limit" && f.kind !== "send_failure")) continue;
    const end = state.faults.find((e) => e.phase === "end" && e.index === f.index);
    if (at >= f.at && at < (end?.at ?? f.at) + 60_000) return "fault";
  }
  return "steady";
}

export function probeLag(state: RunState, table: "events" | "identity_edges"): LagStats {
  const c = state.config as RunConfig;
  const seen = new Map<number, { at: number; prevAt: number }>();
  for (const s of state.seen) if (s.table === table && !seen.has(s.seq)) seen.set(s.seq, s);
  const upper: number[] = [];
  const lower: number[] = [];
  const hours = new Map<string, number[]>();
  const phases = new Map<string, number[]>();
  let probes = 0;
  for (const rs of state.requests.values()) {
    if (rs.rec.kind !== "probe" || rs.final !== "acked" || !rs.rec.p) continue;
    if (table === "identity_edges" && !(rs.rec.ident?.length ?? 0)) continue;
    probes++;
    const ref = rs.ackAttemptAt ?? rs.rec.at;
    const s = seen.get(rs.rec.p[0]);
    if (!s) continue;
    const up = (s.at - ref) / 1000;
    upper.push(up);
    lower.push(Math.max(0, (s.prevAt - ref) / 1000));
    const hour = new Date(ref).toISOString().slice(0, 13);
    hours.set(hour, [...(hours.get(hour) ?? []), up]);
    const phase = phaseOf(c, state, ref);
    phases.set(phase, [...(phases.get(phase) ?? []), up]);
  }
  return {
    table,
    probes,
    seen: upper.length,
    upper: quantiles(upper),
    lower: quantiles(lower),
    byHour: [...hours.entries()]
      .sort()
      .map(([hour, v]) => ({ hour, q: quantiles(v) as Quantiles })),
    byPhase: Object.fromEntries(
      ["steady", "burst", "deploy", "fault"].map((p) => [p, quantiles(phases.get(p) ?? [])]),
    ),
  };
}

export interface LoadStats {
  readonly trafficSeconds: number;
  readonly downtimeSeconds: number;
  readonly events: number;
  readonly requests: number;
  readonly steadyRate: number;
  readonly bursts: { readonly startS: number; readonly rate: number }[];
  readonly gzipShare: number;
  readonly meanBatch: number;
  readonly profiles: Record<string, number>;
}

export function loadStats(state: RunState): LoadStats {
  const c = state.config as RunConfig;
  const traffic = [...state.requests.values()].filter((rs) => rs.rec.e && rs.attempts > 0);
  const first = traffic.reduce((m, rs) => Math.min(m, rs.rec.at), Number.POSITIVE_INFINITY);
  const last = traffic.reduce((m, rs) => Math.max(m, rs.rec.at), 0);
  // Downtime: from each interrupted stop to the next resume.
  let downtime = 0;
  for (const stop of state.stops) {
    if (stop.reason === "complete") continue;
    const resume = state.resumes.find((r) => r.at >= stop.at);
    if (resume) downtime += (resume.at - stop.at) / 1000;
  }
  const windows = burstWindows(c);
  const perSecond = new Map<number, number>();
  let gz = 0;
  const profiles: Record<string, number> = {};
  for (const rs of traffic) {
    const s = Math.floor((rs.rec.at - c.startedAt) / 1000);
    perSecond.set(s, (perSecond.get(s) ?? 0) + (rs.rec.e?.[1] ?? 0));
    if (rs.rec.gzip) gz++;
    profiles[rs.rec.profile] = (profiles[rs.rec.profile] ?? 0) + 1;
  }
  const inBurst = (s: number) => windows.some((w) => s >= w.startS && s < w.endS);
  let steadyEvents = 0;
  let steadySeconds = 0;
  const lastS = Math.floor((last - c.startedAt) / 1000);
  const firstS = Math.floor((first - c.startedAt) / 1000);
  for (let s = Math.max(0, firstS); s <= lastS; s++) {
    if (inBurst(s)) continue;
    steadySeconds++;
    steadyEvents += perSecond.get(s) ?? 0;
  }
  const bursts = windows
    .filter((w) => w.startS <= lastS)
    .map((w) => {
      let n = 0;
      for (let s = w.startS; s < w.endS; s++) n += perSecond.get(s) ?? 0;
      return { startS: w.startS, rate: n / Math.max(1, w.endS - w.startS) };
    });
  const events = traffic.reduce((a, rs) => a + (rs.rec.e?.[1] ?? 0), 0);
  return {
    trafficSeconds: traffic.length > 0 ? (last - first) / 1000 : 0,
    downtimeSeconds: downtime,
    events,
    requests: traffic.length,
    steadyRate: steadySeconds > 0 ? steadyEvents / Math.max(1, steadySeconds - downtime) : 0,
    bursts,
    gzipShare: traffic.length > 0 ? gz / traffic.length : 0,
    meanBatch: traffic.length > 0 ? events / traffic.length : 0,
    profiles,
  };
}

export interface ValidTrafficStats {
  readonly requests: number;
  readonly acked: number;
  readonly abandoned: number;
  readonly rejected: number;
  readonly attemptsByStatus: Record<string, number>;
}

export function validTraffic(state: RunState): ValidTrafficStats {
  const attemptsByStatus: Record<string, number> = {};
  let requests = 0;
  let acked = 0;
  let abandoned = 0;
  let rejected = 0;
  for (const rs of state.requests.values()) {
    if (!rs.rec.retry) continue;
    requests++;
    if (rs.final === "acked") acked++;
    else if (rs.final === "abandoned") abandoned++;
    else if (rs.final === "rejected") rejected++;
    rs.statuses.forEach((s, i) => {
      const k = `${s}${rs.codes[i] ? ` ${rs.codes[i]}` : ""}`;
      attemptsByStatus[k] = (attemptsByStatus[k] ?? 0) + 1;
    });
  }
  return { requests, acked, abandoned, rejected, attemptsByStatus };
}

export function faultChecks(state: RunState): FaultCheck[] {
  const c = state.config as RunConfig;
  const byKind = new Map<FaultKind, ReqState[]>();
  for (const rs of state.requests.values()) {
    const k = rs.rec.kind;
    if (k === "traffic" || k === "probe") continue;
    byKind.set(k, [...(byKind.get(k) ?? []), rs]);
  }
  return FAULT_KINDS.filter((k) => c.faultKinds.includes(k)).map((kind) => {
    const injections = state.faults.filter((f) => f.kind === kind && f.phase === "start").length;
    return checkFault(kind, injections, byKind.get(kind) ?? []);
  });
}

// --- criteria ----------------------------------------------------------------------------------

const DAY_S = 24 * 3600;

function fmt(n: number | null | undefined, digits = 1): string {
  return n === null || n === undefined || !Number.isFinite(n) ? "-" : n.toFixed(digits);
}

export function criteria(inp: ReportInputs): Criterion[] {
  const { state, recon, tail, workers, pipelines } = inp;
  const c = state.config as RunConfig;
  const load = loadStats(state);
  const lagE = probeLag(state, "events");
  const lagG = probeLag(state, "identity_edges");
  const faults = faultChecks(state);
  const valid = validTraffic(state);
  const out: Criterion[] = [];
  const nm = (
    id: string,
    name: string,
    core: boolean,
    threshold: string,
    why: string,
  ): Criterion => ({
    id,
    name,
    status: "NOT_MEASURED",
    core,
    threshold,
    measured: null,
    summary: why,
  });

  // C1 duration
  const effective = load.trafficSeconds - load.downtimeSeconds;
  // A rehearsal is held to its own configured length, the real run to 24 h.
  const required = c.mode === "short" ? 0.9 * c.durationS : DAY_S;
  out.push({
    id: "C1",
    name: "소크 시간",
    status: effective >= required ? "PASS" : "FAIL",
    core: false,
    threshold:
      c.mode === "short"
        ? `>= ${fmt(required / 60, 1)}분 (리허설)`
        : ">= 24h 트래픽 (중단 시간 제외)",
    measured: { traffic_hours: effective / 3600, downtime_seconds: load.downtimeSeconds },
    summary: `트래픽 ${fmt(effective / 3600, 2)}시간, 중단 ${fmt(load.downtimeSeconds, 0)}초`,
  });

  // C2 load profile
  const burstOk = load.bursts.every((b) => b.rate >= 0.9 * c.burstRate);
  const steadyOk = load.steadyRate >= 0.95 * c.steadyRate;
  out.push({
    id: "C2",
    name: "부하 프로필",
    status: steadyOk && burstOk && load.bursts.length > 0 ? "PASS" : "FAIL",
    core: false,
    threshold: `정상 >= ${0.95 * c.steadyRate}건/초, 버스트마다 >= ${0.9 * c.burstRate}건/초`,
    measured: {
      steady_rate: load.steadyRate,
      bursts: load.bursts.length,
      min_burst_rate: Math.min(...load.bursts.map((b) => b.rate), Number.POSITIVE_INFINITY),
    },
    summary: `정상 ${fmt(load.steadyRate)}건/초, 버스트 ${load.bursts.length}회 최저 ${fmt(Math.min(...load.bursts.map((b) => b.rate)))}건/초`,
  });

  // C3/C4 loss
  if (!recon) {
    out.push(
      nm(
        "C3",
        "응답한 이벤트 유실 (events)",
        true,
        "0",
        inp.reconError ?? "테이블 대조를 실행하지 않음",
      ),
    );
    out.push(
      nm(
        "C4",
        "응답한 엣지 유실 (identity_edges)",
        true,
        "0",
        inp.reconError ?? "테이블 대조를 실행하지 않음",
      ),
    );
  } else {
    const lost =
      recon.lanes.e.ackedMissing + recon.lanes.p.ackedMissing + recon.lanes.f.ackedMissing;
    out.push({
      id: "C3",
      name: "응답한 이벤트 유실 (events)",
      status: lost === 0 && recon.lanes.e.unexpectedIds === 0 ? "PASS" : "FAIL",
      core: true,
      threshold: "acked_missing = 0",
      measured: { lanes: recon.lanes, late: recon.lanes.e.ackedLate },
      summary: `응답 ${recon.lanes.e.acked}건 중 존재 ${recon.lanes.e.ackedPresent}, 유실 ${lost}, 늦게 도착 ${recon.lanes.e.ackedLate}, 미응답·존재 ${recon.lanes.e.notAckedPresent}, 원장 밖 ID ${recon.lanes.e.unexpectedIds}`,
    });
    out.push({
      id: "C4",
      name: "응답한 엣지 유실 (identity_edges)",
      status: recon.edges.missing === 0 && recon.edges.unexpected === 0 ? "PASS" : "FAIL",
      core: true,
      threshold: "acked identify 이벤트의 엣지 missing = 0",
      measured: recon.edges,
      summary: `기대 ${recon.edges.expected}, 존재 ${recon.edges.present}, 유실 ${recon.edges.missing}, 예상 밖 ${recon.edges.unexpected}`,
    });
  }

  // C5 freshness
  if (!lagE.upper) {
    out.push(
      nm(
        "C5",
        "조회 반영 지연 p95",
        true,
        "< 150초",
        "프로브 관측 없음 (SQL 자격 증명 없이 실행?)",
      ),
    );
  } else {
    const worstHour = Math.max(...lagE.byHour.map((h) => h.q.p95));
    const unseen = lagE.probes - lagE.seen;
    const pass = lagE.upper.p95 < 150 && unseen === 0;
    out.push({
      id: "C5",
      name: "조회 반영 지연 p95",
      status: pass ? (worstHour >= 150 ? "WARN" : "PASS") : "FAIL",
      core: true,
      threshold: "전체 p95 < 150초 (상한값 기준), 미관측 프로브 0",
      measured: {
        events: lagE,
        identity_edges: lagG,
        worst_hour_p95: worstHour,
        unseen_probes: unseen,
      },
      summary: `events p50 ${fmt(lagE.upper.p50)}s / p95 ${fmt(lagE.upper.p95)}s / max ${fmt(lagE.upper.max)}s (하한 p95 ${fmt(lagE.lower?.p95)}s), 최악 시간대 p95 ${fmt(worstHour)}s, 미관측 ${unseen}; edges p95 ${fmt(lagG.upper?.p95)}s`,
    });
  }

  // C6 schema violations isolated by the Worker
  if (!recon) {
    out.push(
      nm("C6", "스키마 위반 사전 격리", true, "0", inp.reconError ?? "테이블 대조를 실행하지 않음"),
    );
  } else {
    const ok =
      recon.rejectedLeaked === 0 && recon.batchMatesMissing === 0 && recon.limitedLeaked === 0;
    out.push({
      id: "C6",
      name: "스키마 위반 사전 격리",
      status: ok && recon.batchMatesChecked > 0 ? "PASS" : ok ? "NOT_MEASURED" : "FAIL",
      core: true,
      threshold: "x 레인 적재 0, 같은 배치 정상 이벤트 유실 0, 429 플러드 적재 0",
      measured: {
        rejected_leaked: recon.rejectedLeaked,
        batch_mates_checked: recon.batchMatesChecked,
        batch_mates_missing: recon.batchMatesMissing,
        limited_leaked: recon.limitedLeaked,
        x_sent: recon.lanes.x.sent,
      },
      summary: `불량 이벤트 ${recon.lanes.x.sent}건 중 적재 ${recon.rejectedLeaked}, 배치 동료 ${recon.batchMatesChecked}건 중 유실 ${recon.batchMatesMissing}, 제한된 플러드 적재 ${recon.limitedLeaked}`,
    });
  }

  // C7 Pipelines-side drops
  if (!pipelines?.available) {
    out.push(
      nm(
        "C7",
        "Pipelines 측 드롭 지표",
        true,
        "userErrors = 0, decodeErrors = 0",
        pipelines?.errors.length
          ? `GraphQL 오류: ${pipelines.errors.join("; ")}`
          : "GraphQL 데이터 없음 (Account Analytics Read 권한 필요)",
      ),
    );
  } else {
    const drops = pipelines.userErrorsTotal + pipelines.decodeErrors;
    out.push({
      id: "C7",
      name: "Pipelines 측 드롭 지표",
      status: drops === 0 ? "PASS" : "FAIL",
      core: true,
      threshold: "userErrors = 0, decodeErrors = 0",
      measured: pipelines,
      summary: `드롭 ${pipelines.userErrorsTotal} (${JSON.stringify(pipelines.userErrors)}), decodeErrors ${pipelines.decodeErrors}, recordsIn ${pipelines.recordsIn}`,
    });
  }

  // C8 fault expectations
  const notRun = faults.filter((f) => f.injections === 0).map((f) => f.kind);
  const failed = faults.filter((f) => f.injections > 0 && !f.ok).map((f) => f.kind);
  out.push({
    id: "C8",
    name: "장애 주입 기대 응답",
    status: failed.length > 0 ? "FAIL" : notRun.length > 0 ? "NOT_MEASURED" : "PASS",
    core: false,
    threshold: "종류마다 1회 이상 주입, 모든 응답이 기대값",
    measured: faults,
    summary: `실패 ${failed.join(", ") || "없음"}; 미실행 ${notRun.join(", ") || "없음"}`,
  });

  // C9 deploys
  const deployEnds = state.deploys.filter((d) => d.phase === "end");
  const ran = deployEnds.filter((d) => d.rc === 0);
  const deployLoss =
    recon?.windows
      .filter((w) => w.label.startsWith("deploy"))
      .reduce((a, w) => a + w.ackedMissing, 0) ?? null;
  out.push({
    id: "C9",
    name: "배포 중 트래픽 유지",
    status:
      ran.length === 0 || deployLoss === null
        ? "NOT_MEASURED"
        : deployLoss === 0 && ran.length === deployEnds.length
          ? "PASS"
          : "FAIL",
    core: false,
    threshold: "배포 1회 이상 성공, 배포 구간 응답 이벤트 유실 0",
    measured: { deploys: deployEnds, windows: recon?.windows ?? [] },
    summary: `배포 ${deployEnds.length}회 (성공 ${ran.length}), 배포 구간 유실 ${deployLoss ?? "-"}`,
  });

  // C10 CPU
  const cpuHours = workers?.hours.filter((h) => h.cpuP99Ms !== null && h.requests > 0) ?? [];
  const tailCpu = tail.cpuMsByHour;
  if (cpuHours.length === 0 && tailCpu.length === 0) {
    out.push(
      nm(
        "C10",
        "요청당 CPU ms 안정",
        true,
        "시간대별 p99 최대 <= 중앙값 x2, p50 최대 <= 중앙값 x1.5",
        workers?.errors.length ? `GraphQL 오류: ${workers.errors.join("; ")}` : "CPU 데이터 없음",
      ),
    );
  } else {
    const p50s =
      cpuHours.length > 0 ? cpuHours.map((h) => h.cpuP50Ms as number) : tailCpu.map((h) => h.q.p50);
    const p99s =
      cpuHours.length > 0 ? cpuHours.map((h) => h.cpuP99Ms as number) : tailCpu.map((h) => h.q.p99);
    const med = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] as number;
    const stable = Math.max(...p99s) <= 2 * med(p99s) && Math.max(...p50s) <= 1.5 * med(p50s);
    out.push({
      id: "C10",
      name: "요청당 CPU ms 안정",
      status: stable ? "PASS" : "FAIL",
      core: true,
      threshold: "시간대별 p99 최대 <= 중앙값 x2, p50 최대 <= 중앙값 x1.5",
      measured: {
        source:
          cpuHours.length > 0 ? "graphql workersInvocationsAdaptive" : "wrangler tail cpuTime",
        hours: cpuHours.length > 0 ? cpuHours : tailCpu,
        median_p50_ms: med(p50s),
        max_p50_ms: Math.max(...p50s),
        median_p99_ms: med(p99s),
        max_p99_ms: Math.max(...p99s),
      },
      summary: `p50 중앙값 ${fmt(med(p50s), 2)}ms (최대 ${fmt(Math.max(...p50s), 2)}), p99 중앙값 ${fmt(med(p99s), 2)}ms (최대 ${fmt(Math.max(...p99s), 2)})`,
    });
  }

  // C11 Worker log counters vs ledger
  if (!tail.available) {
    out.push(
      nm(
        "C11",
        "Worker 로그 카운터 대조",
        false,
        "격리 카운터 = 원장 불량 이벤트 수",
        "tail 캡처 없음 (P2_TAIL_CMD)",
      ),
    );
  } else {
    let expectedRejected = 0;
    let ackedEvents = 0;
    for (const rs of state.requests.values()) {
      if (rs.final !== "acked") continue;
      if (rs.rec.kind === "schema_violation" && rs.rec.x) expectedRejected += rs.rec.x[1];
      ackedEvents += (rs.rec.e?.[1] ?? 0) + (rs.rec.p?.[1] ?? 0) + (rs.rec.f?.[1] ?? 0);
    }
    const attempts = [...state.requests.values()].reduce((a, rs) => a + rs.statuses.length, 0);
    const coverage = attempts > 0 ? tail.requestLines / attempts : 0;
    const match = tail.rejectedOn200Total === expectedRejected;
    out.push({
      id: "C11",
      name: "Worker 로그 카운터 대조",
      status: match && coverage >= 0.99 ? "PASS" : coverage < 0.99 ? "WARN" : "FAIL",
      core: false,
      threshold: "200 응답의 rejected 합 = 원장 불량 이벤트 수, tail 커버리지 >= 99%",
      measured: {
        tail_coverage: coverage,
        rejected_on_200: tail.rejectedOn200,
        expected_rejected: expectedRejected,
        quarantined_send_layer: tail.quarantinedTotal,
        sent_rows: tail.sentRows,
        acked_events_ledger: ackedEvents,
        send_outcomes: tail.sendOutcomes,
      },
      summary: `격리 ${tail.rejectedOn200Total} vs 원장 ${expectedRejected}, 전송 행 ${tail.sentRows.events} vs 응답 이벤트 ${ackedEvents}, tail 커버리지 ${fmt(coverage * 100)}%`,
    });
  }

  // C12 duplicates
  if (!recon) {
    out.push(
      nm(
        "C12",
        "중복률",
        false,
        "<= 1% (브리프 v1+ 스케일 모듈 임계값)",
        inp.reconError ?? "대조 없음",
      ),
    );
  } else {
    const d = recon.duplicates;
    out.push({
      id: "C12",
      name: "중복률",
      status: d.rate <= 0.01 ? "PASS" : "WARN",
      core: false,
      threshold: "<= 1% (브리프 v1+ 스케일 모듈 임계값; 초과는 WARN)",
      measured: d,
      summary: `중복 행 ${d.duplicateRows} (${fmt(d.rate * 100, 3)}%), 하네스 재전송 ${d.retryDuplicateIds}, 플랫폼 ${d.platformDuplicateIds}`,
    });
  }

  // C13 valid traffic handling
  const unexpected4xx = Object.entries(valid.attemptsByStatus)
    .filter(([k]) => /^4\d\d/.test(k) && !k.startsWith("429"))
    .reduce((a, [, v]) => a + v, 0);
  out.push({
    id: "C13",
    name: "정상 트래픽 응답",
    status:
      unexpected4xx > 0 || valid.rejected > 0 ? "FAIL" : valid.abandoned > 0 ? "WARN" : "PASS",
    core: false,
    threshold: "정상 요청의 429 외 4xx = 0, 포기 요청 0",
    measured: valid,
    summary: `요청 ${valid.requests}, 응답 ${valid.acked}, 포기 ${valid.abandoned}, 거부 ${valid.rejected}, 4xx ${unexpected4xx}`,
  });

  return out;
}

export interface Verdict {
  readonly code: string;
  readonly failed_checks: string[];
  readonly next_action: string;
}

export function verdict(list: readonly Criterion[], mode: RunConfig["mode"]): Verdict {
  const failedCore = list.filter((c) => c.core && c.status === "FAIL").map((c) => c.id);
  const failedOther = list.filter((c) => !c.core && c.status === "FAIL").map((c) => c.id);
  const unmeasured = list.filter((c) => c.status === "NOT_MEASURED").map((c) => c.id);
  const warned = list.filter((c) => c.status === "WARN").map((c) => c.id);
  const failed = [...failedCore, ...failedOther];
  if (mode === "short") {
    return {
      code: failed.length === 0 ? "REHEARSAL_OK" : "REHEARSAL_ISSUES",
      failed_checks: failed,
      next_action:
        failed.length === 0
          ? "리허설 통과: 24시간 소크를 시작할 수 있음 (리허설 결과는 게이트 판정이 아님)"
          : "리허설 문제 해결 후 다시 리허설",
    };
  }
  if (failedCore.some((id) => id === "C3" || id === "C4" || id === "C5" || id === "C7")) {
    return {
      code: "NO_GO_POC2",
      failed_checks: failed,
      next_action:
        "수집 경로 기준 미달. 유실 샘플로 Worker 결함인지 플랫폼 문제인지 먼저 가린 뒤, 플랫폼 문제면 브리프 결정 규칙대로 VPS + DuckLake 대안(olup/porcupine 평가 선행) 회귀 검토",
    };
  }
  if (failed.length > 0) {
    return {
      code: "FIX_AND_RERUN_POC2",
      failed_checks: failed,
      next_action: "Worker 또는 실행 환경의 실패 항목을 고친 뒤 소크 재실행",
    };
  }
  if (unmeasured.length > 0) {
    return {
      code: "INCOMPLETE_POC2",
      failed_checks: unmeasured,
      next_action: "미측정 항목의 입력(권한·명령)을 갖춰 재검증 또는 재실행",
    };
  }
  return {
    code: warned.length > 0 ? "GO_POC2_WITH_WARNINGS" : "GO_POC2",
    failed_checks: warned,
    next_action: "PoC 2 통과: 수집 경로(Cloudflare Workers + Pipelines) 확정",
  };
}

// --- writers -----------------------------------------------------------------------------------

export function reportJson(inp: ReportInputs): Record<string, unknown> {
  const c = inp.state.config as RunConfig;
  const list = criteria(inp);
  const recon = inp.recon;
  return {
    generated_at: inp.generatedAt.toISOString(),
    run_id: c.runId,
    mode: c.mode,
    project_id: c.projectId,
    namespace: c.namespace,
    started_at: new Date(c.startedAt).toISOString(),
    completed: inp.state.completed(),
    verdict: verdict(list, c.mode),
    results: list,
    load: loadStats(inp.state),
    freshness: {
      events: probeLag(inp.state, "events"),
      identity_edges: probeLag(inp.state, "identity_edges"),
    },
    reconciliation: recon && {
      ...recon,
      query_cost: {
        queries: recon.queries.length,
        bytes_scanned: recon.queries.reduce((a, q) => a + (q.bytesScanned ?? 0), 0),
      },
    },
    reconciliation_error: inp.reconError,
    tail: inp.tail,
    workers: inp.workers,
    pipelines: inp.pipelines,
    config: { ...c, ingestUrl: "[omitted]", sendfailUrl: c.sendfailUrl ? "[omitted]" : null },
  };
}

const STATUS_KO: Record<Status, string> = {
  PASS: "PASS",
  FAIL: "**FAIL**",
  WARN: "WARN",
  NOT_MEASURED: "미측정",
};

export function reportMarkdown(json: Record<string, unknown>): string {
  const v = json.verdict as Verdict;
  const results = json.results as Criterion[];
  const load = json.load as LoadStats;
  const fresh = json.freshness as { events: LagStats; identity_edges: LagStats };
  const recon = json.reconciliation as
    | (Reconciliation & { query_cost: { queries: number; bytes_scanned: number } })
    | null;
  const counts = results.reduce<Record<string, number>>((a, r) => {
    a[r.status] = (a[r.status] ?? 0) + 1;
    return a;
  }, {});
  const lines: string[] = [];
  lines.push("# Hapsu PoC 2 — Pipelines 2세트 적재·신선도·사전 검증 소크 리포트", "");
  lines.push(
    `- **판정**: **\`${v.code}\`** — ${v.next_action}`,
    `- 항목: PASS ${counts.PASS ?? 0} / WARN ${counts.WARN ?? 0} / FAIL ${counts.FAIL ?? 0} / 미측정 ${counts.NOT_MEASURED ?? 0}${v.failed_checks.length ? ` (해당: ${v.failed_checks.join(", ")})` : ""}`,
    `- 실행 ID \`${json.run_id}\` · 모드 \`${json.mode}\` · 시작 ${json.started_at} (UTC) · 정상 종료 ${json.completed ? "예" : "아니오"}`,
    `- 프로젝트 \`${json.project_id}\` · 네임스페이스 \`${json.namespace}\` · 생성 ${json.generated_at}`,
    "",
  );
  if (json.mode === "short") {
    lines.push(
      "> 짧은 리허설 실행입니다. 24시간 기준을 적용하지 않으며 게이트 판정으로 쓰지 않습니다.",
      "",
    );
  }
  lines.push("## 통과 기준", "", "| # | 항목 | 결과 | 기준 | 실측 |", "|---|---|---|---|---|");
  for (const r of results) {
    lines.push(
      `| ${r.id} | ${r.name}${r.core ? " (브리프 기준)" : ""} | ${STATUS_KO[r.status]} | ${r.threshold} | ${r.summary.replaceAll("|", "\\|")} |`,
    );
  }
  lines.push("", "## 부하", "");
  lines.push(
    `- 이벤트 ${load.events.toLocaleString()}건 / 요청 ${load.requests.toLocaleString()}건 (평균 배치 ${load.meanBatch.toFixed(1)}건, gzip ${(load.gzipShare * 100).toFixed(1)}%)`,
    `- 정상 구간 ${load.steadyRate.toFixed(1)}건/초, 버스트 ${load.bursts.length}회: ${load.bursts.map((b) => `${b.rate.toFixed(0)}`).join(", ") || "-"}건/초`,
    `- 프로필별 요청: ${Object.entries(load.profiles)
      .map(([k, n]) => `${k} ${n}`)
      .join(", ")}`,
    "",
  );
  if (recon) {
    const e = recon.lanes.e;
    lines.push("## 원장 대조 (events, 레인 e)", "", "| 구분 | 건수 |", "|---|---|");
    for (const [k, n] of [
      ["보냄", e.sent],
      ["응답(2xx)", e.acked],
      ["응답·존재", e.ackedPresent],
      ["**응답·유실**", e.ackedMissing],
      ["응답·늦게 도착", e.ackedLate],
      ["미응답·존재 (at-least-once 허용)", e.notAckedPresent],
      ["미응답·부재", e.notAckedAbsent],
      ["원장 밖 ID", e.unexpectedIds],
    ] as const) {
      lines.push(`| ${k} | ${n.toLocaleString()} |`);
    }
    const d = recon.duplicates;
    lines.push(
      "",
      `- 중복 행 ${d.duplicateRows} (${(d.rate * 100).toFixed(3)}%): 하네스 재전송 ID ${d.retryDuplicateIds}, 한 번만 보낸 ID ${d.platformDuplicateIds}${d.consistent ? "" : " (목록과 집계 불일치)"}`,
      `- 엣지: 기대 ${recon.edges.expected}, 존재 ${recon.edges.present}, 유실 ${recon.edges.missing}, 미응답·존재 ${recon.edges.notAckedPresent}, 중복 행 ${recon.edges.duplicateRows}`,
      `- 블록 ${recon.blocks.total}개 (집계로 확정 ${recon.blocks.complete}, ID 목록 조회 ${recon.blocks.drilled}); 쿼리 ${recon.query_cost.queries}회, 스캔 ${(recon.query_cost.bytes_scanned / 1e6).toFixed(1)} MB`,
      "",
    );
    if (recon.missingSamples.length > 0) {
      lines.push(
        "### 유실 샘플 (최대 100)",
        "",
        "| 레인 | seq | 요청 | 종류 | 응답 상태 |",
        "|---|---|---|---|---|",
      );
      for (const m of recon.missingSamples.slice(0, 20)) {
        lines.push(
          `| ${m.lane} | ${m.seq} | ${m.request} | ${m.kind} | ${m.statuses.join(", ")} |`,
        );
      }
      lines.push("");
    }
  } else {
    lines.push(
      "## 원장 대조",
      "",
      `실행하지 않음: ${json.reconciliation_error ?? "SQL 자격 증명 없음"}`,
      "",
    );
  }
  lines.push("## 신선도 (프로브)", "");
  for (const l of [fresh.events, fresh.identity_edges]) {
    lines.push(
      `- \`${l.table}\`: 프로브 ${l.probes}, 관측 ${l.seen}; 상한 p50 ${fmt(l.upper?.p50)}s / p95 ${fmt(l.upper?.p95)}s / max ${fmt(l.upper?.max)}s; 하한 p95 ${fmt(l.lower?.p95)}s; 구간별 p95 ${Object.entries(
        l.byPhase,
      )
        .map(([k, q]) => `${k} ${fmt(q?.p95)}`)
        .join(", ")}`,
    );
  }
  if (fresh.events.byHour.length > 0) {
    lines.push("", "| 시간(UTC) | n | p50 | p95 | max |", "|---|---|---|---|---|");
    for (const h of fresh.events.byHour) {
      lines.push(`| ${h.hour} | ${h.q.n} | ${fmt(h.q.p50)} | ${fmt(h.q.p95)} | ${fmt(h.q.max)} |`);
    }
  }
  lines.push(
    "",
    "## 장애 주입",
    "",
    "| 종류 | 주입 | 요청 | 기대와 다름 | 판정 | 응답 분포 |",
    "|---|---|---|---|---|---|",
  );
  const c8 = results.find((r) => r.id === "C8");
  for (const f of (c8?.measured as FaultCheck[]) ?? []) {
    lines.push(
      `| ${f.kind} | ${f.injections} | ${f.requests} | ${f.unexpected} | ${f.ok ? "OK" : f.injections === 0 ? "미실행" : "**불일치**"} | ${Object.entries(
        f.statuses,
      )
        .map(([k, n]) => `${k}: ${n}`)
        .join("; ")} |`,
    );
  }
  lines.push(
    "",
    "## 측정 방법과 한계",
    "",
    "- 응답(acknowledged)은 2xx 응답을 받은 시도가 하나 이상 있는 요청입니다. 429(설계된 제한), 503, 5xx, 타임아웃은 미응답이며 SDK처럼 재시도합니다.",
    "- 신선도는 프로브를 응답받은 시도의 시작 시각부터, 처음 보인 폴링 시각까지입니다(상한). 하한은 직전 폴링 시각 기준입니다.",
    "- 블록 집계(COUNT/COUNT DISTINCT)가 보낸 seq 수와 같으면 블록 전체가 존재한다고 확정하고, 다르면 ID 목록으로 정확히 대조합니다.",
    "- CPU는 GraphQL `workersInvocationsAdaptive`(적응 샘플링) 시간대별 분위수, 없으면 tail `cpuTime`입니다.",
    "",
  );
  return lines.join("\n");
}
