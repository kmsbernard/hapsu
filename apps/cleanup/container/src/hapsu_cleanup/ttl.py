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

1. Plan (no writes): list live files whose partition day is before the cutoff, and
   refuse when a file's `__ingest_ts` bounds cross the cutoff, a file is not under a
   `day(__ingest_ts)` spec, or a delete file sits in a partition to be dropped.
2. Commit with PyIceberg's public predicate delete (`update_snapshot().delete()` with
   `__ingest_ts < cutoff 00:00 UTC`). PyIceberg picks the files from column statistics.
   Unlike `Table.delete`, which would silently copy-on-write any file it cannot prove
   fully expired, the job reads the producer's `rewrites_needed` first and refuses
   without committing. A file whose statistics are missing (no `__ingest_ts` upper bound
   or null count) therefore stops the job rather than being rewritten.
3. Check the committed snapshot summary: nothing added, `deleted-records` equals the plan.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any

from pyiceberg.catalog import Catalog
from pyiceberg.conversions import from_bytes
from pyiceberg.exceptions import NoSuchNamespaceError, NoSuchTableError
from pyiceberg.expressions import LessThan
from pyiceberg.manifest import DataFile, ManifestContent
from pyiceberg.table import Table
from pyiceberg.table.snapshots import Operation, Snapshot
from pyiceberg.transforms import DayTransform

from hapsu_cleanup.config import ConfigError, Settings
from hapsu_cleanup.report import error_text
from hapsu_cleanup.retry import CommitRetriesExhausted, with_commit_retries

PARTITION_SOURCE = "__ingest_ts"
EPOCH = date(1970, 1, 1)
MICROS_PER_DAY = 86_400_000_000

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

    for manifest in snapshot.manifests(table.io):
        for entry in manifest.fetch_manifest_entry(table.io, discard_deleted=True):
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

    def attempt(n: int) -> tuple[TablePlan, Snapshot | None]:
        table = catalog.load_table(identifier)  # fresh metadata on every attempt
        plan = plan_expired(table, cutoff)
        if dry_run or not plan.files:
            return plan, None
        if before_commit is not None:
            before_commit(n, table)
        return plan, _commit_drop(table, plan)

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
) -> dict[str, Any]:
    """Apply the TTL to every configured table. Returns the job report payload."""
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
        for name in settings.tables:
            payload["tables"].append(
                run_table(
                    catalog,
                    (settings.namespace, name),
                    cutoff,
                    dry_run=dry_run,
                    max_attempts=settings.commit_max_attempts,
                    backoff_seconds=settings.commit_retry_backoff_seconds,
                    before_commit=before_commit,
                    sleep=sleep,
                )
            )
        payload["ok"] = all(t["status"] != "error" for t in payload["tables"])
    payload["duration_ms"] = round((time.monotonic() - started) * 1000, 1)
    return payload
