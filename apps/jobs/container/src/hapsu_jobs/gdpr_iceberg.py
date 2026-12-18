"""GDPR copy-on-write file operations and commit reconciliation.

Depends only on gdpr_state. Unknown commits keep replacement files quarantined
until table history proves whether the catalog accepted them.
"""

from __future__ import annotations

import time
from collections.abc import Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from typing import Any
from urllib.parse import urlparse

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from pyiceberg.exceptions import CommitStateUnknownException
from pyiceberg.expressions import (
    AlwaysFalse,
    AlwaysTrue,
    And,
    BooleanExpression,
    EqualTo,
    GreaterThanOrEqual,
    In,
    LessThan,
    Or,
)
from pyiceberg.io import (
    AWS_ACCESS_KEY_ID,
    AWS_REGION,
    AWS_SECRET_ACCESS_KEY,
    AWS_SESSION_TOKEN,
    S3_ACCESS_KEY_ID,
    S3_ENDPOINT,
    S3_FORCE_VIRTUAL_ADDRESSING,
    S3_PROXY_URI,
    S3_REGION,
    S3_SECRET_ACCESS_KEY,
    S3_SESSION_TOKEN,
    FileIO,
)
from pyiceberg.io.pyarrow import (
    ArrowScan,
    # Private PyIceberg helpers pinned to >=0.12.0,<0.13 (pyproject.toml); re-verify on upgrades.
    _get_column_projection_values,
    _to_requested_schema,
    parquet_file_to_data_file,
    pyarrow_to_schema,
    schema_to_pyarrow,
)
from pyiceberg.manifest import DataFile, FileFormat, ManifestContent, ManifestEntry, ManifestFile
from pyiceberg.schema import prune_columns
from pyiceberg.table import DOWNCAST_NS_TIMESTAMP_TO_US_ON_WRITE, FileScanTask, Table
from pyiceberg.table.snapshots import Snapshot, ancestors_of
from pyiceberg.transforms import DayTransform
from pyiceberg.utils.config import Config

from hapsu_jobs.gdpr_predicate import Edge, Target, apply_tombstones, edges_actions, events_match, project_sets
from hapsu_jobs.gdpr_state import (
    CLOSED_AFTER,
    EDGES,
    EPOCH,
    EVENTS,
    MANIFEST_FETCH_WORKERS,
    MICROS_PER_DAY,
    PARTITION_SOURCE,
    SNAPSHOT_BATCH,
    SNAPSHOT_JOB,
    Batch,
    GdprContext,
    GdprError,
    StalePrepare,
    _check,
    _fence,
    _FencedCatalog,
    _target_key,
    save_batch,
)
from hapsu_jobs.retry import RetryOutcome, with_commit_retries
from hapsu_jobs.store import R2Store, S3ObjectDeleter, is_s3_uri


def day_start_micros(day: date) -> int:
    return (day - EPOCH).days * MICROS_PER_DAY


def eligible_through(now: datetime) -> date:
    """Last partition day that is closed: its end lies at least 48 hours before `now`."""
    return (now - CLOSED_AFTER).date() - timedelta(days=1)


def _day_position(table: Table) -> int:
    source = table.schema().find_field(PARTITION_SOURCE)
    spec = table.metadata.spec()
    for pos, pf in enumerate(spec.fields):
        if pf.source_id == source.field_id and isinstance(pf.transform, DayTransform):
            return pos
    raise GdprError(f"{table.name()} is not partitioned by day({PARTITION_SOURCE})")


def _fetch_manifest_entries(io: FileIO, manifests: list[ManifestFile]) -> list[list[ManifestEntry]]:
    """Fetch manifest entries concurrently when a snapshot spans multiple manifests."""
    if len(manifests) <= 1:
        return [m.fetch_manifest_entry(io, discard_deleted=True) for m in manifests]
    workers = min(MANIFEST_FETCH_WORKERS, len(manifests))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(lambda m: m.fetch_manifest_entry(io, discard_deleted=True), manifests))


