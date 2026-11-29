"""GDPR batch job against a local SQLite catalog (no Cloudflare account)."""

from __future__ import annotations

import json
import os
import signal
from pathlib import Path

import pytest
from gdpr_support import (
    EDGE_CASES,
    EVENT_CASES,
    NAMESPACE,
    NOW,
    OPEN,
    OTHER,
    SHARED,
    SOLE,
    TARGET,
    TARGET_QUEUE,
    TODAY,
    FakeMaintenance,
    event_rows,
    first_edge_owner,
    later,
    queue_doc,
    seed,
    snapshot_ids,
)
from pyiceberg.exceptions import CommitFailedException
from support import all_rows, at, live_file_paths, records

from hapsu_cleanup import gdpr
from hapsu_cleanup.catalog import connect
from hapsu_cleanup.config import CatalogConfig, Settings
from hapsu_cleanup.gdpr_predicate import TOMBSTONE_PREFIX
from hapsu_cleanup.gdpr_queue import QUEUE_KEY, QueueFormatError, parse_queue
from hapsu_cleanup.maintenance import CompactionState
from hapsu_cleanup.store import LocalStore

EVENT_COLUMNS = ("__ingest_ts", "project_id", "event_id", "event_name", "distinct_id", "user_id", "anonymous_id", "received_at")
EDGE_COLUMNS = ("__ingest_ts", "project_id", "from_id", "to_id", "edge_type", "event_id", "received_at")
DELETED_EVENTS = {f"ev-{i:02d}" for i, c in enumerate(EVENT_CASES) if c[7]}
DEFERRED_EVENTS = {f"ev-{i:02d}" for i, c in enumerate(EVENT_CASES) if c[6] >= OPEN and c[1] == "p1" and TARGET in (c[2], c[3])}


@pytest.fixture
def store(tmp_path: Path) -> LocalStore:
    return LocalStore(tmp_path / "gdpr-store")


@pytest.fixture
def fake() -> FakeMaintenance:
    return FakeMaintenance()


@pytest.fixture
def make_ctx(catalog_env, store, fake):
    def _make(hooks: gdpr.Hooks | None = None, **settings_overrides) -> gdpr.GdprContext:
        cfg = CatalogConfig("sql", catalog_env["HAPSU_CATALOG_URI"], catalog_env["HAPSU_CATALOG_WAREHOUSE"])
        settings = Settings(
            **{"catalog": cfg, "namespace": NAMESPACE, "commit_retry_backoff_seconds": 0.0, **settings_overrides}
        )
        return gdpr.GdprContext(
            catalog=connect(cfg),  # a fresh connection per context, like a new container
            settings=settings,
            store=store,
            maintenance=fake,
            compaction_wait_seconds=5,
            compaction_poll_seconds=0,
            sleep=lambda _s: None,
            hooks=hooks or gdpr.Hooks(),
        )

    return _make


@pytest.fixture
def tables(catalog):
    return seed(catalog)


def event_ids(table) -> set[str]:
    return {r[2] for r in all_rows(table, EVENT_COLUMNS)}


def edges_by_event(table) -> dict[str, tuple]:
    return {r[5]: r for r in all_rows(table, EDGE_COLUMNS)}


def warehouse_files(catalog_env) -> set[str]:
    root = Path(catalog_env["HAPSU_CATALOG_WAREHOUSE"].removeprefix("file://"))
    return {str(p) for p in root.rglob("*") if p.is_file()}


def gdpr_data_files(catalog_env) -> set[str]:
    return {p for p in warehouse_files(catalog_env) if "/hapsu-gdpr-" in p}


def run_units(ctx, *, now=NOW, queue=TARGET_QUEUE) -> str:
    planned = gdpr.plan(ctx, queue_file=queue, now=now)
    gdpr.pause(ctx, planned["batch_id"])
    for unit in planned["units"]:
        gdpr.rewrite(ctx, planned["batch_id"], unit)
    return planned["batch_id"]


