"""Integration regression tests for GDPR claim/resume + history import coexistence (issue #134).

Verifies both layers of protection against stale GDPR deletion plans across
`claim -> import (closed day / identity edge) -> resume` interleavings:

1. Primary fence (Option A, `import_load.py`): history imports refuse non-destructively
   (`GdprBatchOpenError` / `error_code="gdpr_batch_open"`) whenever an open GDPR deletion
   batch exists, while preserving `lease_busy` when a live GDPR lease is held.
2. Defense-in-depth (Option B, `gdpr.py`): resuming a pre-commit GDPR batch safely
   reconciles saved targets and closed-day units against current Iceberg tables without
   losing claimed/carried targets, churning tombstones, or invalidating unaffected units.
"""

from __future__ import annotations

import gzip
import io
import json
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from gdpr_support import (
    NOW,
    OLD,
    OLD2,
    OPEN,
    OTHER,
    SHARED,
    SOLE,
    TARGET,
    TARGET_QUEUE,
    RecordingStore,
    later,
    queue_doc,
    snapshot_ids,
)
from support import all_rows, at, live_file_paths, records

from hapsu_jobs import cli, gdpr, import_load, ttl
from hapsu_jobs.gdpr_lease import (
    DEFAULT_LEASE_SECONDS,
    TAKEOVER_MARGIN_SECONDS,
    LeaseHeld,
    read_lease,
)
from hapsu_jobs.gdpr_predicate import TOMBSTONE_PREFIX
from hapsu_jobs.gdpr_queue import INDEX_KEY
from hapsu_jobs.store import LocalStore

EVENT_COLUMNS = ("__ingest_ts", "project_id", "event_id", "distinct_id", "user_id")
EDGE_COLUMNS = ("__ingest_ts", "project_id", "from_id", "to_id", "edge_type", "event_id")
ABSENT_CLOSED_DAY = date(2026, 9, 15)
EXPIRE = DEFAULT_LEASE_SECONDS + TAKEOVER_MARGIN_SECONDS + 10


def _import_event_row(
    day: date,
    event_id: str,
    distinct_id: str,
    *,
    project_id: str = "p1",
    user_id: str | None = None,
    hh: int = 10,
) -> dict[str, Any]:
    ts = f"{day.isoformat()}T{hh:02d}:00:00.000000Z"
    row: dict[str, Any] = {
        "__ingest_ts": ts,
        "project_id": project_id,
        "event_id": event_id,
        "received_at": ts,
        "occurred_at": ts,
        "original_at": ts,
        "time_basis": "client",
        "event_kind": "track",
        "event_name": "Imported Event",
        "distinct_id": distinct_id,
        "distinct_id_kind": "user" if user_id else "unknown",
        "platform": "ios",
        "properties": {"source": "history"},
        "context": {"library": {"name": "posthog-react-native"}},
        "source_protocol": "posthog",
        "normalization_version": 2,
    }
    if user_id is not None:
        row["user_id"] = user_id
    return row


def _import_edge_row(
    day: date,
    event_id: str,
    from_id: str,
    to_id: str,
    *,
    project_id: str = "p1",
    edge_type: str = "identify",
    hh: int = 10,
) -> dict[str, Any]:
    ts = f"{day.isoformat()}T{hh:02d}:00:00.000000Z"
    return {
        "__ingest_ts": ts,
        "project_id": project_id,
        "from_id": from_id,
        "to_id": to_id,
        "received_at": ts,
        "occurred_at": ts,
        "event_id": event_id,
        "edge_type": edge_type,
        "source_protocol": "posthog",
        "normalization_version": 2,
    }


def _stage_import(
    import_store: LocalStore,
    run_id: str,
    days_payload: dict[date, dict[str, list[tuple[str, list[dict[str, Any]]]]]],
    *,
    project_id: str = "p1",
) -> None:
    manifest_days: dict[str, dict[str, list[dict[str, Any]]]] = {}
    for day, per_table in sorted(days_payload.items()):
        table_entries: dict[str, list[dict[str, Any]]] = {}
        for table_name, chunks in per_table.items():
            refs = []
            for chunk_id, rows in chunks:
                key = f"{run_id}/chunks/{chunk_id}.jsonl.gz"
                raw = "".join(json.dumps(r) + "\n" for r in rows).encode("utf-8")
                import_store.put(key, gzip.compress(raw))
                refs.append({"chunk_id": chunk_id, "key": key, "rows": len(rows)})
            table_entries[table_name] = refs
        manifest_days[day.isoformat()] = table_entries

    manifest = {
        "format": import_load.MANIFEST_FORMAT,
        "version": import_load.MANIFEST_VERSION,
        "run_id": run_id,
        "source": "posthog",
        "project_id": project_id,
        "days": manifest_days,
    }
    import_store.put(import_load.manifest_key(run_id), json.dumps(manifest).encode("utf-8"))


def _make_import_ctx(
    gdpr_ctx: gdpr.GdprContext,
    tmp_path: Path,
    *,
    owner: str = "imp-wf-1",
    import_store: LocalStore | None = None,
) -> tuple[import_load.ImportContext, LocalStore]:
    store = import_store or LocalStore(tmp_path / "import")
    return (
        import_load.ImportContext(
            catalog=gdpr_ctx.catalog,
            settings=gdpr_ctx.settings,
            import_store=store,
            lease_store=gdpr_ctx.store,
            owner=owner,
            wall_clock=lambda: NOW,
        ),
        store,
    )


def _stage_interleaving_payload(import_store: LocalStore, run_id: str) -> None:
    _stage_import(
        import_store,
        run_id,
        {
            ABSENT_CLOSED_DAY: {
                "events": [
                    (
                        "ev-20260915-0",
                        [
                            _import_event_row(ABSENT_CLOSED_DAY, "ev-imported-target", TARGET),
                            _import_event_row(ABSENT_CLOSED_DAY, "ev-imported-other", OTHER),
                        ],
                    )
                ],
                "identity_edges": [
                    (
                        "ed-20260915-0",
                        [_import_edge_row(ABSENT_CLOSED_DAY, "ed-imported-link", "anon-late-link", TARGET)],
                    )
                ],
            }
        },
    )


# ---------------------------------------------------------------- Option A: import open-batch fence


