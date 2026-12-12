"""GDPR deletion queue (format v1) and the job's batch index.

Object layout under the GDPR prefix (default `hapsu-jobs/gdpr/` in the data bucket):

    queue.json                     pending requests. Written by `queue-delete-user` (C4) and
                                   by the job when it claims requests. Always conditional PUT.
    index.json                     job-owned: the open batch and every batch's request IDs.
    batches/<batch_id>/state.json  job-owned: plan and unit progress of one batch.
    batches/<batch_id>/report.json final report of one batch (no identifiers in clear).

Queue file, format v1 (see README "GDPR queue format"):

    {"format": "hapsu-gdpr-queue", "version": 1,
     "requests": [{"request_id": "...", "project_id": "...", "user_id": "...",
                   "requested_at": "2026-11-29T10:00:00Z"}]}
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from .shared_ids import is_shared_id

QUEUE_FORMAT = "hapsu-gdpr-queue"
INDEX_FORMAT = "hapsu-gdpr-index"
FORMAT_VERSION = 1

QUEUE_KEY = "queue.json"
INDEX_KEY = "index.json"

REQUEST_FIELDS = ("request_id", "project_id", "user_id", "requested_at")
MAX_REQUEST_ID_LENGTH = 128
MAX_ID_LENGTH = 200  # same cap as distinct_id at ingest (brief 6.2 common rule 4)


class QueueFormatError(ValueError):
    """The queue object is not a valid format v1 document. Nothing is claimed from it."""


@dataclass(frozen=True)
class DeleteRequest:
    request_id: str
    project_id: str
    user_id: str
    requested_at: str

    def as_dict(self) -> dict[str, str]:
        return {k: getattr(self, k) for k in REQUEST_FIELDS}


def _text(raw: dict[str, Any], key: str, max_length: int, where: str) -> str:
    value = raw.get(key)
    if not isinstance(value, str) or not value.strip():
        raise QueueFormatError(f"{where}: {key} must be a non-empty string")
    if value != value.strip():
        raise QueueFormatError(f"{where}: {key} has leading or trailing whitespace")
    if len(value) > max_length:
        raise QueueFormatError(f"{where}: {key} is longer than {max_length} characters")
    return value


def parse_request(raw: Any, where: str) -> DeleteRequest:
    if not isinstance(raw, dict):
        raise QueueFormatError(f"{where}: must be an object")
    unknown = sorted(set(raw) - set(REQUEST_FIELDS))
    if unknown:
        # A field this job does not understand might narrow or widen the deletion; refuse.
        raise QueueFormatError(f"{where}: unknown fields {unknown}")
    requested_at = _text(raw, "requested_at", 64, where)
    try:
        parsed = datetime.fromisoformat(requested_at.replace("Z", "+00:00"))
    except ValueError:
        raise QueueFormatError(f"{where}: requested_at is not ISO 8601") from None
    if parsed.tzinfo is None:
        raise QueueFormatError(f"{where}: requested_at needs a UTC offset (for example Z)")
    user_id = _text(raw, "user_id", MAX_ID_LENGTH, where)
    if is_shared_id(user_id):
        # A shared ID names many visitors, not one person (#252): erasing it would delete every
        # such visitor's events. queue-delete-user refuses it too; fail closed if one got here.
        raise QueueFormatError(
            f"{where}: user_id is an ID shared by many visitors (distinct_id_kind 'shared'), not one person"
        )
    return DeleteRequest(
        request_id=_text(raw, "request_id", MAX_REQUEST_ID_LENGTH, where),
        project_id=_text(raw, "project_id", MAX_ID_LENGTH, where),
        user_id=user_id,
        requested_at=requested_at,
    )


def parse_queue(data: bytes) -> list[DeleteRequest]:
    try:
        doc = json.loads(data)
    except (ValueError, UnicodeDecodeError) as exc:
        raise QueueFormatError(f"queue is not JSON: {type(exc).__name__}") from None
    if not isinstance(doc, dict) or doc.get("format") != QUEUE_FORMAT:
        raise QueueFormatError(f"queue format must be {QUEUE_FORMAT!r}")
    if doc.get("version") != FORMAT_VERSION:
        raise QueueFormatError(f"unsupported queue version {doc.get('version')!r}; this job reads {FORMAT_VERSION}")
    unknown = sorted(set(doc) - {"format", "version", "requests"})
    if unknown:
        raise QueueFormatError(f"queue has unknown top-level fields {unknown}")
    raw_requests = doc.get("requests")
    if not isinstance(raw_requests, list):
        raise QueueFormatError("queue requests must be a list")
    requests = [parse_request(r, f"requests[{i}]") for i, r in enumerate(raw_requests)]
    seen: set[str] = set()
    for i, r in enumerate(requests):
        if r.request_id in seen:
            raise QueueFormatError(f"requests[{i}]: duplicate request_id")
        seen.add(r.request_id)
    return requests


def render_queue(requests: list[DeleteRequest]) -> bytes:
    doc = {"format": QUEUE_FORMAT, "version": FORMAT_VERSION, "requests": [r.as_dict() for r in requests]}
    return (json.dumps(doc, ensure_ascii=False, indent=2) + "\n").encode()


@dataclass
class BatchEntry:
    batch_id: str
    status: str  # "open" | "done"
    request_ids: list[str]
    created_at: str
    finished_at: str | None = None
    carry_over: bool = False  # done, with matches left in partitions that were still open
    carried_by: str | None = None


@dataclass
class Index:
    open_batch: str | None = None
    batches: list[BatchEntry] = field(default_factory=list)

    def entry(self, batch_id: str) -> BatchEntry | None:
        return next((b for b in self.batches if b.batch_id == batch_id), None)

    def claimed_request_ids(self) -> set[str]:
        return {rid for b in self.batches for rid in b.request_ids}

    def to_bytes(self) -> bytes:
        doc = {
            "format": INDEX_FORMAT,
            "version": FORMAT_VERSION,
            "open_batch": self.open_batch,
            "batches": [b.__dict__ for b in self.batches],
        }
        return (json.dumps(doc, indent=2) + "\n").encode()

    @classmethod
    def from_bytes(cls, data: bytes) -> Index:
        doc = json.loads(data)
        if doc.get("format") != INDEX_FORMAT or doc.get("version") != FORMAT_VERSION:
            raise QueueFormatError("index.json has an unknown format or version")
        return cls(open_batch=doc.get("open_batch"), batches=[BatchEntry(**b) for b in doc.get("batches", [])])
