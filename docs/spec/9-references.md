# 9 References

> Part of the Hapsu spec. Overview, goals and decision history: [project brief](../hapsu-project-brief.md). The section number is a stable ID: code, tests and reports cite this file as `brief §9`.

**Segment & PostHog SDKs (v0 Targets)**
- Segment Common Spec: https://www.twilio.com/docs/segment/connections/spec/common
- Segment HTTP Tracking API (`/v1/batch`): https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/server/http-api
- Analytics for React Native (MIT): https://github.com/segmentio/analytics-react-native
- Analytics for Python (`segment-analytics-python`, MIT): https://github.com/segmentio/analytics-python
- PostHog Capture & Batch API: https://posthog.com/docs/api/capture
- PostHog React Native SDK: https://posthog.com/docs/libraries/react-native
- PostHog Python SDK (`posthog-python`, MIT): https://github.com/PostHog/posthog-python
- PostHog File Download Exports (source of `hapsu import posthog`): https://posthog.com/docs/data-pipelines/file-download-exports

**Mixpanel (v0 contract; adapter not built yet)**
- The row contract is spec 6.2 ("Mixpanel Adapter") and spec 6.3 ("Mixpanel Mapping Table"). Setup is not in the guides until task F7 ([#58](https://github.com/kmsbernard/hapsu/issues/58)) and I11–I14 land. Official ingestion docs were read for that contract from `docs.mixpanel.com` (design: [mixpanel-adapter-work-plan.md](../designs/mixpanel-adapter-work-plan.md)).

**RevenueCat (v0 Webhook Source)**
- Webhooks (authorization header, HMAC signing, response and retry rules): https://www.revenuecat.com/docs/integrations/webhooks
- Event types and fields: https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields
- Sample events: https://www.revenuecat.com/docs/integrations/webhooks/sample-events
- Event flows: https://www.revenuecat.com/docs/integrations/webhooks/event-flows
- PostHog integration (default event names, `$posthogUserId`): https://www.revenuecat.com/docs/integrations/third-party-integrations/posthog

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
