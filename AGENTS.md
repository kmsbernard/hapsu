# Hapsu Agent Working Guidelines

These rules apply to all agents working in this repository. The source of truth for requirements is [docs/hapsu-project-brief.md](./docs/hapsu-project-brief.md), and task breakdown and ordering live in [docs/work-plan.md](./docs/work-plan.md). If the three documents conflict, precedence is: project brief > work plan > this document.

## Before You Start

1. Read the row for your assigned task ID in Section 4 of `docs/work-plan.md` and confirm all prerequisite tasks are `done`.
2. Read the sections listed in that row's "Brief" column **directly** in the project brief. Do not implement based solely on a task prompt's summary.
3. Create branches in the format `task/<ID>-<short-summary>` (e.g., `task/I3-segment-adapter`).

## Prefer Cloudflare-Recommended Practices

When using Cloudflare products, follow Cloudflare's current recommended approach whenever one exists. Recommended practices take precedence over wording in the brief or custom designs.

- Check current official documentation and `wrangler` warnings/recommendations before implementing. Newer products (Workflows, Containers, Pipelines, Basin) change APIs frequently—do not rely on memory.
- If the recommended approach differs from the brief, implement the recommended approach and document what changed in the PR description.
- If following the recommended approach gives up something important (guarantees, cost, etc.), do not silently deviate—escalate to the lead.

## Commands

Use the Node version in `.nvmrc` (24) and pnpm 10. The minimum supported Node version is 22.12 as required by wrangler; lower versions are rejected by `pnpm` (`engine-strict` in `.npmrc`). If your shell's default Node differs, run `nvm use` before working. Run Python scripts with `uv run --script`.

```bash
pnpm install
pnpm check        # lint + typecheck + test. Must pass before opening a PR.
pnpm format       # Biome auto-fix
pnpm generate     # Regenerate artifacts after editing packages/schema/tables/*.json
pnpm --filter @hapsu/ingest test   # Run tests for a single package
pnpm --filter @hapsu/ingest contract   # Live Python SDK contract tests (when changing SDK versions, ~5 min)

# Deployment: create and tear down an entire instance at once. Do not wrangler deploy individual Workers.
pnpm --filter hapsu build
node packages/cli/dist/hapsu.js init --label <label> --single-token   # creates hapsu-<label>-<6chars>
node packages/cli/dist/hapsu.js status --name <instance>
node packages/cli/dist/hapsu.js teardown --name <instance>
```

## Directories and Ownership

| Path | Contents | Writable Track |
|---|---|---|
| `packages/schema` | Single source of truth for stream schemas (`tables/*.json`), generated Pipelines schemas (`streams/`) and TS types, Zod validators | **Lead only** |
| `packages/core` | Pure normalization logic with no Workers API dependencies | Ingest (I). Public interface changes merged by lead |
| `packages/cli` | `hapsu` CLI (`auth`, `init`, `status`, `upgrade`, `webhook`, `teardown`, `import`, `queue-delete-user`, `tool`) | Deploy DX (D) |
| `apps/ingest` | `hapsu-ingest` Worker | Ingest (I) |
| `apps/mcp` | `hapsu-mcp` Worker | Query (M) |
| `apps/jobs` | `hapsu-jobs` Worker and PyIceberg container | Cleanup (C) |
| `poc/` | PoC harnesses, synthetic data generator, provisioning scripts | PoC (P) |
| `docs/` | Project brief, work plan, Day 0 smoke results | Lead |

Paths outside your track are read-only. If you need changes in another track's code, do not edit it directly—request it from the lead.

## Schema Rules

- Column names, types, nullability, and enum values belong **only** in `packages/schema/tables/*.json`. Do not duplicate column lists elsewhere; import `TABLES` and row types from `@hapsu/schema`.
- `streams/*.schema.json` and `src/generated/` are generated artifacts. Do not edit them by hand—run `pnpm generate`. Tests fail if generated files are stale.
- Pipelines silently drops records that violate the stream schema. Every record sent to a stream must pass `eventsRowSchema` / `identityEdgesRowSchema` before `send()`.
- Stream schemas are immutable after creation. All streams created before G2 (production stream freeze) are disposable.

## Cloudflare Account Safety Rules

- Create full instances (including Workers) with `hapsu init`, and temporary stacks that only need a bucket and Pipelines (without Workers) with `poc/lib/provision/provision.py`. Both tools only create and delete names matching `hapsu-<label>-<6-random-chars>`.
- Store names and credentials of persistent staging instances in `poc/.state/` (gitignored). Never write them into the repo.
- Create temporary resources exclusively through `poc/lib/provision/provision.py`. This script creates all names under a `hapsu-<taskID>-<6-random-chars>` prefix and only deletes prefixes matching that format.

  ```bash
  uv run --script poc/lib/provision/provision.py preflight            # Permission check (read-only)
  uv run --script poc/lib/provision/provision.py run --task p2 -- <cmd>   # Create → run command → always clean up
  uv run --script poc/lib/provision/provision.py list                 # Remaining hapsu-* resources in the account
  ```

- Unprefixed resources or production-named streams (`events_stream`, `identity_edges_stream`) may only be created or deleted after G2 with human approval.
- Pass tokens only via the `CF_API_TOKEN` environment variable. Never leave tokens in the repo, logs, reports, or PR descriptions. Do not write account IDs into reports either.
- Set `HAPSU_NO_STORED_AUTH=1` when running agents, `e2e/`, `poc/`, or `packages/cli/live/` harnesses on a developer machine so automated runs never accidentally read or mutate a developer's personal OS keychain / `~/.config/hapsu` credentials.
- Do not grant R2 Admin tokens to the Ingest track. `hapsu-ingest` uses only Pipelines bindings.
- Public HTTP endpoints on streams are open without authentication, so keep them disabled by default. Only harnesses that run without Workers may pass `--http-ingest`.
- Cost-incurring runs (PoC 1 bulk load, PoC 2 soak, PoC 5 attack simulation) require documenting the estimated cost and obtaining human approval before starting.

## Definition of Done

- `pnpm check` passes.
- Every applicable rule in the brief has a corresponding test. Decision tables and mapping tables are tested row by row.
- Document in the PR description anything implemented differently from the brief or any decision the brief did not specify. If you believe the brief is wrong, do not quietly conform—escalate to the lead.
- Update your task row's status in `docs/work-plan.md`.
- Reviewed by a session other than the implementer.

## PoC Report Contract

Every PoC follows the same format as Day 0: runs with a single command, cleans up resources even on failure, and writes `poc/<number>/report.md` plus machine-readable `report.json` (measured values per acceptance criterion and verdict code).
