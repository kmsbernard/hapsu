"""Command line entry point: `hapsu-jobs <job> [options]`.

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
from typing import IO, TYPE_CHECKING, Any

from pyiceberg.exceptions import (
    CommitStateUnknownException,
    ServerError,
    ServiceUnavailableError,
    TooManyRequestsError,
)
from requests import RequestException

from hapsu_jobs import ttl
from hapsu_jobs.catalog import connect
from hapsu_jobs.config import (
    ConfigError,
    GdprConfig,
    ImportConfig,
    Settings,
    gdpr_config_from_env,
    import_config_from_env,
    settings_from_env,
    ttl_retention_days_from_env,
)
from hapsu_jobs.gdpr_lease import validate_owner
from hapsu_jobs.maintenance import CloudflareMaintenance, MaintenanceClient
from hapsu_jobs.report import EXIT_CONFIG, Redactor, emit, error_text, utc_now_iso
from hapsu_jobs.store import LocalStore, ObjectStore, R2Store, r2_credentials_from_token

if TYPE_CHECKING:
    from hapsu_jobs import gdpr, import_load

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
  HAPSU_GDPR_STORE                    file:///dir or r2://bucket/prefix (default: r2://<catalog bucket>/hapsu-jobs/gdpr/)
  HAPSU_R2_ACCESS_KEY_ID / HAPSU_R2_SECRET_ACCESS_KEY
                                      optional S3 keys; default: derived from HAPSU_CATALOG_TOKEN
  HAPSU_MAINTENANCE_TOKEN             token for the compaction API (default: HAPSU_CATALOG_TOKEN)
  HAPSU_COMPACTION_WAIT_SECONDS       wait for a running compaction to finish, default: 900
  HAPSU_COMPACTION_POLL_SECONDS       default: 15
  HAPSU_GDPR_LEASE_SECONDS            lease duration, renewed every third of it, default: 900
"""
)

IMPORT_ENV_HELP = (
    GDPR_ENV_HELP
    + """\
  HAPSU_IMPORT_STORE                  file:///dir or r2://bucket/prefix (default: r2://<catalog bucket>/import/staging/)
"""
)

GDPR_ACTIONS = ("plan", "pause", "rewrite", "commit", "finalize", "abort", "run", "status", "restore-compaction", "release")
GDPR_TABLE_ORDER = ("events", "identity_edges")
# Units that never take the lease and write nothing.
READ_ONLY_ACTIONS = ("status",)