def test_run_deletes_exactly_the_predicate_rows(tables, make_ctx, fake, catalog_env):
    events, edges = tables["events"], tables["identity_edges"]
    events_before = all_rows(events, EVENT_COLUMNS)
    edges_before = edges_by_event(edges)
    assert first_edge_owner([dict(zip(EDGE_COLUMNS, r, strict=True)) for r in edges_before.values()], "p1", SHARED) == TARGET

    out = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)

    assert out["ok"] is True, out
    assert out["status"] == "finalized"
    # events: exactly the predicate rows in closed partitions are gone; kept rows are untouched
    assert event_ids(events) == {r[2] for r in events_before} - DELETED_EVENTS
    assert all_rows(events, EVENT_COLUMNS) == [r for r in events_before if r[2] not in DELETED_EVENTS]
    # identity_edges: row by row outcome from the case table
    after = edges_by_event(edges)
    for i, case in enumerate(EDGE_CASES):
        key = f"edge-{i:02d}-{case[0]}"
        if case[7] == "keep":
            assert after[key] == edges_before[key], case[0]
        else:
            assert key not in after, case[0]
    stones = [r for r in after.values() if r[3].startswith(TOMBSTONE_PREFIX)]
    assert len(stones) == 1 and stones[0][2] == SHARED and stones[0][5] == stones[0][3]
    # shared device: the standard interpretation must not hand the anon ID to the other user
    owner = first_edge_owner([dict(zip(EDGE_COLUMNS, r, strict=True)) for r in after.values()], "p1", SHARED)
    assert owner is not None and owner.startswith(TOMBSTONE_PREFIX) and owner != OTHER
    # nothing of the target is left in closed partitions of p1
    for r in all_rows(edges, EDGE_COLUMNS):
        if r[1] == "p1":
            assert TARGET not in (r[2], r[3], r[5])

    report = out["report"]
    assert report["tables"]["events"]["rows_deleted"] == len(DELETED_EVENTS)
    assert report["tables"]["identity_edges"]["rows_deleted"] == 4
    assert report["tables"]["identity_edges"]["rows_tombstoned"] == 1
    assert report["tables"]["events"]["bytes_rewritten"] > 0
    assert report["requests"] == [
        {"request_id": "req-1", "anonymous_ids_deleted": 1, "conflicts": [stones[0][3]], "linked_user_ids_skipped": 1}
    ]
    assert report["deferred"] == [
        {"table": "events", "day": OPEN.isoformat(), "matched_rows": 1},
        {"table": "events", "day": TODAY.isoformat(), "matched_rows": 1},
    ]
    assert report["carry_over"] is True
    assert report["peak_memory_mb"] > 0 and report["duration_ms"] > 0
    text = json.dumps(out)
    for identifier in (TARGET, OTHER, SOLE, SHARED):
        assert identifier not in text
    # compaction: paused during the job, restored after, read back
    assert fake.state_of("events") == fake.state_of("identity_edges") == "enabled"
    assert ("set", "events", "disabled") in fake.calls and fake.calls[-1][0] == "get"
    for name in ("events", "identity_edges"):
        record = report["compaction"][name]
        assert record["before"]["state"] == "enabled" and record["after"]["state"] == "enabled" and record["restored"]
    # snapshots are tagged with the batch
    summary = events.refresh().current_snapshot().summary.additional_properties
    assert summary["hapsu.cleanup.job"] == "gdpr" and summary["hapsu.cleanup.gdpr-batch"] == out["batch_id"]
    # every replacement file is referenced by the table; no stray file
    live = live_file_paths(events) | live_file_paths(edges)
    assert {f"file://{p}" for p in gdpr_data_files(catalog_env)} <= live


def test_untouched_files_are_not_rewritten(tables, make_ctx):
    events = tables["events"]
    extra_day = at(OPEN.replace(month=9), 3)
    events.append(records(events, [{"__ingest_ts": extra_day, "project_id": "p1", "distinct_id": OTHER}]))
    untouched = {p for p in live_file_paths(events) if "2026-09" in p or "__ingest_ts_day=2026-09" in p}
    assert untouched

    out = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)

    assert out["ok"] is True
    assert untouched <= live_file_paths(events)