def live_files_by_day(table: Table) -> dict[date, list[DataFile]]:
    """Live data files grouped by partition day. Refuses what a CoW rewrite cannot handle."""
    snapshot = table.current_snapshot()
    if snapshot is None:
        return {}
    pos = _day_position(table)
    default_spec = table.metadata.default_spec_id
    manifests = snapshot.manifests(table.io)
    if not manifests:
        return {}
    out: dict[date, list[DataFile]] = {}
    for manifest, entries in zip(manifests, _fetch_manifest_entries(table.io, manifests), strict=True):
        for entry in entries:
            df = entry.data_file
            if manifest.content != ManifestContent.DATA:
                raise GdprError(f"delete file {df.file_path}: Hapsu tables are copy-on-write and should have none")
            if df.spec_id != default_spec:
                raise GdprError(f"{df.file_path} uses partition spec {df.spec_id}, not the current spec {default_spec}")
            ordinal = df.partition[pos]
            if ordinal is None:
                raise GdprError(f"{df.file_path} has a null {PARTITION_SOURCE} partition")
            out.setdefault(EPOCH + timedelta(days=ordinal), []).append(df)
    for files in out.values():
        files.sort(key=lambda f: f.file_path)
    return out


def _paths_from(live_by_day: dict[date, list[DataFile]]) -> set[str]:
    return {f.file_path for files in live_by_day.values() for f in files}


STREAM_BATCH_ROWS = 32_768
WRITE_ROW_GROUP_ROWS = 131_072
WRITE_ROW_GROUP_MAX_BYTES = 64 * 1024 * 1024
_PARQUET_PREBUFFER_BYTES = 8 * 1024 * 1024
_PREDICATE_COLUMNS: dict[str, tuple[str, ...]] = {
    EVENTS: ("project_id", "distinct_id", "distinct_id_kind", "user_id"),
    EDGES: ("project_id", "from_id", "to_id", "edge_type", "event_id"),
}


def iter_file_batches(
    table: Table,
    data_file: DataFile,
    *,
    selected_fields: tuple[str, ...] | None = None,
    max_batch_rows: int | None = None,
) -> Iterator[pa.RecordBatch]:
    """Lazily stream one data file as Arrow RecordBatches projected onto the current schema.

    For Parquet files, reads strictly one batch at a time via `ParquetFile.iter_batches(...,
    use_threads=False)` instead of `ArrowScan.to_table()` or `ds.Scanner.to_batches()`, which
    otherwise materialize the file or decode up to 16 batches ahead in parallel C++ threads
    (spiking RSS near the 4 GiB container limit on 128 MB dense-day files). Applies Iceberg's
    field-ID schema projection, missing-column filling, and timestamp downcasting to each batch.
    """
    projected = table.schema().select(*selected_fields) if selected_fields else table.schema()
    batch_size = STREAM_BATCH_ROWS if max_batch_rows is None or max_batch_rows <= 0 else max_batch_rows
    rows_read = 0

    if data_file.file_format == FileFormat.PARQUET:
        downcast_cfg = Config().get_bool(DOWNCAST_NS_TIMESTAMP_TO_US_ON_WRITE)
        downcast_ns = downcast_cfg if downcast_cfg is not None else table.metadata.format_version <= 2
        with table.io.new_input(data_file.file_path).open() as fin:
            pf = pq.ParquetFile(fin, pre_buffer=True, buffer_size=_PARQUET_PREBUFFER_BYTES)
            file_schema = pyarrow_to_schema(
                pf.schema_arrow,
                table.metadata.name_mapping(),
                downcast_ns_timestamp_to_us=downcast_ns,
                format_version=table.metadata.format_version,
            )
            projected_missing = _get_column_projection_values(
                data_file,
                projected,
                table.schema(),
                table.metadata.specs().get(data_file.spec_id),
                file_schema.field_ids,
            )
            file_project_schema = prune_columns(file_schema, projected.field_ids, select_full_types=False)
            cols = [col.name for col in file_project_schema.columns]
            if cols:
                for batch in pf.iter_batches(batch_size=batch_size, columns=cols, use_threads=False):
                    if batch.num_rows == 0:
                        continue
                    rows_read += batch.num_rows
                    yield _to_requested_schema(
                        projected,
                        file_project_schema,
                        batch,
                        downcast_ns_timestamp_to_us=downcast_ns,
                        projected_missing_fields=projected_missing,
                        allow_timestamp_tz_mismatch=True,
                    )
                if rows_read != data_file.record_count:
                    raise GdprError(f"{data_file.file_path}: read {rows_read} rows, manifest says {data_file.record_count}")
                return

    scan = ArrowScan(table.metadata, table.io, projected, AlwaysTrue())
    task = FileScanTask(data_file)
    for batch in scan.to_record_batches([task]):
        rows_read += batch.num_rows
        if batch_size > 0 and batch.num_rows > batch_size:
            for offset in range(0, batch.num_rows, batch_size):
                yield batch.slice(offset, min(batch_size, batch.num_rows - offset))
        else:
            yield batch
    if rows_read != data_file.record_count:
        raise GdprError(f"{data_file.file_path}: read {rows_read} rows, manifest says {data_file.record_count}")


