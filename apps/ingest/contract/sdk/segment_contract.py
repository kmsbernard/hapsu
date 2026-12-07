# /// script
# requires-python = ">=3.10"
# dependencies = ["segment-analytics-python==2.4.0"]
# ///
"""Live contract: segment-analytics-python against the local hapsu-ingest Worker.

Run through `pnpm --filter @hapsu/ingest contract segment` (contract/run.ts starts the Worker
and the control server this script talks to). Writes contract/results/segment-analytics-
python-<version>.{json,md} and new request shapes to fixtures/segment/python/<version>-contract/.
"""

from __future__ import annotations

import json
import os
import pathlib
import ssl
import sys
import threading
import time
import urllib.request

import harness as h
from segment.analytics import Client
from segment.analytics.version import VERSION

SDK = "segment-analytics-python"
INFO = h.info("segment")
KEY = INFO.get("fake_keys", {}).get("python", "FAKE_WRITE_KEY_python")
REVOKED_KEY = (INFO.get("revoked_keys", {}).get("segment") or ["FAKE_WRITE_KEY_python_revoked"])[0]
FAULT_KEY = "FAKE_WRITE_KEY_python_fault503"
FAULT_ONCE_KEY = "FAKE_WRITE_KEY_python_fault503once"
PROJECT = INFO.get("write_keys", {}).get(KEY, "proj_segment_py")
MODE = h.run_mode()
UPSTREAM = h.run_upstream()
SENDER_META = INFO.get("sender") or {"id": "python", "package": SDK, "version": VERSION}
FIXTURE_DIR = h.FIXTURES_DIR / "segment" / "python" / f"{VERSION}-contract"
FORMAT2_DIR = h.out_dir() / "fixtures" / "segment" / "python" / VERSION / "recorded"
CA_CERT = INFO.get("ca_cert_path") or os.environ.get("HAPSU_CONTRACT_CA_CERT")
SSL_CTX = ssl.create_default_context(cafile=CA_CERT) if CA_CERT else None

report = h.Report(SDK, VERSION)
logs = h.LogCapture("segment")
unknown_reqs: list[dict] = []


def make_client(url: str, key: str, on_error, overrides: dict, sync: bool) -> Client:
    return Client(key, host=url, on_error=on_error, sync_mode=sync, **overrides)


def consumer_threads(client: Client) -> set[int]:
    return {c.ident for c in (client.consumers or []) if c.ident is not None}


# ---------------------------------------------------------------------------------------------
# Every call type, with the row each one must become.


def call_set(tag: str):
    """(callable, expected row) pairs; every call carries a known message_id."""
    u, a = f"{tag}-user", f"{tag}-anon"
    calls = []

    def add(fn, mid: str, **expect):
        calls.append((fn, f"{tag}-{mid}", expect))

    add(
        lambda c, m: c.identify(user_id=u, anonymous_id=a, traits={"plan": "pro"}, message_id=m),
        "identify",
        event_kind="identify", event_name="$identify", distinct_id=u, user_id=u, anonymous_id=a,
    )
    add(
        lambda c, m: c.track(
            user_id=u, anonymous_id=a, event="Order Completed",
            properties={"revenue": 19.99, "items": [{"sku": "s-1"}]}, message_id=m,
        ),
        "track",
        event_kind="track", event_name="Order Completed", distinct_id=u, user_id=u,
    )
    add(
        lambda c, m: c.track(anonymous_id=a, event="Signup Started", message_id=m),
        "track-anon",
        event_kind="track", event_name="Signup Started", distinct_id=a, user_id=None, anonymous_id=a,
    )
    add(
        lambda c, m: c.track(
            user_id=u, event="결제 완료 🎉", properties={"상품": "커피", "note": "naïve – ✓"},
            message_id=m,
        ),
        "track-non-ascii",
        event_kind="track", event_name="결제 완료 🎉", distinct_id=u,
        properties={"상품": "커피", "note": "naïve – ✓"},
    )
    add(
        lambda c, m: c.track(user_id=1234567, anonymous_id=987, event="Report Exported", message_id=m),
        "track-numeric",
        event_kind="track", event_name="Report Exported", distinct_id="1234567", user_id="1234567",
        anonymous_id="987",
    )
    add(
        lambda c, m: c.page(user_id=u, category="Docs", name="Pricing", properties={"path": "/p"}, message_id=m),
        "page",
        event_kind="page", event_name="$pageview", view_name="Pricing", distinct_id=u,
    )
    add(
        lambda c, m: c.page(user_id=u, properties={"path": "/"}, message_id=m),
        "page-unnamed",
        event_kind="page", event_name="$pageview", view_name=None, distinct_id=u,
    )
    add(
        lambda c, m: c.screen(user_id=u, name="홈", properties={"tab": "feed"}, message_id=m),
        "screen",
        event_kind="screen", event_name="$screen", view_name="홈", distinct_id=u,
    )
    add(
        lambda c, m: c.group(user_id=u, group_id="org-9", traits={"name": "Acme"}, message_id=m),
        "group",
        event_kind="group", event_name="$groupidentify", distinct_id=u,
    )
    add(
        lambda c, m: c.alias(previous_id=a, user_id=u, message_id=m),
        "alias",
        event_kind="alias", event_name="$create_alias", distinct_id=u,
    )
    return calls, u, a


