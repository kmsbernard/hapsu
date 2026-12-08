"""Which rows a GDPR batch deletes. Pure logic over Arrow tables; no catalog access.

Brief 6.4 ("삭제 술어 & 공용 기기 보호"), per request (project P, user U):

    events:  project_id = P AND (
                 distinct_id = U
              OR user_id = U
              OR (distinct_id IN sole_anonymous_ids(P, U) AND user_id IS NULL))

`sole_anonymous_ids(P, U)` follows the standard identity interpretation of brief 6.3:
an anonymous ID (identity_edges.from_id) whose identify/observed edges point to U, that
is not itself a user ID in P (`from_id NOT IN (SELECT to_id ... WHERE edge_type IN
('identify', 'observed'))`, the user→user cycle defence; being the target of an alias
edge does not make an ID a user ID, exactly as in the MCP `first_edge` reading), and that
has no edge of any type to anyone other than U, nor an alias edge from anyone other than U
(an alias is stored in either direction depending on the protocol, so both ends count). An anonymous ID that is
also linked to another account keeps its `user_id IS NULL` rows (shared-device protection).
Only when U is the first attributing owner are its edges rewritten to a per-ID tombstone
(`to_id = event_id = "hapsu:erased:<random>"`); later owners' edges are deleted. The
tombstone keeps U's identifier out of the table while the anonymous ID stays linked to a
non-person placeholder, so the standard first-edge interpretation cannot re-attribute it
to the remaining user (brief: "B가 유일 소유자로 재해석되지 않도록 ... 미귀속 처리"). The
shared ordering is (received_at, tombstone-first, to_id), with tombstone winners filtered
only after ranking. Shared NULL events stay protected even if all owners are batch targets.

    identity_edges:  project_id = P AND (from_id = U OR to_id = U)  -> delete, except
                     to_id = U AND from_id IN conflicts(P, U) AND from_id is not a target -> tombstone
"""

from __future__ import annotations

import secrets
from collections import defaultdict
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import pyarrow as pa
import pyarrow.compute as pc

ATTRIBUTING_EDGE_TYPES = frozenset({"identify", "observed"})
TOMBSTONE_PREFIX = "hapsu:erased:"


def new_tombstone() -> str:
    return TOMBSTONE_PREFIX + secrets.token_hex(8)


@dataclass(frozen=True)
class Edge:
    project_id: str
    from_id: str
    to_id: str
    edge_type: str
    received_at: datetime = datetime.min.replace(tzinfo=UTC)


