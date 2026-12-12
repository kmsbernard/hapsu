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


def test_two_targets_keep_shared_device_rows_and_tombstone_every_owner():
    targets = resolve([("a", "p1", TARGET), ("b", "p1", OTHER)])
    assert all(SHARED not in t.anonymous_ids for t in targets)
    assert [t.user_id for t in targets if SHARED in t.conflicts] == [OTHER, TARGET]


def test_conflict_needs_any_edge_type():
    """An alias edge to someone else is enough to keep an anon ID's NULL rows (least deletion)."""
    edges = [Edge("p1", "anon-x", TARGET, "identify"), Edge("p1", "anon-x", THIRD, "alias")]
    (target,) = resolve([("r", "p1", TARGET)], edges)
    assert target.anonymous_ids == [] and "anon-x" in target.conflicts


def test_carried_resolution_survives_deleted_edges_and_new_links():
    old = Target("p1", TARGET, ["req-1"], anonymous_ids=[SOLE, "anon-gone"], conflicts={SHARED: "hapsu:erased:aaaa"})
    edges = [Edge("p1", "anon-gone", THIRD, "identify")]  # linked to someone else since
    (target,) = resolve([], edges, carried=[old])
    assert target.request_ids == ["req-1"]
    assert target.anonymous_ids == ["anon-gone", SOLE]  # carried sole IDs stay sticky even after relink
    assert target.conflicts == {SHARED: "hapsu:erased:aaaa"}  # carried tombstone preserved
    events = pa.table(
        {
            "project_id": ["p1", "p1", "p1"],
            "distinct_id": ["anon-gone", THIRD, THIRD],
            "distinct_id_kind": ["anonymous", "user", "unknown"],
            "user_id": pa.array([None, THIRD, None], type=pa.string()),
        }
    )
    assert events_match(events, project_sets([target])).to_pylist() == [True, False, False]


def events_table(cases=EVENT_CASES) -> pa.Table:
    return pa.table(
        {
            "project_id": [c[1] for c in cases],
            "distinct_id": [c[2] for c in cases],
            "distinct_id_kind": [
                "user" if c[3] is not None else "anonymous" if c[4] is not None else "unknown"
                for c in cases
            ],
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
            "edge_type": [c[4] for c in EDGE_CASES],
            "event_id": [f"edge-{i}" for i in range(len(EDGE_CASES))],
        }
    )


@pytest.mark.parametrize("i", range(len(EDGE_CASES)), ids=[c[0] for c in EDGE_CASES])
def test_edges_predicate_row(i):
    sets = project_sets(resolve([("req-1", "p1", TARGET)]))
    actions = edges_actions(edges_table(), sets)
    outcome = "delete" if actions.delete[i].as_py() else "tombstone" if actions.stone[i].as_py() else "keep"
    assert outcome == EDGE_CASES[i][7]
    if outcome == "tombstone":
        assert actions.values[i].as_py().startswith(TOMBSTONE_PREFIX)


def test_tombstone_rewrites_to_id_and_event_id_only():
    sets = project_sets(resolve([("req-1", "p1", TARGET)]))
    table = edges_table()
    actions = edges_actions(table, sets)
    out = apply_tombstones(table, actions.stone_to, actions.values, actions.stone_from).filter(pc.invert(actions.delete))
    row = next(r for r in out.to_pylist() if r["from_id"] == SHARED and r["to_id"] != OTHER)
    assert row["to_id"] == row["event_id"] == f"{TOMBSTONE_PREFIX}0000"
    assert TARGET not in {v for r in out.to_pylist() if r["project_id"] == "p1" for v in r.values()}


def test_from_id_target_wins_over_tombstone():
    """A row whose from_id is a target carries the target's identifier: delete it."""
    targets = resolve([("a", "p1", TARGET), ("b", "p1", OTHER)])
    sets = project_sets(targets)
    table = pa.table(
        {"project_id": ["p1"], "from_id": [OTHER], "to_id": [TARGET], "edge_type": ["identify"], "event_id": ["e"]}
    )
    actions = edges_actions(table, sets)
    assert actions.delete.to_pylist() == [True] and actions.stone.to_pylist() == [False]