def test_concurrent_append_between_rewrite_and_commit(tables, make_ctx, catalog):
    """Pipelines keeps committing to today's partition between phase 1 and phase 2, and
    once more right before the commit itself (PyIceberg retries that lost race)."""
    pipelines = {n: catalog.load_table((NAMESPACE, n)) for n in ("events", "identity_edges")}

    def append(name: str, tag: str) -> None:
        t = pipelines[name].refresh()
        if name == "events":
            row = {"__ingest_ts": at(TODAY, 9), "project_id": "p1", "event_id": tag, "distinct_id": OTHER}
        else:
            row = {"__ingest_ts": at(TODAY, 9), "project_id": "p1", "from_id": "anon-new", "to_id": OTHER, "event_id": tag}
        t.append(records(t, [row]))

    def during_commit(table_name: str, attempt: int, _table) -> None:
        if attempt == 1:
            append(table_name, f"during-commit-{table_name}")

    ctx = make_ctx(gdpr.Hooks(before_commit=during_commit))
    batch_id = run_units(ctx)
    append("events", "between-phases")  # head moves after phase 1

    events_out = gdpr.commit(ctx, batch_id, "events")
    edges_out = gdpr.commit(ctx, batch_id, "identity_edges")
    final = gdpr.finalize(ctx, batch_id)

    assert final["ok"] is True
    assert events_out["snap_changed"] is True and events_out["head_moved_during_commit"] is True
    assert edges_out["head_moved_during_commit"] is True
    ids = event_ids(tables["events"])
    assert {"between-phases", "during-commit-events"} <= ids
    assert not ids & DELETED_EVENTS
    assert "during-commit-identity_edges" in edges_by_event(tables["identity_edges"])


@pytest.mark.parametrize("where", ["before_commit", "catalog"])
def test_commit_failure_after_files_written_leaves_no_orphans(tables, make_ctx, fake, catalog_env, monkeypatch, where):
    def fail(table_name, attempt, table):
        raise CommitFailedException("injected lost race")

    ctx = make_ctx(gdpr.Hooks(before_commit=fail if where == "before_commit" else None), commit_max_attempts=2)
    files_before = warehouse_files(catalog_env)
    rows_before = all_rows(tables["events"], EVENT_COLUMNS)
    snaps_before = snapshot_ids(tables)
    batch_id = run_units(ctx)
    written = gdpr_data_files(catalog_env)
    assert written, "phase 1 wrote replacement files"
    if where == "catalog":  # fails inside PyIceberg's commit, after it wrote manifests

        def refuse(*_a, **_kw):
            raise CommitFailedException("injected by the catalog")

        monkeypatch.setattr(ctx.catalog, "commit_table", refuse)

    with pytest.raises(gdpr.GdprError, match="commit of events failed"):
        gdpr.commit(ctx, batch_id, "events")

    # the failed table's replacement files are gone; identity_edges' are still prepared
    assert {p for p in gdpr_data_files(catalog_env) if "/events/" in p} == set()
    new_files = warehouse_files(catalog_env) - files_before
    assert new_files == {p for p in written if "/identity_edges/" in p}, "no orphan data or metadata files"
    assert snapshot_ids(tables) == snaps_before
    assert all_rows(tables["events"], EVENT_COLUMNS) == rows_before
    state = gdpr.load_batch(ctx, batch_id).state
    assert all(u["status"] == "pending" for u in state["units"].values() if u["table"] == "events")

    aborted = gdpr.abort(ctx, batch_id)
    assert aborted["ok"] is True and fake.state_of("events") == "enabled"
    assert warehouse_files(catalog_env) - files_before == set()
    monkeypatch.undo()
    resumed = gdpr.run(make_ctx(), now=NOW)  # the batch is still open: run resumes it
    assert resumed["ok"] is True and resumed["batch_id"] == batch_id
    assert not event_ids(tables["events"]) & DELETED_EVENTS


