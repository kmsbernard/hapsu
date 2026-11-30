"""The PoC 3 phases. Each is one command, resumable from the state file, and leaves the
account in a safe state when it stops (traffic stopped, compaction on, proxy down).

  setup       S              hapsu cf init, day-S cohort (T + Follow-up B user F) through
                             ingest, fault injection on the real service, bulk history load,
                             baseline
  run         S (--early)    TTL Workflow, then GDPR Workflow for T, with live traffic;
              or >= S+3      measurements. Same-day `--early` is a real run for G1 (S, S-1,
                             S-2 deferred to Follow-up B)
  expire      >= commit+26h  Follow-up A: old files gone from R2? Re-run until PASS; once
                             PASS, immediately runs post-expiry recheck (unless --no-recheck)
  recheck     after expire   standalone SQL recheck (no resurrection / no duplicates)
  followup-b  >= S+3 00:15   Follow-up B: queue F, run GDPR Workflow to rewrite Pipelines-
                             written day-S files, verify origin, target 0, other rows intact
  teardown                   hapsu cf teardown, then list what is left
"""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import sys
import time
from collections.abc import Callable, Sequence
from datetime import UTC, date, datetime, timedelta
from typing import Any

from hapsu_cleanup.gdpr_lease import validate_owner
from pyiceberg.expressions import In

from harness import checks, cloud, data
from harness.env import (
    CURRENT,
    NAMESPACE,
    POC_DIR,
    PROJECT,
    REPO,
    TABLES,
    HarnessError,
    State,
    catalog_uri,
    iso,
    log,
    now_utc,
    redactor,
    token,
    wait_until,
    warehouse,
)
from harness.faultproxy import FaultProxy
from harness.traffic import LiveTraffic, send_scenario_day

GDPR_PREFIX = "hapsu-cleanup/gdpr/"


def day0(st: State) -> date:
    return date.fromisoformat(st.data["setup_day"])


def earliest_followup_b(d0: date) -> datetime:
    """Earliest UTC timestamp when day S is closed for GDPR (S+3 00:00 + 15 min buffer)."""
    return datetime.combine(d0 + timedelta(days=3), datetime.min.time(), UTC) + timedelta(minutes=15)


def profile(st: State) -> data.Profile:
    return data.PROFILES[st.data["profile"]]


def bucket(st: State) -> str:
    return st.data["instance"]


def traffic(st: State) -> LiveTraffic:
    s = st.load_secrets()
    return LiveTraffic(st.data["urls"]["ingest"], s["write_key"], interval=float(st.data.get("traffic_interval", 10)))


def safe_state(st: State, phase: dict[str, Any] | None = None) -> None:
    """Lease-aware recovery only: never toggle compaction under a remote run.

    Even a terminal instance can have a commit in flight. The job's recovery checks
    both the lease and commit quarantine; a direct maintenance API write cannot.
    """
    record = phase if phase is not None else st.data
    record.setdefault("compaction_backstop_used", False)
    if not st.data.get("instance"):
        return
    try:
        for ph in st.data.get("phases", {}).values():
            for kind in ("ttl", "gdpr"):
                iid = (ph.get(kind) or {}).get("instance_id")
                if iid:
                    remote = cloud.get_instance(st.data["workflows"][kind], iid)
                    if remote.get("status") not in cloud.TERMINAL:
                        record["compaction_backstop_status"] = "remote_active"
                        return
        if all(cloud.compaction(bucket(st), t)["state"] == "enabled" for t in TABLES):
            record["compaction_backstop_status"] = "not_needed"
            return
        previously_used = record["compaction_backstop_used"]
        record["compaction_backstop_used"] = True  # a failed recovery may already have restored one table
        st.save()
        code, out, _ = job(st, "restore-compaction", owner=f"poc3-backstop-{secrets.token_hex(4)}")
        record["compaction_backstop_status"] = out.get("error_code") or out.get("status") or "failed"
        if out.get("error_code") in ("lease_busy", "lease_lost", "commit_unknown") or out.get("status") == "noop":
            record["compaction_backstop_used"] = previously_used
        if code == 0 and out.get("status") == "restored":
            log("backstop: restored compaction through the GDPR lease")
    except Exception as exc:
        record["compaction_backstop_status"] = "unknown"
        log(f"backstop: recovery deferred: {type(exc).__name__}")
    finally:
        st.save()


# ---------------------------------------------------------------- local job runner

# GDPR CLI actions that never take a lease and reject --owner (cli.py READ_ONLY_ACTIONS).
_GDPR_READ_ONLY_ACTIONS = frozenset({"status"})

GdprStepRunner = Callable[..., tuple[int, dict[str, Any], float]]


def inject_owner(run_id: str, stage: str) -> str:
    """Valid lease owner (gdpr_lease.OWNER_PATTERN) for one local fault-injection run."""
    return validate_owner(f"poc3-inject-{run_id}-{stage}")


def run_gdpr_cli(
    *args: str,
    env: dict[str, str],
    owner: str | None = None,
    check: bool = False,
    secret_to_check: str | None = None,
) -> tuple[int, dict[str, Any], float]:
    """Run `python -m hapsu_cleanup gdpr <args>` as a local process."""
    cmd_args = list(args)
    action = cmd_args[0] if cmd_args else ""
    if action in _GDPR_READ_ONLY_ACTIONS:
        if owner is not None:
            raise ValueError(f"gdpr {action} is read-only and does not take --owner")
    elif "--owner" not in cmd_args:
        if not owner:
            raise ValueError(f"gdpr {action} requires an explicit --owner")
        cmd_args.extend(["--owner", validate_owner(owner)])
    t0 = time.monotonic()
    proc = subprocess.run([sys.executable, "-m", "hapsu_cleanup", "gdpr", *cmd_args], env=env, capture_output=True,
                          text=True, check=False, cwd=REPO)  # fmt: skip
    secs = round(time.monotonic() - t0, 2)
    if secret_to_check and (secret_to_check in proc.stdout or secret_to_check in proc.stderr):
        raise HarnessError("the job printed the token")
    try:
        out = json.loads(proc.stdout)
    except ValueError:
        out = {"stdout": redactor.text(proc.stdout[-400:]), "stderr": redactor.text(proc.stderr[-1200:])}
    tag = f" [{owner}]" if owner else ""
    log(f"  gdpr {action}{tag}: exit {proc.returncode} in {secs}s {out.get('status', '')} {str(out.get('error', ''))[:160]}")
    if check and proc.returncode != 0:
        raise HarnessError(f"gdpr {action} failed (exit {proc.returncode}): {out}")
    return proc.returncode, out, secs


