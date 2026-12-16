"""Import load job: read normalized NDJSON chunks from R2 `import/`, write Parquet with Iceberg
field IDs and column statistics, and fast-append to closed day partitions of `events` and
`identity_edges` (brief 6.9, work plan X2).

Safety properties:
- Mutual exclusion: every mutating action holds the shared lease (`hapsu-jobs/gdpr/lease.json`,
  `kind="import"`), fenced before every catalog commit RPC (including PyIceberg internal retries)
  via `_ImportFencedCatalog`.
- Transport-safe commit: any non-conflict exception raised inside `commit_table` is converted to
  `CommitStateUnknownException` so a lost response never deletes a committed Parquet file.
- Zero orphans on write/reject: deterministic file path per `(table, day, scoped chunk set)` +
  `try/except` cleanup on write errors and definite commit rejections (`CommitRetriesExhausted`).
- Durable idempotency: scoped chunk IDs (`<source>:<project_id>:<chunk_id>`) are recorded in both
  the Iceberg snapshot summary (`hapsu.jobs.import-chunks`) and a durable ledger
  (`import-ledger/<table>/<YYYY-MM-DD>.json` in the jobs store) so repeat runs add 0 rows even
  after 1-day snapshot expiration. That whole-chunk skip is the fast path; a chunk that still has
  to load drops every row whose `event_id` the project already stores on that day and table
  (`_stored_event_ids`), so a re-export whose chunks changed appends only new IDs (#306, #310).
"""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import re
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from pyiceberg.catalog import Catalog
from pyiceberg.exceptions import (
    CommitFailedException,
    CommitStateUnknownException,
    NoSuchNamespaceError,
    NoSuchTableError,
    ServerError,
    ServiceUnavailableError,
    TooManyRequestsError,
    ValidationException,
)
from pyiceberg.io.pyarrow import parquet_file_to_data_file, schema_to_pyarrow
from pyiceberg.manifest import DataFile
from pyiceberg.table import Table
from pyiceberg.table.snapshots import Snapshot, ancestors_of
from pyiceberg.transforms import DayTransform
from requests import RequestException

from hapsu_jobs.config import DEFAULT_TTL_RETENTION_DAYS, Settings
from hapsu_jobs.gdpr_iceberg import (
    WRITE_ROW_GROUP_MAX_BYTES,
    WRITE_ROW_GROUP_ROWS,
    eligible_through,
    iter_file_batches,
    live_files_by_day,
)
from hapsu_jobs.gdpr_lease import Lease, LeaseError, LeaseHeld, LeaseLost, read_lease, validate_owner
from hapsu_jobs.gdpr_queue import INDEX_KEY, Index, QueueFormatError
from hapsu_jobs.gdpr_state import EDGES, EPOCH, EVENTS, PARTITION_SOURCE, SNAPSHOT_JOB
from hapsu_jobs.report import utc_now_iso
from hapsu_jobs.retry import CommitRetriesExhausted, with_commit_retries
from hapsu_jobs.store import ObjectStore, PreconditionFailed, StoreError
from hapsu_jobs.ttl import cutoff_day

MANIFEST_FORMAT = "hapsu-import-manifest"
MANIFEST_VERSION = 1
LEDGER_FORMAT = "hapsu-import-ledger"
LEDGER_VERSION = 1
IMPORT_TABLES = (EVENTS, EDGES)
JSON_COLUMNS = frozenset({"properties", "traits", "context"})

SNAPSHOT_IMPORT_RUN = "hapsu.jobs.import-run"
SNAPSHOT_IMPORT_DAY = "hapsu.jobs.import-day"
SNAPSHOT_IMPORT_CHUNKS = "hapsu.jobs.import-chunks"

RUN_ID_PATTERN = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$")
CHUNK_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
SCOPE_TOKEN_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_GZIP_MAGIC = b"\x1f\x8b"
MAX_CHUNK_BYTES = 256 * 1024 * 1024  # 256 MiB safety bound per staged chunk object
MAX_FUTURE_NOW_SKEW = timedelta(minutes=5)
LEDGER_WRITE_ATTEMPTS = 4


class ImportLoadError(RuntimeError):
    """Permanent failure in the import load job (invalid manifest, day out of bounds, bad data)."""


class GdprBatchOpenError(ImportLoadError):
    """An open GDPR deletion batch exists; history import must not commit alongside it."""

    def __init__(self, batch_id: str, phase: str | None = None) -> None:
        self.batch_id = batch_id
        self.phase = phase
        detail = f" (phase={phase})" if phase else ""
        super().__init__(
            f"GDPR deletion batch {batch_id}{detail} is still open; "
            "resume and finalize it before running history import"
        )


@dataclass(frozen=True)
class ChunkRef:
    chunk_id: str
    scoped_id: str
    key: str
    rows: int


@dataclass(frozen=True)
class ImportManifest:
    run_id: str
    source: str
    project_id: str
    days: dict[date, dict[str, tuple[ChunkRef, ...]]]


@dataclass
class ImportHooks:
    """Test seams for fault injection during commit."""

    before_commit: Callable[[str, int, Table], None] | None = None


@dataclass
class ImportContext:
    catalog: Catalog
    settings: Settings
    import_store: ObjectStore
    lease_store: ObjectStore
    owner: str = field(default_factory=lambda: f"local-{uuid.uuid4().hex[:12]}")
    lease_seconds: float = 900.0
    hooks: ImportHooks = field(default_factory=ImportHooks)
    heartbeat_store: ObjectStore | None = None
    wall_clock: Callable[[], datetime] = field(default=lambda: datetime.now(UTC))
    _lease: Lease | None = field(default=None, init=False, repr=False)

    def acquire_lease(self, mode: str) -> Lease:
        store = self.heartbeat_store or self.lease_store
        lease = Lease(store, self.owner, kind="import", ttl_seconds=self.lease_seconds)
        lease.acquire(mode)
        lease.start_heartbeat()
        self._lease = lease
        return lease

    def stop_lease(self, *, release: bool = False) -> bool:
        lease, self._lease = self._lease, None
        if lease is None:
            return False
        if release:
            return lease.release()
        lease.stop_heartbeat()
        return True

    def check_lease(self) -> None:
        if self._lease is None:
            raise LeaseLost("a mutating import step ran without the import lease")
        self._lease.check()

    def fence_lease(self) -> None:
        if self._lease is None:
            raise LeaseLost("a mutating import step ran without the import lease")
        self._lease.fence()


