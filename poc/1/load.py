#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "boto3>=1.34.0",
#   "httpx>=0.27.0",
#   "pyiceberg[pyarrow,s3fs,pyiceberg-core]==0.10.0",
# ]
# ///
"""PoC 1 step 2: load generator output into the Pipelines-created tables.

For each day(__ingest_ts) directory of the generator output, the day's files (the main file
plus any `carry-from-*` late duplicates) are merged into one Parquet file sorted by
__ingest_ts, written with the table's own Iceberg field IDs (as Pipelines' parquet-rs writer
does), uploaded with the R2 S3 API to `<table location>/data/<uuid>.parquet` (Pipelines' path
layout), and registered with an Iceberg fast-append commit, one commit per month.

Why not `add_files`: PyIceberg refuses files that carry field IDs and would fall back to a
name mapping, which the Pipelines files do not use. Why not `append`: it re-encodes on one
thread per file and uploads through its own FileIO; uploading pre-written files in parallel is
faster from this machine (measured ~50 MB/s) and keeps full control of file and row-group size.

One file per day is close to what Basin Catalog compaction (target 128 MB) produces for a day
of this volume (~90 MB per day at 100M rows over 184 days).

  uv run --script poc/1/load.py --data DIR [--table events] [--create]
      --table      target table name for DIR/events (identity_edges always goes to identity_edges
                   unless --events-only)
      --create     create --table with the events schema and partition spec first (used for the
                   context-vs-properties comparison tables)

Progress is kept in results/load_<table>.json, so a rerun skips days already committed.
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import sys
import tempfile
import time
import uuid
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from boto3.s3.transfer import TransferConfig
from pyiceberg.exceptions import CommitFailedException
from pyiceberg.io.pyarrow import (
    compute_statistics_plan,
    data_file_statistics_from_parquet_metadata,
    parquet_path_to_id_mapping,
)
from pyiceberg.manifest import DataFile, DataFileContent, FileFormat

sys.path.insert(0, os.path.dirname(__file__))
from lib import NAMESPACE, RESULTS_DIR, catalog, redact, s3_client, stack_state, write_json  # noqa: E402

# parquet-rs (Pipelines' writer, "parquet-rs version 58.4.0") defaults: 1Mi rows per row group,
# ZSTD, dictionary encoding, column statistics.
ROW_GROUP_ROWS = 1024 * 1024
TRANSFER = TransferConfig(multipart_threshold=16 << 20, multipart_chunksize=16 << 20, max_concurrency=8)


def day_dirs(root: Path) -> dict[str, list[Path]]:
    out: dict[str, list[Path]] = {}
    if not root.exists():
        return out
    for d in sorted(root.iterdir()):
        if d.is_dir() and d.name.startswith("__ingest_ts_day="):
            out[d.name.split("=", 1)[1]] = sorted(d.glob("*.parquet"))
    return out


def build_file(paths: list[Path], arrow_schema: pa.Schema, out: Path) -> int:
    t = pa.concat_tables([pq.read_table(p) for p in paths])
    t = t.take(pc.sort_indices(t, sort_keys=[("__ingest_ts", "ascending")]))
    t = t.select(arrow_schema.names).cast(arrow_schema)
    pq.write_table(
        t, out, row_group_size=ROW_GROUP_ROWS, compression="zstd", use_dictionary=True,
        write_statistics=True,
    )  # fmt: skip
    return len(t)


def data_file(tbl, local: Path, uri: str) -> DataFile:
    md = tbl.metadata
    meta = pq.read_metadata(local)
    schema = md.schema()
    stats = data_file_statistics_from_parquet_metadata(
        parquet_metadata=meta,
        stats_columns=compute_statistics_plan(schema, md.properties),
        parquet_column_mapping=parquet_path_to_id_mapping(schema),
    )
    return DataFile.from_args(
        content=DataFileContent.DATA,
        file_path=uri,
        file_format=FileFormat.PARQUET,
        partition=stats.partition(md.spec(), schema),
        file_size_in_bytes=local.stat().st_size,
        sort_order_id=None,
        spec_id=md.default_spec_id,
        equality_ids=None,
        key_metadata=None,
        **stats.to_serialized_dict(),
    )


def commit(cat, name: str, files: list[DataFile], label: str) -> float:
    for attempt in range(8):
        tbl = cat.load_table((NAMESPACE, name))
        t0 = time.monotonic()
        try:
            with tbl.transaction() as tx:
                with tx.update_snapshot(snapshot_properties={"hapsu.poc1.load": label}).fast_append() as fa:
                    for f in files:
                        fa.append_data_file(f)
            return time.monotonic() - t0
        except CommitFailedException as exc:  # Pipelines or compaction committed meanwhile
            print(f"  commit conflict on {name} ({label}), retry {attempt + 1}: {str(exc)[:120]}")
            time.sleep(2 + attempt * 3)
    raise SystemExit(f"could not commit {label} to {name}")


def load_table(cat, s3, state, src: Path, name: str, workers: int, tmp: Path) -> dict[str, Any]:
    progress_path = RESULTS_DIR / f"load_{name}.json"
    progress: dict[str, Any] = {"days": {}, "commits": []}
    if progress_path.exists():
        import json

        progress = json.loads(progress_path.read_text())
    days = day_dirs(src)
    todo = {d: p for d, p in days.items() if d not in progress["days"]}
    print(f"{name}: {len(days)} days in {src}, {len(todo)} to load")
    if not todo:
        return progress
    tbl = cat.load_table((NAMESPACE, name))
    arrow_schema = tbl.schema().as_arrow()
    loc = tbl.location()
    bucket = state["bucket"]
    key_prefix = loc.split(f"s3://{bucket}/", 1)[1].rstrip("/") + "/data/"

    def one(day: str) -> tuple[str, dict[str, Any], DataFile]:
        local = tmp / f"{name}-{day}.parquet"
        t0 = time.monotonic()
        rows = build_file(todo[day], arrow_schema, local)
        t1 = time.monotonic()
        key = f"{key_prefix}{uuid.uuid4()}.parquet"
        s3.upload_file(str(local), bucket, key, Config=TRANSFER)
        t2 = time.monotonic()
        df = data_file(tbl, local, f"s3://{bucket}/{key}")
        meta = pq.read_metadata(local)
        info = {
            "rows": rows, "bytes": local.stat().st_size, "row_groups": meta.num_row_groups,
            "source_files": len(todo[day]), "key": key, "encode_s": round(t1 - t0, 2),
            "upload_s": round(t2 - t1, 2),
        }  # fmt: skip
        local.unlink()
        return day, info, df

    by_month: dict[str, list[str]] = defaultdict(list)
    for d in sorted(todo):
        by_month[d[:7]].append(d)
    started = time.monotonic()
    uploaded = 0
    with ThreadPoolExecutor(workers) as ex:
        for month, mdays in sorted(by_month.items()):
            results = list(ex.map(one, mdays))
            files = [df for _, _, df in results]
            secs = commit(cat, name, files, f"{name}:{month}")
            for day, info, _ in results:
                progress["days"][day] = info
                uploaded += info["bytes"]
            mrows = sum(i["rows"] for _, i, _ in results)
            mbytes = sum(i["bytes"] for _, i, _ in results)
            progress["commits"].append(
                {"month": month, "files": len(files), "rows": mrows, "bytes": mbytes, "commit_s": round(secs, 2)}
            )
            write_json(progress_path.name, progress)
            el = time.monotonic() - started
            print(
                f"  {name} {month}: {len(files)} files, {mrows:,} rows, {mbytes / 1e9:.2f} GB, "
                f"commit {secs:.1f}s; total {uploaded / 1e9:.2f} GB in {el:.0f}s ({uploaded / 1e6 / el:.1f} MB/s)"
            )
    progress["elapsed_s"] = round(progress.get("elapsed_s", 0) + time.monotonic() - started, 1)
    write_json(progress_path.name, progress)
    return progress


def create_like_events(cat, name: str) -> None:
    have = {n for (_, n) in cat.list_tables(NAMESPACE)}
    if name in have:
        print(f"{name} exists")
        return
    src = cat.load_table((NAMESPACE, "events"))
    cat.create_table((NAMESPACE, name), schema=src.schema(), partition_spec=src.spec())
    print(f"created {NAMESPACE}.{name} with the events schema and spec")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--table", default="events")
    ap.add_argument("--create", action="store_true")
    ap.add_argument("--events-only", action="store_true")
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--tmp", default=None, help="scratch dir for rewritten files")
    args = ap.parse_args()
    state = stack_state()
    cat = catalog(state)
    s3 = s3_client(state)
    root = Path(args.data)
    tmp = Path(args.tmp or tempfile.mkdtemp(prefix="poc1-load-", dir=root.parent))
    tmp.mkdir(parents=True, exist_ok=True)
    try:
        if args.create:
            create_like_events(cat, args.table)
        load_table(cat, s3, state, root / "events", args.table, args.workers, tmp)
        if not args.events_only:
            load_table(cat, s3, state, root / "identity_edges", "identity_edges", args.workers, tmp)
    except Exception as exc:
        print(redact(f"load failed: {exc!r}", state), file=sys.stderr)
        raise
    print(f"done at {dt.datetime.now(dt.UTC).isoformat()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
