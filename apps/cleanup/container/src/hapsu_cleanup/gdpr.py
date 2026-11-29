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

Every unit that changes anything holds the lease (gdpr_lease.py) of its `owner` (the
Workflow instance): plan, restore-compaction, an operator's abort and run take it; pause,
rewrite, commit, finalize and the rollback's abort only continue it. The catalog commit,
every deletion of replacement files and every replacement write are fenced. When plan takes
the lease, nobody else is in progress, so it puts back compaction that an abandoned batch
left disabled. Read-only units, which never take the lease and write nothing: `preview`
(`plan --dry-run`) and `status`.
"""

from __future__ import annotations

import json
import resource
import secrets
import signal
import sys
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any
from urllib.parse import urlparse

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from pyiceberg.catalog import Catalog
from pyiceberg.exceptions import (
    CommitFailedException,
    CommitStateUnknownException,
    NoSuchTableError,
    ServerError,
    ServiceUnavailableError,
    TooManyRequestsError,
    ValidationException,
)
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
from pyiceberg.io.pyarrow import ArrowScan, parquet_file_to_data_file, schema_to_pyarrow
from pyiceberg.manifest import DataFile, ManifestContent, ManifestEntry, ManifestFile
from pyiceberg.table import FileScanTask, Table
from pyiceberg.table.snapshots import Snapshot, ancestors_of
from pyiceberg.transforms import DayTransform
from requests import RequestException

from hapsu_cleanup.config import Settings
from hapsu_cleanup.gdpr_lease import (
    DEFAULT_LEASE_SECONDS,
    Lease,
    LeaseError,
    LeaseHeld,
    LeaseInfo,
    LeaseLost,
    read_lease,
)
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
from hapsu_cleanup.maintenance import (
    CompactionState,
    MaintenanceClient,
    MaintenanceError,
    wait_not_running,
)
from hapsu_cleanup.report import error_text, utc_now_iso
from hapsu_cleanup.retry import CommitRetriesExhausted, with_commit_retries
from hapsu_cleanup.store import ObjectStore, PreconditionFailed, R2Store, S3ObjectDeleter, StoreError, is_s3_uri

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
MANIFEST_FETCH_WORKERS = 16


class GdprError(RuntimeError):
    """The batch cannot proceed safely. Nothing was committed by the failing unit."""


class StalePrepare(GdprError):
    """A prepared partition no longer holds the files it was prepared from; rewrite it again."""

    def __init__(self, units: list[str]) -> None:
        super().__init__(f"partitions changed since they were rewritten, run rewrite again: {units}")
        self.units = units


def error_fields(exc: BaseException) -> dict[str, Any]:
    """Stable machine-readable failures for unit commands and the standalone runner."""
    if isinstance(exc, StalePrepare):
        return {"error_code": "stale_prepare", "status": "stale", "stale_units": list(exc.units)}
    if isinstance(exc, CommitStateUnknownException):
        return {"error_code": "commit_unknown"}
    if isinstance(exc, LeaseError):
        return {"error_code": "lease_busy" if isinstance(exc, LeaseHeld) else "lease_lost",
                "status": exc.status, **({"lease": exc.lease} if exc.lease else {})}
    if isinstance(exc, (StoreError, MaintenanceError, RequestException, OSError,
                        ServerError, ServiceUnavailableError, TooManyRequestsError)):
        return {"error_code": "transient"}
    return {"error_code": "terminal"}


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
    sleep: Callable[[float], None] = time.sleep
    hooks: Hooks = field(default_factory=Hooks)
    # Who this run is, for the lease: the Workflow instance ID. A one-off ID by default, so
    # a standalone command can start a run but cannot continue anyone else's.
    owner: str = field(default_factory=lambda: f"local-{secrets.token_hex(4)}")
    lease_seconds: float = DEFAULT_LEASE_SECONDS
    # The lease's heartbeat thread uses this store when set (its own HTTP session).
    lease_store: ObjectStore | None = None
    monotonic: Callable[[], float] = time.monotonic
    lease: Lease | None = field(default=None, init=False)
    _lease_depth: int = field(default=0, init=False)
    _targets_by_batch: dict[str, list[Target]] = field(default_factory=dict, init=False)

    def identifier(self, table_name: str) -> tuple[str, str]:
        return (self.settings.namespace, table_name)

    def load(self, table_name: str) -> Table | None:
        try:
            return self.catalog.load_table(self.identifier(table_name))
        except NoSuchTableError:
            return None

    def remember_targets(self, batch_id: str, targets: list[Target]) -> None:
        """Keep targets seen during this process so CLI output redaction never re-reads R2."""
        if targets or batch_id not in self._targets_by_batch:
            self._targets_by_batch[batch_id] = list(targets)

    def cached_targets(self, batch_id: str) -> list[Target] | None:
        return self._targets_by_batch.get(batch_id)


# ---------------------------------------------------------------- lease


@contextmanager
def _leased(ctx: GdprContext, mode: str, batch_id: str | None = None) -> Iterator[Lease]:
    """Hold the lease for one unit: `start` takes it, `continue` requires this owner's.

    Nested units (inside `run`) reuse the outer unit's hold. The heartbeat renews while the
    unit runs; the lease stays held afterwards unless the unit releases it.
    """
    if ctx.lease is not None:
        if batch_id is not None and ctx.lease.batch_id not in (None, batch_id):
            raise LeaseLost(f"run {ctx.owner} holds the lease for batch {ctx.lease.batch_id}, not {batch_id}")
        ctx._lease_depth += 1
        try:
            yield ctx.lease
        finally:
            ctx._lease_depth -= 1
        return
    lease = Lease(ctx.lease_store or ctx.store, ctx.owner, ttl_seconds=ctx.lease_seconds, monotonic=ctx.monotonic)
    lease.acquire(mode, batch_id)
    ctx.lease, ctx._lease_depth = lease, 1
    lease.start_heartbeat()
    try:
        yield lease
    finally:
        lease.stop_heartbeat()
        ctx.lease, ctx._lease_depth = None, 0


def _outermost(ctx: GdprContext) -> bool:
    return ctx._lease_depth == 1


def _fence(ctx: GdprContext) -> None:
    """Right before a destructive moment: prove this process still holds the lease."""
    if ctx.lease is None:
        raise LeaseLost("a destructive step ran without the GDPR lease")
    ctx.lease.fence()


def _check(ctx: GdprContext) -> None:
    if ctx.lease is None:
        raise LeaseLost("a destructive step ran without the GDPR lease")
    ctx.lease.check()


class _FencedCatalog:
    """The table's catalog, with the lease fence before every commit request. PyIceberg
    retries a lost race inside `commit_transaction` (commit.retry.num-retries), so the fence
    sits here, in front of each request, and not only before the first."""

    def __init__(self, inner: Catalog, fence: Callable[[], None], before: Callable[..., None],
                 record: dict[str, Any], persist: Callable[[], None]) -> None:
        self._inner = inner
        self._fence = fence
        self._before = before
        self._record = record
        self._persist = persist

    def commit_table(self, *args: Any, **kwargs: Any) -> Any:
        self._fence()
        self._before(*args, **kwargs)
        self._fence()  # persisting the intent may have waited on R2
        started = time.monotonic()
        try:
            result = self._inner.commit_table(*args, **kwargs)
        except (CommitFailedException, ValidationException):
            self._record["status"] = "rejected"
            self._record["internal_conflicts"] += 1
            raise
        except Exception as exc:
            # Transport failures can also hide a server-side success. Never let PyIceberg
            # treat one as a definite rejection or let rollback reclaim its files.
            raise CommitStateUnknownException(str(exc)) from exc
        else:
            self._record["status"] = "applied"
            return result
        finally:
            self._record["catalog_commit_ms"].append(round((time.monotonic() - started) * 1000, 1))
            self._persist()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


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
    batch = Batch(state, obj.etag)
    ctx.remember_targets(batch_id, batch.targets())
    return batch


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


def _paths_from(live_by_day: dict[date, list[DataFile]]) -> set[str]:
    return {f.file_path for files in live_by_day.values() for f in files}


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
    arrow = table.scan(selected_fields=("project_id", "from_id", "to_id", "edge_type", "received_at")).to_arrow()
    keep = pc.is_in(arrow["project_id"], value_set=pa.array(sorted(projects), type=pa.string()))
    arrow = arrow.filter(pc.fill_null(keep, False))
    return [
        Edge(r["project_id"], r["from_id"], r["to_id"], r["edge_type"], r["received_at"])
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
        _fence(ctx)  # `claimed` comes from this run's index; a stale run must not drop requests
        try:
            ctx.store.put(QUEUE_KEY, render_queue(keep), if_match=obj.etag)
            return len(requests) - len(keep)
        except PreconditionFailed:
            continue
    raise GdprError("queue.json kept changing while claimed requests were being removed")


def _heal_unplanned_batch(ctx: GdprContext, index: Index, etag: str | None) -> tuple[Index, str | None]:
    """The open batch has an index entry but no state: a plan died between the two writes.

    Its requests never left the queue (that happens after the state is written), so the
    entry is dropped and carried batches it had taken over are handed back. The caller holds
    the lease, so no other plan can still be running: the one that wrote the entry either is
    this owner's own earlier attempt or lost the lease (and its fenced writes now fail).
    """
    entry = index.entry(index.open_batch or "")
    if entry is None:
        raise GdprError("index.json names an open batch it does not list")
    index.batches.remove(entry)
    index.open_batch = None
    for other in index.batches:
        if other.carried_by == entry.batch_id:
            other.carried_by = None
            other.carry_over = True
    _fence(ctx)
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


@dataclass
class _PlanInputs:
    """What a new batch would contain. Computed by reads only; shared by plan and preview."""

    claimed: set[str]
    pending: list[DeleteRequest]
    now: datetime
    through: date
    carry_entries: list[BatchEntry]
    carried: list[Target]
    waiting_carry: int
    targets: list[Target] = field(default_factory=list)
    tables: list[str] = field(default_factory=list)
    units: dict[str, dict[str, Any]] = field(default_factory=dict)

    @property
    def empty(self) -> bool:
        return not self.pending and not self.carried


def _incoming(ctx: GdprContext, queue_file: bytes | None) -> list[DeleteRequest]:
    if queue_file is not None:
        return parse_queue(queue_file)
    obj = ctx.store.get(QUEUE_KEY)
    return parse_queue(obj.data) if obj is not None else []


def _plan_inputs(ctx: GdprContext, index: Index, queue_file: bytes | None, now: datetime | None,
                 *, resolve: bool = True) -> _PlanInputs:
    claimed = index.claimed_request_ids()
    pending = [r for r in _incoming(ctx, queue_file) if r.request_id not in claimed]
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
    inputs = _PlanInputs(claimed, pending, now, through, carry_entries, carried, waiting_carry)
    if resolve and not inputs.empty:
        _resolve_plan_inputs(ctx, inputs)
    return inputs


def _resolve_plan_inputs(ctx: GdprContext, inputs: _PlanInputs) -> None:
    pending, carried, through = inputs.pending, inputs.carried, inputs.through
    inputs.targets = resolve_targets(
        [(r.request_id, r.project_id, r.user_id) for r in pending],
        _read_edges(ctx, {r.project_id for r in pending} | {t.project_id for t in carried}),
        carried=carried,
    )
    for table_name in TABLE_ORDER:
        if table_name not in ctx.settings.tables:
            continue
        table = ctx.load(table_name)
        if table is None:
            continue
        inputs.tables.append(table_name)
        for day in sorted(d for d in live_files_by_day(table) if d <= through):
            key = f"{table_name}/{day.isoformat()}"
            inputs.units[key] = {"table": table_name, "day": day.isoformat(), "status": "pending", "intended_paths": []}


def plan(ctx: GdprContext, *, queue_file: bytes | None = None, now: datetime | None = None) -> dict[str, Any]:
    """Claim pending requests into a new batch, or return the batch that is still open.

    Takes the lease first (refuses at once if another run holds it). Holding it, plan knows
    no other run is in progress, so it also puts back compaction that an abandoned batch
    left disabled. Releases the lease when there is nothing to do or plan fails.
    """
    with _leased(ctx, "start") as lease:
        try:
            out = _plan_leased(ctx, lease, queue_file=queue_file, now=now)
        except LeaseError:
            raise
        except Exception:
            if _outermost(ctx):
                lease.release()
            raise
        if lease.took_over is not None:
            out["lease_taken_over_from"] = lease.took_over
        if out["status"] == "empty" and _outermost(ctx):
            lease.release()
        return out


def _plan_leased(ctx: GdprContext, lease: Lease, *, queue_file: bytes | None, now: datetime | None) -> dict[str, Any]:
    started = time.monotonic()
    index, index_etag = load_index(ctx)
    if index.open_batch and ctx.store.get(_state_key(index.open_batch)) is None:
        index, index_etag = _heal_unplanned_batch(ctx, index, index_etag)
    if index.open_batch:
        batch = load_batch(ctx, index.open_batch)
        lease.bind(batch.batch_id)
        _scrub_carried_batches(ctx, batch)
        if batch.state["phase"] in ("cleanup_pending", "finalized"):
            _complete_cleanup(ctx, batch)
            return _plan_leased(ctx, lease, queue_file=queue_file, now=now)
        _reconcile_commits(ctx, batch)
        healed = _heal_compaction(ctx, batch)
        if queue_file is None:
            _remove_claimed_from_queue(ctx, index.claimed_request_ids())
        return {**_plan_summary(batch, "resumed"), "compaction_healed": healed}

    inputs = _plan_inputs(ctx, index, queue_file, now, resolve=False)
    if inputs.empty:
        removed = _remove_claimed_from_queue(ctx, inputs.claimed) if queue_file is None else 0
        return {"job": "gdpr", "action": "plan", "ok": True, "status": "empty",
                "stale_requests_removed": removed, "carry_over_waiting": inputs.waiting_carry}  # fmt: skip

    now, pending, carry_entries, carried = inputs.now, inputs.pending, inputs.carry_entries, inputs.carried
    batch_id = f"{now:%Y%m%dT%H%M%SZ}-{secrets.token_hex(3)}"
    # Dekker handshake with cancel: publish I before re-reading Q. Cancellation that
    # returned success before our claim cannot enter the resolution or file scans.
    claim = BatchEntry(batch_id=batch_id, status="claiming",
                       request_ids=[r.request_id for r in pending], created_at=utc_now_iso())
    index.batches.append(claim)
    index.open_batch = batch_id
    lease.bind(batch_id)
    index_etag = save_index(ctx, index, index_etag)
    if queue_file is None:
        current_ids = {r.request_id for r in _incoming(ctx, None)}
        pending = inputs.pending = [r for r in pending if r.request_id in current_ids]
    if inputs.empty:
        index.batches.remove(claim)
        index.open_batch = None
        save_index(ctx, index, index_etag)
        return {"job": "gdpr", "action": "plan", "ok": True, "status": "empty"}
    claim.status = "open"
    claim.request_ids = [r.request_id for r in pending]
    for entry in carry_entries:
        entry.carry_over = False
        entry.carried_by = batch_id
    index_etag = save_index(ctx, index, index_etag)
    _resolve_plan_inputs(ctx, inputs)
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
        "eligible_through_day": inputs.through.isoformat(),
        "phase": "planned",
        "namespace": ctx.settings.namespace,
        "tables": inputs.tables,
        "requests": requests,
        "targets": [t.as_dict() for t in inputs.targets],
        "carried_from": [e.batch_id for e in carry_entries],
        "units": inputs.units,
        "compaction": {},
        "commits": {},
        "history": [],
    }
    # Write order: the index reference first, then the state. A state object therefore never
    # exists without index.json pointing at it; a crash in between leaves an index entry
    # without state, which the next plan removes (_heal_unplanned_batch). The queue is
    # cleaned only after the state exists, so the requests are still queued in that case.
    batch = Batch(state, "")
    ctx.remember_targets(batch_id, inputs.targets)
    _fence(ctx)
    batch.etag = ctx.store.put(_state_key(batch_id), _dump(state), if_none_match=True)
    _scrub_carried_batches(ctx, batch)
    if queue_file is None:
        _remove_claimed_from_queue(ctx, index.claimed_request_ids())
    state["history"].append(_note_unit(batch, "plan", started))
    save_batch(ctx, batch)
    return _plan_summary(batch, "planned")


def _scrub_carried_batches(ctx: GdprContext, batch: Batch) -> None:
    # The durable carried_from list is also a cleanup journal after a crash in plan.
    for batch_id in batch.state.get("carried_from", []):
        old = load_batch(ctx, batch_id)
        if not old.state.get("scrubbed"):
            _fence(ctx)
            _scrub_state(ctx, old)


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
    with _leased(ctx, "continue", batch_id):
        return _pause_leased(ctx, batch_id)


def _pause_leased(ctx: GdprContext, batch_id: str) -> dict[str, Any]:
    started = time.monotonic()
    batch = load_batch(ctx, batch_id)
    _reconcile_commits(ctx, batch)
    if batch.state["phase"] in ("cleanup_pending", "finalized"):
        return {"job": "gdpr", "action": "pause", "ok": True, "status": "noop", "batch_id": batch_id}
    client = _require_maintenance(ctx)
    ns = ctx.settings.namespace
    for table_name in batch.state["tables"]:
        record = batch.state["compaction"].setdefault(table_name, {})
        if "before" not in record:
            record["before"] = client.get_compaction(ns, table_name).as_dict()
        record["restored"] = False
        record.pop("after", None)
        save_batch(ctx, batch)
        if client.get_compaction(ns, table_name).state != "disabled":
            _fence(ctx)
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
    """Put every paused table back to its saved setting and read it back (idempotent).

    The saved setting is the one found before the job first disabled compaction, so a table
    an operator had disabled stays disabled. The caller holds the lease.
    """
    _reconcile_commits(ctx, batch)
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
                _fence(ctx)
                client.set_compaction(ns, table_name, want.state, want.target_size_mb)
            after = client.get_compaction(ns, table_name)
        except LeaseError:
            raise
        except Exception as exc:
            problems.append(f"{table_name}: {error_text(exc)}")
            continue
        record["after"] = after.as_dict()
        record["restored"] = after.state == want.state
        if not record["restored"]:
            problems.append(f"{table_name}: compaction is {after.state}, expected {want.state}")
    save_batch(ctx, batch)
    if problems:
        raise MaintenanceError("compaction was not restored: " + "; ".join(problems))
    return batch.state["compaction"]


def _unrestored(batch: Batch) -> list[str]:
    """Tables whose compaction this batch saved and may have disabled, and not put back."""
    return [t for t, r in batch.state["compaction"].items() if "before" in r and not r.get("restored")]


def _heal_compaction(ctx: GdprContext, batch: Batch) -> dict[str, Any]:
    """Put back compaction an abandoned batch left disabled. The caller holds the lease, so
    the batch is not being worked on by anyone else; a resumed run pauses again.

    Only the setting this batch saved before it paused is put back: a table that was
    disabled before the batch paused it stays disabled. The batch leaves `paused`, so
    rewrite and commit refuse until pause runs again.
    """
    tables = _unrestored(batch)
    if not tables or batch.state["phase"] == "finalized":
        return {}
    restore_compaction(ctx, batch)
    if batch.state["phase"] == "paused":
        batch.state["phase"] = "aborted"
    batch.state["history"].append({"action": "heal_compaction", "at": utc_now_iso(), "tables": tables, "owner": ctx.owner})
    save_batch(ctx, batch)
    records = batch.state["compaction"]
    return {
        t: {
            "before": records[t]["before"]["state"],
            "after": records[t]["after"]["state"],
            "action": "restored" if records[t]["before"]["state"] == "enabled" else "left_disabled",
        }
        for t in tables
    }


def restore_compaction_unit(ctx: GdprContext) -> dict[str, Any]:
    """`restore-compaction`: the healing plan does, on its own (idempotent).

    Refuses while another run holds a live lease (that run restores compaction itself when it
    ends). Writes nothing when no batch is open or nothing is left disabled.
    """
    result: dict[str, Any] = {"job": "gdpr", "action": "restore-compaction", "ok": True}
    with _leased(ctx, "start") as lease:
        try:
            index, _ = load_index(ctx)
            batch = None
            if index.open_batch and ctx.store.get(_state_key(index.open_batch)) is not None:
                batch = load_batch(ctx, index.open_batch)
            healed = _heal_compaction(ctx, batch) if batch is not None else {}
        finally:
            if _outermost(ctx):
                lease.release()
    status = "restored" if healed else "noop"
    return {**result, "status": status, "batch_id": batch.batch_id if batch else None, "compaction": healed,
            **({"lease_taken_over_from": lease.took_over} if lease.took_over else {})}  # fmt: skip


# ---------------------------------------------------------------- phase 1: rewrite


def _replacement_path(table: Table, batch_id: str, day: str, index: int, generation: int) -> str:
    """Unique per lease generation: a process that lost the lease mid-write can never
    overwrite a file the run that took over has written (or committed) at the same path."""
    return f"{table.location().rstrip('/')}/data/hapsu-gdpr-{batch_id}/{day}/g{generation}-{index:05d}.parquet"


def _write_replacement(ctx: GdprContext, table: Table, rows: pa.Table, path: str, source: DataFile) -> DataFile:
    _check(ctx)
    arrow_schema = schema_to_pyarrow(table.schema())
    with table.io.new_output(path).create(overwrite=True) as stream:
        pq.write_table(rows.cast(arrow_schema), stream, compression="zstd")
    data_file = parquet_file_to_data_file(table.io, table.metadata, path)
    if data_file.record_count != rows.num_rows or data_file.partition != source.partition:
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
    batch.state["commits"].setdefault(table_name, {}).update(
        snapshot_id=snapshot_id, recovered=True, status="committed")
    save_batch(ctx, batch)
    return True


def _reconcile_commit(ctx: GdprContext, batch: Batch, table_name: str, table: Table | None) -> None:
    record = batch.state["commits"].get(table_name, {})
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
    for table_name, record in batch.state["commits"].items():
        if record.get("status") in ("commit_unknown", "applied"):
            _reconcile_commit(ctx, batch, table_name, ctx.load(table_name))


def rewrite(ctx: GdprContext, batch_id: str, unit_key: str) -> dict[str, Any]:
    """Phase 1 for one partition: write replacement files, commit nothing (idempotent)."""
    with _leased(ctx, "continue", batch_id):
        return _rewrite_leased(ctx, batch_id, unit_key)


def _rewrite_leased(ctx: GdprContext, batch_id: str, unit_key: str) -> dict[str, Any]:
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
    _reconcile_commit(ctx, batch, table_name, table)
    if committed_snapshot(table, batch.batch_id) is not None:
        _committed_elsewhere(ctx, batch, table, table_name)
        return {**result, "status": "noop"}
    live_by_day = live_files_by_day(table)
    if _committed_elsewhere(ctx, batch, table, table_name, live_paths=_paths_from(live_by_day)):
        return {**result, "status": "noop"}

    files = live_by_day.get(date.fromisoformat(day), [])
    paths = [f.file_path for f in files]
    if unit["status"] in ("prepared", "skipped") and unit.get("partition_files") == paths and all(
        table.io.new_input(r["path"]).exists() for r in unit.get("replacements", [])
    ):
        return {**result, "status": "noop", "unit_status": unit["status"]}

    targets = batch.targets()
    # Files from an earlier attempt of this unit are uncommitted (checked above): remove them
    # so a smaller second attempt leaves no stray file behind.
    _delete_paths(ctx, table, unit.get("intended_paths", []))
    generation = ctx.lease.generation if ctx.lease else 0
    intended = [_replacement_path(table, batch_id, day, i, generation) for i in range(len(files))]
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
            new = _write_replacement(ctx, table, kept, intended[i], df)
            replacements.append({"path": new.file_path, "records": new.record_count, "bytes": new.file_size_in_bytes})
            bytes_written += new.file_size_in_bytes
            source["replacement"] = new.file_path
        sources.append(source)
        matched += n_deleted
        tombstoned += n_stoned

    # This generation is done writing: drop paths it never wrote so post-commit cleanup does not
    # probe unwritten paths for skipped units, while keeping written paths and any paths from
    # earlier generations (whose stalled processes could still land late).
    unwritten_this_gen = set(intended) - {r["path"] for r in replacements}
    unit["intended_paths"] = [p for p in unit.get("intended_paths", []) if p not in unwritten_this_gen]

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


def commit(ctx: GdprContext, batch_id: str, table_name: str) -> dict[str, Any]:
    """Phase 2 for one table: one atomic overwrite of every prepared partition (idempotent)."""
    with _leased(ctx, "continue", batch_id):
        return _commit_leased(ctx, batch_id, table_name)


def _commit_leased(ctx: GdprContext, batch_id: str, table_name: str) -> dict[str, Any]:
    started = time.monotonic()
    batch = load_batch(ctx, batch_id)
    result: dict[str, Any] = {"job": "gdpr", "action": "commit", "ok": True, "batch_id": batch_id, "table": table_name}
    units = batch.units_of(table_name)
    if table_name not in batch.state["tables"]:
        raise GdprError(f"batch {batch_id} has no table {table_name!r}")
    if batch.state["commits"].get(table_name, {}).get("status") in ("commit_unknown", "applied"):
        _reconcile_commit(ctx, batch, table_name, ctx.load(table_name))
    commit_record = batch.state["commits"].get(table_name, {})
    if (units and all(u["status"] == "committed" for u in units)) or commit_record.get("status") in ("committed", "nothing_to_delete"):
        return {**result, **commit_record, "status": "noop"}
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
    if committed_snapshot(table, batch.batch_id) is not None:
        _committed_elsewhere(ctx, batch, table, table_name)
        return {**result, **batch.state["commits"][table_name], "status": "noop"}

    prepared = [u for u in units if u["status"] == "prepared"]
    ours = [p for u in units for p in u.get("intended_paths", [])]
    initial_live: dict[date, list[DataFile]] | None = None
    if ours or prepared:
        initial_live = live_files_by_day(table)
    if ours and _committed_elsewhere(
        ctx, batch, table, table_name, live_paths=_paths_from(initial_live or {})
    ):
        return {**result, **batch.state["commits"][table_name], "status": "noop"}

    if not prepared:
        for u in units:
            u["status"] = "committed"
        batch.state["commits"][table_name] = {"snapshot_id": None, "status": "nothing_to_delete"}
        save_batch(ctx, batch)
        _delete_paths(ctx, table, ours)
        return {**result, "status": "nothing_to_delete"}

    record = batch.state["commits"].setdefault(table_name, {})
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
                    producer.append_data_file(parquet_file_to_data_file(tbl.io, tbl.metadata, r["path"]))
            producer.commit()
            committed = tx.commit_transaction()
            snap = committed.metadata.snapshot_by_id(producer.snapshot_id)
            if snap is None:
                raise GdprError(f"committed snapshot {producer.snapshot_id} not found")
            return snap, head.snapshot_id if head else 0, (time.monotonic() - t0) * 1000
        finally:
            tbl.catalog = orig_catalog

    try:
        outcome = with_commit_retries(
            attempt,
            max_attempts=ctx.settings.commit_max_attempts,
            backoff_seconds=ctx.settings.commit_retry_backoff_seconds,
            sleep=ctx.sleep,
        )
    except LeaseError:
        # This process may no longer act on the batch: no cleanup (another run may own these
        # files now). Nothing was sent to the catalog after the failed check.
        raise
    except StalePrepare as exc:
        stale_units = [u for u in prepared if f"{table_name}/{u['day']}" in exc.units]
        _delete_paths(ctx, table, [p for u in stale_units for p in u.get("intended_paths", [])])
        for u in stale_units:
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
    read_ids = {u["read_snapshot_id"] for u in prepared}
    batch.state["commits"][table_name] = {
        **record,
        "status": "committed",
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
    save_batch(ctx, batch)  # the commit is recorded before any cleanup that a lost lease could stop
    referenced = {r["path"] for u in units for r in u.get("replacements", [])}
    unreferenced = [p for u in units for p in u.get("intended_paths", []) if p not in referenced]
    _delete_paths(ctx, table, unreferenced)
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
            "commit": {k: commit_info.get(k) for k in ("snapshot_id", "commit_ms", "attempts", "conflicts", "snap_changed", "head_moved_during_commit", "catalog_commit_attempts", "internal_retries", "internal_conflicts", "catalog_commit_ms") if k in commit_info},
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
    """Restore compaction, then (if every unit committed) report and close the batch.
    Releases the lease once the batch is closed."""
    with _leased(ctx, "continue", batch_id) as lease:
        out = _finalize_leased(ctx, batch_id)
        if _outermost(ctx):
            lease.release()
        return out


def _finalize_leased(ctx: GdprContext, batch_id: str) -> dict[str, Any]:
    started = time.monotonic()
    batch = load_batch(ctx, batch_id)
    result: dict[str, Any] = {"job": "gdpr", "action": "finalize", "batch_id": batch_id}
    if batch.state["phase"] in ("cleanup_pending", "finalized"):
        report_obj = ctx.store.get(_report_key(batch_id))
        _complete_cleanup(ctx, batch)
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
    batch.state["phase"] = "cleanup_pending"
    batch.state["finished_at"] = utc_now_iso()
    batch.state["history"].append(_note_unit(batch, "finalize", started))
    report = build_report(batch)
    report["duration_ms"] = round(sum(h.get("duration_ms", 0) for h in batch.state["history"]), 1)
    ctx.store.put(_report_key(batch_id), _dump(report))
    save_batch(ctx, batch)
    _complete_cleanup(ctx, batch)
    return {**result, "ok": True, "status": "finalized", "report": report}


def _complete_cleanup(ctx: GdprContext, batch: Batch) -> None:
    _scrub_carried_batches(ctx, batch)
    _finish_cleanup(ctx, batch)
    batch.state["phase"] = "finalized"
    save_batch(ctx, batch)
    index, etag = load_index(ctx)
    _close_in_index(ctx, index, etag, batch)


def _finish_cleanup(ctx: GdprContext, batch: Batch) -> None:
    """Before the batch closes: no claimed request left in queue.json, and state.json keeps
    identifiers only for the targets carry-over needs (idempotent)."""
    index, _ = load_index(ctx)
    _remove_claimed_from_queue(ctx, index.claimed_request_ids())
    entry = index.entry(batch.batch_id)
    carrying = bool(batch.state.get("carry_over_targets")) and entry is not None and not entry.carried_by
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


def abort(ctx: GdprContext, batch_id: str, *, rollback: bool = False) -> dict[str, Any]:
    """Remove uncommitted replacement files and restore compaction. The batch stays open;
    the next `plan` resumes it. Safe to run any number of times. Releases the lease when done.

    An operator's abort takes the lease (refused while another run holds it). The rollback
    of a run (`rollback=True`) only continues the run's own lease: when another owner has
    taken it, the batch is that run's now, and the abort touches nothing (`not_owner`).
    """
    result: dict[str, Any] = {"job": "gdpr", "action": "abort", "batch_id": batch_id}
    try:
        with _leased(ctx, "continue" if rollback else "start", batch_id if rollback else None) as lease:
            out = _abort_leased(ctx, batch_id, result)
            if out["ok"] and _outermost(ctx):
                lease.release()
            return out
    except LeaseLost as exc:
        if not rollback:
            raise
        return {**result, "ok": True, "status": "not_owner", "reason": str(exc), **({"lease": exc.lease} if exc.lease else {})}


def _abort_leased(ctx: GdprContext, batch_id: str, result: dict[str, Any]) -> dict[str, Any]:
    batch = load_batch(ctx, batch_id)
    if batch.state["phase"] == "cleanup_pending":
        _complete_cleanup(ctx, batch)
        return {**result, "ok": True, "status": "finalized"}
    if batch.state["phase"] == "finalized":
        return {**result, "ok": True, "status": "noop"}
    try:
        _reconcile_commits(ctx, batch)
    except CommitStateUnknownException:
        return {**result, "ok": True, "status": "quarantined", "error_code": "commit_unknown",
                "compaction": batch.state["compaction"]}
    removed: dict[str, int] = {}
    errors: list[str] = []
    failure_fields: dict[str, Any] = {}
    for table_name in batch.state["tables"]:
        try:
            removed[table_name] = len(_discard_uncommitted(ctx, batch, table_name))
        except LeaseError:
            raise
        except Exception as exc:
            errors.append(f"cleanup {table_name}: {error_text(exc)}")
            failure_fields = error_fields(exc)
    try:
        restore_compaction(ctx, batch)
    except LeaseError:
        raise
    except Exception as exc:
        errors.append(error_text(exc))
        failure_fields = error_fields(exc)
    batch.state["phase"] = "aborted"
    save_batch(ctx, batch)
    return {**result, "ok": not errors, "status": "aborted", "orphans_removed": removed,
            "compaction": batch.state["compaction"], **({"error": "; ".join(errors), **failure_fields} if errors else {})}  # fmt: skip


def release(ctx: GdprContext) -> dict[str, Any]:
    """`release`: give up this owner's lease (for a run that ends without finalize or abort)."""
    result: dict[str, Any] = {"job": "gdpr", "action": "release", "ok": True}
    info = read_lease(ctx.store)
    if info is None or info.owner != ctx.owner:
        return {**result, "status": "not_owner", **({"lease": info.summary()} if info else {})}
    if info.released:
        return {**result, "status": "noop"}
    lease = Lease(ctx.store, ctx.owner, ttl_seconds=ctx.lease_seconds, monotonic=ctx.monotonic)
    try:
        lease.acquire("continue")
    except LeaseLost as exc:
        return {**result, "status": "not_owner", **({"lease": exc.lease} if exc.lease else {})}
    return {**result, "status": "released" if lease.release() else "not_owner"}


