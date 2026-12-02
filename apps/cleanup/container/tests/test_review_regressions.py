"""Checkpoint 1 crash/race regressions, against the real PyIceberg transaction code."""

import json

import pytest
from gdpr_support import NOW, OTHER, TARGET, TARGET_QUEUE, TODAY, later, queue_doc
from pyiceberg.exceptions import CommitFailedException, CommitStateUnknownException
from support import at, records

from hapsu_cleanup import gdpr, gdpr_state
from hapsu_cleanup.gdpr_queue import INDEX_KEY, QUEUE_KEY, parse_queue
from hapsu_cleanup.store import StoreError


def prepare(ctx, queue=TARGET_QUEUE):
    p = gdpr.plan(ctx, queue_file=queue, now=NOW)
    gdpr.pause(ctx, p["batch_id"])
    for unit in p["units"]:
        gdpr.rewrite(ctx, p["batch_id"], unit)
    return p["batch_id"]


def hold_commit(monkeypatch, ctx):
    original = ctx.catalog.commit_table
    held = []

    def hold(*args, **kwargs):
        held.append((args, kwargs))
        raise CommitStateUnknownException("HTTP 504 after accepting the commit")

    monkeypatch.setattr(ctx.catalog, "commit_table", hold)
    return original, held


def test_unknown_commit_survives_rollback_then_late_commit(tables, make_ctx, monkeypatch, fake):
    ctx = make_ctx()
    batch_id = prepare(ctx)
    original, held = hold_commit(monkeypatch, ctx)
    with pytest.raises(CommitStateUnknownException):
        gdpr.commit(ctx, batch_id, "events")
    before = gdpr.load_batch(ctx, batch_id)
    paths = [r["path"] for u in before.units_of("events") for r in u.get("replacements", [])]
    assert paths
    assert before.state["commits"]["events"]["status"] == "commit_unknown"
    assert before.state["commits"]["events"]["expected_head_snapshot_id"] is not None
    assert gdpr.abort(ctx, batch_id, rollback=True)["status"] == "quarantined"
    status = gdpr.status(ctx)
    assert status["open_batch"]["quarantined_tables"] == ["events"]
    assert status["open_batch"]["committed_tables"] == []
    assert status["compaction"]["events"]["assessment"] == "commit_quarantined"
    assert fake.state_of("events") == "disabled"
    after = gdpr.load_batch(ctx, batch_id)
    assert after.units_of("events") == before.units_of("events")
    with pytest.raises(CommitStateUnknownException):
        gdpr.plan(ctx, now=NOW)
    with pytest.raises(CommitStateUnknownException):
        gdpr.restore_compaction_unit(ctx)
    assert all(tables["events"].io.new_input(p).exists() for p in paths)
    args, kwargs = held[0]
    original(*args, **kwargs)  # server finishes after rollback
    tables["events"].refresh()
    assert all(tables["events"].io.new_input(p).exists() for p in paths)
    assert set(paths) <= gdpr._live_paths(tables["events"])
    tables["events"].scan().to_arrow()  # no missing/corrupt Parquet files
    resumed = gdpr.plan(make_ctx(), now=NOW)
    assert resumed["status"] == "resumed"
    assert all(u["status"] == "committed" for u in gdpr.load_batch(ctx, batch_id).units_of("events"))


def test_unknown_commit_can_be_reclaimed_only_after_head_advance(tables, make_ctx, monkeypatch):
    ctx = make_ctx()
    batch_id = prepare(ctx)
    original, held = hold_commit(monkeypatch, ctx)
    with pytest.raises(CommitStateUnknownException):
        gdpr.commit(ctx, batch_id, "events")
    events = tables["events"]
    events.append(records(events, [{"__ingest_ts": at(TODAY, 15), "project_id": "p1", "distinct_id": OTHER}]))
    with pytest.raises(CommitFailedException):
        original(*held[0][0], **held[0][1])  # old AssertRefSnapshotId can never succeed
    assert gdpr.abort(ctx, batch_id, rollback=True)["status"] == "aborted"
    assert all(u["status"] == "pending" for u in gdpr.load_batch(ctx, batch_id).units_of("events"))


