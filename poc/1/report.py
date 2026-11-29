#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""PoC 1 verdict: reads poc/1/results/*.json, writes poc/1/report.json and poc/1/report.md.

report.md = generated verdict, spend and measurement tables (Korean) + findings_ko.FINDINGS
(hand-written interpretation, kept separate so a rerun regenerates the numbers without losing it).

  uv run --script poc/1/report.py
"""

from __future__ import annotations

import datetime as dt
import json
import math
import sys
from pathlib import Path
from typing import Any

POC = Path(__file__).resolve().parent
RES = POC / "results"
PRICE_PER_GB = 0.0025
MIN_BILLED = 10e6
R2_PRICE_GB_MONTH = 0.015
TARGET_ROWS = 600e6  # brief 6.8: 6-month target size (100M events/month)
TIMEOUT_S = 30


def load(name: str) -> Any:
    p = RES / name
    return json.loads(p.read_text()) if p.exists() else None


def load_measurements() -> dict[str, Any]:
    """Merges results/measurements*.json (a full run plus `--only` reruns); for a query ID that
    appears in several files, the most recently started record wins."""
    files = sorted(RES.glob("measurements*.json"))
    if not files:
        sys.exit("results/measurements*.json missing: run measure.ts first")
    by_id: dict[str, dict] = {}
    prefix = None
    for f in files:
        d = json.loads(f.read_text())
        if f.name == "measurements-verify.json" and len(files) > 1:
            continue  # superseded by the verify group of the full run
        prefix = prefix or d["stack_prefix"]
        for r in d["records"]:
            old = by_id.get(r["id"])
            if old is None or r["started_at"] >= old["started_at"]:
                by_id[r["id"]] = r
    records = sorted(by_id.values(), key=lambda r: r["started_at"])
    return {"stack_prefix": prefix, "records": records, "files": [f.name for f in files]}


M = load_measurements()
GT = load("ground_truth.json")
LAYOUT = load("loaded_layout.json")
PIPE = load("pipelines_layout.json")
REC = {r["id"]: r for r in M["records"]}
LOADED_ROWS = GT["events"]["total_rows"]


def cost(b: float | None) -> float | None:
    return None if b is None else max(b, MIN_BILLED) / 1e9 * PRICE_PER_GB


def first_ok(rec: dict | None) -> dict | None:
    return next((x for x in (rec or {}).get("runs", []) if x["ok"]), None)


def cold(rec: dict | None) -> dict | None:
    runs = (rec or {}).get("runs", [])
    return runs[0] if runs else None


def status_str(run: dict | None) -> str:
    if not run:
        return "-"
    if run["ok"]:
        return f"{run['status']}"
    return f"{run.get('status')} {run.get('error_kind') or ''} {run.get('error_code') or ''}".strip()


def secs(run: dict | None) -> float | None:
    return None if not run else run["elapsed_ms"] / 1000


def gb(b: float | None) -> str:
    if b is None:
        return "-"
    if b == 0:
        return "0 B"
    if b >= 1e9:
        return f"{b / 1e9:.2f} GB"
    if b >= 1e6:
        return f"{b / 1e6:.1f} MB"
    return f"{b / 1e3:.1f} KB"


def pct(x: float | None, digits: int = 1) -> str:
    return "-" if x is None else f"{x * 100:.{digits}f}%"


def nearest_rank(values: list[float], q: float) -> float | None:
    if not values:
        return None
    v = sorted(values)
    return v[max(0, math.ceil(q * len(v)) - 1)]


def ok_within(rec: dict | None, limit_s: float) -> bool:
    """Succeeded within the product's 30 s timeout on its first (cold) run."""
    c = cold(rec)
    return bool(c and c["ok"] and c["elapsed_ms"] / 1000 < limit_s)


def explain_ratio(rec: dict) -> float | None:
    est = (rec.get("explain") or {}).get("estimated_bytes")
    run = first_ok(rec)
    if est is None or not run or not run.get("bytes_scanned"):
        return None
    return est / run["bytes_scanned"]


# ---------------------------------------------------------------------------------------------
# Timelines
# ---------------------------------------------------------------------------------------------


def timeline_stats(win: str) -> dict[str, Any]:
    res = [r for r in M["records"] if r["group"] == f"timeline_{win}_resolve"]
    tl = [r for r in M["records"] if r["group"] == f"timeline_{win}"]
    both, only, fails, bytes_, heavy = [], [], [], [], []
    acc_resolve = all(r.get("check", {}).get("pass") for r in res)
    acc_rows = all(r.get("check", {}).get("pass") for r in tl)
    for r, t in zip(res, tl):
        rc, tc = cold(r), cold(t)
        if not (rc and tc and rc["ok"] and tc["ok"]):
            fails.append(t["id"])
            # A failed or timed-out query counts at the timeout (it never answered in time).
            only.append(max(secs(tc) or TIMEOUT_S, TIMEOUT_S) if not (tc and tc["ok"]) else secs(tc))
            both.append(TIMEOUT_S + (secs(rc) or 0))
            continue
        only.append(secs(tc))
        both.append(secs(rc) + secs(tc))
        bytes_.append(tc["bytes_scanned"] or 0)
        if "heavy" in t["id"]:
            heavy.append(secs(tc))
    warm = [secs(x) for t in tl for x in t["runs"][1:] if x["ok"]]
    return {
        "samples": len(tl),
        "p50_two_step_s": nearest_rank(both, 0.5),
        "p95_two_step_s": nearest_rank(both, 0.95),
        "max_two_step_s": max(both) if both else None,
        "p50_timeline_s": nearest_rank(only, 0.5),
        "p95_timeline_s": nearest_rank(only, 0.95),
        "max_timeline_s": max(only) if only else None,
        "heavy_max_timeline_s": max(heavy) if heavy else None,
        "warm_timeline_s": warm,
        "mean_bytes": sum(bytes_) / len(bytes_) if bytes_ else None,
        "max_bytes": max(bytes_) if bytes_ else None,
        "resolve_ids_exact": acc_resolve,
        "row_counts_exact": acc_rows,
        "failures": fails,
    }


