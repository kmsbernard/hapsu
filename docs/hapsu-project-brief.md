# Hapsu Project Brief — Cloudflare Serverless Variant (Lean Basin)

> Status: **Draft v4.6** (2026-11-29, reflecting **Day 0 smoke 9-check live pass `GO_POC1`** and **unifying v0 deployment on `hapsu cf` with edge-only Terraform examples separated** — empirically confirmed `__ingest_ts` partition pruning, ~2-minute visibility latency, `result.metrics` actual scan bytes, `1d` minimum snapshot retention, no `MIN_BY` support, etc.)
> **2026-12-04 amendment (human decision)**: the edge-only Terraform example (`examples/terraform-edge/`) is dropped from v0. Instead, `hapsu cf init` becomes a guided installer in the manner of a self-host installer: run in a terminal it asks its questions (every answer keeps a flag, so scripted and CI runs behave as before), sends the operator to the Cloudflare dashboard with the permissions pre-selected when a token has to be created, and offers edge hardening (custom domains, Cloudflare Access) as optional steps after the deploy (work plan D7–D10, all in v0; the command name `hapsu cf init` is kept). Until those steps exist, the manual procedure in `docs/guides/operations.md` is the supported path. Tokens were read only from environment variables; the guided flow may also read a pasted token, which relaxes that rule. Sections 4, 5, 6.6 and the references are updated; the v4.6 status line above is kept as written.
> **2026-12-04 amendment 2 (human decision)**: importing the history of an existing PostHog project is now in v0. "Bulk historical backfills" leaves the non-goals for PostHog only; the new Section 6.9 specifies a `hapsu import posthog` command that copies the events stored in a PostHog project (the last 365 days by default) into an existing instance, so an app that moves from PostHog to Hapsu keeps its history. Live forwarding from third-party integrations that send to PostHog (for example RevenueCat) is not covered. Sections 4, 5, 6.4, 6.6, 6.9, 8 and the references are updated (work plan X0–X5).
> **2026-12-04 amendment 3 (human decision)**: the component called `hapsu-jobs` is to be renamed **`hapsu-jobs`**, because with the import's load step it no longer only deletes: it is the one place that holds the R2 Admin token and changes the tables directly (TTL drop, GDPR rewrite, import load). The rename is work plan task X0 and has not been made yet; until it lands, this document and the code keep the name `hapsu-jobs` everywhere except Section 6.9 and the import bullet of Section 6.4, which already say `hapsu-jobs`.
> **2026-12-04 amendment 4 (human decision)**: PostHog history import (`hapsu import posthog`, Section 6.9) runs **remote-only on Cloudflare** inside `hapsu-jobs` (`ImportWorkflow` + `ImportContainer`) in v0 — there is no local export, normalization, or staging path in the CLI (`--from-files`, `--stage-only`, `--load-staged`, and local disk spooling are dropped from v0 for simplicity). The `hapsu-jobs` container image bundles a Node runtime + the shared TypeScript normalizer (`stage.mjs`) alongside PyIceberg so `ImportWorkflow` stays a pure orchestrator and executes stateless day batches (`export → stage → load → watermark`) entirely in Cloudflare. `POSTHOG_API_KEY` is stored temporarily as an optional `hapsu-jobs` Cloudflare Worker Secret (injected only into Node stager `exec()` calls, redacted from all output, and removable via `--cleanup-secret` after PostHog retirement), relaxing the earlier rule that the PostHog key is never stored at rest. Sections 6.4, 6.7, 6.9, and References are updated.
> Legend: **[Confirmed]** denotes finalized product/scope decisions; **[CF Change]** denotes design/goal adjustments for extreme simplicity and zero-ops serverless operation; **[Proposed]** denotes recommended choices to freeze after PoC validation.

> **Lean Basin Architecture at a Glance (distilled from v3)**
>
> - **Deployed components**: **4** always-on serverless components (`hapsu-ingest` Worker · `2 Basin Pipelines sets / 2 Iceberg tables` · `hapsu-mcp` Worker · `Basin SQL`) + **1** periodic weekly cleanup job (`hapsu-jobs`, weekly Workers Cron Trigger → **Cloudflare Workflows + Cloudflare Containers** scale-to-zero, 100% self-contained in Cloudflare: ultra-lightweight TTL drop + weekly GDPR batch when requests accumulate).
> - **Cross-component contracts**: **0** (no two-table split, no watermarks, no `UNION ALL`, no automatic CTE injection, no Metadata DO / 5-min metadata Cron / KV; zero custom stateful code except the per-write-key byte quota DO).
> - **Core kept intact**: Name `Hapsu` + MIT license, **Remote MCP [Confirmed]**, **2 v0 adapters: Segment + PostHog (shared across React Native + Python server SDKs) [Confirmed]**, canonical event schema, identity resolution (`identity_edges`), 365-day TTL + weekly GDPR user deletion, standard Apache Iceberg + R2 (zero egress).
> - **Goals relaxed for simplicity**: (1) **`at-least-once`** duplicate model (unique-user funnels/retention are exact; counts/sums use `event_id` distinct/collapse when needed), (2) accept unsorted timelines (a few to tens of seconds, **default 7-day range**), (3) on-demand metadata via Basin SQL + Workers Cache API (5–15 min cache on a custom domain, <1 cent per call), (4) **single query engine locked to Basin SQL** (fall back to Container DuckDB only if it fails PoC 1).
> - **Non-dead-end scale path**: If empirical thresholds are exceeded (timeline p95 > 30 s, duplicate rate > 1%, monthly scan cost > $20, or HTTP `400` budget rejections on hundreds of millions of JSON rows), keep the existing `events` table as `events_landing` and add a `curated` table + daily sort/dedup module alongside it (zero changes to the ingest path).

---

## 1. Project Name and License

**Hapsu (합수)** [Confirmed] · License: **MIT** [Confirmed]

- Meaning: Korean for the confluence where streams merge into one—reflecting multiple SDK protocols flowing into a single canonical event schema.
- Checked (as of 2026-11-28):
  - No `hapsu` package exists on `crates.io` or `npm`.
  - `github.com/hapsu` is taken; `github.com/hapsu-dev` is available. Use a personal repo or the `hapsu-dev` organization.
- Not checked: domains, trademarks (verify later if needed).

---

## 2. One-Line Definition

An open-source, **serverless self-hosted** event collector built for AI agents to analyze over **Remote MCP**. It ingests events from multiple client and server SDKs through a Cloudflare Workers adapter layer, stores them in a single canonical event schema on **Cloudflare Basin (Apache Iceberg on R2)**, and queries them with **Basin SQL**. (MCP is read-focused; writes are optional.) [CF Change]

---

## 3. Background

- We need a self-hosted event collector to replace PostHog.
- Human-facing web dashboards are not needed; the primary consumers of the data are AI agents.
- Existing alternatives (self-hosted PostHog, Jitsu, RudderStack, OpenPanel, Pug, etc.) carry heavy operational dependencies (Kafka, NATS, Redis, ClickHouse, Postgres) or center on dashboards.
- **Burden and overlap of a single-container VPS option**: A VPS + Rust + DuckLake single container is vendor-neutral, but forces operators to manage VPS instances, disks, OOMs, SQLite backups, WAL crash recovery, and HTTPS certificates—and heavily overlaps with `olup/porcupine` (Go + DuckLake, MIT, v0.25).
- **Lean Basin positioning** [CF Change]: Give external self-hosters *"an ultra-simple PostHog/Segment alternative for AI agents that deploys into your own Cloudflare account in 5 minutes via a CLI wizard—with no stateful servers, databases, backups, or external crons."* It fills the gap left by existing Cloudflare projects (`cliftonc/icelight` is a BI/dashboard example; `sidequery/hogflare` has no LICENSE, is PostHog-only, and has no MCP): **multi-SDK adapters (Segment + PostHog, mobile + Python server) + canonical schema + identity merging + Remote MCP + weekly TTL/GDPR**.

---

## 4. Goals

1. **Agent-First & Remote MCP** [Confirmed]: Minimize human UI and provide **Remote MCP (Streamable HTTP)** as the primary interface. Agents must be able to handle both **per-user timeline tracing/debugging (default 7 days)** and **multi-month funnel, retention, and segment aggregations over arbitrary JSON properties (including identity merging)**.
2. **Canonical Event Schema** [Confirmed]: Store all events in a single canonical schema.
3. **Multi-SDK Client & Server Support (Adapter Layer)** [Confirmed]: Support **both Segment and PostHog protocols in v0** through an adapter layer so React Native mobile apps and **Python backend servers** can drop right in, while making it easy to swap or add other SDKs later.
4. **Single Query Engine & Open Format** [CF Change]: Standardize on **Basin SQL** as the single query engine so agents only deal with one SQL dialect. Store data in standard **Apache Iceberg (Parquet) on R2** (zero egress) to eliminate data lock-in. *(Fall back to `Container DuckDB` only if Basin SQL fails PoC 1 criteria.)*
5. **Extreme Simplicity & Zero-Ops Self-Hosting** [CF Change]: Operate on 4 Cloudflare managed components with no custom stateful code (other than the per-write-key byte quota DO), no always-on containers, no external Cron, and no KV. Deploy, upgrade, and tear down on an existing Workers Paid account through a single `npx hapsu cf` path (~5 minutes for initial deploy after entering tokens; external edge hardening such as custom domains and Cloudflare Access is documented as a manual procedure and is to be offered through optional guided steps of `hapsu cf init` (v0; work plan D7–D10)).
6. **Low-Cost Serverless Operation** [CF Change]: Build in **TypeScript on Cloudflare Workers** to minimize idle fixed costs (targeting ~$6/month at 10M events/month and ~$15–44/month at 100M events/month).
7. **Incremental Scale-Up** [CF Change]: Comfortably handle **millions to tens of millions of events per month** on v0 (Lean Basin) with no server sizing, and scale beyond 100M/month by adding a separate curation module when empirical scan-cost or latency thresholds are crossed—without touching the ingest path.
8. **Keep History When Moving Off PostHog** [Confirmed 2026-12-04]: An app that already sends to PostHog moves to Hapsu by changing its SDK `host`, and one CLI command copies the events its PostHog project already holds into the same tables, with the same schema and query rules as live rows (Section 6.9).

---

## 5. Non-Goals

- Human-facing analytics UIs such as web dashboards, charts, or funnel builders.
- Non-ingestion PostHog features: feature flags, session replay (including `$snapshot`), surveys, etc.
- CDP routing to multiple destinations. Segment's `integrations` field is ignored.
- Simultaneous support for multiple DB backends, multi-cloud deployments, or dual query engines [Confirmed / CF Change].
- 100% vendor-neutral on-premises deployment [CF Change] *(data portability is preserved via standard Iceberg + zero-egress R2)*.
- **Full-stack v0 Terraform templates** [CF Change]: As of Cloudflare Terraform Provider `v5.29.0`, there is no Containers Application resource and `cloudflare_r2_data_catalog.maintenance_config` is read-only. For v0, `hapsu cf` is the sole deployment path; no Terraform is shipped, not even an edge-hardening example (dropped 2026-12-04) *(full-stack Terraform: re-evaluate in v1)*.
- **Sub-10-second real-time queries, zero physical duplicates, and daily `SORTED BY` rewrites** [CF Change]: v0 explicitly accepts **~2-minute ingest latency (60 s roll + ~60 s commit propagation)**, an `at-least-once` duplicate model, and unsorted scans (7-day default timeline) to keep cross-component contracts at zero. *(Add as a v1+ scale module if needed.)*
- Multi-tenant security isolation (row-level security across projects). [Confirmed] Multi-project support is for organizational convenience, not a security boundary.
- **Bulk historical backfills from anything other than a PostHog project** (Segment replays, warehouse dumps, other analytics tools). [Confirmed] Importing a PostHog project's stored events is in v0 (Section 6.9, human decision 2026-12-04).
- **Migrating PostHog state other than events**: persons and person properties, cohorts, insights, dashboards, feature flags, experiments, surveys and session recordings. Third-party integrations that send to PostHog (for example RevenueCat) are not redirected to Hapsu either; what they already stored in PostHog is imported like any other event. [Confirmed 2026-12-04]
- **Materialized latest-user-properties views** (`traits`, latest `$set` state) and **group analytics** (`$groups`, `group`). [Confirmed]
- Transitive user-to-user merging via `alias` / `$create_alias`. [Proposed]
- Building custom client SDKs. [Proposed]
- Self-managing message brokers like Kafka. [Confirmed]

