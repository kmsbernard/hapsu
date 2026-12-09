# /// script
# requires-python = ">=3.10"
# dependencies = ["posthog==8.15.2"]
# ///
"""Stub recording & fault measurement for the posthog Python SDK 8.x (Capture v1, H14 / #63).

Run through:
  pnpm --filter @hapsu/ingest contract posthog --sender python-v1 --mode payloads --upstream stub --out <scratch>
  pnpm --filter @hapsu/ingest contract posthog --sender python-v1 --mode faults --upstream stub --out <scratch>

Records strictly against the local manifest-driven stub proxy (zero live vendor calls).
Writes Format 2 fixtures and `all-call-types.calls.json` to
`<out_dir>/fixtures/posthog/python-v1/<version>/recorded/` and results to
`<out_dir>/results/posthog-<version>.{json,md}`.
"""

from __future__ import annotations

import json
import os
import sys
import time
import uuid as uuidlib
import warnings
from typing import Any

import harness as h
import posthog
from posthog import Posthog

SDK = "posthog"
SENDER_ID = "python-v1"
VERSION = posthog.VERSION
INFO = h.info("posthog", SENDER_ID)
KEY = INFO.get("fake_keys", {}).get(
    SENDER_ID, "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00"
)
PERSONAL_KEY = INFO.get("fake_keys", {}).get(
    "python-personal", "phx_FAKEPERSONALKEYFAKEPERSONALKEYFAKE000000"
)
EXTRA_HEADERS: list[str] = list(INFO.get("recorded_headers") or [])
MODE = h.run_mode()
UPSTREAM = h.run_upstream()
SENDER_META = {
    "id": SENDER_ID,
    "package": SDK,
    "version": VERSION,
}
FORMAT2_DIR = h.out_dir() / "fixtures" / "posthog" / SENDER_ID / VERSION / "recorded"

for var in ("POSTHOG_CAPTURE_MODE", "POSTHOG_CAPTURE_COMPRESSION"):
    os.environ.pop(var, None)

report = h.Report(SDK, VERSION)
logs = h.LogCapture("posthog")
unknown_reqs: list[dict[str, Any]] = []


def uid(tag: str, name: str) -> str:
    return str(uuidlib.uuid5(uuidlib.NAMESPACE_URL, f"hapsu-contract-v1/{tag}/{name}"))


def make_client(
    url: str,
    key: str,
    on_error: Any,
    overrides: dict[str, Any],
    sync: bool,
) -> Posthog:
    return Posthog(key, host=url, on_error=on_error, sync_mode=sync, **overrides)


def consumer_threads(client: Posthog) -> set[int]:
    return {c.ident for c in (client.consumers or []) if c.ident is not None}


def record_all_call_types_journey() -> dict[str, Any]:
    """Canonical Layer 2 journey with `hapsu_step` markers and `all-call-types.calls.json`."""
    proxy = h.open_proxy(protocol="posthog", sender=SENDER_ID)
    errors: list[str] = []
    client = make_client(
        proxy.url,
        KEY,
        lambda e, b: errors.append(repr(e)),
        {"capture_compression": "none"},
        False,
    )
    u, a = "ph-v1-user", "ph-v1-anon"
    calls_spec = [
        {"marker": "all-call-types#1", "kind": "track", "name": "order_completed", "user": u},
        {"kind": "identify", "user": u, "edge": True},
        {"marker": "all-call-types#3", "kind": "screen", "name": "홈", "user": u},
        {"marker": "all-call-types#4", "kind": "group"},
        {"kind": "alias", "user": a, "edge": True},
    ]
    client.capture(
        "order_completed",
        distinct_id=u,
        uuid=uid("journey", "track"),
        properties={"hapsu_step": "all-call-types#1", "amount": 12000, "currency": "KRW"},
    )
    client.capture(
        "$identify",
        distinct_id=u,
        uuid=uid("journey", "identify"),
        properties={"$anon_distinct_id": a, "$set": {"plan": "pro"}},
    )
    client.capture(
        "$screen",
        distinct_id=u,
        uuid=uid("journey", "screen"),
        properties={"hapsu_step": "all-call-types#3", "$screen_name": "홈"},
    )
    client.group_identify(
        "company",
        "acme",
        {"hapsu_step": "all-call-types#4", "name": "Acme"},
        uuid=uid("journey", "group"),
    )
    client.alias(previous_id=a, distinct_id=u, uuid=uid("journey", "alias"))
    client.flush()
    client.shutdown()

    reqs = proxy.requests(ingest_only=True)
    unknowns = proxy.unknown_requests()
    unknown_reqs.extend(unknowns)
    report.check("journey: SDK reported no error", not errors, errors)
    report.check(
        "journey: every ingest request answered 200 on /i/v1/analytics/events",
        len(reqs) > 0
        and all(r["status"] == 200 and r["path"] == "/i/v1/analytics/events" for r in reqs),
        [(r["path"], r["status"]) for r in reqs],
    )
    report.check("journey: no unknown requests", not unknowns, unknowns)
    for idx, req in enumerate(reqs, start=1):
        h.write_format2_fixture(
            FORMAT2_DIR,
            "all-call-types",
            idx,
            req,
            SENDER_META,
            UPSTREAM,
            extra_headers=EXTRA_HEADERS,
        )
    h.write_calls_file(FORMAT2_DIR, "all-call-types", calls_spec)
    return {
        "requests": [f"{r['method']} {r['path']} ({r['events']} events)" for r in reqs],
        "headers": [sorted(r["headers"].keys()) for r in reqs],
    }


