# spec: 6.7.requirements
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
    OLD,
    OLD2,
    OPEN,
    OTHER,
    SHARED,
    SOLE,
    TARGET,
    TARGET_QUEUE,
    TODAY,
    event_rows,
    first_edge_owner,
    later,
    queue_doc,
    snapshot_ids,
)
from pyiceberg.exceptions import CommitFailedException
from support import all_rows, at, live_file_paths, records

from hapsu_jobs import gdpr, gdpr_iceberg
from hapsu_jobs.gdpr_lease import LeaseHeld
from hapsu_jobs.gdpr_predicate import TOMBSTONE_PREFIX
from hapsu_jobs.gdpr_queue import QUEUE_KEY, QueueFormatError, parse_queue
from hapsu_jobs.maintenance import CompactionState
from hapsu_jobs.store import LocalStore

EVENT_COLUMNS = ("__ingest_ts", "project_id", "event_id", "event_name", "distinct_id", "user_id", "anonymous_id", "received_at")
EDGE_COLUMNS = ("__ingest_ts", "project_id", "from_id", "to_id", "edge_type", "event_id", "received_at")
DELETED_EVENTS = {f"ev-{i:02d}" for i, c in enumerate(EVENT_CASES) if c[7]}
DEFERRED_EVENTS = {f"ev-{i:02d}" for i, c in enumerate(EVENT_CASES) if c[6] >= OPEN and c[1] == "p1" and TARGET in (c[2], c[3])}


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
    assert summary["hapsu.jobs.job"] == "gdpr" and summary["hapsu.jobs.gdpr-batch"] == out["batch_id"]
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


def test_crash_between_index_and_state_write_leaves_no_state_and_heals(tables, make_ctx, store, clock):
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

    # while the dead plan's lease is live, it may be a plan still running: another run refuses
    with pytest.raises(LeaseHeld):
        gdpr.plan(make_ctx(owner="wf-instance-b"), now=NOW)
    assert json.loads(store.get("index.json").data)["open_batch"] == index["open_batch"]

    clock.advance(gdpr.DEFAULT_LEASE_SECONDS + 60)  # the dead plan's lease expires
    healed = make_ctx(owner="wf-instance-b")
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


# ---------------------------------------------------------------- cleanup scaling, S3 markers, overhead fixes


def _seed_many_closed_days(catalog, count: int) -> dict[str, object]:
    """Create events + identity_edges with `count` closed days (one append/manifest per day),
    half matching TARGET and half skipped (only OTHER)."""
    from datetime import date, timedelta
    from support import create_table

    events = create_table(catalog, NAMESPACE, "events")
    edges = create_table(catalog, NAMESPACE, "identity_edges")
    base = date(2026, 9, 1)
    for i in range(count):
        day = base + timedelta(days=i)
        rows = [{"__ingest_ts": at(day, 10), "project_id": "p1", "event_id": f"keep-{i}", "distinct_id": OTHER}]
        if i % 2 == 0:
            rows.append({"__ingest_ts": at(day, 11), "project_id": "p1", "event_id": f"del-{i}", "distinct_id": TARGET, "user_id": TARGET})
        events.append(records(events, rows))
    edges.append(records(edges, [{"__ingest_ts": at(base, 1), "received_at": at(base, 1), "occurred_at": at(base, 1),
                                  "project_id": "p1", "from_id": SOLE, "to_id": TARGET, "edge_type": "identify", "event_id": "e0"}]))
    return {"events": events, "identity_edges": edges}


def _count_commit_reads(tmp_path: Path, day_count: int) -> tuple[int, int, int]:
    """Run plan/pause/rewrite + inject stray earlier-gen intended_paths on every partition,
    then measure (load_table_calls, live_files_by_day_calls, manifest_fetches) during commit."""
    from gdpr_support import OWNER, FakeClock, FakeMaintenance
    from pyiceberg.catalog.sql import SqlCatalog
    from pyiceberg.manifest import ManifestFile
    from hapsu_jobs.catalog import connect
    from hapsu_jobs.config import CatalogConfig, Settings

    warehouse = tmp_path / f"wh-{day_count}"
    warehouse.mkdir()
    uri = f"sqlite:///{tmp_path / f'cat-{day_count}.db'}"
    wh_uri = f"file://{warehouse}"
    cat = SqlCatalog("hapsu", uri=uri, warehouse=wh_uri)
    cat.create_namespace(NAMESPACE)
    seeded = _seed_many_closed_days(cat, day_count)
    store = LocalStore(tmp_path / f"store-{day_count}", clock=FakeClock())
    cfg = CatalogConfig("sql", uri, wh_uri)
    settings = Settings(catalog=cfg, namespace=NAMESPACE, commit_retry_backoff_seconds=0.0)
    ctx = gdpr.GdprContext(
        catalog=connect(cfg),
        settings=settings,
        store=store,
        maintenance=FakeMaintenance(),
        compaction_wait_seconds=5,
        compaction_poll_seconds=0,
        sleep=lambda _s: None,
        owner=OWNER,
    )
    batch_id = run_units(ctx)

    # Give EVERY unit (both prepared and skipped) a stray earlier-generation intended path
    # and write an actual orphan file for half of them so post-commit cleanup must run.
    batch = gdpr.load_batch(ctx, batch_id)
    strays: list[Path] = []
    tbl_loc = seeded["events"].location().removeprefix("file://").rstrip("/")
    for idx, u in enumerate(batch.units_of("events")):
        stray_path = f"{tbl_loc}/data/hapsu-gdpr-{batch_id}/{u['day']}/g0-00000.parquet"
        u["intended_paths"] = sorted(set(u.get("intended_paths", [])) | {f"file://{stray_path}"})
        if idx % 2 == 0:
            p = Path(stray_path)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"orphan-from-earlier-gen")
            strays.append(p)
    gdpr.save_batch(ctx, batch)

    counts = {"load_table": 0, "live_files_by_day": 0, "manifest_fetches": 0}
    orig_load = ctx.catalog.load_table
    orig_live = gdpr.live_files_by_day
    orig_fetch = ManifestFile.fetch_manifest_entry

    def counted_load(*a, **kw):
        counts["load_table"] += 1
        return orig_load(*a, **kw)

    def counted_live(*a, **kw):
        counts["live_files_by_day"] += 1
        return orig_live(*a, **kw)

    def counted_fetch(self, *a, **kw):
        counts["manifest_fetches"] += 1
        return orig_fetch(self, *a, **kw)

    ctx.catalog.load_table = counted_load  # type: ignore[method-assign]
    gdpr.live_files_by_day = counted_live  # type: ignore[assignment]
    gdpr_iceberg.live_files_by_day = counted_live
    ManifestFile.fetch_manifest_entry = counted_fetch  # type: ignore[method-assign]
    try:
        out = gdpr.commit(ctx, batch_id, "events")
    finally:
        gdpr.live_files_by_day = orig_live  # type: ignore[assignment]
        gdpr_iceberg.live_files_by_day = orig_live
        ManifestFile.fetch_manifest_entry = orig_fetch  # type: ignore[method-assign]

    assert out["status"] == "committed"
    # All stray orphan files were deleted; all committed replacements remain live and present.
    assert all(not p.exists() for p in strays)
    live = live_file_paths(seeded["events"])
    assert all(Path(p.removeprefix("file://")).exists() for p in live)
    assert not any(ev.startswith("del-") for ev in event_ids(seeded["events"]))
    return counts["load_table"], counts["live_files_by_day"], counts["manifest_fetches"]


