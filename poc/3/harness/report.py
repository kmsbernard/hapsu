"""report.json and report.md (Korean, verdict first) from the state file and results/.

One entry per pass criterion of brief 6.8 PoC 3 (plus the Workflows measurement asked by work
plan decision 7), each with the measured value, the threshold and a verdict:
PASS, WARN, FAIL, PENDING (its phase has not run yet), INCONCLUSIVE (ran, but the setup did
not create the condition the criterion needs, e.g. no Pipelines commit inside the window).
"""

from __future__ import annotations

import json
import statistics
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from harness import checks, cloud, data
from harness.env import TABLES, State, dump, iso

INSTANCE_MEMORY_MB = {"standard-1": 4096, "basic": 1024}
PREPARE_MIN_S = 150
TTL_MAX_S = 30


def _verdict(ok: bool | None, *, warn: bool = False) -> str:
    if ok is None:
        return "PENDING"
    if not ok:
        return "FAIL"
    return "WARN" if warn else "PASS"


def _entry(cid: str, title: str, measured: Any, threshold: str, verdict: str, note: str = "") -> dict[str, Any]:
    return {"id": cid, "criterion": title, "measured": measured, "threshold": threshold, "verdict": verdict, "note": note}


def _days_le(d: dict[str, Any], last: str) -> dict[str, Any]:
    return {k: v for k, v in d.items() if k <= last}


class Ctx:
    def __init__(self, st: State) -> None:
        self.st = st
        self.d0 = date.fromisoformat(st.data["setup_day"])
        self.profile = data.PROFILES[st.data["profile"]]
        self.run = st.data.get("phases", {}).get("run", {})
        self.setup = st.data.get("phases", {}).get("setup", {})
        self.ttl_inst = st.read_result("run-ttl-instance.json")
        self.gdpr_inst = st.read_result("run-gdpr-instance.json")
        self.batch_report = st.read_result("run-batch-report.json")
        self.batch_state = st.read_result("run-batch-state.json")
        self.pre_sql = st.read_result("pre-sql.json")
        self.post_sql = st.read_result("post-sql.json")
        self.gdpr_steps = cloud.step_rows(self.gdpr_inst) if self.gdpr_inst else []
        self.ttl_steps = cloud.step_rows(self.ttl_inst) if self.ttl_inst else []

    @property
    def eligible_through(self) -> str | None:
        return (self.batch_report or {}).get("eligible_through_day")

    def commit_ts(self, table: str) -> float | None:
        tail = self.run.get("tail") or {}
        return (tail.get(table) or {}).get("commit_ts_ms")

    def ttl_step(self) -> dict[str, Any] | None:
        """The TTL job step. Step output from the API is cut at ~1 kB, so the report and exec
        time come from the instance output (the Workflow returns the step result)."""
        step = next((s for s in self.ttl_steps if s["name"] == "ttl"), None)
        out = (self.ttl_inst or {}).get("output")
        out = cloud._step_output(out)
        if step is not None and isinstance(out.get("report"), dict) and not out.get("truncated"):
            step = {**step, "report": out["report"], "exec_ms": out.get("durationMs", step["exec_ms"])}
        return step

    def first(self, prefix: str) -> dict[str, Any] | None:
        rows = [s for s in self.gdpr_steps if (s["name"] or "").startswith(prefix) and s["start_ms"]]
        return min(rows, key=lambda s: s["start_ms"]) if rows else None

    def last(self, prefix: str) -> dict[str, Any] | None:
        rows = [s for s in self.gdpr_steps if (s["name"] or "").startswith(prefix) and s["start_ms"]]
        return max(rows, key=lambda s: s["start_ms"]) if rows else None


# ---------------------------------------------------------------- criteria


