"""`hapsu-cleanup gdpr ...`: unit commands, one JSON line each, exit codes, no identifiers."""

from __future__ import annotations

import io
import json
from pathlib import Path

import pytest
from gdpr_support import NOW, OLD, OTHER, SHARED, SOLE, TARGET, TARGET_QUEUE, FakeMaintenance, seed
from support import at, records
from pyiceberg.exceptions import CommitStateUnknownException, ServiceUnavailableError

from hapsu_cleanup import cli, gdpr
from hapsu_cleanup.gdpr_lease import LeaseHeld, LeaseLost
from hapsu_cleanup.maintenance import MaintenanceError
from hapsu_cleanup.cli import build_parser, main, run_gdpr
from hapsu_cleanup.gdpr_queue import QUEUE_KEY
from hapsu_cleanup.store import LocalStore, StoreError

OWNER = ["--owner", "wf-cli-test"]


@pytest.fixture
def env(catalog_env, tmp_path: Path) -> dict[str, str]:
    return {**catalog_env, "HAPSU_GDPR_STORE": f"file://{tmp_path / 'store'}"}


def invoke(argv: list[str], env: dict[str, str], fake: FakeMaintenance | None) -> tuple[int, dict, str]:
    out = io.StringIO()
    code = run_gdpr(build_parser().parse_args(argv), env, out, maintenance=fake)
    text = out.getvalue()
    assert text.count("\n") == 1, "exactly one JSON line on stdout"
    return code, json.loads(text), text


@pytest.mark.parametrize("exception,expected", [
    (StoreError("R2 unavailable"), "transient"),
    (MaintenanceError("maintenance unavailable"), "transient"),
    (OSError("Arrow S3 read timed out"), "transient"),
    (ServiceUnavailableError("catalog unavailable"), "transient"),
    (CommitStateUnknownException("catalog timeout"), "commit_unknown"),
    (LeaseHeld("busy"), "lease_busy"),
    (LeaseLost("lost"), "lease_lost"),
    (gdpr.StalePrepare(["events/2026-01-01"]), "stale_prepare"),
    (gdpr.GdprError("bad batch"), "terminal"),
])
def test_cli_failure_codes_are_structured(catalog, env, monkeypatch, exception, expected):
    def fail(*args):
        raise exception

    monkeypatch.setattr(cli, "_gdpr_action", fail)
    code, payload, _ = invoke(["gdpr", "plan", *OWNER], env, None)
    assert code == 1
    assert payload["error_code"] == expected


def test_unit_commands_end_to_end(catalog, env, tmp_path):
    seed(catalog)
    fake = FakeMaintenance()
    queue = tmp_path / "queue.json"
    queue.write_bytes(TARGET_QUEUE)
    outputs: list[str] = []

    code, planned, text = invoke(["gdpr", "plan", "--queue-file", str(queue), "--now", NOW.isoformat(), *OWNER], env, fake)
    outputs.append(text)
    assert code == 0 and planned["status"] == "planned" and planned["units"]
    batch = planned["batch_id"]
    for argv in (
        ["gdpr", "pause", "--batch", batch, *OWNER],
        *(["gdpr", "rewrite", "--batch", batch, "--unit", u, *OWNER] for u in planned["units"]),
        ["gdpr", "commit", "--batch", batch, "--table", "events", *OWNER],
        ["gdpr", "commit", "--batch", batch, "--table", "identity_edges", *OWNER],
        ["gdpr", "finalize", "--batch", batch, *OWNER],
    ):
        code, payload, text = invoke(argv, env, fake)
        outputs.append(text)
        assert code == 0 and payload["ok"] is True, payload
        assert {"started_at", "finished_at"} <= payload.keys()
    assert payload["status"] == "finalized"
    assert payload["report"]["tables"]["events"]["rows_deleted"] == 6

    # re-running any unit of a finished batch is a no-op
    code, again, _ = invoke(["gdpr", "commit", "--batch", batch, "--table", "events", *OWNER], env, fake)
    assert code == 0 and again["status"] == "noop"
    for text in outputs:
        for identifier in (TARGET, OTHER, SOLE, SHARED):
            assert identifier not in text


