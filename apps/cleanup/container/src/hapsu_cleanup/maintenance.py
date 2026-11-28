"""Basin Catalog table maintenance (automatic compaction) through the Cloudflare REST API.

This is the API `wrangler basin catalog compaction enable|disable <bucket> <ns> <table>`
calls (wrangler 4.169, src/r2/helpers/catalog.ts), which Day 0 check 7 used:

    GET  {api}/accounts/{account}/basin-catalog/{bucket}/namespaces/{ns}/tables/{table}/maintenance-configs
    POST {same path}  {"compaction": {"state": "enabled"|"disabled", "target_size_mb": "128"}}

wrangler 4.169 still calls the `r2-catalog/...` path, which the API reference marks
deprecated in favour of `basin-catalog/...`; both were verified to read and write the same
setting (live probe, 2026-11-29). The GET answers `result.maintenance_config.compaction`
with `state`, `target_size_mb` and `next_eligible_reason` (`disabled`, `running`,
`scheduled`, ...); a missing table answers 404. Token permission: "Workers R2 Data Catalog
Write" (GET also accepts "... Read").

Disabling only stops new compaction runs; a run already in progress can still commit. The
job therefore waits until the table no longer reports `running` before it rewrites.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

import requests

from hapsu_cleanup.config import DEFAULT_CF_API as CF_API
from hapsu_cleanup.config import DEFAULT_MAINTENANCE_PATH_PREFIX as DEFAULT_PATH_PREFIX


class MaintenanceError(RuntimeError):
    """The maintenance API refused or could not be reached."""


@dataclass(frozen=True)
class CompactionState:
    state: str  # "enabled" or "disabled"
    target_size_mb: str | None = None
    next_eligible_reason: str | None = None

    @property
    def running(self) -> bool:
        return self.next_eligible_reason == "running"

    def as_dict(self) -> dict[str, Any]:
        return {"state": self.state, "target_size_mb": self.target_size_mb, "next_eligible_reason": self.next_eligible_reason}

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> CompactionState:
        return cls(raw["state"], raw.get("target_size_mb"), raw.get("next_eligible_reason"))


class MaintenanceClient(Protocol):
    def get_compaction(self, namespace: str, table: str) -> CompactionState: ...

    def set_compaction(self, namespace: str, table: str, state: str, target_size_mb: str | None = None) -> None: ...


@dataclass
class CloudflareMaintenance:
    account_id: str
    bucket: str
    token: str = field(repr=False)
    api_base: str = CF_API
    path_prefix: str = DEFAULT_PATH_PREFIX
    timeout: float = 30.0
    session: requests.Session = field(default_factory=requests.Session, repr=False)

    def _url(self, namespace: str, table: str) -> str:
        return (
            f"{self.api_base}/accounts/{self.account_id}/{self.path_prefix}/{self.bucket}"
            f"/namespaces/{namespace}/tables/{table}/maintenance-configs"
        )

    def _call(self, method: str, namespace: str, table: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            resp = self.session.request(
                method,
                self._url(namespace, table),
                json=body,
                headers={"Authorization": f"Bearer {self.token}"},
                timeout=self.timeout,
            )
        except requests.RequestException as exc:
            raise MaintenanceError(f"{method} maintenance-configs {namespace}.{table}: {type(exc).__name__}") from None
        try:
            payload = resp.json()
        except ValueError:
            payload = {}
        if resp.status_code != 200 or not payload.get("success", False):
            errors = [e.get("message", "") for e in payload.get("errors") or [] if isinstance(e, dict)]
            raise MaintenanceError(
                f"{method} maintenance-configs {namespace}.{table}: HTTP {resp.status_code} {'; '.join(errors)[:300]}"
            )
        return payload.get("result") or {}

    def get_compaction(self, namespace: str, table: str) -> CompactionState:
        result = self._call("GET", namespace, table)
        config = result.get("maintenance_config", result)
        compaction = config.get("compaction") or {}
        if compaction.get("state") not in ("enabled", "disabled"):
            raise MaintenanceError(f"unexpected compaction config for {namespace}.{table}: {compaction!r}"[:300])
        return CompactionState(
            state=compaction["state"],
            target_size_mb=None if compaction.get("target_size_mb") is None else str(compaction["target_size_mb"]),
            next_eligible_reason=compaction.get("next_eligible_reason"),
        )

    def set_compaction(self, namespace: str, table: str, state: str, target_size_mb: str | None = None) -> None:
        if state not in ("enabled", "disabled"):
            raise ValueError(f"compaction state must be enabled or disabled, got {state!r}")
        body: dict[str, Any] = {"state": state}
        if state == "enabled" and target_size_mb is not None:
            body["target_size_mb"] = str(target_size_mb)
        self._call("POST", namespace, table, {"compaction": body})


def wait_not_running(
    client: MaintenanceClient,
    namespace: str,
    table: str,
    *,
    timeout_seconds: float,
    poll_seconds: float,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> tuple[CompactionState, float]:
    """Poll until the table is disabled and no compaction run is in progress."""
    start = clock()
    while True:
        current = client.get_compaction(namespace, table)
        waited = clock() - start
        if current.state == "disabled" and not current.running:
            return current, waited
        if waited >= timeout_seconds:
            raise MaintenanceError(
                f"compaction on {namespace}.{table} still {current.state}/{current.next_eligible_reason} "
                f"after {round(waited)}s"
            )
        sleep(poll_seconds)
