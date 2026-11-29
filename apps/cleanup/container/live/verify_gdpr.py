"""Live check of the GDPR batch job against a real Basin Catalog and R2.

Run it only inside a disposable stack (it needs the HTTP stream endpoints):

    set -a; . ./.env; set +a
    uv run --script poc/lib/provision/provision.py run --task c2 --http-ingest -- \
      uv run --project apps/cleanup/container --frozen python apps/cleanup/container/live/verify_gdpr.py

Steps: send one row per stream so Pipelines creates both tables (~2 minutes) and keep
sending a row every 20 s so Pipelines keeps committing to today's partition. Append the
test dataset (tests/gdpr_support.py) with PyIceberg into closed and open partitions, put
a format v1 queue object into R2, then run the job unit by unit as the container would
(`python -m hapsu_cleanup gdpr ...`): plan, pause, rewrite every unit, hold phase 1 open
for more than 150 s so Pipelines commits in between, commit both tables, finalize. Check
the compaction setting through the REST API at each step, the rows with PyIceberg, and
that a second plan is a no-op. Then plan a second batch, rewrite it and abort it, to see
the failure path restore compaction and remove its files on the real service.
Prints one JSON report; the token and account ID are redacted.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from pyiceberg.catalog.rest import RestCatalog
from pyiceberg.exceptions import NoSuchTableError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))
import gdpr_support as data  # noqa: E402
from support import STREAM_SCHEMAS, all_rows  # noqa: E402

from hapsu_cleanup.config import CatalogConfig  # noqa: E402
from hapsu_cleanup.gdpr_predicate import TOMBSTONE_PREFIX  # noqa: E402
from hapsu_cleanup.gdpr_queue import QUEUE_KEY, parse_queue  # noqa: E402
from hapsu_cleanup.maintenance import CloudflareMaintenance  # noqa: E402
from hapsu_cleanup.report import Redactor  # noqa: E402
from hapsu_cleanup.retry import with_commit_retries  # noqa: E402
from hapsu_cleanup.store import R2Store, r2_credentials_from_token  # noqa: E402

TABLES = ("events", "identity_edges")
TABLE_WAIT_SECONDS = 480
HEARTBEAT_SECONDS = 20
HOLD_PREPARE_SECONDS = 170  # phase 1 must stay open past one Pipelines commit (~120 s)
EVENT_COLUMNS = ("__ingest_ts", "project_id", "event_id", "event_name", "distinct_id", "user_id", "anonymous_id")
EDGE_COLUMNS = ("__ingest_ts", "project_id", "from_id", "to_id", "edge_type", "event_id", "received_at")


def stream_record(table: str, now: datetime) -> dict[str, Any]:
    spec = json.loads((STREAM_SCHEMAS / f"{table}.schema.json").read_text())
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    filler = {"string": None, "json": {}, "timestamp": stamp, "int32": 1, "int64": 1, "bool": True, "float64": 1.0}
    record: dict[str, Any] = {}
    for f in spec["fields"]:
        value = filler[f["type"]]
        record[f["name"]] = f"c2-live-{f['name']}-{now.timestamp()}" if value is None and f["type"] == "string" else value
    return record


def remap(cases: list[tuple], today) -> list[tuple]:
    """Move the dataset's fixed days relative to today: two closed days, one open, today."""
    days = {data.OLD: today - timedelta(days=10), data.OLD2: today - timedelta(days=3),
            data.OPEN: today - timedelta(days=2), data.TODAY: today}  # fmt: skip
    return [tuple(days.get(v, v) if isinstance(v, type(today)) else v for v in case) for case in cases]