def c_ttl(c: Ctx) -> dict[str, Any]:
    title = "TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초"
    if not c.ttl_inst:
        return _entry("ttl_under_30s", title, None, f"< {TTL_MAX_S} s", "PENDING")
    step = c.ttl_step()
    rep = (step or {}).get("report") or {}
    statuses = [t.get("status") for t in rep.get("tables", [])]
    cutoff = rep.get("cutoff_day")
    post = c.run.get("post", {}).get("tables", {})
    leftover = {t: [d for d in (post.get(t, {}).get("days") or {}) if cutoff and d < cutoff] for t in TABLES}
    dropped = {t.get("table", "?"): {"partitions": len(t.get("partitions", [])), "rows": t.get("rows"),
               "added_files": ((t.get("snapshot") or {}).get("summary") or {}).get("added-data-files")}
               for t in rep.get("tables", [])}  # fmt: skip
    exec_s = (step or {}).get("exec_ms", 0) / 1000 if step and step.get("exec_ms") else None
    measured = {
        "job_exec_s": exec_s, "job_internal_s": (rep.get("duration_ms") or 0) / 1000 if rep else None,
        "step_wall_s_incl_cold_start": (step or {}).get("wall_ms", 0) / 1000 if step and step.get("wall_ms") else None,
        "instance_status": c.ttl_inst.get("status"), "cutoff_day": cutoff, "statuses": statuses,
        "dropped": dropped, "partitions_older_than_cutoff_left": {t: len(v) for t, v in leftover.items()},
    }  # fmt: skip
    ok = (c.ttl_inst.get("status") == "complete" and exec_s is not None and exec_s < TTL_MAX_S
          and statuses and all(s == "dropped" for s in statuses) and not any(leftover.values()))  # fmt: skip
    return _entry("ttl_under_30s", title, measured, f"< {TTL_MAX_S} s, both tables `dropped`, metadata-only",
                  _verdict(bool(ok)), "측정값은 컨테이너 안 잡 프로세스 시간(exec). 콜드 스타트 포함 스텝 시간은 별도 표기")  # fmt: skip


def prepare_window(c: Ctx, table: str) -> dict[str, Any] | None:
    first = c.first(f"rewrite {table}/")
    commit = c.last(f"commit {table}")
    if not first or not commit:
        return None
    start, end = first["start_ms"], commit["start_ms"]
    snaps = c.st.read_result(f"post-{table}-snapshots.json") or []
    pipe = [s for s in snaps if s["job"] is None and s["loader"] is None and start <= s["ts_ms"] <= end]
    rep_commit = (((c.batch_report or {}).get("tables") or {}).get(table) or {}).get("commit") or {}
    return {"prepare_window_s": round((end - start) / 1000, 1), "pipelines_commits_in_window": len(pipe),
            "snap_changed": rep_commit.get("snap_changed"), "commit_ms": rep_commit.get("commit_ms"),
            "attempts": rep_commit.get("attempts"), "conflicts": len(rep_commit.get("conflicts") or [])}  # fmt: skip


def c_concurrent(c: Ctx) -> dict[str, Any]:
    title = "준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공"
    if not c.gdpr_inst:
        return _entry("concurrent_commit_snap_changed", title, None, "window ≥ 150 s, snap_changed=True, committed", "PENDING")
    status = c.gdpr_inst.get("status")
    w = {t: prepare_window(c, t) for t in TABLES}
    measured = {"instance_status": status, **{t: v for t, v in w.items()}}
    ev = w.get("events")
    errors = [e for s in c.gdpr_steps if (s["name"] or "").startswith("commit") for e in s["errors"]]
    measured["commit_step_errors"] = errors[:5]
    if status != "complete" or not ev:
        conflict = any("StalePrepare" in e or "conflict" in e.lower() or "CommitFailed" in e for e in errors)
        return _entry("concurrent_commit_snap_changed", title, measured, "window ≥ 150 s, snap_changed=True, committed",
                      "FAIL" if conflict else "INCONCLUSIVE",
                      "커밋 충돌로 실패하면 브리프 폴백 규칙 대상" if conflict else "커밋 이전 단계에서 멈춤: 원인 확인 후 재실행")  # fmt: skip
    if ev["prepare_window_s"] < PREPARE_MIN_S or ev["pipelines_commits_in_window"] < 1:
        return _entry("concurrent_commit_snap_changed", title, measured, "window ≥ 150 s, snap_changed=True, committed",
                      "INCONCLUSIVE", "준비 구간이 짧거나 그 사이 Pipelines 커밋이 없어 조건이 만들어지지 않음")  # fmt: skip
    ok = ev["snap_changed"] is True
    return _entry("concurrent_commit_snap_changed", title, measured, "window ≥ 150 s, snap_changed=True, committed",
                  _verdict(ok), "events 기준 판정, identity_edges는 함께 기록")  # fmt: skip


def _target_ok(sql: dict[str, Any] | None, last: str) -> tuple[int | None, int]:
    if not sql:
        return None, 0
    by = sql["scenario_by_day"]
    within = sum(v.get("target", 0) for d, v in by.items() if d <= last)
    after = sum(v.get("target", 0) for d, v in by.items() if d > last)
    return within, after