def job(
    st: State,
    *args: str,
    owner: str,
    extra_env: dict[str, str] | None = None,
    check: bool = False,
) -> tuple[int, dict[str, Any], float]:
    """`hapsu-cleanup gdpr <args>` as a local process (same code as the container image)."""
    tok = token()
    env = {**os.environ, "HAPSU_CATALOG_URI": catalog_uri(bucket(st)), "HAPSU_CATALOG_WAREHOUSE": warehouse(bucket(st)),
           "HAPSU_CATALOG_TOKEN": tok, "HAPSU_NAMESPACE": NAMESPACE, "HAPSU_COMPACTION_POLL_SECONDS": "5",
           "HAPSU_COMMIT_MAX_ATTEMPTS": "2", "HAPSU_COMMIT_RETRY_BACKOFF_SECONDS": "1", **(extra_env or {})}  # fmt: skip
    return run_gdpr_cli(*args, env=env, owner=owner, check=check, secret_to_check=tok)


def run_local_plan(runner: GdprStepRunner, owner: str) -> tuple[str, list[str], dict[str, Any]]:
    """Run `gdpr plan` for one local run and require an open batch ID."""
    rc, plan, _ = runner("plan", owner=owner)
    batch = plan.get("batch_id")
    if rc != 0 or not batch:
        raise HarnessError(f"plan failed: {plan}")
    return batch, list(plan.get("units", [])), plan


def run_local_prepare(runner: GdprStepRunner, batch: str, units: Sequence[str], owner: str) -> None:
    """Run phase-1 preparation (`pause` and every `rewrite`) under `owner`; stop on any failure."""
    runner("pause", "--batch", batch, owner=owner, check=True)
    for u in units:
        runner("rewrite", "--batch", batch, "--unit", u, owner=owner, check=True)


def run_local_finish(runner: GdprStepRunner, batch: str, owner: str) -> dict[str, Any]:
    """Commit every table and finalize the batch under `owner`, recording each exit/status."""
    commits = {}
    for t in TABLES:
        rc, c, _ = runner("commit", "--batch", batch, "--table", t, owner=owner)
        commits[t] = {"exit": rc, "status": c.get("status")}
    rc, fin, _ = runner("finalize", "--batch", batch, owner=owner)
    return {"commits": commits, "finalize_exit": rc, "finalize_status": fin.get("status")}


def run_local_abort(runner: GdprStepRunner, batch: str, owner: str, *, timeout_s: float = 600,
                    poll_s: float = 10, on_attempt: Callable[[dict[str, Any]], None] | None = None) -> tuple[int, dict[str, Any], float]:
    """Wait for the job to reconcile an unknown commit; never bypass its quarantine.

    Live Pipelines traffic advances the head. Only the job can prove that an unknown
    commit landed or was rejected. Exit 0 + quarantined is not completed cleanup.
    """
    start = time.monotonic()
    attempts = 0
    while True:
        rc, result, secs = runner("abort", "--batch", batch, owner=owner)
        attempts += 1
        if on_attempt is not None:
            on_attempt({"at": iso(), "exit": rc, "seconds": secs, "result": result})
        if rc != 0 or not result.get("ok"):
            raise HarnessError(f"abort failed; preserving batch {batch}: {result}")
        elapsed = time.monotonic() - start
        if result.get("status") in ("aborted", "finalized", "noop"):
            return rc, {**result, "reconcile_attempts": attempts, "reconcile_seconds": round(elapsed, 2)}, secs
        if result.get("status") != "quarantined":
            raise HarnessError(f"unexpected abort status; preserving batch {batch}: {result}")
        if elapsed >= timeout_s:
            raise HarnessError(f"commit_unknown: abort still quarantined after {elapsed:.1f}s; preserving batch {batch}")
        log(f"abort quarantined: waiting for a Pipelines descendant snapshot ({elapsed:.1f}s/{timeout_s}s)")
        time.sleep(min(poll_s, timeout_s - elapsed))


def _release_best_effort(st: State, owner: str) -> None:
    """Release an active local run's lease on unexpected exit so re-runs are not blocked."""
    try:
        job(st, "release", owner=owner)
    except Exception as exc:
        log(f"backstop: gdpr release ({owner}) failed: {exc}")


# ---------------------------------------------------------------- setup


