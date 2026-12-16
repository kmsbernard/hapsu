# spec: 6.9.checks
"""Spec 6.9.checks, Jobs: TTL and GDPR treat imported rows like any other `events` rows (#319).

An imported row is the row the history import load writes (`__ingest_ts = received_at`);
a live row is the row Pipelines writes (`__ingest_ts` later than `received_at`, `sent_at`
set). Both sit in the same tables and the same `day(__ingest_ts)` partitions. The TTL drops
both by day and the GDPR job deletes both for a person: neither job looks at import origin.
"""

from __future__ import annotations

import gzip
import json
from datetime import date, timedelta
from pathlib import Path
from typing import Any

from gdpr_support import NAMESPACE, NOW, OTHER, TARGET, queue_doc
from support import all_rows, at, create_table, records, rows_per_day

from hapsu_jobs import gdpr, import_load, ttl
from hapsu_jobs.config import CatalogConfig, Settings
from hapsu_jobs.store import LocalStore

OLD = date(2026, 10, 1)  # before the TTL cutoff below; a closed day for GDPR and the import
KEEP = date(2026, 10, 20)  # after the TTL cutoff
TTL_RETENTION = 50  # as of NOW (2026-11-29) the cutoff day is 2026-10-10
EVENT_COLUMNS = ("__ingest_ts", "received_at", "sent_at", "event_id", "user_id")
EDGE_COLUMNS = ("__ingest_ts", "received_at", "from_id", "to_id", "event_id")


def _imported_event(day: date, event_id: str, user: str) -> dict[str, Any]:
    ts = f"{day.isoformat()}T10:00:00.000000Z"
    return {
        "__ingest_ts": ts,
        "project_id": "p1",
        "event_id": event_id,
        "received_at": ts,
        "occurred_at": ts,
        "original_at": ts,
        "time_basis": "client",
        "event_kind": "track",
        "event_name": "Imported Event",
        "distinct_id": user,
        "distinct_id_kind": "user",
        "user_id": user,
        "platform": "ios",
        "properties": {},
        "context": {},
        "source_protocol": "posthog",
        "normalization_version": 2,
    }


def _imported_edge(day: date, event_id: str, from_id: str, to_id: str) -> dict[str, Any]:
    ts = f"{day.isoformat()}T10:00:00.000000Z"
    return {
        "__ingest_ts": ts,
        "project_id": "p1",
        "from_id": from_id,
        "to_id": to_id,
        "received_at": ts,
        "occurred_at": ts,
        "event_id": event_id,
        "edge_type": "identify",
        "source_protocol": "posthog",
        "normalization_version": 2,
    }


def _live_events(table, day: date) -> Any:
    """Rows as Pipelines writes them: `__ingest_ts` after `received_at`, `sent_at` set."""
    return records(
        table,
        [
            {
                "__ingest_ts": at(day, 14, 0, 5),
                "received_at": at(day, 14),
                "sent_at": at(day, 13, 59),
                "occurred_at": at(day, 13, 59),
                "project_id": "p1",
                "event_id": f"live-{user}-{day.isoformat()}",
                "distinct_id": user,
                "user_id": user,
                "source_protocol": "posthog",
            }
            for user in (TARGET, OTHER)
        ],
    )


def _live_edge(table, day: date) -> Any:
    return records(
        table,
        [
            {
                "__ingest_ts": at(day, 15, 0, 5),
                "received_at": at(day, 15),
                "occurred_at": at(day, 15),
                "project_id": "p1",
                "from_id": "anon-live",
                "to_id": TARGET,
                "edge_type": "identify",
                "event_id": f"live-edge-{day.isoformat()}",
            }
        ],
    )


