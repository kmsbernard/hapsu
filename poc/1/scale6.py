#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "boto3>=1.34.0",
#   "httpx>=0.27.0",
#   "pyiceberg[pyarrow,s3fs,pyiceberg-core]==0.10.0",
# ]
# ///
"""PoC 1: a 6x table at the brief's 600M-row target size without uploading anything.

`hapsu.events_x6` has the events schema and partition spec, and its manifests reference every
data file of `hapsu.events` (inside the generated window) six times: 606M rows, six files per
day. Distinct event_ids, users and persons are those of `events`, so the funnel and revenue
ground truth still applies; row counts are 6x. Scan bytes, file counts and latency are those of
a 600M-row table; distinct-key cardinality is that of 100M rows (a real 600M table has 6x the
event_ids, so COUNT(DISTINCT event_id) / QUALIFY memory is understated here).

SAFETY: the files belong to `events`. If Basin Catalog compacted `events_x6` and then expired
its old snapshots, it would delete files `events` still uses. So compaction and snapshot
expiration are disabled on `events_x6` before anything is committed, and the script stops if
that fails. Never drop this table with purge; `provision.py down` removes the whole bucket.

  uv run --script poc/1/scale6.py
"""

from __future__ import annotations

import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(__file__))
from lib import NAMESPACE, REPO_ROOT, account_id, catalog, redact, stack_state, token, write_json  # noqa: E402

TABLE = "events_x6"
COPIES = 6
WINDOW = ("2026-05-01", "2026-11-01")


def wrangler(state, args: list[str]) -> tuple[int, str]:
    env = os.environ.copy()
    env.update({"CI": "true", "NO_COLOR": "1", "WRANGLER_SEND_METRICS": "false",
                "CLOUDFLARE_API_TOKEN": token(), "CLOUDFLARE_ACCOUNT_ID": account_id(state)})  # fmt: skip
    node = os.path.expanduser("~/.nvm/versions/node/v22.20.0/bin")
    env["PATH"] = f"{node}:{env['PATH']}"
    p = subprocess.run([str(REPO_ROOT / "node_modules/.bin/wrangler"), *args], env=env, capture_output=True,
                       text=True, stdin=subprocess.DEVNULL, timeout=180, cwd=str(REPO_ROOT))  # fmt: skip
    return p.returncode, redact(p.stdout + p.stderr, state)


def main() -> int:
    import datetime as dt

    state = stack_state()
    cat = catalog(state)
    src = cat.load_table((NAMESPACE, "events"))
    have = {n for (_, n) in cat.list_tables(NAMESPACE)}
    if TABLE in have and cat.load_table((NAMESPACE, TABLE)).current_snapshot() is not None:
        print(f"{TABLE} already has data; nothing to do")
        return 0
    if TABLE not in have:
        cat.create_table((NAMESPACE, TABLE), schema=src.schema(), partition_spec=src.spec())
        print(f"created {NAMESPACE}.{TABLE}")
    log = {}
    for what in ("compaction", "snapshot-expiration"):
        # `compaction disable` has no --force and confirms by default in a non-interactive shell.
        force = ["--force"] if what == "snapshot-expiration" else []
        rc, out = wrangler(state, ["basin", "catalog", what, "disable", state["bucket"], NAMESPACE, TABLE, *force])
        log[what] = {"rc": rc, "out": out[-300:]}
        print(what, rc, out.strip().splitlines()[-1] if out.strip() else "")
        if rc != 0 or "Successfully disabled" not in out:
            print(out[-1500:], file=sys.stderr)
            print(f"refusing to continue: could not disable {what} on {TABLE}", file=sys.stderr)
            return 1
    lo = (dt.date.fromisoformat(WINDOW[0]) - dt.date(1970, 1, 1)).days
    hi = (dt.date.fromisoformat(WINDOW[1]) - dt.date(1970, 1, 1)).days
    files = [t.file for t in src.scan().plan_files() if lo <= t.file.partition[0] < hi]
    print(f"{len(files)} source files, {sum(f.record_count for f in files):,} rows")
    for copy in range(COPIES):
        tbl = cat.load_table((NAMESPACE, TABLE))
        with tbl.transaction() as tx:
            with tx.update_snapshot(snapshot_properties={"hapsu.poc1.copy": str(copy)}).fast_append() as fa:
                for f in files:
                    fa.append_data_file(f)
        print(f"copy {copy + 1}/{COPIES} committed")
    tbl = cat.load_table((NAMESPACE, TABLE))
    n_files = sum(1 for _ in tbl.scan().plan_files())
    rows = sum(t.file.record_count for t in tbl.scan().plan_files())
    log.update({"files": n_files, "rows": rows, "source_files": len(files), "copies": COPIES})
    write_json("scale6.json", log)
    print(f"{TABLE}: {n_files} file references, {rows:,} rows")
    return 0


if __name__ == "__main__":
    sys.exit(main())
