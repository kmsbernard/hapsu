# spec: 6.7.requirements
"""TTL job against a local SQLite catalog with a file warehouse (no Cloudflare account)."""

from __future__ import annotations

import threading
from datetime import date, timedelta
from pathlib import Path

import pyarrow.parquet as pq
import pytest
from conftest import NAMESPACE
from pyiceberg.exceptions import CommitFailedException
from pyiceberg.io.pyarrow import (
    compute_statistics_plan,
    data_file_statistics_from_parquet_metadata,
    parquet_path_to_id_mapping,
)
from pyiceberg.manifest import DataFile, DataFileContent, FileFormat
from pyiceberg.table import Table
from pyiceberg.typedef import Record
from pyiceberg.types import TimestampType
from support import append_days, at, create_table, live_file_paths, rows, rows_per_day

from hapsu_jobs import ttl
from hapsu_jobs.config import CatalogConfig, ConfigError, Settings

AS_OF = date(2026, 11, 29)
RETENTION = 365
CUTOFF = date(2025, 11, 29)  # AS_OF - 365 days

OLD = CUTOFF - timedelta(days=40)
DAY_BEFORE_CUTOFF = CUTOFF - timedelta(days=1)
RECENT = AS_OF - timedelta(days=10)
TODAY = AS_OF

TABLES = ("events", "identity_edges")


def settings(catalog_env: dict[str, str], **overrides: object) -> Settings:
    cfg = CatalogConfig("sql", catalog_env["HAPSU_CATALOG_URI"], catalog_env["HAPSU_CATALOG_WAREHOUSE"])
    base = {"catalog": cfg, "namespace": NAMESPACE, "commit_retry_backoff_seconds": 0.0}
    return Settings(**{**base, **overrides})  # type: ignore[arg-type]


def seed(catalog, name: str, **kwargs) -> Table:
    table = create_table(catalog, NAMESPACE, name, **kwargs)
    append_days(table, {OLD: 3, DAY_BEFORE_CUTOFF: 4, CUTOFF: 5, RECENT: 2, TODAY: 1}, name)
    return table


def run(catalog, catalog_env, *, dry_run: bool = False, **kwargs):
    return ttl.run(
        catalog,
        settings(catalog_env, **kwargs.pop("settings", {})),
        as_of=AS_OF,
        retention_days=RETENTION,
        dry_run=dry_run,
        sleep=lambda _s: None,
        **kwargs,
    )


def by_table(payload: dict) -> dict[str, dict]:
    return {t["table"].split(".", 1)[1]: t for t in payload["tables"]}


def test_cutoff_day_rule():
    assert ttl.cutoff_day(AS_OF, 365) == CUTOFF
    assert ttl.cutoff_day(date(2028, 3, 1), 365) == date(2027, 3, 2)  # 365 days, across Feb 29
    assert ttl.cutoff_day(AS_OF, 1) == AS_OF - timedelta(days=1)
    with pytest.raises(ConfigError):
        ttl.cutoff_day(AS_OF, 0)


def test_drops_only_partitions_before_the_cutoff_day(catalog, catalog_env):
    tables = {name: seed(catalog, name) for name in TABLES}

    payload = run(catalog, catalog_env)

    assert payload["ok"] is True
    assert payload["cutoff_day"] == CUTOFF.isoformat()
    results = by_table(payload)
    for name, table in tables.items():
        result = results[name]
        assert result["status"] == "dropped", result
        assert [p["day"] for p in result["partitions"]] == [OLD.isoformat(), DAY_BEFORE_CUTOFF.isoformat()]
        assert result["rows"] == 3 + 4
        assert result["files"] == 2
        # The boundary: the cutoff day itself and everything newer is untouched.
        assert rows_per_day(table) == {CUTOFF: 5, RECENT: 2, TODAY: 1}

        summary = result["snapshot"]["summary"]
        assert summary["operation"] == "delete"
        assert summary["deleted-data-files"] == "2"
        assert summary["deleted-records"] == "7"
        assert int(summary["removed-files-size"]) == result["bytes"]
        for key in ttl.ADDED_FIELDS:
            assert summary.get(key, "0") == "0"
        assert summary["hapsu.jobs.job"] == "ttl"