def test_failure_exits_1_and_keeps_identifiers_out(catalog, env, tmp_path):
    seed(catalog)
    queue = tmp_path / "queue.json"
    queue.write_bytes(TARGET_QUEUE)
    code, planned, _ = invoke(["gdpr", "plan", "--queue-file", str(queue), "--now", NOW.isoformat(), *OWNER], env, None)
    code, payload, text = invoke(["gdpr", "pause", "--batch", planned["batch_id"], *OWNER], env, None)  # sql: no compaction API
    assert code == 1 and "no compaction control" in payload["error"]
    code, payload, text = invoke(["gdpr", "rewrite", "--batch", planned["batch_id"], "--unit", "events/1999-01-01", *OWNER], env, None)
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
    for action in ("plan", "pause", "rewrite", "commit", "finalize", "abort", "run", "status", "restore-compaction", "release"):
        assert action in text


def prepared_batch(catalog, env, tmp_path, fake) -> tuple[str, list[str]]:
    seed(catalog)
    queue = tmp_path / "queue.json"
    queue.write_bytes(TARGET_QUEUE)
    _, planned, _ = invoke(["gdpr", "plan", "--queue-file", str(queue), "--now", NOW.isoformat(), *OWNER], env, fake)
    batch = planned["batch_id"]
    invoke(["gdpr", "pause", "--batch", batch, *OWNER], env, fake)
    for unit in planned["units"]:
        invoke(["gdpr", "rewrite", "--batch", batch, "--unit", unit, *OWNER], env, fake)
    return batch, planned["units"]


def test_stale_units_are_a_structured_field(catalog, env, tmp_path):
    fake = FakeMaintenance()
    batch, _units = prepared_batch(catalog, env, tmp_path, fake)
    events = catalog.load_table(("hapsu", "events"))
    events.append(records(events, [{"__ingest_ts": at(OLD, 23), "project_id": "p1", "distinct_id": OTHER}]))

    code, payload, text = invoke(["gdpr", "commit", "--batch", batch, "--table", "events", *OWNER], env, fake)

    assert code == 1 and payload["ok"] is False
    assert payload["status"] == "stale" and payload["stale_units"] == [f"events/{OLD.isoformat()}"]
    assert payload["error"].startswith("StalePrepare: ")  # the human-readable message stays
    assert TARGET not in text


def test_a_second_owner_is_refused_with_a_structured_status(catalog, env, tmp_path):
    fake = FakeMaintenance()
    batch, _ = prepared_batch(catalog, env, tmp_path, fake)
    for argv, status in (
        (["gdpr", "plan", "--owner", "wf-other"], "lease_refused"),
        (["gdpr", "abort", "--batch", batch, "--owner", "wf-other"], "lease_refused"),
        (["gdpr", "commit", "--batch", batch, "--table", "events", "--owner", "wf-other"], "lease_lost"),
    ):
        code, payload, _ = invoke(argv, env, fake)
        assert code == 1 and payload["status"] == status, payload
        assert payload["lease"]["owner"] == "wf-cli-test" and payload["lease"]["state"] == "held"
    code, payload, _ = invoke(["gdpr", "abort", "--batch", batch, "--owner", "wf-other", "--rollback"], env, fake)
    assert code == 0 and payload["status"] == "not_owner"  # a rollback of a run that lost the lease
    assert fake.state_of("events") == "disabled"


def test_dry_run_and_status_through_the_cli(catalog, env, tmp_path):
    fake = FakeMaintenance()
    seed(catalog)
    store = LocalStore(tmp_path / "store")
    store.put(QUEUE_KEY, TARGET_QUEUE)
    etag = store.get(QUEUE_KEY).etag

    code, preview, text = invoke(["gdpr", "plan", "--dry-run", "--now", NOW.isoformat()], env, fake)
    assert code == 0 and preview["status"] == "would_plan" and preview["requests"] == 1
    assert store.get(QUEUE_KEY).etag == etag and store.get("lease.json") is None and store.get("index.json") is None
    code, status, status_text = invoke(["gdpr", "status"], env, fake)
    assert code == 0 and status["queue"] == {"requests": 1, "pending": 1} and status["lease"] == {"state": "none"}
    for out in (text, status_text):
        for identifier in (TARGET, OTHER, SOLE, SHARED):
            assert identifier not in out
    assert "req-1" not in status_text


