"""Small object store for the GDPR queue and batch state: a local directory or an R2 bucket.

Only what the GDPR job needs: get with an ETag, put with an optional precondition
(`If-Match: <etag>` or `If-None-Match: *`), and delete. A failed precondition raises
PreconditionFailed so callers can re-read and retry (compare-and-swap).

R2 is reached through its S3 API with Signature V4. R2 derives S3 credentials from a
Cloudflare API token: the access key ID is the token's ID and the secret is the SHA-256 hex
of the token value (the same rule harness/tools/provision uses). Explicit S3 keys can be given
instead. The local store is for tests and local runs; its preconditions are checked but
not atomic across processes.

Reads also return the store's own clock: `modified_at` (when the object was last written)
and `server_now` (when the read was answered), both in epoch seconds from the same clock.
For R2 these are the `Last-Modified` and `Date` headers, so the GDPR lease judges expiry on
R2's clock and not on the clock of whichever container reads it (gdpr_lease.py).
"""

from __future__ import annotations

import hashlib
import hmac
import os
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Protocol
from urllib.parse import quote, urlparse

import requests

from hapsu_jobs.config import DEFAULT_CF_API as CF_API

EMPTY_PAYLOAD_SHA256 = hashlib.sha256(b"").hexdigest()
_S3_SCHEMES = frozenset({"s3", "s3a", "s3n"})


def is_s3_uri(uri: str) -> bool:
    return urlparse(uri).scheme.lower() in _S3_SCHEMES


class StoreError(RuntimeError):
    """The store could not be read or written."""


class PreconditionFailed(StoreError):
    """A conditional write lost: the object changed (If-Match) or already exists (If-None-Match)."""


@dataclass(frozen=True)
class StoredObject:
    data: bytes
    etag: str
    # The store's clock, epoch seconds: when the object was written and when the read was
    # answered. None when the store did not say.
    modified_at: float | None = None
    server_now: float | None = None


class ObjectStore(Protocol):
    def describe(self) -> str: ...

    def get(self, key: str) -> StoredObject | None: ...

    def put(self, key: str, data: bytes, *, if_match: str | None = None, if_none_match: bool = False) -> str: ...

    def delete(self, key: str) -> None: ...


class LocalStore:
    """Objects as files under `root`. ETag is the SHA-256 of the content. `clock` stands in
    for the server's clock (tests advance it to expire a lease)."""

    def __init__(self, root: Path, clock: Callable[[], float] = time.time) -> None:
        self.root = root
        self.clock = clock

    def describe(self) -> str:
        return f"file://{self.root}"

    def _path(self, key: str) -> Path:
        if key.startswith("/") or ".." in key.split("/"):
            raise StoreError(f"invalid key {key!r}")
        return self.root / key

    def get(self, key: str) -> StoredObject | None:
        path = self._path(key)
        try:
            data = path.read_bytes()
            modified_at = path.stat().st_mtime
        except FileNotFoundError:
            return None
        return StoredObject(data, hashlib.sha256(data).hexdigest(), modified_at, self.clock())

    def put(self, key: str, data: bytes, *, if_match: str | None = None, if_none_match: bool = False) -> str:
        current = self.get(key)
        if if_none_match and current is not None:
            raise PreconditionFailed(f"{key} already exists")
        if if_match is not None and (current is None or current.etag != if_match):
            raise PreconditionFailed(f"{key} changed since it was read")
        path = self._path(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        stamp = self.clock()
        os.utime(tmp, (stamp, stamp))
        os.replace(tmp, path)
        return hashlib.sha256(data).hexdigest()

    def delete(self, key: str) -> None:
        self._path(key).unlink(missing_ok=True)


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _hmac(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode(), hashlib.sha256).digest()


def sigv4_headers(
    *,
    method: str,
    host: str,
    path: str,
    headers: dict[str, str],
    payload_hash: str,
    access_key_id: str,
    secret_access_key: str,
    region: str,
    now: datetime,
    service: str = "s3",
) -> dict[str, str]:
    """Return `headers` plus `x-amz-date`, `x-amz-content-sha256` and `Authorization`.

    `path` must already be URI-encoded. Every header passed in is signed. No query string
    (the store only uses single-object requests).
    """
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    day = now.strftime("%Y%m%d")
    all_headers = {**{k.lower(): v.strip() for k, v in headers.items()}, "host": host}
    all_headers["x-amz-date"] = amz_date
    all_headers["x-amz-content-sha256"] = payload_hash
    signed = sorted(all_headers)
    canonical = "\n".join(
        [method, path, "", *(f"{k}:{all_headers[k]}" for k in signed), "", ";".join(signed), payload_hash]
    )
    scope = f"{day}/{region}/{service}/aws4_request"
    to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope, _sha256_hex(canonical.encode())])
    key = _hmac(_hmac(_hmac(_hmac(f"AWS4{secret_access_key}".encode(), day), region), service), "aws4_request")
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    out = {k: v for k, v in all_headers.items() if k != "host"}
    out["authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={access_key_id}/{scope}, SignedHeaders={';'.join(signed)}, Signature={signature}"
    )
    return out