TL7 = timeline_stats("7d")
TL30 = timeline_stats("30d")

# ---------------------------------------------------------------------------------------------
# Criteria
# ---------------------------------------------------------------------------------------------

F2 = REC.get("F2_merged_ordered_exact")  # README / get_schema shape (CTE referenced 3 times)
F1 = REC.get("F1_raw_ordered_exact")
F10 = REC.get("F10_merged_ordered_single_scan")  # one scan + per-actor windows
F9 = REC.get("F9_raw_ordered_single_scan")
F2_cold = cold(F2)


def scaled_cost(rec: dict | None) -> tuple[float | None, float | None]:
    run = first_ok(rec)
    b = run["bytes_scanned"] if run else None
    return b, (cost(b * TARGET_ROWS / LOADED_ROWS) if b else None)


F12 = REC.get("F12_merged_ordered_chain")  # CTE chain, each CTE used once, no windows/DISTINCT
F11 = REC.get("F11_raw_ordered_chain")


def funnel_form(name: str, raw101, merged101, merged600) -> dict[str, Any]:
    """One SQL shape of the merged six-month funnel: 101M measurement, 600M measurement
    (events_x6) when present, else linear extrapolation of the 101M bytes."""
    b101, extrapolated = scaled_cost(merged101)
    run600 = first_ok(merged600)
    b600 = run600["bytes_scanned"] if run600 else (b101 * TARGET_ROWS / LOADED_ROWS if b101 else None)
    c600 = cost(b600) if b600 else None
    exact = bool((merged101 or {}).get("check", {}).get("pass")) and bool((raw101 or {}).get("check", {}).get("pass"))
    if merged600 is not None:
        exact = exact and bool(merged600.get("check", {}).get("pass"))
    fast = ok_within(merged101, TIMEOUT_S) and ok_within(raw101, TIMEOUT_S) and (merged600 is None or ok_within(merged600, TIMEOUT_S))
    return {
        "form": name, "exact": exact, "under_30s": fast,
        "status_101m": status_str(cold(merged101)), "cold_s_101m": secs(cold(merged101)), "bytes_101m": b101,
        "status_600m": status_str(cold(merged600)) if merged600 else None, "cold_s_600m": secs(cold(merged600)) if merged600 else None,
        "bytes_600m": b600, "bytes_600m_measured": run600 is not None, "usd_600m": c600,
        "cost_ok": c600 is not None and c600 <= 0.15,
    }  # fmt: skip


FORMS = {
    "two_scan": funnel_form("2회 스캔 (1단계 / 2+3단계, 윈도·DISTINCT 없음)", REC.get("F13_raw_ordered_two_scan"),
                            REC.get("F14_merged_ordered_two_scan"), REC.get("Z11_x6_funnel_two_scan_merged")),
    "cte_x3": funnel_form("CTE 3회 참조 (README·ground truth 형태)", F1, F2, REC.get("Z1_x6_funnel_cte_merged")),
    "window_single_scan": funnel_form("단일 스캔 + 윈도", F9, F10, REC.get("Z2_x6_funnel_single_scan_merged")),
    "cte_chain": funnel_form("CTE 체인 (각 CTE 1회 참조, 윈도·DISTINCT 없음)", F11, F12, REC.get("Z9_x6_funnel_chain_merged")),
}
good = [f for f in FORMS.values() if f["exact"] and f["under_30s"] and f["cost_ok"]]
best = good[0] if good else min((f for f in FORMS.values() if f["usd_600m"]), key=lambda f: f["usd_600m"], default=None)
cte_cost_600m = FORMS["cte_x3"]["usd_600m"]
funnel_bytes, funnel_cost_600m = (best["bytes_600m"], best["usd_600m"]) if best else (None, None)
funnel_fast = any(f["exact"] and f["under_30s"] for f in FORMS.values())

split_tot = {t: REC.get(f"S_{t}_total") for t in ("raw", "merged")}
split_ok = bool(split_tot["merged"] and split_tot["merged"]["runs"][0]["ok"])
split_exact = bool(split_tot["merged"] and split_tot["merged"].get("check", {}).get("pass"))

