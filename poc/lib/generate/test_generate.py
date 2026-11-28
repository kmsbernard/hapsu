#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "numpy==2.3.4",
#   "pyarrow==22.0.0",
#   "duckdb==1.4.1",
#   "pytest==8.4.2",
# ]
# ///
"""Tests for generate.py. Run: uv run --script poc/lib/generate/test_generate.py

Ground truth is recomputed from the Parquet files with DuckDB, using the SQL written in
README.md (json_get_* translated to DuckDB's json_extract*), never with generator code.
"""

from __future__ import annotations

import hashlib
import json
import shutil
import sys
from pathlib import Path

import duckdb
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import generate as G  # noqa: E402

SCHEMA_DIR = HERE.parents[2] / "packages" / "schema" / "tables"
SMALL = ["--rows", "30000", "--users", "2000", "--months", "2", "--seed", "7"]


def run(out: Path, *extra: str) -> dict:
    a = G.parse_args([*SMALL, "--out", str(out), *extra])
    return G.generate(G.params_from_args(a), out, a.workers, SCHEMA_DIR, overwrite=True)


@pytest.fixture(scope="session")
def data(tmp_path_factory) -> Path:
    out = tmp_path_factory.mktemp("gen") / "a"
    run(out, "--workers", "2")
    return out


@pytest.fixture(scope="session")
def gt(data: Path) -> dict:
    return json.loads((data / "ground_truth.json").read_text())


@pytest.fixture(scope="session")
def db(data: Path):
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute(f"CREATE VIEW events AS SELECT * FROM read_parquet('{data}/events/*/*.parquet')")
    con.execute("CREATE VIEW identity_edges AS SELECT * FROM "
                f"read_parquet('{data}/identity_edges/*/*.parquet')")
    return con


def one(con, sql: str):
    return con.execute(sql).fetchone()


def file_digest(root: Path) -> dict[str, str]:
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(root.rglob("*.parquet"))}


# --- determinism -----------------------------------------------------------------------------


def test_same_seed_same_content_regardless_of_workers(data, tmp_path):
    other = tmp_path / "b"
    run(other, "--workers", "1")
    assert G.content_hash(data) == G.content_hash(other)
    assert file_digest(data) == file_digest(other)
    assert (data / "ground_truth.json").read_bytes() == (other / "ground_truth.json").read_bytes()


def test_different_seed_different_content(data, tmp_path):
    other = tmp_path / "c"
    a = G.parse_args([*SMALL, "--seed", "8", "--out", str(other), "--workers", "2"])
    G.generate(G.params_from_args(a), other, 2, SCHEMA_DIR, overwrite=True)
    assert G.content_hash(data) != G.content_hash(other)


# --- schema conformance -----------------------------------------------------------------------


@pytest.mark.parametrize("table", ["events", "identity_edges"])
def test_parquet_schema_matches_schema_json(data, table):
    doc = json.loads((SCHEMA_DIR / f"{table}.json").read_text())
    cols = doc["systemColumns"] + doc["fields"]
    want_type = {"string": pa.string(), "json": pa.string(), "timestamp": pa.timestamp("us"),
                 "int32": pa.int32()}
    for path in sorted((data / table).rglob("*.parquet")):
        schema = pq.read_schema(path)
        assert schema.names == [c["name"] for c in cols]
        for c in cols:
            f = schema.field(c["name"])
            assert f.type == want_type[c["type"]], (path, c["name"])
            assert f.nullable == (not c["required"]), (path, c["name"])


def test_validate_passes(data):
    rep = G.validate(data, SCHEMA_DIR, json_sample=10_000)
    assert rep["ok"], rep


