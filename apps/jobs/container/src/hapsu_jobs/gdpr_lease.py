"""Mutual exclusion for the GDPR job: one lease object, `lease.json`, under the GDPR prefix.

The Workflow's concurrency limit is not a lock (an instance waiting on a retry gives up its
slot, and an operator can start another by hand), so every unit that changes anything takes
this lease first, and the moments that can destroy data check it again right before they act
(gdpr.py: the catalog commit, every deletion of replacement files, every replacement write).

Protocol (R2 conditional PUT, the documented compare-and-swap; store.py):

- The document names an `owner` (the Workflow instance ID, passed as `--owner`), a random
  `session` per process, a `generation` that grows with every process that takes the lease,
  the open `batch_id` once plan knows it, the holder's `ttl_seconds`, and `state`
  (`held` or `released`). Every write is conditional on the ETag last read or written, so
  two processes can never both believe their write won.
- `start` (plan, operator abort, restore-compaction, run): free, released or expired lease ->
  take it; held by this owner -> continue it; live and held by another owner -> LeaseHeld,
  at once (a run refuses, it never waits).
- `continue` (pause, rewrite, commit, finalize, rollback abort): only this owner's lease,
  in any state (nobody else has touched the batch while the owner field is ours); another
  owner -> LeaseLost. A run that lost the lease never gets it back.
- Expiry is judged on the store's clock: a lease is expired when `server_now - modified_at`
  of the read (R2's `Date` and `Last-Modified`) exceeds the holder's `ttl_seconds` plus
  TAKEOVER_MARGIN_SECONDS. No container's clock is involved, so clock skew between
  containers does not matter.
- The holder trusts its lease until `start of its last successful write + ttl -
  HOLDER_MARGIN_SECONDS`, on its own monotonic clock. That write landed after it started, so
  the holder stops trusting the lease at least HOLDER_MARGIN + TAKEOVER_MARGIN seconds before
  any taker may take it. A heartbeat thread renews every ttl/3 while a unit runs.
- `fence()` renews (a conditional write) and then checks the deadline. Called right before a
  destructive moment, it proves that at that instant this process holds the lease and that
  nobody can take it for the next ttl - HOLDER_MARGIN seconds. Any other write to the lease,
  even by another process of the same owner, changes the ETag and fails this process's fence.

What the fence cannot exclude: a holder that stops for longer than its lease *after* a
successful fence and before its request reaches the catalog (or the request itself delayed
that long in flight). README "GDPR batch delete / Lease" states what follows from that.
"""

from __future__ import annotations

import json
import math
import re
import secrets
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from hapsu_jobs.report import utc_now_iso
from hapsu_jobs.store import ObjectStore, PreconditionFailed, StoreError

LEASE_KEY = "lease.json"
LEASE_FORMAT = "hapsu-gdpr-lease"
LEASE_VERSION = 1
LEASE_KINDS = ("gdpr", "import")
DEFAULT_LEASE_KIND = "gdpr"
DEFAULT_LEASE_SECONDS = 900.0
# Slack on the store's clock before a taker treats a lease as expired. Covers the
# second resolution of Date / Last-Modified and clock differences inside the store.
TAKEOVER_MARGIN_SECONDS = 30.0
# The holder stops trusting its lease this long before its own deadline.
HOLDER_MARGIN_SECONDS = 60.0
MIN_LEASE_SECONDS = 2 * (HOLDER_MARGIN_SECONDS + TAKEOVER_MARGIN_SECONDS)
# Workflows instance IDs: up to 100 characters of letters, digits, `-` and `_`.
OWNER_PATTERN = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$")
WRITE_ATTEMPTS = 4