required_ids = [
    "F1_raw_ordered_exact", "F2_merged_ordered_exact", "R1_dedup_qualify", "R2_dedup_group_by",
    "J1_properties_getters_6m", "E1_resolution_counts",
]  # fmt: skip
failures = []
for r in M["records"]:
    for x in r["runs"]:
        if not x["ok"] and x.get("phase") == "query" and r["id"] in REC:
            failures.append({
                "id": r["id"], "status": x.get("status"), "kind": x.get("error_kind"),
                "code": x.get("error_code"), "message": (x.get("error_message") or "")[:300],
                "elapsed_s": secs(x), "label": x["label"],
            })  # fmt: skip
required_failures = [f for f in failures if f["id"] in required_ids or f["id"].startswith("T_")]

conc = {q: [r for r in M["records"] if r["group"] == q and not r["id"].endswith("_wall")] for q in ("Q3", "Q5")}
conc_ok = all(cold(r) and cold(r)["ok"] for rs in conc.values() for r in rs) and all(conc.values())
conc_max = {q: max((secs(cold(r)) or 0) for r in rs) if rs else None for q, rs in conc.items()}

ratios = {r["id"]: explain_ratio(r) for r in M["records"] if r.get("explain")}


def chk(id_: str) -> bool:
    return bool(REC.get(id_, {}).get("check", {}).get("pass"))


exact_vs_approx = []
for exact, approx, label in [
    ("C1_total_distinct_exact", "C2_total_distinct_approx", "6개월 이벤트 수 (event_id)"),
    ("C3_month_distinct_exact", "C4_month_distinct_approx", "월별 이벤트 수 (event_id)"),
    ("C5_users_exact", "C6_users_approx", "6개월 고유 distinct_id"),
    ("C7_persons_merged_exact", "C8_persons_merged_approx", "6개월 고유 사람(병합 JOIN)"),
    ("R4_purchases_count_distinct", "R5_purchases_approx", "6개월 구매 수"),
    ("F3_merged_ordered_count_distinct", "F4_merged_ordered_approx", "순서 퍼널(병합) 최종 집계"),
    ("F5_raw_step_users_exact", "F6_raw_step_users_approx", "단계별 사용자(비순서, 병합 없음)"),
    ("F7_merged_step_users_exact", "F8_merged_step_users_approx", "단계별 사람(비순서, 병합)"),
]:
    e, a = REC.get(exact), REC.get(approx)
    exact_vs_approx.append({
        "label": label, "exact_id": exact, "approx_id": approx,
        "exact_status": status_str(cold(e)), "exact_s": secs(cold(e)), "exact_bytes": (first_ok(e) or {}).get("bytes_scanned"),
        "exact_check": (e or {}).get("check", {}).get("pass"),
        "approx_status": status_str(cold(a)), "approx_s": secs(cold(a)), "approx_bytes": (first_ok(a) or {}).get("bytes_scanned"),
        "approx_note": (a or {}).get("check", {}).get("note"),
    })  # fmt: skip
exact_rejected = [x for x in exact_vs_approx if not x["exact_status"].startswith("200")]

