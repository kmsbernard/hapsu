"""Durable GDPR state, lease fencing, and queue/identifier recovery.

This is the bottom layer: it knows persisted documents, never Iceberg operations
or lifecycle orchestration. Batch accessors are views over the existing JSON;
they must not add defaults or change when state is saved.
"""

from __future__ import annotations

import json
import resource
import secrets
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Any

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
from pyiceberg.table import Table
from requests import RequestException

from hapsu_jobs.config import Settings
from hapsu_jobs.gdpr_lease import DEFAULT_LEASE_SECONDS, Lease, LeaseError, LeaseHeld, LeaseLost
from hapsu_jobs.gdpr_predicate import Target
from hapsu_jobs.gdpr_queue import INDEX_KEY, QUEUE_KEY, DeleteRequest, Index, parse_queue, render_queue
from hapsu_jobs.maintenance import MaintenanceClient, MaintenanceError
from hapsu_jobs.store import ObjectStore, PreconditionFailed, StoreError

STATE_FORMAT = "hapsu-gdpr-batch"
STATE_VERSION = 1
# The erase rules a batch's prepared work was made under (#252: person kinds only, shared IDs
# never matched or resolved). A batch state without this value was planned by 0.1.0-rc.2 or
# earlier; resuming it re-prepares every uncommitted unit under the current rules.
ERASE_RULES = "person-kinds-shared-ids-252"
PARTITION_SOURCE = "__ingest_ts"
EPOCH = date(1970, 1, 1)
MICROS_PER_DAY = 86_400_000_000
CLOSED_AFTER = timedelta(hours=48)
EVENTS, EDGES = "events", "identity_edges"
# Commit events first, so the edges that justified a deletion outlive it.
TABLE_ORDER = (EVENTS, EDGES)
SNAPSHOT_JOB = "hapsu.jobs.job"
SNAPSHOT_BATCH = "hapsu.jobs.gdpr-batch"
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


@dataclass
class Batch:
    """Views over state.json; access never inserts defaults or persists changes.

    Mutable records are the original dictionaries so write-ahead save points remain
    explicit at the call site. Keep state available for the persisted wire format.
    """

    state: dict[str, Any]
    etag: str

    @property
    def batch_id(self) -> str:
        return self.state["batch_id"]

    @property
    def phase(self) -> str:
        return self.state["phase"]

    @phase.setter
    def phase(self, value: str) -> None:
        self.state["phase"] = value

    @property
    def tables(self) -> list[str]:
        return self.state["tables"]

    @property
    def units(self) -> dict[str, dict[str, Any]]:
        return self.state["units"]

    @property
    def commits(self) -> dict[str, dict[str, Any]]:
        return self.state["commits"]

    @property
    def compaction(self) -> dict[str, dict[str, Any]]:
        return self.state["compaction"]

    @property
    def history(self) -> list[dict[str, Any]]:
        return self.state["history"]

    def commit_status(self, table_name: str) -> str | None:
        return self.commits.get(table_name, {}).get("status")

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


def _target_key(t: Target) -> str:
    return f"{t.project_id}\x00{t.user_id}"


def _incoming(ctx: GdprContext, queue_file: bytes | None) -> list[DeleteRequest]:
    if queue_file is not None:
        return parse_queue(queue_file)
    obj = ctx.store.get(QUEUE_KEY)
    return parse_queue(obj.data) if obj is not None else []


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
    batch.state.pop("carried_targets", None)
    batch.state["scrubbed"] = not batch.state["targets"]
    save_batch(ctx, batch)


def _carried_request_ids(batch: Batch) -> set[str]:
    return {r["request_id"] for r in batch.state["requests"] if "carried_from" in r}


def _scrub_carried_batches(ctx: GdprContext, batch: Batch) -> None:
    # The durable carried_from list is also a cleanup journal after a crash in plan.
    for batch_id in batch.state.get("carried_from", []):
        old = load_batch(ctx, batch_id)
        if not old.state.get("scrubbed"):
            _fence(ctx)
            _scrub_state(ctx, old)


def _complete_cleanup(ctx: GdprContext, batch: Batch) -> None:
    _scrub_carried_batches(ctx, batch)
    _finish_cleanup(ctx, batch)
    batch.phase = "finalized"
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
    if (
        kept != keep
        or "carried_targets" in batch.state
        or any("user_id" in r or "project_id" in r for r in batch.state["requests"])
    ):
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