SERVER_NULLS = ("os_name", "os_version", "app_version", "country_code")


def check_rows(name: str, expected: list[tuple[str, dict]], items: list[dict]) -> None:
    by_id = {r["event_id"]: r for r in h.rows(items)}
    for mid, expect in expected:
        row = by_id.get(mid)
        if not report.check(f"{name}: row for {mid}", row is not None, sorted(by_id)[:5]):
            continue
        diffs = {}
        for col, want in {
            **expect,
            "project_id": PROJECT,
            "platform": "server",
            "source_protocol": "segment",
            "sdk_name": "analytics-python",
            "sdk_version": VERSION,
            **{c: None for c in SERVER_NULLS},
        }.items():
            if row.get(col) != want:
                diffs[col] = {"want": want, "got": row.get(col)}
        report.check(f"{name}: columns of {mid}", not diffs, diffs)


def check_clean_window(name: str, items: list[dict], expect_rows: int) -> None:
    req_lines = h.log_lines(items, "request")
    send_lines = h.log_lines(items, "send")
    report.check(f"{name}: every ingest.request answered 200", all(l["status"] == 200 for l in req_lines),
                 [l["status"] for l in req_lines])
    report.check(
        f"{name}: no event rejected or discarded",
        all(not l["rejected"] and not l["discarded"] for l in req_lines),
        [(l["rejected"], l["discarded"]) for l in req_lines],
    )
    sent = sum(l["events"]["sent_rows"] for l in send_lines)
    quarantined = sum(sum(l["events"]["quarantined"].values()) + sum(l["identity_edges"]["quarantined"].values())
                      for l in send_lines)
    report.check(f"{name}: ingest.send sent_rows == {expect_rows}", sent == expect_rows, sent)
    report.check(f"{name}: nothing quarantined", quarantined == 0, quarantined)
    report.check(f"{name}: rows captured == {expect_rows}", len(h.rows(items)) == expect_rows, len(h.rows(items)))


