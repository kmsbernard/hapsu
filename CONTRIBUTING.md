# Contributing to Hapsu

Thanks for your interest in contributing to Hapsu! This guide covers how to set up the repo locally, understand the layout, run checks, and submit a pull request.

## Prerequisites

- **Node.js 24** (see [`.nvmrc`](.nvmrc); minimum `22.12`)
- **pnpm 10** (`corepack enable` or install pnpm 10)
- **Optional:** [`uv`](https://docs.astral.sh/uv/) or `python3` to run the Python container tests, parity checks, and SQL quality evaluations locally

```bash
git clone https://github.com/kmsbernard/hapsu.git
cd hapsu
pnpm install
```

No Cloudflare account or vendor credentials are needed to build the repo or pass the full local test suite.

## Repository Layout

| Path | What lives here |
|---|---|
| `apps/ingest/` | Public collector Worker (`hapsu-ingest`): Segment, PostHog, Mixpanel, and RevenueCat adapters, row validation, and `WriteKeyQuota` / `QuarantineCounters` Durable Objects. |
| `apps/mcp/` | Private Remote MCP Worker (`hapsu-mcp`): the read-only MCP tools, SQL static guard, `EXPLAIN` scan ceiling, Basin SQL client, and MCP Apps UI views. |
| `apps/jobs/` | Private scheduled/on-demand Worker (`hapsu-jobs`) + Python PyIceberg container (`apps/jobs/container/`) for weekly TTL, GDPR batch deletion, and remote PostHog history import. |
| `packages/cli/` | The `hapsu` CLI (`init`, `auth`, `status`, `upgrade`, `webhook`, `import`, `queue-delete-user`, `tool`, `teardown`). |
| `packages/core/` | Shared normalization, time-invariant, and validation utilities. |
| `packages/schema/` | Single source of truth for table schemas (`packages/schema/tables/*.json`) and schema code generation. |
| `packages/checks/` | Repository-wide invariant tests (doc links, schema column tables, spec traceability, secret scanning, workflow safety). |
| `harness/` | Protocol verification harness (`pnpm harness check`, `verify`, `quality`, `drift`). See [`harness/README.md`](harness/README.md). |
| `fixtures/` | Recorded and constructed wire fixtures + golden normalized rows (`*.rows.json`). |
| `e2e/` | Live staging E2E runner (only for maintainer/CI staging runs). |
| `docs/` | User-facing self-hosting guides (`docs/guides/`), normative specs (`docs/spec/`), and architecture designs (`docs/designs/`). |

## Running Local Checks

Run the full check suite before opening a pull request:

```bash
pnpm check       # lint + typecheck + every workspace test
pnpm lint        # Biome lint & format check only
pnpm typecheck   # TypeScript typecheck only
```

Additional useful checks depending on what you touched:

```bash
# Ingest adapter fixtures, golden rows, and manifest conformance
pnpm harness check

# End-to-end simulated app + documented SQL quality check (requires uv)
pnpm harness quality --persons 120

# Python PyIceberg TTL/GDPR/import container tests (requires uv)
pnpm --filter @hapsu/jobs test:container
```

CI (`.github/workflows/ci.yml`) runs `pnpm check`, the analysis quality suite, Python container/provision/generator tests, skip-guard checks, and live issue/waiver checks. If a check could not run locally (for example because `uv` is not installed), report it honestly as **not run** rather than passed.

## Key Invariants & Contracts

- **Single schema source:** Edit `packages/schema/tables/*.json` and regenerate rather than hand-editing generated outputs (`packages/schema/streams/`, `packages/schema/src/generated/tables.ts`, `apps/mcp/src/generated/viewer-html.ts`).
- **Component contracts:** `packages/schema/`, the public interface of `packages/core`, and the public interface of `harness/core` are contracts between components and require maintainer/PM review.
- **No secrets in code or logs:** Never commit Cloudflare API tokens, account IDs, R2 keys, vendor credentials, or write keys. In automated or agent sessions, set `HAPSU_NO_STORED_AUTH=1` so local `hapsu auth` credentials are never touched.
- **Tests for spec rules:** Every spec rule your change touches should have a corresponding test.

## Where Things Are Decided

- [`docs/guides/`](docs/guides/): User-facing guides, starting with [Getting Started](docs/guides/getting-started.md).
- [`docs/hapsu-project-brief.md`](docs/hapsu-project-brief.md) and [`docs/spec/`](docs/spec/): Product scope, decision history, and normative behavior contracts.
- [`AGENTS.md`](AGENTS.md): Repository invariants, account/vendor safety rules, and review expectations (applies to both human and agent contributors).
- [`docs/issue-tracking.md`](docs/issue-tracking.md): Maintainer issue labels and work-packet workflow.

## Reporting Bugs & Security Issues

- **Bugs & feature issues:** Open a **Bug report** using the GitHub issue template. Redact all tokens, keys, and account IDs before posting.
- **Security vulnerabilities:** Follow [`SECURITY.md`](SECURITY.md) to report privately via GitHub Private Vulnerability Reporting. Do not open a public issue.

## Pull Requests

- Keep each pull request focused on a single change and link the issue it addresses (`Closes #N` or `Refs #N`).
- Note any intentional deviation from [`docs/spec/`](docs/spec/), or any edge case the spec does not cover, in the PR description.
- Report the exact checks you ran (and any checks not run). Every PR must pass the full CI `check` job and receive maintainer review before merge.

### Recording the review

Every pull request is also reviewed by an agent or model other than the implementer. Record that review in the PR or in a review note. Include:

- Reviewer and implementer identities, with the reviewer independent of implementation.
- The scope reviewed, optionally with a commit or diff reference for navigation.
- Findings, their resolution, and the review verdict.
- Checks the reviewer ran, checks reported by the implementer, and checks not run.

Blocking findings are fixed and reviewed before merge.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
