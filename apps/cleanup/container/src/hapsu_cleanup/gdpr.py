"""Weekly GDPR batch delete (brief 6.4 "[주간 일괄 배치] GDPR 유저 삭제").

The job deletes every queued user from `events` and `identity_edges` in one weekly batch,
copy-on-write, in units a caller can run one at a time (each idempotent, state kept in
the store so a killed container loses at most one unit):

    plan                 claim the queue into a batch, resolve every request against
                         identity_edges (gdpr_predicate), list one unit per closed partition
    pause                record each table's compaction setting, then disable it and wait
                         until no compaction run is in progress
    rewrite <table/day>  phase 1: read every live file of one closed partition and write
                         replacement files without the deleted rows. Nothing is committed.
    commit <table>       phase 2: reload the table, check the partitions still hold exactly
                         the files that were read, then one atomic overwrite that removes
                         those files and adds the replacements
    finalize             restore compaction and verify it, write the report, mark the batch
                         done, carry over users with rows in partitions that were still open
    abort                delete replacement files that were never committed, restore compaction

`run` executes all of them in one process and always restores compaction, also on
SIGTERM/SIGINT. Only partitions whose day ended at least 48 hours before the plan are
rewritten (brief: "48시간 이전 닫힌 파티션 대상"); matches in newer partitions are listed as
`deferred` and the users are carried into the next batch.
"""

from __future__ import annotations

import json
import resource
import secrets
import signal
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from pyiceberg.catalog import Catalog
from pyiceberg.exceptions import CommitFailedException, NoSuchTableError, ValidationException
from pyiceberg.expressions import AlwaysTrue, And, BooleanExpression, GreaterThanOrEqual, LessThan
from pyiceberg.io.pyarrow import ArrowScan, parquet_file_to_data_file, schema_to_pyarrow
from pyiceberg.manifest import DataFile, ManifestContent
from pyiceberg.table import FileScanTask, Table
from pyiceberg.table.snapshots import Snapshot, ancestors_of
from pyiceberg.transforms import DayTransform

from hapsu_cleanup.config import Settings
from hapsu_cleanup.gdpr_predicate import (
    Edge,
    Target,
    apply_tombstones,
    edges_actions,
    events_match,
    project_sets,
    resolve_targets,
)
from hapsu_cleanup.gdpr_queue import (
    INDEX_KEY,
    QUEUE_KEY,
    BatchEntry,
    DeleteRequest,
    Index,
    parse_queue,
    render_queue,
)
from hapsu_cleanup.maintenance import CompactionState, MaintenanceClient, wait_not_running
from hapsu_cleanup.report import error_text, utc_now_iso
from hapsu_cleanup.retry import CommitRetriesExhausted, with_commit_retries
from hapsu_cleanup.store import ObjectStore, PreconditionFailed

STATE_FORMAT = "hapsu-gdpr-batch"
STATE_VERSION = 1
PARTITION_SOURCE = "__ingest_ts"
EPOCH = date(1970, 1, 1)
MICROS_PER_DAY = 86_400_000_000
CLOSED_AFTER = timedelta(hours=48)
EVENTS, EDGES = "events", "identity_edges"
# Commit order: events first, so the edges that justified a deletion outlive it.
TABLE_ORDER = (EVENTS, EDGES)
SNAPSHOT_JOB = "hapsu.cleanup.job"
SNAPSHOT_BATCH = "hapsu.cleanup.gdpr-batch"
QUEUE_CAS_ATTEMPTS = 8


class GdprError(RuntimeError):
    """The batch cannot proceed safely. Nothing was committed by the failing unit."""


class StalePrepare(GdprError):
    """A prepared partition no longer holds the files it was prepared from; rewrite it again."""

    def __init__(self, units: list[str]) -> None:
        super().__init__(f"partitions changed since they were rewritten, run rewrite again: {units}")
        self.units = units


class Terminated(BaseException):
    """SIGTERM received; raised so that `finally` blocks restore compaction."""


@dataclass
class Hooks:
    """Test seams. `before_commit(table_name, attempt, table)` runs right before the commit."""

    before_commit: Callable[[str, int, Table], None] | None = None
    after_unit: Callable[[str, str], None] | None = None  # (action, unit) after state is saved


@dataclass
class GdprContext:
    catalog: Catalog
    settings: Settings
    store: ObjectStore
    maintenance: MaintenanceClient | None
    compaction_wait_seconds: float = 900.0
    compaction_poll_seconds: float = 15.0
    # An open batch without state younger than this may still be in the middle of plan.
    planning_grace_seconds: float = 900.0
    sleep: Callable[[float], None] = time.sleep
    hooks: Hooks = field(default_factory=Hooks)

    def identifier(self, table_name: str) -> tuple[str, str]:
        return (self.settings.namespace, table_name)

    def load(self, table_name: str) -> Table | None:
        try:
            return self.catalog.load_table(self.identifier(table_name))
        except NoSuchTableError:
            return None


# ---------------------------------------------------------------- state persistence


@dataclass
class Batch:
    state: dict[str, Any]
    etag: str

    @property
    def batch_id(self) -> str:
        return self.state["batch_id"]

    def targets(self) -> list[Target]:
        return [Target.from_dict(t) for t in self.state["targets"]]

    def units_of(self, table_name: str) -> list[dict[str, Any]]:
        return [u for u in self.state["units"].values() if u["table"] == table_name]


def _state_key(batch_id: str) -> str:
    return f"batches/{batch_id}/state.json"


def _report_key(batch_id: str) -> str:
    return f"batches/{batch_id}/report.json"


def _dump(doc: dict[str, Any]) -> bytes:
    return (json.dumps(doc, indent=2, ensure_ascii=False, default=str) + "\n").encode()


