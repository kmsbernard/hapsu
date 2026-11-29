#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "boto3>=1.34.0",
#   "httpx>=0.27.0",
#   "pyiceberg[pyarrow,s3fs,pyiceberg-core]==0.10.0",
# ]
# ///
"""PoC 1: describe what is loaded, from the catalog only (no data scan, no Basin SQL cost).

For each table: snapshots, manifests, data files per partition (count, size min/median/max),
total bytes, and per-column compressed sizes from the manifests' column_sizes. Writes
results/loaded_layout.json. Also computes the comparison tables' expected filter count when
--ctx-data is given (DuckDB is not needed: pyarrow reads the local files).

  uv run --script poc/1/layout.py [--ctx-data DIR_WITH_ctx_after]
"""

from __future__ import annotations

import argparse
import os
import statistics
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
from lib import NAMESPACE, catalog, stack_state, write_json  # noqa: E402


def describe(cat, name: str) -> dict:
    t = cat.load_table((NAMESPACE, name))
    schema = t.schema()
    names = {f.field_id: f.name for f in schema.fields}
    per_part: dict[str, list[int]] = defaultdict(list)
    col_bytes: dict[str, int] = defaultdict(int)
    rows = 0
    files = 0
    for task in t.scan().plan_files():
        df = task.file
        files += 1
        rows += df.record_count
        per_part[str(df.partition[0])].append(df.file_size_in_bytes)
        for fid, size in (df.column_sizes or {}).items():
            col_bytes[names.get(fid, str(fid))] += size
    sizes = [s for v in per_part.values() for s in v]
    snap = t.current_snapshot()
    manifests = snap.manifests(t.io) if snap else []
    counts = [len(v) for v in per_part.values()]
    return {
        "rows": rows,
        "data_files": files,
        "partitions": len(per_part),
        "files_per_partition": {"min": min(counts), "max": max(counts)} if counts else None,
        "file_bytes": {
            "total": sum(sizes),
            "min": min(sizes) if sizes else None,
            "median": int(statistics.median(sizes)) if sizes else None,
            "max": max(sizes) if sizes else None,
        },
        "snapshots": len(t.metadata.snapshots),
        "manifests": len(manifests),
        "properties": dict(t.properties),
        "column_bytes": dict(sorted(col_bytes.items(), key=lambda kv: -kv[1])),
    }


def ctx_truth(root: Path) -> dict:
    import pyarrow.compute as pc
    import pyarrow.dataset as ds

    d = ds.dataset([str(p) for p in sorted((root / "events").glob("*/*.parquet"))], format="parquet")
    t = d.to_table(columns=["event_name", "properties"], filter=pc.field("event_name") == "product_viewed")
    import json

    n = sum(1 for p in t.column("properties").to_pylist() if json.loads(p).get("category") == "electronics")
    return {"electronics_views": n}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ctx-data", default=None)
    args = ap.parse_args()
    state = stack_state()
    cat = catalog(state)
    out = {n: describe(cat, n) for (_, n) in sorted(cat.list_tables(NAMESPACE))}
    for n, v in out.items():
        print(n, v["rows"], v["data_files"], v["file_bytes"], v["manifests"])
    write_json("loaded_layout.json", out)
    if args.ctx_data:
        truth = ctx_truth(Path(args.ctx_data))
        print("ctx truth", truth)
        write_json("ctx_ground_truth.json", truth)
    return 0


if __name__ == "__main__":
    sys.exit(main())