def setup(st: State, profile_name: str, label: str) -> None:
    ph = st.phase("setup")
    if not st.data.get("instance"):
        st.data.update(profile=profile_name, setup_day=now_utc().date().isoformat())
        log(f"hapsu cf init --label {label} --single-token --project {PROJECT} (deploys three Workers; ~5-10 min)")
        t0 = time.monotonic()
        code, out, err = checks.hapsu(["cf", "init", "--label", label, "--single-token", "--project", PROJECT,
                                       "--json", "--teardown-on-failure", "--verify-timeout", "300"],
                                      timeout=3600, stream_stderr=True)  # fmt: skip
        try:
            res = json.loads(out)
        except ValueError:
            raise HarnessError(f"cf init printed no JSON (exit {code}): {redactor.text(err[-1500:])}") from None
        if not res.get("ok"):
            raise HarnessError(f"cf init failed at {res.get('failed_step')} (torn down: {res.get('torn_down')})")
        inst = res["instance"]
        setup_day = st.data["setup_day"]
        st.__init__(inst)  # re-home the state under the instance directory
        st.data.update(profile=profile_name, setup_day=setup_day, instance=inst,
                       urls=res["urls"], project=res["project"],
                       workflows={"ttl": f"{inst}-cleanup-ttl", "gdpr": f"{inst}-cleanup-gdpr"})  # fmt: skip
        st.save_secrets({"write_key": res["credentials"]["write_key"], "mcp_token": res["credentials"]["mcp_token"]})
        ph = st.phase("setup")
        ph["cf_init"] = {"seconds": round(time.monotonic() - t0, 1), "cli_total_seconds": res.get("total_seconds"),
                         "steps": [{k: s.get(k) for k in ("id", "status", "seconds")} for s in res.get("steps", [])]}  # fmt: skip
        st.save()
        CURRENT.parent.mkdir(parents=True, exist_ok=True)
        CURRENT.write_text(inst + "\n")
        log(f"instance {inst} is up")
    b = bucket(st)
    cat = cloud.catalog(b)
    s3 = cloud.s3_client()
    live = traffic(st).start()
    try:
        if "day_s" not in ph:
            ph["day_s"] = {"sent": send_scenario_day(st.data["urls"]["ingest"], st.load_secrets()["write_key"]),
                           "sent_at": iso()}  # fmt: skip
            st.save()
        tbls = wait_until(lambda: _both_tables(cat), 900, 15, "Pipelines to create both tables")
        if "tables" not in ph:
            ph["tables"] = {t: {"format_version": tbl.metadata.format_version, "spec": str(tbl.spec()),
                                "ingest_ts_type": str(tbl.schema().find_field("__ingest_ts").field_type)}
                            for t, tbl in tbls.items()}  # fmt: skip
            st.save()
        if "day_s_landed" not in ph:
            ph["day_s_landed"] = wait_until(lambda: _day_s_rows(cat, day0(st)), 900, 20, "day-S cohort rows in events")
            st.save()
        if "inject" not in ph:
            ph["inject"] = fault_injection(st, cat, s3)
            st.save()
        require_injection_pass(st)
        if not ph.get("load_done"):
            loader = data.Loader(cat, s3, b, day0(st), st.dir / "work", ph.setdefault("load", {}))
            (st.dir / "work").mkdir(parents=True, exist_ok=True)
            t0 = time.monotonic()
            loader.load(profile(st), workers=4, on_progress=st.save)
            ph["load"]["seconds"] = round(ph["load"].get("seconds", 0) + time.monotonic() - t0, 1)
            ph["load_done"] = True
            st.save()
        if "baseline" not in ph:
            ph["baseline"] = snapshot_all(st, cat, s3, "baseline")
            st.save()
        ph["traffic"] = live.stop()
        ph["done_at"] = iso()
        ph.pop("error", None)
        st.save()
        nxt = earliest_followup_b(day0(st))
        log(f"setup complete. Next (same-day main run): `poc3 run --early` now "
            f"(Follow-up B / closed day S available from {nxt.isoformat()})")  # fmt: skip
    finally:
        live.stop()
        safe_state(st, ph)


def _both_tables(cat) -> dict[str, Any] | None:
    out = {}
    for t in TABLES:
        tbl = cloud.load(cat, t)
        if tbl is None or tbl.current_snapshot() is None:
            return None
        out[t] = tbl
    return out


def distinct_days(st: State) -> list[date]:
    """Up to three full-density days still inside the retention window, for duplicate checks."""
    dense = sorted(day0(st) + timedelta(days=o) for o in profile(st).dense_days)
    keep_from = now_utc().date() - timedelta(days=360)
    return [d for d in dense if d >= keep_from][:3]


def _day_s_rows(cat, d0: date) -> dict[str, Any] | None:
    tbl = cloud.load(cat, "events")
    ed_tbl = cloud.load(cat, "identity_edges")
    if tbl is None or ed_tbl is None:
        return None
    ids = [data.T, data.A3, data.B, data.N, data.F, data.FA]
    rows = tbl.scan(row_filter=In("distinct_id", ids), selected_fields=("__ingest_ts", "distinct_id", "user_id",
                    "distinct_id_kind", "platform", "source_protocol")).to_arrow().to_pylist()  # fmt: skip
    rows = [r for r in rows if r["__ingest_ts"].date() == d0]
    base_rows = [r for r in rows if r["distinct_id"] in (data.T, data.A3, data.B, data.N)]
    f_rows = [r for r in rows if r["distinct_id"] in (data.F, data.FA)]
    if len(base_rows) < 15 or len(f_rows) < 9:
        return None
    ed_rows = ed_tbl.scan(row_filter=In("from_id", [data.A3, data.FA]),
                          selected_fields=("__ingest_ts", "from_id", "to_id")).to_arrow().to_pylist()  # fmt: skip
    ed_day_s = [r for r in ed_rows if r["__ingest_ts"].date() == d0]
    has_t_edge = any(r["from_id"] == data.A3 and r["to_id"] == data.T for r in ed_day_s)
    has_f_edge = any(r["from_id"] == data.FA and r["to_id"] == data.F for r in ed_day_s)
    if not (has_t_edge and has_f_edge):
        return None
    t_rows = [r for r in base_rows if r["distinct_id"] in (data.T, data.A3)]
    return {
        "rows": len(rows), "target_rows": len(t_rows),
        "target_user_id_null": sum(1 for r in t_rows if r["user_id"] is None),
        "target_server_rows": sum(1 for r in t_rows if r["platform"] == "server"),
        "followup_rows": len(f_rows),
        "followup_user_id_null": sum(1 for r in f_rows if r["user_id"] is None),
        "followup_server_rows": sum(1 for r in f_rows if r["platform"] == "server"),
        "day_s_edges": len(ed_day_s),
        "protocols": sorted({r["source_protocol"] for r in rows}),
        "kinds": sorted({r["distinct_id_kind"] for r in t_rows}),
    }  # fmt: skip


