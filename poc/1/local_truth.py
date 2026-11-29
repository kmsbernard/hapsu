#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb==1.4.1"]
# ///
"""PoC 1: expected values that ground_truth.json does not hold, computed locally with DuckDB
from the generator's Parquet files (run before the local copy is deleted).

Writes results/local_truth.json:
- timeline samples: for the 7-day and 30-day windows ending at the data's last day, persons
  chosen as 20 random logged-in persons, 4 random never-linked distinct_ids and 6 of the
  heaviest persons (seeded, reproducible), each with the input ID for resolve_identity, the
  distinct_ids the standard merge links to it, and the exact number of timeline rows.
- json getter checks over six months (properties) and one month (nested context).

  uv run --script poc/1/local_truth.py --data DIR
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import duckdb

sys.path.insert(0, os.path.dirname(__file__))
from lib import PROJECT_ID, write_json  # noqa: E402

SEED = 0.42
WINDOWS = {"7d": ("2026-10-25", "2026-11-01"), "30d": ("2026-10-02", "2026-11-01")}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    args = ap.parse_args()
    root = Path(args.data)
    con = duckdb.connect()
    con.execute("SET threads TO 8")
    con.execute(f"CREATE VIEW events AS SELECT * FROM read_parquet('{root}/events/*/*.parquet')")
    con.execute(f"CREATE VIEW edges AS SELECT * FROM read_parquet('{root}/identity_edges/*/*.parquet')")
    # Standard merge (brief 6.3 / generator README): first identify/observed edge per from_id by
    # (received_at, to_id), minus from_ids that appear as any to_id.
    con.execute(f"""
      CREATE TABLE resolved AS
      SELECT from_id, to_id FROM (
        SELECT from_id, to_id, ROW_NUMBER() OVER (PARTITION BY project_id, from_id
               ORDER BY received_at, to_id) AS rn
        FROM edges WHERE project_id = '{PROJECT_ID}' AND edge_type IN ('identify', 'observed'))
      WHERE rn = 1 AND from_id NOT IN (SELECT to_id FROM edges WHERE project_id = '{PROJECT_ID}')
    """)
    out: dict = {"seed": SEED, "windows": WINDOWS, "timelines": {}}
    for name, (a, b) in WINDOWS.items():
        con.execute(f"""
          CREATE OR REPLACE TABLE w AS
          SELECT e.distinct_id, COALESCE(r.to_id, e.distinct_id) AS person,
                 r.to_id IS NOT NULL OR e.distinct_id IN (SELECT to_id FROM resolved) AS linked
          FROM events e LEFT JOIN resolved r ON r.from_id = e.distinct_id
          WHERE e.project_id = '{PROJECT_ID}'
            AND e.occurred_at >= TIMESTAMP '{a}' AND e.occurred_at < TIMESTAMP '{b}'
        """)
        con.execute("CREATE OR REPLACE TABLE per AS SELECT person, bool_or(linked) AS linked, "
                    "COUNT(*) AS n FROM w GROUP BY person")
        con.execute(f"SELECT setseed({SEED})")
        heavy = con.execute("SELECT person, n, linked FROM per ORDER BY n DESC, person LIMIT 6").fetchall()
        rnd_linked = con.execute(
            "SELECT person, n, linked FROM per WHERE linked ORDER BY hash(person || 'x'), person LIMIT 20"
        ).fetchall()
        rnd_single = con.execute(
            "SELECT person, n, linked FROM per WHERE NOT linked ORDER BY hash(person || 'y'), person LIMIT 4"
        ).fetchall()
        samples = []
        for group, rows in (("heavy", heavy), ("random_linked", rnd_linked), ("random_unlinked", rnd_single)):
            for person, n, linked in rows:
                ids = [person] + [
                    r[0] for r in con.execute(
                        "SELECT from_id FROM resolved WHERE to_id = ? ORDER BY from_id", [person]).fetchall()
                ]  # fmt: skip
                samples.append({"group": group, "input_id": person, "linked": bool(linked),
                                "distinct_ids": sorted(ids), "expected_rows": int(n)})
        out["timelines"][name] = samples
        print(name, [(s["group"], s["expected_rows"], len(s["distinct_ids"])) for s in samples])

    start, end = "2026-05-01", "2026-11-01"
    j = con.execute(f"""
      SELECT
        SUM(CASE WHEN event_name = 'product_viewed'
                 AND json_extract_string(properties, '$.category') = 'electronics' THEN 1 ELSE 0 END),
        SUM(CASE WHEN event_name = 'product_added'
                 THEN CAST(json_extract(properties, '$.quantity') AS BIGINT) END),
        SUM(CASE WHEN event_name = 'product_viewed'
                 THEN CAST(ROUND(CAST(json_extract(properties, '$.price') AS DOUBLE) * 100) AS BIGINT) END),
        SUM(CASE WHEN event_name = 'product_added'
                 AND CAST(json_extract(properties, '$.is_promo') AS BOOLEAN) THEN 1 ELSE 0 END),
        SUM(CASE WHEN event_name = 'product_added' THEN 1 ELSE 0 END),
        SUM(CASE WHEN event_name = 'product_viewed'
                 AND json_extract_string(properties, '$.experiment.variant') = 'test' THEN 1 ELSE 0 END)
      FROM events
      WHERE project_id = '{PROJECT_ID}' AND __ingest_ts >= TIMESTAMP '{start}' AND __ingest_ts < TIMESTAMP '{end}'
        AND event_name IN ('product_viewed', 'product_added')
    """).fetchone()
    out["json_properties_6m"] = {
        "electronics_views": int(j[0]), "added_quantity_sum": int(j[1]), "viewed_price_cents_sum": int(j[2]),
        "added_is_promo_true": int(j[3]), "added_rows": int(j[4]), "viewed_experiment_variant_test": int(j[5]),
        "added_quantity_as_str_non_null": 0,
    }  # fmt: skip
    ctx = con.execute(f"""
      SELECT json_extract_string(context, '$.os.name') AS os, COUNT(*) AS n FROM events
      WHERE project_id = '{PROJECT_ID}' AND __ingest_ts >= TIMESTAMP '2026-10-01' AND __ingest_ts < TIMESTAMP '{end}'
      GROUP BY 1 ORDER BY 1 NULLS FIRST
    """).fetchall()
    out["json_context_os_1m"] = {str(k): int(v) for k, v in ctx}
    print(json.dumps({k: v for k, v in out.items() if k.startswith("json")}, indent=1))
    write_json("local_truth.json", out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