def test_commit_cleanup_reads_table_and_manifests_once_regardless_of_partition_count(tmp_path):
    """Issue 1: post-commit cleanup must not reload the table or re-read manifests per partition."""
    loads_small, live_small, fetches_small = _count_commit_reads(tmp_path, day_count=2)
    loads_many, live_many, fetches_many = _count_commit_reads(tmp_path, day_count=10)

    # Constant O(1) independent of partition count:
    # 1 initial load (reused by attempt 1) + 1 internal SqlCatalog.commit_table load + 1 batched cleanup refresh.
    assert loads_small == loads_many == 3
    assert live_small == live_many == 2
    # Each day adds 1 manifest; previously fetches grew quadratically (O(days * manifests)).
    # With O(1) passes, fetches scale only linearly with manifest count (not with days * manifests).
    assert fetches_many < fetches_small * 6


def test_abort_discard_reads_table_and_manifests_once_regardless_of_partition_count(tmp_path):
    """Issue 1: _discard_uncommitted in abort also batches cleanup to O(1) table/manifest reads."""
    from gdpr_support import OWNER, FakeClock, FakeMaintenance
    from pyiceberg.catalog.sql import SqlCatalog
    from hapsu_jobs.catalog import connect
    from hapsu_jobs.config import CatalogConfig, Settings

    def measure_abort(day_count: int) -> tuple[int, int]:
        warehouse = tmp_path / f"abort-wh-{day_count}"
        warehouse.mkdir()
        uri = f"sqlite:///{tmp_path / f'abort-cat-{day_count}.db'}"
        wh_uri = f"file://{warehouse}"
        cat = SqlCatalog("hapsu", uri=uri, warehouse=wh_uri)
        cat.create_namespace(NAMESPACE)
        _seed_many_closed_days(cat, day_count)
        store = LocalStore(tmp_path / f"abort-store-{day_count}", clock=FakeClock())
        fake = FakeMaintenance()
        cfg = CatalogConfig("sql", uri, wh_uri)
        settings = Settings(catalog=cfg, namespace=NAMESPACE, commit_retry_backoff_seconds=0.0)
        ctx = gdpr.GdprContext(
            catalog=connect(cfg),
            settings=settings,
            store=store,
            maintenance=fake,
            compaction_wait_seconds=5,
            compaction_poll_seconds=0,
            sleep=lambda _s: None,
            owner=OWNER,
        )
        batch_id = run_units(ctx)
        counts = {"load_table": 0, "live_files_by_day": 0}
        orig_load = ctx.catalog.load_table
        orig_live = gdpr.live_files_by_day

        def counted_load(*a, **kw):
            counts["load_table"] += 1
            return orig_load(*a, **kw)

        def counted_live(*a, **kw):
            counts["live_files_by_day"] += 1
            return orig_live(*a, **kw)

        ctx.catalog.load_table = counted_load  # type: ignore[method-assign]
        gdpr.live_files_by_day = counted_live  # type: ignore[assignment]
        try:
            out = gdpr.abort(ctx, batch_id)
        finally:
            gdpr.live_files_by_day = orig_live  # type: ignore[assignment]
        assert out["ok"] is True
        assert fake.state_of("events") == fake.state_of("identity_edges") == "enabled"
        assert {str(p) for p in warehouse.rglob("*") if p.is_file() and "/hapsu-gdpr-" in str(p)} == set()
        return counts["load_table"], counts["live_files_by_day"]

    loads_2, live_2 = measure_abort(2)
    loads_10, live_10 = measure_abort(10)
    assert loads_2 == loads_10
    assert live_2 == live_10


