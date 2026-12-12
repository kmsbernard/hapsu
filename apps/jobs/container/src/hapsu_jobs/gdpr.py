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
import secrets
import signal
import time
from datetime import date, datetime
from typing import Any

import pyarrow as pa
from pyiceberg.exceptions import CommitFailedException, CommitStateUnknownException, ValidationException
from pyiceberg.io.pyarrow import parquet_file_to_data_file
from pyiceberg.manifest import DataFile
from pyiceberg.table import Table
from pyiceberg.table.snapshots import Snapshot

# Explicit compatibility facade, including helpers used by tests and live harnesses.
# Internal modules import downward only; none imports this orchestration module.
from hapsu_jobs.gdpr_compaction import (
    _compaction_view,
    _heal_compaction,
    _pause_leased,
    _require_maintenance,
    _unrestored,
    pause,
    restore_compaction,
    restore_compaction_unit,
)
from hapsu_jobs.gdpr_iceberg import (
    _actions,
    _candidate_filter,
    _commit_landed,
    _commit_prepared,
    _committed_elsewhere,
    _count_matches,
    _day_position,
    _delete_paths,
    _discard_uncommitted,
    _fetch_manifest_entries,
    _live_paths,
    _paths_from,
    _read_edges,
    _reconcile_commit,
    _reconcile_commits,
    _replacement_path,
    _rewritten_days_filter,
    _s3_deleter_for,
    _tombstoned,
    _write_replacement,
    committed_snapshot,
    day_start_micros,
    deferred_matches,
    eligible_through,
    iter_file_batches,
    live_files_by_day,
    read_file,
    scan_file_matches,
    stream_filtered_chunks,
)
from hapsu_jobs.gdpr_lease import DEFAULT_LEASE_SECONDS, Lease, LeaseError, LeaseLost, read_lease
from hapsu_jobs.gdpr_predicate import Target
from hapsu_jobs.gdpr_queue import BatchEntry
from hapsu_jobs.gdpr_reports import (
    _estimate,
    _lease_view,
    _plan_inputs,
    _plan_summary,
    _PlanInputs,
    _resolve_plan_inputs,
    _resolve_resumed_targets,
    _table_committed,
    build_report,
    preview,
    status,
)
from hapsu_jobs.shared_ids import is_shared_id
from hapsu_jobs.gdpr_state import (
    CLOSED_AFTER,
    EDGES,
    EPOCH,
    EVENTS,
    MANIFEST_FETCH_WORKERS,
    MICROS_PER_DAY,
    PARTITION_SOURCE,
    QUEUE_CAS_ATTEMPTS,
    SNAPSHOT_BATCH,
    SNAPSHOT_JOB,
    ERASE_RULES,
    STATE_FORMAT,
    STATE_VERSION,
    TABLE_ORDER,
    Batch,
    GdprContext,
    GdprError,
    Hooks,
    StalePrepare,
    Terminated,
    _carried_request_ids,
    _check,
    _close_in_index,
    _complete_cleanup,
    _dump,
    _fence,
    _FencedCatalog,
    _finish_cleanup,
    _heal_unplanned_batch,
    _incoming,
    _leased,
    _note_unit,
    _outermost,
    _peak_memory_mb,
    _remove_claimed_from_queue,
    _report_key,
    _scrub_carried_batches,
    _scrub_state,
    _state_key,
    _target_key,
    error_fields,
    load_batch,
    load_index,
    save_batch,
    save_index,
)
from hapsu_jobs.report import error_text, utc_now_iso
from hapsu_jobs.retry import CommitRetriesExhausted, with_commit_retries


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
        if batch.phase in ("cleanup_pending", "finalized"):
            _complete_cleanup(ctx, batch)
            return _plan_leased(ctx, lease, queue_file=queue_file, now=now)
        _reconcile_commits(ctx, batch)
        healed = _heal_compaction(ctx, batch)
        refreshed = _refresh_resumed_plan(ctx, batch)
        if queue_file is None:
            _remove_claimed_from_queue(ctx, index.claimed_request_ids())
        return {**_plan_summary(batch, "resumed"), "compaction_healed": healed, "plan_refreshed": refreshed}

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
        "erase_rules": ERASE_RULES,
        "batch_id": batch_id,
        "created_at": now.isoformat(timespec="seconds"),
        "eligible_through_day": inputs.through.isoformat(),
        "phase": "planned",
        "namespace": ctx.settings.namespace,
        "tables": inputs.tables,
        "requests": requests,
        "targets": [t.as_dict() for t in inputs.targets],
        **({"carried_targets": [t.as_dict() for t in carried]} if carried else {}),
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