def test_claim_import_resume_fences_import_and_completes_cleanly(tables, make_ctx, tmp_path: Path):
    """Issue #134 regression: claim (release lease, open batch) -> import attempt is fenced with
    `gdpr_batch_open` without mutating the lease or Iceberg; resuming GDPR finishes cleanly;
    a subsequent import succeeds once no batch is open."""
    events, edges = tables["events"], tables["identity_edges"]
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(OLD, 14),
                    "project_id": "p1",
                    "event_id": "ev-anon-before-claim",
                    "distinct_id": "anon-late-link",
                    "user_id": None,
                }
            ],
        )
    )

    # 1. GDPR claim: opens a deletion batch, then releases the shared lease.
    claim_ctx = make_ctx(owner="gdpr-claim")
    claimed = gdpr.plan(claim_ctx, queue_file=TARGET_QUEUE, now=NOW)
    assert claimed["status"] == "planned"
    assert gdpr.release(claim_ctx)["status"] == "released"
    lease_before = read_lease(claim_ctx.store)
    snaps_before = snapshot_ids(tables)

    # 2. History import is fenced cleanly before taking the lease or writing anything.
    imp_ctx, import_store = _make_import_ctx(claim_ctx, tmp_path, owner="imp-between")
    _stage_interleaving_payload(import_store, "run-interleave")

    with pytest.raises(import_load.GdprBatchOpenError) as exc_info:
        import_load.plan(imp_ctx, "run-interleave", now=NOW)
    assert exc_info.value.batch_id == claimed["batch_id"]
    assert exc_info.value.phase == "planned"
    assert import_load.error_fields(exc_info.value) == {
        "error_code": "gdpr_batch_open",
        "open_batch": claimed["batch_id"],
        "open_batch_phase": "planned",
    }

    # Lease, tables, and staged manifest are untouched.
    lease_after = read_lease(claim_ctx.store)
    assert lease_after is not None and lease_after.etag == lease_before.etag
    assert snapshot_ids(tables) == snaps_before
    assert import_store.get(import_load.manifest_key("run-interleave")) is not None

    # 3. Resume and finalize the open GDPR batch.
    resumed = gdpr.run(make_ctx(owner="gdpr-resume"), now=NOW)
    assert resumed["ok"] is True and resumed["batch_id"] == claimed["batch_id"]
    assert gdpr.load_index(claim_ctx)[0].open_batch is None

    # 4. Once the GDPR batch is closed (even with carry_over=True for open partitions!),
    #    history import proceeds normally.
    assert resumed["report"]["carry_over"] is True
    imp_ctx2, _ = _make_import_ctx(claim_ctx, tmp_path, owner="imp-after", import_store=import_store)
    planned_imp = import_load.plan(imp_ctx2, "run-interleave", now=NOW)
    assert planned_imp["status"] == "planned" and planned_imp["days"] == [ABSENT_CLOSED_DAY.isoformat()]
    loaded = import_load.load_day(imp_ctx2, "run-interleave", ABSENT_CLOSED_DAY, now=NOW)
    assert loaded["rows"] == 3
    assert import_load.finalize(imp_ctx2, "run-interleave")["lease_released"] is True
    assert "ev-imported-other" in {r[2] for r in all_rows(events, EVENT_COLUMNS)}


def test_import_dry_run_reports_open_gdpr_batch_without_mutating(tables, make_ctx, tmp_path: Path):
    claim_ctx = make_ctx(owner="gdpr-claim-dry")
    claimed = gdpr.plan(claim_ctx, queue_file=TARGET_QUEUE, now=NOW)
    gdpr.release(claim_ctx)

    imp_ctx, import_store = _make_import_ctx(claim_ctx, tmp_path, owner="imp-dry")
    _stage_interleaving_payload(import_store, "run-dry")
    recording_lease = RecordingStore(claim_ctx.store)
    imp_ctx.lease_store = recording_lease

    dry = import_load.plan(imp_ctx, "run-dry", now=NOW, dry_run=True)
    assert dry["ok"] is True
    assert dry["status"] == "planned"
    assert dry["refused_by_open_batch"] is True
    assert dry["open_gdpr_batch"] == claimed["batch_id"]
    assert dry["open_gdpr_batch_phase"] == "planned"
    assert recording_lease.writes == []


def test_import_preserves_lease_busy_when_active_gdpr_holds_live_lease(tables, make_ctx, tmp_path: Path):
    """While an active GDPR run holds a live lease, import must still report `lease_busy` so
    ImportWorkflow's 90-minute bounded wait continues to work as specified in brief §6.9."""
    active_ctx = make_ctx(owner="gdpr-active")
    gdpr.plan(active_ctx, queue_file=TARGET_QUEUE, now=NOW)

    imp_ctx, import_store = _make_import_ctx(active_ctx, tmp_path, owner="imp-wait")
    _stage_interleaving_payload(import_store, "run-active-gdpr")

    with pytest.raises(LeaseHeld) as exc_info:
        import_load.plan(imp_ctx, "run-active-gdpr", now=NOW)
    fields = import_load.error_fields(exc_info.value)
    assert fields["error_code"] == "lease_busy"
    assert fields["lease"]["kind"] == "gdpr"
    assert fields["lease"]["owner"] == "gdpr-active"


def test_import_fences_expired_abandoned_gdpr_batch_without_overwriting_lease(
    tables, make_ctx, clock, tmp_path: Path
):
    """If a GDPR run stalls past its lease TTL with an open batch (compaction disabled),
    import refuses with `gdpr_batch_open` WITHOUT taking/overwriting `lease.json`, so the
    GDPR run's delayed `abort --rollback` still owns its lease and can clean up."""
    gdpr_ctx = make_ctx(owner="gdpr-stalled", monotonic=clock)
    planned = gdpr.plan(gdpr_ctx, queue_file=TARGET_QUEUE, now=NOW)
    batch_id = planned["batch_id"]
    gdpr.pause(gdpr_ctx, batch_id)
    gdpr.rewrite(gdpr_ctx, batch_id, planned["units"][0])
    clock.advance(EXPIRE)

    imp_ctx, import_store = _make_import_ctx(gdpr_ctx, tmp_path, owner="imp-after-expire")
    _stage_interleaving_payload(import_store, "run-expired-gdpr")

    with pytest.raises(import_load.GdprBatchOpenError) as exc_info:
        import_load.plan(imp_ctx, "run-expired-gdpr", now=NOW)
    assert exc_info.value.batch_id == batch_id
    assert exc_info.value.phase == "paused"

    # Original GDPR owner still appears on lease.json, so rollback abort is NOT fenced out.
    lease = read_lease(gdpr_ctx.store)
    assert lease is not None and lease.owner == "gdpr-stalled"
    aborted = gdpr.abort(make_ctx(owner="gdpr-stalled", monotonic=clock), batch_id, rollback=True)
    assert aborted["ok"] is True and aborted["status"] == "aborted"