def test_resume_after_kill_between_units(tables, make_ctx, fake):
    first = make_ctx()
    planned = gdpr.plan(first, queue_file=TARGET_QUEUE, now=NOW)
    gdpr.pause(first, planned["batch_id"])
    gdpr.rewrite(first, planned["batch_id"], planned["units"][0])
    # the container dies here; a new one starts from the stored state

    second = make_ctx()
    resumed = gdpr.plan(second, now=later(1))
    assert resumed["status"] == "resumed" and resumed["batch_id"] == planned["batch_id"]
    assert resumed["eligible_through_day"] == planned["eligible_through_day"]  # the plan's clock, not the resume's
    gdpr.pause(second, resumed["batch_id"])
    assert gdpr.load_batch(second, resumed["batch_id"]).state["compaction"]["events"]["before"]["state"] == "enabled"
    again = gdpr.rewrite(second, resumed["batch_id"], planned["units"][0])
    assert again["status"] == "noop"
    for unit in resumed["units"][1:]:
        gdpr.rewrite(second, resumed["batch_id"], unit)
    gdpr.commit(second, resumed["batch_id"], "events")
    gdpr.commit(second, resumed["batch_id"], "identity_edges")
    out = gdpr.finalize(second, resumed["batch_id"])

    assert out["ok"] is True
    assert not event_ids(tables["events"]) & DELETED_EVENTS
    assert out["report"]["tables"]["events"]["rows_deleted"] == len(DELETED_EVENTS)
    assert fake.state_of("events") == "enabled"


def test_kill_after_commit_before_state_saved(tables, make_ctx, store):
    ctx = make_ctx()
    batch_id = run_units(ctx)
    key = f"batches/{batch_id}/state.json"
    saved = store.get(key).data

    gdpr.commit(ctx, batch_id, "events")
    store.put(key, saved)  # the process died before it could record the commit
    rows_after_commit = all_rows(tables["events"], EVENT_COLUMNS)

    again = gdpr.commit(make_ctx(), batch_id, "events")
    assert again["status"] == "noop"
    assert all_rows(tables["events"], EVENT_COLUMNS) == rows_after_commit
    assert gdpr.rewrite(make_ctx(), batch_id, f"events/{OPEN.replace(day=26).isoformat()}")["status"] == "noop"
    gdpr.commit(make_ctx(), batch_id, "identity_edges")
    assert gdpr.finalize(make_ctx(), batch_id)["ok"] is True


def test_rerunning_a_finished_batch_is_a_noop(tables, make_ctx, store):
    out = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=later(4))  # every partition closed: no carry-over
    assert out["ok"] is True and out["report"]["carry_over"] is False
    batch_id = out["batch_id"]
    snaps = snapshot_ids(tables)

    again = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=later(4))

    assert again["ok"] is True and again["status"] == "empty"
    assert snapshot_ids(tables) == snaps
    ctx = make_ctx()
    assert gdpr.finalize(ctx, batch_id)["status"] == "noop"
    assert gdpr.abort(ctx, batch_id)["status"] == "noop"
    assert gdpr.commit(ctx, batch_id, "events")["status"] == "noop"
    unit = next(iter(gdpr.load_batch(ctx, batch_id).state["units"]))
    assert gdpr.rewrite(ctx, batch_id, unit)["status"] == "noop"
    assert snapshot_ids(tables) == snaps
    # identifiers are gone from the finished batch's state; request IDs and counts stay
    state = store.get(f"batches/{batch_id}/state.json").data.decode()
    assert TARGET not in state and SOLE not in state and "req-1" in state


