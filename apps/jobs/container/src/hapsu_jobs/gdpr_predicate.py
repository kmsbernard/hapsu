"""Which rows a GDPR batch deletes. Pure logic over Arrow tables; no catalog access.

Brief 6.4 ("Deletion predicate & shared-device protection"), per request (project P, user U):

    events:  project_id = P
             AND distinct_id_kind IS DISTINCT FROM 'group'
             AND distinct_id_kind IS DISTINCT FROM 'shared'
                 (NULL and unknown kinds are erased; for validated rows this is the person kinds)
             AND distinct_id NOT IN SHARED_DISTINCT_IDS
             AND (
                 distinct_id = U
              OR user_id = U
              OR (distinct_id IN sole_anonymous_ids(P, U) AND user_id IS NULL))

Person kinds only (#252): `shared` rows (a distinct_id many visitors share, such as PostHog
cookieless_mode's `$posthog_cookieless`) belong to no one and are never deleted by a user's
erasure, and neither are rows stored before that kind existed, which keep `$posthog_cookieless`
under 'anonymous'. Edges with a shared ID on either side (stored by 0.1.0-rc.2 or earlier) are
ignored when resolving targets, so a shared ID is never a sole anonymous ID or a tombstoned
conflict; an erased user's own such edge is still deleted with the user's other edges. A queued
request naming a shared ID is refused when the queue is read (gdpr_queue), so the job fails closed.

Synthetic group actors (`distinct_id_kind = 'group'`, i.e., Mixpanel `/groups` rows and PostHog
`$groupidentify` rows whose `distinct_id` is `$<group_type>_<group_key>`) are excluded so
erasing a user account spelled identically to a group actor never deletes the group's row.
Segment `group` rows and PostHog JS/RN `$groupidentify` rows carrying a real person's
`distinct_id` keep a person `distinct_id_kind` (`user`/`anonymous`/`unknown`) and ARE deleted.

`sole_anonymous_ids(P, U)` follows the standard identity interpretation of brief 6.3:
an anonymous ID (identity_edges.from_id) whose identify/observed edges point to U, that
is not itself a user ID in P (`from_id NOT IN (SELECT to_id ... WHERE edge_type IN
('identify', 'observed'))`, the user→user cycle defence; being the target of an alias
edge does not make an ID a user ID, exactly as in the MCP `first_edge` reading), and that
has no edge of any type to anyone other than U, nor an alias edge from anyone other than U
(an alias is stored in either direction depending on the protocol, so both ends count).

An anonymous ID that is also linked to another account (or to an existing tombstone) keeps
its `user_id IS NULL` rows (conservative shared-device protection). EVERY erased owner's
edge on a shared anonymous ID is rewritten to a per-target tombstone
(`"hapsu:erased:<random>"`), never silently deleted: forward edges (`anon -> U`) rewrite
`to_id` and `event_id`; reverse non-attributing alias edges (`U -> anon`, e.g. PostHog
`$create_alias`) rewrite `from_id` and `event_id` while keeping `to_id = anon` and
`edge_type = 'alias'`. Tombstoning every erased owner makes shared-device erasure
order-independent across identify, observed, and both alias orientations: erasing A then B,
B then A, or A and B together all preserve shared `user_id IS NULL` rows, delete each user's
own `user_id = U` / `distinct_id = U` rows, and prevent any later erasure from reinterpreting
a remaining owner as the sole owner. The shared MCP ordering `(received_at, tombstone-first,
to_id)` (filtering tombstone winners only after ranking, over `identify`/`observed` edges
only) still keeps an earlier surviving owner's attribution while blocking transfer once the
first owner is erased. Operators who explicitly want to erase a shared anonymous ID's
`user_id IS NULL` rows can queue that anonymous ID itself as the target (deleting every
`events` row with `distinct_id = target` and every `identity_edges` row touching `target`,
including forward and reverse-alias tombstones).

Carried targets from an earlier batch keep their resolved `anonymous_ids` and `conflicts`
sticky ahead of current-graph conflict and cycle-defense checks even if another account
links or targets a carried anonymous ID before open partitions close, so deferred
`user_id IS NULL` rows of the erased user are still deleted and never leak to the new
account.

    identity_edges:  project_id = P AND (from_id = U OR to_id = U)  -> delete, except
                     to_id = U AND from_id IN conflicts(P, U) AND from_id is not a target
                       -> tombstone (to_id, event_id)
                     from_id = U AND to_id IN conflicts(P, U) AND to_id is not a target
                       AND edge_type NOT IN ('identify', 'observed')
                       -> tombstone (from_id, event_id)
"""

