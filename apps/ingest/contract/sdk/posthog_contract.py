# /// script
# requires-python = ">=3.10"
# dependencies = ["posthog==7.91.4"]
# ///
"""Live contract: the posthog Python SDK (7.x, V0 capture mode) against local hapsu-ingest.

Run through `pnpm --filter @hapsu/ingest contract posthog` (contract/run.ts starts the Worker
and the control server this script talks to). Writes contract/results/posthog-<version>.{json,md}
and Format 2 fixtures to `<out_dir>/fixtures/posthog/python/<version>/recorded/`.
"""

from __future__ import annotations

import json
import os
import ssl
import sys
import time
import uuid as uuidlib
import warnings

import harness as h
import posthog
from posthog import Posthog

SDK = "posthog"
VERSION = posthog.VERSION
INFO = h.info("posthog")
KEY = INFO.get("fake_keys", {}).get("python", "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00")
REVOKED_KEY = (
    INFO.get("revoked_keys", {}).get("posthog")
    or ["phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEREVOKED"]
)[0]
FAULT_KEY = "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAULT503"
FAULT_ONCE_KEY = "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAULTONE"
PERSONAL_KEY = INFO.get("fake_keys", {}).get(
    "python-personal", "phx_FAKEPERSONALKEYFAKEPERSONALKEYFAKE000000"
)
PROJECT = INFO.get("write_keys", {}).get(KEY, "proj_posthog")
MODE = h.run_mode()
UPSTREAM = h.run_upstream()
SENDER_META = INFO.get("sender") or {"id": "python", "package": SDK, "version": VERSION}
FORMAT2_DIR = h.out_dir() / "fixtures" / "posthog" / "python" / VERSION / "recorded"
CA_CERT = INFO.get("ca_cert_path") or os.environ.get("HAPSU_CONTRACT_CA_CERT")
SSL_CTX = ssl.create_default_context(cafile=CA_CERT) if CA_CERT else None

# The SDK reads these from the environment; the suite measures the defaults.
for var in ("POSTHOG_CAPTURE_MODE", "POSTHOG_CAPTURE_COMPRESSION"):
    os.environ.pop(var, None)

report = h.Report(SDK, VERSION)
logs = h.LogCapture("posthog")
unknown_reqs: list[dict] = []


def make_client(url: str, key: str, on_error, overrides: dict, sync: bool) -> Posthog:
    return Posthog(key, host=url, on_error=on_error, sync_mode=sync, **overrides)


def consumer_threads(client: Posthog) -> set[int]:
    return {c.ident for c in (client.consumers or []) if c.ident is not None}


def uid(tag: str, name: str) -> str:
    return str(uuidlib.uuid5(uuidlib.NAMESPACE_URL, f"hapsu-contract/{tag}/{name}"))


# ---------------------------------------------------------------------------------------------
# Every capture-side call 7.x offers, with the row each one must become.


