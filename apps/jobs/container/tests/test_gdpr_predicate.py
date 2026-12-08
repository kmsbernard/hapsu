"""The deletion predicate (brief 6.4) row by row, without a catalog."""

from __future__ import annotations

import itertools
from dataclasses import asdict
from datetime import UTC, datetime, timedelta

import pyarrow as pa
import pyarrow.compute as pc
import pytest
from gdpr_support import (
    ALIAS,
    EDGE_CASES,
    EVENT_CASES,
    OLD,
    OTHER,
    SHARED,
    SOLE,
    TARGET,
    THIRD,
)

from hapsu_jobs.gdpr_predicate import (
    TOMBSTONE_PREFIX,
    Edge,
    Target,
    apply_tombstones,
    edges_actions,
    events_match,
    project_sets,
    resolve_targets,
)
from support import at

EDGES = [Edge(p, f, t, k, at(d, h)) for _c, p, f, t, k, h, d, _o in EDGE_CASES]


def counter_tombstones():
    n = itertools.count()
    return lambda: f"{TOMBSTONE_PREFIX}{next(n):04d}"


def resolve(requests, edges=EDGES, **kw):
    return resolve_targets(requests, edges, tombstone=counter_tombstones(), **kw)


def test_resolution_of_the_target():
    (target,) = resolve([("req-1", "p1", TARGET)])
    assert target.anonymous_ids == [SOLE]  # sole and first-linked owner
    assert target.conflicts == {SHARED: f"{TOMBSTONE_PREFIX}0000"}  # also linked to OTHER
    assert ALIAS not in target.anonymous_ids  # alias edges do not attribute (brief 6.3)
    assert target.skipped_user_ids == 1  # OTHER -> TARGET: OTHER is itself a user ID (cycle)


def test_alias_edge_targeting_an_anonymous_id_does_not_shield_it():
    # posthog-js alias("u") while anonymous stores the alias edge u -> anon. The anonymous ID
    # is still the target's, whichever edge came first, as in the MCP first_edge reading.
    for alias_hour, identify_hour in ((1, 2), (2, 1)):
        edges = [
            Edge("p1", TARGET, "anon-x", "alias", at(OLD, alias_hour)),
            Edge("p1", "anon-x", TARGET, "identify", at(OLD, identify_hour)),
        ]
        (target,) = resolve([("req-1", "p1", TARGET)], edges=edges)
        assert target.anonymous_ids == ["anon-x"]
        assert target.skipped_user_ids == 0 and target.conflicts == {}


@pytest.mark.parametrize("alias", [("anon-x", OTHER), (OTHER, "anon-x")], ids=["anon->other", "other->anon"])
def test_alias_edge_with_someone_else_protects_a_shared_id_in_either_direction(alias):
    # The first direction is the existing rule (test_conflict_needs_any_edge_type). The second is
    # the same alias as PostHog stores it, and must not change what is deleted.
    edges = [
        Edge("p1", "anon-x", TARGET, "identify", at(OLD, 1)),
        Edge("p1", alias[0], alias[1], "alias", at(OLD, 2)),
    ]
    (target,) = resolve([("req-1", "p1", TARGET)], edges=edges)
    assert target.anonymous_ids == [] and list(target.conflicts) == ["anon-x"]


def test_cycle_does_not_pull_in_the_other_user():
    (target,) = resolve([("req-1", "p1", TARGET)])
    assert OTHER not in target.anonymous_ids and OTHER not in target.conflicts


def test_project_scoping():
    (p2,) = resolve([("req-2", "p2", TARGET)])
    assert p2.anonymous_ids == [SOLE]  # p2 has its own SOLE -> TARGET edge
    (p1,) = resolve([("req-1", "p1", TARGET)], [e for e in EDGES if e.project_id == "p2"])
    assert p1.anonymous_ids == [] and p1.conflicts == {}


def test_requests_for_the_same_user_share_one_target():
    (target,) = resolve([("req-1", "p1", TARGET), ("req-9", "p1", TARGET)])
    assert target.request_ids == ["req-1", "req-9"]


def test_two_targets_keep_shared_device_rows_but_only_first_owner_gets_tombstone():
    targets = resolve([("a", "p1", TARGET), ("b", "p1", OTHER)])
    assert all(SHARED not in t.anonymous_ids for t in targets)
    assert [t.user_id for t in targets if SHARED in t.conflicts] == [TARGET]


def test_conflict_needs_any_edge_type():
    """An alias edge to someone else is enough to keep an anon ID's NULL rows (least deletion)."""
    edges = [Edge("p1", "anon-x", TARGET, "identify"), Edge("p1", "anon-x", THIRD, "alias")]
    (target,) = resolve([("r", "p1", TARGET)], edges)
    assert target.anonymous_ids == [] and "anon-x" in target.conflicts


def test_carried_resolution_survives_deleted_edges_but_not_new_links():
    old = Target("p1", TARGET, ["req-1"], anonymous_ids=[SOLE, "anon-gone"], conflicts={SHARED: "hapsu:erased:aaaa"})
    edges = [Edge("p1", "anon-gone", THIRD, "identify")]  # linked to someone else since
    (target,) = resolve([], edges, carried=[old])
    assert target.request_ids == ["req-1"]
    assert target.anonymous_ids == [SOLE]  # its edge was deleted last batch; still the target's
    assert target.conflicts[SHARED] == "hapsu:erased:aaaa"  # same tombstone as before
    assert "anon-gone" not in target.conflicts  # another first owner must not be shadowed


def events_table(cases=EVENT_CASES) -> pa.Table:
    return pa.table(
        {
            "project_id": [c[1] for c in cases],
            "distinct_id": [c[2] for c in cases],
            "user_id": pa.array([c[3] for c in cases], type=pa.string()),
        }
    )


