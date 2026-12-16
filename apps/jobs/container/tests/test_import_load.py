# spec: 6.7.requirements
"""Tests for the PostHog history import load step (`hapsu_jobs.import_load` + CLI)."""

from __future__ import annotations

import gzip
import io
import json
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import pytest
from pyiceberg.exceptions import CommitFailedException, CommitStateUnknownException

from hapsu_jobs import cli, gdpr, import_load, ttl
from hapsu_jobs.config import CatalogConfig, Settings
from hapsu_jobs.gdpr_lease import Lease, LeaseHeld, LeaseLost, read_lease
from hapsu_jobs.store import LocalStore

from gdpr_support import FakeMaintenance
from support import create_table

NOW = datetime(2026, 6, 15, 12, 0, 0, tzinfo=UTC)  # eligible_through = 2026-06-12; cutoff(365) = 2025-06-15
CLOSED_DAY_1 = date(2026, 6, 10)
CLOSED_DAY_2 = date(2026, 6, 12)  # exact latest closed day (UTC day ended >= 48h ago)


def _event_row(day: date, event_id: str, distinct_id: str, *, user_id: str | None = None, hh: int = 10) -> dict[str, Any]:
    ts = f"{day.isoformat()}T{hh:02d}:00:00.123456Z"
    row: dict[str, Any] = {
        "__ingest_ts": ts,
        "project_id": "my-app",
        "event_id": event_id,
        "received_at": ts,
        "occurred_at": ts,
        "original_at": ts,
        "time_basis": "client",
        "event_kind": "track",
        "event_name": "Order Completed",
        "distinct_id": distinct_id,
        "distinct_id_kind": "user" if user_id else "unknown",
        "platform": "ios",
        "properties": {"amount": 4200, "plan": "pro"},
        "context": {"library": {"name": "posthog-react-native"}},
        "source_protocol": "posthog",
        "normalization_version": 2,
    }
    if user_id is not None:
        row["user_id"] = user_id
    return row


def _edge_row(day: date, event_id: str, from_id: str, to_id: str, *, hh: int = 10) -> dict[str, Any]:
    ts = f"{day.isoformat()}T{hh:02d}:00:00.123456Z"
    return {
        "__ingest_ts": ts,
        "project_id": "my-app",
        "from_id": from_id,
        "to_id": to_id,
        "received_at": ts,
        "occurred_at": ts,
        "event_id": event_id,
        "edge_type": "identify",
        "source_protocol": "posthog",
        "normalization_version": 2,
    }


def _jsonl_bytes(rows: list[dict[str, Any]], *, compress: bool = False) -> bytes:
    raw = "".join(json.dumps(r) + "\n" for r in rows).encode("utf-8")
    return gzip.compress(raw) if compress else raw


def _stage_run(
    import_store: LocalStore,
    run_id: str,
    days_payload: dict[date, dict[str, list[tuple[str, list[dict[str, Any]], bool]]]],
    *,
    source: str = "posthog",
) -> None:
    manifest_days: dict[str, dict[str, list[dict[str, Any]]]] = {}
    for day, per_table in sorted(days_payload.items()):
        table_entries: dict[str, list[dict[str, Any]]] = {}
        for table_name, chunks in per_table.items():
            refs = []
            for chunk_id, rows, compress in chunks:
                ext = "jsonl.gz" if compress else "jsonl"
                key = f"{run_id}/chunks/{chunk_id}.{ext}"
                import_store.put(key, _jsonl_bytes(rows, compress=compress))
                refs.append({"chunk_id": chunk_id, "key": key, "rows": len(rows)})
            table_entries[table_name] = refs
        manifest_days[day.isoformat()] = table_entries

    manifest = {
        "format": import_load.MANIFEST_FORMAT,
        "version": import_load.MANIFEST_VERSION,
        "run_id": run_id,
        "source": source,
        "project_id": "my-app",
        "days": manifest_days,
    }
    import_store.put(import_load.manifest_key(run_id), json.dumps(manifest).encode("utf-8"))


def _make_ctx(catalog, tmp_path: Path, *, owner: str = "imp-owner-1", hooks: import_load.ImportHooks | None = None):
    settings = Settings(
        catalog=CatalogConfig("sql", f"sqlite:///{tmp_path}/cat.db", f"file://{tmp_path}/wh"),
        commit_max_attempts=3,
        commit_retry_backoff_seconds=0.0,
    )
    import_store = LocalStore(tmp_path / "import")
    lease_store = LocalStore(tmp_path / "gdpr")
    return (
        import_load.ImportContext(
            catalog=catalog,
            settings=settings,
            import_store=import_store,
            lease_store=lease_store,
            owner=owner,
            hooks=hooks or import_load.ImportHooks(),
        ),
        import_store,
        lease_store,
        settings,
    )


def _setup_tables(catalog):
    create_table(catalog, "hapsu", "events")
    create_table(catalog, "hapsu", "identity_edges")