def test_import_fences_half_committed_aborted_batch_and_cli_emits_structured_error(
    tables, make_ctx, catalog_env, tmp_path: Path
):
    """After `commit events` + `abort` (events committed, identity_edges pending, lease released),
    both Python API and CLI refuse history import with structured `gdpr_batch_open` and no PII."""
    gdpr_ctx = make_ctx(owner="gdpr-half")
    planned = gdpr.plan(gdpr_ctx, queue_file=TARGET_QUEUE, now=NOW)
    batch_id = planned["batch_id"]
    gdpr.pause(gdpr_ctx, batch_id)
    for unit in planned["units"]:
        gdpr.rewrite(gdpr_ctx, batch_id, unit)
    gdpr.commit(gdpr_ctx, batch_id, "events")
    assert gdpr.abort(gdpr_ctx, batch_id)["status"] == "aborted"

    import_store = LocalStore(tmp_path / "import")
    _stage_interleaving_payload(import_store, "run-half")
    env = {
        **catalog_env,
        "HAPSU_GDPR_STORE": f"file://{gdpr_ctx.store.root}",
        "HAPSU_IMPORT_STORE": f"file://{import_store.root}",
    }
    buf = io.StringIO()
    code = cli.main(
        ["import", "plan", "--run-id", "run-half", "--owner", "imp-cli", "--now", NOW.isoformat()],
        env=env,
        stdout=buf,
    )
    text = buf.getvalue()
    payload = json.loads(text.strip())
    assert code == 1
    assert payload["ok"] is False
    assert payload["error_code"] == "gdpr_batch_open"
    assert payload["open_batch"] == batch_id
    assert payload["open_batch_phase"] == "aborted"
    for identifier in (TARGET, OTHER, SOLE, SHARED):
        assert identifier not in text


def test_import_concurrent_active_gdpr_claim_is_classified_as_lease_busy(
    tables, make_ctx, tmp_path: Path
):
    """P2 regression: if an active GDPR run acquires and keeps a live lease while publishing
    `index.open_batch` right before import reads `index.json`, import must classify the refusal
    as `LeaseHeld` (`lease_busy`, letting ImportWorkflow wait per §6.9) rather than terminal
    `GdprBatchOpenError`, and must never overwrite the active GDPR lease."""
    gdpr_ctx = make_ctx(owner="gdpr-active-race")
    imp_ctx, import_store = _make_import_ctx(gdpr_ctx, tmp_path, owner="imp-active-race")
    _stage_interleaving_payload(import_store, "run-active-race")

    real_store = gdpr_ctx.store
    triggered = {"done": False}

    class _ConcurrentClaimStore:
        def __getattr__(self, name: str) -> Any:
            return getattr(real_store, name)

        def get(self, key: str) -> Any:
            if key == INDEX_KEY and not triggered["done"]:
                triggered["done"] = True
                planned = gdpr.plan(gdpr_ctx, queue_file=TARGET_QUEUE, now=NOW)
                assert planned["status"] == "planned"
                live_lease = read_lease(real_store)
                assert live_lease is not None and live_lease.live() and live_lease.kind == "gdpr"
            return real_store.get(key)

    imp_ctx.lease_store = _ConcurrentClaimStore()  # type: ignore[assignment]
    imp_ctx.heartbeat_store = real_store

    with pytest.raises(LeaseHeld) as exc_info:
        import_load.plan(imp_ctx, "run-active-race", now=NOW)
    assert triggered["done"] is True
    fields = import_load.error_fields(exc_info.value)
    assert fields["error_code"] == "lease_busy"
    assert fields["lease"]["kind"] == "gdpr"
    assert fields["lease"]["owner"] == "gdpr-active-race"
    # Active GDPR lease was never overwritten.
    lease = read_lease(real_store)
    assert lease is not None and lease.owner == "gdpr-active-race" and lease.live()


def test_import_succeeds_when_active_gdpr_finalizes_during_open_batch_precheck(
    tables, make_ctx, tmp_path: Path
):
    """If an active GDPR batch finalizes (clearing `index.open_batch` and releasing the lease)
    between import's first `index.json` read and its lease check, import proceeds cleanly instead
    of raising a stale `GdprBatchOpenError`."""
    gdpr_ctx = make_ctx(owner="gdpr-finishing")
    planned = gdpr.plan(gdpr_ctx, queue_file=TARGET_QUEUE, now=NOW)
    assert planned["status"] == "planned"

    imp_ctx, import_store = _make_import_ctx(gdpr_ctx, tmp_path, owner="imp-after-finish")
    _stage_interleaving_payload(import_store, "run-after-finish")

    real_store = gdpr_ctx.store
    finalized = {"done": False}

    class _FinishMidCheckStore:
        def __getattr__(self, name: str) -> Any:
            return getattr(real_store, name)

        def get(self, key: str) -> Any:
            result = real_store.get(key)
            if key == INDEX_KEY and not finalized["done"]:
                finalized["done"] = True
                # GDPR finishes right after import's first index read returns the open batch.
                done = gdpr.run(gdpr_ctx, now=NOW)
                assert done["ok"] is True and done["status"] == "finalized"
            return result

    imp_ctx.lease_store = _FinishMidCheckStore()  # type: ignore[assignment]
    imp_ctx.heartbeat_store = real_store

    res = import_load.plan(imp_ctx, "run-after-finish", now=NOW)
    assert finalized["done"] is True
    assert res["ok"] is True and res["status"] == "planned"
    import_load.release(imp_ctx)


def test_import_toctou_post_acquire_recheck_releases_lease(tables, make_ctx, tmp_path: Path):
    """If a GDPR batch opens and releases in the window between the pre-check and lease acquire,
    the post-acquire check catches it and releases the lease immediately."""
    gdpr_ctx = make_ctx(owner="gdpr-race")
    imp_ctx, import_store = _make_import_ctx(gdpr_ctx, tmp_path, owner="imp-race")
    _stage_interleaving_payload(import_store, "run-race")

    orig_acquire = imp_ctx.acquire_lease

    def acquire_after_gdpr_claims(mode: str):
        # GDPR claims & releases right before import acquires the lease.
        gdpr.plan(gdpr_ctx, queue_file=TARGET_QUEUE, now=NOW)
        gdpr.release(gdpr_ctx)
        return orig_acquire(mode)

    imp_ctx.acquire_lease = acquire_after_gdpr_claims  # type: ignore[method-assign]
    with pytest.raises(import_load.GdprBatchOpenError):
        import_load.plan(imp_ctx, "run-race", now=NOW)
    lease = read_lease(gdpr_ctx.store)
    assert lease is not None and lease.released is True


