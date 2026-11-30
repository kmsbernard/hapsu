# Hapsu Cloudflare Lean Basin — Day 0 Smoke Report

> Results of the 9 Day 0 smoke checks run against a live Cloudflare account on 2026-11-28. Interpretation and design impacts are documented in [Project Brief §6.8](./hapsu-project-brief.md), and raw per-check measurements are in [day0-smoke-report.json](./day0-smoke-report.json) (account ID and stream IDs redacted).
>
> The verification script (`day0-smoke/`) was removed from the repo after passing the gate. To re-run it or inspect the Check 7 two-phase commit code, see `day0-smoke/run_smoke.py` in commit `591908d`.

- Run time (UTC): `2026-11-28T16:38:03.634661+00:00`
- Bucket / Namespace: `hapsu-day0-smoke` / `hapsu_smoke`
- **Final Gate Verdict**: **`GO_POC1`** — Day 0 passed: ready to finalize production stream schema and begin PoC 1

| # | Check | Result | Summary |
|---|---|---|---|
| 1 | Partitioning & pruning | **PASS** | format_v=2, spec=['__ingest_ts_day'], bytes_scanned full=8056 \| future received_at=8056(pruned=False) \| future __ingest_ts=1687(pruned=True) |
| 2 | JSON & timestamp physical round-trip | **PASS** | iceberg_types={'received_at': 'timestamp', 'occurred_at': 'timestamp', 'original_at': 'timestamp', 'sent_at': 'timestamp', 'properties': 'string', 'traits': 'string', 'context': 'string', 'normalization_version': 'int'}, nested/$/numeric queries all HTTP 200 |
| 3 | REST scan-bytes fields | **PASS** | HTTP 200, top_keys=['result', 'success', 'errors', 'messages'], result_keys=['request_id', 'schema', 'rows', 'metrics'], actual bytes_scanned fields confirmed |
| 4 | Schema-violation drop | **PASS** | violating send()->HTTP 200, ingested=0 (silent drop confirmed), valid ingested=1, GraphQL datasets=[] |
| 5 | Account spend cap (API lookup) | **WARN** | Alerting API HTTP 403 (token may lack Notifications Read permission; keep app-layer Rate Limiting baseline) |
| 6 | Edge JOIN, windows & revenue collapse | **PASS** | NOT_IN=200, NOT_EXISTS=200, QUALIFY_rev=200(exact_38=True), MIN_BY=400 |
| 7 | TTL/GDPR two-phase commit, compaction & snapshots | **PASS** | rows=65536, prep=65.0s(snap_changed=False), events_commit=6670.4ms, edges_commit=4256.6ms, del_rem=0, keep=64880/64880, min_snap_days=1 |
| 8 | Iceberg merge-on-read support | **WARN** | Executed as CoW (added-position-deletes=False). Keep default CoW two-phase commit strategy. |
| 9 | Reserved words & identifiers | **PASS** | unquoted SELECT=200, GROUP/ORDER BY=200 |
