"""Read-only GDPR planning inputs, reports, preview, and status.

Plan and preview share the same input resolution without importing lifecycle
orchestration. These helpers do not acquire a lease or persist state.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any

from hapsu_jobs.gdpr_compaction import (
    _compaction_view,
)
from hapsu_jobs.gdpr_iceberg import (
    _candidate_filter,
    _day_position,
    _read_edges,
    eligible_through,
    live_files_by_day,
)
from hapsu_jobs.gdpr_lease import LeaseInfo, read_lease
from hapsu_jobs.shared_ids import is_shared_id
from hapsu_jobs.gdpr_predicate import Target, resolve_targets
from hapsu_jobs.gdpr_queue import BatchEntry, DeleteRequest, Index
from hapsu_jobs.gdpr_state import (
    EPOCH,
    TABLE_ORDER,
    Batch,
    GdprContext,
    _carried_request_ids,
    _incoming,
    _state_key,
    load_batch,
    load_index,
)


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
    # A target carried over from a batch planned before #252 may name a shared ID: it names no
    # one, so it is not carried into this batch (the queue reader refuses fresh ones).
    carried[:] = [t for t in carried if not is_shared_id(t.user_id)]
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


def _table_committed(batch: Batch, table_name: str) -> bool:
    """True once this batch has finished committing `table_name`."""
    if batch.commit_status(table_name) in ("committed", "nothing_to_delete"):
        return True
    units = batch.units_of(table_name)
    return bool(units) and all(u["status"] == "committed" for u in units)


def _resolve_resumed_targets(ctx: GdprContext, batch: Batch) -> list[Target]:
    """Re-resolve an open batch's claimed requests and carried targets against current `identity_edges`.

    Preserves all claimed requests, retains previously claimed fresh anonymous candidates when
    their supporting edge expires (e.g. via TTL) while still applying current-graph conflict
    and cycle-defense checks, keeps carried targets' sole anonymous IDs and conflicts sticky,
    and preserves existing conflict tombstone tokens.
    """
    fresh_requests = [
        (r["request_id"], r["project_id"], r["user_id"])
        for r in batch.state["requests"]
        if "project_id" in r and "user_id" in r
    ]
    saved_targets = batch.targets()
    if "carried_targets" in batch.state:
        carried = [Target.from_dict(t) for t in batch.state["carried_targets"]]
    else:
        carried_rids = _carried_request_ids(batch)
        carried = [
            Target(
                project_id=t.project_id,
                user_id=t.user_id,
                request_ids=[rid for rid in t.request_ids if rid in carried_rids],
                anonymous_ids=list(t.anonymous_ids),
                conflicts=dict(t.conflicts),
                skipped_user_ids=t.skipped_user_ids,
            )
            for t in saved_targets
            if set(t.request_ids) & carried_rids
        ]
    projects = {pid for _, pid, _ in fresh_requests} | {t.project_id for t in carried}
    prior_anonymous = {
        (t.project_id, t.user_id): tuple(t.anonymous_ids)
        for t in saved_targets
        if t.anonymous_ids
    }
    prior_conflicts = {
        (t.project_id, t.user_id): dict(t.conflicts)
        for t in saved_targets
        if t.conflicts
    }
    return resolve_targets(
        fresh_requests,
        _read_edges(ctx, projects),
        carried=carried,
        prior_anonymous=prior_anonymous,
        prior_conflicts=prior_conflicts,
    )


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
            "commit": {k: commit_info.get(k) for k in ("snapshot_id", "commit_ms", "attempts", "conflicts", "snap_changed", "head_moved_during_commit", "catalog_commit_attempts", "internal_retries", "internal_conflicts", "catalog_commit_ms", "commit_phase_ms") if k in commit_info},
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


def _lease_view(ctx: GdprContext) -> tuple[LeaseInfo | None, dict[str, Any]]:
    info = read_lease(ctx.store)
    return info, (info.summary() if info is not None else {"state": "none"})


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
        tables = list(batch.tables)
        unit_keys = list(batch.units)
        remaining = [k for k, u in batch.units.items() if u["status"] != "committed"]
        if batch.phase not in ("cleanup_pending", "finalized"):
            through = date.fromisoformat(batch.state["eligible_through_day"])
            order = {name: i for i, name in enumerate(TABLE_ORDER)}
            existing = set(batch.units)
            added: list[tuple[int, str, str]] = []
            for table_name in TABLE_ORDER:
                if table_name not in ctx.settings.tables and table_name not in batch.tables:
                    continue
                if _table_committed(batch, table_name) or batch.commit_status(table_name) in ("commit_unknown", "applied"):
                    continue
                table = ctx.load(table_name)
                if table is None:
                    continue
                if table_name not in tables:
                    tables = [t for t in TABLE_ORDER if t in set(tables) | {table_name}]
                for day in sorted(d for d in live_files_by_day(table) if d <= through):
                    key = f"{table_name}/{day.isoformat()}"
                    if key not in existing:
                        added.append((order[table_name], day.isoformat(), key))
            if added:
                all_items = [
                    (order.get(u["table"], len(TABLE_ORDER)), u["day"], k, u["status"] != "committed")
                    for k, u in batch.units.items()
                ] + [(o, d, k, True) for o, d, k in added]
                all_items.sort()
                unit_keys = [k for _, _, k, _ in all_items]
                remaining = [k for _, _, k, rem in all_items if rem]
        return {**out, "status": "would_resume", "batch_id": batch.batch_id, "phase": batch.phase,
                "eligible_through_day": batch.state["eligible_through_day"], "units": remaining,
                "unit_count": len(unit_keys), "tables": tables,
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