def happy_path() -> dict:
    out: dict = {}
    for gzip in (True, False):
        name = f"all-call-types gzip={gzip}"
        proxy = h.open_proxy()
        cap = h.Captured()
        errors: list = []
        t0 = time.time()
        client = make_client(proxy.url, KEY, lambda e, b: errors.append(repr(e)), {"gzip": gzip}, False)
        calls, u, a = call_set(f"seg-{'gz' if gzip else 'plain'}")
        for fn, mid, _ in calls:
            fn(client, mid)
        client.flush()
        client.join()
        items = cap.take(PROJECT) if UPSTREAM == "worker" else []
        reqs = proxy.requests(ingest_only=True)
        unknown_reqs.extend(proxy.unknown_requests())
        report.check(f"{name}: SDK reported no error", not errors, errors)
        report.check(f"{name}: SDK logged no warning", not logs.since(t0), logs.since(t0))
        report.check(f"{name}: every request answered 200", all(r["status"] == 200 for r in reqs),
                     [r["status"] for r in reqs])
        report.check(
            f"{name}: Content-Encoding {'gzip' if gzip else 'absent'}",
            all((r["headers"].get("content-encoding") == "gzip") == gzip for r in reqs),
        )
        report.check(f"{name}: Basic auth and body writeKey sent",
                     all(r["headers"].get("authorization", "").startswith("Basic ") for r in reqs))
        if UPSTREAM == "worker":
            check_clean_window(name, items, len(calls))
            check_rows(name, [(mid, exp) for _, mid, exp in calls], items)
            edges = h.rows(items, "identity_edges")
            report.check(
                f"{name}: alias edge {a} -> {u}",
                any(e["from_id"] == a and e["to_id"] == u and e["edge_type"] == "alias" for e in edges),
                edges,
            )
        else:
            edges = []
        out[name] = {"requests": len(reqs), "rows": len(h.rows(items)), "edges": edges}
        if not gzip and os.environ.get("HAPSU_CONTRACT_WRITE_LEGACY_FIXTURES") == "1":
            write_segment_fixture("batch-all-types-non-ascii-plain", reqs[0],
                                  "plain; all call types incl. non-ASCII event and property text, numeric IDs")

    # Format 2 journey with `hapsu_step` markers + call facts (§7.1, §7.2).
    f2_proxy = h.open_proxy()
    f2_errors: list = []
    f2_client = make_client(f2_proxy.url, KEY, lambda e, b: f2_errors.append(repr(e)), {"gzip": False}, False)
    f2_u, f2_a = "seg-f2-user", "seg-f2-anon"
    f2_calls_spec = [
        {"kind": "identify", "user": f2_u, "edge": True},
        {"marker": "all-call-types#2", "kind": "track", "name": "Order Completed", "user": f2_u},
        {"marker": "all-call-types#3", "kind": "page", "name": "Pricing", "user": f2_u},
        {"marker": "all-call-types#4", "kind": "screen", "name": "홈", "user": f2_u},
        {"marker": "all-call-types#5", "kind": "group", "user": f2_u},
        {"kind": "alias", "user": f2_u, "edge": True},
    ]
    f2_client.identify(user_id=f2_u, anonymous_id=f2_a, traits={"plan": "pro"}, message_id="seg-f2-id-1")
    f2_client.track(user_id=f2_u, anonymous_id=f2_a, event="Order Completed",
                    properties={"hapsu_step": "all-call-types#2", "revenue": 19.99}, message_id="seg-f2-tr-2")
    f2_client.page(user_id=f2_u, category="Docs", name="Pricing",
                   properties={"hapsu_step": "all-call-types#3", "path": "/p"}, message_id="seg-f2-pg-3")
    f2_client.screen(user_id=f2_u, name="홈",
                     properties={"hapsu_step": "all-call-types#4", "tab": "feed"}, message_id="seg-f2-sc-4")
    f2_client.group(user_id=f2_u, group_id="org-9",
                    traits={"hapsu_step": "all-call-types#5", "name": "Acme"}, message_id="seg-f2-gr-5")
    f2_client.alias(previous_id=f2_a, user_id=f2_u, message_id="seg-f2-al-6")
    f2_client.flush()
    f2_client.join()
    f2_reqs = f2_proxy.requests(ingest_only=True)
    unknown_reqs.extend(f2_proxy.unknown_requests())
    report.check("format2 journey: SDK reported no error", not f2_errors, f2_errors)
    report.check("format2 journey: every request answered 200",
                 len(f2_reqs) > 0 and all(r["status"] == 200 for r in f2_reqs),
                 [r["status"] for r in f2_reqs])
    for idx, req in enumerate(f2_reqs, start=1):
        h.write_format2_fixture(FORMAT2_DIR, "all-call-types", idx, req, SENDER_META, UPSTREAM)
    h.write_calls_file(FORMAT2_DIR, "all-call-types", f2_calls_spec)
    out["format2_journey"] = {"requests": len(f2_reqs), "scenario": "all-call-types"}

    # A batch the SDK has to split: upload_size is 100 events per request.
    name = "batch split (250 events, gzip)"
    proxy = h.open_proxy()
    cap = h.Captured()
    errors = []
    client = make_client(proxy.url, KEY, lambda e, b: errors.append(repr(e)), {"gzip": True}, False)
    for i in range(250):
        client.track(user_id=f"split-{i}", event="Bulk Imported", properties={"i": i}, message_id=f"split-{i}")
    client.flush()
    client.join()
    items = cap.take(PROJECT) if UPSTREAM == "worker" else []
    reqs = proxy.requests(ingest_only=True)
    unknown_reqs.extend(proxy.unknown_requests())
    sizes = [r["events"] for r in reqs]
    report.check(f"{name}: SDK split into >= 3 requests of <= 100", len(reqs) >= 3 and max(sizes) <= 100, sizes)
    report.check(f"{name}: SDK reported no error", not errors, errors)
    if UPSTREAM == "worker":
        check_clean_window(name, items, 250)
    out[name] = {"request_sizes": sizes}

    # sync_mode posts each call on the caller's thread.
    name = "sync_mode"
    proxy = h.open_proxy()
    cap = h.Captured()
    client = make_client(proxy.url, KEY, None, {}, True)
    client.track(user_id="sync-1", event="Sync Tracked", message_id="sync-1")
    items = cap.take(PROJECT) if UPSTREAM == "worker" else []
    reqs = proxy.requests(ingest_only=True)
    unknown_reqs.extend(proxy.unknown_requests())
    report.check(f"{name}: one request, 200", [r["status"] for r in reqs] == [200], [r["status"] for r in reqs])
    if UPSTREAM == "worker":
        check_clean_window(name, items, 1)
    out[name] = {"requests": len(reqs)}
    return out


