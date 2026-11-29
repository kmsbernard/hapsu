"""Cloudflare API, Workflows, R2 objects and Iceberg metadata, as the harness reads them."""

from __future__ import annotations

import json
import re
import time
from collections import defaultdict
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx
from pyiceberg.catalog.rest import RestCatalog
from pyiceberg.exceptions import NoSuchTableError
from pyiceberg.table import Table

from harness.env import (
    NAMESPACE,
    HarnessError,
    account_id,
    catalog_uri,
    log,
    token,
    warehouse,
)

API = "https://api.cloudflare.com/client/v4"
EPOCH = date(1970, 1, 1)


def api(method: str, path: str, body: Any = None, *, params: dict | None = None, retries: int = 4) -> Any:
    url = f"{API}/accounts/{account_id()}{path}"
    for attempt in range(retries + 1):
        try:
            r = httpx.request(method, url, json=body, params=params, timeout=60,
                              headers={"Authorization": f"Bearer {token()}"})  # fmt: skip
        except httpx.HTTPError as exc:
            if attempt == retries:
                raise HarnessError(f"{method} {path}: {type(exc).__name__}") from None
            time.sleep(2 + attempt * 3)
            continue
        if r.status_code >= 500 or r.status_code == 429:
            if attempt < retries:
                time.sleep(2 + attempt * 3)
                continue
        try:
            payload = r.json()
        except ValueError:
            payload = {}
        if r.status_code >= 300 or not payload.get("success", False):
            errors = "; ".join(str(e.get("message")) for e in payload.get("errors") or [] if isinstance(e, dict))
            raise HarnessError(f"{method} {path}: HTTP {r.status_code} {errors[:300]}")
        return payload.get("result")
    raise AssertionError("unreachable")


# ---------------------------------------------------------------- Workflows


def trigger_workflow(workflow: str, params: dict[str, Any], instance_id: str) -> str:
    """Same call as `wrangler workflows trigger <workflow> '<params>' --id <id>`."""
    result = api("POST", f"/workflows/{workflow}/instances", {"instance_id": instance_id, "params": params})
    return result.get("id", instance_id)


def get_instance(workflow: str, instance_id: str) -> dict[str, Any]:
    """Same call as `wrangler workflows instances describe <workflow> <id> --json`."""
    return api("GET", f"/workflows/{workflow}/instances/{instance_id}")


TERMINAL = {"complete", "errored", "terminated"}


def wait_instance(workflow: str, instance_id: str, *, timeout_s: float, poll_s: float = 20, on_poll=None) -> dict[str, Any]:
    start = time.monotonic()
    last = ""
    while True:
        inst = get_instance(workflow, instance_id)
        status = inst.get("status", "")
        steps = [s for s in inst.get("steps") or [] if s.get("type") == "step"]
        done = sum(1 for s in steps if s.get("success") is not None)
        line = f"{workflow} {instance_id}: {status}, {done}/{len(steps)} steps finished"
        if line != last:
            log(line)
            last = line
        if on_poll is not None:
            on_poll(inst)
        if status in TERMINAL:
            return inst
        if time.monotonic() - start > timeout_s:
            raise HarnessError(f"{workflow} {instance_id} still {status} after {timeout_s:.0f}s")
        time.sleep(poll_s)


def _ms(v: Any) -> float | None:
    if v in (None, ""):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    return datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp() * 1000


_FIELDS = {"durationMs": r'"durationMs":(\d+)', "reusedContainer": r'"reusedContainer":(true|false)',
           "attempt": r'"attempt":(\d+)'}  # fmt: skip
_REPORT_FIELDS = ("status", "commit_ms", "attempts", "snap_changed", "head_moved_during_commit", "batch_id", "duration_ms")


def _step_output(raw: Any) -> dict[str, Any]:
    """Step output as a dict. The API returns it as a JSON string and cuts long ones
    ("...[truncated output]"); then the scalar fields are recovered with patterns."""
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str):
        return {}
    try:
        out = json.loads(raw)
        return out if isinstance(out, dict) else {}
    except ValueError:
        pass
    out: dict[str, Any] = {"truncated": True}
    for key, pat in _FIELDS.items():
        if m := re.search(pat, raw):
            out[key] = json.loads(m.group(1))
    report: dict[str, Any] = {}
    for key in _REPORT_FIELDS:
        if m := re.search(rf'"{key}":("[^"]*"|-?[\d.]+|true|false|null)', raw):
            report[key] = json.loads(m.group(1))
    out["report"] = report
    return out


def step_rows(inst: dict[str, Any]) -> list[dict[str, Any]]:
    """One row per step: wall time, exec time inside the container, attempts, reuse."""
    rows = []
    for s in inst.get("steps") or []:
        if s.get("type") != "step":
            continue
        start, end = _ms(s.get("start")), _ms(s.get("end"))
        out = _step_output(s.get("output"))
        attempts = s.get("attempts") or []
        rows.append({
            # Workflows appends a per-name counter to the step name ("ttl-1"); strip it
            "name": re.sub(r"-\d+$", "", str(s.get("name") or "")),
            "success": s.get("success"),
            "start_ms": start,
            "end_ms": end,
            "wall_ms": (end - start) if start and end else None,
            "exec_ms": out.get("durationMs"),
            "reused_container": out.get("reusedContainer"),
            "attempts": len(attempts),
            "errors": [f"{(a.get('error') or {}).get('name')}: {str((a.get('error') or {}).get('message'))[:200]}"
                       for a in attempts if a.get("error")],
            "report": out.get("report"),
        })  # fmt: skip
    return rows


# ---------------------------------------------------------------- catalog and R2