@pytest.mark.parametrize("case", EVENT_CASES, ids=[c[0] for c in EVENT_CASES])
def test_events_predicate_row(case):
    """Partition age is the job's business; the predicate itself matches open-day rows too."""
    sets = project_sets(resolve([("req-1", "p1", TARGET)]))
    match = events_match(events_table([case]), sets).to_pylist()
    expected = case[7] or (case[1] == "p1" and TARGET in (case[2], case[3]))
    assert match == [expected]


def test_events_predicate_never_returns_null():
    sets = project_sets(resolve([("req-1", "p1", TARGET)]))
    mask = events_match(events_table(), sets)
    assert mask.null_count == 0


def edges_table() -> pa.Table:
    return pa.table(
        {
            "project_id": [c[1] for c in EDGE_CASES],
            "from_id": [c[2] for c in EDGE_CASES],
            "to_id": [c[3] for c in EDGE_CASES],
            "event_id": [f"edge-{i}" for i in range(len(EDGE_CASES))],
        }
    )


@pytest.mark.parametrize("i", range(len(EDGE_CASES)), ids=[c[0] for c in EDGE_CASES])
def test_edges_predicate_row(i):
    sets = project_sets(resolve([("req-1", "p1", TARGET)]))
    delete, stone, values = edges_actions(edges_table(), sets)
    outcome = "delete" if delete[i].as_py() else "tombstone" if stone[i].as_py() else "keep"
    assert outcome == EDGE_CASES[i][7]
    if outcome == "tombstone":
        assert values[i].as_py().startswith(TOMBSTONE_PREFIX)


def test_tombstone_rewrites_to_id_and_event_id_only():
    sets = project_sets(resolve([("req-1", "p1", TARGET)]))
    table = edges_table()
    delete, stone, values = edges_actions(table, sets)
    out = apply_tombstones(table, stone, values).filter(pc.invert(delete))
    row = next(r for r in out.to_pylist() if r["from_id"] == SHARED and r["to_id"] != OTHER)
    assert row["to_id"] == row["event_id"] == f"{TOMBSTONE_PREFIX}0000"
    assert TARGET not in {v for r in out.to_pylist() if r["project_id"] == "p1" for v in r.values()}


def test_from_id_target_wins_over_tombstone():
    """A row whose from_id is a target carries the target's identifier: delete it."""
    targets = resolve([("a", "p1", TARGET), ("b", "p1", OTHER)])
    sets = project_sets(targets)
    table = pa.table({"project_id": ["p1"], "from_id": [OTHER], "to_id": [TARGET], "event_id": ["e"]})
    delete, stone, _ = edges_actions(table, sets)
    assert delete.to_pylist() == [True] and stone.to_pylist() == [False]


@pytest.mark.parametrize("erased,expected", [("a", None), ("b", "a")])
@pytest.mark.parametrize("reverse", [False, True])
def test_equal_timestamp_tombstone_preserves_first_owner(erased, expected, reverse):
    at = datetime(2026, 1, 1, tzinfo=UTC)
    edges = [Edge("p", "shared", u, "identify", at) for u in ("a", "b")]
    if reverse:
        edges.reverse()
    target, = resolve([("req", "p", erased)], edges)
    assert target.anonymous_ids == []
    rows = pa.Table.from_pylist([{**asdict(e), "event_id": e.to_id} for e in edges])
    delete, stone, values = edges_actions(rows, project_sets([target]))
    remaining = apply_tombstones(rows, stone, values).filter(pc.invert(delete)).to_pylist()
    winner = min(remaining, key=lambda e: (e["received_at"], 0 if e["to_id"].startswith(TOMBSTONE_PREFIX) else 1, e["to_id"]))
    owner = None if winner["to_id"].startswith(TOMBSTONE_PREFIX) else winner["to_id"]
    assert owner == expected
    assert bool(target.conflicts) == (erased == "a")


@pytest.mark.parametrize("surviving", [[], ["c"]])
def test_same_batch_multiple_owners_protect_shared_null_events(surviving):
    at = datetime(2026, 1, 1, tzinfo=UTC)
    edges = [Edge("p", "shared", u, "identify", at) for u in ["a", "b", *surviving]]
    targets = resolve([("r-a", "p", "a"), ("r-b", "p", "b")], edges)
    assert [t.user_id for t in targets if t.conflicts] == ["a"]
    sets = project_sets(targets)
    events = pa.table({"project_id": ["p"], "distinct_id": ["shared"], "user_id": pa.array([None], type=pa.string())})
    assert events_match(events, sets).to_pylist() == [False]
    rows = pa.Table.from_pylist([{**asdict(e), "event_id": e.to_id} for e in edges])
    delete, stone, values = edges_actions(rows, sets)
    out = apply_tombstones(rows, stone, values).filter(pc.invert(delete)).to_pylist()
    assert len(out) == 1 + len(surviving)
    assert sum(r["to_id"].startswith(TOMBSTONE_PREFIX) for r in out) == 1
    assert not {"a", "b"} & {r["to_id"] for r in out}


@pytest.mark.parametrize("owner,offset", [("z", -1), ("hapsu:erased:old", 0)])
def test_existing_first_owner_is_not_stolen(owner, offset):
    at = datetime(2026, 1, 1, tzinfo=UTC)
    edges = [Edge("p", "shared", "a", "identify", at),
             Edge("p", "shared", owner, "identify", at + timedelta(seconds=offset))]
    target, = resolve([("req", "p", "a")], edges)
    assert target.conflicts == {} and target.anonymous_ids == []