def c_user_deleted(c: Ctx) -> dict[str, Any]:
    title = "365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함)"
    thr = "대상 행 0 (재작성한 파티션 전체), PostHog user_id NULL 행 포함"
    if not (c.post_sql and c.eligible_through):
        return _entry("gdpr_365_day_user_deleted", title, None, thr, "PENDING")
    last = c.eligible_through
    pre_by = c.pre_sql["scenario_by_day"]
    days = sorted(d for d, v in pre_by.items() if v.get("target", 0) > 0)
    within, after = _target_ok(c.post_sql, last)
    deferred = sum(x.get("matched_rows", 0) for x in (c.batch_report or {}).get("deferred", []) if x.get("table") == "events")
    edges_left = [e for e in c.post_sql["edges"] if e["day"] <= last and data.T in (e["from"], e["to"])]
    day_s = c.setup.get("day_s_landed") or {}
    ttl_rep = (c.ttl_step() or {}).get("report") or {}
    cutoff = ttl_rep.get("cutoff_day") or "0000-00-00"
    rewritten_days = {d for d in c.pre_sql["rows_by_day"] if cutoff <= d <= last}
    delta = {d: v.get("target", 0) for d, v in pre_by.items()}
    kept = checks.compare_counts(c.pre_sql["rows_by_day"], c.post_sql["rows_by_day"], delta, rewritten_days)
    measured = {
        "target_rows_before": sum(v.get("target", 0) for v in pre_by.values()),
        "target_user_id_null_before": sum(v.get("target_user_id_null", 0) for v in pre_by.values()),
        "target_days_before": len(days), "target_span_days": (date.fromisoformat(days[-1]) - date.fromisoformat(days[0])).days + 1 if days else 0,
        "eligible_through_day": last, "target_rows_left_in_rewritten_partitions": within,
        "target_rows_in_newer_partitions": after, "deferred_rows_reported": deferred,
        "target_edges_left_in_rewritten_partitions": len(edges_left),
        "day_s_rows_via_posthog_adapter": day_s,
        "kept_rows_exact": {"days_compared": kept["days"], "mismatches": dict(list(kept["mismatches"].items())[:5])},
    }  # fmt: skip
    ok = (within == 0 and not edges_left and measured["target_user_id_null_before"] > 0 and after == deferred
          and kept["ok"] and kept["days"] > 0)  # fmt: skip
    return _entry("gdpr_365_day_user_deleted", title, measured, thr, _verdict(ok),
                  "닫힌 파티션(48시간)만 재작성; 더 새 파티션의 행은 job이 deferred로 보고하고 다음 주 배치가 처리")  # fmt: skip


def c_shared(c: Ctx) -> dict[str, Any]:
    title = "공용 기기(익명 ID 1개에 2명 연결): 타 유저 데이터 무손상"
    thr = "SH 익명 행·B 행·이웃 N 행 불변, SH→T 묘비, SH→B 유지"
    if not c.post_sql:
        return _entry("shared_device_other_user_intact", title, None, thr, "PENDING")
    pre, post = c.pre_sql["scenario_totals"], c.post_sql["scenario_totals"]
    keys = ("shared_anon", "other_user_b", "neighbour")
    edges = c.post_sql["edges"]
    sh_b = any(e["from"] == data.SH and e["to"] == data.B for e in edges)
    sh_t = any(e["from"] == data.SH and e["to"] == data.T for e in edges)
    stones = [e for e in edges if e["from"] == data.SH and e["to"].startswith("hapsu:erased:")]
    measured = {**{k: {"before": pre.get(k, 0), "after": post.get(k, 0)} for k in keys},
                "edge_SH_to_B_kept": sh_b, "edge_SH_to_T_left": sh_t, "tombstones_for_SH": len(stones),
                "conflicts_reported": (c.batch_report or {}).get("conflicts")}  # fmt: skip
    ok = all(pre.get(k, 0) == post.get(k, 0) and pre.get(k, 0) > 0 for k in keys) and sh_b and not sh_t and len(stones) == 1
    return _entry("shared_device_other_user_intact", title, measured, thr, _verdict(ok))