def test_stale_prepare_cleanup_batches_across_multiple_stale_units(tmp_path):
    """Issue 1: StalePrepare deletes all stale units' files with one table refresh, not per unit."""
    from datetime import date, timedelta
    from gdpr_support import OWNER, FakeClock, FakeMaintenance
    from pyiceberg.catalog.sql import SqlCatalog
    from hapsu_jobs.catalog import connect
    from hapsu_jobs.config import CatalogConfig, Settings

    warehouse = tmp_path / "stale-wh"
    warehouse.mkdir()
    uri = f"sqlite:///{tmp_path / 'stale-cat.db'}"
    wh_uri = f"file://{warehouse}"
    cat = SqlCatalog("hapsu", uri=uri, warehouse=wh_uri)
    cat.create_namespace(NAMESPACE)
    seeded = _seed_many_closed_days(cat, 6)  # days 0, 2, 4 match TARGET -> 3 prepared units
    store = LocalStore(tmp_path / "stale-store", clock=FakeClock())
    cfg = CatalogConfig("sql", uri, wh_uri)
    settings = Settings(catalog=cfg, namespace=NAMESPACE, commit_retry_backoff_seconds=0.0)
    ctx = gdpr.GdprContext(
        catalog=connect(cfg),
        settings=settings,
        store=store,
        maintenance=FakeMaintenance(),
        compaction_wait_seconds=5,
        compaction_poll_seconds=0,
        sleep=lambda _s: None,
        owner=OWNER,
    )
    batch_id = run_units(ctx)

    # Make all 3 prepared partitions stale before commit.
    base = date(2026, 9, 1)
    ev = seeded["events"]
    for i in (0, 2, 4):
        ev.append(records(ev, [{"__ingest_ts": at(base + timedelta(days=i), 22), "project_id": "p1",
                                "event_id": f"late-{i}", "distinct_id": OTHER}]))

    delete_calls = {"n": 0}
    orig_delete = gdpr._delete_paths

    def counted_delete(*a, **kw):
        delete_calls["n"] += 1
        return orig_delete(*a, **kw)

    gdpr._delete_paths = counted_delete  # type: ignore[assignment]
    try:
        with pytest.raises(gdpr.StalePrepare) as exc:
            gdpr.commit(ctx, batch_id, "events")
    finally:
        gdpr._delete_paths = orig_delete  # type: ignore[assignment]

    assert len(exc.value.units) == 3
    assert delete_calls["n"] == 1
    assert {str(p) for p in warehouse.rglob("*") if p.is_file() and "/events/" in str(p) and "/hapsu-gdpr-" in str(p)} == set()


def test_post_commit_cleanup_safety_refuses_live_files_and_restores_compaction_on_error(tables, make_ctx, fake, catalog_env, monkeypatch):
    """Issue 1 safety: _delete_paths never deletes live files; failure in post-commit cleanup still restores compaction."""
    ctx = make_ctx()
    batch_id = run_units(ctx)
    gdpr.commit(ctx, batch_id, "events")

    # Attempting to delete a live file from events must be refused outright without deleting anything.
    live_before = live_file_paths(tables["events"])
    one_live = next(p for p in live_before if "/hapsu-gdpr-" in p)
    with gdpr._leased(ctx, "continue", batch_id):
        with pytest.raises(gdpr.GdprError, match="refusing to delete"):
            gdpr._delete_paths(ctx, tables["events"], [one_live])
    assert Path(one_live.removeprefix("file://")).exists()

    # If post-commit cleanup fails inside gdpr.run, compaction is still restored to enabled.
    gdpr.abort(ctx, batch_id)
    assert fake.state_of("events") == fake.state_of("identity_edges") == "enabled"

    orig_delete = gdpr._delete_paths
    calls = {"commit_cleanup": False}

    def fail_on_cleanup(c, tbl, paths):
        if tbl is not None and paths and c.store.get(f"batches/{batch_id}/state.json") is not None:
            st = gdpr.load_batch(c, batch_id).state
            if "identity_edges" in st.get("commits", {}):
                calls["commit_cleanup"] = True
                raise RuntimeError("injected post-commit cleanup failure")
        return orig_delete(c, tbl, paths)

    # Plant an unreferenced path on identity_edges so post-commit cleanup actually invokes _delete_paths.
    batch = gdpr.load_batch(ctx, batch_id)
    ed_unit = batch.units_of("identity_edges")[0]
    ed_unit["intended_paths"] = [f"{tables['identity_edges'].location().rstrip('/')}/data/hapsu-gdpr-{batch_id}/{ed_unit['day']}/g0-00000.parquet"]
    gdpr.save_batch(ctx, batch)

    monkeypatch.setattr(gdpr, "_delete_paths", fail_on_cleanup)
    out = gdpr.run(make_ctx(), now=NOW)
    assert calls["commit_cleanup"] is True
    assert out["ok"] is False
    assert fake.state_of("events") == fake.state_of("identity_edges") == "enabled"
    assert all(Path(p.removeprefix("file://")).exists() for p in live_file_paths(tables["events"]))


