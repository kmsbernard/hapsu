"""`hapsu-cleanup gdpr ...`: unit commands, one JSON line each, exit codes, no identifiers."""

from __future__ import annotations

import io
import json
from pathlib import Path

import pytest
from gdpr_support import NOW, OTHER, SHARED, SOLE, TARGET, TARGET_QUEUE, FakeMaintenance, seed

from hapsu_cleanup.cli import build_parser, main, run_gdpr


@pytest.fixture
def env(catalog_env, tmp_path: Path) -> dict[str, str]:
    return {**catalog_env, "HAPSU_GDPR_STORE": f"file://{tmp_path / 'store'}"}


def invoke(argv: list[str], env: dict[str, str], fake: FakeMaintenance | None) -> tuple[int, dict, str]:
    out = io.StringIO()
    code = run_gdpr(build_parser().parse_args(argv), env, out, maintenance=fake)
    text = out.getvalue()
    assert text.count("\n") == 1, "exactly one JSON line on stdout"
    return code, json.loads(text), text


def test_unit_commands_end_to_end(catalog, env, tmp_path):
    seed(catalog)
    fake = FakeMaintenance()
    queue = tmp_path / "queue.json"
    queue.write_bytes(TARGET_QUEUE)
    outputs: list[str] = []

    code, planned, text = invoke(["gdpr", "plan", "--queue-file", str(queue), "--now", NOW.isoformat()], env, fake)
    outputs.append(text)
    assert code == 0 and planned["status"] == "planned" and planned["units"]
    batch = planned["batch_id"]
    for argv in (
        ["gdpr", "pause", "--batch", batch],
        *(["gdpr", "rewrite", "--batch", batch, "--unit", u] for u in planned["units"]),
        ["gdpr", "commit", "--batch", batch, "--table", "events"],
        ["gdpr", "commit", "--batch", batch, "--table", "identity_edges"],
        ["gdpr", "finalize", "--batch", batch],
    ):
        code, payload, text = invoke(argv, env, fake)
        outputs.append(text)
        assert code == 0 and payload["ok"] is True, payload
        assert {"started_at", "finished_at"} <= payload.keys()
    assert payload["status"] == "finalized"
    assert payload["report"]["tables"]["events"]["rows_deleted"] == 6

    # re-running any unit of a finished batch is a no-op
    code, again, _ = invoke(["gdpr", "commit", "--batch", batch, "--table", "events"], env, fake)
    assert code == 0 and again["status"] == "noop"
    for text in outputs:
        for identifier in (TARGET, OTHER, SOLE, SHARED):
            assert identifier not in text


def test_failure_exits_1_and_keeps_identifiers_out(catalog, env, tmp_path):
    seed(catalog)
    queue = tmp_path / "queue.json"
    queue.write_bytes(TARGET_QUEUE)
    code, planned, _ = invoke(["gdpr", "plan", "--queue-file", str(queue), "--now", NOW.isoformat()], env, None)
    code, payload, text = invoke(["gdpr", "pause", "--batch", planned["batch_id"]], env, None)  # sql: no compaction API
    assert code == 1 and "no compaction control" in payload["error"]
    code, payload, text = invoke(["gdpr", "rewrite", "--batch", planned["batch_id"], "--unit", "events/1999-01-01"], env, None)
    assert code == 1 and TARGET not in text


def test_config_errors_exit_2(catalog_env):
    code, payload, _ = invoke(["gdpr", "plan"], catalog_env, None)  # sql catalog needs an explicit store
    assert code == 2 and "HAPSU_GDPR_STORE" in payload["error"]
    rest = {"HAPSU_CATALOG_URI": "https://catalog.example/not-basin", "HAPSU_CATALOG_WAREHOUSE": "w", "HAPSU_CATALOG_TOKEN": "t"}
    code, payload, _ = invoke(["gdpr", "plan"], rest, None)
    assert code == 2 and "Basin catalog URI" in payload["error"]
    code, payload, _ = invoke(["gdpr", "plan"], {**catalog_env, "HAPSU_GDPR_STORE": "s3://x"}, None)
    assert code == 2


def test_secrets_never_printed():
    account = "0123456789abcdef0123456789abcdef"
    token = "cf-secret-token-value-123"
    env = {
        "HAPSU_CATALOG_URI": f"http://127.0.0.1:9/{account}/bucket",
        "HAPSU_CATALOG_WAREHOUSE": f"{account}_bucket",
        "HAPSU_CATALOG_TOKEN": token,
        "HAPSU_GDPR_STORE": "file:///nonexistent",
    }
    out = io.StringIO()
    code = main(["gdpr", "plan"], env=env, stdout=out)
    assert code in (1, 2)
    assert token not in out.getvalue() and account not in out.getvalue()


def test_gdpr_help_lists_the_units(capsys):
    with pytest.raises(SystemExit) as exc:
        main(["gdpr", "--help"])
    assert exc.value.code == 0
    text = capsys.readouterr().out
    for action in ("plan", "pause", "rewrite", "commit", "finalize", "abort", "run"):
        assert action in text