def c_inject(c: Ctx) -> dict[str, Any]:
    title = "커밋 실패 주입: 고아 파일 0 (자가 정리)"
    thr = "거부·결과불명 후 정리 시 job 파일 0, 응답 유실 시 참조 파일 손실 0, 최종 고아 0"
    inj = c.setup.get("inject")
    if not inj:
        return _entry("commit_failure_no_orphans", title, None, thr, "PENDING")
    r = {x["mode"]: x for x in inj["rounds"]}
    rej, unk, lost = r.get("reject", {}), r.get("unknown", {}), r.get("lost", {})
    zero = lambda d: bool(d) and all(v == 0 for v in d.values())
    checks_ = {
        "reject_failed_not_landed": rej.get("commit_exit") != 0 and rej.get("commit_landed") is False,
        "reject_events_files_removed_by_commit": (rej.get("objects_after_failure") or {}).get("events") == 0,
        "reject_all_files_gone_after_abort": zero(rej.get("objects_after_abort")),
        "unknown_failed_not_landed": unk.get("commit_exit") != 0 and unk.get("commit_landed") is False,
        "unknown_all_files_gone_after_abort": zero(unk.get("objects_after_abort")),
        "lost_response_landed": lost.get("commit_landed") is True,
        "lost_response_no_referenced_file_deleted": lost.get("referenced_replacements_missing") == 0
        and lost.get("referenced_replacements", 0) > 0,
        "batch_finished_after_failures": (inj.get("finish") or {}).get("finalize_status") in ("finalized", "noop"),
        "final_orphans_zero": inj.get("final_orphans") == 0,
        "inject_user_rows_gone": (inj.get("rows_after") or {}).get("inject_target") == 0,
        "kept_rows_intact": (inj.get("rows_after") or {}).get("inject_keep") == (inj.get("seeded", {}).get("truth") or {}).get("inject_keep"),
        "compaction_restored": all(v == "enabled" for v in (inj.get("compaction_final") or {}).values()),
    }  # fmt: skip
    measured = {"checks": checks_, "rounds": [{k: x.get(k) for k in ("mode", "replacement_objects_written", "commit_exit",
                "commit_landed", "objects_after_failure", "objects_after_abort", "referenced_replacements",
                "referenced_replacements_missing", "marker_objects_after_abort")} for x in inj["rounds"]],
                "final_orphans": inj.get("final_orphans"), "final_marker_objects": inj.get("final_marker_objects")}  # fmt: skip
    markers = inj.get("final_marker_objects") or 0
    note = "실제 카탈로그 앞 로컬 TLS 프록시가 job 커밋 요청만 실패시킴(제품 코드 무변경)."
    if markers:
        note += (f" Parquet 고아는 0이지만 job 접두사 아래 0바이트 디렉터리 마커 객체 {markers}개가 남음"
                 "(pyarrow S3 파일시스템이 파일 삭제 후 빈 상위 '디렉터리'를 표시하려고 쓰는 객체로 보임): WARN")
    return _entry("commit_failure_no_orphans", title, measured, thr, _verdict(all(checks_.values()), warn=bool(markers)), note)


def _units(c: Ctx) -> list[dict[str, Any]]:
    """Per rewrite unit: bytes, rows, files, step wall/exec time, process peak memory."""
    s = c.batch_state or {}
    hist = {h.get("unit"): h for h in s.get("history", []) if h.get("action") == "rewrite" and h.get("unit")}
    walls: dict[str, dict[str, Any]] = {}
    for st in c.gdpr_steps:
        n = st["name"] or ""
        if n.startswith("rewrite ") and st["success"]:
            walls[n.split(" ", 1)[1].split(" (", 1)[0]] = st
    dense = {(c.d0 + timedelta(days=o)).isoformat() for o in c.profile.dense_days}
    out = []
    for key, u in (s.get("units") or {}).items():
        step = walls.get(key, {})
        out.append({"unit": key, "table": u["table"], "day": u["day"], "dense": u["day"] in dense,
                    "files_read": u.get("files_read"), "bytes_read": u.get("bytes_read", 0),
                    "bytes_written": u.get("bytes_written", 0), "rows_deleted": u.get("rows_deleted", 0),
                    "wall_s": (step.get("wall_ms") or 0) / 1000, "exec_s": (step.get("exec_ms") or 0) / 1000,
                    "job_s": (hist.get(key, {}).get("duration_ms") or 0) / 1000,
                    "peak_memory_mb": hist.get(key, {}).get("peak_memory_mb")})  # fmt: skip
    return out


def _mean(xs: list[float]) -> float | None:
    return round(statistics.fmean(xs), 3) if xs else None


