"""Offline safety regressions: no credentials or Cloudflare account required."""
import importlib.util
import json
import subprocess
import sys
import types
from pathlib import Path
from unittest.mock import Mock

import httpx
import pytest

spec = importlib.util.spec_from_file_location("provision", Path(__file__).with_name("provision.py"))
p = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = p
spec.loader.exec_module(p)


@pytest.fixture
def cf():
    client = p.Cloudflare.__new__(p.Cloudflare)
    client.token = "private-api-token"
    client.account_id = "test-account"
    client.api = "https://example.test/accounts/test-account"
    return client


@pytest.fixture(autouse=True)
def config_dir(monkeypatch, tmp_path):
    """Never read the developer's own protection configuration."""
    directory = tmp_path / "hapsu-config"
    directory.mkdir()
    monkeypatch.setenv("HAPSU_CONFIG_DIR", str(directory))
    monkeypatch.delenv("HAPSU_PROTECTED_INSTANCES", raising=False)
    return directory


def _protect(config_dir, text, mode=0o600):
    file = config_dir / "protected-instances.json"
    file.write_text(text)
    file.chmod(mode)
    return file


def test_stack_refuses_protected_and_untracked_old_prefixes(monkeypatch, tmp_path, config_dir):
    monkeypatch.setattr(p, "STATE_DIR", tmp_path)
    assert p.protected_instance_names() == frozenset()
    monkeypatch.setenv("HAPSU_PROTECTED_INSTANCES", " HAPSU-Prod ,, hapsu-aa-abc123,")
    _protect(config_dir, '{"protectedInstances": ["hapsu-bb-abc123"]}')
    names = p.protected_instance_names()
    assert names == {"hapsu-prod", "hapsu-aa-abc123", "hapsu-bb-abc123"}
    for prefix in names:
        # Protected names stay refused even if a state file exists.
        (tmp_path / f"{prefix}.json").write_text("{}")
        with pytest.raises(SystemExit, match="protected instance"):
            p.Stack(prefix, "test-account")
    # Reserved labels and untracked old-form names are refused.
    for bad in ("hapsu-ingest", "hapsu-mcp", "hapsu-jobs", "hapsu-p2-abc123"):
        with pytest.raises(SystemExit, match="refusing prefix"):
            p.Stack(bad, "test-account")
    # New-form names succeed.
    p.Stack("hapsu-p2abc123", "test-account")
    # An old-form non-protected name is accepted ONLY when its own state file exists (§3.5).
    (tmp_path / "hapsu-p2-abc123.json").write_text("{}")
    p.Stack("hapsu-p2-abc123", "test-account")


@pytest.mark.parametrize(
    ("text", "mode"),
    [
        ("", 0o600),
        ("{", 0o600),
        ('["hapsu-prod"]', 0o600),
        ('{"protectedInstance": ["hapsu-prod"]}', 0o600),
        ('{"protectedInstances": ["prod"]}', 0o600),
        ('{"protectedInstances": [1]}', 0o600),
        ('{"protectedInstances": ["hapsu-prod"]}', 0o644),
    ],
)
def test_unreadable_protection_refuses_every_prefix(config_dir, text, mode):
    _protect(config_dir, text, mode)
    with pytest.raises(SystemExit, match="could not be checked"):
        p.Stack("hapsu-p2abc123", "test-account")


def test_symlinked_protection_and_invalid_env_refuse_every_prefix(monkeypatch, config_dir):
    link = config_dir / "protected-instances.json"
    link.symlink_to(config_dir / "missing.json")
    with pytest.raises(SystemExit, match="could not be checked"):
        p.Stack("hapsu-p2abc123", "test-account")
    link.unlink()
    monkeypatch.setenv("HAPSU_PROTECTED_INSTANCES", "prod")
    with pytest.raises(SystemExit, match="HAPSU_PROTECTED_INSTANCES"):
        p.Stack("hapsu-p2abc123", "test-account")