---

## 6. Requirements

### 6.1 Architecture

**v0 Baseline — "Lean Basin + Weekly TTL/GDPR Cleanup Job" (4 always-on components · 0 cross-component contracts)** [CF Change]

```text
[Client SDKs / Servers]
        │ (HTTPS, Cloudflare Edge automatic TLS)
        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 1) Public Ingest Worker: hapsu-ingest (stateless except quota DO;          │
│                                        holds no R2 token)                  │
│    ├─ Per-key byte quota DO (8 MB chunk leases) + Rate Limiting (bursts)   │
│    ├─ Decompressed gzip size cap (5 MB) · batch & property caps            │
│    ├─ Adapter layer (Segment + PostHog · RN/Python) + client-only cf Geo   │
│    ├─ Promoted-column extraction + stream schema pre-validation before     │
│    │  send()                                                               │
│    ├─ Pipelines binding #1 (events_stream) ─────────▶ Basin Pipelines #1   │
│    └─ Pipelines binding #2 (identity_edges, identify only) ─▶ Pipelines #2 │
└────────────────────────────────────────────────────────────────────────────┘
                                        │ (60 s roll · measured visibility ~2 min)
                                        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 2) R2 + Basin Catalog (Apache Iceberg v2, auto binpacking · 1d snapshots)  │
│    ├─ events         (Pipelines #1 write · day(__ingest_ts) daily parts)   │
│    └─ identity_edges (Pipelines #2 write · compact identify-only table)    │
└────────────────────────────────────────────────────────────────────────────┘
         ▲                                                      ▲
         │ (Read-only queries)                                  │ (Weekly Cron → CF Workflows + Containers)
┌────────┴──────────────────────────────────┐    ┌──────────────┴───────────────────────────────┐
│ 3) Private Remote MCP Worker: hapsu-mcp   │    │ 5) Cleanup Job: hapsu-jobs (CF Containers)│
│    (Separate host + CF Access / OAuth)    │    │    (scale-to-zero · PyIceberg · CF Secrets)  │
│    ├─ Remote MCP (Streamable HTTP)        │    │    ├─ [Ultra-light] Weekly: metadata drop of │
│    ├─ 4) Basin SQL REST API (Read-Only)   │    │    │  partitions > 365 days (0 rewrites,~10s)│
│    ├─ EXPLAIN pre-block + actual metrics  │    │    └─ [Weekly batch] GDPR delete (R2 queue): │
│    └─ Workers Cache API (custom domain)   │    │       Workflows per-partition resume +       │
└───────────────────────────────────────────┘    │       compaction OFF → 2-phase CoW → ON      │
                                                 └──────────────────────────────────────────────┘
```

- **Why this architecture is radically simple and resilient**:
  1. **Stateless (except the quota DO) & 100% self-contained in Cloudflare**: Eliminating Metadata DOs, 5-minute metadata Crons, KV, watermarks, local WALs, and external CI (GitHub Actions) structurally removes failure modes such as deploy restarts, cancelled `waitUntil`s, metadata drift, and stalled watermarks from failed daily jobs. The sole exception is `hapsu-ingest`'s per-key byte quota Durable Object (`WriteKeyQuota`, SQLite counter-only). Worker isolates do not call the DO per request; they lease 8 MB chunks (`QUOTA_CHUNK_BYTES`) and decrement locally, so most requests incur zero DO round-trips. No event payloads, raw keys, or IPs are stored in the DO, preserving the stateless principle everywhere else.
  2. **Agents query two real tables, not virtual CTEs**: Querying `events` and `identity_edges` directly prevents `UNION ALL` boundary gaps and double-counting bugs.
  3. **Complete isolation between Ingest and MCP Workers**: Two deployments from the same codebase cost almost nothing extra while keeping the R2 Admin token required for Basin SQL completely isolated from the public ingest endpoint (`hapsu-ingest`).
  4. **Only TTL and GDPR live in an external weekly job**: By not pursuing `SORTED BY` rewrites or physical deduplication (`W=7d`), automatic compaction can stay enabled normally. TTL is a ~10-second metadata drop, and rare GDPR deletions queue requests in an R2 object and process them safely once a week via two-phase commit with compaction temporarily paused. *(Day 0 empirically verified: per-table compaction OFF/ON, `1d` snapshot expiration, two-phase commit passed, and PyIceberg falls back to CoW; concurrent snapshot-change conflicts over a >150 s prepare window are further verified in PoC 3.)*

---

### 6.2 Adapter Layer

Build a protocol-agnostic adapter interface on **Cloudflare Workers (TypeScript + lightweight router such as Hono)** supporting **both Segment and PostHog adapters in v0**, enabling drop-in adoption for React Native apps and Python backend servers.

**Mandatory Requirements**
- Must support SDKs usable from React Native apps and **Python backend servers**. [Confirmed]
- Initial event sources are **React Native mobile apps + Python backend servers**. [Confirmed]
- **Adapters included in v0** [Confirmed]: Include both **Segment + PostHog** in v0 (each supporting both RN mobile and Python server SDKs). A custom native JSON endpoint remains a v1+ candidate if needed.
- Preserve the adapter-layer interface so additional SDK adapters can be swapped in or added easily in v1+. [Confirmed]

**v0 Adapter Specification (Segment + PostHog · Shared for RN & Python Server)**

| Adapter | Target SDKs (License) | Endpoints · Auth · Auxiliary Calls | Notes & Verification Items |
|---|---|---|---|
| **Segment** | **RN**: `@segment/analytics-react-native` (MIT, pinned to 2.24.x)<br>**Python**: `segment-analytics-python` (MIT) | `POST /v1/b` (RN), `POST /v1/batch` (Python, custom `host`, `gzip=True`), web (`analytics.js`) uses `POST /v1/{t,i,p,s,g,a}`. Accept `writeKey` in **both Basic Auth and request body**. Return minimal config on `GET /v1/projects/:writeKey/settings` | Path suffixes for RN `proxy` (`/b`) and `cdnProxy` (`/projects/:writeKey/settings`) depend on `useSegmentEndpoints: true`, and only `https://` is allowed by default (local HTTP requires `allowInsecureProxy: true`; document in README and recommend `defaultSettings`). Verify `integrations["Segment.io"]` in settings response (omitting `httpConfig` uses SDK defaults for retry and 4xx discard). **Drop repeated RN `context.traits` after `identify` by default.** Python checks `200` for success; stringify numeric `user_id`. Not supported in Expo Go |
| **PostHog** | **RN**: `posthog-react-native` **pinned to latest 4.x**<br>**Python**: `posthog` **pinned to 7.x (V0 mode, e.g., 7.91.4)** *(8.x sends Capture v1 only; defer along with RN 5.0)* | **`POST /batch/` (primary)** and `/capture/`, web (`posthog-js`) uses `/e/`, `api_key` in body, `gzip` compression and query params supported. Static responses for auxiliary calls (`/flags`, `/decide`, remote config, surveys). Drop session replay (`$snapshot`) immediately on receipt | **Capture v1 (RN 5.0 / Python 8.x) deferred to follow-up.** For legacy batch `distinct_id`, prefer top-level, fall back to `properties.distinct_id` (quarantine if both exist and differ). Emit `identity_edges` only on `$identify` (`$anon_distinct_id → distinct_id`). Move allowlisted device/OS/app `$` keys out of `properties` and normalize into Segment paths under `context` (do not duplicate). Handle legacy `offset` and `$ignore_sent_at`. Easy RN setup including Expo Go (single `host`) |

**Common Adapter Rules** [Proposed]
1. **Responsibilities and field hygiene**:
   - Path/response conformance and credential extraction (Basic Auth and body `writeKey`/`api_key`—strip body keys from logs).
   - **Gzip decompression & zip-bomb defense**: Stream-decompress `Content-Encoding: gzip` in the Worker and enforce the size cap (5 MB) on **decompressed bytes**, aborting immediately on overflow.
   - **Field & string hygiene**: Map Segment `screen`/`page` `name` → `view_name`; losslessly stringify numeric IDs (quarantine numbers outside JS safe-integer range, objects/arrays, or whitespace-only IDs; preserve case and leading zeros); convert empty strings to `NULL`; replace invalid UTF-8, unpaired surrogates, and NUL bytes; lowercase enums (`platform`/`os_name`/`event_kind`/`source_protocol`); allow only JSON objects in `properties`/`context`/`traits` (wrap arrays/scalars as `{"value": ...}`). Drop Segment `_metadata`, per-event `integrations`, repeated `context.traits` (by default), and PostHog `$snapshot`.
   - **Client-only `request.cf` Geo enrichment**: Apply free `request.cf` Geo (`country_code` ISO alpha-2 uppercase, `T1`/`XX` → NULL; city/region in `context.hapsu.geo.*`) **only to client SDK requests (determined via Segment `context.library` / PostHog `$lib`)**. Applying it to Python backend server requests would pollute every server event's `country_code` with datacenter locations.
2. **Error response policy (top-priority contract test freeze)**:
   - Invalid auth key: `401` *(Caution: returning `401` for a revoked write key can cause infinite retries in older RN SDKs; record actual Segment & PostHog RN/Python retry behavior for `401`/`400`/`413`/`429`/`503` via contract tests before freezing policy.)*
   - Abuse / transient failures (per-key byte quota or Workers Rate Limiting exceeded, quota DO or Pipelines outage): `429` or `503`
   - Per-event validation failure: **quarantine the individual event and return `200` for the batch** (4xx drops valid sibling events in the batch; 5xx triggers infinite retries of poison batches).
3. **Schema pre-validation (CF mandatory)** [CF Change]: Basin Pipelines **silently drops** schema-violating events after returning `send()` success, with no dead-letter queue. Therefore `hapsu-ingest` enforces identical type, `required`, and size validation plus 5 MB chunking right before `send()`.
4. **Missing or oversized identifier rule**: If `distinct_id` cannot be resolved or exceeds the length limit (e.g., 200 chars), **quarantine the event instead of truncating** (truncation merges distinct users).
5. **Input & abuse caps**: Enforce decompressed body size (≤ 5 MB), events per batch (default 1,000), total output bytes per request, and JSON depth/size limits. Because **Workers Rate Limiting bindings** are approximate and per-Cloudflare-colo, they cannot act as a strict spend cap and are kept only to shed large bursts. Strict per-key spend caps are enforced by the **Durable Object byte quota (`WriteKeyQuota`)** (UTC daily and hourly budgets measured on uncompressed output bytes actually sent to both streams after normalization and pre-validation, leased in 8 MB chunks per isolate). When exceeded, return HTTP `429` (`{"error":"quota_exceeded"}`) with a `Retry-After` header (seconds until window reset, capped at 60 s). During a DO outage, keys with a prior valid lease receive an emergency allowance of 1 chunk (8 MB) per isolate per hour before returning `503` (`quota_unavailable`).
6. **Two-tier contract testing**:
   - Every-commit CI: Replay real recorded Segment & PostHog RN/Python SDK fixtures in Miniflare (`vitest-pool-workers`).
   - On SDK version bumps: Run live tests against a local Worker for Python (`segment-analytics-python`, `posthog` 7.x). Because Node mocks fabricate native `context` for **RN (`@segment/analytics-react-native`, `posthog-react-native`)**, record real payloads and per-status retry behavior once per SDK version on a real device or emulator/simulator and freeze them as fixtures.

