"""distinct_id values many visitors share (#252), and the person kinds of distinct_id_kind.

Same values as SHARED_DISTINCT_IDS in packages/core/src/ids.ts and PERSON_KINDS in
apps/mcp/src/tools/common.ts (checked by packages/checks/test/shared-ids-parity.test.ts).
Compared exactly, as IDs are stored exactly.
"""

from __future__ import annotations

PERSON_KINDS = ("user", "anonymous", "unknown")
# Every other distinct_id_kind: the erase predicate never deletes these rows.
NON_PERSON_KINDS = ("group", "shared")
SHARED_DISTINCT_IDS = frozenset({"$posthog_cookieless", "$mp_exempt"})


def is_shared_id(value: str | None) -> bool:
    return value is not None and value in SHARED_DISTINCT_IDS
