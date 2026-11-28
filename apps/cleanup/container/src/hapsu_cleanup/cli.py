"""Command line entry point: `hapsu-cleanup <job> [options]`.

Configuration comes from the environment (see README.md); flags override the TTL
settings for one run. One JSON object goes to stdout; exit 0 ok, 1 failed, 2 config.
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from datetime import UTC, date, datetime
from pathlib import Path
from typing import IO, Any

from hapsu_cleanup import gdpr, ttl
from hapsu_cleanup.catalog import connect
from hapsu_cleanup.config import (
    ConfigError,
    GdprConfig,
    Settings,
    gdpr_config_from_env,
    settings_from_env,
    ttl_retention_days_from_env,
)
from hapsu_cleanup.maintenance import CloudflareMaintenance, MaintenanceClient
from hapsu_cleanup.report import EXIT_CONFIG, Redactor, emit, error_text, utc_now_iso
from hapsu_cleanup.store import LocalStore, ObjectStore, R2Store, r2_credentials_from_token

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

GDPR_ENV_HELP = (
    ENV_HELP
    + """\
  HAPSU_GDPR_STORE                    file:///dir or r2://bucket/prefix (default: r2://<catalog bucket>/hapsu-cleanup/gdpr/)
  HAPSU_R2_ACCESS_KEY_ID / HAPSU_R2_SECRET_ACCESS_KEY
                                      optional S3 keys; default: derived from HAPSU_CATALOG_TOKEN
  HAPSU_MAINTENANCE_TOKEN             token for the compaction API (default: HAPSU_CATALOG_TOKEN)
  HAPSU_COMPACTION_WAIT_SECONDS       wait for a running compaction to finish, default: 900
  HAPSU_COMPACTION_POLL_SECONDS       default: 15