def read_file(table: Table, data_file: DataFile) -> pa.Table:
    """Every row of one data file, projected onto the current table schema."""
    arrow = ArrowScan(table.metadata, table.io, table.schema(), AlwaysTrue()).to_table([FileScanTask(data_file)])
    if arrow.num_rows != data_file.record_count:
        raise GdprError(f"{data_file.file_path}: read {arrow.num_rows} rows, manifest says {data_file.record_count}")
    return arrow


def _predicate_columns(table_name: str) -> tuple[str, ...]:
    cols = _PREDICATE_COLUMNS.get(table_name)
    if cols is None:
        raise GdprError(f"no deletion rule for table {table_name!r}")
    return cols


def scan_file_matches(
    table: Table, table_name: str, data_file: DataFile, targets: list[Target]
) -> tuple[int, int]:
    """Stream only the predicate columns of one file and return (deleted_rows, tombstoned_rows)."""
    deleted = 0
    tombstoned = 0
    for batch in iter_file_batches(table, data_file, selected_fields=_predicate_columns(table_name)):
        chunk = pa.Table.from_batches([batch])
        mask, rows = _actions(table_name, chunk, targets)
        deleted += int(pc.sum(mask).as_py() or 0)
        tombstoned += _tombstoned(chunk, rows)
    return deleted, tombstoned


def stream_filtered_chunks(
    table: Table,
    table_name: str,
    data_file: DataFile,
    targets: list[Target],
    stats: dict[str, int],
) -> Iterator[pa.Table]:
    """Stream full-schema batches from one file, yielding only kept rows after tombstones.

    Populates `stats` with `read`, `deleted`, `tombstoned`, and `kept` counts as batches pass.
    """
    read_rows = deleted = tombstoned = kept_rows = 0
    for batch in iter_file_batches(table, data_file):
        read_rows += batch.num_rows
        chunk = pa.Table.from_batches([batch])
        mask, rows = _actions(table_name, chunk, targets)
        n_deleted = int(pc.sum(mask).as_py() or 0)
        n_stoned = _tombstoned(chunk, rows)
        kept = rows.filter(pc.invert(mask)) if n_deleted else rows
        if kept.num_rows + n_deleted != batch.num_rows:
            raise GdprError(f"{data_file.file_path}: kept + deleted != rows in file")
        deleted += n_deleted
        tombstoned += n_stoned
        kept_rows += kept.num_rows
        if kept.num_rows:
            yield kept
        del batch, chunk, mask, rows, kept
    stats.update(read=read_rows, deleted=deleted, tombstoned=tombstoned, kept=kept_rows)