def test_kept_files_are_the_same_files(catalog, catalog_env):
    """No rewrite: every file that survives is byte-for-byte the file that was there before."""
    table = seed(catalog, "events")
    before = live_file_paths(table)

    payload = run(catalog, catalog_env, settings={"tables": ("events",)})

    after = live_file_paths(table)
    assert after < before
    assert len(before - after) == by_table(payload)["events"]["files"] == 2


def test_dry_run_reports_and_changes_nothing(catalog, catalog_env):
    table = seed(catalog, "events")
    snapshot_before = table.current_snapshot().snapshot_id
    rows_before = rows_per_day(table)

    payload = run(catalog, catalog_env, dry_run=True, settings={"tables": ("events",)})

    result = by_table(payload)["events"]
    assert payload["ok"] is True and payload["dry_run"] is True
    assert result["status"] == "would_drop"
    assert result["files"] == 2 and result["rows"] == 7 and result["bytes"] > 0
    assert result["partitions"] == [
        {"day": OLD.isoformat(), "files": 1, "bytes": result["partitions"][0]["bytes"], "rows": 3},
        {"day": DAY_BEFORE_CUTOFF.isoformat(), "files": 1, "bytes": result["partitions"][1]["bytes"], "rows": 4},
    ]
    assert "snapshot" not in result
    table.refresh()
    assert table.current_snapshot().snapshot_id == snapshot_before
    assert rows_per_day(table) == rows_before

    # The dry run predicted exactly what the real run then drops.
    real = by_table(run(catalog, catalog_env, settings={"tables": ("events",)}))["events"]
    assert {k: real[k] for k in ("partitions", "files", "bytes", "rows")} == {
        k: result[k] for k in ("partitions", "files", "bytes", "rows")
    }


def test_second_run_is_a_noop(catalog, catalog_env):
    tables = {name: seed(catalog, name) for name in TABLES}
    assert run(catalog, catalog_env)["ok"]
    snapshots = {name: t.refresh().current_snapshot().snapshot_id for name, t in tables.items()}

    payload = run(catalog, catalog_env)

    assert payload["ok"] is True
    for name, result in by_table(payload).items():
        assert result["status"] == "noop"
        assert result["files"] == 0 and result["partitions"] == []
        assert tables[name].refresh().current_snapshot().snapshot_id == snapshots[name]


def test_noop_when_nothing_is_old_enough(catalog, catalog_env):
    events = create_table(catalog, NAMESPACE, "events")
    append_days(events, {CUTOFF: 2, RECENT: 1}, "events")
    create_table(catalog, NAMESPACE, "identity_edges")  # created, never written: no snapshot
    snapshot = events.current_snapshot().snapshot_id

    payload = run(catalog, catalog_env)

    assert payload["ok"] is True
    assert {n: r["status"] for n, r in by_table(payload).items()} == {"events": "noop", "identity_edges": "noop"}
    assert events.refresh().current_snapshot().snapshot_id == snapshot


def test_naive_timestamp_partition_column(catalog, catalog_env):
    """Pipelines may type __ingest_ts as timestamp rather than timestamptz; both work."""
    table = seed(catalog, "identity_edges", ts_type=TimestampType())

    result = by_table(run(catalog, catalog_env, settings={"tables": ("identity_edges",)}))["identity_edges"]

    assert result["status"] == "dropped"
    assert sorted(rows_per_day(table)) == [CUTOFF, RECENT, TODAY]


def test_missing_table_is_reported_not_failed(catalog, catalog_env):
    seed(catalog, "events")

    payload = run(catalog, catalog_env)

    assert payload["ok"] is True
    assert by_table(payload)["identity_edges"]["status"] == "missing"
    assert by_table(payload)["events"]["status"] == "dropped"


def test_missing_namespace_fails(catalog, catalog_env):
    payload = run(catalog, catalog_env, settings={"namespace": "nope"})

    assert payload["ok"] is False
    assert "nope" in payload["error"]


