"""PoC 3: weekly TTL and GDPR cleanup jobs on a real Hapsu instance. Run through ./poc/3/poc3.

  poc3 setup    [--profile scaled|full100m|rehearsal] [--label p4] [--keep-on-failure]
  poc3 run      [--early]          day S+3 or later (day S must be closed for 48 h)
  poc3 expire                      >= 24 h after the GDPR commit; re-run until it passes
  poc3 recheck                     >= 72 h after the GDPR commit
  poc3 report   [--out DIR]        any time; writes report.json + report.md (default poc/3)
  poc3 status                      what has run, what is next and when
  poc3 teardown                    hapsu cf teardown + listing of what is left
  poc3 selftest                    offline checks of the verdict and object arithmetic
  poc3 all      [--profile rehearsal]  rehearsal: every phase back to back, always tears down

Credentials: CF_API_TOKEN and CF_ACCOUNT_ID in the environment (set -a; . ./.env; set +a).
State: poc/.state/poc3/<instance>/ (git-ignored). Nothing secret is printed.
"""

from __future__ import annotations

import argparse
import json
import sys
import traceback
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from harness import phases, report
from harness.env import (
    POC_DIR,
    STATE_ROOT,
    HarnessError,
    State,
    init_redactions,
    log,
    redactor,
)


def _status(st: State) -> dict:
    ph = st.data.get("phases", {})
    d0 = date.fromisoformat(st.data["setup_day"])
    run = ph.get("run", {})
    commit_ms = ((run.get("tail") or {}).get("events") or {}).get("commit_ts_ms")
    commit = datetime.fromtimestamp(commit_ms / 1000, UTC) if commit_ms else None
    nxt = {
        "run_from": (datetime.combine(d0 + timedelta(days=3), datetime.min.time(), UTC) + timedelta(minutes=15)).isoformat(),
        "expire_from": (commit + timedelta(hours=26)).isoformat() if commit else "after run",
        "recheck_from": (commit + timedelta(hours=72)).isoformat() if commit else "after run",
    }  # fmt: skip
    done = {k: bool(v.get("done_at") or v.get("checks")) for k, v in ph.items()}
    return {"instance": st.data.get("instance"), "profile": st.data.get("profile"), "setup_day": st.data.get("setup_day"),
            "done": done, "next": nxt, "teardown": st.data.get("teardown")}  # fmt: skip


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="poc3", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["setup", "run", "expire", "recheck", "report", "status", "teardown", "selftest", "all"])
    ap.add_argument("--name", help="instance (default: the one in poc/.state/poc3/CURRENT)")
    ap.add_argument("--profile", default="scaled", choices=["scaled", "full100m", "rehearsal"])
    ap.add_argument("--label", default="p4")
    ap.add_argument("--early", action="store_true", help="run before day S is closed (rehearsal)")
    ap.add_argument("--keep-on-failure", action="store_true", help="setup: keep a half-built instance")
    ap.add_argument("--out", default=None, help="report directory (default poc/3, poc/3/rehearsal for rehearsals)")
    a = ap.parse_args(argv)
    init_redactions()

    if a.command == "selftest":
        from harness.selftest import main as selftest

        return selftest()

    if a.command == "all":
        return run_all(a)

    if a.command == "setup":
        st = State(a.name) if a.name else _fresh()
        if a.name:
            st.load_secrets()
        try:
            phases.setup(st, a.profile, a.label)
        except BaseException as exc:
            _fail(st, "setup", exc)
            if st.data.get("instance") and not a.keep_on_failure:
                log("setup failed: tearing the instance down (pass --keep-on-failure to keep it)")
                phases.teardown(st)
            return 1
        _write_report(st, a.out)
        return 0

    st = State.current(a.name)
    try:
        if a.command == "run":
            phases.run(st, early=a.early)
        elif a.command == "expire":
            phases.expire(st)
        elif a.command == "recheck":
            phases.recheck(st)
        elif a.command == "teardown":
            print(json.dumps(redactor.scrub(phases.teardown(st)), indent=2))
        elif a.command == "status":
            print(json.dumps(redactor.scrub(_status(st)), indent=2))
            return 0
    except BaseException as exc:
        _fail(st, a.command, exc)
        log(f"{a.command} stopped; compaction was checked and traffic stopped. The instance is kept: re-run "
            f"`poc3 {a.command}` to resume, or `poc3 teardown` to remove everything.")  # fmt: skip
        return 1
    doc = _write_report(st, a.out)
    log(f"verdict so far: {doc['verdict']} ({doc['counts']})")
    return 0


def _fresh() -> State:
    """A new run: the state moves to poc/.state/poc3/<instance>/ once cf init has named it."""
    st = State("_pending")
    st.data = {}
    return st


def _fail(st: State, phase: str, exc: BaseException) -> None:
    log(f"{phase} failed: {type(exc).__name__}: {exc}")
    if not isinstance(exc, HarnessError):
        log(redactor.text("".join(traceback.format_exception(exc))[-3000:]))
    phases.ensure_safe_after_failure(st)
    if st.data.get("instance"):
        st.phase(phase)["error"] = redactor.text(f"{type(exc).__name__}: {exc}")[:2000]
        st.save()


def _write_report(st: State, out: str | None) -> dict:
    rehearsal = st.data.get("profile") == "rehearsal" or st.data.get("phases", {}).get("run", {}).get("early")
    out_dir = Path(out) if out else (POC_DIR / "rehearsal" if rehearsal else POC_DIR)
    doc = report.build(st, out_dir)
    log(f"report written to {out_dir}/report.json and report.md")
    return doc


def run_all(a) -> int:
    """Rehearsal: every phase back to back on a fresh instance, always torn down at the end."""
    st = _fresh()
    code = 0
    try:
        phases.setup(st, a.profile if a.profile != "scaled" else "rehearsal", a.label)
        phases.run(st, early=True)
        phases.expire(st)
        phases.recheck(st)
    except BaseException as exc:
        _fail(st, "all", exc)
        code = 1
    finally:
        if st.data.get("instance"):
            rec = phases.teardown(st)
            log(f"teardown: ok={rec['ok']} leftovers={rec['leftovers_of_instance']}")
        if st.data.get("instance"):
            doc = _write_report(st, a.out)
            log(f"rehearsal verdict: {doc['verdict']} ({doc['counts']})")
    return code


if __name__ == "__main__":
    STATE_ROOT.mkdir(parents=True, exist_ok=True)
    sys.exit(main(sys.argv[1:]))