# ---------------------------------------------------------------- read-only: preview and status


def _lease_view(ctx: GdprContext) -> tuple[LeaseInfo | None, dict[str, Any]]:
    info = read_lease(ctx.store)
    return info, (info.summary() if info is not None else {"state": "none"})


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


def _estimate(ctx: GdprContext, tables: list[str], targets: list[Target], through: date) -> dict[str, Any]:
    """Bytes the rewrite reads (exact: every live file of a closed partition), and an upper
    bound on what it rewrites (files whose statistics allow a match), from metadata only."""
    out: dict[str, Any] = {"files_to_read": 0, "bytes_to_read": 0, "files_to_rewrite_at_most": 0,
                           "bytes_to_rewrite_at_most": 0, "deferred_partitions": []}  # fmt: skip
    for table_name in tables:
        table = ctx.load(table_name)
        if table is None or table.current_snapshot() is None:
            continue
        for day, files in live_files_by_day(table).items():
            if day <= through:
                out["files_to_read"] += len(files)
                out["bytes_to_read"] += sum(f.file_size_in_bytes for f in files)
        if not targets:
            continue
        pos = _day_position(table)
        deferred: dict[date, list[int]] = {}
        for task in table.scan(row_filter=_candidate_filter(table_name, targets)).plan_files():
            df = task.file
            day = EPOCH + timedelta(days=df.partition[pos])
            if day <= through:
                out["files_to_rewrite_at_most"] += 1
                out["bytes_to_rewrite_at_most"] += df.file_size_in_bytes
            else:
                deferred.setdefault(day, []).append(df.file_size_in_bytes)
        out["deferred_partitions"] += [
            {"table": table_name, "day": d.isoformat(), "candidate_files": len(sizes), "candidate_bytes": sum(sizes)}
            for d, sizes in sorted(deferred.items())
        ]
    return out


