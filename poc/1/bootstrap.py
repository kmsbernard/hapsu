#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "boto3>=1.34.0",
#   "httpx>=0.27.0",
#   "pyiceberg[pyarrow,s3fs,pyiceberg-core]==0.10.0",
# ]
# ///
"""PoC 1 step 1: let Pipelines create both tables, then record what it created.

Sends one schema-valid row to each stream's HTTP endpoint (project BOOTSTRAP_PROJECT, so the
ground-truth queries on project 'hapsu-poc' never see it), waits until both rows are visible
through the catalog, then writes results/pipelines_layout.json: schema with field IDs,
partition spec, sort order, table properties, and the footer of every data file Pipelines wrote
(row groups, compression, statistics present).

  uv run --script poc/1/bootstrap.py [--no-send]
"""

from __future__ import annotations

import argparse
import datetime as dt
import sys
import time
import uuid
from typing import Any

import httpx
import pyarrow.parquet as pq

sys.path.insert(0, __import__("os").path.dirname(__file__))
from lib import BOOTSTRAP_PROJECT, NAMESPACE, catalog, redact, s3_client, stack_state, write_json  # noqa: E402


def iso(t: dt.datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def rows() -> dict[str, dict[str, Any]]:
    now = dt.datetime.now(dt.UTC)
    eid = f"bootstrap-{uuid.uuid4()}"
    event = {
        "project_id": BOOTSTRAP_PROJECT, "event_id": eid, "received_at": iso(now),
        "occurred_at": iso(now), "original_at": None, "sent_at": None, "time_basis": "received",
        "event_kind": "track", "event_name": "bootstrap", "view_name": None,
        "distinct_id": "bootstrap-user", "distinct_id_kind": "user", "user_id": "bootstrap-user",
        "anonymous_id": None, "session_id": None, "platform": "server", "os_name": None,
        "os_version": None, "app_version": None, "country_code": None,
        "properties": {"category": "electronics", "revenue": 1.5}, "traits": None, "context": {},
        "source_protocol": "segment", "sdk_name": None, "sdk_version": None,
        "normalization_version": 1,
    }  # fmt: skip
    edge = {
        "project_id": BOOTSTRAP_PROJECT, "from_id": "bootstrap-anon", "to_id": "bootstrap-user",
        "received_at": iso(now), "occurred_at": iso(now), "event_id": eid, "edge_type": "identify",
        "source_protocol": "segment", "normalization_version": 1,
    }  # fmt: skip
    return {"events": event, "identity_edges": edge}


def file_footer(s3, bucket: str, path: str) -> dict[str, Any]:
    key = path.split(f"{bucket}/", 1)[1] if f"{bucket}/" in path else path
    obj = s3.get_object(Bucket=bucket, Key=key)
    body = obj["Body"].read()
    import io

    meta = pq.ParquetFile(io.BytesIO(body)).metadata
    rg = meta.row_group(0) if meta.num_row_groups else None
    cols = []
    if rg is not None:
        for i in range(rg.num_columns):
            c = rg.column(i)
            cols.append({
                "path": c.path_in_schema, "compression": c.compression,
                "encodings": list(c.encodings), "has_statistics": c.is_stats_set,
                "has_min_max": bool(c.statistics and c.statistics.has_min_max),
                "physical_type": c.physical_type,
            })  # fmt: skip
    arrow_schema = pq.ParquetFile(io.BytesIO(body)).schema_arrow
    return {
        "key": key, "bytes": len(body), "created_by": meta.created_by,
        "format_version": meta.format_version, "num_rows": meta.num_rows,
        "num_row_groups": meta.num_row_groups,
        "field_ids": {f.name: (f.metadata or {}).get(b"PARQUET:field_id", b"").decode()
                      for f in arrow_schema},
        "arrow_types": {f.name: str(f.type) for f in arrow_schema},
        "columns": cols,
    }  # fmt: skip


def describe_table(cat, s3, bucket: str, name: str) -> dict[str, Any]:
    t = cat.load_table((NAMESPACE, name))
    files = []
    for task in t.scan().plan_files():
        df = task.file
        files.append({
            "path": df.file_path, "record_count": df.record_count,
            "file_size_in_bytes": df.file_size_in_bytes, "partition": str(df.partition),
            "has_bounds": bool(df.lower_bounds), "has_value_counts": bool(df.value_counts),
            "has_null_counts": bool(df.null_value_counts), "split_offsets": df.split_offsets,
        })  # fmt: skip
    return {
        "location": t.location(),
        "format_version": t.metadata.format_version,
        "schema": [
            {"id": f.field_id, "name": f.name, "type": str(f.field_type), "required": f.required}
            for f in t.schema().fields
        ],
        "partition_spec": str(t.spec()),
        "partition_fields": [
            {"source_id": p.source_id, "field_id": p.field_id, "name": p.name,
             "transform": str(p.transform)} for p in t.spec().fields
        ],  # fmt: skip
        "sort_order": str(t.sort_order()),
        "properties": dict(t.properties),
        "snapshots": len(t.metadata.snapshots),
        "data_files": files,
        "footers": [file_footer(s3, bucket, f["path"]) for f in files[:3]],
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-send", action="store_true")
    ap.add_argument("--wait", type=int, default=420)
    args = ap.parse_args()
    state = stack_state()
    cat = catalog(state)
    s3 = s3_client(state)
    sent: dict[str, Any] = {}
    if not args.no_send:
        for table, row in rows().items():
            r = httpx.post(state["stream_http_urls"][table], json=[row], timeout=30)
            sent[table] = {"status": r.status_code, "body": r.text[:200]}
            print(f"send {table}: {r.status_code} {r.text[:120]}")
    started = time.monotonic()
    while True:
        try:
            have = {n for (_, n) in cat.list_tables(NAMESPACE)}
        except Exception as exc:  # namespace may not exist yet
            have = set()
            err = redact(str(exc), state)[:120]
            print(f"t+{time.monotonic() - started:.0f}s waiting ({err})")
        ready = {"events", "identity_edges"} <= have and all(
            any(True for _ in cat.load_table((NAMESPACE, n)).scan().plan_files())
            for n in ("events", "identity_edges")
        )
        if ready:
            break
        if time.monotonic() - started > args.wait:
            print("timed out waiting for Pipelines to create both tables", file=sys.stderr)
            return 1
        print(f"t+{time.monotonic() - started:.0f}s tables={sorted(have)}")
        time.sleep(15)
    visible_s = round(time.monotonic() - started, 1)
    layout = {
        "visible_after_s": visible_s,
        "sent": sent,
        "tables": {n: describe_table(cat, s3, state["bucket"], n) for n in ("events", "identity_edges")},
    }
    path = write_json("pipelines_layout.json", layout)
    print(f"tables visible after {visible_s}s; wrote {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
