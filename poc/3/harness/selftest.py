"""Offline checks of the parts a rehearsal cannot reach (no network).

- the expiration check on a synthetic before/after listing (a real expiry takes a day);
- the overall verdict codes, including the brief's fallback rule;
- the scenario ground truth against the deletion predicate as the job implements it
  (gdpr_predicate.events_match on the same rows);
- profile chunking covers each day exactly once; the proxy only matches commit requests;
- the harness's local GDPR CLI sequence against a local SQL catalog and file store
  (owner propagation across steps, round-to-round lease handoff, prepare-step failure check).
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pyarrow as pa

from harness import checks, data, phases, report
from harness.env import NAMESPACE, PROJECT, REPO, TABLES, HarnessError, State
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


def _local_iceberg_schema(table: str):
    from pyiceberg.schema import Schema
    from pyiceberg.types import (
        BooleanType,
        DoubleType,
        IntegerType,
        LongType,
        NestedField,
        StringType,
        TimestamptzType,
    )

    types = {
        "string": StringType(),
        "json": StringType(),
        "int32": IntegerType(),
        "int64": LongType(),
        "bool": BooleanType(),
        "float64": DoubleType(),
    }
    spec = json.loads((REPO / "packages" / "schema" / "streams" / f"{table}.schema.json").read_text())
    fields = [NestedField(1, "__ingest_ts", TimestamptzType(), required=True)]
    for i, f in enumerate(spec["fields"], start=2):
        ftype = TimestamptzType() if f["type"] == "timestamp" else types[f["type"]]
        fields.append(NestedField(i, f["name"], ftype, required=f["required"]))
    return Schema(*fields)


def _check_local_gdpr_cli(tmp: Path, check) -> None:
    """Exercise the harness's local GDPR CLI sequence as real subprocesses against a local
    SQLite Iceberg catalog and file:// GDPR store.

    Note: `cli.build_maintenance` returns None for `HAPSU_CATALOG_TYPE=sql` (there is no
    Cloudflare compaction API locally), so `gdpr pause` executes its lease `continue` check
    and then fails with "no compaction control configured". We verify that lease continuation
    succeeds (no `lease_lost`, generation increments) and that `run_local_prepare` stops with
    `HarnessError` on a non-zero `pause`, then advance `state.json["phase"]` to `"paused"` so
    `rewrite`, `abort`, `commit`, and `finalize` all run end-to-end as real CLI processes.
    """
    from hapsu_cleanup.gdpr_lease import LEASE_KEY
    from hapsu_cleanup.gdpr_queue import QUEUE_KEY, DeleteRequest, render_queue
    from hapsu_cleanup.store import LocalStore
    from pyiceberg.catalog.sql import SqlCatalog
    from pyiceberg.io.pyarrow import schema_to_pyarrow
    from pyiceberg.partitioning import PartitionField, PartitionSpec
    from pyiceberg.transforms import DayTransform

    work = tmp / "local-gdpr"
    warehouse_dir = work / "warehouse"
    store_dir = work / "store"
    warehouse_dir.mkdir(parents=True)
    store_dir.mkdir(parents=True)

    cat_uri = f"sqlite:///{work / 'catalog.db'}"
    cat_wh = f"file://{warehouse_dir}"
    cat = SqlCatalog("hapsu", uri=cat_uri, warehouse=cat_wh)
    cat.create_namespace(NAMESPACE)
    part_spec = PartitionSpec(PartitionField(source_id=1, field_id=1000, transform=DayTransform(), name="__ingest_ts_day"))

    d0 = datetime.now(UTC).date()
    ev_rows, ed_rows = data.inject_rows(d0)
    for table_name, by_day in (("events", ev_rows), ("identity_edges", ed_rows)):
        tbl = cat.create_table((NAMESPACE, table_name), _local_iceberg_schema(table_name), partition_spec=part_spec)
        arrow_schema = schema_to_pyarrow(tbl.schema(), include_field_ids=False)
        for _o, rows in sorted(by_day.items()):
            tbl.append(data._rows_table(rows, arrow_schema))

    store = LocalStore(store_dir)
    req = DeleteRequest(request_id="req-selftest-1", project_id=PROJECT, user_id=data.I, requested_at=f"{d0.isoformat()}T00:00:00Z")
    store.put(QUEUE_KEY, render_queue([req]))

    local_env = {
        **os.environ,
        "HAPSU_CATALOG_TYPE": "sql",
        "HAPSU_CATALOG_URI": cat_uri,
        "HAPSU_CATALOG_WAREHOUSE": cat_wh,
        "HAPSU_NAMESPACE": NAMESPACE,
        "HAPSU_GDPR_STORE": f"file://{store_dir}",
        "HAPSU_COMMIT_MAX_ATTEMPTS": "2",
        "HAPSU_COMMIT_RETRY_BACKOFF_SECONDS": "0",
    }

    lease_errors: list[str] = []

    def read_lease_doc() -> dict[str, Any]:
        return json.loads((store_dir / LEASE_KEY).read_text())

    def mark_paused(batch_id: str) -> None:
        state_path = store_dir / "batches" / batch_id / "state.json"
        doc = json.loads(state_path.read_text())
        doc["phase"] = "paused"
        state_path.write_text(json.dumps(doc, indent=2) + "\n")

    def raw_runner(*args: str, owner: str, extra_env: dict[str, str] | None = None, check: bool = False):
        env = {**local_env, **(extra_env or {})}
        rc, out, secs = phases.run_gdpr_cli(*args, env=env, owner=owner, check=check)
        if out.get("status") in ("lease_lost", "lease_refused"):
            lease_errors.append(f"{args[0]}({owner}): {out.get('status')}")
        return rc, out, secs

    def sql_prepare_runner(*args: str, owner: str, extra_env: dict[str, str] | None = None, check: bool = False):
        if args and args[0] == "pause":
            gen_before = read_lease_doc()["generation"]
            rc_p, out_p, secs_p = raw_runner(*args, owner=owner, extra_env=extra_env, check=False)
            gen_after = read_lease_doc()["generation"]
            if out_p.get("status") in ("lease_lost", "lease_refused"):
                raise HarnessError(f"pause lost lease: {out_p}")
            if rc_p == 0:
                return rc_p, out_p, secs_p
            if "no compaction control" not in str(out_p.get("error", "")) or gen_after <= gen_before:
                raise HarnessError(f"pause failed unexpectedly: {out_p}")
            batch_id = args[args.index("--batch") + 1]
            mark_paused(batch_id)
            return 0, {"ok": True, "status": "paused"}, secs_p
        return raw_runner(*args, owner=owner, extra_env=extra_env, check=check)

    owner_r1 = phases.inject_owner("selftest", "reject")
    owner_fin = phases.inject_owner("selftest", "finish")
    owner_other = phases.inject_owner("selftest", "other")

    # Round 1: plan -> pause (lease continue ok, maintenance refused -> HarnessError on check=True) -> rewrite -> abort
    batch, units, planned = phases.run_local_plan(raw_runner, owner_r1)
    check("local gdpr: plan acquires lease for owner", planned.get("status") == "planned" and read_lease_doc()["owner"] == owner_r1)

    rc_wrong, wrong_out, _ = phases.run_gdpr_cli("pause", "--batch", batch, env=local_env, owner=owner_other)
    check("local gdpr: mismatched owner gets lease_lost", rc_wrong == 1 and wrong_out.get("status") == "lease_lost")

    pause_raised = False
    try:
        phases.run_local_prepare(raw_runner, batch, units, owner_r1)
    except HarnessError as exc:
        pause_raised = "no compaction control" in str(exc) and "lease_lost" not in str(exc)
    check("local gdpr: failed pause raises HarnessError (no lease_lost)", pause_raised)

    phases.run_local_prepare(sql_prepare_runner, batch, units, owner_r1)
    check("local gdpr: round 1 rewrite succeeds for all units", not lease_errors and len(units) >= 4)

    rewrite_raised = False
    try:
        phases.run_gdpr_cli("rewrite", "--batch", batch, "--unit", "events/1999-01-01", env=local_env, owner=owner_r1, check=True)
    except HarnessError:
        rewrite_raised = True
    check("local gdpr: failed rewrite raises HarnessError", rewrite_raised)

    rc_a, abort_out, _ = raw_runner("abort", "--batch", batch, owner=owner_r1)
    lease_after_abort = read_lease_doc()
    check(
        "local gdpr: abort removes orphans and releases lease",
        rc_a == 0
        and abort_out.get("status") == "aborted"
        and (abort_out.get("orphans_removed") or {}).get("events", 0) == len(ev_rows)
        and lease_after_abort["state"] == "released",
    )

    # Round 2 (finish): new owner takes over released lease -> prepare -> commit both tables -> finalize
    batch2, units2, planned2 = phases.run_local_plan(raw_runner, owner_fin)
    took = planned2.get("lease_taken_over_from") or {}
    check(
        "local gdpr: next round resumes batch and takes over released lease",
        batch2 == batch
        and planned2.get("status") == "resumed"
        and took.get("owner") == owner_r1
        and took.get("state") == "released",
    )

    phases.run_local_prepare(sql_prepare_runner, batch2, units2, owner_fin)
    fin = phases.run_local_finish(raw_runner, batch2, owner_fin)
    lease_final = read_lease_doc()
    check(
        "local gdpr: finish commits both tables and finalizes without lease_lost",
        all(fin["commits"][t]["exit"] == 0 and fin["commits"][t]["status"] == "committed" for t in TABLES)
        and fin["finalize_exit"] == 0
        and fin["finalize_status"] == "finalized"
        and lease_final["owner"] == owner_fin
        and lease_final["state"] == "released"
        and not lease_errors,
    )

    ev_after = cat.load_table((NAMESPACE, "events")).scan(selected_fields=("distinct_id",)).to_arrow().to_pylist()
    ed_after = cat.load_table((NAMESPACE, "identity_edges")).scan(selected_fields=("from_id", "to_id")).to_arrow().to_pylist()
    check(
        "local gdpr: target deleted and kept rows intact",
        sum(1 for r in ev_after if r["distinct_id"] in (data.I, data.IA)) == 0
        and sum(1 for r in ev_after if r["distinct_id"] == data.K) == 3 * len(ev_rows)
        and len(ed_after) == 0,
    )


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

        # local GDPR CLI sequence (lease owner propagation, round handoff, prepare-step failure check)
        _check_local_gdpr_cli(tmp, check)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{'all ok' if not failures else f'{len(failures)} failed'}")
    return 1 if failures else 0
