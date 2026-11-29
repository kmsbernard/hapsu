"""Live check of the GDPR lease, self-healing compaction and the dry run, on a real Basin
Catalog and R2 (conditional writes, Date / Last-Modified, the maintenance API).

Run it only inside a disposable stack (it needs the HTTP stream endpoints):

    set -a; . ./.env; set +a
    uv run --script poc/lib/provision/provision.py run --task c5 --http-ingest -- \
      uv run --project apps/cleanup/container --frozen python apps/cleanup/container/live/verify_lease.py

Steps, every job a real `python -m hapsu_cleanup gdpr ...` process: send one row per stream
so Pipelines creates both tables, append the tiny test dataset (tests/gdpr_support.py), queue
one request in R2. Then:

1. `plan --dry-run`: the queue object's ETag is unchanged, no lease, index or state exists.
2. Two `plan` processes with different owners start at the same instant: exactly one takes
   the lease (`planned`), the other is refused (`lease_refused`) at once.
3. The winner pauses compaction and rewrites, then dies without an abort (as an instance
   terminated without rollback). Compaction stays disabled on the service.
4. While its lease is live, a second run's `plan` is refused and leaves compaction disabled;
   `status` calls it `paused_by_running_batch`.
5. After the lease expires on R2's clock, the second run's `plan` takes over and restores
   compaction on the service (`compaction_healed`). The dead run's owner is refused from then
   on: an in-process fence (conditional write on the real service) raises LeaseLost, its
   `commit` gets `lease_lost`, its rollback abort answers `not_owner` and touches nothing.
6. The second run finishes the batch; rows are as expected; compaction is back as before;
   the lease is released; `restore-compaction` is a no-op; `status` holds no identifier.

HAPSU_GDPR_LEASE_SECONDS is set to the minimum (180) so the expiry wait is ~3.5 minutes.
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
from hapsu_cleanup.gdpr_lease import LEASE_KEY, Lease, LeaseLost, read_lease  # noqa: E402
from hapsu_cleanup.gdpr_queue import INDEX_KEY, QUEUE_KEY  # noqa: E402
from hapsu_cleanup.maintenance import CloudflareMaintenance  # noqa: E402
from hapsu_cleanup.report import Redactor  # noqa: E402
from hapsu_cleanup.retry import with_commit_retries  # noqa: E402
from hapsu_cleanup.store import R2Store, r2_credentials_from_token  # noqa: E402

TABLES = ("events", "identity_edges")
TABLE_WAIT_SECONDS = 480
LEASE_SECONDS = 180
EXPIRY_WAIT_SECONDS = 600
OWNER_A, OWNER_B = "live-c5-run-a", "live-c5-run-b"
EVENT_COLUMNS = ("__ingest_ts", "project_id", "event_id", "event_name", "distinct_id", "user_id", "anonymous_id")


def stream_record(table: str, now: datetime) -> dict[str, Any]:
    spec = json.loads((STREAM_SCHEMAS / f"{table}.schema.json").read_text())
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    filler = {"string": None, "json": {}, "timestamp": stamp, "int32": 1, "int64": 1, "bool": True, "float64": 1.0}
    record: dict[str, Any] = {}
    for f in spec["fields"]:
        value = filler[f["type"]]
        record[f["name"]] = f"c5-live-{f['name']}-{now.timestamp()}" if value is None and f["type"] == "string" else value
    return record


def remap(cases: list[tuple], today) -> list[tuple]:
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
    maintenance = CloudflareMaintenance(account, bucket, token)
    job_env = {
        **os.environ,
        "HAPSU_CATALOG_URI": cfg.uri,
        "HAPSU_CATALOG_WAREHOUSE": cfg.warehouse,
        "HAPSU_CATALOG_TOKEN": token,
        "HAPSU_NAMESPACE": namespace,
        "HAPSU_COMPACTION_POLL_SECONDS": "5",
        "HAPSU_GDPR_LEASE_SECONDS": str(LEASE_SECONDS),
    }

    def compaction() -> dict[str, str]:
        return {t: maintenance.get_compaction(namespace, t).state for t in TABLES}

    def job(*args: str) -> tuple[int, dict[str, Any]]:
        proc = subprocess.run([sys.executable, "-m", "hapsu_cleanup", "gdpr", *args], env=job_env,
                              capture_output=True, text=True, check=False)  # fmt: skip
        for secret in (token, account):
            if secret in proc.stdout or secret in proc.stderr:
                raise AssertionError("a secret appeared in job output")
        for identifier in (data.TARGET, data.SOLE, data.SHARED, data.OTHER):
            if identifier in proc.stdout:
                raise AssertionError("a user identifier appeared in job output")
        try:
            return proc.returncode, json.loads(proc.stdout)
        except ValueError:
            return proc.returncode, {"stdout": proc.stdout[-500:], "stderr": proc.stderr[-1500:]}

    def brief(out: dict[str, Any], *keys: str) -> dict[str, Any]:
        return {k: out.get(k) for k in ("ok", "status", "error", *keys) if k in out}

    try:
        http = httpx.Client(timeout=30.0)
        report["first_send_status"] = {t: http.post(urls[t], json=[stream_record(t, datetime.now(UTC))]).status_code for t in TABLES}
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

        today = datetime.now(UTC).date()
        event_cases, edge_cases = remap(data.EVENT_CASES, today), remap(data.EDGE_CASES, today)
        for name, rows_fn, cases in (("events", data.event_rows, event_cases), ("identity_edges", data.edge_rows, edge_cases)):
            tbl = tables[name]
            arrow = rows_fn(tbl, cases)
            for day in sorted({ts.date() for ts in arrow["__ingest_ts"].to_pylist()}):
                mask = [ts.date() == day for ts in arrow["__ingest_ts"].to_pylist()]
                with_commit_retries(lambda _n, tbl=tbl, part=arrow.filter(mask): tbl.refresh().append(part),
                                    max_attempts=5, backoff_seconds=2.0)  # fmt: skip
        ours = lambda r: str(r[1]).startswith("p")  # noqa: E731 - dataset projects p1/p2
        events_before = [r for r in all_rows(tables["events"], EVENT_COLUMNS) if ours(r)]

        key_id, secret = r2_credentials_from_token(token, account)
        store = R2Store(account, bucket, key_id, secret, prefix="hapsu-cleanup/gdpr/")
        redactor = Redactor({**cfg.redactions(), account: "<account>", secret: "<r2-secret>", key_id: "<r2-key-id>"})
        store.put(QUEUE_KEY, data.queue_doc(("live-req-1", "p1", data.TARGET)), if_none_match=True)
        queued = store.get(QUEUE_KEY)
        checks["r2_reports_its_clock"] = queued.modified_at is not None and queued.server_now is not None
        report["r2_clock_minus_local_s"] = None if queued.server_now is None else round(queued.server_now - time.time(), 1)
        before = compaction()
        report["compaction_before"] = before

        # 1. dry run leaves the queue alone
        rc, preview = job("plan", "--dry-run")
        report["dry_run"] = brief(preview, "requests", "targets", "unit_count", "bytes_to_read",
                                  "bytes_to_rewrite_at_most", "deferred_partitions")  # fmt: skip
        checks["dry_run_ok"] = rc == 0 and preview.get("status") == "would_plan" and preview.get("requests") == 1
        checks["dry_run_queue_etag_unchanged"] = store.get(QUEUE_KEY).etag == queued.etag
        checks["dry_run_wrote_no_lease_or_index"] = store.get(LEASE_KEY) is None and store.get(INDEX_KEY) is None

        # 2. two real processes race for the lease
        results: dict[str, tuple[int, dict[str, Any]]] = {}
        gate = threading.Barrier(2)

        def racer(owner: str) -> None:
            gate.wait()
            results[owner] = job("plan", "--owner", owner)

        threads = [threading.Thread(target=racer, args=(o,)) for o in (OWNER_A, OWNER_B)]
        for th in threads:
            th.start()
        for th in threads:
            th.join()
        statuses = {o: results[o][1].get("status") for o in results}
        report["race"] = statuses
        winner = next((o for o, s in statuses.items() if s == "planned"), None)
        loser = OWNER_B if winner == OWNER_A else OWNER_A
        checks["race_exactly_one_winner"] = sorted(statuses.values()) == ["lease_refused", "planned"]
        if winner is None:
            return finish(report, redactor)
        batch = results[winner][1]["batch_id"]
        units = results[winner][1]["units"]

        # 3. the winner pauses and rewrites, then dies without abort
        rc, paused = job("pause", "--batch", batch, "--owner", winner)
        rewrites = [job("rewrite", "--batch", batch, "--unit", u, "--owner", winner)[1].get("status") for u in units]
        report["winner_units"] = {"pause": paused.get("status"), "rewrite": rewrites}
        checks["compaction_disabled_by_dead_run"] = compaction() == dict.fromkeys(TABLES, "disabled")
        stalled = Lease(store, winner, ttl_seconds=LEASE_SECONDS)  # the dead run's last process
        stalled.acquire("continue", batch)

        # 4. while its lease is live, another run is refused and nothing is healed
        rc, early = job("plan", "--owner", loser)
        rc_s, status_live = job("status")
        report["while_live"] = {"plan": brief(early), "status_compaction": status_live.get("compaction"), "lease": status_live.get("lease")}
        checks["live_lease_refuses_second_run"] = early.get("status") == "lease_refused"
        checks["live_lease_heals_nothing"] = compaction() == dict.fromkeys(TABLES, "disabled")
        checks["status_says_running"] = status_live.get("compaction", {}).get("events", {}).get("assessment") == "paused_by_running_batch"

        # 5. after expiry (R2's clock) the next plan takes over and restores compaction
        waited = time.monotonic()
        while time.monotonic() - waited < EXPIRY_WAIT_SECONDS:
            info = read_lease(store)
            if info is not None and info.expired():
                break
            time.sleep(10)
        report["expiry_wait_s"] = round(time.monotonic() - waited, 1)
        rc, taken = job("plan", "--owner", loser)
        report["takeover"] = brief(taken, "batch_id", "compaction_healed", "lease_taken_over_from")
        checks["takeover_resumes_batch"] = taken.get("status") == "resumed" and taken.get("batch_id") == batch
        checks["plan_healed_compaction_on_service"] = compaction() == before
        try:
            stalled.fence()
            checks["stalled_holder_fenced"] = False
        except LeaseLost:
            checks["stalled_holder_fenced"] = True
        rc, late_commit = job("commit", "--batch", batch, "--table", "events", "--owner", winner)
        rc_a, late_abort = job("abort", "--batch", batch, "--owner", winner, "--rollback")
        report["dead_run_after_takeover"] = {"commit": brief(late_commit), "rollback_abort": brief(late_abort)}
        checks["dead_run_commit_refused"] = late_commit.get("status") == "lease_lost"
        checks["dead_run_rollback_touches_nothing"] = late_abort.get("status") == "not_owner"

        # 6. the second run finishes the batch
        steps = [job("pause", "--batch", batch, "--owner", loser)]
        steps += [job("rewrite", "--batch", batch, "--unit", u, "--owner", loser) for u in units]
        steps += [job("commit", "--batch", batch, "--table", t, "--owner", loser) for t in TABLES]
        rc_f, final = job("finalize", "--batch", batch, "--owner", loser)
        report["second_run"] = {"units_ok": all(r == 0 for r, _ in steps), "finalize": brief(final)}
        checks["second_run_finalized"] = rc_f == 0 and final.get("status") == "finalized" and all(r == 0 for r, _ in steps)
        events_after = [r for r in all_rows(tables["events"].refresh(), EVENT_COLUMNS) if ours(r)]
        deleted = {f"ev-{i:02d}" for i, c in enumerate(event_cases) if c[7]}
        checks["rows_as_expected"] = events_after == [r for r in events_before if r[2] not in deleted]
        checks["compaction_restored_at_end"] = compaction() == before
        lease_doc = read_lease(store)
        checks["lease_released"] = lease_doc is not None and lease_doc.released and lease_doc.owner == loser
        rc, noop = job("restore-compaction", "--owner", "live-c5-operator")
        checks["restore_compaction_noop"] = rc == 0 and noop.get("status") == "noop"
        rc, status_end = job("status")
        checks["status_has_no_identifiers"] = rc == 0 and "live-req-1" not in json.dumps(status_end)
        report["ok"] = all(checks.values())
        return finish(report, redactor)
    except Exception as exc:
        report["error"] = f"{type(exc).__name__}: {exc}"
        return finish(report, redactor)
    finally:
        for t in TABLES:  # never leave compaction off on the stack, whatever happened above
            try:
                maintenance.set_compaction(namespace, t, "enabled", "128")
            except Exception:
                pass


def finish(report: dict[str, Any], redactor: Redactor) -> int:
    print(json.dumps(redactor.scrub(report), indent=2, default=str))
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
