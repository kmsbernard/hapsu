"""Outcomes of the shared-anonymous-ID GDPR predicate. No catalog, no network.

The regression tests in packages/checks spawn this and assert order-independent
conservative shared-device erasure and sticky carried anonymous IDs (issue #78).
The weekly job calls the same functions (resolve_targets, events_match, edges_actions).
"""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import pyarrow as pa
import pyarrow.compute as pc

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

T0 = datetime(2026, 1, 1, tzinfo=UTC)


def _events():
    return pa.table(
        {
            "project_id": ["p"],
            "distinct_id": ["d"],
            "distinct_id_kind": ["anonymous"],
            "user_id": pa.array([None], type=pa.string()),
        }
    )


def _edge_table(edges: list[Edge]) -> pa.Table:
    return pa.Table.from_pylist(
        [
            {
                "project_id": edge.project_id,
                "from_id": edge.from_id,
                "to_id": edge.to_id,
                "edge_type": edge.edge_type,
                "received_at": edge.received_at,
                "event_id": f"e-{edge.to_id}",
            }
            for edge in edges
        ]
    )


def _aware(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value


def _edges_from(rows: list[dict]) -> list[Edge]:
    return [
        Edge(
            row["project_id"],
            row["from_id"],
            row["to_id"],
            row["edge_type"],
            _aware(row["received_at"]),
        )
        for row in rows
    ]


def _step(edges: list[Edge], users: list[str]) -> tuple[bool, list[Edge]]:
    targets = resolve_targets(
        [(f"req-{u}", "p", u) for u in users],
        edges,
        tombstone=lambda: f"{TOMBSTONE_PREFIX}pin",
    )
    sets = project_sets(targets)
    deleted = bool(events_match(_events(), sets).to_pylist()[0])
    rows = _edge_table(edges)
    actions = edges_actions(rows, sets)
    kept = apply_tombstones(rows, actions.stone_to, actions.values, actions.stone_from).filter(
        pc.invert(actions.delete)
    ).to_pylist()
    return deleted, _edges_from(kept)


def erase_in_order(users: list[str]) -> dict:
    """d → A, then d → B. Erase `users` one request at a time, as separate batches."""
    edges = [
        Edge("p", "d", "A", "identify", T0),
        Edge("p", "d", "B", "identify", T0 + timedelta(hours=1)),
    ]
    event_deleted = False
    for user in users:
        deleted, edges = _step(edges, [user])
        event_deleted = event_deleted or deleted
    remaining = sorted(
        "tombstone" if edge.to_id.startswith(TOMBSTONE_PREFIX) else edge.to_id for edge in edges
    )
    return {"event_deleted": event_deleted, "remaining": remaining}


def _norm_id(value: str) -> str:
    return "tombstone" if value.startswith(TOMBSTONE_PREFIX) else value


def erase_alias_batches(initial_edges: list[Edge], batches: list[list[str]]) -> dict:
    edges = list(initial_edges)
    event_deleted = False
    for users in batches:
        deleted, edges = _step(edges, users)
        event_deleted = event_deleted or deleted
    remaining = sorted(f"{_norm_id(e.from_id)}->{_norm_id(e.to_id)}:{e.edge_type}" for e in edges)
    return {"event_deleted": event_deleted, "remaining": remaining}


def alias_suite(reverse: bool) -> dict:
    second = (
        Edge("p", "B", "d", "alias", T0 + timedelta(hours=1))
        if reverse
        else Edge("p", "d", "B", "alias", T0 + timedelta(hours=1))
    )
    initial = [Edge("p", "d", "A", "identify", T0), second]
    return {
        "erase_a_then_b": erase_alias_batches(initial, [["A"], ["B"]]),
        "erase_b_then_a": erase_alias_batches(initial, [["B"], ["A"]]),
        "erase_together": erase_alias_batches(initial, [["A", "B"]]),
    }


def carried_relink(edges: list[Edge]) -> dict:
    """An earlier batch already resolved d as solely A's, and those edges are gone.

    Before the open partition closes, new edges touch d. The carried target is resolved again.
    """
    old = Target("p", "A", ["req-1"], anonymous_ids=["d"])
    targets = resolve_targets(
        [],
        edges,
        carried=[old],
        tombstone=lambda: f"{TOMBSTONE_PREFIX}pin",
    )
    target = targets[0]
    deleted = bool(events_match(_events(), project_sets([target])).to_pylist()[0])
    return {
        "in_anonymous_ids": "d" in target.anonymous_ids,
        "in_conflicts": "d" in target.conflicts,
        "event_deleted": deleted,
    }


def main() -> None:
    print(
        json.dumps(
            {
                "erase_a_then_b": erase_in_order(["A", "B"]),
                "erase_b_then_a": erase_in_order(["B", "A"]),
                "forward_alias": alias_suite(reverse=False),
                "reverse_alias": alias_suite(reverse=True),
                "carried": carried_relink([Edge("p", "d", "C", "identify", T0 + timedelta(days=40))]),
                "carried_promoted_to_user_id": carried_relink(
                    [
                        Edge("p", "x", "d", "identify", T0 + timedelta(days=39)),
                        Edge("p", "d", "B", "identify", T0 + timedelta(days=40)),
                    ]
                ),
            }
        )
    )


if __name__ == "__main__":
    main()