def _compaction_view(ctx: GdprContext, batch: Batch | None, lease_live: bool) -> dict[str, Any]:
    """Compaction now versus what the open batch saved, and what plan would do about it."""
    out: dict[str, Any] = {}
    records = batch.state["compaction"] if batch is not None else {}
    unrestored = set(_unrestored(batch)) if batch is not None else set()
    for table_name in ctx.settings.tables:
        view: dict[str, Any] = {"now": None}
        if ctx.maintenance is not None:
            try:
                view["now"] = ctx.maintenance.get_compaction(ctx.settings.namespace, table_name).state
            except Exception as exc:  # noqa: BLE001 - reported, a status must not fail on it
                view["error"] = error_text(exc)
        record = records.get(table_name, {})
        saved = record.get("before")
        view["saved_before_pause"] = saved["state"] if saved else None
        view["restored"] = record.get("restored") if saved else None
        commit_status = batch.state["commits"].get(table_name, {}).get("status") if batch else None
        if commit_status in ("commit_unknown", "applied"):
            view["assessment"] = "commit_quarantined"
        elif table_name not in unrestored:
            if saved is not None:
                view["assessment"] = "restored"
            else:
                view["assessment"] = "disabled_not_by_job" if view["now"] == "disabled" else "normal"
        elif lease_live:
            view["assessment"] = "paused_by_running_batch"
        else:
            view["assessment"] = "abandoned_plan_restores" if saved["state"] == "enabled" else "disabled_before_pause"
        out[table_name] = view
    return out


