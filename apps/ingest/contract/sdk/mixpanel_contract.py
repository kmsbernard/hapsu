# /// script
# requires-python = ">=3.10"
# dependencies = ["mixpanel==5.6.0"]
# [tool.uv]
# prerelease = "allow"
# ///
"""Live contract & stub recording for the Mixpanel Python SDK (5.6.0) over HTTPS (H3 / I12).

Run through:
  pnpm --filter @hapsu/ingest contract mixpanel --mode payloads --upstream stub
  pnpm --filter @hapsu/ingest contract mixpanel --mode faults --upstream stub

Uses the manifest-driven control server's per-run localhost TLS proxy (`transport: "https-required"`),
so `mixpanel.Consumer` / `mixpanel.BufferedConsumer` exercise their real HTTPS `api_host` and
urllib3 Retry adapter.
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.parse
import uuid as uuidlib
from typing import Any

import harness as h
import mixpanel
from mixpanel import BufferedConsumer, Consumer, Mixpanel, MixpanelException

SDK = "mixpanel"
VERSION = mixpanel.__version__
INFO = h.info("mixpanel")
KEY = INFO.get("fake_keys", {}).get("python", "FAKE_MIXPANEL_TOKEN_python000001")
MODE = h.run_mode()
UPSTREAM = h.run_upstream()
SENDER_META = INFO.get("sender") or {"id": "python", "package": SDK, "version": VERSION}
CA_CERT = INFO.get("ca_cert_path") or os.environ.get("HAPSU_CONTRACT_CA_CERT")
FORMAT2_DIR = h.out_dir() / "fixtures" / "mixpanel" / "python" / VERSION / "recorded"

report = h.Report(SDK, VERSION)
unknown_reqs: list[dict[str, Any]] = []


def uid(tag: str, name: str) -> str:
    return str(uuidlib.uuid5(uuidlib.NAMESPACE_URL, f"hapsu-contract/mixpanel/{tag}/{name}"))


def host_port_from_url(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        raise RuntimeError(f"Expected https proxy URL for mixpanel, got: {url}")
    return parsed.netloc


def make_consumer(proxy_url: str, *, retry_limit: int = 4, backoff: float = 0.1) -> Consumer:
    return Consumer(
        api_host=host_port_from_url(proxy_url),
        verify_cert=CA_CERT or True,
        retry_limit=retry_limit,
        retry_backoff_factor=backoff,
        request_timeout=10,
    )


def make_buffered(proxy_url: str, *, max_size: int = 10) -> BufferedConsumer:
    return BufferedConsumer(
        max_size=max_size,
        api_host=host_port_from_url(proxy_url),
        verify_cert=CA_CERT or True,
        retry_limit=4,
        retry_backoff_factor=0.1,
        request_timeout=10,
    )


def record_consumer_journey() -> dict[str, Any]:
    proxy = h.open_proxy(protocol="mixpanel", tls=True)
    report.check("consumer-journey:tls-enabled", proxy.tls, {"url": proxy.url})
    mp = Mixpanel(KEY, consumer=make_consumer(proxy.url))

    u = "mp-py-user-1"
    a = "mp-py-anon-1"
    calls: list[dict[str, Any]] = []

    mp.track(
        u,
        "order_completed",
        {
            "amount": 12000,
            "currency": "KRW",
            "hapsu_step": "mp-py#1",
            "$insert_id": uid("journey", "order"),
        },
    )
    calls.append({"marker": "mp-py#1", "kind": "track", "name": "order_completed", "user": u})

    mp.track(
        u,
        "결제_완료 🎉",
        {
            "상품": "커피",
            "note": "naïve – ✓",
            "hapsu_step": "mp-py#2",
            "$insert_id": uid("journey", "unicode"),
        },
    )
    calls.append({"marker": "mp-py#2", "kind": "track", "name": "결제_완료 🎉", "user": u})

    mp.track(
        "",
        "server_user_id_only",
        {
            "$user_id": u,
            "hapsu_step": "mp-py#3",
            "$insert_id": uid("journey", "empty-did"),
        },
    )
    calls.append({"marker": "mp-py#3", "kind": "track", "name": "server_user_id_only", "user": u})

    mp.track(
        u,
        "$identify",
        {
            "$identified_id": u,
            "$anon_id": f"$device:{a}",
            "$anon_distinct_id": f"$device:{a}",
            "hapsu_step": "mp-py#4",
            "$insert_id": uid("journey", "identify"),
        },
    )
    calls.append({"marker": "mp-py#4", "kind": "identify", "user": u, "edge": True})

    mp.people_set(u, {"plan": "pro", "hapsu_step": "mp-py#5"})
    calls.append({"marker": "mp-py#5", "kind": "set_profile", "user": u})

    mp.people_set_once(u, {"first_seen": "2026-12-05", "hapsu_step": "mp-py#6"})
    calls.append({"marker": "mp-py#6", "kind": "set_profile", "user": u})

    mp.people_increment(u, {"login_count": 1})

    mp.group_set("company", "acme", {"name": "Acme", "hapsu_step": "mp-py#7"})
    calls.append({"marker": "mp-py#7", "kind": "group", "groupType": "company", "groupId": "acme"})

    reqs = proxy.requests(ingest_only=True)
    unknowns = proxy.unknown_requests()
    unknown_reqs.extend(unknowns)

    for idx, req in enumerate(reqs, start=1):
        h.write_format2_fixture(FORMAT2_DIR, "consumer-journey", idx, req, SENDER_META, UPSTREAM)
    h.write_calls_file(FORMAT2_DIR, "consumer-journey", calls)

    report.check("consumer-journey:ingest-count", len(reqs) == 8, {"got": len(reqs)})
    report.check("consumer-journey:no-unknown", len(unknowns) == 0, {"unknown": len(unknowns)})
    return {"requests": len(reqs), "calls": len(calls), "paths": [r["path"] for r in reqs]}


def record_buffered_batch() -> dict[str, Any]:
    proxy = h.open_proxy(protocol="mixpanel", tls=True)
    buf = make_buffered(proxy.url, max_size=10)
    mp = Mixpanel(KEY, consumer=buf)

    u = "mp-py-batch-user"
    calls: list[dict[str, Any]] = []

    mp.track(
        u,
        "batch_event_1",
        {"seq": 1, "hapsu_step": "mp-batch#1", "$insert_id": uid("batch", "e1")},
    )
    calls.append({"marker": "mp-batch#1", "kind": "track", "name": "batch_event_1", "user": u})

    mp.track(
        u,
        "batch_event_2",
        {"seq": 2, "hapsu_step": "mp-batch#2", "$insert_id": uid("batch", "e2")},
    )
    calls.append({"marker": "mp-batch#2", "kind": "track", "name": "batch_event_2", "user": u})

    mp.people_set(u, {"tier": "enterprise", "hapsu_step": "mp-batch#3"})
    calls.append({"marker": "mp-batch#3", "kind": "set_profile", "user": u})

    buf.flush()
    calls.append({"kind": "flush"})

    reqs = proxy.requests(ingest_only=True)
    unknowns = proxy.unknown_requests()
    unknown_reqs.extend(unknowns)

    for idx, req in enumerate(reqs, start=1):
        h.write_format2_fixture(FORMAT2_DIR, "buffered-batch", idx, req, SENDER_META, UPSTREAM)
    h.write_calls_file(FORMAT2_DIR, "buffered-batch", calls)

    report.check("buffered-batch:ingest-count", len(reqs) == 2, {"got": len(reqs)})
    report.check("buffered-batch:no-unknown", len(unknowns) == 0, {"unknown": len(unknowns)})
    return {"requests": len(reqs), "calls": len(calls), "paths": [r["path"] for r in reqs]}


def measure_faults() -> list[dict[str, Any]]:
    """Measures real Mixpanel Python 5.6.0 retry & exception behavior over HTTPS (Decision 1)."""
    cases: list[tuple[str, str, list[dict[str, Any]]]] = [
        (
            "200-status-1",
            "Healthy 200 {status: 1, error: null}",
            [{"status": 200, "body": {"status": 1, "error": None}, "times": 1}],
        ),
        (
            "200-status-0-invalid-token",
            "Decision 1 recommended 200 {status: 0, error: 'invalid token'}",
            [{"status": 200, "body": {"status": 0, "error": "invalid token"}, "times": 10}],
        ),
        (
            "200-missing-status-key",
            "Hapsu-style 200 {error: 'unknown_write_key'} (without 'status' key)",
            [{"status": 200, "body": {"error": "unknown_write_key"}, "times": 10}],
        ),
        (
            "400-hapsu-body",
            "HTTP 400 {error: 'malformed_body'}",
            [{"status": 400, "body": {"error": "malformed_body"}, "times": 10}],
        ),
        (
            "400-mixpanel-body",
            "HTTP 400 {status: 0, error: 'malformed_body'}",
            [{"status": 400, "body": {"status": 0, "error": "malformed_body"}, "times": 10}],
        ),
        (
            "401-hapsu-body",
            "HTTP 401 {error: 'unknown_write_key'}",
            [{"status": 401, "body": {"error": "unknown_write_key"}, "times": 10}],
        ),
        (
            "401-mixpanel-body",
            "HTTP 401 {status: 0, error: 'unknown_write_key'}",
            [{"status": 401, "body": {"status": 0, "error": "unknown_write_key"}, "times": 10}],
        ),
        (
            "413-hapsu-body",
            "HTTP 413 {error: 'too_many_events'}",
            [{"status": 413, "body": {"error": "too_many_events"}, "times": 10}],
        ),
        (
            "429-no-retry-after",
            "HTTP 429 without Retry-After header",
            [{"status": 429, "body": {"status": 0, "error": "rate_limited"}, "times": 10}],
        ),
        (
            "429-with-retry-after-1s",
            "HTTP 429 with Retry-After: 1 (1x) then 200",
            [
                {
                    "status": 429,
                    "headers": {"retry-after": "1"},
                    "body": {"status": 0, "error": "rate_limited"},
                    "times": 1,
                }
            ],
        ),
        (
            "503-transient-1x",
            "HTTP 503 (1x) then 200",
            [{"status": 503, "body": {"status": 0, "error": "send_failed"}, "times": 1}],
        ),
        (
            "503-persistent",
            "HTTP 503 persistent (retry_limit=4)",
            [{"status": 503, "body": {"status": 0, "error": "send_failed"}, "times": 10}],
        ),
        (
            "drop-transient-1x",
            "Dropped TCP connection (1x) then 200 (design §8)",
            [{"action": "drop", "times": 1}],
        ),
        (
            "drop-persistent",
            "Dropped TCP connection persistent (retry_limit=4, design §8)",
            [{"action": "drop", "times": 10}],
        ),
    ]

    # Pair each remaining status with the opposite persistence setting. Keep the
    # response body identical so only the duration of the fault changes.
    for case_id, desc, plan in list(cases):
        if case_id in {
            "400-hapsu-body",
            "401-hapsu-body",
            "413-hapsu-body",
            "429-no-retry-after",
        }:
            cases.append(
                (f"{case_id}-first-only", f"{desc} (1x)", [{**plan[0], "times": 1}])
            )
        elif case_id == "429-with-retry-after-1s":
            cases.append(
                (
                    "429-persistent-retry-after-1s",
                    "HTTP 429, Retry-After: 1 persistent",
                    [{**plan[0], "times": 10}],
                )
            )

    results: list[dict[str, Any]] = []
    for case_id, desc, plan in cases:
        proxy = h.open_proxy(protocol="mixpanel", plan=plan, tls=True)
        mp = Mixpanel(KEY, consumer=make_consumer(proxy.url, retry_limit=4, backoff=0.1))
        t0 = time.monotonic()
        exc_type: str | None = None
        exc_msg: str | None = None
        try:
            mp.track("fault-user", "fault_probe", {"$insert_id": uid("fault", case_id)})
        except Exception as err:  # noqa: BLE001
            exc_type = type(err).__name__
            exc_msg = str(err)[:200]
        elapsed_ms = round((time.monotonic() - t0) * 1000)
        reqs = proxy.requests(ingest_only=True)
        statuses = [r["status"] for r in reqs]
        delivered = exc_type is None and len(statuses) > 0 and statuses[-1] == 200
        row = {
            "id": case_id,
            "description": desc,
            "attempts": len(reqs),
            "statuses": statuses,
            "elapsed_ms": elapsed_ms,
            "delivered": delivered,
            "exception_type": exc_type,
            "exception_message": exc_msg,
        }
        results.append(row)
        print(
            f"fault {case_id:28s} attempts={len(reqs)} delivered={delivered} exc={exc_type} ({elapsed_ms}ms)",
            flush=True,
        )

    # Key assertions verifying our measured expectations:
    by_id = {r["id"]: r for r in results}
    report.check("fault:200-status-1-delivered", by_id["200-status-1"]["delivered"])
    report.check(
        "fault:200-status-0-raises-MixpanelException",
        by_id["200-status-0-invalid-token"]["exception_type"] == "MixpanelException"
        and by_id["200-status-0-invalid-token"]["attempts"] == 1,
        by_id["200-status-0-invalid-token"],
    )
    report.check(
        "fault:503-transient-retries-and-recovers",
        by_id["503-transient-1x"]["delivered"] and by_id["503-transient-1x"]["attempts"] == 2,
        by_id["503-transient-1x"],
    )
    report.check(
        "fault:503-persistent-retries-4x",
        by_id["503-persistent"]["attempts"] == 5,
        by_id["503-persistent"],
    )
    return results


def main() -> int:
    happy = {
        "consumer_journey": record_consumer_journey(),
        "buffered_batch": record_buffered_batch(),
    }
    report.sections["happy_path"] = happy
    report.sections["unknown_requests"] = unknown_reqs

    fault_rows: list[dict[str, Any]] = []
    if MODE == "faults":
        fault_rows = measure_faults()
        report.sections["fault_scenarios"] = fault_rows
        report.sections["retry_table"] = {
            r["id"]: {
                "attempts": r["attempts"],
                "delivered": r["delivered"],
                "exception_type": r["exception_type"],
                "elapsed_ms": r["elapsed_ms"],
            }
            for r in fault_rows
        }

    lines = [
        f"# Mixpanel Python SDK Contract & Stub Recording (`mixpanel=={VERSION}`)",
        "",
        f"- **Mode**: `{MODE}` | **Upstream**: `{UPSTREAM}` | **Transport**: HTTPS (localhost TLS)",
        f"- **Checks**: {len(report.checks) - len(report.failed)} passed, {len(report.failed)} failed",
        "",
        "## Recorded Payload Scenarios",
        f"- `consumer-journey`: {happy['consumer_journey']['requests']} requests ({', '.join(happy['consumer_journey']['paths'])})",
        f"- `buffered-batch`: {happy['buffered_batch']['requests']} requests ({', '.join(happy['buffered_batch']['paths'])})",
    ]
    if fault_rows:
        lines.extend(
            [
                "",
                "## Measured Fault & Retry Table (HTTPS, `retry_limit=4`, `backoff=0.1`)",
                "",
                "| Case | Attempts | Delivered | Exception | Elapsed (ms) |",
                "|---|---:|---|---|---:|",
            ]
        )
        for r in fault_rows:
            lines.append(
                f"| `{r['id']}` | {r['attempts']} | {'yes' if r['delivered'] else 'no'} | `{r['exception_type'] or 'none'}` | {r['elapsed_ms']} |"
            )

    report.write("\n".join(lines) + "\n")
    return 0 if not report.failed else 1


if __name__ == "__main__":
    sys.exit(main())