def test_internal_retry_is_in_commit_report(tables, make_ctx, monkeypatch):
    ctx = make_ctx()
    batch_id = prepare(ctx)
    original = ctx.catalog.commit_table
    calls = 0

    def conflict_once(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise CommitFailedException("injected internal conflict")
        return original(*args, **kwargs)

    monkeypatch.setattr(ctx.catalog, "commit_table", conflict_once)
    out = gdpr.commit(ctx, batch_id, "events")
    assert out["attempts"] == 1
    assert out["catalog_commit_attempts"] == 2
    assert out["internal_retries"] == out["internal_conflicts"] == 1
    assert len(out["catalog_commit_ms"]) == 2
    commit = gdpr.build_report(gdpr.load_batch(ctx, batch_id))["tables"]["events"]["commit"]
    assert commit["internal_conflicts"] == 1
    # The phase split covers the measured commit window and reaches the final report.
    phases = out["commit_phase_ms"]
    assert set(phases) == {"data_file_ms", "stage_ms", "producer_commit_ms", "transaction_commit_ms"}
    assert all(v >= 0 for v in phases.values())
    assert phases["data_file_ms"] > 0 and phases["transaction_commit_ms"] > 0
    assert sum(phases.values()) <= out["commit_ms"] + 1.0
    assert commit["commit_phase_ms"] == phases



def test_unknown_internal_retry_quarantines_against_its_rebased_head(tables, make_ctx, monkeypatch):
    ctx = make_ctx()
    batch_id = prepare(ctx)
    calls = 0
    events = tables["events"]

    def retry_then_hold(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            events.append(records(events, [{"__ingest_ts": at(TODAY, 15), "project_id": "p1", "distinct_id": OTHER}]))
            raise CommitFailedException("Pipelines advanced head")
        raise CommitStateUnknownException("rebased RPC still held")

    monkeypatch.setattr(ctx.catalog, "commit_table", retry_then_hold)
    with pytest.raises(CommitStateUnknownException):
        gdpr.commit(ctx, batch_id, "events")
    record = gdpr.load_batch(ctx, batch_id).state["commits"]["events"]
    assert record["catalog_commit_attempts"] == 2
    assert record["expected_head_snapshot_id"] == events.current_snapshot().snapshot_id
    assert gdpr.abort(ctx, batch_id, rollback=True)["status"] == "quarantined"


def test_finalize_scrub_failure_keeps_open_batch_for_next_plan(tables, make_ctx, monkeypatch):
    ctx = make_ctx()
    batch_id = prepare(ctx, queue_doc(("other", "p1", OTHER)))
    for table in gdpr.TABLE_ORDER:
        gdpr.commit(ctx, batch_id, table)
    original = gdpr_state._scrub_state

    def fail_once(*args, **kwargs):
        monkeypatch.setattr(gdpr_state, "_scrub_state", original)
        raise StoreError("one-shot R2 outage")

    monkeypatch.setattr(gdpr_state, "_scrub_state", fail_once)
    with pytest.raises(StoreError):
        gdpr.finalize(ctx, batch_id)
    assert gdpr.load_index(ctx)[0].open_batch == batch_id
    assert gdpr.load_batch(ctx, batch_id).state["phase"] == "cleanup_pending"
    assert gdpr.plan(ctx, now=NOW)["status"] == "empty"
    saved = gdpr.load_batch(ctx, batch_id).state
    assert saved["phase"] == "finalized" and saved["targets"] == []
    assert all("user_id" not in r for r in saved["requests"])
    assert gdpr.load_index(ctx)[0].open_batch is None


def test_carryover_scrub_is_retried_after_plan_crash(tables, make_ctx, monkeypatch):
    ctx = make_ctx()
    out = gdpr.run(ctx, queue_file=TARGET_QUEUE, now=NOW)
    old_id = out["batch_id"]
    assert gdpr.load_batch(ctx, old_id).state["targets"]
    original = gdpr_state._scrub_state

    def fail_once(*args, **kwargs):
        monkeypatch.setattr(gdpr_state, "_scrub_state", original)
        raise StoreError("one-shot carryover scrub outage")

    monkeypatch.setattr(gdpr_state, "_scrub_state", fail_once)
    with pytest.raises(StoreError):
        gdpr.plan(ctx, now=later(7))
    new_id = gdpr.load_index(ctx)[0].open_batch
    assert new_id != old_id
    assert gdpr.plan(ctx, now=later(7))["batch_id"] == new_id
    assert gdpr.load_batch(ctx, old_id).state["targets"] == []
    assert gdpr.load_batch(ctx, new_id).state["targets"]


def test_repause_crash_leaves_write_ahead_restoration_record(tables, make_ctx, fake, monkeypatch):
    ctx = make_ctx()
    batch_id = prepare(ctx)
    gdpr.plan(ctx, now=NOW)  # heal before re-pause
    assert fake.state_of("events") == "enabled"
    original = fake.set_compaction

    def crash(ns, table, state, target_size_mb=None):
        original(ns, table, state, target_size_mb)
        if state == "disabled":
            raise SystemExit("process dies immediately after disable")

    monkeypatch.setattr(fake, "set_compaction", crash)
    with pytest.raises(SystemExit):
        gdpr.pause(ctx, batch_id)
    assert gdpr.load_batch(ctx, batch_id).state["compaction"]["events"]["restored"] is False
    gdpr.plan(ctx, now=NOW)
    assert fake.state_of("events") == "enabled"


@pytest.mark.parametrize("survivor", [False, True])
def test_cancel_between_queue_read_and_claim_is_never_resolved(tables, make_ctx, monkeypatch, survivor):
    ctx = make_ctx()
    requests = [("cancelled", "p1", TARGET)] + ([("survives", "p1", OTHER)] if survivor else [])
    ctx.store.put(QUEUE_KEY, queue_doc(*requests))
    original = ctx.store.put
    cancelled = False

    def interleave(key, data, **kwargs):
        nonlocal cancelled
        if key == INDEX_KEY and not cancelled:
            claim = json.loads(data)
            assert claim["batches"][-1]["status"] == "claiming"
            queue = ctx.store.get(QUEUE_KEY)
            original(QUEUE_KEY, queue_doc(*requests[1:]), if_match=queue.etag)
            assert "cancelled" not in gdpr.load_index(ctx)[0].claimed_request_ids()
            cancelled = True  # CLI cancel returned success before the claim became visible
        return original(key, data, **kwargs)

    monkeypatch.setattr(ctx.store, "put", interleave)
    out = gdpr.plan(ctx, now=NOW)
    assert cancelled
    assert "cancelled" not in gdpr.load_index(ctx)[0].claimed_request_ids()
    if survivor:
        batch = gdpr.load_batch(ctx, out["batch_id"])
        assert [t.user_id for t in batch.targets()] == [OTHER]
    else:
        assert out["status"] == "empty"
        assert gdpr.load_index(ctx)[0].open_batch is None
    assert parse_queue(ctx.store.get(QUEUE_KEY).data) == []
