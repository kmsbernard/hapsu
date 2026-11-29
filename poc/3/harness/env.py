"""Paths, credentials, the run state file and redaction.

Credentials come from the environment only (CF_API_TOKEN, CF_ACCOUNT_ID). The instance's own
credentials (ingest write key, MCP token), which `hapsu cf init` prints once, are kept in a
0600 file under poc/.state/ (git-ignored), never in the state file, the report or a log.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[3]
POC_DIR = REPO / "poc" / "3"
STATE_ROOT = REPO / "poc" / ".state" / "poc3"
CURRENT = STATE_ROOT / "CURRENT"
CONTAINER_PROJECT = REPO / "apps" / "cleanup" / "container"
GENERATOR = REPO / "poc" / "lib" / "generate" / "generate.py"
CLI_DIST = REPO / "packages" / "cli" / "dist" / "hapsu.js"
NAMESPACE = "hapsu"
TABLES = ("events", "identity_edges")
PROJECT = "poc3"
CATALOG_HOST = "https://catalog.cloudflarestorage.com"


class HarnessError(RuntimeError):
    """The harness cannot continue; the phase stops and cleans up what it started."""


def now_utc() -> datetime:
    return datetime.now(UTC)


def iso(t: datetime | None = None) -> str:
    return (t or now_utc()).isoformat(timespec="seconds")


def log(msg: str) -> None:
    print(f"[{now_utc():%H:%M:%S}] {redactor.text(msg)}", file=sys.stderr, flush=True)


def token() -> str:
    t = (os.getenv("CF_API_TOKEN") or os.getenv("CLOUDFLARE_API_TOKEN") or "").strip()
    if not t:
        raise HarnessError("CF_API_TOKEN is not set (set -a; . ./.env; set +a)")
    return t


def account_id() -> str:
    a = (os.getenv("CF_ACCOUNT_ID") or os.getenv("CLOUDFLARE_ACCOUNT_ID") or "").strip()
    if not re.fullmatch(r"[0-9a-f]{32}", a):
        raise HarnessError("CF_ACCOUNT_ID is not set to a 32-hex account ID")
    return a


class Redactor:
    """Replaces every secret the harness knows about before anything is printed or written."""

    def __init__(self) -> None:
        self.pairs: dict[str, str] = {}

    def add(self, value: str | None, placeholder: str) -> None:
        if value and len(value) >= 6:
            self.pairs[value] = placeholder

    def text(self, s: str) -> str:
        for value, placeholder in sorted(self.pairs.items(), key=lambda kv: -len(kv[0])):
            s = s.replace(value, placeholder)
        return s

    def scrub(self, value: Any) -> Any:
        if isinstance(value, str):
            return self.text(value)
        if isinstance(value, dict):
            return {self.text(str(k)): self.scrub(v) for k, v in value.items()}
        if isinstance(value, (list, tuple)):
            return [self.scrub(v) for v in value]
        return value


redactor = Redactor()


def init_redactions() -> None:
    for name, placeholder in (("CF_API_TOKEN", "<token>"), ("CLOUDFLARE_API_TOKEN", "<token>"),
                              ("CF_ACCOUNT_ID", "<account>"), ("CLOUDFLARE_ACCOUNT_ID", "<account>"),
                              ("HAPSU_DATA_TOKEN", "<data-token>")):  # fmt: skip
        redactor.add((os.getenv(name) or "").strip(), placeholder)


def dump(path: Path, data: Any, *, mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(redactor.scrub(data), indent=2, ensure_ascii=False, default=str) + "\n")
    if mode is not None:
        os.chmod(tmp, mode)
    os.replace(tmp, path)


class State:
    """Everything a later phase needs, on disk. Each phase reads it, adds its section, saves.

    Layout: poc/.state/poc3/<instance>/state.json (no secrets), secrets.json (0600),
    results/*.json (object listings, workflow instances), gen/ (generator scratch).
    """

    def __init__(self, instance: str) -> None:
        self.instance = instance
        self.dir = STATE_ROOT / instance
        self.path = self.dir / "state.json"
        self.data: dict[str, Any] = json.loads(self.path.read_text()) if self.path.exists() else {}

    @classmethod
    def current(cls, name: str | None) -> State:
        if name is None:
            if not CURRENT.exists():
                raise HarnessError("no PoC 3 run recorded: run `setup` first or pass --name")
            name = CURRENT.read_text().strip()
        st = cls(name)
        if not st.path.exists():
            raise HarnessError(f"no state file for {name} at {st.path}")
        st.load_secrets()
        return st

    def save(self) -> None:
        self.data["updated_at"] = iso()
        dump(self.path, self.data)

    @property
    def secrets_path(self) -> Path:
        return self.dir / "secrets.json"

    def save_secrets(self, secrets: dict[str, str]) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        tmp = self.secrets_path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(secrets, f)
        os.replace(tmp, self.secrets_path)
        self.load_secrets()

    def load_secrets(self) -> dict[str, str]:
        if not self.secrets_path.exists():
            return {}
        s = json.loads(self.secrets_path.read_text())
        redactor.add(s.get("write_key"), "<write-key>")
        redactor.add(s.get("mcp_token"), "<mcp-token>")
        return s

    def phase(self, name: str) -> dict[str, Any]:
        return self.data.setdefault("phases", {}).setdefault(name, {})

    def result_path(self, name: str) -> Path:
        return self.dir / "results" / name

    def write_result(self, name: str, data: Any) -> Path:
        p = self.result_path(name)
        dump(p, data)
        return p

    def read_result(self, name: str) -> Any:
        p = self.result_path(name)
        return json.loads(p.read_text()) if p.exists() else None


def catalog_uri(bucket: str) -> str:
    return f"{CATALOG_HOST}/{account_id()}/{bucket}"


def warehouse(bucket: str) -> str:
    return f"{account_id()}_{bucket}"


def wait_until(pred, timeout_s: float, poll_s: float, what: str):
    start = time.monotonic()
    while True:
        value = pred()
        if value:
            return value
        if time.monotonic() - start > timeout_s:
            raise HarnessError(f"timed out after {timeout_s:.0f}s waiting for {what}")
        time.sleep(poll_s)