@dataclass
class R2Store:
    """One R2 bucket through the S3 API. Keys are relative to `prefix`."""

    account_id: str
    bucket: str
    access_key_id: str = field(repr=False)
    secret_access_key: str = field(repr=False)
    prefix: str = ""
    timeout: float = 30.0
    session: requests.Session = field(default_factory=requests.Session, repr=False)

    @property
    def host(self) -> str:
        return f"{self.account_id}.r2.cloudflarestorage.com"

    def describe(self) -> str:
        return f"r2://{self.bucket}/{self.prefix}"

    def _request(self, method: str, key: str, data: bytes = b"", extra: dict[str, str] | None = None) -> requests.Response:
        full_key = f"{self.prefix}{key}"
        path = "/" + quote(self.bucket, safe="") + "/" + quote(full_key, safe="/-_.~")
        headers = sigv4_headers(
            method=method,
            host=self.host,
            path=path,
            headers=extra or {},
            payload_hash=_sha256_hex(data),
            access_key_id=self.access_key_id,
            secret_access_key=self.secret_access_key,
            region="auto",
            now=datetime.now(UTC),
        )
        try:
            return self.session.request(
                method, f"https://{self.host}{path}", data=data or None, headers=headers, timeout=self.timeout
            )
        except requests.RequestException as exc:
            raise StoreError(f"R2 {method} {full_key}: {type(exc).__name__}") from None

    def get(self, key: str) -> StoredObject | None:
        # Identity encoding: with Accept-Encoding: gzip R2 serves the body gzipped with a weak
        # ETag W/"<md5>", which never matches If-Match (strong comparison). Uncompressed, the
        # ETag is the strong "<md5>" (observed live 2026-11-29; R2 conditional-operations docs).
        resp = self._request("GET", key, extra={"accept-encoding": "identity"})
        if resp.status_code == 404:
            return None
        if resp.status_code != 200:
            raise StoreError(f"R2 GET {self.prefix}{key}: HTTP {resp.status_code}")
        return StoredObject(
            resp.content,
            _etag(resp.headers.get("ETag", "")),
            modified_at=_http_date(resp.headers.get("Last-Modified")),
            server_now=_http_date(resp.headers.get("Date")),
        )

    def put(self, key: str, data: bytes, *, if_match: str | None = None, if_none_match: bool = False) -> str:
        extra = {"content-type": "application/json"}
        if if_match is not None:
            extra["if-match"] = f'"{if_match}"'
        if if_none_match:
            extra["if-none-match"] = "*"
        resp = self._request("PUT", key, data, extra)
        if resp.status_code == 412:
            raise PreconditionFailed(f"{self.prefix}{key}: precondition failed")
        if resp.status_code != 200:
            raise StoreError(f"R2 PUT {self.prefix}{key}: HTTP {resp.status_code}")
        return _etag(resp.headers.get("ETag", ""))

    def delete(self, key: str) -> None:
        resp = self._request("DELETE", key)
        if resp.status_code not in (200, 204, 404):
            raise StoreError(f"R2 DELETE {self.prefix}{key}: HTTP {resp.status_code}")


def _etag(header: str) -> str:
    """The strong ETag value without quotes. R2 compares If-Match strongly, so a weak ETag
    (W/"...", sent when R2 gzips a response) can never be used for a conditional write."""
    value = header.strip()
    if value.startswith("W/"):
        raise StoreError("R2 returned a weak ETag; reads for a conditional write must send Accept-Encoding: identity")
    return value.strip('"')


def _http_date(value: str | None) -> float | None:
    """An HTTP-date header (second resolution) as epoch seconds, or None."""
    if not value:
        return None
    try:
        return parsedate_to_datetime(value).timestamp()
    except (TypeError, ValueError):
        return None