def validate_run_id(run_id: str) -> str:
    if not RUN_ID_PATTERN.match(run_id or "") or ".." in run_id:
        raise ImportLoadError(f"invalid import run_id {run_id!r}")
    return run_id


def manifest_key(run_id: str) -> str:
    return f"{validate_run_id(run_id)}/manifest.json"


def ledger_key(table_name: str, day: date) -> str:
    return f"import-ledger/{table_name}/{day.isoformat()}.json"


def scoped_chunk_id(source: str, project_id: str, chunk_id: str) -> str:
    return f"{source}:{project_id}:{chunk_id}"


def _validate_chunk_key(key: str, run_id: str) -> str:
    if not isinstance(key, str) or not key or key.startswith("/") or ".." in key.split("/"):
        raise ImportLoadError(f"invalid chunk key {key!r}")
    if not key.startswith(f"{run_id}/"):
        raise ImportLoadError(f"chunk key {key!r} must stay under run prefix '{run_id}/'")
    return key


def _validate_chunk_id(chunk_id: str) -> str:
    if not isinstance(chunk_id, str) or not CHUNK_ID_PATTERN.match(chunk_id):
        raise ImportLoadError(f"invalid chunk_id {chunk_id!r}")
    return chunk_id


def _validate_scope_token(value: Any, name: str) -> str:
    if not isinstance(value, str) or not SCOPE_TOKEN_PATTERN.match(value):
        raise ImportLoadError(f"manifest {name!r} must match {SCOPE_TOKEN_PATTERN.pattern}")
    return value


