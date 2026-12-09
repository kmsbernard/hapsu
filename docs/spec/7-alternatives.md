# 7 Alternatives Considered and Positioning

> Part of the Hapsu spec. Overview, goals and decision history: [project brief](../hapsu-project-brief.md). The section number is a stable ID: code, tests and reports cite this file as `brief §7`.

> Written before the PoCs. At G1 (2026-12-03) every fallback named here was rejected for v0: Container DuckDB as query engine, a return to `olup/porcupine`, and the v3 two-table split.

| Alternative | Assessment & Rationale |
|---|---|
| **v3 (2-table + daily Maintenance + DO/Cron/KV)** | ~11 deployed components and 9 contracts—too complex for v0. Simplify v0 to Lean Basin and demote v3's sorting/physical-dedup pieces to a **v1+ scale module enabled only when empirical thresholds are crossed**. |
| **Local DuckDB stdio MCP (cloud ingest only)** | Simplest and $0 query cost, but rejected because it **lacks Remote MCP** (violates requirements) and hits local bandwidth limits (~10M–30M events/mo ceiling). |
| **Container DuckDB query (CF ingest + DuckDB)** | **PoC 1 fallback candidate.** Adopt only if Basin SQL fails on `400` rejections or performance (supports read-only catalog tokens, views, and macros). |
| **VPS + Rust + DuckLake single container** | First choice if vendor neutrality (`docker run`) is paramount. However, carries heavy 4 GB OOM, WAL, SQLite backup, and HTTPS ops burden and strongly overlaps with `olup/porcupine`. |
| **`cliftonc/icelight`** (MIT, 16 stars) | Self-described "example project" with Workers + Basin + Drizzle Cube + dashboard + MCP. Lacks PostHog protocol, identity merging, and TTL/GDPR so not a fork base—**reference/borrow only its launch/teardown patterns and Basin plumbing**. |
| **`sidequery/hogflare`** (Rust Worker, 33 stars) | PostHog-compatible ingest + Persons DO + R2 Iceberg + dashboard/replay/flags. **No LICENSE file (legally cannot be forked/reused)** and lacks Segment and MCP. |
| **`olup/porcupine`** (Go, MIT, v0.25) | Embedded DuckDB + DuckLake, PostHog & Segment compatible, MCP, no UI—**virtually identical to the original VPS idea** (though explicitly notes acknowledged events can be lost on crash). Top candidate to evaluate if reverting to a VPS design. |
| **`pug-sh/pug`** (Go, AGPL-3.0 + CLA) | ClickHouse + NATS + Postgres + custom SDK + dashboard + built-in MCP. Requires operating 3 heavy auxiliary databases—different direction. |
| **`benvinegar/counterscale`** | Web analytics on CF Workers + Workers Analytics Engine (90-day retention, sampled). Unsuitable for product events, user timelines, or arbitrary JSON funnels. |
| **GCP (Cloud Run + BigQuery)** | Strong features (native JSON, auto-clustering, partition TTL, row deletes, views), but on-demand billing is on **uncompressed logical bytes** (a single 6-month JSON scan can blow through the 1 TiB free tier) and GCP/IAM onboarding friction is high. |
| **AWS (Lambda + Firehose + S3 Tables + Athena)** | Fragmented services, IAM complexity, and multi-axis billing yield the worst indie/open-source self-hosting DX. |
| **MotherDuck / ClickHouse Cloud** | MotherDuck Business $250/mo fixed and ClickHouse Cloud continuous ingest ~$70–160+/mo exceed cost targets. |
| **Original design + Railway / Fly.io PaaS** | Removes OS management and adds one-click deploy, but still leaves WAL/OOM/backup/compaction engineering and ops inside the app. |
| PostHog / Jitsu / RudderStack / Trench / OpenPanel / Aptabase | Heavy infrastructure (ClickHouse, Kafka, Postgres) or dashboard-centric designs misaligned with our goals. |