def record_rich_payloads() -> dict[str, Any]:
    """Records rich Capture v1 payloads (plain, default/gzip compression, and /i/v1/ai/events)."""
    out: dict[str, Any] = {}

    for label, overrides in [
        ("rich-plain", {"capture_compression": "none", "capture_ai_compression": "none"}),
        ("rich-default-compression", {}),
        ("rich-gzip", {"capture_compression": "gzip", "capture_ai_compression": "gzip"}),
    ]:
        tag = f"ph-v1-{label}"
        u, a = f"{tag}-user", f"{tag}-anon"
        proxy = h.open_proxy(protocol="posthog", sender=SENDER_ID)
        errors: list[str] = []
        t0 = time.time()
        client = make_client(proxy.url, KEY, lambda e, b: errors.append(repr(e)), overrides, False)

        client.capture(
            "order_completed",
            distinct_id=u,
            uuid=uid(tag, "capture"),
            properties={"amount": 12000, "currency": "KRW"},
        )
        client.capture(
            "report_exported",
            distinct_id=u,
            uuid=uid(tag, "groups-session"),
            groups={"company": "acme"},
            properties={
                "$session_id": f"{tag}-sess",
                "$window_id": f"{tag}-win",
            },
        )
        client.capture(
            "cron_ran",
            uuid=uid(tag, "personless"),
            properties={"job": "ttl"},
        )
        client.capture(
            "invoice_paid",
            distinct_id=1234567,
            uuid=uid(tag, "numeric-id"),
        )
        client.capture(
            "결제_완료 🎉",
            distinct_id=u,
            uuid=uid(tag, "non-ascii"),
            properties={"상품": "커피", "note": "naïve – ✓"},
        )
        client.capture(
            "options_lifted",
            distinct_id=u,
            uuid=uid(tag, "options"),
            properties={"$ignore_sent_at": True, "$process_person_profile": False},
        )
        client.set(distinct_id=u, uuid=uid(tag, "set"), properties={"plan": "pro"})
        client.set_once(
            distinct_id=u, uuid=uid(tag, "set-once"), properties={"first_seen": "2026-12-09"}
        )
        client.group_identify("company", "acme", {"name": "Acme"}, uuid=uid(tag, "group"))
        client.alias(previous_id=a, distinct_id=u, uuid=uid(tag, "alias"))
        client.capture(
            "$identify",
            distinct_id=u,
            uuid=uid(tag, "identify"),
            properties={"$anon_distinct_id": a, "$set": {"plan": "pro"}},
        )
        client.capture(
            "$screen",
            distinct_id=u,
            uuid=uid(tag, "screen"),
            properties={"$screen_name": "홈"},
        )
        client.capture_exception(ValueError("boom"), distinct_id=u, uuid=uid(tag, "exception"))
        client.capture_ai(
            "$ai_generation",
            distinct_id=u,
            uuid=uid(tag, "ai"),
            properties={"$ai_model": "m-1", "$ai_input_tokens": 12, "$ai_output_tokens": 3},
        )
        with client.new_context():
            client.identify_context(f"{tag}-ctx-user")
            client.tag("request_path", "/checkout")
            client.capture("context_event", uuid=uid(tag, "context"))

        client.flush()
        client.shutdown()

        reqs = proxy.requests(ingest_only=True)
        aux = [r for r in proxy.requests() if r.get("route_kind") != "ingest"]
        unknowns = proxy.unknown_requests()
        unknown_reqs.extend(unknowns)

        paths = sorted({r["path"] for r in reqs})
        encodings = sorted({r["headers"].get("content-encoding", "none") for r in reqs})
        report.check(f"{label}: SDK reported no error", not errors, errors)
        report.check(f"{label}: SDK logged no warning", not logs.since(t0), logs.since(t0))
        report.check(
            f"{label}: every request answered 200",
            len(reqs) >= 2 and all(r["status"] == 200 for r in reqs),
            [(r["path"], r["status"]) for r in reqs],
        )
        report.check(
            f"{label}: uses /i/v1/analytics/events and /i/v1/ai/events",
            paths == ["/i/v1/ai/events", "/i/v1/analytics/events"],
            paths,
        )
        report.check(f"{label}: no aux calls", not aux, [f"{r['method']} {r['path']}" for r in aux])
        report.check(f"{label}: no unknown requests", not unknowns, unknowns)

        if label in ("rich-plain", "rich-gzip"):
            suffix = "plain" if label == "rich-plain" else "gzip"
            analytics_seq = 0
            ai_seq = 0
            for r in reqs:
                if r["path"] == "/i/v1/ai/events":
                    ai_seq += 1
                    h.write_format2_fixture(
                        FORMAT2_DIR,
                        f"ai-batch-rich-{suffix}",
                        ai_seq,
                        r,
                        SENDER_META,
                        UPSTREAM,
                        extra_headers=EXTRA_HEADERS,
                    )
                else:
                    analytics_seq += 1
                    h.write_format2_fixture(
                        FORMAT2_DIR,
                        f"batch-rich-{suffix}",
                        analytics_seq,
                        r,
                        SENDER_META,
                        UPSTREAM,
                        extra_headers=EXTRA_HEADERS,
                    )

        out[label] = {
            "requests": [
                {
                    "path": r["path"],
                    "events": r["events"],
                    "content_encoding": r["headers"].get("content-encoding"),
                    "wire_bytes": r["wire_bytes"],
                }
                for r in reqs
            ],
            "encodings": encodings,
        }

    return out