def test_queue_is_claimed_once_and_concurrent_appends_survive(tables, make_ctx, store):
    store.put(QUEUE_KEY, queue_doc(("req-1", "p1", TARGET)))

    class AppendDuringClaim:
        """queue-delete-user appends a request between the job's read and its write."""

        def __init__(self, inner):
            self.inner, self.fired = inner, False

        def __getattr__(self, name):
            return getattr(self.inner, name)

        def put(self, key, data, **kw):
            if key == QUEUE_KEY and kw.get("if_match") and not self.fired:
                self.fired = True
                current = self.inner.get(QUEUE_KEY)
                doc = json.loads(current.data)
                doc["requests"].append(json.loads(queue_doc(("req-2", "p1", OTHER)))["requests"][0])
                self.inner.put(QUEUE_KEY, json.dumps(doc).encode(), if_match=current.etag)
            return self.inner.put(key, data, **kw)

    ctx = make_ctx()
    ctx.store = AppendDuringClaim(store)
    planned = gdpr.plan(ctx, now=NOW)

    assert planned["requests"] == 1
    remaining = parse_queue(store.get(QUEUE_KEY).data)
    assert [r.request_id for r in remaining] == ["req-2"]  # claimed one gone, new one kept
    assert gdpr.plan(make_ctx(), now=NOW)["status"] == "resumed"  # one open batch at a time


def test_malformed_queue_claims_nothing(tables, make_ctx, store):
    store.put(QUEUE_KEY, b'{"format": "hapsu-gdpr-queue", "version": 1, "requests": [{"request_id": "r"}]}')
    with pytest.raises(QueueFormatError):
        gdpr.plan(make_ctx(), now=NOW)
    assert store.get("index.json") is None
    assert store.get(QUEUE_KEY) is not None


def test_carry_over_finishes_deferred_partitions_next_batch(tables, make_ctx, store):
    events = tables["events"]
    late = at(OPEN, 20)
    events.append(records(events, [{"__ingest_ts": late, "project_id": "p1", "event_id": "late-sole", "distinct_id": SOLE}]))

    first = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)
    assert first["report"]["carry_over"] is True
    assert {"late-sole"} | DEFERRED_EVENTS <= event_ids(events)  # open partitions untouched
    waiting = gdpr.plan(make_ctx(), now=NOW)  # deferred days are not closed yet
    assert waiting["status"] == "empty" and waiting["carry_over_waiting"] == 1

    second = gdpr.run(make_ctx(), now=later(4))  # empty queue; the carried user is planned again

    assert second["ok"] is True, second
    assert second["report"]["requests"][0]["carried_from"] == first["batch_id"]
    assert not event_ids(events) & (DEFERRED_EVENTS | {"late-sole"}), "the SOLE edge was deleted in batch 1"
    assert second["report"]["carry_over"] is False
    index = json.loads(store.get("index.json").data)
    assert index["batches"][0]["carried_by"] == second["batch_id"] and index["open_batch"] is None
    assert TARGET not in store.get(f"batches/{first['batch_id']}/state.json").data.decode()
    assert gdpr.run(make_ctx(), now=later(5))["status"] == "empty"


FAILURES = ["rewrite", "commit", "finalize", "keyboard", "sigterm", "pause_wait"]