# ---------------------------------------------------------------- fault injection


def require_injection_pass(st: State) -> None:
    """Evaluate completed injection evidence before any history loading, including resumes."""
    from harness import report

    entry = report.c_inject(report.Ctx(st))
    st.phase("setup")["injection_gate"] = entry
    st.save()
    if entry["verdict"] not in ("PASS", "WARN"):
        report.build(st, POC_DIR / "rehearsal" if st.data.get("profile") == "rehearsal" else POC_DIR)
        raise HarnessError(f"NO_GO_POC3: fault-injection gate is {entry['verdict']}; history loading refused, instance preserved")
    log(f"fault-injection gate {entry['verdict']}: history loading may proceed")


def _batch_listing(s3, b: str, prefixes: dict[str, str], batch: str) -> dict[str, dict[str, Any]]:
    return {t: cloud.list_objects(s3, b, f"{p}data/hapsu-gdpr-{batch}/") for t, p in prefixes.items()}


def _batch_objects(s3, b: str, prefixes: dict[str, str], batch: str) -> dict[str, int]:
    """Parquet objects under the batch's replacement prefix (directory markers not counted)."""
    return {t: sum(1 for k in lst if not checks.is_marker(k, lst[k])) for t, lst in _batch_listing(s3, b, prefixes, batch).items()}


def _batch_markers(s3, b: str, prefixes: dict[str, str], batch: str) -> dict[str, Any]:
    """Zero-byte `.../` directory-marker objects under the batch's prefix, with sample keys."""
    out = {}
    for t, lst in _batch_listing(s3, b, prefixes, batch).items():
        marks = sorted(k for k in lst if checks.is_marker(k, lst[k]))
        out[t] = {"count": len(marks), "sizes": sorted({lst[k]["size"] for k in marks}),
                  "sample": [k.split("/data/", 1)[-1] for k in marks[:3]]}  # fmt: skip
    return out


def _landed(cat, batch: str) -> bool:
    return any(s["batch"] == batch for s in cloud.snapshots(cat.load_table((NAMESPACE, "events"))))