def main() -> int:
    token = os.environ["CF_API_TOKEN"]
    account = os.environ["CF_ACCOUNT_ID"]
    bucket = os.environ["HAPSU_STACK_BUCKET"]
    namespace = os.environ["HAPSU_STACK_NAMESPACE"]
    cfg = CatalogConfig("rest", os.environ["HAPSU_STACK_CATALOG_URI"], os.environ["HAPSU_STACK_WAREHOUSE"], token)
    redactor = Redactor({**cfg.redactions(), account: "<account>"})
    state = json.loads(Path(os.environ["HAPSU_STACK_STATE_FILE"]).read_text())
    urls: dict[str, str] = state["stream_http_urls"]
    report: dict[str, Any] = {"ok": False, "checks": {}}
    checks = report["checks"]
    http = httpx.Client(timeout=30.0)
    maintenance = CloudflareMaintenance(account, bucket, token)

    def send(table: str) -> int:
        return http.post(urls[table], json=[stream_record(table, datetime.now(UTC))]).status_code

    stop = threading.Event()
    sent = {t: 0 for t in TABLES}

    def heartbeat() -> None:
        while not stop.wait(HEARTBEAT_SECONDS):
            for t in TABLES:
                try:
                    if send(t) < 300:
                        sent[t] += 1
                except httpx.HTTPError:
                    pass

    def compaction() -> dict[str, str]:
        return {t: maintenance.get_compaction(namespace, t).state for t in TABLES}

    job_env = {
        **os.environ,
        "HAPSU_CATALOG_URI": cfg.uri,
        "HAPSU_CATALOG_WAREHOUSE": cfg.warehouse,
        "HAPSU_CATALOG_TOKEN": token,
        "HAPSU_NAMESPACE": namespace,
        "HAPSU_COMPACTION_POLL_SECONDS": "5",
    }

    def job(*args: str) -> tuple[int, dict[str, Any], float]:
        start = time.monotonic()
        owner = [] if args[0] == "status" or "--dry-run" in args else ["--owner", "live-c2"]  # one run, one lease owner
        proc = subprocess.run(
            [sys.executable, "-m", "hapsu_cleanup", "gdpr", *args, *owner], env=job_env, capture_output=True, text=True, check=False
        )
        elapsed = round(time.monotonic() - start, 2)
        for secret in (token, account):
            if secret in proc.stdout or secret in proc.stderr:
                raise AssertionError("a secret appeared in job output")
        for identifier in (data.TARGET, data.SOLE, data.SHARED):
            if identifier in proc.stdout:
                raise AssertionError("a user identifier appeared in job output")
        try:
            return proc.returncode, json.loads(proc.stdout), elapsed
        except ValueError:
            return proc.returncode, {"stdout": proc.stdout[-500:], "stderr": proc.stderr[-1500:]}, elapsed

    try:
        report["first_send_status"] = {t: send(t) for t in TABLES}
        threading.Thread(target=heartbeat, daemon=True).start()

        catalog = RestCatalog(name="hapsu", uri=cfg.uri, warehouse=cfg.warehouse, token=token)
        t0 = time.monotonic()
        tables: dict[str, Any] = {}
        while len(tables) < len(TABLES) and time.monotonic() - t0 < TABLE_WAIT_SECONDS:
            for t in TABLES:
                if t not in tables:
                    try:
                        tbl = catalog.load_table((namespace, t))
                        if tbl.current_snapshot() is not None:
                            tables[t] = tbl
                    except NoSuchTableError:
                        pass
            if len(tables) < len(TABLES):
                time.sleep(10)
        report["tables_visible_after_s"] = round(time.monotonic() - t0, 1)
        if len(tables) < len(TABLES):
            report["error"] = f"tables not created by Pipelines within {TABLE_WAIT_SECONDS}s"
            return finish(report, redactor)
        report["ingest_ts_type"] = {t: str(tbl.schema().find_field("__ingest_ts").field_type) for t, tbl in tables.items()}

        today = datetime.now(UTC).date()
        event_cases = remap(data.EVENT_CASES, today)
        edge_cases = remap(data.EDGE_CASES, today)
        for name, rows_fn, cases in (("events", data.event_rows, event_cases), ("identity_edges", data.edge_rows, edge_cases)):
            tbl = tables[name]
            arrow = rows_fn(tbl, cases)
            for day in sorted({ts.date() for ts in arrow["__ingest_ts"].to_pylist()}):
                mask = [ts.date() == day for ts in arrow["__ingest_ts"].to_pylist()]
                with_commit_retries(lambda _n, tbl=tbl, part=arrow.filter(mask): tbl.refresh().append(part),
                                    max_attempts=5, backoff_seconds=2.0)  # fmt: skip
        ours = lambda r: str(r[1]).startswith("p")  # noqa: E731 - dataset projects p1/p2; heartbeats use filler
        events_before = [r for r in all_rows(tables["events"], EVENT_COLUMNS) if ours(r)]
        edges_before = [r for r in all_rows(tables["identity_edges"], EDGE_COLUMNS) if ours(r)]
        report["seeded"] = {"events": len(events_before), "identity_edges": len(edges_before)}

        key_id, secret = r2_credentials_from_token(token, account)
        store = R2Store(account, bucket, key_id, secret, prefix="hapsu-cleanup/gdpr/")
        redactor = Redactor({**cfg.redactions(), account: "<account>", secret: "<r2-secret>", key_id: "<r2-key-id>"})
        put_etag = store.put(QUEUE_KEY, data.queue_doc(("live-req-1", "p1", data.TARGET)), if_none_match=True)
        report["r2_etag_get_matches_put"] = store.get(QUEUE_KEY).etag == put_etag
        report["compaction_before"] = compaction()

        # plan
        rc, planned, secs = job("plan")
        report["plan"] = {"exit": rc, "seconds": secs, **{k: planned.get(k) for k in ("status", "units", "conflicts", "error")}}
        batch = planned.get("batch_id")
        checks["plan_ok"] = rc == 0 and planned.get("status") == "planned"
        checks["queue_claimed_in_r2"] = parse_queue(store.get(QUEUE_KEY).data) == []
        if not checks["plan_ok"]:
            return finish(report, redactor)

        # pause
        rc, paused, secs = job("pause", "--batch", batch)
        report["pause"] = {"exit": rc, "seconds": secs, "error": paused.get("error")}
        report["compaction_during"] = compaction()
        checks["compaction_paused_on_service"] = rc == 0 and report["compaction_during"] == dict.fromkeys(TABLES, "disabled")

        # phase 1: rewrite, then keep it open past a Pipelines commit
        heads_at_prepare = {t: tbl.refresh().current_snapshot().snapshot_id for t, tbl in tables.items()}
        prepare_started = time.monotonic()
        rewrites = []
        for unit in planned["units"]:
            rc, out, secs = job("rewrite", "--batch", batch, "--unit", unit)
            rewrites.append({"unit": unit, "exit": rc, "seconds": secs, "status": out.get("status"),
                             "rows_deleted": out.get("rows_deleted"), "error": out.get("error")})  # fmt: skip
        report["rewrite"] = rewrites
        checks["rewrites_ok"] = all(r["exit"] == 0 for r in rewrites)
        held = HOLD_PREPARE_SECONDS - (time.monotonic() - prepare_started)
        if held > 0:
            time.sleep(held)
        report["prepare_phase_seconds"] = round(time.monotonic() - prepare_started, 1)
        heads_before_commit = {t: tbl.refresh().current_snapshot().snapshot_id for t, tbl in tables.items()}
        report["snap_changed_observed"] = {t: heads_at_prepare[t] != heads_before_commit[t] for t in TABLES}

        # phase 2
        commits = {}
        for t in TABLES:
            rc, out, secs = job("commit", "--batch", batch, "--table", t)
            commits[t] = {"exit": rc, "seconds": secs, **{k: out.get(k) for k in (
                "status", "snap_changed", "head_moved_during_commit", "commit_ms", "attempts", "conflicts", "error")}}  # fmt: skip
        report["commit"] = commits
        checks["commits_ok"] = all(c["exit"] == 0 and c["status"] == "committed" for c in commits.values())
        checks["snap_changed_true"] = all(c.get("snap_changed") is True for c in commits.values())

        rc, final, secs = job("finalize", "--batch", batch)
        rep = final.get("report") or {}
        report["finalize"] = {"exit": rc, "seconds": secs, "error": final.get("error"), "report": rep}
        report["compaction_after"] = compaction()
        checks["finalize_ok"] = rc == 0 and final.get("status") == "finalized"
        checks["compaction_restored_on_service"] = report["compaction_after"] == report["compaction_before"]

        # rows
        events_after = [r for r in all_rows(tables["events"], EVENT_COLUMNS) if ours(r)]
        edges_after = [r for r in all_rows(tables["identity_edges"], EDGE_COLUMNS) if ours(r)]
        deleted = {f"ev-{i:02d}" for i, c in enumerate(event_cases) if c[7]}
        checks["target_rows_gone"] = not {r[2] for r in events_after} & deleted
        checks["other_rows_intact"] = events_after == [r for r in events_before if r[2] not in deleted]
        kept_edges = {f"edge-{i:02d}-{c[0]}" for i, c in enumerate(edge_cases) if c[7] == "keep"}
        checks["edges_as_expected"] = (
            {r[5] for r in edges_after if not r[3].startswith(TOMBSTONE_PREFIX)} == kept_edges
            and sum(1 for r in edges_after if r[3].startswith(TOMBSTONE_PREFIX)) == 1
        )
        checks["deferred_listed"] = [d["table"] for d in rep.get("deferred", [])] == ["events", "events"]
        report["rows"] = {"events_before": len(events_before), "events_after": len(events_after),
                          "edges_before": len(edges_before), "edges_after": len(edges_after)}  # fmt: skip

        # idempotence: nothing left to claim, units of the finished batch are no-ops
        rc, again, _ = job("plan")
        checks["second_plan_noop"] = rc == 0 and again.get("status") == "empty"
        rc, again, _ = job("commit", "--batch", batch, "--table", "events")
        checks["finished_commit_noop"] = rc == 0 and again.get("status") == "noop"

        # failure path on the real service: rewrite a second batch, then abort it
        store.put(QUEUE_KEY, data.queue_doc(("live-req-2", "p1", data.THIRD)), if_match=store.get(QUEUE_KEY).etag)
        rc, p2, _ = job("plan")
        b2 = p2.get("batch_id")
        job("pause", "--batch", b2)
        for unit in p2.get("units", []):
            job("rewrite", "--batch", b2, "--unit", unit)
        state2 = json.loads(store.get(f"batches/{b2}/state.json").data)
        written = [r["path"] for u in state2["units"].values() for r in u.get("replacements", [])]
        rc, aborted, _ = job("abort", "--batch", b2)
        io = tables["events"].io
        report["abort"] = {"exit": rc, "files_written": len(written), "orphans_removed": aborted.get("orphans_removed"),
                           "compaction": compaction()}  # fmt: skip
        checks["abort_restores_compaction"] = rc == 0 and report["abort"]["compaction"] == report["compaction_before"]
        checks["abort_removes_replacements"] = bool(written) and not any(io.new_input(p).exists() for p in written)

        report["heartbeats_sent"] = sent
        report["ok"] = all(checks.values())
        return finish(report, redactor)
    except Exception as exc:
        report["error"] = f"{type(exc).__name__}: {exc}"
        return finish(report, redactor)
    finally:
        stop.set()
        # never leave compaction off on the stack, whatever happened above
        for t in TABLES:
            try:
                maintenance.set_compaction(namespace, t, "enabled", "128")
            except Exception:
                pass


def finish(report: dict[str, Any], redactor: Redactor) -> int:
    print(json.dumps(redactor.scrub(report), indent=2, default=str))
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
