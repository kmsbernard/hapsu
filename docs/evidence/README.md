# PoC measurement reports

Machine-readable reports of the five v0 PoCs. They back the numbers in [spec 6.7](../spec/6.7-non-functional.md), [spec 6.8](../spec/6.8-cost-and-gates.md) and the [cost guide](../guides/costs-and-quotas.md), and the spec 6.7 and 6.8 tests in `packages/checks/test/` read them.

| File | PoC |
|---|---|
| `poc-1.json` | Basin SQL at 100M and 600M rows |
| `poc-2.json` | 24-hour ingest soak |
| `poc-3.json` | TTL and GDPR jobs |
| `poc-4.json` | Remote MCP |
| `poc-5.json` | Retries, leaked-key defense and cost model |

The files are kept as they were recorded, so paths inside them that start with `poc/` refer to the [tree before `poc/` was removed](https://github.com/kmsbernard/hapsu/tree/ebb2978a161ddcdffc8c6ef9bd03ddf075eb74d4/poc).