def call_set(tag: str):
    u, a = f"{tag}-user", f"{tag}-anon"
    calls = []

    def add(name: str, fn, **expect):
        calls.append((name, fn, expect))

    add("capture", lambda c, i: c.capture("order_completed", distinct_id=u, uuid=i,
                                          properties={"amount": 12000, "currency": "KRW"}),
        event_kind="track", event_name="order_completed", distinct_id=u)
    add("capture-groups-session", lambda c, i: c.capture(
        "report_exported", distinct_id=u, uuid=i, groups={"company": "acme"},
        properties={"$session_id": f"{tag}-sess"}),
        event_kind="track", event_name="report_exported", distinct_id=u, session_id=f"{tag}-sess")
    add("capture-personless", lambda c, i: c.capture("cron_ran", uuid=i, properties={"job": "ttl"}),
        event_kind="track", event_name="cron_ran")
    add("capture-numeric-id", lambda c, i: c.capture("invoice_paid", distinct_id=1234567, uuid=i),
        event_kind="track", event_name="invoice_paid", distinct_id="1234567")
    add("capture-non-ascii", lambda c, i: c.capture(
        "결제_완료 🎉", distinct_id=u, uuid=i, properties={"상품": "커피", "note": "naïve – ✓"}),
        event_kind="track", event_name="결제_완료 🎉", distinct_id=u)
    add("set", lambda c, i: c.set(distinct_id=u, uuid=i, properties={"plan": "pro"}),
        event_kind="track", event_name="$set", distinct_id=u, traits={"plan": "pro"})
    add("set_once", lambda c, i: c.set_once(distinct_id=u, uuid=i, properties={"first_seen": "2026-11-01"}),
        event_kind="track", event_name="$set_once", distinct_id=u)
    add("group_identify", lambda c, i: c.group_identify("company", "acme", {"name": "Acme"}, uuid=i),
        event_kind="group", event_name="$groupidentify")
    # The SDK sends `$create_alias` with distinct_id = previous_id and properties.alias = the
    # new ID; the top-level distinct_id wins (brief 6.2).
    add("alias", lambda c, i: c.alias(previous_id=a, distinct_id=u, uuid=i),
        event_kind="alias", event_name="$create_alias", distinct_id=a)
    add("identify-manual", lambda c, i: c.capture(
        "$identify", distinct_id=u, uuid=i, properties={"$anon_distinct_id": a, "$set": {"plan": "pro"}}),
        event_kind="identify", event_name="$identify", distinct_id=u)
    add("screen-manual", lambda c, i: c.capture("$screen", distinct_id=u, uuid=i, properties={"$screen_name": "홈"}),
        event_kind="screen", event_name="$screen", distinct_id=u, view_name="홈")
    add("capture-exception", lambda c, i: c.capture_exception(ValueError("boom"), distinct_id=u, uuid=i),
        event_kind="track", event_name="$exception", distinct_id=u)
    add("capture-ai", lambda c, i: c.capture_ai("$ai_generation", distinct_id=u, uuid=i, properties={
        "$ai_model": "m-1", "$ai_input_tokens": 12, "$ai_output_tokens": 3}),
        event_kind="track", event_name="$ai_generation", distinct_id=u)

    def in_context(c, i):
        with c.new_context():
            c.identify_context(f"{tag}-ctx-user")
            c.tag("request_path", "/checkout")
            c.capture("context_event", uuid=i)

    add("context", in_context, event_kind="track", event_name="context_event", distinct_id=f"{tag}-ctx-user")
    return calls, u, a


SERVER_NULLS = ("os_name", "os_version", "app_version", "country_code")