def test_concurrent_append_to_today_does_not_block_the_drop(catalog, catalog_env):
    """Pipelines commits to today's partition while the job runs (brief 6.4)."""
    table = seed(catalog, "events")
    pipelines = catalog.load_table((NAMESPACE, "events"))  # an independent writer

    def pipelines_commits(attempt: int, _table: Table) -> None:
        if attempt == 1:
            pipelines.append(rows(pipelines.schema().as_arrow(), [at(TODAY, 12)], "pipelines"))

    result = by_table(run(catalog, catalog_env, settings={"tables": ("events",)}, before_commit=pipelines_commits))[
        "events"
    ]

    assert result["status"] == "dropped", result
    assert rows_per_day(table) == {CUTOFF: 5, RECENT: 2, TODAY: 2}
    assert result["snapshot"]["summary"]["deleted-data-files"] == "2"


def test_concurrent_rewrite_of_a_planned_file_replans(catalog, catalog_env):
    """Compaction rewriting an expired file mid-run invalidates the plan; the job replans."""
    table = seed(catalog, "events")
    compactor = catalog.load_table((NAMESPACE, "events"))

    def compaction_rewrites_old_partition(attempt: int, _table: Table) -> None:
        if attempt == 1:
            old = compactor.scan(row_filter=f"__ingest_ts < '{at(DAY_BEFORE_CUTOFF).isoformat()}'").to_arrow()
            compactor.overwrite(old, overwrite_filter=f"__ingest_ts < '{at(DAY_BEFORE_CUTOFF).isoformat()}'")

    result = by_table(
        run(catalog, catalog_env, settings={"tables": ("events",)}, before_commit=compaction_rewrites_old_partition)
    )["events"]

    assert result["status"] == "dropped", result
    assert result["attempts"] == 2
    assert result["conflicts"] and result["conflicts"][0].startswith("ValidationException")
    assert rows_per_day(table) == {CUTOFF: 5, RECENT: 2, TODAY: 1}


def test_retries_are_bounded(catalog, catalog_env):
    table = seed(catalog, "events")
    snapshot = table.current_snapshot().snapshot_id

    def always_conflict(_attempt: int, _table: Table) -> None:
        raise CommitFailedException("simulated lost race")

    payload = run(
        catalog,
        catalog_env,
        settings={"tables": ("events",), "commit_max_attempts": 3},
        before_commit=always_conflict,
    )

    result = by_table(payload)["events"]
    assert payload["ok"] is False
    assert result["status"] == "error" and result["attempts"] == 3 and len(result["conflicts"]) == 3
    assert table.refresh().current_snapshot().snapshot_id == snapshot


@pytest.mark.parametrize("transform", ["none", "month"])
def test_table_not_partitioned_by_day_fails_loudly(catalog, catalog_env, transform):
    table = create_table(catalog, NAMESPACE, "events", transform=transform)
    append_days(table, {OLD: 2, RECENT: 1}, "events")
    snapshot = table.current_snapshot().snapshot_id

    payload = run(catalog, catalog_env, settings={"tables": ("events",)})

    result = by_table(payload)["events"]
    assert payload["ok"] is False
    assert result["status"] == "error" and "day(__ingest_ts)" in result["error"]
    assert table.refresh().current_snapshot().snapshot_id == snapshot


def _add_file_claiming_partition(table: Table, tmp_path: Path, timestamps, day: date, *, with_stats: bool) -> None:
    """Commit a hand-written data file whose partition value is `day` whatever its rows hold."""
    path = tmp_path / f"manual-{day.isoformat()}-{len(timestamps)}.parquet"
    pq.write_table(rows(table.schema().as_arrow(), timestamps, "manual"), path)
    file_path = f"file://{path}"
    stats = data_file_statistics_from_parquet_metadata(
        parquet_metadata=pq.read_metadata(path),
        stats_columns=compute_statistics_plan(table.schema(), table.metadata.properties),
        parquet_column_mapping=parquet_path_to_id_mapping(table.schema()),
    ).to_serialized_dict()
    if not with_stats:
        stats.update(lower_bounds={}, upper_bounds={}, null_value_counts={}, value_counts={}, column_sizes={})
    data_file = DataFile.from_args(
        content=DataFileContent.DATA,
        file_path=file_path,
        file_format=FileFormat.PARQUET,
        partition=Record((day - ttl.EPOCH).days),
        file_size_in_bytes=path.stat().st_size,
        sort_order_id=None,
        spec_id=table.metadata.default_spec_id,
        equality_ids=None,
        key_metadata=None,
        **stats,
    )
    with table.transaction() as tx, tx.update_snapshot().fast_append() as append:
        append.append_data_file(data_file)