@pytest.mark.parametrize("erased", ["a", "b"])
@pytest.mark.parametrize("reverse", [False, True])
def test_equal_timestamp_tombstone_is_symmetric_and_leaves_shared_unattributed(erased, reverse):
    at = datetime(2026, 1, 1, tzinfo=UTC)
    edges = [Edge("p", "shared", u, "identify", at) for u in ("a", "b")]
    if reverse:
        edges.reverse()
    target, = resolve([("req", "p", erased)], edges)
    assert target.anonymous_ids == []
    assert list(target.conflicts) == ["shared"]
    rows = pa.Table.from_pylist([{**asdict(e), "event_id": e.to_id} for e in edges])
    actions = edges_actions(rows, project_sets([target]))
    remaining = apply_tombstones(rows, actions.stone_to, actions.values, actions.stone_from).filter(
        pc.invert(actions.delete)
    ).to_pylist()
    winner = min(remaining, key=lambda e: (e["received_at"], 0 if e["to_id"].startswith(TOMBSTONE_PREFIX) else 1, e["to_id"]))
    owner = None if winner["to_id"].startswith(TOMBSTONE_PREFIX) else winner["to_id"]
    assert owner is None


@pytest.mark.parametrize("surviving", [[], ["c"]])
def test_same_batch_multiple_owners_protect_shared_null_events(surviving):
    at = datetime(2026, 1, 1, tzinfo=UTC)
    edges = [Edge("p", "shared", u, "identify", at) for u in ["a", "b", *surviving]]
    targets = resolve([("r-a", "p", "a"), ("r-b", "p", "b")], edges)
    assert [t.user_id for t in targets if t.conflicts] == ["a", "b"]
    sets = project_sets(targets)
    events = pa.table(
        {
            "project_id": ["p"],
            "distinct_id": ["shared"],
            "distinct_id_kind": ["anonymous"],
            "user_id": pa.array([None], type=pa.string()),
        }
    )
    assert events_match(events, sets).to_pylist() == [False]
    rows = pa.Table.from_pylist([{**asdict(e), "event_id": e.to_id} for e in edges])
    actions = edges_actions(rows, sets)
    out = apply_tombstones(rows, actions.stone_to, actions.values, actions.stone_from).filter(
        pc.invert(actions.delete)
    ).to_pylist()
    assert len(out) == 2 + len(surviving)
    assert sum(r["to_id"].startswith(TOMBSTONE_PREFIX) for r in out) == 2
    assert not {"a", "b"} & {r["to_id"] for r in out}


@pytest.mark.parametrize("owner,offset,expected_owner", [("z", -1, "z"), ("hapsu:erased:old", 0, None)])
def test_existing_first_owner_is_not_stolen(owner, offset, expected_owner):
    at = datetime(2026, 1, 1, tzinfo=UTC)
    edges = [
        Edge("p", "shared", "a", "identify", at),
        Edge("p", "shared", owner, "identify", at + timedelta(seconds=offset)),
    ]
    target, = resolve([("req", "p", "a")], edges)
    assert list(target.conflicts) == ["shared"] and target.anonymous_ids == []
    rows = pa.Table.from_pylist([{**asdict(e), "event_id": e.to_id} for e in edges])
    actions = edges_actions(rows, project_sets([target]))
    remaining = apply_tombstones(rows, actions.stone_to, actions.values, actions.stone_from).filter(
        pc.invert(actions.delete)
    ).to_pylist()
    winner = min(remaining, key=lambda e: (e["received_at"], 0 if e["to_id"].startswith(TOMBSTONE_PREFIX) else 1, e["to_id"]))
    resolved_owner = None if winner["to_id"].startswith(TOMBSTONE_PREFIX) else winner["to_id"]
    assert resolved_owner == expected_owner