def test_validate_catches_violations(data, tmp_path):
    bad = tmp_path / "bad"
    shutil.copytree(data, bad)
    path = sorted((bad / "identity_edges").rglob("part-*.parquet"))[0]
    t = pq.ParquetFile(path).read()
    from_id = t.column("from_id").to_pylist()
    to_id = t.column("to_id").to_pylist()
    from_id[0] = to_id[0]
    t = t.set_column(t.schema.get_field_index("from_id"), t.schema.field("from_id"),
                     pa.array(from_id, pa.string()))
    pq.write_table(t, path)
    epath = sorted((bad / "events").rglob("part-*.parquet"))[0]
    e = pq.ParquetFile(epath).read()
    kinds = e.column("event_kind").to_pylist()
    kinds[0] = "pageview"
    e = e.set_column(e.schema.get_field_index("event_kind"), e.schema.field("event_kind"),
                     pa.array(kinds, pa.string()))
    pq.write_table(e, epath)
    rep = G.validate(bad, SCHEMA_DIR)
    assert not rep["ok"]
    assert "identity_edges: from_id = to_id" in rep["errors"]
    assert "events.event_kind: value outside enum" in rep["errors"]


def test_time_invariants_independently(db):
    assert one(db, """
        SELECT COUNT(*) FROM events
        WHERE occurred_at < received_at - INTERVAL 30 DAY
           OR occurred_at > received_at + INTERVAL 5 MINUTE
           OR __ingest_ts < received_at
           OR __ingest_ts >= received_at + INTERVAL 10 MINUTE""")[0] == 0
    assert one(db, """
        SELECT COUNT(*) FROM identity_edges
        WHERE occurred_at < received_at - INTERVAL 30 DAY
           OR occurred_at > received_at + INTERVAL 5 MINUTE
           OR __ingest_ts < received_at
           OR __ingest_ts >= received_at + INTERVAL 10 MINUTE
           OR from_id = to_id""")[0] == 0
    # Every time_basis outcome of the brief's decision table is present.
    bases = {r[0] for r in db.execute("SELECT DISTINCT time_basis FROM events").fetchall()}
    assert bases == set(G.TIME_BASES)


def test_partition_dirs_match_ingest_day(data):
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    for table in ("events", "identity_edges"):
        bad = con.execute(f"""
            SELECT COUNT(*) FROM read_parquet('{data}/{table}/*/*.parquet', filename = true)
            WHERE CAST(CAST(__ingest_ts AS DATE) AS VARCHAR)
                  <> regexp_extract(filename, '__ingest_ts_day=([0-9-]+)', 1)""").fetchone()[0]
        assert bad == 0


