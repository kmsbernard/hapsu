"""Dataset for PoC 3: profiles, the scenario cohort, the generator filler and the loader.

Every day is relative to the setup day S (UTC). The history S-400 .. S-1 is written with
PyIceberg into the tables Pipelines created (poc/1/load.py's method: one Parquet file per
slice with the table's field IDs, uploaded to `<table>/data/`, fast-append commits); day S
comes from the product's own ingest Worker (traffic.py), with Pipelines committing.

Filler rows come from poc/lib/generate (one project, realistic shapes, 1% duplicates). The
scenario cohort is added by this module so its ground truth is exact:

  T   target, PostHog RN + Python server. Device A1 is anonymous until S-200 (rows with
      distinct_id=A1, user_id NULL), then `$identify` A1->T; after that rows carry
      distinct_id=T, mostly with user_id NULL (no `$is_identified`), some identified, plus one
      Python server row per day (user_id NULL). Device A2 anonymous S-60..S-31, identified at
      S-30. On day S, device A3 is identified through the real ingest Worker.
      T has a row in *every* data file of every day: the brief's worst case, every file is
      rewritten.
  SH  shared device: anonymous rows S-130..S-101 (user_id NULL), `$identify` SH->T at S-100,
      `$identify` SH->B at S-90. The job must keep SH's anonymous rows, tombstone SH->T and
      keep SH->B and all of B's rows.
  B   the other user on the shared device; one row per day from S-90.
  N   neighbour "<T>2" whose ID starts with T's, device NA identified at S-250. Untouched.
  I/K fault-injection user and a kept user in three closed partitions, seeded before the
      bulk load (setup step "inject").
  F   Follow-up B target user (with anonymous device FA), sent ONLY on day S through the
      real ingest Worker (PostHog RN + Python). Untouched by the same-day `run --early`
      and any Sunday weekly cron, so `followup-b` (>= S+3) always has Pipelines-written
      day-S rows and an identify edge to rewrite.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import time
import uuid
from collections import defaultdict
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from pyiceberg.exceptions import CommitFailedException
from pyiceberg.io.pyarrow import parquet_file_to_data_file, schema_to_pyarrow

from harness.env import GENERATOR, PROJECT, REPO, HarnessError, log

T = "poc3-user-target"
N = "poc3-user-target2"
B = "poc3-user-other"
A1, A2, A3 = "poc3-anon-t1", "poc3-anon-t2", "poc3-anon-t3-live"
SH = "poc3-anon-shared"
NA = "poc3-anon-n"
I, IA, K = "poc3-user-inject", "poc3-anon-inject", "poc3-user-keep"
F, FA = "poc3-user-followup", "poc3-anon-followup"
TARGET_IDS = (T, A1, A2, A3)  # what the predicate must delete in events (sole anonymous IDs + T)
FOLLOWUP_IDS = (F, FA)  # Follow-up B target (day S only, written through ingest + Pipelines)
INJECT_DAYS = (-50, -45, -40)

ROW_GROUP_ROWS = 1024 * 1024


@dataclass(frozen=True)
class Profile:
    name: str
    ttl_days: tuple[int, ...]  # old partitions the TTL must drop (one file each)
    history_days: tuple[int, ...]  # closed partitions the GDPR batch rewrites
    dense_days: frozenset[int]
    files_per_day: int
    light_rows: int
    dense_rows: int
    chunk_days: int
    description: str = ""

    def all_days(self) -> list[int]:
        return sorted(set(self.ttl_days) | set(self.history_days))


_KEY_DAYS = (-300, -251, -250, -201, -200, -130, -101, -100, -91, -90, -60, -31, -30, -1, -2)

PROFILES: dict[str, Profile] = {
    # Default for the gate. Production file *count* everywhere (4 files per day = 100M
    # events/month at the 128 MB compaction target); production *bytes* on 12 days.
    "scaled": Profile(
        name="scaled",
        ttl_days=tuple(range(-400, -369)),
        history_days=tuple(range(-369, 0)),
        dense_days=frozenset(range(-365, -5, 30)),
        files_per_day=4,
        light_rows=160_000,
        dense_rows=3_300_000,
        chunk_days=30,
        description="100M events/month file layout; 12 days at full 100M/month byte density, the rest at ~5%",
    ),
    # Optional confirmation run: every day at full density (~180 GB, a Workflow of many hours).
    "full100m": Profile(
        name="full100m",
        ttl_days=tuple(range(-400, -369)),
        history_days=tuple(range(-369, 0)),
        dense_days=frozenset(range(-369, 0)),
        files_per_day=4,
        light_rows=160_000,
        dense_rows=3_300_000,
        chunk_days=10,
        description="every day at 100M events/month density",
    ),
    # Harness rehearsal: same shape, sparse days, tiny volume.
    "rehearsal": Profile(
        name="rehearsal",
        ttl_days=(-400, -390, -380),
        history_days=tuple(sorted(set(range(-363, 0, 6)) | set(_KEY_DAYS))),
        dense_days=frozenset({-333, -183}),
        files_per_day=4,
        light_rows=1_500,
        dense_rows=20_000,
        chunk_days=400,
        description="rehearsal: sparse days, ~2k rows per day",
    ),
}


# ---------------------------------------------------------------- scenario rows


def _ts(t: datetime) -> datetime:
    return t.astimezone(UTC)


def event_row(ts: datetime, *, distinct_id: str, kind: str = "unknown", user_id: str | None = None,
              anonymous_id: str | None = None, event_kind: str = "track", event_name: str = "poc3_scenario",
              platform: str = "ios", sdk: str = "posthog-react-native", protocol: str = "posthog",
              project: str = PROJECT, event_id: str | None = None) -> dict[str, Any]:  # fmt: skip
    received = ts - timedelta(seconds=3)
    occurred = received - timedelta(seconds=1)
    server = platform == "server"
    return {
        "__ingest_ts": _ts(ts), "project_id": project, "event_id": event_id or f"poc3-{uuid.uuid4()}",
        "received_at": _ts(received), "occurred_at": _ts(occurred), "original_at": _ts(occurred),
        "sent_at": _ts(received - timedelta(milliseconds=500)), "time_basis": "corrected",
        "event_kind": event_kind, "event_name": event_name, "view_name": None,
        "distinct_id": distinct_id, "distinct_id_kind": kind, "user_id": user_id, "anonymous_id": anonymous_id,
        "session_id": None if server else f"poc3-session-{distinct_id}", "platform": platform,
        "os_name": None if server else "ios", "os_version": None if server else "18.1",
        "app_version": None if server else "1.4.0", "country_code": None if server else "KR",
        "properties": json.dumps({"poc3": "scenario"}), "traits": None,
        "context": json.dumps({"library": {"name": sdk, "version": "0"}} if server else
                              {"library": {"name": sdk, "version": "0"}, "os": {"name": "ios", "version": "18.1"}}),
        "source_protocol": protocol, "sdk_name": sdk, "sdk_version": "0", "normalization_version": 1,
    }  # fmt: skip


def edge_row(ts: datetime, from_id: str, to_id: str, event_id: str, project: str = PROJECT) -> dict[str, Any]:
    received = ts - timedelta(seconds=3)
    return {
        "__ingest_ts": _ts(ts), "project_id": project, "from_id": from_id, "to_id": to_id,
        "received_at": _ts(received), "occurred_at": _ts(received - timedelta(seconds=1)), "event_id": event_id,
        "edge_type": "identify", "source_protocol": "posthog", "normalization_version": 1,
    }  # fmt: skip


def _identify(ts: datetime, anon: str, user: str) -> tuple[dict[str, Any], dict[str, Any]]:
    ev = event_row(ts, distinct_id=user, kind="user", user_id=user, anonymous_id=anon,
                   event_kind="identify", event_name="$identify")  # fmt: skip
    return ev, edge_row(ts, anon, user, ev["event_id"])


def scenario_slice(o: int, i: int, times: list[datetime]) -> tuple[list[dict], list[dict]]:
    """Scenario rows for day offset `o`, file `i` of the day; `times` are spread in the slice."""
    ev: list[dict] = []
    ed: list[dict] = []
    clock = iter(times * 4)

    def at() -> datetime:
        return next(clock)

    if o <= -201:
        ev.append(event_row(at(), distinct_id=A1))
    if o >= -200:
        ev.append(event_row(at(), distinct_id=T))
        ev.append(event_row(at(), distinct_id=T, kind="user", user_id=T))
    if i == 0:
        if o >= -200:
            ev.append(event_row(at(), distinct_id=T, platform="server", sdk="posthog-python", event_name="poc3_server"))
        if o == -200:
            e, g = _identify(at(), A1, T)
            ev.append(e), ed.append(g)
        if -60 <= o <= -31:
            ev.append(event_row(at(), distinct_id=A2))
        if o == -30:
            e, g = _identify(at(), A2, T)
            ev.append(e), ed.append(g)
        if -130 <= o <= -101:
            ev.append(event_row(at(), distinct_id=SH))
            ev.append(event_row(at(), distinct_id=SH))
        if o == -100:
            e, g = _identify(at(), SH, T)
            ev.append(e), ed.append(g)
        if o == -90:
            e, g = _identify(at(), SH, B)
            ev.append(e), ed.append(g)
        if -300 <= o <= -251:
            ev.append(event_row(at(), distinct_id=NA))
        if o == -250:
            e, g = _identify(at(), NA, N)
            ev.append(e), ed.append(g)
        if o >= -250:
            ev.append(event_row(at(), distinct_id=N, kind="user", user_id=N))
    if o >= -90 and i == 1:  # history days have 4 files; B sits in a different file than SH's rows
        ev.append(event_row(at(), distinct_id=B, kind="user", user_id=B))
    return ev, ed


def classify(row: dict[str, Any]) -> str:
    """Ground-truth category of a scenario events row (filler rows are 'other')."""
    if row["project_id"] != PROJECT:
        return "other"
    d, u = row["distinct_id"], row["user_id"]
    if d in TARGET_IDS or u == T:
        return "target"
    if d == SH and u is None:
        return "shared_anon"
    if d == B or u == B:
        return "other_user_b"
    if d in (N, NA) or u == N:
        return "neighbour"
    if d in (I, IA) or u == I:
        return "inject_target"
    if d == K:
        return "inject_keep"
    if d in FOLLOWUP_IDS or u == F:
        return "followup_target"
    return "other"


def tally(rows: Iterable[dict[str, Any]]) -> dict[str, int]:
    out: dict[str, int] = defaultdict(int)
    for r in rows:
        c = classify(r)
        out[c] += 1
        if c == "target" and r["user_id"] is None:
            out["target_user_id_null"] += 1
        if c == "followup_target" and r["user_id"] is None:
            out["followup_user_id_null"] += 1
    return dict(out)


def inject_rows(day0: date, *, user: str = I, anonymous: str = IA, keep: str = K) -> tuple[dict[int, list[dict]], dict[int, list[dict]]]:
    """Fault-injection seed: user I (and anonymous IA) plus kept user K in three closed days."""
    events: dict[int, list[dict]] = defaultdict(list)
    edges: dict[int, list[dict]] = defaultdict(list)
    for n, o in enumerate(INJECT_DAYS):
        base = datetime.combine(day0 + timedelta(days=o), datetime.min.time(), UTC) + timedelta(hours=10)
        ts = [base + timedelta(minutes=k) for k in range(10)]
        if n == 0:
            events[o].append(event_row(ts[0], distinct_id=anonymous))
            e, g = _identify(ts[1], anonymous, user)
            events[o].append(e)
            g = {**g, "from_id": anonymous, "to_id": user}
            edges[o].append(g)
        events[o] += [event_row(ts[2], distinct_id=user, kind="user", user_id=user),
                      event_row(ts[3], distinct_id=user)]  # fmt: skip
        events[o] += [event_row(ts[4 + k], distinct_id=keep, kind="user", user_id=keep) for k in range(3)]
    return dict(events), dict(edges)


# ---------------------------------------------------------------- generator filler


@dataclass
class Chunk:
    start: int
    end: int  # exclusive; the generator writes every day of [start, end)
    rows_per_day: int
    seed: int
    days: tuple[int, ...]  # the days of this chunk that are loaded


def chunks(p: Profile) -> list[Chunk]:
    """Generator windows: consecutive runs of same-density days, at most chunk_days long."""
    out: list[Chunk] = []
    days = p.all_days()
    for dense in (False, True):
        sel = [d for d in days if (d in p.dense_days) == dense]
        i = 0
        while i < len(sel):
            grp = [sel[i]]
            for d in sel[i + 1 :]:
                # dense days are expensive to generate: only consecutive ones share a window
                if d >= sel[i] + p.chunk_days or (dense and d != grp[-1] + 1):
                    break
                grp.append(d)
            out.append(Chunk(grp[0], grp[-1] + 1, p.dense_rows if dense else p.light_rows,
                             seed=(5000 if dense else 1000) + len(out), days=tuple(grp)))  # fmt: skip
            i += len(grp)
    return out


def run_generator(c: Chunk, day0: date, out: Path) -> None:
    ndays = c.end - c.start
    rows = c.rows_per_day * ndays
    users = max(200, rows // 40)
    cmd = ["uv", "run", "--script", str(GENERATOR), "--rows", str(rows), "--users", str(users),
           "--start-date", (day0 + timedelta(days=c.start)).isoformat(),
           "--end-date", (day0 + timedelta(days=c.end)).isoformat(), "--seed", str(c.seed),
           "--project-id", PROJECT, "--target-file-mb", "4096", "--out", str(out), "--overwrite"]  # fmt: skip
    t0 = time.monotonic()
    proc = subprocess.run(cmd, cwd=REPO, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise HarnessError(f"generator failed for {c}: {proc.stderr[-1500:]}")
    log(f"generated {rows:,} rows for S{c.start:+d}..S{c.end - 1:+d} in {time.monotonic() - t0:.0f}s")


def gen_day_files(out: Path, table: str, day: date) -> list[Path]:
    d = out / table / f"__ingest_ts_day={day.isoformat()}"
    return sorted(d.glob("*.parquet")) if d.exists() else []


# ---------------------------------------------------------------- loader


@dataclass
class LoadStats:
    files: int = 0
    rows: int = 0
    bytes: int = 0
    upload_s: float = 0.0
    days: dict[str, dict[str, Any]] = field(default_factory=dict)


def _sorted_cast(t: pa.Table, schema: pa.Schema) -> pa.Table:
    t = t.select(schema.names).cast(schema)
    return t.take(pc.sort_indices(t, sort_keys=[("__ingest_ts", "ascending")]))


def _rows_table(rows: list[dict], schema: pa.Schema) -> pa.Table:
    if not rows:
        return schema.empty_table()
    tz = pa.schema([pa.field(f.name, pa.timestamp("us", tz="UTC") if pa.types.is_timestamp(f.type) else f.type)
                    for f in schema])  # fmt: skip
    return pa.Table.from_pylist(rows, schema=tz).cast(schema)


class Loader:
    """Builds, uploads and commits the history of both tables, resumable per chunk."""

    def __init__(self, cat, s3, bucket: str, day0: date, workdir: Path, progress: dict[str, Any]) -> None:
        self.cat, self.s3, self.bucket, self.day0 = cat, s3, bucket, day0
        self.workdir = workdir
        self.progress = progress  # state section, mutated and saved by the caller
        self.progress.setdefault("loaded_days", {"events": [], "identity_edges": []})
        self.progress.setdefault("truth", {"events": {}, "identity_edges": {}})

    def _upload(self, tbl, local: Path, key_prefix: str, name: str):
        from boto3.s3.transfer import TransferConfig

        key = f"{key_prefix}data/poc3-load-{name}-{uuid.uuid4().hex[:8]}.parquet"
        t0 = time.monotonic()
        self.s3.upload_file(str(local), self.bucket, key,
                            Config=TransferConfig(multipart_threshold=16 << 20, multipart_chunksize=16 << 20,
                                                  max_concurrency=8))  # fmt: skip
        secs = time.monotonic() - t0
        df = parquet_file_to_data_file(tbl.io, tbl.metadata, f"s3://{self.bucket}/{key}")
        return df, secs

    def _write(self, t: pa.Table, path: Path) -> None:
        pq.write_table(t, path, row_group_size=ROW_GROUP_ROWS, compression="zstd", use_dictionary=True,
                       write_statistics=True)  # fmt: skip

    def build_day(self, tbls: dict, prefixes: dict, gen_dir: Path | None, o: int, files: int) -> dict[str, Any]:
        day = self.day0 + timedelta(days=o)
        ev_schema = schema_to_pyarrow(tbls["events"].schema())
        ed_schema = schema_to_pyarrow(tbls["identity_edges"].schema())
        gen_ev = [pq.read_table(p) for p in gen_day_files(gen_dir, "events", day)] if gen_dir else []
        gen_ed = [pq.read_table(p) for p in gen_day_files(gen_dir, "identity_edges", day)] if gen_dir else []
        filler = _sorted_cast(pa.concat_tables(gen_ev), ev_schema) if gen_ev else ev_schema.empty_table()
        n = filler.num_rows
        bounds = [round(n * k / files) for k in range(files + 1)]
        start_of_day = datetime.combine(day, datetime.min.time(), UTC)
        result: dict[str, Any] = {"events": [], "identity_edges": [], "truth_events": {}, "truth_edges": 0}
        all_edges: list[dict] = []
        truth: dict[str, int] = defaultdict(int)
        for i in range(files):
            part = filler.slice(bounds[i], bounds[i + 1] - bounds[i])
            lo = start_of_day + timedelta(seconds=86_400 * i / files + 1)
            hi = start_of_day + timedelta(seconds=86_400 * (i + 1) / files - 1)
            times = [lo + (hi - lo) * (k + 1) / 12 for k in range(11)]
            sc_ev, sc_ed = scenario_slice(o, i, times)
            all_edges += sc_ed
            for k, v in tally(sc_ev).items():
                truth[k] += v
            t = _sorted_cast(pa.concat_tables([part, _rows_table(sc_ev, ev_schema)]), ev_schema)
            truth["rows"] += t.num_rows
            local = self.workdir / f"ev-{day}-{i}.parquet"
            self._write(t, local)
            df, secs = self._upload(tbls["events"], local, prefixes["events"], f"{day}-{i}")
            result["events"].append((df, secs, local.stat().st_size))
            local.unlink()
        edges = [*([_sorted_cast(pa.concat_tables(gen_ed), ed_schema)] if gen_ed else []), _rows_table(all_edges, ed_schema)]
        et = _sorted_cast(pa.concat_tables(edges), ed_schema)
        if et.num_rows:
            local = self.workdir / f"ed-{day}.parquet"
            self._write(et, local)
            df, secs = self._upload(tbls["identity_edges"], local, prefixes["identity_edges"], f"{day}")
            result["identity_edges"].append((df, secs, local.stat().st_size))
            local.unlink()
        result["truth_events"] = dict(truth)
        result["truth_edges"] = et.num_rows
        return result

    def commit(self, table: str, files: list, label: str) -> float:
        for attempt in range(10):
            tbl = self.cat.load_table(("hapsu", table))
            t0 = time.monotonic()
            try:
                with tbl.transaction() as tx:
                    with tx.update_snapshot(snapshot_properties={"hapsu.poc3.load": label}).fast_append() as fa:
                        for f in files:
                            fa.append_data_file(f)
                return time.monotonic() - t0
            except CommitFailedException as exc:
                log(f"  load commit conflict on {table} ({label}), retry {attempt + 1}: {str(exc)[:100]}")
                time.sleep(2 + 3 * attempt)
        raise HarnessError(f"could not commit {label} to {table}")

    def load(self, p: Profile, workers: int, on_progress) -> dict[str, Any]:
        tbls = {t: self.cat.load_table(("hapsu", t)) for t in ("events", "identity_edges")}
        from harness.cloud import table_prefix

        prefixes = {t: table_prefix(tbl, self.bucket) for t, tbl in tbls.items()}
        done = set(self.progress["loaded_days"]["events"])
        started = time.monotonic()
        stats = self.progress.setdefault("stats", {"files": 0, "bytes": 0, "rows": 0, "upload_s": 0.0})
        for c in chunks(p):
            days = [d for d in c.days if str(d) not in done]
            if not days:
                continue
            gen_dir = self.workdir / f"gen-{c.start}-{c.end}"
            run_generator(c, self.day0, gen_dir)
            try:
                def one(o: int, gen_dir: Path = gen_dir) -> tuple[int, dict[str, Any]]:
                    return o, self.build_day(tbls, prefixes, gen_dir, o, 1 if o in p.ttl_days else p.files_per_day)

                with ThreadPoolExecutor(workers) as ex:
                    results = list(ex.map(one, days))
                for table in ("events", "identity_edges"):
                    files = [df for _, r in results for df, _, _ in r[table]]
                    if files:
                        secs = self.commit(table, files, f"S{c.start:+d}..S{c.end - 1:+d}")
                        log(f"  {table}: committed {len(files)} files for {len(days)} days in {secs:.1f}s")
                for o, r in results:
                    self.progress["truth"]["events"][str(o)] = r["truth_events"]
                    self.progress["truth"]["identity_edges"][str(o)] = r["truth_edges"]
                    self.progress["loaded_days"]["events"].append(str(o))
                    for _, secs, size in r["events"] + r["identity_edges"]:
                        stats["files"] += 1
                        stats["bytes"] += size
                        stats["upload_s"] = round(stats["upload_s"] + secs, 1)
                    stats["rows"] += r["truth_events"].get("rows", 0)
                on_progress()
                el = time.monotonic() - started
                log(f"loaded {len(self.progress['loaded_days']['events'])} days, {stats['bytes'] / 1e9:.2f} GB in {el:.0f}s")
            finally:
                shutil.rmtree(gen_dir, ignore_errors=True)
        return stats