def _refresh_resumed_plan(ctx: GdprContext, batch: Batch) -> dict[str, Any]:
    """Reconcile a resumed batch's targets and closed-day units against current Iceberg tables.

    Keeps `eligible_through_day` fixed at the batch's original plan clock, preserves all
    claimed and carried targets, keeps conflict tombstones stable, and leaves already-prepared
    units untouched whenever neither targets nor that partition's live files changed. Once any
    table in the batch has committed, targets and committed tables stay frozen so `events` and
    `identity_edges` always commit under the same target resolution.
    """
    started = time.monotonic()
    through = date.fromisoformat(batch.state["eligible_through_day"])
    candidate_tables = [t for t in TABLE_ORDER if t in ctx.settings.tables or t in batch.tables]
    loaded: dict[str, Table] = {}
    live_by_table: dict[str, dict[date, list[DataFile]]] = {}
    for table_name in candidate_tables:
        if _table_committed(batch, table_name):
            continue
        table = ctx.load(table_name)
        if table is None:
            continue
        live_by_day = live_files_by_day(table)
        if table_name in batch.tables and _committed_elsewhere(
            ctx, batch, table, table_name, live_paths=_paths_from(live_by_day)
        ):
            continue
        loaded[table_name] = table
        live_by_table[table_name] = live_by_day

    any_committed = any(_table_committed(batch, t) for t in batch.tables)
    targets_changed = False
    units_invalidated = 0
    shared_targets_dropped = 0
    rules_upgraded = False
    if not any_committed:
        refreshed_targets = _resolve_resumed_targets(ctx, batch)
        # A shared ID (#252) names many visitors, never one person. A batch claimed before the
        # queue refused such a request still carries it as a target: drop it here, before any
        # commit, so it deletes nothing. Its request has already left the queue.
        shared_targets_dropped = sum(1 for t in refreshed_targets if is_shared_id(t.user_id))
        refreshed_targets = [t for t in refreshed_targets if not is_shared_id(t.user_id)]
        refreshed_dicts = [t.as_dict() for t in refreshed_targets]
        # Prepared work made under older erase rules (a batch planned by 0.1.0-rc.2 or earlier)
        # may already omit rows the current rules keep, such as shared events: redo all of it.
        rules_upgraded = batch.state.get("erase_rules") != ERASE_RULES
        if refreshed_dicts != batch.state["targets"] or rules_upgraded:
            targets_changed = True
            for table_name in list(batch.tables):
                if _table_committed(batch, table_name):
                    continue
                table_units = batch.units_of(table_name)
                if any(u["status"] in ("prepared", "skipped") or u.get("intended_paths") for u in table_units):
                    had_work = sum(1 for u in table_units if u["status"] in ("prepared", "skipped"))
                    _discard_uncommitted(ctx, batch, table_name)
                    units_invalidated += had_work
            batch.state["targets"] = refreshed_dicts
            batch.state["erase_rules"] = ERASE_RULES
            ctx.remember_targets(batch.batch_id, refreshed_targets)

    tables_changed = False
    units_added: list[str] = []
    for table_name in candidate_tables:
        if table_name not in loaded:
            continue
        if table_name not in batch.tables:
            batch.state["tables"] = [t for t in TABLE_ORDER if t in set(batch.tables) | {table_name}]
            tables_changed = True
        live_by_day = live_by_table[table_name]
        stale_units: list[dict[str, Any]] = []
        for day, files in sorted(live_by_day.items()):
            if day > through:
                continue
            key = f"{table_name}/{day.isoformat()}"
            if key not in batch.units:
                batch.units[key] = {
                    "table": table_name,
                    "day": day.isoformat(),
                    "status": "pending",
                    "intended_paths": [],
                }
                units_added.append(key)
                continue
            unit = batch.units[key]
            if unit["status"] in ("prepared", "skipped"):
                paths = [f.file_path for f in files]
                if unit.get("partition_files") != paths:
                    stale_units.append(unit)
        # Invalidate prepared/skipped units whose partition disappeared (e.g. operator TTL drop).
        for unit in batch.units_of(table_name):
            if unit["status"] in ("prepared", "skipped"):
                day = date.fromisoformat(unit["day"])
                if day not in live_by_day and unit.get("partition_files"):
                    stale_units.append(unit)
        if stale_units:
            stale_paths = [p for u in stale_units for p in u.get("intended_paths", [])]
            if stale_paths:
                _delete_paths(ctx, loaded[table_name], stale_paths)
            for unit in stale_units:
                unit.update(status="pending", sources=[], replacements=[], partition_files=None)
            units_invalidated += len(stale_units)

    # Only present when they apply, so ordinary resumes report what they always did.
    upgrade_notes: dict[str, Any] = {
        **({"rules_upgraded": True} if rules_upgraded else {}),
        **({"shared_targets_dropped": shared_targets_dropped} if shared_targets_dropped else {}),
    }
    if targets_changed or tables_changed or units_added or units_invalidated:
        order = {name: i for i, name in enumerate(TABLE_ORDER)}
        batch.state["units"] = dict(
            sorted(
                batch.units.items(),
                key=lambda kv: (order.get(kv[1]["table"], len(TABLE_ORDER)), kv[1]["day"]),
            )
        )
        batch.history.append(
            {
                **_note_unit(batch, "refresh_plan", started),
                "targets_changed": targets_changed,
                "units_added": len(units_added),
                "units_invalidated": units_invalidated,
                **upgrade_notes,
            }
        )
        _fence(ctx)
        save_batch(ctx, batch)
    return {
        "targets_changed": targets_changed,
        "units_added": len(units_added),
        "units_invalidated": units_invalidated,
        **upgrade_notes,
    }


