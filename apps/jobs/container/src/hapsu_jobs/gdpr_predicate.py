"""Which rows a GDPR batch deletes. Pure logic over Arrow tables; no catalog access.

Brief 6.4 ("Deletion predicate & shared-device protection"), per request (project P, user U):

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
(an alias is stored in either direction depending on the protocol, so both ends count).

An anonymous ID that is also linked to another account (or to an existing tombstone) keeps
its `user_id IS NULL` rows (conservative shared-device protection). EVERY erased owner's
`from_id -> U` edge on a shared anonymous ID is rewritten to a per-target tombstone
(`to_id = event_id = "hapsu:erased:<random>"`), never silently deleted. Tombstoning every
erased owner makes shared-device erasure order-independent: erasing A then B, B then A, or
A and B together all preserve shared `user_id IS NULL` rows, delete each user's own
`user_id = U` / `distinct_id = U` rows, and prevent any later erasure from reinterpreting
a remaining owner as the sole owner. The shared MCP ordering `(received_at, tombstone-first,
to_id)` (filtering tombstone winners only after ranking) still keeps an earlier surviving
owner's attribution while blocking transfer once the first owner is erased. Operators who
explicitly want to erase a shared anonymous ID's `user_id IS NULL` rows can queue that
anonymous ID itself as the target (`from_id = target` deletes all of its edges, including
tombstones, and `distinct_id = target` deletes its `events` rows).

Carried targets from an earlier batch keep their resolved `anonymous_ids` and `conflicts`
sticky even if another account links a carried anonymous ID before open partitions close,
so deferred `user_id IS NULL` rows of the erased user are still deleted and never leak to
the new account.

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
    anonymous_ids: list[str] = field(default_factory=list)  # sole-owned anonymous IDs (sticky across carry-over)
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
    open then. Their earlier `anonymous_ids` and `conflicts` stay sticky (the edges that
    justified them may already be deleted, and a later account linking a carried sole ID
    before open partitions close must not drop it out of deletion and leak erased rows).
    Freshly observed shared anonymous IDs tombstone every erased owner's edge so shared-device
    erasure is conservative and order-independent.
    """
    by_key: dict[tuple[str, str], Target] = {}
    for request_id, project_id, user_id in requests:
        target = by_key.setdefault((project_id, user_id), Target(project_id, user_id, []))
        target.request_ids.append(request_id)
    carried_sole: dict[tuple[str, str], set[str]] = defaultdict(set)
    carried_conflicts: dict[tuple[str, str], dict[str, str]] = defaultdict(dict)
    for old in carried:
        key = (old.project_id, old.user_id)
        target = by_key.setdefault(key, Target(old.project_id, old.user_id, []))
        target.request_ids.extend(r for r in old.request_ids if r not in target.request_ids)
        carried_sole[key].update(old.anonymous_ids)
        for anon, token in old.conflicts.items():
            carried_conflicts[key].setdefault(anon, token)

    projects = {p for p, _ in by_key}
    # (P, id) -> everyone the ID is linked to: every to_id of its own edges, any type, and the
    # from_id of every alias edge that targets it (PostHog stores account -> anonymous ID).
    owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    attributed: dict[tuple[str, str], set[str]] = defaultdict(set)  # (P, to_id) -> from_ids via identify/observed
    attributed_anons: dict[str, set[str]] = defaultdict(set)  # P -> every from_id of an identify/observed edge
    non_attributing_to: dict[tuple[str, str], set[str]] = defaultdict(set)  # (P, to_id) -> from_ids via alias etc.
    user_ids: dict[str, set[str]] = defaultdict(set)  # P -> every to_id of an identify/observed edge

    for e in edges:
        if e.project_id not in projects:
            continue
        owners[(e.project_id, e.from_id)].add(e.to_id)
        if e.edge_type not in ATTRIBUTING_EDGE_TYPES:
            owners[(e.project_id, e.to_id)].add(e.from_id)
            non_attributing_to[(e.project_id, e.to_id)].add(e.from_id)
        if e.edge_type in ATTRIBUTING_EDGE_TYPES:
            user_ids[e.project_id].add(e.to_id)
            attributed[(e.project_id, e.to_id)].add(e.from_id)
            attributed_anons[e.project_id].add(e.from_id)

    for (project_id, user_id), target in sorted(by_key.items()):
        key = (project_id, user_id)
        sticky_sole = carried_sole.get(key, set())
        candidates = set(attributed.get(key, set())) | sticky_sole
        sole: set[str] = set()
        conflicts: dict[str, str] = dict(carried_conflicts.get(key, {}))
        for anon in sorted(candidates):
            if anon in user_ids[project_id] or anon == user_id:
                target.skipped_user_ids += 1
                continue
            if anon in conflicts:
                continue
            if anon in sticky_sole:
                # Already resolved as this target's sole anonymous ID in an earlier batch:
                # keep it sticky so deferred open-partition rows are still deleted even if
                # another account links the same anonymous ID before the partition closes.
                sole.add(anon)
                continue
            others = owners.get((project_id, anon), set()) - {user_id}
            if others:
                # Conservative, order-independent shared-device protection: preserve shared
                # user_id IS NULL rows and tombstone every erased owner's edge, never only
                # the first owner's.
                conflicts[anon] = tombstone()
            else:
                sole.add(anon)
        # Also tombstone shared non-attributing edges (`anon -> user` alias) when `anon` has
        # an attributing edge elsewhere, so erasing the alias-linked user first cannot turn
        # another owner into a sole owner.
        for anon in sorted(non_attributing_to.get(key, set()) - candidates):
            if anon not in attributed_anons[project_id]:
                continue
            if anon in user_ids[project_id] or anon == user_id or anon in conflicts:
                continue
            others = owners.get((project_id, anon), set()) - {user_id}
            if others:
                conflicts[anon] = tombstone()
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