def r2_credentials_from_token(token: str, account_id: str, session: requests.Session | None = None) -> tuple[str, str]:
    """Derive R2 S3 credentials from a Cloudflare API token (token ID, SHA-256 of the value)."""
    http = session or requests.Session()
    auth = {"Authorization": f"Bearer {token}"}
    for url in (f"{CF_API}/user/tokens/verify", f"{CF_API}/accounts/{account_id}/tokens/verify"):
        try:
            resp = http.get(url, headers=auth, timeout=30)
        except requests.RequestException as exc:
            raise StoreError(f"token verify: {type(exc).__name__}") from None
        if resp.status_code == 200:
            token_id = (resp.json().get("result") or {}).get("id")
            if token_id:
                return token_id, hashlib.sha256(token.encode()).hexdigest()
    raise StoreError("cannot derive R2 credentials: the token could not be verified")


@dataclass
class S3ObjectDeleter:
    """Direct S3 HEAD/DELETE via SigV4 on a shared HTTP session.

    PyArrow's `S3FileSystem.delete_file()` unconditionally writes a 0-byte parent directory
    marker (`PUT .../<dir>/`) after deleting an object to emulate POSIX directories. Deleting
    via S3 `DELETE` directly removes only the target object and never leaves markers behind.
    """

    endpoint: str | None
    access_key_id: str = field(repr=False)
    secret_access_key: str = field(repr=False)
    region: str = "auto"
    session_token: str | None = field(default=None, repr=False)
    force_virtual_addressing: bool = False
    proxy_uri: str | None = None
    timeout: float = 30.0
    max_attempts: int = 3
    sleep: Callable[[float], None] = time.sleep
    session: requests.Session = field(default_factory=requests.Session, repr=False)

    def _target(self, uri: str) -> tuple[str, str, str]:
        parsed = urlparse(uri)
        if parsed.scheme.lower() not in _S3_SCHEMES or not parsed.netloc:
            raise StoreError(f"not an S3 URI: {uri!r}")
        bucket = parsed.netloc
        key = parsed.path.lstrip("/")
        if self.endpoint:
            ep = urlparse(self.endpoint if "://" in self.endpoint else f"https://{self.endpoint}")
            ep_base = ep.path.rstrip("/")
            if self.force_virtual_addressing:
                host = f"{bucket}.{ep.netloc}"
                url_path = f"{ep_base}/{quote(key, safe='/-_.~')}"
            else:
                host = ep.netloc
                url_path = f"{ep_base}/{quote(bucket, safe='')}/{quote(key, safe='/-_.~')}"
            return f"{ep.scheme}://{host}{url_path}", host, url_path
        host = f"{bucket}.s3.{self.region}.amazonaws.com"
        url_path = f"/{quote(key, safe='/-_.~')}"
        return f"https://{host}{url_path}", host, url_path

    def _request(self, method: str, uri: str) -> requests.Response:
        url, host, url_path = self._target(uri)
        extra = {"x-amz-security-token": self.session_token} if self.session_token else {}
        proxies = {"http": self.proxy_uri, "https": self.proxy_uri} if self.proxy_uri else None
        for attempt in range(1, self.max_attempts + 1):
            headers = sigv4_headers(
                method=method,
                host=host,
                path=url_path,
                headers=extra,
                payload_hash=EMPTY_PAYLOAD_SHA256,
                access_key_id=self.access_key_id,
                secret_access_key=self.secret_access_key,
                region=self.region,
                now=datetime.now(UTC),
            )
            try:
                resp = self.session.request(method, url, headers=headers, timeout=self.timeout, proxies=proxies)
            except requests.RequestException as exc:
                if attempt == self.max_attempts:
                    raise StoreError(f"S3 {method} {uri}: {type(exc).__name__}") from None
                self.sleep(0.2 * attempt)
                continue
            if (resp.status_code >= 500 or resp.status_code == 429) and attempt < self.max_attempts:
                self.sleep(0.2 * attempt)
                continue
            return resp
        raise AssertionError("unreachable")

    def exists(self, uri: str) -> bool:
        resp = self._request("HEAD", uri)
        if resp.status_code == 200:
            return True
        if resp.status_code == 404:
            return False
        raise StoreError(f"S3 HEAD {uri}: HTTP {resp.status_code}")

    def delete(self, uri: str) -> None:
        resp = self._request("DELETE", uri)
        if resp.status_code not in (200, 204, 404):
            raise StoreError(f"S3 DELETE {uri}: HTTP {resp.status_code}")

    def close(self) -> None:
        self.session.close()
