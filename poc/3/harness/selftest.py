"""Offline checks of the parts a rehearsal cannot reach (no network).

- the expiration check on a synthetic before/after listing (a real expiry takes a day);
- the post-expiry recheck rule (WARN before expiry PASS, PASS at/after expiry PASS, FAIL on drift);
- the overall verdict codes (PASS_PENDING_FOLLOWUP, G1 gate status, follow-up FAIL -> NO_GO_POC3,
  and the brief's fallback rule);
- earliest schedule calculations (`earliest_followup_a`, `earliest_followup_b`, `status_summary`)
  cross-checked against `gdpr.eligible_through`;
- Follow-up B file-origin provenance classification and synthetic `c_followup_b` evaluation;
- rehearsal vs same-day real run (`profile="scaled"` + `run --early` -> `rehearsal=False`);
- the scenario ground truth (both `T` and Follow-up B user `F`) against the deletion predicate;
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
from unittest.mock import MagicMock, Mock, patch

import pyarrow as pa
import httpx

from harness import checks, data, phases, report, traffic
from harness.env import NAMESPACE, PROJECT, REPO, TABLES, HarnessError, State
from harness.faultproxy import COMMIT_PATH, FaultProxy


def _synthetic_state(tmp: Path, name: str, data_doc: dict[str, Any]) -> State:
    st = State.__new__(State)
    st.instance = "hapsu-p4-selfts"
    st.dir = tmp / name
    st.dir.mkdir(parents=True, exist_ok=True)
    st.path = st.dir / "state.json"
    st.data = data_doc
    return st


def _recheck_case(
    tmp: Path,
    name: str,
    *,
    recheck_hours: float,
    expiry_hours: float | None,
    expiry_still: int = 0,
    target_left: int = 0,
    day_drift: int = 0,
) -> dict[str, Any]:
    commit_dt = datetime(2026, 11, 29, 12, 0, tzinfo=UTC)
    commit_ms = commit_dt.timestamp() * 1000
    recheck_at = commit_dt + timedelta(hours=recheck_hours)
    expire_checks = []
    if expiry_hours is not None:
        exp_at = commit_dt + timedelta(hours=expiry_hours)
        tbl = {"removed_by_jobs": 10, "still_in_r2": expiry_still, "job_orphans": 0}
        expire_checks.append({"at": exp_at.isoformat(), "tables": {"events": tbl, "identity_edges": dict(tbl)}})
    st = _synthetic_state(tmp, name, {
        "instance": "hapsu-p4-selfts",
        "setup_day": "2026-11-29",
        "profile": "scaled",
        "phases": {
            "run": {
                "early": True,
                "tail": {"events": {"commit_ts_ms": commit_ms}},
                "post": {"distinct": {"2026-06-01": {"rows": 100, "distinct_event_ids": 99}}},
            },
            "expire": {"checks": expire_checks},
            "recheck": {"checks": [{"n": 1, "at": recheck_at.isoformat(),
                                    "distinct": {"2026-06-01": {"rows": 100, "distinct_event_ids": 99}}}]},
        },
    })  # fmt: skip
    st.write_result("run-batch-report.json", {"eligible_through_day": "2026-11-26"})
    st.write_result("post-sql.json", {
        "rows_by_day": {"2026-06-01": 100, "2026-11-26": 50},
        "scenario_by_day": {"2026-06-01": {"target": 0}, "2026-11-26": {"target": 0}},
    })
    st.write_result("recheck1-sql.json", {
        "rows_by_day": {"2026-06-01": 100 + day_drift, "2026-11-26": 50},
        "scenario_by_day": {"2026-06-01": {"target": target_left}, "2026-11-26": {"target": 0}},
    })
    return report.c_recheck(report.Ctx(st))


def _followup_b_case(
    tmp: Path,
    name: str,
    *,
    ev_src_key: str,
    ed_src_key: str,
    ev_snap_op: str = "append",
    ev_snap_loader: str | None = None,
    post_f: int = 0,
    carried_t: bool = True,
    post_total_delta: int = 0,
    wf_status: str = "complete",
) -> dict[str, Any]:
    b = "hapsu-p4-selfts"
    d0_s = "2026-11-29"
    st = _synthetic_state(tmp, name, {
        "instance": b,
        "setup_day": d0_s,
        "profile": "scaled",
        "phases": {
            "run": {"early": True},
            "followup_b": {
                "batch": "20261202T010000Z-abcdef",
                "gdpr": {"status": wf_status},
                "post": {"tables": {"events": {"compaction": {"state": "enabled"}},
                                    "identity_edges": {"compaction": {"state": "enabled"}}}},
            },
        },
    })
    pre_f, pre_t = 9, 11
    pre_total = 200
    post_t = 0 if carried_t else pre_t
    expected_total = pre_total - pre_f - (pre_t if carried_t else 0)
    st.write_result("followup-b-gdpr-instance.json", {"status": wf_status})
    st.write_result("followup-b-pre-sql.json", {
        "rows_by_day": {d0_s: pre_total},
        "scenario_by_day": {d0_s: {"followup_target": pre_f, "followup_user_id_null": 6, "target": pre_t,
                                   "other_user_b": 2, "neighbour": 2}},
        "edges": [{"day": d0_s, "from": data.FA, "to": data.F, "type": "identify"}],
    })
    st.write_result("followup-b-post-sql.json", {
        "rows_by_day": {d0_s: expected_total + post_total_delta},
        "scenario_by_day": {d0_s: {"followup_target": post_f, "followup_user_id_null": 0, "target": post_t,
                                   "other_user_b": 2, "neighbour": 2}},
        "edges": [],
    })
    st.write_result("followup-b-batch-state.json", {
        "carried_from": ["20261129T040000Z-111111"] if carried_t else [],
        "units": {
            f"events/{d0_s}": {"sources": [{"path": f"s3://{b}/{ev_src_key}"}]},
            f"identity_edges/{d0_s}": {"sources": [{"path": f"s3://{b}/{ed_src_key}"}]},
        },
    })
    st.write_result("followup-b-pre-events-live.json", {ev_src_key: {"day": d0_s, "records": 200, "bytes": 5000, "snapshot_id": 101}})
    st.write_result("followup-b-pre-identity_edges-live.json", {ed_src_key: {"day": d0_s, "records": 5, "bytes": 1000, "snapshot_id": 201}})
    st.write_result("baseline-events-live.json", {ev_src_key: {"day": d0_s, "records": 200, "bytes": 5000, "snapshot_id": 101}}
                    if ev_snap_op == "append" and ev_snap_loader is None else {})
    st.write_result("baseline-events-snapshots.json", [
        {"id": 101, "operation": ev_snap_op, "job": None, "loader": ev_snap_loader},
    ])
    st.write_result("baseline-identity_edges-snapshots.json", [
        {"id": 201, "operation": "append", "job": None, "loader": None},
    ])
    return report.c_followup_b(report.Ctx(st))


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
        # Exercise the actual TLS handler, not just a report fixture: a real 409/503
        # must reach the client unchanged; only an upstream success becomes 502.
        proxy = FaultProxy(tmp).start()
        proxy.client.close()
        statuses = iter((409, 503, 200))

        def upstream(request):
            status = next(statuses)
            return httpx.Response(status, json={"original": status}, headers={"X-Upstream": str(status)}, request=request)

        proxy.client = httpx.Client(transport=httpx.MockTransport(upstream))
        proxy.mode = "lost"
        try:
            path = f"/{'0' * 32}/test/v1/test/namespaces/hapsu/tables/events"
            with httpx.Client(verify=str(proxy.bundle), trust_env=False) as client:
                for status in (409, 503):
                    response = client.post(proxy.base_uri_for("https://catalog.cloudflarestorage.com") + path,
                                           json={"hapsu.cleanup.gdpr-batch": "batch"})
                    check(f"TLS lost proxy: upstream {status} body/header preserved",
                          response.status_code == status and response.json() == {"original": status}
                          and response.headers["X-Upstream"] == str(status))
                response = client.post(proxy.base_uri_for("https://catalog.cloudflarestorage.com") + path,
                                       json={"hapsu.cleanup.gdpr-batch": "batch"})
                check("TLS lost proxy: only successful commit response is lost", response.status_code == 502
                      and response.json()["error"]["type"] == "ServiceFailure")
            check("TLS lost proxy: original errors and actual loss recorded separately",
                  [x["response_lost"] for x in proxy.intercepted] == [False, False, True]
                  and json.loads(proxy.intercepted[0]["upstream_error"]) == {"original": 409})
        finally:
            proxy.stop()

        for verdict in ("FAIL", "PASS", "WARN"):
            st = _synthetic_state(tmp, f"setup-gate-{verdict}", {
                "instance": "hapsu-p4-selfts", "setup_day": "2026-11-29", "profile": "scaled",
                "phases": {"setup": {"day_s": {}, "tables": {}, "day_s_landed": {}, "inject": {}, "baseline": {}}}})
            live = MagicMock()
            live.stop.return_value = {}
            with patch.object(phases.cloud, "catalog"), patch.object(phases.cloud, "s3_client"), \
                 patch.object(phases, "traffic") as traffic_factory, patch.object(phases, "wait_until", return_value={}), \
                 patch.object(phases, "safe_state"), patch.object(phases.data, "Loader") as loader, \
                 patch.object(report, "c_inject", return_value={"verdict": verdict}), patch.object(report, "build") as build:
                traffic_factory.return_value.start.return_value = live
                try:
                    phases.setup(st, "scaled", "p4")
                    check(f"setup gate {verdict}: load only after pass", verdict in ("PASS", "WARN") and loader.called)
                except HarnessError:
                    check(f"setup gate {verdict}: stops before bulk load and writes report",
                          verdict == "FAIL" and not loader.called and build.called)
        import poc3 as entrypoint

        stopped = _synthetic_state(tmp, "gate-preserve", {"instance": "hapsu-p4-selfts",
            "phases": {"setup": {"injection_gate": {"verdict": "FAIL"}}}})
        with patch.object(entrypoint, "State", return_value=stopped), patch.object(entrypoint, "_fail"), \
             patch.object(entrypoint, "_write_report") as write_report, \
             patch.object(phases, "setup", side_effect=HarnessError("NO_GO_POC3")), patch.object(phases, "teardown") as teardown:
            rc = entrypoint.main(["setup", "--name", "hapsu-p4-selfts"])
            check("setup gate failure preserves instance even without keep-on-failure", rc == 1 and not teardown.called and write_report.called)
        stopped.phase("setup")["injection_gate"] = {"verdict": "PASS"}
        with patch.object(entrypoint, "State", return_value=stopped), patch.object(entrypoint, "_fail"), \
             patch.object(entrypoint, "_write_report"), \
             patch.object(phases, "setup", side_effect=HarnessError("load interrupted")), patch.object(phases, "teardown") as teardown:
            rc = entrypoint.main(["setup", "--name", "hapsu-p4-selfts"])
            check("resumed setup preserves instance after load failure too", rc == 1 and not teardown.called)

        ttl_days = [(date(2026, 11, 29) + timedelta(days=o)).isoformat() for o in data.PROFILES["scaled"].ttl_days]
        for case in ("full", "cron-already-dropped", "one-day-only"):
            pre_days = ttl_days if case != "cron-already-dropped" else ["2025-11-29"]
            dropped_days = ttl_days if case != "one-day-only" else [ttl_days[0]]
            ttl_state = _synthetic_state(tmp, f"ttl-{case}", {"setup_day": "2026-11-29", "profile": "scaled",
                "phases": {"run": {"pre": {"tables": {t: {"days": dict.fromkeys(pre_days, {})} for t in TABLES}},
                                   "post": {"tables": {t: {"days": {}} for t in TABLES}}}}})
            ctx = report.Ctx(ttl_state)
            ctx.ttl_inst = {"status": "complete"}
            ttl_timings = {"load_ms": 400.0, "plan_ms": 5200.0, "commit_ms": 3100.0}
            ttl_step = {"exec_ms": 1000, "report": {"cutoff_day": "2025-11-29", "tables": [
                {"table": f"hapsu.{t}", "status": "dropped", "partitions": [{"day": d} for d in dropped_days],
                 "duration_ms": 8800.0, "timings_ms": ttl_timings, "attempts": 1, "conflicts": 0,
                 "manifests": {"total": 40, "cache_hits": 41, "cache_bytes": 123456}}
                for t in TABLES]}}
            with patch.object(ctx, "ttl_step", return_value=ttl_step):
                ttl_entry = report.c_ttl(ctx)
                check(f"TTL fixture coverage: {case}", ttl_entry["verdict"] == ("PASS" if case == "full" else "FAIL"))
                per_table = ttl_entry["measured"]["per_table"]
                check(f"TTL per-table timings reported: {case}", set(per_table) == {f"hapsu.{t}" for t in TABLES}
                      and all(v["timings_ms"] == ttl_timings and v["manifests"]["cache_hits"] == 41
                              and v["duration_ms"] == 8800.0 for v in per_table.values()))
            if case == "full":
                # A job deployed before the timing fields existed still reports, with None.
                old_step = {"exec_ms": 1000, "report": {"cutoff_day": "2025-11-29", "tables": [
                    {"table": f"hapsu.{t}", "status": "dropped", "partitions": [{"day": d} for d in dropped_days]}
                    for t in TABLES]}}
                with patch.object(ctx, "ttl_step", return_value=old_step):
                    old_entry = report.c_ttl(ctx)
                check("TTL without timing fields keeps its verdict", old_entry["verdict"] == "PASS"
                      and all(v["timings_ms"] is None for v in old_entry["measured"]["per_table"].values()))
                phase_ms = {"data_file_ms": 480000.0, "stage_ms": 900.0, "producer_commit_ms": 30000.0,
                            "transaction_commit_ms": 5800.0}
                ctx.gdpr_steps = [{"name": "rewrite events/2026-01-01", "start_ms": 1_000},
                                  {"name": "commit events", "start_ms": 301_000}]
                ctx.batch_report = {"tables": {"events": {"commit": {
                    "snap_changed": True, "commit_ms": 516749.1, "attempts": 1, "conflicts": [],
                    "head_moved_during_commit": True, "catalog_commit_attempts": 3, "internal_retries": 2,
                    "internal_conflicts": 2, "catalog_commit_ms": [492.6, 470.0, 1961.2], "commit_phase_ms": phase_ms}}}}
                win = report.prepare_window(ctx, "events") or {}
                check("commit phase split and internal retries reported", win.get("commit_phase_ms") == phase_ms
                      and win.get("internal_retries") == 2 and win.get("catalog_commit_ms") == [492.6, 470.0, 1961.2]
                      and win.get("prepare_window_s") == 300.0 and win.get("conflicts") == 0)
                ctx.batch_report = {"tables": {"events": {"commit": {"snap_changed": True, "commit_ms": 1.0}}}}
                check("commit without phase split reports None", (report.prepare_window(ctx, "events") or {}).get("commit_phase_ms", 0) is None)
        missing = _synthetic_state(tmp, "run-missing-ttl", {"instance": "hapsu-p4-selfts",
            "setup_day": "2026-11-29", "profile": "scaled", "workflows": {}, "phases": {
            "run": {"pre": {"tables": {t: {"days": {}} for t in TABLES}}}}})
        for empty_ttl in (False, True):
            if empty_ttl:
                missing.phase("run")["ttl"] = {}
            missing.phase("run")["pre"]["tables"] = {t: {"days": dict.fromkeys(ttl_days, {})} for t in TABLES}
            with patch.object(phases.cloud, "catalog"), patch.object(phases.cloud, "s3_client"), \
                 patch.object(phases.cloud, "layout", return_value={"days": {}}), \
                 patch.object(phases, "traffic"), patch.object(phases, "safe_state"), patch.object(phases.checks, "hapsu") as queue:
                try:
                    phases.run(missing, early=True)
                    check(f"run checks live TTL fixture despite stale pre; empty ttl={empty_ttl}", False)
                except HarnessError:
                    check(f"run checks live TTL fixture despite stale pre; empty ttl={empty_ttl}", not queue.called)
        with patch.object(phases.cloud, "catalog"), patch.object(phases.cloud, "s3_client"), \
             patch.object(phases.cloud, "layout", return_value={"days": dict.fromkeys(ttl_days, {})}), \
             patch.object(phases, "snapshot_all", return_value={"fresh": True}), \
             patch.object(phases, "traffic"), patch.object(phases, "safe_state"), \
             patch.object(phases.checks, "hapsu", side_effect=HarnessError("stop before queue")):
            try:
                phases.run(missing, early=True)
            except HarnessError:
                check("run refreshes stale pre after verified fixture restoration", missing.phase("run")["pre"] == {"fresh": True})

        interrupted = _synthetic_state(tmp, "interrupted-injection", {
            "instance": "hapsu-p4-selfts", "phases": {"setup": {"inject_progress": {
                "rounds": [], "round_in_progress": {"mode": "lost"}}}}})
        with patch.object(phases.data, "inject_rows") as seed:
            try:
                phases.fault_injection(interrupted, None, None)
                check("injection: interrupted round cannot replay a possibly landed commit", False)
            except HarnessError:
                check("injection: interrupted round cannot replay a possibly landed commit", not seed.called)

        evidence: list[dict[str, Any]] = []
        with patch.object(phases.time, "sleep") as sleep, patch.object(phases.time, "monotonic", side_effect=[0, 1, 12]):
            runner = Mock(side_effect=[(0, {"ok": True, "status": "quarantined", "error_code": "commit_unknown"}, 1),
                                       (0, {"ok": True, "status": "aborted", "orphans_removed": {"events": 3}}, 1)])
            rc, result, _ = phases.run_local_abort(runner, "batch", "owner", on_attempt=evidence.append)
            check("abort: quarantine waits for job reconciliation", rc == 0 and result["status"] == "aborted"
                  and result["reconcile_attempts"] == 2 and sleep.call_count == 1 and len(evidence) == 2)
            check("abort: retries only same batch and owner", all(call.args == ("abort", "--batch", "batch")
                  and call.kwargs == {"owner": "owner"} for call in runner.call_args_list))
        with patch.object(phases.time, "sleep") as sleep, patch.object(phases.time, "monotonic", side_effect=[0, 601]):
            runner = Mock(return_value=(0, {"ok": True, "status": "quarantined"}, 1))
            try:
                phases.run_local_abort(runner, "batch", "owner")
                check("abort: timeout keeps quarantine", False)
            except HarnessError as exc:
                check("abort: timeout keeps quarantine", "commit_unknown" in str(exc) and sleep.call_count == 0)
        for rc, result in ((1, {"ok": False, "error_code": "lease_busy"}),
                           (0, {"ok": True, "status": "not_owner"})):
            runner = Mock(return_value=(rc, result, 1))
            try:
                phases.run_local_abort(runner, "batch", "owner")
                check(f"abort: refuses {result}", False)
            except HarnessError:
                check(f"abort: refuses {result}", runner.call_count == 1)

        # A finalized checkpoint resumes verification without re-seeding, re-queuing,
        # re-injecting or calling plan on an already closed batch.
        complete_rounds = [{"mode": mode, "batch": "b1"} for mode in ("reject", "unknown", "lost")]
        progress = {"seeded": {"truth": {"inject_keep": 0}}, "queue": {"exit": 0}, "rounds": complete_rounds,
                    "finish": {"finalize_exit": 0, "finalize_status": "finalized", "batch": "b1"},
                    "proxy_intercepted": [{"mode": "reject", "forwarded": False}]}
        st = _synthetic_state(tmp, "finish-resume", {"instance": "hapsu-p4-selfts", "setup_day": "2026-11-29",
            "phases": {"setup": {"inject_progress": progress}}})
        cat = MagicMock()
        cat.load_table.return_value.scan.return_value.to_arrow.return_value.to_pylist.return_value = []
        proxy = MagicMock()
        proxy.intercepted = []
        with patch.object(phases, "FaultProxy") as make_proxy, patch.object(phases, "job") as job, \
             patch.object(phases, "catalog_uri", return_value="https://catalog.invalid/test"), \
             patch.object(phases.checks, "hapsu") as queue, patch.object(phases.cloud, "table_prefix", return_value="t/"), \
             patch.object(phases.cloud, "referenced_by_any_snapshot", return_value=[]), \
             patch.object(phases.cloud, "list_objects", return_value={}), \
             patch.object(phases.cloud, "compaction", return_value={"state": "enabled"}):
            make_proxy.return_value.start.return_value = proxy
            result = phases.fault_injection(st, cat, MagicMock())
            check("injection: finalized resume only rechecks; no seed, queue, plan or replay",
                  not job.called and not queue.called and not cat.load_table.return_value.append.called
                  and result["proxy_intercepted"] == [{"mode": "reject", "forwarded": False}])
        st = _synthetic_state(tmp, "legacy-seed", {"instance": "hapsu-p4-selfts", "setup_day": "2026-11-29", "phases": {}})
        cat = MagicMock()
        cat.load_table.return_value.scan.return_value.to_arrow.return_value.num_rows = 17
        with patch.object(phases.checks, "hapsu") as queue:
            try:
                phases.fault_injection(st, cat, MagicMock())
                check("injection: legacy seed requires verification before writes", False)
            except HarnessError:
                check("injection: legacy seed requires verification before writes", not queue.called
                      and not cat.load_table.return_value.append.called)
                kwargs = cat.load_table.return_value.scan.call_args.kwargs
                check("injection: seed guard reads only ID column and one matching row",
                      kwargs["selected_fields"] == ("distinct_id",) and kwargs["limit"] == 1)

        zero_files = {"events": 0, "identity_edges": 0}
        rounds = [{"mode": mode, "commit_exit": 1, "commit_landed": mode == "lost",
                   "objects_after_failure": zero_files, "objects_after_abort": zero_files,
                   "referenced_replacements_missing": 0, "referenced_replacements": 3}
                  for mode in ("reject", "unknown", "lost")]
        interceptions = [{"mode": mode, "table": "events", "forwarded": mode == "lost", "upstream_status": 200}
                         for mode in ("reject", "unknown", "lost")]
        inj = {"rounds": rounds, "proxy_intercepted": interceptions, "finish": {"finalize_status": "finalized"},
               "final_orphans": 0, "final_marker_objects": 0, "rows_after": {"inject_target": 0, "inject_keep": 9},
               "seeded": {"truth": {"inject_keep": 9}}, "compaction_final": {"events": "enabled", "identity_edges": "enabled"}}
        ctx = Mock(setup={"inject": inj})
        check("injection verdict: real proxy failures pass", report.c_inject(ctx)["verdict"] == "PASS")
        for mode in ("reject", "unknown", "lost"):
            inj["proxy_intercepted"] = [x for x in interceptions if x["mode"] != mode]
            check(f"injection verdict: absent {mode} interception fails", report.c_inject(ctx)["verdict"] == "FAIL")
        inj["proxy_intercepted"] = interceptions
        rounds[-1]["commit_exit"] = 0
        check("injection verdict: lost noop cannot pass", report.c_inject(ctx)["verdict"] == "FAIL")

        for remote_status in ("running", "waiting", "paused", "queued", "unknown"):
            st = _synthetic_state(tmp, f"backstop-{remote_status}", {
                "instance": "hapsu-p4-selfts", "workflows": {"gdpr": "test-gdpr"},
                "phases": {"run": {"gdpr": {"instance_id": "test-run"}}},
            })
            ph = st.data["phases"]["run"]
            with patch.object(phases.cloud, "get_instance", return_value={"status": remote_status}), \
                 patch.object(phases, "job") as recovery, \
                 patch.object(phases.cloud, "set_compaction_enabled") as unsafe:
                phases.safe_state(st, ph)
                check(f"backstop: {remote_status} workflow keeps compaction untouched",
                      not recovery.called and not unsafe.called and not ph["compaction_backstop_used"])
        for code, result, used in ((0, {"status": "restored"}, True),
                                   (1, {"error_code": "lease_busy"}, False),
                                   (1, {"error_code": "commit_unknown"}, False),
                                   (1, {"error_code": "transient"}, True)):
            st = _synthetic_state(tmp, f"backstop-{result}", {
                "instance": "hapsu-p4-selfts", "workflows": {"gdpr": "test-gdpr"},
                "phases": {"run": {"gdpr": {"instance_id": "test-run"}}},
            })
            ph = st.data["phases"]["run"]
            with patch.object(phases.cloud, "get_instance", return_value={"status": "errored"}), \
                 patch.object(phases.cloud, "compaction", return_value={"state": "disabled"}), \
                 patch.object(phases, "job", return_value=(code, result, 0)) as recovery, \
                 patch.object(phases.cloud, "set_compaction_enabled") as unsafe:
                phases.safe_state(st, ph)
                check(f"backstop: lease-aware recovery {result}", recovery.call_args.args[1] == "restore-compaction"
                      and not unsafe.called and ph["compaction_backstop_used"] == used)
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

        # post-expiry recheck rule (Follow-up A)
        rc_early = _recheck_case(tmp, "rc-early", recheck_hours=0.5, expiry_hours=None)
        check("recheck: before expiry PASS -> WARN", rc_early["verdict"] == "WARN" and rc_early["measured"]["after_expiry_confirmed"] is False)
        rc_after = _recheck_case(tmp, "rc-after", recheck_hours=26.5, expiry_hours=26.5, expiry_still=0)
        check("recheck: at/after expiry PASS (26.5h < 48h) -> PASS",
              rc_after["verdict"] == "PASS" and rc_after["measured"]["after_expiry_confirmed"] is True)
        rc_before_then_exp = _recheck_case(tmp, "rc-before-exp", recheck_hours=20.0, expiry_hours=26.5, expiry_still=0)
        check("recheck: ran before expiry passed -> still WARN",
              rc_before_then_exp["verdict"] == "WARN" and rc_before_then_exp["measured"]["after_expiry_confirmed"] is False)
        rc_drift = _recheck_case(tmp, "rc-drift", recheck_hours=0.5, expiry_hours=None, day_drift=1)
        check("recheck: count drift even before expiry -> FAIL", rc_drift["verdict"] == "FAIL")
        rc_resurrect = _recheck_case(tmp, "rc-resurrect", recheck_hours=27.0, expiry_hours=26.5, target_left=1)
        check("recheck: resurrected target row -> FAIL", rc_resurrect["verdict"] == "FAIL")

        # overall verdict, PASS_PENDING_FOLLOWUP, G1 gate readiness, and the fallback rule
        all_ids = [
            "ttl_under_30s", "concurrent_commit_snap_changed", "gdpr_365_day_user_deleted",
            "shared_device_other_user_intact", "commit_failure_no_orphans", "rewrite_gb_duration_memory",
            "compaction_paused_and_restored", "recheck_no_resurrection", "old_files_gone_after_expiry",
            "workflow_container_exec", "followup_b_pipelines_rewrite",
        ]

        def entries(**v: str) -> list[dict[str, str]]:
            return [{"id": i, "verdict": v.get(i, "PASS")} for i in all_ids]

        def ov(**v: str) -> str:
            return report.overall(entries(**v))[0]

        check("all PASS -> GO", ov() == "GO_LEAN_BASIN_CLEANUP")
        check("WARN still GO", ov(ttl_under_30s="WARN") == "GO_LEAN_BASIN_CLEANUP")
        check("same-day PASS + follow-ups PENDING -> PASS_PENDING_FOLLOWUP",
              ov(recheck_no_resurrection="PENDING", old_files_gone_after_expiry="PENDING",
                 followup_b_pipelines_rewrite="PENDING") == "PASS_PENDING_FOLLOWUP")
        check("same-day PASS + only Follow-up B PENDING -> PASS_PENDING_FOLLOWUP",
              ov(followup_b_pipelines_rewrite="PENDING") == "PASS_PENDING_FOLLOWUP")
        check("same-day PENDING -> PENDING (not PASS_PENDING_FOLLOWUP)",
              ov(ttl_under_30s="PENDING", old_files_gone_after_expiry="PENDING") == "PENDING")
        check("Follow-up A (expire) FAIL -> NO_GO", ov(old_files_gone_after_expiry="FAIL") == "NO_GO_POC3")
        check("Follow-up A (recheck) FAIL -> NO_GO", ov(recheck_no_resurrection="FAIL") == "NO_GO_POC3")
        check("Follow-up B FAIL -> NO_GO", ov(followup_b_pipelines_rewrite="FAIL") == "NO_GO_POC3")
        check("only concurrent FAIL (follow-ups PENDING) -> DECIDE_GDPR_FALLBACK",
              ov(concurrent_commit_snap_changed="FAIL", old_files_gone_after_expiry="PENDING",
                 followup_b_pipelines_rewrite="PENDING") == "DECIDE_GDPR_FALLBACK")
        check("concurrent + Follow-up B FAIL -> NO_GO",
              ov(concurrent_commit_snap_changed="FAIL", followup_b_pipelines_rewrite="FAIL") == "NO_GO_POC3")
        check("other same-day FAIL -> NO_GO", ov(gdpr_365_day_user_deleted="FAIL") == "NO_GO_POC3")
        check("concurrent + other FAIL -> NO_GO",
              ov(concurrent_commit_snap_changed="FAIL", ttl_under_30s="FAIL") == "NO_GO_POC3")
        check("INCONCLUSIVE -> RERUN", ov(concurrent_commit_snap_changed="INCONCLUSIVE") == "RERUN_POC3")

        g1_pend = report.g1_status(entries(old_files_gone_after_expiry="PENDING", followup_b_pipelines_rewrite="PENDING"),
                                   rehearsal=False)
        check("G1 ready on PASS_PENDING_FOLLOWUP (non-rehearsal)", g1_pend[0] == "PASS" and g1_pend[1] is True)
        g1_reh = report.g1_status(entries(old_files_gone_after_expiry="PENDING"), rehearsal=True)
        check("G1 not ready on rehearsal", g1_reh[0] == "REHEARSAL" and g1_reh[1] is False)
        g1_fb_fail = report.g1_status(entries(followup_b_pipelines_rewrite="FAIL"), rehearsal=False)
        check("G1 flips to FAIL when Follow-up B fails", g1_fb_fail[0] == "FAIL" and g1_fb_fail[1] is False)

        # schedule calculations cross-checked against gdpr.eligible_through
        from hapsu_cleanup.gdpr import eligible_through

        d0_sched = date(2026, 11, 29)
        fb_earliest = report.earliest_followup_b(d0_sched)
        check("earliest_followup_b is S+3 00:15 UTC", fb_earliest == datetime(2026, 12, 2, 0, 15, tzinfo=UTC))
        check("gdpr.eligible_through(earliest_followup_b) == S", eligible_through(fb_earliest) == d0_sched)
        check("gdpr.eligible_through(S+2 23:59:59 UTC) < S",
              eligible_through(datetime(2026, 12, 1, 23, 59, 59, tzinfo=UTC)) < d0_sched)

        ev_ts = datetime(2026, 11, 29, 10, 0, tzinfo=UTC).timestamp() * 1000
        ed_ts = datetime(2026, 11, 29, 10, 5, tzinfo=UTC).timestamp() * 1000
        latest_ms = report.latest_commit_ts_ms({"tail": {"events": {"commit_ts_ms": ev_ts}, "identity_edges": {"commit_ts_ms": ed_ts}}})
        check("latest_commit_ts_ms picks later of events and identity_edges", latest_ms == ed_ts)
        fa_earliest = report.earliest_followup_a(latest_ms)
        check("earliest_followup_a is latest commit + 26 h", fa_earliest == datetime(2026, 11, 30, 12, 5, tzinfo=UTC))

        st_sched = _synthetic_state(tmp, "sched", {
            "instance": "hapsu-p4-sched",
            "profile": "scaled",
            "setup_day": "2026-11-29",
            "phases": {
                "setup": {"done_at": "2026-11-29T08:00:00+00:00"},
                "run": {"early": True, "done_at": "2026-11-29T10:30:00+00:00",
                        "tail": {"events": {"commit_ts_ms": ev_ts}, "identity_edges": {"commit_ts_ms": ed_ts}}},
            },
        })
        s_wait = report.status_summary(st_sched, now=datetime(2026, 11, 30, 12, 0, tzinfo=UTC))
        check("status: before commit+26h -> followup_a not ready", s_wait["next"]["followup_a_ready"] is False)
        check("status: before S+3 00:15 -> followup_b not ready", s_wait["next"]["followup_b_ready"] is False)
        s_fa = report.status_summary(st_sched, now=datetime(2026, 11, 30, 12, 5, tzinfo=UTC))
        check("status: at commit+26h -> followup_a ready, followup_b not ready",
              s_fa["next"]["followup_a_ready"] is True and s_fa["next"]["followup_b_ready"] is False)
        s_fb = report.status_summary(st_sched, now=datetime(2026, 12, 2, 0, 15, tzinfo=UTC))
        check("status: at S+3 00:15 -> followup_b ready", s_fb["next"]["followup_b_ready"] is True)

        # same-day `run --early` on scaled is NOT a rehearsal
        out_real = tmp / "report-real"
        doc_real = report.build(st_sched, out_real)
        check("scaled + run --early is NOT rehearsal", doc_real["rehearsal"] is False and doc_real["same_day_early"] is True)
        st_reh = _synthetic_state(tmp, "reh-flag", {
            "instance": "hapsu-p4-reh", "profile": "rehearsal", "setup_day": "2026-11-29",
            "phases": {"run": {"early": True}},
        })
        doc_reh = report.build(st_reh, tmp / "report-reh")
        check("profile=rehearsal IS rehearsal", doc_reh["rehearsal"] is True)

        # Follow-up B file-origin provenance and criterion checks
        b_name = "hapsu-p4-selfts"
        pipe_key = "tbl/data/c0c1e45c-d87f-4928-8658-85b5b068c44b.parquet"
        comp_key = "tbl/data/compacted-1234.parquet"
        load_key = "tbl/data/poc3-load-2026-11-28-0-abcd1234.parquet"
        gdpr_key = "tbl/data/hapsu-gdpr-20261129T010000Z-abcdef/2026-11-29/g1-00000.parquet"
        check("origin: Pipelines append snapshot -> pipelines_direct",
              checks.classify_data_file_origin(pipe_key, snapshot={"operation": "append", "job": None, "loader": None}) == "pipelines_direct")
        check("origin: day-S baseline key (snapshot expired) -> pipelines_direct",
              checks.classify_data_file_origin(pipe_key, baseline_day_keys={pipe_key}) == "pipelines_direct")
        check("origin: replace snapshot -> pipelines_compacted",
              checks.classify_data_file_origin(pipe_key, snapshot={"operation": "replace", "job": None, "loader": None}) == "pipelines_compacted")
        check("origin: compacted- prefix -> pipelines_compacted",
              checks.classify_data_file_origin(comp_key) == "pipelines_compacted")
        check("origin: poc3-load- prefix -> poc3_loader",
              checks.classify_data_file_origin(load_key) == "poc3_loader")
        check("origin: hapsu-gdpr- prefix -> gdpr_job",
              checks.classify_data_file_origin(gdpr_key) == "gdpr_job")

        fb_ok = _followup_b_case(tmp, "fb-ok", ev_src_key=pipe_key, ed_src_key=pipe_key, carried_t=True)
        check("followup_b: Pipelines direct files + carry-over T + exact counts -> PASS",
              fb_ok["verdict"] == "PASS" and fb_ok["measured"]["source_file_origins"]["events"]["direct_pipelines_confirmed"] == 1)
        fb_comp = _followup_b_case(tmp, "fb-comp", ev_src_key=comp_key, ed_src_key=pipe_key, ev_snap_op="replace", carried_t=False)
        check("followup_b: compacted Pipelines files (without T carry-over) -> PASS",
              fb_comp["verdict"] == "PASS" and fb_comp["measured"]["source_file_origins"]["events"]["compacted_pipelines"] == 1)
        fb_loader = _followup_b_case(tmp, "fb-loader", ev_src_key=load_key, ed_src_key=pipe_key)
        check("followup_b: loader file in sources -> FAIL", fb_loader["verdict"] == "FAIL")
        fb_left = _followup_b_case(tmp, "fb-left", ev_src_key=pipe_key, ed_src_key=pipe_key, post_f=1)
        check("followup_b: target row left -> FAIL", fb_left["verdict"] == "FAIL")
        fb_drift = _followup_b_case(tmp, "fb-drift", ev_src_key=pipe_key, ed_src_key=pipe_key, post_total_delta=-1)
        check("followup_b: other row lost -> FAIL", fb_drift["verdict"] == "FAIL")
        fb_err = _followup_b_case(tmp, "fb-err", ev_src_key=pipe_key, ed_src_key=pipe_key, wf_status="errored")
        check("followup_b: workflow errored -> FAIL", fb_err["verdict"] == "FAIL")
        fb_pend = report.c_followup_b(report.Ctx(st_sched))
        check("followup_b: before running on --early -> PENDING", fb_pend["verdict"] == "PENDING")

        # ground truth vs the job's own predicate (both T and Follow-up B user F)
        from hapsu_cleanup.gdpr_predicate import (
            Edge,
            events_match,
            project_sets,
            resolve_targets,
        )
        ev, ed = data.inject_rows(date(2026, 11, 29), user="poc3-inject-r2", anonymous="poc3-anon-r2", keep="poc3-keep-r2")
        ev_rows = [r for rows in ev.values() for r in rows]
        ed_rows = [r for rows in ed.values() for r in rows]
        fresh_targets = resolve_targets([("ri2", data.PROJECT, "poc3-inject-r2")],
            [Edge(data.PROJECT, e["from_id"], e["to_id"], "identify") for e in ed_rows])
        fresh_mask = events_match(pa.Table.from_pylist(ev_rows), project_sets(fresh_targets)).to_pylist()
        check("fresh injection cohort: 8 targets deleted and 9 keep rows protected", sum(fresh_mask) == 8
              and all(hit == (row["distinct_id"] != "poc3-keep-r2") for hit, row in zip(fresh_mask, ev_rows)))

        d0 = date(2026, 11, 29)
        rows, edges = [], []
        for o in data.PROFILES["rehearsal"].history_days:
            base = datetime.combine(d0 + timedelta(days=o), datetime.min.time(), UTC)
            for i in range(4):
                ev, ed = data.scenario_slice(o, i, [base + timedelta(hours=6 * i, minutes=k) for k in range(11)])
                rows += ev
                edges += ed
        targets = resolve_targets([("r1", data.PROJECT, data.T)],
                                  [Edge(e["project_id"], e["from_id"], e["to_id"], e["edge_type"], e["received_at"]) for e in edges])  # fmt: skip
        arrow = pa.Table.from_pylist([{k: r[k] for k in ("project_id", "distinct_id", "user_id")} for r in rows])
        mask = events_match(arrow, project_sets(targets)).to_pylist()
        truth = [data.classify(r) == "target" for r in rows]
        check("scenario 'target' == job predicate on every row", mask == truth)
        check("scenario has PostHog user_id NULL target rows", data.tally(rows).get("target_user_id_null", 0) > 0)
        check("shared device is a conflict for the job", any(t.conflicts for t in targets))

        # day-S scenario batches include dedicated Follow-up B cohort F/FA
        day_s_batches = traffic.scenario_day_batches(datetime(2026, 11, 29, 12, 0, tzinfo=UTC))
        day_s_events = [item for _p, body in day_s_batches for item in body["batch"]]
        f_events = [e for e in day_s_events if e["distinct_id"] in (data.F, data.FA)]
        check("day-S batches include 9 Follow-up B events (F + FA)", len(f_events) == 9)
        check("day-S batches include $identify FA -> F",
              any(e["event"] == "$identify" and e["distinct_id"] == data.F
                  and e["properties"].get("$anon_distinct_id") == data.FA for e in f_events))
        # simulate PostHog normalization of day-S events for predicate check on F
        sim_rows = []
        sim_edges = []
        for e in day_s_events:
            props = e["properties"]
            is_id = bool(props.get("$is_identified")) or e["event"] == "$identify"
            uid = e["distinct_id"] if is_id else None
            sim_rows.append({"project_id": data.PROJECT, "distinct_id": e["distinct_id"], "user_id": uid})
            if e["event"] == "$identify" and props.get("$anon_distinct_id"):
                sim_edges.append(Edge(data.PROJECT, props["$anon_distinct_id"], e["distinct_id"], "identify"))
        f_targets = resolve_targets([("rf", data.PROJECT, data.F)], sim_edges)
        f_mask = events_match(pa.Table.from_pylist(sim_rows), project_sets(f_targets)).to_pylist()
        f_truth = [data.classify(r) == "followup_target" for r in sim_rows]
        check("day-S 'followup_target' == job predicate for F (untouches T/B/N)", f_mask == f_truth and sum(f_mask) == 9)
        check("day-S Follow-up B cohort has user_id NULL rows", data.tally(sim_rows).get("followup_user_id_null", 0) == 6)

        # profiles and proxy
        for name, p in data.PROFILES.items():
            days = [d for c in data.chunks(p) for d in c.days]
            check(f"profile {name}: chunks cover each day once", sorted(days) == p.all_days())
        acct = "0" * 32
        check("proxy matches a table commit", bool(COMMIT_PATH.match(f"/{acct}/bkt/v1/{acct}_bkt/namespaces/hapsu/tables/events")))
        check("proxy ignores credentials", not COMMIT_PATH.match(f"/{acct}/bkt/v1/p/namespaces/hapsu/tables/events/credentials"))

        # run_sql retry + window bisection on timeout
        attempts = {"n": 0}

        def fake_hapsu_retry(_args, **_kwargs):
            attempts["n"] += 1
            if attempts["n"] == 1:
                return 0, json.dumps({"ok": False, "error": {"code": "timeout", "retryable": True}}), ""
            return 0, json.dumps({"ok": True, "columns": ["n"], "rows": [[42]], "query": {"bytes_scanned": 100}}), ""

        sleeps: list[float] = []
        with patch.object(checks, "hapsu", side_effect=fake_hapsu_retry):
            res = checks.run_sql("bkt", "SELECT 42 AS n", retries=2, sleep=sleeps.append)
            check("run_sql retries retryable timeout and succeeds", res["rows"] == [{"n": 42}] and attempts["n"] == 2 and len(sleeps) == 1)

        with patch.object(checks, "hapsu", return_value=(0, json.dumps({"ok": False, "error": {"code": "invalid_sql", "retryable": False}}), "")) as m_nonret:
            try:
                checks.run_sql("bkt", "BAD SQL", retries=3, sleep=lambda _s: None)
                check("run_sql does not retry non-retryable error", False)
            except HarnessError as exc:
                check("run_sql does not retry non-retryable error", m_nonret.call_count == 1 and not isinstance(exc, checks.SqlTimeoutError))

        with patch.object(checks, "hapsu", return_value=(0, json.dumps({"ok": False, "error": {"code": "timeout", "retryable": True}}), "")) as m_to:
            try:
                checks.run_sql("bkt", "SLOW SQL", retries=1, sleep=lambda _s: None)
                check("run_sql raises SqlTimeoutError after exhausting retries", False)
            except checks.SqlTimeoutError:
                check("run_sql raises SqlTimeoutError after exhausting retries", m_to.call_count == 2)

        seen_windows: list[tuple[str, str]] = []
        retries_by_span: dict[int, int] = {}

        def fake_run_sql(_bucket, sql, **kwargs):
            if "hapsu.identity_edges" in sql:
                return {"rows": [], "bytes_scanned": 10, "estimated_bytes": 10, "elapsed_ms": 5, "warnings": []}
            import re

            m = re.search(r"TIMESTAMP '(\d{4}-\d{2}-\d{2})T00:00:00'.*TIMESTAMP '(\d{4}-\d{2}-\d{2})T00:00:00'", sql)
            assert m is not None
            a_s, b_s = m.group(1), m.group(2)
            a_d, b_d = date.fromisoformat(a_s), date.fromisoformat(b_s)
            span = (b_d - a_d).days
            retries_by_span[span] = kwargs.get("retries", checks.SQL_RETRIES)
            # Simulate 1st query (COUNT) succeeding on 5-day window and 2nd query (CASE) timing out,
            # verifying both bisection and per-query bytes_scanned/queries accounting.
            if span > 2:
                if "COUNT(*) AS n" in sql:
                    return {"rows": [], "bytes_scanned": 70, "estimated_bytes": 70, "elapsed_ms": 10, "warnings": []}
                raise checks.SqlTimeoutError("simulated window timeout on cats")
            if "COUNT(*) AS n" in sql:
                seen_windows.append((a_s, b_s))
                rows_out = [{"d": (a_d + timedelta(days=i)).isoformat(), "n": 10} for i in range(span)]
                return {"rows": rows_out, "bytes_scanned": 50, "estimated_bytes": 50, "elapsed_ms": 10, "warnings": []}
            return {"rows": [], "bytes_scanned": 50, "estimated_bytes": 50, "elapsed_ms": 10, "warnings": []}

        with patch.object(checks, "run_sql", side_effect=fake_run_sql):
            rc_split = checks.row_checks("bkt", date(2026, 11, 29), date(2026, 11, 1), date(2026, 11, 6))
            # Splits: [1,6) -> [1,3) (ok) + [3,6) -> [3,4) (ok) + [4,6) (ok).
            # Successful calls: 2 partial COUNTs (70 each) + 3*2 leaf queries (50 each) + 1 edges (10) = 9 queries, 450 bytes.
            check("row_checks bisects timed-out multi-day windows, uses 1 retry on multi-day and 3 on 1-day, and counts all billed queries",
                  len(rc_split["rows_by_day"]) == 5
                  and sum(rc_split["rows_by_day"].values()) == 50
                  and len(seen_windows) == 3
                  and retries_by_span.get(5) == checks.MULTI_DAY_SQL_RETRIES
                  and retries_by_span.get(1) == checks.SQL_RETRIES
                  and rc_split["queries"] == 9
                  and rc_split["bytes_scanned"] == 450)

        with patch.object(checks, "run_sql", side_effect=checks.SqlTimeoutError("1-day timeout")):
            try:
                checks.row_checks("bkt", date(2026, 11, 29), date(2026, 11, 1), date(2026, 11, 2))
                check("row_checks re-raises SqlTimeoutError on 1-day window", False)
            except checks.SqlTimeoutError:
                check("row_checks re-raises SqlTimeoutError on 1-day window", True)

        # c_workflow includes truncated commit step (exec_ms=None) as longest_step with fallback job_s
        st_wf = _synthetic_state(tmp, "wf-truncated-commit", {
            "instance": "hapsu-p4-selfts",
            "setup_day": "2026-11-29",
            "profile": "scaled",
            "phases": {"run": {"early": True}},
        })
        st_wf.write_result("run-gdpr-instance.json", {
            "status": "complete",
            "steps": [
                {"type": "step", "name": "plan-1", "success": True, "start": "2026-11-30T10:00:00Z", "end": "2026-11-30T10:00:10Z",
                 "output": '{"job":"gdpr","report":{"ok":true}...[truncated output]', "attempts": [{}]},
                {"type": "step", "name": "rewrite events/2026-09-25-1", "success": True, "start": "2026-11-30T10:00:11Z", "end": "2026-11-30T10:01:15Z",
                 "output": json.dumps({"durationMs": 62900, "reusedContainer": True, "report": {"ok": True}}), "attempts": [{}]},
                {"type": "step", "name": "commit events-1", "success": True, "start": "2026-11-30T10:02:00Z", "end": "2026-11-30T10:10:40Z",
                 "output": '{"job":"gdpr","args":["commit"],"report":{"summary":{"huge":"..."}...[truncated output]', "attempts": [{}]},
                {"type": "step", "name": "commit events (stale 1)-1", "success": True, "start": "2026-11-30T10:11:00Z", "end": "2026-11-30T10:12:00Z",
                 "output": '{"job":"gdpr","args":["commit"],"report":{"summary":{"huge":"..."}...[truncated output]', "attempts": [{}]},
                {"type": "step", "name": "stop container-1", "success": True, "start": "2026-11-30T10:12:01Z", "end": "2026-11-30T10:12:02Z",
                 "output": json.dumps({"wasRunning": True}), "attempts": [{}]},
            ],
        })
        st_wf.write_result("run-batch-state.json", {
            "history": [
                {"action": "plan", "duration_ms": 4900},
                {"action": "commit", "table": "events", "duration_ms": 516749.1},
                {"action": "commit", "table": "events", "duration_ms": 42100.0},
            ],
        })
        st_wf.write_result("run-batch-report.json", {"peak_memory_mb": 420.5})
        wf_ctx = report.Ctx(st_wf)
        wf_entry = report.c_workflow(wf_ctx)
        wf_m = wf_entry["measured"]
        check("c_workflow includes truncated commit step as longest_step, resolves round-0 vs stale-1 job_s, and excludes stop container",
              wf_entry["verdict"] == "PASS"
              and wf_m["job_steps"] == 4
              and wf_m["longest_step"] == {"name": "commit events", "wall_s": 520.0, "exec_s": None, "job_s": 516.7}
              and report._step_job_s(wf_ctx, {"name": "commit events (stale 1)"}) == 42.1
              and wf_m["steps_reusing_container"] == "1/1"
              and wf_m["steps_reuse_unobserved"] == 2)

        # local GDPR CLI sequence (lease owner propagation, round handoff, prepare-step failure check)
        _check_local_gdpr_cli(tmp, check)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{'all ok' if not failures else f'{len(failures)} failed'}")
    return 1 if failures else 0
