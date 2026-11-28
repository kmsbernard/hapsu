"""Test data helpers, shared by the pytest suite and live/verify_ttl.py.

Column lists come from packages/schema/streams/*.schema.json (the generated Pipelines
schemas), never from this file, so the local tables match what Pipelines creates:
`__ingest_ts` first, then the stream fields, partitioned by day(__ingest_ts).
"""

from __future__ import annotations

import json
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Any

import pyarrow as pa
from pyiceberg.catalog import Catalog
from pyiceberg.partitioning import PartitionField, PartitionSpec
from pyiceberg.schema import Schema
from pyiceberg.table import Table
from pyiceberg.transforms import DayTransform, IdentityTransform, MonthTransform
from pyiceberg.types import (
    BooleanType,
    DoubleType,
    IcebergType,
    IntegerType,
    LongType,
    NestedField,
    StringType,
    TimestampType,
    TimestamptzType,
)

REPO_ROOT = Path(__file__).resolve().parents[4]
STREAM_SCHEMAS = REPO_ROOT / "packages" / "schema" / "streams"

_STREAM_TYPES: dict[str, IcebergType] = {
    "string": StringType(),
    "json": StringType(),
    "int32": IntegerType(),
    "int64": LongType(),
    "bool": BooleanType(),
    "float64": DoubleType(),
}


def iceberg_schema(table: str, ts_type: IcebergType | None = None) -> Schema:
    ts_type = ts_type or TimestamptzType()
    spec = json.loads((STREAM_SCHEMAS / f"{table}.schema.json").read_text())
    fields = [NestedField(1, "__ingest_ts", ts_type, required=True)]
    for i, f in enumerate(spec["fields"], start=2):
        field_type = ts_type if f["type"] == "timestamp" else _STREAM_TYPES[f["type"]]
        fields.append(NestedField(i, f["name"], field_type, required=f["required"]))
    return Schema(*fields)


def partition_spec(transform: str = "day") -> PartitionSpec:
    if transform == "none":
        return PartitionSpec()
    t = {"day": DayTransform(), "month": MonthTransform(), "identity": IdentityTransform()}[transform]
    return PartitionSpec(PartitionField(source_id=1, field_id=1000, transform=t, name=f"__ingest_ts_{transform}"))


def create_table(
    catalog: Catalog,
    namespace: str,
    name: str,
    *,
    transform: str = "day",
    ts_type: IcebergType | None = None,
) -> Table:
    return catalog.create_table((namespace, name), iceberg_schema(name, ts_type), partition_spec=partition_spec(transform))


def at(day: date, hh: int = 0, mm: int = 0, ss: int = 0, us: int = 0) -> datetime:
    return datetime.combine(day, time(hh, mm, ss, us), tzinfo=UTC)


def day_timestamps(day: date, n: int) -> list[datetime]:
    """`n` timestamps inside `day`, always including its first and last microsecond."""
    first, last = at(day), at(day, 23, 59, 59, 999_999)
    if n == 1:
        return [first]
    middle = [first + timedelta(seconds=17 * i) for i in range(1, n - 1)]
    return [first, *middle, last]


def rows(arrow_schema: pa.Schema, timestamps: list[datetime], tag: str) -> pa.Table:
    """Rows with the given `__ingest_ts` values and filler in every other column."""
    n = len(timestamps)
    cols: dict[str, Any] = {}
    for f in arrow_schema:
        t = f.type
        if pa.types.is_timestamp(t):
            values = timestamps if t.tz is not None else [ts.replace(tzinfo=None) for ts in timestamps]
            cols[f.name] = pa.array(values, type=t)
        elif pa.types.is_integer(t):
            cols[f.name] = pa.array([1] * n, type=t)
        elif pa.types.is_floating(t):
            cols[f.name] = pa.array([1.0] * n, type=t)
        elif pa.types.is_boolean(t):
            cols[f.name] = pa.array([True] * n, type=t)
        elif pa.types.is_string(t) or pa.types.is_large_string(t):
            cols[f.name] = pa.array([f"{tag}-{i}" for i in range(n)], type=t)
        else:
            raise TypeError(f"no filler for {f.name}: {t}")
    return pa.table(cols, schema=arrow_schema)


def records(table: Table, values: list[dict[str, Any]]) -> pa.Table:
    """Rows with the given column values. `__ingest_ts` is required in every dict; other
    required columns get filler, optional columns not given are NULL."""
    arrow_schema = table.schema().as_arrow()
    cols: dict[str, list[Any]] = {f.name: [] for f in arrow_schema}
    for i, row in enumerate(values):
        for f in arrow_schema:
            if f.name in row:
                value = row[f.name]
            elif f.nullable:
                value = None
            elif pa.types.is_timestamp(f.type):
                value = row["__ingest_ts"]
            elif pa.types.is_integer(f.type):
                value = 1
            else:
                value = f"filler-{f.name}-{i}"
            if isinstance(value, datetime) and f.type.tz is None:
                value = value.replace(tzinfo=None)
            cols[f.name].append(value)
    return pa.table({f.name: pa.array(cols[f.name], type=f.type) for f in arrow_schema}, schema=arrow_schema)


def all_rows(table: Table, columns: tuple[str, ...]) -> list[tuple[Any, ...]]:
    table.refresh()
    if table.current_snapshot() is None:
        return []
    arrow = table.scan(selected_fields=columns).to_arrow()
    rows_ = [tuple(r[c] for c in columns) for r in arrow.to_pylist()]
    return sorted(rows_, key=lambda t: tuple("\x00" if v is None else str(v) for v in t))


def append_days(table: Table, days: dict[date, int], tag: str) -> None:
    """Append `days[d]` rows into each partition `d`, one append (and file) per day."""
    for day, n in days.items():
        table.append(rows(table.schema().as_arrow(), day_timestamps(day, n), f"{tag}-{day.isoformat()}"))


def rows_per_day(table: Table) -> dict[date, int]:
    table.refresh()
    if table.current_snapshot() is None:
        return {}
    col = table.scan(selected_fields=("__ingest_ts",)).to_arrow()["__ingest_ts"].to_pylist()
    out: dict[date, int] = {}
    for ts in col:
        out[ts.date()] = out.get(ts.date(), 0) + 1
    return dict(sorted(out.items()))


def live_file_paths(table: Table) -> set[str]:
    table.refresh()
    snapshot = table.current_snapshot()
    if snapshot is None:
        return set()
    return {
        entry.data_file.file_path
        for manifest in snapshot.manifests(table.io)
        for entry in manifest.fetch_manifest_entry(table.io, discard_deleted=True)
    }