def load_batch(ctx: GdprContext, batch_id: str) -> Batch:
    obj = ctx.store.get(_state_key(batch_id))
    if obj is None:
        raise GdprError(f"batch {batch_id} has no state")
    state = json.loads(obj.data)
    if state.get("format") != STATE_FORMAT or state.get("version") != STATE_VERSION:
        raise GdprError(f"batch {batch_id} state has an unknown format")
    return Batch(state, obj.etag)


def save_batch(ctx: GdprContext, batch: Batch) -> None:
    try:
        batch.etag = ctx.store.put(_state_key(batch.batch_id), _dump(batch.state), if_match=batch.etag)
    except PreconditionFailed:
        raise GdprError(f"batch {batch.batch_id} state was changed by another process") from None


def load_index(ctx: GdprContext) -> tuple[Index, str | None]:
    obj = ctx.store.get(INDEX_KEY)
    if obj is None:
        return Index(), None
    return Index.from_bytes(obj.data), obj.etag


def save_index(ctx: GdprContext, index: Index, etag: str | None) -> str:
    try:
        if etag is None:
            return ctx.store.put(INDEX_KEY, index.to_bytes(), if_none_match=True)
        return ctx.store.put(INDEX_KEY, index.to_bytes(), if_match=etag)
    except PreconditionFailed:
        raise GdprError("index.json changed concurrently: is another GDPR job running?") from None


def _peak_memory_mb() -> float:
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return round(peak / (1024 * 1024) if sys.platform == "darwin" else peak / 1024, 1)


def _note_unit(batch: Batch, action: str, started: float) -> dict[str, Any]:
    stats = {"action": action, "duration_ms": round((time.monotonic() - started) * 1000, 1), "peak_memory_mb": _peak_memory_mb()}
    batch.state["peak_memory_mb"] = max(batch.state.get("peak_memory_mb", 0.0), stats["peak_memory_mb"])
    return stats


# ---------------------------------------------------------------- partitions and files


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


def live_files_by_day(table: Table) -> dict[date, list[DataFile]]:
    """Live data files grouped by partition day. Refuses what a CoW rewrite cannot handle."""
    snapshot = table.current_snapshot()
    if snapshot is None:
        return {}
    pos = _day_position(table)
    default_spec = table.metadata.default_spec_id
    out: dict[date, list[DataFile]] = {}
    for manifest in snapshot.manifests(table.io):
        for entry in manifest.fetch_manifest_entry(table.io, discard_deleted=True):
            df = entry.data_file
            if manifest.content != ManifestContent.DATA:
                raise GdprError(f"delete file {df.file_path}: v0 tables are copy-on-write and should have none")
            if df.spec_id != default_spec:
                raise GdprError(f"{df.file_path} uses partition spec {df.spec_id}, not the current spec {default_spec}")
            ordinal = df.partition[pos]
            if ordinal is None:
                raise GdprError(f"{df.file_path} has a null {PARTITION_SOURCE} partition")
            out.setdefault(EPOCH + timedelta(days=ordinal), []).append(df)
    for files in out.values():
        files.sort(key=lambda f: f.file_path)
    return out


def read_file(table: Table, data_file: DataFile) -> pa.Table:
    """Every row of one data file, projected onto the current table schema."""
    arrow = ArrowScan(table.metadata, table.io, table.schema(), AlwaysTrue()).to_table([FileScanTask(data_file)])
    if arrow.num_rows != data_file.record_count:
        raise GdprError(f"{data_file.file_path}: read {arrow.num_rows} rows, manifest says {data_file.record_count}")
    return arrow


def _actions(table_name: str, arrow: pa.Table, targets: list[Target]) -> tuple[pa.ChunkedArray, pa.Table]:
    """Return (delete mask, rows after tombstones). Rows to keep are `rows.filter(~mask)`."""
    sets = project_sets(targets)
    if table_name == EVENTS:
        return events_match(arrow, sets), arrow
    if table_name == EDGES:
        delete, stone, values = edges_actions(arrow, sets)
        return delete, apply_tombstones(arrow, stone, values)
    raise GdprError(f"no deletion rule for table {table_name!r}")


def _tombstoned(before: pa.Table, after: pa.Table) -> int:
    if before is after or "to_id" not in before.column_names:
        return 0
    return int(pc.sum(pc.not_equal(before["to_id"], after["to_id"])).as_py() or 0)


def committed_snapshot(table: Table, batch_id: str) -> Snapshot | None:
    """This batch's commit on the table's main history, if it landed."""
    for snap in ancestors_of(table.current_snapshot(), table.metadata):
        if snap.summary is not None and snap.summary.additional_properties.get(SNAPSHOT_BATCH) == batch_id:
            return snap
    return None


def _count_matches(table: Table, table_name: str, files: list[DataFile], targets: list[Target]) -> int:
    total = 0
    for df in files:
        arrow = read_file(table, df)
        mask, after = _actions(table_name, arrow, targets)
        total += int(pc.sum(mask).as_py() or 0) + _tombstoned(arrow, after)
    return total


def _target_key(t: Target) -> str:
    return f"{t.project_id}\x00{t.user_id}"


def deferred_matches(ctx: GdprContext, batch: Batch, targets: list[Target]) -> tuple[list[dict[str, Any]], set[str]]:
    """Matching rows of `targets` in partitions that were still open at plan time.

    Returns the rows per (table, day) and the keys of the targets that have any. Each file is
    read once; the match is evaluated per target so carry-over keeps only those that need it.
    """
    through = date.fromisoformat(batch.state["eligible_through_day"])
    out: list[dict[str, Any]] = []
    with_rows: set[str] = set()
    if not targets:
        return out, with_rows
    for table_name in batch.state["tables"]:
        table = ctx.load(table_name)
        if table is None:
            continue
        for day, files in sorted(live_files_by_day(table).items()):
            if day <= through:
                continue
            n = 0
            for df in files:
                arrow = read_file(table, df)
                for t in targets:
                    mask, after = _actions(table_name, arrow, [t])
                    hits = int(pc.sum(mask).as_py() or 0) + _tombstoned(arrow, after)
                    if hits:
                        with_rows.add(_target_key(t))
                mask, after = _actions(table_name, arrow, targets)
                n += int(pc.sum(mask).as_py() or 0) + _tombstoned(arrow, after)
            if n:
                out.append({"table": table_name, "day": day.isoformat(), "matched_rows": n})
    return out, with_rows