def fault_injection(st: State, cat, s3) -> dict[str, Any]:
    """Commit failures after phase 1 on the real catalog, in three flavours (faultproxy.py)."""
    b = bucket(st)
    out: dict[str, Any] = st.phase("setup").setdefault("inject_progress", {"rounds": []})
    if out.get("round_in_progress"):
        raise HarnessError("injection round was interrupted; inspect its saved evidence before retrying (do not replay a possibly landed commit)")
    cohort = out.setdefault("cohort", {"user": data.I, "anonymous": data.IA, "keep": data.K})
    if set(cohort) != {"user", "anonymous", "keep"} or len(set(cohort.values())) != 3 or not all(
        isinstance(v, str) and v.startswith("poc3-") for v in cohort.values()
    ):
        raise HarnessError("invalid synthetic injection cohort")
    user, anonymous, keep = cohort["user"], cohort["anonymous"], cohort["keep"]
    ev_rows, ed_rows = data.inject_rows(day0(st), **cohort)
    if "seeded" not in out:
        for table, field, ids in (("events", "distinct_id", [user, anonymous, keep]),
                                  ("identity_edges", "from_id", [anonymous])):
            if cat.load_table((NAMESPACE, table)).scan(row_filter=In(field, ids),
                                                      selected_fields=(field,), limit=1).to_arrow().num_rows:
                raise HarnessError("injection seed exists without a checkpoint; verify existing rows before resuming (do not reseed)")
        for table, rows in (("events", ev_rows), ("identity_edges", ed_rows)):
            for _o, rs in sorted(rows.items()):
                from hapsu_cleanup.retry import with_commit_retries
                from pyiceberg.io.pyarrow import schema_to_pyarrow

                tbl = cat.load_table((NAMESPACE, table))
                arrow = data._rows_table(rs, schema_to_pyarrow(tbl.schema(), include_field_ids=False))
                with_commit_retries(lambda _n, t=table, a=arrow: cat.load_table((NAMESPACE, t)).append(a),
                                    max_attempts=6, backoff_seconds=2.0)  # fmt: skip
        out["seeded"] = {"events": sum(len(v) for v in ev_rows.values()), "identity_edges": sum(len(v) for v in ed_rows.values()),
                         "truth": {"inject_target": sum(r["distinct_id"] in (user, anonymous) for v in ev_rows.values() for r in v),
                                   "inject_keep": sum(r["distinct_id"] == keep for v in ev_rows.values() for r in v)}}  # fmt: skip
        st.save()
    if "queue" not in out:
        code, qout, qerr = checks.hapsu(["queue-delete-user", user, "--project", PROJECT, "--yes", "--json"], bucket=b)
        if code != 0:
            raise HarnessError(f"queue-delete-user failed: {redactor.text(qerr[-500:])}")
        out["queue"] = {"exit": code, "status": (json.loads(qout) if qout.strip().startswith("{") else {}).get("status")}
        st.save()
    prefixes = {t: cloud.table_prefix(cat.load_table((NAMESPACE, t)), b) for t in TABLES}
    run_id = secrets.token_hex(4)

    def runner(
        *args: str,
        owner: str,
        extra_env: dict[str, str] | None = None,
        check: bool = False,
    ) -> tuple[int, dict[str, Any], float]:
        return job(st, *args, owner=owner, extra_env=extra_env, check=check)

    active_owner: str | None = None
    proxy = FaultProxy(st.dir).start()
    try:
        uri = catalog_uri(b)
        batch = None
        for mode in ("reject", "unknown", "lost"):
            if any(r["mode"] == mode for r in out["rounds"]):
                batch = next(r["batch"] for r in out["rounds"] if r["mode"] == mode)
                continue
            owner = inject_owner(run_id, mode)
            out["round_in_progress"] = {"mode": mode, "owner": owner, "started_at": iso()}
            st.save()
            batch, units, _ = run_local_plan(runner, owner)
            out["round_in_progress"]["batch"] = batch
            st.save()
            active_owner = owner
            run_local_prepare(runner, batch, units, owner)
            written = _batch_objects(s3, b, prefixes, batch)
            interception_start = len(proxy.intercepted)
            proxy.mode = mode
            rc_c, commit_out, secs = runner("commit", "--batch", batch, "--table", "events", owner=owner, extra_env=proxy.env(uri))
            proxy.mode = "pass"
            interceptions = list(proxy.intercepted[interception_start:])
            out.setdefault("proxy_intercepted", []).extend(interceptions)
            out["round_in_progress"].update(commit_exit=rc_c, commit_response=commit_out,
                                             commit_seconds=secs, proxy_intercepted=interceptions)
            st.save()
            after_fail = _batch_objects(s3, b, prefixes, batch)
            landed = _landed(cat, batch)
            ev = cat.load_table((NAMESPACE, "events"))
            live = set(cloud.live_files(ev))
            ours_live = sorted(p for p in live if f"/data/hapsu-gdpr-{batch}/" in p)
            missing_live = [p for p in ours_live if cloud.key_of(p, b) not in cloud.list_objects(s3, b, cloud.key_of(p, b))]
            evidence = out.setdefault("abort_attempts", {}).setdefault(mode, [])

            def record_abort(attempt: dict[str, Any]) -> None:
                evidence.append({"batch": batch, "owner": owner, **attempt})
                st.save()

            rc_a, abort_out, _ = run_local_abort(runner, batch, owner, on_attempt=record_abort)
            if rc_a == 0 and abort_out.get("ok"):
                active_owner = None
            after_abort = _batch_objects(s3, b, prefixes, batch)
            markers = _batch_markers(s3, b, prefixes, batch)
            out["rounds"].append({
                "mode": mode, "owner": owner, "batch": batch, "units": len(units),
                "replacement_objects_written": written, "commit_exit": rc_c, "commit_seconds": secs,
                "commit_error": str(commit_out.get("error", ""))[:300], "commit_landed": landed,
                "objects_after_failure": after_fail, "referenced_replacements": len(ours_live),
                "referenced_replacements_missing": len(missing_live),
                "abort_exit": rc_a, "abort_removed": abort_out.get("orphans_removed"),
                "abort_reconcile_attempts": abort_out["reconcile_attempts"],
                "abort_reconcile_seconds": abort_out["reconcile_seconds"],
                "proxy_intercepted": interceptions,
                "objects_after_abort": after_abort, "marker_objects_after_abort": markers,
                "compaction_after_abort": {t: cloud.compaction(b, t)["state"] for t in TABLES},
            })  # fmt: skip
            out.pop("round_in_progress", None)
            st.save()
    finally:
        proxy.stop()
        if active_owner is not None:
            _release_best_effort(st, active_owner)
            active_owner = None
    # finish the batch on the real catalog: the lost-response commit has landed for events
    finished = out.get("finish", {})
    if finished.get("finalize_exit") == 0 and finished.get("finalize_status") in ("finalized", "noop"):
        batch = finished["batch"]
    else:
        finish_owner = inject_owner(run_id, "finish")
        try:
            batch, units, _ = run_local_plan(runner, finish_owner)
            active_owner = finish_owner
            run_local_prepare(runner, batch, units, finish_owner)
            finish = run_local_finish(runner, batch, finish_owner)
            if finish["finalize_exit"] == 0 and finish["finalize_status"] in ("finalized", "noop"):
                active_owner = None
            out["finish"] = {**finish, "owner": finish_owner, "batch": batch}
            st.save()
        finally:
            if active_owner is not None:
                _release_best_effort(st, active_owner)
    referenced = {cloud.key_of(p, b) for t in TABLES for p in cloud.referenced_by_any_snapshot(cat.load_table((NAMESPACE, t)))}
    listing = {}
    for p in prefixes.values():
        listing.update(cloud.list_objects(s3, b, p))
    out["final_orphans"] = len(checks.job_orphans(listing, referenced, batch))
    out["final_marker_objects"] = len(checks.job_markers(listing, batch))
    rows = cat.load_table((NAMESPACE, "events")).scan(row_filter=In("distinct_id", [user, anonymous, keep]),
                                                      selected_fields=("distinct_id", "user_id")).to_arrow().to_pylist()  # fmt: skip
    out["rows_after"] = {"inject_target": sum(1 for r in rows if r["distinct_id"] in (user, anonymous)),
                         "inject_keep": sum(1 for r in rows if r["distinct_id"] == keep)}  # fmt: skip
    out["compaction_final"] = {t: cloud.compaction(b, t)["state"] for t in TABLES}
    return out


# ---------------------------------------------------------------- snapshots of the world


