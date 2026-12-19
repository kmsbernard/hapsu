# Hapsu Project Brief

> **Status:** v5 (2026-12-07), amended 2026-12-08, 2026-12-09, 2026-12-12 and 2026-12-19 (Decision History). Condensed from Draft v4.6 and its amendments, which are merged into the text below. The detailed contracts (§6.2–6.9, §7, §9) moved to [`docs/spec/`](./spec/) under the same section numbers, so `brief §6.3` in code, tests and reports still resolves. Earlier wording: `git show bf49732:docs/hapsu-project-brief.md`.
> **Reading order:** this brief says what Hapsu is and what was decided. The spec files say exactly how each part must behave. [GitHub issues](https://github.com/kmsbernard/hapsu/issues) say what is left to do.

## 1. Name and License

**Hapsu (합수)**, MIT. Korean for the confluence where streams merge into one: several SDK protocols flowing into a single canonical event schema.

## 2. One-Line Definition

An open-source, serverless, self-hosted event collector built for AI agents to analyze over **Remote MCP**. It ingests events from client and server SDKs and from third-party service webhooks through a Cloudflare Workers adapter layer, stores them in one canonical schema on **Cloudflare Basin (Apache Iceberg on R2)**, and queries them with **Basin SQL**.

## 3. Background

- We need a self-hosted event collector to replace PostHog. Its main consumers are AI agents, so human dashboards are not needed.
- Existing alternatives either depend on heavy infrastructure (Kafka, ClickHouse, Postgres) or center on dashboards. A single-container VPS design leaves disks, OOMs, backups and certificates to the operator and overlaps with `olup/porcupine`.
- Hapsu deploys into the operator's own Cloudflare account in about 5 minutes from a CLI, with no stateful servers, databases, backups or external cron. Comparison with each alternative: [§7](./spec/7-alternatives.md).

## 4. Goals

1. **Agent-first, Remote MCP.** Remote MCP (Streamable HTTP) is the primary interface. Agents can trace one user's timeline (7 days by default) and run multi-month funnels, retention and segment aggregations over arbitrary JSON properties, with identity merging.
2. **One canonical event schema** for every source.
3. **Multi-SDK adapter layer.** Segment, PostHog and Mixpanel protocols in v0, for React Native, web and Python server SDKs, plus webhooks from third-party services (RevenueCat first). Adding an adapter must stay easy.
4. **One query engine, open format.** Basin SQL only. Data is standard Apache Iceberg on R2, with zero egress and no lock-in.
5. **Zero-ops self-hosting.** Cloudflare managed components only: no custom stateful code except the per-write-key byte quota Durable Object, no always-on containers, no external cron, no KV. One `npx @hapsu/cli` path deploys, upgrades and tears down.
6. **Low cost.** $5.52/month at 10M events/month, $8.23–$19.30/month at 50M, and $19.21–$43.86/month at 100M (G2 model, corrected 2026-12-19; §6.8).
7. **Incremental scale-up.** v0 handles millions to tens of millions of events per month. Beyond that, a curation module is added next to the existing tables without touching the ingest path.
8. **Keep history when moving off PostHog or Mixpanel.** Change the SDK `host`, then one CLI command (`hapsu import posthog` or `hapsu import mixpanel`) copies the project's history into the same tables (including current Mixpanel `/engage` user profile snapshots).

## 5. Non-Goals

- Standalone human-facing dashboards, separate frontend apps, or public UI routes. In-conversation views served through MCP Apps inside `hapsu-mcp` are in scope.
- PostHog features other than ingestion: feature flags, session replay (`$snapshot`), surveys.
- CDP routing to other destinations. Segment's `integrations` field is ignored.
- Multiple database backends, multiple clouds, or two query engines. Vendor-neutral on-premises deployment.
- Terraform in v0. `npx @hapsu/cli` is the only deployment path; full-stack Terraform is reconsidered in v1.
- Sub-10-second freshness, zero physical duplicates, and sorted tables.
- Security isolation between projects. Multi-project is an organizational label only.
- History backfill from anything other than a PostHog or Mixpanel project (Segment history backfill stays out of v0). A webhook source stores only what it delivers after it is connected.
- Migrating vendor state other than PostHog events and Mixpanel events plus current `/engage` user profile snapshots (PostHog persons, Mixpanel `/groups` profiles and past profile revisions, cohorts, lookup tables, insights, flags, recordings). Third-party integrations that send to PostHog or Mixpanel are not redirected by the import.
- Being the system of record for subscription or entitlement state. Hapsu never calls a service back and must not be used to grant access.
- Materialized latest-user-properties views and group analytics.
- Transitive user-to-user merging through `alias`. Custom client SDKs. A self-managed message broker.

## 6. Requirements

### 6.1 Architecture

```text
SDKs (Segment · PostHog · Mixpanel)  /  service webhooks (RevenueCat)
        │ HTTPS
        ▼
hapsu-ingest   public Worker    adapters → canonical row → pre-validation → send()
        │                       per-key byte quota DO · rate limits · 5 MB body cap · no R2 token
        │ 2 Pipelines streams   (60 s roll, visible to queries after about 2 minutes)
        ▼
R2 + Basin Catalog (Iceberg v2)     events · identity_edges, partitioned by day(__ingest_ts)
        ▲                                   ▲
        │ read-only Basin SQL               │ changes the tables directly
hapsu-mcp   private Worker          hapsu-jobs   Cron → Workflows → Containers (scale to zero)
  Remote MCP · SQL guard            weekly TTL drop · weekly GDPR rewrite · history import (PostHog · Mixpanel)
  EXPLAIN pre-block · cache         the only holder of the R2 Admin token
```

- **Four always-on components** (`hapsu-ingest`, two Pipelines sets writing two Iceberg tables, `hapsu-mcp`, Basin SQL) and **one periodic job** (`hapsu-jobs`).
- **No contracts between components**: no two-table split, watermark, `UNION ALL`, metadata Durable Object, KV or external scheduler. Agents query the two real tables.
- **Ingest and MCP are separate Workers, hosts and tokens.** The public Worker holds no R2 token.
- **Sorting and physical deduplication are not done**, so automatic compaction stays on. Only TTL, GDPR deletion and history imports (PostHog and Mixpanel) change the tables, all inside `hapsu-jobs`.

### Decisions and accepted trade-offs

| Topic | Decision |
|---|---|
| Duplicates | `at-least-once`. `(project_id, event_id)` is the only deduplication key. Unique-user metrics are exact; counts use `COUNT(DISTINCT event_id)`; sums collapse to one row per `event_id` first |
| Freshness | About 2 minutes from ingest to query |
| Ordering | Tables are unsorted. Timelines default to 7 days |
| Pruning | Only `__ingest_ts` prunes partitions, so every `events` query must carry an `__ingest_ts` range |
| Retention and deletion | 365-day TTL on both tables. GDPR deletion is a weekly batch; files are physically gone about 3 days after the commit. Stopping re-ingestion is the application's job |
| Stream schemas | Immutable once created; production streams frozen at gate G2 (2026-12-09: `events` 30 columns + `__ingest_ts`, keeping all 7 core and 3 web promoted columns; `identity_edges` 9 columns). Allowed values of a column are checked by the Worker and are not part of a stream schema |
| Silent drops | Pipelines drops a schema-violating record after reporting success, so the Worker validates every record before `send()` |
| Identity | `distinct_id` is the one column for user filters, aggregation and joins. `identity_edges` holds anonymous-to-user links |
| Spend | Cloudflare has no hard spend cap. The per-key byte quota (default 100 GB/day, 12 GB/hour) bounds what a leaked write key can cost. An isolate reserves in proportion to what it spends (64 KB first, doubling), up to a chunk that is the smaller of the hourly budget / 1,500 and the daily budget / 12,500, at most 8 MB, so that a lowered budget or traffic spread thinly over many isolates is not refused for reservations nobody spends |
| Error responses | A revoked or unregistered write key gets `401`. A key over its quota gets `429 quota_exceeded` with `Retry-After` capped at 60 s; SDKs that give up before the window resets (PostHog RN and Python, after 4 attempts) lose those events, and the docs say so. Mixpanel routes are the exception: an unknown token gets `200` with `{"status": 0, "error": "invalid token"}` and every non-5xx error body has that shape, because Mixpanel's mobile SDKs resend on `401` and its Python SDK fails on any other body. A body that cannot be decoded gets the same `200` with `status: 0`, and success is `1`, or `{"status": 1, "error": null}` for a `verbose=1` request, as Mixpanel answers |
| Mixpanel scope | Live ingestion from the web, Python and React Native SDKs. Standalone `mixpanel-swift` and `mixpanel-android` apps are supported and covered by the React Native native-mode checks; they have no separate sender, fixture, or recording, and no version pin of their own (amendment 13). Profile and group updates (`/engage`, `/groups`) are stored as `identify` and `group` rows. Live `POST /import` remains refused with a clear error; history import of `/export` events, event-inferred `observed` device-to-user edges, and current `/engage` user profile snapshots is in v0 through `hapsu import mixpanel` (amendment 17, §6.9) |
| Cost table | A model (confirmed at G2, 2026-12-09; corrected 2026-12-19): bytes per event, batch sizes, compression and usage counts are measured (PoC 5), and the dollar amounts are list prices applied to them including Pipelines SQL transform (`$0.04/GB` after 50 GB/mo; Cloudflare's Pipelines pricing page: "Any query currently counts as a transform") and the 2027 R2 rate (`$0.0185/GB-month`) ($5.52/mo at 10M, $8.23–$19.30/mo at 50M, $19.21–$43.86/mo at 100M). A week of PoC 5 traffic stays inside the free allowances, so no invoice confirms the amounts |
| Instance names | One form for every instance, `hapsu-<label>`. A disposable instance puts a random string in its label. Not in force until issue N1 (#57) lands; until then every instance is `hapsu-<label>-<6 chars>` (`AGENTS.md`) |
| MCP auth | v0 ships Bearer tokens with an optional Cloudflare Access check. No OAuth server inside the Worker |
| Webhooks | Authenticated by their own secret, never by a public write key, so `source_protocol = 'revenuecat'` marks rows only the token holder can write |
| Engine | Basin SQL only. Container DuckDB, a VPS design and the two-table split were all rejected for v0 at G1 |
| Scale path | When timeline p95 exceeds 30 s, the duplicate rate exceeds 1%, scan cost exceeds $20/month, or Basin SQL rejects multi-month funnels on its scan budget: keep `events` as a landing table and add a curated table with a daily sort and dedup job |

### Spec index

| § | Topic | File |
|---|---|---|
| 6.2 | Adapters: Segment, PostHog, webhook sources, common rules, error responses, contract tests | [spec/6.2-adapter-layer.md](./spec/6.2-adapter-layer.md) |
| 6.3 | Canonical schema: time decision table, `event_id`, `events` (30 columns + `__ingest_ts`), mapping tables, `identity_edges` (9 columns) | [spec/6.3-event-schema.md](./spec/6.3-event-schema.md) |
| 6.4 | Storage, `hapsu-jobs` (TTL, GDPR, import), query engine and SQL guardrails | [spec/6.4-storage-jobs-query.md](./spec/6.4-storage-jobs-query.md) |
| 6.5 | Remote MCP: layering, the 11 tools, MCP Apps views | [spec/6.5-remote-mcp.md](./spec/6.5-remote-mcp.md) |
| 6.6 | Deployment and upgrade through the `hapsu` CLI | [spec/6.6-deployment.md](./spec/6.6-deployment.md) |
| 6.7 | Security, privacy settings, observability, portability | [spec/6.7-non-functional.md](./spec/6.7-non-functional.md) |
| 6.8 | Known risks, monthly cost table, scale triggers | [spec/6.8-cost-and-gates.md](./spec/6.8-cost-and-gates.md) |
| 6.9 | History import (PostHog & Mixpanel) | [spec/6.9-posthog-import.md](./spec/6.9-posthog-import.md) |

Column names, types, nullability and allowed values have one source: `packages/schema/tables/*.json`. Where a spec table and that file differ, the file is what runs; report the difference.

## 7. Alternatives

[spec/7-alternatives.md](./spec/7-alternatives.md).

## 8. Open Questions and Gates

They live in the [issue tracker](https://github.com/kmsbernard/hapsu/issues): Gate G2 is approved (2026-12-09); remaining open work includes the Mixpanel history import (`#229`–`#233`), the PostHog import rehearsal (`#73`), the RevenueCat mapping rows that wait for recorded deliveries, and the OAuth path for web MCP connectors.

## 9. References

[spec/9-references.md](./spec/9-references.md).

## Decision History

| Date | Decision |
|---|---|
| 2026-11-28 | Day 0 smoke passed (`GO_POC1`): `day(__ingest_ts)` partitioning, about 2 minutes to visibility, `1d` minimum snapshot retention, silent drop on schema violation, copy-on-write deletes |
| 2026-11-29 | Draft v4.6: v0 deployment unified on the `hapsu` CLI |
| 2026-11-30 | Web scope added before G2: three web columns (`page_host`, `page_path`, `referrer_host`), browser libraries always `platform = 'web'`, Hapsu's own values under `context.hapsu.*` |
| 2026-12-03 | Gate G1 approved with exceptions: Lean Basin with the weekly TTL/GDPR job is locked in ([Checkpoint 2](https://github.com/kmsbernard/hapsu/blob/ebb2978a161ddcdffc8c6ef9bd03ddf075eb74d4/docs/checkpoints/2026-12-03-checkpoint-2-g1.md)) |
| 2026-12-04 (amendment 1) | The edge-only Terraform example is dropped. `hapsu init` becomes a guided installer that also offers custom domains and Cloudflare Access; it may read a pasted token |
| 2026-12-04 (amendment 2) | Third-party webhooks become a second kind of ingest source, RevenueCat first |
| 2026-12-04 (amendment 3) | The CLI's `cf` command group is flattened: `hapsu init`, `upgrade`, `status`, `webhook add`, `teardown` |
| 2026-12-04 (amendment 4) | PostHog history import is in v0 |
| 2026-12-04 (amendment 5) | `hapsu-cleanup` is renamed `hapsu-jobs` |
| 2026-12-04 (amendment 6) | The import runs only on Cloudflare, inside `hapsu-jobs`. The PostHog key is kept as a temporary Worker secret |
| 2026-12-05 (amendment 7) | MCP Apps: four UI-bound tools and one self-contained viewer served through `resources/read` |
| 2026-12-05 (amendment 8) | Three-tier contract testing and one verification harness for all adapters and history imports ([design](./designs/protocol-verification-harness.md)); the real-service tier writes only synthetic data to dedicated projects and reads real-data samples read-only without committing exports |
| 2026-12-05 | `hapsu auth` may store the deploy token in the OS keychain. No other credential is stored locally |
| 2026-12-07 | Brief condensed; contracts moved to `docs/spec/` |
| 2026-12-08 | Decided ahead of G2: `401` for revoked or unregistered write keys and `429 quota_exceeded` with `Retry-After` capped at 60 s are frozen as they are (decisions 8 and 13 ([#53](https://github.com/kmsbernard/hapsu/issues/53), [#54](https://github.com/kmsbernard/hapsu/issues/54))) |
| 2026-12-08 | Isolates reserve quota adaptively (64 KB first, doubling as it is spent), and the largest reservation is derived from the budgets (the smaller of hourly / 1,500 and daily / 12,500, at most 8 MB), after PoC 5 showed a lowered budget refusing legitimate traffic. The cost table is adopted as a model with measured inputs |
| 2026-12-08 (amendment 9) | A Mixpanel adapter is in v0: Mixpanel-shaped error bodies and `200` for an unknown token (an exception to §6.2 common rule 2), `/engage` and `/groups` stored as rows, `/import` refused. The spec text is in spec 6.2 and 6.3 (task B1, written 2026-12-09) |
| 2026-12-08 (amendment 10) | Every instance is named `hapsu-<label>`; the 6-character suffix goes, and disposable instances carry a random label. The current naming rule stays in force until issue N1 (#57) replaces it and the safeguard built on it |
| 2026-12-09 (amendment 11) | Mixpanel responses, settled while the spec was written (task B1): success is `1`, or the object for a `verbose=1` request, as Mixpanel answers; a body that cannot be decoded gets `200` with `status: 0` like an unknown token, while a body over a cap keeps `413` |
| 2026-12-09 (amendment 12) | PostHog Capture v1 (`POST /i/v1/analytics/events`, Bearer auth) is in v0, no longer deferred: the SDK versions a new user installs today (`posthog` 8.x and the current `posthog-node`, checked with 8.15.0 and 6.8.2; `posthog-react-native` 5.x by its source) send nothing else, so every event from them was answered `404`. The spec text follows in task B5 ([#62](https://github.com/kmsbernard/hapsu/issues/62)); until task I15 lands, only the pinned SDK versions work |
| 2026-12-09 (amendment 13) | Human decision. The v0 fresh-account check verifies Segment and PostHog React Native on both iOS and Android. PostHog Expo Go (pure JS) is out of v0. Standalone `mixpanel-swift` and `mixpanel-android` apps are supported in v0 and have no separate sender, fixture, or recording: the React Native iOS native and Android native checks cover their send path. Those apps may emit `mp_lib` values (`swift`, `iphone`, `android`) other than the React Native wrapper's `react-native`; the sender-class rule classifies those as clients. The standalone SDKs have no version pin of their own (`7.1.0` and `8.12.0` are only the versions `mixpanel-react-native` 4.1.0 pins for its native layers) |
| 2026-12-09 (amendment 14) | Maintainer decision. Until scratch re-recording exists, the weekly SDK drift job opens the `sdk-drift` issue on `UPDATE_AVAILABLE` as well as `NEEDS_REVIEW` and `BROKEN`. It still opens no pull request. This amends Decision 5 of the verification-harness design |
| 2026-12-09 (amendment 15) | Maintainer decision. Device and vendor recordings are automated as far as they can be. (1) Simulator and emulator recordings, vendor-sandbox deliveries and drift candidates that the verification-harness design excluded are in scope. A coding agent on a recording Mac runs them (iOS Simulator and Android Emulator; no physical device, no store account, no real purchase). Steps that cannot be code are instruction docs for that agent. This reverses the design's non-goals on automating device and emulator recordings and on triggering a vendor's webhooks automatically, including the restriction on opening tunnels. (2) A simulator or emulator recording counts as a device recording for task I11 and for the React Native call facts. (3) The nine constructed PostHog and Segment React Native scenarios are re-recorded where that can be automated; otherwise they are waived in the manifest, with the written reason in `harness/recording-waivers.json`. A maintainer approves that reason. Fields a simulator cannot produce are recorded as constructed, with a waiver whose reason is in `harness/recording-waivers.json`. Session replay (the `misc` scenario) is waived. If Segment 2.20.5 will not build, that pin is waived. Those reasons live in `harness/recording-waivers.json` and a maintainer approves them. (4) The archived Python captures are replaced by the `all-call-types` journey. Only the latest recording per sender is kept. (5) The `harness/core` change that lets the stub answer `200` with `status: 0`, answer by `verbose`, and match on more than method and path is one pull request, reviewed as a contract change by a maintainer. The engineer proposes how a resent record is detected. Senders gain a `host` field; that field is documented here and the type change comes later. (6) RevenueCat live-delivery recording (level 2) is in scope on a throwaway RevenueCat project, with the dashboard steps written down. Start with the dashboard control that sends a test event; a sandbox purchase comes later. The RevenueCat account is believed to be on Pro; that is not verified and is checked in a later pull request. (7) The drift job compares a candidate recording for React Native senders instead of stopping at `NATIVE_UPDATE_DUE`. The weekly CI schedule stays version-only (amendment 14). The Mac records a candidate when that weekly job reports a new version. `NATIVE_UPDATE_DUE` opens the `sdk-drift` issue; the code change is a later pull request. The Mac agent pushes branches whose names start with `rec/`, and the engineer bot opens the pull requests. (8) A designated approver may approve cost-bearing hapsu work while the total stays within the project's cost ceiling. That work includes creating the RevenueCat throwaway project, opening tunnels, and vendor costs. Anything above the project's cost ceiling needs a maintainer first. A maintainer reviews and merges hapsu pull requests, and approves the tools installed on the recording Mac and the Mac agent's command allowlist. |
| 2026-12-09 | The maintainer keeps approval of recording waivers and golden-row reasons, and the repo uses role names, not people. The reasons live in `harness/recording-waivers.json` and `fixtures/rows-changelog.json`, approved by the maintainer with the decision recorded in the relevant issue or PR (the approval-label mechanism was retired by amendment 16). |
| 2026-12-09 (amendment 16) | Human decision: remove the automated PR merge gate, its SHA-bound approval labels and gate-only code. Retain the full CI check and independent review by an agent or model other than the implementer before merging. Record reviews in the PR or a review note; re-review substantive changes, without requiring exact-SHA front matter or renewed labels for routine follow-ups. Maintainer review and existing approvals for G2, M3, cost-bearing work, production resource changes, and waiver/golden-row reasons remain. |
| 2026-12-12 (amendment 17) | Maintainer decision: Mixpanel history import (`hapsu import mixpanel`) is in v0, running on the existing `hapsu-jobs` `ImportWorkflow` and `ImportContainer` with zero new Workers, containers, Workflows, tables, or columns ([design](./designs/remote-mixpanel-import.md), §6.9, `#229`–`#233`). Scope covers `/api/2.0/export` events (US/EU/India, service account auth only), import-only event-inferred `observed` device-to-user identity edges (`$device:<$device_id>` → `$user_id`) because `/export` omits `$identify`, pre-2023 project timezone support (`--mixpanel-timezone` with probe and run guards), and current `/api/query/engage` user profile snapshots stored as ordinary append-only `$identify` rows in `events.traits` (imported by default with `--no-profiles` opt-out; pre-confirmation plan notes profiles usually hold names and email addresses; push tokens `$ios_devices` / `$android_devices` dropped; warn above 100,000 profiles until dense-day memory is measured live). Live `POST /import` on `hapsu-ingest` remains refused, PostHog import stays event-only, and Segment history backfill remains out of v0 (`#109`). |
| 2026-12-19 | Owner decision: correct the §6.8 cost model table and docs figures for two items: (a) Pipelines SQL transform (`$0.04/GB` after 50 GB/mo free, applied to the same uncompressed bytes as the sink, because Hapsu's `INSERT INTO <sink> SELECT * FROM <stream>` statement falls under Cloudflare's published Pipelines pricing note "Any query currently counts as a transform"), and (b) Cloudflare's 2027 R2 Standard storage rate (`$0.0185/GB-month`, whole GB-months rounded up after 10 GB free; effective 2027-01-01 for new subscriptions and 2027-03-15 for existing pay-as-you-go accounts). Updated totals: `$5.52/mo` at 10M, `$8.23–$19.30/mo` at 50M, `$19.21–$43.86/mo` at 100M; worst-case spend at the unchanged `100 GB/day` default quota becomes `$10/day` (`~$300/30 days`) at `$0.10/GB` combined. |