def test_row_shapes_follow_mapping_table(db):
    # PostHog ordinary rows: user_id NULL with kind unknown (no $is_identified) occurs.
    assert one(db, """SELECT COUNT(*) FROM events WHERE source_protocol = 'posthog'
                      AND event_kind = 'track' AND distinct_id_kind = 'unknown'
                      AND user_id IS NULL""")[0] > 0
    assert one(db, """SELECT COUNT(*) FROM events WHERE source_protocol = 'posthog'
                      AND distinct_id_kind = 'anonymous' AND user_id IS NULL
                      AND anonymous_id = distinct_id""")[0] > 0
    # Server rows: platform 'server', device columns NULL.
    for proto in ("segment", "posthog"):
        assert one(db, f"""SELECT COUNT(*) FROM events WHERE platform = 'server'
                           AND source_protocol = '{proto}'""")[0] > 0
    assert one(db, """SELECT COUNT(*) FROM events WHERE platform = 'server' AND (os_name IS NOT NULL
                      OR os_version IS NOT NULL OR app_version IS NOT NULL
                      OR country_code IS NOT NULL)""")[0] == 0
    # Segment distinct_id = COALESCE(user_id, anonymous_id).
    assert one(db, """SELECT COUNT(*) FROM events WHERE source_protocol = 'segment'
                      AND distinct_id <> COALESCE(user_id, anonymous_id)""")[0] == 0
    # Non-track kinds carry the fixed event_name constants.
    rows = db.execute("SELECT event_kind, event_name FROM events WHERE event_kind <> 'track' "
                      "GROUP BY ALL").fetchall()
    assert set(rows) <= {("screen", "$screen"), ("page", "$pageview"),
                         ("identify", "$identify"), ("group", "$groupidentify"),
                         ("alias", "$create_alias")}
    # Generated ids for SDK-less calls.
    assert one(db, "SELECT COUNT(*) FROM events WHERE sdk_name IS NULL "
                   "AND (event_id LIKE 'h1:%' OR event_id LIKE 'r1:%')")[0] > 0
    assert one(db, "SELECT COUNT(*) FROM events WHERE event_id LIKE 'r1:%' "
                   "AND original_at IS NOT NULL")[0] == 0
    # Property shape: ~200 track names, 30-50 business keys with mixed JSON types.
    assert 190 <= one(db, "SELECT COUNT(DISTINCT event_name) FROM events "
                          "WHERE event_kind = 'track'")[0] <= 200
    keys = db.execute("""SELECT DISTINCT k FROM (SELECT unnest(json_keys(properties)) AS k
                         FROM events) WHERE k NOT LIKE '$%'""").fetchall()
    assert 30 <= len(keys) <= 50
    types = {r[0] for r in db.execute("""SELECT DISTINCT json_type(properties, '$.' || k) FROM (
        SELECT properties, unnest(json_keys(properties)) AS k FROM events
        WHERE event_kind = 'track' LIMIT 200000)""").fetchall()}
    assert {"VARCHAR", "DOUBLE", "BOOLEAN", "OBJECT"} <= types
    assert types & {"BIGINT", "UBIGINT"}  # DuckDB labels non-negative integers UBIGINT


def test_edges_rebuildable_from_events(db):
    # Brief 6.3: identify/observed edges can be rebuilt from events.user_id/anonymous_id.
    assert one(db, """
        SELECT COUNT(*) FROM identity_edges g LEFT JOIN (
            SELECT DISTINCT event_id, anonymous_id, user_id FROM events) e USING (event_id)
        WHERE g.edge_type IN ('identify', 'observed')
          AND (e.event_id IS NULL OR g.from_id <> e.anonymous_id OR g.to_id <> e.user_id)
    """)[0] == 0
    assert one(db, """SELECT COUNT(*) FROM events WHERE event_kind = 'identify'
                      AND (user_id IS NULL OR anonymous_id IS NULL)""")[0] == 0


# --- duplicates ------------------------------------------------------------------------------


def test_duplicate_count_is_exact(db, gt):
    total, distinct = one(db, "SELECT COUNT(*), COUNT(DISTINCT event_id) FROM events")
    assert distinct == 30000
    assert total - distinct == round(30000 * 0.01) == gt["events"]["duplicate_rows"]
    # Every duplicated event_id appears exactly twice.
    assert one(db, """SELECT MAX(c) FROM (SELECT COUNT(*) c FROM events
                      GROUP BY event_id)""")[0] == 2


def test_duplicates_shape(db, gt):
    # Some copies arrive with a different received_at, others are pipeline replays.
    moved, same = one(db, """
        SELECT COUNT(*) FILTER (WHERE n_recv > 1), COUNT(*) FILTER (WHERE n_recv = 1)
        FROM (SELECT event_id, COUNT(DISTINCT received_at) n_recv FROM events
              GROUP BY event_id HAVING COUNT(*) > 1)""")
    assert moved == gt["events"]["duplicate_rows_client_retry"] > 0
    assert same == gt["events"]["duplicate_rows_pipeline_replay"] > 0
    # Copies keep the payload and occurred_at (brief: dedupe on event_id only).
    assert one(db, """SELECT COUNT(*) FROM (SELECT event_id FROM events GROUP BY event_id
                      HAVING COUNT(*) > 1 AND (COUNT(DISTINCT properties) > 1
                      OR COUNT(DISTINCT occurred_at) > 1))""")[0] == 0
    # Duplicated purchases with identical amounts exist.
    assert one(db, """SELECT COUNT(*) FROM (SELECT event_id FROM events
                      WHERE event_name = 'order_completed' GROUP BY event_id
                      HAVING COUNT(*) > 1)""")[0] > 0


