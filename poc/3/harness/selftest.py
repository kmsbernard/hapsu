"""Offline checks of the parts a rehearsal cannot reach (no network).

- the expiration check on a synthetic before/after listing (a real expiry takes a day);
- the overall verdict codes, including the brief's fallback rule;
- the scenario ground truth against the deletion predicate as the job implements it
  (gdpr_predicate.events_match on the same rows);
- profile chunking covers each day exactly once; the proxy only matches commit requests.
"""

from __future__ import annotations

import shutil
import tempfile
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import pyarrow as pa

from harness import checks, data, report
from harness.env import State
from harness.faultproxy import COMMIT_PATH


def _expiry_case(tmp: Path, still: int, hours: float, orphans: int = 0) -> str:
    st = State.__new__(State)
    st.instance, st.dir = "hapsu-p4-selfts", tmp / f"case-{still}-{hours}-{orphans}"
    st.path = st.dir / "state.json"
    commit_ms = datetime(2026, 12, 1, tzinfo=UTC).timestamp() * 1000
    at = datetime(2026, 12, 1, tzinfo=UTC) + timedelta(hours=hours)
    removed = [f"t/data/f{i}.parquet" for i in range(10)]
    listing = {k: {} for k in removed[:still]}
    referenced: set[str] = set()
    if orphans:
        listing.update({f"t/data/hapsu-gdpr-b/x{i}.parquet": {} for i in range(orphans)})
    table = {"removed_by_jobs": len(removed), "still_in_r2": len(checks.still_present(removed, listing)),
             "job_orphans": len(checks.job_orphans(listing, referenced))}  # fmt: skip
    st.data = {"setup_day": "2026-11-28", "profile": "rehearsal", "phases": {
        "run": {"tail": {"events": {"commit_ts_ms": commit_ms}}},
        "expire": {"checks": [{"at": at.isoformat(), "tables": {"events": table, "identity_edges": dict(table)}}]}}}  # fmt: skip
    return report.c_expiry(report.Ctx(st))["verdict"]


def main() -> int:
    failures: list[str] = []

    def check(name: str, ok: bool) -> None:
        print(f"{'ok  ' if ok else 'FAIL'} {name}")
        if not ok:
            failures.append(name)

    tmp = Path(tempfile.mkdtemp(prefix="poc3-selftest-"))
    try:
        # expiration: synthetic before/after
        check("expiry: all old files gone -> PASS", _expiry_case(tmp, 0, 30) == "PASS")
        check("expiry: files still there after 30 h -> PENDING", _expiry_case(tmp, 4, 30) == "PENDING")
        check("expiry: files still there after 120 h -> FAIL", _expiry_case(tmp, 4, 120) == "FAIL")
        check("expiry: an orphaned job file -> FAIL", _expiry_case(tmp, 0, 30, orphans=1) == "FAIL")
        before = {"a": {"day": "2026-01-01"}, "b": {"day": "2026-01-02"}, "c": {"day": "2026-01-02"}}
        after = {"c": {"day": "2026-01-02"}, "d": {"day": "2026-01-02"}}
        check("removed_files", checks.removed_files(before, after) == ["a", "b"])
        check("removed_files by day", checks.removed_files(before, after, {"2026-01-02"}) == ["b"])
        lst = {"x/data/hapsu-gdpr-B1/d/0.parquet": {}, "x/data/hapsu-gdpr-B1/d/1.parquet": {}, "x/data/p.parquet": {}}
        check("job_orphans", checks.job_orphans(lst, {"x/data/hapsu-gdpr-B1/d/0.parquet"}, "B1") == ["x/data/hapsu-gdpr-B1/d/1.parquet"])
        check("classify_unreferenced", checks.classify_unreferenced(lst, set()) == {"gdpr_job": 2, "pipelines_or_other": 1})

        # overall verdict and the fallback rule
        def ov(**v: str) -> str:
            ids = ["ttl_under_30s", "concurrent_commit_snap_changed", "gdpr_365_day_user_deleted", "old_files_gone_after_expiry"]
            return report.overall([{"id": i, "verdict": v.get(i, "PASS")} for i in ids])[0]

        check("all PASS -> GO", ov() == "GO_LEAN_BASIN_CLEANUP")
        check("WARN still GO", ov(ttl_under_30s="WARN") == "GO_LEAN_BASIN_CLEANUP")
        check("only concurrent FAIL -> DECIDE_GDPR_FALLBACK", ov(concurrent_commit_snap_changed="FAIL") == "DECIDE_GDPR_FALLBACK")
        check("other FAIL -> NO_GO", ov(gdpr_365_day_user_deleted="FAIL") == "NO_GO_POC3")
        check("concurrent + other FAIL -> NO_GO",
              ov(concurrent_commit_snap_changed="FAIL", ttl_under_30s="FAIL") == "NO_GO_POC3")
        check("INCONCLUSIVE -> RERUN", ov(concurrent_commit_snap_changed="INCONCLUSIVE") == "RERUN_POC3")
        check("pending -> PENDING", ov(old_files_gone_after_expiry="PENDING") == "PENDING")

        # ground truth vs the job's own predicate
        from hapsu_cleanup.gdpr_predicate import (
            Edge,
            events_match,
            project_sets,
            resolve_targets,
        )

        d0 = date(2026, 11, 29)
        rows, edges = [], []
        for o in data.PROFILES["rehearsal"].history_days:
            base = datetime.combine(d0 + timedelta(days=o), datetime.min.time(), UTC)
            for i in range(4):
                ev, ed = data.scenario_slice(o, i, [base + timedelta(hours=6 * i, minutes=k) for k in range(11)])
                rows += ev
                edges += ed
        targets = resolve_targets([("r1", data.PROJECT, data.T)],
                                  [Edge(e["project_id"], e["from_id"], e["to_id"], e["edge_type"]) for e in edges])  # fmt: skip
        arrow = pa.Table.from_pylist([{k: r[k] for k in ("project_id", "distinct_id", "user_id")} for r in rows])
        mask = events_match(arrow, project_sets(targets)).to_pylist()
        truth = [data.classify(r) == "target" for r in rows]
        check("scenario 'target' == job predicate on every row", mask == truth)
        check("scenario has PostHog user_id NULL target rows", data.tally(rows).get("target_user_id_null", 0) > 0)
        check("shared device is a conflict for the job", any(t.conflicts for t in targets))

        # profiles and proxy
        for name, p in data.PROFILES.items():
            days = [d for c in data.chunks(p) for d in c.days]
            check(f"profile {name}: chunks cover each day once", sorted(days) == p.all_days())
        acct = "0" * 32
        check("proxy matches a table commit", bool(COMMIT_PATH.match(f"/{acct}/bkt/v1/{acct}_bkt/namespaces/hapsu/tables/events")))
        check("proxy ignores credentials", not COMMIT_PATH.match(f"/{acct}/bkt/v1/p/namespaces/hapsu/tables/events/credentials"))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{'all ok' if not failures else f'{len(failures)} failed'}")
    return 1 if failures else 0
