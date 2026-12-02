"""Weekly TTL: drop whole `day(__ingest_ts)` partitions older than the retention period.

Brief 6.4 ("주간 TTL") and 6.3 ("엣지 TTL"): `events` and `identity_edges` keep 365 days.
The drop is metadata-only: whole data files leave the table in one DELETE snapshot and no
data file is read or written.

Boundary rule. With `as_of` the current UTC date and `cutoff = as_of - retention_days`,
a partition is dropped when its day is strictly before `cutoff`; the partition whose day
equals `cutoff` is kept. Every row with `__ingest_ts < cutoff 00:00:00 UTC` goes, every
row at or after it stays, and at least `retention_days` full days are always retained.
Because `retention_days >= 1`, the newest partition the job can touch is two days old,
so it only ever touches closed partitions that Pipelines no longer writes.

How a drop is decided and committed:

1. Plan (no writes): read manifests concurrently and list live files whose partition day is
   before the cutoff, refusing when a file's `__ingest_ts` bounds cross the cutoff, a file is
   not under a `day(__ingest_ts)` spec, or a delete file sits in a partition to be dropped.
   Immutable `.avro` manifest reads are cached for the attempt so step 2 reuses them.
2. Commit with PyIceberg's public predicate delete (`update_snapshot().delete()` with
   `__ingest_ts < cutoff 00:00 UTC`). PyIceberg picks the files from column statistics.
   Unlike `Table.delete`, which would silently copy-on-write any file it cannot prove
   fully expired, the job reads the producer's `rewrites_needed` first and refuses
   without committing. A file whose statistics are missing (no `__ingest_ts` upper bound
   or null count) therefore stops the job rather than being rewritten.
3. Check the committed snapshot summary: nothing added, `deleted-records` equals the plan.

When `catalog_factory` is provided for REST catalogs, multiple tables are processed
concurrently with independent catalog sessions, falling back to the primary catalog if a
secondary connection handshake fails.
"""

from __future__ import annotations

import io
import threading
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any

from pyiceberg.catalog import Catalog
from pyiceberg.conversions import from_bytes
from pyiceberg.exceptions import NoSuchNamespaceError, NoSuchTableError
from pyiceberg.expressions import LessThan
from pyiceberg.io import FileIO, InputFile, InputStream, OutputFile
from pyiceberg.manifest import DataFile, ManifestContent, ManifestEntry, ManifestFile
from pyiceberg.table import Table
from pyiceberg.table.snapshots import Operation, Snapshot
from pyiceberg.transforms import DayTransform

from hapsu_cleanup.config import ConfigError, Settings
from hapsu_cleanup.report import error_text
from hapsu_cleanup.retry import CommitRetriesExhausted, with_commit_retries

PARTITION_SOURCE = "__ingest_ts"
EPOCH = date(1970, 1, 1)
MICROS_PER_DAY = 86_400_000_000
# Bounded per table so two concurrent tables on a 1/4 vCPU `basic` container stay well
# under R2 connection limits and memory headroom while removing serial R2 GET latency.
MANIFEST_FETCH_WORKERS = 8
MAX_MANIFEST_CACHE_BYTES = 64 * 1024 * 1024

# Snapshot summary fields that must be absent or zero in a metadata-only drop.
ADDED_FIELDS = (
    "added-data-files",
    "added-records",
    "added-files-size",
    "added-delete-files",
    "added-position-deletes",
    "added-equality-deletes",
    "added-position-delete-files",
    "added-equality-delete-files",
)


class TtlError(RuntimeError):
    """The table is not in a state where a metadata-only drop is correct. Never retried."""


def cutoff_day(as_of: date, retention_days: int) -> date:
    if retention_days < 1:
        raise ConfigError(f"retention days must be at least 1, got {retention_days}")
    return as_of - timedelta(days=retention_days)


def day_start_micros(day: date) -> int:
    return (day - EPOCH).days * MICROS_PER_DAY


@dataclass
class PartitionTotals:
    day: date
    files: int = 0
    bytes: int = 0
    rows: int = 0

    def add(self, data_file: DataFile) -> None:
        self.files += 1
        self.bytes += data_file.file_size_in_bytes
        self.rows += data_file.record_count

    def as_dict(self) -> dict[str, Any]:
        return {"day": self.day.isoformat(), "files": self.files, "bytes": self.bytes, "rows": self.rows}