from __future__ import annotations

import secrets
from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, NamedTuple

import pyarrow as pa
import pyarrow.compute as pc

from .shared_ids import NON_PERSON_KINDS, SHARED_DISTINCT_IDS, is_shared_id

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
    existing_tombstones: Mapping[tuple[str, str, str], str] | None = None,
    prior_anonymous: Mapping[tuple[str, str], Iterable[str]] | None = None,
    prior_conflicts: Mapping[tuple[str, str], Mapping[str, str]] | None = None,
) -> list[Target]:
    """Resolve (request_id, project_id, user_id) requests against the current edges.

    `carried` are targets of an earlier batch that still had rows in partitions that were
    open then. Their earlier `anonymous_ids` and `conflicts` stay sticky (the edges that
    justified them may already be deleted, and a later account linking a carried sole ID
    before open partitions close must not drop it out of deletion and leak erased rows).
    Freshly observed shared anonymous IDs tombstone every erased owner's edge so shared-device
    erasure is conservative and order-independent.

    `prior_anonymous` and `prior_conflicts` supply the fresh anonymous candidates and
    conflict tombstones already resolved when an open batch was first planned. On resume,
    retained fresh ownership and conflict evidence are folded into the shared project/device
    ownership maps (`owners` and `attributed_anons`) before resolving every target, so:
    - previously claimed fresh anonymous IDs whose supporting edge expired (e.g. via TTL)
      remain candidates while still passing through current-graph cycle-defense and
      shared-owner checks;
    - another target in the same batch that later links the same device (via identify,
      observed, forward alias, or reverse alias) sees the prior owner and treats the device
      as shared (preserving `user_id IS NULL` rows and tombstoning every erased owner's edge)
      rather than sole-owned; and
    - prior conflicts keep their tombstone tokens instead of being downgraded to sole
      ownership if another owner's older edge expired.

    `existing_tombstones` maps `(project_id, user_id, anon_id)` to a previously assigned
    tombstone token so re-resolving an open batch on resume keeps unchanged conflict tokens
    stable instead of churning them.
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
    non_attributing: dict[tuple[str, str], set[str]] = defaultdict(set)  # (P, id) -> peers via alias (either direction)
    user_ids: dict[str, set[str]] = defaultdict(set)  # P -> every to_id of an identify/observed edge

    for e in edges:
        if e.project_id not in projects:
            continue
        if is_shared_id(e.from_id) or is_shared_id(e.to_id):
            continue  # a shared ID links no one (#252)
        owners[(e.project_id, e.from_id)].add(e.to_id)
        if e.edge_type not in ATTRIBUTING_EDGE_TYPES:
            owners[(e.project_id, e.to_id)].add(e.from_id)
            non_attributing[(e.project_id, e.to_id)].add(e.from_id)
            non_attributing[(e.project_id, e.from_id)].add(e.to_id)
        if e.edge_type in ATTRIBUTING_EDGE_TYPES:
            user_ids[e.project_id].add(e.to_id)
            attributed[(e.project_id, e.to_id)].add(e.from_id)
            attributed_anons[e.project_id].add(e.from_id)

    # Fold retained fresh attribution and conflict evidence into shared project/device ownership
    # before resolving any target, so TTL expiry of one owner's edge cannot let another target in
    # the same batch treat the device as sole-owned or skip tombstoning an alias edge.
    # Carried sole IDs stay excluded here to preserve their sticky Decision #78 semantics.
    if prior_anonymous is not None:
        for (project_id, owner_id), anons in prior_anonymous.items():
            if project_id not in projects:
                continue
            sticky = carried_sole.get((project_id, owner_id), ())
            for anon in anons:
                if anon in sticky:
                    continue
                owners[(project_id, anon)].add(owner_id)
                attributed_anons[project_id].add(anon)
    if prior_conflicts is not None:
        for (project_id, owner_id), conflict_map in prior_conflicts.items():
            if project_id not in projects:
                continue
            for anon, token in conflict_map.items():
                owners[(project_id, anon)].add(owner_id)
                if token:
                    owners[(project_id, anon)].add(token)
                attributed_anons[project_id].add(anon)

    for (project_id, user_id), target in sorted(by_key.items()):
        key = (project_id, user_id)
        sticky_sole = carried_sole.get(key, set())
        retained_candidates = set(prior_anonymous.get(key, ())) if prior_anonymous is not None else set()
        candidates = set(attributed.get(key, set())) | sticky_sole | retained_candidates
        sole: set[str] = set()
        conflicts: dict[str, str] = dict(carried_conflicts.get(key, {}))
        if prior_conflicts is not None:
            for anon, token in prior_conflicts.get(key, {}).items():
                if anon not in sticky_sole:
                    conflicts.setdefault(anon, token)
        def _token_for(anon_id: str) -> str:
            if existing_tombstones is not None:
                existing = existing_tombstones.get((project_id, user_id, anon_id))
                if existing is not None:
                    return existing
            return tombstone()

        candidates = {a for a in candidates if not is_shared_id(a)}
        conflicts = {a: t for a, t in conflicts.items() if not is_shared_id(a)}
        for anon in sorted(candidates):
            if anon in conflicts:
                continue
            if anon in sticky_sole:
                # Already resolved as this target's sole anonymous ID in an earlier batch:
                # keep it sticky ahead of fresh-graph cycle-defense/conflict checks so
                # deferred open-partition rows are still deleted even if another account
                # links or targets `anon` before the partition closes.
                sole.add(anon)
                continue
            if anon in user_ids[project_id] or anon == user_id:
                target.skipped_user_ids += 1
                continue
            others = owners.get((project_id, anon), set()) - {user_id}
            if others:
                # Conservative, order-independent shared-device protection: preserve shared
                # user_id IS NULL rows and tombstone every erased owner's edge, never only
                # the first owner's.
                conflicts[anon] = _token_for(anon)
            else:
                sole.add(anon)
        # Also tombstone shared non-attributing edges (`anon -> user` or reverse `user -> anon`
        # alias) when `anon` has an attributing edge elsewhere, so erasing the alias-linked
        # user first cannot turn another owner into a sole owner.
        for anon in sorted(non_attributing.get(key, set()) - candidates):
            if anon not in attributed_anons[project_id]:
                continue
            if anon in user_ids[project_id] or anon == user_id or anon in conflicts:
                continue
            others = owners.get((project_id, anon), set()) - {user_id}
            if others:
                conflicts[anon] = _token_for(anon)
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
    # Never a group actor or a shared ID (also when stored under 'anonymous' before #252).
    # Erasure deliberately uses the exclusion form (spec 6.4, PM decision on #252 review F5): a
    # matching row whose distinct_id_kind is NULL or a value outside the schema's list is erased,
    # because under-deletion is the worse error. Counting and timeline tools keep the strict
    # person-kind allowlist instead. The stream column is a plain string; the row validators allow
    # only the schema's listed values before send(), so for validated rows both forms agree.
    # Pinned by tests/test_person_rule_matrix.py against tests/person_rule_matrix.json.
    person = pc.and_(
        pc.invert(_is_in(table["distinct_id_kind"], NON_PERSON_KINDS)),
        pc.invert(_is_in(table["distinct_id"], SHARED_DISTINCT_IDS)),
    )
    for project_id, s in sets.items():
        in_project = pc.fill_null(pc.equal(table["project_id"], project_id), False)
        user_null = pc.is_null(table["user_id"])
        row = pc.or_(
            pc.or_(_is_in(table["distinct_id"], s.user_ids), _is_in(table["user_id"], s.user_ids)),
            pc.and_(_is_in(table["distinct_id"], s.anonymous_ids), user_null),
        )
        mask = pc.or_(mask, pc.and_(pc.and_(in_project, person), row))
    return mask


class EdgeActions(NamedTuple):
    """Per-row actions for `identity_edges`.

    - `delete`: rows to remove completely.
    - `stone_to`: forward conflict rows (`anon -> target`) whose `to_id` and `event_id`
      are replaced with `values`.
    - `stone_from`: reverse alias conflict rows (`target -> anon`, non-attributing edge)
      whose `from_id` and `event_id` are replaced with `values`.
    - `values`: tombstone token aligned with `table` (`None` on non-tombstoned rows).
    """

    delete: pa.ChunkedArray
    stone_to: pa.ChunkedArray
    stone_from: pa.ChunkedArray
    values: pa.Array

    @property
    def stone(self) -> pa.ChunkedArray:
        return pc.or_(self.stone_to, self.stone_from)


def edges_actions(table: pa.Table, sets: dict[str, ProjectSets]) -> EdgeActions:
    """For `identity_edges` rows: (delete mask, forward tombstone mask, reverse tombstone mask, values).

    Delete wins over tombstone whenever both endpoints are targets (or on any attributing
    edge whose `from_id` is a target): a target's own identifier is never retained.
    """
    n = table.num_rows
    delete = _false(n)
    stone_to = _false(n)
    stone_from = _false(n)
    values: list[str | None] = [None] * n
    if "edge_type" in table.column_names:
        edge_type = table["edge_type"]
        is_non_attributing = pc.and_(
            pc.is_valid(edge_type),
            pc.invert(_is_in(edge_type, ATTRIBUTING_EDGE_TYPES)),
        )
    else:
        is_non_attributing = _false(n)
    for project_id, s in sets.items():
        in_project = pc.fill_null(pc.equal(table["project_id"], project_id), False)
        from_target = pc.and_(in_project, _is_in(table["from_id"], s.user_ids))
        to_target = pc.and_(in_project, _is_in(table["to_id"], s.user_ids))
        if s.tombstones:
            wanted = sorted(f"{owner}\x00{anon}" for owner, anon in s.tombstones)
            fwd_keys = pc.binary_join_element_wise(
                table["to_id"].cast(pa.string()), table["from_id"].cast(pa.string()), "\x00"
            )
            hit_to = pc.and_(pc.and_(to_target, pc.invert(from_target)), _is_in(fwd_keys, wanted))
            for i, (is_hit, key) in enumerate(zip(hit_to.to_pylist(), fwd_keys.to_pylist(), strict=True)):
                if is_hit:
                    owner_id, anon_id = key.split("\x00", 1)
                    values[i] = s.tombstones[(owner_id, anon_id)]

            rev_keys = pc.binary_join_element_wise(
                table["from_id"].cast(pa.string()), table["to_id"].cast(pa.string()), "\x00"
            )
            hit_from = pc.and_(
                pc.and_(pc.and_(from_target, pc.invert(to_target)), is_non_attributing),
                _is_in(rev_keys, wanted),
            )
            for i, (is_hit, key) in enumerate(zip(hit_from.to_pylist(), rev_keys.to_pylist(), strict=True)):
                if is_hit:
                    owner_id, anon_id = key.split("\x00", 1)
                    values[i] = s.tombstones[(owner_id, anon_id)]
        else:
            hit_to = _false(n)
            hit_from = _false(n)
        hit = pc.or_(hit_to, hit_from)
        stone_to = pc.or_(stone_to, hit_to)
        stone_from = pc.or_(stone_from, hit_from)
        delete = pc.or_(delete, pc.and_(pc.or_(from_target, to_target), pc.invert(hit)))
    return EdgeActions(delete, stone_to, stone_from, pa.array(values, type=pa.string()))


def apply_tombstones(
    table: pa.Table,
    stone_to: pa.ChunkedArray,
    values: pa.Array,
    stone_from: pa.ChunkedArray | None = None,
) -> pa.Table:
    """Replace `to_id` (on `stone_to`), `from_id` (on `stone_from`), and `event_id` (on either)
    with the tombstone token in `values`.

    Masks and `values` are aligned with `table` (apply before filtering out deletions).
    """
    has_to = bool(pc.any(stone_to).as_py())
    has_from = bool(stone_from is not None and pc.any(stone_from).as_py())
    if not has_to and not has_from:
        return table
    out = table
    if has_to:
        idx = out.schema.get_field_index("to_id")
        column = out["to_id"]
        out = out.set_column(idx, out.schema.field(idx), pc.if_else(stone_to, values.cast(column.type), column))
    if has_from:
        assert stone_from is not None
        idx = out.schema.get_field_index("from_id")
        column = out["from_id"]
        out = out.set_column(idx, out.schema.field(idx), pc.if_else(stone_from, values.cast(column.type), column))
    any_stone = pc.or_(stone_to, stone_from) if has_from and stone_from is not None else stone_to
    idx = out.schema.get_field_index("event_id")
    column = out["event_id"]
    out = out.set_column(idx, out.schema.field(idx), pc.if_else(any_stone, values.cast(column.type), column))
    return out
