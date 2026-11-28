"""Live check of the TTL job against a real Basin Catalog.

Run it only inside a disposable stack (it needs the HTTP stream endpoints):

    set -a; . ./.env; set +a
    uv run --script poc/lib/provision/provision.py run --task c1 --http-ingest -- \
      uv run --project apps/cleanup/container --frozen python apps/cleanup/container/live/verify_ttl.py

Steps: send one row per stream so Pipelines creates both tables (~2 minutes), keep sending
a row every 20 s so Pipelines keeps committing to today's partition, append tiny backdated
rows with PyIceberg on both sides of the cutoff, then run the job as the container would
(`python -m hapsu_cleanup ttl`): dry run, real run, second run. Verify with PyIceberg.
Prints one JSON report; the token, account ID and catalog URI are redacted.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from pyiceberg.catalog.rest import RestCatalog
from pyiceberg.conversions import from_bytes
from pyiceberg.exceptions import NoSuchTableError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))
from support import STREAM_SCHEMAS, append_days, rows_per_day  # noqa: E402

from hapsu_cleanup.config import CatalogConfig  # noqa: E402
from hapsu_cleanup.report import Redactor  # noqa: E402
from hapsu_cleanup.retry import with_commit_retries  # noqa: E402

TABLES = ("events", "identity_edges")
RETENTION = 365
TABLE_WAIT_SECONDS = 480
HEARTBEAT_SECONDS = 20


def stream_record(table: str, now: datetime) -> dict[str, Any]:
    """A schema-valid row built from the generated stream schema."""
    spec = json.loads((STREAM_SCHEMAS / f"{table}.schema.json").read_text())
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    filler = {"string": None, "json": {}, "timestamp": stamp, "int32": 1, "int64": 1, "bool": True, "float64": 1.0}
    record: dict[str, Any] = {}
    for f in spec["fields"]:
        value = filler[f["type"]]
        record[f["name"]] = f"c1-live-{f['name']}" if value is None and f["type"] == "string" else value
    return record


def main() -> int:
    token = os.environ["CF_API_TOKEN"]
    cfg = CatalogConfig(
        "rest", os.environ["HAPSU_STACK_CATALOG_URI"], os.environ["HAPSU_STACK_WAREHOUSE"], token
    )
    redactions = cfg.redactions()
    if account := os.environ.get("CF_ACCOUNT_ID"):
        redactions[account] = "<account>"
    redactor = Redactor(redactions)
    namespace = os.environ["HAPSU_STACK_NAMESPACE"]
    state = json.loads(Path(os.environ["HAPSU_STACK_STATE_FILE"]).read_text())
    urls: dict[str, str] = state["stream_http_urls"]
    report: dict[str, Any] = {"ok": False, "checks": {}}
    checks = report["checks"]
    http = httpx.Client(timeout=30.0)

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

    try:
        report["first_send_status"] = {t: send(t) for t in TABLES}
        threading.Thread(target=heartbeat, daemon=True).start()

        catalog = RestCatalog(name="hapsu", uri=cfg.uri, warehouse=cfg.warehouse, token=token)
        t0 = time.monotonic()
        tables = {}
        while len(tables) < len(TABLES) and time.monotonic() - t0 < TABLE_WAIT_SECONDS:
            for t in TABLES:
                if t in tables:
                    continue
                try:
                    tbl = catalog.load_table((namespace, t))
                except NoSuchTableError:
                    continue
                if tbl.current_snapshot() is not None:
                    tables[t] = tbl
            if len(tables) < len(TABLES):
                time.sleep(10)
        report["tables_visible_after_s"] = round(time.monotonic() - t0, 1)
        if len(tables) < len(TABLES):
            report["error"] = f"tables not created by Pipelines within {TABLE_WAIT_SECONDS}s: have {sorted(tables)}"
            return finish(report, redactor)

        # What Pipelines actually writes: partition spec, __ingest_ts type, file statistics.
        for t, tbl in tables.items():
            field = tbl.schema().find_field("__ingest_ts")
            entry = next(
                e
                for m in tbl.current_snapshot().manifests(tbl.io)
                for e in m.fetch_manifest_entry(tbl.io, discard_deleted=True)
            )
            df = entry.data_file
            upper = (df.upper_bounds or {}).get(field.field_id)
            report.setdefault("pipelines_table", {})[t] = {
                "format_version": tbl.metadata.format_version,
                "partition_spec": str(tbl.spec()),
                "ingest_ts_type": str(field.field_type),
                "file_has_ingest_ts_bounds": upper is not None,
                "file_has_null_counts": field.field_id in (df.null_value_counts or {}),
                "file_ingest_ts_upper": str(from_bytes(field.field_type, upper)) if upper is not None else None,
            }

        as_of = datetime.now(UTC).date()
        cutoff = as_of - timedelta(days=RETENTION)
        old, before, recent = cutoff - timedelta(days=30), cutoff - timedelta(days=1), as_of - timedelta(days=5)
        seeded = {old: 3, before: 2, cutoff: 2, recent: 1}
        for t, tbl in tables.items():
            for day, n in seeded.items():
                with_commit_retries(
                    lambda _n, tbl=tbl, day=day, n=n: append_days(tbl.refresh(), {day: n}, f"c1-live-{t}"),
                    max_attempts=5,
                    backoff_seconds=2.0,
                )
        report["seeded_rows_per_table"] = {d.isoformat(): n for d, n in seeded.items()}
        report["as_of"], report["cutoff_day"] = as_of.isoformat(), cutoff.isoformat()

        job_env = {
            **os.environ,
            "HAPSU_CATALOG_URI": cfg.uri,
            "HAPSU_CATALOG_WAREHOUSE": cfg.warehouse,
            "HAPSU_CATALOG_TOKEN": token,
            "HAPSU_NAMESPACE": namespace,
        }

        def job(*flags: str) -> tuple[int, dict[str, Any], float]:
            start = time.monotonic()
            proc = subprocess.run(
                [sys.executable, "-m", "hapsu_cleanup", "ttl", "--as-of", as_of.isoformat(), *flags],
                env=job_env,
                capture_output=True,
                text=True,
                check=False,
            )
            elapsed = round(time.monotonic() - start, 2)
            if token in proc.stdout or token in proc.stderr:
                raise AssertionError("token appeared in job output")
            return proc.returncode, json.loads(proc.stdout), elapsed

        def job_snapshots(tbl: Any) -> list[Any]:
            tbl.refresh()
            return [s for s in tbl.metadata.snapshots if s.summary and "hapsu.cleanup.job" in s.summary.additional_properties]

        rc, dry, secs = job("--dry-run")
        report["dry_run"] = {"exit": rc, "seconds": secs, "tables": dry["tables"]}
        expected_days = [old.isoformat(), before.isoformat()]
        checks["dry_run_lists_only_old_partitions"] = rc == 0 and all(
            [p["day"] for p in r["partitions"]] == expected_days and r["rows"] == 5 for r in dry["tables"]
        )
        checks["dry_run_committed_nothing"] = all(
            not job_snapshots(tbl) and min(rows_per_day(tbl)) == old for tbl in tables.values()
        )

        heads_before_run = {t: tbl.refresh().current_snapshot().snapshot_id for t, tbl in tables.items()}
        run_start_ms = int(time.time() * 1000)
        rc, real, secs = job()
        run_end_ms = int(time.time() * 1000)
        report["run"] = {"exit": rc, "seconds": secs, "job_duration_ms": real.get("duration_ms"), "tables": real["tables"]}
        checks["run_dropped_both_tables"] = rc == 0 and all(r["status"] == "dropped" for r in real["tables"])
        checks["summary_metadata_only"] = all(
            r.get("snapshot", {}).get("summary", {}).get("operation") == "delete"
            and r["snapshot"]["summary"].get("added-data-files", "0") == "0"
            and r["snapshot"]["summary"].get("deleted-records") == "5"
            for r in real["tables"]
        )

        after = {}
        for t, tbl in tables.items():
            counts = rows_per_day(tbl)
            after[t] = {d.isoformat(): n for d, n in counts.items()}
            ours = job_snapshots(tbl)
            report.setdefault("concurrency", {})[t] = {
                "job_snapshots": len(ours),
                "head_moved_before_commit": bool(ours) and ours[0].parent_snapshot_id != heads_before_run[t],
                "other_commits_during_run": sum(
                    1
                    for s in tbl.metadata.snapshots
                    if run_start_ms <= s.timestamp_ms <= run_end_ms and s not in ours
                ),
            }
        report["rows_per_day_after"] = after
        checks["old_partitions_gone"] = all(min(date.fromisoformat(d) for d in a) >= cutoff for a in after.values())
        checks["cutoff_day_kept"] = all(a.get(cutoff.isoformat()) == 2 for a in after.values())
        checks["recent_rows_kept"] = all(
            a.get(recent.isoformat()) == 1 and a.get(as_of.isoformat(), 0) >= 1 for a in after.values()
        )

        rc, again, secs = job()
        report["second_run"] = {"exit": rc, "seconds": secs, "statuses": [r["status"] for r in again["tables"]]}
        checks["second_run_noop"] = rc == 0 and all(r["status"] == "noop" for r in again["tables"])

        report["heartbeats_sent"] = sent
        report["ok"] = all(checks.values())
        return finish(report, redactor)
    except Exception as exc:
        report["error"] = f"{type(exc).__name__}: {exc}"
        return finish(report, redactor)
    finally:
        stop.set()


def finish(report: dict[str, Any], redactor: Redactor) -> int:
    print(json.dumps(redactor.scrub(report), indent=2, default=str))
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
