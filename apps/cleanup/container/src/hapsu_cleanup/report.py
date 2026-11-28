"""Machine-readable job output. Shared by every job.

Every job prints exactly one JSON object on stdout and exits 0 when `ok` is true,
1 when the job ran and failed, and 2 when it could not start (configuration).
Secrets and account identifiers are replaced before anything is printed.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import IO, Any

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_CONFIG = 2


class Redactor:
    def __init__(self, replacements: Mapping[str, str] | None = None) -> None:
        # Longest first, so a URI is replaced whole before the account ID inside it.
        self._pairs = sorted(((k, v) for k, v in (replacements or {}).items() if k), key=lambda p: -len(p[0]))

    def text(self, value: str) -> str:
        for secret, placeholder in self._pairs:
            value = value.replace(secret, placeholder)
        return value

    def scrub(self, value: Any) -> Any:
        if isinstance(value, str):
            return self.text(value)
        if isinstance(value, Mapping):
            return {self.text(str(k)): self.scrub(v) for k, v in value.items()}
        if isinstance(value, list | tuple):
            return [self.scrub(v) for v in value]
        return value


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds")


def emit(payload: Mapping[str, Any], redactor: Redactor, stream: IO[str] | None = None) -> int:
    """Print `payload` as one JSON line and return the exit code it implies."""
    out = stream if stream is not None else sys.stdout
    out.write(json.dumps(redactor.scrub(payload), ensure_ascii=False, default=str) + "\n")
    out.flush()
    return EXIT_OK if payload.get("ok") else EXIT_FAILED


def error_text(exc: BaseException) -> str:
    return f"{type(exc).__name__}: {exc}"