class LeaseError(RuntimeError):
    """This process does not (or can no longer prove that it) hold the GDPR lease. Nothing
    was changed after the check that raised it."""

    status = "lease_unconfirmed"

    def __init__(self, message: str, lease: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.lease = lease


class LeaseHeld(LeaseError):
    """Another run holds a live lease; this run refuses instead of waiting."""

    status = "lease_refused"


class LeaseLost(LeaseError):
    """The lease belongs to another owner (or another process took it over): this run must
    not continue the batch."""

    status = "lease_lost"


def validate_owner(owner: str) -> str:
    if not OWNER_PATTERN.match(owner or ""):
        raise ValueError("owner must be 1-100 letters, digits, '-' or '_' (a Workflow instance ID)")
    return owner


@dataclass(frozen=True)
class LeaseInfo:
    """The lease object as read, with its age on the store's clock."""

    doc: dict[str, Any]
    etag: str
    age_s: float | None

    @property
    def owner(self) -> str:
        return str(self.doc.get("owner", ""))

    @property
    def kind(self) -> str:
        return str(self.doc.get("kind") or DEFAULT_LEASE_KIND)

    @property
    def released(self) -> bool:
        return self.doc.get("state") == "released"

    @property
    def ttl_s(self) -> float:
        return float(self.doc.get("ttl_seconds", DEFAULT_LEASE_SECONDS))

    def expired(self) -> bool:
        """True when a taker may take it. Without the store's times, never (conservative)."""
        if self.released:
            return True
        if self.age_s is None:
            return False
        return self.age_s > self.ttl_s + TAKEOVER_MARGIN_SECONDS

    def live(self) -> bool:
        return not self.expired()

    def summary(self) -> dict[str, Any]:
        """For status and error output. Owner and batch IDs only; never user identifiers."""
        state = "released" if self.released else ("expired" if self.expired() else "held")
        out: dict[str, Any] = {
            "state": state,
            "kind": self.kind,
            "owner": self.owner,
            "generation": self.doc.get("generation"),
            "batch_id": self.doc.get("batch_id"),
            "acquired_at": self.doc.get("acquired_at"),
            "ttl_s": self.ttl_s,
        }
        if self.age_s is not None:
            out["age_s"] = round(self.age_s, 1)
            if state == "held":
                out["takeover_possible_in_s"] = round(self.ttl_s + TAKEOVER_MARGIN_SECONDS - self.age_s, 1)
        return out


def read_lease(store: ObjectStore) -> LeaseInfo | None:
    obj = store.get(LEASE_KEY)
    if obj is None:
        return None
    try:
        doc = json.loads(obj.data)
    except ValueError:
        raise LeaseError("lease.json is not JSON; refusing to guess who holds it") from None
    if not isinstance(doc, dict) or doc.get("format") != LEASE_FORMAT or doc.get("version") != LEASE_VERSION:
        raise LeaseError("lease.json has an unknown format; refusing to guess who holds it")
    age = None if obj.modified_at is None or obj.server_now is None else obj.server_now - obj.modified_at
    return LeaseInfo(doc, obj.etag, age)


def _dump(doc: dict[str, Any]) -> bytes:
    return (json.dumps(doc, indent=2) + "\n").encode()


class Lease:
    """This process's hold on the lease. Thread-safe: the heartbeat renews beside the unit."""

    def __init__(
        self,
        store: ObjectStore,
        owner: str,
        *,
        kind: str = DEFAULT_LEASE_KIND,
        ttl_seconds: float = DEFAULT_LEASE_SECONDS,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        if kind not in LEASE_KINDS:
            raise ValueError(f"lease kind must be one of {LEASE_KINDS}, got {kind!r}")
        if ttl_seconds < MIN_LEASE_SECONDS:
            raise ValueError(f"lease must last at least {MIN_LEASE_SECONDS:.0f} s")
        self.store = store
        self.owner = validate_owner(owner)
        self.kind = kind
        self.ttl = float(ttl_seconds)
        self.monotonic = monotonic
        self.session = secrets.token_hex(8)
        self.doc: dict[str, Any] | None = None
        self.etag: str | None = None
        self.valid_until = -math.inf
        self.lost: str | None = None
        # Set when this acquisition took the lease from another owner: {owner, generation, state, age_s}.
        self.took_over: dict[str, Any] | None = None
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    # ------------------------------------------------------------------ acquire

    @property
    def generation(self) -> int:
        return int((self.doc or {}).get("generation", 0))

    @property
    def batch_id(self) -> str | None:
        return (self.doc or {}).get("batch_id")

    def _label(self) -> str:
        return "GDPR" if self.kind == "gdpr" else self.kind

    def acquire(self, mode: str, batch_id: str | None = None) -> None:
        """Take (`start`) or continue (`continue`) the lease, or raise LeaseHeld / LeaseLost."""
        if mode not in ("start", "continue"):
            raise ValueError(f"lease mode must be start or continue, got {mode!r}")
        label = self._label()
        for _ in range(WRITE_ATTEMPTS):
            info = read_lease(self.store)
            now = utc_now_iso()
            if info is None:
                if mode == "continue":
                    raise LeaseLost(f"run {self.owner} does not hold the {label} lease (there is none); run plan first")
                doc = self._new_doc(generation=1, acquired_at=now, batch_id=batch_id)
                if self._write(doc, create=True):
                    return
                continue
            if info.owner == self.owner:
                if info.kind != self.kind:
                    if mode == "continue":
                        raise LeaseLost(
                            f"run {self.owner} holds the lease for {info.kind}, not {self.kind}",
                            info.summary(),
                        )
                    if info.live():
                        raise LeaseHeld(
                            f"another {info.kind} run ({info.owner}) holds the lease; refusing to run beside it",
                            info.summary(),
                        )
                    # Released or expired lease from a different kind: take it over fresh.
                    doc = self._new_doc(generation=int(info.doc.get("generation", 0)) + 1, acquired_at=now, batch_id=batch_id)
                    doc["previous"] = {
                        "owner": info.owner,
                        "kind": info.kind,
                        "generation": info.doc.get("generation"),
                        "state": "released" if info.released else "expired",
                        "age_s": None if info.age_s is None else round(info.age_s, 1),
                    }
                    if self._write(doc, if_match=info.etag):
                        self.took_over = doc["previous"]
                        return
                    continue
                bound = info.doc.get("batch_id")
                if mode == "continue" and batch_id and bound and bound != batch_id:
                    raise LeaseLost(f"run {self.owner} holds the lease for batch {bound}, not {batch_id}", info.summary())
                doc = self._new_doc(
                    generation=int(info.doc.get("generation", 0)) + 1,
                    acquired_at=info.doc.get("acquired_at") or now,
                    batch_id=bound or batch_id,
                )
                if self._write(doc, if_match=info.etag):
                    return
                continue
            if mode == "continue":
                raise LeaseLost(
                    f"run {self.owner} no longer holds the {label} lease: {info.owner} took it; this run must stop",
                    info.summary(),
                )
            if info.live():
                raise LeaseHeld(
                    f"another {info.kind} run ({info.owner}) holds the lease; refusing to run beside it",
                    info.summary(),
                )
            doc = self._new_doc(generation=int(info.doc.get("generation", 0)) + 1, acquired_at=now, batch_id=None)
            doc["previous"] = {
                "owner": info.owner,
                "kind": info.kind,
                "generation": info.doc.get("generation"),
                "state": "released" if info.released else "expired",
                "age_s": None if info.age_s is None else round(info.age_s, 1),
            }
            if self._write(doc, if_match=info.etag):
                self.took_over = doc["previous"]
                return
        raise LeaseHeld(f"the {label} lease kept changing while this run tried to take it")

    def _new_doc(self, *, generation: int, acquired_at: str, batch_id: str | None) -> dict[str, Any]:
        return {
            "format": LEASE_FORMAT,
            "version": LEASE_VERSION,
            "kind": self.kind,
            "owner": self.owner,
            "session": self.session,
            "generation": generation,
            "state": "held",
            "batch_id": batch_id,
            "ttl_seconds": self.ttl,
            "acquired_at": acquired_at,
            "renewed_at": utc_now_iso(),
        }

    def _write(self, doc: dict[str, Any], *, if_match: str | None = None, create: bool = False) -> bool:
        started = self.monotonic()
        try:
            if create:
                etag = self.store.put(LEASE_KEY, _dump(doc), if_none_match=True)
            else:
                etag = self.store.put(LEASE_KEY, _dump(doc), if_match=if_match)
        except PreconditionFailed:
            return False
        self.doc, self.etag = doc, etag
        self.valid_until = started + self.ttl - HOLDER_MARGIN_SECONDS
        return True

    # ------------------------------------------------------------------ hold

    def _update(self, changes: dict[str, Any]) -> None:
        """One conditional write of this process's document with `changes`."""
        with self._lock:
            if self.lost:
                raise LeaseLost(self.lost)
            if self.doc is None:
                raise LeaseLost(f"run {self.owner} has not taken the lease")
            if self.doc.get("state") == "released" and "state" not in changes:
                raise LeaseLost(f"run {self.owner} already released the lease")
            doc ={**self.doc, **changes, "renewed_at": utc_now_iso()}
            started = self.monotonic()
            try:
                etag = self.store.put(LEASE_KEY, _dump(doc), if_match=self.etag)
            except PreconditionFailed:
                info = read_lease(self.store)
                if info is not None and info.doc.get("session") == self.session and info.doc == doc:
                    # Our own write landed but its response was lost; it started at `started`.
                    self.doc, self.etag = doc, info.etag
                    self.valid_until = started + self.ttl - HOLDER_MARGIN_SECONDS
                    return
                self.lost = (
                    f"run {self.owner} lost the {self._label()} lease to "
                    f"{info.owner + ' ' if info else ''}another process; this run must stop"
                )
                raise LeaseLost(self.lost, info.summary() if info else None) from None
            self.doc, self.etag = doc, etag
            self.valid_until = started + self.ttl - HOLDER_MARGIN_SECONDS

    def renew(self) -> None:
        self._update({})

    def bind(self, batch_id: str) -> None:
        """Record the batch this run works on; continuing units must name the same batch."""
        if self.batch_id != batch_id:
            self._update({"batch_id": batch_id})

    def check(self) -> None:
        """Cheap check between steps of a unit: renews only when the deadline is near."""
        with self._lock:
            if self.lost:
                raise LeaseLost(self.lost)
            if self.monotonic() < self.valid_until - self.ttl / 3:
                return
        self.fence()

    def fence(self) -> None:
        """Prove this process holds the lease now, right before a destructive moment."""
        label = self._label()
        try:
            self.renew()
        except StoreError as exc:
            raise LeaseError(f"could not confirm the {label} lease before a destructive step: {exc}") from None
        with self._lock:
            if self.monotonic() >= self.valid_until:
                raise LeaseError(f"the {label} lease could not be renewed in time; refusing the destructive step")

    def release(self) -> bool:
        """Mark the lease released, so the next run may take it at once. False if lost."""
        self.stop_heartbeat()
        try:
            self._update({"state": "released", "released_at": utc_now_iso()})
        except (LeaseError, StoreError):
            return False
        return True

    # ------------------------------------------------------------------ heartbeat

    def start_heartbeat(self) -> None:
        if self._thread is not None:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._beat, name="gdpr-lease", daemon=True)
        self._thread.start()

    def stop_heartbeat(self) -> None:
        thread, self._thread = self._thread, None
        if thread is not None:
            self._stop.set()
            thread.join(timeout=30)

    def _beat(self) -> None:
        while not self._stop.wait(self.ttl / 3):
            try:
                self.renew()
            except LeaseLost:
                return  # the unit sees it at its next check
            except Exception:  # noqa: BLE001 - a transient store error; the deadline decides
                continue