def test_import_load_day_fences_open_batch_and_corrupt_index_fails_closed(tables, make_ctx, tmp_path: Path):
    gdpr_ctx = make_ctx(owner="gdpr-direct")
    imp_ctx, import_store = _make_import_ctx(gdpr_ctx, tmp_path, owner="imp-direct")
    _stage_interleaving_payload(import_store, "run-direct")

    # 1. Even if import already acquired a lease before index.json got an open_batch, load_day refuses.
    import_load.plan(imp_ctx, "run-direct", now=NOW)
    gdpr_ctx.store.put(
        INDEX_KEY,
        json.dumps(
            {
                "format": "hapsu-gdpr-index",
                "version": 1,
                "open_batch": "20261129T100000Z-deadbe",
                "batches": [],
            }
        ).encode("utf-8"),
    )
    snaps = snapshot_ids(tables)
    with pytest.raises(import_load.GdprBatchOpenError) as exc_info:
        import_load.load_day(imp_ctx, "run-direct", ABSENT_CLOSED_DAY, now=NOW)
    assert exc_info.value.batch_id == "20261129T100000Z-deadbe"
    assert snapshot_ids(tables) == snaps
    import_load.release(imp_ctx)

    # 2. Corrupt index.json fails closed rather than silently committing.
    gdpr_ctx.store.put(INDEX_KEY, b"{not-json")
    with pytest.raises(import_load.ImportLoadError, match="unreadable"):
        import_load.plan(imp_ctx, "run-direct", now=NOW)


# ---------------------------------------------------------------- Option B: GDPR resume reconciliation


def test_resume_discovers_newly_added_closed_day_and_identity_edge_after_claim(tables, make_ctx):
    """Defense-in-depth: even if closed-day events and/or a new identity edge land in Iceberg
    between `claim` and `resume` (e.g., live Pipelines identity edge or external writer), resuming
    the pre-commit GDPR batch refreshes targets and closed-day units and deletes all matching rows."""
    events, edges = tables["events"], tables["identity_edges"]
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(OLD, 14),
                    "project_id": "p1",
                    "event_id": "ev-anon-before-claim",
                    "distinct_id": "anon-late-link",
                    "user_id": None,
                }
            ],
        )
    )

    claim_ctx = make_ctx(owner="gdpr-claim-b")
    claimed = gdpr.plan(claim_ctx, queue_file=TARGET_QUEUE, now=NOW)
    gdpr.release(claim_ctx)
    assert f"events/{ABSENT_CLOSED_DAY.isoformat()}" not in claimed["units"]
    assert f"identity_edges/{ABSENT_CLOSED_DAY.isoformat()}" not in claimed["units"]

    # Append a previously absent closed day to events AND an identity link to identity_edges.
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(ABSENT_CLOSED_DAY, 10),
                    "project_id": "p1",
                    "event_id": "ev-late-closed-target",
                    "distinct_id": TARGET,
                    "user_id": None,
                },
                {
                    "__ingest_ts": at(ABSENT_CLOSED_DAY, 11),
                    "project_id": "p1",
                    "event_id": "ev-late-closed-other",
                    "distinct_id": OTHER,
                    "user_id": None,
                },
            ],
        )
    )
    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(ABSENT_CLOSED_DAY, 10),
                    "received_at": at(ABSENT_CLOSED_DAY, 10),
                    "occurred_at": at(ABSENT_CLOSED_DAY, 10),
                    "project_id": "p1",
                    "from_id": "anon-late-link",
                    "to_id": TARGET,
                    "edge_type": "identify",
                    "event_id": "ed-late-link",
                }
            ],
        )
    )

    # Read-only preview reflects the newly present closed-day units without writing to the store.
    preview_ctx = make_ctx(owner="gdpr-preview")
    preview_ctx.store = RecordingStore(claim_ctx.store)
    prev = gdpr.preview(preview_ctx, now=NOW)
    assert prev["status"] == "would_resume"
    assert f"events/{ABSENT_CLOSED_DAY.isoformat()}" in prev["units"]
    assert f"identity_edges/{ABSENT_CLOSED_DAY.isoformat()}" in prev["units"]
    assert preview_ctx.store.writes == []

    # Resume plan reconciles both targets and closed-day units while preserving original clock.
    resume_ctx = make_ctx(owner="gdpr-resume-b")
    resumed = gdpr.plan(resume_ctx, now=later(1))
    assert resumed["status"] == "resumed"
    assert resumed["batch_id"] == claimed["batch_id"]
    assert resumed["eligible_through_day"] == claimed["eligible_through_day"]
    assert resumed["plan_refreshed"] == {
        "targets_changed": True,
        "units_added": 2,
        "units_invalidated": 0,
    }
    assert f"events/{ABSENT_CLOSED_DAY.isoformat()}" in resumed["units"]
    assert f"identity_edges/{ABSENT_CLOSED_DAY.isoformat()}" in resumed["units"]

    finished = gdpr.run(resume_ctx, now=later(1))
    assert finished["ok"] is True and finished["batch_id"] == claimed["batch_id"]

    remaining_events = {r[2] for r in all_rows(events, EVENT_COLUMNS)}
    remaining_edges = {r[5] for r in all_rows(edges, EDGE_COLUMNS)}
    assert "ev-late-closed-target" not in remaining_events
    assert "ev-anon-before-claim" not in remaining_events
    assert "ed-late-link" not in remaining_edges
    assert "ev-late-closed-other" in remaining_events


