# Design: GitHub issue tracking

Implemented by the [issue tracking workflow](../issue-tracking.md). Tasks, decisions, and confirmed defects live directly in GitHub issues as agent-sized Work Packets grouped under Epics via native Sub-issues and native `Blocked by` dependencies.

The [migration record](../reviews/issue-migration.md) records the original cutover from Git history (`b4b21ff5d5f2258644f9eb349224184c4dea5465`); the [historical dry run](../reviews/work-plan-migration-dry-run.md) is retained for audit.

## Decisions

- **G2 gate authority**: Preserve `docs/gates.json` and CODEOWNERS ownership. `docs/gates.json` is the sole authority for G2; issue `#52` is an informational mirror so closing or approving G2 never deadlocks PR checks.
- **No committed issue snapshot and minimal CI coupling (2026-12-09)**: The committed issue snapshot, scheduled snapshot drift workflow, `<!-- hapsu-row -->` HTML markers, and whole-board CI label enforcement were retired to avoid parallel-agent merge conflicts and prevent unrelated issue intake from breaking code PRs or releases. `docs/spec-waivers.json` and `packages/checks/known-defects.json` reference live GitHub issue numbers directly; offline `pnpm test` validates structure, `file_exists`, and test pins, while CI runs `packages/checks/src/issue-audit.ts` fail-closed to verify only waiver expiry and pin staleness (including issues closed by the PR via `closingIssuesReferences`).
- **Agent-first issue organization and queue reconciliation (2026-12-09)**: Open issues use three orthogonal label axes (`state:*`, `actor:*`, `kind:*`), operational flags (`touches-contract`, `needs-live-cf`, `gate`), native Sub-issues under 6 track Epics, and native `Blocked by` edges. `.github/workflows/issue-unblock.yml` (`packages/checks/src/issue-unblock.ts`, monitored by Ops Alert) reconciles the full open board on close/reopen events and on a 6-hour schedule using targeted add-first label transitions with post-add verification and next-sweep recovery.
- **Protected account resources**: `docs/account-resources.md` and `packages/cli/src/cf/instance-guard.ts` (`PROTECTED_INSTANCE_NAMES`) are compared directly in `packages/checks/test/safety.test.ts`.
- **Living-doc retirement check**: `packages/checks/test/doc-paths.test.ts` continues to reject living-document references to the retired markdown tracker.