@pytest.mark.parametrize("failure", FAILURES)
def test_compaction_restored_on_every_exit_path(tables, make_ctx, fake, monkeypatch, failure, catalog_env):
    hooks = gdpr.Hooks()
    rows_before = all_rows(tables["events"], EVENT_COLUMNS)
    ctx = make_ctx(hooks)
    if failure == "rewrite":
        monkeypatch.setattr(gdpr, "_write_replacement", lambda *_a: (_ for _ in ()).throw(OSError("R2 write failed")))
    elif failure == "commit":
        hooks.before_commit = lambda *_a: (_ for _ in ()).throw(RuntimeError("connection reset"))
    elif failure == "finalize":
        monkeypatch.setattr(gdpr, "build_report", lambda *_a: (_ for _ in ()).throw(RuntimeError("report failed")))
    elif failure == "keyboard":
        hooks.after_unit = lambda action, unit: (_ for _ in ()).throw(KeyboardInterrupt())
    elif failure == "sigterm":
        hooks.after_unit = lambda action, unit: os.kill(os.getpid(), signal.SIGTERM)
    elif failure == "pause_wait":
        fake.running_polls = -1  # a compaction run that never finishes
        ctx.compaction_wait_seconds = 0

    out = gdpr.run(ctx, queue_file=TARGET_QUEUE, now=NOW)

    assert out["ok"] is False
    touched = ("events",) if failure == "pause_wait" else ("events", "identity_edges")  # pausing events failed
    assert {t: fake.state_of(t) for t in fake.states} == dict.fromkeys(touched, "enabled")
    last_set = {t: s for _op, t, s in (c for c in fake.calls if c[0] == "set")}
    assert last_set == dict.fromkeys(touched, "enabled")
    state = gdpr.load_batch(make_ctx(), out["batch_id"]).state
    assert all(r["restored"] for r in state["compaction"].values())
    if failure != "finalize":
        assert all_rows(tables["events"], EVENT_COLUMNS) == rows_before
        assert gdpr_data_files(catalog_env) == set()
    if failure in ("keyboard", "sigterm"):
        assert out["error"] == "interrupted by signal"


def test_restore_leaves_a_table_that_was_disabled_disabled(tables, make_ctx, fake):
    fake.states["events"] = CompactionState("disabled", "128", "disabled")

    out = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)

    assert out["ok"] is True
    assert fake.state_of("events") == "disabled" and fake.state_of("identity_edges") == "enabled"
    assert ("set", "events", "enabled") not in fake.calls


def test_pause_waits_for_a_running_compaction(tables, make_ctx, fake):
    fake.running_polls = 2
    ctx = make_ctx()
    planned = gdpr.plan(ctx, queue_file=TARGET_QUEUE, now=NOW)
    out = gdpr.pause(ctx, planned["batch_id"])
    assert out["compaction"]["events"]["paused"]["next_eligible_reason"] == "disabled"
    assert sum(1 for c in fake.calls if c == ("get", "events")) >= 4


def test_restore_failure_is_reported_and_abort_retries_it(tables, make_ctx, fake):
    fake.fail_on = {"set-enabled"}
    out = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)
    assert out["ok"] is False and "compaction was not restored" in out["error"]
    assert fake.state_of("events") == "disabled"

    fake.fail_on = set()
    aborted = gdpr.abort(make_ctx(), out["batch_id"])
    assert aborted["ok"] is True and fake.state_of("events") == fake.state_of("identity_edges") == "enabled"
    assert gdpr.abort(make_ctx(), out["batch_id"])["ok"] is True  # idempotent


def store_files_containing(store: LocalStore, *values: str) -> dict[str, list[str]]:
    """Every object under the job's prefix that contains any of `values`."""
    hits: dict[str, list[str]] = {}
    for path in store.root.rglob("*"):
        if path.is_file():
            text = path.read_bytes().decode("utf-8", "replace")
            found = [v for v in values if v in text]
            if found:
                hits[str(path.relative_to(store.root))] = found
    return hits


IDENTIFIERS = (TARGET, SOLE, SHARED)