---

### 6.3 Canonical Event Schema (Cross-Reviewed Freeze: Fable 5.2 + Codex Astra 6.2)

> **Immutable Stream Schema Principle**: Basin Pipelines stream schemas cannot be modified after creation, so all column `NOT NULL / NULL` contracts and row-level Segment ↔ PostHog mapping rules must be frozen before creating production streams. To avoid SQL reserved-word collisions (`timestamp`, `type`) and agent confusion, use `occurred_at`, `event_kind`, `event_name`, and `view_name`.

**Three Core Models**

| Model | Requirements |
|---|---|
| Identity (`distinct_id` + `distinct_id_kind`) | Define `distinct_id` as **the single primary identifier for user filtering, aggregation, and joins** (Segment `COALESCE(user_id, anonymous_id)`, PostHog raw `distinct_id`), paired with **`distinct_id_kind` (`user` / `anonymous` / `unknown`)**. Populate `user_id` / `anonymous_id` only when explicitly provided by the payload and **prohibit filtering on them alone** (static warning in `run_sql`). |
| Time (upper/lower invariant + UTC) | Store `original_at`, `sent_at`, and `received_at`, and derive `occurred_at` and `time_basis` using the decision table below. Enforce **the invariant `received_at - 30 days <= occurred_at <= received_at + 5 minutes`** to block 1970/future clock pollution. **Day 0 empirically confirmed**: Only Pipelines' auto-injected **`__ingest_ts`** (`day(__ingest_ts)` partition key) triggers manifest/partition-level pruning (`received_at` alone only prunes via data-file stats). Lock the safe agent partition-pruning range to: **`occurred_at ∈ [a, b)` → `__ingest_ts >= a - 5 min AND __ingest_ts < b + 30 days + 10 min`**. |
| Idempotency (`at-least-once` + revenue collapse rule) [CF Change] | Use `(project_id, event_id)` as the sole deduplication key (duplicate rows can differ in `occurred_at`/`received_at`, so never key on `(event_id, occurred_at)`). When a client ID (`messageId`/`uuid`) is absent, generate a deterministic hash (`h1:`) **only if an original timestamp is present**; otherwise generate a random UUID (`r1:`) to avoid under-counting legitimate rapid clicks. Storage formally guarantees **`at-least-once`**: unique-user metrics (funnels, retention) are exact as-is; **counts use `COUNT(DISTINCT event_id)` / `APPROX_DISTINCT(event_id)`**; and **sums (such as revenue) must first collapse to 1 row per `event_id` (`QUALIFY ROW_NUMBER() ... = 1` or a `GROUP BY event_id` subquery) before summing**. |

**Time Calculation Decision Table (`occurred_at` · `time_basis`)** [Confirmed Proposal]

| `original_at` | `sent_at` (event-level preferred, else batch-level) | `occurred_at` (UTC analysis timestamp) | `time_basis` |
|---|---|---|---|
| Present | Present (and PostHog `$ignore_sent_at` is false) | `received_at - (sent_at - original_at)` *(if `> received_at`, reset to `received_at` → `reset_future`; if `< received_at - 30d`, reset to `received_at` → `reset_past`)* | `corrected` / `reset_future` / `reset_past` |
| Present | Absent (or `$ignore_sent_at=true`) | `original_at` *(if `> received_at + 5m`, `reset_future`; if `< received_at - 30d`, `reset_past` — always reset to `received_at` rather than clamping to the boundary)* | `client` / `reset_future` / `reset_past` |
| Absent / parse failure / out of range | Any | `received_at` *(store `original_at = NULL` on parse failure or out-of-range year; do not quarantine)* | `received` / `invalid` |

- Interpret ISO timestamps without a timezone offset as UTC. If PostHog legacy `offset` (ms) is present without `timestamp`, compute `original_at = sent_at - offset`.
- **Deterministic hash `event_id` (`h1:`) inputs**: `project_id`, `source_protocol`, `distinct_id`, `event_kind`, original event name, raw `original_at` string, and key-sorted canonical JSON (`properties` + `traits`). (Exclude `received_at`, `sent_at`, `occurred_at`, `context`, and Geo. However, page, campaign, and group keys moved into `context` from PostHog are part of the event content and remain in the hash input—two pageviews at the same timestamp with different URLs are distinct events. Values that distinguish events live in a dedicated `about` hash input separate from `properties` so no user property name can collide with them. By the same principle, Segment includes `groupId`, `previousId`, page URL/path, `category` on `page`/`screen` calls, and `anonymousId` when sent alongside `userId` in `about`—so two unnamed `page` calls differing only in `context.page` URL, or two `group` calls differing only in `groupId`, remain distinct. Privacy settings are applied after hashing and do not alter `event_id`. If `original_at` is absent, always issue a random `r1:` ID.)

