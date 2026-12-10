"""Row-level checks through the product's own query path, and object-level set arithmetic.

Row checks run `hapsu tool call run_sql`, i.e. the hapsu-mcp ToolRegistry with its SQL guard
(`__ingest_ts` range required on events, read-only, LIMIT) and EXPLAIN scan-byte ceiling,
against Basin SQL. Every events query is bounded by `__ingest_ts` and split into windows so
none comes near the 10 GiB default ceiling. Object checks are pure functions over R2
listings and Iceberg file sets so `selftest` can drive them with synthetic data.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from collections import defaultdict
from collections.abc import Callable
from datetime import date, timedelta
from typing import Any

from harness import data
from harness.env import (
    CLI_DIST,
    PROJECT,
    REPO,
    HarnessError,
    account_id,
    log,
    redactor,
    token,
)

WINDOW_DAYS = 30
SQL_RETRIES = 3
MULTI_DAY_SQL_RETRIES = 1


class SqlTimeoutError(HarnessError):
    """Raised when Basin SQL times out after retries (can be resolved by narrowing the date window)."""


# ---------------------------------------------------------------- the product CLI


def node() -> str:
    exe = shutil.which("node")
    if not exe:
        raise HarnessError("node not found: put Node 22.12+ on PATH")
    v = subprocess.run([exe, "--version"], capture_output=True, text=True).stdout.strip().lstrip("v")
    major, minor = (int(x) for x in v.split(".")[:2])
    if (major, minor) < (22, 12):
        raise HarnessError(f"node {v} is too old: Hapsu needs 22.12+")
    return exe


def ensure_cli() -> None:
    if not CLI_DIST.exists():
        log("building the hapsu CLI (pnpm --filter @hapsu/cli build)")
        subprocess.run(["pnpm", "--filter", "@hapsu/cli", "build"], cwd=REPO, check=True, capture_output=True)


def hapsu(args: list[str], *, bucket: str | None = None, timeout: float = 1800, extra_env: dict | None = None,
          stream_stderr: bool = False) -> tuple[int, str, str]:  # fmt: skip
    ensure_cli()
    env = {**os.environ, "CF_API_TOKEN": token(), "CF_ACCOUNT_ID": account_id(), **(extra_env or {})}
    if bucket:
        env["HAPSU_BUCKET"] = bucket
    proc = subprocess.run([node(), str(CLI_DIST), *args], cwd=REPO, env=env, capture_output=True, text=True,
                          timeout=timeout, check=False)  # fmt: skip
    if stream_stderr and proc.stderr:
        for line in proc.stderr.splitlines()[-40:]:
            log(f"  hapsu: {line}")
    return proc.returncode, proc.stdout, proc.stderr


def run_sql(bucket: str, sql: str, *, retries: int = SQL_RETRIES, sleep: Callable[[float], None] = time.sleep) -> dict[str, Any]:
    for attempt in range(retries + 1):
        code, out, err = hapsu(["tool", "call", "run_sql", json.dumps({"sql": sql})], bucket=bucket, timeout=300)
        try:
            env = json.loads(out)
        except ValueError:
            raise HarnessError(f"run_sql printed no envelope (exit {code}): {redactor.text(err[-800:])}") from None
        if env.get("ok"):
            cols = env["columns"]
            q = env.get("query") or {}
            return {
                "rows": [dict(zip(cols, r)) for r in env.get("rows") or []],
                "bytes_scanned": q.get("bytes_scanned"),
                "estimated_bytes": q.get("estimated_bytes"),
                "elapsed_ms": q.get("elapsed_ms"),
                "warnings": [w.get("code") for w in env.get("warnings") or []],
            }
        error = env.get("error")
        retryable = isinstance(error, dict) and error.get("retryable") is True
        if retryable and attempt < retries:
            delay = 2 + attempt * 3
            log(f"run_sql retryable error ({error.get('code') or 'unknown'}), retrying in {delay}s ({attempt + 1}/{retries})")
            sleep(delay)
            continue
        msg = f"run_sql refused or failed: {json.dumps(redactor.scrub(error))[:800]}"
        if isinstance(error, dict) and error.get("code") == "timeout":
            raise SqlTimeoutError(msg)
        raise HarnessError(msg)
    raise AssertionError("unreachable")


def _windows(first: date, last_excl: date, window_days: int = WINDOW_DAYS) -> list[tuple[date, date]]:
    out = []
    a = first
    while a < last_excl:
        b = min(a + timedelta(days=window_days), last_excl)
        out.append((a, b))
        a = b
    return out


def _run_windowed(first: date, last_excl: date, fn: Callable[[date, date], None]) -> None:
    """Run `fn(a, b)` over date windows, bisecting multi-day windows if Basin SQL still times out."""
    stack = list(reversed(_windows(first, last_excl)))
    while stack:
        a, b = stack.pop()
        try:
            fn(a, b)
        except SqlTimeoutError:
            days = (b - a).days
            if days <= 1:
                raise
            mid = a + timedelta(days=days // 2)
            log(f"run_sql window [{a}, {b}) timed out; splitting into [{a}, {mid}) and [{mid}, {b})")
            stack.append((mid, b))
            stack.append((a, mid))


def _q(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


SCENARIO_IDS = (data.T, data.A1, data.A2, data.A3, data.SH, data.B, data.N, data.NA, data.I, data.IA, data.K, data.F, data.FA)


def row_checks(bucket: str, day0: date, first: date, last_excl: date) -> dict[str, Any]:
    """Per-day total rows and per-day scenario categories, plus the scenario edges.

    The category CASEs are the deletion predicate of brief 6.4 written out for the cohort:
    target = distinct_id in (T and its sole anonymous IDs) or user_id = T.
    """
    ids = ", ".join(_q(i) for i in SCENARIO_IDS)
    tgt = ", ".join(_q(i) for i in data.TARGET_IDS)
    fup = ", ".join(_q(i) for i in data.FOLLOWUP_IDS)
    total: dict[str, int] = {}
    cats: dict[str, dict[str, int]] = defaultdict(dict)
    scanned = 0
    queries = 0
    def query_window(a: date, b: date) -> None:
        nonlocal scanned, queries
        win_retries = MULTI_DAY_SQL_RETRIES if (b - a).days > 1 else SQL_RETRIES
        rng = f"__ingest_ts >= TIMESTAMP '{a}T00:00:00' AND __ingest_ts < TIMESTAMP '{b}T00:00:00'"
        r_total = run_sql(bucket, f"SELECT CAST(__ingest_ts AS DATE) AS d, COUNT(*) AS n FROM hapsu.events "
                          f"WHERE {rng} GROUP BY CAST(__ingest_ts AS DATE) ORDER BY d LIMIT 10000", retries=win_retries)  # fmt: skip
        scanned += r_total["bytes_scanned"] or 0
        queries += 1
        r_cats = run_sql(bucket, f"""SELECT CAST(__ingest_ts AS DATE) AS d,
  SUM(CASE WHEN distinct_id IN ({tgt}) OR user_id = {_q(data.T)} THEN 1 ELSE 0 END) AS target,
  SUM(CASE WHEN (distinct_id IN ({tgt}) OR user_id = {_q(data.T)}) AND user_id IS NULL THEN 1 ELSE 0 END) AS target_user_id_null,
  SUM(CASE WHEN distinct_id = {_q(data.SH)} AND user_id IS NULL THEN 1 ELSE 0 END) AS shared_anon,
  SUM(CASE WHEN distinct_id = {_q(data.B)} OR user_id = {_q(data.B)} THEN 1 ELSE 0 END) AS other_user_b,
  SUM(CASE WHEN distinct_id IN ({_q(data.N)}, {_q(data.NA)}) OR user_id = {_q(data.N)} THEN 1 ELSE 0 END) AS neighbour,
  SUM(CASE WHEN distinct_id IN ({_q(data.I)}, {_q(data.IA)}) OR user_id = {_q(data.I)} THEN 1 ELSE 0 END) AS inject_target,
  SUM(CASE WHEN distinct_id = {_q(data.K)} THEN 1 ELSE 0 END) AS inject_keep,
  SUM(CASE WHEN distinct_id IN ({fup}) OR user_id = {_q(data.F)} THEN 1 ELSE 0 END) AS followup_target,
  SUM(CASE WHEN (distinct_id IN ({fup}) OR user_id = {_q(data.F)}) AND user_id IS NULL THEN 1 ELSE 0 END) AS followup_user_id_null