def test_file_straddling_the_cutoff_fails_loudly(catalog, catalog_env, tmp_path):
    table = seed(catalog, "events")
    _add_file_claiming_partition(table, tmp_path, [at(DAY_BEFORE_CUTOFF, 12), at(CUTOFF, 1)], DAY_BEFORE_CUTOFF, with_stats=True)
    snapshot = table.refresh().current_snapshot().snapshot_id

    for dry_run in (True, False):
        payload = run(catalog, catalog_env, dry_run=dry_run, settings={"tables": ("events",)})
        result = by_table(payload)["events"]
        assert payload["ok"] is False
        assert result["status"] == "error" and "straddles the cutoff" in result["error"]
    assert table.refresh().current_snapshot().snapshot_id == snapshot


def test_kept_file_holding_expired_rows_fails_loudly(catalog, catalog_env, tmp_path):
    table = seed(catalog, "events")
    _add_file_claiming_partition(table, tmp_path, [at(DAY_BEFORE_CUTOFF, 23), at(CUTOFF, 1)], CUTOFF, with_stats=True)

    result = by_table(run(catalog, catalog_env, settings={"tables": ("events",)}))["events"]

    assert result["status"] == "error" and "straddles the cutoff" in result["error"]


def test_file_without_column_stats_is_refused_not_rewritten(catalog, catalog_env, tmp_path):
    """The public predicate delete cannot prove such a file expired and would rewrite it."""
    table = create_table(catalog, NAMESPACE, "events")
    append_days(table, {RECENT: 1}, "events")
    _add_file_claiming_partition(table, tmp_path, [at(OLD, 3), at(OLD, 4)], OLD, with_stats=False)
    snapshot = table.refresh().current_snapshot().snapshot_id
    files = live_file_paths(table)

    dry = by_table(run(catalog, catalog_env, dry_run=True, settings={"tables": ("events",)}))["events"]
    result = by_table(run(catalog, catalog_env, settings={"tables": ("events",)}))["events"]

    assert dry["status"] == "would_drop" and dry["files"] == 1 and dry["rows"] == 2
    assert result["status"] == "error" and "would rewrite data files" in result["error"]
    assert table.refresh().current_snapshot().snapshot_id == snapshot
    assert live_file_paths(table) == files
    assert rows_per_day(table) == {OLD: 2, RECENT: 1}


def test_summary_check_requires_delete_and_nothing_added():
    plan = ttl.TablePlan(snapshot_id=1, cutoff=CUTOFF)
    plan.partitions[OLD] = ttl.PartitionTotals(OLD, files=2, bytes=100, rows=7)
    ok = {"operation": "delete", "deleted-data-files": "3", "deleted-records": "7", "removed-files-size": "90"}
    assert ttl.metadata_only_problems(ok, plan) == []
    assert ttl.metadata_only_problems({**ok, "operation": "overwrite"}, plan)
    assert ttl.metadata_only_problems({**ok, "added-data-files": "1"}, plan)
    assert ttl.metadata_only_problems({**ok, "deleted-records": "6"}, plan)
    plan.files = [object(), object()]  # type: ignore[list-item]
    assert ttl.plan_differences(ok, plan) == ["deleted-data-files=3, planned 2", "removed-files-size=90, planned 100"]