def check_rows(name: str, expected: list[tuple[str, str, dict]], items: list[dict]) -> None:
    by_id = {r["event_id"]: r for r in h.rows(items)}
    for call, event_id, expect in expected:
        row = by_id.get(event_id)
        if not report.check(f"{name}: row for {call}", row is not None, {"event_id": event_id}):
            continue
        diffs = {}
        for col, want in {
            **expect,
            "project_id": PROJECT,
            "platform": "server",
            "source_protocol": "posthog",
            "sdk_name": "posthog-python",
            "sdk_version": VERSION,
            **{c: None for c in SERVER_NULLS},
        }.items():
            if row.get(col) != want:
                diffs[col] = {"want": want, "got": row.get(col)}
        report.check(f"{name}: columns of {call}", not diffs, diffs)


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
        tag = f"ph-{'gz' if gzip else 'plain'}"
        proxy = h.open_proxy()
        cap = h.Captured()
        errors: list = []
        t0 = time.time()
        client = make_client(proxy.url, KEY, lambda e, b: errors.append(repr(e)), {"gzip": gzip}, False)
        calls, u, a = call_set(tag)
        expected = []
        for call, fn, expect in calls:
            event_id = uid(tag, call)
            fn(client, event_id)
            expected.append((call, event_id, expect))
        client.flush()
        client.shutdown()
        items = cap.take(PROJECT) if UPSTREAM == "worker" else []
        reqs = proxy.requests(ingest_only=True)
        aux = [r for r in proxy.requests() if r.get("route_kind") != "ingest"]
        unknown_reqs.extend(proxy.unknown_requests())
        report.check(f"{name}: SDK reported no error", not errors, errors)
        report.check(f"{name}: SDK logged no warning", not logs.since(t0), logs.since(t0))
        report.check(f"{name}: every request answered 200", all(r["status"] == 200 for r in reqs),
                     [r["status"] for r in reqs])
        paths = sorted({r["path"] for r in reqs})
        report.check(f"{name}: events on /batch/, AI events on /i/v0/ai/batch/",
                     paths == ["/batch/", "/i/v0/ai/batch/"], paths)
        report.check(
            f"{name}: Content-Encoding {'gzip' if gzip else 'absent'}",
            all((r["headers"].get("content-encoding") == "gzip") == gzip for r in reqs),
        )
        report.check(f"{name}: no side call", not aux, [f"{r['method']} {r['path']}" for r in aux])
        if UPSTREAM == "worker":
            check_clean_window(name, items, len(calls))
            check_rows(name, expected, items)
            edges = h.rows(items, "identity_edges")
            report.check(
                f"{name}: $identify edge {a} -> {u}",
                any(e["from_id"] == a and e["to_id"] == u for e in edges),
                edges,
            )
        else:
            edges = []
        out[name] = {"requests": [f"{r['path']} ({r['events']} events)" for r in reqs], "edges": edges}
        if not gzip:
            for r in reqs:
                kind = "ai-batch" if r["path"].startswith("/i/v0/ai") else "batch"
                h.write_format2_fixture(
                    FORMAT2_DIR, f"{kind}-all-call-types-plain", 1, r, SENDER_META, UPSTREAM
                )

    # Format 2 journey with `hapsu_step` markers + call facts (§7.1, §7.2).
    f2_proxy = h.open_proxy()
    f2_errors: list = []
    f2_client = make_client(f2_proxy.url, KEY, lambda e, b: f2_errors.append(repr(e)), {"gzip": False}, False)
    f2_u, f2_a = "ph-f2-user", "ph-f2-anon"
    f2_calls_spec = [
        {"marker": "all-call-types#1", "kind": "track", "name": "order_completed", "user": f2_u},
        {"kind": "identify", "user": f2_u, "edge": True},
        {"marker": "all-call-types#3", "kind": "screen", "name": "홈", "user": f2_u},
        {"marker": "all-call-types#4", "kind": "group"},
        {"kind": "alias", "user": f2_a, "edge": True},
    ]
    f2_client.capture("order_completed", distinct_id=f2_u, uuid=uid("f2", "tr"),
                      properties={"hapsu_step": "all-call-types#1", "amount": 12000})
    f2_client.capture("$identify", distinct_id=f2_u, uuid=uid("f2", "id"),
                      properties={"$anon_distinct_id": f2_a, "$set": {"plan": "pro"}})
    f2_client.capture("$screen", distinct_id=f2_u, uuid=uid("f2", "sc"),
                      properties={"hapsu_step": "all-call-types#3", "$screen_name": "홈"})
    f2_client.group_identify("company", "acme", {"hapsu_step": "all-call-types#4", "name": "Acme"},
                             uuid=uid("f2", "gr"))
    f2_client.alias(previous_id=f2_a, distinct_id=f2_u, uuid=uid("f2", "al"))
    f2_client.flush()
    f2_client.shutdown()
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

    name = "batch split (250 events, gzip)"
    proxy = h.open_proxy()
    cap = h.Captured()
    errors = []
    client = make_client(proxy.url, KEY, lambda e, b: errors.append(repr(e)), {"gzip": True}, False)
    for i in range(250):
        client.capture("bulk_imported", distinct_id=f"split-{i}", properties={"i": i})
    client.flush()
    client.shutdown()
    items = cap.take(PROJECT) if UPSTREAM == "worker" else []
    reqs = proxy.requests(ingest_only=True)
    unknown_reqs.extend(proxy.unknown_requests())
    sizes = [r["events"] for r in reqs]
    report.check(f"{name}: SDK split into >= 3 requests of <= 100", len(reqs) >= 3 and max(sizes) <= 100, sizes)
    report.check(f"{name}: SDK reported no error", not errors, errors)
    if UPSTREAM == "worker":
        check_clean_window(name, items, 250)
    out[name] = {"request_sizes": sizes}

    name = "sync_mode"
    proxy = h.open_proxy()
    cap = h.Captured()
    client = make_client(proxy.url, KEY, None, {}, True)
    client.capture("sync_captured", distinct_id="sync-1")
    client.shutdown()
    items = cap.take(PROJECT) if UPSTREAM == "worker" else []
    reqs = proxy.requests(ingest_only=True)
    unknown_reqs.extend(proxy.unknown_requests())
    report.check(f"{name}: one request, 200", [r["status"] for r in reqs] == [200], [r["status"] for r in reqs])
    if UPSTREAM == "worker":
        check_clean_window(name, items, 1)
    out[name] = {"requests": len(reqs)}
    return out


