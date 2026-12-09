"""Bounded retry around an Iceberg commit. Shared by every job.

Basin Pipelines commits to today's partition about every two minutes, so a job's commit
can lose the race for the table head. PyIceberg already retries a lost race internally by
replaying the same change on the new head; when that replay is no longer valid (for
example automatic compaction rewrote a file the delete had selected) it raises
ValidationException. Either way the job must reload the table, plan again, and retry.
Each attempt therefore receives a fresh attempt number and is expected to reload.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Generic, TypeVar

from pyiceberg.exceptions import CommitFailedException, ValidationException

T = TypeVar("T")

RETRYABLE = (CommitFailedException, ValidationException)


@dataclass
class RetryOutcome(Generic[T]):
    value: T
    attempts: int
    conflicts: list[str] = field(default_factory=list)


class CommitRetriesExhausted(RuntimeError):
    def __init__(self, attempts: int, conflicts: list[str]) -> None:
        super().__init__(f"commit still conflicting after {attempts} attempts: {conflicts[-1] if conflicts else ''}")
        self.attempts = attempts
        self.conflicts = conflicts


def with_commit_retries(
    attempt: Callable[[int], T],
    *,
    max_attempts: int,
    backoff_seconds: float,
    sleep: Callable[[float], None] = time.sleep,
) -> RetryOutcome[T]:
    """Run `attempt(n)` for n = 1.. until it returns, retrying only commit conflicts.

    Any other exception propagates at once: retrying cannot fix a planning error.
    The wait doubles after each conflict, starting at `backoff_seconds`.
    """
    conflicts: list[str] = []
    for n in range(1, max_attempts + 1):
        try:
            return RetryOutcome(value=attempt(n), attempts=n, conflicts=conflicts)
        except RETRYABLE as exc:
            conflicts.append(f"{type(exc).__name__}: {exc}"[:500])
            if n == max_attempts:
                raise CommitRetriesExhausted(n, conflicts) from exc
            sleep(backoff_seconds * (2 ** (n - 1)))
    raise AssertionError("unreachable")  # max_attempts >= 1 is enforced by config