def extrapolation(c: Ctx) -> dict[str, Any]:
    units = _units(c)
    ev = [u for u in units if u["table"] == "events"]
    dense = [u for u in ev if u["dense"]]
    light = [u for u in ev if not u["dense"]]
    other_steps = [s for s in c.gdpr_steps if not (s["name"] or "").startswith("rewrite events/")]
    other_s = sum((s["wall_ms"] or 0) for s in other_steps) / 1000
    per = {
        "dense_units": len(dense), "light_units": len(light),
        "dense_mean": {k: _mean([u[k] for u in dense]) for k in ("bytes_read", "bytes_written", "wall_s", "exec_s", "job_s", "files_read")},
        "light_mean": {k: _mean([u[k] for u in light]) for k in ("bytes_read", "bytes_written", "wall_s", "exec_s", "job_s", "files_read")},
        "dense_peak_memory_mb": max([u["peak_memory_mb"] or 0 for u in dense], default=None),
        "all_peak_memory_mb": max([u["peak_memory_mb"] or 0 for u in units], default=None),
    }  # fmt: skip
    dm = per["dense_mean"]
    if dm["bytes_written"] is None:
        return {"per_unit": per, "at_100m_per_month": None}
    days = 365
    est = {
        "assumption": "하루 = 측정한 고밀도 하루(100M/월 = 3.3M 행/일, 128MB 목표 파일 4개); 대상 유저 행이 모든 파일에 있음(최악)",
        "rewrite_gb": round(days * dm["bytes_written"] / 1e9, 1),
        "read_gb": round(days * dm["bytes_read"] / 1e9, 1),
        "rewrite_steps_hours": round(days * dm["wall_s"] / 3600, 2),
        "total_hours": round((days * dm["wall_s"] + other_s) / 3600, 2),
        "peak_memory_mb": per["dense_peak_memory_mb"],
        "brief_estimate_gb": "90~280",
    }  # fmt: skip
    return {"per_unit": per, "non_events_rewrite_steps_s": round(other_s, 1), "at_100m_per_month": est}


def c_measured(c: Ctx) -> dict[str, Any]:
    title = "GDPR 1명 삭제: 총 재작성 GB·소요 시간·피크 메모리 측정"
    thr = "측정 완료; 피크 메모리 < 인스턴스 메모리의 80% (standard-1 4096 MiB)"
    rep = c.batch_report
    if not rep:
        return _entry("rewrite_gb_duration_memory", title, None, thr, "PENDING")
    t = rep.get("tables", {})
    inst = c.gdpr_inst or {}
    start, end = cloud._ms(inst.get("start")), cloud._ms(inst.get("end"))
    peak = rep.get("peak_memory_mb")
    measured = {
        "bytes_read_gb": round(sum(v.get("bytes_read", 0) for v in t.values()) / 1e9, 3),
        "bytes_rewritten_gb": round(sum(v.get("bytes_rewritten", 0) for v in t.values()) / 1e9, 3),
        "files_rewritten": {k: v.get("files_rewritten") for k, v in t.items()},
        "files_removed": {k: v.get("files_removed") for k, v in t.items()},
        "rows_deleted": {k: v.get("rows_deleted") for k, v in t.items()},
        "rows_tombstoned": {k: v.get("rows_tombstoned") for k, v in t.items()},
        "workflow_duration_s": round((end - start) / 1000, 1) if start and end else None,
        "job_duration_s_sum_of_units": round((rep.get("duration_ms") or 0) / 1000, 1),
        "peak_memory_mb": peak, "instance_memory_mb": INSTANCE_MEMORY_MB["standard-1"],
        "extrapolation": extrapolation(c),
    }  # fmt: skip
    ok = peak is not None
    warn = bool(peak and peak > 0.8 * INSTANCE_MEMORY_MB["standard-1"])
    return _entry("rewrite_gb_duration_memory", title, measured, thr, _verdict(ok, warn=warn))


def _hours_after_commit(c: Ctx, at: str) -> float | None:
    ts = c.commit_ts("events")
    if not ts:
        return None
    return round((datetime.fromisoformat(at).timestamp() * 1000 - ts) / 3.6e6, 1)


def c_recheck(c: Ctx) -> dict[str, Any]:
    title = "며칠 뒤 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음)"
    thr = "커밋 ≥48시간 뒤, 재작성 파티션의 일별 행 수 = 커밋 직후, 대상 0, COUNT = COUNT(DISTINCT) 불변"
    checks_ = (c.st.data.get("phases", {}).get("recheck") or {}).get("checks") or []
    if not checks_ or not c.post_sql:
        return _entry("recheck_no_resurrection", title, None, thr, "PENDING")
    last_check = checks_[-1]
    sql = c.st.read_result(f"recheck{last_check['n']}-sql.json")
    last = c.eligible_through
    at = last_check["at"]
    retention_from = (date.fromisoformat(at[:10]) - timedelta(days=364)).isoformat()
    post_days = {d: n for d, n in c.post_sql["rows_by_day"].items() if retention_from <= d <= last}
    now_days = {d: n for d, n in sql["rows_by_day"].items() if retention_from <= d <= last}
    changed = {d: {"post": post_days.get(d), "now": now_days.get(d)} for d in set(post_days) | set(now_days)
               if post_days.get(d) != now_days.get(d)}  # fmt: skip
    within, _ = _target_ok(sql, last)
    dist_post = (c.run.get("post") or {}).get("distinct") or {}
    dist_now = last_check.get("distinct") or {}
    dup = {d: v for d, v in dist_now.items() if v != dist_post.get(d)}
    hours = _hours_after_commit(c, at)
    measured = {"hours_after_commit": hours, "days_compared": len(post_days), "days_changed": len(changed),
                "changed_sample": dict(sorted(changed.items())[:5]), "target_rows_left": within,
                "distinct_check": dist_now, "distinct_changed": dup, "checks_run": len(checks_)}  # fmt: skip
    ok = not changed and within == 0 and not dup
    warn = hours is None or hours < 48
    return _entry("recheck_no_resurrection", title, measured, thr, _verdict(ok, warn=warn),
                  "48시간 이전 재조회는 WARN(리허설)" if warn else "")  # fmt: skip