def aux_calls() -> dict:
    """Feature flags and remote config: answered by the Worker's fixed routes, SDK stays quiet."""
    out: dict = {}
    # Remote evaluation (project key only): POST /flags/?v=4.
    proxy = h.open_proxy()
    cap = h.Captured()
    t0 = time.time()
    client = make_client(proxy.url, KEY, None, {}, False)
    # 7.91 deprecates the single-flag readers in favor of evaluate_flags(); they still work.
    warnings.simplefilter("ignore", DeprecationWarning)
    results = {
        "feature_enabled": client.feature_enabled("new-checkout", "flag-user"),
        "get_feature_flag": client.get_feature_flag("new-checkout", "flag-user"),
        "get_feature_flag_payload": client.get_feature_flag_payload("new-checkout", "flag-user"),
        "get_all_flags": client.get_all_flags("flag-user"),
        "get_all_flags_and_payloads": client.get_all_flags_and_payloads("flag-user"),
        "evaluate_flags.is_enabled": client.evaluate_flags("flag-user").is_enabled("new-checkout"),
    }
    client.capture("checkout_viewed", distinct_id="flag-user", send_feature_flags=True)
    client.flush()
    time.sleep(2)
    client.shutdown()
    reqs = proxy.requests()
    flag_reqs = [r for r in reqs if r["path"].startswith("/flags")]
    report.check("remote flags: every side call answered 200", all(r["status"] == 200 for r in flag_reqs),
                 [(r["path"], r["status"]) for r in flag_reqs])
    report.check("remote flags: no flag is on", not any(results[k] for k in ("feature_enabled", "get_feature_flag")), results)
    report.check("remote flags: SDK logged no warning", not logs.since(t0), logs.since(t0))
    report.check("remote flags: one /flags call per flag read, no retry loop", len(flag_reqs) <= 7,
                 [f"{r['method']} {r['path']}?{r['query']}" for r in flag_reqs])
    items = cap.take(PROJECT) if UPSTREAM == "worker" else []
    if UPSTREAM == "worker":
        check_clean_window("remote flags", items, len(h.rows(items)))
    out["remote_evaluation"] = {
        "results": {k: repr(v) for k, v in results.items()},
        "side_calls": [f"{r['method']} {r['path']}?{r['query']} -> {r['status']}" for r in reqs
                       if r.get("route_kind") != "ingest"],
        "events_sent": sorted({r["event_name"] for r in h.rows(items)}),
    }
    if flag_reqs:
        h.write_format2_fixture(
            FORMAT2_DIR, "remote-evaluation-flags", 1, flag_reqs[0], SENDER_META, UPSTREAM
        )
    remote_ingest = [r for r in reqs if r.get("route_kind") == "ingest"]
    for idx, r in enumerate(remote_ingest, start=1):
        h.write_format2_fixture(
            FORMAT2_DIR, "remote-evaluation-batch", idx, r, SENDER_META, UPSTREAM
        )

    # Local evaluation and remote config (personal key): GET /flags/definitions, remote_config.
    proxy = h.open_proxy()
    t0 = time.time()
    client = make_client(proxy.url, KEY, None, {"secret_key": PERSONAL_KEY}, False)
    local = {
        "feature_enabled": client.feature_enabled("new-checkout", "flag-user"),
        "get_remote_config_payload": client.get_remote_config_payload("new-checkout"),
    }
    client.flush()
    time.sleep(2)
    client.shutdown()
    reqs = proxy.requests()
    side = [r for r in reqs if r.get("route_kind") != "ingest"]
    report.check("local evaluation: every side call answered 200", all(r["status"] == 200 for r in side),
                 [(r["path"], r["status"]) for r in side])
    report.check("local evaluation: SDK logged no warning", not logs.since(t0), logs.since(t0))
    report.check("local evaluation: definitions fetched without a retry loop",
                 sum(r["path"].startswith("/flags/definitions") for r in side) <= 2,
                 [f"{r['method']} {r['path']}" for r in side])
    out["local_evaluation"] = {
        "results": {k: repr(v) for k, v in local.items()},
        "side_calls": [f"{r['method']} {r['path']} -> {r['status']}" for r in side],
    }
    local_flags = [r for r in side if r["path"].startswith("/flags") and not r["path"].startswith("/flags/definitions")]
    if local_flags:
        h.write_format2_fixture(
            FORMAT2_DIR, "local-evaluation-flags", 1, local_flags[0], SENDER_META, UPSTREAM
        )
    local_ingest = [r for r in reqs if r.get("route_kind") == "ingest"]
    for idx, r in enumerate(local_ingest, start=1):
        h.write_format2_fixture(
            FORMAT2_DIR, "local-evaluation-batch", idx, r, SENDER_META, UPSTREAM
        )
    for r in side:
        if "remote_config" in r["path"]:
            scrubbed = {**r, "headers": {**r["headers"], "authorization": "Bearer " + PERSONAL_KEY}}
            h.write_format2_fixture(FORMAT2_DIR, "remote-config", 1, scrubbed, SENDER_META, UPSTREAM)
    return out