# ---------------------------------------------------------------- plan


def _read_edges(ctx: GdprContext, projects: set[str]) -> list[Edge]:
    table = ctx.load(EDGES)
    if table is None or table.current_snapshot() is None:
        return []
    arrow = table.scan(selected_fields=("project_id", "from_id", "to_id", "edge_type")).to_arrow()
    keep = pc.is_in(arrow["project_id"], value_set=pa.array(sorted(projects), type=pa.string()))
    arrow = arrow.filter(pc.fill_null(keep, False))
    return [
        Edge(r["project_id"], r["from_id"], r["to_id"], r["edge_type"])
        for r in arrow.to_pylist()
        if r["from_id"] is not None and r["to_id"] is not None
    ]


def _remove_claimed_from_queue(ctx: GdprContext, claimed: set[str]) -> int:
    """Drop claimed request IDs from queue.json with compare-and-swap. Requests appended
    concurrently by `queue-delete-user` survive because every attempt re-reads."""
    for _ in range(QUEUE_CAS_ATTEMPTS):
        obj = ctx.store.get(QUEUE_KEY)
        if obj is None:
            return 0
        requests = parse_queue(obj.data)
        keep = [r for r in requests if r.request_id not in claimed]
        if len(keep) == len(requests):
            return 0
        try:
            ctx.store.put(QUEUE_KEY, render_queue(keep), if_match=obj.etag)
            return len(requests) - len(keep)
        except PreconditionFailed:
            continue
    raise GdprError("queue.json kept changing while claimed requests were being removed")


def _heal_unplanned_batch(ctx: GdprContext, index: Index, etag: str | None) -> tuple[Index, str | None]:
    """The open batch has an index entry but no state: a plan died between the two writes.

    Its requests never left the queue (that happens after the state is written), so the
    entry is dropped and carried batches it had taken over are handed back. A younger entry
    may belong to a plan that is still running; that is refused rather than disturbed.
    """
    entry = index.entry(index.open_batch or "")
    if entry is None:
        raise GdprError("index.json names an open batch it does not list")
    age = (datetime.now(UTC) - datetime.fromisoformat(entry.created_at)).total_seconds()
    if age < ctx.planning_grace_seconds:
        raise GdprError(f"batch {entry.batch_id} is being planned by another run ({round(age)}s ago); try again later")
    index.batches.remove(entry)
    index.open_batch = None
    for other in index.batches:
        if other.carried_by == entry.batch_id:
            other.carried_by = None
            other.carry_over = True
    new_etag = save_index(ctx, index, etag)
    return index, new_etag


def _plan_summary(batch: Batch, status: str) -> dict[str, Any]:
    s = batch.state
    return {
        "job": "gdpr",
        "action": "plan",
        "ok": True,
        "status": status,
        "batch_id": batch.batch_id,
        "phase": s["phase"],
        "eligible_through_day": s["eligible_through_day"],
        "requests": len(s["requests"]),
        "targets": len(s["targets"]),
        "conflicts": sum(len(t["conflicts"]) for t in s["targets"]),
        "units": [k for k, u in s["units"].items() if u["status"] not in ("committed",)],
        "unit_count": len(s["units"]),
        "tables": s["tables"],
    }