def c_expiry(c: Ctx) -> dict[str, Any]:
    title = "스냅샷 만료(1d) 후 R2에서 옛 파일 객체 실제 소멸"
    thr = "잡이 테이블에서 뺀 파일(GDPR 원본 + TTL 드롭) 중 R2에 남은 것 0, job 고아 0"
    checks_ = (c.st.data.get("phases", {}).get("expire") or {}).get("checks") or []
    if not checks_:
        return _entry("old_files_gone_after_expiry", title, None, thr, "PENDING")
    last = checks_[-1]
    t = last["tables"]
    remaining = sum(v["still_in_r2"] for v in t.values())
    removed = sum(v["removed_by_jobs"] for v in t.values())
    orphans = sum(v["job_orphans"] for v in t.values())
    hours = _hours_after_commit(c, last["at"])
    measured = {"hours_after_commit": hours, "removed_by_jobs": removed, "still_in_r2": remaining,
                "job_orphans": orphans, "per_table": t, "checks_run": len(checks_)}  # fmt: skip
    if remaining == 0 and removed > 0 and orphans == 0:
        return _entry("old_files_gone_after_expiry", title, measured, thr, "PASS")
    if orphans == 0 and (hours is None or hours < 96):
        return _entry("old_files_gone_after_expiry", title, measured, thr, "PENDING",
                      "만료가 아직 돌지 않음: 12시간 뒤 `expire` 재실행")  # fmt: skip
    return _entry("old_files_gone_after_expiry", title, measured, thr, "FAIL")


def c_compaction(c: Ctx) -> dict[str, Any]:
    title = "컴팩션 일시 OFF → 2단계 커밋 → ON (events + identity_edges)"
    thr = "before=enabled, 잡 동안 disabled, 종료 후 enabled (서비스에서 재확인)"
    rep = c.batch_report
    if not rep:
        return _entry("compaction_paused_and_restored", title, None, thr, "PENDING")
    comp = rep.get("compaction") or {}
    service = {t: ((c.run.get("post") or {}).get("tables", {}).get(t, {}).get("compaction") or {}).get("state") for t in TABLES}
    measured = {t: {"before": (v.get("before") or {}).get("state"), "paused": (v.get("paused") or {}).get("state"),
                    "after": (v.get("after") or {}).get("state"), "waited_s": v.get("waited_s")} for t, v in comp.items()}  # fmt: skip
    measured["service_after_run"] = service
    ok = all(v["before"] == "enabled" and v["paused"] == "disabled" and v["after"] == "enabled"
             for k, v in measured.items() if k in TABLES) and all(s == "enabled" for s in service.values())  # fmt: skip
    return _entry("compaction_paused_and_restored", title, measured, thr, _verdict(bool(comp) and ok))


def c_workflow(c: Ctx) -> dict[str, Any]:
    title = "Workflows + Containers 실행 (작업 계획 8절 결정 7: 긴 exec 생존, 콜드 스타트, 메모리)"
    thr = "인스턴스 complete, 컨테이너 유실로 인한 재시도 0, 피크 메모리 < 80%"
    if not c.gdpr_inst:
        return _entry("workflow_container_exec", title, None, thr, "PENDING")
    steps = [s for s in c.gdpr_steps if s["exec_ms"] is not None]
    longest = max(steps, key=lambda s: s["wall_ms"] or 0) if steps else None
    plan = next((s for s in c.gdpr_steps if s["name"] == "plan"), None)
    retried = [s for s in c.gdpr_steps if s["attempts"] > 1]
    reused = [s for s in steps[1:] if s["reused_container"]]
    ttl_first = c.ttl_step()
    peak = (c.batch_report or {}).get("peak_memory_mb")
    measured = {
        "instance_status": c.gdpr_inst.get("status"), "job_steps": len(steps),
        "longest_step": {"name": longest["name"], "wall_s": round(longest["wall_ms"] / 1000, 1),
                         "exec_s": round(longest["exec_ms"] / 1000, 1)} if longest else None,
        "cold_start_s_gdpr": _cold_start(c, plan),
        "cold_start_s_ttl": round(((ttl_first["wall_ms"] or 0) - (ttl_first["exec_ms"] or 0)) / 1000, 1) if ttl_first else None,
        "steps_reusing_container": f"{len(reused)}/{max(len(steps) - 1, 0)}",
        "steps_retried": [{"name": s["name"], "attempts": s["attempts"], "errors": s["errors"][:2]} for s in retried][:10],
        "peak_memory_mb": peak, "gdpr_instance_type": "standard-1 (1/2 vCPU, 4 GiB)",
        "ttl_instance_type": "basic (1/4 vCPU, 1 GiB)",
    }  # fmt: skip
    complete = c.gdpr_inst.get("status") == "complete"
    lost = [s for s in retried if any("container" in e.lower() or "timeout" in e.lower() or "report" in e.lower() for e in s["errors"])]
    warn = bool(retried) or bool(peak and peak > 0.8 * 4096)
    return _entry("workflow_container_exec", title, measured, thr, _verdict(complete and not lost, warn=warn))