def test_manifest_cache_avoids_duplicate_avro_reads_and_restores_io(catalog, catalog_env):
    """plan_expired reads each manifest once; _commit_drop reuses cached .avro bytes instead of re-reading."""
    table = create_table(catalog, NAMESPACE, "events")
    # Separate appends create distinct manifests (one per day).
    for day, count in ((OLD, 2), (DAY_BEFORE_CUTOFF, 3), (CUTOFF, 4), (RECENT, 2), (TODAY, 1)):
        append_days(table, {day: count}, "events")

    avro_reads: list[str] = []
    loaded_tables: list[Table] = []
    real_load = catalog.load_table

    class _CountingCatalog:
        def load_namespace_properties(self, ns):
            return catalog.load_namespace_properties(ns)

        def load_table(self, identifier):
            tbl = real_load(identifier)
            inner_io = tbl.io
            orig_new_input = inner_io.new_input

            def counted_new_input(location: str):
                if location.endswith(".avro"):
                    avro_reads.append(location)
                return orig_new_input(location)

            inner_io.new_input = counted_new_input  # type: ignore[method-assign]
            loaded_tables.append(tbl)
            return tbl

    payload = run(_CountingCatalog(), catalog_env, settings={"tables": ("events",)})
    result = by_table(payload)["events"]

    assert payload["ok"] is True
    assert result["status"] == "dropped"
    assert result["rows"] == 5 and result["files"] == 2
    assert result["manifests"]["total"] >= 5
    # Manifest list + the 2 expired manifests are hit in cache during _commit_drop.
    assert result["manifests"]["cache_hits"] >= 3
    assert result["manifests"]["cache_bytes"] > 0
    assert {"load_ms", "plan_ms", "commit_ms"} == result["timings_ms"].keys()
    assert all(v >= 0 for v in result["timings_ms"].values())
    # Every .avro path read from the underlying FileIO was fetched at most once.
    assert len(avro_reads) == len(set(avro_reads))
    # Table FileIO is restored after the attempt completes.
    assert loaded_tables and not isinstance(loaded_tables[0].io, ttl._CachingAvroFileIO)


def test_manifest_cache_restores_io_on_plan_error(catalog, catalog_env):
    table = create_table(catalog, NAMESPACE, "events", transform="month")
    append_days(table, {OLD: 2, RECENT: 1}, "events")
    loaded: list[Table] = []
    real_load = catalog.load_table

    class _CapturingCatalog:
        def load_namespace_properties(self, ns):
            return catalog.load_namespace_properties(ns)

        def load_table(self, identifier):
            tbl = real_load(identifier)
            loaded.append(tbl)
            return tbl

    payload = run(_CapturingCatalog(), catalog_env, settings={"tables": ("events",)})
    assert payload["ok"] is False
    assert by_table(payload)["events"]["status"] == "error"
    assert loaded and not isinstance(loaded[0].io, ttl._CachingAvroFileIO)


def test_fetch_manifest_entries_runs_concurrently_and_preserves_order():
    barrier = threading.Barrier(2, timeout=5.0)

    class _FakeManifest:
        def __init__(self, label: str) -> None:
            self.label = label

        def fetch_manifest_entry(self, _io, discard_deleted: bool = True):
            assert discard_deleted is True
            barrier.wait()
            return [self.label]

    out = list(ttl._fetch_manifest_entries(object(), [_FakeManifest("first"), _FakeManifest("second")]))  # type: ignore[arg-type,list-item]
    assert out == [["first"], ["second"]]


def test_dry_run_cache_has_no_hits_and_restores_io(catalog, catalog_env):
    seed(catalog, "events")
    loaded: list[Table] = []
    real_load = catalog.load_table

    class _CapturingCatalog:
        def load_namespace_properties(self, ns):
            return catalog.load_namespace_properties(ns)

        def load_table(self, identifier):
            tbl = real_load(identifier)
            loaded.append(tbl)
            return tbl

    payload = run(_CapturingCatalog(), catalog_env, dry_run=True, settings={"tables": ("events",)})
    result = by_table(payload)["events"]

    assert payload["ok"] is True
    assert result["status"] == "would_drop"
    assert result["manifests"]["total"] >= 1
    assert result["manifests"]["cache_hits"] == 0
    assert result["timings_ms"]["commit_ms"] == 0.0
    assert loaded and not isinstance(loaded[0].io, ttl._CachingAvroFileIO)


