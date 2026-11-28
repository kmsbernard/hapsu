"""Configuration read from the environment. Shared by every job."""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field

DEFAULT_NAMESPACE = "hapsu"
DEFAULT_TABLES = ("events", "identity_edges")
DEFAULT_COMMIT_MAX_ATTEMPTS = 5
DEFAULT_COMMIT_RETRY_BACKOFF_SECONDS = 2.0
DEFAULT_TTL_RETENTION_DAYS = 365

# Basin warehouses are "<account id>_<bucket>". The account ID is kept out of output.
_ACCOUNT_IN_WAREHOUSE = re.compile(r"^([0-9a-f]{32})_")


class ConfigError(ValueError):
    """The environment or the command line does not describe a runnable job."""


@dataclass(frozen=True)
class CatalogConfig:
    """How to reach the Iceberg catalog.

    `kind` is "rest" (the Basin Catalog, the only production setting) or "sql" (a local
    SQLite-backed catalog, used by the tests).
    """

    kind: str
    uri: str
    warehouse: str
    token: str = field(default="", repr=False)

    def redactions(self) -> dict[str, str]:
        """Values that must never appear in output, mapped to their placeholders."""
        out: dict[str, str] = {}
        if self.token:
            out[self.token] = "<token>"
        if self.uri:
            out[self.uri] = "<catalog-uri>"
        if self.warehouse:
            out[self.warehouse] = "<warehouse>"
            if match := _ACCOUNT_IN_WAREHOUSE.match(self.warehouse):
                out[match.group(1)] = "<account>"
        return out


@dataclass(frozen=True)
class Settings:
    """Settings every job shares."""

    catalog: CatalogConfig
    namespace: str = DEFAULT_NAMESPACE
    tables: tuple[str, ...] = DEFAULT_TABLES
    commit_max_attempts: int = DEFAULT_COMMIT_MAX_ATTEMPTS
    commit_retry_backoff_seconds: float = DEFAULT_COMMIT_RETRY_BACKOFF_SECONDS


def _required(env: Mapping[str, str], name: str) -> str:
    value = (env.get(name) or "").strip()
    if not value:
        raise ConfigError(f"{name} is not set")
    return value


def _int(env: Mapping[str, str], name: str, default: int, minimum: int) -> int:
    raw = (env.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ConfigError(f"{name} must be an integer, got {raw!r}") from None
    if value < minimum:
        raise ConfigError(f"{name} must be at least {minimum}, got {value}")
    return value


def _float(env: Mapping[str, str], name: str, default: float) -> float:
    raw = (env.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        raise ConfigError(f"{name} must be a number, got {raw!r}") from None
    if value < 0:
        raise ConfigError(f"{name} must not be negative, got {value}")
    return value


def catalog_config_from_env(env: Mapping[str, str]) -> CatalogConfig:
    kind = (env.get("HAPSU_CATALOG_TYPE") or "rest").strip()
    if kind not in ("rest", "sql"):
        raise ConfigError(f"HAPSU_CATALOG_TYPE must be 'rest' or 'sql', got {kind!r}")
    uri = _required(env, "HAPSU_CATALOG_URI")
    warehouse = _required(env, "HAPSU_CATALOG_WAREHOUSE")
    token = (env.get("HAPSU_CATALOG_TOKEN") or "").strip()
    if kind == "rest" and not token:
        raise ConfigError("HAPSU_CATALOG_TOKEN is not set")
    return CatalogConfig(kind=kind, uri=uri, warehouse=warehouse, token=token)


def settings_from_env(env: Mapping[str, str]) -> Settings:
    tables = tuple(t.strip() for t in (env.get("HAPSU_TABLES") or "").split(",") if t.strip())
    return Settings(
        catalog=catalog_config_from_env(env),
        namespace=(env.get("HAPSU_NAMESPACE") or "").strip() or DEFAULT_NAMESPACE,
        tables=tables or DEFAULT_TABLES,
        commit_max_attempts=_int(env, "HAPSU_COMMIT_MAX_ATTEMPTS", DEFAULT_COMMIT_MAX_ATTEMPTS, 1),
        commit_retry_backoff_seconds=_float(
            env, "HAPSU_COMMIT_RETRY_BACKOFF_SECONDS", DEFAULT_COMMIT_RETRY_BACKOFF_SECONDS
        ),
    )


def ttl_retention_days_from_env(env: Mapping[str, str]) -> int:
    return _int(env, "HAPSU_TTL_RETENTION_DAYS", DEFAULT_TTL_RETENTION_DAYS, 1)