def out_of_scope_probes() -> dict:
    """Opt-in 7.x features with their own endpoints, which hapsu-ingest does not serve (404)."""
    out: dict = {}
    for name, overrides, action in [
        ("metrics", {}, lambda c: c.metrics.count("jobs.processed", 1)),
        ("capture_mode=v1", {"capture_mode": "v1"}, lambda c: c.capture("v1_event", distinct_id="v1-user")),
    ]:
        proxy = h.open_proxy()
        t0 = time.time()
        errors: list = []
        client = make_client(proxy.url, KEY, lambda e, b: errors.append(repr(e)[:200]), overrides, False)
        action(client)
        client.flush()
        client.shutdown()
        reqs = proxy.requests()
        out[name] = {
            "requests": [f"{r['method']} {r['path']} -> {r['status']}" for r in reqs],
            "on_error": errors,
            "sdk_log_lines": [l["message"] for l in logs.since(t0)][:5],
        }
        print(f"info {name}: {out[name]['requests']}", flush=True)
    return out


def geo_control() -> dict:
    import urllib.request

    proxy = h.open_proxy()
    cap = h.Captured()
    body = json.dumps({"api_key": KEY, "batch": [{
        "event": "geo_probe", "distinct_id": "geo-rn", "uuid": uid("geo", "rn"),
        "properties": {"$lib": "posthog-react-native", "$lib_version": "4.87.3", "$os_name": "iOS"},
    }]}).encode()
    req = urllib.request.Request(proxy.url + "/batch/", data=body, method="POST",
                                 headers={"content-type": "application/json"})
    urllib.request.urlopen(req, timeout=10, context=SSL_CTX).read()
    row = next((r for r in h.rows(cap.take(PROJECT)) if r["event_id"] == uid("geo", "rn")), {})
    report.check("geo control: a client-library event gets country_code locally",
                 row.get("country_code") is not None, row)
    return {"client_event_country_code": row.get("country_code")}


# ---------------------------------------------------------------------------------------------
# Error statuses.


def send_events(client: Posthog, ids: list[str], tag: str) -> None:
    for i in ids:
        client.capture(f"fault {tag}", distinct_id=i)


def flush(client: Posthog) -> None:
    client.flush()


DRIVER = h.SdkDriver(
    name=SDK,
    default_key=KEY,
    error_body=lambda status: {"error": "contract_fault"},
    make_client=make_client,
    send_events=send_events,
    flush=flush,
    shutdown=lambda c: c.shutdown(),
    threads=consumer_threads,
)

RA = "10"


def fault_cases() -> list[h.FaultCase]:
    F = h.FaultCase
    cases = []
    for status, ra in [(400, None), (401, None), (413, None), (415, None), (429, RA), (429, None),
                       (500, None), (503, None)]:
        tag = f"{status}{'-ra' if ra else ''}"
        cases.append(F(f"ph-{tag}-persistent", status, ra, quiet_s=40 if status >= 429 else 15))
        cases.append(F(f"ph-{tag}-transient", status, ra, mode="transient"))
    cases += [
        F("ph-401-worker-unknown-key", 401, source="worker", write_key=REVOKED_KEY),
        F("ph-413-worker-batch-cap", 413, source="worker", target="limits", events=10),
        F("ph-503-worker-send-failed", 503, source="worker", write_key=FAULT_KEY, quiet_s=40),
        F("ph-503-worker-send-failed-once", 503, source="worker", write_key=FAULT_ONCE_KEY, mode="transient"),
    ]
    for status, ra in [(400, None), (401, None), (413, None), (429, RA), (503, None)]:
        cases.append(F(f"ph-{status}{'-ra' if ra else ''}-sync", status, ra, sync=True, events=1, quiet_s=40))
    return cases


# What src/shell/responses.ts says posthog (Python) 7.91 does.
EXPECTED = {
    "400": {"retried": False, "text": "dropped"},
    "401": {"retried": False, "text": "dropped"},
    "413": {"retried": False, "text": "dropped"},
    "415": {"retried": False, "text": "dropped"},
    "429+Retry-After": {"retried": True, "attempts": 11, "text": "10 retries, backoff 2^attempt s capped, Retry-After as a minimum, then dropped"},
    "429": {"retried": True, "attempts": 11, "text": "10 retries, backoff 2^attempt s capped, then dropped"},
    "500": {"retried": True, "text": "retried (\"every SDK also retries\")"},
    "503": {"retried": True, "attempts": 11, "text": "10 retries, backoff 2^attempt s capped, then dropped"},
}