@dataclass
class TablePlan:
    """Data files in partitions older than the cutoff, read from one snapshot."""

    snapshot_id: int | None
    cutoff: date
    files: list[DataFile] = field(default_factory=list)
    partitions: dict[date, PartitionTotals] = field(default_factory=dict)
    manifests_total: int = 0

    @property
    def rows(self) -> int:
        return sum(p.rows for p in self.partitions.values())

    @property
    def bytes(self) -> int:
        return sum(p.bytes for p in self.partitions.values())

    def summary(self) -> dict[str, Any]:
        return {
            "partitions": [self.partitions[d].as_dict() for d in sorted(self.partitions)],
            "files": len(self.files),
            "bytes": self.bytes,
            "rows": self.rows,
        }


class _CachedInputFile(InputFile):
    """In-memory InputFile backed by immutable Avro metadata bytes already read this attempt."""

    def __init__(self, location: str, data: bytes) -> None:
        super().__init__(location)
        self._data = data

    def __len__(self) -> int:
        return len(self._data)

    def exists(self) -> bool:
        return True

    def open(self, seekable: bool = True) -> InputStream:
        return io.BytesIO(self._data)


class _CachingInputFile(InputFile):
    """Reads once from `inner` and stores the bytes in the attempt cache when within budget."""

    def __init__(self, inner: InputFile, store: Callable[[str, bytes], None]) -> None:
        super().__init__(inner.location)
        self._inner = inner
        self._store = store

    def __len__(self) -> int:
        return len(self._inner)

    def exists(self) -> bool:
        return self._inner.exists()

    def open(self, seekable: bool = True) -> InputStream:
        with self._inner.open(seekable=seekable) as stream:
            data = stream.read()
        self._store(self.location, data)
        return io.BytesIO(data)


class _CachingAvroFileIO(FileIO):
    """Attempt-scoped read cache for immutable Iceberg `.avro` manifest lists and manifests.

    `plan_expired` reads every manifest in parallel to validate bounds and partition specs;
    `_commit_drop` then runs PyIceberg's predicate delete, which otherwise re-downloads the
    manifest list and every matching expired manifest serially from R2. Caching immutable
    `.avro` reads across those two steps removes the duplicate serial R2 round trips while
    forwarding all writes, deletes and uncached paths (such as new manifests on a retry)
    directly to the underlying FileIO.
    """

    def __init__(self, inner: FileIO, *, max_bytes: int = MAX_MANIFEST_CACHE_BYTES) -> None:
        super().__init__(inner.properties)
        self._inner = inner
        self._max_bytes = max_bytes
        self._lock = threading.Lock()
        self._entries: dict[str, bytes] = {}
        self._bytes = 0
        self.hits = 0

    def _put(self, location: str, data: bytes) -> None:
        size = len(data)
        with self._lock:
            if location in self._entries or self._bytes + size > self._max_bytes:
                return
            self._entries[location] = data
            self._bytes += size

    @property
    def cached_bytes(self) -> int:
        with self._lock:
            return self._bytes

    def new_input(self, location: str) -> InputFile:
        if not location.endswith(".avro"):
            return self._inner.new_input(location)
        with self._lock:
            cached = self._entries.get(location)
            if cached is not None:
                self.hits += 1
                return _CachedInputFile(location, cached)
        return _CachingInputFile(self._inner.new_input(location), self._put)

    def new_output(self, location: str) -> OutputFile:
        return self._inner.new_output(location)

    def delete(self, location: str | InputFile | OutputFile) -> None:
        self._inner.delete(location)


@contextmanager
def _manifest_read_cache(table: Table):
    """Temporarily wrap `table.io` with an attempt-scoped Avro read cache."""
    inner = table.io
    cache = _CachingAvroFileIO(inner)
    table.io = cache
    try:
        yield cache
    finally:
        # Even if PyIceberg refreshed `table.io` internally during a retry, the table object
        # is local to this attempt and discarded once `attempt()` returns.
        table.io = inner


def _fetch_manifest_entries(table_io: FileIO, manifests: list[ManifestFile]) -> Iterator[list[ManifestEntry]]:
    """Stream manifest entries in order, fetching concurrently when multiple manifests exist."""
    if len(manifests) <= 1:
        for manifest in manifests:
            yield manifest.fetch_manifest_entry(table_io, discard_deleted=True)
        return
    workers = min(MANIFEST_FETCH_WORKERS, len(manifests))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        yield from pool.map(lambda m: m.fetch_manifest_entry(table_io, discard_deleted=True), manifests)