criteria = [
    {
        "id": "funnel_6m_latency", "source": "brief 6.8 PoC 1",
        "description": "6개월 3단계 퍼널(properties 필터, 식별자 병합 LEFT JOIN 포함) < 30초, 400/리소스 오류 없음",
        "threshold": "< 30 s, HTTP 200",
        "measured": {"forms": FORMS, "F2_warm_s": [secs(x) for x in (F2 or {}).get("runs", [])[1:] if x["ok"]]},
        "verdict": "pass" if funnel_fast else ("conditional" if split_ok else "fail"),
    },
    {
        "id": "timeline_7d_p95", "source": "brief 6.8 PoC 1",
        "description": "미정렬 7일 유저 타임라인 p95 (resolve_identity + 타임라인 2단계, 콜드)",
        "threshold": "< 10 s", "measured": TL7,
        "verdict": "pass" if TL7["p95_two_step_s"] is not None and TL7["p95_two_step_s"] < 10 and not TL7["failures"] else "fail",
    },
    {
        "id": "timeline_30d_p95", "source": "brief 6.8 PoC 1",
        "description": "미정렬 30일 유저 타임라인 p95 (2단계, 콜드)",
        "threshold": "< 30 s", "measured": TL30,
        "verdict": "pass" if TL30["p95_two_step_s"] is not None and TL30["p95_two_step_s"] < 30 and not TL30["failures"] else "fail",
    },
    {
        "id": "funnel_cost_600m", "source": "brief 6.8 PoC 1",
        "description": "6개월 퍼널(병합) 1회 과금, 목표 규모 6억 행 (events_x6에서 실측, 없으면 101M 실측의 선형 환산)",
        "threshold": "<= $0.15",
        "measured": {"basis": best["form"] if best else None, "bytes_600m": funnel_bytes, "usd_600m": funnel_cost_600m,
                     "forms": {k: {kk: f[kk] for kk in ("bytes_101m", "bytes_600m", "bytes_600m_measured", "usd_600m", "cost_ok", "exact")}
                               for k, f in FORMS.items()},
                     "requires_product_change": bool(good and not FORMS["cte_x3"]["cost_ok"])},
        "verdict": "pass" if funnel_cost_600m is not None and funnel_cost_600m <= 0.15 else "fail",
    },
    {
        "id": "accuracy_funnel", "source": "brief 6.8 PoC 1",
        "description": "중복 1% 주입 상태에서 고유 유저 퍼널 오차 0% (병합 전·후 모두)",
        "threshold": "0%",
        "measured": {k: REC.get(k, {}).get("check") for k in (
            "F1_raw_ordered_exact", "F2_merged_ordered_exact", "F11_raw_ordered_chain", "F12_merged_ordered_chain",
            "F13_raw_ordered_two_scan", "F14_merged_ordered_two_scan", "Z1_x6_funnel_cte_merged",
            "Z11_x6_funnel_two_scan_merged", "Z12_x6_funnel_two_scan_raw") if k in REC},  # fmt: skip
        # Every funnel that returned an answer must be exact (rejected forms have no answer).
        "verdict": "pass" if all(
            REC[k].get("check", {}).get("pass") for k in REC
            if (k.startswith("F") or k.startswith("Z")) and "funnel" in REC[k]["description"] and REC[k].get("check")
            and first_ok(REC[k]) and "approx" not in k
        ) and chk("F1_raw_ordered_exact") and chk("F2_merged_ordered_exact") else "fail",
    },
    {
        "id": "accuracy_revenue", "source": "brief 6.8 PoC 1",
        "description": "동일 금액 재전송 포함 매출 합계 오차 0% (QUALIFY 1행 축소)",
        "threshold": "0%",
        "measured": {"R1_qualify": REC.get("R1_dedup_qualify", {}).get("check"), "R2_group_by": REC.get("R2_dedup_group_by", {}).get("check"),
                     "R3_naive_overcount_cents": GT["revenue"]["sum_cents_naive"] - GT["revenue"]["sum_cents_dedup"]},
        "verdict": "pass" if chk("R1_dedup_qualify") else "fail",
    },
    {
        "id": "explain_vs_measured", "source": "brief 6.8 PoC 1",
        "description": "EXPLAIN 추정 vs result.metrics.bytes_scanned 실측 오차 확인",
        "threshold": "측정·기록 (판정 기준 없음)",
        "measured": {k: v for k, v in ratios.items() if v is not None},
        "verdict": "measured",
    },
    {
        "id": "error_classes", "source": "work plan 4, PoC 1 보강 1",
        "description": "400·502·타임아웃(+기타 4xx)을 모두 탈락 사유로 집계, 쿼리별 상태·오류 코드 기록",
        "threshold": "브리프 필수 쿼리(퍼널·매출·타임라인·병합 CTE·JSON)에 오류 0",
        "measured": {"all_failures": failures, "required_failures": required_failures},
        "verdict": "pass" if not required_failures else "fail",
    },
    {
        "id": "exact_vs_approx", "source": "work plan 4, PoC 1 보강 2",
        "description": "건수·퍼널 쿼리를 COUNT(DISTINCT)와 approx_distinct 두 형태로 실행",
        "threshold": "두 형태 모두 측정, 정확 집계만 거부되는 구간 기록",
        "measured": {"pairs": exact_vs_approx, "exact_rejected": [x["exact_id"] for x in exact_rejected]},
        "verdict": "measured",
    },
    {
        "id": "split_by_month", "source": "work plan 4, PoC 1 보강 3",
        "description": "월 단위 __ingest_ts 분할 순차 실행 + 클라이언트 합산 (6개월 퍼널이 거부되거나 30초 초과일 때 판정에 사용)",
        "threshold": "총 지연·총 과금 기록, 고유 유저 합산 정확성",
        "measured": {t: (None if not v else {"elapsed_s": secs(v["runs"][0]), "bytes": v["runs"][0].get("bytes_scanned"), "check": v.get("check")}) for t, v in split_tot.items()},
        "verdict": "not_needed" if funnel_fast else ("conditional" if split_ok and split_exact else "fail"),
    },
    {
        "id": "json_getters_at_scale", "source": "work plan 4, PoC 1 보강 4",
        "description": "1억 행 properties에서 json_get_str/int/float/bool·중첩 경로 결과 정확성·오류 여부",
        "threshold": "로컬 DuckDB 기대값과 정확히 일치, 오류 0",
        "measured": {"J1": REC.get("J1_properties_getters_6m", {}).get("check"), "J2": REC.get("J2_context_nested_1m", {}).get("check")},
        "verdict": "pass" if chk("J1_properties_getters_6m") and chk("J2_context_nested_1m") else "fail",
    },
    {
        "id": "concurrency_3_5", "source": "brief 6.8 PoC 1",
        "description": "동시 쿼리 3개(퍼널 2 + 매출), 5개(퍼널 + 매출 + 7일 타임라인 3)",
        "threshold": "모두 성공, 각 30초 이내",
        "measured": {"max_latency_s": conc_max, "all_ok": conc_ok},
        "verdict": "pass" if conc_ok and all((v or 99) < TIMEOUT_S for v in conc_max.values()) else "fail",
    },
    {
        "id": "context_vs_properties_bytes", "source": "brief 6.8 PoC 1 ④",
        "description": "PostHog 기기 키 context 이동 전/후 properties 스캔 바이트 (1천만 행·1개월 비교 테이블 2개)",
        "threshold": "측정·기록",
        "measured": {},
        "verdict": "measured",
    },
]

