"""Drive the Mixpanel fault matrix on one disposable simulator with the recorder app installed.

Start the stub recorder and Metro (EXPO_PUBLIC_HAPSU_DRIVE_H3=1) first. This command clears
dev.hapsu.rnrecorder between cases. The app identifier is deliberately fixed.
"""

import argparse
import json
import os
import subprocess
import time
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import Request, urlopen

APP = "dev.hapsu.rnrecorder"
CASES = ["400", "401", "413", "429", "429-retry-after", "503", "network"]
PROBE = "H3 Retry Probe"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=["android", "ios"])
    parser.add_argument(
        "device", help="Dedicated Android emulator serial or iOS simulator UDID"
    )
    parser.add_argument("--ios-app", type=Path, help="Built recorder .app to reinstall")
    args = parser.parse_args()
    base = os.environ.get("HAPSU_RECORDER", "http://127.0.0.1:8787").rstrip("/")
    if urlparse(base).hostname not in ("localhost", "127.0.0.1", "::1"):
        parser.error("Use the loopback control URL of a local stub recorder")

    def control(action, data=None):
        body = None if data is None else json.dumps(data).encode()
        request = Request(
            f"{base}/_rec/{action}",
            data=body,
            headers={"content-type": "application/json"},
        )
        with urlopen(request, timeout=10) as response:
            return json.load(response)

    status = control("status")
    if status["upstream"] != "stub (manifest)" or status["run"] is not None:
        parser.error("Start a fresh local stub recorder session for this sender")
    session = Path(status["session_dir"])
    if any(session.glob("*-err-*")):
        parser.error("Use a fresh session directory for the matrix")

    def device(*command, check=True):
        return subprocess.run(
            command, capture_output=True, text=True, check=check, timeout=90
        )

    adb = ["adb", "-s", args.device, "shell"]
    sim = ["xcrun", "simctl"]
    if args.platform == "android":
        if device(*adb, "getprop", "ro.kernel.qemu").stdout.strip() != "1":
            parser.error("Expected a disposable Android emulator")
    elif not args.ios_app or not (args.ios_app / "Info.plist").is_file():
        parser.error("--ios-app must point to the built simulator app")

    for case in CASES:
        for times in (1, -1):
            if args.platform == "android":
                device(*adb, "pm", "clear", APP)
            else:
                device(*sim, "uninstall", args.device, APP)
                device(*sim, "install", args.device, str(args.ios_app))

            run = control("start", {"scenario": f"err-{case}"})["run"]["id"]
            try:
                plan = {"times": times, "sdk": "mixpanel"}
                if case == "network":
                    plan["drop"] = True
                else:
                    plan["status"] = int(case[:3])
                if case == "429-retry-after":
                    plan["retry_after"] = 2
                control("fail", plan)
                if args.platform == "android":
                    device(*adb, "am", "start", "-n", f"{APP}/.MainActivity")
                else:
                    device(*sim, "launch", args.device, APP)
                observe(session / run, times, plan.get("status", 0))
            finally:
                if args.platform == "android":
                    device(*adb, "am", "force-stop", APP, check=False)
                else:
                    device(*sim, "terminate", args.device, APP, check=False)
                control("stop", {})


def observe(run, times, expected_status):
    requests = run / "requests.jsonl"
    deadline = time.monotonic() + 120
    first_seen = None
    while time.monotonic() < deadline:
        lines = requests.read_bytes().split(b"\n")[:-1] if requests.exists() else []
        probes = [
            r
            for line in lines
            if (r := json.loads(line))["sdk"] == "mixpanel"
            and PROBE in (r["event_names"] or [])
        ]
        if probes:
            if first_seen is None:
                if probes[0]["status"] != expected_status or probes[0][
                    "answered_by"
                ] not in ("plan", "drop"):
                    raise RuntimeError(
                        f"{run.name}: first probe missed its planned response"
                    )
                first_seen = time.monotonic()
                deadline = first_seen + 66
            if (
                times == 1
                and probes[-1]["status"] == 200
                and (
                    '"label":"h3-driver-finished"'
                    in (run / "timeline.jsonl").read_text()
                )
            ):
                break
        time.sleep(0.5)
    if first_seen is None:
        raise RuntimeError(f"{run.name}: no probe reached the recorder")
    print(f"{run.name} ({times} planned) finished", flush=True)


if __name__ == "__main__":
    main()
