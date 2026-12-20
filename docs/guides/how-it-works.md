# How it works

## Architecture

Four Cloudflare managed services run continuously, plus one private `hapsu-jobs` Worker with no public URL.

```text
[Mobile / Web / Backend SDKs + RevenueCat Webhooks]
                      │ HTTPS
                      ▼
  hapsu-ingest (public Worker, stateless)
    Segment + PostHog + Mixpanel + RevenueCat adapters
    → schema pre-validation → WriteKeyQuota DO
                      │
                      ▼
  Basin Pipelines ×2 (60-second roll)
                      │
                      ▼
  R2 + Basin Catalog (Apache Iceberg v2)
    ├─ events
    └─ identity_edges
        ▲                                     ▲
        │ read-only                           │ weekly (Sun 18:37 UTC) + on-demand import
  hapsu-mcp (private Worker)            hapsu-jobs (no public URL)
    Remote MCP + Basin SQL                365-day TTL drop · GDPR batch delete · PostHog/Mixpanel import
```

- **Strict credential isolation.** `hapsu-ingest`, `hapsu-mcp`, and `hapsu-jobs` deploy as separate Workers with separate credentials. The public ingest Worker holds **zero Cloudflare API tokens** (only its public write keys, the `INGEST_WRITE_KEYS` variable managed with `hapsu keys`, and optional webhook secrets).
- **Two real tables, no hidden views.** Agents inspect and query `events` and `identity_edges` directly with explicit SQL guardrails.
- **Open Iceberg format on R2.** Zero egress fees mean you can attach DuckDB or any Iceberg engine directly whenever you outgrow MCP queries.

---

## Trade-offs & Cost Expectations

Hapsu stays lean and serverless with five explicit trade-offs:

- **~2-minute ingestion lag.** Basin Pipelines rolls files every 60 seconds plus commit propagation; sub-second real-time analytics is not supported.
- **At-least-once delivery.** Unique-user metrics stay accurate; use `COUNT(DISTINCT event_id)` for event counts and deduplicate per `(project_id, event_id)` before summing revenue.
- **One canonical event schema across SDKs.** Events from Segment, PostHog, Mixpanel, and RevenueCat land in the same two tables, keyed by `distinct_id` (see [Query rules](./sql-guide.md#mandatory-query-rules)).
- **Cloudflare-native.** Runs on Workers, Durable Objects, Workflows, Containers, and Basin; it does not run on other clouds or on-premises.
- **Pay-as-you-go with no Cloudflare spending cap.** Hapsu caps ingest per write key (default `100 GB/day`, `$10/day` worst case) and scan bytes per query (default `200 GB`, `~$0.50` worst case). The modeled monthly cost at the six-month midpoint (unconfirmed by invoice; excluding catalog compaction and GDPR rewrites) is **$5.52/month** at 10M events, **$8.23–$19.30/month** at 50M events, and **$19.21–$43.86/month** at 100M events — see [Costs & Quotas](./costs-and-quotas.md) for unit prices and assumptions.

**Not included:** standalone web dashboards, feature flags, session replay, surveys, CDP routing, historical imports from sources other than PostHog and Mixpanel, group analytics, and multi-tenant security isolation between projects.