def _actions(table_name: str, arrow: pa.Table, targets: list[Target]) -> tuple[pa.ChunkedArray, pa.Table]:
    """Return (delete mask, rows after tombstones). Rows to keep are `rows.filter(~mask)`."""
    sets = project_sets(targets)
    if table_name == EVENTS:
        return events_match(arrow, sets), arrow
    if table_name == EDGES:
        actions = edges_actions(arrow, sets)
        return actions.delete, apply_tombstones(arrow, actions.stone_to, actions.values, actions.stone_from)
    raise GdprError(f"no deletion rule for table {table_name!r}")


def _tombstoned(before: pa.Table, after: pa.Table) -> int:
    if before is after or "to_id" not in before.column_names or "from_id" not in before.column_names:
        return 0
    changed = pc.or_(
        pc.not_equal(before["to_id"], after["to_id"]),
        pc.not_equal(before["from_id"], after["from_id"]),
    )
    return int(pc.sum(changed).as_py() or 0)


def committed_snapshot(table: Table, batch_id: str) -> Snapshot | None:
    """This batch's commit on the table's main history, if it landed."""
    for snap in ancestors_of(table.current_snapshot(), table.metadata):
        if snap.summary is not None and snap.summary.additional_properties.get(SNAPSHOT_BATCH) == batch_id:
            return snap
    return None


def _count_matches(table: Table, table_name: str, files: list[DataFile], targets: list[Target]) -> int:
    total = 0
    for df in files:
        deleted, tombstoned = scan_file_matches(table, table_name, df, targets)
        total += deleted + tombstoned
    return total


def deferred_matches(ctx: GdprContext, batch: Batch, targets: list[Target]) -> tuple[list[dict[str, Any]], set[str]]:
    """Matching rows of `targets` in partitions that were still open at plan time.

    Returns the rows per (table, day) and the keys of the targets that have any. Each file is
    streamed once on predicate columns only; the match is evaluated per target so carry-over
    keeps only those that need it without materializing full files in memory.
    """
    through = date.fromisoformat(batch.state["eligible_through_day"])
    out: list[dict[str, Any]] = []
    with_rows: set[str] = set()
    if not targets:
        return out, with_rows
    for table_name in batch.tables:
        table = ctx.load(table_name)
        if table is None:
            continue
        cols = _predicate_columns(table_name)
        for day, files in sorted(live_files_by_day(table).items()):
            if day <= through:
                continue
            n = 0
            for df in files:
                for batch_arr in iter_file_batches(table, df, selected_fields=cols):
                    chunk = pa.Table.from_batches([batch_arr])
                    for t in targets:
                        key = _target_key(t)
                        if key in with_rows:
                            continue
                        mask, after = _actions(table_name, chunk, [t])
                        hits = int(pc.sum(mask).as_py() or 0) + _tombstoned(chunk, after)
                        if hits:
                            with_rows.add(key)
                    mask, after = _actions(table_name, chunk, targets)
                    n += int(pc.sum(mask).as_py() or 0) + _tombstoned(chunk, after)
            if n:
                out.append({"table": table_name, "day": day.isoformat(), "matched_rows": n})
    return out, with_rows


def _read_edges(ctx: GdprContext, projects: set[str]) -> list[Edge]:
    table = ctx.load(EDGES)
    if table is None or table.current_snapshot() is None:
        return []
    arrow = table.scan(selected_fields=("project_id", "from_id", "to_id", "edge_type", "received_at")).to_arrow()
    keep = pc.is_in(arrow["project_id"], value_set=pa.array(sorted(projects), type=pa.string()))
    arrow = arrow.filter(pc.fill_null(keep, False))
    return [
        Edge(r["project_id"], r["from_id"], r["to_id"], r["edge_type"], r["received_at"])
        for r in arrow.to_pylist()
        if r["from_id"] is not None and r["to_id"] is not None
    ]