"""
)

GDPR_ACTIONS = ("plan", "pause", "rewrite", "commit", "finalize", "abort", "run")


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

    p_gdpr = sub.add_parser(
        "gdpr",
        help="weekly GDPR batch delete (copy-on-write, resumable units)",
        description=(
            "Delete queued users from events and identity_edges. Each action is one idempotent unit: "
            "plan -> pause -> rewrite (one per unit) -> commit (events, then identity_edges) -> finalize; "
            "abort on failure. `run` does all of them in one process."
        ),
        epilog=GDPR_ENV_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    actions = p_gdpr.add_subparsers(dest="action", required=True, metavar="ACTION")
    for name, text in (
        ("plan", "claim queued requests into a batch (or return the open batch) and list its units"),
        ("pause", "save and disable automatic compaction on the batch's tables"),
        ("rewrite", "phase 1 for one partition: write replacement files, commit nothing"),
        ("commit", "phase 2 for one table: one atomic swap of every rewritten partition"),
        ("finalize", "restore compaction, write the report, close the batch"),
        ("abort", "delete uncommitted replacement files and restore compaction"),
        ("run", "plan, pause, rewrite, commit and finalize in one process"),
    ):
        p = actions.add_parser(name, help=text, description=text, epilog=GDPR_ENV_HELP,
                               formatter_class=argparse.RawDescriptionHelpFormatter)  # fmt: skip
        if name in ("plan", "run"):
            p.add_argument("--queue-file", type=Path, help="read requests from this local queue file (not modified)")
            p.add_argument("--now", type=_parse_instant, help="plan time, ISO 8601 with offset (default: now)")
        else:
            p.add_argument("--batch", required=True, help="batch ID returned by plan")
        if name == "rewrite":
            p.add_argument("--unit", required=True, help="unit from plan, <table>/<YYYY-MM-DD>")
        if name == "commit":
            p.add_argument("--table", required=True, choices=gdpr.TABLE_ORDER)
    return parser


def _parse_instant(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected ISO 8601, got {value!r}") from None
    if parsed.tzinfo is None:
        raise argparse.ArgumentTypeError("--now needs a UTC offset (for example Z)")
    return parsed.astimezone(UTC)


def build_store(cfg: GdprConfig) -> ObjectStore:
    if cfg.store.startswith("file://"):
        return LocalStore(Path(cfg.store.removeprefix("file://")))
    bucket, _, prefix = cfg.store.removeprefix("r2://").partition("/")
    if prefix and not prefix.endswith("/"):
        prefix += "/"
    key_id, secret = cfg.r2_access_key_id, cfg.r2_secret_access_key
    if not key_id:
        key_id, secret = r2_credentials_from_token(cfg.api_token, cfg.account_id)
    return R2Store(cfg.account_id, bucket, key_id, secret, prefix=prefix)


def build_maintenance(cfg: GdprConfig) -> MaintenanceClient | None:
    if not cfg.account_id or not cfg.api_token:
        return None  # local catalog: no compaction to control; pause refuses
    return CloudflareMaintenance(
        cfg.account_id, cfg.bucket, cfg.api_token, api_base=cfg.api_base, path_prefix=cfg.maintenance_path_prefix
    )


def _identifier_redactions(ctx: gdpr.GdprContext, batch_id: str | None) -> dict[str, str]:
    """Safety net: every identifier of the batch is replaced if it ever reaches the output.
    Short values (under 6 characters) are skipped; they would mangle unrelated text."""
    if not batch_id:
        return {}
    try:
        targets = gdpr.load_batch(ctx, batch_id).targets()
    except Exception:
        return {}
    out: dict[str, str] = {}
    for t in targets:
        for value in (t.user_id, *t.anonymous_ids, *t.conflicts):
            if len(value) >= 6:
                out[value] = "<id>"
    return out


def _gdpr_action(ctx: gdpr.GdprContext, args: argparse.Namespace) -> dict[str, Any]:
    if args.action in ("plan", "run"):
        queue = args.queue_file.read_bytes() if args.queue_file else None
        fn = gdpr.plan if args.action == "plan" else gdpr.run
        return fn(ctx, queue_file=queue, now=args.now)
    if args.action == "rewrite":
        return gdpr.rewrite(ctx, args.batch, args.unit)
    if args.action == "commit":
        return gdpr.commit(ctx, args.batch, args.table)
    action: Callable[[gdpr.GdprContext, str], dict[str, Any]] = {
        "pause": gdpr.pause,
        "finalize": gdpr.finalize,
        "abort": gdpr.abort,
    }[args.action]
    return action(ctx, args.batch)


def run_gdpr(
    args: argparse.Namespace,
    env: Mapping[str, str],
    stdout: IO[str] | None,
    *,
    maintenance: MaintenanceClient | None = None,
    hooks: gdpr.Hooks | None = None,
) -> int:
    redactor = Redactor()
    started_at = utc_now_iso()
    base = {"job": "gdpr", "action": args.action}
    try:
        settings: Settings = settings_from_env(env)
        cfg = gdpr_config_from_env(env, settings.catalog)
        redactor = Redactor({**settings.catalog.redactions(), **cfg.redactions()})
    except ConfigError as exc:
        emit({**base, "ok": False, "started_at": started_at, "error": f"config: {exc}"}, redactor, stdout)
        return EXIT_CONFIG

    ctx: gdpr.GdprContext | None = None
    try:
        ctx = gdpr.GdprContext(
            catalog=connect(settings.catalog),
            settings=settings,
            store=build_store(cfg),
            maintenance=maintenance if maintenance is not None else build_maintenance(cfg),
            compaction_wait_seconds=cfg.compaction_wait_seconds,
            compaction_poll_seconds=cfg.compaction_poll_seconds,
            hooks=hooks or gdpr.Hooks(),
        )
        payload = _gdpr_action(ctx, args)
    except Exception as exc:
        payload = {**base, "ok": False, "error": error_text(exc)}
    if ctx is not None:
        batch_id = getattr(args, "batch", None) or payload.get("batch_id")
        redactor = Redactor({**settings.catalog.redactions(), **cfg.redactions(), **_identifier_redactions(ctx, batch_id)})
    payload = {**payload, "started_at": started_at, "finished_at": utc_now_iso()}
    return emit(payload, redactor, stdout)


def main(
    argv: Sequence[str] | None = None,
    env: Mapping[str, str] | None = None,
    stdout: IO[str] | None = None,
) -> int:
    args = build_parser().parse_args(argv)
    env = os.environ if env is None else env
    if args.job == "gdpr":
        return run_gdpr(args, env, stdout)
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