def snapshot_all(st: State, cat, s3, label: str, *, sql: bool = True, until: date | None = None) -> dict[str, Any]:
    b = bucket(st)
    d0 = day0(st)
    out: dict[str, Any] = {"at": iso(), "tables": {}}
    listings = {}
    for t in TABLES:
        tbl = cat.load_table((NAMESPACE, t))
        prefix = cloud.table_prefix(tbl, b)
        listing = cloud.list_objects(s3, b, prefix)
        listings[t] = listing
        live = {cloud.key_of(p, b): f for p, f in cloud.live_files(tbl).items()}
        st.write_result(f"{label}-{t}-live.json", live)
        st.write_result(f"{label}-{t}-listing.json", listing)
        lay = cloud.layout(tbl)
        out["tables"][t] = {
            "layout": {k: v for k, v in lay.items() if k != "days"}, "days": lay["days"],
            "objects": len(listing), "object_bytes": sum(o["size"] for o in listing.values()),
            "data_objects": sum(1 for k in listing if "/data/" in k),
            "compaction": cloud.compaction(b, t),
        }  # fmt: skip
        st.write_result(f"{label}-{t}-snapshots.json", cloud.snapshots(tbl))
    if sql:
        last = until or (now_utc().date() + timedelta(days=1))
        out["sql"] = checks.row_checks(b, d0, d0 - timedelta(days=401), last)
        st.write_result(f"{label}-sql.json", out["sql"])
        out["sql_summary"] = {"queries": out["sql"]["queries"], "bytes_scanned": out["sql"]["bytes_scanned"],
                              "scenario_totals": out["sql"]["scenario_totals"]}  # fmt: skip
        del out["sql"]
    return out


# ---------------------------------------------------------------- run


def run(st: State, *, early: bool) -> None:
    ph = st.phase("run")
    d0 = day0(st)
    earliest = earliest_followup_b(d0)
    if now_utc() < earliest and not early:
        raise HarnessError(f"too early without --early: day S ({d0}) closes for GDPR at {earliest.isoformat()} "
                           "(pass --early for the same-day main run; S, S-1, S-2 are verified in Follow-up B)")  # fmt: skip
    ph["early"] = early or ph.get("early", False)
    b = bucket(st)
    cat = cloud.catalog(b)
    s3 = cloud.s3_client()
    wf = st.data["workflows"]
    live = traffic(st).start()
    try:
        if "instance_id" not in ph.get("ttl", {}):
            expected = {(d0 + timedelta(days=o)).isoformat() for o in profile(st).ttl_days}
            for table in TABLES:
                present = cloud.layout(cat.load_table((NAMESPACE, table)))["days"]
                if expected - present.keys():
                    raise HarnessError(f"TTL fixture missing in {table} before run (possibly weekly Cron); inspect before queuing GDPR")
            # A saved baseline can predate the weekly Cron or a fixture restoration.
            # Until TTL starts, every resume takes a current baseline.
            ph["pre"] = snapshot_all(st, cat, s3, "pre")
            st.save()
        if "queued" not in ph:
            code, out, err = checks.hapsu(["queue-delete-user", data.T, "--project", PROJECT, "--yes", "--json"], bucket=b)
            res = json.loads(out) if out.strip().startswith("{") else {}
            if code != 0:
                raise HarnessError(f"queue-delete-user failed: {redactor.text(err[-500:])}")
            ph["queued"] = {"request_id": (res.get("request") or {}).get("request_id"), "at": iso(),
                            "next_run": res.get("next_run"), "eligible_through_day": res.get("eligible_through_day")}  # fmt: skip
            st.save()
        for kind, timeout in (("ttl", 3600), ("gdpr", 48 * 3600)):
            sec = ph.setdefault(kind, {})
            if "instance_id" not in sec:
                iid = f"poc3-{kind}-{now_utc():%Y%m%dT%H%M%S}"
                sec["instance_id"] = cloud.trigger_workflow(wf[kind], {}, iid)
                sec["triggered_at"] = iso()
                st.save()
                log(f"triggered {wf[kind]} instance {sec['instance_id']}")
            if "status" not in sec:
                inst = cloud.wait_instance(wf[kind], sec["instance_id"], timeout_s=timeout, poll_s=15 if kind == "ttl" else 30,
                                           on_poll=lambda i, k=kind: st.write_result(f"run-{k}-instance.json", i))  # fmt: skip
                st.write_result(f"run-{kind}-instance.json", inst)
                sec["status"] = inst.get("status")
                sec["finished_at"] = iso()
                sec["output"] = inst.get("output")
                st.save()
        gdpr_out = ph["gdpr"].get("output") or {}
        if isinstance(gdpr_out, str):  # the Workflows API returns output as a JSON string
            try:
                gdpr_out = json.loads(gdpr_out)
            except ValueError:
                gdpr_out = {}
        batch = gdpr_out.get("batchId") if isinstance(gdpr_out, dict) else None
        if batch is None:
            batch = _batch_from_steps(st.read_result("run-gdpr-instance.json") or {})
        ph["batch"] = batch
        if batch and "batch_docs" not in ph:
            for name in ("report", "state"):
                try:
                    obj = s3.get_object(Bucket=b, Key=f"{GDPR_PREFIX}batches/{batch}/{name}.json")
                    st.write_result(f"run-batch-{name}.json", json.loads(obj["Body"].read()))
                except Exception as exc:
                    log(f"could not read batch {name}.json: {type(exc).__name__}")
            ph["batch_docs"] = True
            st.save()
        # Ensure post-commit tail snapshots (retain-last 5 prerequisite for Follow-up A) finish
        # before SQL verification so a post-run SQL error cannot leave Follow-up A unready.
        if "tail" not in ph:
            ph["tail"] = _tail_snapshots(cat, st, batch)
            st.save()
        if "post" not in ph:
            ph["post"] = snapshot_all(st, cat, s3, "post")
            ph["post"]["distinct"] = checks.distinct_check(b, distinct_days(st))
            st.save()
        ph["traffic"] = live.stop()
        ph["done_at"] = iso()
        st.save()
        log("run complete. Next: Follow-up A `poc3 expire` (~26 h after commit; includes recheck once PASS), "
            f"Follow-up B `poc3 followup-b` (from {earliest_followup_b(d0).isoformat()}); see `poc3 status`")  # fmt: skip
    finally:
        live.stop()
        safe_state(st, ph)


def _batch_from_steps(inst: dict[str, Any]) -> str | None:
    for s in cloud.step_rows(inst):
        rep = s.get("report") or {}
        if isinstance(rep, dict) and rep.get("batch_id"):
            return rep["batch_id"]
    return None