def _replacement_path(table: Table, batch_id: str, day: str, index: int, generation: int) -> str:
    """Unique per lease generation: a process that lost the lease mid-write can never
    overwrite a file the run that took over has written (or committed) at the same path."""
    return f"{table.location().rstrip('/')}/data/hapsu-gdpr-{batch_id}/{day}/g{generation}-{index:05d}.parquet"


def _write_replacement(
    ctx: GdprContext,
    table: Table,
    rows: pa.Table | Iterable[pa.Table | pa.RecordBatch],
    path: str,
    source: DataFile,
) -> DataFile:
    _check(ctx)
    arrow_schema = schema_to_pyarrow(table.schema())
    chunks: Iterable[pa.Table | pa.RecordBatch] = (rows,) if isinstance(rows, pa.Table) else rows
    written_rows = 0
    buf: list[pa.Table] = []
    buf_rows = 0
    buf_bytes = 0

    def flush(writer: pq.ParquetWriter) -> None:
        nonlocal buf_rows, buf_bytes
        if not buf:
            return
        merged = buf[0] if len(buf) == 1 else pa.concat_tables(buf)
        buf.clear()
        buf_rows = 0
        buf_bytes = 0
        writer.write_table(merged)
        del merged
        pa.default_memory_pool().release_unused()

    with table.io.new_output(path).create(overwrite=True) as stream:
        with pq.ParquetWriter(stream, arrow_schema, compression="zstd") as writer:
            for chunk in chunks:
                _check(ctx)
                if isinstance(chunk, pa.RecordBatch):
                    chunk = pa.Table.from_batches([chunk])
                if chunk.num_rows == 0:
                    continue
                written_rows += chunk.num_rows
                casted = chunk.cast(arrow_schema)
                del chunk
                buf.append(casted)
                buf_rows += casted.num_rows
                buf_bytes += casted.nbytes
                if buf_rows >= WRITE_ROW_GROUP_ROWS or buf_bytes >= WRITE_ROW_GROUP_MAX_BYTES:
                    flush(writer)
            flush(writer)
    data_file = parquet_file_to_data_file(table.io, table.metadata, path)
    if data_file.record_count != written_rows or data_file.partition != source.partition:
        raise GdprError(f"replacement for {source.file_path} does not match its source partition or row count")
    return data_file


def _live_paths(table: Table) -> set[str]:
    return _paths_from(live_files_by_day(table))


def _commit_landed(
    table: Table,
    batch: Batch,
    table_name: str,
    *,
    live_paths: set[str] | None = None,
) -> int | None:
    """Snapshot ID (or -1 if unknown) when this batch's commit for the table is in the table:
    its tagged snapshot is in the history, or one of its replacement files is live (the
    history may have expired, the files cannot have been committed any other way)."""
    snap = committed_snapshot(table, batch.batch_id)
    if snap is not None:
        return snap.snapshot_id
    ours = {p for u in batch.units_of(table_name) for p in u.get("intended_paths", [])}
    if not ours:
        return None
    live = _live_paths(table) if live_paths is None else live_paths
    if ours & live:
        return -1
    return None


def _committed_elsewhere(
    ctx: GdprContext,
    batch: Batch,
    table: Table,
    table_name: str,
    *,
    live_paths: set[str] | None = None,
) -> bool:
    """True when this batch's commit for the table already landed (for example the process
    died after the commit but before saving state); marks the units committed."""
    snapshot_id = _commit_landed(table, batch, table_name, live_paths=live_paths)
    if snapshot_id is None:
        return False
    for unit in batch.units_of(table_name):
        unit["status"] = "committed"
    batch.commits.setdefault(table_name, {}).update(
        snapshot_id=snapshot_id, recovered=True, status="committed")
    save_batch(ctx, batch)
    return True