# --- ground truth, recomputed independently --------------------------------------------------


def test_counts_match(db, gt):
    total, distinct = one(db, "SELECT COUNT(*), COUNT(DISTINCT event_id) FROM events")
    assert total == gt["events"]["total_rows"]
    assert distinct == gt["events"]["distinct_event_ids"]
    for table in ("events", "identity_edges"):
        rows = dict(db.execute(f"""SELECT CAST(CAST(__ingest_ts AS DATE) AS VARCHAR), COUNT(*)
                                  FROM {table} GROUP BY 1""").fetchall())
        want = {k: v for k, v in gt[table]["rows_by_ingest_day"].items() if v}
        assert rows == want
    by_day = dict(db.execute("""SELECT CAST(CAST(__ingest_ts AS DATE) AS VARCHAR),
                                COUNT(DISTINCT event_id) FROM events GROUP BY 1""").fetchall())
    assert by_day == {k: v for k, v in gt["events"]["distinct_event_ids_by_ingest_day"].items()
                      if v}
    by_month = {m: (r, d) for m, r, d in db.execute("""
        SELECT strftime(__ingest_ts, '%Y-%m'), COUNT(*), COUNT(DISTINCT event_id)
        FROM events GROUP BY 1""").fetchall()}
    assert by_month == {m: (v["rows"], v["distinct_event_ids"])
                        for m, v in gt["events"]["by_ingest_month"].items()}
    assert one(db, "SELECT COUNT(DISTINCT distinct_id) FROM events")[0] == \
        gt["events"]["distinct_distinct_ids"]


RESOLVED_CTE = """
first_edge AS (
    SELECT project_id, from_id, to_id FROM identity_edges
    WHERE edge_type IN ('identify', 'observed')
    QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, from_id ORDER BY received_at, to_id) = 1
),
resolved AS (
    SELECT project_id, from_id, to_id FROM first_edge
    WHERE from_id NOT IN (SELECT to_id FROM identity_edges)
)"""


def funnel_sql(gt: dict, merged: bool) -> str:
    start, end = gt["window"]["start"][:-1], gt["window"]["end"][:-1]
    actor = "COALESCE(r.to_id, e.distinct_id)" if merged else "e.distinct_id"
    join = ("LEFT JOIN resolved r ON r.project_id = e.project_id AND r.from_id = e.distinct_id"
            if merged else "")
    return f"""
WITH {RESOLVED_CTE},
a AS (
    SELECT {actor} AS actor, e.event_name, e.occurred_at, e.properties
    FROM events e {join}
    WHERE e.occurred_at >= TIMESTAMP '{start}' AND e.occurred_at < TIMESTAMP '{end}'
      AND e.__ingest_ts >= TIMESTAMP '{start}' - INTERVAL 5 MINUTE
      AND e.__ingest_ts < TIMESTAMP '{end}' + INTERVAL 30 DAY + INTERVAL 10 MINUTE
      AND e.event_name IN ('product_viewed', 'product_added', 'order_completed')
),
s1 AS (
    SELECT actor, MIN(occurred_at) AS t1 FROM a
    WHERE event_name = 'product_viewed'
      AND json_extract_string(properties, '$.category') = 'electronics'
    GROUP BY actor
),
s2 AS (
    SELECT a.actor, MIN(a.occurred_at) AS t2 FROM a JOIN s1 ON a.actor = s1.actor
    WHERE a.event_name = 'product_added' AND a.occurred_at >= s1.t1
    GROUP BY a.actor
),
s3 AS (
    SELECT DISTINCT a.actor FROM a JOIN s2 ON a.actor = s2.actor
    WHERE a.event_name = 'order_completed' AND a.occurred_at >= s2.t2
)
SELECT (SELECT COUNT(*) FROM s1), (SELECT COUNT(*) FROM s2), (SELECT COUNT(*) FROM s3)"""