def geo_control() -> dict:
    """Is there a request.cf country locally at all? Without one, the server NULL check is moot."""
    proxy = h.open_proxy()
    cap = h.Captured()
    body = json.dumps({
        "batch": [{
            "type": "track", "event": "Geo Probe", "userId": "geo-rn", "messageId": "geo-rn",
            "timestamp": "2026-11-29T00:00:00.000Z",
            "context": {"library": {"name": "analytics-react-native", "version": "2.20.5"},
                        "os": {"name": "iOS", "version": "18.0"}},
        }],
        "writeKey": KEY,
    }).encode()
    req = urllib.request.Request(proxy.url + "/v1/b", data=body, method="POST",
                                 headers={"content-type": "application/json"})
    urllib.request.urlopen(req, timeout=10, context=SSL_CTX).read()
    row = next((r for r in h.rows(cap.take(PROJECT)) if r["event_id"] == "geo-rn"), {})
    country = row.get("country_code")
    report.check("geo control: a client-library event gets country_code locally", country is not None, row)
    return {"client_event_country_code": country}


def aux_calls() -> dict:
    """segment-analytics-python makes no side call; the Worker's settings route still answers."""
    proxy = h.open_proxy()
    with urllib.request.urlopen(f"{proxy.url}/v1/projects/{KEY}/settings", timeout=10, context=SSL_CTX) as res:
        settings = json.loads(res.read())
        status = res.status
    report.check("settings route answers 200 with integrations['Segment.io']",
                 status == 200 and "Segment.io" in settings.get("integrations", {}), settings)
    return {"settings_response": settings}


# ---------------------------------------------------------------------------------------------
# Error statuses.


def send_events(client: Client, ids: list[str], tag: str) -> None:
    for i in ids:
        client.track(user_id=i, event=f"Fault {tag}", message_id=i)


def flush(client: Client) -> None:
    if client.sync_mode:
        return
    client.flush()


def shutdown(client: Client) -> None:
    if not client.sync_mode:
        client.join()


DRIVER = h.SdkDriver(
    name=SDK,
    default_key=KEY,
    error_body=lambda status: {"error": "contract_fault"},
    make_client=make_client,
    send_events=send_events,
    flush=flush,
    shutdown=shutdown,
    threads=consumer_threads,
)

RA = "10"  # what the Worker sends with every 429 (RATE_LIMIT_RETRY_AFTER_SECONDS)
SHORT_RL = {"max_rate_limit_duration": 60}
SHORT_RL_REASON = "max_rate_limit_duration 1800 s -> 60 s: the default would hold the batch for 30 min"


