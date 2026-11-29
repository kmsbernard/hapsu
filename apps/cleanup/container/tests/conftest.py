from __future__ import annotations

import sys
from pathlib import Path

import pytest
from pyiceberg.catalog.sql import SqlCatalog

sys.path.insert(0, str(Path(__file__).resolve().parent))

from gdpr_support import OWNER, FakeClock, FakeMaintenance, seed  # noqa: E402

from hapsu_cleanup import gdpr  # noqa: E402
from hapsu_cleanup.catalog import connect  # noqa: E402
from hapsu_cleanup.config import CatalogConfig, Settings  # noqa: E402
from hapsu_cleanup.store import LocalStore  # noqa: E402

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


# ---------------------------------------------------------------- GDPR


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def store(tmp_path: Path, clock: FakeClock) -> LocalStore:
    return LocalStore(tmp_path / "gdpr-store", clock=clock)


@pytest.fixture
def fake() -> FakeMaintenance:
    return FakeMaintenance()


@pytest.fixture
def make_ctx(catalog_env, store, fake):
    def _make(
        hooks: gdpr.Hooks | None = None, owner: str = OWNER, monotonic=None, **settings_overrides
    ) -> gdpr.GdprContext:
        cfg = CatalogConfig("sql", catalog_env["HAPSU_CATALOG_URI"], catalog_env["HAPSU_CATALOG_WAREHOUSE"])
        settings = Settings(
            **{"catalog": cfg, "namespace": NAMESPACE, "commit_retry_backoff_seconds": 0.0, **settings_overrides}
        )
        ctx = gdpr.GdprContext(
            catalog=connect(cfg),  # a fresh connection per context, like a new container
            settings=settings,
            store=store,
            maintenance=fake,
            compaction_wait_seconds=5,
            compaction_poll_seconds=0,
            sleep=lambda _s: None,
            hooks=hooks or gdpr.Hooks(),
            owner=owner,
        )
        if monotonic is not None:  # the holder's own clock; a test pauses a holder by advancing it
            ctx.monotonic = monotonic
        return ctx

    return _make


@pytest.fixture
def tables(catalog):
    return seed(catalog)