def plan(ctx: GdprContext, *, queue_file: bytes | None = None, now: datetime | None = None) -> dict[str, Any]:
    """Claim pending requests into a new batch, or return the batch that is still open."""
    started = time.monotonic()
    index, index_etag = load_index(ctx)
    if index.open_batch and ctx.store.get(_state_key(index.open_batch)) is None:
        index, index_etag = _heal_unplanned_batch(ctx, index, index_etag)
    if index.open_batch:
        batch = load_batch(ctx, index.open_batch)
        if queue_file is None:
            _remove_claimed_from_queue(ctx, index.claimed_request_ids())
        return _plan_summary(batch, "resumed")

    claimed = index.claimed_request_ids()
    if queue_file is not None:
        incoming = parse_queue(queue_file)
    else:
        obj = ctx.store.get(QUEUE_KEY)
        incoming = parse_queue(obj.data) if obj is not None else []
    pending: list[DeleteRequest] = [r for r in incoming if r.request_id not in claimed]
    now = now or datetime.now(UTC)
    through = eligible_through(now)
    # A carried batch is planned again once one of its deferred partitions has closed.
    carry_entries: list[BatchEntry] = []
    carried: list[Target] = []
    waiting_carry = 0
    for entry in (b for b in index.batches if b.carry_over):
        old = load_batch(ctx, entry.batch_id)
        deferred_days = [date.fromisoformat(d["day"]) for d in old.state.get("deferred_at_finalize", [])]
        if any(d <= through for d in deferred_days):
            carry_entries.append(entry)
            carried.extend(old.targets())
        else:
            waiting_carry += 1
    if not pending and not carried:
        removed = _remove_claimed_from_queue(ctx, claimed) if queue_file is None else 0
        return {"job": "gdpr", "action": "plan", "ok": True, "status": "empty",
                "stale_requests_removed": removed, "carry_over_waiting": waiting_carry}  # fmt: skip

    batch_id = f"{now:%Y%m%dT%H%M%SZ}-{secrets.token_hex(3)}"
    targets = resolve_targets(
        [(r.request_id, r.project_id, r.user_id) for r in pending],
        _read_edges(ctx, {r.project_id for r in pending} | {t.project_id for t in carried}),
        carried=carried,
    )
    tables: list[str] = []
    units: dict[str, dict[str, Any]] = {}
    for table_name in TABLE_ORDER:
        if table_name not in ctx.settings.tables:
            continue
        table = ctx.load(table_name)
        if table is None:
            continue
        tables.append(table_name)
        for day in sorted(d for d in live_files_by_day(table) if d <= through):
            key = f"{table_name}/{day.isoformat()}"
            units[key] = {"table": table_name, "day": day.isoformat(), "status": "pending", "intended_paths": []}
    requests = [r.as_dict() for r in pending]
    for entry in carry_entries:
        for t in carried:
            for rid in t.request_ids:
                if rid not in {r["request_id"] for r in requests}:
                    requests.append({"request_id": rid, "carried_from": entry.batch_id})
    state: dict[str, Any] = {
        "format": STATE_FORMAT,
        "version": STATE_VERSION,
        "batch_id": batch_id,
        "created_at": now.isoformat(timespec="seconds"),
        "eligible_through_day": through.isoformat(),
        "phase": "planned",
        "namespace": ctx.settings.namespace,
        "tables": tables,
        "requests": requests,
        "targets": [t.as_dict() for t in targets],
        "carried_from": [e.batch_id for e in carry_entries],
        "units": units,
        "compaction": {},
        "commits": {},
        "history": [],
    }
    # Write order: the index reference first, then the state. A state object therefore never
    # exists without index.json pointing at it; a crash in between leaves an index entry
    # without state, which the next plan removes (_heal_unplanned_batch). The queue is
    # cleaned only after the state exists, so the requests are still queued in that case.
    index.batches.append(
        BatchEntry(batch_id=batch_id, status="open", request_ids=[r.request_id for r in pending], created_at=utc_now_iso())
    )
    index.open_batch = batch_id
    for entry in carry_entries:
        entry.carry_over = False
        entry.carried_by = batch_id
    save_index(ctx, index, index_etag)
    batch = Batch(state, "")
    batch.etag = ctx.store.put(_state_key(batch_id), _dump(state), if_none_match=True)
    for entry in carry_entries:  # their identifiers now live in the new batch only
        _scrub_state(ctx, load_batch(ctx, entry.batch_id))
    if queue_file is None:
        _remove_claimed_from_queue(ctx, index.claimed_request_ids())
    state["history"].append(_note_unit(batch, "plan", started))
    save_batch(ctx, batch)
    return _plan_summary(batch, "planned")


# ---------------------------------------------------------------- compaction


def _require_maintenance(ctx: GdprContext) -> MaintenanceClient:
    if ctx.maintenance is None:
        raise GdprError("no compaction control configured; the GDPR job will not rewrite with compaction on")
    return ctx.maintenance


def pause(ctx: GdprContext, batch_id: str) -> dict[str, Any]:
    """Disable automatic compaction on every table of the batch (idempotent).

    The setting found before the first pause is saved *before* disabling, so a resumed
    pause never mistakes its own "disabled" for the original setting.
    """
    started = time.monotonic()
    batch = load_batch(ctx, batch_id)
    if batch.state["phase"] == "finalized":
        return {"job": "gdpr", "action": "pause", "ok": True, "status": "noop", "batch_id": batch_id}
    client = _require_maintenance(ctx)
    ns = ctx.settings.namespace
    for table_name in batch.state["tables"]:
        record = batch.state["compaction"].setdefault(table_name, {})
        if "before" not in record:
            record["before"] = client.get_compaction(ns, table_name).as_dict()
            record["restored"] = False
            save_batch(ctx, batch)
        if client.get_compaction(ns, table_name).state != "disabled":
            client.set_compaction(ns, table_name, "disabled")
        current, waited = wait_not_running(
            client,
            ns,
            table_name,
            timeout_seconds=ctx.compaction_wait_seconds,
            poll_seconds=ctx.compaction_poll_seconds,
            sleep=ctx.sleep,
        )
        record.update(paused=current.as_dict(), paused_at=utc_now_iso(), waited_s=round(waited, 1), restored=False)
        record.pop("after", None)
        save_batch(ctx, batch)
    batch.state["phase"] = "paused"
    batch.state["history"].append(_note_unit(batch, "pause", started))
    save_batch(ctx, batch)
    return {"job": "gdpr", "action": "pause", "ok": True, "status": "paused", "batch_id": batch_id, "compaction": batch.state["compaction"]}


def restore_compaction(ctx: GdprContext, batch: Batch) -> dict[str, Any]:
    """Put every paused table back to its saved setting and read it back (idempotent)."""
    if not batch.state["compaction"]:
        return {}
    client = _require_maintenance(ctx)
    ns = ctx.settings.namespace
    problems: list[str] = []
    for table_name, record in batch.state["compaction"].items():
        before = record.get("before")
        if before is None:
            continue
        want = CompactionState.from_dict(before)
        try:
            if client.get_compaction(ns, table_name).state != want.state:
                client.set_compaction(ns, table_name, want.state, want.target_size_mb)
            after = client.get_compaction(ns, table_name)
        except Exception as exc:
            problems.append(f"{table_name}: {error_text(exc)}")
            continue
        record["after"] = after.as_dict()
        record["restored"] = after.state == want.state
        if not record["restored"]:
            problems.append(f"{table_name}: compaction is {after.state}, expected {want.state}")
    save_batch(ctx, batch)
    if problems:
        raise GdprError("compaction was not restored: " + "; ".join(problems))
    return batch.state["compaction"]


# ---------------------------------------------------------------- phase 1: rewrite


