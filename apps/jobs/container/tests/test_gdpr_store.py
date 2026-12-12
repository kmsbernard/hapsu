"""Queue format v1, the object stores, and the maintenance API client (no network)."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

import pytest
from gdpr_support import queue_doc

from hapsu_jobs.gdpr_queue import QueueFormatError, parse_queue, render_queue
from hapsu_jobs.maintenance import CloudflareMaintenance, MaintenanceError, wait_not_running
from hapsu_jobs.store import LocalStore, PreconditionFailed, R2Store, S3ObjectDeleter, StoreError, sigv4_headers


def test_queue_round_trip():
    requests = parse_queue(queue_doc(("r1", "p1", "u1"), ("r2", "p1", "u2")))
    assert [r.request_id for r in requests] == ["r1", "r2"]
    assert parse_queue(render_queue(requests)) == requests


@pytest.mark.parametrize(
    ("doc", "message"),
    [
        ({"format": "other", "version": 1, "requests": []}, "format"),
        ({"format": "hapsu-gdpr-queue", "version": 2, "requests": []}, "version"),
        ({"format": "hapsu-gdpr-queue", "version": 1, "requests": [], "extra": 1}, "unknown top-level"),
        ({"format": "hapsu-gdpr-queue", "version": 1, "requests": {}}, "list"),
    ],
)
def test_queue_document_is_validated(doc, message):
    with pytest.raises(QueueFormatError, match=message):
        parse_queue(json.dumps(doc).encode())


GOOD = {"request_id": "r1", "project_id": "p1", "user_id": "u1", "requested_at": "2026-11-29T10:00:00Z"}


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"anonymous_ids": ["a"]}, "unknown fields"),
        ({"user_id": ""}, "non-empty"),
        ({"user_id": " u1"}, "whitespace"),
        ({"user_id": "u" * 201}, "longer than 200"),
        ({"requested_at": "2026-11-29T10:00:00"}, "UTC offset"),
        ({"requested_at": "yesterday"}, "ISO 8601"),
        ({"project_id": 7}, "non-empty string"),
        # #252: a shared ID names many visitors, not one person; the job fails closed.
        ({"user_id": "$posthog_cookieless"}, "shared by many visitors"),
        ({"user_id": "$mp_exempt"}, "shared by many visitors"),
    ],
)
def test_queue_requests_are_validated(change, message):
    doc = {"format": "hapsu-gdpr-queue", "version": 1, "requests": [{**GOOD, **change}]}
    with pytest.raises(QueueFormatError, match=message):
        parse_queue(json.dumps(doc).encode())


def test_duplicate_request_ids_are_refused():
    with pytest.raises(QueueFormatError, match="duplicate"):
        parse_queue(queue_doc(("r1", "p1", "u1"), ("r1", "p1", "u2")))


def test_local_store_preconditions(tmp_path: Path):
    store = LocalStore(tmp_path)
    etag = store.put("a/b.json", b"1", if_none_match=True)
    with pytest.raises(PreconditionFailed):
        store.put("a/b.json", b"2", if_none_match=True)
    with pytest.raises(PreconditionFailed):
        store.put("a/b.json", b"2", if_match="stale")
    store.put("a/b.json", b"3", if_match=etag)
    assert store.get("a/b.json").data == b"3"
    store.delete("a/b.json")
    assert store.get("a/b.json") is None
    with pytest.raises(Exception, match="invalid key"):
        store.get("../escape")


def test_sigv4_matches_the_aws_reference_example():
    """AWS SigV4 documentation, 'GET Object' example."""
    headers = sigv4_headers(
        method="GET",
        host="examplebucket.s3.amazonaws.com",
        path="/test.txt",
        headers={"Range": "bytes=0-9"},
        payload_hash="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        access_key_id="AKIAIOSFODNN7EXAMPLE",
        secret_access_key="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        region="us-east-1",
        now=datetime(2013, 5, 24, tzinfo=UTC),
    )
    assert headers["authorization"].endswith("Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41")


class FakeResponse:
    def __init__(self, status: int, body: bytes = b"", headers: dict | None = None, payload: dict | None = None):
        self.status_code, self.content, self.headers, self._payload = status, body, headers or {}, payload

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload


class FakeSession:
    def __init__(self, *responses: FakeResponse):
        self.responses = list(responses)
        self.requests: list[dict] = []

    def request(self, method, url, **kw):
        self.requests.append({"method": method, "url": url, **kw})
        return self.responses.pop(0)


def test_r2_store_sends_conditional_headers_and_maps_412():
    session = FakeSession(FakeResponse(200, headers={"ETag": '"abc"'}), FakeResponse(412), FakeResponse(404))
    store = R2Store("acct", "bucket", "kid", "secret", prefix="hapsu-jobs/gdpr/", session=session)
    assert store.put("queue.json", b"{}", if_match="etag1") == "abc"
    with pytest.raises(PreconditionFailed):
        store.put("queue.json", b"{}", if_none_match=True)
    assert store.get("index.json") is None
    first, second = session.requests[0], session.requests[1]
    assert first["url"] == "https://acct.r2.cloudflarestorage.com/bucket/hapsu-jobs/gdpr/queue.json"
    assert first["headers"]["if-match"] == '"etag1"' and "if-match" in first["headers"]["authorization"]
    assert second["headers"]["if-none-match"] == "*"
    assert "secret" not in repr(store)


def test_r2_store_reads_strong_etags_with_identity_encoding():
    """Live 2026-11-29: GET with Accept-Encoding: gzip -> W/"<md5>" (If-Match: 412);
    identity -> "<md5>" (If-Match: 200)."""
    session = FakeSession(FakeResponse(200, body=b"{}", headers={"ETag": '"abc"'}), FakeResponse(200, headers={"ETag": 'W/"abc"'}))
    store = R2Store("acct", "bucket", "kid", "secret", session=session)
    assert store.get("queue.json").etag == "abc"
    assert session.requests[0]["headers"]["accept-encoding"] == "identity"
    assert "accept-encoding" in session.requests[0]["headers"]["authorization"]  # signed
    with pytest.raises(Exception, match="weak ETag"):
        store.get("queue.json")


# Shape observed from the live API (probe, 2026-11-29).
LIVE_GET = {
    "success": True,
    "errors": [],
    "result": {
        "maintenance_config": {
            "interval": "1h",
            "compaction": {"state": "enabled", "target_size_mb": "128", "next_eligible_at": None, "next_eligible_reason": "scheduled"},
            "snapshot_expiration": {"state": "enabled", "min_snapshots_to_keep": 5, "max_snapshot_age": "1d"},
        }
    },
}


def test_maintenance_client_reads_and_writes_table_compaction():
    session = FakeSession(FakeResponse(200, payload=LIVE_GET), FakeResponse(200, payload={"success": True, "result": {}}))
    client = CloudflareMaintenance("acct", "bucket", "tok", session=session)
    state = client.get_compaction("hapsu", "events")
    assert (state.state, state.target_size_mb, state.running) == ("enabled", "128", False)
    client.set_compaction("hapsu", "events", "enabled", "128")
    get, post = session.requests
    assert get["url"].endswith("/accounts/acct/basin-catalog/bucket/namespaces/hapsu/tables/events/maintenance-configs")
    assert post["method"] == "POST" and post["json"] == {"compaction": {"state": "enabled", "target_size_mb": "128"}}
    assert get["headers"]["Authorization"] == "Bearer tok"


def test_maintenance_client_errors_do_not_leak_the_token():
    session = FakeSession(FakeResponse(404, payload={"success": False, "errors": [{"code": 40403, "message": "Namespace not found"}]}))
    client = CloudflareMaintenance("acct", "bucket", "tok-secret", session=session)
    with pytest.raises(MaintenanceError, match="HTTP 404 Namespace not found") as exc:
        client.get_compaction("hapsu", "events")
    assert "tok-secret" not in str(exc.value)


def test_wait_not_running_times_out():
    class AlwaysRunning:
        def get_compaction(self, ns, table):
            from hapsu_jobs.maintenance import CompactionState

            return CompactionState("disabled", "128", "running")

    ticks = iter(range(100))
    with pytest.raises(MaintenanceError, match="still disabled/running"):
        wait_not_running(AlwaysRunning(), "hapsu", "events", timeout_seconds=3, poll_seconds=1,
                         sleep=lambda _s: None, clock=lambda: next(ticks))  # fmt: skip


def test_s3_object_deleter_deletes_directly_without_directory_markers():
    """Reproduces pyarrow S3FileSystem.delete_file creating a 0-byte `<dir>/` marker, then
    proves S3ObjectDeleter removes only the object with SigV4 (including session token)."""
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import pyarrow.fs as pafs

    objects: dict[str, bytes] = {}
    calls: list[tuple[str, str, dict[str, str]]] = []
    fail_once = {"503": True}

    class MockS3(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_HEAD(self):
            calls.append(("HEAD", self.path, {k.lower(): v for k, v in self.headers.items()}))
            if self.path in objects:
                self.send_response(200)
                self.send_header("Content-Length", str(len(objects[self.path])))
                self.end_headers()
            else:
                self.send_response(404)
                self.end_headers()

        def do_PUT(self):
            n = int(self.headers.get("Content-Length", 0))
            data = self.rfile.read(n) if n else b""
            calls.append(("PUT", self.path, {k.lower(): v for k, v in self.headers.items()}))
            objects[self.path] = data
            self.send_response(200)
            self.send_header("ETag", '"abc"')
            self.end_headers()

        def do_DELETE(self):
            calls.append(("DELETE", self.path, {k.lower(): v for k, v in self.headers.items()}))
            if fail_once["503"]:
                fail_once["503"] = False
                self.send_response(503)
                self.end_headers()
                return
            objects.pop(self.path, None)
            self.send_response(204)
            self.end_headers()

    srv = HTTPServer(("127.0.0.1", 0), MockS3)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    try:
        # 1. Confirm pyarrow's S3FileSystem.delete_file creates the 0-byte directory marker.
        key = "/b/tbl/data/hapsu-gdpr-batch1/2026-10-10/g1-00000.parquet"
        objects[key] = b"data"
        fail_once["503"] = False
        pa_fs = pafs.S3FileSystem(access_key="ak", secret_key="sk", endpoint_override=f"http://127.0.0.1:{port}", region="auto")
        pa_fs.delete_file(key.lstrip("/"))
        assert list(objects.keys()) == ["/b/tbl/data/hapsu-gdpr-batch1/2026-10-10/"]
        assert objects["/b/tbl/data/hapsu-gdpr-batch1/2026-10-10/"] == b""

        # 2. S3ObjectDeleter removes the object cleanly (retrying transient 503) with zero markers.
        objects.clear()
        calls.clear()
        objects[key] = b"data"
        fail_once["503"] = True
        deleter = S3ObjectDeleter(
            endpoint=f"http://127.0.0.1:{port}",
            access_key_id="ak",
            secret_access_key="sk",
            session_token="st-123",
            region="auto",
            sleep=lambda _s: None,
        )
        try:
            assert deleter.exists(f"s3:/{key}") is True
            assert deleter.exists("s3://b/tbl/data/missing.parquet") is False
            deleter.delete(f"s3:/{key}")
        finally:
            deleter.close()

        assert objects == {}
        assert not any(m == "PUT" for m, _p, _h in calls)
        delete_calls = [(p, h) for m, p, h in calls if m == "DELETE"]
        assert len(delete_calls) == 2  # 503 then 204
        assert delete_calls[0][1]["x-amz-security-token"] == "st-123"
        assert "x-amz-security-token" in delete_calls[0][1]["authorization"]
        assert "sk" not in repr(deleter) and "st-123" not in repr(deleter)
    finally:
        srv.shutdown()


def test_s3_object_deleter_addressing_and_errors():
    session = FakeSession(FakeResponse(403))
    deleter = S3ObjectDeleter(
        endpoint="https://acct.r2.cloudflarestorage.com/",
        access_key_id="ak",
        secret_access_key="sk",
        region="auto",
        force_virtual_addressing=True,
        session=session,
    )
    url, host, path = deleter._target("s3://my-bucket/dir/file.parquet")
    assert (url, host, path) == (
        "https://my-bucket.acct.r2.cloudflarestorage.com/dir/file.parquet",
        "my-bucket.acct.r2.cloudflarestorage.com",
        "/dir/file.parquet",
    )
    with pytest.raises(StoreError, match="HTTP 403"):
        deleter.delete("s3://my-bucket/dir/file.parquet")
