"""CLI contract: env configuration, one JSON object on stdout, exit codes, no secrets."""

from __future__ import annotations

import io
import json
import subprocess
import sys
from datetime import date

import pytest
from conftest import NAMESPACE
from pyiceberg.exceptions import (
    CommitStateUnknownException,
    ServerError,
    ServiceUnavailableError,
    TooManyRequestsError,
)
from requests import RequestException
from support import append_days, create_table, rows_per_day

from hapsu_cleanup import cli, gdpr
from hapsu_cleanup.cli import main
from hapsu_cleanup.config import CatalogConfig
from hapsu_cleanup.report import Redactor

AS_OF = "2026-11-29"
OLD = date(2025, 1, 1)
KEPT = date(2025, 11, 29)


def invoke(argv: list[str], env: dict[str, str]) -> tuple[int, dict]:
    out = io.StringIO()
    code = main(argv, env=env, stdout=out)
    text = out.getvalue()
    assert text.count("\n") == 1, "exactly one JSON line on stdout"
    return code, json.loads(text)


def test_ttl_dry_run_then_run(catalog, catalog_env):
    events = create_table(catalog, NAMESPACE, "events")
    append_days(events, {OLD: 2, KEPT: 1}, "events")

    code, dry = invoke(["ttl", "--dry-run", "--as-of", AS_OF, "--table", "events"], catalog_env)
    assert code == 0 and dry["ok"] is True and dry["dry_run"] is True
    assert dry["tables"][0]["status"] == "would_drop"
    assert rows_per_day(events) == {OLD: 2, KEPT: 1}

    code, real = invoke(["ttl", "--as-of", AS_OF, "--table", "events"], catalog_env)
    assert code == 0 and real["tables"][0]["status"] == "dropped"
    assert real["retention_days"] == 365 and real["cutoff_day"] == "2025-11-29"
    assert {"started_at", "finished_at", "duration_ms"} <= real.keys()
    assert rows_per_day(events) == {KEPT: 1}


def test_retention_from_env_and_flag(catalog, catalog_env):
    create_table(catalog, NAMESPACE, "events")
    _, from_env = invoke(["ttl", "--dry-run", "--as-of", AS_OF], {**catalog_env, "HAPSU_TTL_RETENTION_DAYS": "30"})
    assert from_env["cutoff_day"] == "2026-10-30"
    _, from_flag = invoke(
        ["ttl", "--dry-run", "--as-of", AS_OF, "--retention-days", "7"],
        {**catalog_env, "HAPSU_TTL_RETENTION_DAYS": "30"},
    )
    assert from_flag["cutoff_day"] == "2026-11-22"


def test_job_failure_exits_1(catalog, catalog_env):
    _code, _ = invoke(["ttl", "--as-of", AS_OF], catalog_env)  # no tables at all: both missing, ok
    assert _code == 0
    code, payload = invoke(["ttl", "--as-of", AS_OF], {**catalog_env, "HAPSU_NAMESPACE": "absent"})
    assert code == 1 and payload["ok"] is False


def test_config_errors_exit_2():
    code, payload = invoke(["ttl"], {})
    assert code == 2 and payload["ok"] is False and "HAPSU_CATALOG_URI" in payload["error"]

    env = {"HAPSU_CATALOG_URI": "https://example.invalid/x", "HAPSU_CATALOG_WAREHOUSE": "acct_bucket"}
    code, payload = invoke(["ttl"], env)
    assert code == 2 and "HAPSU_CATALOG_TOKEN" in payload["error"]

    code, payload = invoke(["ttl", "--retention-days", "0"], {**env, "HAPSU_CATALOG_TOKEN": "test-token-value"})
    assert code == 2 and "at least 1" in payload["error"]


def test_token_and_account_never_printed():
    account = "0123456789abcdef0123456789abcdef"
    token = "cf-secret-token-value-123"
    uri = f"http://127.0.0.1:9/{account}/bucket"
    env = {
        "HAPSU_CATALOG_URI": uri,
        "HAPSU_CATALOG_WAREHOUSE": f"{account}_bucket",
        "HAPSU_CATALOG_TOKEN": token,
    }
    out = io.StringIO()
    code = main(["ttl"], env=env, stdout=out)  # nothing listens on port 9: connection error
    text = out.getvalue()
    assert code == 1
    assert json.loads(text)["ok"] is False
    assert token not in text and account not in text and uri not in text


def test_redactor_replaces_secrets_inside_nested_values():
    cfg = CatalogConfig("rest", "https://c/0123456789abcdef0123456789abcdef/b", "0123456789abcdef0123456789abcdef_b", "tok")
    r = Redactor(cfg.redactions())
    scrubbed = r.scrub({"e": ["Bearer tok at https://c/0123456789abcdef0123456789abcdef/b"], "n": 3})
    assert scrubbed == {"e": ["Bearer <token> at <catalog-uri>"], "n": 3}
    assert r.text("acct 0123456789abcdef0123456789abcdef") == "acct <account>"
    assert "tok" not in repr(cfg)


def test_help_runs(capsys):
    try:
        main(["--help"])
    except SystemExit as exc:
        assert exc.code == 0
    assert "ttl" in capsys.readouterr().out


def test_gdpr_table_order_matches_gdpr_module():
    assert cli.GDPR_TABLE_ORDER == gdpr.TABLE_ORDER


def test_ttl_cli_does_not_eagerly_import_gdpr_before_table_load():
    """CLI parsing and config validation for `ttl` stay free of eager GDPR / PyArrow imports."""
    script = (
        "import io, sys; "
        "from hapsu_cleanup.cli import main; "
        "out = io.StringIO(); "
        "code = main(['ttl'], env={}, stdout=out); "
        "assert code == 2; "
        "assert 'hapsu_cleanup.gdpr' not in sys.modules, 'gdpr was eagerly imported'; "
        "assert 'pyarrow' not in sys.modules, 'pyarrow was eagerly imported'"
    )
    proc = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, proc.stderr or proc.stdout


@pytest.mark.parametrize(
    ("exc", "expected"),
    [
        (CommitStateUnknownException("timeout"), "commit_unknown"),
        (RequestException("connection reset"), "transient"),
        (OSError("network"), "transient"),
        (ServerError("500"), "transient"),
        (ServiceUnavailableError("503"), "transient"),
        (TooManyRequestsError("429"), "transient"),
        (RuntimeError("boom"), "terminal"),
        (ValueError("bad"), "terminal"),
    ],
)
def test_ttl_error_fields_matches_gdpr_error_fields(exc, expected):
    assert cli._ttl_error_fields(exc) == {"error_code": expected}
    assert cli._ttl_error_fields(exc) == gdpr.error_fields(exc)
