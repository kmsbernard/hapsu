"""Read completed local RN recorder sessions. Write only synthetic call facts or retry evidence."""

import argparse
import json
from collections import Counter
from pathlib import Path
from urllib.parse import parse_qs


def read_lines(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def baseline(run):
    # Call facts come from the scenario the driver executed, independently of wire events.
    meta = json.loads((run / "run.json").read_text())
    if meta["scenario"] != "baseline-mixpanel" or meta["upstream"] != "stub (manifest)":
        raise ValueError("Expected the Mixpanel stub baseline")
    timeline = read_lines(run / "timeline.jsonl")
    executed = [r for r in timeline if r["type"] == "step"]
    if [r["index"] for r in executed] != list(range(meta["steps_total"])) or timeline[
        -1
    ]["type"] != "stop":
        raise ValueError("Expected a complete baseline-mixpanel run")
    if all("args" in r for r in executed):
        steps = executed
    else:
        scenarios = (
            Path(__file__).resolve().parents[3]
            / "poc/5/rn-recorder/scenarios/scenarios.json"
        )
        steps = next(
            s["steps"]
            for s in json.loads(scenarios.read_text())["scenarios"]
            if s["id"] == "baseline-mixpanel"
        )
        if [r["do"] for r in executed] != [s["do"] for s in steps]:
            raise ValueError(
                "Use the original recording checkout for legacy step arguments"
            )
    calls = []
    for step in steps:
        args = step.get("args", {})
        kind = step["do"].removeprefix("mp.")
        call = {"kind": kind}
        props = args.get("properties", {})
        if "hapsu_step" in props:
            call["marker"] = props["hapsu_step"]
        if kind == "track":
            call["name"] = args["event"]
        if kind == "identify":
            call.update(user=args["distinctId"], edge=True)
        if kind == "alias":
            call.update(
                user=args["distinctId"],
                previousId=args["distinctId"],
                properties={"alias": args["alias"]},
            )
        if kind == "group":
            call.update(groupType=args["groupKey"], groupId=args["groupId"])
        calls.append(call)
    return {"calls": calls}


# Confirm the implementation from the known pinned SDK's wire encoding, independently of the recorder label.
def sender_for(request):
    body = request["body_text"].lstrip()
    if body.startswith("["):
        return "rn-ios"
    data = parse_qs(body)["data"][0]
    return "rn-js" if data.startswith("[") else "rn-android"


def mixpanel_requests(run):
    records = read_lines(run / "requests.jsonl")
    unknown = {r["path"] for r in records if r["route_kind"] == "unknown"}
    if unknown:
        raise ValueError(
            f"Unexpected unclassified traffic in {run.name}: {sorted(unknown)}"
        )
    return [r for r in records if r["sdk"] == "mixpanel"]


def trial_result(run, sender):
    timeline = read_lines(run / "timeline.jsonl")
    plans = [r["step"] for r in timeline if r["type"] == "plan"]
    if len(plans) != 1 or plans[0]["sdk"] != "mixpanel":
        raise ValueError(f"Expected one Mixpanel plan in {run.name}")
    if timeline[-1]["type"] != "stop" or not any(
        r.get("label") == "h3-driver-finished" for r in timeline
    ):
        raise ValueError(f"Incomplete run {run.name}")
    plan = plans[0]
    case = run.name.split("-err-")[1]
    recorded = mixpanel_requests(run)
    requests = [r for r in recorded if "H3 Retry Probe" in (r["event_names"] or [])]
    if not requests or requests[0]["answered_by"] not in ("plan", "drop"):
        raise ValueError(f"Missing planned probe response in {run.name}")
    first = requests[0]
    if sender_for(first) != sender:
        raise ValueError(f"Sender does not match baseline in {run.name}")
    expected_status = 0 if case == "network" else int(case[:3])
    if first["status"] != expected_status or first["status"] != plan.get("status", 0):
        raise ValueError(f"Unexpected first response in {run.name}")
    if (first["response_headers"].get("retry-after") or None) != (
        "2" if case == "429-retry-after" else None
    ):
        raise ValueError(f"Unexpected Retry-After in {run.name}")
    response = (
        None
        if first["answered_by"] == "drop"
        else {
            "status": first["status"],
            "headers": first["response_headers"],
            "body": first["response_body"],
        }
    )
    # Exclude teardown traffic and apply the same window to every sender.
    cutoff = first["t_ms"] + 66000
    if plan["times"] == 1:
        recovered = next((r for r in requests if r["status"] == 200), None)
        if recovered:
            cutoff = min(cutoff, recovered["t_ms"])
    if timeline[-1]["t_ms"] < cutoff:
        raise ValueError(f"Observation ended early in {run.name}")
    requests = [r for r in requests if r["t_ms"] <= cutoff]
    statuses = [r["status"] for r in requests]
    expected_next = 200 if plan["times"] == 1 else expected_status
    if any(status != expected_next for status in statuses[1:]):
        raise ValueError(f"Unexpected follow-up response in {run.name}")
    return {
        "case": case,
        "planned_attempts": plan["times"],
        "statuses": statuses,
        "attempt_offsets_ms": [r["t_ms"] - first["t_ms"] for r in requests],
        "observation_ms": cutoff - first["t_ms"],
    }, response


def fault_results(session, baseline_dir):
    calls = baseline(baseline_dir)["calls"]
    meta = json.loads((baseline_dir / "run.json").read_text())
    device = meta["devices"][-1]
    wire = mixpanel_requests(baseline_dir)
    names = {name for request in wire for name in request["event_names"]}
    expected_names = {
        "order_completed",
        "$mp_page_view",
        "$identify",
        "$engage",
        "$groups",
        "$create_alias",
        "after_reset",
    }
    if not expected_names.issubset(names) or any(r["status"] != 200 for r in wire):
        raise ValueError("Incomplete baseline wire evidence")
    track = next(r for r in wire if "order_completed" in r["event_names"])
    sender = sender_for(track)
    rows = []
    responses = {}
    for run in sorted(session.glob("*-err-*")):
        row, response = trial_result(run, sender)
        case = row["case"]
        if case in responses and responses[case] != response:
            raise ValueError(f"Inconsistent planned response for {case}")
        responses[case] = response
        rows.append(row)
    expected = {
        (case, times)
        for case in ("400", "401", "413", "429", "429-retry-after", "503", "network")
        for times in (1, -1)
    }
    if (
        len(rows) != len(expected)
        or {(r["case"], r["planned_attempts"]) for r in rows} != expected
    ):
        raise ValueError("Expected one first-only and one persistent run per fault")
    return {
        "sender": sender,
        "sdk": "mixpanel-react-native",
        "version": device["sdk_versions"]["mixpanel-react-native"],
        "mode": "faults",
        "upstream": "stub",
        "verdict": "PASS",
        "happy_path": {
            "scenario": meta["scenario"],
            "platform": device["platform"],
            "os_version": device["os_version"],
            "model": device["model"],
            "requests": len(wire),
            "calls": len(calls),
            "routes": dict(Counter(r["path"] for r in wire)),
        },
        "aux_calls": dict(Counter(r["path"] for r in wire if r["route_kind"] == "aux")),
        "unknown_requests": [],
        "planned_responses": responses,
        "retry_table": {
            f"{r['case']}:{'first-only' if r['planned_attempts'] == 1 else 'persistent'}": {
                "attempts": len(r["statuses"])
            }
            for r in rows
        },
        "fault_scenarios": rows,
        "differences_from_responses_ts": [],
        "coverage": {
            "adapter": "unadapted",
            "fault_scenarios": len(rows),
            "observation_window_s": 66,
        },
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["calls", "faults"])
    parser.add_argument(
        "directory", type=Path, help="Completed baseline run or 14-run fault session"
    )
    parser.add_argument(
        "--baseline",
        type=Path,
        help="Baseline run from the same sender, required for faults",
    )
    args = parser.parse_args()
    if args.mode == "faults" and args.baseline is None:
        parser.error("faults requires --baseline <completed-baseline-run-dir>")
    result = (
        baseline(args.directory)
        if args.mode == "calls"
        else fault_results(args.directory, args.baseline)
    )
    print(json.dumps(result, indent=2, ensure_ascii=False))