def catalog(bucket: str) -> RestCatalog:
    # The local macOS Arrow/AWS default can time out an R2 connection in ~3 s.
    # These are harness FileIO timeouts, not Workflow or product commit policies.
    return RestCatalog(name="poc3", uri=catalog_uri(bucket), warehouse=warehouse(bucket), token=token(),
                       **{"s3.connect-timeout": "30", "s3.request-timeout": "120"})


def load(cat: RestCatalog, table: str) -> Table | None:
    try:
        return cat.load_table((NAMESPACE, table))
    except NoSuchTableError:
        return None


def s3_client():
    import boto3
    from botocore.config import Config
    from hapsu_cleanup.store import r2_credentials_from_token

    key_id, secret = r2_credentials_from_token(token(), account_id())
    from harness.env import redactor

    redactor.add(secret, "<r2-secret>")
    redactor.add(key_id, "<r2-key-id>")
    return boto3.client(
        "s3", endpoint_url=f"https://{account_id()}.r2.cloudflarestorage.com", aws_access_key_id=key_id,
        aws_secret_access_key=secret, region_name="auto",
        config=Config(max_pool_connections=32, retries={"max_attempts": 8, "mode": "adaptive"}),
    )  # fmt: skip


def table_prefix(tbl: Table, bucket: str) -> str:
    return tbl.location().split(f"s3://{bucket}/", 1)[1].rstrip("/") + "/"


def list_objects(s3, bucket: str, prefix: str) -> dict[str, dict[str, Any]]:
    """Every object under `prefix`: key -> size, last modified (ISO)."""
    out: dict[str, dict[str, Any]] = {}
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
        for o in page.get("Contents", []):
            out[o["Key"]] = {"size": o["Size"], "modified": o["LastModified"].astimezone(UTC).isoformat()}
    return out


def key_of(path: str, bucket: str) -> str:
    return path.split(f"s3://{bucket}/", 1)[1] if path.startswith("s3://") else path


def day_of(df, pos: int) -> str:
    return (EPOCH + timedelta(days=df.partition[pos])).isoformat()


def _day_pos(tbl: Table) -> int:
    src = tbl.schema().find_field("__ingest_ts").field_id
    for i, pf in enumerate(tbl.metadata.spec().fields):
        if pf.source_id == src:
            return i
    raise HarnessError(f"{tbl.name()} has no __ingest_ts partition")


def live_files(tbl: Table) -> dict[str, dict[str, Any]]:
    """Data files of the current snapshot: path -> day, records, bytes, snapshot_id."""
    snap = tbl.current_snapshot()
    if snap is None:
        return {}
    pos = _day_pos(tbl)
    out = {}
    for m in snap.manifests(tbl.io):
        for e in m.fetch_manifest_entry(tbl.io, discard_deleted=True):
            df = e.data_file
            out[df.file_path] = {
                "day": day_of(df, pos), "records": df.record_count, "bytes": df.file_size_in_bytes,
                "snapshot_id": e.snapshot_id,
            }  # fmt: skip
    return out


def referenced_by_any_snapshot(tbl: Table) -> set[str]:
    """Every data file some snapshot in the current metadata still references."""
    seen_manifests: set[str] = set()
    paths: set[str] = set()
    for snap in tbl.metadata.snapshots:
        for m in snap.manifests(tbl.io):
            if m.manifest_path in seen_manifests:
                continue
            seen_manifests.add(m.manifest_path)
            for e in m.fetch_manifest_entry(tbl.io, discard_deleted=True):
                paths.add(e.data_file.file_path)
    return paths


def layout(tbl: Table) -> dict[str, Any]:
    """Per-partition file count, rows and bytes of the current snapshot (free: metadata only)."""
    days: dict[str, dict[str, int]] = defaultdict(lambda: {"files": 0, "records": 0, "bytes": 0})
    for f in live_files(tbl).values():
        d = days[f["day"]]
        d["files"] += 1
        d["records"] += f["records"]
        d["bytes"] += f["bytes"]
    snap = tbl.current_snapshot()
    return {
        "snapshot_id": snap.snapshot_id if snap else None,
        "snapshots": len(tbl.metadata.snapshots),
        "files": sum(d["files"] for d in days.values()),
        "records": sum(d["records"] for d in days.values()),
        "bytes": sum(d["bytes"] for d in days.values()),
        "days": dict(sorted(days.items())),
    }


def snapshots(tbl: Table) -> list[dict[str, Any]]:
    out = []
    for s in tbl.metadata.snapshots:
        props = s.summary.additional_properties if s.summary else {}
        out.append({
            "id": s.snapshot_id, "parent": s.parent_snapshot_id, "ts_ms": s.timestamp_ms,
            "operation": s.summary.operation.value if s.summary else None,
            "job": props.get("hapsu.cleanup.job"), "batch": props.get("hapsu.cleanup.gdpr-batch"),
            "loader": props.get("hapsu.poc3.load"),
            "added_files": int(props.get("added-data-files", 0) or 0),
            "deleted_files": int(props.get("deleted-data-files", 0) or 0),
        })  # fmt: skip
    return sorted(out, key=lambda s: s["ts_ms"])


def compaction(bucket: str, table: str) -> dict[str, Any]:
    from hapsu_cleanup.maintenance import CloudflareMaintenance

    return CloudflareMaintenance(account_id(), bucket, token()).get_compaction(NAMESPACE, table).as_dict()


def set_compaction_enabled(bucket: str, table: str) -> None:
    from hapsu_cleanup.maintenance import CloudflareMaintenance

    CloudflareMaintenance(account_id(), bucket, token()).set_compaction(NAMESPACE, table, "enabled", "128")
