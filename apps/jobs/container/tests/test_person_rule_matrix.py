"""#252 review F5: the erase predicate, evaluated row by row over the shared matrix.

The same rows are evaluated for the counting rule (apps/mcp personRowsSql) by
apps/mcp/test/tools/person-rule-matrix.test.ts. The expected values for a NULL or unexpected
distinct_id_kind differ between the two BY DESIGN (spec 6.4, PM decision): erasure erases such a
row, because under-deletion is the worse error, while counting keeps person kinds only.
"""

from __future__ import annotations

import json
from pathlib import Path

import pyarrow as pa
import pytest

from hapsu_jobs.gdpr_predicate import Target, events_match, project_sets
from hapsu_jobs.shared_ids import NON_PERSON_KINDS, PERSON_KINDS, SHARED_DISTINCT_IDS

MATRIX = json.loads(Path(__file__).with_name("person_rule_matrix.json").read_text())["rows"]


def test_matrix_covers_every_kind_every_shared_id_null_and_an_unexpected_kind():
    kinds = {r["distinct_id_kind"] for r in MATRIX}
    assert set(PERSON_KINDS) | set(NON_PERSON_KINDS) <= kinds
    assert None in kinds
    assert kinds - set(PERSON_KINDS) - set(NON_PERSON_KINDS) - {None}  # an unexpected value
    assert {r["distinct_id"] for r in MATRIX if r["distinct_id"].startswith("$")} == set(SHARED_DISTINCT_IDS)


def test_null_and_unexpected_kinds_differ_from_the_counting_rule_by_design():
    differ = [r for r in MATRIX if r["erase"] != r["count"]]
    assert differ and all(r["distinct_id_kind"] not in (*PERSON_KINDS, *NON_PERSON_KINDS) for r in differ)
    assert all(r["erase"] and not r["count"] for r in differ)


@pytest.mark.parametrize("row", MATRIX, ids=lambda r: f"{r['distinct_id']}|{r['distinct_id_kind']}")
def test_erase_predicate(row):
    """The request names the row's distinct_id (both as distinct_id and as user_id)."""
    table = pa.table(
        {
            "project_id": ["p1", "p1"],
            "distinct_id": [row["distinct_id"], "someone-else"],
            "distinct_id_kind": pa.array([row["distinct_id_kind"], row["distinct_id_kind"]], type=pa.string()),
            "user_id": pa.array([None, row["distinct_id"]], type=pa.string()),
        }
    )
    sets = project_sets([Target("p1", row["distinct_id"], ["req"])])
    by_distinct_id, by_user_id = events_match(table, sets).to_pylist()
    assert by_distinct_id is row["erase"], row["note"]
    # A row naming the target in user_id under the same kind follows the same kind rule.
    assert by_user_id is (row["distinct_id_kind"] not in NON_PERSON_KINDS), row["note"]