FROM hapsu.events WHERE project_id = {_q(PROJECT)} AND {rng}
  AND (distinct_id IN ({ids}) OR user_id IN ({_q(data.T)}, {_q(data.B)}, {_q(data.N)}, {_q(data.I)}, {_q(data.F)}))
GROUP BY CAST(__ingest_ts AS DATE) ORDER BY d LIMIT 10000""", retries=win_retries)  # fmt: skip
        scanned += r_cats["bytes_scanned"] or 0
        queries += 1
        for row in r_total["rows"]:
            total[str(row["d"])[:10]] = int(row["n"])
        for row in r_cats["rows"]:
            cats[str(row["d"])[:10]] = {k: int(v or 0) for k, v in row.items() if k != "d"}

    _run_windowed(first, last_excl, query_window)
    edges = run_sql(bucket, f"""SELECT CAST(__ingest_ts AS DATE) AS d, from_id, to_id, edge_type FROM hapsu.identity_edges
WHERE project_id = {_q(PROJECT)} AND (from_id IN ({ids}) OR to_id IN ({ids}) OR to_id LIKE 'hapsu:erased:%')
ORDER BY from_id, to_id LIMIT 1000""")  # fmt: skip
    scanned += edges["bytes_scanned"] or 0
    queries += 1
    sums: dict[str, int] = defaultdict(int)
    for c in cats.values():
        for k, v in c.items():
            sums[k] += v
    return {
        "window": [first.isoformat(), last_excl.isoformat()],
        "rows_by_day": dict(sorted(total.items())),
        "scenario_by_day": dict(sorted(cats.items())),
        "scenario_totals": dict(sums),
        "edges": [{"day": str(e["d"])[:10], "from": e["from_id"], "to": e["to_id"], "type": e["edge_type"]}
                  for e in edges["rows"]],  # fmt: skip
        "queries": queries,
        "bytes_scanned": scanned,
    }


def distinct_check(bucket: str, days: list[date]) -> dict[str, Any]:
    """COUNT(*) vs COUNT(DISTINCT event_id) on a few days: a duplicated (resurrected) file shows up here."""
    out = {}
    for d in days:
        r = run_sql(bucket, f"SELECT COUNT(*) AS n, COUNT(DISTINCT event_id) AS d FROM hapsu.events WHERE "
                            f"__ingest_ts >= TIMESTAMP '{d}T00:00:00' AND __ingest_ts < TIMESTAMP '{d + timedelta(days=1)}T00:00:00' LIMIT 1")  # fmt: skip
        row = r["rows"][0]
        out[d.isoformat()] = {"rows": int(row["n"]), "distinct_event_ids": int(row["d"])}
    return out


# ---------------------------------------------------------------- object-level arithmetic (pure)


def removed_files(before: dict[str, Any], after: dict[str, Any], days: set[str] | None = None) -> list[str]:
    """Files the table referenced before and does not reference now (optionally in `days`)."""
    return sorted(p for p, f in before.items() if p not in after and (days is None or f["day"] in days))


def still_present(keys: list[str], listing: dict[str, Any]) -> list[str]:
    return sorted(k for k in keys if k in listing)


def is_marker(key: str, obj: dict[str, Any]) -> bool:
    """A zero-byte "directory" object (`.../`), as pyarrow's S3 filesystem writes on delete."""
    return key.endswith("/") and obj.get("size", 0) == 0