def test_delete_paths_on_s3_leaves_no_directory_markers_and_keeps_live_siblings(make_ctx, monkeypatch):
    """Issue 2: deleting S3 replacement files via _delete_paths leaves no 0-byte directory markers,
    preserves live sibling files in the same day prefix, and refuses to delete live files."""
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from types import SimpleNamespace
    from pyiceberg.io.pyarrow import PyArrowFileIO

    objects: dict[str, bytes] = {}
    requests_log: list[tuple[str, str, str | None]] = []

    class MockS3(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_HEAD(self):
            requests_log.append(("HEAD", self.path, self.headers.get("x-amz-security-token")))
            if self.path in objects:
                self.send_response(200)
                self.send_header("Content-Length", str(len(objects[self.path])))
                self.end_headers()
            else:
                self.send_response(404)
                self.end_headers()

        def do_PUT(self):
            n = int(self.headers.get("Content-Length", 0))
            data = self.rfile.read(n) if n else b""
            requests_log.append(("PUT", self.path, self.headers.get("x-amz-security-token")))
            objects[self.path] = data
            self.send_response(200)
            self.send_header("ETag", '"e1"')
            self.end_headers()

        def do_DELETE(self):
            requests_log.append(("DELETE", self.path, self.headers.get("x-amz-security-token")))
            objects.pop(self.path, None)
            self.send_response(204)
            self.end_headers()

    srv = HTTPServer(("127.0.0.1", 0), MockS3)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    try:
        io = PyArrowFileIO(
            properties={
                "s3.endpoint": f"http://127.0.0.1:{port}",
                "s3.access-key-id": "vended-ak",
                "s3.secret-access-key": "vended-sk",
                "s3.session-token": "vended-tok",
                "s3.region": "auto",
            }
        )
        prefix = "/bucket/table/data/hapsu-gdpr-batch1/2026-10-10"
        orphan_uri = f"s3:/{prefix}/g1-00000.parquet"
        missing_uri = f"s3:/{prefix}/g1-00001.parquet"
        sibling_uri = f"s3:/{prefix}/g2-00000.parquet"
        objects[f"{prefix}/g1-00000.parquet"] = b"orphan-parquet"
        objects[f"{prefix}/g2-00000.parquet"] = b"live-parquet"

        fake_table = SimpleNamespace(io=io, refresh=lambda: fake_table)
        monkeypatch.setattr(gdpr_iceberg, "_live_paths", lambda _t: {sibling_uri})

        ctx = make_ctx()
        with gdpr._leased(ctx, "start"):
            removed = gdpr._delete_paths(ctx, fake_table, [orphan_uri, missing_uri])
            assert removed == [orphan_uri]
            # Zero PUTs (no 0-byte directory marker created), only orphan removed, live sibling intact.
            assert [m for m, _p, _t in requests_log if m == "PUT"] == []
            assert list(objects.keys()) == [f"{prefix}/g2-00000.parquet"]
            assert all(tok == "vended-tok" for _m, _p, tok in requests_log)
            # Missing path skipped without sending DELETE.
            assert [p for m, p, _t in requests_log if m == "DELETE"] == [f"{prefix}/g1-00000.parquet"]

            # Live file must be refused without issuing any DELETE.
            requests_log.clear()
            with pytest.raises(gdpr.GdprError, match="refusing to delete"):
                gdpr._delete_paths(ctx, fake_table, [sibling_uri])
            assert [m for m, _p, _t in requests_log if m == "DELETE"] == []
            assert f"{prefix}/g2-00000.parquet" in objects
    finally:
        srv.shutdown()


def test_rewrite_reads_manifests_once_and_prunes_unwritten_current_gen_paths(tables, make_ctx, monkeypatch):
    """Issue 3: rewrite reads manifests once (not twice via _committed_elsewhere + live_files_by_day)
    and prunes its own generation's unwritten paths on clean completion while preserving earlier gens."""
    ctx = make_ctx()
    events = tables["events"]
    extra_day = OPEN.replace(month=10, day=15)  # between OLD (10-01) and OLD2 (11-26), no TARGET rows
    events.append(records(events, [{"__ingest_ts": at(extra_day, 10), "project_id": "p1", "distinct_id": OTHER}]))

    planned = gdpr.plan(ctx, queue_file=TARGET_QUEUE, now=NOW)
    batch_id = planned["batch_id"]
    gdpr.pause(ctx, batch_id)
    # Run the first matching unit first so `intended_paths` is already populated on the table
    # (previously this forced _committed_elsewhere to run an extra live_files_by_day scan on every later unit).
    first_unit = f"events/{OLD.isoformat()}"
    assert gdpr.rewrite(ctx, batch_id, first_unit)["status"] == "prepared"

    # Also plant an earlier-generation path on the skipped unit to verify it is preserved.
    skipped_unit = f"events/{extra_day.isoformat()}"
    batch = gdpr.load_batch(ctx, batch_id)
    earlier_gen = f"{events.location().rstrip('/')}/data/hapsu-gdpr-{batch_id}/{extra_day.isoformat()}/g0-00000.parquet"
    batch.state["units"][skipped_unit]["intended_paths"] = [earlier_gen]
    gdpr.save_batch(ctx, batch)

    calls = {"live_files_by_day": 0}
    orig_live = gdpr.live_files_by_day

    def counted_live(table):
        calls["live_files_by_day"] += 1
        return orig_live(table)

    monkeypatch.setattr(gdpr, "live_files_by_day", counted_live)
    monkeypatch.setattr(gdpr_iceberg, "live_files_by_day", counted_live)
    out = gdpr.rewrite(ctx, batch_id, skipped_unit)

    assert out["status"] == "skipped"
    assert calls["live_files_by_day"] == 2  # 1 in rewrite + 1 inside _delete_paths for the planted earlier_gen path
    unit_state = gdpr.load_batch(ctx, batch_id).state["units"][skipped_unit]
    # Unwritten path of the current generation was pruned; earlier_gen remains tracked for late writes.
    assert unit_state["intended_paths"] == [earlier_gen]

    # On a clean unit with no prior intended_paths, live_files_by_day runs exactly ONCE.
    other_unit = f"events/{OLD2.isoformat()}"
    calls["live_files_by_day"] = 0
    assert gdpr.rewrite(ctx, batch_id, other_unit)["status"] == "prepared"
    assert calls["live_files_by_day"] == 1


def test_streaming_rewrite_handles_multi_batch_deletes_tombstones_and_skip_projection(tables, make_ctx, monkeypatch):
    """Streaming rewrite processes files batch-by-batch without calling whole-file read_file,
    coalesces streamed chunks into buffered row groups, projects only predicate columns on
    skipped files, skips Pass 2 when every row is deleted, and preserves exact row columns
    and tombstones across multiple RecordBatches."""
    import pyarrow.parquet as pq

    events = tables["events"]
    edges = tables["identity_edges"]
    day_mixed = OLD.replace(day=5)
    day_all_deleted = OLD.replace(day=6)
    day_skipped = OLD.replace(day=7)

    # Mixed file: 120 rows across multiple streamed batches (chunk size 25 -> 5 batches):
    # batch 0 (0..24): mixed, batch 1 (25..49): 100% deleted, batch 2 (50..74): 0% deleted, rest mixed.
    mixed_rows = []
    for i in range(120):
        is_target = (25 <= i < 50) or (i < 25 and i % 3 == 0) or (i >= 75 and i % 4 == 0)
        mixed_rows.append(
            {
                "__ingest_ts": at(day_mixed, 10, i % 60),
                "project_id": "p1",
                "event_id": f"mix-{i}",
                "event_name": f"ev-name-{i}",
                "distinct_id": TARGET if is_target else OTHER,
                "user_id": TARGET if is_target else OTHER,
                "source_protocol": "posthog" if i % 2 == 0 else "segment",
            }
        )
    events.append(records(events, mixed_rows))
    events.append(
        records(
            events,
            [
                {"__ingest_ts": at(day_all_deleted, 10, i), "project_id": "p1", "event_id": f"del-{i}",
                 "distinct_id": TARGET, "user_id": TARGET}
                for i in range(30)
            ],
        )
    )
    events.append(
        records(
            events,
            [
                {"__ingest_ts": at(day_skipped, 10, i), "project_id": "p1", "event_id": f"keep-{i}",
                 "distinct_id": OTHER, "user_id": OTHER}
                for i in range(30)
            ],
        )
    )

    skipped_paths = {df.file_path for df in gdpr_iceberg.live_files_by_day(events.refresh())[day_skipped]}
    all_deleted_paths = {df.file_path for df in gdpr_iceberg.live_files_by_day(events)[day_all_deleted]}

    # Ensure whole-file read_file is never invoked during rewrite, commit, or finalize.
    def forbid_read_file(*_args, **_kwargs):
        raise AssertionError("whole-file read_file must not be called")

    monkeypatch.setattr(gdpr, "read_file", forbid_read_file)
    monkeypatch.setattr(gdpr_iceberg, "read_file", forbid_read_file)
    monkeypatch.setattr(gdpr_iceberg, "STREAM_BATCH_ROWS", 25)
    monkeypatch.setattr(gdpr_iceberg, "WRITE_ROW_GROUP_ROWS", 45)

    scan_calls: list[tuple[str, str, tuple[str, ...] | None]] = []
    orig_iter = gdpr_iceberg.iter_file_batches

    def tracking_iter(table, data_file, *, selected_fields=None, max_batch_rows=None):
        scan_calls.append((table.name()[-1], data_file.file_path, selected_fields))
        return orig_iter(table, data_file, selected_fields=selected_fields, max_batch_rows=max_batch_rows)

    monkeypatch.setattr(gdpr_iceberg, "iter_file_batches", tracking_iter)

    write_calls: list[str] = []
    orig_write = gdpr._write_replacement

    def tracking_write(ctx_, table, rows, path, source):
        write_calls.append(path)
        return orig_write(ctx_, table, rows, path, source)

    monkeypatch.setattr(gdpr, "_write_replacement", tracking_write)

    out = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)
    assert out["ok"] is True, out

    # Mixed day: exact kept rows and all column values preserved, 0 target rows remain.
    ev_after = events.refresh().scan().to_arrow().to_pylist()
    expected_mixed = {
        r["event_id"]: (r["event_name"], r["distinct_id"], r["user_id"], r["source_protocol"], r["__ingest_ts"])
        for r in mixed_rows
        if r["distinct_id"] != TARGET
    }
    actual_mixed = {
        r["event_id"]: (r["event_name"], r["distinct_id"], r["user_id"], r["source_protocol"], r["__ingest_ts"])
        for r in ev_after
        if r["event_id"].startswith("mix-")
    }
    assert actual_mixed == expected_mixed
    # Row-group buffering: 5 streamed batches (~74 kept rows) coalesced to 2 row groups (threshold 45), not 5.
    mixed_replacement = next(p for p in write_calls if day_mixed.isoformat() in p)
    with events.io.new_input(mixed_replacement).open() as fin:
        assert pq.ParquetFile(fin).num_row_groups == 2
    # All-deleted day: 0 rows remain, no replacement written, and only predicate columns scanned (no Pass 2).
    assert not any(r["event_id"].startswith("del-") for r in ev_after)
    assert not any(day_all_deleted.isoformat() in p for p in write_calls)
    assert [cols for _t, path, cols in scan_calls if path in all_deleted_paths] == [
        ("project_id", "distinct_id", "distinct_id_kind", "user_id")
    ]
    # Skipped day: all 30 kept rows remain, no replacement written, and ONLY predicate columns scanned per file.
    assert sum(1 for r in ev_after if r["event_id"].startswith("keep-")) == 30
    assert not any(day_skipped.isoformat() in p for p in write_calls)
    assert [cols for _t, path, cols in scan_calls if path in skipped_paths] == [
        ("project_id", "distinct_id", "distinct_id_kind", "user_id")
    ]
    # Shared-device tombstone on identity_edges still intact via streaming path.
    ed_after = edges.refresh().scan().to_arrow().to_pylist()
    assert any(r["from_id"] == SHARED and r["to_id"].startswith("hapsu:erased:") for r in ed_after)
    assert any(r["from_id"] == SHARED and r["to_id"] == OTHER for r in ed_after)