def record_aux_calls() -> dict[str, Any]:
    """Verifies aux calls (flags + local evaluation + remote config) against the stub."""
    out: dict[str, Any] = {}
    warnings.simplefilter("ignore", DeprecationWarning)

    proxy = h.open_proxy(protocol="posthog", sender=SENDER_ID)
    t0 = time.time()
    client = make_client(proxy.url, KEY, None, {}, False)
    results = {
        "feature_enabled": client.feature_enabled("new-checkout", "flag-user"),
        "evaluate_flags.is_enabled": client.evaluate_flags("flag-user").is_enabled("new-checkout"),
    }
    client.flush()
    time.sleep(0.5)
    client.shutdown()
    reqs = proxy.requests()
    unknowns = proxy.unknown_requests()
    unknown_reqs.extend(unknowns)
    flag_reqs = [r for r in reqs if r["path"].startswith("/flags")]
    report.check(
        "aux remote flags: every /flags call answered 200",
        len(flag_reqs) > 0 and all(r["status"] == 200 for r in flag_reqs),
        [(r["path"], r["status"]) for r in flag_reqs],
    )
    report.check("aux remote flags: SDK logged no warning", not logs.since(t0), logs.since(t0))
    report.check("aux remote flags: no unknown requests", not unknowns, unknowns)
    out["remote_evaluation"] = {
        "results": {k: repr(v) for k, v in results.items()},
        "side_calls": [
            f"{r['method']} {r['path']}?{r['query']} -> {r['status']}"
            for r in reqs
            if r.get("route_kind") != "ingest"
        ],
    }

    proxy2 = h.open_proxy(protocol="posthog", sender=SENDER_ID)
    t1 = time.time()
    client2 = make_client(proxy2.url, KEY, None, {"secret_key": PERSONAL_KEY}, False)
    local_flag = client2.feature_enabled("new-checkout", "flag-user")
    client2.flush()
    time.sleep(0.5)
    client2.shutdown()
    reqs2 = proxy2.requests()
    unknowns2 = proxy2.unknown_requests()
    unknown_reqs.extend(unknowns2)
    side2 = [r for r in reqs2 if r.get("route_kind") != "ingest"]
    report.check(
        "aux local evaluation: every side call answered 200",
        len(side2) > 0 and all(r["status"] == 200 for r in side2),
        [(r["path"], r["status"]) for r in side2],
    )
    report.check("aux local evaluation: SDK logged no warning", not logs.since(t1), logs.since(t1))
    report.check("aux local evaluation: no unknown requests", not unknowns2, unknowns2)
    out["local_evaluation"] = {
        "feature_enabled": repr(local_flag),
        "side_calls": [f"{r['method']} {r['path']} -> {r['status']}" for r in side2],
    }
    return out


