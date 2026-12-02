"""report.json and report.md (Korean, verdict first) from the state file and results/.

One entry per pass criterion of brief 6.8 PoC 3 (plus the Workflows measurement asked by work
plan decision 7, and Follow-up B verifying Pipelines-written day-S file rewrites), each with
the measured value, threshold, scope (`same_day`, `followup_a`, `followup_b`) and verdict:
PASS, WARN, FAIL, PENDING, INCONCLUSIVE.

Verdict rules (same-day G1 + non-blocking Follow-ups A & B):
- Same-day criteria (#1-#7, #10) decide whether G1 can proceed.
- Follow-up A (#8 recheck after snapshot expiry, #9 R2 old files gone) and Follow-up B (#11
  day-S Pipelines file rewrite at >= S+3) do not block G1: when all same-day criteria pass and
  any follow-up is still PENDING, overall verdict is `PASS_PENDING_FOLLOWUP`.
- Any FAIL in a follow-up criterion flips the overall verdict to `NO_GO_POC3`.
"""

from __future__ import annotations

import json
import statistics
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

from harness import checks, cloud, data
from harness.env import TABLES, State, dump, iso, now_utc

INSTANCE_MEMORY_MB = {"standard-1": 4096, "basic": 1024}
PREPARE_MIN_S = 150
TTL_MAX_S = 30
EXPIRE_WAIT_HOURS = 26

FOLLOWUP_A_IDS = frozenset({"recheck_no_resurrection", "old_files_gone_after_expiry"})
FOLLOWUP_B_IDS = frozenset({"followup_b_pipelines_rewrite"})
FOLLOWUP_IDS = FOLLOWUP_A_IDS | FOLLOWUP_B_IDS


def _scope_of(cid: str) -> str:
    if cid in FOLLOWUP_A_IDS:
        return "followup_a"
    if cid in FOLLOWUP_B_IDS:
        return "followup_b"
    return "same_day"


def earliest_followup_b(setup_day: date) -> datetime:
    """Earliest UTC time when day S is closed for GDPR (S+3 00:00 UTC + 15 min buffer)."""
    return datetime.combine(setup_day + timedelta(days=3), datetime.min.time(), UTC) + timedelta(minutes=15)


def latest_commit_ts_ms(run_phase: dict[str, Any]) -> float | None:
    """Latest GDPR commit timestamp (ms) across events and identity_edges."""
    tail = run_phase.get("tail") or {}
    ts = [float((tail.get(t) or {}).get("commit_ts_ms")) for t in TABLES if (tail.get(t) or {}).get("commit_ts_ms")]
    return max(ts) if ts else None


def earliest_followup_a(commit_ts_ms: float | None) -> datetime | None:
    """Earliest UTC time to run Follow-up A (snapshot expiration 1d + 2 h buffer)."""
    if commit_ts_ms is None:
        return None
    return datetime.fromtimestamp(commit_ts_ms / 1000, UTC) + timedelta(hours=EXPIRE_WAIT_HOURS)


def _check_expiry_passed(check: dict[str, Any]) -> bool:
    t = check.get("tables") or {}
    if not t:
        return False
    removed = sum(v.get("removed_by_jobs", 0) for v in t.values())
    remaining = sum(v.get("still_in_r2", 0) for v in t.values())
    orphans = sum(v.get("job_orphans", 0) for v in t.values())
    return removed > 0 and remaining == 0 and orphans == 0


def status_summary(st: State, *, now: datetime | None = None) -> dict[str, Any]:
    """Structured status with earliest UTC execution times for Follow-up A and Follow-up B."""
    now = now or now_utc()
    ph = st.data.get("phases", {})
    d0 = date.fromisoformat(st.data["setup_day"])
    run = ph.get("run", {})
    commit_ms = latest_commit_ts_ms(run)
    fa_dt = earliest_followup_a(commit_ms)
    fb_dt = earliest_followup_b(d0)
    expire_checks = (ph.get("expire") or {}).get("checks") or []
    recheck_checks = (ph.get("recheck") or {}).get("checks") or []
    expiry_passed_at = next((c["at"] for c in expire_checks if _check_expiry_passed(c)), None)
    recheck_after_expiry = bool(
        expiry_passed_at
        and recheck_checks
        and datetime.fromisoformat(recheck_checks[-1]["at"]) >= datetime.fromisoformat(expiry_passed_at)
    )
    run_done = bool(run.get("done_at"))
    followup_a_done = bool(expiry_passed_at) and recheck_after_expiry
    followup_b_done = bool((ph.get("followup_b") or {}).get("done_at"))
    done = {
        "setup": bool((ph.get("setup") or {}).get("done_at")),
        "run": run_done,
        "expire": bool(expiry_passed_at),
        "recheck": recheck_after_expiry,
        "followup_a": followup_a_done,
        "followup_b": followup_b_done,
    }
    nxt = {
        "run_early_from": "immediately after setup (`poc3 run --early`)",
        "run_closed_day_s_from": fb_dt.isoformat(),
        "followup_a_from": fa_dt.isoformat() if fa_dt else "after run",
        "followup_a_command": "poc/3/poc3 expire",
        "followup_a_ready": bool(run_done and fa_dt and now >= fa_dt and not followup_a_done),
        "followup_b_from": fb_dt.isoformat(),
        "followup_b_command": "poc/3/poc3 followup-b",
        "followup_b_ready": bool(run_done and now >= fb_dt and not followup_b_done),
    }
    return {
        "instance": st.data.get("instance"),
        "profile": st.data.get("profile"),
        "setup_day": st.data.get("setup_day"),
        "done": done,
        "next": nxt,
        "teardown": st.data.get("teardown"),
    }