def test_crash_between_index_and_state_write_leaves_no_state_and_heals(tables, make_ctx, store):
    store.put(QUEUE_KEY, TARGET_QUEUE)

    class DiesWritingState:
        def __init__(self, inner):
            self.inner = inner

        def __getattr__(self, name):
            return getattr(self.inner, name)

        def put(self, key, data, **kw):
            if key.endswith("/state.json"):
                raise KeyboardInterrupt("container killed")
            return self.inner.put(key, data, **kw)

    ctx = make_ctx()
    ctx.store = DiesWritingState(store)
    with pytest.raises(KeyboardInterrupt):
        gdpr.plan(ctx, now=NOW)

    # the index points at a batch, no state object exists, and nothing left the queue
    index = json.loads(store.get("index.json").data)
    assert index["open_batch"] is not None
    assert not list(store.root.glob("batches/*/state.json"))
    assert [r.request_id for r in parse_queue(store.get(QUEUE_KEY).data)] == ["req-1"]
    assert set(store_files_containing(store, *IDENTIFIERS)) == {QUEUE_KEY}

    young = make_ctx()  # within the grace period it may be a plan still running: do not touch
    with pytest.raises(gdpr.GdprError, match="being planned by another run"):
        gdpr.plan(young, now=NOW)

    healed = make_ctx()
    healed.planning_grace_seconds = 0
    planned = gdpr.plan(healed, now=NOW)
    assert planned["status"] == "planned" and planned["batch_id"] != index["open_batch"]
    index = json.loads(store.get("index.json").data)
    assert [b["batch_id"] for b in index["batches"]] == [planned["batch_id"]]
    assert parse_queue(store.get(QUEUE_KEY).data) == []


def test_no_identifier_under_the_prefix_after_a_fully_processed_batch(tables, make_ctx, store):
    store.put(QUEUE_KEY, TARGET_QUEUE)  # through the store queue, as in production

    out = gdpr.run(make_ctx(), now=later(4))  # every partition closed: nothing deferred

    assert out["ok"] is True and out["report"]["carry_over"] is False
    assert store_files_containing(store, *IDENTIFIERS) == {}
    assert parse_queue(store.get(QUEUE_KEY).data) == []


def test_carry_over_keeps_identifiers_only_until_the_next_batch_and_only_once(tables, make_ctx, store):
    events = tables["events"]
    first = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)
    assert first["report"]["carry_over"] is True
    # retained while carry-over is pending, and only in the first batch's state
    assert set(store_files_containing(store, *IDENTIFIERS)) == {f"batches/{first['batch_id']}/state.json"}

    # the app keeps sending after the deletion: a row lands in a partition still open next time
    reingest_day = later(3).date()
    events.append(records(events, [{"__ingest_ts": at(reingest_day, 8), "project_id": "p1",
                                    "event_id": "reingested", "distinct_id": TARGET}]))  # fmt: skip
    second = gdpr.run(make_ctx(), now=later(4))

    assert second["ok"] is True, second
    assert second["report"]["carry_over"] is False  # a carried user is not carried twice
    assert second["report"]["reingested_after_deletion"] == [
        {"table": "events", "day": reingest_day.isoformat(), "matched_rows": 1}
    ]
    assert store_files_containing(store, *IDENTIFIERS) == {}
    assert gdpr.run(make_ctx(), now=later(20))["status"] == "empty"


def test_rewrite_refuses_without_pause(tables, make_ctx):
    ctx = make_ctx()
    planned = gdpr.plan(ctx, queue_file=TARGET_QUEUE, now=NOW)
    with pytest.raises(gdpr.GdprError, match="run pause"):
        gdpr.rewrite(ctx, planned["batch_id"], planned["units"][0])


def test_no_compaction_control_refuses(tables, make_ctx):
    ctx = make_ctx()
    ctx.maintenance = None
    out = gdpr.run(ctx, queue_file=TARGET_QUEUE, now=NOW)
    assert out["ok"] is False and "no compaction control" in out["error"]
    assert not event_ids(tables["events"]) & set() and len(event_ids(tables["events"])) == len(EVENT_CASES)


def test_closed_partition_rule():
    assert gdpr.eligible_through(NOW).isoformat() == "2026-11-26"
    # a day is eligible when it ended at least 48 hours ago
    from datetime import UTC, datetime

    assert gdpr.eligible_through(datetime(2026, 11, 29, 0, 0, tzinfo=UTC)).isoformat() == "2026-11-26"
    assert gdpr.eligible_through(datetime(2026, 11, 28, 23, 59, tzinfo=UTC)).isoformat() == "2026-11-25"


def test_event_rows_helper_matches_cases(tables):
    assert len(event_rows(tables["events"])) == len(EVENT_CASES)