def _marker_body(instance: str, *, disposable: bool = True) -> dict[str, object]:
    payload = json.dumps(
        {
            "hapsu": 1,
            "instance": instance,
            "disposable": disposable,
            "created_at": "2026-12-09T00:00:00Z",
        }
    ).encode("utf-8")
    return {"Body": types.SimpleNamespace(read=lambda: payload)}


def _s3_no_such_key() -> Exception:
    exc = Exception("NoSuchKey")
    exc.response = {"Error": {"Code": "NoSuchKey"}, "ResponseMetadata": {"HTTPStatusCode": 404}}
    return exc


def test_empty_bucket_keeps_hostile_keys_inside_bucket_and_deletes_marker_last(cf, monkeypatch):
    stack = p.Stack("hapsu-p2abc123", cf.account_id)
    keys = ["_hapsu/instance.json", "../../production-bucket", "?foo=1", "#frag", "%2e%2e"]
    catalog = types.ModuleType("pyiceberg.catalog.rest")
    catalog.RestCatalog = Mock(return_value=Mock(list_tables=Mock(return_value=[])))
    monkeypatch.setitem(sys.modules, "pyiceberg.catalog.rest", catalog)
    events: list[str] = []
    s3 = Mock()
    s3.get_object.return_value = _marker_body(stack.bucket, disposable=True)
    s3.list_objects_v2.side_effect = [{"Contents": [{"Key": key} for key in keys], "IsTruncated": False}]

    def delete_objects(**kwargs):
        deleted_keys = [obj["Key"] for obj in kwargs["Delete"]["Objects"]]
        events.append("delete:" + ",".join(deleted_keys))
        return {}

    s3.delete_objects.side_effect = delete_objects
    s3.list_multipart_uploads.side_effect = [
        {"Uploads": [{"Key": "part/1", "UploadId": "u-1"}]},
        {"Uploads": []},
    ]
    s3.abort_multipart_upload.side_effect = lambda **kwargs: events.append(f"abort:{kwargs['Key']}")
    monkeypatch.setattr(p, "_s3_client", lambda _: s3)
    cf.http = Mock()
    res = p._empty_bucket(cf, stack)
    assert res["deleted_objects"] == 5
    assert res["aborted_uploads"] == 1
    assert s3.delete_objects.call_count == 2
    assert s3.delete_objects.call_args_list[0].kwargs == {
        "Bucket": stack.bucket,
        "Delete": {"Objects": [{"Key": key} for key in keys[1:]], "Quiet": True},
    }
    assert s3.delete_objects.call_args_list[1].kwargs == {
        "Bucket": stack.bucket,
        "Delete": {"Objects": [{"Key": "_hapsu/instance.json"}], "Quiet": True},
    }
    # Non-marker objects deleted, then multipart uploads aborted, then _hapsu/instance.json LAST.
    assert events == [
        "delete:../../production-bucket,?foo=1,#frag,%2e%2e",
        "abort:part/1",
        "delete:_hapsu/instance.json",
    ]
    assert all(call.kwargs["Bucket"] == stack.bucket for call in s3.list_objects_v2.call_args_list)
    cf.http.delete.assert_not_called()


