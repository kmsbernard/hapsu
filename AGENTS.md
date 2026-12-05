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
| `harness/core` | Verification harness: shared library and its public interface (created by task H1a) | Interface changes merged by lead, like `packages/core` |
| `harness/protocols`, `harness/runtimes` | Harness manifest per adapter (SDK protocol or webhook source) and the modules that drive each kind of sender | Ingest (I) |
| `harness/services` | Per-vendor module: how to send to it and export from it, its probes, its import spec | Ingest (I) for probes and comparison tables · Deploy DX (D) · Cleanup (C) for the import spec |
| `harness/import` | Seed job and the import checks, written against the import spec | Deploy DX (D) · Cleanup (C) |
| `e2e/` | Nightly staging E2E | Deploy DX (D). The import stage also Cleanup (C) |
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

## Vendor Account Safety Rules (Verification Harness)

These apply to every run that talks to a vendor (Segment, Mixpanel, PostHog) on behalf of the verification harness (work plan track H; design in `docs/designs/protocol-verification-harness.md` §9).

- Every service has the same roles: a `scratch` project for ingest checks, a `seeded` project for import checks, and a `sample` project where an existing one with real data is listed. Write only to a vendor project that a human listed under the role `seeded` or `scratch`. The lists, the request ledger and the cost-approval record live in the harness state directory, outside the repository, because `poc/.state/` is empty in every new worktree: `~/.local/state/hapsu-harness/` (under `$XDG_STATE_HOME` when set), or the directory `HAPSU_HARNESS_STATE_DIR` names. If the directory or its `projects.json` is missing, stop and report; do not guess a location or a project.
- A project listed as `sample` holds real user data. Never write to it. A raw export from it exists only in the state directory, only while its inventory is being built, and is deleted afterwards; it never enters the repository, a worktree, a fixture, a report, a log or a PR description. Only the allowlisted shape inventory (design §9.6) may be committed.
- Send only synthetic data to a vendor.
- A signing secret committed so that a recorded webhook delivery verifies must belong to a throwaway vendor project, and its webhook must be deleted or rotated right after the recording.
- Vendor credentials come from environment variables or from `credentials.env` in the harness state directory (mode `0600`; human decision 2026-12-05). Never copy them into the repository, a worktree, a `.env` there, a log, a report or a PR description. Do not make a credential that can write to a `sample` project available in either place. This file is separate from the personal deploy credentials `hapsu auth` stores, which stay off for agents (`HAPSU_NO_STORED_AUTH=1`).
- The `seeded` project is written by the seed job alone. Do not send probes or test traffic to it: the import checks compare it with an exact expected set.
- The seeded import check on a temporary instance is a cost-incurring run. It needs the recorded human approval and its ceiling; without one, stop.
- When a vendor rate limit or a missing seed day blocks a check, stop and report it as blocked. Do not retry in a loop.

## Verification Harness Workflow

Run `pnpm harness preflight` first in any session touching ingest adapters or history imports: it reports available tools, the state directory (`~/.local/state/hapsu-harness/`), and which cells of the 6-cell grid (`ingest`/`import` × levels `1`/`2`/`3`) can run here. The uniform entry point for every service is `pnpm harness verify <service> ingest|import [--level 1|2|3]`.

### Which Check Belongs to Which Change

| Task | Inner loop (seconds to minutes) | Before review | Needs a person |
|---|---|---|---|
| **Record a new protocol before its adapter exists** | Write the wire part of the manifest and a driver; `pnpm harness record <protocol> --mode payloads --upstream stub`; read unknown requests | `pnpm harness record <protocol> --mode faults` | Native senders (device or emulator) |
| **Implement an adapter from recordings** | `pnpm harness inventory <protocol>`; write brief mapping-table tests; `pnpm harness check` until layers 1–2 pass | First `pnpm harness rows update --first-gen --reason "..."`; record against real Worker; `verify <service> ingest --level 3` | Mapping questions the brief does not answer |
| **Change a mapping rule** | Edit; `pnpm harness check` prints grouped diff; confirm groups are intended; `pnpm harness rows update --expect <cols> --reason "..."` | `verify <service> ingest --level 3` if changing time, duplicates, or identity | — |
| **React to a new SDK version** | Bump pin in manifest `senders`; record `--mode payloads`; review normalized diff | Record `--mode faults`; commit new fixture dir | Native senders |
| **Change the import** (`packages/cli/src/import/`, `apps/jobs`) | Local suites (incl. stager → loader parity) and `verify <service> import --level 1` | `verify <service> import --level 2`, then `--level 3` | Recorded cost approval for level 3 |
| **Add a protocol** | First two rows in order; `pnpm harness check` also enforces §6.5 manifest conformance | — | Mapping decision |
| **Add a webhook source** | Manifest with vendor sender; `render` from published samples → constructed fixtures; mapping-table tests; `pnpm harness check` | First `rows update --first-gen --reason "..."` | Real deliveries triggered in vendor dashboard/sandbox |

### Adding a Service (Zero Shared-Code Edits)

- **New SDK protocol**: add `harness/protocols/<protocol>/` (`classify`, `decode`, `events`, `findKeys`, `extractUserAgents`, `render`, `stubResponses`, `senders`), register in `harness/protocols/index.ts`, add drivers + brief mapping-table tests. Do not edit `harness/core/`, replay tests, or other manifests.
- **New webhook source**: add `harness/protocols/<source>/` with a `kind: "vendor"` sender and `render` (signing with Web Crypto when signed), add throwaway credentials in `harness/credentials.json`, commit constructed Format 2 fixtures under `fixtures/<source>/webhook/<version>/constructed/`, and run `pnpm harness rows update --first-gen`.
- **New vendor on an existing protocol**: add senders to that protocol's manifest and add a service module under `harness/services/`.
- **New sender runtime**: add a runtime module in `harness/runtimes/`.
- **Oracle comparison / history import**: add `oracle` / `import` (`ImportSpec`) in `harness/services/` without naming any service inside `harness/core/` or `harness/import/`.

### What a Pull Request Must Show

- `pnpm check` passes (including generic Level 1 replay, Layer 3 golden rows, manifest conformance, and §12 self-test).
- Every check that could not run (missing credentials, tools, approval, or human device/dashboard step) is reported honestly as not run / `BLOCKED_*`, never as passed.
- CI automatically posts the waiver delta and grouped golden-row changes (or first-generation column distribution) in the job summary; reviewers must inspect it whenever waivers or `.rows.json` files change.

## Definition of Done

- `pnpm check` passes.
- Every applicable rule in the brief has a corresponding test. Decision tables and mapping tables are tested row by row.
- Document in the PR description anything implemented differently from the brief or any decision the brief did not specify. If you believe the brief is wrong, do not quietly conform—escalate to the lead.
- Update your task row's status in `docs/work-plan.md`.
- A check that could not run (missing credentials, tools, approval, or a person) is reported as not run, never as passed. Say in the PR description what was verified and what was not.
- Reviewed by a session other than the implementer.

## PoC Report Contract

Every PoC follows the same format as Day 0: runs with a single command, cleans up resources even on failure, and writes `poc/<number>/report.md` plus machine-readable `report.json` (measured values per acceptance criterion and verdict code).