def preview(ctx: GdprContext, *, queue_file: bytes | None = None, now: datetime | None = None) -> dict[str, Any]:
    """`plan --dry-run`: what a real plan would do now, from reads only. Takes no lease and
    writes nothing: not R2 (queue, index, state, lease), not the catalog, not compaction."""
    index, _ = load_index(ctx)
    info, lease = _lease_view(ctx)
    lease_live = info is not None and info.live()
    out: dict[str, Any] = {"job": "gdpr", "action": "plan", "dry_run": True, "ok": True, "lease": lease,
                           "refused_by_lease": lease_live}  # fmt: skip
    if queue_file is None:
        queued = {r.request_id for r in _incoming(ctx, None)}
        out["stale_requests_in_queue"] = len(queued & index.claimed_request_ids())
    if index.open_batch and ctx.store.get(_state_key(index.open_batch)) is not None:
        batch = load_batch(ctx, index.open_batch)
        remaining = [k for k, u in batch.state["units"].items() if u["status"] != "committed"]
        return {**out, "status": "would_resume", "batch_id": batch.batch_id, "phase": batch.state["phase"],
                "eligible_through_day": batch.state["eligible_through_day"], "units": remaining,
                "unit_count": len(batch.state["units"]), "tables": batch.state["tables"],
                "compaction": _compaction_view(ctx, batch, lease_live)}  # fmt: skip
    if index.open_batch:  # an index entry without state: plan drops it first (in memory here)
        out["unplanned_batch_dropped"] = index.open_batch
        entry = index.entry(index.open_batch)
        if entry is not None:
            index.batches.remove(entry)
            for other in index.batches:
                if other.carried_by == entry.batch_id:
                    other.carried_by, other.carry_over = None, True
        index.open_batch = None
    inputs = _plan_inputs(ctx, index, queue_file, now)
    out.update(
        status="would_be_empty" if inputs.empty else "would_plan",
        eligible_through_day=inputs.through.isoformat(),
        requests_to_claim=[r.request_id for r in inputs.pending],
        requests=len(inputs.pending),
        carried_requests=sum(len(t.request_ids) for t in inputs.carried),
        carry_over_ready=len(inputs.carry_entries),
        carry_over_waiting=inputs.waiting_carry,
    )
    if inputs.empty:
        return out
    out.update(
        targets=len(inputs.targets),
        anonymous_ids=sum(len(t.anonymous_ids) for t in inputs.targets),
        conflicts=sum(len(t.conflicts) for t in inputs.targets),
        tables=inputs.tables,
        units=list(inputs.units),
        unit_count=len(inputs.units),
        **_estimate(ctx, inputs.tables, inputs.targets, inputs.through),
    )
    return out


