# PoC 1 harness: Basin SQL performance, cost and accuracy

Results: [`report.md`](./report.md) (Korean) and [`report.json`](./report.json). Raw per-query
records: `results/measurements*.json`.

## Commands

```bash
# Re-measure the existing stack named in poc/1/STACK (no reload), then rebuild the report.
# About 900 GB scanned (~$2.30) for the full set; pass --only to run some groups.
HAPSU_ENV_FILE=/path/to/.env poc/1/run.sh measure
HAPSU_ENV_FILE=/path/to/.env poc/1/run.sh measure --only timeline,funnel_two_scan

# Rebuild report.json / report.md from results/ (no network).
poc/1/run.sh report

# Everything from scratch on a new stack: provision, generate ~16 GB locally, load, measure,
# report. Tears the new stack down if any step fails. Needs ~25 GB free.
HAPSU_ENV_FILE=/path/to/.env poc/1/run.sh all
```

Credentials come from `CF_API_TOKEN` / `CF_ACCOUNT_ID` or from `$HAPSU_ENV_FILE`; nothing prints
them. The stack's state file is `poc/.state/<prefix>.json` (written by `provision.py up`); it
must exist in this checkout.

## Measurement groups (`measure.ts --only`)

`verify`, `edges`, `json`, `counts`, `revenue`, `funnel`, `funnel_single`, `funnel_chain`,
`funnel_two_scan`, `timeline`, `context`, `concurrency`, `split`, `scale6`. Every query on
`events` and `identity_edges` passes the product's `guardSql` and runs through `BasinSqlClient`
(30 s timeout). The comparison tables (`events_ctx_*`) and the 600M table (`events_x6`) are not
in the product schema, so their queries bypass the guard. A query that hits the timeout or a 5xx
is re-run once with a 300 s raw request to learn its real latency. Cost guard: a query whose
EXPLAIN estimate exceeds 200 GB is skipped and recorded; measuring stops after 2 TB.

## Files

| File | Step |
|---|---|
| `bootstrap.py` | Sends one valid row per stream so Pipelines creates both tables, records their schema, spec and file footers (`results/pipelines_layout.json`) |
| `load.py` | Rewrites each generated day into one Parquet file with the table's field IDs, uploads it to `<table>/data/`, commits one fast-append per month |
| `local_truth.py` | Timeline samples and JSON-getter expectations computed locally with DuckDB (`results/local_truth.json`) |
| `layout.py` | Catalog-only description of the loaded tables (`results/loaded_layout.json`) |
| `scale6.py` | `events_x6`: every `events` file referenced six times (606M rows, no extra storage). Disables compaction and snapshot expiration on that table first |
| `measure.ts` | All queries, writes `results/measurements*.json` |
| `report.py`, `findings_ko.py` | Verdict and report; `findings_ko.py` holds the hand-written interpretation |
| `sql.py` | Ad-hoc Basin SQL for debugging (`--explain` for a free EXPLAIN) |

## Dataset

`generate.py --rows 100000000 --users 1000000 --seed 1` (six months from 2026-05-01, 1%
duplicates): 101,000,000 event rows, 1,708,816 identity edges. Comparison tables:
`--rows 10000000 --users 100000 --months 1 --seed 1`, with and without
`--posthog-legacy-properties`.

**Do not drop `hapsu.events_x6` with purge**: its data files belong to `hapsu.events`.
`provision.py down` deletes the whole bucket and is safe.