def _reconcile_commit(ctx: GdprContext, batch: Batch, table_name: str, table: Table | None) -> None:
    record = batch.commits.get(table_name, {})
    if record.get("status") not in ("commit_unknown", "applied"):
        return
    if table is not None:
        if _committed_elsewhere(ctx, batch, table, table_name):
            return
        expected = record.get("expected_head_snapshot_id")
        head = table.current_snapshot()
        # A descendant head invalidates the in-flight AssertRefSnapshotId forever. If
        # history has expired (or the table disappeared), retain the quarantine.
        if head is not None and head.snapshot_id != expected and (
            expected is None or any(s.snapshot_id == expected for s in ancestors_of(head, table.metadata))
        ):
            record["status"] = "rejected"
            save_batch(ctx, batch)
            return
    raise CommitStateUnknownException(f"{table_name} commit unresolved; replacement files and compaction quarantined")


def _reconcile_commits(ctx: GdprContext, batch: Batch) -> None:
    for table_name, record in batch.commits.items():
        if record.get("status") in ("commit_unknown", "applied"):
            _reconcile_commit(ctx, batch, table_name, ctx.load(table_name))


def _s3_deleter_for(ctx: GdprContext, table: Table, sample_uri: str) -> S3ObjectDeleter | None:
    """Build a direct S3 deleter from `table.io` properties (or `ctx.store` if matching R2 bucket).

    Bypasses PyArrow's `S3FileSystem.delete_file()`, which issues a 0-byte `PUT .../<dir>/`
    directory marker after every deletion. Returns None when no explicit S3 credentials are
    configured, letting `_delete_paths` fall back to `table.io.delete()`.
    """
    props = getattr(table.io, "properties", None) or {}
    endpoint = props.get(S3_ENDPOINT)
    access_key = props.get(S3_ACCESS_KEY_ID) or props.get(AWS_ACCESS_KEY_ID)
    secret_key = props.get(S3_SECRET_ACCESS_KEY) or props.get(AWS_SECRET_ACCESS_KEY)
    session_token = props.get(S3_SESSION_TOKEN) or props.get(AWS_SESSION_TOKEN)
    region = props.get(S3_REGION) or props.get(AWS_REGION)
    force_virtual = str(props.get(S3_FORCE_VIRTUAL_ADDRESSING, "")).strip().lower() in ("true", "1", "yes")
    proxy_uri = props.get(S3_PROXY_URI)

    if not (access_key and secret_key):
        bucket = urlparse(sample_uri).netloc
        if isinstance(ctx.store, R2Store) and ctx.store.bucket == bucket:
            endpoint = endpoint or f"https://{ctx.store.host}"
            access_key = ctx.store.access_key_id
            secret_key = ctx.store.secret_access_key
            session_token = None
            region = region or "auto"
        else:
            return None

    if not region:
        region = "auto" if endpoint and "r2.cloudflarestorage.com" in endpoint else "us-east-1"

    return S3ObjectDeleter(
        endpoint=endpoint,
        access_key_id=str(access_key),
        secret_access_key=str(secret_key),
        region=str(region),
        session_token=str(session_token) if session_token else None,
        force_virtual_addressing=force_virtual,
        proxy_uri=str(proxy_uri) if proxy_uri else None,
        sleep=ctx.sleep,
    )


def _delete_paths(ctx: GdprContext, table: Table | None, paths: list[str]) -> list[str]:
    """Delete files this batch wrote. Refuses outright if any of them is live in the table.

    Fenced first: while this process holds the lease no other run can be committing these
    files, so the live check below cannot be overtaken by such a commit. Reads the table
    and its manifests once for the whole batch of paths.
    """
    unique = list(dict.fromkeys(paths))
    removed: list[str] = []
    if table is None or not unique:
        return removed
    _fence(ctx)
    live = _live_paths(table.refresh())
    if referenced := sorted(set(unique) & live):
        raise GdprError(f"refusing to delete {len(referenced)} replacement files that the table references")
    s3_sample = next((p for p in unique if is_s3_uri(p)), None)
    s3_deleter = _s3_deleter_for(ctx, table, s3_sample) if s3_sample is not None else None
    try:
        for path in unique:
            if s3_deleter is not None and is_s3_uri(path):
                if s3_deleter.exists(path):
                    _check(ctx)
                    s3_deleter.delete(path)
                    removed.append(path)
            elif table.io.new_input(path).exists():
                _check(ctx)
                table.io.delete(path)
                removed.append(path)
    finally:
        if s3_deleter is not None:
            s3_deleter.close()
    return removed


