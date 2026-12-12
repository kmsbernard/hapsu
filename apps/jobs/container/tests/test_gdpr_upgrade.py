"""#252 upgrade safety: a GDPR batch planned and prepared by 0.1.0-rc.2 and resumed after the upgrade.

rc.2 matched rows with `distinct_id_kind <> 'group'` and resolved `$posthog_cookieless` like any
anonymous ID, so a batch it prepared can carry replacement files that already omit every cookieless
visitor's events. The claimed request has left the queue, so the queue reader cannot stop it. These
tests prepare a batch with the exact rc.2 predicate and target resolution (`rc2_gdpr_predicate.py`,
a verbatim copy) and rc.2's batch state (no `erase_rules`), then resume it with the current code.

Handling chosen: on resume, before any table commits, a batch whose state lacks the current
`erase_rules` re-prepares every uncommitted unit under the current rules, and a target that names a
shared ID is dropped from the batch (it names no one, so it deletes nothing).
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

import pytest
from gdpr_support import NOW, OLD, queue_doc
from support import at, records

from hapsu_jobs import gdpr, gdpr_iceberg, gdpr_queue, gdpr_reports
from hapsu_jobs.gdpr_state import ERASE_RULES, _state_key

_spec = importlib.util.spec_from_file_location("rc2_gdpr_predicate", Path(__file__).with_name("rc2_gdpr_predicate.py"))
assert _spec and _spec.loader
rc2 = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = rc2
_spec.loader.exec_module(rc2)

SENTINEL = "$posthog_cookieless"
SHARED_EVENTS = ("shared-visitor-a", "shared-visitor-b")


def _add_cookieless_rows(tables: dict[str, Any], *, identified: str | None) -> None:
    """Old-style rows: cookieless visitors under 'anonymous', and (optionally) one user who
    identified in that mode, which rc.2 stored as the edge `$posthog_cookieless -> user`."""
    events = tables["events"]
    rows = [
        {"__ingest_ts": at(OLD, 8, i), "project_id": "p1", "event_id": eid, "distinct_id": SENTINEL,
         "distinct_id_kind": "anonymous", "user_id": None, "anonymous_id": None}
        for i, eid in enumerate(SHARED_EVENTS)
    ]  # fmt: skip
    if identified:
        rows.append({"__ingest_ts": at(OLD, 9), "project_id": "p1", "event_id": "identified-own",
                     "distinct_id": identified, "distinct_id_kind": "user", "user_id": identified,
                     "anonymous_id": None})  # fmt: skip
    events.append(records(events, rows))
    if identified:
        edges = tables["identity_edges"]
        edges.append(records(edges, [{
            "__ingest_ts": at(OLD, 9), "received_at": at(OLD, 9), "occurred_at": at(OLD, 9),
            "project_id": "p1", "from_id": SENTINEL, "to_id": identified,
            "event_id": "identified-own", "edge_type": "identify",
        }]))  # fmt: skip


def _prepare_as_rc2(ctx: gdpr.GdprContext, store: Any, monkeypatch: pytest.MonkeyPatch) -> str:
    """Plan, pause and rewrite every unit exactly as rc.2 would, then stop before commit."""
    with monkeypatch.context() as m:
        m.setattr(gdpr_queue, "is_shared_id", lambda _value: False)  # rc.2 queued any ID
        m.setattr(gdpr_reports, "resolve_targets", rc2.resolve_targets)
        m.setattr(gdpr_iceberg, "events_match", rc2.events_match)
        m.setattr(gdpr_iceberg, "edges_actions", rc2.edges_actions)
        planned = gdpr.plan(ctx, now=NOW)
        batch_id = planned["batch_id"]
        # rc.2 batch state has no `erase_rules`.
        obj = store.get(_state_key(batch_id))
        state = json.loads(obj.data)
        state.pop("erase_rules")
        store.put(_state_key(batch_id), json.dumps(state).encode(), if_match=obj.etag)
        gdpr.pause(ctx, batch_id)
        for unit in planned["units"]:
            gdpr.rewrite(ctx, batch_id, unit)
    return batch_id


def _event_ids(tables: dict[str, Any]) -> set[str]:
    t = tables["events"]
    t.refresh()
    return set(t.scan(selected_fields=("event_id",)).to_arrow()["event_id"].to_pylist())


def _edge_pairs(tables: dict[str, Any]) -> set[tuple[str, str]]:
    t = tables["identity_edges"]
    t.refresh()
    rows = t.scan(selected_fields=("from_id", "to_id")).to_arrow().to_pylist()
    return {(r["from_id"], r["to_id"]) for r in rows}


def _state(store: Any, batch_id: str) -> dict[str, Any]:
    return json.loads(store.get(_state_key(batch_id)).data)


def test_control_rc2_prepared_files_omit_the_shared_events(tables, make_ctx, store, monkeypatch):
    """Without the fix, committing rc.2's prepared work deletes every cookieless visitor's events."""
    _add_cookieless_rows(tables, identified=None)
    store.put(gdpr_queue.QUEUE_KEY, queue_doc(("req-sentinel", "p1", SENTINEL)))
    ctx = make_ctx()
    batch_id = _prepare_as_rc2(ctx, store, monkeypatch)
    prepared = [u for u in _state(store, batch_id)["units"].values() if u["status"] == "prepared"]
    assert sum(u["rows_deleted"] for u in prepared if u["table"] == "events") == len(SHARED_EVENTS)


def test_rc2_batch_targeting_the_sentinel_deletes_nothing_after_upgrade(tables, make_ctx, store, monkeypatch):
    """The reviewer's case: rc.2 claimed and prepared a request for `$posthog_cookieless`."""
    _add_cookieless_rows(tables, identified=None)
    before_events, before_edges = _event_ids(tables), _edge_pairs(tables)
    store.put(gdpr_queue.QUEUE_KEY, queue_doc(("req-sentinel", "p1", SENTINEL)))
    ctx = make_ctx()
    batch_id = _prepare_as_rc2(ctx, store, monkeypatch)

    resumed = gdpr.plan(ctx, now=NOW)
    assert resumed["plan_refreshed"]["rules_upgraded"] is True
    assert resumed["plan_refreshed"]["shared_targets_dropped"] == 1
    assert resumed["plan_refreshed"]["units_invalidated"] >= 1
    state = _state(store, batch_id)
    assert state["erase_rules"] == ERASE_RULES
    assert state["targets"] == []

    out = gdpr.run(ctx, now=NOW)
    assert out["ok"] is True, out
    assert _event_ids(tables) == before_events
    assert _edge_pairs(tables) == before_edges