def _apply_predicate_batches(
    batches: list[list[str]],
    initial_edges: list[Edge],
) -> tuple[list[bool], list[tuple[datetime, str, str, str]]]:
    events = pa.table(
        {
            "project_id": ["p", "p", "p"],
            "distinct_id": ["d", "a", "b"],
            "distinct_id_kind": ["anonymous", "user", "user"],
            "user_id": pa.array([None, "a", "b"], type=pa.string()),
        }
    )
    deleted = [False, False, False]
    edges = list(initial_edges)
    tombstones = counter_tombstones()
    for i, users in enumerate(batches):
        targets = resolve_targets([(f"r-{i}-{u}", "p", u) for u in users], edges, tombstone=tombstones)
        sets = project_sets(targets)
        matched = events_match(events, sets).to_pylist()
        deleted = [prev or cur for prev, cur in zip(deleted, matched, strict=True)]
        rows = pa.Table.from_pylist([{**asdict(e), "event_id": f"orig-{e.from_id}-{e.to_id}"} for e in edges])
        erased_event_ids = {
            f"orig-{e.from_id}-{e.to_id}" for e in edges if e.from_id in users or e.to_id in users
        }
        actions = edges_actions(rows, sets)
        kept = apply_tombstones(rows, actions.stone_to, actions.values, actions.stone_from).filter(
            pc.invert(actions.delete)
        ).to_pylist()
        # Erased users and their original event IDs must never remain in kept rows.
        for r in kept:
            assert r["from_id"] not in users and r["to_id"] not in users
            assert r["event_id"] not in erased_event_ids
        edges = [
            Edge(
                r["project_id"],
                r["from_id"],
                r["to_id"],
                r["edge_type"],
                r["received_at"].replace(tzinfo=UTC) if r["received_at"].tzinfo is None else r["received_at"],
            )
            for r in kept
        ]
    summary = sorted(
        (
            r.received_at,
            r.edge_type,
            "tombstone" if r.from_id.startswith(TOMBSTONE_PREFIX) else r.from_id,
            "tombstone" if r.to_id.startswith(TOMBSTONE_PREFIX) else r.to_id,
        )
        for r in edges
    )
    return deleted, summary


@pytest.mark.parametrize(
    "second_edge,expected_second",
    [
        (("d", "b", "identify"), ("identify", "d", "tombstone")),
        (("d", "b", "alias"), ("alias", "d", "tombstone")),
        (("b", "d", "alias"), ("alias", "tombstone", "d")),
    ],
    ids=["identify", "forward-alias", "reverse-alias"],
)
def test_shared_anon_erasure_is_order_independent(second_edge, expected_second):
    t0 = datetime(2026, 1, 1, tzinfo=UTC)
    t1 = t0 + timedelta(hours=1)
    edges = [
        Edge("p", "d", "a", "identify", t0),
        Edge("p", second_edge[0], second_edge[1], second_edge[2], t1),
    ]
    a_then_b = _apply_predicate_batches([["a"], ["b"]], edges)
    b_then_a = _apply_predicate_batches([["b"], ["a"]], edges)
    together = _apply_predicate_batches([["a", "b"]], edges)
    repeated_ab = _apply_predicate_batches([["a"], ["a"], ["b"], ["b"]], edges)
    repeated_ba = _apply_predicate_batches([["b"], ["b"], ["a"], ["a"]], edges)
    expected_edges = [
        (t0, "identify", "d", "tombstone"),
        (t1, *expected_second),
    ]
    assert a_then_b == ([False, True, True], expected_edges)
    assert b_then_a == a_then_b
    assert together == a_then_b
    assert repeated_ab == a_then_b
    assert repeated_ba == a_then_b


