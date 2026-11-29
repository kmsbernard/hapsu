"""Shared helpers for the PoC 1 harness (Python side).

Reads the stack from the provision.py state file (poc/.state/<prefix>.json) and credentials
from CF_API_TOKEN / CF_ACCOUNT_ID. Never prints or writes either.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Any

POC_DIR = Path(__file__).resolve().parent
REPO_ROOT = POC_DIR.parents[1]
STATE_DIR = REPO_ROOT / "poc" / ".state"
RESULTS_DIR = POC_DIR / "results"
NAMESPACE = "hapsu"
PROJECT_ID = "hapsu-poc"  # generator default; bootstrap rows use a different project
BOOTSTRAP_PROJECT = "hapsu-p2-bootstrap"


def load_env_file() -> None:
    """Loads KEY=VALUE lines from $HAPSU_ENV_FILE (default: <repo>/.env) into os.environ
    for variables that are not already set. Values are never printed."""
    path = Path(os.getenv("HAPSU_ENV_FILE") or REPO_ROOT / ".env")
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.removeprefix("export ").split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip("'\""))


load_env_file()


def token() -> str:
    t = (os.getenv("CF_API_TOKEN") or "").strip()
    if not t:
        raise SystemExit("CF_API_TOKEN is not set (set -a; . ./.env; set +a)")
    return t


def stack_state(prefix: str | None = None) -> dict[str, Any]:
    prefix = prefix or os.getenv("HAPSU_STACK_PREFIX") or (POC_DIR / "STACK").read_text().strip()
    path = STATE_DIR / f"{prefix}.json"
    if not path.exists():
        raise SystemExit(f"no state file {path}: was the stack created in this checkout?")
    return json.loads(path.read_text())


def account_id(state: dict[str, Any]) -> str:
    return (os.getenv("CF_ACCOUNT_ID") or state["account_id"]).strip()


def catalog(state: dict[str, Any]):
    from pyiceberg.catalog.rest import RestCatalog

    return RestCatalog(
        name="hapsu_poc1",
        uri=state["catalog_uri"],
        warehouse=state["warehouse"],
        token=token(),
    )


def s3_client(state: dict[str, Any]):
    """R2 S3 client from the API token (access key = token ID, secret = SHA-256 of the token),
    the same derivation provision.py uses to abort multipart uploads."""
    import boto3
    import httpx
    from botocore.config import Config

    tok = token()
    acct = account_id(state)
    headers = {"Authorization": f"Bearer {tok}"}
    verify = httpx.get("https://api.cloudflare.com/client/v4/user/tokens/verify", headers=headers)
    if verify.status_code != 200:
        verify = httpx.get(
            f"https://api.cloudflare.com/client/v4/accounts/{acct}/tokens/verify", headers=headers
        )
    return boto3.client(
        "s3",
        endpoint_url=f"https://{acct}.r2.cloudflarestorage.com",
        aws_access_key_id=verify.json()["result"]["id"],
        aws_secret_access_key=hashlib.sha256(tok.encode()).hexdigest(),
        region_name="auto",
        config=Config(max_pool_connections=64, retries={"max_attempts": 8, "mode": "adaptive"}),
    )


def redact(text: str, state: dict[str, Any] | None = None) -> str:
    out = text.replace(token(), "<token>")
    acct = os.getenv("CF_ACCOUNT_ID") or (state or {}).get("account_id") or ""
    return out.replace(acct, "<account>") if acct else out


def write_json(name: str, data: Any) -> Path:
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    path = RESULTS_DIR / name
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False, default=str) + "\n")
    return path