def load_manifest(store: ObjectStore, run_id: str) -> ImportManifest:
    key = manifest_key(run_id)
    obj = store.get(key)
    if obj is None:
        raise ImportLoadError(f"import manifest not found: {key}")
    try:
        raw = json.loads(obj.data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise ImportLoadError(f"import manifest {key} is not valid JSON: {exc}") from None
    if not isinstance(raw, dict):
        raise ImportLoadError(f"import manifest {key} must be a JSON object")
    if raw.get("format") != MANIFEST_FORMAT or raw.get("version") != MANIFEST_VERSION:
        raise ImportLoadError(
            f"unsupported import manifest format/version: {raw.get('format')!r} v{raw.get('version')!r}"
        )
    if raw.get("run_id") != run_id:
        raise ImportLoadError(f"manifest run_id {raw.get('run_id')!r} does not match requested {run_id!r}")
    source = _validate_scope_token(raw.get("source") or "posthog", "source")
    project_id = _validate_scope_token(raw.get("project_id"), "project_id")
    raw_days = raw.get("days")
    if not isinstance(raw_days, dict):
        raise ImportLoadError("manifest 'days' must be an object mapping YYYY-MM-DD to table chunks")

    parsed_days: dict[date, dict[str, tuple[ChunkRef, ...]]] = {}
    seen_ids: dict[str, set[str]] = {EVENTS: set(), EDGES: set()}
    for day_str in sorted(raw_days):
        try:
            day = date.fromisoformat(day_str)
        except (TypeError, ValueError):
            raise ImportLoadError(f"invalid manifest day {day_str!r}: expected YYYY-MM-DD") from None
        entry = raw_days[day_str]
        if not isinstance(entry, dict):
            raise ImportLoadError(f"manifest days[{day_str!r}] must be an object")
        unknown_tables = set(entry) - set(IMPORT_TABLES)
        if unknown_tables:
            raise ImportLoadError(f"manifest days[{day_str!r}] has unknown tables: {sorted(unknown_tables)}")
        per_table: dict[str, tuple[ChunkRef, ...]] = {}
        for table in IMPORT_TABLES:
            raw_chunks = entry.get(table, [])
            if not isinstance(raw_chunks, list):
                raise ImportLoadError(f"manifest days[{day_str!r}][{table!r}] must be a list")
            refs: list[ChunkRef] = []
            for item in raw_chunks:
                if not isinstance(item, dict):
                    raise ImportLoadError(f"chunk entry in {day_str}/{table} must be an object")
                cid = _validate_chunk_id(item.get("chunk_id", ""))
                if cid in seen_ids[table]:
                    raise ImportLoadError(f"duplicate chunk_id {cid!r} in manifest for table {table}")
                seen_ids[table].add(cid)
                ckey = _validate_chunk_key(item.get("key", ""), run_id)
                rows = item.get("rows", 0)
                if not isinstance(rows, int) or isinstance(rows, bool) or rows < 0:
                    raise ImportLoadError(f"chunk {cid!r} rows must be a non-negative integer")
                refs.append(
                    ChunkRef(
                        chunk_id=cid,
                        scoped_id=scoped_chunk_id(source, project_id, cid),
                        key=ckey,
                        rows=rows,
                    )
                )
            if refs:
                per_table[table] = tuple(refs)
        if per_table:
            parsed_days[day] = per_table
    return ImportManifest(run_id=run_id, source=source, project_id=project_id, days=parsed_days)


def resolve_reference_now(now: datetime | None, wall_clock: Callable[[], datetime]) -> datetime:
    actual = wall_clock().astimezone(UTC)
    if now is None:
        return actual
    utc_now = now.astimezone(UTC)
    if utc_now > actual + MAX_FUTURE_NOW_SKEW:
        raise ImportLoadError("reference time 'now' must not be in the future")
    return utc_now


def allowed_day_window(now: datetime, retention_days: int) -> tuple[date, date]:
    """Closed retention window `[earliest, latest]` (inclusive, UTC dates).

    - `earliest`: `cutoff_day(now.date(), retention_days)` (same lower bound as `ttl.py`).
    - `latest`: `eligible_through(now)` = `(now - 48h).date() - 1 day` (same closed line as `gdpr`).
    """
    utc_now = now.astimezone(UTC)
    return cutoff_day(utc_now.date(), retention_days), eligible_through(utc_now)


def validate_import_day(day: date, now: datetime, retention_days: int) -> None:
    earliest, latest = allowed_day_window(now, retention_days)
    if day < earliest:
        raise ImportLoadError(
            f"day {day.isoformat()} is outside the {retention_days}-day retention window "
            f"(earliest allowed: {earliest.isoformat()})"
        )
    if day > latest:
        raise ImportLoadError(
            f"day {day.isoformat()} is not yet a closed partition "
            f"(latest closed day: {latest.isoformat()}, UTC day ended >= 48h ago)"
        )


def _snapshot_chunk_ids(table: Table) -> set[str]:
    """Chunk IDs recorded in snapshot summaries reachable from the current snapshot."""
    snap = table.current_snapshot()
    if snap is None:
        return set()
    ids: set[str] = set()
    for ancestor in ancestors_of(snap, table.metadata):
        if ancestor.summary is None:
            continue
        raw = ancestor.summary.additional_properties.get(SNAPSHOT_IMPORT_CHUNKS)
        if not raw:
            continue
        for token in raw.split(","):
            cid = token.strip()
            if cid:
                ids.add(cid)
    return ids


def _read_ledger(store: ObjectStore, table_name: str, day: date) -> tuple[set[str], str | None]:
    key = ledger_key(table_name, day)
    obj = store.get(key)
    if obj is None:
        return set(), None
    try:
        doc = json.loads(obj.data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise ImportLoadError(f"import ledger {key} is not valid JSON: {exc}") from None
    if not isinstance(doc, dict) or doc.get("format") != LEDGER_FORMAT or doc.get("version") != LEDGER_VERSION:
        raise ImportLoadError(f"import ledger {key} has an unknown format/version")
    chunks = doc.get("chunks")
    if not isinstance(chunks, list) or not all(isinstance(c, str) for c in chunks):
        raise ImportLoadError(f"import ledger {key} has invalid chunks list")
    return set(chunks), obj.etag


def _record_ledger(ctx: ImportContext, table_name: str, day: date, new_ids: tuple[str, ...]) -> None:
    """Persist committed chunk IDs in the durable ledger so repeat runs survive 1d snapshot expiry."""
    key = ledger_key(table_name, day)
    for _ in range(LEDGER_WRITE_ATTEMPTS):
        ctx.check_lease()
        existing, etag = _read_ledger(ctx.lease_store, table_name, day)
        merged = sorted(existing | set(new_ids))
        if existing == set(merged) and etag is not None:
            return
        payload = (
            json.dumps(
                {
                    "format": LEDGER_FORMAT,
                    "version": LEDGER_VERSION,
                    "table": table_name,
                    "day": day.isoformat(),
                    "chunks": merged,
                    "updated_at": utc_now_iso(),
                },
                indent=2,
            )
            + "\n"
        ).encode("utf-8")
        try:
            if etag is None:
                ctx.lease_store.put(key, payload, if_none_match=True)
            else:
                ctx.lease_store.put(key, payload, if_match=etag)
            return
        except PreconditionFailed:
            continue
    raise StoreError(f"import ledger {key} kept changing while recording committed chunks")


def committed_chunk_ids(
    table: Table,
    lease_store: ObjectStore,
    table_name: str,
    day: date,
) -> set[str]:
    """Union of snapshot-summary chunk IDs and durable ledger chunk IDs for `(table, day)`."""
    ledger_ids, _ = _read_ledger(lease_store, table_name, day)
    return _snapshot_chunk_ids(table) | ledger_ids


def _day_position(table: Table) -> tuple[int, int]:
    """Return `(partition_field_position, __ingest_ts_field_id)` or refuse if not day-partitioned."""
    source = table.schema().find_field(PARTITION_SOURCE)
    spec = table.metadata.spec()
    for pos, pf in enumerate(spec.fields):
        if pf.source_id == source.field_id and isinstance(pf.transform, DayTransform):
            return pos, source.field_id
    raise ImportLoadError(f"{table.name()} is not partitioned by day({PARTITION_SOURCE})")


def _load_table(ctx: ImportContext, table_name: str) -> Table:
    try:
        return ctx.catalog.load_table((ctx.settings.namespace, table_name))
    except (NoSuchNamespaceError, NoSuchTableError) as exc:
        raise ImportLoadError(f"table {ctx.settings.namespace}.{table_name} does not exist: {exc}") from None


def _live_paths_for_day(table: Table, day: date) -> set[str]:
    by_day = live_files_by_day(table)
    return {df.file_path for df in by_day.get(day, ())}


def _stored_event_ids(table: Table, files: list[DataFile], project_id: str) -> set[str]:
    """`event_id`s of `project_id` already stored in `files` (one day of `events` or `identity_edges`).

    The import's row key on both tables: `deriveIdentityEdge` emits at most one edge per source
    event, so an edge's `event_id` names it. Reads only the two key columns, one batch at a time.
    """
    ids: set[str] = set()
    for data_file in files:
        for batch in iter_file_batches(table, data_file, selected_fields=("project_id", "event_id")):
            mask = pc.equal(batch.column("project_id"), project_id)
            ids.update(batch.column("event_id").filter(mask).to_pylist())
    return ids


def _deterministic_data_path(table: Table, table_name: str, day: date, scoped_ids: tuple[str, ...]) -> str:
    digest = hashlib.sha256(f"{table_name}\0{day.isoformat()}\0{','.join(sorted(scoped_ids))}".encode()).hexdigest()[:24]
    return f"{table.location().rstrip('/')}/data/hapsu-import-{day.isoformat()}-{digest}.parquet"


def _parse_iso_timestamp(value: Any, *, field_name: str, tz_aware: bool) -> datetime:
    if not isinstance(value, str) or not value:
        raise ImportLoadError(f"column {field_name!r} must be a non-empty ISO 8601 timestamp string")
    text = value.replace("Z", "+00:00") if value.endswith("Z") else value
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        raise ImportLoadError(f"column {field_name!r} is not a valid ISO 8601 timestamp") from None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    else:
        dt = dt.astimezone(UTC)
    return dt if tz_aware else dt.replace(tzinfo=None)


def _iter_chunk_rows(data: bytes, chunk_id: str):
    if len(data) > MAX_CHUNK_BYTES:
        raise ImportLoadError(f"chunk {chunk_id} exceeds maximum size ({len(data)} > {MAX_CHUNK_BYTES} bytes)")
    stream: io.IOBase = gzip.GzipFile(fileobj=io.BytesIO(data)) if data.startswith(_GZIP_MAGIC) else io.BytesIO(data)
    read_bytes = 0
    with stream:
        for line_no, raw_line in enumerate(stream, start=1):
            read_bytes += len(raw_line)
            if read_bytes > MAX_CHUNK_BYTES:
                raise ImportLoadError(f"chunk {chunk_id} decompressed size exceeds {MAX_CHUNK_BYTES} bytes")
            line = raw_line.strip()
            if not line:
                continue
            try:
                row = json.loads(line.decode("utf-8"))
            except (UnicodeDecodeError, ValueError) as exc:
                raise ImportLoadError(f"chunk {chunk_id} line {line_no}: invalid JSON: {exc}") from None
            if not isinstance(row, dict):
                raise ImportLoadError(f"chunk {chunk_id} line {line_no}: expected JSON object")
            yield row, len(raw_line)


def _check_row_day(row: dict[str, Any], day: date) -> None:
    """The partition-day and `__ingest_ts = received_at` checks of `_records_to_arrow`, for a row
    that is about to be dropped as already stored (so a misplaced row is refused, never dropped)."""
    ingest = _parse_iso_timestamp(row.get(PARTITION_SOURCE), field_name=PARTITION_SOURCE, tz_aware=True)
    received = _parse_iso_timestamp(row.get("received_at"), field_name="received_at", tz_aware=True)
    if ingest.date() != day:
        raise ImportLoadError(f"row {PARTITION_SOURCE} falls outside partition day {day.isoformat()}")
    if ingest != received:
        raise ImportLoadError(f"imported row violates brief 6.9 invariant: {PARTITION_SOURCE} must equal received_at")


def _records_to_arrow(
    rows: list[dict[str, Any]],
    arrow_schema: pa.Schema,
    day: date,
    *,
    expected_project_id: str | None = None,
) -> pa.Table:
    day_start = datetime(day.year, day.month, day.day, tzinfo=UTC)
    day_end = day_start + timedelta(days=1)
    schema_names = set(arrow_schema.names)
    cols: dict[str, list[Any]] = {f.name: [] for f in arrow_schema}

    for row in rows:
        unknown = set(row) - schema_names
        if unknown:
            raise ImportLoadError(f"row contains unknown column(s): {sorted(unknown)}")
        if expected_project_id is not None and row.get("project_id") != expected_project_id:
            raise ImportLoadError(
                f"row project_id {row.get('project_id')!r} does not match manifest project_id {expected_project_id!r}"
            )
        ingest_dt_utc: datetime | None = None
        received_dt_utc: datetime | None = None

        for f in arrow_schema:
            name = f.name
            val = row.get(name)
            if val is None:
                if not f.nullable:
                    raise ImportLoadError(f"required column {name!r} is missing or null")
                cols[name].append(None)
                continue
            t = f.type
            if pa.types.is_timestamp(t):
                dt = _parse_iso_timestamp(val, field_name=name, tz_aware=t.tz is not None)
                dt_utc = dt if dt.tzinfo is not None else dt.replace(tzinfo=UTC)
                if name == PARTITION_SOURCE:
                    if not (day_start <= dt_utc < day_end):
                        raise ImportLoadError(
                            f"row {PARTITION_SOURCE} falls outside partition day {day.isoformat()}"
                        )
                    ingest_dt_utc = dt_utc
                elif name == "received_at":
                    received_dt_utc = dt_utc
                cols[name].append(dt)
            elif pa.types.is_string(t) or pa.types.is_large_string(t):
                if name in JSON_COLUMNS:
                    if isinstance(val, str):
                        cols[name].append(val)
                    elif isinstance(val, (dict, list)):
                        cols[name].append(json.dumps(val, separators=(",", ":"), ensure_ascii=False))
                    else:
                        raise ImportLoadError(
                            f"JSON column {name!r} expected object, array, or JSON string, got {type(val).__name__}"
                        )
                else:
                    if not isinstance(val, str):
                        raise ImportLoadError(f"string column {name!r} expected str, got {type(val).__name__}")
                    cols[name].append(val)
            elif pa.types.is_integer(t):
                if isinstance(val, bool) or not isinstance(val, int):
                    raise ImportLoadError(f"column {name!r} expected integer, got {type(val).__name__}")
                cols[name].append(val)
            elif pa.types.is_floating(t):
                if isinstance(val, bool) or not isinstance(val, (int, float)):
                    raise ImportLoadError(f"column {name!r} expected float, got {type(val).__name__}")
                cols[name].append(float(val))
            elif pa.types.is_boolean(t):
                if not isinstance(val, bool):
                    raise ImportLoadError(f"column {name!r} expected bool, got {type(val).__name__}")
                cols[name].append(val)
            else:
                raise ImportLoadError(f"unsupported Iceberg column type for {name!r}: {t}")

        if ingest_dt_utc is not None and received_dt_utc is not None and ingest_dt_utc != received_dt_utc:
            raise ImportLoadError(
                f"imported row violates brief 6.9 invariant: {PARTITION_SOURCE} must equal received_at"
            )

    arrays = {f.name: pa.array(cols[f.name], type=f.type) for f in arrow_schema}
    return pa.table(arrays, schema=arrow_schema)


def _write_day_parquet(
    ctx: ImportContext,
    table: Table,
    chunks: tuple[ChunkRef, ...],
    day: date,
    path: str,
    *,
    expected_project_id: str | None = None,
    stored_ids: set[str] | frozenset[str] = frozenset(),
) -> tuple[DataFile | None, int, int]:
    """Stream chunks into one Parquet file with Iceberg field IDs and verified column stats.

    Rows whose `event_id` is in `stored_ids` are dropped. Returns `(data_file, written, dropped)`;
    `data_file` is None (and no file is left) when every row was dropped. Any error during writing
    or post-write verification deletes `path` so no partial file is left behind in `<table>/data/`.
    """
    day_pos, ingest_field_id = _day_position(table)
    expected_ordinal = (day - EPOCH).days
    arrow_schema = schema_to_pyarrow(table.schema())

    written_rows = 0
    dropped_rows = 0
    buf: list[dict[str, Any]] = []
    buf_bytes = 0

    def flush(writer: pq.ParquetWriter) -> None:
        nonlocal written_rows, buf_bytes
        if not buf:
            return
        ctx.check_lease()
        pa_tbl = _records_to_arrow(buf, arrow_schema, day, expected_project_id=expected_project_id)
        buf.clear()
        buf_bytes = 0
        written_rows += pa_tbl.num_rows
        writer.write_table(pa_tbl)
        del pa_tbl
        pa.default_memory_pool().release_unused()

    try:
        with table.io.new_output(path).create(overwrite=True) as stream:
            with pq.ParquetWriter(
                stream,
                arrow_schema,
                compression="zstd",
                use_dictionary=True,
                write_statistics=True,
            ) as writer:
                for ref in chunks:
                    ctx.check_lease()
                    obj = ctx.import_store.get(ref.key)
                    if obj is None:
                        raise ImportLoadError(
                            f"chunk object missing in import store: {ref.key} (chunk_id={ref.chunk_id})"
                        )
                    chunk_rows = 0
                    for row, line_bytes in _iter_chunk_rows(obj.data, ref.chunk_id):
                        chunk_rows += 1
                        # A row of another project falls through to validation, which refuses it.
                        if row.get("event_id") in stored_ids and row.get("project_id") == expected_project_id:
                            _check_row_day(row, day)
                            dropped_rows += 1
                            continue
                        buf.append(row)
                        buf_bytes += line_bytes
                        if len(buf) >= WRITE_ROW_GROUP_ROWS or buf_bytes >= WRITE_ROW_GROUP_MAX_BYTES:
                            flush(writer)
                    if ref.rows and chunk_rows != ref.rows:
                        raise ImportLoadError(
                            f"chunk {ref.chunk_id} row count mismatch: manifest says {ref.rows}, file has {chunk_rows}"
                        )
                flush(writer)

        if written_rows == 0 and dropped_rows > 0:
            _safe_delete(table, path)
            return None, 0, dropped_rows
        if written_rows == 0:
            raise ImportLoadError(f"chunks for {table.name()}/{day.isoformat()} contained 0 rows")

        data_file = parquet_file_to_data_file(table.io, table.metadata, path)
        if data_file.record_count != written_rows:
            raise ImportLoadError(
                f"written Parquet row count {data_file.record_count} != expected {written_rows}"
            )
        if data_file.partition[day_pos] != expected_ordinal:
            raise ImportLoadError(
                f"written Parquet partition ordinal {data_file.partition[day_pos]} != expected {expected_ordinal} ({day.isoformat()})"
            )
        lower = data_file.lower_bounds or {}
        upper = data_file.upper_bounds or {}
        nulls = data_file.null_value_counts or {}
        if ingest_field_id not in lower or ingest_field_id not in upper or nulls.get(ingest_field_id) != 0:
            raise ImportLoadError(
                f"written Parquet lacks required {PARTITION_SOURCE} column statistics (TTL would refuse it)"
            )
        return data_file, written_rows, dropped_rows
    except Exception:
        _safe_delete(table, path)
        raise


def _safe_delete(table: Table, path: str) -> None:
    try:
        table.io.delete(path)
    except Exception:  # noqa: BLE001 - best-effort orphan cleanup
        pass


class _ImportFencedCatalog:
    """Fences the shared lease before every `commit_table` RPC (including PyIceberg's internal
    retries) and turns any non-conflict commit failure into `CommitStateUnknownException` so a
    lost response never triggers orphan deletion of a committed Parquet file."""

    def __init__(
        self,
        inner: Catalog,
        ctx: ImportContext,
        table_name: str,
        attempt_no: int,
        tbl: Table,
    ) -> None:
        self._inner = inner
        self._ctx = ctx
        self._table_name = table_name
        self._attempt_no = attempt_no
        self._tbl = tbl

    def commit_table(self, *args: Any, **kwargs: Any) -> Any:
        self._ctx.fence_lease()
        if self._ctx.hooks.before_commit is not None:
            self._ctx.hooks.before_commit(self._table_name, self._attempt_no, self._tbl)
        self._ctx.fence_lease()
        try:
            return self._inner.commit_table(*args, **kwargs)
        except (CommitFailedException, ValidationException):
            raise
        except Exception as exc:
            # Transport failures (ConnectionError, timeouts, 503) can hide a server-side success.
            raise CommitStateUnknownException(str(exc)) from exc

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


def _commit_fast_append(
    ctx: ImportContext,
    table_name: str,
    data_file: DataFile,
    *,
    run_id: str,
    day: date,
    scoped_ids: tuple[str, ...],
) -> tuple[Snapshot | None, int, bool, Table]:
    """Fast-append `data_file` with per-attempt table reload, idempotency re-check, and fenced RPCs.

    Returns `(snapshot_or_None, attempts, already_committed, latest_table)`.
    """
    props = {
        SNAPSHOT_JOB: "import",
        SNAPSHOT_IMPORT_RUN: run_id,
        SNAPSHOT_IMPORT_DAY: day.isoformat(),
        SNAPSHOT_IMPORT_CHUNKS: ",".join(scoped_ids),
    }

    def attempt(n: int) -> tuple[Snapshot | None, bool, Table]:
        ctx.check_lease()
        # Reload on EVERY attempt (including attempt 1 after Parquet write) so another commit
        # that landed while Parquet was being written is detected before appending.
        tbl = _load_table(ctx, table_name)
        already = committed_chunk_ids(tbl, ctx.lease_store, table_name, day)
        if set(scoped_ids).issubset(already):
            return tbl.current_snapshot(), True, tbl
        orig_catalog = tbl.catalog
        tbl.catalog = _ImportFencedCatalog(orig_catalog, ctx, table_name, n, tbl)  # type: ignore[assignment]
        try:
            tx = tbl.transaction()
            producer = tx.update_snapshot(snapshot_properties=props).fast_append()
            producer.append_data_file(data_file)
            producer.commit()
            committed = tx.commit_transaction()
            snap = committed.metadata.snapshot_by_id(producer.snapshot_id)
            return snap, False, committed
        finally:
            tbl.catalog = orig_catalog

    outcome = with_commit_retries(
        attempt,
        max_attempts=ctx.settings.commit_max_attempts,
        backoff_seconds=ctx.settings.commit_retry_backoff_seconds,
    )
    snap, already_landed, latest_tbl = outcome.value
    return snap, outcome.attempts, already_landed, latest_tbl


def _delete_staging_keys(
    store: ObjectStore,
    keys: list[str],
    *,
    raise_on_error: bool = False,
) -> int:
    deleted = 0
    for key in keys:
        try:
            store.delete(key)
            deleted += 1
        except StoreError:
            if raise_on_error:
                raise
    return deleted


def _open_gdpr_batch(store: ObjectStore) -> tuple[str | None, str | None]:
    """Return `(open_batch_id, phase)` from GDPR's `index.json` (and `state.json` if present),
    or `(None, None)` when no GDPR batch is open. Fails closed if `index.json` is unreadable."""
    obj = store.get(INDEX_KEY)
    if obj is None:
        return None, None
    try:
        index = Index.from_bytes(obj.data)
    except (ValueError, UnicodeDecodeError, TypeError, QueueFormatError) as exc:
        raise ImportLoadError(
            f"cannot verify GDPR batch state because {INDEX_KEY} is unreadable: {exc}"
        ) from None
    if index.open_batch is None:
        return None, None
    if not isinstance(index.open_batch, str) or not index.open_batch.strip():
        raise ImportLoadError(f"cannot verify GDPR batch state because {INDEX_KEY} has invalid open_batch")
    phase: str | None = None
    state_obj = store.get(f"batches/{index.open_batch}/state.json")
    if state_obj is not None:
        try:
            state = json.loads(state_obj.data.decode("utf-8"))
            if isinstance(state, dict) and isinstance(state.get("phase"), str):
                phase = state["phase"]
        except (ValueError, UnicodeDecodeError):
            phase = None
    return index.open_batch, phase


def _raise_if_other_live_lease(ctx: ImportContext) -> None:
    lease_info = read_lease(ctx.heartbeat_store or ctx.lease_store)
    if lease_info is not None and lease_info.live() and (
        lease_info.owner != ctx.owner or lease_info.kind != "import"
    ):
        raise LeaseHeld(
            f"another {lease_info.kind} run ({lease_info.owner}) holds the lease; refusing to run beside it",
            lease_info.summary(),
        )


def _check_no_open_gdpr_batch(store: ObjectStore) -> None:
    open_batch, phase = _open_gdpr_batch(store)
    if open_batch is not None:
        raise GdprBatchOpenError(open_batch, phase)


def plan(
    ctx: ImportContext,
    run_id: str,
    *,
    now: datetime | None = None,
    retention_days: int = DEFAULT_TTL_RETENTION_DAYS,
    dry_run: bool = False,
    keep_lease_on_noop: bool = False,
) -> dict[str, Any]:
    """Validate manifest days against `[cutoff_day, eligible_through(now)]`, skip committed chunks
    (checked in both snapshot summaries and durable ledgers), refuse while an open GDPR deletion
    batch exists, and acquire the shared lease."""
    validate_run_id(run_id)
    validate_owner(ctx.owner)
    plan_now = resolve_reference_now(now, ctx.wall_clock)
    earliest, latest = allowed_day_window(plan_now, retention_days)

    dry_run_open_batch: str | None = None
    dry_run_open_phase: str | None = None
    if dry_run:
        dry_run_open_batch, dry_run_open_phase = _open_gdpr_batch(ctx.lease_store)
    else:
        # Check open batch before acquiring so an abandoned/claimed batch never has its lease
        # overwritten (preserving rollback ownership). Whenever an open batch is observed, check
        # live lease ownership AFTER reading index.json so a concurrent active GDPR claim is
        # always classified as `lease_busy` (letting ImportWorkflow wait per brief §6.9), and
        # re-read index.json once if the lease is not live in case GDPR finalized in between.
        open_batch, open_phase = _open_gdpr_batch(ctx.lease_store)
        if open_batch is not None:
            _raise_if_other_live_lease(ctx)
            open_batch, open_phase = _open_gdpr_batch(ctx.lease_store)
            if open_batch is not None:
                _raise_if_other_live_lease(ctx)
                raise GdprBatchOpenError(open_batch, open_phase)
        ctx.acquire_lease("start")
    try:
        if not dry_run:
            # Double-check under the acquired lease to close any TOCTOU window where a GDPR run
            # claimed and released between the pre-check and lease acquisition.
            _check_no_open_gdpr_batch(ctx.lease_store)
        manifest = load_manifest(ctx.import_store, run_id)
        for day in manifest.days:
            validate_import_day(day, plan_now, retention_days)

        tables_by_name: dict[str, Table] = {}
        snap_ids_by_table: dict[str, set[str]] = {}
        for table_name in IMPORT_TABLES:
            tbl = _load_table(ctx, table_name)
            _day_position(tbl)
            tables_by_name[table_name] = tbl
            snap_ids_by_table[table_name] = _snapshot_chunk_ids(tbl)

        pending_days: list[str] = []
        pending_chunks = 0
        skipped_chunks = 0
        for day, per_table in sorted(manifest.days.items()):
            day_has_work = False
            for table_name, refs in per_table.items():
                ledger_ids, _ = _read_ledger(ctx.lease_store, table_name, day)
                snap_ids = snap_ids_by_table[table_name]
                known = snap_ids | ledger_ids
                # Backfill snapshot-only chunk IDs into the durable ledger while holding the lease
                # so a prior failed ledger write does not disappear when the 1-day snapshot expires.
                if not dry_run:
                    missing_in_ledger = tuple(
                        ref.scoped_id
                        for ref in refs
                        if ref.scoped_id in snap_ids and ref.scoped_id not in ledger_ids
                    )
                    if missing_in_ledger:
                        _record_ledger(ctx, table_name, day, missing_in_ledger)
                for ref in refs:
                    if ref.scoped_id in known:
                        skipped_chunks += 1
                    else:
                        pending_chunks += 1
                        day_has_work = True
            if day_has_work:
                pending_days.append(day.isoformat())

        status = "noop" if not pending_days else "planned"
        if not dry_run and status == "noop" and not keep_lease_on_noop:
            ctx.stop_lease(release=True)
        else:
            ctx.stop_lease(release=False)

        out: dict[str, Any] = {
            "job": "import",
            "action": "plan",
            "ok": True,
            "dry_run": dry_run,
            "status": status,
            "run_id": run_id,
            "owner": ctx.owner,
            "source": manifest.source,
            "project_id": manifest.project_id,
            "window": {"earliest_day": earliest.isoformat(), "latest_closed_day": latest.isoformat()},
            "days": pending_days,
            "day_count": len(pending_days),
            "pending_chunks": pending_chunks,
            "skipped_chunks": skipped_chunks,
        }
        if dry_run:
            out["refused_by_open_batch"] = dry_run_open_batch is not None
            if dry_run_open_batch is not None:
                out["open_gdpr_batch"] = dry_run_open_batch
                if dry_run_open_phase is not None:
                    out["open_gdpr_batch_phase"] = dry_run_open_phase
        return out
    except Exception:
        if not dry_run:
            ctx.stop_lease(release=True)
        raise


def load_day(
    ctx: ImportContext,
    run_id: str,
    day: date,
    *,
    now: datetime | None = None,
    retention_days: int = DEFAULT_TTL_RETENTION_DAYS,
    delete_chunks: bool = True,
) -> dict[str, Any]:
    """Load one closed UTC day partition across `events` and `identity_edges`."""
    validate_run_id(run_id)
    validate_owner(ctx.owner)
    run_now = resolve_reference_now(now, ctx.wall_clock)
    validate_import_day(day, run_now, retention_days)

    ctx.acquire_lease("continue")
    try:
        _check_no_open_gdpr_batch(ctx.lease_store)
        manifest = load_manifest(ctx.import_store, run_id)
        day_tables = manifest.days.get(day)
        if not day_tables:
            raise ImportLoadError(f"manifest {run_id} has no chunks for day {day.isoformat()}")

        results: list[dict[str, Any]] = []
        total_rows = 0
        total_skipped = 0
        for table_name in IMPORT_TABLES:
            refs = day_tables.get(table_name)
            if not refs:
                continue
            t0 = time.monotonic()
            tbl = _load_table(ctx, table_name)
            already = committed_chunk_ids(tbl, ctx.lease_store, table_name, day)
            todo = tuple(r for r in refs if r.scoped_id not in already)
            skipped_refs = [r for r in refs if r.scoped_id in already]
            skipped = len(skipped_refs)
            total_skipped += skipped
            if not todo:
                # Ensure ledger reflects snapshot-only commits and clean up any leftover staging chunks.
                _record_ledger(ctx, table_name, day, tuple(r.scoped_id for r in skipped_refs))
                deleted_staging = (
                    _delete_staging_keys(ctx.import_store, [r.key for r in skipped_refs]) if delete_chunks else 0
                )
                results.append(
                    {
                        "table": f"{ctx.settings.namespace}.{table_name}",
                        "status": "skipped",
                        "rows": 0,
                        "committed_chunks": 0,
                        "skipped_chunks": skipped,
                        "deleted_staging_chunks": deleted_staging,
                    }
                )
                continue

            scoped_ids = tuple(r.scoped_id for r in todo)
            data_path = _deterministic_data_path(tbl, table_name, day, scoped_ids)
            day_files = live_files_by_day(tbl).get(day, [])
            if data_path in {df.file_path for df in day_files}:
                # Deterministic path for this exact (table, day, scoped_ids) set is already live
                # in the table (e.g. snapshot expired before ledger backfill): backfill and skip.
                _record_ledger(ctx, table_name, day, scoped_ids)
                deleted_staging = (
                    _delete_staging_keys(ctx.import_store, [r.key for r in refs]) if delete_chunks else 0
                )
                results.append(
                    {
                        "table": f"{ctx.settings.namespace}.{table_name}",
                        "status": "already_committed",
                        "rows": 0,
                        "committed_chunks": len(todo),
                        "skipped_chunks": skipped,
                        "deleted_staging_chunks": deleted_staging,
                        "snapshot_id": tbl.current_snapshot().snapshot_id if tbl.current_snapshot() else None,
                    }
                )
                continue
            data_file, written_rows, dropped_rows = _write_day_parquet(
                ctx,
                tbl,
                todo,
                day,
                data_path,
                expected_project_id=manifest.project_id,
                stored_ids=_stored_event_ids(tbl, day_files, manifest.project_id),
            )
            if data_file is None:
                # Every staged row is already stored: nothing to append, but the chunks are done.
                _record_ledger(ctx, table_name, day, scoped_ids)
                deleted_staging = (
                    _delete_staging_keys(ctx.import_store, [r.key for r in refs]) if delete_chunks else 0
                )
                results.append(
                    {
                        "table": f"{ctx.settings.namespace}.{table_name}",
                        "status": "already_stored",
                        "rows": 0,
                        "dropped_rows": dropped_rows,
                        "committed_chunks": len(todo),
                        "skipped_chunks": skipped,
                        "deleted_staging_chunks": deleted_staging,
                    }
                )
                continue
            try:
                snap, attempts, already_landed, latest_tbl = _commit_fast_append(
                    ctx,
                    table_name,
                    data_file,
                    run_id=run_id,
                    day=day,
                    scoped_ids=scoped_ids,
                )
            except CommitRetriesExhausted:
                # Definite rejection on every attempt: safe to delete the unreferenced Parquet file.
                _safe_delete(tbl, data_path)
                raise
            except LeaseError:
                # Lease failed before commit_table was called (if it failed after, _ImportFencedCatalog
                # raised CommitStateUnknownException). Only delete if not live on the table.
                fresh = _load_table(ctx, table_name)
                if data_path not in _live_paths_for_day(fresh, day):
                    _safe_delete(fresh, data_path)
                raise
            except CommitStateUnknownException:
                # Commit may have landed; never delete the Parquet file while outcome is unknown.
                raise

            if already_landed:
                # Only delete if `data_path` is NOT referenced by the live snapshot.
                if data_path not in _live_paths_for_day(latest_tbl, day):
                    _safe_delete(latest_tbl, data_path)

            _record_ledger(ctx, table_name, day, scoped_ids)

            deleted_staging = (
                _delete_staging_keys(ctx.import_store, [r.key for r in refs]) if delete_chunks else 0
            )
            total_rows += 0 if already_landed else written_rows
            results.append(
                {
                    "table": f"{ctx.settings.namespace}.{table_name}",
                    "status": "already_committed" if already_landed else "committed",
                    "rows": 0 if already_landed else written_rows,
                    "dropped_rows": dropped_rows,
                    "bytes": data_file.file_size_in_bytes,
                    "committed_chunks": len(todo),
                    "skipped_chunks": skipped,
                    "deleted_staging_chunks": deleted_staging,
                    "snapshot_id": snap.snapshot_id if snap else None,
                    "attempts": attempts,
                    "duration_ms": round((time.monotonic() - t0) * 1000, 1),
                }
            )

        return {
            "job": "import",
            "action": "load",
            "ok": True,
            "status": "loaded",
            "run_id": run_id,
            "day": day.isoformat(),
            "owner": ctx.owner,
            "rows": total_rows,
            "skipped_chunks": total_skipped,
            "tables": results,
        }
    finally:
        ctx.stop_lease(release=False)


def finalize(
    ctx: ImportContext,
    run_id: str,
    *,
    delete_manifest: bool = True,
) -> dict[str, Any]:
    """Delete any remaining staged chunks + manifest (if requested) and release the shared lease."""
    validate_run_id(run_id)
    validate_owner(ctx.owner)
    mkey = manifest_key(run_id)
    try:
        ctx.acquire_lease("continue")
    except LeaseLost:
        # Idempotent retry after a previous finalize already deleted the manifest and released the lease.
        if delete_manifest and ctx.import_store.get(mkey) is None:
            return {
                "job": "import",
                "action": "finalize",
                "ok": True,
                "status": "already_finalized",
                "run_id": run_id,
                "owner": ctx.owner,
                "deleted_staging_chunks": 0,
                "deleted_manifest": False,
                "lease_released": False,
            }
        raise

    deleted_chunks = 0
    deleted_manifest = False
    try:
        if delete_manifest:
            try:
                manifest = load_manifest(ctx.import_store, run_id)
            except ImportLoadError:
                manifest = None
            if manifest is not None:
                keys = [
                    ref.key
                    for per_table in manifest.days.values()
                    for refs in per_table.values()
                    for ref in refs
                ]
                # Fail transiently on any chunk delete error so the manifest stays intact for retry.
                deleted_chunks = _delete_staging_keys(ctx.import_store, keys, raise_on_error=True)
            ctx.import_store.delete(mkey)
            deleted_manifest = True
    except Exception:
        # Keep the lease held on retryable finalize errors; Workflow rollback releases on terminal exit.
        ctx.stop_lease(release=False)
        raise

    released = ctx.stop_lease(release=True)
    return {
        "job": "import",
        "action": "finalize",
        "ok": True,
        "status": "finalized",
        "run_id": run_id,
        "owner": ctx.owner,
        "deleted_staging_chunks": deleted_chunks,
        "deleted_manifest": deleted_manifest,
        "lease_released": released,
    }


def release(ctx: ImportContext) -> dict[str, Any]:
    """Release the shared import lease if owned by `ctx.owner` (Workflow failure rollback)."""
    validate_owner(ctx.owner)
    try:
        ctx.acquire_lease("continue")
    except LeaseLost as exc:
        return {
            "job": "import",
            "action": "release",
            "ok": True,
            "status": "not_owner",
            "owner": ctx.owner,
            "detail": str(exc),
        }
    released = ctx.stop_lease(release=True)
    return {
        "job": "import",
        "action": "release",
        "ok": True,
        "status": "released" if released else "not_owner",
        "owner": ctx.owner,
    }


def error_fields(exc: Exception) -> dict[str, Any]:
    if isinstance(exc, GdprBatchOpenError):
        out: dict[str, Any] = {"error_code": "gdpr_batch_open", "open_batch": exc.batch_id}
        if exc.phase is not None:
            out["open_batch_phase"] = exc.phase
        return out
    if isinstance(exc, LeaseHeld):
        return {"error_code": "lease_busy", **({"lease": exc.lease} if exc.lease else {})}
    if isinstance(exc, LeaseLost):
        return {"error_code": "lease_lost", **({"lease": exc.lease} if exc.lease else {})}
    if isinstance(exc, LeaseError):
        return {"error_code": "transient"}
    if isinstance(exc, CommitStateUnknownException):
        return {"error_code": "commit_unknown"}
    if isinstance(
        exc,
        (
            CommitRetriesExhausted,
            RequestException,
            StoreError,
            OSError,
            ServerError,
            ServiceUnavailableError,
            TooManyRequestsError,
        ),
    ):
        return {"error_code": "transient"}
    return {"error_code": "terminal"}