def _discard_uncommitted(ctx: GdprContext, batch: Batch, table_name: str) -> list[str]:
    """Delete every replacement file this batch may have written for the table, after
    confirming its commit did not land. Units go back to pending."""
    table = ctx.load(table_name)
    _reconcile_commit(ctx, batch, table_name, table)
    if table is not None and _committed_elsewhere(ctx, batch, table, table_name):
        return []
    uncommitted = [u for u in batch.units_of(table_name) if u["status"] != "committed"]
    paths = [p for u in uncommitted for p in u.get("intended_paths", [])]
    removed = _delete_paths(ctx, table, paths)
    for unit in uncommitted:
        unit.update(status="pending", sources=[], replacements=[], partition_files=None)
    save_batch(ctx, batch)
    return removed


def _rewritten_days_filter(days: list[str]) -> BooleanExpression:
    """One flat range from the first to the last rewritten day. It never reaches an open
    partition (all rewritten days are closed); closed days in between are only changed by
    compaction (paused) or the TTL, which should conflict anyway. A per-day `Or` would nest
    hundreds deep for a year of partitions."""
    first = min(date.fromisoformat(d) for d in days)
    last = max(date.fromisoformat(d) for d in days)
    return And(
        GreaterThanOrEqual(PARTITION_SOURCE, day_start_micros(first)),
        LessThan(PARTITION_SOURCE, day_start_micros(last) + MICROS_PER_DAY),
    )


def _candidate_filter(table_name: str, targets: list[Target]) -> BooleanExpression:
    """Rows a target could match, for pruning files by their column statistics only. A
    superset of the deletion predicate (gdpr_predicate), so it can over-count, never under."""
    expr: BooleanExpression = AlwaysFalse()
    for project, sets in project_sets(targets).items():
        users = set(sets.user_ids)
        if table_name == EVENTS:
            ids = users | set(sets.anonymous_ids)
            match: BooleanExpression = Or(In("distinct_id", ids), In("user_id", users)) if ids else AlwaysFalse()
        else:
            match = Or(In("from_id", users), In("to_id", users)) if users else AlwaysFalse()
        expr = Or(expr, And(EqualTo("project_id", project), match))
    return expr


