# hapsu-cleanup container

PyIceberg jobs that the `hapsu-cleanup` Worker runs in a Cloudflare Container (brief 6.4).
Today: the weekly TTL. The GDPR batch delete (C2) will be another subcommand that reuses
`config`, `catalog`, `retry` and `report`. Wiring into Cron, Workflows and Containers is C3.

```bash
cd apps/cleanup/container
uv run --frozen pytest                      # local tests, no Cloudflare account (~2 s)
uv run --frozen hapsu-cleanup ttl --help
pnpm --filter @hapsu/cleanup test:container # same tests from the repo root
```

The Python tests are not part of `pnpm --filter @hapsu/cleanup test` (CI has no `uv`).

## TTL

`hapsu-cleanup ttl [--dry-run] [--as-of YYYY-MM-DD] [--retention-days N] [--table NAME]`

- **Rule.** `cutoff_day = as_of - retention_days` (as_of defaults to today in UTC). A
  partition is dropped when its `day(__ingest_ts)` is strictly before `cutoff_day`; the
  partition on `cutoff_day` is kept. With 365 days and as_of 2026-11-29, 2025-11-28 goes
  and 2025-11-29 stays. Since `retention_days >= 1`, only closed partitions are touched.
- **Metadata only.** The job first plans from partition values (what the dry run reports),
  then commits with PyIceberg's public predicate delete (`__ingest_ts < cutoff 00:00 UTC`),
  which picks whole files from column statistics. It refuses before committing if
  PyIceberg says a rewrite would be needed (`Table.delete` would silently rewrite instead).
  After the commit: operation must be `delete`, `added-*` must be 0, and `deleted-records`
  must equal the plan; file count and size differences are reported as
  `differences_from_plan`. The snapshot carries `hapsu.cleanup.job=ttl` and
  `hapsu.cleanup.ttl-cutoff-day`.
- **Fails loudly, commits nothing,** when a file's `__ingest_ts` bounds cross the cutoff
  (not partition-aligned), a file is not under a `day(__ingest_ts)` spec, a delete file
  sits in a partition that would be dropped (v0 tables are copy-on-write), or an expired
  file lacks the `__ingest_ts` upper bound or null count that proves it fully expired.
- **Concurrency.** Pipelines appends to today's partition are not conflicts. A lost race or
  an invalidated plan (compaction rewrote a planned file) reloads, replans and retries, up
  to `HAPSU_COMMIT_MAX_ATTEMPTS` with doubling backoff.
- **Idempotent.** A second run finds nothing older than the cutoff and reports `noop`. A
  table that does not exist yet reports `missing` (not a failure); a missing namespace fails.

Output is one JSON object on stdout: per table `status` (`dropped`, `would_drop`, `noop`,
`missing`, `error`), the partitions with files, bytes and rows, attempts, conflicts, and
the committed snapshot summary. Exit 0 ok, 1 failed, 2 configuration error. The token,
catalog URI, warehouse and account ID are replaced before printing.

## Environment

| Variable | Default | |
|---|---|---|
| `HAPSU_CATALOG_URI` | required | `https://catalog.cloudflarestorage.com/<account>/<bucket>` |
| `HAPSU_CATALOG_WAREHOUSE` | required | `<account>_<bucket>` |
| `HAPSU_CATALOG_TOKEN` | required for `rest` | Cloudflare API token with R2 Admin read/write |
| `HAPSU_CATALOG_TYPE` | `rest` | `sql` is for local tests only (needs dev dependencies) |
| `HAPSU_NAMESPACE` | `hapsu` | |
| `HAPSU_TABLES` | `events,identity_edges` | |
| `HAPSU_TTL_RETENTION_DAYS` | `365` | at least 1 |
| `HAPSU_COMMIT_MAX_ATTEMPTS` | `5` | |
| `HAPSU_COMMIT_RETRY_BACKOFF_SECONDS` | `2.0` | doubles after each conflict |

## Image

```bash
docker build --platform linux/amd64 -t hapsu-cleanup apps/cleanup/container
docker run --rm hapsu-cleanup --help
```

## Live check

Against a disposable stack only (creates and always deletes `hapsu-c1-*` resources):

```bash
uv run --env-file .env --script poc/lib/provision/provision.py run --task c1 --http-ingest -- \
  uv run --project apps/cleanup/container --frozen python apps/cleanup/container/live/verify_ttl.py
```
