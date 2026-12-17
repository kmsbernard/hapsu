# Measurement evidence

## PoC reports

Machine-readable reports of the five v0 PoCs, cited by the gate history in [spec 6.8](../spec/6.8-cost-and-gates.md).

| File | PoC |
|---|---|
| `poc-1.json` | Basin SQL at 100M and 600M rows |
| `poc-2.json` | 24-hour ingest soak |
| `poc-3.json` | TTL and GDPR jobs |
| `poc-4.json` | Remote MCP |
| `poc-5.json` | Retries, leaked-key defense and cost model |

The files are kept as they were recorded, so paths inside them that start with `poc/` refer to the [tree before `poc/` was removed](https://github.com/kmsbernard/hapsu/tree/ebb2978a161ddcdffc8c6ef9bd03ddf075eb74d4/poc).

## Live checks

Measurements made outside the PoCs.

| File | What was measured |
|---|---|
| [posthog-import-rehearsal.md](./posthog-import-rehearsal.md) | `hapsu import posthog` over five consecutive closed days including the busiest of a real PostHog project on a temporary instance with live traffic: the five spec 6.9 checks, a second run, stage timings, memory, export look-back and cost (#73) |