def _tail_snapshots(cat, st: State, batch: str | None, want: int = 6, timeout_s: float = 1800) -> dict[str, Any]:
    """Snapshot expiration keeps the last 5 snapshots whatever their age (cf init: retain-last 5),
    so the pre-commit snapshot only becomes expirable after 5 newer ones. Keep traffic flowing
    until each table has `want` snapshots newer than the GDPR commit."""
    start = time.monotonic()
    out: dict[str, Any] = {}
    while True:
        for t in TABLES:
            snaps = cloud.snapshots(cat.load_table((NAMESPACE, t)))
            ours = [s for s in snaps if s["batch"] == batch]
            after = [s for s in snaps if ours and s["ts_ms"] > ours[-1]["ts_ms"]]
            out[t] = {"commit_ts_ms": ours[-1]["ts_ms"] if ours else None, "newer_snapshots": len(after)}
        if all(v["newer_snapshots"] >= want or v["commit_ts_ms"] is None for v in out.values()):
            break
        if time.monotonic() - start > timeout_s:
            log(f"tail: not enough newer snapshots after {timeout_s:.0f}s: {out}")
            break
        time.sleep(30)
    out["waited_s"] = round(time.monotonic() - start)
    return out


# ---------------------------------------------------------------- expire / recheck (Follow-up A)


def expire(st: State, *, run_recheck: bool = True) -> bool:
    """Follow-up A: verify old files left R2 after 1d snapshot expiration.

    If expiration has not completed yet, records the check (PENDING) and skips recheck so the
    operator can re-run `poc3 expire` later. Once PASS (still_in_r2 == 0 and job_orphans == 0),
    runs post-expiry `recheck` immediately unless `run_recheck=False`.
    """
    ph = st.phase("expire")
    b = bucket(st)
    cat = cloud.catalog(b)
    s3 = cloud.s3_client()
    n = len(ph.setdefault("checks", [])) + 1
    rec: dict[str, Any] = {"at": iso(), "tables": {}}
    for t in TABLES:
        pre = st.read_result(f"pre-{t}-live.json") or {}
        post = st.read_result(f"post-{t}-live.json") or {}
        tbl = cat.load_table((NAMESPACE, t))
        listing = cloud.list_objects(s3, b, cloud.table_prefix(tbl, b))
        referenced = {cloud.key_of(p, b) for p in cloud.referenced_by_any_snapshot(tbl)}
        removed = checks.removed_files(pre, post)
        remaining = checks.still_present(removed, listing)
        rec["tables"][t] = {
            "removed_by_jobs": len(removed), "still_in_r2": len(remaining), "sample_still_in_r2": remaining[:3],
            "snapshots": len(tbl.metadata.snapshots),
            "oldest_snapshot_age_h": round((time.time() * 1000 - min(s.timestamp_ms for s in tbl.metadata.snapshots)) / 3.6e6, 1),
            "job_orphans": len(checks.job_orphans(listing, referenced)),
            "job_marker_objects": len(checks.job_markers(listing)),
            "unreferenced_data_objects": checks.classify_unreferenced(listing, referenced),
        }  # fmt: skip
    ph["checks"].append(rec)
    st.save()
    total_removed = sum(v["removed_by_jobs"] for v in rec["tables"].values())
    total_remaining = sum(v["still_in_r2"] for v in rec["tables"].values())
    total_orphans = sum(v["job_orphans"] for v in rec["tables"].values())
    passed = total_removed > 0 and total_remaining == 0 and total_orphans == 0
    log(f"expire check {n}: " + json.dumps({t: (v["removed_by_jobs"], v["still_in_r2"]) for t, v in rec["tables"].items()}))
    if passed and run_recheck:
        log("snapshot expiration confirmed (0 old files left in R2); running post-expiry recheck now")
        recheck(st)
    elif not passed:
        log(f"expiration not complete yet ({total_remaining} removed files still in R2, {total_orphans} job orphans); "
            "recheck skipped — re-run `poc3 expire` in ~12 h")  # fmt: skip
    return passed


def recheck(st: State) -> None:
    ph = st.phase("recheck")
    b = bucket(st)
    cat = cloud.catalog(b)
    s3 = cloud.s3_client()
    live = traffic(st).start()  # compaction and Pipelines active while we look, as in production
    try:
        n = len(ph.setdefault("checks", [])) + 1
        snap = snapshot_all(st, cat, s3, f"recheck{n}")
        post_days = [date.fromisoformat(d) for d in (st.phase("run").get("post") or {}).get("distinct", {})]
        snap["distinct"] = checks.distinct_check(b, post_days or distinct_days(st))
        snap["n"] = n
        ph["checks"].append(snap)
        ph["traffic"] = live.stop()
        st.save()
    finally:
        live.stop()
        safe_state(st, ph)


# ---------------------------------------------------------------- followup-b (S+3 Pipelines rewrite)


def _day_s_snapshot(st: State, cat, label: str) -> dict[str, Any]:
    """Lightweight snapshot focused on day S (metadata + 1-day SQL check) for Follow-up B."""
    b = bucket(st)
    d0 = day0(st)
    d0_s = d0.isoformat()
    out: dict[str, Any] = {"at": iso(), "day": d0_s, "tables": {}}
    for t in TABLES:
        tbl = cat.load_table((NAMESPACE, t))
        live = {cloud.key_of(p, b): f for p, f in cloud.live_files(tbl).items()}
        st.write_result(f"{label}-{t}-live.json", live)
        st.write_result(f"{label}-{t}-snapshots.json", cloud.snapshots(tbl))
        day_files = {k: v for k, v in live.items() if v["day"] == d0_s}
        out["tables"][t] = {
            "day_s_files": len(day_files),
            "day_s_records": sum(v["records"] for v in day_files.values()),
            "day_s_bytes": sum(v["bytes"] for v in day_files.values()),
            "compaction": cloud.compaction(b, t),
        }
    sql = checks.row_checks(b, d0, d0, d0 + timedelta(days=1))
    st.write_result(f"{label}-sql.json", sql)
    out["sql_summary"] = {"queries": sql["queries"], "bytes_scanned": sql["bytes_scanned"],
                          "scenario_totals": sql["scenario_totals"],
                          "day_s_total": sql["rows_by_day"].get(d0_s, 0)}  # fmt: skip
    out["distinct"] = checks.distinct_check(b, [d0])
    return out