def _cold_start(c: Ctx, plan: dict[str, Any] | None) -> float | None:
    """First step's wall time minus the job's own time: container start + exec + interpreter start."""
    if not plan or not plan["wall_ms"]:
        return None
    if plan["exec_ms"]:
        return round((plan["wall_ms"] - plan["exec_ms"]) / 1000, 1)
    hist = next((h for h in (c.batch_state or {}).get("history", []) if h.get("action") == "plan"), None)
    return round((plan["wall_ms"] - hist["duration_ms"]) / 1000, 1) if hist else None


CRITERIA = (c_ttl, c_concurrent, c_user_deleted, c_shared, c_inject, c_measured, c_compaction, c_recheck, c_expiry, c_workflow)


def overall(entries: list[dict[str, Any]]) -> tuple[str, str]:
    v = {e["id"]: e["verdict"] for e in entries}
    if any(x == "FAIL" for x in v.values()):
        others = [k for k, x in v.items() if x == "FAIL" and k != "concurrent_commit_snap_changed"]
        if v["concurrent_commit_snap_changed"] == "FAIL" and not others:
            return "DECIDE_GDPR_FALLBACK", ("동시 커밋만 탈락: 브리프 6.8 결정 규칙에 따라 사람이 결정 — GDPR이 필수면 v3 "
                                            "landing/curated 2-테이블 도입, 아니면 GDPR을 v1으로 미루고 TTL은 유지")  # fmt: skip
        return "NO_GO_POC3", "동시 커밋 외 항목 탈락: 정리 잡 수정 후 재실행"
    if v.get("concurrent_commit_snap_changed") == "INCONCLUSIVE":
        return "RERUN_POC3", "동시 커밋 조건이 만들어지지 않음(창 < 150초 또는 Pipelines 커밋 없음): 트래픽 확인 후 run 재실행"
    if any(x == "PENDING" for x in v.values()):
        return "PENDING", "남은 단계(달력 계획 참고)를 실행하면 최종 판정"
    return "GO_LEAN_BASIN_CLEANUP", "PoC 3 통과: Lean Basin + 주간 TTL/GDPR 잡 유지"


def build(st: State, out_dir: Path) -> dict[str, Any]:
    c = Ctx(st)
    entries = [f(c) for f in CRITERIA]
    code, meaning = overall(entries)
    setup = c.setup
    doc = {
        "poc": 3, "generated_at": iso(), "verdict": code, "verdict_meaning": meaning,
        "profile": c.profile.name, "profile_description": c.profile.description,
        "rehearsal": c.profile.name == "rehearsal" or bool(c.run.get("early")),
        "instance": st.data.get("instance"), "setup_day": st.data.get("setup_day"),
        "criteria": entries,
        "counts": {e: sum(1 for x in entries if x["verdict"] == e) for e in ("PASS", "WARN", "FAIL", "PENDING", "INCONCLUSIVE")},
        "setup": {"cf_init": setup.get("cf_init"), "load": {k: v for k, v in (setup.get("load") or {}).items() if k in ("stats", "seconds")},
                  "baseline_tables": {t: (setup.get("baseline") or {}).get("tables", {}).get(t, {}).get("layout") for t in TABLES}},
        "run": {"queued": c.run.get("queued"), "ttl_instance": (c.run.get("ttl") or {}).get("instance_id"),
                "gdpr_instance": (c.run.get("gdpr") or {}).get("instance_id"), "batch": c.run.get("batch"),
                "tail": c.run.get("tail"), "traffic": c.run.get("traffic")},
        "teardown": st.data.get("teardown"),
    }  # fmt: skip
    out_dir.mkdir(parents=True, exist_ok=True)
    dump(out_dir / "report.json", doc)
    (out_dir / "report.md").write_text(render_md(doc))
    _biome_format(out_dir / "report.json")
    return doc


