# Contributing to Hapsu

Thanks for your interest in Hapsu. This guide covers what you need to build, test, and submit a change.

## Prerequisites

- **Node.js 24** (see [`.nvmrc`](.nvmrc))
- **pnpm 10**
- Optional: `uv` or `python3` for the Python parity and container tests

```bash
pnpm install
```

## Local Checks

Run these before opening a pull request:

```bash
pnpm check       # lint + typecheck + every workspace test
pnpm lint        # lint only
pnpm typecheck   # TypeScript only
```

CI (`.github/workflows/ci.yml`) runs more than `pnpm check`, so a green local run is necessary but not sufficient. A check that could not run is reported as not run, never as passed.

No change needs a Cloudflare account to pass the local checks. Never commit Cloudflare tokens, account IDs, vendor credentials, or write keys.

## Where Things Are Decided

- [`AGENTS.md`](AGENTS.md): repository invariants, safety rules, and how work is reviewed. It applies to human contributors as well as agents.
- [`docs/hapsu-project-brief.md`](docs/hapsu-project-brief.md) and [`docs/spec/`](docs/spec/): what Hapsu is and how each part must behave. Every spec rule a change touches needs a test.
- [`docs/guides/`](docs/guides/): user-facing guides, starting with [Getting Started](docs/guides/getting-started.md).
- [Issue tracking](docs/issue-tracking.md): labels, queues, and the work-packet format.

Some paths are contracts between components (`packages/schema/`, the public interfaces of `packages/core` and `harness/core`). Generated files are never edited by hand. Changes to these follow the extra review rules in `AGENTS.md`.

## Reporting Bugs and Vulnerabilities

- Bugs: open a **Bug report** issue. A maintainer triages it before it enters the work queue.
- Security vulnerabilities: follow [`SECURITY.md`](SECURITY.md). Do not open a public issue.

## Pull Requests

- Keep each pull request focused on one change, and link the issue it closes (`Closes #N`).
- Write down anything you built differently from the spec, or any decision the spec did not cover, in the pull request description.
- Every pull request is reviewed by the maintainer before merge, and must pass the full CI `check` job.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
