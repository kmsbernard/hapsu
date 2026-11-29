"""Runs the cleanup job's own queue reader on files the CLI wrote (python-parity.test.ts).

stdin: {"src": "<apps/cleanup/container/src>", "cases": [{"name": str, "data": str}]}
stdout: [{"name", "ok", "error", "requests", "rerender_equal"}]
"""

import json
import sys

payload = json.load(sys.stdin)
sys.path.insert(0, payload["src"])

from hapsu_cleanup.gdpr_queue import QueueFormatError, parse_queue, render_queue  # noqa: E402

out = []
for case in payload["cases"]:
    data = case["data"].encode("utf-8", "surrogatepass")
    try:
        requests = parse_queue(data)
    except QueueFormatError as exc:
        out.append({"name": case["name"], "ok": False, "error": str(exc)})
        continue
    out.append(
        {
            "name": case["name"],
            "ok": True,
            "requests": [r.as_dict() for r in requests],
            "rerender_equal": render_queue(requests) == data,
        }
    )
print(json.dumps(out, ensure_ascii=False))