def _replacement_path(table: Table, batch_id: str, day: str, index: int) -> str:
    return f"{table.location().rstrip('/')}/data/hapsu-gdpr-{batch_id}/{day}/{index:05d}.parquet"


def _write_replacement(table: Table, rows: pa.Table, path: str, source: DataFile) -> DataFile:
    arrow_schema = schema_to_pyarrow(table.schema())
    with table.io.new_output(path).create(overwrite=True) as stream:
        pq.write_table(rows.cast(arrow_schema), stream, compression="zstd")
    data_file = parquet_file_to_data_file(table.io, table.metadata, path)
    if data_file.record_count != rows.num_rows or data_file.partition != source.partition:
        raise GdprError(f"replacement for {source.file_path} does not match its source partition or row count")
    return data_file


def _live_paths(table: Table) -> set[str]:
    return {f.file_path for files in live_files_by_day(table).values() for f in files}


def _commit_landed(table: Table, batch: Batch, table_name: str) -> int | None:
    """Snapshot ID (or -1 if unknown) when this batch's commit for the table is in the table:
    its tagged snapshot is in the history, or one of its replacement files is live (the
    history may have expired, the files cannot have been committed any other way)."""
    snap = committed_snapshot(table, batch.batch_id)
    if snap is not None:
        return snap.snapshot_id
    ours = {p for u in batch.units_of(table_name) for p in u.get("intended_paths", [])}
    if ours and ours & _live_paths(table):
        return -1
    return None


def _committed_elsewhere(ctx: GdprContext, batch: Batch, table: Table, table_name: str) -> bool:
    """True when this batch's commit for the table already landed (for example the process
    died after the commit but before saving state); marks the units committed."""
    snapshot_id = _commit_landed(table, batch, table_name)
    if snapshot_id is None:
        return False
    for unit in batch.units_of(table_name):
        unit["status"] = "committed"
    batch.state["commits"].setdefault(table_name, {"snapshot_id": snapshot_id, "recovered": True})
    save_batch(ctx, batch)
    return True


def rewrite(ctx: GdprContext, batch_id: str, unit_key: str) -> dict[str, Any]:
    """Phase 1 for one partition: write replacement files, commit nothing (idempotent)."""
    started = time.monotonic()
    batch = load_batch(ctx, batch_id)
    unit = batch.state["units"].get(unit_key)
    if unit is None:
        raise GdprError(f"batch {batch_id} has no unit {unit_key!r}")
    result = {"job": "gdpr", "action": "rewrite", "ok": True, "batch_id": batch_id, "unit": unit_key}
    if unit["status"] == "committed":
        return {**result, "status": "noop"}
    if batch.state["phase"] != "paused":
        raise GdprError(f"batch {batch_id} is {batch.state['phase']}: run pause before rewrite")
    table_name, day = unit["table"], unit["day"]
    table = ctx.load(table_name)
    if table is None:
        raise GdprError(f"table {table_name} disappeared")
    if _committed_elsewhere(ctx, batch, table, table_name):
        return {**result, "status": "noop"}

    files = live_files_by_day(table).get(date.fromisoformat(day), [])
    paths = [f.file_path for f in files]
    if unit["status"] in ("prepared", "skipped") and unit.get("partition_files") == paths and all(
        table.io.new_input(r["path"]).exists() for r in unit.get("replacements", [])
    ):
        return {**result, "status": "noop", "unit_status": unit["status"]}

    targets = batch.targets()
    # Files from an earlier attempt of this unit are uncommitted (checked above): remove them
    # so a smaller second attempt leaves no stray file behind.
    _delete_paths(table, unit.get("intended_paths", []))
    intended = [_replacement_path(table, batch_id, day, i) for i in range(len(files))]
    unit["intended_paths"] = sorted(set(unit.get("intended_paths", [])) | set(intended))
    unit["status"] = "pending"
    save_batch(ctx, batch)  # write-ahead: abort can find every path this unit may write

    sources: list[dict[str, Any]] = []
    replacements: list[dict[str, Any]] = []
    matched = tombstoned = bytes_read = bytes_written = 0
    for i, df in enumerate(files):
        arrow = read_file(table, df)
        bytes_read += df.file_size_in_bytes
        mask, rows = _actions(table_name, arrow, targets)
        n_deleted = int(pc.sum(mask).as_py() or 0)
        n_stoned = _tombstoned(arrow, rows)
        if n_deleted == 0 and n_stoned == 0:
            continue
        kept = rows.filter(pc.invert(mask))
        if kept.num_rows + n_deleted != df.record_count:
            raise GdprError(f"{df.file_path}: kept + deleted != rows in file")
        source = {"path": df.file_path, "records": df.record_count, "bytes": df.file_size_in_bytes, "deleted": n_deleted}
        if kept.num_rows:
            new = _write_replacement(table, kept, intended[i], df)
            replacements.append({"path": new.file_path, "records": new.record_count, "bytes": new.file_size_in_bytes})
            bytes_written += new.file_size_in_bytes
            source["replacement"] = new.file_path
        sources.append(source)
        matched += n_deleted
        tombstoned += n_stoned

    snap = table.current_snapshot()
    unit.update(
        status="prepared" if sources else "skipped",
        read_snapshot_id=snap.snapshot_id if snap else None,
        partition_files=paths,
        sources=sources,
        replacements=replacements,
        rows_deleted=matched,
        rows_tombstoned=tombstoned,
        files_read=len(files),
        bytes_read=bytes_read,
        bytes_written=bytes_written,
        prepared_at=utc_now_iso(),
    )
    batch.state["history"].append({**_note_unit(batch, "rewrite", started), "unit": unit_key})
    save_batch(ctx, batch)
    if ctx.hooks.after_unit:
        ctx.hooks.after_unit("rewrite", unit_key)
    return {**result, "status": unit["status"], "rows_deleted": matched, "rows_tombstoned": tombstoned,
            "bytes_read": bytes_read, "bytes_written": bytes_written}  # fmt: skip