@pytest.mark.parametrize("merged", [False, True])
def test_funnel_matches(db, gt, merged):
    got = one(db, funnel_sql(gt, merged))
    key = "merged_person" if merged else "raw_distinct_id"
    want = gt["funnel"][key]
    assert got == (want["step1"], want["step2"], want["step3"])
    assert got[2] > 0


def test_funnel_unchanged_by_duplicates(db, gt):
    # Brief PoC 1: with 1% duplicates the unique-user funnel error must be 0. Recompute on
    # one row per event_id and compare with the truth computed over all rows.
    db.execute("""CREATE OR REPLACE TEMP VIEW events_dedup AS SELECT * FROM events
                  QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id
                                             ORDER BY received_at) = 1""")
    sql = funnel_sql(gt, True).replace("FROM events e", "FROM events_dedup e")
    want = gt["funnel"]["merged_person"]
    assert one(db, sql) == (want["step1"], want["step2"], want["step3"])


def test_merged_person_count(db, gt):
    got = one(db, f"""WITH {RESOLVED_CTE}
        SELECT COUNT(DISTINCT COALESCE(r.to_id, e.distinct_id)) FROM events e
        LEFT JOIN resolved r ON r.project_id = e.project_id AND r.from_id = e.distinct_id""")[0]
    assert got == gt["events"]["distinct_persons_merged"]


def test_revenue_matches(db, gt):
    dedup = one(db, """
        SELECT SUM(CAST(ROUND(CAST(json_extract(properties, '$.revenue') AS DOUBLE) * 100)
                   AS BIGINT)), COUNT(*)
        FROM (SELECT * FROM events WHERE event_name = 'order_completed'
              QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id
                                         ORDER BY received_at) = 1)""")
    naive = one(db, """
        SELECT SUM(CAST(ROUND(CAST(json_extract(properties, '$.revenue') AS DOUBLE) * 100)
                   AS BIGINT)), COUNT(*)
        FROM events WHERE event_name = 'order_completed'""")
    r = gt["revenue"]
    assert dedup == (r["sum_cents_dedup"], r["purchase_distinct_event_ids"])
    assert naive == (r["sum_cents_naive"], r["purchase_rows"])
    assert r["sum_cents_naive"] > r["sum_cents_dedup"]
    dec = one(db, """SELECT ROUND(SUM(CAST(json_extract(properties, '$.revenue') AS DOUBLE)), 2)
                     FROM (SELECT * FROM events WHERE event_name = 'order_completed'
                           QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id
                                                      ORDER BY received_at) = 1)""")[0]
    assert f"{dec:.2f}" == r["sum_dedup"]


# --- hard identity cases ---------------------------------------------------------------------


def test_shared_devices_and_ties(db, gt):
    rows = db.execute("""
        SELECT from_id, COUNT(DISTINCT to_id) FROM identity_edges
        WHERE edge_type IN ('identify', 'observed') AND from_id NOT LIKE 'usr_%'
        GROUP BY from_id HAVING COUNT(DISTINCT to_id) >= 2""").fetchall()
    listed = {c["from_id"] for c in gt["hard_cases"]["shared_devices"]}
    assert {r[0] for r in rows} == listed
    assert len(listed) >= 5
    ties = {r[0] for r in db.execute("""
        WITH firsts AS (SELECT from_id, to_id, MIN(received_at) AS t FROM identity_edges
                        WHERE edge_type IN ('identify', 'observed') GROUP BY ALL),
             m AS (SELECT from_id, MIN(t) AS t FROM firsts GROUP BY from_id)
        SELECT f.from_id FROM firsts f JOIN m USING (from_id) WHERE f.t = m.t
        GROUP BY f.from_id HAVING COUNT(*) >= 2""").fetchall()}
    assert ties == {c["from_id"] for c in gt["hard_cases"]["shared_devices"]
                    if c["same_received_at_tie"]}
    assert ties
    # Tie resolution follows to_id order, and the case list says what the standard CTE returns.
    resolved = dict(db.execute(f"WITH {RESOLVED_CTE} SELECT from_id, to_id FROM resolved")
                    .fetchall())
    for c in gt["hard_cases"]["shared_devices"]:
        assert resolved[c["from_id"]] == c["resolved_to_id"]
        if c["same_received_at_tie"]:
            assert c["resolved_to_id"] == min(x["to_id"] for x in c["links"]
                                              if x["first_received_at"]
                                              == c["links"][0]["first_received_at"])


