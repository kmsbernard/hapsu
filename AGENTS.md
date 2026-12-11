# Hapsu — Agent Guide

> **Maintainer & contributor guide:** Operating rules and repository invariants for AI agents and contributors working on Hapsu. Self-hosters looking to deploy Hapsu should start with [README.md](./README.md) and [Getting Started](./docs/guides/getting-started.md).

Hapsu is a serverless, self-hosted event collector on Cloudflare that AI agents query over Remote MCP.

## Where Things Are Decided

- **What Hapsu is and what was decided**: [docs/hapsu-project-brief.md](./docs/hapsu-project-brief.md)
- **How each part must behave**: [docs/spec/](./docs/spec/), one file per brief section
- **What is left to do**: [GitHub issues](https://github.com/kmsbernard/hapsu/issues), using [issue tracking](./docs/issue-tracking.md)
- **Which instances are off limits**: the operator's local list, `HAPSU_PROTECTED_INSTANCES` and `protected-instances.json` ([operations guide](./docs/guides/operations.md#6-tearing-down-an-instance))
- **What was already done and measured**: [docs/completed-work.md](./docs/completed-work.md)

If they conflict: brief and spec > recorded gate decisions and issues > this file. If you think the brief or spec is wrong, or the code already contradicts it, say so. Do not quietly follow either one.

## What Good Work Means Here

- Every spec rule your change touches has a test. Decision tables and mapping tables are tested row by row.
- `pnpm check` passes on Node 24 with pnpm 10, and so does everything CI runs (`.github/workflows/ci.yml` runs more than `pnpm check`).
- A check that could not run is reported as not run, never as passed. Empty secrets fail the job: `packages/checks/test/workflows.test.ts`.
- Every `test` script and every `test_*.py` / `*_test.py` runs in `.github/workflows/ci.yml`, or is listed in `packages/checks/ci-allowlist.json` with a reason and `expires_when` (`packages/checks/test/ci-coverage.test.ts`).
- A Vitest skip fails CI unless it is listed in `packages/checks/skip-allowlist.json` with a reason and `expires_when`. Workflows do not set `HARNESS_SKIP_GOLDEN`, `HARNESS_FILTER_*`, or `QUALITY_*` (`packages/checks/test/workflows.test.ts`). In GitHub Actions, python-parity fails when neither `uv` nor `python3` can run; a local run without Python may still skip.
- A run on `main` of CI, Nightly Staging E2E, Nightly Import Verification (Check D), Weekly SDK Drift Check, Issue Auto-Unblock, Main Health, or Release (M3 Draft) that fails, times out, or reports `BLOCKED_*` opens or updates one open `ci-failure` issue. Release on a `v*` tag is watched too. The next success closes it (`.github/workflows/ops-alert.yml`). After that file is on the default branch, the drill is `gh workflow run ops-alert.yml -f simulate_failure=failure` and then `-f simulate_failure=success`. Ops Alert does not watch itself.
- `main-health` is the backstop for commits on `main`. It runs on each push to `main`, after CI completes on `main`, and daily. The alarm follows the latest completed `check` among the latest 20 first-parent commits. A red commit followed by a green `check` on a newer main commit counts as recovered, and the alarm stays red while the latest completed commit is red. A run still in progress for under 15 minutes keeps that last completed state. A commit with no completed run yet is not red until it is older than that. A push to `main` does not cancel an in-progress CI run. Because Ops Alert cannot watch itself, `main-health` opens or closes the `Ops Alert` `ci-failure` issue from Ops Alert's latest completed non-drill run on `main`. Branch protection that requires the `check` context is applied by the PM.
- Whatever you built differently from the spec, and every decision the spec did not cover, is written down where the reviewer will see it.
- Before merging, the current change passes the full CI `check` job and is reviewed by an agent or model other than the implementer. Record the reviewer, scope, findings, resolution and checks in the PR or a review note ([guidance](./docs/reviews/README.md)). Re-review substantive changes after approval; a documentation-only or review-record follow-up does not require a new approval merely because its commit SHA changed. No approval labels, commit trailers, or machine-validated review front matter are required.
- The PM continues to review component contracts. G2 and M3 decisions, cost-bearing work, production resource changes, and maintainer approval of recording-waiver and golden-row reasons retain their existing approval requirements. Record the decision in the relevant issue or PR; routine file edits do not require a separate label approval.
- Pick work from your role's `state:ready` GitHub issue queue, move it to `state:in-progress` (commenting your agent/branch claim), and link PRs with `Closes #N` (or `Refs #N`). Live waiver expiry and known-defect pin staleness are checked directly against GitHub in CI by `packages/checks/src/issue-audit.ts` (no committed issue snapshot; filing unrelated issues never blocks CI). `.github/workflows/issue-unblock.yml` reconciles `state:blocked` and `state:ready` across the board on issue close/reopen and every 6 hours via targeted add-first label transitions with next-sweep recovery. Gate decisions live authoritatively in `docs/gates.json`; issue `#52` is a mirror.

## Invariants

- **One source for the schema** (`packages/schema/tables/*.json`). Doc column tables are checked by `packages/checks/test/doc-columns.test.ts`.
- **Generated files are never edited by hand.** Paths: `packages/schema/streams/`, `packages/schema/src/generated/tables.ts` (`packages/schema/test/schema.test.ts`, `generate --check`), and `apps/mcp/src/generated/viewer-html.ts` (`apps/mcp` `build:ui --check`, run by `pnpm test`).
- **Nothing reaches a stream unvalidated.** Pipelines silently drops a record that violates the stream schema, so every record passes the row validators before `send()`.
- **Stream schemas cannot change once created.** Everything created before gate G2 is disposable.
- **`packages/schema`, the public interface of `packages/core`, and the public interface of `harness/core` are the contracts between components.** The PM reviews and merges a pull request that changes any of them (brief amendment 15).
- **`hapsu-ingest` never holds an R2 token.** It writes through Pipelines bindings only.
- **Cloudflare's current recommended practice wins** over the brief's wording and over a custom design. These products change often, so check current docs instead of relying on memory. If following the recommendation would give up something that matters (a guarantee, cost), raise it instead of deciding alone.

## Cloudflare Account Safety

- Create instances only with `hapsu init --disposable` (or `provision.py`), and delete only the instance your own run created, by the name in its state file. Never pass `--allow-non-disposable`. Everything else in the account belongs to someone else's run; `HAPSU_PROTECTED_INSTANCES` and `protected-instances.json` in the Hapsu config directory list what the CLI and `provision.py` refuse. Instance names never go into `packages/cli/src` (`packages/checks/test/safety.test.ts`).
- An instance is created, upgraded and torn down as a whole through the `hapsu` CLI, never one Worker at a time.
- Every run removes what it created, also when it fails.
- Cost-bearing work needs approval first, with the estimated cost stated. The PM approves it while the hapsu total stays at or under $100/month (the RevenueCat throwaway project, tunnels, and vendor costs). Anything above that needs Minsik Kim first (brief amendment 15). Anything that cannot be undone needs approval first.
- Non-disposable instances (`hapsu-<label>`) are created or deleted only with human approval (after G2). Every instance carries `_hapsu/instance.json` and `HAPSU_INSTANCE=<instance>` ownership markers.
- Tokens come from the environment. Tokens and account IDs never appear in the repo, logs, reports or PR descriptions.
- Automated runs set `HAPSU_NO_STORED_AUTH=1`. Enforced on `nightly-e2e.yml` by `packages/checks/test/workflows.test.ts`.
- The HTTP endpoint of a stream is unauthenticated. It stays off unless a harness has no Worker in front of it.

## Vendor Account Safety

Applies to every verification harness run that talks to a vendor (Segment, Mixpanel, PostHog; design in [docs/designs/protocol-verification-harness.md](./docs/designs/protocol-verification-harness.md) §9).

- Every service defines three project roles (`scratch`, `seeded`, `sample`) in the external harness state directory (`~/.local/state/hapsu-harness/`, `$XDG_STATE_HOME/hapsu-harness`, or `$HAPSU_HARNESS_STATE_DIR`). Write only to projects listed under `scratch` or `seeded`. If the state directory or `projects.json` is missing, stop and report; never guess a project.
- In GitHub Actions, `HARNESS_PROJECTS_JSON`, `HARNESS_APPROVALS_JSON`, and `HARNESS_SEED_LEDGER_JSON` are repository secrets, not variables. Enforced by `packages/checks/test/workflows.test.ts`.
- `sample` holds real user data and is strictly read-only. Raw exports stay only in the state directory while building the allowlisted shape inventory and are deleted immediately afterwards; never commit, log, or report raw sample data.
- Send only synthetic data to vendors. `seeded` is written exclusively by the seed job—never send probes or test traffic to it.
- Vendor credentials come from environment variables or `credentials.env` (mode `0600`) in the state directory—never in the repo, worktrees, logs, reports, or PRs, and never a write credential for a `sample` project. Committed webhook signing secrets must belong to a throwaway project whose webhook is deleted or rotated right after recording.
- Seeded import checks on a temporary Cloudflare instance require a recorded cost approval and ceiling. The PM approves that cost while the hapsu total stays at or under $100/month; anything above that needs Minsik Kim first (brief amendment 15).
- When a vendor rate limit or missing seed day blocks a check, stop and report it as blocked; do not retry in a loop.

## Verification Harness

In any session touching ingest adapters or history imports, start with `pnpm harness preflight` and use `pnpm harness verify <service> ingest|import [--level 1|2|3]`. See [harness/README.md](./harness/README.md) for the task-to-check matrix, adding a service without editing `harness/core/`, and PR review expectations. The PM approves the tools installed on the Mac and the Mac agent's command allowlist (brief amendment 15).

## PoCs

The v0 PoCs (1 to 6) are finished and their code was removed (#219). The machine-readable reports of PoC 1 to 5 are in [docs/evidence/](./docs/evidence/README.md), where the spec 6.7 and 6.8 tests read them. A new PoC runs with one command, cleans up even on failure, and records the measured value and verdict for each acceptance criterion in `docs/evidence/poc-<n>.json`.

## Working Notes

- **Roles**: the lead assigns tasks and prepares gate decisions. The PM reviews and merges hapsu pull requests, including changes to `packages/schema`, `packages/core`, and `harness/core`, and approves the tools installed on the Mac and the Mac agent's command allowlist (brief amendment 15). Review by an agent or model other than the implementer is kept.
- **Commit and push**: after review and tests pass, the lead commits and pushes at their discretion and reports afterward (user instruction, 2026-11-29). Deleting Cloudflare instances still needs approval first. A cost-bearing run needs approval first, with the estimated cost stated: the PM approves it while the hapsu total stays at or under $100/month (the RevenueCat throwaway project, tunnels, and vendor costs), and anything above that needs Minsik Kim first (brief amendment 15).
- **One deployment at a time**: concurrent instance deployments collide on the account.
- **Cloudflare API from Python**: `urllib` is blocked as a bot (403, code 1010). Use `curl` or Node `fetch`.
- **GitHub Actions logs**: `gh run view --log` truncates lines over 64 KiB. Fetch raw logs with `gh api repos/<owner>/<repo>/actions/jobs/<id>/logs`.
- **Nightly E2E**: the schedule starts 6 to 20 hours after its cron time. By design it does not exercise the TTL drop or the GDPR rewrite (the data is minutes old), only that both Workflows and the container start and finish.
