# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb>=1.1,<2"]
# ///
"""Runs the analysis quality check's SQL over the rows the Worker stored.

usage: uv run --script harness/quality/evaluate.py <dir>
       uv run --script harness/quality/evaluate.py <dir> --sql "<one query>"   (prints up to 200 rows)
  <dir>/events.jsonl, <dir>/edges.jsonl   stored rows, one JSON object per line
  <dir>/queries.json                      [{"id": ..., "sql": ...}]
  -> <dir>/results.json                   [{"id": ..., "rows": [[...]]} | {"id": ..., "error": ...}]

The SQL is written for Basin SQL as docs/guides/sql-guide.md teaches it. DuckDB stands in for
it here, with the functions the guide uses emulated to behave the same way: the typed JSON
getters return NULL when the value has another type, and `approx_distinct` is exact. DuckDB
accepts more SQL than Basin SQL does, so a query passing here is not proof that Basin SQL runs it.
"""
import datetime
import decimal
import json
import pathlib
import sys

import duckdb

# `__ingest_ts` is in a live dump (cli/quality-basin.ts) and missing from the Worker replay's rows.
EVENTS = {
    "__ingest_ts": "TIMESTAMP",
    "project_id": "VARCHAR", "event_id": "VARCHAR", "received_at": "TIMESTAMP",
    "occurred_at": "TIMESTAMP", "original_at": "TIMESTAMP", "sent_at": "TIMESTAMP",
    "time_basis": "VARCHAR", "event_kind": "VARCHAR", "event_name": "VARCHAR",
    "view_name": "VARCHAR", "page_host": "VARCHAR", "page_path": "VARCHAR",
    "referrer_host": "VARCHAR", "distinct_id": "VARCHAR", "distinct_id_kind": "VARCHAR",
    "user_id": "VARCHAR", "anonymous_id": "VARCHAR", "session_id": "VARCHAR",
    "platform": "VARCHAR", "os_name": "VARCHAR", "os_version": "VARCHAR",
    "app_version": "VARCHAR", "country_code": "VARCHAR", "properties": "JSON", "traits": "JSON",
    "context": "JSON", "source_protocol": "VARCHAR", "sdk_name": "VARCHAR",
    "sdk_version": "VARCHAR", "normalization_version": "INTEGER",
}
EDGES = {
    "__ingest_ts": "TIMESTAMP",
    "project_id": "VARCHAR", "from_id": "VARCHAR", "to_id": "VARCHAR",
    "received_at": "TIMESTAMP", "occurred_at": "TIMESTAMP", "event_id": "VARCHAR",
    "edge_type": "VARCHAR", "source_protocol": "VARCHAR", "normalization_version": "INTEGER",
}
GETTERS = {
    "str": ("('VARCHAR')", "json_extract_string(j, {p})"),
    "int": ("('BIGINT', 'UBIGINT')", "CAST(json_extract_string(j, {p}) AS BIGINT)"),
    "float": ("('BIGINT', 'UBIGINT', 'DOUBLE')", "CAST(json_extract_string(j, {p}) AS DOUBLE)"),
    "bool": ("('BOOLEAN')", "CAST(json_extract_string(j, {p}) AS BOOLEAN)"),
}

# The stored `__ingest_ts` where there is one; otherwise Pipelines' stamp, shortly after `received_at`.
INGEST_TS = "COALESCE(__ingest_ts, received_at + INTERVAL '2 seconds') AS __ingest_ts"


def connect(directory: pathlib.Path) -> duckdb.DuckDBPyConnection:
    con = duckdb.connect(":memory:")
    # Stored timestamps are UTC, as on R2 SQL: `now()` must not shift by the local offset.
    con.execute("SET TimeZone = 'UTC'")
    con.execute("CREATE SCHEMA hapsu")
    con.execute(
        f"CREATE TABLE hapsu.events AS SELECT {INGEST_TS}, "
        "* EXCLUDE (__ingest_ts) REPLACE (CAST(properties AS VARCHAR) AS properties, CAST(traits AS VARCHAR) AS traits, "
        "CAST(context AS VARCHAR) AS context) "
        f"FROM read_json('{directory / 'events.jsonl'}', format='newline_delimited', columns={EVENTS!r})"
    )
    con.execute(
        f"CREATE TABLE hapsu.identity_edges AS SELECT {INGEST_TS}, * EXCLUDE (__ingest_ts) "
        f"FROM read_json('{directory / 'edges.jsonl'}', format='newline_delimited', columns={EDGES!r})"
    )
    for name, (types, extract) in GETTERS.items():
        overloads = []
        for depth in (1, 2, 3):
            args = ["a", "b", "c"][:depth]
            path = "'$' || " + " || ".join(f"""'."' || {arg} || '"'""" for arg in args)
            overloads.append(
                f"(j, {', '.join(args)}) AS CASE WHEN json_type(CAST(j AS JSON), {path}) IN {types} "
                f"THEN {extract.format(p=path)} END"
            )
        con.execute(f"CREATE MACRO json_get_{name}" + ", ".join(overloads))
    con.execute("CREATE MACRO approx_distinct(x) AS COUNT(DISTINCT x)")
    return con


def plain(value):
    if isinstance(value, decimal.Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, (datetime.datetime, datetime.date)):
        return value.isoformat()
    return value


def main() -> int:
    directory = pathlib.Path(sys.argv[1])
    con = connect(directory)
    if len(sys.argv) > 3 and sys.argv[2] == "--sql":
        cursor = con.execute(sys.argv[3])
        print("\t".join(column[0] for column in cursor.description))
        for row in cursor.fetchmany(200):
            print("\t".join("" if v is None else str(plain(v)) for v in row))
        return 0
    results = []
    for query in json.loads((directory / "queries.json").read_text()):
        try:
            rows = con.execute(query["sql"]).fetchall()
            results.append({"id": query["id"], "rows": [[plain(v) for v in row] for row in rows]})
        except duckdb.Error as error:
            results.append({"id": query["id"], "error": str(error)})
    (directory / "results.json").write_text(json.dumps(results, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