# ---------------------------------------------------------------------------------------------
# Fault & retry measurements against local stub.


def send_events(client: Posthog, ids: list[str], tag: str) -> None:
    for i in ids:
        client.capture(f"fault {tag}", distinct_id=i, uuid=uid("fault", f"{tag}-{i}"))


DRIVER = h.SdkDriver(
    name=SDK,
    default_key=KEY,
    error_body=lambda status: {"error": f"stub_fault_{status}"},
    make_client=make_client,
    send_events=send_events,
    flush=lambda c: c.flush(),
    shutdown=lambda c: c.shutdown(),
    threads=consumer_threads,
)

RA = "2"


def fault_cases() -> list[h.FaultCase]:
    F = h.FaultCase
    cases: list[h.FaultCase] = []
    for status, ra in [
        (400, None),
        (401, None),
        (403, None),
        (404, None),
        (408, None),
        (413, None),
        (415, None),
        (429, RA),
        (429, None),
        (500, None),
        (503, None),
    ]:
        tag = f"{status}{'-ra' if ra else ''}"
        cases.append(F(f"ph-v1-{tag}-persistent", status, ra, quiet_s=6, cap_s=90))
        cases.append(F(f"ph-v1-{tag}-transient", status, ra, mode="transient", quiet_s=6, cap_s=90))
    cases.append(F("ph-v1-drop-persistent", 0, drop=True, quiet_s=6, cap_s=90))
    cases.append(F("ph-v1-drop-transient", 0, drop=True, mode="transient", quiet_s=6, cap_s=90))
    for status, ra in [(400, None), (401, None), (404, None), (429, RA), (503, None)]:
        tag = f"{status}{'-ra' if ra else ''}"
        cases.append(F(f"ph-v1-{tag}-sync", status, ra, sync=True, events=1, quiet_s=4, cap_s=90))
    return cases