def test_resume_preserves_unaffected_prepared_units_and_tombstones_when_only_new_day_added(
    tables, make_ctx
):
    """Adding a new closed day without changing targets adds only the new pending unit,
    keeps already-prepared units intact (rewrite -> noop), and never churns conflict tombstones."""
    events = tables["events"]
    first = make_ctx(owner="gdpr-part-1")
    planned = gdpr.plan(first, queue_file=TARGET_QUEUE, now=NOW)
    batch_id = planned["batch_id"]
    tombstones_before = gdpr.load_batch(first, batch_id).targets()[0].conflicts
    assert SHARED in tombstones_before

    gdpr.pause(first, batch_id)
    old_unit = f"events/{OLD.isoformat()}"
    assert gdpr.rewrite(first, batch_id, old_unit)["status"] == "prepared"
    gdpr.release(first)

    # Add a new closed-day events partition only (no identity_edges change).
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(ABSENT_CLOSED_DAY, 12),
                    "project_id": "p1",
                    "event_id": "ev-new-day-only",
                    "distinct_id": TARGET,
                    "user_id": None,
                }
            ],
        )
    )

    second = make_ctx(owner="gdpr-part-2")
    resumed = gdpr.plan(second, now=NOW)
    assert resumed["plan_refreshed"] == {
        "targets_changed": False,
        "units_added": 1,
        "units_invalidated": 0,
    }
    # Conflict tombstones stayed identical and `old_unit` stayed `prepared`.
    batch = gdpr.load_batch(second, batch_id)
    assert batch.targets()[0].conflicts == tombstones_before
    assert batch.units[old_unit]["status"] == "prepared"

    gdpr.pause(second, batch_id)
    assert gdpr.rewrite(second, batch_id, old_unit)["status"] == "noop"
    for unit in resumed["units"]:
        if unit != old_unit:
            gdpr.rewrite(second, batch_id, unit)
    gdpr.commit(second, batch_id, "events")
    gdpr.commit(second, batch_id, "identity_edges")
    out = gdpr.finalize(second, batch_id)
    assert out["ok"] is True
    assert "ev-new-day-only" not in {r[2] for r in all_rows(events, EVENT_COLUMNS)}


def test_resume_invalidates_prepared_units_when_new_edge_makes_sole_anon_shared(
    tables, make_ctx, catalog_env
):
    """If a previously sole-owned anonymous ID becomes shared before commit, resume invalidates
    prepared replacement files, re-rewrites under shared-device protection, and tombstones the edge."""
    events, edges = tables["events"], tables["identity_edges"]
    first = make_ctx(owner="gdpr-share-1")
    planned = gdpr.plan(first, queue_file=TARGET_QUEUE, now=NOW)
    batch_id = planned["batch_id"]
    gdpr.pause(first, batch_id)
    old_unit = f"events/{OLD.isoformat()}"
    assert gdpr.rewrite(first, batch_id, old_unit)["status"] == "prepared"
    old_replacements = [
        r["path"] for r in gdpr.load_batch(first, batch_id).units[old_unit]["replacements"]
    ]
    assert old_replacements
    gdpr.release(first)

    # A new edge links SOLE to OTHER, making SOLE a shared anonymous ID!
    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(OLD2, 16),
                    "received_at": at(OLD2, 16),
                    "occurred_at": at(OLD2, 16),
                    "project_id": "p1",
                    "from_id": SOLE,
                    "to_id": OTHER,
                    "edge_type": "identify",
                    "event_id": "ed-sole-now-shared",
                }
            ],
        )
    )

    second = make_ctx(owner="gdpr-share-2")
    resumed = gdpr.plan(second, now=NOW)
    assert resumed["plan_refreshed"]["targets_changed"] is True
    assert resumed["plan_refreshed"]["units_invalidated"] == 1
    # Stale replacement files written under the old targets were removed cleanly.
    assert all(not events.io.new_input(p).exists() for p in old_replacements)
    batch = gdpr.load_batch(second, batch_id)
    assert batch.units[old_unit]["status"] == "pending"
    assert SOLE not in batch.targets()[0].anonymous_ids
    assert SOLE in batch.targets()[0].conflicts

    out = gdpr.run(second, now=NOW)
    assert out["ok"] is True
    # Shared-device protection preserved SOLE's `user_id IS NULL` rows (ev-01 and ev-05)!
    remaining_events = {r[2] for r in all_rows(events, EVENT_COLUMNS)}
    assert {"ev-01", "ev-05"} <= remaining_events
    # And SOLE -> TARGET edge was tombstoned instead of silently deleted.
    sole_edges = [r for r in all_rows(edges, EDGE_COLUMNS) if r[1] == "p1" and r[2] == SOLE]
    assert any(r[3].startswith(TOMBSTONE_PREFIX) for r in sole_edges)
    assert any(r[3] == OTHER for r in sole_edges)


def test_resume_invalidates_only_modified_existing_unit_when_file_appended(tables, make_ctx):
    """If a new file is appended to an already-skipped closed-day unit while another unit stays
    unchanged, resume resets only the modified unit to `pending` and leaves the untouched unit `prepared`."""
    events = tables["events"]
    extra_day = date(2026, 9, 20)
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(extra_day, 8),
                    "project_id": "p1",
                    "event_id": "ev-extra-other",
                    "distinct_id": OTHER,
                    "user_id": None,
                }
            ],
        )
    )

    first = make_ctx(owner="gdpr-mod-1")
    planned = gdpr.plan(first, queue_file=TARGET_QUEUE, now=NOW)
    batch_id = planned["batch_id"]
    gdpr.pause(first, batch_id)
    old_unit = f"events/{OLD.isoformat()}"
    extra_unit = f"events/{extra_day.isoformat()}"
    assert gdpr.rewrite(first, batch_id, old_unit)["status"] == "prepared"
    assert gdpr.rewrite(first, batch_id, extra_unit)["status"] == "skipped"
    gdpr.release(first)

    # Append a new file with a TARGET row into `extra_day` only.
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(extra_day, 15),
                    "project_id": "p1",
                    "event_id": "ev-extra-late-target",
                    "distinct_id": TARGET,
                    "user_id": None,
                }
            ],
        )
    )

    second = make_ctx(owner="gdpr-mod-2")
    resumed = gdpr.plan(second, now=NOW)
    assert resumed["plan_refreshed"] == {
        "targets_changed": False,
        "units_added": 0,
        "units_invalidated": 1,
    }
    batch = gdpr.load_batch(second, batch_id)
    assert batch.units[old_unit]["status"] == "prepared"
    assert batch.units[extra_unit]["status"] == "pending"

    out = gdpr.run(second, now=NOW)
    assert out["ok"] is True
    remaining = {r[2] for r in all_rows(events, EVENT_COLUMNS)}
    assert "ev-extra-late-target" not in remaining
    assert "ev-extra-other" in remaining


