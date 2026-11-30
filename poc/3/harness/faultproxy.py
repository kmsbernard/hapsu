"""A local TLS proxy in front of the Basin Catalog that fails the GDPR job's commit.

No product code changes: the job is pointed at `https://127.0.0.1:<port>/<account>/<bucket>`
(HAPSU_CATALOG_URI; the job accepts any host) with REQUESTS_CA_BUNDLE = certifi + a throwaway
self-signed certificate. Every request is forwarded unchanged to catalog.cloudflarestorage.com,
except the one that matters: the POST that commits a table update carrying the job's
snapshot property `hapsu.cleanup.gdpr-batch`, i.e. phase 2 after phase 1 wrote its
replacement files. Modes:

  reject  answer 409 without forwarding  -> PyIceberg CommitFailedException (commit refused)
  unknown answer 502 without forwarding  -> CommitStateUnknownException (outcome unknown;
          the commit did NOT land)
  lost    forward, let it land, then answer 502 -> CommitStateUnknownException although the
          commit DID land (response lost on the way back)
  pass    forward everything

The config endpoint's `overrides.uri`, if any, is rewritten to the proxy so the client stays
on it. R2 data and the maintenance API are not proxied.
"""

from __future__ import annotations

import json
import os
import re
import ssl
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx

from harness.env import CATALOG_HOST, redactor

COMMIT_PATH = re.compile(r"^/[0-9a-f]{32}/[^/]+/v1/[^/]+/namespaces/[^/]+/tables/(?P<table>[^/?]+)$")
HOP = {"connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "host"}


class FaultProxy:
    def __init__(self, workdir: Path, upstream: str = CATALOG_HOST) -> None:
        self.upstream = upstream.rstrip("/")
        self.workdir = workdir
        self.mode = "pass"
        self.tables: set[str] = {"events"}
        self.intercepted: list[dict[str, Any]] = []
        self.server: ThreadingHTTPServer | None = None
        self.client = httpx.Client(timeout=120)

    def lost_response(self, table: str, response: httpx.Response) -> tuple[int, bytes, dict[str, str]]:
        """Lose only a successful commit response; preserve real errors and retry semantics."""
        lost = 200 <= response.status_code < 300
        evidence = {"mode": "lost", "table": table, "forwarded": True,
                    "upstream_status": response.status_code, "response_lost": lost}
        if not lost:
            evidence["upstream_error"] = redactor.text(response.text[:3000])
        self.intercepted.append(evidence)
        if not lost:
            return response.status_code, response.content, dict(response.headers)
        error = {"error": {"message": "poc3 fault injection (lost response)", "type": "ServiceFailure", "code": 502}}
        return 502, json.dumps(error).encode(), {"Content-Type": "application/json"}

    # -- TLS material ---------------------------------------------------------------------
    def _cert(self) -> tuple[Path, Path, Path]:
        d = Path(tempfile.mkdtemp(prefix="poc3-proxy-", dir=self.workdir))
        key, cert = d / "key.pem", d / "cert.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key),
                        "-out", str(cert), "-days", "2", "-subj", "/CN=127.0.0.1",
                        "-addext", "subjectAltName=IP:127.0.0.1"],
                       check=True, capture_output=True)  # fmt: skip
        import certifi

        bundle = d / "bundle.pem"
        bundle.write_text(Path(certifi.where()).read_text() + "\n" + cert.read_text())
        return key, cert, bundle

    def start(self) -> FaultProxy:
        key, cert, self.bundle = self._cert()
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_a) -> None:  # quiet
                pass

            def _respond(self, status: int, body: bytes, headers: dict[str, str]) -> None:
                self.send_response(status)
                for k, v in headers.items():
                    if k.lower() not in HOP:
                        self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _handle(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                path = self.path
                m = COMMIT_PATH.match(path.split("?")[0])
                is_job_commit = (self.command == "POST" and m is not None and m.group("table") in proxy.tables
                                 and b"hapsu.cleanup.gdpr-batch" in body)  # fmt: skip
                mode = proxy.mode if is_job_commit else "pass"
                if mode in ("reject", "unknown"):
                    proxy.intercepted.append({"mode": mode, "table": m.group("table"), "forwarded": False})
                    status = 409 if mode == "reject" else 502
                    err = {"error": {"message": f"poc3 fault injection ({mode})", "type": "CommitFailedException"
                                     if mode == "reject" else "ServiceFailure", "code": status}}  # fmt: skip
                    return self._respond(status, json.dumps(err).encode(), {"Content-Type": "application/json"})
                headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
                r = proxy.client.request(self.command, proxy.upstream + path, content=body, headers=headers)
                content = r.content
                if path.split("?")[0].endswith("/v1/config") and r.status_code == 200:
                    try:
                        cfg = r.json()
                        if "uri" in (cfg.get("overrides") or {}):
                            cfg["overrides"]["uri"] = proxy.base_uri_for(cfg["overrides"]["uri"])
                            content = json.dumps(cfg).encode()
                    except ValueError:
                        pass
                if mode == "lost":
                    return self._respond(*proxy.lost_response(m.group("table"), r))
                self._respond(r.status_code, content, dict(r.headers))

            do_GET = do_POST = do_DELETE = do_HEAD = do_PUT = _handle

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        self.server.socket = ctx.wrap_socket(self.server.socket, server_side=True)
        threading.Thread(target=self.server.serve_forever, daemon=True, name="poc3-faultproxy").start()
        return self

    @property
    def port(self) -> int:
        assert self.server is not None
        return self.server.server_address[1]

    def base_uri_for(self, real: str) -> str:
        return real.replace(self.upstream, f"https://127.0.0.1:{self.port}")

    def env(self, catalog_uri: str) -> dict[str, str]:
        """Environment for the job process: catalog through the proxy, trusted certificate."""
        return {"HAPSU_CATALOG_URI": self.base_uri_for(catalog_uri), "REQUESTS_CA_BUNDLE": str(self.bundle),
                "SSL_CERT_FILE": str(self.bundle)}  # fmt: skip

    def stop(self) -> None:
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self.server = None
        self.client.close()


def available() -> bool:
    return subprocess.run(["openssl", "version"], capture_output=True).returncode == 0 and bool(os.environ.get("PATH"))