def _parse_date(value: str) -> date:
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected YYYY-MM-DD, got {value!r}") from None


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="hapsu-jobs",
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
            "abort on failure. `run` does all of them in one process. Every unit that changes anything "
            "holds the GDPR lease of --owner; `plan --dry-run` and `status` only read."
        ),
        epilog=GDPR_ENV_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    actions = p_gdpr.add_subparsers(dest="action", required=True, metavar="ACTION")
    for name, text in (
        ("plan", "take the lease, claim queued requests into a batch (or return the open batch) and list its "
                 "units; puts back compaction an abandoned batch left disabled. --dry-run only reports"),
        ("pause", "save and disable automatic compaction on the batch's tables"),
        ("rewrite", "phase 1 for one partition: write replacement files, commit nothing"),
        ("commit", "phase 2 for one table: one atomic swap of every rewritten partition"),
        ("finalize", "restore compaction, write the report, close the batch, release the lease"),
        ("abort", "delete uncommitted replacement files, restore compaction, release the lease"),
        ("run", "plan, pause, rewrite, commit and finalize in one process"),
        ("status", "read-only: open batch, lease, compaction now versus saved, queue, carry-over"),
        ("restore-compaction", "take the lease and put back compaction an abandoned batch left disabled"),
        ("release", "give up this owner's lease"),
    ):  # fmt: skip
        p = actions.add_parser(name, help=text, description=text, epilog=GDPR_ENV_HELP,
                               formatter_class=argparse.RawDescriptionHelpFormatter)  # fmt: skip
        if name in ("plan", "run"):
            p.add_argument("--queue-file", type=Path, help="read requests from this local queue file (not modified)")
            p.add_argument("--now", type=_parse_instant, help="plan time, ISO 8601 with offset (default: now)")
        elif name == "status":
            p.add_argument("--now", type=_parse_instant, help="time to judge carry-over by (default: now)")
        elif name not in ("restore-compaction", "release"):
            p.add_argument("--batch", required=True, help="batch ID returned by plan")
        if name == "plan":
            p.add_argument("--dry-run", action="store_true",
                           help="report what plan would do; take no lease, write nothing")  # fmt: skip
        if name not in READ_ONLY_ACTIONS:
            p.add_argument("--owner", type=_parse_owner,
                           help="lease owner: the Workflow instance ID (default: a one-off ID for this process). "
                                "Every unit of one run must pass the same owner")  # fmt: skip
        if name == "abort":
            p.add_argument("--rollback", action="store_true",
                           help="a run's own rollback: abort only while --owner still holds the lease")  # fmt: skip
        if name == "rewrite":
            p.add_argument("--unit", required=True, help="unit from plan, <table>/<YYYY-MM-DD>")
        if name == "commit":
            p.add_argument("--table", required=True, choices=GDPR_TABLE_ORDER)

    p_imp = sub.add_parser(
        "import",
        help="load staged historical NDJSON chunks into closed Iceberg partitions",
        description=(
            "Read normalized chunks under import/staging/<run_id>/, write Parquet with Iceberg field IDs "
            "and column statistics, and fast-append to closed day partitions of events and "
            "identity_edges under the shared GDPR/import lease."
        ),
        epilog=IMPORT_ENV_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    imp_actions = p_imp.add_subparsers(dest="action", required=True, metavar="ACTION")
    for name, text in (
        ("plan", "take the shared lease, validate manifest days, and list days with uncommitted chunks"),
        ("load", "load one closed day partition across events and identity_edges"),
        ("finalize", "clean up the staging manifest and release the shared lease"),
        ("release", "release this owner's import lease (rollback)"),
    ):
        p = imp_actions.add_parser(
            name,
            help=text,
            description=text,
            epilog=IMPORT_ENV_HELP,
            formatter_class=argparse.RawDescriptionHelpFormatter,
        )
        p.add_argument("--owner", type=_parse_owner, help="lease owner (Workflow instance ID)")
        if name != "release":
            p.add_argument("--run-id", required=True, help="import run ID under the import/ prefix")
        if name in ("plan", "load"):
            p.add_argument("--retention-days", type=int, help="override HAPSU_TTL_RETENTION_DAYS")
            p.add_argument("--now", type=_parse_instant, help="reference time, ISO 8601 with offset (default: now)")
        if name == "plan":
            p.add_argument("--dry-run", action="store_true", help="validate and report without taking the lease")
            p.add_argument(
                "--keep-lease-on-noop",
                action="store_true",
                help="keep the shared lease when plan reports noop so finalize can delete staged objects",
            )
        if name == "load":
            p.add_argument("--day", required=True, type=_parse_date, help="UTC day partition to load, YYYY-MM-DD")
            p.add_argument("--keep-chunks", action="store_true", help="do not delete staging chunk objects after commit")
        if name == "finalize":
            p.add_argument("--keep-manifest", action="store_true", help="do not delete manifest.json after finalize")
    return parser


def _parse_owner(value: str) -> str:
    try:
        return validate_owner(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from None


def _parse_instant(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected ISO 8601, got {value!r}") from None
    if parsed.tzinfo is None:
        raise argparse.ArgumentTypeError("--now needs a UTC offset (for example Z)")
    return parsed.astimezone(UTC)


def build_store_from_uri(
    store_uri: str,
    cfg: GdprConfig,
    *,
    r2_creds: tuple[str, str] | None = None,
) -> ObjectStore:
    if store_uri.startswith("file://"):
        return LocalStore(Path(store_uri.removeprefix("file://")))
    bucket, _, prefix = store_uri.removeprefix("r2://").partition("/")
    if prefix and not prefix.endswith("/"):
        prefix += "/"
    key_id, secret = r2_creds if r2_creds is not None else (cfg.r2_access_key_id, cfg.r2_secret_access_key)
    if not key_id:
        key_id, secret = r2_credentials_from_token(cfg.api_token, cfg.account_id)
    return R2Store(cfg.account_id, bucket, key_id, secret, prefix=prefix)


def build_store(cfg: GdprConfig, *, r2_creds: tuple[str, str] | None = None) -> ObjectStore:
    return build_store_from_uri(cfg.store, cfg, r2_creds=r2_creds)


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
    from hapsu_jobs import gdpr

    targets = ctx.cached_targets(batch_id)
    if targets is None:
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
    from hapsu_jobs import gdpr

    if args.action in ("plan", "run"):
        queue = args.queue_file.read_bytes() if args.queue_file else None
        if args.action == "plan" and args.dry_run:
            return gdpr.preview(ctx, queue_file=queue, now=args.now)
        fn = gdpr.plan if args.action == "plan" else gdpr.run
        return fn(ctx, queue_file=queue, now=args.now)
    if args.action == "status":
        return gdpr.status(ctx, now=args.now)
    if args.action == "restore-compaction":
        return gdpr.restore_compaction_unit(ctx)
    if args.action == "release":
        return gdpr.release(ctx)
    if args.action == "abort":
        return gdpr.abort(ctx, args.batch, rollback=args.rollback)
    if args.action == "rewrite":
        return gdpr.rewrite(ctx, args.batch, args.unit)
    if args.action == "commit":
        return gdpr.commit(ctx, args.batch, args.table)
    action: Callable[[gdpr.GdprContext, str], dict[str, Any]] = {
        "pause": gdpr.pause,
        "finalize": gdpr.finalize,
    }[args.action]
    return action(ctx, args.batch)


def _error_fields(exc: Exception) -> dict[str, Any]:
    """Machine-readable fields of a failure, beside the human-readable `error`."""
    from hapsu_jobs import gdpr

    return gdpr.error_fields(exc)


def _ttl_error_fields(exc: Exception) -> dict[str, Any]:
    """Classify TTL top-level errors without importing the GDPR / PyArrow modules."""
    if isinstance(exc, CommitStateUnknownException):
        return {"error_code": "commit_unknown"}
    if isinstance(exc, (RequestException, OSError, ServerError, ServiceUnavailableError, TooManyRequestsError)):
        return {"error_code": "transient"}
    return {"error_code": "terminal"}


def run_gdpr(
    args: argparse.Namespace,
    env: Mapping[str, str],
    stdout: IO[str] | None,
    *,
    maintenance: MaintenanceClient | None = None,
    hooks: gdpr.Hooks | None = None,
) -> int:
    from hapsu_jobs import gdpr

    redactor = Redactor()
    started_at = utc_now_iso()
    base = {"job": "gdpr", "action": args.action}
    try:
        settings: Settings = settings_from_env(env)
        cfg = gdpr_config_from_env(env, settings.catalog)
        redactor = Redactor({**settings.catalog.redactions(), **cfg.redactions()})
    except ConfigError as exc:
        emit({**base, "ok": False, "started_at": started_at, "error": f"config: {exc}", "error_code": "terminal"}, redactor, stdout)
        return EXIT_CONFIG

    ctx: gdpr.GdprContext | None = None
    try:
        store = build_store(cfg)
        r2_creds = (store.access_key_id, store.secret_access_key) if isinstance(store, R2Store) else None
        ctx = gdpr.GdprContext(
            catalog=connect(settings.catalog),
            settings=settings,
            store=store,
            maintenance=maintenance if maintenance is not None else build_maintenance(cfg),
            compaction_wait_seconds=cfg.compaction_wait_seconds,
            compaction_poll_seconds=cfg.compaction_poll_seconds,
            hooks=hooks or gdpr.Hooks(),
            lease_seconds=cfg.lease_seconds,
        )
        if getattr(args, "owner", None):
            ctx.owner = args.owner
        if args.action not in READ_ONLY_ACTIONS and not getattr(args, "dry_run", False):
            # Separate HTTP session for the heartbeat thread, reusing the credentials already derived.
            ctx.lease_store = build_store(cfg, r2_creds=r2_creds)
        payload = _gdpr_action(ctx, args)
    except Exception as exc:
        payload = {**base, "ok": False, "error": error_text(exc), **_error_fields(exc)}
    if ctx is not None:
        batch_id = getattr(args, "batch", None) or payload.get("batch_id")
        redactor = Redactor({**settings.catalog.redactions(), **cfg.redactions(), **_identifier_redactions(ctx, batch_id)})
    payload = {**payload, "started_at": started_at, "finished_at": utc_now_iso()}
    return emit(payload, redactor, stdout)


def run_import(
    args: argparse.Namespace,
    env: Mapping[str, str],
    stdout: IO[str] | None,
    *,
    hooks: import_load.ImportHooks | None = None,
) -> int:
    from hapsu_jobs import import_load

    redactor = Redactor()
    started_at = utc_now_iso()
    base = {"job": "import", "action": args.action}
    try:
        settings: Settings = settings_from_env(env)
        cfg: ImportConfig = import_config_from_env(env, settings.catalog)
        redactor = Redactor({**settings.catalog.redactions(), **cfg.redactions()})
        retention_days = (
            args.retention_days
            if getattr(args, "retention_days", None) is not None
            else ttl_retention_days_from_env(env)
        )
        ttl.cutoff_day(date.today(), retention_days)
    except ConfigError as exc:
        emit(
            {**base, "ok": False, "started_at": started_at, "error": f"config: {exc}", "error_code": "terminal"},
            redactor,
            stdout,
        )
        return EXIT_CONFIG

    try:
        lease_store = build_store(cfg.gdpr)
        r2_creds = (
            (lease_store.access_key_id, lease_store.secret_access_key)
            if isinstance(lease_store, R2Store)
            else None
        )
        import_store = build_store_from_uri(cfg.import_store, cfg.gdpr, r2_creds=r2_creds)
        heartbeat_store = build_store(cfg.gdpr, r2_creds=r2_creds)
        ctx = import_load.ImportContext(
            catalog=connect(settings.catalog),
            settings=settings,
            import_store=import_store,
            lease_store=lease_store,
            heartbeat_store=heartbeat_store,
            lease_seconds=cfg.gdpr.lease_seconds,
            hooks=hooks or import_load.ImportHooks(),
        )
        if getattr(args, "owner", None):
            ctx.owner = args.owner
        if args.action == "plan":
            payload = import_load.plan(
                ctx,
                args.run_id,
                now=args.now,
                retention_days=retention_days,
                dry_run=args.dry_run,
                keep_lease_on_noop=args.keep_lease_on_noop,
            )
        elif args.action == "load":
            payload = import_load.load_day(
                ctx,
                args.run_id,
                args.day,
                now=args.now,
                retention_days=retention_days,
                delete_chunks=not args.keep_chunks,
            )
        elif args.action == "finalize":
            payload = import_load.finalize(
                ctx,
                args.run_id,
                delete_manifest=not args.keep_manifest,
            )
        else:
            payload = import_load.release(ctx)
    except Exception as exc:
        payload = {**base, "ok": False, "error": error_text(exc), **import_load.error_fields(exc)}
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
    if args.job == "import":
        return run_import(args, env, stdout)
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
        emit({"job": args.job, "ok": False, "started_at": started_at, "error": f"config: {exc}", "error_code": "terminal"}, redactor, stdout)
        return EXIT_CONFIG

    try:
        catalog = connect(settings.catalog)
        catalog_factory = (lambda: connect(settings.catalog)) if settings.catalog.kind == "rest" else None
        payload = ttl.run(
            catalog,
            settings,
            as_of=args.as_of,
            retention_days=retention_days,
            dry_run=args.dry_run,
            catalog_factory=catalog_factory,
        )
    except Exception as exc:
        payload = {"job": args.job, "ok": False, "error": error_text(exc), **_ttl_error_fields(exc)}
    payload = {**payload, "started_at": started_at, "finished_at": utc_now_iso()}
    return emit(payload, redactor, stdout)


if __name__ == "__main__":
    sys.exit(main())