def _verdict(ok: bool | None, *, warn: bool = False) -> str:
    if ok is None:
        return "PENDING"
    if not ok:
        return "FAIL"
    return "WARN" if warn else "PASS"


def _entry(cid: str, title: str, measured: Any, threshold: str, verdict: str, note: str = "") -> dict[str, Any]:
    return {"id": cid, "scope": _scope_of(cid), "criterion": title, "measured": measured, "threshold": threshold,
            "verdict": verdict, "note": note}  # fmt: skip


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

    def deferred_days_for_followup_b(self) -> list[str]:
        """Days after eligible_through up to setup_day S (typically S-2, S-1, S in --early runs)."""
        last = self.eligible_through
        if not last:
            return []
        end = self.d0.isoformat()
        if last >= end:
            return []
        cur = date.fromisoformat(last) + timedelta(days=1)
        out = []
        while cur <= self.d0:
            out.append(cur.isoformat())
            cur += timedelta(days=1)
        return out

    def expiry_passed_at(self) -> str | None:
        checks_ = (self.st.data.get("phases", {}).get("expire") or {}).get("checks") or []
        return next((chk["at"] for chk in checks_ if _check_expiry_passed(chk)), None)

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
    expected = {(c.d0 + timedelta(days=o)).isoformat() for o in c.profile.ttl_days}
    before = c.run.get("pre", {}).get("tables", {})
    missing_before = {t: sorted(expected - (before.get(t, {}).get("days") or {}).keys()) for t in TABLES}
    reported = {t.get("table", "").split(".")[-1]: {p.get("day") for p in t.get("partitions", [])}
                for t in rep.get("tables", [])}
    missing_dropped = {t: sorted(expected - reported.get(t, set())) for t in TABLES}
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
        "expected_fixture_days": len(expected), "fixture_missing_before": missing_before,
        "fixture_missing_from_drop": missing_dropped,
        # Per-table split of the job time (load / plan / commit) and manifest cache use, so a
        # miss of the gate can be attributed. Tables run concurrently: these do not add up.
        "per_table": {t.get("table", "?"): {k: t.get(k) for k in TTL_DETAIL_KEYS} for t in rep.get("tables", [])},
    }  # fmt: skip
    ok = (c.ttl_inst.get("status") == "complete" and exec_s is not None and exec_s < TTL_MAX_S
          and len(statuses) == len(TABLES) and all(s == "dropped" for s in statuses) and not any(leftover.values())
          and not any(missing_before.values()) and not any(missing_dropped.values()))  # fmt: skip
    return _entry("ttl_under_30s", title, measured, f"< {TTL_MAX_S} s, both tables `dropped`, metadata-only",
                  _verdict(bool(ok)), "측정값은 컨테이너 안 잡 프로세스 시간(exec). 콜드 스타트 포함 스텝 시간은 별도 표기")  # fmt: skip


COMMIT_DETAIL_KEYS = ("head_moved_during_commit", "catalog_commit_attempts", "internal_retries",
                      "internal_conflicts", "catalog_commit_ms", "commit_phase_ms")  # fmt: skip
TTL_DETAIL_KEYS = ("duration_ms", "timings_ms", "manifests", "attempts", "conflicts")