def measure_v1_partial_responses() -> list[dict[str, Any]]:
    """Measures Capture v1 2xx per-event response handling (ok, absent, drop, retry, legacy body)."""
    u1 = uid("v1-resp", "ev1")
    u2 = uid("v1-resp", "ev2")
    cases: list[tuple[str, str, list[dict[str, Any]]]] = [
        (
            "200-empty-results",
            "200 {results: {}} (absent UUIDs treated as ok)",
            [{"status": 200, "body": {"results": {}}, "times": 1}],
        ),
        (
            "200-explicit-ok",
            "200 {results: {u1: ok, u2: ok}}",
            [
                {
                    "status": 200,
                    "body": {"results": {u1: {"result": "ok"}, u2: {"result": "ok"}}},
                    "times": 1,
                }
            ],
        ),
        (
            "200-partial-drop",
            "200 {results: {u1: ok, u2: drop}} (terminal per-event drop)",
            [
                {
                    "status": 200,
                    "body": {
                        "results": {
                            u1: {"result": "ok"},
                            u2: {"result": "drop", "details": "invalid_event"},
                        }
                    },
                    "times": 5,
                }
            ],
        ),
        (
            "200-partial-retry-transient",
            "200 {results: {u1: ok, u2: retry}} then 200 {results: {u2: ok}}",
            [
                {
                    "status": 200,
                    "body": {
                        "results": {
                            u1: {"result": "ok"},
                            u2: {"result": "retry", "details": "not_persisted"},
                        }
                    },
                    "times": 1,
                }
            ],
        ),
        (
            "200-legacy-v0-body",
            "200 {status: 1} (missing results map -> malformed 2xx)",
            [{"status": 200, "body": {"status": 1}, "times": 5}],
        ),
    ]

    rows: list[dict[str, Any]] = []
    for case_id, desc, plan in cases:
        proxy = h.open_proxy(protocol="posthog", sender=SENDER_ID, plan=plan)
        errors: list[dict[str, Any]] = []
        client = make_client(
            proxy.url,
            KEY,
            lambda e, b: errors.append(
                {"exception": type(e).__name__, "message": str(e)[:200], "batch_size": len(b)}
            ),
            {"capture_compression": "none"},
            False,
        )
        client.capture("ev_one", distinct_id="u1", uuid=u1)
        client.capture("ev_two", distinct_id="u2", uuid=u2)
        client.flush()
        time.sleep(1.0)
        client.shutdown()

        reqs = proxy.requests(ingest_only=True)
        attempt_uuids = [r["event_ids"] for r in reqs]
        attempt_headers = [
            {
                "attempt": r["headers"].get("posthog-attempt"),
                "request_id": r["headers"].get("posthog-request-id"),
            }
            for r in reqs
        ]
        row = {
            "id": case_id,
            "description": desc,
            "attempts": len(reqs),
            "statuses": [r["status"] for r in reqs],
            "event_ids_per_attempt": attempt_uuids,
            "same_request_id": len({h["request_id"] for h in attempt_headers}) <= 1,
            "posthog_attempt_headers": [h["attempt"] for h in attempt_headers],
            "on_error_calls": errors,
        }
        rows.append(row)
        print(
            f"v1-2xx {case_id:28s} attempts={len(reqs)} event_counts={[len(x) for x in attempt_uuids]} on_error={len(errors)}",
            flush=True,
        )

    by_id = {r["id"]: r for r in rows}
    report.check(
        "v1-2xx: empty results succeeds with 1 attempt and no error",
        by_id["200-empty-results"]["attempts"] == 1
        and not by_id["200-empty-results"]["on_error_calls"],
        by_id["200-empty-results"],
    )
    report.check(
        "v1-2xx: partial retry resends only the retry UUID with same PostHog-Request-Id",
        by_id["200-partial-retry-transient"]["attempts"] == 2
        and by_id["200-partial-retry-transient"]["event_ids_per_attempt"] == [[u1, u2], [u2]]
        and by_id["200-partial-retry-transient"]["same_request_id"],
        by_id["200-partial-retry-transient"],
    )
    report.check(
        "v1-2xx: partial drop is terminal (1 attempt) and invokes on_error",
        by_id["200-partial-drop"]["attempts"] == 1
        and len(by_id["200-partial-drop"]["on_error_calls"]) == 1,
        by_id["200-partial-drop"],
    )
    report.check(
        "v1-2xx: legacy {status: 1} body is terminal (1 attempt) and invokes on_error",
        by_id["200-legacy-v0-body"]["attempts"] == 1
        and len(by_id["200-legacy-v0-body"]["on_error_calls"]) == 1,
        by_id["200-legacy-v0-body"],
    )
    return rows


def summarize(results: list[dict[str, Any]]) -> dict[str, Any]:
    table: dict[str, Any] = {}
    for r in results:
        if r.get("sync_mode") or "status" not in r:
            continue
        key = (
            "drop"
            if r["status"] == 0
            else f"{r['status']}{'+Retry-After' if r.get('retry_after') else ''}"
        )
        row = table.setdefault(key, {})
        sample_reqs = r.get("_sample") or []
        req_ids = [s.get("headers", {}).get("posthog-request-id") for s in sample_reqs]
        row[r["mode"]] = {
            **{
                k: r.get(k)
                for k in ("attempts", "statuses", "delays_s", "total_s", "outcome", "flush_s")
            },
            "on_error": len(r.get("on_error_calls") or []),
            "sample_request_ids_stable": len(set(req_ids)) <= 1 if req_ids else None,
            "log": [l["message"] for l in r.get("sdk_log_lines", [])][-2:],
        }
    return table


def check_faults(results: list[dict[str, Any]]) -> None:
    for r in results:
        if "error" in r:
            report.check(f"{r['id']}: ran", False, r["error"])
            continue
        report.check(f"{r['id']}: no unexpected side calls", not r["aux_requests"], r["aux_requests"])
        report.check(
            f"{r['id']}: settled (not stopped by the cap)",
            r["settled_by"] != "cap",
            r["settled_by"],
        )