def job_orphans(listing: dict[str, Any], referenced: set[str], batch: str | None = None) -> list[str]:
    """Files the GDPR job wrote (data/hapsu-gdpr-<batch>/...) that no snapshot references."""
    tag = f"/data/hapsu-gdpr-{batch}/" if batch else "/data/hapsu-gdpr-"
    return sorted(k for k in listing if tag in k and k not in referenced and not is_marker(k, listing[k]))


def job_markers(listing: dict[str, Any], batch: str | None = None) -> list[str]:
    """Directory-marker objects left under the job's replacement prefix (no data, never referenced)."""
    tag = f"/data/hapsu-gdpr-{batch}/" if batch else "/data/hapsu-gdpr-"
    return sorted(k for k in listing if tag in k and is_marker(k, listing[k]))


def classify_unreferenced(listing: dict[str, Any], referenced: set[str]) -> dict[str, int]:
    """Data objects no snapshot references, by who wrote them (a Pipelines file may be in flight)."""
    out: dict[str, int] = defaultdict(int)
    for k in listing:
        if "/data/" not in k or k in referenced:
            continue
        if is_marker(k, listing[k]):
            out["directory_markers"] += 1
            continue
        name = k.rsplit("/data/", 1)[1]
        kind = ("gdpr_job" if name.startswith("hapsu-gdpr-") else "poc3_loader" if name.startswith("poc3-load-")
                else "compaction" if name.startswith("compacted-") else "pipelines_or_other")  # fmt: skip
        out[kind] += 1
    return dict(out)