# Context comparison numbers.
ctx = {}
for t in ("events_ctx_after", "events_ctx_before"):
    ctx[t] = {
        "properties_column_bytes": (LAYOUT or {}).get(t, {}).get("column_bytes", {}).get("properties"),
        "filter_bytes": (first_ok(REC.get(f"X1_{t}_category_filter")) or {}).get("bytes_scanned"),
        "filter_s": secs(cold(REC.get(f"X1_{t}_category_filter"))),
        "properties_scan_bytes": (first_ok(REC.get(f"X2_{t}_properties_scan")) or {}).get("bytes_scanned"),
        "filter_check": REC.get(f"X1_{t}_category_filter", {}).get("check", {}).get("pass"),
    }
a, b = ctx["events_ctx_after"], ctx["events_ctx_before"]
if a["filter_bytes"] and b["filter_bytes"]:
    ctx["filter_bytes_saved"] = 1 - a["filter_bytes"] / b["filter_bytes"]
if a["properties_column_bytes"] and b["properties_column_bytes"]:
    ctx["properties_column_saved"] = 1 - a["properties_column_bytes"] / b["properties_column_bytes"]
criteria[-1]["measured"] = ctx

hard = [c for c in criteria if c["verdict"] in ("pass", "fail", "conditional")]
fails = [c["id"] for c in hard if c["verdict"] == "fail"]
conds = [c["id"] for c in hard if c["verdict"] == "conditional"]
if fails:
    code = "FAIL_CONTAINER_DUCKDB"
    next_action = (
        "브리프 6.8 결정 규칙: Basin SQL 탈락(400 거부·지연·비용 과다) → Container DuckDB 조회 엔진을 대체 후보로 "
        "같은 쿼리·기준으로 측정 (G1 사람 판정)"
    )
elif conds:
    code = "CONDITIONAL_PASS_SPLIT_BY_MONTH"
    next_action = "6개월 퍼널은 월 단위 분할 실행으로만 기준 충족: M3에 구간 분할 실행 추가 (G1 사람 판정)"
else:
    code = "PASS"
    next_action = "Basin SQL 단일 조회 엔진 유지, PoC 1 통과 (G1 사람 판정)"
    if criteria[3]["measured"]["requires_product_change"]:
        next_action += (
            ". 단, 비용 기준은 퍼널을 '2회 스캔' SQL 형태로 실행할 때만 충족합니다: 현재 README·ground truth의 CTE 3회 참조 "
            f"형태는 6억 행에서 ${cte_cost_600m:.3f}/회로 기준($0.15)을 넘습니다. 퍼널 SQL(향후 funnel 도구·get_schema 퍼널 안내·골든 테스트)을 2회 스캔 형태로 고정해야 합니다"
        )

# ---------------------------------------------------------------------------------------------
# Spend
# ---------------------------------------------------------------------------------------------

# Synthetic records (split totals, concurrency wall times) repeat their members' bytes: skip them.
all_runs = [x for r in M["records"] for x in r["runs"]
            if x.get("phase") in ("query", "query_extended") and x["label"] not in ("total", "wall")]  # fmt: skip
billed_runs = [x for x in all_runs if x["ok"]]
scan_bytes = sum(x.get("bytes_scanned") or 0 for x in billed_runs)
scan_usd = sum(cost(x.get("bytes_scanned") or 0) for x in billed_runs)
failed_runs = [x for x in all_runs if not x["ok"]]
# events_x6 only references the files of events: not extra storage.
storage_bytes = sum(v["file_bytes"]["total"] for k, v in (LAYOUT or {}).items() if k != "events_x6")
spend = {
    "basin_sql": {
        "queries_succeeded": len(billed_runs), "queries_failed": len(failed_runs),
        "bytes_scanned": scan_bytes, "usd": round(scan_usd, 4),
        "note": "실패·타임아웃 쿼리는 응답에 metrics가 없어 과금 여부를 알 수 없음(미포함). 월 10GB 포함분 차감 전 금액.",
    },
    "r2_storage": {"bytes": storage_bytes, "usd_per_month": round(storage_bytes / 1e9 * R2_PRICE_GB_MONTH, 3)},
    "other": "R2 업로드 Class A 요청 수천 건(~$0.01), Pipelines 행 2건, 카탈로그 커밋 수십 건: 사실상 $0",
}  # fmt: skip