@pytest.mark.parametrize(
    ("mode", "expected_error"),
    [
        ("unmarked_nonempty", "no _hapsu/instance.json disposable marker"),
        ("unmarked_empty", "no _hapsu/instance.json disposable marker"),
        ("wrong_instance", "belongs to 'hapsu-other'"),
        ("non_disposable", "non-disposable"),
    ],
)
def test_down_and_empty_bucket_refuse_unowned_or_non_disposable_buckets(
    cf, monkeypatch, tmp_path, mode, expected_error
):
    monkeypatch.setattr(p, "STATE_DIR", tmp_path)
    stack = p.Stack("hapsu-prod", cf.account_id)
    s3 = Mock()
    if mode in ("unmarked_nonempty", "unmarked_empty"):
        s3.get_object.side_effect = _s3_no_such_key()
        s3.list_objects_v2.return_value = {
            "Contents": [] if mode == "unmarked_empty" else [{"Key": "customer/data.parquet"}],
            "IsTruncated": False,
        }
        s3.list_multipart_uploads.return_value = {"Uploads": []}
    elif mode == "wrong_instance":
        s3.get_object.return_value = _marker_body("hapsu-other", disposable=True)
    else:
        s3.get_object.return_value = _marker_body("hapsu-prod", disposable=False)

    monkeypatch.setattr(p, "_s3_client", lambda _: s3)
    cf.list_buckets = Mock(return_value=["hapsu-prod"])
    cf.list_pipeline_resources = Mock(return_value=[{"name": "hapsu_prod_events_stream", "id": "s1"}])
    cf.wrangler = Mock(return_value=(0, ""))
    cf.http = Mock()

    res = p.down(cf, stack)
    assert res["ok"] is False
    assert expected_error in res["refused"]
    s3.delete_objects.assert_not_called()
    s3.abort_multipart_upload.assert_not_called()
    cf.wrangler.assert_not_called()
    cf.http.delete.assert_not_called()

    with pytest.raises(p.ProvisionError, match=expected_error):
        p._empty_bucket(cf, stack)
    s3.delete_objects.assert_not_called()


