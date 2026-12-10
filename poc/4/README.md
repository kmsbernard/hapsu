# PoC 4 · Initial Deployment, Remote MCP, SQL Guardrails & Cache

`P5` runs from initial deployment through teardown on a single fresh instance. Live run outputs default to `poc/4/report.json` and `poc/4/report.md`. Offline self-tests write reports in the same format to a temporary directory and delete them afterward.

## Offline Self-Test

Requires Node 24 and pnpm 10. Run from the repository root:

```sh
nvm use
pnpm install --frozen-lockfile
node --experimental-transform-types --disable-warning=ExperimentalWarning --test poc/4/test/selftest.mjs
```

The self-test uses a loopback HTTP server, fake CLI, and synthetic clock. Locally, it exercises the real 6-tool registry, SQL guard, MCP result encoder, and Basin EXPLAIN parser. It injects success, boundary values, partial deployment, ingest delay / query failure, invalid cache responses, teardown verification failure, and custom-domain delay / unreachability / wrong-instance routing / post-teardown leftovers / listing failures, and scans both reports plus stdout/stderr for synthetic secret leaks. Run `pnpm check` separately.

## Live Execution

1. Prepare a Cloudflare Paid account with R2, Basin, Pipelines, Workers, and Containers enabled, plus a `workers.dev` subdomain.
2. Prepare Node 24, pnpm 10, and a running Docker daemon.
3. From the repository root, run `pnpm install --frozen-lockfile` and `pnpm --filter @hapsu/cli build`.
4. Export deploy credentials `CF_API_TOKEN` and `CF_ACCOUNT_ID`. Exact permissions checked by the CLI are listed in `node packages/cli/dist/hapsu.js init --help`.
5. Set `HAPSU_DATA_TOKEN` to a data token with R2 Admin Read & Write and catalog permissions. Optionally set a separate SQL token in `HAPSU_SQL_TOKEN`. For a disposable account where the deploy token is also stored for sinks and Workers, explicitly pass `--single-token`.
6. The formal cache gate requires an operator-managed dedicated HTTPS host. When started, the command below prints the generated `hapsu-p5-xxxxxx-mcp` Worker name from the CLI. Once that Worker is deployed, attach the Custom Domain for this host to it. Right before the cache phase, the harness polls `/healthz` and an `initialize` call using this run's MCP Bearer token every 10 s for up to 10 min until both return 200; otherwise it fails with `CUSTOM_DOMAIN_NOT_READY`. The harness sends this run's MCP Bearer token to the specified URL. DNS and domain setup are the operator's responsibility. Deleting a Custom Domain does not automatically remove Cloudflare's Advanced Certificate, so clean that up manually after the run. [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

```sh
node --experimental-transform-types poc/4/poc4.mjs --mcp-custom-domain-url https://p5-mcp.example.com/mcp
```

For a domain-free rehearsal, run the single command below. Separate output directories per run preserve prior outputs:

```sh
node --experimental-transform-types poc/4/poc4.mjs --output-dir poc/.state/p5-rehearsal
```

`--keep-instance` preserves the instance for debugging; in that mode leftover count is `null` and teardown status is `KEPT_FOR_DEBUG`. The harness does not persist generated write keys or MCP tokens. If an instance is kept, teardown fails, or the process is killed, resume cleanup with the printed instance name:

```sh
node packages/cli/dist/hapsu.js teardown --name <instance-from-this-run> --yes --json
```

## Verdict Criteria

| Report Section | What Is Checked |
| --- | --- |
| `init` | Measured on a monotonic clock from start to finish of `hapsu init --label p5 --project p5 --json`. Fails if ≥ 300 s. Records per-step CLI timings plus prerequisite list and count separately. |
| `auth` | Verifies Streamable HTTP Bearer `initialize`, `tools/list`, and `tools/call` (200) plus initialized notification, public `/healthz` (200), and missing/invalid token (401). Validates protocol connectivity for Claude Code/Cursor clients (no GUI execution). OAuth is `NOT_IN_V0_SCOPE` per work-plan §8. |
| `tools` | Sends 3 Segment events plus a replay of the first Purchase, and 3 PostHog events using the generated write key. Polls uncached SQL for up to 7 min until 6 distinct event IDs, the duplicate, and 2 identity edges appear. Checks schema, table row counts, event names, masked email examples, and merged timeline. Executes every SQL example from `get_schema`, verifying 1 Purchase and sum 42 in the integer-revenue example. |
| `guards` | Missing time range and DELETE/DROP/INSERT must be rejected pre-execution with the expected issue codes. Verifies `user_id`/`anonymous_id` filter warnings, default `LIMIT 500` and max `10,000` rewriting, and positive `estimated_bytes` returned by the deployed MCP. Separately sends a real EXPLAIN to the same instance and runs the checkout's production guard with a 1-byte budget, verifying `scan_limit_exceeded` and 0 follow-up data queries. The Worker's budget comes from deploy config and cannot be overridden via tool arguments. |
| `cache` | Verifies miss → hit on repeated `list_events` inputs, non-negative `age_seconds` and `lookup_ms`, identical original `query` metrics, miss on changed arguments, and 401 + body isolation on bad auth and internal-path-like public GETs. Records nearest-rank p50/p95 of Worker-side cache lookup duration (`cache.lookup_ms`) alongside full client HTTP RTT (`client_p50_ms`/`client_p95_ms`) across 10 warm hits; fails if custom-domain server-side `p95_ms` ≥ 50 ms (per Cloudflare Workers timer rules, `lookup_ms` measures the `ToolResultCache.fetch` I/O boundary and excludes pure CPU). Custom-domain runs wait for domain readiness before measuring, recording `custom_domain_wait_s`, poll count, and final state (`ready`, `unreachable`, `not_hapsu_mcp`, `other_instance_or_blocked`). |
| `teardown` | In `finally`, runs `hapsu teardown --yes --json` strictly against the captured P5 instance name. Verifies CLI exit code, instance name, success flag, and post-delete `leftovers` and `verificationErrors`. Retries once on failure; listing failure records leftover count as `null`. Teardown duration includes retries. Because `hapsu teardown` does not inspect Workers Custom Domains, the harness queries `/workers/domains` with the deploy token afterward (read-only, never deletes) and records any domains still attached to this instance's Workers in `remaining_custom_domains`. Fails with `CUSTOM_DOMAIN_LEFTOVER` if ≥ 1, or `null` + `CUSTOM_DOMAINS_NOT_VERIFIED` on lookup failure or pagination overflow. Checked even in domain-free rehearsals. |

In v0, requested item `query_sql` maps to the actual tool `run_sql`, and `get_user_timeline` executes `resolve_identity`'s `data.timeline_sql` via `run_sql`. The other four tools are `get_schema`, `get_status`, `list_events`, and `list_property_keys`. SQL tools forward Basin's `result.metrics` into the MCP response body's `query` fields (`bytes_scanned`, `files_scanned`, `r2_requests_count`, `cache_hits`), and the harness validates all four metrics. The static tool `get_schema` returns `query: null`.

Caching uses Workers Caching invoked from the authenticated gateway via `ctx.exports.ToolResultCache.fetch`. Because cache keys belong to the Worker, hits may also appear on `workers.dev`. Domain-free `workers.dev` runs still verify body isolation and observable cache behavior while recording the custom-domain latency gate as `SKIP_NEEDS_CUSTOM_DOMAIN`. On a custom domain, `unavailable` is a failure. [Cloudflare Workers Caching Configuration](https://developers.cloudflare.com/workers/cache/configuration/) · [Cache Keys](https://developers.cloudflare.com/workers/cache/cache-keys/)

Verdict is `PASS` when all mandatory criteria pass, `CONDITIONAL_PASS` when only missing custom domain or explicit `--keep-instance` remains, and `FAIL` on any failure or unexecuted required stage. Exit codes: 0 for `PASS` / `CONDITIONAL_PASS`, 1 for `FAIL`, 2 for argument or report-write error. Strict gates check `verdict === "PASS"` in `report.json`.

The earlier `tools-live-check.ts` was an initial tool check using public streams and a local registry. The formal P5 entry point is `poc4.mjs`.