@dataclass
class Target:
    """One user to delete in one project, with the resolution used for every partition."""

    project_id: str
    user_id: str
    request_ids: list[str]
    anonymous_ids: list[str] = field(default_factory=list)  # sole, first-linked owner is the target
    conflicts: dict[str, str] = field(default_factory=dict)  # anonymous ID -> tombstone
    skipped_user_ids: int = 0  # from_ids linked to the target that are themselves user IDs

    def as_dict(self) -> dict[str, Any]:
        return {
            "project_id": self.project_id,
            "user_id": self.user_id,
            "request_ids": list(self.request_ids),
            "anonymous_ids": sorted(self.anonymous_ids),
            "conflicts": dict(sorted(self.conflicts.items())),
            "skipped_user_ids": self.skipped_user_ids,
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> Target:
        return cls(
            project_id=raw["project_id"],
            user_id=raw["user_id"],
            request_ids=list(raw["request_ids"]),
            anonymous_ids=list(raw.get("anonymous_ids", [])),
            conflicts=dict(raw.get("conflicts", {})),
            skipped_user_ids=int(raw.get("skipped_user_ids", 0)),
        )


def resolve_targets(
    requests: Iterable[tuple[str, str, str]],
    edges: Iterable[Edge],
    *,
    carried: Iterable[Target] = (),
    tombstone: Callable[[], str] = new_tombstone,
) -> list[Target]:
    """Resolve (request_id, project_id, user_id) requests against the current edges.

    `carried` are targets of an earlier batch that still had rows in partitions that were
    open then. Their earlier resolution is reused (the edges that justified it may already
    be deleted), re-checked against the current edges: an ID that has meanwhile been linked
    to someone else becomes a conflict.
    """
    by_key: dict[tuple[str, str], Target] = {}
    for request_id, project_id, user_id in requests:
        target = by_key.setdefault((project_id, user_id), Target(project_id, user_id, []))
        target.request_ids.append(request_id)
    carried_by_key: dict[tuple[str, str], Target] = {}
    for old in carried:
        key = (old.project_id, old.user_id)
        target = by_key.setdefault(key, Target(old.project_id, old.user_id, []))
        target.request_ids.extend(r for r in old.request_ids if r not in target.request_ids)
        carried_by_key[key] = old

    projects = {p for p, _ in by_key}
    # (P, id) -> everyone the ID is linked to: every to_id of its own edges, any type, and the
    # from_id of every alias edge that targets it (PostHog stores account -> anonymous ID).
    owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    attributed: dict[tuple[str, str], set[str]] = defaultdict(set)  # (P, to_id) -> from_ids via identify/observed
    user_ids: dict[str, set[str]] = defaultdict(set)  # P -> every to_id of an identify/observed edge
    first: dict[tuple[str, str], Edge] = {}

    def order(e: Edge) -> tuple[datetime, int, str]:
        return (e.received_at, 0 if e.to_id.startswith(TOMBSTONE_PREFIX) else 1, e.to_id)

    for e in edges:
        if e.project_id not in projects:
            continue
        owners[(e.project_id, e.from_id)].add(e.to_id)
        if e.edge_type not in ATTRIBUTING_EDGE_TYPES:
            owners[(e.project_id, e.to_id)].add(e.from_id)
        if e.edge_type in ATTRIBUTING_EDGE_TYPES:
            user_ids[e.project_id].add(e.to_id)
            attributed[(e.project_id, e.to_id)].add(e.from_id)
            key = (e.project_id, e.from_id)
            if key not in first or order(e) < order(first[key]):
                first[key] = e

    for (project_id, user_id), target in sorted(by_key.items()):
        old = carried_by_key.get((project_id, user_id))
        candidates = set(attributed.get((project_id, user_id), set()))
        if old is not None:
            candidates |= set(old.anonymous_ids)
        sole: set[str] = set()
        conflicts: dict[str, str] = dict(old.conflicts) if old is not None else {}
        for anon in sorted(candidates):
            if anon in user_ids[project_id] or anon == user_id:
                target.skipped_user_ids += 1
                continue
            others = owners.get((project_id, anon), set()) - {user_id}
            if others or anon in conflicts:
                winner = first.get((project_id, anon))
                # Shared-device NULL rows stay protected even when all owners are in
                # this batch. Only the first owner leaves a blocking tombstone; later
                # owners' edges are deleted, never promoted ahead of the first owner.
                if anon in conflicts or (winner is not None and winner.to_id == user_id):
                    if anon not in conflicts:
                        conflicts[anon] = tombstone()
            else:
                sole.add(anon)
        target.anonymous_ids = sorted(sole)
        target.conflicts = dict(sorted(conflicts.items()))
    return [by_key[k] for k in sorted(by_key)]


@dataclass(frozen=True)
class ProjectSets:
    user_ids: frozenset[str]
    anonymous_ids: frozenset[str]
    # (to_id, from_id) -> tombstone, for edges kept as tombstones
    tombstones: dict[tuple[str, str], str]


def project_sets(targets: Iterable[Target]) -> dict[str, ProjectSets]:
    users: dict[str, set[str]] = defaultdict(set)
    anons: dict[str, set[str]] = defaultdict(set)
    stones: dict[str, dict[tuple[str, str], str]] = defaultdict(dict)
    for t in targets:
        users[t.project_id].add(t.user_id)
        anons[t.project_id].update(t.anonymous_ids)
        for anon, token in t.conflicts.items():
            stones[t.project_id][(t.user_id, anon)] = token
    return {
        p: ProjectSets(frozenset(users[p]), frozenset(anons[p]), stones[p])
        for p in sorted(set(users) | set(anons) | set(stones))
    }


def _is_in(column: pa.ChunkedArray, values: Iterable[str]) -> pa.ChunkedArray:
    value_set = pa.array(sorted(values), type=pa.string())
    return pc.fill_null(pc.is_in(column.cast(pa.string()), value_set=value_set), False)


def _false(n: int) -> pa.ChunkedArray:
    return pa.chunked_array([pa.array([False] * n, type=pa.bool_())])


def events_match(table: pa.Table, sets: dict[str, ProjectSets]) -> pa.ChunkedArray:
    """Boolean mask of the `events` rows to delete. Never null."""
    mask = _false(table.num_rows)
    for project_id, s in sets.items():
        in_project = pc.fill_null(pc.equal(table["project_id"], project_id), False)
        user_null = pc.is_null(table["user_id"])
        row = pc.or_(
            pc.or_(_is_in(table["distinct_id"], s.user_ids), _is_in(table["user_id"], s.user_ids)),
            pc.and_(_is_in(table["distinct_id"], s.anonymous_ids), user_null),
        )
        mask = pc.or_(mask, pc.and_(in_project, row))
    return mask


def edges_actions(table: pa.Table, sets: dict[str, ProjectSets]) -> tuple[pa.ChunkedArray, pa.ChunkedArray, pa.Array]:
    """For `identity_edges` rows: (delete mask, tombstone mask, tombstone value per row).

    Delete wins over tombstone when from_id is itself a target: that row carries the
    target's own identifier.
    """
    n = table.num_rows
    delete = _false(n)
    stone = _false(n)
    values: list[str | None] = [None] * n
    for project_id, s in sets.items():
        in_project = pc.fill_null(pc.equal(table["project_id"], project_id), False)
        from_target = pc.and_(in_project, _is_in(table["from_id"], s.user_ids))
        to_target = pc.and_(in_project, _is_in(table["to_id"], s.user_ids))
        if s.tombstones:
            keys = pc.binary_join_element_wise(table["to_id"].cast(pa.string()), table["from_id"].cast(pa.string()), "\x00")
            wanted = sorted(f"{to}\x00{frm}" for to, frm in s.tombstones)
            hit = pc.and_(pc.and_(to_target, pc.invert(from_target)), _is_in(keys, wanted))
            for i, (is_hit, key) in enumerate(zip(hit.to_pylist(), keys.to_pylist(), strict=True)):
                if is_hit:
                    to_id, from_id = key.split("\x00", 1)
                    values[i] = s.tombstones[(to_id, from_id)]
        else:
            hit = _false(n)
        stone = pc.or_(stone, hit)
        delete = pc.or_(delete, pc.and_(pc.or_(from_target, to_target), pc.invert(hit)))
    return delete, stone, pa.array(values, type=pa.string())


def apply_tombstones(table: pa.Table, stone: pa.ChunkedArray, values: pa.Array) -> pa.Table:
    """Replace to_id and event_id with the tombstone on the rows marked in `stone`.

    `stone` and `values` are aligned with `table` (apply before filtering out deletions).
    """
    if not pc.any(stone).as_py():
        return table
    out = table
    for name in ("to_id", "event_id"):
        idx = out.schema.get_field_index(name)
        column = out[name]
        replaced = pc.if_else(stone, values.cast(column.type), column)
        out = out.set_column(idx, out.schema.field(idx), replaced)
    return out