report = {
    "generated_at": dt.datetime.now(dt.UTC).isoformat(),
    "stack_prefix": M["stack_prefix"],
    "verdict": {"code": code, "failed_criteria": fails, "conditional_criteria": conds, "next_action": next_action},
    "spend": spend,
    "dataset": {
        "generator": "poc/lib/generate/generate.py --rows 100000000 --users 1000000 --seed 1 (6 months from 2026-05-01, dup-rate 0.01)",
        "events_rows": GT["events"]["total_rows"], "distinct_event_ids": GT["events"]["distinct_event_ids"],
        "identity_edges_rows": GT["identity_edges"]["total_rows"],
        "loaded_layout": LAYOUT,
    },  # fmt: skip
    "criteria": criteria,
    "queries": [
        {
            "id": r["id"], "group": r["group"], "description": r["description"],
            "guard_ok": r["guard"]["ok"], "guard_bypassed": r["guard"]["bypassed"],
            "explain_estimated_bytes": (r.get("explain") or {}).get("estimated_bytes"),
            "runs": [{k: x.get(k) for k in ("label", "status", "ok", "elapsed_ms", "bytes_scanned", "files_scanned",
                                             "r2_requests", "cache_hits", "error_kind", "error_code", "error_message")}
                     | {"usd": cost(x.get("bytes_scanned")) if x["ok"] else None} for x in r["runs"]],
            "check": r.get("check"), "skipped": r.get("skipped"),
        } for r in M["records"]
    ],  # fmt: skip
}
(POC / "report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False, default=str) + "\n")

# ---------------------------------------------------------------------------------------------
# Markdown
# ---------------------------------------------------------------------------------------------

V = {"pass": "**통과**", "fail": "**탈락**", "conditional": "**조건부**", "measured": "측정", "not_needed": "불필요"}
L: list[str] = []
w = L.append
w("# Hapsu PoC 1 — Basin SQL 단독 성능·비용·정확성 리포트\n")
w(f"> 생성: `{report['generated_at']}` · 스택 접두사 `{M['stack_prefix']}` · 원시 측정값 [`report.json`](./report.json), 쿼리별 기록 [`results/measurements.json`](./results/measurements.json)\n")
w(f"## 판정: `{code}`\n")
w(f"{next_action}\n")
w("| 기준 | 출처 | 임계값 | 실측 | 판정 |\n|---|---|---|---|---|")


def short(c: dict) -> str:
    m = c["measured"]
    i = c["id"]
    if i == "funnel_6m_latency":
        return "; ".join(
            f"{f['form']}: 101M {f['status_101m']} {f['cold_s_101m'] or '-'}s"
            + (f", 600M {f['status_600m']} {f['cold_s_600m'] or '-'}s" if f["status_600m"] else "")
            for f in m["forms"].values()
        )
    if i.startswith("timeline"):
        return (f"2단계 p95 {m['p95_two_step_s']:.2f}s (타임라인만 p95 {m['p95_timeline_s']:.2f}s, 최대 {m['max_timeline_s']:.2f}s), "
                f"{m['samples']}명, ID·행 수 정확 {m['resolve_ids_exact'] and m['row_counts_exact']}") if m["p95_two_step_s"] is not None else "-"
    if i == "funnel_cost_600m":
        return "; ".join(
            f"{FORMS[k]['form']}: " + (
                f"{gb(f['bytes_600m'])}{'(실측)' if f['bytes_600m_measured'] else '(환산)'} = ${f['usd_600m']:.3f} "
                f"({'통과' if f['cost_ok'] else '탈락'})" if f["usd_600m"] else "실행 거부"
            )
            for k, f in m["forms"].items()
        )
    if i == "accuracy_funnel":
        return ", ".join(f"`{k.split('_')[0]}` {'일치' if v and v['pass'] else ('불일치' if v else '-')}" for k, v in m.items())
    if i == "accuracy_revenue":
        r1 = m["R1_qualify"] or {}
        return f"QUALIFY {r1.get('actual')} (기대 {r1.get('expected')}), 일치 {r1.get('pass')}"
    if i == "explain_vs_measured":
        vals = [v for v in m.values() if v]
        return f"추정/실측 비율 {min(vals):.1f}x ~ {max(vals):.0f}x (쿼리 {len(vals)}개)" if vals else "-"
    if i == "error_classes":
        return f"전체 실패 {len(m['all_failures'])}건, 필수 쿼리 실패 {len(m['required_failures'])}건"
    if i == "exact_vs_approx":
        return f"정확 집계 거부 {len(m['exact_rejected'])}건: {', '.join(m['exact_rejected']) or '없음'}"
    if i == "split_by_month":
        mm = m.get("merged") or {}
        return f"병합 6회 순차 {mm.get('elapsed_s') or '-'}s, {gb(mm.get('bytes'))}, 단순 합산 {(mm.get('check') or {}).get('note', '-')}"
    if i == "json_getters_at_scale":
        return f"6개월 properties {(m['J1'] or {}).get('note', '-')}, 중첩 context 일치 {(m['J2'] or {}).get('pass')}"
    if i == "concurrency_3_5":
        return f"최대 지연 Q3 {m['max_latency_s'].get('Q3')}s / Q5 {m['max_latency_s'].get('Q5')}s, 전부 성공 {m['all_ok']}"
    if i == "context_vs_properties_bytes":
        return f"properties 필터 스캔 {pct(m.get('filter_bytes_saved'))} 감소, properties 컬럼 {pct(m.get('properties_column_saved'))} 감소"
    return ""


for c in criteria:
    w(f"| {c['description']} | {c['source']} | {c['threshold']} | {short(c)} | {V[c['verdict']]} |")
w("")

w("## 지출 (실제 사용량)\n")
w("| 항목 | 양 | 금액 |\n|---|---|---|")
w(f"| Basin SQL 스캔 (성공 {len(billed_runs)}회) | {gb(scan_bytes)} | ${scan_usd:.3f} (월 10GB 포함분 차감 전) |")
w(f"| Basin SQL 실패·타임아웃 {len(failed_runs)}회 | metrics 없음 | 과금 여부 미확인 |")
w(f"| R2 저장 (4개 테이블 데이터 파일) | {gb(storage_bytes)} | ${storage_bytes / 1e9 * R2_PRICE_GB_MONTH:.2f}/월 (스택 유지 중) |")
w("| R2 업로드 요청·카탈로그 커밋·Pipelines 2행 | 수천 건 | ~$0.01 |")
w("")

w("## 적재한 데이터와 실제 Pipelines 레이아웃의 차이\n")
ev = (LAYOUT or {}).get("events", {})
pe = PIPE["tables"]["events"] if PIPE else {}
w("| 항목 | Pipelines가 만든 테이블 (부트스트랩 1행) | PoC 1 적재분 |\n|---|---|---|")
w("| 스키마·필드 ID | `__ingest_ts`=1부터 마지막 컬럼 `normalization_version`까지 테이블 스키마 순서 | 동일 (테이블 스키마의 필드 ID로 Parquet 작성) |")
w(f"| 파티션 스펙 / 정렬 | `{' '.join(pe.get('partition_spec', '').split())}` / `{pe.get('sort_order')}` | 동일 (같은 테이블에 커밋) |")
w(f"| Parquet 작성기 | `{(pe.get('footers') or [{}])[0].get('created_by')}`, ZSTD, 딕셔너리, 통계 | pyarrow 22, ZSTD, 딕셔너리, 컬럼 통계, 행 그룹 최대 1,048,576행 |")
w(f"| 파일 경로 | `<table>/data/<uuid>.parquet` | 동일 |")
w(f"| 파일 수·크기 | 60초 roll마다 파티션별 소형 파일 → 컴팩션이 128MB 목표로 병합 | 하루 1파일 {ev.get('data_files', 0) - 1}개, 중앙값 {gb((ev.get('file_bytes') or {}).get('median'))}, 최대 {gb((ev.get('file_bytes') or {}).get('max'))} (컴팩션 완료 상태 근사) |")
w(f"| 스냅샷·매니페스트 | 커밋마다 1스냅샷(~2분 주기), 컴팩션 재작성 | 월별 커밋 6회 → 매니페스트 {ev.get('manifests')}개 |")
w("")

w("## 측정 결과\n")


def qtable(ids: list[str], title: str) -> None:
    w(f"### {title}\n")
    w("| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |\n|---|---|---|---|---|---|---|---|---|---|---|")
    for i in ids:
        r = REC.get(i)
        if not r:
            continue
        c = cold(r)
        warm = [x for x in r["runs"][1:] if x["ok"] and x["phase"] == "query"]
        ok = first_ok(r)
        ext = next((x for x in r["runs"] if x.get("phase") == "query_extended"), None)
        est = (r.get("explain") or {}).get("estimated_bytes")
        ratio = explain_ratio(r)
        chk_ = r.get("check")
        status = status_str(c) + (f" → 연장 {status_str(ext)} {secs(ext):.1f}s" if ext else "")
        w(f"| `{i}` | {r['description'].replace('|', '/')} | {status} |{secs(c) if c else '-'} | "
          f"{', '.join(f'{secs(x):.1f}' for x in warm) or '-'} | {gb((ok or {}).get('bytes_scanned'))} | "
          f"{(ok or {}).get('files_scanned', '-')} | {gb(est)} | {f'{ratio:.1f}x' if ratio else '-'} | "
          f"{f'${cost(ok['bytes_scanned']):.4f}' if ok and ok.get('bytes_scanned') is not None else '-'} | "
          f"{'-' if not chk_ else ('일치' if chk_['pass'] else '불일치') + (f' ({chk_['note']})'.replace('|', '') if chk_.get('note') else '')} |")
    w("")


qtable([i for i in REC if i.startswith("V")], "적재 검증·파티션 프루닝")
qtable([i for i in REC if i.startswith("F")], "6개월 3단계 퍼널 (properties 필터, 식별자 병합)")
w("### 퍼널 SQL 형태별 비교 (병합 퍼널)\n")
w("| 형태 | 정확 | 101M 상태 | 101M 콜드 s | 101M 스캔 | 600M 상태 | 600M 콜드 s | 600M 스캔 | 600M $/회 | ≤ $0.15 |\n|---|---|---|---|---|---|---|---|---|---|")
for f in FORMS.values():
    w(f"| {f['form']} | {f['exact']} | {f['status_101m']} | {f['cold_s_101m'] or '-'} | {gb(f['bytes_101m'])} | {f['status_600m'] or '-'} | "
      f"{f['cold_s_600m'] or '-'} | {gb(f['bytes_600m'])}{'' if f['bytes_600m_measured'] else ' (환산)'} | "
      f"{f'${f['usd_600m']:.3f}' if f['usd_600m'] else '-'} | {f['cost_ok']} |")
w("")
qtable([i for i in REC if i.startswith("Z") and not i.startswith("Z_x6_T")], "목표 규모 6억 행 실측 (`events_x6`: 모든 데이터 파일을 6회 참조)")
x6t = [r for r in M["records"] if r["group"].startswith("scale6_timeline")]
if x6t:
    w("600M 타임라인 (가드 우회, 같은 SQL):\n")
    w("| 창 | 표본 | 콜드 p95 | 최대 | 평균 스캔 | 행 수 정확 |\n|---|---|---|---|---|---|")
    for win in ("7d", "30d"):
        rs = [r for r in x6t if r["group"] == f"scale6_timeline_{win}"]
        lat = [secs(cold(r)) if cold(r) and cold(r)["ok"] else TIMEOUT_S for r in rs]
        by = [first_ok(r)["bytes_scanned"] for r in rs if first_ok(r)]
        w(f"| {win} | {len(rs)} (헤비 6명) | {nearest_rank(lat, 0.95):.2f}s | {max(lat):.2f}s | {gb(sum(by) / len(by) if by else None)} | {all(r.get('check', {}).get('pass') for r in rs)} |")
    w("")
qtable([i for i in REC if i.startswith("R")], "매출 합계 (중복 축소)")
qtable([i for i in REC if i.startswith("C")], "건수 — COUNT(DISTINCT) vs approx_distinct")
qtable([i for i in REC if i.startswith("J")], "JSON getter 대량 재확인")
qtable([i for i in REC if i.startswith("E")], "식별자 병합 CTE")

w("### 유저 타임라인 (미정렬, `__ingest_ts` 프루닝, 2단계)\n")
w("표본: 창(7일 = 2026-10-25~11-01, 30일 = 10-02~11-01)마다 30명 — 이벤트 수 상위 6명(헤비 유저), 계정 연결된 사람 무작위 20명, 연결 없는 distinct_id 무작위 4명(시드 고정, `local_truth.py`). 1단계는 `resolve_identity` 도구의 SQL 그대로, 2단계는 도구의 `timeline_sql` 형태(LIMIT만 10,000).\n")
w("| 창 | 표본 | 2단계 p50 | 2단계 p95 | 타임라인 p50 | 타임라인 p95 | 타임라인 최대 | 헤비 최대 | 평균 스캔 | 최대 스캔 | ID·행 수 정확 | 실패 |\n|---|---|---|---|---|---|---|---|---|---|---|---|")
for name, s in (("7일", TL7), ("30일", TL30)):
    f = lambda v: "-" if v is None else f"{v:.2f}s"  # noqa: E731
    w(f"| {name} | {s['samples']} | {f(s['p50_two_step_s'])} | {f(s['p95_two_step_s'])} | {f(s['p50_timeline_s'])} | {f(s['p95_timeline_s'])} | {f(s['max_timeline_s'])} | {f(s['heavy_max_timeline_s'])} | {gb(s['mean_bytes'])} | {gb(s['max_bytes'])} | {s['resolve_ids_exact'] and s['row_counts_exact']} | {len(s['failures'])} |")
w(f"\n웜 재실행(표본 앞 3명): 7일 {', '.join(f'{x:.1f}s' for x in TL7['warm_timeline_s'])} / 30일 {', '.join(f'{x:.1f}s' for x in TL30['warm_timeline_s'])}\n")

w("### PostHog 기기 키: `context` 이동 후 vs 레거시(`properties`에 중복)\n")
w("방법: 같은 시드로 1천만 행·10만 유저·1개월을 `--posthog-legacy-properties` 유무만 바꿔 두 번 생성해 `events_ctx_after`/`events_ctx_before` 테이블(같은 스키마·스펙, PyIceberg로 생성)에 적재. 두 테이블은 행·`context`가 같고 PostHog 클라이언트 행의 `properties`만 다릅니다. 이 두 테이블은 제품 가드(테이블 목록 고정)를 우회해 실행했습니다.\n")
w("| 테이블 | properties 컬럼 (매니페스트) | properties 필터 스캔 | 필터 콜드 s | properties 전체 읽기 스캔 | 결과 일치 |\n|---|---|---|---|---|---|")
for t in ("events_ctx_after", "events_ctx_before"):
    c = ctx[t]
    w(f"| `{t}` | {gb(c['properties_column_bytes'])} | {gb(c['filter_bytes'])} | {c['filter_s']} | {gb(c['properties_scan_bytes'])} | {c['filter_check']} |")
w(f"\n`context` 이동으로 properties 필터 스캔 {pct(ctx.get('filter_bytes_saved'))}, properties 컬럼 {pct(ctx.get('properties_column_saved'))} 감소.\n")

qtable([i for i in REC if i.startswith("Q")], "동시 쿼리")
w("벽시계: " + ", ".join(f"{q} {secs(REC[f'{q}_wall']['runs'][0]):.1f}s" for q in ("Q3", "Q5") if f"{q}_wall" in REC) + "\n")
qtable(sorted(i for i in REC if i.startswith("S_")), "월 단위 `__ingest_ts` 분할 실행 (보강 3)")
qtable([i for i in REC if i.startswith("X")], "context 비교 쿼리")

w("### 거부·실패 응답 원문\n")
seen = set()
for r in M["records"]:
    for x in r["runs"]:
        if not x["ok"] and x.get("raw_error_body"):
            key = (x.get("status"), x.get("error_code"), (x.get("error_message") or "")[:70])
            if key in seen:
                continue
            seen.add(key)
            w(f"- `{r['id']}` ({x['label']}): HTTP {x.get('status')}, BasinSqlClient 분류 `{x.get('error_kind')}`\n\n  ```json\n  {x['raw_error_body'][:1500]}\n  ```\n")
if not seen:
    w("없음\n")

sys.path.insert(0, str(POC))
from findings_ko import FINDINGS  # noqa: E402

w(FINDINGS)

(POC / "report.md").write_text("\n".join(L) + "\n")
print(f"verdict {code}; failed={fails} conditional={conds}; wrote report.json, report.md")
