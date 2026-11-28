# /// script
# requires-python = ">=3.10"
# dependencies = ["posthog==7.91.4"]
# ///
"""Records the HTTP requests the posthog Python SDK (7.x, V0 capture mode) really makes.

Starts a local capture server on 127.0.0.1, points the SDK at it with a fake project key,
runs a fixed set of scenarios, and writes one JSON file per request to
fixtures/posthog/python/<sdk-version>/. Run from the repository root:

    uv run --script fixtures/posthog/python/record.py

Each file holds the method, path, query string, the request headers that matter to an adapter,
the body exactly as decompressed (UTF-8 text), and for gzip bodies the raw bytes as base64.
The server answers /batch/ with {"status": 1} and /flags with an empty flag set, the same
fixed responses the hapsu PostHog adapter gives.
"""

import base64
import gzip
import json
import pathlib
import sys
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import posthog
from posthog import Posthog

FAKE_API_KEY = "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00"
FAKE_PERSONAL_KEY = "phx_FAKEPERSONALKEYFAKEPERSONALKEYFAKE000000"
KEPT_HEADERS = ("content-type", "content-encoding", "user-agent", "authorization", "if-none-match")

OUT = pathlib.Path(__file__).resolve().parent / posthog.VERSION
recorded: list[dict] = []
scenario = {"name": "init"}


class Handler(BaseHTTPRequestHandler):
    def _record(self) -> None:
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length) if length else b""
        encoding = self.headers.get("content-encoding")
        body = gzip.decompress(raw) if encoding == "gzip" else raw
        url = urlsplit(self.path)
        headers = {k.lower(): v for k, v in self.headers.items() if k.lower() in KEPT_HEADERS}
        if "authorization" in headers:
            headers["authorization"] = "Bearer " + FAKE_PERSONAL_KEY
        entry = {
            "scenario": scenario["name"],
            "method": self.command,
            "path": url.path,
            "query": url.query,
            "headers": headers,
            "body": body.decode("utf-8") if body else None,
        }
        if encoding == "gzip":
            entry["raw_body_base64"] = base64.b64encode(raw).decode("ascii")
        recorded.append(entry)

    def _reply(self, payload: dict) -> None:
        data = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:  # noqa: N802
        self._record()
        if self.path.startswith("/flags"):
            self._reply({"flags": {}, "errorsWhileComputingFlags": False, "requestId": None})
        else:
            self._reply({"status": 1})

    def do_GET(self) -> None:  # noqa: N802
        self._record()
        if self.path.startswith("/flags/definitions"):
            self._reply({"flags": [], "group_type_mapping": {}, "cohorts": {}})
        else:
            self._reply({})

    def log_message(self, *args) -> None:
        pass


def run(name: str, client: Posthog, action) -> None:
    scenario["name"] = name
    action(client)
    client.flush()


def main() -> None:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    host = f"http://127.0.0.1:{server.server_address[1]}"
    fixed_ts = datetime(2026, 11, 29, 3, 0, 0, tzinfo=timezone.utc)

    plain = Posthog(FAKE_API_KEY, host=host, sync_mode=True)
    gzipped = Posthog(FAKE_API_KEY, host=host, sync_mode=True, gzip=True)

    run(
        "capture",
        plain,
        lambda c: c.capture(
            "order_completed",
            distinct_id="user-42",
            properties={"order_id": "o-1", "amount": 12000, "currency": "KRW"},
        ),
    )
    run(
        "capture_gzip",
        gzipped,
        lambda c: c.capture(
            "order_completed",
            distinct_id="user-42",
            properties={"order_id": "o-2", "amount": 3500},
            timestamp=fixed_ts,
        ),
    )
    run(
        "capture_groups_session",
        plain,
        lambda c: c.capture(
            "report_exported",
            distinct_id="user-42",
            properties={"$session_id": "sess-1", "format": "csv"},
            groups={"company": "acme"},
        ),
    )
    run("capture_personless", plain, lambda c: c.capture("cron_ran", properties={"job": "ttl"}))
    run(
        "set",
        plain,
        lambda c: c.set(distinct_id="user-42", properties={"plan": "pro", "email": "a@example.com"}),
    )
    run(
        "set_once",
        plain,
        lambda c: c.set_once(distinct_id="user-42", properties={"first_seen": "2026-11-01"}),
    )
    run(
        "group_identify",
        plain,
        lambda c: c.group_identify("company", "acme", {"name": "Acme", "employees": 11}),
    )
    run("alias", plain, lambda c: c.alias(previous_id="anon-7", distinct_id="user-42"))
    run(
        "identify_manual",
        plain,
        lambda c: c.capture(
            "$identify",
            distinct_id="user-42",
            properties={"$anon_distinct_id": "anon-7", "$set": {"plan": "pro"}},
        ),
    )
    run(
        "capture_exception",
        plain,
        lambda c: c.capture_exception(ValueError("boom"), distinct_id="user-42"),
    )
    run("feature_enabled", plain, lambda c: c.feature_enabled("new-checkout", "user-42"))
    run(
        "capture_send_feature_flags",
        plain,
        lambda c: c.capture("checkout_viewed", distinct_id="user-42", send_feature_flags=True),
    )

    local_eval = Posthog(
        FAKE_API_KEY, host=host, sync_mode=True, personal_api_key=FAKE_PERSONAL_KEY
    )
    run("local_evaluation", local_eval, lambda c: c.feature_enabled("new-checkout", "user-42"))
    local_eval.shutdown()
    plain.shutdown()
    gzipped.shutdown()
    server.shutdown()

    OUT.mkdir(parents=True, exist_ok=True)
    counts: dict[str, int] = {}
    for entry in recorded:
        counts[entry["scenario"]] = counts.get(entry["scenario"], 0) + 1
        n = counts[entry["scenario"]]
        name = f"{entry['scenario']}-{n}.json"
        body = entry.get("body")
        if body is not None:
            # Stack frames of $exception events carry absolute paths: keep the machine out.
            body = body.replace(str(pathlib.Path(__file__).resolve().parents[3]), "/repo")
            body = body.replace(str(pathlib.Path.home()), "/home/user")
            assert "raw_body_base64" not in entry or body == entry["body"], "path in gzip body"
            entry["body"] = body
            assert FAKE_API_KEY in body or "api_key" not in body, "unexpected key in body"
        (OUT / name).write_text(json.dumps(entry, indent=2, ensure_ascii=False) + "\n")
        print(f"{name}: {entry['method']} {entry['path']}?{entry['query']}", file=sys.stderr)


if __name__ == "__main__":
    main()