def _day_positions(table: Table) -> tuple[int, Any, dict[int, int | None]]:
    """Return the `__ingest_ts` field id and type, and per spec the day field's position."""
    try:
        source = table.schema().find_field(PARTITION_SOURCE)
    except ValueError:
        raise TtlError(f"table has no {PARTITION_SOURCE} column") from None
    positions: dict[int, int | None] = {}
    for spec_id, spec in table.specs().items():
        positions[spec_id] = next(
            (
                pos
                for pos, pf in enumerate(spec.fields)
                if pf.source_id == source.field_id and isinstance(pf.transform, DayTransform)
            ),
            None,
        )
    return source.field_id, source.field_type, positions


def plan_expired(table: Table, cutoff: date) -> TablePlan:
    """List the live data files whose partition day is before `cutoff`.

    Raises TtlError when dropping whole files would not be exact: a file outside a
    `day(__ingest_ts)` partition, a file whose bounds cross the cutoff, or delete files
    (v0 writes none; brief 6.4, Day 0 #8) in a partition that would be dropped.
    """
    snapshot = table.current_snapshot()
    plan = TablePlan(snapshot_id=snapshot.snapshot_id if snapshot else None, cutoff=cutoff)
    if snapshot is None:
        return plan
    field_id, field_type, positions = _day_positions(table)
    if all(pos is None for pos in positions.values()):
        raise TtlError(f"table is not partitioned by day({PARTITION_SOURCE})")
    cutoff_micros = day_start_micros(cutoff)

    manifests = snapshot.manifests(table.io)
    plan.manifests_total = len(manifests)
    for manifest, entries in zip(manifests, _fetch_manifest_entries(table.io, manifests), strict=True):
        for entry in entries:
            data_file = entry.data_file
            pos = positions.get(data_file.spec_id)
            if pos is None:
                raise TtlError(
                    f"{data_file.file_path} was written under partition spec {data_file.spec_id}, "
                    f"which is not partitioned by day({PARTITION_SOURCE}); dropping it would need a rewrite"
                )
            day_ordinal = data_file.partition[pos]
            if day_ordinal is None:
                raise TtlError(f"{data_file.file_path} has a null {PARTITION_SOURCE} partition")
            day = EPOCH + timedelta(days=day_ordinal)
            expired = day < cutoff

            if manifest.content != ManifestContent.DATA:
                if expired:
                    raise TtlError(
                        f"delete file {data_file.file_path} in partition {day.isoformat()}: v0 tables are "
                        "copy-on-write and should have none; refusing to drop around it"
                    )
                continue

            lower = (data_file.lower_bounds or {}).get(field_id)
            upper = (data_file.upper_bounds or {}).get(field_id)
            if expired and upper is not None and from_bytes(field_type, upper) >= cutoff_micros:
                raise TtlError(
                    f"{data_file.file_path} is in partition {day.isoformat()} but holds {PARTITION_SOURCE} "
                    f"at or after the cutoff {cutoff.isoformat()}: the file straddles the cutoff"
                )
            if not expired and lower is not None and from_bytes(field_type, lower) < cutoff_micros:
                raise TtlError(
                    f"{data_file.file_path} is in partition {day.isoformat()} but holds {PARTITION_SOURCE} "
                    f"before the cutoff {cutoff.isoformat()}: the file straddles the cutoff"
                )
            if expired:
                plan.files.append(data_file)
                plan.partitions.setdefault(day, PartitionTotals(day)).add(data_file)
    return plan