def prepare_window(c: Ctx, table: str) -> dict[str, Any] | None:
    first = c.first(f"rewrite {table}/")
    commit = c.last(f"commit {table}")
    if not first or not commit:
        return None
    start, end = first["start_ms"], commit["start_ms"]
    snaps = c.st.read_result(f"post-{table}-snapshots.json") or []
    pipe = [s for s in snaps if s["job"] is None and s["loader"] is None and start <= s["ts_ms"] <= end]
    rep_commit = (((c.batch_report or {}).get("tables") or {}).get(table) or {}).get("commit") or {}
    out = {"prepare_window_s": round((end - start) / 1000, 1), "pipelines_commits_in_window": len(pipe),
           "snap_changed": rep_commit.get("snap_changed"), "commit_ms": rep_commit.get("commit_ms"),
           "attempts": rep_commit.get("attempts"), "conflicts": len(rep_commit.get("conflicts") or [])}  # fmt: skip
    # Where commit_ms went (None when the deployed job predates the field): PyIceberg's own
    # retries and catalog RPC times, and the phase split of the last attempt.
    out.update({k: rep_commit.get(k) for k in COMMIT_DETAIL_KEYS})
    return out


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
    deferred_list = (c.batch_report or {}).get("deferred", [])
    deferred_days = c.deferred_days_for_followup_b()
    measured = {
        "target_rows_before": sum(v.get("target", 0) for v in pre_by.values()),
        "target_user_id_null_before": sum(v.get("target_user_id_null", 0) for v in pre_by.values()),
        "target_days_before": len(days), "target_span_days": (date.fromisoformat(days[-1]) - date.fromisoformat(days[0])).days + 1 if days else 0,
        "eligible_through_day": last, "target_rows_left_in_rewritten_partitions": within,
        "target_rows_in_newer_partitions": after, "deferred_rows_reported": deferred,
        "deferred_days_for_followup_b": deferred_days,
        "deferred_partitions_for_followup_b": deferred_list,
        "target_edges_left_in_rewritten_partitions": len(edges_left),
        "day_s_rows_via_posthog_adapter": day_s,
        "kept_rows_exact": {"days_compared": kept["days"], "mismatches": dict(list(kept["mismatches"].items())[:5])},
    }  # fmt: skip
    ok = (within == 0 and not edges_left and measured["target_user_id_null_before"] > 0 and after == deferred
          and kept["ok"] and kept["days"] > 0)  # fmt: skip
    if deferred_days:
        note = (f"닫힌 파티션(48시간, ≤ {last})만 당일 재작성; 미뤄진 파티션({', '.join(deferred_days)}: S-2·S-1·S)은 "
                "job이 deferred로 보고하며, Pipelines가 쓴 당일(S) 파티션 재작성은 후속 확인 B 대상")
    else:
        note = "닫힌 파티션(48시간) 전체 재작성 완료"
    return _entry("gdpr_365_day_user_deleted", title, measured, thr, _verdict(ok), note)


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
    interceptions = inj.get("proxy_intercepted", [])

    def intercepted(mode: str) -> bool:
        return any(x.get("mode") == mode and x.get("table") == "events" and (
            (x.get("forwarded") is False) if mode != "lost" else
            (x.get("forwarded") is True and 200 <= (x.get("upstream_status") or 0) < 300)
        ) for x in interceptions)

    checks_ = {
        "reject_proxy_intercepted": intercepted("reject"),
        "unknown_proxy_intercepted": intercepted("unknown"),
        "lost_proxy_forwarded_success": intercepted("lost"),
        "reject_failed_not_landed": rej.get("commit_exit") != 0 and rej.get("commit_landed") is False,
        "reject_events_files_removed_by_commit": (rej.get("objects_after_failure") or {}).get("events") == 0,
        "reject_all_files_gone_after_abort": zero(rej.get("objects_after_abort")),
        "unknown_failed_not_landed": unk.get("commit_exit") != 0 and unk.get("commit_landed") is False,
        "unknown_all_files_gone_after_abort": zero(unk.get("objects_after_abort")),
        "lost_response_landed": lost.get("commit_exit") not in (None, 0) and lost.get("commit_landed") is True,
        "lost_response_no_referenced_file_deleted": lost.get("referenced_replacements_missing") == 0
        and lost.get("referenced_replacements", 0) > 0,
        "batch_finished_after_failures": (inj.get("finish") or {}).get("finalize_status") in ("finalized", "noop"),
        "final_orphans_zero": inj.get("final_orphans") == 0,
        "inject_user_rows_gone": (inj.get("rows_after") or {}).get("inject_target") == 0,
        "kept_rows_intact": (inj.get("rows_after") or {}).get("inject_keep") == (inj.get("seeded", {}).get("truth") or {}).get("inject_keep"),
        "compaction_restored": all(v == "enabled" for v in (inj.get("compaction_final") or {}).values()),
    }  # fmt: skip
    measured = {"cohort": inj.get("cohort"), "checks": checks_, "rounds": [{k: x.get(k) for k in ("mode", "replacement_objects_written", "commit_exit",
                "commit_landed", "objects_after_failure", "objects_after_abort", "referenced_replacements",
                "referenced_replacements_missing", "marker_objects_after_abort", "abort_reconcile_attempts",
                "abort_reconcile_seconds", "proxy_intercepted")} for x in inj["rounds"]],
                "proxy_intercepted": interceptions,
                "abort_attempts": inj.get("abort_attempts", {}),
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
    title = "스냅샷 만료 후 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음)"
    thr = "스냅샷 만료 PASS 이후(약 26시간 이후), 재작성 파티션의 일별 행 수 = 커밋 직후, 대상 0, COUNT = COUNT(DISTINCT) 불변"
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
    expiry_at = c.expiry_passed_at()
    after_expiry = bool(expiry_at and datetime.fromisoformat(at) >= datetime.fromisoformat(expiry_at))
    measured = {"hours_after_commit": hours, "after_expiry_confirmed": after_expiry, "expiry_confirmed_at": expiry_at,
                "days_compared": len(post_days), "days_changed": len(changed),
                "changed_sample": dict(sorted(changed.items())[:5]), "target_rows_left": within,
                "distinct_check": dist_now, "distinct_changed": dup, "checks_run": len(checks_)}  # fmt: skip
    ok = not changed and within == 0 and not dup
    warn = not after_expiry
    note = "스냅샷 만료 확인 이전 재조회(리허설/조기 실행): 스냅샷 만료 PASS 이후 재실행 필요" if warn else ""
    return _entry("recheck_no_resurrection", title, measured, thr, _verdict(ok, warn=warn), note)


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


_JOB_STEP_NAMES = frozenset({"plan", "pause", "finalize", "abort", "preview", "status", "release", "restore-compaction"})


def _is_job_step(step: dict[str, Any]) -> bool:
    if step.get("exec_ms") is not None:
        return True
    name = step.get("name") or ""
    return name in _JOB_STEP_NAMES or name.startswith(("rewrite ", "commit "))


def _pick_round(matches: list[dict[str, Any]], step_name: str) -> dict[str, Any] | None:
    if not matches:
        return None
    if "(stale " in step_name:
        try:
            round_idx = int(step_name.split("(stale ", 1)[1].split(")", 1)[0])
        except ValueError:
            round_idx = len(matches) - 1
        return matches[round_idx] if 0 <= round_idx < len(matches) else matches[-1]
    return matches[0]


def _step_job_s(c: Ctx, step: dict[str, Any]) -> float | None:
    """Fallback job duration from batch state/report when step output was truncated by the Workflows API."""
    name = step.get("name") or ""
    history = (c.batch_state or {}).get("history") or []
    if name.startswith("commit "):
        table = name.split(" ", 1)[1].split(" (", 1)[0]
        matches = [h for h in history if h.get("action") == "commit" and h.get("table") == table and h.get("duration_ms") is not None]
        hit = _pick_round(matches, name)
        if hit is not None:
            return round(float(hit["duration_ms"]) / 1000, 1)
        commit_ms = ((((c.batch_report or {}).get("tables") or {}).get(table) or {}).get("commit") or {}).get("commit_ms")
        return round(float(commit_ms) / 1000, 1) if commit_ms is not None else None
    if name.startswith("rewrite "):
        unit = name.split(" ", 1)[1].split(" (", 1)[0]
        matches = [h for h in history if h.get("action") == "rewrite" and h.get("unit") == unit and h.get("duration_ms") is not None]
        hit = _pick_round(matches, name)
        return round(float(hit["duration_ms"]) / 1000, 1) if hit is not None else None
    matches = [h for h in history if h.get("action") == name and h.get("duration_ms") is not None]
    hit = _pick_round(matches, name)
    return round(float(hit["duration_ms"]) / 1000, 1) if hit is not None else None


def c_workflow(c: Ctx) -> dict[str, Any]:
    title = "Workflows + Containers 실행 (작업 계획 8절 결정 7: 긴 exec 생존, 콜드 스타트, 메모리)"
    thr = "인스턴스 complete, 컨테이너 유실로 인한 재시도 0, 피크 메모리 < 80%"
    if not c.gdpr_inst:
        return _entry("workflow_container_exec", title, None, thr, "PENDING")
    steps = [s for s in c.gdpr_steps if _is_job_step(s)]
    longest = max(steps, key=lambda s: s["wall_ms"] or 0) if steps else None
    plan = next((s for s in c.gdpr_steps if s["name"] == "plan"), None)
    retried = [s for s in c.gdpr_steps if s["attempts"] > 1]
    after_first = steps[1:]
    observed_reuse = [s for s in after_first if s["reused_container"] is not None]
    reused = [s for s in observed_reuse if s["reused_container"]]
    unobserved_reuse = len(after_first) - len(observed_reuse)
    ttl_first = c.ttl_step()
    peak = (c.batch_report or {}).get("peak_memory_mb")
    longest_info = None
    if longest:
        longest_info = {
            "name": longest["name"],
            "wall_s": round(longest["wall_ms"] / 1000, 1) if longest["wall_ms"] is not None else None,
            "exec_s": round(longest["exec_ms"] / 1000, 1) if longest["exec_ms"] is not None else None,
        }
        if longest_info["exec_s"] is None:
            job_s = _step_job_s(c, longest)
            if job_s is not None:
                longest_info["job_s"] = job_s
    measured = {
        "instance_status": c.gdpr_inst.get("status"), "job_steps": len(steps),
        "longest_step": longest_info,
        "cold_start_s_gdpr": _cold_start(c, plan),
        "cold_start_s_ttl": round(((ttl_first["wall_ms"] or 0) - (ttl_first["exec_ms"] or 0)) / 1000, 1) if ttl_first else None,
        "steps_reusing_container": f"{len(reused)}/{len(observed_reuse)}",
        **({"steps_reuse_unobserved": unobserved_reuse} if unobserved_reuse else {}),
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


def _merged_snapshots(st: State, table: str, labels: tuple[str, ...]) -> dict[int, dict[str, Any]]:
    by_id: dict[int, dict[str, Any]] = {}
    for label in labels:
        for s in st.read_result(f"{label}-{table}-snapshots.json") or []:
            if "id" in s:
                by_id[int(s["id"])] = s
    return by_id


def _baseline_day_keys(st: State, table: str, day_s: str, labels: tuple[str, ...]) -> set[str]:
    keys: set[str] = set()
    for label in labels:
        for k, v in (st.read_result(f"{label}-{table}-live.json") or {}).items():
            if v.get("day") == day_s:
                keys.add(k)
    return keys


def c_followup_b(c: Ctx) -> dict[str, Any]:
    title = "[후속 B] Pipelines가 쓴 당일(S) 파티션 재작성 (S+3 이후)"
    thr = "S 파티션 원본이 Pipelines 경유 파일(loader·gdpr 0), 후속 B 대상 행(user_id NULL 포함)·엣지 0, 타 행 불변"
    d0_s = c.d0.isoformat()
    b = c.st.data.get("instance") or ""
    fb = c.st.data.get("phases", {}).get("followup_b") or {}
    fb_pre_sql = c.st.read_result("followup-b-pre-sql.json")
    fb_post_sql = c.st.read_result("followup-b-post-sql.json")
    fb_state = c.st.read_result("followup-b-batch-state.json")
    fb_inst = c.st.read_result("followup-b-gdpr-instance.json")

    fb_wf_status = (fb_inst or {}).get("status") or (fb.get("gdpr") or {}).get("status")
    if fb_wf_status in ("errored", "terminated") and not (fb_pre_sql and fb_post_sql and fb_state):
        return _entry("followup_b_pipelines_rewrite", title,
                      {"mode": "followup_b", "day_s": d0_s, "workflow_status": fb_wf_status, "batch_id": fb.get("batch")},
                      thr, "FAIL", f"후속 B GDPR 워크플로가 {fb_wf_status}로 종료됨")  # fmt: skip

    if fb_pre_sql and fb_post_sql and fb_state:
        pre_day = fb_pre_sql["scenario_by_day"].get(d0_s, {})
        post_day = fb_post_sql["scenario_by_day"].get(d0_s, {})
        pre_f = pre_day.get("followup_target", 0)
        pre_f_null = pre_day.get("followup_user_id_null", 0)
        post_f = post_day.get("followup_target", 0)
        pre_t = pre_day.get("target", 0)
        post_t = post_day.get("target", 0)
        carried = bool(fb_state.get("carried_from"))
        pre_b, post_b = pre_day.get("other_user_b", 0), post_day.get("other_user_b", 0)
        pre_n, post_n = pre_day.get("neighbour", 0), post_day.get("neighbour", 0)
        pre_total = fb_pre_sql["rows_by_day"].get(d0_s, 0)
        post_total = fb_post_sql["rows_by_day"].get(d0_s, 0)
        pre_f_edges = [e for e in fb_pre_sql["edges"] if e["day"] == d0_s and data.F in (e["from"], e["to"])]
        post_f_edges = [e for e in fb_post_sql["edges"] if e["day"] == d0_s and data.F in (e["from"], e["to"])]
        t_deleted = pre_t if carried else 0
        t_ok = (post_t == 0) if carried else (post_t == pre_t)
        expected_post_total = pre_total - pre_f - t_deleted
        total_exact = post_total == expected_post_total

        origins: dict[str, Any] = {}
        for t in TABLES:
            unit = (fb_state.get("units") or {}).get(f"{t}/{d0_s}") or {}
            src_paths = [s["path"] for s in unit.get("sources") or []]
            live_meta = c.st.read_result(f"followup-b-pre-{t}-live.json") or {}
            snaps = _merged_snapshots(c.st, t, ("baseline", "post", "followup-b-pre"))
            base_keys = _baseline_day_keys(c.st, t, d0_s, ("baseline", "post"))
            origins[t] = checks.summarize_source_origins(
                src_paths, b, live_meta=live_meta, snapshots_by_id=snaps, baseline_day_keys=base_keys
            )

        post_comp = {t: ((fb.get("post") or {}).get("tables", {}).get(t, {}).get("compaction") or {}).get("state") for t in TABLES}
        comp_ok = all(s == "enabled" for s in post_comp.values())
        wf_status = (fb_inst or {}).get("status") or (fb.get("gdpr") or {}).get("status")
        wf_ok = wf_status == "complete"
        measured = {
            "mode": "followup_b",
            "day_s": d0_s,
            "target_user": data.F,
            "workflow_status": wf_status,
            "batch_id": fb.get("batch"),
            "carried_over_from_earlier_batch": carried,
            "followup_target_rows": {"before": pre_f, "user_id_null_before": pre_f_null, "after": post_f},
            "followup_target_edges": {"before": len(pre_f_edges), "after": len(post_f_edges)},
            "day_s_target_T_rows": {"before": pre_t, "after": post_t},
            "other_user_b": {"before": pre_b, "after": post_b},
            "neighbour": {"before": pre_n, "after": post_n},
            "day_s_total_rows": {"before": pre_total, "expected_after": expected_post_total, "after": post_total},
            "source_file_origins": origins,
            "compaction_after": post_comp,
        }
        ok = (
            wf_ok
            and pre_f > 0
            and pre_f_null > 0
            and post_f == 0
            and len(pre_f_edges) > 0
            and len(post_f_edges) == 0
            and pre_b > 0
            and post_b == pre_b
            and pre_n > 0
            and post_n == pre_n
            and t_ok
            and total_exact
            and origins["events"]["all_pipelines_origin"]
            and origins["identity_edges"]["all_pipelines_origin"]
            and comp_ok
        )
        compacted_only = origins["events"]["direct_pipelines_confirmed"] == 0 and origins["events"]["all_pipelines_origin"]
        note = ("S 파티션의 Pipelines 원본이 S+3 전 자동 컴팩션으로 병합된 상태에서 재작성됨(운영 동일 경로)"
                if compacted_only else "S 파티션의 Pipelines 작성 원본 파일 재작성 검증 완료")
        return _entry("followup_b_pipelines_rewrite", title, measured, thr, _verdict(ok), note)

    # If `run` itself ran on >= S+3 (non-early) and already rewrote day S, evaluate from `run`.
    if c.eligible_through and c.eligible_through >= d0_s and c.pre_sql and c.post_sql and c.batch_state:
        pre_day = c.pre_sql["scenario_by_day"].get(d0_s, {})
        post_day = c.post_sql["scenario_by_day"].get(d0_s, {})
        pre_t = pre_day.get("target", 0)
        pre_t_null = pre_day.get("target_user_id_null", 0)
        post_t = post_day.get("target", 0)
        pre_b, post_b = pre_day.get("other_user_b", 0), post_day.get("other_user_b", 0)
        pre_n, post_n = pre_day.get("neighbour", 0), post_day.get("neighbour", 0)
        pre_total = c.pre_sql["rows_by_day"].get(d0_s, 0)
        post_total = c.post_sql["rows_by_day"].get(d0_s, 0)
        origins = {}
        for t in TABLES:
            unit = (c.batch_state.get("units") or {}).get(f"{t}/{d0_s}") or {}
            src_paths = [s["path"] for s in unit.get("sources") or []]
            live_meta = c.st.read_result(f"pre-{t}-live.json") or {}
            snaps = _merged_snapshots(c.st, t, ("baseline", "pre"))
            base_keys = _baseline_day_keys(c.st, t, d0_s, ("baseline", "pre"))
            origins[t] = checks.summarize_source_origins(
                src_paths, b, live_meta=live_meta, snapshots_by_id=snaps, baseline_day_keys=base_keys
            )
        measured = {
            "mode": "covered_by_run_after_s_plus_3",
            "day_s": d0_s,
            "target_user": data.T,
            "day_s_target_rows": {"before": pre_t, "user_id_null_before": pre_t_null, "after": post_t},
            "other_user_b": {"before": pre_b, "after": post_b},
            "neighbour": {"before": pre_n, "after": post_n},
            "day_s_total_rows": {"before": pre_total, "expected_after": pre_total - pre_t, "after": post_total},
            "source_file_origins": origins,
        }
        ok = (
            pre_t > 0
            and pre_t_null > 0
            and post_t == 0
            and pre_b > 0
            and post_b == pre_b
            and pre_n > 0
            and post_n == pre_n
            and post_total == pre_total - pre_t
            and origins["events"]["all_pipelines_origin"]
            and origins["identity_edges"]["all_pipelines_origin"]
        )
        return _entry("followup_b_pipelines_rewrite", title, measured, thr, _verdict(ok),
                      "당일(S) 파티션이 S+3 본 실행에서 이미 재작성됨(별도 followup-b 불필요)")  # fmt: skip

    earliest = earliest_followup_b(c.d0).isoformat()
    return _entry("followup_b_pipelines_rewrite", title, None, thr, "PENDING",
                  f"S+3({earliest}) 이후 `poc3 followup-b` 실행")  # fmt: skip


CRITERIA = (c_ttl, c_concurrent, c_user_deleted, c_shared, c_inject, c_measured, c_compaction, c_recheck, c_expiry, c_workflow, c_followup_b)


def overall(entries: list[dict[str, Any]]) -> tuple[str, str]:
    v = {e["id"]: e["verdict"] for e in entries}
    if any(x == "FAIL" for x in v.values()):
        others = [k for k, x in v.items() if x == "FAIL" and k != "concurrent_commit_snap_changed"]
        if v.get("concurrent_commit_snap_changed") == "FAIL" and not others:
            return "DECIDE_GDPR_FALLBACK", ("동시 커밋만 탈락: 브리프 6.8 결정 규칙에 따라 사람이 결정 — GDPR이 필수면 v3 "
                                            "landing/curated 2-테이블 도입, 아니면 GDPR을 v1으로 미루고 TTL은 유지")  # fmt: skip
        followup_only = all(k in FOLLOWUP_IDS for k, x in v.items() if x == "FAIL")
        if followup_only:
            return "NO_GO_POC3", "후속 확인 탈락: 당일 기준은 통과했으나 후속 확인(만료·재조회 또는 Pipelines 재작성)이 실패해 전체 판정이 탈락으로 전환됨"
        return "NO_GO_POC3", "동시 커밋 외 항목 탈락: 정리 잡 수정 후 재실행"
    if any(x == "INCONCLUSIVE" for x in v.values()):
        return "RERUN_POC3", "동시 커밋 조건이 만들어지지 않음(창 < 150초 또는 Pipelines 커밋 없음): 트래픽 확인 후 run 재실행"
    same_day_pending = any(e["verdict"] == "PENDING" for e in entries if e["id"] not in FOLLOWUP_IDS)
    if same_day_pending:
        return "PENDING", "당일 본 실행(setup·run)의 남은 단계를 실행하면 G1 판정 가능"
    followup_pending = any(e["verdict"] == "PENDING" for e in entries if e["id"] in FOLLOWUP_IDS)
    if followup_pending:
        return "PASS_PENDING_FOLLOWUP", ("당일 기준 모두 통과(G1 판정 가능) — 후속 확인 A(스냅샷 만료·재조회)·B(Pipelines 파일 재작성) 대기 중 "
                                         "(후속 실패 시 전체 판정이 NO_GO_POC3로 전환됨)")  # fmt: skip
    return "GO_LEAN_BASIN_CLEANUP", "PoC 3 전체 통과(당일 기준 + 후속 확인 A·B 완료): Lean Basin + 주간 TTL/GDPR 잡 유지"


def g1_status(entries: list[dict[str, Any]], *, rehearsal: bool) -> tuple[str, bool, str]:
    """Same-day G1 gate summary, independent of pending follow-ups (but flipped by follow-up FAIL)."""
    code, _ = overall(entries)
    if rehearsal:
        return "REHEARSAL", False, "리허설 실행(소규모): 게이트 판정에 쓰지 않음"
    if code == "GO_LEAN_BASIN_CLEANUP":
        return "PASS", True, "당일 기준 + 후속 확인 A·B 모두 통과 — G1 확정 가능"
    if code == "PASS_PENDING_FOLLOWUP":
        return "PASS", True, "당일 기준 모두 통과 — G1 판정 가능(후속 확인 A·B는 G1을 막지 않으며, 추후 실패 시 전체 판정 FAIL)"
    if code == "DECIDE_GDPR_FALLBACK":
        return "DECIDE_GDPR_FALLBACK", False, "동시 커밋만 탈락 — 브리프 6.8 폴백 분기 결정 필요"
    if code == "RERUN_POC3":
        return "RERUN", False, "동시 커밋 조건 미형성 — run 재실행 필요"
    if code == "PENDING":
        return "PENDING", False, "당일 본 실행 미완료 — setup/run 완료 후 G1 판정"
    return "FAIL", False, "탈락 항목 존재 — 수정 후 재실행 필요"


def _group_status(entries: list[dict[str, Any]], ids: frozenset[str]) -> str:
    vs = [e["verdict"] for e in entries if e["id"] in ids]
    if any(v == "FAIL" for v in vs):
        return "FAIL"
    if any(v == "PENDING" for v in vs):
        return "PENDING"
    if any(v == "WARN" for v in vs):
        return "WARN"
    return "PASS"


def _verdict_counts(entries: list[dict[str, Any]]) -> dict[str, int]:
    return {k: sum(1 for x in entries if x["verdict"] == k) for k in ("PASS", "WARN", "FAIL", "PENDING", "INCONCLUSIVE")}


def build(st: State, out_dir: Path) -> dict[str, Any]:
    c = Ctx(st)
    entries = [f(c) for f in CRITERIA]
    code, meaning = overall(entries)
    is_rehearsal = c.profile.name == "rehearsal"
    g1_code, g1_ready, g1_meaning = g1_status(entries, rehearsal=is_rehearsal)
    setup = c.setup
    fb = st.data.get("phases", {}).get("followup_b") or {}
    same_day_entries = [e for e in entries if e["id"] not in FOLLOWUP_IDS]
    followup_entries = [e for e in entries if e["id"] in FOLLOWUP_IDS]
    doc = {
        "poc": 3, "generated_at": iso(), "verdict": code, "verdict_meaning": meaning,
        "execution_notes": st.data.get("execution_notes", []),
        "prior_injection_attempts": setup.get("inject_history", []),
        "g1_verdict": g1_code, "g1_ready": g1_ready, "g1_meaning": g1_meaning,
        "followup_status": {
            "a_expiry_and_recheck": _group_status(entries, FOLLOWUP_A_IDS),
            "b_pipelines_rewrite": _group_status(entries, FOLLOWUP_B_IDS),
        },
        "profile": c.profile.name, "profile_description": c.profile.description,
        "rehearsal": is_rehearsal,
        "same_day_early": bool(c.run.get("early")),
        "compaction_backstop_used": bool(st.data.get("compaction_backstop_used")) or any(
            bool(p.get("compaction_backstop_used")) for p in st.data.get("phases", {}).values()),
        "compaction_backstops": {name: {"compaction_backstop_used": bool(p.get("compaction_backstop_used")),
                                        "status": p.get("compaction_backstop_status")}
                                 for name, p in st.data.get("phases", {}).items()},
        "deferred_for_followup_b": c.deferred_days_for_followup_b(),
        "instance": st.data.get("instance"), "setup_day": st.data.get("setup_day"),
        "criteria": entries,
        "counts": _verdict_counts(entries),
        "same_day_counts": _verdict_counts(same_day_entries),
        "followup_counts": _verdict_counts(followup_entries),
        "setup": {"cf_init": setup.get("cf_init"), "load": {k: v for k, v in (setup.get("load") or {}).items() if k in ("stats", "seconds")},
                  "baseline_tables": {t: (setup.get("baseline") or {}).get("tables", {}).get(t, {}).get("layout") for t in TABLES}},
        "run": {"early": bool(c.run.get("early")), "queued": c.run.get("queued"),
                "ttl_instance": (c.run.get("ttl") or {}).get("instance_id"),
                "gdpr_instance": (c.run.get("gdpr") or {}).get("instance_id"), "batch": c.run.get("batch"),
                "tail": c.run.get("tail"), "traffic": c.run.get("traffic")},
        "followup_b": {"queued": fb.get("queued"), "gdpr_instance": (fb.get("gdpr") or {}).get("instance_id"),
                       "batch": fb.get("batch"), "done_at": fb.get("done_at"), "traffic": fb.get("traffic")} if fb else None,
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
_SCOPE_LABEL = {"same_day": "당일", "followup_a": "후속 A", "followup_b": "후속 B"}


def _short(v: Any, n: int = 160) -> str:
    s = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, default=str)
    return (s[: n - 1] + "…") if len(s) > n else s


def render_md(doc: dict[str, Any]) -> str:
    L: list[str] = []
    L.append("# Hapsu PoC 3 리포트 — 주간 TTL/GDPR 정리 잡")
    L.append("")
    L.append(f"- **판정**: **`{doc['verdict']}`** — {doc['verdict_meaning']}")
    L.append(f"- **G1 게이트 판정**: **`{doc['g1_verdict']}`** — {doc['g1_meaning']}")
    for note in doc.get("execution_notes", []):
        L.append(f"- **실행 이력**: {_short(note, 3000)}")
    L.append(f"- **컴팩션 하네스 복구 개입**: {bool(doc.get('compaction_backstop_used'))} "
             f"(단계별: {_short(doc.get('compaction_backstops', {}), 1000)})")
    fs = doc["followup_status"]
    L.append(f"- **후속 확인 상태**: 후속 A(스냅샷 만료·재조회) {_V[fs['a_expiry_and_recheck']]} / 후속 B(Pipelines 파일 재작성) {_V[fs['b_pipelines_rewrite']]}")
    L.append("- **판정 규칙**: 당일 기준 8항목(1~7, 10)이 모두 통과이면 후속 A·B 대기 중에도 **`PASS_PENDING_FOLLOWUP`**으로 G1 판정 가능. 후속 A·B 중 하나라도 실패하면 전체 판정이 **`NO_GO_POC3`**로 전환됨.")
    c = doc["counts"]
    sc = doc["same_day_counts"]
    fc = doc["followup_counts"]
    L.append(f"- 항목: 전체 PASS {c['PASS']} / WARN {c['WARN']} / FAIL {c['FAIL']} / 대기 {c['PENDING']} / 판정 불가 {c['INCONCLUSIVE']} "
             f"(당일: PASS {sc['PASS']}·WARN {sc['WARN']}·FAIL {sc['FAIL']}·대기 {sc['PENDING']} / "
             f"후속: PASS {fc['PASS']}·WARN {fc['WARN']}·FAIL {fc['FAIL']}·대기 {fc['PENDING']})")  # fmt: skip
    if doc["rehearsal"]:
        L.append("- **리허설 실행**입니다(소규모, 대기 생략). 수치는 하네스 동작 확인용이며 게이트 판정에 쓰지 않습니다.")
    elif doc.get("same_day_early"):
        deferred = ", ".join(doc.get("deferred_for_followup_b") or []) or "S-2, S-1, S"
        L.append(f"- **당일 본 실행** (`run --early`): 48시간 닫힘 규칙으로 미뤄진 파티션(`{deferred}`)은 **후속 확인 B 대상**입니다(인스턴스는 후속 A·B 완료 후 정리).")
    L.append(f"- 프로파일: `{doc['profile']}` ({doc['profile_description']}), 설정일 S = {doc['setup_day']}, 생성 {doc['generated_at']}")
    L.append("")
    L.append("| # | 구분 | 통과 기준 | 판정 | 실측 요약 | 기준 |")
    L.append("|---|---|---|---|---|---|")
    for i, e in enumerate(doc["criteria"], 1):
        scope = _SCOPE_LABEL.get(e.get("scope", "same_day"), "당일")
        L.append(f"| {i} | {scope} | {e['criterion']} | {_V[e['verdict']]} | {_short(_summary(e))} | {e['threshold']} |")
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
    rec = {"setup": doc["setup"], "run": doc["run"], "followup_b": doc.get("followup_b"), "teardown": doc["teardown"]}
    L.append(json.dumps(rec, ensure_ascii=False, indent=2, default=str)[:6000])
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
        "recheck_no_resurrection": ("after_expiry_confirmed", "hours_after_commit", "days_changed", "target_rows_left"),
        "old_files_gone_after_expiry": ("hours_after_commit", "removed_by_jobs", "still_in_r2"),
        "workflow_container_exec": ("longest_step", "cold_start_s_gdpr", "steps_reusing_container"),
        "followup_b_pipelines_rewrite": ("day_s", "followup_target_rows", "day_s_total_rows"),
    }.get(e["id"], ())
    return {k: m.get(k) for k in pick} if isinstance(m, dict) else m