# ---------------------------------------------------------------- phase 2: commit


def _delete_paths(table: Table | None, paths: list[str]) -> list[str]:
    """Delete files this batch wrote. Refuses outright if any of them is live in the table."""
    removed: list[str] = []
    if table is None or not paths:
        return removed
    live = _live_paths(table.refresh())
    if referenced := sorted(set(paths) & live):
        raise GdprError(f"refusing to delete {len(referenced)} replacement files that the table references")
    for path in paths:
        if table.io.new_input(path).exists():
            table.io.delete(path)
            removed.append(path)
    return removed


def _discard_uncommitted(ctx: GdprContext, batch: Batch, table_name: str) -> list[str]:
    """Delete every replacement file this batch may have written for the table, after
    confirming its commit did not land. Units go back to pending."""
    table = ctx.load(table_name)
    if table is not None and _committed_elsewhere(ctx, batch, table, table_name):
        return []
    removed: list[str] = []
    for unit in batch.units_of(table_name):
        if unit["status"] == "committed":
            continue
        removed += _delete_paths(table, unit.get("intended_paths", []))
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


def commit(ctx: GdprContext, batch_id: str, table_name: str) -> dict[str, Any]:
    """Phase 2 for one table: one atomic overwrite of every prepared partition (idempotent)."""
    started = time.monotonic()
    batch = load_batch(ctx, batch_id)
    result: dict[str, Any] = {"job": "gdpr", "action": "commit", "ok": True, "batch_id": batch_id, "table": table_name}
    units = batch.units_of(table_name)
    if table_name not in batch.state["tables"]:
        raise GdprError(f"batch {batch_id} has no table {table_name!r}")
    if units and all(u["status"] == "committed" for u in units) or table_name in batch.state["commits"]:
        return {**result, "status": "noop"}
    if batch.state["phase"] != "paused":
        raise GdprError(f"batch {batch_id} is {batch.state['phase']}: run pause before commit")
    if table_name == EDGES and any(u["status"] != "committed" for u in batch.units_of(EVENTS) if u["status"] != "skipped"):
        raise GdprError("commit events before identity_edges")
    not_ready = [k for k, u in batch.state["units"].items() if u["table"] == table_name and u["status"] == "pending"]
    if not_ready:
        raise GdprError(f"partitions not rewritten yet: {not_ready}")
    table = ctx.load(table_name)
    if table is None:
        raise GdprError(f"table {table_name} disappeared")
    if _committed_elsewhere(ctx, batch, table, table_name):
        return {**result, "status": "noop"}

    prepared = [u for u in units if u["status"] == "prepared"]
    if not prepared:
        for u in units:
            u["status"] = "committed"
        batch.state["commits"][table_name] = {"snapshot_id": None, "status": "nothing_to_delete"}
        save_batch(ctx, batch)
        return {**result, "status": "nothing_to_delete"}

    def attempt(n: int) -> tuple[Snapshot, int, float]:
        tbl = ctx.catalog.load_table(ctx.identifier(table_name))  # phase 2 starts from a fresh head
        live = live_files_by_day(tbl)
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
                producer.append_data_file(parquet_file_to_data_file(tbl.io, tbl.metadata, r["path"]))
        producer.commit()
        committed = tx.commit_transaction()
        snap = committed.metadata.snapshot_by_id(producer.snapshot_id)
        if snap is None:
            raise GdprError(f"committed snapshot {producer.snapshot_id} not found")
        return snap, head.snapshot_id if head else 0, (time.monotonic() - t0) * 1000

    try:
        outcome = with_commit_retries(
            attempt,
            max_attempts=ctx.settings.commit_max_attempts,
            backoff_seconds=ctx.settings.commit_retry_backoff_seconds,
            sleep=ctx.sleep,
        )
    except StalePrepare as exc:
        for u in prepared:
            if f"{table_name}/{u['day']}" in exc.units:
                _delete_paths(table, u.get("intended_paths", []))
                u.update(status="pending", sources=[], replacements=[], partition_files=None)
        save_batch(ctx, batch)
        raise
    except (CommitFailedException, ValidationException, CommitRetriesExhausted, GdprError) as exc:
        # The commit did not land (PyIceberg only raises these when it is sure); the
        # replacement files are orphans now. Remove them so the table bucket stays clean.
        removed = _discard_uncommitted(ctx, batch, table_name)
        raise GdprError(f"commit of {table_name} failed, {len(removed)} replacement files removed: {error_text(exc)}") from exc

    snap, head_at_commit, commit_ms = outcome.value
    summary = {"operation": snap.summary.operation.value, **snap.summary.additional_properties} if snap.summary else {}
    expected_deleted = sum(s["records"] for u in prepared for s in u["sources"])
    expected_added = sum(r["records"] for u in prepared for r in u["replacements"])
    problems = []
    if int(summary.get("deleted-records", "0")) != expected_deleted:
        problems.append(f"deleted-records={summary.get('deleted-records')}, expected {expected_deleted}")
    if int(summary.get("added-records", "0")) != expected_added:
        problems.append(f"added-records={summary.get('added-records')}, expected {expected_added}")
    for u in units:
        u["status"] = "committed"
        referenced = {r["path"] for r in u.get("replacements", [])}
        _delete_paths(table, [p for p in u.get("intended_paths", []) if p not in referenced])
    read_ids = {u["read_snapshot_id"] for u in prepared}
    batch.state["commits"][table_name] = {
        "snapshot_id": snap.snapshot_id,
        "parent_snapshot_id": snap.parent_snapshot_id,
        "summary": summary,
        "commit_ms": round(commit_ms, 1),
        "attempts": outcome.attempts,
        "conflicts": outcome.conflicts,
        # Did the table head move between phase 1 (reading files) and phase 2 (commit)?
        "snap_changed": any(rid != head_at_commit for rid in read_ids) or snap.parent_snapshot_id != head_at_commit,
        "head_moved_during_commit": snap.parent_snapshot_id != head_at_commit,
        "problems": problems,
    }
    batch.state["history"].append({**_note_unit(batch, "commit", started), "table": table_name})
    save_batch(ctx, batch)
    if ctx.hooks.after_unit:
        ctx.hooks.after_unit("commit", table_name)
    if problems:
        raise GdprError(f"{table_name} committed but the snapshot summary disagrees with the plan: {problems}")
    return {**result, "status": "committed", **batch.state["commits"][table_name]}