def _commit_drop(table: Table, plan: TablePlan) -> Snapshot:
    """Commit one predicate delete of `__ingest_ts < cutoff`, refusing if it would rewrite.

    This is what `Table.delete` does for whole files, minus its copy-on-write fallback.
    PyIceberg retries a lost race with Pipelines internally by replaying the same file set
    on the new head; if that replay is invalid it raises ValidationException.
    """
    tx = table.transaction()
    producer = tx.update_snapshot(
        snapshot_properties={"hapsu.cleanup.job": "ttl", "hapsu.cleanup.ttl-cutoff-day": plan.cutoff.isoformat()}
    ).delete()
    producer.delete_by_predicate(LessThan(PARTITION_SOURCE, day_start_micros(plan.cutoff)))
    if producer.rewrites_needed:
        raise TtlError(
            f"PyIceberg cannot prove from column statistics that every file matching {PARTITION_SOURCE} < "
            f"{plan.cutoff.isoformat()} is entirely expired (missing {PARTITION_SOURCE} bounds or null counts?); "
            "a delete would rewrite data files, so nothing was committed"
        )
    if not producer.files_affected:
        raise TtlError("the plan lists expired files but PyIceberg's predicate delete matched none")
    producer.commit()
    committed = tx.commit_transaction()
    snapshot = committed.metadata.snapshot_by_id(producer.snapshot_id)
    if snapshot is None:
        raise TtlError(f"committed snapshot {producer.snapshot_id} not found in table metadata")
    return snapshot


def summary_dict(snapshot: Snapshot) -> dict[str, str]:
    summary = snapshot.summary
    if summary is None:
        return {}
    return {"operation": summary.operation.value, **summary.additional_properties}


def metadata_only_problems(summary: dict[str, str], plan: TablePlan) -> list[str]:
    """Problems that make a committed snapshot unacceptable. Empty means metadata-only."""
    problems: list[str] = []
    # PyIceberg's predicate delete labels a whole-file drop "delete" (observed locally and
    # on the Basin Catalog); a rewrite would be "overwrite".
    if summary.get("operation") != Operation.DELETE.value:
        problems.append(f"operation is {summary.get('operation')!r}, expected 'delete'")
    for key in ADDED_FIELDS:
        if int(summary.get(key, "0")) != 0:
            problems.append(f"{key}={summary[key]}, expected 0")
    if int(summary.get("deleted-records", "0")) != plan.rows:
        problems.append(f"deleted-records={summary.get('deleted-records', '0')}, expected {plan.rows}")
    return problems


def plan_differences(summary: dict[str, str], plan: TablePlan) -> list[str]:
    """File count and size differences from the plan. Reported, not failed on: PyIceberg
    picks the files at commit time and compaction may have regrouped the same rows."""
    expected = {"deleted-data-files": len(plan.files), "removed-files-size": plan.bytes}
    return [
        f"{key}={summary.get(key, '0')}, planned {want}"
        for key, want in expected.items()
        if int(summary.get(key, "0")) != want
    ]


BeforeCommit = Callable[[int, Table], None]
CatalogFactory = Callable[[], Catalog]