def followup_b(st: State) -> None:
    """Follow-up B (>= S+3 00:15 UTC): queue Follow-up B user F, run the deployed GDPR
    Workflow to rewrite day S's Pipelines-written files, and verify provenance and row counts."""
    ph = st.phase("followup_b")
    d0 = day0(st)
    earliest = earliest_followup_b(d0)
    if now_utc() < earliest:
        raise HarnessError(f"too early for Follow-up B: day S ({d0}) is closed for the GDPR job only from {earliest.isoformat()}")
    b = bucket(st)
    cat = cloud.catalog(b)
    s3 = cloud.s3_client()
    wf = st.data["workflows"]
    live = traffic(st).start()
    try:
        if "pre" not in ph:
            ph["pre"] = _day_s_snapshot(st, cat, "followup-b-pre")
            pre_f = (ph["pre"]["sql_summary"]["scenario_totals"] or {}).get("followup_target", 0)
            if pre_f < 1:
                raise HarnessError(f"Follow-up B target user ({data.F}) has 0 rows in day S ({d0}); cannot verify rewrite")
            st.save()
        if "queued" not in ph:
            code, out, err = checks.hapsu(["queue-delete-user", data.F, "--project", PROJECT, "--yes", "--json"], bucket=b)
            res = json.loads(out) if out.strip().startswith("{") else {}
            if code != 0:
                raise HarnessError(f"queue-delete-user ({data.F}) failed: {redactor.text(err[-500:])}")
            ph["queued"] = {"user": data.F, "request_id": (res.get("request") or {}).get("request_id"), "at": iso(),
                            "next_run": res.get("next_run"), "eligible_through_day": res.get("eligible_through_day")}  # fmt: skip
            st.save()
        sec = ph.setdefault("gdpr", {})
        if "instance_id" not in sec:
            iid = f"poc3-followup-b-{now_utc():%Y%m%dT%H%M%S}"
            sec["instance_id"] = cloud.trigger_workflow(wf["gdpr"], {}, iid)
            sec["triggered_at"] = iso()
            st.save()
            log(f"triggered {wf['gdpr']} instance {sec['instance_id']} (Follow-up B)")
        if "status" not in sec:
            inst = cloud.wait_instance(wf["gdpr"], sec["instance_id"], timeout_s=48 * 3600, poll_s=30,
                                       on_poll=lambda i: st.write_result("followup-b-gdpr-instance.json", i))  # fmt: skip
            st.write_result("followup-b-gdpr-instance.json", inst)
            sec["status"] = inst.get("status")
            sec["finished_at"] = iso()
            sec["output"] = inst.get("output")
            st.save()
        gdpr_out = sec.get("output") or {}
        if isinstance(gdpr_out, str):
            try:
                gdpr_out = json.loads(gdpr_out)
            except ValueError:
                gdpr_out = {}
        batch = gdpr_out.get("batchId") if isinstance(gdpr_out, dict) else None
        if batch is None:
            batch = _batch_from_steps(st.read_result("followup-b-gdpr-instance.json") or {})
        ph["batch"] = batch
        if batch and "batch_docs" not in ph:
            for name in ("report", "state"):
                try:
                    obj = s3.get_object(Bucket=b, Key=f"{GDPR_PREFIX}batches/{batch}/{name}.json")
                    st.write_result(f"followup-b-batch-{name}.json", json.loads(obj["Body"].read()))
                except Exception as exc:
                    log(f"could not read Follow-up B batch {name}.json: {type(exc).__name__}")
            ph["batch_docs"] = True
            st.save()
        if "post" not in ph:
            ph["post"] = _day_s_snapshot(st, cat, "followup-b-post")
            st.save()
        ph["traffic"] = live.stop()
        ph["done_at"] = iso()
        st.save()
        log("Follow-up B complete. Run `poc3 report` and, once Follow-up A is also PASS, `poc3 teardown`.")
    finally:
        live.stop()
        safe_state(st, ph)


# ---------------------------------------------------------------- teardown


def teardown(st: State) -> dict[str, Any]:
    inst = st.data.get("instance")
    if not inst:
        return {"status": "nothing"}
    safe_state(st)
    code, out, err = checks.hapsu(["cf", "teardown", "--name", inst, "--yes", "--json"], timeout=3600, stream_stderr=True)
    res = json.loads(out) if out.strip().startswith("{") else {"stdout": out[-500:]}
    proc = subprocess.run(["uv", "run", "--script", str(REPO / "poc/lib/provision/provision.py"), "list"],
                          capture_output=True, text=True, cwd=REPO)  # fmt: skip
    left = []
    try:
        for kind, names in (json.loads(proc.stdout).get("leftovers") or {}).items():
            left += [f"{kind}:{n}" for n in names if inst in n or inst.replace("-", "_") in n]
    except ValueError:
        left = ["<provision.py list failed>"]
    rec = {"exit": code, "ok": code == 0, "at": iso(), "leftovers_of_instance": left,
           "result": {k: res.get(k) for k in ("ok", "status", "deleted", "remaining") if k in res}}  # fmt: skip
    st.data["teardown"] = rec
    st.save()
    return rec


def ensure_safe_after_failure(st: State) -> None:
    try:
        safe_state(st)
    except Exception as exc:
        log(f"backstop failed: {exc}")