def test_up_bucket_create_collision_does_not_delete_existing_bucket(cf, monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(p, "STATE_DIR", tmp_path)
    wrangler = tmp_path / "wrangler"
    wrangler.touch()
    monkeypatch.setattr(p, "WRANGLER", wrangler)
    monkeypatch.setattr(p, "Cloudflare", lambda: cf)
    monkeypatch.setattr(p, "preflight", lambda _: {"ok": True})
    monkeypatch.setattr(p, "new_prefix", lambda _: "hapsu-prod")
    monkeypatch.setattr(sys, "argv", ["provision.py", "up", "--task", "p2"])
    # Simulate bucket_create failing because `hapsu-prod` already exists (collision).
    monkeypatch.setattr(
        p.subprocess,
        "run",
        Mock(return_value=subprocess.CompletedProcess(["r2"], 1, "", "bucket already exists")),
    )
    cleanup = Mock()
    monkeypatch.setattr(p, "down", cleanup)
    assert p.main() == 1
    cleanup.assert_not_called()
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is False
    assert payload["failed_step"] == "bucket_create"
    assert payload["teardown"]["skipped"] == "bucket was not created by this run"


def test_leftovers_uses_exact_names_for_instance_and_never_captures_other_instances(cf):
    cf.list_buckets = Mock(return_value=["hapsu-p6", "hapsu-p6-abc123", "hapsu-p6x"])
    cf.list_pipeline_resources = Mock(
        side_effect=lambda kind: [
            {"name": f"hapsu_p6_events_{kind[:-1]}"},
            {"name": f"hapsu_p6_abc123_events_{kind[:-1]}"},
            {"name": f"hapsu_p6x_events_{kind[:-1]}"},
        ]
    )
    found = p.leftovers(cf, "hapsu-p6")
    assert found["buckets"] == ["hapsu-p6"]
    assert found["pipelines"] == ["hapsu_p6_events_pipeline"]
    assert found["sinks"] == ["hapsu_p6_events_sink"]
    assert found["streams"] == ["hapsu_p6_events_stream"]


@pytest.mark.parametrize("bucket", ["production-bucket", "hapsu-p2-abc123/../production", "hapsu-p2-abc123\n"])
def test_empty_bucket_rejects_unsafe_bucket_before_any_call(cf, monkeypatch, bucket):
    s3 = Mock()
    monkeypatch.setattr(p, "_s3_client", s3)
    with pytest.raises(p.ProvisionError):
        p._empty_bucket(cf, types.SimpleNamespace(bucket=bucket))
    s3.assert_not_called()


@pytest.mark.parametrize("failure", ["timeout", "oserror"])
def test_subprocess_errors_redact_argv_and_output(cf, monkeypatch, tmp_path, failure):
    wrangler = tmp_path / "wrangler"
    wrangler.touch()
    monkeypatch.setattr(p, "WRANGLER", wrangler)
    catalog_token = "separate-catalog-token"
    args = ["sink", "--catalog-token", catalog_token, "--token", cf.token]
    exc = (subprocess.TimeoutExpired(args, 180, output=f"stdout {catalog_token}".encode(), stderr=cf.token.encode())
           if failure == "timeout" else OSError(f"failed {args}"))
    monkeypatch.setattr(p.subprocess, "run", Mock(side_effect=exc))
    with pytest.raises(p.ProvisionError) as caught:
        cf.wrangler(args)
    rendered = str(caught.value) + json.dumps(caught.value.steps)
    assert cf.token not in rendered
    assert catalog_token not in rendered
    assert "<token>" in rendered
    assert caught.value.__suppress_context__


@pytest.mark.parametrize("failure", ["timeout", "unexpected"])
def test_provision_failure_always_rolls_back_without_secrets(cf, monkeypatch, tmp_path, capsys, failure):
    wrangler = tmp_path / "wrangler"
    wrangler.touch()
    monkeypatch.setattr(p, "WRANGLER", wrangler)
    monkeypatch.setattr(p, "Cloudflare", lambda: cf)
    monkeypatch.setattr(p, "preflight", lambda _: {"ok": True})
    monkeypatch.setattr(sys, "argv", ["provision.py", "up", "--task", "p2"])
    calls = 0

    def run(args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            return subprocess.CompletedProcess(args, 0, "", "")
        if failure == "timeout":
            raise subprocess.TimeoutExpired([*args, cf.token], 180, output=cf.token, stderr=cf.token)
        raise ValueError(cf.token)

    monkeypatch.setattr(p, "_write_bucket_marker", Mock())
    monkeypatch.setattr(p.subprocess, "run", run)
    cleanup = Mock(return_value={"ok": True})
    monkeypatch.setattr(p, "down", cleanup)
    assert p.main() == 1
    cleanup.assert_called_once()
    output = capsys.readouterr()
    assert cf.token not in output.out + output.err
    assert json.loads(output.out)["teardown"]["ok"]


def test_bucket_cursor_pagination(cf):
    cursors = []

    def handler(req):
        cursor = req.url.params.get("cursor")
        cursors.append(cursor)
        index = len(cursors)
        return httpx.Response(200, json={
            "result": {"buckets": [{"name": f"bucket-{index}"}]},
            "result_info": {"cursor": f"next {index}" if index < 3 else ""},
        })

    cf.http = httpx.Client(transport=httpx.MockTransport(handler))
    assert cf.list_buckets() == ["bucket-1", "bucket-2", "bucket-3"]
    assert cursors == [None, "next 1", "next 2"]


@pytest.mark.parametrize("status", [403, 503])
def test_unverifiable_cleanup_is_not_clean_and_retains_state(cf, monkeypatch, tmp_path, status):
    cf.http = httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(status)))
    cf.wrangler = Mock(return_value=(1, "denied"))
    monkeypatch.setattr(p, "STATE_DIR", tmp_path)
    stack = p.Stack("hapsu-p2abc123", cf.account_id)
    state = tmp_path / f"{stack.prefix}.json"
    state.write_text("{}")
    result = p.down(cf, stack)
    assert result["ok"] is False
    assert len(result["verificationErrors"]) == 4
    assert state.exists()
    assert p.emit(result) == 1


def test_bucket_repeated_cursor_is_unknown(cf):
    cf.http = httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={
        "result": {"buckets": []}, "result_info": {"cursor": "repeat"},
    })))
    with pytest.raises(p.ProvisionError, match="repeated cursor"):
        cf.list_buckets()
