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


def test_stack_refuses_protected_and_untracked_old_prefixes(monkeypatch, tmp_path):
    monkeypatch.setattr(p, "STATE_DIR", tmp_path)
    names = p.protected_instance_names()
    assert names == {"hapsu-p6-q1upzm", "hapsu-p2-wejnc9", "hapsu-seg-rx-f62435"}
    for prefix in names:
        with pytest.raises(SystemExit, match="protected account resources"):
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
    # Protected names stay refused even if a state file exists.
    (tmp_path / "hapsu-p2-wejnc9.json").write_text("{}")
    with pytest.raises(SystemExit, match="protected account resources"):
        p.Stack("hapsu-p2-wejnc9", "test-account")


def test_empty_bucket_keeps_hostile_keys_inside_bucket_and_deletes_marker_last(cf, monkeypatch):
    stack = p.Stack("hapsu-p2abc123", cf.account_id)
    keys = ["_hapsu/instance.json", "../../production-bucket", "?foo=1", "#frag", "%2e%2e"]
    catalog = types.ModuleType("pyiceberg.catalog.rest")
    catalog.RestCatalog = Mock(return_value=Mock(list_tables=Mock(return_value=[])))
    monkeypatch.setitem(sys.modules, "pyiceberg.catalog.rest", catalog)
    s3 = Mock()
    s3.list_objects_v2.side_effect = [{"Contents": [{"Key": key} for key in keys], "IsTruncated": False}]
    s3.delete_objects.return_value = {}
    monkeypatch.setattr(p, "_s3_client", lambda _: s3)
    cf.http = Mock()
    assert p._empty_bucket(cf, stack)["deleted_objects"] == 5
    assert s3.delete_objects.call_count == 2
    assert s3.delete_objects.call_args_list[0].kwargs == {
        "Bucket": stack.bucket,
        "Delete": {"Objects": [{"Key": key} for key in keys[1:]], "Quiet": True},
    }
    assert s3.delete_objects.call_args_list[1].kwargs == {
        "Bucket": stack.bucket,
        "Delete": {"Objects": [{"Key": "_hapsu/instance.json"}], "Quiet": True},
    }
    assert all(call.kwargs["Bucket"] == stack.bucket for call in s3.list_objects_v2.call_args_list)
    cf.http.delete.assert_not_called()


def test_leftovers_uses_exact_names_for_instance_and_never_captures_other_instances(cf):
    cf.list_buckets = Mock(return_value=["hapsu-p6", "hapsu-p6-q1upzm", "hapsu-p6x"])
    cf.list_pipeline_resources = Mock(
        side_effect=lambda kind: [
            {"name": f"hapsu_p6_events_{kind[:-1]}"},
            {"name": f"hapsu_p6_q1upzm_events_{kind[:-1]}"},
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