def _biome_format(path: Path) -> None:
    """Lay report.json out as the repo's formatter does, so `pnpm check` (biome) stays clean.
    Best effort: without node/pnpm the file is still valid JSON."""
    import shutil
    import subprocess

    from harness.env import REPO

    if shutil.which("pnpm"):
        subprocess.run(["pnpm", "exec", "biome", "format", "--write", str(path)], cwd=REPO,
                       capture_output=True, check=False)  # fmt: skip


# ---------------------------------------------------------------- Markdown (Korean)

_V = {"PASS": "**PASS**", "WARN": "**WARN**", "FAIL": "**FAIL**", "PENDING": "대기", "INCONCLUSIVE": "**판정 불가**"}


def _short(v: Any, n: int = 160) -> str:
    s = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, default=str)
    return (s[: n - 1] + "…") if len(s) > n else s


def render_md(doc: dict[str, Any]) -> str:
    L: list[str] = []
    L.append("# Hapsu PoC 3 리포트 — 주간 TTL/GDPR 정리 잡")
    L.append("")
    L.append(f"- **판정**: **`{doc['verdict']}`** — {doc['verdict_meaning']}")
    c = doc["counts"]
    L.append(f"- 항목: PASS {c['PASS']} / WARN {c['WARN']} / FAIL {c['FAIL']} / 대기 {c['PENDING']} / 판정 불가 {c['INCONCLUSIVE']}")
    if doc["rehearsal"]:
        L.append("- **리허설 실행**입니다(소규모, 대기 생략). 수치는 하네스 동작 확인용이며 게이트 판정에 쓰지 않습니다.")
    L.append(f"- 프로파일: `{doc['profile']}` ({doc['profile_description']}), 설정일 S = {doc['setup_day']}, 생성 {doc['generated_at']}")
    L.append("")
    L.append("| # | 통과 기준 | 판정 | 실측 요약 | 기준 |")
    L.append("|---|---|---|---|---|")
    for i, e in enumerate(doc["criteria"], 1):
        L.append(f"| {i} | {e['criterion']} | {_V[e['verdict']]} | {_short(_summary(e))} | {e['threshold']} |")
    L.append("")
    for e in doc["criteria"]:
        L.append(f"## {e['criterion']}")
        L.append("")
        L.append(f"판정 {_V[e['verdict']]}. {e['note']}".rstrip())
        L.append("")
        if e["measured"] is not None:
            L.append("```json")
            L.append(json.dumps(e["measured"], ensure_ascii=False, indent=2, default=str)[:6000])
            L.append("```")
            L.append("")
    L.append("## 설정·실행 기록")
    L.append("")
    L.append("```json")
    L.append(json.dumps({"setup": doc["setup"], "run": doc["run"], "teardown": doc["teardown"]}, ensure_ascii=False,
                        indent=2, default=str)[:6000])  # fmt: skip
    L.append("```")
    L.append("")
    L.append("계정 ID와 토큰은 리포트에 넣지 않습니다. 원시 측정값은 `poc/.state/poc3/<instance>/results/`(git 제외)에 있습니다.")
    return "\n".join(L) + "\n"


def _summary(e: dict[str, Any]) -> Any:
    m = e["measured"]
    if m is None:
        return "-"
    pick = {
        "ttl_under_30s": ("job_exec_s", "statuses"),
        "concurrent_commit_snap_changed": ("events",),
        "gdpr_365_day_user_deleted": ("target_rows_before", "target_user_id_null_before", "target_rows_left_in_rewritten_partitions"),
        "shared_device_other_user_intact": ("shared_anon", "other_user_b", "tombstones_for_SH"),
        "commit_failure_no_orphans": ("final_orphans",),
        "rewrite_gb_duration_memory": ("bytes_rewritten_gb", "workflow_duration_s", "peak_memory_mb"),
        "compaction_paused_and_restored": ("service_after_run",),
        "recheck_no_resurrection": ("hours_after_commit", "days_changed", "target_rows_left"),
        "old_files_gone_after_expiry": ("hours_after_commit", "removed_by_jobs", "still_in_r2"),
        "workflow_container_exec": ("longest_step", "cold_start_s_gdpr", "steps_reusing_container"),
    }.get(e["id"], ())
    return {k: m.get(k) for k in pick} if isinstance(m, dict) else m