@pytest.mark.parametrize("legacy_state", [False, True])
def test_resume_preserves_sticky_carried_targets_and_scrubs_on_finalize(
    tables, make_ctx, store, legacy_state: bool
):
    """A resumed carry-over batch keeps carried sole anonymous IDs sticky (even if another account
    links them before resume), still discovers newly added closed days, and scrubs `carried_targets`
    completely on finalize so zero user identifiers remain under the GDPR prefix."""
    events, edges = tables["events"], tables["identity_edges"]
    # Add a deferred user_id IS NULL row for SOLE in OPEN so Batch 2 must delete it via sticky carry-over.
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(OPEN, 12),
                    "project_id": "p1",
                    "event_id": "ev-open-sole-deferred",
                    "distinct_id": SOLE,
                    "user_id": None,
                }
            ],
        )
    )
    b1 = gdpr.run(make_ctx(owner="gdpr-b1"), queue_file=TARGET_QUEUE, now=NOW)
    assert b1["ok"] is True and b1["report"]["carry_over"] is True

    # Batch 2 claims carry-over once OPEN has closed (which scrubs Batch 1's state), then releases.
    b2_claim_ctx = make_ctx(owner="gdpr-b2-claim")
    b2_planned = gdpr.plan(b2_claim_ctx, now=later(4))
    b2_id = b2_planned["batch_id"]
    assert gdpr.load_batch(b2_claim_ctx, b1["batch_id"]).state["targets"] == []
    if legacy_state:
        # Simulate a pre-upgrade state.json that did not persist `carried_targets`.
        batch = gdpr.load_batch(b2_claim_ctx, b2_id)
        batch.state.pop("carried_targets", None)
        gdpr.save_batch(b2_claim_ctx, batch)
    gdpr.release(b2_claim_ctx)

    # Between Batch 2's claim and resume: OTHER links SOLE (trying to hijack it) AND a new closed day lands.
    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(OPEN, 16),
                    "received_at": at(OPEN, 16),
                    "occurred_at": at(OPEN, 16),
                    "project_id": "p1",
                    "from_id": SOLE,
                    "to_id": OTHER,
                    "edge_type": "identify",
                    "event_id": "ed-hijack-carried-sole",
                }
            ],
        )
    )
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(ABSENT_CLOSED_DAY, 9),
                    "project_id": "p1",
                    "event_id": "ev-b2-new-closed",
                    "distinct_id": TARGET,
                    "user_id": None,
                }
            ],
        )
    )

    b2_done = gdpr.run(make_ctx(owner="gdpr-b2-resume"), now=later(4))
    assert b2_done["ok"] is True and b2_done["batch_id"] == b2_id

    remaining = {r[2] for r in all_rows(events, EVENT_COLUMNS)}
    assert "ev-open-sole-deferred" not in remaining
    assert "ev-b2-new-closed" not in remaining

    # Every identifier (including `carried_targets`) is scrubbed from R2 after finalize.
    b2_state = gdpr.load_batch(b2_claim_ctx, b2_id).state
    assert "carried_targets" not in b2_state
    assert b2_state["targets"] == []
    all_stored = b"".join(p.read_bytes() for p in store.root.rglob("*") if p.is_file()).decode()
    for identifier in (TARGET, SOLE, SHARED):
        assert identifier not in all_stored


def test_resume_freezes_targets_and_committed_events_after_events_commit(tables, make_ctx):
    """Once `events` has committed, resuming the batch must freeze `targets` and committed `events`
    units while still discovering any newly present closed-day partition on uncommitted `identity_edges`."""
    events, edges = tables["events"], tables["identity_edges"]
    first = make_ctx(owner="gdpr-post-ev-1")
    planned = gdpr.plan(first, queue_file=TARGET_QUEUE, now=NOW)
    batch_id = planned["batch_id"]
    gdpr.pause(first, batch_id)
    for unit in planned["units"]:
        gdpr.rewrite(first, batch_id, unit)
    gdpr.commit(first, batch_id, "events")
    assert gdpr.abort(first, batch_id)["status"] == "aborted"

    targets_after_ev = gdpr.load_batch(first, batch_id).state["targets"]
    events_units_before = sorted(u["day"] for u in gdpr.load_batch(first, batch_id).units_of("events"))

    # Add a new closed-day edge on uncommitted `identity_edges` AND a new closed-day row on committed `events`.
    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(ABSENT_CLOSED_DAY, 10),
                    "received_at": at(ABSENT_CLOSED_DAY, 10),
                    "occurred_at": at(ABSENT_CLOSED_DAY, 10),
                    "project_id": "p1",
                    "from_id": "anon-post-ev",
                    "to_id": TARGET,
                    "edge_type": "identify",
                    "event_id": "ed-post-ev-closed",
                }
            ],
        )
    )
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(ABSENT_CLOSED_DAY, 10),
                    "project_id": "p1",
                    "event_id": "ev-post-ev-closed",
                    "distinct_id": OTHER,
                    "user_id": None,
                }
            ],
        )
    )

    second = make_ctx(owner="gdpr-post-ev-2")
    resumed = gdpr.plan(second, now=NOW)
    assert resumed["plan_refreshed"] == {
        "targets_changed": False,
        "units_added": 1,
        "units_invalidated": 0,
    }
    batch = gdpr.load_batch(second, batch_id)
    assert batch.state["targets"] == targets_after_ev
    assert sorted(u["day"] for u in batch.units_of("events")) == events_units_before
    assert f"identity_edges/{ABSENT_CLOSED_DAY.isoformat()}" in resumed["units"]

    out = gdpr.run(second, now=NOW)
    assert out["ok"] is True
    assert "ed-post-ev-closed" not in {r[5] for r in all_rows(edges, EDGE_COLUMNS)}
    assert live_file_paths(events)


