"""Catalog connection. Shared by every job."""

from __future__ import annotations

from pyiceberg.catalog import Catalog

from hapsu_cleanup.config import CatalogConfig, ConfigError


def connect(config: CatalogConfig) -> Catalog:
    """Open the catalog described by `config`.

    The Basin Catalog is an Iceberg REST catalog that takes the Cloudflare API token as a
    bearer token and vends R2 credentials per table (Day 0, commit 591908d).
    """
    if config.kind == "rest":
        from pyiceberg.catalog.rest import RestCatalog

        return RestCatalog(name="hapsu", uri=config.uri, warehouse=config.warehouse, token=config.token)
    if config.kind == "sql":
        try:
            from pyiceberg.catalog.sql import SqlCatalog
        except ImportError as exc:  # sqlalchemy is a dev dependency only
            raise ConfigError("HAPSU_CATALOG_TYPE=sql needs the dev dependencies (sqlalchemy)") from exc
        return SqlCatalog("hapsu", uri=config.uri, warehouse=config.warehouse)
    raise ConfigError(f"unknown catalog kind {config.kind!r}")
