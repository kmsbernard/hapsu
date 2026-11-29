#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.27.0"]
# ///
"""Ad-hoc Basin SQL against the PoC 1 stack, for debugging. Prints status, metrics and rows.

  uv run --script poc/1/sql.py "SELECT COUNT(*) FROM hapsu.events WHERE __ingest_ts >= ..."
  uv run --script poc/1/sql.py --explain "SELECT ..."
"""

import json
import os
import sys
import time

import httpx

sys.path.insert(0, os.path.dirname(__file__))
from lib import account_id, redact, stack_state, token  # noqa: E402

args = sys.argv[1:]
explain = args[:1] == ["--explain"]
sql = args[-1]
state = stack_state()
url = (
    f"https://api.sql.cloudflarestorage.com/api/v1/accounts/{account_id(state)}"
    f"/basin-sql/query/{state['bucket']}"
)
t = time.monotonic()
r = httpx.post(
    url,
    headers={"Authorization": f"Bearer {token()}"},
    json={"query": f"EXPLAIN FORMAT JSON {sql}" if explain else sql},
    timeout=120,
)
body = r.json() if r.headers.get("content-type", "").startswith("application/json") else {"text": r.text}
res = body.get("result") or {}
out = {
    "status": r.status_code,
    "elapsed_ms": round((time.monotonic() - t) * 1000),
    "metrics": res.get("metrics"),
    "errors": body.get("errors"),
    "rows": res.get("rows", [])[:50],
}
print(redact(json.dumps(out, indent=1, ensure_ascii=False), state))