def test_reverse_alias_tombstone_rewrites_from_id_and_event_id_only():
    t0 = datetime(2026, 1, 1, tzinfo=UTC)
    edges = [
        Edge("p", "d", "a", "identify", t0),
        Edge("p", "b", "d", "alias", t0 + timedelta(hours=1)),
    ]
    (target,) = resolve([("req-b", "p", "b")], edges)
    assert target.anonymous_ids == [] and target.conflicts == {"d": f"{TOMBSTONE_PREFIX}0000"}
    rows = pa.Table.from_pylist([{**asdict(e), "event_id": f"orig-{e.from_id}-{e.to_id}"} for e in edges])
    actions = edges_actions(rows, project_sets([target]))
    assert actions.delete.to_pylist() == [False, False]
    assert actions.stone_to.to_pylist() == [False, False]
    assert actions.stone_from.to_pylist() == [False, True]
    out = apply_tombstones(rows, actions.stone_to, actions.values, actions.stone_from).filter(
        pc.invert(actions.delete)
    ).to_pylist()
    assert out[0]["from_id"] == "d" and out[0]["to_id"] == "a" and out[0]["event_id"] == "orig-d-a"
    assert out[1]["from_id"] == f"{TOMBSTONE_PREFIX}0000"
    assert out[1]["to_id"] == "d"
    assert out[1]["edge_type"] == "alias"
    assert out[1]["event_id"] == f"{TOMBSTONE_PREFIX}0000"
    assert out[1]["received_at"] == t0 + timedelta(hours=1)


def test_explicit_anonymous_id_target_erases_shared_null_rows_and_tombstones():
    t0 = datetime(2026, 1, 1, tzinfo=UTC)
    edges = [
        Edge("p", "shared", f"{TOMBSTONE_PREFIX}0000", "identify", t0),
        Edge("p", f"{TOMBSTONE_PREFIX}0001", "shared", "alias", t0 + timedelta(minutes=30)),
        Edge("p", "shared", "b", "identify", t0 + timedelta(hours=1)),
        Edge("p", "other-anon", "b", "identify", t0 + timedelta(hours=2)),
        Edge("p", "alias-only", "shared", "alias", t0 + timedelta(hours=3)),
        Edge("p", "alias-only", "c", "alias", t0 + timedelta(hours=4)),
    ]
    (target,) = resolve([("req-anon", "p", "shared")], edges)
    assert target.anonymous_ids == [] and target.conflicts == {}
    sets = project_sets([target])
    events = pa.table(
        {
            "project_id": ["p", "p", "p"],
            "distinct_id": ["shared", "b", "other-anon"],
            "distinct_id_kind": ["anonymous", "user", "anonymous"],
            "user_id": pa.array([None, "b", None], type=pa.string()),
        }
    )
    assert events_match(events, sets).to_pylist() == [True, False, False]
    rows = pa.Table.from_pylist([{**asdict(e), "event_id": f"e-{i}"} for i, e in enumerate(edges)])
    actions = edges_actions(rows, sets)
    assert actions.delete.to_pylist() == [True, True, True, False, True, False]
    assert actions.stone.to_pylist() == [False, False, False, False, False, False]


def test_explicit_anonymous_id_target_wins_over_same_batch_and_carried_reverse_alias_conflict():
    t0 = datetime(2026, 1, 1, tzinfo=UTC)
    edges = [
        Edge("p", "shared", "a", "identify", t0),
        Edge("p", "b", "shared", "alias", t0 + timedelta(hours=1)),
    ]
    carried_b = Target("p", "b", ["req-old"], conflicts={"shared": f"{TOMBSTONE_PREFIX}deadbeef"})
    targets = resolve([("req-anon", "p", "shared")], edges, carried=[carried_b])
    sets = project_sets(targets)
    events = pa.table(
        {
            "project_id": ["p"],
            "distinct_id": ["shared"],
            "distinct_id_kind": ["anonymous"],
            "user_id": pa.array([None], type=pa.string()),
        }
    )
    assert events_match(events, sets).to_pylist() == [True]
    rows = pa.Table.from_pylist([{**asdict(e), "event_id": f"e-{i}"} for i, e in enumerate(edges)])
    actions = edges_actions(rows, sets)
    assert actions.delete.to_pylist() == [True, True]
    assert actions.stone.to_pylist() == [False, False]