def fault_cases() -> list[h.FaultCase]:
    F = h.FaultCase
    cases = []
    for status, ra in [(400, None), (401, None), (413, None), (415, None), (429, RA), (429, None),
                       (500, None), (503, None)]:
        tag = f"{status}{'-ra' if ra else ''}"
        persistent_overrides = SHORT_RL if ra else {}
        cases.append(F(f"seg-{tag}-persistent", status, ra, overrides=persistent_overrides,
                       overrides_reason=SHORT_RL_REASON if ra else None, quiet_s=70 if status >= 429 else 15))
        cases.append(F(f"seg-{tag}-transient", status, ra, mode="transient"))
    cases += [
        F("seg-401-worker-unknown-key", 401, source="worker", write_key=REVOKED_KEY),
        F("seg-413-worker-batch-cap", 413, source="worker", target="limits", events=10),
        F("seg-503-worker-send-failed", 503, source="worker", write_key=FAULT_KEY, quiet_s=70),
        F("seg-503-worker-send-failed-once", 503, source="worker", write_key=FAULT_ONCE_KEY, mode="transient"),
    ]
    for status, ra in [(400, None), (401, None), (413, None), (429, RA), (503, None)]:
        cases.append(F(f"seg-{status}{'-ra' if ra else ''}-sync", status, ra, sync=True, events=1, quiet_s=5))
    return cases


# What contract/../src/shell/responses.ts says segment-analytics-python 2.4.0 does.
EXPECTED = {
    "400": {"retried": False, "text": "dropped"},
    "401": {"retried": False, "text": "dropped"},
    "413": {"retried": False, "text": "dropped"},
    "415": {"retried": False, "text": "dropped"},
    "429+Retry-After": {"retried": True, "text": "Retry-After: re-queued for <= 30 min (max_rate_limit_duration 1800 s, Retry-After capped at 300 s)"},
    "429": {"retried": None, "text": "not stated (only the Retry-After case is)"},
    "500": {"retried": True, "text": "retried (\"every SDK also retries\")"},
    "503": {"retried": True, "attempts": 11, "text": "Retry-After as 429; else 10 retries, exponential backoff from 0.5 s capped at 60 s, within 12 h"},
}


def summarize(results: list[dict]) -> dict:
    table = {}
    for r in results:
        if r.get("sync_mode"):
            continue
        key = f"{r['status']}{'+Retry-After' if r.get('retry_after') else ''}"
        row = table.setdefault(key, {"expected_responses_ts": EXPECTED.get(key)})
        row[f"{r['mode']}_{r['source']}"] = {
            k: r.get(k) for k in ("attempts", "delays_s", "total_s", "outcome", "rows_delivered",
                                  "duplicate_rows", "flush_s", "config_overrides")
        } | {"on_error": len(r.get("on_error_calls") or []), "log": [l["message"] for l in r.get("sdk_log_lines", [])][-3:]}
    return table


def differences(table: dict) -> list[str]:
    diffs = []
    for key, row in table.items():
        exp = row.get("expected_responses_ts") or {}
        obs = row.get("persistent_proxy")
        if obs is None:
            continue
        retried = obs["attempts"] > 1
        if exp.get("retried") is not None and exp["retried"] != retried:
            diffs.append(f"{key}: responses.ts says retried={exp['retried']}, observed {obs['attempts']} attempt(s)")
        if exp.get("attempts") is not None and exp["attempts"] != obs["attempts"]:
            diffs.append(f"{key}: responses.ts implies {exp['attempts']} attempts, observed {obs['attempts']}")
    return diffs


def check_faults(results: list[dict]) -> None:
    for r in results:
        if "error" in r:
            report.check(f"{r['id']}: ran", False, r["error"])
            continue
        if r["source"] == "worker":
            report.check(f"{r['id']}: the real Worker answered {r['status']}", r["status"] in r["statuses"], r["statuses"])
        report.check(f"{r['id']}: no duplicate rows", r["duplicate_rows"] == 0, r["duplicate_rows"])
        report.check(f"{r['id']}: no unexpected side calls", not r["aux_requests"], r["aux_requests"])
        report.check(f"{r['id']}: settled (not stopped by the cap)", r["settled_by"] != "cap", r["settled_by"])


def write_segment_fixture(name: str, req: dict, note: str) -> None:
    FIXTURE_DIR.mkdir(parents=True, exist_ok=True)
    headers = {k: v for k, v in req["headers"].items() if k not in ("host", "content-length", "connection")}
    entry = {
        "method": req["method"],
        "path": req["path"],
        "headers": headers,
        "receivedAt": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(req["at"] / 1000)) + "Z",
        "body": json.loads(req["body_text"]),
        "sdk": {"name": SDK, "version": VERSION, "gzip": headers.get("content-encoding") == "gzip"},
        "note": note,
    }
    (FIXTURE_DIR / f"{name}.json").write_text(json.dumps(entry, indent=2, sort_keys=True, ensure_ascii=False) + "\n")
    print(f"wrote fixture {FIXTURE_DIR.name}/{name}.json", flush=True)