def test_streaming_rewrite_mid_stream_lease_loss_and_integrity_guards(tables, make_ctx, monkeypatch):
    """Lease loss between streamed chunks aborts before committing (leaving unit pending and path
    in intended_paths), and both manifest row-count mismatch and pass-1/pass-2 count drift raise."""
    from types import SimpleNamespace

    from hapsu_jobs.gdpr_lease import LeaseLost

    events = tables["events"]
    day_multi = OLD.replace(day=8)
    events.append(
        records(
            events,
            [
                {"__ingest_ts": at(day_multi, 10, i % 60), "project_id": "p1", "event_id": f"ls-{i}",
                 "distinct_id": TARGET if i % 5 == 0 else OTHER, "user_id": TARGET if i % 5 == 0 else OTHER}
                for i in range(60)
            ],
        )
    )
    monkeypatch.setattr(gdpr_iceberg, "STREAM_BATCH_ROWS", 20)

    ctx = make_ctx()
    planned = gdpr.plan(ctx, queue_file=TARGET_QUEUE, now=NOW)
    batch_id = planned["batch_id"]
    gdpr.pause(ctx, batch_id)
    unit_key = f"events/{day_multi.isoformat()}"

    # 1. LeaseLost on the 2nd chunk inside _write_replacement leaves unit pending with intended_paths tracked.
    orig_check = gdpr_iceberg._check
    checks_seen = {"n": 0}

    def fail_on_second_chunk(ctx_):
        checks_seen["n"] += 1
        if checks_seen["n"] == 3:  # 1: before open, 2: chunk 0, 3: chunk 1
            raise LeaseLost("lease expired mid-stream")
        return orig_check(ctx_)

    monkeypatch.setattr(gdpr_iceberg, "_check", fail_on_second_chunk)
    with pytest.raises(LeaseLost, match="mid-stream"):
        gdpr.rewrite(ctx, batch_id, unit_key)
    unit_state = gdpr.load_batch(make_ctx(), batch_id).state["units"][unit_key]
    assert unit_state["status"] == "pending"
    assert not unit_state.get("replacements")
    assert unit_state.get("intended_paths")

    # 2. Pass-1 / Pass-2 count mismatch raises GdprError.
    monkeypatch.setattr(gdpr_iceberg, "_check", orig_check)
    orig_scan = gdpr.scan_file_matches
    monkeypatch.setattr(gdpr, "scan_file_matches", lambda t, tn, df, tgt: (orig_scan(t, tn, df, tgt)[0] + 1, 0))
    with pytest.raises(gdpr.GdprError, match="streamed rewrite counts disagree"):
        gdpr.rewrite(make_ctx(), batch_id, unit_key)

    # 3. Manifest record_count mismatch in iter_file_batches raises GdprError.
    monkeypatch.setattr(gdpr, "scan_file_matches", orig_scan)
    df = gdpr_iceberg.live_files_by_day(events.refresh())[day_multi][0]
    bad_df = SimpleNamespace(
        file_path=df.file_path,
        file_format=df.file_format,
        spec_id=df.spec_id,
        partition=df.partition,
        record_count=df.record_count + 5,
    )
    with pytest.raises(gdpr.GdprError, match="manifest says"):
        list(gdpr_iceberg.iter_file_batches(events, bad_df))


