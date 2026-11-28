from __future__ import annotations

import sys
from pathlib import Path

import pytest
from pyiceberg.catalog.sql import SqlCatalog

sys.path.insert(0, str(Path(__file__).resolve().parent))

NAMESPACE = "hapsu"


@pytest.fixture
def catalog_env(tmp_path: Path) -> dict[str, str]:
    """Environment for the CLI pointing at a local SQLite catalog with a file warehouse."""
    warehouse = tmp_path / "warehouse"
    warehouse.mkdir()
    return {
        "HAPSU_CATALOG_TYPE": "sql",
        "HAPSU_CATALOG_URI": f"sqlite:///{tmp_path / 'catalog.db'}",
        "HAPSU_CATALOG_WAREHOUSE": f"file://{warehouse}",
        "HAPSU_NAMESPACE": NAMESPACE,
        "HAPSU_COMMIT_RETRY_BACKOFF_SECONDS": "0",
    }


@pytest.fixture
def catalog(catalog_env: dict[str, str]) -> SqlCatalog:
    cat = SqlCatalog("hapsu", uri=catalog_env["HAPSU_CATALOG_URI"], warehouse=catalog_env["HAPSU_CATALOG_WAREHOUSE"])
    cat.create_namespace(NAMESPACE)
    return cat