def test_carried_sole_anon_survives_incoming_identify_while_fresh_cycle_defense_still_skips():
    """Carried sole IDs stay sticky ahead of fresh-graph cycle defense, whereas freshly
    discovered IDs targeted by an identify/observed edge are still skipped."""
    t0 = datetime(2026, 1, 1, tzinfo=UTC)
    edges = [
        Edge("p", "x", "d", "identify", t0),
        Edge("p", "d", "b", "identify", t0 + timedelta(hours=1)),
        Edge("p", "y", "fresh-user", "identify", t0 + timedelta(hours=2)),
        Edge("p", "fresh-user", "a", "identify", t0 + timedelta(hours=3)),
    ]
    old = Target("p", "a", ["r-old"], anonymous_ids=["d"], conflicts={"shared": f"{TOMBSTONE_PREFIX}aaaa"})
    # Also verify a carried conflict survives an incoming identify targeting it.
    edges.append(Edge("p", "z", "shared", "identify", t0 + timedelta(hours=4)))
    edges.append(Edge("p", "shared", "a", "identify", t0 + timedelta(hours=5)))

    (carried_target,) = resolve([], edges, carried=[old])
    assert carried_target.anonymous_ids == ["d"]
    assert carried_target.conflicts == {"shared": f"{TOMBSTONE_PREFIX}aaaa"}
    assert carried_target.skipped_user_ids == 1  # fresh-user -> a still skipped by cycle defense

    events = pa.table(
        {
            "project_id": ["p", "p", "p", "p"],
            "distinct_id": ["d", "d", "fresh-user", "shared"],
            "distinct_id_kind": ["anonymous", "user", "anonymous", "anonymous"],
            "user_id": pa.array([None, "b", None, None], type=pa.string()),
        }
    )
    assert events_match(events, project_sets([carried_target])).to_pylist() == [True, False, False, False]

    # Fresh (non-carried) target b still skips d under cycle defense because x -> d (identify).
    (fresh_target,) = resolve([("r-b", "p", "b")], edges)
    assert fresh_target.anonymous_ids == []
    assert fresh_target.conflicts == {}
    assert fresh_target.skipped_user_ids == 1


@pytest.mark.parametrize(
    "colliding_id",
    ["$company_acme", '$group:["company","acme"]'],
    ids=["posthog-synthetic-group", "mixpanel-synthetic-group"],
)
def test_group_actor_rows_are_excluded_from_user_erasure_even_on_id_collision(colliding_id):
    """Decision #20 (#77): synthetic group actors (`distinct_id_kind = 'group'`) are never
    deleted when erasing a user whose ID collides with the group actor, while real person rows
    (including Segment `group` and PostHog JS/RN `$groupidentify` carrying a person's distinct_id)
    ARE deleted."""
    sole_anon = "anon-sole-group-collision"
    edges = [Edge("p1", sole_anon, colliding_id, "identify", at(OLD, 1))]
    (target,) = resolve([("req-g", "p1", colliding_id)], edges)
    sets = project_sets([target])

    events = pa.table(
        {
            "project_id": ["p1"] * 7,
            "distinct_id": [
                colliding_id,  # 0: synthetic group row colliding with target user ID -> KEEP
                sole_anon,  # 1: synthetic group row colliding with sole anon ID -> KEEP
                colliding_id,  # 2: user's own track/identify row (distinct_id_kind='user') -> DELETE
                colliding_id,  # 3: PostHog RN $groupidentify with real person distinct_id ('unknown') -> DELETE
                colliding_id,  # 4: PostHog JS $groupidentify with real person distinct_id ('anonymous') -> DELETE
                colliding_id,  # 5: Segment group row with real person user_id ('user') -> DELETE
                sole_anon,  # 6: sole anon row with real person distinct_id_kind ('anonymous') -> DELETE
            ],
            "distinct_id_kind": [
                "group",
                "group",
                "user",
                "unknown",
                "anonymous",
                "user",
                "anonymous",
            ],
            "user_id": pa.array(
                [None, None, colliding_id, None, None, colliding_id, None],
                type=pa.string(),
            ),
        }
    )
    mask = events_match(events, sets)
    assert mask.null_count == 0
    assert mask.to_pylist() == [False, False, True, True, True, True, True]


