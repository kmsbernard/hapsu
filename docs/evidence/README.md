# Measurement evidence

## PoC reports

Machine-readable reports of the five v0 PoCs. They back the numbers in [spec 6.7](../spec/6.7-non-functional.md), [spec 6.8](../spec/6.8-cost-and-gates.md) and the [cost guide](../guides/costs-and-quotas.md), and the spec 6.7 and 6.8 tests in `packages/checks/test/` read them.

| File | PoC |
|---|---|
| `poc-1.json` | Basin SQL at 100M and 600M rows |
| `poc-2.json` | 24-hour ingest soak |
| `poc-3.json` | TTL and GDPR jobs |
| `poc-4.json` | Remote MCP |
| `poc-5.json` | Retries, leaked-key defense and cost model |

The files are kept as they were recorded, so paths inside them that start with `poc/` refer to the [tree before `poc/` was removed](https://github.com/kmsbernard/hapsu/tree/ebb2978a161ddcdffc8c6ef9bd03ddf075eb74d4/poc).

## Live checks

Measurements made outside the PoCs that the code, specs and guides rely on.

| File | What was measured |
|---|---|
| [rn-error-retries.md](./rn-error-retries.md) | What the Segment and PostHog React Native SDKs do with events after `400`, `401`, `413`, `429`, `503` and a disconnect |
| [custom-domains-and-access.md](./custom-domains-and-access.md) | `hapsu init` domain and Cloudflare Access steps: DNS conflicts, propagation, and service-token answers |
| [mcp-apps-managed-oauth.md](./mcp-apps-managed-oauth.md) | MCP Apps views in Claude Desktop behind Access Managed OAuth |
| [mixpanel-import-rehearsal.md](./mixpanel-import-rehearsal.md) | `hapsu import mixpanel` over 363 closed days (the importable part of the 365-day window) of a real Mixpanel project on a temporary instance with live traffic: row counts, reruns, export repeats, time and cost (#244) |
| [posthog-import-rehearsal.md](./posthog-import-rehearsal.md) | `hapsu import posthog` over five consecutive closed days including the busiest of a real PostHog project on a temporary instance with live traffic: the five spec 6.9 checks, a second run, stage timings, memory, export look-back and cost (#73) |
| [mixpanel-import-proof.md](./mixpanel-import-proof.md) | `hapsu import mixpanel` Check B and Check D on the closed seeded day 2026-12-12 (rows, rerun, cost, teardown), and what Mixpanel's ID merge does to an anonymous event on export (#246) |