def test_rc2_batch_whose_sole_anonymous_id_is_the_sentinel_keeps_shared_events(tables, make_ctx, store, monkeypatch):
    """Case 1: exactly one user identified in cookieless mode and was erased. rc.2 resolved the
    sentinel as that user's sole anonymous ID; after the upgrade only the user's own rows go."""
    _add_cookieless_rows(tables, identified="alice")
    store.put(gdpr_queue.QUEUE_KEY, queue_doc(("req-alice", "p1", "alice")))
    ctx = make_ctx()
    batch_id = _prepare_as_rc2(ctx, store, monkeypatch)
    assert _state(store, batch_id)["targets"][0]["anonymous_ids"] == [SENTINEL]  # rc.2's resolution

    resumed = gdpr.plan(ctx, now=NOW)
    assert resumed["plan_refreshed"]["rules_upgraded"] is True
    assert resumed["plan_refreshed"]["targets_changed"] is True
    assert "shared_targets_dropped" not in resumed["plan_refreshed"]
    assert _state(store, batch_id)["targets"][0]["anonymous_ids"] == []

    out = gdpr.run(ctx, now=NOW)
    assert out["ok"] is True, out
    remaining = _event_ids(tables)
    assert set(SHARED_EVENTS) <= remaining
    assert "identified-own" not in remaining
    assert (SENTINEL, "alice") not in _edge_pairs(tables)  # the user's own edge is deleted


def test_rc2_batch_for_an_ordinary_user_is_reprepared_with_the_same_result(tables, make_ctx, store, monkeypatch):
    """A batch with nothing shared in it is re-prepared once and deletes what it always did."""
    from gdpr_support import EVENT_CASES, TARGET_QUEUE

    deleted = {f"ev-{i:02d}" for i, c in enumerate(EVENT_CASES) if c[7]}
    store.put(gdpr_queue.QUEUE_KEY, TARGET_QUEUE)
    before = _event_ids(tables)
    ctx = make_ctx()
    _prepare_as_rc2(ctx, store, monkeypatch)
    resumed = gdpr.plan(ctx, now=NOW)
    assert resumed["plan_refreshed"]["rules_upgraded"] is True
    out = gdpr.run(ctx, now=NOW)
    assert out["ok"] is True, out
    assert _event_ids(tables) == before - deleted


def test_a_current_batch_is_not_reprepared_on_resume(tables, make_ctx, store):
    """Batches planned by this version carry `erase_rules` and resume as before."""
    store.put(gdpr_queue.QUEUE_KEY, queue_doc(("req-alice", "p1", "u-target")))
    ctx = make_ctx()
    planned = gdpr.plan(ctx, now=NOW)
    assert _state(store, planned["batch_id"])["erase_rules"] == ERASE_RULES
    gdpr.pause(ctx, planned["batch_id"])
    for unit in planned["units"]:
        gdpr.rewrite(ctx, planned["batch_id"], unit)
    resumed = gdpr.plan(ctx, now=NOW)
    assert resumed["plan_refreshed"] == {"targets_changed": False, "units_added": 0, "units_invalidated": 0}