def status(ctx: GdprContext, *, now: datetime | None = None) -> dict[str, Any]:
    """`status`: the open batch, the lease, compaction now versus saved, the queue and the
    carry-over, from reads only. Counts and batch IDs; no user identifier, no request ID."""
    index, _ = load_index(ctx)
    info, lease = _lease_view(ctx)
    lease_live = info is not None and info.live()
    batch = None
    open_batch: dict[str, Any] | None = None
    if index.open_batch:
        open_batch = {"batch_id": index.open_batch, "has_state": False}
        if ctx.store.get(_state_key(index.open_batch)) is not None:
            batch = load_batch(ctx, index.open_batch)
            s = batch.state
            by_status: dict[str, int] = {}
            for u in s["units"].values():
                by_status[u["status"]] = by_status.get(u["status"], 0) + 1
            open_batch.update(
                has_state=True,
                phase=s["phase"],
                created_at=s["created_at"],
                eligible_through_day=s["eligible_through_day"],
                tables=s["tables"],
                units=len(s["units"]),
                units_by_status=by_status,
                committed_tables=sorted(t for t, c in s["commits"].items()
                                        if c.get("status") not in ("commit_unknown", "applied", "rejected")),
                quarantined_tables=sorted(t for t, c in s["commits"].items()
                                          if c.get("status") in ("commit_unknown", "applied")),
                requests=len(s["requests"]),
                carried_from=len(s.get("carried_from", [])),
                last_unit=(s["history"][-1].get("action") if s["history"] else None),
            )
    queued = _incoming(ctx, None)
    claimed = index.claimed_request_ids()
    through = eligible_through(now or datetime.now(UTC))
    ready = waiting = 0
    for entry in (b for b in index.batches if b.carry_over):
        old = load_batch(ctx, entry.batch_id)
        if any(date.fromisoformat(d["day"]) <= through for d in old.state.get("deferred_at_finalize", [])):
            ready += 1
        else:
            waiting += 1
    return {
        "job": "gdpr",
        "action": "status",
        "ok": True,
        "open_batch": open_batch,
        "lease": lease,
        "compaction": _compaction_view(ctx, batch, lease_live),
        "queue": {"requests": len(queued), "pending": sum(1 for r in queued if r.request_id not in claimed)},
        "carry_over": {"ready": ready, "waiting": waiting},
        "batches_done": sum(1 for b in index.batches if b.status == "done"),
    }