def test_resolve_targets_reuses_existing_tombstones_for_unchanged_conflicts():
    edges = [
        Edge("p1", "anon-shared", "u1", "identify"),
        Edge("p1", "anon-shared", "u2", "identify"),
        Edge("p1", "u1", "anon-alias-shared", "alias"),
        Edge("p1", "anon-alias-shared", "u2", "identify"),
        Edge("p1", "anon-new-shared", "u1", "identify"),
        Edge("p1", "anon-new-shared", "u3", "identify"),
    ]
    counter = iter(["hapsu:erased:fresh1", "hapsu:erased:fresh2"])
    existing = {
        ("p1", "u1", "anon-shared"): "hapsu:erased:keep111111111111",
        ("p1", "u1", "anon-alias-shared"): "hapsu:erased:keep222222222222",
    }
    [target] = resolve_targets(
        [("r1", "p1", "u1")],
        edges,
        tombstone=lambda: next(counter),
        existing_tombstones=existing,
    )
    assert target.conflicts == {
        "anon-alias-shared": "hapsu:erased:keep222222222222",
        "anon-new-shared": "hapsu:erased:fresh1",
        "anon-shared": "hapsu:erased:keep111111111111",
    }


def test_resolve_targets_prior_fresh_attribution_retains_expired_edges_but_honors_new_conflicts_and_cycles():
    edges = [
        # `anon-became-shared` now has another owner even though u1's old edge expired.
        Edge("p1", "anon-became-shared", "u2", "identify"),
        # `anon-became-user` is now itself a user_id (cycle defense).
        Edge("p1", "some-other-anon", "anon-became-user", "identify"),
        # `anon-was-shared` lost u2's older edge via TTL, leaving only u1's edge.
        Edge("p1", "anon-was-shared", "u1", "identify"),
    ]
    counter = iter(["hapsu:erased:newconflict1"])
    [target] = resolve_targets(
        [("r1", "p1", "u1")],
        edges,
        tombstone=lambda: next(counter),
        prior_anonymous={
            ("p1", "u1"): ("anon-expired-sole", "anon-became-shared", "anon-became-user"),
        },
        prior_conflicts={
            ("p1", "u1"): {"anon-was-shared": "hapsu:erased:prior1111111111"},
        },
    )
    assert target.anonymous_ids == ["anon-expired-sole"]
    assert target.skipped_user_ids == 1
    assert target.conflicts == {
        "anon-became-shared": "hapsu:erased:newconflict1",
        "anon-was-shared": "hapsu:erased:prior1111111111",
    }


@pytest.mark.parametrize(
    "edge_case,edge",
    [
        ("identify", Edge("p", "device", "b", "identify")),
        ("forward_alias", Edge("p", "device", "b", "alias")),
        ("reverse_alias", Edge("p", "b", "device", "alias")),
    ],
)
def test_resolve_targets_cross_target_prior_anonymous_protects_shared_device_and_tombstones(
    edge_case: str, edge: Edge
):
    """R2-1: when TTL removes `device -> a` and `b` later links `device` (identify or alias),
    retained ownership from `a` must be visible to `b` so neither target treats `device` as
    sole-owned and `b`'s edge is tombstoned rather than deleted."""
    targets = resolve_targets(
        [("ra", "p", "a"), ("rb", "p", "b")],
        [edge],
        prior_anonymous={("p", "a"): ["device"]},
        prior_conflicts={},
    )
    by_user = {t.user_id: t for t in targets}
    assert "device" not in by_user["a"].anonymous_ids
    assert "device" not in by_user["b"].anonymous_ids
    assert "device" in by_user["a"].conflicts
    assert "device" in by_user["b"].conflicts
    sets = project_sets(targets)
    assert "device" not in sets["p"].anonymous_ids

    events = pa.table(
        {
            "project_id": ["p"],
            "distinct_id": ["device"],
            "distinct_id_kind": ["anonymous"],
            "user_id": pa.array([None], type=pa.string()),
        }
    )
    assert events_match(events, sets).to_pylist() == [False]

    edge_tbl = pa.table(
        {
            "project_id": ["p"],
            "from_id": [edge.from_id],
            "to_id": [edge.to_id],
            "edge_type": [edge.edge_type],
            "event_id": ["ev-b-edge"],
        }
    )
    actions = edges_actions(edge_tbl, sets)
    assert actions.delete.to_pylist() == [False]
    if edge_case == "reverse_alias":
        assert actions.stone_from.to_pylist() == [True]
        assert actions.stone_to.to_pylist() == [False]
    else:
        assert actions.stone_to.to_pylist() == [True]
        assert actions.stone_from.to_pylist() == [False]


