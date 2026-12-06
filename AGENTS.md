# Hapsu — Agent Guide

Hapsu is a serverless, self-hosted event collector on Cloudflare that AI agents query over Remote MCP.

## Where Things Are Decided

- **What Hapsu is and what was decided**: [docs/hapsu-project-brief.md](./docs/hapsu-project-brief.md)
- **How each part must behave**: [docs/spec/](./docs/spec/), one file per brief section
- **What is left to do, and which account resources are off limits**: [docs/work-plan.md](./docs/work-plan.md)
- **What was already done and measured**: [docs/completed-work.md](./docs/completed-work.md)

If they conflict: brief and spec > work plan > this file. If you think the brief or spec is wrong, or the code already contradicts it, say so. Do not quietly follow either one.

## What Good Work Means Here

- Every spec rule your change touches has a test. Decision tables and mapping tables are tested row by row.
- `pnpm check` passes on Node 24 with pnpm 10, and so does everything CI runs (`.github/workflows/ci.yml` runs more than `pnpm check`).
- Whatever you built differently from the spec, and every decision the spec did not cover, is written down where the reviewer will see it.
- Someone other than the implementer has reviewed it.
- The work plan matches reality when you finish.

## Invariants

- **One source for the schema.** Column names, types, nullability and allowed values live only in `packages/schema/tables/*.json`. Everything else imports from `@hapsu/schema` or is generated from it.
- **Generated files are never edited by hand** (`packages/schema/streams/`, any `src/generated/`).
- **Nothing reaches a stream unvalidated.** Pipelines silently drops a record that violates the stream schema, so every record passes the row validators before `send()`.
- **Stream schemas cannot change once created.** Everything created before gate G2 is disposable.
- **`packages/schema` and the public interface of `packages/core` are the contracts between components.** A change to either is the lead's decision.
- **`hapsu-ingest` never holds an R2 token.** It writes through Pipelines bindings only.
- **Cloudflare's current recommended practice wins** over the brief's wording and over a custom design. These products change often, so check current docs instead of relying on memory. If following the recommendation would give up something that matters (a guarantee, cost), raise it instead of deciding alone.

## Cloudflare Account Safety

- Create and delete only resources named `hapsu-<label>-<6 chars>`, and delete only what you created. Everything else in the account belongs to someone else's run; the work plan lists what is protected.
- An instance is created, upgraded and torn down as a whole through the `hapsu` CLI, never one Worker at a time.
- Every run removes what it created, also when it fails.
- Anything that costs money or cannot be undone needs human approval first, with the estimated cost stated.
- Production resource names exist only after G2, with human approval.
- Tokens come from the environment. Tokens and account IDs never appear in the repo, logs, reports or PR descriptions.
- Automated runs set `HAPSU_NO_STORED_AUTH=1` so they never read or change a developer's stored credentials.
- The HTTP endpoint of a stream is unauthenticated. It stays off unless a harness has no Worker in front of it.

## PoCs

A PoC runs with one command, cleans up even on failure, and writes `poc/<n>/report.md` plus a machine-readable `report.json` with the measured value and verdict for each acceptance criterion.