def run_table(
    catalog: Catalog,
    identifier: tuple[str, str],
    cutoff: date,
    *,
    dry_run: bool,
    max_attempts: int,
    backoff_seconds: float,
    before_commit: BeforeCommit | None = None,
    sleep: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """Apply the TTL to one table and describe the outcome.

    `before_commit(attempt, table)` runs after planning and before committing; it exists
    so tests can race a concurrent writer against the job.
    """
    started = time.monotonic()
    result: dict[str, Any] = {"table": ".".join(identifier)}
    timings_ms: dict[str, float] = {"load_ms": 0.0, "plan_ms": 0.0, "commit_ms": 0.0}
    manifest_stats: dict[str, int] = {"total": 0, "cache_hits": 0, "cache_bytes": 0}

    def attempt(n: int) -> tuple[TablePlan, Snapshot | None]:
        t_load = time.monotonic()
        table = catalog.load_table(identifier)  # fresh metadata on every attempt
        timings_ms["load_ms"] += (time.monotonic() - t_load) * 1000
        with _manifest_read_cache(table) as cache:
            try:
                t_plan = time.monotonic()
                try:
                    plan = plan_expired(table, cutoff)
                finally:
                    timings_ms["plan_ms"] += (time.monotonic() - t_plan) * 1000
                manifest_stats["total"] = plan.manifests_total
                if dry_run or not plan.files:
                    return plan, None
                if before_commit is not None:
                    before_commit(n, table)
                t_commit = time.monotonic()
                try:
                    snapshot = _commit_drop(table, plan)
                finally:
                    timings_ms["commit_ms"] += (time.monotonic() - t_commit) * 1000
                return plan, snapshot
            finally:
                manifest_stats["cache_hits"] += cache.hits
                manifest_stats["cache_bytes"] = cache.cached_bytes

    try:
        outcome = with_commit_retries(attempt, max_attempts=max_attempts, backoff_seconds=backoff_seconds, sleep=sleep)
    except NoSuchTableError:
        # Pipelines creates a table on its first write; a deployment that has not seen an
        # identify yet has no identity_edges table. Nothing can be old enough to drop.
        result.update(status="missing")
    except CommitRetriesExhausted as exc:
        result.update(status="error", error=str(exc), attempts=exc.attempts, conflicts=exc.conflicts)
    except Exception as exc:  # report and carry on with the next table
        result.update(status="error", error=error_text(exc))
    else:
        plan, snapshot = outcome.value
        result.update(plan.summary())
        result.update(attempts=outcome.attempts, conflicts=outcome.conflicts, read_snapshot_id=plan.snapshot_id)
        if not plan.files:
            result["status"] = "noop"
        elif snapshot is None:
            result["status"] = "would_drop"
        else:
            summary = summary_dict(snapshot)
            result["snapshot"] = {"id": snapshot.snapshot_id, "summary": summary}
            result["differences_from_plan"] = plan_differences(summary, plan)
            problems = metadata_only_problems(summary, plan)
            if problems:
                # The commit landed, so this cannot be undone here; fail loudly.
                result.update(status="error", error="snapshot is not metadata-only: " + "; ".join(problems))
            else:
                result["status"] = "dropped"
    result["timings_ms"] = {k: round(v, 1) for k, v in timings_ms.items()}
    result["manifests"] = manifest_stats
    result["duration_ms"] = round((time.monotonic() - started) * 1000, 1)
    return result


def run(
    catalog: Catalog,
    settings: Settings,
    *,
    as_of: date | None = None,
    retention_days: int,
    dry_run: bool,
    before_commit: BeforeCommit | None = None,
    sleep: Callable[[float], None] = time.sleep,
    catalog_factory: CatalogFactory | None = None,
) -> dict[str, Any]:
    """Apply the TTL to every configured table. Returns the job report payload.

    When `catalog_factory` is provided and multiple tables are configured, tables run
    concurrently using independent catalog sessions (`catalog` for the first table and
    `catalog_factory()` for each additional table) so `requests.Session` is never shared
    across threads.
    """
    started = time.monotonic()
    as_of = as_of or datetime.now(UTC).date()
    cutoff = cutoff_day(as_of, retention_days)
    payload: dict[str, Any] = {
        "job": "ttl",
        "ok": False,
        "dry_run": dry_run,
        "namespace": settings.namespace,
        "retention_days": retention_days,
        "as_of": as_of.isoformat(),
        "cutoff_day": cutoff.isoformat(),
        "rule": f"drop partitions with day({PARTITION_SOURCE}) < cutoff_day; cutoff_day itself is kept",
        "tables": [],
    }
    try:
        catalog.load_namespace_properties(settings.namespace)
    except NoSuchNamespaceError:
        payload["error"] = f"namespace {settings.namespace!r} does not exist"
    else:
        def _run_with(table_catalog: Catalog, name: str) -> dict[str, Any]:
            return run_table(
                table_catalog,
                (settings.namespace, name),
                cutoff,
                dry_run=dry_run,
                max_attempts=settings.commit_max_attempts,
                backoff_seconds=settings.commit_retry_backoff_seconds,
                before_commit=before_commit,
                sleep=sleep,
            )

        def _run_parallel_one(index_and_name: tuple[int, str]) -> dict[str, Any] | None:
            idx, name = index_and_name
            if idx == 0:
                return _run_with(catalog, name)
            try:
                table_catalog = catalog_factory()  # type: ignore[misc]
            except Exception:
                # Fall back to the already-connected primary catalog after table 0 finishes,
                # rather than turning a transient secondary handshake error into a terminal failure.
                return None
            return _run_with(table_catalog, name)

        indexed_tables = list(enumerate(settings.tables))
        if catalog_factory is not None and len(indexed_tables) > 1:
            with ThreadPoolExecutor(max_workers=len(indexed_tables)) as pool:
                results = list(pool.map(_run_parallel_one, indexed_tables))
            payload["tables"] = [
                res if res is not None else _run_with(catalog, name)
                for (_, name), res in zip(indexed_tables, results, strict=True)
            ]
        else:
            payload["tables"] = [_run_with(catalog, name) for _, name in indexed_tables]
        payload["ok"] = all(t["status"] != "error" for t in payload["tables"])
    payload["duration_ms"] = round((time.monotonic() - started) * 1000, 1)
    return payload