def test_failed_and_retried_attempt_preserves_commit_timing_and_cache_hits(catalog, catalog_env):
    """A ValidationException retry still accumulates commit_ms and cache_hits from the failed attempt."""
    table = seed(catalog, "events")
    compactor = catalog.load_table((NAMESPACE, "events"))

    def compaction_rewrites_old_partition(attempt: int, _table: Table) -> None:
        if attempt == 1:
            old = compactor.scan(row_filter=f"__ingest_ts < '{at(DAY_BEFORE_CUTOFF).isoformat()}'").to_arrow()
            compactor.overwrite(old, overwrite_filter=f"__ingest_ts < '{at(DAY_BEFORE_CUTOFF).isoformat()}'")

    result = by_table(
        run(catalog, catalog_env, settings={"tables": ("events",)}, before_commit=compaction_rewrites_old_partition)
    )["events"]

    assert result["status"] == "dropped"
    assert result["attempts"] == 2
    # Both attempt 1 (failed commit) and attempt 2 (succeeded commit) hit the cache (>= 2 hits each).
    assert result["manifests"]["cache_hits"] >= 4
    assert result["timings_ms"]["commit_ms"] > 0.0
    assert result["timings_ms"]["plan_ms"] > 0.0


def test_manifest_cache_respects_memory_cap(catalog, catalog_env):
    table = seed(catalog, "events")
    cache = ttl._CachingAvroFileIO(table.io, max_bytes=1)
    manifest_list = table.current_snapshot().manifest_list
    first = cache.new_input(manifest_list)
    with first.open() as f:
        data1 = f.read()
    second = cache.new_input(manifest_list)
    with second.open() as f:
        data2 = f.read()
    assert data1 == data2 and len(data1) > 1
    assert cache.cached_bytes == 0 and cache.hits == 0


def test_parallel_tables_run_concurrently_and_preserve_order(catalog, catalog_env):
    """When catalog_factory is provided, tables run in parallel with independent catalog instances."""
    barrier = threading.Barrier(2, timeout=5.0)
    factory_calls = 0
    factory_lock = threading.Lock()
    seen_catalogs: dict[str, int] = {}

    class _ConcurrentFakeCatalog:
        def __init__(self, tag: int) -> None:
            self.tag = tag

        def load_namespace_properties(self, _ns):
            return {}

        def load_table(self, identifier):
            name = identifier[1]
            seen_catalogs[name] = self.tag
            barrier.wait()  # only passes if both tables are executing at the same time
            raise ttl.NoSuchTableError(name)

    def make_catalog():
        nonlocal factory_calls
        with factory_lock:
            factory_calls += 1
            tag = factory_calls
        return _ConcurrentFakeCatalog(tag)

    payload = ttl.run(
        _ConcurrentFakeCatalog(0),
        settings(catalog_env, tables=("events", "identity_edges")),
        as_of=AS_OF,
        retention_days=RETENTION,
        dry_run=False,
        sleep=lambda _s: None,
        catalog_factory=make_catalog,
    )

    assert payload["ok"] is True
    assert [t["table"] for t in payload["tables"]] == [f"{NAMESPACE}.events", f"{NAMESPACE}.identity_edges"]
    assert [t["status"] for t in payload["tables"]] == ["missing", "missing"]
    assert factory_calls == 1
    assert seen_catalogs == {"events": 0, "identity_edges": 1}


def test_parallel_catalog_factory_failure_falls_back_to_primary_catalog(catalog, catalog_env):
    """A transient failure of the secondary catalog handshake falls back to the primary catalog."""
    seed(catalog, "events")
    seed(catalog, "identity_edges")

    def broken_factory():
        raise RuntimeError("config handshake failed")

    payload = ttl.run(
        catalog,
        settings(catalog_env, tables=("events", "identity_edges")),
        as_of=AS_OF,
        retention_days=RETENTION,
        dry_run=False,
        sleep=lambda _s: None,
        catalog_factory=broken_factory,
    )

    assert payload["ok"] is True
    assert [t["table"] for t in payload["tables"]] == [f"{NAMESPACE}.events", f"{NAMESPACE}.identity_edges"]
    results = by_table(payload)
    assert results["events"]["status"] == "dropped"
    assert results["identity_edges"]["status"] == "dropped"
    assert "timings_ms" in results["identity_edges"] and "manifests" in results["identity_edges"]