def test_resume_retains_claimed_fresh_anon_after_default_ttl_while_honoring_new_conflicts(
    tables, make_ctx, catalog
):
    """P1 regression: with default 365-day retention, `claim -> ttl.run (expires old identify
    edge) -> resume` must retain already-claimed fresh anonymous attribution and delete recent
    closed-day anonymous events, while still honoring newly discovered conflicts and keeping
    prior conflicts from downgrading to sole ownership."""
    events, edges = tables["events"], tables["identity_edges"]
    expiring_day = date(2025, 11, 29)  # exactly 365 days before NOW (2026-11-29); dropped on 2026-11-30

    # 1. `anon-ttl-sole`: sole edge expires via TTL tomorrow; recent closed-day event survives TTL.
    # 2. `anon-ttl-becomes-shared`: sole edge expires via TTL tomorrow, then OTHER links it before resume.
    # 3. `anon-ttl-shared`: shared at claim time (OTHER's edge expires via TTL tomorrow, TARGET's edge stays).
    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(expiring_day, 10),
                    "received_at": at(expiring_day, 10),
                    "occurred_at": at(expiring_day, 10),
                    "project_id": "p1",
                    "from_id": "anon-ttl-sole",
                    "to_id": TARGET,
                    "edge_type": "identify",
                    "event_id": "ed-ttl-sole-old",
                },
                {
                    "__ingest_ts": at(expiring_day, 11),
                    "received_at": at(expiring_day, 11),
                    "occurred_at": at(expiring_day, 11),
                    "project_id": "p1",
                    "from_id": "anon-ttl-becomes-shared",
                    "to_id": TARGET,
                    "edge_type": "identify",
                    "event_id": "ed-ttl-becomes-shared-old",
                },
                {
                    "__ingest_ts": at(expiring_day, 12),
                    "received_at": at(expiring_day, 12),
                    "occurred_at": at(expiring_day, 12),
                    "project_id": "p1",
                    "from_id": "anon-ttl-shared",
                    "to_id": OTHER,
                    "edge_type": "identify",
                    "event_id": "ed-ttl-shared-other-old",
                },
            ],
        )
    )
    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(OLD2, 10),
                    "received_at": at(OLD2, 10),
                    "occurred_at": at(OLD2, 10),
                    "project_id": "p1",
                    "from_id": "anon-ttl-shared",
                    "to_id": TARGET,
                    "edge_type": "identify",
                    "event_id": "ed-ttl-shared-target-recent",
                }
            ],
        )
    )
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(OLD2, 10),
                    "project_id": "p1",
                    "event_id": "ev-ttl-sole-recent",
                    "distinct_id": "anon-ttl-sole",
                    "user_id": None,
                },
                {
                    "__ingest_ts": at(OLD2, 11),
                    "project_id": "p1",
                    "event_id": "ev-ttl-becomes-shared-recent",
                    "distinct_id": "anon-ttl-becomes-shared",
                    "user_id": None,
                },
                {
                    "__ingest_ts": at(OLD2, 12),
                    "project_id": "p1",
                    "event_id": "ev-ttl-shared-recent",
                    "distinct_id": "anon-ttl-shared",
                    "user_id": None,
                },
            ],
        )
    )

    # Claim on 2026-11-29 and release lease.
    claim_ctx = make_ctx(owner="gdpr-ttl-claim")
    claimed = gdpr.plan(claim_ctx, queue_file=TARGET_QUEUE, now=NOW)
    batch_id = claimed["batch_id"]
    claimed_target = gdpr.load_batch(claim_ctx, batch_id).targets()[0]
    assert {"anon-ttl-sole", "anon-ttl-becomes-shared"} <= set(claimed_target.anonymous_ids)
    assert "anon-ttl-shared" in claimed_target.conflicts
    assert gdpr.release(claim_ctx)["status"] == "released"

    # Next day (2026-11-30): normal 365-day TTL drops the 2025-11-29 edge partition while keeping 2026-11-26 events.
    ttl_out = ttl.run(catalog, claim_ctx.settings, as_of=date(2026, 11, 30), retention_days=365, dry_run=False)
    assert ttl_out["ok"] is True
    assert "ed-ttl-sole-old" not in {r[5] for r in all_rows(edges, EDGE_COLUMNS)}
    assert "ed-ttl-shared-other-old" not in {r[5] for r in all_rows(edges, EDGE_COLUMNS)}

    # Meanwhile OTHER links `anon-ttl-becomes-shared` before resume.
    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(NOW.date(), 15),
                    "received_at": at(NOW.date(), 15),
                    "occurred_at": at(NOW.date(), 15),
                    "project_id": "p1",
                    "from_id": "anon-ttl-becomes-shared",
                    "to_id": OTHER,
                    "edge_type": "identify",
                    "event_id": "ed-ttl-becomes-shared-other",
                }
            ],
        )
    )

    # Resume and complete the batch on 2026-11-30.
    resumed = gdpr.run(make_ctx(owner="gdpr-ttl-resume"), now=later(1))
    assert resumed["ok"] is True and resumed["batch_id"] == batch_id

    remaining_events = {r[2] for r in all_rows(events, EVENT_COLUMNS)}
    # 1. `anon-ttl-sole` was retained across TTL expiry and its recent closed-day event WAS deleted.
    assert "ev-ttl-sole-recent" not in remaining_events
    # 2. `anon-ttl-becomes-shared` respected the new shared-owner conflict and preserved its NULL row.
    assert "ev-ttl-becomes-shared-recent" in remaining_events
    # 3. `anon-ttl-shared` stayed a conflict despite OTHER's older edge expiring via TTL:
    #    its NULL row survived and TARGET's recent edge was tombstoned (not silently deleted).
    assert "ev-ttl-shared-recent" in remaining_events
    shared_edges = [r for r in all_rows(edges, EDGE_COLUMNS) if r[1] == "p1" and r[2] == "anon-ttl-shared"]
    assert any(r[3].startswith(TOMBSTONE_PREFIX) for r in shared_edges)


