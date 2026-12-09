# Design: GitHub issue tracking

Implemented by the [issue tracking workflow](../issue-tracking.md). Tasks, decisions, and confirmed defects live directly in GitHub issues as agent-sized Work Packets grouped under Epics via native Sub-issues and native `Blocked by` dependencies.

The [migration record](../reviews/issue-migration.md) records the original cutover from Git history (`b4b21ff5d5f2258644f9eb349224184c4dea5465`); the [historical dry run](../reviews/work-plan-migration-dry-run.md) is retained for audit.

## Decisions

- **G2 gate authority**: Preserve `docs/gates.json` and CODEOWNERS ownership. G2 stays open until maintainer approval updates `docs/gates.json` and mirror issue `#52` together.
- **No committed issue snapshot (2026-12-09)**: The committed issue snapshot, scheduled snapshot drift workflow, `<!-- hapsu-row -->` HTML markers, and 1:1 table-row mapping were retired because a shared committed snapshot caused parallel-agent merge conflicts and constrained issue granularity. Instead, `docs/spec-waivers.json` and `packages/checks/known-defects.json` reference live GitHub issue numbers directly; offline `pnpm test` validates structure, `file_exists`, and test pins, while CI runs `packages/checks/src/issue-audit.ts` fail-closed against live GitHub issues.
- **Agent-first issue organization (2026-12-09)**: Open issues use three orthogonal label axes (`state:*`, `actor:*`, `kind:*`), operational flags (`touches-contract`, `needs-live-cf`, `gate`), native Sub-issues under 6 track Epics, native `Blocked by` edges, and `.github/workflows/issue-unblock.yml` to promote newly unblocked issues automatically when blockers close.
- **Protected account resources**: `docs/account-resources.md` and `packages/cli/src/cf/instance-guard.ts` (`PROTECTED_INSTANCE_NAMES`) are compared directly in `packages/checks/test/safety.test.ts`.
- **Living-doc retirement check**: `packages/checks/test/doc-paths.test.ts` continues to reject living-document references to the retired markdown tracker.