class TestImportLoadEndToEnd:
    def test_plan_load_finalize_supports_jsonl_and_gzip_and_is_idempotent(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        ctx, import_store, lease_store, _ = _make_ctx(catalog, tmp_path)
        run_id = "run-001"
        _stage_run(
            import_store,
            run_id,
            {
                CLOSED_DAY_1: {
                    "events": [
                        ("ev-20260610-0", [_event_row(CLOSED_DAY_1, "e1", "u1", user_id="u1")], False),
                        ("ev-20260610-1", [_event_row(CLOSED_DAY_1, "e2", "u2")], True),
                    ],
                    "identity_edges": [
                        ("ed-20260610-0", [_edge_row(CLOSED_DAY_1, "e1", "anon-1", "u1")], True),
                    ],
                },
                CLOSED_DAY_2: {
                    "events": [
                        ("ev-20260612-0", [_event_row(CLOSED_DAY_2, "e3", "u1")], True),
                    ],
                },
            },
        )

        # Dry run takes no lease and returns planned days.
        dry = import_load.plan(ctx, run_id, now=NOW, dry_run=True)
        assert dry["ok"] is True
        assert dry["status"] == "planned"
        assert dry["days"] == ["2026-06-10", "2026-06-12"]
        assert read_lease(lease_store) is None

        # Real plan acquires shared lease with kind="import".
        planned = import_load.plan(ctx, run_id, now=NOW)
        assert planned["status"] == "planned"
        assert planned["pending_chunks"] == 4
        lease = read_lease(lease_store)
        assert lease is not None and lease.kind == "import" and lease.owner == "imp-owner-1"

        # Load day 1 (events + identity_edges) and day 2 (events only).
        d1 = import_load.load_day(ctx, run_id, CLOSED_DAY_1, now=NOW)
        assert d1["rows"] == 3
        assert len(d1["tables"]) == 2
        assert import_store.get(f"{run_id}/chunks/ev-20260610-0.jsonl") is None  # staging deleted

        d2 = import_load.load_day(ctx, run_id, CLOSED_DAY_2, now=NOW)
        assert d2["rows"] == 1
        assert len(d2["tables"]) == 1

        fin = import_load.finalize(ctx, run_id)
        assert fin["deleted_manifest"] is True
        assert fin["lease_released"] is True
        assert read_lease(lease_store).released is True

        # Verify data in Iceberg tables.
        ev_tbl = catalog.load_table(("hapsu", "events"))
        ed_tbl = catalog.load_table(("hapsu", "identity_edges"))
        assert ev_tbl.scan().to_arrow().num_rows == 3
        assert ed_tbl.scan().to_arrow().num_rows == 1

        # Re-stage the same chunk IDs and re-run: plan reports noop and adds 0 rows!
        _stage_run(
            import_store,
            "run-002",
            {
                CLOSED_DAY_1: {
                    "events": [("ev-20260610-0", [_event_row(CLOSED_DAY_1, "e1", "u1")], False)],
                    "identity_edges": [("ed-20260610-0", [_edge_row(CLOSED_DAY_1, "e1", "anon-1", "u1")], False)],
                }
            },
        )
        ctx2, _, _, _ = _make_ctx(catalog, tmp_path, owner="imp-owner-2")
        rerun = import_load.plan(ctx2, "run-002", now=NOW)
        assert rerun["status"] == "noop"
        assert rerun["days"] == []
        assert rerun["skipped_chunks"] == 2
        assert read_lease(lease_store).released is True
        assert ev_tbl.scan().to_arrow().num_rows == 3

    def test_loads_a_mixpanel_run_with_the_unchanged_loader(self, catalog, tmp_path: Path):
        """Spec 6.9.mixpanel: a Mixpanel manifest and an import-only `observed` edge load like PostHog's."""
        _setup_tables(catalog)
        ctx, import_store, lease_store, _ = _make_ctx(catalog, tmp_path)
        event = {**_event_row(CLOSED_DAY_1, "mp-1", "user-1", user_id="user-1"), "source_protocol": "mixpanel"}
        edge = {
            **_edge_row(CLOSED_DAY_1, "mp-1", "$device:device-1", "user-1"),
            "edge_type": "observed",
            "source_protocol": "mixpanel",
        }
        payload = {
            CLOSED_DAY_1: {"events": [("mp-ev", [event], True)], "identity_edges": [("mp-ed", [edge], True)]}
        }
        _stage_run(import_store, "mp-run-b001", payload, source="mixpanel")

        assert import_load.plan(ctx, "mp-run-b001", now=NOW)["status"] == "planned"
        assert import_load.load_day(ctx, "mp-run-b001", CLOSED_DAY_1, now=NOW)["rows"] == 2
        assert import_load.finalize(ctx, "mp-run-b001")["deleted_manifest"] is True
        assert read_lease(lease_store).released is True

        events = catalog.load_table(("hapsu", "events")).scan().to_arrow().to_pylist()
        edges = catalog.load_table(("hapsu", "identity_edges")).scan().to_arrow().to_pylist()
        assert [(r["event_id"], r["source_protocol"]) for r in events] == [("mp-1", "mixpanel")]
        assert [(r["from_id"], r["to_id"], r["edge_type"], r["source_protocol"]) for r in edges] == [
            ("$device:device-1", "user-1", "observed", "mixpanel")
        ]

        # The same chunk IDs in a later run add nothing.
        _stage_run(import_store, "mp-run-2-b001", payload, source="mixpanel")
        rerun = import_load.plan(ctx, "mp-run-2-b001", now=NOW)
        assert (rerun["status"], rerun["skipped_chunks"]) == ("noop", 2)

    def test_imported_files_pass_ttl_drop_and_gdpr_deletion(self, catalog, tmp_path: Path):
        """Brief 6.9 gate check 4: TTL accepts imported files (column stats present), and GDPR
        deletes an imported user (including PostHog user_id IS NULL rows) cleanly."""
        _setup_tables(catalog)
        ctx, import_store, lease_store, settings = _make_ctx(catalog, tmp_path)
        old_day = date(2025, 6, 16)
        keep_day = date(2026, 6, 10)
        _stage_run(
            import_store,
            "run-jobs-compat",
            {
                old_day: {
                    "events": [("c-old-ev", [_event_row(old_day, "old-1", "u-keep")], True)],
                    "identity_edges": [("c-old-ed", [_edge_row(old_day, "old-1", "anon-old", "u-keep")], True)],
                },
                keep_day: {
                    "events": [
                        (
                            "c-keep-ev",
                            [
                                _event_row(keep_day, "del-1", "u-del"),  # PostHog regular row (user_id NULL)
                                _event_row(keep_day, "del-2", "anon-del"),  # linked anonymous row
                                _event_row(keep_day, "keep-1", "u-keep"),
                            ],
                            True,
                        )
                    ],
                    "identity_edges": [
                        ("c-keep-ed", [_edge_row(keep_day, "del-id", "anon-del", "u-del")], True)
                    ],
                },
            },
        )

        import_load.plan(ctx, "run-jobs-compat", now=NOW)
        import_load.load_day(ctx, "run-jobs-compat", old_day, now=NOW)
        import_load.load_day(ctx, "run-jobs-compat", keep_day, now=NOW)
        import_load.finalize(ctx, "run-jobs-compat")

        # 1. TTL run 2 days later (cutoff 2025-06-17): must accept and drop old_day (2025-06-16)!
        ttl_res = ttl.run(catalog, settings, as_of=date(2026, 6, 17), retention_days=365, dry_run=False)
        assert ttl_res["ok"] is True
        by_table = {t["table"]: t for t in ttl_res["tables"]}
        assert by_table["hapsu.events"]["status"] == "dropped"
        assert by_table["hapsu.identity_edges"]["status"] == "dropped"
        assert catalog.load_table(("hapsu", "events")).scan().to_arrow().num_rows == 3

        # 2. GDPR run deleting u-del: must delete both u-del (user_id NULL) and anon-del!
        gctx = gdpr.GdprContext(
            catalog=catalog,
            settings=settings,
            store=LocalStore(tmp_path / "gdpr-run"),
            maintenance=FakeMaintenance(),
            owner="gdpr-compat-1",
        )
        queue_json = json.dumps(
            {
                "format": "hapsu-gdpr-queue",
                "version": 1,
                "requests": [
                    {
                        "request_id": "req-1",
                        "project_id": "my-app",
                        "user_id": "u-del",
                        "requested_at": NOW.isoformat(),
                    }
                ],
            }
        ).encode("utf-8")
        gdpr_res = gdpr.run(gctx, queue_file=queue_json, now=NOW)
        assert gdpr_res["ok"] is True
        remaining = catalog.load_table(("hapsu", "events")).scan().to_arrow().to_pylist()
        assert [r["event_id"] for r in remaining] == ["keep-1"]
        assert catalog.load_table(("hapsu", "identity_edges")).scan().to_arrow().num_rows == 0


class TestImportValidationAndSafety:
    @pytest.mark.parametrize(
        "bad_day",
        [
            date(2025, 6, 14),  # 1 day before 365-day cutoff (2025-06-15)
            date(2026, 6, 13),  # 1 day after eligible_through(2026-06-15 12:00 UTC) = 2026-06-12
            date(2026, 6, 15),  # today (open)
        ],
    )
    def test_refuses_days_outside_closed_retention_window(self, catalog, tmp_path: Path, bad_day: date):
        _setup_tables(catalog)
        ctx, import_store, lease_store, _ = _make_ctx(catalog, tmp_path)
        _stage_run(
            import_store,
            "run-bad-day",
            {bad_day: {"events": [("c1", [_event_row(bad_day, "e1", "u1")], False)]}},
        )
        with pytest.raises(import_load.ImportLoadError):
            import_load.plan(ctx, "run-bad-day", now=NOW, retention_days=365)
        # Failed plan releases the lease so GDPR is not blocked.
        lease = read_lease(lease_store)
        assert lease is not None and lease.released is True

    def test_refuses_row_straddling_into_another_day(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        ctx, import_store, _, _ = _make_ctx(catalog, tmp_path)
        wrong_day_row = _event_row(CLOSED_DAY_2, "wrong-1", "u1")
        _stage_run(
            import_store,
            "run-straddle",
            {CLOSED_DAY_1: {"events": [("c1", [wrong_day_row], False)]}},
        )
        import_load.plan(ctx, "run-straddle", now=NOW)
        with pytest.raises(import_load.ImportLoadError, match="outside partition day"):
            import_load.load_day(ctx, "run-straddle", CLOSED_DAY_1, now=NOW)
        import_load.finalize(ctx, "run-straddle")

        # The same wrong-day row is refused, not dropped, when its ID is already stored on the
        # manifest day; so is a stored ID whose __ingest_ts differs from received_at. Neither chunk
        # reaches the ledger.
        _load_run(ctx, import_store, "run-seed", CLOSED_DAY_1, {"events": [("c0", [_event_row(CLOSED_DAY_1, "wrong-1", "u1")], False)]})
        moved = {**_event_row(CLOSED_DAY_1, "wrong-1", "u1"), "received_at": f"{CLOSED_DAY_1.isoformat()}T11:00:00.000000Z"}
        for run_id, chunk_id, row, message in (
            ("run-straddle-2", "c2", wrong_day_row, "outside partition day"),
            ("run-moved", "c3", moved, "must equal received_at"),
        ):
            _stage_run(import_store, run_id, {CLOSED_DAY_1: {"events": [(chunk_id, [row], False)]}})
            import_load.plan(ctx, run_id, now=NOW)
            with pytest.raises(import_load.ImportLoadError, match=message):
                import_load.load_day(ctx, run_id, CLOSED_DAY_1, now=NOW)
            import_load.finalize(ctx, run_id)
            ledger, _ = import_load._read_ledger(ctx.lease_store, "events", CLOSED_DAY_1)
            assert import_load.scoped_chunk_id("posthog", "my-app", chunk_id) not in ledger
        assert _physical_distinct(catalog, "events") == (1, 1)

    def test_shared_lease_mutual_exclusion_with_gdpr_and_kind_check(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        ctx, import_store, lease_store, _ = _make_ctx(catalog, tmp_path, owner="imp-1")
        _stage_run(
            import_store,
            "run-lease",
            {CLOSED_DAY_1: {"events": [("c1", [_event_row(CLOSED_DAY_1, "e1", "u1")], False)]}},
        )

        # 1. Active GDPR lease blocks import plan.
        gdpr_lease = Lease(lease_store, "gdpr-1", kind="gdpr")
        gdpr_lease.acquire("start")
        with pytest.raises(LeaseHeld, match="another gdpr run"):
            import_load.plan(ctx, "run-lease", now=NOW)
        gdpr_lease.release()

        # 2. Active import lease blocks GDPR start, and GDPR cannot continue an import lease even with same owner.
        import_load.plan(ctx, "run-lease", now=NOW)
        gdpr_other = Lease(lease_store, "gdpr-2", kind="gdpr")
        with pytest.raises(LeaseHeld, match="another import run"):
            gdpr_other.acquire("start")
        same_owner_wrong_kind = Lease(lease_store, "imp-1", kind="gdpr")
        with pytest.raises(LeaseLost, match="holds the lease for import, not gdpr"):
            same_owner_wrong_kind.acquire("continue")

        # 3. Release unlocks GDPR immediately.
        rel = import_load.release(ctx)
        assert rel["status"] == "released"
        gdpr_other.acquire("start")
        gdpr_other.release()

        # 4. Same owner cannot silently convert a live lease's kind on start.
        gdpr_same = Lease(lease_store, "same-owner", kind="gdpr")
        gdpr_same.acquire("start")
        imp_same = Lease(lease_store, "same-owner", kind="import")
        with pytest.raises(LeaseHeld, match="another gdpr run"):
            imp_same.acquire("start")
        gdpr_same.release()
        imp_same.acquire("start")
        assert imp_same.took_over is not None and imp_same.took_over["kind"] == "gdpr"
        imp_same.release()

    def test_b1_lost_commit_response_keeps_committed_parquet_and_reconciles(self, catalog, tmp_path: Path):
        """Regression for B1: a transport error after commit_table landed must become
        CommitStateUnknownException and NEVER delete the committed Parquet file."""
        _setup_tables(catalog)
        ctx, import_store, _, _ = _make_ctx(catalog, tmp_path, owner="imp-b1")
        _stage_run(
            import_store,
            "run-b1",
            {CLOSED_DAY_1: {"events": [("c-b1", [_event_row(CLOSED_DAY_1, "e1", "u1")], False)]}},
        )
        import_load.plan(ctx, "run-b1", now=NOW)

        real_commit = catalog.commit_table
        fired = {"done": False}

        def commit_then_drop(*args, **kwargs):
            res = real_commit(*args, **kwargs)
            if not fired["done"]:
                fired["done"] = True
                raise ConnectionError("TCP reset after server committed")
            return res

        catalog.commit_table = commit_then_drop
        try:
            with pytest.raises(CommitStateUnknownException):
                import_load.load_day(ctx, "run-b1", CLOSED_DAY_1, now=NOW)
        finally:
            catalog.commit_table = real_commit

        # The committed Parquet file must still exist and be readable!
        ev_tbl = catalog.load_table(("hapsu", "events"))
        assert ev_tbl.scan().to_arrow().num_rows == 1

        # Retrying the same day reconciles cleanly without duplicating rows or deleting the live file.
        retry_res = import_load.load_day(ctx, "run-b1", CLOSED_DAY_1, now=NOW)
        assert retry_res["tables"][0]["status"] == "skipped"
        assert catalog.load_table(("hapsu", "events")).scan().to_arrow().num_rows == 1
        import_load.finalize(ctx, "run-b1")

    def test_b2_write_failure_leaves_zero_orphan_parquet_files(self, catalog, tmp_path: Path):
        """Regression for B2: bad row, row-count mismatch, or missing chunk during Parquet write
        must delete the partial file in `<table>/data/`."""
        _setup_tables(catalog)
        ev_tbl = catalog.load_table(("hapsu", "events"))
        data_dir = Path(ev_tbl.location().removeprefix("file://")) / "data"
        ctx, import_store, _, _ = _make_ctx(catalog, tmp_path, owner="imp-b2")

        # Case 1: missing chunk object
        manifest = {
            "format": import_load.MANIFEST_FORMAT,
            "version": import_load.MANIFEST_VERSION,
            "run_id": "run-b2-miss",
            "source": "posthog",
            "project_id": "my-app",
            "days": {
                CLOSED_DAY_1.isoformat(): {
                    "events": [{"chunk_id": "c-miss", "key": "run-b2-miss/chunks/missing.jsonl", "rows": 1}]
                }
            },
        }
        import_store.put(import_load.manifest_key("run-b2-miss"), json.dumps(manifest).encode())
        import_load.plan(ctx, "run-b2-miss", now=NOW)
        with pytest.raises(import_load.ImportLoadError, match="missing"):
            import_load.load_day(ctx, "run-b2-miss", CLOSED_DAY_1, now=NOW)
        assert list(data_dir.glob("*.parquet")) == []
        import_load.release(ctx)

        # Case 2: bad row on second chunk after first chunk flushed/written
        bad_row = {**_event_row(CLOSED_DAY_1, "e-bad", "u1"), "unknown_col": 123}
        _stage_run(
            import_store,
            "run-b2-bad",
            {
                CLOSED_DAY_1: {
                    "events": [
                        ("c1", [_event_row(CLOSED_DAY_1, "e1", "u1")], False),
                        ("c2", [bad_row], False),
                    ]
                }
            },
        )
        import_load.plan(ctx, "run-b2-bad", now=NOW)
        with pytest.raises(import_load.ImportLoadError, match="unknown column"):
            import_load.load_day(ctx, "run-b2-bad", CLOSED_DAY_1, now=NOW)
        assert list(data_dir.glob("*.parquet")) == []
        import_load.release(ctx)

    def test_b3_durable_ledger_survives_snapshot_expiration_and_scopes_by_project(self, catalog, tmp_path: Path):
        """Regression for B3 & Minor 5: after snapshot history expires, the durable ledger still
        prevents duplicate appends for the same project, while a second project can use the same chunk_id."""
        _setup_tables(catalog)
        ctx, import_store, lease_store, _ = _make_ctx(catalog, tmp_path, owner="imp-b3")
        _stage_run(
            import_store,
            "run-b3-1",
            {CLOSED_DAY_1: {"events": [("w1", [_event_row(CLOSED_DAY_1, "e1", "u1")], False)]}},
        )
        import_load.plan(ctx, "run-b3-1", now=NOW)
        import_load.load_day(ctx, "run-b3-1", CLOSED_DAY_1, now=NOW)
        import_load.finalize(ctx, "run-b3-1")

        # Verify Parquet file carries exact Iceberg field IDs from the table schema!
        import pyarrow.parquet as pq

        ev_tbl = catalog.load_table(("hapsu", "events"))
        data_files = list((Path(ev_tbl.location().removeprefix("file://")) / "data").glob("*.parquet"))
        assert len(data_files) == 1
        pq_schema = pq.read_schema(data_files[0])
        pq_ids = {f.name: int(f.metadata[b"PARQUET:field_id"]) for f in pq_schema}
        table_ids = {f.name: f.field_id for f in ev_tbl.schema().fields}
        assert pq_ids == table_ids

        # Simulate snapshot expiration by clearing snapshot summary lookup (ledger still holds the chunk!).
        ledger_obj = lease_store.get(import_load.ledger_key("events", CLOSED_DAY_1))
        assert ledger_obj is not None
        assert "posthog:my-app:w1" in json.loads(ledger_obj.data)["chunks"]

        # Same project re-run with same chunk_id: skipped via durable ledger even if snapshot summaries were empty!
        orig_snap_fn = import_load._snapshot_chunk_ids
        import_load._snapshot_chunk_ids = lambda _tbl: set()  # simulate expired snapshot history
        try:
            _stage_run(
                import_store,
                "run-b3-2",
                {CLOSED_DAY_1: {"events": [("w1", [_event_row(CLOSED_DAY_1, "e1", "u1")], False)]}},
            )
            ctx2, _, _, _ = _make_ctx(catalog, tmp_path, owner="imp-b3-2")
            res = import_load.plan(ctx2, "run-b3-2", now=NOW)
            assert res["status"] == "noop"
            assert res["skipped_chunks"] == 1
        finally:
            import_load._snapshot_chunk_ids = orig_snap_fn

        # Different project_id with the same chunk_id "w1" is NOT skipped!
        other_row = {**_event_row(CLOSED_DAY_1, "e-other", "u2"), "project_id": "other-app"}
        import_store.put("run-b3-other/chunks/w1.jsonl", _jsonl_bytes([other_row]))
        import_store.put(
            import_load.manifest_key("run-b3-other"),
            json.dumps(
                {
                    "format": import_load.MANIFEST_FORMAT,
                    "version": import_load.MANIFEST_VERSION,
                    "run_id": "run-b3-other",
                    "source": "posthog",
                    "project_id": "other-app",
                    "days": {
                        CLOSED_DAY_1.isoformat(): {
                            "events": [{"chunk_id": "w1", "key": "run-b3-other/chunks/w1.jsonl", "rows": 1}]
                        }
                    },
                }
            ).encode(),
        )
        ctx3, _, _, _ = _make_ctx(catalog, tmp_path, owner="imp-b3-3")
        p3 = import_load.plan(ctx3, "run-b3-other", now=NOW)
        assert p3["status"] == "planned" and p3["pending_chunks"] == 1
        import_load.release(ctx3)

    def test_strict_validation_future_now_chunk_prefix_row_invariants_and_fail_closed_lease(
        self, catalog, tmp_path: Path
    ):
        """Regression for Minor 3, 7, 8, 9, 12."""
        _setup_tables(catalog)
        ctx, import_store, _, _ = _make_ctx(catalog, tmp_path, owner="imp-val")
        ctx.wall_clock = lambda: NOW

        # Minor 3: check_lease / fence_lease fail closed without a lease.
        with pytest.raises(LeaseLost):
            ctx.check_lease()
        with pytest.raises(LeaseLost):
            ctx.fence_lease()

        # Minor 7: future `now` refused.
        _stage_run(
            import_store,
            "run-fut",
            {CLOSED_DAY_1: {"events": [("c1", [_event_row(CLOSED_DAY_1, "e1", "u1")], False)]}},
        )
        with pytest.raises(import_load.ImportLoadError, match="future"):
            import_load.plan(ctx, "run-fut", now=datetime(2026, 6, 16, 0, 0, tzinfo=UTC))

        # Minor 9: chunk key outside run_id/ refused.
        bad_manifest = {
            "format": import_load.MANIFEST_FORMAT,
            "version": import_load.MANIFEST_VERSION,
            "run_id": "run-escape",
            "source": "posthog",
            "project_id": "my-app",
            "days": {
                CLOSED_DAY_1.isoformat(): {
                    "events": [{"chunk_id": "c1", "key": "other-run/chunks/c1.jsonl", "rows": 1}]
                }
            },
        }
        import_store.put(import_load.manifest_key("run-escape"), json.dumps(bad_manifest).encode())
        with pytest.raises(import_load.ImportLoadError, match="run prefix"):
            import_load.load_manifest(import_store, "run-escape")

        # Minor 8: non-string in string column & __ingest_ts != received_at refused.
        bad_type_row = {**_event_row(CLOSED_DAY_1, "e1", "u1"), "event_id": 12345}
        _stage_run(
            import_store,
            "run-bad-type",
            {CLOSED_DAY_1: {"events": [("c1", [bad_type_row], False)]}},
        )
        import_load.plan(ctx, "run-bad-type", now=NOW)
        with pytest.raises(import_load.ImportLoadError, match="expected str"):
            import_load.load_day(ctx, "run-bad-type", CLOSED_DAY_1, now=NOW)
        import_load.release(ctx)

        mismatch_ts_row = {
            **_event_row(CLOSED_DAY_1, "e1", "u1"),
            "received_at": f"{CLOSED_DAY_1.isoformat()}T11:00:00.000000Z",
        }
        _stage_run(
            import_store,
            "run-bad-ts",
            {CLOSED_DAY_1: {"events": [("c1", [mismatch_ts_row], False)]}},
        )
        import_load.plan(ctx, "run-bad-ts", now=NOW)
        with pytest.raises(import_load.ImportLoadError, match="must equal received_at"):
            import_load.load_day(ctx, "run-bad-ts", CLOSED_DAY_1, now=NOW)
        import_load.release(ctx)

    def test_commit_retry_orphan_cleanup_and_unknown_commit_safety(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        calls = {"n": 0}

        def flake_once(_table: str, attempt: int, _tbl):
            calls["n"] += 1
            if attempt == 1:
                raise CommitFailedException("concurrent Pipelines commit")

        ctx, import_store, _, _ = _make_ctx(
            catalog, tmp_path, hooks=import_load.ImportHooks(before_commit=flake_once)
        )
        _stage_run(
            import_store,
            "run-retry",
            {CLOSED_DAY_1: {"events": [("c-retry", [_event_row(CLOSED_DAY_1, "e1", "u1")], False)]}},
        )
        import_load.plan(ctx, "run-retry", now=NOW)
        res = import_load.load_day(ctx, "run-retry", CLOSED_DAY_1, now=NOW)
        assert res["tables"][0]["attempts"] == 2
        # _ImportFencedCatalog fences every PyIceberg internal retry (1 + 4) plus outer attempt 2.
        assert calls["n"] >= 2
        import_load.finalize(ctx, "run-retry")

        # Exhausted commit conflicts (definite rejection on every attempt) delete the orphan Parquet file.
        def always_conflict(_table: str, _attempt: int, _tbl):
            raise CommitFailedException("persistent conflict")

        ev_tbl = catalog.load_table(("hapsu", "events"))
        data_dir = Path(ev_tbl.location().removeprefix("file://")) / "data"
        before_files = set(data_dir.glob("*.parquet"))

        ctx_fail, _, _, _ = _make_ctx(
            catalog, tmp_path, owner="imp-fail", hooks=import_load.ImportHooks(before_commit=always_conflict)
        )
        _stage_run(
            import_store,
            "run-fail",
            {CLOSED_DAY_2: {"events": [("c-fail", [_event_row(CLOSED_DAY_2, "e2", "u2")], False)]}},
        )
        import_load.plan(ctx_fail, "run-fail", now=NOW)
        with pytest.raises(import_load.CommitRetriesExhausted):
            import_load.load_day(ctx_fail, "run-fail", CLOSED_DAY_2, now=NOW)
        assert set(data_dir.glob("*.parquet")) == before_files  # 0 orphans!
        import_load.release(ctx_fail)

        # CommitStateUnknownException must NOT delete the uploaded Parquet file.
        def unknown_commit(_table: str, _attempt: int, _tbl):
            raise CommitStateUnknownException("timeout after send")

        ctx_unk, _, _, _ = _make_ctx(
            catalog, tmp_path, owner="imp-unk", hooks=import_load.ImportHooks(before_commit=unknown_commit)
        )
        import_load.plan(ctx_unk, "run-fail", now=NOW)
        with pytest.raises(CommitStateUnknownException):
            import_load.load_day(ctx_unk, "run-fail", CLOSED_DAY_2, now=NOW)
        assert len(set(data_dir.glob("*.parquet")) - before_files) == 1
        import_load.release(ctx_unk)


class TestImportCli:
    def test_cli_plan_load_finalize_roundtrip(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        import_store = LocalStore(tmp_path / "import")
        _stage_run(
            import_store,
            "cli-run-1",
            {CLOSED_DAY_1: {"events": [("c-cli-1", [_event_row(CLOSED_DAY_1, "e1", "u1")], True)]}},
        )
        env = {
            "HAPSU_CATALOG_TYPE": "sql",
            "HAPSU_CATALOG_URI": f"sqlite:///{tmp_path / 'catalog.db'}",
            "HAPSU_CATALOG_WAREHOUSE": f"file://{tmp_path / 'warehouse'}",
            "HAPSU_GDPR_STORE": f"file://{tmp_path / 'gdpr'}",
            "HAPSU_IMPORT_STORE": f"file://{tmp_path / 'import'}",
        }
        # Point catalog URI to the fixture's catalog DB.
        env["HAPSU_CATALOG_URI"] = catalog.properties["uri"]
        env["HAPSU_CATALOG_WAREHOUSE"] = catalog.properties["warehouse"]

        def run_cmd(*argv: str) -> tuple[int, dict[str, Any]]:
            buf = io.StringIO()
            code = cli.main(list(argv), env=env, stdout=buf)
            return code, json.loads(buf.getvalue().strip())

        c1, r1 = run_cmd("import", "plan", "--run-id", "cli-run-1", "--owner", "wf-1", "--now", NOW.isoformat())
        assert c1 == 0 and r1["ok"] is True and r1["days"] == ["2026-06-10"]

        c2, r2 = run_cmd(
            "import", "load", "--run-id", "cli-run-1", "--day", "2026-06-10", "--owner", "wf-1", "--now", NOW.isoformat()
        )
        assert c2 == 0 and r2["ok"] is True and r2["rows"] == 1

        c3, r3 = run_cmd("import", "finalize", "--run-id", "cli-run-1", "--owner", "wf-1")
        assert c3 == 0 and r3["ok"] is True and r3["lease_released"] is True


class TestReviewFollowUps:
    def test_plan_backfills_snapshot_only_ledger_and_live_deterministic_path_is_idempotent(
        self, catalog, tmp_path: Path
    ):
        _setup_tables(catalog)
        ctx, import_store, lease_store, _ = _make_ctx(catalog, tmp_path, owner="imp-gap-1")
        _stage_run(
            import_store,
            "run-gap",
            {CLOSED_DAY_1: {"events": [("c-gap", [_event_row(CLOSED_DAY_1, "e1", "u1")], True)]}},
        )
        import_load.plan(ctx, "run-gap", now=NOW)
        import_load.load_day(ctx, "run-gap", CLOSED_DAY_1, now=NOW)
        import_load.finalize(ctx, "run-gap")

        # Simulate a failed ledger write after commit: delete ledger while snapshot is still live.
        lkey = import_load.ledger_key("events", CLOSED_DAY_1)
        lease_store.delete(lkey)
        assert lease_store.get(lkey) is None

        # A repeat plan while the snapshot is still present must backfill the ledger even on noop.
        ctx2, _, _, _ = _make_ctx(catalog, tmp_path, owner="imp-gap-2")
        _stage_run(
            import_store,
            "run-gap-2",
            {CLOSED_DAY_1: {"events": [("c-gap", [_event_row(CLOSED_DAY_1, "e1", "u1")], True)]}},
        )
        p2 = import_load.plan(ctx2, "run-gap-2", now=NOW)
        assert p2["status"] == "noop"
        assert lease_store.get(lkey) is not None

        # Now simulate both snapshot expiration AND missing ledger: the deterministic Parquet path
        # is still live on the table, so load_day treats it as already_committed and backfills ledger.
        lease_store.delete(lkey)
        tbl = catalog.load_table("hapsu.events")
        meta = tbl.metadata
        stripped = [s.model_copy(update={"summary": s.summary.model_copy(update={"additional_properties": {}})}) for s in meta.snapshots]
        with tbl.transaction() as _:
            pass
        # Expire snapshot summary metadata by overwriting the ledger gap + verifying live-path fallback.
        # Directly clear snapshot summaries by replacing _snapshot_chunk_ids in a monkeypatch-free call:
        orig_snap_fn = import_load._snapshot_chunk_ids
        try:
            import_load._snapshot_chunk_ids = lambda _tbl: set()
            ctx3, _, _, _ = _make_ctx(catalog, tmp_path, owner="imp-gap-3")
            p3 = import_load.plan(ctx3, "run-gap-2", now=NOW)
            assert p3["status"] == "planned"
            res3 = import_load.load_day(ctx3, "run-gap-2", CLOSED_DAY_1, now=NOW)
            assert res3["rows"] == 0
            assert res3["tables"][0]["status"] == "already_committed"
            assert lease_store.get(lkey) is not None
            import_load.finalize(ctx3, "run-gap-2")
        finally:
            import_load._snapshot_chunk_ids = orig_snap_fn
            _ = stripped

        assert len(catalog.load_table("hapsu.events").scan().to_arrow()) == 1

    def test_finalize_keeps_manifest_on_chunk_delete_error_and_retries_cleanly(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        ctx, import_store, _, _ = _make_ctx(catalog, tmp_path, owner="imp-fin-err")
        _stage_run(
            import_store,
            "run-fin-err",
            {CLOSED_DAY_1: {"events": [("c-fin", [_event_row(CLOSED_DAY_1, "e1", "u1")], True)]}},
        )
        import_load.plan(ctx, "run-fin-err", now=NOW)
        import_load.load_day(ctx, "run-fin-err", CLOSED_DAY_1, now=NOW, delete_chunks=False)

        orig_delete = import_store.delete
        failed_once = {"n": 0}

        def flaky_delete(key: str) -> None:
            if key.endswith(".jsonl.gz") and failed_once["n"] == 0:
                failed_once["n"] += 1
                raise import_load.StoreError("transient 503 on chunk delete")
            orig_delete(key)

        import_store.delete = flaky_delete  # type: ignore[method-assign]
        with pytest.raises(import_load.StoreError):
            import_load.finalize(ctx, "run-fin-err")
        # Manifest MUST remain intact when chunk deletion fails so a retry can sweep remaining chunks.
        assert import_store.get(import_load.manifest_key("run-fin-err")) is not None

        # Retry succeeds, deletes both chunk and manifest, and releases the lease.
        fin = import_load.finalize(ctx, "run-fin-err")
        assert fin["ok"] is True
        assert fin["deleted_staging_chunks"] == 1
        assert fin["deleted_manifest"] is True
        assert fin["lease_released"] is True
        assert import_store.get(import_load.manifest_key("run-fin-err")) is None

    def test_row_project_id_mismatch_is_rejected(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        ctx, import_store, _, _ = _make_ctx(catalog, tmp_path, owner="imp-proj")
        bad_row = _event_row(CLOSED_DAY_1, "e-other", "u1")
        bad_row["project_id"] = "other-project"
        _stage_run(
            import_store,
            "run-proj",
            {CLOSED_DAY_1: {"events": [("c-proj", [bad_row], False)]}},
        )
        import_load.plan(ctx, "run-proj", now=NOW)
        with pytest.raises(import_load.ImportLoadError, match="project_id"):
            import_load.load_day(ctx, "run-proj", CLOSED_DAY_1, now=NOW)
        import_load.release(ctx)

    def test_json_columns_match_schema_source_of_truth(self):
        schema_dir = Path(__file__).resolve().parents[4] / "packages" / "schema" / "tables"
        expected_json_cols: set[str] = set()
        for table_name in import_load.IMPORT_TABLES:
            spec = json.loads((schema_dir / f"{table_name}.json").read_text(encoding="utf-8"))
            for col in spec["fields"]:
                if col.get("type") == "json":
                    expected_json_cols.add(col["name"])
        assert expected_json_cols == import_load.JSON_COLUMNS

    def test_plan_keep_lease_on_noop_and_retryable_finalize_cleanup(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        ctx1, import_store, lease_store, _ = _make_ctx(catalog, tmp_path, owner="imp-noop-clean-1")
        _stage_run(
            import_store,
            "run-nc-1",
            {CLOSED_DAY_1: {"events": [("c-nc", [_event_row(CLOSED_DAY_1, "e1", "u1")], True)]}},
        )
        import_load.plan(ctx1, "run-nc-1", now=NOW)
        import_load.load_day(ctx1, "run-nc-1", CLOSED_DAY_1, now=NOW)
        import_load.finalize(ctx1, "run-nc-1")

        # 1. Default keep_lease_on_noop=False releases lease and leaves staged objects untouched.
        ctx_def, _, _, _ = _make_ctx(catalog, tmp_path, owner="imp-noop-def")
        _stage_run(
            import_store,
            "run-nc-2",
            {CLOSED_DAY_1: {"events": [("c-nc", [_event_row(CLOSED_DAY_1, "e1", "u1")], True)]}},
        )
        res_def = import_load.plan(ctx_def, "run-nc-2", now=NOW)
        assert res_def["status"] == "noop"
        assert read_lease(lease_store).released is True
        assert import_store.get(import_load.manifest_key("run-nc-2")) is not None

        # 2. dry_run=True with keep_lease_on_noop=True takes no lease and deletes nothing.
        ctx_dry, _, _, _ = _make_ctx(catalog, tmp_path, owner="imp-noop-dry")
        res_dry = import_load.plan(ctx_dry, "run-nc-2", now=NOW, dry_run=True, keep_lease_on_noop=True)
        assert res_dry["status"] == "noop"
        assert read_lease(lease_store).released is True
        assert import_store.get(import_load.manifest_key("run-nc-2")) is not None

        # 3. keep_lease_on_noop=True (via CLI flag) keeps lease so finalize deletes chunks + manifest,
        #    and retrying finalize afterwards returns already_finalized (N1 + N3).
        env = {
            "HAPSU_CATALOG_TYPE": "sql",
            "HAPSU_CATALOG_URI": catalog.properties["uri"],
            "HAPSU_CATALOG_WAREHOUSE": catalog.properties["warehouse"],
            "HAPSU_GDPR_STORE": f"file://{tmp_path / 'gdpr'}",
            "HAPSU_IMPORT_STORE": f"file://{tmp_path / 'import'}",
        }
        buf1 = io.StringIO()
        code1 = cli.main(
            [
                "import",
                "plan",
                "--run-id",
                "run-nc-2",
                "--owner",
                "imp-noop-cli",
                "--now",
                NOW.isoformat(),
                "--keep-lease-on-noop",
            ],
            env=env,
            stdout=buf1,
        )
        r1 = json.loads(buf1.getvalue().strip())
        assert code1 == 0 and r1["status"] == "noop"
        assert read_lease(lease_store).released is False  # held for finalize!

        # Retrying plan itself before finalize must stay idempotent (N1: manifest still exists!).
        buf1_retry = io.StringIO()
        code1_retry = cli.main(
            [
                "import",
                "plan",
                "--run-id",
                "run-nc-2",
                "--owner",
                "imp-noop-cli",
                "--now",
                NOW.isoformat(),
                "--keep-lease-on-noop",
            ],
            env=env,
            stdout=buf1_retry,
        )
        r1_retry = json.loads(buf1_retry.getvalue().strip())
        assert code1_retry == 0 and r1_retry["status"] == "noop"
        assert read_lease(lease_store).released is False

        # Finalize deletes chunk + manifest and releases lease.
        buf2 = io.StringIO()
        code2 = cli.main(
            ["import", "finalize", "--run-id", "run-nc-2", "--owner", "imp-noop-cli"],
            env=env,
            stdout=buf2,
        )
        r2 = json.loads(buf2.getvalue().strip())
        assert code2 == 0 and r2["deleted_staging_chunks"] == 1 and r2["deleted_manifest"] is True
        assert read_lease(lease_store).released is True
        assert import_store.get(import_load.manifest_key("run-nc-2")) is None
        assert import_store.get("run-nc-2/chunks/c-nc.jsonl.gz") is None

        # Retried finalize after manifest was deleted succeeds idempotently and keeps lease released.
        buf3 = io.StringIO()
        code3 = cli.main(
            ["import", "finalize", "--run-id", "run-nc-2", "--owner", "imp-noop-cli"],
            env=env,
            stdout=buf3,
        )
        r3 = json.loads(buf3.getvalue().strip())
        assert code3 == 0 and r3["ok"] is True and r3["deleted_staging_chunks"] == 0
        assert read_lease(lease_store).released is True


def _load_run(ctx, import_store, run_id: str, day: date, payload, *, source: str = "posthog") -> dict[str, Any]:
    _stage_run(import_store, run_id, {day: payload}, source=source)
    import_load.plan(ctx, run_id, now=NOW)
    out = import_load.load_day(ctx, run_id, day, now=NOW)
    import_load.finalize(ctx, run_id)
    return out


def _physical_distinct(catalog, table_name: str) -> tuple[int, int]:
    ids = catalog.load_table(("hapsu", table_name)).scan().to_arrow().column("event_id").to_pylist()
    return len(ids), len(set(ids))


class TestRepeatImportDropsStoredEventIds:
    """Spec 6.9 "Repeatable": a chunk that loads drops rows whose event_id is already stored for
    that day and table (#306, #310), after the whole-chunk skip."""

    def test_posthog_rerun_with_changed_received_at_appends_only_new_ids(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        ctx, import_store, _, _ = _make_ctx(catalog, tmp_path)
        first = [_event_row(CLOSED_DAY_1, f"e{i}", f"u{i}", hh=i) for i in range(6)]
        edges = [_edge_row(CLOSED_DAY_1, "e0", "anon-0", "u0")]
        out1 = _load_run(ctx, import_store, "ph-1", CLOSED_DAY_1, {
            "events": [("ev-a", first, True)], "identity_edges": [("ed-a", edges, True)],
        })
        assert out1["rows"] == 7

        # PostHog returns another copy of e1 and e2 (other received_at), plus two new events, so the
        # day's chunk gets a new ID; an edge re-derived from the moved copy of e0 is also repeated.
        second = [_event_row(CLOSED_DAY_1, f"e{i}", f"u{i}", hh=i) for i in (0, 3, 4, 5)]
        second += [_event_row(CLOSED_DAY_1, "e1", "u1", hh=20), _event_row(CLOSED_DAY_1, "e2", "u2", hh=21)]
        second += [_event_row(CLOSED_DAY_1, "n1", "u7", hh=22), _event_row(CLOSED_DAY_1, "n2", "u8", hh=23)]
        moved_edge = [_edge_row(CLOSED_DAY_1, "e0", "anon-0", "u0", hh=19)]
        out2 = _load_run(ctx, import_store, "ph-2", CLOSED_DAY_1, {
            "events": [("ev-b", second, True)], "identity_edges": [("ed-b", moved_edge, True)],
        })
        by_table = {t["table"]: t for t in out2["tables"]}
        assert out2["rows"] == 2 and out2["skipped_chunks"] == 0
        assert (by_table["hapsu.events"]["status"], by_table["hapsu.events"]["dropped_rows"]) == ("committed", 6)
        assert by_table["hapsu.identity_edges"]["status"] == "already_stored"
        assert by_table["hapsu.identity_edges"]["dropped_rows"] == 1
        assert _physical_distinct(catalog, "events") == (8, 8)
        assert _physical_distinct(catalog, "identity_edges") == (1, 1)
        stored = {r["event_id"]: r["received_at"].hour for r in catalog.load_table(("hapsu", "events")).scan().to_arrow().to_pylist()}
        assert (stored["e1"], stored["e2"]) == (1, 2)  # the first stored copy is kept

        # The ledger records the fully-dropped edge chunk, so a third run skips it before reading IDs.
        _stage_run(import_store, "ph-3", {CLOSED_DAY_1: {"identity_edges": [("ed-b", moved_edge, True)]}})
        assert import_load.plan(ctx, "ph-3", now=NOW)["status"] == "noop"

    def test_filter_is_per_project_and_per_day(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        ctx, import_store, _, _ = _make_ctx(catalog, tmp_path)
        _load_run(ctx, import_store, "pd-1", CLOSED_DAY_1, {"events": [("ev-a", [_event_row(CLOSED_DAY_1, "x1", "u1")], True)]})
        # The same ID on another day is a different row and loads.
        out = _load_run(ctx, import_store, "pd-2", CLOSED_DAY_2, {"events": [("ev-b", [_event_row(CLOSED_DAY_2, "x1", "u1")], True)]})
        assert out["rows"] == 1
        # Rows of another project on the day do not hide this project's rows.
        assert import_load._stored_event_ids(
            catalog.load_table(("hapsu", "events")),
            import_load.live_files_by_day(catalog.load_table(("hapsu", "events")))[CLOSED_DAY_1],
            "other-app",
        ) == set()

    def test_mixpanel_profile_rerun_appends_only_changed_versions(self, catalog, tmp_path: Path):
        _setup_tables(catalog)
        ctx, import_store, _, _ = _make_ctx(catalog, tmp_path)
        snapshot_day = CLOSED_DAY_2

        def profile(distinct_id: str, version: str) -> dict[str, Any]:
            ts = f"{snapshot_day.isoformat()}T00:00:00.000000Z"
            row = _event_row(snapshot_day, f"h1:{distinct_id}-{version}", distinct_id)
            row.update({
                "__ingest_ts": ts, "received_at": ts, "event_kind": "identify", "event_name": "$identify",
                "properties": {}, "context": {}, "traits": {"$name": version}, "source_protocol": "mixpanel",
                "platform": "unknown",
            })
            return row

        run1 = [profile(f"p{i}", "v1") for i in range(5)]
        assert _load_run(ctx, import_store, "mp-p1-b001", snapshot_day, {"events": [("pf-1", run1, True)]}, source="mixpanel")["rows"] == 5

        # Same-day rerun, unchanged profiles, but in a differently-cut chunk: 0 rows appended.
        out = _load_run(ctx, import_store, "mp-p2-b001", snapshot_day, {
            "events": [("pf-2a", run1[:2], True), ("pf-2b", run1[2:], True)],
        }, source="mixpanel")
        assert (out["rows"], out["tables"][0]["status"], out["tables"][0]["dropped_rows"]) == (0, "already_stored", 5)
        assert _physical_distinct(catalog, "events") == (5, 5)

        # One profile changed: only its new version is appended (two versions of p3 are kept).
        run3 = [profile(f"p{i}", "v2" if i == 3 else "v1") for i in range(5)]
        out = _load_run(ctx, import_store, "mp-p3-b001", snapshot_day, {"events": [("pf-3", run3, True)]}, source="mixpanel")
        assert (out["rows"], out["tables"][0]["dropped_rows"]) == (1, 4)
        rows = catalog.load_table(("hapsu", "events")).scan().to_arrow().to_pylist()
        assert sorted(r["event_id"] for r in rows if r["distinct_id"] == "p3") == ["h1:p3-v1", "h1:p3-v2"]
        assert _physical_distinct(catalog, "events") == (6, 6)

    def test_whole_chunk_skip_runs_before_the_row_filter(self, catalog, tmp_path: Path, monkeypatch):
        _setup_tables(catalog)
        ctx, import_store, _, _ = _make_ctx(catalog, tmp_path)
        payload = {"events": [("ev-a", [_event_row(CLOSED_DAY_1, "e1", "u1")], True)]}
        _load_run(ctx, import_store, "sk-1", CLOSED_DAY_1, payload)

        def must_not_read(*_args, **_kwargs):
            raise AssertionError("stored IDs read for a chunk the ledger already skips")

        monkeypatch.setattr(import_load, "_stored_event_ids", must_not_read)
        _stage_run(import_store, "sk-2", {CLOSED_DAY_1: payload})
        ctx.acquire_lease("start")
        ctx.stop_lease()
        out = import_load.load_day(ctx, "sk-2", CLOSED_DAY_1, now=NOW)
        assert (out["rows"], out["skipped_chunks"], out["tables"][0]["status"]) == (0, 1, "skipped")
