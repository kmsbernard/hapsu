"""Cross-language parity check: loads chunks + manifest staged by X3 TS ImportStager
into a local PyIceberg SqlCatalog using X2's real `hapsu_jobs.import_load`."""

from __future__ import annotations

import json
import sys
from datetime import date, datetime
from pathlib import Path


def main() -> None:
    payload = json.loads(sys.stdin.read())
    src = payload["src"]
    if src not in sys.path:
        sys.path.insert(0, src)

    from pyiceberg.catalog.sql import SqlCatalog
    from pyiceberg.partitioning import PartitionField, PartitionSpec
    from pyiceberg.schema import Schema
    from pyiceberg.transforms import DayTransform
    from pyiceberg.types import (
        BooleanType,
        DoubleType,
        IntegerType,
        LongType,
        NestedField,
        StringType,
        TimestampType,
    )

    from hapsu_jobs import import_load
    from hapsu_jobs.config import CatalogConfig, Settings
    from hapsu_jobs.store import LocalStore

    tmp = Path(payload["tmp_dir"])
    import_dir = Path(payload["import_dir"])
    run_id = payload["run_id"]
    now = datetime.fromisoformat(payload["now"].replace("Z", "+00:00"))
    schema_dir = Path(payload["schema_dir"])

    type_map = {
        "string": StringType(),
        "json": StringType(),
        "timestamp": TimestampType(),
        "int32": IntegerType(),
        "int64": LongType(),
        "float64": DoubleType(),
        "boolean": BooleanType(),
    }

    def build_schema(table_name: str) -> Schema:
        spec = json.loads((schema_dir / f"{table_name}.json").read_text(encoding="utf-8"))
        fields = []
        fid = 1
        for col in spec["fields"] + spec.get("systemColumns", []):
            fields.append(
                NestedField(
                    field_id=fid,
                    name=col["name"],
                    field_type=type_map[col["type"]],
                    required=bool(col.get("required", False)),
                )
            )
            fid += 1
        return Schema(*fields)

    catalog = SqlCatalog(
        "hapsu_parity",
        uri=f"sqlite:///{tmp / 'catalog.db'}",
        warehouse=f"file://{tmp / 'warehouse'}",
    )
    catalog.create_namespace("hapsu")
    for tname in ("events", "identity_edges"):
        sc = build_schema(tname)
        ingest_id = sc.find_field("__ingest_ts").field_id
        pspec = PartitionSpec(
            PartitionField(
                source_id=ingest_id,
                field_id=1000,
                transform=DayTransform(),
                name="__ingest_ts_day",
            )
        )
        catalog.create_table(f"hapsu.{tname}", schema=sc, partition_spec=pspec)

    settings = Settings(
        catalog=CatalogConfig(
            kind="sql",
            uri=f"sqlite:///{tmp / 'catalog.db'}",
            warehouse=f"file://{tmp / 'warehouse'}",
        ),
        namespace="hapsu",
    )
    import_store = LocalStore(import_dir)
    lease_store = LocalStore(tmp / "gdpr")
    ctx = import_load.ImportContext(
        catalog=catalog,
        settings=settings,
        import_store=import_store,
        lease_store=lease_store,
        owner="parity-1",
        wall_clock=lambda: now,
    )

    plan1 = import_load.plan(ctx, run_id, now=now)
    loads = []
    for day_str in plan1["days"]:
        loads.append(import_load.load_day(ctx, run_id, date.fromisoformat(day_str), now=now, delete_chunks=False))
    fin1 = import_load.finalize(ctx, run_id, delete_manifest=False)

    # Second run against the exact same staged chunks must be a complete noop.
    ctx2 = import_load.ImportContext(
        catalog=catalog,
        settings=settings,
        import_store=import_store,
        lease_store=lease_store,
        owner="parity-2",
        wall_clock=lambda: now,
    )
    plan2 = import_load.plan(ctx2, run_id, now=now)

    events_arrow = catalog.load_table("hapsu.events").scan().to_arrow()
    edges_arrow = catalog.load_table("hapsu.identity_edges").scan().to_arrow()

    print(
        json.dumps(
            {
                "ok": True,
                "plan1": plan1,
                "loads": loads,
                "finalize1": fin1,
                "plan2": plan2,
                "events_rows": events_arrow.num_rows,
                "edges_rows": edges_arrow.num_rows,
                "event_ids": sorted(events_arrow.column("event_id").to_pylist()),
            }
        )
    )


if __name__ == "__main__":
    main()
