#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "boto3>=1.34.0",
#   "httpx>=0.27.0",
#   "pyiceberg[pyarrow,s3fs,pyiceberg-core]>=0.9.0",
# ]
# ///
"""Disposable Hapsu staging stack: R2 bucket + Basin Catalog + two Pipelines.

Every resource name is derived from one instance name, `hapsu-<task><random>`, and teardown
only ever touches names derived from a valid disposable name (or an old-form name whose own
state file exists in `poc/.state/`). Generalized from the Day 0 smoke runner
(day0-smoke/run_smoke.py, removed after the gate; see commit 591908d).

  provision.py preflight                     # check token permissions, create nothing
  provision.py up --task p2                  # create a stack, print its prefix
  provision.py down --prefix hapsu-p2a1b2c3  # delete that stack, including the bucket
  provision.py list                          # show hapsu-* resources left in the account
  provision.py run --task p2 -- <command...> # up, run command, always down

The token is read from CF_API_TOKEN or CLOUDFLARE_API_TOKEN and is never written to
disk or to output. `run` passes the stack to the command as HAPSU_STACK_* variables.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

REPO_ROOT = Path(__file__).resolve().parents[3]
SCHEMA_DIR = REPO_ROOT / "packages" / "schema" / "streams"
STATE_DIR = REPO_ROOT / "poc" / ".state"
WRANGLER = REPO_ROOT / "node_modules" / ".bin" / "wrangler"

# Single instance name form (issue #57 / N1, docs/designs/instance-naming.md):
# `hapsu-<label>` where `<label>` is 1-18 lowercase letters/digits, excluding reserved app names.
# Old-form `hapsu-<task>-<6 chars>` names are accepted ONLY when `poc/.state/<prefix>.json`
# exists so pre-N1 stacks (like PoC 1) can still be torn down by the tool that made them.
PREFIX_RE = re.compile(r"^hapsu-(?!(?:ingest|mcp|jobs)$)[a-z0-9]{1,18}$")
OLD_PREFIX_RE = re.compile(r"^hapsu-[a-z0-9]{1,12}-[a-z0-9]{6}$")
TASK_RE = re.compile(r"^[a-z0-9]{1,12}$")
BUCKET_MARKER_KEY = "_hapsu/instance.json"


def protected_instance_names() -> frozenset[str]:
    """Work-plan section 7, the same list as PROTECTED_INSTANCE_NAMES in instance-guard.ts."""
    text = (REPO_ROOT / "packages/cli/src/cf/instance-guard.ts").read_text(encoding="utf-8")
    match = re.search(
        r"export const PROTECTED_INSTANCE_NAMES: readonly string\[\] = \[(.*?)\];",
        text,
        re.DOTALL,
    )
    if match is None:
        raise SystemExit("protected instance list is missing from instance-guard.ts")
    names = tuple(re.findall(r'"([^"]+)"', match.group(1)))
    if not names:
        raise SystemExit("protected instance list is empty")
    return frozenset(names)


PROTECTED_INSTANCE_NAMES = protected_instance_names()


def is_allowed_prefix(prefix: str) -> bool:
    if prefix in PROTECTED_INSTANCE_NAMES:
        return False
    if PREFIX_RE.fullmatch(prefix):
        return True
    if OLD_PREFIX_RE.fullmatch(prefix) and (STATE_DIR / f"{prefix}.json").is_file():
        return True
    return False

NAMESPACE = "hapsu"
TABLES = ("events", "identity_edges")


@dataclass(frozen=True)
class Stack:
    """Names of every resource in one stack, all derived from the prefix."""

    prefix: str
    account_id: str

    def __post_init__(self) -> None:
        if self.prefix in PROTECTED_INSTANCE_NAMES:
            raise SystemExit(
                f"refusing prefix {self.prefix!r}: listed in protected account resources and must not be deleted"
            )
        if not is_allowed_prefix(self.prefix):
            raise SystemExit(
                f"refusing prefix {self.prefix!r}: expected hapsu-<label> (1-18 lowercase letters/digits, or an old-form name with its state file in poc/.state/)"
            )

    @property
    def bucket(self) -> str:
        return self.prefix

    @property
    def ident(self) -> str:
        # Pipelines names allow underscores, not hyphens.
        return self.prefix.replace("-", "_")

    def stream(self, table: str) -> str:
        return f"{self.ident}_{table}_stream"

    def sink(self, table: str) -> str:
        return f"{self.ident}_{table}_sink"

    def pipeline(self, table: str) -> str:
        return f"{self.ident}_{table}_pipeline"

    @property
    def catalog_uri(self) -> str:
        return f"https://catalog.cloudflarestorage.com/{self.account_id}/{self.bucket}"

    @property
    def warehouse(self) -> str:
        return f"{self.account_id}_{self.bucket}"

    @property
    def sql_url(self) -> str:
        return (
            "https://api.sql.cloudflarestorage.com/api/v1/accounts/"
            f"{self.account_id}/basin-sql/query/{self.bucket}"
        )

    def describe(self) -> dict[str, Any]:
        return {
            "prefix": self.prefix,
            "account_id": self.account_id,
            "bucket": self.bucket,
            "namespace": NAMESPACE,
            "tables": {t: f"{NAMESPACE}.{t}" for t in TABLES},
            "streams": {t: self.stream(t) for t in TABLES},
            "sinks": {t: self.sink(t) for t in TABLES},
            "pipelines": {t: self.pipeline(t) for t in TABLES},
            "catalog_uri": self.catalog_uri,
            "warehouse": self.warehouse,
            "sql_url": self.sql_url,
        }


class Cloudflare:
    def __init__(self) -> None:
        self.token = (os.getenv("CF_API_TOKEN") or os.getenv("CLOUDFLARE_API_TOKEN") or "").strip()
        if not self.token:
            raise SystemExit("CF_API_TOKEN (or CLOUDFLARE_API_TOKEN) is not set")
        self.http = httpx.Client(timeout=60.0)
        self.account_id = (
            os.getenv("CF_ACCOUNT_ID") or os.getenv("CLOUDFLARE_ACCOUNT_ID") or ""
        ).strip() or self._detect_account()
        self.api = f"https://api.cloudflare.com/client/v4/accounts/{self.account_id}"

    @property
    def headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"}

    def _detect_account(self) -> str:
        resp = self.http.get("https://api.cloudflare.com/client/v4/accounts", headers=self.headers)
        accounts = (resp.json().get("result") or []) if resp.status_code == 200 else []
        if len(accounts) != 1:
            raise SystemExit(
                f"cannot pick an account (HTTP {resp.status_code}, {len(accounts)} visible): set CF_ACCOUNT_ID"
            )
        return accounts[0]["id"]

    def redact(self, text: str) -> str:
        return text.replace(self.token, "<token>")

    def wrangler(self, args: list[str], timeout: int = 180) -> tuple[int, str]:
        if not WRANGLER.exists():
            raise ProvisionError("wrangler missing: run pnpm install", [])
        env = os.environ.copy()
        env.update(
            {
                "CI": "true",
                "NO_COLOR": "1",
                "WRANGLER_SEND_METRICS": "false",
                "CLOUDFLARE_ACCOUNT_ID": self.account_id,
                "CLOUDFLARE_API_TOKEN": self.token,
            }
        )
        sensitive = [self.token]
        for i, arg in enumerate(args):
            if "token" in arg.lower() or "secret" in arg.lower():
                if "=" in arg:
                    sensitive.append(arg.split("=", 1)[1])
                elif i + 1 < len(args):
                    sensitive.append(args[i + 1])

        def scrub(value: str | bytes | None) -> str:
            text = value.decode(errors="replace") if isinstance(value, bytes) else (value or "")
            for secret in sensitive:
                if secret:
                    text = text.replace(secret, "<token>")
            return text

        try:
            proc = subprocess.run(
                [str(WRANGLER), *args], cwd=str(REPO_ROOT), env=env,
                stdin=subprocess.DEVNULL, capture_output=True, text=True,
                timeout=timeout, check=False,
            )
        except (subprocess.TimeoutExpired, OSError) as exc:
            detail = scrub(str(exc))
            output = scrub(getattr(exc, "stdout", None)) + "\n" + scrub(getattr(exc, "stderr", None))
            raise ProvisionError(f"wrangler {type(exc).__name__}: {detail}", [{"out": output[-300:]}]) from None
        return proc.returncode, scrub((proc.stdout + "\n" + proc.stderr).strip())

    def list_pipeline_resources(self, kind: str) -> list[dict[str, Any]]:
        resp = self.http.get(f"{self.api}/pipelines/v1/{kind}", headers=self.headers)
        if resp.status_code != 200 or resp.json().get("success") is False:
            raise ProvisionError(f"list {kind}: HTTP {resp.status_code}", [])
        result = resp.json().get("result")
        if not isinstance(result, list):
            raise ProvisionError(f"list {kind}: malformed response", [])
        return result

    def list_buckets(self) -> list[str]:
        found: list[str] = []
        cursor = None
        seen: set[str] = set()
        while True:
            params = {"per_page": 1000, **({"cursor": cursor} if cursor else {})}
            resp = self.http.get(f"{self.api}/r2/buckets", headers=self.headers, params=params)
            if resp.status_code != 200 or resp.json().get("success") is False:
                raise ProvisionError(f"list buckets: HTTP {resp.status_code}", [])
            payload = resp.json()
            result = payload.get("result")
            buckets = result.get("buckets") if isinstance(result, dict) else result
            if not isinstance(buckets, list):
                raise ProvisionError("list buckets: malformed response", [])
            found.extend(b["name"] for b in buckets if b.get("name"))
            cursor = (payload.get("result_info") or {}).get("cursor")
            if not cursor:
                return found
            if cursor in seen:
                raise ProvisionError("list buckets: repeated cursor", [])
            seen.add(cursor)


def preflight(cf: Cloudflare) -> dict[str, Any]:
    """Read-only permission probe. Creates nothing."""
    probes = {
        "r2_buckets": (f"{cf.api}/r2/buckets", "Workers R2 Storage (Admin Read & Write)"),
        "pipelines_streams": (f"{cf.api}/pipelines/v1/streams", "Basin Pipelines (Edit)"),
    }
    checks: dict[str, Any] = {}
    missing: list[str] = []
    for name, (url, permission) in probes.items():
        status = cf.http.get(url, headers=cf.headers).status_code
        checks[name] = status
        if status != 200:
            missing.append(permission)
    return {"ok": not missing, "account_id": cf.account_id, "checks": checks, "missing_permissions": missing}


def up(cf: Cloudflare, stack: Stack, http_ingest: bool) -> dict[str, Any]:
    steps: list[dict[str, Any]] = []

    def step(name: str, args: list[str]) -> None:
        rc, out = cf.wrangler(args)
        steps.append({"step": name, "rc": rc, "out": out[-300:]})
        if rc != 0:
            raise ProvisionError(name, steps)

    step("bucket_create", ["r2", "bucket", "create", stack.bucket])
    _write_bucket_marker(cf, stack)
    steps.append({"step": "bucket_marker", "rc": 0, "out": BUCKET_MARKER_KEY})
    step("catalog_enable", ["basin", "catalog", "enable", stack.bucket])
    step(
        "compaction_enable",
        ["basin", "catalog", "compaction", "enable", stack.bucket, "--target-size", "128", "--token", cf.token],
    )
    step(
        "snapshot_expiration_enable",
        [
            "basin", "catalog", "snapshot-expiration", "enable", stack.bucket,
            "--older-than-days", "1", "--retain-last", "5", "--token", cf.token,
        ],
    )  # fmt: skip
    for table in TABLES:
        step(
            f"{table}_stream_create",
            [
                "basin", "pipelines", "streams", "create", stack.stream(table),
                "--schema-file", str(SCHEMA_DIR / f"{table}.schema.json"),
                # Workers reach streams through bindings. The public HTTP endpoint is only
                # for harnesses that write without a Worker, and it is unauthenticated.
                "--http-enabled", "true" if http_ingest else "false",
                "--http-auth", "false",
            ],
        )  # fmt: skip
        step(
            f"{table}_sink_create",
            [
                "basin", "pipelines", "sinks", "create", stack.sink(table),
                "--type", "r2-data-catalog", "--bucket", stack.bucket,
                "--namespace", NAMESPACE, "--table", table,
                "--catalog-token", cf.token, "--roll-interval", "60",
            ],
        )  # fmt: skip
        step(
            f"{table}_pipeline_create",
            [
                "basin", "pipelines", "create", stack.pipeline(table),
                "--sql", f"INSERT INTO {stack.sink(table)} SELECT * FROM {stack.stream(table)}",
            ],
        )  # fmt: skip

    info = stack.describe()
    info["http_ingest"] = http_ingest
    if http_ingest:
        endpoints = {
            item.get("name"): item.get("endpoint") or (item.get("http") or {}).get("endpoint")
            for item in cf.list_pipeline_resources("streams")
        }
        info["stream_http_urls"] = {t: endpoints.get(stack.stream(t)) for t in TABLES}
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    (STATE_DIR / f"{stack.prefix}.json").write_text(json.dumps(info, indent=2) + "\n")
    return {"ok": True, "stack": info, "steps": steps}


class ProvisionError(Exception):
    def __init__(self, failed_step: str, steps: list[dict[str, Any]]) -> None:
        super().__init__(failed_step)
        self.failed_step = failed_step
        self.steps = steps


def _delete_pipeline_resource(cf: Cloudflare, kind: str, name: str) -> dict[str, Any]:
    args = ["basin", "pipelines", "delete", name] if kind == "pipelines" else ["basin", "pipelines", kind, "delete", name]
    rc, out = cf.wrangler([*args, "--force"])
    if rc == 0:
        return {"deleted": True, "via": "wrangler"}
    for item in cf.list_pipeline_resources(kind):
        if item.get("name") == name and item.get("id"):
            status = cf.http.delete(f"{cf.api}/pipelines/v1/{kind}/{item['id']}", headers=cf.headers).status_code
            return {"deleted": status < 300, "via": "rest", "status": status}
    if not any(item.get("name") == name for item in cf.list_pipeline_resources(kind)):
        return {"deleted": True, "via": "absent"}
    return {"deleted": False, "out": out[-200:]}


def _empty_bucket(cf: Cloudflare, stack: Stack) -> dict[str, Any]:
    _validate_bucket(stack)
    from pyiceberg.catalog.rest import RestCatalog

    dropped: list[str] = []
    warnings: list[str] = []
    try:
        catalog = RestCatalog(name="hapsu_poc", uri=stack.catalog_uri, warehouse=stack.warehouse, token=cf.token)
        for table_id in catalog.list_tables(NAMESPACE):
            catalog.drop_table(table_id)
            dropped.append(".".join(table_id))
    except Exception as exc:  # the catalog may already be gone or never have had tables
        warnings.append(cf.redact(str(exc))[:200])

    deleted = 0
    saw_marker = False
    s3 = _s3_client(cf)
    # Delete every object except the bucket marker first, then delete the marker last so an
    # interrupted teardown stays resumable (docs/designs/instance-naming.md §3.3).
    token: str | None = None
    while True:
        kwargs: dict[str, Any] = {"Bucket": stack.bucket, "MaxKeys": 1000}
        if token:
            kwargs["ContinuationToken"] = token
        resp = s3.list_objects_v2(**kwargs)
        objects = resp.get("Contents", [])
        if not objects:
            break
        batch = []
        for obj in objects:
            if obj["Key"] == BUCKET_MARKER_KEY:
                saw_marker = True
            else:
                batch.append({"Key": obj["Key"]})
        if batch:
            result = s3.delete_objects(Bucket=stack.bucket, Delete={"Objects": batch, "Quiet": True})
            if result.get("Errors"):
                raise ProvisionError("S3 DeleteObjects returned per-object errors", [])
            deleted += len(batch)
        if not resp.get("IsTruncated"):
            break
        token = resp.get("NextContinuationToken")
        if not token:
            break
    if saw_marker:
        result = s3.delete_objects(
            Bucket=stack.bucket, Delete={"Objects": [{"Key": BUCKET_MARKER_KEY}], "Quiet": True}
        )
        if result.get("Errors"):
            raise ProvisionError("S3 DeleteObjects returned per-object errors", [])
        deleted += 1
    return {"dropped_tables": dropped, "deleted_objects": deleted, "warnings": warnings}


def _write_bucket_marker(cf: Cloudflare, stack: Stack) -> None:
    _validate_bucket(stack)
    s3 = _s3_client(cf)
    payload = json.dumps(
        {
            "hapsu": 1,
            "instance": stack.bucket,
            "disposable": True,
            "created_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        }
    ) + "\n"
    s3.put_object(
        Bucket=stack.bucket,
        Key=BUCKET_MARKER_KEY,
        Body=payload.encode("utf-8"),
        ContentType="application/json",
    )


def _validate_bucket(stack: Stack) -> None:
    if not is_allowed_prefix(stack.bucket):
        raise ProvisionError("refusing bucket outside hapsu-<label>", [])


def _s3_client(cf: Cloudflare) -> Any:
    import boto3

    verify = cf.http.get("https://api.cloudflare.com/client/v4/user/tokens/verify", headers=cf.headers)
    if verify.status_code != 200:
        verify = cf.http.get(f"{cf.api}/tokens/verify", headers=cf.headers)
    if verify.status_code != 200:
        raise ProvisionError(f"S3 credential verification: HTTP {verify.status_code}", [])
    return boto3.client(
        "s3", endpoint_url=f"https://{cf.account_id}.r2.cloudflarestorage.com",
        aws_access_key_id=verify.json()["result"]["id"],
        aws_secret_access_key=hashlib.sha256(cf.token.encode()).hexdigest(), region_name="auto",
    )


def _abort_multipart_uploads(cf: Cloudflare, stack: Stack) -> dict[str, Any]:
    """Abort incomplete multipart uploads, which no object listing shows.

    The catalog can leave one behind, and R2 then refuses to delete the bucket as "not empty".
    Only the S3 API can list them. R2 derives S3 credentials from an API token: the access
    key is the token ID and the secret is the SHA-256 of the token value.
    """
    _validate_bucket(stack)
    try:
        s3 = _s3_client(cf)
        aborted = 0
        while uploads := s3.list_multipart_uploads(Bucket=stack.bucket).get("Uploads", []):
            for upload in uploads:
                s3.abort_multipart_upload(Bucket=stack.bucket, Key=upload["Key"], UploadId=upload["UploadId"])
                aborted += 1
        return {"aborted": aborted}
    except Exception as exc:
        return {"aborted": 0, "warning": cf.redact(str(exc))[:200]}


def down(cf: Cloudflare, stack: Stack) -> dict[str, Any]:
    _validate_bucket(stack)
    log: dict[str, Any] = {}
    errors: list[str] = []

    def attempt(label: str, action: Any) -> Any:
        try:
            return action()
        except Exception as exc:
            errors.append(f"{label}: {cf.redact(str(exc))[:200]}")
            return None
    # Pipelines first so nothing writes while sinks, streams, and the bucket go away.
    for kind, name_of in (("pipelines", stack.pipeline), ("sinks", stack.sink), ("streams", stack.stream)):
        for table in TABLES:
            log[name_of(table)] = attempt(name_of(table), lambda: _delete_pipeline_resource(cf, kind, name_of(table)))

    buckets = attempt("list buckets", cf.list_buckets)
    if buckets is not None and stack.bucket in buckets:
        log["bucket_empty"] = attempt("empty bucket", lambda: _empty_bucket(cf, stack))
        log["catalog_disable"] = attempt("disable catalog", lambda: cf.wrangler(["basin", "catalog", "disable", stack.bucket]))
        log["multipart_abort"] = attempt("abort multipart", lambda: _abort_multipart_uploads(cf, stack))
        log["bucket_delete"] = attempt("delete bucket", lambda: cf.wrangler(["r2", "bucket", "delete", stack.bucket]))
    elif buckets is not None:
        log["bucket_delete"] = {"rc": 0, "out": "absent"}

    left = leftovers(cf, stack.prefix)
    clean = not any(left.values())
    if clean:
        (STATE_DIR / f"{stack.prefix}.json").unlink(missing_ok=True)
    return {"ok": clean, "prefix": stack.prefix, "leftovers": left, "verificationErrors": left["verificationErrors"], "warnings": errors, "log": log}


def leftovers(cf: Cloudflare, prefix: str = "hapsu-") -> dict[str, list[str]]:
    list_all = prefix == "hapsu-"
    ident = prefix.replace("-", "_")
    exact_by_kind = {
        "pipelines": {f"{ident}_{t}_pipeline" for t in TABLES},
        "sinks": {f"{ident}_{t}_sink" for t in TABLES},
        "streams": {f"{ident}_{t}_stream" for t in TABLES},
    }
    found: dict[str, list[str]] = {"verificationErrors": []}
    try:
        buckets = cf.list_buckets()
        found["buckets"] = [b for b in buckets if (b.startswith(prefix) if list_all else b == prefix)]
    except Exception as exc:
        found["verificationErrors"].append(f"buckets: {cf.redact(str(exc))[:200]}")
    for kind in ("pipelines", "sinks", "streams"):
        try:
            items = cf.list_pipeline_resources(kind)
            found[kind] = [
                item["name"]
                for item in items
                if (
                    str(item.get("name", "")).startswith(ident)
                    if list_all
                    else item.get("name") in exact_by_kind[kind]
                )
            ]
        except Exception as exc:
            found["verificationErrors"].append(f"{kind}: {cf.redact(str(exc))[:200]}")
    return found


def new_prefix(task: str) -> str:
    if not TASK_RE.match(task):
        raise SystemExit(f"--task {task!r}: use 1-12 lowercase letters or digits, for example p2")
    alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
    return f"hapsu-{task}{''.join(secrets.choice(alphabet) for _ in range(6))}"


def emit(result: dict[str, Any]) -> int:
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0 if result.get("ok", True) else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("preflight")
    sub.add_parser("list")
    for name in ("up", "run"):
        p = sub.add_parser(name)
        p.add_argument("--task", required=True, help="work plan task ID in lowercase, for example p2")
        p.add_argument("--http-ingest", action="store_true", help="enable the unauthenticated stream HTTP endpoint")
        if name == "run":
            p.add_argument("--keep", action="store_true", help="skip teardown, for debugging")
            p.add_argument("cmd", nargs=argparse.REMAINDER, help="command to run, after --")
    p_down = sub.add_parser("down")
    p_down.add_argument("--prefix", required=True)
    args = parser.parse_args()

    cf = Cloudflare()

    if args.command == "preflight":
        result = preflight(cf)
        print(json.dumps(result, indent=2))
        return 0 if result["ok"] else 2
    if args.command == "list":
        left = leftovers(cf)
        return emit({"ok": not left["verificationErrors"], "leftovers": left})
    if args.command == "down":
        return emit(down(cf, Stack(args.prefix, cf.account_id)))

    pre = preflight(cf)
    if not pre["ok"]:
        print(json.dumps(pre, indent=2))
        return 2
    stack = Stack(new_prefix(args.task), cf.account_id)
    try:
        created = up(cf, stack, args.http_ingest)
    except BaseException as err:
        # A half-built stack is useless and costs money: remove what was created.
        try:
            cleanup = down(cf, stack)
        except BaseException:
            cleanup = {"ok": False, "prefix": stack.prefix, "verificationErrors": ["rollback failed; retry down"]}
        # Unexpected exceptions can contain arbitrary argv/credentials; expose only their type.
        failed_step = cf.redact(err.failed_step) if isinstance(err, ProvisionError) else type(err).__name__
        steps = err.steps if isinstance(err, ProvisionError) else []
        emit({"ok": False, "failed_step": failed_step, "steps": steps, "teardown": cleanup})
        return 1

    if args.command == "up":
        return emit(created)

    cmd = args.cmd[1:] if args.cmd[:1] == ["--"] else args.cmd
    if not cmd:
        down(cf, stack)
        raise SystemExit("run: no command given after --")
    env = os.environ.copy()
    env.update(
        {
            "HAPSU_STACK_PREFIX": stack.prefix,
            "HAPSU_STACK_BUCKET": stack.bucket,
            "HAPSU_STACK_NAMESPACE": NAMESPACE,
            "HAPSU_STACK_CATALOG_URI": stack.catalog_uri,
            "HAPSU_STACK_WAREHOUSE": stack.warehouse,
            "HAPSU_STACK_SQL_URL": stack.sql_url,
            "HAPSU_STACK_STATE_FILE": str(STATE_DIR / f"{stack.prefix}.json"),
            "CF_ACCOUNT_ID": cf.account_id,
        }
    )
    rc = 1
    try:
        rc = subprocess.run(cmd, env=env, check=False).returncode
    except BaseException as exc:
        print(f"[provision] command failed: {type(exc).__name__}", file=sys.stderr)
    finally:
        if args.keep:
            print(f"[provision] --keep: stack {stack.prefix} left in place", file=sys.stderr)
        else:
            cleanup = down(cf, stack)
            if not cleanup["ok"]:
                print(json.dumps(cleanup, indent=2), file=sys.stderr)
                rc = rc or 1
    return rc


if __name__ == "__main__":
    sys.exit(main())