def rewrite(ctx: GdprContext, batch_id: str, unit_key: str) -> dict[str, Any]:
    """Phase 1 for one partition: write replacement files, commit nothing (idempotent)."""
    with _leased(ctx, "continue", batch_id):
        return _rewrite_leased(ctx, batch_id, unit_key)


def _rewrite_leased(ctx: GdprContext, batch_id: str, unit_key: str) -> dict[str, Any]:
    started = time.monotonic()
    batch = load_batch(ctx, batch_id)
    unit = batch.units.get(unit_key)
    if unit is None:
        raise GdprError(f"batch {batch_id} has no unit {unit_key!r}")
    result = {"job": "gdpr", "action": "rewrite", "ok": True, "batch_id": batch_id, "unit": unit_key}
    if unit["status"] == "committed":
        return {**result, "status": "noop"}
    if batch.phase != "paused":
        raise GdprError(f"batch {batch_id} is {batch.phase}: run pause before rewrite")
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
        n_deleted, n_stoned = scan_file_matches(table, table_name, df, targets)
        bytes_read += df.file_size_in_bytes
        if n_deleted == 0 and n_stoned == 0:
            pa.default_memory_pool().release_unused()
            continue
        expected_kept = df.record_count - n_deleted
        if expected_kept < 0:
            raise GdprError(f"{df.file_path}: kept + deleted != rows in file")
        source = {"path": df.file_path, "records": df.record_count, "bytes": df.file_size_in_bytes, "deleted": n_deleted}
        if expected_kept:
            stats: dict[str, int] = {}
            chunks = stream_filtered_chunks(table, table_name, df, targets, stats)
            new = _write_replacement(ctx, table, chunks, intended[i], df)
            if (
                stats.get("read") != df.record_count
                or stats.get("deleted") != n_deleted
                or stats.get("tombstoned") != n_stoned
                or stats.get("kept") != expected_kept
                or new.record_count != expected_kept
            ):
                raise GdprError(f"{df.file_path}: streamed rewrite counts disagree with predicate scan")
            replacements.append({"path": new.file_path, "records": new.record_count, "bytes": new.file_size_in_bytes})
            bytes_written += new.file_size_in_bytes
            source["replacement"] = new.file_path
        sources.append(source)
        matched += n_deleted
        tombstoned += n_stoned
        pa.default_memory_pool().release_unused()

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
    batch.history.append({**_note_unit(batch, "rewrite", started), "unit": unit_key})
    save_batch(ctx, batch)
    if ctx.hooks.after_unit:
        ctx.hooks.after_unit("rewrite", unit_key)
    return {**result, "status": unit["status"], "rows_deleted": matched, "rows_tombstoned": tombstoned,
            "bytes_read": bytes_read, "bytes_written": bytes_written}  # fmt: skip


def commit(ctx: GdprContext, batch_id: str, table_name: str) -> dict[str, Any]:
    """Phase 2 for one table: one atomic overwrite of every prepared partition (idempotent)."""
    with _leased(ctx, "continue", batch_id):
        return _commit_leased(ctx, batch_id, table_name)