@pytest.mark.parametrize(
    "link_variant",
    ["identify_closed", "identify_live_today", "alias_forward", "alias_reverse"],
)
def test_resume_cross_target_ttl_shared_device_preserved_and_tombstoned_across_repeated_resumes(
    tables, make_ctx, catalog, link_variant: str
):
    """R2-1 integration regression: batch claims BOTH A and B; default 365-day TTL removes
    old `d -> A`; before resume `B` links `d` (closed-day identify, current-day live identify,
    forward alias, or reverse alias); repeated resumes with partial rewrite in between must
    never delete shared anonymous events and must tombstone B's edge."""
    events, edges = tables["events"], tables["identity_edges"]
    expiring_day = date(2025, 11, 29)  # 365 days before NOW (2026-11-29); dropped on 2026-11-30
    device = f"anon-r2-{link_variant}"

    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(expiring_day, 10),
                    "received_at": at(expiring_day, 10),
                    "occurred_at": at(expiring_day, 10),
                    "project_id": "p1",
                    "from_id": device,
                    "to_id": TARGET,
                    "edge_type": "identify",
                    "event_id": f"ed-old-a-{link_variant}",
                }
            ],
        )
    )
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(OLD2, 14),
                    "project_id": "p1",
                    "event_id": f"ev-shared-null-{link_variant}",
                    "distinct_id": device,
                    "user_id": None,
                }
            ],
        )
    )

    # 1. Claim BOTH TARGET (A) and OTHER (B) in one batch, prepare initial units, then release lease.
    both_queue = queue_doc(("req-a", "p1", TARGET), ("req-b", "p1", OTHER))
    claim_ctx = make_ctx(owner="gdpr-r2-claim")
    claimed = gdpr.plan(claim_ctx, queue_file=both_queue, now=NOW)
    batch_id = claimed["batch_id"]
    initial_by_user = {t.user_id: t for t in gdpr.load_batch(claim_ctx, batch_id).targets()}
    assert device in initial_by_user[TARGET].anonymous_ids
    assert device not in initial_by_user[OTHER].anonymous_ids

    gdpr.pause(claim_ctx, batch_id)
    for unit in claimed["units"]:
        gdpr.rewrite(claim_ctx, batch_id, unit)
    assert gdpr.release(claim_ctx)["status"] == "released"

    # 2. Next day: normal 365-day TTL removes old `d -> A` while retaining recent `OLD2` event.
    ttl_out = ttl.run(catalog, claim_ctx.settings, as_of=date(2026, 11, 30), retention_days=365, dry_run=False)
    assert ttl_out["ok"] is True
    assert f"ed-old-a-{link_variant}" not in {r[5] for r in all_rows(edges, EDGE_COLUMNS)}

    # 3. Before resume, B links `device` (via closed-day identify, live today identify, or forward/reverse alias).
    if link_variant == "identify_closed":
        edge_day, from_id, to_id, edge_type = ABSENT_CLOSED_DAY, device, OTHER, "identify"
    elif link_variant == "identify_live_today":
        edge_day, from_id, to_id, edge_type = NOW.date(), device, OTHER, "identify"
    elif link_variant == "alias_forward":
        edge_day, from_id, to_id, edge_type = ABSENT_CLOSED_DAY, device, OTHER, "alias"
    else:
        edge_day, from_id, to_id, edge_type = ABSENT_CLOSED_DAY, OTHER, device, "alias"

    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(edge_day, 15),
                    "received_at": at(edge_day, 15),
                    "occurred_at": at(edge_day, 15),
                    "project_id": "p1",
                    "from_id": from_id,
                    "to_id": to_id,
                    "edge_type": edge_type,
                    "event_id": f"ed-new-b-{link_variant}",
                }
            ],
        )
    )

    # 4. Resume #1: reconciles targets across BOTH A and B; prepare one unit, then release lease.
    r1_ctx = make_ctx(owner="gdpr-r2-resume-1")
    r1 = gdpr.plan(r1_ctx, now=later(1))
    assert r1["status"] == "resumed" and r1["batch_id"] == batch_id
    assert r1["plan_refreshed"]["targets_changed"] is True
    r1_targets = {t.user_id: t for t in gdpr.load_batch(r1_ctx, batch_id).targets()}
    assert device not in r1_targets[TARGET].anonymous_ids
    assert device not in r1_targets[OTHER].anonymous_ids
    assert device in r1_targets[TARGET].conflicts
    assert device in r1_targets[OTHER].conflicts

    gdpr.pause(r1_ctx, batch_id)
    partial_unit = f"events/{OLD2.isoformat()}"
    assert gdpr.rewrite(r1_ctx, batch_id, partial_unit)["status"] in ("prepared", "skipped")
    assert gdpr.release(r1_ctx)["status"] == "released"

    # 5. Resume #2: target resolution is stable (no churn, partial unit stays intact), then finish batch.
    r2_ctx = make_ctx(owner="gdpr-r2-resume-2")
    r2 = gdpr.plan(r2_ctx, now=later(1))
    assert r2["status"] == "resumed" and r2["batch_id"] == batch_id
    assert r2["plan_refreshed"] == {
        "targets_changed": False,
        "units_added": 0,
        "units_invalidated": 0,
    }
    r2_targets = {t.user_id: t for t in gdpr.load_batch(r2_ctx, batch_id).targets()}
    assert r2_targets[TARGET].conflicts == r1_targets[TARGET].conflicts
    assert r2_targets[OTHER].conflicts == r1_targets[OTHER].conflicts

    done = gdpr.run(r2_ctx, now=later(1))
    assert done["ok"] is True and done["batch_id"] == batch_id

    # Shared `user_id IS NULL` event MUST survive in every variant!
    remaining_events = {r[2] for r in all_rows(events, EVENT_COLUMNS)}
    assert f"ev-shared-null-{link_variant}" in remaining_events

    all_edges = [r for r in all_rows(edges, EDGE_COLUMNS) if r[1] == "p1"]
    if link_variant == "alias_reverse":
        # Reverse `OTHER -> device` alias tombstones `from_id` and `event_id` while keeping `to_id == device`.
        tombstoned = [r for r in all_edges if r[3] == device and r[2].startswith(TOMBSTONE_PREFIX) and r[4] == "alias"]
        assert len(tombstoned) == 1
        assert tombstoned[0][5] == tombstoned[0][2]
    elif link_variant in ("identify_closed", "alias_forward"):
        # Forward `device -> OTHER` tombstones `to_id` and `event_id` while keeping `from_id == device`.
        tombstoned = [r for r in all_edges if r[2] == device and r[3].startswith(TOMBSTONE_PREFIX) and r[4] == edge_type]
        assert len(tombstoned) == 1
        assert tombstoned[0][5] == tombstoned[0][3]
    else:
        # Live current-day edge was still open (deferred into carry-over); finishing carry-over once
        # `NOW.date()` closes must also preserve the shared event and tombstone B's edge.
        assert done["report"]["carry_over"] is True
        carry_done = gdpr.run(make_ctx(owner="gdpr-r2-carry"), now=later(4))
        assert carry_done["ok"] is True
        assert f"ev-shared-null-{link_variant}" in {r[2] for r in all_rows(events, EVENT_COLUMNS)}
        post_edges = [r for r in all_rows(edges, EDGE_COLUMNS) if r[1] == "p1"]
        tombstoned = [r for r in post_edges if r[2] == device and r[3].startswith(TOMBSTONE_PREFIX) and r[4] == "identify"]
        assert len(tombstoned) == 1
        assert tombstoned[0][5] == tombstoned[0][3]
