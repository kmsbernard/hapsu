"""PoC 3: weekly TTL and GDPR cleanup jobs on a real Hapsu instance. Run through ./poc/3/poc3.

  poc3 setup       [--profile scaled|full100m|rehearsal] [--label p4] [--keep-on-failure]
  poc3 run         [--early]           day S (--early: same-day main run for G1) or >= S+3
  poc3 expire      [--no-recheck]      Follow-up A: >= 26 h after commit; runs recheck once PASS
  poc3 recheck                         standalone post-expiry SQL recheck (no resurrection)
  poc3 followup-b                      Follow-up B: >= S+3 00:15 UTC; rewrite day-S Pipelines files
  poc3 report      [--out DIR]         any time; writes report.json + report.md (default poc/3)
  poc3 status                          what has run, earliest UTC times for Follow-up A and B
  poc3 teardown                        hapsu teardown + listing of what is left
  poc3 selftest                        offline checks of verdict rules, schedule and object math
  poc3 all         [--profile rehearsal]  rehearsal: every phase back to back, always tears down

Credentials: CF_API_TOKEN and CF_ACCOUNT_ID in the environment (set -a; . ./.env; set +a).
State: poc/.state/poc3/<instance>/ (git-ignored). Nothing secret is printed.
"""

from __future__ import annotations

import argparse
import json
import sys
import traceback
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


def _is_rehearsal(st: State) -> bool:
    """Only `--profile rehearsal` is a rehearsal. Same-day `run --early` on scaled/full100m
    is a real run written to poc/3/report.{json,md}."""
    return st.data.get("profile") == "rehearsal"


def _status(st: State) -> dict:
    return report.status_summary(st)


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="poc3", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["setup", "run", "expire", "recheck", "followup-b", "report", "status", "teardown", "selftest", "all"])
    ap.add_argument("--name", help="instance (default: the one in poc/.state/poc3/CURRENT)")
    ap.add_argument("--profile", default="scaled", choices=["scaled", "full100m", "rehearsal"])
    ap.add_argument("--label", default="p4")
    ap.add_argument("--early", action="store_true", help="same-day main run before day S closes (S, S-1, S-2 deferred to Follow-up B)")
    ap.add_argument("--no-recheck", action="store_true", help="expire: skip automatic post-expiry recheck when PASS")
    ap.add_argument("--keep-on-failure", action="store_true", help="setup: keep a half-built instance")
    ap.add_argument("--out", default=None, help="report directory (default poc/3, poc/3/rehearsal for profile=rehearsal)")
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
            gate_failed = st.phase("setup").get("injection_gate", {}).get("verdict") not in (None, "PASS", "WARN")
            if st.data.get("instance"):
                _write_report(st, a.out)
            if st.data.get("instance") and not a.name and not a.keep_on_failure and not gate_failed:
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
            phases.expire(st, run_recheck=not a.no_recheck)
        elif a.command == "recheck":
            phases.recheck(st)
        elif a.command == "followup-b":
            phases.followup_b(st)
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
    log(f"verdict so far: {doc['verdict']} (G1: {doc['g1_verdict']}, {doc['counts']})")
    return 0


def _fresh() -> State:
    """A new run: the state moves to poc/.state/poc3/<instance>/ once hapsu init has named it."""
    st = State("_pending")
    st.data = {}
    return st


def _fail(st: State, phase: str, exc: BaseException) -> None:
    log(f"{phase} failed: {type(exc).__name__}: {exc}")
    if not isinstance(exc, HarnessError):
        log(redactor.text("".join(traceback.format_exception(exc))[-3000:]))
    phases.ensure_safe_after_failure(st)
    if st.data.get("instance"):
        st.phase(phase.replace("-", "_"))["error"] = redactor.text(f"{type(exc).__name__}: {exc}")[:2000]
        st.save()


def _write_report(st: State, out: str | None) -> dict:
    out_dir = Path(out) if out else (POC_DIR / "rehearsal" if _is_rehearsal(st) else POC_DIR)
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
        phases.expire(st, run_recheck=False)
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