# ---------------------------------------------------------------- finalize / abort


def _scrub_state(ctx: GdprContext, batch: Batch, keep: set[str] | None = None) -> None:
    """Drop user identifiers from a finished batch's state; keep request IDs and counts.

    `keep` names targets (`_target_key`) that carry-over still needs: their resolution stays
    until the next batch takes them over (and scrubs this state again). Everything else the
    batch wrote (report.json, index.json, the unit records) never holds identifiers, and
    R2 keeps no earlier object versions, so overwriting state.json removes them.
    """
    keep = keep or set()
    batch.state["requests"] = [{k: r[k] for k in ("request_id", "requested_at", "carried_from") if k in r} for r in batch.state["requests"]]
    batch.state["targets"] = [t for t in batch.state["targets"] if _target_key(Target.from_dict(t)) in keep]
    batch.state["scrubbed"] = not batch.state["targets"]
    save_batch(ctx, batch)


def _carried_request_ids(batch: Batch) -> set[str]:
    return {r["request_id"] for r in batch.state["requests"] if "carried_from" in r}


def build_report(batch: Batch) -> dict[str, Any]:
    s = batch.state
    tables: dict[str, Any] = {}
    for table_name in s["tables"]:
        units = [u for u in s["units"].values() if u["table"] == table_name]
        partitions = [
            {
                "day": u["day"],
                "rows_deleted": u.get("rows_deleted", 0),
                "rows_tombstoned": u.get("rows_tombstoned", 0),
                "files_rewritten": len(u.get("replacements", [])),
                "files_removed": len(u.get("sources", [])),
                "bytes_read": u.get("bytes_read", 0),
                "bytes_written": u.get("bytes_written", 0),
            }
            for u in sorted(units, key=lambda u: u["day"])
            if u.get("sources")
        ]
        commit_info = s["commits"].get(table_name, {})
        tables[table_name] = {
            "partitions_scanned": len(units),
            "rows_deleted": sum(p["rows_deleted"] for p in partitions),
            "rows_tombstoned": sum(p["rows_tombstoned"] for p in partitions),
            "files_rewritten": sum(p["files_rewritten"] for p in partitions),
            "files_removed": sum(p["files_removed"] for p in partitions),
            "bytes_read": sum(u.get("bytes_read", 0) for u in units),
            "bytes_rewritten": sum(p["bytes_written"] for p in partitions),
            "partitions": partitions,
            "commit": {k: commit_info.get(k) for k in ("snapshot_id", "commit_ms", "attempts", "conflicts", "snap_changed", "head_moved_during_commit") if k in commit_info},
        }
    requests = []
    by_request = {rid: t for t in s["targets"] for rid in t["request_ids"]}
    for r in s["requests"]:
        t = by_request.get(r["request_id"], {})
        requests.append(
            {
                "request_id": r["request_id"],
                **({"carried_from": r["carried_from"]} if "carried_from" in r else {}),
                "anonymous_ids_deleted": len(t.get("anonymous_ids", [])),
                "conflicts": sorted(t.get("conflicts", {}).values()),
                "linked_user_ids_skipped": t.get("skipped_user_ids", 0),
            }
        )
    return {
        "batch_id": batch.batch_id,
        "created_at": s["created_at"],
        "eligible_through_day": s["eligible_through_day"],
        "rule": "partitions whose day ended at least 48h before the plan are rewritten; newer ones are deferred",
        "requests": requests,
        "conflicts": sum(len(r["conflicts"]) for r in requests),
        "tables": tables,
        "deferred": s.get("deferred_at_finalize", []),
        "carry_over": bool(s.get("carry_over_targets")),
        # rows of carried users in open partitions again: ingested after the deletion; the
        # app must stop sending them (brief: 삭제 후 재수집 방지). Not carried a second time.
        "reingested_after_deletion": s.get("reingested_at_finalize", []),
        "compaction": s["compaction"],
        "peak_memory_mb": s.get("peak_memory_mb"),
        "units": len(s["units"]),
    }


