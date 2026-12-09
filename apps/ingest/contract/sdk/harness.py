"""Protocol-neutral shared helpers for Python SDK recording & contract scripts (H2a).

Talks to the manifest-driven control server started by `contract/run.ts`
(`HAPSU_CONTRACT_CONTROL`): opens one proxy per scenario (HTTP or TLS, worker or stub
upstream), relies on the server's manifest `classify`/`decode`/`events`/`findKeys`, writes
Format 2 fixtures + `*.calls.json` into the scratch output directory, and emits the unified
result schema (design §8). Standard library only, zero protocol names.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import pathlib
import platform
import sys
import threading
import time
import traceback
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Optional

CONTRACT_DIR = pathlib.Path(__file__).resolve().parents[1]
RESULTS_DIR = CONTRACT_DIR / "results"
REPO_ROOT = CONTRACT_DIR.parents[2]
FIXTURES_DIR = REPO_ROOT / "fixtures"

# Allowlisted request headers stored in Format 2 fixtures (never cookies, §7.1).
FIXTURE_HEADER_ALLOWLIST = frozenset(
    {
        "content-type",
        "content-encoding",
        "user-agent",
        "authorization",
        "x-retry-count",
        "if-none-match",
        "origin",
        "access-control-request-method",
        "access-control-request-headers",
    }
)


def control_url() -> str:
    url = os.environ.get("HAPSU_CONTRACT_CONTROL")
    if not url:
        sys.exit(
            "HAPSU_CONTRACT_CONTROL is not set: run this through `pnpm --filter @hapsu/ingest "
            "contract` or `pnpm harness record <protocol>`, which starts the control server."
        )
    return url


def current_protocol() -> Optional[str]:
    return os.environ.get("HAPSU_CONTRACT_PROTOCOL") or None


def current_sender() -> Optional[str]:
    return os.environ.get("HAPSU_CONTRACT_SENDER") or None


def run_mode() -> str:
    return os.environ.get("HAPSU_CONTRACT_MODE", "faults")


def run_upstream() -> str:
    return os.environ.get("HAPSU_CONTRACT_UPSTREAM", "worker")


def out_dir() -> pathlib.Path:
    raw = os.environ.get("HAPSU_CONTRACT_OUT_DIR")
    if raw:
        return pathlib.Path(raw)
    return CONTRACT_DIR / "results"


def _call(method: str, path: str, body: Any = None) -> Any:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(control_url() + path, data=data, method=method)
    req.add_header("content-type", "application/json")
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read())


def info(protocol: Optional[str] = None, sender: Optional[str] = None) -> dict:
    proto = protocol or current_protocol()
    snd = sender or current_sender()
    params: dict[str, str] = {}
    if proto:
        params["protocol"] = proto
    if snd:
        params["sender"] = snd
    qs = f"?{urllib.parse.urlencode(params)}" if params else ""
    return _call("GET", f"/info{qs}")


@dataclass
class Proxy:
    id: str
    url: str
    opened: int
    tls: bool = False

    def requests(self, ingest_only: bool = False) -> list[dict]:
        reqs = _call("GET", f"/proxies/{self.id}")["requests"]
        if ingest_only:
            reqs = [r for r in reqs if r.get("route_kind") == "ingest"]
        return reqs

    def unknown_requests(self) -> list[dict]:
        return [r for r in self.requests(ingest_only=False) if r.get("route_kind") == "unknown"]


def open_proxy(
    target: str = "main",
    plan: Optional[list[dict]] = None,
    ingest_only_plan: bool = True,
    protocol: Optional[str] = None,
    sender: Optional[str] = None,
    tls: Optional[bool] = None,
) -> Proxy:
    body: dict[str, Any] = {
        "target": target,
        "plan": plan or [],
        "ingest_only_plan": ingest_only_plan,
    }
    proto = protocol or current_protocol()
    snd = sender or current_sender()
    if proto:
        body["protocol"] = proto
    if snd:
        body["sender"] = snd
    if tls is not None:
        body["tls"] = tls
    res = _call("POST", "/proxies", body)
    return Proxy(res["id"], res["url"], res["opened"], bool(res.get("tls", False)))


class Captured:
    """Cursor over the rows and `ingest.*` log lines the Worker produced."""

    def __init__(self) -> None:
        self.cursor = _call("GET", "/captured?since=0")["next"]

    def take(self, project: Optional[str] = None) -> list[dict]:
        """Items since the last take, of one project only when given: the SDK scripts run
        concurrently, each with its own write key and project."""
        res = _call("GET", f"/captured?since={self.cursor}")
        self.cursor = res["next"]
        items = res["items"]
        if project is not None:
            items = [i for i in items if i["value"].get("project_id") == project]
        return items


def all_captured() -> list[dict]:
    return _call("GET", "/captured?since=0")["items"]


def rows(items: list[dict], stream: str = "events") -> list[dict]:
    return [i["value"] for i in items if i["kind"] == "row" and i["stream"] == stream]


def log_lines(items: list[dict], kind: str) -> list[dict]:
    return [i["value"] for i in items if i["kind"] == kind]


# ---------------------------------------------------------------------------------------------
# SDK log capture, attributed to threads so parallel scenarios keep their own lines.


class LogCapture(logging.Handler):
    def __init__(self, logger_name: str) -> None:
        super().__init__(level=logging.WARNING)
        self.records: list[dict] = []
        self._lock = threading.Lock()
        logging.getLogger(logger_name).addHandler(self)

    def emit(self, record: logging.LogRecord) -> None:
        with self._lock:
            self.records.append(
                {
                    "t": record.created,
                    "thread": record.thread,
                    "level": record.levelname,
                    "message": record.getMessage()[:300],
                }
            )

    def for_threads(self, idents: set[int], since: float = 0.0) -> list[dict]:
        with self._lock:
            return [r for r in self.records if r["thread"] in idents and r["t"] >= since]

    def since(self, t: float) -> list[dict]:
        with self._lock:
            return [r for r in self.records if r["t"] >= t]


# ---------------------------------------------------------------------------------------------
# Checks & Unified Results Schema (§8).


@dataclass
class Report:
    sdk: str
    version: str
    checks: list[dict] = field(default_factory=list)
    sections: dict[str, Any] = field(default_factory=dict)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def check(self, name: str, ok: bool, detail: Any = None) -> bool:
        with self.lock:
            self.checks.append({"name": name, "ok": bool(ok), "detail": detail})
        mark = "ok  " if ok else "FAIL"
        suffix = "" if ok or detail is None else f" -- {json.dumps(detail, default=str)[:400]}"
        print(f"{mark} {name}{suffix}", flush=True)
        return ok

    @property
    def failed(self) -> list[dict]:
        return [c for c in self.checks if not c["ok"]]

    def write(self, markdown: str) -> pathlib.Path:
        stem = f"{self.sdk}-{self.version}"
        partial = os.environ.get("HAPSU_CONTRACT_CASES") or None
        out = {
            "sdk": self.sdk,
            "version": self.version,
            "python": platform.python_version(),
            "mode": run_mode(),
            "upstream": run_upstream(),
            "ran_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "verdict": "PASS" if not self.failed else "FAIL",
            "partial_run": partial,
            "checks_passed": len(self.checks) - len(self.failed),
            "checks_failed": len(self.failed),
            "happy_path": self.sections.get("happy_path", {}),
            "aux_calls": self.sections.get("aux_calls", {}),
            "unknown_requests": self.sections.get("unknown_requests", []),
            "retry_table": self.sections.get("retry_table", {}),
            "fault_scenarios": self.sections.get("fault_scenarios", []),
            "differences_from_responses_ts": self.sections.get("differences_from_responses_ts", []),
            "coverage": self.sections.get(
                "coverage",
                {
                    "mode": run_mode(),
                    "upstream": run_upstream(),
                    "partial_run": bool(partial),
                },
            ),
            **{
                k: v
                for k, v in self.sections.items()
                if k
                not in {
                    "happy_path",
                    "aux_calls",
                    "unknown_requests",
                    "retry_table",
                    "fault_scenarios",
                    "differences_from_responses_ts",
                    "coverage",
                }
            },
            "checks": self.checks,
        }
        scratch_results = out_dir() / "results"
        scratch_results.mkdir(parents=True, exist_ok=True)
        path = scratch_results / f"{stem}.json"
        path.write_text(json.dumps(out, indent=2, ensure_ascii=False, default=str) + "\n")
        (scratch_results / f"{stem}.md").write_text(markdown)

        if (
            os.environ.get("HAPSU_CONTRACT_WRITE_RESULTS") == "1"
            and not partial
            and run_mode() == "faults"
            and run_upstream() == "worker"
        ):
            RESULTS_DIR.mkdir(parents=True, exist_ok=True)
            committed_path = RESULTS_DIR / f"{stem}.json"
            committed_path.write_text(json.dumps(out, indent=2, ensure_ascii=False, default=str) + "\n")
            (RESULTS_DIR / f"{stem}.md").write_text(markdown)
            return committed_path
        return path


def wait_until(predicate: Callable[[], bool], timeout: float, interval: float = 0.25) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


# ---------------------------------------------------------------------------------------------
# Error-status scenarios.


@dataclass
class FaultCase:
    """One row of the retry table: a status the SDK is answered, and how often."""

    id: str
    status: int
    retry_after: Optional[str] = None
    mode: str = "persistent"
    source: str = "proxy"
    target: str = "main"
    write_key: Optional[str] = None
    events: int = 3
    sync: bool = False
    drop: bool = False
    overrides: dict = field(default_factory=dict)
    overrides_reason: Optional[str] = None
    quiet_s: float = 15.0
    cap_s: float = 420.0


@dataclass
class SdkDriver:
    """What a fault scenario needs from one SDK."""

    name: str
    default_key: str
    error_body: Callable[[int], dict]
    make_client: Callable[[str, str, Callable, dict, bool], Any]
    send_events: Callable[[Any, list[str], str], None]
    flush: Callable[[Any], None]
    shutdown: Callable[[Any], None]
    threads: Callable[[Any], set[int]]


def run_fault(driver: SdkDriver, case: FaultCase, logs: LogCapture) -> dict:
    plan = []
    if case.source == "proxy":
        if case.drop:
            plan.append(
                {
                    "action": "drop",
                    "times": -1 if case.mode == "persistent" else 1,
                }
            )
        else:
            headers = {"retry-after": case.retry_after} if case.retry_after is not None else {}
            plan.append(
                {
                    "status": case.status,
                    "headers": headers,
                    "body": driver.error_body(case.status),
                    "times": -1 if case.mode == "persistent" else 1,
                }
            )
    proxy = open_proxy(case.target, plan)
    errors: list[dict] = []
    errors_lock = threading.Lock()
    upstream = run_upstream()

    def on_error(exc: Exception, batch: list) -> None:
        with errors_lock:
            errors.append(
                {
                    "t": time.time(),
                    "exception": type(exc).__name__,
                    "message": str(exc)[:200],
                    "batch_size": len(batch),
                }
            )

    started = time.time()
    runner_ident = threading.get_ident()
    client = driver.make_client(
        proxy.url, case.write_key or driver.default_key, on_error, case.overrides, case.sync
    )
    ids = [f"{case.id}-{i}" for i in range(case.events)]
    raised: Optional[dict] = None
    try:
        driver.send_events(client, ids, case.id)
    except Exception as exc:
        raised = {"exception": type(exc).__name__, "message": str(exc)[:200]}
    flush_started = time.time()
    flush_raised: Optional[dict] = None
    try:
        driver.flush(client)
    except Exception as exc:
        flush_raised = {"exception": type(exc).__name__, "message": str(exc)[:200]}
    flush_s = round(time.time() - flush_started, 2)

    def delivered() -> int:
        if upstream == "stub":
            reqs_now = proxy.requests(ingest_only=True)
            ok_events = sum(r.get("events") or 0 for r in reqs_now if 200 <= r["status"] < 300)
            return min(len(ids), ok_events)
        found = {r["distinct_id"] for r in rows(all_captured()) if r["distinct_id"] in ids}
        return len(found)

    def last_request_age() -> float:
        reqs = proxy.requests(ingest_only=True)
        last = reqs[-1]["at"] / 1000 if reqs else started
        return time.time() - last

    deadline = started + case.cap_s
    settled_by = "cap"
    while time.time() < deadline:
        if delivered() == len(ids):
            settled_by = "delivered"
            break
        with errors_lock:
            reported = bool(errors)
        if (reported or case.sync) and last_request_age() >= case.quiet_s:
            settled_by = "dropped_and_quiet" if reported else "quiet"
            break
        time.sleep(0.5)
    if settled_by == "delivered":
        time.sleep(3)
    try:
        driver.shutdown(client)
    except Exception as exc:
        flush_raised = flush_raised or {"exception": type(exc).__name__, "message": str(exc)[:200]}

    all_reqs = proxy.requests(ingest_only=False)
    reqs = [r for r in all_reqs if r.get("route_kind") == "ingest"]
    aux = [r for r in all_reqs if r.get("route_kind") != "ingest"]
    found_rows = [r for r in rows(all_captured()) if r["distinct_id"] in ids] if upstream == "worker" else []
    times = [r["at"] / 1000 for r in reqs]
    delays = [round(b - a, 2) for a, b in zip(times, times[1:])]
    same_batch = len({tuple(sorted(r["event_ids"])) for r in reqs}) <= 1
    idents = driver.threads(client) | {runner_ident}
    sdk_logs = logs.for_threads(idents, since=started)
    per_id: dict[str, int] = {}
    for r in found_rows:
        per_id[r["distinct_id"]] = per_id.get(r["distinct_id"], 0) + 1
    statuses = [r["status"] for r in reqs]
    if upstream == "stub":
        ok_count = sum(1 for s in statuses if 200 <= s < 300)
        if ok_count == 0:
            outcome = "dropped" if (errors or case.sync or settled_by != "cap") else "unknown"
        else:
            outcome = "delivered"
    elif len(found_rows) == 0:
        outcome = "dropped" if (errors or case.sync or settled_by != "cap") else "unknown"
    elif len(per_id) == len(ids):
        outcome = "delivered"
    else:
        outcome = "partial"
    return {
        "id": case.id,
        "status": case.status,
        "retry_after": case.retry_after,
        "mode": case.mode,
        "source": case.source,
        "sync_mode": case.sync,
        "config_overrides": case.overrides,
        "overrides_reason": case.overrides_reason,
        "events": len(ids),
        "attempts": len(reqs),
        "statuses": statuses,
        "delays_s": delays,
        "total_s": round(times[-1] - times[0], 2) if times else 0,
        "same_batch_every_attempt": same_batch,
        "x_retry_count": [r["headers"].get("x-retry-count") for r in reqs],
        "outcome": outcome,
        "rows_delivered": len(found_rows),
        "duplicate_rows": sum(n - 1 for n in per_id.values()),
        "on_error_calls": errors,
        "raised_to_caller": raised,
        "flush_s": flush_s,
        "flush_raised": flush_raised,
        "sdk_log_lines": sdk_logs,
        "aux_requests": [f"{r['method']} {r['path']}" for r in aux],
        "settled_by": settled_by,
        "_sample": reqs[:2],
    }


def select_cases(cases: list[FaultCase]) -> list[FaultCase]:
    """HAPSU_CONTRACT_CASES=<regex> keeps only matching scenario IDs (partial_run)."""
    import re

    pattern = os.environ.get("HAPSU_CONTRACT_CASES")
    if not pattern:
        return cases
    return [c for c in cases if re.search(pattern, c.id)]


def run_parallel(fn: Callable[[Any], dict], items: list[Any]) -> list[dict]:
    results: list[Optional[dict]] = [None] * len(items)

    def work(i: int, item: Any) -> None:
        try:
            results[i] = fn(item)
        except Exception:
            results[i] = {"id": getattr(item, "id", str(i)), "error": traceback.format_exc()}

    threads = [threading.Thread(target=work, args=(i, it), daemon=True) for i, it in enumerate(items)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return [r or {} for r in results]


# ---------------------------------------------------------------------------------------------
# Format 2 fixtures & call facts (§7.1, §8).


def _parse_response_body(raw: str) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw)
    except Exception:
        return raw


def write_format2_fixture(
    directory: pathlib.Path,
    scenario: str,
    seq: int,
    request: dict,
    sender: dict[str, Any],
    upstream: str,
    expect: Optional[dict[str, Any]] = None,
    extra_headers: Optional[list[str]] = None,
) -> pathlib.Path:
    """Writes one proxy-recorded request in Format 2 (§7.1) with consistent scrubbed bytes."""
    import gzip as gzip_mod

    directory.mkdir(parents=True, exist_ok=True)
    allowed_headers = FIXTURE_HEADER_ALLOWLIST | frozenset(
        h.lower() for h in (extra_headers or [])
    )
    headers = {
        k.lower(): v
        for k, v in request["headers"].items()
        if k.lower() in allowed_headers
    }
    received_at = (
        datetime.fromtimestamp(request["at"] / 1000, tz=timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )
    raw_text = request.get("body_text")
    scrubbed_text = scrub(raw_text)
    body_b64 = request.get("body_base64") or ""
    if raw_text is not None and scrubbed_text is not None and scrubbed_text != raw_text:
        plain_bytes = scrubbed_text.encode("utf-8")
        if headers.get("content-encoding", "").lower() == "gzip":
            body_b64 = base64.b64encode(gzip_mod.compress(plain_bytes)).decode("ascii")
        else:
            body_b64 = base64.b64encode(plain_bytes).decode("ascii")
    entry: dict[str, Any] = {
        "format": 2,
        "scenario": scenario,
        "seq": seq,
        "origin": "recorded",
        "upstream": upstream,
        "sender": {
            "id": sender.get("id", "python"),
            **({"package": sender["package"]} if sender.get("package") else {}),
            "version": sender.get("version", ""),
        },
        "received_at": received_at,
        "client_ip": "192.0.2.10",
        "request": {
            "method": request["method"],
            "path": request["path"],
            "query": request["query"],
            "headers": headers,
            "body_base64": body_b64,
            "body_text": scrubbed_text,
        },
        "response": {
            "status": request["status"],
            "headers": request.get("response_headers") or {},
            "body": _parse_response_body(request.get("response_body") or ""),
        },
    }
    if expect is not None:
        entry["expect"] = expect
    path = directory / f"{scenario}-{seq:02d}.json"
    path.write_text(json.dumps(entry, indent=2, ensure_ascii=False) + "\n")
    return path


def write_calls_file(directory: pathlib.Path, scenario: str, calls: list[dict[str, Any]]) -> pathlib.Path:
    """Writes `<scenario>.calls.json` for Layer 2 call-fact verification (§7.2)."""
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{scenario}.calls.json"
    path.write_text(json.dumps({"calls": calls}, indent=2, ensure_ascii=False) + "\n")
    return path


def scrub(text: Optional[str]) -> Optional[str]:
    """Keeps the machine out of recorded bodies (exception stack frames carry paths)."""
    if text is None:
        return None
    text = text.replace(str(REPO_ROOT), "/repo")
    return text.replace(str(pathlib.Path.home()), "/home/user")


def b64(s: str) -> str:
    return base64.b64encode(s.encode()).decode()
