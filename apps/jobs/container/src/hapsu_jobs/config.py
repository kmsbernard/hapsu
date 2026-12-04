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


DEFAULT_GDPR_PREFIX = "hapsu-jobs/gdpr/"
DEFAULT_IMPORT_PREFIX = "import/staging/"
DEFAULT_CF_API = "https://api.cloudflare.com/client/v4"
DEFAULT_MAINTENANCE_PATH_PREFIX = "basin-catalog"
DEFAULT_COMPACTION_WAIT_SECONDS = 900.0
DEFAULT_COMPACTION_POLL_SECONDS = 15.0
DEFAULT_GDPR_LEASE_SECONDS = 900.0
MIN_GDPR_LEASE_SECONDS = 180.0  # gdpr_lease.MIN_LEASE_SECONDS

# https://catalog.cloudflarestorage.com/<account id>/<bucket>
_BASIN_CATALOG_URI = re.compile(r"^https://[^/]+/([0-9a-f]{32})/([a-z0-9][a-z0-9-]{1,61}[a-z0-9])/?$")


@dataclass(frozen=True)
class GdprConfig:
    """Where the GDPR queue and batch state live, and how compaction is controlled.

    `store` is `file:///abs/dir` (local) or `r2://<bucket>/<prefix>` (default: the
    catalog's own bucket under `hapsu-jobs/gdpr/`). `account_id`/`bucket` come from the
    Basin catalog URI and address both R2 and the maintenance API.
    """

    store: str
    account_id: str = ""
    bucket: str = ""
    r2_access_key_id: str = field(default="", repr=False)
    r2_secret_access_key: str = field(default="", repr=False)
    api_token: str = field(default="", repr=False)
    api_base: str = DEFAULT_CF_API
    maintenance_path_prefix: str = DEFAULT_MAINTENANCE_PATH_PREFIX
    compaction_wait_seconds: float = DEFAULT_COMPACTION_WAIT_SECONDS
    compaction_poll_seconds: float = DEFAULT_COMPACTION_POLL_SECONDS
    lease_seconds: float = DEFAULT_GDPR_LEASE_SECONDS

    def redactions(self) -> dict[str, str]:
        out: dict[str, str] = {}
        for secret, placeholder in (
            (self.r2_secret_access_key, "<r2-secret>"),
            (self.r2_access_key_id, "<r2-key-id>"),
            (self.api_token, "<token>"),
            (self.account_id, "<account>"),
        ):
            if secret:
                out[secret] = placeholder
        return out


def gdpr_config_from_env(env: Mapping[str, str], catalog: CatalogConfig) -> GdprConfig:
    account_id = bucket = ""
    if catalog.kind == "rest":
        match = _BASIN_CATALOG_URI.match(catalog.uri)
        if not match:
            raise ConfigError("HAPSU_CATALOG_URI is not a Basin catalog URI (https://<host>/<account>/<bucket>)")
        account_id, bucket = match.group(1), match.group(2)
    store = (env.get("HAPSU_GDPR_STORE") or "").strip()
    if not store:
        if catalog.kind != "rest":
            raise ConfigError("HAPSU_GDPR_STORE is not set (file:///dir or r2://bucket/prefix)")
        store = f"r2://{bucket}/{DEFAULT_GDPR_PREFIX}"
    if not (store.startswith("file:///") or store.startswith("r2://")):
        raise ConfigError(f"HAPSU_GDPR_STORE must start with file:/// or r2://, got {store!r}")
    if store.startswith("r2://") and not account_id:
        raise ConfigError("an r2:// GDPR store needs the Basin catalog (HAPSU_CATALOG_TYPE=rest)")
    key_id = (env.get("HAPSU_R2_ACCESS_KEY_ID") or "").strip()
    secret = (env.get("HAPSU_R2_SECRET_ACCESS_KEY") or "").strip()
    if bool(key_id) != bool(secret):
        raise ConfigError("set both HAPSU_R2_ACCESS_KEY_ID and HAPSU_R2_SECRET_ACCESS_KEY, or neither")
    lease_seconds = _float(env, "HAPSU_GDPR_LEASE_SECONDS", DEFAULT_GDPR_LEASE_SECONDS)
    if lease_seconds < MIN_GDPR_LEASE_SECONDS:
        raise ConfigError(f"HAPSU_GDPR_LEASE_SECONDS must be at least {MIN_GDPR_LEASE_SECONDS:.0f}, got {lease_seconds}")
    return GdprConfig(
        store=store,
        account_id=account_id,
        bucket=bucket,
        r2_access_key_id=key_id,
        r2_secret_access_key=secret,
        api_token=(env.get("HAPSU_MAINTENANCE_TOKEN") or "").strip() or catalog.token,
        api_base=(env.get("HAPSU_CF_API_BASE") or "").strip() or DEFAULT_CF_API,
        maintenance_path_prefix=(env.get("HAPSU_MAINTENANCE_PATH_PREFIX") or "").strip() or DEFAULT_MAINTENANCE_PATH_PREFIX,
        compaction_wait_seconds=_float(env, "HAPSU_COMPACTION_WAIT_SECONDS", DEFAULT_COMPACTION_WAIT_SECONDS),
        compaction_poll_seconds=_float(env, "HAPSU_COMPACTION_POLL_SECONDS", DEFAULT_COMPACTION_POLL_SECONDS),
        lease_seconds=lease_seconds,
    )


@dataclass(frozen=True)
class ImportConfig:
    """Where staged import chunks live (`import/staging/` in the catalog bucket by default) plus the
    shared lease store (same as GDPR so import and deletion never overlap)."""

    import_store: str
    gdpr: GdprConfig

    def redactions(self) -> dict[str, str]:
        return self.gdpr.redactions()


def import_config_from_env(env: Mapping[str, str], catalog: CatalogConfig) -> ImportConfig:
    gdpr = gdpr_config_from_env(env, catalog)
    import_store = (env.get("HAPSU_IMPORT_STORE") or "").strip()
    if not import_store:
        if catalog.kind != "rest":
            raise ConfigError("HAPSU_IMPORT_STORE is not set (file:///dir or r2://bucket/prefix)")
        import_store = f"r2://{gdpr.bucket}/{DEFAULT_IMPORT_PREFIX}"
    if not (import_store.startswith("file:///") or import_store.startswith("r2://")):
        raise ConfigError(f"HAPSU_IMPORT_STORE must start with file:/// or r2://, got {import_store!r}")
    if import_store.startswith("r2://") and not gdpr.account_id:
        raise ConfigError("an r2:// import store needs the Basin catalog (HAPSU_CATALOG_TYPE=rest)")
    return ImportConfig(import_store=import_store, gdpr=gdpr)