def test_streaming_rewrite_projects_evolved_schema_columns(tables, make_ctx):
    """Files written before a schema evolution (missing newer optional columns) stream cleanly
    and materialize the added column as NULL in the replacement file."""
    from pyiceberg.types import StringType

    events = tables["events"]
    with events.update_schema() as upd:
        upd.add_column("evolved_attr", StringType())

    out = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)
    assert out["ok"] is True, out

    rows = events.refresh().scan().to_arrow().to_pylist()
    assert rows
    assert all("evolved_attr" in r and r["evolved_attr"] is None for r in rows)
    assert not any(
        r["project_id"] == "p1" and r["distinct_id"] == TARGET and r["__ingest_ts"].date() <= OLD2
        for r in rows
    )
    assert any(r["project_id"] == "p2" and r["distinct_id"] == TARGET for r in rows)


@pytest.mark.parametrize("order", [(TARGET, OTHER), (OTHER, TARGET)], ids=["first-then-second", "second-then-first"])
def test_shared_device_erasure_is_order_independent_end_to_end(tables, make_ctx, order):
    """Erasing both owners of SHARED in either order across separate batches preserves SHARED's
    user_id IS NULL events, deletes each user's own rows, and tombstones both shared edges."""
    events, edges = tables["events"], tables["identity_edges"]
    first_user, second_user = order

    out1 = gdpr.run(make_ctx(), queue_file=queue_doc(("req-1", "p1", first_user)), now=later(4))
    assert out1["ok"] is True, out1
    out2 = gdpr.run(make_ctx(), queue_file=queue_doc(("req-2", "p1", second_user)), now=later(11))
    assert out2["ok"] is True, out2

    ev_rows = events.refresh().scan().to_arrow().to_pylist()
    # Shared user_id IS NULL row is preserved regardless of erasure order.
    assert any(
        r["project_id"] == "p1" and r["distinct_id"] == SHARED and r["user_id"] is None for r in ev_rows
    )
    # Neither erased user has any identified or direct events left in p1.
    assert not any(
        r["project_id"] == "p1" and (r["distinct_id"] in (TARGET, OTHER) or r["user_id"] in (TARGET, OTHER))
        for r in ev_rows
    )
    # Both shared edges were rewritten to tombstones; neither erased user ID remains in p1 edges.
    ed_rows = [r for r in edges.refresh().scan().to_arrow().to_pylist() if r["project_id"] == "p1"]
    shared_edges = [r for r in ed_rows if r["from_id"] == SHARED]
    assert len(shared_edges) == 2
    assert all(r["to_id"].startswith(TOMBSTONE_PREFIX) and r["event_id"] == r["to_id"] for r in shared_edges)
    assert not any(r["from_id"] in (TARGET, OTHER) or r["to_id"] in (TARGET, OTHER) for r in ed_rows)
    assert first_edge_owner(ed_rows, "p1", SHARED).startswith(TOMBSTONE_PREFIX)


def test_carry_over_relinked_sole_anon_still_deletes_deferred_rows(tables, make_ctx):
    """A sole anonymous ID resolved in batch 1 stays sticky during carry-over even if a new
    account links that anonymous ID before the open partition closes."""
    events, edges = tables["events"], tables["identity_edges"]
    late = at(OPEN, 20)
    events.append(records(events, [{"__ingest_ts": late, "project_id": "p1", "event_id": "late-sole", "distinct_id": SOLE}]))

    first = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)
    assert first["ok"] is True and first["report"]["carry_over"] is True
    assert "late-sole" in event_ids(events)

    # Before the open partition closes, a new account links the already-deleted SOLE anonymous ID.
    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(TODAY, 15),
                    "received_at": at(TODAY, 15),
                    "occurred_at": at(TODAY, 15),
                    "project_id": "p1",
                    "from_id": SOLE,
                    "to_id": "u-relink-c",
                    "edge_type": "identify",
                    "event_id": "edge-relink-c",
                }
            ],
        )
    )
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(TODAY, 16),
                    "project_id": "p1",
                    "event_id": "c-identified",
                    "distinct_id": "u-relink-c",
                    "user_id": "u-relink-c",
                }
            ],
        )
    )

    second = gdpr.run(make_ctx(), now=later(4))
    assert second["ok"] is True, second
    remaining_ids = event_ids(events)
    assert "late-sole" not in remaining_ids
    assert "c-identified" in remaining_ids
    assert any(
        r["project_id"] == "p1" and r["from_id"] == SOLE and r["to_id"] == "u-relink-c"
        for r in edges.refresh().scan().to_arrow().to_pylist()
    )