# ---------------------------------------------------------------- run everything


def run(
    ctx: GdprContext, *, queue_file: bytes | None = None, now: datetime | None = None, max_stale_rounds: int = 3
) -> dict[str, Any]:
    """plan -> pause -> rewrite each unit -> commit each table -> finalize, in one process,
    under one hold of the lease.

    On any failure or signal the batch is aborted (orphans removed, compaction restored)
    and stays open for the next run, unless the lease was lost: then the batch belongs to
    the run that took it, and this one touches nothing more.
    """
    with _leased(ctx, "start") as lease:
        try:
            return _run_leased(ctx, queue_file=queue_file, now=now, max_stale_rounds=max_stale_rounds)
        finally:
            if lease.lost is None and lease.doc and lease.doc.get("state") != "released":
                lease.release()


def _run_leased(ctx: GdprContext, *, queue_file: bytes | None, now: datetime | None, max_stale_rounds: int) -> dict[str, Any]:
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
    except LeaseError as exc:
        return {"job": "gdpr", "action": "run", "ok": False, "batch_id": batch_id, "error": error_text(exc),
                **error_fields(exc)}  # fmt: skip
    except BaseException as exc:
        aborted = abort(ctx, batch_id, rollback=True)
        interrupted = isinstance(exc, (KeyboardInterrupt, Terminated))
        return {
            "job": "gdpr",
            "action": "run",
            "ok": False,
            "batch_id": batch_id,
            "error": "interrupted by signal" if interrupted else error_text(exc),
            **error_fields(exc),
            "abort": aborted,
        }
    finally:
        if previous is not None:
            signal.signal(signal.SIGTERM, previous)


def _raise_terminated(signum: int, _frame: Any) -> None:
    raise Terminated(signum)