def test_owner_must_look_like_an_instance_id(env, capsys):
    with pytest.raises(SystemExit):
        build_parser().parse_args(["gdpr", "plan", "--owner", "user@example.com"])
    with pytest.raises(SystemExit):
        build_parser().parse_args(["gdpr", "status", "--owner", "x"])  # status takes no lease


def test_cli_derives_r2_credentials_once_for_store_and_lease_store(monkeypatch):
    """Issue 3: run_gdpr derives R2 S3 credentials once and shares them across store and lease_store
    (each keeping its own HTTP session)."""
    from hapsu_cleanup import cli as cli_mod
    from hapsu_cleanup.store import R2Store

    account = "0123456789abcdef0123456789abcdef"
    env = {
        "HAPSU_CATALOG_URI": f"https://catalog.cloudflarestorage.com/{account}/my-bucket",
        "HAPSU_CATALOG_WAREHOUSE": f"{account}_my-bucket",
        "HAPSU_CATALOG_TOKEN": "tok-secret-123",
    }
    derive_calls = {"n": 0}
    seen_ctx: dict[str, object] = {}

    def fake_derive(tok: str, acct: str):
        derive_calls["n"] += 1
        assert tok == "tok-secret-123" and acct == account
        return ("kid-1", "sec-1")

    monkeypatch.setattr(cli_mod, "r2_credentials_from_token", fake_derive)
    monkeypatch.setattr(cli_mod, "connect", lambda _cfg: object())

    def fake_action(ctx, _args):
        seen_ctx["ctx"] = ctx
        return {"job": "gdpr", "action": "plan", "ok": True, "status": "empty"}

    monkeypatch.setattr(cli_mod, "_gdpr_action", fake_action)
    out = io.StringIO()
    code = run_gdpr(build_parser().parse_args(["gdpr", "plan", *OWNER]), env, out)

    assert code == 0
    assert derive_calls["n"] == 1
    ctx = seen_ctx["ctx"]
    assert isinstance(ctx.store, R2Store) and isinstance(ctx.lease_store, R2Store)
    assert ctx.store.session is not ctx.lease_store.session
    assert ctx.store.access_key_id == ctx.lease_store.access_key_id == "kid-1"
    assert ctx.store.secret_access_key == ctx.lease_store.secret_access_key == "sec-1"


def test_cli_identifier_redactions_reuses_loaded_batch_state(catalog, env, tmp_path, monkeypatch):
    """Issue 3: _identifier_redactions reuses cached batch targets instead of re-reading state.json."""
    from hapsu_cleanup import cli as cli_mod

    fake = FakeMaintenance()
    batch, units = prepared_batch(catalog, env, tmp_path, fake)
    state_gets = {"n": 0}
    orig_get = LocalStore.get

    def counted_get(self, key: str):
        if key == f"batches/{batch}/state.json":
            state_gets["n"] += 1
        return orig_get(self, key)

    monkeypatch.setattr(LocalStore, "get", counted_get)
    # Run rewrite (noop) through CLI: state.json should be read once, not a second time for redaction.
    code, payload, text = invoke(["gdpr", "rewrite", "--batch", batch, "--unit", units[0], *OWNER], env, fake)
    assert code == 0 and payload["status"] == "noop"
    assert state_gets["n"] == 1
    for identifier in (TARGET, OTHER, SOLE, SHARED):
        assert identifier not in text

    # Also verify redaction still works if the action raises an error containing an identifier.
    monkeypatch.setattr(cli_mod, "_gdpr_action", lambda ctx, _a: (_ for _ in ()).throw(RuntimeError(f"leaked {TARGET}")))
    state_gets["n"] = 0
    code, payload, text = invoke(["gdpr", "rewrite", "--batch", batch, "--unit", units[0], *OWNER], env, fake)
    assert code == 1 and TARGET not in text and "<id>" in payload["error"]
    assert state_gets["n"] == 1  # fell back to load_batch only because _gdpr_action didn't load it