def compare_counts(before: dict[str, int], after: dict[str, int], expected_delta: dict[str, int],
                   days: set[str]) -> dict[str, Any]:  # fmt: skip
    """after == before - expected_delta on every day in `days`; mismatches listed."""
    bad = {}
    for d in sorted(days):
        want = before.get(d, 0) - expected_delta.get(d, 0)
        got = after.get(d, 0)
        if want != got:
            bad[d] = {"before": before.get(d, 0), "expected": want, "after": got}
    return {"days": len(days), "mismatches": bad, "ok": not bad}


def _data_relpath(key_or_uri: str) -> str:
    return key_or_uri.rsplit("/data/", 1)[-1] if "/data/" in key_or_uri else key_or_uri


def classify_data_file_origin(
    key: str,
    *,
    snapshot: dict[str, Any] | None = None,
    baseline_day_keys: set[str] | None = None,
) -> str:
    """Classify who wrote a data file from its path, creating snapshot summary, and day-S baseline.

    Returns one of:
      gdpr_job               written by hapsu-jobs GDPR job (`hapsu-gdpr-*` or snapshot job tag)
      poc3_loader            written by PoC 3 bulk loader (`poc3-load-*` or snapshot loader tag)
      pipelines_compacted    Basin Catalog compaction of Pipelines files (`compacted-*` or `replace` snapshot)
      pipelines_direct       directly written by Pipelines (non-loader/non-gdpr path confirmed by
                             Pipelines `append` snapshot or day-S baseline live-file set)
      pipelines_or_compacted non-loader/non-gdpr path whose creating snapshot already expired
                             (e.g. a day-S Pipelines file compacted >24 h before S+3)
    """
    name = _data_relpath(key)
    if name.startswith("hapsu-gdpr-") or (snapshot is not None and snapshot.get("job") is not None):
        return "gdpr_job"
    if name.startswith("poc3-load-") or (snapshot is not None and snapshot.get("loader") is not None):
        return "poc3_loader"
    if name.startswith("compacted-") or (snapshot is not None and snapshot.get("operation") == "replace"):
        return "pipelines_compacted"
    if snapshot is not None and snapshot.get("operation") == "append" and snapshot.get("job") is None and snapshot.get("loader") is None:
        return "pipelines_direct"
    if baseline_day_keys is not None and key in baseline_day_keys:
        return "pipelines_direct"
    return "pipelines_or_compacted"


def summarize_source_origins(
    source_paths: list[str],
    bucket: str,
    *,
    live_meta: dict[str, dict[str, Any]] | None = None,
    snapshots_by_id: dict[int, dict[str, Any]] | None = None,
    baseline_day_keys: set[str] | None = None,
) -> dict[str, Any]:
    """Check whether all GDPR-rewritten source files for a partition came from Pipelines."""
    prefix = f"s3://{bucket}/"
    counts: dict[str, int] = defaultdict(int)
    non_pipelines: list[str] = []
    samples: list[dict[str, Any]] = []
    meta = live_meta or {}
    snaps = snapshots_by_id or {}
    for p in source_paths:
        key = p.split(prefix, 1)[1] if p.startswith(prefix) else p
        entry = meta.get(key) or meta.get(p) or {}
        sid = entry.get("snapshot_id")
        snap = snaps.get(sid) if sid is not None else None
        origin = classify_data_file_origin(key, snapshot=snap, baseline_day_keys=baseline_day_keys)
        counts[origin] += 1
        rel = _data_relpath(key)
        if origin in ("poc3_loader", "gdpr_job"):
            non_pipelines.append(rel)
        if len(samples) < 5:
            samples.append({
                "file": rel, "origin": origin, "snapshot_id": sid,
                "snapshot_operation": snap.get("operation") if snap else None,
            })  # fmt: skip
    return {
        "total_sources": len(source_paths),
        "counts": dict(sorted(counts.items())),
        "all_pipelines_origin": bool(source_paths) and not non_pipelines,
        "direct_pipelines_confirmed": counts.get("pipelines_direct", 0),
        "compacted_pipelines": counts.get("pipelines_compacted", 0),
        "non_pipelines_files": non_pipelines[:10],
        "sample_sources": samples,
    }
