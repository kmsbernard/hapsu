"""Shared helpers for the live contract scripts (segment_contract.py, posthog_contract.py).

Talks to the control server started by contract/run.ts (HAPSU_CONTRACT_CONTROL): opens one
proxy per scenario in front of the local hapsu-ingest Worker, reads back what the SDK sent
(proxy request log) and what the Worker did with it (captured stream rows and `ingest.*` log
lines). Standard library only, so it works in every SDK's uv environment.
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
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Optional

CONTRACT_DIR = pathlib.Path(__file__).resolve().parents[1]
RESULTS_DIR = CONTRACT_DIR / "results"
REPO_ROOT = CONTRACT_DIR.parents[2]
FIXTURES_DIR = REPO_ROOT / "fixtures"

# Every ingest path the Worker serves; auxiliary calls are told apart from these.
INGEST_PATH_PATTERN = r"^/(v1/(batch|b|track|identify|page|screen|group|alias)|batch/?|capture/?|i/v0/ai/batch/?)$"


def control_url() -> str:
    url = os.environ.get("HAPSU_CONTRACT_CONTROL")
    if not url:
        sys.exit(
            "HAPSU_CONTRACT_CONTROL is not set: run this through `pnpm --filter @hapsu/ingest "
            "contract`, which starts the local Worker and the control server."
        )
    return url


def _call(method: str, path: str, body: Any = None) -> Any:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(control_url() + path, data=data, method=method)
    req.add_header("content-type", "application/json")
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read())


def info() -> dict:
    return _call("GET", "/info")


@dataclass
class Proxy:
    id: str
    url: str
    opened: int

    def requests(self, ingest_only: bool = False) -> list[dict]:
        reqs = _call("GET", f"/proxies/{self.id}")["requests"]
        if ingest_only:
            import re

            pattern = re.compile(INGEST_PATH_PATTERN)
            reqs = [r for r in reqs if pattern.match(r["path"])]
        return reqs


def open_proxy(
    target: str = "main", plan: Optional[list[dict]] = None, ingest_only_plan: bool = True
) -> Proxy:
    body: dict[str, Any] = {"target": target, "plan": plan or []}
    if ingest_only_plan:
        body["path_pattern"] = INGEST_PATH_PATTERN
    res = _call("POST", "/proxies", body)
    return Proxy(res["id"], res["url"], res["opened"])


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
# Checks.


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
        RESULTS_DIR.mkdir(parents=True, exist_ok=True)
        stem = f"{self.sdk}-{self.version}"
        out = {
            "sdk": self.sdk,
            "version": self.version,
            "python": platform.python_version(),
            "ran_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "verdict": "PASS" if not self.failed else "FAIL",
            "partial_run": os.environ.get("HAPSU_CONTRACT_CASES") or None,
            "checks_passed": len(self.checks) - len(self.failed),
            "checks_failed": len(self.failed),
            **self.sections,
            "checks": self.checks,
        }
        path = RESULTS_DIR / f"{stem}.json"
        path.write_text(json.dumps(out, indent=2, ensure_ascii=False, default=str) + "\n")
        (RESULTS_DIR / f"{stem}.md").write_text(markdown)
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
    # persistent: every attempt gets the status; transient: only the first, then the Worker.
    mode: str = "persistent"
    # proxy: the proxy answers the status; worker: the real Worker does (key or limit setup).
    source: str = "proxy"
    target: str = "main"
    write_key: Optional[str] = None
    events: int = 3
    sync: bool = False
    overrides: dict = field(default_factory=dict)
    overrides_reason: Optional[str] = None
    # How long to keep watching for more attempts after the SDK reported the batch dropped.
    quiet_s: float = 15.0
    # Upper bound on the whole scenario.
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
    except Exception as exc:  # sync mode surfaces errors here, if at all
        raised = {"exception": type(exc).__name__, "message": str(exc)[:200]}
    flush_started = time.time()
    flush_raised: Optional[dict] = None
    try:
        driver.flush(client)
    except Exception as exc:
        flush_raised = {"exception": type(exc).__name__, "message": str(exc)[:200]}
    flush_s = round(time.time() - flush_started, 2)

    def delivered() -> int:
        found = {r["distinct_id"] for r in rows(all_captured()) if r["distinct_id"] in ids}
        return len(found)

    def last_request_age() -> float:
        reqs = proxy.requests(ingest_only=True)
        last = reqs[-1]["at"] / 1000 if reqs else started
        return time.time() - last

    # Settle: the batch was delivered, or the SDK reported it dropped (on_error) and then sent
    # nothing for `quiet_s`, or (sync mode / no callback) nothing was sent for `quiet_s`.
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
    # A delivered batch might still be resent (duplicates): watch a little longer.
    if settled_by == "delivered":
        time.sleep(3)
    try:
        driver.shutdown(client)
    except Exception as exc:
        flush_raised = flush_raised or {"exception": type(exc).__name__, "message": str(exc)[:200]}

    reqs = proxy.requests(ingest_only=True)
    aux = [r for r in proxy.requests() if r not in reqs]
    found_rows = [r for r in rows(all_captured()) if r["distinct_id"] in ids]
    times = [r["at"] / 1000 for r in reqs]
    delays = [round(b - a, 2) for a, b in zip(times, times[1:])]
    same_batch = len({tuple(sorted(r["event_ids"])) for r in reqs}) <= 1
    idents = driver.threads(client) | {runner_ident}
    sdk_logs = logs.for_threads(idents, since=started)
    per_id = {}
    for r in found_rows:
        per_id[r["distinct_id"]] = per_id.get(r["distinct_id"], 0) + 1
    statuses = [r["status"] for r in reqs]
    if len(found_rows) == 0:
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
        # Raw requests for fixtures; the caller pops this before writing results.
        "_sample": reqs[:2],
    }


def select_cases(cases: list[FaultCase]) -> list[FaultCase]:
    """HAPSU_CONTRACT_CASES=<regex> keeps only matching scenario IDs (for debugging the suite;
    results written from a partial run say so in `partial_run`)."""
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
# Fixtures.


def write_fixture(directory: pathlib.Path, name: str, request: dict, extra: dict) -> pathlib.Path:
    """Writes one proxy-recorded request in the PostHog/Segment fixture shape."""
    directory.mkdir(parents=True, exist_ok=True)
    headers = {
        k: v
        for k, v in request["headers"].items()
        if k in ("content-type", "content-encoding", "user-agent", "authorization", "x-retry-count", "if-none-match")
    }
    entry = {
        **extra,
        "method": request["method"],
        "path": request["path"],
        "query": request["query"],
        "headers": headers,
        "body": request["body_text"],
    }
    if request.get("raw_body_base64"):
        entry["raw_body_base64"] = request["raw_body_base64"]
    path = directory / f"{name}.json"
    path.write_text(json.dumps(entry, indent=2, ensure_ascii=False) + "\n")
    return path


def scrub(text: Optional[str]) -> Optional[str]:
    """Keeps the machine out of recorded bodies (exception stack frames carry paths)."""
    if text is None:
        return None
    text = text.replace(str(REPO_ROOT), "/repo")
    return text.replace(str(pathlib.Path.home()), "/home/user")


def b64(s: str) -> str:
    return base64.b64encode(s.encode()).decode()
