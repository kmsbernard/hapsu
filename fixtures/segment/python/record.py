# /// script
# requires-python = ">=3.10"
# dependencies = ["segment-analytics-python==2.4.0"]
# ///
"""Records real segment-analytics-python request bodies against a local capture server.

Usage: uv run --script fixtures/segment/python/record.py

Writes fixtures/segment/python/<sdk-version>/<scenario>.json. Each file holds the request
method, path, headers (Authorization kept: it only carries the fake write key below), the
decompressed JSON body, and the time the capture server received the request.
"""

import gzip
import json
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import segment.analytics as analytics_module
from segment.analytics import Client
from segment.analytics.version import VERSION

FAKE_WRITE_KEY = "FAKE_WRITE_KEY_python"
OUT_DIR = Path(__file__).resolve().parent / VERSION
captured: list[dict] = []


class Capture(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802
        received_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
        raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        body = gzip.decompress(raw) if self.headers.get("Content-Encoding") == "gzip" else raw
        captured.append(
            {
                "method": "POST",
                "path": self.path,
                "headers": {k.lower(): v for k, v in self.headers.items()},
                "receivedAt": received_at,
                "body": json.loads(body),
            }
        )
        out = b'{"success": true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *args):
        pass


def record(name: str, gzip_enabled: bool, calls) -> None:
    captured.clear()
    client = Client(
        FAKE_WRITE_KEY,
        host=f"http://127.0.0.1:{server.server_port}",
        gzip=gzip_enabled,
        upload_size=100,
        upload_interval=60,
    )
    calls(client)
    client.flush()
    client.join()
    assert len(captured) == 1, f"{name}: expected one request, got {len(captured)}"
    request = captured[0]
    # Host carries the random local port; drop it so re-recording gives stable diffs.
    request["headers"].pop("host", None)
    request["sdk"] = {"name": "segment-analytics-python", "version": VERSION, "gzip": gzip_enabled}
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    (OUT_DIR / f"{name}.json").write_text(json.dumps(request, indent=2, sort_keys=True) + "\n")
    print(f"wrote {OUT_DIR / (name + '.json')}")


def all_types(client: Client) -> None:
    ctx = {"ip": "203.0.113.7"}
    client.identify(
        user_id="user-42", anonymous_id="anon-7", traits={"email": "a@example.com", "plan": "pro"}
    )
    client.track(
        user_id="user-42",
        anonymous_id="anon-7",
        event="Order Completed",
        properties={"order_id": "o-1", "revenue": 19.99, "items": [{"sku": "s-1"}]},
        context=ctx,
    )
    client.track(anonymous_id="anon-only", event="Signup Started")
    client.page(user_id="user-42", category="Docs", name="Pricing", properties={"path": "/pricing"})
    client.page(user_id="user-42", properties={"path": "/"})
    client.screen(user_id="user-42", name="Home", properties={"tab": "feed"})
    client.group(user_id="user-42", group_id="org-9", traits={"name": "Acme"})
    client.alias(previous_id="anon-7", user_id="user-42")


def numeric_ids(client: Client) -> None:
    # The SDK stringifies non-string IDs before sending (stringify_id).
    client.track(user_id=1234567, event="Report Exported", properties={"rows": 10})
    client.identify(user_id=1234567, anonymous_id=987, traits={"name": "N"})


server = HTTPServer(("127.0.0.1", 0), Capture)
threading.Thread(target=server.serve_forever, daemon=True).start()
analytics_module.debug = False
record("batch-all-types-gzip", True, all_types)
record("batch-numeric-ids-plain", False, numeric_ids)
server.shutdown()
