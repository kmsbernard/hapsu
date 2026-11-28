"""Command line entry point: `hapsu-cleanup <job> [options]`.

Configuration comes from the environment (see README.md); flags override the TTL
settings for one run. One JSON object goes to stdout; exit 0 ok, 1 failed, 2 config.
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Mapping, Sequence
from dataclasses import replace
from datetime import date
from typing import IO

from hapsu_cleanup import ttl
from hapsu_cleanup.catalog import connect
from hapsu_cleanup.config import ConfigError, settings_from_env, ttl_retention_days_from_env
from hapsu_cleanup.report import EXIT_CONFIG, Redactor, emit, error_text, utc_now_iso

ENV_HELP = """\
environment:
  HAPSU_CATALOG_URI                   Iceberg REST catalog URI (required)
  HAPSU_CATALOG_WAREHOUSE             warehouse name (required)
  HAPSU_CATALOG_TOKEN                 catalog bearer token (required for rest; never printed)
  HAPSU_CATALOG_TYPE                  rest (default) or sql (local tests only)
  HAPSU_NAMESPACE                     default: hapsu
  HAPSU_TABLES                        comma-separated, default: events,identity_edges
  HAPSU_TTL_RETENTION_DAYS            default: 365
  HAPSU_COMMIT_MAX_ATTEMPTS           default: 5
  HAPSU_COMMIT_RETRY_BACKOFF_SECONDS  default: 2.0 (doubles per conflict)
"""


def _parse_date(value: str) -> date:
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected YYYY-MM-DD, got {value!r}") from None


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="hapsu-cleanup",
        description="Hapsu cleanup jobs for the Iceberg tables behind the Basin Catalog.",
        epilog=ENV_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="job", required=True, metavar="JOB")
    p_ttl = sub.add_parser(
        "ttl",
        help="drop day(__ingest_ts) partitions older than the retention period (metadata only)",
        description=(
            "Drop whole day(__ingest_ts) partitions whose day is before as_of - retention_days. "
            "The partition on the cutoff day is kept. No data file is rewritten."
        ),
        epilog=ENV_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p_ttl.add_argument("--dry-run", action="store_true", help="report what would be dropped; commit nothing")
    p_ttl.add_argument("--retention-days", type=int, help="override HAPSU_TTL_RETENTION_DAYS")
    p_ttl.add_argument("--as-of", type=_parse_date, help="UTC date to count from (default: today, UTC)")
    p_ttl.add_argument("--table", action="append", dest="tables", help="limit to this table (repeatable)")
    return parser


def main(
    argv: Sequence[str] | None = None,
    env: Mapping[str, str] | None = None,
    stdout: IO[str] | None = None,
) -> int:
    args = build_parser().parse_args(argv)
    env = os.environ if env is None else env
    redactor = Redactor()
    started_at = utc_now_iso()
    try:
        settings = settings_from_env(env)
        redactor = Redactor(settings.catalog.redactions())
        if args.tables:
            settings = replace(settings, tables=tuple(args.tables))
        retention_days = args.retention_days if args.retention_days is not None else ttl_retention_days_from_env(env)
        ttl.cutoff_day(date.today(), retention_days)  # validates retention_days
    except ConfigError as exc:
        emit({"job": args.job, "ok": False, "started_at": started_at, "error": f"config: {exc}"}, redactor, stdout)
        return EXIT_CONFIG

    try:
        catalog = connect(settings.catalog)
        payload = ttl.run(catalog, settings, as_of=args.as_of, retention_days=retention_days, dry_run=args.dry_run)
    except Exception as exc:
        payload = {"job": args.job, "ok": False, "error": error_text(exc)}
    payload = {**payload, "started_at": started_at, "finished_at": utc_now_iso()}
    return emit(payload, redactor, stdout)


if __name__ == "__main__":
    sys.exit(main())
