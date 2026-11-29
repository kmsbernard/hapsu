"""Pause, restore, and heal the GDPR compaction guard.

The original setting is journaled before disabling maintenance. Reconciliation
must precede restoration so an unresolved commit retains its quarantine.
"""

from __future__ import annotations

import time
from typing import Any

from hapsu_cleanup.gdpr_iceberg import (
    _reconcile_commits,
)
from hapsu_cleanup.gdpr_lease import LeaseError
from hapsu_cleanup.gdpr_state import (
    Batch,
    GdprContext,
    GdprError,
    _fence,
    _leased,
    _note_unit,
    _outermost,
    _state_key,
    load_batch,
    load_index,
    save_batch,
)
from hapsu_cleanup.maintenance import CompactionState, MaintenanceClient, MaintenanceError, wait_not_running
from hapsu_cleanup.report import error_text, utc_now_iso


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
    if batch.phase in ("cleanup_pending", "finalized"):
        return {"job": "gdpr", "action": "pause", "ok": True, "status": "noop", "batch_id": batch_id}
    client = _require_maintenance(ctx)
    ns = ctx.settings.namespace
    for table_name in batch.tables:
        record = batch.compaction.setdefault(table_name, {})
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
    batch.phase = "paused"
    batch.history.append(_note_unit(batch, "pause", started))
    save_batch(ctx, batch)
    return {"job": "gdpr", "action": "pause", "ok": True, "status": "paused", "batch_id": batch_id, "compaction": batch.compaction}


def restore_compaction(ctx: GdprContext, batch: Batch) -> dict[str, Any]:
    """Put every paused table back to its saved setting and read it back (idempotent).

    The saved setting is the one found before the job first disabled compaction, so a table
    an operator had disabled stays disabled. The caller holds the lease.
    """
    _reconcile_commits(ctx, batch)
    if not batch.compaction:
        return {}
    client = _require_maintenance(ctx)
    ns = ctx.settings.namespace
    problems: list[str] = []
    for table_name, record in batch.compaction.items():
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
    return batch.compaction


def _unrestored(batch: Batch) -> list[str]:
    """Tables whose compaction this batch saved and may have disabled, and not put back."""
    return [t for t, r in batch.compaction.items() if "before" in r and not r.get("restored")]


def _heal_compaction(ctx: GdprContext, batch: Batch) -> dict[str, Any]:
    """Put back compaction an abandoned batch left disabled. The caller holds the lease, so
    the batch is not being worked on by anyone else; a resumed run pauses again.

    Only the setting this batch saved before it paused is put back: a table that was
    disabled before the batch paused it stays disabled. The batch leaves `paused`, so
    rewrite and commit refuse until pause runs again.
    """
    tables = _unrestored(batch)
    if not tables or batch.phase == "finalized":
        return {}
    restore_compaction(ctx, batch)
    if batch.phase == "paused":
        batch.phase = "aborted"
    batch.history.append({"action": "heal_compaction", "at": utc_now_iso(), "tables": tables, "owner": ctx.owner})
    save_batch(ctx, batch)
    records = batch.compaction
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


def _compaction_view(ctx: GdprContext, batch: Batch | None, lease_live: bool) -> dict[str, Any]:
    """Compaction now versus what the open batch saved, and what plan would do about it."""
    out: dict[str, Any] = {}
    records = batch.compaction if batch is not None else {}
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
        commit_status = batch.commit_status(table_name) if batch else None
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