def _seed_mixed(catalog, make_ctx, tmp_path: Path) -> dict[str, Any]:
    """Live rows on OLD and KEEP first, then a history import of the same two days."""
    events = create_table(catalog, NAMESPACE, "events")
    edges = create_table(catalog, NAMESPACE, "identity_edges")
    for day in (OLD, KEEP):
        events.append(_live_events(events, day))
        edges.append(_live_edge(edges, day))

    gdpr_ctx = make_ctx(owner="gdpr-seed")
    import_store = LocalStore(tmp_path / "import")
    run_id = "run-origin"
    days: dict[str, dict[str, list[dict[str, Any]]]] = {}
    for day in (OLD, KEEP):
        per_table = {
            "events": [_imported_event(day, f"imp-{u}-{day.isoformat()}", u) for u in (TARGET, OTHER)],
            "identity_edges": [_imported_edge(day, f"imp-edge-{day.isoformat()}", "anon-imported", TARGET)],
        }
        days[day.isoformat()] = {}
        for table_name, rows in per_table.items():
            chunk_id = f"{table_name[:2]}-{day.strftime('%Y%m%d')}-0"
            key = f"{run_id}/chunks/{chunk_id}.jsonl.gz"
            import_store.put(key, gzip.compress("".join(json.dumps(r) + "\n" for r in rows).encode()))
            days[day.isoformat()][table_name] = [{"chunk_id": chunk_id, "key": key, "rows": len(rows)}]
    manifest = {
        "format": import_load.MANIFEST_FORMAT,
        "version": import_load.MANIFEST_VERSION,
        "run_id": run_id,
        "source": "posthog",
        "project_id": "p1",
        "days": days,
    }
    import_store.put(import_load.manifest_key(run_id), json.dumps(manifest).encode())
    imp_ctx = import_load.ImportContext(
        catalog=gdpr_ctx.catalog,
        settings=gdpr_ctx.settings,
        import_store=import_store,
        lease_store=gdpr_ctx.store,
        owner="imp-origin",
        wall_clock=lambda: NOW,
    )
    assert import_load.plan(imp_ctx, run_id, now=NOW)["status"] == "planned"
    for day in (OLD, KEEP):
        assert import_load.load_day(imp_ctx, run_id, day, now=NOW)["rows"] == 3
    assert import_load.finalize(imp_ctx, run_id)["lease_released"] is True

    # Both kinds of row share every partition: imported rows have __ingest_ts = received_at,
    # live rows do not.
    for row in all_rows(events, EVENT_COLUMNS):
        imported = row[3].startswith("imp-")
        assert (row[0] == row[1]) is imported, row
        assert (row[2] is None) is imported, row
    assert rows_per_day(events) == {OLD: 4, KEEP: 4}
    assert rows_per_day(edges) == {OLD: 2, KEEP: 2}
    return {"events": events, "identity_edges": edges}


def test_ttl_drops_imported_and_live_rows_by_day_alike(catalog, catalog_env, make_ctx, tmp_path: Path):
    tables = _seed_mixed(catalog, make_ctx, tmp_path)
    cfg = CatalogConfig("sql", catalog_env["HAPSU_CATALOG_URI"], catalog_env["HAPSU_CATALOG_WAREHOUSE"])
    settings = Settings(catalog=cfg, namespace=NAMESPACE, commit_retry_backoff_seconds=0.0)
    assert ttl.cutoff_day(NOW.date(), TTL_RETENTION) == OLD + timedelta(days=9)

    payload = ttl.run(
        catalog, settings, as_of=NOW.date(), retention_days=TTL_RETENTION, dry_run=False, sleep=lambda _s: None
    )

    # The plan accepted the files the import wrote (column statistics present) and dropped
    # the whole OLD partition, imported and live files together, without a rewrite.
    assert payload["ok"] is True, payload
    results = {t["table"].split(".", 1)[1]: t for t in payload["tables"]}
    assert results["events"]["status"] == "dropped"
    assert results["events"]["rows"] == 4 and results["events"]["files"] == 2
    assert results["identity_edges"]["rows"] == 2 and results["identity_edges"]["files"] == 2
    assert rows_per_day(tables["events"]) == {KEEP: 4}
    assert rows_per_day(tables["identity_edges"]) == {KEEP: 2}
    kept = {r[3] for r in all_rows(tables["events"], EVENT_COLUMNS)}
    assert kept == {f"imp-{u}-{KEEP}" for u in (TARGET, OTHER)} | {f"live-{u}-{KEEP}" for u in (TARGET, OTHER)}


def test_gdpr_deletes_imported_and_live_rows_of_a_person_alike(catalog, make_ctx, tmp_path: Path):
    tables = _seed_mixed(catalog, make_ctx, tmp_path)

    out = gdpr.run(make_ctx(owner="gdpr-origin"), queue_file=queue_doc(("req-1", "p1", TARGET)), now=NOW)

    assert out["ok"] is True, out
    events = all_rows(tables["events"], EVENT_COLUMNS)
    assert [r for r in events if r[4] == TARGET] == []
    # The other person's imported and live rows stay, on both days.
    assert {r[3] for r in events} == {f"{kind}-{OTHER}-{d}" for kind in ("imp", "live") for d in (OLD, KEEP)}
    # The target's imported and live identify edges both go.
    assert [r for r in all_rows(tables["identity_edges"], EDGE_COLUMNS) if r[3] == TARGET] == []