**Final Recommended Schema — `events` Table (30 user stream columns + Pipelines auto column `__ingest_ts` = 31 physical columns, Pipelines #1 / Apache Iceberg v2)** [CF Change]

*(Removed `raw` column to avoid PII duplication and 2x pipeline billing; if needed for adapter debugging, add a separate 7-day `events_raw` table. Day 0 checks 1, 2, and 9 confirmed: Pipelines auto-injects system column #1 `__ingest_ts` (`timestamp`, partitioned by `day(__ingest_ts)`), the 4 timestamp columns map to Iceberg `timestamp` (UTC microseconds), the 3 `json` columns map to Iceberg `string` without double-encoding, and all column names work unquoted.)*

| Column | Type (Iceberg Physical) | Null | Description |
|---|---|---|---|
| *(`__ingest_ts`)* | *`timestamp` (auto-injected)* | *`NOT NULL`* | *Basin Pipelines automatic system column. Physical partition (`day(__ingest_ts)`), manifest pruning, and TTL drop key. Range predicate required on all `events` queries* |
| `project_id` | `string` | `NOT NULL` | Project resolved from the authenticated write key (organizational label, not a security boundary) [Confirmed] |
| `event_id` | `string` | `NOT NULL` | Sole deduplication key. Client-issued (`messageId`/`uuid`, hashed if >128 chars) or generated (`h1:`/`r1:`) |
| `received_at` | `timestamp` (UTC) | `NOT NULL` | Worker receive time (UTC). Basis for clock-skew invariants and `identity_edges` first-link ordering *(use `__ingest_ts` for partition pruning)* |
| `occurred_at` | `timestamp` (UTC) | `NOT NULL` | Corrected and validated event timestamp (UTC, analysis basis). Guaranteed `received_at - 30d <= occurred_at <= received_at + 5m` |
| `original_at` | `timestamp` (UTC) | `NULL` | Raw client-supplied original timestamp |
| `sent_at` | `timestamp` (UTC) | `NULL` | Client send timestamp (event-level preferred, else batch-level `sentAt`/`sent_at`) |
| `time_basis` | `string` | `NOT NULL` | `corrected` / `client` / `received` / `reset_future` / `reset_past` / `invalid` |
| `event_kind` | `string` | `NOT NULL` | `track` / `screen` / `page` / `identify` / `group` / `alias` (lowercase) |
| `event_name` | `string` | `NOT NULL` | Original name for `track`; fixed constants for non-track (`$screen`, `$pageview`, `$identify`, `$groupidentify`, `$create_alias`) to avoid SQL three-valued NULL traps |
| `view_name` | `string` | `NULL` | Explicit screen/page name (Segment `screen`/`page` `name`, PostHog `$screen` `$screen_name`; distinct from `context.hapsu.current_view_name` on regular `track` events. PostHog `$pageview` has no name so NULL—use `page_host`/`page_path` for web pages) |
| `page_host` | `string` | `NULL` | Hostname of the page where the event occurred (lowercase, no port or trailing dot, bracketed IPv6). Populated **regardless of platform** whenever page info is present (browser events, server `page` calls with page info); NULL otherwise |
| `page_path` | `string` | `NULL` | Web page path (starts with `/`, query string and fragment stripped). Full URL lives in `context.page.url` |
| `referrer_host` | `string` | `NULL` | Hostname of the SDK-reported referrer (lowercase, no port); NULL if absent. **Semantics differ by protocol**: Segment reports the browser's immediate previous document (own site from the second page onward), whereas PostHog repeats the session's initial referrer across every event in that visit. For acquisition attribution, count visitors (not events) on rows where `referrer_host <> page_host` |
| `distinct_id` | `string` | `NOT NULL` | Primary actor identifier (the sole column used for user filters, aggregations, and joins) |
| `distinct_id_kind` | `string` | `NOT NULL` | `user` / `anonymous` / `unknown` (PostHog regular rows default to `unknown` when `$is_identified` is absent) |
| `user_id` | `string` | `NULL` | Explicit account ID from payload (never filter on alone; populated on PostHog `$identify` from `distinct_id`, and on regular rows only when `$is_identified=true`) |
| `anonymous_id` | `string` | `NULL` | Explicit anonymous ID from payload (never filter on alone; populated on PostHog `$identify` from `$anon_distinct_id`, and on regular rows only when `$is_identified=false`) |
| `session_id` | `string` | `NULL` | Session ID (PostHog `$session_id`; Segment reads only the registered path `context.sessionId`, default NULL) |
| `platform` | `string` | `NOT NULL` | `ios` / `android` / `web` / `server` / `unknown` (lowercase; server traffic is never collapsed to NULL). Browser libraries always set `web` regardless of device OS, leaving OS in `os_name` |
| `os_name` | `string` | `NULL` | Lowercase device OS name (`ios`, `android`, etc.; excludes Python server host OS) |
| `os_version` | `string` | `NULL` | Device OS version (NULL for servers) |
| `app_version` | `string` | `NULL` | Device app version (NULL for servers) |
| `country_code` | `string` | `NULL` | ISO 3166-1 alpha-2 uppercase (client requests `request.cf.country` only; `T1`/`XX` → NULL) |
| `properties` | `json` (`string` confirmed) | `NOT NULL` | Business event properties; `{}` if absent. PostHog context-allowlisted `$` keys and `$set` are moved out (no duplication → lower scan cost). `$set_once`/`$unset` have different semantics and remain as-is. *(Day 0 confirmed: `json_get_str` returns `NULL` on numeric keys → must use typed `json_get_int`/`float`/`bool`)* |
| `traits` | `json` (`string` confirmed) | `NULL` | User/group property updates (overwrite semantics). Group traits on `group` events (Segment `group` `traits`, PostHog `$group_set`); user traits otherwise (Segment `identify` `traits`, PostHog `$set`). Never mix user and group traits in one row, so PostHog `$set` on `group` events stays in `properties`. Repeated Segment RN `context.traits` is **dropped by default** |
| `context` | `json` (`string` confirmed) | `NOT NULL` | Device, app, OS, locale, library, page (`page.*`), and campaign (`campaign.*`) metadata normalized to **one Segment path dialect**, plus `groupId`/`previousId`/`category`. Hapsu-defined/enriched values live exclusively under **`context.hapsu.*`** (`geo`, `current_view_name`, `device_class`, `groups`, `group_type`; client-sent `context.hapsu` is stripped). `context.ip` is stored only when IP collection is enabled for the deployment (off by default, §6.7). `{}` if empty. The single source of truth for guaranteed paths is `paths` in `packages/schema/tables/events.json`. Nested path `json_get_str(context, 'os', 'name')` verified |
| `source_protocol` | `string` | `NOT NULL` | `segment` / `posthog` |
| `sdk_name`, `sdk_version` | `string` | `NULL` each | Sending library (NULL for raw HTTP calls) |
| `normalization_version` | `int32` (`int` confirmed) | `NOT NULL` | Adapter normalization mapping version (tracks mapping changes within the same physical schema). **Currently 2**: reflects 30 columns, web mapping, `context.hapsu.*`, and updated hash inputs. Version 1 instances (27 columns) cannot upgrade in place; migrate to a new instance |

> **Final Freeze of Promoted Columns**: Confirm real fill rates and scan savings of `session_id`, `view_name`, `platform`, `os_name`, `os_version`, `app_version`, and `country_code` in PoC 5 (live traffic from 4 SDKs) before freezing production streams. Freeze the web promoted columns `page_host`, `page_path`, and `referrer_host` alongside them after confirming value rules via **real browser recordings of web SDKs (`posthog-js`, `analytics.js`)** (value rules confirmed via the recording below; physical-device browsers and deployed-instance E2E remain).
>
> **2026-11-30 Schema Decisions (Web Scope Added, Pre-G2)**: (1) Add 3 web columns (full URL, referrer, and UTMs stored by default in `context.page.*` and `context.campaign.*`); (2) browser libraries always set `platform='web'` regardless of OS; (3) Segment session reads only `context.sessionId`, falling back to query-time 30-minute sessionization otherwise; (4) groups stay unified in `context`/`traits` with type preserved, without promoting columns; (5) Hapsu-specific values live under `context.hapsu.*`, and IPs are stripped in both protocols (§6.7); (6) do not create a separate `event_kind` for SDK autocapture events—the `$` prefix is a hint, not a contract (active users are computed from a project-defined event list).
>
> **Web SDK Live Recordings Reflected (`posthog-js` 1.455.4, `@segment/analytics-next` 1.84.4; `poc/5/web-recorder`, fixtures `apps/ingest/test/fixtures/recorded-web`)**: (1) Accept both SDKs' default endpoints—PostHog `POST /e/` (sends gzipped bodies as `text/plain` without `Content-Encoding` or `compression`, so detect gzip by the first 2 magic bytes) and Segment `POST /v1/{t,i,p,s,g,a}`; (2) all routes respond to CORS (`OPTIONS` preflight 204, echoing request `Origin` + `Allow-Credentials`; the Worker uses no cookies); (3) PostHog `$pageview` `title` → `context.page.title`, and empty `referrer` on Segment direct visits is omitted; (4) `referrer_host` preserves the SDK-reported value and documents the protocol semantic difference as contract (PostHog payloads lack previous-document info and cannot be normalized). Recorded with emulated device profiles; physical Mobile Safari and Android Chrome remain unverified.

**Segment ↔ PostHog Core Mapping Table (Row-Level Contract)**

| Canonical Column | Segment (RN 2.24.x / Python) | PostHog (RN 4.x / Python 7.x V0) |
|---|---|---|
| `event_id` | `messageId` | `uuid` |
| `event_kind` / `event_name` | `track` → `track` / raw `event`<br>`screen` → `screen` / `$screen`<br>`page` → `page` / `$pageview`<br>`identify` → `identify` / `$identify`<br>`group` → `group` / `$groupidentify`<br>`alias` → `alias` / `$create_alias` | Regular event → `track` / raw `event` *(other `$` control events also stay `track`/raw)*<br>`$screen` → `screen` / `$screen`<br>`$pageview` → `page` / `$pageview`<br>`$identify` → `identify` / `$identify`<br>`$groupidentify` → `group` / `$groupidentify`<br>`$create_alias` → `alias` / `$create_alias` |
| `view_name` | `name` on `screen`/`page` *(NULL for unnamed page)* | `properties.$screen_name` on `$screen` *(on regular `track` goes to `context.hapsu.current_view_name`; NULL on `$pageview`)* |
| `page_host` / `page_path` / `referrer_host` | `context.page.url` · `path` · `referrer` *(`page` calls prefer own `properties.url` · `path` · `referrer`)* | `$current_url` (else `$host`) / `$pathname` (else URL path) / `$referring_domain` (else `$referrer`; `$direct` → NULL) |
| `distinct_id` / `distinct_id_kind` | `userId` (`user`) if present, else `anonymousId` (`anonymous`) | Top-level `distinct_id` (else `properties.distinct_id`; quarantine on conflict). `$identify` → `user`; regular rows → `user`/`anonymous` if `$is_identified` present, else `unknown` |
| `user_id` / `anonymous_id` | `userId` / `anonymousId` | `$identify`: `distinct_id` / `$anon_distinct_id`. Regular rows: populate only when `$is_identified` is present; otherwise both `NULL` |
| `original_at` / `sent_at` | `originalTimestamp` else `timestamp` / `sentAt` (event → batch) | `timestamp` (else `sent_at - offset`) / `sent_at` (batch top-level) |
| `session_id` | Registered path `context.sessionId` only (default NULL) | `properties.$session_id` |
| `platform` / `os_name` / `os_version` / `app_version` | `context.library.name` + `context.os.*` + `context.app.version` (servers get `platform='server'`, device columns NULL) | `$lib` + `$os` + `$os_version` + `$app_version` (Python servers get `platform='server'`, device columns NULL; `$lib='web'` is always `web` regardless of OS) |
| `country_code` | Client request `request.cf.country` only (`T1`/`XX` → NULL) | Same |
| `properties` / `traits` | `properties` / `traits` on `identify` and `group` | `properties` (excluding moved context keys, `$set`, `$ip`) / `$set` *(`$group_set` on `$groupidentify`)* |
| `context` | `context` (stripping repeated `traits`, `ip`, client `hapsu`) + `groupId` · `previousId` · `category` + `hapsu.geo` | Allowlisted `$` keys (`$os*`, `$app_*`, `$device_*`, `$locale`, `$timezone`, `$screen_*`, `$lib*`) → Segment paths; `$current_url`, `$pathname`, `$referrer` → `page.*`; `utm_*` → `campaign.*`; `$device_type` → `hapsu.device_class`; `$groups` → `hapsu.groups`; `$groupidentify` `$group_key`/`$group_type` → `groupId`/`hapsu.group_type`; + `hapsu.geo` |
| Dropped fields | `_metadata`, per-event `integrations`, repeated `context.traits` (default), `context.ip`, client-sent `context.hapsu`, body `writeKey` | `$snapshot`, `properties.$ip`, body `api_key` |

**Final Recommended Schema — `identity_edges` Table (9 columns, Pipelines #2 / Apache Iceberg)** [CF Change]

| Column | Type | Null | Description |
|---|---|---|---|
| `project_id` | `string` | `NOT NULL` | Project identifier |
| `from_id` | `string` | `NOT NULL` | Anonymous ID |
| `to_id` | `string` | `NOT NULL` | Account ID (enforces `from_id <> to_id`) |
| `received_at` | `timestamp` (UTC) | `NOT NULL` | Server receive time (tamper-proof basis for "first link") |
| `occurred_at` | `timestamp` (UTC) | `NOT NULL` | Corrected occurrence time of the causing event |
| `event_id` | `string` | `NOT NULL` | Causing event's `event_id` (traceback, edge dedup, deletion audit) |
| `edge_type` | `string` | `NOT NULL` | `identify` / `observed` / `alias` (standard CTE uses only `identify` and `observed`) |
| `source_protocol` | `string` | `NOT NULL` | `segment` / `posthog` |
| `normalization_version` | `int32` | `NOT NULL` | Normalization version matching the parent event |

- **Emission conditions & drop filter**:
  - **Drop**: Never emit self-links (`from_id = to_id`) or placeholder IDs (`anonymous`, `guest`, `distinct_id`, `undefined`, `null`, `true`, `false`, `0`, `[object Object]`, `NaN`, `None`, empty strings, etc.).
  - **Emit**: (1) **Segment** `event_kind = 'identify'` when both `user_id` and `anonymous_id` are present (`edge_type='identify'`), (2) **Segment server SDK** non-identify events carrying both IDs (`edge_type='observed'`, for backend recovery without explicit `identify`; suppressed against repeats via a per-isolate LRU cache), (3) **PostHog** `$identify` when `$anon_distinct_id` is present (`edge_type='identify'`), (4) `alias` calls are recorded as `edge_type='alias'` only and excluded from v0 standard merging.
  - **Rebuildability**: Because PostHog `$identify` rows also populate `user_id`/`anonymous_id`, `identity_edges` can be 100% rebuilt from `events` for both protocols even if an edge stream `send()` fails.
- **Standard query resolution (1:N fan-out + user→user cycle defense)**:
  - Pick the single earliest link per `from_id` via `ROW_NUMBER() OVER (PARTITION BY project_id, from_id ORDER BY received_at, to_id) = 1` (lexicographical `to_id` tie-breaker), and block user→user re-identification cycles (`A→B`, `B→A` without reset) with **`from_id NOT IN (SELECT to_id FROM identity_edges WHERE project_id = ...)`**. *(Day 0 check 6 confirmed: `ROW_NUMBER()`, `QUALIFY`, `NOT IN`, `NOT EXISTS`, and `LEFT JOIN` all work; **`MIN_BY` is unsupported (`HTTP 400`)**, so standard CTEs are locked to `ROW_NUMBER()`/`QUALIFY`.)*
  - **Single-user timeline (two-step pattern)**: `resolve_identity` first fetches the set of linked `distinct_id`s from `identity_edges`, then queries `WHERE project_id = ... AND distinct_id IN (...) AND __ingest_ts >= ...` (default **last 7 days**, partition-pruned).
  - **Edge TTL**: Anonymous events older than an edge have already expired, so `identity_edges` uses the same **365-day TTL drop** as `events`.
- **Known limitation**: On a shared device, if the app does not call SDK reset on logout, anonymous events before the next user logs in will be attributed to the first user.

---

### 6.4 Storage · Weekly TTL/GDPR Cleanup Job · Query Guardrails

- **Storage: R2 + Basin Catalog (Apache Iceberg v2 · 2 tables)** [CF Change]
  - **`events`** (written by Basin Pipelines #1): 60 s roll (measured visibility ~2 min), daily UTC partitions **`day(__ingest_ts)`** on Pipelines' automatic `__ingest_ts` column (`sort_order=[]`, Day 0 check 1 confirmed), Basin Catalog **automatic binpacking compaction ON + snapshot expiration ON (`1d` minimum retention confirmed — Day 0 check 7; 48 h close delay + 1d expiration completes physical GDPR deletion in ~3 days)**.
  - **`identity_edges`** (written by Basin Pipelines #2): compact identify-only table, automatic binpacking compaction ON + snapshot expiration ON (`1d`).
- **Cleanup Job (`hapsu-jobs` — 100% Cloudflare: Weekly Workers Cron → Cloudflare Workflows + Cloudflare Containers)** [CF Change]
  - *Does not perform sorting (`SORTED BY`) or physical deduplication (`W=7d`).* That allows automatic compaction to stay on normally and removes any need for two-table splits or watermarks.
  - **100% Cloudflare execution & token isolation**: With no external scheduler (such as GitHub Actions), a weekly **Workers Cron Trigger** wakes **Cloudflare Workflows**, which runs **Cloudflare Containers** (PyIceberg image, scale-to-zero). Even for large GDPR deletions, Workflows breaks execution into per-partition/batch steps for durable resume across container terminations. The R2 Admin token is stored exclusively in `hapsu-jobs`'s **Workers Secrets**.
  - **[Ultra-Light] Weekly TTL (365-day retention [Confirmed])**: Once a week, a ~30-line PyIceberg job performs a **metadata-only drop of closed historical partitions older than 365 days (by `__ingest_ts`)** on both `events` and `identity_edges` (zero data rewrites, ~10 s runtime then scale-to-zero, effectively `$0` cost).
  - **[Weekly Batch] GDPR User Deletion**: *"Ultra-light" applies only to TTL.* Because tables are unsorted, deleting a single user active over 365 days at 100M events/month can rewrite 90–280 GB in the worst case. Apply these rules for safety and efficiency:
    - **Weekly batching**: Accumulate deletion requests in a single R2 object (queue file) and delete multiple users in **one weekly rewrite pass** (document that large scales may take several hours; Workflows step resume supported).
    - **Two-phase commit (avoiding pipeline commit-window collisions)**: Because Pipelines commits every ~2 min (60 s roll + propagation), (1) write all replacement Parquet files first → (2) refresh the table snapshot → (3) complete old-file removal + new-file addition in a brief atomic commit (Day 0 check 7 measured: 65,536 rows in `events` 6.67 s / `identity_edges` 4.26 s). On commit failure, delete the unreferenced orphan files created by the job.
    - **Pause compaction & protect `identity_edges` equally**: To prevent races with automatic compaction (row resurrection/duplication), temporarily disable automatic compaction on both `events` and `identity_edges` (which has no partition protection) during the job and re-enable it on exit (per-table toggle verified in Day 0 check 7).
    - **Deletion predicate & shared-device protection (including PostHog regular rows)**: Define deletion scope as **`distinct_id = target OR user_id = target OR (distinct_id IN (anonymous IDs where target is the sole/first linked user) AND user_id IS NULL)`** so identified PostHog regular rows (`user_id IS NULL`) are not missed while other users on shared devices are protected. *(For shared-device anonymous IDs linked to multiple users A and B, record/tombstone the conflicting anonymous ID so removing A's edge does not cause B to be reinterpreted as the sole owner.)*
    - **Preventing re-ingestion after deletion**: Because the system is stateless, stopping further ingestion after deletion is documented as the application's responsibility. Closed partitions older than 48 hours finish **physical deletion within ~3 days** after commit + snapshot expiration (`1d` confirmed). Residual rows in open partitions (<48 hours old) carry over to the next weekly run, comfortably meeting GDPR's 30-day deadline.
    - **CoW adopted as default (reflecting Day 0 check 8)**: Verified that PyIceberg lacks merge-on-read support and falls back to CoW (`added-position-deletes=False`). v0 retains the **CoW two-phase commit strategy**; revisit merge-on-read only if a Rust/Spark Iceberg writer is introduced later.
    - *(Verification gap & fallback rule)* In Day 0 check 7, no pipeline snapshot change occurred during the 65 s prepare window (`snap_changed=False`, actual cadence ~120 s). **PoC 3 validates real concurrent commit conflict tolerance with a >150 s prepare window.** Only if platform limitations block this will v3's `landing`/`curated` two-table module be introduced.
  - **[On demand] PostHog history import** [Confirmed 2026-12-04; updated remote-only in amendment 4]: a third job of `hapsu-jobs` (work plan X0). Triggered by `hapsu import posthog` (Section 6.9), it runs export, TypeScript normalization/staging, Iceberg fast-append into closed day partitions, and watermark advancement entirely inside Cloudflare in stateless day batches, holding the GDPR lease only while each batch commits so it never overlaps a deletion batch.
- **Query Engine & Metadata Cache** [CF Change]
  - **Single engine locked to Basin SQL**: Read-only distributed engine (10 MB minimum billing = `$0.000025/query`, `$0.0025/GB`).
  - **Metadata tools (`list_events`, `list_property_keys`, `resolve_identity`, `get_status`)**: Query Basin SQL on demand with no DO or Cron, caching results for **5–15 minutes in Workers Cache API**. *(Note: Workers Cache API is inactive on `workers.dev` and is per-colo, so it **requires a custom domain**. Even uncached, metadata queries cost well under 1 cent per call.)*
  - **SQL cost & accuracy guardrails**:
    - Isolate `hapsu-mcp` from `hapsu-ingest` on a separate Worker, host, and token, protected by **Cloudflare Access / OAuth** by default.
    - **Two static pre-checks**: (1) Reject `events` queries missing an **`__ingest_ts` range predicate** before execution (explaining the partition/manifest pruning invariant—Day 0 check 1 showed `received_at` alone scans all manifests); (2) attach a **"May miss PostHog rows"** warning whenever `user_id`/`anonymous_id` is used in `WHERE`/`JOIN` without `distinct_id`.
    - Before running `run_sql`, inspect estimated scan bytes via free **`EXPLAIN FORMAT JSON`** and pre-block queries exceeding the budget; after execution, log and return actual **`result.metrics` (`bytes_scanned`, `files_scanned`, `r2_requests_count`, `cache_hits`)** from the REST response (Day 0 check 3 confirmed).
    - Default `LIMIT 500` (max `10,000`, `OFFSET` pagination), timeout **≤ 30 s**, default timeline range **7 days**.

---

### 6.5 Agent Interface (Remote MCP)

- **Remote MCP is the primary interface.** [Confirmed]
- **Implementation** [CF Change]: Embed a **Stateless Remote MCP Server** inside the `hapsu-mcp` Worker (`createMcpHandler` from `agents/mcp/server` + `@modelcontextprotocol/server`, **Streamable HTTP** standard, `nodejs_compat` flag). Local stdio clients connect via `mcp-remote`.
- **Authentication**: Bearer token (for header-capable clients such as Claude Code and Cursor) + **OAuth (`OAuthResourceServer`) / Cloudflare Access** (for web connectors and team sharing).
- **Layering** [Proposed]
  - `McpHandler` (Streamable HTTP + OAuth/Access/Bearer auth)
  - `ToolRegistry` (tool definitions + Zod schemas; reused by `hapsu tool call` CLI and golden tests)
  - `BasinSqlClient` (Basin SQL REST API + `EXPLAIN` byte guardrail + 30 s timeout + Workers Cache API)
- **Design Principles**
  - Agents see the two real tables (`events`, `identity_edges`) directly, not virtual views. `get_schema` clearly documents the schema (including auto partition column `__ingest_ts`), `at-least-once` deduplication rules (counts vs. `QUALIFY` 1-row collapse for revenue sums), copy-pasteable cycle-safe `identity_edges` `LEFT JOIN` CTE patterns (noting `MIN_BY` is unsupported), the `occurred_at` ↔ `__ingest_ts` partition-pruning invariant (`a - 5 min` to `b + 30 days + 10 min`), mandatory `distinct_id` usage, unified Segment `context` paths, and typed Basin SQL JSON getters (`json_get_str` returns `NULL` for numeric keys, so use `json_get_int`/`float`/`bool`).
  - Convenience tools are thin wrappers around parameterized SQL templates and return **the exact SQL executed, elapsed time, and actual `result.metrics` scan stats (MB, file count)**.
  - Return token-efficient payloads (column/row arrays or TSV + `truncated` flag).
- **6 Minimum v0 Tools** [Proposed]

| Tool | Backing (Cache) | Role |
|---|---|---|
| `get_schema` | Workers static | Schema for `events` (30 user columns + system `__ingest_ts`) and `identity_edges` (9 columns), `__ingest_ts` pruning invariant, single-key `distinct_id` rule, verified SQL templates for revenue sums & identity merge (`ROW_NUMBER`/`QUALIFY`, no `MIN_BY`), unified Segment `context` paths, and typed Basin SQL JSON syntax |
| `get_status` | Basin SQL (5 min cache) | Data freshness (latest `__ingest_ts` / `received_at`), retention window (365-day TTL), approximate total event count |
| `list_events` | Basin SQL (10 min cache) | Approximate counts and first/last timestamps by `event_kind` and `event_name` over the last N days (default 30d; ~10 MB scan, <1 cent) |
| `list_property_keys` | Basin SQL sample (15 min cache) | Samples the latest N rows for a given event, parses JSON in the Worker, and returns key paths, observed types + **recommended typed JSON getter (`json_get_str`/`int`/`float`/`bool`)**, approximate fill rate, and PII-safe sample values |
| `resolve_identity` | Basin SQL (5 min cache) | Queries `identity_edges` for the complete set of `distinct_id`s linked to a `user_id` or `anonymous_id` |
| `run_sql` | Basin SQL | Read-only SQL execution (requires `__ingest_ts` range, warns on standalone `user_id` filter, pre-blocks via `EXPLAIN` scan bytes, default 500-row limit, 30 s timeout, returns elapsed time and actual `result.metrics` scan stats) |

- **Future tool candidates**: `get_user_timeline` (default 7d, automated two-step), `funnel`, `retention`, `segment_count`, `explain_sql`, `write_event` (via Segment HTTP API, off by default).

---

### 6.6 Human UI and Deployment / Upgrade DX

- Do not build a human-facing analytics UI. [Confirmed]
- **Simple Self-Hosting DX** [CF Change]:
  - **Prerequisites**: Cloudflare Workers Paid account ($5/month) + R2 enabled (billing method attached) + manual creation of an **R2 Admin Read & Write API token** in the dashboard. *(Cloudflare's `Deploy to Cloudflare` button cannot automatically provision Pipelines or Basin Catalog, so the CLI wizard is the standard path.)*
  - **5-minute provisioning (`npx hapsu cf init`)**: After token entry, automates R2 bucket creation, Basin Catalog activation (with `1d` snapshot expiration confirmed), creation of both Pipelines sets (`events`, `identity_edges`, sink `--type r2-data-catalog`, Wrangler v4.169+ / Node 22+), deployment of `hapsu-ingest` / `hapsu-mcp`, and Secret injection (drawing on `cliftonc/icelight`'s MIT launch/teardown pattern).
  - **Unified deployment path · production edge IaC & cleanup job deployment**: Make `npx hapsu cf init` / `upgrade` / `status` / `teardown` the single v0 deployment path (also deploying `hapsu-jobs`'s **Cloudflare Workflows + Containers** and weekly schedule together, with no external CI required). Production edge hardening (custom domains, Cloudflare Access) is a documented manual procedure (`docs/guides/operations.md`) and is to be offered through optional guided steps of `hapsu cf init` (v0; work plan D7–D10); the edge-only Terraform example planned earlier was dropped on 2026-12-04. Full-stack Terraform is deferred to v1 because Cloudflare Provider `v5.29.0` lacks a Containers resource and marks `cloudflare_r2_data_catalog.maintenance_config` read-only. Operators enqueue GDPR deletions with `npx hapsu queue-delete-user <id>` (writing to the R2 queue object) and bring over an existing PostHog project's history with `npx hapsu import posthog` (Section 6.9).
  - **Local development & CI**: Run adapter unit and contract tests locally and in external PR CI using Miniflare (`vitest-pool-workers`) with recorded real-device/emulator RN fixtures (1 recording per SDK version). Run Basin query and `hapsu-jobs` E2E tests against a staging Cloudflare account in nightly and release CI.

---

### 6.7 Non-Functional, Security, and Operational Requirements

| Area | Requirements |
|---|---|
| Language & License | **TypeScript (Cloudflare Workers)**, **MIT License** [Confirmed / CF Change] (`Hono`, `agents/mcp/server`, `@modelcontextprotocol/server`, `zod`, `wrangler`). Jobs (`hapsu-jobs`) deploy 100% inside Cloudflare via **Cloudflare Workflows + Cloudflare Containers** (Python `PyIceberg` + bundled Node stager for remote PostHog import, scale-to-zero). |
| Audience | **Open source for external self-hosters** (MIT) [Confirmed] |
| Minimum Spec & Cost | **Cloudflare Workers Paid ($5/month)** account. **~$6/month at 10M events/month, ~$15–$44/month at 100M events/month** (varies by SDK payload size; pay-as-you-go with no guaranteed platform spend cap). [CF Change] |
| Target Scale & Growth Path | Comfortably covers **millions to tens of millions of events/month** in v0 (Lean Basin). At 100M+/month, if empirical thresholds are crossed, add v1+ scale modules (curated table + daily sort/dedup) without modifying the ingest path. [Confirmed / CF Change] |
| Ingest Latency & Duplicates | **~2-minute (110–135 s) ingest latency** (60 s roll + commit propagation, Day 0 measured), **`at-least-once`**, **365-day TTL** (ultra-light weekly drop), weekly batch GDPR deletion (**physical deletion within ~3 days** with `1d` snapshots; stopping re-ingestion is the app's responsibility). [Confirmed / CF Change] |
| Network, Keys & Abuse Defense | **Complete Worker, host, and token separation between Ingest (`hapsu-ingest`, public) and MCP (`hapsu-mcp`, private).** `hapsu-ingest` holds no R2 Admin token and enforces per-key byte quota DO (strict daily/hourly budgets) + Rate Limiting (burst shedding) + decompressed body caps. `hapsu-mcp` uses Cloudflare Access / OAuth + `EXPLAIN` pre-blocking + actual `result.metrics` logging. `hapsu-jobs`'s R2 Admin token is isolated in its own **Cloudflare Workers Secrets**. [CF Change] |
| Security, Privacy & Multi-Project | Payload validation, stream schema pre-validation, read-only MCP by default, documented **IP storage policy (off by default; optional client-only `request.cf` country/city)** and **RN `context.traits` PII stripping policy**. Deployment-level privacy controls are configured via three `hapsu-ingest` env vars: `PRIVACY_COLLECT_IP` (default `false`; when `true`, stores into `context.ip` from payload IP or, for client SDK requests only, the request IP—never server SDK datacenter IPs), `PRIVACY_COLLECT_USER_AGENT` (default `true`; when `false`, strips `context.userAgent`, `userAgentData`, and PostHog `$raw_user_agent`), `PRIVACY_STRIP_URL_QUERY` (default `false`; when `true`, strips query strings and fragments from page, referrer, and initial-landing URLs while preserving host, path, and UTMs). Non-`true`/`false` values (including empty strings) return `503` without guessing. Scope is explicitly limited to supported SDK fields and locations: page/referrer URLs (`context.page`, Segment `page` call own properties, PostHog current/session-entry/initial-landing URL keys in `properties`/`$set`/`$set_once`/`traits`, `$web_vitals` page URLs, `$$heatmap` URL keys). Link targets, resource URLs, and arbitrary app properties are out of scope and untouched. Settings never affect `event_id`. Multi-project is for convenience only (not a security boundary). [Confirmed] |
| Observability | `/healthz`, Workers logs (pre-validation quarantine counters as primary metric), `get_status` freshness/retention checks, Pipelines GraphQL drop metrics *(verify dataset name / Analytics Read scope separately from Day 0 check 4)*. |
| Data Portability | Standard **Apache Iceberg + R2 (zero egress)** allows direct querying or migration at any time with DuckDB, ClickHouse, Spark, etc., with zero data lock-in. [Confirmed / CF Change] |

---

### 6.8 Cost Structure · Scale-Up Triggers · Mandatory Verification Gates (Day 0 + PoC 1–5)

**Known Risks (Trade-offs Accepted with Lean Basin)**

1. **Platform maturity & unpinned engine versions**: Cloudflare Basin is a newly GA managed service (GA 2026-10-01, billing started 2026-08) with some undocumented limits and no user-controlled engine version pinning.
2. **Lack of guaranteed platform spend caps (Denial-of-Wallet)**: A leaked public mobile write key can drive up usage charges. Because Workers Rate Limiting is approximate and per-colo, it only sheds bursts; strict caps are enforced by the per-key byte quota DO (`WriteKeyQuota`) with default budgets of 100 GB/day UTC and 12 GB/hour per key (measured on normalized, pre-validated uncompressed output bytes sent to streams—worst case ~$6/day per key at Pipelines' `$0.06/GB` sink rate, plus bounded emergency fallback during DO outages and input/output size limits).
3. **Undocumented Basin SQL query budgets**: Multi-month `properties` filters or multi-joins may be rejected with `400` (measured in PoC 1; fall back to `Container DuckDB` if unacceptable).
4. **R2 Admin token scope**: Pipelines sinks and Basin SQL REST require an R2 Storage Admin read/write token (mitigated by isolating it completely from `hapsu-ingest` and putting `hapsu-mcp` behind Cloudflare Access).
5. **Partition key discipline (resolved & reinforced in Day 0)**: Confirmed Pipelines auto-creates `day(__ingest_ts)` daily partitions. Because filtering solely on `received_at` prunes data files via stats but still scans every manifest, static guardrails enforce an `__ingest_ts` range predicate on every `events` query.

**Realistic Monthly Cost Simulation (Pay-as-You-Go, Uncapped — Empirically Locked in PoC 5 with Real SDK Traffic)**

*Assumptions: 0.8–3 KB uncompressed per event (Segment ~1 KB; PostHog RN 2–3 KB with `$` properties), average batch 3–20 events/request, ~7x Parquet compression, 365-day retention (evaluated at 6-month midpoint). Quota DO (low-frequency 8 MB leases), Workers Cron, KV, and always-on Container overhead ~$0.*

| Item | 10M events/mo | 50M events/mo | 100M events/mo | Unit Price & Sensitivity Drivers |
|---|---|---|---|---|
| Workers Paid base | $5.00 | $5.00 | $5.00 | Includes 10M requests |
| Additional Workers requests | $0 | $0 – $2 | $0 – $7 | $0 at 10+ events/batch; includes small batches + PostHog `/flags`/`/decide` or Segment `/settings` |
| Basin Pipelines (2 sets) | **$0** | $0 – $6 | **$5 – $25** | Streams free. Over 50 GB/mo free tier, sink billed on **uncompressed** bytes at `$0.06/GB` (+ `$0.04/GB` for SQL transforms). **Largest sensitivity factor** |
| R2 Storage (incl. 1–7d snapshots) | ~$0.20 | ~$0.80 | ~$1.50 – $2.00 | `$0.015/GB`, 10 GB free, zero egress |
| Basin Catalog | ~$0 | ~$0.30+ | TBD (measure) | `$9/1M` ops beyond 1M free ops |
| Basin SQL queries (incl. metadata cache) | ~$0.50 | $1 – $4 | **$2.50 – $10+** | `$0.0025/GB` (10 GB free, 10 MB min). One 6-month `properties` filter scans 30–60 GB → scales with agent usage |
| Weekly TTL job (`hapsu-jobs`) | **~$0** | **~$0** | **~$0** | Weekly 10 s metadata-only drop (ultra-light) |
| Weekly GDPR batch (`hapsu-jobs`) | **~$0** | Minimal | Scales with volume | Uses Cloudflare Containers free tier (25 GiB-hr · 375 vCPU-min/mo). At 100M/mo, a 365-day user rewrites 90–280 GB (several hours; Workflows step + Container runtime charges apply) |
| **Total (realistic estimate)** | **~$6 / mo** | **~$7 – $18 / mo** | **~$15 – $44 / mo** | *Headline: ~$6/mo at 10M, ~$15–44/mo at 100M (scales with SDK payload size; large GDPR rewrites separate); no hard spend cap* |

**v1+ Scale / Curation Module Activation Triggers (Empirical Thresholds)**
- If any of the following is exceeded in production, keep the existing `events` table as `events_landing` and add a curated `events` table + daily Maintenance Container (sorting, physical deduplication, watermark) alongside it (**zero changes to the ingest path**):
  - 7-day user timeline p95 > **30 s**
  - Observed SDK retry duplicate rate > **1%** (when exact event-count accuracy is needed)
  - Monthly Basin SQL scan cost > **$20** (when sorting or post-hoc column promotion pays off)
  - Basin SQL `400` budget rejections on multi-month JSON funnels at 100M+ scale

---

**Confirmed Gates: Day 0 Smoke (Done: `GO_POC1`) + 5 Mandatory PoCs** [CF Change]

#### Day 0 Smoke Live Results (Completed 2026-11-28 — Verdict **`GO_POC1`**, PASS 7 / WARN 2 / FAIL 0)

Detailed report: [day0-smoke-report.md](./day0-smoke-report.md) · Raw measurements: [day0-smoke-report.json](./day0-smoke-report.json) *(Verification script `day0-smoke/` was removed after passing the gate; preserved in commit `591908d`.)*

| # | Check | Result | Measured Findings & v4.5 Design Impact |
|---|---|---|---|
| 1 | Partitioning & pruning | **PASS** | Iceberg `format_version=2`, system column #1 **`__ingest_ts`** auto-injected, partition **`day(__ingest_ts)`**, `sort_order=[]`. Future predicate comparison: full `5 files / 8,056 B` vs. `received_at` `EmptyExec` but metadata `5 files / 8,056 B` vs. **`__ingest_ts` `3 files / 1,687 B` (manifest pruning triggered)** → switched static guardrail key to `__ingest_ts` |
| 2 | JSON & timestamp physical round-trip | **PASS** | 4 timestamp columns = `timestamp` (UTC microseconds, `+09:00` normalization round-trip OK), `properties`/`traits`/`context` = `string` (no double-encoding), `normalization_version` = `int`. Nested paths (`context.os.name`), `$` keys, and UTF-8 Korean strings OK. Numeric key returned `json_get_int=19` / `json_get_str=null` → locked typed getter guidance into `list_property_keys` |
| 3 | REST scan-byte metrics | **PASS** | Confirmed response `result.metrics` includes **`bytes_scanned`, `files_scanned`, `r2_requests_count`, `cache_hits`** by default |
| 4 | Schema-violation drop | **PASS** | Violating `send()` returned HTTP `200 committed:1` then **0 rows ingested (silent drop)**; valid row ingested (1 row). Actual visibility latency at `roll-interval=60` confirmed at **~119 s (~2 min)**. *(GraphQL pipeline dataset returned empty array—verify Analytics Read scope/schema separately)* |
| 5 | Account spend-cap API | **WARN** | Alerting API returned `HTTP 403` (missing Notifications Read scope). App-layer Rate Limiting was kept as primary defense at Day 0, then supplemented with per-key byte quota DO (`WriteKeyQuota`) as a strict cap after measuring approximate-counter limits |
| 6 | Edge JOIN, windows & revenue collapse | **PASS** | `ROW_NUMBER()`, `QUALIFY`, `NOT IN`, `NOT EXISTS`, `LEFT JOIN` all returned `200`. Merge CTE (`user_a1`, 4 rows) and equal-amount ($19×2 + retry) `QUALIFY` dedup (`purchases=2, gross=38`) matched exactly. **Confirmed `MIN_BY` unsupported (`HTTP 400`)** |
| 7 | TTL/GDPR two-phase commit, compaction & snapshots | **PASS** | **Confirmed `snapshot-expiration` minimum `1d`** (both catalog- and table-level succeeded), per-table compaction OFF/ON succeeded. On 65,536 rows: `events` commit 6.67 s / `identity_edges` 4.26 s, 0 GDPR target rows remaining, 64,880/64,880 kept rows intact. *(No pipeline snapshot change occurred during the 65 s prepare window (`snap_changed=False`, actual cadence ~120 s) → re-verify concurrent conflicts in PoC 3 with a >150 s window)* |
| 8 | Iceberg merge-on-read | **WARN** | PyIceberg fell back to `CoW` (`added-position-deletes=False`). Confirmed **CoW two-phase commit** as v0 baseline |
| 9 | Reserved words & identifiers | **PASS** | All v4.4 column names passed unquoted in `SELECT`/`WHERE`/`GROUP BY`/`ORDER BY` (`200`) |

#### Mandatory PoCs 1–5

| # | PoC | What Is Verified | Pass Criteria |
|---|---|---|---|
| 1 | **Basin SQL standalone performance, cost & accuracy** | Load 100M–300M synthetic rows (6 months, 200 event types, 30–50 keys, 1M users, **1% injected duplicates**) into `events` and **realistic identify-only volume** into `identity_edges`. Measure: (1) unsorted 7d/30d user timelines (`__ingest_ts` pruning) latency & scan bytes; (2) cycle-safe `identity_edges` `LEFT JOIN` + 6-month `properties`-filtered 3-step funnel (unique-user accuracy); (3) **revenue sum with equal-amount retries (`QUALIFY` 1-row collapse)**; (4) `properties` scan bytes before/after moving PostHog device keys to `context`; (5) 3–5 concurrent queries | 6-month funnel **< 30 s** (no `400`/resource errors), 7d timeline p95 < 10 s (30d < 30 s), single 6-month funnel cost **≤ $0.15 scaled to target 600M rows**, 0% error on unique-user funnel & revenue sum with 1% duplicates, record `EXPLAIN` estimate vs. `result.metrics.bytes_scanned` |
| 2 | **Pipelines 2-set ingest, freshness & pre-validation soak** | **≥ 24 hours** at 50 events/s + 1,000 events/s bursts (`events_stream` + `identity_edges_stream`). Inject schema violations, gzip bombs, >5 MB payloads, `send()` failures, and **live traffic during Worker deploys** | 0 lost acknowledged events after pre-validation, visibility latency p95 **< 150 s** (relative to ~120 s Day 0 baseline), 0 schema-violation drops at Pipelines (pre-quarantined by Worker), stable CPU ms/request |
| 3 | **Weekly TTL/GDPR cleanup job (`hapsu-jobs`)** | While Pipelines is actively committing to today's partition: (1) metadata drop of partitions >365d (`events` + `identity_edges` TTL); (2) **two-phase commit with ≥150 s prepare window guaranteeing pipeline snapshot changes (`snap_changed=True`, closing Day 0 check 7 gap)** + **deleting 1 user active over 365 days (including PostHog identified `user_id IS NULL` rows)** + **shared-device case (1 anonymous ID linked to 2 users)** + **commit fault injection (orphan self-cleanup)**, with compaction OFF → two-phase commit → ON. Execute on the same day as the 365-day load; separate time-delayed checks into follow-ups | **[Same-day criteria]** TTL < 30 s, `snap_changed=True` concurrent commit succeeds, total rewritten GB / runtime / peak memory measured for 1-user GDPR delete, shared-device other-user data intact, 0 orphan files on failure. **[Follow-up checks — non-blocking for G1]** **Physical deletion of old R2 objects after `1d` snapshot expiration** and **re-query at expiration (~26 h post-commit) confirming 0 target rows (incl. PostHog) and unchanged valid row counts (no resurrection/duplication)**, plus rewriting a Pipelines-written partition (at S+3+) |
| 4 | **5-min provisioning · Remote MCP · cache & guardrails** | `hapsu cf init` → `teardown` on an existing Paid account with R2 Admin token. Connect Claude Code/Cursor (Bearer) and OAuth-requiring MCP clients; verify **`__ingest_ts` requirement**, `user_id` warning, `EXPLAIN` pre-blocking, actual `result.metrics`, and Workers Cache API metadata cache on a **custom domain** | Initial deploy **< 5 min** after entering tokens (record prerequisite step count separately), OAuth/Access auth and static/`EXPLAIN` guardrails working, custom-domain cache hit `< 50 ms` |
| 5 | **Real SDK contracts, empirical cost & leaked-key abuse defense** | Using real-device/emulator-recorded RN SDKs (`@segment/analytics-react-native` 2.24.x, `posthog-react-native` 4.x) + live Python SDKs (`segment-analytics-python`, `posthog` 7.x V0): (1) **per-status retry behavior (`401`/`400`/`413`/`429`/`503`)**; (2) **PostHog RN `$is_identified`, `$screen_name` persistence, re-identify `$anon_distinct_id`, Python `sent_at` key name**; (3) **eligible-row fill rates for the 7 promoted columns per SDK**; (4) **no Geo on Python server events**; (5) uncompressed bytes/event, batch sizes, auxiliary calls, 1-week bill reconciliation + leaked-key abuse attack simulation (DO byte quota & Rate Limiting) | Empirically lock §6.8 cost table, freeze error-response policy & production stream schema, confirm per-key byte quota DO (`429` `quota_exceeded`) caps runaway billing within configured daily/hourly budgets (default 100 GB/day · 12 GB/hr, worst case ~$6/day) |

- **Decision Rules**:
  - **Day 0 (1–9) pass (`GO_POC1`, done)** → Proceed to PoC 1–3 on CoW two-phase commit Lean Basin.
  - PoC 1–3 pass → **Lock in Lean Basin + Weekly TTL/GDPR Cleanup Job** (freeze production streams after PoC 4–5).
  - If PoC 3 fails *only* on `snap_changed=True` (>150 s prepare window) concurrent commit due to a platform limitation → Adopt v3's two-table (`landing`/`curated`) split if GDPR is mandatory, or defer GDPR to v1 and continue with pure Lean Basin. Decide on the same-day report; reopen the issue even after G1 if a follow-up check fails.
  - If **Basin SQL** fails PoC 1 (`400` rejections, latency, or excessive cost) → Evaluate **Container DuckDB** as the fallback query engine (keep the CF ingest pipeline; read-only catalog tokens also reduce R2 Admin risk).
  - If Cloudflare ingestion itself fails PoC 2 → Re-evaluate the VPS + DuckLake alternative (**evaluating `olup/porcupine` first**).

---

### 6.9 PostHog History Import (`hapsu import posthog`)

Scope and core rules (`received_at`, `__ingest_ts`, closed partitions, execution in `hapsu-jobs`) **[Confirmed 2026-12-04]**; remaining row/operational details are **[Proposed]** until the sample export check (X1) and import rehearsal (work plan X5) pass.

**Purpose**: an app that already sends to PostHog moves to Hapsu by changing its SDK `host`. The operator runs one command that copies the events the PostHog project already holds into an existing Hapsu instance, and runs it again while old app versions still send to PostHog. Imported rows must be indistinguishable in shape from rows the live PostHog adapter writes, and every query rule in `get_schema` must hold for them unchanged.

**Scope** [Confirmed]
- **Source**: the stored events of one PostHog project (Cloud or self-hosted), read through PostHog's own export. Everything that is an event in PostHog is imported, including events PostHog received from third-party integrations.
- **Window**: the instance's retention period, 365 days by default. Older events are not imported, because the weekly TTL would drop them.
- **Not migrated**: see Section 5 (PostHog state other than events, live forwarding of third-party integrations, sources other than PostHog).

**Why the import does not replay through `hapsu-ingest`**: the ingest path is built for events that happened recently, and four of its rules are wrong for history.
1. The time invariant resets `occurred_at` to the receive time for anything older than 30 days (Section 6.3).
2. Pipelines sets `__ingest_ts` when it writes. Replayed history would all land in the partition of the import day, which breaks the `occurred_at` ↔ `__ingest_ts` pruning rule agents are taught and makes the TTL count from the import day.
3. `identity_edges` picks the first link by `received_at`, which would become the import order.
4. Client SDK events take their country from the request, which would be the importing machine's.

The import therefore writes Iceberg data files itself, with the original times.

**Row rules** (time & `__ingest_ts` **[Confirmed 2026-12-04]**; server-key list **[Proposed]** pending sample export)

| Column(s) | Rule for an imported row |
|---|---|
| Everything not listed below | The live PostHog adapter's mapping (Section 6.3), through the same code, with `source_protocol = 'posthog'` and the current `normalization_version`. Every row passes `eventsRowSchema` / `identityEdgesRowSchema` before it is written |
| `project_id` | Given by the operator (`--project`): the project the app's Hapsu write key maps to |
| `event_id` | PostHog's `uuid`, which is the value the SDK sent. An event imported twice, or one that reached both PostHog and Hapsu, collapses under the existing `(project_id, event_id)` rule |
| `received_at` **[Confirmed]** | PostHog's own server receive time (`created_at`) when the export carries a valid timestamp in `[2000, 2200)`, otherwise PostHog's `timestamp`. If neither is a valid timestamp in range, the row is quarantined (never substitute wall-clock `now`) |
| `original_at`, `occurred_at`, `time_basis`, `sent_at` **[Confirmed]** | PostHog's stored `timestamp` is taken as `original_at` with no `sent_at`, and row 2 of the time decision table is applied against the `received_at` above (`client`, or `reset_past` / `reset_future`). PostHog already corrected clock skew when it stored the event, and the import does not correct it again. `sent_at` is `NULL` |
| `__ingest_ts` **[Confirmed]** | Equal to `received_at`, on both `events` and `identity_edges`. With the row above this keeps `received_at - 30 days <= occurred_at <= received_at + 5 minutes` and the pruning rule (`__ingest_ts >= a - 5 min AND __ingest_ts < b + 30 days + 10 min`) true for imported rows, and makes the TTL count from the day PostHog received the event |
| `country_code`, `context.hapsu.geo` | From PostHog's `$geoip_country_code`, subdivision and city, on client SDK events only (servers stay `NULL`, as live) |
| Keys PostHog added on its servers | `$geoip_*` (in `properties`, `$set`, `$set_once`), `$ip`, `$sent_at` and the like were not sent by the client and never appear in live rows; they are dropped after use. The exact list is fixed by row-by-row tests against a real export |
| `identity_edges` | Derived from the imported rows by the live rule, carrying their `received_at`, so the first link per anonymous ID is the original first link |
| Discards and quarantine | Same reasons as live (`$snapshot`, unusable IDs, size limits). Counted per reason in the import report, never silent |

**How it runs** **[Confirmed 2026-12-04 (amendment 4): remote-only in `hapsu-jobs`; no local staging or `--from-files` in v0]**
1. **Trigger (CLI)**: resolves the target `[from, to]` closed retention range (reading the R2 watermark when `--from` is omitted, short-circuiting if already up to date), refuses to start while any non-terminal `ImportWorkflow` instance is active (printing `--attach`), ensures the optional `POSTHOG_API_KEY` secret exists on `hapsu-jobs` (refusing secret `PUT`/`DELETE` while any TTL, GDPR, or import Workflow is non-terminal because secret updates immediately deploy a new Worker version), and starts `ImportWorkflow` with explicit `[from, to]` and no secrets in params. Operators can exit immediately (`--detach`) or tail progress safely and re-attach later (`--attach <instance-id>`). Once migration finishes, `--cleanup-secret` deletes `POSTHOG_API_KEY` from `hapsu-jobs`.
2. **Export & Normalize/Stage (`hapsu-jobs` `ImportWorkflow` + `ImportContainer` Node stager)**: `ImportWorkflow` acts as a pure orchestrator (no PostHog/R2 code or `nodejs_compat` in the Worker) and splits `[from, to]` into stateless target day batches (default 5 days when `export_lookback_days <= 1`, so the superset `[batchFrom - lookback, batchTo + 1 day]` fits in a single `<= 7`-day PostHog `file_download_batch_exports` run of `max_size_mb: 128`). All PostHog and R2 staging I/O runs inside `ImportContainer` via bundled Node subcommands (`export-start`, `export-status`, `stage`, `advance-watermark`), where `POSTHOG_API_KEY` is injected only into the Node exec environment and redacted from all output. `stage` downloads exported parts one by one (download → normalize/spool → delete raw part to stay well inside the container's ephemeral disk), runs the exact same TypeScript normalization as `hapsu-ingest` (with JSON columns serialized in TypeScript), globally sorts each day by primary key (with external merge-sort for large days) for deterministic chunk IDs (`<YYYYMMDD>-<ev|ed>-<sha256[:16]>`), uploads gzipped chunks and `<batchRunId>/manifest.json` under the bucket's private `import/` prefix (when chunks > 0), and writes per-day verification baseline files (`import/verify/<scope-hash>/<YYYY-MM-DD>.json`, including empty days) last. Container sizing (`standard-1` vs `standard-2`) and stage timeouts are fixed after measuring real container throughput.
3. **Load (`hapsu-jobs` `ImportWorkflow` + `ImportContainer` PyIceberg)** **[Confirmed 2026-12-04: runs in `hapsu-jobs` on its dedicated `ImportContainer` class so sizing and metrics stay independent from TTL and GDPR]**: skipped cleanly when a batch staged 0 chunks. Otherwise, acquires the shared GDPR lease (waiting with bounded backoff on `lease_busy` up to ~90 min rather than failing a multi-hour run), writes ZSTD Parquet with the tables' own field IDs, fast-appends per closed day partition of `events` and `identity_edges`, records scoped chunk IDs in the durable import ledger, deletes staged chunks/manifest, and releases the lease on `finalize` (with a single Workflow-level guard rollback on failure/termination). After each batch, advances the R2 watermark contiguously (`coveredFromDay = runFromDay`, skipping only while cumulative run input rows are 0). `hapsu-ingest` and Pipelines are not involved, so write-key quotas do not apply, no sink bytes are billed, and the R2 Admin token stays in `hapsu-jobs`.
4. **Verify (`--verify` in CLI)**: read-only per-day, per-event-name comparison of PostHog HogQL counts against `COUNT(DISTINCT event_id)` in Hapsu via Basin SQL, reading the per-day verification baseline files from R2 (refusing if any day in `[from, to]` is missing) so discards, rejections, and PostHog >7d batch-export omissions are separated cleanly from real data loss.

**Safety rules** (closed partitions **[Confirmed 2026-12-04]**; remaining rules **[Proposed]**)
- **Closed partitions only [Confirmed]**: a run imports only UTC days within `[today(UTC) - retention_days, eligible_through(now)]`, where `eligible_through(now) = (now - 48h).date() - 1 day` (`today(UTC) - 3 days`, i.e., partitions whose UTC day ended at least 48 hours before the run — the exact same closed-partition line the GDPR job enforces, paired with the TTL retention lower bound). Newer days wait for the next run so the import never appends to a partition Pipelines may still write.
- **Repeatable**: each chunk (globally sorted per `(table, day)` and content-hashed as `<YYYYMMDD>-<ev|ed>-<sha256[:16]>`, scoped by `<source>:<project_id>:` in `hapsu-jobs`) has a deterministic scoped ID recorded in both the Iceberg snapshot summary (`hapsu.jobs.import-chunks`, covering crash-recovery between commit and ledger write) and a durable import ledger (`hapsu-jobs/gdpr/import-ledger/<table>/<day>.json`, surviving the 1-day snapshot expiration), so an unchanged re-run skips every chunk and adds 0 rows even days or weeks later, while a day re-exported with late-arriving rows gets new chunk IDs for any chunks whose sorted contents change rather than silently dropping the new rows (queries still collapse overlaps via `(project_id, event_id)`).
- **Never alongside a deletion batch**: the load step takes the GDPR lease. Imported rows fall under the same deletion predicate as live rows. Deleting a user from Hapsu does not delete them from PostHog, so a later import brings them back unless they are deleted there first; this is documented as the operator's responsibility, like stopping re-ingestion (Section 6.4).
- **No dual sending during cutover**: two SDK instances in one app issue different `uuid`s for the same action, which cannot be collapsed. The documented sequence is: import history → release the app and servers with `host` pointing to Hapsu → repeat the import while old versions still send to PostHog → final import when that stops.

**Cloudflare practice check (2026-12-04)**: the Basin Catalog docs describe a standard Iceberg REST catalog that several engines can read and write, and say nothing for or against a second writer next to a Pipelines sink, a way to set `__ingest_ts`, or a bulk-load path through Pipelines. There is no recommended practice to follow here; the evidence is PoC 1 and PoC 3.

**Verification gate — import rehearsal (work plan X5)**: import the last 365 days of a real PostHog project into a temporary instance that is also receiving live traffic.

| What is checked | Pass criterion |
|---|---|
| Completeness | Per-day, per-event-name counts match PostHog; every difference is a counted discard |
| Identity | One `identify` edge per imported `$identify` row with a usable `$anon_distinct_id`; the first link per anonymous ID is the one PostHog received first |
| Time and pruning | Among imported rows: 0 outside `received_at - 30 days <= occurred_at <= received_at + 5 minutes`, and 0 where `__ingest_ts <> received_at`; a query bounded by the standard pruning rule returns the same rows as one bounded only by the import window |
| Jobs | TTL plan accepts the imported files (column statistics present); a GDPR deletion of one imported user leaves 0 rows; compaction leaves row counts unchanged |
| Repeatability and coexistence | A second run adds 0 rows; live rows sent during the import are all present |

*To verify first*: the columns PostHog's file download export actually carries (`timestamp`, and whether a server receive time is included). If there is no receive time, `received_at` is PostHog's `timestamp`, as the row rules already say.

---

## 7. Alternatives Considered and Positioning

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

---

## 8. Open Questions and Verification Gates

**Technical Verification Gates (Mandatory Before Final Freeze)**

1. ~~**Day 0 Smoke (9 checks)**~~ **Done (`GO_POC1`, 2026-11-28)**: Verified `day(__ingest_ts)` partitioning & manifest pruning, `timestamp`/`string` physical types, `result.metrics` actual bytes, silent drop on schema violation (~2 min visibility), `ROW_NUMBER`/`QUALIFY`/`NOT IN` support (no `MIN_BY`), `1d` minimum snapshots, per-table compaction toggles, CoW fallback, and unquoted reserved identifiers.
2. **PoC 1–3 Execution (Next Gate)**: Verify Basin SQL standalone performance, cost, and 1%-duplicate revenue/funnel accuracy (PoC 1); 24-hour soak of both Pipelines sets (PoC 2); and weekly TTL/GDPR **concurrent commit over a >150 s prepare window (`snap_changed=True`)** + 365-day user deletion (incl. PostHog) & shared-device protection on the same day, plus non-G1-blocking follow-ups (R2 object disappearance & re-query after `1d` snapshot expiration, and S+3+ rewrite of Pipelines-written partitions) (PoC 3).
3. **PoC 4–5 Execution**: Verify 5-minute provisioning, Remote MCP OAuth/Access, static/`EXPLAIN` `__ingest_ts` guardrails, and custom-domain caching (PoC 4); and real-device/emulator-recorded RN + Python SDK per-status retries, promoted-column fill rates, empirical costs, and DO byte quota + Rate Limiting abuse defense (PoC 5).
4. **Promoted Columns & Production Stream Freeze**: After confirming live fill rates in PoC 5, freeze the production stream schemas for `events` (30 user columns + system `__ingest_ts`) and `identity_edges` (9 columns).
5. **Pin Contract-Test SDK Versions**: Pin target versions for Segment (`@segment/analytics-react-native` 2.24.x, `segment-analytics-python`) and PostHog (`posthog-react-native` 4.x, **`posthog` Python 7.x V0 mode**), and confirm real-device/emulator RN recordings and per-status retry behavior.
6. **OAuth MCP in v0**: Decide whether to include OAuth (required by web connectors) out of the box in v0 alongside Bearer auth (Claude Code/Cursor).
7. **Pipelines GraphQL Drop Metrics**: Verify the GraphQL dataset name for Pipelines drop metrics using an `Analytics Read` token (fall back to Worker pre-validation quarantine counters if unavailable).
8. **PostHog Import Rehearsal** (Section 6.9, work plan X5): import the last 365 days of a real PostHog project into a temporary instance and pass the five checks of Section 6.9. Not a condition for G2: the import changes no stream schema.

*(Confirmed product & architectural decisions: name `Hapsu` + MIT license; open source for external self-hosters; **100% Cloudflare Lean Basin + weekly TTL/GDPR cleanup job (Workflows + Containers, CoW two-phase commit)**; **Remote MCP mandatory**; **2 v0 adapters: Segment + PostHog (shared across RN, web, and Python 7.x server SDKs)**; RN mobile, web (`posthog-js`, `analytics.js`), and Python backend server sources; canonical schemas `events` (30 columns + `__ingest_ts`, `day(__ingest_ts)` partitions) and `identity_edges` (9 columns); `at-least-once` duplicate model; 365-day default TTL (`events` + `identity_edges`) + `1d` snapshots + weekly GDPR batch deletion (~3-day physical deletion); multi-project for convenience only; **PostHog history import in v0 (events only, last 365 days by default; decided 2026-12-04)**; other historical backfills, latest-user-properties views, and group analytics out of v0 scope.)*

---

## 9. References

**Segment & PostHog SDKs (v0 Targets)**
- Segment Common Spec: https://www.twilio.com/docs/segment/connections/spec/common
- Segment HTTP Tracking API (`/v1/batch`): https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/server/http-api
- Analytics for React Native (MIT): https://github.com/segmentio/analytics-react-native
- Analytics for Python (`segment-analytics-python`, MIT): https://github.com/segmentio/analytics-python
- PostHog Capture & Batch API: https://posthog.com/docs/api/capture
- PostHog React Native SDK: https://posthog.com/docs/libraries/react-native
- PostHog Python SDK (`posthog-python`, MIT): https://github.com/PostHog/posthog-python
- PostHog File Download Exports (source of `hapsu import posthog`): https://posthog.com/docs/data-pipelines/file-download-exports

**Cloudflare Basin (formerly Pipelines / R2 Data Catalog / R2 SQL)**
- Basin Pricing: https://developers.cloudflare.com/basin/platform/pricing/
- Basin Pipelines Limits: https://developers.cloudflare.com/pipelines/platform/limits/
- Basin Pipelines Stream Management (immutable schema, drops violating events): https://developers.cloudflare.com/basin-pipelines/streams/manage-streams/
- Basin Pipelines Pipeline Management (immutable SQL): https://developers.cloudflare.com/basin-pipelines/pipelines/manage-pipelines/
- Basin Catalog Sink (60 s minimum roll, R2 Admin token): https://developers.cloudflare.com/pipelines/sinks/available-sinks/r2-data-catalog/
- Basin Catalog Table Maintenance (auto compaction, snapshot retention): https://developers.cloudflare.com/basin-catalog/table-maintenance/
- Basin Catalog DuckDB Config (partitioned table `DELETE` unsupported): https://developers.cloudflare.com/basin-catalog/config-examples/duckdb/
- Basin Catalog Changelog (2026-07 read-only catalog tokens): https://developers.cloudflare.com/changelog/product/basin-catalog/
- Basin SQL Reference: https://developers.cloudflare.com/basin-sql/sql-reference/
- Basin SQL Limitations & Best Practices (pre-execution budget `400` rejections): https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/
- Basin SQL REST Queries & Token Permissions: https://developers.cloudflare.com/basin-sql/query-data/
- Basin SQL Changelog: https://developers.cloudflare.com/changelog/product/basin-sql/

**Cloudflare Workers · MCP · Terraform**
- Remote MCP Server (`agents/mcp/server`, `createMcpHandler`, Streamable HTTP): https://developers.cloudflare.com/agents/model-context-protocol/transport/
- Workers Pricing & Cache API: https://developers.cloudflare.com/workers/platform/pricing/ , https://developers.cloudflare.com/workers/runtime-apis/cache/
- Deploy to Cloudflare Button Support: https://developers.cloudflare.com/workers/platform/deploy-buttons/
- Cloudflare Terraform Provider (`v5.29.0` checked — no Containers resource and read-only `cloudflare_r2_data_catalog.maintenance_config`, so v0 ships no Terraform): https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs

**Prior Open-Source Art & Alternatives**
- `cliftonc/icelight` (MIT, Cloudflare Basin + Drizzle Cube + MCP): https://github.com/cliftonc/icelight
- `sidequery/hogflare` (PostHog-compatible CF Worker, no LICENSE): https://github.com/sidequery/hogflare
- `olup/porcupine` (MIT, Go + DuckLake + PostHog/Segment + MCP): https://github.com/olup/porcupine
- `pug-sh/pug` (AGPL-3.0, Go + ClickHouse + NATS + Postgres + MCP): https://github.com/pug-sh/pug
- GCP BigQuery Pricing (on-demand uncompressed logical bytes): https://cloud.google.com/bigquery/pricing