def _commit_prepared(
    ctx: GdprContext,
    batch: Batch,
    table_name: str,
    table: Table,
    prepared: list[dict[str, Any]],
    initial_live: dict[date, list[DataFile]] | None,
) -> RetryOutcome[tuple[Snapshot, int, float]]:
    """Overwrite prepared files, fencing and journaling every catalog RPC.

    Reuse the caller's manifest scan on the first attempt; subsequent attempts
    reload the head. Cleanup and the durable success record belong to the caller.

    `commit_phase_ms` splits the last attempt's `commit_ms`: `data_file_ms` (reading each
    replacement file's Parquet footer to build its DataFile), `stage_ms` (the rest of staging
    the overwrite), `producer_commit_ms` and `transaction_commit_ms` (PyIceberg's two commit
    calls; the catalog RPCs inside them are in `catalog_commit_ms`). It is written when the
    attempt ends, so the write-ahead saves during the commit never hold a half-filled split.
    """
    batch_id = batch.batch_id
    record = batch.commits.setdefault(table_name, {})
    record.setdefault("catalog_commit_attempts", 0)
    record.setdefault("internal_conflicts", 0)
    record.setdefault("catalog_commit_ms", [])
    record.setdefault("internal_retries", 0)

    def attempt(n: int) -> tuple[Snapshot, int, float]:
        _check(ctx)
        if n == 1 and initial_live is not None:
            tbl = table
            live = initial_live
        else:
            tbl = ctx.catalog.load_table(ctx.identifier(table_name))  # phase 2 starts from a fresh head
            live = live_files_by_day(tbl)
        orig_catalog = tbl.catalog
        rpc_count = 0
        phases = {"data_file_ms": 0.0, "stage_ms": 0.0, "producer_commit_ms": 0.0, "transaction_commit_ms": 0.0}

        def intent(table: Table, requirements: Any, updates: Any) -> None:
            nonlocal rpc_count
            ref = next((r for r in requirements if r.type == "assert-ref-snapshot-id" and r.ref == "main"), None)
            if ref is None:
                raise GdprError("GDPR commit requires an AssertRefSnapshotId for main")
            record.update(status="commit_unknown", expected_head_snapshot_id=ref.snapshot_id,
                          snapshot_id=producer.snapshot_id)
            record["catalog_commit_attempts"] += 1
            record["internal_retries"] += int(rpc_count > 0)
            rpc_count += 1
            save_batch(ctx, batch)  # write-ahead, including every internally rebased retry

        # Every commit request of this attempt, PyIceberg's own retries included, is fenced.
        tbl.catalog = _FencedCatalog(orig_catalog, lambda: _fence(ctx), intent, record,
                                     lambda: save_batch(ctx, batch))  # type: ignore[assignment]
        try:
            stale = [
                f"{table_name}/{u['day']}"
                for u in prepared
                if [f.file_path for f in live.get(date.fromisoformat(u["day"]), [])] != u["partition_files"]
            ]
            if stale:
                raise StalePrepare(stale)
            by_path = {f.file_path: f for u in prepared for f in live[date.fromisoformat(u["day"])]}
            head = tbl.current_snapshot()
            if ctx.hooks.before_commit is not None:
                ctx.hooks.before_commit(table_name, n, tbl)
            t0 = time.monotonic()
            tx = tbl.transaction()
            producer = tx.update_snapshot(
                snapshot_properties={SNAPSHOT_JOB: "gdpr", SNAPSHOT_BATCH: batch_id}
            ).overwrite()
            # Scope PyIceberg's concurrency validation to the rewritten (closed) partitions, as its
            # own copy-on-write delete does: Pipelines appends to today's partition do not conflict,
            # anything added to or removed from these partitions since the reload does.
            producer.delete_by_predicate(_rewritten_days_filter([u["day"] for u in prepared]))
            for u in prepared:
                for s in u["sources"]:
                    producer.delete_data_file(by_path[s["path"]])
                for r in u["replacements"]:
                    t_file = time.monotonic()
                    data_file = parquet_file_to_data_file(tbl.io, tbl.metadata, r["path"])
                    phases["data_file_ms"] += (time.monotonic() - t_file) * 1000
                    producer.append_data_file(data_file)
            t_staged = time.monotonic()
            phases["stage_ms"] = (t_staged - t0) * 1000 - phases["data_file_ms"]
            try:
                producer.commit()
            finally:
                t_produced = time.monotonic()
                phases["producer_commit_ms"] = (t_produced - t_staged) * 1000
            try:
                committed = tx.commit_transaction()
            finally:
                phases["transaction_commit_ms"] = (time.monotonic() - t_produced) * 1000
            snap = committed.metadata.snapshot_by_id(producer.snapshot_id)
            if snap is None:
                raise GdprError(f"committed snapshot {producer.snapshot_id} not found")
            return snap, head.snapshot_id if head else 0, (time.monotonic() - t0) * 1000
        finally:
            tbl.catalog = orig_catalog
            record["commit_phase_ms"] = {k: round(v, 1) for k, v in phases.items()}

    return with_commit_retries(
        attempt,
        max_attempts=ctx.settings.commit_max_attempts,
        backoff_seconds=ctx.settings.commit_retry_backoff_seconds,
        sleep=ctx.sleep,
    )