def _commit_leased(ctx: GdprContext, batch_id: str, table_name: str) -> dict[str, Any]:
    started = time.monotonic()
    batch = load_batch(ctx, batch_id)
    result: dict[str, Any] = {"job": "gdpr", "action": "commit", "ok": True, "batch_id": batch_id, "table": table_name}
    units = batch.units_of(table_name)
    if table_name not in batch.tables:
        raise GdprError(f"batch {batch_id} has no table {table_name!r}")
    if batch.commit_status(table_name) in ("commit_unknown", "applied"):
        _reconcile_commit(ctx, batch, table_name, ctx.load(table_name))
    commit_record = batch.commits.get(table_name, {})
    if (units and all(u["status"] == "committed" for u in units)) or commit_record.get("status") in ("committed", "nothing_to_delete"):
        return {**result, **commit_record, "status": "noop"}
    if batch.phase != "paused":
        raise GdprError(f"batch {batch_id} is {batch.phase}: run pause before commit")
    if table_name == EDGES and any(u["status"] != "committed" for u in batch.units_of(EVENTS) if u["status"] != "skipped"):
        raise GdprError("commit events before identity_edges")
    not_ready = [k for k, u in batch.units.items() if u["table"] == table_name and u["status"] == "pending"]
    if not_ready:
        raise GdprError(f"partitions not rewritten yet: {not_ready}")
    table = ctx.load(table_name)
    if table is None:
        raise GdprError(f"table {table_name} disappeared")
    if committed_snapshot(table, batch.batch_id) is not None:
        _committed_elsewhere(ctx, batch, table, table_name)
        return {**result, **batch.commits[table_name], "status": "noop"}

    prepared = [u for u in units if u["status"] == "prepared"]
    ours = [p for u in units for p in u.get("intended_paths", [])]
    initial_live: dict[date, list[DataFile]] | None = None
    if ours or prepared:
        initial_live = live_files_by_day(table)
    if ours and _committed_elsewhere(
        ctx, batch, table, table_name, live_paths=_paths_from(initial_live or {})
    ):
        return {**result, **batch.commits[table_name], "status": "noop"}

    if not prepared:
        for u in units:
            u["status"] = "committed"
        batch.commits[table_name] = {"snapshot_id": None, "status": "nothing_to_delete"}
        save_batch(ctx, batch)
        _delete_paths(ctx, table, ours)
        return {**result, "status": "nothing_to_delete"}

    try:
        outcome = _commit_prepared(ctx, batch, table_name, table, prepared, initial_live)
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

    record = batch.commits[table_name]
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
    batch.commits[table_name] = {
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
    batch.history.append({**_note_unit(batch, "commit", started), "table": table_name})
    save_batch(ctx, batch)  # the commit is recorded before any cleanup that a lost lease could stop
    referenced = {r["path"] for u in units for r in u.get("replacements", [])}
    unreferenced = [p for u in units for p in u.get("intended_paths", []) if p not in referenced]
    _delete_paths(ctx, table, unreferenced)
    if ctx.hooks.after_unit:
        ctx.hooks.after_unit("commit", table_name)
    if problems:
        raise GdprError(f"{table_name} committed but the snapshot summary disagrees with the plan: {problems}")
    return {**result, "status": "committed", **batch.commits[table_name]}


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
    if batch.phase in ("cleanup_pending", "finalized"):
        report_obj = ctx.store.get(_report_key(batch_id))
        _complete_cleanup(ctx, batch)
        return {**result, "ok": True, "status": "noop", "report": json.loads(report_obj.data) if report_obj else None}
    restore_compaction(ctx, batch)
    open_units = [k for k, u in batch.units.items() if u["status"] != "committed"]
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
    batch.phase = "cleanup_pending"
    batch.state["finished_at"] = utc_now_iso()
    batch.history.append(_note_unit(batch, "finalize", started))
    report = build_report(batch)
    report["duration_ms"] = round(sum(h.get("duration_ms", 0) for h in batch.history), 1)
    ctx.store.put(_report_key(batch_id), _dump(report))
    save_batch(ctx, batch)
    _complete_cleanup(ctx, batch)
    return {**result, "ok": True, "status": "finalized", "report": report}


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
    if batch.phase == "cleanup_pending":
        _complete_cleanup(ctx, batch)
        return {**result, "ok": True, "status": "finalized"}
    if batch.phase == "finalized":
        return {**result, "ok": True, "status": "noop"}
    try:
        _reconcile_commits(ctx, batch)
    except CommitStateUnknownException:
        return {**result, "ok": True, "status": "quarantined", "error_code": "commit_unknown",
                "compaction": batch.compaction}
    removed: dict[str, int] = {}
    errors: list[str] = []
    failure_fields: dict[str, Any] = {}
    for table_name in batch.tables:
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
    batch.phase = "aborted"
    save_batch(ctx, batch)
    return {**result, "ok": not errors, "status": "aborted", "orphans_removed": removed,
            "compaction": batch.compaction, **({"error": "; ".join(errors), **failure_fields} if errors else {})}  # fmt: skip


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