@pytest.mark.parametrize("alias_dir", ["forward", "reverse"])
@pytest.mark.parametrize("order", [("u-alias-a", "u-alias-b"), ("u-alias-b", "u-alias-a")], ids=["a-then-b", "b-then-a"])
def test_shared_device_alias_erasure_is_order_independent_end_to_end(tables, make_ctx, alias_dir, order):
    """End-to-end Iceberg rewrite for shared anonymous IDs linked via identify + forward/reverse alias:
    both orders preserve shared NULL events, remove both users' identifiers, and leave two tombstones;
    subsequently targeting the anonymous ID deletes both the NULL event and all tombstones."""
    events, edges = tables["events"], tables["identity_edges"]
    anon = "anon-shared-alias"
    alias_from, alias_to = (anon, "u-alias-b") if alias_dir == "forward" else ("u-alias-b", anon)
    events.append(
        records(
            events,
            [
                {"__ingest_ts": at(OLD, 10), "project_id": "p1", "event_id": "ev-alias-null", "distinct_id": anon},
                {"__ingest_ts": at(OLD, 11), "project_id": "p1", "event_id": "ev-alias-a", "distinct_id": "u-alias-a", "user_id": "u-alias-a"},
                {"__ingest_ts": at(OLD, 12), "project_id": "p1", "event_id": "ev-alias-b", "distinct_id": "u-alias-b", "user_id": "u-alias-b"},
            ],
        )
    )
    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(OLD, 10),
                    "received_at": at(OLD, 10),
                    "occurred_at": at(OLD, 10),
                    "project_id": "p1",
                    "from_id": anon,
                    "to_id": "u-alias-a",
                    "edge_type": "identify",
                    "event_id": "edge-alias-a",
                },
                {
                    "__ingest_ts": at(OLD, 11),
                    "received_at": at(OLD, 11),
                    "occurred_at": at(OLD, 11),
                    "project_id": "p1",
                    "from_id": alias_from,
                    "to_id": alias_to,
                    "edge_type": "alias",
                    "event_id": "edge-alias-b",
                },
            ],
        )
    )

    first_user, second_user = order
    out1 = gdpr.run(make_ctx(), queue_file=queue_doc(("req-1", "p1", first_user)), now=later(4))
    assert out1["ok"] is True, out1
    assert out1["report"]["tables"]["identity_edges"]["rows_tombstoned"] == 1
    out2 = gdpr.run(make_ctx(), queue_file=queue_doc(("req-2", "p1", second_user)), now=later(11))
    assert out2["ok"] is True, out2
    assert out2["report"]["tables"]["identity_edges"]["rows_tombstoned"] == 1

    ev_ids = event_ids(events)
    assert "ev-alias-null" in ev_ids
    assert "ev-alias-a" not in ev_ids and "ev-alias-b" not in ev_ids

    ed_rows = [r for r in edges.refresh().scan().to_arrow().to_pylist() if r["project_id"] == "p1"]
    touching = [r for r in ed_rows if r["from_id"] == anon or r["to_id"] == anon]
    assert len(touching) == 2
    assert not any(
        r["from_id"] in ("u-alias-a", "u-alias-b")
        or r["to_id"] in ("u-alias-a", "u-alias-b")
        or r["event_id"] in ("edge-alias-a", "edge-alias-b")
        for r in ed_rows
    )
    by_type = {r["edge_type"]: r for r in touching}
    assert by_type["identify"]["from_id"] == anon
    assert by_type["identify"]["to_id"].startswith(TOMBSTONE_PREFIX)
    assert by_type["identify"]["event_id"] == by_type["identify"]["to_id"]
    if alias_dir == "forward":
        assert by_type["alias"]["from_id"] == anon
        assert by_type["alias"]["to_id"].startswith(TOMBSTONE_PREFIX)
        assert by_type["alias"]["event_id"] == by_type["alias"]["to_id"]
    else:
        assert by_type["alias"]["from_id"].startswith(TOMBSTONE_PREFIX)
        assert by_type["alias"]["to_id"] == anon
        assert by_type["alias"]["event_id"] == by_type["alias"]["from_id"]

    # Explicit anonymous-ID erasure removes the shared NULL row and both tombstones (forward & reverse).
    out3 = gdpr.run(make_ctx(), queue_file=queue_doc(("req-3", "p1", anon)), now=later(18))
    assert out3["ok"] is True, out3
    assert "ev-alias-null" not in event_ids(events)
    ed_after_explicit = [r for r in edges.refresh().scan().to_arrow().to_pylist() if r["project_id"] == "p1"]
    assert not any(r["from_id"] == anon or r["to_id"] == anon for r in ed_after_explicit)


def test_carry_over_sole_anon_survives_incoming_identify_end_to_end(tables, make_ctx):
    """A carried sole anonymous ID still deletes its deferred open-partition NULL row even if
    an incoming identify edge targets it (making it appear in user_ids) before batch 2."""
    events, edges = tables["events"], tables["identity_edges"]
    late = at(OPEN, 20)
    events.append(records(events, [{"__ingest_ts": late, "project_id": "p1", "event_id": "late-sole", "distinct_id": SOLE}]))

    first = gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)
    assert first["ok"] is True and first["report"]["carry_over"] is True
    assert "late-sole" in event_ids(events)

    edges.append(
        records(
            edges,
            [
                {
                    "__ingest_ts": at(TODAY, 15),
                    "received_at": at(TODAY, 15),
                    "occurred_at": at(TODAY, 15),
                    "project_id": "p1",
                    "from_id": "anon-x",
                    "to_id": SOLE,
                    "edge_type": "identify",
                    "event_id": "edge-incoming-sole",
                },
                {
                    "__ingest_ts": at(TODAY, 16),
                    "received_at": at(TODAY, 16),
                    "occurred_at": at(TODAY, 16),
                    "project_id": "p1",
                    "from_id": SOLE,
                    "to_id": "u-relink-b",
                    "edge_type": "identify",
                    "event_id": "edge-outgoing-sole",
                },
            ],
        )
    )

    second = gdpr.run(make_ctx(), now=later(4))
    assert second["ok"] is True, second
    assert "late-sole" not in event_ids(events)