def test_cycles_are_present_and_blocked(db, gt):
    pairs = db.execute("""
        SELECT DISTINCT LEAST(a.from_id, a.to_id), GREATEST(a.from_id, a.to_id)
        FROM identity_edges a JOIN identity_edges b
          ON a.from_id = b.to_id AND a.to_id = b.from_id
        WHERE a.edge_type IN ('identify', 'observed')
          AND b.edge_type IN ('identify', 'observed')""").fetchall()
    listed = {tuple(sorted((c["a"], c["b"]))) for c in gt["hard_cases"]["cycles"]}
    assert set(pairs) == listed
    assert len(listed) >= 5
    resolved = dict(db.execute(f"WITH {RESOLVED_CTE} SELECT from_id, to_id FROM resolved")
                    .fetchall())
    for a, b in listed:
        assert a not in resolved and b not in resolved


def test_alias_edges_are_ignored_by_standard_merge(db, gt):
    decoys = [c for c in gt["hard_cases"]["alias_edges"]
              if not c["from_id"].startswith("legacy_")]
    assert len(decoys) >= 5
    resolved = dict(db.execute(f"WITH {RESOLVED_CTE} SELECT from_id, to_id FROM resolved")
                    .fetchall())
    first_any = dict(db.execute("""
        SELECT from_id, to_id FROM identity_edges
        QUALIFY ROW_NUMBER() OVER (PARTITION BY from_id ORDER BY received_at, to_id) = 1
    """).fetchall())
    for c in decoys:
        # The alias edge is the earliest edge for that from_id: including it would mis-merge.
        assert first_any[c["from_id"]] == c["alias_to_id"]
        assert resolved[c["from_id"]] == c["resolved_to_id"] != c["alias_to_id"]


def test_funnel_tie_timestamps_exist(db):
    # product_added at exactly the occurred_at of a product_viewed by the same distinct_id.
    assert one(db, """
        SELECT COUNT(*) FROM events v JOIN events a
          ON a.distinct_id = v.distinct_id AND a.occurred_at = v.occurred_at
        WHERE v.event_name = 'product_viewed' AND a.event_name = 'product_added'""")[0] > 0


def test_too_few_rows_is_rejected(tmp_path):
    a = G.parse_args(["--rows", "1000", "--users", "50000", "--out", str(tmp_path / "x")])
    with pytest.raises(SystemExit, match="too small"):
        G.generate(G.params_from_args(a), tmp_path / "x", 1, SCHEMA_DIR, overwrite=True)


def test_refuses_to_delete_foreign_directory(tmp_path):
    d = tmp_path / "foreign"
    d.mkdir()
    (d / "keep.txt").write_text("x")
    a = G.parse_args([*SMALL, "--out", str(d)])
    with pytest.raises(SystemExit, match="does not look like generator output"):
        G.generate(G.params_from_args(a), d, 1, SCHEMA_DIR, overwrite=True)
    assert (d / "keep.txt").exists()


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q", "-p", "no:cacheprovider", *sys.argv[1:]]))