def finalize(ctx: GdprContext, batch_id: str) -> dict[str, Any]:
    """Restore compaction, then (if every unit committed) report and close the batch."""
    started = time.monotonic()
    batch = load_batch(ctx, batch_id)
    result: dict[str, Any] = {"job": "gdpr", "action": "finalize", "batch_id": batch_id}
    if batch.state["phase"] == "finalized":
        report_obj = ctx.store.get(_report_key(batch_id))
        index, etag = load_index(ctx)
        if index.open_batch == batch_id:  # died between report and index: close it now
            _close_in_index(ctx, index, etag, batch)
        _finish_cleanup(ctx, batch)
        return {**result, "ok": True, "status": "noop", "report": json.loads(report_obj.data) if report_obj else None}
    restore_compaction(ctx, batch)
    open_units = [k for k, u in batch.state["units"].items() if u["status"] != "committed"]
    if open_units:
        raise GdprError(f"cannot finalize: units not committed {open_units} (compaction was restored)")
    # Carry-over is for users of *this* batch's requests only. A carried user is not carried
    # twice: its rows in open partitions now arrived after its deletion (re-ingestion), are
    # reported, and its identifiers are scrubbed here. That bounds how long they stay.
    carried_rids = _carried_request_ids(batch)
    targets = batch.targets()
    fresh = [t for t in targets if set(t.request_ids) - carried_rids]
    carried = [t for t in targets if not set(t.request_ids) - carried_rids]
    deferred, need_carry = deferred_matches(ctx, batch, fresh)
    reingested, _ = deferred_matches(ctx, batch, carried)
    batch.state["deferred_at_finalize"] = deferred
    batch.state["reingested_at_finalize"] = reingested
    for t in batch.state["targets"]:
        t["carry_over"] = _target_key(Target.from_dict(t)) in need_carry
    batch.state["carry_over_targets"] = len(need_carry)
    batch.state["phase"] = "finalized"
    batch.state["finished_at"] = utc_now_iso()
    batch.state["history"].append(_note_unit(batch, "finalize", started))
    report = build_report(batch)
    report["duration_ms"] = round(sum(h.get("duration_ms", 0) for h in batch.state["history"]), 1)
    ctx.store.put(_report_key(batch_id), _dump(report))
    save_batch(ctx, batch)
    index, etag = load_index(ctx)
    _close_in_index(ctx, index, etag, batch)
    _finish_cleanup(ctx, batch)
    return {**result, "ok": True, "status": "finalized", "report": report}


def _finish_cleanup(ctx: GdprContext, batch: Batch) -> None:
    """After the batch is closed: no claimed request left in queue.json, and state.json keeps
    identifiers only for the targets carry-over needs (idempotent)."""
    index, _ = load_index(ctx)
    _remove_claimed_from_queue(ctx, index.claimed_request_ids())
    entry = index.entry(batch.batch_id)
    carrying = entry is not None and entry.carry_over
    keep = {_target_key(Target.from_dict(t)) for t in batch.state["targets"] if carrying and t.get("carry_over")}
    kept = {_target_key(Target.from_dict(t)) for t in batch.state["targets"]}
    if kept != keep or any("user_id" in r or "project_id" in r for r in batch.state["requests"]):
        _scrub_state(ctx, batch, keep)


def _close_in_index(ctx: GdprContext, index: Index, etag: str | None, batch: Batch) -> None:
    entry = index.entry(batch.batch_id)
    if entry is None:
        raise GdprError(f"batch {batch.batch_id} is not in index.json")
    entry.status = "done"
    entry.finished_at = batch.state.get("finished_at")
    entry.carry_over = bool(batch.state.get("carry_over_targets"))
    if index.open_batch == batch.batch_id:
        index.open_batch = None
    save_index(ctx, index, etag)


def abort(ctx: GdprContext, batch_id: str) -> dict[str, Any]:
    """Remove uncommitted replacement files and restore compaction. The batch stays open;
    the next `plan` resumes it. Safe to run any number of times."""
    batch = load_batch(ctx, batch_id)
    result: dict[str, Any] = {"job": "gdpr", "action": "abort", "batch_id": batch_id}
    if batch.state["phase"] == "finalized":
        return {**result, "ok": True, "status": "noop"}
    removed: dict[str, int] = {}
    errors: list[str] = []
    for table_name in batch.state["tables"]:
        try:
            removed[table_name] = len(_discard_uncommitted(ctx, batch, table_name))
        except Exception as exc:
            errors.append(f"cleanup {table_name}: {error_text(exc)}")
    try:
        restore_compaction(ctx, batch)
    except Exception as exc:
        errors.append(error_text(exc))
    batch.state["phase"] = "aborted"
    save_batch(ctx, batch)
    return {**result, "ok": not errors, "status": "aborted", "orphans_removed": removed,
            "compaction": batch.state["compaction"], **({"error": "; ".join(errors)} if errors else {})}  # fmt: skip


# ---------------------------------------------------------------- run everything


def run(
    ctx: GdprContext, *, queue_file: bytes | None = None, now: datetime | None = None, max_stale_rounds: int = 3
) -> dict[str, Any]:
    """plan -> pause -> rewrite each unit -> commit each table -> finalize, in one process.

    On any failure or signal the batch is aborted (orphans removed, compaction restored)
    and stays open for the next run.
    """
    planned = plan(ctx, queue_file=queue_file, now=now)
    if planned["status"] == "empty":
        return {**planned, "action": "run"}
    batch_id = planned["batch_id"]
    previous = None
    try:
        previous = signal.signal(signal.SIGTERM, _raise_terminated)
    except ValueError:  # not the main thread
        previous = None
    try:
        pause(ctx, batch_id)
        for key in planned["units"]:
            rewrite(ctx, batch_id, key)
        for table_name in TABLE_ORDER:
            if table_name not in load_batch(ctx, batch_id).state["tables"]:
                continue
            for round_ in range(max_stale_rounds + 1):
                try:
                    commit(ctx, batch_id, table_name)
                    break
                except StalePrepare as exc:
                    if round_ == max_stale_rounds:
                        raise
                    for key in exc.units:
                        rewrite(ctx, batch_id, key)
        out = finalize(ctx, batch_id)
        return {**out, "action": "run", "plan_status": planned["status"]}
    except BaseException as exc:
        aborted = abort(ctx, batch_id)
        interrupted = isinstance(exc, (KeyboardInterrupt, Terminated))
        return {
            "job": "gdpr",
            "action": "run",
            "ok": False,
            "batch_id": batch_id,
            "error": "interrupted by signal" if interrupted else error_text(exc),
            "abort": aborted,
        }
    finally:
        if previous is not None:
            signal.signal(signal.SIGTERM, previous)


def _raise_terminated(signum: int, _frame: Any) -> None:
    raise Terminated(signum)