def markdown(table: dict, diffs: list[str], results: list[dict]) -> str:
    lines = [
        f"# {SDK} {VERSION}: live contract results",
        "",
        "Generated by `pnpm --filter @hapsu/ingest contract`; do not edit. Verdict: "
        f"**{'PASS' if not report.failed else 'FAIL'}** ({len(report.checks) - len(report.failed)}/{len(report.checks)} checks).",
        "",
        "## Observed retry behavior (background consumer, default config unless noted)",
        "",
        "| Status | Persistent: attempts | Delays (s) | Outcome | App sees | Transient (first attempt only) | responses.ts |",
        "|---|---|---|---|---|---|---|",
    ]
    for key, row in table.items():
        p = row.get("persistent_proxy") or {}
        t = row.get("transient_proxy") or {}
        exp = (row.get("expected_responses_ts") or {}).get("text", "")
        sees = f"on_error x{p.get('on_error', 0)}; " + "; ".join(p.get("log", [])[-1:])
        note = f" (config {p['config_overrides']})" if p.get("config_overrides") else ""
        lines.append(
            f"| {key} | {p.get('attempts')}{note} | {p.get('delays_s')} | {p.get('outcome')} | {sees[:140]} | "
            f"{t.get('attempts')} attempts, {t.get('outcome')} | {exp} |"
        )
    lines += ["", "## Real Worker answers", "", "| Scenario | Statuses | Outcome |", "|---|---|---|"]
    for r in results:
        if r.get("source") == "worker":
            lines.append(f"| {r['id']} | {r['statuses']} | {r['outcome']} |")
    lines += ["", "## sync_mode=True", "", "| Status | Attempts | Raised to caller |", "|---|---|---|"]
    for r in results:
        if r.get("sync_mode"):
            lines.append(f"| {r['status']}{'+Retry-After' if r.get('retry_after') else ''} | {r['attempts']} | {r['raised_to_caller']} |")
    lines += ["", "## Differences from src/shell/responses.ts", ""]
    lines += [f"- {d}" for d in diffs] or ["- none"]
    if report.failed:
        lines += ["", "## Failed checks", ""] + [f"- {c['name']}: `{json.dumps(c['detail'], default=str)[:300]}`" for c in report.failed]
    return "\n".join(lines) + "\n"


def main() -> int:
    print(f"{SDK} {VERSION}: happy path (mode={MODE}, upstream={UPSTREAM})", flush=True)
    report.sections["happy_path"] = happy_path()
    if UPSTREAM == "worker":
        report.sections["geo_control"] = geo_control()
    report.sections["aux_calls"] = aux_calls()
    results: list[dict] = []
    if MODE == "faults":
        print(f"{SDK} {VERSION}: error statuses (parallel; the slowest waits out the SDK's backoff)", flush=True)
        cases = h.select_cases(fault_cases())
        if UPSTREAM == "stub":
            cases = [c for c in cases if c.source == "proxy"]
        results = h.run_parallel(lambda c: h.run_fault(DRIVER, c, logs), cases)
        check_faults(results)
        for r in results:
            sample = r.pop("_sample", [])
            if (
                r.get("id") == "seg-503-transient"
                and len(sample) >= 2
                and os.environ.get("HAPSU_CONTRACT_WRITE_LEGACY_FIXTURES") == "1"
            ):
                write_segment_fixture("batch-retry-after-503-plain", sample[1],
                                      "second attempt after a 503: same batch, X-Retry-Count: 1")
    table = summarize(results)
    diffs = differences(table)
    report.sections["unknown_requests"] = [f"{r['method']} {r['path']}" for r in unknown_reqs]
    report.sections["retry_table"] = table
    report.sections["differences_from_responses_ts"] = diffs
    report.sections["fault_scenarios"] = results
    report.sections["coverage"] = {
        "mode": MODE,
        "upstream": UPSTREAM,
        "format2_scenarios": ["all-call-types"],
        "fault_cases_run": len(results),
    }
    path = report.write(markdown(table, diffs, results))
    print(f"wrote {path}", flush=True)
    if report.failed:
        print(f"{len(report.failed)} check(s) failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
