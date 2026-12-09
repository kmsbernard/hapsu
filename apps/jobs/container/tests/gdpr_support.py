"""GDPR test dataset and fakes, shared by the GDPR tests.

The dataset covers every case of brief 6.4 "삭제 술어 & 공용 기기 보호" for one target user
(`u-target` in project `p1`), with one row per case and the expected outcome in `delete`.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any

from pyiceberg.catalog import Catalog
from pyiceberg.table import Table
from support import at, create_table, records

from hapsu_jobs.maintenance import CompactionState

NAMESPACE = "hapsu"
OWNER = "wf-instance-a"  # one Workflow instance: every container it starts uses the same owner
NOW =datetime(2026, 11, 29, 10, 0, tzinfo=UTC)  # closed: days up to 2026-11-26
OLD = date(2026, 10, 1)
OLD2 = date(2026, 11, 26)  # the newest closed day
OPEN = date(2026, 11, 27)  # ended 34 hours before NOW: deferred
TODAY = NOW.date()

TARGET = "u-target"
OTHER = "u-other"
THIRD = "u-third"
SOLE = "anon-sole"  # linked to the target only: rows with user_id NULL are deleted
SHARED = "anon-shared"  # linked to target and other: a conflict, NULL rows kept
ALIAS = "anon-alias"  # linked to the target by an alias edge only: not attributed
ANON_OTHER = "anon-other"

# (case, project, distinct_id, user_id, anonymous_id, protocol, day, delete?)
EVENT_CASES: list[tuple[str, str, str, str | None, str | None, str, date, bool]] = [
    ("segment identified row", "p1", TARGET, TARGET, SOLE, "segment", OLD, True),
    ("segment anonymous row of a sole-owner anon ID", "p1", SOLE, None, SOLE, "segment", OLD, True),
    ("segment row of another user", "p1", OTHER, OTHER, None, "segment", OLD, False),
    ("posthog $identify row", "p1", TARGET, TARGET, SOLE, "posthog", OLD, True),
    ("posthog ordinary row after identify, user_id NULL", "p1", TARGET, None, None, "posthog", OLD, True),
    ("posthog anonymous row of a sole-owner anon ID", "p1", SOLE, None, None, "posthog", OLD2, True),
    ("shared device anon row, user_id NULL (conflict)", "p1", SHARED, None, None, "posthog", OLD, False),
    ("shared device row that names the target", "p1", SHARED, TARGET, None, "posthog", OLD2, True),
    ("sole anon ID row naming a different user", "p1", SOLE, THIRD, None, "posthog", OLD, False),
    ("other user's ordinary row", "p1", OTHER, None, None, "posthog", OLD2, False),
    ("alias-only anon ID row", "p1", ALIAS, None, None, "posthog", OLD, False),
    ("same user ID in another project", "p2", TARGET, TARGET, None, "segment", OLD, False),
    ("anon ID of another user", "p1", ANON_OTHER, None, None, "posthog", OLD2, False),
    ("target row in a partition that is still open", "p1", TARGET, TARGET, None, "segment", OPEN, False),
    ("target row today", "p1", TARGET, None, None, "posthog", TODAY, False),
]

# (case, project, from_id, to_id, edge_type, received hour, day, outcome) outcome: keep/delete/tombstone
EDGE_CASES: list[tuple[str, str, str, str, str, int, date, str]] = [
    ("sole anon -> target", "p1", SOLE, TARGET, "identify", 1, OLD, "delete"),
    ("shared anon -> target (first link)", "p1", SHARED, TARGET, "identify", 2, OLD, "tombstone"),
    ("shared anon -> other (second link)", "p1", SHARED, OTHER, "identify", 5, OLD, "keep"),
    ("cycle: target -> other", "p1", TARGET, OTHER, "identify", 6, OLD2, "delete"),
    ("cycle: other -> target", "p1", OTHER, TARGET, "identify", 7, OLD2, "delete"),
    ("other user's anon ID", "p1", ANON_OTHER, OTHER, "identify", 8, OLD2, "keep"),
    ("alias edge to target", "p1", ALIAS, TARGET, "alias", 9, OLD, "delete"),
    ("same IDs in another project", "p2", SOLE, TARGET, "identify", 1, OLD, "keep"),
]


def event_rows(table: Table, cases=EVENT_CASES) -> Any:
    rows = []
    for i, (case, project, distinct_id, user_id, anon, protocol, day, _delete) in enumerate(cases):
        rows.append(
            {
                "__ingest_ts": at(day, 12, i % 60),
                "project_id": project,
                "event_id": f"ev-{i:02d}",
                "event_name": case,
                "distinct_id": distinct_id,
                "user_id": user_id,
                "anonymous_id": anon,
                "source_protocol": protocol,
            }
        )
    return records(table, rows)


def edge_rows(table: Table, cases=EDGE_CASES) -> Any:
    rows = []
    for i, (case, project, from_id, to_id, edge_type, hour, day, _outcome) in enumerate(cases):
        rows.append(
            {
                "__ingest_ts": at(day, hour),
                "received_at": at(day, hour),
                "occurred_at": at(day, hour),
                "project_id": project,
                "from_id": from_id,
                "to_id": to_id,
                "edge_type": edge_type,
                "event_id": f"edge-{i:02d}-{case}",
            }
        )
    return records(table, rows)


def seed(catalog: Catalog) -> dict[str, Table]:
    """Both tables with one file per partition day, as Pipelines would leave them."""
    events = create_table(catalog, NAMESPACE, "events")
    edges = create_table(catalog, NAMESPACE, "identity_edges")
    for table, arrow in ((events, event_rows(events)), (edges, edge_rows(edges))):
        days = sorted({ts.date() for ts in arrow["__ingest_ts"].to_pylist()})
        for day in days:
            mask = [ts.date() == day for ts in arrow["__ingest_ts"].to_pylist()]
            table.append(arrow.filter(mask))
    return {"events": events, "identity_edges": edges}


def queue_doc(*requests: tuple[str, str, str], requested_at: str = "2026-11-20T09:00:00Z") -> bytes:
    return json.dumps(
        {
            "format": "hapsu-gdpr-queue",
            "version": 1,
            "requests": [
                {"request_id": rid, "project_id": p, "user_id": u, "requested_at": requested_at} for rid, p, u in requests
            ],
        }
    ).encode()


TARGET_QUEUE = queue_doc(("req-1", "p1", TARGET))


def first_edge_owner(edges: list[dict[str, Any]], project: str, from_id: str) -> str | None:
    """The standard interpretation (brief 6.3): first identify/observed edge by
    (received_at, tombstone-first, to_id), unless from_id is itself a user ID (the
    target of an identify/observed edge; an alias edge does not count).
    Returns the winning tombstone too, so tests can check its blocking effect."""
    project_edges = [e for e in edges if e["project_id"] == project]
    if from_id in {e["to_id"] for e in project_edges if e["edge_type"] in ("identify", "observed")}:
        return None
    links = sorted(
        (e for e in project_edges if e["from_id"] == from_id and e["edge_type"] in ("identify", "observed")),
        key=lambda e: (e["received_at"], 0 if e["to_id"].startswith("hapsu:erased:") else 1, e["to_id"]),
    )
    return links[0]["to_id"] if links else None


@dataclass
class FakeMaintenance:
    """In-memory compaction settings with a call log; `running` reports runs in progress."""

    states: dict[str, CompactionState] = field(default_factory=dict)
    calls: list[tuple[str, ...]] = field(default_factory=list)
    running_polls: int = 0
    fail_on: set[str] = field(default_factory=set)

    def get_compaction(self, namespace: str, table: str) -> CompactionState:
        self.calls.append(("get", table))
        if "get" in self.fail_on:
            raise RuntimeError("maintenance API down")
        current = self.states.setdefault(table, CompactionState("enabled", "128", "scheduled"))
        if current.state == "disabled" and self.running_polls != 0:  # negative: forever
            self.running_polls -= 1 if self.running_polls > 0 else 0
            return CompactionState("disabled", current.target_size_mb, "running")
        return current

    def set_compaction(self, namespace: str, table: str, state: str, target_size_mb: str | None = None) -> None:
        self.calls.append(("set", table, state))
        if f"set-{state}" in self.fail_on:
            raise RuntimeError("maintenance API down")
        old = self.states.get(table, CompactionState("enabled", "128", "scheduled"))
        reason = "scheduled" if state == "enabled" else "disabled"
        self.states[table] = CompactionState(state, target_size_mb or old.target_size_mb, reason)

    def state_of(self, table: str) -> str:
        return self.states[table].state


@dataclass
class FakeClock:
    """The store's clock (R2's Date / Last-Modified), advanced by tests to expire a lease."""

    now: float = 1_800_000_000.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class RecordingStore:
    """Wraps a store and logs every write, to prove that a read-only unit wrote nothing."""

    def __init__(self, inner: Any) -> None:
        self.inner = inner
        self.writes: list[tuple[str, str]] = []

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)

    def get(self, key: str) -> Any:
        return self.inner.get(key)

    def put(self, key: str, data: bytes, **kw: Any) -> str:
        self.writes.append(("put", key))
        return self.inner.put(key, data, **kw)

    def delete(self, key: str) -> None:
        self.writes.append(("delete", key))
        self.inner.delete(key)


def snapshot_ids(tables: dict[str, Table]) -> dict[str, int | None]:
    out = {}
    for name, t in tables.items():
        t.refresh()
        snap = t.current_snapshot()
        out[name] = snap.snapshot_id if snap else None
    return out


def later(days: int) -> datetime:
    return NOW + timedelta(days=days)