def markdown(
    table: dict[str, Any],
    results: list[dict[str, Any]],
    v1_2xx: list[dict[str, Any]],
    sections: dict[str, Any],
) -> str:
    lines = [
        f"# {SDK} {VERSION} (Python Capture v1): stub recording & fault results",
        "",
        f"- **Mode**: `{MODE}` | **Upstream**: `{UPSTREAM}` | **Sender**: `{SENDER_ID}`",
        f"- **Verdict**: **{'PASS' if not report.failed else 'FAIL'}** "
        f"({len(report.checks) - len(report.failed)}/{len(report.checks)} checks)",
        "",
        "## Observed retry behavior (background consumer, default `max_retries=3`)",
        "",
        "| Status | Persistent attempts | Delays (s) | Outcome | `on_error` | Transient (1x then 200) |",
        "|---|---:|---|---|---:|---|",
    ]
    for key, row in table.items():
        p = row.get("persistent") or {}
        t = row.get("transient") or {}
        lines.append(
            f"| `{key}` | {p.get('attempts')} | {p.get('delays_s')} | {p.get('outcome')} | "
            f"{p.get('on_error', 0)} | {t.get('attempts')} attempt(s), {t.get('outcome')} |"
        )
    if v1_2xx:
        lines += [
            "",
            "## Capture v1 2xx per-event response handling",
            "",
            "| Case | Attempts | Events per attempt | Same Request-Id | `on_error` |",
            "|---|---:|---|---|---:|",
        ]
        for r in v1_2xx:
            counts = [len(ids) for ids in r["event_ids_per_attempt"]]
            lines.append(
                f"| `{r['id']}` | {r['attempts']} | {counts} | "
                f"{'yes' if r['same_request_id'] else 'no'} | {len(r['on_error_calls'])} |"
            )
    sync_rows = [r for r in results if r.get("sync_mode")]
    if sync_rows:
        lines += [
            "",
            "## `sync_mode=True`",
            "",
            "| Status | Attempts | Delays (s) | Raised to caller | `on_error` |",
            "|---|---:|---|---|---:|",
        ]
        for r in sync_rows:
            k = f"{r['status']}{'+Retry-After' if r.get('retry_after') else ''}"
            lines.append(
                f"| `{k}` | {r['attempts']} | {r['delays_s']} | {r['raised_to_caller']} | "
                f"{len(r.get('on_error_calls') or [])} |"
            )
    lines += ["", "## Side calls", ""]
    for k, v in sections.get("aux_calls", {}).items():
        lines.append(f"- `{k}`: {v.get('side_calls')}")
    if report.failed:
        lines += ["", "## Failed checks", ""] + [
            f"- {c['name']}: `{json.dumps(c['detail'], default=str)[:300]}`" for c in report.failed
        ]
    return "\n".join(lines) + "\n"


def main() -> int:
    print(f"{SDK} {VERSION} ({SENDER_ID}): payloads (mode={MODE}, upstream={UPSTREAM})", flush=True)
    report.sections["happy_path"] = {
        "all_call_types": record_all_call_types_journey(),
        "rich_payloads": record_rich_payloads(),
    }
    report.sections["aux_calls"] = record_aux_calls()

    results: list[dict[str, Any]] = []
    v1_2xx: list[dict[str, Any]] = []
    if MODE == "faults":
        print(f"{SDK} {VERSION} ({SENDER_ID}): fault matrix (parallel)", flush=True)
        cases = h.select_cases(fault_cases())
        results = h.run_parallel(lambda c: h.run_fault(DRIVER, c, logs), cases)
        check_faults(results)
        table = summarize(results)
        for r in results:
            r.pop("_sample", None)
        v1_2xx = measure_v1_partial_responses()
    else:
        table = {}

    report.sections["unknown_requests"] = [f"{r['method']} {r['path']}" for r in unknown_reqs]
    report.sections["retry_table"] = table
    report.sections["fault_scenarios"] = results
    report.sections["v1_2xx_responses"] = v1_2xx
    report.sections["coverage"] = {
        "mode": MODE,
        "upstream": UPSTREAM,
        "sender": SENDER_ID,
        "format2_scenarios": [
            "all-call-types",
            "batch-rich-plain",
            "ai-batch-rich-plain",
            "batch-rich-gzip",
            "ai-batch-rich-gzip",
        ],
        "fault_cases_run": len(results),
        "v1_2xx_cases_run": len(v1_2xx),
    }

    path = report.write(markdown(table, results, v1_2xx, report.sections))
    print(f"wrote {path}", flush=True)
    if report.failed:
        print(f"{len(report.failed)} check(s) failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