def summarize(results: list[dict]) -> dict:
    table = {}
    for r in results:
        if r.get("sync_mode") or "status" not in r:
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
            diffs.append(f"{key}: responses.ts implies {exp['attempts']} attempts, observed {obs['attempts']} (delays {obs['delays_s']} s)")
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


def markdown(table: dict, diffs: list[str], results: list[dict], sections: dict) -> str:
    lines = [
        f"# {SDK} {VERSION} (Python): live contract results",
        "",
        "Generated by `pnpm --filter @hapsu/ingest contract`; do not edit. Verdict: "
        f"**{'PASS' if not report.failed else 'FAIL'}** ({len(report.checks) - len(report.failed)}/{len(report.checks)} checks).",
        "",
        "## Observed retry behavior (background consumer, default config)",
        "",
        "| Status | Persistent: attempts | Delays (s) | Outcome | App sees | Transient (first attempt only) | responses.ts |",
        "|---|---|---|---|---|---|---|",
    ]
    for key, row in table.items():
        p = row.get("persistent_proxy") or {}
        t = row.get("transient_proxy") or {}
        exp = (row.get("expected_responses_ts") or {}).get("text", "")
        sees = f"on_error x{p.get('on_error', 0)}; " + "; ".join(p.get("log", [])[-1:])
        lines.append(
            f"| {key} | {p.get('attempts')} | {p.get('delays_s')} | {p.get('outcome')} | {sees[:140]} | "
            f"{t.get('attempts')} attempts, {t.get('outcome')} | {exp} |"
        )
    lines += ["", "## Real Worker answers", "", "| Scenario | Statuses | Outcome |", "|---|---|---|"]
    for r in results:
        if r.get("source") == "worker":
            lines.append(f"| {r['id']} | {r['statuses']} | {r['outcome']} |")
    lines += ["", "## sync_mode=True", "", "| Status | Attempts | Delays (s) | Raised to caller | Logged |", "|---|---|---|---|---|"]
    for r in results:
        if r.get("sync_mode"):
            logged = "; ".join(l["message"] for l in r.get("sdk_log_lines", [])[-1:])[:120]
            lines.append(f"| {r['status']}{'+Retry-After' if r.get('retry_after') else ''} | {r['attempts']} | "
                         f"{r['delays_s']} | {r['raised_to_caller']} | {logged} |")
    lines += ["", "## Side calls", ""]
    for k, v in sections.get("aux_calls", {}).items():
        lines.append(f"- {k}: {v.get('side_calls')}")
    lines += ["", "## Opt-in endpoints hapsu-ingest does not serve", ""]
    for k, v in sections.get("out_of_scope", {}).items():
        lines.append(f"- {k}: {v['requests']}; on_error {len(v['on_error'])}; log {v['sdk_log_lines'][:2]}")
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
    if MODE == "faults":
        report.sections["out_of_scope"] = out_of_scope_probes()
    results: list[dict] = []
    if MODE == "faults":
        print(f"{SDK} {VERSION}: error statuses (parallel)", flush=True)
        cases = h.select_cases(fault_cases())
        if UPSTREAM == "stub":
            cases = [c for c in cases if c.source == "proxy"]
        results = h.run_parallel(lambda c: h.run_fault(DRIVER, c, logs), cases)
        check_faults(results)
        for r in results:
            r.pop("_sample", None)
    table = summarize(results)
    diffs = differences(table)
    report.sections["unknown_requests"] = [f"{r['method']} {r['path']}" for r in unknown_reqs]
    report.sections["retry_table"] = table
    report.sections["differences_from_responses_ts"] = diffs
    report.sections["fault_scenarios"] = results
    report.sections["coverage"] = {
        "mode": MODE,
        "upstream": UPSTREAM,
        "format2_scenarios": [
            "all-call-types",
            "batch-all-call-types-plain",
            "ai-batch-all-call-types-plain",
            "remote-evaluation-flags",
            "remote-evaluation-batch",
            "local-evaluation-flags",
            "local-evaluation-batch",
            "remote-config",
        ],
        "fault_cases_run": len(results),
    }
    path = report.write(markdown(table, diffs, results, report.sections))
    print(f"wrote {path}", flush=True)
    if report.failed:
        print(f"{len(report.failed)} check(s) failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