@pytest.mark.parametrize(
    "edge",
    [
        Edge("p", "device", "b", "identify"),
        Edge("p", "device", "b", "alias"),
        Edge("p", "b", "device", "alias"),
    ],
)
def test_resolve_targets_cross_target_prior_conflicts_prevents_downgrade_for_other_target(edge: Edge):
    targets = resolve_targets(
        [("ra", "p", "a"), ("rb", "p", "b")],
        [edge],
        prior_anonymous={},
        prior_conflicts={("p", "a"): {"device": f"{TOMBSTONE_PREFIX}1111111111111111"}},
    )
    by_user = {t.user_id: t for t in targets}
    assert "device" not in by_user["a"].anonymous_ids
    assert "device" not in by_user["b"].anonymous_ids
    assert by_user["a"].conflicts["device"] == f"{TOMBSTONE_PREFIX}1111111111111111"
    assert "device" in by_user["b"].conflicts
    assert "device" not in project_sets(targets)["p"].anonymous_ids


def test_resolve_targets_cross_target_prior_evidence_keeps_explicit_anon_override_and_cycle_defense():
    # 1. Explicit anonymous-ID target still deletes device events and edges.
    explicit_targets = resolve_targets(
        [("r-dev", "p", "device"), ("ra", "p", "a"), ("rb", "p", "b")],
        [Edge("p", "device", "b", "identify"), Edge("p", "b", "device", "alias")],
        prior_anonymous={("p", "a"): ["device"]},
        prior_conflicts={},
    )
    sets = project_sets(explicit_targets)
    events = pa.table(
        {
            "project_id": ["p"],
            "distinct_id": ["device"],
            "distinct_id_kind": ["anonymous"],
            "user_id": pa.array([None], type=pa.string()),
        }
    )
    assert events_match(events, sets).to_pylist() == [True]
    edge_tbl = pa.table(
        {
            "project_id": ["p", "p"],
            "from_id": ["device", "b"],
            "to_id": ["b", "device"],
            "edge_type": ["identify", "alias"],
            "event_id": ["e1", "e2"],
        }
    )
    actions = edges_actions(edge_tbl, sets)
    assert actions.delete.to_pylist() == [True, True]
    assert actions.stone.to_pylist() == [False, False]

    # 2. Current-graph cycle (`x -> device` makes `device` a user_id) still excludes it for all fresh targets.
    cycle_targets = resolve_targets(
        [("ra", "p", "a"), ("rb", "p", "b")],
        [Edge("p", "x", "device", "identify"), Edge("p", "device", "b", "identify")],
        prior_anonymous={("p", "a"): ["device"]},
        prior_conflicts={},
    )
    for t in cycle_targets:
        assert "device" not in t.anonymous_ids
        assert "device" not in t.conflicts
        assert t.skipped_user_ids == 1


# --- #252: IDs many visitors share are never erased through a user, nor erased themselves ---

COOKIELESS = "$posthog_cookieless"