def test_group_actor_scoping_end_to_end(tables, make_ctx):
    """Decision #20 (#77): erasing a user whose ID equals a synthetic group actor deletes the
    user's own rows (including Segment `group` and PostHog JS/RN `$groupidentify` carrying a
    real person's `distinct_id`), preserves `distinct_id_kind = 'group'` rows in both closed and
    open partitions, does not rewrite a closed partition containing only colliding group rows,
    and does not trigger carry-over for an open partition containing only colliding group rows."""
    events = tables["events"]
    ph_group_actor = "$company_acme"
    mp_group_actor = '$group:["company","acme"]'

    # Closed partition (OLD): user rows + real-person group rows + colliding synthetic group rows.
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(OLD, 14, 0),
                    "project_id": "p1",
                    "event_id": "ev-ph-synthetic-group",
                    "event_kind": "group",
                    "event_name": "$groupidentify",
                    "distinct_id": ph_group_actor,
                    "distinct_id_kind": "group",
                    "source_protocol": "posthog",
                },
                {
                    "__ingest_ts": at(OLD, 14, 1),
                    "project_id": "p1",
                    "event_id": "ev-mp-synthetic-group",
                    "event_kind": "group",
                    "event_name": "$groupidentify",
                    "distinct_id": mp_group_actor,
                    "distinct_id_kind": "group",
                    "source_protocol": "mixpanel",
                },
                {
                    "__ingest_ts": at(OLD, 14, 2),
                    "project_id": "p1",
                    "event_id": "ev-ph-colliding-user-track",
                    "event_kind": "track",
                    "event_name": "Order Completed",
                    "distinct_id": ph_group_actor,
                    "distinct_id_kind": "user",
                    "user_id": ph_group_actor,
                    "source_protocol": "posthog",
                },
                {
                    "__ingest_ts": at(OLD, 14, 3),
                    "project_id": "p1",
                    "event_id": "ev-mp-colliding-user-track",
                    "event_kind": "track",
                    "event_name": "Order Completed",
                    "distinct_id": mp_group_actor,
                    "distinct_id_kind": "user",
                    "user_id": mp_group_actor,
                    "source_protocol": "mixpanel",
                },
                {
                    "__ingest_ts": at(OLD, 14, 4),
                    "project_id": "p1",
                    "event_id": "ev-segment-real-person-group",
                    "event_kind": "group",
                    "event_name": "$groupidentify",
                    "distinct_id": ph_group_actor,
                    "distinct_id_kind": "user",
                    "user_id": ph_group_actor,
                    "source_protocol": "segment",
                },
                {
                    "__ingest_ts": at(OLD, 14, 5),
                    "project_id": "p1",
                    "event_id": "ev-posthog-js-real-person-group",
                    "event_kind": "group",
                    "event_name": "$groupidentify",
                    "distinct_id": ph_group_actor,
                    "distinct_id_kind": "unknown",
                    "source_protocol": "posthog",
                },
            ],
        )
    )

    # Separate closed partition containing ONLY a colliding synthetic group row: must NOT be rewritten.
    group_only_day = at(OLD.replace(month=9), 5)
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": group_only_day,
                    "project_id": "p1",
                    "event_id": "ev-group-only-closed-day",
                    "event_kind": "group",
                    "event_name": "$groupidentify",
                    "distinct_id": ph_group_actor,
                    "distinct_id_kind": "group",
                    "source_protocol": "posthog",
                }
            ],
        )
    )
    untouched_group_only_files = {
        p for p in live_file_paths(events) if "2026-09" in p or "__ingest_ts_day=2026-09" in p
    }
    assert untouched_group_only_files

    # Open partition containing ONLY a colliding synthetic group row: must NOT trigger carry-over.
    events.append(
        records(
            events,
            [
                {
                    "__ingest_ts": at(OPEN, 16),
                    "project_id": "p1",
                    "event_id": "ev-group-only-open-day",
                    "event_kind": "group",
                    "event_name": "$groupidentify",
                    "distinct_id": ph_group_actor,
                    "distinct_id_kind": "group",
                    "source_protocol": "posthog",
                }
            ],
        )
    )

    q = queue_doc(("req-ph", "p1", ph_group_actor), ("req-mp", "p1", mp_group_actor))
    out = gdpr.run(make_ctx(), queue_file=q, now=NOW)
    assert out["ok"] is True, out
    assert out["report"]["tables"]["events"]["rows_deleted"] == 4
    assert out["report"]["deferred"] == []
    assert out["report"]["carry_over"] is False

    remaining = event_ids(events)
    assert "ev-ph-synthetic-group" in remaining
    assert "ev-mp-synthetic-group" in remaining
    assert "ev-group-only-closed-day" in remaining
    assert "ev-group-only-open-day" in remaining
    assert "ev-ph-colliding-user-track" not in remaining
    assert "ev-mp-colliding-user-track" not in remaining
    assert "ev-segment-real-person-group" not in remaining
    assert "ev-posthog-js-real-person-group" not in remaining
    assert untouched_group_only_files <= live_file_paths(events)


@pytest.mark.parametrize("field", ["user_id", "anonymous_ids"])
def test_commit_refuses_a_batch_whose_targets_name_a_shared_id(tables, make_ctx, store, field):
    """#252 guard: only a batch planned by 0.1.0-rc.2 or earlier can still hold a shared ID as a
    target or as a sole anonymous ID. Commit publishes nothing from it."""
    ctx = make_ctx()
    batch_id = run_units(ctx)
    key = f"batches/{batch_id}/state.json"
    state = json.loads(store.get(key).data)
    target = state["targets"][0]
    if field == "user_id":
        target["user_id"] = "$posthog_cookieless"
    else:
        target["anonymous_ids"] = sorted([*target["anonymous_ids"], "$mp_exempt"])
    store.put(key, json.dumps(state).encode())
    snaps = snapshot_ids(tables)

    with pytest.raises(gdpr.GdprError, match="targets a shared ID"):
        gdpr.commit(make_ctx(), batch_id, "events")
    assert snapshot_ids(tables) == snaps