def shared_events() -> pa.Table:
    return pa.table(
        {
            "project_id": ["p1"] * 7,
            "distinct_id": [COOKIELESS, COOKIELESS, COOKIELESS, "alice", "bob", "v-1", "$mp_exempt"],
            "distinct_id_kind": ["anonymous", "anonymous", "shared", "user", "user", "anonymous", "shared"],
            "user_id": pa.array([None, None, None, "alice", "bob", None, None], type=pa.string()),
        }
    )


@pytest.mark.parametrize(
    ("edges", "expected"),
    [
        pytest.param([], [False, False, False, True, False, False, False], id="no sentinel edge"),
        # Rows stored by 0.1.0-rc.2 or earlier: exactly one user identified in cookieless mode.
        # Before #252 the sentinel resolved as alice's sole anonymous ID and every cookieless
        # visitor's events were deleted with alice's.
        pytest.param(
            [Edge("p1", COOKIELESS, "alice", "identify")],
            [False, False, False, True, False, False, False],
            id="one pre-fix sentinel edge",
        ),
        pytest.param(
            [Edge("p1", COOKIELESS, "alice", "identify"), Edge("p1", COOKIELESS, "bob", "identify")],
            [False, False, False, True, False, False, False],
            id="two pre-fix sentinel edges",
        ),
        pytest.param(
            [Edge("p1", "alice", COOKIELESS, "alias")],
            [False, False, False, True, False, False, False],
            id="pre-fix alias to the sentinel",
        ),
    ],
)
def test_erasing_a_user_never_deletes_shared_rows(edges, expected):
    targets = resolve_targets([("r1", "p1", "alice")], edges, tombstone=counter_tombstones())
    assert targets[0].anonymous_ids == []
    assert targets[0].conflicts == {}
    assert events_match(shared_events(), project_sets(targets)).to_pylist() == expected


def test_a_shared_id_never_becomes_a_sole_anonymous_id_or_conflict_even_when_carried():
    carried = Target("p1", "alice", ["r0"], anonymous_ids=[COOKIELESS], conflicts={COOKIELESS: "hapsu:erased:x"})
    targets = resolve_targets(
        [("r1", "p1", "alice")],
        [Edge("p1", COOKIELESS, "alice", "identify")],
        carried=[carried],
        tombstone=counter_tombstones(),
        prior_anonymous={("p1", "alice"): [COOKIELESS]},
        prior_conflicts={("p1", "alice"): {COOKIELESS: "hapsu:erased:y"}},
    )
    assert targets[0].anonymous_ids == []
    assert targets[0].conflicts == {}
    # Even a target whose sets still named it (a plan from before #252) deletes no shared row.
    stale = Target("p1", "alice", ["r0"], anonymous_ids=[COOKIELESS])
    assert events_match(shared_events(), project_sets([stale])).to_pylist() == [
        False,
        False,
        False,
        True,
        False,
        False,
        False,
    ]


def test_an_erased_users_own_sentinel_edge_is_deleted_not_tombstoned():
    targets = resolve_targets(
        [("r1", "p1", "alice")],
        [Edge("p1", COOKIELESS, "alice", "identify"), Edge("p1", COOKIELESS, "bob", "identify")],
        tombstone=counter_tombstones(),
    )
    table = pa.table(
        {
            "project_id": ["p1", "p1"],
            "from_id": [COOKIELESS, COOKIELESS],
            "to_id": ["alice", "bob"],
            "edge_type": ["identify", "identify"],
            "event_id": ["e1", "e2"],
        }
    )
    actions = edges_actions(table, project_sets(targets))
    assert actions.delete.to_pylist() == [True, False]
    assert actions.stone.to_pylist() == [False, False]


def test_a_shared_id_as_the_target_deletes_nothing():
    # The queue refuses it (gdpr_queue); if a target were built anyway, no shared row matches.
    targets = resolve_targets([("r1", "p1", COOKIELESS)], [], tombstone=counter_tombstones())
    assert events_match(shared_events(), project_sets(targets)).to_pylist() == [False] * 7
